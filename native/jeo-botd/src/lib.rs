pub mod auth;
pub mod config;
pub mod discord_rest;
pub mod discord_ws;
pub mod metrics;
pub mod process;
pub mod queue;
pub mod ratelimit;
pub mod server;
pub mod supervisor;
pub mod wire;

pub const DAEMON_VERSION: &str = env!("CARGO_PKG_VERSION");
