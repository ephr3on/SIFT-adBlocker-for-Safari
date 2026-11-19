//! abcompile: compiles adblock filter lists into everything the Safari blocker needs, using
//! brave/adblock-rust as the filter engine.
//!
//! Outputs:
//!   1. Safari Content Blocker rule lists (one per blocker), via adblock-rust's
//!      `content-blocking` converter: network blocking + plain CSS element hiding.
//!   2. Scriptlet bundles for the web extension (uBlock-style `##+js(...)` filters), one file
//!      per scriptlet, registered only on the sites that need them.
//!   3. Procedural / action cosmetic filters (`:has-text()`, `:upward()`, `:remove()`, `:style()`
//!      ...) that Safari's native format can't express, sharded by hostname.
//!   4. registry.json (what the extension registers) and stats.json (shown by the app).
//!
//! Usage: abcompile <lists.conf> <cache-dir> <project-dir>

mod dnr;
mod safari;

use adblock::content_blocking::CbRule;
use adblock::filters::cosmetic::{
    CosmeticFilter, CosmeticFilterAction, CosmeticFilterMask, CosmeticFilterOperator,
};
use adblock::lists::{parse_filter, FilterFormat, FilterSet, ParseOptions, ParsedLine};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_RULES: usize = 150_000;
const COSMETIC_SHARDS: u64 = 8;
const SCRIPTLET_TEMPLATE: &str = include_str!("../templates/scriptlet.js");

// ---------------------------------------------------------------------------------------------
// Configuration

struct ListEntry {
    blockers: Vec<String>,
    trusted: bool,
    name: String,
}

fn read_conf(path: &Path) -> Vec<ListEntry> {
    let text = fs::read_to_string(path).expect("read lists.conf");
    let mut out = vec![];
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 {
            eprintln!("warning: ignoring malformed lists.conf line: {line}");
            continue;
        }
        out.push(ListEntry {
            blockers: cols[0]
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            trusted: cols[1].eq_ignore_ascii_case("yes"),
            name: cols[2].to_string(),
        });
    }
    out
}

// ---------------------------------------------------------------------------------------------
// uBlock Origin list preprocessor (!#include, !#if/!#else/!#endif)

fn eval_condition(expr: &str) -> bool {
    // Environment we present to uBO lists: Safari, desktop, no HTML filtering.
    const TRUE_TOKENS: &[&str] = &["env_safari", "env_webkit", "cap_user_stylesheet"];
    let expr = expr.trim();
    expr.split("||").any(|disj| {
        disj.split("&&").all(|term| {
            let mut t = term.trim().trim_matches(|c| c == '(' || c == ')').trim();
            let mut neg = false;
            while let Some(rest) = t.strip_prefix('!') {
                neg = !neg;
                t = rest.trim();
            }
            TRUE_TOKENS.contains(&t) != neg
        })
    })
}

fn preprocess(text: &str, cache: &Path, list_file: &str, depth: usize, out: &mut String) {
    let mut stack: Vec<bool> = vec![];
    for line in text.lines() {
        let t = line.trim();
        if let Some(expr) = t.strip_prefix("!#if ") {
            stack.push(eval_condition(expr));
            continue;
        }
        if t == "!#else" {
            if let Some(top) = stack.last_mut() {
                *top = !*top;
            }
            continue;
        }
        if t == "!#endif" {
            stack.pop();
            continue;
        }
        if !stack.iter().all(|b| *b) {
            continue;
        }
        if let Some(inc) = t.strip_prefix("!#include ") {
            let inc_file = format!("{list_file}__{}", inc.trim().replace('/', "_"));
            match fs::read_to_string(cache.join(&inc_file)) {
                Ok(sub) if depth < 4 => preprocess(&sub, cache, list_file, depth + 1, out),
                _ => eprintln!("warning: {list_file}: missing include {inc}"),
            }
            continue;
        }
        for l in safari::rewrite_to_option(line) {
            out.push_str(&l);
            out.push('\n');
        }
    }
}

fn load_list(cache: &Path, name: &str) -> Option<String> {
    let file = format!("{name}.txt");
    let text = fs::read_to_string(cache.join(&file)).ok()?;
    let mut out = String::with_capacity(text.len());
    preprocess(&text, cache, &file, 0, &mut out);
    Some(out)
}

fn looks_like_hosts(text: &str) -> bool {
    let mut n = 0;
    let mut hosts = 0;
    for l in text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with('!'))
    {
        n += 1;
        if l.starts_with("0.0.0.0 ")
            || l.starts_with("127.0.0.1 ")
            || l.starts_with("0.0.0.0\t")
            || l.starts_with("127.0.0.1\t")
        {
            hosts += 1;
        }
        if n >= 50 {
            break;
        }
    }
    n > 0 && hosts * 2 > n
}

fn parse_opts(text: &str) -> ParseOptions {
    ParseOptions {
        format: if looks_like_hosts(text) {
            FilterFormat::Hosts
        } else {
            FilterFormat::Standard
        },
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------------------------
// Scriptlet argument parsing (mirrors adblock-rust's crate-private parse_scriptlet_args)

fn index_next_unescaped_separator(s: &str, separator: char) -> (Option<usize>, bool) {
    let mut new_arg_end = 0;
    let mut needs_transform = false;
    while new_arg_end < s.len() {
        let rest = &s[new_arg_end..];
        if let Some(i) = rest.find(separator) {
            let mut trailing_escapes = 0;
            while trailing_escapes < i && rest[..i - trailing_escapes].ends_with('\\') {
                trailing_escapes += 1;
            }
            if trailing_escapes % 2 == 0 {
                new_arg_end += i;
                break;
            } else {
                new_arg_end += i + 1;
                needs_transform = true;
                continue;
            }
        } else {
            return (None, needs_transform);
        }
    }
    (
        if new_arg_end >= s.len() {
            None
        } else {
            Some(new_arg_end)
        },
        needs_transform,
    )
}

fn normalize_arg(arg: &str, separator: char) -> String {
    let mut output = String::with_capacity(arg.len());
    let mut escaped = false;
    for i in arg.chars() {
        if i == '\\' {
            if escaped {
                escaped = false;
                output += "\\\\";
            } else {
                escaped = true;
            }
            continue;
        }
        if escaped {
            if i != separator {
                output.push('\\');
            }
            escaped = false;
        }
        output.push(i);
    }
    output
}

fn parse_scriptlet_args(mut args: &str) -> Option<Vec<String>> {
    let mut args_vec = vec![];
    if args.trim().is_empty() {
        return Some(args_vec);
    }
    loop {
        if let Some(i) = args.find(|c: char| !c.is_whitespace()) {
            args = &args[i..];
        }
        let (arg, needs_transform, sep);
        match args.chars().next() {
            Some(qc) if qc == '"' || qc == '\'' || qc == '`' => {
                args = &args[1..];
                let (i, nt) = index_next_unescaped_separator(args, qc);
                let i = i?;
                arg = &args[..i];
                needs_transform = nt;
                sep = qc;
                args = &args[i + 1..];
                if let Some(i) = args.find(|c: char| !c.is_whitespace()) {
                    args = &args[i..];
                }
                if args.starts_with(',') {
                    args = &args[1..];
                } else if !args.trim().is_empty() {
                    return None;
                } else {
                    args = "";
                }
            }
            Some(_) => {
                let (i, nt) = index_next_unescaped_separator(args, ',');
                arg = args[..i.unwrap_or(args.len())].trim_end();
                needs_transform = nt;
                sep = ',';
                args = &args[i.map(|i| i + 1).unwrap_or(args.len())..];
            }
            None => break,
        }
        args_vec.push(if needs_transform {
            normalize_arg(arg, sep)
        } else {
            arg.to_string()
        });
        if args.is_empty() {
            break;
        }
    }
    Some(args_vec)
}

// ---------------------------------------------------------------------------------------------
// Filter locations (the part before ##)

#[derive(Default, Clone)]
struct Loc {
    hosts: Vec<String>,
    not_hosts: Vec<String>,
    ents: Vec<String>,
    not_ents: Vec<String>,
}

fn valid_host(h: &str) -> bool {
    !h.is_empty()
        && h.len() < 250
        && h.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-' || b == b'_'
        })
        && !h.starts_with('.')
        && !h.ends_with('.')
        && !h.contains("..")
}

fn parse_loc(line: &str) -> Option<Loc> {
    let sharp = line.find('#')?;
    let mut loc = Loc::default();
    for item in line[..sharp].split(',') {
        let item = item.trim().to_ascii_lowercase();
        if item.is_empty() {
            continue;
        }
        let (neg, item) = match item.strip_prefix('~') {
            Some(rest) => (true, rest.to_string()),
            None => (false, item),
        };
        // "example.*" = example on any top-level domain; "example.*>>" = only frames inside it.
        let (ent, frames) = match item.strip_suffix(".*>>") {
            Some(e) => (Some(e), true),
            None => (item.strip_suffix(".*"), false),
        };
        if let Some(ent) = ent {
            if !valid_host(ent) {
                continue;
            }
            let key = if frames {
                format!("{ent}>>")
            } else {
                ent.to_string()
            };
            if neg {
                loc.not_ents.push(key)
            } else {
                loc.ents.push(key)
            }
        } else {
            // uBO "example.com>>": only frames embedded in example.com (key keeps the ">>").
            let bare = item.strip_suffix(">>").unwrap_or(&item);
            if !valid_host(bare) {
                continue;
            }
            if neg {
                loc.not_hosts.push(item)
            } else {
                loc.hosts.push(item)
            }
        }
    }
    Some(loc)
}

// ---------------------------------------------------------------------------------------------
// Scriptlet resources

#[derive(Deserialize)]
struct RawResource {
    name: String,
    #[serde(default)]
    aliases: Vec<String>,
    kind: Value,
    content: String,
    #[serde(default)]
    dependencies: Vec<String>,
}

struct Resource {
    name: String,
    code: String,
    function: Option<String>,
    dependencies: Vec<String>,
    requires_trust: bool,
}

/// One entry of ubo-scriptlets.json (built by scripts/build-ubo-scriptlets.js).
#[derive(Deserialize)]
struct UboScriptlet {
    name: String,
    #[serde(default)]
    aliases: Vec<String>,
    #[serde(default)]
    dependencies: Vec<String>,
    #[serde(default, rename = "requiresTrust")]
    requires_trust: bool,
    code: String,
}

fn fix_scriptlet_code(code: &str) -> String {
    // uBO injects scriptlets through a <script> element, so `document.currentScript` is
    // non-null while they install. Safari's MAIN-world content scripts run with it null,
    // which would make set-constant's "is this my own read?" check match every async
    // page callback. A unique sentinel restores uBO's behaviour.
    code.replace(
        "const thisScript = document.currentScript;",
        "const thisScript = document.currentScript || {};",
    )
}

fn function_name(code: &str) -> Option<String> {
    let rest = code.trim_start();
    let rest = rest
        .strip_prefix("async")
        .map(str::trim_start)
        .unwrap_or(rest);
    let rest = rest
        .strip_prefix("function")?
        .trim_start()
        .trim_start_matches('*')
        .trim_start();
    let end = rest.find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))?;
    (end > 0).then(|| rest[..end].to_string())
}

struct Resources {
    by_name: HashMap<String, usize>,
    list: Vec<Resource>,
}

impl Resources {
    fn load(path: &Path) -> Resources {
        let raw: Vec<RawResource> =
            serde_json::from_str(&fs::read_to_string(path).expect("read resources.json"))
                .expect("parse resources.json");
        let mut list = vec![];
        let mut by_name = HashMap::new();
        for r in raw {
            let is_js =
                r.kind.to_string().contains("javascript") || r.kind.to_string().contains("fn");
            if !is_js {
                continue;
            }
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(r.content.trim())
            else {
                continue;
            };
            let Ok(code) = String::from_utf8(bytes) else {
                continue;
            };
            let code = fix_scriptlet_code(&code);
            let function = function_name(&code);
            let idx = list.len();
            by_name.insert(r.name.clone(), idx);
            for a in &r.aliases {
                by_name.entry(a.clone()).or_insert(idx);
            }
            let requires_trust = r.name.starts_with("trusted-");
            list.push(Resource {
                name: r.name,
                code,
                function,
                dependencies: r.dependencies,
                requires_trust,
            });
        }
        Resources { by_name, list }
    }

    /// uBlock Origin's own scriptlets replace Brave's copies of the same name (and aliases), so
    /// the scriptlets always match what uBO's filter lists expect. Brave's copy stays for the
    /// few resources uBO doesn't ship here (e.g. surrogate scripts).
    fn add_ubo(&mut self, path: &Path) -> usize {
        let Ok(text) = fs::read_to_string(path) else {
            return 0;
        };
        let Ok(entries) = serde_json::from_str::<Vec<UboScriptlet>>(&text) else {
            eprintln!(
                "warning: {} is not valid, using Brave's scriptlets",
                path.display()
            );
            return 0;
        };
        let n = entries.len();
        for e in entries {
            let code = fix_scriptlet_code(&e.code);
            let function = function_name(&code);
            let idx = self.list.len();
            for key in std::iter::once(&e.name).chain(e.aliases.iter()) {
                self.by_name.insert(key.clone(), idx);
            }
            let requires_trust = e.requires_trust || e.name.starts_with("trusted-");
            self.list.push(Resource {
                name: e.name,
                code,
                function,
                dependencies: e.dependencies,
                requires_trust,
            });
        }
        n
    }

    fn get(&self, name: &str) -> Option<&Resource> {
        let name = if name.ends_with(".js") || name.ends_with(".fn") {
            name.to_string()
        } else {
            format!("{name}.js")
        };
        self.by_name.get(&name).map(|&i| &self.list[i])
    }

    /// Function name to call + all code (dependencies first) needed for this scriptlet.
    fn assemble(&self, res: &Resource) -> Option<(String, String)> {
        let mut seen = BTreeSet::new();
        let mut code = String::new();
        fn add_deps(
            rs: &Resources,
            r: &Resource,
            seen: &mut BTreeSet<String>,
            code: &mut String,
        ) -> bool {
            for d in &r.dependencies {
                if seen.insert(d.clone()) {
                    let Some(dep) = rs.get(d) else { return false };
                    if !add_deps(rs, dep, seen, code) {
                        return false;
                    }
                    code.push_str(&dep.code);
                    code.push('\n');
                }
            }
            true
        }
        if !add_deps(self, res, &mut seen, &mut code) {
            return None;
        }
        match &res.function {
            Some(f) => {
                code.push_str(&res.code);
                Some((f.clone(), code))
            }
            None if !res.code.contains("{{1}}") => {
                // Plain script (surrogate): wrap so it can be invoked like a scriptlet.
                code.push_str("function __absRawScriptlet() {\n");
                code.push_str(&res.code);
                code.push_str("\n}\n");
                Some(("__absRawScriptlet".to_string(), code))
            }
            None => None,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Collected rules

struct ScriptRule {
    unhide: bool,
    loc: Loc,
    args: Vec<String>,
    trusted: bool,
}

struct CosRule {
    unhide: bool,
    loc: Loc,
    key: String,
    value: Value,
}

#[derive(Default)]
struct ScriptletGroup {
    args: Vec<Vec<String>>,
    arg_index: HashMap<Vec<String>, usize>,
    hosts: BTreeMap<String, BTreeSet<usize>>,
    ents: BTreeMap<String, BTreeSet<usize>>,
    xhosts: BTreeMap<String, BTreeSet<usize>>,
    xents: BTreeMap<String, BTreeSet<usize>>,
    generic_exc: BTreeSet<usize>,
}

impl ScriptletGroup {
    fn index(&mut self, args: &[String]) -> usize {
        if let Some(&i) = self.arg_index.get(args) {
            return i;
        }
        let i = self.args.len();
        self.args.push(args.to_vec());
        self.arg_index.insert(args.to_vec(), i);
        i
    }
}

fn add_all(map: &mut BTreeMap<String, BTreeSet<usize>>, keys: &[String], idx: usize) {
    for k in keys {
        map.entry(k.clone()).or_default().insert(idx);
    }
}

fn idx_map_json(map: &BTreeMap<String, BTreeSet<usize>>, drop: &BTreeSet<usize>) -> Value {
    let mut obj = serde_json::Map::new();
    for (k, v) in map {
        let v: Vec<usize> = v.iter().filter(|i| !drop.contains(i)).copied().collect();
        if !v.is_empty() {
            obj.insert(k.clone(), json!(v));
        }
    }
    Value::Object(obj)
}

fn set_json(set: &BTreeSet<String>) -> Value {
    Value::Object(set.iter().map(|k| (k.clone(), json!(1))).collect())
}

fn host_patterns(hosts: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut v: Vec<String> = hosts
        .into_iter()
        .map(|h| format!("*://*.{}/*", h.trim_end_matches(">>")))
        .collect();
    v.sort();
    v.dedup();
    v
}

fn fnv(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn file_safe(name: &str) -> String {
    name.trim_end_matches(".js")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Every resource of the library (scriptlet surrogates, noop files, tiny images…) by name and
/// alias, as (file name with a proper extension, bytes) for DNR redirects.
fn load_redirect_resources(path: &Path) -> HashMap<String, (String, Vec<u8>)> {
    let mut out = HashMap::new();
    let Ok(text) = fs::read_to_string(path) else {
        return out;
    };
    let Ok(raw) = serde_json::from_str::<Vec<RawResource>>(&text) else {
        return out;
    };
    for r in raw {
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(r.content.trim()) else {
            continue;
        };
        let mime = r.kind.get("mime").and_then(Value::as_str).unwrap_or("");
        let ext = match mime {
            "application/javascript" => "js",
            "text/html" => "html",
            "text/css" => "css",
            "text/plain" => "txt",
            "text/xml" => "xml",
            "application/json" => "json",
            "image/gif" => "gif",
            "image/png" => "png",
            "audio/mp3" | "audio/mpeg" => "mp3",
            "video/mp4" => "mp4",
            _ => continue, // functions ("fn" kind) and unknown types can't be served as files
        };
        let base: String = r
            .name
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let file = if base.ends_with(&format!(".{ext}")) {
            base
        } else {
            format!("{base}.{ext}")
        };
        for key in std::iter::once(&r.name).chain(r.aliases.iter()) {
            out.entry(key.clone())
                .or_insert_with(|| (file.clone(), bytes.clone()));
        }
    }
    out
}

// ---------------------------------------------------------------------------------------------

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 4 {
        eprintln!("usage: abcompile <lists.conf> <cache-dir> <project-dir>");
        std::process::exit(2);
    }
    let conf = read_conf(Path::new(&args[1]));
    let cache = PathBuf::from(&args[2]);
    let project = PathBuf::from(&args[3]);
    let gen_dir = project.join("WebExtension/Resources/generated");
    let _ = fs::remove_dir_all(&gen_dir);
    fs::create_dir_all(&gen_dir).unwrap();

    // Load lists (+ the user's own rules, which go into the Custom blocker).
    let mut lists: Vec<(ListEntry, String)> = vec![];
    for entry in conf {
        match load_list(&cache, &entry.name) {
            Some(text) => lists.push((entry, text)),
            None => eprintln!("warning: list '{}' not in cache, skipped", entry.name),
        }
    }
    let custom = fs::read_to_string(project.join("my-filters.txt")).unwrap_or_default();
    lists.push((
        ListEntry {
            blockers: vec!["Custom".into()],
            trusted: true,
            name: "my-filters".into(),
        },
        custom,
    ));

    let mut stats = json!({ "generated": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs(), "blockers": [], "lists": [] });

    // 1. Content blockers -------------------------------------------------------------------
    let mut blocker_order: Vec<String> = vec![];
    for (e, _) in &lists {
        for b in &e.blockers {
            if !blocker_order.contains(b) {
                blocker_order.push(b.clone());
            }
        }
    }
    // Selectors some list hides on every site (`##selector`), to tell real generic hides
    // apart from rules adblock-rust invents out of `site#@#selector` exceptions.
    let generic_hides: std::collections::HashSet<String> = lists
        .iter()
        .flat_map(|(_, text)| text.lines())
        .filter_map(|l| l.trim().strip_prefix("##"))
        .filter(|sel| !sel.starts_with('+') && !sel.starts_with('^'))
        .map(|sel| sel.trim().to_string())
        .collect();
    for b in &blocker_order {
        let mut set = FilterSet::new(true);
        let mut names = vec![];
        for (e, text) in lists.iter().filter(|(e, _)| e.blockers.contains(b)) {
            let text: String = text
                .lines()
                .map(safari::strip_frame_suffix)
                .collect::<Vec<_>>()
                .join("\n");
            set.add_filter_list(text.clone(), parse_opts(&text));
            names.push(e.name.clone());
        }
        let (cb, used): (Vec<CbRule>, Vec<String>) =
            set.into_content_blocking().unwrap_or_default();
        let used: BTreeSet<String> = used.into_iter().collect();
        let cb: Vec<Value> = cb
            .iter()
            .map(|r| serde_json::to_value(r).unwrap())
            .collect();
        // Procedural selectors can't run in Safari's CSS engine; the web extension handles them.
        let (cb, cleaned) = safari::clean_rules(cb);
        let cb = safari::drop_shadowed_generic(cb, &generic_hides);
        let cb = safari::star_domains(cb);
        // Regex network filters adblock-rust's converter skipped, if WebKit can express them.
        let (mut extra_block, mut extra_exc) = (vec![], vec![]);
        for (_, text) in lists.iter().filter(|(e, _)| e.blockers.contains(b)) {
            for line in text.lines() {
                let l = line.trim();
                if !l.starts_with('/') && !l.starts_with("@@/") || used.contains(l) {
                    continue;
                }
                if let Some((exc, rule)) = safari::regex_rule(l) {
                    if exc {
                        extra_exc.push(rule)
                    } else {
                        extra_block.push(rule)
                    }
                }
            }
        }
        let n_regex = extra_block.len() + extra_exc.len();
        // Order matters: blocks, then all ignore-previous-rules exceptions last.
        let is_exc = |r: &Value| r["action"]["type"] == "ignore-previous-rules";
        let (mut rules, excs): (Vec<Value>, Vec<Value>) = cb.into_iter().partition(|r| !is_exc(r));
        rules.extend(extra_block);
        let mut excs = excs;
        excs.extend(extra_exc);
        let total = rules.len() + excs.len();
        if total > MAX_RULES {
            rules.truncate(MAX_RULES.saturating_sub(excs.len()));
            eprintln!("WARNING: {b}: {total} rules > {MAX_RULES}; truncated. Move a list to another blocker.");
        }
        rules.extend(excs);
        let json = if rules.is_empty() {
            r#"[{"trigger":{"url-filter":"^adblock-safari-placeholder:"},"action":{"type":"block"}}]"#.to_string()
        } else {
            serde_json::to_string(&rules).unwrap()
        };
        let dir = project.join("Blockers").join(b);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("blockerList.json"), json).unwrap();
        eprintln!(
            "blocker {b:<11} {:>7} rules  (+{n_regex} regex, -{cleaned} procedural)  ({})",
            rules.len(),
            names.join(", ")
        );
        stats["blockers"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "name": b, "rules": rules.len(), "lists": names }));
    }

    // 2. Cosmetic filters for the web extension ---------------------------------------------
    let mut script_rules: Vec<ScriptRule> = vec![];
    let mut cos_rules: Vec<CosRule> = vec![];
    let mut seen_lists = BTreeSet::new();
    for (e, text) in &lists {
        if !seen_lists.insert(e.name.clone()) {
            continue;
        }
        let mut version = String::new();
        for line in text.lines() {
            if version.is_empty() && line.starts_with('!') {
                let l = line.to_ascii_lowercase();
                if l.starts_with("! last modified:") || l.starts_with("! version:") {
                    version = line[line.find(':').unwrap() + 1..].trim().to_string();
                }
            }
            if !line.contains('#') || line.starts_with('!') || line.starts_with('#') {
                continue;
            }
            let Ok(ParsedLine::Cosmetic(f)) = parse_filter(
                &safari::strip_frame_suffix(line),
                true,
                ParseOptions::default(),
            ) else {
                continue;
            };
            let Some(loc) = parse_loc(line.trim()) else {
                continue;
            };
            let unhide = f.mask.contains(CosmeticFilterMask::UNHIDE);
            if f.mask.contains(CosmeticFilterMask::SCRIPT_INJECT) {
                let Some(CosmeticFilterOperator::CssSelector(raw)) = f.selector.first() else {
                    continue;
                };
                let Some(args) = parse_scriptlet_args(raw) else {
                    continue;
                };
                script_rules.push(ScriptRule {
                    unhide,
                    loc,
                    args,
                    trusted: e.trusted,
                });
            } else if is_procedural(&f) || is_raw(&f) {
                // Selectors with procedural syntax adblock-rust couldn't split into operators
                // (e.g. nested in :has()/:not()) go to the engine's own uBO-syntax parser.
                let ops = if is_raw(&f) {
                    let Some(CosmeticFilterOperator::CssSelector(s)) = f.selector.first() else {
                        continue;
                    };
                    json!([{ "type": "ubo", "arg": s }])
                } else {
                    json!(f.selector)
                };
                let value = json!([ops, f.action]);
                // The cosmetic engine runs in every frame of the site; treat "host>>" as "host".
                let mut loc = loc;
                for v in [
                    &mut loc.hosts,
                    &mut loc.not_hosts,
                    &mut loc.ents,
                    &mut loc.not_ents,
                ] {
                    for h in v.iter_mut() {
                        *h = h.trim_end_matches(">>").to_string();
                    }
                }
                cos_rules.push(CosRule {
                    unhide,
                    loc,
                    key: value.to_string(),
                    value,
                });
            }
        }
        stats["lists"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "name": e.name, "version": version }));
    }

    let mut resources = Resources::load(&cache.join("resources.json"));
    let ubo_count = resources.add_ubo(&cache.join("ubo-scriptlets.json"));
    println!(
        "scriptlet code: {}",
        if ubo_count > 0 {
            format!("uBlock Origin ({ubo_count} entries), Brave for the rest")
        } else {
            "Brave's copy".to_string()
        }
    );
    let mut registry: Vec<Value> = vec![];
    // Shared "already ran" marker of the scriptlet bundles: a neutral random name.
    let sym = format!("_{:x}", fnv(&format!("{:?}", std::time::SystemTime::now())));

    // 2a. Scriptlets
    let mut groups: BTreeMap<String, ScriptletGroup> = BTreeMap::new();
    let mut all_exc_hosts = BTreeSet::new();
    let mut all_exc_ents = BTreeSet::new();
    let (mut sl_skipped, mut sl_unknown) = (0usize, BTreeSet::new());
    for r in script_rules.iter().filter(|r| !r.unhide) {
        if r.args.is_empty() || (r.loc.hosts.is_empty() && r.loc.ents.is_empty()) {
            sl_skipped += 1;
            continue;
        }
        let Some(res) = resources.get(&r.args[0]) else {
            sl_unknown.insert(r.args[0].clone());
            continue;
        };
        if res.requires_trust && !r.trusted {
            sl_skipped += 1;
            continue;
        }
        let call = &r.args[1..];
        if call.len() == 1 && call[0].starts_with('{') && call[0].ends_with('}') {
            sl_skipped += 1;
            continue;
        }
        let g = groups.entry(res.name.clone()).or_default();
        let idx = g.index(call);
        add_all(&mut g.hosts, &r.loc.hosts, idx);
        add_all(&mut g.ents, &r.loc.ents, idx);
        add_all(&mut g.xhosts, &r.loc.not_hosts, idx);
        add_all(&mut g.xents, &r.loc.not_ents, idx);
    }
    for r in script_rules.iter().filter(|r| r.unhide) {
        if r.args.is_empty() {
            all_exc_hosts.extend(r.loc.hosts.iter().cloned());
            all_exc_ents.extend(r.loc.ents.iter().cloned());
            continue;
        }
        let Some(res) = resources.get(&r.args[0]) else {
            continue;
        };
        let Some(g) = groups.get_mut(&res.name) else {
            continue;
        };
        let Some(&idx) = g.arg_index.get(&r.args[1..]) else {
            continue;
        };
        if r.loc.hosts.is_empty() && r.loc.ents.is_empty() {
            g.generic_exc.insert(idx);
        } else {
            add_all(&mut g.xhosts, &r.loc.hosts, idx);
            add_all(&mut g.xents, &r.loc.ents, idx);
        }
    }
    // Host rules: one bundle per scriptlet, registered only on its sites.
    // Entity rules (example.*): one bundle per scriptlet, NOT registered statically; the small
    // entity gate (entity-gate.js) injects it when a page's hostname matches an entity.
    let (mut sl_files, mut sl_calls, mut sl_hosts) = (0, 0, BTreeSet::new());
    let mut entity_bundles: Vec<String> = vec![];
    let mut entity_gate: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    for (name, g) in &groups {
        let Some(res) = resources.get(name) else {
            continue;
        };
        let Some((func, code)) = resources.assemble(res) else {
            sl_unknown.insert(name.clone());
            continue;
        };
        let base = file_safe(name);
        for (kind, map) in [("h", &g.hosts), ("e", &g.ents)] {
            // Keep only the calls this bundle needs, re-indexed from 0.
            let used: BTreeSet<usize> = map
                .values()
                .flatten()
                .filter(|i| !g.generic_exc.contains(i))
                .copied()
                .collect();
            if used.is_empty() {
                continue;
            }
            let remap: HashMap<usize, usize> =
                used.iter().enumerate().map(|(n, &o)| (o, n)).collect();
            let rm = |m: &BTreeMap<String, BTreeSet<usize>>| -> BTreeMap<String, BTreeSet<usize>> {
                m.iter()
                    .map(|(k, v)| {
                        (
                            k.clone(),
                            v.iter()
                                .filter_map(|i| remap.get(i).copied())
                                .collect::<BTreeSet<usize>>(),
                        )
                    })
                    .filter(|(_, v)| !v.is_empty())
                    .collect()
            };
            let mut data = serde_json::Map::new();
            data.insert(kind.into(), idx_map_json(&rm(map), &BTreeSet::new()));
            data.insert(
                "a".into(),
                json!(used.iter().map(|&i| &g.args[i]).collect::<Vec<_>>()),
            );
            data.insert("xh".into(), idx_map_json(&rm(&g.xhosts), &BTreeSet::new()));
            data.insert("xe".into(), idx_map_json(&rm(&g.xents), &BTreeSet::new()));
            data.insert("ah".into(), set_json(&all_exc_hosts));
            data.insert("ae".into(), set_json(&all_exc_ents));
            let file = format!("sl{}-{base}.js", if kind == "e" { "e" } else { "" });
            let js = SCRIPTLET_TEMPLATE
                .replace("__DATA__", &Value::Object(data).to_string())
                .replace("__FN__", &func)
                .replace("__SYM__", &sym)
                .replace("__CODE__", &code)
                .replace("__NAME__", file.trim_end_matches(".js"));
            fs::write(gen_dir.join(&file), js).unwrap();
            if kind == "h" {
                map.keys().for_each(|k| {
                    sl_hosts.insert(k.clone());
                });
                registry.push(json!({
                    "id": file.trim_end_matches(".js"),
                    "js": [format!("generated/{file}")],
                    "matches": host_patterns(map.keys().cloned()),
                    "world": "MAIN",
                    "runAt": "document_start",
                    "allFrames": true,
                }));
            } else {
                let bi = entity_bundles.len();
                entity_bundles.push(format!("generated/{file}"));
                for ent in map.keys() {
                    entity_gate.entry(ent.clone()).or_default().insert(bi);
                }
            }
            sl_files += 1;
        }
        sl_calls += g.args.len() - g.generic_exc.len();
    }
    // Entity gate data (loaded on every page, kept small): entity -> bundle indices.
    let gate = json!({ "b": entity_bundles, "e": idx_map_json(&entity_gate, &BTreeSet::new()) });
    fs::write(
        gen_dir.join("entities-data.js"),
        format!("self.__absEntityData = {gate};\n"),
    )
    .unwrap();
    registry.push(json!({
        "id": "entity-gate",
        "js": ["generated/entities-data.js", "entity-gate.js"],
        "matches": ["*://*/*"],
        "world": "ISOLATED",
        "runAt": "document_start",
        "allFrames": true,
    }));

    // 2b. Procedural / action cosmetic filters
    let mut filters: Vec<Value> = vec![];
    let mut filter_index: HashMap<String, usize> = HashMap::new();
    let mut c_hosts: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    let mut c_ents: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    let mut c_xhosts: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    let mut c_xents: BTreeMap<String, BTreeSet<usize>> = BTreeMap::new();
    for r in cos_rules.iter().filter(|r| !r.unhide) {
        if r.loc.hosts.is_empty() && r.loc.ents.is_empty() {
            continue;
        }
        let id = *filter_index.entry(r.key.clone()).or_insert_with(|| {
            filters.push(r.value.clone());
            filters.len() - 1
        });
        add_all(&mut c_hosts, &r.loc.hosts, id);
        add_all(&mut c_ents, &r.loc.ents, id);
        add_all(&mut c_xhosts, &r.loc.not_hosts, id);
        add_all(&mut c_xents, &r.loc.not_ents, id);
    }
    for r in cos_rules.iter().filter(|r| r.unhide) {
        if let Some(&id) = filter_index.get(&r.key) {
            add_all(&mut c_xhosts, &r.loc.hosts, id);
            add_all(&mut c_xents, &r.loc.ents, id);
        }
    }
    let none = BTreeSet::new();
    type HostIndex = BTreeMap<String, BTreeSet<usize>>;
    let mut shards: Vec<(HostIndex, HostIndex)> =
        (0..COSMETIC_SHARDS).map(|_| Default::default()).collect();
    for (h, ids) in &c_hosts {
        shards[(fnv(h) % COSMETIC_SHARDS) as usize]
            .0
            .insert(h.clone(), ids.clone());
    }
    for (h, ids) in &c_xhosts {
        shards[(fnv(h) % COSMETIC_SHARDS) as usize]
            .1
            .insert(h.clone(), ids.clone());
    }
    let filters_for = |maps: &[&BTreeMap<String, BTreeSet<usize>>]| -> Value {
        let mut obj = serde_json::Map::new();
        for m in maps {
            for ids in m.values() {
                for &id in ids {
                    obj.entry(id.to_string())
                        .or_insert_with(|| filters[id].clone());
                }
            }
        }
        Value::Object(obj)
    };
    let write_cos = |file: String, data: Value, matches: Vec<String>, registry: &mut Vec<Value>| {
        fs::write(
            gen_dir.join(&file),
            format!("self.__absCosmetic && self.__absCosmetic.add({data});\n"),
        )
        .unwrap();
        registry.push(json!({
            "id": file.trim_end_matches(".js"),
            "js": ["cosmetic.js", format!("generated/{file}")],
            "matches": matches,
            "world": "ISOLATED",
            "runAt": "document_start",
            "allFrames": true,
        }));
    };
    for (i, (h, x)) in shards.iter().enumerate() {
        if h.is_empty() {
            continue;
        }
        let data = json!({ "f": filters_for(&[h]), "h": idx_map_json(h, &none), "xh": idx_map_json(x, &none) });
        let matches = host_patterns(h.keys().chain(x.keys()).cloned());
        write_cos(format!("cs-{i}.js"), data, matches, &mut registry);
    }
    if !c_ents.is_empty() {
        let data = json!({ "f": filters_for(&[&c_ents]), "e": idx_map_json(&c_ents, &none), "xe": idx_map_json(&c_xents, &none) });
        write_cos(
            "cs-e.js".into(),
            data,
            vec!["*://*/*".into()],
            &mut registry,
        );
    }

    // 3. declarativeNetRequest rules for what content blockers can't do -------------------
    // ($redirect=, $removeparam=, $csp=); redirect targets come from the resource library.
    let redirect_dir = gen_dir.join("redirects");
    fs::create_dir_all(&redirect_dir).unwrap();
    let redirect_res = load_redirect_resources(&cache.join("resources.json"));
    let used: std::cell::RefCell<BTreeMap<String, Vec<u8>>> = Default::default();
    let resolve = |name: &str| -> Option<String> {
        let (file, bytes) = redirect_res.get(name)?;
        used.borrow_mut().insert(file.clone(), bytes.clone());
        Some(format!("/generated/redirects/{file}"))
    };
    let converted = dnr::convert_all(lists.iter().flat_map(|(_, t)| t.lines()), &resolve);
    let dnr_rules = &converted.rules;
    for (file, bytes) in used.borrow().iter() {
        fs::write(redirect_dir.join(file), bytes).unwrap();
    }
    let mut dnr_stats = json!({});
    for k in dnr::Kind::ALL {
        let rules = dnr_rules.get(&k).cloned().unwrap_or_default();
        dnr_stats[k.id()] = json!(rules.len());
        fs::write(gen_dir.join(k.file()), Value::Array(rules).to_string()).unwrap();
    }
    eprintln!(
        "network rules (DNR): {dnr_stats} using {} redirect resources",
        used.borrow().len()
    );
    // $csp also as a <meta> policy inserted by csp.js at document start, in every frame.
    if !converted.csp.is_empty() {
        let data = json!({ "r": converted.csp, "x": converted.csp_exceptions });
        fs::write(
            gen_dir.join("csp-data.js"),
            format!("self.__absCspData = {data};\n"),
        )
        .unwrap();
        registry.push(json!({
            "id": "csp", "js": ["generated/csp-data.js", "csp.js"], "matches": ["*://*/*"],
            "runAt": "document_start", "allFrames": true, "world": "ISOLATED",
        }));
    }
    stats["dnr"] = dnr_stats;

    let version = stats["generated"].clone();
    fs::write(
        gen_dir.join("registry.json"),
        json!({ "version": version, "scripts": registry }).to_string(),
    )
    .unwrap();

    stats["scriptlets"] = json!({ "bundles": sl_files, "calls": sl_calls, "sites": sl_hosts.len(), "skipped": sl_skipped, "unknown": sl_unknown });
    stats["cosmetic"] =
        json!({ "filters": filters.len(), "sites": c_hosts.len(), "entities": c_ents.len() });
    let total_rules: u64 = stats["blockers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["rules"].as_u64().unwrap_or(0))
        .sum();
    stats["totalRules"] = json!(total_rules);
    fs::create_dir_all(project.join("App")).unwrap();
    fs::write(
        project.join("App/stats.json"),
        serde_json::to_string_pretty(&stats).unwrap(),
    )
    .unwrap();
    fs::write(gen_dir.join("stats.json"), stats.to_string()).unwrap();

    eprintln!(
        "scriptlets: {sl_calls} calls on {} sites in {sl_files} bundles ({} skipped, unknown: {:?})",
        sl_hosts.len(), sl_skipped, sl_unknown
    );
    eprintln!(
        "cosmetic:   {} procedural/action filters on {} sites, {} entities",
        filters.len(),
        c_hosts.len(),
        c_ents.len()
    );
    eprintln!("total:      {total_rules} content-blocker rules");
}

fn is_raw(f: &CosmeticFilter) -> bool {
    matches!(&f.selector[..], [CosmeticFilterOperator::CssSelector(s)] if safari::is_raw_procedural(s))
}

fn is_procedural(f: &CosmeticFilter) -> bool {
    f.action.is_some()
        || f.selector.len() != 1
        || !matches!(
            f.selector.first(),
            Some(CosmeticFilterOperator::CssSelector(_))
        )
}

#[allow(dead_code)]
fn _assert_action_type(_: CosmeticFilterAction) {}
