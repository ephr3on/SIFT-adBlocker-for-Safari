// Advanced extension: wall remover shared by the element picker, the "Unlock page now"
// button and the per-site "Always remove walls" option (isolated world).
//
// An anti-adblock wall is usually: a fixed overlay with an "ad blocker detected" message, a
// dark full-screen backdrop behind it, a scroll lock on <html>/<body>, and sometimes blurred
// page content. Each part is undone here. Elements are hidden by a random attribute + CSS
// that the background inserts through Safari (outside the page's DOM).
(function() {
    'use strict';
    if (self.__absUnlock) { return; }

    const api = globalThis.browser ?? globalThis.chrome;
    const MARK = String.fromCharCode(97 + Math.floor(Math.random() * 26)) + Math.random().toString(36).slice(2, 10);
    // Words anti-adblock walls use (English, German, French, Spanish, Italian, Portuguese, Dutch).
    const WALL_TEXT = new RegExp([
        'ad\\s*-?\\s*block', 'adblocker', 'ad blocker', 'blocker detected', 'blocking ads',
        'disable (your )?(ad|content|extension|blocker)', 'turn off (your )?(ad|blocker)',
        '(whitelist|allowlist|allow ads|unblock ads)', 'support us by (disabling|allowing|whitelisting)',
        'werbe-?blocker', 'werbung (zulassen|erlauben|deaktivier)', 'deaktiviere.*blocker',
        'bloqueur de pub', 'bloqueador de (anuncios|publicidade)', 'blocco (degli )?annunci',
        'reclameblokker',
    ].join('|'), 'i');

    let cssSent = '';
    let styleEl = null;
    function addCss(css) {
        if (!css || cssSent.includes(css)) { return; }
        cssSent += css + '\n';
        let p = null;
        try { p = api && api.runtime.sendMessage({ type: 'insertCSS', css }); } catch (e) { p = null; }
        const fallback = () => {
            if (styleEl === null) { styleEl = document.createElement('style'); }
            styleEl.textContent = cssSent;
            const root = document.head || document.documentElement;
            if (root && !styleEl.isConnected) { root.appendChild(styleEl); }
        };
        if (p && typeof p.then === 'function') { p.then(ok => { if (ok !== true) { fallback(); } }, fallback); }
        else { fallback(); }
    }
    addCss(`[${MARK}]{display:none!important}`);

    function hide(el) {
        if (el && el.nodeType === 1 && el !== document.documentElement && el !== document.body) {
            el.setAttribute(MARK, '');
        }
    }

    const area = r => Math.max(0, r.width) * Math.max(0, r.height);
    const viewport = () => Math.max(1, innerWidth * innerHeight);
    const positioned = cs => cs.position === 'fixed' || cs.position === 'sticky' || cs.position === 'absolute';
    const zIndex = cs => { const z = parseInt(cs.zIndex, 10); return Number.isFinite(z) ? z : 0; };
    function visible(el) {
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity || '1') > 0.05;
    }
    // Outermost fixed/absolute ancestor (the wall's container), stopping below <body>.
    function container(el) {
        let top = null;
        for (let cur = el; cur && cur !== document.body && cur !== document.documentElement; cur = cur.parentElement) {
            if (positioned(getComputedStyle(cur))) { top = cur; }
        }
        return top;
    }
    // A dark or translucent full-screen layer with hardly any text.
    function isBackdrop(el) {
        const cs = getComputedStyle(el);
        if (cs.position !== 'fixed' && cs.position !== 'absolute') { return false; }
        if (area(el.getBoundingClientRect()) < 0.85 * viewport()) { return false; }
        const text = (el.innerText || el.textContent || '').trim();
        return text.length < 40 && el.querySelectorAll('img,video,iframe,a[href]').length === 0;
    }

    // Candidates: what covers the middle of the screen, plus fixed children of <body>.
    function candidates() {
        const out = new Set();
        const pts = [[0.5, 0.5], [0.5, 0.3], [0.3, 0.5], [0.7, 0.5], [0.5, 0.75]];
        for (const [x, y] of pts) {
            let stack = [];
            try { stack = document.elementsFromPoint(innerWidth * x, innerHeight * y); } catch (e) { }
            for (const el of stack) {
                if (el === document.body || el === document.documentElement) { break; }
                const c = container(el);
                if (c) { out.add(c); }
            }
        }
        const body = document.body;
        if (body) {
            for (const el of body.querySelectorAll(':scope > *, :scope > * > *')) {
                if (out.size > 200) { break; }
                const cs = getComputedStyle(el);
                if (cs.position === 'fixed' && zIndex(cs) >= 10) { out.add(el); }
            }
        }
        return [...out].filter(el => el.isConnected && visible(el));
    }

    // Walls: overlays mentioning ad blockers; then the backdrops shown with them.
    function findWalls(textRequired = true) {
        const cands = candidates();
        const walls = [];
        for (const el of cands) {
            const r = el.getBoundingClientRect();
            if (area(r) < 0.04 * viewport()) { continue; }
            const text = (el.innerText || el.textContent || '').slice(0, 4000);
            if (WALL_TEXT.test(text) || (!textRequired && zIndex(getComputedStyle(el)) >= 100 && area(r) > 0.15 * viewport())) {
                walls.push(el);
            }
        }
        if (walls.length) {
            for (const el of cands) {
                if (!walls.includes(el) && isBackdrop(el)) { walls.push(el); }
            }
        }
        // Keep only the outermost ones.
        return walls.filter(el => !walls.some(o => o !== el && o.contains(el)));
    }

    // Undo scroll locks, click blockers and blur on the page itself.
    function unlockPage() {
        addCss('html,body{overflow:auto!important;overflow-y:auto!important;pointer-events:auto!important}');
        const fix = el => {
            if (!el) { return; }
            const cs = getComputedStyle(el);
            if (cs.position === 'fixed' && el === document.body) {
                el.style.setProperty('position', 'static', 'important');
                el.style.setProperty('top', 'auto', 'important');
            }
            if (cs.height === `${innerHeight}px` && cs.overflowY === 'hidden') {
                el.style.setProperty('height', 'auto', 'important');
            }
        };
        fix(document.documentElement);
        fix(document.body);
        let n = 0;
        if (document.body) {
            for (const el of document.body.querySelectorAll('*')) {
                if (++n > 4000) { break; }
                const cs = getComputedStyle(el);
                if (/blur\(/.test(cs.filter) || /blur\(/.test(cs.backdropFilter || cs.webkitBackdropFilter || '')) {
                    el.style.setProperty('filter', 'none', 'important');
                    el.style.setProperty('-webkit-filter', 'none', 'important');
                    el.style.setProperty('backdrop-filter', 'none', 'important');
                    el.style.setProperty('-webkit-backdrop-filter', 'none', 'important');
                }
                if (cs.userSelect === 'none' && el.children.length > 3) { el.style.setProperty('user-select', 'auto', 'important'); }
            }
        }
    }

    // Removes walls now; with `watch`, keeps watching a while for walls that appear late.
    function removeWalls({ textRequired = true, watch = 0 } = {}) {
        let removed = 0;
        const pass = () => {
            const walls = findWalls(textRequired);
            for (const w of walls) { hide(w); removed++; }
            if (walls.length) { unlockPage(); }
            return walls.length;
        };
        pass();
        if (watch > 0) {
            let timer = null;
            const obs = new MutationObserver(() => {
                if (timer === null) { timer = setTimeout(() => { timer = null; pass(); }, 250); }
            });
            const start = () => {
                if (!document.documentElement) { return; }
                obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
                setTimeout(() => obs.disconnect(), watch);
            };
            start();
            addEventListener('load', pass, { once: true });
        }
        return removed;
    }

    // A short CSS selector that matches `el` (stable ids/classes first, then a path).
    function selectorFor(el) {
        const esc = s => (globalThis.CSS && CSS.escape) ? CSS.escape(s) : s.replace(/[^\w-]/g, c => '\\' + c);
        // Generated names change on every load: digits mixed into letters, CSS-module hashes,
        // styled-components/emotion classes.
        const randomish = s => /\d{3,}/.test(s) || /^(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{6,}$/i.test(s) ||
            /__[A-Za-z0-9_-]{4,}$/.test(s) || /^(css|sc|jsx|emotion)-[A-Za-z0-9]+$/.test(s);
        const unique = sel => { try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; } };
        const part = n => {
            if (n.id && !randomish(n.id)) { return '#' + esc(n.id); }
            let s = n.localName;
            const cls = [...n.classList].filter(c => !randomish(c) && c !== MARK).slice(0, 3);
            if (cls.length) { s += cls.map(c => '.' + esc(c)).join(''); }
            return s;
        };
        if (el.id && !randomish(el.id) && unique('#' + esc(el.id))) { return '#' + esc(el.id); }
        const own = part(el);
        if (unique(own)) { return own; }
        const path = [];
        for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
            let p = part(n);
            if (!p.startsWith('#') && n.parentElement) {
                const same = [...n.parentElement.children].filter(c => c.localName === n.localName);
                if (same.length > 1) { p += `:nth-of-type(${same.indexOf(n) + 1})`; }
            }
            path.unshift(p);
            // A path of bare tag names must be anchored (to an id/class or to <body>).
            const anchored = path.some(x => /[#.]/.test(x));
            const parentIsBody = n.parentElement === document.body;
            const sel = (anchored ? '' : (parentIsBody ? 'body > ' : '')) + path.join(' > ');
            if ((anchored || parentIsBody) && unique(sel)) { return sel; }
            if (p.startsWith('#') || parentIsBody) { return sel; }
        }
        return path.join(' > ');
    }

    self.__absUnlock = { MARK, WALL_TEXT, addCss, hide, findWalls, removeWalls, unlockPage, selectorFor };
})();
