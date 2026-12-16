//! Graph retrieval primitives for AkiDB.
//!
//! This crate owns AkiDB's bounded GraphRAG graph contract. The default
//! implementation is a lightweight RocksDB-compatible adjacency index built on
//! the existing storage abstraction.

pub mod error;
mod keys;
pub mod model;
pub mod native;
pub mod query;

pub use error::{GraphError, GraphResult};
pub use model::{
    DeleteNodeResult, Direction, EdgeKind, GraphEdge, GraphEdgeId, GraphMutationBatch,
    GraphNeighbor, GraphNode, GraphNodeId, GraphPath, GraphStats, NodeKind, RelatedChunk,
    RelatedChunkTrace,
};
pub use native::NativeGraphIndex;
pub use query::{
    GraphIndex, NeighborRequest, PathExistsRequest, RelatedChunksRequest, RelatedChunksWindow,
    TwoHopRequest,
};
