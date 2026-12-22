use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tungstenite::Message;

use jeo_botd::auth::read_token_file;
use jeo_botd::discord_rest::split_discord_message;
use jeo_botd::metrics::Metrics;
use jeo_botd::process::signal_process_group;
use jeo_botd::queue::{EventHub, Priority};
use jeo_botd::server::{BotdServer, ServerConfig};
use jeo_botd::wire::{read_json_frame, write_json_frame, KIND_CMD_JSON, KIND_EVT_JSON, PROTOCOL_VERSION};

struct RecordedHttpRequest {
    method: String,
    path: String,
    body: String,
}

struct MockRestServer {
    base_url: String,
    requests: Arc<Mutex<Vec<RecordedHttpRequest>>>,
    stop: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
}

impl MockRestServer {
    fn start(ws_url: String) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();

        let requests = Arc::new(Mutex::new(Vec::new()));
        let reqs_bg = Arc::clone(&requests);
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let send_attempts = Arc::new(AtomicUsize::new(0));
        let msg_seq = Arc::new(AtomicUsize::new(100));

        let join = thread::spawn(move || {
            while !stop_bg.load(Ordering::Acquire) {
                let (mut stream, _) = match listener.accept() {
                    Ok(pair) => pair,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                        continue;
                    }
                    Err(_) => break,
                };
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let reqs = Arc::clone(&reqs_bg);
                let ws_url = ws_url.clone();
                let attempts = Arc::clone(&send_attempts);
                let msg_seq = Arc::clone(&msg_seq);

                thread::spawn(move || {
                    let Some((method, path, body)) = read_http_request(&mut stream) else {
                        return;
                    };
                    reqs.lock().unwrap().push(RecordedHttpRequest {
                        method: method.clone(),
                        path: path.clone(),
                        body,
                    });

                    let (status, extra_headers, resp_body) = match (method.as_str(), path.as_str()) {
                        ("GET", "/users/@me") => (
                            200,
                            vec![],
                            json!({ "id": "9999", "username": "jeo-test-bot", "bot": true }),
                        ),
                        ("GET", "/gateway/bot") => (
                            200,
                            vec![],
                            json!({
                                "url": ws_url,
                                "shards": 1,
                                "session_start_limit": { "total": 1000, "remaining": 999, "reset_after": 1000 }
                            }),
                        ),
                        ("POST", p) if p.starts_with("/channels/") && p.ends_with("/messages") => {
                            let n = attempts.fetch_add(1, Ordering::Relaxed);
                            if n == 0 {
                                (
                                    429,
                                    vec![
                                        ("X-RateLimit-Bucket", "bucket-send"),
                                        ("X-RateLimit-Remaining", "0"),
                                        ("X-RateLimit-Reset-After", "0.08"),
                                        ("Retry-After", "0.08"),
                                    ],
                                    json!({ "message": "You are being rate limited.", "retry_after": 0.08, "global": false }),
                                )
                            } else {
                                let id = msg_seq.fetch_add(1, Ordering::Relaxed);
                                (
                                    200,
                                    vec![
                                        ("X-RateLimit-Bucket", "bucket-send"),
                                        ("X-RateLimit-Remaining", "4"),
                                        ("X-RateLimit-Reset-After", "0.1"),
                                    ],
                                    json!({ "id": id.to_string(), "channel_id": "chan-ok" }),
                                )
                            }
                        }
                        ("PATCH", p) if p.contains("/messages/") && !p.contains("/webhooks/") => (
                            200,
                            vec![],
                            json!({ "id": "101", "edited": true }),
                        ),
                        ("POST", p) if p.starts_with("/interactions/") && p.ends_with("/callback") => {
                            (204, vec![], Value::Null)
                        }
                        ("PATCH", p) if p.starts_with("/webhooks/") && p.ends_with("/messages/@original") => {
                            (200, vec![], json!({ "id": "orig-1", "content": "done" }))
                        }
                        ("PUT", p) if p.starts_with("/applications/") && p.ends_with("/commands") => {
                            (200, vec![], json!([{ "id": "cmd-1", "name": "ask" }]))
                        }
                        _ => (404, vec![], json!({ "message": "not found", "path": path })),
                    };

                    write_http_response(&mut stream, status, &extra_headers, &resp_body);
                });
            }
        });

        Self {
            base_url: format!("http://127.0.0.1:{}", addr.port()),
            requests,
            stop,
            join: Some(join),
        }
    }
}

impl Drop for MockRestServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

fn read_http_request(stream: &mut std::net::TcpStream) -> Option<(String, String, String)> {
    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).ok()? == 0 {
        return None;
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.to_string();
    let mut content_len = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse::<usize>().unwrap_or(0);
            }
        }
    }
    let mut body_buf = vec![0u8; content_len];
    if content_len > 0 {
        reader.read_exact(&mut body_buf).ok()?;
    }
    let body = String::from_utf8_lossy(&body_buf).to_string();
    Some((method, path, body))
}

fn write_http_response(
    stream: &mut std::net::TcpStream,
    status: u16,
    extra_headers: &[(&str, &str)],
    body: &Value,
) {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        404 => "Not Found",
        429 => "Too Many Requests",
        _ => "Error",
    };
    let payload = if status == 204 {
        String::new()
    } else {
        serde_json::to_string(body).unwrap_or_default()
    };
    let mut resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        payload.len()
    );
    for (k, v) in extra_headers {
        resp.push_str(&format!("{k}: {v}\r\n"));
    }
    resp.push_str("\r\n");
    resp.push_str(&payload);
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

struct MockWsGateway {
    ws_url: String,
    identified: Arc<AtomicBool>,
    heartbeat_acks: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
}

impl MockWsGateway {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();

        let identified = Arc::new(AtomicBool::new(false));
        let id_bg = Arc::clone(&identified);
        let heartbeat_acks = Arc::new(AtomicUsize::new(0));
        let ack_bg = Arc::clone(&heartbeat_acks);
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);

        let join = thread::spawn(move || {
            let tcp = loop {
                if stop_bg.load(Ordering::Acquire) {
                    return;
                }
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => return,
                }
            };
            let _ = tcp.set_nonblocking(false);
            let _ = tcp.set_read_timeout(Some(Duration::from_millis(200)));
            let mut ws = match tungstenite::accept(tcp) {
                Ok(w) => w,
                Err(_) => return,
            };

            // Send HELLO with fast heartbeat for tests.
            let _ = ws.send(Message::Text(
                json!({ "op": 10, "d": { "heartbeat_interval": 150 } })
                    .to_string()
                    .into(),
            ));

            while !stop_bg.load(Ordering::Acquire) {
                let msg = match ws.read() {
                    Ok(m) => m,
                    Err(tungstenite::Error::Io(e))
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) =>
                    {
                        continue;
                    }
                    Err(_) => break,
                };
                if let Message::Text(text) = msg {
                    let Ok(val) = serde_json::from_str::<Value>(text.as_str()) else {
                        continue;
                    };
                    match val.get("op").and_then(Value::as_u64) {
                        Some(2) => {
                            id_bg.store(true, Ordering::Release);
                            let events = vec![
                                json!({
                                    "op": 0, "t": "READY", "s": 1,
                                    "d": {
                                        "session_id": "sess-1",
                                        "resume_gateway_url": format!("ws://127.0.0.1:{}", addr.port()),
                                        "user": { "id": "9999", "username": "jeo-test-bot" }
                                    }
                                }),
                                // Unauthorized user (must drop)
                                json!({
                                    "op": 0, "t": "MESSAGE_CREATE", "s": 2,
                                    "d": {
                                        "id": "m-unauth-user",
                                        "guild_id": "g1",
                                        "channel_id": "chan-ok",
                                        "author": { "id": "evil-user", "username": "evil", "bot": false },
                                        "content": "<@9999> hack",
                                        "mentions": [{ "id": "9999" }]
                                    }
                                }),
                                // Unauthorized channel (must drop)
                                json!({
                                    "op": 0, "t": "MESSAGE_CREATE", "s": 3,
                                    "d": {
                                        "id": "m-unauth-chan",
                                        "guild_id": "g1",
                                        "channel_id": "chan-nope",
                                        "author": { "id": "user-ok", "username": "alice", "bot": false },
                                        "content": "<@9999> wrong room",
                                        "mentions": [{ "id": "9999" }]
                                    }
                                }),
                                // Authorized message (must forward)
                                json!({
                                    "op": 0, "t": "MESSAGE_CREATE", "s": 4,
                                    "d": {
                                        "id": "m-ok",
                                        "guild_id": "g1",
                                        "channel_id": "chan-ok",
                                        "author": { "id": "user-ok", "username": "alice", "bot": false },
                                        "content": "<@9999> hello bot",
                                        "mentions": [{ "id": "9999" }],
                                        "attachments": [],
                                        "timestamp": "2026-12-22T00:00:00Z"
                                    }
                                }),
                                // Authorized slash interaction (must auto-defer + forward)
                                json!({
                                    "op": 0, "t": "INTERACTION_CREATE", "s": 5,
                                    "d": {
                                        "id": "ix-1",
                                        "application_id": "app-1",
                                        "type": 2,
                                        "token": "ix-tok-1",
                                        "guild_id": "g1",
                                        "channel_id": "chan-ok",
                                        "member": { "user": { "id": "user-ok", "username": "alice" } },
                                        "data": { "name": "ask", "options": [{ "name": "q", "value": "hi" }] }
                                    }
                                }),
                            ];
                            for ev in events {
                                let _ = ws.send(Message::Text(ev.to_string().into()));
                            }
                        }
                        Some(1) => {
                            let _ = ws.send(Message::Text(json!({ "op": 11 }).to_string().into()));
                            ack_bg.fetch_add(1, Ordering::Relaxed);
                        }
                        _ => {}
                    }
                }
            }
        });

        Self {
            ws_url: format!("ws://127.0.0.1:{}", addr.port()),
            identified,
            heartbeat_acks,
            stop,
            join: Some(join),
        }
    }
}

impl Drop for MockWsGateway {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

struct BotdClient {
    stream: UnixStream,
    events: Vec<Value>,
}

impl BotdClient {
    fn connect(sock: &PathBuf) -> Self {
        let stream = UnixStream::connect(sock).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        Self {
            stream,
            events: Vec::new(),
        }
    }

    fn call(&mut self, id: u64, method: &str, params: Value) -> Value {
        let req = json!({ "id": id, "method": method, "params": params });
        write_json_frame(&mut self.stream, KIND_CMD_JSON, &req).unwrap();
        loop {
            let frame: Value = read_json_frame(&mut self.stream, KIND_EVT_JSON)
                .unwrap()
                .expect("expected response frame");
            if frame.get("type").and_then(Value::as_str) == Some("event") {
                self.events.push(frame);
                continue;
            }
            return frame;
        }
    }

    fn wait_for_event<F>(&mut self, timeout: Duration, mut pred: F) -> Value
    where
        F: FnMut(&Value) -> bool,
    {
        if let Some(pos) = self.events.iter().position(&mut pred) {
            return self.events.remove(pos);
        }
        let deadline = Instant::now() + timeout;
        let _ = self
            .stream
            .set_read_timeout(Some(Duration::from_millis(150)));
        while Instant::now() < deadline {
            match read_json_frame::<_, Value>(&mut self.stream, KIND_EVT_JSON) {
                Ok(Some(frame)) => {
                    if pred(&frame) {
                        let _ = self.stream.set_read_timeout(Some(Duration::from_secs(5)));
                        return frame;
                    }
                    self.events.push(frame);
                }
                Ok(None) => break,
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) => {}
                Err(e) => panic!("unexpected socket error waiting for event: {e}"),
            }
        }
        let _ = self.stream.set_read_timeout(Some(Duration::from_secs(5)));
        panic!(
            "timed out waiting for event; buffered events: {:?}",
            self.events
        );
    }
}

#[test]
fn end_to_end_botd_lifecycle() {
    let dir = std::env::temp_dir().join(format!("jeo-botd-e2e-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();

    let socket_path = dir.join("botd.sock");
    let token_file = dir.join("botd.token");
    let pid_file = dir.join("botd.pid");
    let bot_token_file = dir.join("discord.tok");
    fs::write(&bot_token_file, "test-discord-bot-secret-token").unwrap();

    let ws_mock = MockWsGateway::start();
    let rest_mock = MockRestServer::start(ws_mock.ws_url.clone());

    let server = BotdServer::bind(ServerConfig {
        socket_path: socket_path.clone(),
        token_file: token_file.clone(),
        pid_file: pid_file.clone(),
        state_dir: dir.clone(),
        fleet_path: None,
    })
    .unwrap();
    let server_join = thread::spawn(move || server.run(None).unwrap());

    let token = read_token_file(&token_file).unwrap();

    // 1. Wrong token rejected.
    let mut bad_client = BotdClient::connect(&socket_path);
    let bad_resp = bad_client.call(
        1,
        "hello",
        json!({ "protocol": PROTOCOL_VERSION, "token": "wrong-token-123456" }),
    );
    assert_eq!(bad_resp["ok"], false);
    assert_eq!(bad_resp["error"]["code"], "unauthorized");
    drop(bad_client);

    // 2. Valid hello claims controller.
    let mut ctl = BotdClient::connect(&socket_path);
    let hello_resp = ctl.call(
        1,
        "hello",
        json!({
            "protocol": PROTOCOL_VERSION,
            "token": token,
            "claimController": true
        }),
    );
    assert_eq!(hello_resp["ok"], true);
    assert_eq!(hello_resp["result"]["controller"], true);

    // 3. Add and start bot against mock REST + WS gateway.
    let add_resp = ctl.call(
        2,
        "bots.add",
        json!({
            "id": "bot-1",
            "platform": "discord",
            "enabled": true,
            "tokenFile": bot_token_file.to_string_lossy(),
            "allowedUserIds": ["user-ok"],
            "allowedChannelIds": ["chan-ok"],
            "allowDm": false,
            "mentionOnly": true,
            "apiBaseUrl": rest_mock.base_url,
            "start": true
        }),
    );
    assert_eq!(add_resp["ok"], true);

    // Verify bot connected, authorized message forwarded, interaction deferred & forwarded.
    let connected = ctl.wait_for_event(Duration::from_secs(5), |ev| {
        ev["event"] == "bot.state" && ev["data"]["state"] == "connected"
    });
    assert_eq!(connected["data"]["botId"], "bot-1");

    let msg_ev = ctl.wait_for_event(Duration::from_secs(5), |ev| ev["event"] == "discord.message");
    assert_eq!(msg_ev["data"]["id"], "m-ok");
    let auth_seq = msg_ev["seq"].as_u64().unwrap();

    let ix_ev = ctl.wait_for_event(Duration::from_secs(5), |ev| ev["event"] == "discord.interaction");
    assert_eq!(ix_ev["data"]["id"], "ix-1");
    assert_eq!(ix_ev["data"]["deferred"], true);
    assert!(ix_ev["seq"].as_u64().unwrap() > auth_seq);

    // Wait briefly so at least one heartbeat ACK happens.
    let hb_deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < hb_deadline && ws_mock.heartbeat_acks.load(Ordering::Relaxed) == 0 {
        thread::sleep(Duration::from_millis(25));
    }
    assert!(ws_mock.identified.load(Ordering::Acquire));
    assert!(ws_mock.heartbeat_acks.load(Ordering::Relaxed) >= 1);

    // Verify zero unauthorized messages leaked into buffered events.
    assert!(ctl
        .events
        .iter()
        .all(|ev| !(ev["event"] == "discord.message" && ev["data"]["id"] != "m-ok")));

    // 4. Interaction reply patches @original.
    let ix_reply = ctl.call(
        3,
        "discord.interaction_reply",
        json!({
            "botId": "bot-1",
            "applicationId": "app-1",
            "token": "ix-tok-1",
            "content": "hello from slash"
        }),
    );
    assert_eq!(ix_reply["ok"], true);
    assert!(rest_mock
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| r.method == "POST" && r.path == "/interactions/ix-1/ix-tok-1/callback" && r.body.contains("\"type\":5")));
    assert!(rest_mock
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| {
            r.method == "PATCH"
                && r.path == "/webhooks/app-1/ix-tok-1/messages/@original"
                && serde_json::from_str::<Value>(&r.body)
                    .ok()
                    .and_then(|v| v.pointer("/allowed_mentions/parse").cloned())
                    == Some(json!([]))
        }));

    // 5. HTTP 429 retry honored and counted, and default discord.send disables allowed_mentions.
    let send_resp = ctl.call(
        4,
        "discord.send",
        json!({
            "botId": "bot-1",
            "channelId": "chan-ok",
            "content": "rate limited test"
        }),
    );
    assert_eq!(send_resp["ok"], true, "send_resp={send_resp}");
    assert_eq!(send_resp["result"]["chunks"], 1);
    assert!(rest_mock
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| {
            r.method == "POST"
                && r.path == "/channels/chan-ok/messages"
                && r.body.contains("rate limited test")
                && serde_json::from_str::<Value>(&r.body)
                    .ok()
                    .and_then(|v| v.pointer("/allowed_mentions/parse").cloned())
                    == Some(json!([]))
        }));

    // 6. Rapid discord.progress updates coalesce into a single REST send.
    let sends_before_progress = rest_mock
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.method == "POST" && r.path == "/channels/chan-ok/messages")
        .count();
    for i in 1..=3 {
        let pr = ctl.call(
            10 + i,
            "discord.progress",
            json!({
                "botId": "bot-1",
                "channelId": "chan-ok",
                "conversationKey": "conv-progress",
                "content": format!("step {i}")
            }),
        );
        assert_eq!(pr["ok"], true);
    }
    thread::sleep(Duration::from_millis(300));
    let progress_sends: Vec<String> = rest_mock
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.method == "POST" && r.path == "/channels/chan-ok/messages")
        .skip(sends_before_progress)
        .map(|r| r.body.clone())
        .collect();
    assert_eq!(progress_sends.len(), 1, "expected 1 coalesced progress send, got {progress_sends:?}");
    assert!(progress_sends[0].contains("step 3"));

    // 6b. discord.progress cancel: true suppresses buffered send.
    let sends_before_cancel = rest_mock
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.method == "POST" && r.path == "/channels/chan-ok/messages")
        .count();
    let queued = ctl.call(
        15,
        "discord.progress",
        json!({
            "botId": "bot-1",
            "channelId": "chan-ok",
            "conversationKey": "conv-cancel",
            "content": "should never send"
        }),
    );
    assert_eq!(queued["ok"], true);
    let cancelled = ctl.call(
        16,
        "discord.progress",
        json!({
            "conversationKey": "conv-cancel",
            "cancel": true
        }),
    );
    assert_eq!(cancelled["ok"], true);
    assert_eq!(cancelled["result"]["cancelled"], true);
    assert_eq!(cancelled["result"]["queued"], false);
    thread::sleep(Duration::from_millis(250));
    let sends_after_cancel = rest_mock
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter(|r| r.method == "POST" && r.path == "/channels/chan-ok/messages")
        .count();
    assert_eq!(sends_after_cancel, sends_before_cancel);

    // 7. Metrics verify allowlist drops, heartbeats, 429 count, and exact progress drops (no echo double-count).
    let metrics_resp = ctl.call(20, "metrics", json!({}));
    assert_eq!(metrics_resp["ok"], true);
    let m = &metrics_resp["result"];
    assert!(m["eventsDroppedAllowlist"].as_u64().unwrap() >= 2, "metrics={m}");
    assert!(m["rest429s"].as_u64().unwrap() >= 1, "metrics={m}");
    assert!(m["wsHeartbeatsSent"].as_u64().unwrap() >= 1, "metrics={m}");
    assert!(m["wsHeartbeatAcks"].as_u64().unwrap() >= 1, "metrics={m}");
    assert_eq!(m["queueDropsProgress"].as_u64().unwrap(), 2, "metrics={m}");

    // 8. Worker spawn + stop kills real child and emits worker.exit (Control priority).
    let spawn_resp = ctl.call(
        21,
        "worker.spawn",
        json!({
            "id": "sleeper",
            "botId": "bot-1",
            "command": ["sh", "-c", "sleep 30"]
        }),
    );
    assert_eq!(spawn_resp["ok"], true, "spawn={spawn_resp}");
    let stop_resp = ctl.call(22, "worker.stop", json!({ "id": "sleeper", "graceMs": 200 }));
    assert_eq!(stop_resp["ok"], true, "stop={stop_resp}");
    assert_eq!(stop_resp["result"]["state"], "exited");
    let exit_ev = ctl.wait_for_event(Duration::from_secs(3), |ev| {
        ev["event"] == "worker.exit" && ev["data"]["id"] == "sleeper"
    });
    assert_eq!(exit_ev["priority"], "control");

    // 9. Fenced handover evicts old controller and replays missed events.
    let prep = ctl.call(23, "handover.prepare", json!({}));
    assert_eq!(prep["ok"], true);
    let handover_id = prep["result"]["handoverId"].as_str().unwrap().to_string();

    // Emit an event during the fenced handover window (via worker spawn/exit).
    let _ = ctl.call(
        24,
        "worker.spawn",
        json!({ "id": "quick", "command": ["sh", "-c", "exit 0"] }),
    );
    thread::sleep(Duration::from_millis(150));

    let mut ctl2 = BotdClient::connect(&socket_path);
    let claim2 = ctl2.call(
        1,
        "hello",
        json!({
            "protocol": PROTOCOL_VERSION,
            "token": token,
            "claimController": true,
            "handoverId": handover_id,
            "resumeSeq": auth_seq
        }),
    );
    assert_eq!(claim2["ok"], true, "claim2={claim2}");
    assert!(claim2["result"]["replayedCount"].as_u64().unwrap() >= 1);

    let replayed_ix = ctl2.wait_for_event(Duration::from_secs(2), |ev| {
        ev["event"] == "discord.interaction" && ev["data"]["id"] == "ix-1"
    });
    assert!(replayed_ix["seq"].as_u64().unwrap() > auth_seq);
    let replayed_quick = ctl2.wait_for_event(Duration::from_secs(2), |ev| {
        ev["event"] == "worker.exit" && ev["data"]["id"] == "quick"
    });
    assert_eq!(replayed_quick["data"]["exitCode"], 0);

    let evicted = ctl.wait_for_event(Duration::from_secs(2), |ev| ev["event"] == "controller.evicted");
    assert_eq!(evicted["event"], "controller.evicted");

    // 10. Graceful shutdown cleans up socket & PID file.
    let shut = ctl2.call(2, "shutdown", json!({}));
    assert_eq!(shut["ok"], true);
    drop(ctl);
    drop(ctl2);

    server_join.join().unwrap();
    assert!(!socket_path.exists(), "socket file should be removed on shutdown");
    assert!(!pid_file.exists(), "pid file should be removed on shutdown");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn thread_create_routing_mention_strip_restart_and_disconnect_no_loss() {
    let dir = std::env::temp_dir().join(format!("jeo-botd-p1-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();

    let socket_path = dir.join("botd.sock");
    let token_file = dir.join("botd.token");
    let pid_file = dir.join("botd.pid");
    let bot_token_file = dir.join("discord.tok");
    fs::write(&bot_token_file, "test-discord-bot-secret-token").unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let gw_port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let send_live_after_disconnect = Arc::new(AtomicBool::new(false));
    let send_trigger = Arc::clone(&send_live_after_disconnect);
    let gw_stop = Arc::new(AtomicBool::new(false));
    let gw_stop_bg = Arc::clone(&gw_stop);

    let gw_join = thread::spawn(move || {
        while !gw_stop_bg.load(Ordering::Acquire) {
            let tcp = match listener.accept() {
                Ok((s, _)) => s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                    continue;
                }
                Err(_) => break,
            };
            let _ = tcp.set_nonblocking(false);
            let _ = tcp.set_read_timeout(Some(Duration::from_millis(150)));
            let Ok(mut ws) = tungstenite::accept(tcp) else {
                continue;
            };
            let _ = ws.send(Message::Text(
                json!({ "op": 10, "d": { "heartbeat_interval": 15000 } })
                    .to_string()
                    .into(),
            ));
            let mut sent_live = false;
            while !gw_stop_bg.load(Ordering::Acquire) {
                if !sent_live && send_trigger.load(Ordering::Acquire) {
                    sent_live = true;
                    let _ = ws.send(Message::Text(
                        json!({
                            "op": 0, "t": "MESSAGE_CREATE", "s": 10,
                            "d": {
                                "id": "m-after-disc",
                                "type": 0,
                                "guild_id": "g1",
                                "channel_id": "thread-1",
                                "author": { "id": "user-ok", "username": "alice", "bot": false },
                                "content": "<@!9999> survived disconnect",
                                "mentions": [{ "id": "9999" }]
                            }
                        })
                        .to_string()
                        .into(),
                    ));
                }
                match ws.read() {
                    Ok(Message::Text(text)) => {
                        let Ok(val) = serde_json::from_str::<Value>(text.as_str()) else {
                            continue;
                        };
                        if val.get("op").and_then(Value::as_u64) == Some(2) {
                            let events = vec![
                                json!({
                                    "op": 0, "t": "READY", "s": 1,
                                    "d": {
                                        "session_id": "sess-p1",
                                        "resume_gateway_url": format!("ws://127.0.0.1:{gw_port}"),
                                        "user": { "id": "9999", "username": "jeo-test-bot" }
                                    }
                                }),
                                json!({
                                    "op": 0, "t": "THREAD_CREATE", "s": 2,
                                    "d": { "id": "thread-1", "parent_id": "chan-parent" }
                                }),
                                // System message (type 7) must be ignored.
                                json!({
                                    "op": 0, "t": "MESSAGE_CREATE", "s": 3,
                                    "d": {
                                        "id": "m-system",
                                        "type": 7,
                                        "guild_id": "g1",
                                        "channel_id": "chan-parent",
                                        "author": { "id": "user-ok", "username": "alice", "bot": false },
                                        "content": "<@9999> joined",
                                        "mentions": [{ "id": "9999" }]
                                    }
                                }),
                                // Thread message without parent_id must route via THREAD_CREATE cache.
                                json!({
                                    "op": 0, "t": "MESSAGE_CREATE", "s": 4,
                                    "d": {
                                        "id": "m-thread",
                                        "type": 0,
                                        "guild_id": "g1",
                                        "channel_id": "thread-1",
                                        "author": { "id": "user-ok", "username": "alice", "bot": false },
                                        "content": "<@9999> inside thread",
                                        "mentions": [{ "id": "9999" }]
                                    }
                                }),
                                // Interaction with resolved attachments must forward them.
                                json!({
                                    "op": 0, "t": "INTERACTION_CREATE", "s": 5,
                                    "d": {
                                        "id": "ix-att",
                                        "application_id": "app-1",
                                        "type": 2,
                                        "token": "ix-tok-att",
                                        "guild_id": "g1",
                                        "channel_id": "thread-1",
                                        "member": { "user": { "id": "user-ok", "username": "alice" } },
                                        "data": {
                                            "name": "ask",
                                            "options": [],
                                            "resolved": {
                                                "attachments": {
                                                    "att-1": { "id": "att-1", "filename": "spec.txt" }
                                                }
                                            }
                                        }
                                    }
                                }),
                            ];
                            for ev in events {
                                let _ = ws.send(Message::Text(ev.to_string().into()));
                            }
                        }
                    }
                    Err(tungstenite::Error::Io(e))
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                        ) => {}
                    _ => break,
                }
            }
        }
    });

    let rest_mock = MockRestServer::start(format!("ws://127.0.0.1:{gw_port}"));
    let server = BotdServer::bind(ServerConfig {
        socket_path: socket_path.clone(),
        token_file: token_file.clone(),
        pid_file: pid_file.clone(),
        state_dir: dir.clone(),
        fleet_path: None,
    })
    .unwrap();
    let server_join = thread::spawn(move || server.run(None).unwrap());
    let token = read_token_file(&token_file).unwrap();

    // 1. Connect controller 1 and add bot with allowlisted parent channel only.
    let mut ctl1 = BotdClient::connect(&socket_path);
    assert_eq!(
        ctl1.call(
            1,
            "hello",
            json!({ "protocol": PROTOCOL_VERSION, "token": token, "claimController": true })
        )["ok"],
        true
    );
    let bot_cfg = json!({
        "id": "bot-thread",
        "platform": "discord",
        "enabled": true,
        "tokenFile": bot_token_file.to_string_lossy(),
        "allowedUserIds": ["user-ok"],
        "allowedChannelIds": ["chan-parent"],
        "allowDm": false,
        "mentionOnly": true,
        "apiBaseUrl": rest_mock.base_url,
        "start": true
    });
    assert_eq!(ctl1.call(2, "bots.add", bot_cfg.clone())["ok"], true);

    let thread_msg = ctl1.wait_for_event(Duration::from_secs(5), |ev| {
        ev["event"] == "discord.message" && ev["data"]["id"] == "m-thread"
    });
    assert_eq!(thread_msg["data"]["parentChannelId"], "chan-parent");
    assert_eq!(thread_msg["data"]["threadId"], "thread-1");
    assert_eq!(thread_msg["data"]["content"], "inside thread");
    assert!(ctl1
        .events
        .iter()
        .all(|ev| !(ev["event"] == "discord.message" && ev["data"]["id"] == "m-system")));

    let ix_ev = ctl1.wait_for_event(Duration::from_secs(5), |ev| {
        ev["event"] == "discord.interaction" && ev["data"]["id"] == "ix-att"
    });
    assert_eq!(ix_ev["data"]["parentChannelId"], "chan-parent");
    assert_eq!(
        ix_ev["data"]["resolvedAttachments"]["att-1"]["filename"],
        "spec.txt"
    );

    // 2. Disconnect controller 1, then immediately emit a live event; controller 2 must receive it.
    drop(ctl1);
    thread::sleep(Duration::from_millis(120));
    send_live_after_disconnect.store(true, Ordering::Release);
    thread::sleep(Duration::from_millis(120));

    let mut ctl2 = BotdClient::connect(&socket_path);
    assert_eq!(
        ctl2.call(
            1,
            "hello",
            json!({ "protocol": PROTOCOL_VERSION, "token": token, "claimController": true })
        )["ok"],
        true
    );
    let survived = ctl2.wait_for_event(Duration::from_secs(5), |ev| {
        ev["event"] == "discord.message" && ev["data"]["id"] == "m-after-disc"
    });
    assert_eq!(survived["data"]["content"], "survived disconnect");

    // 3. Updating an already-running bot via bots.add stops + restarts it cleanly.
    let updated = ctl2.call(2, "bots.add", bot_cfg);
    assert_eq!(updated["ok"], true, "updated={updated}");
    assert_eq!(updated["result"]["started"], true);

    assert_eq!(ctl2.call(3, "shutdown", json!({}))["ok"], true);
    drop(ctl2);
    gw_stop.store(true, Ordering::Release);
    let _ = gw_join.join();
    server_join.join().unwrap();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn unit_helpers_pgid_validation_and_message_split_and_stale_fresh_attach() {
    assert!(signal_process_group(1, libc::SIGTERM).is_err());
    assert!(signal_process_group((i32::MAX as u32) + 1, libc::SIGTERM).is_err());

    let chunks = split_discord_message("alpha   \n\n   beta", 7);
    assert_eq!(chunks, vec!["alpha", "beta"]);
    assert!(split_discord_message("   \n  ", 5).is_empty());

    let hub = EventHub::new();
    let metrics = Metrics::new();
    hub.push("recent", Priority::Event, json!({}), None, &metrics);
    let claim = hub.claim_controller(None, None).unwrap();
    assert!(claim.controller_gen >= 1);
}
