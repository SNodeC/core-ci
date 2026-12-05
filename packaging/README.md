# core-ci package operations

The package installs the core-ci daemon, its service unit, dashboard assets,
scheduler database schema, and an example configuration. Operators start the service after initial configuration. On a Debian package
upgrade, an active coreci.service restarts through the system service policy.
A stopped service stays stopped. The daemon preserves its database epoch,
dispatch setting, and failure acknowledgements through the restart. See §8 of SPEC.md for the review, cutover and unpause gates.

SNode.C reads application settings from the coreci section. Listener and TLS
settings belong to the coreci and coreci-redirect WebApp instances. Use the
instance selections in the supplied systemd unit. Application settings and
secret-file paths come from the SNode.C configuration.

Subscribe the GitHub App to the **Workflow run** event for the configured
workflow repository. Use its existing signed webhook endpoint,
`POST /api/v1/github/webhook`. A publication's final report records the feed
result. GitHub's completion delivery releases its run slot. A missed delivery
is reconciled on restart or at the queue or execution deadline.

Set `dashboard-assets` in the coreci section to use a directory containing
`index.html`, `style.css`, and `app.js`. Additional files with simple filenames
are served at `/dashboard-assets/<filename>` after dashboard authentication.
The package defaults to `/usr/share/core-ci/dashboard`. Development builds can
select the source directory `app/dashboard`. Required files must be readable at
startup. Replacing a file takes effect on its next request.

The status and SSE models expose scheduler-ordered item IDs in `ready`.
Consumers that previously used the readiness boolean should use
`discovery_ready`. Fetch attempt history and published outputs from
`GET /api/v1/items/<percent-encoded-item-id>` when needed.

core-ci creates and upgrades its MariaDB schema on startup on every distribution.
Provision its account with SELECT, INSERT, UPDATE and DELETE on the configured
database, CREATE for initial setup, and ALTER for migrations. To upgrade an
existing schema 13 database with a restricted account, ALTER on the
`attempts` table alone suffices in addition to the normal data privileges.
If MariaDB denies the operation, the daemon logs the missing table permission.
After the DBA grants it, the same process retries and completes the migration.

Use a fresh database for the original X-to-Y cutover. Seed revision high-water marks from
the verified production database backup. `tests/revision_floor.py --dump BACKUP --dump-sha256 DIGEST --sql` emits the transaction for the paused Y database. Floors for future admissions remain in `revision_seeds` until the enrollment transaction transfers them to the item. Record the pre-x rollback point
with empty Y membership. Keep the daemon paused during cutover. The initial
`dispatch-paused` option applies only when creating the database. Pause and
Resume actions survive restarts.
