#!/usr/bin/env python3
"""Verify bundled SQLite and optional Turso MVCC on Windows x64."""

import argparse
import datetime as dt
import json
import os
import platform
import subprocess
import sys
import tempfile
from pathlib import Path

from qualification import ROOT, require, sha256, source_hash, turso_sources, verify_engine


def qualify(binary, sqlite3, engine, expected, cycles):
    def run_probe(*args):
        with tempfile.TemporaryDirectory(prefix="akidb ") as temp:
            work = Path(temp) / "O'Brien 驗證"
            work.mkdir()
            env = {
                **os.environ,
                "AKIDB_S_SQLITE3": str(sqlite3),
                "TEMP": str(work),
                "TMP": str(work),
            }
            output = subprocess.check_output([binary, engine, *args], cwd=work, env=env, timeout=90)
            require(not any(work.iterdir()), f"{args} left temporary files")
            return json.loads(output)

    return verify_engine(engine, run_probe, expected, cycles)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--sqlite3", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--profile", choices=("bundled", "default"), default="bundled")
    parser.add_argument("--cycles", type=int, default=3, help="minimum kills per engine and phase")
    args = parser.parse_args()
    require(1 <= args.cycles <= 100, "cycles must be between 1 and 100")
    require(not args.output.exists(), f"receipt exists at {args.output}")
    require(
        os.name == "nt" and platform.machine().upper() in ("AMD64", "X86_64"),
        "requires Windows x64",
    )
    binary = args.binary.resolve(strict=True)
    sqlite3 = args.sqlite3.resolve(strict=True)
    dual = args.profile == "default"
    expected = {
        "platform": "windows",
        "architecture": "x86_64",
        "fullfsync": None,
        "bundled_sqlite": True,
        "mvcc": dual,
    }
    report = {
        "windows": platform.version(),
        "commit": os.environ.get("GITHUB_SHA"),
        "started_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "minimum_cycles": args.cycles,
        "features": ["bundled", "mvcc"] if dual else ["bundled"],
        "source_sha256": source_hash(__file__),
        "turso_sources": turso_sources(ROOT / "Cargo.lock"),
        "binary_sha256": sha256(binary),
        "sqlite_cli_sha256": sha256(sqlite3),
        "sqlite_cli": subprocess.check_output([sqlite3, "-version"], timeout=30).decode().strip(),
    }
    for engine in ("sqlite", "turso") if dual else ("sqlite",):
        print(f"Checking {engine} with {args.cycles} kills per phase", flush=True)
        report[engine] = qualify(binary, sqlite3, engine, expected, args.cycles)
    require(sha256(binary) == report["binary_sha256"], "binary changed during qualification")
    require(sha256(sqlite3) == report["sqlite_cli_sha256"], "CLI changed during qualification")
    require(source_hash(__file__) == report["source_sha256"], "source changed during qualification")
    report["finished_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(report, output, indent=2)
        output.write("\n")
    print(f"PASS on Windows x64. Receipt at {args.output}")


if __name__ == "__main__":
    # Redirected Windows output can use a legacy code page even when the
    # console supports Unicode. A receipt path must not turn a pass into an error.
    sys.stdout.reconfigure(errors="backslashreplace")
    main()
