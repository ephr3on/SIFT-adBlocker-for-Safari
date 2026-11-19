// Advanced extension: uBO `$csp=` filters as a <meta> Content-Security-Policy.
// Safari may not let extensions change response headers, so this inserts the same policy
// into matching documents at document start, before any page script runs. Rules use the
// declarativeNetRequest condition format produced by the converter (generated/csp-data.js).
(function() {
    'use strict';
    const D = self.__absCspData;
    if (D === undefined || self.__absCspDone) { return; }
    self.__absCspDone = true;

    let url = '', host = '';
    try { url = location.href; host = location.hostname; } catch (e) { return; }
    if (!/^https?:/.test(url)) { return; }
    const isTop = window === window.top;
    // The page a frame belongs to (uBO's "domain=" for subframes): its parent.
    let parent = '';
    if (!isTop) {
        try {
            const ao = location.ancestorOrigins;
            if (ao && ao.length) { parent = new URL(ao[0]).hostname; }
        } catch (e) { }
        if (!parent) { try { parent = window.parent.location.hostname; } catch (e) { } }
        if (!parent) { try { parent = new URL(document.referrer).hostname; } catch (e) { } }
    }

    // ABP-style url filter (||, |, ^, *) -> RegExp.
    const cache = new Map();
    const toRegex = (f, caseSensitive) => {
        const key = (caseSensitive ? '1' : '0') + f;
        if (cache.has(key)) { return cache.get(key); }
        let s = f, re = '';
        if (s.startsWith('||')) { re = '^[a-z][a-z0-9+.-]*:\\/\\/(?:[^/?#]*\\.)?'; s = s.slice(2); }
        else if (s.startsWith('|')) { re = '^'; s = s.slice(1); }
        let end = '';
        if (s.endsWith('|')) { end = '$'; s = s.slice(0, -1); }
        for (const c of s) {
            if (c === '*') { re += '.*'; }
            else if (c === '^') { re += '(?:[^\\w.%-]|$)'; }
            else { re += c.replace(/[.+?${}()[\]\\/]/g, '\\$&'); }
        }
        const rx = new RegExp(re + end, caseSensitive ? '' : 'i');
        cache.set(key, rx);
        return rx;
    };
    const inDomains = (h, list) => list.some(d => h === d || h.endsWith('.' + d));
    const site = h => h.split('.').slice(-2).join('.');

    const matches = c => {
        const types = c.resourceTypes;
        if (types && !types.includes(isTop ? 'main_frame' : 'sub_frame')) { return false; }
        if (c.excludedResourceTypes && c.excludedResourceTypes.includes(isTop ? 'main_frame' : 'sub_frame')) { return false; }
        if (c.urlFilter && !toRegex(c.urlFilter, c.isUrlFilterCaseSensitive).test(url)) { return false; }
        if (c.requestDomains && !inDomains(host, c.requestDomains)) { return false; }
        if (c.excludedRequestDomains && inDomains(host, c.excludedRequestDomains)) { return false; }
        // Initiator = the page that loads this document: the parent for frames. A top-level
        // page has no initiator here (the converter gives page rules requestDomains instead).
        const ctx = isTop ? '' : parent;
        if (c.initiatorDomains && !(ctx && inDomains(ctx, c.initiatorDomains))) { return false; }
        if (c.excludedInitiatorDomains && ctx && inDomains(ctx, c.excludedInitiatorDomains)) { return false; }
        if (c.domainType && !isTop && parent) {
            const third = site(parent) !== site(host);
            if ((c.domainType === 'thirdParty') !== third) { return false; }
        }
        return true;
    };

    try {
        if (D.x.some(r => matches(r.condition))) { return; }
    } catch (e) { return; }
    const policies = [];
    for (const r of D.r) {
        try {
            if (!matches(r.condition)) { continue; }
            for (const h of r.action.responseHeaders || []) {
                if (h.value && !policies.includes(h.value)) { policies.push(h.value); }
            }
        } catch (e) { }
    }
    if (policies.length === 0) { return; }

    // A meta policy only counts inside <head>; insert it as soon as <head> exists. Mutation
    // observers run before the parser executes the first script, so nothing runs unprotected.
    const insert = head => {
        for (const p of policies) {
            const m = document.createElement('meta');
            m.setAttribute('http-equiv', 'Content-Security-Policy');
            m.setAttribute('content', p);
            head.prepend(m);
        }
    };
    if (document.head) { insert(document.head); return; }
    const obs = new MutationObserver(() => {
        if (document.head) { obs.disconnect(); insert(document.head); }
    });
    obs.observe(document, { childList: true, subtree: true });
})();
