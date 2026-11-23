// Stand: which message an edit dialog means. The webview numbers the bubbles it rendered; the
// context also carries the checkpoint and internal reminders as role 'user'. Counting raw user
// messages spliced at the wrong ordinal, so both sides count real questions from the end.
const path = require('path');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const { _userPromptIndices, _editTargetIndex, _editDroppedTurns } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'session-store.js'));

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 200)));
    if (!cond) fails++;
}

const msgs = [
    { role: 'user', content: 'first question' },                                        // 0  real
    { role: 'assistant', content: 'a' },
    { role: 'user', content: '<system-reminder>\ncontext notice\n</system-reminder>' }, // 2  reminder
    { role: 'user', content: 'second question' },                                       // 3  real
    { role: 'user', content: '<system-reminder>\n<compact-summary>\n## Goals\nold\n</compact-summary>\n</system-reminder>' }, // 4 checkpoint
    { role: 'assistant', content: 'b' },
    { role: 'user', content: '<context-state>\nBefore this turn: 1k of 1M\n</context-state>\n\nthird question' }, // 6 real
];

ok('only real questions are counted', JSON.stringify(_userPromptIndices(msgs)) === '[0,3,6]', JSON.stringify(_userPromptIndices(msgs)));
ok('the newest bubble is the newest question', _editTargetIndex(msgs, { index: 2, indexFromEnd: 0 }) === 6);
ok('one back from the end skips the checkpoint', _editTargetIndex(msgs, { index: 1, indexFromEnd: 1 }) === 3);
ok('two back from the end skips the reminder', _editTargetIndex(msgs, { index: 0, indexFromEnd: 2 }) === 0);
ok('a stale client without indexFromEnd still counts real questions', _editTargetIndex(msgs, { index: 1 }) === 3);
ok('out of range is refused, not clamped', _editTargetIndex(msgs, { index: 9, indexFromEnd: 9 }) === -1);
ok('an empty history has no target', _editTargetIndex([], { indexFromEnd: 0 }) === -1);

/* What the dialog promises before it saves: the number of turns the cut costs. */
ok('editing the last question costs nothing', _editDroppedTurns(msgs, { indexFromEnd: 0 }) === 0);
ok('editing one back costs the turn after it', _editDroppedTurns(msgs, { indexFromEnd: 1 }) === 1);
ok('editing the first costs the two after it', _editDroppedTurns(msgs, { indexFromEnd: 2 }) === 2);
ok('a stale client still gets a count', _editDroppedTurns(msgs, { index: 0 }) === 2);
ok('an unknown target costs nothing', _editDroppedTurns(msgs, { indexFromEnd: 9 }) === 0);

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
