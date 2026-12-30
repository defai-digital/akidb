//! CSV Document Parser

use crate::parsers::tabular::{
    is_likely_header_row, row_is_empty, row_text_from_cells, row_text_with_headers,
};
use crate::parsers::{DocumentFormat, DocumentMetadata, DocumentParser, ParsedDocument};
use crate::Result;

/// CSV document parser
pub struct CsvParser {
    delimiter: u8,
    format: DocumentFormat,
}

impl CsvParser {
    pub fn new() -> Self {
        Self {
            delimiter: b',',
            format: DocumentFormat::Csv,
        }
    }

    pub fn with_delimiter(delimiter: u8) -> Self {
        Self {
            delimiter,
            format: DocumentFormat::Csv,
        }
    }

    pub fn tsv() -> Self {
        Self {
            delimiter: b'\t',
            format: DocumentFormat::Tsv,
        }
    }
}

impl Default for CsvParser {
    fn default() -> Self {
        Self::new()
    }
}

impl DocumentParser for CsvParser {
    fn parse(&self, data: &[u8]) -> Result<ParsedDocument> {
        let mut reader = csv::ReaderBuilder::new()
            .delimiter(self.delimiter)
            .flexible(true)
            .has_headers(false)
            .from_reader(data);

        let mut texts = Vec::new();
        let mut row_count = 0;
        let mut plain_row_count = 0;
        let mut rows = Vec::new();

        for result in reader.records() {
            let record = result.map_err(|e| {
                crate::IngestionError::Parse(format!("CSV record parse error: {}", e))
            })?;
            rows.push(record.iter().map(cell_to_string).collect::<Vec<_>>());
        }

        let non_empty_rows: Vec<Vec<Option<String>>> = rows
            .into_iter()
            .filter(|cells| !row_is_empty(cells))
            .collect();
        let col_count = non_empty_rows
            .iter()
            .map(|cells| cells.iter().filter(|cell| cell.is_some()).count())
            .max()
            .unwrap_or(0);

        let mut headers: Option<Vec<Option<String>>> = None;
        for (idx, cells) in non_empty_rows.iter().enumerate() {
            let next_row = non_empty_rows.get(idx + 1).map(Vec::as_slice);
            let row_text = match headers.as_deref() {
                Some(headers) => {
                    row_count += 1;
                    row_text_with_headers(headers, cells)
                }
                None => {
                    let row_text = row_text_from_cells(cells);
                    if is_likely_header_row(cells, col_count, next_row) {
                        headers = Some(cells.clone());
                    } else {
                        plain_row_count += 1;
                    }
                    row_text
                }
            };
            if !row_text.is_empty() {
                texts.push(row_text);
            }
        }

        if headers.is_none() {
            row_count = plain_row_count;
        }

        let text = texts.join("\n");
        let word_count = text.split_whitespace().count();

        Ok(ParsedDocument {
            text,
            metadata: DocumentMetadata {
                word_count: Some(word_count),
                extra: Some(serde_json::json!({
                    "rows": row_count,
                    "columns": col_count,
                })),
                ..Default::default()
            },
            format: self.format,
        })
    }

    fn format(&self) -> DocumentFormat {
        self.format
    }
}

fn cell_to_string(value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_csv() {
        let parser = CsvParser::new();
        let data = b"name,age\nAlice,30\nBob,25";
        let result = parser.parse(data).unwrap();
        assert!(result.text.contains("Alice"));
        assert!(result.text.contains("Bob"));
    }

    #[test]
    fn test_parse_tsv() {
        let parser = CsvParser::tsv();
        let data = b"name\tage\nAlice\t30";
        let result = parser.parse(data).unwrap();
        assert!(result.text.contains("Alice"));
        assert_eq!(result.format, DocumentFormat::Tsv);
    }

    #[test]
    fn test_parse_csv_preserves_header_value_pairs_for_retrieval() {
        let parser = CsvParser::new();
        let data = b"customer,year,contract_amount\nHGC,2025,1200";
        let result = parser.parse(data).unwrap();

        assert!(result.text.contains("customer HGC"));
        assert!(result.text.contains("year 2025"));
        assert!(result.text.contains("contract_amount 1200"));
    }

    #[test]
    fn test_parse_csv_strips_utf8_bom_from_first_header() {
        let parser = CsvParser::new();
        let data = b"\xEF\xBB\xBFcustomer,year\nHGC,2025";

        let result = parser.parse(data).unwrap();

        assert!(result.text.contains("customer HGC"), "{}", result.text);
        assert!(result.text.contains("year 2025"), "{}", result.text);
        assert!(!result.text.contains('\u{feff}'), "{}", result.text);
    }

    #[test]
    fn test_parse_csv_ignores_title_row_when_selecting_headers() {
        let parser = CsvParser::new();
        let data = b"Contract Export\ncustomer,year,contract_amount\nHGC,2025,1200";

        let result = parser.parse(data).unwrap();

        assert!(result.text.contains("Contract Export"));
        assert!(result.text.contains("customer HGC"));
        assert!(result.text.contains("year 2025"));
        assert!(result.text.contains("contract_amount 1200"));
        assert!(!result.text.contains("Contract Export HGC"));
    }

    #[test]
    fn test_parse_csv_without_header_does_not_promote_first_data_row_to_headers() {
        let parser = CsvParser::new();
        let data = b"HGC,2025,1200\nDEF,2024,900";

        let result = parser.parse(data).unwrap();

        assert_eq!(result.text, "HGC 2025 1200\nDEF 2024 900");
        assert!(!result.text.contains("HGC DEF"));
        assert!(!result.text.contains("2025 2024"));
        assert_eq!(result.metadata.extra.unwrap()["rows"], 2);
    }

    #[test]
    fn test_parse_csv_without_header_does_not_promote_all_text_data_row_to_headers() {
        let parser = CsvParser::new();
        let data = b"HGC,Premium\nDEF,Standard";

        let result = parser.parse(data).unwrap();

        assert_eq!(result.text, "HGC Premium\nDEF Standard");
        assert!(!result.text.contains("HGC DEF"), "{}", result.text);
        assert!(!result.text.contains("Premium Standard"), "{}", result.text);
        assert_eq!(result.metadata.extra.unwrap()["rows"], 2);
    }

    #[test]
    fn test_parse_csv_preserves_all_text_header_value_pairs() {
        let parser = CsvParser::new();
        let data = b"customer,tier\nHGC,Premium";

        let result = parser.parse(data).unwrap();

        assert!(result.text.contains("customer HGC"), "{}", result.text);
        assert!(result.text.contains("tier Premium"), "{}", result.text);
    }

    #[test]
    fn test_parse_csv_ignores_empty_wide_rows_for_header_detection() {
        let parser = CsvParser::new();
        let data = b",,,\ncustomer\nHGC";

        let result = parser.parse(data).unwrap();

        assert_eq!(result.text, "customer\ncustomer HGC");
        assert_eq!(result.metadata.extra.unwrap()["columns"], 1);
    }

    #[test]
    fn test_parse_csv_ignores_trailing_empty_cells_for_header_detection() {
        let parser = CsvParser::new();
        let data = b"customer,,,\nHGC,,,";

        let result = parser.parse(data).unwrap();

        assert_eq!(result.text, "customer\ncustomer HGC");
        assert_eq!(result.metadata.extra.unwrap()["columns"], 1);
    }

    #[test]
    fn test_parse_csv_preserves_name_header_value_pairs() {
        let parser = CsvParser::new();
        let data = b"First Name,Last Name\nAlice,Smith";

        let result = parser.parse(data).unwrap();

        assert!(result.text.contains("First Name Alice"), "{}", result.text);
        assert!(result.text.contains("Last Name Smith"), "{}", result.text);
    }

    #[test]
    fn test_parse_csv_preserves_uppercase_common_header_value_pairs() {
        let parser = CsvParser::new();
        let data = b"ID,Name\n123,Alice";

        let result = parser.parse(data).unwrap();

        assert!(result.text.contains("ID 123"), "{}", result.text);
        assert!(result.text.contains("Name Alice"), "{}", result.text);
        assert_eq!(result.metadata.extra.unwrap()["rows"], 1);
    }

    #[test]
    fn test_parse_csv_tracks_widest_flexible_row() {
        let parser = CsvParser::new();
        let data = b"name,age\nAlice,30,extra";

        let result = parser.parse(data).unwrap();
        let extra = result.metadata.extra.unwrap();

        assert_eq!(extra["columns"], 3);
        assert!(result.text.contains("extra"));
    }

    #[test]
    fn test_malformed_csv_returns_error() {
        let parser = CsvParser::new();
        let data = b"name,comment\nAlice,\xFF";

        let result = parser.parse(data);

        assert!(result.is_err());
    }
}
