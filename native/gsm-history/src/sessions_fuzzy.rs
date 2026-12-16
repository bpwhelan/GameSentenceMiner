//! Single-edit approximate matching for saved Python-style punctuation rules.
use regex::Regex;
use std::sync::LazyLock;

/// Expand single-edit literal patterns such as `(?:speaker){e<=1}`,
/// `(?:voice){s<=1}`, or `(?:speaker){s<=1,i<=0}` into ordered regex branches.
/// Python first consumes the exact prefix, then tries a substitution, insertion
/// or deletion, disallowing an insertion at the current search origin (`\G`).
pub(super) fn one_edit_literal(pattern: &str) -> Option<String> {
    static LITERAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\((?:\?:)?([\p{L}\p{N}_ -]{1,64})\)\{([^{}]+)\}$").unwrap()
    });
    let captures = LITERAL.captures(pattern)?;
    let literal = captures.get(1)?.as_str();
    let spec = captures.get(2)?.as_str();
    let (mut sub, mut ins, mut del) = (false, false, false);
    let mut saw_constraint = false;
    for raw in spec.split(',') {
        let part = raw.trim();
        if part.is_empty() {
            return None;
        }
        let (kind, limit) = if let Some((k, v)) = part.split_once("<=") {
            (k.trim(), v.trim().parse::<u32>().ok()?)
        } else if let Some((k, v)) = part.split_once('<') {
            (k.trim(), v.trim().parse::<u32>().ok()?.checked_sub(1)?)
        } else if let Some((k, v)) = part.split_once('=') {
            (k.trim(), v.trim().parse::<u32>().ok()?)
        } else if matches!(part, "e" | "s" | "i" | "d") {
            (part, 1)
        } else {
            return None;
        };
        if limit > 1 {
            return None;
        }
        saw_constraint = true;
        match kind {
            "e" => {
                if limit == 1 {
                    sub = true;
                    ins = true;
                    del = true;
                }
            }
            "s" => sub = limit == 1,
            "i" => ins = limit == 1,
            "d" => del = limit == 1,
            _ => return None,
        }
    }
    if !saw_constraint {
        return None;
    }
    let mut choices = vec![literal.to_owned()];
    for (offset, ch) in literal.char_indices().rev() {
        let prefix = &literal[..offset];
        let suffix = &literal[offset + ch.len_utf8()..];
        if sub {
            choices.push(format!(r"{prefix}(?s:.){suffix}"));
        }
        if ins {
            let guard = if offset == 0 { r"(?!\G)" } else { "" };
            choices.push(format!(r"{prefix}{guard}(?s:.){ch}{suffix}"));
        }
        if del {
            choices.push(format!("{prefix}{suffix}"));
        }
    }
    Some(choices.join("|"))
}

/// Detect Python's fuzzy constraints while ignoring counted repetitions, escaped
/// braces, character classes, and Unicode property escapes.
pub(super) fn adapt(pattern: &str) -> Option<String> {
    if !pattern.contains('{') {
        return None;
    }
    static FUZZY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\{(?:[idse](?:[,}:]|[<=>])|\d+[idse][+<=>]|\d+<=?[idse])").unwrap()
    });
    let mut escaped = false;
    let mut escape_argument = false;
    let mut in_class = false;
    for (offset, ch) in pattern.char_indices() {
        if escaped {
            escaped = false;
            escape_argument = matches!(ch, 'p' | 'P' | 'x' | 'o' | 'N' | 'g' | 'k');
            continue;
        }
        let brace_argument = std::mem::take(&mut escape_argument);
        match ch {
            '\\' => escaped = true,
            '[' => in_class = true,
            ']' => in_class = false,
            '{' if !in_class && !brace_argument && FUZZY.is_match(&pattern[offset..]) => {
                return Some(pattern.to_owned());
            }
            _ => {}
        }
    }
    None
}
