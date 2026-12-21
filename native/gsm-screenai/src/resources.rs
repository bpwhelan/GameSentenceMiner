use anyhow::{Context, Result};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Read the original ScreenAI component in place. The worker ships tensor descriptions only.
pub struct Resources {
    pub root: PathBuf,
    pub metadata: PathBuf,
    model_outputs: HashMap<String, Vec<String>>,
}

impl Resources {
    pub fn new(root: PathBuf, metadata: PathBuf) -> Result<Self> {
        let names_path = metadata.join("names.json");
        let raw = std::fs::read(&names_path)
            .with_context(|| format!("Read {}", names_path.display()))?;
        let parsed: HashMap<String, HashMap<String, Vec<String>>> =
            serde_json::from_slice(&raw).context("Parse names.json")?;
        let mut model_outputs = HashMap::with_capacity(parsed.len());
        for (model, map) in parsed {
            if let Some(outputs) = map.get("output") {
                model_outputs.insert(model, outputs.clone());
            }
        }
        Ok(Self {
            root,
            metadata,
            model_outputs,
        })
    }

    pub fn path(&self, name: &str) -> PathBuf {
        if name == "langid.json" || name == "recognizers.json" {
            self.metadata.join(name)
        } else {
            self.root.join(name)
        }
    }

    /// None when the file is missing or empty.
    pub fn read(&self, relative_path: &str) -> Option<Vec<u8>> {
        let data = std::fs::read(self.path(relative_path)).ok()?;
        if data.is_empty() { None } else { Some(data) }
    }

    pub fn output_names(&self, model_path: &Path) -> Result<Vec<String>> {
        let stem = model_path
            .file_stem()
            .and_then(|s| s.to_str())
            .context("Invalid model filename")?;
        self.model_outputs
            .get(stem)
            .cloned()
            .with_context(|| format!("Unknown model {}", stem))
    }
}
