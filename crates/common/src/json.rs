//! Selective reads of stored JSON, with validation of unselected values.

use serde::de::{Deserialize, Deserializer, Error, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::fmt;

/// Read one top-level field with the same last-key-wins and non-object
/// semantics as parsing a `Value` and calling `get`.
pub fn object_field(bytes: &[u8], key: &str) -> serde_json::Result<Option<Value>> {
    let mut input = serde_json::Deserializer::from_slice(bytes);
    match input.deserialize_map(ObjectField(Some(key))) {
        Ok(field) => {
            input.end()?;
            Ok(field)
        }
        Err(_) => {
            let mut value: Value = serde_json::from_slice(bytes)?;
            Ok(value.get_mut(key).map(Value::take))
        }
    }
}

/// Serde hook for projections that require an object but never use its
/// contents. Retry the original full decoder on error for noncanonical keys.
pub fn discard_object<'de, D: Deserializer<'de>>(input: D) -> Result<Map<String, Value>, D::Error> {
    input.deserialize_map(ObjectField(None))?;
    Ok(Map::new())
}

struct ObjectField<'a>(Option<&'a str>);

impl<'de> Visitor<'de> for ObjectField<'_> {
    type Value = Option<Value>;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        let mut field = None;
        // Borrow plain keys. Escaped keys and serde_json's special first keys
        // (e.g. a wrapped RawValue) must go through the full decoder.
        while let Some(key) = map.next_key::<&str>()? {
            if key.starts_with('$') {
                return Err(A::Error::custom("key requires full JSON decoding"));
            }
            if self.0 == Some(key) {
                field = Some(map.next_value()?);
            } else {
                map.next_value::<Discard>()?;
            }
        }
        Ok(field)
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
        ObjectField(None).visit_map(map)?;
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
            for key in ["x", "y", "absent"] {
                let expected = serde_json::from_slice::<Value>(raw)
                    .map(|value| value.get(key).cloned())
                    .map_err(|_| ());
                assert_eq!(object_field(raw, key).map_err(|_| ()), expected, "{raw:?}");
            }
        }
    }
}
