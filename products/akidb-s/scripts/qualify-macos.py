#!/usr/bin/env python3
"""Run the native Apple Silicon release checks and write a local JSON receipt."""

import argparse
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SQLITE = "/usr/bin/sqlite3"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def run(*args, timeout=120, env=None):
    result = subprocess.run(
        args, cwd=ROOT, text=True, capture_output=True, timeout=timeout, env=env
    )
    if result.returncode:
        sys.stderr.write(result.stdout + result.stderr)
        result.check_returncode()
    return result.stdout.strip()


def sha256(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def source_hash():
    files = [ROOT / "Cargo.toml", ROOT / "Cargo.lock", Path(__file__).resolve()]
    for folder in ("src", "examples", "tests"):
        files.extend((ROOT / folder).rglob("*.rs"))
    manifest = "".join(f"{sha256(p)}  {p.relative_to(ROOT)}\n" for p in sorted(files))
    return hashlib.sha256(manifest.encode()).hexdigest()


def test_volume():
    with tempfile.TemporaryDirectory() as temp:
        device = run("df", "-P", temp).splitlines()[-1].split()[0]
        info = plistlib.loads(run("diskutil", "info", "-plist", device).encode())
        directory = Path(temp)
        (directory / "Test").touch()
        return dict(filesystem=info["FilesystemType"], case_sensitive=not (directory / "test").exists())


def verify_binary(binary, system_sqlite):
    arch = run("xcrun", "lipo", "-archs", binary)
    require(arch == "arm64", f"unexpected architecture {arch}")
    version = run("xcrun", "vtool", "-show-build", binary)
    require(re.search(r"\bplatform MACOS\b", version), version)
    require(re.search(r"\bminos 26\.0\b", version), version)
    run("codesign", "--verify", "--strict", binary)
    links = [line.split()[0] for line in run("otool", "-L", binary).splitlines()[1:]]
    require(links and all(p.startswith(("/usr/lib/", "/System/Library/")) for p in links), links)
    require(any("libsqlite3" in p for p in links) == system_sqlite, links)
    return dict(sha256=sha256(binary), arch=arch, minimum_macos="26.0", dependencies=links)


def verify_engine(binary, engine, fullfsync, cycles):
    def invoke(*args):
        with tempfile.TemporaryDirectory() as work:
            result = run(binary, engine, *args, env={**os.environ, "TMPDIR": work})
            require(not any(Path(work).iterdir()), f"{engine} {args} left temporary files")
            return json.loads(result)

    probe = invoke("probe")
    identity = probe["identity"]
    native = engine == "turso"
    require(identity["platform"] == "macos" and identity["architecture"] == "aarch64", identity)
    require(identity["engine"] == ("Turso" if native else "Sqlite"), identity)
    require(identity["journal_mode"] == ("mvcc" if native else "wal"), identity)
    require(identity["synchronous"] == 2 and identity["fullfsync"] == int(fullfsync), identity)
    require(probe["repeatable_read_and_no_dirty_reads"] == probe["rollback"] == "pass", probe)
    require(probe["adjacent_keys"] == ("committed" if native else "begin"), probe)
    require(probe["same_key"] == ("write" if native else "begin"), probe)
    require(probe["disjoint_writes_after_reading_both_rows"] == probe["adjacent_keys"], probe)
    backup = probe["backup_restore"]
    require(backup["status"] == "pass", backup)
    snapshot = backup["sqlite_export"] if native else backup["stock_sqlite_tool"]
    require(snapshot["status"] == "pass" and snapshot["read_only"], snapshot)
    for result in (probe["stock_sqlite_tool"], backup["stock_sqlite_tool"]):
        if native:
            require(result["status"] == "failed" and "not a database" in result["stderr"], result)
        else:
            require(result["status"] == "pass", result)

    recovery = {}
    for phase in ("pending", "commit", "committed", "checkpoint"):
        runs = []
        interrupt = phase in ("commit", "checkpoint")
        for i in range(cycles + 3):
            # A fast operation can finish before the kill arrives. Record
            # every outcome and allow up to three more attempts for coverage.
            if i >= cycles and (not interrupt or any(not r["operation_completion_witness"] for r in runs)):
                break
            record = invoke("recover", phase)
            require(record.pop("identity") == identity, record)
            require(record["phase"] == phase and record["integrity"] == "ok", record)
            require(record["post_recovery_write"] == "pass", record)
            require(record["uncommitted_changes_visible"] is False, record)
            done = record["operation_completion_witness"]
            growth = record["observed_file_growth_bytes"]
            prefixes = record["verified_journal_prefix_bytes"]
            if phase == "committed":
                require(done and growth >= 4 and prefixes == [1, growth // 2, growth - 1], record)
            else:
                require(prefixes is None, record)
            acknowledged = phase == "checkpoint" or done
            require(record["acknowledged_commits_recovered"] == 64 + acknowledged, record)
            require(record["acknowledged_rows_recovered"] == 128 * (1 + acknowledged), record)
            require((growth > 0) == (phase != "pending"), record)
            if phase != "commit" or done:
                require(record["extra_transaction_recovered"] == acknowledged, record)
            runs.append(record)
        require(not interrupt or any(not r["operation_completion_witness"] for r in runs),
                f"observed {phase} completion before every kill, rerun with more cycles")
        recovery[phase] = runs

    workloads = invoke("benchmark", "4", "50")
    require([w["workload"] for w in workloads] == ["Disjoint", "Hot", "Mixed"], workloads)
    require(all(w["writes"]["committed"] == 200 for w in workloads), workloads)
    require(workloads[-1]["reads"]["committed"] == 50, workloads)
    return dict(probe=probe, recovery=recovery, workloads=workloads)


def profile(features, cycles):
    # Build the default and all-features combinations as consumers do.
    if features == ["bundled", "turso-preview"]:
        flags = []
    elif len(features) == 3:
        flags = ["--all-features"]
    else:
        flags = ["--no-default-features"]
        if features:
            flags.extend(["--features", ",".join(features)])
    options = ("--release", "--locked", *flags)
    tests = run("cargo", "test", *options, "--no-fail-fast", "--", "--format=pretty", timeout=1800)
    passed = sum(map(int, re.findall(r"test result: ok\. (\d+) passed", tests)))
    names = sorted(re.findall(r"^test (.+?) \.\.\. ok$", tests, re.MULTILINE))
    require(passed == len(names) and not re.search(r"\b[1-9]\d* (ignored|filtered out)", tests), tests)
    required = {"simultaneous_first_sqlite_writers_share_one_database",
                "commit_rollback_and_nested_savepoints",
                "sqlite_backup_is_a_single_main_database_even_with_attached_and_temp_tables"}
    if "turso-preview" in features:
        required.update({"differential::mixed_batches_match_sqlite_after_every_commit_and_rollback",
                         "scoped_transactions_finish_before_prepared_statements_can_be_reused",
                         "indexed_wal_records_and_deleted_ids_survive_the_complete_exchange"})
    require(required.issubset(names), f"missing tests {required.difference(names)}")
    artifacts = run("cargo", "build", *options, "--example", "qualification",
                    "--message-format=json", timeout=1800)
    binary, = (Path(item["executable"]) for item in map(json.loads, artifacts.splitlines())
               if item.get("executable") and item["target"]["name"] == "qualification")
    result = {"tests": passed, "passed_tests": names, "flags": flags,
              "binary": verify_binary(binary, "bundled" not in features)}
    for engine in ("sqlite", "turso") if "turso-preview" in features else ("sqlite",):
        print(f"  {engine} with {cycles} kills per recovery phase", flush=True)
        result[engine] = verify_engine(binary, engine, "macos-fullfsync" in features, cycles)
    require(result["binary"]["sha256"] == sha256(binary), "binary changed during qualification")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cycles", type=int, default=5, help="minimum kills per engine and phase")
    parser.add_argument("--output", type=Path, help="new JSON file, defaults to the Cargo target directory")
    args = parser.parse_args()
    require(1 <= args.cycles <= 100, "cycles must be between 1 and 100")
    require(sys.platform == "darwin" and platform.machine() == "arm64", "requires native Apple Silicon")
    target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")).resolve()
    os.environ.update(CARGO_TARGET_DIR=str(target), MACOSX_DEPLOYMENT_TARGET="26.0",
                      AKIDB_S_SQLITE3=SQLITE, SQLITE3_NO_PKG_CONFIG="1",
                      AKIDB_S_VOLUME_ROWS="256", AKIDB_S_DIFFERENTIAL_BATCHES="100")
    now = dt.datetime.now(dt.timezone.utc)
    output = args.output or target / f"macos-{now:%Y%m%dT%H%M%SZ}.json"
    require(not output.exists(), f"receipt exists at {output}")
    report = {
        "started_utc": now.isoformat(),
        "minimum_cycles": args.cycles,
        "volume_rows": int(os.environ["AKIDB_S_VOLUME_ROWS"]),
        "differential_batches": int(os.environ["AKIDB_S_DIFFERENTIAL_BATCHES"]),
        "source_sha256": source_hash(),
        "test_volume": test_volume(),
        "macos": run("sw_vers", "-productVersion"),
        "build": run("sw_vers", "-buildVersion"),
        "cpu": run("sysctl", "-n", "machdep.cpu.brand_string"),
        "sdk": run("xcrun", "--show-sdk-version"),
        "clang": run("xcrun", "clang", "--version").splitlines()[0],
        "rust": run("rustc", "-vV"),
        "cargo": run("cargo", "-V"),
        "sqlite_cli": run(SQLITE, "-version"),
    }
    report["profiles"] = {}
    for name, features in [
        ("default", ["bundled", "turso-preview"]),
        ("system-turso", ["turso-preview"]),
        ("system", []),
        ("bundled", ["bundled"]),
    ]:
        for fullfsync in (False, True):
            label = name + ("-fullfsync" if fullfsync else "")
            selected = features + (["macos-fullfsync"] if fullfsync else [])
            print(f"Checking {label}", flush=True)
            report["profiles"][label] = profile(selected, args.cycles)
    require(report["source_sha256"] == source_hash(), "source changed during qualification")
    report["finished_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("x") as file:
        json.dump(report, file, indent=2)
        file.write("\n")
    print(f"PASS on macOS {report['macos']} arm64. Receipt at {output}")


if __name__ == "__main__":
    main()
