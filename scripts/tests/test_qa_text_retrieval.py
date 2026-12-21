"""Exercise the semantic retrieval gate without requiring a model."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


class TextRetrievalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1]), *sys.path]):
            import qa_text_retrieval

        cls.qa = qa_text_retrieval

    def args(self, *flags):
        with patch.object(sys, "argv", ["qa_text_retrieval.py", *flags]):
            return self.qa.parse_args()

    def test_disposable_standalone_uses_the_served_collection(self):
        self.assertEqual(self.args().collection, "default")

    def test_external_stack_preserves_the_operators_collection(self):
        self.assertTrue(self.args("--external-stack").collection.startswith("text-qa-"))
        args = self.args("--external-stack", "--collection", "qa-fixture")
        self.assertEqual(args.collection, "qa-fixture")

    def test_config_failure_reaps_the_sidecar_and_does_not_start_a_server(self):
        qa = self.qa
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "model-manifest.json").write_text("{}")
            args = self.args("--model-dir", folder)
            with (
                patch.object(qa.tempfile, "mkdtemp", return_value=folder),
                patch.object(qa.subprocess, "run"),
                patch.object(qa.subprocess, "Popen") as popen,
                patch.object(qa, "wait_for_http"),
                patch.object(qa, "write_config", side_effect=OSError("cannot write config")),
                self.assertRaisesRegex(OSError, "cannot write config"),
            ):
                qa.start_stack(args)
            popen.assert_called_once()
            self.assertEqual(popen.call_args.kwargs["cwd"], root)
            popen.return_value.send_signal.assert_called_once()
            popen.return_value.wait.assert_called_once()

    def test_partial_batch_does_not_enter_scoring(self):
        qa = self.qa
        args = self.args("--external-stack")
        vectors = [[0.5]] * len(qa.CORPUS)
        for wrong in ({"insertedCount": len(vectors) - 1}, {"failedIds": ["doc-backup-restore"]}):
            response = {"success": True, "insertedCount": len(vectors), **wrong}
            with (
                self.subTest(response=response),
                patch.object(qa, "embed_texts", return_value=vectors),
                patch.object(qa, "grpcurl", return_value=response),
                self.assertRaisesRegex(RuntimeError, "InsertBatch"),
            ):
                qa.insert_corpus(qa.start_stack(args), args)

    def test_repeated_hits_cannot_raise_recall_above_one(self):
        with self.assertRaisesRegex(RuntimeError, "duplicate"):
            self.qa.score_query(["one", "one"], {"one": 3}, 2)

    def test_incomplete_search_cannot_pass_even_with_perfect_hits(self):
        qa = self.qa
        args = self.args("--external-stack")
        query = qa.QUERIES[0]
        good = {"coverage": 1.0, "results": [{"id": key} for key in query["relevant"]]}
        with (
            patch.object(qa, "insert_corpus", return_value=0.01),
            patch.object(qa, "QUERIES", [query]),
            patch.object(qa, "grpcurl", return_value=good) as rpc,
        ):
            stack = qa.start_stack(args)
            self.assertTrue(qa.evaluate(stack, args)["passed"])
            for wrong in (
                {"partial": True},
                {"missingShards": ["one"]},
                {"coverage": 0.5},
                {"candidateLimited": True},
                {"degradedMode": True},
            ):
                rpc.return_value = {**good, **wrong}
                with self.subTest(wrong=wrong), self.assertRaisesRegex(RuntimeError, "TextSearch"):
                    qa.evaluate(stack, args)
