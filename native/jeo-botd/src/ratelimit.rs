use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::metrics::Metrics;

pub const MAX_COOLDOWN: Duration = Duration::from_secs(60);
pub const MAX_BUCKETS: usize = 1024;

#[derive(Debug, Clone)]
struct BucketState {
    remaining: u32,
    reset_at: Instant,
}

struct RateLimiterInner {
    global_reset_at: Option<Instant>,
    route_to_bucket: HashMap<String, String>,
    buckets: HashMap<String, BucketState>,
}

pub struct RateLimiter {
    inner: Mutex<RateLimiterInner>,
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

pub struct RateLimitHeaders<'a> {
    pub bucket: Option<&'a str>,
    pub remaining: Option<&'a str>,
    pub reset_after: Option<&'a str>,
    pub global: Option<&'a str>,
    pub retry_after: Option<&'a str>,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(RateLimiterInner {
                global_reset_at: None,
                route_to_bucket: HashMap::new(),
                buckets: HashMap::new(),
            }),
        }
    }

    /// Derive a Discord-style major-parameter route key.
    pub fn route_key(method: &str, path: &str) -> String {
        let trimmed = path.split('?').next().unwrap_or(path);
        let segs: Vec<&str> = trimmed.split('/').filter(|s| !s.is_empty()).collect();
        let mut normalized = Vec::with_capacity(segs.len());
        let mut i = 0;
        while i < segs.len() {
            let seg = segs[i];
            normalized.push(seg);
            match seg {
                "channels" | "guilds" | "webhooks" => {
                    if let Some(id) = segs.get(i + 1) {
                        normalized.push(id);
                        i += 1;
                    }
                    // Collapse webhook/interaction token segment after webhook id.
                    if seg == "webhooks" && segs.get(i + 1).is_some() {
                        normalized.push(":token");
                        i += 1;
                    }
                }
                "messages" | "interactions" | "applications" => {
                    if let Some(next) = segs.get(i + 1) {
                        if seg == "messages" && *next == "@original" {
                            normalized.push(*next);
                        } else {
                            normalized.push(":id");
                        }
                        i += 1;
                    }
                    if seg == "interactions" && segs.get(i + 1).is_some() {
                        normalized.push(":token");
                        i += 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        format!("{method} /{}", normalized.join("/"))
    }

    /// Wait boundedly until global and per-route buckets allow a request.
    pub fn acquire(
        &self,
        route: &str,
        metrics: &Metrics,
        stop: Option<&AtomicBool>,
    ) -> Result<(), String> {
        loop {
            let wait = {
                let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                let now = Instant::now();
                let mut wait = Duration::ZERO;
                if let Some(global_at) = inner.global_reset_at {
                    if global_at > now {
                        wait = wait.max(global_at - now);
                    }
                }
                if let Some(bucket_id) = inner.route_to_bucket.get(route) {
                    if let Some(state) = inner.buckets.get(bucket_id) {
                        if state.remaining == 0 && state.reset_at > now {
                            wait = wait.max(state.reset_at - now);
                        }
                    }
                }
                wait
            };

            if wait.is_zero() {
                return Ok(());
            }

            let bounded = wait.min(MAX_COOLDOWN);
            let slept = sleep_interruptible(bounded, stop)?;
            metrics
                .rest_cooldown_ms
                .fetch_add(slept.as_millis() as u64, Ordering::Relaxed);
        }
    }

    /// Update rate-limit state from HTTP response headers.
    /// Returns `Some(retry_delay)` when `status == 429`.
    pub fn record_response(
        &self,
        route: &str,
        status: u16,
        headers: RateLimitHeaders<'_>,
        metrics: &Metrics,
    ) -> Option<Duration> {
        let now = Instant::now();
        let reset_after = headers
            .reset_after
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(Duration::from_secs_f64);
        let retry_after = headers
            .retry_after
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(Duration::from_secs_f64);
        let is_global = headers
            .global
            .is_some_and(|v| v.trim().eq_ignore_ascii_case("true"));
        let remaining = headers
            .remaining
            .and_then(|v| v.trim().parse::<u32>().ok());

        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());

        if let Some(bucket) = headers.bucket.map(str::trim).filter(|s| !s.is_empty()) {
            inner
                .route_to_bucket
                .insert(route.to_string(), bucket.to_string());
            if let Some(rem) = remaining {
                let reset_at = now + reset_after.or(retry_after).unwrap_or(Duration::ZERO).min(MAX_COOLDOWN);
                inner.buckets.insert(
                    bucket.to_string(),
                    BucketState {
                        remaining: rem,
                        reset_at,
                    },
                );
            } else if status == 429 {
                let delay = retry_after.or(reset_after).unwrap_or(Duration::from_secs(1)).min(MAX_COOLDOWN);
                inner.buckets.insert(
                    bucket.to_string(),
                    BucketState {
                        remaining: 0,
                        reset_at: now + delay,
                    },
                );
            }
        }

        if status == 429 {
            metrics.rest_429s.fetch_add(1, Ordering::Relaxed);
            let delay = retry_after
                .or(reset_after)
                .unwrap_or(Duration::from_secs(1))
                .min(MAX_COOLDOWN);
            if is_global {
                let candidate = now + delay;
                inner.global_reset_at = Some(
                    inner
                        .global_reset_at
                        .map_or(candidate, |prev| prev.max(candidate)),
                );
            } else if let Some(bucket_id) = inner.route_to_bucket.get(route).cloned() {
                inner.buckets.insert(
                    bucket_id,
                    BucketState {
                        remaining: 0,
                        reset_at: now + delay,
                    },
                );
            } else {
                // Track an anonymous per-route bucket so the next caller honors cooldown.
                let anon = format!("route:{route}");
                inner.route_to_bucket.insert(route.to_string(), anon.clone());
                inner.buckets.insert(
                    anon,
                    BucketState {
                        remaining: 0,
                        reset_at: now + delay,
                    },
                );
            }
            prune_expired_and_cap(&mut inner, now);
            return Some(delay);
        }

        if is_global {
            if let Some(delay) = retry_after.or(reset_after) {
                let candidate = now + delay.min(MAX_COOLDOWN);
                inner.global_reset_at = Some(
                    inner
                        .global_reset_at
                        .map_or(candidate, |prev| prev.max(candidate)),
                );
            }
        }

        prune_expired_and_cap(&mut inner, now);
        None
    }

    /// Feed JSON body `retry_after` and `global` fields from a 429 response into
    /// shared rate-limit state so concurrent callers honor the cooldown.
    pub fn record_body_rate_limit(
        &self,
        route: &str,
        retry_after: Option<Duration>,
        is_global: bool,
    ) {
        let Some(delay) = retry_after.map(|d| d.min(MAX_COOLDOWN)) else {
            return;
        };
        let now = Instant::now();
        let candidate = now + delay;
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if is_global {
            inner.global_reset_at = Some(
                inner
                    .global_reset_at
                    .map_or(candidate, |prev| prev.max(candidate)),
            );
        } else {
            let bucket_id = inner
                .route_to_bucket
                .get(route)
                .cloned()
                .unwrap_or_else(|| {
                    let anon = format!("route:{route}");
                    inner.route_to_bucket.insert(route.to_string(), anon.clone());
                    anon
                });
            let next_reset = inner
                .buckets
                .get(&bucket_id)
                .map_or(candidate, |prev| prev.reset_at.max(candidate));
            inner.buckets.insert(
                bucket_id,
                BucketState {
                    remaining: 0,
                    reset_at: next_reset,
                },
            );
        }
        prune_expired_and_cap(&mut inner, now);
    }
}

fn prune_expired_and_cap(inner: &mut RateLimiterInner, now: Instant) {
    inner.buckets.retain(|_, state| state.reset_at > now);
    inner
        .route_to_bucket
        .retain(|_, bucket_id| inner.buckets.contains_key(bucket_id));

    while inner.buckets.len() > MAX_BUCKETS {
        let earliest = inner
            .buckets
            .iter()
            .min_by_key(|(_, st)| st.reset_at)
            .map(|(k, _)| k.clone());
        let Some(bucket_id) = earliest else {
            break;
        };
        inner.buckets.remove(&bucket_id);
        inner.route_to_bucket.retain(|_, b| b != &bucket_id);
    }

    while inner.route_to_bucket.len() > MAX_BUCKETS {
        let Some(route_key) = inner.route_to_bucket.keys().next().cloned() else {
            break;
        };
        inner.route_to_bucket.remove(&route_key);
    }
}

pub fn sleep_interruptible(duration: Duration, stop: Option<&AtomicBool>) -> Result<Duration, String> {
    let start = Instant::now();
    let deadline = start + duration;
    loop {
        if stop.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return Err("interrupted by shutdown".to_string());
        }
        let now = Instant::now();
        if now >= deadline {
            return Ok(now - start);
        }
        let remaining = deadline - now;
        std::thread::sleep(remaining.min(Duration::from_millis(50)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn honors_bucket_and_429_retry_after() {
        let rl = RateLimiter::new();
        let metrics = Metrics::new();
        let route = RateLimiter::route_key("POST", "/channels/123/messages");

        let delay = rl.record_response(
            &route,
            429,
            RateLimitHeaders {
                bucket: Some("b-msg"),
                remaining: Some("0"),
                reset_after: Some("0.08"),
                global: None,
                retry_after: Some("0.08"),
            },
            &metrics,
        );
        assert!(delay.is_some());
        assert_eq!(metrics.rest_429s.load(Ordering::Relaxed), 1);

        let started = Instant::now();
        rl.acquire(&route, &metrics, None).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(60));
        assert!(metrics.rest_cooldown_ms.load(Ordering::Relaxed) >= 50);
    }

    #[test]
    fn route_key_normalizes_major_params() {
        assert_eq!(
            RateLimiter::route_key("PATCH", "/channels/123/messages/999"),
            "PATCH /channels/123/messages/:id"
        );
        assert_eq!(
            RateLimiter::route_key("POST", "/interactions/111/secret/callback"),
            "POST /interactions/:id/:token/callback"
        );
        assert_eq!(
            RateLimiter::route_key("PATCH", "/webhooks/111/secret/messages/@original"),
            "PATCH /webhooks/111/:token/messages/@original"
        );
    }

    #[test]
    fn prunes_and_caps_buckets_at_max_and_records_body_global_limit() {
        let rl = RateLimiter::new();
        let metrics = Metrics::new();

        for i in 0..(MAX_BUCKETS + 128) {
            let route = format!("POST /channels/{i}/messages");
            rl.record_response(
                &route,
                200,
                RateLimitHeaders {
                    bucket: Some(&format!("b-{i}")),
                    remaining: Some("1"),
                    reset_after: Some("10"),
                    global: None,
                    retry_after: None,
                },
                &metrics,
            );
        }
        {
            let inner = rl.inner.lock().unwrap();
            assert!(inner.buckets.len() <= MAX_BUCKETS);
            assert!(inner.route_to_bucket.len() <= MAX_BUCKETS);
        }

        rl.record_body_rate_limit("POST /channels/999/messages", Some(Duration::from_millis(60)), true);
        let started = Instant::now();
        rl.acquire("GET /users/@me", &metrics, None).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(45));
    }
}
