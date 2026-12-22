use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PidRecord {
    pub pid: u32,
    pub start_identity: Option<String>,
    pub socket: String,
    pub token_file: String,
    pub protocol: String,
    pub version: String,
    pub started_at_ms: u64,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn ignore_sigpipe() {
    // SAFETY: Setting SIGPIPE to SIG_IGN is async-signal-safe and prevents
    // abrupt process termination when writing to a disconnected Unix socket.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
}

/// Create missing directories in `dir` with mode `0o700`, leaving existing
/// ancestor directories untouched (so shared paths like `/tmp` are never chmod'd).
/// If `dir` itself already exists and is not a system/temp root, tighten its
/// permissions to `0o700`.
pub fn create_private_dir_all(dir: &Path) -> io::Result<()> {
    let mut cur = PathBuf::new();
    for comp in dir.components() {
        match comp {
            Component::RootDir => cur.push(comp.as_os_str()),
            Component::Prefix(p) => cur.push(p.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => cur.push(".."),
            Component::Normal(part) => {
                cur.push(part);
                if !cur.exists() {
                    match fs::create_dir(&cur) {
                        Ok(()) => {
                            let perms = fs::Permissions::from_mode(0o700);
                            fs::set_permissions(&cur, perms)?;
                        }
                        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                        Err(e) => return Err(e),
                    }
                }
            }
        }
    }
    if dir.exists() && !is_shared_temp_or_root(dir) {
        let perms = fs::Permissions::from_mode(0o700);
        fs::set_permissions(dir, perms)?;
    }
    Ok(())
}

fn is_shared_temp_or_root(path: &Path) -> bool {
    const SYSTEM_DIRS: &[&str] = &["/", "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"];
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    if let Some(s) = canonical.to_str() {
        if SYSTEM_DIRS.contains(&s) {
            return true;
        }
    }
    let sys_temp = std::env::temp_dir();
    let canonical_temp = fs::canonicalize(&sys_temp).unwrap_or(sys_temp);
    canonical == canonical_temp
}

pub fn generate_random_bytes<const N: usize>() -> io::Result<[u8; N]> {
    let mut buf = [0u8; N];
    let mut f = File::open("/dev/urandom")?;
    f.read_exact(&mut buf)?;
    Ok(buf)
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn generate_hex_token(num_bytes: usize) -> io::Result<String> {
    let mut buf = vec![0u8; num_bytes];
    let mut f = File::open("/dev/urandom")?;
    f.read_exact(&mut buf)?;
    Ok(hex_encode(&buf))
}

/// Atomically write `content` to `path` with mode `0o600` via a sibling temp file + rename.
pub fn write_file_atomic_private(path: &Path, content: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            create_private_dir_all(parent)?;
        }
    }

    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("jeo-botd");
    let tmp_name = format!("{file_name}.tmp.{pid}.{seq}");
    let tmp_path = match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(tmp_name),
        _ => PathBuf::from(tmp_name),
    };

    let write_res = (|| -> io::Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)?;
        f.write_all(content)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp_path, path)?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

/// Ensure a token file exists with `0o600` permissions and contains at least 16 bytes.
pub fn ensure_token_file(path: &Path) -> io::Result<String> {
    if path.exists() {
        let token = fs::read_to_string(path)?;
        let trimmed = token.trim().to_string();
        if trimmed.len() < 16 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "token file contents must be at least 16 bytes",
            ));
        }
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        return Ok(trimmed);
    }

    let token = generate_hex_token(32)?;
    write_file_atomic_private(path, token.as_bytes())?;
    Ok(token)
}

/// Read an existing token file without creating one.
pub fn read_token_file(path: &Path) -> io::Result<String> {
    let token = fs::read_to_string(path)?;
    let trimmed = token.trim().to_string();
    if trimmed.len() < 16 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "token file contents must be at least 16 bytes",
        ));
    }
    Ok(trimmed)
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let max_len = a.len().max(b.len());
    let mut diff = a.len() ^ b.len();
    for i in 0..max_len {
        let ba = std::hint::black_box(a.get(i).copied().unwrap_or(0));
        let bb = std::hint::black_box(b.get(i).copied().unwrap_or(0));
        diff = std::hint::black_box(diff | ((ba ^ bb) as usize));
    }
    std::hint::black_box(diff) == 0
}

pub fn verify_peer_uid(stream: &UnixStream) -> io::Result<u32> {
    // SAFETY: geteuid takes no arguments and always succeeds.
    let expected_uid = unsafe { libc::geteuid() };
    let peer_uid = query_peer_uid(stream)?;
    if peer_uid != expected_uid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("peer uid {peer_uid} does not match daemon uid {expected_uid}"),
        ));
    }
    Ok(peer_uid)
}

#[cfg(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
fn query_peer_uid(stream: &UnixStream) -> io::Result<u32> {
    let fd = stream.as_raw_fd();
    let mut uid: libc::uid_t = 0;
    let mut gid: libc::gid_t = 0;
    // SAFETY: `fd` is a valid connected Unix domain socket owned by `stream`,
    // and `uid`/`gid` are valid aligned out-pointers.
    let rc = unsafe { libc::getpeereid(fd, &mut uid, &mut gid) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(uid)
}

#[cfg(target_os = "linux")]
fn query_peer_uid(stream: &UnixStream) -> io::Result<u32> {
    let fd = stream.as_raw_fd();
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `fd` is a valid connected Unix domain socket owned by `stream`,
    // and `cred`/`len` describe a properly sized writable buffer for SO_PEERCRED.
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast::<libc::c_void>(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(cred.uid)
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "linux"
)))]
fn query_peer_uid(_stream: &UnixStream) -> io::Result<u32> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "peer uid verification unsupported on this OS",
    ))
}

pub fn write_pid_record(path: &Path, record: &PidRecord) -> io::Result<()> {
    let json = serde_json::to_vec_pretty(record)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    write_file_atomic_private(path, &json)
}

/// Remove `path` only if it does not belong to a different live PID record.
pub fn remove_pid_record(path: &Path) {
    let my_pid = std::process::id();
    match fs::read_to_string(path) {
        Ok(contents) => {
            if let Ok(rec) = serde_json::from_str::<PidRecord>(&contents) {
                if rec.pid != my_pid {
                    return;
                }
            }
            let _ = fs::remove_file(path);
        }
        Err(_) => {
            let _ = fs::remove_file(path);
        }
    }
}

/// Return `true` if a live daemon appears to be listening on `path`.
pub fn probe_live_socket(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    match UnixStream::connect(path) {
        Ok(_) => true,
        Err(e) => matches!(
            e.kind(),
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::PermissionDenied
        ),
    }
}

#[cfg(target_os = "macos")]
pub fn current_rss_bytes() -> u64 {
    let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
    // SAFETY: `getpid()` returns the current process ID and `info` points to a
    // zero-initialized `proc_taskinfo` buffer of exactly `size` bytes.
    let rc = unsafe {
        libc::proc_pidinfo(
            libc::getpid(),
            libc::PROC_PIDTASKINFO,
            0,
            info.as_mut_ptr().cast::<libc::c_void>(),
            size,
        )
    };
    if rc == size {
        // SAFETY: `proc_pidinfo` succeeded and wrote the full `proc_taskinfo` struct.
        let info = unsafe { info.assume_init() };
        info.pti_resident_size
    } else {
        0
    }
}

#[cfg(target_os = "linux")]
pub fn current_rss_bytes() -> u64 {
    let Ok(statm) = fs::read_to_string("/proc/self/statm") else {
        return 0;
    };
    let Some(resident_pages) = statm
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u64>().ok())
    else {
        return 0;
    };
    // SAFETY: sysconf(_SC_PAGESIZE) takes no pointers and returns the page size.
    let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    if page_size > 0 {
        resident_pages.saturating_mul(page_size as u64)
    } else {
        0
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn current_rss_bytes() -> u64 {
    0
}

#[cfg(target_os = "macos")]
pub fn relieve_memory_pressure() {
    extern "C" {
        fn malloc_zone_pressure_relief(zone: *mut libc::c_void, goal: usize) -> usize;
    }
    // SAFETY: Passing a null zone and goal 0 instructs libmalloc to release
    // unused pages across all default malloc zones.
    unsafe {
        let _ = malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn relieve_memory_pressure() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_works() {
        assert!(constant_time_eq(b"abcdef", b"abcdef"));
        assert!(!constant_time_eq(b"abcdef", b"abcdeg"));
        assert!(!constant_time_eq(b"abcdef", b"abcde"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn token_file_lifecycle() {
        let dir = std::env::temp_dir().join(format!("jeo-botd-auth-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let token_path = dir.join("nested").join("botd.token");

        let token = ensure_token_file(&token_path).unwrap();
        assert_eq!(token.len(), 64);
        assert_eq!(fs::metadata(&token_path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(
            fs::metadata(token_path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );

        let token2 = ensure_token_file(&token_path).unwrap();
        assert_eq!(token, token2);

        fs::write(&token_path, "short").unwrap();
        assert!(ensure_token_file(&token_path).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rss_nonzero_on_supported_os() {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        assert!(current_rss_bytes() > 0);
    }
}
