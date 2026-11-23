// Stand: the two halves of "tell the model its budget" — the fixed facts in the system prompt and
// the state line in front of each user message — and the meter both of them read.
const path = require('path');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const { budgetSection, contextStateBlock, expectedTokens, humanTokens } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'context-meter.js'));
const { buildSystemPrompt } = require(path.join(__dirname, '..', '..', 'src', 'prompts', 'system.js'));

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 300)));
    if (!cond) fails++;
}

const budget = { window: 1000000, budget: 750000, hardLimit: 900000 };

/* 1. The fixed facts: every number the harness actually enforces, plus the instruction that
      makes the numbers useful. */
const section = budgetSection(budget);
ok('the section names the window', section.includes('1M tokens'), section);
ok('it names the compaction threshold', section.includes('750k'), section);
ok('it names the hard limit', section.includes('900k'), section);
ok('it names the read_file cap and its cost', /32 KB/.test(section) && /8k tokens/.test(section));
ok('it tells the model not to refuse reads', /Never decline to read a file/.test(section));
ok('it says the harness handles the rest', /the harness compacts, truncates and retries/.test(section));

/* 2. Placement: budget facts ride the stable part of the prompt, before the environment block,
      so a per-turn change never reaches them. */
const withBudget = buildSystemPrompt({ includeWorkspaceInstructions: false, contextBudget: budget });
const withoutBudget = buildSystemPrompt({ includeWorkspaceInstructions: false });
ok('the prompt carries the section when asked', withBudget.includes('# Context budget'));
ok('and leaves it out when not', !withoutBudget.includes('# Context budget'));
ok('the facts sit before the environment block',
    withBudget.indexOf('# Context budget') >= 0 && withBudget.indexOf('# Context budget') < withBudget.indexOf('# Environment'));
ok('the tail of the prompt is untouched by the addition',
    withBudget.slice(withBudget.indexOf('# Environment')) === withoutBudget.slice(withoutBudget.indexOf('# Environment')));

/* 3. The per-turn state line. */
const line = contextStateBlock({ used: 152400, window: 1000000, messages: 286, maxMessages: 1200, budget: 750000 });
ok('the state line is a single tagged block', line.startsWith('<context-state>\n') && line.endsWith('</context-state>'));
ok('it states usage, share and position', line.includes('152k of 1M tokens used (15%)') && line.includes('286 of 1200 messages'), line);
ok('it states where compaction begins', line.includes('Compaction starts at 750k'));

/* 4. The meter: provider fact anchors, only the delta is estimated. */
ok('no fact yet falls back to the scale', expectedTokens(1000, 0, 0, 3) === 3000);
ok('a fact anchors the number', expectedTokens(1000, 5000, 1000, 3) === 5000);
ok('growth since the fact is repriced', expectedTokens(1200, 5000, 1000, 3) === 6000);
ok('a shrunk array never goes below the known fact', expectedTokens(400, 5000, 1000, 3) === 5000);
ok('sizes read like a person wrote them', humanTokens(152400) === '152k' && humanTokens(1000000) === '1M' && humanTokens(980) === '980');
ok('a rounded megabyte is not "1000k"', humanTokens(999999) === '1M' && humanTokens(999499) === '999k', `${humanTokens(999999)} / ${humanTokens(999499)}`);

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
