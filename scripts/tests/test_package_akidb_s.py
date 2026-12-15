"""Exercise the diagnostic ZIP release checks without running a database."""

import hashlib
import importlib.util
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "package_akidb_s", Path(__file__).resolve().parents[1] / "package-akidb-s.py"
)
package = importlib.util.module_from_spec(spec)
spec.loader.exec_module(package)


class DiagnosticKit(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.kit = Path(temp.name) / "kit.zip"
        self.digest = hashlib.sha256(b"program").hexdigest()
        self.files = {"qualification.json": b"{}", "SHA256SUMS": b"manifest"}

    def write_zip(self, name="qualification", data=b"program", mode=0o755, files=None):
        with zipfile.ZipFile(self.kit, "w") as archive:
            item = zipfile.ZipInfo(name)
            item.external_attr = mode << 16
            archive.writestr(item, data)
            for key, value in (self.files if files is None else files).items():
                archive.writestr(key, value)

    def test_probes_use_extracted_executable_then_remove_it(self):
        for target in package.TARGETS:
            with self.subTest(target=target):
                windows = target == "windows-x64"
                name = "qualification.exe" if windows else "qualification"
                self.write_zip(name, mode=0o644 if windows else 0o755)

                def probe(path, platform):
                    self.assertEqual(platform, target)
                    self.assertEqual(path.name, name)
                    self.assertEqual(path.read_bytes(), b"program")
                    if not windows and os.name == "posix":
                        self.assertTrue(path.stat().st_mode & 0o100)

                with (
                    patch.object(package, "check_binary", side_effect=probe) as check,
                    patch("builtins.print"),
                ):
                    package.verify_kit(self.kit, target, self.digest, self.files)
                check.assert_called_once()
                self.assertFalse(check.call_args.args[0].parent.exists())

    def test_rejects_packaging_errors_before_execution(self):
        for change in (
            {"name": "wrong-name"},
            {"data": b"different program"},
            {"mode": 0o644},
            {"files": {"qualification.json": b"{}"}},
            {"files": {**self.files, "SHA256SUMS": b"changed"}},
            {"files": {**self.files, "qualification.json": b"changed"}},
            {"files": {**self.files, "extra": b"extra"}},
        ):
            with self.subTest(change=change), patch.object(package, "check_binary") as check:
                self.write_zip(**change)
                with self.assertRaises(RuntimeError):
                    package.verify_kit(self.kit, "linux-amd64", self.digest, self.files)
                check.assert_not_called()

    def test_extracted_probe_failure_blocks_release_and_cleans_up(self):
        self.write_zip()
        with patch.object(package, "check_binary", side_effect=RuntimeError("failed")) as check:
            with self.assertRaisesRegex(RuntimeError, "failed"):
                package.verify_kit(self.kit, "macos-arm64", self.digest, self.files)
        self.assertFalse(check.call_args.args[0].parent.exists())
