// Stand: the <handoff> marker. It carries a discussion summary to the peer session, so the
// two things that matter are that its tags never reach the transcript and that a block split
// across stream deltas is still recognised. Pure functions — no vscode, no store.
const { HandoffGate, parseHandoffBlock, brokenHandoffAsCode } = require('../../src/chat/handoff-block');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}

function run(parts) {
    const g = new HandoffGate();
    let visible = '';
    for (const p of parts) visible += g.push(p);
    const tail = g.finish();
    return { visible: visible + tail.rest, block: tail.block };
}

/* ── 1. Plain text is untouched ─────────────────────────────────────────────────────────── */
{
    const r = run(['Просто ответ без блока.']);
    ok('plain text survives', r.visible === 'Просто ответ без блока.', JSON.stringify(r.visible));
    ok('no block captured', r.block === '');
}

/* ── 2. A block is hidden from the transcript and parsed ────────────────────────────────── */
{
    const r = run(['Ответ.\n<handoff to="b" subject="postList">\n- проверено: x\n- остаётся: y\n</handoff>']);
    ok('tags never reach the transcript', r.visible === 'Ответ.\n', JSON.stringify(r.visible));
    const h = parseHandoffBlock(r.block);
    ok('attributes parsed', !!h && h.to === 'b' && h.subject === 'postList', JSON.stringify(h));
    ok('body parsed', !!h && h.text.startsWith('- проверено: x'), h && h.text);
}

/* ── 3. A block split across deltas is still one block ──────────────────────────────────── */
{
    const r = run(['Ответ.\n<hand', 'off to="a" subject="s">', '\n- a\n</han', 'doff>']);
    ok('split marker is recognised', r.visible === 'Ответ.\n', JSON.stringify(r.visible));
    const h = parseHandoffBlock(r.block);
    ok('split marker parses', !!h && h.to === 'a' && h.text === '- a', JSON.stringify(h));
}

/* ── 4. An example inside a code fence stays text ───────────────────────────────────────── */
{
    const src = 'Пример:\n```\n<handoff to="b">\n- x\n</handoff>\n```\nконец';
    const r = run([src]);
    ok('fenced marker is not extracted', r.block === '' && r.visible === src, JSON.stringify(r.visible).slice(0, 120));
}

/* ── 4b. The fence may start in an earlier delta than the marker ────────────────────────── */
{
    const r = run(['Пример:\n```js\nconst x = 1;\n', '<handoff to="b">\n- x\n</handoff>\n```\nконец']);
    ok('fence opened before the marker still wins', r.block === '', JSON.stringify(r.block));
    ok('the example survives whole', r.visible.includes('- x') && r.visible.includes('```\nконец'), JSON.stringify(r.visible).slice(0, 160));
}

/* ── 4c. Tilde fences and fences indented by up to three spaces count too ──────────────── */
{
    const t = '~~~\n<handoff to="b">\n- x\n</handoff>\n~~~';
    const i = '   ```\n<handoff to="b">\n- x\n</handoff>\n   ```';
    ok('tilde fence hides the marker', run([t]).block === '');
    ok('indented fence hides the marker', run([i]).block === '');
}

/* ── 4d. A fence that closes before the marker does not hide it ─────────────────────────── */
{
    const r = run(['```\ncode\n```\n<handoff to="b">\n- x\n</handoff>']);
    ok('closed fence releases the marker', !!parseHandoffBlock(r.block), JSON.stringify(r.block));
}

/* ── 5. An inline mention is text, not a block ──────────────────────────────────────────── */
{
    const src = 'Он пишет <handoff to="b"> посреди строки и это просто текст.';
    const r = run([src]);
    ok('inline mention stays text', r.block === '' && r.visible === src, JSON.stringify(r.visible));
}

/* ── 5b. The same mention split across deltas is still text ─────────────────────────────── */
{
    // The first delta is released mid-line, so the next chunk also starts mid-line: a marker at
    // position 0 of that chunk is not at the start of a line. Reading `idx === 0` as a line start
    // turned this mention into a real summary and cut it out of the transcript.
    const parts = ['Он пишет ', '<handoff to="b">\n- checked: x\n</handoff>'];
    const r = run(parts);
    ok('an inline mention split across deltas stays text',
        r.block === '' && r.visible === parts.join(''), JSON.stringify(r.block || r.visible));
}

/* ── 6. Text after the block is kept ────────────────────────────────────────────────────── */
{
    const r = run(['До.\n<handoff to="b">\n- x\n</handoff>\nПосле.']);
    ok('text before and after survives', r.visible === 'До.\n\nПосле.', JSON.stringify(r.visible));
}

/* ── 7. An unclosed block is broken: kept out of the transcript, but not a summary ─────── */
{
    const r = run(['Ответ.\n<handoff to="b">\n- без закрывающего тега']);
    const h = parseHandoffBlock(r.block);
    ok('unclosed block is not a hand-off', h === null, JSON.stringify(h));
    ok('unclosed block leaves the answer visible', r.visible === 'Ответ.\n', JSON.stringify(r.visible));
    ok('unclosed block survives as code', brokenHandoffAsCode(r.block).includes('без закрывающего'));
}

/* ── 8. Empty body is not a hand-off ────────────────────────────────────────────────────── */
{
    const h = parseHandoffBlock('<handoff to="b" subject="s">\n   \n</handoff>');
    ok('empty body parses to null', h === null, JSON.stringify(h));
}

/* ── 9. A broken block stays readable, without its tags ─────────────────────────────────── */
{
    const code = brokenHandoffAsCode('<handoff to="b">\n- важное\n</handoff>');
    ok('broken block keeps the body', code === '```\n- важное\n```', JSON.stringify(code));
}

/* ── 10. Two blocks: only the first is taken, the rest is text ──────────────────────────── */
{
    const r = run(['<handoff to="b">\n- один\n</handoff>\nтекст\n<handoff to="a">\n- два\n</handoff>']);
    const h = parseHandoffBlock(r.block);
    ok('the first block wins', !!h && h.text === '- один', JSON.stringify(h));
    ok('the second one stays in the transcript', r.visible.includes('- два'), JSON.stringify(r.visible));
}

/* ── 4e. A long line streams: only the start of a line is held ──────────────────────────── */
{
    const g = new HandoffGate();
    let seen = '';
    for (const ch of 'Абзац без переводов строк, который пишется одним куском.') seen += g.push(ch);
    ok('a long paragraph is released while it streams', seen.length > 30, JSON.stringify(seen.slice(0, 60)));
    ok('nothing is lost at the end', seen + g.finish().rest === 'Абзац без переводов строк, который пишется одним куском.');
}

/* ── 4f. A backtick that may still open a fence is held until it resolves ───────────────── */
{
    const g = new HandoffGate();
    ok('a lone backtick waits', g.push('`') === '');
    ok('it resolves into text', g.push('ok\n').includes('`ok'));
}

/* ── 4g. Inline backticks at the start of a delta are not a fence ──────────────────────── */
{
    const g = new HandoffGate();
    let vis = g.push('Фраза заканчивается так:');
    vis += g.push('``` и это инлайн\n');
    vis += g.push('<handoff to="b">\n- x\n</handoff>');
    const tail = g.finish();
    ok('a mid-line run of backticks does not open a fence', !!parseHandoffBlock(tail.block), JSON.stringify(tail.block));
}

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
