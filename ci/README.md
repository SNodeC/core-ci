# How core-ci packages itself

When you change a dependency range or a target, start with
[packages.json](packages.json). When the right inputs reach the build but
the native package has the wrong requirements, check
[the CPack hook](package/config.cmake). Those two decisions happen at
different times.

## What gets pinned

The schema-2 declaration names the package `core-ci` and covers releases
`>3.1.0`. Earlier sources lack the GCC 12 fix for Bookworm.
On admission, core-ci pins the validated declaration and the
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
3. **Packaging** binds the SNode.C libraries used by the daemon to their
   exact frozen version and revision. The IDP client is linked statically,
   so the frozen IDP selection stays a build input.

![Illustrative bookworm arm64 build. The snodec range admits 7.0.3. The scheduler freezes revision 1. CMake finds the installed components and CPack requires snodec-http-client version 7.0.3-1~bookworm.](../docs/figures/dependency-stages.svg)

*Follow one component of the selected output. The range allows several versions, but this DEB requires exactly one.*

## Where core-ci builds

The current declaration has **26 targets**. A configured target can still
be waiting for a compatible dependency. For current availability,
check the target’s Build.

| Distribution | Releases | Architectures per release | Targets |
| --- | --- | --- | ---: |
| Debian | trixie, forky, sid | amd64, arm64, armhf, riscv64 | 12 |
| Ubuntu | noble, resolute | amd64, arm64 | 4 |
| Fedora | 43, 44 | x86_64, aarch64 | 4 |
| Rocky Linux | 9, 10 | x86_64, aarch64 | 4 |
| Raspberry Pi OS | bookworm, trixie | arm64 | 2 |

Both `deb` and `rpm` use [native.sh](package/native.sh). On Raspberry Pi OS
Bookworm, use the catalog’s Debian arm64 image and signed Raspberry Pi
archive with the distribution’s GCC 12 and C++20 standard library. The
empty `openwrt` build-dependency list adds no target or hook.

## Follow one build

![The workflow verifies and installs inputs. The pinned hook builds Release, runs the functional packaging tests and generates DEB Depends or RPM Requires. Signing happens during publication.](../docs/figures/native-package.svg)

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
   `CORECI_WITH_SNODEC` and `BUILD_PACKAGING_TESTS`, disables
   `BUILD_DEVELOPMENT_TESTS` and `BUILD_GITHUBSIM`, and builds Release for
   `/usr`. CTest runs the
   standalone functional checks and GitHub adapter tests. The hook rejects
   sources without the packaging selector and fails if CTest finds no tests.
   The [full qualification](../tests/dashboard/README.md) runs separately.
4. **Produce the package.** CPack reads the generated build configuration
   with `CPACK_PROJECT_CONFIG_FILE` set to `$CI_DIR/package/config.cmake`.
   DEB combines `PACKAGE_VERSION` and `PACKAGE_RELEASE` with a hyphen.
   RPM receives them separately. The hook leaves only native artifacts
   at the top level of `OUTPUT_DIR`. Local CPack runs also write the
   package name to `core-ci.packages`.
5. **Hand off the artifact.** The workflow uploads the artifact and reports
   the result. A separate publication workflow signs and updates the feed.
   A successful package build alone doesn’t establish availability.

## Inspect native requirements

[The base CPack settings](../cmake/Packing.cmake) request systemd and,
on Debian, the helpers used to restart an active service on upgrade.
[postinst](package/postinst) and [postrm](package/postrm) handle service
integration. See [service operations](../packaging/README.md) for details.

With a packaged SNode.C SDK, Debian’s shared-library scanner reads the
exact dependencies from the framework’s `shlibs` records. For RPM and
unpackaged local SDKs, [the CPack hook](package/dependencies.cmake) reads
the staged daemon’s ELF imports to identify the SNode.C components. The
database module brings its MariaDB connector. Neither the full `snodec`
installation nor `snodec-idp-client-dev` is a runtime prerequisite.

A scheduled build supplies both producer selections in `DEPENDENCIES_JSON`.
The [artifact check](package/check.py) compares the daemon’s imports to
`dpkg-deb --field "$DEB" Depends` or `rpm -qp --requires "$RPM"`, including
the `version-revision~codename` or `version-revision.disttag` from the
frozen framework selection and `TARGET_JSON`. Local CPack requires no
CI variables. An unpackaged local SDK cannot provide a package revision.
