//! Shared hashing and hexadecimal encoding utilities.

use sha2::{Digest, Sha256};

/// Encode raw bytes as lowercase hexadecimal.
pub fn hex_encode(bytes: &[u8]) -> String {
    hex::encode(bytes)
}

/// Compute the lowercase hexadecimal SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// Return `true` when `value` is a 64-character lowercase hexadecimal SHA-256 digest.
pub fn is_lowercase_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_and_sha256_produce_lowercase_hex() {
        assert_eq!(hex_encode(&[0x00, 0x0a, 0xff]), "000aff");
        let empty = sha256_hex(b"");
        assert_eq!(
            empty,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert!(is_lowercase_sha256_hex(&empty));
        assert!(!is_lowercase_sha256_hex(&empty.to_uppercase()));
        assert!(!is_lowercase_sha256_hex("short"));
    }
}
