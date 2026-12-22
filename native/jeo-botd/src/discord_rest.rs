use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::config::BotToken;
use crate::metrics::Metrics;
use crate::ratelimit::{sleep_interruptible, RateLimitHeaders, RateLimiter};
use crate::DAEMON_VERSION;

pub const DISCORD_MAX_MESSAGE_CHARS: usize = 2000;
pub const DISCORD_SAFE_CHUNK_CHARS: usize = 1950;
const MAX_429_RETRIES: usize = 3;

#[derive(Debug, Clone)]
pub struct RestError {
    pub status: Option<u16>,
    pub message: String,
}

impl fmt::Display for RestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.status {
            Some(code) => write!(f, "HTTP {code}: {}", self.message),
            None => write!(f, "{}", self.message),
        }
    }
}

impl std::error::Error for RestError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordUser {
    pub id: String,
    pub username: String,
    #[serde(default)]
    pub bot: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionStartLimit {
    #[serde(default = "default_remaining")]
    pub remaining: u32,
    #[serde(default)]
    pub reset_after: u64,
}

fn default_remaining() -> u32 {
    1
}

#[derive(Debug, Clone, Deserialize)]
pub struct GatewayBotInfo {
    pub url: String,
    #[serde(default)]
    pub shards: Option<u32>,
    #[serde(default)]
    pub session_start_limit: Option<SessionStartLimit>,
}

pub fn redact_secret(text: &str, token: &str) -> String {
    if token.is_empty() {
        return text.to_string();
    }
    text.replace(token, "[REDACTED]")
}

/// Split text into UTF-8 safe chunks of at most `max_chars` Unicode scalar values,
/// skipping whitespace-only chunks instead of emitting empty strings.
pub fn split_discord_message(content: &str, max_chars: usize) -> Vec<String> {
    if content.trim().is_empty() {
        return Vec::new();
    }
    if max_chars == 0 {
        return vec![content.to_string()];
    }
    let total_chars = content.chars().count();
    if total_chars <= max_chars {
        return vec![content.to_string()];
    }

    let mut chunks = Vec::new();
    let mut rest = content;
    while !rest.is_empty() {
        let rest_chars = rest.chars().count();
        if rest_chars <= max_chars {
            if !rest.trim().is_empty() {
                chunks.push(rest.to_string());
            }
            break;
        }

        let mut split_byte = rest.len();
        let mut last_newline = None;
        let mut last_space = None;
        for (count, (byte_idx, ch)) in rest.char_indices().enumerate() {
            if count == max_chars {
                split_byte = byte_idx;
                break;
            }
            if ch == '\n' {
                last_newline = Some(byte_idx + ch.len_utf8());
            } else if ch.is_whitespace() {
                last_space = Some(byte_idx + ch.len_utf8());
            }
        }

        let cut = last_newline
            .filter(|&idx| idx > split_byte / 2)
            .or_else(|| last_space.filter(|&idx| idx > split_byte / 2))
            .unwrap_or(split_byte);

        let (head, tail) = rest.split_at(cut);
        let trimmed_head = head.trim_end();
        if !trimmed_head.is_empty() {
            chunks.push(trimmed_head.to_string());
            rest = tail.trim_start_matches('\n');
        } else {
            rest = tail.trim_start();
        }
    }

    chunks
}

pub fn truncate_discord_chars(content: &str, max_chars: usize) -> String {
    if content.chars().count() <= max_chars {
        return content.to_string();
    }
    let cut = content
        .char_indices()
        .nth(max_chars)
        .map(|(idx, _)| idx)
        .unwrap_or(content.len());
    content[..cut].to_string()
}

pub struct DiscordRestClient {
    agent: ureq::Agent,
    api_base_url: String,
    token: BotToken,
    ratelimiter: Arc<RateLimiter>,
    metrics: Arc<Metrics>,
    user_agent: String,
}

impl DiscordRestClient {
    pub fn new(api_base_url: String, token: BotToken, metrics: Arc<Metrics>) -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(30))
            .timeout_write(Duration::from_secs(15))
            .build();
        Self {
            agent,
            api_base_url: api_base_url.trim_end_matches('/').to_string(),
            token,
            ratelimiter: Arc::new(RateLimiter::new()),
            metrics,
            user_agent: format!("jeo-botd (https://github.com/jeo-code, {DAEMON_VERSION})"),
        }
    }

    pub fn api_base_url(&self) -> &str {
        &self.api_base_url
    }

    fn request_json(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        auth: bool,
        stop: Option<&AtomicBool>,
    ) -> Result<Value, RestError> {
        let url = format!("{}{}", self.api_base_url, path);
        let route = RateLimiter::route_key(method, path);
        let secret = self.token.expose();

        for attempt in 0..=MAX_429_RETRIES {
            self.ratelimiter
                .acquire(&route, &self.metrics, stop)
                .map_err(|message| RestError {
                    status: None,
                    message,
                })?;

            self.metrics.rest_requests.fetch_add(1, Ordering::Relaxed);

            let mut req = self
                .agent
                .request(method, &url)
                .set("User-Agent", &self.user_agent)
                .set("Accept", "application/json");
            if auth {
                req = req.set("Authorization", &format!("Bot {secret}"));
            }

            let call_res = match body {
                Some(payload) => req.set("Content-Type", "application/json").send_json(payload),
                None => req.call(),
            };

            match call_res {
                Ok(resp) => {
                    let status = resp.status();
                    let headers = extract_headers(&resp);
                    self.ratelimiter
                        .record_response(&route, status, headers.as_ref(), &self.metrics);
                    let text = resp.into_string().unwrap_or_default();
                    if text.trim().is_empty() {
                        return Ok(Value::Null);
                    }
                    let parsed = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
                    return Ok(parsed);
                }
                Err(ureq::Error::Status(status, resp)) => {
                    let headers = extract_headers(&resp);
                    let retry_from_headers =
                        self.ratelimiter
                            .record_response(&route, status, headers.as_ref(), &self.metrics);
                    let text = resp.into_string().unwrap_or_default();
                    let safe_text = redact_secret(&text, secret);

                    if status == 429 {
                        let parsed_body = serde_json::from_str::<Value>(&text).ok();
                        let body_retry = parsed_body
                            .as_ref()
                            .and_then(|v| v.get("retry_after").and_then(Value::as_f64))
                            .filter(|v| v.is_finite() && *v >= 0.0)
                            .map(Duration::from_secs_f64);
                        let body_global = parsed_body
                            .as_ref()
                            .and_then(|v| v.get("global").and_then(Value::as_bool))
                            .unwrap_or(false);
                        self.ratelimiter
                            .record_body_rate_limit(&route, body_retry, body_global);

                        if attempt < MAX_429_RETRIES {
                            let delay = body_retry
                                .or(retry_from_headers)
                                .unwrap_or(Duration::from_secs(1))
                                .min(Duration::from_secs(60));
                            let slept = sleep_interruptible(delay, stop).map_err(|message| RestError {
                                status: Some(429),
                                message,
                            })?;
                            self.metrics
                                .rest_cooldown_ms
                                .fetch_add(slept.as_millis() as u64, Ordering::Relaxed);
                            continue;
                        }
                    }

                    let snippet: String = safe_text.chars().take(400).collect();
                    return Err(RestError {
                        status: Some(status),
                        message: snippet,
                    });
                }
                Err(ureq::Error::Transport(err)) => {
                    return Err(RestError {
                        status: None,
                        message: redact_secret(&err.to_string(), secret),
                    });
                }
            }
        }

        Err(RestError {
            status: Some(429),
            message: "exceeded maximum 429 retry attempts".to_string(),
        })
    }

    pub fn get_current_user(&self, stop: Option<&AtomicBool>) -> Result<DiscordUser, RestError> {
        let val = self.request_json("GET", "/users/@me", None, true, stop)?;
        serde_json::from_value(val).map_err(|e| RestError {
            status: None,
            message: redact_secret(&format!("invalid /users/@me response: {e}"), self.token.expose()),
        })
    }

    pub fn get_gateway_bot(&self, stop: Option<&AtomicBool>) -> Result<GatewayBotInfo, RestError> {
        let val = self.request_json("GET", "/gateway/bot", None, true, stop)?;
        serde_json::from_value(val).map_err(|e| RestError {
            status: None,
            message: redact_secret(
                &format!("invalid /gateway/bot response: {e}"),
                self.token.expose(),
            ),
        })
    }

    pub fn get_channel(
        &self,
        channel_id: &str,
        stop: Option<&AtomicBool>,
    ) -> Result<Value, RestError> {
        let path = format!("/channels/{channel_id}");
        self.request_json("GET", &path, None, true, stop)
    }

    pub fn send_message(
        &self,
        channel_id: &str,
        content: &str,
        reply_to: Option<&str>,
        allowed_mentions_none: bool,
        stop: Option<&AtomicBool>,
    ) -> Result<Vec<Value>, RestError> {
        let chunks = if content.chars().count() > DISCORD_MAX_MESSAGE_CHARS {
            split_discord_message(content, DISCORD_SAFE_CHUNK_CHARS)
        } else {
            vec![content.to_string()]
        };

        let path = format!("/channels/{channel_id}/messages");
        let mut results = Vec::with_capacity(chunks.len());
        for (idx, chunk) in chunks.iter().enumerate() {
            let mut body = json!({ "content": chunk });
            if allowed_mentions_none {
                body["allowed_mentions"] = json!({ "parse": [] });
            }
            if idx == 0 {
                if let Some(msg_id) = reply_to.filter(|s| !s.is_empty()) {
                    body["message_reference"] = json!({
                        "message_id": msg_id,
                        "fail_if_not_exists": false,
                    });
                }
            }
            let val = self.request_json("POST", &path, Some(&body), true, stop)?;
            results.push(val);
        }
        Ok(results)
    }

    pub fn edit_message(
        &self,
        channel_id: &str,
        message_id: &str,
        content: &str,
        stop: Option<&AtomicBool>,
    ) -> Result<Value, RestError> {
        let truncated = truncate_discord_chars(content, DISCORD_MAX_MESSAGE_CHARS);
        let path = format!("/channels/{channel_id}/messages/{message_id}");
        let body = json!({ "content": truncated });
        self.request_json("PATCH", &path, Some(&body), true, stop)
    }

    pub fn defer_interaction(
        &self,
        interaction_id: &str,
        interaction_token: &str,
        ephemeral: bool,
        stop: Option<&AtomicBool>,
    ) -> Result<(), RestError> {
        let path = format!("/interactions/{interaction_id}/{interaction_token}/callback");
        let mut body = json!({ "type": 5 });
        if ephemeral {
            body["data"] = json!({ "flags": 64 });
        }
        let _ = self.request_json("POST", &path, Some(&body), false, stop)?;
        Ok(())
    }

    pub fn edit_original_interaction(
        &self,
        application_id: &str,
        interaction_token: &str,
        content: &str,
        stop: Option<&AtomicBool>,
    ) -> Result<Value, RestError> {
        let truncated = truncate_discord_chars(content, DISCORD_MAX_MESSAGE_CHARS);
        let path = format!("/webhooks/{application_id}/{interaction_token}/messages/@original");
        let body = json!({
            "content": truncated,
            "allowed_mentions": { "parse": [] },
        });
        self.request_json("PATCH", &path, Some(&body), false, stop)
    }

    pub fn register_commands(
        &self,
        application_id: &str,
        guild_id: Option<&str>,
        commands: &Value,
        stop: Option<&AtomicBool>,
    ) -> Result<Value, RestError> {
        let path = match guild_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(gid) => format!("/applications/{application_id}/guilds/{gid}/commands"),
            None => format!("/applications/{application_id}/commands"),
        };
        self.request_json("PUT", &path, Some(commands), true, stop)
    }
}

struct OwnedRateLimitHeaders {
    bucket: Option<String>,
    remaining: Option<String>,
    reset_after: Option<String>,
    global: Option<String>,
    retry_after: Option<String>,
}

impl OwnedRateLimitHeaders {
    fn as_ref(&self) -> RateLimitHeaders<'_> {
        RateLimitHeaders {
            bucket: self.bucket.as_deref(),
            remaining: self.remaining.as_deref(),
            reset_after: self.reset_after.as_deref(),
            global: self.global.as_deref(),
            retry_after: self.retry_after.as_deref(),
        }
    }
}

fn extract_headers(resp: &ureq::Response) -> OwnedRateLimitHeaders {
    OwnedRateLimitHeaders {
        bucket: resp.header("x-ratelimit-bucket").map(str::to_string),
        remaining: resp.header("x-ratelimit-remaining").map(str::to_string),
        reset_after: resp.header("x-ratelimit-reset-after").map(str::to_string),
        global: resp.header("x-ratelimit-global").map(str::to_string),
        retry_after: resp.header("retry-after").map(str::to_string),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_utf8_safely_under_limit() {
        let text = "가나다라마바사 ".repeat(350);
        let chunks = split_discord_message(&text, DISCORD_SAFE_CHUNK_CHARS);
        assert!(chunks.len() >= 2);
        for chunk in &chunks {
            assert!(chunk.chars().count() <= DISCORD_SAFE_CHUNK_CHARS);
        }
    }

    #[test]
    fn redacts_token_from_errors() {
        let out = redact_secret("failed auth Bot abc123secret!", "abc123secret");
        assert!(!out.contains("abc123secret"));
        assert!(out.contains("[REDACTED]"));
    }

    #[test]
    fn split_discord_message_skips_whitespace_only_chunks() {
        assert!(split_discord_message("   \n\t  ", 5).is_empty());
        assert!(split_discord_message("   \n\n   \n   ", 4).is_empty());
        let chunks = split_discord_message("hello     \n\n     world", 8);
        assert_eq!(chunks, vec!["hello", "world"]);
        assert!(chunks.iter().all(|c| !c.trim().is_empty()));
    }
}
