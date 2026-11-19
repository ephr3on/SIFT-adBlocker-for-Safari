//! uBlock Origin filters that Safari content blockers can't express, converted to
//! declarativeNetRequest (DNR) rules for the Advanced web extension:
//!   $redirect=<resource>   block and answer with a harmless stand-in (noop script, 1x1 gif, …)
//!   $removeparam=<name>    strip a tracking parameter from the URL
//!   $csp=<policy>          add a Content-Security-Policy to matching documents
//! plus their exceptions (@@…$redirect, $removeparam, $csp) as "allow" rules.
//! Each kind goes into its own ruleset, so if Safari rejects one kind the others still work.

use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub enum Kind {
    Redirect,
    RemoveParam,
    Csp,
    Allow,
}

impl Kind {
    pub fn file(self) -> &'static str {
        match self {
            Kind::Redirect => "dnr-redirect.json",
            Kind::RemoveParam => "dnr-removeparam.json",
            Kind::Csp => "dnr-csp.json",
            Kind::Allow => "dnr-allow.json",
        }
    }
    pub fn id(self) -> &'static str {
        match self {
            Kind::Redirect => "redirect",
            Kind::RemoveParam => "removeparam",
            Kind::Csp => "csp",
            Kind::Allow => "allow",
        }
    }
    pub const ALL: [Kind; 4] = [Kind::Allow, Kind::Redirect, Kind::RemoveParam, Kind::Csp];
}

const PRIORITY_NORMAL: u64 = 10;
const PRIORITY_EXCEPTION: u64 = 1000;
const PRIORITY_IMPORTANT: u64 = 2000;

fn resource_type(opt: &str) -> Option<&'static str> {
    Some(match opt {
        "script" => "script",
        "image" | "img" => "image",
        "stylesheet" | "css" => "stylesheet",
        "xmlhttprequest" | "xhr" => "xmlhttprequest",
        "subdocument" | "frame" => "sub_frame",
        "document" | "doc" => "main_frame",
        "media" => "media",
        "font" => "font",
        "object" | "object-subrequest" => "object",
        "ping" | "beacon" => "ping",
        "websocket" => "websocket",
        "other" => "other",
        _ => return None,
    })
}

fn split_options(line: &str) -> Option<(&str, &str)> {
    // Options start at the last '$' (filters with a regex pattern are skipped by the caller).
    let i = line.rfind('$')?;
    Some((&line[..i], &line[i + 1..]))
}

fn valid_domain(d: &str) -> bool {
    !d.is_empty()
        && d.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
        && !d.starts_with('.')
        && !d.ends_with('.')
}

/// `a.com|~b.com|c.*` → (include, exclude); `None` when every included domain is an entity
/// (`example.*`), which DNR can't express, so the filter would wrongly apply everywhere.
fn domains(value: &str) -> Option<(Vec<String>, Vec<String>)> {
    let (mut inc, mut exc, mut skipped_inc) = (vec![], vec![], false);
    for d in value.split('|') {
        let d = d.trim().to_ascii_lowercase();
        let (neg, d) = match d.strip_prefix('~') {
            Some(r) => (true, r.to_string()),
            None => (false, d),
        };
        if !valid_domain(&d) {
            if !neg {
                skipped_inc = true;
            }
            continue;
        }
        if neg {
            exc.push(d)
        } else {
            inc.push(d)
        }
    }
    if inc.is_empty() && skipped_inc {
        return None;
    }
    Some((inc, exc))
}

/// `||ads.example.com/x.js` -> "ads.example.com"
fn filter_host(f: &str) -> Option<String> {
    let rest = f.strip_prefix("||")?;
    let end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-'))
        .unwrap_or(rest.len());
    let host = &rest[..end];
    (host.contains('.') && !host.ends_with('.')).then(|| host.to_ascii_lowercase())
}

pub struct Rule {
    pub kind: Kind,
    pub value: Value,
    /// For exceptions (Kind::Allow): the kind of filter they cancel.
    pub exception_of: Option<Kind>,
}

/// Converts one filter line. `resolve` maps a redirect resource name to an extension path.
pub fn convert(line: &str, resolve: &dyn Fn(&str) -> Option<String>) -> Option<Rule> {
    let t = line.trim();
    if t.is_empty()
        || t.starts_with('!')
        || t.starts_with('[')
        || t.contains("##")
        || t.contains("#@#")
        || t.contains("#?#")
        || t.contains("#$#")
        || t.contains("#%#")
    {
        return None;
    }
    let exception = t.starts_with("@@");
    let body = t.strip_prefix("@@").unwrap_or(t);
    if body.starts_with('/')
        && body[1..].contains('/')
        && body
            .rfind('/')
            .is_some_and(|i| i > 0 && body[i + 1..].starts_with('$'))
    {
        return None; // regex pattern
    }
    let (pattern, opts) = split_options(body)?;
    if opts.is_empty() {
        return None;
    }

    let mut kind: Option<Kind> = None;
    let mut redirect: Option<String> = None;
    let mut redirect_prio: u64 = 0;
    let mut remove: Option<String> = None;
    let mut csp: Option<String> = None;
    let (mut types, mut not_types) = (BTreeSet::new(), BTreeSet::new());
    let (mut init_inc, mut init_exc, mut req_inc, mut req_exc) = (vec![], vec![], vec![], vec![]);
    let mut domain_type: Option<&str> = None;
    let mut case_sensitive = false;
    let mut important = false;
    let mut conditional = false;

    // Options are comma separated, but a csp value can itself contain commas: everything after
    // "csp=" up to the next known option belongs to it. uBO's lists keep csp last in practice.
    let mut parts: Vec<String> = vec![];
    for o in opts.split(',') {
        if let Some(last) = parts.last_mut() {
            if last.starts_with("csp=")
                && !o.contains('=')
                && resource_type(o.trim_start_matches('~')).is_none()
                && !matches!(
                    o,
                    "important"
                        | "third-party"
                        | "3p"
                        | "first-party"
                        | "1p"
                        | "~third-party"
                        | "match-case"
                )
            {
                last.push(',');
                last.push_str(o);
                continue;
            }
        }
        parts.push(o.to_string());
    }

    for o in &parts {
        let o = o.trim();
        let (name, value) = match o.split_once('=') {
            Some((n, v)) => (n, Some(v)),
            None => (o, None),
        };
        match (name, value) {
            ("redirect", Some(v)) | ("rewrite", Some(v)) => {
                kind = Some(Kind::Redirect);
                let (n, p) = match v.split_once(':') {
                    Some((n, p)) => (n, p.parse::<u64>().ok()?),
                    None => (v, 0),
                };
                redirect = Some(n.trim_start_matches("abp-resource:").to_string());
                redirect_prio = p;
            }
            ("redirect", None) if exception => kind = Some(Kind::Redirect),
            // "If this request gets blocked anyway, serve the stand-in instead" (so pages see
            // a loaded ad library instead of a failed request). Safari has no "if blocked",
            // so convert_all() keeps these only for servers that are blocked unconditionally.
            ("redirect-rule", Some(v)) if !exception => {
                kind = Some(Kind::Redirect);
                let n = v.split_once(':').map_or(v, |(n, _)| n);
                redirect = Some(n.to_string());
                conditional = true;
            }
            ("removeparam", v) | ("queryprune", v) => {
                kind = Some(Kind::RemoveParam);
                remove = Some(v.unwrap_or("").to_string());
            }
            ("csp", v) => {
                kind = Some(Kind::Csp);
                csp = Some(v.unwrap_or("").to_string());
            }
            ("domain", Some(v)) | ("from", Some(v)) => {
                let (i, e) = domains(v)?;
                init_inc = i;
                init_exc = e;
            }
            ("to", Some(v)) => {
                let (i, e) = domains(v)?;
                req_inc = i;
                req_exc = e;
            }
            ("third-party", None) | ("3p", None) => domain_type = Some("thirdParty"),
            ("first-party", None) | ("1p", None) | ("~third-party", None) => {
                domain_type = Some("firstParty")
            }
            ("match-case", None) => case_sensitive = true,
            ("important", None) => important = true,
            (n, None) if n.starts_with('~') && resource_type(&n[1..]).is_some() => {
                not_types.insert(resource_type(&n[1..])?);
            }
            (n, None) if resource_type(n).is_some() => {
                types.insert(resource_type(n)?);
            }
            ("all", None) => {}
            // redirect-rule (redirect only if something else blocks), header=, method=,
            // denyallow=, replace=, popup… have no safe DNR equivalent here.
            _ => return None,
        }
    }
    let kind = kind?;

    // URL condition. DNR's urlFilter understands the same ||, |, ^ and * syntax.
    let pattern = pattern.trim();
    let url_filter = match pattern {
        "" | "*" | "|" => None,
        p if p.chars().all(|c| c.is_ascii() && !c.is_ascii_control()) => Some(p.to_string()),
        _ => return None,
    };

    let mut condition = serde_json::Map::new();
    if let Some(u) = &url_filter {
        condition.insert("urlFilter".into(), json!(u));
        condition.insert("isUrlFilterCaseSensitive".into(), json!(case_sensitive));
    }
    // Defaults as in uBO: csp only applies to documents, removeparam to documents and requests.
    if types.is_empty() {
        match kind {
            Kind::Csp => {
                types.insert("main_frame");
                types.insert("sub_frame");
            }
            Kind::RemoveParam => {
                types.insert("main_frame");
                types.insert("sub_frame");
                types.insert("xmlhttprequest");
            }
            Kind::Redirect if !exception => return None, // uBO requires a type for redirects
            _ => {}
        }
    }
    for t in &not_types {
        types.remove(t);
    }
    if !types.is_empty() {
        condition.insert(
            "resourceTypes".into(),
            json!(types.iter().collect::<Vec<_>>()),
        );
    } else if !not_types.is_empty() {
        condition.insert(
            "excludedResourceTypes".into(),
            json!(not_types.iter().collect::<Vec<_>>()),
        );
    }
    if !init_inc.is_empty() {
        condition.insert("initiatorDomains".into(), json!(init_inc));
    }
    if !init_exc.is_empty() {
        condition.insert("excludedInitiatorDomains".into(), json!(init_exc));
    }
    if !req_inc.is_empty() {
        condition.insert("requestDomains".into(), json!(req_inc));
    }
    if !req_exc.is_empty() {
        condition.insert("excludedRequestDomains".into(), json!(req_exc));
    }
    if let Some(d) = domain_type {
        condition.insert("domainType".into(), json!(d));
    }
    // A rule that would touch every request on every site is too risky without a domain.
    let scoped = url_filter.is_some() || !init_inc.is_empty() || !req_inc.is_empty();

    if exception {
        if !scoped {
            return None;
        }
        // An allow rule beats the other kinds' rules for the same request.
        return Some(Rule {
            kind: Kind::Allow,
            value: json!({ "priority": PRIORITY_EXCEPTION, "action": { "type": "allow" }, "condition": condition }),
            exception_of: Some(kind),
        });
    }

    let priority = if important {
        PRIORITY_IMPORTANT
    } else {
        PRIORITY_NORMAL + redirect_prio
    };
    let action = match kind {
        Kind::Redirect => {
            let path = resolve(redirect.as_deref()?)?;
            json!({ "type": "redirect", "redirect": { "extensionPath": path } })
        }
        Kind::RemoveParam => {
            let name = remove?;
            if name.starts_with('/') || name.starts_with('~') || name.contains('|') {
                return None; // regex / inverted forms: no DNR equivalent
            }
            if name.is_empty() {
                // Clear the whole query; match only while there still is one (no loops).
                let base = url_filter.clone().unwrap_or_default();
                if !scoped || base.ends_with('|') {
                    return None;
                }
                let sep = if base.is_empty() || base.ends_with('*') {
                    ""
                } else {
                    "*"
                };
                condition.insert("urlFilter".into(), json!(format!("{base}{sep}?")));
                condition.insert("isUrlFilterCaseSensitive".into(), json!(false));
                json!({ "type": "redirect", "redirect": { "transform": { "query": "" } } })
            } else {
                // Only match URLs that still carry the parameter, so a rewritten URL can't match
                // again (no redirect loops). convert_all() splits this into ?name= and &name=.
                let base = url_filter.clone().unwrap_or_default();
                if base.ends_with('|') {
                    return None;
                }
                let sep = if base.is_empty() || base.ends_with('*') {
                    ""
                } else {
                    "*"
                };
                condition.insert(
                    "urlFilter".into(),
                    json!(format!("{base}{sep}\u{1}{name}=")),
                );
                condition.insert("isUrlFilterCaseSensitive".into(), json!(false));
                json!({ "type": "redirect", "redirect": { "transform": { "queryTransform": { "removeParams": [name] } } } })
            }
        }
        Kind::Csp => {
            let policy = csp?;
            if policy.is_empty() || !scoped {
                return None;
            }
            json!({ "type": "modifyHeaders", "responseHeaders": [
                { "header": "content-security-policy", "operation": "append", "value": policy } ] })
        }
        Kind::Allow => return None,
    };
    let mut value = json!({ "priority": priority, "action": action, "condition": condition });
    if conditional {
        // Removed again by convert_all() after it checked the server is blocked anyway.
        value["__conditional"] = json!(url_filter
            .as_deref()
            .and_then(filter_host)
            .unwrap_or_default());
    }
    Some(Rule {
        kind,
        value,
        exception_of: None,
    })
}

/// uBO's `domain=` names the page a request belongs to. For a whole page (main_frame) that's
/// the page itself, but DNR's initiatorDomains would mean "navigated from". So page loads get
/// their own copy of the rule with requestDomains instead.
fn split_main_frame(v: Value) -> Vec<Value> {
    let c = &v["condition"];
    let types: Vec<String> = c["resourceTypes"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|t| t.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let scoped = c.get("initiatorDomains").is_some() || c.get("excludedInitiatorDomains").is_some();
    if !scoped
        || !types.iter().any(|t| t == "main_frame")
        || c.get("requestDomains").is_some()
        || c.get("excludedRequestDomains").is_some()
    {
        return vec![v];
    }
    let mut page = v.clone();
    let pc = page["condition"].as_object_mut().unwrap();
    pc.insert("resourceTypes".into(), json!(["main_frame"]));
    if let Some(d) = pc.remove("initiatorDomains") {
        pc.insert("requestDomains".into(), d);
    }
    if let Some(d) = pc.remove("excludedInitiatorDomains") {
        pc.insert("excludedRequestDomains".into(), d);
    }
    let rest: Vec<String> = types.into_iter().filter(|t| t != "main_frame").collect();
    if rest.is_empty() {
        return vec![page];
    }
    let mut sub = v;
    sub["condition"]["resourceTypes"] = json!(rest);
    vec![page, sub]
}

pub struct Converted {
    pub rules: BTreeMap<Kind, Vec<Value>>,
    /// $csp filters and their exceptions, also applied by the extension's csp.js (as a
    /// <meta> policy), since Safari may not support DNR's modifyHeaders.
    pub csp: Vec<Value>,
    pub csp_exceptions: Vec<Value>,
}

/// Converts every list line; drops filters cancelled with $badfilter and duplicates.
pub fn convert_all<'a>(
    lines: impl Iterator<Item = &'a str>,
    resolve: &dyn Fn(&str) -> Option<String>,
) -> Converted {
    let lines: Vec<&str> = lines.collect();
    let mut bad: HashSet<String> = HashSet::new();
    for l in &lines {
        let t = l.trim();
        if let Some((p, o)) = split_options(t) {
            if o.split(',').any(|x| x == "badfilter") {
                let rest: Vec<&str> = o.split(',').filter(|x| *x != "badfilter").collect();
                bad.insert(if rest.is_empty() {
                    p.to_string()
                } else {
                    format!("{p}${}", rest.join(","))
                });
            }
        }
    }
    // Servers blocked everywhere ("||host^" with at most a party/type option): a request to
    // them fails anyway, so a redirect-rule stand-in only replaces the failure.
    let blocked_hosts: HashSet<String> = lines
        .iter()
        .filter_map(|l| {
            let t = l.trim();
            let (p, o) = split_options(t).unwrap_or((t, ""));
            let host = p.strip_prefix("||")?.strip_suffix('^')?;
            let simple = o.is_empty()
                || o.split(',').all(|x| {
                    matches!(
                        x,
                        "third-party" | "3p" | "script" | "image" | "xhr" | "important" | "all"
                    )
                });
            (simple && !host.contains('/') && !host.contains('*'))
                .then(|| host.to_ascii_lowercase())
        })
        .collect();
    let is_blocked = |h: &str| {
        let mut h = h;
        loop {
            if blocked_hosts.contains(h) {
                return true;
            }
            match h.find('.') {
                Some(i) => h = &h[i + 1..],
                None => return false,
            }
        }
    };

    let mut out: BTreeMap<Kind, Vec<Value>> = BTreeMap::new();
    let (mut csp, mut csp_exceptions) = (vec![], vec![]);
    let mut seen: HashSet<String> = HashSet::new();
    let mut redirect_hosts: HashSet<String> = HashSet::new();
    let mut extra: Vec<String> = vec![];
    for l in &lines {
        let t = l.trim();
        if bad.contains(t) {
            continue;
        }
        let Some(mut rule) = convert(t, resolve) else {
            continue;
        };
        if let Some(h) = rule
            .value
            .as_object_mut()
            .and_then(|o| o.remove("__conditional"))
        {
            let h = h.as_str().unwrap_or_default().to_string();
            if h.is_empty() || !is_blocked(&h) {
                continue;
            }
            redirect_hosts.insert(h);
        }
        push_rule(rule, &mut out, &mut csp, &mut csp_exceptions, &mut seen);
    }
    // uBO doesn't redirect where a plain exception (@@||host…) lets the real file through, so
    // those exceptions become allow rules for the redirected servers.
    for l in &lines {
        let t = l.trim();
        let Some(rest) = t.strip_prefix("@@||") else {
            continue;
        };
        let Some(h) = filter_host(&format!("||{rest}")) else {
            continue;
        };
        if !redirect_hosts
            .iter()
            .any(|r| *r == h || h.ends_with(&format!(".{r}")) || r.ends_with(&format!(".{h}")))
        {
            continue;
        }
        let (_, o) = split_options(t).unwrap_or((t, ""));
        if o.split(',').any(|x| {
            x.starts_with("redirect") || x.starts_with("removeparam") || x.starts_with("csp")
        }) {
            continue; // already converted as a typed exception
        }
        extra.push(if o.is_empty() && !t.contains('$') {
            format!("{t}$redirect")
        } else {
            format!("{t},redirect")
        });
    }
    for t in &extra {
        if let Some(rule) = convert(t, resolve) {
            push_rule(rule, &mut out, &mut csp, &mut csp_exceptions, &mut seen);
        }
    }
    for rules in out.values_mut() {
        for (i, r) in rules.iter_mut().enumerate() {
            r["id"] = json!(i + 1);
        }
    }
    Converted {
        rules: out,
        csp,
        csp_exceptions,
    }
}

fn push_rule(
    rule: Rule,
    out: &mut BTreeMap<Kind, Vec<Value>>,
    csp: &mut Vec<Value>,
    csp_exceptions: &mut Vec<Value>,
    seen: &mut HashSet<String>,
) {
    // \u{1} marks where the parameter must start: right after '?' or after '&'.
    let variants: Vec<Value> = match rule.value["condition"]["urlFilter"].as_str() {
        Some(u) if u.contains('\u{1}') => ["?", "&"]
            .iter()
            .map(|c| {
                let mut v = rule.value.clone();
                v["condition"]["urlFilter"] = json!(u.replace('\u{1}', c));
                v
            })
            .collect(),
        _ => vec![rule.value],
    };
    for v in variants.into_iter().flat_map(split_main_frame) {
        if seen.insert(format!("{:?}{:?}{v}", rule.kind, rule.exception_of)) {
            if rule.kind == Kind::Csp {
                csp.push(v.clone());
            } else if rule.exception_of == Some(Kind::Csp) {
                csp_exceptions.push(v.clone());
            }
            out.entry(rule.kind).or_default().push(v);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn res(n: &str) -> Option<String> {
        matches!(n, "32x32.png" | "noopjs" | "google-ima.js")
            .then(|| format!("/generated/redirects/{n}"))
    }

    #[test]
    fn converts() {
        let r = convert(
            "/anf1.$image,redirect=32x32.png,from=ublockorigin.github.io|localhost",
            &res,
        )
        .unwrap();
        assert_eq!(r.kind, Kind::Redirect);
        assert_eq!(
            r.value["action"]["redirect"]["extensionPath"],
            "/generated/redirects/32x32.png"
        );
        assert_eq!(
            r.value["condition"]["initiatorDomains"],
            json!(["ublockorigin.github.io", "localhost"])
        );
        assert_eq!(r.value["condition"]["resourceTypes"], json!(["image"]));

        let r = convert(
            "/anf3.html$removeparam=b,to=ublockorigin.github.io|localhost",
            &res,
        )
        .unwrap();
        assert_eq!(
            r.value["action"]["redirect"]["transform"]["queryTransform"]["removeParams"],
            json!(["b"])
        );
        assert_eq!(
            r.value["condition"]["requestDomains"],
            json!(["ublockorigin.github.io", "localhost"])
        );
        assert_eq!(r.value["condition"]["urlFilter"], "/anf3.html*\u{1}b=");

        let r = convert(
            "/anf2.html$frame,csp=script-src 'none',to=ublockorigin.github.io|localhost",
            &res,
        )
        .unwrap();
        assert_eq!(
            r.value["action"]["responseHeaders"][0]["value"],
            "script-src 'none'"
        );
        assert_eq!(r.value["condition"]["resourceTypes"], json!(["sub_frame"]));

        let r = convert(
            "||example.com^$csp=default-src 'self', script-src 'none'",
            &res,
        )
        .unwrap();
        assert_eq!(
            r.value["action"]["responseHeaders"][0]["value"],
            "default-src 'self', script-src 'none'"
        );

        assert!(convert("||x.com^$script,redirect=unknown.js", &res).is_none());
        assert!(convert("||x.com^$redirect=noopjs", &res).is_none()); // no type
                                                                      // redirect-rule: kept only when the server is blocked unconditionally anyway; plain
                                                                      // exceptions on such a server become allow rules.
        let all = convert_all(
            [
                "||ads.example^",
                "||ads.example/lib.js$script,redirect-rule=noopjs",
                "||cdn.example/app.js$script,redirect-rule=noopjs",
                "@@||ads.example/lib.js$script,domain=needs-it.example",
            ]
            .into_iter(),
            &res,
        );
        let red = &all.rules[&Kind::Redirect];
        assert_eq!(red.len(), 1);
        assert_eq!(red[0]["condition"]["urlFilter"], "||ads.example/lib.js");
        assert!(red[0].get("__conditional").is_none());
        let allow = &all.rules[&Kind::Allow];
        assert_eq!(allow.len(), 1);
        assert_eq!(
            allow[0]["condition"]["initiatorDomains"],
            json!(["needs-it.example"])
        );
        assert!(convert("$removeparam=/^utm_/", &res).is_none());
        assert!(convert("||x.com^$script,redirect=noopjs,domain=site.*", &res).is_none());
        assert_eq!(
            convert("@@||x.com^$removeparam", &res).unwrap().kind,
            Kind::Allow
        );
        assert!(convert("@@$csp,domain=", &res).is_none());

        let all = convert_all(
            ["$removeparam=utm_source", "||a.com/x$removeparam=b"].into_iter(),
            &res,
        );
        let urls: Vec<&str> = all.rules[&Kind::RemoveParam]
            .iter()
            .map(|r| r["condition"]["urlFilter"].as_str().unwrap())
            .collect();
        assert_eq!(
            urls,
            [
                "?utm_source=",
                "&utm_source=",
                "||a.com/x*?b=",
                "||a.com/x*&b="
            ]
        );

        let all = convert_all(
            [
                "||a.com^$script,redirect=noopjs",
                "||a.com^$script,redirect=noopjs,badfilter",
                "||b.com^$script,redirect=noopjs",
                "||b.com^$script,redirect=noopjs",
            ]
            .into_iter(),
            &res,
        );
        assert_eq!(all.rules[&Kind::Redirect].len(), 1);
        assert_eq!(all.rules[&Kind::Redirect][0]["id"], 1);

        // domain= on a page-level rule: the page itself, not "navigated from".
        let all = convert_all(["||x.com^$removeparam=a,domain=x.com"].into_iter(), &res);
        let r = &all.rules[&Kind::RemoveParam];
        assert_eq!(r.len(), 4);
        assert_eq!(r[0]["condition"]["resourceTypes"], json!(["main_frame"]));
        assert_eq!(r[0]["condition"]["requestDomains"], json!(["x.com"]));
        assert!(r[0]["condition"].get("initiatorDomains").is_none());
        assert_eq!(
            r[1]["condition"]["resourceTypes"],
            json!(["sub_frame", "xmlhttprequest"])
        );
        let all = convert_all(
            ["/anf2.html$frame,csp=script-src 'none'", "@@||y.com^$csp"].into_iter(),
            &res,
        );
        assert_eq!((all.csp.len(), all.csp_exceptions.len()), (1, 1));
    }
}
