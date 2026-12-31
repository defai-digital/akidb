#!/usr/bin/env python3
"""Verify both consumers use the vendored engine and report the exact source."""

import json
import subprocess

from qualification import ROOT, check_turso_packages, require, turso_sources, vendor_source


def main():
    source = vendor_source(ROOT)
    result = {"source": source}
    for name, directory in (("rust", ROOT), ("node", ROOT / "node")):
        metadata = subprocess.check_output(
            ["cargo", "metadata", "--locked", "--format-version", "1"], cwd=directory
        )
        result[name] = check_turso_packages(ROOT, json.loads(metadata)["packages"])
        # The Node manifest is one level below the Rust workspace.
        require(turso_sources(directory / "Cargo.lock", product=ROOT) == [source],
                f"Unexpected {name} lockfile source")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
