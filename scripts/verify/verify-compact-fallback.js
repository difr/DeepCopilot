// The fallback summary body must survive Markdown rendering: single newlines collapse
// into spaces, so the fact list needs a blank line and "- " markers.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/chat/compact.js'), 'utf8');
const start = src.indexOf('    if (!summaryBody) {');
const end = src.indexOf('    const ownEpoch =');
const block = src.slice(start, end);
if (!block) throw new Error('fallback block not found');

const build = new Function('dropped', 'dedupCount', 'truncCount', 'factLines', 'extractHeadFacts', 'toDropMsgs',
    "let summaryBody = '';\n" + block + '\nreturn summaryBody;');

const facts = [
    'tool:run_shell → npm test',
    'asst:правлю промпт сжатия',
    'tool:write_file → .deep-copilot/commit-msg.txt',
];
const body = build(12, 3, 0, facts, () => facts, []);

console.log('--- body ---');
console.log(body);
console.log('--- checks ---');
console.log('blank line before list:', body.includes('\n\nKey events:'));
console.log('every fact is a bullet:', /(^|\n)- tool:run_shell/.test(body) && /(^|\n)- asst:/.test(body));
console.log('counts kept in the lead sentence:', /12 messages dropped, 3 repeated reads collapsed/.test(body));
