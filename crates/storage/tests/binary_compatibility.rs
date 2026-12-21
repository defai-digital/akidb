//! Golden bytes from bincode 1.3.3 before the codec change. Generating
//! expected bytes with the current writer would miss a reader/writer drift.

use akidb_common::binary;
use akidb_storage::{DocumentHead, IdMappingEntry, StoredVectorEntry, WalEntry};
use serde::Serialize;

fn check_record<T: Serialize + for<'de> binary::DeserializeUntrusted<'de>>(value: T, legacy: &str) {
    let bytes = hex::decode(legacy).unwrap();
    assert_eq!(binary::encode(&value).unwrap(), bytes);
    let decoded: T = binary::decode(&bytes).unwrap();
    assert_eq!(binary::encode(&decoded).unwrap(), bytes);
    for len in 0..bytes.len() {
        assert!(
            binary::decode::<T>(&bytes[..len]).is_err(),
            "accepted {len} bytes"
        );
    }
}

#[test]
fn id_mapping_stops_before_the_versioned_metadata_trailer() {
    let legacy = "f9ffffffffffffff09000000000000000a0000000000000001010a00000000000000";
    check_record(
        IdMappingEntry {
            internal_id: -7,
            created_at: 9,
            updated_at: 10,
            deleted: true,
            deleted_at: Some(10),
        },
        legacy,
    );
    let mut extended = hex::decode(legacy).unwrap();
    let trailer = [1, 2, 0, 0, 0, 0, 0, 0, 0, b'{', b'}'];
    extended.extend_from_slice(&trailer);
    let (record, remaining) = binary::decode_prefix::<IdMappingEntry>(&extended).unwrap();
    assert_eq!(record.internal_id, -7);
    assert_eq!(remaining, trailer);
    assert_eq!(
        binary::decode::<IdMappingEntry>(&extended)
            .unwrap()
            .deleted_at,
        Some(10)
    );
}

#[test]
fn stored_vectors_and_snapshot_rows_keep_float_bits_and_fixed_lengths() {
    check_record(
        StoredVectorEntry {
            external_id: "id".into(),
            internal_id: -7,
            vector: vec![-0.0, 1.5],
            metadata: vec![0, 1, 255],
            created_at: 9,
            updated_at: 10,
            deleted: true,
        },
        concat!(
            "02000000000000006964f9ffffffffffffff020000000000",
            "0000000000800000c03f03000000000000000001ff090000",
            "00000000000a0000000000000001",
        ),
    );
    check_record(
        vec![(-7_i64, vec![-0.0_f32, 1.5])],
        "0100000000000000f9ffffffffffffff0200000000000000000000800000c03f",
    );
    check_record(
        vec![(String::from("id"), -7_i64)],
        "010000000000000002000000000000006964f9ffffffffffffff",
    );
}

#[test]
fn document_heads_keep_the_original_field_order() {
    check_record(
        DocumentHead {
            workspace_id: "w".into(),
            revision: "r".into(),
            document_version: "v".into(),
            settings_fingerprint: "s".into(),
            request_hash: "h".into(),
            source_uri: "u".into(),
            chunk_ids: vec!["id".into()],
        },
        concat!(
            "010000000000000077010000000000000072010000000000",
            "000076010000000000000073010000000000000068010000",
            "000000000075010000000000000002000000000000006964",
        ),
    );
}

#[test]
fn wal_variants_keep_discriminants_and_optional_metadata() {
    check_record(
        WalEntry::Insert {
            lsn: 9,
            external_id: "id".into(),
            internal_id: -7,
            vector: vec![-0.0, 1.5],
            metadata: Some(vec![0, 1, 255]),
            timestamp: 10,
        },
        concat!(
            "00000000090000000000000002000000000000006964f9ff",
            "ffffffffffff0200000000000000000000800000c03f0103",
            "000000000000000001ff0a00000000000000",
        ),
    );
    check_record(
        WalEntry::Delete {
            lsn: 9,
            external_id: "id".into(),
            internal_id: -7,
            timestamp: 10,
        },
        "01000000090000000000000002000000000000006964f9ffffffffffffff0a00000000000000",
    );
    check_record(
        WalEntry::Checkpoint {
            lsn: 9,
            timestamp: 10,
        },
        "0200000009000000000000000a00000000000000",
    );
}
