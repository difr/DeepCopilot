// The expected-size calculation moved out of the loop and into context-meter.js, so this checks
// the meter itself rather than slicing evalCtxExpected out of agent-loop.
const path = require('path');
const { measure, expectedTokens } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'context-meter.js'));

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : ' FAIL ') + name + (cond || !extra ? '' : '\n       ' + extra));
    if (!cond) fails++;
}

const mk = (n, len) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i + ' ' + 'x'.repeat(len) }));
const estimate = (messages) => messages.reduce((n, m) => n + Math.ceil(String(m.content || '').length / 4), 0);

/* A. A reported pair exists: the fact anchors the number and only the growth is repriced. */
const histA = mk(40, 400);
const estA = estimate([{ role: 'system', content: 'SYS' }, ...histA]);
const a = measure({ estimate, systemPrompt: 'SYS', history: histA, tokensCtx: {}, lastFact: 100000, lastEst: 40000 });
ok('the fact anchors the number', a.used === 100000 + Math.round(Math.max(0, estA - 40000) * (100000 / 40000)), `${a.used} vs ${estA}`);
ok('and the source is the sample', a.source === 'sample', a.source);

/* B. No pair yet (first turn, or the turn right after a compaction): the smoothed ratio rules. */
const histB = mk(40, 400);
const b = measure({ estimate, systemPrompt: 'SYS', history: histB, tokensCtx: {}, lastFact: 0, lastEst: 0, scale: 2.8 });
ok('no fact falls back to the scale', b.used === Math.round(b.estTokens * 2.8), `${b.used} vs ${b.estTokens}`);
ok('and the source says estimate', b.source === 'estimate', b.source);

/* C. The history shrank (a user message was edited): the known fact is a floor, not a target. */
const c = measure({ estimate, systemPrompt: 'SYS', history: mk(4, 10), tokensCtx: {}, lastFact: 100000, lastEst: 50000 });
ok('a shrunken history never drops below the fact', c.used === 100000, String(c.used));

/* D. A scale below one would hide growth, so it is clamped. */
ok('a degenerate scale cannot shrink the estimate', expectedTokens(1000, 0, 0, 0.2) === 1000);

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
