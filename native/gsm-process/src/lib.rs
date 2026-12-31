//! Host process launch and inspection helpers.
use std::{path::Path, process::Command};

#[cfg(windows)]
mod command_line;
#[cfg(windows)]
pub use command_line::process_args;

pub fn host_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(target_os = "linux")]
    configure_host_env(&mut command, |key| std::env::var_os(key));
    command
}

#[cfg(target_os = "linux")]
fn configure_host_env(command: &mut Command, getenv: impl Fn(&str) -> Option<std::ffi::OsString>) {
    if let Some(dir) = getenv("APPDIR") {
        let dir = Path::new(&dir);
        if dir.is_absolute() && dir.parent().is_some() {
            // linuxdeploy resolves symlinks when it sets LD_LIBRARY_PATH, while
            // APPDIR can still name the extracted bundle through e.g. /home.
            let resolved = dir.canonicalize().unwrap_or_else(|_| dir.to_owned());
            // AppRun's search paths belong to GSM and its WebKit subprocesses.
            // Other executables need their own ABI and the user's host overrides.
            for key in [
                "LD_LIBRARY_PATH",
                "PATH",
                // AppRun redirects embedded Python (including OBS scripting)
                // and Qt plugins into GSM's bundle as well.
                "PYTHONHOME",
                "PYTHONPATH",
                "QT_PLUGIN_PATH",
                "XDG_DATA_DIRS",
                "GTK_DATA_PREFIX",
                "GTK_EXE_PREFIX",
                "GTK_PATH",
                "GTK_IM_MODULE_FILE",
                "GDK_PIXBUF_MODULE_FILE",
                "GSETTINGS_SCHEMA_DIR",
                "GI_TYPELIB_PATH",
                "GIO_MODULE_DIR",
                "GST_PLUGIN_SYSTEM_PATH",
                "GST_PLUGIN_SYSTEM_PATH_1_0",
                "GST_PLUGIN_PATH_1_0",
                "GST_PLUGIN_SCANNER_1_0",
                "GST_PTP_HELPER_1_0",
            ] {
                if let Some(paths) = getenv(key) {
                    if let Some(host) = outside_app_dir(dir, &resolved, &paths) {
                        if host.is_empty() {
                            command.env_remove(key);
                        } else {
                            command.env(key, host);
                        }
                    }
                }
            }
            command.env_remove("APPDIR").env_remove("APPIMAGE");
        }
    }
}

pub fn media_command(program: &Path) -> Command {
    #[allow(unused_mut)]
    let mut command = host_command(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

#[cfg(target_os = "linux")]
fn outside_app_dir(
    app_dir: &Path,
    resolved: &Path,
    paths: &std::ffi::OsStr,
) -> Option<std::ffi::OsString> {
    let mut removed = false;
    let host = std::env::split_paths(paths).filter(|path| {
        let bundled = path.starts_with(app_dir) || path.starts_with(resolved);
        removed |= bundled;
        !bundled && !path.as_os_str().is_empty()
    });
    let paths = std::env::join_paths(host).expect("values originated in a path list");
    removed.then_some(paths)
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn appimage_does_not_redirect_obs_python_or_qt_into_gsm() {
        let mut obs = Command::new("obs");
        configure_host_env(&mut obs, |key| {
            let value = match key {
                "APPDIR" => "/app/GSM",
                "PYTHONHOME" => "/app/GSM/usr/",
                "PYTHONPATH" => "/app/GSM/usr/share/pyshared/:/opt/python:",
                "QT_PLUGIN_PATH" => "/app/GSM/usr/lib/qt5/plugins/:/opt/qt/plugins",
                _ => return None,
            };
            Some(value.into())
        });
        let env: std::collections::BTreeMap<_, _> = obs.get_envs().collect();
        assert_eq!(env[OsStr::new("PYTHONHOME")], None);
        assert_eq!(
            env[OsStr::new("PYTHONPATH")],
            Some(OsStr::new("/opt/python"))
        );
        assert_eq!(
            env[OsStr::new("QT_PLUGIN_PATH")],
            Some(OsStr::new("/opt/qt/plugins"))
        );
    }

    #[test]
    fn host_media_uses_only_external_library_directories() {
        let app = Path::new("/home/test/GSM");
        let resolved = Path::new("/var/home/test/GSM");
        assert_eq!(
            outside_app_dir(
                app,
                resolved,
                OsStr::new("/home/test/GSM/lib:/opt/codecs:/var/home/test/GSM/usr/lib:/home/test/GSM-extra/lib:")
            ).as_deref(),
            Some(OsStr::new("/opt/codecs:/home/test/GSM-extra/lib"))
        );
        assert_eq!(
            outside_app_dir(app, resolved, OsStr::new("/var/home/test/GSM/lib:")).as_deref(),
            Some(OsStr::new(""))
        );
        assert_eq!(
            outside_app_dir(app, resolved, OsStr::new("/opt/codecs:")),
            None
        );
    }
}
