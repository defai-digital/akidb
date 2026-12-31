use clap::Parser;

/// AX DB TUI Dashboard - Monitor your AX DB deployment
#[derive(Parser, Debug)]
#[command(name = env!("CARGO_BIN_NAME"))]
#[command(author, version, about, long_about = None)]
struct Cli {
    #[command(flatten)]
    args: ax_db_tui::Args,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    ax_db_tui::run(cli.args).await
}
