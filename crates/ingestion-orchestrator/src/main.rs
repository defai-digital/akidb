//! AkiDB Ingestion Orchestrator Binary
//!
//! Runs the hybrid document processing pipeline.

use std::net::SocketAddr;

use akidb_ingestion::metrics::start_metrics_server;
use akidb_ingestion::{IngestionConfig, IngestionError, IngestionPipeline, Result};
use tracing::{error, info, warn};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> Result<()> {
    // Initialize tracing
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "akidb_ingestion=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    info!("Starting AkiDB Ingestion Orchestrator");

    // Load configuration
    let config = IngestionConfig::from_env()?;
    let metrics_addr: SocketAddr = config.metrics_addr.parse().map_err(|error| {
        IngestionError::Config(format!(
            "invalid INGESTION_METRICS_ADDR '{}': {error}",
            config.metrics_addr
        ))
    })?;
    info!(
        nats_url = %config.nats.url,
        nats_stream = %config.nats.stream,
        storage_endpoint = %config.storage.endpoint,
        storage_bucket = %config.storage.bucket,
        akidb_endpoint = %config.akidb.endpoint,
        embedding_url = %config.embedding_url,
        embedding_model = %config.embedding_model,
        doc_parser_url = %config.doc_parser_url,
        %metrics_addr,
        "Configuration loaded"
    );

    // Create and run pipeline
    let pipeline = IngestionPipeline::new(config).await?;
    let _metrics_server = start_metrics_server(pipeline.metrics_registry(), metrics_addr).await?;
    info!(%metrics_addr, "Ingestion metrics endpoint listening");

    tokio::select! {
        result = pipeline.run() => {
            if let Err(e) = result {
                error!(?e, "Pipeline error");
                return Err(e);
            }
        }
        _ = shutdown_signal() => {
            info!("Shutdown signal received");
        }
    }

    info!("Ingestion orchestrator stopped");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        match tokio::signal::ctrl_c().await {
            Ok(()) => info!("SIGINT received"),
            Err(error) => {
                warn!(?error, "Failed to install SIGINT handler");
                std::future::pending::<()>().await;
            }
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                let _ = signal.recv().await;
                info!("SIGTERM received");
            }
            Err(error) => {
                warn!(?error, "Failed to install SIGTERM handler");
                std::future::pending::<()>().await;
            }
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}
