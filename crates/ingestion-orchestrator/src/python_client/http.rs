//! HTTP Client for Python Parser Service

use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;
use tracing::{debug, warn};

use crate::parsers::{DocumentFormat, DocumentMetadata, ParsedDocument};
use crate::Result;

/// Request to the Python parser service (matches Python's ParseRequest model)
#[derive(Debug, Serialize)]
pub struct ParseRequest {
    /// Document content as base64
    pub content_base64: String,

    /// File name for format detection
    pub filename: String,

    /// Document format hint (optional)
    pub format: Option<String>,
}

/// Table data from the Python parser
#[derive(Debug, Deserialize, Serialize)]
pub struct TableData {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub page: Option<i32>,
}

/// Image reference from the Python parser
#[derive(Debug, Deserialize, Serialize)]
pub struct ImageRef {
    pub index: i32,
    pub page: Option<i32>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub alt_text: Option<String>,
}

/// Response from the Python parser service (matches Python's ParsedDocument model)
#[derive(Debug, Deserialize)]
pub struct ParseResponse {
    /// Extracted text
    pub text: String,

    /// Document format
    pub format: String,

    /// Page count
    pub page_count: i32,

    /// Document metadata
    pub metadata: HashMap<String, serde_json::Value>,

    /// Extracted tables
    pub tables: Vec<TableData>,

    /// Image references
    pub images: Vec<ImageRef>,

    /// Parse time in milliseconds
    pub parse_time_ms: f64,
}

/// Error response from the Python parser
#[derive(Debug, Deserialize)]
pub struct ParseErrorResponse {
    pub error: String,
    pub error_type: String,
    pub details: Option<HashMap<String, serde_json::Value>>,
}

/// Client for the Python document parser service
pub struct PythonParserClient {
    client: Client,
    base_url: String,
}

impl PythonParserClient {
    /// Create a new Python parser client
    pub fn new(base_url: &str) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("Failed to create HTTP client");

        Self {
            client,
            base_url: base_url.trim_end_matches('/').to_string(),
        }
    }

    /// Parse a document using the Python service
    pub async fn parse(&self, data: &[u8], filename: &str) -> Result<ParsedDocument> {
        let request = ParseRequest {
            content_base64: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                data,
            ),
            filename: filename.to_string(),
            format: None,
        };

        debug!(filename, "Sending parse request to Python service");

        let response = self
            .client
            .post(format!("{}/parse", self.base_url))
            .json(&request)
            .send()
            .await?;

        if !response.status().is_success() {
            let status = response.status();
            // Try to parse as error response first
            let body = response.text().await.unwrap_or_default();
            if let Ok(error_resp) = serde_json::from_str::<ParseErrorResponse>(&body) {
                return Err(crate::IngestionError::PythonParser(format!(
                    "{}: {}",
                    error_resp.error_type, error_resp.error
                )));
            }
            return Err(crate::IngestionError::PythonParser(format!(
                "HTTP {}: {}",
                status, body
            )));
        }

        let parse_response: ParseResponse = response.json().await?;

        Ok(parsed_document_from_response(parse_response, filename))
    }

    /// Check if the Python parser service is healthy
    pub async fn health_check(&self) -> bool {
        match self
            .client
            .get(format!("{}/health", self.base_url))
            .send()
            .await
        {
            Ok(response) => response.status().is_success(),
            Err(e) => {
                warn!(?e, "Python parser health check failed");
                false
            }
        }
    }
}

fn parsed_document_from_response(parse_response: ParseResponse, filename: &str) -> ParsedDocument {
    let format = document_format_from_response(&parse_response.format, filename);
    let text = response_text_for_retrieval(
        &parse_response.text,
        &parse_response.tables,
        &parse_response.images,
    );

    // Extract metadata fields if present
    let title = metadata_string(&parse_response.metadata, "title");
    let author = metadata_string(&parse_response.metadata, "author");
    let word_count = metadata_usize(&parse_response.metadata, "word_count")
        .or_else(|| Some(text.split_whitespace().count()));
    let pages = usize::try_from(parse_response.page_count).ok();
    let extra = Some(serde_json::json!({
        "parser_format": parse_response.format,
        "metadata": parse_response.metadata,
        "tables": parse_response.tables,
        "images": parse_response.images,
        "parse_time_ms": parse_response.parse_time_ms,
    }));

    ParsedDocument {
        text,
        metadata: DocumentMetadata {
            title,
            author,
            pages,
            word_count,
            extra,
            ..Default::default()
        },
        format,
    }
}

fn response_text_for_retrieval(text: &str, tables: &[TableData], images: &[ImageRef]) -> String {
    let mut pieces = Vec::new();
    push_non_empty_piece(&mut pieces, text);

    for table in tables {
        push_non_empty_piece(&mut pieces, &table.headers.join(" "));
        for row in &table.rows {
            if table.headers.len() == row.len() {
                let row_text = table
                    .headers
                    .iter()
                    .zip(row.iter())
                    .map(|(header, value)| format!("{header} {value}"))
                    .collect::<Vec<_>>()
                    .join(" ");
                push_non_empty_piece(&mut pieces, &row_text);
            } else {
                push_non_empty_piece(&mut pieces, &row.join(" "));
            }
        }
    }

    for image in images {
        if let Some(alt_text) = image.alt_text.as_deref() {
            push_non_empty_piece(&mut pieces, alt_text);
        }
    }

    pieces.join("\n")
}

fn push_non_empty_piece(pieces: &mut Vec<String>, piece: &str) {
    let piece = piece.trim();
    if !piece.is_empty() {
        pieces.push(piece.to_string());
    }
}

fn metadata_string(metadata: &HashMap<String, serde_json::Value>, key: &str) -> Option<String> {
    metadata
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn metadata_usize(metadata: &HashMap<String, serde_json::Value>, key: &str) -> Option<usize> {
    let value = metadata.get(key)?;
    if let Some(n) = value.as_u64() {
        return usize::try_from(n).ok();
    }
    if let Some(n) = value.as_f64() {
        if n.is_finite() && n >= 0.0 && n <= u64::MAX as f64 && n.fract() == 0.0 {
            return usize::try_from(n as u64).ok();
        }
    }

    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<u64>().ok())
        .and_then(|n| usize::try_from(n).ok())
}

fn document_format_from_response(response_format: &str, filename: &str) -> DocumentFormat {
    let response_format = DocumentFormat::from_content_type(response_format);
    if response_format != DocumentFormat::Unknown {
        return response_format;
    }

    DocumentFormat::from_extension(filename)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_client_creation() {
        let client = PythonParserClient::new("http://localhost:8080");
        assert_eq!(client.base_url, "http://localhost:8080");
    }

    #[test]
    fn test_client_url_normalization() {
        let client = PythonParserClient::new("http://localhost:8080/");
        assert_eq!(client.base_url, "http://localhost:8080");
    }

    #[test]
    fn test_parse_response_negative_page_count_is_ignored() {
        let response = ParseResponse {
            text: "body".to_string(),
            format: "pdf".to_string(),
            page_count: -1,
            metadata: HashMap::new(),
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(response, "doc.pdf");

        assert_eq!(parsed.metadata.pages, None);
    }

    #[test]
    fn test_parse_response_format_overrides_filename_extension() {
        let response = ParseResponse {
            text: "body".to_string(),
            format: "pdf".to_string(),
            page_count: 3,
            metadata: HashMap::new(),
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(response, "upload.bin");

        assert_eq!(parsed.format, DocumentFormat::Pdf);
        assert_eq!(parsed.metadata.pages, Some(3));
    }

    #[test]
    fn test_parse_response_unknown_format_falls_back_to_filename_extension() {
        let response = ParseResponse {
            text: "body".to_string(),
            format: "application/octet-stream".to_string(),
            page_count: 1,
            metadata: HashMap::new(),
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(response, "report.docx");

        assert_eq!(parsed.format, DocumentFormat::Docx);
    }

    #[test]
    fn test_parse_response_filename_fallback_handles_paths_and_query_strings() {
        let response = ParseResponse {
            text: "body".to_string(),
            format: "application/octet-stream".to_string(),
            page_count: 1,
            metadata: HashMap::new(),
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(
            response,
            "https://example.test/docs/report.docx?download=1",
        );

        assert_eq!(parsed.format, DocumentFormat::Docx);
    }

    #[test]
    fn test_parse_response_accepts_mime_type_format() {
        let response = ParseResponse {
            text: "body".to_string(),
            format: "application/pdf; charset=binary".to_string(),
            page_count: 1,
            metadata: HashMap::new(),
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(response, "upload.bin");

        assert_eq!(parsed.format, DocumentFormat::Pdf);
    }

    #[test]
    fn test_parse_response_preserves_parser_extra_metadata() {
        let mut metadata = HashMap::new();
        metadata.insert("title".to_string(), serde_json::json!("Annual Report"));
        metadata.insert("word_count".to_string(), serde_json::json!(42));
        metadata.insert("producer".to_string(), serde_json::json!("Acrobat"));

        let response = ParseResponse {
            text: "body".to_string(),
            format: "pdf".to_string(),
            page_count: 2,
            metadata,
            tables: vec![TableData {
                headers: vec!["customer".to_string(), "amount".to_string()],
                rows: vec![vec!["HGC".to_string(), "1200".to_string()]],
                page: Some(1),
            }],
            images: vec![ImageRef {
                index: 0,
                page: Some(2),
                width: Some(640),
                height: Some(480),
                alt_text: Some("architecture diagram".to_string()),
            }],
            parse_time_ms: 12.5,
        };

        let parsed = parsed_document_from_response(response, "upload.bin");
        let extra = parsed.metadata.extra.as_ref().unwrap();

        assert_eq!(parsed.metadata.title.as_deref(), Some("Annual Report"));
        assert_eq!(parsed.metadata.word_count, Some(42));
        assert_eq!(extra["parser_format"], "pdf");
        assert_eq!(extra["metadata"]["producer"], "Acrobat");
        assert_eq!(extra["tables"][0]["headers"][0], "customer");
        assert_eq!(extra["images"][0]["alt_text"], "architecture diagram");
        assert_eq!(extra["parse_time_ms"], 12.5);
    }

    #[test]
    fn test_parse_response_adds_structured_content_to_retrieval_text() {
        let response = ParseResponse {
            text: "body".to_string(),
            format: "pdf".to_string(),
            page_count: 2,
            metadata: HashMap::new(),
            tables: vec![TableData {
                headers: vec!["customer".to_string(), "contract_amount".to_string()],
                rows: vec![vec!["HGC".to_string(), "1200".to_string()]],
                page: Some(1),
            }],
            images: vec![ImageRef {
                index: 0,
                page: Some(2),
                width: Some(640),
                height: Some(480),
                alt_text: Some("AkiDB query planner diagram".to_string()),
            }],
            parse_time_ms: 12.5,
        };

        let parsed = parsed_document_from_response(response, "upload.bin");

        assert!(parsed.text.contains("body"));
        assert!(parsed.text.contains("customer HGC"));
        assert!(parsed.text.contains("contract_amount 1200"));
        assert!(parsed.text.contains("AkiDB query planner diagram"));
        assert_eq!(parsed.metadata.word_count, Some(11));
    }

    #[test]
    fn test_parse_response_normalizes_metadata_fields() {
        let mut metadata = HashMap::new();
        metadata.insert("title".to_string(), serde_json::json!("  Annual Report  "));
        metadata.insert("author".to_string(), serde_json::json!("   "));
        metadata.insert("word_count".to_string(), serde_json::json!("42"));

        let response = ParseResponse {
            text: "body".to_string(),
            format: "pdf".to_string(),
            page_count: 1,
            metadata,
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(response, "upload.bin");

        assert_eq!(parsed.metadata.title.as_deref(), Some("Annual Report"));
        assert_eq!(parsed.metadata.author, None);
        assert_eq!(parsed.metadata.word_count, Some(42));
    }

    #[test]
    fn test_parse_response_accepts_integer_float_word_count() {
        let mut metadata = HashMap::new();
        metadata.insert("word_count".to_string(), serde_json::json!(42.0));

        let response = ParseResponse {
            text: "fallback text".to_string(),
            format: "pdf".to_string(),
            page_count: 1,
            metadata,
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(response, "upload.bin");

        assert_eq!(parsed.metadata.word_count, Some(42));
    }

    #[test]
    fn test_parse_response_rejects_fractional_word_count() {
        let mut metadata = HashMap::new();
        metadata.insert("word_count".to_string(), serde_json::json!(42.5));

        let response = ParseResponse {
            text: "fallback text".to_string(),
            format: "pdf".to_string(),
            page_count: 1,
            metadata,
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(response, "upload.bin");

        assert_eq!(parsed.metadata.word_count, Some(2));
    }

    #[test]
    fn test_parse_response_falls_back_to_text_word_count() {
        let response = ParseResponse {
            text: "alpha beta gamma".to_string(),
            format: "pdf".to_string(),
            page_count: 1,
            metadata: HashMap::new(),
            tables: vec![],
            images: vec![],
            parse_time_ms: 1.0,
        };

        let parsed = parsed_document_from_response(response, "upload.bin");

        assert_eq!(parsed.metadata.word_count, Some(3));
    }
}
