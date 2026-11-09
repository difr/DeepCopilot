/* A patch whose header names a file that does not exist has to say so. Reporting a context
   mismatch instead sends the caller hunting through a document the tool never opened — and, until
   this stand existed, left a phantom "deleted" row in the pending-edits panel besides. */
'use strict';
const path = require('path');
const fs = require('fs');
const Module = require('module');

const STUB = path.join(__dirname, '..', '_vscode-stub.js');
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') return STUB;
    return orig.call(this, request, ...rest);
};

/* The tools resolve paths against the workspace root, and the shared stub has no folders: give it
   this repository so the stand exercises the real path arithmetic. */
const stub = require(STUB);
stub.workspace.workspaceFolders = [{ uri: { fsPath: path.join(__dirname, '..', '..') } }];

const { toolApplyPatch } = require('../../src/tools/file-write');

let fails = 0;
const ok = (name, cond, extra) => {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + extra));
    if (!cond) fails++;
};

(async () => {
    const missing = [
        '--- a/no-such-dir/no-such-file.md',
        '+++ b/no-such-dir/no-such-file.md',
        '@@ -1,2 +1,2 @@',
        '-old line',
        '+new line',
    ].join('\n');

    const out = await toolApplyPatch({ patch: missing });
    ok('the report names the missing file', /file not found/.test(out), out);
    ok('it does not pretend the context drifted', !/best match score/.test(out), out);
    ok('it carries the path it tried', out.includes('no-such-dir'), out);

    /* A pure creation carries no context, so an absent path is exactly right there. */
    const created = [
        '--- /dev/null',
        '+++ b/tmp/verify-patch-missing.txt',
        '@@ -0,0 +1,1 @@',
        '+created by the stand',
    ].join('\n');
    const res = await toolApplyPatch({ patch: created });
    const probe = path.join(__dirname, '..', '..', 'tmp', 'verify-patch-missing.txt');
    try {
        ok('a creation patch still works on a new path', /✓ tmp\/verify-patch-missing\.txt/.test(res), res);
    } finally {
        try { fs.unlinkSync(probe); } catch { /* already gone */ }
    }

    /* The panel guard: a failed patch drops only the snapshot it took for itself. A row that
       describes a recorded deletion, or an edit that did happen, must survive. */
    const { ToolExecutor } = require('../../src/chat/tool-executor');
    const { resolvePath } = require('../../src/utils/paths');
    const ex = Object.create(ToolExecutor.prototype);
    ex._postToRun = () => {};
    const failedPatch = { patch: '--- a/probe.md\n+++ b/probe.md\n@@ -1,1 +1,1 @@\n-x\n+y' };
    const row = (extra) => new Map([[resolvePath('probe.md'), Object.assign(
        { rel: 'probe.md', after: null, isDelete: false, status: 'pending' }, extra)]]);

    let run = { pendingEdits: row({}) };
    ex._dropPendingEdits(run, 'apply_patch', failedPatch);
    ok('a snapshot with no result is dropped', run.pendingEdits.size === 0);

    run = { pendingEdits: row({ isDelete: true }) };
    ex._dropPendingEdits(run, 'apply_patch', failedPatch);
    ok('a recorded deletion survives', run.pendingEdits.size === 1);

    run = { pendingEdits: row({ after: 'text' }) };
    ex._dropPendingEdits(run, 'apply_patch', failedPatch);
    ok('an edit that did happen survives', run.pendingEdits.size === 1);

    /* A patch that applied to one path and failed on another: the applied row is recorded, the
       snapshot of the failed one is dropped instead of showing up as a 0/0 row. */
    const relA = 'tmp/verify-patch-partial-a.md';
    const relB = 'tmp/verify-patch-partial-b.md';
    const absA = resolvePath(relA);
    const absB = resolvePath(relB);
    fs.writeFileSync(absA, 'a\n');
    try {
        const twoFiles = `--- a/${relA}\n+++ b/${relA}\n--- a/${relB}\n+++ b/${relB}\n`;
        const partialReport = 'apply_patch: 1 file(s) failed. See details:\n'
            + `✓ ${relA}: 1 hunk(s) applied\n`
            + `❌ ${relB}: file not found`;
        const run2 = { pendingEdits: new Map([
            [absA, { rel: relA, before: 'a\n', after: null, isDelete: false, isNew: false, status: 'pending' }],
            [absB, { rel: relB, before: null, after: null, isDelete: false, isNew: true, status: 'pending' }],
        ]) };
        const ex2 = Object.create(ToolExecutor.prototype);
        ex2._postToRun = () => {};
        ex2.recordEditResult(run2, 'apply_patch', { patch: twoFiles }, partialReport);
        ok('the applied path is recorded', run2.pendingEdits.get(absA).after === 'a\n');
        ok('the failed snapshot is dropped', !run2.pendingEdits.has(absB));
    } finally {
        try { fs.unlinkSync(absA); } catch { /* already gone */ }
    }

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
