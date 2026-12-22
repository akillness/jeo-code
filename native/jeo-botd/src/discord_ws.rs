use std::collections::{HashMap, VecDeque};
use std::io::ErrorKind;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tungstenite::protocol::frame::coding::CloseCode;
use tungstenite::protocol::CloseFrame;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{client_tls_with_config, Connector, Error as WsError, Message, WebSocket};

use crate::auth::{generate_random_bytes, now_ms};
use crate::config::{AllowDecision, Allowlist, BotConfig};
use crate::discord_rest::{redact_secret, DiscordRestClient};
use crate::metrics::Metrics;
use crate::queue::{EventHub, Priority};
use crate::ratelimit::sleep_interruptible;

const DISCORD_INTENTS: u64 = 1 | 512 | 4096 | 32768; // GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
const WS_READ_TIMEOUT: Duration = Duration::from_millis(250);
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const WS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(35);
const STABLE_SESSION_THRESHOLD: Duration = Duration::from_secs(10);
const DROPPED_FLUSH_INTERVAL: Duration = Duration::from_secs(2);
const DROPPED_FLUSH_BATCH: u64 = 10;
const THREAD_PARENT_CACHE_CAP: usize = 2048;

struct ThreadParentCache {
    map: HashMap<String, Option<String>>,
    order: VecDeque<String>,
    cap: usize,
}

impl ThreadParentCache {
    fn new(cap: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            cap: cap.max(1),
        }
    }

    fn get(&mut self, channel_id: &str) -> Option<Option<&str>> {
        if !self.map.contains_key(channel_id) {
            return None;
        }
        if let Some(pos) = self.order.iter().position(|k| k == channel_id) {
            self.order.remove(pos);
            self.order.push_back(channel_id.to_string());
        }
        self.map.get(channel_id).map(|opt| opt.as_deref())
    }

    fn insert(&mut self, channel_id: String, parent_id: Option<String>) {
        if self.map.contains_key(&channel_id) {
            if let Some(pos) = self.order.iter().position(|k| k == &channel_id) {
                self.order.remove(pos);
            }
        } else {
            while self.map.len() >= self.cap {
                let Some(evict) = self.order.pop_front() else {
                    break;
                };
                self.map.remove(&evict);
            }
        }
        self.order.push_back(channel_id.clone());
        self.map.insert(channel_id, parent_id);
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.map.len()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotRuntimeStatus {
    pub state: String,
    pub account_id: Option<String>,
    pub username: Option<String>,
    pub last_error: Option<String>,
    pub started_at_ms: Option<u64>,
}

impl Default for BotRuntimeStatus {
    fn default() -> Self {
        Self {
            state: "stopped".to_string(),
            account_id: None,
            username: None,
            last_error: None,
            started_at_ms: None,
        }
    }
}

pub struct BotHandle {
    pub config: BotConfig,
    pub rest: Arc<DiscordRestClient>,
    pub status: Arc<Mutex<BotRuntimeStatus>>,
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl BotHandle {
    pub fn start(
        config: BotConfig,
        rest: Arc<DiscordRestClient>,
        hub: Arc<EventHub>,
        metrics: Arc<Metrics>,
        token_secret: String,
    ) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let status = Arc::new(Mutex::new(BotRuntimeStatus {
            state: "starting".to_string(),
            account_id: None,
            username: None,
            last_error: None,
            started_at_ms: Some(now_ms()),
        }));
        let allowlist = Allowlist::compile(&config);

        let runner_cfg = config.clone();
        let runner_rest = Arc::clone(&rest);
        let runner_hub = Arc::clone(&hub);
        let runner_metrics = Arc::clone(&metrics);
        let runner_stop = Arc::clone(&stop);
        let runner_status = Arc::clone(&status);

        let join = thread::Builder::new()
            .name(format!("bot-ws-{}", config.id))
            .spawn(move || {
                run_discord_bot(
                    runner_cfg,
                    allowlist,
                    runner_rest,
                    runner_hub,
                    runner_metrics,
                    runner_stop,
                    runner_status,
                    token_secret,
                );
            })
            .ok();

        Self {
            config,
            rest,
            status,
            stop,
            join,
        }
    }

    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
    }

    pub fn status_snapshot(&self) -> BotRuntimeStatus {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

impl Drop for BotHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

struct DroppedTracker {
    counts: HashMap<&'static str, u64>,
    total_since_flush: u64,
    last_flush: Instant,
}

impl DroppedTracker {
    fn new() -> Self {
        Self {
            counts: HashMap::new(),
            total_since_flush: 0,
            last_flush: Instant::now(),
        }
    }

    fn record(&mut self, reason: &'static str, bot_id: &str, hub: &EventHub, metrics: &Metrics) {
        *self.counts.entry(reason).or_insert(0) += 1;
        self.total_since_flush += 1;
        if self.total_since_flush >= DROPPED_FLUSH_BATCH
            || self.last_flush.elapsed() >= DROPPED_FLUSH_INTERVAL
        {
            self.flush(bot_id, hub, metrics);
        }
    }

    fn flush_if_due(&mut self, bot_id: &str, hub: &EventHub, metrics: &Metrics) {
        if self.total_since_flush > 0 && self.last_flush.elapsed() >= DROPPED_FLUSH_INTERVAL {
            self.flush(bot_id, hub, metrics);
        }
    }

    fn flush(&mut self, bot_id: &str, hub: &EventHub, metrics: &Metrics) {
        if self.total_since_flush == 0 {
            return;
        }
        let total = self.total_since_flush;
        let reasons: serde_json::Map<String, Value> = self
            .counts
            .drain()
            .map(|(k, v)| (k.to_string(), json!(v)))
            .collect();
        self.total_since_flush = 0;
        self.last_flush = Instant::now();
        hub.push(
            "discord.dropped",
            Priority::Event,
            json!({
                "botId": bot_id,
                "count": total,
                "reasons": reasons,
            }),
            None,
            metrics,
        );
    }
}

fn set_bot_state(
    bot_id: &str,
    status: &Mutex<BotRuntimeStatus>,
    hub: &EventHub,
    metrics: &Metrics,
    state: &str,
    last_error: Option<String>,
) {
    let (account_id, username) = {
        let mut st = status.lock().unwrap_or_else(|e| e.into_inner());
        st.state = state.to_string();
        if last_error.is_some() || state == "connected" || state == "stopped" {
            st.last_error = last_error.clone();
        }
        (st.account_id.clone(), st.username.clone())
    };
    let mut data = json!({
        "botId": bot_id,
        "state": state,
        "accountId": account_id,
        "username": username,
    });
    if let Some(err) = last_error {
        data["error"] = json!(err);
    }
    hub.push("bot.state", Priority::Event, data, None, metrics);
}

#[allow(clippy::too_many_arguments)]
fn retry_startup_rest<T, F>(
    bot_id: &str,
    status: &Mutex<BotRuntimeStatus>,
    hub: &EventHub,
    metrics: &Metrics,
    stop: &AtomicBool,
    token: &str,
    mut op: F,
) -> Option<T>
where
    F: FnMut() -> Result<T, crate::discord_rest::RestError>,
{
    let mut backoff_ms: u64 = 1000;
    loop {
        if stop.load(Ordering::Acquire) {
            set_bot_state(bot_id, status, hub, metrics, "stopped", None);
            return None;
        }
        match op() {
            Ok(val) => return Some(val),
            Err(err) => {
                if stop.load(Ordering::Acquire) {
                    set_bot_state(bot_id, status, hub, metrics, "stopped", None);
                    return None;
                }
                let msg = redact_secret(&err.to_string(), token);
                if matches!(err.status, Some(401 | 403)) {
                    set_bot_state(bot_id, status, hub, metrics, "error", Some(msg));
                    return None;
                }
                set_bot_state(bot_id, status, hub, metrics, "reconnecting", Some(msg));
                let sleep_dur = jittered_backoff(backoff_ms);
                backoff_ms = (backoff_ms * 2).min(30_000);
                if sleep_interruptible(sleep_dur, Some(stop)).is_err() {
                    set_bot_state(bot_id, status, hub, metrics, "stopped", None);
                    return None;
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_discord_bot(
    cfg: BotConfig,
    allowlist: Allowlist,
    rest: Arc<DiscordRestClient>,
    hub: Arc<EventHub>,
    metrics: Arc<Metrics>,
    stop: Arc<AtomicBool>,
    status: Arc<Mutex<BotRuntimeStatus>>,
    token: String,
) {
    let mut dropped = DroppedTracker::new();
    let mut thread_parents = ThreadParentCache::new(THREAD_PARENT_CACHE_CAP);
    set_bot_state(&cfg.id, &status, &hub, &metrics, "starting", None);

    // 1. Validate bot identity via GET /users/@me (retrying transient errors).
    let Some(user) = retry_startup_rest(&cfg.id, &status, &hub, &metrics, &stop, &token, || {
        rest.get_current_user(Some(&stop))
    }) else {
        return;
    };

    if !user.bot {
        set_bot_state(
            &cfg.id,
            &status,
            &hub,
            &metrics,
            "error",
            Some("configured token does not belong to a bot account".to_string()),
        );
        return;
    }

    let mut account_id = user.id.clone();
    {
        let mut st = status.lock().unwrap_or_else(|e| e.into_inner());
        st.account_id = Some(user.id);
        st.username = Some(user.username);
    }

    // 2. Discover gateway URL unless overridden (retrying transient errors).
    let base_gateway_url = if let Some(explicit) = cfg
        .gateway_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        explicit.to_string()
    } else {
        let Some(info) = retry_startup_rest(&cfg.id, &status, &hub, &metrics, &stop, &token, || {
            rest.get_gateway_bot(Some(&stop))
        }) else {
            return;
        };
        if let Some(limit) = info.session_start_limit {
            if limit.remaining == 0 && limit.reset_after > 0 {
                let wait = Duration::from_millis(limit.reset_after).min(Duration::from_secs(60));
                if sleep_interruptible(wait, Some(&stop)).is_err() {
                    set_bot_state(&cfg.id, &status, &hub, &metrics, "stopped", None);
                    return;
                }
            }
        }
        info.url
    };

    let mut session_id: Option<String> = None;
    let mut resume_gateway_url: Option<String> = None;
    let mut seq: Option<u64> = None;
    let mut backoff_ms: u64 = 1000;
    let mut has_connected_once = false;

    while !stop.load(Ordering::Acquire) {
        let target_base = resume_gateway_url.as_deref().unwrap_or(&base_gateway_url);
        let ws_url = normalize_gateway_url(target_base);

        if has_connected_once {
            set_bot_state(&cfg.id, &status, &hub, &metrics, "reconnecting", None);
        } else {
            set_bot_state(&cfg.id, &status, &hub, &metrics, "connecting", None);
        }

        let mut ws = match connect_ws(&ws_url) {
            Ok(socket) => socket,
            Err(err) => {
                // Fall back to base gateway URL after a failed connect attempt.
                resume_gateway_url = None;
                let msg = redact_secret(&err, &token);
                set_bot_state(&cfg.id, &status, &hub, &metrics, "reconnecting", Some(msg));
                metrics.ws_reconnects.fetch_add(1, Ordering::Relaxed);
                let sleep_dur = jittered_backoff(backoff_ms);
                backoff_ms = (backoff_ms * 2).min(30_000);
                if sleep_interruptible(sleep_dur, Some(&stop)).is_err() {
                    break;
                }
                continue;
            }
        };

        has_connected_once = true;
        let connected_at = Instant::now();
        let mut heartbeat_interval: Option<Duration> = None;
        let mut next_heartbeat_at: Option<Instant> = None;
        let mut last_heartbeat_sent_at: Option<Instant> = None;
        let mut awaiting_ack = false;
        let mut established_at: Option<Instant> = None;
        let mut fatal_error: Option<String> = None;
        let mut sent_resume_or_identify = false;

        loop {
            dropped.flush_if_due(&cfg.id, &hub, &metrics);

            if stop.load(Ordering::Acquire) {
                let _ = ws.close(None);
                let _ = ws.flush();
                break;
            }

            if established_at.is_none() && connected_at.elapsed() >= WS_HANDSHAKE_TIMEOUT {
                resume_gateway_url = None;
                close_resumable(&mut ws);
                break;
            }

            // Heartbeat timer check.
            if let (Some(interval), Some(due)) = (heartbeat_interval, next_heartbeat_at) {
                if Instant::now() >= due {
                    if awaiting_ack {
                        // Zombie socket detected: close with code 4000 to preserve session.
                        close_resumable(&mut ws);
                        break;
                    }
                    let hb = json!({ "op": 1, "d": seq });
                    if send_json(&mut ws, &hb).is_err() {
                        break;
                    }
                    metrics.ws_heartbeats_sent.fetch_add(1, Ordering::Relaxed);
                    awaiting_ack = true;
                    last_heartbeat_sent_at = Some(Instant::now());
                    next_heartbeat_at = Some(Instant::now() + interval);
                }
            }

            let msg = match ws.read() {
                Ok(m) => m,
                Err(WsError::Io(e))
                    if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                {
                    continue;
                }
                Err(WsError::AlreadyClosed) | Err(WsError::ConnectionClosed) => break,
                Err(err) => {
                    let _ = redact_secret(&err.to_string(), &token);
                    break;
                }
            };

            match msg {
                Message::Text(text) => {
                    let Ok(payload) = serde_json::from_str::<Value>(text.as_str()) else {
                        continue;
                    };
                    if let Some(s) = payload.get("s").and_then(Value::as_u64) {
                        seq = Some(s);
                    }
                    let op = payload.get("op").and_then(Value::as_u64).unwrap_or(99);
                    match op {
                        // HELLO
                        10 => {
                            let ms = payload
                                .pointer("/d/heartbeat_interval")
                                .and_then(Value::as_u64)
                                .unwrap_or(41_250)
                                .max(50);
                            let interval = Duration::from_millis(ms);
                            heartbeat_interval = Some(interval);
                            let jitter = random_fraction_in(0.1, 0.5);
                            next_heartbeat_at =
                                Some(Instant::now() + Duration::from_secs_f64(interval.as_secs_f64() * jitter));
                            awaiting_ack = false;

                            if !sent_resume_or_identify {
                                sent_resume_or_identify = true;
                                let frame = if let (Some(sid), Some(last_seq)) =
                                    (session_id.as_deref(), seq)
                                {
                                    json!({
                                        "op": 6,
                                        "d": {
                                            "token": token,
                                            "session_id": sid,
                                            "seq": last_seq,
                                        }
                                    })
                                } else {
                                    json!({
                                        "op": 2,
                                        "d": {
                                            "token": token,
                                            "intents": DISCORD_INTENTS,
                                            "properties": {
                                                "os": std::env::consts::OS,
                                                "browser": "jeo-botd",
                                                "device": "jeo-botd",
                                            }
                                        }
                                    })
                                };
                                if send_json(&mut ws, &frame).is_err() {
                                    break;
                                }
                            }
                        }
                        // HEARTBEAT_ACK
                        11 => {
                            awaiting_ack = false;
                            metrics.ws_heartbeat_acks.fetch_add(1, Ordering::Relaxed);
                            if let Some(sent) = last_heartbeat_sent_at.take() {
                                metrics
                                    .last_ping_ms
                                    .store(sent.elapsed().as_millis() as u64, Ordering::Relaxed);
                            }
                        }
                        // Unsolicited server HEARTBEAT request: reply immediately without
                        // arming `awaiting_ack` against the existing timer.
                        1 => {
                            let hb = json!({ "op": 1, "d": seq });
                            if send_json(&mut ws, &hb).is_err() {
                                break;
                            }
                            metrics.ws_heartbeats_sent.fetch_add(1, Ordering::Relaxed);
                        }
                        // RECONNECT
                        7 => {
                            close_resumable(&mut ws);
                            break;
                        }
                        // INVALID_SESSION
                        9 => {
                            let resumable = payload.get("d").and_then(Value::as_bool).unwrap_or(false);
                            if resumable {
                                close_resumable(&mut ws);
                            } else {
                                session_id = None;
                                resume_gateway_url = None;
                                seq = None;
                                let _ = ws.close(None);
                                let _ = ws.flush();
                            }
                            let _ = sleep_interruptible(
                                Duration::from_millis((1000.0 * random_fraction_in(1.0, 2.5)) as u64),
                                Some(&stop),
                            );
                            break;
                        }
                        // DISPATCH
                        0 => {
                            let event_name = payload.get("t").and_then(Value::as_str).unwrap_or("");
                            let d = payload.get("d").unwrap_or(&Value::Null);
                            match event_name {
                                "READY" => {
                                    session_id = d
                                        .get("session_id")
                                        .and_then(Value::as_str)
                                        .map(str::to_string);
                                    resume_gateway_url = d
                                        .get("resume_gateway_url")
                                        .and_then(Value::as_str)
                                        .map(str::to_string);
                                    if let Some(uid) = d.pointer("/user/id").and_then(Value::as_str)
                                    {
                                        account_id = uid.to_string();
                                        let mut st = status.lock().unwrap_or_else(|e| e.into_inner());
                                        st.account_id = Some(uid.to_string());
                                        if let Some(uname) =
                                            d.pointer("/user/username").and_then(Value::as_str)
                                        {
                                            st.username = Some(uname.to_string());
                                        }
                                    }
                                    established_at = Some(Instant::now());
                                    set_bot_state(
                                        &cfg.id,
                                        &status,
                                        &hub,
                                        &metrics,
                                        "connected",
                                        None,
                                    );
                                }
                                "RESUMED" => {
                                    established_at = Some(Instant::now());
                                    set_bot_state(
                                        &cfg.id,
                                        &status,
                                        &hub,
                                        &metrics,
                                        "connected",
                                        None,
                                    );
                                }
                                "GUILD_CREATE" => {
                                    if let Some(threads) = d.get("threads").and_then(Value::as_array) {
                                        for thread in threads {
                                            if let (Some(tid), Some(pid)) = (
                                                thread.get("id").and_then(Value::as_str),
                                                thread.get("parent_id").and_then(Value::as_str),
                                            ) {
                                                thread_parents.insert(
                                                    tid.to_string(),
                                                    Some(pid.to_string()),
                                                );
                                            }
                                        }
                                    }
                                }
                                "THREAD_CREATE" => {
                                    if let (Some(tid), Some(pid)) = (
                                        d.get("id").and_then(Value::as_str),
                                        d.get("parent_id").and_then(Value::as_str),
                                    ) {
                                        thread_parents
                                            .insert(tid.to_string(), Some(pid.to_string()));
                                    }
                                }
                                "MESSAGE_CREATE" => {
                                    handle_message_create(
                                        &cfg.id,
                                        &account_id,
                                        &allowlist,
                                        &rest,
                                        &mut thread_parents,
                                        d,
                                        &hub,
                                        &metrics,
                                        &mut dropped,
                                        &stop,
                                    );
                                }
                                "INTERACTION_CREATE" => {
                                    handle_interaction_create(
                                        &cfg.id,
                                        &account_id,
                                        &allowlist,
                                        &rest,
                                        &mut thread_parents,
                                        d,
                                        &hub,
                                        &metrics,
                                        &mut dropped,
                                        &stop,
                                    );
                                }
                                _ => {}
                            }
                        }
                        _ => {}
                    }
                }
                Message::Ping(data) => {
                    let _ = ws.send(Message::Pong(data));
                }
                Message::Close(frame) => {
                    if let Some(cf) = frame {
                        let code: u16 = cf.code.into();
                        if is_fatal_close_code(code) {
                            let reason = redact_secret(cf.reason.as_str(), &token);
                            fatal_error = Some(format!(
                                "fatal discord gateway close code {code}: {reason}"
                            ));
                        } else if matches!(code, 1000 | 1001 | 4003 | 4007 | 4009) {
                            session_id = None;
                            resume_gateway_url = None;
                            seq = None;
                        }
                    }
                    break;
                }
                _ => {}
            }
        }

        dropped.flush(&cfg.id, &hub, &metrics);

        if let Some(err) = fatal_error {
            set_bot_state(&cfg.id, &status, &hub, &metrics, "error", Some(err));
            return;
        }

        if stop.load(Ordering::Acquire) {
            break;
        }

        metrics.ws_reconnects.fetch_add(1, Ordering::Relaxed);
        if established_at.is_some_and(|t| t.elapsed() >= STABLE_SESSION_THRESHOLD) {
            backoff_ms = 1000;
        }
        let sleep_dur = jittered_backoff(backoff_ms);
        backoff_ms = (backoff_ms * 2).min(30_000);
        if sleep_interruptible(sleep_dur, Some(&stop)).is_err() {
            break;
        }
    }

    dropped.flush(&cfg.id, &hub, &metrics);
    set_bot_state(&cfg.id, &status, &hub, &metrics, "stopped", None);
}

#[allow(clippy::too_many_arguments)]
fn resolve_parent_channel_id(
    channel_id: &str,
    payload_parent: Option<&str>,
    is_dm: bool,
    allowlist: &Allowlist,
    rest: &DiscordRestClient,
    thread_parents: &mut ThreadParentCache,
    stop: &AtomicBool,
) -> Option<String> {
    if let Some(pid) = payload_parent.filter(|s| !s.is_empty()) {
        if !channel_id.is_empty() {
            thread_parents.insert(channel_id.to_string(), Some(pid.to_string()));
        }
        return Some(pid.to_string());
    }
    if is_dm || channel_id.is_empty() {
        return None;
    }
    if let Some(cached) = thread_parents.get(channel_id) {
        return cached.map(str::to_string);
    }
    if allowlist.has_channel_allowlist() && !allowlist.is_channel_allowed(channel_id) {
        if let Ok(ch) = rest.get_channel(channel_id, Some(stop)) {
            let parent = ch
                .get("parent_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            thread_parents.insert(channel_id.to_string(), parent.clone());
            return parent;
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn handle_message_create(
    bot_id: &str,
    account_id: &str,
    allowlist: &Allowlist,
    rest: &DiscordRestClient,
    thread_parents: &mut ThreadParentCache,
    d: &Value,
    hub: &EventHub,
    metrics: &Metrics,
    dropped: &mut DroppedTracker,
    stop: &AtomicBool,
) {
    // Ignore non-user system message types (only DEFAULT=0 and REPLY=19 are user messages).
    if let Some(msg_type) = d.get("type").and_then(Value::as_u64) {
        if msg_type != 0 && msg_type != 19 {
            return;
        }
    }

    metrics.events_in.fetch_add(1, Ordering::Relaxed);

    let author_id = d.pointer("/author/id").and_then(Value::as_str).unwrap_or("");
    let author_is_bot = d
        .pointer("/author/bot")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let author_name = d
        .pointer("/author/username")
        .and_then(Value::as_str)
        .unwrap_or("");
    let guild_id = d.get("guild_id").and_then(Value::as_str);
    let is_dm = guild_id.is_none();
    let channel_id = d.get("channel_id").and_then(Value::as_str).unwrap_or("");
    let payload_parent = d
        .get("parent_id")
        .and_then(Value::as_str)
        .or_else(|| d.pointer("/channel/parent_id").and_then(Value::as_str));
    let parent_channel_id = resolve_parent_channel_id(
        channel_id,
        payload_parent,
        is_dm,
        allowlist,
        rest,
        thread_parents,
        stop,
    );
    let thread_id = if parent_channel_id.is_some() {
        Some(channel_id)
    } else {
        d.pointer("/thread/id").and_then(Value::as_str)
    };
    let raw_content = d.get("content").and_then(Value::as_str).unwrap_or("");

    let mentioned = is_bot_mentioned(d, account_id, raw_content);

    match allowlist.check_message(
        author_id,
        author_is_bot,
        account_id,
        channel_id,
        parent_channel_id.as_deref(),
        is_dm,
        mentioned,
    ) {
        AllowDecision::Drop(reason) => {
            metrics
                .events_dropped_allowlist
                .fetch_add(1, Ordering::Relaxed);
            dropped.record(reason, bot_id, hub, metrics);
        }
        AllowDecision::Allow => {
            metrics.events_forwarded.fetch_add(1, Ordering::Relaxed);
            let content = strip_leading_bot_mention(raw_content, account_id);
            let attachments = d
                .get("attachments")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            hub.push(
                "discord.message",
                Priority::Event,
                json!({
                    "botId": bot_id,
                    "accountId": account_id,
                    "id": d.get("id").and_then(Value::as_str).unwrap_or(""),
                    "guildId": guild_id,
                    "channelId": channel_id,
                    "parentChannelId": parent_channel_id,
                    "threadId": thread_id,
                    "authorId": author_id,
                    "authorName": author_name,
                    "content": content,
                    "direct": is_dm,
                    "mentioned": mentioned,
                    "attachments": attachments,
                    "timestamp": d.get("timestamp").and_then(Value::as_str),
                }),
                Some(format!("{bot_id}:{channel_id}")),
                metrics,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_interaction_create(
    bot_id: &str,
    account_id: &str,
    allowlist: &Allowlist,
    rest: &DiscordRestClient,
    thread_parents: &mut ThreadParentCache,
    d: &Value,
    hub: &EventHub,
    metrics: &Metrics,
    dropped: &mut DroppedTracker,
    stop: &AtomicBool,
) {
    let kind = d.get("type").and_then(Value::as_u64).unwrap_or(0);
    if kind != 2 {
        return;
    }

    metrics.events_in.fetch_add(1, Ordering::Relaxed);

    let user_obj = d
        .pointer("/member/user")
        .or_else(|| d.get("user"))
        .unwrap_or(&Value::Null);
    let user_id = user_obj.get("id").and_then(Value::as_str).unwrap_or("");
    let user_name = user_obj
        .get("username")
        .and_then(Value::as_str)
        .unwrap_or("");
    let guild_id = d.get("guild_id").and_then(Value::as_str);
    let is_dm = guild_id.is_none();
    let channel_id = d.get("channel_id").and_then(Value::as_str).unwrap_or("");
    let payload_parent = d.pointer("/channel/parent_id").and_then(Value::as_str);
    let parent_channel_id = resolve_parent_channel_id(
        channel_id,
        payload_parent,
        is_dm,
        allowlist,
        rest,
        thread_parents,
        stop,
    );

    match allowlist.check_interaction(user_id, channel_id, parent_channel_id.as_deref(), is_dm) {
        AllowDecision::Drop(reason) => {
            metrics
                .events_dropped_allowlist
                .fetch_add(1, Ordering::Relaxed);
            dropped.record(reason, bot_id, hub, metrics);
        }
        AllowDecision::Allow => {
            let interaction_id = d.get("id").and_then(Value::as_str).unwrap_or("");
            let application_id = d.get("application_id").and_then(Value::as_str).unwrap_or("");
            let interaction_token = d.get("token").and_then(Value::as_str).unwrap_or("");
            let command_name = d.pointer("/data/name").and_then(Value::as_str).unwrap_or("");
            let options = d
                .pointer("/data/options")
                .cloned()
                .unwrap_or_else(|| json!([]));
            let resolved_attachments = d.pointer("/data/resolved/attachments").cloned();

            // Defer immediately inside Discord's 3-second deadline.
            let defer_res = rest.defer_interaction(interaction_id, interaction_token, false, Some(stop));
            let deferred = defer_res.is_ok();
            let defer_error = defer_res.err().map(|e| e.to_string());

            metrics.events_forwarded.fetch_add(1, Ordering::Relaxed);
            let mut payload = json!({
                "botId": bot_id,
                "accountId": account_id,
                "id": interaction_id,
                "applicationId": application_id,
                "token": interaction_token,
                "guildId": guild_id,
                "channelId": channel_id,
                "parentChannelId": parent_channel_id,
                "userId": user_id,
                "userName": user_name,
                "commandName": command_name,
                "options": options,
                "deferred": deferred,
            });
            if let Some(attachments) = resolved_attachments {
                payload["resolvedAttachments"] = attachments;
            }
            if let Some(err) = defer_error {
                payload["deferError"] = json!(err);
            }
            hub.push(
                "discord.interaction",
                Priority::Event,
                payload,
                Some(format!("{bot_id}:{channel_id}")),
                metrics,
            );
        }
    }
}

fn close_resumable(ws: &mut WebSocket<MaybeTlsStream<TcpStream>>) {
    let frame = CloseFrame {
        code: CloseCode::Library(4000),
        reason: "reconnect".into(),
    };
    let _ = ws.close(Some(frame));
    let _ = ws.flush();
}

fn strip_leading_bot_mention<'a>(content: &'a str, account_id: &str) -> &'a str {
    if account_id.is_empty() {
        return content;
    }
    let plain = format!("<@{account_id}>");
    let nick = format!("<@!{account_id}>");
    let mut cur = content;
    let mut stripped = false;
    loop {
        let trimmed = cur.trim_start();
        if let Some(rest) = trimmed
            .strip_prefix(&plain)
            .or_else(|| trimmed.strip_prefix(&nick))
        {
            cur = rest.trim_start();
            stripped = true;
        } else {
            return if stripped { cur } else { content };
        }
    }
}

fn is_bot_mentioned(d: &Value, account_id: &str, content: &str) -> bool {
    if account_id.is_empty() {
        return false;
    }
    if let Some(mentions) = d.get("mentions").and_then(Value::as_array) {
        if mentions
            .iter()
            .any(|m| m.get("id").and_then(Value::as_str) == Some(account_id))
        {
            return true;
        }
    }
    if content.contains(&format!("<@{account_id}>"))
        || content.contains(&format!("<@!{account_id}>"))
    {
        return true;
    }
    d.pointer("/referenced_message/author/id")
        .and_then(Value::as_str)
        == Some(account_id)
}

fn is_fatal_close_code(code: u16) -> bool {
    matches!(code, 4004 | 4010 | 4011 | 4012 | 4013 | 4014)
}

fn normalize_gateway_url(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if trimmed.contains('?') {
        let mut url = trimmed.to_string();
        if !url.contains("v=") {
            url.push_str("&v=10");
        }
        if !url.contains("encoding=") {
            url.push_str("&encoding=json");
        }
        url
    } else {
        format!("{trimmed}/?v=10&encoding=json")
    }
}

fn send_json(ws: &mut WebSocket<MaybeTlsStream<TcpStream>>, value: &Value) -> Result<(), WsError> {
    let text = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string());
    ws.send(Message::Text(text.into()))
}

fn connect_ws(url: &str) -> Result<WebSocket<MaybeTlsStream<TcpStream>>, String> {
    let (use_tls, host, port) = parse_ws_host_port(url)?;
    let addr = format!("{host}:{port}")
        .to_socket_addrs()
        .map_err(|e| format!("failed to resolve gateway host '{host}': {e}"))?
        .next()
        .ok_or_else(|| format!("no addresses resolved for gateway host '{host}'"))?;

    let tcp = TcpStream::connect_timeout(&addr, WS_CONNECT_TIMEOUT)
        .map_err(|e| format!("gateway tcp connect failed: {e}"))?;
    let _ = tcp.set_nodelay(true);
    let _ = tcp.set_read_timeout(Some(WS_READ_TIMEOUT));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(10)));

    let connector = if use_tls {
        None // Uses tungstenite's rustls-tls-webpki-roots connector.
    } else {
        Some(Connector::Plain)
    };

    let (ws, _) = client_tls_with_config(url, tcp, None, connector)
        .map_err(|e| format!("gateway websocket handshake failed: {e}"))?;
    Ok(ws)
}

fn parse_ws_host_port(url: &str) -> Result<(bool, String, u16), String> {
    let (use_tls, rest, default_port) = if let Some(r) = url.strip_prefix("wss://") {
        (true, r, 443u16)
    } else if let Some(r) = url.strip_prefix("ws://") {
        (false, r, 80u16)
    } else {
        return Err(format!("unsupported gateway URL scheme: {url}"));
    };
    let authority = rest.split(['/', '?']).next().unwrap_or(rest);
    if authority.is_empty() {
        return Err(format!("missing host in gateway URL: {url}"));
    }
    if let Some(ipv6_rest) = authority.strip_prefix('[') {
        let end = ipv6_rest
            .find(']')
            .ok_or_else(|| format!("invalid IPv6 host in URL: {url}"))?;
        let host = ipv6_rest[..end].to_string();
        let after = &ipv6_rest[end + 1..];
        let port = if let Some(p) = after.strip_prefix(':') {
            p.parse::<u16>()
                .map_err(|_| format!("invalid port in URL: {url}"))?
        } else {
            default_port
        };
        Ok((use_tls, host, port))
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        let port = p
            .parse::<u16>()
            .map_err(|_| format!("invalid port in URL: {url}"))?;
        Ok((use_tls, h.to_string(), port))
    } else {
        Ok((use_tls, authority.to_string(), default_port))
    }
}

fn random_fraction_in(min: f64, max: f64) -> f64 {
    let unit = match generate_random_bytes::<8>() {
        Ok(bytes) => (u64::from_le_bytes(bytes) as f64) / (u64::MAX as f64),
        Err(_) => ((now_ms() % 1000) as f64) / 1000.0,
    };
    min + (max - min) * unit
}

fn jittered_backoff(base_ms: u64) -> Duration {
    let factor = random_fraction_in(0.5, 1.0);
    Duration::from_millis(((base_ms as f64) * factor).max(100.0) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_parent_cache_enforces_lru_cap() {
        let mut cache = ThreadParentCache::new(2);
        cache.insert("t1".into(), Some("p1".into()));
        cache.insert("t2".into(), Some("p2".into()));
        assert_eq!(cache.get("t1"), Some(Some("p1")));
        // t2 is now LRU, so inserting t3 evicts t2.
        cache.insert("t3".into(), Some("p3".into()));
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get("t2"), None);
        assert_eq!(cache.get("t1"), Some(Some("p1")));
        assert_eq!(cache.get("t3"), Some(Some("p3")));
    }

    #[test]
    fn strips_leading_bot_mentions_only() {
        assert_eq!(strip_leading_bot_mention("<@9999> hello bot", "9999"), "hello bot");
        assert_eq!(strip_leading_bot_mention("<@!9999>   hi", "9999"), "hi");
        assert_eq!(
            strip_leading_bot_mention("  <@9999> <@!9999> go", "9999"),
            "go"
        );
        assert_eq!(
            strip_leading_bot_mention("hello <@9999>", "9999"),
            "hello <@9999>"
        );
        assert_eq!(strip_leading_bot_mention("  plain", "9999"), "  plain");
    }
}
