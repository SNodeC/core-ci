# Complete fact stream for custom dashboards

A future authenticated dashboard could use its own HTML, CSS and JavaScript to
explore every operator-visible orchestration fact. Candidate data includes frozen
inputs, artifact splits, original and served checksums, feed paths, rollback-point
membership and scheduler pass openings.

PR #117 reserves this detail for scoped requests. Its live stream serves the
displayed pages. Before extending the feed, measure the additional bytes per connected tab
and the cost of catching up after reconnect. Workflow execution grants remain on
the authenticated claim path.
