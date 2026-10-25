// Stand: the confirmation card protocol — a turn parks until the webview answers.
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

let fails = 0;
const ok = (name, cond) => { console.log((cond ? ' ok  ' : 'FAIL ') + name); if (!cond) fails++; };

function makeExec() {
    const ex = Object.create(ToolExecutor.prototype);
    ex._approvals = new Map();
    ex._approvalSeq = 0;
    ex.posted = [];
    ex._post = (m) => ex.posted.push(m);
    return ex;
}

(async () => {
    // Allow
    let ex = makeExec();
    let p = ex._approve({ title: 'T', detail: 'df -h' });
    ok('a card is posted', ex.posted.length === 1 && ex.posted[0].type === 'approvalRequest');
    ok('the card carries the id', typeof ex.posted[0].id === 'string' && ex.posted[0].id.length > 0);
    ok('the card carries the command', ex.posted[0].detail === 'df -h');
    ok('pending while unanswered', ex._approvals.size === 1);
    ok('answerApproval reports a hit', ex.answerApproval(ex.posted[0].id, true) === true);
    ok('allow resolves once', (await p) === 'once');
    ok('the entry is cleaned up', ex._approvals.size === 0);
    ok('a second answer is ignored', ex.answerApproval(ex.posted[0].id, false) === false);

    // Deny
    ex = makeExec();
    p = ex._approve({ title: 'T', detail: 'rm -rf /tmp/x' });
    ex.answerApproval(ex.posted[0].id, false);
    ok('deny resolves false', (await p) === false);

    // Abort while waiting
    ex = makeExec();
    const ac = new AbortController();
    p = ex._approve({ title: 'T', detail: 'mkfs', abortSignal: ac.signal });
    ac.abort();
    ok('abort resolves false', (await p) === false);
    ok('abort clears the entry', ex._approvals.size === 0);
    ok('abort retires the card', ex.posted.some(m => m.type === 'approvalCancel' && m.id === ex.posted[0].id));

    // Already aborted
    ex = makeExec();
    const ac2 = new AbortController();
    ac2.abort();
    p = ex._approve({ title: 'T', detail: 'shutdown', abortSignal: ac2.signal });
    ok('pre-aborted resolves false', (await p) === false);

    // requestApproval goes through the same path
    ex = makeExec();
    p = ex.requestApproval('Write file: /tmp/x', undefined);
    ok('requestApproval posts a card', ex.posted[0] && ex.posted[0].type === 'approvalRequest');
    ok('requestApproval keeps the description', ex.posted[0].detail === 'Write file: /tmp/x');
    ex.answerApproval(ex.posted[0].id, true);
    ok('requestApproval resolves true', (await p) === true);

    // Session scope
    ex = makeExec();
    p = ex._approve({ title: 'T', detail: 'rm -rf build', scoped: true });
    ok('scoped card is flagged', ex.posted[0].scoped === true);
    ex.answerApproval(ex.posted[0].id, true, 'session');
    ok('session resolves session', (await p) === 'session');

    // Unscoped card
    ex = makeExec();
    p = ex.requestApproval('Write file: /tmp/x', undefined);
    ok('unscoped card is not flagged', ex.posted[0].scoped === false);

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
