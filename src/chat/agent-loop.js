// AgentLoop: the agentic while-loop that drives each turn.
//
// Receives its dependencies via constructor (dependency-injection) so the
// loop itself is decoupled from the webview, session storage, and tool layer.
// provider.js wires everything together at startup.
'use strict';

const vscode = require('vscode');

const path                 = require('path');
const { Logger }           = require('../logger');
const { friendlyError }    = require('../errors');
const { computeCost }      = require('../pricing');
const { streamChat } = require('../api/adapter');
const { getProvider, getModel, resolveModel } = require('../providers');
const { sumUsage } = require('./usage-sum');
const { str } = require('../utils/settings');
const { mcpManager }       = require('../mcp');
const { t, tf }            = require('../utils/strings');
const { isViewHidden }     = require('./ui-state');
const {
    estimateMessagesTokens, autoCompactIfNeeded, nuclearCompact, ToolArgsStreamer,
} = require('./compact');
const { readCompactPolicy } = require('./compact-policy');
const { measure, contextStateBlock } = require('./context-meter');
const { chatToolsFromSettings, chatSystemPrompt, resolveInteractionMode, buildCompactApiConfig, buildRequestMessages } = require('./compact-request');
const { AskGate, parseAskBlock, brokenBlockAsCode } = require('./ask-block');
const { HandoffGate, parseHandoffBlock, brokenHandoffAsCode } = require('./handoff-block');
const { _dropOrphanToolCallGroups } = require('./session-store');
const { sanitizeForReminder } = require('./digest');
const {
    onBgJobEnded, offBgJobEnded,
    getActiveBgJobsForSession, waitForNextBgJobEvent,
    cleanupStaleJobs, findTerminalByName, getRecentExecutions, wasSyncReturned,
} = require('../tools/terminal-monitor');

// ─── Skill injection helper (Issue #61 — Step 3) ─────────────────────────────
//
// Appends a synthetic `read_file` tool_call + tool_result pair to `messages`.
// Used by:
//   1. UI slash-command path (handleSend's `skillContent` parameter), and
//   2. the `skill_invoke` tool (Issue #61 — Step 4), so an agent-initiated
//      skill load looks identical to a user-initiated one.
//
// Each call uses a unique tool_call_id (`synthetic_skill_read_<rand>`) so
// nested or repeated skill loads in the same turn do not collide.
//
// @param {Array<{role:string, content:*}>} messages - run.messages array to push into
// @param {string}   skillName - human-readable skill name for the path
// @param {string}   body      - skill body (SKILL.md contents)
// @param {string}   [skillPath] - real on-disk SKILL.md path; if omitted,
//                                 falls back to the default deepcopilot dir.
//                                 Pass the real path so the model sees the
//                                 correct origin (e.g. ~/.claude/skills/...).
function injectSyntheticSkillRead(messages, skillName, body, skillPath) {
    const safeName = String(skillName || 'skill').replace(/[^a-z0-9-]/gi, '-');
    // Issue #94: never emit a literal "~/..." path — it cannot be re-resolved
    // by the model's real read_file call on Windows. Always use an absolute
    // path under the canonical skills directory (kept in sync with skills.js).
    const { DEEPCOPILOT_SKILLS_DIR } = require('../skills');
    const filePath = skillPath
        || path.join(DEEPCOPILOT_SKILLS_DIR, safeName, 'SKILL.md');
    const callId = `synthetic_skill_read_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    // DeepSeek thinking-mode quirk: once any assistant message in history
    // carries reasoning_content, every subsequent assistant message MUST
    // also carry it, or the API returns 400 ("reasoning_content in the
    // thinking mode must be passed back to the API"). Only attach a
    // reasoning_content here when the history already shows thinking mode is
    // live — that way non-DeepSeek providers (which don't round-trip this
    // field) aren't poisoned by a synthetic value, and the providers/index.js
    // backfill stays inactive until real thoughts have already appeared.
    const thinkingLive = Array.isArray(messages) && messages.some(
        m => m && m.role === 'assistant' && typeof m.reasoning_content === 'string' && m.reasoning_content.length > 0,
    );
    const asst = {
        role: 'assistant',
        content: null,
        tool_calls: [{
            id:       callId,
            type:     'function',
            function: {
                name:      'read_file',
                arguments: JSON.stringify({ path: filePath }),
            },
        }],
    };
    if (thinkingLive) {
        asst.reasoning_content = `Loading skill SOP "${safeName}" via read_file to obtain its instructions before proceeding.`;
    }
    messages.push(asst);
    messages.push({
        role:         'tool',
        tool_call_id: callId,
        content:      String(body || ''),
    });
}

class AgentLoop {
    /**
     * @param {{
     *   context          : vscode.ExtensionContext,
     *   store            : import('./session-store').SessionStore,
     *   exec             : import('./tool-executor').ToolExecutor,
     *   getRun           : (sid: string) => object|undefined,
     *   newRun           : (sid: string, seed: object[]) => object,
     *   deleteRun        : (sid: string) => void,
     *   postToRun        : (run, msg) => void,
     *   post             : (msg) => void,
     *   postSessionList  : () => void,
     *   buildAttachment  : () => string|null,
     * }} opts
     */
    constructor(opts) {
        this._context        = opts.context;
        this._store          = opts.store;
        this._exec           = opts.exec;
        this._getRun         = opts.getRun;
        this._newRun         = opts.newRun;
        this._deleteRun      = opts.deleteRun;
        this._saveLastRequest = opts.saveLastRequest;
        this._postToRun      = opts.postToRun;
        this._post           = opts.post;
        this._postSessionList = opts.postSessionList;
        this._buildAttachment = opts.buildAttachment;
        this._onHandoff      = opts.onHandoff || null;
    }

    // ─── Main entry ──────────────────────────────────────────────────────────

    async handleSend(text, attachments = [], skillContent = null, options = {}) {
        // autoResume: when set, this turn is triggered by wake-scheduler (not the
        // user). Skip user-input handling — the wake digest is already queued in
        // run._pendingWakeEvents and will be injected at the top of the agent loop.
        const autoResume = options && options.autoResume ? options.autoResume : null;
        /* When a send is refused before a user bubble is echoed (empty, busy, no API key), the
           caller can hand the text back to the composer instead of losing what was typed. */
        const onRejected = options && typeof options.onRejected === 'function' ? options.onRejected : null;
        const reject = (reason) => { try { if (onRejected) onRejected(reason); } catch { /* never throw */ } };

        if (!autoResume) {
            // Allow attachment-only turns (e.g. user sent just `#symbol:Foo` with
            // no other text). Only reject when there is neither prose nor any
            // attachment payload to ground the model on.
            const hasText = !!(text && text.trim());
            const hasAtt  = Array.isArray(attachments) && attachments.length > 0;
            if (!hasText && !hasAtt && !skillContent) { reject('empty'); return; }
        }

        const _busyCheckSid = autoResume ? autoResume.sid : this._store.sessionId;
        const existingActive = this._getRun(_busyCheckSid);
        if (existingActive && existingActive.busy) { reject('busy'); return; }

        const cfg      = vscode.workspace.getConfiguration('deepseekAgent');
        const provider = str(cfg.get('provider')) || 'deepseek';

        const apiKey = await this._context.secrets.get('deepseekAgent.apiKey');
        const needsKey = !getProvider(provider)?.noApiKey;
        if (needsKey && !apiKey) {
            this._post({ type: 'error', text: t('apiKeyMissing') });
            reject('no-api-key');
            return;
        }

        const sid = autoResume ? autoResume.sid : await this._store.ensure(text);
        let run = this._getRun(sid);
        if (!run) {
            const seed = this._store.loadApiMessages(sid);
            run = this._newRun(sid, seed);
        }
        run.busy = true;

        const model   = resolveModel(provider, str(cfg.get('defaultModel')));
        const baseUrl = str(cfg.get('apiBaseUrl'));
        const mode    = str(cfg.get('approvalMode')) || 'manual';
        const modelCfg = getModel(provider, resolveModel(provider, model)) || { contextWindow: 65536, maxOutputTokens: 16384 };

        // Everything that describes the budget for this turn. Read before the user message is
        // built, because that message carries the state line for it, and before the prompt is
        // built, because the prompt quotes the same numbers as fixed facts.
        const interactionMode = resolveInteractionMode(cfg);
        // Compaction policy — settings-driven, validated and documented in one place. The
        // defaults reproduce the historical numbers (75% budget / 1200 messages / 300 tail /
        // 90% ceiling) but scale with the active model instead of being pinned to one window.
        const policy = readCompactPolicy(cfg, modelCfg, Logger);
        const sysPrompt = chatSystemPrompt(interactionMode, {
            window: policy.window,
            budget: policy.budget,
            hardLimit: policy.hardLimit,
        });

        // Seed from the persisted record: a window reload wipes the in-memory numbers, but the
        // store still holds what the provider reported for this session. Without the seed the
        // first iteration of the turn recomputes a ~2x-low estimate — the ring drops back to a
        // tilde and the compaction trigger measures against the wrong scale — until the first
        // call of the turn reports a fresh fact.
        const _seed = this._store.all().find(x => x.id === sid);
        let _lastCtxTokens = Math.max(0, Number(_seed && _seed.lastPromptTokens) || 0);
        let _lastCtxWindow = 0;
        // Char-heuristic size of the prompt the last reported fact belongs to. The ratio of the
        // two converts our estimates into provider units: the heuristic runs ~3x low on dense
        // tool output.
        let _lastEstTokens = Math.max(0, Number(_seed && _seed.lastEstTokens) || 0);
        const estScale = this._store.estScale(sid);

        // Attachments and images: their order is what the prompt cache keys on.
        // A skill-only invocation (chip with no question, `/skill:<name>` alone) still needs a
        // non-empty user line for the API — the SOP itself arrives as the synthetic read_file.
        const modelText = (text && text.trim()) ? text
            : (skillContent && !autoResume ? 'Follow the loaded skill instructions.' : text);
        let userContent = this._buildUserContent({ text: modelText, attachments, autoResume });
        // Skill injection: simulate a read_file tool call + result BEFORE the user message.
        // This mirrors exactly how GitHub Copilot works: the model "reads" the SKILL.md via
        // tool call, then acts on it as self-obtained instructions rather than user-injected text.
        // The synthetic messages are inserted into run.messages BEFORE the user turn.
        if (!autoResume && skillContent) {
        const skillName = skillContent._skillName || 'skill';
        const skillPath = skillContent._skillPath || null;
        const body      = typeof skillContent === 'string' ? skillContent : skillContent.body;
        injectSyntheticSkillRead(run.messages, skillName, body, skillPath);
        }
        /* Kept across a yield/auto-resume of the same turn (that continuation must not wipe the
           skill before the turn is finally persisted). */
        if (!autoResume) run.skillUsed = (skillContent && skillContent._skillName) || null;

        // Reset the per-turn yield budget and the "summary-before-sleep" nudge
        // guard at the start of EVERY turn (user-triggered and auto-resumed
        // alike). These were previously reset only on the autoResume path, so a
        // normal turn could inherit a non-zero _yieldCount / a tripped
        // _yieldSummaryNudged from an earlier turn — eventually making
        // yield_turn fail and skipping the pre-suspend summary nudge.
        run._yieldCount = 0;
        run._yieldSummaryNudged = false;

        if (autoResume) {
            // Preserve any prior reply object so post-loop persistence still works.
            run.reply = run.reply || { user: '', asst: '', thoughts: '' };
            run.reply.asst = '';
            run.reply.thoughts = '';
            Logger.info('AUTO_RESUME_TURN', {
                sid,
                watcherId: autoResume.watcherId || null,
                trigger:   autoResume.trigger  || null,
                pendingWakes: (run._pendingWakeEvents || []).length,
            });
            this._postToRun(run, {
                type: 'status',
                text: tf('statusAutoResumed', { trigger: autoResume.trigger || 'trigger' }),
            });
            this._postToRun(run, { type: 'replyStart' });
            this._postSessionList();
        } else {
            run.reply = { user: text, asst: '', thoughts: '' };
            // The state before the turn goes into the message itself. A separate message would be
            // read as the turn's intent by the compaction anchor (it looks for the last real user
            // turn) and would need its own marker everywhere; inside the message, both the anchor
            // and the panel keep working unchanged, and the request stays byte-identical to the
            // history that gets persisted.
            const before = measure({
                estimate: estimateMessagesTokens,
                systemPrompt: sysPrompt,
                history: run.messages,
                tokensCtx: { provider, model },
                lastFact: _lastCtxTokens,
                lastEst: _lastEstTokens,
                scale: estScale,
            });
            const stateLine = contextStateBlock({
                used: before.used,
                window: policy.window,
                messages: run.messages.length,
                maxMessages: policy.maxMessages,
                budget: policy.budget,
            });
            if (Array.isArray(userContent)) {
                const head = userContent[0] && userContent[0].type === 'text' ? userContent[0].text : '';
                userContent = [{ type: 'text', text: stateLine + '\n\n' + head }, ...userContent.slice(1)];
            } else {
                userContent = stateLine + '\n\n' + userContent;
            }
            run.messages.push({ role: 'user', content: userContent });
            Logger.info('USER_SEND', { sid, len: (text || '').length, model, baseUrl, mode, text: (text || '').slice(0, 2000) });
            this._postToRun(run, { type: 'userEcho', text, skill: run.skillUsed || null });
            this._postToRun(run, { type: 'replyStart' });
            this._postSessionList();
        }

        run.abortCtrl = new AbortController();
        const signal  = run.abortCtrl.signal;
        const runT0   = Date.now();

        // Helper: throw immediately if user pressed Stop.  Used at every
        // await-boundary so the loop can unwind on the first stop click
        // (issue #58 P0-2).
        const checkAbort = () => { if (signal.aborted) throw new Error('aborted'); };
        const postProgress = (phase, extra = {}) => {
            this._postToRun(run, {
                type: 'progress',
                phase,
                iter: run._iter || 0,
                elapsedMs: Date.now() - runT0,
                ...extra,
            });
        };

        const _itersRaw = Number(cfg.get('maxIterations'));
        // 0 (or unset) means "run until task is complete" — stagnation detection
        // (repeat-tool hints + ABAB cycle guard) is the real runaway guard.
        const MAX_ITERS = (_itersRaw > 0) ? Math.min(200, _itersRaw) : 9999;
        const COMPACT_BUDGET       = policy.budget;
        const COMPACT_MAX_MESSAGES = policy.maxMessages; // hard cap, see the trigger below
        // Messages kept verbatim when the head is summarised: 200 leaves the
        // recent half byte-stable, so one rewrite covers a whole cycle. The old
        // inherited default of 12 once cut a live turn from 322 messages to 15.
        const COMPACT_KEEP_TAIL    = policy.keepTail;
        const MODEL_CTX_HARD_LIMIT = policy.hardLimit;
        const askMode = interactionMode === 'ask';
        // What every turn-level method needs from the caller. One object instead of six names
        // repeated in each signature; per-call values stay in the second argument.
        const turnCtx = { sid, provider, apiKey, baseUrl, model, sysPrompt, askMode };
        // Assembled on demand, never captured: the force-final path at the end of the turn
        // lives outside the iteration loop, and MCP tools can change between iterations.
        // Both the turn and this config build their tool set through the same helper with
        // the same flags, so the two requests cannot drift apart -- and a drift is what
        // costs the prompt cache.
        const compactApiConfig = () => buildCompactApiConfig({
            apiKey, baseUrl, model, provider,
            systemPrompt: sysPrompt,
            tools: chatToolsFromSettings({ cfg, noTools: askMode, mcpDefs: mcpManager.getToolDefs() }),
            // Preferred source: the exact messages the previous request carried.
            lastRequestMessages: run.lastRequestMessages,
        });
        Logger.info('INTERACTION_MODE', { mode: interactionMode });

        // spawn_agent is included here so multiple sub-agent calls issued in the
        // same turn are dispatched concurrently (Phase 1), matching the behaviour of
        // read_file / grep_search.  Serial execution (Phase 2) was the reason
        // sub-agents appeared one after another instead of in parallel.

        // ── Issue #100: active verification nudge + failure safety valve ──────
        // wantsVerifyNudge: set when the user's message suggests a fix/debug intent.
        //   Cleared once run_shell is first called in this turn.
        // verifyNudgeEmitted: ensures we inject the reminder at most once per turn.
        // shellFailCounts: tracks consecutive failures per normalized command.
        const FIX_KEYWORDS = /\bfix\b|\berror\b|\bbroken\b|\bfail\b/i;
        const toolGuard = {
            wantsVerifyNudge: FIX_KEYWORDS.test(typeof text === 'string' ? text : ''),
            verifyNudgeEmitted: false,
            shellFailCounts: new Map(),
            recentToolSig: [],
            repeatHintEmitted: new Set(),
            writeErrorCount: 0,
        };

        let iter = 0;
        let lastDeltaFlush = 0;
        let pendingDelta   = '';
        // Holds back a trailing <ask> panel so its tags never flash in the chat as text.
        let askGate = new AskGate();
        // The same for a <handoff> block, which only exists while a discussion is running.
        let handoffGate = new HandoffGate();
        const flushDelta = () => {
            if (!pendingDelta) return;
            const txt = handoffGate.push(askGate.push(pendingDelta));
            pendingDelta = '';
            if (txt) this._postToRun(run, { type: 'replyDelta', text: txt });
        };

        let lastUsageAt = null;
        // Summed across every API call this turn makes — one per iteration.
        // Everything the turn spends, in one object: the loop, the compaction fold and the
        // force-final block all add to it, and each of them can move into a method without an
        // out-parameter.
        const turn = { usage: null, cost: 0 };
        let messagesSnapshot = null; // snapshot of run.messages before each API call; restored on protocol error
        let yielded = false;         // the model suspended the turn on a watcher — an auto-resume follows
        let turnFailed = false;      // the inner try caught a non-abort error

        // Seed values are read at the top of the turn, together with the policy — see the
        // comment there for why they cannot be re-derived here.

        // ── Bg-job end notifications (terminal-monitor push) ──────────────────
        // Collect events from background terminals; injected as system-reminders
        // at the top of each iteration so the model learns of completion promptly.
        // Session-scoped helper: only returns bg jobs started by THIS session so
        // that an unrelated session's long-running job doesn't trap this loop.
        const myBgJobs = () => getActiveBgJobsForSession(sid);
        run._pendingBgJobEvents = [];
        // Wake-scheduler auto-resume events (watch/yield_turn). Provider.autoResume
        // may have queued events BEFORE handleSend was invoked (the resume path),
        // so only initialise when the field does not already exist — preserving
        // anything the scheduler pushed in.
        if (!Array.isArray(run._pendingWakeEvents)) run._pendingWakeEvents = [];
        // Issue #167: track bg jobs that were started by run_shell_bg WITHIN this
        // run. The BG_WAIT_SKIPPED_MODEL_DONE early-exit path is safe for
        // pre-existing long-running jobs (dev servers, watchers from earlier
        // turns), but it must NOT fire when the model just spawned a new
        // background task in this very turn — otherwise the model can
        // "promise to notify you when done" and silently end the run before
        // any completion event is delivered. tool-executor passes
        // ctx.registerBgJob into bg-shell so each freshly started jobId is
        // recorded here; we clear entries on end so memory is bounded.
        run._sessionStartedBgJobs = new Set();
        // Bg jobs the model has actively inspected via read_terminal in this run.
        // Populated by tool-executor; consumed by the BG_WAIT_SKIPPED_MODEL_DONE
        // guard so the turn refuses to end while a monitored job is still alive
        // (e.g. user asked the model to watch a training that was started in an
        // earlier turn — `_sessionStartedBgJobs` alone wouldn't catch this).
        run._monitoredBgJobs = new Set();
        // Only accept job-end events for jobs that belong to THIS session.
        // Require an exact sessionId match so events without a sessionId (orphaned
        // terminals not registered via addActiveBgJob) are also dropped — this
        // ensures complete isolation between concurrent sessions.
        const _bgJobEndHandler = (payload) => {
            if (!payload || payload.sessionId !== sid) return;
            run._pendingBgJobEvents.push(payload);
            if (payload.jobId) {
                run._sessionStartedBgJobs.delete(payload.jobId);
                run._monitoredBgJobs.delete(payload.jobId);
            }
        };
        onBgJobEnded(_bgJobEndHandler);

        // Clean up stale active-job entries from previous turns BEFORE starting
        // the loop.  Stale entries (job ended without SI event, or terminal closed
        // without firing onDidCloseTerminal) would cause the inner bg-wait loop to
        // spin forever if not removed here.
        cleanupStaleJobs();

        // Track the TOTAL bg-wait time accumulated across ALL outer iterations in
        // this turn.  MAX_WAIT_MS is the ceiling PER INNER LOOP; we need a separate
        // turn-level budget to prevent the outer loop from re-entering the inner loop
        // indefinitely when a job never fires its end event.
        const BG_WAIT_TURN_START  = Date.now();
        const MAX_BG_WAIT_PER_TURN = 4 * 60 * 60_000; // 4 h total per agent turn

        try { // P0-2: outer guard — run.busy is always cleared even if the catch handler itself throws
        try {
            while (iter++ < MAX_ITERS) {
                run._iter = iter;
                checkAbort();

                // ── Inject pending bg-job end notifications ───────────────────
                // terminal-monitor fires onBgJobEnded() when a deepseek-job-*
                // terminal finishes; events accumulate in run._pendingBgJobEvents
                // and are injected here so the model sees them on the next LLM call.
                if (run._pendingBgJobEvents && run._pendingBgJobEvents.length) {
                    const events = run._pendingBgJobEvents.splice(0);
                    for (const ev of events) {
                        // Skip events whose tool call already returned the
                        // final result synchronously (bg-shell early-exit).
                        if (wasSyncReturned(ev.jobId)) {
                            Logger.info('BG_JOB_END_SKIPPED_SYNC', { jobId: ev.jobId });
                            continue;
                        }
                        const exitLabel = ev.exitCode === 0 ? 'SUCCESS'
                            : ev.exitCode == null ? 'unknown' : 'FAILED';
                        const durSec = Math.round((ev.durationMs || 0) / 1000);
                        run.messages.push({
                            role: 'user',
                            content: [
                                '<system-reminder>',
                                `Background job "${ev.jobId}" has FINISHED.`,
                                `Exit code: ${ev.exitCode ?? 'unknown'} (${exitLabel}) | Duration: ${durSec}s`,
                                ev.output ? `Last output:\n${sanitizeForReminder(ev.output)}` : '(no output captured)',
                                '</system-reminder>',
                            ].join('\n'),
                        });
                        Logger.info('BG_JOB_END_INJECTED', { jobId: ev.jobId, exitCode: ev.exitCode, durSec });
                    }
                }
                // ── Inject pending auto-wake events (from wake-scheduler) ─────
                // Same pattern as bg-job events: pushed by wake-scheduler when a
                // watch condition fires; surfaced as system-reminder so the model
                // sees the digest at the top of its next turn.
                if (run._pendingWakeEvents && run._pendingWakeEvents.length) {
                    const wevs = run._pendingWakeEvents.splice(0);
                    for (const ev of wevs) {
                        run.messages.push({
                            role: 'user',
                            content: [
                                '<system-reminder channel="auto-wake">',
                                sanitizeForReminder(ev.digest || '(no digest)'),
                                '</system-reminder>',
                            ].join('\n'),
                        });
                        Logger.info('WAKE_EVENT_INJECTED', {
                            sid,
                            watcherId: ev.watcherId,
                            trigger: ev.trigger,
                            digestLen: (ev.digest || '').length,
                        });
                    }
                }
                // Issue #142 P2-3: users can disable MCP tool injection for sessions that do
                // not need it. The turn and compaction have to agree on that set — the prompt
                // cache keys on the whole request, so MCP tools present on one side only miss
                // the persisted prefix unit.
                const chatTools = chatToolsFromSettings({
                    cfg,
                    noTools: askMode,
                    mcpDefs: mcpManager.getToolDefs(),
                });
                // DeepSeek prefix-cache tuning: compaction rewrites the head of
                // the history, so it must fire as rarely as possible. Earlier
                // revisions dropped the "every 12 iterations" trigger and the
                // eager re-compaction on persist for exactly that reason.
                //
                // It now fires on either of two signals: the history grew past
                // COMPACT_MAX_MESSAGES, or the *expected* prompt size exceeds
                // COMPACT_BUDGET. The expected size is the provider-reported
                // fact plus the growth since that report, converted into
                // provider units by the fact/estimate ratio of the previous
                // pair — the same _scale compact.js applies internally. A bare
                // estimate cannot be compared with the budget at all, and the
                // fact alone ignores tool results appended since the last call.
                const tokCtx = { provider, model };
                // Fallback factor for the case with no fact at all: the first
                // turn of a session, or the turn right after a compaction. The
                // session's smoothed ratio is the only honest number there — 1
                // would understate every estimate by the same 2-3x.
                let estTokens = 0, ctxExpected = 0;
                const evalCtxExpected = () => {
                    const m = measure({
                        estimate: estimateMessagesTokens,
                        systemPrompt: sysPrompt,
                        history: run.messages,
                        tokensCtx: tokCtx,
                        lastFact: _lastCtxTokens,
                        lastEst: _lastEstTokens,
                        scale: estScale,
                    });
                    estTokens = m.estTokens;
                    ctxExpected = m.used;
                };
                evalCtxExpected();
                const overByCount  = run.messages.length > COMPACT_MAX_MESSAGES;
                const overByTokens = ctxExpected > COMPACT_BUDGET;
                await this._compactIfNeeded(run, turnCtx, {
                    iter, overByCount, overByTokens, budget: COMPACT_BUDGET,
                    keepTail: COMPACT_KEEP_TAIL, maxMessages: COMPACT_MAX_MESSAGES, ctxExpected,
                    lastCtxTokens: _lastCtxTokens, compactApiConfig, turn, postProgress, tokCtx, estScale,
                    recomputeCtx: () => {
                        _lastCtxTokens = 0;
                        _lastEstTokens = 0;
                        evalCtxExpected();
                        return ctxExpected;
                    },
                });

                // Issue #142 P3-3 / #149: broadcast context usage so the webview can
                // render a real-time usage bar. ctxExpected is exactly the number
                // the compaction trigger compares against the budget — the reported
                // fact plus the growth since it, in provider units, or the raw
                // estimate while no fact exists yet. Sending the bare fact would
                // leave the ring one iteration behind the history it describes.
                try {
                    const ctxWindow = modelCfg.contextWindow || 65536;
                    _lastCtxWindow = ctxWindow;
                    this._postToRun(run, {
                        type: 'ctxUsage',
                        window: ctxWindow,
                        tokens: ctxExpected,
                        source: _lastCtxTokens > 0 ? 'fact' : 'estimate',
                    });
                } catch { /* never block the loop on a UI broadcast */ }
                checkAbort();

                this._injectIterationHints(run, turnCtx, { iter, toolGuard });

                let assistantText = '';
                let reasoningText = '';

                // Pre-flight hard token cap — prevents HTTP 400 context-too-long errors.
                // MODEL_CTX_HARD_LIMIT is derived from the active model's contextWindow
                // (90% of capacity, computed above the while loop).
                //
                // Issue #142 P0-2: extended emergency compaction ladder + nuclear
                // fallback.  We NEVER bail out with a CTX_LIMIT error — if nothing
                // else fits, nuclearCompact() reduces history to {firstUser +
                // summary + lastUser} and we continue the turn.
                // The cap guards against HTTP 400, so it compares the same expected
                // size the compaction trigger uses: the reported fact plus the
                // growth since it, in provider units. The bare fact misses the tool
                // results appended after the last call, and the raw estimate is
                // ~3x low — neither is safe as a ceiling check.
                // ── Pre-flight hard cap: the emergency ladder, then nuclear ──
                await this._preflightCompact(run, turnCtx, {
                    iter, tokCtx,
                    lastCtxTokens: _lastCtxTokens, hardLimit: MODEL_CTX_HARD_LIMIT, ctxExpected,
                });
                const { msgs: finalMsgs, snapshot } = this._assembleRequest(run, turnCtx, {
                    iter, estTokens, ctxExpected, lastCtxTokens: _lastCtxTokens, checkAbort,
                });
                messagesSnapshot = snapshot;

                // A fresh gate for every request: a panel shown in one iteration must not leave
                // the gate closed for the next one, or its tags would reach the webview as text.
                askGate = new AskGate();
                handoffGate = new HandoffGate();
                const res = await this._streamOnce(run, turnCtx, {
                    chatTools, messages: finalMsgs,
                    signal, iter, postProgress, gate: askGate, gateHandoff: handoffGate, estTokens, turn, flushDelta,
                    onText: (delta) => {
                        pendingDelta += delta;
                        const now = Date.now();
                        if (pendingDelta.length >= 256 || now - lastDeltaFlush >= 60) {
                            lastDeltaFlush = now;
                            flushDelta();
                        }
                    },
                });
                const { toolCalls, usage, sentMessages } = res;
                assistantText = res.assistantText;
                reasoningText = res.reasoningText;
                if (res.lastTokens > 0) { _lastCtxTokens = res.lastTokens; _lastEstTokens = estTokens; }

                if (!toolCalls.length) {
                    // ── P0: empty-response self-heal ──────────────────────────────
                    // A turn that produces NO tool calls is normally a final reply.
                    // But occasionally the model emits a degenerate response: no
                    // tool call AND no assistant text (often just mimicking the
                    // reasoning placeholder, then stopping). The old code treated
                    // that as "done" and broke out of the loop, silently ending the
                    // turn mid-task ("ghost interruption"). Instead, when the reply
                    // is empty and there are no background jobs to wait on, inject a
                    // forward nudge and retry — capped to avoid an infinite loop if
                    // the model genuinely has nothing to say.
                    if (!assistantText.trim() && myBgJobs().size === 0) {
                        run._emptyReplyRetries = (run._emptyReplyRetries || 0) + 1;
                        if (run._emptyReplyRetries <= 2) {
                            Logger.info('EMPTY_REPLY_RETRY', { sid, iter, attempt: run._emptyReplyRetries });
                            run.messages.push({
                                role: 'user',
                                content: '<system-reminder>\nYour previous response was empty — no text and no tool call. Do NOT stop here. Continue the task: call the next appropriate tool, or if every step is genuinely complete, write the final summary for the user.\n</system-reminder>',
                            });
                            continue; // outer while → one more API call
                        }
                        // Retries exhausted: fall through to the normal end-of-turn
                        // path so the loop can terminate instead of spinning.
                        Logger.info('EMPTY_REPLY_GIVEUP', { sid, iter, attempts: run._emptyReplyRetries });
                    } else {
                        // Any non-empty (or bg-job-bearing) reply resets the counter
                        // so the cap only applies to CONSECUTIVE empty responses.
                        run._emptyReplyRetries = 0;
                    }

                    run.messages.push({ role: 'assistant', content: assistantText, ...(reasoningText ? { reasoning_content: reasoningText } : {}) });

                    // ── Keep loop alive while bg jobs are running ─────────────────
                    // If the model produced a final reply but there are still active
                    // background jobs (run_shell_bg with shell integration), do NOT
                    // exit.  Enter a silent-wait inner loop that keeps the async
                    // context alive without burning API tokens on every poll.
                    //
                    // Inner loop behaviour:
                    //   - Polls every BG_POLL_MS for a job-end event.
                    //   - On event → queue it; break inner loop → outer continue →
                    //     event injected at top → ONE API call with real results.
                    //   - On BG_SNAPSHOT_MS timeout with no event → inject a progress
                    //     snapshot; break inner loop → ONE API call so model can
                    //     narrate progress if desired.
                    //   - MAX_WAIT_MS hard ceiling prevents eternal wait (e.g. 4 h).
                    if (myBgJobs().size > 0) {
                        const outcome = await this._waitForBackgroundJobs(run, turnCtx, {
                            iter, assistantText, myBgJobs, checkAbort, signal, postProgress,
                            maxWaitPerTurn: MAX_BG_WAIT_PER_TURN, waitStart: BG_WAIT_TURN_START,
                        });
                        if (outcome === 'break') break;
                        continue;
                    }

                    break;
                }

                // Reached only when toolCalls.length > 0: a productive turn, so
                // clear the consecutive-empty-response counter (P0 self-heal).
                run._emptyReplyRetries = 0;

                run.messages.push({
                    role: 'assistant',
                    content: assistantText || null,
                    ...(reasoningText ? { reasoning_content: reasoningText } : {}),
                    tool_calls: toolCalls.map(tc => ({
                        id: tc.id, type: 'function',
                        function: { name: tc.name, arguments: tc.args },
                    })),
                });

                this._postToRun(run, { type: 'newTurn' });

                // ── Tool dispatch ─────────────────────────────────────────────
                await this._dispatchTools(run, toolCalls, {
                    mode, signal, checkAbort, postProgress, guard: toolGuard,
                });
                // update_plan is a pure UI action (sidebar only); it makes no task progress.
                // Reclaim the iteration slot so plan housekeeping doesn't eat into the real
                // work budget.  iter was already incremented by while(iter++ < MAX_ITERS),
                // so decrementing here brings the count back as if this loop body never ran.
                if (toolCalls.length > 0 && toolCalls.every(tc => tc.name === 'update_plan')) {
                    iter--;
                    Logger.info('PLAN_ONLY_ITER_RECLAIMED', { sid, iter });
                }

                // ── yield_turn: model explicitly suspended this turn ──────────
                // The yield_turn tool sets run._yieldRequested when at least one
                // watcher is armed. Break out cleanly so the turn ends; the
                // session will auto-resume via Provider.autoResume when the
                // scheduler fires.
                // ── yield_turn: model explicitly suspended this turn ──────────
                if (run._yieldRequested) {
                    if (this._handleYield(run, turnCtx, { iter, assistantText }) === 'continue') continue;
                    yielded = true;
                    break;
                }
            } // end while

            // Force-final summary when iteration cap is hit with no reply yet
            if (iter > MAX_ITERS && !run.reply.asst.trim()) {
                await this._forceFinalReply(run, turnCtx, {
                    signal, iter, compactApiConfig, compactBudget: COMPACT_BUDGET, keepTail: COMPACT_KEEP_TAIL,
                    lastCtxTokens: _lastCtxTokens, turn,
                });
            }
        } catch (e) {
            // Restore the last known-good message state to prevent persisting a
            // sequence that triggered an API protocol error (e.g. HTTP 400).
            if (messagesSnapshot) run.messages = messagesSnapshot;
            Logger.info('LOOP_ERROR', { sid, message: e.message, stack: (e.stack || '').slice(0, 1500) });
            if (e.message !== 'aborted') {
                const fe = friendlyError(e);
                turnFailed = true;
                this._postToRun(run, { type: 'error', title: fe.title, text: fe.tip, code: fe.code, retryable: fe.retryable, raw: fe.raw });
            }
        }

        Logger.info('SEND_END', { sid, iters: iter - 1, asst_chars: run.reply.asst.length });
        Logger.flush();

        try { flushDelta(); } catch {}
        const wasAborted = signal.aborted;
        this._postToRun(run, { type: 'replyEnd', empty: false, aborted: wasAborted });
        this._postToRun(run, { type: 'status', text: '' });
        if (wasAborted) this._postToRun(run, { type: 'stopped' });

        // Persist turn
        const r = run.reply;
        /* The turn number notifications show: how many turns the session had before this one.
           Captured before append(), because append() bumps totals.turns only when the saved turn
           carries usage — and a turn without usage (or not saved at all) still has its number. */
        let turnsBefore = 0;
        try {
            const se0 = (this._store.all() || []).find(x => x.id === sid);
            turnsBefore = (se0 && se0.totals && se0.totals.turns) || 0;
        } catch {}
        if (!run.discarded && (r.user || r.asst || run.skillUsed)) {
            // Persist the whole turn, not only its last iteration: a turn with
            // tool calls makes one API call per iteration and each reports its
            // own usage, while the session totals (and the footer restored from
            // them after a reload) read this one record.
            let usageWithCost = null;
            if (turn.usage) {
                usageWithCost = Object.assign({}, turn.usage, { cost_cny: turn.cost });
            }
            await this._store.append(sid, r.user, r.asst, r.thoughts, usageWithCost, run.messages, run.skillUsed || null);
            this._store.maybeAutoName(
                sid, r.user, r.asst,
                () => this._context.secrets.get('deepseekAgent.apiKey'),
                () => {
                    const c = vscode.workspace.getConfiguration('deepseekAgent');
                    return (c.get('apiBaseUrl') || '').trim() || 'https://api.deepseek.com';
                },
            ).catch(() => {});
        }

        // The turn landed while the VS Code window is not in focus. The chat webview always plays
        // the short outcome sound (done rising, failed falling); a minimised (hidden) window
        // additionally raises a desktop toast — two distinct sounds, so the outcome is
        // recognisable while the generic toast sound says "look here". A visible but unfocused
        // window gets the sound only: a toast over something the user can see is noise. An abort
        // (Stop), a watcher suspension (auto-resume follows) and a discarded run stay quiet; a
        // failed turn says "failed" in the body and plays its own falling sound.
        try {
            const ncfg = vscode.workspace.getConfiguration('deepseekAgent');
            const unfocused = vscode.window.state && vscode.window.state.focused === false;
            if (!wasAborted && !yielded && !run.discarded && ncfg.get('notifyOnTurnEnd') !== false && unfocused) {
                try { Logger.info('TURN_NOTIFY', { hidden: isViewHidden(), turnFailed }); } catch {}
                this._post({ type: 'playSound', kind: turnFailed ? 'failed' : 'done' });
                if (isViewHidden()) {
                    const { notifyOs, clickTarget } = require('./notify-os');
                    const wf = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
                    /* The toast names the session and the turn number — not the prompt itself. */
                    let sessTitle = t('sessionUntitled');
                    try {
                        const se = (this._store.all() || []).find(x => x.id === sid);
                        if (se && se.title) sessTitle = se.title;
                    } catch { /* fall back to Untitled */ }
                    const turnNo = turnsBefore + 1;
                    notifyOs({
                        title: 'Deep Copilot — turn-end notification',
                        body: `${sessTitle} — turn #${turnNo} ${turnFailed ? 'failed' : 'done'}`.slice(0, 160),
                        activate: ncfg.get('toastClickFocus') !== false
                            ? clickTarget(vscode.env && vscode.env.uriScheme, wf && wf.uri ? wf.uri.fsPath : '') : '',
                    });
                }
            }
        } catch { /* a notification must never fail a turn */ }

        // Issue #142 P3-3: send final context usage so the webview footer ring
        // stays accurate between turns (run is deleted below).
        if (_lastCtxTokens > 0 && _lastCtxWindow > 0 && !run.discarded) {
            this._postToRun(run, {
                type: 'ctxUsage',
                window: _lastCtxWindow,
                tokens: _lastCtxTokens,
                source: 'fact',
            });
        }
        this._deleteRun(sid);
        this._postSessionList();
        } finally { // P0-2: guarantees busy flag is cleared on any exit path
            offBgJobEnded(_bgJobEndHandler);
            run.abortCtrl = null;
            run.busy = false;
        }
    }

    /**
     * One iteration's tool calls: read-only work in parallel, mutations serially, then the tool
     * messages and the guard hints. It writes into run.messages — that is the contract — and the
     * cross-iteration state (repeat windows, failure counters, the verification nudge) arrives in
     * `guard`, so the loop keeps a single owner for it.
     */
    async _dispatchTools(run, toolCalls, { mode, signal, checkAbort, postProgress, guard }) {
        const READ_ONLY = new Set(['read_file', 'list_dir', 'grep_search', 'find_files', 'web_search', 'web_fetch', 'spawn_agent']);
        // ── Parallel read / serial mutating dispatch ──────────────────
        const results = new Array(toolCalls.length);
        checkAbort();

        // Phase 1: read-only tools in parallel
        const parallelTasks = [];
        for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i];
            if (!READ_ONLY.has(tc.name)) continue;
            const args = this._exec.logToolStart(run, tc);
            const tT0  = Date.now();
            postProgress('tool_running', { activeTool: tc.name });
            parallelTasks.push(
                this._exec.execute(tc.name, args, mode, run, signal, tc.id)
                    .catch(e => `Error: ${e.message}`)
                    .then(res => {
                        results[i] = { tc, args, result: this._exec.logToolResult(run, tc, res, Date.now() - tT0) };
                    })
            );
        }
        if (parallelTasks.length) await Promise.all(parallelTasks);
        checkAbort();

        // Phase 2: mutating tools serially
        // Regex to detect sleep/wait commands the model sometimes uses to poll bg jobs.
        // When pending bg-job events are already queued, skip the sleep entirely so the
        // failure (or success) is surfaced immediately on the next outer iteration instead
        // of after a 15-30 second unnecessary delay.
        const _BG_SLEEP_PAT = /^\s*(ping\s+-n\s+\d+\b|sleep\s+\d+|Start-Sleep\b)/i;
        for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i];
            if (READ_ONLY.has(tc.name)) continue;
            checkAbort();
            const args = this._exec.logToolStart(run, tc);
            const tT0  = Date.now();
            postProgress('tool_running', { activeTool: tc.name });
            let rawResult = '';
            // If a bg-job event is already queued and the model is trying to sleep/wait,
            // skip the sleep — the event will be injected at the top of the next iteration.
            if (
                tc.name === 'run_shell' &&
                run._pendingBgJobEvents && run._pendingBgJobEvents.length > 0 &&
                _BG_SLEEP_PAT.test(String((args && args.command) || ''))
            ) {
                rawResult = '[wait skipped: a background job has already finished — result details follow in the next message]';
                Logger.info('SLEEP_SKIPPED_BGJOBEVENT', { command: args && args.command });
            } else {
                try { rawResult = await this._exec.execute(tc.name, args, mode, run, signal, tc.id); }
                catch (e) { rawResult = `Error: ${e.message}`; }
            }
            results[i] = { tc, args, result: this._exec.logToolResult(run, tc, rawResult, Date.now() - tT0) };
        }
        checkAbort();

        // Phase 3: push tool messages + loop-guard checks
        // IMPORTANT: The API requires all tool result messages to form a contiguous
        // block immediately after their assistant{tool_calls} message — inserting
        // any other role mid-block causes HTTP 400. Hints (role:'user') are therefore
        // collected in pendingHints and appended only AFTER every tool result is pushed.
        const SHELL_ERROR_PAT = /error|failed|exception|unrecognized|unexpected token|cannot|access.?denied|not recognized|garbled|malformed/i;
        // Only dedicated file-write tools count toward write-category failures.
        // run_shell is intentionally excluded: compile/lint/check commands often
        // fail for environment reasons (missing headers, etc.) unrelated to writes.
        const WRITE_TOOLS = new Set(['write_file']);
        const pendingHints = []; // hints collected here; pushed after all tool messages
        for (let i = 0; i < toolCalls.length; i++) {
            const { tc, result } = results[i];
            run.messages.push({ role: 'tool', tool_call_id: tc.id, content: String(result) });

            const resStr  = String(result);
            const lowInfo = resStr.length < 80 || /^\(no output/.test(resStr) || /^Exit \d+: ?$/.test(resStr.trim());
            const key     = tc.name + '|' + (tc.args || '');
            const sig     = resStr.slice(0, 60) + '||' + resStr.slice(-60);
            guard.recentToolSig.push({ key, sig, lowInfo });
            if (guard.recentToolSig.length > 8) guard.recentToolSig.shift();

            // (a) Same key+sig repeated → queue per-tool hint once
            const sameKeySig = guard.recentToolSig.filter(e => e.key === key && e.sig === sig && e.lowInfo);
            if (sameKeySig.length >= 2 && !guard.repeatHintEmitted.has(key)) {
                guard.repeatHintEmitted.add(key);
                pendingHints.push({
                    role: 'user',
                    content: `<system-reminder>\nYou have called \`${tc.name}\` with the same arguments ${sameKeySig.length} times and received the same low-information result. STOP retrying this exact approach. Pick a fundamentally different strategy: (1) redirect command output to a file then read_file it back, (2) use a different tool (read_file/grep_search/list_dir/find_files), (3) split the operation into smaller verifiable steps, (4) ask the user for clarification. Do not repeat this call.\n</system-reminder>`,
                });
                Logger.info('REPEAT_HINT_INJECTED', { tool: tc.name, occurrences: sameKeySig.length });
            }

            // (b) ABAB cycle detection → queue hint once
            if (guard.recentToolSig.length >= 6 && !guard.repeatHintEmitted.has('__cycle__')) {
                const last6 = guard.recentToolSig.slice(-6);
                const ks = last6.map(e => e.key);
                if (ks[0] === ks[2] && ks[2] === ks[4] && ks[1] === ks[3] && ks[3] === ks[5] && ks[0] !== ks[1]) {
                    guard.repeatHintEmitted.add('__cycle__');
                    pendingHints.push({
                        role: 'user',
                        content: `<system-reminder>\nYou are oscillating between two tool calls without making progress. Stop the cycle. Either commit to one path with a fundamentally different argument set, or write a plain-text reply explaining what you found and ask the user how to proceed.\n</system-reminder>`,
                    });
                    Logger.info('CYCLE_HINT_INJECTED', { keys: [ks[0], ks[1]] });
                }
            }

            // (c) Write-category error classification (#40)
            // Detect consecutive write_file failures and queue a categorical-switch hint.
            if (WRITE_TOOLS.has(tc.name) && SHELL_ERROR_PAT.test(resStr)) {
                guard.writeErrorCount++;
                if (guard.writeErrorCount >= 2 && !guard.repeatHintEmitted.has('__write_category__')) {
                    guard.repeatHintEmitted.add('__write_category__');
                    pendingHints.push({
                        role: 'user',
                        content: `<system-reminder>\nMultiple write operations have failed in a row. This is a CATEGORY failure — do not try another shell or write variant.\n\nClassify the error and switch category:\n- Garbled / missing chars / bad escaping → shell escape issue → use \`write_file\` (dedicated tool) with the exact content string\n- "Access Denied" / "Permission denied" → permissions → change the target path\n- "file in use" / "cannot access" → file lock → use a temp path\n- "not recognized" / "command not found" → missing tool → use a built-in alternative\n\nOne failure = entire category eliminated. If two categories have already failed, stop and ask the user.\n</system-reminder>`,
                    });
                    Logger.info('WRITE_CATEGORY_HINT_INJECTED', { tool: tc.name, writeErrorCount: guard.writeErrorCount });
                }
            } else if (WRITE_TOOLS.has(tc.name) && !SHELL_ERROR_PAT.test(resStr)) {
                // Successful write resets the counter
                guard.writeErrorCount = 0;
            }

            // (d) Context compression for large shell error results (#44).
            // Restricted to run_shell to avoid compressing legitimate read_file
            // content that merely contains words like "error" or "failed".
            const COMPRESS_THRESHOLD = 2000;
            if (tc.name === 'run_shell' && resStr.length > COMPRESS_THRESHOLD && SHELL_ERROR_PAT.test(resStr)) {
                const lastMsg = run.messages[run.messages.length - 1];
                if (lastMsg && lastMsg.role === 'tool' && lastMsg.tool_call_id === tc.id) {
                    // Compress the `text` field inside the JSON to preserve a valid
                    // structured payload; only fall back to raw-string slicing when
                    // the result is not a JSON object (old error-path strings).
                    let compressed = resStr;
                    try {
                        const parsed = JSON.parse(resStr);
                        if (parsed && typeof parsed.text === 'string' && parsed.text.length > COMPRESS_THRESHOLD) {
                            const head = parsed.text.slice(0, 300);
                            const tail = parsed.text.slice(-100);
                            parsed.text = `${head}\n...[compressed: ${parsed.text.length} chars total]...\n${tail}`;
                            compressed = JSON.stringify(parsed);
                        }
                    } catch {
                        // Plain string result (error/timeout path) — slice the raw string.
                        const head = resStr.slice(0, 300);
                        const tail = resStr.slice(-100);
                        compressed = `${head}\n...[error output compressed: ${resStr.length} chars total]...\n${tail}`;
                    }
                    lastMsg.content = compressed;
                    Logger.info('TOOL_RESULT_COMPRESSED', { tool: tc.name, original: resStr.length, compressed: lastMsg.content.length });
                }
            }

            // (e) Issue #100 — failure safety valve: same command fails ≥ 3 times.
            // Normalise the command string, track per-command failure count, and
            // inject a "stop / switch strategy" hint once the threshold is reached.
            if (tc.name === 'run_shell') {
                // run_shell was invoked — no longer need the verify nudge
                guard.wantsVerifyNudge = false;
                // Determine whether this invocation was a failure.
                // shell.js returns a JSON object on normal exit and a plain string
                // on error paths; check both representations.
                const isShellFailure = (() => {
                    try { const p = JSON.parse(resStr); return p.exitCode !== 0; } catch {}
                    return /^(?:Exit |Error:)/.test(resStr);
                })();
                let cmdKey = '';
                try {
                    const a = typeof tc.args === 'string' ? JSON.parse(tc.args || '{}') : (tc.args || {});
                    cmdKey = String(a.command || '').replace(/\s+/g, ' ').trim();
                } catch {}
                if (cmdKey) {
                    if (isShellFailure) {
                        const failCount = (guard.shellFailCounts.get(cmdKey) || 0) + 1;
                        guard.shellFailCounts.set(cmdKey, failCount);
                        const hintKey = '__shell_fail__' + cmdKey;
                        if (failCount >= 3 && !guard.repeatHintEmitted.has(hintKey)) {
                            guard.repeatHintEmitted.add(hintKey);
                            pendingHints.push({
                                role: 'user',
                                content: `<system-reminder>\nThe command \`${cmdKey}\` has failed ${failCount} consecutive times. Stop retrying this exact approach. Switch strategy — try a different command, a different fix, or explain clearly to the user what is blocking and suggest concrete next steps. Do not run the same failing command again.\n</system-reminder>`,
                            });
                            Logger.info('SHELL_FAIL_VALVE_INJECTED', { command: cmdKey, failCount });
                        }
                    } else {
                        guard.shellFailCounts.delete(cmdKey); // reset on success
                    }
                }
            }
        } // end Phase 3 for-loop

        // Phase 3b: flush any skill_invoke-deferred synthetic read_file pairs.
        // skill_invoke no longer injects inline (doing so mid-block broke the
        // contiguous tool-call sequence and caused _dropOrphanToolCallGroups to
        // drop the real assistant message + its reasoning_content).  Instead it
        // queues the injection here, after all real tool results are in place.
        if (Array.isArray(run._pendingSkillInjections) && run._pendingSkillInjections.length) {
            for (const { name, body, skillPath } of run._pendingSkillInjections) {
                injectSyntheticSkillRead(run.messages, name, body, skillPath);
            }
            run._pendingSkillInjections = [];
        }

        // Append deferred hints after all tool messages — preserves the required
        // API sequence: assistant{tool_calls} → N×tool → (optional) user hints.
        for (const hint of pendingHints) run.messages.push(hint);
    }

    /**
     * The last-ditch reply when the iteration cap is reached without an answer: squeeze once for
     * room, ask for a plain-text summary with the tools off, and charge both requests — the
     * summariser and the reply — to the turn. They never pass through the loop's usage event.
     */
    async _forceFinalReply(run, ctx, {
        signal, iter,
        compactApiConfig, compactBudget, keepTail, lastCtxTokens, turn,
    }) {
        const { provider, apiKey, baseUrl, model, sysPrompt, sid } = ctx;
        Logger.info('FORCE_FINAL_SUMMARY', { iter });
        // Everything this last-ditch block spends belongs to the turn, and none of it
        // passes through the loop's usage event. Each request reports itself here, with
        // its own cache rate and its own price: one blended figure would describe neither
        // the squeeze nor the reply.
        const addForce = (u) => {
            if (!u) return;
            turn.usage = sumUsage(turn.usage, u);
            let cost_cny = 0, breakdown = null;
            try {
                ({ cost_cny, breakdown } = computeCost(model, u, Date.now()));
                turn.cost += cost_cny;
            } catch { /* pricing must not fail a turn */ }
            const hit = Number(u.prompt_cache_hit_tokens || 0);
            const miss = Number(u.prompt_cache_miss_tokens || 0);
            const cache_hit_rate = (hit + miss) > 0 ? +(hit / (hit + miss)).toFixed(4) : null;
            if (cache_hit_rate !== null) Logger.info('CACHE_HIT_RATE', { sid, iter, hit, miss, rate: cache_hit_rate });
            // Posted unconditionally, like the loop's own event: an empty usage adds zeros,
            // and a missing total_tokens would otherwise hide a request that did cost money.
            this._postToRun(run, {
                type: 'usage',
                usage: {
                    ...u,
                    cost_cny,
                    breakdown,
                    model,
                    cache_hit_rate,
                    turn_usage: turn.usage ? { ...turn.usage, cost_cny: turn.cost } : null,
                },
            });
        };
        const compactRes = await autoCompactIfNeeded(
            run.messages, Math.floor(compactBudget * 0.6), keepTail,
            compactApiConfig(),
            lastCtxTokens
        );
        // Charged the same way the main path charges its own squeeze: the summariser's
        // attempts carry the whole head, and this turn is about to end.
        addForce(compactRes.summaryUsage);
        // The force-final reply still has to be produced, so a failed summary is not fatal
        // here — but it must leave a trace, otherwise the only sign is a request that came
        // out larger than the compaction was meant to make it.
        if (compactRes.reason) {
            Logger.info('COMPACT', {
                trigger: 'force-final', sid, iter,
                compacted: false, reason: compactRes.reason,
                msgs: run.messages.length,
                summary_tokens: compactRes.summaryUsage ? compactRes.summaryUsage.total_tokens : 0,
            });
        }
        const _srcMsgs  = compactRes.compacted ? compactRes.messages : run.messages;
        const baseMsgs  = _dropOrphanToolCallGroups(_srcMsgs);
        if (baseMsgs.length !== _srcMsgs.length) {
            Logger.info('ORPHAN_TOOLCALL_DROPPED', { sid, iter, before: _srcMsgs.length, after: baseMsgs.length, site: 'force_final_summary' });
        }
        const finalMsgs = buildRequestMessages({
            provider, model,
            systemPrompt: sysPrompt,
            history: baseMsgs,
            append: { role: 'user', content: '<system-reminder>\nYou have reached the tool-call iteration limit without producing a user-facing answer. Stop calling tools. Write a concise plain-text reply that: (1) summarises what you tried, (2) states what you found or could not find, (3) suggests a concrete next step the user can take.\n</system-reminder>' },
        });
        let tail = '';
        let tailThoughts = '';
        // Same gates as the main loop: this reply may end with a panel or a hand-off, and neither
        // set of tags may reach the webview as text here either.
        const forceGate = new AskGate();
        const forceHandoffGate = new HandoffGate();
        // Same separator rule as a normal request: the forced answer follows whatever the last
        // iteration wrote, and the two would otherwise read as one glued paragraph.
        let forceSep = true;
        // Deliberately not saved as the session snapshot: this request carries the stop
        // instruction and drops the tool set, so it is not the shape a compaction has to
        // replay. The iteration above left a snapshot of the real request in place, and it
        // is still a prefix of the history after the reply below is appended.
        const forceRes = await streamChat(
            { provider, apiKey, baseUrl, messages: finalMsgs, model, noTools: true },
            {
                onDelta:    t => {
                    if (forceSep) {
                        forceSep = false;
                        if (t && run.reply.asst && !/\n\s*$/.test(run.reply.asst) && !/^\s*\n/.test(t)) t = '\n\n' + t;
                    }
                    tail += t; run.reply.asst += t;
                    const visible = forceHandoffGate.push(forceGate.push(t));
                    if (visible) this._postToRun(run, { type: 'replyDelta', text: visible });
                },
                onThinking: t => { tailThoughts += t; run.reply.thoughts += t; this._postToRun(run, { type: 'thinkingDelta', text: t }); },
            },
            signal,
        ).catch(e => { Logger.info('FORCE_FINAL_SUMMARY_ERROR', { message: e.message }); return {}; });
        // This reply is part of the turn too; dropping its usage left the biggest request
        // of a runaway turn out of the totals.
        addForce(forceRes && forceRes.usage);
        const forceTail = forceGate.finish();
        const afterAsk = forceHandoffGate.push(forceTail.rest);
        if (afterAsk) this._postToRun(run, { type: 'replyDelta', text: afterAsk });
        if (forceTail.block) {
            const forceQuestions = parseAskBlock(forceTail.block);
            if (forceQuestions) {
                this._postToRun(run, { type: 'askPanel', questions: forceQuestions });
            } else {
                this._postToRun(run, { type: 'replyDelta', text: '\n\n' + brokenBlockAsCode(forceTail.block) });
            }
        }
        const forceHandoffTail = forceHandoffGate.finish();
        if (forceHandoffTail.rest) this._postToRun(run, { type: 'replyDelta', text: forceHandoffTail.rest });
        if (forceHandoffTail.block) {
            const forceHandoff = parseHandoffBlock(forceHandoffTail.block);
            if (forceHandoff) {
                // The panel is driven by the discussion state: the summary belongs to the peer and
                // is not part of this transcript.
                if (typeof this._onHandoff === 'function') this._onHandoff(sid, forceHandoff);
            } else {
                this._postToRun(run, { type: 'replyDelta', text: '\n\n' + brokenHandoffAsCode(forceHandoffTail.block) });
            }
        }
        if (tail) run.messages.push({
            role: 'assistant',
            content: tail,
            // Preserve thinking output so the persisted/reloaded history
            // does not end with a reasoning-less assistant message, which
            // would 400 on the next turn under DeepSeek thinking mode.
            ...(tailThoughts ? { reasoning_content: tailThoughts } : {}),
        });
    }

    /**
     * One request: the streaming call, the <ask> tail, the usage accounting and its event.
     * Returns what the iteration produced; the caller decides what to do with the tool calls.
     * `onText` carries the partial text that has to reach the webview as it streams.
     */
    async _streamOnce(run, ctx, {
        chatTools, messages, signal, iter,
        postProgress, gate, gateHandoff, estTokens, turn, flushDelta, onText,
    }) {
        const { provider, apiKey, baseUrl, model, askMode, sid } = ctx;
        let assistantText = '', reasoningText = '';
        let lastTokens = 0;
        let lastUsageAt = null;
        const iterT0 = Date.now();
        const argStreamers = new Map();
        if (!run._earlyStartedTools) run._earlyStartedTools = new Set();
        const STREAMABLE_TOOLS = new Set(['write_file', 'str_replace_in_file', 'apply_patch']);
        postProgress('waiting_first_token');

        let _gotFirstToken = false;
        // A tool call ends one request and the next answer starts a new one; concatenating their
        // text glued the paragraphs together in the stored reply ("…renderInline.Нашёл: …").
        let _sepPending = true;
        const { toolCalls, usage, sentMessages } = await streamChat(
            { provider, apiKey, baseUrl, messages, model, noTools: askMode, tools: chatTools },
            {
                onDelta: (delta) => {
                    if (!_gotFirstToken) { _gotFirstToken = true; postProgress('streaming'); }
                    if (_sepPending) {
                        _sepPending = false;
                        if (delta && run.reply.asst && !/\n\s*$/.test(run.reply.asst) && !/^\s*\n/.test(delta)) {
                            delta = '\n\n' + delta;
                        }
                    }
                    assistantText += delta; run.reply.asst += delta;
                    onText(delta);
                },
                onThinking: (delta) => {
                    if (!_gotFirstToken) { _gotFirstToken = true; postProgress('thinking'); }
                    reasoningText += delta; run.reply.thoughts += delta;
                    Logger.thinking(delta);
                    this._postToRun(run, { type: 'thinkingDelta', text: delta });
                },
                onToolArgsDelta: (ev) => {
                    if (!ev || !ev.name || !STREAMABLE_TOOLS.has(ev.name)) return;
                    let s = argStreamers.get(ev.index);
                    if (!s) { s = new ToolArgsStreamer(); argStreamers.set(ev.index, s); }
                    const r = s.feed(ev.deltaArgs || '');
                    if (r.newPath && ev.id && !run._earlyStartedTools.has(ev.id)) {
                        run._earlyStartedTools.add(ev.id);
                        this._postToRun(run, {
                            type: 'toolStart', id: ev.id, name: ev.name,
                            args: JSON.stringify({ path: r.newPath }), streaming: true,
                        });
                    }
                    if (r.contentDelta) {
                        this._postToRun(run, { type: 'toolArgsDelta', id: ev.id, name: ev.name, contentDelta: r.contentDelta });
                    }
                },
            },
            signal,
        );
        flushDelta();
        // A reply may end with an <ask> panel. Its tags never reached the webview: the
        // gate held them back, and here they become a panel. When the JSON is unusable
        // the block is shown as a code fence instead — a bad panel must not cost a reply.
        const askTail = gate.finish();
        const afterAsk = gateHandoff.push(askTail.rest);
        if (afterAsk) this._postToRun(run, { type: 'replyDelta', text: afterAsk });
        if (askTail.block) {
            const askQuestions = parseAskBlock(askTail.block);
            if (askQuestions) {
                this._postToRun(run, { type: 'askPanel', questions: askQuestions });
            } else {
                this._postToRun(run, { type: 'replyDelta', text: '\n\n' + brokenBlockAsCode(askTail.block) });
            }
        }
        // A discussion reply ends with a <handoff> block instead: its summary belongs to the
        // peer session, so it never shows up in the transcript as tags.
        const handoffTail = gateHandoff.finish();
        if (handoffTail.rest) this._postToRun(run, { type: 'replyDelta', text: handoffTail.rest });
        if (handoffTail.block) {
            const handoff = parseHandoffBlock(handoffTail.block);
            if (handoff) {
                // No webview event: the panel is driven by the discussion state, and the summary
                // itself goes to the peer, not into this transcript.
                if (typeof this._onHandoff === 'function') this._onHandoff(sid, handoff);
            } else {
                this._postToRun(run, { type: 'replyDelta', text: '\n\n' + brokenHandoffAsCode(handoffTail.block) });
            }
        }
        // The request an iteration actually puts on the wire. That is the unit DeepSeek
        // persists, so compaction replays this array to have the prefix served from its
        // prompt cache instead of paying for it again. Mirrored outside the run: the run
        // is reaped at the end of the turn, while a manual /compact fires between turns
        // and still wants it.
        if (Array.isArray(sentMessages)) {
            run.lastRequestMessages = sentMessages;
            if (typeof this._saveLastRequest === 'function') this._saveLastRequest(sid, sentMessages);
        }
        if (usage) {
            lastUsageAt = iterT0;
            turn.usage = sumUsage(turn.usage, usage);
        }

        Logger.flush();
        Logger.info('ITER_END', {
            sid, iter, elapsed_ms: Date.now() - iterT0,
            assistant_chars: assistantText.length, reasoning_chars: reasoningText.length,
            tool_calls: toolCalls.length, usage,
        });
        if (assistantText) Logger.info('ASSISTANT', assistantText.slice(0, 4000));

        if (usage) {
            const { cost_cny, breakdown } = computeCost(model, usage, lastUsageAt);
            turn.cost += cost_cny;
            // DeepSeek prefix-cache visibility: surface the per-turn
            // cache hit rate so users can see when prefix-cache
            // optimisations pay off. DeepSeek's OpenAI-compatible
            // /chat/completions response includes
            // prompt_cache_hit_tokens and prompt_cache_miss_tokens
            // inside `usage`; other providers omit them, in which
            // case cache_hit_rate stays `null`.
            const hit  = Number(usage.prompt_cache_hit_tokens || 0);
            const miss = Number(usage.prompt_cache_miss_tokens || 0);
            const promptTokens = Number(usage.prompt_tokens || 0);
            if (promptTokens > 0) {
                // The real size of what was just sent — the only number the
                // compaction trigger and /context should trust.
                lastTokens = promptTokens;
                // Heuristic of the same array, kept so the next iteration
                // can price its growth in provider units.
                this._store.notePromptTokens(sid, promptTokens, estTokens);
            }
            const cache_hit_rate = (hit + miss) > 0 ? +(hit / (hit + miss)).toFixed(4) : null;
            if (cache_hit_rate !== null) {
                Logger.info('CACHE_HIT_RATE', { sid, iter, hit, miss, rate: cache_hit_rate });
            }
            // `turn_usage` carries the running sum for this turn — tokens and money.
            this._postToRun(run, { type: 'usage', usage: { ...usage, cost_cny, breakdown, model, cache_hit_rate, turn_usage: turn.usage ? { ...turn.usage, cost_cny: turn.cost } : null } });
        }
        return { toolCalls, usage, sentMessages, assistantText, reasoningText, lastTokens };
    }

    /**
     * The user turn as the model receives it: the active-editor attachment, the text attachments
     * in a stable order (so the same files clicked in a different order produce the same bytes and
     * keep the prompt cache), and the images as content parts. Pure: it touches no run state.
     */
    _buildUserContent({ text, attachments, autoResume }) {
        // Build attachment block (active editor context)
        const attachment = this._buildAttachment();
        let attachmentBlocks = attachment ? attachment + '\n\n' : '';
        // Separate text attachments from image attachments (imageData = base64 data URI).
        const imageAttachments = (attachments || []).filter(a => a && a.imageData);
        const textAttachments  = (attachments || []).filter(a => a && !a.imageData && a.path);
        // DeepSeek prefix-cache tuning: emit text attachments in a stable
        // order (path, then line-range) so the same set of files added in a
        // different click order produces byte-identical user content.
        // Without this, "select A then B" and "select B then A" generated
        // two different prefixes and lost the server-side KV cache hit.
        // Sort is stable via a single composite key; a localeCompare-based
        // sort is fine since paths are normalised by wsRelLabel earlier.
        textAttachments.sort((a, b) => {
            const ka = `${a.path}#${a.startLine || ''}-${a.endLine || ''}`;
            const kb = `${b.path}#${b.startLine || ''}-${b.endLine || ''}`;
            return ka < kb ? -1 : ka > kb ? 1 : 0;
        });
        if (!autoResume && textAttachments.length) {
            const MAX_TOTAL = 256 * 1024;
            let totalSize = 0;
            for (const a of textAttachments) {
                // Include line range attribute when the attachment is a selection
                const lineAttr = (a.startLine && a.endLine) ? ` lines="${a.startLine}-${a.endLine}"` : '';
                const block = `<attachment path="${a.path}"${lineAttr}>\n${a.content || '(empty)'}\n</attachment>`;
                if (totalSize + block.length > MAX_TOTAL) {
                    attachmentBlocks += `<attachment path="${a.path}">(truncated — total attachment budget exceeded)</attachment>\n\n`;
                    break;
                }
                attachmentBlocks += block + '\n\n';
                totalSize += block.length;
            }
        }
        const fullText = attachmentBlocks ? attachmentBlocks + (text || '') : (text || '');

        // Build content: array (multimodal) when images present, plain string otherwise.
        // DeepSeek vision API accepts the standard OpenAI image_url content block format.
        let userContent;
        if (imageAttachments.length > 0) {
            userContent = [{ type: 'text', text: fullText }];
            for (const img of imageAttachments) {
                userContent.push({ type: 'image_url', image_url: { url: img.imageData } });
            }
        } else {
            userContent = fullText;
        }
        return userContent;
    }

    /**
     * Keeps the turn alive while the jobs it started are still running, without burning API
     * calls on polls. Returns 'break' when the turn should end now and 'continue' when the
     * outer loop has something new to send (a job ended, or a progress snapshot went in).
     */
    async _waitForBackgroundJobs(run, ctx, { iter, assistantText, myBgJobs, checkAbort,
        signal, postProgress, maxWaitPerTurn, waitStart }) {
        const { sid } = ctx;
        // Remove stale entries before waiting so we don't spin on
        // jobs that ended without firing their SI end event.
        cleanupStaleJobs();

        // Skip bg-wait when the model has produced a non-empty
        // conclusive reply AND there are no pending job-end events
        // to deliver.
        //
        // Rationale: if a bg job ended *during* the current API
        // call, _bgJobEndHandler already queued its event in
        // run._pendingBgJobEvents synchronously.  A non-empty
        // _pendingBgJobEvents means the model should hear about
        // that result → keep the loop alive for ONE more iteration.
        //
        // Conversely, if _pendingBgJobEvents is empty, the bg job
        // is still running (dev server, watcher, etc.).  The model
        // already knows — it just told the user about it.  There is
        // nothing new to report, so exit the turn immediately rather
        // than blocking for up to BG_SNAPSHOT_MS (4 min) or longer.
        //
        // NOTE: we intentionally do NOT gate on whether the model
        // mentioned the jobId by name.  Models routinely include
        // "terminal deepseek-job-X is running" in status summaries
        // even when the task is fully complete, which would falsely
        // bypass this guard if we used a text-match heuristic.
        if (assistantText.trim()) {
            const _hasPendingEvents = !!(run._pendingBgJobEvents && run._pendingBgJobEvents.length);
            // Issue #167: in addition to the pending-event check,
            // refuse to break out of the wait loop when the model
            // started a new bg job IN THIS RUN that is still alive.
            // Without this guard, the model can defuse the wait by
            // emitting a single "I'll notify you when it's done"
            // sentence, leaving the just-spawned job orphaned.
            const _activeJobsNow = myBgJobs();
            const _hasOwnRunningJob = [...run._sessionStartedBgJobs]
                .some(j => _activeJobsNow.has(j));
            // Watchdog scenario: model is actively monitoring a
            // pre-existing bg job (e.g. training started in an
            // earlier turn). Detected when the model has called
            // read_terminal(terminal: "deepseek-job-X") in this
            // run. If any such monitored job is still active,
            // refuse to end the turn — the model committed to
            // watching it through completion.
            const _monitored = (run._monitoredBgJobs instanceof Set) ? run._monitoredBgJobs : null;
            const _hasMonitoredRunningJob = !!_monitored && [..._monitored]
                .some(j => _activeJobsNow.has(j));
            if (!_hasPendingEvents && !_hasOwnRunningJob && !_hasMonitoredRunningJob) {
                Logger.info('BG_WAIT_SKIPPED_MODEL_DONE', {
                    jobs: [..._activeJobsNow],
                    sessionStartedJobs: [...run._sessionStartedBgJobs],
                    monitoredJobs: _monitored ? [..._monitored] : [],
                });
                return 'break';
            }
        }

        // Honour the turn-level budget: if we have already waited
        // the turn's wait budget in this turn (across multiple outer
        // iterations), give up and exit the loop rather than
        // re-entering the inner wait for another 4 hours.
        const turnWaitRemaining = maxWaitPerTurn - (Date.now() - waitStart);
        if (turnWaitRemaining <= 0 || myBgJobs().size === 0) {
            if (myBgJobs().size > 0) {
                Logger.info('BG_WAIT_TURN_BUDGET_EXCEEDED', { jobs: [...myBgJobs()] });
        }
        return 'break';
        }

        const BG_POLL_MS      = 15_000;
        const BG_SNAPSHOT_MS  = 4 * 60_000;
        const MAX_WAIT_MS     = Math.min(4 * 60 * 60_000, turnWaitRemaining);
        const waitT0          = Date.now();
        let   lastSnapshotAt  = waitT0;

        while (Date.now() - waitT0 < MAX_WAIT_MS) {
            checkAbort();
            if (myBgJobs().size === 0) break; // all done

            const elapsed = Math.round((Date.now() - waitT0) / 1000);
            postProgress('bg_wait', { elapsed_s: elapsed, jobs: [...myBgJobs()] });

            const ev = await waitForNextBgJobEvent(signal, BG_POLL_MS, sid);
            if (ev) {
                // A job ended — _bgJobEndHandler already pushed this
                // event to run._pendingBgJobEvents synchronously when
                // the SI end event fired.  Do NOT push again here or
                // the model will see two identical <system-reminder>
                // blocks for the same job completion.
                break;
            }

            // Still running after BG_POLL_MS.  If enough time has
            // passed since the last model interaction, inject a live
            // snapshot so the model (and user) can see progress.
            if (Date.now() - lastSnapshotAt >= BG_SNAPSHOT_MS) {
                const snaps = [];
                for (const jobId of myBgJobs()) {
                    const t     = findTerminalByName(jobId);
                    const execs = t ? getRecentExecutions(t, 1) : [];
                    const last  = execs[execs.length - 1];
                    const status = last
                        ? (last.running ? '[running]' : `[exit ${last.exitCode ?? '?'}]`)
                        : '[no data]';
                    const tail = (last && last.output)
                        ? last.output.slice(-512)
                        : '(no output captured — shell integration may be unavailable)';
                    snaps.push(`${jobId} ${status}:\n${tail}`);
                }
                run.messages.push({
                    role: 'user',
                    content: [
                        '<system-reminder>',
                        'Background job progress snapshot (still running):',
                        snaps.join('\n---\n'),
                        '</system-reminder>',
                    ].join('\n'),
                });
                Logger.info('BG_SNAPSHOT_INJECTED', { jobs: [...myBgJobs()], elapsed_s: elapsed });
                break; // exit inner loop → outer continue → API call
            }
            // else: keep waiting silently (no API call this iteration)
        }
        return 'continue';
    }

    /**
     * The model asked to sleep on a watcher. A silent sleep gets one nudge for a parting message
     * first, so the chat does not freeze without explanation; then the turn ends.
     * Returns 'continue' when another request is due, 'break' when the turn is over.
     */
    _handleYield(run, ctx, { iter, assistantText }) {
            const { sid } = ctx;
            const _yr = run._yieldRequested;
            run._yieldRequested = null;

            // ── Summary-before-sleep guard ────────────────────────────
            // A clean suspend should always be preceded by a short
            // user-facing message ("here's what I set up / now waiting for
            // X"). When the model armed a watcher and yielded with NO prose
            // in this turn, the user would otherwise see only a bare
            // "💤 Suspended" status. Nudge once to produce the summary, then
            // let it yield again. Capped via run._yieldSummaryNudged so a
            // stubbornly-silent model still suspends instead of looping.
            if (!assistantText.trim() && !run._yieldSummaryNudged) {
                run._yieldSummaryNudged = true;
                Logger.info('YIELD_SUMMARY_NUDGE', { sid, iter, watchers: _yr.watcherIds });
                run.messages.push({
                    role: 'user',
                    content: '<system-reminder>\nYou armed a watcher and yielded the turn, but produced NO user-facing text — the user would see the chat freeze with no explanation. Before suspending, write a brief plain-text message (1-3 sentences) that: (1) summarises what you set up / did so far, (2) states exactly what you are now waiting for and the watch conditions, (3) notes the session will auto-resume and report back. Then call `yield_turn` again to suspend.\n</system-reminder>',
                });
                return 'continue';
            }

            Logger.info('YIELD_REQUESTED', {
                sid, iter,
                reason: _yr.reason,
                watchers: _yr.watcherIds,
            });
            this._postToRun(run, {
                type: 'status',
                text: tf('statusSuspended', { reason: _yr.reason, count: _yr.watcherIds.length }),
            });
            return 'break';
    }

    /**
     * One squeeze before the request: decide the budget, ask the summariser, apply the result,
     * charge it, and tell the panel. Leaves the history untouched when the summary fails — that
     * case is fatal for the turn and is raised by the caller.
     */
    async _compactIfNeeded(run, ctx, {
        iter, overByCount, overByTokens, budget, keepTail, maxMessages,
        ctxExpected, lastCtxTokens, compactApiConfig, turn, postProgress, recomputeCtx, tokCtx, estScale,
    }) {
        const { sid, model } = ctx;
        let compactBudget = budget;
        if (overByCount && !overByTokens) {
            // A count-only fire has no token pressure to satisfy, so its
            // budget comes from the survival ratio the tail settings
            // already define — keepTail / maxMessages. Both mechanisms
            // then cut to the same share, and this one keeps a summary
            // instead of dropping the head outright later in the store.
            //
            // The floor is not leniency: a budget below the weight of the
            // tail itself would make compact.js truncate inside the very
            // tail it is meant to keep byte-identical, which is the
            // prefix cache's whole point. Worth measuring only here — the
            // heuristic over the tail is not free, and the token path has
            // its own budget.
            const tailTok = estimateMessagesTokens(run.messages.slice(-keepTail), tokCtx) * estScale;
            compactBudget = Math.min(Math.max(
                Math.floor(ctxExpected * (keepTail / maxMessages)),
                Math.ceil(tailTok * 1.05),
            ), compactBudget);
        }
        const compactRes = (overByCount || overByTokens)
            ? await autoCompactIfNeeded(run.messages, compactBudget, keepTail, compactApiConfig(), lastCtxTokens)
            : { compacted: false };
        // The summariser's own requests are part of what this turn cost: each attempt
        // carries the whole head as a prompt, including the one whose answer is thrown
        // away and the ones behind a squeeze that failed. Folded before the reason checks
        // below, so a turn that stops on COMPACT_UNAVAILABLE still records what it spent.
        if (compactRes.summaryUsage) {
            turn.usage = sumUsage(turn.usage, compactRes.summaryUsage);
            try { turn.cost += computeCost(model, compactRes.summaryUsage, Date.now()).cost_cny; } catch { /* pricing must not fail a turn */ }
        }
        // A summariser that failed leaves the history as it was: sending the request anyway
        // would fail for the same reason, so the turn stops with the history intact. The
        // other reason — nothing droppable in the head — is not fatal: the request still
        // fits the window, so it goes out and the case is only recorded.
        if (compactRes.reason === 'summary-unavailable' || compactRes.reason === 'no-config') {
            const err = new Error('compaction unavailable: ' + compactRes.reason);
            err.code = 'COMPACT_UNAVAILABLE';
            throw err;
        }
        if (compactRes.reason) {
            Logger.info('COMPACT', {
                trigger: 'auto', sid, iter,
                compacted: false, reason: compactRes.reason,
                msgs: run.messages.length,
            });
        }
        if (compactRes.compacted) {
            // Issue #145: compaction may slice between an
            // assistant{tool_calls} and its tool block. Drop any
            // resulting orphan group before they reach the API.
            const _before = compactRes.messages.length;
            run.messages = _dropOrphanToolCallGroups(compactRes.messages);
            if (run.messages.length !== _before) {
                Logger.info('ORPHAN_TOOLCALL_DROPPED', { sid, iter, before: _before, after: run.messages.length, site: 'autocompact' });
            }
            // The history was rewritten: the cached fact describes a
            // prompt that no longer exists. Re-derive the expectation
            // from the new array so the log reports what we will send.
            const ctxBefore = ctxExpected;
        const ctxAfter = recomputeCtx();
            Logger.info('COMPACT', {
                trigger   : 'auto',
                sid, iter,
                reason    : overByCount ? (overByTokens ? 'count+budget' : 'count') : 'budget',
                keep_tail : keepTail,
                dropped   : compactRes.dropped,
                truncated : compactRes.truncated,
                // Kept messages whose body was rewritten by the tiered fallback — the
                // number that explains a mangled history. Assistant turns and the checkpoint
                // are never touched there; user turns only above the 600-token tier, so any
                // steady value above zero is worth a look.
                bodies    : compactRes.bodiesTruncated || 0,
                // Which summariser produced the text: 'llm', 'facts' (fallback),
                // or 'none'. Without it a silent LLM timeout is invisible here.
                summary   : compactRes.summarySource,
                // What the summariser itself cost: attempts included, since a rejected
                // answer is paid for like an accepted one.
                summary_tokens: compactRes.summaryUsage ? compactRes.summaryUsage.total_tokens : 0,
                msgs_after: run.messages.length,
                ctx_before: ctxBefore,
                ctx_after : ctxAfter, // estimate: no fact for the new history yet
                budget    : compactBudget,
            });
            this._postToRun(run, { type: 'status', text: t('statusCompacting') });
            postProgress('compacting');
            // The in-conversation card the README promises (issue #82): it
            // explains why older tool output is gone. Two events reach this
            // point — history replaced by a checkpoint, and tool bodies
            // shortened in place. Only the first has a summary to point at;
            // promising one for the second is how the card ends up lying.
            const replaced = compactRes.dropped > 0;
            const range = `${Math.round(ctxBefore / 1000)}K → ${Math.round(ctxAfter / 1000)}K tokens`;
            this._postToRun(run, {
                type: 'systemNotice',
                kind: 'compact',
                title: tf(replaced ? 'noticeCompactedTitle' : 'noticeTrimmedTitle', { range }),
                body:  t(replaced ? 'noticeCompactedBody' : 'noticeTrimmedBody'),
            });
            // Same for the persisted copy that /context reads.
            this._store.notePromptTokens(sid, 0, 0);
        }
    }

    /**
     * The pre-flight cap: never let a request go out that would come back as a 400. An
     * increasingly small tail is tried first, without the summariser; if even that is not
     * enough, the history drops to {first user, summary, last user} and the turn continues.
     */
    async _preflightCompact(run, ctx, {
        iter, tokCtx, lastCtxTokens, hardLimit, ctxExpected,
    }) {
        const { sid, provider, model, sysPrompt } = ctx;
        let preflightTokens = ctxExpected;
        if (preflightTokens > hardLimit) {
            // Aggressive ladder — try increasingly small tails before going nuclear.
            const ladder = [8, 6, 4, 2, 1];
            for (const emergencyKeepTail of ladder) {
                // No LLM summarisation during emergency compaction — speed is critical.
                // Pass provider/model so the modular token counter still picks the
                // right tokenizer (issue #149).
                // actualTokens calibrates the internal estimate against the
                // provider-reported fact; without it the ladder measures the
                // ~3x-low heuristic, declines every step and falls through to
                // nuclearCompact even when a smaller tail would have fit.
                const compactRes = await autoCompactIfNeeded(
                    run.messages, Math.floor(hardLimit * 0.6), emergencyKeepTail,
                    { provider, model, noSummary: true },
                    lastCtxTokens
                );
                if (compactRes.compacted) {
                    // Issue #145: never let a compaction-induced orphan
                    // group leak into the next API call.
                    const _before = compactRes.messages.length;
                    run.messages = _dropOrphanToolCallGroups(compactRes.messages);
                    if (run.messages.length !== _before) {
                        Logger.info('ORPHAN_TOOLCALL_DROPPED', { sid, iter, before: _before, after: run.messages.length, site: 'preflight_compact' });
                    }
                    Logger.info('PREFLIGHT_COMPACT', { sid, iter, before: preflightTokens, keepTail: emergencyKeepTail, dropped: compactRes.dropped, truncated: compactRes.truncated });
                    this._postToRun(run, { type: 'status', text: t('statusEmergencyCompact') });
                }
                const newTokens = estimateMessagesTokens([{ role: 'system', content: sysPrompt }, ...run.messages], tokCtx);
                if (newTokens <= hardLimit) { preflightTokens = newTokens; break; }
                preflightTokens = newTokens;
            }

            // Issue #142 P0-2: nuclear fallback — ALWAYS continue, never break.
            // If the ladder did not bring us under the hard limit, drop to
            // {firstUser truncated + summary + lastUser}.  The session is
            // preserved; the current turn loses interim tool history (rare
            // edge case where the model is mid tool-call when nuking).
            if (preflightTokens > hardLimit) {
                const before = preflightTokens;
                // Issue #145: nuclearCompact synthesises a fresh
                // {firstUser, summary, lastUser} — normally orphan-
                // free, but defensively re-sanitize anyway.
                const _nuked = nuclearCompact(run.messages);
                run.messages = _dropOrphanToolCallGroups(_nuked);
                if (run.messages.length !== _nuked.length) {
                    Logger.info('ORPHAN_TOOLCALL_DROPPED', { sid, iter, before: _nuked.length, after: run.messages.length, site: 'nuclear' });
                }
                const after = estimateMessagesTokens([{ role: 'system', content: sysPrompt }, ...run.messages], tokCtx);
                Logger.info('NUCLEAR_COMPACT', { sid, iter, before, after });
                this._postToRun(run, {
                    type: 'status',
                    text: tf('statusNuclearCompact', { before: Math.round(before / 1000), after: Math.round(after / 1000) }),
                });
                // preflightTokens is intentionally not re-read after this point;
                // the next iteration recalculates it from scratch.
            }
        }
    }

    /**
     * The array actually put on the wire: final orphan sweep, request assembly, the start log,
     * and the snapshot the catch block restores if the call corrupts the history.
     */
    _assembleRequest(run, ctx, { iter, estTokens, ctxExpected, lastCtxTokens, checkAbort }) {
        const { sid, provider, model, sysPrompt } = ctx;
        // Rebuild msgs in case pre-flight compaction modified run.messages
        // Issue #145: final guard — strip any orphan assistant{tool_calls}
        // group that may have survived compaction / a mid-turn crash before
        // we send the request. Cheap (single pass) and idempotent.
        const _sanitized = _dropOrphanToolCallGroups(run.messages);
        if (_sanitized.length !== run.messages.length) {
            Logger.info('ORPHAN_TOOLCALL_DROPPED', {
                sid, iter,
                before: run.messages.length,
                after:  _sanitized.length,
                site:   'preflight',
            });
            run.messages = _sanitized;
        }
        const finalMsgs = buildRequestMessages({
            provider, model,
            systemPrompt: sysPrompt,
            history: run.messages,
        });
        // Logged here rather than at the top of the iteration: the pre-flight cap above
        // and the orphan cleanup just before it can both shorten run.messages, so a count
        // taken earlier disagreed with the request that followed on the same iteration.
        Logger.info('ITER_START', {
            sid, iter, msg_count: finalMsgs.length,
            ctx_tokens: lastCtxTokens || null, // provider-reported fact, null until the first call
            est_tokens: ctxExpected,            // expected size in provider units (fact + scaled growth)
            raw_est_tokens: estTokens,          // raw char heuristic: est_tokens / raw_est_tokens is the scale
        });
        // After the log, so a stopped turn still records that its iteration had started.
        checkAbort();

        // Snapshot current (valid) state before the API call. Restored in the
        // catch block if a protocol error (e.g. HTTP 400) corrupts run.messages.
        const snapshot = [...run.messages];
        return { msgs: finalMsgs, snapshot };
    }

    /**
     * The two reminders an iteration can carry into its request: a stale plan, and the nudge to
     * verify a fix once the turn has touched the shell.
     */
    _injectIterationHints(run, ctx, { iter, toolGuard }) {
        const { sid } = ctx;
        // Plan nudge
        if (run.plan && Array.isArray(run.plan.steps) && run.plan.steps.length) {
            const hasOpen  = run.plan.steps.some(s => s.status !== 'done');
            const staleFor = iter - (run.planUpdatedIter || 0);
            if (hasOpen && staleFor >= 4 && run._lastPlanNudgeIter !== run.planUpdatedIter) {
                run._lastPlanNudgeIter = run.planUpdatedIter;
                const lines = run.plan.steps.map((s, i) => {
                    const mark = s.status === 'done' ? '[x]'
                        : s.status === 'in_progress' ? '[~]'
                        : s.status === 'blocked' ? '[!]' : '[ ]';
                    return `  ${i + 1}. ${mark} ${s.title}`;
                }).join('\n');
                run.messages.push({
                    role: 'user',
                    content: `<system-reminder>\nActive plan (you set this earlier):\n${lines}\n\nUpdate it via \`update_plan\` whenever you finish a step or change scope. Exactly one step should be \`in_progress\`. If the plan is complete, mark all steps \`done\` and produce the final user-facing reply.\n</system-reminder>`,
                });
                Logger.info('PLAN_NUDGE_INJECTED', { sid, iter, staleFor });
            }
        }

        // Issue #100 — active verification nudge
        // Inject once per turn when the user's request is fix/debug oriented and
        // run_shell has not yet been called.  Encourages the model to close the
        // "edit → verify" loop autonomously.
        if (toolGuard.wantsVerifyNudge && !toolGuard.verifyNudgeEmitted) {
            toolGuard.verifyNudgeEmitted = true;
            run.messages.push({
                role: 'user',
                content: `<system-reminder>\nThis is a fix or debug task. After every code change, proactively run the relevant tests / build / lint via \`run_shell\` to verify the fix. Do NOT ask the user to run commands manually unless they require interactive input.\n</system-reminder>`,
            });
            Logger.info('VERIFY_NUDGE_INJECTED', { sid, iter });
        }
    }
}

module.exports = { AgentLoop, injectSyntheticSkillRead };