//! Embedded SQL for one application process. Use `Database` for concurrent
//! writers or [`open`] for direct access to a stock SQLite WAL database.

use std::{
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};

pub use rusqlite;

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
const MIN_PAGE_SIZE: u64 = 512;

mod snapshot;
pub use snapshot::{backup, restore, verify_backup, Error, Error as BackupError};
pub mod tasks;

#[cfg(windows)]
mod windows;

#[cfg(feature = "mvcc")]
mod checkpoint;
#[cfg(feature = "mvcc")]
mod exchange;
#[cfg(feature = "mvcc")]
mod foreign_keys;
#[cfg(feature = "mvcc")]
mod managed;
#[cfg(feature = "mvcc")]
mod migration;
#[cfg(feature = "mvcc")]
pub use managed::{Rows, Session, Statement, Transaction};
#[cfg(feature = "mvcc")]
pub mod mvcc;
/// Compatibility path for applications built against the 0.3 API.
#[cfg(feature = "mvcc")]
pub use mvcc as turso_preview;
#[cfg(feature = "mvcc")]
pub use mvcc::{is_contention, turso, Database, WritePolicy};

/// Open an on-disk SQLite database with WAL, FULL synchronization, and foreign keys.
///
/// Each thread should open its own connection. SQLite serializes writers and
/// waits up to five seconds for a lock when SQLite's busy handler can retry.
pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<rusqlite::Connection> {
    open_sqlite(path.as_ref(), true)
}

/// Reopen a local SQLite database. A missing or empty main file is an error.
/// This is suitable for normal startup after an explicit provisioning step.
pub fn open_existing(path: impl AsRef<Path>) -> rusqlite::Result<rusqlite::Connection> {
    open_sqlite(path.as_ref(), false)
}

fn open_sqlite(path: &Path, create: bool) -> rusqlite::Result<rusqlite::Connection> {
    if !local_path(path) {
        return Err(rusqlite::Error::InvalidPath(path.to_owned()));
    }
    #[cfg(windows)]
    let resolved =
        windows::resolve_path(path).map_err(|_| rusqlite::Error::InvalidPath(path.to_owned()))?;
    #[cfg(windows)]
    let path = resolved.as_path();
    let _initialization = check_sqlite_path(path, create)?;
    let mut flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE;
    if create {
        flags |= rusqlite::OpenFlags::SQLITE_OPEN_CREATE;
    }
    let connection = rusqlite::Connection::open_with_flags(path, flags)?;
    #[cfg(all(target_os = "macos", feature = "macos-fullfsync"))]
    connection.execute_batch("PRAGMA fullfsync = ON;")?;
    // Switching a rollback journal to WAL can return SQLITE_BUSY without
    // invoking SQLite's busy handler when two readers try to upgrade a lock.
    let deadline = Instant::now() + BUSY_TIMEOUT;
    let mut backoff = Duration::from_millis(1);
    let mode: String = loop {
        connection.busy_timeout(deadline.saturating_duration_since(Instant::now()))?;
        match connection.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0)) {
            Err(err)
                if err.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(backoff.min(deadline.saturating_duration_since(Instant::now())));
                backoff = (backoff * 2).min(Duration::from_millis(25));
            }
            result => break result?,
        }
    };
    connection.busy_timeout(BUSY_TIMEOUT)?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(rusqlite::Error::InvalidPath(path.to_owned()));
    }
    connection.execute_batch("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;")?;
    Ok(connection)
}

// SQLite can discard existing journals when initializing a missing or empty
// main file. Keep first openers from mistaking one another's temporary
// rollback journals for orphaned data. Existing databases skip the lock.
fn check_sqlite_path(
    path: &Path,
    create: bool,
) -> rusqlite::Result<Option<MutexGuard<'static, ()>>> {
    static INITIALIZE: Mutex<()> = Mutex::new(());
    let mut guard = None;
    let mut metadata = path.metadata();
    if !metadata.as_ref().is_ok_and(|m| m.len() >= MIN_PAGE_SIZE) {
        guard = Some(INITIALIZE.lock().unwrap_or_else(|e| e.into_inner()));
        metadata = path.metadata();
    }
    let safe = match metadata {
        Ok(meta) if !regular_database(path, &meta) => false,
        // SQLite treats a one-byte file as empty. Preserve partial pages.
        Ok(meta) if meta.len() > 0 => meta.len() >= MIN_PAGE_SIZE,
        _ if !create => false,
        // Resolve an empty symlink target just as SQLite does for its WAL.
        Ok(_) => path
            .canonicalize()
            .and_then(|p| snapshot::check_journals(&p))
            .is_ok(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            snapshot::check_destination(path).is_ok()
        }
        Err(_) => false,
    };
    if !safe {
        return Err(rusqlite::Error::InvalidPath(path.to_owned()));
    }
    Ok(guard)
}

// SQLite may enable URI interpretation at compile time even when the
// caller omits SQLITE_OPEN_URI. Keep metadata checks and opens on one path.
fn local_path(path: &Path) -> bool {
    #[cfg(windows)]
    if !windows::local_path(path) {
        return false;
    }
    !path.as_os_str().is_empty()
        && path != Path::new(":memory:")
        && !path.as_os_str().as_encoded_bytes().starts_with(b"file:")
}

// An alternate hard link shares the main inode but gets its own journals.
// After a crash this can silently expose an older database.
fn regular_database(_path: &Path, metadata: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    if std::os::unix::fs::MetadataExt::nlink(metadata) != 1 {
        return false;
    }
    #[cfg(windows)]
    if metadata.is_file() && !windows::has_one_link(_path) {
        return false;
    }
    metadata.is_file()
}
