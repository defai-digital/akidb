//! Parent-child context expansion (Chunk Intelligence, CHUNK-003).
//!
//! A common RAG failure: the retriever finds the right small chunk, but the LLM
//! needs the surrounding parent (paragraph / section / function) to answer. The
//! fix is to *search* small child chunks but *return* the larger parent for
//! answering. This module performs that expansion at query time, after retrieval
//! and before packing.
//!
//! It is deliberately storage-agnostic: parent text is supplied via a closure,
//! so the same logic serves the in-memory document store today and any future
//! backing store. Children that share a parent collapse to a single parent
//! passage with the first occurrence's text and position.

use std::collections::HashMap;

use akidb_common::VectorId;

use crate::packer::{Citation, Passage};

/// A matched child chunk to be expanded toward its parent.
#[derive(Debug, Clone)]
pub struct MatchedChunk {
    /// The child chunk's id.
    pub id: VectorId,
    /// The parent's id, if this chunk has one.
    pub parent_id: Option<String>,
    /// The child's own text (fallback when no parent is available).
    pub text: String,
    /// The child's retrieval score.
    pub score: f32,
}

impl MatchedChunk {
    pub fn new(
        id: VectorId,
        parent_id: Option<String>,
        text: impl Into<String>,
        score: f32,
    ) -> Self {
        Self {
            id,
            parent_id,
            text: text.into(),
            score,
        }
    }
}

/// Expand matched children to parent context for packing.
///
/// For each match in rank order:
/// - if it has a `parent_id` whose text `parent_text` resolves, emit one passage
///   for that parent. Later matches can raise the score of that passage.
/// - otherwise emit a passage from the child's own text.
///
/// Rank order is preserved. Each emitted passage carries a citation to whatever
/// it represents (parent id or child id).
pub fn expand_to_parents<F>(matched: &[MatchedChunk], mut parent_text: F) -> Vec<Passage>
where
    F: FnMut(&str) -> Option<String>,
{
    let mut out: Vec<Passage> = Vec::new();
    // Dedup by the *resolved* passage id, so siblings collapse to one parent and
    // a parent that is itself retrieved isn't emitted twice (as parent + self).
    let mut positions = HashMap::new();

    for m in matched {
        // Resolve each match to the (id, text) it should contribute: its parent
        // when one resolves, otherwise the child itself.
        let parent = m.parent_id.as_deref().and_then(|id| {
            let text = parent_text(id)?;
            (!text.trim().is_empty()).then_some((id, text))
        });
        let (resolved_id, text) = match parent {
            Some((id, text)) => (id, Some(text)),
            None => (m.id.as_str(), None),
        };

        let index = *positions.entry(resolved_id).or_insert(out.len());
        if let Some(existing) = out.get_mut(index) {
            if m.score > existing.score {
                existing.score = m.score;
            }
        } else {
            out.push(Passage::new(
                VectorId::new(resolved_id),
                text.unwrap_or_else(|| m.text.clone()),
                m.score,
                Citation::new(resolved_id),
            ));
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    fn id(s: &str) -> VectorId {
        VectorId::new(s)
    }

    fn parents() -> HashMap<String, String> {
        let mut m = HashMap::new();
        m.insert("P1".to_string(), "full parent one context".to_string());
        m.insert("P2".to_string(), "full parent two context".to_string());
        m
    }

    #[test]
    fn test_child_expands_to_parent() {
        let p = parents();
        let matched = [MatchedChunk::new(
            id("c1"),
            Some("P1".into()),
            "child snippet",
            0.9,
        )];
        let out = expand_to_parents(&matched, |pid| p.get(pid).cloned());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, id("P1"));
        assert_eq!(out[0].text, "full parent one context");
        assert_eq!(out[0].citation.source_uri, "P1");
        assert_eq!(out[0].score, 0.9);
    }

    #[test]
    fn test_siblings_dedup_to_single_parent_best_score() {
        let p = parents();
        let matched = [
            MatchedChunk::new(id("c1"), Some("P1".into()), "snippet a", 0.9),
            MatchedChunk::new(id("c2"), Some("P1".into()), "snippet b", 0.7),
        ];
        let out = expand_to_parents(&matched, |pid| p.get(pid).cloned());
        assert_eq!(out.len(), 1, "siblings collapse to one parent");
        assert_eq!(out[0].id, id("P1"));
        assert_eq!(
            out[0].score, 0.9,
            "keeps the best-ranked occurrence's score"
        );
    }

    #[test]
    fn test_siblings_dedup_updates_parent_to_later_higher_score() {
        let p = parents();
        let matched = [
            MatchedChunk::new(id("c1"), Some("P1".into()), "snippet a", 0.3),
            MatchedChunk::new(id("c2"), Some("P1".into()), "snippet b", 0.9),
        ];

        let out = expand_to_parents(&matched, |pid| p.get(pid).cloned());

        assert_eq!(out.len(), 1, "siblings collapse to one parent");
        assert_eq!(out[0].id, id("P1"));
        assert_eq!(out[0].text, "full parent one context");
        assert_eq!(
            out[0].score, 0.9,
            "parent score must reflect the best matching child even when it appears later"
        );
    }

    #[test]
    fn test_direct_parent_keeps_its_text_and_each_child_resolves_independently() {
        let calls = Cell::new(0);
        let matched = [
            MatchedChunk::new(id("P1"), None, "direct parent text", 0.3),
            MatchedChunk::new(id("solo"), None, "standalone text", 0.5),
            MatchedChunk::new(id("c1"), Some("P1".into()), "first child", 0.9),
            MatchedChunk::new(id("c2"), Some("P1".into()), "second child", 0.7),
        ];
        let out = expand_to_parents(&matched, |id| {
            assert_eq!(id, "P1");
            let count = calls.get();
            calls.set(count + 1);
            (count == 0).then(|| "resolved parent text".to_string())
        });

        let ids: Vec<_> = out.iter().map(|passage| passage.id.as_str()).collect();
        assert_eq!(ids, ["P1", "solo", "c2"]);
        assert_eq!(out[0].text, "direct parent text");
        assert_eq!(out[0].score, 0.9);
        assert_eq!(out[2].text, "second child");
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn test_no_parent_uses_child_text() {
        let p = parents();
        let matched = [MatchedChunk::new(id("solo"), None, "standalone text", 0.5)];
        let out = expand_to_parents(&matched, |pid| p.get(pid).cloned());
        assert_eq!(out[0].id, id("solo"));
        assert_eq!(out[0].text, "standalone text");
    }

    #[test]
    fn test_missing_parent_text_falls_back_to_child() {
        let p = parents();
        let matched = [MatchedChunk::new(
            id("c9"),
            Some("UNKNOWN".into()),
            "child only",
            0.4,
        )];
        let out = expand_to_parents(&matched, |pid| p.get(pid).cloned());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, id("c9"));
        assert_eq!(out[0].text, "child only");
    }

    #[test]
    fn test_empty_parent_text_falls_back_to_child() {
        let matched = [MatchedChunk::new(
            id("c1"),
            Some("P1".into()),
            "child text",
            0.8,
        )];
        let out = expand_to_parents(&matched, |_| Some("   ".to_string()));
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, id("c1"));
        assert_eq!(out[0].text, "child text");
        assert_eq!(out[0].citation.source_uri, "c1");
    }

    #[test]
    fn test_order_preserved_across_mixed_matches() {
        let p = parents();
        let matched = [
            MatchedChunk::new(id("c1"), Some("P2".into()), "a", 0.9),
            MatchedChunk::new(id("solo"), None, "b", 0.8),
            MatchedChunk::new(id("c2"), Some("P1".into()), "c", 0.7),
            MatchedChunk::new(id("c3"), Some("P2".into()), "d", 0.6), // dup parent P2
        ];
        let out = expand_to_parents(&matched, |pid| p.get(pid).cloned());
        let ids: Vec<&str> = out.iter().map(|x| x.id.as_str()).collect();
        assert_eq!(ids, vec!["P2", "solo", "P1"]);
    }
}
