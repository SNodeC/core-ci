# Dashboard HTTP checks

The Y HTTP scenarios start the daemon, a socket-only private MariaDB and loopback GitHubSim/OAuth fixtures. The SSE cases cover session renewal, revocation, keepalive, coalescing, compression and row completeness while work changes. The test clock advances only the disposable daemon.

`python3 tests/waves_browser.py BUILD_DIRECTORY SCREENSHOT_DIRECTORY` verifies all six entity pages at 390, 768 and 1440 pixels in Chrome. It exercises native matrix clicks, immutable pieces from the browser cache, wave playback and a live minute of real rebuild/failure/acknowledgement/retry changes while checking pointer-row and keyboard-focus anchoring. Screenshots and transfer/layout measurements are saved in the selected directory. The fixture accepts localhost only.

`python3 tests/waves_dump.py BUILD_DIRECTORY DUMP OUTPUT_DIRECTORY` upgrades a retained production dump in a private socket-only instance, checks every projected row column and measures snapshot and settled pieces. The private instance is removed afterwards; the dump is retained.
