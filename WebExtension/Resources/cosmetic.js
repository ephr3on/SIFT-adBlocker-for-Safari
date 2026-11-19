// Advanced extension: procedural & action cosmetic filter engine (isolated world).
//
// Safari's content blockers can only hide elements with plain CSS. This engine handles the
// uBlock Origin filter syntax they can't express, as parsed by adblock-rust:
//   :has-text() :matches-attr() :matches-css() :matches-css-before() :matches-css-after()
//   :matches-path() :min-text-length() :upward() :xpath()
//   actions :remove() :style() :remove-attr() :remove-class()
// Filter data arrives from generated shard files via self.__absCosmetic.add(...).
(function() {
    'use strict';
    if (self.__absCosmetic !== undefined) { return; }
    const noop = { add() {} };
    if (!(document instanceof HTMLDocument)) { self.__absCosmetic = noop; return; }
    let hn = '';
    try { hn = location.hostname; } catch (e) { }
    if (!hn) { self.__absCosmetic = noop; return; }

    const own = (o, k) => o !== undefined && o !== null && Object.prototype.hasOwnProperty.call(o, k);
    const hosts = [];
    for (let h = hn; ; ) {
        hosts.push(h);
        const i = h.indexOf('.');
        if (i < 0) { break; }
        h = h.slice(i + 1);
    }
    const ents = [];
    for (const h of hosts) {
        const p = h.split('.');
        if (p.length >= 2) { ents.push(p.slice(0, -1).join('.')); }
        if (p.length >= 3) { ents.push(p.slice(0, -2).join('.')); }
    }

    const filters = new Map();          // id -> [selectorOps, action]
    let watchAttrs = false;
    const active = new Set();
    const excluded = new Set();
    const pick = (map, keys, out) => {
        for (const k of keys) { if (own(map, k)) { for (const i of map[k]) { out.add(String(i)); } } }
    };

    // ---- matching helpers -------------------------------------------------------------
    const regexCache = new Map();
    function matcher(arg, exact) {
        const key = (exact ? '1' : '0') + arg;
        let m = regexCache.get(key);
        if (m) { return m; }
        const r = /^\/(.+)\/([gimsuy]*)$/.exec(arg);
        if (r !== null) {
            let re;
            try { re = new RegExp(r[1], r[2].replace('g', '')); } catch (e) { re = /(?!)/; }
            m = s => re.test(s);
        } else if (exact) {
            m = s => s === arg;
        } else {
            m = s => s.includes(arg);
        }
        regexCache.set(key, m);
        return m;
    }
    const unquote = s => {
        s = s.trim();
        if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) { return s.slice(1, -1); }
        return s;
    };

    function splitAttrArg(arg) {
        // name="value" | "name"="value" | /re/="/re/" | name
        let i = -1, inQuote = null, inRe = false;
        for (let j = 0; j < arg.length; j++) {
            const c = arg[j];
            if (inQuote) { if (c === inQuote && arg[j - 1] !== '\\') { inQuote = null; } continue; }
            if (c === '"' || c === "'") { inQuote = c; continue; }
            if (c === '/' && arg[j - 1] !== '\\') { inRe = !inRe; continue; }
            if (c === '=' && !inRe) { i = j; break; }
        }
        if (i < 0) { return [unquote(arg), null]; }
        return [unquote(arg.slice(0, i)), unquote(arg.slice(i + 1))];
    }

    const uniq = arr => Array.from(new Set(arr));

    function cssStep(nodes, sel) {
        if (nodes === null) { return Array.from(document.querySelectorAll(sel)); }
        const s = sel.trim();
        if (s === '') { return nodes; }
        const c = s[0];
        if (c === '>') {
            return uniq(nodes.flatMap(n => Array.from(n.querySelectorAll(`:scope ${s}`))));
        }
        if (c === '+' || c === '~') {
            // First compound selects the sibling(s); anything after continues from them.
            const rest = s.slice(1).trim();
            let k = 0, depth = 0;
            for (; k < rest.length; k++) {
                const ch = rest[k];
                if (ch === '(' || ch === '[') { depth++; } else if (ch === ')' || ch === ']') { depth--; }
                else if (depth === 0 && /[\s>+~]/.test(ch)) { break; }
            }
            const first = rest.slice(0, k), tail = rest.slice(k);
            const sibs = uniq(nodes.flatMap(n => {
                const out = [];
                for (let x = n.nextElementSibling; x !== null; x = x.nextElementSibling) {
                    if (x.matches(first)) { out.push(x); }
                    if (c === '+') { break; }
                }
                return out;
            }));
            return tail.trim() === '' || sibs.length === 0 ? sibs : cssStep(sibs, tail);
        }
        if (/^\s/.test(sel)) {
            return uniq(nodes.flatMap(n => Array.from(n.querySelectorAll(`:scope ${s}`))));
        }
        return nodes.filter(n => n.matches(s));
    }

    function xpathStep(nodes, expr) {
        const out = [];
        for (const ctx of (nodes === null ? [document] : nodes)) {
            const r = document.evaluate(expr, ctx, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
            for (let i = 0; i < r.snapshotLength; i++) {
                const n = r.snapshotItem(i);
                if (n.nodeType === 1) { out.push(n); }
            }
        }
        return uniq(out);
    }

    function cssMatch(nodes, arg, pseudo) {
        const i = arg.indexOf(':');
        if (i < 0) { return []; }
        const prop = arg.slice(0, i).trim();
        const m = matcher(unquote(arg.slice(i + 1).trim()), true);
        return nodes.filter(n => m(getComputedStyle(n, pseudo).getPropertyValue(prop)));
    }

    // One operator applied to a node set. `nodes === null` means "the whole document".
    function applyOp(nodes, name, a) {
        switch (name) {
        case 'css-selector': return cssStep(nodes, a);
        case 'xpath': return xpathStep(nodes, a);
        case 'matches-path': return matcher(a, false)(location.pathname + location.search) ? nodes : [];
        case 'watch-attr': watchAttrs = true; return nodes;
        case 'others': return [];
        }
        if (nodes === null) { nodes = Array.from(document.querySelectorAll('body *')); }
        switch (name) {
        case 'has-text': case 'contains': case '-abp-contains': {
            const m = matcher(a, false);
            return nodes.filter(n => m(n.textContent));
        }
        case 'min-text-length': { const len = parseInt(a, 10) || 0; return nodes.filter(n => n.textContent.length >= len); }
        case 'matches-attr': {
            const [na, va] = splitAttrArg(a);
            const nm = matcher(na, true);
            const vm = va === null ? null : matcher(va, true);
            return nodes.filter(n => Array.from(n.attributes).some(at => nm(at.name) && (vm === null || vm(at.value))));
        }
        case 'matches-css': return cssMatch(nodes, a, null);
        case 'matches-css-before': return cssMatch(nodes, a, '::before');
        case 'matches-css-after': return cssMatch(nodes, a, '::after');
        case 'upward': case 'nth-ancestor': {
            if (/^\d+$/.test(a.trim())) {
                const k = parseInt(a, 10);
                return uniq(nodes.map(n => { let x = n; for (let i = 0; i < k && x; i++) { x = x.parentElement; } return x; }).filter(Boolean));
            }
            return uniq(nodes.map(n => n.parentElement && n.parentElement.closest(a)).filter(Boolean));
        }
        case 'has': case '-abp-has': {
            const steps = relative(parseProc(a));
            return nodes.filter(n => runSteps(steps, [n]).length !== 0);
        }
        case 'not': {
            const steps = parseProc(a);
            return nodes.filter(n => !matchesSteps(n, steps));
        }
        }
        return [];   // unknown operator: do nothing rather than guess
    }

    // ---- uBlock procedural syntax (selectors adblock-rust couldn't split into operators) ---
    const PROC = new Set(['has-text', 'contains', '-abp-contains', 'matches-css', 'matches-css-before',
        'matches-css-after', 'matches-attr', 'matches-path', 'min-text-length', 'upward', 'nth-ancestor',
        'xpath', 'watch-attr', 'others', 'has', '-abp-has', 'not']);
    const PROC_TOKEN = /:(has-text|contains|-abp-contains|-abp-has|matches-css|matches-css-before|matches-css-after|matches-attr|matches-path|min-text-length|upward|nth-ancestor|xpath|watch-attr|others)\(/;
    const closing = (s, i) => {   // index of the bracket matching s[i]
        const open = s[i], close = open === '(' ? ')' : ']';
        let depth = 0, quote = null;
        for (let j = i; j < s.length; j++) {
            const c = s[j];
            if (c === '\\') { j++; continue; }
            if (quote) { if (c === quote) { quote = null; } continue; }
            if ((c === '"' || c === "'") && open === '[') { quote = c; continue; }
            if (c === open) { depth++; } else if (c === close && --depth === 0) { return j; }
        }
        return s.length - 1;
    };
    const parseCache = new Map();
    function parseProc(sel) {
        let steps = parseCache.get(sel);
        if (steps) { return steps; }
        steps = [];
        let buf = '';
        for (let i = 0; i < sel.length; ) {
            const c = sel[i];
            if (c === '\\') { buf += sel.slice(i, i + 2); i += 2; continue; }
            if (c === '[') { const j = closing(sel, i); buf += sel.slice(i, j + 1); i = j + 1; continue; }
            if (c === ':') {
                const m = /^:(-?[a-z][a-z-]*)\(/i.exec(sel.slice(i));
                if (m !== null) {
                    const name = m[1].toLowerCase();
                    const open = i + m[0].length - 1;
                    const close = closing(sel, open);
                    const arg = sel.slice(open + 1, close);
                    const nested = name === 'has' || name === 'not';
                    // Browsers reject :has() inside :has(), so a nested one must be evaluated here.
                    if (PROC.has(name) && (!nested || PROC_TOKEN.test(arg) || (name === 'has' && /:has\(/.test(arg)))) {
                        if (buf !== '') { steps.push(['css-selector', buf]); buf = ''; }
                        steps.push([name, arg]);
                    } else {
                        buf += sel.slice(i, close + 1);
                    }
                    i = close + 1;
                    continue;
                }
            }
            buf += c;
            i++;
        }
        if (buf !== '') { steps.push(['css-selector', buf]); }
        parseCache.set(sel, steps);
        return steps;
    }
    // :has() arguments are relative to the element: "> a", "+ a", "~ a", or a descendant.
    function relative(steps) {
        if (steps.length === 0) { return steps; }
        const [name, arg] = steps[0];
        if (name !== 'css-selector') { return [['css-selector', ' *'], ...steps]; }
        if (/^\s*[>+~]/.test(arg)) { return steps; }
        return [['css-selector', ' ' + arg.trimStart()], ...steps.slice(1)];
    }
    function runSteps(steps, nodes) {
        for (const [name, arg] of steps) {
            nodes = applyOp(nodes, name, arg);
            if (nodes.length === 0) { return []; }
        }
        return nodes === null ? [] : nodes;
    }
    function matchesSteps(el, steps) {
        let nodes = [el];
        for (let k = 0; k < steps.length; k++) {
            const [name, arg] = steps[k];
            if (k === 0 && name === 'css-selector') {
                try { if (!el.matches(arg.trim())) { return false; } } catch (e) { return false; }
                continue;
            }
            nodes = applyOp(nodes, name, arg);
            if (nodes.length === 0) { return false; }
        }
        return true;
    }

    function select(ops) {
        let nodes = null;   // null = the whole document
        for (const op of ops) {
            nodes = op.type === 'ubo' ? runSteps(parseProc(op.arg), nodes) : applyOp(nodes, op.type, op.arg);
            if (nodes === null) { continue; }
            if (nodes.length === 0) { return []; }
        }
        return nodes === null ? [] : nodes;
    }

    // ---- actions ----------------------------------------------------------------------
    // Hidden elements get a random attribute (no recognisable prefix). The CSS that hides
    // them goes in through Safari (scripting.insertCSS), outside the page's DOM, so pages
    // that look for an ad blocker's <style> tag find nothing. A <style> tag is only the
    // fallback when Safari refuses.
    const token = String.fromCharCode(97 + Math.floor(Math.random() * 26)) + Math.random().toString(36).slice(2, 10);
    let styleEl = null;
    const staticCss = [];
    let sentCss = 0;          // how many CSS chunks Safari already has
    let viaSafari = null;     // null = unknown yet, true = insertCSS works, false = use <style>
    const api = globalThis.browser ?? globalThis.chrome;
    function cssChunks() { return [`[${token}]{display:none!important}`, ...staticCss]; }
    function sendCss() {
        const chunks = cssChunks();
        if (sentCss >= chunks.length) { return; }
        const css = chunks.slice(sentCss).join('\n');
        const upto = chunks.length;
        let p;
        try { p = api.runtime.sendMessage({ type: 'insertCSS', css }); } catch (e) { p = null; }
        if (!p || typeof p.then !== 'function') { viaSafari = false; ensureStyle(); return; }
        sentCss = upto;
        p.then(ok => {
            viaSafari = ok === true;
            if (!viaSafari) { ensureStyle(); }
        }, () => { viaSafari = false; ensureStyle(); });
    }
    function ensureStyle() {
        if (viaSafari !== false) { sendCss(); return; }
        const root = document.head || document.documentElement;
        if (!root) { return; }
        if (styleEl === null) {
            styleEl = document.createElement('style');
        }
        const css = cssChunks().join('\n');
        if (styleEl.textContent !== css) { styleEl.textContent = css; }
        if (styleEl.isConnected === false) { root.appendChild(styleEl); }
    }

    function applyStyle(n, decls) {
        for (const d of decls.split(';')) {
            const i = d.indexOf(':');
            if (i < 0) { continue; }
            let v = d.slice(i + 1).trim();
            const imp = /!\s*important$/i.test(v);
            if (imp) { v = v.replace(/!\s*important$/i, '').trim(); }
            n.style.setProperty(d.slice(0, i).trim(), v, imp ? 'important' : '');
        }
    }

    function act(n, action) {
        if (action === null || action === undefined) { n.setAttribute(token, ''); return; }
        switch (action.type) {
        case 'remove': n.remove(); break;
        case 'style': applyStyle(n, action.arg); break;
        case 'remove-attr': for (const a of action.arg.split('|')) { n.removeAttribute(a.trim()); } break;
        case 'remove-class': for (const c of action.arg.split('|')) { n.classList.remove(c.trim()); } break;
        }
    }

    // ---- scheduling -------------------------------------------------------------------
    const pureCssDone = new Set();
    function run() {
        timer = null;
        lastRun = Date.now();
        for (const id of active) {
            if (excluded.has(id) || pureCssDone.has(id)) { continue; }
            const f = filters.get(id);
            if (f === undefined) { continue; }
            const [ops, action] = f;
            // Plain CSS selector + :style() -> one stylesheet rule, no DOM walking.
            if (ops.length === 1 && ops[0].type === 'css-selector' && action && action.type === 'style') {
                staticCss.push(`${ops[0].arg}{${action.arg}}`);
                pureCssDone.add(id);
                continue;
            }
            let nodes;
            try { nodes = select(ops); } catch (e) { continue; }
            for (const n of nodes) { try { act(n, action); } catch (e) { } }
        }
        ensureStyle();
        if (watchAttrs && observer !== null && !observingAttrs) {
            observingAttrs = true;
            observer.observe(document, { childList: true, subtree: true, characterData: true, attributes: true });
        }
    }
    let timer = null;
    let lastRun = 0;
    function schedule() {
        if (timer !== null) { return; }
        const wait = Math.max(0, 100 - (Date.now() - lastRun));
        timer = setTimeout(run, wait);
    }
    let observer = null;
    let observingAttrs = false;
    function start() {
        if (observer !== null || active.size === 0) { return; }
        observer = new MutationObserver(schedule);
        observer.observe(document, { childList: true, subtree: true, characterData: true });
        document.addEventListener('DOMContentLoaded', schedule, { once: true });
        window.addEventListener('load', schedule, { once: true });
    }

    self.__absCosmetic = {
        add(data) {
            if (data.f) { for (const k of Object.keys(data.f)) { filters.set(k, data.f[k]); } }
            pick(data.h, hosts, active);
            pick(data.e, ents, active);
            pick(data.xh, hosts, excluded);
            pick(data.xe, ents, excluded);
            if (active.size !== 0) { start(); schedule(); }
        },
    };
})();
