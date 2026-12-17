//! ID mapping between external and internal IDs

use crate::{backend::BatchOperation, backend::StorageBackend, AkiDbError, Result};
use akidb_common::{InternalId, VectorId};
use akidb_invariants::debug_invariant;
use parking_lot::Mutex;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::sync::Arc;
use tracing::debug;

mod document;
pub use document::{DocumentHead, DocumentVector, DocumentWriteError};

/// FIX BUG-HUNT-001: Number of lock stripes for concurrent access
/// Using 256 stripes provides good parallelism while bounded memory usage
const LOCK_STRIPE_COUNT: usize = 256;

/// Entry in the ID mapping table
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IdMappingEntry {
    /// Internal FAISS index ID
    pub internal_id: i64,
    /// Creation timestamp
    pub created_at: u64,
    /// Last update timestamp
    pub updated_at: u64,
    /// Whether this ID has been deleted
    pub deleted: bool,
    /// Deletion timestamp (if deleted)
    pub deleted_at: Option<u64>,
}

/// Durable vector payload stored alongside the ID mapping.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredVectorEntry {
    /// External vector ID
    pub external_id: String,
    /// Internal index ID
    pub internal_id: i64,
    /// Vector embedding
    pub vector: Vec<f32>,
    /// Original request metadata
    pub metadata: Vec<u8>,
    /// Creation timestamp
    pub created_at: u64,
    /// Last update timestamp
    pub updated_at: u64,
    /// Whether this vector has been deleted
    pub deleted: bool,
}

impl StoredVectorEntry {
    fn new(
        external_id: &VectorId,
        internal_id: InternalId,
        vector: &[f32],
        metadata: &[u8],
    ) -> Self {
        let now = current_timestamp_ms();

        Self {
            external_id: external_id.as_str().to_string(),
            internal_id: internal_id.0,
            vector: vector.to_vec(),
            metadata: metadata.to_vec(),
            created_at: now,
            updated_at: now,
            deleted: false,
        }
    }

    fn mark_deleted(&mut self) {
        self.deleted = true;
        self.updated_at = current_timestamp_ms();
    }
}

impl IdMappingEntry {
    /// FIX BUG-038: Use unwrap_or_default to handle pre-epoch clock gracefully
    pub fn new(internal_id: i64) -> Self {
        let now = current_timestamp_ms();

        Self {
            internal_id,
            created_at: now,
            updated_at: now,
            deleted: false,
            deleted_at: None,
        }
    }

    /// FIX BUG-038: Use unwrap_or_default to handle pre-epoch clock gracefully
    pub fn mark_deleted(&mut self) {
        let now = current_timestamp_ms();

        self.deleted = true;
        self.deleted_at = Some(now);
        self.updated_at = now;
    }
}

const ID_MAPPING_PREFIX: &[u8] = b"id:";
const VECTOR_PREFIX: &[u8] = b"vec:";
const TEXT_PREFIX: &[u8] = b"txt:";
const GRAPH_DELETE_PREFIX: &[u8] = b"graph-delete:";
const GRAPH_REFRESH_PREFIX: &[u8] = b"graph-refresh:";
const MAPPING_METADATA_VERSION: u8 = 1;

fn current_timestamp_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// ID mapping manager
pub struct IdMapping<S: StorageBackend> {
    storage: Arc<S>,
    collection_component: Vec<u8>,
    collection_hash: u64,
    /// FIX BUG-HUNT-001: Striped locks to prevent TOCTOU race in create/update/delete
    /// Each stripe is a Mutex<()> - we only use it for synchronization, not data
    lock_stripes: Arc<[Mutex<()>; LOCK_STRIPE_COUNT]>,
}

impl<S: StorageBackend> IdMapping<S> {
    /// Create a new ID mapping manager
    pub fn new(storage: Arc<S>, collection: impl Into<String>) -> Self {
        const FNV_OFFSET_BASIS: u64 = 0xcbf29ce484222325;
        let collection = collection.into();
        // FIX BUG-HUNT-001: Initialize lock stripes
        // Using array initialization with const fn would be cleaner but Mutex::new isn't const
        let stripes: [Mutex<()>; LOCK_STRIPE_COUNT] = std::array::from_fn(|_| Mutex::new(()));
        Self {
            storage,
            collection_component: format!("{}:{collection}", collection.len()).into_bytes(),
            collection_hash: Self::stripe_hash(FNV_OFFSET_BASIS, collection.as_bytes()),
            lock_stripes: Arc::new(stripes),
        }
    }

    fn stripe_hash(mut hash: u64, bytes: &[u8]) -> u64 {
        const FNV_PRIME: u64 = 0x100000001b3;
        for byte in bytes {
            hash ^= *byte as u64;
            hash = hash.wrapping_mul(FNV_PRIME);
        }
        hash
    }

    /// Continue the collection's FNV-1a hash with the external ID.
    fn stripe_index(&self, external_id: &VectorId) -> usize {
        let hash = Self::stripe_hash(self.collection_hash, external_id.as_str().as_bytes());
        (hash as usize) % LOCK_STRIPE_COUNT
    }

    /// Build the storage key for an external ID
    ///
    /// FIX BUG-HUNT-004: Use length-prefixed encoding to prevent key collisions.
    /// Previously used colon separator which allowed collisions:
    ///   collection="foo", id="bar:baz" -> "id:foo:bar:baz"
    ///   collection="foo:bar", id="baz" -> "id:foo:bar:baz"  (COLLISION!)
    /// Now uses length prefix:
    ///   collection="foo", id="bar:baz" -> "id:3:foobar:baz"
    ///   collection="foo:bar", id="baz" -> "id:7:foo:barbaz" (no collision)
    fn make_key_with_prefix(&self, prefix: &[u8], external_id: &VectorId) -> Vec<u8> {
        [
            prefix,
            &self.collection_component,
            external_id.as_str().as_bytes(),
        ]
        .concat()
    }

    fn make_collection_prefix(&self, prefix: &[u8]) -> Vec<u8> {
        [prefix, &self.collection_component].concat()
    }

    fn make_key(&self, external_id: &VectorId) -> Vec<u8> {
        self.make_key_with_prefix(ID_MAPPING_PREFIX, external_id)
    }

    fn make_vector_key(&self, external_id: &VectorId) -> Vec<u8> {
        self.make_key_with_prefix(VECTOR_PREFIX, external_id)
    }

    fn make_text_key(&self, external_id: &VectorId) -> Vec<u8> {
        self.make_key_with_prefix(TEXT_PREFIX, external_id)
    }

    /// Persist the source text for a vector, used to rebuild the lexical (BM25)
    /// index and document store on startup. Stored under a separate key
    /// namespace so it does not affect the vector-payload schema.
    pub fn store_text(&self, external_id: &VectorId, text: &str) -> Result<()> {
        self.storage
            .put(&self.make_text_key(external_id), text.as_bytes())
    }

    /// Get the original persisted source text for one vector.
    pub fn get_source_text(&self, external_id: &VectorId) -> Result<Option<Vec<u8>>> {
        self.storage.get(&self.make_text_key(external_id))
    }

    /// Delete the persisted source text for a vector.
    pub fn delete_text(&self, external_id: &VectorId) -> Result<()> {
        self.storage.delete(&self.make_text_key(external_id))
    }

    /// Load all persisted (id, text) pairs for this collection, for rebuilding
    /// the in-memory lexical index and document store after a restart.
    pub fn load_all_texts(&self) -> Result<Vec<(VectorId, String)>> {
        let mut texts = Vec::new();
        self.visit_texts(|id, text| {
            texts.push((id, text.to_owned()));
            Ok(())
        })?;
        Ok(texts)
    }

    /// Visit source texts in key order while their UTF-8 bytes are borrowed
    /// from the storage iterator.
    pub fn visit_texts(&self, mut visit: impl FnMut(VectorId, &str) -> Result<()>) -> Result<()> {
        let prefix = self.make_collection_prefix(TEXT_PREFIX);
        self.storage.visit_prefix(&prefix, |key, value| {
            let Some(id) = key.get(prefix.len()..).filter(|id| !id.is_empty()) else {
                return Ok(());
            };
            let id = std::str::from_utf8(id).map_err(|error| {
                AkiDbError::SerializationError(format!(
                    "Invalid UTF-8 in persisted text vector id: {error}"
                ))
            })?;
            let text = std::str::from_utf8(value).map_err(|error| {
                AkiDbError::SerializationError(format!(
                    "Invalid UTF-8 in persisted text payload for {id}: {error}"
                ))
            })?;
            visit(VectorId::new(id), text)
        })
    }

    /// Count durable vector payload entries without loading their values.
    pub fn stored_vector_count(&self) -> Result<u64> {
        self.storage
            .count_prefix(&self.make_collection_prefix(VECTOR_PREFIX))
    }

    /// Count durable source-text entries without loading their values.
    pub fn stored_text_count(&self) -> Result<u64> {
        self.storage
            .count_prefix(&self.make_collection_prefix(TEXT_PREFIX))
    }

    fn serialize_mapping(entry: &IdMappingEntry) -> Result<Vec<u8>> {
        bincode::serialize(entry).map_err(|e| AkiDbError::SerializationError(e.to_string()))
    }

    fn serialize_mapping_with_metadata(entry: &IdMappingEntry, metadata: &[u8]) -> Result<Vec<u8>> {
        // The original mapping stays at the start of the value. Older
        // bincode readers ignore trailing bytes and can still reopen the DB.
        let mut value = Self::serialize_mapping(entry)?;
        value.push(MAPPING_METADATA_VERSION);
        value.extend_from_slice(&(metadata.len() as u64).to_le_bytes());
        value.extend_from_slice(metadata);
        Ok(value)
    }

    fn serialize_vector(entry: &StoredVectorEntry) -> Result<Vec<u8>> {
        bincode::serialize(entry).map_err(|e| AkiDbError::SerializationError(e.to_string()))
    }

    fn deserialize_record<T: DeserializeOwned>(data: &[u8]) -> Result<T> {
        bincode::deserialize(data).map_err(|e| AkiDbError::SerializationError(e.to_string()))
    }

    fn read_record<T: DeserializeOwned>(&self, key: &[u8]) -> Result<Option<T>> {
        self.storage
            .with_value(key, |data| data.map(Self::deserialize_record).transpose())
    }

    /// Get the mapping entry for an external ID
    pub fn get(&self, external_id: &VectorId) -> Result<Option<IdMappingEntry>> {
        self.read_record(&self.make_key(external_id))
    }

    /// Create a new mapping (fails if ID already exists and is not deleted)
    ///
    /// FIX BUG-HUNT-001: Uses striped locking to prevent TOCTOU race.
    /// The stripe lock ensures that concurrent creates for the same external_id
    /// are serialized, preventing orphan internal_ids.
    pub fn create(
        &self,
        external_id: &VectorId,
        internal_id: InternalId,
    ) -> Result<IdMappingEntry> {
        // FIX BUG-HUNT-001: Acquire stripe lock to prevent TOCTOU race
        let stripe_idx = self.stripe_index(external_id);
        let _lock = self.lock_stripes[stripe_idx].lock();

        let key = self.make_key(external_id);

        // Check if exists (now safe under lock)
        if let Some(existing) = self.read_record::<IdMappingEntry>(&key)? {
            if existing.deleted {
                // ID was deleted, cannot reuse
                return Err(AkiDbError::IdReuseForbidden(external_id.to_string()));
            } else {
                // ID exists and is active
                return Err(AkiDbError::VectorAlreadyExists(external_id.to_string()));
            }
        }

        let entry = IdMappingEntry::new(internal_id.0);
        let data = Self::serialize_mapping(&entry)?;

        self.storage.put(&key, &data)?;

        debug!("Created ID mapping: {} -> {}", external_id, internal_id.0);

        // INVARIANT: ID mapping bijectivity - verify round-trip
        // After create, get_internal_id should return the same internal_id
        debug_invariant!(
            self.get_internal_id(external_id)
                .ok()
                .flatten()
                .map(|id| id.0 == internal_id.0)
                .unwrap_or(false),
            "ID mapping bijectivity violated: created {} -> {} but lookup failed",
            external_id,
            internal_id.0
        );

        Ok(entry)
    }

    /// Update an existing mapping (for upsert)
    ///
    /// FIX BUG-HUNT-001: Uses striped locking to prevent TOCTOU race.
    /// The stripe lock ensures that concurrent updates for the same external_id
    /// are serialized.
    pub fn update(
        &self,
        external_id: &VectorId,
        new_internal_id: InternalId,
    ) -> Result<IdMappingEntry> {
        // FIX BUG-HUNT-001: Acquire stripe lock to prevent TOCTOU race
        let stripe_idx = self.stripe_index(external_id);
        let _lock = self.lock_stripes[stripe_idx].lock();

        let key = self.make_key(external_id);

        let mut entry = match self.read_record::<IdMappingEntry>(&key)? {
            Some(e) => {
                if e.deleted {
                    return Err(AkiDbError::IdReuseForbidden(external_id.to_string()));
                }
                e
            }
            None => {
                // Create new if doesn't exist (already under lock, call internal method)
                return self.create_internal(external_id, new_internal_id, &key);
            }
        };

        entry.internal_id = new_internal_id.0;
        // FIX BUG-038: Use unwrap_or_default to handle pre-epoch clock gracefully
        entry.updated_at = current_timestamp_ms();

        let data = Self::serialize_mapping(&entry)?;

        self.storage.put(&key, &data)?;

        debug!(
            "Updated ID mapping: {} -> {}",
            external_id, new_internal_id.0
        );

        Ok(entry)
    }

    /// Internal create method (assumes lock is already held)
    fn create_internal(
        &self,
        external_id: &VectorId,
        internal_id: InternalId,
        key: &[u8],
    ) -> Result<IdMappingEntry> {
        let entry = IdMappingEntry::new(internal_id.0);
        let data = Self::serialize_mapping(&entry)?;

        self.storage.put(key, &data)?;

        debug!("Created ID mapping: {} -> {}", external_id, internal_id.0);

        Ok(entry)
    }

    /// Mark an ID as deleted
    ///
    /// FIX BUG-HUNT-001: Uses striped locking to prevent TOCTOU race.
    /// The stripe lock ensures that concurrent deletes/updates for the same
    /// external_id are serialized.
    pub fn mark_deleted(&self, external_id: &VectorId) -> Result<Option<InternalId>> {
        self.mark_deleted_with_graph_cleanup(external_id, None)
    }

    /// Record pending graph cleanup in the synced tombstone batch.
    pub fn mark_deleted_with_graph_cleanup(
        &self,
        external_id: &VectorId,
        graph_node_id: Option<&str>,
    ) -> Result<Option<InternalId>> {
        // FIX BUG-HUNT-001: Acquire stripe lock to prevent TOCTOU race
        let stripe_idx = self.stripe_index(external_id);
        let _lock = self.lock_stripes[stripe_idx].lock();

        let key = self.make_key(external_id);

        let mut entry = match self.read_record::<IdMappingEntry>(&key)? {
            Some(e) => e,
            None => return Ok(None), // Not found, nothing to delete
        };

        if entry.deleted {
            // Already deleted
            return Ok(None);
        }

        let internal_id = entry.internal_id;
        entry.mark_deleted();

        let data = Self::serialize_mapping(&entry)?;
        let vector_key = self.make_vector_key(external_id);
        let vector_update = self.read_record::<StoredVectorEntry>(&vector_key)?;

        let mut operations = vec![BatchOperation::Put { key, value: data }];
        if let Some(mut vector_entry) = vector_update {
            vector_entry.mark_deleted();
            operations.push(BatchOperation::Put {
                key: vector_key,
                value: Self::serialize_vector(&vector_entry)?,
            });
        }
        // Source text is projection input; drop it in the same synced batch so
        // a deleted vector cannot resurrect its text after a crash.
        operations.push(BatchOperation::Delete {
            key: self.make_text_key(external_id),
        });
        if let Some(node_id) = graph_node_id {
            operations.push(BatchOperation::Delete {
                key: self.make_key_with_prefix(GRAPH_REFRESH_PREFIX, external_id),
            });
            operations.push(BatchOperation::Put {
                key: self.make_key_with_prefix(GRAPH_DELETE_PREFIX, external_id),
                value: node_id.as_bytes().to_vec(),
            });
        }

        // Durable vector mutations use a synced batch so deletes survive power loss
        // at the same durability level as the memory ledger path.
        self.storage.write_batch_sync(operations)?;

        debug!(
            "Marked ID as deleted: {} (internal: {})",
            external_id, internal_id
        );

        Ok(Some(InternalId(internal_id)))
    }

    /// Load graph removals interrupted after the point-delete commit.
    pub fn pending_graph_deletes(&self) -> Result<Vec<(VectorId, String)>> {
        let prefix = self.make_collection_prefix(GRAPH_DELETE_PREFIX);
        self.storage
            .scan_prefix_limited(&prefix, None)?
            .into_iter()
            .map(|(key, value)| {
                let suffix = key.strip_prefix(prefix.as_slice()).ok_or_else(|| {
                    AkiDbError::SerializationError("Invalid pending graph delete key".into())
                })?;
                let external_id = std::str::from_utf8(suffix)
                    .map_err(|e| AkiDbError::SerializationError(e.to_string()))?;
                let node_id = String::from_utf8(value)
                    .map_err(|e| AkiDbError::SerializationError(e.to_string()))?;
                Ok((VectorId::new(external_id), node_id))
            })
            .collect()
    }

    /// Clear a graph delete marker after the graph removal succeeds.
    pub fn finish_graph_delete(&self, external_id: &VectorId) -> Result<()> {
        self.storage
            .delete(&self.make_key_with_prefix(GRAPH_DELETE_PREFIX, external_id))
    }

    /// Load graph refreshes interrupted after their vector commit. The stored
    /// metadata predates the first pending refresh and supports legacy nodes
    /// whose graph records do not track their owned edges.
    pub fn pending_graph_refreshes(&self) -> Result<Vec<(VectorId, Vec<u8>)>> {
        let prefix = self.make_collection_prefix(GRAPH_REFRESH_PREFIX);
        self.storage
            .scan_prefix_limited(&prefix, None)?
            .into_iter()
            .map(|(key, metadata)| {
                let suffix = key.strip_prefix(prefix.as_slice()).ok_or_else(|| {
                    AkiDbError::SerializationError("Invalid pending graph refresh key".into())
                })?;
                let external_id = std::str::from_utf8(suffix)
                    .map_err(|e| AkiDbError::SerializationError(e.to_string()))?;
                Ok((VectorId::new(external_id), metadata))
            })
            .collect()
    }

    /// Load the replay input for a single pending graph refresh.
    pub fn pending_graph_refresh(&self, external_id: &VectorId) -> Result<Option<Vec<u8>>> {
        self.storage
            .get(&self.make_key_with_prefix(GRAPH_REFRESH_PREFIX, external_id))
    }

    /// Clear the marker after the graph write succeeds on the shared WAL.
    pub fn finish_graph_refresh(&self, external_id: &VectorId) -> Result<()> {
        self.storage
            .delete(&self.make_key_with_prefix(GRAPH_REFRESH_PREFIX, external_id))
    }

    /// Get internal ID for an external ID (returns None if deleted or not found)
    pub fn get_internal_id(&self, external_id: &VectorId) -> Result<Option<InternalId>> {
        match self.get(external_id)? {
            Some(entry) if !entry.deleted => Ok(Some(InternalId(entry.internal_id))),
            _ => Ok(None),
        }
    }

    /// Create or update an ID mapping and durable vector payload atomically.
    pub fn upsert_with_vector(
        &self,
        external_id: &VectorId,
        internal_id: InternalId,
        vector: &[f32],
        metadata: &[u8],
    ) -> Result<IdMappingEntry> {
        self.upsert_with_vector_and_text(external_id, internal_id, vector, metadata, None)
    }

    /// Create or update an ID mapping, durable vector payload, and source text
    /// in one synced batch.
    ///
    /// `text` semantics: `None` leaves any persisted source text untouched
    /// (startup replay / generation materialization); `Some("")` deletes the
    /// persisted text; `Some(t)` stores it. Folding the text write into the
    /// same fsynced batch closes the crash window where the vector was durable
    /// but its source text (the input for the lexical/BM25 rebuild) was lost.
    pub fn upsert_with_vector_and_text(
        &self,
        external_id: &VectorId,
        internal_id: InternalId,
        vector: &[f32],
        metadata: &[u8],
        text: Option<&str>,
    ) -> Result<IdMappingEntry> {
        self.upsert_vector(external_id, internal_id, vector, metadata, text, None)
            .map(|(entry, _)| entry)
    }

    /// Commit the graph refresh marker with the vector. Return the metadata
    /// from any earlier pending refresh so its legacy edges can be retired.
    pub fn upsert_with_vector_and_graph_refresh(
        &self,
        external_id: &VectorId,
        internal_id: InternalId,
        vector: &[f32],
        metadata: &[u8],
        text: Option<&str>,
        previous_metadata: &[u8],
    ) -> Result<Option<Vec<u8>>> {
        self.upsert_vector(
            external_id,
            internal_id,
            vector,
            metadata,
            text,
            Some(previous_metadata),
        )
        .map(|(_, pending_metadata)| pending_metadata)
    }

    fn upsert_vector(
        &self,
        external_id: &VectorId,
        internal_id: InternalId,
        vector: &[f32],
        metadata: &[u8],
        text: Option<&str>,
        graph_previous_metadata: Option<&[u8]>,
    ) -> Result<(IdMappingEntry, Option<Vec<u8>>)> {
        let stripe_idx = self.stripe_index(external_id);
        let _lock = self.lock_stripes[stripe_idx].lock();

        let mapping_key = self.make_key(external_id);
        let vector_key = self.make_vector_key(external_id);
        let now = current_timestamp_ms();

        let entry = match self.read_record::<IdMappingEntry>(&mapping_key)? {
            Some(mut entry) => {
                if entry.deleted {
                    return Err(AkiDbError::IdReuseForbidden(external_id.to_string()));
                }
                entry.internal_id = internal_id.0;
                entry.updated_at = now;
                entry
            }
            None => IdMappingEntry::new(internal_id.0),
        };

        let stored_vector = StoredVectorEntry {
            updated_at: now,
            ..StoredVectorEntry::new(external_id, internal_id, vector, metadata)
        };

        // Vector payload + mapping (+ source text when supplied) must be
        // fsynced together so API "durable" visibility matches RocksDB
        // acknowledgment (same as memory ledger).
        let mut operations = vec![
            BatchOperation::Put {
                key: mapping_key,
                value: Self::serialize_mapping_with_metadata(&entry, metadata)?,
            },
            BatchOperation::Put {
                key: vector_key,
                value: Self::serialize_vector(&stored_vector)?,
            },
        ];
        match text {
            Some("") => operations.push(BatchOperation::Delete {
                key: self.make_text_key(external_id),
            }),
            Some(text) => operations.push(BatchOperation::Put {
                key: self.make_text_key(external_id),
                value: text.as_bytes().to_vec(),
            }),
            None => {}
        }
        let pending_metadata = if let Some(previous_metadata) = graph_previous_metadata {
            let key = self.make_key_with_prefix(GRAPH_REFRESH_PREFIX, external_id);
            let pending_metadata = self.storage.get(&key)?;
            if pending_metadata.is_none() {
                operations.push(BatchOperation::Put {
                    key,
                    value: previous_metadata.to_vec(),
                });
            }
            pending_metadata
        } else {
            None
        };
        self.storage.write_batch_sync(operations)?;

        Ok((entry, pending_metadata))
    }

    /// Get only the metadata for an active vector.
    ///
    /// New writes put metadata on the mapping in the same batch as the vector
    /// payload. Older mappings without the metadata trailer use the original
    /// vector record. A tombstone takes precedence in either format.
    pub fn get_active_metadata(&self, external_id: &VectorId) -> Result<Option<Vec<u8>>> {
        self.with_active_metadata(external_id, |metadata| metadata.map(<[u8]>::to_vec))
    }

    /// Read active metadata directly from the mapping record when available.
    pub fn with_active_metadata<T>(
        &self,
        external_id: &VectorId,
        read: impl Fn(Option<&[u8]>) -> T,
    ) -> Result<T> {
        let result = self
            .storage
            .with_value(&self.make_key(external_id), |value| {
                let Some(mut value) = value else {
                    return Ok(Some(read(None)));
                };
                // Reading through the slice leaves just the optional metadata trailer.
                let mapping: IdMappingEntry = bincode::deserialize_from(&mut value)
                    .map_err(|e| AkiDbError::SerializationError(e.to_string()))?;
                if mapping.deleted {
                    return Ok(Some(read(None)));
                }

                match value.split_first() {
                    None => Ok(None),
                    Some((&MAPPING_METADATA_VERSION, bytes)) => {
                        let Some((length, metadata)) = bytes.split_first_chunk::<8>() else {
                            return Err(AkiDbError::SerializationError(
                                "Truncated ID mapping metadata length".into(),
                            ));
                        };
                        if u64::from_le_bytes(*length) != metadata.len() as u64 {
                            return Err(AkiDbError::SerializationError(
                                "Invalid ID mapping metadata length".into(),
                            ));
                        }
                        Ok(Some(read(Some(metadata))))
                    }
                    Some((&version, _)) => Err(AkiDbError::SerializationError(format!(
                        "Unknown ID mapping metadata version {version}"
                    ))),
                }
            })?;
        if let Some(result) = result {
            return Ok(result);
        }

        let legacy = self
            .get_vector_including_deleted(external_id)?
            .filter(|entry| !entry.deleted);
        Ok(read(legacy.as_ref().map(|entry| entry.metadata.as_slice())))
    }

    /// Get a durable vector payload for an active external ID.
    pub fn get_vector(&self, external_id: &VectorId) -> Result<Option<StoredVectorEntry>> {
        if self.get_internal_id(external_id)?.is_none() {
            return Ok(None);
        }

        Ok(self
            .get_vector_including_deleted(external_id)?
            .filter(|entry| !entry.deleted))
    }

    /// Load the durable vector payload even when it is tombstoned.
    ///
    /// Authorization layers use this to enforce the original workspace owner
    /// without disclosing or allowing reuse of an ID after deletion.
    pub fn get_vector_including_deleted(
        &self,
        external_id: &VectorId,
    ) -> Result<Option<StoredVectorEntry>> {
        self.read_record(&self.make_vector_key(external_id))
    }

    /// Load all active durable vector payloads for this collection.
    pub fn load_active_vectors(&self) -> Result<Vec<StoredVectorEntry>> {
        self.collect_active_vectors(|entry, _| entry)
    }

    /// Load active vector payloads with the internal IDs in their active mappings.
    pub fn load_active_vectors_with_mapping_ids(
        &self,
    ) -> Result<Vec<(StoredVectorEntry, InternalId)>> {
        self.collect_active_vectors(|entry, mapping_id| (entry, mapping_id))
    }

    fn collect_active_vectors<T>(
        &self,
        mut collect: impl FnMut(StoredVectorEntry, InternalId) -> T,
    ) -> Result<Vec<T>> {
        let mut vectors = Vec::new();
        self.visit_active_vectors(|entry, mapping_id| vectors.push(collect(entry, mapping_id)))?;
        Ok(vectors)
    }

    /// Stream durable payloads with their live mapping IDs. The visitor can
    /// discard embeddings immediately. Publish its results only on success.
    pub fn visit_active_vectors(
        &self,
        mut visit: impl FnMut(StoredVectorEntry, InternalId),
    ) -> Result<()> {
        let vector_prefix = self.make_collection_prefix(VECTOR_PREFIX);
        let mapping_prefix = self.make_collection_prefix(ID_MAPPING_PREFIX);

        self.storage.visit_prefix_with_matches(
            &vector_prefix,
            &mapping_prefix,
            |data| {
                let entry: StoredVectorEntry = Self::deserialize_record(data)?;
                Ok((!entry.deleted).then_some(entry))
            },
            |entry| entry.external_id.as_bytes(),
            |entry, matched| {
                if let Some(data) = matched {
                    let mapping: IdMappingEntry = Self::deserialize_record(data)?;
                    if !mapping.deleted {
                        visit(entry, InternalId(mapping.internal_id));
                    }
                }
                Ok(())
            },
        )
    }

    /// Commit a batch of internal ID assignments from a rebuilt index.
    ///
    /// The caller must prevent vector writes from the time it reads the
    /// rebuild inputs until the rebuilt index goes live. Each committed
    /// batch keeps the mapping and vector payload in agreement, even when
    /// startup must retry after committing only some of the batches.
    pub fn remap_index_ids(&self, assignments: &[(VectorId, InternalId)]) -> Result<()> {
        let mut used_stripes = [false; LOCK_STRIPE_COUNT];
        for (id, _) in assignments {
            used_stripes[self.stripe_index(id)] = true;
        }
        let _guards: Vec<_> = self
            .lock_stripes
            .iter()
            .zip(used_stripes)
            .filter(|(_, used)| *used)
            .map(|(lock, _)| lock.lock())
            .collect();

        let mut operations = Vec::with_capacity(assignments.len().saturating_mul(2));
        for (id, internal_id) in assignments {
            let mut mapping = self
                .get(id)?
                .filter(|entry| !entry.deleted)
                .ok_or_else(|| AkiDbError::VectorNotFound(id.to_string()))?;
            let mut payload = self
                .get_vector_including_deleted(id)?
                .filter(|entry| !entry.deleted)
                .ok_or_else(|| AkiDbError::VectorNotFound(id.to_string()))?;
            if mapping.internal_id == internal_id.0 && payload.internal_id == internal_id.0 {
                continue;
            }
            mapping.internal_id = internal_id.0;
            payload.internal_id = internal_id.0;
            operations.push(BatchOperation::Put {
                key: self.make_key(id),
                value: Self::serialize_mapping_with_metadata(&mapping, &payload.metadata)?,
            });
            operations.push(BatchOperation::Put {
                key: self.make_vector_key(id),
                value: Self::serialize_vector(&payload)?,
            });
        }
        if !operations.is_empty() {
            self.storage.write_batch_sync(operations)?;
        }
        Ok(())
    }

    /// Check if an ID exists (including deleted)
    pub fn exists(&self, external_id: &VectorId) -> Result<bool> {
        self.get(external_id).map(|e| e.is_some())
    }

    /// Check if an ID is deleted
    pub fn is_deleted(&self, external_id: &VectorId) -> Result<bool> {
        match self.get(external_id)? {
            Some(entry) => Ok(entry.deleted),
            None => Ok(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::RocksDbBackend;
    use tempfile::tempdir;

    fn create_test_storage() -> Arc<RocksDbBackend> {
        let dir = tempdir().unwrap();
        Arc::new(RocksDbBackend::open(dir.path()).unwrap())
    }

    #[test]
    fn collection_component_preserves_existing_byte_keys() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage.clone(), "é:本");
        let id = VectorId::new(":x");
        assert_eq!(mapping.make_key(&id), "id:6:é:本:x".as_bytes());
        assert_eq!(mapping.make_vector_key(&id), "vec:6:é:本:x".as_bytes());
        assert_eq!(
            mapping.make_collection_prefix(TEXT_PREFIX),
            "txt:6:é:本".as_bytes()
        );
        assert_eq!(IdMapping::new(storage, "").make_key(&id), b"id:0::x");
    }

    #[test]
    fn vector_reads_reject_corrupt_payloads_only_for_live_mappings() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage.clone(), "test");
        let id = VectorId::new("bad-payload");
        let key = mapping.make_key(&id);
        let mut entry = IdMappingEntry::new(1);
        storage.put(&mapping.make_vector_key(&id), &[0]).unwrap();
        assert!(mapping.get_vector(&id).unwrap().is_none());
        storage
            .put(&key, &bincode::serialize(&entry).unwrap())
            .unwrap();
        assert!(matches!(
            mapping.get_vector(&id),
            Err(AkiDbError::SerializationError(_))
        ));
        assert!(matches!(
            mapping.get_active_metadata(&id),
            Err(AkiDbError::SerializationError(_))
        ));
        entry.mark_deleted();
        storage
            .put(&key, &bincode::serialize(&entry).unwrap())
            .unwrap();
        assert!(mapping.get_vector(&id).unwrap().is_none());
        assert!(mapping.get_active_metadata(&id).unwrap().is_none());
        assert!(matches!(
            mapping.get_vector_including_deleted(&id),
            Err(AkiDbError::SerializationError(_))
        ));
        storage.put(&key, &[0]).unwrap();
        assert!(matches!(
            mapping.get(&id),
            Err(AkiDbError::SerializationError(_))
        ));
    }

    #[test]
    fn test_id_mapping_create() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");

        let ext_id = VectorId::new("vec-1");
        let int_id = InternalId(42);

        let entry = mapping.create(&ext_id, int_id).unwrap();
        assert_eq!(entry.internal_id, 42);
        assert!(!entry.deleted);
    }

    #[test]
    fn test_text_persistence_roundtrip() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");

        mapping
            .store_text(&VectorId::new("a"), "the quick brown fox")
            .unwrap();
        mapping.store_text(&VectorId::new("b"), "lazy dog").unwrap();

        let mut texts = mapping.load_all_texts().unwrap();
        texts.sort_by(|x, y| x.0.as_str().cmp(y.0.as_str()));
        assert_eq!(texts.len(), 2);
        assert_eq!(mapping.stored_text_count().unwrap(), 2);
        assert_eq!(
            texts[0],
            (VectorId::new("a"), "the quick brown fox".to_string())
        );
        assert_eq!(texts[1], (VectorId::new("b"), "lazy dog".to_string()));

        // Delete removes it from the loaded set.
        mapping.delete_text(&VectorId::new("a")).unwrap();
        let after = mapping.load_all_texts().unwrap();
        assert_eq!(after, vec![(VectorId::new("b"), "lazy dog".to_string())]);
        assert_eq!(mapping.stored_text_count().unwrap(), 1);
    }

    #[test]
    fn test_upsert_with_vector_and_text_persists_text_atomically() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");
        let ext_id = VectorId::new("vec-text");

        mapping
            .upsert_with_vector_and_text(
                &ext_id,
                InternalId(7),
                &[0.1, 0.2],
                br#"{"k":"v"}"#,
                Some("source text"),
            )
            .unwrap();
        assert_eq!(
            mapping.load_all_texts().unwrap(),
            vec![(ext_id.clone(), "source text".to_string())]
        );

        // Empty text clears the persisted entry in the same synced batch.
        mapping
            .upsert_with_vector_and_text(&ext_id, InternalId(8), &[0.3], &[], Some(""))
            .unwrap();
        assert!(mapping.load_all_texts().unwrap().is_empty());

        // None leaves any persisted text untouched (replay/generation path).
        mapping.store_text(&ext_id, "keep me").unwrap();
        mapping
            .upsert_with_vector_and_text(&ext_id, InternalId(9), &[0.4], &[], None)
            .unwrap();
        assert_eq!(
            mapping.load_all_texts().unwrap(),
            vec![(ext_id.clone(), "keep me".to_string())]
        );
    }

    #[test]
    fn test_mark_deleted_removes_persisted_text() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");
        let ext_id = VectorId::new("vec-del");

        mapping
            .upsert_with_vector_and_text(&ext_id, InternalId(3), &[0.1], &[], Some("doomed"))
            .unwrap();
        assert_eq!(mapping.stored_text_count().unwrap(), 1);

        mapping.mark_deleted(&ext_id).unwrap();
        assert!(mapping.load_all_texts().unwrap().is_empty());
        assert_eq!(mapping.stored_text_count().unwrap(), 0);
    }

    #[test]
    fn test_text_persistence_isolated_by_collection() {
        let storage = create_test_storage();
        let c1 = IdMapping::new(storage.clone(), "c1");
        let c2 = IdMapping::new(storage, "c2");
        c1.store_text(&VectorId::new("x"), "in c1").unwrap();
        c2.store_text(&VectorId::new("x"), "in c2").unwrap();
        assert_eq!(
            c1.load_all_texts().unwrap(),
            vec![(VectorId::new("x"), "in c1".to_string())]
        );
        assert_eq!(
            c2.load_all_texts().unwrap(),
            vec![(VectorId::new("x"), "in c2".to_string())]
        );
    }

    #[test]
    fn test_text_persistence_rejects_invalid_utf8_id() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage.clone(), "test_collection");

        let mut key = mapping.make_collection_prefix(TEXT_PREFIX);
        key.push(0xff);
        storage.put(&key, b"valid text").unwrap();

        let err = mapping.load_all_texts().unwrap_err();
        assert!(matches!(err, AkiDbError::SerializationError(_)));
    }

    #[test]
    fn test_text_persistence_rejects_invalid_utf8_payload() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage.clone(), "test_collection");

        let key = mapping.make_text_key(&VectorId::new("bad-payload"));
        storage.put(&key, &[0xff]).unwrap();

        let err = mapping.load_all_texts().unwrap_err();
        assert!(matches!(err, AkiDbError::SerializationError(_)));
    }

    #[test]
    fn test_id_mapping_get_internal() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");

        let ext_id = VectorId::new("vec-1");
        let int_id = InternalId(42);

        mapping.create(&ext_id, int_id).unwrap();

        let result = mapping.get_internal_id(&ext_id).unwrap();
        assert_eq!(result, Some(InternalId(42)));
    }

    #[test]
    fn test_id_mapping_delete() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");

        let ext_id = VectorId::new("vec-1");
        mapping.create(&ext_id, InternalId(42)).unwrap();

        // Delete
        let deleted = mapping.mark_deleted(&ext_id).unwrap();
        assert_eq!(deleted, Some(InternalId(42)));

        // Should not return internal ID after deletion
        let result = mapping.get_internal_id(&ext_id).unwrap();
        assert_eq!(result, None);

        // Should report as deleted
        assert!(mapping.is_deleted(&ext_id).unwrap());
    }

    #[test]
    fn test_id_mapping_delete_returns_none_when_already_deleted() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");

        let ext_id = VectorId::new("vec-1");
        mapping.create(&ext_id, InternalId(42)).unwrap();

        assert_eq!(mapping.mark_deleted(&ext_id).unwrap(), Some(InternalId(42)));
        assert_eq!(mapping.mark_deleted(&ext_id).unwrap(), None);
    }

    #[test]
    fn test_id_reuse_forbidden() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");

        let ext_id = VectorId::new("vec-1");
        mapping.create(&ext_id, InternalId(42)).unwrap();
        mapping.mark_deleted(&ext_id).unwrap();

        // Try to reuse deleted ID
        let result = mapping.create(&ext_id, InternalId(100));
        assert!(matches!(result, Err(AkiDbError::IdReuseForbidden(_))));
    }

    #[test]
    fn test_vector_payload_persists() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");

        let ext_id = VectorId::new("vec-1");
        mapping
            .upsert_with_vector(&ext_id, InternalId(42), &[0.1, 0.2, 0.3], br#"{"k":"v"}"#)
            .unwrap();

        let stored = mapping.get_vector(&ext_id).unwrap().unwrap();
        assert_eq!(stored.external_id, "vec-1");
        assert_eq!(stored.internal_id, 42);
        assert_eq!(stored.vector, vec![0.1, 0.2, 0.3]);
        assert_eq!(stored.metadata, br#"{"k":"v"}"#);

        let active = mapping.load_active_vectors().unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].external_id, "vec-1");
    }

    #[test]
    fn active_vector_scan_uses_payload_ids_and_validates_only_matching_active_mappings() {
        let dir = tempdir().unwrap();
        let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
        let mapping = IdMapping::new(storage.clone(), "test:é");
        let legacy = VectorId::new("legacy");
        let no_mapping = VectorId::new("no-mapping");
        let deleted_mapping = VectorId::new("deleted-mapping");
        let deleted_payload = VectorId::new("deleted-payload");
        let moved = VectorId::new("moved");
        for id in [
            &legacy,
            &no_mapping,
            &deleted_mapping,
            &deleted_payload,
            &moved,
        ] {
            mapping
                .upsert_with_vector(id, InternalId(42), &[1.0, 0.0], b"{}")
                .unwrap();
        }

        let legacy_key = mapping.make_key(&legacy);
        storage
            .put(
                &legacy_key,
                &bincode::serialize(&IdMappingEntry::new(51)).unwrap(),
            )
            .unwrap();
        storage.delete(&mapping.make_key(&no_mapping)).unwrap();

        let mut entry = IdMappingEntry::new(42);
        entry.mark_deleted();
        storage
            .put(
                &mapping.make_key(&deleted_mapping),
                &bincode::serialize(&entry).unwrap(),
            )
            .unwrap();
        let mut payload = mapping.get_vector(&deleted_payload).unwrap().unwrap();
        payload.deleted = true;
        storage
            .put(
                &mapping.make_vector_key(&deleted_payload),
                &bincode::serialize(&payload).unwrap(),
            )
            .unwrap();
        storage
            .put(&mapping.make_key(&deleted_payload), b"invalid")
            .unwrap();
        storage
            .put(
                &mapping.make_key(&VectorId::new("mapping-only")),
                b"invalid",
            )
            .unwrap();

        let moved_key = mapping.make_vector_key(&moved);
        let bytes = storage.get(&moved_key).unwrap().unwrap();
        storage
            .put(&mapping.make_vector_key(&VectorId::new("alias")), &bytes)
            .unwrap();
        storage.delete(&moved_key).unwrap();

        let rows = mapping.load_active_vectors_with_mapping_ids().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(
            (&*rows[0].0.external_id, rows[0].1),
            ("moved", InternalId(42))
        );
        assert_eq!(
            (&*rows[1].0.external_id, rows[1].1),
            ("legacy", InternalId(51))
        );
        assert_eq!(rows[1].0.internal_id, 42);

        storage.put(&legacy_key, b"invalid").unwrap();
        assert!(matches!(
            mapping.load_active_vectors_with_mapping_ids(),
            Err(AkiDbError::SerializationError(_))
        ));
    }

    #[test]
    fn rebuild_id_remap_preserves_durable_fields_and_rejects_tombstones() {
        let dir = tempdir().unwrap();
        let storage = Arc::new(RocksDbBackend::open(dir.path()).unwrap());
        let mapping = IdMapping::new(storage.clone(), "test_collection");
        let id = VectorId::new("vector");
        let deleted = VectorId::new("deleted");
        let metadata = br#"{"repo":"search"}"#;
        mapping
            .upsert_with_vector_and_text(
                &id,
                InternalId(7),
                &[0.1, 0.2],
                metadata,
                Some("persisted source text"),
            )
            .unwrap();
        mapping
            .upsert_with_vector(&deleted, InternalId(8), &[1.0, 0.0], b"{}")
            .unwrap();
        mapping.mark_deleted(&deleted).unwrap();
        let text_key = mapping.make_text_key(&id);
        let original_text = storage.get(&text_key).unwrap().unwrap();

        let mut entry = mapping.get(&id).unwrap().unwrap();
        entry.created_at = 11;
        entry.updated_at = 22;
        let mut payload = mapping.get_vector(&id).unwrap().unwrap();
        payload.created_at = 33;
        payload.updated_at = 44;
        storage
            .put(
                &mapping.make_key(&id),
                &IdMapping::<RocksDbBackend>::serialize_mapping(&entry).unwrap(),
            )
            .unwrap();
        storage
            .put(
                &mapping.make_vector_key(&id),
                &IdMapping::<RocksDbBackend>::serialize_vector(&payload).unwrap(),
            )
            .unwrap();

        assert!(mapping
            .remap_index_ids(&[
                (id.clone(), InternalId(0)),
                (deleted.clone(), InternalId(1))
            ])
            .is_err());
        assert_eq!(mapping.get_internal_id(&id).unwrap(), Some(InternalId(7)));
        assert_eq!(mapping.get_vector(&id).unwrap().unwrap().internal_id, 7);

        mapping
            .remap_index_ids(&[(id.clone(), InternalId(0))])
            .unwrap();
        let entry = mapping.get(&id).unwrap().unwrap();
        let payload = mapping.get_vector(&id).unwrap().unwrap();
        assert_eq!(
            (entry.internal_id, entry.created_at, entry.updated_at),
            (0, 11, 22)
        );
        assert_eq!(
            (payload.internal_id, payload.created_at, payload.updated_at),
            (0, 33, 44)
        );
        assert_eq!(payload.vector, [0.1, 0.2]);
        assert_eq!(mapping.get_active_metadata(&id).unwrap().unwrap(), metadata);
        assert_eq!(storage.get(&text_key).unwrap().unwrap(), original_text);
        assert!(mapping.is_deleted(&deleted).unwrap());
    }

    #[test]
    fn active_metadata_supports_old_and_new_mappings() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage.clone(), "test_collection");
        let id = VectorId::new("vec-1");
        let key = mapping.make_key(&id);
        let old_metadata = br#"{"workspace_id":"legacy"}"#;

        assert!(!mapping
            .with_active_metadata(&id, |metadata| metadata.is_some())
            .unwrap());
        let entry = IdMappingEntry::new(42);
        storage
            .put(&key, &bincode::serialize(&entry).unwrap())
            .unwrap();
        assert_eq!(mapping.get_active_metadata(&id).unwrap(), None);
        let old_vector = StoredVectorEntry::new(&id, InternalId(42), &[0.1, 0.2], old_metadata);
        storage
            .put(
                &mapping.make_vector_key(&id),
                &bincode::serialize(&old_vector).unwrap(),
            )
            .unwrap();
        assert_eq!(
            mapping.get_active_metadata(&id).unwrap().as_deref(),
            Some(old_metadata.as_slice())
        );
        assert!(mapping
            .with_active_metadata(&id, |metadata| metadata == Some(old_metadata.as_slice()))
            .unwrap());

        let mut deleted_vector = old_vector;
        deleted_vector.mark_deleted();
        storage
            .put(
                &mapping.make_vector_key(&id),
                &bincode::serialize(&deleted_vector).unwrap(),
            )
            .unwrap();
        assert!(!mapping
            .with_active_metadata(&id, |metadata| metadata.is_some())
            .unwrap());

        mapping
            .upsert_with_vector(&id, InternalId(42), &[0.3, 0.4], &[])
            .unwrap();
        let value = storage.get(&key).unwrap().unwrap();
        let legacy_reader: IdMappingEntry = bincode::deserialize(&value).unwrap();
        assert_eq!(legacy_reader.internal_id, 42);
        assert!(!legacy_reader.deleted);
        assert_eq!(mapping.get_active_metadata(&id).unwrap(), Some(Vec::new()));
        assert!(mapping
            .with_active_metadata(&id, |metadata| metadata == Some(&[]))
            .unwrap());

        // A mapping-only write or older writer can drop the metadata trailer.
        // The current payload remains readable through the original lookup.
        mapping.update(&id, InternalId(43)).unwrap();
        assert_eq!(mapping.get_active_metadata(&id).unwrap(), Some(Vec::new()));
        mapping.mark_deleted(&id).unwrap();
        assert_eq!(mapping.get_active_metadata(&id).unwrap(), None);
        assert!(!mapping
            .with_active_metadata(&id, |metadata| metadata.is_some())
            .unwrap());
    }

    #[test]
    fn active_metadata_rejects_unknown_or_truncated_trailers() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage.clone(), "test_collection");
        let id = VectorId::new("vec-1");
        let entry = mapping
            .upsert_with_vector(&id, InternalId(42), &[0.1], br#"{"workspace_id":"legacy"}"#)
            .unwrap();
        let key = mapping.make_key(&id);
        let original = IdMapping::<RocksDbBackend>::serialize_mapping(&entry).unwrap();
        let mut wrong_length = vec![MAPPING_METADATA_VERSION];
        wrong_length.extend_from_slice(&1u64.to_le_bytes());
        for mut trailer in [vec![255], vec![MAPPING_METADATA_VERSION, 42], wrong_length] {
            let mut value = original.clone();
            value.append(&mut trailer);
            storage.put(&key, &value).unwrap();
            assert!(matches!(
                mapping.get_active_metadata(&id),
                Err(AkiDbError::SerializationError(_))
            ));
            assert!(matches!(
                mapping.with_active_metadata(&id, |_| panic!("accepted malformed metadata")),
                Err::<(), _>(AkiDbError::SerializationError(_))
            ));
        }
    }

    #[test]
    fn active_metadata_follows_document_commit_and_retirement() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");
        let old = DocumentVector {
            id: VectorId::new("old-chunk"),
            internal_id: InternalId(42),
            vector: vec![0.1, 0.2],
            metadata: br#"{"document_version":"one"}"#.to_vec(),
            text: "first version".into(),
        };
        let mut head = DocumentHead {
            workspace_id: "default".into(),
            revision: "rev-one".into(),
            document_version: "one".into(),
            settings_fingerprint: "settings".into(),
            request_hash: "one".into(),
            source_uri: "file:///doc.md".into(),
            chunk_ids: vec![old.id.to_string()],
        };
        mapping
            .replace_document("doc", "", &head, std::slice::from_ref(&old), &[])
            .unwrap();
        assert_eq!(
            mapping.get_active_metadata(&old.id).unwrap().as_deref(),
            Some(old.metadata.as_slice())
        );

        let new = DocumentVector {
            id: VectorId::new("new-chunk"),
            internal_id: InternalId(43),
            vector: vec![0.3, 0.4],
            metadata: br#"{"document_version":"two"}"#.to_vec(),
            text: "second version".into(),
        };
        head.revision = "rev-two".into();
        head.document_version = "two".into();
        head.chunk_ids = vec![new.id.to_string()];
        mapping
            .replace_document(
                "doc",
                "rev-one",
                &head,
                std::slice::from_ref(&new),
                &[old.id.to_string()],
            )
            .unwrap();
        assert_eq!(mapping.get_active_metadata(&old.id).unwrap(), None);
        assert_eq!(
            mapping.get_active_metadata(&new.id).unwrap().as_deref(),
            Some(new.metadata.as_slice())
        );
    }

    #[test]
    fn test_deleted_vector_payload_not_loaded() {
        let storage = create_test_storage();
        let mapping = IdMapping::new(storage, "test_collection");

        let ext_id = VectorId::new("vec-1");
        mapping
            .upsert_with_vector(&ext_id, InternalId(42), &[0.1, 0.2, 0.3], &[])
            .unwrap();
        mapping.mark_deleted(&ext_id).unwrap();

        assert!(mapping.get_vector(&ext_id).unwrap().is_none());
        let tombstone = mapping
            .get_vector_including_deleted(&ext_id)
            .unwrap()
            .unwrap();
        assert!(tombstone.deleted);
        assert_eq!(tombstone.external_id, "vec-1");
        assert!(mapping.load_active_vectors().unwrap().is_empty());
    }
}
