# core-ci package operations

The package installs the core-ci daemon, its service unit, dashboard assets,
Contract Y schema, and an example configuration. Service activation is an
operator action. See §8 of SPEC.md for the review, cutover and unpause gates.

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
`discovery_ready`. Fetch attempt history and published outputs from
`GET /api/v1/items/<percent-encoded-item-id>` when needed.

Use a fresh schema 12 database at cutover. Seed revision high-water marks from
the verified production database backup. `tests/revision_floor.py --dump BACKUP --dump-sha256 DIGEST --sql` emits the transaction for the paused Y database. Floors for future admissions remain in `revision_seeds` until the enrollment transaction transfers them to the item. Record the pre-x rollback point
with empty Y membership. Keep the daemon paused during cutover. The initial
`dispatch-paused` option applies only when creating the database. Pause and
Resume actions survive restarts.
