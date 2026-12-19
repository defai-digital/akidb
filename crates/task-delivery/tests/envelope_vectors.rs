//! Reproduces the published task-envelope v1 test vectors exactly.

use akidb_task_delivery::{Envelope, ENVELOPE_SCHEMA_V1};
use serde_json::Value;
use std::path::Path;

#[test]
fn reproduces_all_task_envelope_v1_vectors() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("docs")
        .join("development")
        .join("task-envelope-v1-vectors.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()));
    let document: Value = serde_json::from_str(&raw).expect("valid vectors JSON");
    assert_eq!(
        document
            .get("schema")
            .and_then(Value::as_str)
            .expect("schema field"),
        ENVELOPE_SCHEMA_V1
    );
    let vectors = document
        .get("vectors")
        .and_then(Value::as_array)
        .expect("vectors array");
    assert_eq!(vectors.len(), 5);

    for (index, vector) in vectors.iter().enumerate() {
        let fields = vector.get("envelope").expect("envelope object");
        let envelope = Envelope {
            workspace_id: text(fields, "workspace_id"),
            task_id: text(fields, "task_id"),
            run_id: text(fields, "run_id"),
            attempt_id: text(fields, "attempt_id"),
            operation_id: text(fields, "operation_id"),
            event_id: text(fields, "event_id"),
            sequence: text(fields, "sequence"),
            destination: text(fields, "destination"),
            payload: text(fields, "payload"),
        };
        envelope
            .validate()
            .unwrap_or_else(|error| panic!("vector {index} failed validation: {error}"));
        assert_eq!(
            envelope.payload_sha256(),
            text(vector, "payload_sha256"),
            "vector {index} payload_sha256"
        );
        assert_eq!(
            envelope.envelope_sha256(),
            text(vector, "envelope_sha256"),
            "vector {index} envelope_sha256"
        );
        assert_eq!(
            envelope.document_id(),
            text(vector, "document_id"),
            "vector {index} document_id"
        );
    }
}

fn text(value: &Value, field: &str) -> String {
    value
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("missing string field {field}"))
        .to_string()
}
