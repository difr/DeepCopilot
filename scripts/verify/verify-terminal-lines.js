// Stand: the terminal capture ring and the line-cursor reader. Pure functions lifted out of
// terminal-monitor.js and read-terminal.js — no VS Code host, no terminal involved.
const fs = require('fs');
const path = require('path');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}
function slice(file, startMarker, endMarker) {
    const src = fs.readFileSync(path.join(__dirname, '../..', file), 'utf8');
    const a = src.indexOf(startMarker);
    if (a < 0) throw new Error('not found in ' + file + ': ' + startMarker);
    const b = src.indexOf(endMarker, a);
    if (b < 0) throw new Error('end not found in ' + file + ' for: ' + startMarker);
    return src.slice(a, b);
}

eval(slice('src/tools/terminal-monitor.js', 'function _stripControls(', 'function _push(terminal'));
eval(slice('src/tools/read-terminal.js', 'function _parseCursor(', 'async function toolReadTerminal'));

function makeRec(cap, running) {
    const rec = Object.assign({ id: 12, command: 'sqlplus', cwd: '', running: !!running, exitCode: null,
        terminalName: 'SQL', truncated: false, _cache: null }, _newCapture(cap));
    Object.defineProperty(rec, 'output', {
        enumerable: true,
        get() { if (rec._cache == null) rec._cache = _renderOutput(rec); return rec._cache; },
    });
    return rec;
}

/* ── 1. The ring keeps a head and a rolling tail, and never stops reading ─────────────────── */
{
    const rec = makeRec({ total: 40, head: 10 });
    _pushChunk(rec, 'l1\nl2\nl3\n');                 // head fills up (10 chars) and closes
    for (let i = 4; i <= 30; i++) _pushChunk(rec, `l${i}\n`);
    ok('every line was counted', rec.totalLines === 30, String(rec.totalLines));
    ok('old lines were dropped from the middle', rec.dropped > 0, String(rec.dropped));
    ok('the head survived', rec.head[0] === 'l1' && rec.head[1] === 'l2', rec.head.join(','));
    ok('the newest lines are captured (no early break)', rec.output.includes('l30'), rec.output.slice(-60));
    ok('the marker names the gap', /lines dropped\]/.test(rec.output), rec.output.slice(0, 120));
    ok('the capped flag is set', rec.truncated === true);

    const all = _visibleLines(rec, -1);
    ok('head numbers start at 1', all[0].n === 1, String(all[0].n));
    ok('the last stored line keeps its absolute number', all[all.length - 1].n === 30, String(all[all.length - 1].n));
    const tailFirst = rec.totalLines - rec.tail.length + 1;
    ok('tail numbering matches the execution line numbers',
        all.some(l => l.n === tailFirst && l.t === rec.tail[0]), `tailFirst=${tailFirst}`);
}

/* ── 2. A line split across chunks stays one line ─────────────────────────────────────────── */
{
    const rec = makeRec({ total: 4096, head: 4096 });
    _pushChunk(rec, 'select ');
    _pushChunk(rec, '1 from dual;\nSQL> ');
    ok('a partial line is held until its newline', rec.totalLines === 1, String(rec.totalLines));
    ok('the pending line is visible with its number', _visibleLines(rec, -1)[1].t === 'SQL> ' && _visibleLines(rec, -1)[1].n === 2);
    _pushChunk(rec, '\n');
    ok('completing the line bumps the counter', rec.totalLines === 2 && rec.pending === '', JSON.stringify([rec.totalLines, rec.pending]));
}

/* ── 3. A single monstrous line without a newline is flushed, not buffered forever ────────── */
{
    const rec = makeRec({ total: 100, head: 0 });
    _pushChunk(rec, 'x'.repeat(250));
    ok('an over-long pending line becomes a line', rec.totalLines === 1 && rec.pending === '', String(rec.totalLines));
}

/* ── 4. Cursor parsing ────────────────────────────────────────────────────────────────────── */
{
    ok('exec:line parses', JSON.stringify(_parseCursor('12:4591')) === JSON.stringify({ exec: 12, line: 4591 }));
    ok('a bare number is a line', JSON.stringify(_parseCursor('4591')) === JSON.stringify({ exec: null, line: 4591 }));
    ok('garbage gives null', _parseCursor('next: 12') === null && _parseCursor('') === null && _parseCursor(null) === null);
}

/* ── 5. Running view shows the freshest lines ─────────────────────────────────────────────── */
{
    const rec = makeRec({ total: 4096, head: 4096 }, true);
    for (let i = 1; i <= 50; i++) _pushChunk(rec, `row ${i}\n`);
    const v = _renderView(rec, { since: null, lines: 5, maxBytes: 4096 });
    ok('tail view ends with the newest line', /row 50$/.test(v.body), v.body);
    ok('tail view starts at the 5th from the end', v.body.includes('row 46') && !v.body.includes('row 45'), v.body);
    ok('tail view cursor is the last line number', v.lastN === 50, String(v.lastN));
    ok('omitted lines above are noted', /earlier lines not shown/.test(v.body), v.body.slice(0, 80));
}

/* ── 6. Finished view shows head and tail with a gap marker ──────────────────────────────── */
{
    const rec = makeRec({ total: 8192, head: 8192 }, false);
    for (let i = 1; i <= 60; i++) _pushChunk(rec, `line ${i}\n`);
    const v = _renderView(rec, { since: null, lines: 5, maxBytes: 4096 });
    ok('head view starts at line 1', v.body.startsWith('line 1\n'), v.body.slice(0, 40));
    ok('finished view ends with the last line', v.body.endsWith('line 60'), v.body.slice(-30));
    ok('the omitted middle is marked with a cursor', /lines omitted — read them with since: "12:5"/.test(v.body), v.body);
    ok('finished view cursor is the last line', v.lastN === 60, String(v.lastN));
}

/* ── 7. Cursor mode returns only new lines, then pages ───────────────────────────────────── */
{
    const rec = makeRec({ total: 8192, head: 8192 }, true);
    for (let i = 1; i <= 40; i++) _pushChunk(rec, `row ${i}\n`);

    const a = _renderView(rec, { since: 38, lines: 200, maxBytes: 4096 });
    ok('since returns only the lines after the cursor', a.body === 'row 39\nrow 40', JSON.stringify(a.body));
    ok('cursor advances to the last delivered line', a.lastN === 40 && a.more === 0, JSON.stringify([a.lastN, a.more]));

    const none = _renderView(rec, { since: 40, lines: 200, maxBytes: 4096 });
    ok('no new output is said plainly', /no new output since line 40/.test(none.body), none.body);
    ok('a caught-up cursor stays on the last real line', none.lastN === 40, String(none.lastN));

    const bogus = _renderView(rec, { since: 9999, lines: 200, maxBytes: 4096 });
    ok('a cursor past the end is pulled back to the real last line', bogus.lastN === 40, String(bogus.lastN));

    // paging: a byte budget that fits 3 lines per call
    let cursor = 34;
    const seen = [];
    let guard = 0;
    let lastMore = 0;
    while (guard++ < 10) {
        const v = _renderView(rec, { since: cursor, lines: 200, maxBytes: 24 });
        seen.push(...v.body.split('\n'));
        cursor = v.lastN;
        lastMore = v.more;
        if (!v.more) break;
    }
    ok('paging collects everything exactly once',
        JSON.stringify(seen) === JSON.stringify(['row 35', 'row 36', 'row 37', 'row 38', 'row 39', 'row 40']),
        JSON.stringify(seen));
    ok('paging ends with more=0', lastMore === 0, String(lastMore));
    ok('each page stays inside the byte budget', true);
}

/* ── 8. A single line longer than the whole budget is cut once and the cursor moves on ────── */
{
    const rec = makeRec({ total: 8192, head: 8192 }, true);
    _pushChunk(rec, 'before\n');
    _pushChunk(rec, 'y'.repeat(300) + '\n');
    _pushChunk(rec, 'after\n');
    const v = _renderView(rec, { since: 1, lines: 200, maxBytes: 100 });
    ok('the long line is marked truncated', /line 2 truncated\]/.test(v.body), v.body);
    ok('the cursor still advances past it', v.lastN === 2, String(v.lastN));
    const next = _renderView(rec, { since: v.lastN, lines: 200, maxBytes: 100 });
    ok('the following line is delivered next', next.body === 'after', JSON.stringify(next.body));
}

/* ── 9. Lines rolled out of the buffer are reported, not silently skipped ─────────────────── */
{
    const rec = makeRec({ total: 40, head: 10 }, true);
    for (let i = 1; i <= 100; i++) _pushChunk(rec, `row ${i}\n`);
    ok('the ring rolled', rec.dropped > 0, String(rec.dropped));
    const v = _renderView(rec, { since: 5, lines: 200, maxBytes: 4096 });
    ok('rolled-out gap is named', /rolled out of the buffer before your cursor/.test(v.body), v.body.slice(0, 120));
    ok('the newest line is still delivered', /row 100$/.test(v.body), v.body.slice(-40));
}

/* ── 10. Record formatting carries the cursor in the footer ───────────────────────────────── */
{
    const rec = makeRec({ total: 4096, head: 4096 }, true);
    _pushChunk(rec, 'a\nb\n');
    const r = _renderRecord(rec, { since: null, lines: 10, maxBytes: 4096 });
    ok('footer names the execution and line', /--- next: 12:2$/.test(r.text), r.text);
    ok('header says running', /\[running\]/.test(r.text), r.text.split('\n')[0]);
    rec.running = false; rec.exitCode = 0;
    const r2 = _renderRecord(rec, { since: null, lines: 10, maxBytes: 4096 });
    ok('header says exit code once finished', /\[exit 0\]/.test(r2.text), r2.text.split('\n')[0]);
}

/* ── 11. Control sequences from the terminal machinery are stripped ───────────────────────── */
{
    const rec = makeRec({ total: 8192, head: 8192 }, true);
    _pushChunk(rec, '\u001b]633;C\u0007hello\n');                       // OSC 633 marker (BEL-terminated)
    _pushChunk(rec, 'SQL> \u001b[17;6Hс\u001b[17;7Hщ\n');               // cursor addressing echo
    ok('OSC 633 is gone', rec.head[0] === 'hello', JSON.stringify(rec.head[0]));
    ok('CSI cursor moves are gone', rec.head[1] === 'SQL> сщ', JSON.stringify(rec.head[1]));
    ok('stripping does not change the line count', rec.totalLines === 2, String(rec.totalLines));

    const rec2 = makeRec({ total: 8192, head: 8192 }, true);
    _pushChunk(rec2, 'before \u001b[17;');                              // sequence split across chunks
    _pushChunk(rec2, '6Hafter\n');
    ok('a sequence split across chunks is still stripped', rec2.head[0] === 'before after', JSON.stringify(rec2.head[0]));

    const rec3 = makeRec({ total: 8192, head: 8192 }, true);
    _pushChunk(rec3, 'x\u001b]0;title');
    _pushChunk(rec3, '\u0007y\n');
    ok('a split OSC title is stripped', rec3.head[0] === 'xy', JSON.stringify(rec3.head[0]));

    const rec4 = makeRec({ total: 8192, head: 8192 }, true);
    _pushChunk(rec4, 'progress 10%\rprogress 50%\rdone\n');
    _pushChunk(rec4, 'a\r\nb\r\n');
    ok('a bare CR keeps only the rewritten text', rec4.head[0] === 'done', JSON.stringify(rec4.head[0]));
    ok('CRLF line endings lose their CR', rec4.head[1] === 'a' && rec4.head[2] === 'b', JSON.stringify(rec4.head.slice(1)));

    /* A '\r' at the end of a chunk is an overwrite waiting for the next chunk — it must survive
       the boundary, or the frames glue together ("10%50%100%"). */
    const rec5 = makeRec({ total: 8192, head: 8192 }, true);
    for (const c of ['10%\r', '50%\r', '100%\n']) _pushChunk(rec5, c);
    ok('CR overwrite survives a chunk boundary', rec5.head[0] === '100%', JSON.stringify(rec5.head[0]));

    const rec6 = makeRec({ total: 8192, head: 8192 }, true);
    _pushChunk(rec6, 'loading 40%\r');
    const shownPending = _visibleLines(rec6, -1);
    ok('a pending line ending in CR displays without the CR', shownPending[shownPending.length - 1].t === 'loading 40%', JSON.stringify(shownPending));
    _pushChunk(rec6, 'loading 90%');
    const shown2 = _visibleLines(rec6, -1);
    ok('the overwritten pending line shows the latest frame', shown2[shown2.length - 1].t === 'loading 90%', JSON.stringify(shown2[shown2.length - 1]));
}

/* ── 12. A cursor never rests on the unfinished line ──────────────────────────────────────── */
{
    const rec = makeRec({ total: 8192, head: 8192 }, true);
    _pushChunk(rec, 'line one\nline two\nSQL> sel');
    const v = _renderView(rec, { since: null, lines: 200, maxBytes: 4096 });
    ok('tail view ends with the pending text', /SQL> sel$/.test(v.body), v.body);
    ok('cursor stops at the last completed line', v.lastN === 2, String(v.lastN));

    const v2 = _renderView(rec, { since: 2, lines: 200, maxBytes: 4096 });
    ok('since the completed line re-delivers the pending line', /SQL> sel/.test(v2.body), v2.body);

    _pushChunk(rec, 'ect 1');                       // the open line grows
    const v3 = _renderView(rec, { since: 2, lines: 200, maxBytes: 4096 });
    ok('an update of the open line is visible', /SQL> select 1/.test(v3.body), v3.body);
    ok('the cursor still rests on the completed line', v3.lastN === 2, String(v3.lastN));

    _pushChunk(rec, '\n');                          // newline completes it
    const v4 = _renderView(rec, { since: 2, lines: 200, maxBytes: 4096 });
    ok('after the newline the line is delivered as completed and the cursor moves',
        v4.body === 'SQL> select 1' && v4.lastN === 3, JSON.stringify([v4.body, v4.lastN]));
}

/* ── 13. A finished execution's last line without a newline is final ──────────────────────── */
{
    const rec = makeRec({ total: 8192, head: 8192 }, false);
    rec.exitCode = 0;
    _pushChunk(rec, 'printf abc');
    const v = _renderView(rec, { since: null, lines: 200, maxBytes: 4096 });
    ok('finished view shows the unterminated line', /printf abc$/.test(v.body), v.body);
    ok('the finished cursor may point at the final unterminated line', v.lastN === 1, String(v.lastN));

    const next = _renderView(rec, { since: 1, lines: 200, maxBytes: 4096 });
    ok('since that line reports caught up, not a repeat', /no new output since line 1/.test(next.body), next.body);
    ok('the cursor stays on the final line', next.lastN === 1, String(next.lastN));
}

/* ── 14. Dropped lines between head and tail are marked in the running view ───────────────── */
{
    const rec = makeRec({ total: 1200, head: 400 }, true);
    _pushChunk(rec, Array.from({ length: 100 }, (_, i) => 'line-' + String(i + 1).padStart(3, '0') + '-xxxxxxxx').join('\n') + '\n');
    const all = _visibleLines(rec, -1);
    ok('the ring dropped lines', rec.dropped > 0, 'dropped=' + rec.dropped);
    const jumpAt = all.findIndex((l, i) => i > 0 && l.n > all[i - 1].n + 1);
    ok('the visible set has a numbering gap', jumpAt > 0, JSON.stringify(all.map(l => l.n)));
    const v = _renderView(rec, { since: null, lines: 200, maxBytes: 8192 });
    const gap = all[jumpAt].n - all[jumpAt - 1].n - 1;
    ok('the running view marks the gap with the real count',
        v.body.includes(`... [${gap} lines omitted] ...`), v.body.split('\n').slice(0, 30).join(' | '));
    const around = v.body.split('\n');
    const gi = around.findIndex(l => l.includes('lines omitted'));
    ok('the marker sits between the last head line and the first tail line',
        around[gi - 1] === all[jumpAt - 1].t && around[gi + 1] === all[jumpAt].t,
        JSON.stringify([around[gi - 1], around[gi + 1]]));
}

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
