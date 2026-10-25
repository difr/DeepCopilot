// Stand: plan mode is a goal, not a permission level — the executor reads approvalMode alone, and
// the plan prompt names no tools, only what the turn is for.
'use strict';
const path = require('path');
const Module = require('module');

const STUB = path.join(__dirname, '..', '_vscode-stub.js');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') return STUB;
    return origResolve.call(this, request, ...rest);
};

const vscode = require('vscode');
const { ToolExecutor } = require('../../src/chat/tool-executor');
const { buildSystemPrompt } = require('../../src/prompts/system');
const { t } = require('../../src/utils/strings');

let fails = 0;
const ok = (name, cond) => { console.log((cond ? ' ok  ' : 'FAIL ') + name); if (!cond) fails++; };

function config(values) {
    vscode.workspace.getConfiguration = () => ({
        get: (key, def) => (key in values ? values[key] : def),
    });
}

function makeExec() {
    const ex = Object.create(ToolExecutor.prototype);
    ex._post = () => {};
    ex._postToRun = () => {};
    let dispatched = 0;
    ex.dispatch = async () => { dispatched++; return 'Error: stub dispatch'; };
    ex.dispatched = () => dispatched;
    return ex;
}

(async () => {
    /* The plan prompt asks for a plan instead of listing tools: a list is what drifted. */
    const agent = buildSystemPrompt({ includeWorkspaceInstructions: false, mode: 'agent' });
    const plan = buildSystemPrompt({ includeWorkspaceInstructions: false, mode: 'plan' });
    const planSection = plan.slice(agent.length);
    ok('the plan section is appended to the agent prompt', plan.startsWith(agent) && planSection.length > 0);
    ok('it names no file or exec tool', !/write_file|str_replace_in_file|apply_patch|run_shell/.test(planSection));
    ok('it says the turn produces a plan', /deliverable/i.test(planSection) && /plan/i.test(planSection));
    ok('it treats the work as investigation', /investigation/i.test(planSection));
    ok('it leaves shell commands and memory notes available', /shell/i.test(planSection) && /memory/i.test(planSection));

    /* Plan + Autopilot: the executor does not refuse a write; permissions are a separate axis. */
    config({ interactionMode: 'plan', denyTools: [], autoApproveTools: [] });
    let ex = makeExec();
    let out = await ex.execute('str_replace_in_file', { path: 'x', old_string: 'a', new_string: 'b' }, 'autopilot', null, undefined, 't1');
    ok('plan + autopilot reaches the tool', ex.dispatched() === 1 && out === 'Error: stub dispatch');

    /* Plan + readonly: the denial comes from the approval mode, not from the plan. */
    ex = makeExec();
    out = await ex.execute('str_replace_in_file', { path: 'x', old_string: 'a', new_string: 'b' }, 'readonly', null, undefined, 't2');
    ok('readonly still denies a mutating tool', ex.dispatched() === 0 && out === t('deniedReadonly'));

    /* Agent + autopilot: unchanged. */
    config({ interactionMode: 'agent', denyTools: [], autoApproveTools: [] });
    ex = makeExec();
    out = await ex.execute('write_file', { path: 'x', content: 'y' }, 'autopilot', null, undefined, 't3');
    ok('agent + autopilot reaches the tool', ex.dispatched() === 1);

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
