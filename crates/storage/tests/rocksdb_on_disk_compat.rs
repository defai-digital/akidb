//! Verify that data written by the RocksDB 8.10 build opens under the current
//! RocksDB binding. The checked-in fixture was produced by the AkiDB storage
//! layer before the upgrade to rocksdb 0.25 and must never be opened in place.

use akidb_storage::{RocksDbBackend, StorageBackend};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tempfile::tempdir;

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/rocksdb-8.10")
}

fn copy_dir(source: &Path, destination: &Path) {
    std::fs::create_dir_all(destination).unwrap();
    for entry in std::fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let target = destination.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn expected_entries() -> BTreeMap<Vec<u8>, Vec<u8>> {
    let mut expected = BTreeMap::new();
    for i in 0..10u32 {
        expected.insert(
            format!("compat:text:{i:03}").into_bytes(),
            format!("value-{i:03}").into_bytes(),
        );
    }
    expected.insert(b"compat:binary:\x00\xff".to_vec(), (0u8..=255).collect());
    expected.insert(b"compat:empty-value".to_vec(), Vec::new());
    expected.insert(
        b"compat:large-value".to_vec(),
        (0..2048).map(|i| (i % 251) as u8).collect(),
    );
    expected.insert(b"compat:batch:one".to_vec(), b"batch-one".to_vec());
    expected.insert(b"compat:batch:two".to_vec(), b"batch-two".to_vec());
    expected.insert(b"compat:updated".to_vec(), b"new-value".to_vec());
    expected
}

#[test]
fn reads_database_written_by_rocksdb_8_10() {
    let workspace = tempdir().unwrap();
    let data_dir = workspace.path().join("rocksdb-8.10");
    copy_dir(&fixture_dir(), &data_dir);

    let expected = expected_entries();
    let backend = RocksDbBackend::open(&data_dir).unwrap();

    for (key, value) in &expected {
        assert_eq!(
            backend.get(key).unwrap().as_ref(),
            Some(value),
            "value mismatch for key {:?}",
            String::from_utf8_lossy(key)
        );
    }

    for deleted in [
        b"compat:deleted-direct".as_slice(),
        b"compat:deleted-in-batch".as_slice(),
        b"compat:missing".as_slice(),
    ] {
        assert_eq!(backend.get(deleted).unwrap(), None);
        assert!(!backend.exists(deleted).unwrap());
    }

    let scanned: BTreeMap<Vec<u8>, Vec<u8>> = backend
        .scan_prefix(b"compat:")
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(scanned, expected);
    assert_eq!(backend.count_prefix(b"compat:text:").unwrap(), 10);
}

/// Files written after the upgrade must stay readable by RocksDB 8.10, which
/// rejects table format version 7. RocksDB records the table options of every
/// open in an OPTIONS file, so check the version it was given.
#[test]
fn new_tables_keep_the_format_rocksdb_8_10_reads() {
    let workspace = tempdir().unwrap();
    let data_dir = workspace.path().join("db");
    let backend = RocksDbBackend::open(&data_dir).unwrap();
    backend.put(b"format:key", b"value").unwrap();
    backend.flush().unwrap();
    drop(backend);

    let options = std::fs::read_dir(&data_dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("OPTIONS-"))
        })
        .max()
        .expect("RocksDB writes an OPTIONS file");
    let text = std::fs::read_to_string(options).unwrap();
    let expected = format!("format_version={}", akidb_storage::SST_FORMAT_VERSION);
    assert!(
        text.lines().any(|line| line.trim() == expected),
        "OPTIONS file does not record {expected}"
    );
    assert_eq!(akidb_storage::SST_FORMAT_VERSION, 5);
}
