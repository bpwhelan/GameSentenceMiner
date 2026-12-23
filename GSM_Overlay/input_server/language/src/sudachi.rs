use crate::{vocabulary, Request, VocabularyRequest};
use memmap2::Mmap;
use reqwest::Client as HttpClient;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sudachi::analysis::stateless_tokenizer::StatelessTokenizer;
use sudachi::analysis::{Mode as SudachiMode, Tokenize as SudachiTokenize};
use sudachi::config::Config as SudachiConfig;
use sudachi::dic::build::DictBuilder;
use sudachi::dic::dictionary::JapaneseDictionary;
use sudachi::dic::storage::{Storage as SudachiStorage, SudachiDicData};
use tokio::{sync::Mutex, time};
use tracing::{info, warn};
use zip::ZipArchive;

// sudachi.rs 0.6.10 reads V0 only. Releases >= 202610 are incompatible V1.
// Keep release, engine and checksums together; never resolve "latest" at runtime.
const SUDACHI_DICT_RELEASE: &str = "20260116";
const SUDACHI_IDLE_UNLOAD_AFTER: Duration = Duration::from_secs(5 * 60);
const SUDACHI_IDLE_CHECK_INTERVAL: Duration = Duration::from_secs(30);
const MANAGED_CHARACTER_DICT_STEM: &str = "gsm-characters";
const USER_DICT_CACHE_VERSION: &str = "v1";
// sudachi.rs reserves dic_id 0 for the system dict and 15 for OOV (MAX_DICTIONARIES = 15),
// leaving at most 14 user dictionaries.
const MAX_SUDACHI_USER_DICTS: usize = 14;
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SudachiDictionaryKind {
    Small,
    Core,
    Full,
}

impl SudachiDictionaryKind {
    fn from_value(value: Option<&str>) -> Self {
        match value.map(|v| v.trim().to_ascii_lowercase()) {
            Some(v) if v == "small" => Self::Small,
            Some(v) if v == "core" => Self::Core,
            Some(v) if v == "full" => Self::Full,
            _ => Self::Small,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Small => "small",
            Self::Core => "core",
            Self::Full => "full",
        }
    }

    fn zip_sha256(self) -> &'static str {
        match self {
            Self::Small => "0ac281c48fd9273e5cdfbb7d49d1457579998b5540da711767c6f733c95a6aa9",
            Self::Core => "e80e68c8e7b17e2082341284cffefbc11fb7838b2c318ae280c1690fc1ee1e2f",
            Self::Full => "2a1eda5a0240a42f45daf8003d97df5565c5d252bb2d58e71807bbbd082f7eea",
        }
    }

    fn download_url(self) -> String {
        format!(
            "https://github.com/WorksApplications/SudachiDict/releases/download/v{}/sudachi-dictionary-{}-{}.zip",
            SUDACHI_DICT_RELEASE,
            SUDACHI_DICT_RELEASE,
            self.as_str()
        )
    }

    fn download_sources(self) -> Vec<String> {
        gsm_downloads::sources(&self.download_url(), Some(self.zip_sha256()))
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SudachiMemorySnapshot {
    pub loaded: bool,
    pub edition: String,
    pub storage: &'static str,
    pub file_bytes: u64,
    pub estimated_ram_bytes: Option<u64>,
    pub idle_seconds: Option<u64>,
}

pub struct LanguageService {
    sudachi: Mutex<SudachiService>,
    vocabulary: Arc<StdMutex<Option<vocabulary::Store>>>,
    vocabulary_path: PathBuf,
}

impl LanguageService {
    pub fn new(data_dir: PathBuf, user_dict_dir: PathBuf) -> Self {
        Self {
            sudachi: Mutex::new(SudachiService::new(
                data_dir,
                user_dict_dir,
                sudachi_dictionary_kind_from_env(),
            )),
            vocabulary: Default::default(),
            vocabulary_path: std::env::var_os("GSM_VOCABULARY_DB_PATH")
                .map(PathBuf::from)
                .unwrap_or_else(|| default_gsm_app_data_dir().join("local-vocabulary.sqlite3")),
        }
    }

    pub fn from_env() -> Self {
        Self::new(resolve_sudachi_data_dir(), resolve_sudachi_user_dicts_dir())
    }

    pub fn memory_snapshot(&self) -> Option<SudachiMemorySnapshot> {
        self.sudachi
            .try_lock()
            .ok()
            .map(|service| service.memory_snapshot())
    }

    pub async fn unload_when_idle(service: Weak<Self>) {
        loop {
            time::sleep(SUDACHI_IDLE_CHECK_INTERVAL).await;
            let Some(service) = service.upgrade() else {
                return;
            };
            service
                .sudachi
                .lock()
                .await
                .unload_if_idle(Instant::now(), SUDACHI_IDLE_UNLOAD_AFTER);
        }
    }

    pub async fn release(&self) {
        self.sudachi.lock().await.disable();
    }

    /// Ensure the selected (or default) Sudachi dictionary is downloaded on disk
    /// and verified. Safe to call in the background at startup.
    pub async fn ensure_installed(&self, default_dictionary: &str) -> Result<(), String> {
        let mut service = self.sudachi.lock().await;
        service.refresh_selection_from_disk();
        service.configure_if_unselected(default_dictionary)?;
        if service.dictionary.is_some() {
            return Ok(());
        }
        let path = service.dictionary_path();
        if path.is_file() {
            service.verify_installed_file(&path).await;
            if service.verified_file.is_some() {
                return Ok(());
            }
        }
        if let Err(error) = service.prepare(None).await {
            service.last_error = Some(error.clone());
            return Err(error);
        }
        Ok(())
    }

    /// Snapshot the selected dictionary for a batch. Analysis can run without
    /// holding the service lock, including while the overlay requests readings.
    pub async fn mining_dictionary(
        &self,
        dictionary: &str,
    ) -> Result<crate::mining::MiningDictionary, String> {
        let mut service = self.sudachi.lock().await;
        service.refresh_selection_from_disk();
        service.configure_if_unselected(dictionary)?;
        service.last_request_at = Some(Instant::now());
        service.ensure_tokenizer().await?;
        service
            .dictionary
            .clone()
            .map(crate::mining::MiningDictionary)
            .ok_or_else(|| "Sudachi dictionary unavailable".to_string())
    }

    /// Snapshot the dictionary only if it is already installed on disk. Never
    /// downloads or creates files on disk.
    pub async fn installed_mining_dictionary(
        &self,
        default_dictionary: &str,
    ) -> Result<Option<crate::mining::MiningDictionary>, String> {
        let mut service = self.sudachi.lock().await;
        service.refresh_selection_from_disk();
        let selection_file = service.data_dir.join("sudachi/selection.txt");
        if !selection_file.is_file() {
            let kind = SudachiDictionaryKind::from_value(Some(default_dictionary));
            if service.dictionary_kind != kind {
                service.set_dictionary_kind(kind);
            }
        }
        if !service.dictionary_path().is_file() {
            return Ok(None);
        }
        service.last_request_at = Some(Instant::now());
        service.ensure_tokenizer().await?;
        Ok(service
            .dictionary
            .clone()
            .map(crate::mining::MiningDictionary))
    }

    pub async fn execute(&self, request: Request) -> Result<Value, String> {
        match request {
            Request::Status => {
                let Ok(mut service) = self.sudachi.try_lock() else {
                    return Ok(json!({"type": "sudachi_status", "state": "installing"}));
                };
                // Verify an existing install without pinning the dictionary in memory
                // or resetting the idle unload timer.
                if service.dictionary.is_none() && service.last_error.is_none() {
                    let path = service.dictionary_path();
                    if path.is_file() {
                        service.verify_installed_file(&path).await;
                    }
                }
                Ok(service.status())
            }
            Request::Prepare { dictionary } => {
                let mut service = self.sudachi.lock().await;
                if let Err(error) = service.prepare(dictionary.as_deref()).await {
                    service.last_error = Some(error);
                }
                Ok(service.status())
            }
            Request::Configure { dictionary } => {
                let mut service = self.sudachi.lock().await;
                if let Err(error) = service.configure_if_unselected(&dictionary) {
                    service.last_error = Some(error);
                }
                let mut payload = service.status();
                payload["type"] = json!("sudachi_configuration");
                Ok(payload)
            }
            Request::Analyze { text, furigana } => {
                let dictionary = {
                    let mut service = self.sudachi.lock().await;
                    service.last_request_at = Some(Instant::now());
                    match service.ensure_tokenizer().await {
                        Ok(()) => {
                            service.last_error = None;
                            service.dictionary.clone().ok_or_else(|| {
                                "Sudachi dictionary unavailable. Open Japanese dictionary setup and retry."
                                    .to_string()
                            })?
                        }
                        Err(error) => {
                            service.last_error = Some(error.clone());
                            return Err(format!(
                                "{error}. Open Japanese dictionary setup and retry."
                            ));
                        }
                    }
                };
                // Drop `self.sudachi` before running Sudachi analysis so concurrent
                // lines, blocks, furigana, and desktop indexers execute in parallel.
                let result = tokio::task::spawn_blocking(move || {
                    if furigana {
                        furigana_with_sudachi(&dictionary, &text)
                    } else {
                        tokenize_with_sudachi(&dictionary, &text)
                    }
                })
                .await
                .map_err(|error| {
                    format!(
                        "Sudachi {} task failed: {error}. Open Japanese dictionary setup and retry.",
                        if furigana { "furigana" } else { "tokenization" }
                    )
                })?;
                {
                    let mut service = self.sudachi.lock().await;
                    service.last_request_at = Some(Instant::now());
                    service.last_error = result.as_ref().err().cloned();
                }
                result
                    .map(Value::Array)
                    .map_err(|error| format!("{error}. Open Japanese dictionary setup and retry."))
            }
            Request::Vocabulary { request } => self.vocabulary(request).await,
        }
    }

    async fn vocabulary(&self, request: VocabularyRequest) -> Result<Value, String> {
        request.validate()?;
        let dictionary = if request.requires_dictionary() {
            let mut service = self.sudachi.lock().await;
            service.last_request_at = Some(Instant::now());
            service.ensure_tokenizer().await?;
            service.last_request_at = Some(Instant::now());
            service.dictionary.clone()
        } else {
            None
        };
        let store = self.vocabulary.clone();
        let path = self.vocabulary_path.clone();
        tokio::task::spawn_blocking(move || {
            let mut store = store
                .lock()
                .map_err(|_| "Vocabulary database lock failed")?;
            if store.is_none() {
                if let Some(directory) = path.parent() {
                    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
                }
                *store = Some(vocabulary::Store::open(path)?);
            }
            store.as_mut().unwrap().execute(request, dictionary)
        })
        .await
        .map_err(|error| format!("Local vocabulary task failed: {error}"))?
    }
}

struct SudachiService {
    data_dir: PathBuf,
    user_dict_dir: PathBuf,
    dictionary_kind: SudachiDictionaryKind,
    dictionary: Option<Arc<JapaneseDictionary>>,
    loaded_signature: Option<String>,
    user_dict_source_stamp: Option<String>,
    user_dict_last_checked: Option<Instant>,
    storage_kind: &'static str,
    file_bytes: u64,
    verified_file: Option<(PathBuf, u64, Option<SystemTime>)>,
    last_request_at: Option<Instant>,
    last_error: Option<String>,
}

/// Emit a structured JSON progress message to stdout for Electron to parse.
/// Format: GSMPROGRESS:{"stage":"...","percent":N,"totalBytes":N,"error":"..."}
fn emit_sudachi_progress(stage: &str, percent: u64, total_bytes: Option<u64>, error: Option<&str>) {
    let mut msg = json!({
        "stage": stage,
        "percent": percent,
    });
    if let Some(total) = total_bytes {
        msg["totalBytes"] = json!(total);
    }
    if let Some(err) = error {
        msg["error"] = json!(err);
    }
    // Print to stdout with a recognizable prefix for Electron to parse
    println!("GSMPROGRESS:{}", msg);
}

impl SudachiService {
    fn new(
        data_dir: PathBuf,
        user_dict_dir: PathBuf,
        dictionary_kind: SudachiDictionaryKind,
    ) -> Self {
        let dictionary_kind = fs::read_to_string(data_dir.join("sudachi/selection.txt"))
            .ok()
            .map(|value| SudachiDictionaryKind::from_value(Some(&value)))
            .unwrap_or(dictionary_kind);
        Self {
            data_dir,
            user_dict_dir,
            dictionary_kind,
            dictionary: None,
            loaded_signature: None,
            user_dict_source_stamp: None,
            user_dict_last_checked: None,
            storage_kind: "mmap",
            file_bytes: 0,
            verified_file: None,
            last_request_at: None,
            last_error: None,
        }
    }

    fn memory_snapshot(&self) -> SudachiMemorySnapshot {
        let loaded = self.dictionary.is_some();
        let file_bytes = if loaded && self.file_bytes > 0 {
            self.file_bytes
        } else if loaded {
            fs::metadata(self.dictionary_path())
                .map(|m| m.len())
                .unwrap_or(0)
        } else {
            0
        };
        SudachiMemorySnapshot {
            loaded,
            edition: self.dictionary_kind.as_str().to_string(),
            storage: self.storage_kind,
            file_bytes,
            estimated_ram_bytes: if loaded && self.storage_kind == "heap" {
                Some(file_bytes)
            } else {
                None
            },
            idle_seconds: if loaded {
                Some(
                    self.last_request_at
                        .map(|t| t.elapsed().as_secs())
                        .unwrap_or(0),
                )
            } else {
                None
            },
        }
    }

    fn disable(&mut self) {
        self.dictionary = None;
        self.loaded_signature = None;
        self.user_dict_source_stamp = None;
        self.user_dict_last_checked = None;
        self.storage_kind = "mmap";
        self.file_bytes = 0;
        self.verified_file = None;
        self.last_request_at = None;
        info!("sudachi capability released");
    }

    fn inactivity_expired(
        last_request_at: Option<Instant>,
        now: Instant,
        idle_timeout: Duration,
    ) -> bool {
        last_request_at
            .is_some_and(|last_request| now.saturating_duration_since(last_request) >= idle_timeout)
    }

    fn should_unload_for_inactivity(&self, now: Instant, idle_timeout: Duration) -> bool {
        self.dictionary.is_some()
            && Self::inactivity_expired(self.last_request_at, now, idle_timeout)
    }

    fn unload_if_idle(&mut self, now: Instant, idle_timeout: Duration) -> bool {
        if !self.should_unload_for_inactivity(now, idle_timeout) {
            return false;
        }
        self.dictionary = None;
        self.loaded_signature = None;
        self.user_dict_source_stamp = None;
        self.user_dict_last_checked = None;
        self.storage_kind = "mmap";
        self.file_bytes = 0;
        self.last_request_at = None;
        info!(
            "sudachi dictionary unloaded after {} seconds without requests",
            idle_timeout.as_secs()
        );
        true
    }

    fn refresh_selection_from_disk(&mut self) {
        if let Ok(value) = fs::read_to_string(self.data_dir.join("sudachi/selection.txt")) {
            let kind = SudachiDictionaryKind::from_value(Some(&value));
            if kind != self.dictionary_kind {
                self.set_dictionary_kind(kind);
            }
        }
    }

    fn set_dictionary_kind(&mut self, dictionary_kind: SudachiDictionaryKind) {
        if self.dictionary_kind == dictionary_kind {
            return;
        }
        self.disable();
        self.dictionary_kind = dictionary_kind;
        self.last_error = None;
        info!(
            "sudachi dictionary selection changed to {}",
            self.dictionary_kind.as_str()
        );
    }

    async fn verify_installed_file(&mut self, path: &Path) {
        let Ok(meta) = fs::metadata(path) else {
            return;
        };
        let len = meta.len();
        let modified = meta.modified().ok();
        if self
            .verified_file
            .as_ref()
            .is_some_and(|(p, l, m)| p == path && *l == len && *m == modified)
        {
            return;
        }
        let check_path = path.to_path_buf();
        let check = tokio::task::spawn_blocking(move || load_sudachi_dictionary(&check_path, &[]).map(|_| ()))
            .await;
        match check {
            Ok(Ok(())) => {
                self.file_bytes = len;
                self.verified_file = Some((path.to_path_buf(), len, modified));
            }
            Ok(Err(error)) => {
                self.verified_file = None;
                self.last_error = Some(error);
            }
            Err(error) => {
                self.verified_file = None;
                self.last_error = Some(format!("sudachi dictionary task failed: {error}"));
            }
        }
    }

    async fn ensure_tokenizer(&mut self) -> Result<(), String> {
        const USER_DICT_CHECK_COOLDOWN: Duration = Duration::from_secs(2);
        if self.dictionary.is_some()
            && self.user_dict_source_stamp.is_some()
            && self
                .user_dict_last_checked
                .is_some_and(|checked| checked.elapsed() < USER_DICT_CHECK_COOLDOWN)
        {
            return Ok(());
        }
        let dict_path = self.dictionary_path();
        if !dict_path.is_file() {
            return Err("Sudachi dictionary setup is required".to_string());
        }
        let user_dict_dir = self.user_dict_dir.clone();
        let dict_path_for_stamp = dict_path.clone();
        let source_stamp = tokio::task::spawn_blocking(move || {
            build_user_dict_source_stamp(&dict_path_for_stamp, &user_dict_dir)
        })
        .await
        .map_err(|e| format!("sudachi dictionary task failed: {e}"))??;
        if self.dictionary.is_some()
            && self.user_dict_source_stamp.as_deref() == Some(source_stamp.as_str())
        {
            self.user_dict_last_checked = Some(Instant::now());
            return Ok(());
        }
        let user_dict_dir = self.user_dict_dir.clone();
        let dict_path_for_user_dicts = dict_path.clone();
        let (user_dict_paths, signature) = tokio::task::spawn_blocking(move || {
            prepare_sudachi_user_dictionaries(&dict_path_for_user_dicts, &user_dict_dir)
        })
        .await
        .map_err(|e| format!("sudachi dictionary task failed: {e}"))??;
        self.user_dict_source_stamp = Some(source_stamp);
        self.user_dict_last_checked = Some(Instant::now());
        if self.dictionary.is_some() && self.loaded_signature.as_deref() == Some(signature.as_str())
        {
            return Ok(());
        }
        let dict_path_for_load = dict_path.clone();
        let (dictionary, storage_kind, file_bytes) = tokio::task::spawn_blocking(move || {
            let (dictionary, storage_kind) =
                load_sudachi_dictionary_with_storage(&dict_path_for_load, &user_dict_paths)?;
            let mut total_bytes = fs::metadata(&dict_path_for_load)
                .map(|m| m.len())
                .unwrap_or(0);
            for user_path in &user_dict_paths {
                total_bytes = total_bytes.saturating_add(
                    fs::metadata(user_path).map(|m| m.len()).unwrap_or(0),
                );
            }
            Ok::<_, String>((dictionary, storage_kind, total_bytes))
        })
        .await
        .map_err(|e| format!("sudachi dictionary task failed: {e}"))??;
        self.dictionary = Some(dictionary);
        self.loaded_signature = Some(signature);
        self.storage_kind = storage_kind;
        self.file_bytes = file_bytes;
        self.last_error = None;
        Ok(())
    }

    fn dictionary_path(&self) -> PathBuf {
        self.data_dir
            .join("sudachi")
            .join(format!(
                "v{}-{}",
                SUDACHI_DICT_RELEASE,
                self.dictionary_kind.as_str()
            ))
            .join(format!("system_{}.dic", self.dictionary_kind.as_str()))
    }

    fn persist_selection(&self) -> Result<(), String> {
        let root = self.data_dir.join("sudachi");
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let temporary = root.join("selection.tmp");
        fs::write(&temporary, self.dictionary_kind.as_str()).map_err(|e| e.to_string())?;
        fs::rename(temporary, root.join("selection.txt")).map_err(|e| e.to_string())
    }

    fn configure_if_unselected(&mut self, dictionary: &str) -> Result<(), String> {
        if !self.data_dir.join("sudachi/selection.txt").is_file() {
            self.set_dictionary_kind(SudachiDictionaryKind::from_value(Some(dictionary)));
            self.persist_selection()?;
        }
        Ok(())
    }

    fn status(&self) -> Value {
        json!({
            "type": "sudachi_status",
            "dictionary": self.dictionary_kind.as_str(),
            "release": SUDACHI_DICT_RELEASE,
            "state": if self.last_error.is_some() { "error" } else if self.dictionary.is_some() { "ready" }
                else if self.dictionary_path().is_file() { "installed" } else { "setup_required" },
            "error": self.last_error,
        })
    }

    async fn prepare(&mut self, dictionary: Option<&str>) -> Result<(), String> {
        self.user_dict_source_stamp = None;
        self.user_dict_last_checked = None;
        if let Some(kind) = dictionary {
            if !matches!(kind, "small" | "core" | "full") {
                return Err("Choose a valid Sudachi dictionary: small, core, or full".to_string());
            }
            self.set_dictionary_kind(SudachiDictionaryKind::from_value(Some(kind)));
        }
        self.persist_selection()?;
        self.last_error = None;
        // Only explicit setup can replace an unreadable system dictionary.
        let path = self.dictionary_path();
        if path.is_file() {
            let check_path = path.clone();
            let valid = tokio::task::spawn_blocking(move || {
                load_sudachi_dictionary(&check_path, &[]).is_ok()
            })
            .await
            .map_err(|e| e.to_string())?;
            if !valid {
                self.disable();
                fs::remove_file(&path).map_err(|e| e.to_string())?;
            }
        }
        self.ensure_dictionary().await?;
        self.ensure_tokenizer().await?;
        self.last_request_at = Some(Instant::now());
        Ok(())
    }

    async fn ensure_dictionary(&self) -> Result<PathBuf, String> {
        let dict_path = self.dictionary_path();
        let version_dir = dict_path.parent().expect("dictionary parent");
        if dict_path.is_file() {
            emit_sudachi_progress("ready", 100, None, None);
            return Ok(dict_path);
        }

        fs::create_dir_all(version_dir)
            .map_err(|e| format!("failed to create Sudachi data directory: {e}"))?;

        info!(
            "downloading Sudachi dictionary {} ({})",
            SUDACHI_DICT_RELEASE,
            self.dictionary_kind.as_str()
        );
        let (archive, total_size) = time::timeout(
            Duration::from_secs(15 * 60),
            download_sudachi_archive(
                version_dir,
                &self.dictionary_kind.download_sources(),
                self.dictionary_kind.zip_sha256(),
            ),
        )
        .await
        .unwrap_or_else(|_| Err("Sudachi dictionary download timed out".to_owned()))
        .inspect_err(|msg| emit_sudachi_progress("error", 0, None, Some(msg)))?;

        emit_sudachi_progress("extracting", 100, total_size, None);
        let dict_path_for_extract = dict_path.clone();
        tokio::task::spawn_blocking(move || {
            extract_sudachi_dictionary_from_file(&archive, &dict_path_for_extract)
        })
        .await
        .map_err(|e| {
            let msg = format!("Sudachi extraction task failed: {e}");
            emit_sudachi_progress("error", 0, None, Some(&msg));
            msg
        })??;

        emit_sudachi_progress("done", 100, total_size, None);
        info!("Sudachi dictionary ready at {}", dict_path.display());
        Ok(dict_path)
    }

    #[allow(dead_code)]
    async fn tokenize(&mut self, text: &str) -> Result<Vec<Value>, String> {
        self.last_request_at = Some(Instant::now());
        self.ensure_tokenizer().await?;
        let dictionary = self
            .dictionary
            .as_ref()
            .ok_or_else(|| "Sudachi dictionary unavailable".to_string())?;
        let text = text.to_string();
        let result = tokio::task::spawn_blocking({
            let dictionary = dictionary.clone();
            move || tokenize_with_sudachi(&dictionary, &text)
        })
        .await
        .map_err(|e| format!("Sudachi tokenization task failed: {e}"))?;
        self.last_request_at = Some(Instant::now());
        result
    }

    #[allow(dead_code)]
    async fn furigana(&mut self, text: &str) -> Result<Vec<Value>, String> {
        self.last_request_at = Some(Instant::now());
        self.ensure_tokenizer().await?;
        let dictionary = self
            .dictionary
            .as_ref()
            .ok_or_else(|| "Sudachi dictionary unavailable".to_string())?;
        let text = text.to_string();
        let result = tokio::task::spawn_blocking({
            let dictionary = dictionary.clone();
            move || furigana_with_sudachi(&dictionary, &text)
        })
        .await
        .map_err(|e| format!("Sudachi furigana task failed: {e}"))?;
        self.last_request_at = Some(Instant::now());
        result
    }
}

// Keep the transfer async so cancelling setup drops the request and temporary file.
async fn download_sudachi_archive(
    version_dir: &Path,
    sources: &[String],
    expected: &str,
) -> Result<(tempfile::TempPath, Option<u64>), String> {
    gsm_downloads::ensure_tls_provider();
    let client = HttpClient::builder()
        .user_agent("gsm-overlay-server/0.1.0")
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("failed to build Sudachi HTTP client: {e}"))?;
    let mut errors = Vec::new();
    'sources: for url in sources {
        emit_sudachi_progress("downloading", 0, None, None);
        let mut response = match client.get(url).send().await {
            Ok(response) if response.status() == reqwest::StatusCode::OK => response,
            Ok(response) => {
                errors.push(format!("HTTP {}", response.status()));
                continue;
            }
            Err(e) => {
                errors.push(e.to_string());
                continue;
            }
        };
        let total_size = response.content_length();
        if total_size.is_some_and(|size| size > gsm_downloads::MAX_BYTES) {
            errors.push("Sudachi dictionary archive exceeds the size limit".to_owned());
            continue;
        }
        let archive = tempfile::NamedTempFile::new_in(version_dir)
            .map_err(|e| format!("failed to create Sudachi download file: {e}"))?;
        let mut writer = BufWriter::with_capacity(64 * 1024, archive.as_file());
        let mut hasher = Sha256::new();
        let mut downloaded = 0u64;
        let mut last_progress_pct = 0;
        loop {
            let chunk = match response.chunk().await {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break,
                Err(e) => {
                    errors.push(e.to_string());
                    continue 'sources;
                }
            };
            downloaded += chunk.len() as u64;
            if downloaded > gsm_downloads::MAX_BYTES {
                errors.push("Sudachi dictionary archive exceeds the size limit".to_owned());
                continue 'sources;
            }
            hasher.update(&chunk);
            writer
                .write_all(&chunk)
                .map_err(|e| format!("failed to write Sudachi dictionary archive: {e}"))?;
            if let Some(pct) = total_size.and_then(|total| (downloaded * 100).checked_div(total)) {
                if pct >= last_progress_pct + 2 || pct == 100 {
                    emit_sudachi_progress("downloading", pct, total_size, None);
                    last_progress_pct = pct;
                }
            }
        }
        writer
            .flush()
            .map_err(|e| format!("failed to flush Sudachi dictionary archive: {e}"))?;
        drop(writer);
        emit_sudachi_progress("verifying", 100, total_size, None);
        let digest = format_sha256_hex(&hasher.finalize());
        if digest == expected {
            return Ok((archive.into_temp_path(), total_size));
        }
        errors.push(format!(
            "Sudachi dictionary checksum mismatch: expected {expected}, got {digest}"
        ));
    }
    Err(format!(
        "failed to download Sudachi dictionary: {}",
        errors.join("; ")
    ))
}

fn sudachi_dictionary_kind_from_env() -> SudachiDictionaryKind {
    SudachiDictionaryKind::from_value(std::env::var("GSM_SUDACHI_DICT_KIND").ok().as_deref())
}

fn resolve_sudachi_data_dir() -> PathBuf {
    std::env::var("GSM_SUDACHI_DATA_PATH")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_gsm_app_data_dir)
}

fn default_gsm_app_data_dir() -> PathBuf {
    if cfg!(windows) {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let trimmed = appdata.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("GameSentenceMiner");
            }
        }
    } else {
        if let Ok(config_home) = std::env::var("XDG_CONFIG_HOME") {
            let trimmed = config_home.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed).join("GameSentenceMiner");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed)
                    .join(".config")
                    .join("GameSentenceMiner");
            }
        }
    }

    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("GameSentenceMiner")
}

fn resolve_sudachi_user_dicts_dir() -> PathBuf {
    if let Ok(path) = std::env::var("GSM_SUDACHI_USER_DICTS_PATH") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    default_gsm_app_data_dir()
        .join("dictionaries")
        .join("sudachi")
}

fn format_sha256_hex(digest: &[u8]) -> String {
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn sha256_hex(bytes: &[u8]) -> String {
    format_sha256_hex(&Sha256::digest(bytes))
}

fn extract_sudachi_dictionary_from_file(zip_path: &Path, dict_path: &Path) -> Result<(), String> {
    let parent = dict_path
        .parent()
        .ok_or_else(|| format!("invalid Sudachi dictionary path: {}", dict_path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("failed to create Sudachi parent directory: {e}"))?;

    let file_name = dict_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            format!(
                "invalid Sudachi dictionary filename: {}",
                dict_path.display()
            )
        })?;
    let partial_path = dict_path.with_file_name(format!("{file_name}.{}.part", std::process::id()));
    if partial_path.exists() {
        let _ = fs::remove_file(&partial_path);
    }
    struct PartialGuard(PathBuf);
    impl Drop for PartialGuard {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    let _partial_guard = PartialGuard(partial_path.clone());

    let reader = File::open(zip_path)
        .map_err(|e| format!("failed to open Sudachi zip archive: {e}"))?;
    let mut archive =
        ZipArchive::new(reader).map_err(|e| format!("failed to open Sudachi zip archive: {e}"))?;

    for idx in 0..archive.len() {
        let mut entry = archive
            .by_index(idx)
            .map_err(|e| format!("failed to read Sudachi zip entry {idx}: {e}"))?;
        if entry.is_dir() {
            continue;
        }

        let entry_name = entry
            .name()
            .map_err(|e| format!("failed to read Sudachi zip entry name {idx}: {e}"))?
            .replace('\\', "/");
        if !entry_name.ends_with(".dic") || !entry_name.contains("system_") {
            continue;
        }

        let mut out = fs::File::create(&partial_path)
            .map_err(|e| format!("failed to create Sudachi dictionary file: {e}"))?;
        std::io::copy(&mut entry, &mut out)
            .map_err(|e| format!("failed to extract Sudachi dictionary: {e}"))?;
        out.flush()
            .map_err(|e| format!("failed to flush Sudachi dictionary: {e}"))?;
        drop(out);
        if let Err(err) = fs::rename(&partial_path, dict_path) {
            if dict_path.is_file() {
                return Ok(());
            }
            return Err(format!("failed to finalize Sudachi dictionary file: {err}"));
        }
        return Ok(());
    }

    Err("Sudachi archive did not contain a system_*.dic entry".to_string())
}

fn file_timestamp_nanos(path: &Path) -> Result<u128, String> {
    let modified = fs::metadata(path)
        .map_err(|e| format!("failed to read metadata for {}: {e}", path.display()))?
        .modified()
        .map_err(|e| format!("failed to read modified time for {}: {e}", path.display()))?;
    let duration = modified
        .duration_since(UNIX_EPOCH)
        .map_err(|e| format!("invalid modified time for {}: {e}", path.display()))?;
    Ok(duration.as_nanos())
}

fn user_dict_stamp_path(dic_path: &Path) -> PathBuf {
    dic_path.with_extension("src.sha256")
}

fn parse_csv_record(line: &str) -> Vec<String> {
    let mut fields = Vec::new();
    let mut current = String::new();
    let mut chars = line.chars().peekable();
    let mut in_quotes = false;
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    current.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                current.push(ch);
            }
        } else if ch == '"' && current.is_empty() {
            in_quotes = true;
        } else if ch == ',' {
            fields.push(std::mem::take(&mut current));
        } else {
            current.push(ch);
        }
    }
    fields.push(current);
    fields
}

fn write_csv_record(out: &mut String, fields: &[String]) {
    for (idx, field) in fields.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        if field.contains([',', '"', '\n', '\r']) {
            out.push('"');
            for ch in field.chars() {
                if ch == '"' {
                    out.push('"');
                }
                out.push(ch);
            }
            out.push('"');
        } else {
            out.push_str(field);
        }
    }
    out.push('\n');
}

/// Filter and calibrate GSM's managed character CSV against the active system
/// dictionary so character names improve furigana & tokenization without
/// overriding already-accurate system words, common kana words, or non-nouns.
fn calibrate_managed_character_csv(
    csv_bytes: &[u8],
    system_dictionary: &Arc<JapaneseDictionary>,
) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(csv_bytes).ok()?;
    let tokenizer = StatelessTokenizer::new(system_dictionary.clone());
    let lexicon = system_dictionary.lexicon();
    let grammar = system_dictionary.grammar();
    let max_left = grammar.conn_matrix().num_left() as i16;
    let max_right = grammar.conn_matrix().num_right() as i16;

    let mut out = String::new();
    let mut kept = 0usize;

    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let mut fields = parse_csv_record(line);
        if fields.len() < 19 {
            continue;
        }
        let surface = fields[0].trim().to_owned();
        let reading = fields[11].trim().to_owned();
        if surface.chars().count() < 2 || reading.is_empty() {
            continue;
        }
        let Ok(left_id) = fields[1].trim().parse::<i16>() else {
            continue;
        };
        let Ok(right_id) = fields[2].trim().parse::<i16>() else {
            continue;
        };
        if left_id < 0 || left_id >= max_left || right_id < 0 || right_id >= max_right {
            continue;
        }

        // Skip entries that the system dictionary already tokenizes as a single
        // token with the exact same reading (preserves natural POS and costs).
        if let Ok(morphemes) = tokenizer.tokenize(&surface, SudachiMode::B, false) {
            if morphemes.len() == 1 && morphemes.get(0).reading_form() == reading {
                continue;
            }
        }

        let mut has_exact_match = false;
        let mut has_non_noun = false;
        let mut min_noun_cost: Option<i16> = None;

        for entry in lexicon.lookup(surface.as_bytes(), 0) {
            if entry.end != surface.len() {
                continue;
            }
            let Ok(info) = lexicon.get_word_info(entry.word_id) else {
                continue;
            };
            let pos_primary = grammar
                .pos_list
                .get(info.pos_id() as usize)
                .and_then(|pos| pos.first())
                .map(String::as_str);
            let (_, _, word_cost) = lexicon.get_word_param(entry.word_id);
            has_exact_match = true;
            if pos_primary != Some("名詞") {
                has_non_noun = true;
            } else {
                min_noun_cost = Some(min_noun_cost.map_or(word_cost, |c| c.min(word_cost)));
            }
        }

        // Never override verbs, adjectives, adverbs, particles, etc.
        if has_non_noun {
            continue;
        }
        let kanji = has_kanji(&surface);
        // Kana-only words that already tokenize as a single system entry never need overrides.
        if !kanji
            && has_exact_match
            && tokenizer
                .tokenize(&surface, SudachiMode::B, false)
                .is_ok_and(|m| m.len() == 1)
        {
            continue;
        }

        let calibrated_cost: i16 = match min_noun_cost {
            Some(sys_cost) => sys_cost.saturating_sub(500).clamp(1500, 6000),
            None if kanji => 4000,
            None => 4500,
        };
        fields[3] = calibrated_cost.to_string();
        write_csv_record(&mut out, &fields);
        kept += 1;
    }

    (kept > 0).then(|| out.into_bytes())
}

fn collect_sorted_paths(dir: &Path, extension: &str) -> Result<Vec<PathBuf>, String> {
    if !dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut paths = Vec::new();
    for entry in
        fs::read_dir(dir).map_err(|e| format!("failed to read directory {}: {e}", dir.display()))?
    {
        let entry = entry.map_err(|e| format!("failed to read directory entry: {e}"))?;
        let path = entry.path();
        if path
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.eq_ignore_ascii_case(extension))
            .unwrap_or(false)
        {
            paths.push(path);
        }
    }
    paths.sort();
    Ok(paths)
}

fn compile_user_dictionary_bytes(
    csv_bytes: &[u8],
    source_label: &str,
    dic_path: &Path,
    system_dictionary: &Arc<JapaneseDictionary>,
) -> Result<(), String> {
    if let Some(parent) = dic_path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            format!(
                "failed to create Sudachi user dictionary directory {}: {e}",
                parent.display()
            )
        })?;
    }

    let partial_path = dic_path.with_extension("dic.part");
    if partial_path.exists() {
        let _ = fs::remove_file(&partial_path);
    }

    let file = File::create(&partial_path).map_err(|e| {
        format!(
            "failed to create temporary Sudachi user dictionary {}: {e}",
            partial_path.display()
        )
    })?;
    let mut writer = BufWriter::with_capacity(16 * 1024, file);
    let mut builder = DictBuilder::new_user(system_dictionary.as_ref());
    builder.set_description(format!("GSM user dictionary ({source_label})"));
    builder.read_lexicon(csv_bytes).map_err(|e| {
        format!("failed to read Sudachi user dictionary CSV {source_label}: {e}")
    })?;
    builder.resolve().map_err(|e| {
        format!("failed to resolve Sudachi user dictionary CSV {source_label}: {e}")
    })?;
    builder.compile(&mut writer).map_err(|e| {
        format!("failed to compile Sudachi user dictionary CSV {source_label}: {e}")
    })?;
    writer.flush().map_err(|e| {
        format!(
            "failed to flush Sudachi user dictionary {}: {e}",
            dic_path.display()
        )
    })?;
    drop(writer);
    fs::rename(&partial_path, dic_path).map_err(|e| {
        format!(
            "failed to finalize Sudachi user dictionary {}: {e}",
            dic_path.display()
        )
    })?;
    Ok(())
}

fn build_dictionary_signature(
    dict_path: &Path,
    user_dict_paths: &[PathBuf],
) -> Result<String, String> {
    let system_meta = fs::metadata(dict_path)
        .map_err(|e| format!("failed to read metadata for {}: {e}", dict_path.display()))?;
    let system_stamp = file_timestamp_nanos(dict_path)?;
    let mut parts = vec![format!(
        "{}:{}:{}",
        dict_path.display(),
        system_meta.len(),
        system_stamp
    )];

    for path in user_dict_paths {
        let meta = fs::metadata(path)
            .map_err(|e| format!("failed to read metadata for {}: {e}", path.display()))?;
        let stamp = file_timestamp_nanos(path)?;
        parts.push(format!("{}:{}:{}", path.display(), meta.len(), stamp));
    }

    Ok(parts.join("|"))
}

fn build_user_dict_source_stamp(
    dict_path: &Path,
    user_dict_dir: &Path,
) -> Result<String, String> {
    let csv_dir = user_dict_dir.join("csv");
    let csv_paths = collect_sorted_paths(&csv_dir, "csv")?;
    build_dictionary_signature(dict_path, &csv_paths)
}

fn prepare_sudachi_user_dictionaries(
    dict_path: &Path,
    user_dict_dir: &Path,
) -> Result<(Vec<PathBuf>, String), String> {
    let csv_dir = user_dict_dir.join("csv");
    let system_signature = build_dictionary_signature(dict_path, &[])?;
    let dic_dir = user_dict_dir
        .join("dic")
        .join(sha256_hex(system_signature.as_bytes()));
    let mut csv_paths = collect_sorted_paths(&csv_dir, "csv")?;

    let managed_present = csv_paths.iter().any(|p| {
        p.file_stem()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s == MANAGED_CHARACTER_DICT_STEM)
    });
    if !managed_present && dic_dir.is_dir() {
        let stale_dic = dic_dir.join(format!("{MANAGED_CHARACTER_DICT_STEM}.dic"));
        let stale_stamp = user_dict_stamp_path(&stale_dic);
        if stale_dic.is_file() {
            let _ = fs::remove_file(&stale_dic);
        }
        if stale_stamp.is_file() {
            let _ = fs::remove_file(&stale_stamp);
        }
    }

    if csv_paths.is_empty() {
        return Ok((Vec::new(), system_signature));
    }

    if csv_paths.len() > MAX_SUDACHI_USER_DICTS {
        // Keep GSM's managed character dictionary first, then deterministic sorted manual CSVs.
        csv_paths.sort_by(|a, b| {
            let a_managed = a.file_stem().and_then(|s| s.to_str()) == Some(MANAGED_CHARACTER_DICT_STEM);
            let b_managed = b.file_stem().and_then(|s| s.to_str()) == Some(MANAGED_CHARACTER_DICT_STEM);
            b_managed.cmp(&a_managed).then_with(|| a.cmp(b))
        });
        warn!(
            "found {} Sudachi user dictionary CSVs; loading at most {} due to Sudachi engine limit",
            csv_paths.len(),
            MAX_SUDACHI_USER_DICTS
        );
        csv_paths.truncate(MAX_SUDACHI_USER_DICTS);
    }

    fs::create_dir_all(&dic_dir)
        .map_err(|e| format!("failed to create Sudachi user dictionary directory: {e}"))?;
    let mut system_dictionary = None;
    let mut compiled_paths = Vec::new();

    for csv_path in csv_paths {
        let Some(stem) = csv_path.file_stem().and_then(|value| value.to_str()) else {
            warn!(
                "skipping Sudachi user dictionary CSV with invalid filename: {}",
                csv_path.display()
            );
            continue;
        };
        let is_managed = stem == MANAGED_CHARACTER_DICT_STEM;
        let dic_path = dic_dir.join(format!("{stem}.dic"));
        let stamp_path = user_dict_stamp_path(&dic_path);
        let csv_bytes = fs::read(&csv_path).map_err(|e| {
            format!(
                "failed to read Sudachi user dictionary CSV {}: {e}",
                csv_path.display()
            )
        })?;
        let source_stamp = format!(
            "{}:{}:{}",
            sha256_hex(&csv_bytes),
            USER_DICT_CACHE_VERSION,
            if is_managed { "managed" } else { "manual" }
        );
        let empty_stamp = format!("{source_stamp}:empty");
        let existing_stamp = fs::read_to_string(&stamp_path).ok();

        if is_managed && existing_stamp.as_deref() == Some(empty_stamp.as_str()) && !dic_path.is_file() {
            continue;
        }
        let rebuild = !dic_path.is_file() || existing_stamp.as_deref() != Some(source_stamp.as_str());
        if rebuild {
            if system_dictionary.is_none() {
                system_dictionary = Some(load_sudachi_dictionary(dict_path, &[])?);
            }
            if dic_path.exists() {
                let _ = fs::remove_file(&dic_path);
            }
            let source_label = csv_path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or(stem);
            if is_managed {
                match calibrate_managed_character_csv(
                    &csv_bytes,
                    system_dictionary.as_ref().unwrap(),
                ) {
                    Some(calibrated) => {
                        match compile_user_dictionary_bytes(
                            &calibrated,
                            source_label,
                            &dic_path,
                            system_dictionary.as_ref().unwrap(),
                        ) {
                            Ok(()) => {
                                let _ = fs::write(&stamp_path, &source_stamp);
                                info!(
                                    "compiled managed Sudachi character dictionary {} -> {}",
                                    csv_path.display(),
                                    dic_path.display()
                                );
                            }
                            Err(error) => {
                                // Never let a managed character dictionary break Sudachi globally.
                                warn!(
                                    "skipping managed Sudachi character dictionary due to compile error: {error}"
                                );
                                let _ = fs::remove_file(&dic_path);
                                continue;
                            }
                        }
                    }
                    None => {
                        let _ = fs::write(&stamp_path, &empty_stamp);
                        continue;
                    }
                }
            } else {
                compile_user_dictionary_bytes(
                    &csv_bytes,
                    source_label,
                    &dic_path,
                    system_dictionary.as_ref().unwrap(),
                )?;
                let _ = fs::write(&stamp_path, &source_stamp);
                info!(
                    "compiled Sudachi user dictionary {} -> {}",
                    csv_path.display(),
                    dic_path.display()
                );
            }
        }

        if dic_path.is_file() {
            compiled_paths.push(dic_path);
        }
    }

    compiled_paths.sort();
    let signature = build_dictionary_signature(dict_path, &compiled_paths)?;
    Ok((compiled_paths, signature))
}

pub(crate) fn load_sudachi_dictionary_with_storage(
    dict_path: &Path,
    user_dict_paths: &[PathBuf],
) -> Result<(Arc<JapaneseDictionary>, &'static str), String> {
    let config = SudachiConfig::new_embedded()
        .map_err(|e| format!("failed to build Sudachi embedded config: {e}"))?
        .with_system_dic(dict_path.to_path_buf());
    let (system_storage, storage_kind) = match File::open(dict_path)
        .ok()
        .and_then(|file| unsafe { Mmap::map(&file) }.ok())
    {
        Some(mmap) => (SudachiStorage::File(mmap), "mmap"),
        None => {
            let dictionary_bytes = fs::read(dict_path)
                .map_err(|e| format!("failed to read Sudachi dictionary: {e}"))?;
            (SudachiStorage::Owned(dictionary_bytes), "heap")
        }
    };
    let mut storage = SudachiDicData::new(system_storage);
    // User dictionaries stay small and are owned in RAM so CSV recompilation
    // on Windows never collides with a memory-mapped file lock.
    for user_dict_path in user_dict_paths {
        let user_dict_bytes = fs::read(user_dict_path).map_err(|e| {
            format!(
                "failed to read Sudachi user dictionary {}: {e}",
                user_dict_path.display()
            )
        })?;
        storage.add_user(SudachiStorage::Owned(user_dict_bytes));
    }
    let dictionary = JapaneseDictionary::from_cfg_storage_with_embedded_chardef(&config, storage)
        .map_err(|e| format!("failed to load Sudachi dictionary: {e}"))?;
    Ok((Arc::new(dictionary), storage_kind))
}

pub(crate) fn load_sudachi_dictionary(
    dict_path: &Path,
    user_dict_paths: &[PathBuf],
) -> Result<Arc<JapaneseDictionary>, String> {
    load_sudachi_dictionary_with_storage(dict_path, user_dict_paths).map(|(dict, _)| dict)
}

fn has_kanji(text: &str) -> bool {
    text.chars().any(|ch| {
        matches!(
            ch as u32,
            0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2A6DF
        )
    })
}

fn katakana_to_hiragana(text: &str) -> String {
    text.chars()
        .map(|ch| match ch as u32 {
            0x30A1..=0x30F6 => char::from_u32((ch as u32) - 0x60).unwrap_or(ch),
            _ => ch,
        })
        .collect()
}

fn tokenize_with_sudachi(
    dictionary: &Arc<JapaneseDictionary>,
    text: &str,
) -> Result<Vec<Value>, String> {
    let tokenizer = StatelessTokenizer::new(dictionary.clone());
    let morphemes = tokenizer
        .tokenize(text, SudachiMode::B, false)
        .map_err(|e| format!("Sudachi tokenize failed: {e}"))?;

    let mut tokens = Vec::with_capacity(morphemes.len());
    for morpheme in morphemes.iter() {
        let word = morpheme.surface().to_string();
        if word.trim().is_empty() {
            continue;
        }

        let reading = morpheme.reading_form();
        let headword = morpheme.dictionary_form();
        let pos = morpheme.part_of_speech().join(",");
        let mut token = json!({
            "word": word,
            "start": morpheme.begin_c(),
            "end": morpheme.end_c(),
            "headword": headword,
            "pos": pos,
        });
        if !reading.is_empty() {
            token["reading"] = json!(reading);
        }
        tokens.push(token);
    }

    Ok(tokens)
}

fn furigana_with_sudachi(
    dictionary: &Arc<JapaneseDictionary>,
    text: &str,
) -> Result<Vec<Value>, String> {
    let tokenizer = StatelessTokenizer::new(dictionary.clone());
    let morphemes = tokenizer
        .tokenize(text, SudachiMode::B, false)
        .map_err(|e| format!("Sudachi furigana tokenize failed: {e}"))?;

    let mut segments = Vec::with_capacity(morphemes.len());
    for morpheme in morphemes.iter() {
        let segment_text = morpheme.surface().to_string();
        let mut reading = None;
        if has_kanji(&segment_text) {
            let converted = katakana_to_hiragana(morpheme.reading_form());
            if !converted.is_empty() && converted != segment_text {
                reading = Some(converted);
            }
        }

        segments.push(json!({
            "text": segment_text,
            "start": morpheme.begin_c(),
            "end": morpheme.end_c(),
            "hasReading": reading.is_some(),
            "reading": reading,
        }));
    }

    Ok(segments)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn katakana_readings_convert_to_hiragana() {
        assert_eq!(katakana_to_hiragana("キンチョウ"), "きんちょう");
        assert_eq!(katakana_to_hiragana("ゲーム"), "げーむ");
    }

    #[test]
    fn kanji_detection_matches_japanese_text() {
        assert!(has_kanji("緊張気味"));
        assert!(!has_kanji("きんちょう"));
    }

    #[tokio::test]
    async fn missing_dictionary_is_setup_required_without_network_or_fallback() {
        let root = std::env::temp_dir().join(format!("gsm-sudachi-missing-{}", std::process::id()));
        let mut service = SudachiService::new(
            root.clone(),
            root.join("user"),
            SudachiDictionaryKind::Small,
        );
        assert_eq!(service.status()["state"], "setup_required");
        assert!(service
            .tokenize("test")
            .await
            .unwrap_err()
            .contains("setup"));
        assert!(service
            .furigana("test")
            .await
            .unwrap_err()
            .contains("setup"));
        assert!(
            !root.exists(),
            "ordinary analysis must not create download files"
        );
    }

    #[tokio::test]
    async fn invalid_dictionary_is_not_replaced_by_ordinary_analysis() {
        let root = std::env::temp_dir().join(format!("gsm-sudachi-invalid-{}", std::process::id()));
        let mut service = SudachiService::new(
            root.clone(),
            root.join("user"),
            SudachiDictionaryKind::Small,
        );
        let dictionary = service.dictionary_path();
        fs::create_dir_all(dictionary.parent().unwrap()).unwrap();
        fs::write(&dictionary, vec![0u8; 512]).unwrap();
        assert!(service.ensure_tokenizer().await.is_err());
        assert_eq!(fs::read(&dictionary).unwrap(), vec![0u8; 512]);
        assert!(service.prepare(Some("unknown")).await.is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires GSM_TEST_SUDACHI_DICTIONARY pointing to an installed system dictionary"]
    fn real_sudachi_user_dictionary_compiles_and_reuses_selected_system() {
        let system = PathBuf::from(std::env::var("GSM_TEST_SUDACHI_DICTIONARY").unwrap());
        let root = std::env::temp_dir().join(format!("gsm-sudachi-user-{}", std::process::id()));
        fs::create_dir_all(root.join("csv")).unwrap();
        let source = "試験辞書語,4787,4787,-10000,試験辞書語,名詞,固有名詞,人名,一般,*,*,シケンジショゴ,試験辞書語,*,A,*,*,*,*\n";
        fs::write(root.join("csv/test.csv"), source).unwrap();
        let (paths, signature) = prepare_sudachi_user_dictionaries(&system, &root).unwrap();
        assert_eq!(paths.len(), 1);
        let dictionary = load_sudachi_dictionary(&system, &paths).unwrap();
        let tokens = tokenize_with_sudachi(&dictionary, "試験辞書語").unwrap();
        assert_eq!(tokens[0]["reading"], "シケンジショゴ");
        let (cached_paths, cached_signature) =
            prepare_sudachi_user_dictionaries(&system, &root).unwrap();
        assert_eq!(paths, cached_paths);
        assert_eq!(signature, cached_signature);
        assert_eq!(
            fs::read_to_string(root.join("csv/test.csv")).unwrap(),
            source
        );
        drop(dictionary);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires GSM_TEST_SUDACHI_DICTIONARY pointing to an installed system dictionary"]
    fn managed_character_dictionary_improves_names_without_breaking_common_words() {
        let system = PathBuf::from(std::env::var("GSM_TEST_SUDACHI_DICTIONARY").unwrap());
        let root = std::env::temp_dir().join(format!(
            "gsm-sudachi-managed-chars-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("csv")).unwrap();

        let make_row = |surface: &str, reading: &str| {
            format!(
                "{surface},4787,4787,4000,{surface},名詞,固有名詞,人名,一般,*,*,{reading},{surface},*,A,*,*,*,*\n"
            )
        };
        let mut csv = String::new();
        for (surface, reading) in [
            ("白銀武", "シロガネタケル"),
            ("白銀", "シロガネ"),
            ("鑑純夏", "カガミスミカ"),
            ("純夏", "スミカ"),
            ("珠瀬壬姫", "タマセミキ"),
            ("珠瀬", "タマセ"),
            ("壬姫", "ミキ"),
            ("鎧衣尊人", "ヨロイミコト"),
            ("鎧衣", "ヨロイ"),
            ("尊人", "ミコト"),
            ("香坂春風", "コウサカハルカ"),
            ("香坂", "コウサカ"),
            ("春風", "ハルカ"),
            ("新海翔", "ニイミカケル"),
            ("新海", "ニイミ"),
            ("九條都", "クジョウミヤコ"),
            ("九條", "クジョウ"),
            ("結城希亜", "ユウキノア"),
            ("希亜", "ノア"),
            ("ソフィーティア", "ソフィーティア"),
            ("アル・アジフ", "アルアジフ"),
            ("プリン", "プリン"),
            ("食べる", "タベル"),
        ] {
            csv.push_str(&make_row(surface, reading));
        }

        let csv_path = root.join("csv/gsm-characters.csv");
        fs::write(&csv_path, &csv).unwrap();

        let (paths, sig1) = prepare_sudachi_user_dictionaries(&system, &root).unwrap();
        assert_eq!(paths.len(), 1);
        let dict = load_sudachi_dictionary(&system, &paths).unwrap();

        let check_furigana = |dict: &Arc<JapaneseDictionary>, sentence: &str, surface: &str, expected: &str| {
            let segs = furigana_with_sudachi(dict, sentence).unwrap();
            let found = segs.iter().find(|s| s["text"] == surface);
            assert_eq!(
                found.and_then(|s| s["reading"].as_str()),
                Some(expected),
                "sentence={sentence}, segs={segs:?}"
            );
        };

        // Game character full names and individual parts get accurate readings & single-token grouping
        check_furigana(&dict, "白銀武が来た", "白銀武", "しろがねたける");
        check_furigana(&dict, "白銀くん、おはよう", "白銀", "しろがね");
        check_furigana(&dict, "鑑純夏は幼馴染だ", "鑑純夏", "かがみすみか");
        check_furigana(&dict, "純夏、おはよう！", "純夏", "すみか");
        check_furigana(&dict, "珠瀬壬姫と話す", "珠瀬壬姫", "たませみき");
        check_furigana(&dict, "壬姫ちゃんが言ってた", "壬姫", "みき");
        check_furigana(&dict, "鎧衣尊人と帰ろう", "鎧衣尊人", "よろいみこと");
        check_furigana(&dict, "尊人が笑った", "尊人", "みこと");
        check_furigana(&dict, "香坂春風にお願いしよう", "香坂春風", "こうさかはるか");
        check_furigana(&dict, "春風先輩に聞く", "春風", "はるか");
        check_furigana(&dict, "新海翔と九條都", "新海翔", "にいみかける");
        check_furigana(&dict, "新海翔と九條都", "九條都", "くじょうみやこ");
        check_furigana(&dict, "新海は驚いた", "新海", "にいみ");
        check_furigana(&dict, "希亜ちゃん", "希亜", "のあ");

        // Foreign katakana names become single tokens
        let kata_tokens = tokenize_with_sudachi(&dict, "ソフィーティアが笑った").unwrap();
        assert_eq!(kata_tokens[0]["word"], "ソフィーティア");
        let azif_tokens = tokenize_with_sudachi(&dict, "アル・アジフを呼ぶ").unwrap();
        assert_eq!(azif_tokens[0]["word"], "アル・アジフ");

        // Common words, non-nouns, and kana nouns remain intact
        check_furigana(&dict, "天気がいい", "天気", "てんき");
        check_furigana(&dict, "天を見上げる", "天", "てん");
        check_furigana(&dict, "純粋な夏の夜", "純粋", "じゅんすい");
        check_furigana(&dict, "純粋な夏の夜", "夏", "なつ");
        let pudding = tokenize_with_sudachi(&dict, "プリンを食べる").unwrap();
        assert!(
            pudding[0]["pos"].as_str().unwrap().starts_with("名詞,普通名詞"),
            "プリン should keep common noun POS: {pudding:?}"
        );
        assert!(
            pudding[2]["pos"].as_str().unwrap().starts_with("動詞"),
            "食べる must never be overridden by a noun: {pudding:?}"
        );

        // Immediate same-second update switches readings cleanly
        let next_csv = make_row("牧瀬紅莉栖", "マキセクリス");
        fs::write(&csv_path, next_csv).unwrap();
        let (paths2, sig2) = prepare_sudachi_user_dictionaries(&system, &root).unwrap();
        assert_ne!(sig1, sig2);
        let dict2 = load_sudachi_dictionary(&system, &paths2).unwrap();
        check_furigana(&dict2, "牧瀬紅莉栖が言った", "牧瀬紅莉栖", "まきせくりす");
        // Previous game's override (春風 -> はるか) is gone and reverts to system reading
        let baseline = load_sudachi_dictionary(&system, &[]).unwrap();
        let expected_harukaze = furigana_with_sudachi(&baseline, "春風が吹く").unwrap()[0]["reading"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(expected_harukaze, "はるか");
        check_furigana(&dict2, "春風が吹く", "春風", &expected_harukaze);

        // Removing the managed CSV cleans up and restores clean system dict
        fs::remove_file(&csv_path).unwrap();
        let (paths3, sig3) = prepare_sudachi_user_dictionaries(&system, &root).unwrap();
        assert!(paths3.is_empty());
        assert_ne!(sig2, sig3);

        // >14 CSVs never crash Sudachi with TooManyDictionaries
        fs::write(&csv_path, make_row("牧瀬紅莉栖", "マキセクリス")).unwrap();
        for idx in 0..16 {
            let term = format!("試験語{}", idx + 1);
            fs::write(
                root.join(format!("csv/extra-{idx:02}.csv")),
                format!("{term},4787,4787,4000,{term},名詞,固有名詞,一般,*,*,*,シケンゴ,{term},*,A,*,*,*,*\n"),
            )
            .unwrap();
        }
        let (capped_paths, _) = prepare_sudachi_user_dictionaries(&system, &root).unwrap();
        assert_eq!(capped_paths.len(), MAX_SUDACHI_USER_DICTS);
        let capped_dict = load_sudachi_dictionary(&system, &capped_paths).unwrap();
        check_furigana(&capped_dict, "牧瀬紅莉栖が言った", "牧瀬紅莉栖", "まきせくりす");

        drop(capped_dict);
        drop(baseline);
        drop(dict);
        drop(dict2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn user_dictionary_cache_identity_changes_with_system_edition() {
        let root = std::env::temp_dir().join(format!("gsm-sudachi-cache-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let small = root.join("system_small.dic");
        let full = root.join("system_full.dic");
        fs::write(&small, b"system").unwrap();
        fs::write(&full, b"system").unwrap();
        assert_ne!(
            build_dictionary_signature(&small, &[]).unwrap(),
            build_dictionary_signature(&full, &[]).unwrap()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn selected_dictionary_survives_service_restart() {
        let root =
            std::env::temp_dir().join(format!("gsm-sudachi-selection-{}", std::process::id()));
        let mut service = SudachiService::new(
            root.clone(),
            root.join("user"),
            SudachiDictionaryKind::Small,
        );
        service.set_dictionary_kind(SudachiDictionaryKind::Full);
        service.persist_selection().unwrap();
        let restarted =
            SudachiService::new(root.clone(), root.join("user"), SudachiDictionaryKind::Core);
        assert_eq!(restarted.dictionary_kind, SudachiDictionaryKind::Full);
        assert_eq!(restarted.status()["state"], "setup_required");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pinned_dictionary_is_v0_and_downloads_are_checksummed_for_every_edition() {
        assert!(SUDACHI_DICT_RELEASE < "202610");
        for edition in [
            SudachiDictionaryKind::Small,
            SudachiDictionaryKind::Core,
            SudachiDictionaryKind::Full,
        ] {
            assert_eq!(edition.zip_sha256().len(), 64);
            assert!(edition.download_url().contains(SUDACHI_DICT_RELEASE));
            assert!(edition
                .download_url()
                .ends_with(&format!("-{}.zip", edition.as_str())));
            let sources = edition.download_sources();
            assert_eq!(sources.len(), 3);
            assert!(sources[0].starts_with("https://r2.gamesentenceminer.com/downloads/v1/"));
            assert!(sources[1].contains("/releases/download/gsm-assets-v1/"));
            let filename = format!(
                "/{}-sudachi-dictionary-{}-{}.zip",
                edition.zip_sha256(),
                SUDACHI_DICT_RELEASE,
                edition.as_str()
            );
            assert!(sources[..2].iter().all(|url| url.ends_with(&filename)));
            assert_eq!(sources[2], edition.download_url());
        }
    }

    fn dictionary_source(status: u16, body: &'static str) -> String {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/dictionary.zip", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            for line in BufReader::new(&stream).lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(
                stream,
                "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        url
    }

    #[tokio::test]
    async fn dictionary_download_retries_http_and_checksum_errors_before_extracting() {
        let root = tempfile::tempdir().unwrap();
        let sources = [
            dictionary_source(503, "unavailable"),
            dictionary_source(200, "wrong"),
            dictionary_source(200, "valid"),
        ];
        let (archive, total) =
            download_sudachi_archive(root.path(), &sources, &sha256_hex(b"valid"))
                .await
                .unwrap();
        assert_eq!(total, Some(5));
        assert_eq!(fs::read(&archive).unwrap(), b"valid");
        drop(archive);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn dictionary_download_discards_invalid_archives_when_all_sources_fail() {
        let root = tempfile::tempdir().unwrap();
        let sources = [dictionary_source(200, "wrong"), dictionary_source(404, "")];
        let error = download_sudachi_archive(root.path(), &sources, &sha256_hex(b"valid"))
            .await
            .unwrap_err();
        assert!(error.contains("checksum mismatch"));
        assert!(error.contains("HTTP 404"));
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn sudachi_dictionary_selection_normalizes_protocol_values() {
        assert_eq!(
            SudachiDictionaryKind::from_value(Some("small")),
            SudachiDictionaryKind::Small
        );
        assert_eq!(
            SudachiDictionaryKind::from_value(Some("core")),
            SudachiDictionaryKind::Core
        );
        assert_eq!(
            SudachiDictionaryKind::from_value(Some("FULL")),
            SudachiDictionaryKind::Full
        );
        assert_eq!(
            SudachiDictionaryKind::from_value(Some("unknown")),
            SudachiDictionaryKind::Small
        );
        assert_eq!(
            SudachiDictionaryKind::from_value(None),
            SudachiDictionaryKind::Small
        );
    }

    #[test]
    fn sudachi_idle_unload_requires_a_loaded_dictionary_and_expired_activity() {
        let mut service = SudachiService::new(
            PathBuf::from("unused"),
            PathBuf::from("unused"),
            SudachiDictionaryKind::Small,
        );
        let now = Instant::now();
        let timeout = Duration::from_secs(300);

        service.last_request_at = Some(now);
        assert!(!service.should_unload_for_inactivity(now, timeout));

        service.last_request_at = now.checked_sub(timeout + Duration::from_secs(1));
        assert!(!service.should_unload_for_inactivity(now, timeout));
        assert!(SudachiService::inactivity_expired(
            service.last_request_at,
            now,
            timeout
        ));
    }

    #[test]
    #[ignore = "requires GSM_TEST_SUDACHI_DICTIONARY pointing to an installed system dictionary"]
    fn loaded_dictionary_stays_resident_for_five_idle_minutes() {
        let path = PathBuf::from(std::env::var_os("GSM_TEST_SUDACHI_DICTIONARY").unwrap());
        let mut service = SudachiService::new(
            PathBuf::from("unused"),
            PathBuf::from("unused"),
            SudachiDictionaryKind::Small,
        );
        let dictionary = load_sudachi_dictionary(&path, &[]).unwrap();
        let resident = Arc::downgrade(&dictionary);
        service.dictionary = Some(dictionary);
        let used = Instant::now();
        service.last_request_at = Some(used);
        assert!(!service.unload_if_idle(used + Duration::from_secs(299), SUDACHI_IDLE_UNLOAD_AFTER));
        assert!(resident.upgrade().is_some());
        assert!(service.unload_if_idle(used + Duration::from_secs(300), SUDACHI_IDLE_UNLOAD_AFTER));
        assert!(resident.upgrade().is_none());
    }

    #[tokio::test]
    async fn status_poll_does_not_pin_invalid_or_missing_dictionary_or_reset_idle() {
        let root = std::env::temp_dir().join(format!("gsm-sudachi-status-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let service = LanguageService::new(root.clone(), root.join("user"));
        let status = service.execute(Request::Status).await.unwrap();
        assert_eq!(status["state"], "setup_required");
        let snap = service.memory_snapshot().unwrap();
        assert!(!snap.loaded);
        assert_eq!(snap.file_bytes, 0);

        let dict_path = {
            let sudachi = service.sudachi.lock().await;
            assert!(service.memory_snapshot().is_none());
            sudachi.dictionary_path()
        };
        fs::create_dir_all(dict_path.parent().unwrap()).unwrap();
        fs::write(&dict_path, vec![0u8; 256]).unwrap();
        let status = service.execute(Request::Status).await.unwrap();
        assert_eq!(status["state"], "error");
        let snap = service.memory_snapshot().unwrap();
        assert!(!snap.loaded);
        assert_eq!(snap.idle_seconds, None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    #[ignore = "requires GSM_TEST_SUDACHI_DICTIONARY pointing to an installed system dictionary"]
    fn system_dictionary_loads_via_mmap_and_reports_snapshot() {
        let path = PathBuf::from(std::env::var_os("GSM_TEST_SUDACHI_DICTIONARY").unwrap());
        let (dictionary, storage) = load_sudachi_dictionary_with_storage(&path, &[]).unwrap();
        assert_eq!(storage, "mmap");
        let mut service = SudachiService::new(
            PathBuf::from("unused"),
            PathBuf::from("unused"),
            SudachiDictionaryKind::Small,
        );
        service.dictionary = Some(dictionary);
        service.storage_kind = storage;
        service.file_bytes = fs::metadata(&path).unwrap().len();
        service.last_request_at = Some(Instant::now());
        let snap = service.memory_snapshot();
        assert!(snap.loaded);
        assert_eq!(snap.storage, "mmap");
        assert!(snap.file_bytes > 0);
        assert_eq!(snap.estimated_ram_bytes, None);
    }
}
