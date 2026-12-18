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

// ─── capture ring (pure) ────────────────────────────────────────────────────────────────────
// Lines are the unit. A line is never split between the head and the tail, and a line number is
// assigned once and never reused — so a reader's cursor stays valid while the ring rolls under it.
//   head[]     completed lines kept from the start (first `headLimit` bytes of the stream)
//   tail[]     completed lines from the rolling end (last `tailLimit` bytes)
//   pending    the line still being written; its number is totalLines + 1
//   totalLines completed lines so far (line numbers are 1-based)
//   dropped    lines discarded between head and tail
//   escBuf     the tail of a control sequence split across chunks
//   scr        mini-VT cursor: `cr` rows above the open line (0 = on pending), `cc` column,
//              `frame` — the repaint being collected by cursor addressing (see below)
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
        scr: { cr: 0, cc: 0, frame: null, bareCr: false, crEol: false, crWritten: 0 },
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

// ─── mini VT for cursor-addressed output ────────────────────────────────────────────────────
// Without this, any redraw — ConPTY repainting the screen, a prompt echoed with cursor
// positioning, `chcp` — was stripped to bare text and glued into one long phantom line
// ("conn system@ci2exit ... @load_dict_settings.sqlcommit;" all in a row). The capture keeps a
// cursor and lets those sequences overwrite what is already there:
//   text writes at the column, `\r` returns to column 0, `\b` steps back, `\t` is a cell;
//   ESC[G/C/D move horizontally, ESC[K erases part of the row, ESC[X blanks cells;
//   ESC[A/B/E/F move between the open line and the recent completed lines (rows above
//   `pending` are editable — head/tail entries are mutated in place);
//   ESC[..H (CUP) starts a *frame*: absolute rows collected separately so a full-screen repaint
//   replaces the last K rows bottom-up (bottom row becomes the open line) instead of appending
//   the whole screen again. The frame is committed on the next line feed, on a new home, and
//   whenever the record is read (`_renderOutput`, `getRecentExecutions`, `_visibleLines`).
const MAX_COL = 4096;    // CSI parameters are untrusted input: cursor columns and padding stop here
const MAX_ROWS = 1024;   // …and a repaint frame never addresses more rows than this
function _screen(rec) {
    if (!rec.scr) rec.scr = { cr: 0, cc: 0, frame: null, bareCr: false, crEol: false, crWritten: 0 };
    return rec.scr;
}
/* A line rewritten through bare `\r` keeps the classic "last frame" capture: trailing leftovers of
   a longer previous frame are cut at the length written since the last CR, unless the CR merely
   ended a CRLF line. */
function _pendingText(rec) {
    const sc = _screen(rec);
    if (sc.bareCr && !sc.crEol) return rec.pending.slice(0, Math.max(0, sc.crWritten));
    return _cleanLine(rec.pending);
}
function _resetCr(rec) {
    const sc = _screen(rec);
    sc.bareCr = false; sc.crEol = false; sc.crWritten = 0;
}
function _getLine(rec, num) {
    if (num < 1) return null;
    const tailStart = rec.totalLines - rec.tail.length + 1;
    if (num >= tailStart && num <= rec.totalLines) return rec.tail[num - tailStart];
    if (num <= rec.head.length) return rec.head[num - 1];
    return null;
}
function _setLine(rec, num, text) {
    if (num < 1) return false;
    const tailStart = rec.totalLines - rec.tail.length + 1;
    if (num >= tailStart && num <= rec.totalLines) { rec.tail[num - tailStart] = text; return true; }
    if (num <= rec.head.length) { rec.head[num - 1] = text; return true; }
    return false;
}
function _rowGet(rec) {
    const sc = _screen(rec);
    if (sc.cr <= 0) return rec.pending;
    return _getLine(rec, rec.totalLines - sc.cr + 1);
}
function _rowSet(rec, text) {
    const sc = _screen(rec);
    if (sc.cr <= 0) { rec.pending = text; return; }
    _setLine(rec, rec.totalLines - sc.cr + 1, text);
}
function _writeAt(s, c, ch) {
    if (c >= s.length) return s + ' '.repeat(Math.min(c - s.length, MAX_COL)) + ch;
    return s.slice(0, c) + ch + s.slice(c + ch.length);
}
function _eraseRow(s, c, mode) {
    if (mode === 1) return ' '.repeat(Math.min(c, s.length)) + s.slice(c);
    if (mode === 2) return '';
    return s.slice(0, c);
}
function _frameRow(f) {
    if (f.rows[f.fr] === undefined) f.rows[f.fr] = '';
    return f.rows[f.fr];
}
function _putChar(rec, ch) {
    const sc = _screen(rec);
    if (sc.frame) {
        const f = sc.frame;
        f.rows[f.fr] = _writeAt(_frameRow(f), f.fc, ch);
        f.fc += ch.length;
        return;
    }
    const row = _rowGet(rec);
    if (row == null) { sc.cc += ch.length; return; }
    _rowSet(rec, _writeAt(row, sc.cc, ch));
    sc.cc += ch.length;
    /* The bare-CR trim describes the open line only: edits of older rows must not touch it. */
    if (sc.cr === 0 && sc.bareCr) { sc.crEol = false; sc.crWritten = Math.max(sc.crWritten, sc.cc); }
}
function _cr(rec) {
    const sc = _screen(rec);
    if (sc.frame) { sc.frame.fc = 0; return; }
    sc.cc = 0;
    if (sc.cr === 0) { sc.bareCr = true; sc.crEol = true; sc.crWritten = 0; }
}
function _bs(rec) {
    const sc = _screen(rec);
    if (sc.frame) { if (sc.frame.fc > 0) sc.frame.fc--; }
    else if (sc.cc > 0) sc.cc--;
}
function _commitFrame(rec) {
    const sc = _screen(rec);
    const f = sc.frame;
    if (!f) return;
    sc.frame = null;
    rec._cache = null;
    _resetCr(rec);
    const K = Math.min(f.rows.length, MAX_ROWS);
    if (!K) { sc.cr = 0; sc.cc = 0; return; }
    for (let r = 0; r < K; r++) {
        const text = f.rows[r];
        if (text === undefined) continue;
        if (r === K - 1) {
            rec.pending = text;
        } else {
            _setLine(rec, rec.totalLines - ((K - 1) - r) + 1, text);
        }
    }
    sc.cr = Math.max(0, (K - 1) - Math.min(f.fr, K - 1));
    sc.cc = f.fc;
}
function _lf(rec) {
    const sc = _screen(rec);
    if (sc.frame) _commitFrame(rec);
    if (sc.cr > 0) { sc.cr--; sc.cc = 0; return; }
    _captureLine(rec, _pendingText(rec));
    rec.pending = '';
    sc.cc = 0;
    _resetCr(rec);
}
function _csi(rec, params, final) {
    if (params && (params[0] === '?' || params[0] === '>' || params[0] === '=' || params[0] === '<')) return;
    const nums = params ? params.split(';').map(x => parseInt(x, 10)) : [];
    const n0 = Number.isFinite(nums[0]) ? nums[0] : 0;
    const n1 = n0 > 0 ? n0 : 1;
    const sc = _screen(rec);
    const f = sc.frame;
    const colGet = () => (f ? f.fc : sc.cc);
    const colSet = (v) => { const n = Math.max(0, Math.min(v, MAX_COL)); if (f) f.fc = n; else sc.cc = n; };
    switch (final) {
        case 'm': return;                                             // SGR styling — text only
        case 'A': if (f) f.fr = Math.max(0, f.fr - n1); else sc.cr = Math.min(sc.cr + n1, rec.totalLines); return;
        case 'B': if (f) f.fr = Math.min(f.fr + n1, MAX_ROWS - 1); else sc.cr = Math.max(0, sc.cr - n1); return;
        case 'C': colSet(colGet() + n1); return;
        case 'D': colSet(colGet() - n1); return;
        case 'E': if (f) f.fr = Math.min(f.fr + n1, MAX_ROWS - 1); else sc.cr = Math.max(0, sc.cr - n1); colSet(0); return;
        case 'F': if (f) f.fr = Math.max(0, f.fr - n1); else sc.cr = Math.min(sc.cr + n1, rec.totalLines); colSet(0); return;
        case 'G': colSet(n1 - 1); return;
        case 'H': case 'f': {
            const r = Math.min(n1 - 1, MAX_ROWS - 1);
            const c = Math.min((Number.isFinite(nums[1]) && nums[1] > 0) ? nums[1] - 1 : 0, MAX_COL);
            if (f) {
                if (r === 0 && f.rows.length) { _commitFrame(rec); sc.frame = { rows: [], fr: 0, fc: c }; }
                else { f.fr = r; f.fc = c; }
            } else {
                sc.frame = { rows: [], fr: r, fc: c };
            }
            return;
        }
        case 'K': {
            if (f) { f.rows[f.fr] = _eraseRow(_frameRow(f), f.fc, n0); return; }
            const row = _rowGet(rec);
            if (row != null) _rowSet(rec, _eraseRow(row, sc.cc, n0));
            return;
        }
        case 'J': {
            if (f) {
                if (n0 === 2) { f.rows = []; f.fr = 0; f.fc = 0; }
                else f.rows[f.fr] = _eraseRow(_frameRow(f), f.fc, n0 === 1 ? 1 : 0);
                return;
            }
            const row = _rowGet(rec);
            if (row == null) return;
            if (n0 === 2) { _rowSet(rec, ''); sc.cc = 0; }
            else _rowSet(rec, _eraseRow(row, sc.cc, n0 === 1 ? 1 : 0));
            return;
        }
        case 'X': {
            const count = Math.min(n1, MAX_COL);
            const spaces = ' '.repeat(count);
            if (f) {
                let row = _frameRow(f);
                if (row.length < f.fc) row += ' '.repeat(f.fc - row.length);
                f.rows[f.fr] = row.slice(0, f.fc) + spaces + row.slice(f.fc + count);
                return;
            }
            const row = _rowGet(rec);
            if (row == null) return;
            let s = row;
            if (s.length < sc.cc) s += ' '.repeat(sc.cc - s.length);
            _rowSet(rec, s.slice(0, sc.cc) + spaces + s.slice(sc.cc + count));
            return;
        }
        default: return;
    }
}

function _pushChunk(rec, chunk) {
    const s = (rec.escBuf || '') + String(chunk || '');
    rec.escBuf = '';
    let i = 0;
    while (i < s.length) {
        const ch = s[i];
        if (ch === '\u001b') {
            if (i + 1 >= s.length) { rec.escBuf = s.slice(i); break; }
            const nx = s[i + 1];
            if (nx === '[') {
                let j = i + 2;
                while (j < s.length && s[j] >= '0' && s[j] <= '?') j++;
                while (j < s.length && s[j] >= ' ' && s[j] <= '/') j++;
                if (j >= s.length) { rec.escBuf = s.slice(i); break; }
                if (s[j] >= '@' && s[j] <= '~') { _csi(rec, s.slice(i + 2, j), s[j]); i = j + 1; continue; }
                i = j + 1; continue;
            }
            if (nx === ']') {
                let j = i + 2;
                while (j < s.length && s[j] !== '\u0007' && !(s[j] === '\u001b' && s[j + 1] === '\\')) j++;
                if (j >= s.length) { rec.escBuf = s.slice(i); break; }
                i = s[j] === '\u0007' ? j + 1 : j + 2;
                continue;
            }
            if (nx >= '0' && nx <= '~') { i += 2; continue; }
            i++; continue;
        }
        if (ch === '\n') { _lf(rec); i++; continue; }
        if (ch === '\r') { _cr(rec); i++; continue; }
        if (ch === '\b') { _bs(rec); i++; continue; }
        if (ch === '\t') { _putChar(rec, '\t'); i++; continue; }
        if (ch < ' ') { i++; continue; }
        _putChar(rec, ch); i++;
    }
    /* A single line without a newline must not grow without bound either. */
    if (rec.pending.length > rec.capBytes) {
        _captureLine(rec, rec.pending);
        rec.pending = '';
        const sc = _screen(rec); sc.cr = 0; sc.cc = 0;
    }
    if (rec.dropped > 0) rec.truncated = true;
    rec._cache = null;
}

function _renderOutput(rec) {
    _commitFrame(rec);
    const parts = [];
    if (rec.head.length) parts.push(rec.head.join('\n'));
    if (rec.dropped > 0) parts.push(`... [${rec.dropped} lines dropped] ...`);
    if (rec.tail.length) parts.push(rec.tail.join('\n'));
    let s = parts.join('\n');
    const pend = rec.pending ? _pendingText(rec) : '';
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
    return slice.map(r => {
        try { _commitFrame(r); } catch { /* never let a repaint frame break a read */ }
        return {
            ...r,
            terminalName: t.name || '',
            terminalId:   _terminalId(t),
        };
    });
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
    _commitFrame,
    _pendingText,
};
