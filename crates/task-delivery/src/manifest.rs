//! Recovery manifest v1 for one AkiDB workspace.
//!
//! The wire format, canonical bytes, HMAC and agreement rules match
//! `docs/development/recovery-manifest.md` and ADR-0006.
//!
//! ## Host recovery rule
//!
//! The host must call `akidb_s::tasks::finish_recovery` only with the
//! recovery generation of a manifest that [`verify`] accepted. A missing
//! component or destination entry, a count disagreement or a bad HMAC is then
//! what blocks recovery step 6. This crate cannot depend on the separate
//! `akidb-s` workspace, so enforcing that order is the host's job.
//!
//! Canonical bytes are the compact `serde_json` encoding of
//! [`RecoveryManifest`]. Every struct field is declared in alphabetical order,
//! so keys serialize sorted, and the manifest must list `components` sorted by
//! `name` and `destinations` sorted by `destination` without duplicates.

use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

/// Schema tag for the v1 recovery manifest.
pub const MANIFEST_SCHEMA_V1: &str = "akidb.recovery-manifest.v1";

/// Domain tag and NUL separator covered by the manifest HMAC.
const HMAC_DOMAIN: &[u8] = b"akidb.recovery-manifest.v1\0";

/// Minimum HMAC key length in bytes.
const MIN_KEY_LEN: usize = 32;

/// A recovery manifest for one workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecoveryManifest {
    pub components: Vec<ComponentEntry>,
    pub destinations: Vec<DestinationEntry>,
    pub policy_version: String,
    pub recovery_generation: i64,
    pub schema: String,
    pub task_summary: TaskSummary,
    pub workspace_id: String,
}

/// One component's manifest entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ComponentEntry {
    pub name: String,
    pub position: String,
    pub schema_version: String,
    pub snapshot: String,
    pub version: String,
}

/// One destination's manifest entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DestinationEntry {
    pub destination: String,
    /// What the destination itself reports: the AkiDB-A feed head position,
    /// or for AkiDB-R the operations confirmed by lookup.
    pub destination_delivered: u64,
    /// AkiDB-S blocked delivery count for this destination.
    pub task_blocked: i64,
    /// AkiDB-S delivered delivery count for this destination.
    pub task_delivered: i64,
    /// AkiDB-S pending delivery count for this destination.
    pub task_pending: i64,
}

/// AkiDB-S counts and generations for the workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TaskSummary {
    pub blocked_deliveries: i64,
    pub database_epoch: i64,
    pub delivered_deliveries: i64,
    pub events: i64,
    pub external_generation: i64,
    pub max_revision: i64,
    pub observed_epoch: i64,
    pub operations: i64,
    pub pending_deliveries: i64,
    pub recovery_generation: i64,
    pub tasks: i64,
}

/// A manifest together with its HMAC-SHA256 tag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SealedManifest {
    pub hmac_sha256: String,
    pub manifest: RecoveryManifest,
}

impl AsRef<RecoveryManifest> for RecoveryManifest {
    fn as_ref(&self) -> &RecoveryManifest {
        self
    }
}

impl RecoveryManifest {
    /// Validate the manifest and return its canonical compact JSON bytes.
    ///
    /// Rejects a wrong schema, empty identifiers, a non-canonical decimal
    /// `position`, an empty `snapshot`, and unsorted or duplicate components
    /// or destinations.
    pub fn canonical_bytes(&self) -> Result<Vec<u8>, ManifestError> {
        self.validate_canonical()?;
        Ok(serde_json::to_vec(self)?)
    }

    fn validate_canonical(&self) -> Result<(), ManifestError> {
        if self.schema != MANIFEST_SCHEMA_V1 {
            return Err(ManifestError::WrongSchema(self.schema.clone()));
        }
        require_nonempty(&self.workspace_id, "workspace_id")?;
        require_nonempty(&self.policy_version, "policy_version")?;

        validate_component_order(&self.components)?;
        for component in &self.components {
            require_nonempty(&component.name, "name")?;
            require_nonempty(&component.version, "version")?;
            require_nonempty(&component.schema_version, "schema_version")?;
            require_nonempty(&component.snapshot, "snapshot")?;
            if !is_canonical_decimal(&component.position) {
                return Err(ManifestError::InvalidPosition(component.position.clone()));
            }
        }

        validate_destination_order(&self.destinations)?;
        for destination in &self.destinations {
            require_nonempty(&destination.destination, "destination")?;
        }
        Ok(())
    }
}

/// Reason one or more manifest checks failed.
#[derive(Debug, thiserror::Error)]
pub enum ManifestError {
    #[error("invalid manifest JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("manifest schema must be {MANIFEST_SCHEMA_V1:?}, got {0:?}")]
    WrongSchema(String),
    #[error("{0} must not be empty")]
    EmptyField(&'static str),
    #[error("components must be sorted by name")]
    UnsortedComponents,
    #[error("duplicate component name: {0}")]
    DuplicateComponent(String),
    #[error("destinations must be sorted by destination")]
    UnsortedDestinations,
    #[error("duplicate destination: {0}")]
    DuplicateDestination(String),
    #[error("position must be canonical base-10 text without a sign or leading zeros: {0:?}")]
    InvalidPosition(String),
    #[error("HMAC key must be at least {MIN_KEY_LEN} bytes, got {0}")]
    KeyTooShort(usize),
    #[error("HMAC key is not valid for HMAC-SHA256")]
    InvalidKey,
    #[error("manifest is not canonical JSON")]
    NonCanonical,
    #[error("hmac_sha256 must be 64 lowercase hexadecimal characters")]
    InvalidHmacHex,
    #[error("HMAC verification failed")]
    HmacMismatch,
    #[error("manifest disagreement: {0:?}")]
    Disagreement(Vec<Disagreement>),
}

/// One disagreement found by [`check_agreement`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Disagreement {
    #[error("manifest has no components")]
    EmptyComponents,
    #[error("expected destination {0:?} is missing from the manifest")]
    MissingDestination(String),
    #[error("manifest destination {0:?} is not expected")]
    UnexpectedDestination(String),
    #[error("destination {destination:?} still has {count} blocked deliveries")]
    BlockedDeliveries { destination: String, count: i64 },
    #[error(
        "destination {destination:?} reports {destination_delivered} delivered but tasks report {task_delivered}"
    )]
    DeliveredCountMismatch {
        destination: String,
        destination_delivered: u64,
        task_delivered: i64,
    },
    #[error("task summary pending deliveries {summary} differ from destination sum {sum}")]
    PendingSummaryMismatch { sum: i128, summary: i64 },
    #[error("task summary blocked deliveries {summary} differ from destination sum {sum}")]
    BlockedSummaryMismatch { sum: i128, summary: i64 },
    #[error("task summary delivered deliveries {summary} differ from destination sum {sum}")]
    DeliveredSummaryMismatch { sum: i128, summary: i64 },
    #[error(
        "recovery generation {manifest} differs from task summary recovery generation {summary}"
    )]
    RecoveryGenerationMismatch { manifest: i64, summary: i64 },
    #[error("recovery generation {manifest} differs from external generation {external}")]
    ExternalGenerationMismatch { manifest: i64, external: i64 },
    #[error("database epoch {database_epoch} is below observed epoch {observed_epoch}")]
    DatabaseEpochBelowObserved {
        database_epoch: i64,
        observed_epoch: i64,
    },
}

/// Seal a manifest with HMAC-SHA256 over its canonical bytes.
///
/// The key must be at least 32 bytes. `hmac_sha256` is the lowercase hex tag
/// of `b"akidb.recovery-manifest.v1\0"` followed by the canonical bytes.
pub fn seal(
    manifest: impl AsRef<RecoveryManifest>,
    key: &[u8],
) -> Result<SealedManifest, ManifestError> {
    if key.len() < MIN_KEY_LEN {
        return Err(ManifestError::KeyTooShort(key.len()));
    }
    let manifest = manifest.as_ref();
    let canonical = manifest.canonical_bytes()?;
    let mut mac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| ManifestError::InvalidKey)?;
    mac.update(HMAC_DOMAIN);
    mac.update(&canonical);
    let hmac_sha256 = hex_encode(&mac.finalize().into_bytes());
    Ok(SealedManifest {
        hmac_sha256,
        manifest: manifest.clone(),
    })
}

/// Verify a sealed manifest and its agreement with `expected_destinations`.
///
/// Parsing is strict: unknown fields fail. The HMAC is checked in constant
/// time over the canonical manifest bytes, and only lowercase hexadecimal is
/// accepted. The input must be exactly the compact serialization of
/// [`SealedManifest`], so reordered keys or extra whitespace fail. Finally
/// [`check_agreement`] must accept the manifest.
pub fn verify(
    json: &[u8],
    key: &[u8],
    expected_destinations: &[&str],
) -> Result<RecoveryManifest, ManifestError> {
    let sealed: SealedManifest = serde_json::from_slice(json)?;
    let canonical = sealed.manifest.canonical_bytes()?;
    if key.len() < MIN_KEY_LEN {
        return Err(ManifestError::KeyTooShort(key.len()));
    }
    let expected = decode_lower_hex_32(&sealed.hmac_sha256)?;
    let mut mac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| ManifestError::InvalidKey)?;
    mac.update(HMAC_DOMAIN);
    mac.update(&canonical);
    mac.verify_slice(&expected)
        .map_err(|_| ManifestError::HmacMismatch)?;

    let canonical_input = serde_json::to_vec(&sealed)?;
    if json != canonical_input.as_slice() {
        return Err(ManifestError::NonCanonical);
    }

    check_agreement(&sealed.manifest, expected_destinations)?;
    Ok(sealed.manifest)
}

/// Check that a manifest agrees with the host's expected destinations and with
/// its own AkiDB-S summary.
///
/// Reports every problem it finds, not just the first one.
pub fn check_agreement(
    manifest: &RecoveryManifest,
    expected_destinations: &[&str],
) -> Result<(), ManifestError> {
    let mut disagreements = Vec::new();

    if manifest.components.is_empty() {
        disagreements.push(Disagreement::EmptyComponents);
    }

    for expected in expected_destinations {
        if !manifest
            .destinations
            .iter()
            .any(|entry| entry.destination == *expected)
        {
            disagreements.push(Disagreement::MissingDestination((*expected).to_owned()));
        }
    }
    for entry in &manifest.destinations {
        if !expected_destinations.contains(&entry.destination.as_str()) {
            disagreements.push(Disagreement::UnexpectedDestination(
                entry.destination.clone(),
            ));
        }
    }

    for entry in &manifest.destinations {
        // Pending deliveries are allowed: dispatch is paused during recovery,
        // so they cannot drain until finish_recovery. Reconciliation has
        // already marked any that the destination holds as delivered, which
        // the delivered-count rule below checks.
        if entry.task_blocked != 0 {
            disagreements.push(Disagreement::BlockedDeliveries {
                destination: entry.destination.clone(),
                count: entry.task_blocked,
            });
        }
        if i128::from(entry.destination_delivered) != i128::from(entry.task_delivered) {
            disagreements.push(Disagreement::DeliveredCountMismatch {
                destination: entry.destination.clone(),
                destination_delivered: entry.destination_delivered,
                task_delivered: entry.task_delivered,
            });
        }
    }

    let pending_sum: i128 = manifest
        .destinations
        .iter()
        .map(|entry| i128::from(entry.task_pending))
        .sum();
    let blocked_sum: i128 = manifest
        .destinations
        .iter()
        .map(|entry| i128::from(entry.task_blocked))
        .sum();
    let delivered_sum: i128 = manifest
        .destinations
        .iter()
        .map(|entry| i128::from(entry.task_delivered))
        .sum();
    if pending_sum != i128::from(manifest.task_summary.pending_deliveries) {
        disagreements.push(Disagreement::PendingSummaryMismatch {
            sum: pending_sum,
            summary: manifest.task_summary.pending_deliveries,
        });
    }
    if blocked_sum != i128::from(manifest.task_summary.blocked_deliveries) {
        disagreements.push(Disagreement::BlockedSummaryMismatch {
            sum: blocked_sum,
            summary: manifest.task_summary.blocked_deliveries,
        });
    }
    if delivered_sum != i128::from(manifest.task_summary.delivered_deliveries) {
        disagreements.push(Disagreement::DeliveredSummaryMismatch {
            sum: delivered_sum,
            summary: manifest.task_summary.delivered_deliveries,
        });
    }

    if manifest.recovery_generation != manifest.task_summary.recovery_generation {
        disagreements.push(Disagreement::RecoveryGenerationMismatch {
            manifest: manifest.recovery_generation,
            summary: manifest.task_summary.recovery_generation,
        });
    }
    if manifest.recovery_generation != manifest.task_summary.external_generation {
        disagreements.push(Disagreement::ExternalGenerationMismatch {
            manifest: manifest.recovery_generation,
            external: manifest.task_summary.external_generation,
        });
    }
    if manifest.task_summary.database_epoch < manifest.task_summary.observed_epoch {
        disagreements.push(Disagreement::DatabaseEpochBelowObserved {
            database_epoch: manifest.task_summary.database_epoch,
            observed_epoch: manifest.task_summary.observed_epoch,
        });
    }

    if disagreements.is_empty() {
        Ok(())
    } else {
        Err(ManifestError::Disagreement(disagreements))
    }
}

fn require_nonempty(value: &str, field: &'static str) -> Result<(), ManifestError> {
    if value.is_empty() {
        Err(ManifestError::EmptyField(field))
    } else {
        Ok(())
    }
}

fn validate_component_order(components: &[ComponentEntry]) -> Result<(), ManifestError> {
    for pair in components.windows(2) {
        match pair[0].name.cmp(&pair[1].name) {
            std::cmp::Ordering::Less => {}
            std::cmp::Ordering::Equal => {
                return Err(ManifestError::DuplicateComponent(pair[0].name.clone()))
            }
            std::cmp::Ordering::Greater => return Err(ManifestError::UnsortedComponents),
        }
    }
    Ok(())
}

fn validate_destination_order(destinations: &[DestinationEntry]) -> Result<(), ManifestError> {
    for pair in destinations.windows(2) {
        match pair[0].destination.cmp(&pair[1].destination) {
            std::cmp::Ordering::Less => {}
            std::cmp::Ordering::Equal => {
                return Err(ManifestError::DuplicateDestination(
                    pair[0].destination.clone(),
                ))
            }
            std::cmp::Ordering::Greater => return Err(ManifestError::UnsortedDestinations),
        }
    }
    Ok(())
}

fn is_canonical_decimal(value: &str) -> bool {
    if value == "0" {
        return true;
    }
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b'1'..=b'9')) && bytes.all(|b| b.is_ascii_digit())
}

fn decode_lower_hex_32(value: &str) -> Result<[u8; 32], ManifestError> {
    let bytes = value.as_bytes();
    if bytes.len() != 64
        || !bytes
            .iter()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(ManifestError::InvalidHmacHex);
    }
    let mut out = [0u8; 32];
    for (index, pair) in bytes.as_chunks::<2>().0.iter().enumerate() {
        out[index] = (hex_nibble(pair[0]) << 4) | hex_nibble(pair[1]);
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> u8 {
    match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        _ => unreachable!("validated lowercase hexadecimal byte"),
    }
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

    fn valid_manifest() -> RecoveryManifest {
        RecoveryManifest {
            components: vec![
                ComponentEntry {
                    name: "akidb-a".into(),
                    position: "17".into(),
                    schema_version: "1".into(),
                    snapshot: "a".repeat(64),
                    version: "2.6.3".into(),
                },
                ComponentEntry {
                    name: "akidb-s".into(),
                    position: "9007199254740993".into(),
                    schema_version: "1".into(),
                    snapshot: "b".repeat(64),
                    version: "2.6.3".into(),
                },
            ],
            destinations: vec![DestinationEntry {
                destination: "analytics".into(),
                destination_delivered: 4,
                task_blocked: 0,
                task_delivered: 4,
                task_pending: 0,
            }],
            policy_version: "2026-12-19".into(),
            recovery_generation: 2,
            schema: MANIFEST_SCHEMA_V1.into(),
            task_summary: TaskSummary {
                blocked_deliveries: 0,
                database_epoch: 12,
                delivered_deliveries: 4,
                events: 9,
                external_generation: 2,
                max_revision: 7,
                observed_epoch: 11,
                operations: 4,
                pending_deliveries: 0,
                recovery_generation: 2,
                tasks: 2,
            },
            workspace_id: "cedar".into(),
        }
    }

    #[test]
    fn canonical_bytes_use_sorted_keys_and_compact_json() {
        let bytes = valid_manifest().canonical_bytes().unwrap();
        let text = String::from_utf8(bytes).unwrap();
        assert!(text.starts_with(
            r#"{"components":[{"name":"akidb-a","position":"17","schema_version":"1","snapshot":"#
        ));
        assert!(text.contains(
            r#""policy_version":"2026-12-19","recovery_generation":2,"schema":"akidb.recovery-manifest.v1""#
        ));
        assert!(text.ends_with(r#""workspace_id":"cedar"}"#));
        assert!(!text.contains('\n'));
    }

    #[test]
    fn accepts_canonical_positions() {
        for position in ["0", "1", "10", "9007199254740993"] {
            let mut manifest = valid_manifest();
            manifest.components[0].position = position.into();
            assert!(manifest.canonical_bytes().is_ok(), "position {position}");
        }
    }

    #[test]
    fn rejects_non_canonical_positions() {
        for position in ["", "00", "01", "-1", "+1", " 1", "1 ", "1.0", "1e3", "abc"] {
            let mut manifest = valid_manifest();
            manifest.components[0].position = position.into();
            assert!(
                matches!(
                    manifest.canonical_bytes(),
                    Err(ManifestError::InvalidPosition(ref value)) if value == position
                ),
                "position {position:?}"
            );
        }
    }

    #[test]
    fn rejects_empty_identifiers_and_snapshot() {
        let mut manifest = valid_manifest();
        manifest.workspace_id.clear();
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::EmptyField("workspace_id"))
        ));

        let mut manifest = valid_manifest();
        manifest.policy_version.clear();
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::EmptyField("policy_version"))
        ));

        let mut manifest = valid_manifest();
        manifest.components[0].snapshot.clear();
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::EmptyField("snapshot"))
        ));

        let mut manifest = valid_manifest();
        manifest.destinations[0].destination.clear();
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::EmptyField("destination"))
        ));
    }

    #[test]
    fn rejects_unsorted_or_duplicate_components_and_destinations() {
        let mut manifest = valid_manifest();
        manifest.components.reverse();
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::UnsortedComponents)
        ));

        let mut manifest = valid_manifest();
        manifest.components[1].name = manifest.components[0].name.clone();
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::DuplicateComponent(_))
        ));

        let mut manifest = valid_manifest();
        manifest.destinations.push(DestinationEntry {
            destination: "analytics".into(),
            destination_delivered: 0,
            task_blocked: 0,
            task_delivered: 0,
            task_pending: 0,
        });
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::DuplicateDestination(_))
        ));

        let mut manifest = valid_manifest();
        manifest.destinations.insert(
            0,
            DestinationEntry {
                destination: "retrieval".into(),
                destination_delivered: 0,
                task_blocked: 0,
                task_delivered: 0,
                task_pending: 0,
            },
        );
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::UnsortedDestinations)
        ));
    }

    #[test]
    fn rejects_wrong_schema() {
        let mut manifest = valid_manifest();
        manifest.schema = "akidb.recovery-manifest.v2".into();
        assert!(matches!(
            manifest.canonical_bytes(),
            Err(ManifestError::WrongSchema(_))
        ));
    }

    #[test]
    fn seal_accepts_owned_and_borrowed_manifests() {
        let manifest = valid_manifest();
        let key = [7u8; 32];
        let borrowed = seal(&manifest, &key).unwrap();
        let owned = seal(manifest.clone(), &key).unwrap();
        assert_eq!(borrowed, owned);
    }
}
