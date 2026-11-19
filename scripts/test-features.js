// Behaviour tests for the Advanced extension's features (jsdom, run by scripts/test-all.sh):
// wall remover, element picker, saved per-site rules, background logic, $csp via <meta>,
// hiding through Safari's stylesheet API, and frame-only (">>") scriptlets.
// Usage: node scripts/test-features.js WebExtension/Resources
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM, ResourceLoader } = require('jsdom');

const R = path.resolve(process.argv[2] || 'WebExtension/Resources');
const G = path.join(R, 'generated');
const read = f => fs.readFileSync(path.join(R, f), 'utf8');
let passed = 0, failed = 0;
const check = (name, ok, detail = '') => {
    if (ok) { passed++; } else { failed++; console.log(`FAIL ${name}${detail ? ` (${detail})` : ''}`); }
};
const wait = ms => new Promise(r => setTimeout(r, ms));

// A page with an anti-adblock wall: backdrop + message box, scroll lock, blurred article, cookie bar.
function wallPage(text = 'Ad blocker detected. Please disable your ad blocker to continue reading.') {
    const dom = new JSDOM(`<html style="overflow:hidden"><head></head><body style="overflow:hidden">
        <div id="content" style="filter: blur(6px)"><p>Real article</p><a href="/x">link</a></div>
        <div id="cookie" style="position:fixed;bottom:0;z-index:50">We use cookies <button>OK</button></div>
        <div class="xk29f8q1" style="position:fixed;inset:0;z-index:99998"></div>
        <div class="adb-modal" style="position:fixed;z-index:99999"><div class="inner"><p>${text}</p></div></div>
        </body></html>`, { url: 'https://www.news.example/a', runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window, d = w.document;
    const rects = { xk29f8q1: [0, 0, 1024, 768], 'adb-modal': [256, 150, 512, 400], inner: [260, 160, 500, 380] };
    w.Element.prototype.getBoundingClientRect = function() {
        const k = Object.keys(rects).find(c => this.classList.contains(c));
        const b = k ? rects[k] : (this.id === 'content' ? [0, 0, 1024, 2000] : this.id === 'cookie' ? [0, 700, 1024, 68] : [0, 0, 0, 0]);
        return { left: b[0], top: b[1], width: b[2], height: b[3] };
    };
    d.elementsFromPoint = () => [d.querySelector('.inner'), d.querySelector('.adb-modal'), d.querySelector('.xk29f8q1'), d.getElementById('content'), d.body, d.documentElement];
    return { w, d };
}
const fakeApi = (sent, extra = {}) => ({ runtime: { sendMessage: m => { sent.push(m); return Promise.resolve(true); } }, ...extra });

async function testWalls() {
    const { w, d } = wallPage(); const sent = [];
    w.browser = fakeApi(sent);
    w.eval(read('unlock.js'));
    const U = w.__absUnlock;
    const n = U.removeWalls();
    const hidden = el => el.hasAttribute(U.MARK);
    check('wall: removes message box and backdrop', n === 2 && hidden(d.querySelector('.adb-modal')) && hidden(d.querySelector('.xk29f8q1')));
    check('wall: leaves cookie bar and article alone', !hidden(d.getElementById('cookie')) && !hidden(d.getElementById('content')));
    check('wall: removes blur and unlocks scrolling', d.getElementById('content').style.filter === 'none' && sent.some(m => /overflow:auto/.test(m.css || '')));
    check('wall: no recognisable marker', !/abs/i.test(U.MARK));
    check('selector: stable class', U.selectorFor(d.querySelector('.inner')) === 'div.inner');
    check('selector: random class anchored to body', U.selectorFor(d.querySelector('.xk29f8q1')) === 'body > div:nth-of-type(3)');
    const p2 = wallPage('Subscribe to our newsletter'); p2.w.browser = fakeApi([]); p2.w.eval(read('unlock.js'));
    check('wall: ignores overlays without ad-blocker text', p2.w.__absUnlock.removeWalls() === 0);
    check('wall: "unlock page now" fallback removes any big overlay', p2.w.__absUnlock.removeWalls({ textRequired: false }) > 0);
}

async function testPicker() {
    const { w, d } = wallPage(); const sent = [];
    w.browser = fakeApi(sent);
    w.eval(read('unlock.js')); w.eval(read('picker.js'));
    w.dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 500, clientY: 300 }));
    const notCancelled = d.querySelector('.inner').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, clientX: 500, clientY: 300 }));
    check('picker: swallows the page click', notCancelled === false);
    w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await wait(30);
    const saved = sent.find(m => m.type === 'addUserRule');
    check('picker: wider + Enter hides the box', d.querySelector('.adb-modal').hasAttribute(w.__absUnlock.MARK));
    check('picker: saves the rule for the site', saved && saved.selector === 'div.adb-modal' && saved.url.includes('news.example'));
    check('picker: cleans up', w.__absPickerActive === false && !d.querySelector('div[style*="2147483647"]'));
}

async function testUserRules() {
    const rules = { 'news.example': { selectors: ['div.adb-modal'], unlock: true, auto: true } };
    const { w, d } = wallPage(); const sent = [];
    w.browser = fakeApi(sent, { storage: { local: { get: async () => ({ userRules: rules, paused: [] }) } } });
    w.eval(read('unlock.js')); w.eval(read('user-rules.js'));
    await wait(80);
    const css = sent.map(m => m.css || '').join('\n');
    check('saved rules: picked element hidden on the next visit', css.includes('div.adb-modal{display:none!important}'));
    check('saved rules: scrolling unlocked', css.includes('overflow:auto'));
    check('saved rules: walls removed automatically', d.querySelector('.xk29f8q1').hasAttribute(w.__absUnlock.MARK));
    const p = wallPage(); const s2 = [];
    p.w.browser = fakeApi(s2, { storage: { local: { get: async () => ({ userRules: rules, paused: ['news.example'] }) } } });
    p.w.eval(read('unlock.js')); p.w.eval(read('user-rules.js'));
    await wait(50);
    check('saved rules: nothing on a paused site', !s2.some(m => (m.css || '').includes('adb-modal')));
}

async function testBackground(native = async () => ({ ok: true }), ios = false) {
    const store = {}; const registered = new Map(); let listener = null;
    const api = {
        runtime: { getURL: p => path.join(R, p), onMessage: { addListener: f => { listener = f; } }, onInstalled: { addListener() {} }, onStartup: { addListener() {} }, sendNativeMessage: native },
        storage: { local: { get: async k => { const o = {}; for (const x of [].concat(k)) { if (x in store) { o[x] = JSON.parse(JSON.stringify(store[x])); } } return o; }, set: async o => Object.assign(store, JSON.parse(JSON.stringify(o))) } },
        scripting: {
            getRegisteredContentScripts: async () => [...registered.values()],
            registerContentScripts: async a => a.forEach(s => registered.set(s.id, s)),
            unregisterContentScripts: async o => { if (!o) { registered.clear(); } else { o.ids.forEach(i => registered.delete(i)); } },
            executeScript: async o => [{ result: o.func ? 1 : undefined }], insertCSS: async () => {},
        },
        declarativeNetRequest: { updateDynamicRules: async () => {}, getEnabledRulesets: async () => ['allow', 'redirect', 'removeparam', 'csp'] },
        permissions: { contains: async () => true }, tabs: {},
    };
    const ctx = { browser: api, fetch: async u => ({ json: async () => JSON.parse(fs.readFileSync(u, 'utf8')) }), console, URL, setTimeout };
    vm.createContext(ctx);
    vm.runInContext(read('background.js'), ctx);
    const send = msg => new Promise(res => { if (listener(msg, { tab: { id: 7 }, frameId: 0 }, res) !== true) { res(undefined); } });
    await wait(200);
    const reg = JSON.parse(fs.readFileSync(path.join(G, 'registry.json'), 'utf8'));
    check('background: registers every generated script', reg.scripts.every(s => registered.has(s.id)));
    await send({ type: 'addUserRule', url: 'https://www.news.example/a', selector: 'div.adb-modal', unlock: true });
    const u = registered.get('user-rules');
    check('background: saved rule registers the per-site script', u && u.matches.join() === '*://*.news.example/*');
    await send({ type: 'setAutoUnlock', site: 'news.example', on: true });
    const st = await send({ type: 'popupState', url: 'https://www.news.example/a' });
    check('background: popup sees the site rules', st.siteRules && st.siteRules.auto && st.siteRules.selectors[0] === 'div.adb-modal');
    const exp = await send({ type: 'exportUserRules' });
    check('background: export in uBlock format', exp.startsWith('news.example##div.adb-modal'));
    check('background: unlock now', (await send({ type: 'unlockNow', tabId: 7 })).removed === 1);
    await send({ type: 'removeUserRule', site: 'news.example', selector: 'div.adb-modal' });
    await send({ type: 'removeUserRule', site: 'news.example', selector: '*unlock*' });
    await send({ type: 'setAutoUnlock', site: 'news.example', on: false });
    check('background: removing everything unregisters it', !registered.has('user-rules') && JSON.stringify(store.userRules) === '{}');
    await send({ type: 'setPaused', site: 'other.example', paused: true });
    check('background: pause excludes the site everywhere', [...registered.values()].every(s => (s.excludeMatches || []).includes('*://*.other.example/*')));
    const ps = await send({ type: 'popupState', url: 'https://other.example/' });
    if (ios) {
        check('iOS: pausing shows the aA hint, not an error', !ps.blockerError && /Turn Off Content Blockers/.test(ps.blockerHint || ''));
    } else {
        check('macOS: pausing reports no blocker error', !ps.blockerError && !ps.blockerHint);
    }
}

// iPhone/iPad: the native handler answers setPaused with notSupported (see SafariWebExtensionHandler).
async function testBackgroundIOS() {
    return testBackground(async () => ({ ok: false, notSupported: true,
        error: 'On iPhone/iPad, also tap aA → Turn Off Content Blockers to pause the content blockers here.' }), true);
}

async function testCsp() {
    if (!fs.existsSync(path.join(G, 'csp-data.js'))) { return; }
    const DATA = fs.readFileSync(path.join(G, 'csp-data.js'), 'utf8'), CSP = read('csp.js');
    class L extends ResourceLoader { fetch() { return Promise.resolve(Buffer.from('<html><head></head><body>frame</body></html>')); } }
    const dom = new JSDOM('<html><head></head><body><iframe src="anf2.html"></iframe><iframe src="other.html"></iframe></body></html>',
        { url: 'https://ublockorigin.github.io/uBOL-home/tests/test-filters.html', runScripts: 'dangerously', resources: new L() });
    const w = dom.window; w.eval(DATA); w.eval(CSP);
    const metas = d => [...d.querySelectorAll('meta[http-equiv]')].map(m => m.getAttribute('content'));
    check('csp: nothing on the top page', metas(w.document).length === 0);
    const frames = [...w.document.querySelectorAll('iframe')];
    await Promise.all(frames.map(f => new Promise(r => f.addEventListener('load', r))));
    for (const f of frames) { f.contentWindow.eval(DATA); f.contentWindow.eval(CSP); }
    check('csp: policy in the anf2 frame only', metas(frames[0].contentDocument).join() === "script-src 'none'" && metas(frames[1].contentDocument).length === 0);
}

async function testHiddenCss() {
    for (const answer of [true, false]) {
        const dom = new JSDOM('<div id="pcf20"><div class="pass"><div class="fail"></div><a><b></b></a></div></div>',
            { url: 'https://ublockorigin.github.io/x.html', runScripts: 'outside-only' });
        const w = dom.window; const sent = [];
        w.browser = { runtime: { sendMessage: m => { sent.push(m); return Promise.resolve(answer); } } };
        w.eval(read('cosmetic.js'));
        for (const f of fs.readdirSync(G).filter(f => /^cs-\d+\.js$/.test(f))) { w.eval(fs.readFileSync(path.join(G, f), 'utf8')); }
        await wait(300);
        const styles = w.document.querySelectorAll('style').length;
        check(`hiding: ${answer ? 'no <style> tag when Safari takes the CSS' : '<style> fallback when Safari refuses'}`,
            sent.some(m => m.type === 'insertCSS') && styles === (answer ? 0 : 1));
    }
}

async function testFramesOnly() {
    const file = fs.readdirSync(G).find(f => /^sl-set-constant\.js$/.test(f));
    if (!file) { return; }
    const B = fs.readFileSync(path.join(G, file), 'utf8');
    if (!B.includes('ublockorigin.github.io>>')) { return; }
    const shim = x => { for (const k of ['Request', 'Response', 'Headers', 'fetch', 'structuredClone']) { if (!x[k]) { x[k] = globalThis[k]; } } };
    const top = new JSDOM('', { url: 'https://ublockorigin.github.io/uBOL-home/tests/test-filters.html', runScripts: 'outside-only' }).window;
    shim(top); top.eval(B); top.eval('self.sf3Sentinel = true;');
    check('">>" scriptlet: not on the page itself', top.sf3Sentinel === true);
    class L extends ResourceLoader { fetch() { return Promise.resolve(Buffer.from('<html><body></body></html>')); } }
    const dom = new JSDOM('<iframe src="sf3.html"></iframe>', { url: 'https://ublockorigin.github.io/uBOL-home/tests/test-filters.html', runScripts: 'dangerously', resources: new L() });
    const f = dom.window.document.querySelector('iframe');
    await new Promise(r => f.addEventListener('load', r));
    const fw = f.contentWindow; shim(fw); fw.eval(B); fw.eval('self.sf3Sentinel = true;');
    check('">>" scriptlet: runs inside the embedded frame', fw.sf3Sentinel === undefined);
}

(async () => {
    for (const t of [testWalls, testPicker, testUserRules, testBackground, testBackgroundIOS, testCsp, testHiddenCss, testFramesOnly]) {
        try { await t(); } catch (e) { failed++; console.log(`FAIL ${t.name}: ${e && e.stack || e}`); }
    }
    console.log(`${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
