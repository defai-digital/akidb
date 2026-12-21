//! Recovery manifest v1 vectors, strict verification and agreement checks.

use akidb_task_delivery::{
    check_agreement, seal, verify, DestinationEntry, Disagreement, ManifestError, RecoveryManifest,
    MANIFEST_SCHEMA_V1,
};
use serde_json::Value;
use std::path::Path;

const EXPECTED_DESTINATIONS: &[&str] = &["analytics", "retrieval"];

fn vector_document() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("docs")
        .join("development")
        .join("recovery-manifest-v1-vectors.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("failed to read {}: {error}", path.display()));
    serde_json::from_str(&raw).expect("valid vectors JSON")
}

fn text(value: &Value, field: &str) -> String {
    value
        .get(field)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("missing string field {field}"))
        .to_string()
}

fn vector_key(document: &Value) -> &[u8] {
    let key = document["key"].as_str().expect("vector key").as_bytes();
    assert_eq!(key.len(), 32);
    key
}

fn vector_manifest(document: &Value) -> RecoveryManifest {
    serde_json::from_value(document.get("manifest").expect("manifest field").clone())
        .expect("valid manifest")
}

fn sealed_vector(document: &Value) -> String {
    text(document, "sealed_json")
}

fn disagreements(manifest: &RecoveryManifest, expected_destinations: &[&str]) -> Vec<Disagreement> {
    match check_agreement(manifest, expected_destinations) {
        Err(ManifestError::Disagreement(items)) => items,
        Err(other) => panic!("expected a disagreement error, got {other:?}"),
        Ok(()) => panic!("expected disagreements, got agreement"),
    }
}

#[test]
fn reproduces_published_vector_byte_for_byte() {
    let document = vector_document();
    assert_eq!(text(&document, "schema"), MANIFEST_SCHEMA_V1);
    let manifest = vector_manifest(&document);
    let key = vector_key(&document);
    let sealed = seal(&manifest, key).unwrap();
    assert_eq!(sealed.hmac_sha256, text(&document, "hmac_sha256"));

    let reproduced = serde_json::to_vec(&sealed).unwrap();
    assert_eq!(
        String::from_utf8(reproduced).unwrap(),
        sealed_vector(&document)
    );

    let verified = verify(
        sealed_vector(&document).as_bytes(),
        key,
        EXPECTED_DESTINATIONS,
    )
    .unwrap();
    assert_eq!(verified, manifest);
}

#[test]
fn seal_accepts_owned_and_borrowed_manifests() {
    let document = vector_document();
    let manifest = vector_manifest(&document);
    let key = vector_key(&document);
    let borrowed = seal(&manifest, key).unwrap();
    let owned = seal(manifest, key).unwrap();
    assert_eq!(borrowed, owned);
    assert_eq!(borrowed.hmac_sha256, text(&document, "hmac_sha256"));
}

#[test]
fn changed_count_fails_hmac_verification() {
    let document = vector_document();
    let key = vector_key(&document);
    let sealed_json = sealed_vector(&document);
    let tampered = sealed_json.replacen("\"task_delivered\":12", "\"task_delivered\":13", 1);
    assert_ne!(tampered, sealed_json);
    let error = verify(tampered.as_bytes(), key, EXPECTED_DESTINATIONS).unwrap_err();
    assert!(matches!(error, ManifestError::HmacMismatch), "{error:?}");
}

#[test]
fn reordered_key_fails_as_non_canonical() {
    let document = vector_document();
    let key = vector_key(&document);
    let sealed_json = sealed_vector(&document);
    let original = r#""recovery_generation":2,"schema":"akidb.recovery-manifest.v1""#;
    let reordered = r#""schema":"akidb.recovery-manifest.v1","recovery_generation":2"#;
    let tampered = sealed_json.replacen(original, reordered, 1);
    assert_ne!(tampered, sealed_json);
    let error = verify(tampered.as_bytes(), key, EXPECTED_DESTINATIONS).unwrap_err();
    assert!(matches!(error, ManifestError::NonCanonical), "{error:?}");
}

#[test]
fn extra_whitespace_fails_as_non_canonical() {
    let document = vector_document();
    let key = vector_key(&document);
    let sealed_json = sealed_vector(&document);
    for tampered in [
        sealed_json.replacen("{\"hmac_sha256\":", "{ \"hmac_sha256\":", 1),
        format!("{sealed_json}\n"),
        sealed_json.replacen("\"manifest\":{", "\"manifest\": {", 1),
    ] {
        assert_ne!(tampered, sealed_json);
        let error = verify(tampered.as_bytes(), key, EXPECTED_DESTINATIONS).unwrap_err();
        assert!(matches!(error, ManifestError::NonCanonical), "{error:?}");
    }
}

#[test]
fn unknown_fields_fail_strict_parsing() {
    let document = vector_document();
    let key = vector_key(&document);
    let sealed_json = sealed_vector(&document);
    let top_level = sealed_json.replacen("{\"hmac_sha256\":", "{\"extra\":1,\"hmac_sha256\":", 1);
    let nested = sealed_json.replacen("{\"components\":", "{\"extra\":1,\"components\":", 1);
    for tampered in [top_level, nested] {
        assert_ne!(tampered, sealed_json);
        let error = verify(tampered.as_bytes(), key, EXPECTED_DESTINATIONS).unwrap_err();
        assert!(matches!(error, ManifestError::Json(_)), "{error:?}");
    }
}

#[test]
fn uppercase_hex_fails() {
    let document = vector_document();
    let key = vector_key(&document);
    let sealed_json = sealed_vector(&document);
    let hmac = text(&document, "hmac_sha256");
    let uppercase = hmac.to_ascii_uppercase();
    assert_ne!(uppercase, hmac);
    let tampered = sealed_json.replacen(&hmac, &uppercase, 1);
    let error = verify(tampered.as_bytes(), key, EXPECTED_DESTINATIONS).unwrap_err();
    assert!(matches!(error, ManifestError::InvalidHmacHex), "{error:?}");
}

#[test]
fn wrong_key_fails_hmac_verification() {
    let document = vector_document();
    let sealed_json = sealed_vector(&document);
    let key = vector_key(&document);
    let mut wrong_key = key.to_vec();
    wrong_key[0] ^= 1;
    assert_ne!(wrong_key.as_slice(), key);
    let error = verify(sealed_json.as_bytes(), &wrong_key, EXPECTED_DESTINATIONS).unwrap_err();
    assert!(matches!(error, ManifestError::HmacMismatch), "{error:?}");
}

#[test]
fn short_key_is_rejected_by_seal_and_verify() {
    let document = vector_document();
    let key = vector_key(&document);
    let manifest = vector_manifest(&document);
    let sealed_json = sealed_vector(&document);
    let short = &key[..31];
    assert!(matches!(
        seal(&manifest, short),
        Err(ManifestError::KeyTooShort(31))
    ));
    assert!(matches!(
        verify(sealed_json.as_bytes(), short, EXPECTED_DESTINATIONS),
        Err(ManifestError::KeyTooShort(31))
    ));
}

#[test]
fn accepts_an_agreeing_manifest() {
    let document = vector_document();
    let manifest = vector_manifest(&document);
    assert!(check_agreement(&manifest, EXPECTED_DESTINATIONS).is_ok());
    assert!(check_agreement(&manifest, &["retrieval", "analytics"]).is_ok());
}

#[test]
fn reports_empty_components() {
    let document = vector_document();
    let mut manifest = vector_manifest(&document);
    manifest.components.clear();
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![Disagreement::EmptyComponents]
    );
}

#[test]
fn reports_blocked_but_allows_pending_deliveries_per_destination() {
    let document = vector_document();
    let mut manifest = vector_manifest(&document);
    // Pending deliveries cannot drain while recovery pauses dispatch.
    manifest.destinations[0].task_pending = 2;
    manifest.task_summary.pending_deliveries = 2;
    check_agreement(&manifest, EXPECTED_DESTINATIONS).unwrap();
    manifest.destinations[0].task_blocked = 1;
    manifest.task_summary.blocked_deliveries = 1;
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![Disagreement::BlockedDeliveries {
            destination: "analytics".into(),
            count: 1,
        },]
    );
}

#[test]
fn reports_destination_delivered_count_mismatch() {
    let document = vector_document();
    let mut manifest = vector_manifest(&document);
    manifest.destinations[1].destination_delivered = 4;
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![Disagreement::DeliveredCountMismatch {
            destination: "retrieval".into(),
            destination_delivered: 4,
            task_delivered: 3,
        }]
    );

    let mut manifest = vector_manifest(&document);
    manifest.destinations[0].task_delivered = -1;
    manifest.task_summary.delivered_deliveries = 2;
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![Disagreement::DeliveredCountMismatch {
            destination: "analytics".into(),
            destination_delivered: 12,
            task_delivered: -1,
        }]
    );
}

#[test]
fn reports_each_summary_sum_mismatch() {
    let document = vector_document();
    let mut manifest = vector_manifest(&document);
    manifest.task_summary.pending_deliveries = 1;
    manifest.task_summary.blocked_deliveries = 2;
    manifest.task_summary.delivered_deliveries = 16;
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![
            Disagreement::PendingSummaryMismatch { sum: 0, summary: 1 },
            Disagreement::BlockedSummaryMismatch { sum: 0, summary: 2 },
            Disagreement::DeliveredSummaryMismatch {
                sum: 15,
                summary: 16,
            },
        ]
    );
}

#[test]
fn reports_generation_mismatches() {
    let document = vector_document();
    let mut manifest = vector_manifest(&document);
    manifest.task_summary.recovery_generation = 3;
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![Disagreement::RecoveryGenerationMismatch {
            manifest: 2,
            summary: 3,
        }]
    );

    let mut manifest = vector_manifest(&document);
    manifest.task_summary.external_generation = 3;
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![Disagreement::ExternalGenerationMismatch {
            manifest: 2,
            external: 3,
        }]
    );

    let mut manifest = vector_manifest(&document);
    manifest.recovery_generation = 4;
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![
            Disagreement::RecoveryGenerationMismatch {
                manifest: 4,
                summary: 2,
            },
            Disagreement::ExternalGenerationMismatch {
                manifest: 4,
                external: 2,
            },
        ]
    );
}

#[test]
fn reports_database_epoch_below_observed_epoch() {
    let document = vector_document();
    let mut manifest = vector_manifest(&document);
    manifest.task_summary.database_epoch = 10;
    assert_eq!(
        disagreements(&manifest, EXPECTED_DESTINATIONS),
        vec![Disagreement::DatabaseEpochBelowObserved {
            database_epoch: 10,
            observed_epoch: 11,
        }]
    );

    let mut manifest = vector_manifest(&document);
    manifest.task_summary.database_epoch = manifest.task_summary.observed_epoch;
    assert!(check_agreement(&manifest, EXPECTED_DESTINATIONS).is_ok());
}

#[test]
fn reports_missing_and_unexpected_destinations() {
    let document = vector_document();
    let manifest = vector_manifest(&document);

    let expected = ["analytics", "retrieval", "warehouse"];
    assert_eq!(
        disagreements(&manifest, &expected),
        vec![Disagreement::MissingDestination("warehouse".into())]
    );

    assert_eq!(
        disagreements(&manifest, &["analytics"]),
        vec![Disagreement::UnexpectedDestination("retrieval".into())]
    );

    assert_eq!(
        disagreements(&manifest, &[]),
        vec![
            Disagreement::UnexpectedDestination("analytics".into()),
            Disagreement::UnexpectedDestination("retrieval".into()),
        ]
    );
}

#[test]
fn reports_several_disagreements_at_once() {
    let document = vector_document();
    let mut manifest = vector_manifest(&document);
    manifest.components.clear();
    manifest.destinations[0].task_pending = 2;
    manifest.destinations[0].task_blocked = 1;
    manifest.destinations[0].destination_delivered = 10;
    manifest.task_summary.pending_deliveries = 9;
    manifest.task_summary.blocked_deliveries = 9;
    manifest.task_summary.delivered_deliveries = 99;
    manifest.recovery_generation = 5;
    manifest.task_summary.database_epoch = 1;
    manifest.task_summary.observed_epoch = 2;

    assert_eq!(
        disagreements(&manifest, &["analytics", "warehouse"]),
        vec![
            Disagreement::EmptyComponents,
            Disagreement::MissingDestination("warehouse".into()),
            Disagreement::UnexpectedDestination("retrieval".into()),
            Disagreement::BlockedDeliveries {
                destination: "analytics".into(),
                count: 1,
            },
            Disagreement::DeliveredCountMismatch {
                destination: "analytics".into(),
                destination_delivered: 10,
                task_delivered: 12,
            },
            Disagreement::PendingSummaryMismatch { sum: 2, summary: 9 },
            Disagreement::BlockedSummaryMismatch { sum: 1, summary: 9 },
            Disagreement::DeliveredSummaryMismatch {
                sum: 15,
                summary: 99,
            },
            Disagreement::RecoveryGenerationMismatch {
                manifest: 5,
                summary: 2,
            },
            Disagreement::ExternalGenerationMismatch {
                manifest: 5,
                external: 2,
            },
            Disagreement::DatabaseEpochBelowObserved {
                database_epoch: 1,
                observed_epoch: 2,
            },
        ]
    );
}

#[test]
fn verify_blocks_a_sealed_disagreeing_manifest() {
    let document = vector_document();
    let key = vector_key(&document);
    let mut manifest = vector_manifest(&document);
    manifest.destinations[0].task_blocked = 1;
    manifest.task_summary.blocked_deliveries = 1;
    let sealed = seal(&manifest, key).unwrap();
    let json = serde_json::to_vec(&sealed).unwrap();
    let error = verify(&json, key, EXPECTED_DESTINATIONS).unwrap_err();
    assert!(
        matches!(
            error,
            ManifestError::Disagreement(ref items)
                if items == &[Disagreement::BlockedDeliveries {
                    destination: "analytics".into(),
                    count: 1,
                }]
        ),
        "{error:?}"
    );

    let missing = verify(
        sealed_vector(&document).as_bytes(),
        key,
        &["analytics", "retrieval", "warehouse"],
    )
    .unwrap_err();
    assert!(
        matches!(
            missing,
            ManifestError::Disagreement(ref items)
                if items == &[Disagreement::MissingDestination("warehouse".into())]
        ),
        "{missing:?}"
    );
}

#[test]
fn an_idle_expected_destination_passes_with_zero_counts() {
    let document = vector_document();
    let key = vector_key(&document);
    let mut manifest = vector_manifest(&document);
    // A destination with no deliveries in AkiDB-S is listed with zero counts
    // and its own empty state.
    manifest.destinations.push(DestinationEntry {
        destination: "warehouse".into(),
        destination_delivered: 0,
        task_blocked: 0,
        task_delivered: 0,
        task_pending: 0,
    });
    let expected = ["analytics", "retrieval", "warehouse"];
    check_agreement(&manifest, &expected).unwrap();
    let sealed = seal(&manifest, key).unwrap();
    let json = serde_json::to_vec(&sealed).unwrap();
    assert_eq!(verify(&json, key, &expected).unwrap(), manifest);
}
