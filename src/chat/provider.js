// ChatViewProvider: thin coordinator that wires SessionStore, ToolExecutor,
// and AgentLoop together and owns the VS Code webview/panel binding.
//
// Architecture (hot-pluggable, DI-style):
//
//   ChatViewProvider
//     +-- SessionStore   (src/chat/session-store.js)   -- persistence
//     +-- ToolExecutor   (src/chat/tool-executor.js)   -- tool registry
//     +-- AgentLoop      (src/chat/agent-loop.js)      -- agentic while-loop
//
// To swap any layer, replace the class and pass it via constructor opts.
'use strict';

const vscode = require('vscode');
const path   = require('path');
const fs     = require('fs');
const { setViewHidden } = require('./ui-state');

const { Logger }           = require('../logger');
const { wsRoot, resolvePath, findContainingFolder } = require('../utils/paths');
const { openFile }         = require('./openFile');
const { buildWebviewHtml, buildSidebarHintHtml } = require('../webview/html');
const { buildTime } = require('../utils/build-info');
const { mcpManager }       = require('../mcp');

const { SessionStore, _editTargetIndex, _userPromptIndices, _editDroppedTurns } = require('./session-store');
const { serializePendingMap } = require('./pending-edits');

/**
 * Model-written session titles and a user-typed subject are interpolated into a prompt template
 * that spells out the hand-off protocol. A quote or an angle bracket would end the attribute and
 * let the text leak into the example, so both are flattened before they get there.
 */
function _promptSafe(s) {
    return String(s || '').replace(/[<>"\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}
const { ToolExecutor } = require('./tool-executor');
const { chatToolsFromSettings, chatSystemPrompt, resolveInteractionMode, buildCompactApiConfig } = require('./compact-request');
const { AgentLoop }    = require('./agent-loop');
const { readCompactPolicy } = require('./compact-policy');
const { t, tf }             = require('../utils/strings');

// ─── Module-level constants ───────────────────────────────────────────────────
/** Maximum bytes of file content attached via the Explorer context menu. */
const MAX_FILE_ATTACH_BYTES = 65536;
/** Directory / file names skipped when building a folder file-tree chip. */
const FOLDER_TREE_SKIP = new Set([
    'node_modules', '.git', 'dist', 'out', 'build',
    '__pycache__', '.venv', 'venv', '.next', 'coverage', '.turbo',
]);
const { fetchBalance, resolveProviderConfig } = require('../api/adapter');
const { str } = require('../utils/settings');
const { testConnection: testAnthropicConnection } = require('../api/anthropic-client');
const { resolveContextRef } = require('./context-refs');

class ChatViewProvider {
    static viewType = 'deepseek.chatView';

    constructor(context) {
        this._context    = context;
        this._view       = null;       // most-recently-active WebviewView
        this._views      = new Set();  // all live WebviewView instances
        this._panel      = null;
        this._runs       = new Map();
        // Snapshot of the messages the last request actually carried, per session. The run
        // holding it is reaped at the end of each turn, yet a manual `/compact` happens
        // between turns — without this it could only rebuild an approximate prefix.
        this._lastRequestBySession = new Map();
        // pendingEdits live at the *session* level (not the per-turn run) so
        // that the review panel stays clickable after the agent's reply ends
        // and the run is reaped by AgentLoop.
        this._pendingEditsBySession = new Map();
        // One discussion per window: whose hand-off we are waiting for, the subject and the
        // brief waiting to be delivered. Persisted so a reload does not silently end it.
        this._discussion = context.globalState.get('deepseekAgent.discussion', null) || null;

        this._store = new SessionStore(context.globalState, {
            // Heavy history goes to disk here; the Memento keeps the index (see session-storage.js).
            dir:          context.globalStorageUri && context.globalStorageUri.fsPath,
            getCurrentWs: () => this._currentWs(),
            post:         (msg) => this._post(msg),
            getBusy:      (id)  => !!this._runs.get(id)?.busy,
            onDeleteRun:  (id)  => {
                const run = this._runs.get(id);
                if (run) { run.discarded = true; try { run.abortCtrl?.abort(); } catch {} this._runs.delete(id); }
                // Session was deleted → drop its pending edits map too.
                this._pendingEditsBySession.delete(id);
                this._lastRequestBySession.delete(id);
                // Also cancel any armed wake watchers for the session.
                try { require('./wake-scheduler').cancelAll(id); } catch {}
            },
        });

        // Warm the session this window will open, so the first turn reads memory instead of disk.
        this._store.preloadActive();

        // Switching folders changes which sessions the sidebar is supposed to show. Nothing else
        // would post at that moment, and the delta guard would drop a no-op post anyway.
        this._context.subscriptions.push(
            vscode.workspace.onDidChangeWorkspaceFolders(() => this._store.postList()),
        );

        this._exec = new ToolExecutor(context, {
            postToRun: (run, msg) => this._runPost(run, msg),
            post:      (msg)      => this._post(msg),
            /* Confirmation toasts name the session and its turn number; the executor has no
               store of its own, so the provider hands it a tiny id → info lookup. */
            sessionInfo: (sid) => {
                try {
                    const s = (this._store.all() || []).find(x => x.id === sid);
                    return s ? { title: s.title || '', turns: (s.totals && s.totals.turns) || 0 } : null;
                } catch { return null; }
            },
        });

        this._balanceLastAt = 0; // timestamp of last successful balance fetch

        this._loop = new AgentLoop({
            context,
            store:           this._store,
            exec:            this._exec,
            getRun:          (sid) => this._runs.get(sid),
            newRun:          (sid, seed) => this._newRun(sid, seed),
            deleteRun:       (sid) => this._runs.delete(sid),
            saveLastRequest: (sid, msgs) => this._lastRequestBySession.set(sid, msgs),
            postToRun:       (run, msg) => this._runPost(run, msg),
            post:            (msg) => this._post(msg),
            postSessionList: () => this._store.postList(),
            buildAttachment: () => this._buildAttachmentBlock(),
            onHandoff:       (sid, h) => this._onHandoff(sid, h),
        });

        const wsR = wsRoot();
        if (wsR) mcpManager.init(wsR).catch(e => Logger.info('MCP_INIT_ERROR', { message: e.message }));

        // Wake-scheduler: declarative watchers fire autoResume() to wake suspended sessions.
        try { require('./wake-scheduler').attach(this); }
        catch (e) { Logger.info('WAKE_SCHEDULER_ATTACH_ERROR', { message: e.message }); }
    }

    /** Resolves once the store is usable — i.e. the v1 → v2 migration has finished. */
    async ready() {
        await this._store.ready();
    }

    /** Second attempt after the user asked for it; throws if it fails again. */
    async retryMigration() {
        await this._store.retryMigration();
    }

    /**
     * Wake-scheduler entry point. Called when a registered watcher fires.
     * Queues the digest as a pending wake-event and dispatches a turn (or
     * piggy-backs on the currently-busy run if one is in flight).
     */
    async autoResume(sessionId, evidence) {
        if (!sessionId || !evidence) return;
        try {
            const live = this._runs.get(sessionId);
            if (live && live.busy) {
                // A turn is already running for this session — just enqueue;
                // the agent loop picks it up at the top of the next iteration.
                live._pendingWakeEvents = live._pendingWakeEvents || [];
                live._pendingWakeEvents.push(evidence);
                Logger.info('AUTO_RESUME_PIGGYBACK', { sid: sessionId, watcherId: evidence.watcherId });
                return;
            }
            // Reuse an existing (but idle) run if one is present — e.g. the run
            // that just yielded/suspended this turn. Calling _newRun() here would
            // overwrite it in _runs and discard its in-memory state (toolCache,
            // pending edits, queued events) and could desync the live history
            // against the persisted store. Only hydrate a fresh run from the
            // SessionStore when no run object exists at all.
            let run = live;
            if (run) {
                run._pendingWakeEvents = run._pendingWakeEvents || [];
                run._pendingWakeEvents.push(evidence);
            } else {
                // Race guard: a watcher can fire after the session was deleted
                // (onDeleteRun cancels watchers, but the fire may already be in
                // flight). loadApiMessages() would then return [] and the
                // resumed turn could re-persist a phantom record for the
                // deleted session. Bail out if the session no longer exists.
                const exists = this._store.all().some(s => s.id === sessionId);
                if (!exists) {
                    Logger.info('AUTO_RESUME_SESSION_GONE', { sid: sessionId, watcherId: evidence.watcherId });
                    return;
                }
                const seed = this._store.loadApiMessages(sessionId);
                run = this._newRun(sessionId, seed);
                run._pendingWakeEvents = [evidence];
            }
            Logger.info('AUTO_RESUME_DISPATCH', {
                sid: sessionId,
                watcherId: evidence.watcherId,
                trigger:   evidence.trigger,
            });
            // Fire-and-forget; handleSend manages its own busy flag and cleanup.
            this._loop.handleSend(null, [], null, {
                autoResume: {
                    sid: sessionId,
                    watcherId: evidence.watcherId,
                    trigger:   evidence.trigger,
                },
            }).catch(e => Logger.info('AUTO_RESUME_HANDLE_ERROR', { message: e.message }));
        } catch (e) {
            Logger.info('AUTO_RESUME_ERROR', { sid: sessionId, message: e.message });
        }
    }

    _newRun(sessionId, seedMessages = []) {
        // Reuse (or lazily create) the per-session pendingEdits map so the
        // review panel survives the run-reaping at end-of-turn.
        if (!this._pendingEditsBySession.has(sessionId)) {
            this._pendingEditsBySession.set(sessionId, new Map());
        }
        const run = {
            sessionId,
            messages:      seedMessages.length ? seedMessages.slice() : [],
            // The request the previous turn put on the wire, when the session has one. The first
            // auto-compaction of a turn fires before that turn has sent anything, and without this
            // it rebuilds the prefix instead of replaying it -- paying full price for the whole
            // history. Nothing is trusted merely for being here: compact.js compares the snapshot
            // against the live history and falls back to a rebuild once the two diverge.
            lastRequestMessages: this._lastRequestBySession.get(sessionId) || null,
            abortCtrl:     null,
            reply:         { user: '', asst: '', thoughts: '' },
            busy:          false,
            events:        [],
            toolCache:     new Map(),
            turnSnapshots: new Map(),
            pendingEdits:  this._pendingEditsBySession.get(sessionId), // shared ref
            plan:          null,
            planUpdatedIter: -1,
        };
        this._runs.set(sessionId, run);
        return run;
    }

    /** Get the live pendingEdits map for a session, even after the run is reaped. */
    _pendingFor(sessionId) {
        if (!sessionId) return null;
        return this._pendingEditsBySession.get(sessionId) || null;
    }

    /**
     * Lookup helper used by the `deepcopilot-before:` TextDocumentContentProvider
     * registered in extension.js. Returns the pre-edit snapshot for a file in a
     * given session, or an empty string when unavailable (file was new).
     */
    getPendingBefore(sessionId, absPath) {
        const map = this._pendingFor(sessionId);
        if (!map) return '';
        const entry = map.get(absPath);
        if (!entry) return '';
        return typeof entry.before === 'string' ? entry.before : '';
    }

    _runPost(run, msg) {
        run.events.push(msg);
        if (run.sessionId === this._store.sessionId) this._post(msg);
        if (msg.type === 'usage') this._refreshBalance(false);
    }

    _activeRun() {
        const sid = this._store.sessionId;
        return sid ? (this._runs.get(sid) || null) : null;
    }

    _currentWs() {
        const f = vscode.workspace.workspaceFolders;
        return (f && f[0]?.uri?.fsPath) || '';
    }

    get _activeWebview() { return this._panel?.webview || this._view?.webview || null; }

    resolveWebviewView(webviewView) {
        this._view = webviewView;
        this._views.add(webviewView);
        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this._context.extensionUri, 'media'),
                vscode.Uri.joinPath(this._context.extensionUri, 'imgs'),
            ],
        };
        // Show a minimal launcher page instead of the full chat UI.
        // The full chat is only available in the editor-area tab (status bar).
        webviewView.webview.html = buildSidebarHintHtml(webviewView.webview, this._context.extensionUri);
        webviewView.webview.onDidReceiveMessage(msg => this._onMessage(msg));
        webviewView.onDidDispose(() => {
            this._views.delete(webviewView);
            if (this._view === webviewView) {
                this._view = this._views.size ? [...this._views][this._views.size - 1] : null;
            }
        });
    }

    bindPanel(panel) {
        this._panel = panel;
        panel.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this._context.extensionUri, 'media'),
                vscode.Uri.joinPath(this._context.extensionUri, 'imgs'),
            ],
        };
        panel.webview.html = buildWebviewHtml(panel.webview, this._context.extensionUri, this._buildInfo());
        panel.webview.onDidReceiveMessage(msg => this._onMessage(msg));
        panel.onDidDispose(() => {
            if (this._panel === panel) this._panel = null;
            /* The hidden flag came from that webview; forget it so an unfocused window later
               does not act on a stale "minimised" state after the panel was closed. */
            setViewHidden(false);
        });
    }

    /* Version comes from package.json, the build time from the shared helper — one source for
       both the settings footer and the startup log. */
    _buildInfo() {
        const pkg = (this._context.extension && this._context.extension.packageJSON) || {};
        return { version: pkg.version || 'unknown', when: buildTime() };
    }

    async _onMessage(msg) {
        switch (msg.type) {
            case 'getPricingMode': {
                try {
                    const cfg = vscode.workspace.getConfiguration('deepseekAgent');
                    const provider = str(cfg.get('provider')) || 'deepseek';
                    const mName = require('../providers').resolveModel(provider, str(cfg.get('defaultModel')));
                    const { getPricingMode } = require('../pricing');
                    this._post({ type: 'pricingMode', mode: getPricingMode(mName) });
                } catch { /* decorative: never break the UI over a price lookup */ }
                break;
            }
            case 'ready': {
                const cfg = vscode.workspace.getConfiguration('deepseekAgent');
                // Push the dynamic provider registry first so the webview can
                // build its model picker / settings dropdown from real data
                // rather than the previously-hardcoded JS objects.
                try {
                    const { listProviders } = require('../providers');
                    this._post({ type: 'providersInfo', providers: listProviders() });
                } catch { /* registry failure shouldn't break the chat UI */ }
                const provider = str(cfg.get('provider')) || 'deepseek';
                this._post({
                    type: 'modelInfo',
                    provider: provider,
                    // The model comes from the provider definition unless the user set
                    // an override that belongs to the active provider.
                    model: require('../providers').resolveModel(provider, str(cfg.get('defaultModel'))),
                    interactionMode: str(cfg.get('interactionMode')) || 'agent',
                    approvalMode: str(cfg.get('approvalMode')) || 'manual',
                    fastThinking: !!cfg.get('fastThinking'),
                    notifyOnTurnEnd: cfg.get('notifyOnTurnEnd') !== false,
                });
                // Hourly vendors (DeepSeek) price by the clock, so the footer
                // needs an initial mode; the webview refreshes it on a timer.
                try {
                    const { getPricingMode } = require('../pricing');
                    const mName = require('../providers').resolveModel(provider, str(cfg.get('defaultModel')));
                    this._post({ type: 'pricingMode', mode: getPricingMode(mName) });
                } catch { /* decorative: a pricing lookup must not break startup */ }
                // The webview boots with an empty list, so its first list message must be the
                // whole thing; later ones are deltas against it.
                this._store.postList(true);
                // Same for the discussion panel: a reload must not hide a running discussion.
                this._postDiscussion();
                if (!this._store.sessionId) {
                    try {
                        // Open the session of THIS workspace: the last one activated
                        // here, else the most recently updated one. Taking the newest
                        // session of any workspace is how another project's chat used
                        // to appear. No session here means an empty view.
                        const session = this._store.workspaceSession();
                        if (session) {
                            // _loadSession restores the history and replays whatever
                            // the live run has buffered (it posts the list itself).
                            await this._loadSession(session.id);
                        } else {
                            this._store.postList();
                            this._post({ type: 'sessionLoaded', id: null, messages: [] });
                        }
                    } catch {
                        this._store.postList();
                        this._post({ type: 'sessionLoaded', id: null, messages: [] });
                    }
                } else {
                    // The webview is rebuilt from scratch every time the panel is
                    // reopened, while the store still remembers the session. Without
                    // restoring it the chat area came up empty — the session list
                    // showed it as active — and the ring kept quoting numbers for a
                    // conversation that was not on screen. _loadSession also replays
                    // the buffered events, so a panel reopened mid-turn catches up
                    // with the turn in flight.
                    try {
                        await this._loadSession(this._store.sessionId);
                    } catch {
                        this._store.postList();
                    }
                }
                // Fill the footer ring right away. Previously it stayed at "--"
                // until the user clicked it or a turn pushed new numbers.
                this._pushCtxUsage();
                this._refreshBalance(false);
                // Push discovered skills to the webview for slash-command autocomplete.
                // NOTE: content is intentionally omitted here — the webview only needs name/desc/hint
                // for the popup UI. When the user sends a skill, provider.js re-reads the full
                // content from disk via discoverSkills() using msg.skillName as the key.
                try {
                    const { discoverSkills } = require('../skills');
                    /* Only skills applicable to this workspace (applies_to) are offered; the same
                       filter guards the system-prompt index and skill_invoke. */
                    const skills = discoverSkills(wsRoot()).map(s => ({ name: s.name, desc: s.desc, hint: s.hint }));
                    /* Always posted, even when empty: a workspace without applicable skills must
                       clear whatever list the webview kept from before. */
                    this._post({ type: 'skillList', skills });
                } catch { /* non-fatal: skill discovery failures must not break startup */ }
                // Issue #97: push the current active editor as the initial chip
                // so users see context immediately after the webview boots,
                // without having to click into the editor first.
                try { this.attachLiveSelection(vscode.window.activeTextEditor); } catch { /* non-fatal */ }
                break;
            }
            case 'balanceRefresh': this._refreshBalance(true); break;
            case 'sessionList':    this._store.postList(true); break;
            case 'sessionLoad': {
                await this._loadSession(msg.id);
                // The ring describes a session, not the panel: without this the
                // footer kept the previous session's numbers until a turn or a
                // popup refresh happened to push new ones.
                this._pushCtxUsage();
                break;
            }
            case 'sessionNew': {
                this._store.newSession();
                this._pushCtxUsage();
                break;
            }
            case 'sessionDelete': {
                await this._store.delete(msg.id);
                this._pushCtxUsage();
                break;
            }
            case 'sessionRename':  this._store.rename(msg.id, msg.title); break;
            case 'sessionPin':     this._store.pin(msg.id); break;
            case 'sessionUnread':  this._store.unread(msg.id); break;
            case 'sessionArchive': this._store.archive(msg.id); break;

            // Issue #142 P3-3: webview pull for footer context ring.
            // When the user opens the context popup between turns (no live
            // run), _lastCtx is stale/zero — the webview posts this message
            // and we compute a fresh value from the persisted store.
            case 'getCtxUsage': {
                this._pushCtxUsage();
                break;
            }

            // ─── Pending edits panel (Copilot-style review of agent writes) ───
            case 'keepEdit':        this._handlePendingEdit('keep',    msg.path, msg.sid); break;
            case 'keepAllEdits':    this._handlePendingEdit('keepAll', undefined, msg.sid); break;
            case 'discardEdit':     this._handlePendingEdit('discard', msg.path, msg.sid); break;
            case 'discardAllEdits': this._handlePendingEdit('discardAll', undefined, msg.sid); break;
            case 'openEditDiff':    await this._handleOpenEditDiff(msg.path); break;

            case 'setInteractionMode': {
                const cfg = vscode.workspace.getConfiguration('deepseekAgent');
                cfg.update('interactionMode', msg.mode, vscode.ConfigurationTarget.Global)
                    .then(() => this._post({ type: 'modelInfo', interactionMode: msg.mode }));
                break;
            }
            case 'setMode': {
                const cfg = vscode.workspace.getConfiguration('deepseekAgent');
                cfg.update('approvalMode', msg.mode, vscode.ConfigurationTarget.Global)
                    .then(() => this._post({ type: 'modelInfo', approvalMode: msg.mode }));
                break;
            }
            case 'setFastThinking': {
                const cfg = vscode.workspace.getConfiguration('deepseekAgent');
                cfg.update('fastThinking', !!msg.value, vscode.ConfigurationTarget.Global)
                    .then(() => this._post({ type: 'modelInfo', fastThinking: !!msg.value }));
                break;
            }
            case 'setNotifyOnTurnEnd': {
                const cfg = vscode.workspace.getConfiguration('deepseekAgent');
                cfg.update('notifyOnTurnEnd', !!msg.value, vscode.ConfigurationTarget.Global)
                    .then(() => this._post({ type: 'modelInfo', notifyOnTurnEnd: !!msg.value }))
                    .catch(() => {});
                break;
            }
            case 'setModel': {
                const cfg = vscode.workspace.getConfiguration('deepseekAgent');
                cfg.update('defaultModel', msg.model, vscode.ConfigurationTarget.Global)
                    .then(() => this._post({ type: 'modelInfo', model: msg.model }));
                break;
            }
            case 'openApiSettings': {
                const cfg       = vscode.workspace.getConfiguration('deepseekAgent');
                const dsKey     = await this._context.secrets.get('deepseekAgent.apiKey') || '';
                const baseUrl   = str(cfg.get('apiBaseUrl'));
                const provider  = str(cfg.get('provider')) || 'deepseek';
                const rawWsProvider = str(cfg.get('webSearchProvider'));
                // 'tavily' from an older settings file: that backend is gone, so treat it as auto.
                const wsProvider = rawWsProvider === 'tavily'
                    ? 'auto'
                    : (['auto', 'deepseek', 'free', 'duckduckgo', 'bing'].includes(rawWsProvider) ? rawWsProvider : 'auto');
                const maskKey   = (k) => k ? (k.slice(0, 6) + '...' + k.slice(-4)) : '';
                this._post({
                    type:              'settingsLoaded',
                    dsKeySet:          !!dsKey,
                    dsKeyHint:         maskKey(dsKey),
                    baseUrl:           baseUrl,
                    provider:          provider,
                    webSearchProvider: wsProvider,
                });
                break;
            }
            case 'testApiKey': {
                const which = msg.which; // 'ds'
                const t0    = Date.now();
                if (which === 'ds') {
                    const testKey = msg.key || (await this._context.secrets.get('deepseekAgent.apiKey') || '');
                    const cfg     = vscode.workspace.getConfiguration('deepseekAgent');
                    const provider = msg.provider || str(cfg.get('provider')) || 'deepseek';
                    const resolved = resolveProviderConfig(provider, msg.baseUrl || str(cfg.get('apiBaseUrl')), '');
                    if (!testKey && !resolved.noApiKey) {
                        this._post({ type: 'testApiKeyResult', which, ok: false, error: 'No API key set' });
                        break;
                    }
                    try {
                        let result;
                        if (provider === 'anthropic') {
                            // Use the native Anthropic SDK for the test — avoids replicating
                            // the SDK's internal header/URL handling in raw HTTP.
                            result = await testAnthropicConnection({
                                apiKey:  testKey,
                                baseUrl: resolved.baseUrl,
                                model:   resolved.model,
                            });
                        } else {
                            const https = require('https');
                            const http  = require('http');
                            const base  = resolved.baseUrl.replace(/\/$/, '');
                            const urlObj = new URL(base + '/chat/completions');
                            const tokenKey = resolved.useMaxCompletionTokens ? 'max_completion_tokens' : 'max_tokens';
                            // Token budget for the test ping:
                            //   1. Use provider-declared testConnectionMaxTokens if set (e.g. Anthropic rejects < 64)
                            //   2. Reasoning models (useMaxCompletionTokens) need room for reasoning budget → 2048
                            //   3. Everything else: 1 token is enough to confirm reachability
                            const tokenBudget = resolved.testConnectionMaxTokens ?? (resolved.useMaxCompletionTokens ? 2048 : 1);
                            const body   = JSON.stringify({ model: resolved.model, messages: [{ role: 'user', content: 'hi' }], [tokenKey]: tokenBudget });
                            const isHttps = urlObj.protocol === 'https:';
                            result = await new Promise((resolve) => {
                                const req = (isHttps ? https : http).request({
                                    hostname: urlObj.hostname,
                                    port:     urlObj.port || (isHttps ? 443 : 80),
                                    path:     urlObj.pathname,
                                    method:   'POST',
                                    headers:  {
                                        'Authorization':  `Bearer ${testKey || 'no-key'}`,
                                        'Content-Type':   'application/json',
                                        'Content-Length': Buffer.byteLength(body),
                                    },
                                    timeout:  10000,
                                }, (res) => {
                                    let raw = '';
                                    res.on('data', c => { raw += c; });
                                    res.on('end', () => {
                                        if (res.statusCode === 200 || res.statusCode === 201) { resolve({ ok: true }); return; }
                                        try {
                                            const d = JSON.parse(raw);
                                            resolve({ ok: false, error: (d.error && d.error.message) || `HTTP ${res.statusCode}` });
                                        } catch { resolve({ ok: false, error: `HTTP ${res.statusCode}` }); }
                                    });
                                    res.on('error', e => resolve({ ok: false, error: e.message }));
                                });
                                req.on('error', e => resolve({ ok: false, error: e.message }));
                                req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'Timeout' }); });
                                req.write(body);
                                req.end();
                            });
                        }
                        this._post({ type: 'testApiKeyResult', which, ok: result.ok, latency: Date.now() - t0, error: result.error });
                    } catch (e) {
                        this._post({ type: 'testApiKeyResult', which, ok: false, error: e.message });
                    }
                }
                break;
            }
            case 'saveApiSettings': {
                const cfg = vscode.workspace.getConfiguration('deepseekAgent');
                if (msg.dsKey) {
                    await this._context.secrets.store('deepseekAgent.apiKey', msg.dsKey);
                }
                if (msg.provider) {
                    await cfg.update('provider', msg.provider, vscode.ConfigurationTarget.Global);
                }
                if (msg.webSearchProvider && ['auto', 'deepseek', 'free', 'duckduckgo', 'bing'].includes(msg.webSearchProvider)) {
                    await cfg.update('webSearchProvider', msg.webSearchProvider, vscode.ConfigurationTarget.Global);
                }
                // If the UI sent the currently selected model alongside the provider,
                // persist it so deepseekAgent.defaultModel is always consistent.
                if (msg.model) {
                    await cfg.update('defaultModel', msg.model, vscode.ConfigurationTarget.Global);
                }
                if (typeof msg.baseUrl === 'string') {
                    // Save an empty string when the URL matches the provider's preset URL,
                    // so that switching the provider later always resolves the correct default.
                    await cfg.update('apiBaseUrl', msg.baseUrl.trim().replace(/\/$/, ''), vscode.ConfigurationTarget.Global);
                }
                this._refreshBalance(true);
                break;
            }
            case 'openExternal': {
                const rawUrl = String(msg.url || '');
                if (/^https?:\/\//.test(rawUrl)) {
                    vscode.env.openExternal(vscode.Uri.parse(rawUrl));
                }
                break;
            }
            case 'openFile':        openFile(msg.path, msg.line); break;
            case 'send': {
                // Issue #142 P3-1/P3-4/P3-5: slash commands handled locally
                // (never sent to the LLM).
                const rawText = String(msg.text || '').trim();
                if (/^\/compact(\s|$)/.test(rawText)) {
                    const focus = rawText.replace(/^\/compact\s*/, '').trim();
                    await this._handleCompactCommand(focus);
                    break;
                }
                if (/^\/context(\s|$)/.test(rawText)) {
                    await this._handleContextCommand();
                    break;
                }
                if (/^\/fork(\s|$)/.test(rawText)) {
                    const title = rawText.replace(/^\/fork\s*/, '').trim();
                    await this._handleForkCommand(title);
                    break;
                }
                // Same command without the popup: typing `#discuss …` and pressing Enter works too.
                if (/^#discuss(\s|$)/.test(rawText)) {
                    await this._handleDiscussCommand(rawText.replace(/^#discuss\s*/, '').trim());
                    break;
                }
                // The hash form works the same way: typing it and pressing Enter must not depend on
                // picking the popup entry first — that is a convenience, not the contract.
                if (/^#discuss(\s|$)/.test(rawText)) {
                    await this._handleDiscussCommand(rawText.replace(/^#discuss\s*/, '').trim());
                    break;
                }
                /* A skill can be typed by hand too: `/skill:<name> [question]` (chosen via
                   `/skills` or typed literally). The token is stripped from the visible text;
                   the rest becomes the user's argument. A staged chip arrives as msg.skillName
                   with msg.text already holding only the question. */
                let sendText = msg.text;
                let skillName = msg.skillName || null;
                if (!skillName) {
                    const mSk = rawText.match(/^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/i);
                    if (mSk) {
                        skillName = mSk[1];
                        sendText = (mSk[2] || '').trim();
                    }
                }
                let skillContent = null;
                // Always resolve skill content from disk — the webview does NOT carry the full
                // SKILL.md body (it only has name/desc/hint for the UI).
                if (skillName) {
                    const res = this._resolveSkillContent(skillName, sendText);
                    if (res.error) {
                        this._post({ type: 'error', text: res.error });
                        /* The message never reached a bubble: give the typed text (and a staged
                           skill chip) back to the composer. */
                        this._post({ type: 'restoreInput', text: msg.text || '', skillName: msg.skillName || null });
                        break;
                    }
                    skillContent = res.skillContent;
                }
                // Resolve any inline #<ref>:<arg> tokens (e.g. #symbol:Foo) the
                // user did not commit as chips. Race-free: we resolve here
                // *before* handing off to the agent loop, then merge results
                // into msg.attachments so they ride along with the user turn.
                let attachments = Array.isArray(msg.attachments) ? msg.attachments.slice() : [];
                if (Array.isArray(msg.pendingRefs) && msg.pendingRefs.length) {
                    for (const r of msg.pendingRefs) {
                        try {
                            const result = await resolveContextRef(r.refType, r.value);
                            if (result && !result.error) {
                                attachments.push(result);
                                // Echo a chip into the CURRENT user bubble.
                                // Posting `addPendingAttachment` BEFORE the loop
                                // fires `userEcho` ensures the webview merges
                                // these into `_pendingAttachments`, which is
                                // flushed by the next userEcho handler
                                // (see media/chat.js).
                                this._post({ type: 'addPendingAttachment', payload: result });
                            } else if (result && result.error) {
                                this._post({ type: 'error', text: `#${r.refType}:${r.value} — ${result.error}` });
                            }
                        } catch (e) {
                            this._post({ type: 'error', text: `#${r.refType} failed: ${e.message}` });
                        }
                    }
                }
                this._loop.handleSend(sendText, attachments, skillContent, {
                    onRejected: () => this._post({ type: 'restoreInput', text: msg.text || '', skillName: msg.skillName || null }),
                });
                break;
            }
            case 'stop': {
                const run = this._activeRun();
                if (run?.abortCtrl) { run.abortCtrl.abort(); run.abortCtrl = null; }
                break;
            }
            case 'insert':         this._insertToEditor(msg.code); break;
            case 'insertTerminal': this._sendToTerminal(msg.code, false); break;
            case 'runTerminal':    this._sendToTerminal(msg.code, true); break;
            case 'copy':
                vscode.env.clipboard.writeText(msg.code)
                    .then(() => vscode.window.setStatusBarMessage('Copied to clipboard', 2000));
                break;
            case 'codeBlockApply':  await this._applyCodeBlock(msg.code, msg.lang); break;
            case 'codeBlockCreate': await this._createFileFromCodeBlock(msg.code, msg.lang); break;
            case 'clear':           this._store.sessionId = null; break;
            case 'discussPick':     await this._startDiscussion(String(msg.id || ''), String(msg.subject || '')); break;
            case 'discussionTransfer': await this._transferDiscussion(); break;
            case 'discussionStop':  this._stopDiscussion(); break;
            case 'discussionFinish': await this._finishDiscussion(); break;
            case 'discussList':     await this._handleDiscussCommand('', String(msg.subject || '')); break;
            case 'regenerate':      await this._handleRegenerate(); break;
            case 'editUserMessage': this._handleEditUserMessage(msg); break;
            case 'editUserSubmit':  await this._handleEditUserSubmit(msg); break;
            case 'feedback':
                vscode.window.setStatusBarMessage((msg.value === 'up' ? '👍 Recorded' : '👎 Recorded'), 1500);
                break;
            /* The webview's document.hidden: true when the VS Code window is minimised (or the
               view is hidden), false when it is visible but unfocused. Notifications pick a
               toast for the first case and only a sound for the second. */
            case 'viewVisibility':
                setViewHidden(msg.hidden === true);
                try {
                    Logger.info('VIEW_VISIBILITY', {
                        hidden: msg.hidden === true,
                        state: msg.state === undefined ? '' : String(msg.state),
                        focused: !!(vscode.window.state && vscode.window.state.focused),
                    });
                } catch {}
                break;
            /* Every play() the webview's browser refused (should stay empty — the first click or
               keypress primes the Audio objects; a refusal flips the webview back to re-prime). */
            case 'soundFailed':
                try {
                    Logger.info('SOUND_FAILED', {
                        kind: String(msg.kind || ''),
                        error: String(msg.error || '').slice(0, 120),
                    });
                } catch {}
                break;
            /* The card in the chat answers a confirmation the executor is waiting on. */
            case 'approvalAnswer':
                if (this._exec) this._exec.answerApproval(String(msg.id || ''), msg.allow === true, msg.scope);
                break;
            /* "Keep waiting": stop the auto-deny clock and leave the card open for a human. */
            case 'approvalHold':
                if (this._exec) this._exec.holdApproval(String(msg.id || ''));
                break;
            case 'fileSearch': {
                const q = String(msg.query || '').toLowerCase();
                let files = [];
                try {
                    const found = await vscode.workspace.findFiles('**/*', '{**/node_modules/**,**/.git/**,**/out/**,**/.vscode/**}', 200);
                    files = found.map(u => vscode.workspace.asRelativePath(u, false))
                        .filter(r => !q || r.toLowerCase().includes(q)).slice(0, 30);
                } catch { /* ignore */ }
                this._post({ type: 'fileSearchResults', query: msg.query, files });
                break;
            }
            case 'openFilePicker': {
                try {
                    // Open tabs first — most relevant to the user's current context.
                    // Use fsPath for deduplication to avoid multi-root ambiguity.
                    const openItems = vscode.workspace.textDocuments
                        .filter(d => d.uri.scheme === 'file')
                        .map(d => ({
                            label:       vscode.workspace.asRelativePath(d.uri, false),
                            description: '● open',
                            fsPath:      d.uri.fsPath,
                        }));
                    const openSet = new Set(openItems.map(p => p.fsPath));

                    // All workspace files — exclude same dirs as FOLDER_TREE_SKIP for consistency.
                    const found = await vscode.workspace.findFiles(
                        '**/*',
                        '{**/node_modules/**,**/.git/**,**/out/**,**/.vscode/**,**/dist/**,**/build/**,**/__pycache__/**,**/.venv/**,**/venv/**,**/.next/**,**/coverage/**,**/.turbo/**}',
                        500,
                    );
                    const wsItems = found
                        .map(u => ({
                            label:   vscode.workspace.asRelativePath(u, false),
                            description: '',
                            fsPath:  u.fsPath,
                        }))
                        .filter(p => !openSet.has(p.fsPath));

                    const picked = await vscode.window.showQuickPick([...openItems, ...wsItems], {
                        placeHolder: 'Search and select a file…',
                        matchOnDescription: false,
                    });
                    // Send fsPath — avoids multi-root ambiguity; resolvePath handles absolute paths.
                    this._post({ type: 'filePickerResult', path: picked ? picked.fsPath : null });
                } catch (e) {
                    this._post({ type: 'filePickerResult', path: null });
                }
                break;
            }
            case 'fileContent': {
                const rel    = String(msg.path || '');
                let content  = '', error = '', imageData = '';
                // Image and binary detection by extension.
                const IMAGE_EXTS  = new Set(['png','jpg','jpeg','gif','bmp','webp','tiff','tif','ico']);
                const BINARY_EXTS = new Set(['pdf','zip','tar','gz','7z','rar','exe','dll','so','wasm',
                                             'mp4','mp3','wav','mov','avi','pt','pth','onnx','pkl','bin']);
                try {
                    // resolvePath handles both absolute and relative paths correctly.
                    const fp  = resolvePath(rel);
                    const ext = path.extname(fp).slice(1).toLowerCase();
                    if (IMAGE_EXTS.has(ext)) {
                        const buf  = fs.readFileSync(fp);
                        const mime = `image/${ext === 'jpg' ? 'jpeg' : (ext === 'tif' ? 'tiff' : ext)}`;
                        imageData  = `data:${mime};base64,${buf.toString('base64')}`;
                    } else if (BINARY_EXTS.has(ext)) {
                        error = `Binary file (.${ext}) — cannot attach as text. Use a path reference instead.`;
                    } else {
                        content = fs.readFileSync(fp, 'utf8');
                        if (content.length > 65536) content = content.slice(0, 65536) + '\n... [truncated]';
                    }
                } catch (e) { error = e.message; }
                this._post({ type: 'fileContentResult', path: rel, content, error, imageData });
                break;
            }
            case 'resolveContextRef': {
                const refType = String(msg.refType || '');
                const value   = msg.value != null ? String(msg.value) : '';
                try {
                    const result = await resolveContextRef(refType, value);
                    if (!result || result.error) {
                        this._post({ type: 'contextRefError', refType, value, text: result?.error || 'failed' });
                    } else {
                        this._post({ type: 'addAttachment', payload: result });
                    }
                } catch (e) {
                    this._post({ type: 'contextRefError', refType, value, text: e.message });
                }
                break;
            }
            case 'openInTab': {
                // Message from the sidebar launcher page — open chat as editor tab
                // and collapse the sidebar so the activity bar is free for others.
                // We only close the sidebar after openInTab succeeds; if it fails
                // we log the error and leave the sidebar alone so the user still
                // sees a working UI.
                try {
                    await vscode.commands.executeCommand('deepseekAgent.openInTab');
                    try { await vscode.commands.executeCommand('workbench.action.closeSidebar'); }
                    catch (e) { Logger.info('SIDEBAR_CLOSE_FAILED', { err: String(e && e.message || e) }); }
                } catch (e) {
                    Logger.info('OPEN_IN_TAB_FAILED', { err: String(e && e.message || e) });
                }
                break;
            }
        }
    }

    async _loadSession(id) {
        // Check run before load — completed runs are deleted from _runs, so
        // run will be null for finished sessions and truthy for in-flight ones.
        // The store derives the busy flag from that same run map itself.
        const run = this._runs.get(id);
        await this._store.load(id);
        // The panel shows the session that is open: stale items from the previous one would be
        // discarded against the wrong map.
        this._post({ type: 'pendingEdits', sid: id, items: this._pendingItems(id) });
        if (!run || !run.events.length) return;
        // Issue #143: defer event replay to the next macrotask so the webview
        // has time to paint the rebuilt session history BEFORE the buffered
        // events flood in. We also wrap the burst in replayStart/replayEnd
        // envelopes so the webview can suppress per-event scroll-to-bottom
        // (each ascroll() schedules a RAF, causing visible scrollbar jitter).
        //
        // Post replayStart IMMEDIATELY (not inside setTimeout): if the agent
        // is still streaming when the user switches to this session, live
        // streamDelta events posted during the 0-ms delay would otherwise
        // arrive before replayStart and reintroduce per-event scroll jitter
        // (Copilot review feedback on PR #144).
        const evs = run.events.slice();
        this._post({ type: 'replayStart', count: evs.length });
        setTimeout(() => {
            // Guard: the active session may have changed again during the
            // 0-ms delay (rapid clicking). In that case the events are still
            // buffered on `run.events`, so the next _loadSession(id) for this
            // session will replay them; close the envelope here so the webview
            // does not stay in replay-suppress mode forever.
            if (run.sessionId !== this._store.sessionId) {
                this._post({ type: 'replayEnd' });
                return;
            }
            for (const ev of evs) this._post(ev);
            this._post({ type: 'replayEnd' });
        }, 0);
    }

    // ─── Discussions: two sessions and a human carrier ───────────────────────────

    _saveDiscussion() {
        try {
            this._context.globalState.update('deepseekAgent.discussion', this._discussion || null);
        } catch { /* the mode must never break a turn */ }
    }

    _sessionTitle(id) {
        const s = this._store.all().find(x => x.id === id);
        return (s && s.title) || id || '';
    }

    /** The discussion belongs to the folder it was started in: another window must not inherit it. */
    _liveDiscussion() {
        const d = this._discussion;
        if (!d) return null;
        return (d.ws || '') === (this._currentWs() || '') ? d : null;
    }

    _postDiscussion() {
        const d = this._liveDiscussion();
        if (!d) {
            this._post({ type: 'discussion', state: null });
            return;
        }
        this._post({
            type: 'discussion',
            state: {
                subject: d.subject || '',
                a: d.a, b: d.b,
                aTitle: this._sessionTitle(d.a),
                bTitle: this._sessionTitle(d.b),
                waiting: d.waiting,
                ended: !!d.ended,
                brief: d.brief || null,
            },
        });
    }

    /** A discussion turn ended with a <handoff> block: it belongs to the peer side. */
    _onHandoff(sid, handoff) {
        const d = this._liveDiscussion();
        if (!d) {
            // Two different situations used to look the same in the log: no discussion at all,
            // and a hand-off from a discussion that is not ours to accept.
            Logger.info('DISCUSSION_HANDOFF_NO_STATE', { sid });
            return;
        }
        // The relay is over: nothing may overwrite the final summary any more.
        if (d.ended) {
            Logger.info('DISCUSSION_HANDOFF_AFTER_END', { sid });
            return;
        }
        // Both participants may hand off, not only the side the relay happens to expect. A session
        // that did work between rounds has no other way to put it into the panel, and the old strict
        // check threw that work away: the summary existed, the panel never learned of it.
        if (sid !== d.a && sid !== d.b) {
            Logger.info('DISCUSSION_HANDOFF_IGNORED', { sid, reason: 'not-a-participant' });
            return;
        }
        const text = String((handoff && handoff.text) || '').trim();
        if (!text) return;
        // Routing follows the session id, never the attribute: a model cannot redirect a hand-off.
        // A mismatched attribute is only worth a log — it means the format echoed in the history.
        // The recipient is the author's counterpart, so the attribute is checked against that.
        const expectTo = sid === d.a ? 'b' : 'a';
        if (handoff && handoff.to && handoff.to !== expectTo) {
            Logger.info('DISCUSSION_HANDOFF_MISROUTED', { sid, to: handoff.to, expected: expectTo });
        }
        d.brief = { text, from: sid, at: Date.now() };
        // The brief belongs to whoever did not write it, whatever the turn order was.
        d.waiting = sid === d.a ? 'b' : 'a';
        this._saveDiscussion();
        this._postDiscussion();
    }

    _discussionOpening(d) {
        const peer = _promptSafe(this._sessionTitle(d.b));
        const subject = _promptSafe(d.subject) || '—';
        return [
            `Start a discussion with the session "${peer}" about: ${subject}.`,
            '',
            '<hidden-reminder>',
            'Briefly: what is already checked, what remains, what you want from the peer.',
            '',
            'End the reply with a hand-off block:',
            `<handoff to="b" subject="${_promptSafe(d.subject)}">`,
            '- checked: …',
            '- open: …',
            '- question: …',
            '</handoff>',
            '</hidden-reminder>',
        ].join('\n');
    }

    _discussionHandoffText(d) {
        const to = d.waiting === 'a' ? d.a : d.b;
        const from = to === d.a ? d.b : d.a;
        return [
            `[discussion with the session "${_promptSafe(this._sessionTitle(from))}", subject: ${_promptSafe(d.subject) || '—'}]`,
            '',
            d.brief.text,
            '',
            '<hidden-reminder>',
            'End the reply with a hand-off block for the peer:',
            `<handoff to="${to === d.a ? 'a' : 'b'}" subject="${_promptSafe(d.subject)}">`,
            '- checked: …',
            '- open: …',
            '- question: …',
            '</handoff>',
            '</hidden-reminder>',
        ].join('\n');
    }

    async _handleDiscussCommand(arg, subjectHint) {
        if (this._liveDiscussion()) {
            Logger.info('DISCUSSION_BUSY', { a: this._discussion.a, b: this._discussion.b, waiting: this._discussion.waiting });
            this._post({ type: 'status', text: t('discussRunning') });
            this._postDiscussion();
            return;
        }
        const sid = this._store.sessionId;
        if (!sid) { this._post({ type: 'status', text: t('discussNoSession') }); return; }

        const list = this._store.all()
            .filter(s => !s.archived && s.id !== sid && (s.ws || '') === (this._currentWs() || ''))
            .sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));

        if (!arg) {
            Logger.info('DISCUSSION_LIST', { count: list.length, subject: String(subjectHint || '').slice(0, 60) });
            if (!list.length) {
                this._post({ type: 'status', text: t('discussNoPeers') });
                return;
            }
            this._post({
                type: 'discussPick',
                subject: String(subjectHint || '').slice(0, 120),
                items: list.slice(0, 30).map(s => ({
                    id: s.id, title: s.title || s.id,
                    updatedAt: s.updatedAt || 0, msgCount: s.msgCount || 0,
                })),
            });
            return;
        }

        // "/discuss «заголовок» тема" or "/discuss заголовок тема" — the first token is the peer.
        const m = /^"([^"]+)"\s*([\s\S]*)$/.exec(arg) || /^(\S+)\s*([\s\S]*)$/.exec(arg);
        const wanted  = (m ? m[1] : arg).trim();
        const subject = (m ? m[2] : '').trim();
        const lower   = wanted.toLowerCase();
        const target  = list.find(s => s.id === wanted)
            || list.find(s => (s.title || '').toLowerCase() === lower)
            || list.find(s => (s.title || '').toLowerCase().startsWith(lower));
        if (!target) {
            this._post({ type: 'status', text: tf('discussNotFound', { name: wanted }) });
            return;
        }
        await this._startDiscussion(target.id, subject);
    }

    async _startDiscussion(bSid, subject) {
        const a = this._store.sessionId;
        Logger.info('DISCUSSION_PICK', { from: a, to: bSid, subject: String(subject || '').slice(0, 60) });
        if (!a) { this._post({ type: 'status', text: t('discussNoSession') }); return; }
        if (!bSid || bSid === a) { this._post({ type: 'status', text: t('discussNeedTwo') }); return; }
        // The picker was built seconds ago: the peer may be gone by now, and the key may be missing.
        // Both are checked before any state exists, so a refusal cannot leave a dead discussion.
        if (!this._store.all().some(s => s.id === bSid)) {
            this._post({ type: 'status', text: t('discussPeerGone') });
            return;
        }
        const cfg = vscode.workspace.getConfiguration('deepseekAgent');
        const provId = str(cfg.get('provider')) || 'deepseek';
        const prov = require('../providers').getProvider(provId);
        if (!prov || !prov.noApiKey) {
            const key = await this._context.secrets.get('deepseekAgent.apiKey');
            if (!key) { this._post({ type: 'status', text: t('apiKeyMissing') }); return; }
        }
        // `handleSend` returns silently while a run is busy. Creating the state first would leave
        // the panel waiting for a hand-off from a turn that never started.
        const busy = this._runs.get(a);
        if (busy && busy.busy) {
            Logger.info('DISCUSSION_BUSY_SOURCE', { sid: a });
            this._post({ type: 'status', text: t('discussBusy') });
            return;
        }

        this._discussion = {
            a, b: bSid,
            ws: this._currentWs() || '',
            subject: String(subject || '').replace(/\s+/g, ' ').trim().slice(0, 300),
            waiting: 'a',
            brief: null,
            at: Date.now(),
        };
        this._saveDiscussion();
        this._postDiscussion();
        this._post({ type: 'discussStarted' });
        Logger.info('DISCUSSION_START', { a, b: bSid, subject: this._discussion.subject });
        this._loop.handleSend(this._discussionOpening(this._discussion), [], null)
            .catch((e) => Logger.info('DISCUSSION_SEND_ERROR', { message: e && e.message ? e.message : String(e) }));
    }

    /** Hand the brief to the side we are waiting for, switch there and prefill it. */
    async _transferDiscussion() {
        const d = this._liveDiscussion();
        if (!d || !d.brief) return;
        // A closed discussion is carried to the initiator, never back to the peer.
        const target = d.ended ? d.a : (d.waiting === 'a' ? d.a : d.b);
        Logger.info('DISCUSSION_TRANSFER', { to: target, chars: d.brief.text.length });
        await this._loadSession(target);
        // After the last round the summary is carried, not continued: no block request in the text.
        this._post({ type: 'prefill', text: d.ended ? this._discussionClosingText(d) : this._discussionHandoffText(d) });
        // The brief stays: `prefill` lives only in the composer, so clearing it would lose the
        // summary on a reload before the user sends. `deliveredAt` turns the button into
        // "Insert again"; a new hand-off replaces the brief and drops the mark.
        d.brief.deliveredAt = Date.now();
        this._saveDiscussion();
        this._postDiscussion();
    }

    /**
     * End the relay. Nothing is sent to the peer: the closing message is composed into the
     * composer, the same way a hand-off is carried, and the user decides when it goes out.
     */
    async _finishDiscussion() {
        const d = this._liveDiscussion();
        if (!d || d.ended) return;
        d.ended = true;
        this._saveDiscussion();
        this._postDiscussion();
        // The closing message is the initiator's, always: the discussion ends in the session that
        // started it, whoever wrote the last summary and wherever the user happens to stand.
        const target = d.a;
        Logger.info('DISCUSSION_FINISH', {
            a: d.a, b: d.b, to: target, subject: d.subject, hasBrief: !!(d.brief && d.brief.text),
        });
        if (target && this._store.sessionId !== target) await this._loadSession(target);
        this._post({ type: 'prefill', text: this._discussionClosingText(d) });
    }

    /**
     * The last message of the discussion, for the user to send by hand: the peer's summary first,
     * then the note that closes the relay, so the model does not answer with another hand-off.
     */
    _discussionClosingText(d) {
        // Addressed to the peer, from the initiator: the header names the session it talks to.
        const from = _promptSafe(this._sessionTitle(d.b)) || '—';
        const subject = _promptSafe(d.subject) || '—';
        const lines = [];
        if (d.brief && d.brief.text) lines.push(d.brief.text, '');
        lines.push(`[closing message of the discussion with "${from}", subject: ${subject}]`);
        lines.push('');
        lines.push('<hidden-reminder>');
        lines.push('This is the last message of the discussion. Do not ask for another hand-off and');
        lines.push('do not continue the relay: summarise what was established, what remains open, and');
        lines.push('what to do next.');
        lines.push('</hidden-reminder>');
        return lines.join('\n');
    }

    _stopDiscussion() {
        // Nothing of the discussion runs as a turn any more, so Stop only drops the state: aborting
        // a run here would kill whatever the peer session happens to be doing on its own.
        Logger.info('DISCUSSION_STOP', { a: this._discussion && this._discussion.a, b: this._discussion && this._discussion.b });
        this._discussion = null;
        this._saveDiscussion();
        this._postDiscussion();
    }

    // Issue #142 P3-1: user-initiated `/compact [focus]` command.
    // Force-compacts the active session's run.messages, optionally biasing the
    // LLM summary toward `focus`.  Persists the compacted state immediately so
    // the next turn (and future reloads) start from the reduced history.
    async _handleCompactCommand(focus) {
        const sid = this._store.sessionId;
        if (!sid) {
            this._post({ type: 'status', text: 'No active session to compact' });
            return;
        }
        const run = this._activeRun();
        // Fallback with priority: live run.messages → persisted store → empty array.
        // Between turns the run is deleted (agent-loop.js L1210), so we
        // fall back to the store which always has the last persisted state.
        const messages = (run && Array.isArray(run.messages) && run.messages.length > 0)
            ? run.messages : this._store.loadApiMessages(sid);
        if (!Array.isArray(messages) || messages.length === 0) {
            this._post({ type: 'status', text: 'Nothing to compact yet' });
            return;
        }
        if (run && run.busy) {
            this._post({ type: 'status', text: 'Wait for the current reply to finish' });
            return;
        }

        const { autoCompactIfNeeded, estimateMessagesTokens } = require('./compact');
        const cfg      = vscode.workspace.getConfiguration('deepseekAgent');
        const provider = str(cfg.get('provider')) || 'deepseek';
        const providers = require('../providers');
        const model     = providers.resolveModel(provider, str(cfg.get('defaultModel')));
        // Same fallback as the turn's own resolution (agent-loop.js), or the two would quote
        // different limits in the system prompt and pay a cache miss on every manual compaction.
        const modelCfg  = providers.getModel(provider, model) || { contextWindow: 65536, maxOutputTokens: 16384 };
        const baseUrl  = str(cfg.get('apiBaseUrl'));
        const apiKey   = await this._context.secrets.get('deepseekAgent.apiKey');

        // Issue #142 P3-2: project-level compact instructions.  If the user
        // has a `.deepcopilot/compact.md` (or CLAUDE.md fallback) in the
        // workspace root, its contents are merged into the focus hint.
        let effectiveFocus = focus || '';
        try {
            const ws = this._currentWs();
            if (ws) {
                const fs   = require('fs');
                const path = require('path');
                const candidates = [
                    path.join(ws, '.deepcopilot', 'compact.md'),
                    path.join(ws, '.deepcopilot', 'COMPACT.md'),
                    path.join(ws, 'CLAUDE.md'),
                ];
                for (const p of candidates) {
                    if (fs.existsSync(p)) {
                        const txt = fs.readFileSync(p, 'utf8').slice(0, 4000);
                        effectiveFocus = effectiveFocus ? `${effectiveFocus}\n\n${txt}` : txt;
                        break;
                    }
                }
            }
        } catch { /* best effort */ }
        // Same request shape as the chat itself — mode, system prompt and tool set come from one
        // source (compact-request.js) — so the summariser's prefill is served from the prompt
        // cache instead of being paid for in full.
        const interactionMode = resolveInteractionMode(cfg);
        // One policy for both halves of the manual path: the prompt quotes its numbers, and the
        // tail below is capped against the same values.
        const policy = readCompactPolicy(cfg, modelCfg, Logger);
        const apiConfig = buildCompactApiConfig({
            apiKey, baseUrl, model, provider, focus: effectiveFocus,
            systemPrompt: chatSystemPrompt(interactionMode, {
                window: policy.window,
                budget: policy.budget,
                hardLimit: policy.hardLimit,
            }),
            tools: chatToolsFromSettings({
                cfg,
                noTools: interactionMode === 'ask',
                mcpDefs: mcpManager.getToolDefs(),
            }),
            // Preferred summary source: the exact messages the last request carried. The run
            // is reaped at the end of every turn, so fall back to the snapshot the loop
            // handed us for this session.
            lastRequestMessages: (run && run.lastRequestMessages) || this._lastRequestBySession.get(sid),
        });

        const detBefore = this._ctxDetail(0, provider, model, messages);
        // Two conditions have to hold before a squeeze can succeed.
        // 1. The tail. The shared policy counts messages, not tokens: with 292 messages and
        //    keepTail 300 the tail covers the entire history, the drop comes out empty, and
        //    `/compact` answers "already compact" while the context still holds 176k tokens.
        //    A manual squeeze is an explicit request, so the tail is also capped at a fraction
        //    of the history.
        const policyTail = policy.keepTail;
        // A squeeze keeps at least this many messages: below that there is nothing left to
        // summarise, and the tail would span the whole history anyway.
        const MANUAL_TAIL_MIN = 20;
        const MANUAL_KEEP_TAIL = Math.max(MANUAL_TAIL_MIN, Math.min(policyTail, Math.floor(messages.length * 0.4)));
        // 2. The budget. One below the weight of the tail that must survive can never be met:
        //    the body-truncation pass would shred every kept message and still miss the target.
        let tailWeight = 0;
        try {
            // The raw message estimate alone: `_ctxDetail` would also rebuild the system prompt
            // for its breakdown, which this number never uses.
            tailWeight = estimateMessagesTokens(messages.slice(-MANUAL_KEEP_TAIL), { provider, model });
        } catch { /* the floor is best-effort, exactly like the budget below */ }
        // The budget has to come from `rawMsgsTok`, the unscaled heuristic:
        // autoCompactIfNeeded measures `estimateMessagesTokens(messages)` and,
        // with actualTokens = 0 below, does not calibrate, so both sides of that
        // comparison must share one scale. `msgsTok` and `estTok` carry the
        // provider-unit factor for readouts — feeding either of them here would
        // raise the budget by the scale factor against an unraised measurement.
        const budget = Math.max(2000, Math.floor(detBefore.rawMsgsTok * (focus ? 0.3 : 0.4)), tailWeight);

        this._post({ type: 'status', text: '🗜 Compacting…' });
        try {
            // 0 for actualTokens on purpose: `budget` is derived from the same
            // heuristic that measures the result (40% of the current estimate),
            // so calibrating only the measurement would make the two disagree.
            const res = await autoCompactIfNeeded(messages, budget, MANUAL_KEEP_TAIL, apiConfig, 0);
            if (res && res.compacted) {
                if (run) run.messages = res.messages;
                // The snapshot describes messages this squeeze just dropped. Left in place, a
                // second /compact before the next turn would summarise history that no longer
                // exists — the loop mints a fresh snapshot on its next request, this map is
                // the one that survives between turns.
                if (run) run.lastRequestMessages = null;
                this._lastRequestBySession.delete(sid);
                // The reported prompt size describes a history that no longer exists. Reset it
                // before the record is written: append() persists the whole record, so a reset
                // afterwards would live only in memory and the next window would quote the
                // pre-compaction fact in the footer ring.
                this._store.notePromptTokens(sid, 0, 0);
                // Persist the compacted state — no userText / asstText so
                // append() only updates apiMessages.
                try {
                    await this._store.append(sid, '', '', '', null, res.messages);
                } catch (_e) { /* persistence best-effort */ }
                const detail = this._ctxDetail(0, provider, model, res.messages);
                // Manual compaction had no log line of its own: the only trace was
                // PERSIST_TRIM from append(), which describes the panel and the api
                // cut but says nothing about the squeeze itself. Both paths log
                // under COMPACT, distinguished by `trigger`.
                Logger.info('COMPACT', {
                    trigger    : 'manual',
                    sid,
                    focus: !!focus,
                    compacted: true,
                    budget,
                    keep_tail  : MANUAL_KEEP_TAIL,
                    msgs_before: detBefore.msgsLen,
                    msgs_after : detail.msgsLen,
                    tok_before : detBefore.estTok,
                    tok_after  : detail.estTok,
                    dropped: res.dropped,
                    truncated: res.truncated,
                    bodies: res.bodiesTruncated || 0,
                    summary: res.summarySource,
                    // The summariser's own requests, rejected attempts included.
                    summary_tokens: res.summaryUsage ? res.summaryUsage.total_tokens : 0,
                });
                this._post({
                    type: 'status',
                    text: `✅  Compacted ${Math.round(detBefore.estTok/1000)}K → ${Math.round(detail.estTok/1000)}K tokens`,
                });
                // Unlike the status line, this card stays in the transcript, and
                // it is the only place the user learns what happened to history
                // they can no longer see. The summary itself lands in the panel —
                // but only when there is one: a run that merely shortened tool
                // bodies removed no messages and wrote no checkpoint.
                const replaced = res.dropped > 0;
                // Messages only change when history is replaced; a trim leaves the count
                // untouched, so that case reports tokens instead of a 759 → 759 "range".
                const range = replaced
                    ? `${detBefore.msgsLen} → ${detail.msgsLen} messages`
                    : `${Math.round(detBefore.estTok / 1000)}K → ${Math.round(detail.estTok / 1000)}K tokens`;
                this._post({
                    type: 'systemNotice',
                    kind: 'compact',
                    title: tf(replaced ? 'noticeCompactedTitle' : 'noticeTrimmedTitle', { range }),
                    body:  t(replaced ? 'noticeCompactedBody' : 'noticeTrimmedBody'),
                });
                // Same path the ring's own refresh uses, and it runs after the record is written:
                // the footer, the popup and a reloaded window then all read one set of numbers.
                try { this._pushCtxUsage(); } catch { /* never fail compaction over a UI broadcast */ }
            } else {
                Logger.info('COMPACT', {
                    trigger    : 'manual',
                    sid,
                    focus: !!focus,
                    compacted: false,
                    // Why nothing happened: the summariser failed and the history was left alone,
                    // as opposed to "there was nothing to squeeze".
                    reason: res.reason || null,
                    msgs: detBefore.msgsLen,
                    tok: detBefore.estTok,
                    // A failed squeeze is still paid for: two attempts carry the whole head.
                    summary_tokens: res.summaryUsage ? res.summaryUsage.total_tokens : 0,
                });
                this._post({
                    type: 'status',
                    text: res.reason === 'nothing-to-drop'
                        ? 'Nothing to compact'
                        : (res.reason ? t('compactUnavailable') : 'History already compact'),
                });
            }
            // The squeeze spends tokens of its own, and the footer balance hangs off the chat's
            // usage event — a path that posts none. Refreshed after either outcome, but only when
            // something was actually sent: "nothing to compact" makes no request at all.
            if (res.compacted || res.summaryUsage) {
                try { this._refreshBalance(true); } catch { /* the balance is never worth failing over */ }
            }
        } catch (e) {
            this._post({ type: 'error', text: `Compact failed: ${e.message}` });
        }
    }

    // Push current context-usage numbers to the webview. Called when the panel
    // loads — the only other trigger is the popover opening, which is why the ring
    // used to sit at "--" until the user clicked it — and on demand from the
    // webview.
    _pushCtxUsage() {
        const run = this._activeRun();
        const cfg = vscode.workspace.getConfiguration('deepseekAgent');
        const provider = str(cfg.get('provider')) || 'deepseek';
        const { resolveModel, getModel } = require('../providers');
        const model    = resolveModel(provider, str(cfg.get('defaultModel')));
        const modelCfg = getModel(provider, model) || { contextWindow: 65536 };
        const window = modelCfg.contextWindow || 65536;
        const sid  = this._store.sessionId;
        const msgs = (run && Array.isArray(run.messages) && run.messages.length > 0)
            ? run.messages
            : (sid ? this._store.loadApiMessages(sid) : []);
        // Prefer the prompt size the provider reported: it is the number /context
        // shows and compaction trusts, while the char heuristic runs low. Without
        // this the ring snaps back to a smaller value after a window reload, when no
        // run is live to push the fact down.
        const rec  = sid ? this._store.all().find(x => x.id === sid) : null;
        const factTok = (rec && Number(rec.lastPromptTokens)) || 0;
        const detail = this._ctxDetail(factTok, provider, model, msgs);
        const tokens = factTok > 0 ? factTok : detail.estTok;
        Logger.info('CTX_PUSH', {
            source: factTok > 0 ? 'fact' : 'estimate',
            tokens,
            window,
            fact: factTok,
            msgs: Array.isArray(msgs) ? msgs.length : 0,
        });
        this._post({
            type: 'ctxUsage',
            window, tokens,
            source: factTok > 0 ? 'fact' : 'estimate',
            detail,
        });
    }

    // Breakdown for the context popup and `/context`: the char estimate of each
    // part plus the message count. The estimate runs ~2x low on dense code and
    // tool definitions are not counted at all, which is why every row carries
    // its own label and the total comes from the reported fact.
    _ctxDetail(factTok, provider, model, msgs) {
        let syspTok = 0;
        try {
            const { estimateTokens } = require('./compact');
            const { buildSystemPrompt } = require('../prompts/system');
            syspTok = estimateTokens(buildSystemPrompt({ provider, model }));
        } catch { /* the breakdown is best-effort */ }
        let msgsTok = 0;
        try {
            const { estimateMessagesTokens } = require('./compact');
            msgsTok = estimateMessagesTokens(msgs, { provider, model });
        } catch { /* ditto */ }
        // The rows are only meaningful next to a real prompt size, so they are
        // reported in provider units rather than in the raw char count.
        const estScale = this._store.estScale(this._store.sessionId);
        return {
            factTok: Math.round(Number(factTok) || 0),
            estScale,
            estTok: Math.round((syspTok + msgsTok) * estScale),
            syspTok: Math.round(syspTok * estScale),
            msgsTok: Math.round(msgsTok * estScale),
            // Unscaled on purpose: /compact compares its budget against the raw
            // estimate inside autoCompactIfNeeded (actualTokens = 0 there), so
            // both sides of that comparison have to stay on one scale.
            rawMsgsTok: msgsTok,
            msgsLen: Array.isArray(msgs) ? msgs.length : 0,
        };
    }

    // Issue #142 P3-4: `/context` status report.  Reports a coarse breakdown
    // (system prompt + message history) so the user can decide whether to
    // /compact or /fork.  Note: tool definitions, file/hint payloads sent
    // alongside the request are NOT included here — the on-wire request can
    // be a few K larger than the number shown.  Aligning this with the real
    // wire size is tracked separately (Copilot review feedback).
    async _handleContextCommand() {
        try {
            const run = this._activeRun();
            const cfg = vscode.workspace.getConfiguration('deepseekAgent');
            const provider = str(cfg.get('provider')) || 'deepseek';
            const { resolveModel, getModel } = require('../providers');
            const model    = resolveModel(provider, str(cfg.get('defaultModel')));
            const modelCfg = getModel(provider, model) || { contextWindow: 65536 };
            const window = modelCfg.contextWindow || 65536;

            const sid  = this._store.sessionId;
            // Fallback with priority: live run.messages → persisted store → empty array.
            // Between turns the run is deleted (agent-loop.js L1210), so we
            // fall back to the store which always has the last persisted state.
            const msgs = (run && Array.isArray(run.messages) && run.messages.length > 0)
                ? run.messages
                : (sid ? this._store.loadApiMessages(sid) : []);
            // The provider-reported prompt size beats any estimate: it is what
            // the API actually billed, and it is what compaction trusts.
            const storeRec = sid ? this._store.all().find(x => x.id === sid) : null;
            const factTok  = (storeRec && Number(storeRec.lastPromptTokens)) || 0;
            const detail   = this._ctxDetail(factTok, provider, model, msgs);
            const tokens   = factTok > 0 ? factTok : detail.estTok;
            const pct      = Math.round(100 * tokens / window);
            // The breakdown is drawn in the footer popup, not here: the status bar
            // is a single line and collapses newlines, which turned the old
            // multi-line report into one unreadable string.
            this._post({
                type: 'ctxUsage',
                window, tokens,
                source: factTok > 0 ? 'fact' : 'estimate',
                detail,
            });
            this._post({ type: 'openCtxPop' });
            this._post({
                type: 'status',
                text: `📊 Context ${pct}% = ${Math.round(tokens/1000)}K / ${Math.round(window/1000)}K · breakdown in the footer ring`,
            });
        } catch (e) {
            this._post({ type: 'error', text: `/context failed: ${e.message}` });
        }
    }

    // Issue #142 P3-5: `/fork [title]` clones the current session under a new
    // id so the user can experiment without polluting the original thread.
    async _handleForkCommand(title) {
        const sid = this._store.sessionId;
        if (!sid) {
            this._post({ type: 'status', text: 'Nothing to fork' });
            return;
        }
        try {
            const newId = await this._store.fork(sid, title);
            if (newId) {
                this._post({ type: 'status', text: '🌿 Forked to new session' });
            }
        } catch (e) {
            this._post({ type: 'error', text: `/fork failed: ${e.message}` });
        }
    }

    async _handleRegenerate() {
        let run = this._activeRun();
        if (run && run.busy) return;
        let lastUser = '';

        if (run) {
            while (run.messages.length) {
                const last = run.messages[run.messages.length - 1];
                if (last.role === 'user') {
                    const c = last.content;
                    if (typeof c === 'string') lastUser = c;
                    else if (Array.isArray(c)) { const tp = c.find(p => p?.type === 'text'); lastUser = tp?.text || ''; }
                    run.messages.pop(); break;
                }
                run.messages.pop();
            }
        } else if (this._store.sessionId) {
            const list = this._store.all();
            const s    = list.find(x => x.id === this._store.sessionId);
            if (!s) return;
            const uiMsgs = s.messages || [];
            if (!uiMsgs.length) return;
            if (uiMsgs[uiMsgs.length - 1]?.role === 'assistant') uiMsgs.pop();
            const userTail = uiMsgs[uiMsgs.length - 1];
            if (!userTail || userTail.role !== 'user') return;
            lastUser = userTail.text || '';
            uiMsgs.pop();
            s.messages = uiMsgs; s.msgCount = s.messages.length; s.updatedAt = Date.now();
            if (Array.isArray(s.apiMessages)) {
                for (let i = s.apiMessages.length - 1; i >= 0; i--) {
                    if (s.apiMessages[i].role === 'user') { s.apiMessages = s.apiMessages.slice(0, i); break; }
                }
            }
            await this._store.set(list);
            run = this._newRun(this._store.sessionId, Array.isArray(s.apiMessages) ? s.apiMessages : []);
            this._store.postList();
        }

        if (!lastUser) return;
        const stripped = lastUser
            .replace(/^---\s*\n[\s\S]*?\n---\s*\n\n?/, '')
            .replace(/^<attachments>[\s\S]*?<\/attachments>\s*\n*/, '')
            .replace(/^(?:<attachment\b[\s\S]*?<\/attachment>\s*\n*)+/, '');
        if (stripped.trim()) this._loop.handleSend(stripped);
    }

    /* Resolve a skill by name (canonical or case-insensitive) into the synthetic-read body the
       agent loop injects. Shared by the /skill:<name> send path and by editing a skill turn. */
    _resolveSkillContent(skillName, userArgText) {
        try {
            const { discoverSkills } = require('../skills');
            const all = discoverSkills(wsRoot());
            const want = String(skillName || '').trim();
            const sk = all.find(s => s.name === want)
                || all.find(s => s.name.toLowerCase() === want.toLowerCase());
            if (!sk) {
                return { error: `Skill "${want}" not found — check ~/.deepcopilot/skills (or ~/.claude/skills)` };
            }
            const rawBody = sk.content.replace(/^---[\s\S]*?---\r?\n/, '').trim();
            const userArg = String(userArgText || '').trim();
            const body = rawBody.includes('$ARGUMENTS')
                ? rawBody.replace(/\$ARGUMENTS/g, userArg)
                : rawBody + (userArg ? `\n\nUser argument: ${userArg}` : '');
            return { skillContent: { _skillName: sk.name, _skillPath: require('path').join(sk.dir, sk.name, 'SKILL.md'), body } };
        } catch (e) {
            return { error: `Skill load failed: ${e.message}` };
        }
    }

    _handleEditUserMessage(msg) {
        const run = this._activeRun();
        if (!run || run.busy) return;
        const spliceAt = _editTargetIndex(run.messages, msg);
        if (spliceAt < 0) return;
        const m = run.messages[spliceAt];
        let text = typeof m.content === 'string' ? m.content
            : (Array.isArray(m.content) ? (m.content.find(p => p?.type === 'text')?.text || '') : '');
        text = text.replace(/^<context-state>[\s\S]*?<\/context-state>\s*/, '')
                   .replace(/^---\s*\n[\s\S]*?\n---\s*\n\n?/, '')
                   .replace(/<hidden-reminder>[\s\S]*?<\/hidden-reminder>/g, '')
                   .replace(/<attachment path="[^"]*">[\s\S]*?<\/attachment>\n\n?/g, '').trim();
        // Nothing is cut here. Opening the dialog is not a decision — the truncation happens on
        // save, after the reader has been told how many turns it costs.
        this._post({ type: 'editFillInput', text });
    }

    async _handleEditUserSubmit(msg) {
        const idx     = Number(msg.index);
        const newText = String(msg.text || '').trim();
        // Either numbering is enough: the shipped client sends both, one that sends only the
        // distance from the end should not be ignored.
        if ((!newText && !msg.skillName) || !(Number(msg.index) >= 0 || Number(msg.indexFromEnd) >= 0)) return;

        const run = this._activeRun();
        if (run?.busy && run?.abortCtrl) { try { run.abortCtrl.abort(); } catch {} run.busy = false; }

        const fromEnd = Number(msg.indexFromEnd);
        /* Editing keeps the skill of the message: the webview sends it back with badge-edited
           turns; if that is missing (older client), fall back to the echo or the stored record. */
        let skillName = String(msg.skillName || '').trim() || null;
        if (!skillName && run && Array.isArray(run.events)) {
            const echoes = [];
            for (let i = 0; i < run.events.length; i++) if (run.events[i]?.type === 'userEcho') echoes.push(i);
            const pos = Number.isFinite(fromEnd) ? echoes.length - 1 - fromEnd : idx;
            if (pos >= 0 && pos < echoes.length) skillName = String(run.events[echoes[pos]]?.skill || '').trim() || null;
        }
        if (!skillName && this._store.sessionId) {
            const s0 = this._store.all().find(x => x.id === this._store.sessionId);
            if (s0 && Array.isArray(s0.messages)) {
                const users0 = s0.messages.map((m, i) => (m.role === 'user' ? i : -1)).filter(i => i >= 0);
                const pos = Number.isFinite(fromEnd) ? users0.length - 1 - fromEnd : idx;
                if (pos >= 0 && pos < users0.length) skillName = String(s0.messages[users0[pos]]?.skill || '').trim() || null;
            }
        }
        /* Resolve BEFORE cutting anything: a skill that no longer exists must not destroy the
           history when the edited turn cannot be sent. */
        let skillContent = null;
        if (skillName) {
            const res = this._resolveSkillContent(skillName, newText);
            if (res.error) {
                this._post({ type: 'error', text: res.error });
                this._post({ type: 'restoreInput', text: newText, skillName: skillName });
                return;
            }
            skillContent = res.skillContent;
        }
        if (run) {
            const dropped = _editDroppedTurns(run.messages, msg);
            Logger.info('EDIT_TURN', { sid: this._store.sessionId, dropped, index: idx, indexFromEnd: Number(msg.indexFromEnd) });
            const spliceAt = _editTargetIndex(run.messages, msg);
            if (spliceAt >= 0) run.messages.splice(spliceAt);
            if (Array.isArray(run.events)) {
                // Echoes are rendered one per question, so the panel's own numbering applies —
                // and it is counted from the end for the same reason the context is.
                const echoes = [];
                for (let i = 0; i < run.events.length; i++) {
                    if (run.events[i]?.type === 'userEcho') echoes.push(i);
                }
                const pos = Number.isFinite(fromEnd) ? echoes.length - 1 - fromEnd : idx;
                if (pos >= 0 && pos < echoes.length) run.events.splice(echoes[pos]);
            }
        }

        if (this._store.sessionId) {
            const list = this._store.all();
            const s    = list.find(x => x.id === this._store.sessionId);
            if (s) {
                // The panel keeps only the bubbles a reader can see; the api array also holds
                // checkpoints and reminders, so it is cut by the same rule as the run above.
                const cutPanel = () => {
                    if (!Array.isArray(s.messages)) return;
                    const users = s.messages.map((m, i) => (m.role === 'user' ? i : -1)).filter(i => i >= 0);
                    const pos = Number.isFinite(fromEnd) ? users.length - 1 - fromEnd : idx;
                    if (pos >= 0 && pos < users.length) s.messages.splice(users[pos]);
                };
                cutPanel();
                if (Array.isArray(s.apiMessages)) {
                    const cut = _editTargetIndex(s.apiMessages, msg);
                    if (cut >= 0) s.apiMessages.splice(cut);
                }
                s.updatedAt = Date.now();
                await this._store.set(list);
            }
        }
        this._loop.handleSend(newText, [], skillContent, {
            onRejected: () => this._post({ type: 'restoreInput', text: newText, skillName: skillName }),
        });
    }

    // ─── Public API for extension commands ──────────────────────────────────

    /**
     * Compute display path + workspace location for a TextDocument.
     * Issue #97: multi-root aware + external-file aware.
     *  - Returns null for unsupported schemes (we only handle file/untitled;
     *    synthetic schemes like git:/output:/vscode-userdata: are intentionally
     *    refused because their contents are derived views, not source files).
     *  - For workspace-internal files, `rel` is relative to the *containing*
     *    folder (not necessarily the first one).
     *  - For workspace-external files, `external` is true and `rel` falls back
     *    to the absolute path so the UI can disambiguate same-named files.
     *
     * @param {import('vscode').TextDocument} doc
     * @returns {{ abs: string, rel: string, external: boolean, untitled: boolean } | null}
     */
    _resolveDocLocation(doc) {
        if (!doc) return null;
        const scheme = doc.uri.scheme;
        if (scheme !== 'file' && scheme !== 'untitled') return null;
        if (scheme === 'untitled') {
            return { abs: doc.uri.toString(), rel: doc.fileName || 'Untitled', external: false, untitled: true };
        }
        const abs = doc.fileName;
        const hit = findContainingFolder(abs);
        if (hit) return { abs, rel: hit.rel, external: false, untitled: false };
        // External: not inside any workspace folder. Use absolute path as the
        // display key; the UI marks it with a distinct style.
        return { abs, rel: abs.replace(/\\/g, '/'), external: true, untitled: false };
    }

    /**
     * Called by the deepseekAgent.attachFolder command when the user
     * right-clicks a file or folder in the Explorer tree.
     * @param {import('vscode').Uri} [uri]  URI passed by VS Code from explorer/context.
     *   Falls back to the active editor when undefined (command palette invocation).
     */
    async attachExplorerResource(uri) {
        if (!uri || !uri.fsPath) {
            this.attachSelection();
            return;
        }
        let stat;
        try { stat = await vscode.workspace.fs.stat(uri); }
        catch { return; }

        if (stat.type & vscode.FileType.Directory) {
            await this._attachFolderUri(uri);
        } else {
            // File from Explorer — read content and attach as a normal file chip
            let doc;
            try { doc = await vscode.workspace.openTextDocument(uri); }
            catch { return; }
            const loc = this._resolveDocLocation(doc);
            if (!loc) return;
            let content = doc.getText();
            if (content.length > MAX_FILE_ATTACH_BYTES) content = content.slice(0, MAX_FILE_ATTACH_BYTES) + '\n... [truncated]';
            this._post({
                type: 'addAttachment',
                payload: { path: loc.rel, content, lang: doc.languageId, external: loc.external },
            });
            vscode.commands.executeCommand('deepseek.chatView.focus').then(() => {}, () => {});
        }
    }

    /** Attach a folder URI as a folder chip (file-tree listing as content). */
    async _attachFolderUri(uri) {
        const fsPath = uri.fsPath;
        const hit = findContainingFolder(fsPath);
        const relPath = hit
            ? hit.rel || path.basename(fsPath)
            : fsPath.replace(/\\/g, '/');
        const external = !hit;

        const treeLines = await this._collectFolderTree(uri, '', 0);
        // Content is the file-tree text; AI can use it to understand the folder structure
        const content = treeLines.join('\n');

        this._post({
            type: 'addAttachment',
            payload: { path: relPath, content, isFolder: true, external },
        });
        vscode.commands.executeCommand('deepseek.chatView.focus').then(() => {}, () => {});
    }

    /**
     * Recursively collect a folder's file tree as an array of indented strings.
     * Skips hidden files, node_modules, common build artifacts, etc.
     * Stops after 200 entries or depth > 3 to keep the payload reasonable.
     * @param {import('vscode').Uri} uri
     * @param {string} prefix  Indentation string for the current level.
     * @param {number} depth
     * @returns {Promise<string[]>}
     */
    async _collectFolderTree(uri, prefix, depth) {
        const MAX_DEPTH = 3;
        const MAX_ENTRIES = 200;
        if (depth > MAX_DEPTH) return [];
        let entries;
        try { entries = await vscode.workspace.fs.readDirectory(uri); }
        catch { return []; }

        // Directories first, then files, both alphabetical
        entries.sort(([a, ta], [b, tb]) => {
            const aDir = (ta & vscode.FileType.Directory) ? 0 : 1;
            const bDir = (tb & vscode.FileType.Directory) ? 0 : 1;
            if (aDir !== bDir) return aDir - bDir;
            return a.localeCompare(b);
        });

        const lines = [];
        for (const [name, type] of entries) {
            if (name.startsWith('.') || FOLDER_TREE_SKIP.has(name)) continue;
            if (type & vscode.FileType.Directory) {
                lines.push(prefix + name + '/');
                if (depth < MAX_DEPTH) {
                    const sub = await this._collectFolderTree(
                        vscode.Uri.joinPath(uri, name), prefix + '  ', depth + 1
                    );
                    lines.push(...sub);
                }
            } else {
                lines.push(prefix + name);
            }
            if (lines.length >= MAX_ENTRIES) {
                lines.push(prefix + '... (truncated)');
                break;
            }
        }
        return lines;
    }

    /**
     * Read the active editor selection (or entire file if nothing selected)
     * and push an addAttachment message to the webview.
     * Called by the deepseekAgent.attachSelection command.
     */
    attachSelection() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showWarningMessage(
                'Deep Copilot: Open a file in the editor first'
            );
            return;
        }
        const doc = editor.document;
        const loc = this._resolveDocLocation(doc);
        if (!loc) return;

        const lang = doc.languageId;
        const sel  = editor.selection;

        let content, startLine, endLine;
        if (!sel.isEmpty) {
            content   = doc.getText(sel);
            startLine = sel.start.line + 1;  // convert to 1-based
            endLine   = sel.end.line + 1;
            if (content.length > 12000) content = content.slice(0, 12000) + '\n... [truncated]';
        } else {
            content = doc.getText();
            if (content.length > 65536) content = content.slice(0, 65536) + '\n... [truncated]';
        }

        // Issue #97: for explicit user-driven attach (right-click / command),
        // we honor the user's intent even on external files — they asked for
        // it. We still tag `external` so the UI can flag it.
        this._post({
            type: 'addAttachment',
            payload: { path: loc.rel, content, startLine, endLine, lang, external: loc.external },
        });
        // Focus the chat panel so the user can see the chip was added
        vscode.commands.executeCommand('deepseek.chatView.focus').then(() => {}, () => {});
    }

    /**
     * Called by the selection-change listener (auto, ~300ms debounce) AND
     * by the active-editor-change listener. Always shows a chip for the
     * currently active file. If a non-empty selection exists, the chip also
     * carries the selected text + line range; otherwise it's just a name tag.
     *
     * Issue #97:
     *  - Multi-root aware: paths are computed relative to the *containing*
     *    workspace folder, not just folders[0].
     *  - External files (outside every workspace folder) are no longer
     *    silently dropped. The chip is rendered with an `external` flag so
     *    the user can see what they have open; the prompt-side attachment
     *    block below skips them so they don't auto-leak into requests.
     * @param {import('vscode').TextEditor} [editor]
     */
    attachLiveSelection(editor) {
        if (!editor) editor = vscode.window.activeTextEditor;
        if (!editor) { this.clearLiveSelection(); return; }
        const doc = editor.document;
        const loc = this._resolveDocLocation(doc);
        if (!loc) { this.clearLiveSelection(); return; }

        const lang = doc.languageId;
        const sel  = editor.selection;
        if (sel && !sel.isEmpty) {
            let content = doc.getText(sel);
            const startLine = sel.start.line + 1;
            const endLine   = sel.end.line + 1;
            if (content.length > 12000) content = content.slice(0, 12000) + '\n... [truncated]';
            this._post({
                type: 'setLiveSelection',
                payload: { path: loc.rel, content, startLine, endLine, lang, external: loc.external },
            });
        } else {
            // File is open but no selection: include the full document content
            // (truncated) so that sending the chip attaches the whole file.
            const FILE_CAP = 60 * 1024; // 60KB cap to keep payload reasonable
            let content = doc.getText();
            const truncated = content.length > FILE_CAP;
            if (truncated) content = content.slice(0, FILE_CAP) + '\n... [file exceeded 60KB and was truncated]';
            this._post({
                type: 'setLiveSelection',
                payload: { path: loc.rel, content, lang, external: loc.external },
            });
        }
    }

    /** Remove the live selection chip from the webview. */
    clearLiveSelection() {
        this._post({ type: 'clearLiveSelection' });
    }

    _buildAttachmentBlock() {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return null;
        const doc  = editor.document;
        const loc  = this._resolveDocLocation(doc);
        if (!loc) return null;
        // Issue #97: never auto-leak the content of files outside the workspace
        // into the prompt. The chip is still shown so the user is aware of the
        // file; if they want to include it they must explicitly attach via the
        // right-click command or the `#file` picker.
        if (loc.external) return null;
        const sel  = editor.selection;
        const lang = doc.languageId;
        const rel  = loc.rel;
        const lines = ['<attachments>'];
        lines.push(`The user is currently viewing \`${rel}\` (${lang}).`);
        if (!sel.isEmpty) {
            const selected = doc.getText(sel);
            const capped   = selected.length > 4000 ? selected.slice(0, 4000) + '\n... [selection truncated]' : selected;
            lines.push(`Selection (${rel}:${sel.start.line + 1}-${sel.end.line + 1}):`);
            lines.push('`' + '`' + '`' + lang, capped, '`' + '`' + '`');
        }
        lines.push('Prefer this attachment over scanning the workspace if it answers the question.');
        lines.push('</attachments>');
        return lines.join('\n');
    }

    _insertToEditor(code) {
        const editor = vscode.window.activeTextEditor || vscode.window.visibleTextEditors[0];
        if (!editor) { vscode.window.showWarningMessage('Open a file in the editor first'); return; }
        editor.edit(b => b.replace(editor.selection, code));
        vscode.window.setStatusBarMessage('✓ Code inserted into editor', 2500);
    }

    _sendToTerminal(code, execute) {
        if (!code) return;
        const NAME = 'Deep Copilot';
        let term = vscode.window.terminals.find(t => t.name === NAME);
        if (!term) term = vscode.window.createTerminal({ name: NAME, cwd: wsRoot() });
        term.show(true);
        const cleaned = code.split(/\r?\n/).map(l => l.replace(/^\s*(?:PS\s*[A-Za-z]?:?[^>]*>\s*|[#$]\s+)/, '')).join('\n');
        term.sendText(cleaned, !!execute);
    }

    async _applyCodeBlock(code, lang) {
        const editor = vscode.window.activeTextEditor || vscode.window.visibleTextEditors[0];
        if (!editor) { vscode.window.showWarningMessage('Open a target file in the editor first'); return; }
        if (/^---\s/m.test(code) && /^\+\+\+\s/m.test(code)) {
            const { toolApplyPatch } = require('../tools/exec');
            const result = await toolApplyPatch({ patch: code });
            vscode.window.setStatusBarMessage(result.success ? '✓ Patch applied' : '✗ Patch failed', 3000);
            return;
        }
        const sel = editor.selection;
        if (sel.isEmpty) {
            const fullRange = new vscode.Range(
                editor.document.positionAt(0),
                editor.document.positionAt(editor.document.getText().length)
            );
            editor.edit(b => b.replace(fullRange, code));
        } else {
            editor.edit(b => b.replace(sel, code));
        }
        vscode.window.setStatusBarMessage('✓ Code applied to editor', 2500);
    }

    async _createFileFromCodeBlock(code, lang) {
        const langMap = { js: 'javascript', ts: 'typescript', py: 'python', sh: 'shellscript', bash: 'shellscript', css: 'css', html: 'html', json: 'json', md: 'markdown', yaml: 'yaml', yml: 'yaml', c: 'c', cpp: 'cpp', java: 'java', go: 'go', rs: 'rust' };
        const doc = await vscode.workspace.openTextDocument({ content: code, language: langMap[lang] || lang || 'plaintext' });
        await vscode.window.showTextDocument(doc);
        vscode.window.setStatusBarMessage('✓ Code opened in new file', 2500);
    }

    async revertLastTurn() {
        const run = this._activeRun();
        if (!run || !run.turnSnapshots || run.turnSnapshots.size === 0) {
            vscode.window.showInformationMessage(
                //
                'Deep Copilot: No file changes to revert in this turn.'
            );
            return;
        }
        const count = run.turnSnapshots.size;
        const ok = await vscode.window.showWarningMessage(
            //
            `Revert ${count} file change(s) from this agent turn?`,
            { modal: true },
            'Revert All',
        );
        if (ok !== 'Revert All') return;
        const reverted = [], failed = [];
        for (const [absPath, original] of run.turnSnapshots) {
            try {
                if (original === null) { if (fs.existsSync(absPath)) fs.unlinkSync(absPath); }
                else fs.writeFileSync(absPath, original, 'utf8');
                reverted.push(path.basename(absPath));
            } catch { failed.push(path.basename(absPath)); }
        }
        run.turnSnapshots.clear();
        if (run.pendingEdits) {
            run.pendingEdits.clear();
            this._runPost(run, { type: 'pendingEdits', items: [] });
        }
        const msg =
            //
            `Reverted ${reverted.length} file(s): ${reverted.join(', ')}`;
        failed.length
            ? vscode.window.showWarningMessage(msg + `; Failed: ${failed.join(', ')}`)
            : vscode.window.showInformationMessage(msg);
    }

    // ─── Pending edits panel handlers ────────────────────────────────────────

    /**
     * Apply the user's keep/discard decision on agent-authored edits.
     *  - 'keep'        : mark the entry as accepted, drop it from the panel.
     *  - 'keepAll'     : same for every pending entry.
     *  - 'discard'     : restore the snapshotted `before` content on disk and drop.
     *  - 'discardAll'  : discard every pending entry.
     */
    _handlePendingEdit(action, targetPath, sid) {
        // The panel can outlive a session switch: act on the session it was built for, not on
        // whatever happens to be active when the button is clicked.
        const session = sid || this._store.sessionId;
        const pending = this._pendingFor(session);
        if (!pending || pending.size === 0) {
            this._post({ type: 'pendingEdits', sid: session, items: [] });
            return;
        }
        const matches = (abs) => {
            if (action === 'keepAll' || action === 'discardAll') return true;
            return abs === targetPath;
        };
        const failed = [];
        for (const [abs, entry] of [...pending]) {
            if (entry.status !== 'pending' || !matches(abs)) continue;
            if (action === 'keep' || action === 'keepAll') {
                entry.status = 'accepted';
            } else {
                // discard → restore the snapshotted "before"
                try {
                    if (entry.before === null || entry.before === undefined) {
                        if (fs.existsSync(abs)) fs.unlinkSync(abs);
                    } else {
                        fs.writeFileSync(abs, entry.before, 'utf8');
                    }
                    entry.status = 'discarded';
                    // Keep turnSnapshots untouched: revert_last_turn must still
                    // see the original `before` if the user later asks to undo
                    // the whole turn — and writing the same `before` back is a
                    // no-op for the snapshot-based restore.
                } catch (e) {
                    failed.push(`${path.basename(abs)}: ${e.message}`);
                }
            }
            // Drop resolved entries from the map so the panel cleans up.
            pending.delete(abs);
        }
        if (failed.length) {
            vscode.window.showWarningMessage(
                'Deep Copilot: some files failed to revert: '
                + failed.join('; ')
            );
        }
        // Build the post payload from the session map directly so it works
        // even when no run is active.
        this._post({ type: 'pendingEdits', sid: session, items: this._pendingItems(session) });
    }

    /** The panel payload for one session: pending entries, newest first. */
    _pendingItems(sid) {
        return serializePendingMap(this._pendingFor(sid));
    }

    /**
     * Open a native VS Code diff editor comparing the snapshotted `before` of
     * a pending edit against the current on-disk content. The left-hand side is
     * served by the `deepcopilot-before:` TextDocumentContentProvider that
     * extension.js registers; it calls back into `getPendingBefore(sid, abs)`.
     */
    async _handleOpenEditDiff(targetPath) {
        const sid     = this._store.sessionId;
        const pending = this._pendingFor(sid);
        if (!pending) return;
        const entry = pending.get(targetPath);
        if (!entry) return;
        try {
            // Cache-busting `t` ensures every click yields a fresh URI so VS
            // Code always opens a new diff editor instead of silently
            // re-using a previously closed one. Combined with the
            // `_invalidatePendingBefore` event below it also forces the
            // content provider to be re-queried.
            const ts     = Date.now();
            const beforeUri = vscode.Uri.parse(
                'deepcopilot-before:' + path.basename(targetPath)
                + '?sid=' + encodeURIComponent(sid)
                + '&p='   + encodeURIComponent(targetPath)
                + '&t='   + ts
            );
            try { this._invalidatePendingBefore && this._invalidatePendingBefore(beforeUri); } catch {}
            const afterUri  = vscode.Uri.file(targetPath);
            const title     =
            //
                `Deep Copilot pending: ${path.basename(targetPath)}`;
            // Drop `preview: true` so the diff tab survives the next click;
            // otherwise repeated clicks can replace and instantly close it.
            await vscode.commands.executeCommand('vscode.diff', beforeUri, afterUri, title);
        } catch (e) {
            Logger.info('OPEN_EDIT_DIFF_ERROR', { message: e.message });
            vscode.window.showWarningMessage(
                'Cannot open diff view: ' + e.message
            );
        }
    }

    async _refreshBalance(force) {
        const now = Date.now();
        if (!force && now - this._balanceLastAt < 30_000) return;
        const cfg      = vscode.workspace.getConfiguration('deepseekAgent');
        const provider = str(cfg.get('provider')) || 'deepseek';
        const apiKey   = await this._context.secrets.get('deepseekAgent.apiKey') || '';
        const resolved = resolveProviderConfig(provider, str(cfg.get('apiBaseUrl')), '');
        if (!apiKey) { this._post({ type: 'balanceUpdate', unsupported: true }); return; }
        const result = await fetchBalance({ apiKey, baseUrl: resolved.baseUrl, balanceEndpoint: resolved.balanceEndpoint });
        // null means the provider cannot report a balance at all; an error means we
        // simply could not read it this time. Report the two separately, so the
        // webview can keep the last known figure instead of blanking the footer.
        if (result === null) { this._post({ type: 'balanceUpdate', unsupported: true }); return; }
        if (result.error) {
            Logger.info('BALANCE_FETCH_FAILED', { provider, error: result.error });
            this._post({ type: 'balanceUpdate', error: result.error });
            return;
        }
        this._balanceLastAt = Date.now();
        this._post({ type: 'balanceUpdate', ...result });
    }

    _post(msg) {
        // Broadcast to dedicated editor tab (if open) and every registered
        // WebviewView (sidebar + auxiliary bar) so both instances stay in sync.
        if (this._panel && this._panel.webview) {
            try { this._panel.webview.postMessage(msg); } catch { /* ignore */ }
        }
        for (const v of this._views) {
            try { v.webview.postMessage(msg); } catch { /* ignore */ }
        }
    }

    postToWebview(type, payload) {
        this._post(Object.assign({ type }, payload || {}));
    }
}

module.exports = { ChatViewProvider };
