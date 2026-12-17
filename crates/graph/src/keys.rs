//! Storage key construction.

use crate::model::{EdgeKind, GraphEdgeId, GraphNodeId, NodeKind};

const NODE_PREFIX: &str = "g:node:";
const EDGE_PREFIX: &str = "g:edge:";
const OUT_PREFIX: &str = "g:out:";
const IN_PREFIX: &str = "g:in:";
const CHUNK_PREFIX: &str = "g:chunk:";
const KIND_PREFIX: &str = "g:kind:";

fn component(value: &str) -> String {
    format!("{}:{}:", value.len(), value)
}

pub fn node_key(id: &GraphNodeId) -> Vec<u8> {
    [node_prefix(), id.as_str().as_bytes()].concat()
}

pub fn node_prefix() -> &'static [u8] {
    NODE_PREFIX.as_bytes()
}

pub fn edge_key(id: &GraphEdgeId) -> Vec<u8> {
    [edge_prefix(), id.as_str().as_bytes()].concat()
}

pub fn edge_prefix() -> &'static [u8] {
    EDGE_PREFIX.as_bytes()
}

fn adjacency_key(
    prefix: &str,
    node: &GraphNodeId,
    kind: Option<EdgeKind>,
    edge_id: &str,
) -> Vec<u8> {
    let id = node.as_str();
    let len = id.len().to_string();
    match kind {
        Some(kind) => [prefix, &len, ":", id, ":", kind.as_key(), ":", edge_id].concat(),
        None => [prefix, &len, ":", id, ":"].concat(),
    }
    .into_bytes()
}

pub fn adjacency_key_out(from: &GraphNodeId, kind: EdgeKind, edge_id: &GraphEdgeId) -> Vec<u8> {
    adjacency_key(OUT_PREFIX, from, Some(kind), edge_id.as_str())
}

pub fn adjacency_key_in(to: &GraphNodeId, kind: EdgeKind, edge_id: &GraphEdgeId) -> Vec<u8> {
    adjacency_key(IN_PREFIX, to, Some(kind), edge_id.as_str())
}

pub fn adjacency_prefix_out(node: &GraphNodeId, kind: Option<EdgeKind>) -> Vec<u8> {
    adjacency_key(OUT_PREFIX, node, kind, "")
}

pub fn adjacency_prefix_in(node: &GraphNodeId, kind: Option<EdgeKind>) -> Vec<u8> {
    adjacency_key(IN_PREFIX, node, kind, "")
}

pub fn chunk_key(entity: &GraphNodeId, chunk: &GraphNodeId) -> Vec<u8> {
    format!(
        "{CHUNK_PREFIX}{}{}",
        component(entity.as_str()),
        component(chunk.as_str())
    )
    .into_bytes()
}

pub fn chunk_prefix(entity: &GraphNodeId) -> Vec<u8> {
    format!("{CHUNK_PREFIX}{}", component(entity.as_str())).into_bytes()
}

pub fn chunk_all_prefix() -> &'static [u8] {
    CHUNK_PREFIX.as_bytes()
}

/// Prefix of the kind index for one node kind (`g:kind:<kind>:`).
pub fn kind_prefix(kind: NodeKind) -> Vec<u8> {
    format!("{KIND_PREFIX}{}:", kind.as_key()).into_bytes()
}

pub fn kind_key(kind: NodeKind, node_id: &GraphNodeId) -> Vec<u8> {
    format!("{KIND_PREFIX}{}:{}", kind.as_key(), node_id.as_str()).into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_keys_preserve_utf8_byte_lengths_and_delimiters() {
        let node = GraphNodeId::new("é:本");
        let edge = GraphEdgeId::new("a:邊");
        let kind = EdgeKind::RelatedTo;
        assert_eq!(node_key(&node), "g:node:é:本".as_bytes());
        assert_eq!(edge_key(&edge), "g:edge:a:邊".as_bytes());
        assert_eq!(adjacency_prefix_in(&node, None), "g:in:6:é:本:".as_bytes());
        assert_eq!(
            adjacency_prefix_out(&node, None),
            "g:out:6:é:本:".as_bytes()
        );
        assert_eq!(
            adjacency_prefix_in(&node, Some(kind)),
            "g:in:6:é:本:related_to:".as_bytes()
        );
        assert_eq!(
            adjacency_prefix_out(&node, Some(kind)),
            "g:out:6:é:本:related_to:".as_bytes()
        );
        assert_eq!(
            adjacency_key_in(&node, kind, &edge),
            "g:in:6:é:本:related_to:a:邊".as_bytes()
        );
        assert_eq!(
            adjacency_key_out(&node, kind, &edge),
            "g:out:6:é:本:related_to:a:邊".as_bytes()
        );
        assert_eq!(
            adjacency_prefix_in(&GraphNodeId::new(""), None),
            b"g:in:0::"
        );
    }
}
