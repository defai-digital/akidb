//! Backpressure handling for the coordinator
//!
//! This module implements:
//! - In-flight request tracking
//! - Rate limiting
//! - Queue depth limits
//! - Graceful degradation under load

use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

/// Configuration for backpressure handling
#[derive(Debug, Clone)]
pub struct BackpressureConfig {
    /// Maximum concurrent requests
    pub max_concurrent: usize,
    /// Maximum requests per second (0 = unlimited)
    pub rate_limit_rps: u64,
    /// Time window for rate limiting
    pub rate_window: Duration,
    /// Queue depth before rejecting (0 = no queue limit)
    pub max_queue_depth: usize,
    /// Whether to shed load when overloaded
    pub enable_load_shedding: bool,
}

impl Default for BackpressureConfig {
    fn default() -> Self {
        Self {
            max_concurrent: 1000,
            rate_limit_rps: 0, // Unlimited by default
            rate_window: Duration::from_secs(1),
            max_queue_depth: 5000,
            enable_load_shedding: true,
        }
    }
}

fn sanitize_config(mut config: BackpressureConfig) -> BackpressureConfig {
    config.max_concurrent = config.max_concurrent.clamp(1, Semaphore::MAX_PERMITS);
    config
}

/// Error returned when request is rejected due to backpressure
#[derive(Debug, Clone)]
pub enum BackpressureError {
    /// Too many concurrent requests
    TooManyConcurrent { current: usize, max: usize },
    /// Rate limit exceeded
    RateLimitExceeded { current_rps: u64, max_rps: u64 },
    /// Queue depth exceeded
    QueueDepthExceeded { current: usize, max: usize },
}

impl std::fmt::Display for BackpressureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooManyConcurrent { current, max } => {
                write!(f, "Too many concurrent requests: {}/{}", current, max)
            }
            Self::RateLimitExceeded {
                current_rps,
                max_rps,
            } => {
                write!(
                    f,
                    "Rate limit exceeded: {} RPS (max: {})",
                    current_rps, max_rps
                )
            }
            Self::QueueDepthExceeded { current, max } => {
                write!(f, "Queue depth exceeded: {}/{}", current, max)
            }
        }
    }
}

impl std::error::Error for BackpressureError {}

/// Guard that tracks an in-flight request
pub struct RequestGuard<'a> {
    controller: &'a BackpressureController,
    _permit: tokio::sync::SemaphorePermit<'a>,
}

impl<'a> Drop for RequestGuard<'a> {
    fn drop(&mut self) {
        self.controller.in_flight.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Fixed window that restarts on the first request after expiry.
struct RateLimiter {
    /// Requests in current window
    count: AtomicU64,
    /// Window start time
    window_start: parking_lot::Mutex<Instant>,
    /// Window duration
    window: Duration,
    /// Max requests per window
    max_requests: u64,
}

impl RateLimiter {
    fn new(max_rps: u64, window: Duration) -> Self {
        let window = window.max(Duration::from_millis(1));
        let max_requests = requests_per_window(max_rps, window.as_millis());
        Self {
            count: AtomicU64::new(0),
            window_start: parking_lot::Mutex::new(Instant::now()),
            window,
            max_requests,
        }
    }

    fn try_acquire(&self, clock: impl FnOnce() -> Instant) -> Result<(), (u64, u64)> {
        if self.max_requests == 0 {
            return Ok(()); // Unlimited
        }

        let mut window_start = self.window_start.lock();
        // Read the clock under the lock so waiters see the current window.
        let now = clock();
        let elapsed = now.duration_since(*window_start);

        if elapsed >= self.window {
            *window_start = now;
            self.count.store(1, Ordering::Release);
            return Ok(());
        }

        // Atomically reserve a slot without wrapping at u64::MAX.
        let mut current = self.count.load(Ordering::Acquire);
        loop {
            if current >= self.max_requests {
                let current_rps = requests_per_second(current, elapsed.as_millis());
                let max_rps = requests_per_second(self.max_requests, self.window.as_millis());
                return Err((current_rps, max_rps));
            }

            match self.count.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }

        Ok(())
    }

    fn current_rate(&self, clock: impl FnOnce() -> Instant) -> u64 {
        let window_start = self.window_start.lock();
        let elapsed = clock().duration_since(*window_start);
        let count = self.count.load(Ordering::Acquire);

        requests_per_second(count, elapsed.as_millis())
    }
}

fn requests_per_second(requests: u64, elapsed_ms: u128) -> u64 {
    let rps = u128::from(requests) * 1000 / elapsed_ms.max(1);
    rps.min(u64::MAX as u128) as u64
}

fn requests_per_window(max_rps: u64, window_ms: u128) -> u64 {
    if max_rps == 0 {
        0
    } else {
        let requests = u128::from(max_rps).saturating_mul(window_ms.max(1)) / 1000;
        requests.clamp(1, u64::MAX as u128) as u64
    }
}

/// Controls backpressure for incoming requests
pub struct BackpressureController {
    /// Semaphore for limiting concurrent requests
    semaphore: Semaphore,
    /// Current in-flight requests
    in_flight: AtomicUsize,
    /// Current queue depth (waiting requests)
    queue_depth: AtomicUsize,
    /// Rate limiter
    rate_limiter: RateLimiter,
    /// Configuration
    config: BackpressureConfig,
    /// Total accepted requests
    accepted: AtomicU64,
    /// Total rejected requests
    rejected: AtomicU64,
    /// Total shed requests (when load shedding)
    shed: AtomicU64,
}

impl BackpressureController {
    /// Create a new backpressure controller with default config
    pub fn new() -> Self {
        Self::with_config(BackpressureConfig::default())
    }

    /// Create a new backpressure controller with custom config
    pub fn with_config(config: BackpressureConfig) -> Self {
        let config = sanitize_config(config);
        Self {
            semaphore: Semaphore::new(config.max_concurrent),
            in_flight: AtomicUsize::new(0),
            queue_depth: AtomicUsize::new(0),
            rate_limiter: RateLimiter::new(config.rate_limit_rps, config.rate_window),
            config,
            accepted: AtomicU64::new(0),
            rejected: AtomicU64::new(0),
            shed: AtomicU64::new(0),
        }
    }

    /// Try to acquire a request permit
    ///
    /// Returns a guard that releases the permit when dropped.
    /// Returns an error if backpressure thresholds are exceeded.
    pub async fn try_acquire(&self) -> Result<RequestGuard<'_>, BackpressureError> {
        // Check rate limit first
        if let Err((current_rps, max_rps)) = self.rate_limiter.try_acquire(Instant::now) {
            saturating_increment_u64(&self.rejected);
            return Err(BackpressureError::RateLimitExceeded {
                current_rps,
                max_rps,
            });
        }

        // Check queue depth and reserve a queue slot without a wrap-prone
        // increment/rollback pair.
        match reserve_queue_slot(&self.queue_depth, self.config.max_queue_depth) {
            Ok(_) => {}
            Err(queue_depth) => {
                saturating_increment_u64(&self.rejected);
                return Err(BackpressureError::QueueDepthExceeded {
                    current: queue_depth.saturating_add(1),
                    max: self.config.max_queue_depth,
                });
            }
        }

        // Try to acquire semaphore permit (non-blocking check for load shedding)
        let permit = if self.config.enable_load_shedding {
            match self.semaphore.try_acquire() {
                Ok(permit) => {
                    self.queue_depth.fetch_sub(1, Ordering::AcqRel);
                    permit
                }
                Err(_) => {
                    // FIX BUG-080: Properly implement load shedding by rejecting
                    // immediately when semaphore is full, and increment shed counter.
                    // Previously this fell through to blocking wait, which defeats
                    // the purpose of load shedding.
                    self.queue_depth.fetch_sub(1, Ordering::AcqRel);
                    saturating_increment_u64(&self.shed);
                    saturating_increment_u64(&self.rejected);
                    return Err(BackpressureError::TooManyConcurrent {
                        current: self.in_flight.load(Ordering::Acquire),
                        max: self.config.max_concurrent,
                    });
                }
            }
        } else {
            // Blocking wait
            let permit = self.semaphore.acquire().await.map_err(|_| {
                self.queue_depth.fetch_sub(1, Ordering::AcqRel);
                saturating_increment_u64(&self.rejected);
                BackpressureError::TooManyConcurrent {
                    current: self.in_flight.load(Ordering::Acquire),
                    max: self.config.max_concurrent,
                }
            })?;
            self.queue_depth.fetch_sub(1, Ordering::AcqRel);
            permit
        };

        self.in_flight.fetch_add(1, Ordering::AcqRel);
        saturating_increment_u64(&self.accepted);

        Ok(RequestGuard {
            controller: self,
            _permit: permit,
        })
    }

    /// Get current statistics
    pub fn stats(&self) -> BackpressureStats {
        BackpressureStats {
            in_flight: self.in_flight.load(Ordering::Acquire),
            queue_depth: self.queue_depth.load(Ordering::Acquire),
            current_rps: self.rate_limiter.current_rate(Instant::now),
            total_accepted: self.accepted.load(Ordering::Relaxed),
            total_rejected: self.rejected.load(Ordering::Relaxed),
            total_shed: self.shed.load(Ordering::Relaxed),
            max_concurrent: self.config.max_concurrent,
            max_queue_depth: self.config.max_queue_depth,
            rate_limit_rps: self.config.rate_limit_rps,
        }
    }

    /// Check if the system is under pressure
    pub fn is_under_pressure(&self) -> bool {
        let in_flight = self.in_flight.load(Ordering::Acquire);
        let queue_depth = self.queue_depth.load(Ordering::Acquire);

        // Under pressure if using more than 80% of concurrent capacity
        // or if queue is more than 50% full
        let concurrent_pressure_threshold = self.config.max_concurrent.saturating_mul(8) / 10;
        in_flight > concurrent_pressure_threshold
            || (self.config.max_queue_depth > 0 && queue_depth > (self.config.max_queue_depth / 2))
    }

    /// Get current load as a percentage (0-100+)
    pub fn load_percentage(&self) -> u32 {
        let in_flight = self.in_flight.load(Ordering::Acquire) as u128;
        let max = self.config.max_concurrent as u128;
        if max == 0 {
            return 0;
        }
        let percentage = in_flight.saturating_mul(100) / max;
        percentage.min(u32::MAX as u128) as u32
    }
}

fn reserve_queue_slot(counter: &AtomicUsize, max_depth: usize) -> Result<usize, usize> {
    let mut current = counter.load(Ordering::Acquire);
    loop {
        if max_depth > 0 && current >= max_depth {
            return Err(current);
        }

        let next = current.saturating_add(1);
        match counter.compare_exchange_weak(current, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return Ok(next),
            Err(actual) => current = actual,
        }
    }
}

fn saturating_increment_u64(counter: &AtomicU64) -> u64 {
    let mut current = counter.load(Ordering::Relaxed);
    loop {
        let next = current.saturating_add(1);
        match counter.compare_exchange_weak(current, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return next,
            Err(actual) => current = actual,
        }
    }
}

impl Default for BackpressureController {
    fn default() -> Self {
        Self::new()
    }
}

/// Statistics about backpressure state
#[derive(Debug, Clone)]
pub struct BackpressureStats {
    /// Current in-flight requests
    pub in_flight: usize,
    /// Current queue depth
    pub queue_depth: usize,
    /// Current requests per second
    pub current_rps: u64,
    /// Total accepted requests
    pub total_accepted: u64,
    /// Total rejected requests
    pub total_rejected: u64,
    /// Total shed requests
    pub total_shed: u64,
    /// Maximum concurrent requests allowed
    pub max_concurrent: usize,
    /// Maximum queue depth allowed
    pub max_queue_depth: usize,
    /// Rate limit in RPS
    pub rate_limit_rps: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_basic_acquire_release() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: 2,
            rate_limit_rps: 0,
            max_queue_depth: 10,
            ..Default::default()
        });

        let _guard1 = controller.try_acquire().await.unwrap();
        assert_eq!(controller.in_flight.load(Ordering::Acquire), 1);

        let _guard2 = controller.try_acquire().await.unwrap();
        assert_eq!(controller.in_flight.load(Ordering::Acquire), 2);

        drop(_guard1);
        assert_eq!(controller.in_flight.load(Ordering::Acquire), 1);

        drop(_guard2);
        assert_eq!(controller.in_flight.load(Ordering::Acquire), 0);
    }

    #[tokio::test]
    async fn test_stats() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: 100,
            rate_limit_rps: 1000,
            max_queue_depth: 500,
            ..Default::default()
        });

        let _guard = controller.try_acquire().await.unwrap();
        let stats = controller.stats();

        assert_eq!(stats.in_flight, 1);
        assert_eq!(stats.total_accepted, 1);
        assert_eq!(stats.total_rejected, 0);
        assert_eq!(stats.max_concurrent, 100);
    }

    #[tokio::test]
    async fn test_load_percentage() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: 100,
            rate_limit_rps: 0,
            max_queue_depth: 0,
            ..Default::default()
        });

        assert_eq!(controller.load_percentage(), 0);

        let _guard1 = controller.try_acquire().await.unwrap();
        assert_eq!(controller.load_percentage(), 1);

        // Acquire 49 more
        let mut guards = vec![_guard1];
        for _ in 0..49 {
            guards.push(controller.try_acquire().await.unwrap());
        }

        assert_eq!(controller.load_percentage(), 50);
    }

    #[test]
    fn test_rate_limiter_nonzero_rps_small_window_is_not_unlimited() {
        let limiter = RateLimiter::new(1, Duration::from_millis(100));
        let start = *limiter.window_start.lock();

        assert_eq!(limiter.max_requests, 1);
        assert!(limiter.try_acquire(|| start).is_ok());
        assert!(
            limiter
                .try_acquire(|| start + Duration::from_millis(99))
                .is_err(),
            "nonzero RPS must not be rounded down to unlimited"
        );
        let boundary = start + limiter.window;
        assert!(limiter.try_acquire(|| boundary).is_ok());
        assert!(limiter.try_acquire(|| boundary).is_err());
    }

    #[test]
    fn test_rate_limiter_zero_window_is_sanitized() {
        let limiter = RateLimiter::new(1, Duration::ZERO);

        assert_eq!(limiter.window, Duration::from_millis(1));
        assert_eq!(limiter.max_requests, 1);
    }

    #[test]
    fn test_rate_limiter_current_rate_does_not_overflow() {
        let limiter = RateLimiter::new(0, Duration::from_millis(1));
        limiter.count.store(u64::MAX, Ordering::Release);
        let start = *limiter.window_start.lock();

        assert_eq!(limiter.current_rate(|| start), u64::MAX);
    }

    #[test]
    fn test_rate_limiter_error_rates_do_not_overflow() {
        let mut limiter = RateLimiter::new(u64::MAX, Duration::from_millis(1));
        limiter.max_requests = u64::MAX;
        limiter.count.store(u64::MAX, Ordering::Release);
        let start = *limiter.window_start.lock();

        let (current_rps, max_rps) = limiter
            .try_acquire(|| start + Duration::from_micros(999))
            .expect_err("saturated counter should exceed the rate limit");

        assert_eq!(current_rps, u64::MAX);
        assert_eq!(max_rps, u64::MAX);
        assert_eq!(limiter.count.load(Ordering::Acquire), u64::MAX);
        assert!(limiter.try_acquire(|| start + limiter.window).is_ok());
        assert_eq!(limiter.count.load(Ordering::Acquire), 1);
    }

    #[test]
    fn test_rate_limiter_zero_rps_remains_unlimited() {
        let limiter = RateLimiter::new(0, Duration::from_millis(1));

        assert_eq!(limiter.max_requests, 0);
        assert!(limiter.try_acquire(Instant::now).is_ok());
        assert!(limiter.try_acquire(Instant::now).is_ok());
    }

    #[test]
    fn very_long_windows_preserve_request_capacity() {
        let window = Duration::from_millis(u64::MAX) + Duration::from_millis(1);
        let limiter = RateLimiter::new(1000, window);
        assert_eq!(limiter.max_requests, u64::MAX);
        assert_eq!(requests_per_second(u64::MAX, window.as_millis()), 999);
    }

    #[test]
    fn test_requests_per_window_uses_wide_arithmetic_before_clamping() {
        assert_eq!(
            requests_per_window(u64::MAX, 999),
            ((u64::MAX as u128) * 999 / 1000) as u64
        );
        assert_eq!(requests_per_window(u64::MAX, 1001), u64::MAX);
    }

    #[tokio::test]
    async fn test_zero_max_concurrent_is_sanitized() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: 0,
            rate_limit_rps: 0,
            max_queue_depth: 0,
            enable_load_shedding: false,
            ..Default::default()
        });

        assert_eq!(controller.stats().max_concurrent, 1);

        let guard = tokio::time::timeout(Duration::from_secs(1), controller.try_acquire())
            .await
            .expect("zero max_concurrent should not hang after normalization")
            .expect("normalized controller should accept one request");

        assert_eq!(controller.stats().in_flight, 1);
        drop(guard);
        assert_eq!(controller.stats().in_flight, 0);
    }

    #[tokio::test]
    async fn test_queue_depth_limit_does_not_wrap_at_usize_max() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: 1,
            rate_limit_rps: 0,
            max_queue_depth: 1,
            enable_load_shedding: false,
            ..Default::default()
        });
        controller.queue_depth.store(usize::MAX, Ordering::Release);

        let err = match controller.try_acquire().await {
            Ok(_) => panic!("saturated queue depth should be rejected"),
            Err(err) => err,
        };

        assert!(matches!(err, BackpressureError::QueueDepthExceeded { .. }));
        assert_eq!(controller.queue_depth.load(Ordering::Acquire), usize::MAX);
        assert_eq!(controller.stats().total_rejected, 1);
    }

    #[tokio::test]
    async fn test_backpressure_counters_saturate_without_wrapping() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: 1,
            rate_limit_rps: 0,
            max_queue_depth: 0,
            enable_load_shedding: true,
            ..Default::default()
        });
        controller.accepted.store(u64::MAX, Ordering::Release);
        controller.rejected.store(u64::MAX, Ordering::Release);
        controller.shed.store(u64::MAX, Ordering::Release);

        let guard = controller
            .try_acquire()
            .await
            .expect("first request should acquire the only permit");
        let err = match controller.try_acquire().await {
            Ok(_) => panic!("second request should be shed"),
            Err(err) => err,
        };

        assert!(matches!(err, BackpressureError::TooManyConcurrent { .. }));
        let stats = controller.stats();
        assert_eq!(stats.total_accepted, u64::MAX);
        assert_eq!(stats.total_rejected, u64::MAX);
        assert_eq!(stats.total_shed, u64::MAX);
        drop(guard);
    }

    #[test]
    fn test_is_under_pressure_extreme_max_concurrent_does_not_overflow() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: usize::MAX,
            rate_limit_rps: 0,
            max_queue_depth: 0,
            enable_load_shedding: false,
            ..Default::default()
        });

        assert_eq!(controller.stats().max_concurrent, Semaphore::MAX_PERMITS);
        assert!(!controller.is_under_pressure());
    }

    #[test]
    fn test_load_percentage_extreme_max_concurrent_does_not_overflow() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: usize::MAX,
            rate_limit_rps: 0,
            max_queue_depth: 0,
            enable_load_shedding: false,
            ..Default::default()
        });

        controller
            .in_flight
            .store(Semaphore::MAX_PERMITS, Ordering::Release);

        assert_eq!(controller.load_percentage(), 100);
    }

    #[test]
    fn test_is_under_pressure() {
        let controller = BackpressureController::with_config(BackpressureConfig {
            max_concurrent: 10,
            rate_limit_rps: 0,
            max_queue_depth: 0,
            enable_load_shedding: false,
            ..Default::default()
        });

        assert!(!controller.is_under_pressure());

        // Simulate 9 in-flight requests (90%)
        controller.in_flight.store(9, Ordering::Release);
        assert!(controller.is_under_pressure());
    }
}
