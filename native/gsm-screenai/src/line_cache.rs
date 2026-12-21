use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::Mutex;

/// Fast two-seed 128-bit FNV/SplitMix-style non-cryptographic hasher for line crops.
/// Collisions across 128 bits for a few dozen cached crops are effectively impossible.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct CacheKey {
    first: u64,
    second: u64,
}

struct SeededHasher(u64);

impl SeededHasher {
    #[inline]
    fn new(seed: u64) -> Self {
        Self(seed)
    }
}

impl Hasher for SeededHasher {
    #[inline]
    fn finish(&self) -> u64 {
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }

    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        let mut h = self.0;
        let chunks = bytes.chunks_exact(8);
        let rem = chunks.remainder();
        for chunk in chunks {
            let w = u64::from_le_bytes(chunk.try_into().unwrap());
            h ^= w.wrapping_mul(0x9e3779b97f4a7c15);
            h = h.rotate_left(27).wrapping_mul(0x5851f42d4c957f2d);
        }
        for &b in rem {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        self.0 = h;
    }
}

impl CacheKey {
    pub fn new<T: Hash>(pixels: &[u8], tag: &T) -> Self {
        let mut h1 = SeededHasher::new(0xcbf29ce484222325);
        let mut h2 = SeededHasher::new(0x5bd1e9959e3779b9);
        tag.hash(&mut h1);
        tag.hash(&mut h2);
        h1.write(pixels);
        h2.write(pixels);
        Self {
            first: h1.finish(),
            second: h2.finish(),
        }
    }
}

struct Inner<V> {
    entries: HashMap<CacheKey, (V, usize)>,
    count: usize,
}

/// Caches recognized line results by their crop pixels across recent readings.
pub struct LineCache<V> {
    inner: Mutex<Inner<V>>,
}

impl<V: Clone> LineCache<V> {
    const READINGS: usize = 4;

    pub fn new() -> Self {
        Self {
            inner: Mutex::new(Inner {
                entries: HashMap::new(),
                count: 0,
            }),
        }
    }

    pub fn get(&self, key: CacheKey) -> Option<V> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let count = inner.count;
        if let Some(entry) = inner.entries.get_mut(&key) {
            entry.1 = count;
            return Some(entry.0.clone());
        }
        None
    }

    pub fn insert(&self, key: CacheKey, value: V) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let count = inner.count;
        inner.entries.insert(key, (value, count));
    }

    pub fn end_reading(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.count += 1;
        let count = inner.count;
        inner.entries.retain(|_, (_, seen)| count - *seen < Self::READINGS);
    }
}

impl<V: Clone> Default for LineCache<V> {
    fn default() -> Self {
        Self::new()
    }
}
