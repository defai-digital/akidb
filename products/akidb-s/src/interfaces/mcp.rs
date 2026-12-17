use std::sync::Arc;

use anyhow::Result;
use rmcp::{
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, Implementation, JsonObject,
        ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
        ToolAnnotations,
    },
    service::RequestContext,
    transport::{async_rw::AsyncRwTransport, stdio_pipes},
    ErrorData, RoleServer, ServerHandler, ServiceExt,
};
use serde_json::{json, Value};

use super::snapshot::{QueryError, QueryRequest, Snapshot, REQUEST_LIMIT};

struct SnapshotMcp(Arc<Snapshot>);

fn tool(name: &'static str, description: &'static str, schema: Value) -> Tool {
    let schema: JsonObject = serde_json::from_value(schema).expect("object tool schema");
    Tool::new(name, description, schema).with_annotations(
        ToolAnnotations::new()
            .read_only(true)
            .destructive(false)
            .idempotent(true)
            .open_world(false),
    )
}

impl ServerHandler for SnapshotMcp {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("akidb-s", env!("CARGO_PKG_VERSION")))
    }

    async fn list_tools(
        &self,
        _: Option<PaginatedRequestParams>,
        _: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        let value = |kind: &str, value_type: &str| {
            json!({
                "type":"object", "additionalProperties":false, "required":["kind","value"],
                "properties":{"kind":{"const":kind},"value":{"type":value_type}}
            })
        };
        Ok(ListToolsResult::with_all_items(vec![
            tool(
                "list_queries",
                "List registered queries on the pinned state snapshot.",
                json!({"type":"object","additionalProperties":false}),
            ),
            tool(
                "query_snapshot",
                "Run one registered read on the pinned state snapshot.",
                json!({"type":"object","additionalProperties":false,"required":["name"],
                "properties":{"name":{"type":"string"},"params":{"type":"array","maxItems":32,
                    "items":{"oneOf":[
                        {"type":"object","additionalProperties":false,"required":["kind"],
                            "properties":{"kind":{"const":"null"}}},
                        value("integer","string"),value("real","number"),
                        value("text","string"),value("blob","string")
                    ]}}}}),
            ),
        ]))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let args = request.arguments.unwrap_or_default();
        let value = match request.name.as_ref() {
            "list_queries" if args.is_empty() => {
                serde_json::to_value(self.0.catalog()).map_err(|_| QueryError::Execution)
            }
            "list_queries" => Err(QueryError::Invalid),
            "query_snapshot" => match serde_json::from_value::<QueryRequest>(Value::Object(args)) {
                Ok(input) => tokio::select! {
                    biased;
                    _ = context.ct.cancelled() => Err(QueryError::Cancelled),
                    result = self.0.clone().query(input) =>
                        result.and_then(|rows| serde_json::to_value(rows).map_err(|_| QueryError::Execution)),
                },
                Err(_) => Err(QueryError::Invalid),
            },
            _ => return Err(ErrorData::invalid_params("Unknown tool", None)),
        };
        Ok(match value {
            Ok(value) => CallToolResult::structured(value),
            Err(error) => CallToolResult::structured_error(json!({"error":error.to_string()})),
        }
        .into())
    }
}

pub async fn serve(snapshot: Arc<Snapshot>) -> Result<()> {
    let (reader, writer) = stdio_pipes();
    let transport = AsyncRwTransport::new(reader, writer).with_max_line_length(REQUEST_LIMIT);
    SnapshotMcp(snapshot)
        .serve(transport)
        .await?
        .waiting()
        .await?;
    Ok(())
}
