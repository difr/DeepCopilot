// Stand: what a checkpoint carries across compaction rounds, and that the emergency path folds
// prior checkpoints instead of nesting them.
//
// The contract changed with idea #3: the summariser receives the previous checkpoint inside the
// head it condenses and is told to merge it, so its answer is already the consolidated version.
// Prepending the old bodies to that answer is what produced thirteen copies of the same bullet;
// the normal path now trusts a checkpoint that passed validation, and only the fact fallback and
// nuclearCompact concatenate.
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
const bodies = [];
global.fetch = async (url, init) => {
    fetches++;
    bodies.push(String((init && init.body) || ''));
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

        check(`round ${round} carries each section once`, headers === 1, `headers=${headers}`);
        check(`round ${round} adds no wrapper of its own`, prior === 0, `prior=${prior}`);
        check(`round ${round} keeps the model's answer`, cp.includes('EPOCH' + round));
        if (round === 1) {
            // The summariser's own tokens travel back with the summary, so the turn can charge
            // them to the account; a mock that reports 100 prompt tokens must show up here.
            check('the summariser usage comes back', res.summaryUsage && res.summaryUsage.prompt_tokens === 100,
                JSON.stringify(res.summaryUsage));
        }
        if (round > 1) {
            check(`round ${round} does not re-append the previous epoch`, !cp.includes('EPOCH' + (round - 1)));
            check(`round ${round} was given the previous checkpoint`,
                bodies[bodies.length - 1].includes('<compact-summary>'));
        }
        messages = res.messages.concat(turns(20, 'round' + round), [{ role: 'user', content: 'next' }]);
    }

    // The emergency path has no model to consolidate anything, so it must fold the prior
    // checkpoints itself — flat, oldest first, one copy of each section.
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
