// Stand: read_terminal rows are ordinary prose lines again. Polling the same terminal used to
// reuse one row per terminal name, which hid every read but the last; now each read keeps its
// own row and the generic .tl-group fold groups consecutive ones. Titles name the request
// ("since 9:59007" / "last 1") and the semantic label counts reads, not shell commands.
const fs = require('fs');
const path = require('path');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}

const chat = fs.readFileSync(path.join(__dirname, '../../media/chat.js'), 'utf8');

ok('the per-terminal row reuse is gone', !chat.includes('_readTermCardMap'));

const meta = chat.slice(chat.indexOf('var TOOL_META'), chat.indexOf('function toolMeta'));
const rtMeta = (meta.match(/read_terminal:\s*\{[^}]*\}/) || [''])[0];
ok('read_terminal has its own "term" kind', /kind:"term"/.test(rtMeta), rtMeta);

const prose = chat.slice(chat.indexOf('function toolProseHtml'), chat.indexOf('function addToolLine'));
const proseRt = (prose.match(/if \(name === "read_terminal"\)\{[\s\S]*?\n    \}/) || [''])[0];
ok('prose row keeps the terminal as the chip, details beside it',
    /code\(tn\) \+ escHtml\(det\)/.test(proseRt) && /o\.since \? ", since "/.test(proseRt), proseRt);
ok('prose row names the tail on a lastN poll', /", last " \+ o\.lastN/.test(proseRt));

const tgt = chat.slice(chat.indexOf('function toolTarget'), chat.indexOf('function toolProseHtml'));
const tgtRt = (tgt.match(/if \(name === "read_terminal"\)\{[\s\S]*?\n    \}/) || [''])[0];
ok('detail header carries the cursor / tail too',
    /o\.since \? ", since "/.test(tgtRt) && /o\.lastN \? ", last "/.test(tgtRt), tgtRt);

const label = chat.slice(chat.indexOf('function makeSemanticLabel'), chat.indexOf('function makeToolGroup'));
ok('semantic label knows the "term" bucket', /"term"/.test(label) && /kind === "term"/.test(label));
ok('label reads "Read <terminal> ×N"', label.includes('terms.push(rawTarget)')
    && label.includes('parts.push("Read " + chip(tuniq[0])')
    && label.includes('" \\xd7" + terms.length')
    && label.includes('terms.length > tuniq.length'));

ok('generic .tl-group fold still exists', /function makeToolGroup/.test(chat) && /function groupAllToolRuns/.test(chat));

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
