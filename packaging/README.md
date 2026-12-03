# core-ci package operations

The package installs the core-ci daemon, its service unit, dashboard assets,
Contract X schema, and an example configuration. Service activation is an
operator action. See IMPLEMENTATION-X.md for the quiesce, backup, staging,
and production gates.

SNode.C reads application settings from the coreci section. Listener and TLS
settings belong to the coreci and coreci-redirect WebApp instances. Use the
instance selections in the supplied systemd unit. Application settings and
secret-file paths come from the SNode.C configuration.

Set `dashboard-assets` in the coreci section to use a directory containing
`index.html`, `style.css`, and `app.js`. Additional files with simple filenames
are served at `/dashboard-assets/<filename>` after dashboard authentication.
Use the files in `/usr/share/core-ci/dashboard` as a starting point for custom sets.
Leave the setting empty for the compiled-in dashboard. The daemon must be able
to read the selected asset files.

The status and SSE models expose scheduler-ordered item IDs in `ready`.
Consumers that previously used the readiness boolean should use
`discovery_ready`. Fetch attempt history and retained ledger entries from
`GET /api/v1/items/<percent-encoded-item-id>` when needed.

For a schema 9 database, stop core-ci, take a verified backup, and execute
`migrate-inventory-v9.sql` against that database before starting a schema 10
daemon. Use the SQL client without `--force` so an error aborts the transaction.
For a schema 10 database, use the same backup and stop procedure before executing
`migrate-attempts-v10.sql`. A new installation uses schema 11.

While paused and with the service stopped, seed revision floors as the next allowable revision for each
`package/version/target`. Import matched legacy publication dates into
`legacy_dates` with keys `package/version/revision/target` and Unix seconds as
values. These values come from the verified old database backup and the pre-x
ledger using the rules in X5 and X6. Use the cutover timestamp plus 30 days in
`retirement_at`. Each seed is a row in `coreci_records` with its section,
record key, and JSON payload. Scalar records use an empty key. The section for
revision floors is `revisions`.

Before resetting staging, stop the writer and save and verify the database
backup. Record the staging snapshot refs and exact commits. Carry forward the
publication counter and revision high-water marks to prevent ID reuse. If the
reset preserves rollback points, seed `rollback` from the previous committed
state, in reconciliation order. Verify each of its refs still points to the
recorded commit. Copy any additional snapshots retained for evidence to an
archive outside `refs/snapshots/feed-staging/` before starting the new wave.
The publisher applies normal snapshot pruning inside that namespace.

The initial `dispatch-paused` setting is applied once on the new database.
Later Pause and Resume actions are persisted and survive service restarts.
The `qualification_fault` option accepts `after_push:<token>` on feed-staging
only. Keep the token in staging configuration for the restart check in T4.
