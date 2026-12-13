#!/usr/bin/env python3
"""Verify bundled SQLite WAL on Windows x64 using the qualification executable."""

import argparse
import hashlib
import json
import os
import platform
import subprocess
import tempfile
from pathlib import Path


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def qualify(binary, sqlite3):
    def run_probe(*args):
        with tempfile.TemporaryDirectory(prefix="akidb ") as temp:
            work = Path(temp) / "驗證"
            work.mkdir()
            env = {
                **os.environ,
                "AKIDB_S_SQLITE3": str(sqlite3),
                "TEMP": str(work),
                "TMP": str(work),
            }
            output = subprocess.check_output(
                [binary, "sqlite", *args], cwd=work, env=env, timeout=90
            )
            require(not any(work.iterdir()), f"{args} left temporary files")
            return json.loads(output)

    probe = run_probe("probe")
    identity = probe["identity"]
    require(
        identity["platform"] == "windows" and identity["architecture"] == "x86_64",
        identity,
    )
    require(
        identity["engine"] == "Sqlite" and identity["journal_mode"] == "wal", identity
    )
    require(identity["synchronous"] == 2 and identity["fullfsync"] is None, identity)
    require(
        probe["repeatable_read_and_no_dirty_reads"] == probe["rollback"] == "pass",
        probe,
    )
    require(
        all(
            probe[key] == "begin"
            for key in (
                "adjacent_keys",
                "same_key",
                "disjoint_writes_after_reading_both_rows",
            )
        ),
        probe,
    )
    backup = probe["backup_restore"]
    snapshot = backup["stock_sqlite_tool"]
    require(
        backup["status"] == "pass"
        and snapshot["status"] == "pass"
        and snapshot["read_only"],
        backup,
    )
    require(probe["stock_sqlite_tool"]["status"] == "pass", probe)

    recovery = {}
    for phase in ("pending", "commit", "committed", "checkpoint"):
        records = [run_probe("recover", phase) for _ in range(3)]
        for record in records:
            require(record["identity"] == identity, record)
            require(record["phase"] == phase and record["integrity"] == "ok", record)
            require(record["post_recovery_write"] == "pass", record)
            require(record["uncommitted_changes_visible"] is False, record)
            done = record["operation_completion_witness"]
            extra = phase == "checkpoint" or done
            require(record["acknowledged_commits_recovered"] == 64 + extra, record)
            require(record["acknowledged_rows_recovered"] == 128 * (1 + extra), record)
            if phase != "commit" or done:
                require(record["extra_transaction_recovered"] == extra, record)
            growth = record["observed_file_growth_bytes"]
            require((growth > 0) == (phase != "pending"), record)
            prefixes = record["verified_journal_prefix_bytes"]
            if phase == "committed":
                require(
                    done and growth >= 4 and prefixes == [1, growth // 2, growth - 1],
                    record,
                )
            else:
                require(prefixes is None, record)
        recovery[phase] = records
    workloads = run_probe("benchmark", "4", "50")
    require(
        [row["workload"] for row in workloads] == ["Disjoint", "Hot", "Mixed"],
        workloads,
    )
    require(all(row["writes"]["committed"] == 200 for row in workloads), workloads)
    require(workloads[-1]["reads"]["committed"] == 50, workloads)
    return {"probe": probe, "recovery": recovery, "workloads": workloads}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--sqlite3", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    require(
        os.name == "nt" and platform.machine().upper() in ("AMD64", "X86_64"),
        "requires Windows x64",
    )
    binary = args.binary.resolve(strict=True)
    sqlite3 = args.sqlite3.resolve(strict=True)
    digest = hashlib.sha256(binary.read_bytes()).hexdigest()
    report = {
        "windows": platform.version(),
        "commit": os.environ.get("GITHUB_SHA"),
        "features": ["bundled"],
        "binary_sha256": digest,
        "sqlite_cli": subprocess.check_output([sqlite3, "-version"], timeout=30)
        .decode()
        .strip(),
        **qualify(binary, sqlite3),
    }
    require(
        hashlib.sha256(binary.read_bytes()).hexdigest() == digest,
        "binary changed during qualification",
    )
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(report, output, indent=2)
        output.write("\n")
    print(f"PASS on Windows x64. Receipt at {args.output}")


if __name__ == "__main__":
    main()
