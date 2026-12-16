# Licensed under the Apache License, Version 2.0.
"""Independent exact reference for AkiDB-A 1.1 metric types over order catalog fixtures."""

from collections import defaultdict
from datetime import date, timedelta
from fractions import Fraction
import json
import operator
import random

SEED = 20261217
SPACES = ["cedar", "CEDAR", "東京"]
ACCOUNTS = ["A", "a", "東京", "é", "e\u0301", "💳", "", "__proto__", "O'Brien", "折\n行"]
REGIONS = ["West", "west", "東", "Québec", None, "🗺️", "南"]
STATUSES = ["paid", "paid", "PAID", "void", "pending", "退款"]
TIME_BUCKETS = ("day", "week", "month", "quarter", "year")
COMPARE = {
    "eq": operator.eq,
    "neq": operator.ne,
    "lt": operator.lt,
    "lte": operator.le,
    "gt": operator.gt,
    "gte": operator.ge,
}

EXISTING = {
    "orders": {"version": 1, "aggregation": "count", "unit": "orders"},
    "clients": {
        "version": 1,
        "aggregation": "count_distinct",
        "column": "account_id",
        "unit": "accounts",
    },
    "sales": {"version": 3, "aggregation": "sum", "column": "amount", "unit": "USD"},
    "paid": {
        "version": 1,
        "aggregation": "sum",
        "column": "amount",
        "unit": "USD",
        "filter": {"column": "status", "op": "eq", "value": "paid"},
    },
    "average": {"version": 1, "aggregation": "avg", "column": "amount", "unit": "USD"},
    "lowest": {"version": 1, "aggregation": "min", "column": "amount", "unit": "USD"},
    "highest": {"version": 1, "aggregation": "max", "column": "amount", "unit": "USD"},
    "per_unit": {
        "version": 1,
        "aggregation": "ratio_of_sums",
        "numerator": "amount",
        "denominator": "quantity",
        "unit": "USD/unit",
    },
    "units": {
        "version": 1,
        "aggregation": "sum",
        "column": "quantity",
        "unit": "units",
    },
    "mean_units": {
        "version": 1,
        "aggregation": "avg",
        "column": "quantity",
        "unit": "units",
    },
}

EXTRA = {
    "paid_ratio": {
        "version": 1,
        "unit": "ratio",
        "aggregation": "ratio",
        "numerator": {
            "aggregation": "count",
            "filter": {"column": "status", "op": "eq", "value": "paid"},
        },
        "denominator": {
            "aggregation": "count",
            "filter": {"column": "status", "op": "neq", "value": "void"},
        },
    },
    "paid_per_order": {
        "version": 1,
        "unit": "USD/order",
        "aggregation": "ratio",
        "numerator": {
            "aggregation": "sum",
            "column": "amount",
            "filter": {"column": "status", "op": "eq", "value": "paid"},
        },
        "denominator": {
            "aggregation": "count",
            "filter": {"column": "quantity", "op": "not_null"},
        },
    },
    "paid_to_sales": {
        "version": 1,
        "unit": "ratio",
        "aggregation": "ratio",
        "numerator": {
            "aggregation": "sum",
            "column": "amount",
            "filter": {"column": "status", "op": "eq", "value": "paid"},
        },
        "denominator": {"aggregation": "sum", "column": "amount"},
    },
}

BASES = [
    ("sales", {"metric": "sales", "version": 3}, "USD"),
    ("orders", {"metric": "orders", "version": 1}, "orders"),
    ("clients", {"metric": "clients", "version": 1}, "accounts"),
    ("average", {"metric": "average", "version": 1}, "USD"),
    ("lowest", {"metric": "lowest", "version": 1}, "USD"),
    ("paid_ratio", {"metric": "paid_ratio", "version": 1}, "ratio"),
]
WINDOWS = [
    ("mtd", {"to_date": "month"}),
    ("qtd", {"to_date": "quarter"}),
    ("ytd", {"to_date": "year"}),
    ("t3", {"trailing": 3}),
    ("t7", {"trailing": 7}),
]
for base, ref, unit in BASES:
    for suffix, window in WINDOWS:
        EXTRA[f"{base}_{suffix}"] = {
            "version": 1,
            "unit": unit,
            "aggregation": "cumulative",
            "base": ref,
            "window": window,
        }

EXTRA.update(
    {
        "prior_sales_bucket": {
            "version": 1,
            "unit": "USD",
            "aggregation": "prior_period",
            "base": {"metric": "sales", "version": 3},
            "offset": {"unit": "bucket", "count": 1},
        },
        "prior_orders_bucket": {
            "version": 1,
            "unit": "orders",
            "aggregation": "prior_period",
            "base": {"metric": "orders", "version": 1},
            "offset": {"unit": "bucket", "count": 1},
        },
        "prior_clients_bucket": {
            "version": 1,
            "unit": "accounts",
            "aggregation": "prior_period",
            "base": {"metric": "clients", "version": 1},
            "offset": {"unit": "bucket", "count": 1},
        },
        "prior_sales_year": {
            "version": 1,
            "unit": "USD",
            "aggregation": "prior_period",
            "base": {"metric": "sales", "version": 3},
            "offset": {"unit": "year", "count": 1},
        },
        "prior_orders_year": {
            "version": 1,
            "unit": "orders",
            "aggregation": "prior_period",
            "base": {"metric": "orders", "version": 1},
            "offset": {"unit": "year", "count": 1},
        },
        "prior_clients_year": {
            "version": 1,
            "unit": "accounts",
            "aggregation": "prior_period",
            "base": {"metric": "clients", "version": 1},
            "offset": {"unit": "year", "count": 1},
        },
        "prior_sales_mtd_year": {
            "version": 1,
            "unit": "USD",
            "aggregation": "prior_period",
            "base": {"metric": "sales_mtd", "version": 1},
            "offset": {"unit": "year", "count": 1},
        },
        "sales_growth": {
            "version": 1,
            "unit": "ratio",
            "aggregation": "derived",
            "expression": {
                "op": "divide",
                "left": {
                    "op": "subtract",
                    "left": {"metric": "sales", "version": 3},
                    "right": {"metric": "prior_sales_bucket", "version": 1},
                },
                "right": {"metric": "prior_sales_bucket", "version": 1},
            },
        },
        "growth_margin": {
            "version": 1,
            "unit": "ratio",
            "aggregation": "derived",
            "expression": {
                "op": "add",
                "left": {"metric": "sales_growth", "version": 1},
                "right": {"metric": "paid_ratio", "version": 1},
            },
        },
        "sales_value": {
            "version": 1,
            "unit": "USD",
            "aggregation": "derived",
            "expression": {
                "op": "multiply",
                "left": {"metric": "per_unit", "version": 1},
                "right": {"metric": "units", "version": 1},
            },
        },
        "sales_plus_paid": {
            "version": 1,
            "unit": "USD",
            "aggregation": "derived",
            "expression": {
                "op": "add",
                "left": {"metric": "sales", "version": 3},
                "right": {"metric": "paid", "version": 1},
            },
        },
    }
)

ALL_METRICS = {**EXISTING, **EXTRA}
DIMENSIONS = {
    "week": {"version": 1, "column": "placed_at", "bucket": "week"},
    "quarter": {"version": 1, "column": "placed_at", "bucket": "quarter"},
    "year": {"version": 1, "column": "placed_at", "bucket": "year"},
}

SCENARIOS = {
    ("cedar", "2023-03"): {
        "amounts": ["10.00", "-10.00", "0.00", None],
        "quantities": [1, 2, 0, None],
        "statuses": ["paid", "void", "paid", "paid"],
    },
    ("cedar", "2023-05"): {
        "amounts": ["-1.00", "-2.00", "-3.00", None],
        "quantities": [1, -1, 2, None],
        "statuses": ["paid", "paid", "void", "paid"],
    },
    ("cedar", "2023-09"): {
        "amounts": ["5.00", "-5.00", "0.00", None],
        "quantities": [1, 1, None, None],
        "statuses": ["void", "void", "paid", "paid"],
    },
    ("cedar", "2023-11"): {
        "amounts": ["-4.00", "-1.00", "0.00", None],
        "quantities": [2, 1, None, None],
        "statuses": ["paid", "void", "paid", "paid"],
    },
    ("cedar", "2024-01"): {
        "amounts": ["9007199254740993.12", "-9007199254740993.11", "0.01", "0.00"],
        "quantities": [2**53 + 1, -(2**53 + 3), 1, 0],
        "statuses": ["paid", "void", "paid", "paid"],
    },
    ("cedar", "2024-04"): {
        "amounts": ["3.00", "1.00", "2.00", "4.00"],
        "quantities": [4, -4, None, None],
        "statuses": ["paid", "paid", "void", "paid"],
    },
    ("cedar", "2024-07"): {
        "amounts": ["-0.01", None, None, None],
        "quantities": [2000000, None, None, None],
        "statuses": ["paid", "void", "paid", "paid"],
    },
    ("CEDAR", "2023-04"): {
        "amounts": ["1.00", "2.00", "3.00", "4.00"],
        "quantities": [None, None, None, None],
        "statuses": ["paid", "PAID", "void", "paid"],
    },
    ("CEDAR", "2024-03"): {
        "amounts": ["9007199254740993.11", "0.01", "-0.01", None],
        "quantities": [2**53 + 1, 1, -1, None],
        "statuses": ["paid", "paid", "paid", "void"],
    },
    ("CEDAR", "2024-05"): {
        "amounts": ["1.00", "2.00", None, "3.00"],
        "quantities": [1, 2, None, 3],
        "statuses": ["void", "void", "void", "void"],
    },
    ("CEDAR", "2024-08"): {
        "amounts": ["0.03", None, None, None],
        "quantities": [2000000, None, None, None],
        "statuses": ["paid", "void", "paid", "paid"],
    },
    ("東京", "2024-09"): {
        "amounts": ["0.01", None, None, None],
        "quantities": [2000000, None, None, None],
        "statuses": ["paid", "void", "paid", "paid"],
    },
}


def money(cents):
    return f"{'-' if cents < 0 else ''}{abs(cents) // 100}.{abs(cents) % 100:02d}"


def last_day(year, month):
    following = date(year + 1, 1, 1) if month == 12 else date(year, month + 1, 1)
    return following - timedelta(days=1)


def fixture(rng):
    accounts = []
    for k, space in enumerate(SPACES):
        for i, key in enumerate(ACCOUNTS):
            accounts.append([space, key, REGIONS[(i + k) % len(REGIONS)]])
    orders = []
    for space in SPACES:
        for year in (2023, 2024):
            for month in range(1, 13):
                ym = f"{year:04d}-{month:02d}"
                scenario = SCENARIOS.get((space, ym))
                for j in range(4):
                    if (year, month) == (2024, 2) and j == 0:
                        day = 29
                    elif (year, month) == (2023, 2) and j == 0:
                        day = 28
                    elif month == 1 and j == 0:
                        day = 1
                    elif month == 12 and j == 0:
                        day = 31
                    else:
                        day = rng.randint(1, last_day(year, month).day)
                    tod = [
                        "T00:00:00.000000Z", "T12:34:56.123456Z", "T23:59:59.999999Z",
                    ][(j + year + month) % 3]
                    stamp = f"{year:04d}-{month:02d}-{day:02d}{tod}"
                    if j == 2 and month in (1, 7):
                        account = None
                    elif j == 3 and month in (1, 7):
                        account = "orphan"
                    else:
                        account = rng.choice(ACCOUNTS + [None, "orphan"])
                    if scenario:
                        amount = scenario["amounts"][j]
                        quantity = scenario["quantities"][j]
                        status = scenario["statuses"][j]
                    else:
                        r = rng.randrange(10)
                        if r == 0:
                            amount = None
                        elif r == 1:
                            amount = rng.choice(
                                ["0.00", "-0.01", "0.35", "2.00", "-2.00"]
                            )
                        else:
                            amount = money(rng.randrange(-500000, 500001))
                        quantity = rng.choice(
                            [None, 0, 1, 2, -3, 4, -4, rng.randint(-50, 50)]
                        )
                        status = rng.choice(STATUSES)
                    orders.append(
                        [
                            space,
                            None,
                            account,
                            stamp,
                            amount,
                            str(quantity) if quantity is not None else None,
                            status,
                            True,
                        ]
                    )
        orders.append([space, None, "A", None, "12.34", "2", "paid", True])
        for stamp, amount, quantity in [
            ("2024-02-29T12:00:00.000000Z", "9999.99", "999999"),
            ("2023-12-31T23:59:59.999999Z", "-12345.67", "-777"),
            (None, "555.55", "5"),
        ]:
            orders.append([space, None, "A", stamp, amount, quantity, "paid", False])
    for i, row in enumerate(orders):
        row[1] = str(2**53 + 1 + i)
    rng.shuffle(orders)
    rng.shuffle(accounts)
    return accounts, orders


def build_facts(orders, accounts):
    regions = {(workspace, key): region for workspace, key, region in accounts}
    facts = defaultdict(list)
    for space, oid, account, stamp, amount, quantity, status, visible in orders:
        if not visible:
            continue
        facts[space].append(
            dict(
                workspace=space,
                order_id=oid,
                account=account,
                placed_at=stamp,
                date=date.fromisoformat(stamp[:10]) if stamp else None,
                amount=Fraction(amount) if amount is not None else None,
                quantity=int(quantity) if quantity is not None else None,
                status=status,
                visible=visible,
                region=regions.get((space, account)),
            )
        )
    return facts


def expression_metrics(expression):
    if "metric" in expression:
        return [expression["metric"]]
    return expression_metrics(expression["left"]) + expression_metrics(
        expression["right"]
    )


def is_windowed(name):
    metric = ALL_METRICS[name]
    aggregation = metric["aggregation"]
    if aggregation in ("cumulative", "prior_period"):
        return True
    if aggregation == "derived":
        return any(
            is_windowed(ref)
            for ref in expression_metrics(metric["expression"])
        )
    return False


def allowed_in_bucket(name, bucket):
    metric = ALL_METRICS[name]
    aggregation = metric["aggregation"]
    if aggregation == "derived":
        return all(
            allowed_in_bucket(ref, bucket)
            for ref in expression_metrics(metric["expression"])
        )
    if aggregation == "cumulative":
        if "trailing" in metric["window"]:
            return allowed_in_bucket(metric["base"]["metric"], bucket)
        if bucket == "week":
            return False
        ranks = {"day": 0, "week": 1, "month": 2, "quarter": 3, "year": 4}
        return ranks[metric["window"]["to_date"]] >= ranks[
            bucket
        ] and allowed_in_bucket(metric["base"]["metric"], bucket)
    if aggregation == "prior_period":
        allowed = not (metric["offset"]["unit"] == "year" and bucket == "week")
        return allowed and allowed_in_bucket(metric["base"]["metric"], bucket)
    return True


def output_kind(name):
    metric = ALL_METRICS[name]
    aggregation = metric["aggregation"]
    if aggregation in ("count", "count_distinct"):
        return "count"
    if aggregation == "sum":
        return "count" if metric["column"] == "quantity" else "fixed2"
    if aggregation in ("min", "max"):
        return "count" if metric["column"] == "quantity" else "fixed2"
    if aggregation in ("avg", "ratio_of_sums", "ratio", "derived"):
        return "fixed8"
    if aggregation in ("cumulative", "prior_period"):
        return output_kind(metric["base"]["metric"])
    raise ValueError(name)


def format_fixed(value, places):
    value = Fraction(value)
    scaled = value * (10**places)
    numerator, denominator = abs(scaled.numerator), scaled.denominator
    quotient, remainder = divmod(numerator, denominator)
    twice = remainder * 2
    if twice > denominator or (twice == denominator and quotient % 2):
        quotient += 1
    sign = "-" if scaled < 0 and quotient else ""
    digits = str(quotient).rjust(places + 1, "0")
    return sign + digits[:-places] + "." + digits[-places:]


def render_value(value, kind):
    if value is None:
        return None
    if kind == "count":
        return str(int(value))
    if kind == "fixed2":
        return format_fixed(value, 2)
    if kind == "fixed8":
        return format_fixed(value, 8)
    raise ValueError(kind)


def render_dimension(value):
    if value is None:
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, date):
        return value.isoformat()
    return str(value)


def dimension_sort_key(value):
    if value is None:
        return (1, 0, b"")
    if isinstance(value, bool):
        return (0, 1, b"1" if value else b"0")
    if isinstance(value, int):
        return (0, 2, value)
    if isinstance(value, date):
        return (0, 3, value.isoformat().encode("utf-8"))
    return (0, 3, str(value).encode("utf-8"))


def bucket_start(day, bucket):
    if bucket == "day":
        return day
    if bucket == "week":
        return day - timedelta(days=day.weekday())
    if bucket == "month":
        return date(day.year, day.month, 1)
    if bucket == "quarter":
        return date(day.year, ((day.month - 1) // 3) * 3 + 1, 1)
    if bucket == "year":
        return date(day.year, 1, 1)
    raise ValueError(bucket)


def add_months(day, months):
    total = day.year * 12 + (day.month - 1) + months
    year, month_index = divmod(total, 12)
    return date(year, month_index + 1, 1)


def shift_bucket(day, bucket, count):
    if bucket == "day":
        return day + timedelta(days=count)
    if bucket == "week":
        return day + timedelta(days=7 * count)
    if bucket == "month":
        return add_months(day, count)
    if bucket == "quarter":
        return add_months(day, 3 * count)
    if bucket == "year":
        return add_months(day, 12 * count)
    raise ValueError(bucket)


def bucket_last_day(day, bucket):
    return shift_bucket(day, bucket, 1) - timedelta(days=1)


def truncate_bucket(day, unit):
    if unit == "month":
        return date(day.year, day.month, 1)
    if unit == "quarter":
        return date(day.year, ((day.month - 1) // 3) * 3 + 1, 1)
    if unit == "year":
        return date(day.year, 1, 1)
    raise ValueError(unit)


def dimension_value(fact, name):
    if name in TIME_BUCKETS:
        return bucket_start(fact["date"], name) if fact["date"] else None
    if name == "time":
        return fact["placed_at"]
    if name == "account":
        return fact["account"]
    if name == "region":
        return fact["region"]
    if name == "status":
        return fact["status"]
    if name == "quantity":
        return fact["quantity"]
    if name == "flag":
        return fact["visible"]
    if name == "price":
        return fact["amount"]
    raise ValueError(name)


def filter_target(dimension, value):
    if dimension == "quantity":
        return int(value)
    if dimension == "flag":
        return value is True or value == "true"
    if dimension == "price":
        return Fraction(str(value))
    return value


def matches_filter(fact, condition):
    name = condition["dimension"]
    op = condition["op"]
    value = dimension_value(fact, name)
    if op == "is_null":
        return value is None
    if op == "not_null":
        return value is not None
    if value is None:
        return False
    target = filter_target(name, condition.get("value"))
    if isinstance(value, date):
        value = value.isoformat()
    return COMPARE[op](value, target)


def fact_value(fact, column):
    if column == "status":
        return fact["status"]
    if column == "quantity":
        return fact["quantity"]
    if column == "amount":
        return fact["amount"]
    if column in ("account_id", "account"):
        return fact["account"]
    if column == "placed_at":
        return fact["placed_at"]
    if column == "visible":
        return fact["visible"]
    raise ValueError(column)


def fact_target(column, value):
    if column == "quantity":
        return int(value)
    if column == "amount":
        return Fraction(str(value))
    if column == "visible":
        return value is True or value == "true"
    return value


def matches_fact_filter(fact, predicate):
    if predicate is None:
        return True
    column = predicate["column"]
    op = predicate["op"]
    value = fact_value(fact, column)
    if op == "is_null":
        return value is None
    if op == "not_null":
        return value is not None
    if value is None:
        return False
    return COMPARE[op](value, fact_target(column, predicate.get("value")))


def column_value(fact, column):
    return fact_value(fact, column)


def non_null_values(facts, column):
    values = [column_value(fact, column) for fact in facts]
    return [value for value in values if value is not None]


def aggregate_component(facts, spec):
    if spec["aggregation"] == "count":
        return len(facts)
    if spec["aggregation"] == "sum":
        values = non_null_values(facts, spec["column"])
        return sum(values) if values else None
    raise ValueError(spec["aggregation"])


def ratio_value(facts, metric):
    def side(spec):
        selected = [
            fact for fact in facts if matches_fact_filter(fact, spec.get("filter"))
        ]
        return aggregate_component(selected, spec)

    numerator = side(metric["numerator"])
    denominator = side(metric["denominator"])
    if numerator is None or denominator is None or denominator == 0:
        return None
    return Fraction(numerator) / Fraction(denominator)


def leaf_value(name, facts):
    metric = ALL_METRICS[name]
    facts = [fact for fact in facts if matches_fact_filter(fact, metric.get("filter"))]
    aggregation = metric["aggregation"]
    if aggregation == "count":
        return len(facts)
    if aggregation == "count_distinct":
        return len(set(non_null_values(facts, metric["column"])))
    if aggregation == "sum":
        values = non_null_values(facts, metric["column"])
        return sum(values) if values else None
    if aggregation in ("min", "max"):
        values = non_null_values(facts, metric["column"])
        if not values:
            return None
        return min(values) if aggregation == "min" else max(values)
    if aggregation == "avg":
        values = non_null_values(facts, metric["column"])
        if not values:
            return None
        return Fraction(sum(values)) / len(values)
    if aggregation == "ratio_of_sums":
        numerator = non_null_values(facts, metric["numerator"])
        denominator = non_null_values(facts, metric["denominator"])
        if not numerator or not denominator:
            return None
        numerator_sum = sum(numerator)
        denominator_sum = sum(denominator)
        if denominator_sum == 0:
            return None
        return Fraction(numerator_sum) / Fraction(denominator_sum)
    if aggregation == "ratio":
        return ratio_value(facts, metric)
    raise ValueError(aggregation)


def expression_value(expression, resolve):
    if "metric" in expression:
        value = resolve(expression["metric"])
        return None if value is None else Fraction(value)
    left = expression_value(expression["left"], resolve)
    right = expression_value(expression["right"], resolve)
    if left is None or right is None:
        return None
    op = expression["op"]
    if op == "add":
        return left + right
    if op == "subtract":
        return left - right
    if op == "multiply":
        return left * right
    if op == "divide":
        if right == 0:
            return None
        return left / right
    raise ValueError(op)


def metric_on_facts(name, facts):
    metric = ALL_METRICS[name]
    if metric["aggregation"] == "derived":
        return expression_value(
            metric["expression"], lambda ref: metric_on_facts(ref, facts)
        )
    return leaf_value(name, facts)


def cumulative_window(bucket, bucket_type, window):
    end = bucket_last_day(bucket, bucket_type)
    if "trailing" in window:
        return shift_bucket(bucket, bucket_type, 1 - window["trailing"]), end
    return truncate_bucket(bucket, window["to_date"]), end


def prior_bucket(bucket, bucket_type, offset):
    unit = offset["unit"]
    count = offset["count"]
    if unit == "bucket":
        return shift_bucket(bucket, bucket_type, -count)
    if bucket_type == "day":
        try:
            return date(bucket.year - count, bucket.month, bucket.day)
        except ValueError:
            return None
    if bucket_type == "week":
        raise ValueError("year offset with week bucket")
    return add_months(bucket, -12 * count)


def earliest_needed(name, bucket, bucket_type):
    metric = ALL_METRICS[name]
    aggregation = metric["aggregation"]
    if aggregation == "derived":
        starts = [
            earliest_needed(ref, bucket, bucket_type)
            for ref in expression_metrics(metric["expression"])
        ]
        starts = [start for start in starts if start is not None]
        return min(starts) if starts else None
    if aggregation == "cumulative":
        return cumulative_window(bucket, bucket_type, metric["window"])[0]
    if aggregation == "prior_period":
        shifted = prior_bucket(bucket, bucket_type, metric["offset"])
        if shifted is None:
            return None
        return earliest_needed(metric["base"]["metric"], shifted, bucket_type)
    return bucket


def range_facts(pool, start, end):
    return [
        fact
        for fact in pool
        if fact["date"] is not None and start <= fact["date"] <= end
    ]


def eval_at_bucket(name, bucket, bucket_type, pool):
    metric = ALL_METRICS[name]
    aggregation = metric["aggregation"]
    if aggregation == "cumulative":
        start, end = cumulative_window(bucket, bucket_type, metric["window"])
        return metric_on_facts(metric["base"]["metric"], range_facts(pool, start, end))
    if aggregation == "prior_period":
        shifted = prior_bucket(bucket, bucket_type, metric["offset"])
        if shifted is None:
            return None
        return eval_at_bucket(metric["base"]["metric"], shifted, bucket_type, pool)
    if aggregation == "derived":
        return expression_value(
            metric["expression"],
            lambda ref: eval_at_bucket(ref, bucket, bucket_type, pool),
        )
    end = bucket_last_day(bucket, bucket_type)
    return metric_on_facts(name, range_facts(pool, bucket, end))


def filtered_facts(facts, plan, use_period):
    period = plan.get("period") if use_period else None
    start = date.fromisoformat(period["start"]) if period else None
    end = date.fromisoformat(period["end_exclusive"]) if period else None
    result = []
    for fact in facts:
        if period and (fact["date"] is None or not (start <= fact["date"] < end)):
            continue
        if all(
            matches_filter(fact, condition) for condition in plan.get("filters", [])
        ):
            result.append(fact)
    return result


def evaluate_nonwindow(facts, plan):
    selected = filtered_facts(facts, plan, True)
    group_by = plan["group_by"]
    if not group_by:
        groups = {(): selected}
    else:
        groups = defaultdict(list)
        for fact in selected:
            key = tuple(dimension_value(fact, name) for name in group_by)
            groups[key].append(fact)
    rows = []
    for key in sorted(
        groups, key=lambda item: tuple(dimension_sort_key(v) for v in item)
    ):
        entry = {}
        for name, value in zip(group_by, key):
            entry[name] = render_dimension(value)
        group_facts = groups[key]
        for name in plan["metrics"]:
            entry[name] = render_value(
                metric_on_facts(name, group_facts), output_kind(name)
            )
        rows.append(entry)
    return rows


def period_buckets(period_spec, bucket_type):
    current = date.fromisoformat(period_spec["start"])
    end = date.fromisoformat(period_spec["end_exclusive"])
    buckets = []
    while current < end:
        buckets.append(current)
        current = shift_bucket(current, bucket_type, 1)
    return buckets


def evaluate_windowed(facts, plan):
    group_by = plan["group_by"]
    time_keys = [name for name in group_by if name in TIME_BUCKETS]
    assert len(time_keys) == 1
    time_key = time_keys[0]
    bucket_type = time_key
    other_keys = [name for name in group_by if name != time_key]
    buckets = period_buckets(plan["period"], bucket_type)
    base = filtered_facts(facts, plan, False)
    starts = [
        earliest_needed(name, bucket, bucket_type)
        for bucket in buckets
        for name in plan["metrics"]
    ]
    starts = [start for start in starts if start is not None]
    start = min(starts) if starts else (buckets[0] if buckets else date.min)
    end = date.fromisoformat(plan["period"]["end_exclusive"])
    if other_keys:
        combos = set()
        for fact in base:
            if fact["date"] is None or not (start <= fact["date"] < end):
                continue
            combos.add(tuple(dimension_value(fact, name) for name in other_keys))
        combos = sorted(
            combos,
            key=lambda combo: tuple(dimension_sort_key(value) for value in combo),
        )
    else:
        combos = [()]
    if not combos:
        return []
    pools = []
    for combo in combos:
        if other_keys:
            pool = [
                fact
                for fact in base
                if all(
                    dimension_value(fact, name) == value
                    for name, value in zip(other_keys, combo)
                )
            ]
        else:
            pool = base
        pools.append((combo, pool))
    rows = []
    for bucket in buckets:
        for combo, pool in pools:
            values_by_dim = dict(zip(other_keys, combo))
            values_by_dim[time_key] = bucket
            key = tuple(values_by_dim[name] for name in group_by)
            entry = {name: render_dimension(values_by_dim[name]) for name in group_by}
            for name in plan["metrics"]:
                value = eval_at_bucket(name, bucket, bucket_type, pool)
                entry[name] = render_value(value, output_kind(name))
            rows.append((key, entry))
    rows.sort(key=lambda item: tuple(dimension_sort_key(value) for value in item[0]))
    return [entry for _, entry in rows]


def evaluate_plan(workspace, plan):
    windowed = any(is_windowed(name) for name in plan["metrics"])
    if windowed:
        rows = evaluate_windowed(FACTS[workspace], plan)
    else:
        rows = evaluate_nonwindow(FACTS[workspace], plan)
    return {
        "workspace": workspace,
        "plan": plan,
        "expected": rows,
        "warnings": [] if rows else ["EMPTY_POPULATION"],
    }


def period(start, end_exclusive):
    return {"start": start, "end_exclusive": end_exclusive, "timezone": "UTC"}


def where(dimension, op, value=None):
    condition = {"dimension": dimension, "op": op}
    if op not in ("is_null", "not_null"):
        condition["value"] = value
    return condition


def make_plan(metrics, group_by, period_spec=None, filters=None):
    plan = {"metrics": metrics, "group_by": group_by, "grouping": "detail"}
    if filters:
        plan["filters"] = filters
    if period_spec is not None:
        plan["period"] = period_spec
    return plan


EXISTING_LIST = list(EXISTING)
EXTRA_LIST = list(EXTRA)
NONWINDOW_EXTRA = ["paid_ratio", "paid_per_order", "paid_to_sales", "sales_value", "sales_plus_paid"]
NONWINDOW_METRICS = EXISTING_LIST + NONWINDOW_EXTRA


def allowed_metrics(bucket):
    return [name for name in ALL_METRICS if allowed_in_bucket(name, bucket)]


rng = random.Random(SEED)
accounts, orders = fixture(rng)
FACTS = build_facts(orders, accounts)
cases = []


def add_case(workspace, plan):
    # A request holds at most 12 metrics.
    if len(plan["metrics"]) > 12:
        for start in range(0, len(plan["metrics"]), 12):
            add_case(workspace, {**plan, "metrics": plan["metrics"][start : start + 12]})
        return
    assert plan["grouping"] == "detail"
    windowed = any(is_windowed(name) for name in plan["metrics"])
    if windowed:
        assert plan.get("period") is not None
        time_keys = [name for name in plan["group_by"] if name in TIME_BUCKETS]
        assert len(time_keys) == 1 and "time" not in plan["group_by"]
        bucket_type = time_keys[0]
        assert all(allowed_in_bucket(name, bucket_type) for name in plan["metrics"])
        start = date.fromisoformat(plan["period"]["start"])
        end = date.fromisoformat(plan["period"]["end_exclusive"])
        assert bucket_start(start, bucket_type) == start
        assert bucket_start(end, bucket_type) == end and start < end
    else:
        assert not any(is_windowed(name) for name in plan["metrics"])
    case = evaluate_plan(workspace, plan)
    assert len(case["expected"]) <= 900
    cases.append(case)


P_ALL = period("2023-01-01", "2025-01-01")
P_MONTH_CROSS = period("2023-11-01", "2024-04-01")
P_DAY_CROSS = period("2023-12-30", "2024-01-04")
P_DAY_LEAP = period("2024-02-27", "2024-03-03")
P_DAY_TRAIL = period("2024-02-25", "2024-03-03")
P_WEEK_CROSS = period("2023-12-25", "2024-02-05")
P_QUARTER_CROSS = period("2023-10-01", "2024-10-01")
P_YEAR_CROSS = period("2023-01-01", "2025-01-01")

for workspace in SPACES:
    add_case(workspace, make_plan(NONWINDOW_METRICS, [], P_ALL))
    add_case(workspace, make_plan(NONWINDOW_METRICS, []))

add_case(
    "cedar", make_plan(["orders", "sales", "paid_ratio", "average", "per_unit"], [], period("2022-01-01",
    "2022-02-01"))
)
add_case("cedar", make_plan(["orders", "sales"], ["month"], period("2022-01-01", "2022-02-01")))
add_case(
    "CEDAR", make_plan(["orders", "sales", "paid_ratio"], ["month"], period("2024-05-01", "2024-06-01"),
    [where("status", "eq", "paid")])
)
add_case(
    "東京", make_plan(["orders", "sales"], ["month", "region"], period("2026-01-01", "2026-04-01"),
    [where("status", "eq", "paid")])
)

GENERIC = [
    "orders", "clients", "sales", "paid", "average", "lowest", "highest", "per_unit", "units", "mean_units",
    "paid_ratio", "paid_per_order", "sales_value", "sales_plus_paid",
]
MONTH_METRICS = [
    "orders", "sales", "units", "per_unit", "paid_ratio", "paid_per_order", "paid_to_sales", "average",
    "lowest", "highest", "sales_value", "sales_plus_paid",
]
for workspace in SPACES:
    add_case(workspace, make_plan(GENERIC, ["region"], P_ALL))
    add_case(workspace, make_plan(GENERIC, ["status"], P_ALL))
    add_case(
        workspace, make_plan(["orders", "clients", "sales", "units", "paid_ratio", "sales_plus_paid"],
        ["account"], P_ALL)
    )
    add_case(workspace, make_plan(["orders", "sales", "paid_ratio", "paid_to_sales"], ["time"]))
    add_case(workspace, make_plan(MONTH_METRICS, ["month"]))
    add_case(
        workspace, make_plan(["orders", "sales", "units", "per_unit", "paid_ratio", "paid_to_sales", "lowest",
        "highest"], ["day"], period("2024-02-01", "2024-03-01"))
    )
    add_case(
        workspace, make_plan(["orders", "clients", "sales", "paid_ratio", "sales_plus_paid"], ["quarter"],
        P_ALL)
    )
    add_case(
        workspace, make_plan(["orders", "clients", "sales", "average", "mean_units", "lowest"], ["year"],
        P_ALL)
    )

add_case("cedar", make_plan(["orders", "sales"], ["day"]))
add_case("cedar", make_plan(["orders", "sales", "paid_ratio", "sales_plus_paid"], ["month", "region"], P_ALL))
add_case("cedar", make_plan(["orders", "sales", "paid_ratio"], ["region", "status"], P_ALL))
add_case("CEDAR", make_plan(["orders", "sales", "paid_ratio"], ["region", "status"], P_ALL))
add_case("東京", make_plan(["orders", "sales"], ["status", "account"], P_ALL))
add_case("cedar", make_plan(["orders", "sales", "paid_ratio", "sales_plus_paid"], ["region", "month"], P_ALL))

add_case(
    "cedar", make_plan(["orders", "sales", "paid_ratio", "paid_per_order"], ["month"], P_ALL, [where("status",
    "eq", "paid")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "paid_ratio"], ["region", "status"], P_ALL, [where("status", "neq",
    "void")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "clients", "paid_ratio", "paid_to_sales"], ["month", "region"],
    P_ALL, [where("region", "eq", "West")])
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "paid_ratio"], ["status"], P_ALL, [where("region", "is_null")])
)
add_case("東京", make_plan(["orders", "clients", "sales"], ["account"], P_ALL, [where("region", "not_null")]))
add_case(
    "cedar", make_plan(["orders", "units", "mean_units", "per_unit", "sales"], ["month"], P_ALL,
    [where("quantity", "gte", "0")])
)
add_case(
    "cedar", make_plan(["orders", "units", "per_unit", "sales"], ["month"], P_ALL, [where("quantity", "lt",
    "0")])
)
add_case(
    "cedar", make_plan(["orders", "units", "paid_per_order"], ["status"], P_ALL, [where("quantity",
    "not_null")])
)
add_case(
    "cedar", make_plan(["orders", "units", "paid_per_order", "sales"], ["status"], P_ALL, [where("quantity",
    "is_null")])
)
add_case(
    "cedar", make_plan(["orders", "units", "per_unit"], ["status"], P_ALL, [where("quantity", "eq", "0")])
)

for workspace in SPACES:
    add_case(workspace, make_plan(NONWINDOW_METRICS, ["month"], period("2024-01-01", "2024-06-01")))
add_case(
    "cedar", make_plan(["sales", "sales_plus_paid", "paid_ratio", "paid_to_sales", "per_unit", "units",
    "mean_units"], ["month"], period("2023-03-01", "2023-06-01"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "units", "average", "per_unit", "paid_ratio", "paid_per_order",
    "sales_value"], [], period("2024-01-01", "2024-02-01"), [where("quantity", "gte", "9007199254740993")])
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "units", "average", "per_unit", "paid_ratio", "paid_per_order",
    "paid_to_sales", "sales_value"], ["month"], period("2024-03-01", "2024-04-01"), [where("status", "eq",
    "paid")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "units", "per_unit", "mean_units", "lowest", "highest", "average",
    "sales_value"], [], period("2024-04-01", "2024-05-01"))
)
add_case(
    "cedar", make_plan(["sales", "units", "per_unit", "paid_ratio", "paid_to_sales", "paid_per_order",
    "sales_value"], [], period("2024-07-01", "2024-08-01"))
)
add_case(
    "CEDAR", make_plan(["sales", "units", "per_unit", "paid_ratio", "paid_to_sales", "paid_per_order",
    "sales_value"], [], period("2024-08-01", "2024-09-01"))
)
add_case(
    "東京", make_plan(["sales", "units", "per_unit", "paid_ratio", "paid_to_sales", "paid_per_order",
    "sales_value"], [], period("2024-09-01", "2024-10-01"))
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "paid", "average", "lowest", "highest", "units", "mean_units",
    "per_unit", "paid_ratio", "paid_to_sales", "paid_per_order", "sales_plus_paid"], [], period("2023-04-01",
    "2023-05-01"))
)

MONTH_REGION = [
    "orders", "sales", "clients", "sales_mtd", "sales_qtd", "sales_ytd", "sales_t3", "sales_t7",
    "prior_sales_bucket", "prior_sales_year", "prior_sales_mtd_year", "paid_ratio", "sales_growth",
]
for workspace in SPACES:
    add_case(workspace, make_plan(allowed_metrics("month"), ["month"], P_MONTH_CROSS))
    add_case(workspace, make_plan(MONTH_REGION, ["month", "region"], P_MONTH_CROSS))
add_case(
    "cedar", make_plan(["orders", "sales", "clients", "sales_t3", "prior_sales_bucket", "paid_ratio",
    "sales_growth"], ["month", "status"], P_MONTH_CROSS)
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "sales_mtd", "sales_ytd", "paid_ratio", "growth_margin"],
    ["status", "month"], P_MONTH_CROSS)
)
add_case(
    "東京", make_plan(["orders", "sales", "sales_t7", "prior_clients_year", "paid_ratio", "sales_growth"],
    ["month", "account"], P_MONTH_CROSS)
)
add_case(
    "cedar", make_plan(["orders", "sales", "clients", "sales_t3", "paid_ratio", "sales_growth"], ["region",
    "month"], period("2024-01-01", "2024-04-01"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_mtd", "sales_t3", "prior_sales_bucket", "paid_ratio",
    "sales_growth"], ["month", "region"], P_MONTH_CROSS, [where("status", "eq", "paid")])
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "clients", "sales_ytd", "prior_clients_bucket", "paid_ratio",
    "paid_per_order"], ["month", "status"], P_MONTH_CROSS, [where("region", "eq", "West")])
)
add_case(
    "東京", make_plan(["orders", "units", "mean_units", "per_unit", "sales", "sales_t3", "prior_sales_bucket",
    "sales_growth"], ["month", "region"], P_MONTH_CROSS, [where("quantity", "gte", "0")])
)
add_case(
    "cedar", make_plan(["orders", "units", "per_unit", "sales", "sales_t7", "paid_ratio"], ["month"],
    P_MONTH_CROSS, [where("quantity", "lt", "0")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "clients", "sales_mtd", "prior_sales_mtd_year", "sales_growth"],
    ["month"], P_MONTH_CROSS, [where("region", "is_null")])
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "sales_t3", "paid_ratio"], ["month", "status"], P_MONTH_CROSS,
    [where("quantity", "not_null"), where("region", "not_null")])
)
add_case(
    "東京", make_plan(["orders", "sales", "paid_ratio", "paid_per_order", "sales_growth"], ["month"],
    P_MONTH_CROSS, [where("status", "neq", "void")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_mtd", "sales_qtd", "sales_ytd", "prior_sales_bucket",
    "prior_sales_year", "prior_sales_mtd_year", "paid_ratio", "sales_growth"], ["month", "region"],
    period("2024-02-01", "2024-03-01"))
)
add_case("cedar", make_plan(allowed_metrics("month"), ["month"], period("2023-12-01", "2024-02-01")))
add_case(
    "CEDAR", make_plan(["orders", "sales", "clients", "sales_mtd", "sales_t7", "prior_clients_bucket",
    "paid_ratio", "sales_growth"], ["month", "account"], period("2024-01-01", "2024-07-01"))
)
add_case("東京", make_plan(allowed_metrics("month"), ["month"], period("2023-03-01", "2023-07-01")))
add_case("cedar", make_plan(allowed_metrics("month"), ["month"], period("2023-03-01", "2023-07-01")))
add_case(
    "cedar", make_plan(["orders", "sales", "sales_mtd", "prior_sales_bucket", "sales_growth", "growth_margin",
    "paid_ratio"], ["month", "status"], period("2023-04-01", "2023-05-01"))
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "sales_mtd", "paid_ratio", "sales_growth"], ["month"],
    period("2024-05-01", "2024-06-01"), [where("status", "eq", "paid")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_mtd", "prior_sales_bucket", "paid_ratio", "sales_growth"],
    ["month"], period("2026-01-01", "2026-04-01"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_mtd", "prior_sales_bucket", "paid_ratio", "sales_growth"],
    ["month", "region"], period("2026-01-01", "2026-04-01"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_t3", "paid_ratio"], ["month"], period("2024-01-01",
    "2024-04-01"), [where("region", "eq", "nowhere")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_t3", "paid_ratio"], ["month", "status"],
    period("2024-01-01", "2024-04-01"), [where("region", "eq", "nowhere")])
)

for workspace in SPACES:
    add_case(workspace, make_plan(allowed_metrics("day"), ["day"], P_DAY_CROSS))
add_case("cedar", make_plan(allowed_metrics("day"), ["day"], P_DAY_LEAP))
add_case(
    "CEDAR", make_plan(["orders", "sales", "sales_mtd", "sales_qtd", "sales_ytd", "sales_t7",
    "prior_sales_bucket", "prior_sales_year", "prior_orders_year", "prior_clients_year",
    "prior_sales_mtd_year", "paid_ratio", "sales_growth"], ["day"], P_DAY_LEAP)
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_mtd", "sales_t3", "prior_sales_bucket", "prior_sales_year",
    "paid_ratio", "sales_growth"], ["day", "region"], P_DAY_LEAP)
)
add_case(
    "東京", make_plan(["orders", "sales", "sales_mtd", "prior_sales_mtd_year", "sales_growth"], ["region",
    "day"], P_DAY_LEAP)
)
add_case(
    "cedar", make_plan(["orders", "sales", "units", "sales_mtd", "sales_t3", "prior_sales_bucket",
    "paid_ratio", "sales_growth"], ["day", "status"], period("2024-01-01", "2024-01-08"), [where("quantity",
    "gte", "0")])
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "sales_mtd", "sales_t7", "prior_sales_bucket", "paid_ratio"],
    ["day"], period("2024-01-01", "2024-01-08"), [where("status", "eq", "paid"), where("region", "not_null")])
)
add_case(
    "東京", make_plan(["orders", "sales", "sales_mtd", "paid_ratio", "sales_growth"], ["day", "region"],
    period("2024-01-01", "2024-01-08"), [where("quantity", "lt", "0")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_t3", "sales_t7", "prior_sales_bucket",
    "prior_orders_bucket", "prior_clients_bucket", "sales_mtd", "sales_ytd", "prior_sales_mtd_year",
    "sales_growth", "growth_margin", "paid_ratio"], ["day"], P_DAY_TRAIL)
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_mtd", "prior_sales_year", "paid_ratio", "sales_growth"],
    ["day"], period("2026-01-01", "2026-01-04"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_mtd", "prior_sales_year", "paid_ratio", "sales_growth"],
    ["day", "region"], period("2026-01-01", "2026-01-04"))
)

WEEK_REGION = [
    "orders", "sales", "clients", "sales_t3", "sales_t7", "orders_t7", "clients_t7", "average_t3",
    "lowest_t7", "paid_ratio_t3", "prior_sales_bucket", "paid_ratio", "sales_growth",
]
for workspace in SPACES:
    add_case(workspace, make_plan(allowed_metrics("week"), ["week"], P_WEEK_CROSS))
    add_case(workspace, make_plan(WEEK_REGION, ["week", "region"], P_WEEK_CROSS))
add_case(
    "cedar", make_plan(["orders", "sales", "sales_t3", "prior_sales_bucket", "paid_ratio", "sales_growth"],
    ["week", "status"], P_WEEK_CROSS, [where("status", "eq", "paid")])
)
add_case(
    "CEDAR", make_plan(["orders", "sales", "clients", "clients_t7", "paid_ratio_t3", "prior_clients_bucket"],
    ["week", "account"], P_WEEK_CROSS, [where("region", "eq", "West")])
)
add_case(
    "東京", make_plan(["orders", "units", "mean_units", "per_unit", "sales", "sales_t7", "paid_ratio",
    "sales_growth"], ["week"], P_WEEK_CROSS, [where("quantity", "gte", "0")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_t3", "prior_sales_bucket", "paid_ratio", "sales_growth"],
    ["week", "region"], P_WEEK_CROSS, [where("quantity", "lt", "0")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_t7", "prior_sales_bucket", "paid_ratio", "sales_growth"],
    ["week"], period("2026-01-05", "2026-02-02"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_t7", "prior_sales_bucket", "paid_ratio", "sales_growth"],
    ["week", "region"], period("2026-01-05", "2026-02-02"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_t3", "paid_ratio"], ["week"], P_WEEK_CROSS, [where("region",
    "eq", "nowhere")])
)

QUARTER_REGION = [
    "orders", "sales", "clients", "sales_qtd", "sales_ytd", "sales_t3", "prior_sales_bucket",
    "prior_sales_year", "paid_ratio", "sales_growth", "growth_margin",
]
for workspace in SPACES:
    add_case(workspace, make_plan(allowed_metrics("quarter"), ["quarter"], P_QUARTER_CROSS))
add_case("cedar", make_plan(QUARTER_REGION, ["quarter", "region"], P_QUARTER_CROSS))
add_case(
    "CEDAR", make_plan(["orders", "sales", "sales_qtd", "prior_sales_bucket", "paid_ratio", "paid_per_order",
    "sales_growth"], ["quarter", "status"], P_QUARTER_CROSS, [where("status", "neq", "void")])
)
add_case(
    "東京", make_plan(["orders", "sales", "clients", "sales_qtd", "sales_ytd", "prior_clients_year",
    "paid_ratio", "sales_growth"], ["quarter"], P_QUARTER_CROSS, [where("region", "eq", "West")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_qtd", "prior_sales_bucket", "paid_ratio", "sales_growth"],
    ["quarter"], period("2026-01-01", "2026-10-01"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_qtd", "prior_sales_bucket", "paid_ratio", "sales_growth"],
    ["quarter", "region"], period("2026-01-01", "2026-10-01"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "clients", "sales_qtd", "sales_ytd", "sales_t3", "sales_t7",
    "prior_sales_year", "prior_orders_year", "prior_clients_year", "sales_growth", "growth_margin",
    "paid_ratio", "sales_value"], ["quarter"], period("2023-01-01", "2024-01-01"))
)

YEAR_REGION = [
    "orders", "sales", "clients", "sales_ytd", "orders_ytd", "clients_ytd", "average_ytd", "lowest_ytd",
    "paid_ratio_ytd", "sales_t3", "prior_sales_bucket", "prior_sales_year", "paid_ratio", "sales_growth",
]
for workspace in SPACES:
    add_case(workspace, make_plan(allowed_metrics("year"), ["year"], P_YEAR_CROSS))
add_case("cedar", make_plan(YEAR_REGION, ["year", "region"], P_YEAR_CROSS))
add_case(
    "CEDAR", make_plan(["orders", "sales", "clients", "sales_ytd", "prior_clients_year", "paid_ratio_ytd",
    "sales_growth"], ["year", "status"], P_YEAR_CROSS, [where("quantity", "not_null")])
)
add_case(
    "東京", make_plan(["orders", "sales", "paid_ratio", "sales_ytd", "prior_sales_year", "growth_margin"],
    ["year"], P_YEAR_CROSS, [where("status", "eq", "paid")])
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_ytd", "prior_sales_year", "paid_ratio", "sales_growth"],
    ["year"], period("2026-01-01", "2028-01-01"))
)
add_case(
    "cedar", make_plan(["orders", "sales", "sales_ytd", "prior_sales_year", "paid_ratio", "sales_growth"],
    ["year", "region"], period("2026-01-01", "2028-01-01"))
)

assert len(cases) >= 90
assert all(len(case["expected"]) <= 900 for case in cases)
print(
    json.dumps(
        {
            "seed": SEED,
            "orders": orders,
            "accounts": accounts,
            "dimensions": DIMENSIONS,
            "metrics": EXTRA,
            "cases": cases,
        },
        allow_nan=False,
    )
)
