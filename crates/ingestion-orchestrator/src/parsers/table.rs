//! Shared table header detection and row rendering helpers for CSV, DOCX, and XLSX parsers.

use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::LazyLock;

const COMMON_HEADER_LABELS: &[&str] = &[
    "account",
    "age",
    "amount",
    "author",
    "category",
    "class",
    "code",
    "company",
    "comment",
    "contract",
    "created",
    "customer",
    "date",
    "description",
    "email",
    "file",
    "first",
    "id",
    "key",
    "language",
    "last",
    "name",
    "note",
    "notes",
    "owner",
    "path",
    "price",
    "priority",
    "repo",
    "score",
    "source",
    "status",
    "symbol",
    "tag",
    "tenant",
    "tier",
    "time",
    "title",
    "type",
    "updated",
    "url",
    "user",
    "value",
    "year",
];

static HEADER_LABEL_SET: LazyLock<HashSet<&'static str>> =
    LazyLock::new(|| COMMON_HEADER_LABELS.iter().copied().collect());

pub(crate) fn row_is_empty(cells: &[Option<String>]) -> bool {
    cells.iter().all(Option::is_none)
}

pub(crate) fn is_likely_header_row(
    cells: &[Option<String>],
    column_count: usize,
    next_row: Option<&[Option<String>]>,
) -> bool {
    let non_empty = cells.iter().filter(|cell| cell.is_some()).count();
    let has_multiple_columns = non_empty > 1 || (column_count <= 1 && non_empty == 1);
    if !has_multiple_columns
        || !cells
            .iter()
            .flatten()
            .all(|cell| is_likely_header_cell(cell))
    {
        return false;
    }

    if cells
        .iter()
        .flatten()
        .any(|cell| has_strong_header_signal(cell))
    {
        return true;
    }

    next_row.is_some_and(|row| {
        row.iter()
            .flatten()
            .any(|cell| !is_likely_header_cell(cell))
    })
}

fn is_likely_header_cell(cell: &str) -> bool {
    let trimmed = cell.trim();
    !trimmed.is_empty()
        && trimmed.chars().any(char::is_alphabetic)
        && trimmed.parse::<f64>().is_err()
        && (!is_short_uppercase_acronym(trimmed) || has_strong_header_signal(trimmed))
}

fn has_strong_header_signal(cell: &str) -> bool {
    let trimmed = cell.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains('_') || trimmed.contains('-') {
        return true;
    }
    let mut buf = [0u8; 128];
    let lower: Cow<'_, str> = if trimmed.len() <= buf.len() {
        let bytes = trimmed.as_bytes();
        buf[..bytes.len()].copy_from_slice(bytes);
        buf[..bytes.len()].make_ascii_lowercase();
        match std::str::from_utf8(&buf[..bytes.len()]) {
            Ok(s) => Cow::Borrowed(s),
            Err(_) => Cow::Owned(trimmed.to_ascii_lowercase()),
        }
    } else {
        Cow::Owned(trimmed.to_ascii_lowercase())
    };
    if HEADER_LABEL_SET.contains(lower.as_ref()) {
        return true;
    }
    lower
        .split_whitespace()
        .all(|part| HEADER_LABEL_SET.contains(part))
}

fn is_short_uppercase_acronym(value: &str) -> bool {
    let mut letter_count = 0usize;
    let mut all_uppercase = true;
    for c in value.chars() {
        if c.is_alphabetic() {
            letter_count += 1;
            if !c.is_uppercase() {
                all_uppercase = false;
            }
        }
    }
    letter_count > 0 && letter_count <= 8 && all_uppercase
}

pub(crate) fn row_text_from_cells(cells: &[Option<String>]) -> String {
    let mut result = String::new();
    let mut first = true;
    for cell in cells {
        if let Some(val) = cell.as_deref() {
            if !first {
                result.push(' ');
            }
            result.push_str(val);
            first = false;
        }
    }
    result
}

pub(crate) fn row_text_with_headers(
    headers: &[Option<String>],
    cells: &[Option<String>],
) -> String {
    let mut result = String::new();
    let mut first = true;
    for (idx, cell) in cells.iter().enumerate() {
        let Some(value) = cell.as_deref() else {
            continue;
        };
        if !first {
            result.push(' ');
        }
        let header = headers
            .get(idx)
            .and_then(|h| h.as_deref())
            .unwrap_or_default()
            .trim();
        if header.is_empty() {
            result.push_str(value);
        } else {
            result.push_str(header);
            result.push(' ');
            result.push_str(value);
        }
        first = false;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(cells: &[Option<&str>]) -> Vec<Option<String>> {
        cells.iter().map(|c| c.map(str::to_string)).collect()
    }

    #[test]
    fn uppercase_acronym_excludes_caseless_scripts_and_long_words() {
        assert!(is_short_uppercase_acronym("USD"));
        assert!(is_short_uppercase_acronym("ID"));
        assert!(!is_short_uppercase_acronym("Customer"));
        assert!(!is_short_uppercase_acronym("ABCDEFGHI"));
        assert!(!is_short_uppercase_acronym("1234"));
        assert!(!is_short_uppercase_acronym("名前"));
    }

    #[test]
    fn strong_header_signal_handles_empty_punctuation_and_known_labels() {
        assert!(!has_strong_header_signal(""));
        assert!(!has_strong_header_signal("   "));
        assert!(has_strong_header_signal("user_id"));
        assert!(has_strong_header_signal("created-at"));
        assert!(has_strong_header_signal("Customer Name"));
        assert!(!has_strong_header_signal("Alice"));
    }

    #[test]
    fn header_row_handles_column_counts_numeric_and_caseless_scripts() {
        let strong = vec![Some("Name".to_string()), Some("Amount".to_string())];
        let numeric_row = vec![Some("Alice".to_string()), Some("42".to_string())];
        assert!(is_likely_header_row(&strong, 2, Some(&numeric_row)));
        assert!(is_likely_header_row(&strong, 2, None));

        // Single-column header allowed only when col_count <= 1.
        let single = vec![Some("Name".to_string())];
        assert!(is_likely_header_row(&single, 1, None));
        assert!(!is_likely_header_row(&single, 2, None));

        // Numeric cells disqualify a row as header.
        assert!(!is_likely_header_row(&numeric_row, 2, None));

        // Non-strong headers (including CJK scripts) require a non-header next row.
        let cjk_headers = vec![Some("名前".to_string()), Some("数量".to_string())];
        let cjk_data = vec![Some("東京".to_string()), Some("100".to_string())];
        assert!(is_likely_header_row(&cjk_headers, 2, Some(&cjk_data)));
        assert!(!is_likely_header_row(&cjk_headers, 2, None));
    }

    #[test]
    fn caseless_script_headers_are_detected_with_numeric_next_row() {
        let headers = row(&[Some("名前"), Some("年齢")]);
        let values = row(&[Some("太郎"), Some("30")]);
        assert!(is_likely_header_row(&headers, 2, Some(&values)));
    }

    #[test]
    fn uppercase_acronyms_require_strong_signal() {
        let unknown_acronyms = row(&[Some("SKU"), Some("QTY")]);
        let values = row(&[Some("ABC123"), Some("42")]);
        assert!(!is_likely_header_row(&unknown_acronyms, 2, Some(&values)));

        let known_acronyms = row(&[Some("ID"), Some("URL")]);
        assert!(is_likely_header_row(&known_acronyms, 2, Some(&values)));
    }

    #[test]
    fn long_non_ascii_header_cell_handles_buffer_fallback() {
        let long_header = format!("{}_id", "あ".repeat(60));
        let headers = row(&[Some(long_header.as_str()), Some("name")]);
        assert!(is_likely_header_row(&headers, 2, None));
    }

    #[test]
    fn row_text_formatting_skips_none_and_handles_missing_headers() {
        let headers = row(&[Some("name"), Some("  ")]);
        let cells = row(&[Some("Alice"), None, Some("extra")]);
        assert_eq!(row_text_from_cells(&cells), "Alice extra");
        assert_eq!(row_text_with_headers(&headers, &cells), "name Alice extra");
    }
}
