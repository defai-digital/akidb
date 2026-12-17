//! Vector index trait and types

use crate::{AkiDbError, InternalId, Result, SearchResult, VectorId};
use std::sync::Arc;
use std::time::Instant;

pub type SearchFilter = Arc<dyn Fn(&VectorId) -> bool + Send + Sync>;

/// Search parameters for vector queries
#[derive(Clone)]
pub struct SearchParams {
    /// Number of results to return
    pub top_k: usize,
    /// Optional HNSW search breadth override. None uses the index configuration.
    pub nprobe: Option<u32>,
    /// Optional filter function
    pub filter: Option<SearchFilter>,
    /// Cache rejected predicate decisions within one search. Enable for costly
    /// metadata predicates; cheap in-memory predicates usually do not benefit.
    /// Accepted decisions are never cached.
    pub cache_filter_rejections: bool,
    /// Maximum ANN candidate window for post-filter or tombstone expansion.
    pub filter_candidate_limit: usize,
}

impl std::fmt::Debug for SearchParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SearchParams")
            .field("top_k", &self.top_k)
            .field("nprobe", &self.nprobe)
            .field("filter", &self.filter.is_some())
            .field("cache_filter_rejections", &self.cache_filter_rejections)
            .field("filter_candidate_limit", &self.filter_candidate_limit)
            .finish()
    }
}

impl Default for SearchParams {
    fn default() -> Self {
        Self {
            top_k: 10,
            nprobe: None,
            filter: None,
            cache_filter_rejections: false,
            filter_candidate_limit: 16_384,
        }
    }
}

impl SearchParams {
    /// Create new search parameters
    ///
    /// # Panics
    /// Panics if top_k is 0 (FIX BUG-092)
    ///
    /// # Note
    /// For fallible construction, use `try_new()` instead.
    pub fn new(top_k: usize) -> Self {
        // FIX BUG-092: Validate top_k to prevent empty result confusion
        assert!(top_k > 0, "top_k must be > 0, got 0");
        Self {
            top_k,
            ..Default::default()
        }
    }

    /// Create new search parameters with validation
    ///
    /// FIX BUG-HUNT-602: Fallible constructor that returns Result instead of panicking.
    /// Use this when top_k comes from untrusted input or when panicking is unacceptable.
    ///
    /// # Errors
    /// Returns `AkiDbError::InvalidParameter` if top_k is 0.
    pub fn try_new(top_k: usize) -> Result<Self> {
        if top_k == 0 {
            return Err(crate::AkiDbError::InvalidParameter(
                "top_k must be > 0, got 0".to_string(),
            ));
        }
        Ok(Self {
            top_k,
            ..Default::default()
        })
    }

    pub fn with_nprobe(mut self, nprobe: u32) -> Self {
        self.nprobe = Some(nprobe);
        self
    }

    /// Preserve an omitted request override so the index uses its configured breadth.
    pub fn with_optional_nprobe(mut self, nprobe: Option<u32>) -> Self {
        self.nprobe = nprobe;
        self
    }

    /// Attach a predicate over external `VectorId`s. Only candidates for which
    /// the predicate returns `true` are kept. Used to apply metadata filtering
    /// during search.
    pub fn with_filter(mut self, filter: Arc<dyn Fn(&VectorId) -> bool + Send + Sync>) -> Self {
        self.filter = Some(filter);
        self
    }

    /// Avoid repeating costly rejected predicate evaluations while widening
    /// one query. Rejections remain fixed until that query returns; a subsequent
    /// query always evaluates fresh state, even when these parameters are reused.
    pub fn with_filter_rejection_cache(mut self, enabled: bool) -> Self {
        self.cache_filter_rejections = enabled;
        self
    }

    /// Bound the largest iterative post-filter window so selective or
    /// impossible predicates or clustered deletions cannot force an unbounded scan.
    pub fn with_filter_candidate_limit(mut self, limit: usize) -> Self {
        self.filter_candidate_limit = limit.max(self.top_k);
        self
    }
}

/// Statistics about the index
#[derive(Debug, Clone, Default)]
pub struct IndexStats {
    /// Total vectors in index (including tombstoned)
    pub total_vectors: u64,
    /// Active vectors (excluding tombstoned)
    pub active_vectors: u64,
    /// Tombstoned vectors
    pub tombstoned_vectors: u64,
    /// Index dimensions
    pub dimensions: usize,
    /// Memory usage in bytes
    pub memory_bytes: u64,
    /// GPU memory usage in bytes (if applicable)
    pub gpu_memory_bytes: Option<u64>,
    /// Whether GPU is being used
    pub using_gpu: bool,
    /// Whether rebuild is in progress
    pub rebuild_in_progress: bool,
}

/// One dense search, plus whether a filter candidate cap stopped it early.
#[derive(Debug, Clone)]
pub struct SearchWindow {
    pub results: Vec<SearchResult>,
    /// True when a metadata filter was active, fewer than `top_k` hits were
    /// accepted, and the scan reached `filter_candidate_limit`.
    pub candidate_limited: bool,
}

/// Remaining budget on entry to this vector search. The caller may already
/// have spent part of its RPC deadline on admission or query embedding.
#[derive(Clone, Copy)]
pub(crate) struct SearchDeadline {
    pub(crate) end: Option<Instant>,
    budget_ms: u64,
}

impl SearchDeadline {
    pub(crate) fn new(end: Option<Instant>) -> Self {
        let budget_ms = end.map_or(0, |end| {
            u64::try_from(end.saturating_duration_since(Instant::now()).as_millis())
                .unwrap_or(u64::MAX)
        });
        Self { end, budget_ms }
    }

    pub(crate) fn timeout(self) -> AkiDbError {
        AkiDbError::Timeout(self.budget_ms)
    }

    #[inline]
    pub(crate) fn check(self) -> Result<()> {
        if self.end.is_some_and(|end| Instant::now() >= end) {
            return Err(self.timeout());
        }
        Ok(())
    }
}

/// Trait for vector index implementations
///
/// This trait abstracts over different FAISS backends (CPU, GPU) and allows
/// for mock implementations in tests.
#[allow(async_fn_in_trait)]
pub trait VectorIndex: Send + Sync {
    /// Insert a vector into the index
    ///
    /// Returns the internal ID assigned to this vector
    fn insert(&self, id: &VectorId, vector: &[f32]) -> Result<InternalId>;

    /// Insert multiple vectors in batch
    fn insert_batch(&self, vectors: &[(VectorId, Vec<f32>)]) -> Result<Vec<InternalId>>;

    /// Search for similar vectors
    fn search(&self, query: &[f32], params: &SearchParams) -> Result<Vec<SearchResult>>;

    /// Search and report whether the filter candidate cap stopped the scan.
    ///
    /// The default reports `candidate_limited = false`. Indexes that enforce
    /// `filter_candidate_limit` override this.
    fn search_window(&self, query: &[f32], params: &SearchParams) -> Result<SearchWindow> {
        Ok(SearchWindow {
            results: self.search(query, params)?,
            candidate_limited: false,
        })
    }

    /// Search under an absolute deadline. The default checks before and after
    /// a backend call. Backends with iterative work can stop between steps.
    fn search_window_until(
        &self,
        query: &[f32],
        params: &SearchParams,
        deadline: Option<Instant>,
    ) -> Result<SearchWindow> {
        let deadline = SearchDeadline::new(deadline);
        deadline.check()?;
        let result = self.search_window(query, params);
        deadline.check()?;
        result
    }

    /// Search for similar vectors in batch
    fn search_batch(
        &self,
        queries: &[Vec<f32>],
        params: &SearchParams,
    ) -> Result<Vec<Vec<SearchResult>>>;

    /// Mark a vector as deleted (tombstone)
    fn delete(&self, internal_id: InternalId) -> Result<()>;

    /// Check if a vector is tombstoned
    fn is_deleted(&self, internal_id: InternalId) -> bool;

    /// Map an external id to its internal id when the id is currently mapped.
    ///
    /// The default returns `None`; indexes with an external-id map override
    /// this. Tombstoned entries may still be reported as mapped.
    fn internal_id_of(&self, id: &VectorId) -> Option<InternalId> {
        let _ = id;
        None
    }

    /// Get the vector by internal ID (for validation)
    fn get_vector(&self, internal_id: InternalId) -> Result<Option<Vec<f32>>>;

    /// Get index statistics
    fn stats(&self) -> IndexStats;

    /// Get the dimensions of vectors in this index
    fn dimensions(&self) -> usize;

    /// Check if the index is trained and ready for queries
    fn is_ready(&self) -> bool;

    /// Train the index (for IVF indexes)
    fn train(&self, training_data: &[f32]) -> Result<()>;

    /// Trigger a rebuild of the index
    fn trigger_rebuild(&self) -> Result<()>;

    /// Number of tombstoned (deleted but not yet compacted) vectors.
    fn tombstoned_count(&self) -> u64;

    /// Number of slots held by the index, including tombstoned vectors.
    fn total_count(&self) -> u64;

    /// Physically remove tombstoned vectors, returning how many were removed.
    /// A no-op for indexes without tombstone support.
    fn compact_tombstones(&self) -> Result<u64>;

    /// Check if rebuild is in progress
    fn is_rebuilding(&self) -> bool;
}

/// Extension trait for async operations
#[allow(async_fn_in_trait)]
pub trait VectorIndexAsync: VectorIndex {
    /// Async search operation
    async fn search_async(&self, query: &[f32], params: &SearchParams)
        -> Result<Vec<SearchResult>>;

    /// Async batch search
    async fn search_batch_async(
        &self,
        queries: &[Vec<f32>],
        params: &SearchParams,
    ) -> Result<Vec<Vec<SearchResult>>>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_search_window_checks_deadline_before_and_after_backend_call() {
        let index = crate::MockIndex::new(2, 1);
        let query = [1.0, 0.0];
        index.insert(&VectorId::new("row"), &query).unwrap();
        let expired = SearchParams::new(1).with_filter(Arc::new(|_| panic!("expired search")));
        assert!(matches!(
            index.search_window_until(&query, &expired, Some(Instant::now())),
            Err(AkiDbError::Timeout(_))
        ));

        let end = Instant::now() + std::time::Duration::from_millis(10);
        let slow = SearchParams::new(1).with_filter(Arc::new(move |_| {
            std::thread::sleep(end.saturating_duration_since(Instant::now()));
            true
        }));
        assert!(matches!(
            index.search_window_until(&query, &slow, Some(end)),
            Err(AkiDbError::Timeout(_))
        ));
    }

    #[test]
    fn test_search_params_default() {
        let params = SearchParams::default();
        assert_eq!(params.top_k, 10);
        assert_eq!(params.nprobe, None);
    }

    #[test]
    fn test_search_params_builder() {
        let params = SearchParams::new(50).with_nprobe(64);
        assert_eq!(params.top_k, 50);
        assert_eq!(params.nprobe, Some(64));
    }
}
