//! Cross-component task delivery envelope and AkiDB-R retrieval adapter.
//!
//! This crate implements the wire contract in
//! `docs/development/task-envelope.md` and the AkiDB-R adapter described in
//! ADR-0006. It depends only on the public gRPC interface of AkiDB-R.

pub mod adapter;
pub mod envelope;

pub use adapter::{
    Chunker, DeliveryOutcome, DocumentStore, LookupOutcome, RetrievalAdapter, SendOutcome,
};
pub use envelope::{Envelope, EnvelopeError, ENVELOPE_SCHEMA_V1};
