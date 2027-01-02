# GitHubSim

GitHubSim runs the core-ci dashboard against local GitHub, GitHub Actions and OAuth responses. It uses real package declarations and tags from local Git repositories. A workflow step supplies a label and a duration. The simulator never executes the step.

## Start core-ci

From the [core-ci](../README.md) repository root, run

```sh
./GitHubSim/scripts/run-coreci.sh
```

Open **https://localhost:9444/** and accept the disposable localhost certificate. OAuth signs in the fixed user **simulator** (`simulator@example.invalid`) automatically. The launcher prints the URL and run directory. Ctrl+C stops the two services and MariaDB and removes the disposable database, keys and logs.

Keep core-ci, Packages and the other repositories listed in `Packages/ci/registry.json` in the same parent directory. Each checkout needs its local tags and `refs/remotes/origin/HEAD`. The launcher builds the daemon and simulator from the current core-ci working tree in `../build/codex/core-ci/githubsim`. The simulator serves the committed Packages HEAD as the simulated workflow default branch. Source declarations come from their local default-branch tips. A checkout can stay on a feature branch throughout the run.

To exercise daemon recovery, send SIGUSR1 to the PID in the run directory’s `launcher.pid`. The launcher kills and restarts core-ci with the same MariaDB and simulator processes.

The local core-ci configuration polls runs every 2 seconds and batches publications for 1 second so the dashboard follows the simulated jobs.

The launcher accepts these options.

| Argument | Meaning |
| --- | --- |
| `--slots N` | core-ci GitHub slots, 1–1000, default 20 |
| `--base-port N` | Simulator HTTPS port, default 9443. The dashboard uses N+1 and the HTTP redirect uses N+2. |
| `--scenario NAME\|PATH` | Load `scenarios/NAME.conf` or a scenario at a supplied file path |
| `--keep` | Keep the private run directory, including disposable credentials and database, after shutdown |
| `--simulator PATH` and `--daemon PATH` | Use the supplied executables. CTest passes both paths from the same build. |
| `--trace` | Record simulator and core-ci `connect(2)` calls with strace |

Each invocation initializes its own socket-only MariaDB, creates fresh RSA and HMAC test credentials and starts both applications with a clean environment. A missing checkout or Git ref is a startup error. The only outgoing simulator socket is the runner’s TLS connection to numeric IPv4 loopback. Registry data, including URLs in the target catalog, is served as data.

## Build and test

GitHubSim is optional test infrastructure. Its CMake option defaults to OFF independently of the development and packaging test options. Only an explicit request enables its extra dependencies, executable and CTest cases. The native package build disables it. It has no install rules and CPack excludes its directory from source packages.

Use CMake 3.20+, a C++20 compiler, Ninja, include-what-you-use, SNode.C with its Express HTTP/TLS servers, TLS HTTP client and MariaDB adapter, and the snodec-auth version accepted by the current core-ci checkout. Install their CMake packages in the normal search path or set `CMAKE_PREFIX_PATH`. Other development dependencies are OpenSSL, nlohmann-json, libgit2, LibYAML and pkg-config.

CMake finds the libgit2 development files through `pkg-config`. At startup, libgit2 reads the committed files and resolves local tags and remote-tracking branches under `origin` without fetching or switching branches. LibYAML parses the selected workflows at each revision. The API test uses the older build inputs and run name from the Packages tag `v1.0.0`.

The launcher and integration tests use Linux, Bash, GNU coreutils, git, MariaDB server and client tools, openssl, curl, jq, ripgrep and flock. The connection checks also use strace.

```sh
build=../build/codex/core-ci/githubsim
cmake -S . -B "$build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCORECI_WITH_SNODEC=ON -DBUILD_GITHUBSIM=ON \
    -DCMAKE_CXX_INCLUDE_WHAT_YOU_USE="$(command -v include-what-you-use);-Xiwyu;--error=12"
cmake --build "$build" --parallel 4 --target core-ci githubsim
ctest --test-dir "$build" -L GitHubSim --no-tests=error --output-on-failure -j3
```

CTest runs against separate local instances. The registry tests derive the newest Stable tag, every Check tag and the declared targets and release ranges from Git. They compare expected results with public status, item history, signed reports and publication records. They exercise daemon restarts, snode.c failures and cancellation of a claimed Check. They also audit both processes’ socket traces. The writer tests cover transient and terminal publication failures and dashboard restore. The API test exercises JWT exchange, three pages, dispatch by branch and tag, cancellation, rerun attempt history and rejection of non-loopback configuration.

The tests use loopback ports 20443–20445, 20453–20455, 20463, 20473–20475, 20483–20485, 20493–20495, 20503–20505 and 20513–20515. Formatting and analysis targets are `format`, `format-check` and `analyze` when their tools are installed.

## Fidelity to production

core-ci must drive real GitHub Actions. GitHubSim must match the behavior of current GitHub Actions and the production Packages workflows exactly at every interface core-ci uses. This includes request and response data, ordering, timing semantics, failure, cancellation, retries and recovery.

Resolve discrepancies in this order.

1. Align GitHubSim with current GitHub behavior and the production workers by default.
2. Adjust the production workflows or workers when the change is justified for real CI. Keep GitHubSim aligned with the resulting behavior.
3. Change core-ci only as a last resort. Show the real production requirement or defect and explain why it cannot be addressed correctly in GitHubSim or the workflows. Never introduce simulator-specific behavior into core-ci.

Derive test expectations from the GitHub API version in use and the production workflows and workers. A passing simulator suite alone cannot establish parity. Report unverified behavior and known differences explicitly.

## Architecture

**GitHub core.** Repository snapshots, installation tokens, workflow inputs, run names, attempts, cancellation and pagination belong to the simulator. The repository API serves the root tree, profile-selected file blobs, default tip, tag commits and tags. Dispatch reads the workflow at the requested ref. With `return_run_details` it returns the run ID and local API and web URLs. Otherwise it returns HTTP 204. The web URL identifies the run but the simulator does not serve a GitHub web UI.

The run engine advances on SNode.C timers in the Express event loop. It reads step labels in YAML order, using the step’s `name`, then `uses`, then the first line of `run`. Cancellation accepts the request with HTTP 202. The run skips ordinary steps and allows the Packages `always()` reporting step to finish for an accepted claim before sending the completion event. Listing a workflow’s runs returns newest first with `per_page`, `page` and a same-origin `Link` header. A rerun keeps the original revision and preserves the completed attempt.

**core-ci profile.** The profile loads the registry, catalog, package declarations and the build, publication and restore workflows from local commits. Its SNode.C client claims each job, verifies the timestamp, HMAC, owner and digest of the frozen document, and sends signed reports. A successful build produces an in-memory synthetic manifest and package inventory with SHA-256 digests. When the document specifies `Y-check-1`, a successful build report includes `verification=Y-check-1`. core-ci marks that Check as passed. Only Stable builds can be published.

Every completed run sends a signed GitHub workflow completion event. A publication also sends its signed result and retains three rollback points. A repeated publication reads the committed result. Restore selects the claimed point. Feed state stays inside the profile. The profile also implements the local dashboard authorization code, PKCE, token, refresh and introspection exchanges.

**Further profiles.** A new profile can select its own repository files, register its own routes on the application router and supply phase behavior. The generic API owns the run lifecycle. The profile owns claims, artifacts and any effects a completed step has on its domain. The current workflow reader supports the dispatch input and run-name expressions used by Packages.

## Scenarios and timing

Successful worker reports carry the same timing keys as Packages. The simulator divides the elapsed `tools/build.py` phase equally among `setup`, `staging` and `build`, rounded to seconds. It measures `upload` from the workflow’s `UPLOAD_STARTED` step to the final report. These values exercise the dashboard with simulated durations. A failed or cancelled build reports its reason and omits timings and verification.

```sh
./GitHubSim/scripts/run-coreci.sh                                # 0% failures
./GitHubSim/scripts/run-coreci.sh --scenario global-10           # 10% globally
./GitHubSim/scripts/run-coreci.sh --scenario snode-30            # 30% for snode.c only
./GitHubSim/scripts/run-coreci.sh --scenario riscv64-slow        # triple riscv64 phase time
./GitHubSim/scripts/run-coreci.sh --scenario deterministic       # short, fixed test timings
```

A scenario is an SNode.C config fragment for the `githubsim` instance. The launcher inserts it in that instance’s section. For example:

```ini
seed=77
fail-rate=0
fail-rules="snode.c:20,core-ci:50,ipk:10"
phase-ms="actions/checkout@*:1000,*tools/build.py*:25000"
scale="publish.yml:1.5,*riscv64*:3"
```

Rules use shell-style label patterns. The last matching rule wins within each list. A run initially exposes its workflow filename and workflow repository. After a successful build claim, it also exposes the source repository and its short name, target ID, family and architecture from the signed build document. A repository failure applies to that build. core-ci itself decides whether dependent items can run. A seed fixes the phase and failure draws for the same dispatch inputs and run attempt, independently of status polling.

| Scenario option | Default | Meaning |
| --- | --- | --- |
| `seed` | 1 | Unsigned 32-bit seed |
| `deterministic` | false | Use minimum configured durations and disable timing jitter |
| `api-min-ms`, `api-max-ms` | 2000, 3000 | Uniform delay for GitHub App and repository API requests, including declaration reads. Local OAuth requests have no artificial delay. |
| `job-min-ms`, `job-max-ms` | 15000, 60000 | Bounds on total simulated phase time with default rules. Each unknown step gets an equal share of these bounds. Network, callbacks and scheduler waiting add wall time. |
| `phase-ms` | empty | Comma-separated `step-pattern:milliseconds` overrides |
| `phase-jitter` | 15 | Maximum percentage variation above or below a phase override |
| `scale` | empty | Comma-separated `label-pattern:multiplier` rules |
| `fail-rate` | 0 | Global failure percentage, 0–100 |
| `fail-rules` | empty | Comma-separated `label-pattern:percentage` overrides |
| `publication-failure` | `artifact-unavailable` | Failure class for an injected publication failure. Use `artifact-unavailable` for a transient failure or `artifact-invalid` for a terminal rejection. |

## SNode.C instance options

The launcher writes a complete SNode.C config file. To inspect it or the event log after shutdown, start with `--keep`. Use `githubsim --config-file FILE githubsim local tls` to run a configured TLS instance. For HTTP set `transport="http"` and select `githubsim githubsim-http local` on the command line. core-ci uses TLS. The application-specific options below and the scenario options above live under `[githubsim]` and are available as CLI options with a `--` prefix. Run `githubsim --help` or `githubsim githubsim --help` to see the SNode.C options for the application or instance.

| Option | Default | Meaning |
| --- | --- | --- |
| `profile` | core-ci | Runner profile |
| `transport` | tls | Select tls or http |
| `app-id`, `installation-id` | 123, 42 | Test GitHub App issuer and installation |
| `checkouts` | . | Parent of the canonical checkouts |
| `callback-url` | https://localhost:9444 | core-ci TLS origin. Only localhost and 127.0.0.1 are accepted. |
| `ca-cert-file` | empty | CA for verifying the localhost core-ci certificate |
| `test-key` | required | Disposable RSA private key for the simulated GitHub App and OAuth provider |
| `callback-secret-file` | required | File holding the local core-ci callback HMAC secret |
| `webhook-secret-file` | managed by launcher | Separate GitHub webhook signing secret for workflow completion |
| `event-log` | events.jsonl | JSON Lines file opened for a new run |

Use the framework’s `local.host` and `local.port` settings on `githubsim` (TLS, default 127.0.0.1:9443) or `githubsim-http` (HTTP, default 127.0.0.1:9080). TLS uses `[githubsim.tls]` with `cert` and `cert-key`. The launcher supplies a self-signed certificate with localhost DNS and IP subject alternative names.

Events carry Unix timestamps in seconds. Use `dispatch`, `run_created`, `phase`, `claim`, `report`, `publication` and `outcome` to follow a run from dispatch to its final report. For example, `jq -c 'select(.event=="publication") | {timestamp,publication,head}' events.jsonl` shows when each simulated feed head became visible.

## Licence

GitHubSim is distributed under the [MIT License](LICENSE).
