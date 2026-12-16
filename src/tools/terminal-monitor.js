// Terminal shell-execution monitor.
//
// Issue #99: the model needs to read the user's integrated-terminal output
// on demand (not via run_shell, which spawns its own child process). This
// module subscribes to VS Code's stable shell-integration events and keeps
// a small in-memory ring buffer per terminal so `read_terminal` can serve
// requests without re-running anything.
//
// Privacy: buffers live only in memory; nothing is persisted to disk.
// On extension deactivate (or stop()) all state is cleared.
'use strict';

const vscode = require('vscode');
const { Logger } = require('../logger');

// Per-terminal cap (most recent N executions kept). Each execution keeps its output as lines:
// a fixed head plus a rolling tail, so a long-running interactive program (sqlplus, a REPL, a
// dev server) stays readable at its end instead of the stream being abandoned at the first cap.
// Both sizes come from settings (`deepseekAgent.terminal.captureBytes` / `captureHeadBytes`).
const MAX_EXECUTIONS_PER_TERMINAL = 20;
const MAX_BYTES_PER_EXECUTION     = 512 * 1024;
const DEFAULT_CAPTURE_BYTES       = 512 * 1024;
const DEFAULT_HEAD_BYTES          = 128 * 1024;
const MIN_CAPTURE_BYTES           = 64 * 1024;
const MAX_CAPTURE_BYTES           = 4 * 1024 * 1024;

// terminalId (string, derived from Terminal object identity) -> Execution[]
//   { id, command, cwd, exitCode, startedAt, endedAt, output, running }
const _buffers      = new WeakMap();  // Terminal   -> Execution[]
const _execToRec    = new WeakMap();  // TerminalShellExecution -> rec  (for precise end-event matching)
const _terminalIds  = new WeakMap();  // Terminal   -> stable string id
let   _idSeq = 0;

let _disposables = [];
let _started = false;

// Subscribers notified when a deepseek-job-* terminal completes.
const _bgJobEndCallbacks = new Set();
function onBgJobEnded(cb)  { _bgJobEndCallbacks.add(cb); }
function offBgJobEnded(cb) { _bgJobEndCallbacks.delete(cb); }

// Active bg-job registry — populated by bg-shell.js on start, cleared here on end.
// Keyed by jobId; value is the sessionId that started the job.  Scoping by session
// prevents unrelated sessions from entering the bg-wait loop for someone else's job.
const _activeBgJobs = new Map(); // jobId → sessionId
function addActiveBgJob(jobId, sessionId) { _activeBgJobs.set(jobId, sessionId || null); }
// Returns all active job IDs across all sessions (used internally by cleanupStaleJobs).
function getActiveBgJobs() { return new Set(_activeBgJobs.keys()); }
// Returns job IDs owned by a specific session (used by agent-loop.js).
function getActiveBgJobsForSession(sessionId) {
    const jobs = new Set();
    for (const [jobId, sid] of _activeBgJobs) {
        if (sid === sessionId) jobs.add(jobId);
    }
    return jobs;
}

// Jobs whose end event was already consumed synchronously by the tool itself
// (e.g. bg-shell early-exit window). Agent-loop should skip these when
// injecting bg-job-end <system-reminder> blocks so the model doesn't see the
// same finish event twice. Entries auto-expire after 5 minutes.
const _syncReturnedJobs = new Map(); // jobId -> expiresAt
function markSyncReturnedJob(jobId) {
    if (!jobId) return;
    _syncReturnedJobs.set(jobId, Date.now() + 5 * 60_000);
}
function wasSyncReturned(jobId) {
    if (!jobId) return false;
    const exp = _syncReturnedJobs.get(jobId);
    if (!exp) return false;
    if (Date.now() > exp) { _syncReturnedJobs.delete(jobId); return false; }
    return true;
}
function _gcSyncReturnedJobs() {
    const now = Date.now();
    for (const [k, v] of _syncReturnedJobs) { if (now > v) _syncReturnedJobs.delete(k); }
}

/**
 * Returns a Promise that resolves with the next bg-job-end payload, or null
 * on timeout / abort.  Designed for agent-loop.js to `await` without spinning.
 *
 * @param {AbortSignal|null} signal  - AbortController signal to cancel the wait
 * @param {number} timeoutMs         - max wait in ms (default 15 s)
 * @param {string|null} sessionId    - when provided, only resolve for events from
 *                                     this session; events from other sessions are
 *                                     ignored so concurrent sessions don't
 *                                     contaminate each other's bg-wait loops.
 */
function waitForNextBgJobEvent(signal, timeoutMs = 15_000, sessionId = null) {
    return new Promise(resolve => {
        let settled = false;
        const done = (value) => {
            if (settled) return;
            settled = true;
            offBgJobEnded(onEvent);
            clearTimeout(timer);
            if (signal) try { signal.removeEventListener('abort', onAbort); } catch {}
            resolve(value);
        };
        const onEvent = (payload) => {
            // Cross-session guard: ignore events that belong to a different session.
            if (sessionId && payload && payload.sessionId !== sessionId) return;
            done(payload);
        };
        onBgJobEnded(onEvent);
        const timer = setTimeout(() => done(null), timeoutMs);
        const onAbort = () => done(null);
        if (signal) try { signal.addEventListener('abort', onAbort, { once: true }); } catch {}
    });
}

/**
 * Remove stale entries from _activeBgJobs.
 *
 * A job is considered stale when:
 *   a) Its terminal no longer exists in vscode.window.terminals (was closed
 *      without triggering onDidCloseTerminal — e.g. VS Code restart).
 *   b) Its terminal exists but the last buffered execution is no longer
 *      running (process exited but onDidEndTerminalShellExecution didn't fire).
 *
 * Fires callbacks with exitCode: null for each removed entry so that any
 * `await waitForNextBgJobEvent()` callers can unblock.
 *
 * Safe to call at any time; no-op if _activeBgJobs is empty.
 */
function cleanupStaleJobs() {
    if (_activeBgJobs.size === 0) return;
    const liveNames = new Set(
        [...(vscode.window.terminals || [])].map(t => t.name).filter(Boolean),
    );
    for (const jobId of [..._activeBgJobs.keys()]) {
        let stale = false;
        if (!liveNames.has(jobId)) {
            // Terminal no longer exists at all
            stale = true;
        } else {
            // Terminal exists — check if the last recorded execution already finished
            const t    = findTerminalByName(jobId);
            const list = t ? (_buffers.get(t) || []) : [];
            if (list.length > 0) {
                const last = list[list.length - 1];
                if (!last.running) {
                    stale = true; // ended without event
                } else if (last.startedAt && Date.now() - last.startedAt > 4 * 60 * 60_000) {
                    // Still flagged as running after 4 h — onDidEndTerminalShellExecution
                    // was dropped (VS Code shell integration reliability issue).
                    stale = true;
                }
            } else {
                // Terminal exists but has no buffered executions.  This can happen
                // when onDidStartTerminalShellExecution never fired (SI race) even
                // though addActiveBgJob was already called.  We cannot confirm the
                // job is still running, so treat it as stale to unblock the loop.
                stale = true;
            }
        }
        if (stale) {
            const sessionId = _activeBgJobs.get(jobId);
            _activeBgJobs.delete(jobId);
            const payload = { jobId, exitCode: null, output: '', durationMs: 0, stale: true, sessionId };
            for (const cb of _bgJobEndCallbacks) { try { cb(payload); } catch {} }
            try { Logger.info('BG_JOB_STALE_CLEANED', { jobId }); } catch {}
        }
    }
}

function _terminalId(terminal) {
    let id = _terminalIds.get(terminal);
    if (!id) {
        _idSeq += 1;
        id = `t${_idSeq}`;
        _terminalIds.set(terminal, id);
    }
    return id;
}

function _isEnabled() {
    try {
        const cfg = vscode.workspace.getConfiguration('deepseekAgent');
        return cfg.get('terminal.captureHistory', true) !== false;
    } catch { return true; }
}

function _captureConfig() {
    let total = DEFAULT_CAPTURE_BYTES;
    let head  = DEFAULT_HEAD_BYTES;
    try {
        const cfg = vscode.workspace.getConfiguration('deepseekAgent');
        const t = Number(cfg.get('terminal.captureBytes'));
        const h = Number(cfg.get('terminal.captureHeadBytes'));
        if (Number.isFinite(t) && t > 0) total = Math.max(MIN_CAPTURE_BYTES, Math.min(MAX_CAPTURE_BYTES, Math.round(t)));
        if (Number.isFinite(h) && h >= 0) head = Math.round(h);
    } catch { /* defaults */ }
    if (head > total - MIN_CAPTURE_BYTES) head = Math.max(0, total - MIN_CAPTURE_BYTES);
    return { total, head };
}

// ─── control-sequence stripping (pure) ───────────────────────────────────────
// The stream carries the terminal's own machinery: OSC markers from shell integration (633;…)
// and cursor addressing that conhost emits while echoing interactive input (sqlplus). None of it
// means anything to a reader, and it costs bytes and legibility. A sequence may be split across
// chunks, so an unfinished tail is handed back as `carry` and glued to the next chunk.
function _stripControls(s) {
    let out = '';
    let i = 0;
    const len = s.length;
    while (i < len) {
        if (s[i] !== '\u001b') { out += s[i]; i++; continue; }
        const next = s[i + 1];
        if (next === undefined) return { out, carry: '\u001b' };
        if (next === '[') {                      // CSI … final 0x40–0x7E
            let j = i + 2;
            while (j < len && s[j] >= '0' && s[j] <= '?') j++;
            while (j < len && s[j] >= ' ' && s[j] <= '/') j++;
            if (j >= len) return { out, carry: s.slice(i) };
            if (s[j] >= '@' && s[j] <= '~') { i = j + 1; continue; }
            i += 2; continue;
        }
        if (next === ']') {                      // OSC … BEL or ESC \
            let j = i + 2;
            while (j < len && s[j] !== '\u0007' && !(s[j] === '\u001b' && s[j + 1] === '\\')) j++;
            if (j >= len) return { out, carry: s.slice(i) };
            i = s[j] === '\u0007' ? j + 1 : j + 2;
            continue;
        }
        if (next >= '0' && next <= '~') { i += 2; continue; }   // two-byte escape
        i++;                                      // lone ESC — drop it
    }
    return { out, carry: '' };
}

/** One completed line: drop the CR of CRLF, and honour a bare CR as "rewrite this line". */
function _cleanLine(line) {
    let s = line.endsWith('\r') ? line.slice(0, -1) : line;
    const i = s.lastIndexOf('\r');
    if (i >= 0) s = s.slice(i + 1);
    return s;
}

// ─── capture ring (pure) ─────────────────────────────────────────────────────
// Lines are the unit. A line is never split between the head and the tail, and a line number is
// assigned once and never reused — so a reader's cursor stays valid while the ring rolls under it.
//   head[]     completed lines kept from the start (first `headLimit` bytes of the stream)
//   tail[]     completed lines from the rolling end (last `tailBytes` up to `tailLimit`)
//   pending    the line still being written; its number is totalLines + 1
//   totalLines completed lines so far (line numbers are 1-based)
//   dropped    lines discarded between head and tail
//   escBuf     the tail of a control sequence split across chunks
function _newCapture(cap) {
    return {
        capBytes:  cap.total,
        headLimit: cap.head,
        tailLimit: Math.max(0, cap.total - cap.head),
        head: [], headBytes: 0, headClosed: cap.head <= 0,
        tail: [], tailBytes: 0,
        pending: '',
        escBuf: '',
        totalLines: 0,
        dropped: 0,
    };
}

function _captureLine(rec, line) {
    rec.totalLines++;
    if (!rec.headClosed) {
        rec.head.push(line);
        rec.headBytes += line.length + 1;
        if (rec.headBytes >= rec.headLimit) rec.headClosed = true;
        return;
    }
    rec.tail.push(line);
    rec.tailBytes += line.length + 1;
    while (rec.tailBytes > rec.tailLimit && rec.tail.length > 1) {
        const gone = rec.tail.shift();
        rec.tailBytes -= gone.length + 1;
        rec.dropped++;
    }
}

function _pushChunk(rec, chunk) {
    const cleaned = _stripControls((rec.escBuf || '') + String(chunk || ''));
    rec.escBuf = cleaned.carry;
    const parts = (rec.pending + cleaned.out).split('\n');
    /* The unfinished line keeps its raw CRs: a '\r' that ends a chunk is an overwrite waiting for
       the next chunk, and cleaning it here would glue the frames together ("10%50%"). _cleanLine
       runs on completion and on display (see _renderOutput / getRecentExecutions). */
    rec.pending = parts.pop();
    for (const line of parts) _captureLine(rec, _cleanLine(line));
    /* A single line without a newline must not grow without bound either. */
    if (rec.pending.length > rec.capBytes) {
        _captureLine(rec, _cleanLine(rec.pending));
        rec.pending = '';
    }
    if (rec.dropped > 0) rec.truncated = true;
    rec._cache = null;
}

function _renderOutput(rec) {
    const parts = [];
    if (rec.head.length) parts.push(rec.head.join('\n'));
    if (rec.dropped > 0) parts.push(`... [${rec.dropped} lines dropped] ...`);
    if (rec.tail.length) parts.push(rec.tail.join('\n'));
    let s = parts.join('\n');
    const pend = rec.pending ? _cleanLine(rec.pending) : '';
    if (pend) s = s ? `${s}\n${pend}` : pend;
    return s;
}

function _push(terminal, execution) {
    let list = _buffers.get(terminal);
    if (!list) { list = []; _buffers.set(terminal, list); }
    list.push(execution);
    while (list.length > MAX_EXECUTIONS_PER_TERMINAL) list.shift();
}

function start(context) {
    if (_started) return;
    _started = true;

    // onDidStartTerminalShellExecution is stable since VS Code 1.93.
    // Older runtimes simply lack the event — degrade silently.
    if (typeof vscode.window.onDidStartTerminalShellExecution !== 'function') {
        Logger.info('TERMINAL_MONITOR_UNAVAILABLE', { reason: 'no shellIntegration events' });
        return;
    }

    const startSub = vscode.window.onDidStartTerminalShellExecution(async (e) => {
        if (!_isEnabled()) return;
        try {
            const terminal  = e.terminal;
            const execution = e.execution;
            const cmdLine   = (execution && execution.commandLine && execution.commandLine.value) || '';
            const cwd       = execution && execution.cwd && execution.cwd.fsPath ? execution.cwd.fsPath : '';
            const rec = {
                id:        ++_idSeq,
                command:   String(cmdLine || ''),
                cwd,
                exitCode:  null,
                startedAt: Date.now(),
                endedAt:   null,
                running:   true,
                truncated: false,
                ..._newCapture(_captureConfig()),
                _cache: null,
            };
            /* `output` stays a plain string for the other readers (wake-scheduler, agent-loop,
               bg-job events) — assembled from the head and the tail and cached per change. */
            Object.defineProperty(rec, 'output', {
                enumerable: true,
                get() { if (rec._cache == null) rec._cache = _renderOutput(rec); return rec._cache; },
            });
            _push(terminal, rec);
            // Register execution → rec mapping for precise end-event lookup.
            if (execution) _execToRec.set(execution, rec);

            // Read the stream for the whole life of the execution. Nothing here may stop early:
            // the stream is one-shot, and abandoning it blinds read_terminal for good — that is
            // what used to happen when a long-running interactive session filled the byte cap.
            try {
                const stream = execution.read();
                for await (const chunk of stream) {
                    const s = typeof chunk === 'string' ? chunk : String(chunk || '');
                    _pushChunk(rec, s);
                }
            } catch (err) {
                Logger.info('TERMINAL_MONITOR_READ_ERROR', { message: String(err && err.message || err) });
            }
        } catch (err) {
            Logger.info('TERMINAL_MONITOR_START_ERROR', { message: String(err && err.message || err) });
        }
    });

    const endSub = (typeof vscode.window.onDidEndTerminalShellExecution === 'function')
        ? vscode.window.onDidEndTerminalShellExecution((e) => {
            try {
                // Prefer WeakMap lookup for O(1) exact match; fall back to
                // "most-recent running" for robustness against edge cases where
                // the execution object differs (e.g. proxy wrapping).
                let rec = e.execution ? _execToRec.get(e.execution) : null;
                if (!rec) {
                    const list = _buffers.get(e.terminal);
                    if (!list || !list.length) return;
                    for (let i = list.length - 1; i >= 0; i--) {
                        if (list[i].running) { rec = list[i]; break; }
                    }
                }
                if (!rec) return;
                rec.running  = false;
                rec.endedAt  = Date.now();
                rec.exitCode = typeof e.exitCode === 'number' ? e.exitCode : null;
                if (e.execution) try { _execToRec.delete(e.execution); } catch {}
                // Notify bg-job subscribers when a deepseek-job-* terminal completes.
                // Guard with .has() so only jobs we actually registered (with a known
                // sessionId) produce payloads — prevents orphan terminals from emitting
                // events with sessionId === undefined and leaking into other sessions.
                if (e.terminal.name && e.terminal.name.startsWith('deepseek-job-') &&
                    _activeBgJobs.has(e.terminal.name)) {
                    const sessionId = _activeBgJobs.get(e.terminal.name);
                    _activeBgJobs.delete(e.terminal.name);
                    const payload = {
                        jobId:      e.terminal.name,
                        exitCode:   rec.exitCode,
                        output:     rec.output.length > 2048 ? rec.output.slice(-2048) : rec.output,
                        durationMs: rec.endedAt - rec.startedAt,
                        sessionId,
                    };
                    for (const cb of _bgJobEndCallbacks) { try { cb(payload); } catch {} }
                }
            } catch { /* non-fatal */ }
        })
        : null;

    const closeSub = vscode.window.onDidCloseTerminal((terminal) => {
        try {
            // If a deepseek-job-* terminal is closed by the user before the process
            // ends naturally, onDidEndTerminalShellExecution will never fire.
            // Synthesise a completion event (exitCode: null = unknown) so that
            // agent-loop.js waitForNextBgJobEvent() can resolve and the loop exits.
            if (terminal.name && terminal.name.startsWith('deepseek-job-') && _activeBgJobs.has(terminal.name)) {
                const sessionId = _activeBgJobs.get(terminal.name);
                _activeBgJobs.delete(terminal.name);
                const list = _buffers.get(terminal) || [];
                const last = list[list.length - 1];
                const payload = {
                    jobId:      terminal.name,
                    exitCode:   null,
                    output:     last && last.output ? last.output.slice(-2048) : '',
                    durationMs: last ? Date.now() - last.startedAt : 0,
                    closedByUser: true,
                    sessionId,
                };
                for (const cb of _bgJobEndCallbacks) { try { cb(payload); } catch {} }
            }
            _buffers.delete(terminal);
            _terminalIds.delete(terminal);
        } catch {}
    });

    _disposables.push(startSub);
    if (endSub)   _disposables.push(endSub);
    _disposables.push(closeSub);

    if (context && Array.isArray(context.subscriptions)) {
        for (const d of _disposables) context.subscriptions.push(d);
    }
    Logger.info('TERMINAL_MONITOR_STARTED', {});
}

function stop() {
    for (const d of _disposables) { try { d.dispose(); } catch {} }
    _disposables = [];
    _started = false;
}

/**
 * Return the most-recent executions for a specific terminal, or for the
 * active terminal when `terminal` is null/undefined. Newest last.
 *
 * @param {vscode.Terminal|null} terminal
 * @param {number} lastN
 * @returns {Array<{id:number,command:string,cwd:string,exitCode:?number,startedAt:number,endedAt:?number,output:string,running:boolean,terminalName:string,terminalId:string}>}
 */
function getRecentExecutions(terminal, lastN = 3) {
    const t = terminal || vscode.window.activeTerminal;
    if (!t) return [];
    const list = _buffers.get(t) || [];
    const n = Math.max(1, Math.min(MAX_EXECUTIONS_PER_TERMINAL, lastN | 0 || 3));
    const slice = list.slice(-n);
    return slice.map(r => ({
        ...r,
        terminalName: t.name || '',
        terminalId:   _terminalId(t),
    }));
}

/**
 * Find a terminal by display name. Returns null if no match.
 */
function findTerminalByName(name) {
    if (!name) return null;
    for (const t of vscode.window.terminals) {
        if (t.name === name) return t;
    }
    // Case-insensitive fallback
    const lc = String(name).toLowerCase();
    for (const t of vscode.window.terminals) {
        if (t.name && t.name.toLowerCase() === lc) return t;
    }
    return null;
}

function listTerminals() {
    return vscode.window.terminals.map(t => ({
        name:    t.name || '',
        id:      _terminalId(t),
        active:  t === vscode.window.activeTerminal,
        hasShellIntegration: !!t.shellIntegration,
    }));
}

module.exports = {
    start,
    stop,
    getRecentExecutions,
    findTerminalByName,
    listTerminals,
    onBgJobEnded,
    offBgJobEnded,
    addActiveBgJob,
    getActiveBgJobs,
    getActiveBgJobsForSession,
    waitForNextBgJobEvent,
    cleanupStaleJobs,
    markSyncReturnedJob,
    wasSyncReturned,
    MAX_EXECUTIONS_PER_TERMINAL,
    MAX_BYTES_PER_EXECUTION,
    _cleanLine,
};
