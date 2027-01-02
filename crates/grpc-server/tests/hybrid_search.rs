//! End-to-end integration tests for hybrid (dense + lexical) search.
//!
//! These build a real `AkiDbService` over a usearch HNSW index and a
//! RocksDB-backed id mapping, with a stub embedding provider, then exercise the
//! gRPC handlers (insert / text_search / delete) to verify that:
//! - inserting `text` populates the lexical index,
//! - `TextSearchRequest.hybrid` fuses dense + lexical results via RRF,
//! - fusion reorders results relative to dense-only,
//! - per-stage weights shift the ranking,
//! - deletes are reflected in lexical results,
//! - an empty lexical index degrades cleanly to dense-only.

use std::sync::Arc;

use ax_db_common::{InternalId, VectorId};
use ax_db_faiss::{HnswConfig, HnswIndex};
use ax_db_graph::{
    Direction, EdgeKind, GraphEdge, GraphIndex, GraphNode, GraphNodeId, NativeGraphIndex,
    NeighborRequest, NodeKind,
};
use ax_db_grpc::auth::auth_context;
use ax_db_grpc::proto::akidb_server::Akidb;
use ax_db_grpc::proto::{
    tag_filter::FilterType, tag_value::Value as TagVal, DeleteRequest, InsertBatchRequest,
    InsertRequest, TagCondition, TagFilter, TagOperator, TagValue, TextSearchRequest,
    UpdateRequest, Vector,
};
use ax_db_grpc::{AkiDbService, EmbeddingProvider};
use ax_db_sql::{MetadataSqlIndex, SqliteMetadataIndex};
use ax_db_storage::{IdMapping, RocksDbBackend};
use tonic::{Code, Request};

const DIMS: usize = 3;

/// Stub embedder: every query embeds to the unit vector along axis 0, so dense
/// similarity is fully controlled by the explicit embeddings we insert.
struct StubEmbedder;

impl EmbeddingProvider for StubEmbedder {
    fn embed_text(&self, _text: &str) -> Result<Vec<f32>, String> {
        Ok(vec![1.0, 0.0, 0.0])
    }
    fn embedding_dimensions(&self) -> usize {
        DIMS
    }
}

fn setup() -> AkiDbService<HnswIndex, RocksDbBackend> {
    // keep() keeps the temp dir alive for the test's duration (RocksDB holds it
    // open); cleanup is left to the OS temp reaper.
    let dir = tempfile::tempdir().unwrap().keep();
    let storage = Arc::new(RocksDbBackend::open(&dir).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage, "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    AkiDbService::new(index, id_mapping, "test").with_embedding_provider(Arc::new(StubEmbedder))
}

fn setup_without_embedder() -> AkiDbService<HnswIndex, RocksDbBackend> {
    let dir = tempfile::tempdir().unwrap().keep();
    let storage = Arc::new(RocksDbBackend::open(&dir).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage, "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    AkiDbService::new(index, id_mapping, "test")
}

fn setup_with_sql() -> AkiDbService<HnswIndex, RocksDbBackend> {
    let dir = tempfile::tempdir().unwrap().keep();
    let storage = Arc::new(RocksDbBackend::open(&dir).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage, "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let sql_index = Arc::new(SqliteMetadataIndex::in_memory().unwrap());
    AkiDbService::new(index, id_mapping, "test").with_metadata_sql_index(sql_index)
}

fn setup_with_graph() -> (
    AkiDbService<HnswIndex, RocksDbBackend>,
    Arc<NativeGraphIndex<RocksDbBackend>>,
) {
    let dir = tempfile::tempdir().unwrap().keep();
    let storage = Arc::new(RocksDbBackend::open(&dir).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let graph = Arc::new(NativeGraphIndex::new(storage));
    let svc = AkiDbService::new(index, id_mapping, "test")
        .with_embedding_provider(Arc::new(StubEmbedder))
        .with_graph_index(graph.clone());
    (svc, graph)
}

async fn insert(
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

async fn search(
    svc: &AkiDbService<HnswIndex, RocksDbBackend>,
    text: &str,
    top_k: u32,
    hybrid: bool,
    dense_weight: Option<f32>,
    lexical_weight: Option<f32>,
) -> Vec<(String, String)> {
    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: text.into(),
            top_k,
            nprobe: None,
            hybrid,
            dense_weight,
            lexical_weight,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();
    resp.results
        .into_iter()
        .map(|r| (r.id, r.metadata))
        .collect()
}

fn ids(results: &[(String, String)]) -> Vec<String> {
    results.iter().map(|(id, _)| id.clone()).collect()
}

#[tokio::test]
async fn test_text_search_rejects_whitespace_only_query() {
    let svc = setup_without_embedder();

    let err = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: " \n\t ".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect_err("whitespace-only TextSearch should be rejected");

    assert_eq!(err.code(), Code::InvalidArgument);
    assert!(err.message().contains("Text cannot be empty"));
}

/// Three documents arranged so dense and lexical disagree:
/// - doc_both:    closest embedding AND contains the query term.
/// - doc_dense:   near embedding, no query term.
/// - doc_lexical: orthogonal embedding, strongest query term frequency.
async fn seed_disagreeing(svc: &AkiDbService<HnswIndex, RocksDbBackend>) {
    insert(
        svc,
        "doc_both",
        vec![1.0, 0.0, 0.0],
        "needle in the document",
        b"{\"kind\":\"both\"}",
    )
    .await;
    insert(
        svc,
        "doc_dense",
        vec![0.9, 0.1, 0.0],
        "haystack only filler",
        b"",
    )
    .await;
    insert(
        svc,
        "doc_lexical",
        vec![0.0, 1.0, 0.0],
        "needle needle needle",
        b"",
    )
    .await;
}

#[tokio::test]
async fn test_dense_only_vs_hybrid_reorders_results() {
    let svc = setup();
    seed_disagreeing(&svc).await;

    // Dense-only: ranked purely by cosine to [1,0,0].
    let dense = search(&svc, "needle", 3, false, None, None).await;
    assert_eq!(ids(&dense), vec!["doc_both", "doc_dense", "doc_lexical"]);

    // Hybrid: the lexical signal lifts doc_lexical above doc_dense, while
    // doc_both (strong in both) stays on top.
    let hybrid = search(&svc, "needle", 3, true, None, None).await;
    assert_eq!(ids(&hybrid), vec!["doc_both", "doc_lexical", "doc_dense"]);
}

#[tokio::test]
async fn test_hybrid_top_k_above_pool_cap_does_not_panic() {
    let svc = setup();
    seed_disagreeing(&svc).await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 201,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("hybrid top_k above the default pool cap should not panic")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["doc_both", "doc_lexical", "doc_dense"]);
}

#[tokio::test]
async fn test_high_lexical_weight_promotes_lexical_match() {
    let svc = setup();
    seed_disagreeing(&svc).await;

    // Heavily weighting the lexical stage pushes the strongest term match to top.
    let hybrid = search(&svc, "needle", 3, true, Some(1.0), Some(5.0)).await;
    assert_eq!(ids(&hybrid)[0], "doc_lexical");
}

#[tokio::test]
async fn test_hybrid_rejects_zero_fusion_weights() {
    let svc = setup();
    seed_disagreeing(&svc).await;

    let err = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 3,
            nprobe: None,
            hybrid: true,
            dense_weight: Some(0.0),
            lexical_weight: Some(0.0),
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect_err("zero fusion weights should be rejected");

    assert_eq!(err.code(), Code::InvalidArgument);
    assert!(err.message().contains("dense_weight"));
}

#[tokio::test]
async fn test_retrieval_mode_vector_overrides_hybrid_flag() {
    let svc = setup();
    seed_disagreeing(&svc).await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 3,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "vector".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["doc_both", "doc_dense", "doc_lexical"]);
}

#[tokio::test]
async fn test_retrieval_mode_bm25_does_not_require_embedding_provider() {
    let svc = setup_without_embedder();
    insert(&svc, "dense", vec![1.0, 0.0, 0.0], "haystack only", b"").await;
    insert(&svc, "lexical", vec![0.0, 1.0, 0.0], "needle needle", b"").await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 2,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 text_search should not require an embedder")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["lexical"]);
}

#[tokio::test]
async fn test_invalid_retrieval_mode_error_lists_sql_modes() {
    let svc = setup_without_embedder();

    let err = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 2,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bogus".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect_err("invalid retrieval_mode should be rejected");

    assert_eq!(err.code(), Code::InvalidArgument);
    assert!(err.message().contains("sql"));
    assert!(err.message().contains("structured_sql"));
}

#[tokio::test]
async fn test_bm25_metadata_filter_applies_before_top_k_cutoff() {
    let svc = setup_without_embedder();
    insert(
        &svc,
        "tenant-a-strong",
        vec![1.0, 0.0, 0.0],
        "needle needle needle",
        br#"{"tenant_id":"a"}"#,
    )
    .await;
    insert(
        &svc,
        "tenant-b-match",
        vec![0.0, 1.0, 0.0],
        "needle",
        br#"{"tenant_id":"b"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"tenant_id":"b"}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "bm25".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 filter search failed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["tenant-b-match"]);
}

#[tokio::test]
async fn test_bm25_tag_filter_applies_before_top_k_cutoff() {
    let svc = setup_without_embedder();
    insert(
        &svc,
        "team-a-strong",
        vec![1.0, 0.0, 0.0],
        "needle needle needle",
        br#"{"team":"a"}"#,
    )
    .await;
    insert(
        &svc,
        "team-b-match",
        vec![0.0, 1.0, 0.0],
        "needle",
        br#"{"team":"b"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: Some(TagFilter {
                filter_type: Some(FilterType::Condition(TagCondition {
                    key: "team".into(),
                    value: Some(TagValue {
                        value: Some(TagVal::Text("b".into())),
                    }),
                    op: TagOperator::TagOpEq as i32,
                })),
            }),
            retrieval_mode: "bm25".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 tag filter search failed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["team-b-match"]);
}

#[tokio::test]
async fn test_text_search_rejects_unknown_tag_operator() {
    let svc = setup_without_embedder();

    let err = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: Some(TagFilter {
                filter_type: Some(FilterType::Condition(TagCondition {
                    key: "team".into(),
                    value: Some(TagValue {
                        value: Some(TagVal::Text("b".into())),
                    }),
                    op: 999,
                })),
            }),
            retrieval_mode: "bm25".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect_err("unknown tag operator should be rejected");

    assert_eq!(err.code(), Code::InvalidArgument);
    assert!(err.message().contains("unknown tag operator"));
}

#[tokio::test]
async fn test_bm25_tag_filter_matches_nested_metadata_path() {
    let svc = setup_without_embedder();
    insert(
        &svc,
        "contract-2024-strong",
        vec![1.0, 0.0, 0.0],
        "needle needle needle",
        br#"{"contract":{"customer":"HGC","year":2024}}"#,
    )
    .await;
    insert(
        &svc,
        "contract-2025-match",
        vec![0.0, 1.0, 0.0],
        "needle",
        br#"{"contract":{"customer":"HGC","year":2025}}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: Some(TagFilter {
                filter_type: Some(FilterType::Condition(TagCondition {
                    key: "contract.year".into(),
                    value: Some(TagValue {
                        value: Some(TagVal::Number(2025.0)),
                    }),
                    op: TagOperator::TagOpEq as i32,
                })),
            }),
            retrieval_mode: "bm25".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 nested tag filter search failed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["contract-2025-match"]);
}

#[tokio::test]
async fn test_retrieval_mode_sql_uses_metadata_adapter_without_embedder() {
    let svc = setup_with_sql();
    insert(
        &svc,
        "contract-2025",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"tenant_id":"defai","customer":"HGC","year":2025}"#,
    )
    .await;
    insert(
        &svc,
        "contract-2024",
        vec![0.0, 1.0, 0.0],
        "",
        br#"{"tenant_id":"defai","customer":"HGC","year":2024}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "HGC contract amount".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"tenant_id":"defai","customer":"HGC","year":2025}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql text_search should not require an embedder")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["contract-2025"]);
    assert!(resp.results[0].metadata.contains("\"year\":2025"));

    svc.delete(Request::new(DeleteRequest {
        collection: "test".into(),
        id: "contract-2025".into(),
    }))
    .await
    .expect("delete failed");

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "HGC contract amount".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"tenant_id":"defai","customer":"HGC","year":2025}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql text_search should still succeed after delete")
        .into_inner();
    assert!(resp.results.is_empty());
}

#[tokio::test]
async fn test_retrieval_mode_sql_matches_null_metadata_filter() {
    let svc = setup_with_sql();
    insert(
        &svc,
        "active-contract",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"tenant_id":"defai","deleted_at":null}"#,
    )
    .await;
    insert(
        &svc,
        "missing-deleted-at",
        vec![0.0, 1.0, 0.0],
        "",
        br#"{"tenant_id":"defai"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "active contract".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"tenant_id":"defai","deleted_at":null}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql null filter text_search should succeed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["active-contract"]);
}

#[tokio::test]
async fn test_retrieval_mode_sql_applies_nested_legacy_metadata_filter() {
    let svc = setup_with_sql();
    insert(
        &svc,
        "contract-2025",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"contract":{"customer":"HGC","year":2025,"amount":1200}}"#,
    )
    .await;
    insert(
        &svc,
        "contract-2024",
        vec![0.0, 1.0, 0.0],
        "",
        br#"{"contract":{"customer":"HGC","year":2024,"amount":900}}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "HGC contract amount".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"contract":{"customer":"HGC","year":2025}}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql nested metadata text_search should succeed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["contract-2025"]);
}

#[tokio::test]
async fn test_retrieval_mode_sql_preserves_literal_dotted_legacy_filter_key() {
    let svc = setup_with_sql();
    insert(
        &svc,
        "literal-key",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"contract.year":2025,"customer":"HGC"}"#,
    )
    .await;
    insert(
        &svc,
        "nested-key",
        vec![0.0, 1.0, 0.0],
        "",
        br#"{"contract":{"year":2025},"customer":"HGC"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "HGC contract amount".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"contract.year":2025}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql literal dotted metadata filter should succeed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["literal-key"]);
}

#[tokio::test]
async fn test_retrieval_mode_sql_empty_object_filter_requires_object_value() {
    let svc = setup_with_sql();
    insert(
        &svc,
        "b-object-contract",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"contract":{"customer":"HGC","year":2025}}"#,
    )
    .await;
    insert(
        &svc,
        "a-scalar-contract",
        vec![0.0, 1.0, 0.0],
        "",
        br#"{"contract":"HGC"}"#,
    )
    .await;
    insert(
        &svc,
        "c-no-contract",
        vec![0.0, 0.0, 1.0],
        "",
        br#"{"customer":"HGC"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "HGC contract amount".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"contract":{}}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql empty object metadata filter should succeed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["b-object-contract"]);
}

#[tokio::test]
async fn test_retrieval_mode_sql_array_filter_uses_post_filter_before_top_k_cutoff() {
    let svc = setup_with_sql();
    insert(
        &svc,
        "b-array-match",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"tags":["rust","rag"],"repo":"ax-engine"}"#,
    )
    .await;
    insert(
        &svc,
        "a-array-nonmatch",
        vec![0.0, 1.0, 0.0],
        "",
        br#"{"tags":["rust"],"repo":"ax-engine"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "tagged documents".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"tags":["rust","rag"]}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql array metadata filter should succeed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["b-array-match"]);
}

#[tokio::test]
async fn test_retrieval_mode_sql_applies_tag_filter_before_top_k_cutoff() {
    let svc = setup_with_sql();
    insert(
        &svc,
        "b-match",
        vec![1.0, 0.0, 0.0],
        "",
        br#"{"tenant_id":"defai","customer":"HGC"}"#,
    )
    .await;
    insert(
        &svc,
        "a-nonmatch",
        vec![0.0, 1.0, 0.0],
        "",
        br#"{"tenant_id":"other","customer":"HGC"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "HGC contract amount".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: Some(TagFilter {
                filter_type: Some(FilterType::Condition(TagCondition {
                    key: "tenant_id".into(),
                    value: Some(TagValue {
                        value: Some(TagVal::Text("defai".into())),
                    }),
                    op: TagOperator::TagOpEq as i32,
                })),
            }),
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql tag_filter text_search should succeed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["b-match"]);
}

#[tokio::test]
async fn test_retrieval_mode_sql_pack_builds_context() {
    let svc = setup_with_sql();
    insert(
        &svc,
        "contract-2025",
        vec![1.0, 0.0, 0.0],
        "HGC 2025 contract amount is 1200.",
        br#"{"customer":"HGC","year":2025}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "HGC 2025 contract amount".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: true,
            pack_token_budget: Some(128),
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"customer":"HGC","year":2025}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "sql".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("sql pack text_search should succeed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["contract-2025"]);
    assert!(
        resp.context_pack
            .contains("HGC 2025 contract amount is 1200"),
        "SQL retrieval with pack=true should build source context, got: {}",
        resp.context_pack
    );
}

#[tokio::test]
async fn test_reopened_sql_metadata_rebuilds_from_authoritative_vectors() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(RocksDbBackend::open(dir.path().join("rocksdb")).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage, "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let sql_path = dir.path().join("metadata.sqlite");
    let persist = |id: &str, internal_id: i64, metadata: &[u8]| {
        id_mapping
            .upsert_with_vector(
                &VectorId::new(id),
                InternalId(internal_id),
                &[1.0, 0.0, 0.0],
                metadata,
            )
            .unwrap();
    };

    // Write durable payloads directly so the fixture includes pre-ACL data
    // with absent and JSON-null workspace IDs.
    persist("legacy-missing", 1, br#"{"repo":"prior"}"#);
    persist("legacy-null", 2, br#"{"workspace_id":null,"repo":"7"}"#);
    persist(
        "separate-workspace",
        3,
        br#"{"workspace_id":"other","repo":"7"}"#,
    );
    persist("wrong-type", 4, br#"{"repo":7}"#);
    persist("deleted", 5, br#"{"repo":"7"}"#);
    persist("changed", 6, br#"{"repo":"7"}"#);
    {
        let sql_index = Arc::new(SqliteMetadataIndex::open(&sql_path).unwrap());
        let svc = AkiDbService::new(index.clone(), id_mapping.clone(), "test")
            .with_metadata_sql_index(sql_index);
        assert_eq!(svc.rebuild_sql_metadata_index().unwrap(), 6);
    }

    // A durable mutation can commit while the SQL projection is unavailable.
    persist("legacy-missing", 1, br#"{"repo":"7"}"#);
    persist("changed", 6, br#"{"repo":"prior"}"#);
    id_mapping.mark_deleted(&VectorId::new("deleted")).unwrap();

    let sql_index = Arc::new(SqliteMetadataIndex::open(&sql_path).unwrap());
    let svc = AkiDbService::new(index, id_mapping.clone(), "test")
        .with_metadata_sql_index(sql_index.clone());
    let query_ids = async |workspace: &str| {
        let mut request = Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "registered repositories".into(),
            top_k: 10,
            tag_filter: Some(TagFilter {
                filter_type: Some(FilterType::Condition(TagCondition {
                    key: "repo".into(),
                    value: Some(TagValue {
                        value: Some(TagVal::Text("7".into())),
                    }),
                    op: TagOperator::TagOpEq as i32,
                })),
            }),
            retrieval_mode: "sql".into(),
            ..Default::default()
        });
        let mut ctx = auth_context(&request);
        ctx.workspace_id = workspace.into();
        request.extensions_mut().insert(ctx);

        let mut hits = svc
            .text_search(request)
            .await
            .unwrap()
            .into_inner()
            .results
            .into_iter()
            .map(|result| result.id)
            .collect::<Vec<_>>();
        hits.sort_unstable();
        hits
    };

    assert_eq!(sql_index.stats().unwrap().records, 6);
    assert_eq!(query_ids("default").await, ["legacy-null"]);
    assert_eq!(svc.rebuild_sql_metadata_index().unwrap(), 5);
    assert_eq!(sql_index.stats().unwrap().records, 5);
    assert_eq!(
        query_ids("default").await,
        ["legacy-missing", "legacy-null"]
    );
    assert_eq!(query_ids("other").await, ["separate-workspace"]);
}

#[tokio::test]
async fn test_hybrid_with_empty_lexical_degrades_to_dense() {
    let svc = setup();
    // No text => lexical index stays empty.
    insert(&svc, "a", vec![1.0, 0.0, 0.0], "", b"").await;
    insert(&svc, "b", vec![0.5, 0.5, 0.0], "", b"").await;
    insert(&svc, "c", vec![0.0, 1.0, 0.0], "", b"").await;

    let dense = search(&svc, "anything", 3, false, None, None).await;
    let hybrid = search(&svc, "anything", 3, true, None, None).await;
    assert_eq!(ids(&dense), vec!["a", "b", "c"]);
    assert_eq!(
        ids(&hybrid),
        ids(&dense),
        "empty lexical must not change order"
    );
}

#[tokio::test]
async fn duplicate_replacement_is_visible_in_all_retrieval_modes_before_restart() {
    let svc = setup();
    for row in 0..260 {
        insert(&svc, &row.to_string(), vec![1.0, 0.0, 0.0], "sales", b"").await;
    }
    for row in 0..260 {
        svc.delete(Request::new(DeleteRequest {
            collection: "test".into(),
            id: row.to_string(),
        }))
        .await
        .unwrap();
    }
    insert(&svc, "new", vec![1.0, 0.0, 0.0], "sales per customer", b"").await;

    // "turnover" has no lexical overlap, so BM25 cannot mask a dense miss.
    for (mode, query) in [
        ("vector", "turnover"),
        ("hybrid", "turnover"),
        ("bm25", "sales"),
    ] {
        let response = svc
            .text_search(Request::new(TextSearchRequest {
                collection: "test".into(),
                text: query.into(),
                top_k: 10,
                retrieval_mode: mode.into(),
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();
        let ids: Vec<_> = response.results.iter().map(|hit| hit.id.as_str()).collect();
        assert_eq!(ids, ["new"], "{mode}");
    }
}

#[tokio::test]
async fn test_delete_removes_from_hybrid_results() {
    let svc = setup();
    insert(&svc, "keep", vec![1.0, 0.0, 0.0], "alpha", b"").await;
    insert(&svc, "drop", vec![0.0, 1.0, 0.0], "alpha beta", b"").await;

    let before = search(&svc, "alpha", 10, true, None, None).await;
    assert!(ids(&before).contains(&"drop".to_string()));

    svc.delete(Request::new(DeleteRequest {
        collection: "test".into(),
        id: "drop".into(),
    }))
    .await
    .expect("delete failed");

    let after = search(&svc, "alpha", 10, true, None, None).await;
    assert!(
        !ids(&after).contains(&"drop".to_string()),
        "deleted doc must be gone"
    );
    assert!(ids(&after).contains(&"keep".to_string()));
}

#[tokio::test]
async fn test_insert_upsert_empty_text_removes_stale_bm25_document() {
    let svc = setup_without_embedder();
    insert(
        &svc,
        "doc",
        vec![1.0, 0.0, 0.0],
        "needle old source text",
        b"",
    )
    .await;

    let before = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 search failed")
        .into_inner();
    assert_eq!(before.results[0].id, "doc");

    insert(&svc, "doc", vec![1.0, 0.0, 0.0], "", b"").await;

    let after = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 search after upsert failed")
        .into_inner();
    assert!(
        after.results.is_empty(),
        "empty-text upsert should clear stale lexical text, got {:?}",
        after
            .results
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn test_batch_insert_upsert_empty_text_removes_stale_bm25_document() {
    let svc = setup_without_embedder();
    insert(
        &svc,
        "doc",
        vec![1.0, 0.0, 0.0],
        "needle old source text",
        b"",
    )
    .await;

    svc.insert_batch(Request::new(InsertBatchRequest {
        collection: "test".into(),
        vectors: vec![Vector {
            id: "doc".into(),
            embedding: vec![1.0, 0.0, 0.0],
            metadata: vec![],
            text: String::new(),
        }],
    }))
    .await
    .expect("batch upsert failed");

    let after = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 search after batch upsert failed")
        .into_inner();
    assert!(
        after.results.is_empty(),
        "batch empty-text upsert should clear stale lexical text, got {:?}",
        after
            .results
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn test_batch_insert_rejects_invalid_vectors_without_indexing_text() {
    let svc = setup_without_embedder();

    let resp = svc
        .insert_batch(Request::new(InsertBatchRequest {
            collection: "test".into(),
            vectors: vec![
                Vector {
                    id: "".into(),
                    embedding: vec![1.0, 0.0, 0.0],
                    metadata: b"{}".to_vec(),
                    text: "needle invalid empty id".into(),
                },
                Vector {
                    id: "nan-vector".into(),
                    embedding: vec![f32::NAN, 0.0, 0.0],
                    metadata: b"{}".to_vec(),
                    text: "needle invalid nan".into(),
                },
                Vector {
                    id: "valid-vector".into(),
                    embedding: vec![1.0, 0.0, 0.0],
                    metadata: b"{}".to_vec(),
                    text: "needle valid document".into(),
                },
            ],
        }))
        .await
        .expect("batch insert should return partial failure")
        .into_inner();

    assert!(!resp.success);
    assert_eq!(resp.inserted_count, 1);
    assert_eq!(resp.failed_ids, vec!["", "nan-vector"]);

    let search = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 search after partial batch insert failed")
        .into_inner();

    let got: Vec<&str> = search.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["valid-vector"]);
}

#[tokio::test]
async fn test_pack_returns_cited_context() {
    let svc = setup();
    seed_disagreeing(&svc).await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 3,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: true,
            pack_token_budget: Some(1024),
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    // The pack should contain the top doc's source text and a citation marker.
    assert!(
        !resp.context_pack.is_empty(),
        "expected a non-empty context pack"
    );
    assert!(resp.context_pack.contains("needle in the document"));
    assert!(
        resp.context_pack.contains("[doc_both]"),
        "expected a citation marker, got: {}",
        resp.context_pack
    );
}

#[tokio::test]
async fn test_pack_respects_token_budget() {
    let svc = setup();
    seed_disagreeing(&svc).await;

    // A tiny budget must drop passages: the pack is far shorter than all text.
    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 3,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: true,
            pack_token_budget: Some(3),
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    // At most the first passage fits a 3-token budget.
    let word_count = resp.context_pack.split_whitespace().count();
    assert!(word_count <= 3, "budget exceeded: {} words", word_count);
}

#[tokio::test]
async fn test_no_pack_leaves_context_empty() {
    let svc = setup();
    seed_disagreeing(&svc).await;
    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 3,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();
    assert!(resp.context_pack.is_empty());
}

#[tokio::test]
async fn test_text_search_accepts_long_multibyte_query() {
    let svc = setup_without_embedder();
    let query = "測試".repeat(30);

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: query,
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("long multibyte text_search should not panic")
        .into_inner();

    assert!(resp.results.is_empty());
    assert!(resp.context_pack.is_empty());
}

#[tokio::test]
async fn test_lexical_index_persists_across_restart() {
    let dir = tempfile::tempdir().unwrap().keep();
    let storage = Arc::new(RocksDbBackend::open(&dir).unwrap());

    // "Process A": insert documents with source text (persists text to storage).
    {
        let id_mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
        let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
        let svc_a = AkiDbService::new(index, id_mapping, "test")
            .with_embedding_provider(Arc::new(StubEmbedder));
        insert(&svc_a, "doc1", vec![1.0, 0.0, 0.0], "needle alpha", b"").await;
        insert(
            &svc_a,
            "doc2",
            vec![0.0, 1.0, 0.0],
            "needle beta gamma",
            b"",
        )
        .await;
    }

    // "Process B": a fresh service (empty in-memory indexes) over the same
    // storage, as if the server restarted.
    let id_mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let svc_b = AkiDbService::new(index, id_mapping, "test")
        .with_embedding_provider(Arc::new(StubEmbedder));

    // Before rebuild, the lexical index is empty.
    let before = search(&svc_b, "needle", 10, true, None, None).await;
    assert!(
        before.is_empty(),
        "expected empty before rebuild, got {:?}",
        ids(&before)
    );

    let loaded = svc_b.rebuild_lexical_index();
    assert_eq!(loaded, 2, "both persisted documents should be rebuilt");

    // After rebuild, lexical retrieval finds the persisted docs (the dense index
    // is empty in this fresh process, so matches come from the rebuilt lexical).
    let after = ids(&search(&svc_b, "needle", 10, true, None, None).await);
    assert!(after.contains(&"doc1".to_string()), "got {after:?}");
    assert!(after.contains(&"doc2".to_string()), "got {after:?}");
}

#[tokio::test]
async fn test_rebuild_lexical_index_removes_stale_in_memory_text() {
    let dir = tempfile::tempdir().unwrap().keep();
    let storage = Arc::new(RocksDbBackend::open(&dir).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let svc = AkiDbService::new(index, id_mapping.clone(), "test");

    id_mapping
        .upsert_with_vector(
            &ax_db_common::VectorId::new("stale"),
            ax_db_common::InternalId(1),
            &[1.0, 0.0, 0.0],
            b"{}",
        )
        .unwrap();
    id_mapping
        .store_text(&ax_db_common::VectorId::new("stale"), "needle old text")
        .unwrap();
    assert_eq!(svc.rebuild_lexical_index(), 1);

    let before = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 search failed")
        .into_inner();
    assert_eq!(before.results[0].id, "stale");

    id_mapping
        .delete_text(&ax_db_common::VectorId::new("stale"))
        .unwrap();
    assert_eq!(svc.rebuild_lexical_index(), 0);

    let after = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 search after rebuild failed")
        .into_inner();
    assert!(
        after.results.is_empty(),
        "rebuild should remove in-memory text missing from durable store, got {:?}",
        after
            .results
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn failed_lexical_rebuild_preserves_the_existing_projection() {
    use ax_db_storage::StorageBackend;

    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
    let mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let service = AkiDbService::new(index, mapping.clone(), "test");
    insert(
        &service,
        "a-existing",
        vec![1.0, 0.0, 0.0],
        "needle original",
        b"",
    )
    .await;
    let request = || {
        Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 1,
            retrieval_mode: "bm25".into(),
            pack: true,
            ..Default::default()
        })
    };
    mapping
        .store_text(&VectorId::new("a-existing"), "needle replacement")
        .unwrap();
    // The invalid row sorts after the existing document, so processing the
    // valid document cannot publish a partially rebuilt index.
    let invalid_key = b"txt:4:testz-corrupt";
    storage.put(invalid_key, &[0xff]).unwrap();
    assert!(matches!(
        service.try_rebuild_lexical_index(),
        Err(ax_db_common::AkiDbError::SerializationError(_))
    ));
    let preserved = service.text_search(request()).await.unwrap().into_inner();
    assert_eq!(preserved.results[0].id, "a-existing");
    assert!(preserved.context_pack.contains("needle original"));

    storage.delete(invalid_key).unwrap();
    assert_eq!(service.try_rebuild_lexical_index().unwrap(), 1);
    let rebuilt = service.text_search(request()).await.unwrap().into_inner();
    assert!(rebuilt.context_pack.contains("needle replacement"));
}

#[tokio::test]
async fn test_rebuild_lexical_index_skips_deleted_vectors_with_stale_text() {
    let dir = tempfile::tempdir().unwrap().keep();
    let storage = Arc::new(RocksDbBackend::open(&dir).unwrap());
    let id_mapping = Arc::new(IdMapping::new(storage, "test"));
    let index = Arc::new(HnswIndex::new(HnswConfig::new(DIMS)).unwrap());
    let svc = AkiDbService::new(index, id_mapping.clone(), "test");

    let stale_id = ax_db_common::VectorId::new("deleted-doc");
    id_mapping
        .upsert_with_vector(
            &stale_id,
            ax_db_common::InternalId(1),
            &[1.0, 0.0, 0.0],
            b"{}",
        )
        .unwrap();
    id_mapping
        .store_text(&stale_id, "needle deleted source text")
        .unwrap();
    id_mapping.mark_deleted(&stale_id).unwrap();

    assert_eq!(svc.rebuild_lexical_index(), 0);

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "bm25".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("bm25 search after rebuild failed")
        .into_inner();
    assert!(
        resp.results.is_empty(),
        "rebuild should skip durable text for deleted vectors, got {:?}",
        resp.results
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn test_rerank_promotes_query_term_match() {
    let svc = setup();
    // doc_dense is closest by embedding but lacks the query term; doc_match is
    // farther but contains it.
    insert(&svc, "doc_dense", vec![1.0, 0.0, 0.0], "haystack only", b"").await;
    insert(&svc, "doc_match", vec![0.9, 0.1, 0.0], "needle needle", b"").await;

    // Dense-only ordering: doc_dense first.
    let plain = ids(&search(&svc, "needle", 10, false, None, None).await);
    assert_eq!(plain.first().map(String::as_str), Some("doc_dense"));

    // With reranking, the query-term match is promoted to the top.
    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: true,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();
    assert_eq!(
        resp.results.first().map(|r| r.id.as_str()),
        Some("doc_match")
    );
}

#[tokio::test]
async fn test_diversity_demotes_near_duplicate() {
    let svc = setup();
    // a and a_dup are near-identical embeddings; b is orthogonal. All match the
    // query term equally, so relevance ranks a, a_dup, b.
    insert(&svc, "a", vec![1.0, 0.0, 0.0], "needle one", b"").await;
    insert(&svc, "a_dup", vec![0.99, 0.01, 0.0], "needle two", b"").await;
    insert(&svc, "b", vec![0.0, 1.0, 0.0], "needle three", b"").await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 3,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: true,
            mmr_lambda: Some(0.5),
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();
    let order: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(order[0], "a", "most relevant stays first");
    assert_eq!(
        order[1], "b",
        "diverse item promoted above the near-duplicate"
    );
    assert_eq!(order[2], "a_dup");
}

#[tokio::test]
async fn test_diversity_backfills_after_score_threshold_and_grouping() {
    let svc = setup_without_embedder();
    for (id, embedding, metadata) in [
        ("a", vec![1.0, 0.0, 0.0], br#"{"group":"shared"}"#),
        ("b", vec![-1.0, 0.0, 0.0], br#"{"group":"shared"}"#),
        ("c", vec![0.0, 1.0, 0.0], br#"{"group":"unique"}"#),
    ] {
        insert(&svc, id, embedding, "needle", metadata).await;
    }

    let request = TextSearchRequest {
        collection: "test".into(),
        text: "needle".into(),
        top_k: 1,
        retrieval_mode: "bm25".into(),
        diversity: true,
        ..Default::default()
    };
    let plain = svc
        .text_search(Request::new(request.clone()))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(plain.results.len(), 1);
    assert_eq!(plain.results[0].id, "a");
    assert!(plain.results[0].score < 0.3);

    // The first pick has its raw BM25 score. The antipodal second pick's
    // diversity bonus takes its MMR score above the cutoff.
    let filtered = svc
        .text_search(Request::new(TextSearchRequest {
            score_threshold: Some(0.3),
            ..request.clone()
        }))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(filtered.results.len(), 1);
    assert_eq!(filtered.results[0].id, "b");
    assert!(filtered.results[0].score > 0.3);

    let grouped = svc
        .text_search(Request::new(TextSearchRequest {
            top_k: 2,
            group_by: "group".into(),
            ..request
        }))
        .await
        .unwrap()
        .into_inner();
    let ids: Vec<_> = grouped.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(ids, ["a", "c"]);
}

#[tokio::test]
async fn test_diversity_rejects_invalid_mmr_lambda() {
    let svc = setup();

    for lambda in [f32::NAN, 1.1] {
        let err = svc
            .text_search(Request::new(TextSearchRequest {
                collection: "test".into(),
                text: "needle".into(),
                top_k: 3,
                nprobe: None,
                hybrid: true,
                dense_weight: None,
                lexical_weight: None,
                pack: false,
                pack_token_budget: None,
                rerank: false,
                diversity: true,
                mmr_lambda: Some(lambda),
                filter: vec![],
                tag_filter: None,
                retrieval_mode: String::new(),
                score_threshold: None,
                group_by: String::new(),
                group_size: None,
                graph_max_depth: None,
                graph_per_seed_fanout: None,
                graph_max_expanded_nodes: None,
                include_diagnostics: false,
            }))
            .await
            .expect_err("invalid mmr_lambda should be rejected");

        assert_eq!(err.code(), Code::InvalidArgument);
        assert!(err.message().contains("mmr_lambda"));
    }
}

async fn pack_for(
    svc: &AkiDbService<HnswIndex, RocksDbBackend>,
    query: &str,
    top_k: u32,
) -> String {
    svc.text_search(Request::new(TextSearchRequest {
        collection: "test".into(),
        text: query.into(),
        top_k,
        nprobe: None,
        hybrid: true,
        dense_weight: None,
        lexical_weight: None,
        pack: true,
        pack_token_budget: Some(1024),
        rerank: false,
        diversity: false,
        mmr_lambda: None,
        filter: vec![],
        tag_filter: None,
        retrieval_mode: "graph_hybrid".into(),
        score_threshold: None,
        group_by: String::new(),
        group_size: None,
        graph_max_depth: None,
        graph_per_seed_fanout: None,
        graph_max_expanded_nodes: None,
        include_diagnostics: false,
    }))
    .await
    .expect("text_search failed")
    .into_inner()
    .context_pack
}

#[tokio::test]
async fn test_pack_expands_child_to_parent() {
    let svc = setup();
    // Parent: full context, embedding orthogonal to the query and no query term,
    // so it is not itself retrieved. Child: matches query, points at the parent.
    insert(
        &svc,
        "P",
        vec![0.0, 0.0, 1.0],
        "the complete section with lots of detail and context",
        b"",
    )
    .await;
    insert(
        &svc,
        "C",
        vec![1.0, 0.0, 0.0],
        "needle marker",
        br#"{"parent_id":"P"}"#,
    )
    .await;

    let pack = pack_for(&svc, "needle", 5).await;
    assert!(
        pack.contains("complete section"),
        "parent context expected, got: {pack}"
    );
    assert!(
        pack.contains("[P]"),
        "parent citation expected, got: {pack}"
    );
}

#[tokio::test]
async fn test_pack_dedups_siblings_to_single_parent() {
    let svc = setup();
    insert(
        &svc,
        "P",
        vec![0.0, 0.0, 1.0],
        "shared parent context body",
        b"",
    )
    .await;
    insert(
        &svc,
        "C1",
        vec![1.0, 0.0, 0.0],
        "needle alpha",
        br#"{"parent_id":"P"}"#,
    )
    .await;
    insert(
        &svc,
        "C2",
        vec![0.9, 0.1, 0.0],
        "needle beta",
        br#"{"parent_id":"P"}"#,
    )
    .await;

    let pack = pack_for(&svc, "needle", 5).await;
    let occurrences = pack.matches("shared parent context body").count();
    assert_eq!(
        occurrences, 1,
        "parent must appear once for sibling children, got: {pack}"
    );
}

#[tokio::test]
async fn test_pack_includes_graph_related_chunk() {
    let (svc, graph) = setup_with_graph();
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        b"",
    )
    .await;
    insert(
        &svc,
        "related",
        vec![0.0, 0.0, 1.0],
        "graph expanded implementation context",
        b"",
    )
    .await;

    graph
        .upsert_node(GraphNode::new("chunk:anchor", NodeKind::Chunk))
        .unwrap();
    graph
        .upsert_node(GraphNode::new("chunk:related", NodeKind::Chunk))
        .unwrap();
    graph
        .upsert_edge(GraphEdge::new(
            "anchor-related",
            "chunk:anchor",
            "chunk:related",
            EdgeKind::RelatedTo,
        ))
        .unwrap();

    for diversity in [false, true] {
        let response = svc
            .text_search(Request::new(TextSearchRequest {
                collection: "test".into(),
                text: "needle".into(),
                top_k: 1,
                hybrid: true,
                pack: true,
                pack_token_budget: Some(1024),
                diversity,
                retrieval_mode: "graph_hybrid".into(),
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].id, "anchor");
        let pack = response.context_pack_v1.unwrap();
        assert!(pack.text.contains("needle anchor text"));
        assert!(pack.text.contains("graph expanded implementation context"));
        assert!(pack
            .items
            .iter()
            .any(|item| item.chunk_id == "related" && item.reason == "graph_expansion"));
    }
}

#[tokio::test]
async fn diversity_pack_resumes_after_the_page_until_the_last_graph_hit() {
    let (svc, _) = setup_with_graph();
    insert(
        &svc,
        "a-anchor",
        vec![1.0, 0.0, 0.0],
        "needle",
        br#"{"calls":["b-orthogonal","c-opposite"]}"#,
    )
    .await;
    for (id, vector, text) in [
        ("b-orthogonal", vec![0.0, 1.0, 0.0], "orthogonal"),
        ("c-opposite", vec![-1.0, 0.0, 0.0], "opposite"),
        ("z-plain", vec![1.0, 0.0, 0.0], "needle"),
    ] {
        insert(&svc, id, vector, text, b"").await;
    }

    // The last lexical hit is a duplicate embedding. Both graph hits outrank
    // it under MMR, in the reverse of their original tie-break order.
    let expected = ["a-anchor", "c-opposite", "b-orthogonal"];
    for top_k in 1..=3 {
        let reply = svc
            .text_search(Request::new(TextSearchRequest {
                collection: "test".into(),
                text: "needle".into(),
                retrieval_mode: "graph".into(),
                graph_max_depth: Some(1),
                top_k,
                diversity: true,
                mmr_lambda: Some(0.0),
                pack: true,
                include_diagnostics: true,
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();
        let ids: Vec<_> = reply.results.iter().map(|row| row.id.as_str()).collect();
        assert_eq!(ids, expected[..top_k as usize]);
        let pack = reply.context_pack_v1.unwrap();
        let packed: Vec<_> = pack
            .items
            .iter()
            .map(|item| item.chunk_id.as_str())
            .collect();
        assert_eq!(packed, expected);
        assert_eq!(reply.diagnostics.unwrap().graph_expansions.len(), 2);
        assert!(!pack.candidate_limited);
    }
}

#[tokio::test]
async fn test_graph_mode_returns_graph_expanded_results() {
    let (svc, graph) = setup_with_graph();
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        b"",
    )
    .await;
    insert(
        &svc,
        "related",
        vec![0.0, 0.0, 1.0],
        "graph result context",
        b"",
    )
    .await;

    graph
        .upsert_node(GraphNode::new("chunk:anchor", NodeKind::Chunk))
        .unwrap();
    graph
        .upsert_node(GraphNode::new("chunk:related", NodeKind::Chunk))
        .unwrap();
    graph
        .upsert_edge(GraphEdge::new(
            "anchor-related-result",
            "chunk:anchor",
            "chunk:related",
            EdgeKind::RelatedTo,
        ))
        .unwrap();

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 2,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "graph".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["anchor", "related"]);
}

#[tokio::test]
async fn test_graph_depth_defaults_to_one_and_explicit_two_hops_returns_evidence() {
    let (svc, graph) = setup_with_graph();
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        b"",
    )
    .await;
    insert(
        &svc,
        "terminal",
        vec![0.0, 0.0, 1.0],
        "two hop terminal context",
        b"",
    )
    .await;

    graph
        .upsert_node(GraphNode::new("chunk:anchor", NodeKind::Chunk))
        .unwrap();
    graph
        .upsert_node(GraphNode::new("entity:invoice-7", NodeKind::Entity))
        .unwrap();
    graph
        .upsert_node(GraphNode::new("chunk:terminal", NodeKind::Chunk))
        .unwrap();
    for edge in [
        GraphEdge::new(
            "anchor-invoice",
            "chunk:anchor",
            "entity:invoice-7",
            EdgeKind::Mentions,
        ),
        GraphEdge::new(
            "invoice-terminal",
            "entity:invoice-7",
            "chunk:terminal",
            EdgeKind::RelatedTo,
        ),
    ] {
        graph
            .upsert_edge(
                edge.with_property("predicate", serde_json::json!("references"))
                    .with_property(
                        "source_uri",
                        serde_json::json!("s3://knowledge/invoice-7.pdf"),
                    )
                    .with_property("source_version", serde_json::json!("etag-7"))
                    .with_property("evidence_chunk_ids", serde_json::json!(["chunk:anchor"]))
                    .with_property("confidence", serde_json::json!(1.0)),
            )
            .unwrap();
    }

    let request = |graph_max_depth, include_diagnostics| {
        Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 2,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "graph".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth,
            graph_per_seed_fanout: Some(8),
            graph_max_expanded_nodes: Some(8),
            include_diagnostics,
        })
    };

    let one_hop = svc
        .text_search(request(None, true))
        .await
        .expect("one-hop graph search failed")
        .into_inner();
    let one_hop_diagnostics = one_hop.diagnostics.expect("diagnostics required");
    assert_eq!(one_hop_diagnostics.graph_depth, 1);
    assert!(
        one_hop_diagnostics
            .graph_expansions
            .iter()
            .all(|expansion| expansion.result_id != "terminal"),
        "the default one-hop traversal must not claim two-hop evidence"
    );

    let two_hop = svc
        .text_search(request(Some(2), true))
        .await
        .expect("two-hop graph search failed")
        .into_inner();
    assert!(two_hop.results.iter().any(|result| result.id == "terminal"));

    let without_diagnostics = svc
        .text_search(request(Some(2), false))
        .await
        .expect("two-hop graph search without diagnostics failed")
        .into_inner();
    assert!(without_diagnostics.diagnostics.is_none());
    assert_eq!(without_diagnostics.results, two_hop.results);
    let diagnostics = two_hop.diagnostics.expect("diagnostics required");
    assert_eq!(diagnostics.graph_depth, 2);
    assert_eq!(diagnostics.graph_max_expanded_nodes, 8);
    let terminal = diagnostics
        .graph_expansions
        .iter()
        .find(|expansion| expansion.result_id == "terminal")
        .expect("terminal expansion evidence required");
    assert_eq!(terminal.hop, 2);
    assert_eq!(terminal.path.len(), 2);
    assert!(terminal.score_contribution.is_finite());
    assert!(terminal.score_contribution >= 0.0);
    assert!(terminal.path.iter().all(|edge| {
        edge.source_uri == "s3://knowledge/invoice-7.pdf"
            && edge.source_version == "etag-7"
            && edge.evidence_chunk_ids == ["chunk:anchor"]
            && (edge.confidence - 1.0).abs() < f32::EPSILON
    }));
}

#[tokio::test]
async fn graph_filters_before_the_expansion_limit_and_reports_truncation() {
    let (svc, _) = setup_with_graph();
    let file = "src/budget.rs";
    for (id, eligible) in [("a-rejected", false), ("b-eligible", true)] {
        let metadata = serde_json::to_vec(&serde_json::json!({
            "file": file,
            "eligible": eligible,
        }))
        .unwrap();
        insert(&svc, id, vec![1.0, 0.0, 0.0], "graph context", &metadata).await;
    }

    let request = |top_k, fanout, include_diagnostics| {
        Request::new(TextSearchRequest {
            collection: "test".into(),
            text: file.into(),
            top_k,
            retrieval_mode: "graph".into(),
            filter: br#"{"eligible":true}"#.to_vec(),
            graph_max_expanded_nodes: Some(1),
            graph_per_seed_fanout: fanout,
            include_diagnostics,
            pack: true,
            ..Default::default()
        })
    };
    let ids = |response: &ax_db_grpc::proto::SearchResponse| {
        response
            .results
            .iter()
            .map(|row| row.id.clone())
            .collect::<Vec<_>>()
    };

    // The rejected first chunk cannot consume the sole result slot. Reaching
    // exactly one eligible result after exhausting the graph is a complete scan.
    let exact = svc
        .text_search(request(1, None, true))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(ids(&exact), ["b-eligible"]);
    assert_eq!(exact.candidate_limited, Some(false));
    let diagnostics = exact.diagnostics.unwrap();
    assert_eq!(diagnostics.graph_expanded_nodes, 1);
    assert!(!diagnostics.graph_truncated);
    assert_eq!(diagnostics.graph_expansions[0].result_id, "b-eligible");

    let fanout = svc
        .text_search(request(1, Some(1), true))
        .await
        .unwrap()
        .into_inner();
    assert!(fanout.results.is_empty());
    assert_eq!(fanout.candidate_limited, Some(true));
    assert!(fanout.diagnostics.unwrap().graph_truncated);
    assert!(fanout.context_pack_v1.unwrap().candidate_limited);

    let metadata =
        serde_json::to_vec(&serde_json::json!({"file": file, "eligible": true})).unwrap();
    insert(
        &svc,
        "c-eligible",
        vec![1.0, 0.0, 0.0],
        "graph context",
        &metadata,
    )
    .await;

    // Evidence can report a shortened graph even when the requested page is full.
    let full = svc
        .text_search(request(1, None, true))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(ids(&full), ["b-eligible"]);
    assert_eq!(full.candidate_limited, Some(false));
    assert!(full.diagnostics.unwrap().graph_truncated);

    let underfilled = svc
        .text_search(request(2, None, false))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(ids(&underfilled), ["b-eligible"]);
    assert_eq!(underfilled.candidate_limited, Some(true));
    assert!(underfilled.context_pack_v1.unwrap().candidate_limited);
    assert!(underfilled.diagnostics.is_none());

    let svc = svc.with_filter_settings(ax_db_common::config::FilterSettings {
        max_postfilter_candidates: 1,
        ..Default::default()
    });
    let capped_scan = svc
        .text_search(request(1, None, true))
        .await
        .unwrap()
        .into_inner();
    assert!(capped_scan.results.is_empty());
    assert_eq!(capped_scan.candidate_limited, Some(true));
    assert!(capped_scan.diagnostics.unwrap().graph_truncated);
}

#[tokio::test]
async fn graph_pack_keeps_workspace_and_group_limits_beyond_the_response() {
    let (svc, _) = setup_with_graph();
    let mut other = Request::new(InsertRequest {
        collection: "test".into(),
        id: "a-foreign".into(),
        vector: vec![0.0, 1.0, 0.0],
        metadata: br#"{"group":"foreign"}"#.to_vec(),
        text: "unrelated private text".into(),
    });
    let mut ctx = auth_context(&other);
    ctx.workspace_id = "other".into();
    other.extensions_mut().insert(ctx);
    svc.insert(other).await.unwrap();
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle",
        br#"{"group":"same","calls":["a-foreign","b-full","c-eligible"]}"#,
    )
    .await;
    insert(
        &svc,
        "b-full",
        vec![0.0, 1.0, 0.0],
        "full group",
        br#"{"group":"same"}"#,
    )
    .await;
    insert(
        &svc,
        "c-eligible",
        vec![0.0, 0.0, 1.0],
        "useful",
        br#"{"group":"other"}"#,
    )
    .await;
    let reply = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 1,
            retrieval_mode: "graph".into(),
            graph_max_expanded_nodes: Some(2),
            group_by: "group".into(),
            include_diagnostics: true,
            pack: true,
            ..Default::default()
        }))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(reply.results.len(), 1);
    assert_eq!(reply.results[0].id, "anchor");
    let pack = reply.context_pack_v1.unwrap();
    assert_eq!(pack.items.len(), 2);
    assert_eq!(pack.items[0].chunk_id, "anchor");
    assert_eq!(pack.items[1].chunk_id, "c-eligible");
    assert!(!pack.text.contains("private"));
    assert!(!pack.text.contains("full group"));
    let trace = reply.diagnostics.unwrap();
    assert!(!trace.graph_truncated);
    assert_eq!(trace.graph_expansions.len(), 1);
    assert_eq!(trace.graph_expansions[0].result_id, "c-eligible");
}

#[tokio::test]
async fn graph_hybrid_filters_related_chunks_from_a_ranked_seed() {
    let (svc, graph) = setup_with_graph();
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle",
        br#"{"eligible":true}"#,
    )
    .await;
    for (id, metadata) in [
        ("a-rejected", br#"{"eligible":false}"#.as_slice()),
        ("b-eligible", br#"{"eligible":true}"#.as_slice()),
    ] {
        insert(&svc, id, vec![0.0, 1.0, 0.0], "unrelated text", metadata).await;
        graph
            .upsert_edge(GraphEdge::new(
                id,
                "chunk:anchor",
                format!("chunk:{id}"),
                EdgeKind::RelatedTo,
            ))
            .unwrap();
    }

    let response = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 2,
            retrieval_mode: "graph_hybrid".into(),
            filter: br#"{"eligible":true}"#.to_vec(),
            graph_max_expanded_nodes: Some(1),
            include_diagnostics: true,
            ..Default::default()
        }))
        .await
        .unwrap()
        .into_inner();

    assert_eq!(
        response
            .results
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        ["anchor", "b-eligible"]
    );
    assert_eq!(response.candidate_limited, Some(false));
    let diagnostics = response.diagnostics.unwrap();
    assert!(!diagnostics.graph_truncated);
    assert_eq!(diagnostics.graph_expansions.len(), 1);
    assert_eq!(diagnostics.graph_expansions[0].seed_id, "anchor");
    assert_eq!(diagnostics.graph_expansions[0].result_id, "b-eligible");
}

#[tokio::test]
async fn graph_improves_an_admitted_chunk_after_the_expansion_limit_is_full() {
    let (svc, graph) = setup_with_graph();
    for (id, metadata) in [
        ("a-overflow", br#"{"eligible":false}"#.as_slice()),
        ("winner", br#"{"eligible":true}"#.as_slice()),
    ] {
        insert(&svc, id, vec![0.0, 1.0, 0.0], "secondary passage", metadata).await;
    }
    for (id, kind) in [
        ("file:src/indirect.rs", NodeKind::File),
        ("file:src/direct.rs", NodeKind::File),
        ("file:src/tied.rs", NodeKind::File),
        ("entity:bridge", NodeKind::Entity),
    ] {
        graph.upsert_node(GraphNode::new(id, kind)).unwrap();
    }
    for (id, from, to) in [
        ("indirect-bridge", "file:src/indirect.rs", "entity:bridge"),
        ("bridge-winner", "entity:bridge", "chunk:winner"),
        ("overflow", "file:src/direct.rs", "chunk:a-overflow"),
        ("direct-winner", "file:src/direct.rs", "chunk:winner"),
        ("tied-winner", "file:src/tied.rs", "chunk:winner"),
    ] {
        graph
            .upsert_edge(GraphEdge::new(id, from, to, EdgeKind::RelatedTo))
            .unwrap();
    }

    let request = |text: &str, include_diagnostics, filter: Vec<u8>| {
        Request::new(TextSearchRequest {
            collection: "test".into(),
            text: text.into(),
            top_k: 2,
            retrieval_mode: "graph".into(),
            filter,
            graph_max_depth: Some(2),
            graph_max_expanded_nodes: Some(1),
            include_diagnostics,
            ..Default::default()
        })
    };
    let query = "src/indirect.rs src/direct.rs src/tied.rs";
    let prior = svc
        .text_search(request("src/indirect.rs", true, Vec::new()))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(prior.results[0].id, "winner");
    assert_eq!(prior.diagnostics.unwrap().graph_expansions[0].hop, 2);

    let updated = svc
        .text_search(request(query, true, Vec::new()))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(updated.results.len(), 1);
    assert_eq!(updated.results[0].id, "winner");
    assert!(updated.results[0].score > prior.results[0].score);
    assert_eq!(updated.candidate_limited, Some(true));
    let diagnostics = updated.diagnostics.unwrap();
    assert!(diagnostics.graph_truncated);
    assert_eq!(diagnostics.graph_expanded_nodes, 1);
    assert_eq!(diagnostics.graph_expansions.len(), 1);
    let winner = &diagnostics.graph_expansions[0];
    assert_eq!(winner.seed_id, "file:src/direct.rs");
    assert_eq!(winner.hop, 1);
    assert_eq!(winner.score_contribution, updated.results[0].score);
    assert_eq!(winner.path[0].edge_id, "direct-winner");

    let without_diagnostics = svc
        .text_search(request(query, false, Vec::new()))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(without_diagnostics.results, updated.results);
    assert_eq!(without_diagnostics.candidate_limited, Some(true));

    let complete = svc
        .text_search(request(query, true, br#"{"eligible":true}"#.to_vec()))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(complete.results, updated.results);
    assert_eq!(complete.candidate_limited, Some(false));
    assert!(!complete.diagnostics.unwrap().graph_truncated);
}

#[tokio::test]
async fn test_context_pack_v1_preserves_canonical_versioned_citation() {
    let svc = setup();
    insert(
        &svc,
        "chunk-a",
        vec![1.0, 0.0, 0.0],
        "needle grounded context",
        br#"{
            "document_id":"doc-a",
            "document_version":"revision-7",
            "source_uri":"s3://knowledge/doc-a",
            "source_version":"etag-7",
            "content_hash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            "start_offset":10,
            "end_offset":33,
            "generation_id":"generation-a"
        }"#,
    )
    .await;

    let response = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 1,
            nprobe: None,
            hybrid: false,
            dense_weight: None,
            lexical_weight: None,
            pack: true,
            pack_token_budget: Some(64),
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: "vector".into(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: true,
        }))
        .await
        .expect("packed search failed")
        .into_inner();

    let pack = response.context_pack_v1.expect("typed pack required");
    assert_eq!(pack.schema_version, "akidb.context-pack.v1");
    assert_eq!(pack.text, response.context_pack);
    assert!(pack.used_tokens <= pack.token_budget);
    assert_eq!(pack.items.len(), 1);
    let item = &pack.items[0];
    assert_eq!(item.chunk_id, "chunk-a");
    assert_eq!(item.reason, "direct_match");
    let citation = item.citation.as_ref().expect("citation required");
    assert_eq!(citation.document_id, "doc-a");
    assert_eq!(citation.document_version, "revision-7");
    assert_eq!(citation.source_uri, "s3://knowledge/doc-a");
    assert_eq!(citation.source_version, "etag-7");
    assert_eq!(citation.content_hash, "c".repeat(64));
    assert_eq!(citation.start_offset, Some(10));
    assert_eq!(citation.end_offset, Some(33));
    assert_eq!(citation.generation_id, "generation-a");
    let diagnostics = response.diagnostics.expect("diagnostics required");
    assert_eq!(diagnostics.resolved_mode, "vector");
    assert_eq!(diagnostics.graph_depth, 0);
    assert!(diagnostics.graph_expansions.is_empty());
}

#[tokio::test]
async fn test_auto_graph_query_expands_file_metadata_seed() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "zzz_dense",
        vec![1.0, 0.0, 0.0],
        "unrelated ownership prose",
        b"{}",
    )
    .await;
    insert(
        &svc,
        "owner_chunk",
        vec![0.0, 1.0, 0.0],
        "governance metadata context",
        br#"{"file":"src/mtp_scheduler.rs","owned_by":"Akira"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "who owns src/mtp_scheduler.rs#L42".into(),
            top_k: 1,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    assert_eq!(resp.results.len(), 1);
    assert_eq!(resp.results[0].id, "owner_chunk");
    assert!(
        resp.results[0].metadata.contains("\"owned_by\":\"Akira\""),
        "file graph seed should retrieve owner metadata, got {:?}",
        resp.results
    );
}

#[tokio::test]
async fn test_auto_graph_query_expands_symbol_metadata_seed() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "dense_noise",
        vec![1.0, 0.0, 0.0],
        "unrelated function prose",
        b"{}",
    )
    .await;
    insert(
        &svc,
        "symbol_chunk",
        vec![0.0, 1.0, 0.0],
        "decoder ownership context",
        br#"{"symbol":"draft_model::decode","owned_by":"Akira"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "owner of draft_model::decode:".into(),
            top_k: 1,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: vec![],
            tag_filter: None,
            retrieval_mode: String::new(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    assert_eq!(resp.results.len(), 1);
    assert_eq!(resp.results[0].id, "symbol_chunk");
    assert!(
        resp.results[0].metadata.contains("\"owned_by\":\"Akira\""),
        "symbol graph seed should retrieve owner metadata, got {:?}",
        resp.results
    );
}

#[tokio::test]
async fn test_insert_metadata_indexes_graph_related_ids_for_pack() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "related",
        vec![0.0, 0.0, 1.0],
        "auto indexed graph context",
        b"",
    )
    .await;
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        br#"{"related_ids":["related"]}"#,
    )
    .await;

    let pack = pack_for(&svc, "needle", 1).await;
    assert!(
        pack.contains("auto indexed graph context"),
        "related_ids metadata should create graph context edge, got: {pack}"
    );
}

#[tokio::test]
async fn test_insert_metadata_indexes_single_graph_related_id_for_pack() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "related",
        vec![0.0, 0.0, 1.0],
        "single related graph context",
        b"",
    )
    .await;
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        br#"{"related_ids":"related"}"#,
    )
    .await;

    let pack = pack_for(&svc, "needle", 1).await;
    assert!(
        pack.contains("single related graph context"),
        "related_ids string metadata should create graph context edge, got: {pack}"
    );
}

#[tokio::test]
async fn test_insert_upsert_removes_stale_graph_related_context() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "related",
        vec![0.0, 0.0, 1.0],
        "stale upsert graph context",
        b"",
    )
    .await;
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        br#"{"related_ids":["related"]}"#,
    )
    .await;

    let before = pack_for(&svc, "needle", 1).await;
    assert!(
        before.contains("stale upsert graph context"),
        "precondition failed, got: {before}"
    );

    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        b"{}",
    )
    .await;

    let after = pack_for(&svc, "needle", 1).await;
    assert!(
        after.contains("needle anchor text"),
        "anchor context expected after upsert, got: {after}"
    );
    assert!(
        !after.contains("stale upsert graph context"),
        "upserted metadata should remove stale graph expansion, got: {after}"
    );
}

#[tokio::test]
async fn test_update_removes_stale_graph_related_context() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "related",
        vec![0.0, 0.0, 1.0],
        "stale graph context",
        b"",
    )
    .await;
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        br#"{"related_ids":["related"]}"#,
    )
    .await;

    let before = pack_for(&svc, "needle", 1).await;
    assert!(
        before.contains("stale graph context"),
        "precondition failed, got: {before}"
    );

    svc.update(Request::new(UpdateRequest {
        collection: "test".into(),
        id: "anchor".into(),
        vector: vec![1.0, 0.0, 0.0],
        metadata: b"{}".to_vec(),
    }))
    .await
    .expect("update failed");

    let after = pack_for(&svc, "needle", 1).await;
    assert!(
        after.contains("needle anchor text"),
        "anchor context expected after update, got: {after}"
    );
    assert!(
        !after.contains("stale graph context"),
        "updated metadata should remove stale graph expansion, got: {after}"
    );
}

#[tokio::test]
async fn test_update_preserves_incoming_graph_related_context() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "related",
        vec![0.0, 0.0, 1.0],
        "still related graph context",
        b"",
    )
    .await;
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        br#"{"related_ids":["related"]}"#,
    )
    .await;

    svc.update(Request::new(UpdateRequest {
        collection: "test".into(),
        id: "related".into(),
        vector: vec![0.0, 0.0, 1.0],
        metadata: b"{}".to_vec(),
    }))
    .await
    .expect("update failed");

    let pack = pack_for(&svc, "needle", 1).await;
    assert!(
        pack.contains("still related graph context"),
        "updating related chunk should preserve anchor-owned graph edge, got: {pack}"
    );
}

#[tokio::test]
async fn test_insert_metadata_indexes_code_graph_edges_for_pack() {
    let (svc, graph) = setup_with_graph();
    insert(
        &svc,
        "callee",
        vec![0.0, 0.0, 1.0],
        "called implementation context",
        b"",
    )
    .await;
    insert(
        &svc,
        "dependency",
        vec![0.0, 1.0, 0.0],
        "dependency implementation context",
        b"",
    )
    .await;
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle scheduler context",
        br#"{
            "calls":["callee"],
            "depends_on":["dependency"],
            "owned_by":"Akira",
            "changed_by":"abc123",
            "file":"src/mtp_scheduler.rs",
            "symbol":"run_scheduler"
        }"#,
    )
    .await;

    let neighbors = graph
        .neighbors(
            NeighborRequest::new("chunk:anchor")
                .with_direction(Direction::Out)
                .with_limit(20),
        )
        .unwrap();
    assert!(
        neighbors
            .iter()
            .any(|n| n.edge.kind == EdgeKind::Calls && n.node.id.as_str() == "chunk:callee"),
        "calls edge should point at callee chunk, got {neighbors:?}"
    );
    assert!(
        neighbors
            .iter()
            .any(|n| n.edge.kind == EdgeKind::OwnedBy && n.node.id.as_str() == "person:Akira"),
        "owned_by should create a person edge, got {neighbors:?}"
    );
    assert!(
        neighbors
            .iter()
            .any(|n| n.edge.kind == EdgeKind::ChangedBy && n.node.id.as_str() == "commit:abc123"),
        "changed_by should create a commit edge, got {neighbors:?}"
    );

    let file_chunks = graph
        .related_chunks(&GraphNodeId::new("file:src/mtp_scheduler.rs"), 10)
        .unwrap();
    assert!(
        file_chunks
            .iter()
            .any(|chunk| chunk.vector_id.as_str() == "anchor"),
        "file contains edge should expose anchor as a related chunk, got {file_chunks:?}"
    );

    let pack = pack_for(&svc, "needle", 1).await;
    assert!(
        pack.contains("called implementation context"),
        "calls metadata should create graph-expanded context, got: {pack}"
    );
}

#[tokio::test]
async fn test_delete_removes_auto_indexed_graph_chunk() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "related",
        vec![0.0, 0.0, 1.0],
        "auto indexed graph context",
        b"",
    )
    .await;
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle anchor text",
        br#"{"related_ids":["related"]}"#,
    )
    .await;

    svc.delete(Request::new(DeleteRequest {
        collection: "test".into(),
        id: "anchor".into(),
    }))
    .await
    .expect("delete failed");

    let pack = pack_for(&svc, "auto indexed", 1).await;
    assert!(pack.contains("auto indexed graph context"));
    assert!(
        !pack.contains("needle anchor text"),
        "deleted chunk should not be reintroduced through graph expansion, got: {pack}"
    );
}

#[tokio::test]
async fn test_hybrid_result_carries_metadata() {
    let svc = setup();
    seed_disagreeing(&svc).await;

    let hybrid = search(&svc, "needle", 3, true, None, None).await;
    let (top_id, top_meta) = &hybrid[0];
    assert_eq!(top_id, "doc_both");
    assert!(
        top_meta.contains("both"),
        "fused result should carry stored metadata, got {top_meta:?}"
    );
}

#[tokio::test]
async fn test_text_search_applies_legacy_metadata_filter_to_hybrid_results() {
    let svc = setup();
    insert(
        &svc,
        "tenant_a",
        vec![1.0, 0.0, 0.0],
        "needle shared text",
        br#"{"tenant":"a"}"#,
    )
    .await;
    insert(
        &svc,
        "tenant_b",
        vec![0.9, 0.1, 0.0],
        "needle shared text",
        br#"{"tenant":"b"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"tenant":"a"}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: String::new(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["tenant_a"]);
}

#[tokio::test]
async fn test_hybrid_filters_lexical_candidates_before_rrf_cutoff() {
    let svc = setup();
    for i in 0..64 {
        insert(
            &svc,
            &format!("excluded-{i:02}"),
            vec![0.0, 1.0, 0.0],
            "needle needle needle",
            br#"{"eligible":false}"#,
        )
        .await;
    }
    for (id, embedding) in [
        ("included-a", vec![1.0, 0.0, 0.0]),
        ("included-b", vec![1.0, 0.1, 0.0]),
    ] {
        insert(
            &svc,
            id,
            embedding,
            "needle in eligible evidence",
            br#"{"eligible":true}"#,
        )
        .await;
    }

    let response = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 2,
            retrieval_mode: "hybrid".into(),
            lexical_weight: Some(50.0),
            filter: br#"{"eligible":true}"#.to_vec(),
            include_diagnostics: true,
            ..Default::default()
        }))
        .await
        .expect("filtered hybrid search should succeed")
        .into_inner();

    let ids: Vec<_> = response.results.iter().map(|hit| hit.id.as_str()).collect();
    assert_eq!(ids, ["included-a", "included-b"]);
    assert_eq!(response.candidate_limited, Some(false));
    let diagnostics = response.diagnostics.unwrap();
    assert_eq!(diagnostics.lexical_candidates, 2);
    assert_eq!(diagnostics.filtered_candidates, 64);
}

#[tokio::test]
async fn test_text_search_applies_nested_legacy_metadata_filter() {
    let svc = setup();
    insert(
        &svc,
        "contract-2025",
        vec![1.0, 0.0, 0.0],
        "needle contract text",
        br#"{"contract":{"customer":"HGC","year":2025,"amount":1200}}"#,
    )
    .await;
    insert(
        &svc,
        "contract-2024",
        vec![0.9, 0.1, 0.0],
        "needle contract text",
        br#"{"contract":{"customer":"HGC","year":2024,"amount":900}}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 10,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: false,
            pack_token_budget: None,
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"contract":{"year":2025}}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: String::new(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["contract-2025"]);
}

#[tokio::test]
async fn test_text_search_filter_blocks_graph_expanded_context() {
    let (svc, _graph) = setup_with_graph();
    insert(
        &svc,
        "anchor",
        vec![1.0, 0.0, 0.0],
        "needle allowed context",
        br#"{"tenant":"a","related_ids":["secret"]}"#,
    )
    .await;
    insert(
        &svc,
        "secret",
        vec![0.0, 0.0, 1.0],
        "graph secret context",
        br#"{"tenant":"b"}"#,
    )
    .await;

    let resp = svc
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            top_k: 2,
            nprobe: None,
            hybrid: true,
            dense_weight: None,
            lexical_weight: None,
            pack: true,
            pack_token_budget: Some(1024),
            rerank: false,
            diversity: false,
            mmr_lambda: None,
            filter: br#"{"tenant":"a"}"#.to_vec(),
            tag_filter: None,
            retrieval_mode: "graph_hybrid".into(),

            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }))
        .await
        .expect("text_search failed")
        .into_inner();

    let got: Vec<&str> = resp.results.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(got, vec!["anchor"]);
    assert!(
        resp.context_pack.contains("needle allowed context"),
        "allowed anchor context expected, got: {}",
        resp.context_pack
    );
    assert!(
        !resp.context_pack.contains("graph secret context"),
        "filtered graph expansion leaked context: {}",
        resp.context_pack
    );
}
