import importlib.util
import unittest
from pathlib import Path


SCRIPT = Path(__file__).parents[1] / "qa_filtered_search.py"
SPEC = importlib.util.spec_from_file_location("qa_filtered_search", SCRIPT)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FilteredOracleTests(unittest.TestCase):
    def test_topk_accepts_near_ties_but_rejects_missing_or_wrong_bucket_ids(self):
        query = [1.0, 0.0]
        candidates = {"first": query, "near": [1.0, 0.0002], "far": [0.0, 1.0]}
        self.assertTrue(MODULE.equivalent_topk(["first"], ["near"], query, candidates))
        for actual in ([], ["far"], ["outside"]):
            with self.subTest(actual=actual):
                self.assertFalse(MODULE.equivalent_topk(["first"], actual, query, candidates))
        self.assertFalse(
            MODULE.equivalent_topk(["first", "near"], ["first", "first"], query, candidates)
        )

    def test_repeated_hits_do_not_inflate_recall(self):
        self.assertEqual(MODULE.recall_at_k(["a", "b"], ["a", "a"]), 0.5)
