# Licensed under the Apache License, Version 2.0.
"""Independent, exact order catalog fixtures. Only Python standard library code."""

from collections import Counter, defaultdict
from decimal import Decimal, ROUND_HALF_EVEN, getcontext
from fractions import Fraction
import json
import operator
import random

getcontext().prec = 100
SEED = 20261216
SPACES = ["cedar", "CEDAR", "東京"]
ACCOUNTS = ["A", "a", "東京", "é", "e\u0301", "💳", "", "__proto__", "O'Brien", "折\n行"]
REGIONS = ["West", "west", "東", "Québec", None, "🗺️", "南"]
STAMP = "2026-11-01T00:00:00.000000Z"
TIMES = [None, "2026-10-31T23:59:59.999999Z", STAMP, "2026-11-03T04:05:06.000009Z",
         "2026-11-30T23:59:59.999999Z", "2026-12-01T00:00:00.000000Z", "2024-02-29T00:00:00.000000Z"]
PERIOD = dict(start="2026-11-01", end_exclusive="2026-12-01", timezone="UTC")
DIMENSIONS = ["account", "region", "status", "month", "day", "time", "price", "quantity", "flag"]
METRICS = ["orders", "clients", "sales", "paid", "average", "lowest", "highest", "per_unit",
           "units", "mean_units", "paid_per_unit", "units_per_usd"]


def fixture(rng):
    accounts, orders = [], []
    for k, space in enumerate(SPACES):
        for i, key in enumerate(ACCOUNTS):
            accounts.append([space, key, REGIONS[(i + k) % len(REGIONS)]])
        for i in range(84):
            amount = rng.choice([None, "0.00", "-0.01", "0.35", "9007199254740993.12",
                                 format(Decimal(rng.randrange(1 - 10**24, 10**24)).scaleb(-2), "f")])
            quantity = rng.choice([None, 0, 1, -3, 2**53 + 1, -(2**53 + 3), 2**63 - 1, -(2**63)])
            orders.append([space, str(2**53 + i + 1), rng.choice(ACCOUNTS + [None, "orphan"]), rng.choice(TIMES),
                           amount, str(quantity) if quantity is not None else None,
                           rng.choice(["paid", "paid", "PAID", "void", "退款"]), True])
        # A hidden duplicate grain must disappear before integrity checks.
        orders.append([space, str(2**53 + 1), "A", STAMP, "9999.99", "7", "hidden", False])

    # Exact ratios can differ while their displayed eight-place values tie.
    # Some cells have the numerator and denominator on different input rows.
    edges = [
        ("tiny-a", "1.00", 2**53 + 1), ("tiny-z", "2.00", 2**53 + 1),
        ("tie-1", "1.00", 200000000), ("tie-2", "-1.00", -200000000),
        ("odd", "3.00", -200000000), ("negative", "-3.00", 200000000),
        ("zero", "9.00", 0), ("none", None, None), ("no-price", None, 7), ("no-units", "2.10", None),
        ("split", None, 5), ("split", "0.25", None), ("cancel", "2.00", 4), ("cancel", "-2.00", -4),
        ("filtered", "1.00", 2), ("filtered", "7.00", 20),
    ]
    for i, (key, price, units) in enumerate(edges):
        orders.append(["edge", str(i), key, STAMP, price, str(units) if units is not None else None,
                       "PAID" if i == len(edges) - 1 else "paid", True])
    rng.shuffle(orders)
    rng.shuffle(accounts)
    return accounts, orders


def population(accounts, orders):
    regions = {(workspace, key): region for workspace, key, region in accounts}
    rows = defaultdict(list)
    for space, _, account, stamp, price, units, status, visible in orders:
        if visible:
            rows[space].append(dict(account=account, region=regions.get((space, account)), status=status,
                                    time=stamp, month=stamp and stamp[:7] + "-01", day=stamp and stamp[:10],
                                    price=Decimal(price) if price is not None else None,
                                    quantity=int(units) if units is not None else None, flag=visible))
    return rows


def match(row, condition):
    key, op = condition["dimension"], condition["op"]
    value = row[key]
    if op == "is_null":
        return value is None
    if op == "not_null":
        return value is not None
    if value is None:
        return False
    target = condition["value"]
    if key == "flag":
        target = target == "true"
    elif key == "price":
        target = Decimal(target)
    elif key == "quantity":
        target = int(target)
    compare = {"eq": operator.eq, "neq": operator.ne, "lt": operator.lt,
               "lte": operator.le, "gt": operator.gt, "gte": operator.ge}
    return compare[op](value, target)


def selected(rows, plan):
    period = plan.get("period")
    return [r for r in rows if (not period or r["day"] and period["start"] <= r["day"] < period["end_exclusive"])
            and all(match(r, f) for f in plan.get("filters", []))]


def metrics(rows):
    def values(items, key):
        return [row[key] for row in items if row[key] is not None]

    def total(items):
        return sum(items) if items else None

    def ratio(a, b):
        return Fraction(a) / Fraction(b) if a is not None and b else None

    prices, units = values(rows, "price"), values(rows, "quantity")
    paid = [r for r in rows if r["status"] == "paid"]
    revenue = total(values(paid, "price"))
    return dict(orders=len(rows), clients=len(set(values(rows, "account"))),
                sales=total(prices), paid=revenue, units=total(units),
                lowest=min(prices, default=None), highest=max(prices, default=None),
                average=ratio(total(prices), len(prices)), mean_units=ratio(total(units), len(units)),
                per_unit=ratio(total(prices), total(units)), units_per_usd=ratio(total(units), total(prices)),
                paid_per_unit=ratio(revenue, total(values(paid, "quantity"))))


def render(value):
    if value is None:
        return None
    if isinstance(value, Fraction):
        value = (Decimal(value.numerator) / Decimal(value.denominator)).quantize(
            Decimal("0.00000001"), rounding=ROUND_HALF_EVEN)
    if isinstance(value, Decimal):
        return format(value if value else abs(value), "f")
    return str(value).lower() if isinstance(value, bool) else str(value)


def nulls_last(value):
    return value is None, value


def aggregate(rows, plan):
    dimensions = plan["group_by"]
    n = len(dimensions)
    levels = {"detail": [0], "rollup": [2**k - 1 for k in range(n + 1)], "cube": range(2**n)}
    answers = []
    for level in levels[plan["grouping"]]:
        groups = defaultdict(list)
        if level == 2**n - 1:
            groups[(None,) * n] = []
        for r in rows:
            key = tuple(None if level & (1 << (n - i - 1)) else r[d] for i, d in enumerate(dimensions))
            groups[key].append(r)
        for key in sorted(groups, key=lambda keys: tuple(map(nulls_last, keys))):
            entry = dict(zip(dimensions, key))
            if plan["grouping"] != "detail":
                entry["grouping_id"] = level
            result = metrics(groups[key])
            entry.update({name: result[name] for name in plan["metrics"]})
            answers.append(entry)
    evaluated = len(answers)
    if "top_k" in plan:
        metric = plan["top_k"]["metric"]
        answers.sort(key=lambda r: (r[metric] is None, -(r[metric] or 0)))
        answers = answers[:plan["top_k"]["limit"]]
    return dict(evaluated=evaluated, expected=[{k: render(v) for k, v in a.items()} for a in answers],
                warnings=[] if answers else ["EMPTY_POPULATION"])


def profile(rows, field):
    values = sorted(r[field] for r in rows if r[field] is not None)
    counts = Counter(r[field] for r in rows)
    keys = sorted(counts, key=lambda k: (-counts[k], nulls_last(k)))
    summary = dict(field=field, sampled=False, row_count=str(len(rows)), missing=str(counts[None]),
                   distinct=str(len(set(values))), range=None, quantiles=None)
    if values:
        summary["range"] = dict(min=render(values[0]), max=render(values[-1]))
        if field in ("day", "month", "time", "price", "quantity"):
            summary["quantiles"] = dict(method="nearest_rank", **{
                "p" + str(p): render(values[(p * len(values) - 1) // 100]) for p in (25, 50, 75)})
    return dict(summary=summary, expected=[dict(value=render(k), frequency=str(counts[k])) for k in keys],
                warnings=["EMPTY_POPULATION"] if not rows else [] if values else ["ALL_MISSING"])


def plans(rng):
    conditions = [
        ("status", "eq", "paid"), ("status", "neq", "PAID"), ("quantity", "gte", str(2**53 + 1)),
        ("quantity", "lt", "0"), ("price", "lte", "0.00"), ("price", "gt", "9007199254740993.11"),
        ("region", "eq", "東"), ("region", "is_null"), ("region", "not_null"), ("account", "neq", "A"),
        ("account", "eq", "é"), ("day", "gte", "2026-11-01"), ("time", "lt", TIMES[5]),
        ("flag", "eq", "true"), ("price", "is_null"), ("quantity", "not_null"),
    ]
    filters = [dict(zip(("dimension", "op", "value"), c)) for c in conditions]
    for space in SPACES:
        for i in range(36):
            grouping = ["detail", "rollup", "cube", "detail"][i % 4]
            keys = [] if i % 12 == 0 else rng.sample(DIMENSIONS, 1 + i % 3)
            measures = METRICS if i % 5 == 0 else rng.sample(METRICS, rng.randrange(3, 10))
            plan = dict(grouping=grouping, group_by=keys, metrics=measures)
            if i % 3 != 1:
                plan["period"] = PERIOD
            if i < 16:
                plan["filters"] = [filters[i]]
            elif i % 2:
                plan["filters"] = rng.sample(filters, 2)
            if i % 4 == 3:
                plan["top_k"] = dict(metric=rng.choice(measures), limit=rng.randint(1, 5))
            yield space, plan
    for i, metric in enumerate(METRICS):
        yield "edge", dict(grouping="detail", group_by=["account"], metrics=METRICS,
                           top_k=dict(metric=metric, limit=16 if i % 2 else 5))


rng = random.Random(SEED)
accounts, orders = fixture(rng)
facts = population(accounts, orders)
cases, profiles = [], []
for space, plan in plans(rng):
    cases.append(dict(workspace=space, plan=plan, **aggregate(selected(facts[space], plan), plan)))
for space in SPACES[:2]:
    for field in DIMENSIONS:
        plan = dict(field=field)
        if space == SPACES[1]:
            plan["period"] = PERIOD
        profiles.append(dict(workspace=space, plan=plan, **profile(selected(facts[space], plan), field)))
print(json.dumps(dict(seed=SEED, orders=orders, accounts=accounts, cases=cases, profiles=profiles), allow_nan=False))
