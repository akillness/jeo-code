use std::collections::HashMap;
use std::fs;
use std::io::{self, ErrorKind};
use std::net::Shutdown;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::{
    constant_time_eq, create_private_dir_all, ensure_token_file, now_ms, probe_live_socket,
    remove_pid_record, verify_peer_uid, write_pid_record, PidRecord,
};
use crate::config::{load_fleet, resolve_token, save_fleet, BotConfig, FleetConfig};
use crate::discord_rest::DiscordRestClient;
use crate::discord_ws::BotHandle;
use crate::metrics::Metrics;
use crate::process::process_start_identity;
use crate::queue::{EventHub, Priority};
use crate::supervisor::{Supervisor, WorkerSpec};
use crate::wire::{encode_frame, read_json_frame, KIND_CMD_JSON, KIND_EVT_JSON, PROTOCOL_VERSION};
use crate::DAEMON_VERSION;

pub const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const CLIENT_READ_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_CLIENT_THREADS: usize = 64;
const CANARY_INTERVAL: Duration = Duration::from_secs(15);
const PROGRESS_MIN_EDIT_INTERVAL: Duration = Duration::from_millis(800);
const PROGRESS_FIRST_DEBOUNCE: Duration = Duration::from_millis(120);
const PROGRESS_ENTRY_TTL: Duration = Duration::from_secs(600);
const PROGRESS_MAX_ENTRIES: usize = 512;

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub socket_path: PathBuf,
    pub token_file: PathBuf,
    pub pid_file: PathBuf,
    pub state_dir: PathBuf,
    pub fleet_path: Option<PathBuf>,
}

#[derive(Debug, Deserialize)]
struct RpcRequest {
    #[serde(default)]
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Clone)]
struct SharedWriter {
    stream: Arc<Mutex<UnixStream>>,
}

impl SharedWriter {
    fn new(stream: UnixStream) -> Self {
        Self {
            stream: Arc::new(Mutex::new(stream)),
        }
    }

    fn write_json(&self, value: &Value) -> io::Result<()> {
        use std::io::Write;
        let payload = serde_json::to_vec(value)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        let frame = encode_frame(KIND_EVT_JSON, &payload)?;
        let mut guard = self.stream.lock().unwrap_or_else(|e| e.into_inner());
        guard.write_all(&frame)?;
        guard.flush()
    }
}

struct ProgressEntry {
    bot_id: String,
    channel_id: String,
    conversation_key: String,
    content: String,
    reply_to: Option<String>,
    message_id: Option<String>,
    is_final: bool,
    first_dirty_at: Instant,
    last_flush_at: Option<Instant>,
    dirty: bool,
}

struct ProgressBuffer {
    entries: Mutex<HashMap<String, ProgressEntry>>,
    cv: Condvar,
}

impl ProgressBuffer {
    fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            cv: Condvar::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn enqueue(
        &self,
        bot_id: String,
        channel_id: String,
        conversation_key: String,
        content: String,
        reply_to: Option<String>,
        message_id: Option<String>,
        is_final: bool,
        metrics: &Metrics,
    ) -> bool {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        evict_stale_progress_entries(&mut map, now);
        let coalesced = if let Some(entry) = map.get_mut(&conversation_key) {
            let was_dirty = entry.dirty;
            if was_dirty {
                metrics.queue_drops_progress.fetch_add(1, Ordering::Relaxed);
            }
            entry.bot_id = bot_id;
            entry.channel_id = channel_id;
            entry.content = content;
            if reply_to.is_some() {
                entry.reply_to = reply_to;
            }
            if message_id.is_some() {
                entry.message_id = message_id;
            }
            entry.is_final |= is_final;
            if !entry.dirty {
                entry.first_dirty_at = now;
            }
            entry.dirty = true;
            was_dirty
        } else {
            while map.len() >= PROGRESS_MAX_ENTRIES {
                let oldest_key = map
                    .iter()
                    .min_by_key(|(_, e)| e.first_dirty_at)
                    .map(|(k, _)| k.clone());
                let Some(k) = oldest_key else {
                    break;
                };
                map.remove(&k);
            }
            map.insert(
                conversation_key.clone(),
                ProgressEntry {
                    bot_id,
                    channel_id,
                    conversation_key,
                    content,
                    reply_to,
                    message_id,
                    is_final,
                    first_dirty_at: now,
                    last_flush_at: None,
                    dirty: true,
                },
            );
            false
        };
        self.cv.notify_all();
        coalesced
    }

    fn cancel(&self, conversation_key: &str) -> bool {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let removed = map.remove(conversation_key).is_some();
        self.cv.notify_all();
        removed
    }

    fn pop_due_jobs(&self, flush_all: bool) -> Vec<ProgressJob> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        evict_stale_progress_entries(&mut map, now);
        let mut jobs = Vec::new();
        let mut remove_keys = Vec::new();

        for (key, entry) in map.iter_mut() {
            if !entry.dirty {
                continue;
            }
            let ready = if entry.is_final || flush_all {
                true
            } else if let Some(last) = entry.last_flush_at {
                now.duration_since(last) >= PROGRESS_MIN_EDIT_INTERVAL
            } else {
                now.duration_since(entry.first_dirty_at) >= PROGRESS_FIRST_DEBOUNCE
            };
            if !ready {
                continue;
            }
            entry.dirty = false;
            entry.last_flush_at = Some(now);
            let is_final = entry.is_final;
            jobs.push(ProgressJob {
                conversation_key: entry.conversation_key.clone(),
                bot_id: entry.bot_id.clone(),
                channel_id: entry.channel_id.clone(),
                content: entry.content.clone(),
                reply_to: entry.reply_to.clone(),
                message_id: entry.message_id.clone(),
                is_final,
            });
            if is_final {
                remove_keys.push(key.clone());
            }
        }

        for key in remove_keys {
            map.remove(&key);
        }
        jobs
    }

    fn set_message_id(&self, conversation_key: &str, message_id: String) {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get_mut(conversation_key) {
            if entry.message_id.is_none() {
                entry.message_id = Some(message_id);
            }
        }
    }

    fn wait_timeout(&self, timeout: Duration) {
        let guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let _ = self.cv.wait_timeout(guard, timeout);
    }

    fn notify(&self) {
        self.cv.notify_all();
    }
}

fn evict_stale_progress_entries(map: &mut HashMap<String, ProgressEntry>, now: Instant) {
    map.retain(|_, entry| {
        if entry.is_final {
            return true;
        }
        let last_activity = entry
            .last_flush_at
            .map_or(entry.first_dirty_at, |flushed| flushed.max(entry.first_dirty_at));
        now.duration_since(last_activity) < PROGRESS_ENTRY_TTL
    });
}

struct ProgressJob {
    conversation_key: String,
    bot_id: String,
    channel_id: String,
    content: String,
    reply_to: Option<String>,
    message_id: Option<String>,
    is_final: bool,
}

struct BotRegistry {
    fleet: FleetConfig,
    handles: HashMap<String, BotHandle>,
    startup_errors: HashMap<String, String>,
}

pub struct BotdState {
    config: ServerConfig,
    token: String,
    hub: Arc<EventHub>,
    metrics: Arc<Metrics>,
    supervisor: Arc<Supervisor>,
    registry: Mutex<BotRegistry>,
    progress: Arc<ProgressBuffer>,
    shutdown: Arc<AtomicBool>,
    canary_ok: AtomicBool,
    last_canary_ms: AtomicU64,
    active_controller_gen: AtomicU64,
}

impl BotdState {
    fn rest_client_for(&self, bot_id: &str) -> Result<Arc<DiscordRestClient>, String> {
        let (running, cfg) = {
            let reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
            let running = reg.handles.get(bot_id).map(|h| Arc::clone(&h.rest));
            let cfg = reg.fleet.bots.iter().find(|b| b.id == bot_id).cloned();
            (running, cfg)
        };
        if let Some(client) = running {
            return Ok(client);
        }
        let cfg = cfg.ok_or_else(|| format!("bot '{bot_id}' not found"))?;
        let token = resolve_token(&cfg)?;
        Ok(Arc::new(DiscordRestClient::new(
            cfg.api_base_url,
            token,
            Arc::clone(&self.metrics),
        )))
    }

    fn start_bot(&self, bot_id: &str) -> Result<Value, String> {
        let mut reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = reg.handles.get(bot_id) {
            let st = existing.status_snapshot();
            if st.state != "stopped" && st.state != "error" {
                return Err(format!("bot '{bot_id}' is already running ({})", st.state));
            }
        }
        let cfg = match reg.fleet.bots.iter().find(|b| b.id == bot_id).cloned() {
            Some(c) => c,
            None => return Err(format!("bot '{bot_id}' not found")),
        };
        if cfg.platform != "discord" {
            let err = format!("unsupported platform '{}' for bot '{bot_id}'", cfg.platform);
            reg.startup_errors.insert(bot_id.to_string(), err.clone());
            return Err(err);
        }

        if let Some(mut prev) = reg.handles.remove(bot_id) {
            drop(reg);
            prev.stop();
            reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = reg.handles.get(bot_id) {
                let st = existing.status_snapshot();
                return Err(format!(
                    "bot '{bot_id}' was concurrently started ({})",
                    st.state
                ));
            }
        }

        let cfg = match reg.fleet.bots.iter().find(|b| b.id == bot_id).cloned() {
            Some(c) => c,
            None => return Err(format!("bot '{bot_id}' not found")),
        };
        let token = match resolve_token(&cfg) {
            Ok(t) => t,
            Err(err) => {
                reg.startup_errors.insert(bot_id.to_string(), err.clone());
                return Err(err);
            }
        };
        let token_secret = token.expose().to_string();
        let rest = Arc::new(DiscordRestClient::new(
            cfg.api_base_url.clone(),
            token,
            Arc::clone(&self.metrics),
        ));
        let handle = BotHandle::start(
            cfg.clone(),
            rest,
            Arc::clone(&self.hub),
            Arc::clone(&self.metrics),
            token_secret,
        );
        reg.startup_errors.remove(bot_id);
        reg.handles.insert(bot_id.to_string(), handle);
        Ok(json!({ "id": bot_id, "started": true }))
    }

    fn sync_redacted_env_names(&self) {
        let names = {
            let reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
            reg.fleet.token_env_names()
        };
        self.supervisor.set_redacted_env_names(names);
    }

    fn stop_bot(&self, bot_id: &str) -> Result<Value, String> {
        let handle = {
            let mut reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
            reg.handles.remove(bot_id)
        };
        if let Some(mut h) = handle {
            h.stop();
            Ok(json!({ "id": bot_id, "stopped": true }))
        } else {
            let exists = {
                let reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
                reg.fleet.bots.iter().any(|b| b.id == bot_id)
            };
            if exists {
                Ok(json!({ "id": bot_id, "stopped": false, "alreadyStopped": true }))
            } else {
                Err(format!("bot '{bot_id}' not found"))
            }
        }
    }

    fn stop_all_bots(&self) {
        let handles: Vec<BotHandle> = {
            let mut reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
            reg.handles.drain().map(|(_, h)| h).collect()
        };
        for mut h in handles {
            h.stop();
        }
    }

    fn list_bots(&self) -> Value {
        let reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        let items: Vec<Value> = reg
            .fleet
            .bots
            .iter()
            .map(|cfg| {
                let mut runtime = reg
                    .handles
                    .get(&cfg.id)
                    .map(BotHandle::status_snapshot)
                    .unwrap_or_default();
                if runtime.last_error.is_none() {
                    if let Some(startup_err) = reg.startup_errors.get(&cfg.id) {
                        if !reg.handles.contains_key(&cfg.id) {
                            runtime.state = "error".to_string();
                        }
                        runtime.last_error = Some(startup_err.clone());
                    }
                }
                json!({
                    "id": cfg.id,
                    "platform": cfg.platform,
                    "enabled": cfg.enabled,
                    "state": runtime.state,
                    "accountId": runtime.account_id,
                    "username": runtime.username,
                    "lastError": runtime.last_error,
                    "startedAtMs": runtime.started_at_ms,
                    "allowDm": cfg.allow_dm,
                    "mentionOnly": cfg.mention_only,
                    "allowedUserCount": cfg.allowed_user_ids.len(),
                    "allowedChannelCount": cfg.allowed_channel_ids.len(),
                    "apiBaseUrl": cfg.api_base_url,
                    "gatewayUrl": cfg.gateway_url,
                    "model": cfg.model,
                    "cwd": cfg.cwd,
                })
            })
            .collect();
        Value::Array(items)
    }

    fn persist_fleet_if_configured(&self) -> Result<(), String> {
        let Some(path) = self.config.fleet_path.as_ref() else {
            return Ok(());
        };
        let fleet = {
            let reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
            reg.fleet.clone()
        };
        save_fleet(path, &fleet).map_err(|e| format!("failed to save fleet file: {e}"))
    }

    fn status_value(&self) -> Value {
        let metrics = self.metrics.snapshot();
        let (bots_running, bots_total) = {
            let reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
            let running = reg
                .handles
                .values()
                .filter(|h| {
                    let st = h.status_snapshot().state;
                    st != "stopped" && st != "error"
                })
                .count();
            (running, reg.fleet.bots.len())
        };
        json!({
            "protocol": PROTOCOL_VERSION,
            "version": DAEMON_VERSION,
            "pid": std::process::id(),
            "uptimeMs": metrics.uptime_ms,
            "rssBytes": metrics.rss_bytes,
            "canaryOk": self.canary_ok.load(Ordering::Relaxed),
            "lastCanaryMs": self.last_canary_ms.load(Ordering::Relaxed),
            "botsRunning": bots_running,
            "botsTotal": bots_total,
            "workersActive": self.supervisor.active_count(),
            "controllerAttached": self.active_controller_gen.load(Ordering::Acquire) != 0,
            "controllerGen": self.hub.controller_gen(),
            "latestSeq": self.hub.latest_seq(),
            "handoverState": self.hub.handover_state_label(),
        })
    }

    fn handle_rpc(&self, method: &str, params: &Value) -> Result<Value, (String, String)> {
        match method {
            "status" => Ok(self.status_value()),
            "metrics" => serde_json::to_value(self.metrics.snapshot())
                .map_err(|e| ("internal_error".to_string(), e.to_string())),
            "bots.list" => Ok(self.list_bots()),
            "bots.add" => {
                let start_override = params.get("start").and_then(Value::as_bool);
                let cfg: BotConfig = if let Some(bot_val) = params.get("bot") {
                    serde_json::from_value(bot_val.clone())
                } else {
                    serde_json::from_value(params.clone())
                }
                .map_err(|e| ("invalid_params".to_string(), format!("invalid bot config: {e}")))?;

                if cfg.id.trim().is_empty() {
                    return Err(("invalid_params".to_string(), "bot id is required".to_string()));
                }
                let should_start = start_override.unwrap_or(cfg.enabled);
                let id = cfg.id.clone();
                {
                    let mut reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(pos) = reg.fleet.bots.iter().position(|b| b.id == id) {
                        reg.fleet.bots[pos] = cfg;
                    } else {
                        reg.fleet.bots.push(cfg);
                    }
                }
                if let Err(e) = self.persist_fleet_if_configured() {
                    return Err(("io_error".to_string(), e));
                }
                self.sync_redacted_env_names();
                let mut started = false;
                if should_start {
                    let was_running = {
                        let reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
                        reg.handles.contains_key(&id)
                    };
                    if was_running {
                        let _ = self.stop_bot(&id);
                    }
                    self.start_bot(&id)
                        .map_err(|e| ("start_failed".to_string(), e))?;
                    started = true;
                }
                Ok(json!({ "id": id, "added": true, "started": started }))
            }
            "bots.remove" => {
                let id = req_str(params, "id")?;
                let _ = self.stop_bot(&id);
                let removed = {
                    let mut reg = self.registry.lock().unwrap_or_else(|e| e.into_inner());
                    reg.startup_errors.remove(&id);
                    let before = reg.fleet.bots.len();
                    reg.fleet.bots.retain(|b| b.id != id);
                    reg.fleet.bots.len() < before
                };
                self.sync_redacted_env_names();
                if let Err(e) = self.persist_fleet_if_configured() {
                    return Err(("io_error".to_string(), e));
                }
                Ok(json!({ "id": id, "removed": removed }))
            }
            "bots.start" => {
                let id = req_str(params, "id")?;
                self.start_bot(&id)
                    .map_err(|e| ("start_failed".to_string(), e))
            }
            "bots.stop" => {
                let id = req_str(params, "id")?;
                self.stop_bot(&id)
                    .map_err(|e| ("stop_failed".to_string(), e))
            }
            "bots.restart" => {
                let id = req_str(params, "id")?;
                let _ = self.stop_bot(&id);
                self.start_bot(&id)
                    .map_err(|e| ("restart_failed".to_string(), e))
            }
            "discord.send" => {
                let bot_id = req_str(params, "botId")?;
                let channel_id = req_str(params, "channelId")?;
                let content = params
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ("invalid_params".to_string(), "content is required".to_string()))?;
                let reply_to = params.get("replyTo").and_then(Value::as_str);
                let allowed_mentions_none = params
                    .get("allowedMentionsNone")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let rest = self
                    .rest_client_for(&bot_id)
                    .map_err(|e| ("not_found".to_string(), e))?;
                let msgs = rest
                    .send_message(
                        &channel_id,
                        content,
                        reply_to,
                        allowed_mentions_none,
                        Some(&self.shutdown),
                    )
                    .map_err(|e| ("rest_error".to_string(), e.to_string()))?;
                let ids: Vec<String> = msgs
                    .iter()
                    .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string))
                    .collect();
                Ok(json!({ "messageIds": ids, "chunks": msgs.len(), "messages": msgs }))
            }
            "discord.edit" => {
                let bot_id = req_str(params, "botId")?;
                let channel_id = req_str(params, "channelId")?;
                let message_id = req_str(params, "messageId")?;
                let content = params
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ("invalid_params".to_string(), "content is required".to_string()))?;
                let rest = self
                    .rest_client_for(&bot_id)
                    .map_err(|e| ("not_found".to_string(), e))?;
                rest.edit_message(&channel_id, &message_id, content, Some(&self.shutdown))
                    .map_err(|e| ("rest_error".to_string(), e.to_string()))
            }
            "discord.progress" => {
                let conversation_key = req_str(params, "conversationKey")?;
                let cancel = params
                    .get("cancel")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if cancel {
                    let cancelled = self.progress.cancel(&conversation_key);
                    return Ok(json!({ "cancelled": cancelled, "queued": false }));
                }
                let bot_id = req_str(params, "botId")?;
                let channel_id = req_str(params, "channelId")?;
                let content = params
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ("invalid_params".to_string(), "content is required".to_string()))?
                    .to_string();
                let reply_to = params
                    .get("replyTo")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let message_id = params
                    .get("messageId")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let is_final = params
                    .get("final")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let coalesced = self.progress.enqueue(
                    bot_id,
                    channel_id,
                    conversation_key,
                    content,
                    reply_to,
                    message_id,
                    is_final,
                    &self.metrics,
                );
                Ok(json!({ "queued": true, "coalesced": coalesced, "final": is_final }))
            }
            "discord.interaction_reply" => {
                let bot_id = req_str(params, "botId")?;
                let application_id = req_str(params, "applicationId")?;
                let token = req_str(params, "token")?;
                let content = params
                    .get("content")
                    .and_then(Value::as_str)
                    .ok_or_else(|| ("invalid_params".to_string(), "content is required".to_string()))?;
                let rest = self
                    .rest_client_for(&bot_id)
                    .map_err(|e| ("not_found".to_string(), e))?;
                rest.edit_original_interaction(
                    &application_id,
                    &token,
                    content,
                    Some(&self.shutdown),
                )
                .map_err(|e| ("rest_error".to_string(), e.to_string()))
            }
            "discord.register_commands" => {
                let bot_id = req_str(params, "botId")?;
                let application_id = req_str(params, "applicationId")?;
                let guild_id = params.get("guildId").and_then(Value::as_str);
                let commands = params.get("commands").ok_or_else(|| {
                    ("invalid_params".to_string(), "commands array is required".to_string())
                })?;
                let rest = self
                    .rest_client_for(&bot_id)
                    .map_err(|e| ("not_found".to_string(), e))?;
                rest.register_commands(&application_id, guild_id, commands, Some(&self.shutdown))
                    .map_err(|e| ("rest_error".to_string(), e.to_string()))
            }
            "discord.test" => {
                let bot_id = req_str(params, "botId")?;
                let rest = self
                    .rest_client_for(&bot_id)
                    .map_err(|e| ("not_found".to_string(), e))?;
                let user = rest
                    .get_current_user(Some(&self.shutdown))
                    .map_err(|e| ("rest_error".to_string(), e.to_string()))?;
                Ok(json!({
                    "ok": user.bot,
                    "accountId": user.id,
                    "username": user.username,
                    "bot": user.bot,
                }))
            }
            "worker.spawn" => {
                let spec: WorkerSpec = serde_json::from_value(params.clone()).map_err(|e| {
                    ("invalid_params".to_string(), format!("invalid worker spec: {e}"))
                })?;
                let info = self
                    .supervisor
                    .spawn(spec)
                    .map_err(|e| ("spawn_failed".to_string(), e))?;
                serde_json::to_value(info)
                    .map_err(|e| ("internal_error".to_string(), e.to_string()))
            }
            "worker.stop" => {
                let id = req_str(params, "id")?;
                let grace_ms = params.get("graceMs").and_then(Value::as_u64);
                let info = self
                    .supervisor
                    .stop(&id, grace_ms)
                    .map_err(|e| ("stop_failed".to_string(), e))?;
                serde_json::to_value(info)
                    .map_err(|e| ("internal_error".to_string(), e.to_string()))
            }
            "worker.list" => serde_json::to_value(self.supervisor.list())
                .map_err(|e| ("internal_error".to_string(), e.to_string())),
            "events.replay" => {
                let since_seq = params.get("sinceSeq").and_then(Value::as_u64).unwrap_or(0);
                let events = self.hub.replay_since(since_seq);
                Ok(json!({
                    "events": events,
                    "latestSeq": self.hub.latest_seq(),
                }))
            }
            "handover.prepare" => {
                let ticket = self.hub.prepare_handover();
                Ok(json!({
                    "handoverId": ticket.handover_id,
                    "seq": ticket.seq,
                    "replayFromSeq": ticket.replay_from_seq,
                }))
            }
            "shutdown" => {
                self.shutdown.store(true, Ordering::Release);
                self.progress.notify();
                self.hub.close();
                Ok(json!({ "shuttingDown": true }))
            }
            other => Err((
                "unknown_method".to_string(),
                format!("unknown method '{other}'"),
            )),
        }
    }
}

pub struct BotdServer {
    state: Arc<BotdState>,
    listener: UnixListener,
    pid_file: PathBuf,
    socket_path: PathBuf,
}

impl BotdServer {
    pub fn bind(config: ServerConfig) -> io::Result<Self> {
        create_private_dir_all(&config.state_dir)?;
        if let Some(parent) = config.socket_path.parent() {
            if !parent.as_os_str().is_empty() {
                create_private_dir_all(parent)?;
            }
        }
        let token = ensure_token_file(&config.token_file)?;

        if probe_live_socket(&config.socket_path) {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                format!(
                    "jeo-botd already running on {}",
                    config.socket_path.display()
                ),
            ));
        }

        match fs::remove_file(&config.socket_path) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }

        let listener = UnixListener::bind(&config.socket_path)?;
        fs::set_permissions(&config.socket_path, fs::Permissions::from_mode(0o600))?;

        let pid = std::process::id();
        let pid_record = PidRecord {
            pid,
            start_identity: process_start_identity(pid),
            socket: config.socket_path.to_string_lossy().to_string(),
            token_file: config.token_file.to_string_lossy().to_string(),
            protocol: PROTOCOL_VERSION.to_string(),
            version: DAEMON_VERSION.to_string(),
            started_at_ms: now_ms(),
        };
        write_pid_record(&config.pid_file, &pid_record)?;

        let fleet = match config.fleet_path.as_ref() {
            Some(p) if p.exists() => load_fleet(p)?,
            _ => FleetConfig::default(),
        };

        let metrics = Arc::new(Metrics::new());
        let hub = Arc::new(EventHub::new());
        let supervisor = Arc::new(Supervisor::new(Arc::clone(&hub), Arc::clone(&metrics)));
        supervisor.set_redacted_env_names(fleet.token_env_names());
        let socket_path = config.socket_path.clone();
        let pid_file = config.pid_file.clone();

        let state = Arc::new(BotdState {
            config,
            token,
            hub,
            metrics,
            supervisor,
            registry: Mutex::new(BotRegistry {
                fleet,
                handles: HashMap::new(),
                startup_errors: HashMap::new(),
            }),
            progress: Arc::new(ProgressBuffer::new()),
            shutdown: Arc::new(AtomicBool::new(false)),
            canary_ok: AtomicBool::new(true),
            last_canary_ms: AtomicU64::new(now_ms()),
            active_controller_gen: AtomicU64::new(0),
        });

        Ok(Self {
            state,
            listener,
            pid_file,
            socket_path,
        })
    }

    pub fn shutdown_handle(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.state.shutdown)
    }

    pub fn run(self, external_stop: Option<Arc<AtomicBool>>) -> io::Result<()> {
        // Auto-start enabled bots from loaded fleet config.
        let enabled_ids: Vec<String> = {
            let reg = self.state.registry.lock().unwrap_or_else(|e| e.into_inner());
            reg.fleet
                .bots
                .iter()
                .filter(|b| b.enabled)
                .map(|b| b.id.clone())
                .collect()
        };
        for id in enabled_ids {
            if let Err(err) = self.state.start_bot(&id) {
                eprintln!("jeo-botd: failed to start bot '{id}': {err}");
            }
        }

        // Background progress flusher.
        let flusher_state = Arc::clone(&self.state);
        let flusher_join = thread::Builder::new()
            .name("progress-flusher".to_string())
            .spawn(move || run_progress_flusher(flusher_state))
            .ok();

        // Background delivery canary (every 15s).
        let canary_state = Arc::clone(&self.state);
        let canary_join = thread::Builder::new()
            .name("delivery-canary".to_string())
            .spawn(move || run_delivery_canary(canary_state))
            .ok();

        let mut client_joins: Vec<JoinHandle<()>> = Vec::new();
        let fd = self.listener.as_raw_fd();
        while !self.state.shutdown.load(Ordering::Acquire) {
            reap_finished_clients(&mut client_joins);
            if external_stop
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire))
            {
                self.state.shutdown.store(true, Ordering::Release);
                break;
            }

            let mut pfd = libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            };
            // SAFETY: `pfd` points to a valid single `pollfd` describing our live listener fd.
            let ready = unsafe { libc::poll(&mut pfd, 1, 200) };
            if ready < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            if ready == 0 || (pfd.revents & libc::POLLIN) == 0 {
                continue;
            }

            match self.listener.accept() {
                Ok((stream, _)) => {
                    reap_finished_clients(&mut client_joins);
                    if client_joins.len() >= MAX_CLIENT_THREADS {
                        let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                        let writer = SharedWriter::new(stream);
                        let _ = writer.write_json(&error_resp(
                            Value::Null,
                            "too_many_clients",
                            "maximum concurrent client connections reached",
                        ));
                        continue;
                    }
                    let st = Arc::clone(&self.state);
                    if let Ok(join) = thread::Builder::new()
                        .name("botd-client".to_string())
                        .spawn(move || handle_client(st, stream))
                    {
                        client_joins.push(join);
                    }
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }

        // Graceful shutdown sequence.
        self.state.shutdown.store(true, Ordering::Release);
        self.state.progress.notify();
        self.state.hub.close();
        for join in client_joins {
            let _ = join.join();
        }
        self.state.stop_all_bots();
        self.state.supervisor.stop_all(300);

        if let Some(j) = flusher_join {
            let _ = j.join();
        }
        if let Some(j) = canary_join {
            let _ = j.join();
        }

        let _ = fs::remove_file(&self.socket_path);
        remove_pid_record(&self.pid_file);
        Ok(())
    }
}

fn run_progress_flusher(state: Arc<BotdState>) {
    loop {
        let shutting_down = state.shutdown.load(Ordering::Acquire);
        let jobs = state.progress.pop_due_jobs(shutting_down);
        for job in jobs {
            let Ok(rest) = state.rest_client_for(&job.bot_id) else {
                continue;
            };
            if let Some(msg_id) = job.message_id.as_deref() {
                let _ = rest.edit_message(
                    &job.channel_id,
                    msg_id,
                    &job.content,
                    Some(&state.shutdown),
                );
            } else if let Ok(sent) = rest.send_message(
                &job.channel_id,
                &job.content,
                job.reply_to.as_deref(),
                true,
                Some(&state.shutdown),
            ) {
                if !job.is_final {
                    if let Some(first_id) = sent
                        .first()
                        .and_then(|v| v.get("id"))
                        .and_then(Value::as_str)
                    {
                        state
                            .progress
                            .set_message_id(&job.conversation_key, first_id.to_string());
                    }
                }
            }
        }

        if shutting_down {
            break;
        }
        state.progress.wait_timeout(Duration::from_millis(50));
    }
}

fn run_delivery_canary(state: Arc<BotdState>) {
    let mut last_check = Instant::now();
    while !state.shutdown.load(Ordering::Acquire) {
        thread::sleep(Duration::from_millis(200));
        if state.shutdown.load(Ordering::Acquire) {
            break;
        }
        if last_check.elapsed() < CANARY_INTERVAL {
            continue;
        }
        last_check = Instant::now();
        let ts = now_ms();
        state.canary_ok.store(true, Ordering::Relaxed);
        state.last_canary_ms.store(ts, Ordering::Relaxed);
        if state.active_controller_gen.load(Ordering::Acquire) != 0 {
            state.hub.push(
                "health.canary",
                Priority::Health,
                json!({ "tsMs": ts, "ok": true }),
                None,
                &state.metrics,
            );
        }
    }
}

fn reap_finished_clients(client_joins: &mut Vec<JoinHandle<()>>) {
    let mut i = 0;
    while i < client_joins.len() {
        if client_joins[i].is_finished() {
            let join = client_joins.swap_remove(i);
            let _ = join.join();
        } else {
            i += 1;
        }
    }
}

fn handle_client(state: Arc<BotdState>, stream: UnixStream) {
    if verify_peer_uid(&stream).is_err() {
        return;
    }
    let _ = stream.set_read_timeout(Some(CLIENT_READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let Ok(write_stream) = stream.try_clone() else {
        return;
    };
    let writer = SharedWriter::new(write_stream);
    let mut reader = stream;

    // 1. Expect `hello` within HELLO_TIMEOUT while staying responsive to shutdown.
    let hello_deadline = Instant::now() + HELLO_TIMEOUT;
    let hello_req = loop {
        if state.shutdown.load(Ordering::Acquire) || Instant::now() >= hello_deadline {
            return;
        }
        match read_json_frame::<_, RpcRequest>(&mut reader, KIND_CMD_JSON) {
            Ok(Some(req)) => break req,
            Ok(None) => return,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => continue,
            Err(_) => return,
        }
    };

    if hello_req.method != "hello" {
        let _ = writer.write_json(&error_resp(
            hello_req.id,
            "hello_required",
            "first command must be 'hello'",
        ));
        return;
    }

    if let Some(proto) = hello_req.params.get("protocol").and_then(Value::as_str) {
        if proto != PROTOCOL_VERSION {
            let _ = writer.write_json(&error_resp(
                hello_req.id,
                "protocol_mismatch",
                &format!("unsupported protocol '{proto}', expected '{PROTOCOL_VERSION}'"),
            ));
            return;
        }
    }

    let provided_token = hello_req
        .params
        .get("token")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !constant_time_eq(provided_token.as_bytes(), state.token.as_bytes()) {
        let _ = writer.write_json(&error_resp(hello_req.id, "unauthorized", "invalid token"));
        return;
    }

    let claim_controller = hello_req
        .params
        .get("claimController")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let handover_id = hello_req.params.get("handoverId").and_then(Value::as_str);
    let resume_seq = hello_req.params.get("resumeSeq").and_then(Value::as_u64);

    let disconnected = Arc::new(AtomicBool::new(false));
    let mut controller_writer_join: Option<JoinHandle<()>> = None;
    let mut my_controller_gen: Option<u64> = None;

    if claim_controller {
        match state.hub.claim_controller(handover_id, resume_seq) {
            Ok(claim) => {
                my_controller_gen = Some(claim.controller_gen);
                state
                    .active_controller_gen
                    .store(claim.controller_gen, Ordering::Release);
                let mut write_failed = writer
                    .write_json(&ok_resp(
                        hello_req.id,
                        json!({
                            "protocol": PROTOCOL_VERSION,
                            "version": DAEMON_VERSION,
                            "pid": std::process::id(),
                            "controller": true,
                            "controllerGen": claim.controller_gen,
                            "latestSeq": claim.latest_seq,
                            "replayedCount": claim.replay.len(),
                        }),
                    ))
                    .is_err();
                if !write_failed {
                    // Send replay events synchronously before streaming live queue events.
                    for env in claim.replay {
                        if writer.write_json(&env.to_wire_value()).is_err() {
                            write_failed = true;
                            break;
                        }
                    }
                }
                if write_failed {
                    disconnected.store(true, Ordering::Release);
                    let _ = reader.shutdown(Shutdown::Both);
                    state.hub.notify_all();
                    let _ = state.active_controller_gen.compare_exchange(
                        claim.controller_gen,
                        0,
                        Ordering::AcqRel,
                        Ordering::Relaxed,
                    );
                    return;
                }
                let w = writer.clone();
                let hub = Arc::clone(&state.hub);
                let shutdown = Arc::clone(&state.shutdown);
                let disc = Arc::clone(&disconnected);
                let gen = claim.controller_gen;
                controller_writer_join = thread::Builder::new()
                    .name(format!("botd-ctl-writer-{gen}"))
                    .spawn(move || {
                        while !shutdown.load(Ordering::Acquire) && !disc.load(Ordering::Acquire) {
                            let (still_active, next) =
                                hub.pop_for_controller(gen, &disc, Duration::from_millis(200));
                            if !still_active {
                                if !shutdown.load(Ordering::Acquire)
                                    && !disc.load(Ordering::Acquire)
                                {
                                    let _ = w.write_json(&json!({
                                        "type": "event",
                                        "seq": hub.latest_seq(),
                                        "event": "controller.evicted",
                                        "priority": "control",
                                        "tsMs": now_ms(),
                                        "data": { "controllerGen": gen },
                                    }));
                                }
                                break;
                            }
                            if let Some(env) = next {
                                if w.write_json(&env.to_wire_value()).is_err() {
                                    disc.store(true, Ordering::Release);
                                    break;
                                }
                            }
                        }
                    })
                    .ok();
            }
            Err(err) => {
                let _ = writer.write_json(&error_resp(hello_req.id, "invalid_handover", &err));
                return;
            }
        }
    } else {
        let _ = writer.write_json(&ok_resp(
            hello_req.id,
            json!({
                "protocol": PROTOCOL_VERSION,
                "version": DAEMON_VERSION,
                "pid": std::process::id(),
                "controller": false,
                "latestSeq": state.hub.latest_seq(),
            }),
        ));
    }

    // 2. Main RPC loop.
    loop {
        if state.shutdown.load(Ordering::Acquire) {
            break;
        }
        let req = match read_json_frame::<_, RpcRequest>(&mut reader, KIND_CMD_JSON) {
            Ok(Some(r)) => r,
            Ok(None) => break,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                continue;
            }
            Err(_) => break,
        };

        let resp = match state.handle_rpc(&req.method, &req.params) {
            Ok(result) => ok_resp(req.id, result),
            Err((code, msg)) => error_resp(req.id, &code, &msg),
        };
        if writer.write_json(&resp).is_err() {
            break;
        }
        if req.method == "shutdown" {
            break;
        }
    }

    disconnected.store(true, Ordering::Release);
    let _ = reader.shutdown(Shutdown::Both);
    state.hub.notify_all();
    if let Some(j) = controller_writer_join {
        let _ = j.join();
    }
    if let Some(gen) = my_controller_gen {
        let _ = state.active_controller_gen.compare_exchange(
            gen,
            0,
            Ordering::AcqRel,
            Ordering::Relaxed,
        );
    }
}

fn ok_resp(id: Value, result: Value) -> Value {
    json!({
        "type": "response",
        "id": id,
        "ok": true,
        "result": result,
    })
}

fn error_resp(id: Value, code: &str, message: &str) -> Value {
    json!({
        "type": "response",
        "id": id,
        "ok": false,
        "error": {
            "code": code,
            "message": message,
        },
    })
}

fn req_str(params: &Value, key: &str) -> Result<String, (String, String)> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| ("invalid_params".to_string(), format!("{key} is required")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn progress_buffer_cancels_caps_and_evicts_stale_entries() {
        let buf = ProgressBuffer::new();
        let metrics = Metrics::new();

        buf.enqueue(
            "b1".into(),
            "c1".into(),
            "conv-cancel".into(),
            "draft".into(),
            None,
            None,
            false,
            &metrics,
        );
        assert!(buf.cancel("conv-cancel"));
        assert!(!buf.cancel("conv-cancel"));
        assert!(buf.pop_due_jobs(true).is_empty());

        for i in 0..(PROGRESS_MAX_ENTRIES + 20) {
            buf.enqueue(
                "b1".into(),
                "c1".into(),
                format!("conv-{i}"),
                format!("msg-{i}"),
                None,
                None,
                false,
                &metrics,
            );
        }
        {
            let map = buf.entries.lock().unwrap();
            assert_eq!(map.len(), PROGRESS_MAX_ENTRIES);
            assert!(!map.contains_key("conv-0"));
            assert!(map.contains_key(&format!("conv-{}", PROGRESS_MAX_ENTRIES + 19)));
        }

        // Expire one non-final entry beyond the 10 min TTL.
        let expired_key = format!("conv-{}", PROGRESS_MAX_ENTRIES + 19);
        {
            let mut map = buf.entries.lock().unwrap();
            if let Some(entry) = map.get_mut(&expired_key) {
                entry.first_dirty_at = Instant::now() - (PROGRESS_ENTRY_TTL + Duration::from_secs(1));
                entry.last_flush_at = None;
            }
        }
        let jobs = buf.pop_due_jobs(true);
        assert!(jobs.iter().all(|j| j.conversation_key != expired_key));
        assert!(!buf.entries.lock().unwrap().contains_key(&expired_key));
    }
}
