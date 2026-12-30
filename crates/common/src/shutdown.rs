//! Shared graceful-shutdown stop-signal handling and forced-exit watchdog.
//!
//! Used by both `akidb-server` and `akidb-coordinator` so signal installation,
//! second-signal immediate exit, and drain-timeout enforcement behave
//! identically across server binaries.

use std::future::Future;
use std::time::Duration;
use tracing::{info, warn};

#[cfg(unix)]
use std::sync::Arc;

/// Already-installed Unix stop-signal streams shared by the first-signal
/// waiter and the second-signal watcher.
#[cfg(unix)]
struct StopSignalStreams {
    interrupt: Option<tokio::signal::unix::Signal>,
    terminate: Option<tokio::signal::unix::Signal>,
}

#[cfg(unix)]
impl StopSignalStreams {
    fn install() -> Self {
        let interrupt = match tokio::signal::unix::signal(
            tokio::signal::unix::SignalKind::interrupt(),
        ) {
            Ok(signal) => Some(signal),
            Err(error) => {
                warn!(%error, "failed to install SIGINT handler; SIGINT will not stop the server");
                None
            }
        };
        let terminate = match tokio::signal::unix::signal(
            tokio::signal::unix::SignalKind::terminate(),
        ) {
            Ok(signal) => Some(signal),
            Err(error) => {
                warn!(%error, "failed to install SIGTERM handler; SIGTERM will not stop the server");
                None
            }
        };
        Self {
            interrupt,
            terminate,
        }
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

/// Waits for the next stop signal on the already-installed Unix streams.
#[cfg(unix)]
async fn wait_for_stop_signal(
    streams: Arc<tokio::sync::Mutex<StopSignalStreams>>,
    sigint_message: &'static str,
    sigterm_message: &'static str,
) {
    let mut streams = streams.lock().await;
    let StopSignalStreams {
        interrupt,
        terminate,
    } = &mut *streams;
    tokio::select! {
        _ = wait_for_stream(interrupt) => info!("{sigint_message}"),
        _ = wait_for_stream(terminate) => info!("{sigterm_message}"),
    }
}

/// Installs the Unix stop-signal handlers immediately and returns a future
/// that completes on the first signal together with the installed streams.
///
/// The handlers are installed when this function is called, not when the
/// returned future is first polled, so a signal delivered right after the
/// listener starts accepting connections is still handled.
#[cfg(unix)]
fn first_stop_signal(
    sigint_message: &'static str,
    sigterm_message: &'static str,
) -> (
    impl Future<Output = ()> + Send + 'static,
    Arc<tokio::sync::Mutex<StopSignalStreams>>,
) {
    let streams = Arc::new(tokio::sync::Mutex::new(StopSignalStreams::install()));
    let first = wait_for_stop_signal(Arc::clone(&streams), sigint_message, sigterm_message);
    (first, streams)
}

/// On non-Unix platforms the Ctrl+C handler stays lazy and is installed when
/// the returned future is first polled.
#[cfg(not(unix))]
async fn shutdown_signal(sigint_message: &'static str) {
    if let Err(error) = tokio::signal::ctrl_c().await {
        warn!(%error, "failed to install SIGINT handler; SIGINT will not stop the server");
        std::future::pending::<()>().await;
    }
    info!("{sigint_message}");
}

#[cfg(not(unix))]
fn first_stop_signal(
    sigint_message: &'static str,
    _sigterm_message: &'static str,
) -> (impl Future<Output = ()> + Send + 'static, ()) {
    let first = async move {
        shutdown_signal(sigint_message).await;
    };
    (first, ())
}

#[cfg(not(unix))]
async fn wait_for_second_stop_signal(
    _streams: (),
    sigint_message: &'static str,
    _sigterm_message: &'static str,
) {
    shutdown_signal(sigint_message).await;
}

#[cfg(unix)]
async fn wait_for_second_stop_signal(
    streams: Arc<tokio::sync::Mutex<StopSignalStreams>>,
    sigint_message: &'static str,
    sigterm_message: &'static str,
) {
    wait_for_stop_signal(streams, sigint_message, sigterm_message).await;
}

/// Starts a detached watchdog thread that forces the process to exit after
/// `deadline`. Forced exit is equivalent to the SIGKILL a supervisor would
/// send, so durable state must already tolerate it.
fn arm_forced_exit(deadline: Duration) {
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
/// for `forced_exit_deadline`. A second stop signal during the drain logs a
/// warning and exits the process without waiting. If SIGINT and SIGTERM both
/// arrive before the first is handled, the other one counts as that second
/// signal.
///
/// On Unix the SIGINT and SIGTERM handlers are installed when this function is
/// called, before the caller binds its listener. On other platforms the Ctrl+C
/// handler is installed when the returned future is first polled. Must be
/// called inside the Tokio runtime.
pub fn stop_signal(
    forced_exit_deadline: Duration,
    sigint_message: &'static str,
    sigterm_message: &'static str,
) -> impl Future<Output = ()> + Send + 'static {
    let (first, second) = first_stop_signal(sigint_message, sigterm_message);
    async move {
        first.await;
        arm_forced_exit(forced_exit_deadline);
        tokio::spawn(async move {
            wait_for_second_stop_signal(second, sigint_message, sigterm_message).await;
            warn!("second stop signal received; exiting without waiting for the drain");
            std::process::exit(1);
        });
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stop_signal_installs_handlers_before_first_poll() {
        // Signal dispositions are process-wide. Once any Tokio signal stream
        // for SIGTERM exists in this process, Tokio keeps its handler installed
        // for the rest of the process lifetime, so this SIGTERM is delivered to
        // the listener instead of killing the test binary or confusing other
        // tests that run in parallel. stop_signal calls first_stop_signal
        // synchronously; exercising first_stop_signal avoids arming the
        // forced-exit watchdog and the second-signal exit.
        let (signal, streams) = first_stop_signal(
            "received SIGINT; shutting down",
            "received SIGTERM; shutting down",
        );
        {
            // Without both handlers the SIGTERM below would kill the whole
            // test binary instead of failing this test.
            let installed = streams
                .try_lock()
                .expect("nothing holds the streams before the first poll");
            assert!(
                installed.interrupt.is_some() && installed.terminate.is_some(),
                "SIGINT and SIGTERM handlers should be installed by first_stop_signal"
            );
        }
        let pid = std::process::id().to_string();
        let status = std::process::Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .expect("run kill");
        assert!(status.success(), "kill -TERM failed: {status}");
        tokio::time::timeout(Duration::from_secs(5), signal)
            .await
            .expect("eagerly installed SIGTERM handler should resolve the first stop signal");
    }
}
