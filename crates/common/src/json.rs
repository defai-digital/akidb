//! Selective reads of stored JSON, with validation of unselected values.

use serde::de::{Deserialize, Deserializer, Error, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::fmt;

/// Read one top-level field with the same last-key-wins and non-object
/// semantics as parsing a `Value` and calling `get`.
pub fn object_field(bytes: &[u8], key: &str) -> serde_json::Result<Option<Value>> {
    let mut field = None;
    if read_fields(bytes, |k| k == key, |_, value| field = Some(value)).is_err() {
        let mut value: Value = serde_json::from_slice(bytes)?;
        return Ok(value.get_mut(key).map(Value::take));
    }
    Ok(field)
}

/// Decode the fields needed by a predicate. The caller may only rely on
/// the requested fields. Non-objects and unsupported encodings are decoded
/// in full so the predicate sees the same values as a normal JSON read.
pub fn object_for_fields(bytes: &[u8], keys: &[String]) -> serde_json::Result<Value> {
    let mut fields = Map::new();
    let decoded = read_fields(
        bytes,
        |key| keys.iter().any(|k| k == key),
        |key, value| {
            fields.insert(key.to_owned(), value);
        },
    );
    match decoded {
        Ok(()) => Ok(Value::Object(fields)),
        Err(_) => serde_json::from_slice(bytes),
    }
}

fn read_fields(
    bytes: &[u8],
    keep: impl Fn(&str) -> bool,
    store: impl FnMut(&str, Value),
) -> serde_json::Result<()> {
    let mut input = serde_json::Deserializer::from_slice(bytes);
    input.deserialize_map(ObjectFields { keep, store })?;
    input.end()
}

/// Serde hook for projections that require an object but never use its
/// contents. Retry the original full decoder on error for noncanonical keys.
pub fn discard_object<'de, D: Deserializer<'de>>(input: D) -> Result<Map<String, Value>, D::Error> {
    input.deserialize_map(discard_fields())?;
    Ok(Map::new())
}

struct ObjectFields<P, F> {
    keep: P,
    store: F,
}

// Borrow ordinary keys. An escaped key needs an owned string, but should
// not force a second parse of the whole record.
#[derive(serde::Deserialize)]
struct JsonKey<'a>(#[serde(borrow)] Cow<'a, str>);

fn discard_fields() -> impl for<'de> Visitor<'de, Value = ()> {
    ObjectFields {
        keep: |_: &str| false,
        store: |_: &str, _| (),
    }
}

impl<'de, P: Fn(&str) -> bool, F: FnMut(&str, Value)> Visitor<'de> for ObjectFields<P, F> {
    type Value = ();

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(mut self, mut map: A) -> Result<Self::Value, A::Error> {
        while let Some(JsonKey(name)) = map.next_key::<JsonKey<'_>>()? {
            let key = name.as_ref();
            // A serde_json wrapper (e.g. RawValue) can change the meaning
            // of the whole object. Ordinary dollar-prefixed keys are data.
            if key.starts_with("$serde_json::") {
                return Err(A::Error::custom("key requires full JSON decoding"));
            }
            if (self.keep)(key) {
                (self.store)(key, map.next_value()?);
            } else {
                map.next_value::<Discard>()?;
            }
        }
        Ok(())
    }
}

// IgnoredAny skips validation of numbers, string bytes and nesting depth.
// Use deserialize_any recursively to enforce the usual JSON parser limits.
struct Discard;

impl<'de> Deserialize<'de> for Discard {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        input.deserialize_any(Discard)
    }
}

impl<'de> Visitor<'de> for Discard {
    type Value = Self;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_bool<E>(self, _: bool) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_i64<E>(self, _: i64) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_u64<E>(self, _: u64) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_f64<E>(self, _: f64) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_str<E>(self, _: &str) -> Result<Self, E> {
        Ok(self)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self, A::Error> {
        while seq.next_element::<Discard>()?.is_some() {}
        Ok(self)
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self, A::Error> {
        discard_fields().visit_map(map)?;
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn field_matches_full_json_including_unselected_values() {
        let deep = format!(r#"{{"x":1,"y":{}0{}}}"#, "[".repeat(130), "]".repeat(130));
        let cases: &[&[u8]] = &[
            b"null",
            b"42",
            br#"[{"x":0}]"#,
            b"{}",
            br#"{"x":null}"#,
            br#"{"x":true,"x":{"z":[2.1,false,null]}}"#,
            br#"{"x":false,"\u0078":3,"ignore":[-1,0,4.21e-6,"a\nb"]}"#,
            br#"{"$serde_json::private::RawValue":"{\"x\":1}"}"#,
            br#"{"x":1,"y":{"$serde_json::private::RawValue":"invalid"}}"#,
            br#"{"x":1,"y":"\ud800"}"#,
            br#"{"x":1,"y":1e999}"#,
            br#"{"x":1}{}"#,
            b"{\"x\":1,\"y\":\"\xff\"}",
            b"{\"x\":1,\"\xff\":0}",
            deep.as_bytes(),
        ];
        for &raw in cases {
            let full = serde_json::from_slice::<Value>(raw);
            let fields = object_for_fields(raw, &["x".into(), "absent".into()]);
            assert_eq!(fields.is_ok(), full.is_ok(), "{raw:?}");
            if let (Ok(full), Ok(fields)) = (full, fields) {
                for key in ["x", "absent"] {
                    assert_eq!(fields.get(key), full.get(key), "{raw:?}");
                }
            }
            for key in ["x", "y", "absent"] {
                let expected = serde_json::from_slice::<Value>(raw)
                    .map(|value| value.get(key).cloned())
                    .map_err(|_| ());
                assert_eq!(object_field(raw, key).map_err(|_| ()), expected, "{raw:?}");
            }
        }
    }

    #[test]
    fn projected_fields_validate_the_whole_object_and_keep_the_last_value() {
        let raw = br#"{"a":1,"b":[{"v":true}],"c":false,"a":null,"skip":{"a":2}}"#;
        assert_eq!(
            object_for_fields(raw, &["a".into(), "b".into()]).unwrap(),
            serde_json::json!({"a":null, "b":[{"v":true}]})
        );
        assert!(object_for_fields(br#"{"skip":[1e999]}"#, &[]).is_err());
        assert!(object_for_fields(br#"{"a":true}null"#, &["a".into()]).is_err());
    }

    #[test]
    fn escaped_and_dollar_keys_keep_projection_and_wrapper_semantics() {
        let raw = br#"{"$flag":1,"x":0,"\u0078":2,"omit":true}"#;
        let selected = object_for_fields(raw, &["x".into(), "$flag".into()]).unwrap();
        assert_eq!(selected, serde_json::json!({"$flag":1,"x":2}));
        let wrapped = br#"{"\u0024serde_json::private::RawValue":"{\"x\":3}"}"#;
        let full: Value = serde_json::from_slice(wrapped).unwrap();
        assert_eq!(object_field(wrapped, "x").unwrap(), full.get("x").cloned());
        assert_eq!(object_for_fields(wrapped, &["x".into()]).unwrap(), full);
    }
}
