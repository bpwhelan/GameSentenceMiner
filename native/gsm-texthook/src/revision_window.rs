use serde_json::Value;

const STEP_MS: u64 = 50;
const FLOOR_MS: u64 = 50;

/// An inactivity timer restarts on every fragment, so the longest gap in a
/// block is the shortest window that could have kept that block together.
pub struct RevisionWindow {
    pub configured_ms: u64,
    pub adaptive: bool,
    pub effective_ms: u64,
    previous_at: Option<u64>,
    previous_text: String,
    in_block: bool,
    longest_gap_ms: u64,
}

impl RevisionWindow {
    pub fn from_options(options: &Value) -> Self {
        let configured_ms = options["flushDelayMs"].as_u64().unwrap_or(100).min(5000);
        Self {
            configured_ms,
            adaptive: options["adaptiveFlushDelay"] != false,
            effective_ms: configured_ms,
            previous_at: None,
            previous_text: String::new(),
            in_block: false,
            longest_gap_ms: 0,
        }
    }

    /// Merge growing typewriter prefixes and measure only fragments that add text.
    pub fn push_fragment(&mut self, pending: &mut Vec<Value>, mut payload: Value, at: u64) {
        let text = payload["text"].as_str().unwrap();
        if let Some(last) = pending.last_mut() {
            let old = last["text"].as_str().unwrap();
            if text.starts_with(old) {
                if text != old {
                    self.observe(text, at);
                }
                payload["capturedAt"] = last["capturedAt"].clone();
                *last = payload;
                return;
            }
            if old.starts_with(text) {
                return;
            }
        }
        self.observe(text, at);
        pending.push(payload);
    }

    fn observe(&mut self, text: &str, at: u64) {
        if !self.adaptive || self.configured_ms <= FLOOR_MS {
            return;
        }
        if let Some(gap) = self.previous_at.and_then(|last| at.checked_sub(last)) {
            // A typewriter can slow down after we have already emitted its prefix.
            // Recognize that late extension without learning the pause between lines.
            let late_extension = gap <= self.configured_ms
                && text.len() > self.previous_text.len()
                && text.starts_with(&self.previous_text);
            if self.in_block || late_extension {
                self.longest_gap_ms = self.longest_gap_ms.max(gap);
            }
        }
        self.previous_text.clear();
        self.previous_text.push_str(text);
        self.previous_at = Some(at);
        self.in_block = true;
    }

    /// Returns whether the next block gets a different window.
    pub fn finish_block(&mut self) -> bool {
        if !self.in_block {
            return false;
        }
        let target = self
            .longest_gap_ms
            .saturating_mul(2)
            .max(FLOOR_MS)
            .min(self.configured_ms);
        let next = target.max(self.effective_ms.saturating_sub(STEP_MS));
        self.in_block = false;
        self.longest_gap_ms = 0;
        let changed = self.effective_ms != next;
        self.effective_ms = next;
        changed
    }

    pub fn discard_block(&mut self) {
        self.in_block = false;
        self.longest_gap_ms = 0;
        self.previous_at = None;
        self.previous_text.clear();
    }
}
