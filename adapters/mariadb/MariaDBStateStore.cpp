#include "MariaDBStateStore.h"

#include "Schema.h"

#include <algorithm>
#include <utility>

namespace coreci::mariadb {
    MariaDBStateStore::MariaDBStateStore(const database::mariadb::MariaDBConnectionDetails& details, bool initiallyPaused)
        : initiallyPaused(initiallyPaused)
        , client(details, [this](const database::mariadb::MariaDBState& state) {
            if (!state.connected) {
                fail({StoreError::Kind::Unavailable, state.errorMessage.empty() ? "MariaDB connection lost" : state.errorMessage});
            }
        }) {
    }
    MariaDBStateStore::~MariaDBStateStore() {
        onFailure = {};
        client.abort();
    }
    void MariaDBStateStore::fail(const StoreError& error) {
        if (auto failed = std::exchange(onFailure, {})) {
            client.abort();
            failed(error);
        }
    }
    void MariaDBStateStore::execute(const std::string& sql, std::function<void()> done) {
        client.exec(sql, std::move(done), unavailable);
    }
    void MariaDBStateStore::open(std::function<void(std::shared_ptr<State>)> done, std::function<void(const StoreError&)> onError) {
        onFailure = std::move(onError);
        client.connect();
        execute("SET NAMES utf8mb4", [this, done] {
            execute("SET autocommit = 1", [this, done] {
                lockWriter([this, done] {
                    load(done);
                });
            });
        });
    }
    void MariaDBStateStore::lockWriter(std::function<void()> done) {
        client.query(
            "SELECT GET_LOCK(CONCAT('coreci:', DATABASE()), 0)",
            [this, done](const MYSQL_ROW row) {
                if (row != nullptr) {
                    if (row[0] == nullptr || std::string(row[0]) != "1") {
                        fail({StoreError::Kind::Unavailable, "MariaDB writer lock unavailable"});
                    }
                } else {
                    done();
                }
            },
            unavailable);
    }
    void MariaDBStateStore::createSchema(std::size_t index, std::function<void()> done) {
        // Each statement in the embedded schema ends with a semicolon.
        const auto end = schema.find(';', index);
        if (end == std::string_view::npos) {
            done();
        } else {
            execute(std::string(schema.substr(index, end - index)), [this, end, done] {
                createSchema(end + 1, done);
            });
        }
    }
    void MariaDBStateStore::load(std::function<void(std::shared_ptr<State>)> done) {
        present.clear();
        client.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE()",
            [this, done](const MYSQL_ROW row) {
                if (row) {
                    present.emplace(row[0]);
                } else {
                    const auto& expected = persistence::tables();
                    if (present.empty()) {
                        createSchema(0, [this, done] {
                            execute("INSERT INTO control (name,version,paused) VALUES ('" + controlName + "',18," +
                                        std::to_string(initiallyPaused) + ")",
                                    [this, done] {
                                        load(done);
                                    });
                        });
                    } else if (present.size() == expected.size() && std::ranges::all_of(expected, [this](const auto& table) {
                                   return present.contains(table.name);
                               })) {
                        client.query(
                            "SELECT version FROM control WHERE name='scheduler' AND epoch<>'' AND (SELECT COUNT(*) FROM control)=1",
                            [this, done, version = Text{}](const MYSQL_ROW record) mutable {
                                if (record) {
                                    version = record[0];
                                } else {
                                    migrate(version, done);
                                }
                            },
                            unavailable);
                    } else {
                        fail({StoreError::Kind::Corrupt, "missing scheduler database tables"});
                    }
                }
            },
            unavailable);
    }

    void MariaDBStateStore::migrate(const Text& version, std::function<void(std::shared_ptr<State>)> done) {
        auto advance = [this, done, version] {
            execute("UPDATE control SET version=version+1 WHERE name='scheduler' AND version=" + version, [this, done] {
                load(done);
            });
        };
        if (version == "13") {
            execute("ALTER TABLE attempts ADD COLUMN IF NOT EXISTS acknowledged BOOLEAN NOT NULL DEFAULT FALSE", advance);
        } else if (version == "14") {
            execute("ALTER TABLE releases ADD COLUMN IF NOT EXISTS declaration JSON", [this, advance] {
                execute("UPDATE releases r JOIN packages p ON p.id=r.package_id JOIN repositories s ON s.id=p.repository_id "
                        "SET r.declaration=s.declaration WHERE r.declaration IS NULL",
                        advance);
            });
        } else if (version == "15") {
            execute("ALTER TABLE control ADD COLUMN IF NOT EXISTS paused_at BIGINT, ADD COLUMN IF NOT EXISTS paused_by VARCHAR(255)",
                    advance);
        } else if (version == "16") {
            execute("ALTER TABLE attempts DROP COLUMN IF EXISTS queue_seconds", advance);
        } else if (version == "17") {
            read(std::make_shared<State>(), 0, [this, done](const auto& state) {
                try {
                    Changes changes(*state);
                    migratePlacementIdentities(changes);
                    commit(changes, [this, done] {
                        load(done);
                    });
                } catch (const std::exception& e) {
                    fail({StoreError::Kind::Corrupt, e.what()});
                }
            });
        } else if (version == "18") {
            read(std::make_shared<State>(), 0, done);
        } else {
            fail({StoreError::Kind::Corrupt, "scheduler database requires one schema 18 scheduler control row"});
        }
    }

    void MariaDBStateStore::read(std::shared_ptr<State> state, std::size_t index, std::function<void(std::shared_ptr<State>)> done) {
        const auto& tables = persistence::tables();
        if (index == tables.size()) {
            done(state);
        } else {
            const auto& table = tables[index];
            if (table.name == "edges") {
                try {
                    state->index();
                } catch (const std::exception& e) {
                    fail({StoreError::Kind::Corrupt, e.what()});
                }
            }
            if (onFailure) {
                client.query(
                    "SELECT " + table.projection + " FROM `" + table.name + "`",
                    [this, state, index, done, &table](const MYSQL_ROW row) {
                        if (row) {
                            try {
                                if (!row[0]) {
                                    throw std::runtime_error("null row in " + table.name);
                                }
                                table.read(*state, row);
                            } catch (const std::exception& error) {
                                fail({StoreError::Kind::Corrupt, error.what()});
                            }
                        } else if (onFailure) {
                            read(state, index + 1, done);
                        }
                    },
                    unavailable);
            }
        }
    }
    void MariaDBStateStore::commit(const Changes& changes, std::function<void()> done) {
        try {
            const auto statements = persistence::statements(changes);
            auto& transaction = client.exec(
                "START TRANSACTION",
                [] {
                },
                unavailable);
            for (const auto& statement : statements) {
                transaction.exec(
                    statement,
                    [] {
                    },
                    unavailable);
            }
            transaction.commit(std::move(done), unavailable);
        } catch (const std::exception& failure) {
            fail({StoreError::Kind::Corrupt, failure.what()});
        }
    }
} // namespace coreci::mariadb
