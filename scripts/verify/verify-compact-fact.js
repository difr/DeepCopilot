/* The prompt size the provider reported describes one specific history. After a compaction that
   history no longer exists, and the footer ring reads the stored number on the next window — so the
   reset has to reach the store, not just the in-memory record. */
'use strict';
const path = require('path');
const Module = require('module');
const fs = require('fs');

const STUB = path.join(__dirname, '..', '_vscode-stub.js');
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') return STUB;
    return orig.call(this, request, ...rest);
};

const { SessionStore } = require('../../src/chat/session-store');

let fails = 0;
const ok = (name, cond, extra) => {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + extra));
    if (!cond) fails++;
};

/* One object per key, like a Memento: mutating a record and calling set() is what makes it
   durable, and get() hands back the same object rather than a copy. */
const persisted = new Map();
const gs = {
    get: (k, def) => (persisted.has(k) ? persisted.get(k) : def),
    update: async (k, v) => { persisted.set(k, v); },
};

(async () => {
    const store = new SessionStore(gs, {
        getCurrentWs: () => '/w',
        post: () => {},
        getBusy: () => false,
        onDeleteRun: () => {},
    });

    const sid = await store.ensure('hello');
    const rec = () => (persisted.get('deepseekAgent.sessions') || []).find(s => s.id === sid);

    store.notePromptTokens(sid, 12345, 6000);
    ok('the fact is recorded', rec().lastPromptTokens === 12345);

    await store.append(sid, '', '', '', null, [{ role: 'user', content: 'x' }]);
    ok('append keeps the fact it was given', rec().lastPromptTokens === 12345);

    store.notePromptTokens(sid, 0, 0);
    await store.append(sid, '', '', '', null, [{ role: 'user', content: 'x' }]);
    ok('a reset reaches the store', rec().lastPromptTokens === 0,
        'lastPromptTokens ' + rec().lastPromptTokens);
    ok('the estimate is cleared with it', rec().lastEstTokens === 0);
    ok('the measured scale survives the reset', Number(rec().ctxEstScale) > 0);

    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'chat', 'provider.js'), 'utf8');
    const start = src.indexOf('_handleCompactCommand');
    const end = src.indexOf('_pushCtxUsage() {', start);
    const body = src.slice(start, end);
    const iReset = body.indexOf('notePromptTokens(sid, 0, 0)');
    const iAppend = body.indexOf("append(sid, '', '', '', null, res.messages)");
    ok('the reset comes before the record is written', iReset > 0 && iAppend > iReset,
        `reset at ${iReset}, append at ${iAppend}`);

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
