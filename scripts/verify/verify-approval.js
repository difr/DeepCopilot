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
    /* The real window is 30 s; the stand cannot wait that long and does not need to, since the
       timer only decides when onTimeout runs. */
    ex._approvalTimeoutMs = 25;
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
    ok('requestApproval resolves once', (await p) === 'once');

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
    ex.answerApproval(ex.posted[0].id, true);

    // Nobody answers: the card expires instead of parking the turn forever
    ex = makeExec();
    p = ex._approve({ title: 'T', detail: 'rm -rf build', scoped: true });
    ok('the card carries the window', ex.posted[0].timeoutMs === 25);
    ok('an unanswered card resolves timeout', (await p) === 'timeout');
    ok('the timeout is posted to the webview',
        ex.posted.some(m => m.type === 'approvalTimeout' && m.id === ex.posted[0].id));
    ok('the entry is cleaned up on timeout', ex._approvals.size === 0);
    ok('a late answer is ignored', ex.answerApproval(ex.posted[0].id, true) === false);

    // Answering stops the clock
    ex = makeExec();
    p = ex._approve({ title: 'T', detail: 'x' });
    ex.answerApproval(ex.posted[0].id, true);
    ok('answer resolves once', (await p) === 'once');
    await new Promise(r => setTimeout(r, 60));
    ok('no timeout after an answer', !ex.posted.some(m => m.type === 'approvalTimeout'));

    // "Keep waiting" stops the clock for this card only
    ex = makeExec();
    p = ex._approve({ title: 'T', detail: 'y' });
    ok('holdApproval reports a hit', ex.holdApproval(ex.posted[0].id) === true);
    await new Promise(r => setTimeout(r, 60));
    ok('a held card has not timed out', ex._approvals.size === 1);
    ok('a hold retires nothing',
        !ex.posted.some(m => m.type === 'approvalCancel' || m.type === 'approvalTimeout'));
    ex.answerApproval(ex.posted[0].id, false);
    ok('a held card still answers', (await p) === false);
    ok('holding a finished card is refused', ex.holdApproval(ex.posted[0].id) === false);

    // The denial the model reads names the window it actually had
    ex = makeExec();
    ex._approvalTimeoutMs = 2000;
    ok('the denial names the window', /within 2 s/.test(ex._timeoutMessage('deniedByTimeout')),
        ex._timeoutMessage('deniedByTimeout'));

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
