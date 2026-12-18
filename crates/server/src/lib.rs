//! AkiDB Server - Main entry point
//!
//! This binary starts the AkiDB gRPC server with vector indexing capabilities.
//! In standalone mode (`--standalone`), it runs with no external dependencies
//! (no SeaweedFS, no NATS) and optionally uses ax-engine for text embeddings.

#[cfg(any(feature = "generation-s3", test))]
use akidb_common::config::GenerationBundleSource;
use akidb_common::config::{AkiDbConfig, AuthMode, RebuildSettings, TombstoneSettings};
use akidb_common::scheduler::{ResourceGovernor, ResourceGovernorConfig, SimpleMetricsSource};
use akidb_common::VectorId;
#[cfg(feature = "generation-s3")]
use akidb_contracts::KnowledgeScope;
use akidb_embedding::ax_engine::AxEngineEmbedding;
use akidb_faiss::{
    durable_vector_fingerprint, DistanceMetric, DurableVectorRef, HnswConfig, HnswIndex,
    VectorIndex, VectorPrecision, HNSW_SNAPSHOT_DIR,
};
use akidb_graph::NativeGraphIndex;
use akidb_grpc::{
    export_metrics, mcp::AuthoritativeMemoryMcp, AccessLog, AdminState, AdmissionController,
    AkiDbService, AuthInterceptor, AuthRuntime, EmbeddingProvider, ManagementServiceImpl,
    ManagementState, MemoryServiceImpl, StagingRegistry,
};
#[cfg(feature = "generation-s3")]
use akidb_grpc::{
    CollectionRegistry, GenerationBundleFetcher, GenerationController, GenerationDataPlane,
    GenerationDataPlaneConfig, GenerationManagementServiceImpl, GenerationMaterializer,
    GenerationMaterializerConfig, LocalMirrorGenerationBundleFetcher,
    LocalMirrorGenerationBundleFetcherConfig, S3GenerationBundleFetcher,
    S3GenerationBundleFetcherConfig,
};
#[cfg(feature = "generation-postgres")]
use akidb_grpc::{PostgresReplicaWorker, ReplicaWorkerConfig};
use akidb_proto::akidb_server::AkidbServer;
#[cfg(feature = "generation-s3")]
use akidb_proto::generation_management_server::GenerationManagementServer;
use akidb_proto::management_service_server::ManagementServiceServer;
use akidb_proto::memory_service_server::MemoryServiceServer;
#[cfg(feature = "postgres")]
use akidb_sql::PostgresMetadataIndex;
use akidb_sql::{SqliteMetadataIndex, POSTGRES_BACKEND, SQLITE_BACKEND};
#[cfg(feature = "generation-s3")]
use akidb_storage::{GenerationStore, ServingStateStore};
use akidb_storage::{
    IdMapping, LocalSnapshotBackend, MemoryLedger, RocksDbBackend, SnapshotManager,
    StoredVectorEntry,
};
use bytes::Bytes;
use chrono::{Local, Timelike};
use http_body_util::Full;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request as HyperRequest, Response as HyperResponse, StatusCode};
use hyper_util::rt::TokioIo;
#[cfg(feature = "generation-s3")]
use std::collections::HashSet;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tonic::service::interceptor::InterceptedService;
use tonic::transport::server::Router;
use tonic::transport::{Identity, Server, ServerTlsConfig};
use tracing::{info, warn, Level};
use tracing_subscriber::FmtSubscriber;

/// Longest wait for in-flight RPCs to finish after a stop signal.
const SHUTDOWN_DRAIN_TIMEOUT: Duration = Duration::from_secs(30);
/// Time allowed after the drain bound for background and blocking work to stop
/// before the process is forced to exit.
const SHUTDOWN_EXIT_GRACE: Duration = Duration::from_secs(10);

static RUSTLS_CRYPTO_PROVIDER: OnceLock<Result<(), &'static str>> = OnceLock::new();

/// Installs the Unix stop-signal handlers immediately and returns a future
/// that completes on the first signal together with the installed streams.
///
/// The handlers are installed when this function is called, not when the
/// returned future is first polled, so a signal delivered right after the
/// listener starts accepting connections is still handled. The second value
/// holds the same streams so the second-signal watcher can reuse them.
#[cfg(unix)]
fn first_stop_signal() -> (
    impl std::future::Future<Output = ()> + Send + 'static,
    Arc<tokio::sync::Mutex<StopSignalStreams>>,
) {
    let streams = Arc::new(tokio::sync::Mutex::new(StopSignalStreams::install()));
    let first = wait_for_stop_signal(Arc::clone(&streams));
    (first, streams)
}

/// Already-installed Unix stop-signal streams shared by the first-signal
/// waiter and the second-signal watcher.
#[cfg(unix)]
struct StopSignalStreams {
    interrupt: Option<tokio::signal::unix::Signal>,
    terminate: Option<tokio::signal::unix::Signal>,
}

#[cfg(unix)]
impl StopSignalStreams {
    fn install() -> Self {
        let interrupt = match tokio::signal::unix::signal(
            tokio::signal::unix::SignalKind::interrupt(),
        ) {
            Ok(signal) => Some(signal),
            Err(error) => {
                warn!(%error, "failed to install SIGINT handler; SIGINT will not stop the server");
                None
            }
        };
        let terminate = match tokio::signal::unix::signal(
            tokio::signal::unix::SignalKind::terminate(),
        ) {
            Ok(signal) => Some(signal),
            Err(error) => {
                warn!(%error, "failed to install SIGTERM handler; SIGTERM will not stop the server");
                None
            }
        };
        Self {
            interrupt,
            terminate,
        }
    }
}

#[cfg(unix)]
async fn wait_for_stream(signal: &mut Option<tokio::signal::unix::Signal>) {
    match signal {
        Some(signal) => {
            let _ = signal.recv().await;
        }
        None => std::future::pending::<()>().await,
    }
}

/// Waits for the next stop signal on the already-installed Unix streams.
#[cfg(unix)]
async fn wait_for_stop_signal(streams: Arc<tokio::sync::Mutex<StopSignalStreams>>) {
    let mut streams = streams.lock().await;
    let StopSignalStreams {
        interrupt,
        terminate,
    } = &mut *streams;
    tokio::select! {
        _ = wait_for_stream(interrupt) => info!("received SIGINT; shutting down"),
        _ = wait_for_stream(terminate) => info!("received SIGTERM; shutting down"),
    }
}

/// On non-Unix platforms the Ctrl+C handler stays lazy and is installed when
/// the returned future is first polled.
#[cfg(not(unix))]
async fn shutdown_signal() {
    if let Err(error) = tokio::signal::ctrl_c().await {
        warn!(%error, "failed to install SIGINT handler; SIGINT will not stop the server");
        std::future::pending::<()>().await;
    }
    info!("received SIGINT; shutting down");
}

#[cfg(not(unix))]
fn first_stop_signal() -> (impl std::future::Future<Output = ()> + Send + 'static, ()) {
    let first = async {
        shutdown_signal().await;
    };
    (first, ())
}

#[cfg(not(unix))]
async fn wait_for_second_stop_signal(_streams: ()) {
    shutdown_signal().await;
}

#[cfg(unix)]
async fn wait_for_second_stop_signal(streams: Arc<tokio::sync::Mutex<StopSignalStreams>>) {
    wait_for_stop_signal(streams).await;
}

/// Starts a detached watchdog thread that forces the process to exit after
/// `deadline`. Forced exit is equivalent to the SIGKILL a supervisor would
/// send, so durable state must already tolerate it.
fn arm_forced_exit(deadline: Duration) {
    let spawned = std::thread::Builder::new()
        .name("shutdown-watchdog".to_string())
        .spawn(move || {
            std::thread::sleep(deadline);
            tracing::error!(
                ?deadline,
                "shutdown did not finish within the deadline; forcing process exit"
            );
            std::process::exit(1);
        });
    if let Err(error) = spawned {
        warn!(%error, "failed to start shutdown watchdog; forced exit is disabled");
    }
}

/// Completes on the first stop signal after arming the forced-exit watchdog
/// for the drain bound plus the exit grace. A second stop signal during the
/// drain logs a warning and exits the process without waiting. If SIGINT and
/// SIGTERM both arrive before the first is handled, the other one counts as
/// that second signal.
///
/// On Unix the SIGINT and SIGTERM handlers are installed when this function is
/// called, before the caller binds its listener. On other platforms the Ctrl+C
/// handler is installed when the returned future is first polled. Must be
/// called inside the Tokio runtime.
fn stop_signal() -> impl std::future::Future<Output = ()> + Send + 'static {
    let (first, second) = first_stop_signal();
    async move {
        first.await;
        arm_forced_exit(SHUTDOWN_DRAIN_TIMEOUT + SHUTDOWN_EXIT_GRACE);
        tokio::spawn(async move {
            wait_for_second_stop_signal(second).await;
            warn!("second stop signal received; exiting without waiting for the drain");
            std::process::exit(1);
        });
    }
}

/// Serves `router` until `signal` completes, then waits at most `drain` for
/// in-flight RPCs before returning.
async fn serve_until<F>(
    router: Router,
    addr: SocketAddr,
    signal: F,
    drain: Duration,
) -> Result<(), tonic::transport::Error>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let notified = Arc::new(tokio::sync::Notify::new());
    let shutdown_notified = Arc::clone(&notified);
    let shutdown = async move {
        signal.await;
        shutdown_notified.notify_one();
    };
    let serve = router.serve_with_shutdown(addr, shutdown);
    tokio::pin!(serve);
    tokio::select! {
        result = &mut serve => result,
        _ = async {
            notified.notified().await;
            info!(?drain, "draining gRPC server for in-flight RPCs");
            tokio::time::sleep(drain).await;
        } => {
            warn!(
                ?drain,
                "gRPC shutdown drain timed out with RPCs still in flight"
            );
            Ok(())
        }
    }
}

fn install_rustls_crypto_provider() -> Result<(), Box<dyn std::error::Error>> {
    match RUSTLS_CRYPTO_PROVIDER.get_or_init(|| {
        // Preserve the configured ring provider across the Rustls 0.23
        // update. Moving to another provider changes the TLS configuration.
        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();
        provider
            .install_default()
            .map_err(|_| "a Rustls CryptoProvider was installed before AkiDB startup")
    }) {
        Ok(()) => Ok(()),
        Err(message) => Err((*message).into()),
    }
}

/// Adapter from the shared AxEngineEmbedding client to the gRPC EmbeddingProvider trait.
struct AxEngineProvider {
    inner: AxEngineEmbedding,
}

impl AxEngineProvider {
    fn new(inner: AxEngineEmbedding) -> Self {
        Self { inner }
    }
}

impl EmbeddingProvider for AxEngineProvider {
    fn embed_text(&self, text: &str) -> std::result::Result<Vec<f32>, String> {
        use akidb_embedding::EmbeddingService;
        tokio::task::block_in_place(|| self.inner.embed(text)).map_err(|e| e.to_string())
    }

    fn embed_text_with_timeout(
        &self,
        text: &str,
        remaining: Option<Duration>,
    ) -> Result<Vec<f32>, tonic::Status> {
        use akidb_embedding::{EmbeddingError, EmbeddingService};
        let embedding = match remaining {
            Some(remaining) => self.inner.embed_with_timeout(text, remaining),
            None => self.inner.embed(text),
        };
        embedding.map_err(|error| {
            if matches!(&error, EmbeddingError::Timeout(timeout) if Some(*timeout) == remaining) {
                tonic::Status::deadline_exceeded("grpc deadline expired during embedding")
            } else {
                tonic::Status::internal(format!("Embedding generation failed: {error}"))
            }
        })
    }

    fn embedding_dimensions(&self) -> usize {
        use akidb_embedding::EmbeddingService;
        self.inner.dimensions()
    }
}

/// AkiDB Server - High-performance vector database
#[derive(clap::Args, Debug)]
pub struct Args {
    /// Path to configuration file
    #[arg(short, long, default_value = "/opt/akidb/config/akidb.toml")]
    pub config: PathBuf,

    /// gRPC listen address (default: config server.host:grpc_port, loopback-first)
    #[arg(short, long, default_value = "", env = "AKIDB_LISTEN_ADDR")]
    pub listen: String,

    /// Override the RocksDB data directory
    #[arg(long, env = "AKIDB_DATA_DIR")]
    pub data_dir: Option<PathBuf>,

    /// Override the write-ahead log directory
    #[arg(long, env = "AKIDB_WAL_DIR")]
    pub wal_dir: Option<PathBuf>,

    /// Override the vector dimensions used for the default collection
    #[arg(long, env = "AKIDB_DIMENSIONS")]
    pub dimensions: Option<usize>,

    /// Override the Prometheus/health listen address
    #[arg(long, env = "AKIDB_METRICS_ADDR")]
    pub metrics_addr: Option<SocketAddr>,

    /// Override auth.mode (loopback_optional, required, or disabled)
    #[arg(
        long,
        env = "AKIDB_AUTH_MODE",
        value_parser = ["loopback_optional", "required", "disabled"]
    )]
    pub auth_mode: Option<String>,

    /// Log level (trace, debug, info, warn, error)
    #[arg(long, default_value = "info")]
    pub log_level: String,

    /// Run in standalone mode (skip SeaweedFS, no external deps)
    #[arg(long, default_value_t = false)]
    pub standalone: bool,

    /// Fail startup unless the embedding endpoint is loopback-only
    /// (zero external egress for text embeddings)
    #[arg(long, default_value_t = false, env = "AKIDB_REQUIRE_LOCAL_EMBEDDINGS")]
    pub require_local_embeddings: bool,
}

fn apply_runtime_overrides(
    config: &mut AkiDbConfig,
    data_dir: Option<&Path>,
    wal_dir: Option<&Path>,
    dimensions: Option<usize>,
    auth_mode: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(data_dir) = data_dir {
        config.storage.rocksdb_path = data_dir.display().to_string();
    }
    if let Some(wal_dir) = wal_dir {
        config.storage.wal_path = wal_dir.display().to_string();
    }
    if let Some(dimensions) = dimensions {
        if dimensions == 0 {
            return Err("AKIDB_DIMENSIONS must be greater than zero".into());
        }
        config.slo.reference.dimensions = dimensions;
    }
    if let Some(auth_mode) = auth_mode {
        config.auth.mode = match auth_mode {
            "loopback_optional" => AuthMode::LoopbackOptional,
            "required" => AuthMode::Required,
            "disabled" => AuthMode::Disabled,
            value => return Err(format!("unsupported auth mode override: {value}").into()),
        };
    }
    Ok(())
}

pub async fn run(args: Args) -> Result<(), Box<dyn std::error::Error>> {
    // Generation serving combines tonic/reqwest (ring) with the AWS SDK
    // (AWS-LC), so Rustls cannot infer one process-wide provider from Cargo
    // features. Select the portable ring provider before constructing TLS.
    install_rustls_crypto_provider()?;

    // Initialize logging
    let log_level = match args.log_level.as_str() {
        "trace" => Level::TRACE,
        "debug" => Level::DEBUG,
        "info" => Level::INFO,
        "warn" => Level::WARN,
        "error" => Level::ERROR,
        _ => Level::INFO,
    };

    FmtSubscriber::builder()
        .with_max_level(log_level)
        .with_target(true)
        .with_thread_ids(true)
        .init();

    info!("Starting AkiDB Server v{}", env!("CARGO_PKG_VERSION"));
    info!("Config file: {:?}", args.config);
    if args.standalone {
        info!("Running in standalone mode (no external dependencies)");
    }

    // Load configuration if exists
    let mut config = if args.config.exists() {
        let config_str = std::fs::read_to_string(&args.config)?;
        toml::from_str::<AkiDbConfig>(&config_str)?
    } else {
        info!("Config file not found, using defaults");
        AkiDbConfig::default()
    };
    apply_runtime_overrides(
        &mut config,
        args.data_dir.as_deref(),
        args.wal_dir.as_deref(),
        args.dimensions,
        args.auth_mode.as_deref(),
    )?;
    if args.require_local_embeddings {
        config.embedding.require_local_embeddings = true;
    }
    if config.memory.enabled {
        validate_memory_paths(&config)?;
    }
    if config.storage.wal_enabled {
        warn!(
            wal_path = %config.storage.wal_path,
            "storage.wal_enabled=true but application WriteAheadLog is not wired into the shard mutate path; vector durability uses RocksDB synced batches only"
        );
    }

    // Resolve listen address: CLI override, else config (secure loopback default).
    let listen = if args.listen.trim().is_empty() {
        format!("{}:{}", config.server.host, config.server.grpc_port)
    } else {
        args.listen.clone()
    };
    let addr: SocketAddr = listen.parse()?;
    let bind_host = addr.ip().to_string();
    if !addr.ip().is_loopback() {
        warn!(
            %addr,
            "binding non-loopback address; bearer auth is required unless auth.mode=disabled"
        );
    }

    let auth_runtime = AuthRuntime::bootstrap(config.auth.clone(), &bind_host)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e))?;
    let _metrics_task = if config.observability.metrics_enabled {
        let metrics_addr = args
            .metrics_addr
            .unwrap_or_else(|| SocketAddr::new(addr.ip(), config.observability.metrics_port));
        Some(start_metrics_server(metrics_addr).await?)
    } else {
        None
    };
    if config.generation_serving.enabled {
        if config.memory.enabled {
            return Err(
                "memory.enabled and generation_serving.enabled are separate data-lifecycle profiles and cannot share one process"
                    .into(),
            );
        }
        if args.standalone {
            return Err(
                "generation serving requires configured immutable S3/SeaweedFS publication; it cannot run with --standalone"
                    .into(),
            );
        }
        #[cfg(feature = "generation-s3")]
        {
            return run_generation_server(&config, addr, auth_runtime).await;
        }
        #[cfg(not(feature = "generation-s3"))]
        {
            return Err(
                "generation serving requires an akidb-server build with --features generation-s3"
                    .into(),
            );
        }
    }

    let service = build_service(&config)?;
    let _compaction_task = start_tombstone_compaction_task(
        service.index_handle(),
        config.index.rebuild.clone(),
        config.index.tombstone.clone(),
    );
    let data_interceptor = AuthInterceptor::new(auth_runtime.clone());
    let memory_service = if config.memory.enabled {
        let memory = build_memory_service(&config, &auth_runtime)?;
        Some(MemoryServiceServer::with_interceptor(
            memory,
            AuthInterceptor::new(auth_runtime.clone()),
        ))
    } else {
        None
    };

    let collections = service.collection_registry();
    let metrics = Arc::new(SimpleMetricsSource::new());
    let governor = Arc::new(ResourceGovernor::new(
        ResourceGovernorConfig::default(),
        metrics,
    ));
    let admin_state = Arc::new(AdminState::new(governor));
    let rocksdb_path = PathBuf::from(&config.storage.rocksdb_path);
    let snapshot_path = rocksdb_path
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."))
        .join("snapshots");
    let snapshot_manager = Arc::new(SnapshotManager::new(LocalSnapshotBackend::new(
        snapshot_path,
    )));
    let auth_mode = match config.auth.mode {
        AuthMode::LoopbackOptional => "loopback_optional",
        AuthMode::Required => "required",
        AuthMode::Disabled => "disabled",
    };
    let management_state = Arc::new(ManagementState::new(
        admin_state,
        collections,
        Some(snapshot_manager),
        Arc::new(StagingRegistry::default()),
        config.management.import_plan.clone(),
        config.management.audit_max_entries,
        env!("CARGO_PKG_VERSION"),
        auth_mode,
        config.server.tls_enabled,
    ));
    let management = ManagementServiceImpl::new(management_state);
    let management_interceptor = AuthInterceptor::new(auth_runtime);

    info!("Starting gRPC server on {}", addr);

    let readiness_index = service.index_handle();
    let readiness: Arc<dyn Fn() -> bool + Send + Sync> =
        Arc::new(move || readiness_index.is_ready());
    let max_message_bytes = config.server.grpc_max_message_bytes;

    // Start server with auth interceptor (GAP-001)
    let router = server_builder(&config)?
        .add_service(InterceptedService::new(
            AkidbServer::new(service)
                .max_decoding_message_size(max_message_bytes)
                .max_encoding_message_size(max_message_bytes),
            data_interceptor,
        ))
        .add_service(ManagementServiceServer::with_interceptor(
            management,
            management_interceptor,
        ))
        .add_optional_service(memory_service);
    let router = add_operational_services(router, &config, Some(readiness)).await?;
    serve_until(router, addr, stop_signal(), SHUTDOWN_DRAIN_TIMEOUT).await?;

    Ok(())
}

#[cfg(feature = "generation-s3")]
async fn run_generation_server(
    config: &AkiDbConfig,
    addr: SocketAddr,
    auth_runtime: AuthRuntime,
) -> Result<(), Box<dyn std::error::Error>> {
    validate_generation_paths(config)?;
    config.embedding.validate_egress_policy()?;
    let generation = &config.generation_serving;
    let generation_store = Arc::new(GenerationStore::open(&generation.generation_root)?);
    let materializer = Arc::new(GenerationMaterializer::new(
        generation_store,
        GenerationMaterializerConfig {
            max_vectors: generation.max_vectors,
            max_graph_nodes: generation.max_graph_nodes,
            max_graph_edges: generation.max_graph_edges,
            hnsw_m: config.index.hnsw_m as usize,
            hnsw_ef_construction: config.index.hnsw_ef_construction as usize,
            hnsw_ef_search: config.index.hnsw_ef_search as usize,
            vector_precision: VectorPrecision::parse(&config.index.vector_precision)?,
            distance_metric: DistanceMetric::parse(&config.index.metric)?,
            minimum_free_bytes_after_build: generation.minimum_free_bytes_after_build,
            estimated_build_overhead_percent: generation.estimated_build_overhead_percent,
            ..Default::default()
        },
    ));
    let state_storage = Arc::new(RocksDbBackend::open(&generation.control_rocksdb_path)?);
    let state = Arc::new(ServingStateStore::new(
        state_storage,
        generation.replica_id.clone(),
    )?);
    let controller = Arc::new(GenerationController::new(materializer, state));
    let collections = Arc::new(CollectionRegistry::new());
    let embedding_provider = build_optional_embedding_provider(config);
    let data_plane = GenerationDataPlane::new(
        controller,
        GenerationDataPlaneConfig {
            default_collection: generation.default_collection.clone(),
            slo_threshold_us: config
                .slo
                .reference
                .target_p95_ms
                .saturating_mul(1_000)
                .max(1),
            acl: config.auth.acl.clone(),
            filter_settings: config.index.filter.clone(),
            embedding_provider,
            access_log: AccessLog::spawn(&config.observability.access_log)?,
            admission: AdmissionController::new(&config.admission),
        },
    )?;
    let default_scope = KnowledgeScope::new(
        config.auth.acl.default_workspace.clone(),
        generation.default_collection.clone(),
    );
    data_plane.restore_scope(&default_scope)?;

    let fetcher = build_generation_fetcher(config)?;
    let metrics = Arc::new(SimpleMetricsSource::new());
    let governor = Arc::new(ResourceGovernor::new(
        ResourceGovernorConfig::default(),
        metrics,
    ));
    let admin_state = Arc::new(AdminState::new(governor));
    let auth_mode = auth_mode_name(config.auth.mode);
    let management_state = Arc::new(ManagementState::new(
        admin_state,
        collections,
        // Legacy mutable snapshots are not generation backups.
        None,
        Arc::new(StagingRegistry::default()),
        config.management.import_plan.clone(),
        config.management.audit_max_entries,
        env!("CARGO_PKG_VERSION"),
        auth_mode,
        config.server.tls_enabled,
    ));
    let management = ManagementServiceImpl::new(management_state);

    if generation.replica_control.enabled {
        #[cfg(not(feature = "generation-postgres"))]
        {
            return Err(
                "generation_serving.replica_control.enabled requires an akidb-server build with --features generation-postgres"
                    .into(),
            );
        }
        #[cfg(feature = "generation-postgres")]
        {
            let postgres_url = std::env::var(&generation.replica_control.postgres_url_env)
                .map_err(|_| {
                    format!(
                        "PostgreSQL authority URL is required in environment variable {}",
                        generation.replica_control.postgres_url_env
                    )
                })?;
            let worker = Arc::new(PostgresReplicaWorker::new(
                ReplicaWorkerConfig {
                    replica_id: generation.replica_id.clone(),
                    endpoint: generation.replica_control.endpoint.clone(),
                    failure_domain: generation.replica_control.failure_domain.clone(),
                    workspace_id: config.auth.acl.default_workspace.clone(),
                    collection: generation.default_collection.clone(),
                    postgres_url,
                    postgres_tls_mode: generation.replica_control.postgres_tls_mode,
                    postgres_ca_certificate_path: generation
                        .replica_control
                        .postgres_ca_certificate_path
                        .as_ref()
                        .map(PathBuf::from),
                    poll_interval: std::time::Duration::from_millis(
                        generation.replica_control.poll_interval_ms,
                    ),
                    heartbeat_interval: std::time::Duration::from_millis(
                        generation.replica_control.heartbeat_interval_ms,
                    ),
                    index_format_version: generation.replica_control.index_format_version.clone(),
                    supported_graph_schema_versions: generation
                        .replica_control
                        .supported_graph_schema_versions
                        .clone(),
                    generation_gc_enabled: generation.replica_control.generation_gc_enabled,
                    generation_gc_interval: std::time::Duration::from_millis(
                        generation.replica_control.generation_gc_interval_ms,
                    ),
                    generation_gc_minimum_age: std::time::Duration::from_millis(
                        generation.replica_control.generation_gc_minimum_age_ms,
                    ),
                    generation_gc_dry_run: generation.replica_control.generation_gc_dry_run,
                    software_version: env!("CARGO_PKG_VERSION").to_string(),
                },
                Arc::new(data_plane.clone()),
                fetcher,
            )?);
            let worker_task = tokio::spawn(worker.run());
            info!(
                %addr,
                replica_id = %generation.replica_id,
                endpoint = %generation.replica_control.endpoint,
                failure_domain = %generation.replica_control.failure_domain,
                "Starting PostgreSQL-authoritative immutable generation replica"
            );
            let max_message_bytes = config.server.grpc_max_message_bytes;
            let router = server_builder(config)?
                .add_service(InterceptedService::new(
                    AkidbServer::new(data_plane)
                        .max_decoding_message_size(max_message_bytes)
                        .max_encoding_message_size(max_message_bytes),
                    AuthInterceptor::new(auth_runtime.clone()),
                ))
                .add_service(ManagementServiceServer::with_interceptor(
                    management,
                    AuthInterceptor::new(auth_runtime),
                ));
            // Stop the replica worker when the signal arrives so it does not keep
            // advertising a replica whose listener is already closed. Install the
            // signal handlers before the listener is bound.
            let worker_abort = worker_task.abort_handle();
            let stop = stop_signal();
            let result = serve_until(
                add_operational_services(router, config, None).await?,
                addr,
                async move {
                    stop.await;
                    worker_abort.abort();
                },
                SHUTDOWN_DRAIN_TIMEOUT,
            )
            .await;
            worker_task.abort();
            result?;
        }
    } else {
        let control_auth_runtime = AuthRuntime::bootstrap_generation_control(
            akidb_common::config::AuthConfig {
                mode: AuthMode::Required,
                token_file: generation.control_token_file.clone(),
                token: generation.control_token.clone(),
                acl: config.auth.acl.clone(),
                ..akidb_common::config::AuthConfig::default()
            },
            &addr.ip().to_string(),
        )
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
        if auth_runtime.token.is_some() && auth_runtime.token == control_auth_runtime.token {
            return Err(
                "generation-control token must differ from the read data-plane token".into(),
            );
        }
        let generation_management =
            GenerationManagementServiceImpl::new(Arc::new(data_plane.clone()), fetcher);
        info!(
            %addr,
            replica_id = %generation.replica_id,
            "Starting immutable single-node generation serving preview"
        );
        let max_message_bytes = config.server.grpc_max_message_bytes;
        let router = server_builder(config)?
            .add_service(InterceptedService::new(
                AkidbServer::new(data_plane)
                    .max_decoding_message_size(max_message_bytes)
                    .max_encoding_message_size(max_message_bytes),
                AuthInterceptor::new(auth_runtime.clone()),
            ))
            .add_service(GenerationManagementServer::with_interceptor(
                generation_management,
                AuthInterceptor::new(control_auth_runtime),
            ))
            .add_service(ManagementServiceServer::with_interceptor(
                management,
                AuthInterceptor::new(auth_runtime),
            ));
        serve_until(
            add_operational_services(router, config, None).await?,
            addr,
            stop_signal(),
            SHUTDOWN_DRAIN_TIMEOUT,
        )
        .await?;
    }
    Ok(())
}

fn server_builder(config: &AkiDbConfig) -> Result<Server, Box<dyn std::error::Error>> {
    let mut builder = Server::builder()
        .tcp_nodelay(true)
        .http2_keepalive_interval(Some(Duration::from_secs(60)))
        .http2_keepalive_timeout(Some(Duration::from_secs(20)));
    if config.server.tls_enabled {
        let cert_path = config
            .server
            .tls_cert_path
            .as_deref()
            .ok_or("server.tls_cert_path is required when TLS is enabled")?;
        let key_path = config
            .server
            .tls_key_path
            .as_deref()
            .ok_or("server.tls_key_path is required when TLS is enabled")?;
        let certificate = std::fs::read(cert_path)?;
        let private_key = std::fs::read(key_path)?;
        builder = builder.tls_config(
            ServerTlsConfig::new().identity(Identity::from_pem(certificate, private_key)),
        )?;
    }
    Ok(builder)
}

/// Attach the optional operational services (standard `grpc.health.v1`
/// protocol and server reflection) to a composed router.
///
/// `readiness` drives the health service's overall ("") status; pass `None`
/// when the server has no live readiness signal (generation serving restores
/// its scope synchronously before serving) to report SERVING from startup.
async fn add_operational_services(
    mut router: Router,
    config: &AkiDbConfig,
    readiness: Option<Arc<dyn Fn() -> bool + Send + Sync>>,
) -> Result<Router, Box<dyn std::error::Error>> {
    info!(
        grpc_health = config.server.grpc_health_enabled,
        grpc_reflection = config.server.grpc_reflection_enabled,
        "Operational gRPC services"
    );
    if config.server.grpc_health_enabled {
        let (reporter, health_service) = tonic_health::server::health_reporter();
        match readiness {
            Some(readiness) => {
                tokio::spawn(health_watch_task(reporter, readiness));
            }
            None => {
                reporter
                    .set_service_status("", tonic_health::ServingStatus::Serving)
                    .await;
            }
        }
        router = router.add_service(health_service);
    }
    if config.server.grpc_reflection_enabled {
        // Register the health descriptor set as well so reflection-based
        // tooling (grpcurl) can resolve grpc.health.v1 alongside akidb.v1.
        let mut builder = tonic_reflection::server::Builder::configure()
            .register_encoded_file_descriptor_set(akidb_proto::FILE_DESCRIPTOR_SET);
        if config.server.grpc_health_enabled {
            builder =
                builder.register_encoded_file_descriptor_set(tonic_health::pb::FILE_DESCRIPTOR_SET);
        }
        router = router.add_service(builder.build_v1()?);
    }
    Ok(router)
}

/// Keep the standard health protocol's overall ("") status in sync with the
/// shard's index readiness, mirroring the custom `Akidb/Health` RPC.
async fn health_watch_task(
    reporter: tonic_health::server::HealthReporter,
    readiness: Arc<dyn Fn() -> bool + Send + Sync>,
) {
    loop {
        let status = if readiness() {
            tonic_health::ServingStatus::Serving
        } else {
            tonic_health::ServingStatus::NotServing
        };
        reporter.set_service_status("", status).await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

/// How often the shard checks whether tombstone compaction is due.
const TOMBSTONE_COMPACTION_CHECK_INTERVAL: Duration = Duration::from_secs(60);

/// Whether tombstone-driven compaction should run now.
///
/// Driven by `index.rebuild.tombstone_ratio_trigger`, `index.tombstone.max_count`,
/// and `index.rebuild.preferred_hours`. An empty `preferred_hours` means
/// compaction may run at any hour.
fn tombstone_compaction_due(
    ratio_trigger: f32,
    max_count: u64,
    tombstoned: u64,
    total: u64,
    preferred_hours: &[u8],
    current_hour: u8,
) -> bool {
    if total == 0 || tombstoned == 0 {
        return false;
    }
    if !preferred_hours.is_empty() && !preferred_hours.contains(&current_hour) {
        return false;
    }
    let ratio = tombstoned as f32 / total as f32;
    ratio >= ratio_trigger || tombstoned >= max_count
}

/// Periodically compact tombstones so deleted ids stop widening the ANN
/// candidate window and consuming index slots (see the `index.rebuild` and
/// `index.tombstone` settings).
async fn start_tombstone_compaction_task<I>(
    index: Arc<I>,
    rebuild: RebuildSettings,
    tombstone: TombstoneSettings,
) -> JoinHandle<()>
where
    I: VectorIndex + 'static,
{
    let index = Arc::clone(&index);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(TOMBSTONE_COMPACTION_CHECK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let tombstoned = index.tombstoned_count();
            let total = index.total_count();
            let current_hour = Local::now().hour() as u8;
            if !tombstone_compaction_due(
                rebuild.tombstone_ratio_trigger,
                tombstone.max_count,
                tombstoned,
                total,
                &rebuild.preferred_hours,
                current_hour,
            ) {
                continue;
            }
            match index.compact_tombstones() {
                Ok(removed) if removed > 0 => {
                    info!(removed, "tombstone compaction completed");
                }
                Ok(_) => {}
                Err(error) => warn!(%error, "tombstone compaction failed"),
            }
        }
    })
}

async fn start_metrics_server(
    address: SocketAddr,
) -> Result<JoinHandle<()>, Box<dyn std::error::Error>> {
    let listener = TcpListener::bind(address).await?;
    info!(%address, "AkiDB Prometheus endpoint listening");
    Ok(tokio::spawn(async move {
        loop {
            let (stream, _) = match listener.accept().await {
                Ok(value) => value,
                Err(error) => {
                    // Accept errors are per-connection (a reset, a file
                    // descriptor limit hit): breaking out here would silently
                    // stop metrics for the rest of the process lifetime, so log
                    // and back off briefly instead of exiting the loop.
                    warn!(%error, "AkiDB metrics listener failed to accept");
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    continue;
                }
            };
            tokio::spawn(async move {
                let connection = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service_fn(metrics_response));
                if let Err(error) = connection.await {
                    warn!(%error, "AkiDB metrics connection failed");
                }
            });
        }
    }))
}

async fn metrics_response(
    request: HyperRequest<hyper::body::Incoming>,
) -> Result<HyperResponse<Full<Bytes>>, Infallible> {
    let response = match (request.method(), request.uri().path()) {
        (&Method::GET, "/metrics") => HyperResponse::builder()
            .header("content-type", "text/plain; version=0.0.4; charset=utf-8")
            .header("cache-control", "no-store")
            .body(Full::new(Bytes::from(export_metrics())))
            .expect("static metrics response is valid"),
        (&Method::GET, "/healthz") => HyperResponse::builder()
            .header("content-type", "application/json")
            .body(Full::new(Bytes::from_static(br#"{"status":"alive"}"#)))
            .expect("static health response is valid"),
        _ => HyperResponse::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Full::new(Bytes::from_static(b"not found")))
            .expect("static not-found response is valid"),
    };
    Ok(response)
}

#[cfg(feature = "generation-s3")]
fn build_generation_fetcher(
    config: &AkiDbConfig,
) -> Result<Arc<dyn GenerationBundleFetcher>, Box<dyn std::error::Error>> {
    let generation = &config.generation_serving;
    let allowed_buckets: HashSet<String> = if generation.allowed_buckets.is_empty() {
        HashSet::from([config.storage.seaweedfs.bucket.clone()])
    } else {
        generation.allowed_buckets.iter().cloned().collect()
    };
    let fetcher: Arc<dyn GenerationBundleFetcher> = match generation.bundle_source {
        GenerationBundleSource::S3 => Arc::new(S3GenerationBundleFetcher::for_seaweedfs(
            &config.storage.seaweedfs,
            generation.s3_region.clone(),
            S3GenerationBundleFetcherConfig {
                allowed_buckets,
                download_directory: PathBuf::from(&generation.download_path),
                max_bundle_size_bytes: generation.max_bundle_size_bytes,
                require_version_or_digest_key: generation.require_version_or_digest_key,
            },
        )?),
        GenerationBundleSource::LocalMirror => {
            let mirror = generation.bundle_mirror_path.as_deref().ok_or_else(|| {
                akidb_grpc::GenerationFetchError::Rejected(
                    "generation_serving.bundle_mirror_path is required for local_mirror"
                        .to_string(),
                )
            })?;
            Arc::new(LocalMirrorGenerationBundleFetcher::new(
                LocalMirrorGenerationBundleFetcherConfig {
                    mirror_directory: PathBuf::from(mirror),
                    download_directory: PathBuf::from(&generation.download_path),
                    allowed_buckets,
                    max_bundle_size_bytes: generation.max_bundle_size_bytes,
                    require_version_or_digest_key: generation.require_version_or_digest_key,
                },
            )?)
        }
    };
    Ok(fetcher)
}

#[cfg(feature = "generation-s3")]
fn auth_mode_name(mode: AuthMode) -> &'static str {
    match mode {
        AuthMode::LoopbackOptional => "loopback_optional",
        AuthMode::Required => "required",
        AuthMode::Disabled => "disabled",
    }
}

#[cfg(feature = "generation-s3")]
fn build_optional_embedding_provider(config: &AkiDbConfig) -> Option<Arc<dyn EmbeddingProvider>> {
    if !config.embedding.enabled {
        return None;
    }
    match tokio::task::block_in_place(|| AxEngineEmbedding::new(config.embedding.clone())) {
        Ok(embedding) => {
            info!(
                "Embedding provider enabled: model={}, url={}",
                config.embedding.model, config.embedding.url
            );
            Some(Arc::new(AxEngineProvider::new(embedding)))
        }
        Err(error) => {
            warn!(
                "Failed to create embedding provider: {}. TextSearch will be unavailable.",
                error
            );
            None
        }
    }
}

#[cfg(any(feature = "generation-s3", test))]
fn validate_generation_paths(config: &AkiDbConfig) -> Result<(), Box<dyn std::error::Error>> {
    let generation = &config.generation_serving;
    if generation.replica_id.trim().is_empty() {
        return Err("generation_serving.replica_id is required when enabled".into());
    }
    if generation.default_collection.trim().is_empty() {
        return Err("generation_serving.default_collection must not be empty".into());
    }
    if generation.max_vectors == 0
        || generation.max_graph_nodes == 0
        || generation.max_graph_edges == 0
    {
        return Err("generation serving index limits must be greater than zero".into());
    }
    match generation.bundle_source {
        GenerationBundleSource::S3 if generation.bundle_mirror_path.is_some() => {
            return Err(
                "generation_serving.bundle_mirror_path requires bundle_source=local_mirror".into(),
            );
        }
        GenerationBundleSource::LocalMirror
            if generation
                .bundle_mirror_path
                .as_deref()
                .is_none_or(|path| path.trim().is_empty() || path.trim() != path) =>
        {
            return Err(
                "generation_serving.bundle_mirror_path is required for local_mirror".into(),
            );
        }
        _ => {}
    }
    if !(100..=1000).contains(&generation.estimated_build_overhead_percent) {
        return Err(
            "generation_serving.estimated_build_overhead_percent must be between 100 and 1000"
                .into(),
        );
    }
    if generation.replica_control.enabled {
        if !is_valid_env_name(&generation.replica_control.postgres_url_env) {
            return Err(
                "generation_serving.replica_control.postgres_url_env must be a valid environment variable name"
                    .into(),
            );
        }
        for (field, value) in [
            (
                "generation_serving.replica_control.endpoint",
                generation.replica_control.endpoint.as_str(),
            ),
            (
                "generation_serving.replica_control.failure_domain",
                generation.replica_control.failure_domain.as_str(),
            ),
            (
                "generation_serving.replica_control.index_format_version",
                generation.replica_control.index_format_version.as_str(),
            ),
        ] {
            if value.trim().is_empty() || value.trim() != value {
                return Err(format!("{field} must be non-empty canonical text").into());
            }
        }
        if generation.replica_control.poll_interval_ms == 0
            || generation.replica_control.heartbeat_interval_ms == 0
        {
            return Err("generation replica poll and heartbeat intervals must be positive".into());
        }
        if generation.replica_control.generation_gc_enabled
            && (generation.replica_control.generation_gc_interval_ms == 0
                || generation.replica_control.generation_gc_minimum_age_ms == 0)
        {
            return Err("enabled generation GC requires positive interval and minimum age".into());
        }
        if generation
            .replica_control
            .supported_graph_schema_versions
            .is_empty()
            || generation
                .replica_control
                .supported_graph_schema_versions
                .iter()
                .any(|version| version.trim().is_empty() || version.trim() != version)
        {
            return Err(
                "generation replica must declare canonical supported graph schema versions".into(),
            );
        }
        #[cfg(not(feature = "generation-postgres"))]
        return Err(
            "generation_serving.replica_control.enabled requires --features generation-postgres"
                .into(),
        );
    }

    let mut configured = vec![
        PathBuf::from(&generation.generation_root),
        PathBuf::from(&generation.control_rocksdb_path),
        PathBuf::from(&generation.download_path),
    ];
    if let Some(mirror) = &generation.bundle_mirror_path {
        configured.push(PathBuf::from(mirror));
    }
    for path in &configured {
        std::fs::create_dir_all(path)?;
    }
    let canonical: Vec<PathBuf> = configured
        .iter()
        .map(std::fs::canonicalize)
        .collect::<Result<_, _>>()?;
    for (index, path) in canonical.iter().enumerate() {
        for other in canonical.iter().skip(index + 1) {
            if path.starts_with(other) || other.starts_with(path) {
                return Err(format!(
                    "generation data paths must be distinct and non-overlapping: {} and {}",
                    path.display(),
                    other.display()
                )
                .into());
            }
        }
    }
    Ok(())
}

#[cfg(any(feature = "generation-s3", test))]
fn is_valid_env_name(value: &str) -> bool {
    let mut chars = value.chars();
    matches!(chars.next(), Some('_' | 'A'..='Z' | 'a'..='z'))
        && chars.all(|character| matches!(character, '_' | 'A'..='Z' | 'a'..='z' | '0'..='9'))
}

/// Run AkiDB as an MCP server over stdio (newline-delimited JSON-RPC), sharing
/// the same storage, index, and embedding setup as the gRPC server.
pub async fn run_mcp(args: Args) -> Result<(), Box<dyn std::error::Error>> {
    // MCP speaks JSON-RPC on stdout, so logs must go to stderr and never stdout.
    let log_level = match args.log_level.as_str() {
        "trace" => Level::TRACE,
        "debug" => Level::DEBUG,
        "warn" => Level::WARN,
        "error" => Level::ERROR,
        _ => Level::INFO,
    };
    FmtSubscriber::builder()
        .with_max_level(log_level)
        .with_writer(std::io::stderr)
        .with_target(true)
        .init();

    let mut config = if args.config.exists() {
        toml::from_str::<AkiDbConfig>(&std::fs::read_to_string(&args.config)?)?
    } else {
        AkiDbConfig::default()
    };
    if args.require_local_embeddings {
        config.embedding.require_local_embeddings = true;
    }
    if config.generation_serving.enabled {
        return Err(
            "generation serving is currently available only on the authenticated gRPC data plane; MCP startup is refused to prevent a mutable-path bypass"
                .into(),
        );
    }
    if config.memory.enabled {
        validate_memory_paths(&config)?;
    }

    let service = Arc::new(build_service(&config)?);
    let memory = if config.memory.enabled {
        let auth_runtime = AuthRuntime::bootstrap(config.auth.clone(), "127.0.0.1")
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
        let memory_service = Arc::new(build_memory_service(&config, &auth_runtime)?);
        let mut authentication = tonic::Request::new(());
        if let Ok(token) = std::env::var("AKIDB_MCP_AUTH_TOKEN") {
            let token = token.trim();
            if !token.is_empty() {
                authentication
                    .metadata_mut()
                    .insert("authorization", format!("Bearer {token}").parse()?);
            }
        }
        let auth_context = auth_runtime
            .authorize_memory(authentication.metadata())
            .map_err(|status| {
                std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    format!(
                        "authoritative Memory MCP authentication failed: {}; set AKIDB_MCP_AUTH_TOKEN to a configured principal credential",
                        status.message()
                    ),
                )
            })?;
        let workspace_id = if config.auth.memory.workspace_id.trim().is_empty() {
            config.auth.acl.default_workspace.clone()
        } else {
            config.auth.memory.workspace_id.trim().to_string()
        };
        let namespace = canonical_mcp_env("AKIDB_MCP_MEMORY_NAMESPACE", "mcp/default")?;
        let request_purpose = canonical_mcp_env("AKIDB_MCP_MEMORY_PURPOSE", "agent-memory")?;
        let delegated_agent_id = optional_canonical_mcp_env("AKIDB_MCP_MEMORY_AGENT")?;
        for capability in ["memory.remember", "memory.recall"] {
            auth_context
                .authorize_scope(
                    &workspace_id,
                    &namespace,
                    &request_purpose,
                    delegated_agent_id.as_deref(),
                    capability,
                )
                .map_err(|status| {
                    std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        format!(
                            "authoritative Memory MCP defaults are outside principal grants for {capability}: {}",
                            status.message()
                        ),
                    )
                })?;
        }
        Some(Arc::new(
            AuthoritativeMemoryMcp::new(
                memory_service,
                auth_context,
                workspace_id,
                namespace,
                request_purpose,
                delegated_agent_id,
            )
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?,
        ))
    } else {
        None
    };
    info!(
        authoritative_memory_preview = memory.is_some(),
        "AkiDB MCP server ready on stdio"
    );
    akidb_grpc::mcp::run_stdio_with_memory(service, memory).await?;
    Ok(())
}

fn canonical_mcp_env(name: &str, default: &str) -> Result<String, Box<dyn std::error::Error>> {
    let value = std::env::var(name).unwrap_or_else(|_| default.to_string());
    if value.trim().is_empty() || value.trim() != value {
        return Err(format!("{name} must be non-empty canonical text").into());
    }
    Ok(value)
}

fn optional_canonical_mcp_env(name: &str) -> Result<Option<String>, Box<dyn std::error::Error>> {
    let Ok(value) = std::env::var(name) else {
        return Ok(None);
    };
    if value.trim().is_empty() || value.trim() != value {
        return Err(format!("{name} must be non-empty canonical text when set").into());
    }
    Ok(Some(value))
}

fn build_memory_service(
    config: &AkiDbConfig,
    auth_runtime: &AuthRuntime,
) -> Result<MemoryServiceImpl<RocksDbBackend>, Box<dyn std::error::Error>> {
    std::fs::create_dir_all(&config.memory.rocksdb_path)?;
    let backend = Arc::new(RocksDbBackend::open(&config.memory.rocksdb_path)?);
    let ledger = Arc::new(MemoryLedger::new(
        backend,
        auth_runtime.memory_access_verifier(),
    ));
    let system_access_proof = auth_runtime
        .memory_system_access_proof()
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    MemoryServiceImpl::new(
        ledger,
        system_access_proof,
        config.memory.clone(),
        config.auth.mode == AuthMode::Disabled || config.auth.memory.allow_unauthenticated_loopback,
        false,
    )
    .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error).into())
}

fn validate_memory_paths(config: &AkiDbConfig) -> Result<(), Box<dyn std::error::Error>> {
    let memory = future_canonical_path(Path::new(&config.memory.rocksdb_path))?;
    let storage = PathBuf::from(&config.storage.rocksdb_path);
    let mut other_paths = vec![
        ("storage.rocksdb_path", storage.clone()),
        (
            "mutable snapshot path",
            storage
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("snapshots"),
        ),
    ];
    if config.storage.wal_enabled {
        other_paths.push(("storage.wal_path", PathBuf::from(&config.storage.wal_path)));
    }
    if config.sql.enabled && config.sql.backend.eq_ignore_ascii_case(SQLITE_BACKEND) {
        other_paths.push(("sql.sqlite_path", PathBuf::from(&config.sql.sqlite_path)));
    }
    for (label, configured) in other_paths {
        let other = future_canonical_path(&configured)?;
        if memory.starts_with(&other) || other.starts_with(&memory) {
            return Err(format!(
                "memory.rocksdb_path must not overlap {label}: {} and {}",
                memory.display(),
                other.display()
            )
            .into());
        }
    }
    Ok(())
}

fn future_canonical_path(path: &Path) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if path.as_os_str().is_empty() || path.components().any(|part| part == Component::ParentDir) {
        return Err("configured data paths must be non-empty and contain no '..' traversal".into());
    }
    let mut unresolved = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut suffix = Vec::new();
    while !unresolved.exists() {
        let component = unresolved
            .file_name()
            .ok_or("configured data path has no resolvable ancestor")?
            .to_os_string();
        suffix.push(component);
        unresolved = unresolved
            .parent()
            .ok_or("configured data path has no resolvable parent")?
            .to_path_buf();
    }
    let mut resolved = std::fs::canonicalize(unresolved)?;
    for component in suffix.into_iter().rev() {
        resolved.push(component);
    }
    Ok(resolved)
}

/// Snapshot directory beside the RocksDB directory, not inside it.
fn hnsw_snapshot_dir(rocksdb_path: &Path) -> PathBuf {
    let mut name = rocksdb_path
        .file_name()
        .unwrap_or_else(|| std::ffi::OsStr::new("rocksdb"))
        .to_os_string();
    name.push(".");
    name.push(HNSW_SNAPSHOT_DIR);
    match rocksdb_path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(name),
        _ => PathBuf::from(name),
    }
}

/// Build a fully-wired AkiDbService (storage, index, vector reload, embedding
/// provider, lexical rebuild) from config. Shared by the gRPC and MCP entry
/// points.
fn build_service(
    config: &AkiDbConfig,
) -> Result<AkiDbService<HnswIndex, RocksDbBackend>, Box<dyn std::error::Error>> {
    // Zero-external-egress policy: refuse to start when the operator pinned
    // loopback-only embeddings but the endpoint points elsewhere.
    config.embedding.validate_egress_policy()?;

    // Initialize storage
    let rocksdb_path = config.storage.rocksdb_path.clone();
    info!("Initializing RocksDB at {}", rocksdb_path);
    std::fs::create_dir_all(&rocksdb_path)?;
    let storage = Arc::new(RocksDbBackend::open(&rocksdb_path)?);

    // Initialize ID mapping
    let id_mapping = Arc::new(IdMapping::new(storage.clone(), "default"));

    // Initialize vector index
    let precision = VectorPrecision::parse(&config.index.vector_precision)?;
    let metric = DistanceMetric::parse(&config.index.metric)?;
    let hnsw_config = HnswConfig {
        dimensions: config.slo.reference.dimensions,
        capacity: config.slo.reference.vectors_per_shard,
        m: config.index.hnsw_m as usize,
        ef_construction: config.index.hnsw_ef_construction as usize,
        ef_search: config.index.hnsw_ef_search as usize,
        precision,
        metric,
    };
    info!(
        precision = ?precision,
        metric = ?metric,
        "Vector index initialized (HNSW mode)"
    );

    let mut stored_vectors = id_mapping.load_active_vectors_with_mapping_ids()?;
    let durable_count = stored_vectors.len() as u64;
    let graph_index = Arc::new(NativeGraphIndex::new(storage.clone()));
    let bootstrap_graph = graph_index.is_empty()?;
    let reconcile = config.index.rebuild.reconcile_at_startup;
    let mut projection_check = None;
    let snapshot_dir = hnsw_snapshot_dir(Path::new(&rocksdb_path));
    let reload_hnsw = |stored_vectors: &mut [(StoredVectorEntry, akidb_common::InternalId)]|
     -> Result<Arc<HnswIndex>, Box<dyn std::error::Error>> {
        const REBUILD_ID_BATCH_SIZE: usize = 64;

        if !stored_vectors.is_empty() {
            info!(
                "Reloading {} persisted vectors into HNSW index",
                stored_vectors.len()
            );
        }
        let index = Arc::new(HnswIndex::new(hnsw_config.clone())?);
        let mut refs = Vec::with_capacity(stored_vectors.len());
        let mut changed_ids = Vec::new();
        for (stored, mapping_id) in stored_vectors {
            let vector_id = VectorId::new(&stored.external_id);
            let internal_id = index.insert(&vector_id, &stored.vector).map_err(|error| {
                format!(
                    "failed to reload persisted vector '{}' into the HNSW index: {error}",
                    stored.external_id
                )
            })?;
            if *mapping_id != internal_id || stored.internal_id != internal_id.0 {
                changed_ids.push((vector_id, internal_id));
                *mapping_id = internal_id;
                stored.internal_id = internal_id.0;
            }
            refs.push(DurableVectorRef {
                external_id: stored.external_id.as_str(),
                internal_id: internal_id.0,
                vector: stored.vector.as_slice(),
            });
        }
        // No queries can reach the replacement index until all assignments
        // are durable. A partially committed rebuild can retry from RocksDB.
        for assignments in changed_ids.chunks(REBUILD_ID_BATCH_SIZE) {
            id_mapping.remap_index_ids(assignments).map_err(|error| {
                format!(
                    "failed to restore HNSW ID mappings in batch beginning with '{}': {error}",
                    assignments[0].0
                )
            })?;
        }
        if !refs.is_empty() {
            info!(
                vectors = refs.len(),
                remapped = changed_ids.len(),
                "Reloaded persisted vectors into HNSW index"
            );
            let fingerprint = durable_vector_fingerprint(&refs);
            if let Err(error) = index.save_snapshot(&snapshot_dir, &fingerprint) {
                warn!(%error, "Failed to persist HNSW snapshot after reload");
            }
        }
        Ok(index)
    };
    let index = if snapshot_dir.join("manifest.json").is_file() {
        // Both checks read the same durable rows. Keep the graph observation
        // only if no RocksDB writes intervene before reconciliation.
        let loaded = std::thread::scope(|scope| {
            let check = if reconcile && !bootstrap_graph {
                let sequence = storage.inner().latest_sequence_number();
                let worker = std::thread::Builder::new().spawn_scoped(scope, || {
                    AkiDbService::<HnswIndex, RocksDbBackend>::prepare_projection_check(
                        graph_index.as_ref(),
                        stored_vectors.iter().map(|(stored, _)| stored),
                    )
                });
                match worker {
                    Ok(worker) => Some((sequence, worker)),
                    Err(error) => {
                        warn!(%error, "deferring graph validation to post-recovery scan");
                        None
                    }
                }
            } else {
                None
            };
            let payload_fingerprint = durable_vector_fingerprint(
                &stored_vectors
                    .iter()
                    .map(|(stored, _)| DurableVectorRef {
                        external_id: stored.external_id.as_str(),
                        internal_id: stored.internal_id,
                        vector: stored.vector.as_slice(),
                    })
                    .collect::<Vec<_>>(),
            );
            let loaded =
                HnswIndex::load_snapshot(&snapshot_dir, &hnsw_config, &payload_fingerprint);
            projection_check = check.map(|(sequence, worker)| {
                let snapshot = worker
                    .join()
                    .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
                (sequence, snapshot)
            });
            loaded
        });
        match loaded {
            Ok(index)
                if stored_vectors.iter().all(|(stored, mapping_id)| {
                    stored.internal_id == mapping_id.0
                        && index.external_id_maps_to(&stored.external_id, stored.internal_id)
                }) =>
            {
                info!(
                    vectors = stored_vectors.len(),
                    path = %snapshot_dir.display(),
                    "Loaded persisted HNSW snapshot"
                );
                Arc::new(index)
            }
            Ok(_) => {
                warn!("HNSW snapshot mappings do not match durable vectors; rebuilding");
                reload_hnsw(&mut stored_vectors)?
            }
            Err(error) => {
                warn!(
                    %error,
                    "HNSW snapshot rejected; rebuilding from stored vectors"
                );
                reload_hnsw(&mut stored_vectors)?
            }
        }
    } else {
        reload_hnsw(&mut stored_vectors)?
    };

    // Create gRPC service
    let admission = AdmissionController::new(&config.admission);
    if admission.is_enabled() {
        info!(
            search_permits = config.admission.search_permits,
            mutation_permits = config.admission.mutation_permits,
            acquire_timeout_ms = config.admission.acquire_timeout_ms,
            "Shard-side admission control enabled"
        );
    }
    let mut service = AkiDbService::new(index, id_mapping, "default")
        .with_graph_index(graph_index.clone())
        .with_acl(config.auth.acl.clone())
        .with_filter_settings(config.index.filter.clone())
        .with_embedding_model_id(config.embedding.model.clone())
        .with_admission(admission);
    service.seed_collection_schema(
        config.slo.reference.dimensions as u32,
        &config.index.metric,
        &config.index.vector_precision,
        &config.embedding.model,
    );
    info!("Native graph index enabled");

    // Reuse the validated active rows before the SQL adapter consumes them.
    // On an empty graph there are no stale nodes or manifests to retire.
    if bootstrap_graph && !stored_vectors.is_empty() {
        let chunks = service
            .bootstrap_graph_from_vectors(stored_vectors.iter().map(|(stored, _)| stored))?;
        info!(
            chunks,
            "Bootstrapped native graph projections from persisted vectors"
        );
    }
    if reconcile && projection_check.is_none() {
        let sequence = storage.inner().latest_sequence_number();
        let snapshot = AkiDbService::<HnswIndex, RocksDbBackend>::prepare_projection_check(
            graph_index.as_ref(),
            stored_vectors.iter().map(|(stored, _)| stored),
        );
        projection_check = Some((sequence, snapshot));
    }

    if config.sql.enabled {
        let sql_vectors: Vec<_> = stored_vectors
            .into_iter()
            .map(|(stored, _)| stored)
            .collect();
        if config.sql.backend.eq_ignore_ascii_case(SQLITE_BACKEND) {
            let sqlite_path = PathBuf::from(&config.sql.sqlite_path);
            if let Some(parent) = sqlite_path.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)?;
            }
            let sql_index = Arc::new(SqliteMetadataIndex::open(&sqlite_path)?);
            service = service.with_metadata_sql_index(sql_index);
            let rebuilt = service
                .rebuild_sql_metadata_index_from_vectors(&sql_vectors)
                .unwrap_or_else(|error| {
                    warn!(
                        %error,
                        "SQL metadata rebuild failed; structured retrieval may be incomplete"
                    );
                    0
                });
            info!(
                path = %sqlite_path.display(),
                records = rebuilt,
                "SQLite metadata adapter enabled"
            );
        } else if config.sql.backend.eq_ignore_ascii_case(POSTGRES_BACKEND) {
            #[cfg(feature = "postgres")]
            {
                let postgres_url = config.sql.postgres_url.as_deref().ok_or_else(|| {
                    "sql.postgres_url is required when sql.backend = 'postgres'".to_string()
                })?;
                let sql_index = Arc::new(PostgresMetadataIndex::connect(postgres_url)?);
                service = service.with_metadata_sql_index(sql_index);
                let rebuilt = service
                    .rebuild_sql_metadata_index_from_vectors(&sql_vectors)
                    .unwrap_or_else(|error| {
                        warn!(
                            %error,
                            "SQL metadata rebuild failed; structured retrieval may be incomplete"
                        );
                        0
                    });
                info!(records = rebuilt, "PostgreSQL metadata adapter enabled");
            }
            #[cfg(not(feature = "postgres"))]
            {
                return Err(
                    "sql.backend = 'postgres' requires building akidb-server with --features postgres"
                        .into(),
                );
            }
        } else {
            return Err(format!(
                "unsupported SQL metadata backend '{}'; expected '{}' or '{}'",
                config.sql.backend, SQLITE_BACKEND, POSTGRES_BACKEND
            )
            .into());
        }
    } else {
        drop(stored_vectors);
    }

    // Wire embedding provider if enabled
    if config.embedding.enabled {
        match tokio::task::block_in_place(|| AxEngineEmbedding::new(config.embedding.clone())) {
            Ok(embedding) => {
                let provider = Arc::new(AxEngineProvider::new(embedding));
                service = service.with_embedding_provider(provider);
                info!(
                    "Embedding provider enabled: model={}, url={}",
                    config.embedding.model, config.embedding.url
                );
            }
            Err(e) => {
                warn!(
                    "Failed to create embedding provider: {}. TextSearch will be unavailable.",
                    e
                );
            }
        }
    }

    // Rebuild the lexical index / document store from persisted source text so
    // hybrid retrieval and context packing work after a restart.
    let loaded = service.try_rebuild_lexical_index()?;
    if loaded > 0 {
        info!("Rebuilt lexical index from {} persisted documents", loaded);
    }

    service.recover_document_projections()?;
    service.recover_graph_deletes()?;
    service.recover_graph_refreshes()?;

    // Reconcile the derived projections against durable storage so partial
    // failures from a previous run cannot drift permanently.
    if reconcile {
        match projection_check {
            Some((sequence, snapshot)) if sequence == storage.inner().latest_sequence_number() => {
                service.reconcile_projections_from_snapshot(snapshot, true);
            }
            // HNSW remapping or marker replay may have changed the graph or
            // its inputs. Check the post-recovery state instead.
            _ => {
                service.reconcile_projections_from_count(durable_count, true);
            }
        }
    }

    // ADR-0009 emit-only access records. Off by default; when enabled the
    // spool writer runs on the shared runtime and the data plane only does a
    // non-blocking enqueue.
    let access_log = AccessLog::spawn(&config.observability.access_log)?;
    if access_log.is_enabled() {
        info!(
            directory = %config.observability.access_log.directory,
            "Access-record emission enabled (spool sink)"
        );
        service = service.with_access_log(access_log);
    }

    Ok(service)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn tombstone_compaction_triggers_on_ratio_or_count_within_hours() {
        // 10% of 1M tombstoned hits the ratio trigger.
        assert!(tombstone_compaction_due(
            0.10,
            100_000,
            100_000,
            1_000_000,
            &[],
            12
        ));
        // Below both the ratio trigger and the absolute cap: no compaction.
        assert!(!tombstone_compaction_due(
            0.10,
            100_000,
            5_000,
            1_000_000,
            &[],
            12
        ));
        // The absolute tombstone cap fires even at a tiny ratio.
        assert!(tombstone_compaction_due(
            0.10,
            100_000,
            100_000,
            10_000_000,
            &[],
            12
        ));
        // Outside the preferred hours nothing runs; empty hours means any hour.
        assert!(!tombstone_compaction_due(
            0.10,
            100_000,
            100_000,
            1_000_000,
            &[2, 3, 4],
            12
        ));
        assert!(tombstone_compaction_due(
            0.10,
            100_000,
            100_000,
            1_000_000,
            &[],
            12
        ));
        // Nothing to compact.
        assert!(!tombstone_compaction_due(
            0.10,
            100_000,
            0,
            1_000_000,
            &[],
            2
        ));
        assert!(!tombstone_compaction_due(0.10, 100_000, 5, 0, &[], 2));
    }

    #[test]
    fn installs_rustls_crypto_provider_before_tls_configuration() {
        install_rustls_crypto_provider().expect("first provider installation must succeed");
        install_rustls_crypto_provider().expect("provider installation must be idempotent");

        let provider =
            rustls::crypto::CryptoProvider::get_default().expect("the provider must be installed");
        let _ = rustls::ServerConfig::builder_with_provider(Arc::clone(provider))
            .with_safe_default_protocol_versions()
            .expect("the installed provider must support the default TLS protocols");
    }

    #[test]
    fn runtime_overrides_apply_container_paths_and_auth_mode() {
        let mut config = AkiDbConfig::default();

        apply_runtime_overrides(
            &mut config,
            Some(Path::new("/var/lib/akidb/data")),
            Some(Path::new("/var/lib/akidb/wal")),
            Some(2560),
            Some("disabled"),
        )
        .unwrap();

        assert_eq!(config.storage.rocksdb_path, "/var/lib/akidb/data");
        assert_eq!(config.storage.wal_path, "/var/lib/akidb/wal");
        assert_eq!(config.slo.reference.dimensions, 2560);
        assert_eq!(config.auth.mode, AuthMode::Disabled);
    }

    #[test]
    fn runtime_override_rejects_unknown_auth_mode() {
        let mut config = AkiDbConfig::default();

        let error =
            apply_runtime_overrides(&mut config, None, None, None, Some("sometimes")).unwrap_err();

        assert!(error.to_string().contains("unsupported auth mode"));
    }

    fn unique_temp_path(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "akidb-server-{name}-{}-{nanos}",
            std::process::id()
        ))
    }

    #[test]
    fn persisted_hnsw_snapshot_reopens_without_rewriting_the_graph() {
        let rocksdb_path = unique_temp_path("hnsw-snapshot");
        let mut config = AkiDbConfig::default();
        config.storage.rocksdb_path = rocksdb_path.display().to_string();
        config.slo.reference.dimensions = 4;
        config.slo.reference.vectors_per_shard = 8;
        config.embedding.enabled = false;
        config.sql.enabled = false;

        {
            let storage = Arc::new(RocksDbBackend::open(&rocksdb_path).unwrap());
            let mapping = IdMapping::new(storage, "default");
            mapping
                .upsert_with_vector(
                    &VectorId::new("persisted"),
                    akidb_common::InternalId(7),
                    &[1.0, 0.0, 0.0, 0.0],
                    b"{}",
                )
                .unwrap();
        }

        let first = build_service(&config).expect("initial rebuild saves a snapshot");
        drop(first);
        let snapshot = hnsw_snapshot_dir(Path::new(&rocksdb_path));
        let graph = snapshot.join("graph.usearch");
        let saved = std::fs::read(&graph).expect("snapshot graph");

        let second = build_service(&config).expect("snapshot reopen");
        drop(second);
        assert_eq!(
            std::fs::read(&graph).unwrap(),
            saved,
            "reopen must keep the saved graph instead of rebuilding it"
        );

        // A legacy mapping-only update can leave a valid snapshot and payload
        // agreeing on an ID that point writes would no longer use.
        let persisted = VectorId::new("persisted");
        {
            let storage = Arc::new(RocksDbBackend::open(&rocksdb_path).unwrap());
            let mapping = IdMapping::new(storage, "default");
            mapping
                .update(&persisted, akidb_common::InternalId(7))
                .unwrap();
        }
        let repaired = build_service(&config).expect("repair mismatched durable mapping");
        assert!(repaired.index_handle().external_id_maps_to("persisted", 0));
        drop(repaired);
        {
            let storage = Arc::new(RocksDbBackend::open(&rocksdb_path).unwrap());
            let mapping = IdMapping::new(storage, "default");
            assert_eq!(
                mapping.get_internal_id(&persisted).unwrap(),
                Some(akidb_common::InternalId(0))
            );
            assert_eq!(
                mapping.get_vector(&persisted).unwrap().unwrap().internal_id,
                0
            );
        }

        let mut corrupt = saved.clone();
        let last = corrupt.len() - 1;
        corrupt[last] ^= 0xff;
        std::fs::write(&graph, corrupt).unwrap();
        let third = build_service(&config).expect("corrupt snapshot falls back to rebuild");
        drop(third);

        let _ = std::fs::remove_dir_all(&rocksdb_path);
        let _ = std::fs::remove_dir_all(snapshot);
    }

    #[test]
    fn graph_replay_invalidates_the_parallel_startup_check() {
        use akidb_graph::{GraphIndex, GraphNodeId};

        let writes_during_reopen = |reconcile| {
            let path = unique_temp_path("graph-replay");
            let mut config = AkiDbConfig::default();
            config.storage.rocksdb_path = path.display().to_string();
            config.slo.reference.dimensions = 2;
            config.slo.reference.vectors_per_shard = 8;
            config.embedding.enabled = false;
            config.sql.enabled = false;
            config.index.rebuild.reconcile_at_startup = reconcile;
            let target = VectorId::new("target");
            let chunk = GraphNodeId::new("chunk:target");
            {
                let storage = Arc::new(RocksDbBackend::open(&path).unwrap());
                let mapping = IdMapping::new(storage, "default");
                for (i, key) in ["anchor", "target"].into_iter().enumerate() {
                    mapping
                        .upsert_with_vector(
                            &VectorId::new(key),
                            akidb_common::InternalId(i as i64),
                            &[1.0, i as f32],
                            b"{}",
                        )
                        .unwrap();
                }
            }
            drop(build_service(&config).unwrap());
            let before = {
                let storage = Arc::new(RocksDbBackend::open(&path).unwrap());
                let mapping = IdMapping::new(storage.clone(), "default");
                let graph = NativeGraphIndex::new(storage.clone());
                graph.delete_node(&chunk).unwrap();
                // Metadata changes preserve the HNSW payload fingerprint.
                mapping
                    .upsert_with_vector_and_graph_refresh(
                        &target,
                        mapping.get_internal_id(&target).unwrap().unwrap(),
                        &[1.0, 1.0],
                        br#"{"source_object_id":"latest"}"#,
                        None,
                        b"{}",
                    )
                    .unwrap();
                storage.inner().latest_sequence_number()
            };
            drop(build_service(&config).unwrap());
            let after = {
                let storage = Arc::new(RocksDbBackend::open(&path).unwrap());
                let mapping = IdMapping::new(storage.clone(), "default");
                let graph = NativeGraphIndex::new(storage.clone());
                assert!(mapping.pending_graph_refreshes().unwrap().is_empty());
                let node = graph.get_node(&chunk).unwrap().unwrap();
                assert_eq!(node.properties["source_object_id"], "latest");
                storage.inner().latest_sequence_number()
            };
            std::fs::remove_dir_all(hnsw_snapshot_dir(&path)).unwrap();
            std::fs::remove_dir_all(path).unwrap();
            after - before
        };
        // A stale observation would project the same chunk a second time.
        let replay_only = writes_during_reopen(false);
        assert!(replay_only > 0);
        assert_eq!(writes_during_reopen(true), replay_only);
    }

    #[test]
    fn reload_rejects_persisted_vectors_the_index_cannot_hold() {
        let rocksdb_path = unique_temp_path("reload-mismatch");
        let mut config = AkiDbConfig::default();
        config.storage.rocksdb_path = rocksdb_path.display().to_string();
        config.slo.reference.dimensions = 4;
        config.slo.reference.vectors_per_shard = 8;
        config.embedding.enabled = false;
        config.sql.enabled = false;

        {
            let storage = Arc::new(RocksDbBackend::open(&rocksdb_path).unwrap());
            let mapping = IdMapping::new(storage, "default");
            // A durable vector the configured index cannot accept. Reloading it
            // used to log and continue, which left the index mapping the id to a
            // different internal id than the payload store records, so a later
            // delete tombstoned the wrong vector.
            mapping
                .upsert_with_vector(
                    &VectorId::new("mismatched"),
                    akidb_common::InternalId(1),
                    &[1.0, 0.0, 0.0, 0.0, 0.0],
                    b"{}",
                )
                .unwrap();
        }

        let error = match build_service(&config) {
            Ok(_) => panic!("reload must fail rather than serve a divergent index"),
            Err(error) => error.to_string(),
        };
        assert!(
            error.contains("mismatched"),
            "reload error should name the offending vector: {error}"
        );

        let _ = std::fs::remove_dir_all(&rocksdb_path);
        let _ = std::fs::remove_dir_all(hnsw_snapshot_dir(Path::new(&rocksdb_path)));
    }

    #[test]
    fn build_service_returns_error_for_invalid_hnsw_config() {
        let rocksdb_path = unique_temp_path("invalid-hnsw");
        let mut config = AkiDbConfig::default();
        config.storage.rocksdb_path = rocksdb_path.display().to_string();
        config.slo.reference.dimensions = 0;

        let result = build_service(&config);

        assert!(result.is_err());
        let message = result.err().unwrap().to_string();
        assert!(message.contains("HNSW dimensions must be > 0"));

        let _ = std::fs::remove_dir_all(rocksdb_path);
    }

    #[test]
    fn generation_mode_requires_stable_replica_identity() {
        let mut config = AkiDbConfig::default();
        config.generation_serving.enabled = true;
        config.generation_serving.replica_id.clear();

        let error = validate_generation_paths(&config).unwrap_err();
        assert!(error.to_string().contains("replica_id is required"));
    }

    #[test]
    fn generation_data_paths_must_not_overlap() {
        let base = unique_temp_path("generation-overlap");
        let mut config = AkiDbConfig::default();
        config.generation_serving.enabled = true;
        config.generation_serving.replica_id = "replica-test".to_string();
        config.generation_serving.generation_root = base.display().to_string();
        config.generation_serving.control_rocksdb_path = base.join("control").display().to_string();
        config.generation_serving.download_path = unique_temp_path("generation-download")
            .display()
            .to_string();

        let error = validate_generation_paths(&config).unwrap_err();
        assert!(error.to_string().contains("non-overlapping"));

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&config.generation_serving.download_path);
    }

    #[test]
    fn local_mirror_requires_a_separate_explicit_path() {
        let base = unique_temp_path("generation-mirror-overlap");
        let mut config = AkiDbConfig::default();
        config.generation_serving.replica_id = "replica-test".to_string();
        config.generation_serving.generation_root = base.join("generations").display().to_string();
        config.generation_serving.control_rocksdb_path = base.join("control").display().to_string();
        config.generation_serving.download_path = base.join("downloads").display().to_string();
        config.generation_serving.bundle_source = GenerationBundleSource::LocalMirror;
        let missing = validate_generation_paths(&config).unwrap_err();
        assert!(missing
            .to_string()
            .contains("bundle_mirror_path is required"));

        config.generation_serving.bundle_mirror_path =
            Some(config.generation_serving.generation_root.clone());
        let overlap = validate_generation_paths(&config).unwrap_err();
        assert!(overlap.to_string().contains("non-overlapping"));
        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(feature = "generation-s3")]
    #[test]
    fn local_mirror_fetcher_does_not_require_seaweedfs_credentials() {
        let base = unique_temp_path("generation-local-source");
        let mut config = AkiDbConfig::default();
        config.generation_serving.bundle_source = GenerationBundleSource::LocalMirror;
        config.generation_serving.bundle_mirror_path =
            Some(base.join("mirror").display().to_string());
        config.generation_serving.download_path = base.join("downloads").display().to_string();
        assert!(config.storage.seaweedfs.credentials().is_err());
        assert!(build_generation_fetcher(&config).is_ok());

        config.generation_serving.bundle_source = GenerationBundleSource::S3;
        assert!(build_generation_fetcher(&config).is_err());
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn memory_data_path_must_not_overlap_other_mutable_state() {
        let base = unique_temp_path("memory-overlap");
        let mut config = AkiDbConfig::default();
        config.memory.enabled = true;
        config.storage.rocksdb_path = base.join("vector").display().to_string();
        config.storage.wal_path = base.join("wal").display().to_string();
        config.memory.rocksdb_path = base.join("vector/memory").display().to_string();

        let error = validate_memory_paths(&config).unwrap_err();
        assert!(error.to_string().contains("must not overlap"));

        config.memory.rocksdb_path = base.join("memory").display().to_string();
        validate_memory_paths(&config).unwrap();
    }

    #[test]
    fn tls_requires_explicit_certificate_and_key_paths() {
        let mut config = AkiDbConfig::default();
        config.server.tls_enabled = true;

        let error = server_builder(&config).unwrap_err();

        assert!(error
            .to_string()
            .contains("server.tls_cert_path is required"));
    }

    #[test]
    fn cli_flag_enables_embedding_egress_policy() {
        use clap::Parser;

        #[derive(clap::Parser)]
        struct TestCli {
            #[command(flatten)]
            args: Args,
        }

        let parsed = TestCli::try_parse_from(["akidb-server", "--require-local-embeddings"])
            .expect("flag should parse");
        assert!(parsed.args.require_local_embeddings);

        let default = TestCli::try_parse_from(["akidb-server"]).expect("defaults should parse");
        assert!(!default.args.require_local_embeddings);
    }

    #[test]
    fn build_service_fails_closed_on_external_embedding_egress() {
        let rocksdb_path = unique_temp_path("egress-external");
        let mut config = AkiDbConfig::default();
        config.storage.rocksdb_path = rocksdb_path.display().to_string();
        config.embedding.enabled = true;
        config.embedding.url = "https://api.openai.com/v1/embeddings".to_string();
        config.embedding.require_local_embeddings = true;

        let error = build_service(&config).map(|_| ()).unwrap_err();

        assert!(error.to_string().contains("require_local_embeddings"));

        let _ = std::fs::remove_dir_all(rocksdb_path);
    }

    #[test]
    fn build_service_allows_loopback_embedding_under_egress_policy() {
        let rocksdb_path = unique_temp_path("egress-loopback");
        let mut config = AkiDbConfig::default();
        config.storage.rocksdb_path = rocksdb_path.display().to_string();
        config.embedding.enabled = true;
        config.embedding.url = "http://127.0.0.1:8081/v1/embeddings".to_string();
        config.embedding.require_local_embeddings = true;

        let service = build_service(&config);

        assert!(service.is_ok(), "{}", service.map(|_| ()).unwrap_err());

        let _ = std::fs::remove_dir_all(rocksdb_path);
    }

    #[tokio::test]
    async fn serve_until_returns_after_the_stop_signal() {
        let (_reporter, health_service) = tonic_health::server::health_reporter();
        let router = Server::builder().add_service(health_service);
        let (signal_tx, signal_rx) = tokio::sync::oneshot::channel::<()>();
        let signal = async move {
            let _ = signal_rx.await;
        };
        // The drain bound is longer than the test timeout, so this passes only
        // when the listener itself stops, not when the drain bound expires.
        let served = tokio::time::timeout(
            Duration::from_secs(10),
            serve_until(
                router,
                SocketAddr::from(([127, 0, 0, 1], 0)),
                signal,
                Duration::from_secs(60),
            ),
        );
        let _ = signal_tx.send(());
        let result = served
            .await
            .expect("serve_until should return after the signal");
        assert!(result.is_ok(), "serve_until returned an error: {result:?}");
    }

    #[tokio::test]
    async fn serve_until_bounds_the_drain_when_an_rpc_stays_open() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let addr = listener.local_addr().expect("read the bound address");
        drop(listener);

        let (_reporter, health_service) = tonic_health::server::health_reporter();
        let router = Server::builder().add_service(health_service);
        let (signal_tx, signal_rx) = tokio::sync::oneshot::channel::<()>();
        let signal = async move {
            let _ = signal_rx.await;
        };
        let handle = tokio::spawn(serve_until(
            router,
            addr,
            signal,
            Duration::from_millis(300),
        ));

        let endpoint = tonic::transport::Endpoint::from_shared(format!("http://{addr}"))
            .expect("valid endpoint URI");
        let mut channel = None;
        for _ in 0..50 {
            if let Ok(connected) = endpoint.connect().await {
                channel = Some(connected);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let channel = channel.expect("server should accept connections");
        let mut client = tonic_health::pb::health_client::HealthClient::new(channel);
        let mut stream = client
            .watch(tonic_health::pb::HealthCheckRequest {
                service: String::new(),
            })
            .await
            .expect("watch RPC should start")
            .into_inner();
        let _first = tokio::time::timeout(Duration::from_secs(5), stream.message())
            .await
            .expect("watch RPC should send a first status")
            .expect("watch RPC should stay open");

        let started = std::time::Instant::now();
        let _ = signal_tx.send(());
        let outcome = tokio::time::timeout(Duration::from_secs(10), handle).await;
        assert!(
            matches!(outcome, Ok(Ok(Ok(())))),
            "serve_until did not return Ok after the drain: {outcome:?}"
        );
        assert!(
            started.elapsed() >= Duration::from_millis(250),
            "serve_until returned before the drain bound: {:?}",
            started.elapsed()
        );
        let _keep_stream_open = stream;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_signal_installs_handlers_before_first_poll() {
        // Signal dispositions are process-wide. Once any Tokio signal stream
        // for SIGTERM exists in this process, Tokio keeps its handler installed
        // for the rest of the process lifetime, so this SIGTERM is delivered to
        // the listener instead of killing the test binary or confusing other
        // tests that run in parallel. stop_signal calls first_stop_signal
        // synchronously; exercising first_stop_signal avoids arming the
        // forced-exit watchdog and the second-signal exit.
        let (signal, streams) = first_stop_signal();
        {
            // Without both handlers the SIGTERM below would kill the whole
            // test binary instead of failing this test.
            let installed = streams
                .try_lock()
                .expect("nothing holds the streams before the first poll");
            assert!(
                installed.interrupt.is_some() && installed.terminate.is_some(),
                "SIGINT and SIGTERM handlers should be installed by first_stop_signal"
            );
        }
        let pid = std::process::id().to_string();
        let status = std::process::Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .expect("run kill");
        assert!(status.success(), "kill -TERM failed: {status}");
        tokio::time::timeout(Duration::from_secs(5), signal)
            .await
            .expect("eagerly installed SIGTERM handler should resolve the first stop signal");
    }
}
