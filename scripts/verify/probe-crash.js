const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'chat.js'), 'utf8');
function slice(from, to) { const a = src.indexOf(from); const b = src.indexOf(to, a + from.length); return src.slice(a, b); }
const parts = [slice('function escHtml(s){', 'function escapeHtml'), slice('function renderInline(t){', '\n  function renderMd')];
const rs = src.indexOf('function renderMd(s){');
const re = src.indexOf('\n  function ', rs + 10);

const wrapper = `
  var FILE_EXT_RE = "(?:js|ts|md)";
  var FILE_LINK_PATH_RE = "[\\\\w./\\\\\\\\-]+\\\\." + FILE_EXT_RE;
  var _mdCodes = null;
  ${parts[0]}
  function renderMathSafe(t){ return "<span class=\\"math-block\\">" + t + "</span>"; }
  function renderMathBlock(t){ return "<div class=\\"math-block\\">" + t + "</div>"; }
  function buildCodeBlock(c){ if (!c) throw new Error('buildCodeBlock: missing entry'); return "<pre class=\\"cb\\" data-lang=\\"" + c.L + "\\"><code>" + escHtml(c.raw) + "</code></pre>"; }
  function hl(raw){ return escHtml(raw); }
  var SAFE_HTML_TAGS = "a|abbr|b|code|del|details|dfn|em|figcaption|figure|i|ins|kbd|mark|p|s|samp|small|span|strong|sub|summary|sup|u|var";
  var SAFE_TAG_RE = new RegExp("<\\\\/?(?:" + SAFE_HTML_TAGS + ")\\\\b[^>]*>", "gi");
  ${parts[1]}
  ${src.slice(rs, re)}
  module.exports = renderMd;
`;

const sandbox = { console, module: { exports: {} } };
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
vm.runInContext(wrapper, ctx, { filename: 'render-md.js' });
const renderMd = sandbox.module.exports;

const raw = [
  'Не могу воспроизвести: проба с настоящим `renderMd` и все стенды чистые, а в чате `C0` всё ещё есть. Значит расхождение где-то между рендером и DOM, и без живого HTML я его не увижу.',
  '',
  'Пришли HTML **третьего пункта** — того, где `C0`. Интересует вся строка целиком:',
  '',
  '- есть ли внутри `<code class="ic">` символы `@`;',
  '- или там просто `C0` без границ;',
  '- или `@@CB0@@` виден как есть, но с обрезанными краями.',
  '',
  'Если в HTML увижу `@@` — маркер дошёл и проблема в восстановлении. Если не увижу — его вырезает санитайзер.',
].join('\n');

try {
  const html = renderMd(raw);
  console.log('OK, length ' + html.length);
  console.log(html.slice(0, 200));
} catch (e) {
  console.log('THROW: ' + e.message);
  console.log(e.stack.split('\n').slice(0, 4).join('\n'));
  process.exit(1);
}
