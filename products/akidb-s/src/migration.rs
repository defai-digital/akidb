//! Exclude managed DDL while another session is using a schema snapshot.
//! Turso shares databases by file identity, including independent open calls.

use futures_util::future::{select, Either};
use std::{
    collections::HashMap,
    io,
    path::Path,
    pin::pin,
    sync::{Arc, Mutex, OnceLock, Weak},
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
}

#[derive(Default, Debug)]
pub(crate) struct Gate {
    state: Mutex<State>,
    immediate_batch: async_lock::Mutex<()>,
}

/// A permit holds no OS lock or mutex guard over an await. Its lifetime
/// covers the driver's cursor or transaction, including abort and Drop.
pub(crate) struct Permit<'a>(&'a Gate);

impl Gate {
    pub(crate) async fn wait_for_immediate_batch(
        &self,
        timeout: Duration,
    ) -> turso::Result<async_lock::MutexGuard<'_, ()>> {
        if let Some(guard) = self.immediate_batch.try_lock() {
            return Ok(guard);
        }
        let writer = pin!(self.immediate_batch.lock());
        let deadline = pin!(futures_timer::Delay::new(timeout));
        match select(writer, deadline).await {
            Either::Left((guard, _)) => Ok(guard),
            Either::Right(_) => Err(turso::Error::Busy("waiting for an immediate batch".into())),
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
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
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

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        state.active -= 1;
        state.migrating = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
