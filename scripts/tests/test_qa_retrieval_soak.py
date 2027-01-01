"""Exercise live retrieval and reject incorrect results."""

import os
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

BINARY = os.environ.get("AKIDB_RETRIEVAL_TEST_BINARY")


@unittest.skipUnless(BINARY, "set AKIDB_RETRIEVAL_TEST_BINARY and install scripts/requirements-qa-grpc.txt")
class RetrievalSoakTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # The other QA unit tests also run on hosts without the native CLI or gRPC.
        with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1]), *sys.path]):
            import qa_retrieval_soak as qa

        cls.qa = qa
        work = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        log = cls.enterClassContext(tempfile.TemporaryFile())
        binary = Path(BINARY).resolve(strict=True)
        cls.client, _ = cls.enterClassContext(qa.server(binary, work, log))
        qa.mutate(cls.client, 1)
        qa.mutate(cls.client, 2)
        for mode in ("bm25", "graph"):
            qa.read_wave(cls.client, 2, mode)

    def test_stale_revision_and_foreign_get_are_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "stale vector"):
            self.qa.read_wave(self.client, 1, "bm25")
        # Return the real north record even when the driver asks from the south.
        item = self.qa.fixture("north", 2)
        request = self.qa.pb.GetRequest(collection=item.collection, id=item.id)
        reply = self.client.Get(request, **self.qa.scope("north"))
        with (
            patch.object(self.client, "Get", return_value=reply),
            self.assertRaisesRegex(RuntimeError, "foreign vector"),
        ):
            self.qa.read_wave(self.client, 2, "bm25")

    def assert_rejected(self, method, damage, reason):
        invoke = getattr(self.client, method)

        def altered(*args, **kwargs):
            reply = invoke(*args, **kwargs)
            damage(reply)
            return reply

        with (
            patch.object(self.client, method, side_effect=altered),
            self.assertRaisesRegex(RuntimeError, reason),
        ):
            self.qa.read_wave(self.client, 2, "graph")

    def test_partial_or_stale_vector_search_is_rejected(self):
        self.assert_rejected("Search", lambda r: setattr(r, "partial", True), "incomplete")
        previous = self.qa.fixture("north", 1)
        self.assert_rejected(
            "Search",
            lambda r: setattr(r.results[0], "metadata", previous.metadata),
            "stale search metadata",
        )

    def test_graph_expansion_budget_and_citations_are_required(self):
        self.assert_rejected(
            "TextSearch",
            lambda r: r.diagnostics.ClearField("graph_expansions"),
            "wrong graph expansion",
        )
        self.assert_rejected(
            "TextSearch",
            lambda r: setattr(r.context_pack_v1, "truncated", True),
            "invalid context pack",
        )
        self.assert_rejected(
            "TextSearch",
            lambda r: setattr(r.context_pack_v1, "used_tokens", self.qa.BUDGET + 1),
            "invalid context pack",
        )
        self.assert_rejected(
            "TextSearch",
            lambda r: setattr(r.context_pack_v1.items[1].citation, "content_hash", "0" * 64),
            "citation mismatch in content_hash",
        )


@unittest.skipUnless(BINARY and sys.platform == "darwin", "requires the native Mac CLI and gRPC")
class MacRetrievalSmokeTests(unittest.TestCase):
    def test_live_workload_reopens_without_producing_release_evidence(self):
        # The public Mac runner can exercise recovery even on M1. Only the
        # separate qualification workflow checks M2+ and collects receipts.
        with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1]), *sys.path]):
            import qa_retrieval_soak as qa
            import release_soak as release

        seconds = 15
        with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as log:
            report = qa.run(Path(BINARY).resolve(strict=True), seconds, log)
        start = datetime.fromisoformat(report["started_utc"])
        end = datetime.fromisoformat(report["finished_utc"])
        wall = (end - start).total_seconds()
        self.assertGreaterEqual(min(wall, report["elapsed_seconds"]), seconds)
        release.check_retrieval(report, seconds, wall)
