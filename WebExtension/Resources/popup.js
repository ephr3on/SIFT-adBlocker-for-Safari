'use strict';
const api = globalThis.browser ?? globalThis.chrome;
// Names come from the manifest, so renaming the app (project.conf) needs no change here.
try {
    const extName = api.runtime.getManifest().name;
    document.getElementById('appName').textContent = extName.split(' – ')[0];
    document.querySelectorAll('.extName').forEach(e => { e.textContent = extName; });
} catch (e) { }
const $ = id => document.getElementById(id);
const fmt = n => typeof n === 'number' ? n.toLocaleString() : '–';

async function activeTab() {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return tab;
}

async function refresh() {
    const tab = await activeTab();
    const st = await api.runtime.sendMessage({ type: 'popupState', url: tab && tab.url, tabId: tab && tab.id });
    if (!st || st.error) {
        $('status').textContent = st && st.error ? `Error: ${st.error}` : '';
        return;
    }
    $('site').textContent = st.site || 'Not a website';
    const toggle = $('toggle');
    toggle.checked = st.site !== null && !st.isPaused;
    $('toggleRow').classList.toggle('disabled', st.site === null);
    $('toggleTitle').textContent = st.isPaused
        ? (st.blockerHint ? 'Paused here (scripts, hiding, network rules)' : 'Paused on this site (no blocking at all)')
        : 'Blocking on this site';
    $('perm').hidden = st.allSites;
    if (st.stats) {
        $('rules').textContent = fmt(st.stats.totalRules);
        $('scriptlets').textContent = fmt(st.stats.scriptlets && st.stats.scriptlets.sites);
        $('cosmetic').textContent = fmt(st.stats.cosmetic && st.stats.cosmetic.filters);
    }
    renderFix(st, tab);
    const parts = [`${st.registered}/${st.expected} script sets active`];
    if (st.dynamicSites) { parts.push(`${st.dynamicSites} wildcard sites learned`); }
    if (st.networkRules) { parts.push(st.networkRules); }
    if (st.lastError) { parts.push(`Errors: ${st.lastError}`); }
    if (st.blockerError) { parts.push(`Content blockers not updated for pausing: ${st.blockerError}`); }
    if (st.isPaused && st.blockerHint) { parts.push(st.blockerHint); }
    $('status').textContent = parts.join(' · ');
}

$('toggle').addEventListener('change', async e => {
    const tab = await activeTab();
    const st = await api.runtime.sendMessage({ type: 'popupState', url: tab && tab.url, tabId: tab && tab.id });
    if (!st || !st.site) { return; }
    $('toggleRow').classList.add('disabled');
    $('status').textContent = 'Applying… Safari is recompiling the content blockers (a few seconds).';
    await api.runtime.sendMessage({ type: 'setPaused', site: st.site, paused: !e.target.checked });
    if (tab && tab.id !== undefined) { api.tabs.reload(tab.id); }
    await refresh();
});

refresh();

// ---- Your own fixes ----------------------------------------------------------------------
function renderFix(st, tab) {
    const usable = st.site !== null && tab && tab.id !== undefined && !st.isPaused;
    $('fix').classList.toggle('disabled', !usable);
    $('pick').disabled = $('unlock').disabled = $('auto').disabled = !usable;
    const r = st.siteRules || { selectors: [], unlock: false, auto: false };
    $('auto').checked = !!r.auto;
    const list = $('myRules');
    list.textContent = '';
    const item = (label, value) => {
        const li = document.createElement('li');
        const code = document.createElement('code');
        code.textContent = label;
        code.title = label;
        const del = document.createElement('button');
        del.textContent = '✕';
        del.title = 'Remove this rule';
        del.addEventListener('click', async () => {
            await api.runtime.sendMessage({ type: 'removeUserRule', site: st.site, selector: value });
            if (tab && tab.id !== undefined) { api.tabs.reload(tab.id); }
            refresh();
        });
        li.append(code, del);
        list.append(li);
    };
    for (const sel of r.selectors || []) { item(sel, sel); }
    if (r.unlock) { item('unlock scrolling & remove blur', '*unlock*'); }
}

function showFixMsg(text) {
    $('fixMsg').textContent = text;
    $('fixMsg').hidden = !text;
}

$('pick').addEventListener('click', async () => {
    const tab = await activeTab();
    const res = await api.runtime.sendMessage({ type: 'startPicker', tabId: tab.id });
    if (res && res.error) { showFixMsg(`Couldn't start the picker here: ${res.error}`); return; }
    window.close();   // so you can click on the page
});

$('unlock').addEventListener('click', async () => {
    const tab = await activeTab();
    $('unlock').disabled = true;
    const res = await api.runtime.sendMessage({ type: 'unlockNow', tabId: tab.id });
    $('unlock').disabled = false;
    if (!res || res.error) { showFixMsg(`Couldn't unlock this page: ${res && res.error}`); return; }
    showFixMsg(res.removed
        ? `Removed ${res.removed} blocking layer${res.removed > 1 ? 's' : ''} and unlocked scrolling. Turn on “Always remove walls” to do this on every visit.`
        : 'No wall found. Use “Pick element to remove” and click it instead.');
});

$('auto').addEventListener('change', async e => {
    const tab = await activeTab();
    const st = await api.runtime.sendMessage({ type: 'popupState', url: tab && tab.url, tabId: tab && tab.id });
    if (!st || !st.site) { return; }
    await api.runtime.sendMessage({ type: 'setAutoUnlock', site: st.site, on: e.target.checked });
    if (e.target.checked && tab && tab.id !== undefined) { api.runtime.sendMessage({ type: 'unlockNow', tabId: tab.id }); }
    refresh();
});

$('copy').addEventListener('click', async e => {
    e.preventDefault();
    const text = await api.runtime.sendMessage({ type: 'exportUserRules' });
    if (!text) { showFixMsg('You have no rules yet.'); return; }
    try {
        await navigator.clipboard.writeText(text);
        showFixMsg(`Copied ${text.split('\n').length} rules (uBlock format). Paste them into my-filters.txt to keep them in the build too.`);
    } catch (err) {
        showFixMsg(text);
    }
});
