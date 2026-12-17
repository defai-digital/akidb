//! Finish a Turso 0.8.4 checkpoint interrupted between its two truncations.

use crate::{migration::Gate, regular_database, Error};
use std::{
    fs::{self, File},
    io::{self, BufReader, ErrorKind, Read, Seek, SeekFrom},
    path::Path,
};

const NO_LOG_HEADER: &str = "WAL has committed frames but logical log header is missing";
const WAL_HEADER: u64 = 32;
const FRAME_HEADER: u64 = 24;

pub(crate) async fn open(filename: &str, gate: &Gate) -> Result<turso::Database, Error> {
    // Turso shares open handles by file identity. No other AkiDB-S opener
    // may pick up the temporary recovery handle, even through a path alias.
    // This guard is never held during user transactions or connect().
    #[cfg(any(unix, windows))]
    let _guard = gate.bootstrap.lock().await;
    #[cfg(not(any(unix, windows)))]
    let _guard = {
        // Other platforms cannot reliably identify every path alias.
        let _ = gate;
        static BOOTSTRAP: async_lock::Mutex<()> = async_lock::Mutex::new(());
        BOOTSTRAP.lock().await
    };
    let path = Path::new(filename);
    let wal = path.with_extension("db-wal");
    let log = path.with_extension("db-log");
    let log_len = sidecar_len(&log)?;
    if sidecar_len(&wal)?.is_some_and(|len| len > WAL_HEADER) && log_len.is_none() {
        // The builder creates a missing log. Don't turn an absent journal
        // into an apparently valid zero-length one on the next attempt.
        return Err(Error::Unsupported("MVCC WAL without its logical log"));
    }

    match turso::Builder::new_local(filename).build().await {
        Ok(db) => return Ok(db),
        Err(turso::Error::Corrupt(reason))
            if reason == NO_LOG_HEADER
                && log_len == Some(0)
                && sidecar_len(&log)? == Some(0)
                && fully_backfilled(path, &wal)? => {}
        Err(err) => return Err(err.into()),
    }

    // TRUNCATE syncs the database, empties and syncs the logical log,
    // then clears the WAL. Passive recovery understands this intermediate
    // state. Let Turso reconcile its own files and close that handle before
    // reopening with the normal blocking checkpoint protocol.
    drop(
        turso::Builder::new_local(filename)
            .experimental_mvcc_passive_checkpoint(true)
            .build()
            .await?,
    );
    Ok(turso::Builder::new_local(filename).build().await?)
}

fn sidecar_len(path: &Path) -> Result<Option<u64>, Error> {
    match fs::symlink_metadata(path) {
        Ok(meta) if regular_database(path, &meta) => Ok(Some(meta.len())),
        Ok(_) => Err(Error::Unsupported(
            "expected a regular MVCC journal with one link",
        )),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

// The normal opener has already identified committed WAL frames. Require a
// single complete checkpoint whose page images are identical to the main
// file. Never replay a stale or unrelated WAL just because its log is empty.
fn fully_backfilled(path: &Path, wal: &Path) -> io::Result<bool> {
    let mut main = File::open(path)?;
    let mut wal = File::open(wal)?;
    let mut header = [0; WAL_HEADER as usize];
    wal.read_exact(&mut header)?;
    let page_size = u32::from_be_bytes(header[8..12].try_into().unwrap());
    if !(512..=65536).contains(&page_size) || !page_size.is_power_of_two() {
        return Ok(false);
    }
    let size = u64::from(page_size);
    let mut db_header = [0; 18];
    main.read_exact(&mut db_header)?;
    let db_page_size = u16::from_be_bytes([db_header[16], db_header[17]]);
    if u64::from(db_page_size) != size && !(db_page_size == 1 && size == 65536) {
        return Ok(false);
    }
    let frames = wal.metadata()?.len().saturating_sub(WAL_HEADER);
    let stride = FRAME_HEADER + size;
    let db_len = main.metadata()?.len();
    if frames == 0 || !frames.is_multiple_of(stride) || !db_len.is_multiple_of(size) {
        return Ok(false);
    }
    let count = frames / stride;
    let pages = db_len / size;
    // Read sequential WAL frames in chunks while seeking main by page number.
    let mut wal = BufReader::with_capacity(128 * 1024, wal);
    let mut frame = [0; FRAME_HEADER as usize];
    let mut image = vec![0; page_size as usize];
    let mut page = vec![0; page_size as usize];
    for index in 1..=count {
        wal.read_exact(&mut frame)?;
        let number = u64::from(u32::from_be_bytes(frame[..4].try_into().unwrap()));
        let commit_size = u64::from(u32::from_be_bytes(frame[4..8].try_into().unwrap()));
        let expected = if index == count { pages } else { 0 };
        if number == 0
            || number > pages
            || frame[8..16] != header[16..24]
            || commit_size != expected
        {
            return Ok(false);
        }
        wal.read_exact(&mut image)?;
        main.seek(SeekFrom::Start((number - 1) * size))?;
        main.read_exact(&mut page)?;
        if image != page {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(all(test, any(unix, windows)))]
mod tests {
    use super::*;
    use crate::Database;
    use futures_executor::block_on;
    use futures_util::{
        future::{select, Either},
        FutureExt,
    };
    use std::{pin::pin, time::Duration};

    #[test]
    fn opening_a_different_file_does_not_wait_for_bootstrap() -> anyhow::Result<()> {
        block_on(async {
            let root = tempfile::tempdir()?;
            let path = root.path().join("waiting.db");
            let independent = root.path().join("independent.db");
            drop(Database::open(&path).await?);
            drop(Database::open(&independent).await?);
            #[cfg(unix)]
            let alias = {
                let directory = root.path().join("alias");
                std::os::unix::fs::symlink(root.path(), &directory)?;
                directory.join("waiting.db")
            };
            #[cfg(windows)]
            let alias = root.path().join("./waiting.db");

            let gate = Gate::for_file(&path)?;
            let guard = gate.bootstrap.lock().await;
            let mut same_file = pin!(Database::open_existing(&alias));
            assert!(same_file.as_mut().now_or_never().is_none());

            // Bound the test if opening the other file ever waits on our guard.
            let deadline = pin!(futures_timer::Delay::new(Duration::from_secs(5)));
            let other_file = pin!(Database::open_existing(&independent));
            match select(other_file, deadline).await {
                Either::Left((opened, _)) => drop(opened?),
                Either::Right(_) => panic!("unrelated open waited for guard"),
            }
            drop(guard);
            drop(same_file.await?);
            Ok(())
        })
    }
}
