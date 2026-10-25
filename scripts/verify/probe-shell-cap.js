// Probe: run_shell against the exact command from the incident — 8 MB of stdout through `more +0`.
'use strict';
const path = require('path');
const Module = require('module');

const STUB = path.join(__dirname, '..', '_vscode-stub.js');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') return STUB;
    return origResolve.call(this, request, ...rest);
};

const { toolRunShell } = require('../../src/tools/shell');

(async () => {
    const command = 'node -e "const s=\'x\'.repeat(200)+\'\\n\'; for(let i=0;i<40000;i++)process.stdout.write(s)" | more +0';
    const t0 = Date.now();
    const res = await toolRunShell({ command, force_foreground: true, timeout_ms: 20000 }, {});
    const ms = Date.now() - t0;
    const o = typeof res === 'string' ? { text: res } : res;
    console.log(JSON.stringify({
        ms,
        exitCode: o.exitCode,
        stdout_len: (o.stdout || '').length,
        stderr_len: (o.stderr || '').length,
        text_len: (o.text || '').length,
        truncated: o.truncated,
        marked: /chars truncated/.test(o.stdout || ''),
        head: (o.stdout || '').slice(0, 12),
        tail: (o.stdout || '').slice(-24),
    }, null, 2));
})();
