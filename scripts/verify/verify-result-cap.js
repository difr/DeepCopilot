// Stand: what the model receives is capped, whatever the tool produced.
// The incident behind it: `... | more +0` passes everything through, 8 MB of stdout went
// into one tool result, the request grew to 2.4M tokens and the session hit nuclear compaction.
'use strict';
const path = require('path');
const Module = require('module');

const STUB = path.join(__dirname, '..', '_vscode-stub.js');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') return STUB;
    return origResolve.call(this, request, ...rest);
};

const { ToolExecutor } = require('../../src/chat/tool-executor');
const { capForModel, MAX_OUTPUT } = require('../../src/tools/utils');

let fails = 0;
const ok = (name, cond) => { console.log((cond ? ' ok  ' : 'FAIL ') + name); if (!cond) fails++; };
const bytes = (s) => Buffer.byteLength(String(s || ''), 'utf8');

function makeExec() {
    const ex = Object.create(ToolExecutor.prototype);
    ex.posted = [];
    ex._postToRun = (_run, m) => ex.posted.push(m);
    return ex;
}

const exec = makeExec();
const tc = (name) => ({ id: 't1', name: name || 'run_shell' });

// 1. Structured shell result with two huge fields — the exact shape of the incident.
const big = 'x'.repeat(200) + '\n';
const eightMb = big.repeat(40000);
const shell = {
    command: 'node -e "…" | more +0',
    exitCode: 0,
    stdout: eightMb,
    stderr: '',
    truncated: false,
    text: eightMb,
};
const out1 = exec.logToolResult({}, tc('run_shell'), shell, 5);
ok('structured result fits the byte budget', bytes(out1) <= MAX_OUTPUT + 200);
ok('the envelope stays valid JSON', (() => {
    try { JSON.parse(out1); return true; } catch { return false; }
})());
ok('exitCode survives the cap', (() => {
    try { return JSON.parse(out1).exitCode === 0; } catch { return false; }
})());
ok('the cut is marked', /chars truncated/.test(out1));
ok('the pane gets its own smaller cap', exec.posted[0] && exec.posted[0].output.length <= 8100);

// 2. A plain multi-megabyte string (read_file / git_diff shape).
const plain = 'y'.repeat(3_000_000);
const out2 = exec.logToolResult({}, tc('read_file'), plain, 5);
ok('a plain string fits the byte budget', bytes(out2) <= MAX_OUTPUT + 200);
ok('a plain string keeps its head', out2.startsWith('yyy'));
ok('a plain string keeps its tail', out2.endsWith('yyy'));
ok('a plain string is marked', /chars truncated/.test(out2));

// 3. Cyrillic: two bytes per char, so a character budget would let it through twice as heavy.
const ru = 'привет '.repeat(20000);              // 140 000 chars, 280 000 bytes
const out3 = capForModel(ru);
ok('cyrillic fits the byte budget', bytes(out3) <= MAX_OUTPUT + 200);
ok('cyrillic is cut, not passed whole', out3.length < ru.length);

// 4. A JSON payload with many bytes — fields are capped, the envelope survives.
const many = { command: 'c', exitCode: 1, stderr: 'e'.repeat(100000), stdout: 'o'.repeat(100000), text: 't' };
const out4 = exec.logToolResult({}, tc('run_shell'), many, 5);
ok('many fields: fits the byte budget', bytes(out4) <= MAX_OUTPUT + 200);
ok('many fields: still parseable', (() => {
    try { return JSON.parse(out4).exitCode === 1; } catch { return false; }
})());

// 5. Small results pass through untouched — no marker, no growth.
const small = JSON.stringify({ command: 'git status', exitCode: 0, stdout: 'clean', stderr: '', text: 'clean' });
const out5 = exec.logToolResult({}, tc('run_shell'), JSON.parse(small), 5);
ok('a small result is unchanged', out5 === small);
ok('a small result carries no marker', !/truncated/.test(out5));

console.log(fails === 0 ? '\nAll result-cap checks passed' : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
