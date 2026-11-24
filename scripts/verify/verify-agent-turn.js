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

function makeWorld(seed, overrides = {}) {
    CFG.clear();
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
        execute: async (name) => (name === 'read_file' ? 'line one\nline two' : 'ok'),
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
        ok('the turn is persisted with its answer', !!saved && saved.asst === 'WorkingDone.', saved && saved.asst);
        ok('the saved history carries the whole turn', !!saved && saved.apiLen === 5, saved && String(saved.apiLen));
        ok('both requests are charged once', !!saved && saved.usage && saved.usage.total_tokens === 330,
            saved && JSON.stringify(saved.usage));
        const ue = usageEvents(w.events);
        ok('the footer hears about each request', ue.length === 2, String(ue.length));
        ok('the last event carries the turn total', ue.length === 2 && ue[1].usage.turn_usage.total_tokens === 330,
            ue.length === 2 ? JSON.stringify(ue[1].usage.turn_usage) : '');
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

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
