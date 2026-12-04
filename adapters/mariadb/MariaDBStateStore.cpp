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
        client.abort();
    }
    void MariaDBStateStore::fail(const StoreError& error) {
        const bool wasReady = ready;
        ready = false;
        // Cancel remaining callbacks before a recovery callback may issue new commands.
        client.abort();
        auto failed = std::exchange(onFailure, {});
        if (failed) {
            failed(error);
        } else if (wasReady && onLost) {
            onLost(error.message);
        }
    }
    void MariaDBStateStore::execute(const std::string& sql, std::function<void()> done) {
        client.exec(sql, std::move(done), unavailable);
    }
    void MariaDBStateStore::open(std::function<void(Json)> done, std::function<void(const StoreError&)> onError) {
        ready = false;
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
    void MariaDBStateStore::setConnectionLost(std::function<void(const std::string&)> callback) {
        onLost = std::move(callback);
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
    void MariaDBStateStore::load(std::function<void(Json)> done) {
        projections.clear();
        // Derive the projection from the actual columns. MariaDB JSON is LONGTEXT;
        // preserve the serialized documents and native relation lists.
        client.query(
            "SELECT table_name,column_name,data_type FROM information_schema.columns "
            "WHERE table_schema=DATABASE() ORDER BY table_name,ordinal_position",
            [this, done](const MYSQL_ROW row) {
                if (row) {
                    const std::string column(row[1]);
                    auto& fields = projections[row[0]];
                    if (!fields.empty()) {
                        fields += ",";
                    }
                    fields += persistence::sqlText(column) + ",";
                    fields += std::string_view(row[2]) == "longtext" ? "CAST(`" + column + "` AS CHAR CHARACTER SET utf8mb4)"
                                                                     : "`" + column + "`";
                } else {
                    const auto& expected = persistence::tables();
                    if (projections.empty()) {
                        createSchema(0, [this, done] {
                            execute("INSERT INTO coreci_schema (version,paused) VALUES (12," + std::to_string(initiallyPaused) + ")",
                                    [this, done] {
                                        load(done);
                                    });
                        });
                    } else if (projections.size() == expected.size() && std::ranges::all_of(expected, [this](const auto& table) {
                                   return projections.contains(table.name);
                               })) {
                        read(std::make_shared<Json>(Json::object()), 0, done);
                    } else {
                        fail({StoreError::Kind::Corrupt, "missing Contract Y tables"});
                    }
                }
            },
            unavailable);
    }

    void MariaDBStateStore::read(std::shared_ptr<Json> state, std::size_t index, std::function<void(Json)> done) {
        const auto& tables = persistence::tables();
        if (index == tables.size()) {
            const auto& stamp = state->at("coreci_schema");
            if (stamp.size() == 1 && stamp.contains("12") && stamp.at("12").at("epoch").is_string()) {
                ready = true;
                onFailure = {};
                done(std::move(*state));
            } else {
                fail({StoreError::Kind::Corrupt, "Contract Y requires one schema 12 epoch"});
            }
        } else {
            const auto& table = tables[index];
            (*state)[table.name] = Json::object();
            client.query(
                "SELECT JSON_OBJECT(" + projections[table.name] + ") FROM `" + table.name + "`",
                [this, state, index, done, &table](const MYSQL_ROW row) {
                    if (row) {
                        try {
                            if (!row[0]) {
                                throw std::runtime_error("null row in " + table.name);
                            }
                            table.read(state->at(table.name), row[0]);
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
    void MariaDBStateStore::commit(const Json& before,
                                   const Json& after,
                                   std::function<void()> done,
                                   std::function<void(const StoreError&)> error) {
        if (!ready) {
            error({StoreError::Kind::Unavailable, "open required before state transaction"});
        } else {
            onFailure = std::move(error);
            try {
                const auto statements = persistence::stateSql(before, after);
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
                transaction.commit(
                    [this, done] {
                        onFailure = {};
                        done();
                    },
                    unavailable);
            } catch (const std::exception& failure) {
                fail({StoreError::Kind::Corrupt, failure.what()});
            }
        }
    }
} // namespace coreci::mariadb
