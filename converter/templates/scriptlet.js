// Generated scriptlet bundle "__NAME__" (do not edit; run ./update-lists.sh).
// Scriptlet implementations: uBlock Origin (GPL-3.0), packaged by Brave's adblock-resources.
(function() {
'use strict';
// Scriptlet library first: some helpers are classes, which aren't hoisted.
const scriptletGlobals = {};
__CODE__
const D = __DATA__;
let hn = '';
try { hn = document.location.hostname; } catch (e) { return; }
if (!hn) { return; }
const own = (o, k) => o !== undefined && Object.prototype.hasOwnProperty.call(o, k);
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
for (const k of hosts) { if (own(D.ah, k)) { return; } }
for (const k of ents) { if (own(D.ae, k)) { return; } }
const todo = new Set();
const skip = new Set();
const pick = (map, keys, out) => {
    for (const k of keys) { if (own(map, k)) { for (const i of map[k]) { out.add(i); } } }
};
pick(D.h, hosts, todo);
// "example.com>>" filters: only inside frames embedded (at any depth) in example.com.
if (window !== window.top) {
    const anc = [];
    try {
        const ao = document.location.ancestorOrigins;
        if (ao) { for (let i = 0; i < ao.length; i++) { anc.push(new URL(ao[i]).hostname); } }
    } catch (e) { }
    if (anc.length === 0) {
        try { for (let w = window.parent; ; w = w.parent) { anc.push(w.location.hostname); if (w === window.top) { break; } } } catch (e) { }
    }
    const fkeys = [];
    const fents = [];
    for (let h of anc) {
        for (;;) {
            fkeys.push(h + '>>');
            const p = h.split('.');
            if (p.length >= 2) { fents.push(p.slice(0, -1).join('.') + '>>'); }
            if (p.length >= 3) { fents.push(p.slice(0, -2).join('.') + '>>'); }
            const i = h.indexOf('.');
            if (i < 0) { break; }
            h = h.slice(i + 1);
        }
    }
    pick(D.h, fkeys, todo);
    pick(D.e, fents, todo);
}
pick(D.e, ents, todo);
if (todo.size === 0) { return; }
pick(D.xh, hosts, skip);
pick(D.xe, ents, skip);
const sym = Symbol.for('__SYM__');
let ran = window[sym];
if (ran instanceof Set === false) {
    ran = new Set();
    try { Object.defineProperty(window, sym, { value: ran }); } catch (e) { }
}
for (const i of todo) {
    if (skip.has(i)) { continue; }
    const key = '__NAME__:' + i;
    if (ran.has(key)) { continue; }
    ran.add(key);
    try { __FN__(...D.a[i]); } catch (e) { }
}
})();
