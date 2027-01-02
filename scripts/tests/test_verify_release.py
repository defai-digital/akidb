"""The v3.0.0 alignment preserves the original native measurements."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import verify_release as release


class VersionAlignment(unittest.TestCase):
    def test_only_exact_metadata_edits_are_accepted(self):
        with tempfile.TemporaryDirectory() as folder:
            before, after = Path(folder) / "original", Path(folder) / "release"
            for path, edits in release.EDITS.items():
                for root, index in [(before, 0), (after, 1)]:
                    file = root / path
                    file.parent.mkdir(parents=True, exist_ok=True)
                    file.write_bytes(b"\n".join(pair[index].encode() for pair in edits))
            release.check_edits(before, after, set(release.EDITS))
            for path in release.EDITS:
                with self.subTest(path=path), self.assertRaisesRegex(RuntimeError, "version-only"):
                    data = (after / path).read_bytes()
                    (after / path).write_bytes(data + b"\nextra dependency")
                    try:
                        release.check_edits(before, after, set(release.EDITS))
                    finally:
                        (after / path).write_bytes(data)

    def test_changed_runtime_driver_or_receipt_needs_new_evidence(self):
        for path in ["crates/a/src/lib.rs", "products/ax-db-a/index.mjs",
                     "scripts/release_soak.py", "docs/quality/evidence/akidb-r/3.0.0/macos-arm64.json"]:
            with self.subTest(path=path), self.assertRaisesRegex(RuntimeError, "new duration"):
                release.check_edits(Path(), Path(), {path})

    def test_reject_mixed_versions(self):
        with patch.object(release.soak, "versions", return_value={"akidb-r": "3.0.0", "akidb-s": "1.2.1"}):
            with self.assertRaisesRegex(RuntimeError, "share a version"):
                release.verify()

    def test_later_versions_require_direct_verification(self):
        with patch.object(release.soak, "versions", return_value={"akidb-r": "3.0.1"}), \
                patch.object(release.soak, "verify") as direct:
            release.verify()
            direct.assert_called_once_with(release.EVIDENCE)
