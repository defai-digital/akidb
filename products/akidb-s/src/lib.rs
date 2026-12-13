//! Embedded SQL for one application process. Use `Database` for concurrent
//! writers or [`open`] for direct access to a stock SQLite WAL database.

use std::{path::Path, time::Duration};

pub use rusqlite;

mod snapshot;
pub use snapshot::{backup, Error, Error as BackupError};

#[cfg(feature = "turso-preview")]
mod exchange;
#[cfg(feature = "turso-preview")]
pub mod turso_preview;
#[cfg(feature = "turso-preview")]
pub use turso_preview::{is_contention, turso, Database};

/// Open an on-disk SQLite database with WAL, FULL synchronization, and foreign keys.
///
/// Each thread should open its own connection. SQLite serializes writers and
/// waits up to five seconds for a lock when SQLite's busy handler can retry.
pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<rusqlite::Connection> {
    let path = path.as_ref();
    if path.as_os_str().is_empty() || path == Path::new(":memory:") {
        return Err(rusqlite::Error::InvalidPath(path.to_owned()));
    }
    let connection = rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    connection.busy_timeout(Duration::from_secs(5))?;
    let mode: String = connection.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(rusqlite::Error::InvalidPath(path.to_owned()));
    }
    connection.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;")?;
    Ok(connection)
}
