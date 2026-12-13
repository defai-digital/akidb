#!/usr/bin/env python3
"""Compare lexical recall and persistence on a synthetic multilingual fixture."""

from __future__ import annotations

import argparse
from contextlib import closing
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import time

from qa_filtered_search import ROOT, b64_json, grpcurl, sql_text, start_server, stop_server, wait_health

DOCUMENTS = {
    "auth": "Refresh the access token after expiration.",
    "code": "The tokenRefresh function calls rust::auth.",
    "config": "Set request_timeout_ms for slow requests.",
    "network": "Reset the network connection after a timeout.",
    "permissions": "權限驗證與登入",
    "logout": "使用者登出與工作階段管理",
    "phrase": "Rotate the API signing key on schedule.",
    "work": "The key part of the shift is to rotate the signing queue.",
}
QUERIES = {
    "access token": {"auth"},
    "tokenRefresh": {"code"},
    "refresh": {"auth", "code"},
    "request timeout": {"config"},
    "權限": {"permissions"},
    "登出": {"logout"},
    "signing key": {"phrase"},
    "credential rotation": set(),
}
UPDATED = {"auth": "Perform credential rotation before deployment."}
DELETED = "permissions"
TOP_K = 3


def measure(search, phase: str) -> dict:
    queries = {query: set(expected) for query, expected in QUERIES.items()}
    if phase == "reopened":
        queries["access token"].discard("auth")
        queries["refresh"].discard("auth")
        queries["權限"].discard(DELETED)
        queries["credential rotation"].add("auth")
    rows = {}
    for query, expected in queries.items():
        ids = search(query)
        reciprocal_rank = next((1 / i for i, doc in enumerate(ids, 1) if doc in expected), 0)
        rows[query] = {
            "expected": sorted(expected),
            "hits": ids,
            "recall_at_3": len(expected.intersection(ids)) / len(expected) if expected else None,
            "reciprocal_rank": reciprocal_rank if expected else None,
        }
    positive = [row for row in rows.values() if row["expected"]]
    return {
        "mean_recall_at_3": sum(row["recall_at_3"] for row in positive) / len(positive),
        "mrr_at_3": sum(row["reciprocal_rank"] for row in positive) / len(positive),
        "empty_query_false_hits": sum(len(row["hits"]) for row in rows.values() if not row["expected"]),
        "queries": rows,
    }


def sqlite_fixture(directory: Path, tokenizer: str) -> dict:
    path = directory / f"sqlite-{tokenizer}.db"

    def query(connection, text):
        return [
            row[0] for row in connection.execute(
                "SELECT id FROM chunks WHERE chunks MATCH ? ORDER BY rank, id LIMIT ?",
                ('"' + text + '"', TOP_K),
            )
        ]
    with closing(sqlite3.connect(path)) as connection, connection:
        connection.execute(f"CREATE VIRTUAL TABLE chunks USING fts5(id UNINDEXED, body, tokenize='{tokenizer}')")
        connection.executemany("INSERT INTO chunks VALUES (?, ?)", DOCUMENTS.items())
        initial = measure(lambda text: query(connection, text), "initial")
        connection.executemany("UPDATE chunks SET body = ?2 WHERE id = ?1", UPDATED.items())
        connection.execute("DELETE FROM chunks WHERE id = ?", (DELETED,))
    with closing(sqlite3.connect(path)) as connection:
        return {"initial": initial, "reopened": measure(lambda text: query(connection, text), "reopened")}


def turso_fixture(directory: Path, binary: str, tokenizer: str) -> dict:
    command = [
        binary, "--quiet", "--output-mode", "list", "--experimental-index-method",
        str(directory / f"turso-{tokenizer}.db"),
    ]

    def run(sql: str) -> list[str]:
        result = subprocess.run(command, input=sql + "\n", text=True, capture_output=True, timeout=30)
        if result.returncode or result.stderr.strip():
            raise RuntimeError(result.stderr.strip() or f"tursodb exited {result.returncode}")
        return result.stdout.splitlines()

    values = ", ".join(f"({sql_text(doc)}, {sql_text(text)})" for doc, text in DOCUMENTS.items())
    inserted = run(
        "CREATE TABLE chunks(id TEXT PRIMARY KEY, body TEXT);\n"
        f"CREATE INDEX chunks_fts ON chunks USING fts (body) WITH (tokenizer = '{tokenizer}');\n"
        f"INSERT INTO chunks VALUES {values};\nSELECT count(*) FROM chunks;"
    )
    if inserted != [str(len(DOCUMENTS))]:
        raise RuntimeError(f"Turso did not load the complete {tokenizer} corpus: {inserted!r}")

    def search(text: str) -> list[str]:
        term = sql_text('"' + text + '"')
        return run(
            f"SELECT id FROM chunks WHERE fts_match(body, {term}) "
            f"ORDER BY fts_score(body, {term}) DESC, id LIMIT {TOP_K};"
        )
    initial = measure(search, "initial")
    run("\n".join(
        [f"UPDATE chunks SET body = {sql_text(text)} WHERE id = {sql_text(doc)};" for doc, text in UPDATED.items()]
        + [f"DELETE FROM chunks WHERE id = {sql_text(DELETED)};"]
    ))
    return {"initial": initial, "reopened": measure(search, "reopened")}


def tantivy_fixture(directory: Path, tokenizer: str) -> dict:
    import tantivy

    path = directory / f"tantivy-{tokenizer}"
    path.mkdir()
    schema = (
        tantivy.SchemaBuilder()
        .add_text_field("id", stored=True, tokenizer_name="raw")
        .add_text_field("body", tokenizer_name=tokenizer)
        .build()
    )

    def register(index):
        if tokenizer == "fixture_ngram":
            analyzer = (
                tantivy.TextAnalyzerBuilder(tantivy.Tokenizer.ngram(2, 3, False))
                .filter(tantivy.Filter.lowercase())
                .build()
            )
            index.register_tokenizer(tokenizer, analyzer)
        return index

    def add(writer, documents):
        for doc, text in documents.items():
            writer.add_document(tantivy.Document(id=doc, body=text))
        writer.commit()
        writer.wait_merging_threads()

    def search(index, text):
        searcher = index.searcher()
        query = index.parse_query('"' + text + '"', ["body"])
        return [
            searcher.doc(address)["id"][0]
            for _, address in searcher.search(query, TOP_K).hits
        ]

    index = register(tantivy.Index(schema, path=str(path)))
    add(index.writer(), DOCUMENTS)
    index.reload()
    initial = measure(lambda text: search(index, text), "initial")
    writer = index.writer()
    for doc in [*UPDATED, DELETED]:
        writer.delete_documents("id", doc)
    add(writer, UPDATED)
    del index
    reopened = register(tantivy.Index.open(str(path)))
    return {"initial": initial, "reopened": measure(lambda text: search(reopened, text), "reopened")}


def akidb_fixture() -> dict:
    args = argparse.Namespace(external_server=False, build=False, dimensions=4, port=0)
    process, directory, address = start_server(args)
    citation_errors = set()
    current = dict(DOCUMENTS)

    def insert(documents):
        for doc, text in documents.items():
            grpcurl(address, "Insert", {
                "collection": "default", "id": doc, "vector": [1, 0, 0, 0], "text": text,
                "metadata": b64_json({"source_uri": f"file:///fixture/{doc}"}),
            })

    def search(text):
        response = grpcurl(address, "TextSearch", {
            "collection": "default", "text": text, "topK": TOP_K, "pack": True, "retrievalMode": "bm25",
        })
        ids = [hit["id"] for hit in response.get("results", [])]
        items = response.get("contextPackV1", {}).get("items", [])
        cited = set()
        for item in items:
            doc = item["chunkId"]
            if (
                item.get("citation", {}).get("sourceUri") == f"file:///fixture/{doc}"
                and item.get("text") == current.get(doc)
            ):
                cited.add(doc)
        citation_errors.update(set(ids) - cited)
        return ids

    try:
        insert(DOCUMENTS)
        initial = measure(search, "initial")
        insert(UPDATED)
        grpcurl(address, "Delete", {"collection": "default", "id": DELETED})
        current.update(UPDATED)
        del current[DELETED]
        command = process.args
        stop_server(process, None)
        started = time.monotonic()
        with (directory / "server.log").open("a") as log:
            process = subprocess.Popen(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, text=True)
        wait_health(address)
        restart_ms = round((time.monotonic() - started) * 1000, 1)
        return {
            "initial": initial,
            "reopened": measure(search, "reopened"),
            "restart_to_healthy_ms": restart_ms,
            "citation_errors": sorted(citation_errors),
        }
    finally:
        stop_server(process, directory)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--turso-bin", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not shutil.which("grpcurl"):
        parser.error("grpcurl is required")
    try:
        import tantivy
    except ImportError:
        parser.error("the lexical comparison requires the optional tantivy Python package")
    turso_version = subprocess.run(
        [args.turso_bin, "--version"], capture_output=True, text=True, check=True, timeout=30
    ).stdout.strip()
    with tempfile.TemporaryDirectory(prefix="akidb-lexical-qa.") as work:
        directory = Path(work)
        results = {
            "akidb_bm25": akidb_fixture(),
            "sqlite_unicode61": sqlite_fixture(directory, "unicode61"),
            "sqlite_trigram": sqlite_fixture(directory, "trigram"),
            "tantivy_default": tantivy_fixture(directory, "default"),
            "tantivy_ngram": tantivy_fixture(directory, "fixture_ngram"),
            "turso_default": turso_fixture(directory, args.turso_bin, "default"),
            "turso_ngram": turso_fixture(directory, args.turso_bin, "ngram"),
        }
    failures = []
    for backend, report in results.items():
        queries = report["reopened"]["queries"]
        if any(DELETED in row["hits"] for row in queries.values()):
            failures.append(f"{backend}: deleted document is still searchable")
        if "auth" in queries["access token"]["hits"] or "auth" not in queries["credential rotation"]["hits"]:
            failures.append(f"{backend}: revised document is stale or missing")
    if results["akidb_bm25"]["citation_errors"]:
        failures.append("akidb_bm25: returned passages have missing or incorrect citations or text")
    artifact = {
        "versions": {"sqlite": sqlite3.sqlite_version, "tantivy": tantivy.__version__, "turso": turso_version},
        "backends": results,
        "failures": failures,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(artifact, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    for backend, report in results.items():
        print(f"{backend}: initial={report['initial']['mean_recall_at_3']:.3f} "
              f"reopened={report['reopened']['mean_recall_at_3']:.3f}")
    for error in failures:
        print(error)
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
