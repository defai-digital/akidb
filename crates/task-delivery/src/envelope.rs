//! Task delivery envelope v1 and its length-prefixed SHA-256 digests.
//!
//! The encoding matches `docs/development/task-envelope.md` exactly: a domain
//! tag, one zero byte, then each field as a 4-byte big-endian UTF-8 byte
//! length followed by its bytes.

use sha2::{Digest, Sha256};
use std::fmt;

/// Schema tag for the v1 envelope and envelope digest domain.
pub const ENVELOPE_SCHEMA_V1: &str = "akidb.task-envelope.v1";

/// Domain tag for the AkiDB-R document identifier.
pub const DOCUMENT_ID_TAG_V1: &str = "akidb.task-envelope.v1.document";

/// One committed delivery effect in the v1 wire contract.
///
/// `sequence` is canonical decimal text (base-10, no sign, no leading zeros).
/// `attempt_id` is recorded for audit but excluded from `envelope_sha256`, so
/// a retry by another attempt remains the same effect.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Envelope {
    pub workspace_id: String,
    pub task_id: String,
    pub run_id: String,
    pub attempt_id: String,
    pub operation_id: String,
    pub event_id: String,
    pub sequence: String,
    pub destination: String,
    pub payload: String,
}

/// Validation failure for an [`Envelope`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EnvelopeError {
    #[error("sequence must be canonical base-10 text without a sign or leading zeros: {0:?}")]
    InvalidSequence(String),
    #[error("{0} must not be empty")]
    EmptyField(&'static str),
}

impl Envelope {
    /// Validate the envelope's contract invariants.
    ///
    /// `run_id`, `attempt_id` and `payload` may be empty; the identity fields
    /// and `sequence` must be present and `sequence` must be canonical decimal
    /// text. Text is never normalized.
    pub fn validate(&self) -> Result<(), EnvelopeError> {
        for (name, value) in [
            ("workspace_id", &self.workspace_id),
            ("task_id", &self.task_id),
            ("operation_id", &self.operation_id),
            ("event_id", &self.event_id),
            ("destination", &self.destination),
        ] {
            if value.is_empty() {
                return Err(EnvelopeError::EmptyField(name));
            }
        }
        if !is_canonical_sequence(&self.sequence) {
            return Err(EnvelopeError::InvalidSequence(self.sequence.clone()));
        }
        Ok(())
    }

    /// Plain SHA-256 of the payload bytes, as 64 lowercase hex characters.
    pub fn payload_sha256(&self) -> String {
        hex_encode(&Sha256::digest(self.payload.as_bytes()))
    }

    /// SHA-256 of the v1 envelope domain tag and the identity fields in spec
    /// order (excluding `attempt_id`).
    pub fn envelope_sha256(&self) -> String {
        tagged_digest(
            ENVELOPE_SCHEMA_V1,
            &[
                &self.workspace_id,
                &self.task_id,
                &self.run_id,
                &self.operation_id,
                &self.event_id,
                &self.sequence,
                &self.destination,
                &self.payload,
            ],
        )
    }

    /// SHA-256 of the AkiDB-R document domain tag and the
    /// workspace/destination/operation key.
    pub fn document_id(&self) -> String {
        tagged_digest(
            DOCUMENT_ID_TAG_V1,
            &[&self.workspace_id, &self.destination, &self.operation_id],
        )
    }
}

impl fmt::Display for Envelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "workspace={} task={} run={} operation={} event={} sequence={} destination={}",
            self.workspace_id,
            self.task_id,
            self.run_id,
            self.operation_id,
            self.event_id,
            self.sequence,
            self.destination
        )
    }
}

fn is_canonical_sequence(value: &str) -> bool {
    if value == "0" {
        return true;
    }
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b'1'..=b'9')) && bytes.all(|b| b.is_ascii_digit())
}

fn tagged_digest(tag: &str, fields: &[&str]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(tag.as_bytes());
    hasher.update([0u8]);
    for field in fields {
        let len = u32::try_from(field.len()).expect("envelope field exceeds u32 length");
        hasher.update(len.to_be_bytes());
        hasher.update(field.as_bytes());
    }
    hex_encode(&hasher.finalize())
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_envelope() -> Envelope {
        Envelope {
            workspace_id: "ws".into(),
            task_id: "task-1".into(),
            run_id: "run-1".into(),
            attempt_id: "attempt-1".into(),
            operation_id: "op-1".into(),
            event_id: "evt-1".into(),
            sequence: "1".into(),
            destination: "retrieval".into(),
            payload: "{}".into(),
        }
    }

    #[test]
    fn validates_canonical_sequences() {
        for sequence in ["0", "1", "10", "9007199254740993"] {
            let mut envelope = valid_envelope();
            envelope.sequence = sequence.into();
            assert!(envelope.validate().is_ok(), "sequence {sequence}");
        }
    }

    #[test]
    fn rejects_non_canonical_sequences() {
        for sequence in ["", "00", "01", "-1", "+1", " 1", "1 ", "1.0", "1e3", "abc"] {
            let mut envelope = valid_envelope();
            envelope.sequence = sequence.into();
            assert_eq!(
                envelope.validate(),
                Err(EnvelopeError::InvalidSequence(sequence.into())),
                "sequence {sequence:?}"
            );
        }
    }

    #[test]
    fn rejects_empty_identity_fields_but_allows_optional_ones() {
        for field in [
            "workspace_id",
            "task_id",
            "operation_id",
            "event_id",
            "destination",
        ] {
            let mut envelope = valid_envelope();
            match field {
                "workspace_id" => envelope.workspace_id.clear(),
                "task_id" => envelope.task_id.clear(),
                "operation_id" => envelope.operation_id.clear(),
                "event_id" => envelope.event_id.clear(),
                "destination" => envelope.destination.clear(),
                _ => unreachable!(),
            }
            assert!(envelope.validate().is_err(), "{field}");
        }
        let mut envelope = valid_envelope();
        envelope.run_id.clear();
        envelope.attempt_id.clear();
        envelope.payload.clear();
        assert!(envelope.validate().is_ok());
    }

    #[test]
    fn attempt_id_is_not_part_of_the_envelope_digest() {
        let first = valid_envelope();
        let mut retry = first.clone();
        retry.attempt_id = "attempt-2".into();
        assert_eq!(first.envelope_sha256(), retry.envelope_sha256());
        assert_eq!(first.document_id(), retry.document_id());
    }
}
