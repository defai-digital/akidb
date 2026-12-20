"""Exercise a single mutable AkiDB-R process for the release soak."""

from __future__ import annotations

import hashlib
import json
import math
import secrets
import subprocess
import sys
import tempfile
import time
from collections import Counter
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path

import grpc
from qa_adoption import ROOT, free_port, isolated_environment

sys.path.insert(0, str(ROOT / "sdks/python"))
from akidb import akidb_pb2 as pb  # noqa: E402
from akidb import akidb_pb2_grpc as rpc  # noqa: E402

WORKSPACES = ("north", "south")
DIMENSIONS = 8
BUDGET = 256
PERIOD = 60
INTERVAL = 0.25


def check(ok: bool, message: str) -> None:
    if not ok:
        raise RuntimeError(message)


@contextmanager
def server(binary: Path, work: Path, log):
    address = f"127.0.0.1:{free_port()}"
    command = [
        binary, "server", "--standalone", "--config", ROOT / "config/default.toml",
        "--listen", address, "--metrics-addr", "127.0.0.1:0",
        "--dimensions", str(DIMENSIONS), "--log-level", "warn",
    ]
    # Supplying a per-process token keeps first-start credentials out of logs.
    env = isolated_environment()
    env["AKIDB_AUTH_TOKEN"] = secrets.token_hex(32)
    process = subprocess.Popen(command, cwd=work, env=env,
                               stdout=log, stderr=subprocess.STDOUT)
    try:
        with grpc.insecure_channel(address, options=[("grpc.enable_http_proxy", 0)]) as channel:
            client = rpc.AkidbStub(channel)
            health = client.Health(pb.HealthRequest(), wait_for_ready=True, timeout=30)
            check(process.poll() is None and health.healthy and health.ready,
                  "standalone server failed readiness")
            yield client, process
            check(process.poll() is None, "standalone server exited during measurement")
    except grpc.RpcError as error:
        raise RuntimeError(f"retrieval RPC failed ({error.code().name})") from None
    finally:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
                raise
    check(process.returncode == 0, f"server shutdown failed ({process.returncode})")


def fixture(workspace: str, revision: int) -> pb.InsertRequest:
    # Each workspace has an updated passage and a graph-only appendix.
    if revision:
        name = f"passage-{workspace}"
        text = f"Cedar handoff in {workspace} revision {revision}."
    else:
        name = f"appendix-{workspace}"
        text = f"Maintenance schedule for {workspace}."
    digest = hashlib.sha256(text.encode()).hexdigest()
    metadata = {
        "workspace_id": workspace, "document_id": name,
        "document_version": str(revision), "content_hash": digest,
        "source_uri": f"file:///guides/{name}.txt", "start_offset": 0,
        "end_offset": len(text.encode()),
    }
    if revision:
        metadata["calls"] = [f"appendix-{workspace}"]
    # Identical query vectors in the two workspaces make a scope leak observable.
    index = 1 + (revision % (DIMENSIONS - 1)) if revision else 0
    return pb.InsertRequest(
        collection="default", id=name, text=text,
        vector=[float(i == index) for i in range(DIMENSIONS)],
        metadata=json.dumps(metadata).encode(),
    )


def scope(workspace: str) -> dict:
    return {"metadata": (("x-akidb-workspace", workspace),), "timeout": 5}


def absent(client, workspace: str, key: str) -> None:
    try:
        client.Get(pb.GetRequest(collection="default", id=key), **scope(workspace))
    except grpc.RpcError as error:
        if error.code() == grpc.StatusCode.NOT_FOUND:
            return
        raise
    raise RuntimeError("deleted or foreign vector was visible")


def mutate(client, revision: int) -> None:
    for workspace in WORKSPACES:
        if revision == 1:
            appendix = fixture(workspace, 0)
            reply = client.Insert(appendix, **scope(workspace))
            check(reply.success and reply.id == appendix.id, "appendix insert failed")
        item = fixture(workspace, revision)
        reply = client.Insert(item, **scope(workspace))
        check(reply.success and reply.id == item.id, "upsert failed")
    # Use each deleted ID once. The live records retain their stable IDs.
    item = fixture("north", revision)
    item.id = f"retired-{revision}"
    reply = client.Insert(item, **scope("north"))
    check(reply.success and reply.id == item.id, "tombstone fixture insert failed")
    before = client.Get(pb.GetRequest(collection="default", id=item.id), **scope("north"))
    check(before.found and before.id == item.id, "missing live fixture")
    deleted = client.Delete(pb.DeleteRequest(collection="default", id=item.id), **scope("north"))
    check(deleted.success and deleted.id == item.id and deleted.status == pb.DELETED,
          "delete failed")
    absent(client, "north", item.id)


def check_search(reply, item, metadata) -> None:
    check(not reply.partial and not reply.degraded_mode and not reply.missing_shards
          and reply.coverage == 1 and not reply.candidate_limited, "incomplete retrieval")
    check([hit.id for hit in reply.results] == [item.id], "unexpected search results")
    hit = reply.results[0]
    check(math.isfinite(hit.score) and metadata.items() <= json.loads(hit.metadata).items(),
          "stale search metadata or invalid score")


def check_citation(entry, item) -> None:
    metadata = json.loads(item.metadata)
    citation = entry.citation
    check(entry.chunk_id == item.id and entry.text == item.text and citation.chunk_id == item.id
          and citation.citation_status == "complete" and citation.HasField("start_offset")
          and citation.HasField("end_offset") and citation.source_version == metadata["document_version"],
          "missing or stale citation")
    for key in ("document_id", "document_version", "source_uri", "content_hash",
                "start_offset", "end_offset"):
        check(getattr(citation, key) == metadata[key], f"citation mismatch in {key}")


def read_wave(client, revision: int, mode: str) -> None:
    health = client.Health(pb.HealthRequest(), timeout=5)
    check(health.healthy and health.ready and not health.using_gpu and health.active_vectors == 4,
          "unexpected shard health or live vector count")
    for workspace in WORKSPACES:
        item = fixture(workspace, revision)
        metadata = json.loads(item.metadata)
        options = scope(workspace)
        current = client.Get(pb.GetRequest(collection="default", id=item.id), **options)
        check(current.found and current.id == item.id and current.vector == item.vector
              and metadata.items() <= json.loads(current.metadata).items(), "stale vector or metadata")
        other = "south" if workspace == "north" else "north"
        absent(client, other, item.id)
        vector = client.Search(pb.SearchRequest(
            collection="default", query=item.vector, top_k=4, score_threshold=0.9,
        ), **options)
        check_search(vector, item, metadata)
        text = client.TextSearch(pb.TextSearchRequest(
            collection="default", text="Cedar handoff", retrieval_mode=mode,
            pack=True, pack_token_budget=BUDGET, top_k=1, include_diagnostics=True,
        ), **options)
        check_search(text, item, metadata)
        expected = [item]
        if mode == "graph":
            expected.append(fixture(workspace, 0))
        trace = text.diagnostics
        check(not trace.graph_truncated and [edge.result_id for edge in trace.graph_expansions]
              == [row.id for row in expected[1:]], "wrong graph expansion")
        pack = text.context_pack_v1
        check(len(pack.items) == len(expected) and pack.token_budget == BUDGET
              and 0 < pack.used_tokens <= BUDGET and not pack.truncated and not pack.candidate_limited
              and pack.text == text.context_pack and other not in pack.text, "invalid context pack")
        for entry, row in zip(pack.items, expected, strict=True):
            check(row.text in pack.text, "missing source text")
            check_citation(entry, row)


def percentile(histogram: Counter, fraction: float) -> int:
    rank = math.ceil(histogram.total() * fraction)
    for ms, count in sorted(histogram.items()):
        rank -= count
        if rank <= 0:
            return ms
    raise RuntimeError("empty latency histogram")


def data_size(work: Path) -> int:
    total = 0
    for path in work.rglob("*"):
        try:
            if path.is_file():
                total += path.stat().st_size
        except FileNotFoundError:
            # RocksDB can retire a table between directory listing and stat.
            continue
    return total


def measure(client, process, work: Path, seconds: int, log) -> dict:
    waves = probes = peak_rss = peak_data = 0
    last = max_gap = drift = 0.0
    histogram = Counter()
    started = datetime.now(UTC)
    start = time.monotonic()
    while True:
        begin = time.monotonic()
        check(process.poll() is None, "server exited")
        if begin - start >= probes * PERIOD:
            probes += 1
            mutate(client, probes)
            rss = int(subprocess.check_output(["/bin/ps", "-o", "rss=", "-p", str(process.pid)],
                                              timeout=5, close_fds=False))
            peak_rss = max(peak_rss, rss)
            peak_data = max(peak_data, data_size(work))
            print(f"{begin - start:.1f}s {waves} waves, probe {probes}, RSS {rss} KiB",
                  file=log, flush=True)
        read_wave(client, probes, "graph" if waves % 2 else "bm25")
        waves += 1
        end = time.monotonic()
        finished = datetime.now(UTC)
        elapsed = end - start
        wall = (finished - started).total_seconds()
        max_gap = max(max_gap, elapsed - last)
        last = elapsed
        drift = max(drift, abs(wall - elapsed))
        check(max_gap < 30 and drift < 5, "retrieval workload interrupted")
        histogram[math.ceil((end - begin) * 1000)] += 1
        if min(wall, elapsed) >= seconds and waves >= 2:
            break
        time.sleep(max(0, INTERVAL - (end - begin)))
    return {
        "started_utc": started.isoformat(), "finished_utc": finished.isoformat(),
        "elapsed_seconds": elapsed, "max_clock_drift_seconds": drift,
        "max_wave_gap_seconds": max_gap, "waves": waves, "probes": probes,
        "upserts": probes * 2, "deletes": probes, "isolation_checks": waves * 2,
        "vector_searches": waves * 2, "bm25_packs": ((waves + 1) // 2) * 2,
        "graph_packs": (waves // 2) * 2, "peak_rss_kib": peak_rss, "peak_data_bytes": peak_data,
        "wave_ms": {"p50": percentile(histogram, 0.50), "p95": percentile(histogram, 0.95),
                    "p99": percentile(histogram, 0.99), "max": max(histogram)},
    }


def run(binary: Path, seconds: int, log) -> dict:
    with tempfile.TemporaryDirectory(prefix="akidb-retrieval-") as tmp:
        work = Path(tmp)
        with server(binary, work, log) as (client, process):
            check(client.Health(pb.HealthRequest(), timeout=5).total_vectors == 0, "expected empty store")
            result = measure(client, process, work, seconds, log)
        # Recovery is outside the timed window. Never restart to finish a short run.
        with server(binary, work, log) as (client, _):
            read_wave(client, result["probes"], "bm25")
            read_wave(client, result["probes"], "graph")
            absent(client, "north", f"retired-{result['probes']}")
    result["reopened"] = True
    return result
