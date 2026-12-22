CREATE TABLE IF NOT EXISTS control (
    name VARCHAR(32) PRIMARY KEY, version INT NOT NULL,
    epoch CHAR(36) NOT NULL UNIQUE DEFAULT (UUID())
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS repositories (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(160) NOT NULL UNIQUE,
    branch VARCHAR(255) NOT NULL,
    ci_commit CHAR(40) NOT NULL,
    ci_tree CHAR(40) NOT NULL,
    declaration JSON,
    propagation_paused BOOLEAN NOT NULL DEFAULT FALSE
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS packages (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL UNIQUE,
    repository_id BIGINT UNSIGNED NOT NULL REFERENCES repositories(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS targets (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL UNIQUE,
    environment JSON
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS releases (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    package_id BIGINT UNSIGNED NOT NULL REFERENCES packages(id),
    version VARCHAR(100) NOT NULL,
    source_commit CHAR(40) NOT NULL,
    declaration JSON,
    admitted_at BIGINT, admitted_by VARCHAR(255),
    check_number BIGINT UNSIGNED NOT NULL DEFAULT 0,
    verification_only BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (package_id,version,check_number)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS passes (
    id BIGINT UNSIGNED PRIMARY KEY,
    opened_at BIGINT NOT NULL, scanned BOOLEAN NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS documents (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    operation VARCHAR(100) NOT NULL UNIQUE,
    kind ENUM('build','publish','restore') NOT NULL,
    body LONGTEXT NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wave_events (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, at BIGINT,
    kind ENUM('admission','catalog or registration change','publication repair','retry','restore','automatic rebuild enabled') NOT NULL,
    catalog_commit CHAR(40), release_id BIGINT UNSIGNED REFERENCES releases(id),
    publication_document_id BIGINT UNSIGNED REFERENCES documents(id),
    started_by VARCHAR(255), repeated_attempt_id BIGINT UNSIGNED,
    restore_document_id BIGINT UNSIGNED UNIQUE REFERENCES documents(id),
    requested_action ENUM('retry','rebuild'), settled_at BIGINT
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wave_event_targets (
    event_id BIGINT UNSIGNED NOT NULL REFERENCES wave_events(id),
    target_id BIGINT UNSIGNED NOT NULL REFERENCES targets(id),
    PRIMARY KEY (event_id,target_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wave_event_registrations (
    event_id BIGINT UNSIGNED NOT NULL REFERENCES wave_events(id),
    repository_id BIGINT UNSIGNED NOT NULL REFERENCES repositories(id),
    registered BOOLEAN NOT NULL, PRIMARY KEY (event_id,repository_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS attempts (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    document_id BIGINT UNSIGNED NOT NULL REFERENCES documents(id),
    number INT UNSIGNED NOT NULL,
    run_state ENUM('dispatched','claimed','completed','superseded') NOT NULL,
    dispatch_state ENUM('pending','sent') NOT NULL,
    run_id BIGINT UNSIGNED,
    claimed_at BIGINT, completed_at BIGINT,
    dispatched_at BIGINT NOT NULL, poll_at BIGINT NOT NULL, retry_at BIGINT,
    dispatch_failures INT UNSIGNED NOT NULL DEFAULT 0,
    uncertain BOOLEAN NOT NULL DEFAULT FALSE,
    cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
    cancel_sent BOOLEAN NOT NULL DEFAULT FALSE,
    settled BOOLEAN NOT NULL DEFAULT FALSE,
    conclusion VARCHAR(40), outcome ENUM('built','failed','published','restored'), reason TEXT NOT NULL,
    report_digest CHAR(64), artifact_id BIGINT UNSIGNED, artifact_digest CHAR(64),
    event_id BIGINT UNSIGNED REFERENCES wave_events(id), final_pass BIGINT UNSIGNED,
    UNIQUE (document_id,number), INDEX (run_state,poll_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS attempt_timings (
    attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id), name VARCHAR(100) NOT NULL,
    seconds BIGINT NOT NULL, PRIMARY KEY (attempt_id,name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS artifact_splits (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    file VARCHAR(255) NOT NULL, name VARCHAR(240) NOT NULL, version VARCHAR(255) NOT NULL,
    arch VARCHAR(100) NOT NULL, sha256 CHAR(64) NOT NULL, runtime_dependencies JSON NOT NULL, provides JSON NOT NULL,
    UNIQUE (attempt_id,file), UNIQUE (attempt_id,name), INDEX (name)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS revision_seeds (
    package VARCHAR(100) NOT NULL, version VARCHAR(100) NOT NULL, target VARCHAR(100) NOT NULL,
    next_revision BIGINT UNSIGNED NOT NULL CHECK (next_revision > 0),
    PRIMARY KEY (package,version,target)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS items (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    release_id BIGINT UNSIGNED NOT NULL REFERENCES releases(id),
    target_id BIGINT UNSIGNED NOT NULL REFERENCES targets(id),
    state ENUM('enrolled','processing','built','published','failed','passed','archived') NOT NULL,
    disposition ENUM('','queued','blocked','unsupported','publication failed') NOT NULL DEFAULT '',
    reason TEXT NOT NULL,
    eligible BIGINT UNSIGNED NOT NULL,
    selected_revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
    next_revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
    identity CHAR(64),
    attempt_id BIGINT UNSIGNED REFERENCES attempts(id),
    enrolled_at BIGINT,
    pending_event_id BIGINT UNSIGNED REFERENCES wave_events(id),
    UNIQUE (release_id,target_id), INDEX (state,eligible)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS requests (
    document_id BIGINT UNSIGNED PRIMARY KEY REFERENCES documents(id),
    item_id BIGINT UNSIGNED NOT NULL REFERENCES items(id),
    revision BIGINT UNSIGNED NOT NULL,
    identity CHAR(64) NOT NULL,
    path_prefix VARCHAR(512) NOT NULL, family VARCHAR(20) NOT NULL, registered BOOLEAN NOT NULL,
    UNIQUE (item_id,revision)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS publications (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    document_id BIGINT UNSIGNED NOT NULL UNIQUE REFERENCES documents(id),
    resulting_commit CHAR(40), settled_at BIGINT, predecessor VARCHAR(100), rotate_point BIGINT UNSIGNED,
    status ENUM('active','retry','published','failed','ineligible') NOT NULL, reason TEXT NOT NULL,
    pending_event_id BIGINT UNSIGNED REFERENCES wave_events(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS rollback_points (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL UNIQUE,
    publication_id BIGINT UNSIGNED REFERENCES publications(id),
    target_commit CHAR(40) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS restores (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    document_id BIGINT UNSIGNED NOT NULL UNIQUE REFERENCES documents(id),
    point_id BIGINT UNSIGNED NOT NULL REFERENCES rollback_points(id),
    status ENUM('waiting','active','restored','failed','canceled') NOT NULL, reason TEXT NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS outputs (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    request_id BIGINT UNSIGNED NOT NULL UNIQUE REFERENCES requests(document_id),
    artifact_attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    published_at BIGINT NOT NULL,
    effective BOOLEAN NOT NULL,
    INDEX (effective,published_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS edges (
    consumer_id BIGINT UNSIGNED NOT NULL REFERENCES items(id),
    producer_id BIGINT UNSIGNED NOT NULL REFERENCES items(id),
    PRIMARY KEY (consumer_id,producer_id), INDEX (producer_id,consumer_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS frozen_bindings (
    request_id BIGINT UNSIGNED NOT NULL REFERENCES requests(document_id),
    output_id BIGINT UNSIGNED NOT NULL REFERENCES outputs(id),
    position INT UNSIGNED NOT NULL, UNIQUE (request_id,position),
    PRIMARY KEY (request_id,output_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS inventory (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    output_id BIGINT UNSIGNED NOT NULL REFERENCES outputs(id),
    path VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    split_id BIGINT UNSIGNED NOT NULL REFERENCES artifact_splits(id), served_sha256 CHAR(64) NOT NULL,
    UNIQUE (output_id,path)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS publication_items (
    publication_id BIGINT UNSIGNED NOT NULL REFERENCES publications(id), position INT UNSIGNED NOT NULL,
    attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    result ENUM('published','rejected'), failure VARCHAR(64), reason TEXT, PRIMARY KEY (publication_id,position),
    first_publication BOOLEAN, UNIQUE (publication_id,attempt_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS publication_retirements (
    publication_id BIGINT UNSIGNED NOT NULL REFERENCES publications(id), output_id BIGINT UNSIGNED NOT NULL REFERENCES outputs(id),
    PRIMARY KEY (publication_id,output_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS retention_marks (
    output_id BIGINT UNSIGNED PRIMARY KEY REFERENCES outputs(id),
    publication_id BIGINT UNSIGNED NOT NULL REFERENCES publications(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS rollback_members (
    point_id BIGINT UNSIGNED NOT NULL REFERENCES rollback_points(id),
    output_id BIGINT UNSIGNED NOT NULL REFERENCES outputs(id),
    PRIMARY KEY (point_id,output_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS dispatch_changes (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    changed_at BIGINT, changed_by VARCHAR(255) NOT NULL, paused BOOLEAN NOT NULL,
    restore_id BIGINT UNSIGNED REFERENCES restores(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS attempt_actions (
    attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    action ENUM('retry','acknowledge') NOT NULL,
    acted_at BIGINT, acted_by VARCHAR(255),
    PRIMARY KEY (attempt_id,action)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS availability_changes (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    output_id BIGINT UNSIGNED NOT NULL REFERENCES outputs(id),
    at BIGINT NOT NULL, available BOOLEAN NOT NULL,
    publication_id BIGINT UNSIGNED REFERENCES publications(id),
    restore_id BIGINT UNSIGNED REFERENCES restores(id),
    attempt_id BIGINT UNSIGNED REFERENCES attempts(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS item_state_changes (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    item_id BIGINT UNSIGNED NOT NULL REFERENCES items(id),
    at BIGINT NOT NULL, state VARCHAR(20) NOT NULL, disposition VARCHAR(32) NOT NULL, reason TEXT NOT NULL,
    attempt_id BIGINT UNSIGNED REFERENCES attempts(id), blocker_id BIGINT UNSIGNED REFERENCES items(id),
    blocking_subject JSON, event_id BIGINT UNSIGNED REFERENCES wave_events(id),
    reason_code VARCHAR(64), INDEX (item_id,id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS writer_state_changes (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    document_id BIGINT UNSIGNED NOT NULL REFERENCES documents(id),
    at BIGINT NOT NULL, state VARCHAR(20) NOT NULL, reason TEXT NOT NULL, event_id BIGINT UNSIGNED REFERENCES wave_events(id),
    attempt_id BIGINT UNSIGNED REFERENCES attempts(id),
    INDEX (document_id,id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS prerequisite_selections (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    item_id BIGINT UNSIGNED NOT NULL REFERENCES items(id),
    prerequisite VARCHAR(100) NOT NULL,
    producer_id BIGINT UNSIGNED REFERENCES items(id),
    output_id BIGINT UNSIGNED REFERENCES outputs(id),
    bound_at BIGINT NOT NULL, event_id BIGINT UNSIGNED REFERENCES wave_events(id),
    INDEX (item_id,prerequisite,id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS state_acknowledgements (
    state_change_id BIGINT UNSIGNED PRIMARY KEY REFERENCES item_state_changes(id),
    acknowledged_at BIGINT, acknowledged_by VARCHAR(255)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS attempt_parents (
    attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    parent_attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    PRIMARY KEY (attempt_id,parent_attempt_id), INDEX (parent_attempt_id,attempt_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS item_pending_parents (
    item_id BIGINT UNSIGNED NOT NULL REFERENCES items(id),
    parent_attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    PRIMARY KEY (item_id,parent_attempt_id), INDEX (parent_attempt_id,item_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pass_events (
    pass_id BIGINT UNSIGNED NOT NULL REFERENCES passes(id),
    event_id BIGINT UNSIGNED NOT NULL REFERENCES wave_events(id),
    PRIMARY KEY (pass_id,event_id), INDEX (event_id,pass_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS item_state_change_parents (
    state_change_id BIGINT UNSIGNED NOT NULL REFERENCES item_state_changes(id),
    parent_attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    PRIMARY KEY (state_change_id,parent_attempt_id), INDEX (parent_attempt_id,state_change_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS prerequisite_selection_parents (
    selection_id BIGINT UNSIGNED NOT NULL REFERENCES prerequisite_selections(id),
    parent_attempt_id BIGINT UNSIGNED NOT NULL REFERENCES attempts(id),
    PRIMARY KEY (selection_id,parent_attempt_id), INDEX (parent_attempt_id,selection_id)
) ENGINE=InnoDB;

ALTER TABLE wave_events ADD FOREIGN KEY IF NOT EXISTS fk_wave_repeated_attempt (repeated_attempt_id) REFERENCES attempts(id);

CREATE TABLE IF NOT EXISTS disabled_rebuilds (
    consumer_id BIGINT UNSIGNED NOT NULL REFERENCES repositories(id),
    provider_id BIGINT UNSIGNED NOT NULL REFERENCES repositories(id),
    PRIMARY KEY (consumer_id,provider_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS wave_changes (
    event_id BIGINT UNSIGNED NOT NULL REFERENCES wave_events(id), sequence BIGINT UNSIGNED NOT NULL,
    changed_at BIGINT NOT NULL, changed_by VARCHAR(255) NOT NULL,
    dispatch ENUM('active','paused','canceled') NOT NULL, next_attempt BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (event_id,sequence)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS rebuild_setting_changes (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    provider_id BIGINT UNSIGNED NOT NULL REFERENCES repositories(id),
    consumer_id BIGINT UNSIGNED REFERENCES repositories(id),
    enabled BOOLEAN NOT NULL, changed_by VARCHAR(255) NOT NULL, changed_at BIGINT NOT NULL,
    event_id BIGINT UNSIGNED REFERENCES wave_events(id)
) ENGINE=InnoDB;
