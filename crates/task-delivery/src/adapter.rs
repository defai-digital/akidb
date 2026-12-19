//! AkiDB-R retrieval adapter for the task delivery envelope.
//!
//! The adapter uses the public `ReplaceDocument` / `GetDocument` gRPC API:
//!
//! - `document_id` is [`Envelope::document_id`].
//! - `document_version` is [`Envelope::envelope_sha256`].
//! - `source_uri` is `{source_uri_base}/{percent_encoded operation_id}`.
//!
//! ## Outcome mapping
//!
//! `deliver` looks up the destination first, because AkiDB-R stores one head
//! per document key:
//!
//! 1. Initial lookup `Delivered` -> `Delivered` (repeat with the same digest).
//!    Initial lookup `Conflict` -> `Conflict` (same key, different version).
//!    Initial lookup `Incomplete` -> `Uncertain` (the head has this version
//!    but not every chunk is durable; an operator repairs it, and a second
//!    write would not).
//! 2. Initial lookup error before any write was sent -> `Retry` for a
//!    transient status (`Unavailable`, `DeadlineExceeded`, `Aborted`,
//!    `Cancelled`, `ResourceExhausted`, `Unknown`, `Internal`) and
//!    `Uncertain` for any other, which a retry cannot fix.
//! 3. Initial lookup `Absent` -> build chunks and send `ReplaceDocument` with
//!    an empty `expected_revision` (compare-and-swap against "no head").
//! 4. `ReplaceDocument` success -> `Delivered`.
//! 5. `ReplaceDocument` error (CAS `Aborted`, lost response, or other
//!    transport failure) -> look up again:
//!    - lookup `Delivered` -> `Delivered` (another writer stored this version,
//!      or our write landed and the response was lost);
//!    - lookup `Conflict` -> `Conflict` (another version owns the key);
//!    - lookup `Incomplete` -> `Uncertain`;
//!    - lookup `Absent` -> `Retry` when the `ReplaceDocument` status was
//!      transient (the write is not visible; a retry looks up again and is
//!      still guarded by the compare-and-swap), `Uncertain` for a
//!      deterministic rejection such as `InvalidArgument`;
//!    - lookup failed -> `Uncertain` (a write may have landed and the
//!      destination cannot tell us; block for review).
//!
//! A chunker failure happens before any write is sent, so it maps to `Retry`.
//! A document over AkiDB-R's chunk or request-size bound, after reserving
//! room for the metadata the server adds to each chunk, maps to `Uncertain`
//! before it is sent, because AkiDB-R reports it with `ResourceExhausted`,
//! which the adapter otherwise treats as transient saturation.
//! An invalid envelope or adapter configuration cannot succeed on retry, so
//! it maps to `Uncertain` and the AkiDB-S dispatcher blocks it for review.

use crate::envelope::Envelope;
use akidb_contracts::document::validate_document_bounds;
use akidb_proto::akidb_client::AkidbClient;
use akidb_proto::{
    DocumentChunk, GetDocumentRequest, GetDocumentResponse, ReplaceDocumentRequest,
    ReplaceDocumentResponse,
};
use async_trait::async_trait;
use prost::Message;
use tonic::transport::Channel;
use tonic::{Code, Status};

/// Status codes that may succeed when the same request is sent again.
/// `ResourceExhausted` is included because AkiDB-R admission control uses it
/// for saturation.
fn is_transient(code: Code) -> bool {
    matches!(
        code,
        Code::Unavailable
            | Code::DeadlineExceeded
            | Code::Aborted
            | Code::Cancelled
            | Code::ResourceExhausted
            | Code::Unknown
            | Code::Internal
    )
}

/// Bytes AkiDB-R may add to one chunk before its second size check. It adds
/// `document_id`, `document_version` and `content_hash` (64 hex characters
/// each) and `source_uri` to the chunk metadata, then stamps workspace,
/// principal and embedding-model fields whose size depends on the server.
/// The fixed part covers key names, JSON punctuation and protobuf length
/// growth; `ACL_STAMP_RESERVE` is a conservative allowance for the stamp.
/// A document near the limit may therefore be blocked for review although
/// the server would accept it, which is safe.
const ACL_STAMP_RESERVE: usize = 1024;

fn stamp_reserve(source_uri: &str) -> usize {
    3 * 64 + source_uri.len() + 128 + ACL_STAMP_RESERVE
}

fn retry_or_block(status: &Status) -> DeliveryOutcome {
    if is_transient(status.code()) {
        DeliveryOutcome::Retry
    } else {
        DeliveryOutcome::Uncertain
    }
}

/// Outcome of delivering one envelope to a destination.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryOutcome {
    /// The destination stores this envelope version.
    Delivered,
    /// The destination already stores a different version for the same key.
    Conflict,
    /// Nothing is known to have been stored; retry the delivery.
    Retry,
    /// A write may have landed and the destination could not reconcile it.
    Uncertain,
}

/// Outcome of asking the destination what it stores for an envelope key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LookupOutcome {
    /// The destination stores this envelope version.
    Delivered,
    /// The destination has no document head for this key.
    Absent,
    /// The destination stores a different version for this key.
    Conflict,
    /// The head carries this version, but not every chunk is durable yet.
    /// AkiDB-R reports this through `GetDocument.complete`.
    Incomplete,
}

/// Mirror of AkiDB-S `SendOutcome` so this crate does not depend on the
/// separate `akidb-s` workspace.
///
/// `DeliveryOutcome::Conflict` maps to `SendOutcome::Uncertain`, which makes
/// the AkiDB-S dispatcher block the delivery for review rather than retrying a
/// conflicting version forever.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    /// The destination accepted the delivery; the record is marked delivered.
    Delivered,
    /// The send failed or was not attempted; the record stays pending.
    Retry,
    /// The destination outcome is unknown; the record is blocked for review.
    Uncertain,
}

impl From<DeliveryOutcome> for SendOutcome {
    fn from(outcome: DeliveryOutcome) -> Self {
        match outcome {
            DeliveryOutcome::Delivered => SendOutcome::Delivered,
            DeliveryOutcome::Retry => SendOutcome::Retry,
            DeliveryOutcome::Uncertain | DeliveryOutcome::Conflict => SendOutcome::Uncertain,
        }
    }
}

/// Async document-store boundary used by [`RetrievalAdapter`].
///
/// Implemented for the generated tonic client in `akidb-proto`
/// ([`AkidbClient<Channel>`]). Tests can provide an in-memory fake.
#[async_trait]
pub trait DocumentStore: Send + Sync {
    async fn replace(
        &self,
        request: ReplaceDocumentRequest,
    ) -> Result<ReplaceDocumentResponse, Status>;

    async fn get(&self, request: GetDocumentRequest) -> Result<GetDocumentResponse, Status>;
}

#[async_trait]
impl DocumentStore for AkidbClient<Channel> {
    async fn replace(
        &self,
        request: ReplaceDocumentRequest,
    ) -> Result<ReplaceDocumentResponse, Status> {
        // The generated client is `Clone` and its RPCs take `&mut self`; each
        // call clones the cheap channel handle so the adapter can keep `&self`.
        let mut client = self.clone();
        client
            .replace_document(request)
            .await
            .map(|response| response.into_inner())
    }

    async fn get(&self, request: GetDocumentRequest) -> Result<GetDocumentResponse, Status> {
        let mut client = self.clone();
        client
            .get_document(request)
            .await
            .map(|response| response.into_inner())
    }
}

/// Builds the AkiDB-R chunks (text and vectors) from an envelope payload.
///
/// The host owns the embedding model, so it supplies this callback.
pub type Chunker = Box<dyn Fn(&Envelope) -> Result<Vec<DocumentChunk>, String> + Send + Sync>;

/// Retrieval destination adapter for AkiDB-R.
pub struct RetrievalAdapter<S: DocumentStore> {
    pub store: S,
    pub collection: String,
    pub source_uri_base: String,
    pub settings_fingerprint: String,
    pub chunker: Chunker,
}

impl<S: DocumentStore> RetrievalAdapter<S> {
    pub fn new(
        store: S,
        collection: impl Into<String>,
        source_uri_base: impl Into<String>,
        settings_fingerprint: impl Into<String>,
        chunker: impl Fn(&Envelope) -> Result<Vec<DocumentChunk>, String> + Send + Sync + 'static,
    ) -> Self {
        Self {
            store,
            collection: collection.into(),
            source_uri_base: source_uri_base.into(),
            settings_fingerprint: settings_fingerprint.into(),
            chunker: Box::new(chunker),
        }
    }

    /// Deliver one envelope, using the destination's durable state to resolve
    /// retries, conflicts and lost responses. See the module docs for the full
    /// outcome mapping.
    pub async fn deliver(&self, envelope: &Envelope) -> DeliveryOutcome {
        if envelope.validate().is_err() || self.validate_config().is_err() {
            // Nothing was sent, but a retry cannot succeed either. Report
            // Uncertain so the AkiDB-S dispatcher blocks it for review.
            return DeliveryOutcome::Uncertain;
        }
        match self.try_lookup(envelope).await {
            Ok(LookupOutcome::Delivered) => return DeliveryOutcome::Delivered,
            Ok(LookupOutcome::Conflict) => return DeliveryOutcome::Conflict,
            // A partial head needs repair, not a second write.
            Ok(LookupOutcome::Incomplete) => return DeliveryOutcome::Uncertain,
            Ok(LookupOutcome::Absent) => {}
            // Nothing was sent. A transient failure can be retried; a
            // rejection such as PermissionDenied cannot succeed on retry.
            Err(status) => return retry_or_block(&status),
        }
        let chunks = match (self.chunker)(envelope) {
            Ok(chunks) => chunks,
            Err(_) => return DeliveryOutcome::Retry,
        };
        let request = ReplaceDocumentRequest {
            collection: self.collection.clone(),
            document_id: envelope.document_id(),
            source_uri: self.source_uri(&envelope.operation_id),
            document_version: envelope.envelope_sha256(),
            settings_fingerprint: self.settings_fingerprint.clone(),
            expected_revision: String::new(),
            chunks,
            legacy_id_prefix: String::new(),
        };
        // AkiDB-R reports an oversized document as ResourceExhausted, the
        // same code its admission control uses for saturation. Check the
        // bounds here, so a document that can never fit is blocked for
        // review instead of retried. The server checks again after it adds
        // metadata to every chunk, so reserve room for that.
        let stamped = request.encoded_len().saturating_add(
            request
                .chunks
                .len()
                .saturating_mul(stamp_reserve(&request.source_uri)),
        );
        if validate_document_bounds(request.chunks.len(), stamped).is_err() {
            return DeliveryOutcome::Uncertain;
        }
        match self.store.replace(request).await {
            Ok(_) => DeliveryOutcome::Delivered,
            Err(status) => {
                // CAS failure, lost response or transport error after a write
                // was attempted: reconcile against the destination's head.
                match self.try_lookup(envelope).await {
                    Ok(LookupOutcome::Delivered) => DeliveryOutcome::Delivered,
                    Ok(LookupOutcome::Conflict) => DeliveryOutcome::Conflict,
                    Ok(LookupOutcome::Incomplete) => DeliveryOutcome::Uncertain,
                    // Nothing landed. A deterministic rejection, such as an
                    // invalid chunk, would fail the same way on every retry.
                    Ok(LookupOutcome::Absent) => retry_or_block(&status),
                    Err(_) => DeliveryOutcome::Uncertain,
                }
            }
        }
    }

    /// Ask the destination what it stores for this envelope key.
    ///
    /// A read failure is returned as an error. It never reads as `Absent`,
    /// because reconciliation must not mistake an unreachable destination
    /// for a missing effect.
    pub async fn lookup(&self, envelope: &Envelope) -> Result<LookupOutcome, Status> {
        self.try_lookup(envelope).await
    }

    async fn try_lookup(&self, envelope: &Envelope) -> Result<LookupOutcome, Status> {
        let response = self
            .store
            .get(GetDocumentRequest {
                collection: self.collection.clone(),
                document_id: envelope.document_id(),
            })
            .await?;
        if !response.found {
            return Ok(LookupOutcome::Absent);
        }
        if response.document_version == envelope.envelope_sha256() {
            Ok(if response.complete {
                LookupOutcome::Delivered
            } else {
                LookupOutcome::Incomplete
            })
        } else {
            Ok(LookupOutcome::Conflict)
        }
    }

    fn validate_config(&self) -> Result<(), ()> {
        if self.collection.is_empty() {
            return Err(());
        }
        if self.settings_fingerprint.len() != 64
            || !self
                .settings_fingerprint
                .bytes()
                .all(|b| b.is_ascii_hexdigit())
        {
            return Err(());
        }
        let base = self.source_uri_base.trim_end_matches('/');
        let probe = format!("{base}/");
        match url::Url::parse(&probe) {
            Ok(url) if !url.cannot_be_a_base() => Ok(()),
            _ => Err(()),
        }
    }

    fn source_uri(&self, operation_id: &str) -> String {
        let base = self.source_uri_base.trim_end_matches('/');
        format!("{base}/{}", percent_encode_path_segment(operation_id))
    }
}

fn percent_encode_path_segment(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &byte in input.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use tonic::Code;

    #[derive(Clone)]
    struct FakeDocument {
        revision: String,
        document_version: String,
        settings_fingerprint: String,
        chunk_count: u32,
        complete: bool,
    }

    #[derive(Default)]
    struct FakeInner {
        documents: HashMap<(String, String), FakeDocument>,
        requests: Vec<ReplaceDocumentRequest>,
        replace_calls: usize,
        revision_counter: u64,
        get_error: Option<Code>,
    }

    enum Action {
        StoreBeforeCas { version: String },
        CommitThenLoseResponse,
        FailWithoutWriting,
        RejectWithoutWriting(Code),
        FailAndBreakLookup,
    }

    #[derive(Default)]
    struct FakeStore {
        inner: Mutex<FakeInner>,
        actions: Mutex<std::collections::VecDeque<Action>>,
    }

    impl FakeStore {
        fn new() -> Self {
            Self::default()
        }

        fn push_action(&self, action: Action) {
            self.actions.lock().unwrap().push_back(action);
        }

        fn fail_gets(&self, code: Code) {
            self.inner.lock().unwrap().get_error = Some(code);
        }

        fn seed(&self, collection: &str, document_id: &str, document_version: &str) {
            let mut inner = self.inner.lock().unwrap();
            inner.revision_counter += 1;
            let revision = format!("seed-{}", inner.revision_counter);
            inner.documents.insert(
                (collection.to_string(), document_id.to_string()),
                FakeDocument {
                    revision,
                    document_version: document_version.to_string(),
                    settings_fingerprint: String::new(),
                    chunk_count: 1,
                    complete: true,
                },
            );
        }

        fn mark_incomplete(&self, collection: &str, document_id: &str) {
            let mut inner = self.inner.lock().unwrap();
            let key = (collection.to_string(), document_id.to_string());
            inner.documents.get_mut(&key).unwrap().complete = false;
        }

        fn replace_calls(&self) -> usize {
            self.inner.lock().unwrap().replace_calls
        }

        fn request_count(&self) -> usize {
            self.inner.lock().unwrap().requests.len()
        }

        fn last_request(&self) -> ReplaceDocumentRequest {
            self.inner
                .lock()
                .unwrap()
                .requests
                .last()
                .cloned()
                .expect("a replace request was recorded")
        }

        fn stored_version(&self, collection: &str, document_id: &str) -> Option<String> {
            self.inner
                .lock()
                .unwrap()
                .documents
                .get(&(collection.to_string(), document_id.to_string()))
                .map(|document| document.document_version.clone())
        }

        fn stored_revision(&self, collection: &str, document_id: &str) -> Option<String> {
            self.inner
                .lock()
                .unwrap()
                .documents
                .get(&(collection.to_string(), document_id.to_string()))
                .map(|document| document.revision.clone())
        }

        fn document_count(&self) -> usize {
            self.inner.lock().unwrap().documents.len()
        }
    }

    #[async_trait]
    impl DocumentStore for FakeStore {
        async fn replace(
            &self,
            request: ReplaceDocumentRequest,
        ) -> Result<ReplaceDocumentResponse, Status> {
            let action = self.actions.lock().unwrap().pop_front();
            let mut inner = self.inner.lock().unwrap();
            inner.replace_calls += 1;
            inner.requests.push(request.clone());
            let key = (request.collection.clone(), request.document_id.clone());
            let mut lost_after_commit = false;
            match action {
                Some(Action::FailWithoutWriting) => {
                    return Err(Status::unavailable("connection refused before write"));
                }
                Some(Action::RejectWithoutWriting(code)) => {
                    return Err(Status::new(code, "rejected"));
                }
                Some(Action::FailAndBreakLookup) => {
                    inner.get_error = Some(Code::Unavailable);
                    return Err(Status::unavailable("transport lost after send"));
                }
                Some(Action::StoreBeforeCas { version }) => {
                    // Another writer wins the race between our lookup and CAS.
                    inner.revision_counter += 1;
                    let revision = format!("race-{}", inner.revision_counter);
                    inner.documents.insert(
                        key.clone(),
                        FakeDocument {
                            revision,
                            document_version: version,
                            settings_fingerprint: request.settings_fingerprint.clone(),
                            chunk_count: request.chunks.len() as u32,
                            complete: true,
                        },
                    );
                }
                Some(Action::CommitThenLoseResponse) => lost_after_commit = true,
                None => {}
            }
            let current_revision = inner
                .documents
                .get(&key)
                .map(|document| document.revision.clone())
                .unwrap_or_default();
            if current_revision != request.expected_revision {
                return Err(Status::aborted(
                    "document revision changed; refresh GetDocument before retrying",
                ));
            }
            inner.revision_counter += 1;
            let revision = format!("rev-{}", inner.revision_counter);
            let chunk_count = request.chunks.len() as u32;
            inner.documents.insert(
                key,
                FakeDocument {
                    revision: revision.clone(),
                    document_version: request.document_version.clone(),
                    settings_fingerprint: request.settings_fingerprint.clone(),
                    chunk_count,
                    complete: true,
                },
            );
            if lost_after_commit {
                Err(Status::unavailable("lost response after commit"))
            } else {
                Ok(ReplaceDocumentResponse {
                    revision,
                    chunk_count,
                    unchanged: false,
                })
            }
        }

        async fn get(&self, request: GetDocumentRequest) -> Result<GetDocumentResponse, Status> {
            let inner = self.inner.lock().unwrap();
            if let Some(code) = inner.get_error {
                return Err(Status::new(code, "injected get failure"));
            }
            let key = (request.collection, request.document_id);
            Ok(match inner.documents.get(&key) {
                Some(document) => GetDocumentResponse {
                    found: true,
                    revision: document.revision.clone(),
                    document_version: document.document_version.clone(),
                    settings_fingerprint: document.settings_fingerprint.clone(),
                    chunk_count: document.chunk_count,
                    complete: document.complete,
                },
                None => GetDocumentResponse::default(),
            })
        }
    }

    const FINGERPRINT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn test_adapter(store: FakeStore) -> RetrievalAdapter<FakeStore> {
        RetrievalAdapter::new(
            store,
            "default",
            "https://akidb.example/tasks",
            FINGERPRINT,
            |envelope| {
                Ok(vec![DocumentChunk {
                    vector: vec![1.0, 0.0],
                    metadata: b"{}".to_vec(),
                    text: format!("chunk for {}", envelope.operation_id),
                }])
            },
        )
    }

    fn envelope(payload: &str) -> Envelope {
        Envelope {
            workspace_id: "ws".into(),
            task_id: "task-1".into(),
            run_id: "run-1".into(),
            attempt_id: "attempt-1".into(),
            operation_id: "op-é-🙂".into(),
            event_id: "evt-1".into(),
            sequence: "1".into(),
            destination: "retrieval".into(),
            payload: payload.into(),
        }
    }

    #[tokio::test]
    async fn first_delivery_sends_the_expected_replace_request() {
        let adapter = test_adapter(FakeStore::new());
        let envelope = envelope("{}");
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Delivered);
        let request = adapter.store.last_request();
        assert_eq!(request.collection, "default");
        assert_eq!(request.document_id, envelope.document_id());
        assert_eq!(request.document_version, envelope.envelope_sha256());
        assert_eq!(request.settings_fingerprint, FINGERPRINT);
        assert_eq!(request.expected_revision, "");
        assert_eq!(
            request.source_uri,
            "https://akidb.example/tasks/op-%C3%A9-%F0%9F%99%82"
        );
        assert_eq!(request.legacy_id_prefix, "");
        assert_eq!(request.chunks.len(), 1);
        assert_eq!(request.chunks[0].text, "chunk for op-é-🙂");
        assert_eq!(adapter.store.replace_calls(), 1);
        assert_eq!(adapter.store.document_count(), 1);
        let expected_version = envelope.envelope_sha256();
        assert_eq!(
            adapter
                .store
                .stored_version("default", &envelope.document_id())
                .as_deref(),
            Some(expected_version.as_str())
        );
    }

    #[tokio::test]
    async fn duplicate_delivery_is_delivered_with_one_replace_total() {
        let adapter = test_adapter(FakeStore::new());
        let envelope = envelope("{}");
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Delivered);
        let revision = adapter
            .store
            .stored_revision("default", &envelope.document_id())
            .unwrap();
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Delivered);
        assert_eq!(adapter.store.replace_calls(), 1);
        assert_eq!(adapter.store.request_count(), 1);
        assert_eq!(
            adapter
                .store
                .stored_revision("default", &envelope.document_id())
                .as_deref(),
            Some(revision.as_str())
        );
    }

    #[tokio::test]
    async fn different_stored_version_is_a_conflict_and_is_not_replaced() {
        let store = FakeStore::new();
        let envelope = envelope("{}");
        let other_version = "b".repeat(64);
        store.seed("default", &envelope.document_id(), &other_version);
        let adapter = test_adapter(store);
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Conflict);
        assert_eq!(adapter.store.replace_calls(), 0);
        assert_eq!(
            adapter
                .store
                .stored_version("default", &envelope.document_id())
                .as_deref(),
            Some(other_version.as_str())
        );
    }

    #[tokio::test]
    async fn cas_race_with_the_same_version_is_delivered() {
        let store = FakeStore::new();
        let envelope = envelope("{}");
        let version = envelope.envelope_sha256();
        store.push_action(Action::StoreBeforeCas {
            version: version.clone(),
        });
        let adapter = test_adapter(store);
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Delivered);
        assert_eq!(adapter.store.replace_calls(), 1);
        assert_eq!(
            adapter
                .store
                .stored_version("default", &envelope.document_id())
                .as_deref(),
            Some(version.as_str())
        );
        assert!(adapter
            .store
            .stored_revision("default", &envelope.document_id())
            .unwrap()
            .starts_with("race-"));
    }

    #[tokio::test]
    async fn cas_race_with_a_different_version_is_a_conflict() {
        let store = FakeStore::new();
        let envelope = envelope("{}");
        let other_version = "c".repeat(64);
        store.push_action(Action::StoreBeforeCas {
            version: other_version.clone(),
        });
        let adapter = test_adapter(store);
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Conflict);
        assert_eq!(adapter.store.replace_calls(), 1);
        assert_eq!(
            adapter
                .store
                .stored_version("default", &envelope.document_id())
                .as_deref(),
            Some(other_version.as_str())
        );
    }

    #[tokio::test]
    async fn lost_response_is_resolved_by_lookup() {
        let store = FakeStore::new();
        let envelope = envelope("{}");
        store.push_action(Action::CommitThenLoseResponse);
        let adapter = test_adapter(store);
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Delivered);
        assert_eq!(adapter.store.replace_calls(), 1);
        assert_eq!(adapter.store.document_count(), 1);
        let expected_version = envelope.envelope_sha256();
        assert_eq!(
            adapter
                .store
                .stored_version("default", &envelope.document_id())
                .as_deref(),
            Some(expected_version.as_str())
        );
    }

    #[tokio::test]
    async fn transport_error_that_lookup_cannot_resolve_is_uncertain() {
        let store = FakeStore::new();
        let envelope = envelope("{}");
        store.push_action(Action::FailAndBreakLookup);
        let adapter = test_adapter(store);
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Uncertain);
        assert_eq!(adapter.store.replace_calls(), 1);
    }

    #[tokio::test]
    async fn replace_failure_confirmed_absent_is_retry() {
        let store = FakeStore::new();
        let envelope = envelope("{}");
        store.push_action(Action::FailWithoutWriting);
        let adapter = test_adapter(store);
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Retry);
        assert_eq!(adapter.store.replace_calls(), 1);
        assert_eq!(adapter.store.document_count(), 0);
    }

    #[tokio::test]
    async fn a_deterministic_rejection_is_uncertain_not_retried_forever() {
        for code in [
            Code::InvalidArgument,
            Code::FailedPrecondition,
            Code::PermissionDenied,
        ] {
            let store = FakeStore::new();
            store.push_action(Action::RejectWithoutWriting(code));
            let adapter = test_adapter(store);
            assert_eq!(
                adapter.deliver(&envelope("{}")).await,
                DeliveryOutcome::Uncertain
            );
            assert_eq!(adapter.store.document_count(), 0);
        }
        let store = FakeStore::new();
        store.push_action(Action::RejectWithoutWriting(Code::ResourceExhausted));
        let adapter = test_adapter(store);
        assert_eq!(
            adapter.deliver(&envelope("{}")).await,
            DeliveryOutcome::Retry
        );
    }

    #[tokio::test]
    async fn an_oversized_document_is_uncertain_before_any_write() {
        let store = FakeStore::new();
        let adapter: RetrievalAdapter<FakeStore> = RetrievalAdapter::new(
            store,
            "default",
            "https://akidb.example/tasks",
            FINGERPRINT,
            |_| {
                Ok((0..2049)
                    .map(|i| DocumentChunk {
                        text: format!("chunk {i}"),
                        vector: vec![0.0, 1.0],
                        metadata: b"{}".to_vec(),
                    })
                    .collect())
            },
        );
        assert_eq!(
            adapter.deliver(&envelope("{}")).await,
            DeliveryOutcome::Uncertain
        );
        assert_eq!(adapter.store.replace_calls(), 0);
    }

    #[tokio::test]
    async fn a_document_that_only_fits_before_server_stamping_is_uncertain() {
        // One chunk under the request bound, but without room for the
        // metadata AkiDB-R adds before its second check.
        let text = "x".repeat(akidb_contracts::document::MAX_DOCUMENT_REQUEST_BYTES - 600);
        let store = FakeStore::new();
        let adapter: RetrievalAdapter<FakeStore> = RetrievalAdapter::new(
            store,
            "default",
            "https://akidb.example/tasks",
            FINGERPRINT,
            move |_| {
                Ok(vec![DocumentChunk {
                    text: text.clone(),
                    vector: vec![0.0, 1.0],
                    metadata: b"{}".to_vec(),
                }])
            },
        );
        assert_eq!(
            adapter.deliver(&envelope("{}")).await,
            DeliveryOutcome::Uncertain
        );
        assert_eq!(adapter.store.replace_calls(), 0);
    }

    #[tokio::test]
    async fn a_rejected_lookup_is_uncertain() {
        let store = FakeStore::new();
        store.fail_gets(Code::PermissionDenied);
        let adapter = test_adapter(store);
        assert_eq!(
            adapter.deliver(&envelope("{}")).await,
            DeliveryOutcome::Uncertain
        );
        assert_eq!(adapter.store.replace_calls(), 0);
    }

    #[tokio::test]
    async fn unavailable_before_any_write_is_retry() {
        let store = FakeStore::new();
        store.fail_gets(Code::Unavailable);
        let adapter = test_adapter(store);
        let envelope = envelope("{}");
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Retry);
        assert_eq!(adapter.store.replace_calls(), 0);
    }

    #[tokio::test]
    async fn chunker_failure_is_retry_before_any_write() {
        let store = FakeStore::new();
        let adapter: RetrievalAdapter<FakeStore> = RetrievalAdapter::new(
            store,
            "default",
            "https://akidb.example/tasks",
            FINGERPRINT,
            |_| Err("embedding unavailable".into()),
        );
        let envelope = envelope("{}");
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Retry);
        assert_eq!(adapter.store.replace_calls(), 0);
    }

    #[tokio::test]
    async fn invalid_configuration_is_uncertain_before_any_write() {
        let store = FakeStore::new();
        let adapter: RetrievalAdapter<FakeStore> =
            RetrievalAdapter::new(store, "default", "not-an-absolute-uri", FINGERPRINT, |_| {
                Ok(vec![])
            });
        assert_eq!(
            adapter.deliver(&envelope("{}")).await,
            DeliveryOutcome::Uncertain
        );
        assert_eq!(adapter.store.replace_calls(), 0);
    }

    #[tokio::test]
    async fn a_partial_head_is_uncertain_and_never_rewritten() {
        let envelope = envelope("{}");
        let adapter = test_adapter(FakeStore::new());
        adapter.store.seed(
            "default",
            &envelope.document_id(),
            &envelope.envelope_sha256(),
        );
        adapter
            .store
            .mark_incomplete("default", &envelope.document_id());
        assert_eq!(
            adapter.lookup(&envelope).await.unwrap(),
            LookupOutcome::Incomplete
        );
        assert_eq!(adapter.deliver(&envelope).await, DeliveryOutcome::Uncertain);
        assert_eq!(adapter.store.replace_calls(), 0);
    }

    #[tokio::test]
    async fn lookup_reports_absent_delivered_and_conflict() {
        let envelope = envelope("{}");
        let store = FakeStore::new();
        let adapter = test_adapter(store);
        assert_eq!(
            adapter.lookup(&envelope).await.unwrap(),
            LookupOutcome::Absent
        );
        let version = envelope.envelope_sha256();
        adapter
            .store
            .seed("default", &envelope.document_id(), &version);
        assert_eq!(
            adapter.lookup(&envelope).await.unwrap(),
            LookupOutcome::Delivered
        );
        adapter
            .store
            .seed("default", &envelope.document_id(), &"d".repeat(64));
        assert_eq!(
            adapter.lookup(&envelope).await.unwrap(),
            LookupOutcome::Conflict
        );
    }

    #[tokio::test]
    async fn lookup_read_error_is_an_error_not_absent() {
        let store = FakeStore::new();
        store.fail_gets(Code::Unavailable);
        let adapter = test_adapter(store);
        let error = adapter.lookup(&envelope("{}")).await.unwrap_err();
        assert_eq!(error.code(), Code::Unavailable);
    }

    #[test]
    fn conflict_maps_to_uncertain_send_outcome() {
        assert_eq!(
            SendOutcome::from(DeliveryOutcome::Delivered),
            SendOutcome::Delivered
        );
        assert_eq!(
            SendOutcome::from(DeliveryOutcome::Retry),
            SendOutcome::Retry
        );
        assert_eq!(
            SendOutcome::from(DeliveryOutcome::Uncertain),
            SendOutcome::Uncertain
        );
        assert_eq!(
            SendOutcome::from(DeliveryOutcome::Conflict),
            SendOutcome::Uncertain
        );
    }

    #[test]
    fn tonic_generated_client_implements_document_store() {
        fn assert_document_store<T: DocumentStore>() {}
        assert_document_store::<AkidbClient<Channel>>();
    }
}
