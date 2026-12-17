//! Crash-recovery and durability-contract integration tests.
//!
//! These build a real `AkiDbService` over a tempdir RocksDB, simulate a crash
//! by dropping every handle WITHOUT any graceful shutdown (no snapshot save),
//! then reopen the same data directory and verify that:
//! - caller-supplied vectors, text, and deletes survive (durability contract),
//! - the startup reconciliation detects and repairs projection drift,
//! - all of the above works with NO embedding provider configured (the
//!   caller-supplied-vectors contract).
//!
//! The `AKIDB_CRASH_POINT` hook (akidb_common::crash_point) covers the real
//! process-abort variant when driving an actual server binary; these tests
//! cover the equivalent state-machine outcomes in-process.

use std::path::Path;
use std::sync::Arc;

use akidb_common::{InternalId, VectorId};
use akidb_faiss::{HnswConfig, HnswIndex};
use akidb_graph::{
    EdgeKind, GraphEdge, GraphEdgeId, GraphIndex, GraphNode, GraphNodeId, NativeGraphIndex,
    NodeKind,
};
use akidb_grpc::proto::akidb_server::Akidb;
use akidb_grpc::proto::{
    DeleteRequest, GetRequest, InsertRequest, SearchRequest, TextSearchRequest,
};
use akidb_grpc::AkiDbService;
use akidb_storage::{IdMapping, RocksDbBackend};
use serde_json::json;
use tonic::{Code, Request};

const DIMS: usize = 3;

/// Handles shared by the service and the test so a single RocksDB instance
/// serves both (RocksDB permits only one writer per directory).
struct Fixture {
    svc: AkiDbService<HnswIndex, RocksDbBackend>,
    id_mapping: Arc<IdMapping<RocksDbBackend>>,
    graph: Option<Arc<NativeGraphIndex<RocksDbBackend>>>,
}

/// Open a service on an existing data directory with no embedding provider.
fn open_service(dir: &Path) -> Fixture {
    let storage = Arc::new(RocksDbBackend::open(dir).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage, "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let svc = AkiDbService::new(index, id_mapping.clone(), "test");
    Fixture {
        svc,
        id_mapping,
        graph: None,
    }
}

fn open_service_with_graph(dir: &Path) -> Fixture {
    let storage = Arc::new(RocksDbBackend::open(dir).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let graph = Arc::new(NativeGraphIndex::new(storage));
    let svc = AkiDbService::new(index, id_mapping.clone(), "test").with_graph_index(graph.clone());
    Fixture {
        svc,
        id_mapping,
        graph: Some(graph),
    }
}

async fn insert(
    svc: &AkiDbService<HnswIndex, RocksDbBackend>,
    id: &str,
    embedding: Vec<f32>,
    text: &str,
) {
    insert_with_metadata(svc, id, embedding, text, br#"{"k":"v"}"#).await;
}

async fn insert_with_metadata(
    svc: &AkiDbService<HnswIndex, RocksDbBackend>,
    id: &str,
    embedding: Vec<f32>,
    text: &str,
    metadata: &[u8],
) {
    svc.insert(Request::new(InsertRequest {
        collection: "test".into(),
        id: id.into(),
        vector: embedding,
        metadata: metadata.to_vec(),
        text: text.into(),
    }))
    .await
    .expect("insert failed");
}

/// D1 contract: every write/query API works with caller-supplied vectors and
/// no embedding endpoint configured; only TextSearch dense mode requires one.
#[tokio::test]
async fn caller_supplied_vectors_are_first_class_without_embedding() {
    let dir = tempfile::tempdir().unwrap();
    let fx = open_service(dir.path());
    let svc = &fx.svc;

    insert(svc, "a", vec![1.0, 0.0, 0.0], "first document").await;
    insert(svc, "b", vec![0.0, 1.0, 0.0], "second document").await;

    let found = svc
        .get(Request::new(GetRequest {
            collection: "test".into(),
            id: "a".into(),
        }))
        .await
        .expect("get failed");
    assert!(found.into_inner().found);

    let results = svc
        .search(Request::new(SearchRequest {
            collection: "test".into(),
            query: vec![1.0, 0.0, 0.0],
            top_k: 2,
            nprobe: None,
            filter: vec![],
            tag_filter: None,
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
        }))
        .await
        .expect("vector search must work without an embedding provider")
        .into_inner();
    assert_eq!(results.results.len(), 2);
    assert_eq!(results.results[0].id, "a");

    // BM25-only text search works without a provider; dense text search fails
    // closed with Unavailable instead of silently degrading.
    let bm25_only = svc
        .text_search(Request::new(text_search_request("first", false, "bm25")))
        .await
        .expect("BM25-only text search must work without an embedding provider");
    assert_eq!(bm25_only.into_inner().results.len(), 1);

    let dense = svc
        .text_search(Request::new(text_search_request("first", false, "")))
        .await;
    assert_eq!(dense.unwrap_err().code(), Code::Unavailable);

    svc.delete(Request::new(DeleteRequest {
        collection: "test".into(),
        id: "b".into(),
    }))
    .await
    .expect("delete failed");

    // A deleted id must not come back: Get either reports found=false or
    // fails closed with NotFound.
    match svc
        .get(Request::new(GetRequest {
            collection: "test".into(),
            id: "b".into(),
        }))
        .await
    {
        Ok(resp) => assert!(!resp.into_inner().found),
        Err(status) => assert_eq!(status.code(), Code::NotFound),
    }
}

fn text_search_request(text: &str, hybrid: bool, retrieval_mode: &str) -> TextSearchRequest {
    TextSearchRequest {
        collection: "test".into(),
        text: text.into(),
        top_k: 5,
        nprobe: None,
        hybrid,
        dense_weight: None,
        lexical_weight: None,
        pack: false,
        pack_token_budget: None,
        rerank: false,
        diversity: false,
        mmr_lambda: None,
        filter: vec![],
        tag_filter: None,
        retrieval_mode: retrieval_mode.into(),
        score_threshold: None,
        group_by: String::new(),
        group_size: None,
        graph_max_depth: None,
        graph_per_seed_fanout: None,
        graph_max_expanded_nodes: None,
        include_diagnostics: false,
    }
}

/// A1 contract: source text is durable in the same synced batch as the vector,
/// so a crash after the acknowledged write loses nothing.
#[tokio::test]
async fn text_and_vector_survive_crash_after_acknowledged_insert() {
    let dir = tempfile::tempdir().unwrap();
    {
        let fx = open_service(dir.path());
        insert(&fx.svc, "doc-1", vec![1.0, 0.0, 0.0], "crash-proof text").await;
        // Simulated crash: drop without snapshot or graceful shutdown.
    }

    let fx = open_service(dir.path());
    let loaded = fx.svc.rebuild_lexical_index();
    assert_eq!(loaded, 1, "persisted source text must survive a crash");

    let report = fx.svc.reconcile_projections(true);
    assert_eq!(report.durable_vectors, 1);
    assert_eq!(report.lexical_documents, 1);
    assert!(!report.graph_repaired);

    // The reopened service answers BM25 search from the recovered text.
    let hits = fx
        .svc
        .text_search(Request::new(text_search_request(
            "crash-proof",
            false,
            "bm25",
        )))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(hits.results.len(), 1);
    assert_eq!(hits.results[0].id, "doc-1");
}

/// A1 contract: deletes tombstone the vector and remove its source text in one
/// synced batch, so a crash cannot resurrect either.
#[tokio::test]
async fn delete_is_durable_together_with_text_removal() {
    let dir = tempfile::tempdir().unwrap();
    {
        let fx = open_service(dir.path());
        insert(&fx.svc, "doomed", vec![1.0, 0.0, 0.0], "soon deleted").await;
        fx.svc
            .delete(Request::new(DeleteRequest {
                collection: "test".into(),
                id: "doomed".into(),
            }))
            .await
            .unwrap();
        // Simulated crash right after the acknowledged delete.
    }

    let fx = open_service(dir.path());
    let loaded = fx.svc.rebuild_lexical_index();
    assert_eq!(loaded, 0, "deleted text must not resurrect after a crash");

    let report = fx.svc.reconcile_projections(true);
    assert_eq!(
        report.durable_vectors, 0,
        "tombstoned vectors are not active"
    );
    assert_eq!(report.lexical_documents, 0);
}

/// A2 contract: a stale non-empty graph projection is detected and repaired
/// against durable storage (RocksDB is the source of truth).
#[tokio::test]
async fn graph_drift_is_detected_and_repaired() {
    let dir = tempfile::tempdir().unwrap();
    let fx = open_service_with_graph(dir.path());
    let graph = fx.graph.as_ref().unwrap();
    insert(&fx.svc, "chunk-1", vec![1.0, 0.0, 0.0], "graph doc").await;
    assert_eq!(graph.count_nodes_of_kind(NodeKind::Chunk).unwrap(), 1);

    // Simulate a crash between the durable vector write and the graph
    // projection by writing a second vector directly to storage, bypassing
    // the projection.
    fx.id_mapping
        .upsert_with_vector(
            &akidb_common::VectorId::new("chunk-2"),
            akidb_common::InternalId(99),
            &[0.0, 1.0, 0.0],
            br#"{"k":"v"}"#,
        )
        .unwrap();

    let report = fx.svc.reconcile_projections(false);
    assert_eq!(report.durable_vectors, 2);
    assert_eq!(report.graph_chunk_nodes, 1, "drift must be visible");
    assert!(!report.graph_repaired);

    let report = fx.svc.reconcile_projections(true);
    assert!(report.graph_repaired, "drift must be repaired when asked");
    assert_eq!(graph.count_nodes_of_kind(NodeKind::Chunk).unwrap(), 2);
}

#[tokio::test]
async fn unresolved_graph_references_do_not_trigger_repair_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    {
        let fx = open_service_with_graph(dir.path());
        insert(&fx.svc, "deleted", vec![1.0, 0.0, 0.0], "").await;
        insert(&fx.svc, "still-absent", vec![1.0, 1.0, 0.0], "").await;
        insert_with_metadata(
            &fx.svc,
            "source",
            vec![0.0, 1.0, 0.0],
            "",
            br#"{"related_ids":["deleted","not-inserted","still-absent"]}"#,
        )
        .await;
        for id in ["deleted", "still-absent"] {
            let response = fx
                .svc
                .delete(Request::new(DeleteRequest {
                    collection: "test".into(),
                    id: id.into(),
                }))
                .await
                .unwrap();
            assert!(response.into_inner().success);
        }

        // A later reference can recreate the tombstoned target as a placeholder.
        insert_with_metadata(
            &fx.svc,
            "second-source",
            vec![0.0, 0.0, 1.0],
            "",
            br#"{"parent_id":"deleted"}"#,
        )
        .await;
    }

    for _ in 0..2 {
        let fx = open_service_with_graph(dir.path());
        let graph = fx.graph.as_ref().unwrap();
        let report = fx.svc.reconcile_projections(true);
        assert_eq!(report.durable_vectors, 2);
        assert_eq!(report.graph_chunk_nodes, 4);
        assert!(!report.graph_repaired);
        let deleted = graph.get_node(&"chunk:deleted".into()).unwrap().unwrap();
        assert!(!deleted.properties.contains_key("_projection_edge_ids"));
        assert!(graph
            .get_node(&"chunk:still-absent".into())
            .unwrap()
            .is_none());
    }
}

#[test]
fn graph_bootstrap_preserves_rich_chunks_referenced_within_and_across_batches() {
    let dir = tempfile::tempdir().unwrap();
    let fx = open_service_with_graph(dir.path());
    let graph = fx.graph.as_ref().unwrap();
    for i in 0..132 {
        let id = format!("seed-{i:03}");
        let mut metadata = json!({"source_object_id": id});
        if i == 0 {
            metadata["calls"] = json!(["seed-001", "seed-130"]);
        } else if i == 130 {
            metadata["parent_id"] = json!("seed-001");
        }
        fx.id_mapping
            .upsert_with_vector(
                &VectorId::new(id),
                InternalId(i),
                &[1.0, 0.0, 0.0],
                &serde_json::to_vec(&metadata).unwrap(),
            )
            .unwrap();
    }
    fx.id_mapping
        .mark_deleted(&VectorId::new("seed-131"))
        .unwrap();
    let rows = fx.id_mapping.load_active_vectors().unwrap();
    assert_eq!(
        fx.svc.bootstrap_graph_from_vectors(rows.iter()).unwrap(),
        131
    );
    assert_eq!(graph.count_nodes_of_kind(NodeKind::Chunk).unwrap(), 131);
    for name in ["seed-000", "seed-001", "seed-130"] {
        let node = graph
            .get_node(&GraphNodeId::new(format!("chunk:{name}")))
            .unwrap()
            .unwrap();
        assert_eq!(node.properties["source_object_id"], name);
        assert!(node.properties["_projection_edge_ids"].is_array());
    }
    for edge in [
        "auto:calls:chunk:seed-000:chunk:seed-001",
        "auto:calls:chunk:seed-000:chunk:seed-130",
        "auto:parent_of:seed-001:seed-130",
    ] {
        assert!(graph.get_edge(&GraphEdgeId::new(edge)).unwrap().is_some());
    }
    assert!(!fx.svc.reconcile_projections(true).graph_repaired);
}

#[tokio::test]
async fn equal_graph_counts_do_not_hide_a_missing_chunk_or_remove_healthy_edges() {
    let dir = tempfile::tempdir().unwrap();
    let fx = open_service_with_graph(dir.path());
    let graph = fx.graph.as_ref().unwrap();
    insert_with_metadata(
        &fx.svc,
        "healthy",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"related_ids":["not-inserted"]}"#,
    )
    .await;
    graph
        .upsert_node(GraphNode::new("entity:domain", NodeKind::Entity))
        .unwrap();
    let edge_id = GraphEdgeId::new("domain:mentions-healthy");
    graph
        .upsert_edge(GraphEdge::new(
            edge_id.clone(),
            "entity:domain",
            "chunk:healthy",
            EdgeKind::Mentions,
        ))
        .unwrap();
    fx.id_mapping
        .upsert_with_vector(
            &VectorId::new("missing"),
            InternalId(99),
            &[0.0, 1.0, 0.0],
            br#"{}"#,
        )
        .unwrap();

    let missing_id = GraphNodeId::new("chunk:missing");
    assert!(!fx.svc.reconcile_projections(false).graph_repaired);
    assert!(graph.get_node(&missing_id).unwrap().is_none());
    let report = fx.svc.reconcile_projections(true);
    assert_eq!(report.durable_vectors, 2);
    assert_eq!(report.graph_chunk_nodes, 2);
    assert!(report.graph_repaired);
    let repaired = graph.get_node(&missing_id).unwrap().unwrap();
    assert_eq!(repaired.properties["_projection_edge_ids"], json!([]));
    assert!(graph.get_edge(&edge_id).unwrap().is_some());
    assert!(!fx.svc.reconcile_projections(true).graph_repaired);
}

#[tokio::test]
async fn reconciliation_materializes_an_active_chunk_previously_written_as_a_reference() {
    let dir = tempfile::tempdir().unwrap();
    let fx = open_service_with_graph(dir.path());
    let graph = fx.graph.as_ref().unwrap();
    insert_with_metadata(
        &fx.svc,
        "source",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"calls":["target"]}"#,
    )
    .await;
    fx.id_mapping
        .upsert_with_vector(
            &VectorId::new("target"),
            InternalId(99),
            &[0.0, 1.0, 0.0],
            br#"{"source_object_id":"durable-object"}"#,
        )
        .unwrap();

    let target_id = GraphNodeId::new("chunk:target");
    let placeholder = graph.get_node(&target_id).unwrap().unwrap();
    assert!(!placeholder.properties.contains_key("_projection_edge_ids"));
    let report = fx.svc.reconcile_projections(true);
    assert_eq!(report.durable_vectors, 2);
    assert_eq!(report.graph_chunk_nodes, 2);
    assert!(report.graph_repaired);
    let target = graph.get_node(&target_id).unwrap().unwrap();
    assert_eq!(
        target.properties["source_object_id"],
        json!("durable-object")
    );
    assert_eq!(target.properties["_projection_edge_ids"], json!([]));
    assert!(!fx.svc.reconcile_projections(true).graph_repaired);
}

#[test]
fn reconciliation_waits_for_document_replay_after_reopen() {
    use akidb_storage::{DocumentHead, DocumentVector};

    let dir = tempfile::tempdir().unwrap();
    {
        let fx = open_service_with_graph(dir.path());
        let head = DocumentHead {
            workspace_id: "default".into(),
            revision: "v1".into(),
            document_version: "one".into(),
            settings_fingerprint: "settings".into(),
            request_hash: "first".into(),
            source_uri: "file:///doc.md".into(),
            chunk_ids: vec!["committed".into()],
        };
        let chunk = DocumentVector {
            id: VectorId::new("committed"),
            internal_id: InternalId(42),
            vector: vec![1.0, 0.0, 0.0],
            metadata: br#"{"document_version":"one"}"#.to_vec(),
            text: "first version".into(),
        };
        fx.id_mapping
            .replace_document("doc", "", &head, &[chunk], &[])
            .unwrap();
    }

    let fx = open_service_with_graph(dir.path());
    let graph = fx.graph.as_ref().unwrap();
    assert!(fx.id_mapping.document_projections_dirty().unwrap());
    let report = fx.svc.reconcile_projections(true);
    assert_eq!(report.durable_vectors, 1);
    assert!(!report.graph_repaired);
    assert!(graph.is_empty().unwrap());
    assert!(fx.id_mapping.document_projections_dirty().unwrap());
}

#[test]
fn reconciliation_repairs_a_legacy_chunk_without_touching_graph_only_nodes() {
    let dir = tempfile::tempdir().unwrap();
    let fx = open_service_with_graph(dir.path());
    let graph = fx.graph.as_ref().unwrap();
    fx.id_mapping
        .upsert_with_vector(
            &VectorId::new("legacy"),
            InternalId(99),
            &[1.0, 0.0, 0.0],
            br#"{"workspace_id":"tenant-a","source_object_id":"durable-object"}"#,
        )
        .unwrap();
    let legacy_id = GraphNodeId::scoped("tenant-a", "chunk:legacy");
    graph
        .upsert_node(
            GraphNode::new(legacy_id.clone(), NodeKind::Chunk)
                .with_property("id", json!("legacy"))
                .with_property("vector_id", json!("legacy"))
                .with_property("workspace_id", json!("tenant-a")),
        )
        .unwrap();
    let other_id = GraphNodeId::scoped("tenant-b", "chunk:legacy");
    let local_id = GraphNodeId::scoped("tenant-a", "chunk:unmapped");
    let local = GraphNode::new(local_id.clone(), NodeKind::Chunk)
        .with_property("vector_id", json!("unmapped"))
        .with_property("workspace_id", json!("tenant-a"))
        .with_property("_projection_edge_ids", json!([]));
    graph.upsert_node(local.clone()).unwrap();
    graph
        .upsert_node(
            GraphNode::new(other_id.clone(), NodeKind::Chunk)
                .with_property("vector_id", json!("legacy"))
                .with_property("workspace_id", json!("tenant-b"))
                .with_property("source_object_id", json!("graph-only-object"))
                .with_property("_projection_edge_ids", json!([])),
        )
        .unwrap();

    let report = fx.svc.reconcile_projections(true);
    assert_eq!(report.durable_vectors, 1);
    assert_eq!(report.graph_chunk_nodes, 3);
    assert!(report.graph_repaired);
    assert_eq!(
        graph.get_node(&local_id).unwrap().unwrap().properties,
        local.properties
    );
    let legacy = graph.get_node(&legacy_id).unwrap().unwrap();
    assert_eq!(
        legacy.properties["source_object_id"],
        json!("durable-object")
    );
    assert_eq!(legacy.properties["_projection_edge_ids"], json!([]));
    let other = graph.get_node(&other_id).unwrap().unwrap();
    assert_eq!(
        other.properties["source_object_id"],
        json!("graph-only-object")
    );
    assert!(!fx.svc.reconcile_projections(true).graph_repaired);
}

#[tokio::test]
async fn reconciliation_restores_incoming_links_and_corrects_mismatched_identities() {
    let dir = tempfile::tempdir().unwrap();
    let fx = open_service_with_graph(dir.path());
    let graph = fx.graph.as_ref().unwrap();
    let id = GraphNodeId::new("chunk:target");
    let edge = GraphEdgeId::new("auto:calls:chunk:owner:chunk:target");
    insert(&fx.svc, "target", vec![1.0, 0.0, 0.0], "target").await;
    insert(&fx.svc, "retired", vec![0.0, 0.0, 1.0], "retired").await;
    insert_with_metadata(
        &fx.svc,
        "owner",
        vec![0.0, 1.0, 0.0],
        "owner",
        br#"{"calls":["target","retired"]}"#,
    )
    .await;
    fx.svc
        .delete(Request::new(DeleteRequest {
            collection: "test".into(),
            id: "retired".into(),
        }))
        .await
        .unwrap();
    let owner_id = GraphNodeId::new("chunk:owner");
    let owner = graph.get_node(&owner_id).unwrap().unwrap();
    graph
        .upsert_node(owner.with_property("domain_label", json!("keep")))
        .unwrap();
    assert!(graph.get_edge(&edge).unwrap().is_some());
    graph.delete_node(&id).unwrap();
    assert!(graph.get_edge(&edge).unwrap().is_none());
    assert!(fx.svc.reconcile_projections(true).graph_repaired);
    assert!(graph.get_edge(&edge).unwrap().is_some());

    let target = graph.get_node(&id).unwrap().unwrap();
    graph
        .upsert_node(target.with_property("vector_id", json!("unrelated")))
        .unwrap();
    assert!(fx.svc.reconcile_projections(true).graph_repaired);
    let target = graph.get_node(&id).unwrap().unwrap();
    assert_eq!(target.properties["vector_id"], "target");
    assert!(graph.get_edge(&edge).unwrap().is_some());
    assert_eq!(
        graph.get_node(&owner_id).unwrap().unwrap().properties["domain_label"],
        "keep"
    );
    assert!(graph
        .get_node(&GraphNodeId::new("chunk:retired"))
        .unwrap()
        .is_none());
    assert!(!fx.svc.reconcile_projections(true).graph_repaired);
}

/// A2 detection contract: a legacy partial write (vector durable, text lost —
/// the pre-A1 crash window) is visible in the reconciliation report.
#[tokio::test]
async fn legacy_partial_write_is_visible_in_reconcile_report() {
    let dir = tempfile::tempdir().unwrap();
    let fx = open_service(dir.path());

    // Write only the durable vector payload, as a crash between the synced
    // batch and the (previously unsynced) text write would have left it.
    fx.id_mapping
        .upsert_with_vector(
            &akidb_common::VectorId::new("orphan"),
            akidb_common::InternalId(7),
            &[0.1, 0.2, 0.3],
            &[],
        )
        .unwrap();

    let report = fx.svc.reconcile_projections(true);
    assert_eq!(report.durable_vectors, 1);
    assert_eq!(
        report.lexical_documents, 0,
        "the missing source text must show up as lexical drift"
    );
}

/// Sanity: the crash-point hook is a no-op when the env var is unset.
#[test]
fn crash_point_is_inert_without_env() {
    akidb_common::crash_point::crash_point("insert.after_durable_write");
}
