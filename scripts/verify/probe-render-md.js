/* Runs the real renderMd (extracted from media/chat.js together with the helpers it needs)
   and looks for leaked placeholders in the produced HTML. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'chat.js'), 'utf8');

function slice(fromMarker, toMarker) {
  const a = src.indexOf(fromMarker);
  if (a < 0) throw new Error('missing ' + fromMarker);
  const b = src.indexOf(toMarker, a + fromMarker.length);
  if (b < 0) throw new Error('missing end for ' + fromMarker);
  return src.slice(a, b);
}

const parts = [
  slice('function escHtml(s){', 'function escapeHtml'),
  slice('function renderInline(t){', '\n  function renderMd'),
];

const renderMdStart = src.indexOf('function renderMd(s){');
const renderMdEnd = src.indexOf('\n  function ', renderMdStart + 10);
const renderMdSrc = src.slice(renderMdStart, renderMdEnd);

const wrapperSrc = `
  var FILE_EXT_RE = "(?:js|ts|md)";
  var FILE_LINK_PATH_RE = "[\\\\w./\\\\\\\\-]+\\\\." + FILE_EXT_RE;
  ${parts[0]}
  function renderMathSafe(tex){ return "<span class=\\"math-block\\">" + tex + "</span>"; }
  function renderMathBlock(tex){ return "<div class=\\"math-block\\">" + tex + "</div>"; }
  function buildCodeBlock(c){ return "<pre class=\\"cb\\" data-lang=\\"" + c.L + "\\"><code>" + escHtml(c.raw) + "</code></pre>"; }
  function hl(raw){ return escHtml(raw); }
  var SAFE_HTML_TAGS = "a|abbr|b|code|del|details|dfn|em|figcaption|figure|i|ins|kbd|mark|p|s|samp|small|span|strong|sub|summary|sup|u|var";
  var SAFE_TAG_RE = new RegExp("<\\\\/?(?:" + SAFE_HTML_TAGS + ")\\\\b[^>]*>", "gi");
  ${parts[1]}
  ${renderMdSrc}
  module.exports = renderMd;
`;

const sandbox = { console, module: { exports: {} }, exports: {} };
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
try {
  vm.runInContext(wrapperSrc, ctx, { filename: 'render-md.js' });
} catch (e) {
  console.log('WRAP ERROR: ' + e.message);
  process.exit(1);
}
const renderMd = sandbox.module.exports;
if (typeof renderMd !== 'function') { console.log('renderMd not extracted'); process.exit(1); }

const samples = {
  'inline four-fence': 'то есть ровно ` ```` ``` ```` ` одной строкой.\n\nА `<code>```` ``` ````</code>`, который...',
  'inline C0js': 'осталось `C0js"` в тексте',
  'block then inline': 'блок:\n\n````\n```` ``` ````\n````\n\nЕсли он выглядит как `<code>` — всё ок.',
  'plain block': '```js\nconst a = 1;\n```',
};

let bad = 0;
for (const [name, text] of Object.entries(samples)) {
  let html;
  try { html = renderMd(text); }
  catch (e) { console.log('ERR  ' + name + ': ' + e.message); bad++; continue; }
  const leak = /CB\d|IC\d|@@/.test(html);
  if (leak) bad++;
  console.log((leak ? 'LEAK ' : 'ok   ') + name);
  if (leak) console.log('  ' + JSON.stringify(html.slice(0, 400)));
}
console.log(bad ? ('FAILED ' + bad) : 'ALL CLEAN');
process.exit(bad ? 1 : 0);
