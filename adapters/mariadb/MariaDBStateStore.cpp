#include "MariaDBStateStore.h"

#include "Schema.h"

#include <algorithm>
#include <sstream>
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
                                                         {WaveRegistration::table, 25},
                                                         {AttemptParent::table, 26},
                                                         {PendingParent::table, 26},
                                                         {PassEvent::table, 26},
                                                         {StateParent::table, 26},
                                                         {SelectionParent::table, 26},
                                                         {DisabledRebuild::table, 27},
                                                         {RebuildSettingChange::table, 30},
                                                         {WaveChange::table, 30}};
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
                                execute("INSERT INTO control (name,version) VALUES ('scheduler',31)", [this, done] {
                                    load(done);
                                });
                            };
                            if (initiallyPaused) {
                                execute("INSERT INTO dispatch_changes (id,changed_at,changed_by,paused) VALUES "
                                        "(1,UNIX_TIMESTAMP(),'configuration',1)",
                                        initialize);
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
        const auto controls = schema.find("CREATE TABLE IF NOT EXISTS wave_changes");
        auto previous = [this, controls](std::size_t start, auto next) {
            createSchema(start, next, controls);
        };
        if (!present.contains(WaveEvent::table) && hasTables(18) &&
            (version == "18" || version == "19" || version == "20" || version == "21" || version == "22" || version == "23" ||
             version == "24")) {
            createSchema(
                schema.find("CREATE TABLE IF NOT EXISTS wave_events"),
                [this, done] {
                    load(done);
                },
                schema.find("CREATE TABLE IF NOT EXISTS attempts"));
        } else if (version == "18") {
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
                            execute("INSERT INTO dispatch_changes (id,changed_at,changed_by,paused) SELECT "
                                    "1,paused_at,COALESCE(paused_by,'unavailable'),paused FROM control "
                                    "WHERE paused",
                                    finish);
                        } else {
                            finish();
                        }
                    },
                    unavailable);
            };
            previous(schema.find("CREATE TABLE IF NOT EXISTS dispatch_changes"), seed);
        } else if (version == "19" && present.contains(DispatchChange::table)) {
            previous(schema.find("CREATE TABLE IF NOT EXISTS attempt_actions"), [this, advance] {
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
            previous(schema.find("CREATE TABLE IF NOT EXISTS item_state_changes"), [this, advance] {
                execute("INSERT INTO item_state_changes (item_id,at,state,disposition,reason,attempt_id) "
                        "SELECT id,UNIX_TIMESTAMP(),state,disposition,reason,attempt_id FROM items "
                        "WHERE NOT EXISTS (SELECT 1 FROM item_state_changes WHERE item_id=items.id)",
                        advance);
            });
        } else if (version == "21" && hasTables(21)) {
            previous(schema.find("CREATE TABLE IF NOT EXISTS writer_state_changes"), [this, advance] {
                execute("INSERT INTO writer_state_changes (id,document_id,at,state,reason) "
                        "SELECT (SELECT COALESCE(MAX(id),0) FROM item_state_changes) + ROW_NUMBER() OVER (ORDER BY document_id),"
                        "document_id,UNIX_TIMESTAMP(),status,reason FROM (SELECT document_id,status,reason FROM publications "
                        "UNION ALL SELECT document_id,status,reason FROM restores) writers WHERE NOT EXISTS (SELECT 1 FROM "
                        "writer_state_changes)",
                        advance);
            });
        } else if (version == "22") {
            previous(schema.find("CREATE TABLE IF NOT EXISTS prerequisite_selections"), advance);
        } else if (version == "23") {
            execute("ALTER TABLE item_state_changes ADD COLUMN IF NOT EXISTS blocking_subject JSON", [this, advance, previous] {
                previous(schema.find("CREATE TABLE IF NOT EXISTS state_acknowledgements"), [this, advance] {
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
        } else if (version == "25" && hasTables(25)) {
            createSchema(
                schema.find("CREATE TABLE IF NOT EXISTS attempt_parents"),
                [this, advance] {
                    upgradeWaves(0, advance);
                },
                schema.find("ALTER TABLE wave_events"));
        } else if (version == "26" && hasTables(26)) {
            createSchema(
                schema.find("CREATE TABLE IF NOT EXISTS disabled_rebuilds"),
                [this, advance] {
                    execute("ALTER TABLE wave_events MODIFY kind ENUM('admission','catalog or registration change','publication repair',"
                            "'retry','restore','automatic rebuild enabled') NOT NULL",
                            advance);
                },
                schema.find("CREATE TABLE IF NOT EXISTS wave_changes"));
        } else if (version == "27" && hasTables(27)) {
            execute("ALTER TABLE repositories ADD COLUMN IF NOT EXISTS propagation_paused BOOLEAN NOT NULL DEFAULT FALSE", advance);
        } else if (version == "28" && hasTables(28)) {
            execute(
                "ALTER TABLE releases ADD COLUMN IF NOT EXISTS check_number BIGINT UNSIGNED NOT NULL DEFAULT 0, "
                "ADD UNIQUE INDEX IF NOT EXISTS package_version_check (package_id,version,check_number), DROP INDEX IF EXISTS package_id",
                advance);
        } else if (version == "29" && hasTables(29)) {
            createSchema(controls, [this, advance] {
                execute("BEGIN NOT ATOMIC "
                        "ALTER TABLE restores MODIFY status ENUM('waiting','active','restored','failed','canceled') NOT NULL; "
                        "ALTER TABLE item_state_changes ADD COLUMN IF NOT EXISTS reason_code VARCHAR(64); "
                        "ALTER TABLE dispatch_changes ADD COLUMN IF NOT EXISTS restore_id BIGINT UNSIGNED; "
                        "IF NOT EXISTS(SELECT 1 FROM information_schema.key_column_usage WHERE table_schema=DATABASE() AND "
                        "table_name='dispatch_changes' AND column_name='restore_id' AND referenced_table_name='restores') THEN "
                        "ALTER TABLE dispatch_changes ADD FOREIGN KEY (restore_id) REFERENCES restores(id); END IF; "
                        "ALTER TABLE wave_events ADD COLUMN IF NOT EXISTS requested_action ENUM('retry','rebuild'), "
                        "ADD COLUMN IF NOT EXISTS settled_at BIGINT; "
                        "IF EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND "
                        "table_name='wave_events' AND index_name='repeated_attempt_id' AND non_unique=0) THEN "
                        "ALTER TABLE wave_events ADD INDEX IF NOT EXISTS repeated_attempt (repeated_attempt_id); "
                        "ALTER TABLE wave_events DROP INDEX repeated_attempt_id; END IF; END",
                        [this, advance] {
                            verifySchema(advance);
                        });
            });
        } else if ((version == "30" || version == "31") && hasTables(30) && present.size() == persistence::tables().size()) {
            verifySchema([this, done, version, advance] {
                const Text initial = "enum(''enrolled'',''processing'',''built'',''published'',''failed'')";
                const Text final = "enum(''enrolled'',''processing'',''built'',''published'',''failed'',''passed'',''archived'')";
                const Text flag = "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='releases' "
                                  "AND column_name='verification_only'";
                const Text state = "SELECT column_type FROM information_schema.columns WHERE table_schema=DATABASE() AND "
                                   "table_name='items' AND column_name='state' AND is_nullable='NO'";
                const Text check = "IF (" + flag +
                                   " AND column_type='tinyint(1)' AND is_nullable='NO' AND column_default='0')<>1 OR NOT ((" + state +
                                   ") <=> '" + final + "') THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Incomplete schema 31'; END IF";
                if (version == "30") {
                    execute("BEGIN NOT ATOMIC IF (" + flag + ")=0 AND (" + state + ")='" + initial +
                                "' THEN ALTER TABLE releases ADD COLUMN verification_only BOOLEAN NOT NULL DEFAULT FALSE; END IF; "
                                "IF (" +
                                flag + " AND column_type='tinyint(1)' AND is_nullable='NO' AND column_default='0')=1 AND (" + state +
                                ")='" + initial +
                                "' THEN ALTER TABLE items MODIFY state "
                                "ENUM('enrolled','processing','built','published','failed','passed','archived') NOT NULL; END IF; " +
                                check + "; END",
                            advance);
                } else {
                    execute(check, [this, done] {
                        read(std::make_shared<State>(), 0, done);
                    });
                }
            });
        } else if (version == "13" || version == "14" || version == "15" || version == "16" || version == "17") {
            fail({StoreError::Kind::Corrupt, "upgrade through core-ci v2.0.6 first"});
        } else {
            fail({StoreError::Kind::Corrupt, "expected one schema 31 scheduler control row"});
        }
    }

    void MariaDBStateStore::verifySchema(std::function<void()> done) {
        Text expected;
        unsigned columns = 0;
        for (const auto& table : persistence::tables()) {
            std::stringstream projection(table.projection);
            Text field;
            while (std::getline(projection, field, ',')) {
                std::erase(field, '`');
                if (field != "verification_only") {
                    expected += (expected.empty() ? Text{} : ",") + "('" + table.name + "','" + field + "')";
                    ++columns;
                }
            }
        }
        execute("IF (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND (table_name,column_name) IN (" +
                    expected + "))<>" + std::to_string(columns) +
                    " OR (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND NOT (table_name='releases' AND "
                    "column_name='verification_only'))<>" +
                    std::to_string(columns) +
                    " OR (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE() AND "
                    "((table_name='wave_changes' AND is_nullable='NO' AND (column_name IN "
                    "('event_id','sequence','changed_at','changed_by','next_attempt') "
                    "OR (column_name='dispatch' AND column_type='enum(''active'',''paused'',''canceled'')'))) "
                    "OR (table_name='dispatch_changes' AND column_name='restore_id' AND is_nullable='YES') "
                    "OR (table_name='rebuild_setting_changes' AND column_name IN "
                    "('id','provider_id','consumer_id','enabled','changed_by','changed_at','event_id') AND "
                    "(is_nullable='YES')=(column_name IN ('consumer_id','event_id'))) "
                    "OR (table_name='item_state_changes' AND column_name='reason_code' AND is_nullable='YES') "
                    "OR (table_name='wave_events' AND is_nullable='YES' AND ((column_name='requested_action' AND "
                    "column_type='enum(''retry'',''rebuild'')') "
                    "OR (column_name='settled_at' AND data_type='bigint'))) "
                    "OR (table_name='restores' AND column_name='status' AND column_type LIKE '%canceled%')))<>18 "
                    "OR (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND index_name='PRIMARY' AND "
                    "(table_name,column_name,seq_in_index) IN (('wave_changes','event_id',1),('wave_changes','sequence',2),"
                    "('rebuild_setting_changes','id',1)))<>3 "
                    "OR (SELECT COUNT(DISTINCT table_name,column_name,referenced_table_name) FROM information_schema.key_column_usage "
                    "WHERE table_schema=DATABASE() AND referenced_column_name='id' AND "
                    "(table_name,column_name,referenced_table_name) IN (('wave_events','repeated_attempt_id','attempts'),"
                    "('wave_events','restore_document_id','documents'),('dispatch_changes','restore_id','restores'),"
                    "('rebuild_setting_changes','provider_id','repositories'),('rebuild_setting_changes','consumer_id','repositories'),"
                    "('rebuild_setting_changes','event_id','wave_events'),('wave_changes','event_id','wave_events')))<>7 "
                    "OR (SELECT COUNT(*) FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='wave_events' "
                    "AND non_unique=0 AND column_name='restore_document_id')<>1 "
                    "OR EXISTS(SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='wave_events' "
                    "AND non_unique=0 AND column_name='repeated_attempt_id') "
                    "THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Incomplete schema 30'; END IF",
                done);
    }

    void MariaDBStateStore::upgradeWaves(std::size_t step, std::function<void()> done) {
        static const std::vector<Text> statements{
            "ALTER TABLE wave_events MODIFY at BIGINT, MODIFY kind ENUM('admission','catalog or registration change','publication "
            "repair','retry','restore') NOT NULL, ADD COLUMN IF NOT EXISTS started_by VARCHAR(255), "
            "ADD COLUMN IF NOT EXISTS repeated_attempt_id BIGINT UNSIGNED, ADD COLUMN IF NOT EXISTS restore_document_id BIGINT UNSIGNED",
            "IF NOT EXISTS(SELECT 1 FROM information_schema.key_column_usage WHERE table_schema=DATABASE() AND "
            "table_name='wave_events' AND column_name='restore_document_id' AND referenced_table_name='documents') THEN "
            "ALTER TABLE wave_events ADD UNIQUE INDEX IF NOT EXISTS restore_document_id(restore_document_id), "
            "ADD FOREIGN KEY (restore_document_id) REFERENCES documents(id); END IF",
            "ALTER TABLE attempts ADD COLUMN IF NOT EXISTS event_id BIGINT UNSIGNED REFERENCES wave_events(id), ADD COLUMN IF NOT EXISTS "
            "final_pass BIGINT UNSIGNED",
            "ALTER TABLE publications ADD COLUMN IF NOT EXISTS pending_event_id BIGINT UNSIGNED REFERENCES wave_events(id)",
            "ALTER TABLE publication_items ADD COLUMN IF NOT EXISTS first_publication BOOLEAN",
            "ALTER TABLE item_state_changes ADD COLUMN IF NOT EXISTS event_id BIGINT UNSIGNED REFERENCES wave_events(id)",
            "ALTER TABLE prerequisite_selections ADD COLUMN IF NOT EXISTS event_id BIGINT UNSIGNED REFERENCES wave_events(id)",
            "ALTER TABLE writer_state_changes ADD COLUMN IF NOT EXISTS event_id BIGINT UNSIGNED REFERENCES wave_events(id), ADD COLUMN IF "
            "NOT EXISTS attempt_id BIGINT UNSIGNED REFERENCES attempts(id)",
            "ALTER TABLE availability_changes ADD COLUMN IF NOT EXISTS attempt_id BIGINT UNSIGNED REFERENCES attempts(id)",
            "IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='requests' AND "
            "column_name='event_id') THEN UPDATE attempts a JOIN requests r ON r.document_id=a.document_id SET a.event_id=r.event_id WHERE "
            "a.number=1 AND r.event_id IS NOT NULL AND a.event_id IS NULL; END IF",
            "IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='frozen_bindings' AND "
            "column_name='triggered_refresh') THEN INSERT IGNORE INTO attempt_parents SELECT a.id,o.artifact_attempt_id FROM attempts a "
            "JOIN frozen_bindings b ON b.request_id=a.document_id JOIN outputs o ON o.id=b.output_id WHERE a.number=1 AND a.event_id IS "
            "NULL AND b.triggered_refresh; END IF",
            "INSERT INTO wave_events (at,kind,started_by,repeated_attempt_id) SELECT a.acted_at,'retry',a.acted_by,a.attempt_id FROM "
            "attempt_actions a WHERE a.action='retry' AND NOT EXISTS(SELECT 1 FROM wave_events e WHERE e.repeated_attempt_id=a.attempt_id) "
            "ORDER BY a.acted_at,a.attempt_id",
            "UPDATE attempts a JOIN attempts p ON p.document_id=a.document_id AND p.number+1=a.number JOIN wave_events e ON "
            "e.repeated_attempt_id=p.id SET a.event_id=e.id WHERE e.kind='retry' AND a.event_id IS NULL",
            "UPDATE items i JOIN wave_events e ON e.repeated_attempt_id=i.attempt_id SET i.pending_event_id=e.id WHERE i.state='enrolled' "
            "AND NOT EXISTS(SELECT 1 FROM attempts a JOIN attempts p ON p.id=e.repeated_attempt_id WHERE a.document_id=p.document_id AND "
            "a.number=p.number+1)",
            "UPDATE publications p JOIN attempts a ON a.document_id=p.document_id JOIN wave_events e ON e.repeated_attempt_id=a.id SET "
            "p.pending_event_id=e.id WHERE p.status='retry' AND a.number=(SELECT MAX(n.number) FROM attempts n WHERE "
            "n.document_id=p.document_id)",
            "INSERT INTO wave_events (kind,restore_document_id) SELECT 'restore',r.document_id FROM restores r WHERE NOT EXISTS(SELECT 1 "
            "FROM wave_events e WHERE e.restore_document_id=r.document_id) ORDER BY r.id",
            "UPDATE attempts a JOIN wave_events e ON e.restore_document_id=a.document_id SET a.event_id=e.id WHERE a.event_id IS NULL",
            "UPDATE availability_changes c JOIN restores r ON r.id=c.restore_id JOIN attempts a ON a.document_id=r.document_id AND "
            "a.outcome='restored' SET c.attempt_id=a.id WHERE c.attempt_id IS NULL AND (SELECT COUNT(*) FROM attempts x WHERE "
            "x.document_id=r.document_id AND x.outcome='restored')=1",
            "UPDATE availability_changes c JOIN publications p ON p.id=c.publication_id JOIN attempts a ON a.document_id=p.document_id AND "
            "a.outcome='published' SET c.attempt_id=a.id WHERE c.attempt_id IS NULL AND (SELECT COUNT(*) FROM attempts x WHERE "
            "x.document_id=p.document_id AND x.outcome='published')=1",
            "UPDATE writer_state_changes w JOIN wave_events e ON e.restore_document_id=w.document_id SET w.event_id=e.id WHERE w.event_id "
            "IS NULL",
            "UPDATE publication_items p JOIN publications q ON q.id=p.publication_id JOIN documents d ON d.id=q.document_id SET "
            "p.first_publication=NOT JSON_CONTAINS_PATH(d.body,'one',CONCAT('$.items[',p.position,'].prior_served')) WHERE "
            "p.first_publication IS NULL AND JSON_TYPE(JSON_EXTRACT(d.body,CONCAT('$.items[',p.position,']')))='OBJECT'",
            "INSERT IGNORE INTO item_state_change_parents SELECT id,attempt_id FROM item_state_changes WHERE attempt_id IS NOT NULL",
            "INSERT IGNORE INTO attempt_parents SELECT a.id,r.id FROM availability_changes c JOIN availability_changes old ON "
            "old.output_id=c.output_id AND old.id=(SELECT MAX(x.id) FROM availability_changes x WHERE x.output_id=c.output_id AND "
            "x.id<c.id) JOIN restores restore ON restore.id=old.restore_id JOIN attempts r ON r.document_id=restore.document_id AND "
            "r.outcome='restored' JOIN publications pub ON pub.id=c.publication_id JOIN attempts a ON a.document_id=pub.document_id AND "
            "a.outcome='published' WHERE c.available AND NOT old.available AND a.event_id IS NULL AND (SELECT COUNT(*) FROM attempts x "
            "WHERE x.document_id=r.document_id AND x.outcome='restored')=1 AND (SELECT COUNT(*) FROM attempts x WHERE "
            "x.document_id=a.document_id AND x.outcome='published')=1",
            "INSERT IGNORE INTO item_pending_parents SELECT i.id,i.attempt_id FROM items i JOIN attempts a ON a.id=i.attempt_id WHERE "
            "i.state='built' AND NOT EXISTS(SELECT 1 FROM outputs o WHERE o.request_id=a.document_id)",
            "INSERT IGNORE INTO item_pending_parents SELECT i.id,a.id FROM items i JOIN attempts build ON build.id=i.attempt_id JOIN "
            "outputs o ON o.request_id=build.document_id JOIN availability_changes c ON c.output_id=o.id AND c.id=(SELECT MAX(x.id) FROM "
            "availability_changes x WHERE x.output_id=o.id) JOIN restores r ON r.id=c.restore_id JOIN attempts a ON "
            "a.document_id=r.document_id AND a.outcome='restored' WHERE i.state='built' AND NOT c.available AND (SELECT COUNT(*) FROM "
            "attempts x WHERE x.document_id=a.document_id AND x.outcome='restored')=1",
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
            createSchema(schema.find("ALTER TABLE wave_events"), done, schema.find("CREATE TABLE IF NOT EXISTS disabled_rebuilds"));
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
