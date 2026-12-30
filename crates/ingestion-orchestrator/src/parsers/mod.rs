//! Document Parsers
//!
//! Rust-native parsers for common document formats.
//! Delegates to Python sidecar for complex formats (PDF, complex DOCX).

pub mod csv;
pub mod docx;
pub mod html;
pub mod json;
pub(crate) mod tabular;
pub mod xlsx;
pub mod xml;

use crate::Result;

/// Parsed document content
#[derive(Debug, Clone)]
pub struct ParsedDocument {
    /// Extracted text content
    pub text: String,

    /// Document metadata
    pub metadata: DocumentMetadata,

    /// Source format
    pub format: DocumentFormat,
}

/// Document metadata
#[derive(Debug, Clone, Default)]
pub struct DocumentMetadata {
    /// Document title if available
    pub title: Option<String>,

    /// Author if available
    pub author: Option<String>,

    /// Creation date if available
    pub created: Option<String>,

    /// Number of pages/sheets
    pub pages: Option<usize>,

    /// Word count
    pub word_count: Option<usize>,

    /// Additional metadata as JSON
    pub extra: Option<serde_json::Value>,
}

/// Supported document formats
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentFormat {
    Json,
    Csv,
    Tsv,
    Html,
    Xml,
    Xlsx,
    Pdf,
    Enl,
    Docx,
    Txt,
    Unknown,
}

impl DocumentFormat {
    /// Detect format from file extension
    pub fn from_extension(ext: &str) -> Self {
        match normalize_extension(ext).as_str() {
            "json" => DocumentFormat::Json,
            "csv" => DocumentFormat::Csv,
            "tsv" => DocumentFormat::Tsv,
            "html" | "htm" => DocumentFormat::Html,
            "xml" => DocumentFormat::Xml,
            "xlsx" | "xlsm" => DocumentFormat::Xlsx,
            "pdf" => DocumentFormat::Pdf,
            "enl" | "enlx" | "enlp" => DocumentFormat::Enl,
            "docx" | "docm" | "dotx" | "dotm" => DocumentFormat::Docx,
            "txt" | "text" | "md" => DocumentFormat::Txt,
            _ => DocumentFormat::Unknown,
        }
    }

    /// Detect format from an HTTP content type / MIME type.
    pub fn from_content_type(content_type: &str) -> Self {
        let media_type = content_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match media_type.as_str() {
            "application/json" | "text/json" => DocumentFormat::Json,
            "text/csv" | "application/csv" => DocumentFormat::Csv,
            "text/tab-separated-values" => DocumentFormat::Tsv,
            "text/html" | "application/xhtml+xml" => DocumentFormat::Html,
            "text/xml" | "application/xml" => DocumentFormat::Xml,
            "application/pdf" => DocumentFormat::Pdf,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            | "application/vnd.openxmlformats-officedocument.wordprocessingml.template"
            | "application/vnd.ms-word.document.macroenabled.12"
            | "application/vnd.ms-word.template.macroenabled.12" => DocumentFormat::Docx,
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            | "application/vnd.ms-excel.sheet.macroenabled.12" => DocumentFormat::Xlsx,
            "text/plain" | "text/markdown" => DocumentFormat::Txt,
            _ if media_type.ends_with("+json") => DocumentFormat::Json,
            _ if media_type.ends_with("+xml") => DocumentFormat::Xml,
            _ => DocumentFormat::from_extension(media_type.as_str()),
        }
    }

    /// Prefer filename/path detection and fall back to content type when needed.
    pub fn from_name_or_content_type(name: &str, content_type: Option<&str>) -> Self {
        let format = DocumentFormat::from_extension(name);
        if format != DocumentFormat::Unknown {
            return format;
        }
        content_type
            .map(DocumentFormat::from_content_type)
            .unwrap_or(DocumentFormat::Unknown)
    }

    /// Check if format can be parsed in Rust
    ///
    /// Note: DOCX can be parsed in Rust for simple documents.
    /// Use `can_parse_in_rust()` with document data for accurate detection.
    pub fn is_rust_native(&self) -> bool {
        matches!(
            self,
            DocumentFormat::Json
                | DocumentFormat::Csv
                | DocumentFormat::Tsv
                | DocumentFormat::Html
                | DocumentFormat::Xml
                | DocumentFormat::Xlsx
                | DocumentFormat::Txt
                | DocumentFormat::Docx
        )
    }

    /// Check if format requires Python parser
    ///
    /// Note: Simple DOCX files can be parsed in Rust.
    /// Use `requires_python_for_data()` with document data for accurate detection.
    pub fn requires_python(&self) -> bool {
        matches!(self, DocumentFormat::Pdf | DocumentFormat::Enl)
    }
}

fn normalize_extension(input: &str) -> String {
    let without_query = input
        .trim()
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim_end_matches(['/', '\\']);
    let file_name = without_query
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(without_query);
    let ext = file_name.rsplit_once('.').map_or(file_name, |(_, ext)| ext);
    ext.trim_start_matches('.').to_ascii_lowercase()
}

/// Check if a DOCX file can be parsed in Rust
///
/// Returns true for simple DOCX files without macros, ActiveX, or OLE objects.
pub fn can_parse_docx_in_rust(data: &[u8]) -> bool {
    docx::DocxParser::is_simple(data)
}

/// Parser trait for document formats
pub trait DocumentParser: Send + Sync {
    /// Parse document content
    fn parse(&self, data: &[u8]) -> Result<ParsedDocument>;

    /// Get supported format
    fn format(&self) -> DocumentFormat;
}

/// Route document to appropriate parser based on format
///
/// For DOCX files, use `route_parser_with_data` to check if the file
/// can be parsed in Rust or needs to be routed to Python.
pub fn route_parser(format: DocumentFormat) -> Option<Box<dyn DocumentParser>> {
    match format {
        DocumentFormat::Json => Some(Box::new(json::JsonParser::new())),
        DocumentFormat::Csv => Some(Box::new(csv::CsvParser::new())),
        DocumentFormat::Tsv => Some(Box::new(csv::CsvParser::tsv())),
        DocumentFormat::Html => Some(Box::new(html::HtmlParser::new())),
        DocumentFormat::Xml => Some(Box::new(xml::XmlParser::new())),
        DocumentFormat::Xlsx => Some(Box::new(xlsx::XlsxParser::new())),
        DocumentFormat::Docx => Some(Box::new(docx::DocxParser::new())),
        DocumentFormat::Txt => Some(Box::new(TxtParser)),
        _ => None, // PDF handled by Python
    }
}

/// Route document to appropriate parser, checking DOCX complexity
///
/// For DOCX files, checks if the file is simple enough for Rust parsing.
/// Returns None if the file should be routed to Python.
pub fn route_parser_with_data(
    format: DocumentFormat,
    data: &[u8],
) -> Option<Box<dyn DocumentParser>> {
    match format {
        DocumentFormat::Docx => {
            if can_parse_docx_in_rust(data) {
                Some(Box::new(docx::DocxParser::new()))
            } else {
                None // Route to Python for complex DOCX
            }
        }
        _ => route_parser(format),
    }
}

/// Simple text file parser
struct TxtParser;

fn strip_utf8_bom(data: &[u8]) -> &[u8] {
    data.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(data)
}

impl DocumentParser for TxtParser {
    fn parse(&self, data: &[u8]) -> Result<ParsedDocument> {
        let text = String::from_utf8_lossy(strip_utf8_bom(data)).to_string();
        let word_count = text.split_whitespace().count();

        Ok(ParsedDocument {
            text,
            metadata: DocumentMetadata {
                word_count: Some(word_count),
                ..Default::default()
            },
            format: DocumentFormat::Txt,
        })
    }

    fn format(&self) -> DocumentFormat {
        DocumentFormat::Txt
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_format_detection() {
        assert_eq!(DocumentFormat::from_extension("json"), DocumentFormat::Json);
        assert_eq!(DocumentFormat::from_extension("PDF"), DocumentFormat::Pdf);
        assert_eq!(
            DocumentFormat::from_extension("library.enlx"),
            DocumentFormat::Enl
        );
        assert_eq!(DocumentFormat::from_extension("tsv"), DocumentFormat::Tsv);
        assert_eq!(DocumentFormat::from_extension("xlsx"), DocumentFormat::Xlsx);
        assert_eq!(DocumentFormat::from_extension("xlsm"), DocumentFormat::Xlsx);
        assert_eq!(
            DocumentFormat::from_extension("xls"),
            DocumentFormat::Unknown
        );
        assert_eq!(
            DocumentFormat::from_extension("xlsb"),
            DocumentFormat::Unknown
        );
        assert_eq!(
            DocumentFormat::from_extension("ods"),
            DocumentFormat::Unknown
        );
        assert_eq!(
            DocumentFormat::from_extension("doc"),
            DocumentFormat::Unknown
        );
        assert_eq!(DocumentFormat::from_extension("docx"), DocumentFormat::Docx);
        assert_eq!(DocumentFormat::from_extension("docm"), DocumentFormat::Docx);
        assert_eq!(DocumentFormat::from_extension("dotx"), DocumentFormat::Docx);
        assert_eq!(DocumentFormat::from_extension("dotm"), DocumentFormat::Docx);
        assert_eq!(
            DocumentFormat::from_extension("foo"),
            DocumentFormat::Unknown
        );
    }

    #[test]
    fn test_format_detection_accepts_filenames_and_paths() {
        assert_eq!(
            DocumentFormat::from_extension("contracts/2025/HGC.CONTRACT.PDF"),
            DocumentFormat::Pdf
        );
        assert_eq!(
            DocumentFormat::from_extension("https://example.test/docs/report.docx?download=1"),
            DocumentFormat::Docx
        );
        assert_eq!(
            DocumentFormat::from_extension("/tmp/export.tsv#sheet"),
            DocumentFormat::Tsv
        );
    }

    #[test]
    fn test_format_detection_accepts_content_types() {
        assert_eq!(
            DocumentFormat::from_content_type("application/pdf; charset=binary"),
            DocumentFormat::Pdf
        );
        assert_eq!(
            DocumentFormat::from_content_type(
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            ),
            DocumentFormat::Xlsx
        );
        assert_eq!(
            DocumentFormat::from_content_type("text/plain"),
            DocumentFormat::Txt
        );
    }

    #[test]
    fn test_format_detection_accepts_word_content_types() {
        assert_eq!(
            DocumentFormat::from_content_type(
                "application/vnd.openxmlformats-officedocument.wordprocessingml.template"
            ),
            DocumentFormat::Docx
        );
        assert_eq!(
            DocumentFormat::from_content_type("application/vnd.ms-word.document.macroEnabled.12"),
            DocumentFormat::Docx
        );
        assert_eq!(
            DocumentFormat::from_content_type("application/vnd.ms-word.template.macroEnabled.12"),
            DocumentFormat::Docx
        );
    }

    #[test]
    fn test_format_detection_accepts_ooxml_spreadsheet_content_types() {
        assert_eq!(
            DocumentFormat::from_content_type("application/vnd.ms-excel.sheet.macroEnabled.12"),
            DocumentFormat::Xlsx
        );
    }

    #[test]
    fn test_format_detection_accepts_structured_syntax_content_types() {
        assert_eq!(
            DocumentFormat::from_content_type("application/problem+json"),
            DocumentFormat::Json
        );
        assert_eq!(
            DocumentFormat::from_content_type("application/ld+json; charset=utf-8"),
            DocumentFormat::Json
        );
        assert_eq!(
            DocumentFormat::from_content_type("application/rss+xml"),
            DocumentFormat::Xml
        );
    }

    #[test]
    fn test_format_detection_falls_back_to_content_type() {
        assert_eq!(
            DocumentFormat::from_name_or_content_type("upload", Some("application/pdf")),
            DocumentFormat::Pdf
        );
        assert_eq!(
            DocumentFormat::from_name_or_content_type("report.csv", Some("application/pdf")),
            DocumentFormat::Csv
        );
    }

    #[test]
    fn test_rust_native_check() {
        assert!(DocumentFormat::Json.is_rust_native());
        assert!(DocumentFormat::Csv.is_rust_native());
        assert!(DocumentFormat::Tsv.is_rust_native());
        assert!(DocumentFormat::Docx.is_rust_native());
        assert!(!DocumentFormat::Pdf.is_rust_native());
    }

    #[test]
    fn test_requires_python() {
        assert!(DocumentFormat::Pdf.requires_python());
        assert!(DocumentFormat::Enl.requires_python());
        assert!(!DocumentFormat::Docx.requires_python());
        assert!(!DocumentFormat::Json.requires_python());
    }

    #[test]
    fn test_route_parser() {
        assert!(route_parser(DocumentFormat::Json).is_some());
        assert!(route_parser(DocumentFormat::Docx).is_some());
        assert!(route_parser(DocumentFormat::Pdf).is_none());
    }

    #[test]
    fn test_ooxml_spreadsheet_extensions_share_rust_parser_contract() {
        for ext in ["xlsx", "xlsm"] {
            let format = DocumentFormat::from_extension(ext);
            assert_eq!(
                format,
                DocumentFormat::Xlsx,
                "{ext} should route as spreadsheet"
            );
            assert!(
                format.is_rust_native(),
                "{ext} should use the Rust spreadsheet parser"
            );
            assert!(
                !format.requires_python(),
                "{ext} should not require the Python parser"
            );

            let parser = route_parser(format)
                .unwrap_or_else(|| panic!("{ext} should have a routed spreadsheet parser"));
            assert_eq!(parser.format(), DocumentFormat::Xlsx);
        }
    }

    #[test]
    fn test_non_ooxml_office_formats_are_not_misrouted() {
        for ext in ["doc", "xls", "xlsb", "ods"] {
            assert_eq!(
                DocumentFormat::from_extension(ext),
                DocumentFormat::Unknown,
                "{ext} must not route into an incompatible OOXML parser"
            );
        }
        for content_type in [
            "application/msword",
            "application/vnd.ms-excel",
            "application/vnd.ms-excel.sheet.binary.macroenabled.12",
            "application/vnd.oasis.opendocument.spreadsheet",
        ] {
            assert_eq!(
                DocumentFormat::from_content_type(content_type),
                DocumentFormat::Unknown,
                "{content_type} must not route into an incompatible OOXML parser"
            );
        }
    }

    #[test]
    fn test_tsv_extension_routes_to_tab_delimited_parser() {
        let format = DocumentFormat::from_extension("tsv");
        let parser = route_parser(format).unwrap();
        let parsed = parser.parse(b"name\tage\nAlice\t30").unwrap();

        assert_eq!(
            parsed
                .metadata
                .extra
                .as_ref()
                .and_then(|extra| extra.get("columns"))
                .and_then(|columns| columns.as_u64()),
            Some(2)
        );
    }

    #[test]
    fn test_txt_parser_strips_utf8_bom() {
        let parser = route_parser(DocumentFormat::Txt).unwrap();
        let parsed = parser.parse(b"\xEF\xBB\xBFcustomer HGC").unwrap();

        assert_eq!(parsed.text, "customer HGC");
        assert!(!parsed.text.contains('\u{feff}'));
    }
}
