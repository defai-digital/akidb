#!/usr/bin/env python3
"""Filtered search quality gate (GAP-004 / RET-104).

Generates clustered vectors with a categorical `bucket` tag, runs exact
brute-force cosine ground truth restricted to the filter, and validates
either:

  * offline harness construction (--dry-run), or
  * live AkiDB Search with legacy JSON filter and/or typed TagFilter.

Usage:
  python3 scripts/qa_filtered_search.py --dry-run
  python3 scripts/qa_filtered_search.py --dry-run --turso-bin /path/to/tursodb
  python3 scripts/qa_filtered_search.py --external-server --server 127.0.0.1:50051
  python3 scripts/qa_filtered_search.py --build
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import random
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
PROTO_DIR = ROOT / "crates" / "proto" / "proto"
PROTO_FILE = "akidb.proto"
# SQL and Python accumulate float32 inputs differently. Treat scores within
# roughly one float32 epsilon as tied, including at the top-k boundary.
COSINE_TIE_TOLERANCE = 1e-7


def cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na == 0 or nb == 0:
        return 0.0
    return dot / (na * nb)


def gen_clustered(
    n: int, dim: int, buckets: int, seed: int
) -> list[tuple[str, list[float], dict[str, Any]]]:
    rng = random.Random(seed)
    centers = [[rng.gauss(0, 1) for _ in range(dim)] for _ in range(buckets)]
    out: list[tuple[str, list[float], dict[str, Any]]] = []
    for i in range(n):
        b = i % buckets
        vec = [centers[b][d] + rng.gauss(0, 0.05) for d in range(dim)]
        norm = math.sqrt(sum(v * v for v in vec)) or 1.0
        # Match the float32 values accepted by both gRPC and Turso vector32.
        vec = [struct.unpack("<f", struct.pack("<f", v / norm))[0] for v in vec]
        meta = {"bucket": str(b), "workspace_id": "default"}
        out.append((f"filt-{seed}-{i:04d}", vec, meta))
    return out


def brute_force_topk(
    query: list[float],
    corpus: list[tuple[str, list[float], dict[str, Any]]],
    top_k: int,
    bucket: str | None,
) -> list[str]:
    scored = []
    for vid, vec, meta in corpus:
        if bucket is not None and meta.get("bucket") != bucket:
            continue
        scored.append((cosine(query, vec), vid))
    scored.sort(key=lambda x: (-x[0], x[1]))
    return [vid for _, vid in scored[:top_k]]


def recall_at_k(expected: list[str], got: list[str]) -> float:
    if not expected:
        return 1.0
    exp = set(expected)
    return len(exp.intersection(got)) / len(expected)


def sql_text(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def turso_topk(
    binary: str,
    corpus: list[tuple[str, list[float], dict[str, Any]]],
    queries: list[tuple[str, list[float]]],
    top_k: int,
    timeout: float,
) -> tuple[str, list[list[str]]]:
    """Run an independent exact cosine oracle in a private in-memory database."""
    statements = [
        "CREATE TABLE vectors (id TEXT PRIMARY KEY, bucket TEXT NOT NULL, embedding BLOB NOT NULL);",
        "BEGIN;",
    ]
    statements.extend(
        f"INSERT INTO vectors VALUES ({sql_text(vid)}, {sql_text(meta['bucket'])}, "
        f"vector32({sql_text(json.dumps(vec, separators=(',', ':'), allow_nan=False))}));"
        for vid, vec, meta in corpus
    )
    statements.append("COMMIT;")
    for index, (bucket, query) in enumerate(queries):
        vector = sql_text(json.dumps(query, separators=(",", ":"), allow_nan=False))
        statements.append(
            f"SELECT {index}, id FROM vectors WHERE bucket = {sql_text(bucket)} "
            f"ORDER BY vector_distance_cos(embedding, vector32({vector})), id LIMIT {top_k};"
        )
    statements.append("SELECT 'complete', count(*) FROM vectors;")
    version = subprocess.run(
        [binary, "--version"], check=True, capture_output=True, text=True, timeout=timeout
    ).stdout.strip()
    result = subprocess.run(
        [binary, "--quiet", "--output-mode", "list", ":memory:"],
        check=False,
        input="\n".join(statements) + "\n",
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if result.returncode != 0 or result.stderr.strip():
        raise RuntimeError(f"tursodb failed: {result.stderr.strip() or result.stdout.strip()}")
    lines = result.stdout.splitlines()
    if not lines or lines[-1] != f"complete|{len(corpus)}":
        raise RuntimeError("tursodb did not confirm loading the full oracle corpus")
    neighbors: list[list[str]] = [[] for _ in queries]
    for line in lines[:-1]:
        ordinal, sep, vector_id = line.partition("|")
        if not sep or not ordinal.isdecimal() or int(ordinal) >= len(queries) or not vector_id:
            raise RuntimeError(f"unexpected tursodb oracle output: {line!r}")
        neighbors[int(ordinal)].append(vector_id)
    return version, neighbors


def equivalent_topk(
    expected: list[str],
    actual: list[str],
    query: list[float],
    candidates: dict[str, list[float]],
) -> bool:
    if len(expected) != len(actual) or len(set(actual)) != len(actual):
        return False
    return all(
        got in candidates
        and (
            want == got
            or abs(cosine(query, candidates[want]) - cosine(query, candidates[got]))
            <= COSINE_TIE_TOLERANCE
        )
        for want, got in zip(expected, actual)
    )


def b64_json(obj: dict[str, Any]) -> str:
    return base64.b64encode(
        json.dumps(obj, separators=(",", ":"), sort_keys=True).encode("utf-8")
    ).decode("ascii")


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def grpcurl(address: str, method: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    cmd = [
        "grpcurl",
        "-plaintext",
        "-import-path",
        str(PROTO_DIR),
        "-proto",
        PROTO_FILE,
        "-d",
        "@",
        address,
        f"akidb.v1.Akidb/{method}",
    ]
    result = subprocess.run(
        cmd,
        check=False,
        input=json.dumps(payload or {}),
        text=True,
        capture_output=True,
        cwd=str(ROOT),
    )
    if result.returncode != 0:
        raise RuntimeError(f"{method} failed: {result.stderr.strip()}")
    return json.loads(result.stdout) if result.stdout.strip() else {}


def wait_health(address: str, timeout_s: float = 45.0) -> None:
    deadline = time.time() + timeout_s
    last = ""
    while time.time() < deadline:
        try:
            health = grpcurl(address, "Health", {})
            if health.get("healthy") and health.get("ready"):
                return
            last = str(health)
        except Exception as error:  # noqa: BLE001
            last = str(error)
        time.sleep(0.3)
    raise TimeoutError(f"not healthy: {last}")


def start_server(args: argparse.Namespace) -> tuple[subprocess.Popen[str] | None, Path | None, str]:
    if args.external_server:
        wait_health(args.server)
        return None, None, args.server

    if shutil.which("grpcurl") is None:
        raise RuntimeError("grpcurl is required for live mode")

    binary = ROOT / "target" / "debug" / "akidb-server"
    if args.build or not binary.exists():
        subprocess.run(["cargo", "build", "-p", "akidb-server"], cwd=ROOT, check=True)

    temp_dir = Path(tempfile.mkdtemp(prefix="akidb-filtered-qa."))
    port = args.port or free_port()
    address = f"127.0.0.1:{port}"
    template = (ROOT / "config" / "standalone.toml").read_text(encoding="utf-8")
    content = template.replace('rocksdb_path = "./data/rocksdb"', f'rocksdb_path = "{temp_dir / "rocksdb"}"')
    content = content.replace('wal_path = "./data/wal"', f'wal_path = "{temp_dir / "wal"}"')
    content = content.replace("dimensions = 2560", f"dimensions = {args.dimensions}")
    content = re.sub(
        r"(\[embedding\]\s*)enabled = true",
        r"\1enabled = false",
        content,
        count=1,
    )
    config = temp_dir / "standalone.toml"
    config.write_text(content, encoding="utf-8")
    log = (temp_dir / "server.log").open("w", encoding="utf-8")
    process = subprocess.Popen(
        [
            str(binary),
            "--config",
            str(config),
            "--standalone",
            "--listen",
            address,
            "--log-level",
            "warn",
        ],
        cwd=temp_dir,
        stdout=log,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        wait_health(address)
    except BaseException as error:
        stop_server(process, None)
        error.add_note(f"Server startup logs: {temp_dir}")
        raise
    return process, temp_dir, address


def stop_server(process: subprocess.Popen[str] | None, temp_dir: Path | None) -> None:
    if process is not None:
        process.send_signal(signal.SIGTERM)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
    if temp_dir is not None:
        shutil.rmtree(temp_dir, ignore_errors=True)


def live_search(
    address: str,
    collection: str,
    query: list[float],
    top_k: int,
    bucket: str,
    mode: str,
    nprobe: int,
) -> tuple[list[str], bool | None]:
    payload: dict[str, Any] = {
        "collection": collection,
        "query": query,
        "topK": top_k,
        "nprobe": nprobe,
    }
    if mode == "legacy":
        payload["filter"] = b64_json({"bucket": bucket})
    elif mode == "tag":
        payload["tagFilter"] = {
            "condition": {
                "key": "bucket",
                "value": {"text": bucket},
                "op": "TAG_OP_EQ",
            }
        }
    else:
        raise ValueError(mode)
    response = grpcurl(address, "Search", payload)
    hits = [item["id"] for item in response.get("results", []) if item.get("id")]
    return hits, response.get("candidateLimited")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vectors", type=int, default=200)
    parser.add_argument("--dimensions", type=int, default=32)
    parser.add_argument("--buckets", type=int, default=10)
    parser.add_argument("--queries", type=int, default=20)
    parser.add_argument("--top-k", type=int, default=10)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--nprobe", type=int, default=32)
    parser.add_argument("--collection", default="default")
    parser.add_argument("--min-recall", type=float, default=0.85)
    parser.add_argument("--max-filter-violation-rate", type=float, default=0.0)
    parser.add_argument("--output", type=Path, default=Path("qa-results/filtered-search-quality.json"))
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--turso-bin", help="Cross-check exact results with this tursodb executable")
    parser.add_argument("--turso-timeout", type=float, default=120.0)
    parser.add_argument("--external-server", action="store_true")
    parser.add_argument("--server", default="127.0.0.1:50051")
    parser.add_argument("--build", action="store_true")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument(
        "--filter-mode",
        choices=("legacy", "tag", "both"),
        default="both",
        help="Which live filter encoding to exercise",
    )
    args = parser.parse_args()

    if args.buckets < 1:
        parser.error("--buckets must be at least 1")
    if args.vectors < 1:
        parser.error("--vectors must be at least 1")
    if args.queries < 1:
        parser.error("--queries must be at least 1")
    if args.dimensions < 1 or args.top_k < 1:
        parser.error("--dimensions and --top-k must be at least 1")
    if not math.isfinite(args.turso_timeout) or args.turso_timeout <= 0:
        parser.error("--turso-timeout must be finite and positive")

    if (
        not args.dry_run and not args.external_server and not args.build
        and not (ROOT / "target" / "debug" / "akidb-server").exists()
    ):
        parser.error("provide --dry-run, --external-server, or --build")

    corpus = gen_clustered(args.vectors, args.dimensions, args.buckets, args.seed)
    selectivity = 1.0 / args.buckets
    rng = random.Random(args.seed + 1)
    by_bucket: dict[str, dict[str, list[float]]] = {}
    for vid, vec, meta in corpus:
        by_bucket.setdefault(meta["bucket"], {})[vid] = vec
    queries = []
    for index in range(args.queries):
        bucket = str(index % args.buckets)
        candidates = by_bucket.get(bucket)
        queries.append((bucket, rng.choice(list(candidates.values())) if candidates else corpus[0][1]))
    if args.turso_bin:
        # Exercise zero-result output even when the generated buckets are all populated.
        queries.append((str(args.buckets), corpus[0][1]))
    expected = [brute_force_topk(vec, corpus, args.top_k, bucket) for bucket, vec in queries]
    oracle = None
    if args.turso_bin:
        try:
            version, actual = turso_topk(
                args.turso_bin, corpus, queries, args.top_k, args.turso_timeout
            )
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            print(f"Turso exact oracle failed: {error}", file=sys.stderr)
            return 2
        mismatches = []
        tie_equivalent_queries = []
        for index, ((bucket, query), truth, results) in enumerate(zip(queries, expected, actual)):
            if truth == results:
                continue
            if equivalent_topk(truth, results, query, by_bucket.get(bucket, {})):
                tie_equivalent_queries.append(index)
            else:
                mismatches.append(
                    {"query": index, "bucket": bucket, "python": truth, "turso": results}
                )
        oracle = {
            "version": version,
            "queries": len(queries),
            "cosine_tie_tolerance": COSINE_TIE_TOLERANCE,
            "tie_equivalent_queries": tie_equivalent_queries,
            "mismatches": mismatches,
        }

    process = None
    temp_dir = None
    address = ""
    modes: list[str]
    if args.dry_run:
        modes = ["dry_run"]
    else:
        if shutil.which("grpcurl") is None:
            print("grpcurl is required for live filtered search", file=sys.stderr)
            return 2
        modes = ["legacy", "tag"] if args.filter_mode == "both" else [args.filter_mode]

    try:
        if not args.dry_run:
            process, temp_dir, address = start_server(args)
            for vid, vec, meta in corpus:
                grpcurl(
                    address,
                    "Insert",
                    {
                        "collection": args.collection,
                        "id": vid,
                        "vector": vec,
                        "metadata": b64_json(meta),
                    },
                )
        mode_reports: dict[str, Any] = {}
        overall_pass = oracle is None or not oracle["mismatches"]
        for mode in modes:
            recalls: list[float] = []
            violations = 0
            total_hits = 0
            underfilled = 0
            candidate_limited = 0
            candidate_limit_reported = 0
            for (target_bucket, qvec), truth in zip(queries, expected):
                limited = None
                if mode == "dry_run":
                    got = truth
                else:
                    got, limited = live_search(
                        address,
                        args.collection,
                        qvec,
                        args.top_k,
                        target_bucket,
                        mode,
                        args.nprobe,
                    )
                if truth:
                    recalls.append(recall_at_k(truth, got))
                allowed = by_bucket.get(target_bucket, {})
                if mode != "dry_run":
                    underfilled += len(set(got).intersection(allowed)) < len(truth)
                    candidate_limit_reported += limited is not None
                    candidate_limited += limited is True
                for doc in got:
                    total_hits += 1
                    if doc not in allowed:
                        violations += 1
            mean_recall = sum(recalls) / len(recalls) if recalls else 0.0
            violation_rate = violations / float(total_hits) if total_hits else 0.0
            passed = (
                mean_recall >= args.min_recall
                and violation_rate <= args.max_filter_violation_rate
            )
            overall_pass = overall_pass and passed
            mode_reports[mode] = {
                "mean_recall_at_k": mean_recall,
                "filter_violation_rate": violation_rate,
                "violations": violations,
                "total_hits": total_hits,
                "passed": passed,
            }
            if mode != "dry_run":
                mode_reports[mode].update(
                    underfilled_queries=underfilled,
                    candidate_limit_reported_queries=candidate_limit_reported,
                    candidate_limited_queries=candidate_limited,
                )

        artifact = {
            "gate": "filtered_search",
            "vectors": args.vectors,
            "dimensions": args.dimensions,
            "buckets": args.buckets,
            "selectivity": selectivity,
            "queries": len(queries),
            "top_k": args.top_k,
            "min_recall_gate": args.min_recall,
            "modes": mode_reports,
            "passed": overall_pass,
            "server": address or "dry-run",
            "note": (
                "Offline mode constructs ground truth and cross-checks it when Turso is supplied. "
                "Live mode inserts tagged vectors and asserts filter purity and recall."
            ),
        }
        if oracle is not None:
            artifact["turso_exact_oracle"] = oracle
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(artifact, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(artifact, indent=2))
        return 0 if overall_pass else 1
    finally:
        stop_server(process, temp_dir)


if __name__ == "__main__":
    sys.exit(main())
