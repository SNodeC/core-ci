# Dashboard HTTP checks

The Y HTTP scenarios start the daemon, a socket-only MariaDB instance, and local GitHub and OAuth fixtures. Run them with `ctest --test-dir BUILD_DIRECTORY -R Y_Http --output-on-failure`. Set `CORECI_DASHBOARD_SCREENSHOTS` to a directory to exercise navigation in Chrome and capture the populated overview and repository pages.

The SSE cases cover session renewal, revocation, keepalive and coalescing while work changes. The test clock advances wall and monotonic time only inside the disposable daemon.
