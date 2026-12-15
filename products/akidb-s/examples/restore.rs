//! Verify an offline backup, or restore it to a fresh file.
//! cargo run --locked --release --example restore -- sqlite backup.sqlite [new.sqlite]
//! cargo run --locked --release --example restore -- mvcc backup.db [new.db]
use anyhow::{bail, ensure, Context, Result};
use std::{env, path::PathBuf};

const USAGE: &str = "usage: restore (sqlite|mvcc) BACKUP [NEW_DATABASE]";

fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let engine = args.next().context(USAGE)?;
    if engine == "--version" && args.len() == 0 {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let source = PathBuf::from(args.next().context(USAGE)?);
    let target = args.next().map(PathBuf::from);
    ensure!(args.next().is_none(), USAGE);
    match (engine.to_str(), &target) {
        (Some("sqlite"), None) => akidb_s::verify_backup(&source)?,
        (Some("sqlite"), Some(path)) => akidb_s::restore(&source, path)?,
        #[cfg(feature = "mvcc")]
        (Some("mvcc"), None) => {
            futures_executor::block_on(akidb_s::Database::verify_backup(&source))?
        }
        #[cfg(feature = "mvcc")]
        (Some("mvcc"), Some(path)) => {
            futures_executor::block_on(akidb_s::Database::restore(&source, path))?
        }
        #[cfg(not(feature = "mvcc"))]
        (Some("mvcc"), _) => bail!("enable the mvcc feature to read an MVCC backup"),
        _ => bail!(USAGE),
    }
    if let Some(path) = target {
        println!("Restored {}", path.display());
    } else {
        println!("Verified {}", source.display());
    }
    Ok(())
}
