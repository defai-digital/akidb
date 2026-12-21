//! The existing storage, checkpoint and snapshot format uses bincode 1 fixed-width
//! little-endian fields. Keep that configuration shared across all readers and writers.

pub use bincode::serde::DeserializeUntrusted;
use serde::Serialize;

use crate::{AkiDbError, Result};

/// Encode an existing Serde record without a length wrapper or a new format header.
pub fn encode<T: Serialize + ?Sized>(value: &T) -> Result<Vec<u8>> {
    bincode::serde::encode_to_vec(value, bincode::config::legacy())
        .map_err(|error| AkiDbError::SerializationError(error.to_string()))
}

/// Read the original record, allowing extensions just as bincode 1.3.3 did.
pub fn decode<T: for<'de> DeserializeUntrusted<'de>>(bytes: &[u8]) -> Result<T> {
    decode_prefix(bytes).map(|(record, _)| record)
}

/// Return the exact suffix for callers that validate a versioned metadata trailer.
/// Opted-in Serde records decode without treating collection lengths as allocation hints.
pub fn decode_prefix<T: for<'de> DeserializeUntrusted<'de>>(bytes: &[u8]) -> Result<(T, &[u8])> {
    let (record, consumed) =
        bincode::serde::decode_from_slice_untrusted(bytes, bincode::config::legacy())
            .map_err(|error| AkiDbError::SerializationError(error.to_string()))?;
    Ok((record, &bytes[consumed..]))
}
