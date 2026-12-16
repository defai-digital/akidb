# Licensed under the Apache License, Version 2.0.
"""Full-scale decimal fixtures and expectations, independent of DuckDB and JS."""
import json
from decimal import Decimal, ROUND_HALF_EVEN, getcontext

getcontext().prec = 160


def divide(a, b):
    if a is None or not b:
        return None
    value = (a / b).quantize(Decimal("1e-8"), rounding=ROUND_HALF_EVEN)
    return format(value or Decimal(0), ".8f")


def fixture(scale):
    def text(value):
        return None if value is None else format(value, f".{scale}f")

    # Cancel pairs before the next addition so DECIMAL(38,38) sums fit.
    tiny = Decimal(1).scaleb(-scale)
    largest, half = 1 - tiny, Decimal("0.5")
    rows = [(".50", -largest, largest, 7), ("0.50", largest, -largest, -9),
            ("-.50", -tiny, 3 * tiny, 7), ("-0.50", tiny, -3 * tiny, 7),
            ("C", Decimal(0), Decimal(0), 10), ("D", None, tiny, 6),
            ("Z", half, half, 1), ("Y", -half, -half, -1), ("F", 2 * tiny, None, 0)]

    def measures(group):
        xs = [r[1] for r in group if r[1] is not None]
        ys = [r[2] for r in group if r[2] is not None]
        x, y, q = sum(xs) if xs else None, sum(ys) if ys else None, sum(r[3] for r in group)
        return dict(n=str(len(group)), dx=str(len(set(xs))), lo=text(min(xs, default=None)),
                    hi=text(max(xs, default=None)), total=text(x), mean=divide(x, len(xs)),
                    xy=divide(x, y), yx=divide(y, x), xq=divide(x, q), qx=divide(q, x))

    ordered = sorted(rows, key=lambda r: (r[1] is None, r[1]))
    ranks = {}
    for name, key in [("mean", lambda r: r[1]), ("qx", lambda r: r[3] / r[1] if r[1] else None)]:
        ranked = sorted(rows, key=lambda r: (key(r) is None, -(key(r) or 0), r[0]))
        ranks[name] = [{"label": r[0], name: measures([r])[name]} for r in ranked]
    return dict(inputs=[[label, text(x), text(y), str(q)] for label, x, y, q in rows],
                total=[measures(rows)], groups=[dict(x=text(r[1]), **measures([r])) for r in ordered],
                labels=sorted(r[0] for r in rows), ranks=ranks)


print(json.dumps([fixture(scale) for scale in range(1, 39)]))
