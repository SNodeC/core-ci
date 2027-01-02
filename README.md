# core-ci

core-ci coordinates package releases across repositories. It answers three
questions that a green build alone leaves open. **Which packages did this
build use? What else needs to be rebuilt? Can people get the result yet?**

Suppose you maintain a library and two applications. A library fix reaches
Debian arm64 today, while its riscv64 build fails. core-ci can refresh the
applications that need the new arm64 output without waiting for riscv64.
You can trace the failed run, see what it blocked and check which
packages the feed still serves.

![Debian example. Publishing the library changes the inputs for Editor and Viewer on arm64. The failed riscv64 Try supplies no new output.](docs/figures/target-refresh.svg)

GitHub Actions runs the jobs. A workflow log tells you what happened
during a run. core-ci shows why that run started and what happened next,
even across repositories and restarts. One release can lead to many runs,
and a single publication can carry work from several releases.

## Where to start

| I want to… | Start here |
| --- | --- |
| Install a released package | Choose your distribution in [SNodeC/Packages](https://github.com/SNodeC/Packages#installation). For the daemon, follow the [core-ci installation guide](packaging/README.md#install-the-native-package). |
| Monitor builds or investigate a failure | [Read the dashboard](#start-with-the-dashboard) or [run it locally with GitHubSim](#run-core-ci-against-local-github-workflows). |
| Evaluate the scheduler locally | [Build and run three standalone checks](#try-the-scheduler-locally). No service credentials are needed. |
| Add a project or maintain a package | [Follow a release across repositories](#how-repositories-participate) and inspect [core-ci’s own packaging recipe](ci/README.md). |
| Run a service | [Plan the deployment](packaging/README.md#before-you-install) before connecting a database, workflows or a package feed. |

## How repositories participate

[SNode.C](https://github.com/SNodeC/snode.c) is the C++ networking framework
behind the daemon. [SNode.C IDP](https://github.com/SNodeC/snode.c-idp)
provides the sign-in service and client library. Both are also packages
that core-ci builds. For example, a new SNode.C package can change the
inputs for the IDP client and for core-ci itself. The scheduler checks
the whole dependency chain on each target before starting another build.

[SNodeC/Packages](https://github.com/SNodeC/Packages) keeps the shared
[registry](https://github.com/SNodeC/Packages/blob/main/ci/registry.json)
and [target catalog](https://github.com/SNodeC/Packages/blob/main/ci/targets.json).
Its [workflows](https://github.com/SNodeC/Packages#package-workflows)
run the builds and publish signed packages to the
[feed branch](https://github.com/SNodeC/Packages/tree/feed).
You can use those packages without operating core-ci.

![SNode.C supplies core-ci directly and through the IDP client. Each project provides its tag and recipe. Packages workflows build, sign and publish.](docs/figures/ecosystem.svg)

*A change in SNode.C can reach core-ci along both paths. The selected IDP client must agree on the SNode.C input.*

To join an existing service, agree on targets with its maintainer.
Put the [declaration and build hooks](https://github.com/SNodeC/Packages#declarations-and-hooks)
under `ci/` on your repository’s default branch. Coordinate
[registration](https://github.com/SNodeC/Packages#new-repository) and
GitHub App access **before** relying on a tag build. If you already have
stable tags, discovery can admit a release as soon as the repository is
registered. Check your supported version range first.

## Start with the dashboard

Ask the operator for the service address and sign in over HTTPS. On
**Overview**, check that the data is live and whether dispatch is paused.
Start with **Needs attention** to trace a failure or blocked work.
Check **Executions** for occupied slots and **Publications** for feed changes.

In **Repositories**, switch between **Stable** and **Checks**. Each row
shows the highest Stable version or the most recently admitted Check.
Select the repository name for the full history or a version for its
target matrix. **Distributions** compares current Stable releases.

| When you want to know… | Open | What to look for |
| --- | --- | --- |
| Where do I need to act? | Overview | Root failures, blocked work, runner capacity and feed activity |
| Which versions are affected? | Repository | Current Stable release, earlier versions, Check runs and rebuild settings |
| How far did one version get? | Release | Published for Stable or Passed for independent Checks, then the outstanding platforms |
| Why did this run produce that package? | Build | Selected Try, run, timing, frozen inputs, files and present availability |
| What caused work in another repository? | Wave | Causal tries, shared work, retries and event-by-event playback |
| What changed in the feed? | Publication | One plan and its results, retirements, earlier publications and restores |

On a **Release**, select a target in the matrix to inspect its Build.
An amber minus marks an unsupported target. A plain dash fills an empty
architecture cell. Only actual targets contribute to the total.

**Published** records that an output reached the feed. Open the output
to check its current membership. **Available** means it is in the feed
and has no pending retirement. An output marked **Pending retirement**
is excluded from new dependency selections.

![One output over time. Its Try succeeds before it reaches the feed. Retirement ends availability but preserves both the Try and its publication.](docs/figures/availability.svg)

Use **Go to identity** in the header to find a specific record. Open
**Keyboard shortcuts** beside it to see the available navigation keys.

## From a tag to a package

![core-ci pins the release and freezes the request. A runner uploads the artifact. The publisher signs and updates the feed. core-ci validates the report.](docs/figures/package-journey.svg)

*For a Stable release, inspect the publication result when a successful Try has no package in the feed. A verification-only Check creates no feed entry.*

1. **Admit a release.** core-ci discovers stable `vMAJOR.MINOR.PATCH` tags
   in registered repositories. First discovery takes the highest stable tag.
   Use **Admit tag** for an older release. Admission pins the source commit
   and the repository’s validated packaging declaration. Moving the tag
   cannot replace that release.
2. **Choose inputs for each target.** A Build follows one version on one
   platform and architecture. The scheduler waits for newer eligible work
   in progress. It selects the highest compatible available Stable output whose
   entire frozen closure is also available and Stable. Before dispatch it freezes producer versions,
   revisions, identities and file digests. A later publication cannot change
   what a past Build used.
3. **Run a Try.** Each execution is a Try. Ready work can run in parallel
   within the configured slot limit. A successful Stable build produces an artifact
   and waits for publication. The package revision distinguishes outputs
   built with different inputs, even when the source tag stays the same.
4. **Publish and refresh.** One writer at a time changes the feed. A validated
   report records which outputs joined or left it. A new producer output
   can trigger a refresh of the newest eligible published Stable consumer version on that
   target if its selected inputs change.

Push `check/vA.B.C` to verify a commit across the declared target matrix. A different commit starts the next numbered Check for that package and version. Retrying preserves the exact eligible frozen inputs. Check the source commit as well as the run number. Each target that passes the declared build and applicable tests, local native package and artifact checks, upload and accepted verification report ends in **Passed**. Test coverage depends on the hook. This verifies neither a production feed update nor a later download.

New Checks consume compatible Stable inputs. They never publish, supply dependencies or join automatic rebuilds. Waiting initial work may start when a Stable input becomes available. Checks share package revision allocation, so gaps in production revisions are normal. A Stable tag at the same commit starts ordinary Stable work. Historical Checks may show Published. Archived means the legacy work is closed without a current publication obligation. Inspect publication history and membership separately. Restoring a legacy package never makes it selectable for new work.

## Reading the dashboard

The connection indicator tells you whether updates are live. The global
gate reads **Dispatch open** or **Dispatch paused**. Select it to inspect
the history. Use **Pause dispatch** or **Resume dispatch** to change
the setting. If a response is lost, check what the daemon recorded
before acting again.

Read the progress key from left to right. Published/Passed, Failed, Rejected, Blocked, Held, Unsupported, Withdrawn, Archived, Unknown, Publishing, Built, Building, External queue, Queued, Waiting. The same order applies everywhere. Independent Checks skip Built and Publishing. Green represents success. Published and Passed have separate counts. Forward changes sweep right. If any boundary moves back, the entire affected bar updates immediately. Hover or focus for counts and percentages. Settled bars use recorded history. Seeking selects a recorded second immediately.

Overview shows the newest five publication batches and any additional active or retry writer. Publications shows 25 batches per page and Outputs shows 50 outputs per page. Use Newer, Older or the first ID field. The URL keeps your position when new rows arrive. Outputs keeps the repository selection. Open a publication for its writer history and current decisions. A missing entry result is not proof of success. A batch with no artifacts can still retire outputs.

Operators can [configure links to workflow runs and distribution directories](packaging/README.md#dashboard-files).
A link opens the destination with your browser’s access rights. Check the
output record to establish which packages entered the feed.

### Control automatic rebuilds

Open **Controls → Automatic rebuilds** for all repositories, or choose
**Rebuild settings** on a repository page to focus on its relationships.

- **By provider** controls whether a provider’s publications can trigger
  work for any of its direct consumers. Disabling it preserves each pair’s setting.
- **Consumer and provider pairs** controls one dependency. Look for
  **Effective**, **Provider off** or **Pair off** to see whether it can trigger work.

Both settings must be enabled. Disabling a trigger leaves admitted work
and explicit builds alone. Another provider can still trigger a build
using the latest compatible inputs from both. Re-enabling a trigger checks
each affected target once and skips those already up to date.

### Follow the cause

A **Wave** follows one starting event. Each Build can start a branch, or
subwave, when its output causes more work. Suppose Editor’s first Try on
one target reached the feed. Its two libraries, Ink and Paper, now have
new versions. Both publish before Editor runs again.

![Waves 4 and 5 share one Editor refresh. Try 2 fails. The operator’s retry starts Wave 6 with Editor Try 3.](docs/figures/shared-wave.svg)

*Both publications lead to Try 2. The dashed arrow marks the operator’s decision to retry.*

On the Wave page, expand a Try under **Causal tries** to see its parents.
**Shared work** lists Tries that belong to multiple Waves. A shared Try
runs once even when several paths lead to it. A Wave
settles when its attempts are final and no refresh it caused is pending.
It can settle with failures. A retry has its own Wave and leaves the first
outcome intact. Even if Try 3 succeeds, its artifact still needs publication.

Open **Playback** on a Wave to step through recorded events or play the
sequence. Return to the live Wave for current decisions and actions.

Under **Dispatch authority**, **Pause** holds future work that only this
Wave authorizes. **Continue** lifts that hold. **Cancel** permanently
withdraws this Wave’s authority. Jobs already handed off can still finish,
and another active Wave can authorize shared work. These controls leave
the global dispatch setting unchanged.

## When work stops

- **Failed or blocked?** Open **Attention** and trace the blocking prerequisite.
  One unavailable dependency can explain many blocked targets. Red in the
  live view calls for intervention. An acknowledgement records review of
  that state. A newer published Stable version on that target can supersede an
  older problem. Both can apply to the same failure. Neither turns it into
  a success.
- **Retry or rebuild?** Retry a failed Build after checking the cause.
  Reusing a revision requires unchanged identity and available, matching
  inputs. Rebuild requests new work for an eligible published
  Stable Build or a verified terminal rejection of a Stable artifact.
  Republishing an existing revision requires the original artifact.
- **Waiting for publication?** Check the active publication or restore
  before rerunning a Build.
  A publication lists the changes in that operation. The complete feed also
  includes retained outputs from earlier operations. A restore replaces
  the whole feed with a retained point and leaves dispatch paused.
  [Check the recovery procedure](packaging/README.md#recover-without-losing-history)
  before confirming.

## How the parts fit together

![Repositories and dashboard actions inform the daemon. It commits decisions in MariaDB and dispatches GitHub Actions. Writer jobs change the feed and report back.](docs/figures/architecture.svg)

*Several builds can run together. Only one publication or restore can write the feed at a time.*

The C++20 daemon runs one SNode.C event loop for networking, database
access and timers. It uses snodec-auth for dashboard sign-in. MariaDB
holds the committed state.
The daemon learns about feed changes from authenticated reports. The
browser gets current state and running Waves through server-sent events
and loads immutable settled Waves on demand. You can share a link to a
release, a particular Try or a playback position.

## Where the daemon runs

This repository [declares 26 native package targets](ci/README.md#where-core-ci-builds).
Debian trixie, forky and sid cover amd64, arm64, armhf and riscv64. Ubuntu
noble and resolute cover amd64 and arm64. Raspberry Pi OS bookworm and trixie cover
arm64. Fedora 43 and 44 and Rocky Linux 9 and 10 cover x86_64 and aarch64.
Other repositories choose their own subset of the shared catalog.

## Try the scheduler locally

From the repository root on Linux, use CMake 3.20 or newer, a C++20
compiler, a build tool, Python 3, a POSIX shell and development files for
nlohmann_json, OpenSSL and zlib. Choose a fresh, writable build directory
outside the checkout. The default build needs no GitHub account, SNode.C
installation or running database.

```sh
build=$(mktemp -d)
cmake -S . -B "$build" -DCMAKE_BUILD_TYPE=Release -DBUILD_PACKAGING_TESTS=ON
cmake --build "$build" --parallel 4
ctest --test-dir "$build" --no-tests=error --output-on-failure
```

This runs the same three functional checks as the standalone workflow.
They exercise scheduling, the package upgrade script with simulated system
commands and the SQL row generator on a small fixture. No dashboard starts
and no jobs are sent.

The test options default to OFF. Select `BUILD_PACKAGING_TESTS` for the
functional checks and `BUILD_DEVELOPMENT_TESTS` for development checks.
Enable both for the combined suite. Set `CORECI_WITH_SNODEC=ON` in a
separate build to include the daemon and dashboard. With the daemon enabled,
packaging adds the GitHub adapter tests and development adds source checks,
database integration and the available Node.js and browser tests.
The [developer guide](tests/dashboard/README.md) covers prerequisites,
simulated runs, browser checks and private historical fixtures.

### Run core-ci against local GitHub workflows

[GitHubSim](GitHubSim/README.md) is part of this checkout. From the
repository root, run `./GitHubSim/scripts/run-coreci.sh` to build both
executables and start the dashboard at <https://localhost:9444/>.
See the [build instructions](GitHubSim/README.md#build-and-test) for
the required local repositories and the eight simulator tests.

Only `BUILD_GITHUBSIM=ON` enables the simulator in a daemon build.
It defaults to OFF even with development tests enabled. The simulator
and its dependencies stay out of core-ci packages.

## Further reading

- See how [dependency ranges become exact native requirements](ci/README.md#three-dependency-checks).
- [SPEC.md](SPEC.md) defines the contract. Section 7 governs scheduling, execution and publication. Section 8 covers acceptance and rollout.
- [Dashboard API](docs/dashboard-api/README.md) describes the live stream, detail reads and operator commands.
