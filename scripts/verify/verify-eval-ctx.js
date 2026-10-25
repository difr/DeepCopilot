// Checks evalCtxExpected straight out of agent-loop.js: pair present, pair
// missing (the shadowing hazard), and a history that shrank after an edit.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/chat/agent-loop.js'), 'utf8');
const from = src.indexOf('let estTokens = 0, ctxExpected = 0;');
const to   = src.indexOf('evalCtxExpected();', from);
const code = src.slice(from, to);

const run = (lastCtx, lastEst, estScale, messages) => new Function(
    'estimateMessagesTokens', 'sysPrompt', 'run', 'tokCtx',
    '_lastCtxTokens', '_lastEstTokens', 'estScale',
    code + '\nreturn { r: () => { evalCtxExpected(); return { estTokens, ctxExpected }; } };',
)(
    require('../../src/chat/compact').estimateMessagesTokens,
    'SYS',
    { messages },
    { provider: 'deepseek', model: 'deepseek-flash' },
    lastCtx, lastEst, estScale,
).r();

const mk = (n, len) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i + ' ' + 'x'.repeat(len) }));

// A: a reported pair exists -> fact + growth * ratio
const msgsA = mk(40, 400);
const a = run(100000, 40000, 2.5, msgsA);
console.log('pair present  : est', a.estTokens, '-> ctxExpected', a.ctxExpected,
    '| expected', Math.round(100000 + Math.max(0, a.estTokens - 40000) * 2.5));

// B: no pair (first turn, or the turn after a compaction) -> estimate * estScale
const msgsB = mk(40, 400);
const b = run(0, 0, 2.8, msgsB);
console.log('no pair       : est', b.estTokens, '-> ctxExpected', b.ctxExpected,
    '| expected', Math.round(b.estTokens * 2.8), '| NaN?', Number.isNaN(b.ctxExpected));

// C: the history shrank (a user message was edited) -> floor keeps the fact
const msgsC = mk(4, 10);
const c = run(100000, 50000, 2.5, msgsC);
console.log('history shrank: est', c.estTokens, '-> ctxExpected', c.ctxExpected, '(expect 100000, the known fact)');
