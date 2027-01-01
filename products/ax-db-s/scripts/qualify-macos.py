#!/usr/bin/env python3
"""Run the native Apple Silicon release checks and write a local JSON receipt."""

import argparse
import datetime as dt
import json
import os
import platform
import plistlib
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from qualification import ROOT, require, sha256, source_hash, turso_sources, verify_engine

SQLITE = "/usr/bin/sqlite3"


def run(*args, timeout=120, env=None):
    result = subprocess.run(
        args, check=False, cwd=ROOT, text=True, capture_output=True, timeout=timeout, env=env
    )
    if result.returncode:
        sys.stderr.write(result.stdout + result.stderr)
        result.check_returncode()
    return result.stdout.strip()


def test_volume():
    with tempfile.TemporaryDirectory() as temp:
        device = run("df", "-P", temp).splitlines()[-1].split()[0]
        info = plistlib.loads(run("diskutil", "info", "-plist", device).encode())
        directory = Path(temp)
        (directory / "Test").touch()
        return {"filesystem": info["FilesystemType"], "case_sensitive": not (directory / "test").exists()}


def verify_binary(binary, system_sqlite):
    arch = run("xcrun", "lipo", "-archs", binary)
    require(arch == "arm64", f"unexpected architecture {arch}")
    version = run("xcrun", "vtool", "-show-build", binary)
    require(re.search(r"\bplatform MACOS\b", version), version)
    require(re.search(r"\bminos 27\.0\b", version), version)
    run("codesign", "--verify", "--strict", binary)
    links = [line.split()[0] for line in run("otool", "-L", binary).splitlines()[1:]]
    require(links and all(p.startswith(("/usr/lib/", "/System/Library/")) for p in links), links)
    require(any("libsqlite3" in p for p in links) == system_sqlite, links)
    return {"sha256": sha256(binary), "arch": arch, "minimum_macos": "27.0", "dependencies": links}


def qualify(binary, engine, features, cycles):
    def invoke(*args):
        with tempfile.TemporaryDirectory() as work:
            result = run(binary, engine, *args, env={**os.environ, "TMPDIR": work})
            require(not any(Path(work).iterdir()), f"{engine} {args} left temporary files")
            return json.loads(result)

    expected = {
        "platform": "macos",
        "architecture": "aarch64",
        "fullfsync": int("macos-fullfsync" in features),
        "bundled_sqlite": "bundled" in features,
        "mvcc": "mvcc" in features,
    }
    return verify_engine(engine, invoke, expected, cycles)


def profile(features, cycles):
    # Build the default and all-features combinations as consumers do.
    if features == ["bundled", "mvcc"]:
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
                "sqlite_process_reads_only_committed_rows",
                "sqlite_another_process_can_write_only_after_the_writer_releases",
                "existing_only_never_initializes_missing_or_empty_files",
                "sqlite_verified_restore_is_independent_and_never_clobbers",
                "sqlite_restore_is_fail_closed_and_preserves_journals",
                "snapshot_destinations_cannot_be_journals_of_the_existing_database",
                "sqlite_backup_rejects_orphans_without_publishing_or_changing_the_source",
                "sqlite_backup_is_a_single_main_database_even_with_attached_and_temp_tables"}
    if "mvcc" in features:
        required.update({"differential::mixed_batches_match_sqlite_after_every_commit_and_rollback",
                         "reopen_after_log_truncate_before_wal_truncate",
                         "recover_checkpoint_across_imported_page_sizes",
                         "reject_ambiguous_checkpoint_files_without_rewriting_them",
                         "concurrent_openers_only_receive_normal_checkpoint_handles",
                         "mvcc_process_waits_for_the_owner_to_close",
                         "mvcc_owner_exit_releases_lock_and_discards_pending_managed_writes",
                         "beta_module_uses_the_same_public_database_and_driver_types",
                         "migrations_reject_active_transactions_and_streaming_cursors",
                         "immediate_policy_reserves_before_decisions_and_rejects_overrides",
                         "failed_migration_releases_its_permit_and_leaves_other_databases_available",
                         "mvcc_verified_restore_reopens_with_checks_and_preserves_source",
                         "mvcc_restore_is_fail_closed_and_preserves_journals",
                         "mvcc_restore_rejects_a_native_snapshot_with_orphan_rows",
                         "existing_sessions_pick_up_the_first_foreign_key_at_transaction_start",
                         "transaction_control_cannot_escape_through_sql_or_driver_overrides",
                         "immediate_decisions_reserve_the_writer_before_reading",
                         "deferred_constraint_failures_release_the_writer_and_allow_session_reuse",
                         "auto_abort_cannot_turn_scoped_commands_into_independent_commits",
                         "temporary_tables_and_views_cannot_hide_main_foreign_keys",
                         "busy_statements_cannot_swallow_the_next_autocommit_write",
                         "wrong_result_methods_cannot_write_before_reporting_an_error",
                         "empty_returning_rolls_back_trigger_effects_on_standalone_query_row",
                         "returning_finishes_all_writes_before_exposing_the_first_row",
                         "parent_mutations_cannot_orphan_rowid_or_partially_indexed_children",
                         "parent_collation_and_affinity_govern_reference_checks",
                         "parent_unique_index_must_use_the_referenced_column_collation",
                         "outer_replace_cannot_override_an_ordinary_trigger_on_a_restricted_parent",
                         "foreign_keys::tests::unrelated_writes_scan_once_and_deferred_keys_scan_at_commit",
                         "foreign_keys::tests::failed_or_cancelled_write_forces_revalidation",
                         "unrelated_writes_cannot_hide_a_later_parent_change",
                         "a_cascade_still_checks_other_relationships_after_unrelated_writes",
                         "unrelated_writes_cannot_skip_a_deferred_violation_at_commit",
                         "unrelated_writes_respect_main_and_session_local_triggers",
                         "new_transactions_recheck_existing_rows_even_with_a_warm_schema",
                         "reference_checks_cover_batches_callbacks_prepared_statements_and_returning",
                         "schema_changes_cannot_hide_a_violation_in_the_same_script",
                         "trigger_writes_cannot_break_either_reference_to_the_same_parent",
                         "restrict_checks_parent_changes_before_a_key_can_be_reused",
                         "immediate_and_deferred_references_on_one_table_keep_their_timing",
                         "restrict_catches_implicit_replacements_in_parent_defaults_and_triggers",
                         "forward_references_and_reordered_primary_keys_allow_valid_deferred_writes",
                         "mvcc_backup_verifies_references_on_the_snapshot_before_publication",
                         "scoped_transactions_finish_before_prepared_statements_can_be_reused",
                         "indexed_wal_records_and_deleted_ids_survive_the_complete_exchange"})
    require(required.issubset(names), f"missing tests {required.difference(names)}")
    artifacts = run("cargo", "build", *options, "--example", "qualification",
                    "--message-format=json", timeout=1800)
    binary, = (Path(item["executable"]) for item in map(json.loads, artifacts.splitlines())
               if item.get("executable") and item["target"]["name"] == "qualification")
    result = {"tests": passed, "passed_tests": names, "flags": flags,
              "binary": verify_binary(binary, "bundled" not in features)}
    for engine in ("sqlite", "turso") if "mvcc" in features else ("sqlite",):
        print(f"  {engine} with {cycles} kills per recovery phase", flush=True)
        result[engine] = qualify(binary, engine, features, cycles)
    require(result["binary"]["sha256"] == sha256(binary), "binary changed during qualification")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cycles", type=int, default=5, help="minimum kills per engine and phase")
    parser.add_argument("--output", type=Path, help="new JSON file, defaults to the Cargo target directory")
    args = parser.parse_args()
    require(1 <= args.cycles <= 100, "cycles must be between 1 and 100")
    require(sys.platform == "darwin" and platform.machine() == "arm64", "requires native Apple Silicon")
    require(int(platform.mac_ver()[0].split(".")[0]) >= 27, "requires macOS 27 or later")
    target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")).resolve()
    os.environ.update(CARGO_TARGET_DIR=str(target), MACOSX_DEPLOYMENT_TARGET="27.0",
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
        "source_sha256": source_hash(__file__),
        "turso_sources": turso_sources(ROOT / "Cargo.lock"),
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
        ("default", ["bundled", "mvcc"]),
        ("system-turso", ["mvcc"]),
        ("system", []),
        ("bundled", ["bundled"]),
    ]:
        for fullfsync in (False, True):
            label = name + ("-fullfsync" if fullfsync else "")
            selected = features + (["macos-fullfsync"] if fullfsync else [])
            print(f"Checking {label}", flush=True)
            report["profiles"][label] = profile(selected, args.cycles)
    require(report["source_sha256"] == source_hash(__file__), "source changed during qualification")
    report["finished_utc"] = dt.datetime.now(dt.timezone.utc).isoformat()
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("x") as file:
        json.dump(report, file, indent=2)
        file.write("\n")
    print(f"PASS on macOS {report['macos']} arm64. Receipt at {output}")


if __name__ == "__main__":
    main()
