// Stand: every icon TOOL_META names must exist in the bundled codicon font. Two names were
// invented (codicon-terminal-view-icon, codicon-editor) and rendered as nothing.
const fs = require('fs');
const path = require('path');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}

const css = fs.readFileSync(path.join(__dirname, '../../media/codicon.css'), 'utf8');
const icons = new Set([...css.matchAll(/\.codicon-([a-z0-9-]+):before/g)].map(m => m[1]));

const chat = fs.readFileSync(path.join(__dirname, '../../media/chat.js'), 'utf8');
const meta = chat.slice(chat.indexOf('var TOOL_META'), chat.indexOf('function toolMeta'));
const used = [...new Set([...meta.matchAll(/icon:"([a-z0-9-]+)"/g)].map(m => m[1]))];

ok('the font defines icons', icons.size > 500, String(icons.size));
ok('TOOL_META lists icons', used.length >= 20, String(used.length));
const missing = used.filter(u => !icons.has(u.replace(/^codicon-/, '')));
ok('every TOOL_META icon exists in the font', missing.length === 0, missing.join(', '));

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
