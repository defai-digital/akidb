//! AX DB Coordinator - Fan-out search coordination
//!
//! The coordinator handles:
//! - Routing queries to appropriate shards
//! - Fan-out parallel search across shards
//! - Result merging with min-heap
//! - Partial result handling when shards are unavailable
//! - Read-your-writes consistency
//! - Backpressure and rate limiting
//! - Automatic compaction scheduling
//! - SLO estimation and monitoring
//! - Embedding service with caching and fallback
//! - Static coordinator and shard routing

#![allow(clippy::result_large_err)]

mod backpressure;
mod batch;
mod compaction;
mod consistency;
mod discovery;
mod fanout;
mod merger;
mod metrics;
mod router;
mod server;
mod slo;
mod workflow;

pub use ax_db_embedding::{
    ax_engine::AxEngineEmbedding, CacheStats, CachedEmbeddingService, EmbeddingConfig,
    EmbeddingError, EmbeddingService, EmbeddingStats, FallbackEmbeddingService,
    MockEmbeddingService,
};
pub use backpressure::{
    BackpressureConfig, BackpressureController, BackpressureError, BackpressureStats,
};
pub use batch::{BatchConfig, BatchProcessor, BatchResult};
pub use compaction::{CompactionConfig, CompactionScheduler, CompactionStats, CompactionTrigger};
pub use consistency::{ConsistencyConfig, ConsistencyStats, ConsistencyTracker, WriteEntry};
pub use discovery::{
    ClusterState, ClusterStateMessage, CoordinatorAnnouncement, CoordinatorMode, DiscoveryConfig,
    DiscoveryEvent, DiscoveryService, GossipEvent, MetricsMessage, NodeType, PeerInfo,
    ShardAnnouncement,
};
pub use fanout::{
    BroadcastDeleteResult, BroadcastUpdateResult, FanoutExecutor, FanoutResult,
    FanoutSearchOptions, PoolStats,
};
pub use merger::ResultMerger;
pub use metrics::{export_metrics, metrics as coordinator_metrics, CoordinatorMetrics};
pub use router::{DistributionStats, ShardInfo, ShardRouter};
pub use server::{
    canonical_leader_address, coordinator_node_id, normalize_endpoint_list, parse_address_list,
    resolve_is_leader, resolve_leader_address, run as run_server, Args as ServerArgs, CoordRole,
    CoordinatorService,
};
pub use slo::{SloConfig, SloEstimate, SloEstimator, SloStats};
pub use workflow::{QueryCoverage, QueryState, QueryTiming, QueryWorkflow, QueryWorkflowResult};

pub(crate) fn saturating_increment_u64(counter: &std::sync::atomic::AtomicU64) -> u64 {
    use std::sync::atomic::Ordering;
    let mut current = counter.load(Ordering::Relaxed);
    loop {
        let next = current.saturating_add(1);
        match counter.compare_exchange_weak(current, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return next,
            Err(actual) => current = actual,
        }
    }
}
