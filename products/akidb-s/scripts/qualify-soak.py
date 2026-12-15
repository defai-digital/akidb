#!/usr/bin/env python3
"""Exercise concurrent applications and live restores for a measured duration."""

import argparse
import datetime as dt
import json
import math
import os
import platform
import subprocess
import tempfile
import time
from pathlib import Path

from qualification import ROOT, build_example, require, sha256, source_hash

PROFILES = {"sqlite", "mvcc-concurrent", "mvcc-immediate", "mvcc-foreign-keys"}


def validate(result, version, seconds, pause_ms, elapsed):
    require(result["version"] == version, "version mismatch")
    require(result["requested_seconds"] == seconds and result["pause_ms"] == pause_ms,
            "workload parameters do not match")
    rows = result["profiles"]
    require(len(rows) == len(PROFILES) and {r["profile"] for r in rows} == PROFILES,
            "missing or repeated workload")
    for row in rows:
        require(math.isfinite(row["seconds"]) and seconds <= row["seconds"] <= elapsed,
                f"unexpected elapsed time in {row}")
        require(row["integrity"] == "ok" and row["writers"] == 4, row)
        for counter in ("reads", "validated_live_restores", "rollbacks", "immediate_rejections"):
            require(type(row[counter]) is int and row[counter] > 0, row)
        for counter in ("deferred_rejections", "begin_retries", "busy_backups"):
            require(type(row[counter]) is int and row[counter] >= 0, row)
        fk = row["profile"] in ("sqlite", "mvcc-foreign-keys")
        require((row["deferred_rejections"] > 0) == fk, row)
        counts = row["reopened"]
        require(len(counts) == row["writers"] and all(type(n) is int and n > 0 for n in counts), row)
        require(sum(counts) == row["commits"], f"durable total mismatch in {row}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=int, default=60, help="duration of all four profiles in parallel")
    parser.add_argument("--pause-ms", type=int, default=20, help="delay after each writer operation")
    parser.add_argument("--output", type=Path, help="new JSON receipt")
    args = parser.parse_args()
    require(args.seconds > 0 and 0 <= args.pause_ms <= 1000, "invalid duration or delay")
    require(not args.output or not args.output.exists(), "receipt already exists")
    report = {"system": platform.system(), "architecture": platform.machine(),
              "commit": os.environ.get("GITHUB_SHA"), "source_sha256": source_hash(__file__)}
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        binary, report["build"] = build_example(ROOT, work, "soak")
        data = work / "data"
        data.mkdir()
        env = dict(os.environ, TMPDIR=str(data), TEMP=str(data), TMP=str(data))
        report["started_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
        start = time.monotonic()
        output = subprocess.check_output([binary, str(args.seconds), str(args.pause_ms)],
                                         env=env, cwd=work, timeout=args.seconds + 180)
        elapsed = time.monotonic() - start
        report["finished_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
        result = json.loads(output)
        validate(result, report["build"]["version"], args.seconds, args.pause_ms, elapsed)
        require(sha256(binary) == report["build"]["executable_sha256"], "binary changed")
        require(not any(data.iterdir()), "temporary data left after run")
        report["workload"] = result
        report["elapsed_seconds"] = elapsed
    require(report["source_sha256"] == source_hash(__file__), "source changed during qualification")
    if args.output:
        with args.output.open("x", encoding="utf-8") as file:
            json.dump(report, file, indent=2)
            file.write("\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
