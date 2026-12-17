//! Graph query trait and request types.

use akidb_common::VectorId;

use crate::error::{GraphError, GraphResult};
use crate::model::{
    DeleteNodeResult, Direction, EdgeKind, GraphEdge, GraphEdgeId, GraphMutationBatch,
    GraphNeighbor, GraphNode, GraphNodeId, GraphPath, GraphStats, NodeKind, RelatedChunk,
    RelatedChunkTrace,
};
use std::collections::{HashSet, VecDeque};
use std::ops::ControlFlow;
use std::time::Instant;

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

    /// Visit canonical chunk nodes. Returns false if enumeration is unsupported.
    ///
    /// If scanning fails, the visitor may already have observed some nodes.
    fn visit_chunk_nodes(&self, _visit: &mut dyn FnMut(&GraphNode)) -> GraphResult<bool> {
        Ok(false)
    }
    fn get_edge(&self, edge_id: &GraphEdgeId) -> GraphResult<Option<GraphEdge>>;
    fn delete_node(&self, node_id: &GraphNodeId) -> GraphResult<DeleteNodeResult>;
    fn delete_edge(&self, edge_id: &GraphEdgeId) -> GraphResult<bool>;
    fn neighbors(&self, request: NeighborRequest) -> GraphResult<Vec<GraphNeighbor>>;

    /// Return a complete ranked page, or fail if its deadline expires.
    fn neighbors_until(
        &self,
        request: NeighborRequest,
        deadline: Option<Instant>,
    ) -> GraphResult<Vec<GraphNeighbor>> {
        check_read_deadline(deadline)?;
        let neighbors = self.neighbors(request);
        check_read_deadline(deadline)?;
        neighbors
    }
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
        collect_related_chunks(|req| self.neighbors(req), request, true)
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
        self.related_chunks_window_with_revisits(
            request,
            include_path,
            remaining_candidates,
            eligible,
            None,
        )
    }

    /// Include previously admitted chunks so a later seed can improve their
    /// evidence. Revisits share the scan budget and do not take new result slots.
    fn related_chunks_window_with_revisits(
        &self,
        request: RelatedChunksRequest,
        include_path: bool,
        remaining_candidates: &mut usize,
        eligible: &dyn Fn(&VectorId) -> bool,
        revisit: Option<&dyn Fn(&VectorId) -> bool>,
    ) -> GraphResult<RelatedChunksWindow> {
        collect_related_chunks_window(
            |req| self.neighbors(req),
            request,
            include_path,
            remaining_candidates,
            eligible,
            revisit,
            None,
        )
    }

    /// Collect a complete window within the deadline. Expiry returns an error,
    /// with no partial window.
    fn related_chunks_window_with_revisits_until(
        &self,
        request: RelatedChunksRequest,
        include_path: bool,
        remaining_candidates: &mut usize,
        eligible: &dyn Fn(&VectorId) -> bool,
        revisit: Option<&dyn Fn(&VectorId) -> bool>,
        deadline: Option<Instant>,
    ) -> GraphResult<RelatedChunksWindow> {
        check_read_deadline(deadline)?;
        let window = self.related_chunks_window_with_revisits(
            request,
            include_path,
            remaining_candidates,
            eligible,
            revisit,
        );
        check_read_deadline(deadline)?;
        window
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

pub(crate) fn check_read_deadline(deadline: Option<Instant>) -> GraphResult<()> {
    if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
        return Err(GraphError::Unavailable(
            "graph read deadline exceeded".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn collect_related_chunks_window(
    neighbors: impl Fn(NeighborRequest) -> GraphResult<Vec<GraphNeighbor>>,
    request: RelatedChunksRequest,
    include_path: bool,
    remaining_candidates: &mut usize,
    eligible: &dyn Fn(&VectorId) -> bool,
    revisit: Option<&dyn Fn(&VectorId) -> bool>,
    deadline: Option<Instant>,
) -> GraphResult<RelatedChunksWindow> {
    let mut chunks = Vec::new();
    let mut remaining_slots = request.limit;
    let mut result_limited = false;
    let truncated = walk_related_chunks(
        neighbors,
        request,
        include_path,
        true,
        deadline,
        |vector_id, via_node, hop, path| {
            let Some(remaining) = remaining_candidates.checked_sub(1) else {
                return ControlFlow::Break(());
            };
            *remaining_candidates = remaining;
            if !eligible(&vector_id) {
                return ControlFlow::Continue(());
            }

            if !revisit.is_some_and(|revisit| revisit(&vector_id)) {
                let Some(remaining) = remaining_slots.checked_sub(1) else {
                    result_limited = true;
                    return if revisit.is_some() {
                        ControlFlow::Continue(())
                    } else {
                        ControlFlow::Break(())
                    };
                };
                remaining_slots = remaining;
            }
            chunks.push(RelatedChunkTrace {
                vector_id,
                via_node: via_node.clone(),
                hop,
                path_edges: path.finish(),
            });
            ControlFlow::Continue(())
        },
    )?;
    Ok(RelatedChunksWindow {
        chunks,
        truncated: truncated || result_limited,
    })
}

pub(crate) fn collect_related_chunks(
    neighbors: impl Fn(NeighborRequest) -> GraphResult<Vec<GraphNeighbor>>,
    request: RelatedChunksRequest,
    include_path: bool,
) -> GraphResult<Vec<RelatedChunkTrace>> {
    if request.limit == 0 {
        return Ok(Vec::new());
    }
    let mut chunks = Vec::new();
    let limit = request.limit;
    walk_related_chunks(
        neighbors,
        request,
        include_path,
        false,
        None,
        |vector_id, via_node, hop, path| {
            chunks.push(RelatedChunkTrace {
                vector_id,
                via_node: via_node.clone(),
                hop,
                path_edges: path.finish(),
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

// A path only needs to be assembled for an accepted hit or a queued node.
// In particular, rejected leaves never copy the path to their parent.
struct PathStep<'a> {
    prefix: &'a [GraphEdge],
    edge: Option<GraphEdge>,
}

impl PathStep<'_> {
    fn finish(self) -> Vec<GraphEdge> {
        let Some(edge) = self.edge else {
            return Vec::new();
        };
        let mut path = Vec::with_capacity(self.prefix.len() + 1);
        path.extend_from_slice(self.prefix);
        path.push(edge);
        path
    }
}

fn walk_related_chunks(
    read_neighbors: impl Fn(NeighborRequest) -> GraphResult<Vec<GraphNeighbor>>,
    request: RelatedChunksRequest,
    include_path: bool,
    report_fanout_limit: bool,
    deadline: Option<Instant>,
    mut visit: impl FnMut(VectorId, &GraphNodeId, u8, PathStep<'_>) -> ControlFlow<()>,
) -> GraphResult<bool> {
    check_read_deadline(deadline)?;
    if request.max_depth == 0 {
        return Ok(false);
    }
    if request.max_depth > 3 {
        return Err(GraphError::InvalidRequest(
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
        let neighbor_request = NeighborRequest::new(node_id)
            .with_direction(Direction::Both)
            .with_edge_kinds(request.edge_kinds.clone())
            .with_limit(neighbor_limit);
        let neighbors = read_neighbors(neighbor_request)?;
        // Peek past the fan-out without following an extra edge.
        truncated |= neighbors.len() > request.per_hop_limit;
        for neighbor in neighbors.into_iter().take(request.per_hop_limit) {
            check_read_deadline(deadline)?;
            let neighbor_id = neighbor.node.id;
            if !request.node_id.is_same_workspace(&neighbor_id) {
                continue;
            }
            let hop = depth + 1;
            let enqueue = hop < request.max_depth && visited.insert(neighbor_id.clone());
            let mut edge = include_path.then_some(neighbor.edge);
            if let Some(vector_id) = neighbor_id.as_chunk_vector_id() {
                if neighbor_id != request.node_id && seen_chunks.insert(vector_id.clone()) {
                    let step = PathStep {
                        prefix: &path,
                        edge: if enqueue { edge.clone() } else { edge.take() },
                    };
                    if visit(vector_id, &neighbor_id, hop, step).is_break() {
                        check_read_deadline(deadline)?;
                        return Ok(true);
                    }
                }
            }
            if enqueue {
                let step = PathStep {
                    prefix: &path,
                    edge,
                };
                queue.push_back((neighbor_id, hop, step.finish()));
            }
        }
    }

    check_read_deadline(deadline)?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NativeGraphIndex;
    use akidb_storage::RocksDbBackend;
    use std::sync::Arc;

    #[test]
    fn an_expired_window_does_not_consume_candidates() {
        let dir = tempfile::tempdir().unwrap();
        let graph = NativeGraphIndex::new(Arc::new(RocksDbBackend::open(dir.path()).unwrap()));
        let index: &dyn GraphIndex = &graph;
        let mut remaining_candidates = 2;
        let result = index.related_chunks_window_with_revisits_until(
            RelatedChunksRequest::new("seed"),
            true,
            &mut remaining_candidates,
            &|_| panic!("an expired traversal should never check candidate eligibility"),
            None,
            Some(Instant::now()),
        );
        assert!(matches!(result, Err(GraphError::Unavailable(_))));
        assert_eq!(remaining_candidates, 2);
    }

    #[test]
    fn a_full_result_window_can_revisit_an_admitted_chunk_after_a_rejected_new_one() {
        let dir = tempfile::tempdir().unwrap();
        let graph = NativeGraphIndex::new(Arc::new(RocksDbBackend::open(dir.path()).unwrap()));
        let mut batch =
            GraphMutationBatch::new().with_node(GraphNode::new("seed", NodeKind::Entity));
        for id in ["chunk:a-new", "chunk:z-admitted"] {
            batch = batch
                .with_node(GraphNode::new(id, NodeKind::Chunk))
                .with_edge(GraphEdge::new(id, "seed", id, EdgeKind::RelatedTo));
        }
        graph.upsert_batch(batch).unwrap();

        let request = RelatedChunksRequest::new("seed").with_limit(0);
        let revisit = |id: &VectorId| id.as_str() == "z-admitted";
        let mut remaining_candidates = 2;
        let window = graph
            .related_chunks_window_with_revisits(
                request.clone(),
                true,
                &mut remaining_candidates,
                &|_| true,
                Some(&revisit),
            )
            .unwrap();
        assert!(window.truncated);
        assert_eq!(remaining_candidates, 0);
        assert_eq!(window.chunks.len(), 1);
        assert_eq!(window.chunks[0].vector_id.as_str(), "z-admitted");
        assert_eq!(window.chunks[0].path_edges.len(), 1);

        let mut remaining_candidates = 1;
        let window = graph
            .related_chunks_window_with_revisits(
                request,
                false,
                &mut remaining_candidates,
                &|_| true,
                Some(&revisit),
            )
            .unwrap();
        assert!(window.truncated);
        assert!(window.chunks.is_empty());
    }
}
