# Licensed under the Apache License, Version 2.0.

"""Regenerate native-pins.json from locked, locally supplied npm archives."""

import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile


def member_hash(archive, name):
    members = [m for m in archive.getmembers() if m.name == "package/" + name]
    if len(members) != 1 or not members[0].isfile() or not members[0].size:
        raise ValueError(f"Expected one non-empty regular file for {name}")
    with archive.extractfile(members[0]) as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def native_pins(directory):
    lock = Path(__file__).resolve().parents[1] / "package-lock.json"
    packages = json.loads(lock.read_text(encoding="utf-8"))["packages"]
    prefix = "node_modules/@duckdb/node-bindings-"
    libraries = {"darwin": "libduckdb.dylib", "linux": "libduckdb.so", "win32": "duckdb.dll"}
    pins = {}
    for key, entry in packages.items():
        if not key.startswith(prefix):
            continue
        target = key[len(prefix):]
        filename = entry["resolved"].rsplit("/", 1)[-1]
        if filename != f"node-bindings-{target}-{entry['version']}.tgz" or Path(filename).name != filename:
            raise ValueError(f"Unexpected archive name for {target}")
        data = (directory / filename).read_bytes()
        sri = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")
        if sri != entry["integrity"]:
            raise ValueError(f"Lockfile integrity mismatch for {target}")
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            pins[target] = {
                "integrity": sri,
                "addon_sha256": member_hash(archive, "duckdb.node"),
                "library_sha256": member_hash(archive, libraries[target.split("-")[0]]),
            }
    if not pins:
        raise ValueError("Missing native packages")
    return pins


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 scripts/native-pins.py DIRECTORY_OF_NPM_ARCHIVES")
    print(json.dumps(native_pins(Path(sys.argv[1])), indent=2, sort_keys=True))
