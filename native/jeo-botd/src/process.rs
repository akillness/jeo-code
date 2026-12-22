use std::io;

#[cfg(target_os = "macos")]
pub fn process_start_identity(pid: u32) -> Option<String> {
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    // SAFETY: `info` points to a zero-initialized `proc_bsdinfo` buffer of `size` bytes.
    let rc = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast::<libc::c_void>(),
            size,
        )
    };
    if rc == size {
        // SAFETY: `proc_pidinfo` returned the full struct size, initializing all fields.
        let info = unsafe { info.assume_init() };
        Some(format!("{}:{}", info.pbi_start_tvsec, info.pbi_start_tvusec))
    } else {
        None
    }
}

#[cfg(target_os = "linux")]
pub fn process_start_identity(pid: u32) -> Option<String> {
    if pid == 0 || pid > i32::MAX as u32 {
        return None;
    }
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let close_paren = stat.rfind(')')?;
    let after = stat.get(close_paren + 1..)?;
    // Field 3 is the first token after ')'; field 22 (starttime) is index 19 (0-based).
    after
        .split_whitespace()
        .nth(19)
        .map(str::to_string)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn process_start_identity(_pid: u32) -> Option<String> {
    None
}

pub fn signal_process_group(pgid: u32, signal: i32) -> io::Result<()> {
    if pgid <= 1 || pgid > i32::MAX as u32 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("refusing to signal invalid process group {pgid}"),
        ));
    }
    // SAFETY: `2 <= pgid <= i32::MAX`, so `-(pgid as i32)` targets that specific
    // process group only and can never become `0`, `-1`, or wrap signed `i32`.
    let rc = unsafe { libc::kill(-(pgid as libc::c_int), signal) };
    if rc == 0 {
        Ok(())
    } else {
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) {
            Ok(())
        } else {
            Err(err)
        }
    }
}

pub fn pid_is_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    // SAFETY: `1 <= pid <= i32::MAX`; signal 0 performs an existence/permission
    // check on that single process without sending a signal.
    let rc = unsafe { libc::kill(pid as libc::c_int, 0) };
    if rc == 0 {
        true
    } else {
        io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_process_has_identity_and_is_alive() {
        let pid = std::process::id();
        assert!(pid_is_alive(pid));
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        assert!(process_start_identity(pid).is_some());
    }

    #[test]
    fn rejects_invalid_pgid_and_pid() {
        assert_eq!(
            signal_process_group(0, libc::SIGTERM).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        assert_eq!(
            signal_process_group(1, libc::SIGTERM).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        assert_eq!(
            signal_process_group((i32::MAX as u32) + 1, libc::SIGTERM)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
        assert!(!pid_is_alive(0));
        assert!(!pid_is_alive((i32::MAX as u32) + 1));
    }
}
