//! Graph query trait and request types.

use akidb_common::VectorId;

use crate::error::GraphResult;
use crate::model::{
    DeleteNodeResult, Direction, EdgeKind, GraphEdge, GraphEdgeId, GraphMutationBatch,
    GraphNeighbor, GraphNode, GraphNodeId, GraphPath, GraphStats, NodeKind, RelatedChunk,
    RelatedChunkTrace,
};
use std::collections::{HashSet, VecDeque};
use std::ops::ControlFlow;

pub trait GraphIndex: Send + Sync {
    fn upsert_node(&self, node: GraphNode) -> GraphResult<()>;
    fn upsert_edge(&self, edge: GraphEdge) -> GraphResult<()>;
    /// Apply one graph projection batch.
    ///
    /// Backends should override this method when they can commit the batch
    /// atomically. The default preserves compatibility for lightweight custom
    /// implementations while keeping the same observable upsert semantics.
    fn upsert_batch(&self, batch: GraphMutationBatch) -> GraphResult<()> {
        for edge_id in batch.delete_edges {
            self.delete_edge(&edge_id)?;
        }
        for node in batch.nodes {
            self.upsert_node(node)?;
        }
        for edge in batch.edges {
            self.upsert_edge(edge)?;
        }
        Ok(())
    }
    fn get_node(&self, node_id: &GraphNodeId) -> GraphResult<Option<GraphNode>>;
    /// Count stored nodes of one kind using the kind index (exact, prefix
    /// count). Used by startup reconciliation to detect projection drift.
    fn count_nodes_of_kind(&self, kind: NodeKind) -> GraphResult<u64>;
    fn get_edge(&self, edge_id: &GraphEdgeId) -> GraphResult<Option<GraphEdge>>;
    fn delete_node(&self, node_id: &GraphNodeId) -> GraphResult<DeleteNodeResult>;
    fn delete_edge(&self, edge_id: &GraphEdgeId) -> GraphResult<bool>;
    fn neighbors(&self, request: NeighborRequest) -> GraphResult<Vec<GraphNeighbor>>;
    fn two_hop(&self, request: TwoHopRequest) -> GraphResult<Vec<GraphPath>>;
    fn related_chunks(
        &self,
        entity_id: &GraphNodeId,
        limit: usize,
    ) -> GraphResult<Vec<RelatedChunk>>;
    /// Traverse a bounded neighborhood and return reachable chunk ids.
    fn related_chunks_with_depth(
        &self,
        request: RelatedChunksRequest,
    ) -> GraphResult<Vec<RelatedChunk>> {
        Ok(self
            .related_chunks_with_optional_trace(request, false)?
            .into_iter()
            .map(|trace| RelatedChunk {
                vector_id: trace.vector_id,
                via_node: trace.via_node,
            })
            .collect())
    }
    /// Traverse a bounded neighborhood and retain the evidence-bearing path for
    /// every reachable chunk. The first deterministic path wins.
    fn related_chunks_with_trace(
        &self,
        request: RelatedChunksRequest,
    ) -> GraphResult<Vec<RelatedChunkTrace>> {
        collect_related_chunks(self, request, true)
    }
    /// Traverse a bounded neighborhood and include the hop count for every
    /// reachable chunk. The paths are empty when `include_path` is false.
    fn related_chunks_with_optional_trace(
        &self,
        request: RelatedChunksRequest,
        include_path: bool,
    ) -> GraphResult<Vec<RelatedChunkTrace>> {
        let mut chunks = self.related_chunks_with_trace(request)?;
        if !include_path {
            for chunk in &mut chunks {
                chunk.path_edges = Vec::new();
            }
        }
        Ok(chunks)
    }
    /// Collect eligible chunks in traversal order. A shared candidate budget
    /// bounds the total number of chunks checked across multiple seeds.
    fn related_chunks_window(
        &self,
        request: RelatedChunksRequest,
        include_path: bool,
        remaining_candidates: &mut usize,
        eligible: &dyn Fn(&VectorId) -> bool,
    ) -> GraphResult<RelatedChunksWindow> {
        let mut chunks = Vec::new();
        let limit = request.limit;
        let truncated = walk_related_chunks(
            self,
            request,
            include_path,
            true,
            |vector_id, via_node, hop, path_edges| {
                let Some(remaining) = remaining_candidates.checked_sub(1) else {
                    return ControlFlow::Break(());
                };
                *remaining_candidates = remaining;

                if eligible(&vector_id) {
                    if chunks.len() == limit {
                        return ControlFlow::Break(());
                    }
                    chunks.push(RelatedChunkTrace {
                        vector_id,
                        via_node: via_node.clone(),
                        hop,
                        path_edges: path_edges.to_vec(),
                    });
                }
                ControlFlow::Continue(())
            },
        )?;
        Ok(RelatedChunksWindow { chunks, truncated })
    }
    fn path_exists(&self, request: PathExistsRequest) -> GraphResult<bool>;
    fn stats(&self) -> GraphResult<GraphStats>;
}

/// A page of eligible graph chunks and whether a limit cut the search short.
#[derive(Debug)]
pub struct RelatedChunksWindow {
    pub chunks: Vec<RelatedChunkTrace>,
    pub truncated: bool,
}

pub(crate) fn collect_related_chunks(
    graph: &(impl GraphIndex + ?Sized),
    request: RelatedChunksRequest,
    include_path: bool,
) -> GraphResult<Vec<RelatedChunkTrace>> {
    if request.limit == 0 {
        return Ok(Vec::new());
    }
    let mut chunks = Vec::new();
    let limit = request.limit;
    walk_related_chunks(
        graph,
        request,
        include_path,
        false,
        |vector_id, via_node, hop, path_edges| {
            chunks.push(RelatedChunkTrace {
                vector_id,
                via_node: via_node.clone(),
                hop,
                path_edges: path_edges.to_vec(),
            });
            if chunks.len() == limit {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        },
    )?;
    Ok(chunks)
}

fn walk_related_chunks(
    graph: &(impl GraphIndex + ?Sized),
    request: RelatedChunksRequest,
    include_path: bool,
    report_fanout_limit: bool,
    mut visit: impl FnMut(VectorId, &GraphNodeId, u8, &[GraphEdge]) -> ControlFlow<()>,
) -> GraphResult<bool> {
    if request.max_depth == 0 {
        return Ok(false);
    }
    if request.max_depth > 3 {
        return Err(crate::error::GraphError::InvalidRequest(
            "related_chunks max_depth is capped at 3".to_string(),
        ));
    }

    let neighbor_limit = request
        .per_hop_limit
        .saturating_add(usize::from(report_fanout_limit));
    let mut truncated = false;
    let mut seen_chunks = HashSet::new();
    let mut visited = HashSet::from([request.node_id.clone()]);
    let mut queue = VecDeque::from([(request.node_id.clone(), 0u8, Vec::<GraphEdge>::new())]);

    while let Some((node_id, depth, path)) = queue.pop_front() {
        let neighbors = graph.neighbors(
            NeighborRequest::new(node_id)
                .with_direction(Direction::Both)
                .with_edge_kinds(request.edge_kinds.clone())
                .with_limit(neighbor_limit),
        )?;
        // Peek past the fan-out without following an extra edge.
        truncated |= neighbors.len() > request.per_hop_limit;
        for neighbor in neighbors.into_iter().take(request.per_hop_limit) {
            let neighbor_id = neighbor.node.id;
            if !request.node_id.is_same_workspace(&neighbor_id) {
                continue;
            }
            let next_path = if include_path {
                let mut next_path = path.clone();
                next_path.push(neighbor.edge);
                next_path
            } else {
                Vec::new()
            };
            let hop = depth + 1;
            if let Some(vector_id) = neighbor_id.as_chunk_vector_id() {
                if neighbor_id != request.node_id
                    && seen_chunks.insert(vector_id.clone())
                    && visit(vector_id, &neighbor_id, hop, &next_path).is_break()
                {
                    return Ok(true);
                }
            }
            if hop < request.max_depth && visited.insert(neighbor_id.clone()) {
                queue.push_back((neighbor_id, hop, next_path));
            }
        }
    }

    Ok(truncated)
}

#[derive(Debug, Clone)]
pub struct NeighborRequest {
    pub node_id: GraphNodeId,
    pub direction: Direction,
    pub edge_kinds: Vec<EdgeKind>,
    pub limit: usize,
    pub min_weight: Option<f32>,
}

impl NeighborRequest {
    pub fn new(node_id: impl Into<GraphNodeId>) -> Self {
        Self {
            node_id: node_id.into(),
            direction: Direction::Both,
            edge_kinds: Vec::new(),
            limit: 100,
            min_weight: None,
        }
    }

    pub fn with_direction(mut self, direction: Direction) -> Self {
        self.direction = direction;
        self
    }

    pub fn with_edge_kinds(mut self, edge_kinds: Vec<EdgeKind>) -> Self {
        self.edge_kinds = edge_kinds;
        self
    }

    pub fn with_limit(mut self, limit: usize) -> Self {
        self.limit = limit;
        self
    }

    pub fn with_min_weight(mut self, min_weight: f32) -> Self {
        self.min_weight = Some(min_weight);
        self
    }
}

#[derive(Debug, Clone)]
pub struct TwoHopRequest {
    pub node_id: GraphNodeId,
    pub edge_kinds: Vec<EdgeKind>,
    pub first_hop_limit: usize,
    pub second_hop_limit: usize,
    pub limit: usize,
}

impl TwoHopRequest {
    pub fn new(node_id: impl Into<GraphNodeId>) -> Self {
        Self {
            node_id: node_id.into(),
            edge_kinds: Vec::new(),
            first_hop_limit: 50,
            second_hop_limit: 20,
            limit: 100,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RelatedChunksRequest {
    pub node_id: GraphNodeId,
    pub edge_kinds: Vec<EdgeKind>,
    pub max_depth: u8,
    pub per_hop_limit: usize,
    pub limit: usize,
}

impl RelatedChunksRequest {
    pub fn new(node_id: impl Into<GraphNodeId>) -> Self {
        Self {
            node_id: node_id.into(),
            edge_kinds: Vec::new(),
            max_depth: 1,
            per_hop_limit: 256,
            limit: 100,
        }
    }

    pub fn with_edge_kinds(mut self, edge_kinds: Vec<EdgeKind>) -> Self {
        self.edge_kinds = edge_kinds;
        self
    }

    pub fn with_max_depth(mut self, max_depth: u8) -> Self {
        self.max_depth = max_depth;
        self
    }

    pub fn with_per_hop_limit(mut self, per_hop_limit: usize) -> Self {
        self.per_hop_limit = per_hop_limit;
        self
    }

    pub fn with_limit(mut self, limit: usize) -> Self {
        self.limit = limit;
        self
    }
}

#[derive(Debug, Clone)]
pub struct PathExistsRequest {
    pub from: GraphNodeId,
    pub to: GraphNodeId,
    pub edge_kinds: Vec<EdgeKind>,
    pub max_depth: u8,
}

impl PathExistsRequest {
    pub fn new(from: impl Into<GraphNodeId>, to: impl Into<GraphNodeId>, max_depth: u8) -> Self {
        Self {
            from: from.into(),
            to: to.into(),
            edge_kinds: Vec::new(),
            max_depth,
        }
    }
}
