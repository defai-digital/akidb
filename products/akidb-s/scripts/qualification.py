"""Common acceptance checks for the native AkiDB-S qualification runners."""

import datetime as dt
import hashlib
import json
import math
import os
import platform
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def sha256(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


TURSO_CRATES = {
    "turso": "bindings/rust",
    "turso_core": "core",
    "turso_ext": "extensions/core",
    "turso_macros": "macros",
    "turso_parser": "sqlite/parser",
    "turso_sdk_kit": "sdk-kit",
    "turso_sdk_kit_macros": "sdk-kit-macros",
    "turso_sync_engine": "sync/engine",
    "turso_sync_sdk_kit": "sync/sdk-kit",
}


def vendor_root(product):
    # The standalone source archive keeps the same crate layout under its root.
    local = product / "vendor/turso"
    return local if local.is_dir() else product.parents[1] / "vendor/turso"


def vendor_source(product):
    root = vendor_root(product)
    for folder in TURSO_CRATES.values():
        require((root / folder / "Cargo.toml").is_file(), f"Missing vendored crate {folder}")
    digest = hashlib.sha256()
    for directory, folders, files in os.walk(root):
        folders[:] = sorted(name for name in folders if name != "target")
        for name in sorted(files):
            file = Path(directory, name)
            if file == root / "Cargo.lock":
                continue  # Generated when testing the engine workspace in isolation.
            digest.update(f"{sha256(file)}  {file.relative_to(root).as_posix()}\n".encode())
    return "path+vendor/turso#sha256=" + digest.hexdigest()


def check_turso_packages(product, packages):
    """Check the paths Cargo actually selected, including transitive crates."""
    root = vendor_root(product)
    selected = []
    for package in packages:
        name = package["name"]
        if name != "turso" and not name.startswith("turso_"):
            continue
        require(name in TURSO_CRATES, f"Unexpected engine crate {name}")
        path = root / TURSO_CRATES[name] / "Cargo.toml"
        require(package["source"] is None and package["version"] == "0.8.4"
                and Path(package["manifest_path"]).resolve() == path.resolve(),
                f"Unexpected source for {name}")
        selected.append({"name": name, "version": package["version"],
                         "path": path.relative_to(root).as_posix()})
    require(sorted(p["name"] for p in selected) == sorted(TURSO_CRATES),
            "Incomplete or duplicated Turso packages")
    return sorted(selected, key=lambda item: item["name"])


def turso_sources(lock, product=None):
    """Return the sorted unique sources of every Turso package in Cargo.lock."""
    # The qualification scripts support Python 3.9, where tomllib is not
    # available. Cargo.lock writes one simple string per field, so scan the
    # [[package]] blocks directly.
    sources = set()
    local = []
    in_package = False
    name = None
    source = None

    def finish_package():
        if in_package and name is not None and (name == "turso" or name.startswith("turso_")):
            if source is None:
                local.append(name)
            else:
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
    if local:
        require(not sources and sorted(local) == sorted(TURSO_CRATES),
                f"Unexpected local Turso packages in {lock}")
        return [vendor_source(product or Path(lock).parent)]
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
    manifest += vendor_source(ROOT)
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


PROFILES = {"sqlite", "mvcc-concurrent", "mvcc-immediate", "mvcc-foreign-keys"}


def run_soak(seconds, pause_ms, continuous, commit, log=None):
    """Build a private copy of the locked workload and measure only its execution."""
    runner = ROOT / "scripts/qualify-soak.py"
    report = {"system": platform.system(), "architecture": platform.machine(),
              "commit": commit, "source_sha256": source_hash(runner)}
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp).resolve()
        binary, report["build"] = build_example(ROOT, work, "soak")
        data = work / "data"
        data.mkdir()
        env = dict(os.environ, TMPDIR=str(data), TEMP=str(data), TMP=str(data))
        command = [binary, str(seconds), str(pause_ms)]
        if continuous:
            command.append("--continuous")
        report["started_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
        start = time.monotonic()
        output = subprocess.check_output(
            command, env=env, cwd=work, stderr=log, timeout=seconds + 180,
        )
        elapsed = time.monotonic() - start
        report["finished_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
        result = json.loads(output)
        validate_soak(result, report["build"]["version"], seconds, pause_ms, elapsed,
                      continuous=continuous)
        report["continuous"] = continuous
        require(sha256(binary) == report["build"]["executable_sha256"], "binary changed")
        require(not any(data.iterdir()), "temporary data left after run")
        report["workload"] = result
        report["elapsed_seconds"] = elapsed
    require(report["source_sha256"] == source_hash(runner), "source changed during qualification")
    return report


def validate_soak(result, version, seconds, pause_ms, elapsed, *, continuous=False):
    require(result["version"] == version, "version mismatch")
    require(result["continuous"] is continuous, "wrong continuity mode")
    require(type(elapsed) in (int, float) and math.isfinite(elapsed) and elapsed >= seconds,
            "invalid elapsed time")
    require(type(result["requested_seconds"]) is int and type(result["pause_ms"]) is int,
            "invalid workload parameters")
    require(result["requested_seconds"] == seconds and result["pause_ms"] == pause_ms,
            "workload parameters do not match")
    rows = result["profiles"]
    require(isinstance(rows, list) and len(rows) == len(PROFILES)
            and {r["profile"] for r in rows} == PROFILES,
            "missing or repeated workload")
    for row in rows:
        require(type(row["seconds"]) in (int, float) and seconds <= row["seconds"] <= elapsed,
                f"unexpected elapsed time in {row}")
        require(row["integrity"] == "ok" and type(row["writers"]) is int and row["writers"] == 4, row)
        for counter in ("reads", "validated_live_restores", "rollbacks", "immediate_rejections"):
            require(type(row[counter]) is int and row[counter] > 0, row)
        for counter in ("deferred_rejections", "begin_retries", "busy_backups"):
            require(type(row[counter]) is int and row[counter] >= 0, row)
        fk = row["profile"] in ("sqlite", "mvcc-foreign-keys")
        require((row["deferred_rejections"] > 0) == fk, row)
        counts = row["reopened"]
        require(isinstance(counts, list) and len(counts) == row["writers"]
                and all(type(n) is int and n > 0 for n in counts), row)
        require(type(row["commits"]) is int and sum(counts) == row["commits"],
                f"durable total mismatch in {row}")
        if continuous:
            validate_progress(row, seconds)


def validate_progress(row, seconds):
    """Check every worker, including the gaps before first and after last progress."""
    wall = row["wall_seconds"]
    drift = row["max_clock_drift_seconds"]
    require(type(wall) in (int, float) and math.isfinite(wall) and wall >= seconds, row)
    require(type(drift) in (int, float) and 0 <= drift < 5, row)
    require(abs(wall - row["seconds"]) <= drift + 0.000001, "clock drift understated")
    gaps = row["max_commit_gaps_seconds"]
    require(isinstance(gaps, list) and len(gaps) == row["writers"], "missing writer progress")
    checks = list(zip(gaps, row["reopened"]))
    checks.append((row["max_read_gap_seconds"], row["reads"]))
    checks.append((row["max_restore_gap_seconds"], row["validated_live_restores"]))
    for gap, count in checks:
        require(type(gap) in (int, float) and 0 < gap < 30 and gap <= row["seconds"],
                f"interrupted {row['profile']} workload")
        require((count + 1) * gap + 0.000001 >= row["seconds"], "insufficient progress")
    require(row["validated_live_restores"] <= row["reads"], "impossible restore count")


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
