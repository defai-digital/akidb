//! Metadata filter evaluation for search.
//!
//! `SearchRequest` carries two optional, previously-unwired filters:
//! - `tag_filter` — a typed, recursive `TagFilter` (AND / OR / NOT / condition)
//!   evaluated against a vector's stored metadata JSON.
//! - `filter` — a legacy JSON object treated as a key/value subset match.
//!
//! This module turns those proto inputs into a single [`MetadataFilter`] whose
//! [`MetadataFilter::matches`] runs against the metadata JSON of a candidate
//! vector. The evaluation is pure (no storage access) so it is unit-testable in
//! isolation; the search handler is responsible for loading each candidate's
//! metadata and calling `matches`.

use std::cmp::Ordering;

use serde_json::Value;

use crate::proto::{
    tag_filter::FilterType, tag_value::Value as TagVal, TagCondition, TagFilter, TagOperator,
};

/// A compiled, evaluable metadata filter built from a `SearchRequest`.
#[derive(Debug, Clone)]
pub struct MetadataFilter {
    /// Legacy JSON-object subset match (every key/value must be present & equal).
    legacy: Option<serde_json::Map<String, Value>>,
    /// Typed recursive tag filter.
    tag: Option<TagFilter>,
    /// Optional conjunction of two fully compiled filters (workspace ACL AND user filter).
    extra: Option<Box<(MetadataFilter, MetadataFilter)>>,
    /// Workspace scope: missing/`null` metadata is treated as workspace `"default"`.
    workspace_scope: Option<String>,
    /// Top-level inputs to the root predicate. Wide filters use full decoding.
    fields: Option<Vec<String>>,
}

// Bound both the per-key comparisons and the extra storage for a filter.
const MAX_PROJECTED_FIELDS: usize = 8;

fn include_field(fields: &mut Option<Vec<String>>, key: &str) {
    let Some(keys) = fields else { return };
    if keys.iter().any(|k| k == key) {
        return;
    }
    if keys.len() == MAX_PROJECTED_FIELDS {
        *fields = None;
    } else {
        keys.push(key.to_owned());
    }
}

impl MetadataFilter {
    /// Logical AND of two compiled filters (both must match).
    pub fn and(mut left: Self, mut right: Self) -> Self {
        // Only the root decodes bytes. Children evaluate the same JSON value.
        let fields = left
            .fields
            .take()
            .zip(right.fields.take())
            .and_then(|(mut a, b)| {
                if a.len() + b.len() > MAX_PROJECTED_FIELDS {
                    return None;
                }
                a.extend(b);
                Some(a)
            });
        Self {
            legacy: None,
            tag: None,
            extra: Some(Box::new((left, right))),
            workspace_scope: None,
            fields,
        }
    }

    /// Filter that enforces workspace ACL with legacy-default semantics.
    pub fn workspace_scope(workspace_id: impl Into<String>) -> Self {
        Self {
            legacy: None,
            tag: None,
            extra: None,
            workspace_scope: Some(workspace_id.into()),
            fields: Some(vec![crate::acl::WORKSPACE_KEY.to_owned()]),
        }
    }

    /// Build a filter from the raw `SearchRequest` inputs.
    ///
    /// Returns `Ok(None)` when neither input is present (no filtering). Returns
    /// `Err` if the legacy `filter` bytes are non-empty but are not a JSON
    /// object, so the caller can reject the request rather than silently
    /// ignoring a malformed filter.
    pub fn build(
        filter_bytes: &[u8],
        tag_filter: Option<TagFilter>,
    ) -> Result<Option<Self>, String> {
        let legacy = if filter_bytes.is_empty() {
            None
        } else {
            let parsed: Value = serde_json::from_slice(filter_bytes)
                .map_err(|e| format!("legacy `filter` is not valid JSON: {e}"))?;
            match parsed {
                Value::Object(map) => Some(map),
                _ => return Err("legacy `filter` must be a JSON object".to_string()),
            }
        };

        // An empty tag filter (no `filter_type`) is treated as "no tag filter".
        let tag = tag_filter.filter(|t| t.filter_type.is_some());
        let mut fields = Some(Vec::new());
        if let Some(legacy) = &legacy {
            for key in legacy.keys().take(MAX_PROJECTED_FIELDS + 1) {
                include_field(&mut fields, key);
            }
        }
        if let Some(tag) = &tag {
            validate_tag_filter(tag, &mut fields)?;
        }

        if legacy.is_none() && tag.is_none() {
            Ok(None)
        } else {
            Ok(Some(Self {
                legacy,
                tag,
                extra: None,
                workspace_scope: None,
                fields,
            }))
        }
    }

    /// Evaluate a live mapping without materializing unrelated JSON fields.
    /// Invalid metadata never matches.
    pub(crate) fn matches_bytes(&self, raw: &[u8]) -> bool {
        if raw.is_empty() {
            return self.matches(&Value::Null);
        }
        if let Self {
            workspace_scope: Some(workspace),
            legacy: None,
            tag: None,
            extra: None,
            ..
        } = self
        {
            return akidb_common::json::object_field(raw, crate::acl::WORKSPACE_KEY)
                .is_ok_and(|field| crate::acl::workspace_matches(field.as_ref(), workspace));
        }
        // Compact objects such as a workspace and a flag often contain
        // only the requested fields. Comparing each key then costs more
        // than decoding the entire object.
        let decoded = match &self.fields {
            Some(keys) if keys.len() <= 1 || raw.len() >= 64 => {
                akidb_common::json::object_for_fields(raw, keys)
            }
            _ => serde_json::from_slice(raw),
        };
        decoded.is_ok_and(|value| self.matches(&value))
    }

    /// Whether `metadata` (a candidate vector's stored metadata JSON) satisfies
    /// the filter. Both the legacy and tag filters must pass when present.
    pub fn matches(&self, metadata: &Value) -> bool {
        if let Some((left, right)) = self.extra.as_deref() {
            return left.matches(metadata) && right.matches(metadata);
        }
        if let Some(ws) = &self.workspace_scope {
            if !crate::acl::metadata_in_workspace(metadata, ws) {
                return false;
            }
        }
        if let Some(legacy) = &self.legacy {
            if !legacy.iter().all(|(k, expected)| {
                metadata
                    .get(k)
                    .is_some_and(|actual| value_subset_matches(expected, actual))
            }) {
                return false;
            }
        }
        if let Some(tag) = &self.tag {
            if !tag_filter_matches(metadata, tag) {
                return false;
            }
        }
        true
    }
}

fn validate_tag_filter(filter: &TagFilter, fields: &mut Option<Vec<String>>) -> Result<(), String> {
    match filter.filter_type.as_ref() {
        Some(FilterType::And(and)) => and
            .filters
            .iter()
            .try_for_each(|f| validate_tag_filter(f, fields)),
        Some(FilterType::Or(or)) => or
            .filters
            .iter()
            .try_for_each(|f| validate_tag_filter(f, fields)),
        Some(FilterType::Not(not)) => not
            .filter
            .as_deref()
            .map(|f| validate_tag_filter(f, fields))
            .unwrap_or(Ok(())),
        Some(FilterType::Condition(cond)) => {
            TagOperator::try_from(cond.op)
                .map_err(|_| format!("unknown tag operator: {}", cond.op))?;
            // metadata_field prefers a literal dotted key (including null)
            // over nested lookup. Keep both inputs to that decision.
            include_field(fields, &cond.key);
            if let Some((root, _)) = cond.key.split_once('.') {
                include_field(fields, root);
            }
            Ok(())
        }
        None => Ok(()),
    }
}

fn value_subset_matches(expected: &Value, actual: &Value) -> bool {
    match (expected, actual) {
        (Value::Object(expected), Value::Object(actual)) => {
            expected.iter().all(|(key, expected)| {
                actual
                    .get(key)
                    .is_some_and(|actual| value_subset_matches(expected, actual))
            })
        }
        _ => actual == expected,
    }
}

/// Recursively evaluate a typed `TagFilter` against metadata JSON.
pub fn tag_filter_matches(metadata: &Value, filter: &TagFilter) -> bool {
    match filter.filter_type.as_ref() {
        // Empty AND is vacuously true; empty OR is false (standard semantics).
        Some(FilterType::And(and)) => and.filters.iter().all(|f| tag_filter_matches(metadata, f)),
        Some(FilterType::Or(or)) => or.filters.iter().any(|f| tag_filter_matches(metadata, f)),
        Some(FilterType::Not(not)) => not
            .filter
            .as_ref()
            .is_none_or(|f| !tag_filter_matches(metadata, f)),
        Some(FilterType::Condition(cond)) => condition_matches(metadata, cond),
        None => true,
    }
}

/// Collect required text equalities that SQL can apply before limiting candidates.
/// Only conjunctions allow a supported leaf to be applied independently.
pub(crate) fn required_sql_text_tags(filter: &TagFilter) -> Vec<(&str, &str)> {
    fn collect<'a>(filter: &'a TagFilter, tags: &mut Vec<(&'a str, &'a str)>) {
        // Bound additional SQL parameters for arbitrarily wide tag filters.
        if tags.len() >= 16 {
            return;
        }
        match filter.filter_type.as_ref() {
            Some(FilterType::And(and)) => {
                for child in &and.filters {
                    collect(child, tags);
                }
            }
            Some(FilterType::Condition(condition))
                if condition.op == TagOperator::TagOpEq as i32
                    && !condition.key.is_empty()
                    && condition
                        .key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_') =>
            {
                if let Some(TagVal::Text(text)) =
                    condition.value.as_ref().and_then(|v| v.value.as_ref())
                {
                    if !text.contains('\0') {
                        tags.push((&condition.key, text));
                    }
                }
            }
            _ => {}
        }
    }

    let mut tags = Vec::new();
    collect(filter, &mut tags);
    tags
}

fn condition_matches(metadata: &Value, cond: &TagCondition) -> bool {
    let Ok(op) = TagOperator::try_from(cond.op) else {
        return false;
    };
    let field = metadata_field(metadata, &cond.key);

    // EXISTS only checks presence of a non-null value.
    if op == TagOperator::TagOpExists {
        return field.is_some_and(|v| !v.is_null());
    }

    let Some(field) = field else { return false };
    if field.is_null() {
        return false;
    }
    let Some(value) = cond.value.as_ref().and_then(|v| v.value.as_ref()) else {
        return false;
    };

    match op {
        TagOperator::TagOpEq => value_equals(field, value),
        TagOperator::TagOpGt => compare(field, value) == Some(Ordering::Greater),
        TagOperator::TagOpLt => compare(field, value) == Some(Ordering::Less),
        TagOperator::TagOpGte => {
            matches!(
                compare(field, value),
                Some(Ordering::Greater | Ordering::Equal)
            )
        }
        TagOperator::TagOpLte => {
            matches!(
                compare(field, value),
                Some(Ordering::Less | Ordering::Equal)
            )
        }
        TagOperator::TagOpContains => value_contains(field, value),
        TagOperator::TagOpExists => true, // handled above
    }
}

fn metadata_field<'a>(metadata: &'a Value, key: &str) -> Option<&'a Value> {
    if let Some(value) = metadata.get(key) {
        return Some(value);
    }

    let mut current = metadata;
    for part in key.split('.') {
        if part.is_empty() {
            return None;
        }
        current = current.get(part)?;
    }
    Some(current)
}

/// Equality between a metadata JSON value and a proto tag value.
fn value_equals(field: &Value, value: &TagVal) -> bool {
    match value {
        TagVal::Text(s) => field.as_str() == Some(s.as_str()),
        TagVal::Number(n) => field.as_f64() == Some(*n),
        TagVal::Boolean(b) => field.as_bool() == Some(*b),
        TagVal::TextList(list) => {
            // Set equality between a JSON string array and the text list.
            let Some(arr) = field.as_array() else {
                return false;
            };
            let field_set: Option<Vec<&str>> = arr.iter().map(|v| v.as_str()).collect();
            let Some(mut field_set) = field_set else {
                return false;
            };
            let mut want: Vec<&str> = list.values.iter().map(|s| s.as_str()).collect();
            field_set.sort_unstable();
            field_set.dedup();
            want.sort_unstable();
            want.dedup();
            field_set == want
        }
    }
}

/// Ordering of a metadata JSON value against a proto tag value, when comparable.
/// Numbers compare numerically; strings lexicographically; anything else is
/// incomparable (`None`).
fn compare(field: &Value, value: &TagVal) -> Option<Ordering> {
    match value {
        TagVal::Number(n) => field.as_f64().and_then(|f| f.partial_cmp(n)),
        TagVal::Text(s) => field.as_str().map(|f| f.cmp(s.as_str())),
        _ => None,
    }
}

/// CONTAINS semantics:
/// - string field + text value: substring match.
/// - string field + text list: matches if any listed string is a substring.
/// - array field + scalar value: membership.
/// - array field + text list: non-empty intersection.
fn value_contains(field: &Value, value: &TagVal) -> bool {
    if let Some(s) = field.as_str() {
        return match value {
            TagVal::Text(needle) => s.contains(needle.as_str()),
            TagVal::TextList(list) => list.values.iter().any(|needle| s.contains(needle.as_str())),
            _ => false,
        };
    }
    if let Some(arr) = field.as_array() {
        return match value {
            TagVal::TextList(list) => arr
                .iter()
                .filter_map(|v| v.as_str())
                .any(|e| list.values.iter().any(|s| s == e)),
            scalar => arr.iter().any(|e| value_equals(e, scalar)),
        };
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::{AndFilter, NotFilter, OrFilter, TagValue, TextList};
    use serde_json::json;

    fn cond(key: &str, op: TagOperator, value: TagVal) -> TagFilter {
        TagFilter {
            filter_type: Some(FilterType::Condition(TagCondition {
                key: key.to_string(),
                value: Some(TagValue { value: Some(value) }),
                op: op as i32,
            })),
        }
    }

    fn text(s: &str) -> TagVal {
        TagVal::Text(s.to_string())
    }

    #[test]
    fn sql_text_tags_only_take_required_simple_equalities() {
        let filter = TagFilter {
            filter_type: Some(FilterType::And(AndFilter {
                filters: vec![
                    cond("status", TagOperator::TagOpEq, text("open")),
                    cond("nested.key", TagOperator::TagOpEq, text("literal")),
                    cond("skip_nul", TagOperator::TagOpEq, text("a\0b")),
                    cond("version", TagOperator::TagOpEq, TagVal::Number(1.0)),
                    TagFilter {
                        filter_type: Some(FilterType::Or(OrFilter {
                            filters: vec![cond("kind", TagOperator::TagOpEq, text("doc"))],
                        })),
                    },
                    TagFilter {
                        filter_type: Some(FilterType::Not(Box::new(NotFilter {
                            filter: Some(Box::new(cond(
                                "hidden",
                                TagOperator::TagOpEq,
                                text("yes"),
                            ))),
                        }))),
                    },
                ],
            })),
        };
        assert_eq!(required_sql_text_tags(&filter), [("status", "open")]);
    }

    #[test]
    fn test_eq_text_number_bool() {
        let meta = json!({"category": "docs", "size": 12.0, "public": true});
        assert!(tag_filter_matches(
            &meta,
            &cond("category", TagOperator::TagOpEq, text("docs"))
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond("category", TagOperator::TagOpEq, text("code"))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("size", TagOperator::TagOpEq, TagVal::Number(12.0))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("public", TagOperator::TagOpEq, TagVal::Boolean(true))
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond("public", TagOperator::TagOpEq, TagVal::Boolean(false))
        ));
    }

    #[test]
    fn test_eq_missing_key_is_false() {
        let meta = json!({"a": 1});
        assert!(!tag_filter_matches(
            &meta,
            &cond("b", TagOperator::TagOpEq, text("x"))
        ));
    }

    #[test]
    fn test_exists() {
        let meta = json!({"present": "v", "nullish": null});
        assert!(tag_filter_matches(
            &meta,
            &cond("present", TagOperator::TagOpExists, text(""))
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond("nullish", TagOperator::TagOpExists, text(""))
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond("absent", TagOperator::TagOpExists, text(""))
        ));
    }

    #[test]
    fn test_tag_filter_matches_nested_dotted_paths() {
        let meta = json!({
            "contract": {
                "customer": "HGC",
                "year": 2025,
                "tags": ["enterprise", "renewal"]
            }
        });

        assert!(tag_filter_matches(
            &meta,
            &cond("contract.customer", TagOperator::TagOpEq, text("HGC"))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond(
                "contract.year",
                TagOperator::TagOpGte,
                TagVal::Number(2025.0)
            )
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("contract.tags", TagOperator::TagOpContains, text("renewal"))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("contract.year", TagOperator::TagOpExists, text(""))
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond("contract.amount", TagOperator::TagOpExists, text(""))
        ));
    }

    #[test]
    fn test_tag_filter_prefers_literal_dotted_key_over_path() {
        let meta = json!({
            "contract.year": 2026,
            "contract": {
                "year": 2025
            }
        });

        assert!(tag_filter_matches(
            &meta,
            &cond(
                "contract.year",
                TagOperator::TagOpEq,
                TagVal::Number(2026.0)
            )
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond(
                "contract.year",
                TagOperator::TagOpEq,
                TagVal::Number(2025.0)
            )
        ));
    }

    #[test]
    fn test_numeric_ordering() {
        let meta = json!({"score": 50.0});
        assert!(tag_filter_matches(
            &meta,
            &cond("score", TagOperator::TagOpGt, TagVal::Number(40.0))
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond("score", TagOperator::TagOpGt, TagVal::Number(50.0))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("score", TagOperator::TagOpGte, TagVal::Number(50.0))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("score", TagOperator::TagOpLt, TagVal::Number(60.0))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("score", TagOperator::TagOpLte, TagVal::Number(50.0))
        ));
    }

    #[test]
    fn test_text_ordering() {
        let meta = json!({"name": "m"});
        assert!(tag_filter_matches(
            &meta,
            &cond("name", TagOperator::TagOpGt, text("a"))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("name", TagOperator::TagOpLt, text("z"))
        ));
    }

    #[test]
    fn test_contains_string_and_array() {
        let meta = json!({"path": "src/main.rs", "tags": ["rust", "cli"]});
        assert!(tag_filter_matches(
            &meta,
            &cond("path", TagOperator::TagOpContains, text("main"))
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond("path", TagOperator::TagOpContains, text("python"))
        ));
        assert!(tag_filter_matches(
            &meta,
            &cond("tags", TagOperator::TagOpContains, text("rust"))
        ));
        assert!(!tag_filter_matches(
            &meta,
            &cond("tags", TagOperator::TagOpContains, text("go"))
        ));
    }

    #[test]
    fn test_contains_text_list_intersection() {
        let meta = json!({"tags": ["rust", "cli"]});
        let any_of = TagVal::TextList(TextList {
            values: vec!["go".into(), "cli".into()],
        });
        assert!(tag_filter_matches(
            &meta,
            &cond("tags", TagOperator::TagOpContains, any_of)
        ));
        let none_of = TagVal::TextList(TextList {
            values: vec!["go".into(), "python".into()],
        });
        assert!(!tag_filter_matches(
            &meta,
            &cond("tags", TagOperator::TagOpContains, none_of)
        ));
    }

    #[test]
    fn test_eq_text_list_set_equality() {
        let meta = json!({"tags": ["b", "a"]});
        let same = TagVal::TextList(TextList {
            values: vec!["a".into(), "b".into()],
        });
        assert!(tag_filter_matches(
            &meta,
            &cond("tags", TagOperator::TagOpEq, same)
        ));
        let diff = TagVal::TextList(TextList {
            values: vec!["a".into()],
        });
        assert!(!tag_filter_matches(
            &meta,
            &cond("tags", TagOperator::TagOpEq, diff)
        ));
    }

    #[test]
    fn test_eq_text_list_ignores_duplicates_as_set_equality() {
        let meta = json!({"tags": ["rust", "rust", "cli"]});
        let same_set = TagVal::TextList(TextList {
            values: vec!["cli".into(), "rust".into(), "cli".into()],
        });

        assert!(
            tag_filter_matches(&meta, &cond("tags", TagOperator::TagOpEq, same_set)),
            "TextList equality is documented as set equality, so duplicates should not matter"
        );
    }

    #[test]
    fn test_and_or_not() {
        let meta = json!({"category": "docs", "score": 80.0});
        let c_docs = cond("category", TagOperator::TagOpEq, text("docs"));
        let c_high = cond("score", TagOperator::TagOpGte, TagVal::Number(70.0));
        let c_code = cond("category", TagOperator::TagOpEq, text("code"));

        let and = TagFilter {
            filter_type: Some(FilterType::And(AndFilter {
                filters: vec![c_docs.clone(), c_high.clone()],
            })),
        };
        assert!(tag_filter_matches(&meta, &and));

        let or = TagFilter {
            filter_type: Some(FilterType::Or(OrFilter {
                filters: vec![c_code.clone(), c_high.clone()],
            })),
        };
        assert!(tag_filter_matches(&meta, &or));

        let not = TagFilter {
            filter_type: Some(FilterType::Not(Box::new(NotFilter {
                filter: Some(Box::new(c_code)),
            }))),
        };
        assert!(tag_filter_matches(&meta, &not));
    }

    #[test]
    fn test_empty_and_is_true_empty_or_is_false() {
        let meta = json!({"a": 1});
        let and = TagFilter {
            filter_type: Some(FilterType::And(AndFilter { filters: vec![] })),
        };
        let or = TagFilter {
            filter_type: Some(FilterType::Or(OrFilter { filters: vec![] })),
        };
        assert!(tag_filter_matches(&meta, &and));
        assert!(!tag_filter_matches(&meta, &or));
    }

    #[test]
    fn test_build_none_when_no_filters() {
        assert!(MetadataFilter::build(&[], None).unwrap().is_none());
        let empty_tag = TagFilter { filter_type: None };
        assert!(MetadataFilter::build(&[], Some(empty_tag))
            .unwrap()
            .is_none());
    }

    #[test]
    fn byte_filters_preserve_workspace_and_user_constraints() {
        let cases: &[&[u8]] = &[
            b"",
            b"null",
            b"42",
            b"[]",
            b"{}",
            br#"{"workspace_id":null}"#,
            br#"{"workspace_id":false}"#,
            br#"{"workspace_id":["default"]}"#,
            br#"{"workspace_id":"hidden","workspace_id":"default"}"#,
            br#"{"workspace_id":"default","\u0077orkspace_id":"hidden","tier":1}"#,
            br#"{"workspace_id":"hidden","tier":2,"other":{"workspace_id":"default"}}"#,
            br#"{"$serde_json::private::RawValue":"{\"workspace_id\":\"hidden\"}"}"#,
            br#"{"workspace_id":"default","bad":1e999}"#,
            br#"{"workspace_id":"hidden"} trailing"#,
            b"{\"workspace_id\":\"default\",\"bad\":\"\xff\"}",
        ];
        for workspace in ["default", "hidden"] {
            let scope = MetadataFilter::workspace_scope(workspace);
            let user = MetadataFilter::build(br#"{"tier":1}"#, None)
                .unwrap()
                .unwrap();
            let combined = MetadataFilter::and(user.clone(), scope.clone());
            for filter in [scope, combined, user] {
                for &raw in cases {
                    let decoded = if raw.is_empty() {
                        Some(Value::Null)
                    } else {
                        serde_json::from_slice(raw).ok()
                    };
                    assert_eq!(
                        filter.matches_bytes(raw),
                        decoded.is_some_and(|v| filter.matches(&v)),
                        "{raw:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn projected_filters_match_full_json_for_nested_tags_and_scoped_subsets() {
        let denied = cond("policy.deny", TagOperator::TagOpExists, text(""));
        let choices = vec![
            cond("room.zone", TagOperator::TagOpEq, text("public")),
            cond("room..zone", TagOperator::TagOpEq, text("public")),
        ];
        let tag = TagFilter {
            filter_type: Some(FilterType::And(AndFilter {
                filters: vec![
                    TagFilter {
                        filter_type: Some(FilterType::Or(OrFilter { filters: choices })),
                    },
                    TagFilter {
                        filter_type: Some(FilterType::Not(Box::new(NotFilter {
                            filter: Some(Box::new(denied)),
                        }))),
                    },
                ],
            })),
        };
        let user = MetadataFilter::build(br#"{"meta":{"ids":[1,2]}}"#, Some(tag))
            .unwrap()
            .unwrap();
        let filter = MetadataFilter::and(user, MetadataFilter::workspace_scope("default"));
        assert!(filter.fields.is_some());
        let prefix = r#"{"meta":{"ids":[1,2],"extra":true},"room":{"zone":"public"}"#;
        for (suffix, expected) in [
            ("}", true),
            (r#","room.zone":null}"#, false),
            (r#","room.zone":"private","room..zone":"public"}"#, true),
            (r#","room":{"zone":"private"}}"#, false),
            (r#","policy":{"deny":false}}"#, false),
            (r#","policy":{"deny":false},"policy.deny":null}"#, true),
            (r#","policy.deny":1}"#, false),
            (r#","meta":{"ids":[2,1]}}"#, false),
            (r#","workspace_id":"other","workspace_id":null}"#, true),
            (r#","workspace_id":null,"workspace_id":"other"}"#, false),
            (r#","workspace_id":false}"#, false),
            (r#","\u0077orkspace_id":"other"}"#, false),
            (r#","$key":1,"workspace_id":"other"}"#, false),
            (r#","unrelated":[1e999]}"#, false),
            ("} trailing", false),
        ] {
            let raw = format!("{prefix}{suffix}");
            let full = serde_json::from_str(&raw).is_ok_and(|v| filter.matches(&v));
            assert_eq!(full, expected, "{raw}");
            assert_eq!(filter.matches_bytes(raw.as_bytes()), full, "{raw}");
        }
    }

    #[test]
    fn wide_filters_keep_all_predicates_and_validate_late_operators() {
        let mut conditions: Vec<_> = (0..=MAX_PROJECTED_FIELDS)
            .map(|i| cond(&format!("key{i}"), TagOperator::TagOpExists, text("")))
            .collect();
        let conjunction = |filters| TagFilter {
            filter_type: Some(FilterType::And(AndFilter { filters })),
        };
        let user = MetadataFilter::build(b"", Some(conjunction(conditions.clone())))
            .unwrap()
            .unwrap();
        let filter = MetadataFilter::and(MetadataFilter::workspace_scope("team"), user);
        assert!(filter.fields.is_none());
        let mut row = json!({"workspace_id":"team"});
        for i in 0..MAX_PROJECTED_FIELDS {
            row[format!("key{i}")] = json!(true);
        }
        assert!(!filter.matches_bytes(&serde_json::to_vec(&row).unwrap()));
        row[format!("key{MAX_PROJECTED_FIELDS}")] = json!(true);
        assert!(filter.matches_bytes(&serde_json::to_vec(&row).unwrap()));
        row["workspace_id"] = json!("other");
        assert!(!filter.matches_bytes(&serde_json::to_vec(&row).unwrap()));
        conditions.push(TagFilter {
            filter_type: Some(FilterType::Condition(TagCondition {
                op: i32::MAX,
                ..Default::default()
            })),
        });
        assert!(MetadataFilter::build(b"", Some(conjunction(conditions))).is_err());
    }

    #[test]
    fn test_build_legacy_subset_match() {
        let bytes = br#"{"category":"docs","lang":"rust"}"#;
        let mf = MetadataFilter::build(bytes, None).unwrap().unwrap();
        assert!(mf.matches(&json!({"category":"docs","lang":"rust","extra":1})));
        assert!(!mf.matches(&json!({"category":"docs"})));
        assert!(!mf.matches(&json!({"category":"code","lang":"rust"})));
    }

    #[test]
    fn test_build_legacy_nested_subset_match() {
        let bytes = br#"{"contract":{"year":2025}}"#;
        let mf = MetadataFilter::build(bytes, None).unwrap().unwrap();

        assert!(mf.matches(&json!({
            "contract": {
                "customer": "HGC",
                "year": 2025,
                "amount": 1200
            },
            "tenant": "defai"
        })));
        assert!(!mf.matches(&json!({
            "contract": {
                "customer": "HGC",
                "year": 2024,
                "amount": 1200
            }
        })));
    }

    #[test]
    fn test_build_malformed_legacy_filter_errors() {
        assert!(MetadataFilter::build(b"not json", None).is_err());
        assert!(MetadataFilter::build(b"[1,2,3]", None).is_err());
    }

    #[test]
    fn test_build_combines_legacy_and_tag() {
        let bytes = br#"{"lang":"rust"}"#;
        let tag = cond("score", TagOperator::TagOpGte, TagVal::Number(70.0));
        let mf = MetadataFilter::build(bytes, Some(tag)).unwrap().unwrap();
        assert!(mf.matches(&json!({"lang":"rust","score":90.0})));
        assert!(!mf.matches(&json!({"lang":"rust","score":50.0})));
        assert!(!mf.matches(&json!({"lang":"go","score":90.0})));
    }

    #[test]
    fn test_build_rejects_unknown_tag_operator() {
        let tag = TagFilter {
            filter_type: Some(FilterType::Condition(TagCondition {
                key: "score".to_string(),
                value: Some(TagValue {
                    value: Some(TagVal::Number(70.0)),
                }),
                op: 999,
            })),
        };

        let err = MetadataFilter::build(&[], Some(tag)).unwrap_err();
        assert!(err.contains("unknown tag operator"));
    }

    #[test]
    fn test_direct_tag_filter_does_not_fallback_unknown_operator_to_eq() {
        let tag = TagFilter {
            filter_type: Some(FilterType::Condition(TagCondition {
                key: "score".to_string(),
                value: Some(TagValue {
                    value: Some(TagVal::Number(70.0)),
                }),
                op: 999,
            })),
        };

        assert!(!tag_filter_matches(&json!({"score": 70.0}), &tag));
    }

    #[test]
    fn test_matches_against_null_metadata_excludes() {
        let tag = cond("category", TagOperator::TagOpEq, text("docs"));
        let mf = MetadataFilter::build(&[], Some(tag)).unwrap().unwrap();
        assert!(!mf.matches(&Value::Null));
    }
}
