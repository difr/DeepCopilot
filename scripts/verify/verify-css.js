// Cheap sanity pass over media/chat.css: balanced braces, closed comments, and a warning for
// empty rules. Not a full parser — it catches the mistakes a hand edit actually makes.
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, '..', '..', 'media', 'chat.css');
const css = fs.readFileSync(file, 'utf8');

const problems = [];
const warnings = [];

let depth = 0;
let line = 1;
let inComment = false;
let inString = null;
let lastOpenLine = 0;

for (let i = 0; i < css.length; i++) {
    const c = css[i];
    const next = css[i + 1];
    if (c === '\n') { line++; continue; }
    if (inComment) {
        if (c === '*' && next === '/') { inComment = false; i++; }
        continue;
    }
    if (inString) {
        if (c === '\\') { i++; continue; }
        if (c === inString) inString = null;
        continue;
    }
    if (c === '/' && next === '*') { inComment = true; i++; continue; }
    if (c === '"' || c === '\'') { inString = c; continue; }
    if (c === '{') {
        depth++;
        lastOpenLine = line;
        /* An empty rule changes nothing, but it is not a defect either: the selector may be a
           placeholder kept on purpose. Warn, do not fail. */
        if (css.slice(i + 1).match(/^\s*\}/)) warnings.push(`line ${line}: empty rule`);
        continue;
    }
    if (c === '}') {
        depth--;
        if (depth < 0) problems.push(`line ${line}: closing brace without an opening one`);
        continue;
    }
}

if (inComment) problems.push('unterminated /* comment');
if (inString) problems.push(`unterminated ${inString} string`);
if (depth !== 0) problems.push(`${depth} unclosed block(s), last opened on line ${lastOpenLine}`);

const rules = (css.match(/\{/g) || []).length;
console.log(`${file}: ${css.length} chars, ${line} lines, ${rules} rules`);

for (const w of warnings) console.log('WARN ' + w);

if (problems.length) {
    for (const p of problems) console.log('FAIL ' + p);
    process.exitCode = 1;
} else {
    console.log(`no FAIL — braces balanced, comments closed${warnings.length ? `, ${warnings.length} empty rule(s) warned` : ''}`);
}
