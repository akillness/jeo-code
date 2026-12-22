use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::auth::{generate_hex_token, now_ms};
use crate::metrics::Metrics;

pub const REPLAY_BUFFER_MAX_BYTES: usize = 512 * 1024;
pub const HANDOVER_BUFFER_MAX_BYTES: usize = 4 * 1024 * 1024;
pub const EVENT_QUEUE_MAX_ITEMS: usize = 4096;
pub const EVENT_QUEUE_MAX_BYTES: usize = 8 * 1024 * 1024;
pub const CONTROL_QUEUE_MAX_ITEMS: usize = 256;
pub const HEALTH_QUEUE_MAX_ITEMS: usize = 1;
pub const OVERFLOW_QUEUE_MAX_ITEMS: usize = 32;
pub const PROGRESS_QUEUE_MAX_ITEMS: usize = 256;
pub const HANDOVER_TTL: Duration = Duration::from_secs(30);
pub const FRESH_ATTACH_MAX_AGE_MS: u64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Priority {
    Progress = 0,
    Event = 1,
    Overflow = 2,
    Control = 3,
    Health = 4,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventEnvelope {
    pub seq: u64,
    pub event: String,
    pub priority: Priority,
    pub ts_ms: u64,
    pub data: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_key: Option<String>,
}

impl EventEnvelope {
    pub fn approx_bytes(&self) -> usize {
        self.event.len()
            + 64
            + serde_json::to_vec(&self.data).map(|v| v.len()).unwrap_or(0)
            + self.conversation_key.as_ref().map_or(0, String::len)
    }

    pub fn to_wire_value(&self) -> Value {
        json!({
            "type": "event",
            "seq": self.seq,
            "event": self.event,
            "priority": self.priority,
            "tsMs": self.ts_ms,
            "data": self.data,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandoverWindow {
    Open,
    Fenced { id: String, expires_at: Instant },
}

#[derive(Debug, Clone)]
pub struct HandoverTicket {
    pub handover_id: String,
    pub seq: u64,
    pub replay_from_seq: u64,
}

#[derive(Debug, Clone)]
pub struct ClaimResult {
    pub controller_gen: u64,
    pub replay: Vec<EventEnvelope>,
    pub latest_seq: u64,
}

struct EventHubInner {
    next_seq: u64,
    controller_gen: u64,
    handover: HandoverWindow,
    handover_buffer: VecDeque<(EventEnvelope, usize)>,
    handover_bytes: usize,
    replay_buffer: VecDeque<(EventEnvelope, usize)>,
    replay_bytes: usize,
    health: VecDeque<(EventEnvelope, usize)>,
    control: VecDeque<(EventEnvelope, usize)>,
    overflow: VecDeque<(EventEnvelope, usize)>,
    events: VecDeque<(EventEnvelope, usize)>,
    event_bytes: usize,
    progress: HashMap<String, (EventEnvelope, usize)>,
    progress_order: VecDeque<String>,
    dropped_since_overflow: u64,
    closed: bool,
}

pub struct EventHub {
    inner: Mutex<EventHubInner>,
    cv: Condvar,
}

impl Default for EventHub {
    fn default() -> Self {
        Self::new()
    }
}

impl EventHub {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(EventHubInner {
                next_seq: 1,
                controller_gen: 0,
                handover: HandoverWindow::Open,
                handover_buffer: VecDeque::new(),
                handover_bytes: 0,
                replay_buffer: VecDeque::new(),
                replay_bytes: 0,
                health: VecDeque::new(),
                control: VecDeque::new(),
                overflow: VecDeque::new(),
                events: VecDeque::new(),
                event_bytes: 0,
                progress: HashMap::new(),
                progress_order: VecDeque::new(),
                dropped_since_overflow: 0,
                closed: false,
            }),
            cv: Condvar::new(),
        }
    }

    pub fn close(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.closed = true;
        self.cv.notify_all();
    }

    pub fn notify_all(&self) {
        self.cv.notify_all();
    }

    pub fn latest_seq(&self) -> u64 {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_seq.saturating_sub(1)
    }

    pub fn controller_gen(&self) -> u64 {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.controller_gen
    }

    pub fn handover_state_label(&self) -> String {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        expire_handover_if_needed(&mut inner);
        match &inner.handover {
            HandoverWindow::Open => "open".to_string(),
            HandoverWindow::Fenced { .. } => "fenced".to_string(),
        }
    }

    pub fn push(
        &self,
        event: impl Into<String>,
        priority: Priority,
        data: Value,
        conversation_key: Option<String>,
        metrics: &Metrics,
    ) -> u64 {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        expire_handover_if_needed(&mut inner);
        let seq = inner.next_seq;
        inner.next_seq += 1;

        let env = EventEnvelope {
            seq,
            event: event.into(),
            priority,
            ts_ms: now_ms(),
            data,
            conversation_key: conversation_key.clone(),
        };
        let size = env.approx_bytes();

        // Always record non-progress events in the circular replay buffer.
        if priority != Priority::Progress {
            push_replay(&mut inner, env.clone(), size);
        }

        // While fenced for live handover, retain events in the capped 4 MiB handover buffer.
        if matches!(inner.handover, HandoverWindow::Fenced { .. }) {
            push_handover(&mut inner, env.clone(), size, metrics);
        }

        match priority {
            Priority::Health => {
                while inner.health.len() >= HEALTH_QUEUE_MAX_ITEMS {
                    inner.health.pop_front();
                }
                inner.health.push_back((env, size));
            }
            Priority::Control => {
                while inner.control.len() >= CONTROL_QUEUE_MAX_ITEMS {
                    let drop_idx = inner
                        .control
                        .iter()
                        .position(|(e, _)| e.event != "worker.exit")
                        .unwrap_or(0);
                    inner.control.remove(drop_idx);
                    metrics.queue_drops_events.fetch_add(1, Ordering::Relaxed);
                }
                inner.control.push_back((env, size));
            }
            Priority::Overflow => {
                while inner.overflow.len() >= OVERFLOW_QUEUE_MAX_ITEMS {
                    inner.overflow.pop_front();
                }
                inner.overflow.push_back((env, size));
            }
            Priority::Event => {
                while inner.events.len() >= EVENT_QUEUE_MAX_ITEMS
                    || (inner.event_bytes + size > EVENT_QUEUE_MAX_BYTES && !inner.events.is_empty())
                {
                    if let Some((_, dropped_size)) = inner.events.pop_front() {
                        inner.event_bytes = inner.event_bytes.saturating_sub(dropped_size);
                        inner.dropped_since_overflow += 1;
                        metrics.queue_drops_events.fetch_add(1, Ordering::Relaxed);
                    }
                }
                inner.event_bytes += size;
                inner.events.push_back((env, size));

                if inner.dropped_since_overflow > 0 && inner.overflow.is_empty() {
                    let count = inner.dropped_since_overflow;
                    inner.dropped_since_overflow = 0;
                    let ov_seq = inner.next_seq;
                    inner.next_seq += 1;
                    let ov = EventEnvelope {
                        seq: ov_seq,
                        event: "queue.overflow".to_string(),
                        priority: Priority::Overflow,
                        ts_ms: now_ms(),
                        data: json!({ "droppedEvents": count }),
                        conversation_key: None,
                    };
                    let ov_size = ov.approx_bytes();
                    push_replay(&mut inner, ov.clone(), ov_size);
                    while inner.overflow.len() >= OVERFLOW_QUEUE_MAX_ITEMS {
                        inner.overflow.pop_front();
                    }
                    inner.overflow.push_back((ov, ov_size));
                }
            }
            Priority::Progress => {
                let key = conversation_key.unwrap_or_else(|| "default".to_string());
                if inner.progress.contains_key(&key) {
                    metrics.queue_drops_progress.fetch_add(1, Ordering::Relaxed);
                } else {
                    while inner.progress.len() >= PROGRESS_QUEUE_MAX_ITEMS {
                        let Some(old_key) = inner.progress_order.pop_front() else {
                            break;
                        };
                        if inner.progress.remove(&old_key).is_some() {
                            metrics.queue_drops_progress.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    inner.progress_order.push_back(key.clone());
                }
                inner.progress.insert(key, (env, size));
            }
        }

        self.cv.notify_all();
        seq
    }

    pub fn replay_since(&self, since_seq: u64) -> Vec<EventEnvelope> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .replay_buffer
            .iter()
            .filter(|(e, _)| e.seq > since_seq)
            .map(|(e, _)| e.clone())
            .collect()
    }

    pub fn prepare_handover(&self) -> HandoverTicket {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let handover_id = generate_hex_token(16)
            .unwrap_or_else(|_| format!("ho-{}-{}", std::process::id(), now_ms()));
        let seq = inner.next_seq.saturating_sub(1);
        let replay_from_seq = inner
            .replay_buffer
            .front()
            .map(|(e, _)| e.seq.saturating_sub(1))
            .unwrap_or(seq);
        inner.handover = HandoverWindow::Fenced {
            id: handover_id.clone(),
            expires_at: Instant::now() + HANDOVER_TTL,
        };
        inner.handover_buffer.clear();
        inner.handover_bytes = 0;
        HandoverTicket {
            handover_id,
            seq,
            replay_from_seq,
        }
    }

    pub fn claim_controller(
        &self,
        handover_id: Option<&str>,
        resume_seq: Option<u64>,
    ) -> Result<ClaimResult, String> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        expire_handover_if_needed(&mut inner);
        if let Some(id) = handover_id {
            match &inner.handover {
                HandoverWindow::Fenced { id: expected, .. } if expected == id => {}
                _ => return Err("handover token is missing, expired, or invalid".to_string()),
            }
        }

        inner.controller_gen += 1;
        let controller_gen = inner.controller_gen;

        let mut merged: BTreeMap<u64, EventEnvelope> = BTreeMap::new();
        if let Some(since) = resume_seq {
            for (env, _) in &inner.replay_buffer {
                if env.seq > since {
                    merged.insert(env.seq, env.clone());
                }
            }
            for (env, _) in &inner.handover_buffer {
                if env.seq > since {
                    merged.insert(env.seq, env.clone());
                }
            }
        } else if handover_id.is_some() {
            for (env, _) in &inner.handover_buffer {
                merged.insert(env.seq, env.clone());
            }
        }

        inner.handover = HandoverWindow::Open;
        inner.handover_buffer.clear();
        inner.handover_bytes = 0;

        if resume_seq.is_some() || handover_id.is_some() {
            // Clear stale queued events for the evicted controller; the new controller
            // receives the deterministic replay slice first.
            inner.health.clear();
            inner.control.clear();
            inner.overflow.clear();
            inner.events.clear();
            inner.event_bytes = 0;
            inner.progress.clear();
            inner.progress_order.clear();
        } else {
            // Fresh attach: drop stale queued events and progress older than 5s so
            // `/bot attach` never executes hours-old messages.
            let cutoff_ms = now_ms().saturating_sub(FRESH_ATTACH_MAX_AGE_MS);
            let mut dropped_bytes = 0usize;
            inner.events.retain(|(env, size)| {
                if env.ts_ms < cutoff_ms {
                    dropped_bytes = dropped_bytes.saturating_add(*size);
                    false
                } else {
                    true
                }
            });
            inner.event_bytes = inner.event_bytes.saturating_sub(dropped_bytes);
            let inner_ref = &mut *inner;
            let progress = &mut inner_ref.progress;
            let progress_order = &mut inner_ref.progress_order;
            progress.retain(|_, (env, _)| env.ts_ms >= cutoff_ms);
            progress_order.retain(|key| progress.contains_key(key));
        }

        let latest_seq = inner.next_seq.saturating_sub(1);
        self.cv.notify_all();
        Ok(ClaimResult {
            controller_gen,
            replay: merged.into_values().collect(),
            latest_seq,
        })
    }

    /// Pop the next highest-priority event for controller `expected_gen`.
    /// Returns `(false, None)` if evicted (`controller_gen != expected_gen`),
    /// disconnected, or closed — without dequeuing any live event.
    pub fn pop_for_controller(
        &self,
        expected_gen: u64,
        disconnected: &AtomicBool,
        timeout: Duration,
    ) -> (bool, Option<EventEnvelope>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if inner.closed
                || inner.controller_gen != expected_gen
                || disconnected.load(Ordering::Acquire)
            {
                return (false, None);
            }
            if let Some(env) = pop_next(&mut inner) {
                return (true, Some(env));
            }
            let (guard, wait_res) = self
                .cv
                .wait_timeout(inner, timeout)
                .unwrap_or_else(|e| e.into_inner());
            inner = guard;
            if inner.closed
                || inner.controller_gen != expected_gen
                || disconnected.load(Ordering::Acquire)
            {
                return (false, None);
            }
            if wait_res.timed_out() {
                return (true, pop_next(&mut inner));
            }
        }
    }
}

fn expire_handover_if_needed(inner: &mut EventHubInner) {
    let expired = matches!(
        &inner.handover,
        HandoverWindow::Fenced { expires_at, .. } if Instant::now() >= *expires_at
    );
    if expired {
        inner.handover = HandoverWindow::Open;
        inner.handover_buffer.clear();
        inner.handover_bytes = 0;
    }
}

fn push_replay(inner: &mut EventHubInner, env: EventEnvelope, size: usize) {
    if size > REPLAY_BUFFER_MAX_BYTES {
        return;
    }
    while inner.replay_bytes + size > REPLAY_BUFFER_MAX_BYTES && !inner.replay_buffer.is_empty() {
        if let Some((_, old_size)) = inner.replay_buffer.pop_front() {
            inner.replay_bytes = inner.replay_bytes.saturating_sub(old_size);
        }
    }
    inner.replay_bytes += size;
    inner.replay_buffer.push_back((env, size));
}

fn push_handover(inner: &mut EventHubInner, env: EventEnvelope, size: usize, metrics: &Metrics) {
    while inner.handover_bytes + size > HANDOVER_BUFFER_MAX_BYTES
        && !inner.handover_buffer.is_empty()
    {
        // Drop oldest Progress first, then oldest Event; never drop Control/Health if avoidable.
        let drop_idx = inner
            .handover_buffer
            .iter()
            .position(|(e, _)| e.priority == Priority::Progress)
            .or_else(|| {
                inner
                    .handover_buffer
                    .iter()
                    .position(|(e, _)| e.priority == Priority::Event)
            });
        let Some(idx) = drop_idx else {
            break;
        };
        if let Some((dropped, old_size)) = inner.handover_buffer.remove(idx) {
            inner.handover_bytes = inner.handover_bytes.saturating_sub(old_size);
            if dropped.priority == Priority::Progress {
                metrics.queue_drops_progress.fetch_add(1, Ordering::Relaxed);
            } else {
                metrics.queue_drops_events.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
    inner.handover_bytes += size;
    inner.handover_buffer.push_back((env, size));
}

fn pop_next(inner: &mut EventHubInner) -> Option<EventEnvelope> {
    if let Some((env, _)) = inner.health.pop_front() {
        return Some(env);
    }
    if let Some((env, _)) = inner.control.pop_front() {
        return Some(env);
    }
    if let Some((env, _)) = inner.overflow.pop_front() {
        return Some(env);
    }
    if let Some((env, size)) = inner.events.pop_front() {
        inner.event_bytes = inner.event_bytes.saturating_sub(size);
        return Some(env);
    }
    while let Some(key) = inner.progress_order.pop_front() {
        if let Some((env, _)) = inner.progress.remove(&key) {
            return Some(env);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn priority_order_and_progress_coalescing() {
        let hub = EventHub::new();
        let metrics = Metrics::new();
        let disconnected = AtomicBool::new(false);

        hub.push("p1", Priority::Progress, json!({"v": 1}), Some("c1".into()), &metrics);
        hub.push("p2", Priority::Progress, json!({"v": 2}), Some("c1".into()), &metrics);
        hub.push("ev", Priority::Event, json!({}), None, &metrics);
        hub.push("ov", Priority::Overflow, json!({}), None, &metrics);
        hub.push("ctl", Priority::Control, json!({}), None, &metrics);
        hub.push("hlth", Priority::Health, json!({}), None, &metrics);

        let claim = hub.claim_controller(None, None).unwrap();
        let mut names = Vec::new();
        for _ in 0..5 {
            let (active, ev) =
                hub.pop_for_controller(claim.controller_gen, &disconnected, Duration::from_millis(5));
            assert!(active);
            names.push(ev.unwrap().event);
        }
        assert_eq!(names, vec!["hlth", "ctl", "ov", "ev", "p2"]);
        assert_eq!(metrics.queue_drops_progress.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn fenced_handover_replays_and_evicts() {
        let hub = EventHub::new();
        let metrics = Metrics::new();
        let disconnected = AtomicBool::new(false);

        let claim1 = hub.claim_controller(None, None).unwrap();
        let s1 = hub.push("discord.message", Priority::Event, json!({"n": 1}), None, &metrics);
        let ticket = hub.prepare_handover();
        let s2 = hub.push("discord.message", Priority::Event, json!({"n": 2}), None, &metrics);
        let s3 = hub.push("worker.exit", Priority::Control, json!({"n": 3}), None, &metrics);

        assert!(hub.claim_controller(Some("wrong"), Some(s1)).is_err());

        let claim2 = hub
            .claim_controller(Some(&ticket.handover_id), Some(s1))
            .unwrap();
        assert!(claim2.controller_gen > claim1.controller_gen);
        let replay_seqs: Vec<u64> = claim2.replay.iter().map(|e| e.seq).collect();
        assert_eq!(replay_seqs, vec![s2, s3]);

        let (still_active, _) =
            hub.pop_for_controller(claim1.controller_gen, &disconnected, Duration::from_millis(5));
        assert!(!still_active);
    }

    #[test]
    fn bounded_queues_and_handover_ttl_and_fresh_attach() {
        let hub = EventHub::new();
        let metrics = Metrics::new();
        let disconnected = AtomicBool::new(false);

        // Health slot coalesces to 1.
        hub.push("health.canary", Priority::Health, json!({"n": 1}), None, &metrics);
        hub.push("health.canary", Priority::Health, json!({"n": 2}), None, &metrics);
        // Control caps at 256, keeping critical worker.exit when non-critical items exist.
        hub.push("worker.exit", Priority::Control, json!({"id": "w1"}), None, &metrics);
        for i in 0..300 {
            hub.push("other.ctl", Priority::Control, json!({"i": i}), None, &metrics);
        }
        // Overflow caps at 32.
        for i in 0..40 {
            hub.push("queue.overflow", Priority::Overflow, json!({"i": i}), None, &metrics);
        }
        // Progress map caps at 256.
        for i in 0..270 {
            hub.push("p", Priority::Progress, json!({"i": i}), Some(format!("k-{i}")), &metrics);
        }

        {
            let inner = hub.inner.lock().unwrap();
            assert_eq!(inner.health.len(), 1);
            assert_eq!(inner.health[0].0.data["n"], 2);
            assert_eq!(inner.control.len(), CONTROL_QUEUE_MAX_ITEMS);
            assert!(inner.control.iter().any(|(e, _)| e.event == "worker.exit"));
            assert_eq!(inner.overflow.len(), OVERFLOW_QUEUE_MAX_ITEMS);
            assert_eq!(inner.progress.len(), PROGRESS_QUEUE_MAX_ITEMS);
        }

        // Expired fenced handover auto-reverts to open.
        let ticket = hub.prepare_handover();
        assert_eq!(hub.handover_state_label(), "fenced");
        {
            let mut inner = hub.inner.lock().unwrap();
            inner.handover = HandoverWindow::Fenced {
                id: ticket.handover_id.clone(),
                expires_at: Instant::now() - Duration::from_secs(1),
            };
        }
        assert_eq!(hub.handover_state_label(), "open");
        assert!(hub.claim_controller(Some(&ticket.handover_id), None).is_err());

        // Fresh attach drops stale queued events & progress older than 5s.
        let stale_ts = now_ms().saturating_sub(6_000);
        hub.push("stale.ev", Priority::Event, json!({}), None, &metrics);
        hub.push("fresh.ev", Priority::Event, json!({}), None, &metrics);
        hub.push("stale.prog", Priority::Progress, json!({}), Some("old".into()), &metrics);
        hub.push("fresh.prog", Priority::Progress, json!({}), Some("new".into()), &metrics);
        {
            let mut inner = hub.inner.lock().unwrap();
            for (env, _) in inner.events.iter_mut() {
                if env.event == "stale.ev" {
                    env.ts_ms = stale_ts;
                }
            }
            if let Some((env, _)) = inner.progress.get_mut("old") {
                env.ts_ms = stale_ts;
            }
        }
        let claim = hub.claim_controller(None, None).unwrap();
        {
            let inner = hub.inner.lock().unwrap();
            assert!(inner.events.iter().all(|(e, _)| e.event != "stale.ev"));
            assert!(inner.events.iter().any(|(e, _)| e.event == "fresh.ev"));
            assert!(!inner.progress.contains_key("old"));
            assert!(inner.progress.contains_key("new"));
        }

        // Disconnected flag returns (false, None) without popping queued events.
        disconnected.store(true, Ordering::Release);
        let (active, ev) =
            hub.pop_for_controller(claim.controller_gen, &disconnected, Duration::from_millis(5));
        assert!(!active);
        assert!(ev.is_none());
        let inner = hub.inner.lock().unwrap();
        assert_eq!(inner.health.len(), 1);
    }
}
