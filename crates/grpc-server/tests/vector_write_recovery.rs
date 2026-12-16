//! Exercise point-upsert recovery against real HNSW and a faulting RocksDB wrapper.

use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

use akidb_common::{AkiDbError, Result, VectorId};
use akidb_faiss::{HnswConfig, HnswIndex, VectorIndex};
use akidb_grpc::proto::{
    akidb_server::Akidb, GetRequest, HealthRequest, InsertBatchRequest, InsertRequest,
    TextSearchRequest, UpdateRequest, Vector,
};
use akidb_grpc::AkiDbService;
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
}

impl FaultingStorage {
    fn reject_next(&self, failure: Failure) {
        self.failure.store(failure as u8, Ordering::Release);
    }
}

impl StorageBackend for FaultingStorage {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.inner.get(key)
    }

    fn put(&self, key: &[u8], value: &[u8]) -> Result<()> {
        self.inner.put(key, value)
    }

    fn delete(&self, key: &[u8]) -> Result<()> {
        self.inner.delete(key)
    }

    fn exists(&self, key: &[u8]) -> Result<bool> {
        self.inner.exists(key)
    }

    fn write_batch(&self, operations: Vec<BatchOperation>) -> Result<()> {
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
        let dir = tempfile::tempdir().unwrap();
        let storage = Arc::new(FaultingStorage {
            inner: RocksDbBackend::open(dir.path()).unwrap(),
            failure: AtomicU8::new(Failure::Disabled as u8),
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
            .text_search(Request::new(TextSearchRequest {
                collection: "test".into(),
                text: "original".into(),
                top_k: 1,
                retrieval_mode: "bm25".into(),
                ..Default::default()
            }))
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
