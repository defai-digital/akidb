//! Storage backend trait and implementations

use crate::{AkiDbError, Result};
use rocksdb::{
    checkpoint::Checkpoint, BlockBasedOptions, ColumnFamilyDescriptor, Direction, IteratorMode,
    Options, PrefixRange, ReadOptions, WriteBatch, WriteOptions, DB, DEFAULT_COLUMN_FAMILY_NAME,
};
use std::cmp::Ordering;
use std::path::Path;
use std::sync::Arc;
use tracing::info;

/// Storage backend trait
pub trait StorageBackend: Send + Sync {
    /// Get a value by key
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>>;

    /// Read one result per input key, in input order. Missing records have an
    /// empty value slot, and read errors are kept with the affected keys.
    fn get_batch(&self, keys: &[Vec<u8>]) -> Vec<Result<Option<Vec<u8>>>> {
        keys.iter().map(|key| self.get(key)).collect()
    }

    /// Decode each returned slot in request order, including missing keys and
    /// errors. A value is borrowed only for the duration of its callback.
    fn map_batch<T>(
        &self,
        keys: &[Vec<u8>],
        mut read: impl FnMut(Result<Option<&[u8]>>) -> T,
    ) -> Vec<T>
    where
        Self: Sized,
    {
        self.get_batch(keys)
            .into_iter()
            .map(|slot| match slot {
                Ok(value) => read(Ok(value.as_deref())),
                Err(error) => read(Err(error)),
            })
            .collect()
    }

    /// Preferred window for callers that can group point reads.
    fn preferred_get_batch_size(&self) -> usize {
        1
    }

    /// Read a value without requiring an owned copy of its bytes.
    fn with_value<T>(&self, key: &[u8], read: impl FnOnce(Option<&[u8]>) -> Result<T>) -> Result<T>
    where
        Self: Sized,
    {
        let value = self.get(key)?;
        read(value.as_deref())
    }

    /// Put a key-value pair
    fn put(&self, key: &[u8], value: &[u8]) -> Result<()>;

    /// Delete a key
    fn delete(&self, key: &[u8]) -> Result<()>;

    /// Check if a key exists
    fn exists(&self, key: &[u8]) -> Result<bool>;

    /// Batch write operations
    fn write_batch(&self, operations: Vec<BatchOperation>) -> Result<()>;

    /// Atomically write a batch and synchronously persist its WAL record.
    ///
    /// Implementations that provide a native synced batch must override this
    /// method. The default is safe for test/simple backends but cannot make
    /// `write_batch` plus `flush` one storage-engine acknowledgement boundary.
    fn write_batch_sync(&self, operations: Vec<BatchOperation>) -> Result<()> {
        self.write_batch(operations)?;
        self.flush()
    }

    /// Get all keys with a prefix
    ///
    /// FIX BUG-061: Added optional limit parameter to prevent unbounded memory usage
    /// Use `scan_prefix_limited` for large datasets
    fn scan_prefix(&self, prefix: &[u8]) -> Result<Vec<(Vec<u8>, Vec<u8>)>>;

    /// Get keys with a prefix, with optional limit
    ///
    /// FIX BUG-061: Prevents unbounded memory usage on large prefix scans
    /// - limit: Maximum number of results to return (None = unlimited)
    fn scan_prefix_limited(
        &self,
        prefix: &[u8],
        limit: Option<usize>,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        // Default implementation delegates to scan_prefix and truncates
        // Implementations should override for efficiency
        let results = self.scan_prefix(prefix)?;
        match limit {
            Some(n) => Ok(results.into_iter().take(n).collect()),
            None => Ok(results),
        }
    }

    /// Get keys under `prefix` ordered strictly after `start_exclusive`.
    ///
    /// The default preserves correctness for simple/test backends. Persistent
    /// engines should override this with an ordered seek so incremental
    /// consumers do not repeatedly scan an entire historical prefix.
    fn scan_prefix_from_limited(
        &self,
        prefix: &[u8],
        start_exclusive: &[u8],
        limit: usize,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        Ok(self
            .scan_prefix_limited(prefix, None)?
            .into_iter()
            .filter(|(key, _)| key.as_slice() > start_exclusive)
            .take(limit)
            .collect())
    }

    /// Count keys with a prefix without requiring callers to retain values.
    ///
    /// Backends should override this to stream over their native iterator.
    fn count_prefix(&self, prefix: &[u8]) -> Result<u64> {
        u64::try_from(self.scan_prefix_limited(prefix, None)?.len())
            .map_err(|_| AkiDbError::StorageError("prefix key count cannot fit in u64".to_string()))
    }

    /// Visit every entry under a prefix in key order. Borrowed key/value bytes
    /// remain valid during the callback, which can stop the scan by returning an error.
    fn visit_prefix(
        &self,
        prefix: &[u8],
        mut visit: impl FnMut(&[u8], &[u8]) -> Result<()>,
    ) -> Result<()>
    where
        Self: Sized,
    {
        for (key, value) in self.scan_prefix_limited(prefix, None)? {
            visit(&key, &value)?;
        }
        Ok(())
    }

    /// Decode rows under `prefix` and visit each retained row with the value
    /// at `lookup_prefix` followed by its lookup key. `decode` can skip rows
    /// before lookup. RocksDB reads both prefixes from the same snapshot.
    fn visit_prefix_with_matches<T>(
        &self,
        prefix: &[u8],
        lookup_prefix: &[u8],
        mut decode: impl FnMut(&[u8]) -> Result<Option<T>>,
        lookup_suffix: impl Fn(&T) -> &[u8],
        mut visit: impl FnMut(T, Option<&[u8]>) -> Result<()>,
    ) -> Result<()>
    where
        Self: Sized,
    {
        let mut key = lookup_prefix.to_vec();
        self.visit_prefix(prefix, |_, value| {
            if let Some(row) = decode(value)? {
                key.truncate(lookup_prefix.len());
                key.extend_from_slice(lookup_suffix(&row));
                self.with_value(&key, |matched| visit(row, matched))?;
            }
            Ok(())
        })
    }

    /// Flush to disk
    fn flush(&self) -> Result<()>;
}

/// Batch operation type
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchOperation {
    Put { key: Vec<u8>, value: Vec<u8> },
    Delete { key: Vec<u8> },
}

/// Table format version for new SST files. RocksDB 8.10, used by AkiDB
/// releases before the rocksdb 0.25 upgrade, writes version 5 and cannot read
/// version 7, the RocksDB 11 default. Keeping version 5 lets an operator roll
/// back to an earlier release after the upgrade has written data. Raise it
/// only together with a recorded decision that ends that rollback path.
///
/// The other files are not pinned. On 2026-12-19 a database created by
/// RocksDB 11.8.1 with this setting, flushed and with one write left only in
/// the WAL, opened under RocksDB 8.10, returned every key, accepted a write and
/// reopened under 11.8.1. That check used the rocksdb crates directly and is
/// not part of the test suite, because it needs both RocksDB builds.
pub const SST_FORMAT_VERSION: i32 = 5;

/// RocksDB storage backend
pub struct RocksDbBackend {
    db: Arc<DB>,
}

impl RocksDbBackend {
    /// Open a RocksDB database at the given path
    pub fn open<P: AsRef<Path>>(path: P) -> Result<Self> {
        let path = path.as_ref();
        info!("Opening RocksDB at {:?}", path);

        let mut opts = Options::default();
        opts.create_if_missing(true);
        opts.set_max_open_files(1000);
        opts.set_keep_log_file_num(10);
        opts.set_max_total_wal_size(64 * 1024 * 1024); // 64MB

        // Performance optimizations
        opts.set_write_buffer_size(64 * 1024 * 1024); // 64MB
        opts.set_max_write_buffer_number(3);
        opts.set_target_file_size_base(64 * 1024 * 1024);

        let mut table = BlockBasedOptions::default();
        table.set_format_version(SST_FORMAT_VERSION);
        opts.set_block_based_table_factory(&table);

        // Explicitly open the existing default column family to obtain the
        // handle required by RocksDB's batched MultiGet API.
        let default_cf = ColumnFamilyDescriptor::new(DEFAULT_COLUMN_FAMILY_NAME, opts.clone());
        let db = DB::open_cf_descriptors(&opts, path, [default_cf])
            .map_err(|e| AkiDbError::StorageError(format!("Failed to open RocksDB: {}", e)))?;

        Ok(Self { db: Arc::new(db) })
    }

    /// Get the underlying RocksDB handle (for advanced operations)
    pub fn inner(&self) -> &DB {
        &self.db
    }

    /// Create a consistent RocksDB checkpoint suitable for a shadow
    /// generation revision. RocksDB may hard-link immutable SST files, while
    /// subsequent writes create independent manifests/WALs in the target.
    pub fn create_checkpoint<P: AsRef<Path>>(&self, path: P) -> Result<()> {
        self.flush()?;
        let checkpoint = Checkpoint::new(self.inner()).map_err(|error| {
            AkiDbError::StorageError(format!(
                "Failed to create RocksDB checkpoint handle: {error}"
            ))
        })?;
        checkpoint.create_checkpoint(path).map_err(|error| {
            AkiDbError::StorageError(format!("Failed to create RocksDB checkpoint: {error}"))
        })
    }
}

impl StorageBackend for RocksDbBackend {
    fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.db
            .get(key)
            .map_err(|e| AkiDbError::StorageError(format!("RocksDB get error: {}", e)))
    }

    fn get_batch(&self, keys: &[Vec<u8>]) -> Vec<Result<Option<Vec<u8>>>> {
        self.map_batch(keys, |slot| slot.map(|value| value.map(<[u8]>::to_vec)))
    }

    fn map_batch<T>(
        &self,
        keys: &[Vec<u8>],
        mut read: impl FnMut(Result<Option<&[u8]>>) -> T,
    ) -> Vec<T> {
        if keys.is_empty() {
            return Vec::new();
        }
        let slots = match self.db.cf_handle(DEFAULT_COLUMN_FAMILY_NAME) {
            Some(cf) => self.db.batched_multi_get_cf(cf, keys, false),
            None => keys.iter().map(|key| self.db.get_pinned(key)).collect(),
        };
        slots
            .into_iter()
            .map(|slot| {
                read(slot.as_ref().map(Option::as_deref).map_err(|error| {
                    AkiDbError::StorageError(format!("RocksDB get error: {error}"))
                }))
            })
            .collect()
    }

    fn preferred_get_batch_size(&self) -> usize {
        32
    }

    fn with_value<T>(
        &self,
        key: &[u8],
        read: impl FnOnce(Option<&[u8]>) -> Result<T>,
    ) -> Result<T> {
        let value = self
            .db
            .get_pinned(key)
            .map_err(|e| AkiDbError::StorageError(format!("RocksDB get error: {}", e)))?;
        read(value.as_deref())
    }

    fn put(&self, key: &[u8], value: &[u8]) -> Result<()> {
        self.db
            .put(key, value)
            .map_err(|e| AkiDbError::StorageError(format!("RocksDB put error: {}", e)))
    }

    fn delete(&self, key: &[u8]) -> Result<()> {
        self.db
            .delete(key)
            .map_err(|e| AkiDbError::StorageError(format!("RocksDB delete error: {}", e)))
    }

    fn exists(&self, key: &[u8]) -> Result<bool> {
        self.get(key).map(|v| v.is_some())
    }

    fn write_batch(&self, operations: Vec<BatchOperation>) -> Result<()> {
        let mut batch = WriteBatch::default();

        for op in operations {
            match op {
                BatchOperation::Put { key, value } => {
                    batch.put(&key, &value);
                }
                BatchOperation::Delete { key } => {
                    batch.delete(&key);
                }
            }
        }

        self.db
            .write(batch)
            .map_err(|e| AkiDbError::StorageError(format!("RocksDB batch write error: {}", e)))
    }

    fn write_batch_sync(&self, operations: Vec<BatchOperation>) -> Result<()> {
        let mut batch = WriteBatch::default();
        for operation in operations {
            match operation {
                BatchOperation::Put { key, value } => batch.put(key, value),
                BatchOperation::Delete { key } => batch.delete(key),
            }
        }

        let mut options = WriteOptions::default();
        options.set_sync(true);
        options.disable_wal(false);
        self.db.write_opt(batch, &options).map_err(|error| {
            AkiDbError::StorageError(format!("RocksDB synced batch write error: {error}"))
        })
    }

    fn scan_prefix(&self, prefix: &[u8]) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        // FIX BUG-061: Default limit to 100,000 entries to prevent unbounded memory
        // For truly unlimited scans, use scan_prefix_limited(prefix, None)
        self.scan_prefix_limited(prefix, Some(100_000))
    }

    fn scan_prefix_limited(
        &self,
        prefix: &[u8],
        limit: Option<usize>,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        // FIX BUG-061: Efficient implementation that stops early when limit is reached
        let mut results = Vec::new();
        let iter = self.db.prefix_iterator(prefix);

        for item in iter {
            // Check limit first to avoid unnecessary processing
            if let Some(max) = limit {
                if results.len() >= max {
                    break;
                }
            }

            match item {
                Ok((key, value)) => {
                    if key.starts_with(prefix) {
                        results.push((key.to_vec(), value.to_vec()));
                    } else {
                        break;
                    }
                }
                Err(e) => {
                    return Err(AkiDbError::StorageError(format!(
                        "RocksDB scan error: {}",
                        e
                    )));
                }
            }
        }

        Ok(results)
    }

    fn scan_prefix_from_limited(
        &self,
        prefix: &[u8],
        start_exclusive: &[u8],
        limit: usize,
    ) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut results = Vec::with_capacity(limit.min(1024));
        let iter = self
            .db
            .iterator(IteratorMode::From(start_exclusive, Direction::Forward));
        for item in iter {
            let (key, value) = item.map_err(|error| {
                AkiDbError::StorageError(format!("RocksDB range scan error: {error}"))
            })?;
            if !key.starts_with(prefix) {
                break;
            }
            if key.as_ref() == start_exclusive {
                continue;
            }
            results.push((key.to_vec(), value.to_vec()));
            if results.len() == limit {
                break;
            }
        }
        Ok(results)
    }

    fn count_prefix(&self, prefix: &[u8]) -> Result<u64> {
        let mut count = 0_u64;
        self.visit_prefix(prefix, |_, _| {
            count = count.checked_add(1).ok_or_else(|| {
                AkiDbError::StorageError("prefix key count overflowed u64".to_string())
            })?;
            Ok(())
        })?;
        Ok(count)
    }

    fn visit_prefix(
        &self,
        prefix: &[u8],
        mut visit: impl FnMut(&[u8], &[u8]) -> Result<()>,
    ) -> Result<()> {
        let mut options = ReadOptions::default();
        options.set_iterate_range(PrefixRange(prefix));
        let mut iter = self.db.raw_iterator_opt(options);
        iter.seek(prefix);
        while let Some((key, value)) = iter.item() {
            visit(key, value)?;
            iter.next();
        }
        iter.status()
            .map_err(|error| AkiDbError::StorageError(format!("RocksDB scan error: {error}")))?;
        Ok(())
    }

    fn visit_prefix_with_matches<T>(
        &self,
        prefix: &[u8],
        lookup_prefix: &[u8],
        mut decode: impl FnMut(&[u8]) -> Result<Option<T>>,
        lookup_suffix: impl Fn(&T) -> &[u8],
        mut visit: impl FnMut(T, Option<&[u8]>) -> Result<()>,
    ) -> Result<()> {
        let snapshot = self.db.snapshot();
        let mut rows = snapshot.raw_iterator();
        let mut matches = snapshot.raw_iterator();
        let mut lookup_started = false;
        let mut lookup_key = lookup_prefix.to_vec();
        rows.seek(prefix);

        while let Some((key, bytes)) = rows.item() {
            let Some(suffix) = key.strip_prefix(prefix) else {
                break;
            };
            let Some(row) = decode(bytes)? else {
                rows.next();
                continue;
            };
            let required = lookup_suffix(&row);
            if required == suffix {
                if !lookup_started {
                    lookup_key.truncate(lookup_prefix.len());
                    lookup_key.extend_from_slice(required);
                    matches.seek(&lookup_key);
                    lookup_started = true;
                }
                let matched = loop {
                    let candidate = matches
                        .key()
                        .and_then(|key| key.strip_prefix(lookup_prefix));
                    match candidate.map(|candidate| candidate.cmp(suffix)) {
                        Some(Ordering::Less) => matches.next(),
                        Some(Ordering::Equal) => break matches.value(),
                        _ => break None,
                    }
                };
                visit(row, matched)?;
            } else {
                // A row can name a lookup key different from its storage key.
                // Read it from the same snapshot without advancing the cursor.
                lookup_key.truncate(lookup_prefix.len());
                lookup_key.extend_from_slice(required);
                let matched = snapshot.get_pinned(&lookup_key).map_err(|error| {
                    AkiDbError::StorageError(format!("RocksDB get error: {error}"))
                })?;
                visit(row, matched.as_deref())?;
            }
            rows.next();
        }

        rows.status()
            .and_then(|()| matches.status())
            .map_err(|error| AkiDbError::StorageError(format!("RocksDB scan error: {error}")))
    }

    fn flush(&self) -> Result<()> {
        self.db
            .flush()
            .map_err(|e| AkiDbError::StorageError(format!("RocksDB flush error: {}", e)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_rocksdb_basic() {
        let dir = tempdir().unwrap();
        let backend = RocksDbBackend::open(dir.path()).unwrap();

        // Put and get
        backend.put(b"key1", b"value1").unwrap();
        let value = backend.get(b"key1").unwrap();
        assert_eq!(value, Some(b"value1".to_vec()));

        // Exists
        assert!(backend.exists(b"key1").unwrap());
        assert!(!backend.exists(b"key2").unwrap());

        // Delete
        backend.delete(b"key1").unwrap();
        assert!(!backend.exists(b"key1").unwrap());
    }

    #[test]
    fn prefix_matches_share_one_snapshot_including_fallback_lookups() {
        let dir = tempdir().unwrap();
        let backend = RocksDbBackend::open(dir.path()).unwrap();
        for (key, value) in [
            (b"row:a".as_slice(), b"a".as_slice()),
            (b"row:b", b"other"),
            (b"row:c", b"c"),
            (b"id:a", b"a-value"),
            (b"id:c", b"c-value"),
            (b"id:other", b"other-value"),
        ] {
            backend.put(key, value).unwrap();
        }

        let mut observed = Vec::new();
        backend
            .visit_prefix_with_matches(
                b"row:",
                b"id:",
                |value| Ok(Some(value.to_vec())),
                Vec::as_slice,
                |suffix, matched| {
                    if suffix == b"a" {
                        backend.put(b"id:c", b"new-c")?;
                        backend.put(b"id:other", b"new-other")?;
                        backend.put(b"row:d", b"d")?;
                    }
                    observed.push((suffix, matched.unwrap().to_vec()));
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(
            observed,
            vec![
                (b"a".to_vec(), b"a-value".to_vec()),
                (b"other".to_vec(), b"other-value".to_vec()),
                (b"c".to_vec(), b"c-value".to_vec()),
            ]
        );
    }

    #[test]
    fn test_batch_get_preserves_request_order_and_missing_slots() {
        let dir = tempdir().unwrap();
        // Reopen the format written by earlier releases.
        let mut options = Options::default();
        options.create_if_missing(true);
        {
            let legacy = DB::open(&options, dir.path()).unwrap();
            legacy.put(b"first", b"a").unwrap();
            legacy.put(b"second", b"b").unwrap();
        }
        let backend = RocksDbBackend::open(dir.path()).unwrap();
        assert!(backend
            .inner()
            .cf_handle(DEFAULT_COLUMN_FAMILY_NAME)
            .is_some());
        let keys = [
            b"second".to_vec(),
            b"missing".to_vec(),
            b"first".to_vec(),
            b"second".to_vec(),
        ];

        let found: Vec<_> = backend
            .get_batch(&keys)
            .into_iter()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            found,
            [
                Some(b"b".to_vec()),
                None,
                Some(b"a".to_vec()),
                Some(b"b".to_vec())
            ]
        );
        assert!(backend.get_batch(&[]).is_empty());

        // All results are pinned before the first callback, including duplicates.
        let mut calls = 0;
        let mapped = backend.map_batch(&keys, |slot| {
            if calls == 0 {
                backend.put(b"second", b"changed").unwrap();
            }
            calls += 1;
            slot.unwrap().map(|value| value[0])
        });
        assert_eq!(calls, keys.len());
        assert_eq!(mapped, [Some(b'b'), None, Some(b'a'), Some(b'b')]);
        assert!(backend.map_batch(&[], |_| unreachable!()).is_empty());
    }

    #[test]
    fn default_batch_mapper_keeps_backend_errors_and_slot_count() {
        struct BatchOnly;
        impl StorageBackend for BatchOnly {
            fn get_batch(&self, _keys: &[Vec<u8>]) -> Vec<Result<Option<Vec<u8>>>> {
                vec![
                    Ok(None),
                    Err(AkiDbError::StorageError("injected".into())),
                    Ok(Some(vec![])),
                    Ok(Some(vec![42])),
                ]
            }
            fn get(&self, _: &[u8]) -> Result<Option<Vec<u8>>> {
                unreachable!()
            }
            fn put(&self, _: &[u8], _: &[u8]) -> Result<()> {
                unreachable!()
            }
            fn delete(&self, _: &[u8]) -> Result<()> {
                unreachable!()
            }
            fn exists(&self, _: &[u8]) -> Result<bool> {
                unreachable!()
            }
            fn write_batch(&self, _: Vec<BatchOperation>) -> Result<()> {
                unreachable!()
            }
            fn scan_prefix(&self, _: &[u8]) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
                unreachable!()
            }
            fn flush(&self) -> Result<()> {
                unreachable!()
            }
        }

        // The caller must be able to detect a malformed response length.
        let mapped = BatchOnly.map_batch(&[vec![1]], |slot| {
            slot.map(|value| value.map(<[u8]>::to_vec))
        });
        assert_eq!(mapped.len(), 4);
        assert!(matches!(mapped[0], Ok(None)));
        assert!(matches!(&mapped[1], Err(AkiDbError::StorageError(e)) if e == "injected"));
        assert!(matches!(&mapped[2], Ok(Some(bytes)) if bytes.is_empty()));
        assert!(matches!(&mapped[3], Ok(Some(bytes)) if bytes == &[42]));
    }

    #[test]
    fn test_rocksdb_batch() {
        let dir = tempdir().unwrap();
        let backend = RocksDbBackend::open(dir.path()).unwrap();

        let ops = vec![
            BatchOperation::Put {
                key: b"batch1".to_vec(),
                value: b"value1".to_vec(),
            },
            BatchOperation::Put {
                key: b"batch2".to_vec(),
                value: b"value2".to_vec(),
            },
        ];

        backend.write_batch(ops).unwrap();

        assert!(backend.exists(b"batch1").unwrap());
        assert!(backend.exists(b"batch2").unwrap());
    }

    #[test]
    fn test_rocksdb_synced_batch() {
        let dir = tempdir().unwrap();
        let backend = RocksDbBackend::open(dir.path()).unwrap();

        backend
            .write_batch_sync(vec![
                BatchOperation::Put {
                    key: b"sync1".to_vec(),
                    value: b"value1".to_vec(),
                },
                BatchOperation::Put {
                    key: b"sync2".to_vec(),
                    value: b"value2".to_vec(),
                },
            ])
            .unwrap();

        assert_eq!(backend.get(b"sync1").unwrap(), Some(b"value1".to_vec()));
        assert_eq!(backend.get(b"sync2").unwrap(), Some(b"value2".to_vec()));
    }

    #[test]
    fn test_rocksdb_scan_prefix() {
        let dir = tempdir().unwrap();
        let backend = RocksDbBackend::open(dir.path()).unwrap();

        backend.put(b"prefix:a", b"1").unwrap();
        backend.put(b"prefix:b", b"2").unwrap();
        backend.put(b"prefix:c", b"3").unwrap();
        backend.put(b"other:x", b"4").unwrap();
        backend.put(b"suffix:x", b"5").unwrap();

        let results = backend.scan_prefix(b"prefix:").unwrap();
        assert_eq!(results.len(), 3);
        let mut visited = Vec::new();
        backend
            .visit_prefix(b"prefix:", |key, value| {
                visited.push((key.to_vec(), value.to_vec()));
                Ok(())
            })
            .unwrap();
        assert_eq!(visited, results);
        assert_eq!(backend.count_prefix(b"prefix:").unwrap(), 3);
        assert_eq!(backend.count_prefix(b"missing:").unwrap(), 0);
    }

    #[test]
    fn bounded_prefix_visits_handle_empty_and_binary_prefixes() {
        let dir = tempdir().unwrap();
        let backend = RocksDbBackend::open(dir.path()).unwrap();
        let keys: &[&[u8]] = &[
            b"",
            b"a",
            b"a\xff",
            b"a\xff\0",
            b"b",
            b"\xff",
            b"\xff\0",
            b"\xff\xff",
            b"\xff\xff\0",
        ];
        for key in keys {
            backend.put(key, key).unwrap();
        }
        backend.flush().unwrap();
        for prefix in [
            b"".as_slice(),
            b"a\xff",
            b"\xff",
            b"\xff\xff",
            b"\xff\xff\xff",
        ] {
            let mut seen = Vec::new();
            backend
                .visit_prefix(prefix, |key, value| {
                    assert_eq!(key, value);
                    seen.push(key.to_owned());
                    Ok(())
                })
                .unwrap();
            let expected: Vec<_> = keys
                .iter()
                .copied()
                .filter(|key| key.starts_with(prefix))
                .collect();
            assert_eq!(seen, expected);
        }
    }

    #[test]
    fn test_rocksdb_scan_prefix_from_is_exclusive_and_bounded() {
        let dir = tempdir().unwrap();
        let backend = RocksDbBackend::open(dir.path()).unwrap();
        for suffix in [b"a", b"b", b"c", b"d"] {
            let mut key = b"ordered:".to_vec();
            key.extend_from_slice(suffix);
            backend.put(&key, suffix).unwrap();
        }
        backend.put(b"other:z", b"z").unwrap();

        let results = backend
            .scan_prefix_from_limited(b"ordered:", b"ordered:b", 2)
            .unwrap();
        assert_eq!(
            results.into_iter().map(|(key, _)| key).collect::<Vec<_>>(),
            vec![b"ordered:c".to_vec(), b"ordered:d".to_vec()]
        );

        let from_missing = backend
            .scan_prefix_from_limited(b"ordered:", b"ordered:bb", 1)
            .unwrap();
        assert_eq!(from_missing[0].0, b"ordered:c");
        assert!(backend
            .scan_prefix_from_limited(b"ordered:", b"ordered:a", 0)
            .unwrap()
            .is_empty());
    }
}
