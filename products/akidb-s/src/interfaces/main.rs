mod grpc;
mod mcp;
mod snapshot;

use std::{io, net::SocketAddr, path::PathBuf};

use anyhow::Result;
use clap::{Args, Parser, Subcommand, ValueEnum};
use serde_json::json;
use snapshot::{read_json, QueryRequest, Snapshot, REQUEST_LIMIT};

#[derive(Parser)]
#[command(
    name = env!("CARGO_BIN_NAME"),
    version,
    about = "AX DB-S: inspect state snapshots and manage verified backups"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Args)]
struct Source {
    #[arg(long)]
    snapshot: PathBuf,
    #[arg(long)]
    policy: PathBuf,
}

impl Source {
    fn open(self) -> Result<std::sync::Arc<Snapshot>> {
        Snapshot::open(&self.snapshot, &self.policy)
    }
}

#[derive(Clone, Copy, ValueEnum)]
enum Engine {
    Sqlite,
    #[cfg(feature = "mvcc")]
    Mvcc,
}

#[derive(Subcommand)]
enum Command {
    /// Verify a standalone backup of the chosen engine.
    VerifyBackup {
        #[arg(long, value_enum)]
        engine: Engine,
        #[arg(long)]
        backup: PathBuf,
    },
    /// Restore a verified backup to a fresh destination.
    Restore {
        #[arg(long, value_enum)]
        engine: Engine,
        #[arg(long)]
        backup: PathBuf,
        #[arg(long)]
        output: PathBuf,
    },
    /// List registered snapshot reads.
    ListQueries(Source),
    /// Execute one JSON request from stdin and print a JSON result.
    Query(Source),
    /// Serve snapshot reads over MCP on stdin and stdout.
    Mcp(Source),
    /// Serve snapshot reads over authenticated loopback gRPC.
    Serve {
        #[command(flatten)]
        source: Source,
        #[arg(long, default_value = "127.0.0.1:7413")]
        listen: SocketAddr,
    },
}

async fn shutdown() {
    #[cfg(unix)]
    {
        if let Ok(mut terminate) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {},
                _ = terminate.recv() => {},
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[tokio::main]
async fn main() -> Result<()> {
    match Cli::parse().command {
        Command::VerifyBackup { engine, backup } => {
            match engine {
                Engine::Sqlite => akidb_s::verify_backup(backup)?,
                #[cfg(feature = "mvcc")]
                Engine::Mvcc => akidb_s::Database::verify_backup(backup).await?,
            }
            println!("{}", json!({"verified":true}));
        }
        Command::Restore {
            engine,
            backup,
            output,
        } => {
            match engine {
                Engine::Sqlite => akidb_s::restore(backup, output)?,
                #[cfg(feature = "mvcc")]
                Engine::Mvcc => akidb_s::Database::restore(backup, output).await?,
            }
            println!("{}", json!({"restored":true}));
        }
        Command::ListQueries(source) => {
            println!("{}", serde_json::to_string(&source.open()?.catalog())?);
        }
        Command::Query(source) => {
            let input: QueryRequest = read_json(io::stdin().lock(), REQUEST_LIMIT)?;
            let result = source.open()?.query(input).await?;
            println!("{}", serde_json::to_string(&result)?);
        }
        Command::Mcp(source) => mcp::serve(source.open()?).await?,
        Command::Serve { source, listen } => {
            let token = std::env::var("AKIDB_S_GRPC_TOKEN")
                .map_err(|_| anyhow::anyhow!("INVALID_GRPC_TOKEN"))?;
            let endpoint = grpc::Endpoint::new(listen, token)?;
            grpc::serve(source.open()?, endpoint).await?;
        }
    }
    Ok(())
}
