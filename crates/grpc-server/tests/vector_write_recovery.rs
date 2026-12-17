//! Exercise recovery and degraded graph reads with real HNSW and faulting RocksDB.

use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use akidb_common::{config::AclConfig, AkiDbError, Result, VectorId};
use akidb_faiss::{HnswConfig, HnswIndex, VectorIndex};
use akidb_graph::{EdgeKind, GraphEdge, GraphIndex, GraphNodeId, NativeGraphIndex};
use akidb_grpc::proto::{
    akidb_server::Akidb, DeleteRequest, DeleteStatus, GetRequest, HealthRequest,
    InsertBatchRequest, InsertRequest, Query, SearchBatchRequest, SearchRequest, TextSearchRequest,
    UpdateRequest, Vector,
};
use akidb_grpc::AkiDbService;
use akidb_sql::{MetadataQuery, MetadataSqlIndex, SqliteMetadataIndex};
use akidb_storage::{BatchOperation, IdMapping, RocksDbBackend, StorageBackend};
use tonic::{Code, Request};

#[repr(u8)]
enum Failure {
    Disabled,
    BeforeWrite,
    AfterWrite,
}

struct FaultingStorage {
    inner: RocksDbBackend,
    failure: AtomicU8,
    fail_projection_write: AtomicBool,
    fail_graph_refresh_clear: AtomicBool,
    fail_next_read: AtomicBool,
    fail_next_scan: AtomicBool,
    delay_next_graph_scan: AtomicBool,
    shorten_next_graph_batch: AtomicBool,
    fail_next_mapping_read: AtomicBool,
    delay_mapping_read: AtomicUsize,
    delay_next_vector_read: AtomicBool,
    vector_reads: AtomicUsize,
    mapping_reads: AtomicUsize,
}

impl FaultingStorage {
    fn reject_next(&self, failure: Failure) {
        self.failure.store(failure as u8, Ordering::Release);
    }

    fn delay_mapping(&self, nth: usize) {
        self.mapping_reads.store(0, Ordering::Relaxed);
        self.delay_mapping_read.store(nth, Ordering::Release);
    }
}

impl StorageBackend for FaultingStorage {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        if key.starts_with(b"id:") {
            let read = self.mapping_reads.fetch_add(1, Ordering::Relaxed) + 1;
            if self.delay_mapping_read.load(Ordering::Acquire) == read {
                std::thread::sleep(Duration::from_millis(150));
            }
            if self.fail_next_mapping_read.swap(false, Ordering::AcqRel) {
                return Err(AkiDbError::StorageError(
                    "injected mapping read failure".into(),
                ));
            }
        } else if key.starts_with(b"vec:") {
            self.vector_reads.fetch_add(1, Ordering::Relaxed);
            if self.delay_next_vector_read.swap(false, Ordering::AcqRel) {
                std::thread::sleep(Duration::from_millis(150));
            }
        }
        if self.fail_next_read.swap(false, Ordering::AcqRel) {
            return Err(AkiDbError::StorageError("injected read failure".into()));
        }
        self.inner.get(key)
    }

    fn put(&self, key: &[u8], value: &[u8]) -> Result<()> {
        self.inner.put(key, value)
    }

    fn preferred_get_batch_size(&self) -> usize {
        self.inner.preferred_get_batch_size()
    }

    fn get_batch(&self, keys: &[Vec<u8>]) -> Vec<Result<Option<Vec<u8>>>> {
        let mut slots: Vec<_> = keys.iter().map(|key| self.get(key)).collect();
        if self.shorten_next_graph_batch.swap(false, Ordering::AcqRel) {
            slots.pop();
        }
        slots
    }

    fn delete(&self, key: &[u8]) -> Result<()> {
        if key.starts_with(b"graph-refresh:")
            && self.fail_graph_refresh_clear.swap(false, Ordering::AcqRel)
        {
            return Err(AkiDbError::StorageError(
                "injected graph refresh marker clear failure".into(),
            ));
        }
        self.inner.delete(key)
    }

    fn exists(&self, key: &[u8]) -> Result<bool> {
        self.inner.exists(key)
    }

    fn write_batch(&self, operations: Vec<BatchOperation>) -> Result<()> {
        if self.fail_projection_write.swap(false, Ordering::AcqRel) {
            return Err(AkiDbError::StorageError(
                "injected projection write failure".into(),
            ));
        }
        self.inner.write_batch(operations)
    }

    fn write_batch_sync(&self, operations: Vec<BatchOperation>) -> Result<()> {
        let failure = self.failure.swap(Failure::Disabled as u8, Ordering::AcqRel);
        if failure == Failure::BeforeWrite as u8 {
            return Err(AkiDbError::StorageError(
                "injected pre-commit failure".into(),
            ));
        }
        self.inner.write_batch_sync(operations)?;
        if failure == Failure::AfterWrite as u8 {
            return Err(AkiDbError::StorageError(
                "injected post-commit failure".into(),
            ));
        }
        Ok(())
    }

    fn scan_prefix(&self, prefix: &[u8]) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        if (prefix.starts_with(b"g:out:") || prefix.starts_with(b"g:in:"))
            && self.delay_next_graph_scan.swap(false, Ordering::AcqRel)
        {
            std::thread::sleep(Duration::from_millis(150));
        }
        if self.fail_next_scan.swap(false, Ordering::AcqRel) {
            return Err(AkiDbError::StorageError("injected scan failure".into()));
        }
        self.inner.scan_prefix(prefix)
    }

    fn flush(&self) -> Result<()> {
        self.inner.flush()
    }
}

struct Fixture {
    service: AkiDbService<HnswIndex, FaultingStorage>,
    storage: Arc<FaultingStorage>,
    index: Arc<HnswIndex>,
    mapping: Arc<IdMapping<FaultingStorage>>,
    _dir: tempfile::TempDir,
}

impl Fixture {
    fn open() -> Self {
        Self::open_dir(tempfile::tempdir().unwrap())
    }

    fn open_dir(dir: tempfile::TempDir) -> Self {
        let storage = Arc::new(FaultingStorage {
            inner: RocksDbBackend::open(dir.path()).unwrap(),
            failure: AtomicU8::new(Failure::Disabled as u8),
            fail_projection_write: AtomicBool::new(false),
            fail_graph_refresh_clear: AtomicBool::new(false),
            fail_next_read: AtomicBool::new(false),
            fail_next_scan: AtomicBool::new(false),
            delay_next_graph_scan: AtomicBool::new(false),
            shorten_next_graph_batch: AtomicBool::new(false),
            fail_next_mapping_read: AtomicBool::new(false),
            delay_mapping_read: AtomicUsize::new(0),
            delay_next_vector_read: AtomicBool::new(false),
            vector_reads: AtomicUsize::new(0),
            mapping_reads: AtomicUsize::new(0),
        });
        let mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
        let index = Arc::new(HnswIndex::new(HnswConfig::new(2)).unwrap());
        let service = AkiDbService::new(index.clone(), mapping.clone(), "test");
        Self {
            service,
            storage,
            index,
            mapping,
            _dir: dir,
        }
    }

    fn with_graph(mut self) -> (Self, Arc<NativeGraphIndex<FaultingStorage>>) {
        let graph = Arc::new(NativeGraphIndex::new(self.storage.clone()));
        self.service = self.service.with_graph_index(graph.clone());
        (self, graph)
    }

    fn open_with_unscoped_sql() -> (Self, Arc<SqliteMetadataIndex>) {
        let mut fixture = Self::open();
        let sql = Arc::new(SqliteMetadataIndex::in_memory().unwrap());
        fixture.service = fixture
            .service
            .with_acl(AclConfig {
                enforce_workspace: false,
                ..Default::default()
            })
            .with_metadata_sql_index(sql.clone());
        (fixture, sql)
    }

    async fn seed(&self) {
        self.service
            .insert(insert_request(
                [1.0, 0.0],
                r#"{"version":"original"}"#,
                "original",
            ))
            .await
            .expect("seed written successfully");
    }

    async fn assert_ready(&self, expected: bool) {
        let health = self
            .service
            .health(Request::new(HealthRequest::default()))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(health.ready, expected);
        assert_eq!(health.healthy, expected);
    }
}

fn insert_request(vector: [f32; 2], metadata: &str, text: &str) -> Request<InsertRequest> {
    Request::new(InsertRequest {
        collection: "test".into(),
        id: "existing".into(),
        vector: vector.into(),
        metadata: metadata.as_bytes().to_vec(),
        text: text.into(),
    })
}

fn get_request() -> Request<GetRequest> {
    Request::new(GetRequest {
        collection: "test".into(),
        id: "existing".into(),
    })
}

fn delete_request() -> Request<DeleteRequest> {
    Request::new(DeleteRequest {
        collection: "test".into(),
        id: "existing".into(),
    })
}

fn text_request(retrieval_mode: &str) -> Request<TextSearchRequest> {
    Request::new(TextSearchRequest {
        collection: "test".into(),
        text: "original".into(),
        top_k: 1,
        retrieval_mode: retrieval_mode.into(),
        ..Default::default()
    })
}

#[tokio::test]
async fn failed_upserts_preserve_the_durable_and_indexed_vector() {
    for operation in ["insert", "update", "insert_batch"] {
        let fixture = Fixture::open();
        fixture.seed().await;
        fixture.storage.reject_next(Failure::BeforeWrite);
        let vector = vec![0.0, 1.0];
        let metadata = br#"{"version":"replacement"}"#.to_vec();
        match operation {
            "insert" => {
                let status = fixture
                    .service
                    .insert(insert_request(
                        [0.0, 1.0],
                        r#"{"version":"replacement"}"#,
                        "replacement",
                    ))
                    .await
                    .unwrap_err();
                assert_eq!(status.code(), Code::Internal);
            }
            "update" => {
                let status = fixture
                    .service
                    .update(Request::new(UpdateRequest {
                        collection: "test".into(),
                        id: "existing".into(),
                        vector,
                        metadata,
                    }))
                    .await
                    .unwrap_err();
                assert_eq!(status.code(), Code::Internal);
            }
            _ => {
                let result = fixture
                    .service
                    .insert_batch(Request::new(InsertBatchRequest {
                        collection: "test".into(),
                        vectors: vec![
                            Vector {
                                id: "existing".into(),
                                embedding: vector,
                                metadata,
                                text: "replacement".into(),
                            },
                            Vector {
                                id: "another".into(),
                                embedding: vec![1.0, 0.0],
                                ..Default::default()
                            },
                        ],
                    }))
                    .await
                    .unwrap()
                    .into_inner();
                assert_eq!(result.inserted_count, 1);
                assert_eq!(result.failed_ids, ["existing"]);
            }
        }

        let id = VectorId::new("existing");
        let row = fixture.mapping.get_vector(&id).unwrap().unwrap();
        let internal = fixture.index.internal_id_of(&id).unwrap();
        assert_eq!(row.internal_id, internal.0, "{operation}");
        assert_eq!(row.vector, [1.0, 0.0], "{operation}");
        assert_eq!(
            fixture.index.get_vector(internal).unwrap().unwrap(),
            row.vector,
            "{operation}"
        );
        assert_eq!(
            fixture.mapping.get_source_text(&id).unwrap().unwrap(),
            b"original"
        );

        let result = fixture
            .service
            .text_search(text_request("bm25"))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(result.results[0].id, "existing");
        fixture.assert_ready(true).await;
    }
}

#[tokio::test]
async fn legacy_empty_source_text_allows_recovery_after_a_failed_upsert() {
    let fixture = Fixture::open();
    fixture.seed().await;
    let id = VectorId::new("existing");
    fixture.mapping.store_text(&id, "").unwrap();
    assert_eq!(fixture.service.rebuild_lexical_index(), 1);
    fixture.storage.reject_next(Failure::BeforeWrite);

    let error = fixture
        .service
        .insert(insert_request([0.0, 1.0], "{}", "replacement"))
        .await
        .unwrap_err();

    assert_eq!(error.code(), Code::Internal);
    fixture.assert_ready(true).await;
    let native_id = fixture.index.internal_id_of(&id).unwrap();
    assert_eq!(
        fixture.index.get_vector(native_id).unwrap(),
        Some(vec![1.0, 0.0])
    );
    assert_eq!(fixture.mapping.get_source_text(&id).unwrap(), Some(vec![]));
}

#[tokio::test]
async fn visible_write_with_failed_ack_requires_projection_recovery() {
    let fixture = Fixture::open();
    fixture.seed().await;
    fixture.storage.reject_next(Failure::AfterWrite);

    // Vector and metadata are the same. Changed source text alone must be
    // sufficient to reject an attempted projection rollback after the error.
    let status = fixture
        .service
        .insert(insert_request(
            [1.0, 0.0],
            r#"{"version":"original"}"#,
            "changed",
        ))
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::Unavailable);
    let id = VectorId::new("existing");
    assert_eq!(
        fixture.mapping.get_source_text(&id).unwrap().unwrap(),
        b"changed"
    );
    fixture.assert_ready(false).await;
    assert_eq!(
        fixture.service.get(get_request()).await.unwrap_err().code(),
        Code::Unavailable
    );
}

#[tokio::test]
async fn failed_upsert_cannot_hide_preexisting_native_drift() {
    let fixture = Fixture::open();
    fixture.seed().await;
    let id = VectorId::new("existing");
    let prior = fixture.index.internal_id_of(&id).unwrap();
    // Simulate a missing native entry while its canonical row remains active.
    fixture.index.delete(prior).unwrap();
    fixture.index.trigger_rebuild().unwrap();
    assert_ne!(fixture.index.internal_id_of(&id), Some(prior));
    fixture.storage.reject_next(Failure::BeforeWrite);

    let status = fixture
        .service
        .insert(insert_request(
            [0.0, 1.0],
            r#"{"version":"replacement"}"#,
            "replacement",
        ))
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::Unavailable);
    assert_eq!(fixture.mapping.get_internal_id(&id).unwrap(), Some(prior));
    fixture.assert_ready(false).await;
}

#[tokio::test]
async fn precommit_delete_failure_preserves_ann_lexical_and_graph_visibility() {
    let (fixture, graph) = Fixture::open().with_graph();
    fixture.seed().await;
    let id = VectorId::new("existing");
    let graph_id = GraphNodeId::new("chunk:existing");
    let internal = fixture.mapping.get_internal_id(&id).unwrap().unwrap();
    assert!(graph.get_node(&graph_id).unwrap().is_some());

    fixture.storage.reject_next(Failure::BeforeWrite);
    let error = fixture.service.delete(delete_request()).await.unwrap_err();
    assert_eq!(error.code(), Code::Internal);
    fixture.assert_ready(true).await;
    assert!(fixture.mapping.pending_graph_deletes().unwrap().is_empty());
    assert_eq!(
        fixture.mapping.get_internal_id(&id).unwrap(),
        Some(internal)
    );
    assert_eq!(
        fixture.index.get_vector(internal).unwrap(),
        Some(vec![1.0, 0.0])
    );
    assert_eq!(
        fixture.mapping.get_source_text(&id).unwrap().unwrap(),
        b"original"
    );
    assert!(graph.get_node(&graph_id).unwrap().is_some());
    let hits = fixture
        .service
        .text_search(text_request("bm25"))
        .await
        .unwrap()
        .into_inner()
        .results;
    assert_eq!(hits[0].id, "existing");

    let retry = fixture
        .service
        .delete(delete_request())
        .await
        .unwrap()
        .into_inner();
    assert_eq!(retry.status, DeleteStatus::Deleted as i32);
    assert!(graph.get_node(&graph_id).unwrap().is_none());
    assert!(fixture.mapping.pending_graph_deletes().unwrap().is_empty());
}

#[tokio::test]
async fn postcommit_delete_failure_blocks_serving_until_targeted_startup_replay() {
    let (fixture, graph) = Fixture::open().with_graph();
    fixture.seed().await;
    fixture.storage.reject_next(Failure::AfterWrite);

    let error = fixture.service.delete(delete_request()).await.unwrap_err();
    assert_eq!(error.code(), Code::Unavailable);
    fixture.assert_ready(false).await;
    let id = VectorId::new("existing");
    let graph_id = GraphNodeId::new("chunk:existing");
    assert!(fixture.mapping.is_deleted(&id).unwrap());
    assert!(fixture.mapping.get_source_text(&id).unwrap().is_none());
    assert!(graph.get_node(&graph_id).unwrap().is_some());
    assert_eq!(
        fixture.service.get(get_request()).await.unwrap_err().code(),
        Code::Unavailable
    );

    let Fixture {
        service,
        storage,
        index,
        mapping,
        _dir: dir,
    } = fixture;
    drop((service, storage, index, mapping, graph));
    let (recovered, graph) = Fixture::open_dir(dir).with_graph();

    // An unrelated missing chunk offsets the stale chunk in the node count.
    let survivor = VectorId::new("survivor");
    let internal_id = recovered.index.insert(&survivor, &[0.0, 1.0]).unwrap();
    recovered
        .mapping
        .upsert_with_vector(&survivor, internal_id, &[0.0, 1.0], b"{}")
        .unwrap();
    let counts = recovered.service.reconcile_projections(false);
    assert_eq!(counts.durable_vectors, 1);
    assert_eq!(counts.graph_chunk_nodes, counts.durable_vectors);
    assert_eq!(recovered.service.rebuild_lexical_index(), 0);
    recovered.service.recover_graph_deletes().unwrap();
    assert!(graph.get_node(&graph_id).unwrap().is_none());
    assert!(recovered
        .mapping
        .pending_graph_deletes()
        .unwrap()
        .is_empty());

    // The second replay has no pending graph deletion and never reads its node.
    recovered
        .storage
        .fail_next_read
        .store(true, Ordering::Release);
    recovered.service.recover_graph_deletes().unwrap();
    assert!(recovered
        .storage
        .fail_next_read
        .swap(false, Ordering::AcqRel));

    let retry = recovered
        .service
        .delete(delete_request())
        .await
        .unwrap()
        .into_inner();
    assert_eq!(retry.status, DeleteStatus::AlreadyDeleted as i32);
}

#[tokio::test]
async fn graph_delete_failure_after_commit_blocks_serving() {
    let (fixture, graph) = Fixture::open().with_graph();
    fixture.seed().await;
    fixture
        .storage
        .fail_projection_write
        .store(true, Ordering::Release);

    let error = fixture.service.delete(delete_request()).await.unwrap_err();
    assert_eq!(error.code(), Code::Unavailable);
    fixture.assert_ready(false).await;
    assert!(fixture
        .mapping
        .is_deleted(&VectorId::new("existing"))
        .unwrap());
    assert!(graph
        .get_node(&GraphNodeId::new("chunk:existing"))
        .unwrap()
        .is_some());
    assert_eq!(fixture.mapping.pending_graph_deletes().unwrap().len(), 1);
    assert!(!fixture.service.reconcile_projections(true).graph_repaired);
    assert!(graph
        .get_node(&GraphNodeId::new("chunk:existing"))
        .unwrap()
        .is_some());
    fixture.service.recover_graph_deletes().unwrap();
    assert!(graph
        .get_node(&GraphNodeId::new("chunk:existing"))
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn reconciliation_retries_after_incomplete_scan_and_failed_write() {
    let (fixture, graph) = Fixture::open().with_graph();
    fixture.seed().await;
    let id = GraphNodeId::new("chunk:existing");
    graph.delete_node(&id).unwrap();

    // A partial canonical scan cannot establish that a projection is absent.
    fixture.storage.put(b"g:node:zzz", b"bad json").unwrap();
    assert!(!fixture.service.reconcile_projections(true).graph_repaired);
    assert!(graph.get_node(&id).unwrap().is_none());
    fixture.storage.delete(b"g:node:zzz").unwrap();

    fixture
        .storage
        .fail_projection_write
        .store(true, Ordering::Release);
    assert!(!fixture.service.reconcile_projections(true).graph_repaired);
    assert!(graph.get_node(&id).unwrap().is_none());
    assert!(fixture.service.reconcile_projections(true).graph_repaired);
    assert!(graph.get_node(&id).unwrap().is_some());
    assert!(!fixture.service.reconcile_projections(true).graph_repaired);

    // A tombstoned, fully projected chunk without a replay marker can be
    // retired. An unresolved reference alone must never trigger this removal.
    fixture
        .mapping
        .mark_deleted(&VectorId::new("existing"))
        .unwrap();
    assert!(fixture.service.reconcile_projections(true).graph_repaired);
    assert!(graph.get_node(&id).unwrap().is_none());
    assert!(!fixture.service.reconcile_projections(true).graph_repaired);
}

#[tokio::test]
async fn unfiltered_sql_search_excludes_a_tombstoned_mirror_row() {
    let (fixture, sql) = Fixture::open_with_unscoped_sql();
    fixture.seed().await;

    // Simulate a canonical delete whose optional SQL mirror cleanup failed.
    let id = VectorId::new("existing");
    assert!(fixture.mapping.mark_deleted(&id).unwrap().is_some());
    assert_eq!(
        sql.query_ids(&MetadataQuery::new("test")).unwrap(),
        ["existing"]
    );

    let response = fixture
        .service
        .text_search(text_request("structured_sql"))
        .await
        .unwrap()
        .into_inner();
    assert!(response.results.is_empty());
    assert_eq!(response.candidate_limited, Some(true));
    fixture.assert_ready(true).await;
}

#[tokio::test]
async fn unfiltered_sql_search_reports_canonical_read_errors() {
    let (fixture, _) = Fixture::open_with_unscoped_sql();
    fixture.seed().await;
    fixture
        .storage
        .fail_next_read
        .store(true, Ordering::Release);

    let error = fixture
        .service
        .text_search(text_request("structured_sql"))
        .await
        .unwrap_err();
    assert_eq!(error.code(), Code::Internal);
    fixture.assert_ready(true).await;
}

#[tokio::test]
async fn sql_rebuild_preserves_the_mirror_if_canonical_loading_fails() {
    let (fixture, sql) = Fixture::open_with_unscoped_sql();
    fixture.seed().await;
    fixture
        .storage
        .fail_next_read
        .store(true, Ordering::Release);

    assert!(fixture.service.rebuild_sql_metadata_index().is_err());
    assert_eq!(
        sql.query_ids(&MetadataQuery::new("test")).unwrap(),
        ["existing"]
    );
    assert_eq!(fixture.service.rebuild_sql_metadata_index().unwrap(), 1);
}

#[tokio::test]
async fn graph_search_stops_hydration_once_the_response_page_is_full() {
    let (mut fixture, graph) = Fixture::open().with_graph();
    fixture.service = fixture.service.with_acl(AclConfig {
        enforce_workspace: false,
        ..AclConfig::default()
    });
    fixture.seed().await;
    for id in ["later-a", "later-b", "later-c"] {
        let mut related = insert_request([0.0, 1.0], "{}", "related text");
        related.get_mut().id = id.into();
        fixture.service.insert(related).await.unwrap();
        graph
            .upsert_edge(GraphEdge::new(
                format!("existing-to-{id}"),
                "chunk:existing",
                format!("chunk:{id}"),
                EdgeKind::RelatedTo,
            ))
            .unwrap();
    }

    for (group_by, threshold, expected_reads) in [
        ("  ", None, 1),
        ("  ", Some(f32::MAX), 0),
        ("version", None, 1),
        ("version", Some(f32::MAX), 0),
    ] {
        let mut request = text_request("graph");
        request.get_mut().include_diagnostics = true;
        request.get_mut().group_by = group_by.into();
        request.get_mut().score_threshold = threshold;
        fixture.storage.mapping_reads.store(0, Ordering::Relaxed);
        let response = fixture
            .service
            .text_search(request)
            .await
            .unwrap()
            .into_inner();
        assert_eq!(response.diagnostics.unwrap().graph_expanded_nodes, 3);
        assert_eq!(response.results.len(), expected_reads);
        // Each graph candidate first needs an active mapping check.
        assert_eq!(
            fixture.storage.mapping_reads.load(Ordering::Relaxed),
            3 + expected_reads
        );
        assert_eq!(response.candidate_limited, Some(false));
        if let Some(result) = response.results.first() {
            assert_eq!(result.id, "existing");
            assert!(result.metadata.contains(r#""version":"original""#));
        }
    }
}

#[tokio::test]
async fn grouped_search_hydrates_only_eligible_hits_and_reuses_direct_citations() {
    let mut fixture = Fixture::open();
    fixture.service = fixture.service.with_acl(AclConfig {
        enforce_workspace: false,
        ..Default::default()
    });
    for (i, id) in ["a", "b", "c", "d"].into_iter().enumerate() {
        let mut item = insert_request(
            [1.0, i as f32],
            r#"{"version":"same","source_uri":"doc.txt"}"#,
            "original",
        );
        item.get_mut().id = id.into();
        fixture.service.insert(item).await.unwrap();
    }
    for (threshold, expected_reads) in [(Some(f32::MAX), 0), (None, 1)] {
        fixture.storage.mapping_reads.store(0, Ordering::Relaxed);
        let hits = fixture
            .service
            .search(Request::new(SearchRequest {
                collection: "test".into(),
                query: vec![1.0, 0.0],
                top_k: 1,
                group_by: "version".into(),
                score_threshold: threshold,
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(hits.results.len(), expected_reads);
        assert_eq!(
            fixture.storage.mapping_reads.load(Ordering::Relaxed),
            expected_reads
        );

        let mut request = text_request("bm25");
        request.get_mut().group_by = "version".into();
        request.get_mut().score_threshold = threshold;
        request.get_mut().pack = true;
        fixture.storage.mapping_reads.store(0, Ordering::Relaxed);
        let response = fixture
            .service
            .text_search(request)
            .await
            .unwrap()
            .into_inner();
        assert_eq!(response.results.len(), expected_reads);
        let pack = response.context_pack_v1.unwrap();
        assert_eq!(pack.items.len(), expected_reads);
        if let Some(item) = pack.items.first() {
            assert_eq!(item.citation.as_ref().unwrap().source_uri, "doc.txt");
            assert!(pack.text.contains("doc.txt"));
        }
        assert_eq!(
            fixture.storage.mapping_reads.load(Ordering::Relaxed),
            expected_reads
        );
    }
}

#[tokio::test]
async fn unfiltered_graph_skips_unresolved_and_retired_targets_before_the_result_limit() {
    let (mut fixture, _) = Fixture::open().with_graph();
    fixture.service = fixture.service.with_acl(AclConfig {
        enforce_workspace: false,
        ..AclConfig::default()
    });
    fixture.seed().await;
    fixture.service.delete(delete_request()).await.unwrap();
    for (id, metadata, text) in [
        (
            "anchor",
            r#"{"related_ids":["absent","existing","live"]}"#,
            "needle",
        ),
        ("live", "{}", "related"),
    ] {
        let mut insert = insert_request([1.0, 0.0], metadata, text);
        insert.get_mut().id = id.into();
        fixture.service.insert(insert).await.unwrap();
    }
    let response = fixture
        .service
        .text_search(Request::new(TextSearchRequest {
            collection: "test".into(),
            text: "needle".into(),
            retrieval_mode: "graph".into(),
            top_k: 3,
            graph_max_expanded_nodes: Some(1),
            include_diagnostics: true,
            pack: true,
            ..Default::default()
        }))
        .await
        .unwrap()
        .into_inner();
    let ids: Vec<_> = response.results.iter().map(|hit| hit.id.as_str()).collect();
    assert_eq!(ids, ["anchor", "live"]);
    assert_eq!(response.candidate_limited, Some(false));
    let pack = response.context_pack_v1.unwrap();
    assert_eq!(
        pack.items
            .iter()
            .map(|item| item.chunk_id.as_str())
            .collect::<Vec<_>>(),
        ids
    );
    assert_eq!(pack.items[1].reason, "graph_expansion");
    assert!(!pack.candidate_limited);
    let trace = response.diagnostics.unwrap();
    assert_eq!(trace.graph_expanded_nodes, 1);
    assert!(!trace.graph_truncated);
    assert_eq!(trace.graph_expansions[0].result_id, "live");
}

#[tokio::test]
async fn siblings_share_one_checked_parent_read_and_fall_back_after_retirement() {
    let mut fixture = Fixture::open();
    fixture.service = fixture.service.with_acl(AclConfig {
        enforce_workspace: false,
        ..Default::default()
    });
    for (id, metadata, text) in [
        ("parent", r#"{"source_uri":"parent.txt"}"#, "whole"),
        ("a", r#"{"parent_id":"parent"}"#, "needle first"),
        ("b", r#"{"parent_id":"parent"}"#, "needle second"),
    ] {
        let mut insert = insert_request([1.0, 0.0], metadata, text);
        insert.get_mut().id = id.into();
        fixture.service.insert(insert).await.unwrap();
    }
    for retired in [false, true] {
        if retired {
            // The cached document text outlives a direct durable tombstone.
            fixture
                .mapping
                .mark_deleted(&VectorId::new("parent"))
                .unwrap();
        }
        fixture.storage.mapping_reads.store(0, Ordering::Relaxed);
        let mut request = text_request("bm25");
        request.get_mut().text = "needle".into();
        request.get_mut().top_k = 2;
        request.get_mut().pack = true;
        let response = fixture
            .service
            .text_search(request)
            .await
            .unwrap()
            .into_inner();
        let pack = response.context_pack_v1.unwrap();
        assert_eq!(fixture.storage.mapping_reads.load(Ordering::Relaxed), 3);
        if retired {
            assert_eq!(pack.items.len(), 2);
            assert!(pack.items.iter().all(|item| item.reason == "direct_match"));
            assert!(!pack.text.contains("whole"));
        } else {
            assert_eq!(pack.items.len(), 1);
            let item = &pack.items[0];
            assert_eq!(item.reason, "parent_expansion");
            assert_eq!(item.text, "whole");
            assert_eq!(item.citation.as_ref().unwrap().source_uri, "parent.txt");
        }
    }
}

#[tokio::test]
async fn graph_lookup_error_is_degraded_but_a_missing_reference_is_not() {
    let (mut fixture, _) = Fixture::open().with_graph();
    fixture.service = fixture.service.with_acl(AclConfig {
        enforce_workspace: false,
        ..Default::default()
    });
    fixture
        .service
        .insert(insert_request(
            [1.0, 0.0],
            r#"{"calls":["unwritten"]}"#,
            "original",
        ))
        .await
        .unwrap();
    fixture
        .storage
        .fail_next_mapping_read
        .store(true, Ordering::Release);
    for degraded in [true, false] {
        let mut request = text_request("graph");
        request.get_mut().include_diagnostics = true;
        request.get_mut().top_k = 2;
        let response = fixture
            .service
            .text_search(request)
            .await
            .unwrap()
            .into_inner();
        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].id, "existing");
        assert_eq!(response.degraded_mode, degraded);
        assert_eq!(response.candidate_limited, Some(false));
        assert!(!response.diagnostics.unwrap().graph_truncated);
    }
}

#[tokio::test]
async fn a_short_graph_batch_degrades_the_whole_seed_and_recovers_on_retry() {
    let (fixture, _) = Fixture::open().with_graph();
    let calls: Vec<_> = (0..12).map(|i| format!("other-{i}")).collect();
    for id in &calls {
        let mut target = insert_request([0.0, 1.0], "{}", "target");
        target.get_mut().id = id.clone();
        fixture.service.insert(target).await.unwrap();
    }
    let metadata = serde_json::json!({"calls":calls}).to_string();
    fixture
        .service
        .insert(insert_request([1.0, 0.0], &metadata, "original"))
        .await
        .unwrap();
    fixture
        .storage
        .shorten_next_graph_batch
        .store(true, Ordering::Release);
    for (degraded, count) in [(true, 1), (false, 13)] {
        let mut request = text_request("graph");
        request.get_mut().top_k = 13;
        request.get_mut().graph_max_depth = Some(1);
        request.get_mut().include_diagnostics = true;
        let response = fixture
            .service
            .text_search(request)
            .await
            .unwrap()
            .into_inner();
        assert_eq!(response.degraded_mode, degraded);
        assert_eq!(response.results.len(), count);
        assert_eq!(response.candidate_limited, Some(false));
        assert!(!response.diagnostics.unwrap().graph_truncated);
    }
    fixture.assert_ready(true).await;
}

#[tokio::test]
async fn expired_lexical_filter_stops_at_the_slow_read() {
    let fixture = Fixture::open();
    for i in 0..6 {
        let mut insert = insert_request([1.0, i as f32], "{}", "original");
        insert.get_mut().id = format!("hit-{i}");
        fixture.service.insert(insert).await.unwrap();
    }
    // First lexical check, first ranked recheck, and first result hydration.
    for slow_read in [1, 7, 13] {
        let mut request = text_request("bm25");
        request.get_mut().top_k = 6;
        let retry = Request::new(request.get_ref().clone());
        request.set_timeout(Duration::from_millis(100));
        fixture.storage.delay_mapping(slow_read);
        let error = fixture.service.text_search(request).await.unwrap_err();
        assert_eq!(error.code(), Code::DeadlineExceeded);
        assert_eq!(
            fixture.storage.mapping_reads.load(Ordering::Relaxed),
            slow_read
        );
        fixture.assert_ready(true).await;
        let response = fixture
            .service
            .text_search(retry)
            .await
            .unwrap()
            .into_inner();
        assert_eq!(response.results.len(), 6);
    }
}

#[tokio::test]
async fn expired_parent_expansion_discards_the_pack_and_stops_reading() {
    let mut fixture = Fixture::open();
    fixture.service = fixture.service.with_acl(AclConfig {
        enforce_workspace: false,
        ..Default::default()
    });
    for i in 0..3 {
        let mut parent = insert_request([1.0, 0.0], "{}", "parent");
        parent.get_mut().id = format!("parent-{i}");
        fixture.service.insert(parent).await.unwrap();
        let metadata = format!(r#"{{"parent_id":"parent-{i}"}}"#);
        let mut child = insert_request([0.0, 1.0], &metadata, "original");
        child.get_mut().id = format!("child-{i}");
        fixture.service.insert(child).await.unwrap();
    }
    let mut request = text_request("bm25");
    request.get_mut().top_k = 3;
    request.get_mut().pack = true;
    let retry = Request::new(request.get_ref().clone());
    request.set_timeout(Duration::from_millis(100));
    // Three direct hits, then the first parent.
    fixture.storage.delay_mapping(4);
    let error = fixture.service.text_search(request).await.unwrap_err();
    assert_eq!(error.code(), Code::DeadlineExceeded);
    assert_eq!(fixture.storage.mapping_reads.load(Ordering::Relaxed), 4);
    fixture.assert_ready(true).await;
    let response = fixture
        .service
        .text_search(retry)
        .await
        .unwrap()
        .into_inner();
    assert_eq!(response.context_pack_v1.unwrap().items.len(), 3);
}

#[tokio::test]
async fn expired_sql_recheck_stops_before_the_next_mapping() {
    let (fixture, _) = Fixture::open_with_unscoped_sql();
    fixture.seed().await;
    let mut later = insert_request([0.0, 1.0], "{}", "original");
    later.get_mut().id = "later".into();
    fixture.service.insert(later).await.unwrap();
    let mut request = text_request("structured_sql");
    request.get_mut().top_k = 2;
    let retry = Request::new(request.get_ref().clone());
    request.set_timeout(Duration::from_millis(100));
    fixture.storage.delay_mapping(1);
    let error = fixture.service.text_search(request).await.unwrap_err();
    assert_eq!(error.code(), Code::DeadlineExceeded);
    assert_eq!(fixture.storage.mapping_reads.load(Ordering::Relaxed), 1);
    fixture.assert_ready(true).await;
    let response = fixture
        .service
        .text_search(retry)
        .await
        .unwrap()
        .into_inner();
    assert_eq!(response.results.len(), 2);
}

#[tokio::test]
async fn expired_vector_search_and_batch_stop_after_the_current_read() {
    let fixture = Fixture::open();
    fixture.seed().await;
    let mut later = insert_request([0.0, 1.0], "{}", "original");
    later.get_mut().id = "later".into();
    fixture.service.insert(later).await.unwrap();
    let mut request = Request::new(SearchRequest {
        collection: "test".into(),
        query: vec![1.0, 0.0],
        top_k: 2,
        ..Default::default()
    });
    request.set_timeout(Duration::from_millis(100));
    fixture.storage.delay_mapping(1);
    let error = fixture.service.search(request).await.unwrap_err();
    assert_eq!(error.code(), Code::DeadlineExceeded);
    assert_eq!(fixture.storage.mapping_reads.load(Ordering::Relaxed), 1);

    let mut batch = Request::new(SearchBatchRequest {
        collection: "test".into(),
        queries: vec![
            Query {
                vector: vec![1.0, 0.0]
            };
            3
        ],
        top_k: 2,
        ..Default::default()
    });
    let retry = Request::new(batch.get_ref().clone());
    batch.set_timeout(Duration::from_millis(100));
    fixture.storage.delay_mapping(1);
    let error = fixture.service.search_batch(batch).await.unwrap_err();
    assert_eq!(error.code(), Code::DeadlineExceeded);
    assert_eq!(fixture.storage.mapping_reads.load(Ordering::Relaxed), 1);
    fixture.assert_ready(true).await;
    let response = fixture
        .service
        .search_batch(retry)
        .await
        .unwrap()
        .into_inner();
    assert_eq!(response.results.len(), 3);
    assert!(response
        .results
        .iter()
        .all(|result| result.results.len() == 2));
}

#[tokio::test]
async fn expired_diversity_request_stops_fetching_embeddings_and_releases_the_service() {
    let fixture = Fixture::open();
    fixture.seed().await;
    let mut later = insert_request([0.0, 1.0], "{}", "original");
    later.get_mut().id = "later".into();
    fixture.service.insert(later).await.unwrap();
    let mut request = text_request("bm25");
    request.get_mut().top_k = 2;
    request.get_mut().diversity = true;
    request.set_timeout(Duration::from_millis(100));
    fixture.storage.vector_reads.store(0, Ordering::Relaxed);
    fixture
        .storage
        .delay_next_vector_read
        .store(true, Ordering::Release);
    let error = fixture.service.text_search(request).await.unwrap_err();
    assert_eq!(error.code(), Code::DeadlineExceeded);
    assert_eq!(fixture.storage.vector_reads.load(Ordering::Relaxed), 1);
    fixture.assert_ready(true).await;
    let mut retry = text_request("bm25");
    retry.get_mut().top_k = 2;
    retry.get_mut().diversity = true;
    let response = fixture
        .service
        .text_search(retry)
        .await
        .unwrap()
        .into_inner();
    assert_eq!(response.results.len(), 2);
}

#[tokio::test]
async fn expired_graph_search_returns_a_deadline_and_keeps_serving() {
    let (fixture, _) = Fixture::open().with_graph();
    fixture.seed().await;
    fixture
        .storage
        .delay_next_graph_scan
        .store(true, Ordering::Release);
    let mut request = text_request("graph");
    request.set_timeout(Duration::from_millis(100));
    let status = fixture.service.text_search(request).await.unwrap_err();
    assert_eq!(status.code(), Code::DeadlineExceeded);
    assert!(!fixture
        .storage
        .delay_next_graph_scan
        .load(Ordering::Acquire));

    let mut healthy = text_request("graph");
    healthy.get_mut().include_diagnostics = true;
    let response = fixture
        .service
        .text_search(healthy)
        .await
        .unwrap()
        .into_inner();
    assert_eq!(response.results[0].id, "existing");
    assert!(!response.degraded_mode);
    assert!(!response.diagnostics.unwrap().graph_truncated);
    assert_eq!(response.candidate_limited, Some(false));
}

#[tokio::test]
async fn failed_graph_seed_reports_degradation_and_preserves_lexical_hits() {
    let (fixture, graph) = Fixture::open().with_graph();
    fixture.seed().await;
    let mut related = insert_request([0.0, 1.0], "{}", "related text");
    related.get_mut().id = "related".into();
    fixture.service.insert(related).await.unwrap();
    graph
        .upsert_edge(GraphEdge::new(
            "existing-to-related",
            "chunk:existing",
            "chunk:related",
            EdgeKind::RelatedTo,
        ))
        .unwrap();

    let request = |include_diagnostics| {
        let mut request = text_request("graph");
        request.get_mut().top_k = 2;
        request.get_mut().include_diagnostics = include_diagnostics;
        request
    };
    fixture
        .storage
        .fail_next_scan
        .store(true, Ordering::Release);
    let degraded = fixture
        .service
        .text_search(request(false))
        .await
        .unwrap()
        .into_inner();
    assert!(degraded.degraded_mode);
    assert!(!degraded.partial);
    assert_eq!(degraded.coverage, 1.0);
    assert!(degraded.missing_shards.is_empty());
    assert_eq!(degraded.candidate_limited, Some(false));
    assert!(degraded.diagnostics.is_none());
    assert_eq!(
        degraded
            .results
            .iter()
            .map(|hit| hit.id.as_str())
            .collect::<Vec<_>>(),
        ["existing"]
    );
    fixture.assert_ready(true).await;

    let recovered = fixture
        .service
        .text_search(request(true))
        .await
        .unwrap()
        .into_inner();
    assert!(!recovered.degraded_mode);
    assert_eq!(
        recovered
            .results
            .iter()
            .map(|hit| hit.id.as_str())
            .collect::<Vec<_>>(),
        ["existing", "related"]
    );
}

#[tokio::test]
async fn empty_graph_search_distinguishes_a_failed_seed_from_no_matches() {
    let (fixture, _) = Fixture::open().with_graph();
    let request = || {
        let mut request = text_request("graph");
        request.get_mut().text = "src/absent.rs".into();
        request.get_mut().include_diagnostics = true;
        request
    };

    fixture
        .storage
        .fail_next_scan
        .store(true, Ordering::Release);
    let failed = fixture
        .service
        .text_search(request())
        .await
        .unwrap()
        .into_inner();
    assert!(failed.results.is_empty());
    assert!(failed.degraded_mode);
    assert!(!failed.partial);
    assert_eq!(failed.candidate_limited, Some(false));
    let diagnostics = failed.diagnostics.unwrap();
    assert!(!diagnostics.graph_truncated);
    assert!(diagnostics
        .planner_reasons
        .iter()
        .any(|reason| reason == "graph seed expansion failed"));

    let no_matches = fixture
        .service
        .text_search(request())
        .await
        .unwrap()
        .into_inner();
    assert!(no_matches.results.is_empty());
    assert!(!no_matches.degraded_mode);
    assert!(!no_matches
        .diagnostics
        .unwrap()
        .planner_reasons
        .iter()
        .any(|reason| reason == "graph seed expansion failed"));
}

#[tokio::test]
async fn graph_refresh_replays_latest_upsert_when_projection_counts_match() {
    use akidb_graph::{GraphEdgeId, GraphNode, NodeKind};

    let (fixture, graph) = Fixture::open().with_graph();
    let id = VectorId::new("existing");
    let chunk = GraphNodeId::new("chunk:existing");
    let old_edge = GraphEdgeId::new("auto:contains:file:src/old.rs:chunk:existing");
    let latest_edge = GraphEdgeId::new("auto:contains:file:src/latest.rs:chunk:existing");
    let incoming_edge = GraphEdgeId::new("externally-owned");

    fixture
        .service
        .insert(insert_request(
            [1.0, 0.0],
            r#"{"file":"src/old.rs"}"#,
            "old",
        ))
        .await
        .unwrap();
    assert!(fixture
        .mapping
        .pending_graph_refreshes()
        .unwrap()
        .is_empty());
    assert!(graph.get_edge(&old_edge).unwrap().is_some());

    // Simulate a legacy graph row without a list of owned projection edges.
    graph
        .upsert_node(GraphNode::new(chunk.clone(), NodeKind::Chunk))
        .unwrap();
    graph
        .upsert_node(GraphNode::new("file:src/incoming.rs", NodeKind::File))
        .unwrap();
    graph
        .upsert_edge(GraphEdge::new(
            incoming_edge.clone(),
            "file:src/incoming.rs",
            chunk,
            EdgeKind::Contains,
        ))
        .unwrap();

    fixture.storage.reject_next(Failure::BeforeWrite);
    assert_eq!(
        fixture
            .service
            .insert(insert_request(
                [0.0, 1.0],
                r#"{"file":"src/precommit.rs"}"#,
                "discarded",
            ))
            .await
            .unwrap_err()
            .code(),
        Code::Internal
    );
    assert!(fixture
        .mapping
        .pending_graph_refreshes()
        .unwrap()
        .is_empty());
    assert!(graph.get_edge(&old_edge).unwrap().is_some());

    fixture
        .storage
        .fail_projection_write
        .store(true, Ordering::Release);
    fixture
        .service
        .update(Request::new(UpdateRequest {
            collection: "test".into(),
            id: id.to_string(),
            vector: vec![1.0, 0.0],
            metadata: br#"{"file":"src/intermediate.rs"}"#.to_vec(),
        }))
        .await
        .unwrap();

    fixture
        .storage
        .fail_projection_write
        .store(true, Ordering::Release);
    let response = fixture
        .service
        .insert_batch(Request::new(InsertBatchRequest {
            collection: "test".into(),
            vectors: vec![Vector {
                id: id.to_string(),
                embedding: vec![0.0, 1.0],
                metadata: br#"{"file":"src/latest.rs"}"#.to_vec(),
                text: "latest".into(),
            }],
        }))
        .await
        .unwrap()
        .into_inner();
    assert_eq!(response.inserted_count, 1);

    let pending = fixture.mapping.pending_graph_refreshes().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].0, id);
    let previous: serde_json::Value = serde_json::from_slice(&pending[0].1).unwrap();
    assert_eq!(previous["file"], "src/old.rs");
    assert!(graph.get_edge(&old_edge).unwrap().is_some());
    assert!(graph.get_edge(&latest_edge).unwrap().is_none());
    let counts = fixture.service.reconcile_projections(true);
    assert_eq!(counts.durable_vectors, 1);
    assert_eq!(counts.graph_chunk_nodes, counts.durable_vectors);
    assert!(!counts.graph_repaired);

    let Fixture {
        service,
        storage,
        index,
        mapping,
        _dir: dir,
    } = fixture;
    drop((service, storage, index, mapping, graph));
    let (recovered, graph) = Fixture::open_dir(dir).with_graph();
    recovered
        .storage
        .fail_projection_write
        .store(true, Ordering::Release);
    assert!(recovered.service.recover_graph_refreshes().is_err());
    assert_eq!(
        recovered.mapping.pending_graph_refreshes().unwrap(),
        pending
    );

    recovered.service.recover_graph_refreshes().unwrap();
    assert!(recovered
        .mapping
        .pending_graph_refreshes()
        .unwrap()
        .is_empty());
    recovered.service.recover_graph_refreshes().unwrap();
    assert!(graph.get_edge(&old_edge).unwrap().is_none());
    assert!(graph.get_edge(&latest_edge).unwrap().is_some());
    assert!(graph.get_edge(&incoming_edge).unwrap().is_some());
}

#[tokio::test]
async fn point_delete_retires_pending_graph_refresh() {
    let (fixture, graph) = Fixture::open().with_graph();
    fixture.seed().await;
    fixture
        .storage
        .fail_projection_write
        .store(true, Ordering::Release);
    fixture
        .service
        .insert(insert_request(
            [1.0, 0.0],
            r#"{"file":"src/not-restored.rs"}"#,
            "updated",
        ))
        .await
        .unwrap();
    assert_eq!(fixture.mapping.pending_graph_refreshes().unwrap().len(), 1);

    let response = fixture
        .service
        .delete(delete_request())
        .await
        .unwrap()
        .into_inner();
    assert_eq!(response.status, DeleteStatus::Deleted as i32);
    assert!(fixture
        .mapping
        .pending_graph_refreshes()
        .unwrap()
        .is_empty());
    fixture.service.recover_graph_refreshes().unwrap();
    assert!(graph
        .get_node(&GraphNodeId::new("chunk:existing"))
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn replay_after_failed_marker_clear_retires_the_actual_graph_projection() {
    use akidb_graph::GraphEdgeId;

    let (fixture, graph) = Fixture::open().with_graph();
    let edge_id = |file| GraphEdgeId::new(format!("auto:contains:file:{file}:chunk:existing"));

    for (file, fail_clear, fail_write) in [
        ("src/old.rs", false, false),
        ("src/projected.rs", true, false),
        ("src/latest.rs", false, true),
    ] {
        fixture
            .storage
            .fail_graph_refresh_clear
            .store(fail_clear, Ordering::Release);
        fixture
            .storage
            .fail_projection_write
            .store(fail_write, Ordering::Release);
        fixture
            .service
            .insert(insert_request(
                [1.0, 0.0],
                &serde_json::json!({ "file": file }).to_string(),
                "",
            ))
            .await
            .unwrap();
    }

    let pending = fixture.mapping.pending_graph_refreshes().unwrap();
    assert_eq!(pending.len(), 1);
    let predecessor: serde_json::Value = serde_json::from_slice(&pending[0].1).unwrap();
    assert_eq!(predecessor["file"], "src/old.rs");
    assert!(graph
        .get_edge(&edge_id("src/projected.rs"))
        .unwrap()
        .is_some());
    assert!(graph.get_edge(&edge_id("src/latest.rs")).unwrap().is_none());

    fixture.service.recover_graph_refreshes().unwrap();
    assert!(fixture
        .mapping
        .pending_graph_refreshes()
        .unwrap()
        .is_empty());
    assert!(graph
        .get_edge(&edge_id("src/projected.rs"))
        .unwrap()
        .is_none());
    assert!(graph.get_edge(&edge_id("src/latest.rs")).unwrap().is_some());
}

#[tokio::test]
async fn permissive_workspace_move_settles_pending_graph_refresh_before_commit() {
    use akidb_graph::GraphEdgeId;

    let (mut fixture, graph) = Fixture::open().with_graph();
    fixture.service = fixture.service.with_acl(AclConfig {
        enforce_workspace: false,
        ..Default::default()
    });
    let id = VectorId::new("existing");
    let edge_id = |workspace, file| {
        let file = GraphNodeId::scoped(workspace, &format!("file:{file}"));
        let chunk = GraphNodeId::scoped(workspace, "chunk:existing");
        GraphEdgeId::new(format!("auto:contains:{file}:{chunk}"))
    };
    let write = |workspace, file| {
        insert_request(
            [1.0, 0.0],
            &serde_json::json!({ "workspace_id": workspace, "file": file }).to_string(),
            "",
        )
    };
    let old_edge = edge_id("scope-a", "src/a.rs");
    let projected_edge = edge_id("scope-b", "src/b.rs");
    let latest_edge = edge_id("scope-c", "src/c.rs");

    fixture
        .service
        .insert(write("scope-a", "src/a.rs"))
        .await
        .unwrap();
    fixture
        .storage
        .fail_graph_refresh_clear
        .store(true, Ordering::Release);
    fixture
        .service
        .insert(write("scope-b", "src/b.rs"))
        .await
        .unwrap();
    assert!(graph.get_edge(&old_edge).unwrap().is_none());
    assert!(graph.get_edge(&projected_edge).unwrap().is_some());
    assert_eq!(fixture.mapping.pending_graph_refreshes().unwrap().len(), 1);

    fixture
        .storage
        .fail_projection_write
        .store(true, Ordering::Release);
    let status = fixture
        .service
        .insert(write("scope-c", "src/c.rs"))
        .await
        .unwrap_err();
    assert_eq!(status.code(), Code::Internal);
    let committed = fixture.mapping.get_active_metadata(&id).unwrap().unwrap();
    let committed: serde_json::Value = serde_json::from_slice(&committed).unwrap();
    assert_eq!(committed["workspace_id"], "scope-b");
    assert!(graph.get_edge(&latest_edge).unwrap().is_none());

    fixture
        .service
        .insert(write("scope-c", "src/c.rs"))
        .await
        .unwrap();
    assert!(fixture
        .mapping
        .pending_graph_refreshes()
        .unwrap()
        .is_empty());
    assert!(graph.get_edge(&projected_edge).unwrap().is_none());
    assert!(graph.get_edge(&latest_edge).unwrap().is_some());
}
