// Advanced extension: background script.
//
// Registers the generated content scripts (scriptlets in the page's MAIN world, cosmetic
// filters in the extension's ISOLATED world) only on the sites that need them, handles
// wildcard-domain sites (example.*) found by the entity gate, and per-site pausing (which
// also switches the content blockers off for that site, through the native side).
'use strict';

const api = globalThis.browser ?? globalThis.chrome;
const MAX_DYNAMIC = 300;          // remembered example.* sites
let registering = null;           // in-flight registration promise

async function loadRegistry() {
    const res = await fetch(api.runtime.getURL('generated/registry.json'));
    return res.json();
}

async function getState() {
    const s = await api.storage.local.get(['paused', 'regKey', 'dyn']);
    return { paused: s.paused || [], regKey: s.regKey || '', dyn: s.dyn || [] };
}

const excludeFor = paused => paused.map(h => `*://*.${h}/*`);

function withExclude(script, exclude) {
    const s = { ...script };
    if (exclude.length) { s.excludeMatches = exclude; }
    return s;
}

async function registerMany(scripts, errors) {
    if (scripts.length === 0) { return; }
    try {
        await api.scripting.registerContentScripts(scripts);
        return;
    } catch (e) {
        // Fall back to one by one so a single bad entry can't disable everything.
    }
    const present = new Set((await api.scripting.getRegisteredContentScripts()).map(s => s.id));
    for (const s of scripts) {
        if (present.has(s.id)) { continue; }
        try {
            await api.scripting.registerContentScripts([s]);
        } catch (e) {
            errors.push(`${s.id}: ${e && e.message || e}`);
        }
    }
}

function dynamicScript(entry) {
    return {
        id: `dyn-${entry.site}`,
        js: entry.files,
        matches: [`*://*.${entry.site}/*`],
        world: 'MAIN',
        runAt: 'document_start',
        allFrames: true,
    };
}

async function registerAll(force = false) {
    const st = await getState();
    const reg = await loadRegistry();
    const user = await userScript();
    const key = `${reg.version}|${st.paused.join(',')}|${user ? user.matches.join(',') : ''}`;
    const existing = await api.scripting.getRegisteredContentScripts();
    const existingIds = new Set(existing.map(s => s.id));
    const complete = reg.scripts.every(s => existingIds.has(s.id)) &&
        st.dyn.every(d => existingIds.has(`dyn-${d.site}`)) && (!user || existingIds.has(user.id));
    if (!force && st.regKey === key && complete) { return; }

    if (existing.length) {
        try {
            await api.scripting.unregisterContentScripts({ ids: existing.map(s => s.id) });
        } catch (e) {
            await api.scripting.unregisterContentScripts();
        }
    }
    const exclude = excludeFor(st.paused);
    const errors = [];
    await registerMany(reg.scripts.map(s => withExclude(s, exclude)), errors);
    await registerMany(st.dyn.map(d => withExclude(dynamicScript(d), exclude)), errors);
    if (user) { await registerMany([withExclude(user, exclude)], errors); }
    const registered = (await api.scripting.getRegisteredContentScripts()).length;
    await api.storage.local.set({
        regKey: key,
        registered,
        expected: reg.scripts.length + st.dyn.length + (user ? 1 : 0),
        lastError: errors.length ? errors.slice(0, 10).join('\n') : null,
        lastRegistration: Date.now(),
    });
}

function ensureRegistered(force = false) {
    if (registering === null) {
        registering = registerAll(force)
            .catch(e => api.storage.local.set({ lastError: String(e && e.message || e) }))
            .finally(() => { registering = null; });
    }
    return registering;
}

// Inject the example.* scriptlets right away, and register them for this site so that
// future page loads get them at document_start, before any page script runs.
async function handleEntity(msg, sender) {
    const site = String(msg.site || '').toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(site) || !Array.isArray(msg.files)) { return; }
    const files = msg.files.filter(f => /^generated\/sle-[\w-]+\.js$/.test(f));
    if (files.length === 0 || sender.tab === undefined) { return; }
    const st = await getState();
    if (st.paused.some(p => site === p || site.endsWith(`.${p}`))) { return; }
    if (st.dyn.some(d => d.site === site)) { return; }   // already runs at document_start

    const target = { tabId: sender.tab.id };
    if (typeof sender.frameId === 'number') { target.frameIds = [sender.frameId]; }
    try {
        await api.scripting.executeScript({ target, files, world: 'MAIN', injectImmediately: true });
    } catch (e) {
        try { await api.scripting.executeScript({ target, files, world: 'MAIN' }); } catch (e2) { }
    }

    const entry = { site, files };
    const dyn = st.dyn.filter(d => d.site !== site);
    dyn.push(entry);
    const evicted = dyn.length > MAX_DYNAMIC ? dyn.splice(0, dyn.length - MAX_DYNAMIC) : [];
    if (evicted.length) {
        try { await api.scripting.unregisterContentScripts({ ids: evicted.map(d => `dyn-${d.site}`) }); } catch (e) { }
    }
    try {
        await api.scripting.registerContentScripts([withExclude(dynamicScript(entry), excludeFor(st.paused))]);
    } catch (e) { }
    await api.storage.local.set({ dyn });
}

function siteOf(url) {
    try {
        const u = new URL(url);
        if (!/^https?:$/.test(u.protocol)) { return null; }
        return u.hostname.replace(/^www\./, '');
    } catch (e) {
        return null;
    }
}

// Whether the extension may run on the page: Safari often answers "no" for <all_urls> even when
// the user allowed every website, so ask about this page, and actually try it in the tab.
async function siteAccess(url, tabId) {
    try { if (await api.permissions.contains({ origins: ['<all_urls>'] })) { return true; } } catch (e) { }
    if (tabId !== undefined && tabId !== null && api.scripting && api.scripting.executeScript) {
        try {
            const r = await api.scripting.executeScript({ target: { tabId }, func: () => 1 });
            if (r && r.length) { return true; }
        } catch (e) { }
    }
    try {
        const u = new URL(url);
        if (/^https?:$/.test(u.protocol) && await api.permissions.contains({ origins: [`${u.protocol}//${u.hostname}/*`] })) { return true; }
    } catch (e) { }
    return false;
}

async function popupState(url, tabId) {
    await ensureRegistered();
    const site = siteOf(url);
    const s = await api.storage.local.get(['paused', 'registered', 'expected', 'lastError', 'dyn', 'blockerError', 'blockerHint']);
    const paused = s.paused || [];
    const isPaused = site !== null && paused.some(p => site === p || site.endsWith(`.${p}`));
    const allSites = site === null ? true : await siteAccess(url, tabId);
    let stats = null;
    try { stats = await (await fetch(api.runtime.getURL('generated/stats.json'))).json(); } catch (e) { }
    return {
        site, isPaused, allSites, stats,
        registered: s.registered || 0, expected: s.expected || 0,
        lastError: s.lastError || null, dynamicSites: (s.dyn || []).length,
        blockerError: s.blockerError || null,
        blockerHint: s.blockerHint || null,
        siteRules: site ? ((await getUserRules())[site] || null) : null,
        networkRules: await networkRuleStatus(),
    };
}

// ---- Your own fixes (element picker, "Unlock page now", "Always remove walls") ----------
// storage.local.userRules = { "example.com": { selectors: [...], unlock: bool, auto: bool } }
const MAX_SELECTORS_PER_SITE = 200;

async function getUserRules() {
    const s = await api.storage.local.get('userRules');
    return s.userRules || {};
}

function cleanRule(r) {
    return r && ((r.selectors && r.selectors.length) || r.unlock || r.auto);
}

// One content script for all sites that have something saved (none = not registered).
async function userScript() {
    const rules = await getUserRules();
    const sites = Object.keys(rules).filter(k => cleanRule(rules[k]) && /^[a-z0-9.-]+$/.test(k));
    if (sites.length === 0) { return null; }
    return {
        id: 'user-rules',
        js: ['unlock.js', 'user-rules.js'],
        matches: sites.sort().map(h => `*://*.${h}/*`),
        runAt: 'document_start',
        allFrames: false,
        world: 'ISOLATED',
    };
}

async function saveUserRules(rules) {
    for (const k of Object.keys(rules)) { if (!cleanRule(rules[k])) { delete rules[k]; } }
    await api.storage.local.set({ userRules: rules });
    await ensureRegistered(true);
}

async function addUserRule(msg) {
    const site = siteOf(msg.url);
    const sel = String(msg.selector || '').trim();
    if (!site || !sel || sel.length > 500) { return false; }
    const rules = await getUserRules();
    const r = rules[site] || { selectors: [], unlock: false, auto: false };
    if (!r.selectors.includes(sel)) { r.selectors.push(sel); }
    r.selectors = r.selectors.slice(-MAX_SELECTORS_PER_SITE);
    if (msg.unlock) { r.unlock = true; }
    rules[site] = r;
    await saveUserRules(rules);
    return true;
}

async function editUserRules(site, fn) {
    if (!site) { return false; }
    const rules = await getUserRules();
    const r = rules[site] || { selectors: [], unlock: false, auto: false };
    fn(r);
    rules[site] = r;
    await saveUserRules(rules);
    return true;
}

async function inject(tabId, files, func) {
    await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, files });
    if (!func) { return null; }
    const res = await api.scripting.executeScript({ target: { tabId, frameIds: [0] }, func });
    return res && res[0] ? res[0].result : null;
}

// "Unlock page now": remove walls mentioning ad blockers; if none, the biggest overlay.
async function unlockNow(tabId) {
    return inject(tabId, ['unlock.js'], () => {
        const U = self.__absUnlock;
        let n = U.removeWalls({ textRequired: true });
        if (n === 0) { n = U.removeWalls({ textRequired: false }); }
        U.unlockPage();
        return n;
    });
}

// The content blockers can't see the extension's storage: hand the list to the native side,
// which stores it where they read it and asks Safari to recompile them (takes a few seconds).
async function syncPausedToBlockers(paused) {
    let res = null;
    try {
        res = await api.runtime.sendNativeMessage('application.id', { type: 'setPaused', sites: paused });
    } catch (e) {
        res = { ok: false, errors: [String(e && e.message || e)] };
    }
    // iPhone/iPad: the content blockers can't be told about paused sites; Safari's own
    // aA → "Turn Off Content Blockers" does that, so show a hint instead of an error.
    if (res && res.notSupported) {
        await api.storage.local.set({ blockersSynced: null, blockerError: null, blockerHint: res.error || null });
        return false;
    }
    const ok = !!(res && res.ok);
    const blockerError = ok ? null : ((res && (res.error || (res.errors || []).join(', '))) || 'no answer');
    await api.storage.local.set({ blockersSynced: ok ? paused.join(',') : null, blockerError, blockerHint: null });
    return ok;
}

// Paused sites also skip the extension's own network rules (redirect/removeparam/csp):
// one dynamic "allow everything" rule for pages on those sites.
const PAUSE_RULE_ID = 1;
async function syncPausedToNetworkRules(paused) {
    const dnr = api.declarativeNetRequest;
    if (!dnr || !dnr.updateDynamicRules) { return; }
    const addRules = paused.length === 0 ? [] : [{
        id: PAUSE_RULE_ID,
        priority: 100000,
        action: { type: 'allowAllRequests' },
        condition: { requestDomains: paused, resourceTypes: ['main_frame', 'sub_frame'] },
    }];
    try {
        await dnr.updateDynamicRules({ removeRuleIds: [PAUSE_RULE_ID], addRules });
    } catch (e) {
        await api.storage.local.set({ lastError: `pause rule: ${e && e.message || e}` });
    }
}

async function setPaused(site, pause) {
    const st = await getState();
    let paused = st.paused.filter(p => p !== site);
    if (pause) { paused.push(site); }
    await api.storage.local.set({ paused });
    await ensureRegistered(true);
    await syncPausedToNetworkRules(paused);
    return syncPausedToBlockers(paused);
}

async function networkRuleStatus() {
    const dnr = api.declarativeNetRequest;
    if (!dnr || !dnr.getEnabledRulesets) { return 'not supported'; }
    try {
        const on = await dnr.getEnabledRulesets();
        return `${on.length}/4 network rule sets on${on.length < 4 ? ` (${on.join(', ') || 'none'})` : ''}`;
    } catch (e) {
        return `error: ${e && e.message || e}`;
    }
}

// CSS for the cosmetic engine, as a stylesheet Safari applies outside the page's DOM.
async function insertCss(msg, sender) {
    if (typeof msg.css !== 'string' || msg.css.length > 200000 || sender.tab === undefined) { return false; }
    const target = { tabId: sender.tab.id };
    if (typeof sender.frameId === 'number') { target.frameIds = [sender.frameId]; }
    try {
        await api.scripting.insertCSS({ target, css: msg.css, origin: 'USER' });
        return true;
    } catch (e) {
        try {
            await api.scripting.insertCSS({ target, css: msg.css });
            return true;
        } catch (e2) {
            return false;
        }
    }
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg === null || typeof msg !== 'object') { return false; }
    switch (msg.type) {
    case 'insertCSS':
        insertCss(msg, sender).then(sendResponse, () => sendResponse(false));
        return true;
    case 'addUserRule':
        addUserRule(msg).then(sendResponse, () => sendResponse(false));
        return true;
    case 'removeUserRule':
        editUserRules(msg.site, r => {
            if (msg.selector === '*unlock*') { r.unlock = false; } else { r.selectors = r.selectors.filter(x => x !== msg.selector); }
        }).then(sendResponse, () => sendResponse(false));
        return true;
    case 'setAutoUnlock':
        editUserRules(msg.site, r => { r.auto = !!msg.on; }).then(sendResponse, () => sendResponse(false));
        return true;
    case 'startPicker':
        inject(msg.tabId, ['unlock.js', 'picker.js']).then(() => sendResponse(true), e => sendResponse({ error: String(e && e.message || e) }));
        return true;
    case 'unlockNow':
        unlockNow(msg.tabId).then(n => sendResponse({ removed: n || 0 }), e => sendResponse({ error: String(e && e.message || e) }));
        return true;
    case 'exportUserRules':
        getUserRules().then(rules => {
            const lines = [];
            for (const [site, r] of Object.entries(rules).sort()) {
                for (const sel of r.selectors || []) { lines.push(`${site}##${sel}`); }
                if (r.unlock) { lines.push(`${site}##html, body:style(overflow: auto !important)`); }
            }
            sendResponse(lines.join('\n'));
        }, () => sendResponse(''));
        return true;
    case 'entity':
        handleEntity(msg, sender).finally(() => sendResponse(true));
        return true;
    case 'popupState':
        popupState(msg.url, msg.tabId).then(sendResponse, e => sendResponse({ error: String(e) }));
        return true;
    case 'setPaused':
        setPaused(msg.site, msg.paused).then(ok => sendResponse({ ok }), e => sendResponse({ error: String(e) }));
        return true;
    case 'reregister':
        ensureRegistered(true).then(() => sendResponse(true));
        return true;
    }
    return false;
});

// After an install or update, make sure the blockers know the paused sites again.
api.runtime.onInstalled.addListener(async () => {
    await ensureRegistered(true);
    const st = await getState();
    const s = await api.storage.local.get('blockersSynced');
    await syncPausedToNetworkRules(st.paused);
    if (st.paused.length && s.blockersSynced !== st.paused.join(',')) { syncPausedToBlockers(st.paused); }
    else if (!st.paused.length) { await api.storage.local.set({ blockerError: null }); }   // drop a stale message
});
if (api.runtime.onStartup) { api.runtime.onStartup.addListener(() => { ensureRegistered(); }); }
ensureRegistered();
