//! Shared S3 Signature V2 signing, path/query encoding, and XML entity utilities
//! for snapshot storage backends, multipart uploads, and orphan cleanup.

use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use sha1::Sha1;

/// Format the current UTC timestamp in the RFC 2616 GMT format expected by S3 `Date` headers.
pub(super) fn http_gmt_date() -> String {
    chrono::Utc::now()
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string()
}

/// Sign an S3 request using AWS Signature Version 2 (HMAC-SHA1).
///
/// String-to-sign format:
/// `HTTP-Verb + "\n" + Content-MD5 + "\n" + Content-Type + "\n" + Date + "\n" + CanonicalizedResource`
pub(super) fn sign_v2_request(
    secret_key: &str,
    method: &str,
    content_type: &str,
    bucket: &str,
    path: &str,
    date: &str,
) -> String {
    let string_to_sign = format!("{method}\n\n{content_type}\n{date}\n/{bucket}{path}");
    let mut mac = Hmac::<Sha1>::new_from_slice(secret_key.as_bytes())
        .expect("HMAC-SHA1 accepts keys of any length");
    mac.update(string_to_sign.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
}

/// Percent-encode an S3 object key segment-by-segment while preserving `/` separators.
pub(super) fn encode_s3_object_key_path(key: &str) -> String {
    key.split('/')
        .map(|segment| urlencoding::encode(segment).into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

/// Percent-encode an S3 query parameter value.
pub(super) fn encode_s3_query_value(value: &str) -> String {
    urlencoding::encode(value).into_owned()
}

/// Extract the text contents of the first `<tag>...</tag>` element and decode XML entities.
pub(super) fn extract_xml_value(xml: &str, tag: &str) -> Option<String> {
    let start_tag = format!("<{tag}>");
    let end_tag = format!("</{tag}>");

    let start = xml.find(&start_tag)?;
    let value_start = start + start_tag.len();
    let end = xml[value_start..].find(&end_tag)?;
    Some(decode_xml_entities(&xml[value_start..value_start + end]))
}

/// Decode named and numeric XML character entities in a single pass without
/// recursively decoding newly produced text.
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

        // If another '&' appears before ';', this '&' is literal (e.g. "AT&T &amp;").
        if let Some(next_amp) = rest[1..entity_end].find('&') {
            decoded.push_str(&rest[..1 + next_amp]);
            rest = &rest[1 + next_amp..];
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
                Some(ch) => decoded.push(ch),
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
    fn sign_v2_request_matches_known_hmac_sha1_vectors() {
        let date = "Tue, 27 Mar 2007 19:36:42 GMT";
        // Bucket-level list request with empty path and empty content type.
        let list_sig = sign_v2_request("secret-key", "GET", "", "my-bucket", "", date);
        let uploads_sig = sign_v2_request("secret-key", "GET", "", "my-bucket", "?uploads", date);
        let complete_sig = sign_v2_request(
            "secret-key",
            "POST",
            "application/xml",
            "my-bucket",
            "/snap/data.bin?uploadId=u1",
            date,
        );
        let complete_without_ct = sign_v2_request(
            "secret-key",
            "POST",
            "",
            "my-bucket",
            "/snap/data.bin?uploadId=u1",
            date,
        );

        let expected = |s: &str| {
            let mut mac = Hmac::<Sha1>::new_from_slice(b"secret-key").unwrap();
            mac.update(s.as_bytes());
            base64::engine::general_purpose::STANDARD.encode(mac.finalize().into_bytes())
        };

        assert_eq!(list_sig, expected(&format!("GET\n\n\n{date}\n/my-bucket")));
        assert_eq!(
            uploads_sig,
            expected(&format!("GET\n\n\n{date}\n/my-bucket?uploads"))
        );
        assert_eq!(
            complete_sig,
            expected(&format!(
                "POST\n\napplication/xml\n{date}\n/my-bucket/snap/data.bin?uploadId=u1"
            ))
        );
        assert_ne!(complete_sig, complete_without_ct);
    }

    #[test]
    fn decode_xml_entities_handles_single_pass_numeric_and_raw_ampersands() {
        assert_eq!(decode_xml_entities("&amp;lt;"), "&lt;");
        assert_eq!(
            decode_xml_entities("a&amp;b &lt;c&gt; &quot;d&quot; &apos;e&apos;"),
            "a&b <c> \"d\" 'e'"
        );
        assert_eq!(decode_xml_entities("&#38;&#x26;&#X2f;&#39;"), "&&/'");
        assert_eq!(decode_xml_entities("AT&T &amp; Co"), "AT&T & Co");
        assert_eq!(
            decode_xml_entities("bad &#99999999; &unknown;"),
            "bad &#99999999; &unknown;"
        );
        assert_eq!(
            decode_xml_entities("unterminated &amp"),
            "unterminated &amp"
        );
    }

    #[test]
    fn extract_xml_value_decodes_entities_and_handles_missing_tags() {
        let xml = "<Resp><UploadId>id&amp;1</UploadId><ETag>&quot;abc&quot;</ETag></Resp>";
        assert_eq!(extract_xml_value(xml, "UploadId").as_deref(), Some("id&1"));
        assert_eq!(extract_xml_value(xml, "ETag").as_deref(), Some("\"abc\""));
        assert_eq!(extract_xml_value(xml, "Missing"), None);
    }
}
