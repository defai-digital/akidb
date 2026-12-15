"""Exercise the receipt checks without waiting for a long workload."""

import importlib.util
import unittest
from pathlib import Path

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


if __name__ == "__main__":
    unittest.main()
