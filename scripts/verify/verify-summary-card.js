// Verifies the panel-sync logic for a compaction summary, using helpers sliced
// out of the real session-store.js and mirroring the order of operations in
// `append`: find the last summary, count the prompts after it, rebuild the panel.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/chat/session-store.js'), 'utf8');
const helpers = new Function(src.slice(src.indexOf('const COMPACT_SUMMARY_MARKER'), src.indexOf('// Auto-generated session titles'))
    + '\nreturn { _countUserPrompts, _trimPanel, _summaryText, _summaryCard, _isSummaryNode };')();

const summaryNode = {
    role: 'user',
    content: '<system-reminder>\n<compact-summary>\n3 messages dropped.\nKey events:\n- did things\n</compact-summary>\nRefer to the latest messages.\n</system-reminder>',
};
if (!helpers._isSummaryNode(summaryNode)) throw new Error('summary node not detected');

// An api tail right after a compaction: anchors first, then the summary, then the tail.
const sanitized = [
    { role: 'user', content: 'anchor: first task' },
    { role: 'assistant', content: 'anchor reply' },
    summaryNode,
    { role: 'user', content: 'prompt after' },
    { role: 'assistant', content: 'a1' },
    { role: 'assistant', content: 'a2' },
    { role: 'user', content: 'prompt after 2' },
];

// Exactly what append() does now.
const lastSummaryIdx = sanitized.findLastIndex(helpers._isSummaryNode);
const summaryText = lastSummaryIdx >= 0 ? helpers._summaryText(sanitized[lastSummaryIdx]) : '';
const keptPrompt = summaryText ? helpers._countUserPrompts(sanitized.slice(lastSummaryIdx + 1)) : helpers._countUserPrompts(sanitized);

console.log('summary text   :', JSON.stringify(summaryText));
console.log('prompts after  :', keptPrompt, '(expect 2 — anchors sit above the summary)');

// The panel before this write: an older card plus five turns.
const panel = [
    { role: 'summary', text: 'older summary', compacted: 10 },
    { role: 'user', text: 'oldp1' }, { role: 'assistant', text: 'r' },
    { role: 'user', text: 'oldp2' }, { role: 'assistant', text: 'r' },
    { role: 'user', text: 'oldp3' }, { role: 'assistant', text: 'r' },
    { role: 'user', text: 'oldp4' }, { role: 'assistant', text: 'r' },
    { role: 'user', text: 'p_after' }, { role: 'assistant', text: 'r' },
];

const panelBefore = panel.length;
const panelTail = (summaryText && keptPrompt === 0)
    ? []
    : helpers._trimPanel(panel, keptPrompt).filter(m => m.role !== 'summary');
const next = [
    ...(summaryText ? [helpers._summaryCard(summaryText, panelBefore - panelTail.length)] : []),
    ...panelTail,
];

console.log('next panel     :', JSON.stringify(next.map(m => m.role + ':' + String(m.text || '').slice(0, 14))));
console.log('old card gone  :', !next.some(m => m.text === 'older summary'));
console.log('fact on card   :', next[0] && next[0].compacted, '(panel entries removed:', panelBefore - panelTail.length, ')');

// A summary node without a body still cuts the panel: the marker is the signal.
const empty = { role: 'user', content: '<system-reminder>\n<compact-summary></compact-summary>\n</system-reminder>' };
const tailAfterEmpty = [
    { role: 'user', content: 'anchor' },
    empty,
    { role: 'user', content: 'prompt after' },
    { role: 'assistant', content: 'a' },
];
const emptyIdx = tailAfterEmpty.findLastIndex(helpers._isSummaryNode);
const emptyText = emptyIdx >= 0 ? helpers._summaryText(tailAfterEmpty[emptyIdx]) : '';
const emptyKept = emptyIdx >= 0 ? helpers._countUserPrompts(tailAfterEmpty.slice(emptyIdx + 1)) : helpers._countUserPrompts(tailAfterEmpty);
const panel2 = [
    { role: 'user', text: 'old1' }, { role: 'assistant', text: 'r' },
    { role: 'user', text: 'recent' }, { role: 'assistant', text: 'r' },
];
const tail2 = (emptyIdx >= 0 ? [helpers._summaryCard(emptyText, panel2.length - helpers._trimPanel(panel2, emptyKept).length)] : [])
    .concat(helpers._trimPanel(panel2, emptyKept).filter(m => m.role !== 'summary'));
console.log('no-body summary: idx', emptyIdx, '| text', JSON.stringify(emptyText), '| prompts after', emptyKept,
    '| panel', JSON.stringify(tail2.map(m => m.role + ':' + String(m.text || '').slice(0, 10))));
