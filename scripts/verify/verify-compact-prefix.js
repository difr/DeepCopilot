// Compaction summary request must reuse the turn's own request:
//   A. rebuilt prefix  — system + full history, last user replaced by the instruction,
//      internal fields stripped so the prefix stays byte-comparable.
//   B. snapshot prefix — the exact array the turn sent, replayed byte-for-byte (no
//      sanitisation at all: byte identity is what makes the prompt cache hit).
const path = require('path');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const PROVIDER_DIR = path.join(__dirname, '..', '..', 'src', 'providers');
const { initRegistry, getModel } = require(path.join(__dirname, '..', '..', 'src', 'providers'));
initRegistry([PROVIDER_DIR]);

const { summariseHead } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'compact'));
const { Logger } = require(path.join(__dirname, '..', '..', 'src', 'logger'));
const logged = [];
Logger.info = (name, data) => { logged.push({ name, data }); };

const SAMPLE = '## Goals\n- ship it\n\n## Constraints\n- none\n\n## Progress\n- done\n\n## Key Decisions\n- keep it\n\n'
    + '## Files and Code\n- none\n\n## Pending Jobs\n- none\n\n## Current Work\n- x\n\n## Next Step\n- y\n\n'
    + 'x'.repeat(400);
let captured = null;
const requests = [];
let fetchImpl = async () => ({
    ok: true,
    json: async () => ({
        choices: [{ message: { content: SAMPLE } }],
        usage: {
            prompt_tokens: 1000, prompt_cache_hit_tokens: 990,
            completion_tokens: 500, completion_tokens_details: { reasoning_tokens: 400 },
        },
    }),
});
global.fetch = async (url, opts) => {
    captured = JSON.parse(opts.body);
    requests.push(captured);
    return fetchImpl(url, opts);
};

const history = [
    { role: 'user', content: 'first question', _cacheFrozen: true },
    { role: 'assistant', content: 'answer', reasoning_content: 'think' },
    { role: 'user', content: 'CURRENT QUESTION' },
];
const tools = [{ type: 'function', function: { name: 't' } }];
const base = {
    model: 'deepseek-flash', provider: 'deepseek', apiKey: 'k',
    baseUrl: 'https://api.deepseek.com', tools,
};
const ok = (label, cond) => console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${label}`);

(async () => {
    // A. rebuilt from system prompt + full history
    console.log('A. rebuilt prefix');
    requests.length = 0;
    let out = await summariseHead(history.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
    }, history);
    let sent = JSON.stringify(captured.messages);
    ok('summary returned', out === SAMPLE);
    ok('one request per summary', requests.length === 1);
    ok('messages = system + history + instruction', captured.messages.length === 5);
    ok('system prompt first', captured.messages[0].content === 'SYS');
    ok('instruction is last', /compaction engine/.test(captured.messages[captured.messages.length - 1].content));
    ok('the live question stays in the history', sent.includes('CURRENT QUESTION'));
    ok('internal field stripped', !sent.includes('_cacheFrozen'));
    ok('reasoning preserved (API requirement)', sent.includes('think'));
    ok('tools kept for the cached prefix', Array.isArray(captured.tools) && captured.tools.length === 1);
    ok('tool_choice matches the turn', captured.tool_choice === 'auto');
    ok('no parallel_tool_calls', captured.parallel_tool_calls === undefined);
    ok('max_tokens stays at the compaction cap', captured.max_tokens === 32768);
    ok('effort comes from the model, not the caller', captured.reasoning_effort === 'max');

    // B. snapshot: the whole request the turn sent, replayed byte-for-byte
    console.log('B. snapshot prefix');
    out = await summariseHead(history.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
        lastRequestMessages: [{ role: 'system', content: 'SYS' }, ...history],
    }, history);
    sent = JSON.stringify(captured.messages);
    ok('summary returned', out === SAMPLE);
    ok('whole snapshot sent + instruction', captured.messages.length === 5);
    ok('system prompt first', captured.messages[0].content === 'SYS');
    ok('instruction is last', /compaction engine/.test(captured.messages[captured.messages.length - 1].content));
    ok('history replayed verbatim', sent.includes('first question') && sent.includes('answer'));
    ok('byte identity kept (internal field NOT stripped)', sent.includes('_cacheFrozen'));
    ok('live tail stays in context', sent.includes('CURRENT QUESTION'));
    ok('scope names the span', /first 2 messages/.test(captured.messages[4].content));
    ok('tools kept, tool_choice as the turn sends it', Array.isArray(captured.tools) && captured.tool_choice === 'auto');
    ok('effort comes from the model, not the caller', captured.reasoning_effort === 'max');

    // C. one effort passed in — no A/B, a single request
    console.log('C. single effort');
    logged.length = 0;
    requests.length = 0;
    out = await summariseHead(history.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
        reasoningEffort: 'low',
    }, history);
    ok('summary returned', out === SAMPLE);
    ok('one request made', requests.length === 1);
    ok('low effort forwarded', captured.reasoning_effort === 'low');
    let entry = logged.find(l => l.name === 'COMPACT_SUMMARY')?.data || {};
    ok('log names the effort', entry.effort === 'low');
    ok('log records completion tokens', entry.completion_tokens === 500);
    ok('log records reasoning tokens', entry.reasoning_tokens === 400);
    ok('log records the answer shape', entry.chars === SAMPLE.length && entry.sections === (SAMPLE.match(/^## /gm) || []).length);
    ok('log records elapsed time', typeof entry.elapsed_ms === 'number');

    // E. request assembly shared by the turn and compaction (compact-request.js)
    console.log('E. request assembly');
    const { chatToolDefs, buildCompactApiConfig } = require('../../src/chat/compact-request');
    ok('ask mode carries no tools', chatToolDefs({ noTools: true }) === null);
    const mcpExtra = [{ name: 'mcp_marker' }];
    const toolsWithMcp = chatToolDefs({ mcpDefs: mcpExtra });
    ok('mcp tools kept by default', toolsWithMcp.some(t => t.name === 'mcp_marker'));
    ok('mcp tools dropped when disabled', !chatToolDefs({ includeMcpTools: false, mcpDefs: mcpExtra }).some(t => t.name === 'mcp_marker'));
    const compactCfg = buildCompactApiConfig({ systemPrompt: 'SYS', tools: toolsWithMcp });
    ok('system prompt is the prefix', compactCfg.prefixMessages[0].content === 'SYS');
    ok('tool set passes through unchanged', compactCfg.tools === toolsWithMcp);
    ok('ask mode has no tools in the config', buildCompactApiConfig({ systemPrompt: 'S', tools: chatToolDefs({ noTools: true }) }).tools === null);
    ok('a missing snapshot stays undefined', buildCompactApiConfig({ systemPrompt: 'S', tools: null, lastRequestMessages: null }).lastRequestMessages === undefined);

    // F. The adapter hands out the sanitised array as `sentMessages`, and the compactor replays
    //    it without sanitising again. That only holds if sanitising an already-sanitised array
    //    changes nothing — otherwise the replayed prefix drifts from the turn's own request.
    console.log('F. sent-message snapshot');
    const { sanitizeMessages, resolveModel } = require('../../src/providers');
    const effModel = resolveModel('deepseek', 'deepseek-flash');
    const raw = [
        { role: 'system', content: 'SYS', _cacheFrozen: true },
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', reasoning_content: 'think' },
        { role: 'user', content: 'next' },
    ];
    const sentMsgs = sanitizeMessages('deepseek', raw, effModel);
    ok('internal fields stripped', sentMsgs.every(m => Object.keys(m).every(k => !k.startsWith('_'))));
    ok('reasoning_content survives', sentMsgs[2].reasoning_content === 'think');
    ok('the caller input is not mutated', raw[0]._cacheFrozen === true);
    ok('sanitising the snapshot again is a no-op',
        JSON.stringify(sanitizeMessages('deepseek', sentMsgs, effModel)) === JSON.stringify(sentMsgs));

    // G. a snapshot the history has moved past: replaying it would summarise messages the user
    //    already deleted or edited, so the rebuild has to take over.
    console.log('G. stale snapshot');
    logged.length = 0;
    requests.length = 0;
    const staleHistory = [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'EDITED ANSWER' },
        { role: 'user', content: 'CURRENT QUESTION' },
    ];
    out = await summariseHead(staleHistory.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
        lastRequestMessages: [{ role: 'system', content: 'SYS' }, ...history],
    }, staleHistory);
    const gEntry = logged.find(l => l.name === 'COMPACT_SUMMARY')?.data || {};
    ok('snapshot rejected', gEntry.prefix_source === 'rebuilt');
    ok('the rejection is reported', gEntry.snapshot_state === 'stale');
    ok('live history went out instead', JSON.stringify(captured.messages).includes('EDITED ANSWER'));
    ok('the stale body stayed out', !JSON.stringify(captured.messages).includes('_cacheFrozen'));

    // H. two rejections the field-by-field pass alone cannot tell apart:
    //    a snapshot longer than the history (messages were deleted) and one that is current but
    //    covers less than the head it would replace.
    console.log('H. snapshot length');
    logged.length = 0;
    requests.length = 0;
    out = await summariseHead(staleHistory.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
        lastRequestMessages: [{ role: 'system', content: 'SYS' }, ...staleHistory, { role: 'user', content: 'DELETED QUESTION' }],
    }, staleHistory);
    let hEntry = logged.find(l => l.name === 'COMPACT_SUMMARY')?.data || {};
    ok('a snapshot longer than the history is stale', hEntry.snapshot_state === 'stale');
    ok('nothing deleted went out', !JSON.stringify(captured.messages).includes('DELETED QUESTION'));

    logged.length = 0;
    requests.length = 0;
    out = await summariseHead(staleHistory.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
        lastRequestMessages: [{ role: 'system', content: 'SYS' }, staleHistory[0]],
    }, staleHistory);
    hEntry = logged.find(l => l.name === 'COMPACT_SUMMARY')?.data || {};
    ok('a current but short snapshot is named short', hEntry.snapshot_state === 'short');
    ok('it rebuilds instead', hEntry.prefix_source === 'rebuilt');
    // I. A reply that is not a checkpoint is rejected and retried once. The model sometimes
    //    answers the summarisation request with a tool call and a sentence of work instead of
    //    the sections; accepting that replaced the whole history with a fragment.
    console.log('I. reply validation');
    logged.length = 0;
    requests.length = 0;
    const stub = {
        ok: true,
        json: async () => ({
            choices: [{ message: { content: 'Checking the file after the last edit.', tool_calls: [{ id: 'c1' }] } }],
            usage: {},
        }),
    };
    fetchImpl = async () => stub;
    out = await summariseHead(history.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
    }, history);
    ok('a stub reply is not taken as a summary', out === null);
    ok('it is retried once', requests.length === 2);
    ok('the rejection is reported', logged.some(l => l.name === 'COMPACT_SUMMARY_REJECTED'));

    const retryTail = requests[1].messages[requests[1].messages.length - 1].content;
    ok('the retry asks more firmly', retryTail.includes('Do not call any tool'));

    logged.length = 0;
    requests.length = 0;
    let call = 0;
    fetchImpl = async () => (++call === 1 ? stub : {
        ok: true,
        json: async () => ({ choices: [{ message: { content: SAMPLE } }], usage: {} }),
    });
    out = await summariseHead(history.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
    }, history);
    ok('a good retry is accepted', out === SAMPLE);
    ok('the retry stops there', requests.length === 2);

    // J. The rebuilt array must be the array a turn sends, plus the instruction — byte for byte.
    //    Building it by hand skipped the sanitizer's `reasoning_content` backfill, and the two
    //    requests parted company at the first assistant message that followed a thinking one,
    //    which is where the cache hit died.
    console.log('J. rebuilt matches the turn');
    requests.length = 0;
    fetchImpl = async (url, opts) => {
        captured = JSON.parse(opts.body);
        requests.push(captured);
        return { ok: true, json: async () => ({ choices: [{ message: { content: SAMPLE } }], usage: {} }) };
    };
    const mixed = [
        { role: 'user', content: 'q1' },
        { role: 'assistant', content: 'a1', reasoning_content: 'thought' },
        { role: 'assistant', content: 'a2' },
        { role: 'user', content: 'q2' },
    ];
    const turnShape = sanitizeMessages('deepseek', [{ role: 'system', content: 'SYS' }, ...mixed], 'deepseek-flash');
    out = await summariseHead(mixed.slice(0, 2), {
        ...base,
        prefixMessages: [{ role: 'system', content: 'SYS' }],
    }, mixed);
    const built = requests[0].messages;
    ok('summary returned', out === SAMPLE);
    ok('the rebuilt array is the turn array plus one message', built.length === turnShape.length + 1);
    ok('and it matches the turn up to the instruction',
        JSON.stringify(built.slice(0, turnShape.length)) === JSON.stringify(turnShape));
    ok('the reconstructed assistant carries the placeholder',
        (built.find(m => m.content === 'a2') || {}).reasoning_content === 'Continue with the next concrete step.');
})();
