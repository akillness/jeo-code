use std::collections::{HashMap, HashSet, VecDeque};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::auth::{now_ms, relieve_memory_pressure};
use crate::metrics::Metrics;
use crate::process::{process_start_identity, signal_process_group};
use crate::queue::{EventHub, Priority};

pub const MAX_CONCURRENT_SPAWNS: usize = 8;
pub const MAX_QUEUED_SPAWNS: usize = 64;
pub const CRASH_LOOP_WINDOW: Duration = Duration::from_secs(30);
pub const CRASH_LOOP_THRESHOLD: usize = 5;
pub const DEFAULT_STOP_GRACE_MS: u64 = 300;
pub const MAX_STOP_GRACE_MS: u64 = 30_000;
pub const MAX_EXITED_WORKERS: usize = 256;

static WORKER_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerSpec {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub bot_id: Option<String>,
    #[serde(default)]
    pub conversation_key: Option<String>,
    pub command: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerInfo {
    pub id: String,
    pub bot_id: Option<String>,
    pub conversation_key: Option<String>,
    pub pid: u32,
    pub pgid: u32,
    pub start_identity: Option<String>,
    pub command: Vec<String>,
    pub started_at_ms: u64,
    pub state: String,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub crash_loop: bool,
    pub restart_count: u64,
}

struct SpawnGateState {
    active: usize,
    queued: usize,
}

struct SpawnGate {
    state: Mutex<SpawnGateState>,
    cv: Condvar,
}

impl SpawnGate {
    fn new() -> Self {
        Self {
            state: Mutex::new(SpawnGateState {
                active: 0,
                queued: 0,
            }),
            cv: Condvar::new(),
        }
    }

    fn acquire(&self) -> Result<SpawnPermit<'_>, String> {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.queued >= MAX_QUEUED_SPAWNS {
            return Err(format!(
                "spawn queue limit ({MAX_QUEUED_SPAWNS}) exceeded"
            ));
        }
        st.queued += 1;
        while st.active >= MAX_CONCURRENT_SPAWNS {
            st = self.cv.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        st.queued -= 1;
        st.active += 1;
        Ok(SpawnPermit { gate: self })
    }
}

struct SpawnPermit<'a> {
    gate: &'a SpawnGate,
}

impl Drop for SpawnPermit<'_> {
    fn drop(&mut self) {
        let mut st = self.gate.state.lock().unwrap_or_else(|e| e.into_inner());
        st.active = st.active.saturating_sub(1);
        self.gate.cv.notify_one();
    }
}

struct SupervisorInner {
    workers: HashMap<String, WorkerInfo>,
    spawning: HashSet<String>,
    exited_order: VecDeque<String>,
    exit_history: HashMap<String, VecDeque<Instant>>,
    restart_counts: HashMap<String, u64>,
    redacted_env_names: HashSet<String>,
}

struct SpawnReservation<'a> {
    supervisor: &'a Supervisor,
    worker_id: String,
    active: bool,
}

impl Drop for SpawnReservation<'_> {
    fn drop(&mut self) {
        if self.active {
            let mut inner = self.supervisor.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.spawning.remove(&self.worker_id);
        }
    }
}

pub struct Supervisor {
    inner: Mutex<SupervisorInner>,
    exit_cv: Condvar,
    gate: SpawnGate,
    hub: Arc<EventHub>,
    metrics: Arc<Metrics>,
}

impl Supervisor {
    pub fn new(hub: Arc<EventHub>, metrics: Arc<Metrics>) -> Self {
        Self {
            inner: Mutex::new(SupervisorInner {
                workers: HashMap::new(),
                spawning: HashSet::new(),
                exited_order: VecDeque::new(),
                exit_history: HashMap::new(),
                restart_counts: HashMap::new(),
                redacted_env_names: HashSet::new(),
            }),
            exit_cv: Condvar::new(),
            gate: SpawnGate::new(),
            hub,
            metrics,
        }
    }

    pub fn set_redacted_env_names<I, S>(&self, names: I)
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.redacted_env_names = names
            .into_iter()
            .map(Into::into)
            .filter(|s| !s.trim().is_empty())
            .collect();
    }

    pub fn list(&self) -> Vec<WorkerInfo> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<WorkerInfo> = inner.workers.values().cloned().collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    pub fn active_count(&self) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .workers
            .values()
            .filter(|w| w.state == "running")
            .count()
    }

    pub fn spawn(self: &Arc<Self>, spec: WorkerSpec) -> Result<WorkerInfo, String> {
        if spec.command.is_empty() || spec.command[0].trim().is_empty() {
            return Err("worker command must be non-empty".to_string());
        }

        let worker_id = spec
            .id
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("w-{}", WORKER_COUNTER.fetch_add(1, Ordering::Relaxed)));

        let configured_redacted = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.spawning.contains(&worker_id)
                || inner
                    .workers
                    .get(&worker_id)
                    .is_some_and(|w| w.state == "running")
            {
                return Err(format!("worker '{worker_id}' is already running"));
            }
            inner.spawning.insert(worker_id.clone());
            inner.redacted_env_names.clone()
        };
        let mut reservation = SpawnReservation {
            supervisor: self,
            worker_id: worker_id.clone(),
            active: true,
        };

        let _permit = self.gate.acquire()?;

        let spawn_result = catch_unwind(AssertUnwindSafe(|| {
            let mut cmd = Command::new(&spec.command[0]);
            if spec.command.len() > 1 {
                cmd.args(&spec.command[1..]);
            }
            if let Some(cwd) = spec.cwd.as_deref().filter(|s| !s.is_empty()) {
                cmd.current_dir(cwd);
            }
            if !spec.env.is_empty() {
                cmd.envs(&spec.env);
            }
            strip_secret_env(&mut cmd, &configured_redacted, &spec.env);
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());

            // SAFETY: `libc::setpgid(0, 0)` is async-signal-safe and puts the
            // spawned worker into its own process group so group signals cannot
            // hit the daemon.
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setpgid(0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            cmd.spawn()
        }));

        let child = match spawn_result {
            Ok(Ok(c)) => c,
            Ok(Err(e)) => return Err(format!("failed to spawn worker '{worker_id}': {e}")),
            Err(_) => return Err(format!("panic while spawning worker '{worker_id}'")),
        };

        let pid = child.id();
        let start_identity = process_start_identity(pid);

        let (info, restart_count) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let prev_restarts = inner.restart_counts.get(&worker_id).copied().unwrap_or(0);
            let is_restart = inner.workers.contains_key(&worker_id);
            let restart_count = if is_restart {
                let next = prev_restarts + 1;
                inner.restart_counts.insert(worker_id.clone(), next);
                self.metrics.worker_restarts.fetch_add(1, Ordering::Relaxed);
                next
            } else {
                prev_restarts
            };

            let info = WorkerInfo {
                id: worker_id.clone(),
                bot_id: spec.bot_id.clone(),
                conversation_key: spec.conversation_key.clone(),
                pid,
                pgid: pid,
                start_identity: start_identity.clone(),
                command: spec.command.clone(),
                started_at_ms: now_ms(),
                state: "running".to_string(),
                exit_code: None,
                signal: None,
                crash_loop: false,
                restart_count,
            };
            inner.spawning.remove(&worker_id);
            reservation.active = false;
            inner.workers.insert(worker_id.clone(), info.clone());
            (info, restart_count)
        };

        self.metrics.worker_starts.fetch_add(1, Ordering::Relaxed);
        self.metrics.active_workers.fetch_add(1, Ordering::Relaxed);

        let sup = Arc::clone(self);
        let reaper_id = worker_id.clone();
        let crash_key = spec.bot_id.clone().unwrap_or_else(|| worker_id.clone());
        let conv_key = spec.conversation_key.clone();
        let child_slot = Arc::new(Mutex::new(Some(child)));
        let reaper_child_slot = Arc::clone(&child_slot);

        let spawn_reaper = thread::Builder::new()
            .name(format!("worker-reap-{worker_id}"))
            .spawn(move || {
                let wait_res = reaper_child_slot
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .map(|mut c| c.wait());
                let (exit_code, signal) = match wait_res {
                    Some(Ok(status)) => (status.code(), status.signal()),
                    _ => (None, None),
                };

                let (updated_info, crash_loop) = {
                    let mut inner = sup.inner.lock().unwrap_or_else(|e| e.into_inner());
                    let now = Instant::now();
                    let hist = inner.exit_history.entry(crash_key).or_default();
                    hist.push_back(now);
                    while hist
                        .front()
                        .is_some_and(|t| now.duration_since(*t) > CRASH_LOOP_WINDOW)
                    {
                        hist.pop_front();
                    }
                    let is_crash_loop = hist.len() > CRASH_LOOP_THRESHOLD;
                    if is_crash_loop {
                        sup.metrics
                            .worker_crash_loops
                            .fetch_add(1, Ordering::Relaxed);
                    }

                    let info = if let Some(entry) = inner.workers.get_mut(&reaper_id) {
                        entry.state = "exited".to_string();
                        entry.exit_code = exit_code;
                        entry.signal = signal;
                        entry.crash_loop = is_crash_loop;
                        entry.restart_count = restart_count;
                        entry.clone()
                    } else {
                        WorkerInfo {
                            id: reaper_id.clone(),
                            bot_id: None,
                            conversation_key: conv_key.clone(),
                            pid,
                            pgid: pid,
                            start_identity,
                            command: Vec::new(),
                            started_at_ms: 0,
                            state: "exited".to_string(),
                            exit_code,
                            signal,
                            crash_loop: is_crash_loop,
                            restart_count,
                        }
                    };
                    record_and_evict_exited(&mut inner, &reaper_id);
                    (info, is_crash_loop)
                };

                sup.metrics
                    .active_workers
                    .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
                        Some(v.saturating_sub(1))
                    })
                    .ok();
                sup.exit_cv.notify_all();
                relieve_memory_pressure();

                // Control priority: worker.exit must never be dropped.
                sup.hub.push(
                    "worker.exit",
                    Priority::Control,
                    json!({
                        "id": updated_info.id,
                        "botId": updated_info.bot_id,
                        "conversationKey": updated_info.conversation_key,
                        "pid": updated_info.pid,
                        "exitCode": updated_info.exit_code,
                        "signal": updated_info.signal,
                        "crashLoop": crash_loop,
                        "restartCount": updated_info.restart_count,
                    }),
                    conv_key,
                    &sup.metrics,
                );
            });

        if let Err(err) = spawn_reaper {
            let status = child_slot
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
                .and_then(|mut c| {
                    let _ = c.kill();
                    c.wait().ok()
                });
            let (exit_code, signal) = match status {
                Some(st) => (st.code(), st.signal()),
                None => (None, None),
            };
            {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(entry) = inner.workers.get_mut(&worker_id) {
                    entry.state = "exited".to_string();
                    entry.exit_code = exit_code;
                    entry.signal = signal;
                }
                record_and_evict_exited(&mut inner, &worker_id);
            }
            self.metrics
                .active_workers
                .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |v| {
                    Some(v.saturating_sub(1))
                })
                .ok();
            self.exit_cv.notify_all();
            return Err(format!(
                "failed to spawn reaper thread for worker '{worker_id}': {err}"
            ));
        }

        Ok(info)
    }

    pub fn stop(&self, id: &str, grace_ms: Option<u64>) -> Result<WorkerInfo, String> {
        let info = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner
                .workers
                .get(id)
                .cloned()
                .ok_or_else(|| format!("worker '{id}' not found"))?
        };

        if info.state != "running" {
            return Ok(info);
        }

        // Verify start identity before signaling to avoid killing a recycled PID.
        if identity_matches(info.pid, info.start_identity.as_deref()) {
            let _ = signal_process_group(info.pgid, libc::SIGTERM);
        }

        let grace = Duration::from_millis(
            grace_ms
                .unwrap_or(DEFAULT_STOP_GRACE_MS)
                .min(MAX_STOP_GRACE_MS),
        );
        let exited = self.wait_for_exit(id, grace);

        if !exited && identity_matches(info.pid, info.start_identity.as_deref()) {
            let _ = signal_process_group(info.pgid, libc::SIGKILL);
            let _ = self.wait_for_exit(id, Duration::from_secs(2));
        }

        self.metrics.worker_stops.fetch_add(1, Ordering::Relaxed);

        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .workers
            .get(id)
            .cloned()
            .ok_or_else(|| format!("worker '{id}' disappeared"))
    }

    pub fn stop_all(&self, grace_ms: u64) {
        let ids: Vec<String> = {
            let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner
                .workers
                .values()
                .filter(|w| w.state == "running")
                .map(|w| w.id.clone())
                .collect()
        };
        for id in ids {
            let _ = self.stop(&id, Some(grace_ms));
        }
    }

    fn wait_for_exit(&self, id: &str, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            match inner.workers.get(id) {
                Some(w) if w.state != "running" => return true,
                None => return true,
                Some(_) => {}
            }
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (guard, _) = self
                .exit_cv
                .wait_timeout(inner, deadline - now)
                .unwrap_or_else(|e| e.into_inner());
            inner = guard;
        }
    }
}

fn identity_matches(pid: u32, expected: Option<&str>) -> bool {
    match expected {
        None => true,
        Some(exp) => process_start_identity(pid).as_deref() == Some(exp),
    }
}

fn should_strip_env_key(key: &str, configured: &HashSet<String>) -> bool {
    if configured.contains(key) {
        return true;
    }
    if key == "JEO_DISCORD_BOT_TOKEN" || key == "JEOPI_DISCORD_BOT_TOKEN" {
        return true;
    }
    let upper = key.to_ascii_uppercase();
    (upper.contains("DISCORD") || upper.contains("TELEGRAM") || upper.contains("SLACK"))
        && upper.contains("TOKEN")
}

fn strip_secret_env(
    cmd: &mut Command,
    configured: &HashSet<String>,
    extra_env: &HashMap<String, String>,
) {
    for name in configured {
        cmd.env_remove(name);
    }
    for (key, _) in std::env::vars_os() {
        if let Some(k) = key.to_str() {
            if should_strip_env_key(k, configured) {
                cmd.env_remove(k);
            }
        }
    }
    for key in extra_env.keys() {
        if should_strip_env_key(key, configured) {
            cmd.env_remove(key);
        }
    }
}

fn record_and_evict_exited(inner: &mut SupervisorInner, worker_id: &str) {
    inner.exited_order.retain(|id| id != worker_id);
    inner.exited_order.push_back(worker_id.to_string());
    let mut exited_count = inner
        .workers
        .values()
        .filter(|w| w.state == "exited")
        .count();
    while exited_count > MAX_EXITED_WORKERS {
        let Some(old_id) = inner.exited_order.pop_front() else {
            break;
        };
        if inner
            .workers
            .get(&old_id)
            .is_some_and(|w| w.state == "exited")
        {
            inner.workers.remove(&old_id);
            inner.restart_counts.remove(&old_id);
            exited_count = exited_count.saturating_sub(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_env_filter_matches_expected_keys() {
        let mut cfg = HashSet::new();
        cfg.insert("MY_CUSTOM_BOT_SECRET".to_string());
        assert!(should_strip_env_key("MY_CUSTOM_BOT_SECRET", &cfg));
        assert!(should_strip_env_key("JEO_DISCORD_BOT_TOKEN", &cfg));
        assert!(should_strip_env_key("JEOPI_DISCORD_BOT_TOKEN", &cfg));
        assert!(should_strip_env_key("DISCORD_BOT_TOKEN", &cfg));
        assert!(should_strip_env_key("telegram_api_token", &cfg));
        assert!(should_strip_env_key("SLACK_BOT_TOKEN", &cfg));
        assert!(!should_strip_env_key("PATH", &cfg));
        assert!(!should_strip_env_key("HOME", &cfg));
    }
}
