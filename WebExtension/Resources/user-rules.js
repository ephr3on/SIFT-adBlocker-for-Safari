// Advanced extension: applies what you set up with the element picker / popup on a site
// (isolated world, document_start; only registered for sites that have something saved):
//   • hides your picked elements (site##selector),
//   • restores scrolling and removes blur if you chose "Remove & unlock page",
//   • removes anti-adblock walls automatically if "Always remove walls" is on for the site.
(function() {
    'use strict';
    const U = self.__absUnlock;
    if (!U || self.__absUserRulesDone) { return; }
    self.__absUserRulesDone = true;
    const api = globalThis.browser ?? globalThis.chrome;

    let host = '';
    try { host = location.hostname.replace(/^www\./, ''); } catch (e) { return; }
    if (!host) { return; }

    api.storage.local.get(['userRules', 'paused']).then(s => {
        const paused = s.paused || [];
        if (paused.some(p => host === p || host.endsWith('.' + p))) { return; }
        const all = s.userRules || {};
        // Rules saved for this site or a parent domain (picked on www.x.com apply on x.com too).
        const mine = Object.keys(all).filter(k => host === k || host.endsWith('.' + k)).map(k => all[k]);
        if (mine.length === 0) { return; }
        const selectors = mine.flatMap(r => r.selectors || []);
        if (selectors.length) {
            // One rule per selector, so a selector the browser rejects can't disable the others.
            U.addCss(selectors.map(sel => `${sel}{display:none!important}`).join('\n'));
        }
        const unlock = mine.some(r => r.unlock);
        const auto = mine.some(r => r.auto);
        const whenReady = fn => {
            if (document.readyState === 'loading') { addEventListener('DOMContentLoaded', fn, { once: true }); } else { fn(); }
        };
        if (unlock) {
            U.addCss('html,body{overflow:auto!important;overflow-y:auto!important}');
            whenReady(() => { U.unlockPage(); setTimeout(() => U.unlockPage(), 1500); addEventListener('load', () => U.unlockPage(), { once: true }); });
        }
        if (auto) {
            whenReady(() => U.removeWalls({ watch: 20000 }));
        }
    }, () => {});
})();
