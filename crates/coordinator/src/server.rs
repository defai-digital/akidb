//! AkiDB Coordinator Server
//!
//! This binary runs the coordinator service that fans out searches
//! to all shard nodes and merges results.

use crate::{
    coordinator_metrics, export_metrics, BackpressureConfig, BackpressureController,
    ConsistencyTracker, FanoutExecutor, FanoutSearchOptions, ShardInfo, ShardRouter,
};
use akidb_proto::akidb_server::{Akidb, AkidbServer};
use akidb_proto::{
    ClusterMetrics, CollectionInfo, CoordinatorNode, CreateCollectionRequest,
    CreateCollectionResponse, DeleteRequest, DeleteResponse, DropCollectionRequest,
    DropCollectionResponse, GetClusterStateRequest, GetClusterStateResponse, GetCollectionRequest,
    GetCollectionResponse, GetRequest, GetResponse, HealthRequest, HealthResponse,
    InsertBatchRequest, InsertBatchResponse, InsertRequest, InsertResponse, ListCollectionsRequest,
    ListCollectionsResponse, NodeStatus, SearchBatchRequest, SearchBatchResponse, SearchRequest,
    SearchResponse, SearchResult as ProtoSearchResult, ShardNode, TextSearchRequest, UpdateRequest,
    UpdateResponse, Vector, VisibilityInfo,
};
use http_body_util::Full;
use hyper::body::Bytes;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request as HyperRequest, Response as HyperResponse};
use hyper_util::rt::TokioIo;
use std::collections::BTreeMap;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio::sync::RwLock;
use tonic::{transport::Server, Request, Response, Status};
use tracing::{debug, info, warn, Level};
use tracing_subscriber::FmtSubscriber;

/// AkiDB Coordinator Server
#[derive(clap::Args, Debug)]
pub struct Args {
    /// gRPC listen address
    ///
    /// Loopback by default. The coordinator forwards shard requests without
    /// authenticating the caller and without TLS, so binding a reachable
    /// interface is an explicit operator decision (Ansible passes `--listen`,
    /// Docker sets `AKIDB_COORDINATOR_LISTEN_ADDR`).
    #[arg(
        short,
        long,
        default_value = "127.0.0.1:50050",
        env = "AKIDB_COORDINATOR_LISTEN_ADDR"
    )]
    pub listen: String,

    /// Shard addresses (comma-separated)
    #[arg(
        short,
        long,
        default_value = "127.0.0.1:50051",
        env = "AKIDB_SHARD_ADDRS"
    )]
    pub shards: String,

    /// Search timeout in milliseconds
    #[arg(short, long, default_value = "5000")]
    pub timeout: u64,

    /// Log level
    #[arg(long, default_value = "info")]
    pub log_level: String,

    /// Connection pool size per shard
    #[arg(short = 'p', long, default_value = "4")]
    pub pool_size: usize,

    /// Metrics HTTP port (0 to disable)
    #[arg(
        short = 'm',
        long,
        default_value = "9090",
        env = "AKIDB_COORDINATOR_METRICS_PORT"
    )]
    pub metrics_port: u16,

    /// Metrics HTTP bind address
    #[arg(
        long,
        default_value = "127.0.0.1",
        env = "AKIDB_COORDINATOR_METRICS_HOST"
    )]
    pub metrics_host: IpAddr,

    /// Maximum concurrent requests (backpressure)
    #[arg(long, default_value = "1000")]
    pub max_concurrent: usize,

    /// Rate limit (requests per second, 0 = unlimited)
    #[arg(long, default_value = "0")]
    pub rate_limit: u64,

    /// Maximum queue depth for waiting requests
    #[arg(long, default_value = "5000")]
    pub max_queue_depth: usize,

    /// Peer coordinator addresses (comma-separated host:port), excluding self.
    /// Used for GetClusterState membership and HA inventory visibility.
    #[arg(long, default_value = "", env = "AKIDB_COORD_PEERS")]
    pub peers: String,

    /// HA role for side-effect ownership (future compaction, admin tasks).
    /// `auto` elects the lexicographically smallest address among self+peers.
    /// Search/insert fan-out is always active on every coordinator.
    #[arg(
        long,
        default_value = "auto",
        env = "AKIDB_COORD_ROLE",
        value_parser = ["auto", "primary", "secondary"]
    )]
    pub coord_role: String,

    /// Advertise address reported in cluster state (defaults to --listen).
    /// Set when the process binds a different address than clients use.
    #[arg(long, default_value = "", env = "AKIDB_COORD_ADVERTISE_ADDR")]
    pub advertise: String,
}

/// HA role for coordinator side-effect ownership.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CoordRole {
    /// Leader is the lexicographically smallest address among self + peers.
    #[default]
    Auto,
    /// This process owns side effects (and reports is_leader=true).
    Primary,
    /// This process serves queries only; does not own side effects.
    Secondary,
}

impl CoordRole {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "auto" => Ok(Self::Auto),
            "primary" => Ok(Self::Primary),
            "secondary" => Ok(Self::Secondary),
            other => Err(format!(
                "unsupported coord role '{other}' (expected auto, primary, or secondary)"
            )),
        }
    }
}

/// Parse a comma-separated host:port list, dropping empties and normalizing trim.
pub fn parse_address_list(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

/// Normalize endpoint lists used for multi-coordinator membership and shards.
///
/// Sorting + dedup keeps consistent-hash `shard-N` ids identical across active-
/// active coordinators even when CLI/env order differs.
pub fn normalize_endpoint_list(raw: &str) -> Vec<String> {
    let mut addrs = parse_address_list(raw);
    addrs.sort();
    addrs.dedup();
    addrs
}

/// Stable coordinator node id derived from an advertise address.
pub fn coordinator_node_id(address: &str) -> String {
    format!("coord-{}", address.replace([':', '.'], "-"))
}

/// Canonical HA leader advertise address among self + peers.
///
/// Always the lexicographically smallest distinct address so every coordinator
/// that shares the same membership set agrees on who owns side effects.
pub fn canonical_leader_address(local: &str, peers: &[String]) -> String {
    let mut all: Vec<&str> = peers
        .iter()
        .map(String::as_str)
        .filter(|p| !p.is_empty() && *p != local)
        .collect();
    if !local.is_empty() {
        all.push(local);
    }
    all.into_iter().min().unwrap_or(local).to_string()
}

/// Resolve reported leader address for cluster state.
///
/// - `primary`: this process is the reported leader (operator override).
/// - `secondary` / `auto`: lexicographically smallest among self + peers.
pub fn resolve_leader_address(role: CoordRole, local: &str, peers: &[String]) -> String {
    match role {
        CoordRole::Primary => local.to_string(),
        CoordRole::Secondary | CoordRole::Auto => canonical_leader_address(local, peers),
    }
}

/// Whether this process should own HA side effects.
///
/// - `primary`: always true (even if not the canonical min — warn at startup).
/// - `secondary`: always false (never owns side effects, even if alone).
/// - `auto`: true only when this process is the canonical leader.
pub fn resolve_is_leader(role: CoordRole, local: &str, peers: &[String]) -> bool {
    match role {
        CoordRole::Primary => true,
        CoordRole::Secondary => false,
        CoordRole::Auto => canonical_leader_address(local, peers) == local,
    }
}

/// Coordinator gRPC service
pub struct CoordinatorService {
    fanout: Arc<FanoutExecutor>,
    router: Arc<RwLock<ShardRouter>>,
    /// Tracks recent writes for read-your-writes consistency
    /// (local to this process; not shared across active-active coordinators).
    consistency: Arc<ConsistencyTracker>,
    /// Backpressure controller for rate limiting and load shedding
    backpressure: Arc<BackpressureController>,
    /// Local coordinator advertise address
    local_address: String,
    /// Local coordinator ID
    local_id: String,
    /// Peer coordinator advertise addresses (static membership)
    peer_addresses: Vec<String>,
    /// Whether this process owns HA side effects
    is_leader: bool,
    /// Resolved leader node id
    leader_id: String,
}

impl CoordinatorService {
    pub fn new(
        shards: Vec<ShardInfo>,
        timeout: Duration,
        pool_size: usize,
        backpressure_config: BackpressureConfig,
        local_address: String,
    ) -> Self {
        Self::with_ha(
            shards,
            timeout,
            pool_size,
            backpressure_config,
            local_address,
            Vec::new(),
            CoordRole::Auto,
        )
    }

    /// Build a coordinator with static multi-coordinator HA membership.
    pub fn with_ha(
        shards: Vec<ShardInfo>,
        timeout: Duration,
        pool_size: usize,
        backpressure_config: BackpressureConfig,
        local_address: String,
        peer_addresses: Vec<String>,
        role: CoordRole,
    ) -> Self {
        let router = Arc::new(RwLock::new(ShardRouter::new(shards)));
        let fanout = Arc::new(FanoutExecutor::with_pool_size(
            router.clone(),
            timeout,
            pool_size,
        ));
        let consistency = Arc::new(ConsistencyTracker::new());
        let backpressure = Arc::new(BackpressureController::with_config(backpressure_config));
        let local_id = coordinator_node_id(&local_address);
        let mut peers: Vec<String> = peer_addresses
            .into_iter()
            .filter(|p| p != &local_address && !p.is_empty())
            .collect();
        peers.sort();
        peers.dedup();
        let leader_address = resolve_leader_address(role, &local_address, &peers);
        let is_leader = resolve_is_leader(role, &local_address, &peers);
        let leader_id = coordinator_node_id(&leader_address);

        Self {
            fanout,
            router,
            consistency,
            backpressure,
            local_address,
            local_id,
            peer_addresses: peers,
            is_leader,
            leader_id,
        }
    }

    /// Whether this coordinator owns side-effect scheduling (compaction, etc.).
    pub fn is_leader(&self) -> bool {
        self.is_leader
    }

    /// Static peer coordinator addresses.
    pub fn peer_addresses(&self) -> &[String] {
        &self.peer_addresses
    }

    /// Resolved HA leader node id.
    pub fn leader_id(&self) -> &str {
        &self.leader_id
    }

    /// Advertise address for this coordinator.
    pub fn local_address(&self) -> &str {
        &self.local_address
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

    fn validate_request_collection(collection: &str) -> Result<(), Status> {
        if collection.is_empty() {
            return Err(Status::invalid_argument("collection cannot be empty"));
        }
        Ok(())
    }

    async fn aggregate_collections(&self) -> Result<Vec<CollectionInfo>, Status> {
        let shards = self.router.read().await.all_shards().to_vec();
        if shards.is_empty() {
            return Err(Status::unavailable("No shards available"));
        }

        let mut merged: BTreeMap<String, CollectionInfo> = BTreeMap::new();
        for shard in shards {
            let mut client = self
                .fanout
                .get_shard_client(&shard.address)
                .await
                .map_err(|_| Status::unavailable("Failed to connect to a shard"))?;
            let response = client
                .list_collections(ListCollectionsRequest {})
                .await
                .map_err(|_| Status::unavailable("A shard collection inventory is unavailable"))?
                .into_inner();
            for collection in response.collections {
                match merged.get_mut(&collection.name) {
                    Some(existing) => {
                        if existing.dimensions != collection.dimensions
                            || existing.metric != collection.metric
                            || existing.embedding_model_id != collection.embedding_model_id
                            || existing.vector_precision != collection.vector_precision
                            || existing.chunk_strategy != collection.chunk_strategy
                        {
                            return Err(Status::failed_precondition(
                                "collection schemas differ across shards",
                            ));
                        }
                        existing.vector_count = existing
                            .vector_count
                            .saturating_add(collection.vector_count);
                    }
                    None => {
                        merged.insert(collection.name.clone(), collection);
                    }
                }
            }
        }
        Ok(merged.into_values().collect())
    }

    fn validate_vector_id(id: &str) -> Result<(), Status> {
        if id.is_empty() {
            return Err(Status::invalid_argument("Vector ID cannot be empty"));
        }
        if id.len() > 1024 {
            return Err(Status::invalid_argument(
                "Vector ID exceeds maximum length of 1024",
            ));
        }
        Ok(())
    }

    fn validate_vector_payload(id: &str, vector: &[f32]) -> Result<(), Status> {
        Self::validate_vector_id(id)?;
        if vector.iter().any(|v| v.is_nan() || v.is_infinite()) {
            return Err(Status::invalid_argument(
                "Vector contains NaN or Infinity values",
            ));
        }
        if vector.is_empty() {
            return Err(Status::invalid_argument("Vector cannot be empty"));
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

    fn validate_unique_batch_ids(vectors: &[Vector]) -> Result<(), Status> {
        let mut seen = std::collections::HashSet::with_capacity(vectors.len());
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

    fn search_result_metadata(metadata: Option<serde_json::Value>) -> String {
        metadata.map(|value| value.to_string()).unwrap_or_default()
    }

    /// Post-merge score cut + group_by (Phase C knobs survive multi-shard path).
    fn apply_score_and_group(
        results: Vec<ProtoSearchResult>,
        top_k: usize,
        score_threshold: Option<f32>,
        group_by: &str,
        group_size: Option<u32>,
    ) -> Vec<ProtoSearchResult> {
        let mut filtered: Vec<ProtoSearchResult> = match score_threshold {
            Some(min) if min.is_finite() => results
                .into_iter()
                .filter(|r| r.score.is_finite() && r.score >= min)
                .collect(),
            _ => results,
        };
        let key = group_by.trim();
        if key.is_empty() {
            return filtered.into_iter().take(top_k).collect();
        }
        let per_group = group_size.unwrap_or(1).max(1) as usize;
        let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        let mut out = Vec::new();
        for r in filtered.drain(..) {
            let group_val = {
                if r.metadata.is_empty() {
                    String::new()
                } else if let Ok(v) = serde_json::from_str::<serde_json::Value>(&r.metadata) {
                    match v.get(key) {
                        Some(serde_json::Value::String(s)) => s.clone(),
                        Some(serde_json::Value::Number(n)) => n.to_string(),
                        Some(other) => other.to_string(),
                        None => String::new(),
                    }
                } else {
                    String::new()
                }
            };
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

    fn accumulate_shard_insert_response(
        vector_ids: &[String],
        response: InsertBatchResponse,
        total_inserted: &mut u32,
        all_failed_ids: &mut Vec<String>,
    ) {
        let input_ids: std::collections::HashSet<&str> =
            vector_ids.iter().map(String::as_str).collect();
        let mut failed_seen = std::collections::HashSet::with_capacity(response.failed_ids.len());
        let failed_ids_valid = response
            .failed_ids
            .iter()
            .all(|id| input_ids.contains(id.as_str()) && failed_seen.insert(id.as_str()));
        let counts_valid =
            response.inserted_count as usize + response.failed_ids.len() == vector_ids.len();

        if !failed_ids_valid || !counts_valid {
            warn!(
                inserted_count = response.inserted_count,
                failed_count = response.failed_ids.len(),
                expected_count = vector_ids.len(),
                failed_ids = ?response.failed_ids,
                "Shard batch insert returned inconsistent accounting; marking shard batch failed"
            );
            all_failed_ids.extend(vector_ids.iter().cloned());
            return;
        }

        *total_inserted += response.inserted_count;
        all_failed_ids.extend(response.failed_ids);
    }

    /// Fan out one already-validated search.
    ///
    /// Backpressure is acquired by the caller so a batch can hold a single slot
    /// across all of its queries instead of one per query.
    async fn search_inner(
        &self,
        req: SearchRequest,
        start: Instant,
    ) -> Result<Response<SearchResponse>, Status> {
        // Fan-out search to all shards (forward Phase C knobs).
        let result = self
            .fanout
            .search(
                &req.collection,
                &req.query,
                req.top_k as usize,
                FanoutSearchOptions {
                    nprobe: req.nprobe,
                    filter: req.filter.clone(),
                    tag_filter: req.tag_filter.clone(),
                    score_threshold: req.score_threshold,
                    group_by: req.group_by.clone(),
                    group_size: req.group_size,
                },
            )
            .await
            .map_err(|e| {
                coordinator_metrics().record_request("search", "error");
                Status::internal(format!("Fan-out search failed: {}", e))
            })?;

        let latency_secs = start.elapsed().as_secs_f64();
        let latency_us = (latency_secs * 1_000_000.0) as u64;

        // No shard answered and at least one rejected the request outright: the
        // request itself is wrong (bad vector length, unparsable filter, ...).
        // Returning the shard's status beats an empty page that looks complete.
        if let Some((code, message)) = result.sole_rejection() {
            coordinator_metrics().record_request("search", "error");
            return Err(Status::new(code, message));
        }

        // Extract values before consuming
        let partial = result.is_partial();
        let coverage = result.coverage();
        let responding_count = result.responding_shards.len();
        let missing_shards = result.missing_shards;

        // Record metrics
        coordinator_metrics().record_fanout(
            latency_secs,
            coverage as f64,
            responding_count,
            partial,
        );
        coordinator_metrics().record_request("search", "success");

        // Convert results to proto format, then re-apply knobs after merge so
        // multi-shard fanout cannot bypass threshold/group semantics.
        let mut results: Vec<ProtoSearchResult> = result
            .results
            .into_iter()
            .map(|r| ProtoSearchResult {
                id: r.id.as_str().to_string(),
                score: r.score,
                metadata: Self::search_result_metadata(r.metadata),
            })
            .collect();
        results = Self::apply_score_and_group(
            results,
            req.top_k as usize,
            req.score_threshold,
            &req.group_by,
            req.group_size,
        );
        // Re-narrow after the merge cut: a capped short shard plus a full-page
        // shard still fills the client page, so the OR-aggregated fan-out flag
        // must be conditioned on the merged page to keep the "underfilled"
        // contract of the response field.
        let candidate_limited = if results.len() >= req.top_k as usize {
            Some(false)
        } else {
            result.candidate_limited
        };

        Ok(Response::new(SearchResponse {
            results,
            partial,
            missing_shards,
            coverage,
            latency_us,
            within_slo: latency_us < 10_000, // 10ms SLO
            degraded_mode: partial,
            context_pack: String::new(),
            serving_generation: None,
            context_pack_v1: None,
            diagnostics: None,
            candidate_limited,
        }))
    }
}

#[tonic::async_trait]
impl Akidb for CoordinatorService {
    async fn replace_document(
        &self,
        _request: Request<akidb_proto::ReplaceDocumentRequest>,
    ) -> Result<Response<akidb_proto::ReplaceDocumentResponse>, Status> {
        Err(Status::failed_precondition(
            "document operations require a mutable standalone shard",
        ))
    }
    async fn get_document(
        &self,
        _request: Request<akidb_proto::GetDocumentRequest>,
    ) -> Result<Response<akidb_proto::GetDocumentResponse>, Status> {
        Err(Status::failed_precondition(
            "document operations require a mutable standalone shard",
        ))
    }

    async fn insert(
        &self,
        request: Request<InsertRequest>,
    ) -> Result<Response<InsertResponse>, Status> {
        // Route insert to the appropriate shard based on vector ID
        let req = request.into_inner();
        Self::validate_request_collection(&req.collection)?;
        Self::validate_vector_payload(&req.id, &req.vector)?;
        let router = self.router.read().await;

        let shard = router
            .route(&akidb_common::VectorId::new(&req.id))
            .ok_or_else(|| Status::unavailable("No shards available"))?;
        let shard_id = shard.id.clone();
        let shard_address = shard.address.clone();
        drop(router);

        // FIX BUG-HUNT-401: Use connection pool instead of creating new TCP connection per request
        // Previously created new connections which caused connection exhaustion under load
        let mut client = self
            .fanout
            .get_shard_client(&shard_address)
            .await
            .map_err(|e| Status::unavailable(format!("Failed to get shard client: {}", e)))?;

        let id_clone = req.id.clone();
        let response = client
            .insert(InsertRequest {
                collection: req.collection,
                id: req.id,
                vector: req.vector,
                metadata: req.metadata,
                text: req.text,
            })
            .await
            .map_err(|status| {
                // Preserve the shard's status: an application error (wrong
                // dimension, invalid metadata, ACL denial) is the caller's own
                // error, and reporting it as INTERNAL makes a 4xx-class mistake
                // look like a server fault. Transport failures keep their own
                // code (typically UNAVAILABLE).
                Status::new(status.code(), format!("Shard insert failed: {status}"))
            })?;

        // Record write for consistency tracking AFTER successful write
        // This ensures we don't have stale entries if the write fails
        self.consistency.record_write(&id_clone, &shard_id);
        self.consistency.confirm_write(&id_clone);
        coordinator_metrics().record_request("insert", "success");

        Ok(response)
    }

    async fn search(
        &self,
        request: Request<SearchRequest>,
    ) -> Result<Response<SearchResponse>, Status> {
        let req = request.into_inner();
        let start = Instant::now();

        Self::validate_request_collection(&req.collection)?;
        Self::validate_search_controls(req.top_k, req.nprobe)?;
        Self::validate_query_vector(&req.query)?;

        // Apply backpressure
        let _guard = self.backpressure.try_acquire().await.map_err(|e| {
            coordinator_metrics().record_request("search", "rejected");
            Status::resource_exhausted(format!("Backpressure: {}", e))
        })?;

        self.search_inner(req, start).await
    }

    async fn delete(
        &self,
        request: Request<DeleteRequest>,
    ) -> Result<Response<DeleteResponse>, Status> {
        let req = request.into_inner();
        let start = Instant::now();

        Self::validate_request_collection(&req.collection)?;
        Self::validate_vector_id(&req.id)?;
        // Broadcast delete to all shards to ensure consistency
        let result = self
            .fanout
            .broadcast_delete(&req.collection, &req.id)
            .await
            .map_err(|e| {
                coordinator_metrics().record_request("delete", "error");
                Status::internal(format!("Broadcast delete failed: {}", e))
            })?;

        // FIX BUG-HUNT-501: Record delete AFTER successful broadcast, not before
        // Previously, record_delete was called before broadcast. If broadcast failed,
        // the consistency tracker already lost the entry, causing read-your-writes
        // violation where deleted vectors could reappear in subsequent reads.
        self.consistency.record_delete(&req.id);

        let latency_secs = start.elapsed().as_secs_f64();
        // A delete that never reached a shard is not a completed delete: the
        // vector can still be served from the skipped shard, so the caller must
        // not be told the delete succeeded.
        let complete = result.is_complete();
        if !complete {
            warn!(
                id = %req.id,
                failed_shards = ?result.failed_shards,
                "Broadcast delete did not reach every shard"
            );
        }
        coordinator_metrics()
            .record_request("delete", if complete { "success" } else { "partial" });

        debug!(
            "Delete {} completed in {:.2}ms: status={:?}, found_on={:?}",
            req.id,
            latency_secs * 1000.0,
            result.status,
            result.found_on_shard
        );

        Ok(Response::new(DeleteResponse {
            success: complete,
            id: req.id,
            status: result.status as i32,
            visibility: "immediate".to_string(),
        }))
    }

    async fn update(
        &self,
        request: Request<UpdateRequest>,
    ) -> Result<Response<UpdateResponse>, Status> {
        let req = request.into_inner();
        let start = Instant::now();
        let id_clone = req.id.clone();
        Self::validate_request_collection(&req.collection)?;
        Self::validate_vector_payload(&req.id, &req.vector)?;

        // Broadcast update: delete from all shards, then insert to correct shard
        let result = self
            .fanout
            .broadcast_update(&req.collection, &req.id, req.vector, req.metadata)
            .await
            .map_err(|e| {
                coordinator_metrics().record_request("update", "error");
                Status::internal(format!("Broadcast update failed: {}", e))
            })?;

        // FIX BUG-HUNT-502: Add consistency tracking for update operations
        // Previously, update had no consistency tracking while insert and delete did.
        // This caused read-your-writes failures after updates - clients would see
        // stale data when reading immediately after updating.
        self.consistency
            .record_write(&id_clone, &result.target_shard);
        self.consistency.confirm_write(&id_clone);

        let latency_secs = start.elapsed().as_secs_f64();
        // The insert made the new vector durable on the target shard, but the
        // cleanup delete of older copies is what makes it cluster-wide. If that
        // phase never reached a shard, the old copy is still served there and
        // can win a search by score, so the update is not complete.
        let cleanup_complete = result.delete_result.is_complete();
        let success = result.update_success && cleanup_complete;
        if result.update_success && !cleanup_complete {
            warn!(
                id = %req.id,
                failed_shards = ?result.delete_result.failed_shards,
                "Update cleanup delete did not reach every shard"
            );
        }
        coordinator_metrics().record_request("update", if success { "success" } else { "partial" });

        debug!(
            "Update {} completed in {:.2}ms: success={}, target_shard={}",
            req.id,
            latency_secs * 1000.0,
            result.update_success,
            result.target_shard
        );

        let status = result.reported_status();

        Ok(Response::new(UpdateResponse {
            success,
            id: req.id,
            status: status as i32,
            visibility: Some(VisibilityInfo {
                delete_visibility: "immediate".to_string(),
                insert_visibility: "within_100ms".to_string(),
            }),
        }))
    }

    async fn get(&self, request: Request<GetRequest>) -> Result<Response<GetResponse>, Status> {
        let req = request.into_inner();
        Self::validate_request_collection(&req.collection)?;
        Self::validate_vector_id(&req.id)?;

        // Check if this vector was recently written (read-your-writes consistency)
        let shard_address = if let Some(write_entry) = self.consistency.get_recent_write(&req.id) {
            // Route to the shard where it was written
            let router = self.router.read().await;
            router
                .all_shards()
                .iter()
                .find(|s| s.id == write_entry.shard_id)
                .map(|s| s.address.clone())
                .ok_or_else(|| Status::unavailable("Recently written shard not found"))?
        } else {
            // Use normal routing
            let router = self.router.read().await;
            let shard = router
                .route(&akidb_common::VectorId::new(&req.id))
                .ok_or_else(|| Status::unavailable("No shards available"))?;
            shard.address.clone()
        };

        // FIX BUG-HUNT-401: Use connection pool instead of creating new TCP connection per request
        let mut client = self
            .fanout
            .get_shard_client(&shard_address)
            .await
            .map_err(|e| Status::unavailable(format!("Failed to get shard client: {}", e)))?;

        let response = client.get(req).await?;
        Ok(response)
    }

    async fn health(
        &self,
        _request: Request<HealthRequest>,
    ) -> Result<Response<HealthResponse>, Status> {
        let router = self.router.read().await;
        let healthy_count = router.healthy_shards().len();
        let total_count = router.all_shards().len();
        let role = if self.is_leader {
            "primary"
        } else {
            "secondary"
        };
        let peer_count = self.peer_addresses.len();

        Ok(Response::new(HealthResponse {
            healthy: healthy_count > 0,
            ready: healthy_count == total_count && total_count > 0,
            message: format!(
                "Coordinator ({role}): {healthy_count}/{total_count} shards healthy; {peer_count} peer coord(s)"
            ),
            total_vectors: 0, // Would need to aggregate from shards
            active_vectors: 0,
            using_gpu: false,
            serving_generation: None,
        }))
    }

    async fn insert_batch(
        &self,
        request: Request<InsertBatchRequest>,
    ) -> Result<Response<InsertBatchResponse>, Status> {
        let req = request.into_inner();
        Self::validate_request_collection(&req.collection)?;
        Self::validate_unique_batch_ids(&req.vectors)?;
        for vector in &req.vectors {
            Self::validate_vector_payload(&vector.id, &vector.embedding)?;
        }
        let router = self.router.read().await;

        // Partition vectors by shard using consistent hashing
        let mut shard_batches: std::collections::HashMap<String, Vec<akidb_proto::Vector>> =
            std::collections::HashMap::new();
        let mut unrouted_ids = Vec::new();

        for vector in req.vectors {
            let id = akidb_common::VectorId::new(&vector.id);
            if let Some(shard) = router.route(&id) {
                shard_batches
                    .entry(shard.id.clone())
                    .or_default()
                    .push(vector);
            } else {
                unrouted_ids.push(vector.id);
            }
        }

        // Get shard addresses for routing
        let shard_addrs: std::collections::HashMap<String, String> = router
            .all_shards()
            .iter()
            .map(|s| (s.id.clone(), s.address.clone()))
            .collect();

        drop(router);

        // Send batches to each shard in parallel
        // FIX BUG-HUNT-402: Track vector IDs per shard to properly report failures
        // FIX BUG-HUNT-504: Use connection pool instead of creating new connections
        let collection = req.collection.clone();
        let mut handles = Vec::new();
        let mut handle_vector_ids = Vec::new();

        for (shard_id, vectors) in shard_batches {
            let addr = match shard_addrs.get(&shard_id) {
                Some(a) => a.clone(),
                None => {
                    unrouted_ids.extend(vectors.iter().map(|v| v.id.clone()));
                    continue;
                }
            };
            let coll = collection.clone();
            // FIX BUG-HUNT-402: Capture vector IDs before moving vectors into the task
            let vector_ids: Vec<String> = vectors.iter().map(|v| v.id.clone()).collect();
            handle_vector_ids.push(vector_ids.clone());
            // FIX BUG-HUNT-504: Clone the fanout Arc to use connection pool in spawned task
            let fanout = self.fanout.clone();

            handles.push(tokio::spawn(async move {
                // FIX BUG-HUNT-504: Use connection pool instead of raw connect()
                // Previously created new TCP connections per shard, bypassing pool's
                // backpressure, retry logic, and causing connection exhaustion under load.
                let client_result = fanout.get_shard_client(&addr).await;

                let result = match client_result {
                    Ok(mut client) => {
                        let batch_req = InsertBatchRequest {
                            collection: coll,
                            vectors,
                        };
                        client.insert_batch(batch_req).await
                    }
                    Err(e) => Err(tonic::Status::unavailable(format!(
                        "Failed to get pooled connection: {}",
                        e
                    ))),
                };
                // FIX BUG-HUNT-402: Return vector_ids alongside result for failure tracking
                (result, vector_ids)
            }));
        }

        // Aggregate results
        let mut total_inserted = 0u32;
        let mut all_failed_ids = unrouted_ids;

        for (idx, handle) in handles.into_iter().enumerate() {
            match handle.await {
                Ok((Ok(response), vector_ids)) => {
                    let inner = response.into_inner();
                    Self::accumulate_shard_insert_response(
                        &vector_ids,
                        inner,
                        &mut total_inserted,
                        &mut all_failed_ids,
                    );
                }
                Ok((Err(e), vector_ids)) => {
                    // FIX BUG-HUNT-402: Track all vector IDs from failed shard as failed
                    // Previously these were silently lost with only a warning logged
                    warn!(
                        "Shard batch insert failed: {} - marking {} vectors as failed",
                        e,
                        vector_ids.len()
                    );
                    all_failed_ids.extend(vector_ids);
                }
                Err(e) => {
                    let vector_ids = &handle_vector_ids[idx];
                    warn!(
                        "Task join error during batch insert: {} - marking {} vectors as failed",
                        e,
                        vector_ids.len()
                    );
                    all_failed_ids.extend(vector_ids.iter().cloned());
                }
            }
        }

        Ok(Response::new(InsertBatchResponse {
            success: all_failed_ids.is_empty(),
            inserted_count: total_inserted,
            failed_ids: all_failed_ids,
        }))
    }

    async fn search_batch(
        &self,
        request: Request<SearchBatchRequest>,
    ) -> Result<Response<SearchBatchResponse>, Status> {
        let req = request.into_inner();

        Self::validate_request_collection(&req.collection)?;
        Self::validate_search_controls(req.top_k, req.nprobe)?;
        for query in &req.queries {
            Self::validate_query_vector(&query.vector)?;
        }

        // FIX BUG-HUNT-503: Process queries in parallel instead of sequentially
        // Previously, each query waited for the previous one to complete, resulting in
        // batch latency = N * single_query_latency. Now we use parallel execution so
        // batch latency ≈ single_query_latency (with some overhead for merging).
        //
        // One backpressure slot covers the whole batch. Acquiring one per query
        // made a batch larger than the concurrency limit fail wholesale with
        // resource_exhausted even on an otherwise idle cluster.
        let _batch_slot = self.backpressure.try_acquire().await.map_err(|e| {
            coordinator_metrics().record_request("search", "rejected");
            Status::resource_exhausted(format!("Backpressure: {}", e))
        })?;

        let search_futures: Vec<_> = req
            .queries
            .into_iter()
            .map(|query| {
                let search_req = SearchRequest {
                    collection: req.collection.clone(),
                    query: query.vector,
                    top_k: req.top_k,
                    nprobe: req.nprobe,
                    filter: vec![],
                    tag_filter: None,
                    score_threshold: None,
                    group_by: String::new(),
                    group_size: None,
                };
                let start = Instant::now();
                async move { self.search_inner(search_req, start).await }
            })
            .collect();

        // Execute all searches in parallel
        let responses: Vec<Response<SearchResponse>> =
            futures::future::try_join_all(search_futures).await?;
        let results: Vec<SearchResponse> = responses.into_iter().map(|r| r.into_inner()).collect();

        Ok(Response::new(SearchBatchResponse { results }))
    }

    async fn get_cluster_state(
        &self,
        _request: Request<GetClusterStateRequest>,
    ) -> Result<Response<GetClusterStateResponse>, Status> {
        let router = self.router.read().await;
        let all_shards = router.all_shards();
        let healthy_shards = router.healthy_shards();

        // Self + static peers (active-active membership; peers are not probed here).
        let mut coordinators = vec![CoordinatorNode {
            id: self.local_id.clone(),
            peer_id: self.local_id.clone(),
            address: self.local_address.clone(),
            is_leader: self.is_leader,
            is_self: true,
            status: NodeStatus::Healthy as i32,
        }];
        for peer in &self.peer_addresses {
            let peer_id = coordinator_node_id(peer);
            let is_leader = peer_id == self.leader_id;
            coordinators.push(CoordinatorNode {
                id: peer_id.clone(),
                peer_id,
                address: peer.clone(),
                is_leader,
                is_self: false,
                status: NodeStatus::Unknown as i32,
            });
        }
        coordinators.sort_by(|a, b| a.address.cmp(&b.address));

        // Build shard list from router
        let shards: Vec<ShardNode> = all_shards
            .iter()
            .map(|s| {
                let is_healthy = healthy_shards.iter().any(|hs| hs.id == s.id);
                ShardNode {
                    id: s.id.clone(),
                    address: s.address.clone(),
                    vector_count: 0, // Would need health check to get this
                    health_score: if is_healthy { 1.0 } else { 0.0 },
                    gpu_memory_percent: None,
                    temperature: None,
                    status: if is_healthy {
                        NodeStatus::Healthy as i32
                    } else {
                        NodeStatus::Unhealthy as i32
                    },
                }
            })
            .collect();

        // Build cluster metrics from backpressure stats
        // Note: QPS/latency metrics require histogram tracking which isn't exposed yet
        let bp_stats = self.backpressure.stats();
        let backpressure_ratio = if bp_stats.max_concurrent > 0 {
            bp_stats.in_flight as f32 / bp_stats.max_concurrent as f32
        } else {
            0.0
        };
        let cluster_metrics = Some(ClusterMetrics {
            qps: bp_stats.current_rps as f64,
            p50_latency_ms: 0.0,
            p95_latency_ms: 0.0,
            p99_latency_ms: 0.0,
            coverage: healthy_shards.len() as f32 / all_shards.len().max(1) as f32,
            backpressure: backpressure_ratio,
            within_slo: true,
        });

        Ok(Response::new(GetClusterStateResponse {
            coordinators,
            shards,
            leader_id: Some(self.leader_id.clone()),
            local_peer_id: self.local_id.clone(),
            metrics: cluster_metrics,
            serving_generation: None,
        }))
    }

    async fn create_collection(
        &self,
        _request: Request<CreateCollectionRequest>,
    ) -> Result<Response<CreateCollectionResponse>, Status> {
        Err(Status::failed_precondition(
            "collection creation is not coordinated yet; use an explicitly selected shard",
        ))
    }

    async fn get_collection(
        &self,
        request: Request<GetCollectionRequest>,
    ) -> Result<Response<GetCollectionResponse>, Status> {
        let name = request.into_inner().name;
        let collection = self
            .aggregate_collections()
            .await?
            .into_iter()
            .find(|collection| collection.name == name);
        Ok(Response::new(GetCollectionResponse {
            found: collection.is_some(),
            collection,
        }))
    }

    async fn list_collections(
        &self,
        _request: Request<ListCollectionsRequest>,
    ) -> Result<Response<ListCollectionsResponse>, Status> {
        Ok(Response::new(ListCollectionsResponse {
            collections: self.aggregate_collections().await?,
        }))
    }

    async fn drop_collection(
        &self,
        _request: Request<DropCollectionRequest>,
    ) -> Result<Response<DropCollectionResponse>, Status> {
        Err(Status::failed_precondition(
            "collection deletion is not coordinated yet; use an explicitly selected shard",
        ))
    }

    async fn text_search(
        &self,
        _request: Request<TextSearchRequest>,
    ) -> Result<Response<SearchResponse>, Status> {
        Err(Status::unimplemented(
            "TextSearch is only available on shard servers with an embedding provider configured",
        ))
    }
}

/// Maximum time to drain in-flight RPCs after a stop signal before exiting.
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(30);
/// Time allowed after the drain bound for background and blocking work to stop
/// before the process is forced to exit.
const SHUTDOWN_EXIT_GRACE: Duration = Duration::from_secs(10);

/// Installs the Unix stop-signal handlers immediately and returns a future
/// that resolves on the first stop signal together with the installed streams.
///
/// The handlers are installed when this function is called, not when the
/// returned future is first polled, so a signal delivered right after the
/// listener starts accepting connections is still handled. The second value
/// holds the same streams so the second-signal watcher can reuse them.
#[cfg(unix)]
fn first_stop_signal() -> (
    impl std::future::Future<Output = ()> + Send + 'static,
    Arc<tokio::sync::Mutex<StopSignalStreams>>,
) {
    let streams = Arc::new(tokio::sync::Mutex::new(StopSignalStreams::install()));
    let first = wait_for_stop_signal(Arc::clone(&streams));
    (first, streams)
}

/// Already-installed Unix stop-signal streams shared by the first-signal
/// waiter and the second-signal watcher.
#[cfg(unix)]
struct StopSignalStreams {
    interrupt: Option<tokio::signal::unix::Signal>,
    terminate: Option<tokio::signal::unix::Signal>,
}

#[cfg(unix)]
impl StopSignalStreams {
    fn install() -> Self {
        let interrupt =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()) {
                Ok(signal) => Some(signal),
                Err(error) => {
                    warn!("Failed to install Ctrl+C handler: {error}");
                    None
                }
            };
        let terminate =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(signal) => Some(signal),
                Err(error) => {
                    warn!("Failed to install SIGTERM handler: {error}");
                    None
                }
            };
        Self {
            interrupt,
            terminate,
        }
    }
}

#[cfg(unix)]
async fn wait_for_stream(signal: &mut Option<tokio::signal::unix::Signal>) {
    match signal {
        Some(signal) => {
            let _ = signal.recv().await;
        }
        None => std::future::pending::<()>().await,
    }
}

/// Waits for the next stop signal on the already-installed Unix streams.
#[cfg(unix)]
async fn wait_for_stop_signal(streams: Arc<tokio::sync::Mutex<StopSignalStreams>>) {
    let mut streams = streams.lock().await;
    let StopSignalStreams {
        interrupt,
        terminate,
    } = &mut *streams;
    tokio::select! {
        _ = wait_for_stream(interrupt) => info!("Received Ctrl+C, starting shutdown"),
        _ = wait_for_stream(terminate) => info!("Received SIGTERM, starting shutdown"),
    }
}

/// On non-Unix platforms the Ctrl+C handler stays lazy and is installed when
/// the returned future is first polled.
#[cfg(not(unix))]
async fn shutdown_signal() {
    if let Err(error) = tokio::signal::ctrl_c().await {
        warn!("Failed to install Ctrl+C handler: {error}");
        std::future::pending::<()>().await;
    }
    info!("Received Ctrl+C, starting shutdown");
}

#[cfg(not(unix))]
fn first_stop_signal() -> (impl std::future::Future<Output = ()> + Send + 'static, ()) {
    let first = async {
        shutdown_signal().await;
    };
    (first, ())
}

#[cfg(not(unix))]
async fn wait_for_second_stop_signal(_streams: ()) {
    shutdown_signal().await;
}

#[cfg(unix)]
async fn wait_for_second_stop_signal(streams: Arc<tokio::sync::Mutex<StopSignalStreams>>) {
    wait_for_stop_signal(streams).await;
}

/// Starts a detached watchdog thread that forces the process to exit after
/// `deadline`. Forced exit is equivalent to the SIGKILL a supervisor would
/// send, so durable state must already tolerate it.
fn arm_forced_exit(deadline: Duration) {
    let spawned = std::thread::Builder::new()
        .name("shutdown-watchdog".to_string())
        .spawn(move || {
            std::thread::sleep(deadline);
            tracing::error!(
                ?deadline,
                "shutdown did not finish within the deadline; forcing process exit"
            );
            std::process::exit(1);
        });
    if let Err(error) = spawned {
        warn!(%error, "failed to start shutdown watchdog; forced exit is disabled");
    }
}

/// Completes on the first stop signal after arming the forced-exit watchdog
/// for the drain bound plus the exit grace. A second stop signal during the
/// drain logs a warning and exits the process without waiting. If SIGINT and
/// SIGTERM both arrive before the first is handled, the other one counts as
/// that second signal.
///
/// On Unix the Ctrl+C (SIGINT) and SIGTERM handlers are installed when this
/// function is called, before the caller binds its listener. On other
/// platforms the Ctrl+C handler is installed when the returned future is first
/// polled. Must be called inside the Tokio runtime.
fn stop_signal() -> impl std::future::Future<Output = ()> + Send + 'static {
    let (first, second) = first_stop_signal();
    async move {
        first.await;
        arm_forced_exit(SHUTDOWN_DRAIN_TIMEOUT + SHUTDOWN_EXIT_GRACE);
        tokio::spawn(async move {
            wait_for_second_stop_signal(second).await;
            warn!("second stop signal received; exiting without waiting for the drain");
            std::process::exit(1);
        });
    }
}

/// Serve `router` on `addr`, draining in-flight RPCs for at most `drain` after
/// `signal` resolves.
async fn serve_until<F>(
    router: tonic::transport::server::Router,
    addr: SocketAddr,
    signal: F,
    drain: Duration,
) -> Result<(), tonic::transport::Error>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let notify = Arc::new(tokio::sync::Notify::new());
    let shutdown_notify = notify.clone();
    let shutdown = async move {
        signal.await;
        shutdown_notify.notify_one();
    };
    let serve = router.serve_with_shutdown(addr, shutdown);
    tokio::pin!(serve);

    tokio::select! {
        result = &mut serve => result,
        _ = async {
            notify.notified().await;
            info!("Stop signal received; draining in-flight RPCs for {:?}", drain);
            tokio::time::sleep(drain).await;
        } => {
            warn!(
                "Shutdown drain timeout ({:?}) elapsed with RPCs still in flight; exiting",
                drain
            );
            Ok(())
        }
    }
}

pub async fn run(args: Args) -> Result<(), Box<dyn std::error::Error>> {
    // Initialize logging
    let log_level = match args.log_level.as_str() {
        "trace" => Level::TRACE,
        "debug" => Level::DEBUG,
        "info" => Level::INFO,
        "warn" => Level::WARN,
        "error" => Level::ERROR,
        _ => Level::INFO,
    };

    FmtSubscriber::builder()
        .with_max_level(log_level)
        .with_target(true)
        .with_thread_ids(true)
        .init();

    info!("Starting AkiDB Coordinator");

    // Sort+dedup so active-active coordinators assign the same shard-N ids
    // even when --shards / env order differs between hosts.
    let shard_addrs = normalize_endpoint_list(&args.shards);
    if shard_addrs.is_empty() {
        return Err("at least one shard address is required".into());
    }
    let shards: Vec<ShardInfo> = shard_addrs
        .into_iter()
        .enumerate()
        .map(|(i, address)| ShardInfo {
            id: format!("shard-{}", i),
            address,
            healthy: true,
        })
        .collect();

    info!(
        "Configured {} shards (sorted unique endpoints):",
        shards.len()
    );
    for shard in &shards {
        info!("  {} -> {}", shard.id, shard.address);
    }

    let role = CoordRole::parse(&args.coord_role)?;
    let advertise = if args.advertise.trim().is_empty() {
        args.listen.clone()
    } else {
        args.advertise.trim().to_string()
    };
    if advertise.starts_with("0.0.0.0:") || advertise.starts_with("[::]:") {
        warn!(
            "advertise address {} is a wildcard bind; set --advertise / AKIDB_COORD_ADVERTISE_ADDR \
             to the service-plane host:port so peer membership and leader election are stable",
            advertise
        );
    }
    let peers = normalize_endpoint_list(&args.peers);
    let canonical = canonical_leader_address(&advertise, &peers);
    if role == CoordRole::Primary && !peers.is_empty() && advertise != canonical {
        warn!(
            "coord-role=primary on {} but canonical auto leader is {}; \
             other coordinators using auto will disagree on side-effect ownership",
            advertise, canonical
        );
    }
    if role == CoordRole::Secondary && peers.is_empty() {
        warn!(
            "coord-role=secondary with no peers on {}; this process will never own side effects",
            advertise
        );
    }

    // Create coordinator service with backpressure config
    let timeout = Duration::from_millis(args.timeout);
    let backpressure_config = BackpressureConfig {
        max_concurrent: args.max_concurrent,
        rate_limit_rps: args.rate_limit,
        max_queue_depth: args.max_queue_depth,
        ..Default::default()
    };
    info!(
        "Backpressure config: max_concurrent={}, rate_limit={} RPS, max_queue={}",
        args.max_concurrent,
        if args.rate_limit == 0 {
            "unlimited".to_string()
        } else {
            args.rate_limit.to_string()
        },
        args.max_queue_depth
    );
    let service = CoordinatorService::with_ha(
        shards,
        timeout,
        args.pool_size,
        backpressure_config,
        advertise.clone(),
        peers.clone(),
        role,
    );
    info!(
        "HA membership: advertise={}, role={:?}, is_leader={}, peers={:?}, leader_id={}",
        advertise,
        role,
        service.is_leader(),
        service.peer_addresses(),
        service.leader_id()
    );

    // Initialize connection pools to all shards
    info!("Initializing connection pools...");
    if let Err(e) = service.fanout.init_pools().await {
        warn!("Failed to initialize some connection pools: {}", e);
    }
    let stats = service.fanout.pool_stats();
    info!(
        "Connection pools ready: {} pools, {} total connections",
        stats.total_pools, stats.total_connections
    );

    // Parse listen address
    let addr: SocketAddr = args.listen.parse()?;
    if !addr.ip().is_loopback() {
        warn!(
            %addr,
            "binding non-loopback address; the coordinator does not authenticate callers \
             and forwards no credentials to shards, so restrict access at the network layer"
        );
    }
    info!("Starting gRPC server on {}", addr);

    // Start metrics HTTP server if enabled
    if args.metrics_port > 0 {
        let metrics_addr = SocketAddr::new(args.metrics_host, args.metrics_port);
        info!("Starting metrics server on {}", metrics_addr);

        tokio::spawn(async move {
            if let Err(e) = run_metrics_server(metrics_addr).await {
                warn!("Metrics server error: {}", e);
            }
        });
    }

    // Start gRPC server
    let router = Server::builder().add_service(AkidbServer::new(service));
    serve_until(router, addr, stop_signal(), SHUTDOWN_DRAIN_TIMEOUT).await?;

    Ok(())
}

/// Handle metrics HTTP requests
async fn handle_metrics_request(
    req: HyperRequest<hyper::body::Incoming>,
) -> Result<HyperResponse<Full<Bytes>>, Infallible> {
    match (req.method(), req.uri().path()) {
        (&Method::GET, "/metrics") => {
            let metrics = export_metrics();
            Ok(HyperResponse::builder()
                .header("Content-Type", "text/plain; charset=utf-8")
                .body(Full::new(Bytes::from(metrics)))
                .expect("valid HTTP response"))
        }
        (&Method::GET, "/health") => Ok(HyperResponse::builder()
            .header("Content-Type", "application/json")
            .body(Full::new(Bytes::from(r#"{"status":"ok"}"#)))
            .expect("valid HTTP response")),
        _ => Ok(HyperResponse::builder()
            .status(404)
            .body(Full::new(Bytes::from("Not Found")))
            .expect("valid HTTP response")),
    }
}

/// Run the metrics HTTP server
async fn run_metrics_server(
    addr: SocketAddr,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let listener = TcpListener::bind(addr).await?;
    info!("Metrics server listening on {}", addr);

    loop {
        let (stream, _) = match listener.accept().await {
            Ok(value) => value,
            Err(error) => {
                // A per-connection accept failure (reset, file descriptor
                // limit) must not stop the metrics endpoint for the rest of the
                // process lifetime.
                warn!("Metrics accept failed: {error}");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let io = TokioIo::new(stream);

        tokio::spawn(async move {
            if let Err(err) = http1::Builder::new()
                .serve_connection(io, service_fn(handle_metrics_request))
                .await
            {
                debug!("Metrics connection error: {:?}", err);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use akidb_proto::Query;
    use tonic::Code;

    #[test]
    fn coordinator_listen_defaults_to_loopback() {
        let command = <Args as clap::Args>::augment_args(clap::Command::new("akidb-coordinator"));
        let matches = command
            .try_get_matches_from(["akidb-coordinator"])
            .expect("defaults must parse without arguments");
        let listen = matches
            .get_one::<String>("listen")
            .expect("listen has a default value");

        // The coordinator authenticates no caller and forwards no credentials,
        // so the shipped default must not expose it on a reachable interface.
        assert!(
            listen.starts_with("127.0.0.1:"),
            "coordinator listen default must be loopback, got {listen}"
        );
    }

    fn test_service() -> CoordinatorService {
        CoordinatorService::new(
            vec![],
            Duration::from_millis(10),
            1,
            BackpressureConfig::default(),
            "127.0.0.1:0".to_string(),
        )
    }

    #[test]
    fn test_parse_address_list_trims_and_drops_empty() {
        assert_eq!(
            parse_address_list(" 10.1.0.1:50050, ,10.1.0.2:50050 "),
            vec!["10.1.0.1:50050".to_string(), "10.1.0.2:50050".to_string()]
        );
        assert!(parse_address_list("").is_empty());
    }

    #[test]
    fn test_normalize_endpoint_list_sorts_and_dedups() {
        assert_eq!(
            normalize_endpoint_list("10.1.1.2:50051,10.1.1.1:50051,10.1.1.2:50051,"),
            vec!["10.1.1.1:50051".to_string(), "10.1.1.2:50051".to_string()]
        );
    }

    #[test]
    fn test_resolve_leader_auto_picks_lexicographic_minimum() {
        let local = "10.1.1.121:50050";
        let peers = vec!["10.1.0.132:50050".to_string(), "10.1.3.4:50050".to_string()];
        assert_eq!(
            resolve_leader_address(CoordRole::Auto, local, &peers),
            "10.1.0.132:50050"
        );
        assert_eq!(
            resolve_leader_address(CoordRole::Primary, local, &peers),
            local
        );
        assert_eq!(
            resolve_leader_address(CoordRole::Secondary, local, &peers),
            "10.1.0.132:50050"
        );
        assert!(!resolve_is_leader(CoordRole::Secondary, local, &peers));
        assert!(!resolve_is_leader(CoordRole::Auto, local, &peers));
        assert!(resolve_is_leader(
            CoordRole::Auto,
            "10.1.0.132:50050",
            &peers
        ));
    }

    #[test]
    fn test_secondary_alone_never_claims_leadership() {
        // BUG fix: secondary with empty peers must not become leader.
        assert!(!resolve_is_leader(
            CoordRole::Secondary,
            "10.1.0.1:50050",
            &[]
        ));
        assert_eq!(
            resolve_leader_address(CoordRole::Secondary, "10.1.0.1:50050", &[]),
            "10.1.0.1:50050"
        );
        let service = CoordinatorService::with_ha(
            vec![],
            Duration::from_millis(10),
            1,
            BackpressureConfig::default(),
            "10.1.0.1:50050".to_string(),
            vec![],
            CoordRole::Secondary,
        );
        assert!(!service.is_leader());
    }

    #[test]
    fn test_shard_ids_stable_regardless_of_input_order() {
        // Active-active coordinators must agree on shard-N assignment.
        let a = normalize_endpoint_list("10.1.0.3:50051,10.1.0.1:50051,10.1.0.2:50051");
        let b = normalize_endpoint_list("10.1.0.2:50051,10.1.0.3:50051,10.1.0.1:50051");
        assert_eq!(a, b);
        assert_eq!(a[0], "10.1.0.1:50051");
    }

    #[test]
    fn test_single_coordinator_is_leader_by_default() {
        let service = test_service();
        assert!(service.is_leader());
        assert!(service.peer_addresses().is_empty());
        assert_eq!(service.leader_id(), coordinator_node_id("127.0.0.1:0"));
    }

    #[tokio::test]
    async fn test_get_cluster_state_lists_static_peers_and_leader() {
        let service = CoordinatorService::with_ha(
            vec![ShardInfo {
                id: "shard-0".into(),
                address: "10.1.0.132:50051".into(),
                healthy: true,
            }],
            Duration::from_millis(10),
            1,
            BackpressureConfig::default(),
            "10.1.1.121:50050".to_string(),
            vec![
                "10.1.0.132:50050".to_string(),
                "10.1.1.121:50050".to_string(), // self duplicate filtered
            ],
            CoordRole::Auto,
        );

        // Lexicographic min among 10.1.0.132 and 10.1.1.121 is 10.1.0.132
        assert!(!service.is_leader());
        assert_eq!(service.leader_id(), coordinator_node_id("10.1.0.132:50050"));
        assert_eq!(service.peer_addresses(), &["10.1.0.132:50050".to_string()]);

        let state = service
            .get_cluster_state(Request::new(GetClusterStateRequest {}))
            .await
            .expect("cluster state")
            .into_inner();

        assert_eq!(state.coordinators.len(), 2);
        assert_eq!(
            state.leader_id.as_deref(),
            Some(coordinator_node_id("10.1.0.132:50050").as_str())
        );

        let self_node = state
            .coordinators
            .iter()
            .find(|c| c.is_self)
            .expect("self node");
        assert_eq!(self_node.address, "10.1.1.121:50050");
        assert!(!self_node.is_leader);

        let peer_node = state
            .coordinators
            .iter()
            .find(|c| !c.is_self)
            .expect("peer node");
        assert_eq!(peer_node.address, "10.1.0.132:50050");
        assert!(peer_node.is_leader);
        assert_eq!(state.shards.len(), 1);
    }

    #[tokio::test]
    async fn test_get_cluster_state_primary_role_marks_self_leader() {
        let service = CoordinatorService::with_ha(
            vec![],
            Duration::from_millis(10),
            1,
            BackpressureConfig::default(),
            "10.1.1.121:50050".to_string(),
            vec!["10.1.0.132:50050".to_string()],
            CoordRole::Primary,
        );
        assert!(service.is_leader());

        let state = service
            .get_cluster_state(Request::new(GetClusterStateRequest {}))
            .await
            .expect("cluster state")
            .into_inner();
        let self_node = state.coordinators.iter().find(|c| c.is_self).unwrap();
        assert!(self_node.is_leader);
        assert_eq!(
            state.leader_id.as_deref(),
            Some(coordinator_node_id("10.1.1.121:50050").as_str())
        );
    }

    #[tokio::test]
    async fn test_health_reports_ha_role_and_peer_count() {
        let service = CoordinatorService::with_ha(
            vec![ShardInfo {
                id: "shard-0".into(),
                address: "10.1.0.132:50051".into(),
                healthy: true,
            }],
            Duration::from_millis(10),
            1,
            BackpressureConfig::default(),
            "10.1.0.132:50050".to_string(),
            vec!["10.1.1.121:50050".to_string()],
            CoordRole::Auto,
        );
        let health = service
            .health(Request::new(HealthRequest {}))
            .await
            .expect("health")
            .into_inner();
        assert!(health.healthy);
        assert!(health.ready);
        assert!(health.message.contains("primary"));
        assert!(health.message.contains("1 peer"));
    }

    fn search_request(top_k: u32, nprobe: Option<u32>) -> SearchRequest {
        SearchRequest {
            collection: "test".to_string(),
            query: vec![0.0; 4],
            top_k,
            nprobe,
            filter: vec![],
            tag_filter: None,
            score_threshold: None,
            group_by: String::new(),
            group_size: None,
        }
    }

    #[test]
    fn test_apply_score_and_group_forwards_threshold_and_parent_group() {
        let results = vec![
            ProtoSearchResult {
                id: "a1".into(),
                score: 0.95,
                metadata: r#"{"parent_id":"p1"}"#.into(),
            },
            ProtoSearchResult {
                id: "a2".into(),
                score: 0.90,
                metadata: r#"{"parent_id":"p1"}"#.into(),
            },
            ProtoSearchResult {
                id: "b1".into(),
                score: 0.40,
                metadata: r#"{"parent_id":"p2"}"#.into(),
            },
            ProtoSearchResult {
                id: "c1".into(),
                score: 0.85,
                metadata: r#"{"parent_id":"p3"}"#.into(),
            },
        ];
        let out =
            CoordinatorService::apply_score_and_group(results, 10, Some(0.5), "parent_id", Some(1));
        assert!(out.iter().all(|r| r.score >= 0.5));
        assert!(!out.iter().any(|r| r.id == "b1"));
        let parents: std::collections::HashSet<_> = out
            .iter()
            .map(|r| {
                let v: serde_json::Value = serde_json::from_str(&r.metadata).unwrap();
                v["parent_id"].as_str().unwrap().to_string()
            })
            .collect();
        assert_eq!(parents.len(), out.len());
        assert!(out.iter().any(|r| r.id == "a1" || r.id == "a2"));
        assert!(out.iter().any(|r| r.id == "c1"));
    }

    fn search_batch_request(top_k: u32, nprobe: Option<u32>) -> SearchBatchRequest {
        SearchBatchRequest {
            collection: "test".to_string(),
            queries: vec![],
            top_k,
            nprobe,
        }
    }

    fn batch_vector(id: &str) -> Vector {
        Vector {
            id: id.to_string(),
            embedding: vec![0.0; 4],
            metadata: vec![],
            text: String::new(),
        }
    }

    fn insert_request(id: &str, vector: Vec<f32>) -> InsertRequest {
        InsertRequest {
            collection: "test".to_string(),
            id: id.to_string(),
            vector,
            metadata: vec![],
            text: String::new(),
        }
    }

    fn update_request(id: &str, vector: Vec<f32>) -> UpdateRequest {
        UpdateRequest {
            collection: "test".to_string(),
            id: id.to_string(),
            vector,
            metadata: vec![],
        }
    }

    fn get_request(id: &str) -> GetRequest {
        GetRequest {
            collection: "test".to_string(),
            id: id.to_string(),
        }
    }

    #[tokio::test]
    async fn test_insert_rejects_empty_id_before_routing() {
        let service = test_service();
        let result = service
            .insert(Request::new(insert_request("", vec![0.0; 4])))
            .await;

        let status = result.expect_err("empty vector ID should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Vector ID cannot be empty"));
    }

    #[tokio::test]
    async fn test_get_rejects_empty_id_before_routing() {
        let service = test_service();
        let result = service.get(Request::new(get_request(""))).await;

        let status = result.expect_err("empty vector ID should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Vector ID cannot be empty"));
    }

    #[tokio::test]
    async fn test_update_rejects_nan_vector_before_fanout() {
        let service = test_service();
        let result = service
            .update(Request::new(update_request("doc1", vec![0.0, f32::NAN])))
            .await;

        let status = result.expect_err("NaN update vector should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("NaN"));
    }

    #[tokio::test]
    async fn test_search_rejects_zero_top_k_before_fanout() {
        let service = test_service();
        let result = service.search(Request::new(search_request(0, None))).await;

        let status = result.expect_err("zero top_k should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("top_k"));
    }

    #[tokio::test]
    async fn test_search_rejects_top_k_above_limit_before_fanout() {
        let service = test_service();
        let result = service
            .search(Request::new(search_request(10_001, None)))
            .await;

        let status = result.expect_err("oversized top_k should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("top_k"));
    }

    #[tokio::test]
    async fn test_search_rejects_zero_nprobe_before_fanout() {
        let service = test_service();
        let result = service
            .search(Request::new(search_request(1, Some(0))))
            .await;

        let status = result.expect_err("zero nprobe should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("nprobe"));
    }

    #[tokio::test]
    async fn test_search_rejects_nan_query_before_fanout() {
        let service = test_service();
        let mut request = search_request(1, None);
        request.query = vec![0.0, f32::NAN, 1.0];

        let result = service.search(Request::new(request)).await;

        let status = result.expect_err("NaN query should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status
            .message()
            .contains("Query vector contains NaN or Infinity values"));
    }

    #[tokio::test]
    async fn test_search_batch_rejects_zero_top_k_even_when_empty() {
        let service = test_service();
        let result = service
            .search_batch(Request::new(search_batch_request(0, None)))
            .await;

        let status = result.expect_err("zero top_k should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("top_k"));
    }

    #[tokio::test]
    async fn test_search_batch_rejects_zero_nprobe_even_when_empty() {
        let service = test_service();
        let result = service
            .search_batch(Request::new(search_batch_request(1, Some(0))))
            .await;

        let status = result.expect_err("zero nprobe should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("nprobe"));
    }

    #[tokio::test]
    async fn test_search_batch_rejects_empty_query_before_fanout() {
        let service = test_service();
        let result = service
            .search_batch(Request::new(SearchBatchRequest {
                collection: "test".to_string(),
                queries: vec![Query { vector: vec![] }],
                top_k: 1,
                nprobe: None,
            }))
            .await;

        let status = result.expect_err("empty batch query should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("Query vector cannot be empty"));
    }

    #[test]
    fn test_search_result_metadata_serializes_json_value() {
        let metadata =
            CoordinatorService::search_result_metadata(Some(serde_json::json!({"tenant": "a"})));

        assert_eq!(metadata, r#"{"tenant":"a"}"#);
    }

    #[test]
    fn test_search_result_metadata_empty_when_missing() {
        assert_eq!(CoordinatorService::search_result_metadata(None), "");
    }

    #[tokio::test]
    async fn test_insert_batch_rejects_duplicate_ids_before_routing() {
        let service = test_service();
        let result = service
            .insert_batch(Request::new(InsertBatchRequest {
                collection: "test".to_string(),
                vectors: vec![batch_vector("dup"), batch_vector("dup")],
            }))
            .await;

        let status = result.expect_err("duplicate batch IDs should be rejected");
        assert_eq!(status.code(), Code::InvalidArgument);
        assert!(status.message().contains("duplicate"));
    }

    #[tokio::test]
    async fn test_insert_batch_marks_unrouted_vectors_failed() {
        let service = test_service();
        let response = service
            .insert_batch(Request::new(InsertBatchRequest {
                collection: "test".to_string(),
                vectors: vec![batch_vector("doc1")],
            }))
            .await
            .expect("unrouted batch should return a failed batch response")
            .into_inner();

        assert!(!response.success);
        assert_eq!(response.inserted_count, 0);
        assert_eq!(response.failed_ids, vec!["doc1"]);
    }

    #[test]
    fn test_accumulate_shard_insert_response_accepts_consistent_accounting() {
        let vector_ids = vec!["a".to_string(), "b".to_string()];
        let mut total_inserted = 0;
        let mut failed_ids = Vec::new();

        CoordinatorService::accumulate_shard_insert_response(
            &vector_ids,
            InsertBatchResponse {
                success: false,
                inserted_count: 1,
                failed_ids: vec!["b".to_string()],
            },
            &mut total_inserted,
            &mut failed_ids,
        );

        assert_eq!(total_inserted, 1);
        assert_eq!(failed_ids, vec!["b"]);
    }

    #[test]
    fn test_accumulate_shard_insert_response_rejects_unknown_failed_id() {
        let vector_ids = vec!["a".to_string(), "b".to_string()];
        let mut total_inserted = 0;
        let mut failed_ids = Vec::new();

        CoordinatorService::accumulate_shard_insert_response(
            &vector_ids,
            InsertBatchResponse {
                success: false,
                inserted_count: 1,
                failed_ids: vec!["missing".to_string()],
            },
            &mut total_inserted,
            &mut failed_ids,
        );

        assert_eq!(total_inserted, 0);
        assert_eq!(failed_ids, vector_ids);
    }

    #[test]
    fn test_accumulate_shard_insert_response_rejects_inconsistent_counts() {
        let vector_ids = vec!["a".to_string(), "b".to_string()];
        let mut total_inserted = 0;
        let mut failed_ids = Vec::new();

        CoordinatorService::accumulate_shard_insert_response(
            &vector_ids,
            InsertBatchResponse {
                success: true,
                inserted_count: 1,
                failed_ids: vec![],
            },
            &mut total_inserted,
            &mut failed_ids,
        );

        assert_eq!(total_inserted, 0);
        assert_eq!(failed_ids, vector_ids);
    }

    #[tokio::test]
    async fn serve_until_returns_after_the_stop_signal() {
        let router = Server::builder().add_service(AkidbServer::new(test_service()));
        let addr: SocketAddr = "127.0.0.1:0".parse().expect("valid test address");
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let signal = async move {
            let _ = rx.await;
        };

        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = tx.send(());
        });

        // The drain bound is longer than the test timeout, so this passes only
        // when the listener itself stops, not when the drain bound expires.
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            serve_until(router, addr, signal, Duration::from_secs(60)),
        )
        .await
        .expect("serve_until should return after the stop signal");

        assert!(result.is_ok());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_signal_installs_handlers_before_first_poll() {
        // Signal dispositions are process-wide. Once any Tokio signal stream
        // for SIGTERM exists in this process, Tokio keeps its handler installed
        // for the rest of the process lifetime, so this SIGTERM is delivered to
        // the listener instead of killing the test binary or confusing other
        // tests that run in parallel. stop_signal calls first_stop_signal
        // synchronously; exercising first_stop_signal avoids arming the
        // forced-exit watchdog and the second-signal exit.
        let (signal, streams) = first_stop_signal();
        {
            // Without both handlers the SIGTERM below would kill the whole
            // test binary instead of failing this test.
            let installed = streams
                .try_lock()
                .expect("nothing holds the streams before the first poll");
            assert!(
                installed.interrupt.is_some() && installed.terminate.is_some(),
                "SIGINT and SIGTERM handlers should be installed by first_stop_signal"
            );
        }
        let pid = std::process::id().to_string();
        let status = std::process::Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .expect("run kill");
        assert!(status.success(), "kill -TERM failed: {status}");
        tokio::time::timeout(Duration::from_secs(5), signal)
            .await
            .expect("eagerly installed SIGTERM handler should resolve the first stop signal");
    }
}
