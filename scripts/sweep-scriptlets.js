// Runs every scriptlet bundle on one of its target sites with errors surfaced.
const fs = require('fs'), path = require('path'), { JSDOM, VirtualConsole } = require('jsdom');
const G = process.argv[2];
const errors = {}; let runs = 0, calls = 0;
for (const f of fs.readdirSync(G).filter(f => /^sle?-.*\.js$/.test(f))) {
    let s = fs.readFileSync(path.join(G, f), 'utf8');
    const D = JSON.parse(s.slice(s.indexOf('const D = ') + 10, s.indexOf(';\nlet hn')));
    const isEnt = f.startsWith('sle-');
    const key = Object.keys(isEnt ? D.e : D.h).find(k => !k.endsWith('>>')); if (key === undefined) { continue; }
    const host = isEnt ? `www.${key}.com` : key;
    s = s.replace(/try \{ (\w+)\(\.\.\.D\.a\[i\]\); \} catch \(e\) \{ \}/, (m, fn) =>
        `__absCalls.n++; try { ${fn}(...D.a[i]); } catch (e) { __absErr(e); }`);
    const vc = new VirtualConsole();
    const dom = new JSDOM('<!doctype html><html><head></head><body><div id="x"></div></body></html>', { url: `https://${host}/`, runScripts: 'outside-only', virtualConsole: vc });
    const w = dom.window;
    for (const k of ['Request', 'Response', 'Headers', 'fetch', 'structuredClone']) { if (!w[k]) { w[k] = globalThis[k]; } }
    w.CSS = { escape: x => String(x).replace(/[^a-zA-Z0-9_-]/g, c => '\\' + c), supports: () => true };
    w.navigation = new w.EventTarget();
    w.__absCalls = { n: 0 };
    w.__absErr = e => { const m = `${e && e.name}: ${String(e && e.message).slice(0, 90)}`; (errors[m] = errors[m] || new Set()).add(f); };
    try { w.eval(s); } catch (e) { (errors['TOP ' + e.message] = errors['TOP ' + e.message] || new Set()).add(f); }
    runs++; calls += w.__absCalls.n;
    dom.window.close();
}
console.log(`bundles run: ${runs}, scriptlet calls executed: ${calls}`);
for (const [m, fs_] of Object.entries(errors)) { console.log(`${fs_.size} bundle(s): ${m}\n     e.g. ${[...fs_].slice(0, 4).join(', ')}`); }
process.exit(Object.keys(errors).length || runs === 0 ? 1 : 0);
