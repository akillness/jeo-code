use std::env;
use std::io;
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use jeo_botd::auth::{ignore_sigpipe, read_token_file};
use jeo_botd::config::expand_tilde;
use jeo_botd::server::{BotdServer, ServerConfig};
use jeo_botd::wire::{read_json_frame, write_json_frame, KIND_CMD_JSON, KIND_EVT_JSON, PROTOCOL_VERSION};
use jeo_botd::DAEMON_VERSION;

static SIGNAL_STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_shutdown_signal(_sig: libc::c_int) {
    SIGNAL_STOP.store(true, Ordering::Relaxed);
}

fn install_signal_handlers() {
    // SAFETY: `handle_shutdown_signal` only performs an atomic store, which is
    // async-signal-safe, and SIGTERM/SIGINT are standard catchable signals.
    unsafe {
        libc::signal(
            libc::SIGTERM,
            handle_shutdown_signal as *const () as libc::sighandler_t,
        );
        libc::signal(
            libc::SIGINT,
            handle_shutdown_signal as *const () as libc::sighandler_t,
        );
    }
}

fn default_state_dir() -> PathBuf {
    if let Ok(custom) = env::var("JEO_BOT_HOME") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return expand_tilde(trimmed);
        }
    }
    if let Ok(home) = env::var("HOME") {
        PathBuf::from(home).join(".jeo").join("bot")
    } else {
        env::temp_dir().join("jeo-bot")
    }
}

struct CliArgs {
    socket: PathBuf,
    token_file: PathBuf,
    pid_file: PathBuf,
    state_dir: PathBuf,
    fleet: Option<PathBuf>,
    version: bool,
    health_check: bool,
}

fn parse_args() -> Result<CliArgs, String> {
    let mut state_dir = default_state_dir();
    let mut socket: Option<PathBuf> = None;
    let mut token_file: Option<PathBuf> = None;
    let mut pid_file: Option<PathBuf> = None;
    let mut fleet: Option<PathBuf> = None;
    let mut version = false;
    let mut health_check = false;

    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--socket" => {
                socket = Some(PathBuf::from(
                    args.next().ok_or("--socket requires a path")?,
                ));
            }
            "--token-file" => {
                token_file = Some(PathBuf::from(
                    args.next().ok_or("--token-file requires a path")?,
                ));
            }
            "--pid-file" => {
                pid_file = Some(PathBuf::from(
                    args.next().ok_or("--pid-file requires a path")?,
                ));
            }
            "--state-dir" => {
                state_dir = PathBuf::from(args.next().ok_or("--state-dir requires a path")?);
            }
            "--fleet" => {
                fleet = Some(PathBuf::from(
                    args.next().ok_or("--fleet requires a path")?,
                ));
            }
            "--version" | "-V" => {
                version = true;
            }
            "--health-check" => {
                health_check = true;
            }
            "--help" | "-h" => {
                println!(
                    "jeo-botd {DAEMON_VERSION} ({PROTOCOL_VERSION})\n\
                     Options:\n\
                       --state-dir <path>\n\
                       --socket <path>\n\
                       --token-file <path>\n\
                       --pid-file <path>\n\
                       --fleet <path>\n\
                       --health-check\n\
                       --version"
                );
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    let socket = socket.unwrap_or_else(|| state_dir.join("botd.sock"));
    let token_file = token_file.unwrap_or_else(|| state_dir.join("botd.token"));
    let pid_file = pid_file.unwrap_or_else(|| state_dir.join("botd.pid"));

    Ok(CliArgs {
        socket,
        token_file,
        pid_file,
        state_dir,
        fleet,
        version,
        health_check,
    })
}

fn run_health_check(args: &CliArgs) -> io::Result<()> {
    let token = read_token_file(&args.token_file)?;
    let mut stream = UnixStream::connect(&args.socket)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;

    let hello = json!({
        "id": 1,
        "method": "hello",
        "params": {
            "protocol": PROTOCOL_VERSION,
            "token": token,
            "claimController": false,
        }
    });
    write_json_frame(&mut stream, KIND_CMD_JSON, &hello)?;
    let hello_resp: Value = read_json_frame(&mut stream, KIND_EVT_JSON)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "no hello response"))?;
    if hello_resp.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("hello failed: {hello_resp}"),
        ));
    }

    let status_req = json!({
        "id": 2,
        "method": "status",
        "params": {}
    });
    write_json_frame(&mut stream, KIND_CMD_JSON, &status_req)?;
    let status_resp: Value = read_json_frame(&mut stream, KIND_EVT_JSON)?
        .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "no status response"))?;
    if status_resp.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(io::Error::other(format!("status failed: {status_resp}")));
    }

    println!(
        "{}",
        serde_json::to_string_pretty(&status_resp["result"]).unwrap_or_default()
    );
    Ok(())
}

fn main() {
    ignore_sigpipe();
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("jeo-botd error: {e}");
            std::process::exit(2);
        }
    };

    if args.version {
        println!("jeo-botd {DAEMON_VERSION} (protocol {PROTOCOL_VERSION})");
        return;
    }

    if args.health_check {
        if let Err(e) = run_health_check(&args) {
            eprintln!("health-check failed: {e}");
            std::process::exit(1);
        }
        return;
    }

    install_signal_handlers();

    let server = match BotdServer::bind(ServerConfig {
        socket_path: args.socket,
        token_file: args.token_file,
        pid_file: args.pid_file,
        state_dir: args.state_dir,
        fleet_path: args.fleet,
    }) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("jeo-botd failed to start: {e}");
            std::process::exit(1);
        }
    };

    let stop_bridge = Arc::new(AtomicBool::new(false));
    let bridge_clone = Arc::clone(&stop_bridge);
    let server_shutdown = server.shutdown_handle();
    let _ = std::thread::Builder::new()
        .name("sig-watcher".to_string())
        .spawn(move || {
            while !server_shutdown.load(Ordering::Acquire) {
                if SIGNAL_STOP.load(Ordering::Relaxed) {
                    bridge_clone.store(true, Ordering::Release);
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });

    if let Err(e) = server.run(Some(stop_bridge)) {
        eprintln!("jeo-botd runtime error: {e}");
        std::process::exit(1);
    }
}
