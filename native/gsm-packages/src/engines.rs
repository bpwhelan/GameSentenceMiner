use gsm_settings::{read_object, with_lock, write_atomic, Result};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};
pub const SENTINELS: &[&str] = &[
    "luna_builds/LunaHook32.dll",
    "luna_builds/LunaHook64.dll",
    "luna_builds/LunaHost32.dll",
    "luna_builds/LunaHost64.dll",
    "luna_builds/LunaHostCLI32.exe",
    "luna_builds/LunaHostCLI64.exe",
    "textractor_builds/_x64/TextractorCLI.exe",
    "textractor_builds/_x64/texthook.dll",
    "textractor_builds/_x64/LoaderDll.dll",
    "textractor_builds/_x64/LocaleEmulator.dll",
    "textractor_builds/_x86/TextractorCLI.exe",
    "textractor_builds/_x86/texthook.dll",
    "textractor_builds/_x86/LoaderDll.dll",
    "textractor_builds/_x86/LocaleEmulator.dll",
];
#[derive(Clone)]
pub struct Engines {
    pub root: PathBuf,
    pub base_url: String,
    pin: std::sync::Arc<Value>,
}
#[derive(Clone)]
pub struct Prepared {
    pub directory: PathBuf,
    pub manifest: Value,
}
fn valid_hash(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}
fn package(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.starts_with("packages/")
            && s.len() == 41
            && s[9..]
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}
pub fn validate_manifest(value: &Value) -> Result<Value> {
    let version = value["version"].as_str().ok_or("Missing package version")?;
    if semver::Version::parse(version)
        .map_err(|e| e.to_string())?
        .to_string()
        != version
    {
        return Err("Invalid package version".into());
    }
    let files = value["files"].as_array().ok_or("Missing package files")?;
    let mut seen = HashSet::new();
    let mut normalized = Vec::new();
    for file in files {
        let name = file["path"].as_str().ok_or("Missing file path")?;
        if !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_./-".contains(&b))
            || name
                .split('/')
                .any(|s| s.is_empty() || s == "." || s == ".." || s.ends_with('.'))
            || !(name == "NOTICE.md"
                || name.starts_with("luna_builds/")
                || name.starts_with("textractor_builds/"))
            || !seen.insert(name.to_lowercase())
            || !valid_hash(&file["sha256"])
        {
            return Err("Unsafe path, duplicate file or invalid SHA-256".into());
        }
        normalized
            .push(json!({"path":name,"sha256":file["sha256"].as_str().unwrap().to_lowercase()}));
    }
    if !SENTINELS.iter().all(|s| seen.contains(&s.to_lowercase())) {
        return Err("Required engine files missing".into());
    }
    let mut result = json!({"version":version,"files":normalized});
    if !value["archive"].is_null() {
        let archive = &value["archive"];
        if !valid_hash(&archive["sha256"])
            || !(archive["path"] == "texthook.zip"
                || archive["path"] == format!("versions/{version}/texthook.zip"))
        {
            return Err("Invalid archive path or SHA-256".into());
        }
        result["archive"] = json!({"path":archive["path"],"sha256":archive["sha256"].as_str().unwrap().to_lowercase()});
    }
    for key in ["notes", "engineVersions"] {
        if !value[key].is_null() {
            result[key] = value[key].clone();
        }
    }
    Ok(result)
}
/// This selection and its archive and member hashes are compiled into the desktop.
pub const BUILD_ENGINE_VERSION: &str = "1.0.5";
static BUILD_PIN: std::sync::LazyLock<std::sync::Arc<Value>> = std::sync::LazyLock::new(|| {
    let catalog: Value = serde_json::from_str(include_str!("../../../texthook_manifest_v2.json"))
        .expect("invalid embedded engine catalog");
    let entry = catalog["releases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["version"] == BUILD_ENGINE_VERSION)
        .expect("missing build engine pin");
    validated_pin(entry)
        .expect("invalid build engine pin")
        .into()
});

fn validated_pin(entry: &Value) -> Result<Value> {
    let pin = validate_manifest(entry)?;
    let version = pin["version"].as_str().unwrap();
    if pin["archive"]["path"] != format!("versions/{version}/texthook.zip") {
        return Err("The build requires an immutable engine archive".into());
    }
    Ok(pin)
}

impl Engines {
    pub fn new(shared: &Path) -> Self {
        Self::for_pin(shared, BUILD_PIN.clone())
    }
    pub fn with_manifest(shared: &Path, entry: &Value) -> Result<Self> {
        Ok(Self::for_pin(shared, validated_pin(entry)?.into()))
    }
    fn for_pin(shared: &Path, pin: std::sync::Arc<Value>) -> Self {
        Self {
            root: shared
                .join("texthook/builds")
                .join(pin["version"].as_str().unwrap())
                .join(pin["archive"]["sha256"].as_str().unwrap()),
            base_url: "https://r2.gamesentenceminer.com/texthook/zip".into(),
            pin,
        }
    }
    pub fn pin(&self) -> &Value {
        &self.pin
    }
    fn pointer(&self) -> PathBuf {
        self.root.join("texthook_manifest.json")
    }
    pub fn local(&self) -> Option<Value> {
        let raw = read_object(&self.pointer()).ok()?;
        let mut value = validate_manifest(&raw).ok()?;
        if &value != self.pin() || !package(&raw["packageDirectory"]) {
            return None;
        }
        for key in ["packageDirectory", "previousPackageDirectory"] {
            if !raw[key].is_null() {
                if !package(&raw[key]) {
                    return None;
                }
                value[key] = raw[key].clone();
            }
        }
        Some(value)
    }
    pub fn runtime_dir(&self) -> PathBuf {
        self.local()
            .and_then(|v| v["packageDirectory"].as_str().map(|s| self.root.join(s)))
            .unwrap_or(self.root.clone())
    }
    pub fn installed(&self) -> bool {
        self.local().is_some_and(|v| {
            let root = self.root.join(v["packageDirectory"].as_str().unwrap());
            self.pin["files"]
                .as_array()
                .unwrap()
                .iter()
                .all(|f| root.join(f["path"].as_str().unwrap()).is_file())
        })
    }
    pub fn local_status(&self) -> Value {
        let installed = self.installed();
        json!({"installed":installed,"version":installed.then(|| &self.pin["version"]),
            "pinnedVersion":self.pin["version"],"remoteVersion":self.pin["version"],
            "engineVersions":self.pin["engineVersions"],"updateAvailable":false,"automatic":false})
    }
    pub fn check_installed(&self) -> Result<()> {
        if self.pointer().exists() {
            let local = self
                .local()
                .ok_or("Installed engine manifest differs from this build's pin")?;
            let directory = self.root.join(local["packageDirectory"].as_str().unwrap());
            self.assert_directory(&directory)?;
            self.verify_files(&directory)?;
        }
        Ok(())
    }
    pub fn prepare(&self, selected: Option<&str>, event: &dyn Fn(&str, Value)) -> Result<Prepared> {
        if selected.is_some_and(|version| self.pin["version"] != version) {
            return Err(format!(
                "This GSM build requires engine package {}",
                self.pin["version"]
            ));
        }
        let prepared = Prepared {
            directory: self
                .root
                .join("packages")
                .join(uuid::Uuid::new_v4().simple().to_string()),
            manifest: (*self.pin).clone(),
        };
        fs::create_dir_all(&prepared.directory).map_err(|e| e.to_string())?;
        let result = (|| {
            let archive = &prepared.manifest["archive"];
            let name = archive["path"].as_str().unwrap();
            // The downloader atomically renames its temporary file. Use the
            // extended Windows path when the shared data directory is nested.
            let zip = prepared
                .directory
                .canonicalize()
                .map_err(|e| e.to_string())?
                .join("texthook.zip");
            crate::download(
                &format!("{}/{name}", self.base_url),
                &zip,
                archive["sha256"].as_str(),
                &|bytes, total| {
                    event(
                        "progress",
                        json!({"file":name,"fileIndex":0,"totalFiles":1,"bytesDownloaded":bytes,"bytesTotal":total}),
                    )
                },
            )?;
            event("verifying", Value::Null);
            let expected = prepared.manifest["files"]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| f["path"].as_str().unwrap().to_owned())
                .collect();
            crate::extract(&zip, &prepared.directory, Some(&expected))?;
            fs::remove_file(zip).map_err(|e| e.to_string())?;
            self.verify(&prepared)?;
            write_atomic(
                &prepared.directory.join("texthook_manifest.json"),
                &prepared.manifest,
            )?;
            Ok(())
        })();
        if let Err(e) = result {
            let _ = self.discard(&prepared);
            return Err(e);
        }
        Ok(prepared)
    }
    fn assert_directory(&self, path: &Path) -> Result<()> {
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("Invalid package directory")?;
        if path.parent() != Some(self.root.join("packages").as_path())
            || !package(&json!(format!("packages/{name}")))
        {
            return Err("Invalid package directory".into());
        }
        // Never follow a substituted directory outside the owned package tree.
        if path.exists()
            && (fs::symlink_metadata(path)
                .map_err(|e| e.to_string())?
                .file_type()
                .is_symlink()
                || path.canonicalize().map_err(|e| e.to_string())?.parent()
                    != Some(
                        self.root
                            .join("packages")
                            .canonicalize()
                            .map_err(|e| e.to_string())?
                            .as_path(),
                    ))
        {
            return Err("Package path is a link".into());
        }
        Ok(())
    }
    fn verify(&self, p: &Prepared) -> Result<()> {
        self.assert_directory(&p.directory)?;
        if &p.manifest != self.pin() {
            return Err("Engine package differs from the build pin".into());
        }
        self.verify_files(&p.directory)?;
        for file in self.pin["files"].as_array().unwrap() {
            let path = p.directory.join(file["path"].as_str().unwrap());
            fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(path)
                .and_then(|f| f.sync_all())
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    fn verify_files(&self, directory: &Path) -> Result<()> {
        for file in self.pin["files"].as_array().unwrap() {
            let path = directory.join(file["path"].as_str().unwrap());
            if crate::hash(&path)? != file["sha256"].as_str().unwrap() {
                return Err(format!("Engine file SHA-256 mismatch: {}", path.display()));
            }
        }
        Ok(())
    }
    pub fn activate(&self, p: &Prepared) -> Result<()> {
        with_lock(&self.pointer(), || {
            self.verify(p)?;
            let local = self.local();
            let mut next = (*self.pin).clone();
            next["packageDirectory"] = json!(format!(
                "packages/{}",
                p.directory.file_name().unwrap().to_string_lossy()
            ));
            if let Some(local) = local {
                if !local["packageDirectory"].is_null() {
                    next["previousPackageDirectory"] = local["packageDirectory"].clone();
                }
                write_atomic(&self.root.join("texthook_manifest.previous.json"), &local)?;
            }
            write_atomic(&self.pointer(), &next)
        })
    }
    pub fn discard(&self, p: &Prepared) -> Result<()> {
        with_lock(&self.pointer(), || {
            self.assert_directory(&p.directory)?;
            let local = self.local();
            if self.runtime_dir() != p.directory
                && !local
                    .as_ref()
                    .and_then(|v| v["previousPackageDirectory"].as_str())
                    .is_some_and(|s| self.root.join(s) == p.directory)
                && p.directory.exists()
            {
                fs::remove_dir_all(&p.directory).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    }
}
