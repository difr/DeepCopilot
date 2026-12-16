// Stand: stripAnsi in the webview. Windows output is CRLF — the old implementation split each
// line at '\r' and kept the last segment, which for "text\r" is the empty string, so every
// CRLF line vanished from run_shell and read_terminal cards.
const fs = require('fs');
const path = require('path');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}

const src = fs.readFileSync(path.join(__dirname, '../../media/chat.js'), 'utf8');
const a = src.indexOf('  function stripAnsi(s) {');
if (a < 0) throw new Error('stripAnsi not found');
const b = src.indexOf('\n  }\n', a) + 4;
eval(src.slice(a, b));

/* ── 1. CRLF lines are preserved ──────────────────────────────────────────────────────────── */
{
    const out = stripAnsi('SQL*Plus: Release 11.2.0.4.0\r\nCopyright (c) 1982, 2013\r\n\r\nSQL> ');
    ok('CRLF lines survive', out === 'SQL*Plus: Release 11.2.0.4.0\nCopyright (c) 1982, 2013\n\nSQL>', JSON.stringify(out));
    ok('no empty-line collapse beyond two', !/\r/.test(out), JSON.stringify(out));
}

/* ── 2. A bare CR still collapses an overwritten progress bar ─────────────────────────────── */
{
    ok('bare CR keeps the last frame', stripAnsi('10%\r50%\r100%\n') === '100%', JSON.stringify(stripAnsi('10%\r50%\r100%\n')));
    ok('bare CR at end of a CRLF line still collapses',
        stripAnsi('10%\r100%\r\nnext\r\n') === '100%\nnext', JSON.stringify(stripAnsi('10%\r100%\r\nnext\r\n')));
}

/* ── 3. ANSI sequences and blank-line inflation ───────────────────────────────────────────── */
{
    ok('CSI stripped', stripAnsi('\u001b[32mgreen\u001b[0m\r\n') === 'green', JSON.stringify(stripAnsi('\u001b[32mgreen\u001b[0m\r\n')));
    ok('OSC stripped', stripAnsi('\u001b]633;C\u0007line\r\n') === 'line', JSON.stringify(stripAnsi('\u001b]633;C\u0007line\r\n')));
    ok('three blank lines collapse to two', stripAnsi('a\n\n\n\nb') === 'a\n\nb', JSON.stringify(stripAnsi('a\n\n\n\nb')));
}

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
