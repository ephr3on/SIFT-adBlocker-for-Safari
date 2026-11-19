// Builds ubo-scriptlets.json from uBlock Origin's own scriptlet sources (src/js/resources/*.js
// and the few ../*.js files they import), so the scriptlets always match uBO's filter lists.
//
// Runs with macOS's built-in JavaScript (no Node needed):
//   osascript -l JavaScript scripts/build-ubo-scriptlets.js <ubo-js-dir> <out.json>
// or with Node:
//   node scripts/build-ubo-scriptlets.js <ubo-js-dir> <out.json>
// <ubo-js-dir> mirrors uBO's src/js folder (it must contain resources/scriptlets.js).
//
// uBO's files are ES modules. Instead of a bundler, each file is wrapped in a function with
// a tiny module system (imports -> __req(), exports -> getters), then the registered
// scriptlets are read back: name, aliases, dependencies, trust flag, and fn.toString().

/* global ObjC, $ */
'use strict';

const isNode = typeof process !== 'undefined' && !!(process.versions && process.versions.node);

function readText(path) {
    if (isNode) { return require('fs').readFileSync(path, 'utf8'); }
    const s = $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null);
    if (s.isNil()) { throw new Error(`cannot read ${path}`); }
    return ObjC.unwrap(s);
}

function writeText(path, text) {
    if (isNode) { require('fs').writeFileSync(path, text); return; }
    const ok = $(text).writeToFileAtomicallyEncodingError(path, true, $.NSUTF8StringEncoding, null);
    if (!ok) { throw new Error(`cannot write ${path}`); }
}

function normalize(path) {
    const out = [];
    for (const part of path.split('/')) {
        if (part === '' || part === '.') { continue; }
        if (part === '..') { out.pop(); } else { out.push(part); }
    }
    return out.join('/');
}

function resolve(from, spec) {
    const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/')) : '';
    return normalize(`${dir}/${spec}`);
}

// Turns one ES module into the body of a function(__req, __exports).
function transform(file, src) {
    const exported = [];
    let out = src;
    out = out.replace(/\bimport\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?/g, (m, names, spec) => {
        const binds = names.split(',').map(s => s.trim()).filter(Boolean).map(s => {
            const p = s.split(/\s+as\s+/);
            return p.length === 2 ? `${p[0].trim()}: ${p[1].trim()}` : p[0];
        });
        return `const { ${binds.join(', ')} } = __req(${JSON.stringify(resolve(file, spec))});`;
    });
    out = out.replace(/\bimport\s*['"]([^'"]+)['"]\s*;?/g, (m, spec) => `__req(${JSON.stringify(resolve(file, spec))});`);
    if (/\bimport\s+[\w*$]/.test(out.replace(/import\(/g, ''))) {
        throw new Error(`${file}: unsupported import form`);
    }
    out = out.replace(/(^|\n)(\s*)export\s+((?:async\s+)?function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g,
        (m, nl, ws, kind, name) => { exported.push(name); return `${nl}${ws}${kind} ${name}`; });
    if (/(^|\n)\s*export\b/.test(out)) {
        throw new Error(`${file}: unsupported export form`);
    }
    const getters = exported.map(n => `Object.defineProperty(__exports, ${JSON.stringify(n)}, { enumerable: true, get: () => ${n} });`);
    return `${getters.join('\n')}\n${out}`;
}

function build(root) {
    const cache = new Map();
    const req = file => {
        if (cache.has(file)) { return cache.get(file); }
        const exportsObj = {};
        cache.set(file, exportsObj);
        const body = transform(file, readText(`${root}/${file}`));
        // eslint-disable-next-line no-new-func
        new Function('__req', '__exports', body)(req, exportsObj);
        return exportsObj;
    };
    const mod = req('resources/scriptlets.js');
    const list = mod.builtinScriptlets;
    if (!Array.isArray(list) || list.length < 50) {
        throw new Error('builtinScriptlets not found or too small');
    }
    const out = [];
    for (const s of list) {
        if (typeof s.fn !== 'function' || typeof s.name !== 'string') { continue; }
        const code = s.fn.toString();
        if (!/^(async\s+)?function\b|^class\b/.test(code)) { continue; }   // arrows can't be called by name
        out.push({
            name: s.name,
            aliases: Array.isArray(s.aliases) ? s.aliases : [],
            dependencies: Array.isArray(s.dependencies)
                ? s.dependencies.map(d => typeof d === 'function' ? d.details && d.details.name : d).filter(Boolean)
                : [],
            requiresTrust: s.requiresTrust === true,
            world: s.world || 'MAIN',
            code,
        });
    }
    return out;
}

function main(args) {
    if (args.length < 2) { throw new Error('usage: build-ubo-scriptlets.js <ubo-js-dir> <out.json>'); }
    const list = build(args[0]);
    writeText(args[1], JSON.stringify(list));
    return `uBO scriptlets: ${list.length} entries`;
}

if (isNode) {
    console.log(main(process.argv.slice(2)));
}
// osascript calls run(argv) and prints its return value.
// eslint-disable-next-line no-unused-vars
function run(argv) { return main(argv); }
