// Advanced extension: element picker (injected from the toolbar popup, isolated world).
// Hover highlights an element; click selects it; then Remove (saves "site##selector" for this
// site) or Remove & unlock (also restores scrolling and removes blur, on every visit).
// Keys: ↑ wider (parent), ↓ narrower, Enter remove, Esc cancel.
(function() {
    'use strict';
    const U = self.__absUnlock;
    if (!U || self.__absPickerActive) { return; }
    self.__absPickerActive = true;
    const api = globalThis.browser ?? globalThis.chrome;

    // UI lives in a closed shadow root so the page's CSS and scripts can't touch it.
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
<style>
  .box { position: fixed; pointer-events: none; border: 2px solid #ff453a; background: rgba(255,69,58,.15);
         border-radius: 3px; transition: all .05s; display: none; }
  .bar { position: fixed; left: 50%; bottom: calc(16px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%); pointer-events: auto;
         background: #1c1c1e; color: #f5f5f7; border-radius: 12px; padding: 10px 12px; width: min(560px, calc(100vw - 32px));
         font: 13px -apple-system, BlinkMacSystemFont, sans-serif; box-shadow: 0 8px 30px rgba(0,0,0,.4); }
  .hint { color: #a1a1a6; font-size: 12px; margin-bottom: 8px; }
  .sel { font: 12px ui-monospace, Menlo, monospace; background: #2c2c2e; border-radius: 6px; padding: 6px 8px;
         white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-bottom: 8px; }
  .row { display: flex; gap: 6px; flex-wrap: wrap; }
  button { font: inherit; border: 0; border-radius: 7px; padding: 6px 10px; background: #3a3a3c; color: #f5f5f7; cursor: pointer; }
  button.primary { background: #0a84ff; } button.danger { background: #ff453a; }
  button:disabled { opacity: .4; cursor: default; }
  .count { margin-left: auto; color: #a1a1a6; align-self: center; font-size: 12px; }
</style>
<div class="box"></div>
<div class="bar">
  <div class="hint">${self.matchMedia && matchMedia("(pointer: coarse)").matches ? "Tap the anti-adblock box (or any element) you want gone. Use Wider / Narrower to adjust." : "Click the anti-adblock box (or any element) you want gone. ↑ wider · ↓ narrower · Esc cancel"}</div>
  <div class="sel">–</div>
  <div class="row">
    <button class="danger" data-act="remove" disabled>Remove</button>
    <button class="primary" data-act="unlock" disabled>Remove &amp; unlock page</button>
    <button data-act="wider" disabled>Wider ↑</button>
    <button data-act="narrower" disabled>Narrower ↓</button>
    <button data-act="cancel">Cancel</button>
    <span class="count"></span>
  </div>
</div>`;
    const box = root.querySelector('.box');
    const selEl = root.querySelector('.sel');
    const countEl = root.querySelector('.count');
    const buttons = [...root.querySelectorAll('button')];
    (document.documentElement || document.body).appendChild(host);

    let hovered = null;      // element under the mouse while not locked
    let chosen = null;       // locked selection
    const trail = [];        // for "narrower" after "wider"

    const ours = e => e.composedPath().includes(host);
    function elementAt(x, y) {
        for (const el of document.elementsFromPoint(x, y)) {
            if (el !== host && el !== document.documentElement && el !== document.body) { return el; }
        }
        return null;
    }
    function frame(el) {
        if (!el) { box.style.display = 'none'; return; }
        const r = el.getBoundingClientRect();
        Object.assign(box.style, { display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    }
    function describe(el) {
        if (!el) { selEl.textContent = '–'; countEl.textContent = ''; return; }
        const sel = U.selectorFor(el);
        let n = 0;
        try { n = document.querySelectorAll(sel).length; } catch (e) { }
        selEl.textContent = sel;
        countEl.textContent = n === 1 ? '1 element' : `${n} elements`;
    }
    function setChosen(el) {
        chosen = el;
        frame(el);
        describe(el);
        for (const b of buttons) {
            if (b.dataset.act !== 'cancel') { b.disabled = el === null; }
        }
        root.querySelector('[data-act=narrower]').disabled = trail.length === 0;
        root.querySelector('[data-act=wider]').disabled = !el || !el.parentElement || el.parentElement === document.body;
    }

    function onMove(e) {
        if (chosen || ours(e)) { return; }
        hovered = elementAt(e.clientX, e.clientY);
        frame(hovered);
        describe(hovered);
    }
    function onClick(e) {
        if (ours(e)) { return; }
        e.preventDefault();
        e.stopImmediatePropagation();
        trail.length = 0;
        setChosen(elementAt(e.clientX, e.clientY));
    }
    function swallow(e) { if (!ours(e)) { e.preventDefault(); e.stopImmediatePropagation(); } }
    function onKey(e) {
        if (e.key === 'Escape') { finish(); }
        else if (e.key === 'ArrowUp') { act('wider'); }
        else if (e.key === 'ArrowDown') { act('narrower'); }
        else if (e.key === 'Enter') { act('remove'); }
        else { return; }
        e.preventDefault();
        e.stopImmediatePropagation();
    }

    const opts = { capture: true };
    addEventListener('mousemove', onMove, opts);
    addEventListener('click', onClick, opts);
    for (const t of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'contextmenu']) { addEventListener(t, swallow, opts); }
    addEventListener('keydown', onKey, opts);
    addEventListener('scroll', () => frame(chosen || hovered), { capture: true, passive: true });

    function finish() {
        removeEventListener('mousemove', onMove, opts);
        removeEventListener('click', onClick, opts);
        for (const t of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'contextmenu']) { removeEventListener(t, swallow, opts); }
        removeEventListener('keydown', onKey, opts);
        host.remove();
        self.__absPickerActive = false;
    }

    async function act(what) {
        const el = chosen || hovered;
        if (what === 'cancel') { finish(); return; }
        if (!el) { return; }
        if (what === 'wider') {
            if (el.parentElement && el.parentElement !== document.body && el.parentElement !== document.documentElement) {
                trail.push(el);
                setChosen(el.parentElement);
            }
            return;
        }
        if (what === 'narrower') {
            if (trail.length) { setChosen(trail.pop()); }
            return;
        }
        if (what !== 'remove' && what !== 'unlock') { return; }
        const selector = U.selectorFor(el);
        let targets = [];
        try { targets = [...document.querySelectorAll(selector)]; } catch (e) { }
        if (!targets.includes(el)) { targets.push(el); }
        const unlock = what === 'unlock';
        finish();
        for (const t of targets) { U.hide(t); }
        if (unlock) { U.removeWalls(); U.unlockPage(); }
        try {
            await api.runtime.sendMessage({ type: 'addUserRule', url: location.href, selector, unlock });
        } catch (e) { }
    }
    root.addEventListener('click', e => {
        const b = e.target.closest && e.target.closest('button');
        if (b && !b.disabled) { act(b.dataset.act); }
    });
})();
