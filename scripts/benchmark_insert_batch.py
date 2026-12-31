#!/usr/bin/env python3
"""Measure InsertBatch phases against a fresh standalone SQLite-enabled server."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
from pathlib import Path
import random
import re
import statistics
import subprocess
import tempfile
import time

from qa_filtered_search import ROOT, free_port, stop_server
from qa_grpc import load_qa_grpc

PHASES = ("total_us", "rocksdb_us", "indexes_us", "sql_us")
ANSI_COLOR = re.compile(r"\x1b\[[0-9;]*m")


def latency_summary(values):
    ordered = sorted(values)
    return {
        "median_ms": round(statistics.median(ordered) / 1000, 3),
        "p95_ms": round(ordered[math.ceil(len(ordered) * 0.95) - 1] / 1000, 3),
    }


def run(args, binary, clients):
    import grpc

    pb, rpc = load_qa_grpc()

    rng = random.Random(42)

    def request(batch):
        return pb.InsertBatchRequest(collection="default", vectors=[
            pb.Vector(
                id=f"batch-{batch:05d}-{row:04d}",
                embedding=[rng.random() for _ in range(args.dimensions)],
                metadata=b'{"workspace_id":"default","repo":"batch-fixture"}',
                text="Example passage for measuring standalone index updates.",
            )
            for row in range(args.rows)
        ])

    warmup = request(0)
    requests = [request(batch) for batch in range(1, args.batches + 1)]
    address = f"127.0.0.1:{free_port()}"
    with tempfile.TemporaryDirectory(prefix="akidb-insert-batch.") as work:
        work = Path(work)
        config = work / "standalone.toml"
        contents = (ROOT / "config" / "standalone.toml").read_text(encoding="utf-8")
        contents = re.sub(r"(\[(?:sql|embedding)\]\s*enabled = )\w+",
                          lambda match: match[1] + ("true" if match[1].startswith("[sql]") else "false"),
                          contents)
        config.write_text(contents, encoding="utf-8")
        log_path = work / "server.log"
        with log_path.open("w", encoding="utf-8") as log:
            process = subprocess.Popen([
                str(binary), "--standalone", "--config", str(config), "--listen", address,
                "--dimensions", str(args.dimensions), "--log-level", "debug",
                "--metrics-addr", "127.0.0.1:0",
            ], cwd=work, stdout=log, stderr=subprocess.STDOUT)
        try:
            with grpc.insecure_channel(address) as channel:
                grpc.channel_ready_future(channel).result(timeout=30)
                stub = rpc.AkidbStub(channel)

                def insert(payload):
                    start = time.perf_counter_ns()
                    reply = stub.InsertBatch(payload, timeout=60)
                    elapsed_us = (time.perf_counter_ns() - start) / 1000
                    if not reply.success or reply.inserted_count != args.rows:
                        raise RuntimeError(f"batch of {args.rows} vectors failed: {reply}")
                    return elapsed_us

                insert(warmup)
                with ThreadPoolExecutor(max_workers=clients) as pool:
                    begin = time.perf_counter()
                    rpc_timings = list(pool.map(insert, requests))
                    wall_secs = time.perf_counter() - begin
                # Confirm the optional mirror is actually serving recent records.
                result = stub.TextSearch(pb.TextSearchRequest(
                    collection="default", text="batch fixture", retrieval_mode="sql",
                    filter=b'{"repo":"batch-fixture"}', top_k=1,
                ), timeout=10)
                if not result.results:
                    raise RuntimeError("the SQLite metadata projection returned no fixture candidate")
        except Exception as error:
            raise RuntimeError(f"{error}\nServer log tail:\n{log_path.read_text()[-4000:]}") from error
        finally:
            stop_server(process, None)
        lines = [line for line in log_path.read_text().splitlines() if "insert_batch_phase_timing" in line]

    if len(lines) != args.batches + 1:
        raise RuntimeError(f"expected {args.batches + 1} phase events, received {len(lines)}")
    measurements = [
        dict(re.findall(r"(\w+_us)=(\d+)", ANSI_COLOR.sub("", line)))
        for line in lines[1:]
    ]
    if any(not all(phase in event for phase in PHASES) for event in measurements):
        raise RuntimeError("the server phase timing event is missing required fields")
    return {
        "clients": clients,
        "vectors_per_second": round(args.rows * args.batches / wall_secs, 1),
        "rpc": latency_summary(rpc_timings),
        "server_phases": {
            phase.removesuffix("_us"): latency_summary([int(event[phase]) for event in measurements])
            for phase in PHASES
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server-bin", type=Path, required=True)
    parser.add_argument("--baseline-bin", type=Path)
    parser.add_argument("--clients", type=int, nargs="+", default=[1, 8])
    parser.add_argument("--batches", type=int, default=48)
    parser.add_argument("--rows", type=int, default=64)
    parser.add_argument("--dimensions", type=int, default=128)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if min(args.rows, args.dimensions, args.batches, *args.clients) < 1:
        parser.error("rows, dimensions, batches, and client counts must be positive")
    builds = {"candidate": args.server_bin.resolve()}
    if args.baseline_bin:
        builds["baseline"] = args.baseline_bin.resolve()
    # Run the baseline first for each concurrency level with a fresh database.
    runs = {name: [] for name in builds}
    for clients in args.clients:
        for name in reversed(builds):
            runs[name].append(run(args, builds[name], clients))
    artifact = {
        "dimensions": args.dimensions,
        "rows_per_batch": args.rows,
        "batches_per_run": args.batches,
        "runs": runs,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(artifact, indent=2) + "\n"
    args.output.write_text(serialized, encoding="utf-8")
    print(serialized)


if __name__ == "__main__":
    main()
