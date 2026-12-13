// run_shell: execute a shell command with dangerous-command guard.
'use strict';

const cp     = require('child_process');
const fs     = require('fs');
const vscode = require('vscode');

const { wsRoot, resolvePath, findContainingFolder } = require('../utils/paths');
const { t, tf }      = require('../utils/strings');
const { APPROVAL_TIMEOUT_S } = require('../utils/approval-window');
const { truncate } = require('./utils');
const { Logger }   = require('../logger');
const { str, arr } = require('../utils/settings');

// ─── Windows codepage detection (for non-UTF-8 shell output) ────────────────
let _winCodepage = null;
function _detectWinCodepage() {
    if (process.platform !== 'win32') return null;
    if (_winCodepage !== null) return _winCodepage;
    try {
        const out = cp.execSync('chcp', { encoding: 'utf8', timeout: 3000, windowsHide: true });
        const m = out.match(/(\d+)/);
        if (m && m[1] !== '65001') {
            _winCodepage = 'cp' + m[1];
            try { Logger.info('SHELL_CODEPAGE_DETECTED', { codepage: _winCodepage }); } catch {}
            return _winCodepage;
        }
    } catch {}
    _winCodepage = null;
    return null;
}
function _decodeShellChunk(chunk) {
    /* Windows mixes encodings: cmd built-ins (dir, type) write in the console code page, while
       node, git, findstr and most modern tools write UTF-8 regardless of it. Decode as UTF-8
       first — valid multi-byte text is almost certainly UTF-8 — and fall back to the detected
       code page only when the bytes do not form valid UTF-8. */
    const utf8 = chunk.toString('utf8');
    if (!utf8.includes('\uFFFD')) return utf8;
    const cp = _detectWinCodepage();
    if (!cp) return utf8;
    try {
        const iconv = require('iconv-lite');
        return iconv.decode(chunk, cp);
    } catch { return utf8; }
}

// Issue #89: Cache normalized danger-command approvals. Scoped to the extension host process:
// a window reload starts with an empty set, and "Allow for session" means exactly this run of
// the window — nothing is persisted.
const _dangerCmdApprovals = new Set();
function _normCmd(cmd) { return String(cmd || '').replace(/\s+/g, ' ').trim(); }

// ─── Dangerous-command detection ─────────────────────────────────────────────

const DANGEROUS_PATTERNS = [
    // Deleting files. Flag order and long forms count too: `rm -fr`, `rm -r`, `rm --recursive`.
    /\brm\s+(-[a-z]*[rf][a-z]*\b|--(recursive|force)\b)/i,
    /\brmdir\s+\/s\b/i,
    /\brd\s+\/[sq]\b/i,
    /\bRemove-Item\b[^\n]*-Recurse/i,
    /\bdel\s+(\/[a-z]\s+)*\*\.\*/i,
    /\bdel\s+\/[fsq]/i,
    // Rewriting git state in a way that loses work.
    /\bgit\s+push\b[^\n]*--force\b/i,
    /\bgit\s+push\b[^\n]*\s-f(\s|$)/i,
    /\bgit\s+push\b[^\n]*--delete\b/i,
    /\bgit\s+reset\s+--hard\b/i,
    /\bgit\s+clean\s+-[a-z]*[fdx]/i,
    /\bgit\s+branch\s+-D\b/i,
    /\bgit\s+(restore|checkout)\s+(--\s+)?\.(\s|$)/i,
    // Databases: a delete without a where clause clears the table.
    /\bdrop\s+(table|database|schema|index)\b/i,
    /\btruncate\s+table\b/i,
    /\bdelete\s+from\b(?![^;]*\bwhere\b)/i,
    // Disks and power.
    /\bmkfs\b/, /\bdd\s+if=/i, /\bshutdown\b/i, /\breboot\b/i,
    // Publishing, permissions, containers.
    /\bnpm\s+publish\b/i,
    /\bchmod\s+(-[a-z]*R\s+)?[0-7]?777\b/i,
    /\bchown\s+-[a-z]*R\b/i,
    /\bdocker\s+(system\s+prune|volume\s+(rm|prune)|rm\s+[^\n]*-f)/i,
    // Remote code execution.
    /\bcurl\b[^|]*\|\s*(sh|bash|pwsh|powershell)/i,
    /\biwr\b[^|]*\|\s*iex\b/i,
    /Invoke-Expression\b/i,
    /:\s*\(\)\s*\{.*:\|:&\s*\}/,
];

function isDangerous(cmd) {
    return DANGEROUS_PATTERNS.some(re => re.test(cmd));
}

/* The fallback for callers with no webview behind them: a VS Code modal cannot be dismissed from
   code, so it has no deadline — a timeout would leave the dialog on screen answering nobody. The
   chat card, which can be retired, is what the executor uses whenever there is a chat to show. */
async function confirmDangerous(cmd, abortSignal) {
    const dialog = vscode.window.showWarningMessage(
        `${t('dangerCmdTitle')}\n\n${cmd}`,
        { modal: true },
        t('dangerAllowOnce'),
        t('dangerDeny'),
    );
    if (!abortSignal) return (await dialog) === t('dangerAllowOnce');
    return new Promise((resolve) => {
        let settled = false;
        const onAbort = () => { if (settled) return; settled = true; resolve(false); };
        if (abortSignal.aborted) return onAbort();
        abortSignal.addEventListener('abort', onAbort, { once: true });
        dialog.then(
            (choice) => {
                if (settled) return; settled = true;
                try { abortSignal.removeEventListener('abort', onAbort); } catch {}
                resolve(choice === t('dangerAllowOnce'));
            },
            () => { if (settled) return; settled = true; resolve(false); },
        );
    });
}

// ─── run_shell ───────────────────────────────────────────────────────────────
//
// Streams stdout/stderr chunks via ctx.onStreamDelta(delta) as they arrive,
// enabling the webview to render a live tail of the running command
// (GitHub Copilot terminal-card convention).  Returns the final combined
// output string (truncated) just like the original spawnSync implementation.

// Counter for unique job-style names when running inside a VS Code terminal.
let _termRunSeq = 0;
function _uniqueRunShellTerminalName() {
    const existing = new Set((vscode.window.terminals || []).map((tm) => tm.name));
    let id;
    do {
        id = `deepseek-job-run-${++_termRunSeq}`;
    } while (existing.has(id));
    return id;
}

// Convert bash-style && chains to ; on Windows PowerShell.
function _adaptCommandForShell(command) {
    if (process.platform === 'win32') {
        return command.replace(/\s*&&\s*/g, '; ');
    }
    return command;
}

// ─── Windows inline-script footgun hint ──────────────────────────────────────
// On win32, run_shell spawns with `shell: true`, which routes through cmd.exe.
// cmd.exe treats a literal newline as a command separator, so a multi-line
// inline script passed via `python -c "..."` / `node -e "..."` gets split apart
// mid-quote and usually runs as a no-op (exit 0, empty stdout) — which then
// confuses the model ("did my script run?"). Detect this exact shape and return
// an actionable hint nudging the model to write a temp script file instead.
// Returns '' when not applicable. Pure string helper — no behavioural change.
const _INLINE_CODE_FLAG = /\b(python3?|node|deno|bun|ruby|perl)\b[^\n]*\s-(c|e)\b/i;
function _win32InlineScriptHint(command) {
    if (process.platform !== 'win32') return '';
    const s = String(command || '');
    if (!/\n/.test(s)) return '';            // only multi-line commands are at risk
    if (!_INLINE_CODE_FLAG.test(s)) return '';
    return '[run_shell hint] This is a multi-line inline script (e.g. python -c / node -e) '
        + 'running through cmd.exe on Windows, where a literal newline is treated as a command '
        + 'separator — the script likely did NOT run as intended (this is the usual cause of '
        + '"exit 0 with no output"). Write the code to a temporary file and execute that file '
        + 'instead (e.g. write_file then `python tmp.py`), or pass a single-line command.';
}

// ─── long-running command heuristic ──────────────────────────────────────────
// The model frequently picks run_shell even for training jobs / dev servers,
// then complains the 30s timeout fires. Auto-detect obvious long-runners and
// transparently route them to run_shell_bg so the user doesn't have to babysit
// tool selection. This is intentionally conservative — we only match patterns
// that are almost never "quick" commands.
const LONG_RUNNING_PATTERNS = [
    // ML / training scripts
    /\b--epochs?\b/i,
    /\b--num-?epochs?\b/i,
    /\b--n-?epochs?\b/i,
    /\b(train|training|finetune|fine-?tune|pretrain)\.py\b/i,
    /\b(python|python3)\s+\S*train[^\s]*\.py\b/i,
    /\bpython\s+-m\s+(torch\.distributed|accelerate|deepspeed|trl|transformers)\b/i,
    /\btorchrun\b/i,
    /\baccelerate\s+launch\b/i,
    /\bdeepspeed\b/i,

    // Dev servers / watchers
    /\bnpm\s+(run\s+)?(dev|start|serve|watch)\b/i,
    /\bpnpm\s+(run\s+)?(dev|start|serve|watch)\b/i,
    /\byarn\s+(dev|start|serve|watch)\b/i,
    /\bvite(\s+(dev|serve|preview))?\b/i,
    /\bnext\s+(dev|start)\b/i,
    /\bnuxt\s+(dev|start)\b/i,
    /\bnodemon\b/i,
    /\b(uvicorn|gunicorn|hypercorn|daphne)\b/i,
    /\bflask\s+run\b/i,
    /\bpython\s+manage\.py\s+runserver\b/i,
    /\bjupyter\s+(lab|notebook|server)\b/i,
    /\btensorboard\b/i,

    // Builds known to run for several minutes
    /\bcargo\s+build\b/i,
    /\bdocker\s+build\b/i,
    /\bdocker\s+compose\s+(up|build)\b/i,
];

function _looksLongRunning(cmd) {
    const s = String(cmd || '');
    return LONG_RUNNING_PATTERNS.some((re) => re.test(s));
}

/**
 * Execute `command` inside a fresh VS Code integrated terminal (visible to the
 * user) and resolve once the command finishes. Falls back to a structured
 * "running" result if shell integration is unavailable, matching the
 * `run_shell_bg` poll-and-read pattern.
 */
async function _runInVscodeTerminal(command, ctx, timeoutMs, cwd) {
    const { addActiveBgJob, onBgJobEnded, offBgJobEnded, markSyncReturnedJob } =
        require('./terminal-monitor');

    const adapted = _adaptCommandForShell(command);
    const jobId   = _uniqueRunShellTerminalName();
    let terminal;
    try {
        terminal = vscode.window.createTerminal({ name: jobId, cwd });
    } catch (e) {
        return { command, exitCode: null, stdout: '', stderr: '', truncated: false, text: `Error: ${e.message}` };
    }
    terminal.show(/* preserveFocus */ true);

    // Wait briefly for shell integration to come online.
    const SI_WAIT_MS = 3000;
    let siReady = !!terminal.shellIntegration;
    if (!siReady && typeof vscode.window.onDidChangeTerminalShellIntegration === 'function') {
        siReady = await new Promise((resolve) => {
            const d = vscode.window.onDidChangeTerminalShellIntegration((e) => {
                if (e.terminal === terminal) { d.dispose(); resolve(true); }
            });
            setTimeout(() => { d.dispose(); resolve(false); }, SI_WAIT_MS);
        });
    }
    const usedSI = siReady && !!terminal.shellIntegration;

    try { Logger.info('SHELL_TERMINAL_START', { jobId, command: adapted, shellIntegration: usedSI }); } catch {}

    if (usedSI) {
        terminal.shellIntegration.executeCommand(adapted);
        addActiveBgJob(jobId, ctx.sessionId || null);
    } else {
        terminal.sendText(adapted);
    }

    // Without shell-integration we cannot reliably detect exit; surface a
    // clear hint asking the user to install a supported shell, similar to
    // run_shell_bg's behavior.
    if (!usedSI) {
        return {
            command,
            exitCode:   null,
            stdout:     '',
            stderr:     '',
            truncated:  false,
            text: truncate(
                `[run_shell] Command dispatched to VS Code terminal "${jobId}" without shell integration — exit code cannot be captured automatically.\n` +
                `Tip: enable shell integration (pwsh/bash/zsh/fish) so run_shell can stream output back to the agent.\n` +
                `Use read_terminal(terminal: "${jobId}") to inspect the output manually.`,
            ),
            background: true,
            pid:        null,
        };
    }

    // Wait for the deepseek-job-* end event, with abort + timeout handling.
    const abortSignal = ctx.abortSignal;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (payload) => {
            if (settled) return;
            settled = true;
            offBgJobEnded(handler);
            clearTimeout(timer);
            if (abortSignal && onAbort) {
                try { abortSignal.removeEventListener('abort', onAbort); } catch {}
            }
            resolve(payload);
        };

        const handler = (p) => {
            if (!p || p.jobId !== jobId) return;
            markSyncReturnedJob(jobId);
            const exitCode = (typeof p.exitCode === 'number') ? p.exitCode : null;
            const output   = String(p.output || '');
            const durSec   = Math.round((p.durationMs || 0) / 1000);
            const _inlineHint = _win32InlineScriptHint(command);
            let text;
            if (exitCode == null)        text = truncate(`(terminal closed before completion, ${durSec}s)\n${output}`);
            else if (exitCode !== 0)     text = truncate(`Exit ${exitCode}: ${output || '(no output)'}`);
            else if (!output)            text = _inlineHint
                ? `(no output — command exited 0 with no stdout/stderr)\n${_inlineHint}`
                : '(no output, exit 0)';
            else                          text = truncate(output);
            finish({
                command,
                exitCode,
                stdout:    output,
                stderr:    '',
                truncated: false,
                text,
                durationSec: durSec,
                terminalName: jobId,
            });
        };
        onBgJobEnded(handler);

        const onAbort = () => {
            // Best-effort cancel: dispose the terminal which will end the SI execution.
            try { terminal.dispose(); } catch {}
        };
        if (abortSignal) {
            if (abortSignal.aborted) onAbort();
            else abortSignal.addEventListener('abort', onAbort, { once: true });
        }

        const timer = setTimeout(() => {
            try { Logger.info('SHELL_TERMINAL_TIMEOUT', { jobId, timeoutMs, command: adapted }); } catch {}
            finish({
                command,
                exitCode:   null,
                stdout:     '',
                stderr:     '',
                truncated:  false,
                background: true,
                terminalName: jobId,
                text: truncate(
                    `[run_shell] Command still running in terminal "${jobId}" after ${timeoutMs}ms — control handed back.\n` +
                    `Use read_terminal(terminal: "${jobId}") to poll output.`,
                ),
            });
        }, timeoutMs);
    });
}

/**
 * Resolve the optional `cwd` argument: relative to the workspace root, inside it, existing, and a
 * directory. Returns `{cwd, rel}` on success and `{error}` with a readable message otherwise.
 * Exported for `run_shell_bg`, which needs the same guarantees for its terminal.
 */
function resolveCwd(raw) {
    const wanted = String(raw || '').trim();
    const root = wsRoot();
    if (!wanted) return { cwd: root, rel: '' };
    const abs = resolvePath(wanted);
    /* Multi-root aware: the folder that contains the path also decides its display name. Slicing
       the string by the first folder's length produced garbage like `\api` for a path in the
       second one. */
    const hit = findContainingFolder(abs);
    if (!hit) return { error: tf('cwdOutside', { p: wanted }) };
    try {
        if (!fs.statSync(abs).isDirectory()) return { error: tf('cwdNotDir', { p: wanted }) };
    } catch (e) {
        return { error: e && e.code === 'EACCES' ? tf('cwdNotAccessible', { p: wanted }) : tf('cwdMissing', { p: wanted }) };
    }
    return { cwd: abs, rel: hit.rel };
}

async function toolRunShell(args, ctx = {}) {
    const command = args.command || '';
    /* A subdirectory is passed as `cwd`, never prefixed with `cd`: the path is resolved once,
       checked against the workspace, and the process starts there. */
    const cwdPick = resolveCwd(args.cwd);
    if (cwdPick.error) return cwdPick.error;
    const where = cwdPick.rel ? ` (cwd: ${cwdPick.rel})` : '';
    /* Recorded so the result says whether the user had to approve this command: a silent run
       and an approved one look identical otherwise. */
    let approvalNote = null;
    if (isDangerous(command)) {
        // Issue #89: align dangerous-command gate with `approvalMode` /
        // `autoApproveTools`, matching `ensurePathAllowed()` semantics.
        // - autopilot           → silently allow + audit log (user granted blanket approval by choosing the mode)
        // - autoApproveTools ⊇ run_shell → silently allow (explicit opt-in)
        // - session cache hit   → silently allow (don't re-prompt for the same command in the same session)
        // - otherwise           → modal confirm (existing manual / auto-edit behavior)
        const cfg = vscode.workspace.getConfiguration('deepseekAgent');
        const approvalMode    = str(cfg.get('approvalMode')) || 'manual';
        const autoApproveTools = arr(cfg.get('autoApproveTools'));
        const cacheKey = _normCmd(command);

        if (approvalMode === 'autopilot') {
            try { Logger.info('SHELL_DANGER_AUTO_APPROVE', { reason: 'autopilot', command }); } catch {}
            _dangerCmdApprovals.add(cacheKey);
        } else if (Array.isArray(autoApproveTools) && autoApproveTools.includes('run_shell')) {
            try { Logger.info('SHELL_DANGER_AUTO_APPROVE', { reason: 'autoApproveTools', command }); } catch {}
            _dangerCmdApprovals.add(cacheKey);
        } else if (!_dangerCmdApprovals.has(cacheKey)) {
            /* The chat card is preferred: it shows the whole command. The modal stays as a
               fallback for callers that have no webview behind them (sub-agents). */
            const answer = typeof ctx.approveDangerous === 'function'
                ? await ctx.approveDangerous(command + where, ctx.abortSignal)
                : (await confirmDangerous(command + where, ctx.abortSignal) ? 'session' : false);
            if (answer === 'timeout') return `${tf('dangerBlockedTimeout', { s: APPROVAL_TIMEOUT_S })}\n\nCommand: ${command}${where}`;
            if (!answer) return `${t('dangerBlocked')}\n\nCommand: ${command}${where}`;
            /* 'once' means this run only: nothing is remembered, so the same command asks again
               next time. 'session' is the explicit "do not ask again" answer. */
            approvalNote = answer === 'session' ? 'session' : 'once';
            if (answer === 'session') _dangerCmdApprovals.add(cacheKey);
        }
    }

    const MAX_BUF       = 10 * 1024 * 1024;
    /* What the model actually receives. Matches VIEW_LIMIT in tool-executor.js: past this
       point the text stops being useful and starts costing prompt tokens. */
    const MAX_STDOUT    = 8000;
    const MAX_TIMEOUT_MS = 1_800_000;                                       // 30 min hard cap (raised from 5 min — issue #122; for tasks > 30 min use run_shell_bg)
    const STALL_PROBE_MS = 15_000;                                          // heartbeat every 15s when no output
    // Normalize args.timeout_ms: tolerate strings, NaN, negatives, etc.
    // Falls back to 30000ms default, clamps to (0, MAX_TIMEOUT_MS].
    const requestedRaw = Number(args.timeout_ms);
    const requestedTimeout = (Number.isFinite(requestedRaw) && requestedRaw > 0)
        ? requestedRaw
        : 30000;
    const timeoutMs     = Math.min(requestedTimeout, MAX_TIMEOUT_MS);
    const onStreamDelta = typeof ctx.onStreamDelta === 'function' ? ctx.onStreamDelta : null;
    const abortSignal   = ctx.abortSignal;

    // ── Execution-mode dispatch ─────────────────────────────────────────
    // Two ways to pick a mode (per-call arg wins over user setting):
    //   • args.in_terminal === true   → force VS Code integrated terminal
    //   • args.in_terminal === false  → force silent child_process
    //   • setting shellExecutionMode  → "silent" (default) or "terminal"
    const cfg = vscode.workspace.getConfiguration('deepseekAgent');
    const settingMode = (str(cfg.get('shellExecutionMode')) || 'silent').toLowerCase();
    let inTerminal;
    if (typeof args.in_terminal === 'boolean') inTerminal = args.in_terminal;
    else if (typeof args.mode === 'string')    inTerminal = args.mode.toLowerCase() === 'terminal';
    else                                       inTerminal = settingMode === 'terminal';

    // ── Long-running auto-redirect ──────────────────────────────────────
    // Deterministic safety net: regardless of which tool the model picked,
    // if the command obviously won't finish inside a 60s window, route to
    // run_shell_bg so it lands in a named terminal with shell integration
    // and the agent gets a proper completion notification.
    //
    // Opt-out: args.force_foreground === true (explicit override).
    if (!args.force_foreground && _looksLongRunning(command)) {
        const matched = LONG_RUNNING_PATTERNS.filter(re => re.test(command)).map(re => re.source);
        const { toolRunShellBg } = require('./bg-shell');
        let bgResult;
        try {
            bgResult = await toolRunShellBg({ command, cwd: args.cwd }, ctx);
        } catch (e) {
            try { Logger.info('SHELL_AUTO_BG_REDIRECT', { command, matched, error: e && e.message }); } catch {}
            throw e;
        }
        let jobId;
        try {
            const parsed = typeof bgResult === 'string' ? JSON.parse(bgResult) : bgResult;
            jobId = parsed && parsed.jobId;
        } catch {}
        try { Logger.info('SHELL_AUTO_BG_REDIRECT', { command, requestedTimeoutMs: requestedTimeout, matched, jobId }); } catch {}
        // toolRunShellBg returns a JSON string; surface it as-is so the model
        // sees the jobId / status / early-exit details unchanged.
        return typeof bgResult === 'string'
            ? bgResult
            : JSON.stringify({
                ...bgResult,
                autoRedirected: true,
                hint: `[run_shell] Detected long-running command — automatically delegated to run_shell_bg. The "Long-running tasks" section of the system prompt says how to hand the turn back.`,
            });
    }

    if (inTerminal) {
        try { Logger.info('SHELL_MODE', { mode: 'terminal', command, force_foreground: args.force_foreground === true, in_terminal: args.in_terminal === true, timeout_ms: timeoutMs }); } catch {}
        return _runInVscodeTerminal(command, ctx, timeoutMs, cwdPick.cwd);
    }
    try { Logger.info('SHELL_MODE', { mode: 'silent', command, force_foreground: args.force_foreground === true, in_terminal: args.in_terminal === true, timeout_ms: timeoutMs }); } catch {}

    return new Promise((resolve) => {
        let proc;
        try {
            proc = cp.spawn(command, [], {
                cwd: cwdPick.cwd,
                shell: true,
                windowsHide: true,
                env: process.env,
                /* stdin must not be a live pipe: with the default 'pipe' a command that reads
                   stdin (findstr without a file, sort, more) waits forever, because nothing
                   writes to it and nothing closes it. */
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (e) { return resolve(`Error: ${e.message}`); }

        let stdoutBuf = '';
        let stderrBuf = '';
        let combinedSize = 0;
        let killedByAbort   = false;
        let settled         = false;
        let lastOutputAt    = Date.now();                                   // for stall heartbeat — issue #69
        // Declared up-front so settle() can safely reference it even if
        // settle() is invoked before the interval is assigned. Stays null
        // when onStreamDelta is absent (no consumer → no point waking up).
        let stallTimer      = null;

        const settle = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (stallTimer) clearInterval(stallTimer);
            if (abortSignal && onAbort) {
                try { abortSignal.removeEventListener('abort', onAbort); } catch {}
            }
            resolve(val);
        };

        const timer = setTimeout(() => {
            // Don't kill the process — hand control back to the agent and let
            // the process continue running.  The agent should switch to
            // run_shell_bg for tasks expected to exceed the timeout, or use
            // read_terminal to poll the VS Code integrated terminal.
            const partialOut = truncate(stdoutBuf.replace(/\s+$/, ''), MAX_STDOUT);
            const partialErr = truncate(stderrBuf.replace(/\s+$/, ''), MAX_STDOUT);
            const silentSec  = Math.round((Date.now() - lastOutputAt) / 1000);
            try { Logger.info('SHELL_TIMEOUT_BACKGROUND', { pid: proc.pid ?? null, timeoutMs, silentSec, command }); } catch {}
            settle({
                command,
                exitCode:   null,
                stdout:     partialOut,
                stderr:     partialErr,
                truncated:  combinedSize >= MAX_BUF,
                background: true,
                pid:        proc.pid ?? null,
                text: truncate(
                    `[run_shell] Command still running after ${timeoutMs}ms — control handed back.\n` +
                    `PID: ${proc.pid ?? 'unknown'} | silent for: ${silentSec}s\n` +
                    `Tip: for tasks longer than ${Math.round(timeoutMs / 60000)} min, use run_shell_bg instead.\n` +
                    (partialOut ? `\n--- partial stdout ---\n${partialOut}` : '') +
                    (partialErr ? `\n--- partial stderr ---\n${partialErr}` : ''),
                ),
            });
            // Process keeps running; we simply stop tracking it here.
            // stdout/stderr listeners remain for pipe-drain but append() guards
            // on `settled` so no further buffering or streaming occurs.
        }, timeoutMs);

        // Stall heartbeat: when the process produces no output for STALL_PROBE_MS,
        // push a synthetic notice through onStreamDelta so the webview tail shows
        // "still alive but silent" and the user knows where things are stuck.
        // Only create the interval when there is a stream consumer; otherwise
        // we'd be waking the event loop with no observer.
        if (onStreamDelta) {
            let stallCount = 0; // emit at most 1 notice — purely "still alive" signal
            stallTimer = setInterval(() => {
                if (settled) return;
                const silentMs = Date.now() - lastOutputAt;
                if (silentMs >= STALL_PROBE_MS) {
                    if (stallCount >= 1) return; // only one notice per silent run
                    stallCount++;
                    try { onStreamDelta('\n' + tf('shellNoOutput', { sec: Math.round(silentMs / 1000) }) + '\n'); } catch {}
                } else {
                    stallCount = 0; // reset when output resumes
                }
            }, STALL_PROBE_MS);
        }

        const onAbort = () => {
            killedByAbort = true;
            try { proc.kill('SIGTERM'); } catch {}
        };
        if (abortSignal) {
            if (abortSignal.aborted) onAbort();
            else abortSignal.addEventListener('abort', onAbort, { once: true });
        }

        const append = (which, chunk) => {
            const txt = _decodeShellChunk(chunk);
            // After settle() (e.g. timeout handed back control), drain the pipe
            // to prevent backpressure but stop buffering and streaming.
            if (settled) return;
            if (combinedSize + txt.length > MAX_BUF) {
                // truncate hard once we exceed buffer; keep reading silently
                if (which === 'out') stdoutBuf += txt.slice(0, Math.max(0, MAX_BUF - combinedSize));
                else                  stderrBuf += txt.slice(0, Math.max(0, MAX_BUF - combinedSize));
                combinedSize = MAX_BUF;
            } else {
                if (which === 'out') stdoutBuf += txt;
                else                  stderrBuf += txt;
                combinedSize += txt.length;
            }
            lastOutputAt = Date.now();
            if (onStreamDelta) {
                try { onStreamDelta(txt); } catch {}
            }
        };

        proc.stdout && proc.stdout.on('data', (c) => append('out', c));
        proc.stderr && proc.stderr.on('data', (c) => append('err', c));

        proc.on('error', (err) => settle(`Error: ${err.message}`));

        proc.on('close', (code, signal) => {
            /* stdout and stderr go into the model's context as separate fields, so the
               truncate() applied to `text` below never reached them: one `git show` of an
               8 MB file put 4.5 MB into a single tool result. Cap both here, keeping the
               head and the tail — the same shape truncate() uses. */
            const rawOut = stdoutBuf.replace(/\s+$/, '');
            const rawErr = stderrBuf.replace(/\s+$/, '');
            const cutOut = rawOut.length > MAX_STDOUT;
            const cutErr = rawErr.length > MAX_STDOUT;
            const stdout = cutOut ? truncate(rawOut, MAX_STDOUT) : rawOut;
            const stderr = cutErr ? truncate(rawErr, MAX_STDOUT) : rawErr;
            if (killedByAbort) return settle('Error: aborted by user');
            // Note: killedByTimeout is no longer used (timeout now hands back
            // control without killing).  If the process closes after timeout
            // already settled, `settle()` is a no-op.
            const exitCode = (code == null && signal) ? `signal:${signal}` : code;
            // Build backward-compatible text field (same as the old string return value).
            const _inlineHint = _win32InlineScriptHint(command);
            let text;
            if (exitCode !== 0) text = truncate(`Exit ${exitCode}: ${stderr || stdout || '(no output)'}`);
            else if (!stdout && !stderr) {
                text = '(no output — command exited 0 with no stdout/stderr)';
                if (_inlineHint) text += `\n${_inlineHint}`;
            }
            else if (!stdout && stderr)  text = truncate(`(stdout empty, exit 0)\n--- stderr ---\n${stderr}`);
            else text = truncate(stderr ? `${stdout}\n--- stderr ---\n${stderr}` : stdout);
            // Return structured result so the model can clearly inspect exitCode,
            // stdout, stderr independently.  `text` preserves the old merged string
            // for backward-compat with compact / session-restore flows.
            return settle({
                command,
                exitCode,
                stdout,
                stderr,
                truncated: combinedSize >= MAX_BUF || cutOut || cutErr,
                text,
                ...(approvalNote ? { approval: approvalNote } : {}),
            });
        });
    });
}

module.exports = { toolRunShell, resolveCwd, isDangerous, confirmDangerous, _normCmd, _dangerCmdApprovals };
