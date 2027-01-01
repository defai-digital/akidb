"""Check the release gate using in-memory fixtures and temporary directories."""

import json
import subprocess
import sys
import tempfile
import unittest
from argparse import Namespace
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import release_soak as soak

OS = {"macos-arm64": "27.2", "linux-amd64": "ubuntu 24.04", "windows-x64": "10.0.26100"}


def example(product, target, hours=soak.RELEASE_HOURS):
    seconds = hours * 3600
    start = datetime.fromisoformat("2026-01-01T00:00:00+00:00")
    version = soak.versions()[product]
    system, machine, rust_os, rust_arch = soak.HOSTS[target]
    lock = (soak.SQL if product == "akidb-s" else soak.ROOT) / "Cargo.lock"
    result = {
        "schema": product + ".soak.v1", "mode": soak.run_mode(hours), "verified": True,
        "completed_4h": hours == soak.RELEASE_HOURS, "completed_24h": hours == soak.EXTENDED_HOURS,
        "requested_seconds": seconds, "elapsed_seconds": seconds + 0.25,
        "system": system, "architecture": machine, "os_version": OS[target], "commit": "a" * 40,
        "started_utc": start.isoformat(),
        "finished_utc": (start + timedelta(seconds=seconds + 0.25)).isoformat(),
        "build": {"version": version, "lock_sha256": soak.sha256(lock),
                  "executable_sha256": "b" * 64},
    }
    if product == "akidb-r":
        if target == "macos-arm64":
            result["cpu"] = "Apple M2 Pro"
        waves, probes = seconds * 10 // 3, seconds // 60
        result.update(
            waves=waves, probes=probes, upserts=2 * probes, deletes=probes,
            isolation_checks=2 * waves, vector_searches=2 * waves, bm25_packs=waves,
            graph_packs=waves, peak_rss_kib=64000, peak_data_bytes=40960, reopened=True,
            max_clock_drift_seconds=0.01, max_wave_gap_seconds=0.5,
            wave_ms={"p50": 3, "p95": 10, "p99": 15, "max": 20},
        )
    else:
        result["continuous"] = True
        result["build"]["turso_sources"] = soak.turso_sources(lock)
        result["source_sha256"] = soak.source_hash(soak.SQL / "scripts/qualify-soak.py")
        result["workload"] = {
            "platform": rust_os, "architecture": rust_arch, "version": version,
            "requested_seconds": seconds, "pause_ms": 20, "continuous": True,
            "profiles": [
                {"profile": name, "seconds": seconds + 0.1, "wall_seconds": seconds + 0.1,
                 "writers": 4, "commits": 400000, "reopened": [100000] * 4,
                 "reads": 100000, "validated_live_restores": 40000, "integrity": "ok",
                 "rollbacks": 20000, "immediate_rejections": 20000, "begin_retries": 0,
                 "deferred_rejections": 20000 if name in ("sqlite", "mvcc-foreign-keys") else 0,
                 "busy_backups": 0, "max_clock_drift_seconds": 0.01,
                 "max_commit_gaps_seconds": [1] * 4, "max_read_gap_seconds": 1,
                 "max_restore_gap_seconds": 3}
                for name in ("sqlite", "mvcc-concurrent", "mvcc-immediate", "mvcc-foreign-keys")
            ],
        }
    return result


class ReleaseSoak(unittest.TestCase):
    def test_needs_all_eight_reports_and_full_analytics_verifier(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with self.assertRaisesRegex(RuntimeError, "missing 4-hour evidence") as error:
                soak.verify(root)
            self.assertEqual(str(error.exception).count(".json"), 8)
            analytics = []
            for product, version in soak.versions().items():
                folder = root / product / version
                folder.mkdir(parents=True)
                for target in soak.TARGETS[product]:
                    path = folder / (target + ".json")
                    if product == "akidb-a":
                        path.write_bytes(target.encode())
                        analytics.append({"platform": target, "sha256": soak.sha256(path)})
                    else:
                        path.write_text(json.dumps(example(product, target)), encoding="utf-8")
            # The Node suite independently exercises the native DuckDB verifier.
            result = {"platform_durations_verified": True, "duration_hours": soak.RELEASE_HOURS, "reports": analytics}
            with patch.object(soak, "git", return_value=""), patch.object(
                subprocess, "check_output", return_value=json.dumps(result)
            ) as node:
                summary = soak.verify(root)
                self.assertEqual(len(summary["report_sha256"]), 8)
                self.assertEqual(summary["duration_seconds"], soak.RELEASE_SECONDS)
                command = node.call_args.args[0]
                self.assertEqual(command[1].name, "qualify-soak.mjs")
                self.assertEqual(command[2:4], ["--hours", str(soak.RELEASE_HOURS)])
                self.assertEqual([p.stem for p in command[4:]], list(soak.TARGETS["akidb-a"]))
                analytics.reverse()
                node.return_value = json.dumps(result)
                with self.assertRaisesRegex(RuntimeError, "misnamed"):
                    soak.verify(root)
                result["platform_durations_verified"] = False
                node.return_value = json.dumps(result)
                with self.assertRaisesRegex(RuntimeError, "analytics qualification failed"):
                    soak.verify(root)
                (root / "akidb-r" / soak.versions()["akidb-r"] / "linux-amd64.json").unlink()
                with self.assertRaisesRegex(RuntimeError, "linux-amd64.json"):
                    soak.verify(root)

    def test_retrieval_rejects_partial_inconsistent_or_interrupted_runs(self):
        report = example("akidb-r", "macos-arm64")
        version = report["build"]["version"]
        for field, value in [
            ("mode", "trial"), ("verified", False), ("completed_4h", 1), ("completed_24h", True),
            ("requested_seconds", 3600), ("elapsed_seconds", soak.RELEASE_SECONDS - 0.01),
            ("finished_utc", "2026-01-01T03:59:59+00:00"), ("max_wave_gap_seconds", 30),
            ("max_clock_drift_seconds", 5), ("max_wave_gap_seconds", 0.1),
            ("reopened", 1), ("waves", True), ("probes", 239), ("graph_packs", 0),
            ("isolation_checks", 1), ("bm25_packs", 1), ("deletes", 241),
            ("wave_ms", {"p50": 2, "p95": 10, "p99": 4, "max": 13}),
            ("system", "Linux"), ("os_version", "26.9"), ("cpu", "Apple M1"), ("commit", "short"),
            ("build", {**report["build"], "lock_sha256": "a" * 64}),
        ]:
            with (
                self.subTest(field=field),
                patch.object(soak, "git", return_value=""),
                self.assertRaises(RuntimeError),
            ):
                soak.check_native(
                    {**report, field: value}, "akidb-r", "macos-arm64", version, soak.RELEASE_SECONDS
                )

    def test_sql_rejects_mismatched_workload_or_build(self):
        report = example("akidb-s", "linux-amd64")
        version = report["build"]["version"]
        for field, value in [
            ("continuous", False), ("source_sha256", "a" * 64),
            ("build", {**report["build"], "turso_sources": []}),
            ("build", {**report["build"], "version": "0.0.0"}),
            ("workload", {**report["workload"], "architecture": "aarch64"}),
            ("workload", {**report["workload"], "requested_seconds": 30}),
            ("workload", {**report["workload"], "pause_ms": 40}),
            ("workload", {**report["workload"], "profiles": []}),
        ]:
            with (
                self.subTest(field=field),
                patch.object(soak, "git", return_value=""),
                self.assertRaises(RuntimeError),
            ):
                soak.check_native(
                    {**report, field: value}, "akidb-s", "linux-amd64", version, soak.RELEASE_SECONDS
                )

    def test_extended_reports_use_their_own_duration(self):
        report = example("akidb-r", "macos-arm64", soak.EXTENDED_HOURS)
        version = report["build"]["version"]
        with patch.object(soak, "git", return_value=""):
            soak.check_native(report, "akidb-r", "macos-arm64", version, soak.EXTENDED_SECONDS)
            with self.assertRaisesRegex(RuntimeError, "incomplete duration"):
                soak.check_native(report, "akidb-r", "macos-arm64", version, soak.RELEASE_SECONDS)

    def test_only_unchanged_inputs_from_an_ancestor_can_be_promoted(self):
        commit = "a" * 40
        with patch.object(soak, "git", return_value="") as git:
            soak.check_source("akidb-r", commit)
            self.assertEqual(git.call_args_list[0].args, ("merge-base", "--is-ancestor", commit, "HEAD"))
            self.assertIn("crates", git.call_args_list[1].args)
            self.assertIn("scripts/qa_retrieval_soak.py", git.call_args_list[1].args)
            self.assertIn("scripts/release_soak.py", git.call_args_list[2].args)
        for responses in [("", "changed"), ("", "", "local changes")]:
            with patch.object(soak, "git", side_effect=responses), self.assertRaises(RuntimeError):
                soak.check_source("akidb-s", commit)

    def test_native_platforms(self):
        with patch("platform.system", return_value="Windows"), patch(
            "platform.machine", return_value="AMD64"
        ):
            self.assertEqual(soak.host_target("akidb-a"), "win32-x64")
            self.assertEqual(soak.host_target("akidb-s"), "windows-x64")
            with self.assertRaises(RuntimeError):
                soak.host_target("akidb-r")
        for product in ("akidb-s", "akidb-r"):
            for version in ("27.0", "27.3.1", "28.0"):
                soak.check_platform(product, "macos-arm64", version, "Apple M2 Ultra")
            for version in ("26.9", "26.0.1", "invalid"):
                with self.assertRaises(RuntimeError):
                    soak.check_platform(product, "macos-arm64", version, "Apple M5 Max")
        soak.check_platform("akidb-s", "macos-arm64", "27.1", "Apple M1")
        with self.assertRaises(RuntimeError):
            soak.check_platform("akidb-r", "macos-arm64", "27.1", "Apple M1")
        soak.check_platform("akidb-r", "linux-amd64", "ubuntu 26.04")
        for product, version in [("akidb-s", "ubuntu 26.04"), ("akidb-r", "ubuntu 22.04"),
                                 ("akidb-r", "debian 13")]:
            with self.assertRaises(RuntimeError):
                soak.check_platform(product, "linux-amd64", version)

    def test_macos_26_is_rejected_before_native_smoke_or_build(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(soak, "host_target", return_value="macos-arm64"),
            patch.object(soak, "os_version", return_value="26.9"),
            patch.object(soak, "git", return_value="a" * 40),
            patch.object(subprocess, "check_output", return_value="Apple M5 Max"),
        ):
            for product in ("akidb-r", "akidb-s"):
                args = Namespace(product=product, hours=None, seconds=15, output=Path(directory))
                with self.assertRaisesRegex(RuntimeError, "macOS version 26.9"):
                    soak.run(args)
                self.assertFalse((args.output / product).exists())

    def test_cli_refuses_fake_day_and_untrusted_binary(self):
        with tempfile.TemporaryDirectory() as directory:
            for args in (["--hours", "25"], ["--seconds", "86400"], ["--seconds", "0"],
                         ["--hours", "24", "--binary", "other"], ["--hours", "1", "--seconds", "2"]):
                result = subprocess.run(
                    [sys.executable, "-B", soak.__file__, "run", "akidb-r", "--output", directory, *args],
                    check=False, capture_output=True, timeout=10,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertFalse(list(Path(directory).iterdir()))

    def test_windows_analytics_timeout_stops_the_launcher_and_workload(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(sys, "platform", "win32"),
            patch.object(subprocess, "Popen") as popen,
            patch.object(subprocess, "run") as run,
        ):
            process = popen.return_value.__enter__.return_value
            process.pid = 12345
            process.wait.side_effect = subprocess.TimeoutExpired("node", 195)
            process.poll.side_effect = [None, 1]
            with self.assertRaises(subprocess.TimeoutExpired):
                soak.run_analytics(Path(directory), "win32-x64", 15, None)
            run.assert_called_once_with(
                ["taskkill", "/PID", "12345", "/T", "/F"], check=True, timeout=15
            )
            process.terminate.assert_not_called()
            process.kill.assert_not_called()

    def test_windows_analytics_keeps_timeout_when_launcher_exits_during_cleanup(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(sys, "platform", "win32"),
            patch.object(subprocess, "Popen") as popen,
            patch.object(subprocess, "run") as run,
        ):
            process = popen.return_value.__enter__.return_value
            process.pid = 12345
            timeout = subprocess.TimeoutExpired("node", 195)
            process.wait.side_effect = timeout
            process.poll.side_effect = [None, 1]
            run.side_effect = subprocess.CalledProcessError(128, "taskkill")
            with self.assertRaises(subprocess.TimeoutExpired) as error:
                soak.run_analytics(Path(directory), "win32-x64", 15, None)
            self.assertIs(error.exception, timeout)
            process.kill.assert_not_called()

    def test_changed_checkout_after_measurement_keeps_only_private_results(self):
        def measure(attempt, target, seconds, hours):
            self.assertEqual((target, seconds, hours), ("linux-x64", soak.RELEASE_SECONDS, soak.RELEASE_HOURS))
            attempt.mkdir()
            raw = attempt / "soak.json"
            raw.write_bytes(b"{}")
            return raw.read_bytes()

        commit = "a" * 40
        with (
            tempfile.TemporaryDirectory() as directory,
            patch.object(soak, "host_target", return_value="linux-x64"),
            patch.object(soak, "git", return_value=commit),
            patch.object(
                soak, "check_source", side_effect=[None, RuntimeError("inputs changed")]
            ) as check,
            patch.object(soak, "run_analytics", side_effect=measure),
            patch("sys.stderr"),
        ):
            args = Namespace(product="akidb-a", output=Path(directory), hours=soak.RELEASE_HOURS, seconds=None)
            with self.assertRaisesRegex(RuntimeError, "inputs changed"):
                soak.run(args)
            calls = [call.args for call in check.call_args_list]
            self.assertEqual(calls, [("akidb-a", commit)] * 2)
            folder = args.output / "akidb-a" / soak.versions()["akidb-a"]
            self.assertTrue((folder / "linux-x64.run" / "soak.json").is_file())
            self.assertFalse((folder / "linux-x64.json").exists())

    def test_failed_attempt_cannot_be_resumed_or_overwritten(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(
            soak, "host_target", return_value="linux-amd64"
        ), patch.object(soak, "git", return_value="a" * 40), patch.object(
            soak, "run_soak", side_effect=RuntimeError("interrupted")
        ) as runner, patch("sys.stderr"):
            args = Namespace(product="akidb-s", output=Path(directory), hours=23, seconds=None)
            with self.assertRaisesRegex(RuntimeError, "interrupted"):
                soak.run(args)
            self.assertEqual(runner.call_args.args[:3], (82800, 20, True))
            self.assertFalse(list(args.output.rglob("*.json")))
            with self.assertRaisesRegex(RuntimeError, "fresh output"):
                soak.run(args)
            runner.assert_called_once()
