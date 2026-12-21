"""Cargo returns success even when a test filter matches nothing."""

import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch


class CargoGateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1]), *sys.path]):
            import qa_code_retrieval
            import qa_quality_knobs

        cls.code = qa_code_retrieval
        cls.knobs = qa_quality_knobs

    def run_gate(self, gate, outputs):
        commands = [subprocess.CompletedProcess([], 0, output, "") for output in outputs]
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder) / "result.json"
            with (
                patch.object(gate, "OUT", out),
                patch.object(gate.subprocess, "run", side_effect=commands),
                redirect_stderr(io.StringIO()),
                redirect_stdout(io.StringIO()),
            ):
                status = gate.main()
            self.assertEqual(json.loads(out.read_bytes())["passed"], status == 0)
            return status

    def test_every_quality_check_must_run_its_own_test(self):
        outputs = [f"test service::tests::{name} ... ok\n" for name in self.knobs.FILTERS]
        self.assertEqual(self.run_gate(self.knobs, outputs), 0)
        for line in ("running 0 tests\ntest result: ok. 0 passed;", outputs[-1]):
            with self.subTest(line=line):
                self.assertNotEqual(self.run_gate(self.knobs, [line, *outputs[1:]]), 0)

    def test_code_retrieval_requires_a_passing_code_test(self):
        self.assertEqual(self.run_gate(self.code, ["test code::tests::test_symbols ... ok"]), 0)
        for output in ("running 0 tests", "test code::tests::test_symbols ... ignored",
                       "test other::tests::test_symbols ... ok"):
            with self.subTest(output=output):
                self.assertNotEqual(self.run_gate(self.code, [output]), 0)
