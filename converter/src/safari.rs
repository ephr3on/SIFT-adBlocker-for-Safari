//! Safari-specific conversions that adblock-rust's content-blocking converter doesn't cover.
//!
//! - `to=` on path-style network filters is rewritten into host-anchored filters.
//! - Regex network filters that fit WebKit's regex subset become content-blocker rules.
//! - Selectors using uBlock procedural syntax are kept out of the content blockers (Safari
//!   can't evaluate them) and routed to the web extension's cosmetic engine instead.

use serde_json::{json, Map, Value};

/// Procedural pseudo-classes Safari's CSS engine doesn't understand.
pub const PROCEDURAL_TOKENS: &[&str] = &[
    ":has-text(",
    ":matches-css(",
    ":matches-css-before(",
    ":matches-css-after(",
    ":matches-attr(",
    ":matches-path(",
    ":matches-prop(",
    ":matches-media(",
    ":min-text-length(",
    ":upward(",
    ":xpath(",
    ":watch-attr(",
    ":others(",
    ":nth-ancestor(",
    ":-abp-has(",
    ":-abp-contains(",
    ":-abp-properties(",
    ":contains(",
    ":remove(",
    ":style(",
    ":remove-attr(",
    ":remove-class(",
];

pub fn is_raw_procedural(selector: &str) -> bool {
    PROCEDURAL_TOKENS.iter().any(|t| selector.contains(t)) || has_nested_has(selector)
}

/// WebKit (like every browser) rejects `:has()` nested inside `:has()`, e.g.
/// `.ad:has(~ a:has(b))`, so those must run in the procedural engine instead.
pub fn has_nested_has(selector: &str) -> bool {
    let b = selector.as_bytes();
    let mut from = 0;
    while let Some(off) = selector[from..].find(":has(") {
        let start = from + off + 5;
        let mut depth = 1i32;
        let mut i = start;
        while i < b.len() && depth > 0 {
            match b[i] {
                b'(' => depth += 1,
                b')' => depth -= 1,
                _ => {}
            }
            i += 1;
        }
        if selector[start..i.saturating_sub(1).max(start)].contains(":has(") {
            return true;
        }
        from = start;
    }
    false
}

/// uBO's `example.com>>##...` ("this site and the frames inside it"): Safari injects into
/// every frame and our bundles match each frame's own hostname, so `>>` can simply be dropped.
pub fn strip_frame_suffix(line: &str) -> String {
    match line.find('#') {
        Some(p) if p > 0 && line[..p].contains(">>") && !line[..p].contains(['/', '$', '|']) => {
            format!("{}{}", line[..p].replace(">>", ""), &line[p..])
        }
        _ => line.to_string(),
    }
}

/// Splits a selector list at top-level commas (not inside (), [] or quotes).
pub fn split_selectors(sel: &str) -> Vec<&str> {
    let (mut depth, mut quote, mut start, mut out) = (0i32, None::<char>, 0usize, vec![]);
    let mut prev = '\0';
    for (i, c) in sel.char_indices() {
        if let Some(q) = quote {
            if c == q && prev != '\\' {
                quote = None;
            }
        } else {
            match c {
                '"' | '\'' => quote = Some(c),
                '(' | '[' => depth += 1,
                ')' | ']' => depth -= 1,
                ',' if depth == 0 => {
                    out.push(sel[start..i].trim());
                    start = i + 1;
                }
                _ => {}
            }
        }
        prev = c;
    }
    out.push(sel[start..].trim());
    out.into_iter().filter(|s| !s.is_empty()).collect()
}

/// Removes procedural selectors from css-display-none rules (Safari would skip the whole rule).
pub fn clean_rules(rules: Vec<Value>) -> (Vec<Value>, usize) {
    let mut removed = 0;
    let out = rules
        .into_iter()
        .filter_map(|mut r| {
            if r["action"]["type"] != "css-display-none" {
                return Some(r);
            }
            let sel = r["action"]["selector"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            if !is_raw_procedural(&sel) {
                return Some(r);
            }
            let keep: Vec<&str> = split_selectors(&sel)
                .into_iter()
                .filter(|s| !is_raw_procedural(s))
                .collect();
            removed += 1;
            if keep.is_empty() {
                None
            } else {
                r["action"]["selector"] = json!(keep.join(", "));
                Some(r)
            }
        })
        .collect();
    (out, removed)
}

/// adblock-rust emits a generic hide rule *and* a copy limited by `unless-domain` when a
/// site has a `site#@#selector` exception. WebKit applies both, so the exception never
/// works. Drop the selector from the unconditional generic rules when such a copy exists.
pub fn drop_shadowed_generic(
    rules: Vec<Value>,
    generic_hides: &std::collections::HashSet<String>,
) -> Vec<Value> {
    // adblock-rust turns every `site#@#selector` exception into "hide selector everywhere
    // except site" -- even when no list hides that selector generically. That hides random
    // things on every other site (e.g. `[style]:has(...)` blanking YouTube). Keep such a rule
    // only for selectors that really are hidden generically.
    let rules: Vec<Value> = rules
        .into_iter()
        .filter_map(|mut r| {
            let t = &r["trigger"];
            if r["action"]["type"] != "css-display-none"
                || t.get("unless-domain").is_none()
                || t.get("if-domain").is_some()
            {
                return Some(r);
            }
            let sel = r["action"]["selector"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let keep: Vec<&str> = split_selectors(&sel)
                .into_iter()
                .filter(|s| generic_hides.contains(s.trim()))
                .collect();
            if keep.is_empty() {
                None
            } else {
                r["action"]["selector"] = json!(keep.join(", "));
                Some(r)
            }
        })
        .collect();
    let plain = |r: &Value| {
        r["action"]["type"] == "css-display-none"
            && r["trigger"]["url-filter"] == ".*"
            && r["trigger"].get("if-domain").is_none()
            && r["trigger"].get("unless-domain").is_none()
            && r["trigger"].as_object().is_some_and(|o| o.len() == 1)
    };
    let shadowed: std::collections::HashSet<String> = rules
        .iter()
        .filter(|r| {
            r["action"]["type"] == "css-display-none" && r["trigger"].get("unless-domain").is_some()
        })
        .flat_map(|r| {
            split_selectors(r["action"]["selector"].as_str().unwrap_or_default())
                .into_iter()
                .map(|s| s.trim().to_string())
                .collect::<Vec<_>>()
        })
        .collect();
    if shadowed.is_empty() {
        return rules;
    }
    rules
        .into_iter()
        .filter_map(|mut r| {
            if !plain(&r) {
                return Some(r);
            }
            let sel = r["action"]["selector"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let keep: Vec<&str> = split_selectors(&sel)
                .into_iter()
                .filter(|s| !shadowed.contains(s.trim()))
                .collect();
            if keep.is_empty() {
                None
            } else {
                r["action"]["selector"] = json!(keep.join(", "));
                Some(r)
            }
        })
        .collect()
}

/// uBO's `example.com##sel` also covers www.example.com, m.example.com, ... but adblock-rust
/// writes the hostnames of cosmetic rules without WebKit's `*` prefix, so Safari applied them
/// to the bare domain only (no www.). Add the prefix, as the network rules already have it.
pub fn star_domains(mut rules: Vec<Value>) -> Vec<Value> {
    for r in rules.iter_mut() {
        for key in ["if-domain", "unless-domain"] {
            if let Some(list) = r["trigger"].get_mut(key).and_then(|v| v.as_array_mut()) {
                let mut seen = std::collections::HashSet::new();
                let fixed: Vec<Value> = list
                    .iter()
                    .filter_map(|d| d.as_str())
                    .map(|d| {
                        if d.starts_with('*') {
                            d.to_string()
                        } else {
                            format!("*{d}")
                        }
                    })
                    .filter(|d| seen.insert(d.clone()))
                    .map(Value::from)
                    .collect();
                *list = fixed;
            }
        }
    }
    rules
}

fn split_options(line: &str) -> Option<(&str, &str)> {
    // The options start at the last '$' that isn't part of a regex pattern.
    let body = line.strip_prefix("@@").unwrap_or(line);
    if let Some(inner) = body.strip_prefix('/') {
        if let Some(end) = inner.rfind('/') {
            let end = end + 1;
            let rest = &body[end + 1..];
            if rest.is_empty() || rest.starts_with('$') {
                let off = line.len() - body.len();
                return Some((&line[..off + end + 1], rest.strip_prefix('$').unwrap_or("")));
            }
        }
    }
    match line.rfind('$') {
        Some(i) => Some((&line[..i], &line[i + 1..])),
        None => Some((line, "")),
    }
}

fn is_regex_pattern(pattern: &str) -> bool {
    let p = pattern.strip_prefix("@@").unwrap_or(pattern);
    p.len() > 2 && p.starts_with('/') && p.ends_with('/')
}

/// `/path/x$doc,to=a.com|b.org` → host-anchored filters per domain (root and nested paths).
/// Returns the line unchanged when the rewrite isn't safe.
pub fn rewrite_to_option(line: &str) -> Vec<String> {
    let t = line.trim();
    if t.starts_with('!')
        || t.contains("##")
        || t.contains("#@#")
        || t.contains("#?#")
        || t.contains("#$#")
    {
        return vec![line.to_string()];
    }
    let Some((pattern, opts)) = split_options(t) else {
        return vec![line.to_string()];
    };
    if opts.is_empty() || !opts.split(',').any(|o| o.starts_with("to=")) {
        return vec![line.to_string()];
    }
    let mut domains = vec![];
    let mut others = vec![];
    for o in opts.split(',') {
        match o.strip_prefix("to=") {
            Some(v) => domains.extend(v.split('|').map(str::to_string)),
            None => others.push(o),
        }
    }
    if domains
        .iter()
        .any(|d| d.starts_with('~') || d.ends_with(".*") || d.is_empty())
    {
        return vec![line.to_string()];
    }
    let exc = if pattern.starts_with("@@") { "@@" } else { "" };
    let p = pattern.strip_prefix("@@").unwrap_or(pattern);
    let opt_str = if others.is_empty() {
        String::new()
    } else {
        format!("${}", others.join(","))
    };
    if p.starts_with("||") || p.starts_with('|') {
        // Already host-anchored: to= only narrows further; drop it.
        return vec![format!("{exc}{p}{opt_str}")];
    }
    if !p.starts_with('/') || is_regex_pattern(p) {
        return vec![line.to_string()];
    }
    let mut out = vec![];
    for d in domains {
        out.push(format!("{exc}||{d}/{}{opt_str}", &p[1..]));
        out.push(format!("{exc}||{d}/*{p}{opt_str}"));
    }
    out
}

/// Regex escapes WebKit's content-blocker regex engine accepts.
fn webkit_regex(js: &str) -> Option<String> {
    if !js.is_ascii() {
        return None;
    }
    let mut out = String::new();
    let chars: Vec<char> = js.chars().collect();
    let mut i = 0;
    let mut in_class = false;
    let mut depth = 0i32;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '\\' => {
                let n = *chars.get(i + 1)?;
                match n {
                    '/' => out.push('/'),
                    '.' | '?' | '-' | '+' | '*' | '(' | ')' | '[' | ']' | '^' | '$' | '&' | '='
                    | ':' | '%' | '#' | '_' | '~' | '!' | ',' | ';' | '@' | '\'' | '"' => {
                        if matches!(
                            n,
                            '.' | '?' | '+' | '*' | '(' | ')' | '[' | ']' | '^' | '$' | '-'
                        ) {
                            out.push('\\');
                        }
                        out.push(n);
                    }
                    _ => return None, // \d \w \s \b, back-references, etc.
                }
                i += 2;
                continue;
            }
            '|' | '{' | '}' => return None,
            '[' if !in_class => {
                in_class = true;
                out.push(c);
                if chars.get(i + 1) == Some(&'^') {
                    out.push('^');
                    i += 1;
                }
            }
            ']' if in_class => {
                in_class = false;
                out.push(c);
            }
            '^' if !in_class && i != 0 => return None,
            '$' if !in_class && i != chars.len() - 1 => return None,
            '(' if !in_class => {
                if chars.get(i + 1) == Some(&'?') {
                    return None;
                }
                depth += 1;
                out.push(c);
            }
            ')' if !in_class => {
                depth -= 1;
                out.push(c);
            }
            '*' | '+' | '?' if !in_class && matches!(chars.get(i + 1), Some('?')) => return None, // lazy
            _ => out.push(c),
        }
        i += 1;
    }
    (depth == 0 && !in_class && !out.is_empty()).then_some(out)
}

fn domain_list(v: &str) -> Option<(Vec<String>, Vec<String>)> {
    let (mut pos, mut neg) = (vec![], vec![]);
    for d in v.split('|') {
        let (n, d) = match d.strip_prefix('~') {
            Some(r) => (true, r),
            None => (false, d),
        };
        if d.is_empty() || d.ends_with(".*") || !d.is_ascii() {
            return None;
        }
        let d = format!("*{}", d.to_ascii_lowercase());
        if n {
            neg.push(d)
        } else {
            pos.push(d)
        }
    }
    if !pos.is_empty() && !neg.is_empty() {
        return None;
    }
    Some((pos, neg))
}

/// Converts a regex network filter into a WebKit content-blocker rule.
/// Returns (is_exception, rule) or None when it can't be expressed faithfully.
pub fn regex_rule(line: &str) -> Option<(bool, Value)> {
    let t = line.trim();
    if t.starts_with('!') || t.contains("##") || t.contains("#@#") {
        return None;
    }
    let (pattern, opts) = split_options(t)?;
    if !is_regex_pattern(pattern) {
        return None;
    }
    let exception = pattern.starts_with("@@");
    let p = pattern.strip_prefix("@@").unwrap_or(pattern);
    let url_filter = webkit_regex(&p[1..p.len() - 1])?;

    let mut trigger = Map::new();
    trigger.insert("url-filter".into(), json!(url_filter));
    let mut types: Vec<&str> = vec![];
    for o in opts.split(',').map(str::trim).filter(|o| !o.is_empty()) {
        let (name, value) = match o.find('=') {
            Some(i) => (&o[..i], Some(&o[i + 1..])),
            None => (o, None),
        };
        match (name, value) {
            ("script", None) => types.push("script"),
            ("image", None) => types.push("image"),
            ("stylesheet" | "css", None) => types.push("style-sheet"),
            ("font", None) => types.push("font"),
            ("media", None) => types.push("media"),
            // Only the resource types Brave's converter emits, so Safari never sees an unknown one.
            ("xmlhttprequest" | "xhr" | "websocket" | "ping" | "other" | "object", None) => {
                types.push("raw")
            }
            ("doc" | "document", None) => types.push("document"),
            ("popup", None) => types.push("popup"),
            ("all", None) => {}
            ("1p" | "first-party" | "~third-party" | "~3p", None) => {
                trigger.insert("load-type".into(), json!(["first-party"]));
            }
            ("3p" | "third-party" | "~first-party" | "~1p", None) => {
                trigger.insert("load-type".into(), json!(["third-party"]));
            }
            ("match-case", None) => {
                trigger.insert("url-filter-is-case-sensitive".into(), json!(true));
            }
            ("important", None) if !exception => {}
            ("domain" | "from", Some(v)) => {
                let (pos, neg) = domain_list(v)?;
                if !pos.is_empty() {
                    trigger.insert("if-domain".into(), json!(pos));
                }
                if !neg.is_empty() {
                    trigger.insert("unless-domain".into(), json!(neg));
                }
            }
            // A host-anchored regex already pins the destination; plain positive to= is redundant.
            ("to", Some(v)) if url_filter.starts_with('^') && !v.contains('~') => {}
            _ => return None,
        }
    }
    if !types.is_empty() {
        types.sort();
        types.dedup();
        trigger.insert("resource-type".into(), json!(types));
    }
    let action = if exception {
        json!({"type": "ignore-previous-rules"})
    } else {
        json!({"type": "block"})
    };
    Some((
        exception,
        json!({ "trigger": Value::Object(trigger), "action": action }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_has_and_frames() {
        assert!(has_nested_has(".fail:has(~ a:has(b))"));
        assert!(!has_nested_has(".fail:has(+ a > b)"));
        assert!(!has_nested_has(".fail:not(:has(c))"));
        assert!(!has_nested_has(".a:has(b), .c:has(d)"));
        assert_eq!(
            strip_frame_suffix("a.io>>,localhost>>##+js(set, x, 1)"),
            "a.io,localhost##+js(set, x, 1)"
        );
        assert_eq!(strip_frame_suffix("/x>>y$script"), "/x>>y$script");
    }

    #[test]
    fn to_rewrite() {
        assert_eq!(
            rewrite_to_option("/bnf1.$script,to=ublockorigin.github.io|localhost"),
            vec![
                "||ublockorigin.github.io/bnf1.$script",
                "||ublockorigin.github.io/*/bnf1.$script",
                "||localhost/bnf1.$script",
                "||localhost/*/bnf1.$script",
            ]
        );
        assert_eq!(rewrite_to_option("/x$doc,to=~gov"), vec!["/x$doc,to=~gov"]);
        assert_eq!(rewrite_to_option("||a.com^$to=a.com"), vec!["||a.com^"]);
        assert_eq!(
            rewrite_to_option("example.com##.ad"),
            vec!["example.com##.ad"]
        );
    }

    #[test]
    fn regex() {
        let (exc, r) = regex_rule(r"@@/bnf3\.js$/$from=ublockorigin.github.io|localhost").unwrap();
        assert!(exc);
        assert_eq!(r["trigger"]["url-filter"], r"bnf3\.js$");
        assert_eq!(
            r["trigger"]["if-domain"],
            json!(["*ublockorigin.github.io", "*localhost"])
        );
        let (_, r) = regex_rule(r"/^https:\/\/vietg[a-z]v[0-9]*\.cc\//$doc,to=cc").unwrap();
        assert_eq!(
            r["trigger"]["url-filter"],
            r"^https://vietg[a-z]v[0-9]*\.cc/"
        );
        assert_eq!(r["trigger"]["resource-type"], json!(["document"]));
        assert!(regex_rule(r"/a|b/$script").is_none());
        assert!(regex_rule(r"/\d+/$script").is_none());
        assert!(regex_rule(r"/x/$script,domain=a.com|~b.com").is_none());
        assert!(regex_rule(r"/x/$script,redirect=noop.js").is_none());
    }

    #[test]
    fn selectors() {
        assert_eq!(
            split_selectors(r#"a, b[x="1,2"], c:has(d, e)"#),
            vec!["a", r#"b[x="1,2"]"#, "c:has(d, e)"]
        );
        let (rules, n) = clean_rules(vec![
            json!({"trigger":{}, "action":{"type":"css-display-none","selector":".a, .b:has-text(x)"}}),
        ]);
        assert_eq!(n, 1);
        assert_eq!(rules[0]["action"]["selector"], ".a");
    }
}
