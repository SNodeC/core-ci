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
    void MariaDBStateStore::createSchema(std::size_t index, std::function<void()> done, std::size_t limit) {
        // Each statement in the embedded schema ends with a semicolon.
        const auto end = schema.find(';', index);
        if (end >= limit) {
            done();
        } else {
            execute(std::string(schema.substr(index, end - index)), [this, end, done, limit] {
                createSchema(end + 1, done, limit);
            });
        }
    }
    bool MariaDBStateStore::hasTables(unsigned version) const {
        static const std::map<Text, unsigned> introduced{{DispatchChange::table, 19},
                                                         {AttemptAction::table, 20},
                                                         {AvailabilityChange::table, 20},
                                                         {ItemStateChange::table, 21},
                                                         {WriterStateChange::table, 22},
                                                         {Selection::table, 23},
                                                         {StateAcknowledgement::table, 24},
                                                         {WaveEvent::table, 25},
                                                         {WaveTarget::table, 25},
                                                         {WaveRegistration::table, 25}};
        std::size_t known = 0;
        bool valid = true;
        for (const auto& table : persistence::tables()) {
            if (present.contains(table.name)) {
                ++known;
            } else {
                const auto since = introduced.find(table.name);
                valid &= since != introduced.end() && since->second > version;
            }
        }
        return valid && known == present.size();
    }
    void MariaDBStateStore::load(std::function<void(std::shared_ptr<State>)> done) {
        present.clear();
        client.query(
            "SELECT table_name FROM information_schema.tables WHERE table_schema=DATABASE()",
            [this, done](const MYSQL_ROW row) {
                if (row) {
                    present.emplace(row[0]);
                } else {
                    if (present.empty()) {
                        createSchema(0, [this, done] {
                            auto initialize = [this, done] {
                                execute("INSERT INTO control (name,version) VALUES ('scheduler',26)", [this, done] {
                                    load(done);
                                });
                            };
                            if (initiallyPaused) {
                                execute("INSERT INTO dispatch_changes VALUES (1,UNIX_TIMESTAMP(),'configuration',1)", initialize);
                            } else {
                                initialize();
                            }
                        });
                    } else if (hasTables(18)) {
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
        const auto advance = [this, version, done] {
            const Text next = std::to_string(std::stoi(version) + 1);
            execute("UPDATE control SET version=" + next + " WHERE name='scheduler' AND version=" + version, [this, done] {
                load(done);
            });
        };
        if (version == "18") {
            auto seed = [this, advance] {
                auto finish = [this, advance] {
                    execute("ALTER TABLE control DROP COLUMN IF EXISTS paused, DROP COLUMN IF EXISTS paused_at, "
                            "DROP COLUMN IF EXISTS paused_by",
                            advance);
                };
                client.query(
                    "SELECT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='control' "
                    "AND column_name='paused') AND NOT EXISTS(SELECT 1 FROM dispatch_changes)",
                    [this, finish, needsSeed = false](const MYSQL_ROW row) mutable {
                        if (row) {
                            needsSeed = Text(row[0]) == "1";
                        } else if (needsSeed) {
                            execute("INSERT INTO dispatch_changes SELECT 1,paused_at,COALESCE(paused_by,'unavailable'),paused FROM control "
                                    "WHERE paused",
                                    finish);
                        } else {
                            finish();
                        }
                    },
                    unavailable);
            };
            createSchema(schema.find("CREATE TABLE IF NOT EXISTS dispatch_changes"), seed);
        } else if (version == "19" && present.contains(DispatchChange::table)) {
            createSchema(schema.find("CREATE TABLE IF NOT EXISTS attempt_actions"), [this, advance] {
                execute(
                    "ALTER TABLE releases ADD COLUMN IF NOT EXISTS admitted_at BIGINT, ADD COLUMN IF NOT EXISTS admitted_by VARCHAR(255)",
                    [this, advance] {
                        execute("ALTER TABLE items ADD COLUMN IF NOT EXISTS enrolled_at BIGINT", [this, advance] {
                            execute(
                                "IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND "
                                "table_name='attempts' "
                                "AND column_name='acknowledged') THEN INSERT INTO attempt_actions (attempt_id,action) SELECT "
                                "id,'acknowledge' "
                                "FROM attempts WHERE acknowledged ON DUPLICATE KEY UPDATE attempt_id=VALUES(attempt_id); END IF",
                                [this, advance] {
                                    execute("ALTER TABLE attempts DROP COLUMN IF EXISTS acknowledged", [this, advance] {
                                        execute(
                                            "ALTER TABLE publication_items ADD COLUMN IF NOT EXISTS result ENUM('published','rejected'), "
                                            "ADD COLUMN IF NOT EXISTS failure VARCHAR(64), ADD COLUMN IF NOT EXISTS reason TEXT",
                                            advance);
                                    });
                                });
                        });
                    });
            });
        } else if (version == "20" && present.contains(DispatchChange::table) && present.contains(AttemptAction::table) &&
                   present.contains(AvailabilityChange::table)) {
            createSchema(schema.find("CREATE TABLE IF NOT EXISTS item_state_changes"), [this, advance] {
                execute("INSERT INTO item_state_changes (item_id,at,state,disposition,reason,attempt_id) "
                        "SELECT id,UNIX_TIMESTAMP(),state,disposition,reason,attempt_id FROM items "
                        "WHERE NOT EXISTS (SELECT 1 FROM item_state_changes WHERE item_id=items.id)",
                        advance);
            });
        } else if (version == "21" && hasTables(21)) {
            createSchema(schema.find("CREATE TABLE IF NOT EXISTS writer_state_changes"), [this, advance] {
                execute("INSERT INTO writer_state_changes (id,document_id,at,state,reason) "
                        "SELECT (SELECT COALESCE(MAX(id),0) FROM item_state_changes) + ROW_NUMBER() OVER (ORDER BY document_id),"
                        "document_id,UNIX_TIMESTAMP(),status,reason FROM (SELECT document_id,status,reason FROM publications "
                        "UNION ALL SELECT document_id,status,reason FROM restores) writers WHERE NOT EXISTS (SELECT 1 FROM "
                        "writer_state_changes)",
                        advance);
            });
        } else if (version == "22") {
            createSchema(schema.find("CREATE TABLE IF NOT EXISTS prerequisite_selections"), advance);
        } else if (version == "23") {
            execute("ALTER TABLE item_state_changes ADD COLUMN IF NOT EXISTS blocking_subject JSON", [this, advance] {
                createSchema(schema.find("CREATE TABLE IF NOT EXISTS state_acknowledgements"), [this, advance] {
                    execute("INSERT INTO state_acknowledgements (state_change_id,acknowledged_at,acknowledged_by) "
                            "SELECT h.id,a.acted_at,a.acted_by FROM items i JOIN attempt_actions a ON a.attempt_id=i.attempt_id "
                            "JOIN item_state_changes h ON h.item_id=i.id AND h.attempt_id=i.attempt_id "
                            "WHERE i.state='failed' AND a.action='acknowledge' AND h.id=(SELECT MAX(id) FROM item_state_changes "
                            "WHERE item_id=i.id) ON DUPLICATE KEY UPDATE state_change_id=VALUES(state_change_id)",
                            advance);
                });
            });
        } else if (version == "24" && hasTables(24)) {
            const auto start = schema.find("CREATE TABLE IF NOT EXISTS wave_events");
            createSchema(
                start,
                [this, advance] {
                    execute("ALTER TABLE items ADD COLUMN IF NOT EXISTS pending_event_id BIGINT UNSIGNED REFERENCES wave_events(id)",
                            [this, advance] {
                                execute("ALTER TABLE requests ADD COLUMN IF NOT EXISTS event_id BIGINT UNSIGNED REFERENCES wave_events(id)",
                                        [this, advance] {
                                            execute("ALTER TABLE frozen_bindings ADD COLUMN IF NOT EXISTS triggered_refresh BOOLEAN NOT "
                                                    "NULL DEFAULT FALSE",
                                                    advance);
                                        });
                            });
                },
                schema.find("CREATE TABLE IF NOT EXISTS items", start));
        } else if (version == "25" && present.size() == persistence::tables().size()) {
            upgradeWaves(0, advance);
        } else if (version == "26" && present.size() == persistence::tables().size()) {
            read(std::make_shared<State>(), 0, done);
        } else if (version == "13" || version == "14" || version == "15" || version == "16" || version == "17") {
            fail({StoreError::Kind::Corrupt, "upgrade through core-ci v2.0.6 first"});
        } else {
            fail({StoreError::Kind::Corrupt, "expected one schema 26 scheduler control row"});
        }
    }

    void MariaDBStateStore::upgradeWaves(std::size_t step, std::function<void()> done) {
        static const std::vector<Text> statements{
            "ALTER TABLE wave_events MODIFY at BIGINT, MODIFY kind ENUM('admission','catalog or registration change','publication "
            "repair','retry') NOT NULL, "
            "ADD COLUMN IF NOT EXISTS started_by VARCHAR(255), ADD COLUMN IF NOT EXISTS repeated_attempt_id BIGINT UNSIGNED UNIQUE",
            "ALTER TABLE attempts ADD COLUMN IF NOT EXISTS cause JSON, ADD COLUMN IF NOT EXISTS final_pass BIGINT UNSIGNED",
            "ALTER TABLE items ADD COLUMN IF NOT EXISTS pending_cause JSON",
            "UPDATE items SET pending_cause=JSON_OBJECT('attempt',attempt_id) WHERE state='built' AND attempt_id IS NOT NULL AND "
            "pending_cause IS NULL",
            "ALTER TABLE passes ADD COLUMN IF NOT EXISTS cause JSON",
            "ALTER TABLE publications ADD COLUMN IF NOT EXISTS pending_event_id BIGINT UNSIGNED REFERENCES wave_events(id)",
            "ALTER TABLE item_state_changes ADD COLUMN IF NOT EXISTS cause JSON",
            "ALTER TABLE prerequisite_selections ADD COLUMN IF NOT EXISTS cause JSON",
            "ALTER TABLE writer_state_changes ADD COLUMN IF NOT EXISTS cause JSON",
            "ALTER TABLE availability_changes ADD COLUMN IF NOT EXISTS attempt_id BIGINT UNSIGNED REFERENCES attempts(id)",
            "IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='requests' AND "
            "column_name='event_id') THEN "
            "UPDATE attempts a JOIN requests r ON r.document_id=a.document_id SET a.cause=JSON_OBJECT('event',r.event_id) WHERE a.number=1 "
            "AND r.event_id IS NOT NULL AND a.cause IS "
            "NULL; END IF",
            "IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='frozen_bindings' AND "
            "column_name='triggered_refresh') THEN "
            "UPDATE attempts a SET cause=(SELECT JSON_OBJECT('outputs',JSON_ARRAYAGG(b.output_id ORDER BY b.position)) FROM "
            "frozen_bindings b "
            "WHERE b.request_id=a.document_id AND b.triggered_refresh) WHERE a.number=1 AND a.cause IS NULL AND EXISTS (SELECT 1 FROM "
            "frozen_bindings b WHERE b.request_id=a.document_id AND b.triggered_refresh); END IF",
            "INSERT INTO wave_events (at,kind,started_by,repeated_attempt_id) SELECT a.acted_at,'retry',a.acted_by,a.attempt_id FROM "
            "attempt_actions a "
            "WHERE a.action='retry' AND NOT EXISTS(SELECT 1 FROM wave_events e WHERE e.repeated_attempt_id=a.attempt_id) ORDER BY "
            "a.acted_at,a.attempt_id",
            "UPDATE attempts a JOIN attempts p ON p.document_id=a.document_id AND p.number+1=a.number JOIN wave_events e ON "
            "e.repeated_attempt_id=p.id "
            "SET a.cause=JSON_OBJECT('event',e.id) WHERE e.kind='retry' AND a.cause IS NULL",
            "UPDATE items i JOIN wave_events e ON e.repeated_attempt_id=i.attempt_id SET i.pending_event_id=e.id WHERE i.state='enrolled' "
            "AND NOT EXISTS(SELECT 1 FROM attempts a JOIN attempts p ON p.id=e.repeated_attempt_id WHERE a.document_id=p.document_id AND "
            "a.number=p.number+1)",
            "UPDATE publications p JOIN attempts a ON a.document_id=p.document_id JOIN wave_events e ON e.repeated_attempt_id=a.id "
            "SET p.pending_event_id=e.id WHERE p.status='retry' AND a.number=(SELECT MAX(n.number) FROM attempts n WHERE "
            "n.document_id=p.document_id)",
            "ALTER TABLE requests DROP COLUMN IF EXISTS event_id",
            "ALTER TABLE frozen_bindings DROP COLUMN IF EXISTS triggered_refresh"};
        if (step == statements.size() - 2) {
            client.query(
                "SELECT constraint_name FROM information_schema.key_column_usage WHERE table_schema=DATABASE() "
                "AND table_name='requests' AND column_name='event_id' AND referenced_table_name='wave_events'",
                [this, step, done, key = Text{}](const MYSQL_ROW row) mutable {
                    if (row) {
                        key = row[0];
                    } else {
                        Text ddl = statements[step];
                        if (!key.empty()) {
                            Text quoted;
                            for (char c : key) {
                                quoted += c == '`' ? "``" : Text(1, c);
                            }
                            ddl = "ALTER TABLE requests DROP FOREIGN KEY `" + quoted + "`, DROP COLUMN event_id";
                        }
                        execute(ddl, [this, step, done] {
                            upgradeWaves(step + 1, done);
                        });
                    }
                },
                unavailable);
        } else if (step < statements.size()) {
            execute(statements[step], [this, step, done] {
                upgradeWaves(step + 1, done);
            });
        } else {
            done();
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
