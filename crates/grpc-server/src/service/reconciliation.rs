//! Startup validation of the mutable shard's derived projections.

use super::*;
use akidb_graph::{GraphError, GraphResult};

/// An observed difference between durable active rows and their projections.
/// Contains neither embeddings nor source metadata. Discard it on any write.
pub struct ProjectionSnapshot {
    durable_vectors: u64,
    graph: GraphResult<Option<GraphDifference>>,
}

struct GraphDifference {
    count: u64,
    missing: HashSet<GraphNodeId>,
    extra: Vec<GraphNodeId>,
}

impl<I: VectorIndex + 'static, S: StorageBackend + 'static> AkiDbService<I, S> {
    /// Populate an empty graph from the active rows validated for HNSW.
    /// The caller must keep writes paused and verify that the graph is empty.
    /// Each batch contains whole projections, including their reference nodes.
    pub fn bootstrap_graph_from_vectors<'a>(
        &self,
        active: impl Iterator<Item = &'a StoredVectorEntry>,
    ) -> GraphResult<usize> {
        let Some(graph) = &self.graph_index else {
            return Ok(0);
        };
        const BATCH_ITEMS: usize = 128;
        let mut batch = GraphMutationBatch::new();
        let mut count = 0;
        for row in active.filter(|row| !row.deleted) {
            let (_, projection) =
                Self::graph_chunk_projection(&VectorId::new(&row.external_id), &row.metadata);
            batch.nodes.extend(projection.nodes);
            batch.edges.extend(projection.edges);
            batch.replace_nodes.extend(projection.replace_nodes);
            count += 1;
            if batch.nodes.len() + batch.edges.len() >= BATCH_ITEMS {
                graph.upsert_batch(std::mem::take(&mut batch))?;
            }
        }
        if !batch.is_empty() {
            graph.upsert_batch(batch)?;
        }
        Ok(count)
    }

    /// Inspect the same active rows used to validate HNSW. This is read-only
    /// and can run concurrently with loading the index snapshot.
    pub fn prepare_projection_check<'a>(
        graph: &dyn GraphIndex,
        rows: impl ExactSizeIterator<Item = &'a StoredVectorEntry>,
    ) -> ProjectionSnapshot {
        let durable_vectors = rows.len() as u64;
        let expected = rows.map(Self::stored_chunk_id).collect();
        ProjectionSnapshot {
            durable_vectors,
            graph: Self::inspect_graph(graph, durable_vectors, expected),
        }
    }

    fn inspect_graph(
        graph: &dyn GraphIndex,
        durable_vectors: u64,
        mut missing: HashSet<GraphNodeId>,
    ) -> GraphResult<Option<GraphDifference>> {
        if missing.len() as u64 != durable_vectors {
            return Err(GraphError::InvalidRequest(
                "duplicate durable chunk ID".into(),
            ));
        }
        let mut extra = Vec::new();
        let mut count = 0;
        let enumerated = graph.visit_chunk_nodes(&mut |node| {
            count += 1;
            // Even an edge-free projection has a manifest. Reference nodes
            // can carry the same vector ID but do not own a projection.
            if is_projected_chunk(node) && !missing.remove(&node.id) {
                extra.push(node.id.clone());
            }
        })?;
        if !enumerated {
            return Ok(None);
        }
        // Do not carry the full set's backing allocation through SQL replay.
        missing.shrink_to_fit();
        Ok(Some(GraphDifference {
            count,
            missing,
            extra,
        }))
    }

    fn stored_chunk_id(row: &StoredVectorEntry) -> GraphNodeId {
        let metadata = String::from_utf8_lossy(&row.metadata);
        let json = serde_json::from_str(&metadata).ok();
        let workspace = Self::workspace_id_from_metadata_value(json.as_ref());
        Self::graph_node_id(workspace, NodeKind::Chunk, &row.external_id)
    }

    /// Reconcile projections from durable storage before serving writes.
    pub fn reconcile_projections(&self, repair_graph: bool) -> ReconcileReport {
        self.reconcile_from_storage(None, repair_graph)
    }

    /// Compatibility entry point for callers that retained only the count.
    /// The count alone cannot identify missing projections or reference nodes.
    pub fn reconcile_projections_from_count(
        &self,
        durable_vectors: u64,
        repair_graph: bool,
    ) -> ReconcileReport {
        self.reconcile_from_storage(Some(durable_vectors), repair_graph)
    }

    fn reconcile_from_storage(
        &self,
        verified_count: Option<u64>,
        repair_graph: bool,
    ) -> ReconcileReport {
        let mut durable_vectors = 0;
        let mut expected = HashSet::new();
        let scan = self.id_mapping.visit_active_vectors(|row, _| {
            durable_vectors += 1;
            if self.graph_index.is_some() {
                expected.insert(Self::stored_chunk_id(&row));
            }
        });
        if let Err(error) = scan {
            warn!(%error, "could not validate durable vectors for reconciliation");
            return self.projection_counts(verified_count.unwrap_or_default());
        }
        if verified_count.is_some_and(|count| count != durable_vectors) {
            warn!("durable vector count changed before reconciliation");
            return self.projection_counts(durable_vectors);
        }
        let snapshot = ProjectionSnapshot {
            durable_vectors,
            graph: match &self.graph_index {
                Some(graph) => Self::inspect_graph(graph.as_ref(), durable_vectors, expected),
                None => Ok(None),
            },
        };
        self.reconcile_projections_from_snapshot(snapshot, repair_graph)
    }

    fn projection_counts(&self, durable_vectors: u64) -> ReconcileReport {
        ReconcileReport {
            durable_vectors,
            hnsw_active: self.index.stats().active_vectors,
            lexical_documents: self.documents.read().len() as u64,
            ..Default::default()
        }
    }

    /// Apply an unchanged startup observation after recovery. A caller must
    /// discard it and rescan if any writes (including replay) intervened.
    pub fn reconcile_projections_from_snapshot(
        &self,
        snapshot: ProjectionSnapshot,
        repair_graph: bool,
    ) -> ReconcileReport {
        let mut report = self.projection_counts(snapshot.durable_vectors);
        if report.hnsw_active != report.durable_vectors {
            warn!(
                durable_vectors = report.durable_vectors,
                hnsw_active = report.hnsw_active,
                "HNSW/durable count mismatch survived startup validation"
            );
        }
        if let Some(graph) = &self.graph_index {
            if let Err(error) =
                self.reconcile_graph(graph.as_ref(), snapshot, repair_graph, &mut report)
            {
                warn!(%error, "graph projection reconciliation incomplete");
            }
        }
        info!(?report, "startup projection reconciliation");
        report
    }

    fn reconcile_graph(
        &self,
        graph: &dyn GraphIndex,
        snapshot: ProjectionSnapshot,
        repair: bool,
        report: &mut ReconcileReport,
    ) -> GraphResult<()> {
        let Some(GraphDifference {
            count,
            missing,
            extra,
        }) = snapshot.graph?
        else {
            // Preserve the existing count-based behavior of custom backends.
            report.graph_chunk_nodes = graph.count_nodes_of_kind(NodeKind::Chunk)?;
            if report.graph_chunk_nodes != report.durable_vectors {
                warn!(?report, "graph projection drift detected at startup");
                if repair {
                    self.ensure_graph_replay_finished()?;
                    self.rebuild_graph_index()?;
                    report.graph_repaired = true;
                }
            }
            return Ok(());
        };
        report.graph_chunk_nodes = count;

        // A surplus graph-only node is not proof of a delete. Require a
        // durable tombstone in the same workspace before removing anything.
        let mut retired = Vec::new();
        for id in extra {
            let Some(key) = id
                .local_id()
                .strip_prefix("chunk:")
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if let Some(row) = self
                .id_mapping
                .get_vector_including_deleted(&VectorId::new(key))?
            {
                if row.deleted && Self::stored_chunk_id(&row) == id {
                    retired.push(id);
                }
            }
        }
        if missing.is_empty() && retired.is_empty() {
            return Ok(());
        }
        warn!(
            missing = missing.len(),
            retired = retired.len(),
            "graph projection drift detected at startup"
        );
        if !repair {
            return Ok(());
        }

        self.ensure_graph_replay_finished()?;
        if !missing.is_empty() {
            self.restore_graph_chunks(graph, &missing)?;
        }
        for id in retired {
            graph.delete_node(&id)?;
        }
        report.graph_repaired = true;
        info!(chunks = missing.len(), "repaired graph projection drift");
        Ok(())
    }

    // Direct callers can run reconciliation before startup recovery. In
    // particular a legacy refresh needs its original metadata to retire stale
    // edges. Installing a new manifest first would hide that recovery input.
    fn ensure_graph_replay_finished(&self) -> GraphResult<()> {
        if self.id_mapping.document_projections_dirty()?
            || !self.id_mapping.pending_graph_deletes()?.is_empty()
            || !self.id_mapping.pending_graph_refreshes()?.is_empty()
        {
            return Err(GraphError::Unavailable(
                "pending projection writes must be replayed before repair".into(),
            ));
        }
        Ok(())
    }

    fn restore_graph_chunks(
        &self,
        graph: &dyn GraphIndex,
        missing: &HashSet<GraphNodeId>,
    ) -> GraphResult<()> {
        let mut targets = Vec::with_capacity(missing.len());
        let mut owners = Vec::new();
        self.id_mapping.visit_active_vectors(|row, _| {
            let metadata = String::from_utf8_lossy(&row.metadata);
            let json = serde_json::from_str::<serde_json::Value>(&metadata).ok();
            let workspace = Self::workspace_id_from_metadata_value(json.as_ref());
            let is_missing =
                |key: &str| missing.contains(&Self::graph_node_id(workspace, NodeKind::Chunk, key));
            if is_missing(&row.external_id) {
                targets.push((VectorId(row.external_id), row.metadata));
                return;
            }
            let references_missing = Self::parent_id_from_metadata_value(json.as_ref())
                .is_some_and(is_missing)
                || std::iter::once("related_ids")
                    .chain(CHUNK_EDGE_FIELDS.iter().map(|(field, _)| *field))
                    .any(|field| {
                        Self::metadata_string_values(json.as_ref(), field)
                            .iter()
                            .any(|key| is_missing(key))
                    });
            if references_missing {
                owners.push((VectorId(row.external_id), row.metadata));
            }
        })?;
        if targets.len() != missing.len() {
            return Err(GraphError::Unavailable(
                "active graph projection inputs changed".into(),
            ));
        }
        // Restore only missing links, preserving each healthy owner's other
        // edges and properties. Leave the target absent until its own batch so
        // an interrupted repair is still detectable on the next startup.
        for (id, metadata) in owners {
            let (_, projection) = Self::graph_chunk_projection(&id, &metadata);
            let mut links = GraphMutationBatch::new();
            for edge in projection.edges {
                if (missing.contains(&edge.from) || missing.contains(&edge.to))
                    && graph.get_edge(&edge.id)?.is_none()
                {
                    links.edges.push(edge);
                }
            }
            if !links.is_empty() {
                graph.upsert_batch(links)?;
            }
        }
        for (id, metadata) in targets {
            self.index_graph_chunk(&id, &metadata, None)?;
        }
        Ok(())
    }
}

fn is_projected_chunk(node: &GraphNode) -> bool {
    let property = |key: &str| node.properties.get(key).and_then(serde_json::Value::as_str);
    let Some(key) = node.id.local_id().strip_prefix("chunk:") else {
        return false;
    };
    node.properties
        .get(GRAPH_PROJECTION_EDGE_IDS)
        .and_then(serde_json::Value::as_array)
        .is_some_and(|ids| ids.iter().all(serde_json::Value::is_string))
        && property("vector_id") == Some(key)
        && property(acl::WORKSPACE_KEY) == Some(node.id.workspace_id().unwrap_or("default"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use akidb_faiss::MockIndex;
    use akidb_graph::NativeGraphIndex;
    use akidb_storage::RocksDbBackend;

    #[test]
    fn count_only_backend_preserves_opt_in_repair() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
        let mapping = Arc::new(IdMapping::new(storage.clone(), "test"));
        let index = Arc::new(MockIndex::new(2, 16));
        let graph = Arc::new(NativeGraphIndex::new(storage));
        let key = VectorId::new("one");
        let id = index.insert(&key, &[1.0, 0.0]).unwrap();
        mapping
            .upsert_with_vector(&key, id, &[1.0, 0.0], b"{}")
            .unwrap();
        let service = AkiDbService::new(index, mapping, "test").with_graph_index(graph.clone());
        // The observation returned for a backend without node enumeration.
        let check = |repair| {
            service.reconcile_projections_from_snapshot(
                ProjectionSnapshot {
                    durable_vectors: 1,
                    graph: Ok(None),
                },
                repair,
            )
        };
        assert!(!check(false).graph_repaired);
        assert!(graph.is_empty().unwrap());
        assert!(check(true).graph_repaired);
        assert_eq!(graph.count_nodes_of_kind(NodeKind::Chunk).unwrap(), 1);
        assert!(!check(true).graph_repaired);
    }
}
