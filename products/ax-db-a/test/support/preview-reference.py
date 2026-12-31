# Licensed under the Apache License, Version 2.0.
"""Check the frozen preview answers directly from its synthetic SQL."""

import json
import sqlite3
import sys
from collections import Counter, defaultdict
from datetime import date
from fractions import Fraction
from heapq import nsmallest
from itertools import combinations
from math import isclose
from statistics import median


def check_diagnosis(goal, expected, windows):
    count = goal["metric"] == "orders"
    ratio = goal["metric"] == "unit_price"

    def amount(rows):
        return len(rows) if count else sum((Fraction(r["amount"]) for r in rows), Fraction())

    def units(rows):
        return sum(int(r["units"]) for r in rows)

    n0, n1 = map(amount, windows)
    d0, d1 = map(units, windows)

    def effect(left, right):
        change = amount(right) - amount(left)
        if not ratio:
            return change
        # Symmetric decomposition with the two full-window denominators.
        volume = units(right) - units(left)
        return (change * (d0 + d1) - volume * (n0 + n1)) / (2 * d0 * d1)

    def verify(claim, value, total, parent):
        assert claim.get("parent_group") == (parent or None)
        assert Fraction(claim["delta"]) == value and Fraction(claim["total_delta"]) == total
        if total:
            assert isclose(claim["contribution_share"], value / total, abs_tol=1e-12, rel_tol=0)
        else:
            assert claim["contribution_share"] is None

    claims = iter(expected["claims"])
    leftovers = iter(expected["remainders"])
    total = effect(*windows)
    root = next(claims)
    assert root["group"] == {}
    verify(root, total, total, {})
    parent = {}
    parent_effect = total
    empty = False
    budget = goal["budget"]
    nested = goal.get("drill_down", False)
    queries = 2
    for depth, dimension in enumerate(goal["allowed_dimensions"]):
        if queries + 2 > budget.get("max_queries", 40) or (nested and depth >= budget.get("max_depth", 3)):
            break
        queries += 2
        cells = defaultdict(lambda: ([], []))
        for side, rows in enumerate(windows):
            selected = [r for r in rows if all(r[k] == v for k, v in parent.items())]
            empty |= not selected
            for row in selected:
                cells[row[dimension]][side].append(row)
        values = {key: effect(*pair) for key, pair in cells.items()}
        subtotal = sum(values.values())
        assert subtotal == parent_effect
        top = nsmallest(budget.get("top_k", 10), values, key=lambda k: (-abs(values[k]), k is None, k))
        for key in top:
            claim = next(claims)
            assert claim["group"] == parent | {dimension: key}
            verify(claim, values[key], subtotal, parent)
        if len(values) > len(top):
            rest = next(leftovers)
            assert rest["dimension"] == dimension and rest["omitted_groups"] == len(values) - len(top)
            verify(rest, subtotal - sum(values[key] for key in top), subtotal, parent)
        if nested:
            parent_effect = values[top[0]]
            if not parent_effect:
                break
            parent[dimension] = top[0]
    assert not list(claims) and not list(leftovers)
    assert queries == expected["queries"]
    assert empty == ("EMPTY_POPULATION" in expected["warnings"])


def days(span):
    return (date.fromisoformat(span["end_exclusive"]) - date.fromisoformat(span["start"])).days


def check_quality(goal, expected, windows):
    report = expected["quality"]
    for name, span, rows in zip(("baseline", "assessment"), ("baseline_period", "period"), windows):
        size = days(goal[span])
        assert report[name] == {"row_count": str(len(rows)), "buckets": size,
                                "missing_buckets": size - len({r["sold_on"] for r in rows})}
    limit = goal.get("budget", {}).get("max_queries", 40)
    fields = goal["allowed_dimensions"][:limit // 2 - 1] if all(windows) else []
    assert [item["dimension"] for item in report["dimensions"]] == fields
    for item in report["dimensions"]:
        left, right = (Counter(r[item["dimension"]] for r in rows) for rows in windows)
        for name, counts in (("baseline", left), ("assessment", right)):
            assert item[name] == {"row_count": str(counts.total()), "missing": str(counts[None]),
                                  "distinct": str(len(counts.keys() - {None}))}
        # Half the L1 distance, independent of the generator's overlap calculation.
        distance = sum(abs(Fraction(left[k], left.total()) - Fraction(right[k], right.total()))
                       for k in left.keys() | right.keys()) / 2
        shift = item["distribution_shift"]
        assert str(distance.numerator) == shift["numerator"]
        assert str(distance.denominator) == shift["denominator"]


def check_series(goal, expected, windows, baseline_counts):
    series = expected["series"]
    phases = goal["season_length"]
    start = date.fromisoformat(goal["period"]["start"])

    def daily(rows):
        totals = defaultdict(Fraction)
        for row in rows:
            offset = (date.fromisoformat(row["sold_on"]) - start).days
            totals[offset] += Fraction(row["amount"])
        return totals

    def center(values):
        mid = median(values)
        return mid, median(abs(v - mid) for v in values)

    base, observed = map(daily, windows)
    assert len(base) == days(goal["baseline_period"]) == phases * 11
    assert series["assessment_missing"] == days(goal["period"]) - len(observed)
    reference = [center([v for i, v in base.items() if i % phases == p]) for p in range(phases)]
    global_mid, global_mad = center(base.values())
    periods = {i: date.fromordinal(start.toordinal() + i).isoformat() for i in observed}
    assert [item["period"] for item in series["eligible"]] == [periods[i] for i in sorted(observed)]
    alerts, changes, unphased = [], [], {}
    run = 0
    previous = None
    for i, point in zip(sorted(observed), series["eligible"]):
        value = observed[i]
        mid, mad = reference[i % phases]
        assert Fraction(point["observed"]) == value and point["phase_samples"] == 11
        assert (point["baseline_median"], point["baseline_mad"]) == (mid, mad)
        z = 0.6744897501960817 * float((value - mid) / mad)
        assert point["score_min"] <= z <= point["score_max"]
        direction = "up" if z > 0 else "down"
        if abs(z) > 3.5:
            alerts.append({"period": periods[i], "observed": point["observed"], "direction": direction})
        run = (run + 1 if previous == (i - 1, direction) else 1) if abs(z) > 2 else 0
        previous = i, direction
        if run == 3:
            changes.append({"start": periods[i - 2], "confirmed_at": periods[i], "direction": direction})
        unphased[i] = 0.6744897501960817 * float(abs(value - global_mid) / global_mad)
    assert series["anomalies"] == alerts and series["changes"] == changes
    groups = [sorted(i for i in observed if i % phases == p) for p in range(phases)]
    slopes = [(observed[j] - observed[i]) / (j - i) for group in groups for i, j in combinations(group, 2)]
    trend = series["trend"]
    slope = median(slopes)
    assert trend["phase_observations"] == list(map(len, groups)) and trend["pairs"] == len(slopes)
    assert trend["slope_min"] <= slope <= trend["slope_max"]
    assert trend["direction"] == ("up" if slope > 0 else "down" if slope < 0 else "flat")

    # Descriptive comparator with the same threshold and ten-point cap.
    top = nsmallest(10, unphased, key=lambda i: (-unphased[i], i))
    predicted = {periods[i] for i in top if unphased[i] > 3.5}
    truth = {item["period"] for item in series["anomalies"]}
    baseline_counts.update(tp=len(predicted & truth), fp=len(predicted - truth),
                           fn=len(truth - predicted), tn=len(observed) - len(predicted | truth))


def audit(fixture):
    # Read the same trusted SQL in SQLite. Keep money as text to avoid
    # converting the original base-ten values to binary floats.
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.executescript(fixture["seedSql"].replace("DECIMAL(24,2)", "TEXT"))
    facts = defaultdict(list)
    scoped = "SELECT * FROM validation_sales WHERE workspace_id COLLATE BINARY = 'evaluation' AND included"
    for row in db.execute(scoped):
        facts[row["scenario"]].append(row)
    db.close()
    totals = Counter()
    unphased = defaultdict(Counter)
    for case in fixture["cases"]:
        goal, expected = case["goal"], case["expected"]
        rows = facts[case["id"]]
        windows = [[r for r in rows if span["start"] <= r["sold_on"] < span["end_exclusive"]]
                   for span in (goal["baseline_period"], goal["period"])]
        try:
            if "claims" in expected:
                check_diagnosis(goal, expected, windows)
                totals.update(claims=len(expected["claims"]), remainders=len(expected["remainders"]))
            elif "quality" in expected:
                check_quality(goal, expected, windows)
                totals.update(quality_windows=2, quality_dimensions=len(expected["quality"]["dimensions"]))
            elif "series" in expected:
                series = expected["series"]
                check_series(goal, expected, windows, unphased[case["stratum"]])
                totals.update(series=1, observations=len(series["eligible"]),
                              alerts=len(series["anomalies"]), changes=len(series["changes"]))
        except (AssertionError, StopIteration) as error:
            raise AssertionError(case["id"]) from error
    return {"verified": totals, "unphased": unphased}


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    print(json.dumps(audit(json.load(sys.stdin))))
