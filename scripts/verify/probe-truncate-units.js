// Probe: does the body-truncate fallback see the same units the budget is expressed in?
// autoCompactIfNeeded scales its own measurement by actualTokens/heuristic, but
// _bodyTruncateUntilFits measures with the raw heuristic. If the two disagree, the fallback
// believes it already fits and never shrinks the oversized message.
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

const { autoCompactIfNeeded } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'compact'));
const { estimateMessagesTokens } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'compact'));

const tokCtx = { provider: 'deepseek', model: 'deepseek-flash' };

// One oversized pasted payload in a user turn, plus a couple of small turns. Short enough
// that head-drop cannot help: the ladder (step 3) is the only path that can shrink it.
const big = 'x'.repeat(120000);
const msgs = [
    { role: 'user', content: 'task: ' + big },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'current question' },
];

const heuristic = estimateMessagesTokens(msgs, tokCtx);
console.log('heuristic tokens      :', heuristic);
console.log('provider-ish (x2)     :', heuristic * 2, '  <- what the provider would report');

(async () => {
for (const [label, actualTokens] of [['no fact (manual path)', 0], ['fact reported (auto path)', heuristic * 2]]) {
    for (const [bLabel, budget] of [['under', Math.round(heuristic * 0.9)], ['between heuristic and fact', Math.round(heuristic * 1.5)]]) {
        const res = await autoCompactIfNeeded(msgs, budget, 4, { provider: 'deepseek', model: 'deepseek-flash', noSummary: true }, actualTokens);
        const body = String(res.messages[0].content || '');
        console.log(`\n${label} | budget=${budget} (${bLabel})`);
        console.log('  compacted :', res.compacted, '| truncated:', res.truncated, '| bodies:', res.bodiesTruncated || 0);
        console.log('  first message length:', body.length, body.length < big.length ? '(shrunk)' : '(UNTOUCHED)');
    }
}
})();
