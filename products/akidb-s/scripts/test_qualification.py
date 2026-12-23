"""Exercise the receipt checks without waiting for a long workload."""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import qualification


class SoakReceipt(unittest.TestCase):
    @staticmethod
    def workload():
        return {
            "version": "1.0.0", "requested_seconds": 120, "pause_ms": 20, "continuous": False,
            "profiles": [
                {"profile": profile, "seconds": 120.1, "writers": 4, "integrity": "ok",
                 "commits": 10, "reopened": [1, 2, 3, 4], "reads": 60, "rollbacks": 4,
                 "validated_live_restores": 4, "immediate_rejections": 4,
                 "deferred_rejections": 4 if profile in ("sqlite", "mvcc-foreign-keys") else 0,
                 "begin_retries": 0, "busy_backups": 0}
                for profile in ("sqlite", "mvcc-concurrent", "mvcc-immediate", "mvcc-foreign-keys")
            ],
        }

    @staticmethod
    def validate(result):
        qualification.validate_soak(result, "1.0.0", 120, 20, 121)

    def test_complete_workload(self):
        self.validate(self.workload())

    def test_wrong_parameters(self):
        for field, value in [("version", "0.3.0"), ("requested_seconds", 10), ("pause_ms", 0)]:
            with self.subTest(field=field), self.assertRaises(RuntimeError):
                result = self.workload()
                result[field] = value
                self.validate(result)

    def test_missing_profile(self):
        result = self.workload()
        result["profiles"][2] = result["profiles"][1]
        with self.assertRaises(RuntimeError):
            self.validate(result)

    def test_failed_invariants(self):
        for field, value in [
            ("seconds", 119), ("seconds", 122), ("seconds", float("nan")),
            ("writers", 3), ("integrity", "failed"), ("validated_live_restores", 0),
            ("reopened", [1, 2, 3, 3]), ("reopened", [0, 3, 3, 4]), ("reopened", [10]),
            ("deferred_rejections", 0), ("immediate_rejections", 0), ("rollbacks", 0),
            ("reads", 0), ("begin_retries", -1), ("busy_backups", -1),
        ]:
            with self.subTest(field=field, value=value), self.assertRaises(RuntimeError):
                result = self.workload()
                result["profiles"][0][field] = value
                self.validate(result)

    def test_continuity_covers_each_writer_reader_and_successful_restore(self):
        result = self.workload()
        result["continuous"] = True
        for row in result["profiles"]:
            row.update(wall_seconds=120.1, max_clock_drift_seconds=0.01,
                       max_read_gap_seconds=2.1, max_restore_gap_seconds=25,
                       max_commit_gaps_seconds=[5] * 4, reopened=[25] * 4, commits=100)

        def check():
            qualification.validate_soak(result, "1.0.0", 120, 20, 121, continuous=True)

        check()
        for key, value in [
            ("max_commit_gaps_seconds", [5, 5, 5, 30]),
            ("max_commit_gaps_seconds", [5, 5, 5]),
            ("max_commit_gaps_seconds", [1, 5, 5, 5]),
            ("max_read_gap_seconds", 30), ("max_restore_gap_seconds", 30),
            ("max_restore_gap_seconds", 0), ("validated_live_restores", 61),
            ("max_clock_drift_seconds", 5), ("wall_seconds", 119.99),
            ("wall_seconds", 121), ("reads", True),
        ]:
            with self.subTest(field=key, value=value), self.assertRaises(RuntimeError):
                row = result["profiles"][2]
                original = row[key]
                row[key] = value
                try:
                    check()
                finally:
                    row[key] = original


class TursoSources(unittest.TestCase):
    LOCK = """version = 4

[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
dependencies = [
 "turso_core",
 "serde_derive",
]

[[package]]
name = "turso"
version = "0.8.4"
source = "git+https://example.org/engine?rev=abc#abc"

[[package]]
name = "turso_core"
version = "0.8.4"
source = "git+https://example.org/engine?rev=abc#abc"

[[package]]
name = "tursoish"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "turso_parser"
version = "0.8.4"
source = "registry+https://github.com/rust-lang/crates.io-index"
"""

    def parse(self, text):
        with tempfile.TemporaryDirectory() as directory:
            lock = Path(directory, "Cargo.lock")
            lock.write_text(text, encoding="utf-8")
            return qualification.turso_sources(lock)

    def test_lists_each_turso_source_once(self):
        self.assertEqual(self.parse(self.LOCK), [
            "git+https://example.org/engine?rev=abc#abc",
            "registry+https://github.com/rust-lang/crates.io-index",
        ])

    def test_ignores_dependency_lists_and_similar_names(self):
        text = self.LOCK.replace('name = "turso_parser"', 'name = "other"')
        self.assertEqual(self.parse(text), ["git+https://example.org/engine?rev=abc#abc"])

    def test_vendored_sources_and_resolution(self):
        root = qualification.ROOT
        vendor = qualification.vendor_root(root)
        packages = [
            {"name": name, "version": "0.8.4", "source": None,
             "manifest_path": str(vendor / folder / "Cargo.toml")}
            for name, folder in qualification.TURSO_CRATES.items()
        ]
        self.assertEqual(len(qualification.check_turso_packages(root, packages)), 9)
        self.assertEqual(qualification.turso_sources(root / "Cargo.lock"),
                         [qualification.vendor_source(root)])
        for change in ({"source": "git+https://example.org/engine"},
                       {"manifest_path": str(root / "Cargo.toml")}, {"version": "0.8.5"}):
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                qualification.check_turso_packages(root, [{**packages[0], **change}, *packages[1:]])
        for bad in (packages[:-1], packages + packages[:1]):
            with self.assertRaises(RuntimeError):
                qualification.check_turso_packages(root, bad)

    def test_vendor_digest_tracks_source_but_ignores_build_output(self):
        with tempfile.TemporaryDirectory() as temp:
            product = Path(temp)
            for folder in qualification.TURSO_CRATES.values():
                crate = product / "vendor/turso" / folder
                crate.mkdir(parents=True)
                (crate / "Cargo.toml").touch()
            digest = qualification.vendor_source(product)
            (crate / "target").mkdir()
            (crate / "target/output").touch()
            self.assertEqual(digest, qualification.vendor_source(product))
            (crate / "lib.rs").touch()
            self.assertNotEqual(digest, qualification.vendor_source(product))

    def test_rejects_mixed_or_unknown_local_packages(self):
        text = self.LOCK + '\n[[package]]\nname = "turso_local"\nversion = "0.8.4"\n'
        with self.assertRaises(RuntimeError):
            self.parse(text)


if __name__ == "__main__":
    unittest.main()
