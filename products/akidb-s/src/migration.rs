//! Coordinate managed opens, batches and migrations per file.
//! Turso shares databases by file identity, including independent open calls.

use futures_util::{
    future::{select, Either},
    FutureExt,
};
use std::{
    collections::HashMap,
    io,
    path::Path,
    pin::pin,
    sync::{
        atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering},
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
// A new batch may be unrelated to the conflicting writes. Give the queue
// a turn first, then allow bounded concurrency under mixed load. A longer
// wait reduced tail latency but raised the median in the mixed benchmark.
const QUEUE_GRACE: Duration = Duration::from_millis(2);
const OPEN: u8 = 0;
const MIXED: u8 = 1;
const PROTECTED: u8 = 2;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum BatchMode {
    /// Wait for the queue and for any extra attempts to finish.
    Reserved,
    /// Keep the primary queue position even under mixed load.
    Queued,
    /// Allow an extra slot after the queue grace period.
    Flexible,
}

pub(crate) enum BatchWriter<'a> {
    Queued {
        _reservation: Option<async_lock::RwLockWriteGuard<'a, ()>>,
        _turn: async_lock::MutexGuard<'a, ()>,
    },
    Extra {
        _slot: async_lock::SemaphoreGuard<'a>,
        _shared: async_lock::RwLockReadGuard<'a, ()>,
    },
}

#[derive(Default, Debug)]
pub(crate) struct Gate {
    state: Mutex<State>,
    #[cfg(any(unix, windows))]
    pub(crate) bootstrap: async_lock::Mutex<()>,
    batch: async_lock::Mutex<()>,
    extra: OnceLock<async_lock::Semaphore>,
    reservation: async_lock::RwLock<()>,
    foreign_keys: AtomicBool,
    pending: AtomicUsize,
    pressure: AtomicU8,
}

/// A permit holds no OS lock or mutex guard over an await. Its lifetime
/// covers the driver's cursor or transaction, including abort and Drop.
pub(crate) struct Permit<'a>(&'a Gate);

// Count retry-enabled automatic calls, including queueing and backoff.
// Waiting here must not hold a migration permit or count unrelated reads.
pub(crate) struct PendingBatch<'a>(&'a Gate);

impl Drop for PendingBatch<'_> {
    fn drop(&mut self) {
        self.0.pending.fetch_sub(1, Ordering::Relaxed);
    }
}

// Register once per conflicting call, including backoff. Once the queue
// expands, keep it active until the last retry finishes or is cancelled.
pub(crate) struct Conflict<'a>(&'a Gate);

impl Conflict<'_> {
    pub(crate) fn protect_last_retry(&self) {
        self.0.pressure.store(PROTECTED, Ordering::Relaxed);
    }
}

impl Drop for Conflict<'_> {
    fn drop(&mut self) {
        let mut state = self.0.lock_state();
        state.retrying -= 1;
        if state.retrying == 0 {
            self.0.pressure.store(OPEN, Ordering::Relaxed);
        }
    }
}

impl Gate {
    fn lock_state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn track_batch(&self) -> PendingBatch<'_> {
        self.pending.fetch_add(1, Ordering::Relaxed);
        PendingBatch(self)
    }

    pub(crate) fn register_conflict(&self) -> Conflict<'_> {
        let mut state = self.lock_state();
        state.retrying += 1;
        if state.retrying >= QUEUE_THRESHOLD {
            // Only allow extra writers while conflicts are a minority.
            // Protect a large backlog even if many new calls are arriving.
            let pending = self.pending.load(Ordering::Relaxed);
            let pressure = if state.retrying < 2 * QUEUE_THRESHOLD && 2 * state.retrying < pending {
                MIXED
            } else {
                PROTECTED
            };
            // A final retry may already have requested protection.
            self.pressure.fetch_max(pressure, Ordering::Relaxed);
        }
        Conflict(self)
    }

    pub(crate) fn queue_new_batches(&self) -> bool {
        self.pressure.load(Ordering::Relaxed) != OPEN
    }

    // This hint only affects scheduling. A transaction still reads its
    // own schema after waiting, including after a concurrent migration.
    pub(crate) fn expects_foreign_keys(&self) -> bool {
        self.foreign_keys.load(Ordering::Relaxed)
    }

    pub(crate) fn note_foreign_keys(&self, present: bool) {
        self.foreign_keys.store(present, Ordering::Relaxed);
    }

    fn try_extra(&self) -> Option<BatchWriter<'_>> {
        let shared = self.reservation.try_read()?;
        if self.pressure.load(Ordering::Relaxed) != MIXED || self.expects_foreign_keys() {
            return None;
        }
        // Newcomers may have finished or cancelled during the grace period.
        if 2 * self.lock_state().retrying >= self.pending.load(Ordering::Relaxed) {
            return None;
        }
        let slot = self
            .extra
            .get_or_init(|| async_lock::Semaphore::new(QUEUE_THRESHOLD))
            .try_acquire()?;
        Some(BatchWriter::Extra {
            _slot: slot,
            _shared: shared,
        })
    }

    pub(crate) async fn wait_for_batch(
        &self,
        timeout: Duration,
        mode: BatchMode,
    ) -> Option<BatchWriter<'_>> {
        let mut writer = pin!(async {
            let turn = self.batch.lock().await;
            // Wait for earlier extra writers before opening a reserved
            // transaction. No new extra writer can enter until it finishes.
            let reservation = if mode == BatchMode::Reserved {
                Some(self.reservation.write().await)
            } else {
                None
            };
            BatchWriter::Queued {
                _turn: turn,
                _reservation: reservation,
            }
        });
        // Avoid allocating a timer when admission is immediate.
        if let Some(guard) = writer.as_mut().now_or_never() {
            return Some(guard);
        }
        let deadline = pin!(futures_timer::Delay::new(timeout));
        if mode == BatchMode::Flexible
            && timeout > QUEUE_GRACE
            && self.pressure.load(Ordering::Relaxed) == MIXED
        {
            let grace = pin!(futures_timer::Delay::new(QUEUE_GRACE));
            if let Either::Left((guard, _)) = select(writer.as_mut(), grace).await {
                return Some(guard);
            }
            // Keep the original queue position and deadline if all slots
            // are taken or a retry needs protection while we wait.
            if let Some(guard) = self.try_extra() {
                return Some(guard);
            }
        }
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
        assert!(gate.try_extra().is_none());
        drop((others, last));
        assert!(gate.queue_new_batches());
        drop(first);
        assert!(!gate.queue_new_batches());

        let single = gate.register_conflict();
        assert!(!gate.queue_new_batches());
        single.protect_last_retry();
        assert!(gate.queue_new_batches());
        let pending: Vec<_> = (0..4 * QUEUE_THRESHOLD)
            .map(|_| gate.track_batch())
            .collect();
        let others: Vec<_> = (1..QUEUE_THRESHOLD)
            .map(|_| gate.register_conflict())
            .collect();
        assert!(
            gate.try_extra().is_none(),
            "a final retry must stay protected"
        );
        drop((pending, others));
        drop(single);
        assert!(!gate.queue_new_batches());
    }

    #[test]
    fn scheduling_counts_only_pending_batches_and_resets_after_cancellation() {
        let gate = Gate::default();
        let mut pending: Vec<_> = (0..=2 * QUEUE_THRESHOLD)
            .map(|_| gate.track_batch())
            .collect();
        // A queued batch has no connection yet and cannot pin a migration.
        drop(gate.enter(true).unwrap());
        let readers: Vec<_> = (0..QUEUE_THRESHOLD)
            .map(|_| gate.enter(false).unwrap())
            .collect();
        for mixed in [true, false] {
            let conflicts: Vec<_> = (0..QUEUE_THRESHOLD)
                .map(|_| gate.register_conflict())
                .collect();
            assert_eq!(gate.try_extra().is_some(), mixed);
            drop(pending.pop());
            assert!(gate.try_extra().is_none());
            drop(conflicts);
        }
        drop((readers, pending));
        assert_eq!(gate.pending.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn mixed_load_allows_bounded_extra_writers_until_pressure_rises() {
        use futures_executor::block_on;
        use futures_util::FutureExt;

        let gate = Gate::default();
        let _pending: Vec<_> = (0..5 * QUEUE_THRESHOLD)
            .map(|_| gate.track_batch())
            .collect();
        let conflicts: Vec<_> = (0..QUEUE_THRESHOLD)
            .map(|_| gate.register_conflict())
            .collect();
        let reservation =
            block_on(gate.wait_for_batch(Duration::ZERO, BatchMode::Reserved)).unwrap();
        assert!(gate.try_extra().is_none());
        drop(reservation);
        let writer = block_on(gate.wait_for_batch(Duration::ZERO, BatchMode::Queued)).unwrap();
        let extra =
            block_on(gate.wait_for_batch(crate::BUSY_TIMEOUT, BatchMode::Flexible)).unwrap();
        let rest: Vec<_> = (1..QUEUE_THRESHOLD)
            .map(|_| gate.try_extra().unwrap())
            .collect();
        assert!(gate.try_extra().is_none());
        drop(extra);
        assert!(gate.try_extra().is_some());
        gate.note_foreign_keys(true);
        assert!(gate.try_extra().is_none());
        gate.note_foreign_keys(false);

        // Pressure can rise after a fresh caller has already started waiting.
        let last = gate.try_extra().unwrap();
        let mut waiting = pin!(gate.wait_for_batch(crate::BUSY_TIMEOUT, BatchMode::Flexible));
        assert!(waiting.as_mut().now_or_never().is_none());
        let more: Vec<_> = (0..QUEUE_THRESHOLD)
            .map(|_| gate.register_conflict())
            .collect();
        drop((last, rest, more));
        assert!(gate.try_extra().is_none());
        drop(writer);
        drop(block_on(waiting).unwrap());
        drop(conflicts);
        assert!(!gate.queue_new_batches());
        assert!(gate.try_extra().is_none());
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
