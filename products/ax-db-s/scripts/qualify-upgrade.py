#!/usr/bin/env python3
"""Test both file formats against an extracted older AX DB-S source package."""

import argparse
import json
import os
import platform
import shutil
import sqlite3
import subprocess
import tempfile
import tomllib
from contextlib import closing
from pathlib import Path

from qualification import ROOT, build_example, require, sha256, source_hash


def inspect_snapshot(path, extra):
    expected = [(1, "東京", 100, b"\x00\xff")]
    if extra:
        expected.append(extra)
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], path)
        require(not db.execute("PRAGMA foreign_key_check").fetchall(), path)
        rows = db.execute(
            "SELECT e.id, a.name, amount, memo FROM entries e "
            "LEFT JOIN accounts a ON e.account=a.id ORDER BY e.id"
        ).fetchall()
        require(rows == expected, (path, rows))


def exercise(previous, candidate, work, start, restore_tool):
    def run(binary, mode, folder, extra=None):
        result = subprocess.run([binary, mode, folder], cwd=folder, timeout=90)
        require(result.returncode == (73 if mode == "interrupt" else 0),
                (binary, mode, result.returncode))
        inspect_snapshot(folder / f"{mode}.sqlite", extra)
        # Let the candidate be the first process to recover the live files.
        if mode != "interrupt":
            inspect_snapshot(folder / "wal.db", extra)

    live = work / start
    live.mkdir()
    run(previous, start, live)
    new_row = (2, "東京", 25, None)
    run(candidate, "upgrade", live, new_row)
    run(candidate, "verify-upgrade", live, new_row)

    def restore(name):
        destination = live / name
        destination.mkdir()
        for engine in ("wal", "mvcc"):
            source = live / f"{name}-{engine}.db"
            target = destination / f"{engine}.db"
            original = sha256(source)
            command = [restore_tool, "sqlite" if engine == "wal" else "mvcc", source]
            subprocess.run(command, check=True, stdout=subprocess.DEVNULL, timeout=90)
            subprocess.run([*command, target], check=True, stdout=subprocess.DEVNULL, timeout=90)
            restored = sha256(target)
            repeated = subprocess.run([*command, target], capture_output=True, timeout=90)
            require(repeated.returncode == 1, ("expected occupied destination", target))
            require(sha256(target) == restored and sha256(source) == original,
                    f"unexpected modification in {name} {engine}")
        return destination

    run(candidate, "verify-upgrade", restore("upgrade"), new_row)
    # Rollback always starts from the backup taken with the earlier release.
    restored = restore(start)
    old_row = (3, "東京", -7, None)
    run(previous, "rollback", restored, old_row)
    run(previous, "verify-rollback", restored, old_row)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("previous", type=Path, help="trusted older package with Cargo.lock")
    parser.add_argument("--output", type=Path, help="new JSON receipt")
    args = parser.parse_args()
    require(not args.output or not args.output.exists(), "receipt already exists")
    report = {"system": platform.system(), "architecture": platform.machine(),
              "commit": os.environ.get("GITHUB_SHA"),
              "sqlite_verifier": sqlite3.sqlite_version, "source_sha256": source_hash(__file__),
              "backends": ["sqlite", "turso"], "cases": {}}
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        baseline = work / "previous"
        baseline.mkdir()
        for item in ("Cargo.toml", "Cargo.lock"):
            shutil.copyfile(args.previous / item, baseline / item)
        for folder in ("src", "tests", "examples"):
            shutil.copytree(args.previous / folder, baseline / folder)
        manifest = tomllib.loads((baseline / "Cargo.toml").read_text(encoding="utf-8"))
        package = manifest["package"]["name"]
        require(package in {"akidb-s", "ax-db-s"}, f"unexpected SQL package: {package}")
        fixture = (ROOT / "examples/upgrade_fixture.rs").read_text(encoding="utf-8")
        if package == "akidb-s":
            fixture = fixture.replace("ax_db_s::", "akidb_s::")
        (baseline / "examples/upgrade_fixture.rs").write_text(fixture, encoding="utf-8")
        previous, report["previous"] = build_example(baseline, baseline, "upgrade_fixture")
        candidate, report["candidate"] = build_example(ROOT, work, "upgrade_fixture")
        restore_tool, report["restore_tool"] = build_example(ROOT, work, "restore")
        require(report["restore_tool"]["version"] == report["candidate"]["version"],
                "restore tool does not match candidate")
        require(package == "akidb-s"
                or report["previous"]["version"] != report["candidate"]["version"],
                "supply a different release as the baseline")
        for start in ("seed", "interrupt"):
            exercise(previous, candidate, work, start, restore_tool)
            report["cases"][start] = {"upgrade": "pass", "reopen": "pass",
                                      "verify_backup": "pass", "restore": "pass",
                                      "no_clobber": "pass", "rollback": "pass"}
    require(report["source_sha256"] == source_hash(__file__), "source changed during qualification")
    if args.output:
        with args.output.open("x", encoding="utf-8") as file:
            json.dump(report, file, indent=2)
            file.write("\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
