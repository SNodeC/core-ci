# core-ci

core-ci coordinates package releases across repositories. It answers three
questions that a green build alone leaves open. **Which packages did this
build use? What else needs to be rebuilt? Can people get the result yet?**

Suppose you maintain a library and two applications. A library fix reaches
Debian arm64 today, while its riscv64 build fails. core-ci can refresh the
applications that need the new arm64 output without waiting for riscv64.
You can trace the failed run, see what it blocked and check which
packages the feed still serves.

GitHub Actions runs the jobs. A workflow log tells you what happened
during a run. core-ci shows why that run started and what happened next,
even across repositories and restarts. One release can lead to many runs,
and a single publication can carry work from several releases.

[Operate a service](packaging/README.md) · [Maintain the package](ci/README.md) ·
[Build and qualify](tests/dashboard/README.md) · [Read the specification](SPEC.md)

## Start with the dashboard

Sign in at the service’s HTTPS address. On **Overview**, check that the data
is live and whether dispatch is paused. If **Needs attention** appears, start with
the root problem. Otherwise, check the running Waves, occupied lanes and
current publication. Expand a repository to see its versions.

| When you want to know… | Open | What to look for |
| --- | --- | --- |
| Where do I need to act? | Overview | Root failures, blocked work, runner capacity and feed activity |
| Which versions are affected? | Repository | Highest version, earlier releases and distribution comparisons |
| How far did one version get? | Release | Published versus supported targets, then the outstanding platforms |
| Why did this run produce that package? | Build | Selected Try, run, timing, frozen inputs, files and present availability |
| What caused work in another repository? | Wave | Cause tree, shared work, retries and event-by-event playback |
| What changed in the feed? | Publication | One plan and its results, retirements, earlier publications and restores |

In this [recorded example](tests/dashboard/wave6.json), **20 of 25** targets
reached publication. One is building and four are waiting for publication.
The Debian group tells you which five. Aligned bars and counts let you
compare distributions without opening the finished groups. Select a cell
to inspect the exact Build.

![Release replay with the five outstanding Debian targets above the architecture matrix](docs/dashboard/screenshots/operator-first/default-wave6-768.png)

Coverage counts supported targets, including unsuccessful ones. A dash marks
an unsupported target. A dot marks a combination that doesn’t exist. Neither
counts as a failure. **Published** records that an output reached the feed.
To check current feed membership, open its Build and look for **Available
now**. When selecting inputs for new work, core-ci also excludes outputs
marked for retirement.

**Help** opens the User Guide in a separate window or tab at the chapter
for your current page. Try an example,
follow a glossary link or leave an explanation beside the work you’re
investigating. Changing pages or playing a Wave keeps your place. Select Help
again to jump to the new context, then use the guide’s Back control to return.
To experiment, search for `lab` in Contents. Try changing runner capacity,
blocking a dependency or restoring a feed. The examples run entirely in the
reader. You can close the dashboard and keep reading.

## From a tag to a package

1. **Admit a release.** core-ci discovers stable `vMAJOR.MINOR.PATCH` tags
   in registered repositories. First discovery takes the highest stable tag.
   Use **Admit tag** for an older release. Admission pins the source commit
   and the repository’s validated packaging declaration. Moving the tag
   cannot replace that release.
2. **Choose inputs for each target.** A Build follows one version on one
   platform and architecture. The scheduler waits for newer eligible work
   in progress. It selects the highest compatible available output whose
   own inputs are still available. Before dispatch it freezes producer versions,
   revisions, identities and file digests. A later publication cannot change
   what a past Build used.
3. **Run a Try.** Each execution is a Try. Ready work can run in parallel
   within the configured slot limit. A successful build produces an artifact
   and waits for publication. The package revision distinguishes outputs
   built with different inputs, even when the source tag stays the same.
4. **Publish and refresh.** One writer at a time changes the feed. A validated
   report records which outputs joined or left it. A new producer output
   can trigger a refresh of the newest published consumer version on that
   target if its selected inputs change.

### Follow the cause

A **Wave** follows one starting event. Each Build can start a branch, or
subwave, when its output causes more work. This example follows one target.

```mermaid
flowchart TD
    T[Library tag admitted] --> L[Library Build]
    L --> P[Publication makes the output available]
    P --> E[Editor refresh]
    P --> V[Viewer refresh]
    E --> F[Try 1 failed]
    F -. operator retries .-> R[New retry Wave]
    R --> S[Editor Try 2 succeeds]
    S --> Q[Awaiting publication]
```

The tree shows the publication that made a refresh possible. Follow the
producer Try to see which output caused it. Waves can overlap and share an
execution. Seeing that Try along two paths still means one run. A Wave
settles when its attempts are final and no refresh it caused is pending.
It can settle with failures. A retry has its own Wave and leaves the first
outcome intact.

On **Wave**, step between recorded events or play through the run. The
runner lanes, tree and counts refer to the selected instant. The recorded
end and **Live** answer different questions. Return to Live to check later
retries or take action. Older Tries recorded before Waves remain accessible
through their Builds.

![Playback lab in the independent guide, showing the recorded wait, build and publication intervals](docs/dashboard/measurements/guide-labs/images/lab-time-768.png)

## When work stops

- **Failed or blocked?** Read the first failure and follow **Blocked by**.
  One unavailable dependency can explain many blocked targets. Red in the
  live view calls for intervention. An acknowledgement records review of
  that state. A newer published version on that target can supersede an
  older problem. Both can apply to the same failure. Neither turns it into
  a success.
- **Retry or rebuild?** Retry a failed Build after checking the cause.
  Reusing a revision requires unchanged identity and available, matching
  inputs. Rebuild requests new work for an eligible published Build. An
  already published revision can only be republished from its original artifact.
- **Waiting for publication?** Check the active publication or restore
  before rerunning a Build.
  A publication lists the changes in that operation. The complete feed also
  includes retained outputs from earlier operations. A restore replaces
  the whole feed with a retained point and leaves dispatch paused.
  [Check the recovery procedure](packaging/README.md#recover-without-losing-history)
  before confirming.

## How the parts fit together

```mermaid
flowchart LR
    R[Registered repositories and target catalog] -->|tags and declarations| C[core-ci daemon]
    C -->|commit decisions| D[(MariaDB)]
    D -->|recover state and history| C
    C -->|dispatch| A[GitHub Actions in Packages]
    A -->|signed claims and reports| C
    A -->|publish or restore| F[Package feed]
    C -->|snapshot, live changes and Wave history| U[Dashboard]
    U -->|operator actions| C
```

The C++20 daemon runs one SNode.C event loop for networking, database
access and timers. It uses snodec-auth for dashboard sign-in. MariaDB
holds the committed state.
The daemon learns about feed changes from authenticated reports. The
browser gets current state and running Waves through server-sent events
and loads immutable settled Waves on demand. You can share a link to a
release, a particular Try or a playback position.

## Get started

**Running a service?** Start with the [installation checklist](packaging/README.md).
You’ll need MariaDB, an HTTPS origin, a GitHub App, compatible workflows in
the Packages repository and an identity provider. Start paused and verify
the registered sources and current feed before allowing dispatch.

**Choosing a platform?** This repository [declares 25 native package targets](ci/README.md#where-core-ci-builds).
Debian trixie, forky and sid cover amd64, arm64, armhf and riscv64. Ubuntu
noble and resolute cover amd64 and arm64. Raspberry Pi OS trixie covers
arm64. Fedora 43 and 44 and Rocky Linux 9 and 10 cover x86_64 and aarch64.
Other repositories choose their own subset of the shared catalog.

**Exploring the scheduler?** From the repository root, use CMake 3.20 or
newer, a C++20 compiler, a build tool, Python 3, nlohmann_json, OpenSSL and
zlib development files. The standalone build needs no GitHub account or
running database.

```sh
build=/tmp/codex/build/core-ci/quickstart
cmake -S . -B "$build" -DCMAKE_BUILD_TYPE=Release
cmake --build "$build" --parallel 4
ctest --test-dir "$build" --output-on-failure
```

For the daemon, enable `CORECI_WITH_SNODEC=ON` in a separate build.
The [developer guide](tests/dashboard/README.md) covers prerequisites,
simulated runs, browser checks and private historical fixtures.

## Further reading

- [Package declaration and hooks](ci/README.md) explains how ranges become exact native dependencies.
- [SPEC.md](SPEC.md) defines the contract. Section 7 governs scheduling, execution and publication. Section 8 covers acceptance and rollout.
- [Dashboard design reference](docs/dashboard/entity-pages-reference.html) illustrates the layout. The [operator walkthrough](docs/dashboard/measurements/operator-first/README.md) preserves the review screenshots and measurements. Its proposed Help and alignment amendment has since been adopted in SPEC.md. See the [illustrated labs and qualification](docs/dashboard/measurements/guide-labs/README.md) for the separate guide window.
