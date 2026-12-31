# Licensed under the Apache License, Version 2.0.
"""Independent run histories and expected answers, using only the standard library."""

import itertools
import json
import random
import sys
from collections import Counter, defaultdict
from decimal import Decimal, ROUND_HALF_EVEN
from math import ceil

DIMENSIONS = ["agent_id", "model_id", "day"]
SPACES = ["cedar", "CEDAR", "O'Brien — 東京", "other"]
IDS = ["A", "a", None, "BE", "東京", "🐈", "Ａ", "A\nB", "ά", "а", "  ",
       "__proto__", "á", "e\u0301", "é", "", "🪼", "۱۷۳"]
DATES = ["2024-02-29", "2026-10-31", "2026-11-01", "2026-11-02",
         "2026-11-10", "2026-11-30", "2026-12-01", "2026-12-02"]
TIMES = ["00:00:00", "00:00:00.000001", "12:04:05.999999", "23:59:59.999999"]
OUTCOMES = ["failed", "failed", "succeeded", "running", "succeeded", "stopped", None, "SUCCEEDED"]
PERIODS = [
    ("2024-02-29", "2026-12-03"), ("2026-11-01", "2026-12-01"),
    ("2026-11-02", "2026-11-30"), ("2024-01-01", "2024-02-01"), ("2026-12-01", "2026-12-02"),
]
METRICS = [["success_rate", "run_count"], ["run_count", "success_rate"], ["success_rate"], ["run_count"]]


def history(rng):
    deliveries = []
    for workspace in SPACES:
        for run in range(110):
            # IDs differing only by case must stay separate.
            key = ("R" if run % 2 else "r") + str(run // 2)
            for revision in sorted(rng.sample(range(8), rng.randrange(1, 7))):
                outcome = rng.choice(OUTCOMES)
                completed = rng.choice(DATES) + " " + rng.choice(TIMES)
                if outcome not in ("failed", "succeeded") and rng.choice([False, True]):
                    completed = None
                row = [workspace, key, revision, rng.choice(IDS), rng.choice(IDS), completed, outcome]
                deliveries.append(row)
                if rng.random() < 0.35:
                    deliveries.extend([row] * rng.randrange(1, 4))
    rng.shuffle(deliveries)
    return deliveries


def eligible(deliveries, workspace, cutoff, start, end):
    latest = {}
    for scope, run, revision, agent, model, timestamp, outcome in deliveries:
        if scope != workspace or revision > cutoff:
            continue
        if run not in latest or revision > latest[run][0]:
            latest[run] = (revision, agent, model, timestamp, outcome)
    for _, agent, model, timestamp, outcome in latest.values():
        if outcome in ("succeeded", "failed") and start <= timestamp[:10] < end:
            yield {"agent_id": agent, "model_id": model, "day": timestamp[:10]}, outcome == "succeeded"


def rate(wins, runs):
    if not runs:
        return None
    fraction = Decimal(wins) / Decimal(runs)
    return format(fraction.quantize(Decimal("0.00000001"), rounding=ROUND_HALF_EVEN), "f")


def aggregate(population, dimensions, rollup, metrics):
    rows = []
    for removed in range(len(dimensions) + 1 if rollup else 1):
        keep = len(dimensions) - removed
        counts = defaultdict(lambda: [0, 0])
        if not keep:
            counts[()] = [0, 0]
        for values, won in population:
            key = tuple(values[d] for d in dimensions[:keep])
            counts[key][0] += int(won)
            counts[key][1] += 1
        for key in sorted(counts, key=lambda keys: tuple((s is None, s or "") for s in keys)):
            wins, total = counts[key]
            record = dict(zip(dimensions, key + (None,) * removed))
            if rollup:
                record["grouping_id"] = str(2 ** removed - 1)
            for name in metrics:
                record[name] = str(total) if name == "run_count" else rate(wins, total)
            rows.append(record)
    return rows


def cases(rng, deliveries):
    plans = []
    for length in range(4):
        for dimensions in itertools.permutations(DIMENSIONS, length):
            for rollup, metrics, cutoff in itertools.product([False, True] if length else [False], METRICS, range(8)):
                workspace = rng.choice(SPACES)
                start, end = rng.choice(PERIODS)
                population = list(eligible(deliveries, workspace, cutoff, start, end))
                plans.append({
                    "workspace": workspace, "cutoff": cutoff,
                    "partitions": rng.choice([1, 1, 1, 2, 3, 4, 5]),
                    "plan": {"group_by": dimensions, "metrics": metrics, "rollup": rollup,
                             "period": {"start": start, "end_exclusive": end, "timezone": "UTC"}},
                    "expected": aggregate(population, dimensions, rollup, metrics),
                })
    rng.shuffle(plans)
    return plans


def profiles(rng, deliveries):
    for workspace, cutoff, field in itertools.product(SPACES, range(8), DIMENSIONS):
        start, end = rng.choice(PERIODS)
        values = [row[field] for row, _ in eligible(deliveries, workspace, cutoff, start, end)]
        known = sorted(v for v in values if v is not None)
        frequencies = Counter(values)
        keys = sorted(frequencies, key=lambda v: (v is None, v or ""))
        warnings = []
        if not values:
            warnings.append("NO_ELIGIBLE_RUNS")
        elif not known:
            warnings.append("ALL_VALUES_MISSING")
        summary = {
            "field": field, "method": "exact_frequency_table", "sampled": False,
            "run_count": str(len(values)), "missing": str(values.count(None)), "distinct": str(len(set(known))),
            "range": None, "quantiles": None,
        }
        if field == "day" and known:
            # Select from individual observations, independent of the SDK's weighted frequency table.
            summary["range"] = {"min": min(known), "max": max(known)}
            summary["quantiles"] = {"method": "nearest_rank"}
            for p in (25, 50, 75):
                summary["quantiles"][f"p{p}"] = known[ceil(p * len(known) / 100) - 1]
        yield {
            "workspace": workspace, "cutoff": cutoff, "partitions": rng.choice([1, 3, 5]),
            "plan": {"field": field, "period": {"start": start, "end_exclusive": end, "timezone": "UTC"}},
            "expected": [{field: key, "run_count": str(frequencies[key])} for key in keys],
            "summary": summary, "warnings": warnings,
        }


if __name__ == "__main__":
    generator = random.Random(278501)
    data = history(generator)
    fixture = {"rows": data, "cases": cases(generator, data), "profiles": list(profiles(generator, data))}
    json.dump(fixture, sys.stdout, separators=(",", ":"))
