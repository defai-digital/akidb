use rusqlite::backup::{Backup, StepResult};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    fs,
    io::{self, ErrorKind},
    path::{Path, PathBuf},
};
use tempfile::{TempDir, TempPath};

/// Opening a concurrent database or producing a snapshot can involve both engines.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[cfg(feature = "turso-preview")]
    #[error(transparent)]
    Turso(#[from] turso::Error),
    #[error(transparent)]
    Io(#[from] io::Error),
    /// Publication succeeded. Inspect the destination before attempting another backup.
    #[error("snapshot published but the parent directory could not be synced: {0}")]
    DirectorySync(#[source] io::Error),
    #[error("snapshot blocked by an active statement, transaction or checkpoint")]
    Busy,
    #[error("unsupported database: {0}")]
    Unsupported(&'static str),
    #[error("snapshot verification failed: {0}")]
    Verification(String),
}

/// Publish a committed SQLite snapshot at a fresh path. Finish any outstanding
/// statements and transactions on this connection first. Other sessions may
/// stay connected. Restore by opening the result with `crate::open`.
pub fn backup(source: &rusqlite::Connection, destination: impl AsRef<Path>) -> Result<(), Error> {
    let snapshot = Snapshot::new(destination.as_ref())?;
    snapshot.copy_sqlite(source)?;
    snapshot.publish()
}

/// Stage on the destination volume, keeping all engine journals private until
/// the main file is self-contained. The final rename must never replace a file.
pub(crate) struct Snapshot {
    staging: TempDir,
    destination: PathBuf,
}

impl Snapshot {
    pub fn new(destination: &Path) -> Result<Self, Error> {
        if !crate::local_path(destination) {
            return Err(Error::Unsupported("expected a local destination path"));
        }
        // persist_noclobber passes its destination directly to MoveFileExW.
        // Use an absolute verbatim path for the final rename as well as staging.
        #[cfg(windows)]
        let destination = crate::windows::resolve_path(destination)?;
        #[cfg(not(windows))]
        let destination = destination.to_path_buf();
        check_destination(&destination)?;
        Ok(Self {
            staging: private_dir(parent(&destination))?,
            destination,
        })
    }

    pub fn path(&self) -> PathBuf {
        self.staging.path().join("snapshot.db")
    }

    pub fn copy_sqlite(&self, source: &rusqlite::Connection) -> Result<(), Error> {
        if !source.is_autocommit()
            || source.is_busy()
            || source.transaction_state(Some(rusqlite::MAIN_DB))?
                != rusqlite::TransactionState::None
        {
            return Err(Error::Busy);
        }
        let mut target = rusqlite::Connection::open(self.path())?;
        match Backup::new(source, &mut target)?.step(-1)? {
            StepResult::Done => {}
            _ => return Err(Error::Busy),
        }
        seal_sqlite(target)?;
        check_standalone(&self.path())
    }

    pub fn publish(self) -> Result<(), Error> {
        let path = self.path();
        check_standalone(&path)?;
        let file = fs::File::options().write(true).open(&path)?;
        #[cfg(unix)]
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
        file.sync_all()?;
        drop(file);
        check_destination(&self.destination)?;
        TempPath::try_from_path(path)?
            .persist_noclobber(&self.destination)
            .map_err(|failure| failure.error)?;
        #[cfg(unix)]
        fs::File::open(parent(&self.destination))
            .and_then(|directory| directory.sync_all())
            .map_err(Error::DirectorySync)?;
        Ok(())
    }
}

pub(crate) fn check_foreign_keys(connection: &rusqlite::Connection) -> Result<(), Error> {
    // integrity_check covers the file structure, not referential integrity.
    // Some SQLite-compatible drivers silently ignore unsupported pragmas.
    let mut check = connection.prepare("PRAGMA main.foreign_key_check")?;
    if check.column_count() != 4 {
        return Err(Error::Unsupported("SQLite foreign_key_check unavailable"));
    }
    if check.exists([])? {
        return Err(Error::Verification("foreign key violation".into()));
    }
    Ok(())
}

pub(crate) fn seal_sqlite(connection: rusqlite::Connection) -> Result<(), Error> {
    // A bare WAL-mode file can fail to open read-only without its sidecars.
    // Change only the private copy. Reopening it via crate::open enables WAL.
    let mode: String =
        connection.query_row("PRAGMA journal_mode = DELETE", [], |row| row.get(0))?;
    if mode != "delete" {
        return Err(Error::Verification(
            "SQLite snapshot still requires WAL".into(),
        ));
    }
    let message: String = connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if message != "ok" {
        return Err(Error::Verification(message));
    }
    check_foreign_keys(&connection)?;
    connection.close().map_err(|(_, error)| error.into())
}

pub(crate) fn private_dir(parent: &Path) -> io::Result<TempDir> {
    #[cfg(unix)]
    {
        tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in(parent)
    }
    #[cfg(not(unix))]
    {
        // Turso passes paths directly to CreateFileW. Use a verbatim
        // absolute parent so a generated snapshot or journal can exceed
        // MAX_PATH even when the caller supplied a shorter filename.
        #[cfg(windows)]
        let parent = crate::windows::resolve_path(parent)?;
        tempfile::tempdir_in(parent)
    }
}

pub(crate) fn check_standalone(path: &Path) -> Result<(), Error> {
    for suffix in ["-wal", "-journal", "-log"] {
        match fs::metadata(sidecar(path, suffix)) {
            Ok(metadata) if metadata.len() > 0 => {
                return Err(Error::Verification(format!(
                    "snapshot still depends on its {suffix} file"
                )));
            }
            Err(error) if error.kind() != ErrorKind::NotFound => return Err(error.into()),
            _ => {}
        }
    }
    Ok(())
}

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

pub(crate) fn check_destination(path: &Path) -> io::Result<()> {
    check_absent(path)?;
    check_journals(path)
}

pub(crate) fn check_journals(path: &Path) -> io::Result<()> {
    for suffix in ["-wal", "-shm", "-journal", "-log"] {
        check_absent(&sidecar(path, suffix))?;
    }
    Ok(())
}

fn check_absent(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(io::Error::new(
            ErrorKind::AlreadyExists,
            format!("database or journal already exists: {}", path.display()),
        )),
    }
}
