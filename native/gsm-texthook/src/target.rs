use serde_json::{json, Value};
use std::path::Path;

/// Keep the window owner as the session identity even when the game's dialogue
/// runs in an Electron child. Hold both handles until detach to guard PID reuse.
pub(crate) struct HookTarget {
    game: Target,
    renderer: Option<Target>,
    pub attach_pid: u32,
}

impl HookTarget {
    pub fn open(pid: u32, attach_pid: Option<u32>, luna: bool) -> Result<Self, String> {
        let game = Target::open(pid)?;
        let renderer = if luna && attach_pid.is_none() {
            game.electron_renderer(pid)
        } else {
            None
        };
        let target = Self {
            attach_pid: renderer
                .as_ref()
                .map(|(pid, _)| *pid)
                .or(attach_pid)
                .unwrap_or(pid),
            game,
            renderer: renderer.map(|(_, process)| process),
        };
        if !target.alive() {
            return Err("The target process has exited.".into());
        }
        Ok(target)
    }

    pub fn alive(&self) -> bool {
        self.game.alive() && self.renderer.as_ref().is_none_or(Target::alive)
    }

    pub fn is_renderer(&self) -> bool {
        self.renderer.is_some()
    }

    pub fn preloaded_modules(&self, luna_dir: &Path) -> Vec<String> {
        hook_modules(self.attach_pid, self.is_renderer().then_some(luna_dir))
    }
}

/// The idle capture warning must inspect the same process as the next search.
pub fn preloaded_luna_modules(pid: u32, luna_dir: &Path) -> Vec<String> {
    HookTarget::open(pid, None, true)
        .map(|target| target.preloaded_modules(luna_dir))
        .unwrap_or_default()
}

#[cfg(windows)]
pub struct Target(windows::Win32::Foundation::HANDLE);
#[cfg(windows)]
impl Target {
    pub fn open(pid: u32) -> Result<Self, String> {
        use windows::Win32::System::Threading::*;
        unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                false,
                pid,
            )
            .map(Self)
            .map_err(|e| format!("Cannot open target process {pid}: {e}"))
        }
    }
    pub fn alive(&self) -> bool {
        unsafe {
            windows::Win32::System::Threading::WaitForSingleObject(self.0, 0)
                == windows::Win32::Foundation::WAIT_TIMEOUT
        }
    }
    fn image_path(&self) -> Option<String> {
        use windows::Win32::System::Threading::*;
        let mut buffer = vec![0u16; 32768];
        let mut len = buffer.len() as u32;
        unsafe {
            QueryFullProcessImageNameW(
                self.0,
                PROCESS_NAME_WIN32,
                windows::core::PWSTR(buffer.as_mut_ptr()),
                &mut len,
            )
        }
        .ok()
        .map(|_| String::from_utf16_lossy(&buffer[..len as usize]))
    }
    fn info(&self) -> Value {
        use windows::Win32::System::Threading::*;
        let path = self.image_path();
        use windows::Win32::System::SystemInformation::*;
        let mut process_machine = IMAGE_FILE_MACHINE_UNKNOWN;
        let mut native_machine = IMAGE_FILE_MACHINE_UNKNOWN;
        let arch =
            if unsafe { IsWow64Process2(self.0, &mut process_machine, Some(&mut native_machine)) }
                .is_ok()
            {
                match if process_machine == IMAGE_FILE_MACHINE_UNKNOWN {
                    native_machine
                } else {
                    process_machine
                } {
                    IMAGE_FILE_MACHINE_I386 => "x86",
                    IMAGE_FILE_MACHINE_AMD64 => "x64",
                    _ => "unknown",
                }
            } else {
                "unknown"
            };
        json!({"path":path,"arch":arch,"alive":self.alive()})
    }

    fn electron_renderer(&self, pid: u32) -> Option<(u32, Self)> {
        let exe = self.image_path()?;
        let resources = Path::new(&exe).parent()?.join("resources");
        let package = resources.join("app.asar");
        let app = if package.is_file() {
            package
        } else if resources.join("app/package.json").is_file() {
            resources.join("app")
        } else {
            return None;
        };
        self.renderer_for_app(pid, &exe, &app)
    }

    fn renderer_for_app(&self, pid: u32, exe: &str, app: &Path) -> Option<(u32, Self)> {
        let matches = |process: &Self| {
            gsm_process::process_args(process.0).is_some_and(|args| is_app_renderer(&args, app))
        };
        // A launcher may already have selected the renderer by working set.
        if matches(self) {
            return Some((pid, Self::open(pid).ok()?));
        }
        let mut candidates = Vec::new();
        visit_processes(|entry| {
            if entry.th32ParentProcessID != pid {
                return;
            }
            let Ok(child) = Self::open(entry.th32ProcessID) else {
                return;
            };
            if child
                .image_path()
                .is_some_and(|path| path.eq_ignore_ascii_case(exe))
                && matches(&child)
                && child.alive()
            {
                candidates.push((entry.th32ProcessID, child));
            }
        })
        .ok()?;
        // Never guess between several windows or use a different game instance.
        (candidates.len() == 1).then(|| candidates.pop().unwrap())
    }
}

#[cfg(any(windows, test))]
fn is_app_renderer(args: &[String], app: &Path) -> bool {
    let mut renderer = false;
    let mut own_app = false;
    for arg in args.iter().skip(1).take_while(|arg| *arg != "--") {
        match arg.as_str() {
            "--type=renderer" => renderer = true,
            "--extension-process" | "--renderer-sub-type=extension" => return false,
            flag if flag.starts_with("--type=") => return false,
            flag => {
                if let Some(path) = flag.strip_prefix("--app-path=") {
                    own_app = path.eq_ignore_ascii_case(&app.to_string_lossy());
                }
            }
        }
    }
    renderer && own_app
}
#[cfg(windows)]
impl Drop for Target {
    fn drop(&mut self) {
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

#[cfg(not(windows))]
pub struct Target {
    pid: u32,
    started: String,
}
#[cfg(not(windows))]
impl Target {
    fn electron_renderer(&self, _: u32) -> Option<(u32, Self)> {
        None
    }
    fn identity(pid: u32) -> Result<String, String> {
        let stat =
            std::fs::read_to_string(format!("/proc/{pid}/stat")).map_err(|e| e.to_string())?;
        let fields = stat
            .rsplit_once(')')
            .ok_or("Invalid process metadata")?
            .1
            .split_whitespace()
            .collect::<Vec<_>>();
        if fields.first() == Some(&"Z") {
            return Err("Target process has exited".into());
        }
        fields
            .get(19)
            .map(|s| s.to_string())
            .ok_or("Missing process creation time".into())
    }
    pub fn open(pid: u32) -> Result<Self, String> {
        Ok(Self {
            pid,
            started: Self::identity(pid)?,
        })
    }
    pub fn alive(&self) -> bool {
        Self::identity(self.pid).is_ok_and(|s| s == self.started)
    }
    fn info(&self) -> Value {
        json!({"alive":self.alive(),"path":std::fs::read_link(format!("/proc/{}/exe",self.pid)).ok(),"arch":"unknown"})
    }
}
pub fn process_info(pid: u32) -> Result<Value, String> {
    Ok(Target::open(pid)?.info())
}

/// Best-effort diagnostic. Only report the names of known text hook DLLs.
pub fn loaded_hook_modules(pid: u32) -> Vec<String> {
    hook_modules(pid, None)
}

// Luna's V8 integration intentionally stays resident and reconnects on the
// next search. Only exempt the DLL from our own package in a verified renderer.
#[cfg(any(windows, test))]
fn reusable_luna(name: &str, path: &str, luna_dir: Option<&Path>) -> bool {
    (name.eq_ignore_ascii_case("LunaHook32.dll") || name.eq_ignore_ascii_case("LunaHook64.dll"))
        && luna_dir.is_some_and(|dir| path.eq_ignore_ascii_case(&dir.join(name).to_string_lossy()))
}

#[cfg(windows)]
fn hook_modules(pid: u32, luna_dir: Option<&Path>) -> Vec<String> {
    use windows::{core::Owned, Win32::System::Diagnostics::ToolHelp::*};

    let mut modules = Vec::new();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid)
        else {
            return modules;
        };
        let snapshot = Owned::new(snapshot);
        let mut entry = MODULEENTRY32W {
            dwSize: std::mem::size_of::<MODULEENTRY32W>() as u32,
            ..Default::default()
        };
        let mut result = Module32FirstW(*snapshot, &mut entry);
        while result.is_ok() {
            let name = wide(&entry.szModule);
            if ["LunaHook32.dll", "LunaHook64.dll", "texthook.dll"]
                .iter()
                .any(|known| name.eq_ignore_ascii_case(known))
                && !reusable_luna(&name, &wide(&entry.szExePath), luna_dir)
            {
                modules.push(name);
            }
            result = Module32NextW(*snapshot, &mut entry);
        }
    }
    modules
}

#[cfg(not(windows))]
fn hook_modules(_: u32, _: Option<&Path>) -> Vec<String> {
    Vec::new()
}

#[cfg(windows)]
fn wide(buf: &[u16]) -> String {
    String::from_utf16_lossy(&buf[..buf.iter().position(|&c| c == 0).unwrap_or(buf.len())])
}

#[cfg(windows)]
fn visit_processes(
    mut visit: impl FnMut(&windows::Win32::System::Diagnostics::ToolHelp::PROCESSENTRY32W),
) -> Result<(), String> {
    use windows::{core::Owned, Win32::System::Diagnostics::ToolHelp::*};
    unsafe {
        let snapshot =
            Owned::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).map_err(|e| e.to_string())?);
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut result = Process32FirstW(*snapshot, &mut entry);
        while result.is_ok() {
            visit(&entry);
            result = Process32NextW(*snapshot, &mut entry);
        }
    }
    Ok(())
}

#[cfg(windows)]
pub fn list_processes() -> Result<Value, String> {
    use windows::Win32::{
        Foundation::CloseHandle,
        System::{ProcessStatus::*, Threading::*},
    };
    let mut rows = vec![];
    visit_processes(|entry| unsafe {
        let name = wide(&entry.szExeFile);
        let mut memory = PROCESS_MEMORY_COUNTERS {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            ..Default::default()
        };
        if let Ok(process) = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
            false,
            entry.th32ProcessID,
        ) {
            let _ = GetProcessMemoryInfo(
                process,
                &mut memory,
                std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            );
            let _ = CloseHandle(process);
        }
        if entry.th32ProcessID > 0 {
            rows.push(json!({"pid":entry.th32ProcessID,"ppid":entry.th32ParentProcessID,"name":name,"memory":memory.WorkingSetSize}));
        }
    })?;
    Ok(json!(rows))
}
#[cfg(not(windows))]
pub fn list_processes() -> Result<Value, String> {
    Err("Windows process discovery is unavailable on this platform".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renderer_must_belong_to_the_packaged_app() {
        let app = Path::new("Visual Novels/魔女/resources/app.asar");
        let matches = |flags: &[&str]| {
            let mut args = vec!["game.exe".into(), format!("--app-path={}", app.display())];
            args.extend(flags.iter().map(|s| s.to_string()));
            is_app_renderer(&args, app)
        };
        assert!(matches(&["--type=renderer", "--renderer-client-id=5"]));
        assert!(!matches(&["--type=utility"]));
        assert!(!matches(&["--type=gpu-process"]));
        assert!(!matches(&["--", "--type=renderer"]));
        assert!(!matches(&["--type=renderer", "--extension-process"]));
        assert!(!matches(&["--type=renderer", "--app-path=other/app.asar"]));
        assert!(!is_app_renderer(
            &["game.exe".into(), "--type=renderer".into()],
            app
        ));
    }

    #[test]
    fn only_the_matching_renderer_package_can_reuse_luna() {
        let dir = Path::new("packages/current/luna_builds");
        let dll = dir.join("LunaHook64.DLL");
        let path = dll.to_str().unwrap();
        assert!(reusable_luna("LunaHook64.dll", path, Some(dir)));
        assert!(!reusable_luna("LunaHook64.dll", path, None));
        assert!(!reusable_luna(
            "LunaHook64.dll",
            path,
            Some(Path::new("elsewhere"))
        ));
        assert!(!reusable_luna("LunaHook32.dll", path, Some(dir)));
        assert!(!reusable_luna(
            "texthook.dll",
            dir.join("texthook.dll").to_str().unwrap(),
            Some(dir)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn finds_only_a_single_matching_renderer_child() {
        use std::{
            os::windows::process::CommandExt,
            process::{Command, Stdio},
        };
        // The same test executable plays the role of a hidden child until its
        // input closes. --skip lets libtest accept Chromium's launch flags.
        if std::env::args().any(|s| s == "--type=renderer") {
            let _ = std::io::stdin().read_line(&mut String::new());
            return;
        }
        let pid = std::process::id();
        let parent = Target::open(pid).unwrap();
        let exe = parent.image_path().unwrap();
        let app = Path::new(r"C:\Visual Novels\魔女\resources\app.asar");
        let spawn = || {
            Command::new(&exe)
                .args([
                    "--exact",
                    "target::tests::finds_only_a_single_matching_renderer_child",
                    "--skip",
                    "--type=renderer",
                    "--skip",
                ])
                .arg(format!("--app-path={}", app.display()))
                .creation_flags(0x08000000)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .spawn()
                .unwrap()
        };
        let mut first = spawn();
        let (found, child) = parent.renderer_for_app(pid, &exe, app).unwrap();
        assert_eq!(found, first.id());
        assert!(parent.renderer_for_app(pid, "another.exe", app).is_none());
        assert!(parent.renderer_for_app(first.id(), &exe, app).is_none());
        let mut second = spawn();
        assert!(parent.renderer_for_app(pid, &exe, app).is_none());
        assert!(first.wait().unwrap().success());
        assert!(!child.alive());
        assert_eq!(
            parent.renderer_for_app(pid, &exe, app).unwrap().0,
            second.id()
        );
        assert!(second.wait().unwrap().success());
    }
}
