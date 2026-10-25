// summariseHead budgets its input: newest entries kept, omission count reported.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/chat/compact.js'), 'utf8');
const from = src.indexOf('    // Budget the input:');
const to = src.indexOf('    if (!historyText.trim()) return null;');
const block = src.slice(from, to);
if (!block) throw new Error('budget block not found');

const build = new Function('lines', block + '\nreturn historyText;');

const small = ['a'.repeat(10), 'b'.repeat(10)];
const big = Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`);
const out1 = build(small);
const out2 = build(big);
const last = big[big.length - 1];

console.log('small input untouched:', out1 === small.join('\n'));
console.log('big input bounded:', out2.length <= 60000, '(', out2.length, 'chars )');
console.log('omission notice present:', /^\[\d+ earlier entries omitted\]/.test(out2));
console.log('newest entry kept:', out2.trimEnd().endsWith(last));
