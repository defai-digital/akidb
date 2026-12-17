use std::{net::SocketAddr, sync::Arc, time::Duration};

use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::{transport::Server, Request, Response, Status};

use super::snapshot::{Cell, QueryError, QueryRequest, Snapshot, REQUEST_LIMIT, RESPONSE_LIMIT};

// Tonic generates signatures returning its standard Status type.
#[allow(clippy::result_large_err)]
pub mod proto {
    tonic::include_proto!("akidb.snapshot.v1");
}
use proto::{
    snapshot_service_server, sql_value::Value, ListQueriesRequest, ListQueriesResponse,
    QuerySnapshotRequest, QuerySnapshotResponse, RegisteredQuery, SqlRow, SqlValue,
};

struct SnapshotRpc(Arc<Snapshot>);

fn status(error: QueryError) -> Status {
    use tonic::Code;
    let code = match error {
        QueryError::Invalid => Code::InvalidArgument,
        QueryError::Unknown => Code::NotFound,
        QueryError::Limit | QueryError::Busy => Code::ResourceExhausted,
        QueryError::Timeout => Code::DeadlineExceeded,
        QueryError::Cancelled => Code::Cancelled,
        QueryError::Execution => Code::Internal,
    };
    Status::new(code, error.to_string())
}

fn from_wire(input: SqlValue) -> Result<Cell, QueryError> {
    Ok(match input.value {
        Some(Value::Null(0)) => Cell::Null,
        Some(Value::Integer(value)) => Cell::Integer(value.to_string()),
        Some(Value::Real(value)) => Cell::Real(value),
        Some(Value::Text(value)) => Cell::Text(value),
        Some(Value::Blob(value)) => Cell::Blob(STANDARD.encode(value)),
        _ => return Err(QueryError::Invalid),
    })
}

fn to_wire(cell: Cell) -> Result<SqlValue, QueryError> {
    let value = match cell {
        Cell::Null => Value::Null(0),
        Cell::Integer(value) => Value::Integer(value.parse().map_err(|_| QueryError::Execution)?),
        Cell::Real(value) => Value::Real(value),
        Cell::Text(value) => Value::Text(value),
        Cell::Blob(value) => {
            Value::Blob(STANDARD.decode(value).map_err(|_| QueryError::Execution)?)
        }
    };
    Ok(SqlValue { value: Some(value) })
}

#[tonic::async_trait]
impl snapshot_service_server::SnapshotService for SnapshotRpc {
    async fn list_queries(
        &self,
        _: Request<ListQueriesRequest>,
    ) -> Result<Response<ListQueriesResponse>, Status> {
        let catalog = self.0.catalog();
        Ok(Response::new(ListQueriesResponse {
            snapshot_id: catalog.snapshot_id,
            queries: catalog
                .queries
                .into_iter()
                .map(|query| RegisteredQuery {
                    name: query.name,
                    parameter_count: query.parameter_count as u32,
                })
                .collect(),
        }))
    }

    async fn query_snapshot(
        &self,
        request: Request<QuerySnapshotRequest>,
    ) -> Result<Response<QuerySnapshotResponse>, Status> {
        let input = request.into_inner();
        let params = input
            .params
            .into_iter()
            .map(from_wire)
            .collect::<Result<Vec<_>, _>>()
            .map_err(status)?;
        let result = self
            .0
            .clone()
            .query(QueryRequest {
                name: input.name,
                params,
            })
            .await
            .map_err(status)?;
        let rows = result
            .rows
            .into_iter()
            .map(|cells| {
                let values = cells
                    .into_iter()
                    .map(to_wire)
                    .collect::<Result<Vec<_>, _>>()?;
                Ok::<_, QueryError>(SqlRow { values })
            })
            .collect::<Result<Vec<_>, _>>()
            .map_err(status)?;
        Ok(Response::new(QuerySnapshotResponse {
            snapshot_id: result.snapshot_id,
            columns: result.columns,
            rows,
        }))
    }
}

pub struct Endpoint {
    pub listen: SocketAddr,
    authorization: String,
}

impl Endpoint {
    pub fn new(listen: SocketAddr, token: String) -> Result<Self> {
        ensure!(listen.ip().is_loopback(), "INVALID_LISTEN_ADDRESS");
        ensure!(
            (32..=256).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()),
            "INVALID_GRPC_TOKEN"
        );
        Ok(Self {
            listen,
            authorization: format!("Bearer {token}"),
        })
    }
}

pub async fn serve(snapshot: Arc<Snapshot>, endpoint: Endpoint) -> Result<()> {
    let listener = TcpListener::bind(endpoint.listen).await?;
    eprintln!(
        "{}",
        serde_json::json!({"port": listener.local_addr()?.port()})
    );
    let rpc = snapshot_service_server::SnapshotServiceServer::new(SnapshotRpc(snapshot))
        .max_decoding_message_size(REQUEST_LIMIT)
        .max_encoding_message_size(RESPONSE_LIMIT * 2);
    #[allow(clippy::result_large_err)] // Tonic interceptors return Status.
    let rpc =
        tonic::service::interceptor::InterceptedService::new(rpc, move |request: Request<()>| {
            let values = request.metadata().get_all("authorization");
            let mut supplied = values.iter();
            if supplied.next().is_some_and(|value| {
                bool::from(
                    value
                        .as_encoded_bytes()
                        .ct_eq(endpoint.authorization.as_bytes()),
                )
            }) && supplied.next().is_none()
            {
                Ok(request)
            } else {
                Err(Status::unauthenticated("UNAUTHENTICATED"))
            }
        });
    Server::builder()
        .timeout(Duration::from_secs(10))
        .add_service(rpc)
        .serve_with_incoming_shutdown(TcpListenerStream::new(listener), super::shutdown())
        .await?;
    Ok(())
}
