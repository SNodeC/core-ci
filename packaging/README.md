# Install and operate core-ci

**First installation?** Start with an empty, dedicated MariaDB database and
leave dispatch paused until you’ve checked the configuration. **Replacing
an existing daemon?** Read [Upgrade safely](#upgrade-safely) first. On Debian
the package can restart an active service and the new daemon can begin
migrating immediately.

[Install](#install-the-native-package) · [Configure](#configure-a-new-service) ·
[Verify startup](#start-and-verify) · [Operate](#normal-operation) ·
[Upgrade](#upgrade-safely) · [Recover](#recover-without-losing-history)

The installed guide includes every step in text. Its diagrams load from
GitHub when your Markdown reader allows remote images.

## Before you install

If you only want to use packages built by core-ci, follow the
[feed instructions](https://github.com/SNodeC/Packages#installation)
for your distribution. The daemon is for the operator who coordinates
builds and changes to a feed.

**Decide which feed this service owns.** The example names the SNode.C
repositories. For a separate deployment, supply your own registry and
workflow repository. Assign one scheduler to the feed. A new database
doesn’t inherit the publisher’s history. If the feed already serves packages,
establish which database and publication point belong to it before starting.
See [recovery](#recover-without-losing-history) if they’ve become separated.

The native package provides the daemon, dashboard, systemd unit,
database client integration and an example configuration. Arrange the
following with the people who operate each service.

| Dependency | What you need before startup |
| --- | --- |
| Host and database | A systemd host with credential support, a MariaDB server and a dedicated [database and login](#database-and-dispatch). |
| Network and TLS | A public HTTPS origin with a matching certificate. GitHub sends webhooks there, runners claim and report there, and browsers return there after sign-in. |
| Identity provider (IDP) | A reachable issuer, registered dashboard client, verification key and the subject IDs of operators allowed to sign in. |
| GitHub | A GitHub App installation, registered sources, a target catalog and a [prepared workflow repository](#github-and-workflows) with runners, a feed and signing keys. |

The daemon must reach MariaDB, the GitHub API and the IDP. Browsers must
also reach the IDP. Keep clocks synchronized for signed requests. Allow
time to coordinate both sides of each connection before enabling dispatch.

![GitHub webhooks, runners and browsers connect to one HTTPS origin. The daemon reaches the GitHub API, MariaDB and the IDP. Browsers also reach the IDP.][connections]

*Arrows show who opens each connection. Check that runners can reach the service even if you can already sign in.*

## Install the native package

Choose a [declared core-ci target](https://github.com/SNodeC/core-ci/blob/main/ci/README.md#where-core-ci-builds)
matching the host. A catalog entry alone doesn’t guarantee a package is
available. To use the SNode.C feed, follow its repository setup through
the point where the package manager can read the signed indexes.

- [Debian, Ubuntu and Raspberry Pi OS](https://github.com/SNodeC/Packages#debian-ubuntu-and-raspberry-pi-os)
  use APT. Set the distribution as well as the codename. For core-ci on
  Raspberry Pi OS arm64 use `distribution=raspberrypios` and choose
  `codename=bookworm` or `codename=trixie` to match the installed system.
- [Fedora and Rocky Linux](https://github.com/SNodeC/Packages#fedora-and-rocky-linux)
  use the RPM repository for the host’s distribution, release and architecture.

Before trusting the APT/RPM key, compare its full fingerprint with the
[feed maintainer’s published fingerprint](https://github.com/SNodeC/Packages#key-fingerprints)
and your approved trust record. Keep signature checks enabled. Replace
the example’s final `snodec` installation with the transaction below.
Check the proposed SNode.C component versions for unexpected downgrades,
removals or replacements. The daemon includes the statically linked IDP
client. You still need a configured identity provider. Upgrades leave
previously requested development packages and full installations in place.

| Host | Preview | Install |
| --- | --- | --- |
| Debian family | `apt-get -s install core-ci` | `sudo apt-get install core-ci` |
| RPM family | `dnf --assumeno install core-ci` | `sudo dnf install core-ci` |

The package creates the `coreci` system account through systemd-sysusers.
A fresh installation leaves activation to you. The executable is
`/usr/bin/core-ci` and the unit is **`coreci.service`**.

## Configure a new service

These paths assume the native package’s `/usr` prefix. The installed
guide and [configuration example](coreci.conf.example) are together in
`/usr/share/doc/core-ci/`. For the matching specification, open
[the core-ci repository](https://github.com/SNodeC/core-ci), select the
tag for the installed version and read `SPEC.md` at that tag.

Copy the example **once**, before editing. The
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

Have the database administrator create an empty database and a dedicated
login restricted to the host the daemon connects from. Confirm that the
login can connect to that database using the intended socket or TCP route.
Keep the database administrator’s credentials out of the service.

Set `db-name`, `db-user` and `db-password-file`. For a local socket,
`db-host` defaults to `localhost`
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
database. The global dispatch setting then persists across restarts.
Editing the file cannot pause an existing scheduler. A pause prevents
new Builds and publications from starting. Discovery and admission can
still populate the queue, and an authorized restore can run while paused.

![An empty database takes its initial pause setting from configuration. On restart the saved dispatch history wins. Check paused and discovery_ready on the status endpoint.][pause-state]

### HTTPS and dashboard sign-in

1. Set `callback-base-url` to the public HTTPS origin, including the port
   if needed. Use the same origin for `CORECI_ORIGIN`, without a path,
   query or fragment. The example listens on `0.0.0.0:8443` under
   `[coreci.local]`.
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
3. For a packaged IDP, see [server configuration](https://github.com/SNodeC/snode.c-idp/blob/main/docs/package-deployment.md#8-configure-the-deployment).
   The client library alone doesn’t run an IDP. In the provider’s
   `clients` mapping ([`IDP_CLIENTS` for direct configuration](https://github.com/SNodeC/snode.c-idp/blob/main/docs/idp-and-client-guide.md#idp-configuration)),
   register the exact public origin plus `/auth/callback` under the client
   ID. Include any nonstandard port. Set `idp-base-url` to the issuer
   origin and `idp-client-id` to that client ID. Point `idp-public-key-path`
   to the public PEM for the issuer’s token signing key. Keep the private
   signing key on the IDP. The dashboard uses OAuth authorization code
   with PKCE, MFA, signature verification and introspection. Set
   `dashboard-users` to the allowed
   IDP **subject IDs**, comma-separated without spaces. Email addresses
   and display names aren’t substitutes for subjects. Ask the IDP
   administrator for each user’s `sub` value. Treat this as operator
   access. The same allowlist protects dashboard actions and views.
4. If a proxy fronts the service, preserve the public origin, signed
   request bodies and streaming responses on `/events`. The example’s
   `[coreci.http.parser]` limits accommodate 25 MiB webhooks. Signed
   reports are limited to 1 MiB and other non-webhook bodies to 64 KiB.

### GitHub and workflows

[Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)
and install it for the repositories this scheduler needs. Use **Contents
(read)** for declarations, commits and tags, **Metadata (read)** for
repository discovery and **Actions (read and write)** for
[workflow dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event),
run inspection and cancellation. The daemon uses one installation ID.
Check its repository selection whenever you register another source.
The dashboard’s OAuth callback belongs to the IDP. GitHub needs the
webhook URL below.

| Setting | What to verify |
| --- | --- |
| `registry`, `target-catalog` | Defaults are `SNodeC/Packages:ci/registry.json` and `ci/targets.json` in that same repository. The registry lists allowed repositories. |
| `workflow-repository` | Defaults to `SNodeC/Packages`. Its `main` branch must provide compatible `build.yml`, `publish.yml` and `restore.yml` workflows. |
| `github-app-id`, `github-installation-id`, `github-app-key-file` | Supply the numeric App ID and installation ID, then the path to the App’s private RSA PEM. The OAuth client ID won’t work here. |
| `github-api-url`, `github-ca-cert` | Default API is `https://api.github.com`. Supply a custom CA file if required by the endpoint. |
| `webhook-secret-file` | Match the GitHub App webhook secret. Subscribe to **Push** events and deliver signed JSON to `POST /api/v1/github/webhook` for registry and source changes. |
| `callback-secret-file` | Match the workflows’ `CORECI_CALLBACK_SECRET`. Set their `CORECI_ORIGIN` variable to the service origin. Use a separate secret from the webhook. |

Check the [workflow contract](https://github.com/SNodeC/Packages#package-workflows)
against the repository that will actually run the jobs. The App lets
the daemon request a run. Within that run, the job uses a separate
GitHub Actions token.

- [Build](https://github.com/SNodeC/Packages/blob/main/.github/workflows/build.yml)
  needs Contents read and runners matching the catalog. Check that they
  can fetch the pinned source, submodules, build recipe and feed files.
  The supplied workflow requests 90 days of artifact retention. It
  checks out public sources over HTTPS. App access for discovery alone
  won’t give a runner access to a private dependency.
- [Publish](https://github.com/SNodeC/Packages/blob/main/.github/workflows/publish.yml)
  and [restore](https://github.com/SNodeC/Packages/blob/main/.github/workflows/restore.yml)
  run in the `publish` environment with Contents write. Publication also
  needs Actions read to retrieve artifacts. Configure the signing secrets
  used by the publisher (`PACKAGES_GPG_PRIVATE_KEY`,
  `OPENWRT_USIGN_PRIVATE_KEY` and `OPENWRT_APK_PRIVATE_KEY`) with their
  matching public keys. All three jobs need the callback secret.
- Confirm that repository policy permits the intended updates to `feed`
  and `refs/rollback/feed/*`. The [publisher](https://github.com/SNodeC/Packages/blob/main/tools/publish.py)
  expects an existing `feed` branch with a `publications.json` ledger.
  It checks the predecessor against the scheduler’s plan. A checkout of
  the workflow files alone doesn’t initialize a feed.

A workflow claims its operation and reports the final outcome through
signed `/api/v1/{requests,publications,restores}/{id}/claim` and
`…/report` requests. **Workflow run** webhooks don’t settle attempts.
An accepted final report releases the execution slot. For missing reports,
core-ci checks the Actions API. A completed run alone cannot prove a feed
change. See section 7, Y7–Y11 of `SPEC.md` for the workflow contract.

![The App requests a run. The job claims its attempt, receives the signed document and reports the outcome using the workflow callback secret.][workflow-exchange]

*If dispatch works but the claim fails, check the workflow’s origin and callback secret separately from the App webhook.*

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
and `Geist-OFL.txt` alongside them. The header provides search,
keyboard shortcuts and global dispatch controls.

Two optional settings under `[coreci]` control external links. Use public
HTTPS URLs with a DNS name and an optional port and path. Omit query
strings and fragments. Leave a setting empty to hide its links.

- `github-web-base` is the web origin, including any required path prefix,
  for the configured `workflow-repository`. Confirm that this repository
  owns the recorded runs. The dashboard never derives this address from
  `github-api-url`.
- `package-browse-root` is the tree URL for the published packages,
  including the branch and any prefix. The dashboard appends the
  distribution directory from the target catalog. The feed can live
  in a different repository from the workflows.

Use `dashboard-assets` to select a complete alternate directory, such as
the absolute path to `app/dashboard` for development. The daemon opens
files on request and refuses final-component symlinks. It serves additional
files under `/dashboard-assets/<filename>` to authenticated users. Keep
private files elsewhere. After upgrading, check any override for stale
assets before diagnosing a browser error.

### Operator browsers

Use a modern browser with JavaScript and cookies enabled. Live updates
use `EventSource`. The dashboard also uses `Map.groupBy`, iterator helpers,
`Array.prototype.toSorted`, native dialogs and CSS `:has()`. Verify sign-in, live
updates, keyboard navigation and playback with the browsers and devices
your operators use.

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
2. Check `GET /api/v1/status.json` on your origin. A 503 means state is
   unavailable. On first startup expect `paused: true`. With a populated
   registry, `discovery_ready: true` means recovery completed and the
   scheduler knows at least one repository. Compare the inventory with
   the registry. The `ready` array lists queued items that aren’t waiting.
   Public status, badges and `GET /api/v1/items/<percent-encoded-item-id>` are
   accessible independently of dashboard sign-in. Account for that when
   deciding who can reach the service.
3. Sign in at `/`. Check **Live**, the expected repositories and targets,
   pending work and any current publication. **Controls → Reconcile**
   refreshes discovery and can admit real releases.
4. Review the latest webhook delivery and check that the intended
   workflows and credentials are available. Don’t use a release tag as
   a connectivity test. Enable boot startup with
   `sudo systemctl enable coreci.service` if desired.

## Normal operation

Use **Resume dispatch** only after the owner authorizes dispatch.
Ready work can start immediately. On Overview, check the connection, dispatch state,
occupied slots and active Waves. Follow a Build from its runner claim to
the final report, then check Publication for the feed change. A successful
Build alone doesn’t make a package available.

Before maintenance, use **Pause dispatch** and watch outstanding work
settle. A pause leaves existing jobs in flight. Check for pending restores
too. If a submission loses its response,
[check the recorded state](#recover-without-losing-history) before acting again.

## Upgrade safely

For a release rollout, check the owner’s approval and the release gates in
`SPEC.md` section 8 separately. A successful package transaction doesn’t
authorize dispatch, a feed change or a new release.

![Pause and drain work, verify the backup and migration grants, then upgrade. Debian requests a restart for an active service. RPM leaves the restart to the operator.][upgrade]

*Have the backup and grants ready before the package manager can start the new daemon.*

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
4. Repeat the startup checks. Confirm schema **31**, the previous epoch,
   dispatch state, acknowledgements, publication and outstanding operations.
   Investigate differences before resuming. Never point an older binary at
   an upgraded database on the assumption that it will downgrade the schema.

| Starting database | Procedure |
| --- | --- |
| Empty | Let core-ci create schema 31 and initialize its own epoch. |
| Scheduler schema 31 | The daemon checks the existing schema before loading state. |
| Scheduler schema 30 | The daemon verifies the complete schema 30 definition before upgrading to 31. Intermediate drafts are rejected. |
| Supported scheduler schemas 18–29 | The daemon upgrades in place through schema 30. Verify the original epoch and history after migration. |
| Scheduler schemas 13–17 | Upgrade through core-ci v2.0.6 first. Verify the intermediate result before continuing. |
| Other or incomplete database | Stop and establish its provenance. Never change the version row to bypass a failed check. |

Schema 31 distinguishes independent verification from historical Check
records. A historical Check can have published outputs. Its history stays
intact, and its outputs remain ineligible for new dependency selections.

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
offered, review the **Retry publication** confirmation. The daemon can
replan obsolete work. An expired artifact or changed served checksum may
require a new Build revision.

**The feed must return to a retained point.** A restore affects every
consumer. Open **Publications → Rollback points**, select a point and
review the membership comparison. A point being rotated is temporarily
unavailable. Confirm once and follow the
restore Wave. Dispatch pauses while ongoing builds and the writer settle.
A successful restore changes effective membership and keeps later history
and revision high-water marks. Check the resulting feed and any pending
republication before the owner resumes dispatch.

![Restoring point 12 brings A back and removes C. B stays in the feed. Both publications and the restore stay in history. Dispatch remains paused.][feed-restore]

*After the restore, the feed no longer serves C. You can still inspect publication 13.*

**The database itself needs recovery.** Keep dispatch isolated. A feed
restore cannot reconstruct scheduler history. Recover the verified backup
with a compatible daemon in isolation and account for any later runs and
feed changes before reconnecting. The daemon learns feed changes from
validated reports and cannot rebuild its database by scanning the feed.

## Historical X-to-Y cutover only

The original Contract X **schema 11** transition used a fresh, paused Y
database. This procedure applies only to that migration. Preserve the X
backup and rollback environment, quiesce X and verify the pre-x rollback
point with empty Y membership. Run the following command from the matching
source checkout. The tool isn’t installed with the daemon. It checks the
backup digest, reads the backup in a disposable MariaDB instance and
prints the revision-floor transaction for review.

```sh
python3 tests/revision_floor.py --dump "$BACKUP" --dump-sha256 "$DIGEST" --sql
```

Only the approved cutover applies that transaction. Floors stay in
`revision_seeds` until enrollment transfers them to the item. Consult
`SPEC.md` section 8 for the original cutover and rollback gates. Never seed
a routine upgrade from that backup.

[connections]: https://raw.githubusercontent.com/SNodeC/core-ci/bbcedf7c68073cf522d728c7bac51a5db768e7d3/docs/figures/connections.svg
[pause-state]: https://raw.githubusercontent.com/SNodeC/core-ci/bbcedf7c68073cf522d728c7bac51a5db768e7d3/docs/figures/pause-state.svg
[workflow-exchange]: https://raw.githubusercontent.com/SNodeC/core-ci/bbcedf7c68073cf522d728c7bac51a5db768e7d3/docs/figures/workflow-exchange.svg
[upgrade]: https://raw.githubusercontent.com/SNodeC/core-ci/bbcedf7c68073cf522d728c7bac51a5db768e7d3/docs/figures/upgrade.svg
[feed-restore]: https://raw.githubusercontent.com/SNodeC/core-ci/bbcedf7c68073cf522d728c7bac51a5db768e7d3/docs/figures/feed-restore.svg
