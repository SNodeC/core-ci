"""Check the generated native requirements against the daemon's direct ELF imports."""

import json
import os
import re
import subprocess
import sys

binary, package = sys.argv[1:]
target = json.loads(os.environ["TARGET_JSON"])
framework = next(d for d in json.loads(os.environ["DEPENDENCIES_JSON"]) if d["package"] == "snodec")
release = f"{framework['version']}-{framework['revision']}"

dynamic = subprocess.check_output(["readelf", "-d", binary], text=True, env=dict(os.environ, LC_ALL="C"))
needed = set(re.findall(r"\(NEEDED\).*?\[lib(snodec-[^.]+)\.so\.", dynamic))
if target["family"] == "deb":
    bound = f" (= {release}~{target['codename']})"
    requirements = subprocess.check_output(["dpkg-deb", "-f", package, "Depends"], text=True).split(",")
else:
    bound = f" = {release}.{target['disttag']}"
    requirements = subprocess.check_output(["rpm", "-qp", "--requires", package], text=True).splitlines()
    modes = subprocess.check_output(["rpm", "-qp", "--qf", "[%{FILEMODES:perms} %{FILENAMES}\n]", package], text=True)
    for entry in modes.splitlines():
        if entry.startswith("d") and (entry[5] == "w" or entry[8] == "w"):
            raise SystemExit(f"Unexpected writable package directory: {entry}")

actual = {entry.strip() for entry in requirements if entry.strip().startswith("snodec")}
expected = {name + bound for name in needed}
if not expected or actual != expected:
    raise SystemExit(f"Extra runtime requirements {actual - expected}, missing {expected - actual}")
