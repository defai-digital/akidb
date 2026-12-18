"""Exercise the receipt checks without waiting for a long workload."""

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import qualification  # noqa: E402

spec = importlib.util.spec_from_file_location("soak", Path(__file__).with_name("qualify-soak.py"))
soak = importlib.util.module_from_spec(spec)
spec.loader.exec_module(soak)


class SoakReceipt(unittest.TestCase):
    @staticmethod
    def workload():
        return {
            "version": "1.0.0", "requested_seconds": 120, "pause_ms": 20,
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
        soak.validate(result, "1.0.0", 120, 20, 121)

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
source = "git+https://github.com/defai-digital/turso?rev=abc#abc"

[[package]]
name = "turso_core"
version = "0.8.4"
source = "git+https://github.com/defai-digital/turso?rev=abc#abc"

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
            "git+https://github.com/defai-digital/turso?rev=abc#abc",
            "registry+https://github.com/rust-lang/crates.io-index",
        ])

    def test_ignores_dependency_lists_and_similar_names(self):
        text = self.LOCK.replace('name = "turso_parser"', 'name = "other"')
        self.assertEqual(self.parse(text), ["git+https://github.com/defai-digital/turso?rev=abc#abc"])

    def test_rejects_a_turso_package_without_a_source(self):
        text = self.LOCK + '\n[[package]]\nname = "turso_local"\nversion = "0.8.4"\n'
        with self.assertRaises(RuntimeError):
            self.parse(text)


if __name__ == "__main__":
    unittest.main()
