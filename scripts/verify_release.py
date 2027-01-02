#!/usr/bin/env python3
"""Verify the native reports for a platform release, including the v3.0.0 renumbering."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import release_soak as soak

ROOT = soak.ROOT
EVIDENCE = ROOT / "docs/quality/evidence"
REVIEWED = "690a41978b88051fbf6392c30304de47ca0fafb3"
VERSION = "3.0.0"
# Exact replacements in reviewed files. No dependency, feature or engine edits.
SQL = ('name = "ax-db-s"\nversion = "1.2.1"', 'name = "ax-db-s"\nversion = "3.0.0"')
NODE = ('name = "ax-db-s-node"\nversion = "0.1.0"', 'name = "ax-db-s-node"\nversion = "3.0.0"')
SDK = ('"version": "1.1.0"', '"version": "3.0.0"')
EDITS = {
    "Cargo.lock": [SQL],
    "products/ax-db-s/Cargo.toml": [SQL],
    "products/ax-db-s/Cargo.lock": [SQL],
    "products/ax-db-s/node/Cargo.toml": [NODE],
    "products/ax-db-s/node/Cargo.lock": [SQL, NODE],
    "products/ax-db-s/node/package.json": [('"version": "0.1.0"', '"version": "3.0.0"')],
    "products/ax-db-a/package.json": [SDK],
    "products/ax-db-a/package-lock.json": [SDK, SDK],
}
# These files do not run in the native workloads or contribute to the SDK digest.
PACKAGING = {"products/ax-db-a/README.md", "products/ax-db-a/scripts/verify-package.mjs"}


def check_edits(before: Path, after: Path, changed: set[str]) -> None:
    unexpected = changed - EDITS.keys() - PACKAGING
    soak.require(not unexpected, f"new duration reports required for {sorted(unexpected)}")
    for path, replacements in EDITS.items():
        expected = (before / path).read_bytes()
        for old, new in replacements:
            soak.require(old.encode() in expected, f"unexpected reviewed version in {path}")
            expected = expected.replace(old.encode(), new.encode(), 1)
        file = after / path
        soak.require(not file.is_symlink() and file.read_bytes() == expected,
                     f"expected version-only edit in {path}")


def verify() -> dict:
    versions = soak.versions()
    soak.require(len(set(versions.values())) == 1, "AX DB-A, AX DB-R and AX DB-S must share a version")
    if versions["akidb-r"] != VERSION:
        return soak.verify(EVIDENCE)

    # The reviewed commit contains all eight original reports. Verify them
    # with the exact code and full history used for their original acceptance.
    soak.git("merge-base", "--is-ancestor", REVIEWED, "HEAD")
    paths = {p for group in soak.INPUTS.values() for p in group}
    paths.update(("scripts/release_soak.py", "products/ax-db-s/node"))
    paths.update(f"docs/quality/evidence/{key}" for key in versions)
    soak.require(not soak.git("status", "--porcelain", "--untracked-files=all", "--", *paths),
                 "release inputs and evidence must be clean")
    changed = set(soak.git("diff", "--no-renames", "--name-only", REVIEWED, "HEAD", "--", *paths).splitlines())
    with tempfile.TemporaryDirectory() as directory:
        checkout = Path(directory) / "reviewed"
        soak.git("worktree", "add", "--quiet", "--detach", str(checkout), REVIEWED)
        try:
            check_edits(checkout, ROOT, changed)
            result = json.loads(subprocess.check_output(
                [sys.executable, "-B", "scripts/release_soak.py", "verify", "--hours", "4",
                 "--evidence", str(EVIDENCE)], cwd=checkout, timeout=120))
        finally:
            soak.git("worktree", "remove", str(checkout))
    return {**result, "reviewed_commit": REVIEWED, "release_versions": versions}


if __name__ == "__main__":
    print(json.dumps(verify(), indent=2))
