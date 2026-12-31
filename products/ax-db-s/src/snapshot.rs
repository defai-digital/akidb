use rusqlite::backup::{Backup, StepResult};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    fs,
    io::{self, ErrorKind, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::{TempDir, TempPath};

/// Opening a concurrent database or producing a snapshot can involve both engines.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
    #[cfg(feature = "mvcc")]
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
/// stay connected. Use [`restore`] to preserve an offline copy.
pub fn backup(source: &rusqlite::Connection, destination: impl AsRef<Path>) -> Result<(), Error> {
    let snapshot = Snapshot::new(destination.as_ref())?;
    snapshot.copy_sqlite(source)?;
    snapshot.publish()
}

/// Check a standalone SQLite backup without opening the original in SQLite.
/// The source must be an offline, single-file backup. A private copy is
/// checked for structural damage and foreign key violations.
pub fn verify_backup(source: impl AsRef<Path>) -> Result<(), Error> {
    let scratch = private_dir(&std::env::temp_dir())?;
    verify_sqlite_backup(source.as_ref(), &scratch.path().join("verify.db"))
}

/// Restore a standalone SQLite backup to a new file. The destination must
/// have no existing database or journals. Open it with [`crate::open_existing`].
/// The original backup is never opened for writing.
pub fn restore(source: impl AsRef<Path>, destination: impl AsRef<Path>) -> Result<(), Error> {
    let snapshot = Snapshot::new(destination.as_ref())?;
    verify_sqlite_backup(source.as_ref(), &snapshot.path())?;
    snapshot.publish()
}

fn verify_sqlite_backup(source: &Path, copy: &Path) -> Result<(), Error> {
    stage_backup(source, copy, [1, 1])?;
    let connection =
        rusqlite::Connection::open_with_flags(copy, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    verify_sqlite(&connection)?;
    connection.close().map_err(|(_, error)| error.into())
}

// A live file may require journals even if its main file passes integrity
// checks. Only copy an offline backup with no sidecars. Inspection and any
// engine-created auxiliary files stay in the private staging directory.
pub(crate) fn stage_backup(source: &Path, copy: &Path, versions: [u8; 2]) -> Result<(), Error> {
    if !crate::local_path(source) || !crate::regular_database(source, &source.symlink_metadata()?) {
        return Err(Error::Unsupported(
            "expected a regular local backup with one link",
        ));
    }
    #[cfg(windows)]
    let resolved = crate::windows::resolve_path(source)?;
    #[cfg(windows)]
    let source = resolved.as_path();
    let standalone = || {
        check_journals(source).map_err(|err| match err.kind() {
            ErrorKind::AlreadyExists => {
                Error::Unsupported("expected a standalone backup without journals")
            }
            _ => Error::Io(err),
        })
    };
    standalone()?;
    let mut input = fs::File::open(source)?;
    let metadata = input.metadata()?;
    if metadata.len() < crate::MIN_PAGE_SIZE {
        return Err(Error::Verification("incomplete backup header".into()));
    }
    let mut header = [0u8; 100];
    input.read_exact(&mut header)?;
    if &header[..16] != b"SQLite format 3\0" || header[18..20] != versions {
        return Err(Error::Unsupported(
            "unexpected backup format or journal mode",
        ));
    }
    let size = u16::from_be_bytes([header[16], header[17]]);
    let page_size = if size == 1 { 65536 } else { u64::from(size) };
    let pages = u32::from_be_bytes(header[28..32].try_into().unwrap());
    // Turso's standalone MVCC backups use database_size directly. They do
    // not maintain SQLite's change-counter / version-valid-for pairing.
    let check_page_count =
        versions == [255, 255] || (pages != 0 && header[24..28] == header[92..96]);
    if page_size < crate::MIN_PAGE_SIZE
        || !page_size.is_power_of_two()
        || !metadata.len().is_multiple_of(page_size)
        || (check_page_count && u64::from(pages) != metadata.len() / page_size)
    {
        return Err(Error::Verification(
            "inconsistent backup page count or size".into(),
        ));
    }

    // Copy bytes rather than source permissions. Read-only backup media
    // should still yield a writable, owner-only restored database.
    let mut output = fs::File::create_new(copy)?;
    output.write_all(&header)?;
    // On macOS, io::copy between these files uses small userspace reads.
    // Keep direct file-to-file copy on platforms with a kernel fast path.
    #[cfg(target_os = "macos")]
    let copied = io::copy(
        &mut io::BufReader::with_capacity(128 * 1024, &mut input),
        &mut output,
    )?;
    #[cfg(not(target_os = "macos"))]
    let copied = io::copy(&mut input, &mut output)?;
    if copied + header.len() as u64 != metadata.len()
        || input.metadata()?.modified().ok() != metadata.modified().ok()
    {
        return Err(Error::Verification("backup changed while copying".into()));
    }
    standalone()?;
    Ok(())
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
    verify_sqlite(&connection)?;
    connection.close().map_err(|(_, error)| error.into())
}

fn verify_sqlite(connection: &rusqlite::Connection) -> Result<(), Error> {
    let message: String = connection.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
    if message != "ok" {
        return Err(Error::Verification(message));
    }
    check_foreign_keys(connection)
}

pub(crate) fn private_dir(parent: &Path) -> io::Result<TempDir> {
    #[cfg(unix)]
    {
        tempfile::Builder::new()
            .prefix(".akidb-s-staging-")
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
        tempfile::Builder::new()
            .prefix(".akidb-s-staging-")
            .tempdir_in(parent)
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

const JOURNALS: [&str; 4] = ["-wal", "-shm", "-journal", "-log"];

pub(crate) fn check_destination(path: &Path) -> io::Result<()> {
    check_absent(path)?;
    // An absent destination could itself be the next journal of an existing
    // database. Also check case variants on case-insensitive filesystems.
    if let Some(name) = path.file_name() {
        let bytes = name.as_encoded_bytes();
        for suffix in JOURNALS {
            let end = bytes.len().saturating_sub(suffix.len());
            if end != 0 && bytes[end..].eq_ignore_ascii_case(suffix.as_bytes()) {
                let main = name.to_str().and_then(|s| s.get(..end)).ok_or_else(|| {
                    io::Error::new(ErrorKind::InvalidInput, "ambiguous journal path")
                })?;
                check_absent(&path.with_file_name(main))?;
            }
        }
    }
    check_journals(path)
}

pub(crate) fn check_journals(path: &Path) -> io::Result<()> {
    for suffix in JOURNALS {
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
