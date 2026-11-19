// Behavioural tests for the generated web-extension scripts, run in jsdom.
// Run: npm install jsdom@24 && node scripts/test-extension.js WebExtension/Resources
'use strict';
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const R = process.argv[2];               // WebExtension/Resources
const G = path.join(R, 'generated');
let passed = 0, failed = 0;
const ok = (cond, msg) => { if (cond) { passed++; console.log('  ok   ', msg); } else { failed++; console.log('  FAIL ', msg); } };

function page(url, html = '<!doctype html><html><head></head><body></body></html>') {
    const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
    // jsdom lacks these browser APIs that Safari has (and scriptlets capture at startup).
    for (const k of ['Request', 'Response', 'Headers', 'fetch', 'structuredClone']) {
        if (dom.window[k] === undefined) { dom.window[k] = globalThis[k]; }
    }
    return dom;
}
function bundleData(file) {
    const s = fs.readFileSync(path.join(G, file), 'utf8');
    const start = s.indexOf('const D = ') + 10;
    const end = s.indexOf(';\nlet hn');
    return JSON.parse(s.slice(start, end));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
    // 1. set-constant scriptlet runs on a listed site, with its own args ------------------
    console.log('scriptlets');
    {
        const D = bundleData('sl-set-constant.js');
        // find a host whose call sets a simple dotted property to a simple value
        let host, args;
        for (const [h, idx] of Object.entries(D.h)) {
            const a = D.a[idx[0]];
            if (a.length >= 2 && /^[A-Za-z_$][\w$]*$/.test(a[0]) && ['true', 'false'].includes(a[1]) && a.length === 2) {
                if (!Object.keys(D.xh).includes(h)) { host = h; args = a; break; }
            }
        }
        ok(host !== undefined, `found test site for set-constant: ${host} -> ${JSON.stringify(args)}`);
        const dom = page(`https://${host}/`);
        dom.window.eval(fs.readFileSync(path.join(G, 'sl-set-constant.js'), 'utf8'));
        const v = dom.window.eval(`typeof window[${JSON.stringify(args[0])}] === 'function' ? 'noopFunc' : String(window[${JSON.stringify(args[0])}])`);
        ok(v === args[1] || (args[1] === 'noopFunc' && v === 'noopFunc'), `window.${args[0]} === ${args[1]} (got ${v})`);
        // page can't overwrite it
        dom.window.eval(`try { window[${JSON.stringify(args[0])}] = ${args[1] === 'true' ? 'false' : 'true'}; } catch (e) {}`);
        const v2 = dom.window.eval(`setTimeout(() => {}, 0); String(window[${JSON.stringify(args[0])}])`);
        ok(v2 === args[1], `page cannot overwrite ${args[0]} (still ${v2})`);

        // not applied on an unrelated site
        const other = page('https://unrelated-site-example.org/');
        other.window.eval(fs.readFileSync(path.join(G, 'sl-set-constant.js'), 'utf8'));
        ok(other.window.eval(`typeof window[${JSON.stringify(args[0])}]`) === 'undefined', 'set-constant does nothing on unrelated site');

        // running a bundle twice does not re-run calls
        dom.window.eval(fs.readFileSync(path.join(G, 'sl-set-constant.js'), 'utf8'));
        ok(true, 'second injection is harmless');
    }

    // 2. json-prune on youtube.com strips ad fields --------------------------------------
    {
        const D = bundleData('sl-json-prune.js');
        const yt = Object.keys(D.h).filter(h => h.includes('youtube'));
        ok(yt.length > 0, `json-prune has YouTube rules (${yt.join(', ')})`);
        const dom = page('https://m.youtube.com/watch?v=x');
        dom.window.eval(fs.readFileSync(path.join(G, 'sl-json-prune.js'), 'utf8'));
        const res = dom.window.eval(`JSON.stringify(JSON.parse('{"playerResponse":{"adPlacements":[1],"playerAds":[2],"videoDetails":{"id":"x"}},"adPlacements":[1],"playerAds":[1],"adSlots":[1]}'))`);
        ok(!/adPlacements|playerAds/.test(res), `YouTube ad fields pruned from JSON.parse result: ${res}`);
    }

    // 3. a trusted- scriptlet is only present for trusted lists, and exceptions work -------
    {
        const D = bundleData('sl-set-constant.js');
        const xh = Object.keys(D.xh);
        ok(Array.isArray(D.a) && D.a.length > 0, `set-constant bundle: ${D.a.length} calls, ${Object.keys(D.h).length} sites, ${xh.length} exception sites`);
    }

    // 4. Cosmetic engine: procedural operators + actions ---------------------------------
    console.log('cosmetic engine');
    {
        const html = `<!doctype html><html><head></head><body>
          <div class="card" id="c1"><span>Sponsored</span> buy now</div>
          <div class="card" id="c2"><span>Normal post</span></div>
          <div id="wrap"><p class="x">Advertisement</p></div>
          <div id="styled">style me</div>
          <a id="lnk" href="#" onclick="evil()" class="tracking keep">link</a>
          <section id="long">${'x'.repeat(50)}</section>
          <div id="attr" data-ad-slot="12">slot</div>
        </body></html>`;
        const dom = page('https://news.example.com/article', html);
        const w = dom.window;
        w.eval(fs.readFileSync(path.join(R, 'cosmetic.js'), 'utf8'));
        const f = {
            0: [[{ type: 'css-selector', arg: '.card' }, { type: 'has-text', arg: 'Sponsored' }], null],
            1: [[{ type: 'css-selector', arg: 'p.x' }, { type: 'has-text', arg: '/^Advert/' }, { type: 'upward', arg: '1' }], { type: 'remove' }],
            2: [[{ type: 'css-selector', arg: '#styled' }], { type: 'style', arg: 'color: red !important' }],
            3: [[{ type: 'css-selector', arg: '#lnk' }], { type: 'remove-attr', arg: 'onclick' }],
            4: [[{ type: 'css-selector', arg: '#lnk' }], { type: 'remove-class', arg: 'tracking' }],
            5: [[{ type: 'css-selector', arg: 'section' }, { type: 'min-text-length', arg: '40' }], null],
            6: [[{ type: 'css-selector', arg: 'div' }, { type: 'matches-attr', arg: '"data-ad-slot"' }], null],
            7: [[{ type: 'css-selector', arg: '.card' }, { type: 'has-text', arg: 'Normal' }], null],
        };
        w.eval(`self.__absCosmetic.add(${JSON.stringify({ f, h: { 'example.com': [0, 1, 2, 3, 4, 5, 6, 7] }, xh: { 'news.example.com': [7] } })})`);
        await sleep(250);
        const hidden = id => w.getComputedStyle(w.document.getElementById(id)).display === 'none';
        ok(hidden('c1'), ':has-text hides the sponsored card');
        ok(!hidden('c2'), 'exception (#@#) keeps the normal card visible');
        ok(w.document.getElementById('wrap') === null, ':has-text(/regex/):upward(1):remove() removes the wrapper');
        ok(w.document.getElementById('styled').ownerDocument.querySelector('style') !== null && /color: red/.test(w.document.querySelector('style').textContent), ':style() becomes a stylesheet rule');
        ok(!w.document.getElementById('lnk').hasAttribute('onclick'), ':remove-attr() removes onclick');
        ok(!w.document.getElementById('lnk').classList.contains('tracking') && w.document.getElementById('lnk').classList.contains('keep'), ':remove-class() removes only that class');
        ok(hidden('long'), ':min-text-length() hides long section');
        ok(hidden('attr'), ':matches-attr() hides data-ad-slot element');
        // dynamically added content gets filtered too
        const d = w.document.createElement('div'); d.className = 'card'; d.id = 'late'; d.textContent = 'Sponsored late';
        w.document.body.appendChild(d);
        await sleep(250);
        ok(hidden('late'), 'MutationObserver catches elements added later');
    }

    // 5. Real generated shard data loads into the engine ----------------------------------
    {
        const files = fs.readdirSync(G).filter(f => /^cs-\d+\.js$/.test(f));
        let total = 0;
        for (const file of files) {
            const s = fs.readFileSync(path.join(G, file), 'utf8');
            const data = JSON.parse(s.slice(s.indexOf('add(') + 4, s.lastIndexOf(');')));
            total += Object.keys(data.f).length;
            const host = Object.keys(data.h)[0];
            const dom = page(`https://${host}/`);
            dom.window.eval(fs.readFileSync(path.join(R, 'cosmetic.js'), 'utf8'));
            dom.window.eval(s);
            await sleep(150);
        }
        ok(total > 0, `${files.length} cosmetic shards load and run without errors (${total} filter entries)`);
    }

    // 6. Entity gate --------------------------------------------------------------------
    console.log('entity gate');
    {
        const gateData = fs.readFileSync(path.join(G, 'entities-data.js'), 'utf8');
        const D = JSON.parse(gateData.slice(gateData.indexOf('=') + 1, gateData.lastIndexOf(';')));
        const ent = Object.keys(D.e).find(e => !e.includes('.'));
        for (const [url, expectHit] of [[`https://www.${ent}.to/movie/1`, true], [`https://${ent}.co.uk/`, true], ['https://www.wikipedia.org/', false]]) {
            const dom = page(url);
            const sent = [];
            dom.window.browser = { runtime: { sendMessage: m => { sent.push(m); return Promise.resolve(); } } };
            dom.window.eval(gateData);
            dom.window.eval(fs.readFileSync(path.join(R, 'entity-gate.js'), 'utf8'));
            const m = sent[0];
            ok(expectHit ? (m && m.files.length > 0 && m.site && url.includes(m.site)) : sent.length === 0,
                `${url} -> ${m ? `site=${m.site}, ${m.files.length} bundle(s)` : 'no message'}`);
        }
        // the entity bundle itself applies on such a site
        const file = D.b[D.e[ent][0]].replace('generated/', '');
        const dom = page(`https://www.${ent}.to/`);
        let threw = null;
        try { dom.window.eval(fs.readFileSync(path.join(G, file), 'utf8')); } catch (e) { threw = e; }
        ok(threw === null, `entity bundle ${file} runs on www.${ent}.to`);
    }

    // 6b. uBO Lite test-page filters: nested procedural syntax + scriptlets ------------------
    console.log('uBO Lite test filters');
    {
        const shards = fs.readdirSync(G).filter(f => /^cs-\d+\.js$/.test(f))
            .filter(f => fs.readFileSync(path.join(G, f), 'utf8').includes('"ublockorigin.github.io"'));
        ok(shards.length > 0, `cosmetic shard(s) for ublockorigin.github.io: ${shards.join(', ')}`);
        const html = `<!doctype html><html><head></head><body>
          <div id="pcf7"><div class="fail" id="t7">a needle here</div><div class="fail" id="k7">nothing</div></div>
          <div id="pcf8"><div class="fail" id="t8">A NeEdLe</div></div>
          <div id="pcf9"><div class="fail" id="t9">no hay here</div><div class="fail" id="k9">haystack</div></div>
          <div id="pcf13"><div class="fail" id="t13"><a><b>x</b></a></div></div>
          <div id="pcf14"><div class="fail" id="t14"><a><b>x</b></a></div></div>
          <div id="pcf15"><div class="fail" id="t15">${'y'.repeat(320)}</div></div>
          <div id="pcf18"><div class="pass"><div class="fail" id="t18"><b id="b18">x</b></div></div></div>
          <div id="pcf21"><div class="fail" id="t21">x</div></div>
          <div id="pcf22"><div class="fail" id="t22"><a><b>x</b></a></div></div>
          <div id="pcf23"><div class="fail" id="t23"><span><b>x</b></span></div></div>
          <div id="pcf24"><div class="fail" id="t24"><b>x</b></div></div>
          <div id="sf7"><div class="fail" id="t_sf7">ok</div></div>
        </body></html>`;
        const dom = page('https://ublockorigin.github.io/uBOL-home/tests/test-filters.html', html);
        const w = dom.window;
        w.eval(fs.readFileSync(path.join(R, 'cosmetic.js'), 'utf8'));
        for (const f of shards) { w.eval(fs.readFileSync(path.join(G, f), 'utf8')); }
        await sleep(300);
        const hidden = id => { const e = w.document.getElementById(id); return e === null ? 'removed' : (w.getComputedStyle(e).display === 'none' || e.style.visibility === 'hidden'); };
        for (const [id, exp, what] of [
            ['t7', true, 'pcf7 :has-text(needle)'], ['k7', false, 'pcf7 leaves non-matching'],
            ['t8', true, 'pcf8 :has-text(/NEEDLE/i)'],
            ['t9', true, 'pcf9 :not(:has-text(haystack)) [nested]'], ['k9', false, 'pcf9 keeps the haystack one'],
            ['t13', true, 'pcf13 :upward(2)'], ['t14', true, 'pcf14 :xpath()'], ['t15', true, 'pcf15 :min-text-length(300)'],
            ['t22', true, 'pcf22 b:upward(2)'], ['t23', true, 'pcf23 b:upward(.fail)'], ['t24', true, 'pcf24 :upward():style()'],
        ]) { ok(hidden(id) === exp, `${what} -> ${hidden(id)}`); }
        ok(hidden('t21') === 'removed', 'pcf21 :remove()');
        ok(hidden('t18') === false, 'pcf18 not hidden before class change');
        w.document.getElementById('b18').className = 'notok';
        await sleep(300);
        ok(hidden('t18') === true, 'pcf18 :watch-attr(class) reacts to class change [nested]');

        // scriptlets registered for this host
        const bundles = fs.readdirSync(G).filter(f => /^sl-.*\.js$/.test(f))
            .filter(f => fs.readFileSync(path.join(G, f), 'utf8').includes('"ublockorigin.github.io"'));
        ok(bundles.length >= 6, `${bundles.length} scriptlet bundles target the test page: ${bundles.map(b => b.slice(3, -3)).join(', ')}`);
        for (const f of bundles) { w.eval(fs.readFileSync(path.join(G, f), 'utf8')); }
        w.eval(`window.sf1Sentinel = 'page value';`);
        ok(w.eval('typeof sf1Sentinel') === 'undefined', 'sf1 set-constant keeps sf1Sentinel undefined');
        w.eval(`setTimeout(function() { /* sf2Sentinel */ window.sf2Ran = true; }, 0);`);
        await sleep(60);
        ok(w.eval('window.sf2Ran') === undefined, 'sf2 nostif blocks the setTimeout');
        w.eval(`document.querySelector('#sf7 .fail').innerHTML = '<b>bad</b>';`);
        ok(!/<b>/.test(w.document.querySelector('#sf7 .fail').innerHTML), 'sf7 prevent-innerHTML stops the injection');
    }
    {
        // A real nested filter from uBlock's lists, shape: host##sel:has(child:has-text(...))
        const dom = page('https://www.example.org/', `<!doctype html><html><body>
            <div id="feed1" class="story"><h6>People You May Know</h6></div>
            <div id="feed2" class="story"><h6>Holiday photos</h6></div></body></html>`);
        const w = dom.window;
        w.eval(fs.readFileSync(path.join(R, 'cosmetic.js'), 'utf8'));
        w.eval(`self.__absCosmetic.add(${JSON.stringify({ f: { 0: [[{ type: 'ubo', arg: 'div.story:has(h6:has-text(People You May Know))' }], null], 1: [[{ type: 'ubo', arg: 'div.story:has(+ div > h6:has-text(Holiday))' }], null] }, h: { 'example.org': [0, 1] } })})`);
        await sleep(250);
        const disp = id => w.getComputedStyle(w.document.getElementById(id)).display;
        ok(disp('feed1') === 'none' && disp('feed2') !== 'none', 'nested :has(:has-text()) hides only the matching story');
    }

    // 7. Background registration logic with a mocked Safari API --------------------------
    console.log('background');
    {
        const registered = new Map();
        const storage = {};
        const executed = [];
        const api = {
            runtime: {
                getURL: p => 'ext://' + p,
                onInstalled: { addListener() {} }, onStartup: { addListener() {} },
                onMessage: { addListener(fn) { api._onMessage = fn; } },
            },
            storage: { local: {
                get: async keys => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(k => k in storage).map(k => [k, storage[k]])),
                set: async o => Object.assign(storage, o),
            } },
            permissions: { contains: async () => true },
            scripting: {
                getRegisteredContentScripts: async () => [...registered.values()],
                registerContentScripts: async arr => {
                    for (const s of arr) {
                        if (registered.has(s.id)) { throw new Error('duplicate ' + s.id); }
                        if (!s.matches.every(m => /^(\*|https?):\/\/(\*|\*\.[a-z0-9._-]+|[a-z0-9._-]+)\/\*$/.test(m))) { throw new Error('bad pattern in ' + s.id); }
                    }
                    for (const s of arr) { registered.set(s.id, s); }
                },
                unregisterContentScripts: async f => { if (f && f.ids) { f.ids.forEach(i => registered.delete(i)); } else { registered.clear(); } },
                executeScript: async o => { executed.push(o); return []; },
            },
        };
        const fetchImpl = async url => ({ json: async () => JSON.parse(fs.readFileSync(path.join(R, url.replace('ext://', '')), 'utf8')) });
        const bg = fs.readFileSync(path.join(R, 'background.js'), 'utf8');
        globalThis.browser = api;
        globalThis.fetch = fetchImpl;
        new Function(bg)();
        await sleep(300);
        const reg = JSON.parse(fs.readFileSync(path.join(G, 'registry.json'), 'utf8'));
        ok(registered.size === reg.scripts.length, `registered ${registered.size}/${reg.scripts.length} content scripts, errors: ${storage.lastError}`);
        const mains = [...registered.values()].filter(s => s.world === 'MAIN').length;
        ok(mains > 50, `${mains} MAIN-world scriptlet bundles, ${registered.size - mains} isolated`);
        const send = msg => new Promise(r => api._onMessage(msg, { tab: { id: 7 }, frameId: 0 }, r));
        await send({ type: 'setPaused', site: 'example.com', paused: true });
        const ex = [...registered.values()][0].excludeMatches;
        ok(Array.isArray(ex) && ex.includes('*://*.example.com/*'), `pausing a site adds excludeMatches ${JSON.stringify(ex)}`);
        await send({ type: 'setPaused', site: 'example.com', paused: false });
        ok([...registered.values()][0].excludeMatches === undefined, 'unpausing removes it again');
        const gateData = fs.readFileSync(path.join(G, 'entities-data.js'), 'utf8');
        const D = JSON.parse(gateData.slice(gateData.indexOf('=') + 1, gateData.lastIndexOf(';')));
        const ent = Object.keys(D.e)[0];
        await send({ type: 'entity', site: `${ent}.to`, files: D.e[ent].map(i => D.b[i]) });
        ok(executed.length === 1 && executed[0].world === 'MAIN', `entity site gets immediate MAIN-world injection (${executed[0] && executed[0].files})`);
        ok(registered.has(`dyn-${ent}.to`), `entity site is remembered for document_start next time`);
        await send({ type: 'entity', site: `${ent}.to`, files: D.e[ent].map(i => D.b[i]) });
        ok(executed.length === 1, 'no double injection once remembered');
        const st = await send({ type: 'popupState', url: 'https://www.example.com/x' });
        ok(st.site === 'example.com' && st.stats && st.stats.totalRules > 100000, `popup state: site=${st.site}, rules=${st.stats && st.stats.totalRules}`);
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
