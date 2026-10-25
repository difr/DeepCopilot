// Verifies the count-budget path and the panel trim against the real code:
// helpers are sliced out of session-store.js, and the compaction runs through
// the actual autoCompactIfNeeded.
const fs   = require('fs');
const path = require('path');

const { estimateMessagesTokens, autoCompactIfNeeded } = require('../../src/chat/compact');
const { clampScale, smoothScale } = require('../../src/chat/token-scale');

const storeSrc = fs.readFileSync(path.join(__dirname, '../../src/chat/session-store.js'), 'utf8');

const helpersFrom = storeSrc.indexOf('const COMPACT_SUMMARY_MARKER');
const helpersTo   = storeSrc.indexOf('class SessionStore');
const helpers = new Function(storeSrc.slice(helpersFrom, helpersTo)
    + '\nreturn { _countUserPrompts, _trimPanel, _isSummaryNode, _isInternalReminder };')();

const estFrom = storeSrc.indexOf('    estScale(sid) {');
const estTo   = storeSrc.indexOf('\n    }', estFrom) + 6;
const estHost = new Function('clampScale', 'return {' + storeSrc.slice(estFrom, estTo) + '};')(clampScale);

console.log('— panel follows the api cut —');
const apiTail = [
    { role: 'user', content: '<compact-summary>dropped history</compact-summary>' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: '<system-reminder>nudge</system-reminder>' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'real 1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'real 2' },
    { role: 'assistant', content: 'a2' },
];
const kept = helpers._countUserPrompts(apiTail);
const panel = [];
for (let i = 1; i <= 5; i++) { panel.push({ role: 'user', text: 'p' + i }); panel.push({ role: 'assistant', text: 'a' + i }); }
console.log('kept prompts in tail:', kept, '(expect 2: summary and reminder do not count)');
console.log('panel after trim   :', helpers._trimPanel(panel, kept).map(m => m.text).join(','), '(expect p4,a4,p5,a5)');
console.log('panel shorter than tail:', helpers._trimPanel([{ role: 'user', text: 'only' }], 5).length, '(expect 1, nothing to cut)');

console.log('\n— estScale —');
const rec = { id: 's1', lastPromptTokens: 281000, lastEstTokens: 129000 };
const withRec = (r) => ({ all: () => (r ? [r] : []) });
console.log('from the raw pair :', estHost.estScale.call(withRec(rec), 's1').toFixed(3), '(expect 2.178)');
rec.ctxEstScale = 2.18;
console.log('prefers the EMA   :', estHost.estScale.call(withRec(rec), 's1'), '(expect 2.18)');
console.log('unknown session   :', estHost.estScale.call(withRec(null), 's1'), '(expect 1)');

(async () => {
    console.log('\n— count-budget, end to end —');
    const KEEP = 30, MAX = 100;
    const msgs = [];
    for (let i = 0; i < MAX + 20; i++) {
        msgs.push({ role: i % 2 ? 'assistant' : 'user', content: 'msg ' + i + ' ' + 'x'.repeat(40) });
    }
    const tokCtx = { provider: 'deepseek', model: 'deepseek-flash' };
    const scale  = 2.8; // stand-in for the session's estScale
    const sys    = { role: 'system', content: 'S'.repeat(20000) };

    const ctxExpected = Math.round(estimateMessagesTokens([sys, ...msgs], tokCtx) * scale);
    const tailTok     = estimateMessagesTokens(msgs.slice(-KEEP), tokCtx) * scale;
    const share       = Math.floor(ctxExpected * (KEEP / MAX));
    const countBudget = Math.max(share, Math.ceil(tailTok * 1.05));
    const actual      = Math.round(estimateMessagesTokens(msgs, tokCtx) * scale);

    console.log('messages:', msgs.length, '| ctxExpected:', ctxExpected);
    console.log('ratio share:', share, '| tail floor:', Math.ceil(tailTok * 1.05), '-> countBudget:', countBudget);

    const sized = await autoCompactIfNeeded(msgs, countBudget, KEEP, null, actual);
    console.log('count-only fire ->', JSON.stringify({ compacted: sized.compacted, after: sized.messages ? sized.messages.length : null }), `(expect ~${KEEP} + anchors)`);

    const idle = await autoCompactIfNeeded(msgs, 700000, KEEP, null, actual);
    console.log('same array, plain 700K budget ->', JSON.stringify({ compacted: idle.compacted }), '(the old behaviour: no-op)');
})();
