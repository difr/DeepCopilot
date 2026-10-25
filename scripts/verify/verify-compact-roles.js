// The tiered body-truncation fallback must never rewrite the model's own turns or the
// checkpoint, must keep user turns readable, and must not truncate a body twice.
const path = require('path');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const { autoCompactIfNeeded } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'compact'));

const big = (label) => `${label} ${'x'.repeat(4000)}`;
const ok = (label, cond) => console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}`);

(async () => {
    const history = [
        { role: 'user', content: big('FIRST QUESTION') },
        ...Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: `turn ${i} ${'y'.repeat(300)}` })),
        { role: 'user', content: big('PASTED PAYLOAD') },
        { role: 'assistant', content: big('ASSISTANT ANSWER') },
        { role: 'tool', tool_call_id: 'c1', content: big('TOOL OUTPUT') },
        { role: 'assistant', content: big('RECENT ANSWER') },
        { role: 'user', content: 'current question' },
    ];

    // apiConfig = null → no LLM call, structured fallback only; tiny budget so the tiered
    // body-truncation pass is forced to run.
    const res = await autoCompactIfNeeded(history, 1500, 8, null, 0);
    const find = (label) => res.messages.find(
        (m) => typeof m.content === 'string' && m.content.startsWith(label));

    const asst = find('ASSISTANT ANSWER');
    const recent = find('RECENT ANSWER');
    const tool = res.messages.find((m) => m.role === 'tool');
    const pasted = find('PASTED PAYLOAD');

    ok(`compaction ran (compacted=${res.compacted}, bodies=${res.bodiesTruncated})`, res.compacted === true);
    ok('assistant turn left untouched', !!asst && asst.content.length > 4000);
    ok('recent assistant turn left untouched', !!recent && recent.content.length > 4000);
    ok('tool body shrunk', !!tool && tool.content.length < 2000);
    ok('pasted user payload shrunk', !!pasted && pasted.content.length < 4000);
    ok('pasted payload still readable (>= 600)', !!pasted && pasted.content.length >= 600);
    ok('no nested truncation markers', !!tool && !/omitted[\s\S]*omitted/.test(tool.content));
    ok('bodiesTruncated is a number', Number.isFinite(res.bodiesTruncated));
    ok('short user turns untouched', res.messages.some(
        (m) => typeof m.content === 'string' && m.content.startsWith('turn 39') && m.content.length > 300));
})();
