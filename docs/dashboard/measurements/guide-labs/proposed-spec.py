"""Proposal for owner approval. Apply only after the owner adopts this exact script."""
import hashlib
from pathlib import Path
import sys

spec = Path("SPEC.md")
source = spec.read_bytes()
before = "affb4bd9bb19e42dedbc2e5f32e9d5ebbcfbb2249329433536885c484c2823fd"
after = "39d8fe13301d7aff2aa3463b6335957cfb43cc38138ffe38d4a00890f353f843"
anchor = b'Expanded details grow freely. Preserve all other accepted invariants.\n'
amendment = """
Owner amendment (independent User Guide and target matrices)
This supersedes any earlier requirement to embed Help in the dashboard.
The single Help control requests a separate top-level browser window for
the User Guide. The browser may open a tab instead. Reuse that same window
or tab on subsequent activations. Only explicit Help activation takes the
reader to the current dashboard chapter. Preserve the independent reading
history, position, examples and window geometry across dashboard navigation,
live updates and playback. The reader remains usable if the dashboard closes.

Show navigation and reading side by side where space permits. On narrow
screens let the reader switch between them without losing their place.
Explain relationships and consequences with graphics and interactive
educational simulations. Keep examples local and isolated from real state.
The guide makes no scheduler API requests and opens no event stream.

Across comparable target matrices, align corresponding columns and centre
each heading over its status squares. Use consistent square dimensions,
row heights and spacing. Keep this geometry stable during live updates.
Preserve exact architecture and target identities and their navigation.
""".encode()
if hashlib.sha256(source).hexdigest() != before or source.count(anchor) != 1:
    sys.exit("Unexpected SPEC.md or anchor. Nothing changed.")
result = source.replace(anchor, anchor + amendment)
if hashlib.sha256(result).hexdigest() != after:
    sys.exit("Unexpected result. Nothing changed.")
spec.write_bytes(result)
