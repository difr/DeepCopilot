// Stand: one agent turn, end to end, driven through AgentLoop.handleSend with the network and the
// tool executor stubbed. The loop is the one place where history, money and persistence meet, and
// nothing else in the suite starts it — so this pins what a turn sends, what it charges and what it
// saves, before the file is split into smaller pieces.
const path = require('path');
const Module = require('module');

const CFG = new Map();
const vscode = {
    workspace: {
        getConfiguration: () => ({ get: (k, def) => (CFG.has(k) ? CFG.get(k) : def) }),
        workspaceFolders: [{ uri: { fsPath: process.cwd() } }],
        onDidChangeConfiguration: () => ({ dispose() {} }),
        findFiles: async () => [],
    },
    window: {
        showInformationMessage() {}, showErrorMessage() {},
        createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, dispose() {} }),
        terminals: [],
    },
    EventEmitter: class { constructor() { this.event = () => () => {}; } fire() {} dispose() {} },
    Disposable: class { dispose() {} },
    Uri: { file: (p) => ({ fsPath: p, scheme: 'file', toString: () => 'file://' + p }) },
    commands: { registerCommand: () => ({ dispose() {} }) },
    env: { openExternal: async () => {} },
};

// ── The network: one scripted answer per request, plus a record of what was sent ──────────────
const requests = [];
let script = [];
let world = null;

// ── The terminal monitor: the background jobs the loop waits for ─────────────────────────────
// The loop destructures these functions, so they cannot rely on `this`.
const mon = { active: new Set(), ended: new Set(), nextEvent: null };
const monitor = {
    reset(jobs = []) {
        mon.active = new Set(jobs);
        mon.ended.clear();
        mon.nextEvent = null;
    },
    setNextEvent(ev) { mon.nextEvent = ev; },
    onBgJobEnded(cb) { mon.ended.add(cb); },
    offBgJobEnded(cb) { mon.ended.delete(cb); },
    addActiveBgJob(id) { mon.active.add(id); },
    getActiveBgJobsForSession() { return new Set(mon.active); },
    getActiveBgJobs() { return new Set(mon.active); },
    cleanupStaleJobs() {},
    wasSyncReturned() { return false; },
    markSyncReturnedJob() {},
    findTerminalByName(name) { return { name }; },
    getRecentExecutions() { return []; },
    listTerminals() { return []; },
    start() {}, stop() {},
    // The real one waits up to timeoutMs for a terminal event; here the script says what happens.
    async waitForNextBgJobEvent(_signal, _ms, sid) {
        const ev = mon.nextEvent;
        mon.nextEvent = null;
        if (!ev) return null;
        mon.active.delete(ev.jobId);
        for (const cb of [...mon.ended]) cb({ ...ev, sessionId: sid });
        return ev;
    },
};

function fakeStream(config, handlers = {}, signal) {
    requests.push({
        // Deep copy: the loop keeps mutating run.messages, and a shared reference would let the
        // assertions see the state of the array long after the request was sent.
        messages: JSON.parse(JSON.stringify(config.messages)),
        noTools: !!config.noTools,
        tools: config.tools ? config.tools.length : 0,
    });
    const step = script.shift() || { text: '', toolCalls: [], usage: null };
    if (step.abort) {
        const run = world && world.runs.get('s1');
        if (run && run.abortCtrl) run.abortCtrl.abort();
        throw new Error('aborted');
    }
    if (step.throw) throw new Error(step.throw);
    if (step.text) handlers.onDelta && handlers.onDelta(step.text);
    return Promise.resolve({
        toolCalls: step.toolCalls || [],
        usage: step.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        sentMessages: config.messages,
    });
}

const _load = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (request === '../tools/terminal-monitor') return monitor;
    if (request === '../api/adapter' && parent && /agent-loop\.js$/.test(parent.filename)) {
        return { streamChat: fakeStream };
    }
    return _load.call(this, request, parent, isMain);
};

const ROOT = path.join(__dirname, '..', '..');
const { initRegistry } = require(path.join(ROOT, 'src', 'providers'));
initRegistry([path.join(ROOT, 'src', 'providers')]);
const { AgentLoop } = require(path.join(ROOT, 'src', 'chat', 'agent-loop.js'));

// ── Harness ───────────────────────────────────────────────────────────────────────────────────
let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 300)));
    if (!cond) fails++;
}

function makeWorld(seed, overrides = {}, opts = {}) {
    CFG.clear();
    monitor.reset(opts.jobs || []);
    CFG.set('provider', 'deepseek');
    CFG.set('defaultModel', 'deepseek-flash');
    CFG.set('apiBaseUrl', 'https://api.deepseek.com');
    CFG.set('approvalMode', 'auto-edit');
    for (const [k, v] of Object.entries(overrides)) CFG.set(k, v);
    const events = [];
    const persisted = [];
    const sessions = [{ id: 's1', messages: [], apiMessages: [], lastPromptTokens: 0, lastEstTokens: 0, ctxEstScale: 0 }];
    const store = {
        get sessionId() { return 's1'; },
        all: () => sessions,
        ensure: async () => 's1',
        estScale: () => 3,
        loadApiMessages: () => seed.slice(),
        notePromptTokens() {},
        maybeAutoName: () => Promise.resolve(),
        async append(sid, user, asst, thoughts, usage, api) {
            persisted.push({ user, asst, usage, apiLen: Array.isArray(api) ? api.length : 0 });
            sessions[0].apiMessages = api || [];
        },
    };
    const exec = {
        logToolStart: (_run, tc) => JSON.parse(tc.args || '{}'),
        logToolResult: (_run, _tc, res) => String(res),
        execute: async (name, _args, _mode, run) => {
            if (name === 'read_file') return 'line one\nline two';
            // A background shell: the job becomes this run's own, which is what keeps the loop
            // waiting for it after the model has already answered.
            if (name === 'run_shell' && run) {
                run._sessionStartedBgJobs.add('deepseek-job-9');
                monitor.addActiveBgJob('deepseek-job-9');
            }
            // yield_turn arms the wake flag, exactly like the real executor does.
            if (name === 'yield_turn' && run) {
                run._yieldRequested = _args || {};
            }
            return 'ok';
        },
    };
    const runs = new Map();
    const loop = new AgentLoop({
        context: { secrets: { get: async () => 'sk-test' } },
        store,
        exec,
        getRun: (sid) => runs.get(sid),
        // Registered the way the provider registers it, so the turn takes its real path:
        // getRun misses, the loop asks for a run seeded from the store, and carries on.
        newRun: (sid, s) => {
            const created = {
                sid, messages: (s || []).slice(), reply: { user: '', asst: '', thoughts: '' },
                events: [], busy: false, _pendingBgJobEvents: [], _pendingWakeEvents: [],
                _pendingSkillInjections: [], lastRequestMessages: null, _iter: 0,
                // Jobs this run started, and the ones it is watching: the wait loop refuses to end
                // while either is alive, so the stand has to model them exactly like the provider.
                _sessionStartedBgJobs: new Set(opts.startedJobs || []),
                _monitoredBgJobs: null,
            };
            runs.set(sid, created);
            return created;
        },
        deleteRun: (sid) => runs.delete(sid),
        saveLastRequest: () => {},
        postToRun: (_run, m) => events.push(m),
        post: () => {},
        postSessionList: () => {},
        buildAttachment: () => null,
    });
    world = { loop, events, persisted, requests, runs };
    return world;
}

function usageEvents(events) {
    return events.filter((e) => e.type === 'usage');
}

(async () => {
    /* ── 1. A turn with one tool call: two requests, one tool result, everything charged once ── */
    {
        requests.length = 0;
        script = [
            { text: 'Working', toolCalls: [{ id: 'call_1', name: 'read_file', args: '{"path":"a.js"}' }],
              usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 50 } },
            { text: 'Done.', toolCalls: [],
              usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } },
        ];
        const w = makeWorld([{ role: 'user', content: 'hello' }]);
        await w.loop.handleSend('hello', [], null, { autoResume: false });

        ok('a tool turn makes two requests', requests.length === 2, String(requests.length));
        const second = requests[1].messages;
        const toolMsg = second.find((m) => m.role === 'tool');
        ok('the tool result reaches the next request', !!toolMsg && toolMsg.content === 'line one\nline two',
            toolMsg ? toolMsg.content : '(none)');
        const asstCalls = second.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
        ok('the assistant tool call is recorded', !!asstCalls && asstCalls.tool_calls[0].function.name === 'read_file',
            asstCalls ? JSON.stringify(asstCalls.tool_calls).slice(0, 120) : '(none)');
        const saved = w.persisted[w.persisted.length - 1];
        ok('the turn is persisted with its answer', !!saved && saved.asst === 'Working\n\nDone.', saved && saved.asst);
        ok('the saved history carries the whole turn', !!saved && saved.apiLen === 5, saved && String(saved.apiLen));
        ok('both requests are charged once', !!saved && saved.usage && saved.usage.total_tokens === 330,
            saved && JSON.stringify(saved.usage));
        const ue = usageEvents(w.events);
        ok('the footer hears about each request', ue.length === 2, String(ue.length));
        ok('the last event carries the turn total', ue.length === 2 && ue[1].usage.turn_usage.total_tokens === 330,
            ue.length === 2 ? JSON.stringify(ue[1].usage.turn_usage) : '');
        // The <ask> gate holds text back until it is finished; a gate the caller and the stream do
        // not share swallows the reply instead of showing it.
        const streamed = w.events.filter((e) => e.type === 'replyDelta').map((e) => e.text).join('');
        ok('the streamed text reaches the webview', streamed === 'Working\n\nDone.', JSON.stringify(streamed));
    }

    /* ── 2. An abort mid-stream ends the turn without an error card ─────────────────────────── */
    {
        requests.length = 0;
        script = [{ abort: true }];
        const w = makeWorld([{ role: 'user', content: 'hello' }]);
        let threw = null;
        try { await w.loop.handleSend('hello', [], null, { autoResume: false }); } catch (e) { threw = e; }
        ok('an abort does not throw out of the turn', threw === null, threw && threw.message);
        ok('the turn still ends cleanly', w.events.some((e) => e.type === 'replyEnd'));
        ok('an aborted turn shows no error card', !w.events.some((e) => e.type === 'error'));
        ok('an aborted turn is still persisted', w.persisted.length === 1, String(w.persisted.length));
    }

    /* ── 3. Force-final: the reply that never passes through the loop is charged too ─────────── */
    {
        requests.length = 0;
        script = [
            { text: '', toolCalls: [{ id: 'call_9', name: 'read_file', args: '{"path":"a.js"}' }],
              usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } },
            { text: 'Final answer.', toolCalls: [],
              usage: { prompt_tokens: 300, completion_tokens: 30, total_tokens: 330 } },
        ];
        const w = makeWorld([{ role: 'user', content: 'hello' }], { maxIterations: 1 });
        await w.loop.handleSend('hello', [], null, { autoResume: false });

        ok('the force-final reply is sent without tools', requests.some((r) => r.noTools === true),
            requests.map((r) => r.noTools).join(','));
        const saved = w.persisted[w.persisted.length - 1];
        ok('the force-final text is the turn\'s answer', !!saved && saved.asst === 'Final answer.', saved && saved.asst);
        ok('the saved turn includes the force-final request', !!saved && saved.usage.total_tokens === 435,
            saved && JSON.stringify(saved.usage));
        const ue = usageEvents(w.events);
        ok('the force-final request reports itself', ue.length === 2, String(ue.length));
        ok('and the turn total includes it', ue.length === 2 && ue[1].usage.turn_usage.total_tokens === 435,
            ue.length === 2 ? JSON.stringify(ue[1].usage.turn_usage) : '');
    }

    /* ── 4. A running job the model did not start does not hold the turn ────────────────────── */
    {
        requests.length = 0;
        script = [{ text: 'All set.', toolCalls: [],
                    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }];
        const w = makeWorld([{ role: 'user', content: 'go' }], {}, { jobs: ['deepseek-job-7'] });
        await w.loop.handleSend('go', [], null, { autoResume: false });
        ok('a reply that is already final does not wait', requests.length === 1, String(requests.length));
        ok('and the turn ends with that answer', w.persisted[w.persisted.length - 1].asst === 'All set.');
    }

    /* ── 5. A job the turn started keeps the loop alive until it reports ────────────────────── */
    {
        requests.length = 0;
        script = [
            { text: '', toolCalls: [{ id: 'call_bg', name: 'run_shell', args: '{"command":"start"}' }],
              usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } },
            { text: 'Started it.', toolCalls: [],
              usage: { prompt_tokens: 25, completion_tokens: 3, total_tokens: 28 } },
            { text: 'Done, exit 0.', toolCalls: [],
              usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 } },
        ];
        const w = makeWorld([{ role: 'user', content: 'go' }]);
        monitor.setNextEvent({ jobId: 'deepseek-job-9', exitCode: 0, durationMs: 1500, output: 'ok' });
        await w.loop.handleSend('go', [], null, { autoResume: false });
        ok('the turn waits for the job it started', requests.length === 3, String(requests.length));
        const third = JSON.stringify(requests[2].messages);
        ok('the job result reaches the model', third.includes('deepseek-job-9') && third.includes('Exit code: 0'),
            third.slice(0, 200));
        ok('the final answer is kept', w.persisted[w.persisted.length - 1].asst === 'Started it.\n\nDone, exit 0.',
            w.persisted[w.persisted.length - 1].asst);
    }

    /* ── 6. yield_turn: the turn suspends and stops asking ───────────────────────────────────── */
    {
        requests.length = 0;
        script = [
            { text: 'Suspending.', toolCalls: [{ id: 'call_y1', name: 'yield_turn',
                args: '{"reason":"waiting for CI","watcherIds":["w1"]}' }],
              usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
            // A second answer must never be requested: the turn is asleep.
            { text: 'should not happen', toolCalls: [],
              usage: { prompt_tokens: 99, completion_tokens: 9, total_tokens: 108 } },
        ];
        const w = makeWorld([{ role: 'user', content: 'watch it' }]);
        await w.loop.handleSend('watch it', [], null, { autoResume: false });
        ok('a yield makes no further requests', requests.length === 1, String(requests.length));
        ok('the panel says it suspended', w.events.some((e) => e.type === 'status' && /Suspended/.test(e.text || '')),
            w.events.filter((e) => e.type === 'status').map((e) => e.text).join(' | '));
        ok('the parting message is kept', w.persisted[w.persisted.length - 1].asst === 'Suspending.',
            w.persisted[w.persisted.length - 1].asst);
    }

    /* ── 7. A silent yield is nudged once for a summary, then suspends ───────────────────────── */
    {
        requests.length = 0;
        script = [
            { text: '', toolCalls: [{ id: 'call_y2', name: 'yield_turn',
                args: '{"reason":"waiting","watcherIds":["w2"]}' }],
              usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
            { text: 'Waiting for the build.', toolCalls: [{ id: 'call_y3', name: 'yield_turn',
                args: '{"reason":"waiting","watcherIds":["w2"]}' }],
              usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } },
        ];
        const w = makeWorld([{ role: 'user', content: 'watch it' }]);
        await w.loop.handleSend('watch it', [], null, { autoResume: false });
        ok('a silent yield costs one nudge', requests.length === 2, String(requests.length));
        const second = JSON.stringify(requests[1].messages);
        ok('the nudge asks for a parting message', second.includes('produced NO user-facing text'),
            second.slice(0, 160));
        ok('the summary arrives before the sleep',
            w.persisted[w.persisted.length - 1].asst === 'Waiting for the build.',
            w.persisted[w.persisted.length - 1].asst);
        ok('and the turn does suspend', w.events.some((e) => e.type === 'status' && /Suspended/.test(e.text || '')));
    }

    /* ── 8. Compaction inside a turn: the summary replaces the head and is charged ───────────── */
    {
        requests.length = 0;
        script = [{ text: 'Done.', toolCalls: [],
                    usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 } }];
        const seed = [];
        for (let i = 0; i < 40; i++) {
            // Dense enough that the measure passes the 8k budget the stand sets below: the drop
            // inside autoCompact is decided by tokens, not by the message count that triggers it.
            seed.push({ role: i % 2 ? 'assistant' : 'user', content: `message ${i} `.repeat(130) });
        }
        const checkpoint = ['## Where we are', 'x'.repeat(120), '## What changed', 'y'.repeat(120),
                            '## Open questions', 'z'.repeat(120), '## Next step', 'w'.repeat(120)].join('\n\n');
        const realFetch = global.fetch;
        let summaryCalls = 0;
        global.fetch = async () => {
            summaryCalls++;
            return {
                ok: true, status: 200,
                json: async () => ({
                    choices: [{ message: { content: checkpoint } }],
                    usage: { prompt_tokens: 500, completion_tokens: 80, total_tokens: 580 },
                }),
            };
        };
        const w = makeWorld(seed.slice(), { compactBudgetTokens: 8000, compactKeepTail: 5 });
        try {
            await w.loop.handleSend('go', [], null, { autoResume: false });
        } finally {
            // A throwing turn must not leave the fake installed for the scenarios after this one.
            global.fetch = realFetch;
        }

        ok('the summariser is called once', summaryCalls === 1, String(summaryCalls));
        ok('the request after it carries the checkpoint',
            JSON.stringify(requests[0].messages).includes('## Where we are'));
        ok('and the head is gone', requests[0].messages.length < seed.length,
            String(requests[0].messages.length));
        const saved = w.persisted[w.persisted.length - 1];
        ok('the summary is charged to the turn', !!saved && saved.usage.total_tokens === 130 + 580,
            saved && JSON.stringify(saved.usage));
        ok('the panel is told what happened',
            w.events.some((e) => e.type === 'systemNotice' && e.kind === 'compact'));
    }

    /* ── 9. The emergency ladder and nuclear fallback keep the turn alive ────────────────────── */
    {
        requests.length = 0;
        script = [{ text: 'Still here.', toolCalls: [],
                    usage: { prompt_tokens: 90, completion_tokens: 5, total_tokens: 95 } }];
        const seed = [];
        for (let i = 0; i < 40; i++) {
            seed.push({ role: i % 2 ? 'assistant' : 'user', content: `bulk ${i} `.repeat(130) });
        }
        // A high budget keeps the ordinary squeeze out of the way; a low hard limit is what the
        // pre-flight cap sees, so the ladder and then the nuclear fallback have to run.
        const w = makeWorld(seed.slice(), { compactBudgetTokens: 900000, compactHardLimitShare: 0.001 });
        await w.loop.handleSend('go', [], null, { autoResume: false });
        const texts = w.events.filter((e) => e.type === 'status').map((e) => e.text || '');
        ok('the ladder or the nuclear fallback ran', texts.some((t) => /emergency|Nuclear/i.test(t)),
            texts.join(' | '));
        ok('the request that follows is small', requests[0].messages.length < 10,
            String(requests[0].messages.length));
        ok('the turn still answers', w.persisted[w.persisted.length - 1].asst === 'Still here.');
    }

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
