//! Cross-component task delivery envelope, recovery manifest and AkiDB-R
//! retrieval adapter.
//!
//! This crate implements the wire contracts in
//! `docs/development/task-envelope.md` and
//! `docs/development/recovery-manifest.md`, and the AkiDB-R adapter described
//! in ADR-0006. It depends only on the public gRPC interface of AkiDB-R.

pub mod adapter;
pub mod envelope;
pub mod manifest;

pub use adapter::{
    Chunker, DeliveryOutcome, DocumentStore, LookupOutcome, RetrievalAdapter, SendOutcome,
};
pub use envelope::{Envelope, EnvelopeError, ENVELOPE_SCHEMA_V1};
pub use manifest::{
    check_agreement, seal, verify, ComponentEntry, DestinationEntry, Disagreement, ManifestError,
    RecoveryManifest, SealedManifest, TaskSummary, MANIFEST_SCHEMA_V1,
};
