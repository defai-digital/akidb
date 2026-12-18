#![cfg(unix)]

use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const READINESS_TIMEOUT: Duration = Duration::from_secs(60);
const EXIT_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(200);
const POLL_INTERVAL: Duration = Duration::from_millis(25);
const BIND_FAILURE_WINDOW: Duration = Duration::from_millis(200);
const MAX_STARTUP_ATTEMPTS: usize = 3;

static NEXT_TEMP_DIR: AtomicU64 = AtomicU64::new(0);

/// Temporary directory removed when the test ends, including on panic.
struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let unique = NEXT_TEMP_DIR.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock is before the Unix epoch")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "akidb-coordinator-shutdown-{label}-{}-{unique}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&path).expect("create temporary directory");
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// A running coordinator process that is always killed and reaped on drop.
struct CoordinatorProcess {
    child: Child,
    grpc_addr: SocketAddr,
    stdout_path: PathBuf,
    stderr_path: PathBuf,
    _dir: TempDir,
}

impl CoordinatorProcess {
    fn spawn(label: &str) -> Self {
        let dir = TempDir::new(label);
        let grpc_port = free_port();
        // The coordinator requires at least one shard address. Connections are
        // created lazily, so an unused loopback address needs no live shard.
        let placeholder_shard_port = free_port();
        let grpc_addr: SocketAddr = format!("127.0.0.1:{grpc_port}")
            .parse()
            .expect("loopback gRPC address parses");

        let stdout_path = dir.path.join("stdout.log");
        let stderr_path = dir.path.join("stderr.log");

        let stdout = std::fs::File::create(&stdout_path).expect("create stdout log file");
        let stderr = std::fs::File::create(&stderr_path).expect("create stderr log file");

        let child = Command::new(env!("CARGO_BIN_EXE_akidb-coordinator"))
            .current_dir(&dir.path)
            .args([
                "--listen",
                &format!("127.0.0.1:{grpc_port}"),
                "--shards",
                &format!("127.0.0.1:{placeholder_shard_port}"),
                "--metrics-port",
                "0",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::from(stdout))
            .stderr(Stdio::from(stderr))
            .spawn()
            .expect("start akidb-coordinator");

        Self {
            child,
            grpc_addr,
            stdout_path,
            stderr_path,
            _dir: dir,
        }
    }

    fn logs(&self) -> String {
        format!(
            "--- stdout ---\n{}\n--- stderr ---\n{}",
            read_log(&self.stdout_path),
            read_log(&self.stderr_path)
        )
    }

    fn wait_for_exit(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.child.try_wait().expect("poll akidb-coordinator") {
                return Some(status);
            }
            if Instant::now() >= deadline {
                return None;
            }
            thread::sleep(POLL_INTERVAL);
        }
    }
}

impl Drop for CoordinatorProcess {
    fn drop(&mut self) {
        // SIGKILL on Unix. Reap so a failing test leaves no coordinator behind.
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn read_log(path: &std::path::Path) -> String {
    std::fs::read_to_string(path)
        .unwrap_or_else(|error| format!("<could not read {}: {error}>", path.display()))
}

fn free_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback port");
    let port = listener
        .local_addr()
        .expect("read ephemeral listener address")
        .port();
    drop(listener);
    port
}

fn wait_until_ready(server: &mut CoordinatorProcess) -> Result<(), ExitStatus> {
    let deadline = Instant::now() + READINESS_TIMEOUT;
    loop {
        if let Some(status) = server.child.try_wait().expect("poll akidb-coordinator") {
            return Err(status);
        }
        if TcpStream::connect_timeout(&server.grpc_addr, CONNECT_TIMEOUT).is_ok() {
            // Another process may have taken the port. In that case this child
            // exits shortly with a bind error, so check that it is still running.
            thread::sleep(BIND_FAILURE_WINDOW);
            return match server.child.try_wait().expect("poll akidb-coordinator") {
                Some(status) => Err(status),
                None => Ok(()),
            };
        }
        if Instant::now() >= deadline {
            panic!(
                "akidb-coordinator did not accept connections on {} within {:?}:\n{}",
                server.grpc_addr,
                READINESS_TIMEOUT,
                server.logs()
            );
        }
        thread::sleep(POLL_INTERVAL);
    }
}

/// Picks fresh ports and a fresh temporary directory on each attempt, retrying
/// when the port picked by `free_port` was taken before the child bound it.
fn start_ready_coordinator(label: &str) -> CoordinatorProcess {
    let mut last_attempt = String::new();
    for _ in 0..MAX_STARTUP_ATTEMPTS {
        let mut server = CoordinatorProcess::spawn(label);
        match wait_until_ready(&mut server) {
            Ok(()) => return server,
            Err(status) => {
                last_attempt = format!(
                    "akidb-coordinator exited before becoming ready ({status}):\n{}",
                    server.logs()
                );
                // Show every failed attempt, so a start-up crash that a
                // retry hides still appears in the test output.
                eprintln!("{last_attempt}");
            }
        }
    }
    panic!(
        "akidb-coordinator did not become ready in {MAX_STARTUP_ATTEMPTS} attempts; last attempt:\n{last_attempt}"
    );
}

fn send_signal(pid: u32, signal: &str) {
    let status = Command::new("kill")
        .args([signal, &pid.to_string()])
        .status()
        .expect("run kill");
    assert!(
        status.success(),
        "kill {signal} failed for pid {pid}: {status}"
    );
}

fn assert_exits_zero_on_signal(signal: &str, expected_signal_name: &str, expected_log: &str) {
    let mut server = start_ready_coordinator(expected_signal_name);

    send_signal(server.child.id(), signal);

    let Some(status) = server.wait_for_exit(EXIT_TIMEOUT) else {
        let logs = server.logs();
        panic!(
            "akidb-coordinator did not exit within {:?} after SIG{expected_signal_name}:\n{logs}",
            EXIT_TIMEOUT
        );
    };
    let logs = server.logs();
    assert_eq!(
        status.code(),
        Some(0),
        "expected exit code 0 after SIG{expected_signal_name}, got {status}:\n{logs}"
    );
    // Exit code 0 alone would also pass if the process stopped by itself.
    assert!(
        logs.contains(expected_log),
        "expected the log line {expected_log:?} after SIG{expected_signal_name}:\n{logs}"
    );
}

#[test]
fn sigterm_on_idle_coordinator_exits_zero() {
    assert_exits_zero_on_signal("-TERM", "TERM", "Received SIGTERM, starting shutdown");
}

#[test]
fn sigint_on_idle_coordinator_exits_zero() {
    assert_exits_zero_on_signal("-INT", "INT", "Received Ctrl+C, starting shutdown");
}
