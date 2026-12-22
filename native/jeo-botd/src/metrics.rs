use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::auth::{current_rss_bytes, now_ms};

#[derive(Debug)]
pub struct Metrics {
    pub events_in: AtomicU64,
    pub events_dropped_allowlist: AtomicU64,
    pub events_forwarded: AtomicU64,
    pub rest_requests: AtomicU64,
    pub rest_429s: AtomicU64,
    pub rest_cooldown_ms: AtomicU64,
    pub ws_reconnects: AtomicU64,
    pub ws_heartbeats_sent: AtomicU64,
    pub ws_heartbeat_acks: AtomicU64,
    pub last_ping_ms: AtomicU64,
    pub active_workers: AtomicU64,
    pub worker_starts: AtomicU64,
    pub worker_stops: AtomicU64,
    pub worker_restarts: AtomicU64,
    pub worker_crash_loops: AtomicU64,
    pub queue_drops_progress: AtomicU64,
    pub queue_drops_events: AtomicU64,
    pub started_at_ms: AtomicU64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MetricsSnapshot {
    pub events_in: u64,
    pub events_dropped_allowlist: u64,
    pub events_forwarded: u64,
    pub rest_requests: u64,
    #[serde(rename = "rest429s")]
    pub rest_429s: u64,
    pub rest_cooldown_ms: u64,
    pub ws_reconnects: u64,
    pub ws_heartbeats_sent: u64,
    pub ws_heartbeat_acks: u64,
    pub last_ping_ms: u64,
    pub active_workers: u64,
    pub worker_starts: u64,
    pub worker_stops: u64,
    pub worker_restarts: u64,
    pub worker_crash_loops: u64,
    pub queue_drops_progress: u64,
    pub queue_drops_events: u64,
    pub started_at_ms: u64,
    pub uptime_ms: u64,
    pub rss_bytes: u64,
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        Self {
            events_in: AtomicU64::new(0),
            events_dropped_allowlist: AtomicU64::new(0),
            events_forwarded: AtomicU64::new(0),
            rest_requests: AtomicU64::new(0),
            rest_429s: AtomicU64::new(0),
            rest_cooldown_ms: AtomicU64::new(0),
            ws_reconnects: AtomicU64::new(0),
            ws_heartbeats_sent: AtomicU64::new(0),
            ws_heartbeat_acks: AtomicU64::new(0),
            last_ping_ms: AtomicU64::new(0),
            active_workers: AtomicU64::new(0),
            worker_starts: AtomicU64::new(0),
            worker_stops: AtomicU64::new(0),
            worker_restarts: AtomicU64::new(0),
            worker_crash_loops: AtomicU64::new(0),
            queue_drops_progress: AtomicU64::new(0),
            queue_drops_events: AtomicU64::new(0),
            started_at_ms: AtomicU64::new(now_ms()),
        }
    }

    pub fn snapshot(&self) -> MetricsSnapshot {
        let started_at_ms = self.started_at_ms.load(Ordering::Relaxed);
        let now = now_ms();
        MetricsSnapshot {
            events_in: self.events_in.load(Ordering::Relaxed),
            events_dropped_allowlist: self.events_dropped_allowlist.load(Ordering::Relaxed),
            events_forwarded: self.events_forwarded.load(Ordering::Relaxed),
            rest_requests: self.rest_requests.load(Ordering::Relaxed),
            rest_429s: self.rest_429s.load(Ordering::Relaxed),
            rest_cooldown_ms: self.rest_cooldown_ms.load(Ordering::Relaxed),
            ws_reconnects: self.ws_reconnects.load(Ordering::Relaxed),
            ws_heartbeats_sent: self.ws_heartbeats_sent.load(Ordering::Relaxed),
            ws_heartbeat_acks: self.ws_heartbeat_acks.load(Ordering::Relaxed),
            last_ping_ms: self.last_ping_ms.load(Ordering::Relaxed),
            active_workers: self.active_workers.load(Ordering::Relaxed),
            worker_starts: self.worker_starts.load(Ordering::Relaxed),
            worker_stops: self.worker_stops.load(Ordering::Relaxed),
            worker_restarts: self.worker_restarts.load(Ordering::Relaxed),
            worker_crash_loops: self.worker_crash_loops.load(Ordering::Relaxed),
            queue_drops_progress: self.queue_drops_progress.load(Ordering::Relaxed),
            queue_drops_events: self.queue_drops_events.load(Ordering::Relaxed),
            started_at_ms,
            uptime_ms: now.saturating_sub(started_at_ms),
            rss_bytes: current_rss_bytes(),
        }
    }
}
