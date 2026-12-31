//! AX DB Common - Shared types, errors, and utilities
//!
//! This crate provides common functionality used across all AX DB components.

pub mod binary;
pub mod config;
pub mod crash_point;
pub mod error;
pub mod hash;
pub mod json;
pub mod metrics;
pub mod scheduler;
pub mod shutdown;
pub mod types;

pub use error::{AkiDbError, Result};
pub use types::*;

// Re-export scheduler types
pub use scheduler::{
    BackgroundTask, FailureAction, MetricsSource, ResourceGovernor, ResourceGovernorConfig,
    ResourceRequirements, ResourceSummary, RunningTask, SimpleMetricsSource, TaskContext,
    TaskExecution, TaskResult, TaskSchedule, TaskState,
};
