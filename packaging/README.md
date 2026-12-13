# Install and operate core-ci

**First installation?** Start with an empty, dedicated MariaDB database and
leave dispatch paused until you’ve checked the configuration. **Replacing
an existing daemon?** Read [Upgrade safely](#upgrade-safely) first. On Debian
the package can restart an active service and the new daemon can begin
migrating immediately.

This guide describes the native packages built with the `/usr` prefix.
The installed example sits beside this document. Paths referring to source
files elsewhere in the guide are relative to the source repository.

## Before you install

- Choose a package for the host’s distribution, release and architecture.
  Check the native transaction, including exact SNode.C and IDP client
  versions, against your approved feed. Review unexpected replacements,
  downgrades and removals before proceeding.
- Provide systemd with credential support, MariaDB and a reachable HTTPS
  origin. The package supplies the database client integration. You provide
  the database server, identity provider, GitHub App and workflows.
- Check that GitHub and the runners can reach the callback origin. The
  service needs outbound access to GitHub and the IDP and a connection
  to MariaDB. Keep clocks synchronized for signed requests.

On an approved host with the package repository configured, choose the
matching package manager. Review the transaction before accepting it.

| Host | Preview | Install |
| --- | --- | --- |
| Debian family | `apt-get -s install core-ci` | `sudo apt-get install core-ci` |
| RPM family | `dnf --assumeno install core-ci` | `sudo dnf install core-ci` |

The package creates the `coreci` system account through systemd-sysusers.
A fresh installation leaves activation to you. The executable is
`/usr/bin/core-ci` and the unit is **`coreci.service`**.

## Configure a new service

Copy the [example](coreci.conf.example) **once**, before editing. The
package doesn’t manage your live configuration. These commands assume
`/etc/coreci/coreci.conf` doesn’t exist yet.

```sh
sudo install -d -o root -g coreci -m 0750 /etc/coreci
sudo install -o root -g coreci -m 0640 /usr/share/doc/core-ci/coreci.conf.example /etc/coreci/coreci.conf
sudoedit /etc/coreci/coreci.conf
```

Replace the placeholders. Keep application options under `[coreci]` and
listener settings under their named sections. Use absolute paths readable
by `coreci`. The unit protects home directories and has a private `/tmp`.
Keep secrets in separate operator-managed files outside the dashboard
directory, for example root-owned with group `coreci` and mode `0640`.
For password and HMAC files the daemon removes one final LF and rejects
embedded NUL bytes.

### Database and dispatch

Provision the database and login before startup. Set `db-name`, `db-user`
and `db-password-file`. For a local socket, `db-host` defaults to `localhost`
and `db-socket` can override the client socket. For TCP specify the host
and, if needed, `db-port` (0 selects the client default).

Scope the account to this database. Normal state changes need `SELECT`,
`INSERT`, `UPDATE` and `DELETE`. Provide **`CREATE` and `ALTER` across
the scheduler database** for bootstrap and migrations. Even a fresh
schema ends with an `ALTER TABLE` adding a foreign key. Upgrades change
multiple tables, so an old grant limited to `control` is insufficient.

The daemon acquires a single writer lock and initializes an empty database
from its embedded schema. The installed `/usr/share/core-ci/Schema.sql` is
a reference. Running it by hand skips the daemon’s initialization steps.
Keep unrelated tables out of this database.

Set **`dispatch-paused=true`** as in the example. This only seeds a new
database. After that, **Pause** and **Resume** persist across restarts.
Editing the file cannot pause an existing scheduler.

### HTTPS and dashboard sign-in

1. Set `callback-base-url` to the public HTTPS origin, including the port
   if needed. The example listens on `0.0.0.0:8443` under `[coreci.local]`.
   The optional `[coreci-redirect]` listener is disabled by default in the
   example. Its local port is 8080.
2. Check `systemctl cat coreci.service`. The packaged unit loads
   `fullchain.pem` and `privkey.pem` from `/etc/letsencrypt/live/snodec-idp/`
   through `LoadCredential`. Its TLS command-line arguments override the
   `[coreci.tls]` paths. If your certificate lives elsewhere, use a unit
   drop-in that resets the credential list and supplies both files under
   those same names. Reload systemd after editing a unit. Credentials are
   loaded when the service starts, so plan a restart after renewal. Verify
   the certificate covers the public host.
3. Register the exact public origin plus `/auth/callback` with the IDP.
   Set `idp-base-url`, `idp-client-id` and `idp-public-key-path`. The
   dashboard uses OAuth authorization code with PKCE, MFA, signature
   verification and introspection. Set `dashboard-users` to the allowed
   IDP **subject IDs**, comma-separated without spaces. Email addresses
   and display names aren’t substitutes for subjects.
4. If a proxy fronts the service, preserve the public origin, signed
   request bodies and streaming responses on `/events`. The example’s
   `[coreci.http.parser]` limits accommodate 25 MiB webhooks. Signed
   reports are limited to 1 MiB and other non-webhook bodies to 64 KiB.

### GitHub and workflows

| Setting | What to verify |
| --- | --- |
| `registry`, `target-catalog` | Defaults are `SNodeC/Packages:ci/registry.json` and `ci/targets.json` in that same repository. The registry lists allowed repositories. |
| `workflow-repository` | Defaults to `SNodeC/Packages`. Its `main` branch must provide compatible `build.yml`, `publish.yml` and `restore.yml` workflows. |
| `github-app-id`, `github-installation-id`, `github-app-key-file` | Use the App ID, installation ID and RSA PEM key. The installation must read registered sources, tags and declarations and dispatch, inspect and cancel workflow runs in the workflow repository. |
| `github-api-url`, `github-ca-cert` | Default API is `https://api.github.com`. Supply a custom CA file if required by the endpoint. |
| `webhook-secret-file` | Match the GitHub App webhook secret. Subscribe to **Push** events and deliver signed JSON to `POST /api/v1/github/webhook` for registry and source changes. |
| `callback-secret-file` | Match the workflows’ `CORECI_CALLBACK_SECRET`. Set their `CORECI_ORIGIN` variable to the service origin. Use a separate secret from the webhook. |

A workflow claims its operation and reports the final outcome through
signed `/api/v1/{requests,publications,restores}/{id}/claim` and
`…/report` requests. **Workflow run** webhooks don’t settle attempts.
An accepted final report releases the execution slot. For missing reports,
core-ci checks the Actions API. A completed run alone cannot prove a feed
change. See section 7, Y7–Y11 of `SPEC.md` for the workflow contract.

### Scheduling settings

Intervals are in seconds. Use the defaults until you have measurements for
your runners. In particular, account for the slowest architecture before
changing the queue deadline.

| Option | Default | Meaning |
| --- | ---: | --- |
| `github_slots` | 20 | Concurrent execution reservations, including jobs awaiting a runner |
| `batch-delay` | 120 | Time to collect builds for publication |
| `queue-deadline` | 1800 | Limit before an unclaimed attempt loses its reservation |
| `execution-deadline` | 21600 | Deadline after claim for a job without a report |
| `callback-grace` | 900 | Extra report window for a finished publication or restore |
| `run-poll` | 300 | Check known runs still missing a final report |
| `reconcile-interval` | 900 | Refresh repository discovery independently of run polling |

### Dashboard files

The default package directory is `/usr/share/core-ci/dashboard`. Startup
checks **all five** regular, readable files there — `index.html`, `style.css`,
`rows.js`, `app.js` and `timeline.js`. Keep the matching `geist-latin.woff2`
and `Geist-OFL.txt` alongside them. The User Guide ships in the page.
Help requests a reusable 1100 × 800 window at `/?guide`. The browser may
choose a tab instead. If you use a reverse proxy, preserve the query
string. The guide loads static assets and needs no scheduler connection.

Use `dashboard-assets` to select a complete alternate directory, such as
the absolute path to `app/dashboard` for development. The daemon opens
files on request and refuses final-component symlinks. It serves additional
files under `/dashboard-assets/<filename>` to authenticated users. Keep
private files elsewhere. After upgrading, check any override for stale
assets before diagnosing a browser error.

## Start and verify

After configuration, use the packaged unit so that credentials and SNode.C
instance selections match the configuration.

```sh
sudo systemctl start coreci.service
systemctl status coreci.service
journalctl -u coreci.service -b -n 100
```

1. Check the journal for configuration, writer lock, migration and listener
   errors. The service can be running while it retries a bind or waits for
   database access. A systemd status alone doesn’t confirm readiness.
2. Check `GET /api/v1/status.json`. Expect `discovery_ready` to become true
   and verify `paused`. The `ready` array lists queued item IDs. Public
   status, badges and `GET /api/v1/items/<percent-encoded-item-id>` are
   accessible independently of dashboard sign-in. Account for that when
   deciding who can reach the service.
3. Sign in at `/`. Check **Live**, the expected repositories and targets,
   pending work and the current publication if one exists. **Reconcile**
   refreshes discovery and can admit real releases.
4. Enable boot startup with `sudo systemctl enable coreci.service` if
   desired. Only **Resume** once the owner has authorized dispatch.

## Upgrade safely

For a release rollout, check the owner’s approval and the release gates in
`SPEC.md` section 8 separately. A successful package transaction doesn’t
authorize dispatch, a feed change or a new release.

1. Check the package transaction and service state. Pause dispatch, let
   existing work report and confirm the writer has settled. Record the
   current feed point, database epoch, schema version and installed package
   versions. The scheduler row in `control` holds `epoch` and `version`.
   Retain the previous packages and a protected configuration copy.
2. Make a consistent backup of the scheduler database and verify that it
   restores in isolation. Keep the original backup and its checksum. Ensure
   the service account has the migration privileges above **before** changing
   packages. Schema changes can span several committed statements.
3. Check the database path below. Upgrade through the package manager.
   On Debian, configuring an upgrade of an active service requests a
   restart through `deb-systemd-invoke`, subject to service policy.
   A stopped service stays stopped. The RPM hook reloads unit definitions
   under systemd but doesn’t request that restart. Plan an explicit restart
   when required and check which daemon is running.
4. Repeat the startup checks. Confirm schema **26**, the previous epoch,
   dispatch state, acknowledgements, publication and outstanding operations.
   Investigate differences before resuming. Never point an older binary at
   an upgraded database on the assumption that it will downgrade the schema.

| Starting database | Procedure |
| --- | --- |
| Empty | Let core-ci create schema 26 and initialize its own epoch. |
| Scheduler schema 26 | Reopen the existing database with the matching table set. |
| Scheduler schemas 18–25 | The daemon upgrades in place. The 25 → 26 step moves causes to individual attempts and reconstructs retry and restore Waves from recorded evidence. Missing history stays unknown. |
| Scheduler schemas 13–17 | Upgrade through core-ci v2.0.6 first. Verify the intermediate result before continuing. |
| Other or incomplete database | Stop and establish its provenance. Don’t change the version row to bypass a failed check. |

If MariaDB denies a required operation, check the exact table and privilege
in the journal with the database administrator. The daemon retries after
a permission failure. Check recovery before issuing another restart.

## Recover without losing history

**A job lost contact.** Check its Try, run ID and the journal. Recovery
uses persisted claims and Actions observations. An observed Build completion
without a final report fails the Try. A writer can still be in its report
grace period. After an uncertain response, verify the recorded outcome
before submitting another action.

**A publication failed.** Check the plan and the individual results. If
offered, **Retry publication** reuses the frozen plan. An expired artifact
or changed served checksum may require a new Build revision instead.

**The feed must return to a retained point.** A restore affects every
consumer. On Publication, check the point, date and output count. A point
being rotated is temporarily unavailable. Confirm once and follow the
restore Wave. Dispatch pauses while ongoing builds and the writer settle.
A successful restore changes effective membership and keeps later history
and revision high-water marks. Check the resulting feed and any pending
republication before the owner resumes dispatch.

**The database itself needs recovery.** Keep dispatch isolated. A feed
restore cannot reconstruct scheduler history. Recover the verified backup
with a compatible daemon in isolation and account for any later runs and
feed changes before reconnecting. The daemon learns feed changes from
validated reports and cannot rebuild its database by scanning the feed.

## Historical X-to-Y cutover only

The original Contract X **schema 11** transition used a fresh, paused Y
database. This procedure applies only to that migration. Preserve the X
backup and rollback environment, quiesce X and verify the pre-x rollback
point with empty Y membership. From the source root, the historical tool
checks the backup digest in a disposable MariaDB instance and prints the
revision-floor transaction for review.

```sh
python3 tests/revision_floor.py --dump "$BACKUP" --dump-sha256 "$DIGEST" --sql
```

Only the approved cutover applies that transaction. Floors stay in
`revision_seeds` until enrollment transfers them to the item. Consult
`SPEC.md` section 8 for the original cutover and rollback gates. Never seed
a routine upgrade from that backup.
