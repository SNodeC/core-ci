# How core-ci packages itself

When you change a dependency range or a target, start with
[packages.json](packages.json). When the right inputs reach the build but
the native package has the wrong requirements, check
[the CPack hook](package/config.cmake). Those two decisions happen at
different times.

## What gets pinned

The schema-2 declaration names the package `core-ci` and covers releases
`>=1.0.0`. On admission, core-ci pins the validated declaration and the
`ci/` tree from the source repository’s default branch. The tag identifies
the product source. A recipe change on the default branch applies to future
admissions. It doesn’t silently change a retry of an existing release.

![The source commit, CI tree hash, target environment, contract version and bound outputs determine identity. A changed identity needs the next revision.](../docs/figures/build-identity.svg)

*The catalog supplies the target environment. Moving the job to a different runner with the same environment leaves the identity unchanged.*

### Where to make a change

| If you need to… | Change or inspect |
| --- | --- |
| Register another source | Follow the [registration checklist](https://github.com/SNodeC/Packages#new-repository) and coordinate access with the service operator. The [registry](https://github.com/SNodeC/Packages/blob/main/ci/registry.json) lists participating repositories. |
| Build core-ci on an existing target | Select its ID in [packages.json](packages.json) and check the family hook and dependency ranges here. |
| Add a platform or change runner placement | Start with the shared [target catalog](https://github.com/SNodeC/Packages/blob/main/ci/targets.json) and [runner routing instructions](https://github.com/SNodeC/Packages#new-repository). The [build workflow](https://github.com/SNodeC/Packages/blob/main/tools/build.py) prepares the environment and runs the [repository hooks](https://github.com/SNodeC/Packages#declarations-and-hooks). |
| Explain a selected producer or revision | Inspect the Try’s frozen inputs and [scheduler rules](../SPEC.md#7-scheduling-execution-and-publication-authoritative), Y4–Y5. |
| Diagnose a missing feed entry after a successful build | Inspect the publication plan in core-ci and its per-build results. The [publisher](https://github.com/SNodeC/Packages#package-workflows) changes the feed. |

### Three dependency checks

| Package | Scheduler range | Daemon build in [CMake](../CMakeLists.txt) |
| --- | --- | --- |
| `snodec` | `>=7.0.0,<8.0.0` | Requests `snodec 7.0.0`, accepting later 7.x releases. Requires `db-mariadb`, `http-client`, `net-in-stream-tls` and `http-server-express-tls-in`. |
| `snodec-idp` | `>=2.3.0,<3.0.0` | Requests `snodec-auth 2.3.0`, the first 2.x release built against SNode.C 7, and links `snodec-auth::auth-client`. |

1. **Planning** uses those ranges on the requested target. A compatible
   local CMake configuration alone cannot make a release eligible.
   Before dispatch the scheduler freezes the chosen outputs and their
   transitive inputs, including exact revisions and served checksums.
2. **Building** uses the workflow’s verified inputs. The workflow installs
   those packages in the target environment before CMake looks for them.
   A developer’s local build sees packages in the local search path.
3. **Packaging** translates the frozen version and revision of each
   dependency into exact native requirements. A downstream installer
   must resolve those exact versions or reject the transaction.

![Illustrative trixie amd64 build. The snodec range admits 5.0.1. The scheduler freezes revision 3. CMake finds the installed components and CPack requires snodec-http-client version 5.0.1-3~trixie.](../docs/figures/dependency-stages.svg)

*Follow one component of the selected output. The range allows several versions, but this DEB requires exactly one.*

## Where core-ci builds

The current declaration has **25 targets**. A configured target can still
be waiting for a compatible dependency. For current availability,
check the target’s Build.

| Distribution | Releases | Architectures per release | Targets |
| --- | --- | --- | ---: |
| Debian | trixie, forky, sid | amd64, arm64, armhf, riscv64 | 12 |
| Ubuntu | noble, resolute | amd64, arm64 | 4 |
| Fedora | 43, 44 | x86_64, aarch64 | 4 |
| Rocky Linux | 9, 10 | x86_64, aarch64 | 4 |
| Raspberry Pi OS | trixie | arm64 | 1 |

Both `deb` and `rpm` use [native.sh](package/native.sh). Raspberry Pi OS
Bookworm is absent. An empty `openwrt` build-dependency list doesn’t add
an OpenWrt target or hook.

## Follow one build

![The workflow verifies and installs inputs. The pinned hook builds Release, runs tests outside the mariadb label and generates DEB Depends or RPM Requires. Signing happens during publication.](../docs/figures/native-package.svg)

*Each target takes one branch. The suffix on a dependency comes from that target’s codename or distribution tag.*

1. **Prepare the environment.** The catalog supplies the base toolchain
   environment. See `build_dependencies` in the declaration for the exact
   DEB and RPM package names. They cover CMake, C++, make, pkg-config,
   Python and development libraries. The workflow environment also needs
   the hook’s tools, including `jq`, `nproc`, CTest, CPack and the native
   package tooling. Check zlib discovery along with OpenSSL and nlohmann_json.
2. **Select the recipe.** `SOURCE_DIR` contains the tagged source.
   `CI_DIR` contains the pinned `ci/` tree. The hook reads family,
   distribution, release and architecture from `TARGET_JSON`. Rocky 9 adds
   `gcc-toolset-14-gcc-c++` and sources `/opt/rh/gcc-toolset-14/enable`.
   On armhf, sign-compare warnings remain warnings.
3. **Compile and test.** The hook uses `/tmp/codex/build/core-ci/wave`
   inside the isolated job as its build directory and `TMPDIR`. It enables
   `CORECI_WITH_SNODEC`, builds Release for `/usr` and runs CTest with
   `-LE mariadb`. That selection excludes the database and browser tests.
   The [full qualification](../tests/dashboard/README.md) runs separately.
4. **Produce the package.** CPack reads the generated build configuration
   with `CPACK_PROJECT_CONFIG_FILE` set to `$CI_DIR/package/config.cmake`.
   DEB combines `PACKAGE_VERSION` and `PACKAGE_RELEASE` with a hyphen.
   RPM receives them separately. The output directory also gets
   `core-ci.packages` containing the package name.
5. **Hand off the artifact.** The workflow uploads the artifact and reports
   the result. A separate publication workflow signs and updates the feed.
   A successful package build alone doesn’t establish availability.

## Inspect native requirements

[The base CPack settings](../cmake/Packing.cmake) enable Debian shared-library
dependency discovery and specify `libmariadb3`, `systemd` and
`init-system-helpers`. RPM explicitly requires `mariadb-connector-c`,
`openssl-libs` and `systemd`. The project configuration attaches
[postinst](package/postinst) and [postrm](package/postrm) for both formats.
See [service operations](../packaging/README.md) for restart behavior.

When `DEPENDENCIES_JSON` is supplied, the hook expects two entries with
`package`, `version` and `revision` and maps the package names as follows.

| Frozen producer | Native packages receiving the exact bound |
| --- | --- |
| `snodec` | `snodec-db-mariadb`, `snodec-http-client`, `snodec-net-in-stream-tls`, `snodec-http-server-express-tls-in` |
| `snodec-idp` | `snodec-idp-client-dev` |

DEB uses `version-revision~codename` and RPM uses
`version-revision.disttag`. The suffix comes from `TARGET_JSON`. Compare
the resulting dependencies with **Frozen inputs** on the exact Build Try.
Use `dpkg-deb --field "$DEB" Depends` or `rpm -qp --requires "$RPM"` on
the artifact before publishing. Check that the release suffix matches the
intended distribution.

Local CPack defaults to the checkout’s `ci/package/config.cmake` and
the project version from [VERSION](../VERSION). Without `DEPENDENCIES_JSON`
it skips those exact bounds. A local package can help check the file layout,
but it doesn’t demonstrate a match to a scheduled build.
