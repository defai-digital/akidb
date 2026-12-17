//! Reranking and diversity for retrieval results.
//!
//! Two post-fusion quality stages:
//! - [`mmr`]: Maximal Marginal Relevance reselection (RET-006) — trades off
//!   relevance against novelty so near-duplicate chunks don't dominate the top-k.
//! - [`Reranker`]: a hook (RET-005) for re-scoring candidates. A local model can
//!   implement it; [`LexicalOverlapReranker`] is a dependency-free default and
//!   [`IdentityReranker`] is a passthrough.

use std::cmp::Ordering;
use std::collections::HashMap;

use akidb_common::VectorId;

use crate::lexical::tokenize;
use crate::ScoredId;

fn finite_score(score: f32) -> f32 {
    if score.is_finite() {
        score
    } else {
        0.0
    }
}

/// Cosine similarity of two equal-length vectors. Returns `0.0` if lengths
/// differ, either vector has zero magnitude, or any value is non-finite.
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut na = 0.0f32;
    let mut nb = 0.0f32;
    for (x, y) in a.iter().zip(b.iter()) {
        if !x.is_finite() || !y.is_finite() {
            return 0.0;
        }
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na == 0.0 || nb == 0.0 {
        return 0.0;
    }
    finite_score(dot / (na.sqrt() * nb.sqrt()))
}

fn cosine_norm(embedding: &[f32]) -> f32 {
    let mut square_sum = 0.0f32;
    for value in embedding {
        if !value.is_finite() {
            return 0.0;
        }
        square_sum += value * value;
    }
    square_sum.sqrt()
}

fn mmr_similarity(a: &[f32], a_norm: &mut Option<f32>, b: &[f32], b_norm: &mut Option<f32>) -> f32 {
    if a.len() != b.len() || *a_norm == Some(0.0) {
        return 0.0;
    }
    let b_norm = *b_norm.get_or_insert_with(|| cosine_norm(b));
    if b_norm == 0.0 {
        return 0.0;
    }

    // Accumulate the candidate's norm alongside its first dot product. Keep
    // the original f32 accumulation and denominator to preserve result scores.
    let mut dot = 0.0f32;
    let norm = if let Some(norm) = *a_norm {
        for (x, y) in a.iter().zip(b.iter()) {
            dot += x * y;
        }
        norm
    } else {
        let mut square_sum = 0.0f32;
        for (x, y) in a.iter().zip(b.iter()) {
            if !x.is_finite() {
                *a_norm = Some(0.0);
                return 0.0;
            }
            dot += x * y;
            square_sum += x * x;
        }
        let norm = square_sum.sqrt();
        *a_norm = Some(norm);
        if norm == 0.0 {
            return 0.0;
        }
        norm
    };
    finite_score(dot / (norm * b_norm))
}

/// A candidate for MMR reselection: an id, its base relevance, and its embedding.
#[derive(Debug, Clone)]
pub struct MmrItem {
    pub id: VectorId,
    pub relevance: f32,
    pub embedding: Vec<f32>,
}

impl MmrItem {
    pub fn new(id: VectorId, relevance: f32, embedding: Vec<f32>) -> Self {
        Self {
            id,
            relevance,
            embedding,
        }
    }
}

fn compare_relevance(candidate: &MmrItem, current: &MmrItem) -> Ordering {
    candidate
        .relevance
        .is_finite()
        .cmp(&current.relevance.is_finite())
        .then_with(|| {
            finite_score(candidate.relevance)
                .partial_cmp(&finite_score(current.relevance))
                .unwrap_or(Ordering::Equal)
        })
}

struct MmrCandidate<'a> {
    item: &'a MmrItem,
    norm: Option<f32>,
    max_similarity: f32,
}

fn deduplicate_mmr_items(items: &[MmrItem]) -> Vec<MmrCandidate<'_>> {
    let mut positions = HashMap::<&VectorId, usize>::with_capacity(items.len());
    let mut unique: Vec<MmrCandidate<'_>> = Vec::with_capacity(items.len());
    for item in items {
        let index = *positions.entry(&item.id).or_insert(unique.len());
        if index == unique.len() {
            unique.push(MmrCandidate {
                item,
                norm: None,
                // Starting below all cosine scores preserves negative similarities.
                max_similarity: f32::NEG_INFINITY,
            });
        } else if compare_relevance(item, unique[index].item).is_gt() {
            unique[index].item = item;
        }
    }
    unique
}

/// Maximal Marginal Relevance reselection.
///
/// `lambda` in `[0, 1]` trades relevance vs. diversity: `1.0` is pure relevance
/// (orders by score), `0.0` maximizes novelty. The first pick is always the most
/// relevant item; each subsequent pick maximizes
/// `lambda * relevance - (1 - lambda) * max_sim_to_already_selected`.
/// Ties break by ascending id for determinism. Returns up to `top_k` items.
pub fn mmr(items: &[MmrItem], lambda: f32, top_k: usize) -> Vec<ScoredId> {
    if top_k == 0 {
        return Vec::new();
    }
    mmr_ranked(items, lambda).take(top_k).collect()
}

/// Yield unique candidates in MMR selection order.
///
/// The first pick carries its base relevance score. Later picks carry their MMR
/// objective, which can exceed the first score. The iterator computes each
/// round of similarities when that pick is requested.
pub fn mmr_ranked(items: &[MmrItem], lambda: f32) -> impl ExactSizeIterator<Item = ScoredId> + '_ {
    let lambda = if lambda.is_finite() {
        lambda.clamp(0.0, 1.0)
    } else {
        0.5
    };
    MmrRanked {
        remaining: deduplicate_mmr_items(items),
        last_picked: None,
        lambda,
    }
}

struct MmrRanked<'a> {
    remaining: Vec<MmrCandidate<'a>>,
    last_picked: Option<MmrCandidate<'a>>,
    lambda: f32,
}

impl Iterator for MmrRanked<'_> {
    type Item = ScoredId;

    fn next(&mut self) -> Option<Self::Item> {
        let first_remaining = self.remaining.first()?.item;
        let Some(last) = &mut self.last_picked else {
            let (index, _) = self.remaining.iter().enumerate().max_by(|(_, a), (_, b)| {
                compare_relevance(a.item, b.item)
                    .then_with(|| b.item.id.as_str().cmp(a.item.id.as_str()))
            })?;
            let picked = self.remaining.swap_remove(index);
            let result = ScoredId::new(picked.item.id.clone(), finite_score(picked.item.relevance));
            self.last_picked = Some(picked);
            return Some(result);
        };

        let lambda = self.lambda;
        let objective = |item: &MmrItem, max_similarity: f32| {
            lambda * finite_score(item.relevance) - (1.0 - lambda) * max_similarity
        };
        if self.remaining.len() == 1 && self.remaining[0].max_similarity == f32::NEG_INFINITY {
            // A two-candidate pool needs only one comparison.
            let similarity = cosine_similarity(&first_remaining.embedding, &last.item.embedding);
            self.remaining.pop();
            return Some(ScoredId::new(
                first_remaining.id.clone(),
                objective(first_remaining, similarity),
            ));
        }

        // Only the most recent pick can change a candidate's maximum similarity.
        let mut best_idx = 0usize;
        let mut best_score = f32::NEG_INFINITY;
        let mut best_id = first_remaining.id.as_str();
        for (i, candidate) in self.remaining.iter_mut().enumerate() {
            let similarity = mmr_similarity(
                &candidate.item.embedding,
                &mut candidate.norm,
                &last.item.embedding,
                &mut last.norm,
            );
            candidate.max_similarity = candidate.max_similarity.max(similarity);
            let score = objective(candidate.item, candidate.max_similarity);
            let id = candidate.item.id.as_str();
            let better = score > best_score || (score == best_score && id < best_id);
            if better {
                best_score = score;
                best_idx = i;
                best_id = id;
            }
        }
        *last = self.remaining.swap_remove(best_idx);
        Some(ScoredId::new(last.item.id.clone(), best_score))
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        let len = self.remaining.len();
        (len, Some(len))
    }
}

impl ExactSizeIterator for MmrRanked<'_> {}

/// A candidate passed to a [`Reranker`].
#[derive(Debug, Clone)]
pub struct RerankItem {
    pub id: VectorId,
    pub text: String,
    pub score: f32,
}

impl RerankItem {
    pub fn new(id: VectorId, text: impl Into<String>, score: f32) -> Self {
        Self {
            id,
            text: text.into(),
            score,
        }
    }
}

/// A hook for re-scoring retrieval candidates against the query. Implementations
/// return candidates ordered best-first.
pub trait Reranker {
    fn rerank(&self, query: &str, items: Vec<RerankItem>) -> Vec<ScoredId>;
}

/// Passthrough reranker: preserves input order and scores.
#[derive(Debug, Clone, Copy, Default)]
pub struct IdentityReranker;

impl Reranker for IdentityReranker {
    fn rerank(&self, _query: &str, items: Vec<RerankItem>) -> Vec<ScoredId> {
        items
            .into_iter()
            .map(|i| ScoredId::new(i.id, finite_score(i.score)))
            .collect()
    }
}

/// Dependency-free reranker scoring each candidate by the fraction of distinct
/// query terms present in its text. A usable local default until a model-based
/// reranker is wired in. Ties break by ascending id.
#[derive(Debug, Clone, Copy, Default)]
pub struct LexicalOverlapReranker;

impl Reranker for LexicalOverlapReranker {
    fn rerank(&self, query: &str, items: Vec<RerankItem>) -> Vec<ScoredId> {
        let query_terms: Vec<String> = {
            let mut t = tokenize(query);
            t.sort_unstable();
            t.dedup();
            t
        };

        let mut scored: Vec<(ScoredId, f32)> = items
            .into_iter()
            .map(|item| {
                let score = if query_terms.is_empty() {
                    0.0
                } else {
                    let doc_terms = tokenize(&item.text);
                    let hits = query_terms
                        .iter()
                        .filter(|qt| doc_terms.iter().any(|dt| dt == *qt))
                        .count();
                    hits as f32 / query_terms.len() as f32
                };
                (ScoredId::new(item.id, score), finite_score(item.score))
            })
            .collect();

        scored.sort_by(|a, b| {
            b.0.score
                .partial_cmp(&a.0.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
                .then_with(|| a.0.id.as_str().cmp(b.0.id.as_str()))
        });
        scored.into_iter().map(|(hit, _)| hit).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(s: &str) -> VectorId {
        VectorId::new(s)
    }

    #[test]
    fn test_cosine_similarity() {
        assert!((cosine_similarity(&[1.0, 0.0], &[1.0, 0.0]) - 1.0).abs() < 1e-6);
        assert!(cosine_similarity(&[1.0, 0.0], &[0.0, 1.0]).abs() < 1e-6);
        assert!((cosine_similarity(&[1.0, 1.0], &[2.0, 2.0]) - 1.0).abs() < 1e-6);
        // zero vector and length mismatch are 0
        assert_eq!(cosine_similarity(&[0.0, 0.0], &[1.0, 1.0]), 0.0);
        assert_eq!(cosine_similarity(&[1.0], &[1.0, 0.0]), 0.0);
    }

    #[test]
    fn test_cosine_similarity_rejects_non_finite_values() {
        assert_eq!(cosine_similarity(&[f32::NAN, 1.0], &[1.0, 0.0]), 0.0);
        assert_eq!(cosine_similarity(&[f32::INFINITY], &[f32::INFINITY]), 0.0);
    }

    #[test]
    fn test_cached_norms_preserve_cosine_bits() {
        let embeddings: &[&[f32]] = &[
            &[],
            &[1.0],
            &[0.0, -0.0, 0.0],
            &[0.7, -0.2, 2.5],
            &[-0.3, 4.1, -0.6],
            &[f32::MAX, 0.0, 0.0],
            &[-1.0, 0.0, 0.0],
            &[f32::MIN_POSITIVE, 0.0, 0.0],
            &[f32::NAN, 0.0, 1.0],
            &[0.0, f32::INFINITY, 1.0],
        ];
        for a in embeddings {
            for b in embeddings {
                let expected = cosine_similarity(a, b).to_bits();
                let (mut a_norm, mut b_norm) = (None, None);
                for _ in 0..2 {
                    let actual = mmr_similarity(a, &mut a_norm, b, &mut b_norm).to_bits();
                    assert_eq!(actual, expected, "cosine of {a:?} and {b:?}");
                }
            }
        }
    }

    #[test]
    fn test_mmr_empty_and_zero_topk() {
        assert!(mmr(&[], 0.5, 5).is_empty());
        let items = [MmrItem::new(id("a"), 1.0, vec![1.0, 0.0])];
        assert!(mmr(&items, 0.5, 0).is_empty());
    }

    #[test]
    fn test_mmr_lambda_one_is_pure_relevance() {
        let items = [
            MmrItem::new(id("low"), 0.2, vec![1.0, 0.0]),
            MmrItem::new(id("high"), 0.9, vec![1.0, 0.0]),
            MmrItem::new(id("mid"), 0.5, vec![0.0, 1.0]),
        ];
        let out = mmr(&items, 1.0, 3);
        let order: Vec<&str> = out.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(order, vec!["high", "mid", "low"]);
    }

    #[test]
    fn test_mmr_does_not_promote_non_finite_relevance() {
        let items = [
            MmrItem::new(id("bad"), f32::NAN, vec![1.0, 0.0]),
            MmrItem::new(id("good"), 0.5, vec![0.0, 1.0]),
        ];

        let out = mmr(&items, 1.0, 2);

        assert_eq!(out[0].id.as_str(), "good");
        assert!(out.iter().all(|item| item.score.is_finite()));
    }

    #[test]
    fn test_mmr_diversity_demotes_near_duplicate() {
        // a and a_dup are near-identical embeddings and both highly relevant;
        // b is slightly less relevant but orthogonal. Pure relevance => a, a_dup,
        // b. With diversity, b should be promoted above the duplicate.
        let items = [
            MmrItem::new(id("a"), 0.90, vec![1.0, 0.0]),
            MmrItem::new(id("a_dup"), 0.85, vec![0.99, 0.01]),
            MmrItem::new(id("b"), 0.80, vec![0.0, 1.0]),
        ];

        let relevance_order: Vec<String> = mmr(&items, 1.0, 3)
            .iter()
            .map(|s| s.id.to_string())
            .collect();
        assert_eq!(relevance_order, vec!["a", "a_dup", "b"]);

        let diverse = mmr(&items, 0.5, 3);
        let order: Vec<&str> = diverse.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(order[0], "a", "most relevant still first");
        assert_eq!(order[1], "b", "diverse item promoted over near-duplicate");
        assert_eq!(order[2], "a_dup");
    }

    #[test]
    fn test_mmr_respects_top_k() {
        let items = [
            MmrItem::new(id("a"), 0.9, vec![1.0, 0.0]),
            MmrItem::new(id("b"), 0.8, vec![0.0, 1.0]),
            MmrItem::new(id("c"), 0.7, vec![1.0, 1.0]),
        ];
        assert_eq!(mmr(&items, 0.5, 2).len(), 2);
    }

    #[test]
    fn test_mmr_keeps_the_similarity_maximum_from_all_previous_picks() {
        let items = [
            MmrItem::new(id("z"), 0.25, vec![0.0, 1.0]),
            MmrItem::new(id("c"), 0.75, vec![1.0, 0.0]),
            MmrItem::new(id("b"), 0.25, vec![1.0, 0.0]),
            MmrItem::new(id("a"), 1.0, vec![1.0, 0.0]),
            MmrItem::new(id("y"), 0.25, vec![f32::NAN, 0.0]),
            MmrItem::new(id("b"), 0.5, vec![-1.0, 0.0]),
        ];
        let expected = [
            ScoredId::new(id("a"), 1.0),
            ScoredId::new(id("b"), 0.75),
            ScoredId::new(id("y"), 0.125),
            ScoredId::new(id("z"), 0.125),
            ScoredId::new(id("c"), -0.125),
        ];

        assert_eq!(mmr(&items, 0.5, items.len()), expected);
        assert_eq!(mmr(&items, 0.5, 3), expected[..3]);
        assert_eq!(mmr(&items, 0.5, 1), expected[..1]);
    }

    #[test]
    fn test_mmr_ranked_preserves_exact_prefixes() {
        let items = [
            MmrItem::new(id("a"), 0.25, vec![1.0, 0.0]),
            MmrItem::new(id("b"), 0.125, vec![-1.0, 0.0]),
            MmrItem::new(id("z"), 0.125, vec![0.0, 1.0]),
            MmrItem::new(id("y"), 0.125, vec![0.0, -1.0]),
            MmrItem::new(id("d"), 0.125, vec![f32::NAN, 0.0]),
            MmrItem::new(id("b"), f32::INFINITY, vec![1.0, 0.0]),
            MmrItem::new(id("w"), f32::NAN, vec![0.0, 0.0]),
        ];
        let expected = [
            ScoredId::new(id("a"), 0.25),
            ScoredId::new(id("b"), 0.5625),
            ScoredId::new(id("d"), 0.0625),
            ScoredId::new(id("y"), 0.0625),
            ScoredId::new(id("z"), 0.0625),
            ScoredId::new(id("w"), 0.0),
        ];
        let bits = |item: ScoredId| (item.id, item.score.to_bits());
        for (pool, want) in [
            (&items[..0], &expected[..0]),
            (&items[..1], &expected[..1]),
            (&items[..2], &expected[..2]),
            (&items[..], &expected[..]),
        ] {
            let mut ranked = mmr_ranked(pool, 0.5);
            assert_eq!(ranked.len(), want.len());
            for expected in want {
                assert_eq!(ranked.next().map(bits), Some(bits(expected.clone())));
            }
            assert_eq!(ranked.len(), 0);
            assert!(ranked.next().is_none());

            for k in 0..=want.len() + 1 {
                let prefix = want.iter().take(k).cloned().map(bits).collect::<Vec<_>>();
                assert_eq!(
                    mmr(pool, 0.5, k).into_iter().map(bits).collect::<Vec<_>>(),
                    prefix
                );
            }
        }
    }

    #[test]
    fn test_mmr_deduplicates_ids() {
        let items = [
            MmrItem::new(id("dup"), 0.9, vec![1.0, 0.0]),
            MmrItem::new(id("other"), 0.8, vec![0.0, 1.0]),
            MmrItem::new(id("dup"), 0.7, vec![0.5, 0.5]),
        ];

        let out = mmr(&items, 1.0, 3);

        let order: Vec<&str> = out.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(order, vec!["dup", "other"]);
    }

    #[test]
    fn test_mmr_non_finite_lambda_uses_default() {
        let items = [
            MmrItem::new(id("a"), 0.9, vec![1.0, 0.0]),
            MmrItem::new(id("b"), 0.8, vec![0.0, 1.0]),
        ];

        let out = mmr(&items, f32::NAN, 2);

        assert_eq!(out.len(), 2);
        assert!(out.iter().all(|item| item.score.is_finite()));
    }

    #[test]
    fn test_identity_reranker_preserves_order_and_scores() {
        let items = vec![
            RerankItem::new(id("a"), "x", 0.9),
            RerankItem::new(id("b"), "y", 0.5),
        ];
        let out = IdentityReranker.rerank("q", items);
        assert_eq!(out[0], ScoredId::new(id("a"), 0.9));
        assert_eq!(out[1], ScoredId::new(id("b"), 0.5));
    }

    #[test]
    fn test_identity_reranker_sanitizes_non_finite_scores() {
        let items = vec![RerankItem::new(id("bad"), "x", f32::NAN)];
        let out = IdentityReranker.rerank("q", items);

        assert_eq!(out[0], ScoredId::new(id("bad"), 0.0));
    }

    #[test]
    fn test_lexical_overlap_reranker_ranks_by_query_term_hits() {
        let items = vec![
            RerankItem::new(id("none"), "totally unrelated content", 0.99),
            RerankItem::new(id("both"), "token refresh failure here", 0.10),
            RerankItem::new(id("one"), "token only", 0.50),
        ];
        // Query has two distinct terms: "token", "refresh".
        let out = LexicalOverlapReranker.rerank("token refresh", items);
        let order: Vec<&str> = out.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(order, vec!["both", "one", "none"]);
        assert!((out[0].score - 1.0).abs() < 1e-6); // both terms
        assert!((out[1].score - 0.5).abs() < 1e-6); // one of two
        assert_eq!(out[2].score, 0.0); // none
    }

    #[test]
    fn test_lexical_overlap_ties_use_original_score() {
        let items = vec![
            RerankItem::new(id("z_high"), "token", 0.9),
            RerankItem::new(id("a_low"), "token", 0.1),
        ];

        let out = LexicalOverlapReranker.rerank("token", items);

        let order: Vec<&str> = out.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(order, vec!["z_high", "a_low"]);
    }

    #[test]
    fn test_lexical_overlap_empty_query_scores_zero() {
        let items = vec![RerankItem::new(id("a"), "anything", 0.5)];
        let out = LexicalOverlapReranker.rerank("", items);
        assert_eq!(out[0].score, 0.0);
    }
}
