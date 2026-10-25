// What a budget overflow does now: drop and summarise straight away, or trim only when
// there is nothing to drop.
const path = require('path');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const PROVIDER_DIR = path.join(__dirname, '..', '..', 'src', 'providers');
const { initRegistry } = require(path.join(__dirname, '..', '..', 'src', 'providers'));
initRegistry([PROVIDER_DIR]);

const { autoCompactIfNeeded, estimateMessagesTokens } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'compact'));

const tokCtx = { provider: 'deepseek', model: 'deepseek-flash' };
const cfg = { provider: 'deepseek', model: 'deepseek-flash', noSummary: true };

let failures = 0;
const ok = (name, cond, extra) => {
    console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? '  (' + extra + ')' : ''));
    if (!cond) failures++;
};

// A long history of tool output, the shape that used to be trimmed before the drop.
function long() {
    const out = [];
    for (let i = 0; i < 60; i++) {
        out.push({ role: 'assistant', content: 'call ' + i, tool_calls: [{ id: 'c' + i, function: { name: 'run_shell' } }] });
        out.push({ role: 'tool', tool_call_id: 'c' + i, content: 'out ' + i + ' ' + 'x'.repeat(4000) });
    }
    return out;
}

// A short history that cannot be dropped at all.
function short() {
    const out = [{ role: 'user', content: 'one ' + 'y'.repeat(200000) }];
    return out;
}

(async () => {
    const msgs = long();
    const est = estimateMessagesTokens(msgs, tokCtx);
    const res = await autoCompactIfNeeded(msgs, Math.round(est * 0.4), 20, cfg, 0);
    console.log('long history: est', est, '-> after', estimateMessagesTokens(res.messages, tokCtx));
    ok('messages were dropped', res.dropped > 0, res.dropped);
    ok('nothing was trimmed on the way', (res.bodiesTruncated || 0) === 0, res.bodiesTruncated || 0);
    ok('it reported a compaction', res.compacted === true);

    const shortMsgs = short();
    const est2 = estimateMessagesTokens(shortMsgs, tokCtx);
    const res2 = await autoCompactIfNeeded(shortMsgs, Math.round(est2 * 0.3), 20, cfg, 0);
    console.log('short history: est', est2, '-> after', estimateMessagesTokens(res2.messages, tokCtx));
    ok('a short history is still trimmed', (res2.bodiesTruncated || 0) > 0, res2.bodiesTruncated || 0);
    ok('and nothing is dropped there', res2.dropped === 0);

    console.log(failures ? `\n${failures} FAIL` : '\nno FAIL');
    process.exit(failures ? 1 : 0);
})();
