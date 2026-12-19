# Qualify the scheduler and dashboard

Start with the question your change raises. Can a new subscriber reconstruct
a running Wave? Can an operator follow a failed Try without losing their
place in Help? Does a repository with hundreds of releases still open
quickly? Each needs a different check.

| Question | Use | Evidence |
| --- | --- | --- |
| Did the scheduling rules change? | [Standalone tests](../../README.md#try-the-scheduler-locally) | Scheduler assertions, package upgrade policy with stubbed commands and SQL row generation |
| Do callbacks, history and live updates agree? | Full daemon tests with GitHubSim | CTest logs, database comparisons and signed HTTP exchanges |
| Can an operator work through a live update? | `Y_WavesBrowser` | Native input, screenshots, transfers and a minute of anchor measurements |
| Can a retained history be reconstructed and inspected? | [Private restore](#reconstruct-a-retained-history) | Column coverage, payload sizes, browser walk and guide checks |
| Did grouping change what a user sees or waits for? | [Revision comparison](#compare-dashboard-revisions) | Matched screenshots, geometry, visibility and rendering times |

**First checkout?** Run the [standalone build](../../README.md#try-the-scheduler-locally)
first. Expect `SchedulerTests`, `Package_Upgrade` and `Y_SchemaRows`. You can
work on the scheduler without preparing a database, IDP, browser or GitHub
App. Continue below for the daemon and browser checks.

![The three standalone tests are part of the eight run by the package hook. Full builds with Chrome add 35 integration tests. Run Release twice and Debug with ASan and UBSan once.](../../docs/figures/test-scope.svg)

*The counts overlap. A passing package build covers eight of the 43 checks at this revision.*

For a completed example, start with the [final window qualification](../../docs/dashboard/measurements/guide-window/README.md).
The [illustrated labs](../../docs/dashboard/measurements/guide-labs/README.md)
show what the interactions should teach. The [operator review](../../docs/dashboard/measurements/operator-first/README.md)
explains the before-and-after measurements. Keep your results separate
from those historical runs.

## Prepare a Linux test host

Run the commands below from the repository root as an ordinary user.
Use separate out-of-tree directories for Release and sanitizers. The
examples assume fresh build and output directories. Choose a new path
for each qualification so earlier evidence stays intact.

- Start with CMake 3.20+, a C++20 toolchain, a build tool, Python 3,
  nlohmann_json, OpenSSL and zlib development files. Use Python 3.11+
  for the revision-floor check, which uses `hashlib.file_digest`.
- For `CORECI_WITH_SNODEC=ON` provide pkg-config, `libmariadb` and
  [the SNode.C and snodec-auth components](../../ci/README.md#three-dependency-checks)
  with their development dependencies. For source builds, start with
  [SNode.C on Linux](https://github.com/SNodeC/snode.c/blob/master/docs/guides/build-from-source.md#native-linux-build),
  then build the [IDP client library](https://github.com/SNodeC/snode.c-idp#quick-start).
  The qualified configuration also discovered SQLite3 through those
  packages. For nonstandard prefixes set
  `CMAKE_PREFIX_PATH` before configuring. If more than one auth build is
  installed, check `snodec_DIR` and `snodec-auth_DIR` in both CMake caches.
  Select an auth library built against the same framework. Pass
  `-Dsnodec-auth_DIR=/absolute/path/to/the/config-directory` to both
  configure commands if needed. That directory contains the package’s
  CMake config file. See the [link failure during lab qualification](../../docs/dashboard/measurements/guide-labs/README.md#qualification)
  for an example. Use a compiler with the address and undefined behavior
  sanitizer runtimes for the Debug build.
- The integration fixtures use `mariadb-install-db`, `mariadbd`,
  `mariadb` and, for `Y_RevisionFloors`, `mariadb-dump`. Allow local
  sockets and loopback ports. The database helper
  creates private subdirectories in `/tmp/codex/build/core-ci/tests`.
  The HTTP fixture uses the build’s `tmp` directory. Both must be writable.
- Provide the OpenSSL command, Python `cryptography`, `nm`, `ldd` and a
  recent Node.js (the documented setup works with Node 24). Some HTTP
  checks use Node even without a browser. The browser driver uses built-in
  Node modules and Chrome’s debugging pipe.
- Install a compatible Chrome or Chromium **before configuring**. CMake
  looks for `google-chrome`, `chromium` or `chromium-browser`. For another
  location pass `-DCHROME_BROWSER=/absolute/path` to CMake. Direct Python
  runs use `CHROME_BIN`, defaulting to `google-chrome`.

## Build and check discovery

```sh
base=/tmp/codex/build/core-ci/qualification
release="$base/Release"
san="$base/Debug"
out=/tmp/codex/artifacts/core-ci/qualification
umask 077
mkdir -p "$out"
export TMPDIR="$out" PYTHONDONTWRITEBYTECODE=1
unset CORECI_DASHBOARD_BENCH

cmake -S . -B "$release" -DCORECI_WITH_SNODEC=ON -DCMAKE_BUILD_TYPE=Release
cmake --build "$release" --parallel 4
cmake -S . -B "$san" -DCORECI_WITH_SNODEC=ON -DCMAKE_BUILD_TYPE=Debug \
  -DCMAKE_CXX_FLAGS="-fsanitize=address,undefined -fno-omit-frame-pointer"
cmake --build "$san" --parallel 4
ctest --test-dir "$release" -N
ctest --test-dir "$san" -N
```

For a quick prerequisite check, inspect the reported compiler, Python
interpreter and package locations, then run `ctest --test-dir "$release" -N -LE mariadb`.
Expect eight checks. This lists tests without running them.

At this revision expect **43 tests in each full build**, including
`Y_WavesHistory` and `Y_WavesBrowser`. If the browser test is absent,
correct discovery and configure again. A green run with 42 registered
checks can miss the entire live browser test. The native packaging hook
deliberately selects just the eight checks outside the `mariadb` label.

## Run the qualification

[Section 8 of SPEC.md](../../SPEC.md#8-acceptance-and-rollout) defines the
gate. Run the full Release suite twice and ASan/UBSan on the same sources.
Each run creates new fixtures. Preserve the browser output between runs
because CTest uses the same screenshot directory in a given build.

```sh
ctest --test-dir "$release" -j3 --output-on-failure --output-log "$out/release-1.log"
cp -R "$release/dashboard-screenshots" "$out/release-1"
ctest --test-dir "$release" -j3 --output-on-failure --output-log "$out/release-2.log"
cp -R "$release/dashboard-screenshots" "$out/release-2"
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1:print_stacktrace=1 \
  ctest --test-dir "$san" -j3 --output-on-failure --output-log "$out/sanitizer.log"
cp -R "$san/dashboard-screenshots" "$out/sanitizer"
python3 tests/slim_source.py "$release/core-ci" --gate-1
```

Check each exit status and log. Keep failed runs and any
`fixture-startup.log` or `fixture-failure.log` from the build. A lost
response leaves the operation’s outcome unknown. Check the recorded
attempt before considering another action. A passing rerun cannot
establish what happened to an earlier request. The [connection investigation](../../docs/dashboard/measurements/corrective-review/README.md)
couldn’t establish the original POST outcome. The [matrix click and
last-second playback findings](../../docs/dashboard/measurements/operator-first/README.md#three-earlier-intermittent-observations)
and [retained browser timeout](../../docs/dashboard/measurements/guide-labs/README.md#what-failed-during-qualification)
also lack conclusive original traces. Preserve logs as bytes. The
[fixture](fixture.py) uses UTF-8 with surrogate escape so a malformed
request in a log can’t hide subsequent diagnostic lines.

[The source gate](../slim_source.py) checks the source tree and unstripped
daemon symbols. `--gate-1` enforces the ceiling. Count C++, headers, JS,
HTML including Help, CSS and Python including the row generator under
`core/`, `persistence/`, `adapters/` and `app/`, then add the DDL once.
The approved ceiling is **10,731**. Every guide illustration and lab is
part of those files. Only the font and its licence are exempt in the dashboard
directory. Report the 803 generated binding lines and test changes separately.
The gate here covers core-ci. Cross-repository checks in the specification
require their own evidence. This revision has no local workflow files.

For a focused investigation, choose the relevant check instead of
repeating a passing full suite. The optional `format-check` target requires
clang-format and cmake-format. Its CMake scope is the top-level build file
and `cmake/*.cmake`. The optional `analyze` target runs clang-tidy on the
translation units listed in [CMakeLists.txt](../../CMakeLists.txt).

## Watch the live system locally

![Node drives Chrome against the real daemon. GitHub and OAuth run on loopback as simulations. A private MariaDB instance stores the scheduler state.](../../docs/figures/test-network.svg)

*The browser receives events from the daemon. A simulated provider supplies the external responses.*

```sh
ctest --test-dir "$release" -R '^Y_WavesHistory$' --output-on-failure
python3 tests/waves_browser.py "$release" "$out/live"
python3 tests/dashboard/reference.py "$out/design"
```

**History.** The [in-process GitHub and OAuth simulation](fixture.py)
provides the GitHubSim scenarios here. No separate simulator installation,
real App credentials or hosted runners are needed. The fixture runs on loopback
with temporary credentials, a real daemon and a private socket-only
[MariaDB instance](../database.py). [Y_WavesHistory](../waves_history.py)
joins mid-Wave, compares reconstructed rows with committed data and checks
subwaves, retries, overlap, restore migration and immutable settled pieces.
It checks compressed REST and flushed event streams, byte stability and
conditional requests. A 304 validates an ETag. Only the browser can show
whether a fresh cache hit transferred zero bytes.

**Browser.** The direct [live run](../waves_browser.py) is the same scenario
as `Y_WavesBrowser` with an explicit output directory. Read
`browser-measurements.json` alongside the screenshots. Overview, Repository,
Release, Build, Wave and Publication each run at 390, 768 and 1440 CSS px.
The driver exercises real clicks and keyboard input, plus emulated touch.
It watches content grow and shrink above the interaction point. Check
zero movement, the same element under the pointer and retained focus.
A stable scroll offset by itself proves none of these.

On Wave, compare Previous and Next with keyboard stepping in both
directions. Equal timestamps share a position. Check runner claims,
completion, acknowledgements and retry handoffs between the boundaries.
At Wave end, check the recorded state before returning to Live. The live
run also keeps a historical cursor and a guide reading position open
while new work commits.

**Design study.** [reference.py](reference.py) renders the
[illustrative reference](../../docs/dashboard/entity-pages-reference.html)
using the local font. Review the PNGs and `appearance.json` for layout
and entry points. Use the actual browser runs for behavior. The older
[overview](../../docs/dashboard/overview-redesign.html) and
[timeline](../../docs/dashboard/timeline-reference.html) studies preserve
earlier design work.

## Reconstruct a retained history

The [checked-in production fixtures](../data/production/README.md) are
historical declarations. The live test fixture uses its own [dashboard
data](../data/dashboard/) and synthetic cases. The following commands
need a **separate, approved schema-25 SQL dump**. Use only a trusted,
database-local dump suitable for
import into the disposable `probe` database. The retained walkthrough
expects the recorded core-ci 2.2.1 release, settled Waves and specific
historical identities. An arbitrary recent database won’t reproduce it.

Set `DUMP` to the absolute path of that existing file. Run in a private
directory. Keep the dump, raw snapshots, browser profiles and any sensitive
output out of Git. Review screenshots and reports before sharing.

![Two disposable databases start with the same private dump. waves_dump.py checks projected rows and retry roots. waves_transport.py measures HTTP and browser behavior with discovery held back.](../../docs/figures/retained-history.svg)

*The dashed arrow carries an optional JSON projection. The second check imports the original dump again.*

```sh
cmake --build "$release" --target wave_payloads
python3 tests/waves_dump.py "$release" "$DUMP" "$out/dump"
python3 tests/waves_transport.py "$release" "$DUMP" "$out/retained" \
  "$out/dump/largest-running.json"
```

- [waves_dump.py](../waves_dump.py) upgrades a private copy from 25 to 29,
  checks the epoch and recorded retry roots, then compares projected
  columns from the snapshot and pieces with MariaDB. Inspect
  `dump-verification.json` for coverage and raw and compressed sizes.
  `current.json` and `largest-running.json` contain actual row data.
  Temporary database directories are removed on exit. The input survives.
- [waves_transport.py](../waves_transport.py) uses a separate restore with
  discovery held back to keep the retained catalog. It compares attention
  and supersession with the daemon’s projection. In
  `transport-measurements.json` distinguish the measured first SSE frame
  and settled piece from the largest Wave **modeled** as running using the
  optional fourth argument. Budgets are 1,000,000 compressed bytes per
  snapshot and 5,000,000 per settled piece.

![Recorded gzip sizes. The resting snapshot used 36.9% of its budget. Modeling the largest Wave as running used 84.4%. The settled piece used 10.5% of its larger budget.](../../docs/figures/transport-budget.svg)

*In the [window qualification](../../docs/dashboard/measurements/guide-window/transport-measurements.json), the settled piece was larger than the resting snapshot in bytes. Its bar is shorter because its limit is five times as high.*

### Check the retained browser run

- In `browser-measurements.json`, check zero additional data bytes when
  navigating among already loaded current entities. Opening an uncached
  settled Wave can fetch a piece. The cached load must transfer zero bytes.
  Compare full frames when measuring a stream that stays open.
- [guide.mjs](guide.mjs) opens Help from all six pages. The driver attaches
  to the new top-level browser target. In `guideWindows`, compare the requested
  1100 × 800 size with the browser’s choice of window or tab. Repeated Help
  activation must reuse the same document. The test checks all 25 chapters, internal
  links, search, lab outcomes, reduced motion and local history. Dashboard routes,
  Try changes and browser Back/Forward must leave the open reader in place.
  Help explicitly jumps to the new context. Guide Back restores the
  previous reading position. Check that examples leave real state untouched
  and guide navigation generates zero requests. Static document and asset
  loads are separate from API traffic. Check that the guide receives no
  snapshot, starts no event stream and still works after the dashboard closes.
- [collections.mjs](collections.mjs) records `collections.json` and
  `selection.json`. Read `matrices.json` for the center of each column across
  separate expanded matrices, the heading and square offsets, dimensions,
  spacing and row heights. The largest deviation must stay within one CSS
  pixel, including across 900 and 901 px. The [2.3.1 example](wave6.json) replays recorded
  timestamps in an isolated tab. Enlarged collections and failure selections
  use browser projections. Keep synthetic identities out of daemon requests.

## Compare dashboard revisions

Use the same dump, daemon, browser version and viewport settings for
every sample. Have the three earlier Git objects available locally.
The probe reads their dashboard assets with `git show` in memory.
`working` uses the checkout. No branch switch is needed.

```sh
for rev in 260e7bc bbc8aa8 129e942 working
do
  CORECI_DASHBOARD_BENCH="$rev" python3 tests/waves_transport.py \
    "$release" "$DUMP" "$out/compare-$rev"
done
```

Compare `comparison.json` for pre-grouping main, grouping, the first
guide and the working revision, respectively. Benchmark mode replaces the
normal retained browser walk. It freezes the stream and times rendering
with data already loaded. Compare these costs separately from network,
discovery and reconstruction.

- **Visibility** counts elements with rendered boxes, including those
  below the fold. A matrix row and its cells may both count. Compare
  content and page heights, visible groups, direct target cells and hidden
  elements. Check that a user can still find the exceptional target.
- **Cost** includes initial rendering, repeated updates with layout and
  disclosure latency. Compare the same route and width. Heap readings
  include previously loaded data for the tab. The 60- and 360-repository
  projections test growth in cardinality, without equivalent growth in
  independent histories.
- **Alignment** uses rendered coordinates. Compare track starts, ends and
  widths, label and number edges, disclosure positions, heights and
  vertical centers within each collection. The working run adds
  `geometry.json`, `interaction.json` and `digits.json`. Check the changes
  from 9 to 10, 99 to 100 and 999 to 1000 against the one CSS pixel tolerance.
  Inspect light and dark screenshots for lost meaning even when every
  measurement passes.

Record the exact revision and tool versions with each result. Note whether
the evidence came from GitHubSim, the retained database, a recorded replay
or a synthetic projection. Emulated touch in Chrome doesn’t establish
physical-device or cross-browser coverage.

## Reading older reports

Use the source revision named in each report. Two older investigations
refer to code or line numbers that have since moved.

- The [acknowledgement excerpts](../../docs/dashboard/measurements/acknowledgement-spec-passages.md)
  match [this SPEC revision](https://github.com/SNodeC/core-ci/blob/329b5d808e36d0579fca1c919e4a4130640753a4/SPEC.md) by SHA-256.
- The [event-stream review](../../docs/dashboard/measurements/complete-event-stream.md)
  refers to the [earlier selection table](https://github.com/SNodeC/core-ci/blob/f14ae6d82af696a8bbf37975d7b93248213be382/adapters/mariadb/Schema.sql#L220)
  and [retired timeline test](https://github.com/SNodeC/core-ci/blob/7c0ec790c3f8a5f9c7925fee955a7e0ab673d9da/tests/dashboard/timeline.mjs).
  For current playback checks see [browser.mjs](browser.mjs).
