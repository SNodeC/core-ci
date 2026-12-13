"""Proposal for owner approval. Apply only after the owner adopts this exact script."""
import hashlib
from pathlib import Path
import sys

spec = Path("SPEC.md")
source = spec.read_bytes()
before = "11cdbf4be0996c701101c7a886c81879f49030a4e5d742f4a10c83fb7388c204"
after = "875ceb6e6b30dff46e474ecceaad33c7223a9e7860b1bc55734be5fc58bbed70"
anchor = b"Wave's timeline does not. Illustrations never act on or change real data.\n"
amendment = """Owner amendment (dashboard-wide, operator perspective first)
Start with the user's purpose, questions and next decision. Show the facts needed
to act or investigate first, at the level of detail the user expects. Group by
meaning and keep individual records accessible. Judge compactness, consistency
and interaction by how well they help new and experienced operators monitor,
learn, troubleshoot and reconstruct events. Measurements support that judgement.
Preserve correctness, security, architecture and the approved source ceiling.

This replaces the rule that dashboard navigation closes Help.
One discreet application-wide Help control in the shared header opens the integrated
modeless User Guide at the chapter corresponding to the current dashboard page.
Once opened, the guide remains open and retains its content, reading position,
internal history and window geometry independently of dashboard navigation.
Activating Help again explicitly navigates the guide to the chapter corresponding
to the current dashboard page. Guide navigation never changes dashboard navigation.
The guide does not obstruct operational interaction, interrupt live updates or
interrupt playback. All teaching material remains inside the guide, and all
illustrative interactions remain isolated from production state.
Only explicit Close dismisses the reader. A contextual jump keeps the prior
reading position reachable through guide Back. Avoid duplicate destinations.

Across the dashboard and guide, comparable rows share columns. Progress tracks
start and end at the same positions and have equal widths. Only the fill varies.
Right-align tabular numbers in dedicated columns. Vertically centre labels,
values, indicators, tracks and controls. Keep disclosure positions and compact
default row heights consistent. Live changes in digit counts never shift tracks
or neighbouring columns. Adapt the collection as a whole on small screens.
Expanded details grow freely. Preserve all other accepted invariants.
""".encode()
if hashlib.sha256(source).hexdigest() != before or source.count(anchor) != 1:
    sys.exit("Unexpected SPEC.md or anchor. Nothing changed.")
result = source.replace(anchor, anchor + amendment)
if hashlib.sha256(result).hexdigest() != after:
    sys.exit("Unexpected result. Nothing changed.")
spec.write_bytes(result)
