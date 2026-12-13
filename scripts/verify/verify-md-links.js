// Stand: the markdown renderer must turn a backticked workspace path into a clickable file link.
// The inline-code spans are parked by renderMd and restored there, not in renderInline, so this is
// the only place the rule can be checked end to end. Reads media/chat.js, evaluates the renderer
// with stubs for the parts that need a DOM, and inspects the HTML it returns.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../media/chat.js'), 'utf8');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}

const extLine = src.match(/var FILE_EXT_RE = (".*");/);
const pathExpr = src.match(/var FILE_LINK_PATH_RE = (".*" \+ FILE_EXT_RE);/);
if (!extLine || !pathExpr) throw new Error('renderer constants not found');
eval('var FILE_EXT_RE = ' + extLine[1] + ';');
eval('var FILE_LINK_PATH_RE = ' + pathExpr[1] + ';');
const FILE_LINK_RE = new RegExp("^(" + FILE_LINK_PATH_RE + ")(?::(\\d+)(?::(\\d+))?)?$");

function escHtml(s) {
    return String(s).split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split('"').join('&quot;');
}
function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function makeFileLink(p, line, col) {
    const disp = p + (line ? ':' + line : '') + (col ? ':' + col : '');
    return '<a class="flink" data-path="' + esc(p) + '" data-line="' + (line || '') + '">' + esc(disp) + '</a>';
}
var _mdCodes = null;
const renderMathSafe = () => 'MATH';
const renderMathBlock = () => 'MB';
const buildCodeBlock = (c) => '<pre>' + (c && c.code ? c.code : '') + '</pre>';
const highlightCode = (c) => c;
const HB_START = /^\uE000HB/;

const inlineStart = src.indexOf('  function renderInline(t){');
const mdStart = src.indexOf('function renderMd(s){');
if (inlineStart < 0 || mdStart < 0) throw new Error('renderer functions not found');
eval(src.slice(inlineStart, src.indexOf('  /* ─── #4 Phase 2')));
const ret = src.indexOf('return finalHtml;', mdStart);
eval(src.slice(mdStart, src.indexOf('\n  }', ret) + 4).replace(/^function renderMd/, 'var renderMd = function'));

/* ── 1. A backticked path with a line becomes a link ────────────────────────────────────── */
{
    const html = renderMd('Правка в `src/chat/handoff-block.js:40` — там `_canStartBlock`.');
    ok('backticked path is a link', html.includes('<a class="flink" data-path="src/chat/handoff-block.js" data-line="40"'), html);
    ok('plain identifier stays code', html.includes('<code class="ic">_canStartBlock</code>'), html);
}

/* ── 2. The same inside a list item ─────────────────────────────────────────────────────── */
{
    const html = renderMd('- **файл**: `src/chat/provider.js:884` — ссылка');
    ok('list item keeps the link', html.includes('class="flink"') && html.includes('data-line="884"'), html);
}

/* ── 3. A bare path in prose becomes a link too ─────────────────────────────────────────── */
{
    const html = renderMd('путь src/chat/provider.js:884 в тексте');
    ok('bare path is a link', html.includes('data-path="src/chat/provider.js"'), html);
}

/* ── 4. Paths inside a fenced block stay code ───────────────────────────────────────────── */
{
    const html = renderMd('```\nsrc/chat/provider.js:884\n```');
    ok('fenced block is not linked', !html.includes('flink'), html);
}

/* ── 5. A double-backtick span is code, not a link ──────────────────────────────────────── */
{
    const html = renderMd('показ кавычек: `` `src/chat/provider.js:884` ``');
    ok('quoted backticks stay code', !html.includes('flink'), html);
}

/* ── 6. A path without a known extension stays code ─────────────────────────────────────── */
{
    const html = renderMd('`notes.xyz:12`');
    ok('unknown extension stays code', !html.includes('flink'), html);
}

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
