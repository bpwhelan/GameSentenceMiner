//! Coordinate cards that share a captured selection, including its in-flight producer.
use crate::{
    config::ProfileConfig,
    policy::{AnkiUpdateResult, MediaAssets},
    text::{normalize_text_for_comparison, remove_html_and_cloze_tags, GameLine},
};
use futures_util::future::{ready, Either, FutureExt};
use std::{
    collections::HashMap,
    future::Future,
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct SentenceKey {
    collection: (String, String, String),
    selection: Vec<(String, String)>,
    mined: (String, String),
}

impl SentenceKey {
    pub fn new(
        config: &ProfileConfig,
        profile: &str,
        mined: &GameLine,
        selected: &[GameLine],
    ) -> Self {
        let signature = |line: &GameLine| {
            (
                line.id.clone(),
                normalize_text_for_comparison(&remove_html_and_cloze_tags(&line.text)),
            )
        };
        let selected = if selected.is_empty() {
            std::slice::from_ref(mined)
        } else {
            selected
        };
        Self {
            collection: (config.anki.url.clone(), profile.into(), config.name.clone()),
            selection: selected.iter().map(signature).collect(),
            mined: signature(mined),
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub struct MediaFields {
    pub audio: bool,
    pub picture: bool,
    pub previous: bool,
    pub video: bool,
}

#[derive(Clone)]
pub struct CachedMedia {
    pub result: AnkiUpdateResult,
    pub source_word: String,
    pub omitted_audio: bool,
    pub fields: MediaFields,
    pub review_folder: Option<PathBuf>,
}

impl CachedMedia {
    pub fn apply(&self, assets: &mut MediaAssets, fields: MediaFields) {
        let result = &self.result;
        if fields.audio && !result.audio_in_anki.is_empty() {
            assets.audio_in_anki = result.audio_in_anki.clone();
            assets.audio_is_tts = result.audio_is_tts;
            assets.reused_audio = true;
        }
        if fields.picture && !result.screenshot_in_anki.is_empty() {
            assets.screenshot_in_anki = result.screenshot_in_anki.clone();
            assets.screenshot_media_in_anki = result.screenshot_media_in_anki.clone();
            assets.reused_screenshot = true;
        }
        if fields.previous {
            assets.prev_screenshot_in_anki = result.prev_screenshot_in_anki.clone();
            assets.prev_screenshot_media_in_anki = result.prev_screenshot_media_in_anki.clone();
        }
        if fields.video {
            assets.video_in_anki = result.video_in_anki.clone();
        }
    }
}

#[derive(Default)]
pub struct SentenceMediaQueue {
    intake: Arc<AsyncMutex<()>>,
    lanes: Mutex<HashMap<Vec<String>, Weak<AsyncMutex<()>>>>,
    completed: Mutex<HashMap<SentenceKey, (Instant, CachedMedia)>>,
}

/// Tokio registers mutex waiters on their first poll. Reserve synchronously so spawning a task
/// (or releasing the preceding intake turn) cannot reorder two cards.
fn reserve(
    lane: Arc<AsyncMutex<()>>,
) -> impl Future<Output = OwnedMutexGuard<()>> + Send + 'static {
    let mut waiting = Box::pin(lane.lock_owned());
    match waiting.as_mut().now_or_never() {
        Some(guard) => Either::Left(ready(guard)),
        None => Either::Right(waiting),
    }
}

impl SentenceMediaQueue {
    pub fn reserve_intake(&self) -> impl Future<Output = OwnedMutexGuard<()>> + Send + 'static {
        reserve(self.intake.clone())
    }

    /// Only matching selections wait. Dropping the guard also releases the next card on error or cancellation.
    pub fn enter(
        &self,
        ids: Vec<String>,
    ) -> impl Future<Output = OwnedMutexGuard<()>> + Send + 'static {
        let lane = {
            let mut lanes = self.lanes.lock().unwrap();
            lanes.retain(|_, lane| lane.strong_count() > 0);
            match lanes.get(&ids).and_then(Weak::upgrade) {
                Some(lane) => lane,
                None => {
                    let lane = Arc::new(AsyncMutex::new(()));
                    lanes.insert(ids, Arc::downgrade(&lane));
                    lane
                }
            }
        };
        reserve(lane)
    }

    /// Check the exact occurrence first, then the newest eligible other line of the same selection.
    pub fn lookup(
        &self,
        key: &SentenceKey,
        word: &str,
        replay_seconds: u64,
    ) -> Option<(CachedMedia, bool)> {
        let mut entries = self.completed.lock().unwrap();
        let ttl = Duration::from_secs(replay_seconds.saturating_add(120));
        entries.retain(|_, (created, _)| created.elapsed() < ttl);
        if let Some((_, entry)) = entries.get(key) {
            return (entry.result.word != word && entry.source_word != word)
                .then(|| (entry.clone(), true));
        }
        entries
            .iter()
            .filter(|(k, (_, entry))| {
                k.collection == key.collection
                    && k.selection == key.selection
                    && entry.result.word != word
                    && entry.source_word != word
            })
            .max_by_key(|(_, (created, _))| created)
            .map(|(_, (_, entry))| (entry.clone(), false))
    }

    pub fn publish(&self, key: SentenceKey, entry: CachedMedia) {
        if !entry.result.success {
            return;
        }
        let mut entries = self.completed.lock().unwrap();
        entries.insert(key, (Instant::now(), entry));
        if entries.len() > 256 {
            if let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, (created, _))| created)
                .map(|(k, _)| k.clone())
            {
                entries.remove(&oldest);
            }
        }
    }

    pub fn invalidate(&self, line: &str, obsolete: &[String]) {
        self.completed.lock().unwrap().retain(|key, (_, item)| {
            let r = &item.result;
            key.mined.0 != line
                && !obsolete.iter().any(|name| {
                    name == &r.audio_in_anki
                        || name == &r.screenshot_in_anki
                        || name == &r.prev_screenshot_in_anki
                        || name == &r.video_in_anki
                        || r.screenshot_media_in_anki.contains(name)
                        || r.prev_screenshot_media_in_anki.contains(name)
                })
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::task::Poll;

    fn key(selection: &[&str], mined: &str) -> SentenceKey {
        SentenceKey {
            collection: ("url".into(), "Anki".into(), "game".into()),
            selection: selection
                .iter()
                .map(|id| (id.to_string(), "sentence".into()))
                .collect(),
            mined: (mined.into(), "sentence".into()),
        }
    }

    fn source() -> CachedMedia {
        CachedMedia {
            result: AnkiUpdateResult {
                success: true,
                audio_in_anki: "line.mp3".into(),
                audio_is_tts: true,
                screenshot_in_anki: "first.png".into(),
                screenshot_media_in_anki: vec!["first.png".into(), "second.png".into()],
                prev_screenshot_in_anki: "before.png".into(),
                video_in_anki: "line.mp4".into(),
                ..AnkiUpdateResult::failure("", "first")
            },
            source_word: "first".into(),
            omitted_audio: false,
            fields: MediaFields::default(),
            review_folder: None,
        }
    }

    #[tokio::test]
    async fn deliveries_keep_fifo_order_and_only_matching_selections_wait_for_commit() {
        let queue = SentenceMediaQueue::default();
        let first = queue.reserve_intake();
        let mut second = Box::pin(queue.reserve_intake());
        assert!(matches!(futures_util::poll!(&mut second), Poll::Pending));
        let producer = queue.enter(vec!["line".into()]).await;
        drop(first);
        drop(second.await);

        let cancelled = queue.enter(vec!["line".into()]);
        let mut next = Box::pin(queue.enter(vec!["line".into()]));
        assert!(matches!(futures_util::poll!(&mut next), Poll::Pending));
        drop(queue.enter(vec!["other".into()]).await);
        drop(cancelled);
        let key = key(&["line"], "line");
        assert!(queue.lookup(&key, "second", 60).is_none());
        queue.publish(key.clone(), source());
        drop(producer);
        let _turn = next.await;
        let (entry, exact) = queue.lookup(&key, "second", 60).unwrap();
        assert!(exact);
        let mut media = MediaAssets::default();
        entry.apply(
            &mut media,
            MediaFields {
                audio: true,
                picture: true,
                previous: true,
                video: true,
            },
        );
        assert!(media.reused_audio && media.reused_screenshot);
        assert!(media.audio_is_tts);
        assert_eq!(media.screenshot_media_in_anki, ["first.png", "second.png"]);
        assert_eq!(media.prev_screenshot_in_anki, "before.png");
        assert_eq!(media.video_in_anki, "line.mp4");
    }

    #[test]
    fn reuse_distinguishes_selection_collection_word_and_review_invalidation() {
        let queue = SentenceMediaQueue::default();
        let first = key(&["a", "b"], "a");
        queue.publish(first.clone(), source());
        assert!(queue.lookup(&first, "first", 60).is_none());
        for other in [
            key(&["a", "c"], "a"),
            key(&["a"], "a"),
            key(&["b", "a"], "a"),
        ] {
            assert!(queue.lookup(&other, "second", 60).is_none());
        }
        let mut other_profile = first.clone();
        other_profile.collection.1 = "Elsewhere".into();
        assert!(queue.lookup(&other_profile, "second", 60).is_none());
        let (entry, exact) = queue.lookup(&key(&["a", "b"], "b"), "second", 60).unwrap();
        assert!(!exact);
        let mut media = MediaAssets::default();
        entry.apply(
            &mut media,
            MediaFields {
                picture: true,
                ..Default::default()
            },
        );
        assert!(media.reused_screenshot && !media.reused_audio && media.video_in_anki.is_empty());
        assert!(!media.audio_is_tts);
        queue.invalidate("unrelated", &["second.png".into()]);
        assert!(queue.lookup(&first, "second", 60).is_none());
    }
}
