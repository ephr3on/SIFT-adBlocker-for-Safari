// Advanced extension: entity gate (isolated world, every page).
// Filters written as "example.*" apply to a site on any top-level domain. Registering those
// everywhere would load ~1 MB of scriptlets on every page, so instead this tiny script checks
// the hostname and asks the background to inject (and remember) only what this site needs.
(function() {
    'use strict';
    const D = self.__absEntityData;
    if (D === undefined || self.__absEntityGateDone) { return; }
    self.__absEntityGateDone = true;
    let hn = '';
    try { hn = location.hostname; } catch (e) { return; }
    if (!hn) { return; }
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const hit = new Set();
    let site = null;
    for (let h = hn; ; ) {
        const p = h.split('.');
        for (const n of [1, 2]) {
            if (p.length <= n) { continue; }
            const ent = p.slice(0, -n).join('.');
            if (own(D.e, ent)) {
                for (const i of D.e[ent]) { hit.add(i); }
                if (site === null) { site = h; }
            }
        }
        const i = h.indexOf('.');
        if (i < 0) { break; }
        h = h.slice(i + 1);
    }
    // "example.*>>" filters: frames embedded (at any depth) in a page of example.*.
    if (window !== window.top) {
        const anc = [];
        try {
            const ao = location.ancestorOrigins;
            if (ao) { for (let i = 0; i < ao.length; i++) { anc.push(new URL(ao[i]).hostname); } }
        } catch (e) { }
        if (anc.length === 0) {
            try { for (let w = window.parent; ; w = w.parent) { anc.push(w.location.hostname); if (w === window.top) { break; } } } catch (e) { }
        }
        for (let h of anc) {
            for (;;) {
                const p = h.split('.');
                for (const n of [1, 2]) {
                    if (p.length <= n) { continue; }
                    const key = p.slice(0, -n).join('.') + '>>';
                    if (own(D.e, key)) {
                        for (const i of D.e[key]) { hit.add(i); }
                        if (site === null) { site = hn; }
                    }
                }
                const i = h.indexOf('.');
                if (i < 0) { break; }
                h = h.slice(i + 1);
            }
        }
    }
    if (hit.size === 0) { return; }
    const api = globalThis.browser ?? globalThis.chrome;
    try {
        const p = api.runtime.sendMessage({ type: 'entity', site, files: [...hit].map(i => D.b[i]) });
        if (p && p.catch) { p.catch(() => {}); }
    } catch (e) { }
})();
