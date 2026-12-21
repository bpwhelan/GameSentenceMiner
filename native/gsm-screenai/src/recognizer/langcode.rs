use crate::tables::langcode::{
    EXTLANGS, GRANDFATHERED, LIKELY_SCRIPTS, REGIONS, REGION_SCRIPTS, SCRIPT_CODES, VALID_LANG2,
    VALID_LANG3, VARIANTS,
};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

struct LangTables {
    likely_scripts: HashMap<&'static str, &'static str>,
    region_scripts: HashMap<&'static str, &'static str>,
    grandfathered: HashMap<&'static str, &'static str>,
    regions: HashSet<&'static str>,
    script_codes: HashSet<&'static str>,
    variants: HashSet<&'static str>,
    extlangs: HashSet<&'static str>,
}

fn pairs(flat: &[&'static str]) -> HashMap<&'static str, &'static str> {
    let mut d = HashMap::with_capacity(flat.len() / 2);
    for chunk in flat.chunks_exact(2) {
        d.entry(chunk[0]).or_insert(chunk[1]);
    }
    d
}

fn tables() -> &'static LangTables {
    static TABLES: OnceLock<LangTables> = OnceLock::new();
    TABLES.get_or_init(|| LangTables {
        likely_scripts: pairs(LIKELY_SCRIPTS),
        region_scripts: pairs(REGION_SCRIPTS),
        grandfathered: pairs(GRANDFATHERED),
        regions: REGIONS.iter().copied().collect(),
        script_codes: SCRIPT_CODES.iter().copied().collect(),
        variants: VARIANTS.iter().copied().collect(),
        extlangs: EXTLANGS.iter().copied().collect(),
    })
}

#[inline]
fn is_alpha(c: u8) -> bool {
    c.is_ascii_alphabetic()
}
#[inline]
fn is_digit(c: u8) -> bool {
    c.is_ascii_digit()
}
#[inline]
fn upper(c: u8) -> u8 {
    c.to_ascii_uppercase()
}
#[inline]
fn lower(c: u8) -> u8 {
    c.to_ascii_lowercase()
}

fn valid_language(l: &[u8]) -> bool {
    if !((l.len() == 2 || l.len() == 3) && l.iter().all(|&c| is_alpha(c))) {
        return false;
    }
    let mut i = 0usize;
    for &c in l {
        i = i * 26 + (lower(c) - b'a') as usize;
    }
    let bits = if l.len() == 2 {
        VALID_LANG2
    } else {
        VALID_LANG3
    };
    ((bits[i / 64] >> (i % 64)) & 1) != 0
}

pub fn most_likely_script(tag: &str) -> String {
    if tag.is_empty() {
        return "Zzzz".to_owned();
    }
    let t = tables();
    let lowered: Vec<u8> = tag
        .bytes()
        .map(|b| if b == b'_' { b'-' } else { lower(b) })
        .collect();
    let lowered_str = String::from_utf8_lossy(&lowered);
    if let Some(&g) = t.grandfathered.get(lowered_str.as_ref()) {
        return g.to_owned();
    }
    let parts: Vec<&[u8]> = lowered.split(|&b| b == b'-').collect();
    for p in &parts {
        if p.is_empty() || p.len() > 8 {
            return "Latn".to_owned();
        }
    }
    let mut i = 0usize;
    if !valid_language(parts[i]) {
        return "Latn".to_owned();
    }
    let mut language = String::from_utf8_lossy(parts[i]).into_owned();
    i += 1;
    if i < parts.len() && parts[i].len() == 3 && parts[i].iter().all(|&c| is_alpha(c)) {
        let p_str = String::from_utf8_lossy(parts[i]);
        let key = format!("{language}-{p_str}");
        if !t.extlangs.contains(key.as_str()) {
            return "Latn".to_owned();
        }
        language = p_str.into_owned();
        i += 1;
    }
    let mut script = String::new();
    let mut region = String::new();
    if i < parts.len() && parts[i].len() == 4 && parts[i].iter().all(|&c| is_alpha(c)) {
        let mut s = parts[i].to_vec();
        i += 1;
        s[0] = upper(s[0]);
        script = String::from_utf8_lossy(&s).into_owned();
        if !t.script_codes.contains(script.as_str()) {
            if script != "Zzzz" {
                return "Latn".to_owned();
            }
            script.clear();
        }
    }
    if i < parts.len()
        && ((parts[i].len() == 2 && parts[i].iter().all(|&c| is_alpha(c)))
            || (parts[i].len() == 3 && parts[i].iter().all(|&c| is_digit(c))))
    {
        let r: Vec<u8> = parts[i].iter().map(|&c| upper(c)).collect();
        region = String::from_utf8_lossy(&r).into_owned();
        i += 1;
        if !t.regions.contains(region.as_str()) {
            return "Latn".to_owned();
        }
    }
    while i < parts.len() && (parts[i].len() >= 5 || (parts[i].len() == 4 && is_digit(parts[i][0])))
    {
        let v = String::from_utf8_lossy(parts[i]);
        if !t.variants.contains(v.as_ref()) {
            return "Latn".to_owned();
        }
        i += 1;
    }
    if i < parts.len() {
        let p = parts[i];
        if p.len() != 1 || (p[0] != b't' && p[0] != b'u' && p[0] != b'x') || i + 1 == parts.len() {
            return "Latn".to_owned();
        }
    }
    if !script.is_empty() {
        return script;
    }
    if !region.is_empty() {
        let key = format!("{language}-{region}");
        if let Some(&s) = t.region_scripts.get(key.as_str()) {
            return s.to_owned();
        }
    }
    (*t.likely_scripts.get(language.as_str()).unwrap_or(&"Latn")).to_owned()
}
