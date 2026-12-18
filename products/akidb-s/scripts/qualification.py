"""Common acceptance checks for the native AkiDB-S qualification runners."""

import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha256(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def turso_sources(lock):
    """Return the sorted unique sources of every Turso package in Cargo.lock."""
    # The qualification scripts support Python 3.9, where tomllib is not
    # available. Cargo.lock writes one simple string per field, so scan the
    # [[package]] blocks directly.
    sources = set()
    in_package = False
    name = None
    source = None

    def finish_package():
        if in_package and name is not None and (name == "turso" or name.startswith("turso_")):
            require(source is not None, f"Turso package {name} has no source in {lock}")
            sources.add(source)

    with Path(lock).open(encoding="utf-8") as file:
        for line in file:
            line = line.strip()
            if line.startswith("[[package]]"):
                finish_package()
                in_package, name, source = True, None, None
            elif line.startswith("["):
                finish_package()
                in_package, name, source = False, None, None
            elif in_package and line.startswith("name = "):
                name = line.split("=", 1)[1].strip().strip('"')
            elif in_package and line.startswith("source = "):
                source = line.split("=", 1)[1].strip().strip('"')
    finish_package()
    return sorted(sources)


def source_hash(runner):
    files = [
        ROOT / "Cargo.toml",
        ROOT / "Cargo.lock",
        Path(__file__).resolve(),
        Path(runner).resolve(),
    ]
    for folder in ("src", "examples", "tests"):
        files.extend((ROOT / folder).rglob("*.rs"))
    names = sorted(p.relative_to(ROOT).as_posix() for p in files)
    manifest = "".join(f"{sha256(ROOT / name)}  {name}\n" for name in names)
    return hashlib.sha256(manifest.encode()).hexdigest()


def build_example(source, work, example):
    # Share dependencies, but keep each executable before Cargo replaces it.
    target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")).resolve()
    output = subprocess.check_output(
        ["cargo", "build", "--locked", "--release", "--example", example,
         "--message-format=json-render-diagnostics"],
        cwd=source, env={**os.environ, "CARGO_TARGET_DIR": str(target)}, timeout=1800,
    )
    binary, = (Path(row["executable"]) for row in map(json.loads, output.splitlines())
               if row.get("executable") and row["target"]["name"] == example)
    probe = work / binary.name
    shutil.copy2(binary, probe)
    version = subprocess.check_output([probe, "--version"], text=True, timeout=10).strip()
    return probe, {"version": version, "executable_sha256": sha256(probe),
                   "lock_sha256": sha256(source / "Cargo.lock"),
                   "turso_sources": turso_sources(source / "Cargo.lock")}


def verify_engine(engine, invoke, expected, cycles):
    probe = invoke("probe")
    identity = probe["identity"]
    native = engine == "turso"
    require(all(identity[k] == v for k, v in expected.items()), identity)
    require(identity["engine"] == ("Turso" if native else "Sqlite"), identity)
    require(identity["journal_mode"] == ("mvcc" if native else "wal"), identity)
    require(identity["synchronous"] == 2 and identity["busy_timeout_ms"] == 0, identity)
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
            if i >= cycles and (
                not interrupt or any(not r["operation_completion_witness"] for r in runs)
            ):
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
        require(
            not interrupt or any(not r["operation_completion_witness"] for r in runs),
            f"observed {phase} completion before every kill, rerun with more cycles",
        )
        recovery[phase] = runs

    workloads = invoke("benchmark", "4", "50")
    require([w["workload"] for w in workloads] == ["Disjoint", "Hot", "Mixed"], workloads)
    for row in workloads:
        require(row["identity"] == identity and row["writers"] == 4, row)
        require(row["readers"] == int(row["workload"] == "Mixed"), row)
        require(row["writes"]["committed"] == 200, row)
    require(workloads[-1]["reads"]["committed"] == 50, workloads)
    return {"probe": probe, "recovery": recovery, "workloads": workloads}
