# Post-release package declaration

Merge this conversion only after the implementation PR is merged and the old
schema-1 pair has built and published core-ci 0.3.0. It is deliberately separate
from the implementation release commit. No new source version or tag is needed.

SNode.C discovery is unversioned (`>=0.0.0`). core-ci accepts the IDP client in
the range `>=2.0,<2.2` for both CMake discovery and scheduler bindings. Rocky 9
activates GCC Toolset 14.

Hooks use `SOURCE_DIR` for tagged source and `CI_DIR` for their own packaging
configuration and maintainer scripts. CPack records exact native dependency versions/revisions from
`DEPENDENCIES_JSON`; core-ci checks the declared compatibility ranges while planning. Local
packaging uses the same configuration under `ci/`. Existing formatter discovery
includes these CI CMake assets; shared style settings are unchanged.
