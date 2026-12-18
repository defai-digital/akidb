//! Error codes shared with `index.js`. A rejection message is
//! `CODE: text`, or `CODE#index: text` for a failed batch statement.

use akidb_s::turso;

pub(crate) const CLOSED: &str = "AKIDB_S_CLOSED";
pub(crate) const INVALID_ARGUMENT: &str = "AKIDB_S_INVALID_ARGUMENT";
pub(crate) const INTEGER_RANGE: &str = "AKIDB_S_INTEGER_RANGE";
pub(crate) const IO: &str = "AKIDB_S_IO";
pub(crate) const MISUSE: &str = "AKIDB_S_MISUSE";
pub(crate) const PANIC: &str = "AKIDB_S_PANIC";
pub(crate) const UNSUPPORTED: &str = "AKIDB_S_UNSUPPORTED";

#[derive(Debug)]
pub(crate) struct Failure {
    code: &'static str,
    index: Option<usize>,
    message: String,
}

impl Failure {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            index: None,
            message: message.into(),
        }
    }

    pub(crate) fn closed(what: &str) -> Self {
        Self::new(CLOSED, format!("{what} is closed"))
    }

    pub(crate) fn into_napi(self) -> napi::Error {
        let text = match self.index {
            Some(index) => format!("{}#{index}: {}", self.code, self.message),
            None => format!("{}: {}", self.code, self.message),
        };
        napi::Error::new(napi::Status::GenericFailure, text)
    }
}

// A failed rollback leaves the outcome unknown, so it is never reported as
// retryable contention, whatever the first error was.
fn classify(error: &turso::Error) -> (&'static str, Option<usize>) {
    match error {
        turso::Error::BatchRollbackFailed { .. } => ("AKIDB_S_ROLLBACK_FAILED", None),
        turso::Error::BatchStatementFailed { index, error, .. } => {
            (classify(error).0, Some(*index))
        }
        error if akidb_s::is_contention(error) => ("AKIDB_S_CONTENTION", None),
        turso::Error::Misuse(_) => (MISUSE, None),
        turso::Error::Constraint(_) => ("AKIDB_S_CONSTRAINT", None),
        turso::Error::Corrupt(_) | turso::Error::NotAdb(_) => ("AKIDB_S_CORRUPT", None),
        turso::Error::IoError(..) => (IO, None),
        _ => ("AKIDB_S_ERROR", None),
    }
}

impl From<turso::Error> for Failure {
    fn from(error: turso::Error) -> Self {
        let (code, index) = classify(&error);
        Self {
            code,
            index,
            message: error.to_string(),
        }
    }
}

impl From<akidb_s::Error> for Failure {
    fn from(error: akidb_s::Error) -> Self {
        let code = match &error {
            akidb_s::Error::Turso(_) => {
                let akidb_s::Error::Turso(inner) = error else {
                    unreachable!()
                };
                return inner.into();
            }
            akidb_s::Error::Sqlite(_) => "AKIDB_S_SQLITE",
            akidb_s::Error::Io(_) => IO,
            akidb_s::Error::DirectorySync(_) => "AKIDB_S_DIRECTORY_SYNC",
            akidb_s::Error::Busy => "AKIDB_S_SNAPSHOT_BUSY",
            akidb_s::Error::Unsupported(_) => UNSUPPORTED,
            akidb_s::Error::Verification(_) => "AKIDB_S_VERIFICATION",
        };
        Self::new(code, error.to_string())
    }
}
