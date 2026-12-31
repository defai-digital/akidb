use clap::Parser;

/// AX DB Coordinator Server
#[derive(Parser, Debug)]
#[command(author, version, about, long_about = None)]
struct Cli {
    #[command(flatten)]
    args: ax_db_coordinator::ServerArgs,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    ax_db_coordinator::run_server(cli.args).await
}
