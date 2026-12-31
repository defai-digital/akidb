//! Shared S3/SeaweedFS request signing, URL encoding, and XML extraction helpers.

use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use sha1::Sha1;

/// Current UTC timestamp formatted for the S3 HTTP `Date` header.
pub(super) fn http_date_now() -> String {
    chrono::Utc::now()
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string()
}

/// Sign an S3 request using AWS Signature Version 2 (HMAC-SHA1).
///
/// String to sign format:
/// `HTTP-Verb + "\n" + Content-MD5 + "\n" + Content-Type + "\n" + Date + "\n" + CanonicalizedResource`
pub(super) fn sign_s3_v2(
    secret_key: &str,
    bucket: &str,
    method: &str,
    path: &str,
    date: &str,
    content_type: &str,
) -> String {
    let string_to_sign = format!("{method}\n\n{content_type}\n{date}\n/{bucket}{path}");
    let mut mac =
        Hmac::<Sha1>::new_from_slice(secret_key.as_bytes()).expect("HMAC accepts any key");
    mac.update(string_to_sign.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
}

/// Build the `Authorization` header value for an AWS Signature Version 2 request.
pub(super) fn authorization_header(
    access_key: &str,
    secret_key: &str,
    bucket: &str,
    method: &str,
    path: &str,
    date: &str,
) -> String {
    let signature = sign_s3_v2(secret_key, bucket, method, path, date, "");
    format!("AWS {access_key}:{signature}")
}

/// Percent-encode each path segment of an S3 object key, preserving `/` separators.
pub(super) fn encode_s3_object_key_path(key: &str) -> String {
    key.split('/')
        .map(|segment| urlencoding::encode(segment).into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

/// Percent-encode a single S3 query parameter value.
pub(super) fn encode_s3_query_value(value: &str) -> String {
    urlencoding::encode(value).into_owned()
}

/// Extract the text content of the first `<tag>...</tag>` element and decode
/// named and numeric XML character references once.
pub(super) fn extract_xml_value(xml: &str, tag: &str) -> Option<String> {
    let start_tag = format!("<{tag}>");
    let end_tag = format!("</{tag}>");

    let start = xml.find(&start_tag)?;
    let value_start = start + start_tag.len();
    let end = xml[value_start..].find(&end_tag)?;
    Some(decode_xml_entities(&xml[value_start..value_start + end]))
}

/// Decode XML character references without recursively decoding newly produced text.
pub(super) fn decode_xml_entities(value: &str) -> String {
    let mut decoded = String::with_capacity(value.len());
    let mut rest = value;

    while let Some(entity_start) = rest.find('&') {
        decoded.push_str(&rest[..entity_start]);
        rest = &rest[entity_start..];

        let Some(entity_end) = rest.find(';') else {
            decoded.push_str(rest);
            return decoded;
        };

        // If another `&` appears before `;`, treat the first `&` as a literal
        // so it does not swallow a valid entity later in the string.
        if rest[1..entity_end].contains('&') {
            decoded.push('&');
            rest = &rest[1..];
            continue;
        }

        let entity = &rest[..=entity_end];
        match entity {
            "&amp;" => decoded.push('&'),
            "&lt;" => decoded.push('<'),
            "&gt;" => decoded.push('>'),
            "&quot;" => decoded.push('"'),
            "&apos;" => decoded.push('\''),
            _ => match decode_numeric_entity(&rest[1..entity_end]) {
                Some(character) => decoded.push(character),
                None => decoded.push_str(entity),
            },
        }
        rest = &rest[entity_end + 1..];
    }

    decoded.push_str(rest);
    decoded
}

fn decode_numeric_entity(body: &str) -> Option<char> {
    let digits = body.strip_prefix('#')?;
    let codepoint = if let Some(hex) = digits
        .strip_prefix('x')
        .or_else(|| digits.strip_prefix('X'))
    {
        u32::from_str_radix(hex, 16).ok()?
    } else {
        digits.parse::<u32>().ok()?
    };
    char::from_u32(codepoint)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_s3_v2_matches_known_vector() {
        let sig = sign_s3_v2(
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            "johnsmith",
            "GET",
            "/photos/puppy.jpg",
            "Tue, 27 Mar 2007 19:36:42 +0000",
            "",
        );
        assert_eq!(sig, "bWq2s1WEIj+Ydj0vQ697zp+IXMU=");
        assert_eq!(
            authorization_header(
                "AKIAIOSFODNN7EXAMPLE",
                "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                "johnsmith",
                "GET",
                "/photos/puppy.jpg",
                "Tue, 27 Mar 2007 19:36:42 +0000",
            ),
            "AWS AKIAIOSFODNN7EXAMPLE:bWq2s1WEIj+Ydj0vQ697zp+IXMU="
        );
    }

    #[test]
    fn sign_s3_v2_includes_the_multipart_content_type() {
        let signature = sign_s3_v2(
            "test-key",
            "test-bucket",
            "POST",
            "/snapshots/db.bin?uploadId=abc",
            "Tue, 27 Mar 2007 19:36:42 GMT",
            "application/xml",
        );
        assert_eq!(signature, "2CuTt8hOwIh/ervH9dMdOdjkpow=");
    }

    #[test]
    fn encode_s3_object_key_path_preserves_slashes_and_encodes_segments() {
        assert_eq!(
            encode_s3_object_key_path("snapshots/my dir/a+b&c%d?e#f.bin"),
            "snapshots/my%20dir/a%2Bb%26c%25d%3Fe%23f.bin"
        );
        assert_eq!(encode_s3_object_key_path("a//b/"), "a//b/");
        assert_eq!(encode_s3_query_value("id/1+2&3"), "id%2F1%2B2%263");
    }

    #[test]
    fn decode_xml_entities_handles_stray_ampersand_and_single_pass() {
        assert_eq!(decode_xml_entities("a & b &amp; c"), "a & b & c");
        assert_eq!(decode_xml_entities("&amp;lt;"), "&lt;");
        assert_eq!(decode_xml_entities("trailing &"), "trailing &");
        assert_eq!(decode_xml_entities("&#38;#x26;&#x2f;&#39;"), "&#x26;/'");
        assert_eq!(
            decode_xml_entities("&#99999999; &unknown;"),
            "&#99999999; &unknown;"
        );
        assert_eq!(
            extract_xml_value("<ETag>&quot;abc&amp;123&quot;</ETag>", "ETag"),
            Some("\"abc&123\"".to_string())
        );
        assert_eq!(extract_xml_value("<ETag>unterminated", "ETag"), None);
    }
}
