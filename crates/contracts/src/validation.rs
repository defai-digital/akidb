//! Internal shared validation and SHA-256 helpers for contract modules.

use sha2::{Digest, Sha256};

/// Returns the lowercase hexadecimal SHA-256 digest of `bytes`.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Returns `true` iff `value` is a 64-character lowercase hexadecimal SHA-256 digest.
pub(crate) fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Returns `true` iff `values` is strictly ascending in UTF-8 byte order with no duplicates.
pub(crate) fn is_strictly_sorted_unique(values: &[String]) -> bool {
    values
        .windows(2)
        .all(|window| window[0].as_bytes() < window[1].as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_sha256_hex_lowercase_only() {
        let digest = sha256_hex(b"akidb");
        assert!(is_valid_sha256_hex(&digest));
        assert!(!is_valid_sha256_hex(&digest.to_uppercase()));
        assert!(!is_valid_sha256_hex(""));
        assert!(!is_valid_sha256_hex("short"));
        assert!(!is_valid_sha256_hex(&"g".repeat(64)));
        let mut mixed = digest.clone();
        mixed.replace_range(0..1, "A");
        assert!(!is_valid_sha256_hex(&mixed));
    }

    #[test]
    fn validates_strictly_sorted_unique_slices() {
        assert!(is_strictly_sorted_unique(&[]));
        assert!(is_strictly_sorted_unique(&["a".to_string()]));
        assert!(is_strictly_sorted_unique(&[
            "a".to_string(),
            "b".to_string()
        ]));
        assert!(!is_strictly_sorted_unique(&[
            "a".to_string(),
            "a".to_string()
        ]));
        assert!(!is_strictly_sorted_unique(&[
            "b".to_string(),
            "a".to_string()
        ]));
    }
}
