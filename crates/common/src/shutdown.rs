//! Shared graceful stop-signal handling and forced-exit watchdog.
//!
//! Used by both `akidb-server` and `akidb-coordinator` so process termination
//! semantics remain consistent across binaries.

use std::future::Future;
#[cfg(unix)]
use std::sync::Arc;
use std::time::Duration;
use tracing::{info, warn};

/// Already-installed Unix stop-signal streams shared by the first-signal
/// waiter and the second-signal watcher.
#[cfg(unix)]
pub struct StopSignalStreams {
    interrupt: Option<tokio::signal::unix::Signal>,
    terminate: Option<tokio::signal::unix::Signal>,
}

#[cfg(unix)]
impl StopSignalStreams {
    /// Install SIGINT and SIGTERM handlers immediately.
    ///
    /// Must be called inside a Tokio runtime with its I/O/signal driver enabled.
    pub fn install() -> Self {
        let interrupt = match tokio::signal::unix::signal(
            tokio::signal::unix::SignalKind::interrupt(),
        ) {
            Ok(signal) => Some(signal),
            Err(error) => {
                warn!(%error, "failed to install SIGINT handler; SIGINT will not stop the process");
                None
            }
        };
        let terminate = match tokio::signal::unix::signal(
            tokio::signal::unix::SignalKind::terminate(),
        ) {
            Ok(signal) => Some(signal),
            Err(error) => {
                warn!(%error, "failed to install SIGTERM handler; SIGTERM will not stop the process");
                None
            }
        };
        Self {
            interrupt,
            terminate,
        }
    }

    /// Return `true` when both SIGINT and SIGTERM handlers were installed.
    pub fn has_handlers(&self) -> bool {
        self.interrupt.is_some() && self.terminate.is_some()
    }
}

#[cfg(unix)]
async fn wait_for_stream(signal: &mut Option<tokio::signal::unix::Signal>) {
    match signal {
        Some(signal) => {
            let _ = signal.recv().await;
        }
        None => std::future::pending::<()>().await,
    }
}

/// Which stop signal triggered shutdown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopSignalKind {
    Interrupt,
    Terminate,
}

#[cfg(unix)]
async fn wait_for_stop_signal(
    streams: Arc<tokio::sync::Mutex<StopSignalStreams>>,
) -> StopSignalKind {
    let mut streams = streams.lock().await;
    let StopSignalStreams {
        interrupt,
        terminate,
    } = &mut *streams;
    tokio::select! {
        _ = wait_for_stream(interrupt) => StopSignalKind::Interrupt,
        _ = wait_for_stream(terminate) => StopSignalKind::Terminate,
    }
}

/// Installs the Unix stop-signal handlers immediately and returns a future
/// that completes on the first signal together with the installed streams.
///
/// The handlers are installed when this function is called, not when the
/// returned future is first polled, so a signal delivered right after the
/// listener starts accepting connections is still handled. The second value
/// holds the same streams so the second-signal watcher can reuse them.
/// Must be called inside a Tokio runtime.
#[cfg(unix)]
pub fn first_stop_signal() -> (
    impl Future<Output = StopSignalKind> + Send + 'static,
    Arc<tokio::sync::Mutex<StopSignalStreams>>,
) {
    let streams = Arc::new(tokio::sync::Mutex::new(StopSignalStreams::install()));
    let first = wait_for_stop_signal(Arc::clone(&streams));
    (first, streams)
}

#[cfg(unix)]
async fn wait_for_second_stop_signal(streams: Arc<tokio::sync::Mutex<StopSignalStreams>>) {
    let _ = wait_for_stop_signal(streams).await;
}

/// On non-Unix platforms the Ctrl+C handler stays lazy and is installed when
/// the returned future is first polled.
#[cfg(not(unix))]
async fn shutdown_signal() -> StopSignalKind {
    if let Err(error) = tokio::signal::ctrl_c().await {
        warn!(%error, "failed to install SIGINT handler; SIGINT will not stop the process");
        std::future::pending::<()>().await;
    }
    StopSignalKind::Interrupt
}

#[cfg(not(unix))]
pub fn first_stop_signal() -> (impl Future<Output = StopSignalKind> + Send + 'static, ()) {
    let first = async { shutdown_signal().await };
    (first, ())
}

#[cfg(not(unix))]
async fn wait_for_second_stop_signal(_streams: ()) {
    let _ = shutdown_signal().await;
}

/// Starts a detached watchdog thread that forces the process to exit after
/// `deadline`. Forced exit is equivalent to the SIGKILL a supervisor would
/// send, so durable state must already tolerate it.
pub fn arm_forced_exit(deadline: Duration) {
    let spawned = std::thread::Builder::new()
        .name("shutdown-watchdog".to_string())
        .spawn(move || {
            std::thread::sleep(deadline);
            tracing::error!(
                ?deadline,
                "shutdown did not finish within the deadline; forcing process exit"
            );
            std::process::exit(1);
        });
    if let Err(error) = spawned {
        warn!(%error, "failed to start shutdown watchdog; forced exit is disabled");
    }
}

/// Completes on the first stop signal after arming the forced-exit watchdog
/// for `drain_timeout + exit_grace`. A second stop signal during the drain
/// logs a warning and exits the process without waiting. If SIGINT and
/// SIGTERM both arrive before the first is handled, the other one counts as
/// that second signal.
///
/// On Unix the SIGINT and SIGTERM handlers are installed when this function is
/// called, before the caller binds its listener. On other platforms the Ctrl+C
/// handler is installed when the returned future is first polled. Must be
/// called inside the Tokio runtime.
pub fn stop_signal(
    drain_timeout: Duration,
    exit_grace: Duration,
    interrupt_log: &'static str,
    terminate_log: &'static str,
) -> impl Future<Output = ()> + Send + 'static {
    let (first, second) = first_stop_signal();
    let deadline = drain_timeout.saturating_add(exit_grace);
    async move {
        match first.await {
            StopSignalKind::Interrupt => info!("{interrupt_log}"),
            StopSignalKind::Terminate => info!("{terminate_log}"),
        }
        arm_forced_exit(deadline);
        tokio::spawn(async move {
            wait_for_second_stop_signal(second).await;
            warn!("second stop signal received; exiting without waiting for the drain");
            std::process::exit(1);
        });
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn first_stop_signal_installs_handlers_and_releases_lock() {
        let (signal, streams) = first_stop_signal();
        {
            let guard = streams
                .try_lock()
                .expect("streams lock should be unheld before polling");
            assert!(guard.has_handlers());
        }
        let pid = std::process::id().to_string();
        let status = std::process::Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .expect("run kill");
        assert!(status.success(), "kill -TERM failed: {status}");
        tokio::time::timeout(Duration::from_secs(5), signal)
            .await
            .expect("first_stop_signal should resolve on SIGTERM");
        assert!(
            streams.try_lock().is_ok(),
            "streams lock should be released after first_stop_signal resolves"
        );
    }
}
