# Licensed under the Apache License, Version 2.0.
"""Independent, deterministic checks using only the Python standard library."""

from datetime import datetime, timedelta, timezone
from decimal import Decimal, localcontext
from fractions import Fraction
from itertools import combinations, groupby
from math import atan, cos, exp, lgamma, pi, sqrt
import json
import random
import statistics as stats


def periods():
    # Kathmandu uses a fixed +05:45 in 2024. Generate local labels, send UTC instants.
    zone = timezone(timedelta(minutes=345))
    start = datetime(2024, 2, 1, tzinfo=zone)
    events, rows, cells = [], [], []
    for i in range(46):
        day = start + timedelta(days=i)
        eligible = []
        for j in range(0 if i == 10 else 3):
            value = None if i == 1 or (i + j) % 11 == 5 else (i + j) % 4
            total = 0 if i == 30 else i % 5 + 4
            stamp = (day + timedelta(hours=j * 10)).astimezone(timezone.utc).isoformat()
            events.append(dict(at=stamp, numerator=value, denominator=total))
            if value is not None:
                eligible.append((value, total))
        a, b = sum(x for x, _ in eligible), sum(y for _, y in eligible)
        cells.append((a, b))
        value = a / b if b else None
        old = rows[i - 7]["value"] if i >= 7 else None
        delta = float(Fraction(a, b) - Fraction(*cells[i - 7])) if None not in (value, old) else None
        relative = delta / old if delta is not None and old else None
        window = cells[-4:]
        average = None
        if len(window) == 4 and all(y for _, y in window):
            average = sum(x for x, _ in window) / sum(y for _, y in window)
        rows.append(dict(period=day.date().isoformat(), value=value, previous=old, n=len(eligible),
                         difference=delta, relative_change=relative, moving_average=average))
    request = dict(start=start.date().isoformat(), end_exclusive=(day + timedelta(days=1)).date().isoformat(),
                   bucket="day", timezone="Asia/Kathmandu", window=4, lag=7, aggregation="ratio_of_sums",
                   observations=events[::-1])
    return dict(request=request, rows=rows)


def seasonal():
    seed = 20261216
    rng = random.Random(seed)
    cycle = [140, 440, 160, 685, 720, 155, 610]

    def observation(i):
        return cycle[i % 7] + sum(rng.randrange(12) for _ in range(12)) - 66

    baseline = [observation(i) if i % 37 else None for i in range(1123)]
    changes = [(250, 1), (821, -1), (1350, 1), (2071, -1), (3105, -1), (3700, 1)]
    injected = {i: 1 if i % 2 else -1 for i in range(50, 4000, 137)}
    for start, sign in changes:
        injected.update({i: sign for i in range(start, start + 12)})
    values = [None if i % 53 == 0 and i not in injected
              else observation(len(baseline) + i) + 68 * injected.get(i, 0) for i in range(4000)]

    phases = []
    for phase in range(7):
        sample = [x for x in baseline[phase::7] if x is not None]
        center = stats.median(sample)
        mad = stats.median(abs(x - center) for x in sample)
        phases.append(dict(phase=phase, median=center, mad=mad, n=len(sample)))

    spikes, directions, transitions = [], [], []
    factor = stats.NormalDist().inv_cdf(0.75)
    for i, value in enumerate(values):
        model = phases[(len(baseline) + i) % 7]
        score = factor * (value - model["median"]) / model["mad"] if value is not None else 0
        if abs(score) > 3.5:
            spikes.append(i)
        directions.append("up" if score > 2 else "down" if score < -2 else None)
    for direction, group in groupby(range(len(directions)), key=directions.__getitem__):
        run = list(group)
        if direction and len(run) >= 3:
            transitions.append(dict(start=run[0], confirmed_at=run[2], direction=direction))

    return dict(seed=seed, request=dict(baseline=baseline, values=values, season_length=7),
                phases=phases, spikes=spikes, transitions=transitions, affected=sorted(injected),
                changes=[dict(start=i, direction="up" if sign == 1 else "down") for i, sign in changes])


def attribution():
    rng = random.Random(230)
    rows, differences = [], []
    with localcontext() as context:
        context.prec = 90
        before, after = Decimal(0), Decimal(0)
        for i in range(360):
            a = Decimal(rng.randint(-(10**31), 10**31)).scaleb(-8)
            b = a + Decimal(rng.randint(-10000, 10000)).scaleb(-8)
            before += a
            after += b
            rows.append(dict(key=[str(i // 9), str(i % 9)], before=format(a, "f"), after=format(b, "f")))
            differences.append(format(b - a, "f"))
        return dict(request=dict(aggregation="sum", dimensions=["agent", "model"], scale=8,
                                 rows=rows, before_total=format(before, "f"), after_total=format(after, "f")),
                    difference=format(after - before, "f"), contributions=differences)


def correlations():
    rng = random.Random(229)
    for i in range(32):
        x = [rng.randint(-30, 30) if rng.random() > 0.1 else None for _ in range(80)]
        y = [rng.randint(-8, 8) if rng.random() > 0.15 else None for _ in x]
        a, b = zip(*[(u, v) for u, v in zip(x, y) if u is not None and v is not None])

        def ranks(sample):
            return [1 + sum(y < z for y in sample) + (sample.count(z) - 1) / 2 for z in sample]

        def pearson(left, right):
            if hasattr(stats, "correlation"):
                return stats.correlation(left, right)
            # Compatibility with Python 3.8 and 3.9.
            m = len(left)
            cross = m * sum(u * v for u, v in zip(left, right)) - sum(left) * sum(right)
            return cross / sqrt((m * sum(u*u for u in left) - sum(left)**2)
                                * (m * sum(v*v for v in right) - sum(right)**2))

        yield dict(x=x, y=y, n=len(a), pearson=pearson(a, b), spearman=pearson(ranks(a), ranks(b)))


def probability(degrees):
    # Substitute t = sqrt(df) * tan(theta) in the Student density and integrate
    # with Simpson quadrature. Independent of the SDK's beta continued fraction.
    scale = 2 * exp(lgamma((degrees + 1) / 2) - lgamma(degrees / 2)) / sqrt(pi)

    def tail(t):
        theta = atan(abs(t) / sqrt(degrees))
        steps = 32
        step = (pi / 2 - theta) / steps

        def f(i):
            return max(0.0, cos(theta + step * i)) ** (degrees - 1)

        total = (f(0) + f(steps)) / 2 + sum(f(i) for i in range(1, steps))
        previous = 0
        for _ in range(12):
            steps *= 2
            step /= 2
            midpoints = sum(f(i) for i in range(1, steps, 2))
            area = scale * step * (2 * total + 4 * midpoints) / 3
            if abs(area - previous) < 3e-13 * max(1e-5, area):
                return area
            total += midpoints
            previous = area
        raise ValueError("Student quadrature failed to converge")

    return tail


def comparisons():
    rng = random.Random(228)
    for confidence, samples in [
        (0.5, [[1, 7], [2, 2, 2]]),
        (0.95, [[2, None, 4, 6], [1, 2, 4, 15]]),
        (0.95, [[2, 3, 4, 5, 6], [5, 6, 7, 8, 11], [12, 14, 15, None, 17]]),
        (0.9999, [[rng.randint(0, 10) for _ in range(n)] for n in [5, 9, 17, 31]]),
        (0.9, [[rng.randint(-25, 25) for _ in range(n)] for n in [60, 130, 905]]),
    ]:
        groups = [dict(name=str(i), values=s) for i, s in enumerate(samples)]
        pairs = list(combinations([[x for x in s if x is not None] for s in samples], 2))
        risk = (1 - confidence) / len(pairs)
        contrasts = []
        for a, b in pairs:
            difference = stats.mean(a) - stats.mean(b)
            v1 = stats.variance(a) / len(a)
            v2 = stats.variance(b) / len(b)
            se = sqrt(v1 + v2)
            df = (v1 + v2)**2 / (v1**2 / (len(a) - 1) + v2**2 / (len(b) - 1))
            tail = probability(df)
            p = tail(difference / se)
            lo, hi = 0, 100
            assert tail(hi) < risk
            for _ in range(46):
                z = (lo + hi) / 2
                if tail(z) > risk:
                    lo = z
                else:
                    hi = z
            contrasts.append(dict(difference=difference, standard_error=se, degrees_of_freedom=df,
                                  p_value=p, p_adjusted=min(1, len(pairs) * p),
                                  confidence_interval=[difference - hi * se, difference + hi * se]))
        yield dict(request=dict(design="independent", confidence=confidence, groups=groups), contrasts=contrasts)


def trends():
    rng = random.Random(20240617)
    pattern = (0, 1, -1, 2, -2, 1)
    for k in range(24):
        season = k % 6 + 1
        baseline = 5 * season + 1 + (k * 5) % 9
        length = rng.randint(7 * season + 4, 100)
        flat = k in (0, 11, 19)
        if flat:
            values = [rng.randint(-5, 5)] * length
        else:
            linear = rng.choice((-3, -2, -1, 1, 2, 3))
            bend = rng.choice((-2, -1, 1, 2))
            values = [(linear * i + bend * max(0, i - length // 2)) // 10
                      + 5 * pattern[(baseline + i) % season] + rng.randint(-2, 2) for i in range(length)]
        for phase in range(season):
            positions = [i for i in range(length) if (baseline + i) % season == phase]
            for i in rng.sample(positions, rng.randint(1, 2)):
                values[i] = None
        if not flat:
            available = [i for i, value in enumerate(values) if value is not None]
            for i in rng.sample(available, rng.randint(1, 2)):
                values[i] += rng.choice((-30, -25, 25, 30))
        groups = [[] for _ in range(season)]
        for i, value in enumerate(values):
            if value is not None:
                groups[(baseline + i) % season].append((i, value))
        slopes = [Fraction(b - a, j - i) for group in groups for (i, a), (j, b) in combinations(group, 2)]
        yield dict(values=values, baseline=baseline, samples=list(map(len, groups)),
                   pairs=len(slopes), slope=float(stats.median(slopes)))


def nested_ratios():
    rng = random.Random(147)
    SCALE = 100_000_000

    def pair(n, d):
        return dict(numerator=str(n), denominator=str(d))

    def fmt(q):
        if q == 0:
            return "0.00000000"
        sign = "-" if q < 0 else ""
        q = abs(q)
        return f"{sign}{q // SCALE}.{q % SCALE:08d}"

    fixtures = []
    while len(fixtures) < 40:
        idx = len(fixtures)
        n = rng.randint(3, 11)
        keys = [[f"k{j + 1:02d}"] for j in range(n)]
        vals, rows = [], []
        pn0 = pd0 = pn1 = pd1 = 0
        for key in keys:
            if idx % 6 == 0 and vals:
                n0, d0, n1, d1 = vals[0]
            else:
                unit = 10 ** rng.randint(0, 3)
                n0 = (0 if rng.random() < 0.08 else rng.randint(-900, 1100)) * unit
                n1 = (0 if rng.random() < 0.08 else rng.randint(-900, 1100)) * unit
                d0, d1 = rng.randint(1, 97), rng.randint(1, 97)
            pn0, pd0, pn1, pd1 = pn0 + n0, pd0 + d0, pn1 + n1, pd1 + d1
            vals.append((n0, d0, n1, d1))
            rows.append(dict(key=key, before=pair(n0, d0), after=pair(n1, d1)))
        # The sibling is outside the selected path but still contributes
        # to both global weights. A local ratio would have different units.
        gn0, gd0 = pn0 + rng.randint(-900, 900), pd0 + rng.randint(1, 150)
        gn1, gd1 = pn1 + rng.randint(-900, 900), pd1 + rng.randint(1, 150)
        contribs = [((n1 - n0) * (Fraction(1, gd0) + Fraction(1, gd1))
                     - (d1 - d0) * Fraction(gn0 + gn1, gd0 * gd1)) / 2
                    for n0, d0, n1, d1 in vals]
        total = sum(contribs, Fraction(0))
        if total == 0:
            continue
        xs = [c * SCALE for c in contribs]
        qs = [round(x) for x in xs]
        rs = [x - q for x, q in zip(xs, qs)]
        st = total * SCALE
        lo = st.numerator // st.denominator
        hi = -((-st.numerator) // st.denominator)
        qd = lo if idx % 2 == 0 else hi
        gap = qd - sum(qs)
        if gap:
            step = 1 if gap > 0 else -1
            order = sorted(range(n), key=lambda j: (-step * rs[j], keys[j][0]))
            for j in order[:abs(gap)]:
                qs[j] += step
        final = sorted(range(n), key=lambda j: (-abs(contribs[j]), keys[j][0]))
        expected = [{"key": keys[j], "difference": fmt(qs[j]),
                     "share": float(contribs[j] / total)} for j in final]
        rng.shuffle(rows)
        fixtures.append({
            "input": dict(before=pair(gn0, gd0), after=pair(gn1, gd1), rows=rows),
            "parent": dict(before=pair(pn0, pd0), after=pair(pn1, pd1), delta=fmt(qd)),
            "expected": expected,
        })
    return fixtures


def distances():
    rng = random.Random(20240618)
    keys = (None, "", "null", "alpha", "beta", "gamma", "delta")
    for k in range(24):
        base = (1 << 54) if k % 3 == 0 else 0
        left = {key: base + rng.randint(1, 900) for key in rng.sample(keys, 2 + k % 5)}
        right = {key: base + rng.randint(1, 900) for key in rng.sample(keys, 1 + k % 6)}
        if k % 7 == 0:
            right = {key: count * 3 for key, count in left.items()}
        # The complement of the overlapping probability mass equals half
        # the L1 distance. Compute it independently with exact fractions.
        a, b = sum(left.values()), sum(right.values())
        overlap = sum((min(Fraction(left[key], a), Fraction(right[key], b))
                       for key in left.keys() & right.keys()), Fraction(0))
        distance = 1 - overlap
        yield dict(before=[[key, str(count)] for key, count in left.items()],
                   after=[[key, str(count)] for key, count in right.items()],
                   numerator=str(distance.numerator), denominator=str(distance.denominator))


print(json.dumps(dict(periods=periods(), seasonal=seasonal(), attribution=attribution(),
                      trends=list(trends()), distances=list(distances()), nested=nested_ratios(),
                      correlations=list(correlations()), comparisons=list(comparisons())), allow_nan=False))
