'use strict';

// Stand for the <ask> panel: parsing, the streaming gate, and the text helpers.
const assert = require('assert');
const {
    AskGate, parseAskBlock, brokenBlockAsCode, MAX_QUESTIONS,
} = require('../../src/chat/ask-block');

let pass = 0;
const ok = (name, fn) => {
    try { fn(); pass++; console.log('ok   ' + name); }
    catch (e) { console.log('FAIL ' + name + ' — ' + e.message); process.exitCode = 1; }
};

const GOOD = '<ask>[{"id":"q1","question":"What to check?","type":"single","options":["Cache","Turns"]},' +
    '{"id":"q2","question":"Which cases?","type":"multi","options":["Reload","Model switch"]},' +
    '{"id":"q3","question":"Any limit?","type":"text"}]</ask>';

ok('parses a well-formed block', () => {
    const qs = parseAskBlock(GOOD);
    assert.strictEqual(qs.length, 3);
    assert.strictEqual(qs[0].type, 'single');
    assert.deepStrictEqual(qs[0].options, ['Cache', 'Turns']);
    assert.strictEqual(qs[1].type, 'multi');
    assert.strictEqual(qs[2].type, 'text');
    assert.deepStrictEqual(qs[2].options, []);
});

ok('returns null for broken JSON', () => {
    assert.strictEqual(parseAskBlock('<ask>[{"question": "broken</ask>'), null);
});

ok('returns null when the payload is not an array', () => {
    assert.strictEqual(parseAskBlock('<ask>{"question":"x"}</ask>'), null);
});

ok('a choice question without options degrades to free text', () => {
    const qs = parseAskBlock('<ask>[{"question":"Why?","type":"single","options":[]}]</ask>');
    assert.strictEqual(qs.length, 1);
    assert.strictEqual(qs[0].type, 'text');
});

ok('drops entries without a question and caps the list', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: 'q' + i, question: 'Q' + i, type: 'text' }));
    many.splice(1, 0, { id: 'broken' }, { question: '   ' });
    const qs = parseAskBlock('<ask>' + JSON.stringify(many) + '</ask>');
    assert.strictEqual(qs.length, MAX_QUESTIONS);
    assert.strictEqual(qs[0].question, 'Q0');
});

ok('accepts the closed block without its closing tag', () => {
    const qs = parseAskBlock('<ask>[{"question":"Hi","type":"text"}]');
    assert.strictEqual(qs.length, 1);
});

ok('duplicate ids from the model cannot collide', () => {
    const qs = parseAskBlock('<ask>[{"id":"x","question":"A","type":"text"},' +
        '{"id":"x","question":"B","type":"text"},{"id":"q1","question":"C","type":"text"}]</ask>');
    assert.deepStrictEqual(qs.map(q => q.id), ['q1', 'q2', 'q3']);
});

ok('an <ask> inside inline code stays text', () => {
    const g = new AskGate();
    const shown = g.push('The marker `<ask>` lives in the prompt, same as `</ask>`.\n\nGood.');
    const end = g.finish();
    assert.strictEqual((shown + end.rest).trim(),
        'The marker `<ask>` lives in the prompt, same as `</ask>`.\n\nGood.');
    assert.strictEqual(end.block, '', 'no panel was cut out of prose');
});

ok('an <ask> inside a fenced code block stays text', () => {
    const g = new AskGate();
    const sample = 'Example:\n```json\n<ask>[{"question":"Q"}]</ask>\n```\nDone.';
    const shown = g.push(sample);
    const end = g.finish();
    assert.strictEqual((shown + end.rest), sample, 'the fenced example is untouched');
    assert.strictEqual(end.block, '');
});

ok('gate hides the marker split across deltas', () => {
    const g = new AskGate();
    let shown = '';
    shown += g.push('Done.\n<as');
    shown += g.push('k>[{"question":"What next?","type":"text"}]</ask>');
    const end = g.finish();
    assert.ok(!shown.includes('<as'), 'no partial marker leaks');
    assert.strictEqual(shown.trim(), 'Done.');
    assert.ok(end.block.startsWith('<ask>'), 'raw block is kept for parsing');
    assert.strictEqual(parseAskBlock(end.block)[0].question, 'What next?');
});

ok('gate passes plain text through and flushes the tail at the end', () => {
    const g = new AskGate();
    let shown = g.push('All good');
    shown += g.push(', done.');
    const end = g.finish();
    assert.strictEqual((shown + end.rest).trim(), 'All good, done.');
    assert.strictEqual(end.block, '');
});

ok('gate keeps text that follows a closed block', () => {
    const g = new AskGate();
    const shown = g.push('Hi\n<ask>[{"question":"Q","type":"text"}]</ask> tail');
    const end = g.finish();
    assert.strictEqual(shown.replace(/\s+/g, ' ').trim(), 'Hi tail', 'text after the block is shown, the block is not');
    assert.ok(!end.block.includes('tail'), 'the raw block stops at the closing tag');
    assert.strictEqual(end.rest, '');
});

ok('broken block becomes a json code fence', () => {
    const out = brokenBlockAsCode('<ask>[{"question":"Q"</ask>');
    assert.ok(out.startsWith('```json'));
    assert.ok(out.includes('[{"question":"Q"'));
    assert.ok(!out.includes('<ask>'));
});

console.log(pass + ' checks, ' + (process.exitCode ? 'FAIL' : 'no FAIL'));
