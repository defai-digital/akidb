"""Exercise the generation QA harness without starting the gRPC stack."""

import runpy
import sys
import tempfile
import threading
import time
import tomllib
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

SCRIPT = Path(__file__).resolve().parents[1] / "qa_generation_serving.py"
with (
    patch.object(sys, "path", [str(SCRIPT.parent), *sys.path]),
    patch.dict(sys.modules, grpc=Mock(protos_and_services=Mock(return_value=(Mock(), Mock())))),
):
    qa = runpy.run_path(str(SCRIPT))


class GenerationHarnessTests(unittest.TestCase):
    def test_prepared_files_are_credential_free(self):
        for mode in ("s3", "local_mirror"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as tmp:
                args = qa["parser"]().parse_args(
                    [
                        "prepare",
                        "--output",
                        tmp,
                        "--bundle-source",
                        mode,
                        "--seaweedfs-endpoint",
                        "127.0.0.1:8333",
                    ]
                )
                with patch.dict(
                    "os.environ",
                    SEAWEEDFS_ACCESS_KEY="fixture-access",
                    SEAWEEDFS_SECRET_KEY="fixture-secret",
                ):
                    args.handler(args)
                config = tomllib.loads((Path(tmp) / "akidb.toml").read_text())
                storage = config["storage"]["seaweedfs"]
                self.assertEqual(storage["access_key"], "")
                self.assertEqual(storage["secret_key"], "")
                self.assertEqual(config["generation_serving"]["bundle_source"], mode)

    def test_failed_cutover_joins_readers_before_returning(self):
        gate = Mock()
        caller = threading.current_thread()
        running = threading.Event()
        readers = set()
        deadline = time.monotonic() + 3

        def dense():
            if threading.current_thread() is not caller:
                readers.add(threading.current_thread())
                running.set()
                if time.monotonic() > deadline:
                    raise AssertionError("readers outlived the failed cutover")
                time.sleep(0.005)
            return ("generation-a", "chunk-a")

        def fail_activation(*_):
            self.assertTrue(running.wait(1))
            raise RuntimeError("activation failed")

        gate.dense = dense
        gate.activate = fail_activation
        with self.assertRaisesRegex(RuntimeError, "activation failed"):
            qa["GenerationQa"].check_cutover(gate)
        self.assertTrue(readers)
        self.assertFalse(any(thread.is_alive() for thread in readers))

    def test_background_read_failure_reaches_the_caller(self):
        gate = Mock()
        caller = threading.current_thread()

        def dense():
            if threading.current_thread() is not caller:
                raise RuntimeError("read failed")
            return ("generation-a", "chunk-a")

        gate.dense = dense
        with self.assertRaisesRegex(RuntimeError, "read failed"):
            qa["GenerationQa"].check_cutover(gate)
