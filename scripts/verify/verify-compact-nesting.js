// Stand: how prior checkpoints accumulate across compaction rounds, and that nuclear compaction
// folds them the same way instead of nesting one checkpoint inside another.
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

const { autoCompactIfNeeded, nuclearCompact } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'compact.js'));

const SECTION = '## Goals\n' + 'x'.repeat(120) + '\n## Decisions\n' + 'y'.repeat(120)
    + '\n## Progress\n' + 'z'.repeat(120) + '\n## Next Step\n' + 'w'.repeat(120);

let fetches = 0;
global.fetch = async () => {
    fetches++;
    return {
        ok: true,
        status: 200,
        async text() { return ''; },
        async json() {
            return {
                choices: [{ message: { role: 'assistant', content: SECTION + '\nEPOCH' + fetches } }],
                usage: {
                    prompt_tokens: 100,
                    completion_tokens: 20,
                    prompt_cache_hit_tokens: 90,
                    completion_tokens_details: { reasoning_tokens: 0 },
                },
            };
        },
    };
};

const apiConfig = {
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

function checkpointOf(msgs) {
    const m = msgs.find(x => x.role === 'user' && typeof x.content === 'string' && x.content.includes('<compact-summary>'));
    return m ? m.content : '';
}

let fails = 0;
function check(label, cond, extra) {
    console.log((cond ? '  ok   ' : '  FAIL ') + label + (extra ? '  [' + extra + ']' : ''));
    if (!cond) fails++;
}

(async () => {
    let messages = turns(40, 'first');
    for (let round = 1; round <= 3; round++) {
        const res = await autoCompactIfNeeded(messages, 200, 4, apiConfig, 0);
        const cp = checkpointOf(res.messages);
        const headers = (cp.match(/## Goals/g) || []).length;
        const prior = (cp.match(/Prior compactions:/g) || []).length;
        console.log(`round ${round}: dropped ${res.dropped}, messages ${res.messages.length}, "## Goals" x${headers}, "Prior compactions:" x${prior}`);
        // Правильное поведение: в чекпойнте ровно один комплект разделов, и обёртка
        // "Prior compactions:" появляется один раз. Сейчас копий столько, сколько было
        // раундов компакции, -- это и ловит проба.
        check(`round ${round} carries each section once`, headers === 1, `headers=${headers}`);
        check(`round ${round} nests no further`, prior <= 1, `prior=${prior}`);
        const marks = [];
        for (let i = 1; i <= round; i++) if (cp.includes('EPOCH' + i)) marks.push(cp.indexOf('EPOCH' + i));
        check(`round ${round} keeps all ${round} epoch bodies`, marks.length === round, `found ${marks.length}`);
        check(`round ${round} orders them oldest first`, marks.every((v, i) => i === 0 || v > marks[i - 1]), `at ${marks.join(',')}`);
        messages = res.messages.concat(turns(20, 'round' + round), [{ role: 'user', content: 'next' }]);
    }
    // The emergency path folds checkpoints too, or it reintroduces the nesting the normal path
    // no longer produces: an older already-wrapped checkpoint must come out flat.
    const wrappedOld = '<system-reminder>\n<compact-summary>\n' + SECTION + '\nEPOCHOLD\n'
        + 'Prior compactions:\n' + SECTION + '\nEPOCHOLDER\n\nThis compaction:\n' + SECTION
        + '\n</compact-summary>\n</system-reminder>';
    const nuked = nuclearCompact([
        { role: 'user', content: 'the original task' },
        { role: 'user', content: wrappedOld },
        { role: 'assistant', content: 'work in progress' },
        { role: 'user', content: 'the latest ask' },
    ]);
    const nukedCp = checkpointOf(nuked);
    const nukedHeaders = (nukedCp.match(/## Goals/g) || []).length;
    const nukedPrior = (nukedCp.match(/Prior compactions:/g) || []).length;
    check('nuclear: one copy of each section', nukedHeaders === 1, `headers=${nukedHeaders}`);
    check('nuclear: both old epoch bodies survive', nukedCp.includes('EPOCHOLD') && nukedCp.includes('EPOCHOLDER'));
    check('nuclear: no nested wrapper', nukedPrior <= 1, `prior=${nukedPrior}`);

    console.log(`${fetches} summariser requests`);
    console.log(fails === 0 ? 'all checks passed' : `${fails} FAILURES`);
    process.exit(fails === 0 ? 0 : 1);
})();
