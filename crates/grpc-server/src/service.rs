//! AkiDB gRPC service implementation

use crate::access_log::{AccessLog, AccessRecord};
use crate::acl::{self, stamp_write_metadata};
use crate::admission::{self, AdmissionClass, AdmissionController};
use crate::auth::{self, AuthContext};
use crate::collections::{CollectionMeta, CollectionRegistry, SharedCollectionRegistry};
use crate::filter::MetadataFilter;
use crate::proto::{
    akidb_server::Akidb, CollectionInfo, ContextPackItemV1, ContextPackV1, CreateCollectionRequest,
    CreateCollectionResponse, DeleteRequest, DeleteResponse, DeleteStatus, DropCollectionRequest,
    DropCollectionResponse, GetClusterStateRequest, GetClusterStateResponse, GetCollectionRequest,
    GetCollectionResponse, GetRequest, GetResponse, GraphEdgeEvidence, GraphExpansionEvidence,
    HealthRequest, HealthResponse, InsertBatchRequest, InsertBatchResponse, InsertRequest,
    InsertResponse, ListCollectionsRequest, ListCollectionsResponse, RetrievalCitationV1,
    RetrievalDiagnostics, SearchBatchRequest, SearchBatchResponse, SearchRequest, SearchResponse,
    SearchResult, TextSearchRequest, UpdateRequest, UpdateResponse, UpdateStatus, Vector,
    VisibilityInfo,
};
use akidb_common::config::{AclConfig, FilterMode, FilterSettings};
use akidb_common::crash_point::crash_point;
use akidb_common::{AkiDbError, InternalId, VectorId};
use akidb_faiss::{SearchParams, VectorIndex};
use akidb_graph::{
    EdgeKind, GraphEdge, GraphEdgeId, GraphIndex, GraphMutationBatch, GraphNode, GraphNodeId,
    GraphStats, NodeKind, RelatedChunksRequest,
};
use akidb_retrieval::{
    expand_to_parents, mmr_ranked, pack, plan_query, Bm25Index, Citation, HybridFuser,
    LexicalOverlapReranker, MatchedChunk, MmrItem, PackerConfig, PlannerInput, PlannerTrace,
    RerankItem, Reranker, RetrievalMode, ScoredId, TOKEN_COUNTER_CONSERVATIVE_V1,
};
use akidb_sql::{MetadataQuery, MetadataSqlIndex, SqlMetadataRecord};
use akidb_storage::{IdMapping, StorageBackend, StoredVectorEntry};
use dashmap::DashSet;
use parking_lot::RwLock;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tonic::{Request, Response, Status};
use tracing::{debug, info, instrument, warn};

mod document;
mod reconciliation;

pub use reconciliation::ProjectionSnapshot;

const MAX_PACK_TOKEN_BUDGET: u32 = 100_000;
const MAX_SQL_POSTFILTER_CANDIDATES: usize = 100_000;
const DEFAULT_GRAPH_DEPTH: u32 = 1;
const MAX_GRAPH_DEPTH: u32 = 3;
const DEFAULT_GRAPH_PER_SEED_FANOUT: u32 = 16;
const MAX_GRAPH_PER_SEED_FANOUT: u32 = 256;
const DEFAULT_GRAPH_EXPANDED_NODES: u32 = 64;
const MAX_GRAPH_EXPANDED_NODES: u32 = 1_024;
const MAX_GRAPH_SEEDS: usize = 16;
const GRAPH_HOP_DECAY: f32 = 0.85;
const GRAPH_PROJECTION_EDGE_IDS: &str = "_projection_edge_ids";
const CHUNK_EDGE_FIELDS: [(&str, EdgeKind); 5] = [
    ("imports", EdgeKind::Imports),
    ("calls", EdgeKind::Calls),
    ("depends_on", EdgeKind::DependsOn),
    ("tests", EdgeKind::Tests),
    ("tested_by", EdgeKind::TestedBy),
];

#[derive(Default)]
struct InsertBatchTiming {
    rocksdb: Duration,
    indexes: Duration,
    sql: Duration,
}

fn time_batch_phase<T>(duration: Option<&mut Duration>, work: impl FnOnce() -> T) -> T {
    match duration {
        Some(duration) => {
            let start = Instant::now();
            let result = work();
            *duration += start.elapsed();
            result
        }
        None => work(),
    }
}

struct PreviousVector {
    internal_id: Option<InternalId>,
    payload: Option<StoredVectorEntry>,
}

impl PreviousVector {
    fn metadata(&self) -> Option<&[u8]> {
        self.payload
            .as_ref()
            .map(|payload| payload.metadata.as_slice())
    }
}

struct PreparedTextSearch {
    req: TextSearchRequest,
    ctx: AuthContext,
    start: Instant,
    metadata_filter: Option<Arc<MetadataFilter>>,
    requested_mode: Option<RetrievalMode>,
    planner_trace: PlannerTrace,
    query_vector: Option<Vec<f32>>,
    deadline: SearchDeadline,
}

/// One absolute deadline covers admission, embedding, retrieval and packing.
/// Boolean predicates can stop doing I/O, but their caller must still check
/// the deadline before it can return a successful (possibly empty) response.
#[derive(Clone, Copy, Default)]
struct SearchDeadline(Option<Instant>);

impl SearchDeadline {
    fn new(received: Instant, timeout: Option<Duration>) -> Self {
        Self(timeout.and_then(|limit| received.checked_add(limit)))
    }

    fn expired(self) -> bool {
        self.0.is_some_and(|end| Instant::now() >= end)
    }

    fn read<T>(self, lock: &RwLock<T>) -> Result<parking_lot::RwLockReadGuard<'_, T>, Status> {
        let Some(end) = self.0 else {
            return Ok(lock.read());
        };
        let guard = lock
            .try_read_until(end)
            .ok_or_else(admission::deadline_exceeded)?;
        self.check()?;
        Ok(guard)
    }

    fn check(self) -> Result<(), Status> {
        if self.expired() {
            return Err(Status::deadline_exceeded(
                "grpc deadline expired during search",
            ));
        }
        Ok(())
    }
}

const FILE_REFERENCE_SUFFIXES: &[&str] = &[
    ".rs", ".py", ".ts", ".tsx", ".js", ".jsx", ".md", ".json", ".toml", ".yaml", ".yml", ".proto",
    ".sql", ".go", ".java", ".c", ".cc", ".cpp", ".h", ".hpp",
];

fn is_ascii_digits(value: &str) -> bool {
    !value.is_empty() && value.chars().all(|c| c.is_ascii_digit())
}

/// Trait for embedding providers (implemented by coordinator's AxEngineEmbedding)
pub trait EmbeddingProvider: Send + Sync {
    /// Generate embedding for text
    fn embed_text(&self, text: &str) -> std::result::Result<Vec<f32>, String>;
    /// Allow a provider to bound its own I/O to the remaining RPC budget.
    fn embed_text_with_timeout(
        &self,
        text: &str,
        _remaining: Option<Duration>,
    ) -> Result<Vec<f32>, Status> {
        self.embed_text(text)
            .map_err(|error| Status::internal(format!("Embedding generation failed: {error}")))
    }
    /// Get embedding dimensions
    fn embedding_dimensions(&self) -> usize;
}

/// Per-vector mutation guard.
///
/// Ownership checks and the corresponding write/delete must share this guard
/// so a concurrent request cannot change a vector's workspace between them.
struct MutationLockGuard<'a> {
    locks: &'a DashSet<String>,
    id: String,
}

impl<'a> MutationLockGuard<'a> {
    /// Try to acquire the lock, returns None if already locked
    fn try_acquire(locks: &'a DashSet<String>, id: String) -> Option<Self> {
        if locks.insert(id.clone()) {
            Some(Self { locks, id })
        } else {
            None
        }
    }
}

impl Drop for MutationLockGuard<'_> {
    fn drop(&mut self) {
        self.locks.remove(&self.id);
    }
}

/// Startup reconciliation report comparing durable vector storage against the
/// derived projections (HNSW, lexical, graph).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ReconcileReport {
    /// Durable active vector payloads in RocksDB (source of truth).
    pub durable_vectors: u64,
    /// Active vectors in the HNSW index after snapshot validation/rebuild.
    pub hnsw_active: u64,
    /// Documents in the rebuilt lexical index / document store.
    pub lexical_documents: u64,
    /// Chunk nodes before repair, including unresolved graph references.
    pub graph_chunk_nodes: u64,
    /// Whether a graph projection drift was repaired during reconciliation.
    pub graph_repaired: bool,
}

/// AkiDB gRPC service
/// Little-endian byte view of a query/insert vector, the digest input for
/// ADR-0009 access records (the keyed hash leaves the process, never the
/// floats).
fn f32_le_bytes(values: &[f32]) -> Vec<u8> {
    values
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect()
}

pub struct AkiDbService<I, S>
where
    I: VectorIndex,
    S: StorageBackend,
{
    index: Arc<I>,
    id_mapping: Arc<IdMapping<S>>,
    collection: String,
    /// Per-key lock set used by every vector mutation.
    mutation_locks: DashSet<String>,
    serving_gate: RwLock<()>,
    serving_fault: std::sync::atomic::AtomicBool,
    /// FIX BUG-HUNT-202: Configurable SLO threshold in microseconds
    /// Previously hardcoded to 50_000us, now configurable via constructor
    slo_threshold_us: u64,
    /// Optional embedding provider for text search
    embedding_provider: Option<Arc<dyn EmbeddingProvider>>,
    /// In-memory BM25 lexical index, the lexical half of hybrid retrieval.
    ///
    /// Populated from the optional `text` carried on insert; kept in sync on
    /// delete. Source text is persisted in the same synced batch as the vector
    /// payload (`IdMapping::upsert_with_vector_and_text` / `mark_deleted`) and
    /// rebuilt into this index at process startup (`rebuild_lexical_index`).
    /// Inserts that omit `text` still produce no lexical entry.
    lexical: Arc<RwLock<Bm25Index>>,
    /// Raw source text per vector id, the document store backing context
    /// packing. Populated alongside `lexical` from insert `text`; rebuilt from
    /// durable storage on startup when text was provided at insert time.
    documents: Arc<RwLock<HashMap<VectorId, String>>>,
    /// Optional graph index used to expand packed context with related chunks.
    ///
    /// This is deliberately opt-in: constructing a service without a graph keeps
    /// the existing TextSearch behavior unchanged.
    graph_index: Option<Arc<dyn GraphIndex>>,
    /// Optional SQL metadata mirror for exact structured metadata filters.
    metadata_sql_index: Option<Arc<dyn MetadataSqlIndex>>,
    /// Workspace ACL configuration (v3.1).
    acl: AclConfig,
    /// Filtered search strategy (v3.1).
    filter_settings: FilterSettings,
    /// Collection schema registry (v3.1).
    collections: SharedCollectionRegistry,
    /// Embedding model id bound to this shard for schema/metadata stamping.
    embedding_model_id: Option<String>,
    /// Emit-only data-plane access records (ADR-0009); disabled by default.
    access_log: AccessLog,
    /// Shard-side bounded admission for synchronous index/storage work.
    /// A disabled controller preserves the pre-admission behavior.
    admission: AdmissionController,
}

impl<I, S> AkiDbService<I, S>
where
    I: VectorIndex + 'static,
    S: StorageBackend + 'static,
{
    /// Default SLO threshold in microseconds (50ms)
    const DEFAULT_SLO_THRESHOLD_US: u64 = 50_000;

    /// Create a new service instance with default SLO threshold (50ms)
    pub fn new(
        index: Arc<I>,
        id_mapping: Arc<IdMapping<S>>,
        collection: impl Into<String>,
    ) -> Self {
        Self::with_slo_threshold(
            index,
            id_mapping,
            collection,
            Self::DEFAULT_SLO_THRESHOLD_US,
        )
    }

    /// FIX BUG-HUNT-202: Create a new service instance with configurable SLO threshold
    ///
    /// # Arguments
    /// * `slo_threshold_us` - SLO threshold in microseconds (e.g., 50_000 for 50ms)
    pub fn with_slo_threshold(
        index: Arc<I>,
        id_mapping: Arc<IdMapping<S>>,
        collection: impl Into<String>,
        slo_threshold_us: u64,
    ) -> Self {
        let collection = collection.into();
        let collections = Arc::new(CollectionRegistry::new());
        collections.ensure_default(&collection, 0, "cosine", "f32", "");
        Self {
            index,
            id_mapping,
            collection,
            mutation_locks: DashSet::new(),
            serving_gate: RwLock::new(()),
            serving_fault: std::sync::atomic::AtomicBool::new(false),
            slo_threshold_us,
            embedding_provider: None,
            lexical: Arc::new(RwLock::new(Bm25Index::new())),
            documents: Arc::new(RwLock::new(HashMap::new())),
            graph_index: None,
            metadata_sql_index: None,
            acl: AclConfig::default(),
            filter_settings: FilterSettings::default(),
            collections,
            embedding_model_id: None,
            access_log: AccessLog::disabled(),
            admission: AdmissionController::disabled(),
        }
    }

    /// Attach the shard-side admission controller (default: disabled).
    pub fn with_admission(mut self, admission: AdmissionController) -> Self {
        self.admission = admission;
        self
    }

    /// Run one data-plane operation under shard-side admission.
    ///
    /// The client deadline is checked before a permit is acquired and again
    /// after any permit wait, so expensive synchronous work never starts for
    /// a request that can no longer beat its `grpc-timeout`. The permit guard
    /// is held for the full synchronous lifetime of `work`, and the work
    /// itself runs via [`admission::run_blocking`] so a saturated shard does
    /// not pin every tokio worker behind HNSW/RocksDB calls.
    async fn run_admitted<T>(
        &self,
        class: AdmissionClass,
        received: Instant,
        client_timeout: Option<std::time::Duration>,
        work: impl FnOnce(&Self) -> Result<T, Status>,
    ) -> Result<T, Status> {
        self.run_admitted_mode(class, received, client_timeout, false, work)
            .await
    }

    async fn run_admitted_mode<T>(
        &self,
        class: AdmissionClass,
        received: Instant,
        client_timeout: Option<std::time::Duration>,
        exclusive: bool,
        work: impl FnOnce(&Self) -> Result<T, Status>,
    ) -> Result<T, Status> {
        let _guard = self
            .admission
            .acquire_before(class, received, client_timeout)
            .await?;
        self.run_serving(received, client_timeout, exclusive, work)
    }

    fn ensure_serving(&self) -> Result<(), Status> {
        if self
            .serving_fault
            .load(std::sync::atomic::Ordering::Acquire)
        {
            return Err(Status::unavailable(
                "shard projections require restart recovery",
            ));
        }
        Ok(())
    }

    fn run_serving<T>(
        &self,
        received: Instant,
        client_timeout: Option<Duration>,
        exclusive: bool,
        work: impl FnOnce(&Self) -> Result<T, Status>,
    ) -> Result<T, Status> {
        admission::run_blocking(|| {
            let remaining = admission::remaining_before_deadline(received, client_timeout)?;
            let _write =
                if exclusive {
                    Some(self.serving_gate.try_write().ok_or_else(|| {
                        Status::aborted("shard is busy; retry document replacement")
                    })?)
                } else {
                    None
                };
            let _read = if exclusive {
                None
            } else if let Some(remaining) = remaining {
                Some(
                    self.serving_gate
                        .try_read_for(remaining)
                        .ok_or_else(admission::deadline_exceeded)?,
                )
            } else {
                Some(self.serving_gate.read())
            };
            admission::check_deadline(received, client_timeout)?;
            self.ensure_serving()?;
            work(self)
        })
    }

    /// Attach the ADR-0009 access-record emitter (default: disabled no-op).
    pub fn with_access_log(mut self, access_log: AccessLog) -> Self {
        self.access_log = access_log;
        self
    }

    /// Configure workspace ACL enforcement.
    pub fn with_acl(mut self, acl: AclConfig) -> Self {
        self.acl = acl;
        self
    }

    /// Configure filtered search strategy.
    pub fn with_filter_settings(mut self, filter_settings: FilterSettings) -> Self {
        self.filter_settings = filter_settings;
        self
    }

    /// Attach a shared collection registry (usually pre-seeded at boot).
    pub fn with_collections(mut self, collections: SharedCollectionRegistry) -> Self {
        self.collections = collections;
        self
    }

    /// Bind the embedding model identity used for metadata stamping / schema.
    pub fn with_embedding_model_id(mut self, model_id: impl Into<String>) -> Self {
        self.embedding_model_id = Some(model_id.into());
        self
    }

    /// Seed/update the default collection schema for this shard.
    pub fn seed_collection_schema(
        &self,
        dimensions: u32,
        metric: &str,
        precision: &str,
        embedding_model_id: &str,
    ) {
        self.collections.ensure_default(
            &self.collection,
            dimensions,
            metric,
            precision,
            embedding_model_id,
        );
    }

    /// Return the shared collection schema registry for read-only management
    /// services. Mutations remain governed by the data-plane RPC contract.
    pub fn collection_registry(&self) -> SharedCollectionRegistry {
        self.collections.clone()
    }

    /// Set the embedding provider for text search support
    pub fn with_embedding_provider(mut self, provider: Arc<dyn EmbeddingProvider>) -> Self {
        self.embedding_provider = Some(provider);
        self
    }

    /// Set the graph index used for GraphRAG context expansion.
    /// For mutable shards, graph projection writes must share the ID mapping's
    /// WAL or be durable when the graph acknowledges them.
    pub fn with_graph_index(mut self, graph_index: Arc<dyn GraphIndex>) -> Self {
        self.graph_index = Some(graph_index);
        self
    }

    /// Set the optional SQL metadata index used by structured retrieval mode.
    pub fn with_metadata_sql_index(
        mut self,
        metadata_sql_index: Arc<dyn MetadataSqlIndex>,
    ) -> Self {
        self.metadata_sql_index = Some(metadata_sql_index);
        self
    }

    /// Rebuild the lexical index and document store from persisted source text.
    /// The existing projections remain usable if a rebuild fails.
    pub fn rebuild_lexical_index(&self) -> usize {
        self.try_rebuild_lexical_index().unwrap_or_else(|error| {
            warn!(%error, "failed to load persisted text for lexical rebuild");
            0
        })
    }

    /// Build the complete lexical projection before serving requests.
    pub fn try_rebuild_lexical_index(&self) -> Result<usize, AkiDbError> {
        let mut lexical = Bm25Index::new();
        let mut documents = HashMap::new();
        self.id_mapping.visit_texts(|id, text| {
            if self.id_mapping.get_internal_id(&id)?.is_some() {
                lexical.insert(id.clone(), text);
                documents.insert(id, text.to_owned());
            }
            Ok(())
        })?;

        let count = documents.len();
        {
            let mut current_lexical = self.lexical.write();
            let mut current_documents = self.documents.write();
            *current_lexical = lexical;
            *current_documents = documents;
        }
        if count > 0 {
            info!(
                documents = count,
                "rebuilt lexical index from persisted text"
            );
        }
        Ok(count)
    }

    /// Update the in-memory lexical index and document store for an upsert.
    ///
    /// Persistence of the source text itself is folded into the synced
    /// `upsert_with_vector_and_text` batch on the write path (and into
    /// `mark_deleted` on the delete path), so this method only keeps the
    /// in-memory projections aligned. Empty text clears any previous entry.
    fn sync_source_text(&self, vector_id: &VectorId, text: &str) {
        if text.is_empty() {
            self.lexical.write().remove(vector_id);
            self.documents.write().remove(vector_id);
            return;
        }

        self.lexical.write().insert(vector_id.clone(), text);
        self.documents
            .write()
            .insert(vector_id.clone(), text.to_string());
    }

    /// Rebuild the optional SQL metadata mirror from durable vector payloads.
    ///
    /// Returns the number of records successfully mirrored, or the error that
    /// stopped the rebuild. A failed clear/load must not be reported as "zero
    /// records": the document-recovery path uses the count to decide whether
    /// the durable projection marker can be cleared.
    pub fn rebuild_sql_metadata_index(&self) -> Result<usize, String> {
        if self.metadata_sql_index.is_none() {
            return Ok(0);
        }
        let stored_vectors = self.id_mapping.load_active_vectors().map_err(|e| {
            warn!(error = %e, "failed to load persisted vectors for SQL metadata rebuild");
            format!("failed to load persisted vectors for SQL metadata rebuild: {e}")
        })?;
        self.rebuild_sql_metadata_index_from_vectors(&stored_vectors)
    }

    /// Rebuild the SQL mirror from already validated startup data, using the
    /// internal IDs committed during HNSW reload. The caller holds off writes.
    pub fn rebuild_sql_metadata_index_from_vectors(
        &self,
        stored_vectors: &[StoredVectorEntry],
    ) -> Result<usize, String> {
        let Some(sql_index) = &self.metadata_sql_index else {
            return Ok(0);
        };
        sql_index.clear_collection(&self.collection).map_err(|e| {
            warn!(collection = %self.collection, error = %e, "failed to clear SQL metadata before rebuild");
            format!("failed to clear SQL metadata before rebuild: {e}")
        })?;

        let mut count = 0;
        let batch_size = sql_index.preferred_upsert_batch_size().max(1);
        let mut records = Vec::with_capacity(batch_size.min(stored_vectors.len()));
        for chunk in stored_vectors.chunks(batch_size) {
            records.extend(chunk.iter().map(|stored| {
                self.sql_metadata_record(
                    &VectorId::new(&stored.external_id),
                    stored.internal_id,
                    &stored.metadata,
                    stored.created_at,
                    stored.updated_at,
                )
            }));
            count += self.flush_sql_metadata_batch(&records);
            records.clear();
        }
        if count > 0 {
            info!(
                records = count,
                "rebuilt SQL metadata index from persisted vectors"
            );
        }
        Ok(count)
    }

    /// Rebuild metadata-derived graph projections from durable active vectors.
    ///
    /// Chunk nodes are removed in a first pass so stale projection edges cannot
    /// survive an interrupted vector/graph write. All active chunks are then
    /// projected again. Domain nodes that are not owned by a chunk are kept.
    pub fn rebuild_graph_index(&self) -> Result<usize, akidb_graph::GraphError> {
        let Some(graph) = &self.graph_index else {
            return Ok(0);
        };
        let stored_vectors = self.id_mapping.load_vectors_including_deleted()?;

        for stored in &stored_vectors {
            let vector_id = VectorId::new(&stored.external_id);
            let metadata = String::from_utf8_lossy(&stored.metadata);
            let workspace_id = Self::workspace_id_from_metadata(&metadata);
            graph.delete_node(&Self::chunk_node_id(&workspace_id, &vector_id))?;
        }

        let stored_vectors: Vec<_> = stored_vectors.into_iter().filter(|v| !v.deleted).collect();
        for stored in &stored_vectors {
            self.index_graph_chunk(&VectorId::new(&stored.external_id), &stored.metadata, None)?;
        }
        if !stored_vectors.is_empty() {
            info!(
                chunks = stored_vectors.len(),
                "rebuilt native graph projections from persisted vectors"
            );
        }
        Ok(stored_vectors.len())
    }

    /// Replay committed point deletes before serving, regardless of the
    /// optional projection reconciliation setting.
    pub fn recover_graph_deletes(&self) -> Result<(), AkiDbError> {
        let Some(graph) = &self.graph_index else {
            return Ok(());
        };
        for (vector_id, node_id) in self.id_mapping.pending_graph_deletes()? {
            let node_id = GraphNodeId::new(node_id);
            graph.delete_node(&node_id).map_err(|error| {
                AkiDbError::StorageError(format!(
                    "failed to replay graph delete for {node_id}: {error}"
                ))
            })?;
            self.id_mapping.finish_graph_delete(&vector_id)?;
        }
        Ok(())
    }

    /// Replay committed point upserts before serving, even when general
    /// reconciliation is disabled or the graph and vector counts match.
    pub fn recover_graph_refreshes(&self) -> Result<(), AkiDbError> {
        if self.graph_index.is_none() {
            return Ok(());
        }
        for (vector_id, previous_metadata) in self.id_mapping.pending_graph_refreshes()? {
            let metadata = self.id_mapping.get_active_metadata(&vector_id)?;
            self.replay_graph_refresh(&vector_id, metadata.as_deref(), &previous_metadata)?;
        }
        Ok(())
    }

    fn replay_graph_refresh(
        &self,
        vector_id: &VectorId,
        metadata: Option<&[u8]>,
        previous_metadata: &[u8],
    ) -> Result<(), AkiDbError> {
        if let Some(metadata) = metadata {
            self.index_graph_chunk(vector_id, metadata, Some(previous_metadata))
                .map_err(|error| {
                    AkiDbError::StorageError(format!(
                        "failed to replay graph refresh for {vector_id}: {error}"
                    ))
                })?;
        }
        self.id_mapping.finish_graph_refresh(vector_id)
    }

    /// Create a new service instance from SloConfig
    ///
    /// FIX BUG-HUNT-202: Convenience constructor that extracts threshold from config
    pub fn with_slo_config(
        index: Arc<I>,
        id_mapping: Arc<IdMapping<S>>,
        collection: impl Into<String>,
        slo_config: &akidb_common::config::SloConfig,
    ) -> Self {
        // Convert from ms to us
        let slo_threshold_us = slo_config.reference.target_p95_ms * 1000;
        Self::with_slo_threshold(index, id_mapping, collection, slo_threshold_us)
    }

    /// Embed text with the configured provider, if any. Used by the MCP layer.
    pub fn embed_text(&self, text: &str) -> std::result::Result<Vec<f32>, String> {
        match &self.embedding_provider {
            Some(p) => p.embed_text(text),
            None => Err("no embedding provider configured".to_string()),
        }
    }

    /// Whether an embedding provider is configured.
    pub fn has_embedding_provider(&self) -> bool {
        self.embedding_provider.is_some()
    }

    fn preview_text(text: &str, max_chars: usize) -> String {
        text.chars().take(max_chars).collect()
    }

    fn validate_search_controls(top_k: u32, nprobe: Option<u32>) -> Result<(), Status> {
        if top_k == 0 {
            return Err(Status::invalid_argument("top_k must be greater than 0"));
        }
        if top_k > 10000 {
            return Err(Status::invalid_argument("top_k exceeds maximum of 10000"));
        }
        if nprobe == Some(0) {
            return Err(Status::invalid_argument("nprobe must be greater than 0"));
        }
        Ok(())
    }

    fn validate_positive_finite_option(name: &str, value: Option<f32>) -> Result<(), Status> {
        if let Some(value) = value {
            if !value.is_finite() || value <= 0.0 {
                return Err(Status::invalid_argument(format!(
                    "{name} must be finite and greater than 0"
                )));
            }
        }
        Ok(())
    }

    fn validate_text_search_options(req: &TextSearchRequest) -> Result<(), Status> {
        Self::validate_positive_finite_option("dense_weight", req.dense_weight)?;
        Self::validate_positive_finite_option("lexical_weight", req.lexical_weight)?;
        if req.pack {
            if req.pack_token_budget == Some(0) {
                return Err(Status::invalid_argument(
                    "pack_token_budget must be greater than 0 when pack is enabled",
                ));
            }
            if let Some(budget) = req.pack_token_budget {
                if budget > MAX_PACK_TOKEN_BUDGET {
                    return Err(Status::invalid_argument(format!(
                        "pack_token_budget exceeds maximum of {MAX_PACK_TOKEN_BUDGET}"
                    )));
                }
            }
        }
        if let Some(lambda) = req.mmr_lambda {
            if !lambda.is_finite() || !(0.0..=1.0).contains(&lambda) {
                return Err(Status::invalid_argument(
                    "mmr_lambda must be finite and between 0 and 1",
                ));
            }
        }
        if let Some(depth) = req.graph_max_depth {
            if depth == 0 || depth > MAX_GRAPH_DEPTH {
                return Err(Status::invalid_argument(format!(
                    "graph_max_depth must be between 1 and {MAX_GRAPH_DEPTH}"
                )));
            }
        }
        if let Some(fanout) = req.graph_per_seed_fanout {
            if fanout == 0 || fanout > MAX_GRAPH_PER_SEED_FANOUT {
                return Err(Status::invalid_argument(format!(
                    "graph_per_seed_fanout must be between 1 and {MAX_GRAPH_PER_SEED_FANOUT}"
                )));
            }
        }
        if let Some(nodes) = req.graph_max_expanded_nodes {
            if nodes == 0 || nodes > MAX_GRAPH_EXPANDED_NODES {
                return Err(Status::invalid_argument(format!(
                    "graph_max_expanded_nodes must be between 1 and {MAX_GRAPH_EXPANDED_NODES}"
                )));
            }
        }
        Ok(())
    }

    fn validate_query_vector(query: &[f32]) -> Result<(), Status> {
        if query.is_empty() {
            return Err(Status::invalid_argument("Query vector cannot be empty"));
        }
        if query.iter().any(|v| v.is_nan() || v.is_infinite()) {
            return Err(Status::invalid_argument(
                "Query vector contains NaN or Infinity values",
            ));
        }
        Ok(())
    }

    fn validate_embedding_vector(vector: &[f32]) -> Result<(), Status> {
        if vector.is_empty() {
            return Err(Status::internal(
                "Embedding provider returned invalid query vector: vector cannot be empty",
            ));
        }
        if vector.iter().any(|v| v.is_nan() || v.is_infinite()) {
            return Err(Status::internal(
                "Embedding provider returned invalid query vector: contains NaN or Infinity",
            ));
        }
        Ok(())
    }

    fn validate_request_collection(&self, collection: &str) -> Result<(), Status> {
        if collection.is_empty() {
            return Err(Status::invalid_argument("collection cannot be empty"));
        }
        // Allow registered collection names; the active shard still serves one
        // physical index, so non-active registered collections are rejected
        // until multi-index routing lands.
        if collection != self.collection {
            if self.collections.get(collection).is_some() {
                return Err(Status::failed_precondition(format!(
                    "collection '{collection}' is registered but not the active shard collection '{}'",
                    self.collection
                )));
            }
            return Err(Status::invalid_argument(format!(
                "collection '{}' does not match shard collection '{}'",
                collection, self.collection
            )));
        }
        Ok(())
    }

    fn insert_inner(
        &self,
        request: Request<InsertRequest>,
    ) -> Result<Response<InsertResponse>, Status> {
        let start = Instant::now();
        let ctx = self.request_auth_context(&request);
        let req = request.into_inner();

        debug!("Insert request for ID: {}", req.id);
        self.validate_request_collection(&req.collection)?;

        // Validate input
        if let Err(message) = Self::validate_vector_payload(&req.id, &req.vector) {
            return Err(Status::invalid_argument(message));
        }
        if let Err(message) = Self::validate_metadata_json(&req.metadata) {
            return Err(Status::invalid_argument(message));
        }

        let stamped_metadata = stamp_write_metadata(
            &req.metadata,
            &ctx,
            &self.acl,
            self.embedding_model_id.as_deref(),
        )
        .map_err(Status::invalid_argument)?;

        let vector_id = VectorId::new(&req.id);
        let vector: Vec<f32> = req.vector;
        let _mutation_guard = MutationLockGuard::try_acquire(&self.mutation_locks, req.id.clone())
            .ok_or_else(|| {
                Status::aborted(format!(
                    "Concurrent mutation in progress for ID: {}",
                    req.id
                ))
            })?;

        let previous = self.load_insert_state(&vector_id, &ctx)?;
        let internal_id = self.insert_vector_for_write(&vector_id, &vector, &previous)?;
        crash_point("insert.after_index_insert");

        // Persist ID mapping, vector payload, and source text atomically in
        // one synced batch. If this fails, rollback the index insert.
        let pending_graph_metadata = match self.persist_point_upsert(
            &vector_id,
            internal_id,
            &vector,
            &stamped_metadata,
            Some(&req.text),
            previous.metadata(),
        ) {
            Ok(pending_metadata) => pending_metadata,
            Err(error) => {
                return Err(self.failed_vector_upsert(
                    &vector_id,
                    &previous,
                    Some(internal_id),
                    error,
                ));
            }
        };
        crash_point("insert.after_durable_write");
        if let Some(old_id) = previous.internal_id.filter(|old_id| *old_id != internal_id) {
            if let Err(e) = self.index.delete(old_id) {
                warn!(
                    vector_id = %vector_id,
                    old_internal_id = old_id.0,
                    error = %e,
                    "failed to remove replaced vector during insert upsert"
                );
            }
        }

        // Keep BM25, context packing, and persisted source text aligned with
        // upsert semantics. Empty text clears any previous source text.
        self.sync_source_text(&vector_id, &req.text);
        self.project_point_upsert(
            &vector_id,
            &stamped_metadata,
            pending_graph_metadata.as_deref().or(previous.metadata()),
        );
        self.index_sql_metadata(&vector_id, internal_id.0, &stamped_metadata);

        let elapsed = start.elapsed();
        info!("Inserted vector {} in {:?}", req.id, elapsed);

        Ok(Response::new(InsertResponse {
            success: true,
            id: req.id,
            internal_id: internal_id.0,
            visibility: Some(VisibilityInfo {
                insert_visibility: "within_100ms".to_string(),
                delete_visibility: String::new(),
            }),
        }))
    }

    fn search_inner(
        &self,
        request: Request<SearchRequest>,
        deadline: SearchDeadline,
    ) -> Result<Response<SearchResponse>, Status> {
        let start = Instant::now();
        let ctx = self.request_auth_context(&request);
        let req = request.into_inner();

        debug!("Search request, top_k: {}", req.top_k);

        self.validate_request_collection(&req.collection)?;
        Self::validate_search_controls(req.top_k, req.nprobe)?;
        Self::validate_query_vector(&req.query)?;

        let metadata_filter = self
            .compile_search_filter(&req.filter, req.tag_filter.clone(), &ctx)?
            .map(Arc::new);
        let top_k = req.top_k as usize;
        let search_k = self.filtered_search_k(top_k, metadata_filter.is_some());
        // Over-fetch when grouping so each group still has candidates after cut.
        let grouped = !req.group_by.trim().is_empty();
        let fetch_k = if grouped {
            search_k.saturating_mul(4).max(search_k)
        } else {
            search_k
        };
        let params = SearchParams::new(fetch_k).with_optional_nprobe(req.nprobe);
        let params = self.attach_metadata_predicate(params, metadata_filter, deadline);
        let window = self
            .index
            .search_window_until(&req.query, &params, deadline.0)
            .map_err(Self::to_status)?;

        let elapsed = start.elapsed();
        let latency_us = elapsed.as_micros() as u64;

        let scan_limited = window.candidate_limited;
        let ranked = window
            .results
            .into_iter()
            .map(|r| ScoredId::new(r.id, r.score));
        let response_results = Self::group_results(
            self.hydrate_results(ranked, req.score_threshold, deadline),
            top_k,
            &req.group_by,
            req.group_size,
        );
        deadline.check()?;
        let candidate_limited = scan_limited && response_results.len() < top_k;

        info!(
            "Search returned {} results in {:?}",
            response_results.len(),
            elapsed
        );

        Ok(Response::new(SearchResponse {
            results: response_results,
            partial: false,
            missing_shards: vec![],
            coverage: 1.0,
            latency_us,
            // FIX BUG-HUNT-202: Use configurable SLO threshold instead of hardcoded 50ms
            within_slo: latency_us < self.slo_threshold_us,
            degraded_mode: false,
            context_pack: String::new(),
            serving_generation: None,
            context_pack_v1: None,
            diagnostics: None,
            candidate_limited: Some(candidate_limited),
        }))
    }

    fn delete_inner(
        &self,
        request: Request<DeleteRequest>,
    ) -> Result<Response<DeleteResponse>, Status> {
        let start = Instant::now();
        let ctx = self.request_auth_context(&request);
        let req = request.into_inner();

        Self::validate_mutable_id(&req.id).map_err(Status::failed_precondition)?;
        debug!("Delete request for ID: {}", req.id);
        self.validate_request_collection(&req.collection)?;
        if let Err(message) = Self::validate_vector_id(&req.id) {
            return Err(Status::invalid_argument(message));
        }

        let vector_id = VectorId::new(&req.id);
        let _mutation_guard = MutationLockGuard::try_acquire(&self.mutation_locks, req.id.clone())
            .ok_or_else(|| {
                Status::aborted(format!(
                    "Concurrent mutation in progress for ID: {}",
                    req.id
                ))
            })?;
        let existing = if self.acl.enforce_workspace || self.graph_index.is_some() {
            self.ensure_existing_vector_access(&vector_id, &ctx)?
        } else {
            None
        };
        let graph_delete = self
            .graph_index
            .as_ref()
            .zip(existing.as_ref().filter(|payload| !payload.deleted))
            .map(|(graph, payload)| {
                let metadata = String::from_utf8_lossy(&payload.metadata);
                let workspace_id = Self::workspace_id_from_metadata(&metadata);
                (graph, Self::chunk_node_id(&workspace_id, &vector_id))
            });

        // Commit the tombstone and source-text removal before changing any
        // projection. A failed sync can still leave the tombstone visible.
        let node_id = graph_delete.as_ref().map(|(_, id)| id.as_str());
        let deleted = match self
            .id_mapping
            .mark_deleted_with_graph_cleanup(&vector_id, node_id)
        {
            Ok(deleted) => deleted,
            Err(error) => {
                match self.id_mapping.is_deleted(&vector_id) {
                    Ok(false) => return Err(Self::to_status(error)),
                    Ok(true) => {}
                    Err(read_error) => {
                        tracing::error!(%vector_id, %read_error, "failed to verify durable tombstone");
                    }
                }
                return Err(self.failed_vector_delete(&vector_id, "canonical tombstone", error));
            }
        };
        let status = match deleted {
            Some(internal_id) => {
                crash_point("delete.after_durable_write");
                self.index.delete(internal_id).map_err(|error| {
                    self.failed_vector_delete(&vector_id, "ANN projection", error)
                })?;
                self.sync_source_text(&vector_id, "");
                self.delete_sql_metadata(&vector_id);
                if let Some((graph, node_id)) = graph_delete {
                    graph.delete_node(&node_id).map_err(|error| {
                        self.failed_vector_delete(&vector_id, "graph projection", error)
                    })?;
                    // The mutable server's graph shares the canonical RocksDB
                    // WAL. If the later marker removal survives a crash, the
                    // earlier graph removal survives too.
                    if let Err(error) = self.id_mapping.finish_graph_delete(&vector_id) {
                        warn!(%vector_id, %error, "graph delete marker will be replayed at restart");
                    }
                }
                DeleteStatus::Deleted
            }
            None => {
                // Check if already deleted
                if self
                    .id_mapping
                    .exists(&vector_id)
                    .map_err(Self::to_status)?
                {
                    DeleteStatus::AlreadyDeleted
                } else {
                    DeleteStatus::NotFound
                }
            }
        };
        let elapsed = start.elapsed();
        info!(
            "Delete {} completed in {:?} with status {:?}",
            req.id, elapsed, status
        );

        Ok(Response::new(DeleteResponse {
            success: true,
            id: req.id,
            status: status as i32,
            visibility: "immediate".to_string(),
        }))
    }

    fn failed_vector_delete(
        &self,
        vector_id: &VectorId,
        phase: &'static str,
        error: impl std::fmt::Display,
    ) -> Status {
        self.serving_fault
            .store(true, std::sync::atomic::Ordering::Release);
        tracing::error!(%vector_id, phase, %error, "vector delete requires restart recovery");
        Status::unavailable("shard projections require restart recovery")
    }

    fn update_inner(
        &self,
        request: Request<UpdateRequest>,
    ) -> Result<Response<UpdateResponse>, Status> {
        let ctx = self.request_auth_context(&request);
        let mut req = request.into_inner();

        Self::validate_mutable_id(&req.id).map_err(Status::failed_precondition)?;
        debug!("Update request for ID: {}", req.id);
        self.validate_request_collection(&req.collection)?;

        // Validate input
        if req.id.is_empty() {
            return Err(Status::invalid_argument("Vector ID cannot be empty"));
        }
        if req.id.len() > 1024 {
            return Err(Status::invalid_argument(
                "Vector ID exceeds maximum length of 1024",
            ));
        }
        if req.vector.iter().any(|v| v.is_nan() || v.is_infinite()) {
            return Err(Status::invalid_argument(
                "Vector contains NaN or Infinity values",
            ));
        }
        if req.vector.is_empty() {
            return Err(Status::invalid_argument("Vector cannot be empty"));
        }
        if let Err(message) = Self::validate_metadata_json(&req.metadata) {
            return Err(Status::invalid_argument(message));
        }

        // Stamp workspace / embedding model after JSON validation (same as insert).
        req.metadata = stamp_write_metadata(
            &req.metadata,
            &ctx,
            &self.acl,
            self.embedding_model_id.as_deref(),
        )
        .map_err(Status::invalid_argument)?;

        let vector_id = VectorId::new(&req.id);
        let _mutation_guard = MutationLockGuard::try_acquire(&self.mutation_locks, req.id.clone())
            .ok_or_else(|| {
                Status::aborted(format!(
                    "Concurrent mutation in progress for ID: {}",
                    req.id
                ))
            })?;
        let payload = self.ensure_existing_vector_access(&vector_id, &ctx)?;
        let previous = self.load_mutation_state(&vector_id, payload)?;
        self.do_update_locked(&req.id, &vector_id, &req.vector, &req.metadata, &previous)
    }

    fn get_inner(&self, request: Request<GetRequest>) -> Result<Response<GetResponse>, Status> {
        let ctx = self.request_auth_context(&request);
        let req = request.into_inner();
        self.validate_request_collection(&req.collection)?;
        if let Err(message) = Self::validate_vector_id(&req.id) {
            return Err(Status::invalid_argument(message));
        }

        let vector_id = VectorId::new(&req.id);
        self.ensure_existing_vector_access(&vector_id, &ctx)?;

        // Get internal ID
        let internal_id = self
            .id_mapping
            .get_internal_id(&vector_id)
            .map_err(Self::to_status)?
            .ok_or_else(|| Status::not_found(format!("Vector not found: {}", req.id)))?;

        let stored_vector = self
            .id_mapping
            .get_vector(&vector_id)
            .map_err(Self::to_status)?;

        // Get vector from the hot index first, then durable storage. The
        // fallback matters after process restart while the index is rebuilding.
        let vector = match self
            .index
            .get_vector(internal_id)
            .map_err(Self::to_status)?
        {
            Some(vector) => vector,
            None => stored_vector
                .as_ref()
                .map(|entry| entry.vector.clone())
                .ok_or_else(|| Status::not_found(format!("Vector not found: {}", req.id)))?,
        };
        let metadata = stored_vector
            .as_ref()
            .map(|entry| String::from_utf8_lossy(&entry.metadata).into_owned())
            .unwrap_or_default();

        Ok(Response::new(GetResponse {
            id: req.id,
            vector,
            metadata,
            found: true,
            serving_generation: None,
        }))
    }

    fn insert_batch_inner(
        &self,
        request: Request<InsertBatchRequest>,
    ) -> Result<Response<InsertBatchResponse>, Status> {
        let start = Instant::now();
        let ctx = self.request_auth_context(&request);
        let req = request.into_inner();

        debug!("Insert batch request for {} vectors", req.vectors.len());
        self.validate_request_collection(&req.collection)?;
        Self::validate_unique_batch_ids(&req.vectors)?;

        let mut inserted_count = 0u32;
        let mut failed_ids = Vec::new();
        let mut timing = tracing::enabled!(target: "akidb::insert_batch", tracing::Level::DEBUG)
            .then(InsertBatchTiming::default);
        let sql_batch_size = self
            .metadata_sql_index
            .as_deref()
            .map_or(1, MetadataSqlIndex::preferred_upsert_batch_size)
            .max(1);
        let mut sql_records = Vec::new();
        let mut sql_guards = Vec::new();

        for (position, mut vector) in req.vectors.into_iter().enumerate() {
            if self.ensure_serving().is_err() {
                failed_ids.push(vector.id);
                continue;
            }
            if position % sql_batch_size == 0 && !sql_records.is_empty() {
                time_batch_phase(timing.as_mut().map(|t| &mut t.sql), || {
                    self.flush_sql_metadata_batch(&sql_records);
                });
                sql_guards.clear();
                sql_records.clear();
            }
            if let Err(message) = Self::validate_vector_payload(&vector.id, &vector.embedding) {
                warn!(
                    "Batch insert: ID {} failed validation: {}",
                    vector.id, message
                );
                failed_ids.push(vector.id);
                continue;
            }
            if let Err(message) = Self::validate_metadata_json(&vector.metadata) {
                warn!(
                    "Batch insert: ID {} failed metadata validation: {}",
                    vector.id, message
                );
                failed_ids.push(vector.id);
                continue;
            }

            vector.metadata = match stamp_write_metadata(
                &vector.metadata,
                &ctx,
                &self.acl,
                self.embedding_model_id.as_deref(),
            ) {
                Ok(metadata) => metadata,
                Err(message) => {
                    warn!(
                        "Batch insert: ID {} failed workspace metadata validation: {}",
                        vector.id, message
                    );
                    failed_ids.push(vector.id);
                    continue;
                }
            };

            let vector_id = VectorId::new(&vector.id);
            let Some(mutation_guard) =
                MutationLockGuard::try_acquire(&self.mutation_locks, vector.id.clone())
            else {
                warn!(
                    "Batch insert: ID {} has a concurrent mutation in progress",
                    vector.id
                );
                failed_ids.push(vector.id);
                continue;
            };
            let previous = match self.load_insert_state(&vector_id, &ctx) {
                Ok(previous) => previous,
                Err(error) => {
                    warn!(vector_id = %vector_id, %error, "Batch insert: failed to load previous vector");
                    failed_ids.push(vector.id);
                    continue;
                }
            };
            let index_result = time_batch_phase(timing.as_mut().map(|t| &mut t.indexes), || {
                self.insert_vector_for_write(&vector_id, &vector.embedding, &previous)
            });
            match index_result {
                Ok(internal_id) => {
                    let mapping_result =
                        time_batch_phase(timing.as_mut().map(|t| &mut t.rocksdb), || {
                            self.persist_point_upsert(
                                &vector_id,
                                internal_id,
                                &vector.embedding,
                                &vector.metadata,
                                Some(&vector.text),
                                previous.metadata(),
                            )
                        });
                    match mapping_result {
                        Ok(pending_graph_metadata) => {
                            crash_point("insert_batch.after_durable_write");
                            time_batch_phase(timing.as_mut().map(|t| &mut t.indexes), || {
                                if let Some(old_id) =
                                    previous.internal_id.filter(|old_id| *old_id != internal_id)
                                {
                                    if let Err(e) = self.index.delete(old_id) {
                                        warn!(
                                            vector_id = %vector.id,
                                            old_internal_id = old_id.0,
                                            error = %e,
                                            "Batch insert: failed to remove replaced vector"
                                        );
                                    }
                                }
                                self.sync_source_text(&vector_id, &vector.text);
                                self.project_point_upsert(
                                    &vector_id,
                                    &vector.metadata,
                                    pending_graph_metadata.as_deref().or(previous.metadata()),
                                );
                            });
                            time_batch_phase(timing.as_mut().map(|t| &mut t.sql), || {
                                if sql_batch_size > 1 {
                                    let now = Self::current_timestamp_ms();
                                    sql_records.push(self.sql_metadata_record(
                                        &vector_id,
                                        internal_id.0,
                                        &vector.metadata,
                                        now,
                                        now,
                                    ));
                                    // An update or delete cannot overtake its pending SQL upsert.
                                    sql_guards.push(mutation_guard);
                                } else {
                                    self.index_sql_metadata(
                                        &vector_id,
                                        internal_id.0,
                                        &vector.metadata,
                                    );
                                }
                            });
                            inserted_count += 1;
                        }
                        Err(error) => {
                            let status = self.failed_vector_upsert(
                                &vector_id,
                                &previous,
                                Some(internal_id),
                                error,
                            );
                            warn!(vector_id = %vector_id, error = %status, "Batch insert: durable write failed");
                            failed_ids.push(vector.id);
                        }
                    }
                }
                Err(e) => {
                    // FIX BUG-074: Log error details for failed inserts
                    warn!(
                        "Batch insert: ID {} failed during index.insert: {}",
                        vector.id, e
                    );
                    failed_ids.push(vector.id);
                }
            }
        }

        if !sql_records.is_empty() {
            time_batch_phase(timing.as_mut().map(|t| &mut t.sql), || {
                self.flush_sql_metadata_batch(&sql_records);
            });
            sql_guards.clear();
        }
        let elapsed = start.elapsed();
        if let Some(timing) = timing {
            debug!(target: "akidb::insert_batch",
                inserted_count,
                failed_count = failed_ids.len(),
                total_us = elapsed.as_micros() as u64,
                rocksdb_us = timing.rocksdb.as_micros() as u64,
                indexes_us = timing.indexes.as_micros() as u64,
                sql_us = timing.sql.as_micros() as u64,
                "insert_batch_phase_timing"
            );
        }
        info!(
            "Batch insert: {} succeeded, {} failed in {:?}",
            inserted_count,
            failed_ids.len(),
            elapsed
        );

        Ok(Response::new(InsertBatchResponse {
            success: failed_ids.is_empty(),
            inserted_count,
            failed_ids,
        }))
    }

    async fn run_text_search(
        &self,
        request: Request<TextSearchRequest>,
        received: Instant,
        client_timeout: Option<Duration>,
    ) -> Result<Response<SearchResponse>, Status> {
        let _guard = self
            .admission
            .acquire_before(AdmissionClass::Search, received, client_timeout)
            .await?;
        admission::check_deadline(received, client_timeout)?;
        self.ensure_serving()?;
        let start = Instant::now();
        let ctx = self.request_auth_context(&request);
        let req = request.into_inner();

        if req.text.trim().is_empty() {
            return Err(Status::invalid_argument("Text cannot be empty"));
        }
        self.validate_request_collection(&req.collection)?;
        Self::validate_search_controls(req.top_k, req.nprobe)?;
        Self::validate_text_search_options(&req)?;

        let metadata_filter = self
            .compile_search_filter(&req.filter, req.tag_filter.clone(), &ctx)?
            .map(Arc::new);

        let requested_mode = Self::requested_text_retrieval_mode(&req)?;
        let mut planner_input = PlannerInput::new(req.text.clone())
            .with_pack(req.pack)
            .with_metadata_filter(metadata_filter.is_some());
        if let Some(mode) = requested_mode {
            planner_input = planner_input.with_requested_mode(mode);
        }
        let planner_trace = plan_query(&planner_input);
        // The search permit accounts for embedding and retrieval. Remote I/O
        // runs outside the serving gate, which only protects local projections.
        let query_vector = if planner_trace.vector_weight > 0.0 {
            let provider = self.embedding_provider.as_ref().ok_or_else(|| {
                Status::unavailable(
                    "TextSearch vector retrieval requires an embedding provider to be configured",
                )
            })?;
            let embedding = admission::run_blocking(|| {
                let remaining = admission::remaining_before_deadline(received, client_timeout)?;
                provider.embed_text_with_timeout(&req.text, remaining)
            });
            admission::check_deadline(received, client_timeout)
                .map_err(|_| Status::deadline_exceeded("grpc deadline expired during embedding"))?;
            let query_vector = embedding?;
            Self::validate_embedding_vector(&query_vector)?;
            debug!(
                text_len = req.text.len(),
                embedding_dim = query_vector.len(),
                "TextSearch embedding generated"
            );
            Some(query_vector)
        } else {
            None
        };

        self.run_serving(received, client_timeout, false, |svc| {
            svc.text_search_inner(PreparedTextSearch {
                req,
                ctx,
                start,
                metadata_filter,
                requested_mode,
                planner_trace,
                query_vector,
                deadline: SearchDeadline::new(received, client_timeout),
            })
        })
    }

    fn text_search_inner(
        &self,
        search: PreparedTextSearch,
    ) -> Result<Response<SearchResponse>, Status> {
        let PreparedTextSearch {
            req,
            ctx,
            start,
            metadata_filter,
            requested_mode,
            planner_trace,
            query_vector,
            deadline,
        } = search;
        if matches!(planner_trace.mode, RetrievalMode::StructuredSql) {
            return self.sql_metadata_text_search(
                &req,
                start,
                metadata_filter.as_deref(),
                &ctx,
                deadline,
            );
        }
        debug!(
            mode = ?planner_trace.mode,
            graph_enabled = planner_trace.graph_enabled,
            reasons = ?planner_trace.reasons,
            "TextSearch planner trace"
        );

        let top_k = req.top_k as usize;
        let graph_max_expanded_nodes =
            req.graph_max_expanded_nodes
                .unwrap_or(DEFAULT_GRAPH_EXPANDED_NODES) as usize;
        // Keep a larger pool before score/group cuts so threshold/group_by can select.
        let graph_pool_cap = if planner_trace.graph_enabled {
            top_k.saturating_add(graph_max_expanded_nodes)
        } else {
            top_k
        };
        let pool_cap = top_k.saturating_mul(8).max(top_k).max(graph_pool_cap);

        // Over-fetch a candidate pool when a later stage (fusion, rerank,
        // diversity) needs room to reorder; otherwise fetch exactly top_k.
        let use_dense = query_vector.is_some();
        let use_lexical = planner_trace.lexical_weight > 0.0;
        let mut dense_candidate_limited = false;
        let needs_pool = (use_dense && use_lexical) || req.rerank || req.diversity;
        let mut search_k = if needs_pool {
            top_k.saturating_mul(4).clamp(top_k, top_k.max(200))
        } else {
            top_k
        };
        search_k = self.filtered_search_k(search_k, metadata_filter.is_some());

        let dense = if let Some(query_vector) = query_vector {
            let params = SearchParams::new(search_k).with_optional_nprobe(req.nprobe);
            let params = self.attach_metadata_predicate(params, metadata_filter.clone(), deadline);

            // Drop only truly non-finite scores (NaN, inf, -inf) from the
            // raw index output. Zero-score hits are kept here so dense-only
            // and lexical-fusion paths can still surface them.
            let dense_window = self
                .index
                .search_window_until(&query_vector, &params, deadline.0)
                .map_err(Self::to_status)?;
            let mut dense_hits = dense_window.results;
            dense_candidate_limited = dense_window.candidate_limited;
            dense_hits.retain(|r| r.score.is_finite());
            dense_hits
        } else {
            Vec::new()
        };

        let mut filtered_ids = HashSet::new();
        let lexical = if use_lexical {
            let lexical_k =
                if !use_dense && (planner_trace.graph_enabled || !req.group_by.trim().is_empty()) {
                    search_k.max(pool_cap)
                } else {
                    search_k
                };
            // Score under the lexical guard and release it before reading
            // durable metadata. Ineligible hits never take a slot in RRF.
            let candidates = deadline.read(&self.lexical)?.score_candidates(&req.text);
            deadline.check()?;
            candidates.try_top_k_where(lexical_k, |id| {
                deadline.check()?;
                let eligible = metadata_filter
                    .as_deref()
                    .is_none_or(|filter| self.metadata_matches_filter(id, filter));
                if !eligible && req.include_diagnostics {
                    filtered_ids.insert(id.clone());
                }
                Ok::<_, Status>(eligible)
            })?
        } else {
            Vec::new()
        };
        deadline.check()?;
        let dense_candidate_count = dense.len();
        let lexical_candidate_count = lexical.len();

        // Base ranked list: hybrid fusion (dense + lexical via RRF) or dense-only.
        // An empty lexical index degrades hybrid cleanly to dense ranking.
        let mut ranked: Vec<ScoredId> = if use_dense && use_lexical && !lexical.is_empty() {
            // Only allow zero/non-positive dense scores into RRF when the same id
            // also appears in the lexical results (proving a real non-dense signal).
            // This prevents orthogonal dense hits with no lexical overlap from
            // gaming fusion by index position alone.
            let lexical_ids: HashSet<_> = lexical.iter().map(|s| &s.id).collect();
            let dense_scored: Vec<ScoredId> = dense
                .iter()
                .filter(|r| r.score > 0.0 || lexical_ids.contains(&r.id))
                .map(|r| ScoredId::new(r.id.clone(), r.score))
                .collect();
            let fuser = HybridFuser::new().with_weights(
                req.dense_weight.unwrap_or(planner_trace.vector_weight),
                req.lexical_weight.unwrap_or(planner_trace.lexical_weight),
            );
            fuser.fuse(&dense_scored, &lexical, search_k)
        } else if use_lexical && !lexical.is_empty() {
            lexical
        } else {
            dense
                .iter()
                .map(|r| ScoredId::new(r.id.clone(), r.score))
                .collect()
        };

        if let Some(metadata_filter) = &metadata_filter {
            ranked.retain(|s| {
                if deadline.expired() {
                    return false;
                }
                let eligible = self.metadata_matches_filter(&s.id, metadata_filter);
                if !eligible && req.include_diagnostics {
                    filtered_ids.insert(s.id.clone());
                }
                eligible
            });
        }

        deadline.check()?;
        let graph_depth = req
            .graph_max_depth
            .unwrap_or_else(|| u32::from(planner_trace.graph_depth.max(DEFAULT_GRAPH_DEPTH as u8)))
            as u8;
        let graph_per_seed_fanout = req
            .graph_per_seed_fanout
            .unwrap_or(DEFAULT_GRAPH_PER_SEED_FANOUT) as usize;
        let mut graph_expansions = Vec::new();
        let mut graph_expanded_ids = HashSet::<VectorId>::new();
        let mut graph_truncated = false;
        let mut graph_failed = false;

        if planner_trace.graph_enabled {
            if let Some(graph) = &self.graph_index {
                let mut rank_positions: HashMap<_, _> = ranked
                    .iter()
                    .enumerate()
                    .map(|(position, item)| (item.id.clone(), position))
                    .collect();
                // Keep the winning graph score separate from any stronger base score.
                let mut contributions = HashMap::<VectorId, (f32, Option<usize>)>::new();
                let base_result_seeds: Vec<ScoredId> =
                    ranked.iter().take(MAX_GRAPH_SEEDS).cloned().collect();
                let graph_seed_score = ranked
                    .iter()
                    .map(|item| item.score)
                    .filter(|score| score.is_finite())
                    .fold(None, |best: Option<f32>, score| {
                        Some(best.map_or(score, |current| current.max(score)))
                    })
                    // An exact file/symbol query seed is authoritative enough
                    // to beat the best semantic seed at hop one; subsequent
                    // hops still decay by GRAPH_HOP_DECAY.
                    .map(|score| score / GRAPH_HOP_DECAY + 0.0001)
                    .unwrap_or(1.0);

                let query_seeds = Self::graph_seed_nodes_from_query(&req.text, &ctx.workspace_id)
                    .into_iter()
                    .take(MAX_GRAPH_SEEDS)
                    .map(|node_id| {
                        let seed_id = req.include_diagnostics.then(|| node_id.to_string());
                        (node_id, seed_id, graph_seed_score)
                    });
                let result_seeds = base_result_seeds.into_iter().map(|seed| {
                    let node_id = Self::chunk_node_id(&ctx.workspace_id, &seed.id);
                    let seed_id = req.include_diagnostics.then(|| seed.id.to_string());
                    (node_id, seed_id, seed.score)
                });
                // Bound candidate checks independently of the eligible result count.
                let mut remaining_candidates = self
                    .filter_settings
                    .max_postfilter_candidates
                    .max(graph_max_expanded_nodes);

                for (node_id, seed_id, seed_score) in query_seeds.chain(result_seeds) {
                    deadline.check()?;
                    if graph_truncated && remaining_candidates == 0 {
                        break;
                    }
                    let remaining = graph_max_expanded_nodes - contributions.len();
                    let best_seed_contribution = (seed_score * GRAPH_HOP_DECAY)
                        .max(seed_score * GRAPH_HOP_DECAY.powi(i32::from(graph_depth)));
                    let revisit = |id: &VectorId| {
                        contributions
                            .get(id)
                            .is_some_and(|(score, _)| best_seed_contribution > *score)
                    };
                    let can_revisit = contributions
                        .values()
                        .any(|(score, _)| best_seed_contribution > *score);
                    let seek_new = remaining > 0 || !graph_truncated;
                    if !seek_new && !can_revisit {
                        continue;
                    }
                    let graph_request = RelatedChunksRequest::new(node_id.clone())
                        .with_max_depth(graph_depth)
                        .with_per_hop_limit(graph_per_seed_fanout)
                        .with_limit(remaining);

                    let lookup_failure = std::cell::Cell::new(None);
                    let eligible = |id: &VectorId| {
                        let relevant = if contributions.contains_key(id) {
                            revisit(id)
                        } else {
                            seek_new
                        };
                        // A relationship may lead through an unresolved or retired chunk.
                        // Only live vectors can take a slot in the result window.
                        if !relevant || deadline.expired() {
                            return false;
                        }
                        self.id_mapping
                            .with_active_metadata(id, |metadata| {
                                metadata.is_some_and(|raw| {
                                    metadata_filter
                                        .as_deref()
                                        .is_none_or(|filter| filter.matches_bytes(raw))
                                })
                            })
                            .unwrap_or_else(|error| {
                                lookup_failure.set(Some(error));
                                false
                            })
                    };
                    let window = graph.related_chunks_window_with_revisits_until(
                        graph_request,
                        req.include_diagnostics,
                        &mut remaining_candidates,
                        &eligible,
                        can_revisit.then_some(&revisit as &dyn Fn(&VectorId) -> bool),
                        deadline.0,
                    );
                    deadline.check()?;
                    if let Some(error) = lookup_failure.into_inner() {
                        graph_failed = true;
                        warn!(seed = %node_id, %error, "graph candidate lookup failed");
                    }
                    let window = match window {
                        Ok(window) => window,
                        Err(error) => {
                            graph_failed = true;
                            warn!(seed = %node_id, %error, "graph seed expansion failed");
                            continue;
                        }
                    };
                    graph_truncated |= window.truncated;
                    for chunk in window.chunks {
                        let id = chunk.vector_id;
                        let score = seed_score * GRAPH_HOP_DECAY.powi(i32::from(chunk.hop));
                        let previous = contributions.get(&id).copied();
                        // Equal contributions retain the first deterministic path.
                        if previous.is_some_and(|(best_score, _)| score <= best_score) {
                            continue;
                        }
                        let evidence_index = seed_id.as_ref().map(|seed_id| {
                            let evidence = GraphExpansionEvidence {
                                result_id: id.to_string(),
                                seed_id: seed_id.clone(),
                                hop: u32::from(chunk.hop),
                                score_contribution: score,
                                path: chunk
                                    .path_edges
                                    .iter()
                                    .map(Self::graph_edge_evidence)
                                    .collect(),
                            };
                            if let Some(index) = previous.and_then(|(_, index)| index) {
                                graph_expansions[index] = evidence;
                                index
                            } else {
                                let index = graph_expansions.len();
                                graph_expansions.push(evidence);
                                index
                            }
                        });
                        contributions.insert(id.clone(), (score, evidence_index));
                        if let Some(&position) = rank_positions.get(&id) {
                            ranked[position].score = ranked[position].score.max(score);
                        } else {
                            rank_positions.insert(id.clone(), ranked.len());
                            ranked.push(ScoredId::new(id, score));
                        }
                    }
                }
                graph_expanded_ids.extend(contributions.into_keys());
                ranked.sort_by(|a, b| {
                    b.score
                        .partial_cmp(&a.score)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| a.id.as_str().cmp(b.id.as_str()))
                });
                deadline.check()?;
            }
        }

        // Optional reranking (RET-005): re-score candidates by query-text
        // relevance over their stored source text.
        if req.rerank {
            let docs = deadline.read(&self.documents)?;
            let mut items = Vec::with_capacity(ranked.len());
            for hit in ranked {
                deadline.check()?;
                let text = docs.get(&hit.id).cloned().unwrap_or_default();
                items.push(RerankItem::new(hit.id, text, hit.score));
            }
            drop(docs);
            deadline.check()?;
            ranked = LexicalOverlapReranker.rerank(&req.text, items);
            deadline.check()?;
        }

        let (response_results, pack_candidates) =
            self.select_text_results(&req, ranked, pool_cap, &graph_expanded_ids, deadline)?;
        // Narrow once after the score/group cut: the flag reports an
        // underfilled page caused by a capped scan, and every consumer
        // (context pack and response field) shares this one value.
        let candidate_limited = (dense_candidate_limited || graph_truncated)
            && response_results.len() < req.top_k as usize;
        // Optionally assemble a source-grounded, citation-bearing context pack
        // (PACK-*). Matched child chunks are expanded to their parent context
        // (CHUNK-003) via the `parent_id` metadata convention, deduped by parent,
        // then assembled within the token budget.
        let context_pack_v1 = if req.pack {
            Some(self.build_context_pack(
                pack_candidates.as_deref().unwrap_or(&response_results),
                &ctx.workspace_id,
                Some(&graph_expanded_ids),
                req.pack_token_budget.unwrap_or(1024) as usize,
                candidate_limited,
                deadline,
            )?)
        } else {
            None
        };
        let context_pack = context_pack_v1
            .as_ref()
            .map(|pack| pack.text.clone())
            .unwrap_or_default();
        if !graph_expansions.is_empty() {
            let diagnostic_ids: HashSet<&str> = response_results
                .iter()
                .chain(pack_candidates.iter().flatten())
                .map(|result| result.id.as_str())
                .collect();
            graph_expansions
                .retain(|expansion| diagnostic_ids.contains(expansion.result_id.as_str()));
        }
        let diagnostics = req.include_diagnostics.then(|| RetrievalDiagnostics {
            requested_mode: requested_mode
                .map(Self::retrieval_mode_name)
                .unwrap_or("auto")
                .to_string(),
            resolved_mode: Self::retrieval_mode_name(planner_trace.mode).to_string(),
            planner_reasons: {
                let mut reasons = planner_trace.reasons;
                if graph_failed {
                    reasons.push("graph seed expansion failed".to_owned());
                }
                reasons
            },
            dense_candidates: u32::try_from(dense_candidate_count).unwrap_or(u32::MAX),
            lexical_candidates: u32::try_from(lexical_candidate_count).unwrap_or(u32::MAX),
            filtered_candidates: u32::try_from(filtered_ids.len()).unwrap_or(u32::MAX),
            filter_applied: metadata_filter.is_some(),
            rerank_applied: req.rerank,
            diversity_applied: req.diversity,
            graph_depth: if planner_trace.graph_enabled {
                u32::from(graph_depth)
            } else {
                0
            },
            graph_per_seed_fanout: if planner_trace.graph_enabled {
                u32::try_from(graph_per_seed_fanout).unwrap_or(u32::MAX)
            } else {
                0
            },
            graph_max_expanded_nodes: if planner_trace.graph_enabled {
                u32::try_from(graph_max_expanded_nodes).unwrap_or(u32::MAX)
            } else {
                0
            },
            graph_expanded_nodes: u32::try_from(graph_expanded_ids.len()).unwrap_or(u32::MAX),
            graph_truncated,
            graph_hop_decay: if planner_trace.graph_enabled {
                GRAPH_HOP_DECAY
            } else {
                0.0
            },
            graph_expansions,
        });

        deadline.check()?;
        let elapsed = start.elapsed();
        let latency_us = elapsed.as_micros() as u64;

        info!(
            "TextSearch for '{}' returned {} results in {:?}",
            Self::preview_text(&req.text, 50),
            response_results.len(),
            elapsed
        );

        Ok(Response::new(SearchResponse {
            results: response_results,
            partial: false,
            missing_shards: vec![],
            coverage: 1.0,
            latency_us,
            within_slo: latency_us < self.slo_threshold_us,
            degraded_mode: graph_failed,
            context_pack,
            serving_generation: None,
            context_pack_v1,
            diagnostics,
            candidate_limited: Some(candidate_limited),
        }))
    }
    #[instrument(skip(self, request, deadline))]
    fn search_batch_inner(
        &self,
        request: Request<SearchBatchRequest>,
        deadline: SearchDeadline,
    ) -> Result<Response<SearchBatchResponse>, Status> {
        let start = Instant::now();
        let ctx = self.request_auth_context(&request);
        let req = request.into_inner();

        debug!("Search batch request for {} queries", req.queries.len());

        self.validate_request_collection(&req.collection)?;
        Self::validate_search_controls(req.top_k, req.nprobe)?;

        let metadata_filter = self.compile_search_filter(&[], None, &ctx)?.map(Arc::new);
        let params = SearchParams::new(req.top_k as usize).with_optional_nprobe(req.nprobe);
        let params = self.attach_metadata_predicate(params, metadata_filter, deadline);

        let mut results = Vec::with_capacity(req.queries.len());

        for query in req.queries {
            deadline.check()?;
            Self::validate_query_vector(&query.vector)?;
            let search_start = Instant::now();

            let search_window = self
                .index
                .search_window_until(&query.vector, &params, deadline.0)
                .map_err(Self::to_status)?;

            let latency_us = search_start.elapsed().as_micros() as u64;

            let candidate_limited =
                search_window.candidate_limited && search_window.results.len() < req.top_k as usize;
            let ranked = search_window
                .results
                .into_iter()
                .map(|r| ScoredId::new(r.id, r.score));
            let response_results = self.hydrate_results(ranked, None, deadline).collect();
            deadline.check()?;

            results.push(SearchResponse {
                results: response_results,
                partial: false,
                missing_shards: vec![],
                coverage: 1.0,
                latency_us,
                // FIX BUG-HUNT-202: Use configurable SLO threshold instead of hardcoded 50ms
                within_slo: latency_us < self.slo_threshold_us,
                degraded_mode: false,
                context_pack: String::new(),
                serving_generation: None,
                context_pack_v1: None,
                diagnostics: None,
                candidate_limited: Some(candidate_limited),
            });
        }

        let elapsed = start.elapsed();
        info!("Batch search: {} queries in {:?}", results.len(), elapsed);

        Ok(Response::new(SearchBatchResponse { results }))
    }

    fn request_auth_context<T>(&self, request: &Request<T>) -> AuthContext {
        auth::auth_context(request)
    }

    /// Emit one ADR-0009 access record for a completed RPC. Never blocks:
    /// the emitter drops and counts when its queue is full, and the disabled
    /// emitter short-circuits before any record is built.
    #[allow(clippy::too_many_arguments)]
    fn emit_access_record<T>(
        &self,
        operation: &str,
        ctx: &AuthContext,
        collection: &str,
        query_hash: String,
        result: &Result<Response<T>, Status>,
        start: Instant,
        hits: impl FnOnce(&T) -> Option<u32>,
    ) {
        if !self.access_log.is_enabled() {
            return;
        }
        let latency_us = start.elapsed().as_micros() as u64;
        let record = AccessRecord::new(operation, ctx, collection).with_query_hash(query_hash);
        let record = match result {
            Ok(response) => record.finish_ok(hits(response.get_ref()), latency_us),
            Err(status) => record.finish_error(&status.code(), latency_us),
        };
        self.access_log.emit(record);
    }

    fn metadata_in_auth_workspace(&self, metadata: &[u8], ctx: &AuthContext) -> bool {
        !self.acl.enforce_workspace
            || acl::metadata_in_workspace(
                &Self::metadata_value_from_bytes(metadata),
                &ctx.workspace_id,
            )
    }

    fn ensure_existing_vector_access(
        &self,
        vector_id: &VectorId,
        ctx: &AuthContext,
    ) -> Result<Option<StoredVectorEntry>, Status> {
        let payload = self
            .id_mapping
            .get_vector_including_deleted(vector_id)
            .map_err(Self::to_status)?;
        if payload
            .as_ref()
            .is_some_and(|payload| !self.metadata_in_auth_workspace(&payload.metadata, ctx))
        {
            // Do not disclose whether an id exists in another workspace.
            return Err(Status::not_found(format!(
                "Vector not found: {}",
                vector_id
            )));
        }
        Ok(payload)
    }

    fn load_insert_state(
        &self,
        vector_id: &VectorId,
        ctx: &AuthContext,
    ) -> Result<PreviousVector, Status> {
        let payload = self
            .id_mapping
            .get_vector_including_deleted(vector_id)
            .map_err(Self::to_status)?;
        if payload
            .as_ref()
            .is_some_and(|payload| !self.metadata_in_auth_workspace(&payload.metadata, ctx))
        {
            return Err(Status::already_exists(format!(
                "Vector id already exists: {}",
                vector_id
            )));
        }
        self.load_mutation_state(vector_id, payload)
    }

    fn load_mutation_state(
        &self,
        vector_id: &VectorId,
        payload: Option<StoredVectorEntry>,
    ) -> Result<PreviousVector, Status> {
        let mapping = self.id_mapping.get(vector_id).map_err(Self::to_status)?;
        // Reject retired IDs before a native upsert can clear their tombstone.
        if mapping.as_ref().is_some_and(|mapping| mapping.deleted) {
            return Err(Self::to_status(AkiDbError::IdReuseForbidden(
                vector_id.to_string(),
            )));
        }
        Ok(PreviousVector {
            internal_id: mapping.map(|mapping| InternalId(mapping.internal_id)),
            payload,
        })
    }

    fn insert_vector_for_write(
        &self,
        vector_id: &VectorId,
        vector: &[f32],
        previous: &PreviousVector,
    ) -> Result<InternalId, Status> {
        match self.index.insert(vector_id, vector) {
            Ok(internal_id) => Ok(internal_id),
            // Native length validation precedes any index mutation.
            Err(error @ AkiDbError::DimensionMismatch { .. }) => Err(Self::to_status(error)),
            Err(error) if previous.internal_id.is_some() => {
                Err(self.failed_vector_upsert(vector_id, previous, None, error))
            }
            Err(error) => Err(Self::to_status(error)),
        }
    }

    /// Recover the ANN projection while the per-vector mutation lock is held.
    fn failed_vector_upsert(
        &self,
        vector_id: &VectorId,
        previous: &PreviousVector,
        inserted_id: Option<InternalId>,
        error: AkiDbError,
    ) -> Status {
        let recovery = (|| {
            if inserted_id.is_some() {
                // A write error may leave its outcome uncertain. Check the
                // canonical payload and source text before restoring the old
                // projection. A partially visible write requires a rebuild.
                let durable = self.id_mapping.get_vector_including_deleted(vector_id)?;
                let active_id = self.id_mapping.get_internal_id(vector_id)?;
                let text = self.id_mapping.get_source_text(vector_id)?;
                if durable.as_ref() != previous.payload.as_ref()
                    || active_id != previous.internal_id
                    || text.as_deref().filter(|text| !text.is_empty())
                        != self
                            .documents
                            .read()
                            .get(vector_id)
                            .map(|text| text.as_bytes())
                            .filter(|text| !text.is_empty())
                {
                    return Err(AkiDbError::StorageError(
                        "durable vector changed despite the write error".into(),
                    ));
                }

                if let Some(new_id) = inserted_id.filter(|id| Some(*id) != previous.internal_id) {
                    self.index.delete(new_id)?;
                    if let Some(old_id) = previous.internal_id {
                        if self.index.internal_id_of(vector_id) != Some(old_id)
                            || self.index.get_vector(old_id)?.is_none()
                        {
                            return Err(AkiDbError::StorageError(
                                "previous native vector is unavailable".into(),
                            ));
                        }
                    }
                    return Ok(());
                }
            }

            // An in-place upsert replaces the original ANN vector. Restore
            // its canonical f32 values, including when native insertion
            // failed after removing the original entry.
            let payload = previous
                .payload
                .as_ref()
                .filter(|payload| {
                    !payload.deleted
                        && Some(InternalId(payload.internal_id)) == previous.internal_id
                })
                .ok_or_else(|| {
                    AkiDbError::StorageError("previous durable vector is unavailable".into())
                })?;
            let restored = self.index.insert(vector_id, &payload.vector)?;
            if Some(restored) != previous.internal_id {
                return Err(AkiDbError::StorageError(
                    "restored vector is mapped to a different internal ID".into(),
                ));
            }
            Ok(())
        })();

        if let Err(recovery_error) = recovery {
            self.serving_fault
                .store(true, std::sync::atomic::Ordering::Release);
            tracing::error!(
                %vector_id,
                %error,
                %recovery_error,
                "vector upsert recovery failed"
            );
            return Status::unavailable("shard projections require restart recovery");
        }
        Self::to_status(error)
    }

    /// Build metadata filter from request inputs + workspace ACL scope.
    fn compile_search_filter(
        &self,
        filter_bytes: &[u8],
        tag_filter: Option<crate::proto::TagFilter>,
        ctx: &AuthContext,
    ) -> Result<Option<MetadataFilter>, Status> {
        let user =
            MetadataFilter::build(filter_bytes, tag_filter).map_err(Status::invalid_argument)?;
        acl::apply_workspace_scope(user, ctx, &self.acl).map_err(Status::invalid_argument)
    }

    fn attach_metadata_predicate(
        &self,
        mut params: SearchParams,
        metadata_filter: Option<Arc<MetadataFilter>>,
        deadline: SearchDeadline,
    ) -> SearchParams {
        if let Some(metadata_filter) = metadata_filter {
            let id_mapping = self.id_mapping.clone();
            params = params.with_filter(Arc::new(move |id: &VectorId| {
                if deadline.expired() {
                    return false;
                }
                id_mapping
                    .with_active_metadata(id, |metadata| {
                        metadata.is_some_and(|raw| metadata_filter.matches_bytes(raw))
                    })
                    .unwrap_or(false)
            }));
            params = params
                .with_filter_rejection_cache(true)
                .with_filter_candidate_limit(self.filter_settings.max_postfilter_candidates);
        }
        params
    }

    /// Effective candidate `top_k` under the configured filter strategy.
    fn filtered_search_k(&self, top_k: usize, has_filter: bool) -> usize {
        if !has_filter {
            return top_k;
        }
        let factor = self.filter_settings.postfilter_overfetch_factor.max(1) as usize;
        match self.filter_settings.mode {
            FilterMode::Pre => top_k,
            FilterMode::Post | FilterMode::Adaptive => {
                // Adaptive currently uses post-filter over-fetch; true prefilter
                // bitmap integration is tracked as a follow-up inside GAP-003.
                top_k.saturating_mul(factor).clamp(top_k, top_k.max(500))
            }
        }
    }

    fn collection_info(&self, meta: &CollectionMeta) -> CollectionInfo {
        let vector_count = if meta.name == self.collection {
            self.index.stats().active_vectors
        } else {
            0
        };
        CollectionInfo {
            name: meta.name.clone(),
            dimensions: meta.dimensions,
            metric: meta.metric.clone(),
            embedding_model_id: meta.embedding_model_id.clone(),
            vector_precision: meta.vector_precision.clone(),
            chunk_strategy: meta.chunk_strategy.clone(),
            vector_count,
        }
    }

    fn select_text_results(
        &self,
        req: &TextSearchRequest,
        ranked: Vec<ScoredId>,
        pool_cap: usize,
        graph_expanded_ids: &HashSet<VectorId>,
        deadline: SearchDeadline,
    ) -> Result<(Vec<SearchResult>, Option<Vec<SearchResult>>), Status> {
        let top_k = req.top_k as usize;
        // Keep every candidate as input to MMR. Its output is consumed one
        // pick at a time so even a filtered or grouped page can stop early.
        let mut items = Vec::new();
        if req.diversity {
            items.reserve(ranked.len());
            for hit in &ranked {
                deadline.check()?;
                if let Ok(Some(entry)) = self.id_mapping.get_vector(&hit.id) {
                    items.push(MmrItem::new(hit.id.clone(), hit.score, entry.vector));
                }
            }
        }
        let mut selection =
            (!items.is_empty()).then(|| mmr_ranked(&items, req.mmr_lambda.unwrap_or(0.5)));
        // MMR emits each ID at most once. Once every graph hit has been
        // examined, no further similarity rounds can add evidence to a pack.
        // Custom non-MMR rankings need not have unique IDs.
        let track_evidence = req.pack && selection.is_some();
        let mut evidence_left = graph_expanded_ids.len();
        let mut original = ranked.into_iter();
        let mut picks = std::iter::from_fn(|| {
            if deadline.expired() {
                return None;
            }
            match &mut selection {
                Some(diverse) => diverse.next(),
                None => original.next(),
            }
        })
        .take(pool_cap);
        let page = picks.by_ref().inspect(|hit| {
            if track_evidence && evidence_left > 0 && graph_expanded_ids.contains(&hit.id) {
                evidence_left -= 1;
            }
        });
        let results = Self::group_results(
            self.hydrate_results(page, req.score_threshold, deadline),
            top_k,
            &req.group_by,
            req.group_size,
        );
        let pack_candidates = if req.pack && evidence_left > 0 {
            // Earlier rejected results either failed the threshold or belonged
            // to a group already full in the response. The remaining evidence
            // follows the page in rank order, subject to those same group caps.
            let limit = if track_evidence {
                evidence_left
            } else {
                pool_cap
            };
            let evidence = picks
                .filter(|hit| graph_expanded_ids.contains(&hit.id))
                .take(limit);
            let tail = self.hydrate_results(evidence, req.score_threshold, deadline);
            Some(Self::group_results(
                results.iter().cloned().chain(tail),
                pool_cap,
                &req.group_by,
                req.group_size,
            ))
        } else {
            None
        };
        deadline.check()?;
        Ok((results, pack_candidates))
    }

    /// Keep the full ranking for backfill, but read metadata only for eligible
    /// hits and only until the consumer has filled its page.
    fn hydrate_results<'a>(
        &'a self,
        ranked: impl Iterator<Item = ScoredId> + 'a,
        score_threshold: Option<f32>,
        deadline: SearchDeadline,
    ) -> impl Iterator<Item = SearchResult> + 'a {
        let min_score = score_threshold.filter(|score| score.is_finite());
        ranked
            .take_while(move |_| !deadline.expired())
            .filter(move |r| min_score.is_none_or(|min| r.score.is_finite() && r.score >= min))
            .map(move |r| SearchResult {
                metadata: self.load_metadata_string(&r.id),
                id: r.id.0,
                score: r.score,
            })
    }

    fn group_results(
        results: impl Iterator<Item = SearchResult>,
        top_k: usize,
        group_by: &str,
        group_size: Option<u32>,
    ) -> Vec<SearchResult> {
        let key = group_by.trim();
        if key.is_empty() {
            return results.take(top_k).collect();
        }

        let per_group = group_size.unwrap_or(1).max(1) as usize;
        let mut counts: HashMap<String, usize> = HashMap::new();
        let mut out = Vec::new();
        for r in results {
            let group_val = Self::metadata_group_key(&r.metadata, key);
            let n = counts.entry(group_val).or_insert(0);
            if *n < per_group {
                *n += 1;
                out.push(r);
            }
            if out.len() >= top_k {
                break;
            }
        }
        out
    }

    fn metadata_group_key(metadata: &str, key: &str) -> String {
        if metadata.is_empty() {
            return String::new();
        }
        match akidb_common::json::object_field(metadata.as_bytes(), key) {
            Ok(Some(serde_json::Value::String(s))) => s,
            Ok(Some(other)) => other.to_string(),
            _ => String::new(),
        }
    }

    fn validate_unique_batch_ids(vectors: &[Vector]) -> Result<(), Status> {
        let mut seen = HashSet::with_capacity(vectors.len());
        for vector in vectors {
            if !seen.insert(vector.id.as_str()) {
                return Err(Status::invalid_argument(format!(
                    "insert_batch contains duplicate vector id '{}'",
                    vector.id
                )));
            }
        }
        Ok(())
    }

    /// Current index statistics (active/total/tombstoned vectors, dimensions).
    pub fn index_stats(&self) -> akidb_faiss::IndexStats {
        self.index.stats()
    }

    /// Handle to the vector index, for maintenance tasks that outlive a
    /// single request (tombstone compaction).
    pub fn index_handle(&self) -> Arc<I> {
        Arc::clone(&self.index)
    }
    /// Physically remove tombstoned vectors, returning how many were removed.
    ///
    /// Maintenance path for tombstone-driven compaction; serializes against
    /// inserts and deletes.
    pub fn compact_tombstones(&self) -> std::result::Result<u64, AkiDbError> {
        self.index.compact_tombstones()
    }

    /// Current graph statistics, when graph expansion is configured.
    pub fn graph_stats(&self) -> Option<GraphStats> {
        self.graph_index
            .as_ref()
            .and_then(|graph| match graph.stats() {
                Ok(stats) => Some(stats),
                Err(e) => {
                    warn!(error = %e, "failed to load graph stats");
                    None
                }
            })
    }

    /// Convert AkiDbError to tonic Status
    fn to_status(err: AkiDbError) -> Status {
        match err {
            AkiDbError::VectorNotFound(_) => Status::not_found(err.to_string()),
            AkiDbError::VectorAlreadyExists(_) => Status::already_exists(err.to_string()),
            AkiDbError::DimensionMismatch { .. } => Status::invalid_argument(err.to_string()),
            AkiDbError::InvalidParameter(_) => Status::invalid_argument(err.to_string()),
            AkiDbError::IdReuseForbidden(_) => Status::failed_precondition(err.to_string()),
            AkiDbError::GpuOutOfMemory => Status::resource_exhausted(err.to_string()),
            AkiDbError::RebuildInProgress => Status::unavailable(err.to_string()),
            AkiDbError::Timeout(_) => Status::deadline_exceeded(err.to_string()),
            _ => Status::internal(err.to_string()),
        }
    }

    /// Load a vector's stored metadata as a JSON string, or empty when absent.
    /// Used to populate metadata on fused hybrid results, which come back from
    /// the retrieval layer as id + score only.
    fn load_metadata_string(&self, id: &VectorId) -> String {
        match self.id_mapping.get_active_metadata(id) {
            Ok(Some(metadata)) => String::from_utf8(metadata).unwrap_or_default(),
            _ => String::new(),
        }
    }

    fn load_metadata_value(&self, id: &VectorId) -> Option<serde_json::Value> {
        self.id_mapping
            .with_active_metadata(id, |metadata| metadata.and_then(Self::decode_metadata))
            .ok()
            .flatten()
    }

    fn decode_metadata(metadata: &[u8]) -> Option<serde_json::Value> {
        if metadata.is_empty() {
            Some(serde_json::Value::Null)
        } else {
            serde_json::from_slice(metadata).ok()
        }
    }

    fn metadata_matches_filter(&self, id: &VectorId, filter: &MetadataFilter) -> bool {
        self.id_mapping
            .with_active_metadata(id, |metadata| {
                metadata.is_some_and(|raw| filter.matches_bytes(raw))
            })
            .unwrap_or(false)
    }

    fn citation_for_vector(id: &VectorId, metadata: &serde_json::Value) -> Citation {
        let source_uri = ["source_uri", "document_key", "file"]
            .iter()
            .find_map(|key| metadata.get(key).and_then(serde_json::Value::as_str))
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| id.as_str());
        let mut citation = Citation::new(source_uri);

        if let Some(version) = [
            "source_version",
            "document_version",
            "doc_version",
            "content_hash",
        ]
        .iter()
        .find_map(|key| metadata.get(key).and_then(serde_json::Value::as_str))
        .filter(|value| !value.is_empty())
        {
            citation = citation.with_version(version);
        }

        let offset = |key: &str| {
            metadata.get(key).and_then(|value| match value {
                serde_json::Value::Number(number) => number
                    .as_u64()
                    .and_then(|value| usize::try_from(value).ok()),
                serde_json::Value::String(value) => value.parse::<usize>().ok(),
                _ => None,
            })
        };
        if let (Some(start), Some(end)) = (offset("start_offset"), offset("end_offset")) {
            citation = citation.with_span(start, end);
        }
        citation
    }

    fn retrieval_citation_for_vector(
        id: &VectorId,
        metadata: &serde_json::Value,
    ) -> RetrievalCitationV1 {
        let string_value = |keys: &[&str]| {
            keys.iter()
                .find_map(|key| metadata.get(key).and_then(serde_json::Value::as_str))
                .unwrap_or_default()
                .to_string()
        };
        let offset = |keys: &[&str]| {
            keys.iter().find_map(|key| {
                metadata.get(key).and_then(|value| match value {
                    serde_json::Value::Number(number) => number.as_u64(),
                    serde_json::Value::String(value) => value.parse::<u64>().ok(),
                    _ => None,
                })
            })
        };
        let document_version = string_value(&["document_version", "doc_version", "source_version"]);
        let content_hash = string_value(&["content_hash", "chunk_hash"]);
        let mut source_version = string_value(&["source_version"]);
        if source_version.is_empty() {
            source_version = document_version.clone();
        }
        if source_version.is_empty() {
            source_version = content_hash.clone();
        }
        let source_uri = string_value(&["source_uri", "document_key", "file"]);
        let citation_status = if source_uri.is_empty() {
            "missing_source"
        } else {
            "complete"
        };
        RetrievalCitationV1 {
            chunk_id: id.to_string(),
            document_id: string_value(&["document_id", "doc_id"]),
            document_version,
            source_uri,
            source_version,
            content_hash,
            start_offset: offset(&["start_offset", "offset"]),
            end_offset: offset(&["end_offset"]),
            generation_id: string_value(&["generation_id"]),
            citation_status: citation_status.to_string(),
        }
    }

    fn metadata_value_from_bytes(metadata: &[u8]) -> serde_json::Value {
        if metadata.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(metadata).unwrap_or(serde_json::Value::Null)
        }
    }

    fn validate_metadata_json(metadata: &[u8]) -> Result<(), String> {
        if metadata.is_empty() {
            return Ok(());
        }

        serde_json::from_slice::<serde_json::Value>(metadata)
            .map(|_| ())
            .map_err(|e| format!("Metadata must be valid JSON: {e}"))
    }

    fn validate_mutable_id(id: &str) -> Result<(), &'static str> {
        if id.starts_with(akidb_contracts::document::DOCUMENT_CHUNK_PREFIX) {
            return Err("managed document chunks require ReplaceDocument");
        }
        Ok(())
    }

    fn validate_vector_id(id: &str) -> Result<(), &'static str> {
        if id.is_empty() {
            return Err("Vector ID cannot be empty");
        }
        if id.len() > 1024 {
            return Err("Vector ID exceeds maximum length of 1024");
        }
        Ok(())
    }

    fn validate_vector_payload(id: &str, vector: &[f32]) -> Result<(), &'static str> {
        Self::validate_vector_id(id)?;
        Self::validate_mutable_id(id)?;
        if vector.iter().any(|v| v.is_nan() || v.is_infinite()) {
            return Err("Vector contains NaN or Infinity values");
        }
        if vector.is_empty() {
            return Err("Vector cannot be empty");
        }
        Ok(())
    }

    fn current_timestamp_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }

    fn index_sql_metadata_with_backend(
        &self,
        sql_index: &dyn MetadataSqlIndex,
        vector_id: &VectorId,
        internal_id: i64,
        metadata: &[u8],
        created_at_ms: u64,
        updated_at_ms: u64,
    ) -> Result<(), akidb_sql::SqlMetadataError> {
        sql_index.upsert_record(&self.sql_metadata_record(
            vector_id,
            internal_id,
            metadata,
            created_at_ms,
            updated_at_ms,
        ))
    }

    fn sql_metadata_record(
        &self,
        vector_id: &VectorId,
        internal_id: i64,
        metadata: &[u8],
        created_at_ms: u64,
        updated_at_ms: u64,
    ) -> SqlMetadataRecord {
        SqlMetadataRecord::new(
            self.collection.clone(),
            vector_id.as_str().to_string(),
            internal_id,
            Self::metadata_value_from_bytes(metadata),
            created_at_ms,
            updated_at_ms,
        )
    }

    fn flush_sql_metadata_batch(&self, records: &[SqlMetadataRecord]) -> usize {
        let Some(sql_index) = self.metadata_sql_index.as_deref() else {
            return 0;
        };
        if records.len() > 1 {
            match sql_index.upsert_records(records) {
                Ok(()) => return records.len(),
                Err(error) => {
                    warn!(rows = records.len(), %error, "failed to index SQL metadata batch");
                }
            }
        }

        // Canonical rows are already durable. Retry records individually
        // after a rolled-back batch and count only successful projections.
        let mut count = 0;
        for record in records {
            match sql_index.upsert_record(record) {
                Ok(()) => count += 1,
                Err(error) => {
                    warn!(vector_id = %record.vector_id, %error, "failed to index SQL metadata");
                }
            }
        }
        count
    }

    fn index_sql_metadata(&self, vector_id: &VectorId, internal_id: i64, metadata: &[u8]) {
        let Some(sql_index) = &self.metadata_sql_index else {
            return;
        };
        let now = Self::current_timestamp_ms();
        if let Err(e) = self.index_sql_metadata_with_backend(
            sql_index.as_ref(),
            vector_id,
            internal_id,
            metadata,
            now,
            now,
        ) {
            warn!(vector_id = %vector_id, error = %e, "failed to index SQL metadata");
        }
    }

    fn delete_sql_metadata(&self, vector_id: &VectorId) {
        let Some(sql_index) = &self.metadata_sql_index else {
            return;
        };
        if let Err(e) = sql_index.delete_record(&self.collection, vector_id.as_str()) {
            warn!(vector_id = %vector_id, error = %e, "failed to delete SQL metadata");
        }
    }

    fn sql_query_from_legacy_filter(
        collection: &str,
        filter: &[u8],
        limit: usize,
    ) -> Result<MetadataQuery, Status> {
        let mut query = MetadataQuery::new(collection).with_limit(limit);
        if filter.is_empty() {
            return Ok(query);
        }

        let value: serde_json::Value = serde_json::from_slice(filter)
            .map_err(|e| Status::invalid_argument(format!("invalid SQL metadata filter: {e}")))?;
        let object = value
            .as_object()
            .ok_or_else(|| Status::invalid_argument("SQL metadata filter must be a JSON object"))?;

        for (key, value) in object {
            query = Self::add_sql_legacy_predicate(query, key, value, !key.contains('.'))?;
        }
        Ok(query)
    }

    fn add_sql_legacy_predicate(
        query: MetadataQuery,
        field: &str,
        value: &serde_json::Value,
        can_pushdown_as_path: bool,
    ) -> Result<MetadataQuery, Status> {
        if !can_pushdown_as_path {
            return Ok(query);
        }
        match value {
            serde_json::Value::Object(map) => {
                if map.is_empty() {
                    return Ok(query.with_exists(field.to_string()));
                }
                let mut query = query;
                for (key, value) in map {
                    let nested_field = format!("{field}.{key}");
                    query = Self::add_sql_legacy_predicate(
                        query,
                        &nested_field,
                        value,
                        !key.contains('.'),
                    )?;
                }
                Ok(query)
            }
            serde_json::Value::Array(_) => Ok(query.with_exists(field.to_string())),
            _ => Ok(query.with_eq(field.to_string(), value.clone())),
        }
    }

    fn legacy_filter_needs_post_filter(filter: &[u8]) -> Result<bool, Status> {
        if filter.is_empty() {
            return Ok(false);
        }

        let value: serde_json::Value = serde_json::from_slice(filter)
            .map_err(|e| Status::invalid_argument(format!("invalid SQL metadata filter: {e}")))?;
        let object = value
            .as_object()
            .ok_or_else(|| Status::invalid_argument("SQL metadata filter must be a JSON object"))?;
        Ok(object
            .iter()
            .any(|(key, value)| key.contains('.') || Self::value_needs_post_filter(value)))
    }

    fn value_needs_post_filter(value: &serde_json::Value) -> bool {
        match value {
            serde_json::Value::Object(map) => {
                map.is_empty()
                    || map.iter().any(|(key, value)| {
                        key.contains('.') || Self::value_needs_post_filter(value)
                    })
            }
            serde_json::Value::Array(_) => true,
            _ => false,
        }
    }

    fn build_context_pack(
        &self,
        response_results: &[SearchResult],
        workspace_id: &str,
        graph_expanded_ids: Option<&HashSet<VectorId>>,
        budget: usize,
        candidate_limited: bool,
        deadline: SearchDeadline,
    ) -> Result<ContextPackV1, Status> {
        deadline.check()?;
        let direct_metadata: HashMap<&str, &str> = response_results
            .iter()
            .map(|result| (result.id.as_str(), result.metadata.as_str()))
            .collect();
        let docs = deadline.read(&self.documents)?;
        let matched: Vec<MatchedChunk> = response_results
            .iter()
            .map(|r| {
                deadline.check()?;
                let parent_id = Self::parent_id_from_metadata(&r.metadata);
                let id = VectorId::new(&r.id);
                let text = docs.get(&id).cloned().unwrap_or_default();
                Ok(MatchedChunk::new(id, parent_id, text, r.score))
            })
            .collect::<Result<_, Status>>()?;

        // Parents must pass their own workspace check. Siblings can share the
        // same canonical read, including a missing or ineligible parent.
        let mut parents = HashMap::new();
        let mut passages = expand_to_parents(&matched, |pid| {
            if deadline.expired() {
                return None;
            }
            let id = VectorId::new(pid);
            let text = docs.get(&id)?;
            let metadata = parents
                .entry(id)
                .or_insert_with_key(|id| self.load_metadata_value(id));
            let metadata = metadata.as_ref()?;
            if self.acl.enforce_workspace && !acl::metadata_in_workspace(metadata, workspace_id) {
                return None;
            }
            Some(text.clone())
        });
        drop(docs);
        drop(matched);
        deadline.check()?;
        passages.retain(|p| !p.text.is_empty());

        // The rendered citation and its wire counterpart use the same metadata
        // that qualified this hit. Avoid rereading each vector for both forms.
        let mut citations = Vec::with_capacity(passages.len());
        for passage in &mut passages {
            deadline.check()?;
            let metadata = parents.remove(&passage.id).flatten().unwrap_or_else(|| {
                let raw = direct_metadata
                    .get(passage.id.as_str())
                    .copied()
                    .unwrap_or_default();
                Self::metadata_value_from_bytes(raw.as_bytes())
            });
            passage.citation = Self::citation_for_vector(&passage.id, &metadata);
            citations.push(Self::retrieval_citation_for_vector(&passage.id, &metadata));
        }
        let packed = pack(&passages, &PackerConfig::new(budget));
        // Packing is rank-preserving but may skip an oversized passage.
        let mut remaining = passages.into_iter().zip(citations);
        let items = packed
            .included
            .iter()
            .filter_map(|id| {
                let (passage, citation) = remaining.find(|(passage, _)| passage.id == *id)?;
                Some(ContextPackItemV1 {
                    chunk_id: passage.id.0,
                    text: passage.text,
                    score: passage.score,
                    reason: if graph_expanded_ids.is_some_and(|ids| ids.contains(id)) {
                        "graph_expansion".to_string()
                    } else if direct_metadata.contains_key(id.as_str()) {
                        "direct_match".to_string()
                    } else {
                        "parent_expansion".to_string()
                    },
                    citation: Some(citation),
                })
            })
            .collect();
        deadline.check()?;
        Ok(ContextPackV1 {
            schema_version: "akidb.context-pack.v1".to_string(),
            items,
            token_budget: u32::try_from(budget).unwrap_or(u32::MAX),
            used_tokens: u32::try_from(packed.used_tokens).unwrap_or(u32::MAX),
            truncated: !packed.dropped.is_empty(),
            text: packed.text,
            token_counter: TOKEN_COUNTER_CONSERVATIVE_V1.to_string(),
            candidate_limited,
        })
    }

    fn sql_metadata_text_search(
        &self,
        req: &TextSearchRequest,
        started_at: Instant,
        scoped_filter: Option<&MetadataFilter>,
        ctx: &AuthContext,
        deadline: SearchDeadline,
    ) -> Result<Response<SearchResponse>, Status> {
        let Some(sql_index) = &self.metadata_sql_index else {
            return Err(Status::unavailable(
                "Structured SQL retrieval requires the optional SQL metadata adapter",
            ));
        };

        let has_tag_filter = req
            .tag_filter
            .as_ref()
            .and_then(|tag| tag.filter_type.as_ref())
            .is_some();
        // Preserve the default workspace's bounded overfetch for canonical
        // rechecks if rows in the best-effort SQL mirror have gone stale.
        let needs_post_filter = has_tag_filter
            || Self::legacy_filter_needs_post_filter(&req.filter)?
            || (self.acl.enforce_workspace && ctx.workspace_id == "default");
        let sql_limit = if needs_post_filter {
            (req.top_k as usize)
                .saturating_mul(self.filter_settings.postfilter_overfetch_factor.max(1) as usize)
                .clamp(1_000, MAX_SQL_POSTFILTER_CANDIDATES)
        } else {
            req.top_k as usize
        };
        let mut query =
            Self::sql_query_from_legacy_filter(&self.collection, &req.filter, sql_limit)?;
        if self.acl.enforce_workspace {
            query = query.with_workspace_scope(&ctx.workspace_id);
        }
        if let Some(tag_filter) = &req.tag_filter {
            for (key, value) in crate::filter::required_sql_text_tags(tag_filter) {
                query = query.with_text_tag(key, value);
            }
        }
        deadline.check()?;
        let ids = sql_index.query_ids(&query).map_err(|e| match e {
            // A filter that the adapter cannot push down is a caller-input
            // problem, so it must not be reported as a server fault: the same
            // filter is accepted (and post-filtered) in dense mode.
            akidb_sql::SqlMetadataError::InvalidQuery(reason) => Status::invalid_argument(format!(
                "metadata filter is not supported by structured retrieval: {reason}"
            )),
            other => Status::internal(format!("SQL metadata retrieval failed: {other}")),
        })?;
        let sql_limit_reached = ids.len() == sql_limit;

        let mut results = Vec::with_capacity(ids.len().min(req.top_k as usize));
        for id in ids {
            deadline.check()?;
            let Some(metadata) = self
                .id_mapping
                .with_active_metadata(&VectorId::new(&id), |metadata| {
                    let raw = metadata?;
                    if scoped_filter.is_some_and(|filter| !filter.matches_bytes(raw)) {
                        return None;
                    }
                    // Copy only accepted rows, from the same canonical read.
                    Some(std::str::from_utf8(raw).unwrap_or_default().to_owned())
                })
                .map_err(Self::to_status)?
            else {
                continue;
            };
            results.push(SearchResult {
                id,
                score: 1.0,
                metadata,
            });
            if results.len() == req.top_k as usize {
                break;
            }
        }
        let candidate_limited = sql_limit_reached && results.len() < req.top_k as usize;
        let partial = candidate_limited || (needs_post_filter && sql_limit_reached);
        let context_pack_v1 = if req.pack {
            Some(self.build_context_pack(
                &results,
                &ctx.workspace_id,
                None,
                req.pack_token_budget.unwrap_or(1024) as usize,
                candidate_limited,
                deadline,
            )?)
        } else {
            None
        };
        let context_pack = context_pack_v1
            .as_ref()
            .map(|pack| pack.text.clone())
            .unwrap_or_default();
        deadline.check()?;
        let latency_us = started_at.elapsed().as_micros() as u64;

        Ok(Response::new(SearchResponse {
            results,
            partial,
            missing_shards: vec![],
            coverage: if partial { 0.0 } else { 1.0 },
            latency_us,
            within_slo: latency_us < self.slo_threshold_us,
            degraded_mode: false,
            context_pack,
            serving_generation: None,
            context_pack_v1,
            diagnostics: req.include_diagnostics.then(|| RetrievalDiagnostics {
                requested_mode: Self::retrieval_mode_name(RetrievalMode::StructuredSql).to_string(),
                resolved_mode: Self::retrieval_mode_name(RetrievalMode::StructuredSql).to_string(),
                planner_reasons: vec!["structured SQL retrieval requested".to_string()],
                dense_candidates: 0,
                lexical_candidates: 0,
                filtered_candidates: 0,
                filter_applied: scoped_filter.is_some(),
                rerank_applied: false,
                diversity_applied: false,
                graph_depth: 0,
                graph_per_seed_fanout: 0,
                graph_max_expanded_nodes: 0,
                graph_expanded_nodes: 0,
                graph_truncated: false,
                graph_hop_decay: 0.0,
                graph_expansions: Vec::new(),
            }),
            candidate_limited: Some(candidate_limited),
        }))
    }

    fn requested_text_retrieval_mode(
        req: &TextSearchRequest,
    ) -> Result<Option<RetrievalMode>, Status> {
        let mode = req.retrieval_mode.trim().to_ascii_lowercase();
        if mode.is_empty() {
            return Ok((!req.hybrid).then_some(RetrievalMode::Vector));
        }

        match mode.as_str() {
            "auto" => Ok(None),
            "vector" | "dense" => Ok(Some(RetrievalMode::Vector)),
            "bm25" | "lexical" | "full_text" | "full-text" => Ok(Some(RetrievalMode::Bm25)),
            "hybrid" => Ok(Some(RetrievalMode::Hybrid)),
            "graph" => Ok(Some(RetrievalMode::Graph)),
            "graph_hybrid" | "graph-hybrid" => Ok(Some(RetrievalMode::GraphHybrid)),
            "sql" | "structured_sql" | "structured-sql" => {
                Ok(Some(RetrievalMode::StructuredSql))
            }
            _ => Err(Status::invalid_argument(format!(
                "invalid retrieval_mode '{}'; expected auto, vector, bm25, hybrid, graph, graph_hybrid, sql, structured_sql, or structured-sql",
                req.retrieval_mode
            ))),
        }
    }

    fn parent_id_from_metadata(metadata: &str) -> Option<String> {
        match akidb_common::json::object_field(metadata.as_bytes(), "parent_id") {
            Ok(Some(serde_json::Value::String(id))) if !id.is_empty() => Some(id),
            _ => None,
        }
    }

    fn parent_id_from_metadata_value(metadata: Option<&serde_json::Value>) -> Option<&str> {
        metadata?
            .get("parent_id")
            .and_then(|value| value.as_str())
            .filter(|parent_id| !parent_id.is_empty())
    }

    fn scoped_graph_node_id(workspace_id: &str, local_id: String) -> GraphNodeId {
        if workspace_id == "default" {
            GraphNodeId::new(local_id)
        } else {
            GraphNodeId::scoped(workspace_id, &local_id)
        }
    }

    fn chunk_node_id(workspace_id: &str, vector_id: &VectorId) -> GraphNodeId {
        Self::graph_node_id(workspace_id, NodeKind::Chunk, vector_id.as_str())
    }

    fn graph_edge_evidence(edge: &GraphEdge) -> GraphEdgeEvidence {
        let string_property = |name: &str| {
            edge.properties
                .get(name)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        let evidence_chunk_ids = edge
            .properties
            .get("evidence_chunk_ids")
            .and_then(serde_json::Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let confidence = edge
            .properties
            .get("confidence")
            .and_then(serde_json::Value::as_f64)
            .filter(|value| value.is_finite())
            .map(|value| value as f32)
            .unwrap_or_default();
        GraphEdgeEvidence {
            edge_id: edge.id.to_string(),
            predicate: string_property("predicate"),
            source_uri: string_property("source_uri"),
            source_version: string_property("source_version"),
            evidence_chunk_ids,
            confidence,
        }
    }

    fn retrieval_mode_name(mode: RetrievalMode) -> &'static str {
        match mode {
            RetrievalMode::Auto => "auto",
            RetrievalMode::Vector => "vector",
            RetrievalMode::Bm25 => "bm25",
            RetrievalMode::Hybrid => "hybrid",
            RetrievalMode::Graph => "graph",
            RetrievalMode::GraphHybrid => "graph_hybrid",
            RetrievalMode::StructuredSql => "structured_sql",
        }
    }

    fn graph_seed_nodes_from_query(query: &str, workspace_id: &str) -> Vec<GraphNodeId> {
        let mut seeds = Vec::new();
        let mut seen = HashSet::new();
        for raw in query.split_whitespace() {
            let token = Self::clean_graph_query_token(raw);
            if token.is_empty() {
                continue;
            }
            if Self::looks_like_file_reference(&token) {
                let file = Self::normalize_file_reference(&token);
                Self::push_graph_seed(&mut seeds, &mut seen, workspace_id, NodeKind::File, &file);
            }
            if Self::looks_like_symbol_reference(&token) {
                let symbol = token.trim_end_matches("()");
                Self::push_graph_seed(
                    &mut seeds,
                    &mut seen,
                    workspace_id,
                    NodeKind::Function,
                    symbol,
                );
            }
        }
        seeds
    }

    fn push_graph_seed(
        seeds: &mut Vec<GraphNodeId>,
        seen: &mut HashSet<String>,
        workspace_id: &str,
        kind: NodeKind,
        raw_id: &str,
    ) {
        let node_id = Self::graph_node_id(workspace_id, kind, raw_id);
        if seen.insert(node_id.as_str().to_string()) {
            seeds.push(node_id);
        }
    }

    fn clean_graph_query_token(token: &str) -> String {
        token
            .trim_matches(|c: char| {
                matches!(
                    c,
                    '"' | '\''
                        | '`'
                        | ','
                        | ';'
                        | '?'
                        | '!'
                        | '('
                        | ')'
                        | '['
                        | ']'
                        | '{'
                        | '}'
                        | '<'
                        | '>'
                )
            })
            .trim_end_matches([':', '.'])
            .to_string()
    }

    fn looks_like_file_reference(token: &str) -> bool {
        token.contains('/')
            || FILE_REFERENCE_SUFFIXES
                .iter()
                .any(|suffix| Self::file_suffix_end(token, suffix).is_some())
    }

    fn normalize_file_reference(token: &str) -> String {
        for suffix in FILE_REFERENCE_SUFFIXES {
            if let Some(end) = Self::file_suffix_end(token, suffix) {
                return token[..end].to_string();
            }
        }
        token.to_string()
    }

    fn file_suffix_end(token: &str, suffix: &str) -> Option<usize> {
        let start = token.rfind(suffix)?;
        let end = start + suffix.len();
        if end == token.len() {
            return Some(end);
        }
        let rest = token.get(end..)?;
        if rest.starts_with(':')
            && rest[1..]
                .split(':')
                .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
        {
            return Some(end);
        }
        if Self::is_github_line_fragment(rest) {
            Some(end)
        } else {
            None
        }
    }

    fn is_github_line_fragment(rest: &str) -> bool {
        let Some(line) = rest.strip_prefix("#L") else {
            return false;
        };
        if let Some((start, end)) = line.split_once("-L") {
            is_ascii_digits(start) && is_ascii_digits(end)
        } else {
            is_ascii_digits(line)
        }
    }

    fn looks_like_symbol_reference(token: &str) -> bool {
        token.contains("::") || token.ends_with("()")
    }

    fn metadata_string_values(metadata: Option<&serde_json::Value>, key: &str) -> Vec<String> {
        let Some(value) = metadata.and_then(|m| m.get(key)) else {
            return Vec::new();
        };
        match value {
            serde_json::Value::String(s) if !s.is_empty() => vec![s.clone()],
            serde_json::Value::Array(values) => values
                .iter()
                .filter_map(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect(),
            _ => Vec::new(),
        }
    }

    fn workspace_id_from_metadata_value(metadata: Option<&serde_json::Value>) -> &str {
        metadata
            .and_then(|metadata| metadata.get(acl::WORKSPACE_KEY))
            .and_then(serde_json::Value::as_str)
            .filter(|workspace_id| !workspace_id.is_empty())
            .unwrap_or("default")
    }

    fn workspace_id_from_metadata(metadata: &str) -> String {
        let metadata = serde_json::from_str::<serde_json::Value>(metadata).ok();
        Self::workspace_id_from_metadata_value(metadata.as_ref()).to_string()
    }

    fn graph_node_id(workspace_id: &str, kind: NodeKind, id: &str) -> GraphNodeId {
        Self::scoped_graph_node_id(workspace_id, format!("{}:{}", kind.as_key(), id))
    }

    fn graph_edge_id(kind: EdgeKind, from: &GraphNodeId, to: &GraphNodeId) -> String {
        format!("auto:{}:{}:{}", kind.as_key(), from.as_str(), to.as_str())
    }

    fn scoped_legacy_edge_id(workspace_id: &str, edge_id: String) -> String {
        if workspace_id == "default" {
            edge_id
        } else {
            format!(
                "workspace:{}:{}:{}",
                workspace_id.len(),
                workspace_id,
                edge_id
            )
        }
    }

    fn graph_node(
        workspace_id: &str,
        node_id: GraphNodeId,
        kind: NodeKind,
        raw_id: &str,
    ) -> GraphNode {
        GraphNode::new(node_id, kind)
            .with_property("id", serde_json::json!(raw_id))
            .with_property(acl::WORKSPACE_KEY, serde_json::json!(workspace_id))
    }

    fn graph_edge(
        workspace_id: &str,
        from: &GraphNodeId,
        to: &GraphNodeId,
        kind: EdgeKind,
        evidence_chunk_id: &VectorId,
        metadata: Option<&serde_json::Value>,
    ) -> GraphEdge {
        let mut edge = GraphEdge::new(
            Self::graph_edge_id(kind, from, to),
            from.clone(),
            to.clone(),
            kind,
        )
        .with_property(acl::WORKSPACE_KEY, serde_json::json!(workspace_id))
        .with_property(
            "evidence_chunk_id",
            serde_json::json!(evidence_chunk_id.as_str()),
        );
        for key in [
            "source_uri",
            "source_version",
            "extraction_method",
            "pipeline_version",
        ] {
            if let Some(value) = metadata.and_then(|metadata| metadata.get(key)) {
                edge = edge.with_property(key, value.clone());
            }
        }
        edge
    }

    fn stored_graph_projection_edge_ids(
        graph: &dyn GraphIndex,
        chunk_node_id: &GraphNodeId,
        vector_id: &VectorId,
    ) -> Result<Option<Vec<GraphEdgeId>>, akidb_graph::GraphError> {
        let Some(node) = graph.get_node(chunk_node_id)? else {
            return Ok(None);
        };
        let Some(edge_ids) = node
            .properties
            .get(GRAPH_PROJECTION_EDGE_IDS)
            .and_then(serde_json::Value::as_array)
        else {
            return Ok(None);
        };

        let mut owned_edge_ids = Vec::with_capacity(edge_ids.len());
        for edge_id in edge_ids.iter().filter_map(serde_json::Value::as_str) {
            let edge_id = GraphEdgeId::new(edge_id);
            let Some(edge) = graph.get_edge(&edge_id)? else {
                continue;
            };
            let is_owned_by_projection = edge
                .properties
                .get("evidence_chunk_id")
                .and_then(serde_json::Value::as_str)
                == Some(vector_id.as_str());
            if is_owned_by_projection {
                owned_edge_ids.push(edge_id);
            }
        }
        Ok(Some(owned_edge_ids))
    }

    fn index_graph_chunk(
        &self,
        vector_id: &VectorId,
        metadata: &[u8],
        previous_metadata: Option<&[u8]>,
    ) -> Result<(), akidb_graph::GraphError> {
        let Some(graph) = &self.graph_index else {
            return Ok(());
        };

        let (chunk_node_id, mut batch) = Self::graph_chunk_projection(vector_id, metadata);
        match Self::stored_graph_projection_edge_ids(graph.as_ref(), &chunk_node_id, vector_id)? {
            Some(edge_ids) => batch.delete_edges.extend(edge_ids),
            None => {
                if let Some(previous_metadata) = previous_metadata {
                    batch
                        .delete_edges
                        .extend(Self::graph_edge_ids_from_metadata(
                            vector_id,
                            previous_metadata,
                        ));
                }
            }
        }

        graph.upsert_batch(batch)
    }

    fn graph_chunk_projection(
        vector_id: &VectorId,
        metadata: &[u8],
    ) -> (GraphNodeId, GraphMutationBatch) {
        let metadata = String::from_utf8_lossy(metadata);
        let metadata_json = serde_json::from_str::<serde_json::Value>(&metadata).ok();
        let workspace_id = Self::workspace_id_from_metadata_value(metadata_json.as_ref());
        let chunk_node_id = Self::chunk_node_id(workspace_id, vector_id);
        let mut chunk_node = Self::graph_node(
            workspace_id,
            chunk_node_id.clone(),
            NodeKind::Chunk,
            vector_id.as_str(),
        )
        .with_property("vector_id", serde_json::json!(vector_id.as_str()));
        for key in [
            "source_uri",
            "source_object_id",
            "source_version",
            "document_id",
            "chunk_index",
            "start_offset",
            "end_offset",
            "extraction_method",
            "pipeline_version",
        ] {
            if let Some(value) = metadata_json
                .as_ref()
                .and_then(|metadata| metadata.get(key))
            {
                chunk_node = chunk_node.with_property(key, value.clone());
            }
        }
        let mut batch = GraphMutationBatch::new().with_replaced_node(chunk_node);

        if let Some(parent_id) = Self::parent_id_from_metadata_value(metadata_json.as_ref()) {
            let parent_vector_id = VectorId::new(parent_id);
            let parent_node_id = Self::chunk_node_id(workspace_id, &parent_vector_id);
            batch.nodes.push(
                Self::graph_node(
                    workspace_id,
                    parent_node_id.clone(),
                    NodeKind::Chunk,
                    parent_vector_id.as_str(),
                )
                .with_property("vector_id", serde_json::json!(parent_vector_id.as_str())),
            );

            let mut parent_edge = Self::graph_edge(
                workspace_id,
                &parent_node_id,
                &chunk_node_id,
                EdgeKind::ParentOf,
                vector_id,
                metadata_json.as_ref(),
            );
            parent_edge.id = GraphEdgeId::new(Self::scoped_legacy_edge_id(
                workspace_id,
                format!(
                    "auto:parent_of:{}:{}",
                    parent_vector_id.as_str(),
                    vector_id.as_str()
                ),
            ));
            batch.edges.push(parent_edge);

            let mut child_edge = Self::graph_edge(
                workspace_id,
                &chunk_node_id,
                &parent_node_id,
                EdgeKind::ChildOf,
                vector_id,
                metadata_json.as_ref(),
            );
            child_edge.id = GraphEdgeId::new(Self::scoped_legacy_edge_id(
                workspace_id,
                format!(
                    "auto:child_of:{}:{}",
                    vector_id.as_str(),
                    parent_vector_id.as_str()
                ),
            ));
            batch.edges.push(child_edge);
        }

        for related_id in Self::metadata_string_values(metadata_json.as_ref(), "related_ids") {
            let related_vector_id = VectorId::new(related_id);
            let related_node_id = Self::chunk_node_id(workspace_id, &related_vector_id);
            batch.nodes.push(
                Self::graph_node(
                    workspace_id,
                    related_node_id.clone(),
                    NodeKind::Chunk,
                    related_vector_id.as_str(),
                )
                .with_property("vector_id", serde_json::json!(related_vector_id.as_str())),
            );

            let mut forward_edge = Self::graph_edge(
                workspace_id,
                &chunk_node_id,
                &related_node_id,
                EdgeKind::RelatedTo,
                vector_id,
                metadata_json.as_ref(),
            );
            forward_edge.id = GraphEdgeId::new(Self::scoped_legacy_edge_id(
                workspace_id,
                format!(
                    "auto:related_to:{}:{}",
                    vector_id.as_str(),
                    related_vector_id.as_str()
                ),
            ));
            batch.edges.push(forward_edge);

            let mut reverse_edge = Self::graph_edge(
                workspace_id,
                &related_node_id,
                &chunk_node_id,
                EdgeKind::RelatedTo,
                vector_id,
                metadata_json.as_ref(),
            );
            reverse_edge.id = GraphEdgeId::new(Self::scoped_legacy_edge_id(
                workspace_id,
                format!(
                    "auto:related_to:{}:{}",
                    related_vector_id.as_str(),
                    vector_id.as_str()
                ),
            ));
            batch.edges.push(reverse_edge);
        }

        for (field, edge_kind) in CHUNK_EDGE_FIELDS {
            for target_id in Self::metadata_string_values(metadata_json.as_ref(), field) {
                let target_vector_id = VectorId::new(target_id);
                let target_node_id = Self::chunk_node_id(workspace_id, &target_vector_id);
                batch.nodes.push(
                    Self::graph_node(
                        workspace_id,
                        target_node_id.clone(),
                        NodeKind::Chunk,
                        target_vector_id.as_str(),
                    )
                    .with_property("vector_id", serde_json::json!(target_vector_id.as_str())),
                );
                batch.edges.push(Self::graph_edge(
                    workspace_id,
                    &chunk_node_id,
                    &target_node_id,
                    edge_kind,
                    vector_id,
                    metadata_json.as_ref(),
                ));
            }
        }

        for owner in Self::metadata_string_values(metadata_json.as_ref(), "owned_by") {
            let owner_node_id = Self::graph_node_id(workspace_id, NodeKind::Person, &owner);
            batch.nodes.push(Self::graph_node(
                workspace_id,
                owner_node_id.clone(),
                NodeKind::Person,
                &owner,
            ));
            batch.edges.push(Self::graph_edge(
                workspace_id,
                &chunk_node_id,
                &owner_node_id,
                EdgeKind::OwnedBy,
                vector_id,
                metadata_json.as_ref(),
            ));
        }

        for commit in Self::metadata_string_values(metadata_json.as_ref(), "changed_by") {
            let commit_node_id = Self::graph_node_id(workspace_id, NodeKind::Commit, &commit);
            batch.nodes.push(Self::graph_node(
                workspace_id,
                commit_node_id.clone(),
                NodeKind::Commit,
                &commit,
            ));
            batch.edges.push(Self::graph_edge(
                workspace_id,
                &chunk_node_id,
                &commit_node_id,
                EdgeKind::ChangedBy,
                vector_id,
                metadata_json.as_ref(),
            ));
        }

        for (field, node_kind) in [
            ("document_id", NodeKind::Document),
            ("section_id", NodeKind::Section),
        ] {
            for structural_id in Self::metadata_string_values(metadata_json.as_ref(), field) {
                let structural_node_id =
                    Self::graph_node_id(workspace_id, node_kind, &structural_id);
                let mut structural_node = Self::graph_node(
                    workspace_id,
                    structural_node_id.clone(),
                    node_kind,
                    &structural_id,
                );
                for key in ["source_uri", "source_version", "source_object_id"] {
                    if let Some(value) = metadata_json
                        .as_ref()
                        .and_then(|metadata| metadata.get(key))
                    {
                        structural_node = structural_node.with_property(key, value.clone());
                    }
                }
                batch.nodes.push(structural_node);
                batch.edges.push(Self::graph_edge(
                    workspace_id,
                    &structural_node_id,
                    &chunk_node_id,
                    EdgeKind::Contains,
                    vector_id,
                    metadata_json.as_ref(),
                ));
            }
        }

        for file in Self::metadata_string_values(metadata_json.as_ref(), "file") {
            let file_node_id = Self::graph_node_id(workspace_id, NodeKind::File, &file);
            batch.nodes.push(Self::graph_node(
                workspace_id,
                file_node_id.clone(),
                NodeKind::File,
                &file,
            ));
            batch.edges.push(Self::graph_edge(
                workspace_id,
                &file_node_id,
                &chunk_node_id,
                EdgeKind::Contains,
                vector_id,
                metadata_json.as_ref(),
            ));
        }

        for symbol in Self::metadata_string_values(metadata_json.as_ref(), "symbol") {
            let symbol_node_id = Self::graph_node_id(workspace_id, NodeKind::Function, &symbol);
            batch.nodes.push(Self::graph_node(
                workspace_id,
                symbol_node_id.clone(),
                NodeKind::Function,
                &symbol,
            ));
            batch.edges.push(Self::graph_edge(
                workspace_id,
                &symbol_node_id,
                &chunk_node_id,
                EdgeKind::Contains,
                vector_id,
                metadata_json.as_ref(),
            ));
        }

        let mut projection_edge_ids: Vec<String> = batch
            .edges
            .iter()
            .map(|edge| edge.id.as_str().to_string())
            .collect();
        projection_edge_ids.sort();
        projection_edge_ids.dedup();
        if let Some(chunk_node) = batch.nodes.iter_mut().find(|node| node.id == chunk_node_id) {
            chunk_node.properties.insert(
                GRAPH_PROJECTION_EDGE_IDS.to_string(),
                serde_json::json!(projection_edge_ids),
            );
        }

        (chunk_node_id, batch)
    }

    fn graph_edge_ids_from_metadata(vector_id: &VectorId, metadata: &[u8]) -> Vec<GraphEdgeId> {
        let metadata = String::from_utf8_lossy(metadata);
        let metadata_json = serde_json::from_str::<serde_json::Value>(&metadata).ok();
        let workspace_id = Self::workspace_id_from_metadata_value(metadata_json.as_ref());
        let chunk_node_id = Self::chunk_node_id(workspace_id, vector_id);
        let mut edge_ids = Vec::new();

        if let Some(parent_id) = Self::parent_id_from_metadata_value(metadata_json.as_ref()) {
            edge_ids.push(GraphEdgeId::new(Self::scoped_legacy_edge_id(
                workspace_id,
                format!("auto:parent_of:{}:{}", parent_id, vector_id.as_str()),
            )));
            edge_ids.push(GraphEdgeId::new(Self::scoped_legacy_edge_id(
                workspace_id,
                format!("auto:child_of:{}:{}", vector_id.as_str(), parent_id),
            )));
        }

        for related_id in Self::metadata_string_values(metadata_json.as_ref(), "related_ids") {
            edge_ids.push(GraphEdgeId::new(Self::scoped_legacy_edge_id(
                workspace_id,
                format!("auto:related_to:{}:{}", vector_id.as_str(), related_id),
            )));
            edge_ids.push(GraphEdgeId::new(Self::scoped_legacy_edge_id(
                workspace_id,
                format!("auto:related_to:{}:{}", related_id, vector_id.as_str()),
            )));
        }

        for (field, edge_kind) in CHUNK_EDGE_FIELDS {
            for target_id in Self::metadata_string_values(metadata_json.as_ref(), field) {
                let target_node_id = Self::chunk_node_id(workspace_id, &VectorId::new(target_id));
                edge_ids.push(GraphEdgeId::new(Self::graph_edge_id(
                    edge_kind,
                    &chunk_node_id,
                    &target_node_id,
                )));
            }
        }

        for owner in Self::metadata_string_values(metadata_json.as_ref(), "owned_by") {
            let owner_node_id = Self::graph_node_id(workspace_id, NodeKind::Person, &owner);
            edge_ids.push(GraphEdgeId::new(Self::graph_edge_id(
                EdgeKind::OwnedBy,
                &chunk_node_id,
                &owner_node_id,
            )));
        }

        for commit in Self::metadata_string_values(metadata_json.as_ref(), "changed_by") {
            let commit_node_id = Self::graph_node_id(workspace_id, NodeKind::Commit, &commit);
            edge_ids.push(GraphEdgeId::new(Self::graph_edge_id(
                EdgeKind::ChangedBy,
                &chunk_node_id,
                &commit_node_id,
            )));
        }

        for (field, node_kind) in [
            ("document_id", NodeKind::Document),
            ("section_id", NodeKind::Section),
        ] {
            for structural_id in Self::metadata_string_values(metadata_json.as_ref(), field) {
                let structural_node_id =
                    Self::graph_node_id(workspace_id, node_kind, &structural_id);
                edge_ids.push(GraphEdgeId::new(Self::graph_edge_id(
                    EdgeKind::Contains,
                    &structural_node_id,
                    &chunk_node_id,
                )));
            }
        }

        for file in Self::metadata_string_values(metadata_json.as_ref(), "file") {
            let file_node_id = Self::graph_node_id(workspace_id, NodeKind::File, &file);
            edge_ids.push(GraphEdgeId::new(Self::graph_edge_id(
                EdgeKind::Contains,
                &file_node_id,
                &chunk_node_id,
            )));
        }

        for symbol in Self::metadata_string_values(metadata_json.as_ref(), "symbol") {
            let symbol_node_id = Self::graph_node_id(workspace_id, NodeKind::Function, &symbol);
            edge_ids.push(GraphEdgeId::new(Self::graph_edge_id(
                EdgeKind::Contains,
                &symbol_node_id,
                &chunk_node_id,
            )));
        }
        edge_ids
    }

    fn delete_graph_chunk(
        &self,
        vector_id: &VectorId,
        metadata: Option<&[u8]>,
    ) -> Result<(), akidb_graph::GraphError> {
        let Some(graph) = &self.graph_index else {
            return Ok(());
        };
        let metadata = metadata.map(String::from_utf8_lossy).unwrap_or_default();
        let workspace_id = Self::workspace_id_from_metadata(&metadata);
        let node_id = Self::chunk_node_id(&workspace_id, vector_id);
        graph.delete_node(&node_id)?;
        Ok(())
    }

    fn persist_point_upsert(
        &self,
        vector_id: &VectorId,
        internal_id: InternalId,
        vector: &[f32],
        metadata: &[u8],
        text: Option<&str>,
        previous_metadata: Option<&[u8]>,
    ) -> Result<Option<Vec<u8>>, AkiDbError> {
        if self.graph_index.is_some() {
            // When permissive ACLs allow a move, settle the previous workspace's
            // pending refresh before committing another move. Otherwise the
            // oldest marker can refer to a different graph namespace.
            if !self.acl.enforce_workspace {
                if let Some(previous_metadata) = previous_metadata {
                    let previous_workspace = Self::workspace_id_from_metadata(
                        &String::from_utf8_lossy(previous_metadata),
                    );
                    let new_workspace =
                        Self::workspace_id_from_metadata(&String::from_utf8_lossy(metadata));
                    if previous_workspace != new_workspace {
                        if let Some(pending_metadata) =
                            self.id_mapping.pending_graph_refresh(vector_id)?
                        {
                            self.replay_graph_refresh(
                                vector_id,
                                Some(previous_metadata),
                                &pending_metadata,
                            )?;
                        }
                    }
                }
            }
            self.id_mapping.upsert_with_vector_and_graph_refresh(
                vector_id,
                internal_id,
                vector,
                metadata,
                text,
                previous_metadata.unwrap_or_default(),
            )
        } else {
            self.id_mapping
                .upsert_with_vector_and_text(vector_id, internal_id, vector, metadata, text)
                .map(|_| None)
        }
    }

    fn project_point_upsert(
        &self,
        vector_id: &VectorId,
        metadata: &[u8],
        previous_metadata: Option<&[u8]>,
    ) {
        if self.graph_index.is_none() {
            return;
        }
        // Preserve durable vector availability. A graph failure keeps the
        // marker for replay, independently of the other projections.
        if let Err(error) = self.index_graph_chunk(vector_id, metadata, previous_metadata) {
            warn!(%vector_id, %error, "graph refresh will be replayed at restart");
        } else if let Err(error) = self.id_mapping.finish_graph_refresh(vector_id) {
            warn!(%vector_id, %error, "failed to clear graph refresh marker");
        }
    }

    /// FIX BUG-052: Internal update implementation called while holding the per-key lock
    fn do_update_locked(
        &self,
        id: &str,
        vector_id: &VectorId,
        vector: &[f32],
        metadata: &[u8],
        previous: &PreviousVector,
    ) -> Result<Response<UpdateResponse>, Status> {
        let start = Instant::now();
        let status = if previous.internal_id.is_some() {
            UpdateStatus::Updated
        } else {
            UpdateStatus::Created
        };

        let new_internal_id = self.insert_vector_for_write(vector_id, vector, previous)?;

        let pending_graph_metadata = match self.persist_point_upsert(
            vector_id,
            new_internal_id,
            vector,
            metadata,
            None,
            previous.metadata(),
        ) {
            Ok(pending_metadata) => pending_metadata,
            Err(error) => {
                return Err(self.failed_vector_upsert(
                    vector_id,
                    previous,
                    Some(new_internal_id),
                    error,
                ));
            }
        };

        // Now safe to delete old vector (after mapping updated)
        // FIX BUG-HUNT-601: Log failures when deleting old vector
        if let Some(old_id) = previous
            .internal_id
            .filter(|old_id| *old_id != new_internal_id)
        {
            if let Err(delete_err) = self.index.delete(old_id) {
                tracing::warn!(
                    vector_id = %vector_id,
                    old_internal_id = old_id.0,
                    error = %delete_err,
                    "Failed to delete old vector during update - orphan vector may exist"
                );
            }
        }

        self.index_sql_metadata(vector_id, new_internal_id.0, metadata);
        self.project_point_upsert(
            vector_id,
            metadata,
            pending_graph_metadata.as_deref().or(previous.metadata()),
        );

        let elapsed = start.elapsed();
        info!(
            "Update {} completed in {:?} with status {:?}",
            id, elapsed, status
        );

        Ok(Response::new(UpdateResponse {
            success: true,
            id: id.to_string(),
            status: status as i32,
            visibility: Some(VisibilityInfo {
                delete_visibility: "immediate".to_string(),
                insert_visibility: "within_100ms".to_string(),
            }),
        }))
    }
}

#[tonic::async_trait]
impl<I, S> Akidb for AkiDbService<I, S>
where
    I: VectorIndex + 'static,
    S: StorageBackend + 'static,
{
    async fn replace_document(
        &self,
        request: Request<crate::proto::ReplaceDocumentRequest>,
    ) -> Result<Response<crate::proto::ReplaceDocumentResponse>, Status> {
        let start = Instant::now();
        let ctx = self.request_auth_context(&request);
        let collection = request.get_ref().collection.clone();
        let hash = self
            .access_log
            .query_digest(&[request.get_ref().document_id.as_bytes()]);
        let timeout = admission::client_timeout(request.metadata());
        let result = self
            .run_admitted_mode(AdmissionClass::Mutation, start, timeout, true, |svc| {
                svc.replace_document_inner(request)
            })
            .await;
        self.emit_access_record(
            "ReplaceDocument",
            &ctx,
            &collection,
            hash,
            &result,
            start,
            |response| Some(response.chunk_count),
        );
        result
    }

    async fn get_document(
        &self,
        request: Request<crate::proto::GetDocumentRequest>,
    ) -> Result<Response<crate::proto::GetDocumentResponse>, Status> {
        let start = Instant::now();
        let ctx = self.request_auth_context(&request);
        let collection = request.get_ref().collection.clone();
        let hash = self
            .access_log
            .query_digest(&[request.get_ref().document_id.as_bytes()]);
        let timeout = admission::client_timeout(request.metadata());
        let result = self
            .run_admitted(AdmissionClass::Search, start, timeout, |svc| {
                svc.get_document_inner(request)
            })
            .await;
        self.emit_access_record(
            "GetDocument",
            &ctx,
            &collection,
            hash,
            &result,
            start,
            |response| Some(response.found as u32),
        );
        result
    }

    #[instrument(skip(self, request))]
    async fn insert(
        &self,
        request: Request<InsertRequest>,
    ) -> Result<Response<InsertResponse>, Status> {
        let access_start = Instant::now();
        let access_ctx = self.request_auth_context(&request);
        let access_collection = request.get_ref().collection.clone();
        let access_hash = if self.access_log.is_enabled() {
            let access_parts = [
                request.get_ref().id.clone().into_bytes(),
                f32_le_bytes(&request.get_ref().vector),
                request.get_ref().text.clone().into_bytes(),
            ];
            let access_hash = self
                .access_log
                .query_digest(&access_parts.iter().map(Vec::as_slice).collect::<Vec<_>>());
            access_hash
        } else {
            String::new()
        };
        let client_timeout = admission::client_timeout(request.metadata());
        let access_result = self
            .run_admitted(
                AdmissionClass::Mutation,
                access_start,
                client_timeout,
                |svc| svc.insert_inner(request),
            )
            .await;
        self.emit_access_record(
            "Insert",
            &access_ctx,
            &access_collection,
            access_hash,
            &access_result,
            access_start,
            |response: &InsertResponse| if response.success { Some(1) } else { Some(0) },
        );
        access_result
    }

    #[instrument(skip(self, request))]
    async fn search(
        &self,
        request: Request<SearchRequest>,
    ) -> Result<Response<SearchResponse>, Status> {
        let access_start = Instant::now();
        let access_ctx = self.request_auth_context(&request);
        let access_collection = request.get_ref().collection.clone();
        let access_hash = if self.access_log.is_enabled() {
            let access_parts = [
                f32_le_bytes(&request.get_ref().query),
                format!("{:?}", request.get_ref().filter).into_bytes(),
                format!("{:?}", request.get_ref().tag_filter).into_bytes(),
            ];
            let access_hash = self
                .access_log
                .query_digest(&access_parts.iter().map(Vec::as_slice).collect::<Vec<_>>());
            access_hash
        } else {
            String::new()
        };
        let client_timeout = admission::client_timeout(request.metadata());
        let access_result = self
            .run_admitted(
                AdmissionClass::Search,
                access_start,
                client_timeout,
                |svc| svc.search_inner(request, SearchDeadline::new(access_start, client_timeout)),
            )
            .await;
        self.emit_access_record(
            "Search",
            &access_ctx,
            &access_collection,
            access_hash,
            &access_result,
            access_start,
            |response: &SearchResponse| Some(response.results.len() as u32),
        );
        access_result
    }

    #[instrument(skip(self, request))]
    async fn delete(
        &self,
        request: Request<DeleteRequest>,
    ) -> Result<Response<DeleteResponse>, Status> {
        let access_start = Instant::now();
        let access_ctx = self.request_auth_context(&request);
        let access_collection = request.get_ref().collection.clone();
        let access_hash = if self.access_log.is_enabled() {
            let access_hash = self
                .access_log
                .query_digest(&[request.get_ref().id.as_bytes()]);
            access_hash
        } else {
            String::new()
        };
        let client_timeout = admission::client_timeout(request.metadata());
        let access_result = self
            .run_admitted(
                AdmissionClass::Mutation,
                access_start,
                client_timeout,
                |svc| svc.delete_inner(request),
            )
            .await;
        self.emit_access_record(
            "Delete",
            &access_ctx,
            &access_collection,
            access_hash,
            &access_result,
            access_start,
            |_response: &DeleteResponse| None,
        );
        access_result
    }

    #[instrument(skip(self, request))]
    async fn update(
        &self,
        request: Request<UpdateRequest>,
    ) -> Result<Response<UpdateResponse>, Status> {
        let access_start = Instant::now();
        let access_ctx = self.request_auth_context(&request);
        let access_collection = request.get_ref().collection.clone();
        let access_hash = if self.access_log.is_enabled() {
            let access_parts = [
                request.get_ref().id.clone().into_bytes(),
                f32_le_bytes(&request.get_ref().vector),
            ];
            let access_hash = self
                .access_log
                .query_digest(&access_parts.iter().map(Vec::as_slice).collect::<Vec<_>>());
            access_hash
        } else {
            String::new()
        };
        let client_timeout = admission::client_timeout(request.metadata());
        let access_result = self
            .run_admitted(
                AdmissionClass::Mutation,
                access_start,
                client_timeout,
                |svc| svc.update_inner(request),
            )
            .await;
        self.emit_access_record(
            "Update",
            &access_ctx,
            &access_collection,
            access_hash,
            &access_result,
            access_start,
            |_response: &UpdateResponse| None,
        );
        access_result
    }

    #[instrument(skip(self, request))]
    async fn get(&self, request: Request<GetRequest>) -> Result<Response<GetResponse>, Status> {
        let access_start = Instant::now();
        let access_ctx = self.request_auth_context(&request);
        let access_collection = request.get_ref().collection.clone();
        let access_hash = if self.access_log.is_enabled() {
            let access_hash = self
                .access_log
                .query_digest(&[request.get_ref().id.as_bytes()]);
            access_hash
        } else {
            String::new()
        };
        let client_timeout = admission::client_timeout(request.metadata());
        let access_result = self
            .run_admitted(
                AdmissionClass::Search,
                access_start,
                client_timeout,
                |svc| svc.get_inner(request),
            )
            .await;
        self.emit_access_record(
            "Get",
            &access_ctx,
            &access_collection,
            access_hash,
            &access_result,
            access_start,
            |response: &GetResponse| Some(response.found as u32),
        );
        access_result
    }

    #[instrument(skip(self, _request))]
    async fn health(
        &self,
        _request: Request<HealthRequest>,
    ) -> Result<Response<HealthResponse>, Status> {
        let stats = self.index.stats();

        Ok(Response::new(HealthResponse {
            healthy: self.index.is_ready()
                && !self
                    .serving_fault
                    .load(std::sync::atomic::Ordering::Acquire),
            ready: self.index.is_ready()
                && !self.index.is_rebuilding()
                && !self
                    .serving_fault
                    .load(std::sync::atomic::Ordering::Acquire),
            message: if self
                .serving_fault
                .load(std::sync::atomic::Ordering::Acquire)
            {
                "Shard projections require restart recovery".to_string()
            } else if self.index.is_rebuilding() {
                "Rebuild in progress".to_string()
            } else if !self.index.is_ready() {
                "Index not ready".to_string()
            } else {
                "OK".to_string()
            },
            total_vectors: stats.total_vectors,
            active_vectors: stats.active_vectors,
            using_gpu: stats.using_gpu,
            serving_generation: None,
        }))
    }

    #[instrument(skip(self, request))]
    async fn insert_batch(
        &self,
        request: Request<InsertBatchRequest>,
    ) -> Result<Response<InsertBatchResponse>, Status> {
        let access_start = Instant::now();
        let access_ctx = self.request_auth_context(&request);
        let access_collection = request.get_ref().collection.clone();
        let access_hash = if self.access_log.is_enabled() {
            let access_parts: Vec<Vec<u8>> = request
                .get_ref()
                .vectors
                .iter()
                .flat_map(|vector| {
                    [
                        vector.id.clone().into_bytes(),
                        f32_le_bytes(&vector.embedding),
                    ]
                })
                .collect();
            let access_hash = self
                .access_log
                .query_digest(&access_parts.iter().map(Vec::as_slice).collect::<Vec<_>>());
            access_hash
        } else {
            String::new()
        };
        let client_timeout = admission::client_timeout(request.metadata());
        let access_result = self
            .run_admitted(
                AdmissionClass::Mutation,
                access_start,
                client_timeout,
                |svc| svc.insert_batch_inner(request),
            )
            .await;
        self.emit_access_record(
            "InsertBatch",
            &access_ctx,
            &access_collection,
            access_hash,
            &access_result,
            access_start,
            |response: &InsertBatchResponse| Some(response.inserted_count),
        );
        access_result
    }

    async fn search_batch(
        &self,
        request: Request<SearchBatchRequest>,
    ) -> Result<Response<SearchBatchResponse>, Status> {
        let access_start = Instant::now();
        let access_ctx = self.request_auth_context(&request);
        let access_collection = request.get_ref().collection.clone();
        let access_hash = if self.access_log.is_enabled() {
            let access_parts: Vec<Vec<u8>> = request
                .get_ref()
                .queries
                .iter()
                .map(|query| f32_le_bytes(&query.vector))
                .collect();
            let access_hash = self
                .access_log
                .query_digest(&access_parts.iter().map(Vec::as_slice).collect::<Vec<_>>());
            access_hash
        } else {
            String::new()
        };
        let client_timeout = admission::client_timeout(request.metadata());
        let access_result = self
            .run_admitted(
                AdmissionClass::Search,
                access_start,
                client_timeout,
                |svc| {
                    svc.search_batch_inner(
                        request,
                        SearchDeadline::new(access_start, client_timeout),
                    )
                },
            )
            .await;
        self.emit_access_record(
            "SearchBatch",
            &access_ctx,
            &access_collection,
            access_hash,
            &access_result,
            access_start,
            |response: &SearchBatchResponse| {
                Some(
                    response
                        .results
                        .iter()
                        .map(|r| r.results.len() as u32)
                        .sum(),
                )
            },
        );
        access_result
    }

    async fn get_cluster_state(
        &self,
        _request: Request<GetClusterStateRequest>,
    ) -> Result<Response<GetClusterStateResponse>, Status> {
        // Shard servers don't provide cluster state - only coordinators do
        Err(Status::unimplemented(
            "GetClusterState is only available on coordinator nodes",
        ))
    }

    #[instrument(skip(self, request))]
    async fn create_collection(
        &self,
        request: Request<CreateCollectionRequest>,
    ) -> Result<Response<CreateCollectionResponse>, Status> {
        let req = request.into_inner();
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err(Status::invalid_argument("collection name cannot be empty"));
        }
        let dimensions = if req.dimensions == 0 {
            self.index.dimensions() as u32
        } else {
            req.dimensions
        };
        if name == self.collection && dimensions as usize != self.index.dimensions() {
            return Err(Status::invalid_argument(format!(
                "dimensions {dimensions} do not match active index dimensions {}",
                self.index.dimensions()
            )));
        }
        let metric = if req.metric.trim().is_empty() {
            "cosine".to_string()
        } else {
            req.metric.trim().to_ascii_lowercase()
        };
        let precision = if req.vector_precision.trim().is_empty() {
            "f32".to_string()
        } else {
            req.vector_precision.trim().to_ascii_lowercase()
        };
        let embedding_model_id = if req.embedding_model_id.trim().is_empty() {
            self.embedding_model_id.clone().unwrap_or_default()
        } else {
            req.embedding_model_id.trim().to_string()
        };
        let chunk_strategy = if req.chunk_strategy.trim().is_empty() {
            "fixed".to_string()
        } else {
            req.chunk_strategy.trim().to_string()
        };

        let meta = CollectionMeta {
            name: name.clone(),
            dimensions,
            metric,
            embedding_model_id,
            vector_precision: precision,
            chunk_strategy,
        };
        match self.collections.create(meta) {
            Ok(_) => Ok(Response::new(CreateCollectionResponse {
                success: true,
                name,
                message: "created".to_string(),
            })),
            Err(e) if e.contains("already exists") => Ok(Response::new(CreateCollectionResponse {
                success: false,
                name,
                message: e,
            })),
            Err(e) => Err(Status::invalid_argument(e)),
        }
    }

    #[instrument(skip(self, request))]
    async fn get_collection(
        &self,
        request: Request<GetCollectionRequest>,
    ) -> Result<Response<GetCollectionResponse>, Status> {
        let name = request.into_inner().name;
        match self.collections.get(&name) {
            Some(meta) => Ok(Response::new(GetCollectionResponse {
                found: true,
                collection: Some(self.collection_info(&meta)),
            })),
            None => Ok(Response::new(GetCollectionResponse {
                found: false,
                collection: None,
            })),
        }
    }

    #[instrument(skip(self, _request))]
    async fn list_collections(
        &self,
        _request: Request<ListCollectionsRequest>,
    ) -> Result<Response<ListCollectionsResponse>, Status> {
        let collections = self
            .collections
            .list()
            .iter()
            .map(|m| self.collection_info(m))
            .collect();
        Ok(Response::new(ListCollectionsResponse { collections }))
    }

    #[instrument(skip(self, request))]
    async fn drop_collection(
        &self,
        request: Request<DropCollectionRequest>,
    ) -> Result<Response<DropCollectionResponse>, Status> {
        let name = request.into_inner().name;
        if name == self.collection {
            return Err(Status::failed_precondition(
                "cannot drop the active shard collection",
            ));
        }
        match self.collections.remove(&name) {
            Ok(()) => Ok(Response::new(DropCollectionResponse {
                success: true,
                message: "dropped".to_string(),
            })),
            Err(e) => Ok(Response::new(DropCollectionResponse {
                success: false,
                message: e,
            })),
        }
    }

    #[instrument(skip(self, request))]
    async fn text_search(
        &self,
        request: Request<TextSearchRequest>,
    ) -> Result<Response<SearchResponse>, Status> {
        let access_start = Instant::now();
        let access_ctx = self.request_auth_context(&request);
        let access_collection = request.get_ref().collection.clone();
        let access_hash = if self.access_log.is_enabled() {
            let access_parts = [
                request.get_ref().text.clone().into_bytes(),
                format!("{:?}", request.get_ref().filter).into_bytes(),
                format!("{:?}", request.get_ref().tag_filter).into_bytes(),
                request.get_ref().retrieval_mode.clone().into_bytes(),
            ];
            let access_hash = self
                .access_log
                .query_digest(&access_parts.iter().map(Vec::as_slice).collect::<Vec<_>>());
            access_hash
        } else {
            String::new()
        };
        let client_timeout = admission::client_timeout(request.metadata());
        let access_result = self
            .run_text_search(request, access_start, client_timeout)
            .await;
        self.emit_access_record(
            "TextSearch",
            &access_ctx,
            &access_collection,
            access_hash,
            &access_result,
            access_start,
            |response: &SearchResponse| Some(response.results.len() as u32),
        );
        access_result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::Query;
    use akidb_common::InternalId;
    use akidb_faiss::MockIndex;
    use akidb_sql::SqliteMetadataIndex;
    use akidb_storage::RocksDbBackend;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;
    use tonic::Code;

    fn test_service() -> (AkiDbService<MockIndex, RocksDbBackend>, TempDir) {
        let dir = TempDir::new().unwrap();
        let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
        let id_mapping = Arc::new(IdMapping::new(storage, "test"));
        let index = Arc::new(MockIndex::new(2, 16));
        (AkiDbService::new(index, id_mapping, "test"), dir)
    }

    struct FailingBatchMirror {
        sqlite: SqliteMetadataIndex,
        service: Option<std::sync::Weak<AkiDbService<MockIndex, RocksDbBackend>>>,
        full_batches: AtomicUsize,
    }

    impl MetadataSqlIndex for FailingBatchMirror {
        fn preferred_upsert_batch_size(&self) -> usize {
            3
        }

        fn upsert_record(&self, record: &SqlMetadataRecord) -> akidb_sql::Result<()> {
            if record.vector_id == "reject-sql" {
                return Err(akidb_sql::SqlMetadataError::InvalidQuery(
                    "injected row failure".into(),
                ));
            }
            self.sqlite.upsert_record(record)
        }

        fn upsert_records(&self, records: &[SqlMetadataRecord]) -> akidb_sql::Result<()> {
            if records.len() == self.preferred_upsert_batch_size() {
                self.full_batches.fetch_add(1, Ordering::Relaxed);
            }
            if let Some(service) = &self.service {
                // Run a competing same-ID mutation at the final write boundary.
                let service = service.upgrade().unwrap();
                let competing = std::thread::scope(|scope| {
                    scope
                        .spawn(|| {
                            service.insert_inner(Request::new(InsertRequest {
                                collection: "test".into(),
                                id: records[0].vector_id.clone(),
                                vector: vec![1.0, 0.0],
                                ..Default::default()
                            }))
                        })
                        .join()
                        .unwrap()
                });
                assert_eq!(competing.unwrap_err().code(), Code::Aborted);
            }
            let mut records = records.to_vec();
            for record in &mut records {
                if record.vector_id == "reject-sql" {
                    record.updated_at_ms = u64::MAX;
                }
            }
            self.sqlite.upsert_records(&records)
        }

        fn delete_record(&self, collection: &str, vector_id: &str) -> akidb_sql::Result<()> {
            self.sqlite.delete_record(collection, vector_id)
        }

        fn clear_collection(&self, collection: &str) -> akidb_sql::Result<()> {
            self.sqlite.clear_collection(collection)
        }

        fn query_ids(&self, query: &MetadataQuery) -> akidb_sql::Result<Vec<String>> {
            self.sqlite.query_ids(query)
        }

        fn stats(&self) -> akidb_sql::Result<akidb_sql::SqlMetadataStats> {
            self.sqlite.stats()
        }
    }

    #[test]
    fn insert_batch_flushes_projection_before_reply_and_preserves_partial_success() {
        let (service, _dir) = test_service();
        let service = Arc::new_cyclic(|service_ref| {
            service.with_metadata_sql_index(Arc::new(FailingBatchMirror {
                sqlite: SqliteMetadataIndex::in_memory().unwrap(),
                service: Some(service_ref.clone()),
                full_batches: AtomicUsize::new(0),
            }))
        });
        let vectors = ["good", "bad-vector", "reject-sql", "tail"]
            .into_iter()
            .map(|id| Vector {
                id: id.into(),
                embedding: if id == "bad-vector" {
                    vec![]
                } else {
                    vec![1.0, 0.0]
                },
                metadata: br#"{"status":"original"}"#.to_vec(),
                text: String::new(),
            })
            .collect();
        let reply = service
            .insert_batch_inner(Request::new(InsertBatchRequest {
                collection: "test".into(),
                vectors,
            }))
            .unwrap()
            .into_inner();
        assert!(!reply.success);
        assert_eq!(reply.inserted_count, 3);
        assert_eq!(reply.failed_ids, ["bad-vector"]);
        let sql = service.metadata_sql_index.as_ref().unwrap();
        let mut mirrored = sql
            .query_ids(&MetadataQuery::new("test").with_eq("status", serde_json::json!("original")))
            .unwrap();
        mirrored.sort();
        assert_eq!(mirrored, ["good", "tail"]);
        assert!(service
            .id_mapping
            .get_vector(&VectorId::new("reject-sql"))
            .unwrap()
            .is_some());
        assert!(service.mutation_locks.is_empty());
    }

    #[test]
    fn client_deadline_bounds_wait_for_the_serving_gate() {
        let (service, _dir) = test_service();
        let replacement = service.serving_gate.write();
        let (send, receive) = std::sync::mpsc::channel::<Result<(), Status>>();

        std::thread::scope(|scope| {
            scope.spawn(|| {
                let result = service.run_serving(
                    Instant::now(),
                    Some(Duration::from_millis(20)),
                    false,
                    |_| panic!("expired request reached index work"),
                );
                send.send(result).unwrap();
            });
            let result = receive.recv_timeout(Duration::from_secs(1));
            drop(replacement);
            assert_eq!(
                result
                    .expect("the read must end while replacement holds the gate")
                    .unwrap_err()
                    .code(),
                Code::DeadlineExceeded
            );
        });
    }

    #[test]
    fn context_packing_deadline_bounds_wait_for_document_updates() {
        let (service, _dir) = test_service();
        let writer = service.documents.write();
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let deadline = SearchDeadline::new(Instant::now(), Some(Duration::from_millis(20)));
                let result = service.build_context_pack(&[], "default", None, 100, false, deadline);
                send.send(result).unwrap();
            });
            let result = receive.recv_timeout(Duration::from_secs(1));
            drop(writer);
            assert_eq!(
                result
                    .expect("reader waited for the writer")
                    .unwrap_err()
                    .code(),
                Code::DeadlineExceeded
            );
        });
        assert!(service
            .build_context_pack(&[], "default", None, 100, false, SearchDeadline::default())
            .is_ok());
    }

    #[test]
    fn rebuild_sql_metadata_batches_and_counts_successful_fallback_rows() {
        let (service, _dir) = test_service();
        let sql = Arc::new(FailingBatchMirror {
            sqlite: SqliteMetadataIndex::in_memory().unwrap(),
            service: None,
            full_batches: AtomicUsize::new(0),
        });
        let service = service.with_metadata_sql_index(sql.clone());
        for (internal_id, id) in [
            "alpha",
            "beta",
            "delta",
            "epsilon",
            "gamma",
            "reject-sql",
            "tail",
        ]
        .into_iter()
        .enumerate()
        {
            service
                .id_mapping
                .upsert_with_vector(
                    &VectorId::new(id),
                    InternalId(internal_id as i64 + 1),
                    &[1.0, 0.0],
                    br#"{"status":"original"}"#,
                )
                .unwrap();
        }

        // The second full batch rolls back. The fallback must restore its two
        // good rows, skip the rejected row, and still flush the trailing row.
        assert_eq!(service.rebuild_sql_metadata_index().unwrap(), 6);
        assert_eq!(sql.full_batches.load(Ordering::Relaxed), 2);
        let mut mirrored = sql.query_ids(&MetadataQuery::new("test")).unwrap();
        mirrored.sort_unstable();
        assert_eq!(
            mirrored,
            ["alpha", "beta", "delta", "epsilon", "gamma", "tail"]
        );
    }

    struct BadEmbedder;

    impl EmbeddingProvider for BadEmbedder {
        fn embed_text(&self, _text: &str) -> std::result::Result<Vec<f32>, String> {
            Ok(vec![f32::NAN, 0.0])
        }

        fn embedding_dimensions(&self) -> usize {
            2
        }
    }

    async fn insert_with_metadata(service: &AkiDbService<MockIndex, RocksDbBackend>) {
        let metadata = br#"{"document_key":"reports/annual.pdf","title":"Annual Report"}"#.to_vec();

        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "doc1:0".to_string(),
                vector: vec![1.0, 0.0],
                metadata,
                text: "annual report text".to_string(),
            }))
            .await
            .unwrap();
    }

    fn bm25_text_search_request(text: &str, top_k: u32) -> TextSearchRequest {
        TextSearchRequest {
            collection: "test".to_string(),
            text: text.to_string(),
            top_k,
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
            retrieval_mode: "bm25".to_string(),
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
            graph_max_depth: None,
            graph_per_seed_fanout: None,
            graph_max_expanded_nodes: None,
            include_diagnostics: false,
        }
    }

    #[test]
    fn test_preview_text_does_not_split_utf8_codepoints() {
        let preview = AkiDbService::<MockIndex, RocksDbBackend>::preview_text("測試文本", 3);

        assert_eq!(preview, "測試文");
    }

    async fn insert_text(
        service: &AkiDbService<MockIndex, RocksDbBackend>,
        id: &str,
        vector: Vec<f32>,
        text: &str,
    ) {
        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: id.to_string(),
                vector,
                metadata: br#"{"source":"unit-test"}"#.to_vec(),
                text: text.to_string(),
            }))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn pack_citation_status_and_counter_follow_the_contract() {
        let (service, _dir) = test_service();
        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "cited".to_string(),
                vector: vec![1.0, 0.0],
                metadata: br#"{"source_uri":"file://policy.pdf"}"#.to_vec(),
                text: "policy text".to_string(),
            }))
            .await
            .unwrap();
        insert_text(&service, "bare", vec![0.0, 1.0], "no source").await;

        let pack = service
            .build_context_pack(
                &["cited", "bare"].map(|id| SearchResult {
                    id: id.to_string(),
                    score: 1.0,
                    metadata: service.load_metadata_string(&VectorId::new(id)),
                }),
                "default",
                None,
                32,
                true,
                SearchDeadline::default(),
            )
            .unwrap();
        assert_eq!(pack.token_counter, TOKEN_COUNTER_CONSERVATIVE_V1);
        assert!(pack.candidate_limited);
        assert_eq!(pack.items.len(), 2);
        assert_eq!(pack.items[0].reason, "direct_match");
        let complete = pack.items[0].citation.as_ref().unwrap();
        assert_eq!(complete.source_uri, "file://policy.pdf");
        assert_eq!(complete.citation_status, "complete");
        let missing = pack.items[1].citation.as_ref().unwrap();
        assert!(missing.source_uri.is_empty());
        assert_eq!(missing.citation_status, "missing_source");
    }

    #[tokio::test]
    async fn pack_keeps_citations_aligned_when_skipping_oversized_hits() {
        let (service, _dir) = test_service();
        let large = "long ".repeat(64);
        for (id, text) in [("a", "first"), ("b", large.as_str()), ("c", "last")] {
            insert_text(&service, id, vec![1.0, 0.0], text).await;
        }
        let hits = ["a", "b", "c"].map(|id| SearchResult {
            id: id.into(),
            score: 1.0,
            metadata: serde_json::json!({"source_uri": format!("{id}.txt")}).to_string(),
        });
        let pack = service
            .build_context_pack(&hits, "default", None, 16, false, SearchDeadline::default())
            .unwrap();
        assert!(pack.truncated);
        assert_eq!(pack.items.len(), 2);
        assert_eq!(pack.items[0].text, "first");
        assert_eq!(pack.items[1].text, "last");
        let citation = pack.items[1].citation.as_ref().unwrap();
        assert_eq!(citation.chunk_id, "c");
        assert_eq!(citation.source_uri, "c.txt");
        assert!(pack.text.contains("[c.txt] last"));
        assert!(!pack.text.contains("[b.txt]"));
    }

    #[tokio::test]
    async fn pack_parent_lookup_respects_workspace_scope() {
        let (service, _dir) = test_service();
        let mut parent = Request::new(InsertRequest {
            collection: "test".into(),
            id: "parent".into(),
            vector: vec![1.0, 0.0],
            text: "Parent passage".into(),
            ..Default::default()
        });
        parent
            .extensions_mut()
            .insert(with_workspace("parent-space"));
        service.insert(parent).await.unwrap();
        insert_text(&service, "child", vec![0.0, 1.0], "Child passage").await;

        let child = [SearchResult {
            id: "child".into(),
            metadata: r#"{"parent_id":"parent"}"#.into(),
            score: 1.0,
        }];
        let pack = service
            .build_context_pack(
                &child,
                "default",
                None,
                128,
                false,
                SearchDeadline::default(),
            )
            .unwrap();
        assert_eq!(pack.items.len(), 1);
        assert_eq!(pack.items[0].chunk_id, "child");
        assert_eq!(pack.items[0].text, "Child passage");
    }

    #[tokio::test]
    async fn test_dense_search_returns_durable_metadata() {
        let (service, _dir) = test_service();
        insert_with_metadata(&service).await;

        let response = service
            .search(Request::new(SearchRequest {
                collection: "test".to_string(),
                query: vec![1.0, 0.0],
                top_k: 1,
                nprobe: None,
                filter: vec![],
                tag_filter: None,
                score_threshold: None,
                group_by: String::new(),
                group_size: None,
            }))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].id, "doc1:0");
        assert!(response.results[0].metadata.contains("Annual Report"));
        assert!(response.results[0].metadata.contains("reports/annual.pdf"));
    }

    #[tokio::test]
    async fn test_dense_search_applies_legacy_metadata_filter_before_top_k() {
        let (service, _dir) = test_service();
        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "tenant-a".to_string(),
                vector: vec![1.0, 0.0],
                metadata: br#"{"tenant":"a"}"#.to_vec(),
                text: "tenant a".to_string(),
            }))
            .await
            .unwrap();
        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "tenant-b".to_string(),
                vector: vec![0.0, 1.0],
                metadata: br#"{"tenant":"b"}"#.to_vec(),
                text: "tenant b".to_string(),
            }))
            .await
            .unwrap();

        let response = service
            .search(Request::new(SearchRequest {
                collection: "test".to_string(),
                query: vec![0.0, 1.0],
                top_k: 1,
                nprobe: None,
                filter: br#"{"tenant":"a"}"#.to_vec(),
                tag_filter: None,
                score_threshold: None,
                group_by: String::new(),
                group_size: None,
            }))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].id, "tenant-a");
    }

    #[tokio::test]
    async fn test_batch_search_returns_durable_metadata() {
        let (service, _dir) = test_service();
        insert_with_metadata(&service).await;

        let response = service
            .search_batch(Request::new(SearchBatchRequest {
                collection: "test".to_string(),
                queries: vec![Query {
                    vector: vec![1.0, 0.0],
                }],
                top_k: 1,
                nprobe: None,
            }))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].results.len(), 1);
        assert_eq!(response.results[0].results[0].id, "doc1:0");
        assert!(response.results[0].results[0]
            .metadata
            .contains("Annual Report"));
    }

    #[tokio::test]
    async fn test_update_keeps_upserted_vector_searchable() {
        let (service, _dir) = test_service();
        insert_text(&service, "doc1", vec![1.0, 0.0], "original searchable text").await;

        service
            .update(Request::new(UpdateRequest {
                collection: "test".to_string(),
                id: "doc1".to_string(),
                vector: vec![0.0, 1.0],
                metadata: br#"{"title":"Updated"}"#.to_vec(),
            }))
            .await
            .unwrap();

        let response = service
            .search(Request::new(SearchRequest {
                collection: "test".to_string(),
                query: vec![0.0, 1.0],
                top_k: 1,
                nprobe: None,
                filter: vec![],
                tag_filter: None,
                score_threshold: None,
                group_by: String::new(),
                group_size: None,
            }))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].id, "doc1");
        assert!(response.results[0].metadata.contains("Updated"));

        let stats = service.index_stats();
        assert_eq!(stats.total_vectors, 1);
        assert_eq!(stats.active_vectors, 1);
        assert_eq!(stats.tombstoned_vectors, 0);
    }

    #[tokio::test]
    async fn test_dense_search_rejects_zero_nprobe() {
        let (service, _dir) = test_service();
        let result = service
            .search(Request::new(SearchRequest {
                collection: "test".to_string(),
                query: vec![1.0, 0.0],
                top_k: 1,
                nprobe: Some(0),
                filter: vec![],
                tag_filter: None,
                score_threshold: None,
                group_by: String::new(),
                group_size: None,
            }))
            .await;

        let status = result.expect_err("zero nprobe should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("nprobe"));
    }

    #[tokio::test]
    async fn test_dense_search_rejects_nan_query() {
        let (service, _dir) = test_service();
        let result = service
            .search(Request::new(SearchRequest {
                collection: "test".to_string(),
                query: vec![f32::NAN, 0.0],
                top_k: 1,
                nprobe: None,
                filter: vec![],
                tag_filter: None,
                score_threshold: None,
                group_by: String::new(),
                group_size: None,
            }))
            .await;

        let status = result.expect_err("NaN query should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("NaN"));
    }

    #[tokio::test]
    async fn test_batch_search_rejects_zero_nprobe_before_queries() {
        let (service, _dir) = test_service();
        let result = service
            .search_batch(Request::new(SearchBatchRequest {
                collection: "test".to_string(),
                queries: vec![],
                top_k: 1,
                nprobe: Some(0),
            }))
            .await;

        let status = result.expect_err("zero nprobe should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("nprobe"));
    }

    #[tokio::test]
    async fn test_batch_search_rejects_empty_query() {
        let (service, _dir) = test_service();
        let result = service
            .search_batch(Request::new(SearchBatchRequest {
                collection: "test".to_string(),
                queries: vec![Query { vector: vec![] }],
                top_k: 1,
                nprobe: None,
            }))
            .await;

        let status = result.expect_err("empty query should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Query vector cannot be empty"));
    }

    #[tokio::test]
    async fn test_insert_rejects_empty_id() {
        let (service, _dir) = test_service();
        let result = service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: String::new(),
                vector: vec![1.0, 0.0],
                metadata: vec![],
                text: String::new(),
            }))
            .await;

        let status = result.expect_err("empty vector ID should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Vector ID cannot be empty"));
    }

    #[tokio::test]
    async fn test_insert_rejects_invalid_json_metadata() {
        let (service, _dir) = test_service();
        let result = service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "bad-metadata".to_string(),
                vector: vec![1.0, 0.0],
                metadata: b"not-json".to_vec(),
                text: String::new(),
            }))
            .await;

        let status = result.expect_err("invalid JSON metadata should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Metadata must be valid JSON"));
        assert_eq!(service.index_stats().active_vectors, 0);
    }

    #[tokio::test]
    async fn test_update_rejects_invalid_json_metadata() {
        let (service, _dir) = test_service();
        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "doc1".to_string(),
                vector: vec![1.0, 0.0],
                metadata: br#"{"title":"Original"}"#.to_vec(),
                text: String::new(),
            }))
            .await
            .unwrap();

        let result = service
            .update(Request::new(UpdateRequest {
                collection: "test".to_string(),
                id: "doc1".to_string(),
                vector: vec![0.0, 1.0],
                metadata: b"not-json".to_vec(),
            }))
            .await;

        let status = result.expect_err("invalid JSON metadata should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Metadata must be valid JSON"));
    }

    #[tokio::test]
    async fn test_insert_batch_rejects_invalid_json_metadata() {
        let (service, _dir) = test_service();
        let result = service
            .insert_batch(Request::new(InsertBatchRequest {
                collection: "test".to_string(),
                vectors: vec![
                    Vector {
                        id: "valid".to_string(),
                        embedding: vec![1.0, 0.0],
                        metadata: br#"{"ok":true}"#.to_vec(),
                        text: String::new(),
                    },
                    Vector {
                        id: "bad".to_string(),
                        embedding: vec![0.0, 1.0],
                        metadata: b"not-json".to_vec(),
                        text: String::new(),
                    },
                ],
            }))
            .await
            .unwrap()
            .into_inner();

        assert!(!result.success);
        assert_eq!(result.inserted_count, 1);
        assert_eq!(result.failed_ids, vec!["bad".to_string()]);
        assert_eq!(service.index_stats().active_vectors, 1);
    }

    #[tokio::test]
    async fn test_get_rejects_empty_id() {
        let (service, _dir) = test_service();
        let result = service
            .get(Request::new(GetRequest {
                collection: "test".to_string(),
                id: String::new(),
            }))
            .await;

        let status = result.expect_err("empty vector ID should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Vector ID cannot be empty"));
    }

    #[tokio::test]
    async fn test_delete_rejects_empty_id() {
        let (service, _dir) = test_service();
        let result = service
            .delete(Request::new(DeleteRequest {
                collection: "test".to_string(),
                id: String::new(),
            }))
            .await;

        let status = result.expect_err("empty vector ID should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Vector ID cannot be empty"));
    }

    fn assert_collection_mismatch(status: Status) {
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("collection"));
    }

    #[tokio::test]
    async fn test_rpc_entrypoints_reject_wrong_collection() {
        let (service, _dir) = test_service();

        assert_collection_mismatch(
            service
                .insert(Request::new(InsertRequest {
                    collection: "other".to_string(),
                    id: "doc1".to_string(),
                    vector: vec![1.0, 0.0],
                    metadata: vec![],
                    text: "needle".to_string(),
                }))
                .await
                .expect_err("insert should reject wrong collection"),
        );

        assert_collection_mismatch(
            service
                .insert_batch(Request::new(InsertBatchRequest {
                    collection: "other".to_string(),
                    vectors: vec![],
                }))
                .await
                .expect_err("insert_batch should reject wrong collection"),
        );

        assert_collection_mismatch(
            service
                .search(Request::new(SearchRequest {
                    collection: "other".to_string(),
                    query: vec![1.0, 0.0],
                    top_k: 1,
                    nprobe: None,
                    filter: vec![],
                    tag_filter: None,
                    score_threshold: None,
                    group_by: String::new(),
                    group_size: None,
                }))
                .await
                .expect_err("search should reject wrong collection"),
        );

        assert_collection_mismatch(
            service
                .search_batch(Request::new(SearchBatchRequest {
                    collection: "other".to_string(),
                    queries: vec![],
                    top_k: 1,
                    nprobe: None,
                }))
                .await
                .expect_err("search_batch should reject wrong collection"),
        );

        assert_collection_mismatch(
            service
                .text_search(Request::new(TextSearchRequest {
                    collection: "other".to_string(),
                    text: "needle".to_string(),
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
                    retrieval_mode: "bm25".to_string(),
                    score_threshold: None,
                    group_by: String::new(),
                    group_size: None,
                    graph_max_depth: None,
                    graph_per_seed_fanout: None,
                    graph_max_expanded_nodes: None,
                    include_diagnostics: false,
                }))
                .await
                .expect_err("text_search should reject wrong collection"),
        );

        assert_collection_mismatch(
            service
                .delete(Request::new(DeleteRequest {
                    collection: "other".to_string(),
                    id: "doc1".to_string(),
                }))
                .await
                .expect_err("delete should reject wrong collection"),
        );

        assert_collection_mismatch(
            service
                .update(Request::new(UpdateRequest {
                    collection: "other".to_string(),
                    id: "doc1".to_string(),
                    vector: vec![1.0, 0.0],
                    metadata: vec![],
                }))
                .await
                .expect_err("update should reject wrong collection"),
        );

        assert_collection_mismatch(
            service
                .get(Request::new(GetRequest {
                    collection: "other".to_string(),
                    id: "doc1".to_string(),
                }))
                .await
                .expect_err("get should reject wrong collection"),
        );
    }

    #[tokio::test]
    async fn test_insert_batch_rejects_duplicate_ids_before_writes() {
        let (service, _dir) = test_service();

        let result = service
            .insert_batch(Request::new(InsertBatchRequest {
                collection: "test".to_string(),
                vectors: vec![
                    Vector {
                        id: "dup".to_string(),
                        embedding: vec![1.0, 0.0],
                        metadata: vec![],
                        text: "first".to_string(),
                    },
                    Vector {
                        id: "dup".to_string(),
                        embedding: vec![0.0, 1.0],
                        metadata: vec![],
                        text: "second".to_string(),
                    },
                ],
            }))
            .await;

        let status = result.expect_err("duplicate batch IDs should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("duplicate"));
        assert_eq!(service.index_stats().active_vectors, 0);
    }

    #[tokio::test]
    async fn test_bm25_text_search_uses_inserted_source_text_without_embedding_provider() {
        let (service, _dir) = test_service();
        insert_text(
            &service,
            "doc-keyword",
            vec![1.0, 0.0],
            "rare_contract_keyword amount 2025",
        )
        .await;
        insert_text(&service, "doc-other", vec![0.0, 1.0], "unrelated notes").await;

        let response = service
            .text_search(Request::new(bm25_text_search_request(
                "rare_contract_keyword",
                10,
            )))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(response.results.len(), 1);
        assert_eq!(response.results[0].id, "doc-keyword");
    }

    #[tokio::test]
    async fn test_text_search_rejects_zero_nprobe() {
        let (service, _dir) = test_service();
        let mut request = bm25_text_search_request("rare_contract_keyword", 10);
        request.nprobe = Some(0);

        let result = service.text_search(Request::new(request)).await;

        let status = result.expect_err("zero nprobe should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("nprobe"));
    }

    #[tokio::test]
    async fn test_text_search_rejects_zero_pack_token_budget() {
        let (service, _dir) = test_service();
        let mut request = bm25_text_search_request("rare_contract_keyword", 10);
        request.pack = true;
        request.pack_token_budget = Some(0);

        let result = service.text_search(Request::new(request)).await;

        let status = result.expect_err("zero pack token budget should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("pack_token_budget"));
    }

    #[tokio::test]
    async fn test_text_search_rejects_excessive_pack_token_budget() {
        let (service, _dir) = test_service();
        let mut request = bm25_text_search_request("rare_contract_keyword", 10);
        request.pack = true;
        request.pack_token_budget = Some(MAX_PACK_TOKEN_BUDGET + 1);

        let result = service.text_search(Request::new(request)).await;

        let status = result.expect_err("excessive pack token budget should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("pack_token_budget"));
    }

    #[tokio::test]
    async fn test_text_search_rejects_invalid_embedding_vector() {
        let (service, _dir) = test_service();
        let service = service.with_embedding_provider(Arc::new(BadEmbedder));
        let mut request = bm25_text_search_request("rare_contract_keyword", 10);
        request.retrieval_mode = "vector".to_string();

        let result = service.text_search(Request::new(request)).await;

        let status = result.expect_err("invalid embedding vector should be rejected");
        assert_eq!(status.code(), Code::Internal);
        assert!(status.message().contains("invalid query vector"));
    }

    #[tokio::test]
    async fn test_insert_empty_text_removes_previous_bm25_document() {
        let (service, _dir) = test_service();
        insert_text(&service, "doc1", vec![1.0, 0.0], "stale_contract_keyword").await;
        insert_text(&service, "doc1", vec![0.0, 1.0], "").await;

        let response = service
            .text_search(Request::new(bm25_text_search_request(
                "stale_contract_keyword",
                10,
            )))
            .await
            .unwrap()
            .into_inner();

        assert!(response.results.is_empty());
    }

    #[tokio::test]
    async fn test_delete_removes_bm25_document() {
        let (service, _dir) = test_service();
        insert_text(&service, "doc1", vec![1.0, 0.0], "deleted_contract_keyword").await;

        service
            .delete(Request::new(DeleteRequest {
                collection: "test".to_string(),
                id: "doc1".to_string(),
            }))
            .await
            .unwrap();

        let response = service
            .text_search(Request::new(bm25_text_search_request(
                "deleted_contract_keyword",
                10,
            )))
            .await
            .unwrap()
            .into_inner();

        assert!(response.results.is_empty());
    }

    #[tokio::test]
    async fn test_delete_returns_already_deleted_on_second_delete() {
        let (service, _dir) = test_service();
        insert_text(&service, "doc1", vec![1.0, 0.0], "deleted_contract_keyword").await;

        let first = service
            .delete(Request::new(DeleteRequest {
                collection: "test".to_string(),
                id: "doc1".to_string(),
            }))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(first.status, DeleteStatus::Deleted as i32);

        let second = service
            .delete(Request::new(DeleteRequest {
                collection: "test".to_string(),
                id: "doc1".to_string(),
            }))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(second.status, DeleteStatus::AlreadyDeleted as i32);
    }

    fn with_workspace(workspace: &str) -> crate::auth::AuthContext {
        crate::auth::AuthContext {
            workspace_id: workspace.to_string(),
            agent_id: Some("agent-test".to_string()),
            authenticated: true,
            principal_id: None,
            credential_id: None,
            correlation_hint: None,
        }
    }

    #[tokio::test]
    async fn test_workspace_acl_isolates_search_results() {
        let (service, _dir) = test_service();

        let mut req_a = Request::new(InsertRequest {
            collection: "test".to_string(),
            id: "a1".to_string(),
            vector: vec![1.0, 0.0],
            metadata: br#"{"title":"alpha"}"#.to_vec(),
            text: "alpha secret".to_string(),
        });
        req_a.extensions_mut().insert(with_workspace("ws-a"));
        service.insert(req_a).await.unwrap();

        let mut req_b = Request::new(InsertRequest {
            collection: "test".to_string(),
            id: "b1".to_string(),
            vector: vec![0.99, 0.01],
            metadata: br#"{"title":"beta"}"#.to_vec(),
            text: "beta secret".to_string(),
        });
        req_b.extensions_mut().insert(with_workspace("ws-b"));
        service.insert(req_b).await.unwrap();

        let mut search_a = Request::new(SearchRequest {
            collection: "test".to_string(),
            query: vec![1.0, 0.0],
            top_k: 10,
            nprobe: None,
            filter: vec![],
            tag_filter: None,
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
        });
        search_a.extensions_mut().insert(with_workspace("ws-a"));
        let hits_a = service.search(search_a).await.unwrap().into_inner().results;
        assert!(hits_a.iter().any(|h| h.id == "a1"));
        assert!(!hits_a.iter().any(|h| h.id == "b1"));

        let mut search_b = Request::new(SearchRequest {
            collection: "test".to_string(),
            query: vec![1.0, 0.0],
            top_k: 10,
            nprobe: None,
            filter: vec![],
            tag_filter: None,
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
        });
        search_b.extensions_mut().insert(with_workspace("ws-b"));
        let hits_b = service.search(search_b).await.unwrap().into_inner().results;
        assert!(hits_b.iter().any(|h| h.id == "b1"));
        assert!(!hits_b.iter().any(|h| h.id == "a1"));
    }

    #[tokio::test]
    async fn test_workspace_acl_hides_and_protects_point_mutations() {
        let (service, _dir) = test_service();
        let mut insert_a = Request::new(InsertRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
            vector: vec![1.0, 0.0],
            metadata: br#"{"title":"workspace a"}"#.to_vec(),
            text: "workspace a evidence".to_string(),
        });
        insert_a.extensions_mut().insert(with_workspace("ws-a"));
        service.insert(insert_a).await.unwrap();

        let mut get_b = Request::new(GetRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
        });
        get_b.extensions_mut().insert(with_workspace("ws-b"));
        assert_eq!(service.get(get_b).await.unwrap_err().code(), Code::NotFound);

        let mut update_b = Request::new(UpdateRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
            vector: vec![0.0, 1.0],
            metadata: br#"{"title":"workspace b overwrite"}"#.to_vec(),
        });
        update_b.extensions_mut().insert(with_workspace("ws-b"));
        assert_eq!(
            service.update(update_b).await.unwrap_err().code(),
            Code::NotFound
        );

        let mut delete_b = Request::new(DeleteRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
        });
        delete_b.extensions_mut().insert(with_workspace("ws-b"));
        assert_eq!(
            service.delete(delete_b).await.unwrap_err().code(),
            Code::NotFound
        );

        let mut insert_b = Request::new(InsertRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
            vector: vec![0.0, 1.0],
            metadata: br#"{"title":"workspace b collision"}"#.to_vec(),
            text: String::new(),
        });
        insert_b.extensions_mut().insert(with_workspace("ws-b"));
        assert_eq!(
            service.insert(insert_b).await.unwrap_err().code(),
            Code::AlreadyExists
        );

        let mut get_a = Request::new(GetRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
        });
        get_a.extensions_mut().insert(with_workspace("ws-a"));
        let stored = service.get(get_a).await.unwrap().into_inner();
        assert_eq!(stored.vector, vec![1.0, 0.0]);
        assert!(stored.metadata.contains("workspace a"));

        let mut delete_a = Request::new(DeleteRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
        });
        delete_a.extensions_mut().insert(with_workspace("ws-a"));
        assert_eq!(
            service.delete(delete_a).await.unwrap().into_inner().status,
            DeleteStatus::Deleted as i32
        );

        let mut tombstone_delete_b = Request::new(DeleteRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
        });
        tombstone_delete_b
            .extensions_mut()
            .insert(with_workspace("ws-b"));
        assert_eq!(
            service.delete(tombstone_delete_b).await.unwrap_err().code(),
            Code::NotFound
        );

        let mut tombstone_insert_b = Request::new(InsertRequest {
            collection: "test".to_string(),
            id: "private-a".to_string(),
            vector: vec![0.0, 1.0],
            metadata: br#"{"title":"workspace b tombstone collision"}"#.to_vec(),
            text: String::new(),
        });
        tombstone_insert_b
            .extensions_mut()
            .insert(with_workspace("ws-b"));
        assert_eq!(
            service.insert(tombstone_insert_b).await.unwrap_err().code(),
            Code::AlreadyExists
        );
    }

    #[tokio::test]
    async fn test_batch_write_and_search_are_workspace_scoped() {
        let (service, _dir) = test_service();
        for (workspace, id, vector) in [
            ("ws-a", "batch-a", vec![1.0, 0.0]),
            ("ws-b", "batch-b", vec![0.99, 0.01]),
        ] {
            let mut request = Request::new(InsertBatchRequest {
                collection: "test".to_string(),
                vectors: vec![Vector {
                    id: id.to_string(),
                    embedding: vector,
                    metadata: br#"{"kind":"batch"}"#.to_vec(),
                    text: format!("{workspace} batch text"),
                }],
            });
            request.extensions_mut().insert(with_workspace(workspace));
            let response = service.insert_batch(request).await.unwrap().into_inner();
            assert!(response.success);
            assert_eq!(response.inserted_count, 1);
        }

        let mut request = Request::new(SearchBatchRequest {
            collection: "test".to_string(),
            queries: vec![Query {
                vector: vec![1.0, 0.0],
            }],
            top_k: 10,
            nprobe: None,
        });
        request.extensions_mut().insert(with_workspace("ws-a"));
        let hits = service
            .search_batch(request)
            .await
            .unwrap()
            .into_inner()
            .results
            .remove(0)
            .results;
        assert!(hits.iter().any(|hit| hit.id == "batch-a"));
        assert!(!hits.iter().any(|hit| hit.id == "batch-b"));
        let metadata: serde_json::Value = serde_json::from_str(&hits[0].metadata).unwrap();
        assert_eq!(metadata[acl::WORKSPACE_KEY], "ws-a");
    }

    #[tokio::test]
    async fn test_structured_sql_results_are_workspace_scoped() {
        let dir = TempDir::new().unwrap();
        let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
        let id_mapping = Arc::new(IdMapping::new(storage, "test"));
        let index = Arc::new(MockIndex::new(2, 16));
        let sql = Arc::new(SqliteMetadataIndex::in_memory().unwrap());
        let service = AkiDbService::new(index, id_mapping, "test").with_metadata_sql_index(sql);

        for (workspace, id) in [("ws-a", "sql-a"), ("ws-b", "sql-b")] {
            let mut request = Request::new(InsertRequest {
                collection: "test".to_string(),
                id: id.to_string(),
                vector: vec![1.0, 0.0],
                metadata: br#"{"status":"open"}"#.to_vec(),
                text: String::new(),
            });
            request.extensions_mut().insert(with_workspace(workspace));
            service.insert(request).await.unwrap();
        }

        let mut query = bm25_text_search_request("all open records", 10);
        query.retrieval_mode = "structured_sql".to_string();
        query.filter = br#"{"status":"open"}"#.to_vec();
        let mut request = Request::new(query);
        request.extensions_mut().insert(with_workspace("ws-a"));
        let hits = service
            .text_search(request)
            .await
            .unwrap()
            .into_inner()
            .results;
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "sql-a");
    }

    #[tokio::test]
    async fn test_structured_sql_default_workspace_applies_before_candidate_limit() {
        let (service, _dir) = test_service();
        let sql = Arc::new(SqliteMetadataIndex::in_memory().unwrap());
        let service = service.with_metadata_sql_index(sql.clone());
        for (i, (id, metadata)) in [
            ("missing", serde_json::json!({})),
            ("null", serde_json::json!({"workspace_id": null})),
            ("explicit", serde_json::json!({"workspace_id": "default"})),
        ]
        .into_iter()
        .enumerate()
        {
            service
                .id_mapping
                .upsert_with_vector(
                    &VectorId::new(id),
                    InternalId(i as i64 + 1),
                    &[1.0, 0.0],
                    &serde_json::to_vec(&metadata).unwrap(),
                )
                .unwrap();
            sql.upsert_record(&SqlMetadataRecord::new(
                "test",
                id,
                i as i64 + 1,
                metadata,
                0,
                i as u64,
            ))
            .unwrap();
        }
        for i in 0..1_000 {
            sql.upsert_record(&SqlMetadataRecord::new(
                "test",
                format!("other-{i}"),
                i as i64 + 10,
                serde_json::json!({"workspace_id": "other"}),
                0,
                i + 100,
            ))
            .unwrap();
        }
        // An outdated SQL row may pass the SQL scope, so the canonical ACL
        // must still reject it without crowding out the three valid rows.
        service
            .id_mapping
            .upsert_with_vector(
                &VectorId::new("stale"),
                InternalId(2_000),
                &[1.0, 0.0],
                br#"{"workspace_id":"other"}"#,
            )
            .unwrap();
        sql.upsert_record(&SqlMetadataRecord::new(
            "test",
            "stale",
            2_000,
            serde_json::json!({}),
            0,
            2_000,
        ))
        .unwrap();

        let mut query = bm25_text_search_request("records", 3);
        query.retrieval_mode = "structured_sql".to_string();
        let mut request = Request::new(query);
        request.extensions_mut().insert(with_workspace("default"));
        let response = service.text_search(request).await.unwrap().into_inner();
        let hits: Vec<_> = response.results.into_iter().map(|hit| hit.id).collect();
        assert_eq!(hits, ["explicit", "null", "missing"]);
        assert_eq!(response.candidate_limited, Some(false));
    }

    #[tokio::test]
    async fn test_structured_sql_text_tag_applies_before_candidate_limit() {
        use crate::proto::{
            tag_filter::FilterType, tag_value, TagCondition, TagFilter, TagOperator, TagValue,
        };

        let (service, _dir) = test_service();
        let sql = Arc::new(SqliteMetadataIndex::in_memory().unwrap());
        let service = service.with_metadata_sql_index(sql.clone());
        let metadata = serde_json::json!({"workspace_id": "team", "label": "target"});
        service
            .id_mapping
            .upsert_with_vector(
                &VectorId::new("old-match"),
                InternalId(1),
                &[1.0, 0.0],
                &serde_json::to_vec(&metadata).unwrap(),
            )
            .unwrap();
        sql.upsert_record(&SqlMetadataRecord::new(
            "test",
            "old-match",
            1,
            metadata,
            0,
            0,
        ))
        .unwrap();
        for i in 0..1_000 {
            sql.upsert_record(&SqlMetadataRecord::new(
                "test",
                format!("new-{i}"),
                i as i64 + 2,
                serde_json::json!({"workspace_id": "team", "label": "other"}),
                0,
                i + 1,
            ))
            .unwrap();
        }
        let mut query = bm25_text_search_request("records", 1);
        query.retrieval_mode = "structured_sql".to_string();
        query.tag_filter = Some(TagFilter {
            filter_type: Some(FilterType::Condition(TagCondition {
                key: "label".into(),
                value: Some(TagValue {
                    value: Some(tag_value::Value::Text("target".into())),
                }),
                op: TagOperator::TagOpEq as i32,
            })),
        });
        let mut request = Request::new(query);
        request.extensions_mut().insert(with_workspace("team"));
        let response = service.text_search(request).await.unwrap().into_inner();
        let hits: Vec<_> = response.results.into_iter().map(|hit| hit.id).collect();
        assert_eq!(hits, ["old-match"]);
        assert_eq!(response.candidate_limited, Some(false));
    }

    #[tokio::test]
    async fn test_context_pack_uses_provenance_citation() {
        let (service, _dir) = test_service();
        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "citation-chunk".to_string(),
                vector: vec![1.0, 0.0],
                metadata: br#"{
                    "source_uri":"s3://docs/contracts/acme.pdf",
                    "source_version":"sha256:abc",
                    "start_offset":"10",
                    "end_offset":42
                }"#
                .to_vec(),
                text: "citation_marker_unique contract evidence".to_string(),
            }))
            .await
            .unwrap();

        let mut query = bm25_text_search_request("citation_marker_unique", 1);
        query.pack = true;
        query.pack_token_budget = Some(64);
        let response = service
            .text_search(Request::new(query))
            .await
            .unwrap()
            .into_inner();
        assert!(response
            .context_pack
            .contains("[s3://docs/contracts/acme.pdf@sha256:abc#10:42]"));
    }

    #[tokio::test]
    async fn test_score_threshold_excludes_low_scores() {
        let (service, _dir) = test_service();
        insert_text(&service, "high", vec![1.0, 0.0], "high score doc").await;
        insert_text(&service, "low", vec![0.0, 1.0], "orthogonal doc").await;

        let response = service
            .search(Request::new(SearchRequest {
                collection: "test".to_string(),
                query: vec![1.0, 0.0],
                top_k: 10,
                nprobe: None,
                filter: vec![],
                tag_filter: None,
                score_threshold: Some(0.99),
                group_by: String::new(),
                group_size: None,
            }))
            .await
            .unwrap()
            .into_inner();

        assert!(!response.results.is_empty());
        assert!(response.results.iter().all(|r| r.score >= 0.99));
        assert!(response.results.iter().any(|r| r.id == "high"));
        assert!(!response.results.iter().any(|r| r.id == "low"));
    }

    #[tokio::test]
    async fn test_group_by_parent_keeps_one_per_group() {
        let (service, _dir) = test_service();
        for (id, meta) in [
            ("c1", br#"{"parent_id":"p1"}"#.as_slice()),
            ("c2", br#"{"parent_id":"p1"}"#.as_slice()),
            ("c3", br#"{"parent_id":"p2"}"#.as_slice()),
        ] {
            service
                .insert(Request::new(InsertRequest {
                    collection: "test".to_string(),
                    id: id.to_string(),
                    vector: vec![1.0, 0.0],
                    metadata: meta.to_vec(),
                    text: id.to_string(),
                }))
                .await
                .unwrap();
        }

        let response = service
            .search(Request::new(SearchRequest {
                collection: "test".to_string(),
                query: vec![1.0, 0.0],
                top_k: 10,
                nprobe: None,
                filter: vec![],
                tag_filter: None,
                score_threshold: None,
                group_by: "parent_id".to_string(),
                group_size: Some(1),
            }))
            .await
            .unwrap()
            .into_inner();

        let mut parents = std::collections::HashSet::new();
        for r in &response.results {
            let v: serde_json::Value = serde_json::from_str(&r.metadata).unwrap();
            let p = v["parent_id"].as_str().unwrap().to_string();
            assert!(
                parents.insert(p),
                "duplicate parent in results: {:?}",
                response.results
            );
        }
        assert!(response.results.len() <= 2);
        assert!(!response.results.is_empty());
    }

    #[tokio::test]
    async fn test_collection_lifecycle_apis() {
        let (service, _dir) = test_service();
        service.seed_collection_schema(2, "cosine", "f32", "test-model");

        let created = service
            .create_collection(Request::new(crate::proto::CreateCollectionRequest {
                name: "extra".to_string(),
                dimensions: 2,
                metric: "cosine".to_string(),
                embedding_model_id: "m".to_string(),
                vector_precision: "f32".to_string(),
                chunk_strategy: "code".to_string(),
            }))
            .await
            .unwrap()
            .into_inner();
        assert!(created.success);

        let listed = service
            .list_collections(Request::new(crate::proto::ListCollectionsRequest {}))
            .await
            .unwrap()
            .into_inner();
        assert!(listed.collections.iter().any(|c| c.name == "extra"));
        assert!(listed.collections.iter().any(|c| c.name == "test"));

        let got = service
            .get_collection(Request::new(crate::proto::GetCollectionRequest {
                name: "extra".to_string(),
            }))
            .await
            .unwrap()
            .into_inner();
        assert!(got.found);
        assert_eq!(got.collection.as_ref().unwrap().chunk_strategy, "code");

        let dropped = service
            .drop_collection(Request::new(crate::proto::DropCollectionRequest {
                name: "extra".to_string(),
            }))
            .await
            .unwrap()
            .into_inner();
        assert!(dropped.success);
    }

    struct FixedEmbedder;

    impl EmbeddingProvider for FixedEmbedder {
        fn embed_text(&self, _text: &str) -> std::result::Result<Vec<f32>, String> {
            Ok(vec![1.0, 0.0])
        }

        fn embedding_dimensions(&self) -> usize {
            2
        }
    }

    #[tokio::test]
    async fn test_graph_hybrid_expands_related_edges() {
        let dir = TempDir::new().unwrap();
        let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
        let id_mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
        let index = Arc::new(MockIndex::new(2, 16));
        let graph = Arc::new(akidb_graph::NativeGraphIndex::new(storage));
        let service = AkiDbService::new(index, id_mapping, "test")
            .with_graph_index(graph)
            .with_embedding_provider(Arc::new(FixedEmbedder));

        // Seed BM25+dense match with a calls edge to an orthogonal non-matching target.
        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "fn_seed".to_string(),
                vector: vec![1.0, 0.0],
                metadata: br#"{"calls":["fn_hidden"]}"#.to_vec(),
                text: "seed_marker_token_alpha unique_body".to_string(),
            }))
            .await
            .unwrap();
        service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: "fn_hidden".to_string(),
                // Orthogonal dense (cosine 0) + no lexical overlap → not base-retrievable.
                vector: vec![0.0, 1.0],
                metadata: br#"{"symbol":"Hidden"}"#.to_vec(),
                text: "zzzz_unrelated_body_no_overlap_xyz".to_string(),
            }))
            .await
            .unwrap();

        let query = "seed_marker_token_alpha";

        // Control 1: BM25-only misses hidden.
        let mut bm25 = bm25_text_search_request(query, 10);
        bm25.retrieval_mode = "bm25".to_string();
        let bm25_hits = service
            .text_search(Request::new(bm25))
            .await
            .unwrap()
            .into_inner()
            .results;
        assert!(bm25_hits.iter().any(|r| r.id == "fn_seed"));
        assert!(
            !bm25_hits.iter().any(|r| r.id == "fn_hidden"),
            "BM25 alone must miss fn_hidden, got {:?}",
            bm25_hits.iter().map(|r| &r.id).collect::<Vec<_>>()
        );

        // Control 2: hybrid dense+lexical WITHOUT graph must still miss hidden
        // (zero-cosine dense hits are dropped before RRF fusion).
        let mut hybrid = bm25_text_search_request(query, 10);
        hybrid.retrieval_mode = "hybrid".to_string();
        hybrid.hybrid = true;
        let hybrid_hits = service
            .text_search(Request::new(hybrid))
            .await
            .unwrap()
            .into_inner()
            .results;
        assert!(hybrid_hits.iter().any(|r| r.id == "fn_seed"));
        assert!(
            !hybrid_hits.iter().any(|r| r.id == "fn_hidden"),
            "hybrid without graph must miss fn_hidden (proves edge path is required), got {:?}",
            hybrid_hits.iter().map(|r| &r.id).collect::<Vec<_>>()
        );

        // Positive: graph_hybrid expands seed → fn_hidden only via the calls edge.
        let mut graph_req = bm25_text_search_request(query, 10);
        graph_req.retrieval_mode = "graph_hybrid".to_string();
        graph_req.hybrid = true;
        let graph_hits = service
            .text_search(Request::new(graph_req))
            .await
            .unwrap()
            .into_inner()
            .results;
        let ids: Vec<_> = graph_hits.iter().map(|r| r.id.as_str()).collect();
        assert!(
            ids.contains(&"fn_hidden"),
            "graph_hybrid must expand calls edge to fn_hidden, got {ids:?}"
        );

        // Also prove pure graph mode (lexical-only + expand, no dense).
        let mut graph_only = bm25_text_search_request(query, 10);
        graph_only.retrieval_mode = "graph".to_string();
        let graph_only_hits = service
            .text_search(Request::new(graph_only))
            .await
            .unwrap()
            .into_inner()
            .results;
        assert!(
            graph_only_hits.iter().any(|r| r.id == "fn_hidden"),
            "graph mode must expand calls edge to fn_hidden, got {:?}",
            graph_only_hits.iter().map(|r| &r.id).collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn test_graph_projection_is_workspace_scoped_replaced_and_rebuildable() {
        let dir = TempDir::new().unwrap();
        let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
        let id_mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
        let index = Arc::new(MockIndex::new(2, 16));
        let graph = Arc::new(akidb_graph::NativeGraphIndex::new(storage));
        let service = AkiDbService::new(index, id_mapping, "test").with_graph_index(graph.clone());

        for (workspace, id) in [("ws-a", "chunk-a"), ("ws-b", "chunk-b")] {
            let mut request = Request::new(InsertRequest {
                collection: "test".to_string(),
                id: id.to_string(),
                vector: vec![1.0, 0.0],
                metadata: format!(
                    r#"{{
                        "document_id":"shared-document",
                        "file":"shared.pdf",
                        "source_uri":"s3://docs/{workspace}/shared.pdf",
                        "source_version":"v1",
                        "extraction_method":"deterministic",
                        "pipeline_version":"test"
                    }}"#
                )
                .into_bytes(),
                text: format!("{workspace} evidence"),
            });
            request.extensions_mut().insert(with_workspace(workspace));
            service.insert(request).await.unwrap();
        }

        let document_a = GraphNodeId::scoped("ws-a", "document:shared-document");
        let document_b = GraphNodeId::scoped("ws-b", "document:shared-document");
        let related_a = graph.related_chunks(&document_a, 10).unwrap();
        let related_b = graph.related_chunks(&document_b, 10).unwrap();
        assert_eq!(related_a.len(), 1);
        assert_eq!(related_a[0].vector_id.as_str(), "chunk-a");
        assert_eq!(related_b.len(), 1);
        assert_eq!(related_b[0].vector_id.as_str(), "chunk-b");

        let evidence_edge = graph
            .neighbors(
                akidb_graph::NeighborRequest::new(document_a.clone())
                    .with_direction(akidb_graph::Direction::Out),
            )
            .unwrap()
            .remove(0)
            .edge;
        assert_eq!(evidence_edge.properties["workspace_id"], "ws-a");
        assert_eq!(evidence_edge.properties["evidence_chunk_id"], "chunk-a");
        assert_eq!(
            evidence_edge.properties["extraction_method"],
            "deterministic"
        );

        let retry_document = GraphNodeId::scoped("ws-a", "document:retry-document");
        service
            .index_graph_chunk(
                &VectorId::new("chunk-a"),
                br#"{
                    "workspace_id":"ws-a",
                    "document_id":"retry-document",
                    "file":"shared.pdf",
                    "source_uri":"s3://docs/ws-a/shared.pdf",
                    "source_version":"retry",
                    "extraction_method":"deterministic",
                    "pipeline_version":"test"
                }"#,
                None,
            )
            .unwrap();
        assert!(graph.related_chunks(&document_a, 10).unwrap().is_empty());
        assert_eq!(
            graph.related_chunks(&retry_document, 10).unwrap()[0]
                .vector_id
                .as_str(),
            "chunk-a"
        );

        let mut update = Request::new(UpdateRequest {
            collection: "test".to_string(),
            id: "chunk-a".to_string(),
            vector: vec![0.9, 0.1],
            metadata: br#"{
                "document_id":"replacement-document",
                "file":"shared.pdf",
                "source_uri":"s3://docs/ws-a/shared.pdf",
                "source_version":"v2",
                "extraction_method":"deterministic",
                "pipeline_version":"test"
            }"#
            .to_vec(),
        });
        update.extensions_mut().insert(with_workspace("ws-a"));
        service.update(update).await.unwrap();

        assert!(graph.related_chunks(&document_a, 10).unwrap().is_empty());
        assert!(graph
            .related_chunks(&retry_document, 10)
            .unwrap()
            .is_empty());
        let replacement = GraphNodeId::scoped("ws-a", "document:replacement-document");
        assert_eq!(
            graph.related_chunks(&replacement, 10).unwrap()[0]
                .vector_id
                .as_str(),
            "chunk-a"
        );
        assert_eq!(
            graph.related_chunks(&document_b, 10).unwrap()[0]
                .vector_id
                .as_str(),
            "chunk-b"
        );

        graph
            .delete_node(&GraphNodeId::scoped("ws-a", "chunk:chunk-a"))
            .unwrap();
        assert!(graph.related_chunks(&replacement, 10).unwrap().is_empty());
        assert_eq!(service.rebuild_graph_index().unwrap(), 2);
        assert_eq!(
            graph.related_chunks(&replacement, 10).unwrap()[0]
                .vector_id
                .as_str(),
            "chunk-a"
        );
        assert_eq!(
            graph.related_chunks(&document_b, 10).unwrap()[0]
                .vector_id
                .as_str(),
            "chunk-b"
        );
    }

    #[tokio::test]
    async fn insert_rejects_soft_deleted_id_before_index_mutation() {
        let (service, _dir) = test_service();
        let id = "reuse-me";
        insert_text(&service, id, vec![1.0, 0.0], "hello").await;

        let delete_resp = service
            .delete(Request::new(DeleteRequest {
                collection: "test".to_string(),
                id: id.to_string(),
            }))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(delete_resp.status, DeleteStatus::Deleted as i32);
        assert!(service.id_mapping.is_deleted(&VectorId::new(id)).unwrap());

        let err = service
            .insert(Request::new(InsertRequest {
                collection: "test".to_string(),
                id: id.to_string(),
                vector: vec![0.0, 1.0],
                metadata: br#"{"source":"unit-test"}"#.to_vec(),
                text: "should not insert".to_string(),
            }))
            .await
            .expect_err("soft-deleted id must be rejected");
        assert_eq!(err.code(), Code::FailedPrecondition);
        assert!(
            err.message().contains("reuse") || err.message().contains("soft-deleted"),
            "unexpected message: {}",
            err.message()
        );
        // Storage still owns the soft-delete; active lookup must stay empty.
        assert!(service.id_mapping.is_deleted(&VectorId::new(id)).unwrap());
        assert!(service
            .id_mapping
            .get_internal_id(&VectorId::new(id))
            .unwrap()
            .is_none());
    }
}
