//! Shard-side bounded admission rejects overload with RESOURCE_EXHAUSTED and
//! refuses already-expired client deadlines before expensive work starts.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::Duration;

use akidb_common::config::AdmissionConfig;
use akidb_faiss::{
    IndexStats, InternalId, MockIndex, Result, SearchParams, SearchResult, VectorId, VectorIndex,
};
use akidb_grpc::proto::akidb_server::Akidb;
use akidb_grpc::proto::{DocumentChunk, ReplaceDocumentRequest, SearchRequest, TextSearchRequest};
use akidb_grpc::{AdmissionController, AkiDbService, EmbeddingProvider};
use akidb_storage::{IdMapping, RocksDbBackend};
use tonic::{Code, Request};

/// Search gate shared with the test driver: `search` blocks until the driver
/// opens the gate, so a test can hold the single search permit deterministically.
struct Gate {
    opened: bool,
    entered: usize,
}

struct GatedIndex {
    inner: MockIndex,
    state: Arc<(Mutex<Gate>, Condvar)>,
}

impl GatedIndex {
    fn new(dimensions: usize) -> Self {
        Self {
            inner: MockIndex::new(dimensions, 16),
            state: Arc::new((
                Mutex::new(Gate {
                    opened: false,
                    entered: 0,
                }),
                Condvar::new(),
            )),
        }
    }

    fn open(&self) {
        let (lock, cvar) = &*self.state;
        let mut gate = lock.lock().unwrap();
        gate.opened = true;
        cvar.notify_all();
    }

    fn entered(&self) -> usize {
        self.state.0.lock().unwrap().entered
    }

    fn wait_until_open(&self) {
        let (lock, cvar) = &*self.state;
        let mut gate = lock.lock().unwrap();
        gate.entered += 1;
        while !gate.opened {
            gate = cvar.wait(gate).unwrap();
        }
    }
}

impl VectorIndex for GatedIndex {
    fn insert(&self, id: &VectorId, vector: &[f32]) -> Result<InternalId> {
        self.inner.insert(id, vector)
    }

    fn insert_batch(&self, vectors: &[(VectorId, Vec<f32>)]) -> Result<Vec<InternalId>> {
        self.inner.insert_batch(vectors)
    }

    fn search(&self, query: &[f32], params: &SearchParams) -> Result<Vec<SearchResult>> {
        self.wait_until_open();
        self.inner.search(query, params)
    }

    fn search_batch(
        &self,
        queries: &[Vec<f32>],
        params: &SearchParams,
    ) -> Result<Vec<Vec<SearchResult>>> {
        queries
            .iter()
            .map(|query| self.search(query, params))
            .collect()
    }

    fn delete(&self, id: InternalId) -> Result<()> {
        self.inner.delete(id)
    }

    fn is_deleted(&self, id: InternalId) -> bool {
        self.inner.is_deleted(id)
    }

    fn get_vector(&self, id: InternalId) -> Result<Option<Vec<f32>>> {
        self.inner.get_vector(id)
    }

    fn stats(&self) -> IndexStats {
        self.inner.stats()
    }

    fn dimensions(&self) -> usize {
        self.inner.dimensions()
    }

    fn is_ready(&self) -> bool {
        self.inner.is_ready()
    }

    fn train(&self, vectors: &[f32]) -> Result<()> {
        self.inner.train(vectors)
    }

    fn trigger_rebuild(&self) -> Result<()> {
        self.inner.trigger_rebuild()
    }

    fn tombstoned_count(&self) -> u64 {
        self.inner.tombstoned_count()
    }

    fn total_count(&self) -> u64 {
        self.inner.total_count()
    }

    fn compact_tombstones(&self) -> Result<u64> {
        self.inner.compact_tombstones()
    }

    fn is_rebuilding(&self) -> bool {
        self.inner.is_rebuilding()
    }
}

fn service_for(
    index: Arc<GatedIndex>,
    storage: Arc<RocksDbBackend>,
) -> AkiDbService<GatedIndex, RocksDbBackend> {
    AkiDbService::new(index, Arc::new(IdMapping::new(storage, "test")), "test").with_admission(
        AdmissionController::new(&AdmissionConfig {
            enabled: true,
            search_permits: 1,
            mutation_permits: 1,
            acquire_timeout_ms: 0,
        }),
    )
}

fn search_request() -> Request<SearchRequest> {
    Request::new(SearchRequest {
        collection: "test".into(),
        query: vec![1.0, 0.0],
        top_k: 1,
        ..Default::default()
    })
}

fn storage() -> (Arc<RocksDbBackend>, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
    (storage, dir)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn saturated_search_class_rejects_concurrent_search_with_resource_exhausted() {
    let (storage, _dir) = storage();
    let index = Arc::new(GatedIndex::new(2));
    let service = Arc::new(service_for(index.clone(), storage));

    let first = {
        let service = service.clone();
        tokio::spawn(async move { service.search(search_request()).await })
    };
    // Wait until the first search is inside the gated index and therefore
    // holding the only search permit.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while index.entered() == 0 {
        assert!(
            std::time::Instant::now() < deadline,
            "first search never entered the index"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    let err = service
        .search(search_request())
        .await
        .expect_err("saturated search class must reject the concurrent search");
    assert_eq!(
        err.code(),
        Code::ResourceExhausted,
        "unexpected rejection: {err}"
    );

    index.open();
    let response = first.await.unwrap().expect("admitted search must complete");
    assert!(!response.get_ref().partial);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn expired_grpc_deadline_is_rejected_before_index_work() {
    let (storage, _dir) = storage();
    let index = Arc::new(GatedIndex::new(2));
    let service = service_for(index.clone(), storage);

    let mut request = search_request();
    request
        .metadata_mut()
        .insert("grpc-timeout", "0S".parse().unwrap());
    let err = service
        .search(request)
        .await
        .expect_err("an expired client deadline must not start index work");
    assert_eq!(
        err.code(),
        Code::DeadlineExceeded,
        "unexpected rejection: {err}"
    );
    assert_eq!(
        index.entered(),
        0,
        "the index must not be touched for an expired deadline"
    );

    let mut request = search_request();
    request
        .metadata_mut()
        .insert("grpc-timeout", "30S".parse().unwrap());
    index.open();
    service
        .search(request)
        .await
        .expect("a live client deadline must be admitted");
}

struct GatedEmbedder {
    started: Mutex<Option<tokio::sync::oneshot::Sender<Duration>>>,
    release: Mutex<mpsc::Receiver<()>>,
}

impl EmbeddingProvider for GatedEmbedder {
    fn embed_text(&self, _text: &str) -> std::result::Result<Vec<f32>, String> {
        unreachable!("text search should pass the remaining budget");
    }

    fn embed_text_with_timeout(
        &self,
        _text: &str,
        remaining: Option<Duration>,
    ) -> std::result::Result<Vec<f32>, tonic::Status> {
        if let Some(started) = self.started.lock().unwrap().take() {
            let _ = started.send(remaining.expect("request has a timeout"));
        }
        self.release
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(10))
            .map_err(|error| tonic::Status::internal(error.to_string()))?;
        Ok(vec![1.0, 0.0])
    }

    fn embedding_dimensions(&self) -> usize {
        2
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn embedding_holds_admission_but_allows_replacement_and_rechecks_deadline() {
    let (storage, _dir) = storage();
    let index = Arc::new(GatedIndex::new(2));
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let service = Arc::new(
        service_for(index.clone(), storage).with_embedding_provider(Arc::new(GatedEmbedder {
            started: Mutex::new(Some(started_tx)),
            release: Mutex::new(release_rx),
        })),
    );
    let mut request = Request::new(TextSearchRequest {
        collection: "test".into(),
        text: "embedding wait".into(),
        retrieval_mode: "vector".into(),
        top_k: 1,
        ..Default::default()
    });
    request
        .metadata_mut()
        .insert("grpc-timeout", "1S".parse().unwrap());

    let pending = {
        let service = service.clone();
        tokio::spawn(async move { service.text_search(request).await })
    };
    let remaining = tokio::time::timeout(Duration::from_secs(5), started_rx)
        .await
        .expect("embedding must start")
        .expect("embedding test signal");
    assert!(!remaining.is_zero() && remaining <= Duration::from_secs(1));

    let concurrent_search = service.search(search_request()).await;
    let replacement = service
        .replace_document(Request::new(ReplaceDocumentRequest {
            collection: "test".into(),
            document_id: "a".repeat(64),
            document_version: "b".repeat(64),
            settings_fingerprint: "c".repeat(64),
            source_uri: "file:///review/replacement.txt".into(),
            chunks: vec![DocumentChunk {
                vector: vec![1.0, 0.0],
                text: "Replacement text".into(),
                metadata: b"{}".to_vec(),
            }],
            ..Default::default()
        }))
        .await;

    // Release the provider after the gRPC deadline. Open the index gate to
    // make a regression terminate and report its unexpected index entry.
    tokio::time::sleep(Duration::from_millis(1_050)).await;
    index.open();
    release_tx.send(()).unwrap();
    let search = pending.await.unwrap();

    assert_eq!(
        concurrent_search.unwrap_err().code(),
        Code::ResourceExhausted,
        "embedding owns the search permit"
    );
    assert_eq!(
        replacement
            .expect("embedding does not hold the serving lock")
            .get_ref()
            .chunk_count,
        1,
    );
    assert_eq!(search.unwrap_err().code(), Code::DeadlineExceeded);
    assert_eq!(index.entered(), 0, "an expired request must skip ANN");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disabled_admission_keeps_unlimited_concurrency() {
    static SEARCHED: AtomicBool = AtomicBool::new(false);

    struct UngatedIndex {
        inner: MockIndex,
    }

    impl VectorIndex for UngatedIndex {
        fn insert(&self, id: &VectorId, vector: &[f32]) -> Result<InternalId> {
            self.inner.insert(id, vector)
        }
        fn insert_batch(&self, vectors: &[(VectorId, Vec<f32>)]) -> Result<Vec<InternalId>> {
            self.inner.insert_batch(vectors)
        }
        fn search(&self, query: &[f32], params: &SearchParams) -> Result<Vec<SearchResult>> {
            SEARCHED.store(true, Ordering::SeqCst);
            self.inner.search(query, params)
        }
        fn search_batch(
            &self,
            queries: &[Vec<f32>],
            params: &SearchParams,
        ) -> Result<Vec<Vec<SearchResult>>> {
            queries
                .iter()
                .map(|query| self.search(query, params))
                .collect()
        }
        fn delete(&self, id: InternalId) -> Result<()> {
            self.inner.delete(id)
        }
        fn is_deleted(&self, id: InternalId) -> bool {
            self.inner.is_deleted(id)
        }
        fn get_vector(&self, id: InternalId) -> Result<Option<Vec<f32>>> {
            self.inner.get_vector(id)
        }
        fn stats(&self) -> IndexStats {
            self.inner.stats()
        }
        fn dimensions(&self) -> usize {
            self.inner.dimensions()
        }
        fn is_ready(&self) -> bool {
            self.inner.is_ready()
        }
        fn train(&self, vectors: &[f32]) -> Result<()> {
            self.inner.train(vectors)
        }
        fn trigger_rebuild(&self) -> Result<()> {
            self.inner.trigger_rebuild()
        }
        fn tombstoned_count(&self) -> u64 {
            self.inner.tombstoned_count()
        }
        fn total_count(&self) -> u64 {
            self.inner.total_count()
        }
        fn compact_tombstones(&self) -> Result<u64> {
            self.inner.compact_tombstones()
        }
        fn is_rebuilding(&self) -> bool {
            self.inner.is_rebuilding()
        }
    }

    let (storage, _dir) = storage();
    let service = Arc::new(AkiDbService::new(
        Arc::new(UngatedIndex {
            inner: MockIndex::new(2, 16),
        }),
        Arc::new(IdMapping::new(storage, "test")),
        "test",
    ));

    let mut handles = Vec::new();
    for _ in 0..8 {
        let service = service.clone();
        handles.push(tokio::spawn(async move {
            service.search(search_request()).await
        }));
    }
    for handle in handles {
        handle
            .await
            .unwrap()
            .expect("disabled admission must never reject");
    }
    assert!(SEARCHED.load(Ordering::SeqCst));
}
