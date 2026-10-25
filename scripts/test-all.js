#!/usr/bin/env node
/* Runs every suite this repository has: the committed scripts/test-*.js and the stands in
   scripts/verify. Exits non-zero if anything fails. Suites work on scratch files under tmp/ and
   clean up after themselves, so running the whole set never changes the workspace. */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const SKIP = new Set(['test-all.js']);

function collect() {
    const suites = [];
    for (const f of fs.readdirSync(__dirname).filter(f => /^test-.*\.js$/.test(f)).sort()) {
        if (SKIP.has(f)) continue;
        suites.push({ label: 'scripts/' + f, file: path.join(__dirname, f) });
    }
    const stands = path.join(__dirname, 'verify');
    for (const f of fs.readdirSync(stands).filter(f => /^(verify|probe)-.*\.js$/.test(f)).sort()) {
        suites.push({ label: 'scripts/verify/' + f, file: path.join(stands, f) });
    }
    return suites;
}

const suites = collect();
const failed = [];

for (const s of suites) {
    const r = spawnSync(process.execPath, [s.file], {
        cwd: root,
        encoding: 'utf8',
        /* A hung suite must fail the run, not freeze it, and a noisy one must not overflow the
           capture buffer — either way the run has to end with a verdict. */
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
    });
    if (r.status === 0) {
        console.log('ok   ' + s.label);
        continue;
    }
    failed.push(s.label);
    console.log('FAIL ' + s.label + (r.error ? ` (${r.error.code || r.error.message})` : ''));
    const out = ((r.stdout || '') + (r.stderr || '')).trim();
    if (out) console.log(out.split('\n').slice(-12).join('\n'));
}

/* exitCode rather than process.exit: on Windows a piped stdout is written asynchronously, and
   process.exit would cut the very lines that explain the failure. */
console.log(failed.length
    ? `\n${failed.length} of ${suites.length} suites failed`
    : `\nAll ${suites.length} suites passed`);
process.exitCode = failed.length ? 1 : 0;
