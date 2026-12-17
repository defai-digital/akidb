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

mod projection;
use projection::Projection;

// Warm SST reads benefit from partial MultiGet windows at 12 edges. Keep
// smaller lists on pinned gets, and bound pins and scratch space per window.
const MIN_BATCH_EDGES: usize = 12;
const MAX_BATCH_EDGES: usize = 32;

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
            .map(|(key, value)| Projection::Full.node_at(&key, &value))
            .collect()
    }

    /// Return every canonical edge in deterministic key order.
    pub fn all_edges(&self) -> GraphResult<Vec<GraphEdge>> {
        self.storage
            .scan_prefix_limited(keys::edge_prefix(), None)?
            .into_iter()
            .map(|(key, value)| Projection::Full.edge_at(&key, &value))
            .collect()
    }

    /// Check for a canonical node without counting the whole graph.
    pub fn is_empty(&self) -> GraphResult<bool> {
        Ok(self
            .storage
            .scan_prefix_limited(keys::node_prefix(), Some(1))?
            .is_empty())
    }

    fn visit_edge_refs(
        &self,
        prefix: &[u8],
        deadline: Option<Instant>,
        mut visit: impl FnMut(&[u8], GraphEdgeId),
    ) -> GraphResult<()> {
        check_read_deadline(deadline)?;
        let mut first_decode_error = None;
        let scan = self.storage.visit_prefix(prefix, |key, value| {
            check_read_deadline(deadline)
                .map_err(|error| akidb_common::AkiDbError::StorageError(error.to_string()))?;
            // Keep scanning after a decode error so a backend scan error wins,
            // as it does when the backend returns the whole prefix first.
            if first_decode_error.is_none() {
                match Self::deserialize(value) {
                    Ok(edge_id) => visit(key, edge_id),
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
    ) -> GraphResult<Vec<GraphEdgeId>> {
        let selected_kinds = kinds
            .iter()
            .copied()
            .map(Some)
            .chain(kinds.is_empty().then_some(None));

        let mut refs = Vec::new();
        for kind in selected_kinds {
            if matches!(direction, Direction::Out | Direction::Both) {
                self.visit_edge_refs(
                    &keys::adjacency_prefix_out(node_id, kind),
                    deadline,
                    |_, id| refs.push(id),
                )?;
            }
            if matches!(direction, Direction::In | Direction::Both) {
                self.visit_edge_refs(
                    &keys::adjacency_prefix_in(node_id, kind),
                    deadline,
                    |_, id| refs.push(id),
                )?;
            }
        }
        Ok(refs)
    }

    fn read_record<T>(
        &self,
        key: &[u8],
        decode: impl FnOnce(&[u8], &[u8]) -> GraphResult<T>,
    ) -> GraphResult<Option<T>> {
        // Decode while the value is pinned. Keep graph decoding errors
        // distinct from storage failures.
        self.storage.with_value(key, |bytes| {
            Ok(bytes.map(|raw| decode(key, raw)).transpose())
        })?
    }

    fn graph_neighbor(
        &self,
        request: &NeighborRequest,
        edge_id: &GraphEdgeId,
        deadline: Option<Instant>,
        projection: Projection,
    ) -> GraphResult<Option<GraphNeighbor>> {
        let Some(edge) = self.read_record(&keys::edge_key(edge_id), |key, raw| {
            projection.edge_at(key, raw)
        })?
        else {
            return Ok(None);
        };
        let Some((neighbor_id, direction)) = Self::endpoint(request, &edge) else {
            return Ok(None);
        };
        check_read_deadline(deadline)?;
        let Some(node) = self.read_record(&keys::node_key(neighbor_id), |key, raw| {
            projection.node_at(key, raw)
        })?
        else {
            return Ok(None);
        };
        if !request.node_id.is_same_workspace(&node.id) {
            return Ok(None);
        }
        Ok(Some(GraphNeighbor {
            node,
            edge,
            direction,
        }))
    }

    // Adjacency scans and point reads can straddle a rewrite. Use the
    // canonical record to decide direction and kind, even if the first
    // reference to this ID was scanned before the edge was reversed.
    fn endpoint<'a>(
        request: &NeighborRequest,
        edge: &'a GraphEdge,
    ) -> Option<(&'a GraphNodeId, DirectionOnEdge)> {
        if !request.edge_kinds.is_empty() && !request.edge_kinds.contains(&edge.kind) {
            return None;
        }
        if request.direction != Direction::In && edge.from == request.node_id {
            Some((&edge.to, DirectionOnEdge::Outgoing))
        } else if request.direction != Direction::Out && edge.to == request.node_id {
            Some((&edge.from, DirectionOnEdge::Incoming))
        } else {
            None
        }
    }

    fn visit_neighbor_batch(
        &self,
        request: &NeighborRequest,
        batch: &[(usize, &GraphEdgeId)],
        deadline: Option<Instant>,
        projection: Projection,
        visit: &mut impl FnMut(usize, GraphNeighbor),
    ) -> GraphResult<()> {
        let edge_keys: Vec<_> = batch.iter().map(|(_, id)| keys::edge_key(id)).collect();
        let mut node_keys = Vec::with_capacity(batch.len());
        let edges = self.get_neighbor_records(&edge_keys, deadline, |key, bytes| {
            let edge = projection.edge_at(key, bytes)?;
            let Some((id, direction)) = Self::endpoint(request, &edge) else {
                return Ok(None);
            };
            node_keys.push(keys::node_key(id));
            Ok(Some((edge, direction)))
        })?;

        // Node slots belong only to qualifying edges preceding the first
        // failure. If their reads time out, that earlier slot takes precedence
        // over a later corrupt edge. An empty batch needs no deadline check.
        let mut nodes = self
            .get_neighbor_records(&node_keys, deadline, |key, bytes| {
                projection.node_at(key, bytes).map(Some)
            })?
            .into_iter();
        for (edge, (order, _)) in edges.into_iter().zip(batch) {
            let Some((edge, direction)) = edge? else {
                continue;
            };
            let Some(node) = nodes.next().transpose()?.flatten() else {
                continue;
            };
            if request.node_id.is_same_workspace(&node.id) {
                visit(
                    *order,
                    GraphNeighbor {
                        node,
                        edge,
                        direction,
                    },
                );
            }
        }
        Ok(())
    }

    fn get_neighbor_records<T>(
        &self,
        keys: &[Vec<u8>],
        deadline: Option<Instant>,
        mut decode: impl FnMut(&[u8], &[u8]) -> GraphResult<Option<T>>,
    ) -> GraphResult<Vec<GraphResult<Option<T>>>> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        check_read_deadline(deadline)?;
        let mut pending = keys.iter();
        let mut failed = false;
        let values = self.storage.map_batch(keys, |bytes| {
            // Later slots cannot contribute once a read failed. Preserve the
            // first failure in its slot and finish only earlier dependencies.
            if failed {
                return Ok(None);
            }
            let result =
                check_read_deadline(deadline).and_then(|()| match (pending.next(), bytes?) {
                    (Some(key), Some(bytes)) => decode(key, bytes),
                    _ => Ok(None),
                });
            failed = result.is_err();
            result
        });
        if values.len() != keys.len() {
            return Err(AkiDbError::StorageError(format!(
                "graph batch read returned {} slots for {} keys",
                values.len(),
                keys.len()
            ))
            .into());
        }
        Ok(values)
    }

    fn read_neighbors(
        &self,
        request: NeighborRequest,
        deadline: Option<Instant>,
        projection: Projection,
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
        let mut seen_edges = HashSet::with_capacity(edge_refs.len().min(MAX_BATCH_EDGES));
        let mut neighbors = Vec::new();
        let mut top_neighbors = BinaryHeap::new();
        // A heap limits the retained records and comparisons when the caller
        // needs a small fraction of the adjacency list. A full page uses the
        // stable sort directly.
        let use_heap = request.limit <= edge_refs.len() / 2;
        if !use_heap && request.min_weight.is_none() {
            neighbors.reserve_exact(edge_refs.len().min(MAX_BATCH_EDGES));
        }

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
        let mut unique_edges = edge_refs.iter().enumerate().filter_map(|(order, edge_id)| {
            if let Err(error) = check_read_deadline(deadline) {
                return Some(Err(error));
            }
            seen_edges.insert(edge_id).then_some(Ok((order, edge_id)))
        });

        let batch_size = self
            .storage
            .preferred_get_batch_size()
            .clamp(1, MAX_BATCH_EDGES);
        if batch_size > 1 && edge_refs.len() >= batch_size.min(MIN_BATCH_EDGES) {
            let mut batch = Vec::with_capacity(batch_size.min(edge_refs.len()));
            loop {
                for entry in unique_edges.by_ref().take(batch_size) {
                    batch.push(entry?);
                }
                if batch.is_empty() {
                    break;
                }
                self.visit_neighbor_batch(&request, &batch, deadline, projection, &mut consider)?;
                batch.clear();
            }
        } else {
            for entry in unique_edges {
                let (order, edge_id) = entry?;
                if let Some(neighbor) =
                    self.graph_neighbor(&request, edge_id, deadline, projection)?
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

    // Deleting a node already removes every local index key found by the
    // scan. For the opposite endpoint, derive the keys from the live edge.
    fn append_edge_deletes(
        operations: &mut Vec<BatchOperation>,
        edge: &GraphEdge,
        deleting_node: Option<&GraphNodeId>,
    ) {
        operations.push(BatchOperation::Delete {
            key: keys::edge_key(&edge.id),
        });
        if deleting_node != Some(&edge.from) {
            operations.push(BatchOperation::Delete {
                key: keys::adjacency_key_out(&edge.from, edge.kind, &edge.id),
            });
            if Self::should_link_chunk(edge) {
                operations.push(BatchOperation::Delete {
                    key: keys::chunk_key(&edge.from, &edge.to),
                });
            }
        }
        if deleting_node != Some(&edge.to) {
            operations.push(BatchOperation::Delete {
                key: keys::adjacency_key_in(&edge.to, edge.kind, &edge.id),
            });
        }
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
            Self::append_edge_deletes(&mut operations, &existing, None);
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
                Self::append_edge_deletes(&mut operations, &edge, None);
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
        self.read_record(&keys::node_key(node_id), |key, raw| {
            Projection::Full.node_at(key, raw)
        })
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
        self.read_record(&keys::edge_key(edge_id), |key, raw| {
            Projection::Full.edge_at(key, raw)
        })
    }

    fn delete_node(&self, node_id: &GraphNodeId) -> GraphResult<DeleteNodeResult> {
        let _mutation_guard = self.mutation_guard();
        let Some(node) = self.get_node(node_id)? else {
            return Ok(DeleteNodeResult::default());
        };

        // Remove the actual local keys, including obsolete directions, kinds
        // and direct chunk links that cannot be inferred from a rewritten edge.
        let mut edge_ids = HashSet::new();
        let mut operations = Vec::new();
        for prefix in [
            keys::adjacency_prefix_out(node_id, None),
            keys::adjacency_prefix_in(node_id, None),
        ] {
            self.visit_edge_refs(&prefix, None, |key, id| {
                edge_ids.insert(id);
                operations.push(BatchOperation::Delete { key: key.to_vec() });
            })?;
        }
        self.storage
            .visit_prefix(&keys::chunk_prefix(node_id), |key, _| {
                operations.push(BatchOperation::Delete { key: key.to_vec() });
                Ok(())
            })?;

        let mut edges_deleted = 0;
        for id in edge_ids {
            let Some(edge) = self.get_edge(&id)? else {
                continue;
            };
            // A stale reference must not delete an edge that has moved away.
            if edge.from == *node_id || edge.to == *node_id {
                Self::append_edge_deletes(&mut operations, &edge, Some(node_id));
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
        let mut operations = Vec::with_capacity(4);
        Self::append_edge_deletes(&mut operations, &edge, None);
        self.storage.write_batch(operations)?;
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
        self.read_neighbors(request, deadline, Projection::Full)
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
        let one_hop = self.read_neighbors(
            NeighborRequest::new(entity_id.clone())
                .with_direction(Direction::Both)
                .with_limit(limit.saturating_mul(8)),
            None,
            Projection::Traversal {
                include_path: false,
            },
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

    fn related_chunks_with_trace(
        &self,
        request: RelatedChunksRequest,
    ) -> GraphResult<Vec<RelatedChunkTrace>> {
        self.related_chunks_with_optional_trace(request, true)
    }

    fn related_chunks_with_optional_trace(
        &self,
        request: RelatedChunksRequest,
        include_path: bool,
    ) -> GraphResult<Vec<RelatedChunkTrace>> {
        collect_related_chunks(
            |req| self.read_neighbors(req, None, Projection::Traversal { include_path }),
            request,
            include_path,
        )
    }

    fn related_chunks_window_with_revisits(
        &self,
        request: RelatedChunksRequest,
        include_path: bool,
        remaining_candidates: &mut usize,
        eligible: &dyn Fn(&VectorId) -> bool,
        revisit: Option<&dyn Fn(&VectorId) -> bool>,
    ) -> GraphResult<RelatedChunksWindow> {
        self.related_chunks_window_with_revisits_until(
            request,
            include_path,
            remaining_candidates,
            eligible,
            revisit,
            None,
        )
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
            |req| self.read_neighbors(req, deadline, Projection::Traversal { include_path }),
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
            let neighbors = self.read_neighbors(
                NeighborRequest::new(node_id)
                    .with_direction(Direction::Out)
                    .with_edge_kinds(request.edge_kinds.clone())
                    .with_limit(256),
                None,
                Projection::Traversal {
                    include_path: false,
                },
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
    fn traversal_only_materializes_properties_needed_for_evidence() {
        let detail = json!({"rows":[1, null, {"source":"書庫", "verified":true}]});
        let n = serde_json::to_vec(
            &node("chunk:1", NodeKind::Chunk).with_property("meta", detail.clone()),
        )
        .unwrap();
        let e = serde_json::to_vec(
            &edge("link", "seed", "chunk:1", EdgeKind::Calls, 1.0)
                .with_property("meta", detail.clone()),
        )
        .unwrap();
        for include_path in [false, true] {
            let projection = Projection::Traversal { include_path };
            assert!(projection.node(&n).unwrap().properties.is_empty());
            let edge = projection.edge(&e).unwrap();
            assert_eq!(edge.properties.get("meta"), include_path.then_some(&detail));
        }
        assert_eq!(
            Projection::Full.node(&n).unwrap().properties["meta"],
            detail
        );
    }

    #[test]
    fn traversal_validates_noncanonical_properties_like_full_reads() {
        let traversal = Projection::Traversal {
            include_path: false,
        };
        let node = serde_json::to_string(&node("chunk:1", NodeKind::Chunk)).unwrap();
        let edge =
            serde_json::to_string(&edge("edge", "seed", "chunk:1", EdgeKind::Calls, 1.0)).unwrap();
        for props in [
            r#"{"quoted\"key":"value","cost":{"$usd":3}}"#,
            r#"{"\u03b1":true}"#,
            // A special nested key may trigger serde_json's raw_value handling
            // when that feature is enabled elsewhere in the dependency graph.
            r#"{"inner":{"$serde_json::private::RawValue":"not valid JSON"}}"#,
            r#"{"bad":[1, {"inner":"\ud800"}]}"#,
            r#"{"bad":1e999}"#,
            "[]",
            "null",
        ] {
            let node = node.replace(r#""properties":{}"#, &format!(r#""properties":{props}"#));
            let edge = edge.replace(r#""properties":{}"#, &format!(r#""properties":{props}"#));
            assert_eq!(
                traversal
                    .node(node.as_bytes())
                    .map(|n| n.id)
                    .map_err(|e| e.to_string()),
                Projection::Full
                    .node(node.as_bytes())
                    .map(|n| n.id)
                    .map_err(|e| e.to_string()),
                "{props}"
            );
            assert_eq!(
                traversal
                    .edge(edge.as_bytes())
                    .map(|e| e.id)
                    .map_err(|e| e.to_string()),
                Projection::Full
                    .edge(edge.as_bytes())
                    .map(|e| e.id)
                    .map_err(|e| e.to_string()),
                "{props}"
            );
        }
    }

    #[test]
    fn traversal_keeps_nested_evidence_and_exact_limits_for_scalar_and_batched_reads() {
        for degree in [3, 11, 12, 40] {
            let (_dir, graph) = index();
            let detail = json!({"rows":[1, null, {"source":"書庫", "verified":true}]});
            let mut batch = GraphMutationBatch::new()
                .with_node(node("seed", NodeKind::Entity))
                .with_node(node("chunk:leaf", NodeKind::Chunk));
            for i in 0..degree {
                let id = format!("chunk:{i:02}");
                batch = batch
                    .with_node(node(&id, NodeKind::Chunk).with_property("detail", detail.clone()))
                    .with_edge(
                        edge(&format!("root-{i}"), "seed", &id, EdgeKind::Calls, 1.0)
                            .with_property("detail", detail.clone()),
                    );
                if i < 2 {
                    batch = batch.with_edge(
                        edge(
                            &format!("leaf-{i}"),
                            &id,
                            "chunk:leaf",
                            EdgeKind::Calls,
                            1.0,
                        )
                        .with_property("detail", detail.clone()),
                    );
                }
            }
            graph.upsert_batch(batch).unwrap();
            let first = graph
                .neighbors(NeighborRequest::new("seed").with_limit(1))
                .unwrap()
                .remove(0);
            assert_eq!(first.node.properties["detail"], detail);
            assert_eq!(first.edge.properties["detail"], detail);

            // Both rejected branches lead to the same leaf. It must carry the
            // first path and consume just one slot in the shared scan budget.
            let eligible = |id: &VectorId| !matches!(id.as_str(), "00" | "01");
            let req = RelatedChunksRequest::new("seed")
                .with_max_depth(2)
                .with_limit(degree - 1);
            let reference = collect_related_chunks(
                |query| graph.neighbors(query),
                req.clone().with_limit(degree + 1),
                true,
            )
            .unwrap();
            let mut reference: Vec<_> = reference
                .into_iter()
                .filter(|c| eligible(&c.vector_id))
                .collect();
            assert_eq!(reference.len(), degree - 1);
            let last = reference.last().unwrap();
            assert_eq!(last.hop, 2);
            assert_eq!(last.vector_id.as_str(), "leaf");
            assert_eq!(last.path_edges[0].id.as_str(), "root-0");
            assert_eq!(last.path_edges[1].properties["detail"], detail);
            for include_path in [true, false] {
                if !include_path {
                    for trace in &mut reference {
                        trace.path_edges.clear();
                    }
                }
                for fanout in [degree, degree - 1] {
                    let mut remaining = degree + 1;
                    let window = graph
                        .related_chunks_window_with_revisits_until(
                            req.clone().with_per_hop_limit(fanout),
                            include_path,
                            &mut remaining,
                            &eligible,
                            None,
                            Some(Instant::now() + Duration::from_secs(10)),
                        )
                        .unwrap();
                    assert_eq!(window.truncated, fanout < degree);
                    assert_eq!(remaining, degree - fanout);
                    let expected: Vec<_> = reference
                        .iter()
                        .filter(|trace| {
                            trace.hop == 2
                                || trace.vector_id.as_str().parse::<usize>().unwrap() < fanout
                        })
                        .collect();
                    assert_eq!(
                        serde_json::to_value(window.chunks).unwrap(),
                        serde_json::to_value(expected).unwrap()
                    );
                }
            }
        }
    }

    #[test]
    fn stale_adjacency_cannot_mask_a_reversed_edge_or_bypass_its_kind_filter() {
        for degree in [1, 12] {
            let (_dir, graph) = index();
            let mut batch = GraphMutationBatch::new()
                .with_node(node("seed", NodeKind::Entity))
                .with_node(node("chunk:live", NodeKind::Chunk))
                .with_edge(edge("link", "chunk:live", "seed", EdgeKind::Mentions, 2.0));
            for i in 1..degree {
                let id = format!("other-{i}");
                batch = batch.with_node(node(&id, NodeKind::Entity)).with_edge(edge(
                    &id,
                    "seed",
                    &id,
                    EdgeKind::Calls,
                    1.0,
                ));
            }
            graph.upsert_batch(batch).unwrap();
            // Simulate a rewrite between the outgoing and incoming prefix scans.
            let link = GraphEdgeId::from("link");
            let old = keys::adjacency_key_out(&"seed".into(), EdgeKind::Calls, &link);
            let bytes = serde_json::to_vec(&link).unwrap();
            graph.storage.put(&old, &bytes).unwrap();
            let req = NeighborRequest::new("seed");
            let both = graph.neighbors(req.clone()).unwrap();
            assert_eq!(both.len(), degree);
            assert_eq!(both[0].edge.id, link);
            assert_eq!(both[0].direction, DirectionOnEdge::Incoming);
            assert_eq!(
                graph
                    .neighbors(req.clone().with_direction(Direction::Out))
                    .unwrap()
                    .len(),
                degree - 1
            );
            let window = graph
                .related_chunks_with_optional_trace(
                    RelatedChunksRequest::new("seed").with_max_depth(1),
                    true,
                )
                .unwrap();
            assert_eq!(window.len(), 1);
            assert_eq!(window[0].vector_id.as_str(), "live");
            // Now only the kind changed between the index and the edge read.
            graph
                .upsert_edge(edge("link", "seed", "chunk:live", EdgeKind::Mentions, 2.0))
                .unwrap();
            let calls = graph
                .neighbors(req.with_edge_kinds(vec![EdgeKind::Calls]))
                .unwrap();
            assert_eq!(calls.len(), degree - 1);
            assert!(calls.iter().all(|hit| hit.edge.kind == EdgeKind::Calls));
        }
    }

    #[test]
    fn deleting_a_node_with_a_stale_reference_preserves_the_moved_edge() {
        let (_dir, graph) = index();
        let moved = edge("moved", "a", "b", EdgeKind::Calls, 1.0);
        graph
            .upsert_batch(
                GraphMutationBatch::new()
                    .with_node(node("old", NodeKind::Entity))
                    .with_node(node("a", NodeKind::Entity))
                    .with_node(node("b", NodeKind::Entity))
                    .with_edge(moved.clone()),
            )
            .unwrap();
        let key = keys::adjacency_key_out(&"old".into(), moved.kind, &moved.id);
        graph
            .storage
            .put(&key, &serde_json::to_vec(&moved.id).unwrap())
            .unwrap();
        let removed = graph.delete_node(&"old".into()).unwrap();
        assert!(removed.deleted);
        assert_eq!(removed.edges_deleted, 0);
        assert!(!graph.storage.exists(&key).unwrap());
        assert!(graph.get_edge(&moved.id).unwrap().is_some());
        assert_eq!(graph.neighbors(NeighborRequest::new("a")).unwrap().len(), 1);
    }

    #[test]
    fn deleting_a_node_clears_stale_indexes_even_for_live_incident_edges() {
        let (_dir, graph) = index();
        let seed = GraphNodeId::from("seed");
        let live = edge("link", "seed", "chunk:new", EdgeKind::Mentions, 1.0);
        graph
            .upsert_batch(
                GraphMutationBatch::new()
                    .with_node(node("seed", NodeKind::Entity))
                    .with_node(node("chunk:new", NodeKind::Chunk))
                    .with_edge(live.clone()),
            )
            .unwrap();
        let old_kind = keys::adjacency_key_out(&seed, EdgeKind::Calls, &live.id);
        graph
            .storage
            .put(&old_kind, &serde_json::to_vec(&live.id).unwrap())
            .unwrap();
        let old_chunk = GraphNodeId::from("chunk:old");
        let old_link = keys::chunk_key(&seed, &old_chunk);
        graph
            .storage
            .put(&old_link, &serde_json::to_vec(&old_chunk).unwrap())
            .unwrap();

        let removed = graph.delete_node(&seed).unwrap();
        assert_eq!(removed.edges_deleted, 1);
        assert!(!graph.storage.exists(&old_kind).unwrap());
        assert!(!graph.storage.exists(&old_link).unwrap());
        assert_eq!(graph.stats().unwrap().chunk_links, 0);
        graph.upsert_node(node("seed", NodeKind::Entity)).unwrap();
        assert!(graph.related_chunks(&seed, 10).unwrap().is_empty());
    }

    #[test]
    fn deleting_a_chunk_deduplicates_self_loops_and_clears_both_endpoints() {
        let (_dir, graph) = index();
        graph
            .upsert_batch(
                GraphMutationBatch::new()
                    .with_node(node("chunk:a", NodeKind::Chunk))
                    .with_node(node("chunk:b", NodeKind::Chunk))
                    .with_node(node("entity", NodeKind::Entity))
                    .with_edge(edge("in", "entity", "chunk:a", EdgeKind::Mentions, 1.0))
                    .with_edge(edge("out", "chunk:a", "chunk:b", EdgeKind::Calls, 1.0))
                    .with_edge(edge("self", "chunk:a", "chunk:a", EdgeKind::Calls, 1.0))
                    .with_edge(edge("kept", "entity", "chunk:b", EdgeKind::Mentions, 1.0)),
            )
            .unwrap();
        let removed = graph.delete_node(&"chunk:a".into()).unwrap();
        assert_eq!(removed.edges_deleted, 3);
        assert_eq!(
            graph.stats().unwrap(),
            GraphStats {
                nodes: 2,
                edges: 1,
                chunk_links: 1
            }
        );
        let related = graph.related_chunks(&"entity".into(), 10).unwrap();
        assert_eq!(related.len(), 1);
        assert_eq!(related[0].vector_id.as_str(), "b");
        for id in ["entity", "chunk:b"] {
            let neighbors = graph.neighbors(NeighborRequest::new(id)).unwrap();
            assert_eq!(neighbors.len(), 1);
            assert_eq!(neighbors[0].edge.id.as_str(), "kept");
        }
    }

    #[test]
    fn neighbor_reads_reject_records_from_a_different_canonical_key() {
        for degree in [1, 12] {
            let (_dir, graph) = index();
            let mut batch = GraphMutationBatch::new().with_node(node("seed", NodeKind::Entity));
            for i in 0..degree {
                let id = format!("chunk:{i}");
                batch = batch.with_node(node(&id, NodeKind::Chunk)).with_edge(edge(
                    &id,
                    "seed",
                    &id,
                    EdgeKind::Calls,
                    1.0,
                ));
            }
            graph.upsert_batch(batch).unwrap();
            let node_id = GraphNodeId::from("chunk:0");
            let edge_id = GraphEdgeId::from("chunk:0");
            let node_key = keys::node_key(&node_id);
            let correct = graph.storage.get(&node_key).unwrap().unwrap();
            let other = node("chunk:incorrect", NodeKind::Chunk);
            graph
                .storage
                .put(&node_key, &serde_json::to_vec(&other).unwrap())
                .unwrap();
            let check = || {
                assert!(matches!(
                    graph.neighbors(NeighborRequest::new("seed")),
                    Err(GraphError::Serialization(_))
                ));
                assert!(matches!(
                    graph.related_chunks_with_optional_trace(
                        RelatedChunksRequest::new("seed"),
                        false
                    ),
                    Err(GraphError::Serialization(_))
                ));
            };
            check();
            assert!(matches!(
                graph.get_node(&node_id),
                Err(GraphError::Serialization(_))
            ));
            graph.storage.put(&node_key, &correct).unwrap();
            let other = edge("other", "seed", "chunk:0", EdgeKind::Calls, 1.0);
            graph
                .storage
                .put(
                    &keys::edge_key(&edge_id),
                    &serde_json::to_vec(&other).unwrap(),
                )
                .unwrap();
            check();
            assert!(matches!(
                graph.get_edge(&edge_id),
                Err(GraphError::Serialization(_))
            ));
        }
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
        for include_path in [true, false] {
            let read = graph.related_chunks_with_optional_trace(
                RelatedChunksRequest::new("hub").with_per_hop_limit(1),
                include_path,
            );
            assert!(matches!(read, Err(GraphError::Serialization(_))));
        }
    }

    #[test]
    fn batch_preserves_the_first_decode_error_even_if_a_later_slot_would_time_out() {
        let (_dir, graph) = index();
        let keys = [b"first".to_vec(), b"later".to_vec()];
        for key in &keys {
            graph.storage.put(key, b"null").unwrap();
        }
        let mut decoded = 0;
        let deadline = Instant::now() + Duration::from_millis(100);
        let slots = graph
            .get_neighbor_records(&keys, Some(deadline), |key, raw| {
                decoded += 1;
                let result = Projection::Full.node_at(key, raw).map(Some);
                // Expire after decoding the first slot, before the second callback.
                std::thread::sleep(Duration::from_millis(150));
                result
            })
            .unwrap();
        assert_eq!(decoded, 1);
        assert!(matches!(&slots[0], Err(GraphError::Serialization(_))));
        assert!(matches!(&slots[1], Ok(None)));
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
            for include_path in [true, false] {
                let mut budget = 1;
                let read = graph.related_chunks_window_with_revisits_until(
                    RelatedChunksRequest::new("hub").with_per_hop_limit(1),
                    include_path,
                    &mut budget,
                    &|_| true,
                    None,
                    deadline,
                );
                assert_eq!(read.unwrap_err().to_string(), expected_error);
                assert_eq!(budget, 1);
            }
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
