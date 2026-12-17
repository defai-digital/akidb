//! Coordinate managed opens, batches and migrations per file.
//! Turso shares databases by file identity, including independent open calls.

use futures_util::future::{select, Either};
use std::{
    collections::HashMap,
    io,
    path::Path,
    pin::pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard, OnceLock, Weak,
    },
    time::Duration,
};

#[cfg(any(unix, windows))]
type FileId = (u64, u64);
#[cfg(not(any(unix, windows)))]
type FileId = std::path::PathBuf;

fn file_id(path: &Path) -> io::Result<FileId> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let file = path.metadata()?;
        Ok((file.dev(), file.ino()))
    }
    #[cfg(windows)]
    {
        let file = crate::windows::file_info(path)?;
        Ok((
            u64::from(file.dwVolumeSerialNumber),
            (u64::from(file.nFileIndexHigh) << 32) | u64::from(file.nFileIndexLow),
        ))
    }
    #[cfg(not(any(unix, windows)))]
    path.canonicalize()
}

#[derive(Default, Debug)]
struct State {
    active: usize,
    migrating: bool,
    retrying: usize,
}

// In mixed workloads, expanding the queue at the first conflict delayed
// unrelated writes. Eight overlapping retries worked well in both the
// mixed and hot-row benchmarks. Correctness is independent of this limit.
const QUEUE_THRESHOLD: usize = 8;

#[derive(Default, Debug)]
pub(crate) struct Gate {
    state: Mutex<State>,
    #[cfg(any(unix, windows))]
    pub(crate) bootstrap: async_lock::Mutex<()>,
    batch: async_lock::Mutex<()>,
    foreign_keys: AtomicBool,
    queue_new_batches: AtomicBool,
}

/// A permit holds no OS lock or mutex guard over an await. Its lifetime
/// covers the driver's cursor or transaction, including abort and Drop.
pub(crate) struct Permit<'a>(&'a Gate);

// Register once per conflicting call, including backoff. Once the queue
// expands, keep it active until the last retry finishes or is cancelled.
pub(crate) struct Conflict<'a>(&'a Gate);

impl Conflict<'_> {
    pub(crate) fn protect_last_retry(&self) {
        self.0.queue_new_batches.store(true, Ordering::Relaxed);
    }
}

impl Drop for Conflict<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock_state();
        state.retrying -= 1;
        if state.retrying == 0 {
            self.0.queue_new_batches.store(false, Ordering::Relaxed);
        }
    }
}

impl Gate {
    fn lock_state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn register_conflict(&self) -> Conflict<'_> {
        let mut state = self.lock_state();
        state.retrying += 1;
        if state.retrying == QUEUE_THRESHOLD {
            self.queue_new_batches.store(true, Ordering::Relaxed);
        }
        Conflict(self)
    }

    pub(crate) fn queue_new_batches(&self) -> bool {
        self.queue_new_batches.load(Ordering::Relaxed)
    }

    // This hint only affects scheduling. A transaction still reads its
    // own schema after waiting, including after a concurrent migration.
    pub(crate) fn expects_foreign_keys(&self) -> bool {
        self.foreign_keys.load(Ordering::Relaxed)
    }

    pub(crate) fn note_foreign_keys(&self, present: bool) {
        self.foreign_keys.store(present, Ordering::Relaxed);
    }

    pub(crate) async fn wait_for_batch(
        &self,
        timeout: Duration,
    ) -> Option<async_lock::MutexGuard<'_, ()>> {
        if let Some(guard) = self.batch.try_lock() {
            return Some(guard);
        }
        let writer = pin!(self.batch.lock());
        let deadline = pin!(futures_timer::Delay::new(timeout));
        match select(writer, deadline).await {
            Either::Left((guard, _)) => Some(guard),
            Either::Right(_) => None,
        }
    }

    pub(crate) fn for_file(path: &Path) -> io::Result<Arc<Self>> {
        static FILES: OnceLock<Mutex<HashMap<FileId, Weak<Gate>>>> = OnceLock::new();
        let id = file_id(path)?;
        let mut files = FILES
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(gate) = files.get(&id).and_then(Weak::upgrade) {
            return Ok(gate);
        }
        // Avoid retaining dead entries for every database ever opened.
        if files.len() == files.capacity() {
            files.retain(|_, value| value.strong_count() != 0);
        }
        let gate = Arc::new(Self::default());
        files.insert(id, Arc::downgrade(&gate));
        Ok(gate)
    }

    pub(crate) fn enter(&self, migration: bool) -> turso::Result<Permit<'_>> {
        let mut state = self.lock_state();
        if state.migrating || (migration && state.active != 0) {
            return Err(turso::Error::Busy(
                "finish active operations before changing the schema".into(),
            ));
        }
        state.active += 1;
        state.migrating = migration;
        Ok(Permit(self))
    }
}

impl Permit<'_> {
    pub(crate) fn schema_committed(&self, foreign_keys: bool) {
        self.0.note_foreign_keys(foreign_keys);
    }
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock_state();
        state.active -= 1;
        state.migrating = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sustained_conflicts_or_a_final_retry_expand_the_queue_until_drained() {
        let gate = Gate::default();
        let first = gate.register_conflict();
        let others: Vec<_> = (1..QUEUE_THRESHOLD - 1)
            .map(|_| gate.register_conflict())
            .collect();
        assert!(!gate.queue_new_batches());
        let last = gate.register_conflict();
        assert!(gate.queue_new_batches());
        drop((others, last));
        assert!(gate.queue_new_batches());
        drop(first);
        assert!(!gate.queue_new_batches());

        let single = gate.register_conflict();
        assert!(!gate.queue_new_batches());
        single.protect_last_retry();
        assert!(gate.queue_new_batches());
        drop(single);
        assert!(!gate.queue_new_batches());
    }

    #[test]
    fn admission_is_shared_by_file_and_excludes_migrations_in_both_directions() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("data.db");
        std::fs::File::create(&path)?;
        let first = Gate::for_file(&path)?;
        let second = Gate::for_file(&dir.path().join("./data.db"))?;
        assert!(Arc::ptr_eq(&first, &second));
        let reader = first.enter(false).unwrap();
        let writer = second.enter(false).unwrap();
        drop(reader);
        assert!(second.enter(true).is_err());
        drop(writer);
        let migration = first.enter(true).unwrap();
        assert!(second.enter(true).is_err());
        assert!(second.enter(false).is_err());
        drop(migration);
        assert!(second.enter(false).is_ok());
        let old = Arc::downgrade(&first);
        drop((first, second));
        assert!(old.upgrade().is_none());
        Ok(())
    }
}
