//! Direct Win32/OS process, PE bitness, and window title helpers without shelling out.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MatchedProcess {
    pub pid: u32,
    pub exe_name: String,
    pub working_set_bytes: u64,
}

/// Detect `"x86"`, `"x64"`, or `"unknown"` directly from a PE header without spawning external tools.
pub fn pe_bitness(path: &Path) -> &'static str {
    let Ok(mut file) = File::open(path) else {
        return "unknown";
    };
    let mut dos = [0u8; 64];
    if file.read_exact(&mut dos).is_err() {
        return "unknown";
    }
    if dos[0..2] != [0x4d, 0x5a] {
        return "unknown";
    }
    let pe_offset = u32::from_le_bytes([dos[0x3c], dos[0x3d], dos[0x3e], dos[0x3f]]) as u64;
    if file.seek(SeekFrom::Start(pe_offset)).is_err() {
        return "unknown";
    }
    let mut pe = [0u8; 6];
    if file.read_exact(&mut pe).is_err() {
        return "unknown";
    }
    if &pe[0..4] != b"PE\0\0" {
        return "unknown";
    }
    match u16::from_le_bytes([pe[4], pe[5]]) {
        0x014c => "x86",
        0x8664 => "x64",
        _ => "unknown",
    }
}

#[cfg(windows)]
pub fn normalize_exe_name(name: &str) -> String {
    let trimmed = name.trim();
    let base = Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(trimmed);
    base.to_lowercase()
}

#[cfg(not(windows))]
pub fn normalize_exe_name(name: &str) -> String {
    name.trim().strip_suffix(".exe").unwrap_or(name.trim()).to_owned()
}

#[cfg(windows)]
fn utf16_z(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

#[cfg(windows)]
fn working_set_bytes_for_pid(pid: u32) -> u64 {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ};

    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, false, pid)
            .or_else(|_| OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid))
        else {
            return 0;
        };
        let mut pmc = PROCESS_MEMORY_COUNTERS {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            ..Default::default()
        };
        let bytes = if GetProcessMemoryInfo(handle, &mut pmc, pmc.cb).is_ok() {
            pmc.WorkingSetSize as u64
        } else {
            0
        };
        let _ = CloseHandle(handle);
        bytes
    }
}

#[cfg(windows)]
pub fn find_processes_by_exe(exe_name: &str) -> Vec<MatchedProcess> {
    use windows::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };

    let target = normalize_exe_name(exe_name);
    if target.is_empty() {
        return Vec::new();
    }

    let mut matches = Vec::new();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return matches;
        };
        if snapshot == INVALID_HANDLE_VALUE {
            return matches;
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let exe = utf16_z(&entry.szExeFile);
                if exe.eq_ignore_ascii_case(&target) {
                    let pid = entry.th32ProcessID;
                    matches.push(MatchedProcess {
                        pid,
                        exe_name: exe,
                        working_set_bytes: working_set_bytes_for_pid(pid),
                    });
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
    }

    matches.sort_by_key(|p| std::cmp::Reverse(p.working_set_bytes));
    matches
}

#[cfg(target_os = "linux")]
pub fn find_processes_by_exe(exe_name: &str) -> Vec<MatchedProcess> {
    let target_raw = exe_name
        .trim()
        .trim_matches('"')
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let target = normalize_exe_name(&target_raw);
    if target.is_empty() {
        return Vec::new();
    }
    let mut matches = Vec::new();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return matches;
    };
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let proc_dir = entry.path();
        let exe_link_name = std::fs::read_link(proc_dir.join("exe"))
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()));
        let comm = std::fs::read_to_string(proc_dir.join("comm"))
            .ok()
            .map(|c| c.trim().to_owned())
            .unwrap_or_default();
        let comm_lower = comm.to_ascii_lowercase();

        let matched_name = exe_link_name
            .as_deref()
            .filter(|name| name.eq_ignore_ascii_case(&target) || name.eq_ignore_ascii_case(&target_raw))
            .map(str::to_owned)
            .or_else(|| {
                let is_wine_launcher = crate::linux_wine::is_launcher_comm(&comm_lower)
                    && comm_lower != target_raw
                    && comm_lower != target;
                if is_wine_launcher {
                    return None;
                }
                if comm_lower == target || comm_lower == target_raw {
                    return Some(comm.clone());
                }
                let cmdline = crate::linux_wine::read_proc_cmdline(pid, Path::new("/proc"));
                if crate::linux_wine::cmdline_matches_exe(&cmdline, &comm, &target_raw)
                    || crate::linux_wine::cmdline_matches_exe(&cmdline, &comm, &target)
                {
                    return Some(if target_raw.ends_with(".exe") {
                        target_raw.clone()
                    } else {
                        comm.clone()
                    });
                }
                None
            });

        if let Some(matched) = matched_name {
            let rss_bytes = crate::linux_wine::read_proc_resident_pages(pid, Path::new("/proc"))
                .saturating_mul(4096);
            matches.push(MatchedProcess {
                pid,
                exe_name: matched,
                working_set_bytes: rss_bytes,
            });
        }
    }
    matches.sort_by_key(|p| std::cmp::Reverse(p.working_set_bytes));
    matches
}

#[cfg(target_os = "macos")]
pub fn find_processes_by_exe(exe_name: &str) -> Vec<MatchedProcess> {
    use std::mem::{size_of, size_of_val, MaybeUninit};

    let Some(target) = Path::new(exe_name.trim().trim_matches('"')).file_name() else {
        return Vec::new();
    };
    // libproc takes a buffer length in bytes and returns a count of PIDs.
    let estimate = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    let mut pids = vec![0i32; estimate.max(0) as usize + 64];
    let count = unsafe {
        libc::proc_listallpids(pids.as_mut_ptr().cast(), size_of_val(&pids[..]) as i32)
    };
    pids.truncate(count.max(0) as usize);
    let mut matches = Vec::new();
    for pid in pids.into_iter().filter(|pid| *pid > 0) {
        let Some(path) = process_executable_path(pid as u32) else {
            continue;
        };
        if !path.file_name().is_some_and(|name| {
            name.to_string_lossy()
                .eq_ignore_ascii_case(&target.to_string_lossy())
        }) {
            continue;
        }
        let mut info = MaybeUninit::<libc::proc_taskinfo>::uninit();
        let size = size_of::<libc::proc_taskinfo>() as i32;
        let read = unsafe {
            libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, info.as_mut_ptr().cast(), size)
        };
        let working_set_bytes = if read == size {
            unsafe { info.assume_init().pti_resident_size }
        } else {
            0
        };
        matches.push(MatchedProcess {
            pid: pid as u32,
            exe_name: target.to_string_lossy().into_owned(),
            working_set_bytes,
        });
    }
    matches.sort_by_key(|p| std::cmp::Reverse(p.working_set_bytes));
    matches
}

#[cfg(windows)]
pub fn find_any_primary_pid_by_exes(exe_names: &[&str]) -> Option<(u32, String)> {
    use windows::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };

    const MIN_WORKING_SET_BYTES: u64 = 20_000 * 1024;
    let targets: Vec<String> = exe_names
        .iter()
        .map(|name| normalize_exe_name(name))
        .collect();
    if targets.iter().all(|t| t.is_empty()) {
        return None;
    }

    let mut per_target: Vec<Vec<MatchedProcess>> = vec![Vec::new(); targets.len()];
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else {
            return None;
        };
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let exe = utf16_z(&entry.szExeFile);
                if let Some(idx) = targets
                    .iter()
                    .position(|target| !target.is_empty() && exe.eq_ignore_ascii_case(target))
                {
                    let pid = entry.th32ProcessID;
                    per_target[idx].push(MatchedProcess {
                        pid,
                        exe_name: exe,
                        working_set_bytes: working_set_bytes_for_pid(pid),
                    });
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
    }

    for (idx, mut matches) in per_target.into_iter().enumerate() {
        if matches.is_empty() {
            continue;
        }
        matches.sort_by_key(|p| std::cmp::Reverse(p.working_set_bytes));
        let pid = matches
            .iter()
            .find(|m| m.working_set_bytes > MIN_WORKING_SET_BYTES)
            .or_else(|| matches.first())
            .map(|m| m.pid);
        if let Some(pid) = pid {
            return Some((pid, exe_names[idx].to_owned()));
        }
    }
    None
}

#[cfg(target_os = "linux")]
pub fn find_any_primary_pid_by_exes(exe_names: &[&str]) -> Option<(u32, String)> {
    const MIN_WORKING_SET_BYTES: u64 = 20_000 * 1024;
    let targets: Vec<(String, String)> = exe_names
        .iter()
        .map(|exe_name| {
            let raw = exe_name
                .trim()
                .trim_matches('"')
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            let norm = normalize_exe_name(&raw);
            (raw, norm)
        })
        .collect();
    if targets.iter().all(|(_, norm)| norm.is_empty()) {
        return None;
    }

    let mut per_target: Vec<Vec<MatchedProcess>> = vec![Vec::new(); targets.len()];
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return None;
    };
    for entry in entries.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let proc_dir = entry.path();
        let exe_link_name = std::fs::read_link(proc_dir.join("exe"))
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()));
        let comm = std::fs::read_to_string(proc_dir.join("comm"))
            .ok()
            .map(|c| c.trim().to_owned())
            .unwrap_or_default();
        let comm_lower = comm.to_ascii_lowercase();
        let mut cmdline_cache: Option<Vec<String>> = None;

        for (idx, (target_raw, target)) in targets.iter().enumerate() {
            if target.is_empty() {
                continue;
            }
            let matched_name = exe_link_name
                .as_deref()
                .filter(|name| {
                    name.eq_ignore_ascii_case(target) || name.eq_ignore_ascii_case(target_raw)
                })
                .map(str::to_owned)
                .or_else(|| {
                    let is_wine_launcher = crate::linux_wine::is_launcher_comm(&comm_lower)
                        && &comm_lower != target_raw
                        && &comm_lower != target;
                    if is_wine_launcher {
                        return None;
                    }
                    if &comm_lower == target || &comm_lower == target_raw {
                        return Some(comm.clone());
                    }
                    let cmdline = cmdline_cache.get_or_insert_with(|| {
                        crate::linux_wine::read_proc_cmdline(pid, Path::new("/proc"))
                    });
                    if crate::linux_wine::cmdline_matches_exe(cmdline, &comm, target_raw)
                        || crate::linux_wine::cmdline_matches_exe(cmdline, &comm, target)
                    {
                        return Some(if target_raw.ends_with(".exe") {
                            target_raw.clone()
                        } else {
                            comm.clone()
                        });
                    }
                    None
                });
            if let Some(matched) = matched_name {
                let rss_bytes = crate::linux_wine::read_proc_resident_pages(pid, Path::new("/proc"))
                    .saturating_mul(4096);
                per_target[idx].push(MatchedProcess {
                    pid,
                    exe_name: matched,
                    working_set_bytes: rss_bytes,
                });
                break;
            }
        }
    }

    for (idx, mut matches) in per_target.into_iter().enumerate() {
        if matches.is_empty() {
            continue;
        }
        matches.sort_by_key(|p| std::cmp::Reverse(p.working_set_bytes));
        let pid = matches
            .iter()
            .find(|m| m.working_set_bytes > MIN_WORKING_SET_BYTES)
            .or_else(|| matches.first())
            .map(|m| m.pid);
        if let Some(pid) = pid {
            return Some((pid, exe_names[idx].to_owned()));
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub fn find_any_primary_pid_by_exes(exe_names: &[&str]) -> Option<(u32, String)> {
    use std::mem::{size_of, size_of_val, MaybeUninit};

    const MIN_WORKING_SET_BYTES: u64 = 20_000 * 1024;
    let targets: Vec<Option<String>> = exe_names
        .iter()
        .map(|exe| {
            Path::new(exe.trim().trim_matches('"'))
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
        })
        .collect();
    if targets.iter().all(Option::is_none) {
        return None;
    }

    let estimate = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    let mut pids = vec![0i32; estimate.max(0) as usize + 64];
    let count = unsafe {
        libc::proc_listallpids(pids.as_mut_ptr().cast(), size_of_val(&pids[..]) as i32)
    };
    pids.truncate(count.max(0) as usize);

    let mut per_target: Vec<Vec<MatchedProcess>> = vec![Vec::new(); targets.len()];
    for pid in pids.into_iter().filter(|pid| *pid > 0) {
        let Some(path) = process_executable_path(pid as u32) else {
            continue;
        };
        let Some(name) = path.file_name().map(|n| n.to_string_lossy()) else {
            continue;
        };
        let Some(idx) = targets
            .iter()
            .position(|t| t.as_deref().is_some_and(|t| name.eq_ignore_ascii_case(t)))
        else {
            continue;
        };
        let mut info = MaybeUninit::<libc::proc_taskinfo>::uninit();
        let size = size_of::<libc::proc_taskinfo>() as i32;
        let read = unsafe {
            libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, info.as_mut_ptr().cast(), size)
        };
        let working_set_bytes = if read == size {
            unsafe { info.assume_init().pti_resident_size }
        } else {
            0
        };
        per_target[idx].push(MatchedProcess {
            pid: pid as u32,
            exe_name: name.into_owned(),
            working_set_bytes,
        });
    }

    for (idx, mut matches) in per_target.into_iter().enumerate() {
        if matches.is_empty() {
            continue;
        }
        matches.sort_by_key(|p| std::cmp::Reverse(p.working_set_bytes));
        let pid = matches
            .iter()
            .find(|m| m.working_set_bytes > MIN_WORKING_SET_BYTES)
            .or_else(|| matches.first())
            .map(|m| m.pid);
        if let Some(pid) = pid {
            return Some((pid, exe_names[idx].to_owned()));
        }
    }
    None
}

pub fn find_primary_pid_by_exe(exe_name: &str) -> Option<u32> {
    const MIN_WORKING_SET_BYTES: u64 = 20_000 * 1024;
    let matches = find_processes_by_exe(exe_name);
    matches
        .iter()
        .find(|m| m.working_set_bytes > MIN_WORKING_SET_BYTES)
        .or_else(|| matches.first())
        .map(|m| m.pid)
}

#[cfg(test)]
pub fn is_process_running_by_name(exe_name: &str) -> bool {
    !find_processes_by_exe(exe_name).is_empty()
}

#[cfg(windows)]
pub fn is_pid_alive(pid: u32) -> bool {
    use windows::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    if pid == 0 {
        return false;
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code).is_ok() && code == STILL_ACTIVE.0 as u32;
        let _ = CloseHandle(handle);
        ok
    }
}

#[cfg(target_os = "linux")]
pub fn is_pid_alive(pid: u32) -> bool {
    pid > 0 && Path::new(&format!("/proc/{pid}")).exists()
}

#[cfg(target_os = "macos")]
pub fn is_pid_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else { return false };
    pid > 0 && (unsafe { libc::kill(pid, 0) } == 0
        || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}

#[cfg(windows)]
pub fn process_executable_path(pid: u32) -> Option<PathBuf> {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return None;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut buffer = [0u16; 1024];
        let mut len = buffer.len() as u32;
        let result = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buffer.as_mut_ptr()),
            &mut len,
        )
        .ok()
        .map(|_| PathBuf::from(String::from_utf16_lossy(&buffer[..len as usize])));
        let _ = CloseHandle(handle);
        result
    }
}

#[cfg(target_os = "linux")]
pub fn process_executable_path(pid: u32) -> Option<PathBuf> {
    if pid == 0 {
        return None;
    }
    std::fs::read_link(format!("/proc/{pid}/exe")).ok()
}

#[cfg(target_os = "macos")]
pub fn process_executable_path(pid: u32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let mut path = vec![0; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length = unsafe {
        libc::proc_pidpath(pid.try_into().ok()?, path.as_mut_ptr().cast(), path.len() as u32)
    };
    if length <= 0 {
        return None;
    }
    path.truncate(length as usize);
    Some(std::ffi::OsString::from_vec(path).into())
}

#[cfg(windows)]
pub(crate) fn window_title_for_target(id: u64, pid: u32) -> Option<String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    };

    let hwnd = HWND(usize::try_from(id).ok()? as *mut _);
    let mut owner = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut owner));
        if pid == 0 || owner != pid {
            return None;
        }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return None;
        }
        let mut buf = vec![0u16; len as usize + 1];
        let copied = GetWindowTextW(hwnd, &mut buf);
        GetWindowThreadProcessId(hwnd, Some(&mut owner));
        (copied > 0 && owner == pid).then(|| String::from_utf16_lossy(&buf[..copied as usize]))
    }
}

#[cfg(windows)]
pub fn window_title_for_pid(pid: u32) -> Option<String> {
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, IsWindowVisible};
    use windows::core::BOOL;

    if pid == 0 {
        return None;
    }

    struct Search {
        pid: u32,
        best: Option<String>,
    }

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let search = &mut *(lparam.0 as *mut Search);
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }
        if let Some(title) = window_title_for_target(hwnd.0 as usize as u64, search.pid) {
            let title = title.trim().to_owned();
            if !title.is_empty() {
                search.best = Some(title);
                return BOOL(0);
            }
        }
        BOOL(1)
    }

    let mut search = Search { pid, best: None };
    unsafe {
        let _ = EnumWindows(Some(callback), LPARAM(&mut search as *mut Search as isize));
    }
    search.best
}

#[cfg(not(windows))]
pub fn window_title_for_pid(_pid: u32) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn pe_bitness_reads_current_executable_architecture() {
        let exe = std::env::current_exe().expect("current test binary path");
        let arch = pe_bitness(&exe);
        if cfg!(all(windows, target_arch = "x86_64")) {
            assert_eq!(arch, "x64");
        } else if cfg!(all(windows, target_arch = "x86")) {
            assert_eq!(arch, "x86");
        }
    }

    #[test]
    fn process_probe_finds_current_process_fast() {
        let pid = std::process::id();
        assert!(is_pid_alive(pid));
        let path = process_executable_path(pid).expect("current exe path via OS API");
        let exe_name = path.file_name().unwrap().to_string_lossy().to_string();
        assert!(is_process_running_by_name(&exe_name));

        let started = Instant::now();
        let found = find_processes_by_exe(&exe_name);
        let elapsed = started.elapsed();

        assert!(
            found.iter().any(|m| m.pid == pid),
            "expected current pid {pid} in matches for {exe_name}: {found:?}"
        );
        eprintln!(
            "[bench] process_probe find_processes_by_exe matches={} ms={:.3}",
            found.len(),
            elapsed.as_secs_f64() * 1000.0
        );
    }

    #[test]
    fn window_title_enum_for_pid_benchmark() {
        let pid = std::process::id();
        let started = Instant::now();
        for _ in 0..50 {
            let _ = window_title_for_pid(pid);
        }
        let per_call_us = started.elapsed().as_secs_f64() * 1e6 / 50.0;
        eprintln!("[bench] process_probe window_title_for_pid us_per_call={per_call_us:.1}");
    }
}
