//! Deserialization for native neighbor reads. Traversal only needs the
//! canonical endpoints and ordering fields, plus whole edges for evidence.

use crate::error::{GraphError, GraphResult};
use crate::keys;
use crate::model::{EdgeKind, GraphEdge, GraphEdgeId, GraphNode, GraphNodeId, NodeKind};
use serde::Deserialize;
use serde_json::{Map, Value};

// Serde remote derives keep the required fields checked against the stored
// types. Discarded properties still undergo full JSON object validation.
#[derive(Deserialize)]
#[serde(remote = "GraphNode", rename = "GraphNode")]
struct TraversalNode {
    id: GraphNodeId,
    kind: NodeKind,
    #[serde(deserialize_with = "akidb_common::json::discard_object")]
    properties: Map<String, Value>,
    created_at_ms: u64,
    updated_at_ms: u64,
}

#[derive(Deserialize)]
struct ProjectedNode(#[serde(with = "TraversalNode")] GraphNode);

#[derive(Deserialize)]
#[serde(remote = "GraphEdge", rename = "GraphEdge")]
struct TraversalEdge {
    id: GraphEdgeId,
    from: GraphNodeId,
    to: GraphNodeId,
    kind: EdgeKind,
    weight: f32,
    #[serde(deserialize_with = "akidb_common::json::discard_object")]
    properties: Map<String, Value>,
    created_at_ms: u64,
    updated_at_ms: u64,
}

#[derive(Deserialize)]
struct ProjectedEdge(#[serde(with = "TraversalEdge")] GraphEdge);

#[derive(Clone, Copy)]
pub(super) enum Projection {
    Full,
    Traversal { include_path: bool },
}

impl Projection {
    pub(super) fn node_at(self, key: &[u8], bytes: &[u8]) -> GraphResult<GraphNode> {
        let node = self.node(bytes)?;
        if key.strip_prefix(keys::node_prefix()) != Some(node.id.as_str().as_bytes()) {
            return Err(GraphError::Serialization(format!(
                "graph node ID {} does not match its canonical storage key",
                node.id
            )));
        }
        Ok(node)
    }

    pub(super) fn edge_at(self, key: &[u8], bytes: &[u8]) -> GraphResult<GraphEdge> {
        let edge = self.edge(bytes)?;
        if key.strip_prefix(keys::edge_prefix()) != Some(edge.id.as_str().as_bytes()) {
            return Err(GraphError::Serialization(format!(
                "graph edge ID {} does not match its canonical storage key",
                edge.id
            )));
        }
        Ok(edge)
    }

    // A projection can decline noncanonical keys or serde_json's special
    // map representations. The full decoder decides validity in those cases
    // and supplies the original error for any malformed record.
    pub(super) fn node(self, bytes: &[u8]) -> GraphResult<GraphNode> {
        if let Self::Traversal { .. } = self {
            if let Ok(ProjectedNode(node)) = serde_json::from_slice(bytes) {
                return Ok(node);
            }
        }
        Ok(serde_json::from_slice(bytes)?)
    }

    pub(super) fn edge(self, bytes: &[u8]) -> GraphResult<GraphEdge> {
        if let Self::Traversal {
            include_path: false,
        } = self
        {
            if let Ok(ProjectedEdge(edge)) = serde_json::from_slice(bytes) {
                return Ok(edge);
            }
        }
        Ok(serde_json::from_slice(bytes)?)
    }
}
