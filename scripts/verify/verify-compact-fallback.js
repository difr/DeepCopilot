// Stand: what happens when the summariser cannot produce a checkpoint.
//
// The history is the product, so a failed summary must leave it untouched instead of replacing it
// with a list of events: the request that follows would fail for the same reason, and the only
// thing such a "summary" buys is a lost context. The fact list survives in exactly one place —
// the emergency path, which passes `noSummary` because it must not wait for the model.
const path = require('path');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const PROVIDER_DIR = path.join(__dirname, '..', '..', 'src', 'providers');
const { initRegistry } = require(path.join(__dirname, '..', '..', 'src', 'providers'));
initRegistry([PROVIDER_DIR]);

const { autoCompactIfNeeded } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'compact.js'));

const baseConfig = {
    apiKey: 'k',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    provider: 'deepseek',
    prefixMessages: [{ role: 'system', content: 's' }],
};

function turns(n, tag) {
    const out = [];
    for (let i = 0; i < n; i++) {
        out.push({ role: i % 2 ? 'assistant' : 'user', content: tag + ' ' + i + ' ' + 'x'.repeat(200) });
    }
    return out;
}

let mode = 'http-error';
let fetches = 0;
global.fetch = async () => {
    fetches++;
    if (mode === 'http-error') {
        return { ok: false, status: 500, async text() { return 'boom'; }, async json() { return {}; } };
    }
    if (mode === 'tool-call') {
        return {
            ok: true, status: 200,
            async text() { return ''; },
            async json() {
                return {
                    choices: [{ message: { role: 'assistant', content: 'working', tool_calls: [{ id: 'c1' }] } }],
                    usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 0 },
                };
            },
        };
    }
    if (mode === 'huge') {
        // Shaped like a checkpoint — four sections, no tool calls — but longer than the span it
        // is supposed to replace. Accepting it would enlarge the history, not condense it.
        const body = '## Goals\n' + 'x'.repeat(3000) + '\n## Work\n' + 'y'.repeat(3000)
            + '\n## Files\n' + 'z'.repeat(3000) + '\n## Next\n' + 'w'.repeat(3000);
        return {
            ok: true, status: 200,
            async text() { return ''; },
            async json() {
                return {
                    choices: [{ message: { role: 'assistant', content: body } }],
                    usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 0 },
                };
            },
        };
    }
    return { ok: false, status: 500, async text() { return ''; }, async json() { return {}; } };
};

function checkpointOf(msgs) {
    const m = msgs.find(x => x.role === 'user' && typeof x.content === 'string' && x.content.includes('<compact-summary>'));
    return m ? m.content : '';
}

let fails = 0;
const ok = (name, cond, extra) => {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 300)));
    if (!cond) fails++;
};

(async () => {
    /* 1. The API answers with an error: nothing may change. */
    mode = 'http-error';
    const history = turns(40, 'first');
    const before = history.length;
    const res = await autoCompactIfNeeded(history, 200, 4, { ...baseConfig }, 0);
    ok('an API error leaves the history uncompacted', res.compacted === false, JSON.stringify(res.reason));
    ok('the reason names the failed summary', res.reason === 'summary-unavailable', res.reason);
    ok('the messages come back untouched', res.messages.length === before);
    ok('the input array is not rewritten', history.length === before);
    ok('a failed request has nothing to charge', res.summaryUsage == null, JSON.stringify(res.summaryUsage));

    /* 2. The model answers twice with something that is not a checkpoint. */
    mode = 'tool-call';
    const res2 = await autoCompactIfNeeded(turns(40, 'second'), 200, 4, { ...baseConfig }, 0);
    ok('a rejected reply does not fall back to facts', res2.compacted === false, JSON.stringify(res2.reason));
    ok('and says why', res2.reason === 'summary-unavailable', res2.reason);
    ok('both attempts are charged', !!res2.summaryUsage && res2.summaryUsage.prompt_tokens === 20,
        JSON.stringify(res2.summaryUsage));

    /* 3. No API config at all: same answer, different reason. */
    const res3 = await autoCompactIfNeeded(turns(40, 'third'), 200, 4, null, 0);
    ok('a missing config is reported, not papered over', res3.reason === 'no-config', res3.reason);

    /* 4. The emergency path opts out of the model and still gets a checkpoint. */
    const emergencyHistory = turns(40, 'emergency');
    const fetchesBefore = fetches;
    const res4 = await autoCompactIfNeeded(emergencyHistory, 200, 4, { provider: 'deepseek', model: 'deepseek-flash', noSummary: true }, 0);
    ok('the emergency path still compacts', res4.compacted === true);
    const cp4 = checkpointOf(res4.messages);
    ok('its checkpoint says how much was dropped', /messages dropped/.test(cp4));
    ok('the fact list is Markdown-safe', cp4.includes('\n\nKey events:\n\n- '));
    ok('the summariser was not called', fetches === fetchesBefore);

    /* 5. In that path a previous checkpoint is merged, not dropped. */
    const withPrior = turns(40, 'prior');
    withPrior.splice(1, 0, {
        role: 'user',
        content: '<system-reminder>\n<compact-summary>\n## Goals\nOLDPRIORGOAL\n</compact-summary>\n</system-reminder>',
    });
    const res5 = await autoCompactIfNeeded(withPrior, 200, 4, { provider: 'deepseek', model: 'deepseek-flash', noSummary: true }, 0);
    const cp5 = checkpointOf(res5.messages);
    ok('the fact path carries the previous sections over', cp5.includes('OLDPRIORGOAL'));

    /* 6. A head made only of anchors: nothing to drop, so no empty checkpoint may be written. */
    const anchorOnly = [
        { role: 'user', content: 'first ' + 'z'.repeat(400) },
        { role: 'user', content: [{ type: 'text', text: 'attached ' + 'z'.repeat(400) }, { type: 'image_url', image_url: { url: 'data:x' } }] },
        { role: 'user', content: 'latest ' + 'z'.repeat(400) },
        { role: 'assistant', content: 'a1' },
        { role: 'assistant', content: 'a2' },
    ];
    const fetchesBefore6 = fetches;
    const res6 = await autoCompactIfNeeded(anchorOnly, 60, 2, { ...baseConfig }, 0);
    ok('nothing to drop writes no empty checkpoint', res6.compacted === false, JSON.stringify(res6.reason));
    ok('and says why', res6.reason === 'nothing-to-drop', res6.reason);
    ok('the model is not asked for it either', fetches === fetchesBefore6);

    /* 7. A reply that is shaped like a checkpoint but longer than its source is not a compaction. */
    mode = 'huge';
    const res7 = await autoCompactIfNeeded(turns(40, 'big'), 200, 4, { ...baseConfig }, 0);
    ok('a summary longer than its source is refused', res7.compacted === false, JSON.stringify(res7.reason));
    ok('and reported as no summary at all', res7.reason === 'summary-unavailable', res7.reason);

    /* 8. A source too small to be beaten: no model call, and no error either. */
    const small = turns(6, 'tiny');
    const fetchesBefore8 = fetches;
    const res8 = await autoCompactIfNeeded(small, 200, 2, { ...baseConfig }, 0);
    ok('a small source is not sent to the model', fetches === fetchesBefore8);
    ok('and reads as nothing to compact', res8.compacted === false && res8.reason === 'nothing-to-drop', res8.reason);

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
