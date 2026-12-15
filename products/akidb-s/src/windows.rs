use std::{
    fs, io,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::{Component, Path, PathBuf, Prefix},
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
};

pub(crate) fn local_path(path: &Path) -> bool {
    path.components().all(|part| match part {
        Component::Prefix(prefix) => {
            matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        }
        Component::Normal(name) => {
            // A colon in a component opens an NTFS alternate data stream.
            // Canonicalize returns a verbatim path; do not give names Win32
            // normally trims a different meaning when appended to that path.
            let name = name.as_encoded_bytes();
            !name.contains(&b':') && !matches!(name.last(), Some(b'.' | b' '))
        }
        _ => true,
    })
}

/// Use one spelling for the database and SQLite's name-based journals.
/// A missing leaf is allowed only when its directory can be resolved and
/// the leaf is not a dangling link.
pub(crate) fn resolve_path(path: &Path) -> io::Result<PathBuf> {
    let invalid_path = || io::Error::new(io::ErrorKind::InvalidInput, "expected a local disk path");
    // Validate the original components before join can interpret a leaf
    // containing a colon as a drive prefix.
    if !local_path(path) {
        return Err(invalid_path());
    }
    let resolved = match path.canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == io::ErrorKind::NotFound => resolve_missing(path)?,
        Err(error) => return Err(error),
    };
    if !local_path(&resolved) {
        return Err(invalid_path());
    }
    Ok(resolved)
}

fn resolve_missing(path: &Path) -> io::Result<PathBuf> {
    match path.symlink_metadata() {
        // A concurrent opener can create the file after canonicalize saw
        // NotFound. Resolve the new entry once. Dangling links still fail.
        Ok(_) => return path.canonicalize(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let parent = parent.canonicalize()?;
    if !parent.metadata()?.is_dir() {
        return Err(io::ErrorKind::NotADirectory.into());
    }
    Ok(parent.join(name))
}

pub(crate) fn has_one_link(path: &Path) -> bool {
    file_info(path).is_ok_and(|info| info.nNumberOfLinks == 1)
}

pub(crate) fn file_info(path: &Path) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let file = fs::OpenOptions::new().access_mode(0).open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the file keeps the handle alive and info is writable for the call.
    let found = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    if found == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_opener_resolves_a_database_created_after_the_initial_lookup() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("race.db");
        assert_eq!(
            path.canonicalize().unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
        // Force the other writer's creation between the two lookups.
        let _writer = fs::File::create_new(&path)?;
        assert_eq!(resolve_missing(&path)?, path.canonicalize()?);
        Ok(())
    }

    #[test]
    fn path_resolution_rejects_stream_leaves_and_file_parents() -> io::Result<()> {
        let directory = tempfile::tempdir()?;
        let file = directory.path().join("source.sqlite");
        fs::write(&file, b"not a directory")?;
        let mut stream = directory.path().as_os_str().to_owned();
        stream.push(r"\C:stream");
        assert_eq!(
            resolve_path(Path::new(&stream)).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        assert!(resolve_path(&file.join("child.sqlite")).is_err());
        Ok(())
    }
}
