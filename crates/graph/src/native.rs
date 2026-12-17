//! Native storage-backed graph index.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BinaryHeap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use akidb_common::{AkiDbError, VectorId};
use akidb_storage::{BatchOperation, StorageBackend};

use crate::error::{GraphError, GraphResult};
use crate::keys;
use crate::model::{
    DeleteNodeResult, Direction, DirectionOnEdge, EdgeKind, GraphEdge, GraphEdgeId,
    GraphMutationBatch, GraphNeighbor, GraphNode, GraphNodeId, GraphPath, GraphStats, NodeKind,
    RelatedChunk, RelatedChunkTrace,
};
use crate::query::{
    check_read_deadline, collect_related_chunks, collect_related_chunks_window, GraphIndex,
    NeighborRequest, PathExistsRequest, RelatedChunksRequest, RelatedChunksWindow, TwoHopRequest,
};

fn compare_neighbors(a: &GraphNeighbor, b: &GraphNeighbor) -> Ordering {
    b.edge
        .weight
        .partial_cmp(&a.edge.weight)
        .unwrap_or(Ordering::Equal)
        .then_with(|| a.node.id.as_str().cmp(b.node.id.as_str()))
        .then_with(|| a.edge.id.as_str().cmp(b.edge.id.as_str()))
}

struct RankedNeighbor {
    order: usize,
    neighbor: GraphNeighbor,
}

impl Ord for RankedNeighbor {
    fn cmp(&self, other: &Self) -> Ordering {
        compare_neighbors(&self.neighbor, &other.neighbor)
            .then_with(|| self.order.cmp(&other.order))
    }
}

impl PartialOrd for RankedNeighbor {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for RankedNeighbor {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for RankedNeighbor {}

/// RocksDB-compatible native graph index.
pub struct NativeGraphIndex<S: StorageBackend> {
    storage: Arc<S>,
    mutation_lock: Mutex<()>,
}

impl<S: StorageBackend> NativeGraphIndex<S> {
    pub fn new(storage: Arc<S>) -> Self {
        Self {
            storage,
            mutation_lock: Mutex::new(()),
        }
    }

    fn mutation_guard(&self) -> MutexGuard<'_, ()> {
        self.mutation_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn serialize<T: serde::Serialize>(value: &T) -> GraphResult<Vec<u8>> {
        Ok(serde_json::to_vec(value)?)
    }

    fn deserialize<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> GraphResult<T> {
        Ok(serde_json::from_slice(bytes)?)
    }

    /// Return every canonical node in deterministic key order.
    ///
    /// Generation-revision validation uses this to compute a logical digest
    /// without hashing RocksDB's engine-specific files or secondary indexes.
    pub fn all_nodes(&self) -> GraphResult<Vec<GraphNode>> {
        self.storage
            .scan_prefix_limited(keys::node_prefix(), None)?
            .into_iter()
            .map(|(_, value)| Self::deserialize::<GraphNode>(&value))
            .collect()
    }

    /// Return every canonical edge in deterministic key order.
    pub fn all_edges(&self) -> GraphResult<Vec<GraphEdge>> {
        self.storage
            .scan_prefix_limited(keys::edge_prefix(), None)?
            .into_iter()
            .map(|(_, value)| Self::deserialize::<GraphEdge>(&value))
            .collect()
    }

    /// Check for a canonical node without counting the whole graph.
    pub fn is_empty(&self) -> GraphResult<bool> {
        Ok(self
            .storage
            .scan_prefix_limited(keys::node_prefix(), Some(1))?
            .is_empty())
    }

    fn append_edge_refs(
        &self,
        prefix: &[u8],
        direction: DirectionOnEdge,
        deadline: Option<Instant>,
        refs: &mut Vec<(GraphEdgeId, DirectionOnEdge)>,
    ) -> GraphResult<()> {
        if deadline.is_none() {
            for (_, value) in self.storage.scan_prefix_limited(prefix, None)? {
                refs.push((Self::deserialize(&value)?, direction));
            }
            return Ok(());
        }

        check_read_deadline(deadline)?;
        let mut first_decode_error = None;
        let scan = self.storage.visit_prefix(prefix, |_, value| {
            check_read_deadline(deadline)
                .map_err(|error| akidb_common::AkiDbError::StorageError(error.to_string()))?;
            // Keep scanning after a decode error so a backend scan error wins,
            // as it does when the backend returns the whole prefix first.
            if first_decode_error.is_none() {
                match Self::deserialize(value) {
                    Ok(edge_id) => refs.push((edge_id, direction)),
                    Err(error) => first_decode_error = Some(error),
                }
            }
            Ok(())
        });
        check_read_deadline(deadline)?;
        scan?;
        first_decode_error.map_or(Ok(()), Err)
    }

    fn edge_refs_for_node(
        &self,
        node_id: &GraphNodeId,
        direction: Direction,
        kinds: &[EdgeKind],
        deadline: Option<Instant>,
    ) -> GraphResult<Vec<(GraphEdgeId, DirectionOnEdge)>> {
        let selected_kinds: Vec<Option<EdgeKind>> = if kinds.is_empty() {
            vec![None]
        } else {
            kinds.iter().copied().map(Some).collect()
        };

        let mut refs = Vec::new();
        for kind in selected_kinds {
            if matches!(direction, Direction::Out | Direction::Both) {
                self.append_edge_refs(
                    &keys::adjacency_prefix_out(node_id, kind),
                    DirectionOnEdge::Outgoing,
                    deadline,
                    &mut refs,
                )?;
            }
            if matches!(direction, Direction::In | Direction::Both) {
                self.append_edge_refs(
                    &keys::adjacency_prefix_in(node_id, kind),
                    DirectionOnEdge::Incoming,
                    deadline,
                    &mut refs,
                )?;
            }
        }
        Ok(refs)
    }

    fn graph_neighbor(
        &self,
        source: &GraphNodeId,
        edge_id: &GraphEdgeId,
        direction: DirectionOnEdge,
    ) -> GraphResult<Option<GraphNeighbor>> {
        let Some(edge) = self.get_edge(edge_id)? else {
            return Ok(None);
        };
        let Some(neighbor_id) = Self::neighbor_id(source, &edge, direction) else {
            return Ok(None);
        };
        let Some(node) = self.get_node(neighbor_id)? else {
            return Ok(None);
        };
        if !source.is_same_workspace(&node.id) {
            return Ok(None);
        }
        Ok(Some(GraphNeighbor {
            node,
            edge,
            direction,
        }))
    }

    fn neighbor_id<'a>(
        source: &GraphNodeId,
        edge: &'a GraphEdge,
        direction: DirectionOnEdge,
    ) -> Option<&'a GraphNodeId> {
        match direction {
            DirectionOnEdge::Outgoing if edge.from == *source => Some(&edge.to),
            DirectionOnEdge::Incoming if edge.to == *source => Some(&edge.from),
            _ => None,
        }
    }

    fn visit_neighbor_batch(
        &self,
        source: &GraphNodeId,
        batch: &[(usize, &(GraphEdgeId, DirectionOnEdge))],
        deadline: Option<Instant>,
        visit: &mut impl FnMut(usize, GraphNeighbor),
    ) -> GraphResult<()> {
        let edge_keys: Vec<_> = batch
            .iter()
            .map(|(_, (edge_id, _))| keys::edge_key(edge_id))
            .collect();
        let mut node_keys = Vec::with_capacity(batch.len());
        check_read_deadline(deadline)?;
        let edge_values = self.get_neighbor_records(&edge_keys)?;
        check_read_deadline(deadline)?;
        let edges: Vec<GraphResult<Option<GraphEdge>>> = edge_values
            .into_iter()
            .zip(batch)
            .map(|(bytes, (_, (_, direction)))| {
                let Some(bytes) = bytes? else {
                    return Ok(None);
                };
                let edge = Self::deserialize::<GraphEdge>(&bytes)?;
                let Some(id) = Self::neighbor_id(source, &edge, *direction) else {
                    return Ok(None);
                };
                node_keys.push(keys::node_key(id));
                Ok(Some(edge))
            })
            .collect();

        // Fetch both record types in batches, then handle each edge and its
        // node together in adjacency order. A later edge error must not hide
        // an earlier node error.
        check_read_deadline(deadline)?;
        let mut nodes = self.get_neighbor_records(&node_keys)?.into_iter();
        for (edge, (order, (_, direction))) in edges.into_iter().zip(batch) {
            check_read_deadline(deadline)?;
            let Some(edge) = edge? else {
                continue;
            };
            let Some(bytes) = nodes.next().transpose()?.flatten() else {
                continue;
            };
            let node = Self::deserialize::<GraphNode>(&bytes)?;
            if source.is_same_workspace(&node.id) {
                visit(
                    *order,
                    GraphNeighbor {
                        node,
                        edge,
                        direction: *direction,
                    },
                );
            }
        }
        Ok(())
    }

    fn get_neighbor_records(
        &self,
        keys: &[Vec<u8>],
    ) -> GraphResult<Vec<akidb_common::Result<Option<Vec<u8>>>>> {
        let values = self.storage.get_batch(keys);
        if values.len() != keys.len() {
            return Err(akidb_common::AkiDbError::StorageError(format!(
                "graph batch read returned {} slots for {} keys",
                values.len(),
                keys.len()
            ))
            .into());
        }
        Ok(values)
    }

    fn direct_related_chunks(
        &self,
        entity_id: &GraphNodeId,
        limit: usize,
    ) -> GraphResult<Vec<RelatedChunk>> {
        let entries = self
            .storage
            .scan_prefix_limited(&keys::chunk_prefix(entity_id), Some(limit))?;
        let mut chunks = Vec::with_capacity(entries.len());
        for (_, value) in entries {
            let node_id = Self::deserialize::<GraphNodeId>(&value)?;
            if !entity_id.is_same_workspace(&node_id) {
                continue;
            }
            if let Some(vector_id) = node_id.as_chunk_vector_id() {
                chunks.push(RelatedChunk {
                    vector_id,
                    via_node: node_id,
                });
            }
        }
        chunks.sort_by(|a, b| a.vector_id.as_str().cmp(b.vector_id.as_str()));
        chunks.dedup_by(|a, b| a.vector_id == b.vector_id);
        chunks.truncate(limit);
        Ok(chunks)
    }

    fn should_link_chunk(edge: &GraphEdge) -> bool {
        edge.to.as_chunk_vector_id().is_some()
            && matches!(
                edge.kind,
                EdgeKind::Calls
                    | EdgeKind::Contains
                    | EdgeKind::DependsOn
                    | EdgeKind::Imports
                    | EdgeKind::Mentions
                    | EdgeKind::ParentOf
                    | EdgeKind::RelatedTo
                    | EdgeKind::TestedBy
                    | EdgeKind::Tests
            )
    }

    fn node_upsert_operations(
        &self,
        mut node: GraphNode,
        merge_existing_properties: bool,
    ) -> GraphResult<Vec<BatchOperation>> {
        let mut operations = Vec::new();
        if let Some(existing) = self.get_node(&node.id)? {
            if merge_existing_properties {
                let mut properties = existing.properties.clone();
                properties.extend(node.properties);
                node.properties = properties;
            }
            node.created_at_ms = existing.created_at_ms;
            node.updated_at_ms = crate::model::current_timestamp_ms();
            if existing.kind != node.kind {
                operations.push(BatchOperation::Delete {
                    key: keys::kind_key(existing.kind, &node.id),
                });
            }
        }
        operations.extend([
            BatchOperation::Put {
                key: keys::node_key(&node.id),
                value: Self::serialize(&node)?,
            },
            BatchOperation::Put {
                key: keys::kind_key(node.kind, &node.id),
                value: Vec::new(),
            },
        ]);
        Ok(operations)
    }

    fn edge_delete_operations(edge: &GraphEdge) -> Vec<BatchOperation> {
        let mut operations = vec![
            BatchOperation::Delete {
                key: keys::edge_key(&edge.id),
            },
            BatchOperation::Delete {
                key: keys::adjacency_key_out(&edge.from, edge.kind, &edge.id),
            },
            BatchOperation::Delete {
                key: keys::adjacency_key_in(&edge.to, edge.kind, &edge.id),
            },
        ];
        if Self::should_link_chunk(edge) {
            operations.push(BatchOperation::Delete {
                key: keys::chunk_key(&edge.from, &edge.to),
            });
        }
        operations
    }

    fn edge_upsert_operations(&self, mut edge: GraphEdge) -> GraphResult<Vec<BatchOperation>> {
        if !edge.weight.is_finite() {
            return Err(GraphError::InvalidRequest(format!(
                "edge {} has non-finite weight",
                edge.id
            )));
        }
        if !edge.from.is_same_workspace(&edge.to) {
            return Err(GraphError::InvalidRequest(format!(
                "edge {} crosses graph workspace namespaces",
                edge.id
            )));
        }

        let mut operations = Vec::new();
        if let Some(existing) = self.get_edge(&edge.id)? {
            edge.created_at_ms = existing.created_at_ms;
            edge.updated_at_ms = crate::model::current_timestamp_ms();
            operations.extend(Self::edge_delete_operations(&existing));
        }
        operations.extend([
            BatchOperation::Put {
                key: keys::edge_key(&edge.id),
                value: Self::serialize(&edge)?,
            },
            BatchOperation::Put {
                key: keys::adjacency_key_out(&edge.from, edge.kind, &edge.id),
                value: Self::serialize(&edge.id)?,
            },
            BatchOperation::Put {
                key: keys::adjacency_key_in(&edge.to, edge.kind, &edge.id),
                value: Self::serialize(&edge.id)?,
            },
        ]);
        if Self::should_link_chunk(&edge) {
            operations.push(BatchOperation::Put {
                key: keys::chunk_key(&edge.from, &edge.to),
                value: Self::serialize(&edge.to)?,
            });
        }
        Ok(operations)
    }
}

impl<S: StorageBackend> GraphIndex for NativeGraphIndex<S> {
    fn upsert_node(&self, node: GraphNode) -> GraphResult<()> {
        self.upsert_batch(GraphMutationBatch::new().with_replaced_node(node))
    }

    fn upsert_edge(&self, edge: GraphEdge) -> GraphResult<()> {
        self.upsert_batch(GraphMutationBatch::new().with_edge(edge))
    }

    fn upsert_batch(&self, batch: GraphMutationBatch) -> GraphResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        let _mutation_guard = self.mutation_guard();

        // Merge duplicate nodes inside one projection unit. Later values win
        // for the same property, but richer properties from an earlier
        // projection are retained.
        let replace_nodes: HashSet<GraphNodeId> = batch.replace_nodes.into_iter().collect();
        let mut nodes = BTreeMap::<GraphNodeId, GraphNode>::new();
        for node in batch.nodes {
            match nodes.entry(node.id.clone()) {
                std::collections::btree_map::Entry::Vacant(entry) => {
                    entry.insert(node);
                }
                std::collections::btree_map::Entry::Occupied(mut entry) => {
                    let merged = entry.get_mut();
                    merged.kind = node.kind;
                    merged.properties.extend(node.properties);
                    merged.created_at_ms = merged.created_at_ms.min(node.created_at_ms);
                    merged.updated_at_ms = merged.updated_at_ms.max(node.updated_at_ms);
                }
            }
        }
        let edges: BTreeMap<GraphEdgeId, GraphEdge> = batch
            .edges
            .into_iter()
            .map(|edge| (edge.id.clone(), edge))
            .collect();

        let mut operations = Vec::new();
        for edge_id in batch
            .delete_edges
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>()
        {
            if let Some(edge) = self.get_edge(&edge_id)? {
                operations.extend(Self::edge_delete_operations(&edge));
            }
        }
        for node in nodes.into_values() {
            let merge_existing_properties = !replace_nodes.contains(&node.id);
            operations.extend(self.node_upsert_operations(node, merge_existing_properties)?);
        }
        for edge in edges.into_values() {
            operations.extend(self.edge_upsert_operations(edge)?);
        }
        self.storage.write_batch(operations)?;
        Ok(())
    }

    fn get_node(&self, node_id: &GraphNodeId) -> GraphResult<Option<GraphNode>> {
        self.storage
            .get(&keys::node_key(node_id))?
            .map(|bytes| Self::deserialize(&bytes))
            .transpose()
    }

    fn count_nodes_of_kind(&self, kind: NodeKind) -> GraphResult<u64> {
        Ok(self.storage.count_prefix(&keys::kind_prefix(kind))?)
    }

    fn visit_chunk_nodes(&self, visit: &mut dyn FnMut(&GraphNode)) -> GraphResult<bool> {
        let prefix = keys::node_prefix();
        let scan = self.storage.visit_prefix(prefix, |key, value| {
            let node: GraphNode = serde_json::from_slice(value)
                .map_err(|error| AkiDbError::SerializationError(error.to_string()))?;
            if key.strip_prefix(prefix) != Some(node.id.as_str().as_bytes()) {
                return Err(AkiDbError::SerializationError(format!(
                    "graph node ID {} does not match its canonical storage key",
                    node.id
                )));
            }
            if node.kind == NodeKind::Chunk {
                visit(&node);
            }
            Ok(())
        });
        match scan {
            Ok(()) => Ok(true),
            Err(AkiDbError::SerializationError(error)) => Err(GraphError::Serialization(error)),
            Err(error) => Err(error.into()),
        }
    }

    fn get_edge(&self, edge_id: &GraphEdgeId) -> GraphResult<Option<GraphEdge>> {
        self.storage
            .get(&keys::edge_key(edge_id))?
            .map(|bytes| Self::deserialize(&bytes))
            .transpose()
    }

    fn delete_node(&self, node_id: &GraphNodeId) -> GraphResult<DeleteNodeResult> {
        let _mutation_guard = self.mutation_guard();
        let Some(node) = self.get_node(node_id)? else {
            return Ok(DeleteNodeResult::default());
        };

        let mut edge_ids: HashSet<GraphEdgeId> = HashSet::new();
        for (edge_id, _) in self.edge_refs_for_node(node_id, Direction::Both, &[], None)? {
            edge_ids.insert(edge_id);
        }

        let mut operations = Vec::new();
        let mut edges_deleted = 0usize;
        for edge_id in &edge_ids {
            if let Some(edge) = self.get_edge(edge_id)? {
                operations.extend(Self::edge_delete_operations(&edge));
                edges_deleted += 1;
            }
        }

        operations.extend([
            BatchOperation::Delete {
                key: keys::node_key(node_id),
            },
            BatchOperation::Delete {
                key: keys::kind_key(node.kind, node_id),
            },
        ]);
        self.storage.write_batch(operations)?;

        Ok(DeleteNodeResult {
            deleted: true,
            edges_deleted,
        })
    }

    fn delete_edge(&self, edge_id: &GraphEdgeId) -> GraphResult<bool> {
        let _mutation_guard = self.mutation_guard();
        let Some(edge) = self.get_edge(edge_id)? else {
            return Ok(false);
        };
        self.storage
            .write_batch(Self::edge_delete_operations(&edge))?;
        Ok(true)
    }

    fn neighbors(&self, request: NeighborRequest) -> GraphResult<Vec<GraphNeighbor>> {
        self.neighbors_until(request, None)
    }

    fn neighbors_until(
        &self,
        request: NeighborRequest,
        deadline: Option<Instant>,
    ) -> GraphResult<Vec<GraphNeighbor>> {
        check_read_deadline(deadline)?;
        if request.limit == 0 {
            return Ok(Vec::new());
        }

        // Read every edge of this node before ranking: the adjacency scan
        // returns edges in key order, so capping it here would decide the result
        // by edge-id sort order and could drop higher-weight edges (and make
        // `min_weight` reject a set that had qualifying edges).
        let edge_refs = self.edge_refs_for_node(
            &request.node_id,
            request.direction,
            &request.edge_kinds,
            deadline,
        )?;
        let mut seen_edges = HashSet::new();
        let mut neighbors = Vec::new();
        let mut top_neighbors = BinaryHeap::new();
        // A heap limits the retained records and comparisons when the caller
        // needs a small fraction of the adjacency list. A full page uses the
        // stable sort directly.
        let use_heap = request.limit <= edge_refs.len() / 2;

        let mut consider = |order, neighbor: GraphNeighbor| {
            if !request
                .min_weight
                .is_none_or(|min_weight| neighbor.edge.weight >= min_weight)
            {
                return;
            }

            if use_heap {
                let ranked = RankedNeighbor { order, neighbor };
                if top_neighbors.len() < request.limit {
                    top_neighbors.push(ranked);
                } else if let Some(mut worst) = top_neighbors.peek_mut() {
                    if ranked < *worst {
                        *worst = ranked;
                    }
                }
            } else {
                neighbors.push(neighbor);
            }
        };
        let mut unique_edges =
            edge_refs
                .iter()
                .enumerate()
                .filter_map(|(order, record @ (edge_id, _))| {
                    if let Err(error) = check_read_deadline(deadline) {
                        return Some(Err(error));
                    }
                    seen_edges.insert(edge_id).then_some(Ok((order, record)))
                });

        let batch_size = self.storage.preferred_get_batch_size().clamp(1, 32);
        if batch_size > 1 && edge_refs.len() >= batch_size {
            let mut batch = Vec::with_capacity(batch_size);
            loop {
                for entry in unique_edges.by_ref().take(batch_size) {
                    batch.push(entry?);
                }
                if batch.is_empty() {
                    break;
                }
                self.visit_neighbor_batch(&request.node_id, &batch, deadline, &mut consider)?;
                batch.clear();
            }
        } else {
            for entry in unique_edges {
                let (order, (edge_id, direction)) = entry?;
                if let Some(neighbor) =
                    self.graph_neighbor(&request.node_id, edge_id, *direction)?
                {
                    consider(order, neighbor);
                }
            }
        }

        check_read_deadline(deadline)?;
        if use_heap {
            neighbors = top_neighbors
                .into_sorted_vec()
                .into_iter()
                .map(|item| item.neighbor)
                .collect();
        } else {
            neighbors.sort_by(compare_neighbors);
            neighbors.truncate(request.limit);
        }
        check_read_deadline(deadline)?;
        Ok(neighbors)
    }

    fn two_hop(&self, request: TwoHopRequest) -> GraphResult<Vec<GraphPath>> {
        if request.limit == 0 {
            return Ok(Vec::new());
        }

        let first_hop = self.neighbors(
            NeighborRequest::new(request.node_id.clone())
                .with_direction(Direction::Out)
                .with_edge_kinds(request.edge_kinds.clone())
                .with_limit(request.first_hop_limit),
        )?;

        let mut paths = Vec::new();
        for first in first_hop {
            let second_hop = self.neighbors(
                NeighborRequest::new(first.node.id.clone())
                    .with_direction(Direction::Out)
                    .with_edge_kinds(request.edge_kinds.clone())
                    .with_limit(request.second_hop_limit),
            )?;

            for second in second_hop {
                let score = (first.edge.weight + second.edge.weight) / 2.0;
                paths.push(GraphPath {
                    nodes: vec![first.node.clone(), second.node],
                    edges: vec![first.edge.clone(), second.edge],
                    score,
                });
            }
        }

        paths.sort_by(|a, b| {
            b.score
                .partial_cmp(&a.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    let a_id = a.nodes.last().map(|n| n.id.as_str()).unwrap_or_default();
                    let b_id = b.nodes.last().map(|n| n.id.as_str()).unwrap_or_default();
                    a_id.cmp(b_id)
                })
        });
        paths.truncate(request.limit);
        Ok(paths)
    }

    fn related_chunks(
        &self,
        entity_id: &GraphNodeId,
        limit: usize,
    ) -> GraphResult<Vec<RelatedChunk>> {
        if limit == 0 {
            return Ok(Vec::new());
        }

        let mut chunks = Vec::new();
        let mut seen = HashSet::new();
        let one_hop = self.neighbors(
            NeighborRequest::new(entity_id.clone())
                .with_direction(Direction::Both)
                .with_limit(limit.saturating_mul(8)),
        )?;
        for neighbor in one_hop {
            if let Some(vector_id) = neighbor.node.id.as_chunk_vector_id() {
                if seen.insert(vector_id.clone()) {
                    chunks.push(RelatedChunk {
                        vector_id,
                        via_node: neighbor.node.id,
                    });
                }
            }
            if chunks.len() >= limit {
                break;
            }
        }

        if chunks.len() >= limit {
            return Ok(chunks);
        }

        for chunk in self.direct_related_chunks(entity_id, limit)? {
            if seen.insert(chunk.vector_id.clone()) {
                chunks.push(chunk);
            }
            if chunks.len() >= limit {
                break;
            }
        }
        chunks.truncate(limit);
        Ok(chunks)
    }

    fn related_chunks_with_optional_trace(
        &self,
        request: RelatedChunksRequest,
        include_path: bool,
    ) -> GraphResult<Vec<RelatedChunkTrace>> {
        collect_related_chunks(self, request, include_path)
    }

    fn related_chunks_window_with_revisits_until(
        &self,
        request: RelatedChunksRequest,
        include_path: bool,
        remaining_candidates: &mut usize,
        eligible: &dyn Fn(&VectorId) -> bool,
        revisit: Option<&dyn Fn(&VectorId) -> bool>,
        deadline: Option<Instant>,
    ) -> GraphResult<RelatedChunksWindow> {
        collect_related_chunks_window(
            self,
            request,
            include_path,
            remaining_candidates,
            eligible,
            revisit,
            deadline,
        )
    }

    fn path_exists(&self, request: PathExistsRequest) -> GraphResult<bool> {
        if request.max_depth == 0 {
            return Ok(request.from == request.to);
        }
        if request.max_depth > 3 {
            return Err(GraphError::InvalidRequest(
                "path_exists max_depth is capped at 3".to_string(),
            ));
        }

        let mut visited = HashSet::new();
        let mut queue = VecDeque::from([(request.from.clone(), 0u8)]);
        visited.insert(request.from);

        while let Some((node_id, depth)) = queue.pop_front() {
            if node_id == request.to {
                return Ok(true);
            }
            if depth >= request.max_depth {
                continue;
            }
            let neighbors = self.neighbors(
                NeighborRequest::new(node_id)
                    .with_direction(Direction::Out)
                    .with_edge_kinds(request.edge_kinds.clone())
                    .with_limit(256),
            )?;
            for neighbor in neighbors {
                if visited.insert(neighbor.node.id.clone()) {
                    queue.push_back((neighbor.node.id, depth + 1));
                }
            }
        }

        Ok(false)
    }

    fn stats(&self) -> GraphResult<GraphStats> {
        Ok(GraphStats {
            nodes: self.storage.count_prefix(keys::node_prefix())?,
            edges: self.storage.count_prefix(keys::edge_prefix())?,
            chunk_links: self.storage.count_prefix(keys::chunk_all_prefix())?,
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use akidb_storage::RocksDbBackend;
    use serde_json::json;
    use tempfile::tempdir;

    use super::*;
    use crate::model::NodeKind;

    fn index() -> (tempfile::TempDir, NativeGraphIndex<RocksDbBackend>) {
        let dir = tempdir().unwrap();
        let backend = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
        (dir, NativeGraphIndex::new(backend))
    }

    fn node(id: &str, kind: NodeKind) -> GraphNode {
        GraphNode::new(id, kind)
    }

    fn edge(id: &str, from: &str, to: &str, kind: EdgeKind, weight: f32) -> GraphEdge {
        GraphEdge::new(id, from, to, kind).with_weight(weight)
    }

    #[test]
    fn test_upsert_and_get_node() {
        let (_dir, graph) = index();
        let node =
            node("file:src/main.rs", NodeKind::File).with_property("path", json!("src/main.rs"));
        graph.upsert_node(node.clone()).unwrap();

        let got = graph
            .get_node(&GraphNodeId::from("file:src/main.rs"))
            .unwrap();
        assert_eq!(got.unwrap().properties["path"], json!("src/main.rs"));
    }

    #[test]
    fn test_visit_chunk_nodes_streams_canonical_chunks_in_key_order() {
        let (_dir, graph) = index();
        let default_chunk = GraphNodeId::new("chunk:reference");
        let scoped_chunk = GraphNodeId::scoped("書庫:one", "chunk:active");
        let batch = GraphMutationBatch::new()
            .with_node(GraphNode::new(scoped_chunk.clone(), NodeKind::Chunk))
            .with_node(GraphNode::new(default_chunk.clone(), NodeKind::Chunk))
            .with_node(node("file:source", NodeKind::File));
        graph.upsert_batch(batch).unwrap();

        // Canonical records determine membership even if the kind index drifts.
        graph
            .storage
            .delete(&keys::kind_key(NodeKind::Chunk, &scoped_chunk))
            .unwrap();
        graph
            .storage
            .put(
                &keys::kind_key(NodeKind::Chunk, &GraphNodeId::new("chunk:index-only")),
                b"",
            )
            .unwrap();

        let index: &dyn GraphIndex = &graph;
        let mut ids = Vec::new();
        assert!(index
            .visit_chunk_nodes(&mut |node| ids.push(node.id.clone()))
            .unwrap());
        assert_eq!(ids, [default_chunk, scoped_chunk]);
    }

    #[test]
    fn test_visit_chunk_nodes_rejects_corrupt_canonical_records() {
        let (_dir, graph) = index();
        let key = keys::node_key(&GraphNodeId::new("chunk:expected"));
        graph.storage.put(&key, b"invalid node").unwrap();
        let mut unexpected = |_: &GraphNode| panic!("an invalid node should not reach the visitor");
        assert!(matches!(
            graph.visit_chunk_nodes(&mut unexpected),
            Err(GraphError::Serialization(_))
        ));

        let other = node("chunk:other", NodeKind::Chunk);
        graph
            .storage
            .put(&key, &serde_json::to_vec(&other).unwrap())
            .unwrap();
        assert!(matches!(
            graph.visit_chunk_nodes(&mut unexpected),
            Err(GraphError::Serialization(message)) if message.contains("canonical storage key")
        ));
    }

    #[test]
    fn test_batch_merges_duplicate_node_properties() {
        let (_dir, graph) = index();
        let mut first =
            node("entity:invoice", NodeKind::Entity).with_property("canonical_id", json!("INV-1"));
        first.created_at_ms = 7;
        first.updated_at_ms = 7;
        let second =
            node("entity:invoice", NodeKind::Entity).with_property("tenant_id", json!("tenant-a"));

        graph
            .upsert_batch(GraphMutationBatch::new().with_node(first).with_node(second))
            .unwrap();

        let stored = graph
            .get_node(&GraphNodeId::from("entity:invoice"))
            .unwrap()
            .unwrap();
        assert_eq!(stored.properties["canonical_id"], json!("INV-1"));
        assert_eq!(stored.properties["tenant_id"], json!("tenant-a"));
        assert_eq!(stored.created_at_ms, 7);
    }

    #[test]
    fn test_placeholder_merge_preserves_data_but_authoritative_upsert_replaces_it() {
        let (_dir, graph) = index();
        graph
            .upsert_node(
                node("chunk:evidence", NodeKind::Chunk)
                    .with_property("source_uri", json!("s3://docs/evidence.pdf")),
            )
            .unwrap();
        graph
            .upsert_batch(
                GraphMutationBatch::new().with_node(
                    node("chunk:evidence", NodeKind::Chunk)
                        .with_property("vector_id", json!("evidence")),
                ),
            )
            .unwrap();

        let merged = graph
            .get_node(&GraphNodeId::from("chunk:evidence"))
            .unwrap()
            .unwrap();
        assert_eq!(
            merged.properties["source_uri"],
            json!("s3://docs/evidence.pdf")
        );
        assert_eq!(merged.properties["vector_id"], json!("evidence"));

        graph
            .upsert_node(
                node("chunk:evidence", NodeKind::Chunk)
                    .with_property("source_uri", json!("s3://docs/replacement.pdf")),
            )
            .unwrap();
        let replaced = graph
            .get_node(&GraphNodeId::from("chunk:evidence"))
            .unwrap()
            .unwrap();
        assert_eq!(
            replaced.properties["source_uri"],
            json!("s3://docs/replacement.pdf")
        );
        assert!(!replaced.properties.contains_key("vector_id"));
    }

    #[test]
    fn test_invalid_batch_is_not_partially_committed() {
        let (_dir, graph) = index();
        let batch = GraphMutationBatch::new()
            .with_node(node("entity:a", NodeKind::Entity))
            .with_node(node("chunk:a", NodeKind::Chunk))
            .with_edge(edge(
                "invalid",
                "entity:a",
                "chunk:a",
                EdgeKind::Mentions,
                f32::NAN,
            ));

        assert!(matches!(
            graph.upsert_batch(batch),
            Err(GraphError::InvalidRequest(_))
        ));
        assert_eq!(graph.stats().unwrap(), GraphStats::default());
    }

    #[test]
    fn test_cross_workspace_edge_is_rejected_without_partial_state() {
        let (_dir, graph) = index();
        let a = GraphNodeId::scoped("workspace-a", "entity:customer");
        let b = GraphNodeId::scoped("workspace-b", "chunk:evidence");
        let batch = GraphMutationBatch::new()
            .with_node(GraphNode::new(a.clone(), NodeKind::Entity))
            .with_node(GraphNode::new(b.clone(), NodeKind::Chunk))
            .with_edge(GraphEdge::new("cross-workspace", a, b, EdgeKind::Mentions));

        assert!(matches!(
            graph.upsert_batch(batch),
            Err(GraphError::InvalidRequest(message))
                if message.contains("crosses graph workspace")
        ));
        assert_eq!(graph.stats().unwrap(), GraphStats::default());
    }

    #[test]
    fn test_batch_atomically_replaces_projection_edges() {
        let (_dir, graph) = index();
        graph
            .upsert_batch(
                GraphMutationBatch::new()
                    .with_node(node("entity:invoice", NodeKind::Entity))
                    .with_node(node("chunk:old", NodeKind::Chunk))
                    .with_edge(edge(
                        "old-evidence",
                        "entity:invoice",
                        "chunk:old",
                        EdgeKind::Mentions,
                        1.0,
                    )),
            )
            .unwrap();

        graph
            .upsert_batch(
                GraphMutationBatch::new()
                    .with_deleted_edge("old-evidence")
                    .with_node(node("chunk:new", NodeKind::Chunk))
                    .with_edge(edge(
                        "new-evidence",
                        "entity:invoice",
                        "chunk:new",
                        EdgeKind::Mentions,
                        1.0,
                    )),
            )
            .unwrap();

        let related = graph
            .related_chunks(&GraphNodeId::from("entity:invoice"), 10)
            .unwrap();
        assert_eq!(related.len(), 1);
        assert_eq!(related[0].vector_id.as_str(), "new");
        assert!(graph
            .get_edge(&GraphEdgeId::from("old-evidence"))
            .unwrap()
            .is_none());
    }

    #[test]
    fn test_related_chunks_with_depth_reaches_two_hop_chunk() {
        let (_dir, graph) = index();
        graph
            .upsert_batch(
                GraphMutationBatch::new()
                    .with_node(node("entity:customer", NodeKind::Entity))
                    .with_node(node("entity:ticket", NodeKind::Entity))
                    .with_node(node("chunk:evidence", NodeKind::Chunk))
                    .with_edge(edge(
                        "customer-ticket",
                        "entity:customer",
                        "entity:ticket",
                        EdgeKind::RelatedTo,
                        1.0,
                    ))
                    .with_edge(edge(
                        "ticket-evidence",
                        "entity:ticket",
                        "chunk:evidence",
                        EdgeKind::Mentions,
                        1.0,
                    )),
            )
            .unwrap();

        assert!(graph
            .related_chunks_with_depth(
                RelatedChunksRequest::new("entity:customer")
                    .with_max_depth(1)
                    .with_limit(10),
            )
            .unwrap()
            .is_empty());
        let related = graph
            .related_chunks_with_depth(
                RelatedChunksRequest::new("entity:customer")
                    .with_max_depth(2)
                    .with_limit(10),
            )
            .unwrap();
        assert_eq!(related.len(), 1);
        assert_eq!(related[0].vector_id.as_str(), "evidence");
    }

    #[test]
    fn test_related_chunks_optional_paths_match_traced_order_and_hops() {
        let (_dir, graph) = index();
        let scoped = |id| GraphNodeId::scoped("workspace-a", id);
        let mut batch = GraphMutationBatch::new();
        for (id, kind) in [
            ("chunk:seed", NodeKind::Chunk),
            ("chunk:direct", NodeKind::Chunk),
            ("chunk:terminal", NodeKind::Chunk),
            ("entity:preferred", NodeKind::Entity),
            ("entity:alternate", NodeKind::Entity),
        ] {
            batch = batch.with_node(GraphNode::new(scoped(id), kind));
        }
        for (id, from, to, weight) in [
            ("direct", "chunk:seed", "chunk:direct", 1.0),
            ("preferred", "chunk:seed", "entity:preferred", 0.8),
            ("alternate", "chunk:seed", "entity:alternate", 0.5),
            ("evidence", "entity:preferred", "chunk:terminal", 1.0),
            ("other-evidence", "entity:alternate", "chunk:terminal", 1.0),
        ] {
            batch = batch.with_edge(
                GraphEdge::new(id, scoped(from), scoped(to), EdgeKind::RelatedTo)
                    .with_weight(weight),
            );
        }
        graph.upsert_batch(batch).unwrap();

        let request = RelatedChunksRequest::new(scoped("chunk:seed"))
            .with_max_depth(3)
            .with_per_hop_limit(3);
        let traced = graph
            .related_chunks_with_optional_trace(request.clone(), true)
            .unwrap();
        let without_paths = graph
            .related_chunks_with_optional_trace(request, false)
            .unwrap();
        assert_eq!(traced.len(), 2);
        assert_eq!(without_paths.len(), traced.len());
        for (traced, untraced) in traced.iter().zip(&without_paths) {
            assert_eq!(untraced.vector_id, traced.vector_id);
            assert_eq!(untraced.via_node, traced.via_node);
            assert_eq!(untraced.hop, traced.hop);
            assert!(untraced.path_edges.is_empty());
        }
        assert_eq!(traced[0].vector_id.as_str(), "direct");
        assert_eq!(traced[0].hop, 1);
        assert_eq!(traced[1].vector_id.as_str(), "terminal");
        assert_eq!(traced[1].hop, 2);
        assert_eq!(
            traced[1]
                .path_edges
                .iter()
                .map(|edge| edge.id.as_str())
                .collect::<Vec<_>>(),
            ["preferred", "evidence"]
        );
    }

    #[test]
    fn test_neighbors_by_type_and_direction() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("symbol:a", NodeKind::Function))
            .unwrap();
        graph
            .upsert_node(node("symbol:b", NodeKind::Function))
            .unwrap();
        graph.upsert_node(node("file:x", NodeKind::File)).unwrap();
        graph
            .upsert_edge(edge("e1", "symbol:a", "symbol:b", EdgeKind::Calls, 0.8))
            .unwrap();
        graph
            .upsert_edge(edge("e2", "symbol:a", "file:x", EdgeKind::Contains, 0.9))
            .unwrap();

        let neighbors = graph
            .neighbors(
                NeighborRequest::new("symbol:a")
                    .with_direction(Direction::Out)
                    .with_edge_kinds(vec![EdgeKind::Calls])
                    .with_limit(10),
            )
            .unwrap();

        assert_eq!(neighbors.len(), 1);
        assert_eq!(neighbors[0].node.id, GraphNodeId::from("symbol:b"));
        assert_eq!(neighbors[0].edge.kind, EdgeKind::Calls);

        let incoming = graph
            .neighbors(
                NeighborRequest::new("symbol:b")
                    .with_direction(Direction::In)
                    .with_limit(10),
            )
            .unwrap();
        assert_eq!(incoming[0].node.id, GraphNodeId::from("symbol:a"));
    }

    #[test]
    fn test_neighbors_limit_not_consumed_by_prefixed_node_id() {
        let (_dir, graph) = index();
        graph.upsert_node(node("a", NodeKind::Entity)).unwrap();
        graph.upsert_node(node("target", NodeKind::Entity)).unwrap();
        graph.upsert_node(node("a:b", NodeKind::Entity)).unwrap();
        for index in 0..8 {
            let sibling = format!("sibling:{index}");
            graph.upsert_node(node(&sibling, NodeKind::Entity)).unwrap();
            graph
                .upsert_edge(edge(
                    &format!("sibling-edge:{index}"),
                    "a:b",
                    &sibling,
                    EdgeKind::RelatedTo,
                    1.0,
                ))
                .unwrap();
        }
        graph
            .upsert_edge(edge("real", "a", "target", EdgeKind::RelatedTo, 0.5))
            .unwrap();

        let neighbors = graph
            .neighbors(
                NeighborRequest::new("a")
                    .with_direction(Direction::Out)
                    .with_limit(1),
            )
            .unwrap();

        assert_eq!(neighbors.len(), 1);
        assert_eq!(neighbors[0].node.id, GraphNodeId::from("target"));
    }

    #[test]
    fn test_neighbors_ranks_every_edge_before_applying_the_limit() {
        let (_dir, graph) = index();
        graph.upsert_node(node("hub", NodeKind::Entity)).unwrap();

        // Edge ids sort ahead of the heavy edge, so a candidate cap applied
        // before ranking would hide it.
        for index in 0..6 {
            let peer = format!("peer:{index}");
            graph.upsert_node(node(&peer, NodeKind::Entity)).unwrap();
            graph
                .upsert_edge(edge(
                    &format!("a{index}"),
                    "hub",
                    &peer,
                    EdgeKind::RelatedTo,
                    0.1,
                ))
                .unwrap();
        }
        graph.upsert_node(node("heavy", NodeKind::Entity)).unwrap();
        graph
            .upsert_edge(edge("z-heavy", "hub", "heavy", EdgeKind::RelatedTo, 0.9))
            .unwrap();

        let neighbors = graph
            .neighbors(
                NeighborRequest::new("hub")
                    .with_direction(Direction::Out)
                    .with_limit(1),
            )
            .unwrap();

        assert_eq!(neighbors.len(), 1);
        assert_eq!(neighbors[0].node.id, GraphNodeId::from("heavy"));

        // The same cap must not hide a `min_weight` match either.
        let filtered = graph
            .neighbors(
                NeighborRequest::new("hub")
                    .with_direction(Direction::Out)
                    .with_min_weight(0.5)
                    .with_limit(1),
            )
            .unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].node.id, GraphNodeId::from("heavy"));
    }

    #[test]
    fn test_high_degree_neighbors_match_the_full_weighted_order() {
        let (_dir, graph) = index();
        let mut batch = GraphMutationBatch::new().with_node(node("hub", NodeKind::Entity));
        for index in 0..256 {
            let peer = format!("peer:{index:03}");
            batch = batch
                .with_node(node(&peer, NodeKind::Entity))
                .with_edge(edge(
                    &format!("low:{index:03}"),
                    "hub",
                    &peer,
                    EdgeKind::RelatedTo,
                    0.1,
                ));
        }
        for (id, from, to, weight) in [
            ("late-heavy", "hub", "peer:010", 1.0),
            ("tie-a", "peer:001", "hub", 0.9),
            ("tie-b", "hub", "peer:001", 0.9),
            ("earlier-edge-id", "hub", "peer:002", 0.9),
        ] {
            batch = batch.with_edge(edge(id, from, to, EdgeKind::RelatedTo, weight));
        }
        graph.upsert_batch(batch).unwrap();

        let full = graph
            .neighbors(NeighborRequest::new("hub").with_limit(260))
            .unwrap();
        assert_eq!(
            full[..4]
                .iter()
                .map(|neighbor| neighbor.edge.id.as_str())
                .collect::<Vec<_>>(),
            ["late-heavy", "tie-a", "tie-b", "earlier-edge-id"],
        );
        assert_eq!(full[1].direction, DirectionOnEdge::Incoming);
        for deadline in [None, Some(Instant::now() + Duration::from_secs(60))] {
            for limit in [1, 3, 8, 130, 131, 260] {
                let bounded = graph
                    .neighbors_until(NeighborRequest::new("hub").with_limit(limit), deadline)
                    .unwrap();
                assert_eq!(
                    bounded
                        .iter()
                        .map(|neighbor| (&neighbor.node.id, &neighbor.edge.id, neighbor.direction))
                        .collect::<Vec<_>>(),
                    full[..limit]
                        .iter()
                        .map(|neighbor| (&neighbor.node.id, &neighbor.edge.id, neighbor.direction))
                        .collect::<Vec<_>>(),
                    "limit {limit}, deadline {deadline:?}"
                );
            }
        }

        let filtered = graph
            .neighbors(
                NeighborRequest::new("hub")
                    .with_min_weight(0.9)
                    .with_limit(8),
            )
            .unwrap();
        assert_eq!(filtered.len(), 4);
        assert_eq!(filtered[3].edge.id.as_str(), "earlier-edge-id");
    }

    #[test]
    fn test_bounded_neighbors_still_validate_records_below_the_rank_cutoff() {
        let (_dir, graph) = index();
        let mut batch = GraphMutationBatch::new().with_node(node("hub", NodeKind::Entity));
        for (id, weight) in [("first", 1.0), ("last", 0.1)] {
            batch = batch.with_node(node(id, NodeKind::Entity)).with_edge(edge(
                id,
                "hub",
                id,
                EdgeKind::RelatedTo,
                weight,
            ));
        }
        graph.upsert_batch(batch).unwrap();
        let req = NeighborRequest::new("hub")
            .with_min_weight(0.9)
            .with_limit(1);

        let key = keys::node_key(&GraphNodeId::new("last"));
        graph.storage.delete(&key).unwrap();
        let remaining = graph.neighbors(req.clone()).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].edge.id.as_str(), "first");

        graph.storage.put(&key, b"invalid graph node").unwrap();
        assert!(matches!(
            graph.neighbors(req),
            Err(GraphError::Serialization(_))
        ));
    }

    #[test]
    fn test_batched_neighbors_reports_an_earlier_node_error_before_a_later_edge_error() {
        let (_dir, graph) = index();
        let mut batch = GraphMutationBatch::new().with_node(node("hub", NodeKind::Entity));
        for i in 0..64 {
            let id = format!("peer:{i:02}");
            batch = batch.with_node(node(&id, NodeKind::Entity)).with_edge(edge(
                &id,
                "hub",
                &id,
                EdgeKind::RelatedTo,
                0.1,
            ));
        }
        graph.upsert_batch(batch).unwrap();
        let earlier_node = GraphNodeId::from("peer:00");
        graph
            .storage
            .put(&keys::node_key(&earlier_node), b"null")
            .unwrap();
        graph
            .storage
            .put(&keys::edge_key(&GraphEdgeId::from("peer:01")), b"false")
            .unwrap();
        let expected_error = graph.get_node(&earlier_node).unwrap_err().to_string();
        for deadline in [None, Some(Instant::now() + Duration::from_secs(60))] {
            let result = graph.neighbors_until(
                NeighborRequest::new("hub")
                    .with_limit(1)
                    .with_min_weight(0.9),
                deadline,
            );
            assert_eq!(result.unwrap_err().to_string(), expected_error);
        }
    }

    #[test]
    fn test_two_hop_and_path_exists() {
        let (_dir, graph) = index();
        for id in ["a", "b", "c"] {
            graph.upsert_node(node(id, NodeKind::Entity)).unwrap();
        }
        graph
            .upsert_edge(edge("ab", "a", "b", EdgeKind::RelatedTo, 1.0))
            .unwrap();
        graph
            .upsert_edge(edge("bc", "b", "c", EdgeKind::RelatedTo, 0.5))
            .unwrap();

        let paths = graph.two_hop(TwoHopRequest::new("a")).unwrap();
        assert_eq!(paths.len(), 1);
        assert_eq!(paths[0].nodes.last().unwrap().id, GraphNodeId::from("c"));
        assert!(graph
            .path_exists(PathExistsRequest::new("a", "c", 2))
            .unwrap());
        assert!(!graph
            .path_exists(PathExistsRequest::new("c", "a", 2))
            .unwrap());
    }

    #[test]
    fn test_related_chunks_direct_mapping_and_delete_edge() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("entity:mtp", NodeKind::Entity))
            .unwrap();
        graph
            .upsert_node(node("chunk:vec-1", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_edge(edge(
                "mention",
                "entity:mtp",
                "chunk:vec-1",
                EdgeKind::Mentions,
                1.0,
            ))
            .unwrap();

        let chunks = graph
            .related_chunks(&GraphNodeId::from("entity:mtp"), 10)
            .unwrap();
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].vector_id.as_str(), "vec-1");

        assert!(graph.delete_edge(&GraphEdgeId::from("mention")).unwrap());
        assert!(graph
            .related_chunks(&GraphNodeId::from("entity:mtp"), 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_related_chunks_does_not_match_prefixed_entity_id() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("entity:a", NodeKind::Entity))
            .unwrap();
        graph
            .upsert_node(node("entity:a:b", NodeKind::Entity))
            .unwrap();
        graph
            .upsert_node(node("chunk:sibling", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_edge(edge(
                "sibling-chunk",
                "entity:a:b",
                "chunk:sibling",
                EdgeKind::Mentions,
                1.0,
            ))
            .unwrap();

        assert!(graph
            .related_chunks(&GraphNodeId::from("entity:a"), 1)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_upsert_edge_replaces_stale_adjacency_and_chunk_link() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("entity:mtp", NodeKind::Entity))
            .unwrap();
        graph
            .upsert_node(node("chunk:old", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_node(node("chunk:new", NodeKind::Chunk))
            .unwrap();

        graph
            .upsert_edge(edge(
                "edge:mtp-chunk",
                "entity:mtp",
                "chunk:old",
                EdgeKind::Mentions,
                0.4,
            ))
            .unwrap();
        graph
            .upsert_edge(edge(
                "edge:mtp-chunk",
                "entity:mtp",
                "chunk:new",
                EdgeKind::RelatedTo,
                0.9,
            ))
            .unwrap();

        let stale_kind_neighbors = graph
            .neighbors(
                NeighborRequest::new("entity:mtp")
                    .with_direction(Direction::Out)
                    .with_edge_kinds(vec![EdgeKind::Mentions]),
            )
            .unwrap();
        assert!(
            stale_kind_neighbors.is_empty(),
            "old edge-kind adjacency must be removed on edge replacement"
        );

        let chunks = graph
            .related_chunks(&GraphNodeId::from("entity:mtp"), 10)
            .unwrap();
        assert_eq!(
            chunks,
            vec![RelatedChunk {
                vector_id: akidb_common::VectorId::new("new"),
                via_node: GraphNodeId::from("chunk:new"),
            }],
            "old direct chunk link must be removed on edge replacement"
        );
    }

    #[test]
    fn test_related_chunks_includes_incoming_chunk_edges() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("chunk:vec-1", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_node(node("person:Akira", NodeKind::Person))
            .unwrap();
        graph
            .upsert_edge(edge(
                "owner",
                "chunk:vec-1",
                "person:Akira",
                EdgeKind::OwnedBy,
                1.0,
            ))
            .unwrap();

        let chunks = graph
            .related_chunks(&GraphNodeId::from("person:Akira"), 10)
            .unwrap();

        assert_eq!(
            chunks,
            vec![RelatedChunk {
                vector_id: akidb_common::VectorId::new("vec-1"),
                via_node: GraphNodeId::from("chunk:vec-1"),
            }],
            "entity nodes should resolve chunks connected by incoming metadata edges"
        );
    }

    #[test]
    fn test_related_chunks_combines_direct_and_incoming_chunk_edges() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("entity:mtp", NodeKind::Entity))
            .unwrap();
        graph
            .upsert_node(node("chunk:direct", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_node(node("chunk:incoming", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_edge(edge(
                "direct",
                "entity:mtp",
                "chunk:direct",
                EdgeKind::Mentions,
                1.0,
            ))
            .unwrap();
        graph
            .upsert_edge(edge(
                "incoming",
                "chunk:incoming",
                "entity:mtp",
                EdgeKind::OwnedBy,
                1.0,
            ))
            .unwrap();

        let chunks = graph
            .related_chunks(&GraphNodeId::from("entity:mtp"), 10)
            .unwrap();
        let vector_ids: Vec<&str> = chunks
            .iter()
            .map(|chunk| chunk.vector_id.as_str())
            .collect();

        assert_eq!(vector_ids, vec!["direct", "incoming"]);
    }

    #[test]
    fn test_related_chunks_limit_prefers_higher_weight_chunk() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("entity:mtp", NodeKind::Entity))
            .unwrap();
        graph
            .upsert_node(node("chunk:a-low", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_node(node("chunk:z-high", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_edge(edge(
                "low",
                "entity:mtp",
                "chunk:a-low",
                EdgeKind::Mentions,
                0.1,
            ))
            .unwrap();
        graph
            .upsert_edge(edge(
                "high",
                "entity:mtp",
                "chunk:z-high",
                EdgeKind::Mentions,
                0.9,
            ))
            .unwrap();

        let chunks = graph
            .related_chunks(&GraphNodeId::from("entity:mtp"), 1)
            .unwrap();

        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0].vector_id.as_str(), "z-high");
    }

    #[test]
    fn test_related_chunks_deduplicates_one_hop_chunk_edges_before_limit() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("entity:mtp", NodeKind::Entity))
            .unwrap();
        graph
            .upsert_node(node("chunk:dup", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_node(node("chunk:other", NodeKind::Chunk))
            .unwrap();
        graph
            .upsert_edge(edge(
                "dup-mentions",
                "entity:mtp",
                "chunk:dup",
                EdgeKind::Mentions,
                0.9,
            ))
            .unwrap();
        graph
            .upsert_edge(edge(
                "dup-related",
                "entity:mtp",
                "chunk:dup",
                EdgeKind::RelatedTo,
                0.8,
            ))
            .unwrap();
        graph
            .upsert_edge(edge(
                "other",
                "entity:mtp",
                "chunk:other",
                EdgeKind::Mentions,
                0.7,
            ))
            .unwrap();

        let chunks = graph
            .related_chunks(&GraphNodeId::from("entity:mtp"), 2)
            .unwrap();
        let vector_ids: Vec<&str> = chunks
            .iter()
            .map(|chunk| chunk.vector_id.as_str())
            .collect();

        assert_eq!(vector_ids, vec!["dup", "other"]);
    }

    #[test]
    fn test_delete_node_removes_attached_edges() {
        let (_dir, graph) = index();
        graph.upsert_node(node("a", NodeKind::Entity)).unwrap();
        graph.upsert_node(node("b", NodeKind::Entity)).unwrap();
        graph
            .upsert_edge(edge("ab", "a", "b", EdgeKind::RelatedTo, 1.0))
            .unwrap();

        let result = graph.delete_node(&GraphNodeId::from("a")).unwrap();
        assert!(result.deleted);
        assert_eq!(result.edges_deleted, 1);
        assert!(graph.get_node(&GraphNodeId::from("a")).unwrap().is_none());
        assert!(graph.get_edge(&GraphEdgeId::from("ab")).unwrap().is_none());
        assert!(graph
            .neighbors(NeighborRequest::new("b").with_direction(Direction::In))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn test_stats() {
        let (_dir, graph) = index();
        graph
            .upsert_node(node("entity:x", NodeKind::Entity))
            .unwrap();
        graph.upsert_node(node("chunk:v", NodeKind::Chunk)).unwrap();
        graph
            .upsert_edge(edge("xv", "entity:x", "chunk:v", EdgeKind::RelatedTo, 1.0))
            .unwrap();

        let stats = graph.stats().unwrap();
        assert_eq!(stats.nodes, 2);
        assert_eq!(stats.edges, 1);
        assert_eq!(stats.chunk_links, 1);
    }
}
