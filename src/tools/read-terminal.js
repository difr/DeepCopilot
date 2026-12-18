// read_terminal: serve the model the user's recent integrated-terminal output.
//
// Issue #99. Data sources, in priority order:
//   1. terminal-monitor buffer (executions already streamed by the
//      shell-integration listener).
//   2. The active terminal's `shellIntegration` (when available but the
//      monitor wasn't running yet — e.g. terminal opened pre-activation).
//   3. Structured error `shell_integration_unavailable` so the model can
//      give the user a one-time enable hint without polling.
//
// Readings are line-based. Every stored line has a number that is assigned once and never reused,
// and every result ends with a cursor line `--- next: <exec>:<line>`. Passing that cursor back as
// `since` returns only what was printed afterwards — the way to follow an interactive program
// (sqlplus, psql, a REPL) query by query without re-reading the whole screen every time.
'use strict';

const vscode = require('vscode');

const { truncate } = require('./utils');
const {
    getRecentExecutions,
    findTerminalByName,
    listTerminals,
    _cleanLine,
    _commitFrame,
    _pendingText,
} = require('./terminal-monitor');

const DEFAULT_MAX_BYTES = 16 * 1024;
const MIN_MAX_BYTES     = 1024;
const MAX_MAX_BYTES     = 64 * 1024;
const DEFAULT_LAST_N    = 3;
const DEFAULT_LINES     = 200;
const MAX_LINES         = 2000;

function _isCaptureEnabled() {
    try {
        const cfg = vscode.workspace.getConfiguration('deepseekAgent');
        return cfg.get('terminal.captureHistory', true) !== false;
    } catch { return true; }
}

// ─── pure view helpers (lifted out of the tool by the stand) ─────────────────

/** "12:4591" → { exec: 12, line: 4591 }. A bare number is a line in the newest execution. */
function _parseCursor(raw) {
    if (raw == null) return null;
    const s = String(raw).trim();
    if (!s) return null;
    const m = /^(?:(\d+)\s*:\s*)?(\d+)$/.exec(s);
    if (!m) return null;
    return { exec: m[1] != null ? parseInt(m[1], 10) : null, line: parseInt(m[2], 10) };
}

/** Number of the last line that exists — the still-open line counts with its number. */
function _lastLineNumber(rec) {
    return (rec.totalLines || 0) + (rec.pending ? 1 : 0);
}

/** Stored lines of an execution in ascending order, as { n, t, partial }. */
function _visibleLines(rec, afterLine = -1) {
    /* An uncommitted repaint frame lives only in the mini-VT cursor — settle it before reading. */
    _commitFrame(rec);
    const out = [];
    (rec.head || []).forEach((t, i) => { const n = i + 1; if (n > afterLine) out.push({ n, t }); });
    const tailFirst = rec.totalLines - (rec.tail || []).length + 1;
    (rec.tail || []).forEach((t, i) => { const n = tailFirst + i; if (n > afterLine) out.push({ n, t }); });
    if (rec.pending) {
        const n = rec.totalLines + 1;
        if (n > afterLine) out.push({ n, t: _pendingText(rec), partial: true });
    }
    return out;
}

/**
 * Take lines forward from `list` while they fit in `budget` bytes. A line is never split — the
 * chunk ends before a line that does not fit, and the caller pages the rest from the new cursor.
 * The single exception is a line longer than the whole budget: it is cut once, marked, and its
 * number still counts as delivered (otherwise the reader would stall on it forever).
 */
function _forwardChunk(list, budget) {
    const parts = [];
    let used = 0;
    let lastN = null;
    let i = 0;
    for (; i < list.length; i++) {
        const L = list[i];
        if (lastN !== null && L.n > lastN + 1) {
            const m = `... [${L.n - lastN - 1} lines omitted] ...`;
            parts.push(m);
            used += m.length + 1;
        }
        const add = L.t.length + 1;
        if (used + add > budget) {
            if (!parts.length) {
                const room = Math.max(0, budget - 80);
                parts.push(`${L.t.slice(0, room)} ... [line ${L.n} truncated]`);
                lastN = L.n;
                used = budget;
                i++;
            }
            break;
        }
        parts.push(L.t);
        used += add;
        lastN = L.n;
    }
    return { text: parts.join('\n'), lastN, delivered: i, more: list.length - i, used };
}

/** Take lines backward from the end while they fit in `budget`. Newest output wins. */
function _backwardChunk(list, budget) {
    const kept = [];
    let used = 0;
    for (let i = list.length - 1; i >= 0; i--) {
        const L = list[i];
        const add = L.t.length + 1;
        if (used + add > budget) {
            if (!kept.length) {
                kept.unshift({ n: L.n, t: `${L.t.slice(0, Math.max(0, budget - 80))} ... [line ${L.n} truncated]` });
                used = budget;
            }
            break;
        }
        kept.unshift(L);
        used += add;
    }
    return { lines: kept, used };
}

/**
 * Body the model sees for one execution.
 * opts: { since: number|null, lines: number, maxBytes: number }
 * Returns { body, lastN, more } — `lastN` is the cursor to print in the footer.
 */
function _renderView(rec, opts) {
    const total = _lastLineNumber(rec);
    /* While an execution runs, its open line keeps its number as it grows — a cursor on it would
       hide every update until the newline. Once it has finished that line is final and may be
       pointed at (otherwise a trailing unterminated line would be re-delivered forever). */
    const cursorCap = rec.running ? rec.totalLines : total;
    const linesParam = opts.lines;
    const budget = opts.maxBytes;

    /* Cursor mode: everything printed after the reader's line, in batches that fit the budget. */
    if (opts.since != null) {
        const from = opts.since;
        const fresh = _visibleLines(rec, from);
        if (!fresh.length) {
            /* A cursor past the end (or on the last line) both mean "caught up": hand back the
               real last line, otherwise a bogus cursor would echo forever. */
            return { body: `(no new output since line ${from})`, lastN: Math.min(total, cursorCap), more: 0 };
        }
        const gapBefore = fresh[0].n - from - 1;
        const chunk = _forwardChunk(fresh.slice(0, linesParam), budget);
        const more = fresh.length - chunk.delivered;
        let body = chunk.text;
        if (gapBefore > 0) {
            body = `... [${gapBefore} lines rolled out of the buffer before your cursor] ...\n${body}`;
        }
        const deliveredLast = chunk.lastN != null ? chunk.lastN : from;
        return { body, lastN: Math.min(deliveredLast, cursorCap), more };
    }

    const all = _visibleLines(rec, -1);
    if (!all.length) return { body: '(no output captured)', lastN: total, more: 0 };

    /* Still running: the reader wants the freshest lines, so show the tail. */
    if (rec.running) {
        const tailSel = all.slice(-linesParam);
        const back = _backwardChunk(tailSel, budget);
        const omittedAbove = all.length - back.lines.length;
        /* The visible set is head + tail; the ring may have dropped lines between them, and the
           numbers jump. Mark the jump the same way the forward path does. */
        const out = [];
        let prevN = null;
        for (const L of back.lines) {
            if (prevN !== null && L.n > prevN + 1) out.push(`... [${L.n - prevN - 1} lines omitted] ...`);
            out.push(L.t);
            prevN = L.n;
        }
        let body = out.join('\n');
        if (omittedAbove > 0) body = `... [${omittedAbove} earlier lines not shown] ...\n${body}`;
        const shownLast = back.lines.length ? back.lines[back.lines.length - 1].n : total;
        return { body, lastN: Math.min(shownLast, cursorCap), more: 0 };
    }

    /* Finished: head and tail, the way truncate() does it. */
    const head = _forwardChunk(all.slice(0, linesParam), Math.floor(budget * 0.6));
    const rest = all.slice(head.delivered);
    const tail = _backwardChunk(rest.slice(-linesParam), Math.max(200, budget - head.used - 80));
    const tailCount = tail.lines.length;
    const omitted = all.length - head.delivered - tailCount;
    const headLast = head.lastN != null ? head.lastN : 0;
    const parts = [];
    if (head.text) parts.push(head.text);
    if (omitted > 0) {
        parts.push(`... [${omitted} lines omitted — read them with since: "${rec.id}:${headLast}"] ...`);
    }
    if (tailCount) parts.push(tail.lines.map((l) => l.t).join('\n'));
    const lastShown = tailCount ? tail.lines[tailCount - 1].n : (head.lastN != null ? head.lastN : total);
    return { body: parts.join('\n'), lastN: Math.min(lastShown, cursorCap), more: 0 };
}

function _header(rec) {
    const capped = rec.truncated ? ', capture capped' : '';
    const status = rec.running
        ? `[running${capped}]`
        : (rec.exitCode == null ? `[finished${capped}]` : `[exit ${rec.exitCode}${capped}]`);
    const cmd = rec.command || '<unknown command>';
    const cwd = rec.cwd ? ` cwd=${rec.cwd}` : '';
    return `--- terminal: ${rec.terminalName || '?'} ${status}${cwd}\n$ ${cmd}`;
}

function _renderRecord(rec, opts) {
    const v = _renderView(rec, opts);
    const more = v.more > 0 ? ` (+${v.more} more lines)` : '';
    return {
        text: `${_header(rec)}\n${v.body}\n--- next: ${rec.id}:${v.lastN}${more}`,
        lastN: v.lastN,
        more: v.more,
    };
}

async function toolReadTerminal(args = {}, ctx = {}) {
    if (!_isCaptureEnabled()) {
        return JSON.stringify({
            error: 'capture_disabled',
            hint:  'Terminal capture is disabled via deepseekAgent.terminal.captureHistory. Ask the user to re-enable it in Settings or paste the output manually.',
        });
    }

    const lastN     = Math.max(1, Math.min(20, parseInt(args.lastN, 10) || DEFAULT_LAST_N));
    const maxBytes  = Math.max(MIN_MAX_BYTES, Math.min(MAX_MAX_BYTES, parseInt(args.maxBytes, 10) || DEFAULT_MAX_BYTES));
    const linesParam = Math.max(1, Math.min(MAX_LINES, parseInt(args.lines, 10) || DEFAULT_LINES));
    const includeRunning = args.includeRunning !== false;
    const cursor    = _parseCursor(args.since);

    // Resolve target terminal
    let terminal;
    if (args.terminal && typeof args.terminal === 'string') {
        terminal = findTerminalByName(args.terminal);
        if (!terminal) {
            return JSON.stringify({
                error:    'terminal_not_found',
                requested: args.terminal,
                available: listTerminals().map(t => t.name).filter(Boolean),
            });
        }
    } else {
        terminal = vscode.window.activeTerminal;
    }

    if (!terminal) {
        return JSON.stringify({
            error: 'no_terminal',
            hint:  'No active integrated terminal. Ask the user to open one (`Terminal: Create New Terminal`) and re-run their command.',
        });
    }

    // Pull from monitor cache (primary source). A cursor may point at an execution older than
    // the lastN window, so fetch the whole retained history when one is supplied.
    const fetched = getRecentExecutions(terminal, cursor ? 20 : lastN);
    let executions = fetched;

    // Fallback: terminal opened before monitor, or monitor disabled at boot —
    // check if shellIntegration is at least present so we know whether to
    // surface a structured error or just an empty buffer.
    if (executions.length === 0) {
        const si = terminal.shellIntegration;
        if (!si) {
            return JSON.stringify({
                error:        'shell_integration_unavailable',
                terminalName: terminal.name || '',
                hint:         'The selected terminal does not have shell integration enabled, so DeepCopilot cannot read its output. Ask the user once to enable `terminal.integrated.shellIntegration.enabled` in VS Code Settings (it works automatically for bash/zsh/fish/pwsh; cmd.exe is not supported — recommend PowerShell). Do not ask again in this session.',
            });
        }
        return JSON.stringify({
            error:        'no_recent_executions',
            terminalName: terminal.name || '',
            hint:         'Shell integration is active but no recent commands have been captured yet. Ask the user to run the command again, or to confirm which terminal they meant.',
        });
    }

    if (!includeRunning) executions = executions.filter(e => !e.running);

    if (executions.length === 0) {
        return JSON.stringify({
            error:        'no_finished_executions',
            terminalName: terminal.name || '',
            hint:         'The only execution in this terminal is still running. Call read_terminal again without includeRunning:false to read its output.',
        });
    }

    if (cursor && cursor.line != null) {
        let target = cursor.exec != null ? executions.find((e) => e.id === cursor.exec) : executions[executions.length - 1];
        let sinceLine = cursor.line;
        let note = '';
        if (!target) {
            /* The execution may still be there — filtered out by includeRunning:false, since it
               has not finished yet. Say which of the two happened. */
            const stillRunning = cursor.exec != null && fetched.some((e) => e.id === cursor.exec);
            target = executions[executions.length - 1];
            sinceLine = 0;
            note = stillRunning
                ? `[execution ${cursor.exec} is still running and includeRunning is false; showing execution ${target.id} from line 1]\n`
                : `[execution ${cursor.exec} is no longer in the buffer; showing execution ${target.id} from line 1]\n`;
        }
        const r = _renderRecord(target, { since: sinceLine, lines: linesParam, maxBytes });
        return note + r.text;
    }

    /* No cursor: show the window of each selected execution. Split the byte budget between them,
       and when even that does not fit (many executions, a small maxBytes), drop the oldest ones
       rather than cutting the text globally — a truncated block loses its cursor footer. */
    let chosen = executions;
    for (;;) {
        const per = Math.max(256, Math.floor((maxBytes - chosen.length * 160) / chosen.length));
        const blocks = chosen.map((rec) => _renderRecord(rec, { since: null, lines: linesParam, maxBytes: per }).text);
        const text = blocks.join('\n\n');
        if (text.length <= maxBytes) return text;
        if (chosen.length === 1) return truncate(text, maxBytes);
        chosen = chosen.slice(1);
    }
}

module.exports = { toolReadTerminal, _parseCursor, _renderView, _visibleLines, _forwardChunk, _backwardChunk, _renderRecord };
