// run_shell_bg: launch a long-running command in a named VS Code integrated
// terminal and return immediately.  The caller (agent) polls progress via
// read_terminal(terminal: jobId).  Designed for model training, long builds,
// and other tasks that outlast run_shell's hard timeout.
//
// Design notes:
//   - Terminal name = "deepseek-job-<seq>" — stable, unique, poll-able.
//   - When VS Code shell integration is available (pwsh/bash/zsh/fish), the
//     command is launched via shellIntegration.executeCommand() so that
//     terminal-monitor.js receives start/output/end events automatically.
//     Falls back to sendText() on shells without integration.
//   - Dangerous-command gate reused from shell.js (same session cache).
'use strict';

const vscode = require('vscode');

const { t, tf }                                          = require('../utils/strings');
const { APPROVAL_TIMEOUT_S }                             = require('../utils/approval-window');
const { Logger }                                         = require('../logger');
const { str, arr }                                       = require('../utils/settings');
const { isDangerous, confirmDangerous, _normCmd,
        _dangerCmdApprovals }                            = require('./shell');
const { addActiveBgJob, onBgJobEnded, offBgJobEnded, markSyncReturnedJob } = require('./terminal-monitor');

let _jobSeq = 0;

// On Windows the integrated terminal defaults to PowerShell, which does not
// support bash-style && chaining.  Automatically convert && → ; so that
// commands like `cd path && python train.py` work without the model needing
// to know the shell dialect.  The semantic difference (conditional vs
// unconditional) is acceptable for typical cd/build/train sequences.
function _adaptCommandForShell(command) {
    if (process.platform === 'win32') {
        return command.replace(/\s*&&\s*/g, '; ');
    }
    return command;
}

// Return a terminal name that doesn't collide with any currently open terminal.
// _jobSeq is incremented until a name is free, so after a reload it won't
// accidentally pick the same id as a terminal the user already has open.
function _uniqueJobId() {
    const existing = new Set((vscode.window.terminals || []).map(t => t.name));
    let id;
    do {
        id = `deepseek-job-${++_jobSeq}`;
    } while (existing.has(id));
    return id;
}

async function toolRunShellBg(args, ctx = {}) {
    const command = (args.command || '').trim();
    if (!command) return JSON.stringify({ error: 'empty_command', hint: 'Provide a non-empty command.' });
    /* Same guarantees as run_shell, and before the card: the user has to see where the command runs
       before deciding, not after. */
    const shell = require('./shell');
    const cwdPick = shell.resolveCwd(args.cwd);
    if (cwdPick.error) return JSON.stringify({ error: 'bad_cwd', hint: cwdPick.error });
    const where = cwdPick.rel ? ` (cwd: ${cwdPick.rel})` : '';
    /* The same command may still be running after a run_shell timeout: starting it again through
       this tool would defeat the guard that only watches run_shell. */
    const dup = shell.findDuplicateRun(shell._detachedRuns, shell._runKeyOf(command, cwdPick.cwd), shell._isAlive);
    if (dup) {
        return JSON.stringify({
            error: 'already_running',
            hint: `This command${where} is still running as PID ${dup.pid} — do not start a second copy. `
                + `Wait for it, or stop it: taskkill /PID ${dup.pid} (Windows) or kill ${dup.pid}.`,
        });
    }

    // ── Dangerous-command gate (mirrors shell.js logic) ──────────────────
    if (isDangerous(command)) {
        const cfg             = vscode.workspace.getConfiguration('deepseekAgent');
        const approvalMode    = str(cfg.get('approvalMode')) || 'manual';
        const autoApproveTools = arr(cfg.get('autoApproveTools'));
        const cacheKey        = _normCmd(command);

        if (approvalMode === 'autopilot') {
            try { Logger.info('BG_SHELL_DANGER_AUTO_APPROVE', { reason: 'autopilot', command }); } catch {}
            _dangerCmdApprovals.add(cacheKey);
        } else if (Array.isArray(autoApproveTools) && autoApproveTools.includes('run_shell_bg')) {
            try { Logger.info('BG_SHELL_DANGER_AUTO_APPROVE', { reason: 'autoApproveTools', command }); } catch {}
            _dangerCmdApprovals.add(cacheKey);
        } else if (!_dangerCmdApprovals.has(cacheKey)) {
            /* Same gate as run_shell: the chat card when there is a webview behind the call, the
               modal only as a fallback. The modal cannot expire, so a dangerous background
               command used to park the turn with no way out except clicking. */
            const answer = typeof ctx.approveDangerous === 'function'
                ? await ctx.approveDangerous(command + where, ctx.abortSignal)
                : (await confirmDangerous(command + where, ctx.abortSignal) ? 'session' : false);
            if (answer === 'timeout') return JSON.stringify({ error: 'blocked', hint: `${tf('dangerBlockedTimeout', { s: APPROVAL_TIMEOUT_S })}\n\nCommand: ${command}${where}` });
            if (!answer) return JSON.stringify({ error: 'blocked', hint: `${t('dangerBlocked')}\n\nCommand: ${command}${where}` });
            if (answer === 'session') _dangerCmdApprovals.add(cacheKey);
        }
    }

    // ── Create named terminal and send the command ────────────────────────
    const jobId = _uniqueJobId();
    const adaptedCommand = _adaptCommandForShell(command);
    const cwdPath = cwdPick.cwd;
    let terminal;
    try {
        terminal = vscode.window.createTerminal({ name: jobId, cwd: cwdPath });
    } catch (e) {
        return JSON.stringify({ error: 'terminal_create_failed', message: e.message });
    }

    // Show the terminal panel but don't steal editor focus (preserveFocus=true).
    terminal.show(/* preserveFocus */ true);

    // Prefer shellIntegration.executeCommand() over sendText() so that
    // terminal-monitor.js can track the full process lifecycle (start / output
    // stream / exit code).  Shell integration may not be ready immediately after
    // createTerminal(), so we wait up to SI_WAIT_MS for it to initialise.
    const SI_WAIT_MS = 3000;
    let siReady = !!terminal.shellIntegration;
    if (!siReady && typeof vscode.window.onDidChangeTerminalShellIntegration === 'function') {
        siReady = await new Promise(resolve => {
            const d = vscode.window.onDidChangeTerminalShellIntegration(e => {
                if (e.terminal === terminal) { d.dispose(); resolve(true); }
            });
            setTimeout(() => { d.dispose(); resolve(false); }, SI_WAIT_MS);
        });
    }

    const usedSI = siReady && !!terminal.shellIntegration;
    if (usedSI) {
        terminal.shellIntegration.executeCommand(adaptedCommand);
    } else {
        terminal.sendText(adaptedCommand);
    }

    try {
        Logger.info('BG_SHELL_START', { jobId, command: adaptedCommand, shellIntegration: usedSI });
    } catch {}

    // Register in active-job tracker so agent-loop.js can keep the loop alive
    // until this job completes (removed automatically by terminal-monitor when
    // onDidEndTerminalShellExecution fires).
    // IMPORTANT: only register when shell integration is in use — without SI,
    // onDidEndTerminalShellExecution never fires and the job would never be
    // removed, causing agent-loop to spin indefinitely.
    if (usedSI) {
        // Issue #167 follow-up (post-merge review): register the jobId in the
        // run-scoped set BEFORE publishing to the cross-session active-job
        // registry. If the order were reversed, an extremely short-lived
        // command could fire its `bg-job-end` event between addActiveBgJob()
        // and registerBgJob(); the end handler would then call
        // `_sessionStartedBgJobs.delete(jobId)` on a set that doesn't contain
        // it yet, and the subsequent registration would leave a stale
        // jobId hanging in the set forever (defeating the cleanup contract).
        // Doing the local registration first guarantees: either the jobId is
        // in the set when the end event fires (and gets cleaned up), or the
        // end event is observed after both registrations completed.
        if (typeof ctx.registerBgJob === 'function') {
            try {
                ctx.registerBgJob(jobId);
            } catch (e) {
                // Do not swallow silently — if this ever fails, the agent-loop
                // loses the "started in this run" signal and the original
                // orphan-job bug from #167 can resurface. Log so regressions
                // surface in debug-logs even when no exception bubbles up.
                // Logger only exposes `.info` today (see src/logger.js); the
                // tag itself carries the severity for grep-ability.
                try {
                    Logger.info('BG_JOB_REGISTER_FAILED', {
                        jobId,
                        err: (e && e.message) || String(e),
                    });
                } catch {}
            }
        }
        addActiveBgJob(jobId, ctx.sessionId || null);
    }

    // ── Early-failure capture: many commands fail within ~1–2 s (missing
    //    executable, bad cwd, import error, syntax error). If we return
    //    {status:'running'} immediately, the model only sees the failure on
    //    the next turn via injected bg-job-end events, which feels like the
    //    agent "slacked off" between submit and discovery. So we briefly
    //    block here: if the SI end event fires within EARLY_WAIT_MS, fold
    //    the real exit code + tail output into the synchronous tool result.
    if (usedSI) {
        const EARLY_WAIT_MS = 2500;
        const earlyResult = await new Promise(resolve => {
            let settled = false;
            const done = (payload) => {
                if (settled) return;
                settled = true;
                offBgJobEnded(handler);
                clearTimeout(timer);
                resolve(payload);
            };
            const handler = (p) => { if (p && p.jobId === jobId) done(p); };
            onBgJobEnded(handler);
            const timer = setTimeout(() => done(null), EARLY_WAIT_MS);
        });

        if (earlyResult) {
            // Job finished inside the early window — return the actual result
            // synchronously so the model sees the failure on this very turn.
            markSyncReturnedJob(jobId); // suppress duplicate <system-reminder>
            const exitCode  = earlyResult.exitCode;
            const tailOut   = earlyResult.output || '';
            const durSec    = Math.round((earlyResult.durationMs || 0) / 1000);
            const tooFast   = (earlyResult.durationMs || 0) < EARLY_WAIT_MS;
            const isFailure = exitCode !== 0 && exitCode !== null;
            try {
                Logger.info('BG_SHELL_EARLY_EXIT', { jobId, exitCode, durSec, isFailure });
            } catch {}
            return JSON.stringify({
                jobId,
                terminalName: jobId,
                status: isFailure ? 'failed' : 'completed',
                exitCode,
                durationSec: durSec,
                output: tailOut,
                earlyExit: true,
                hint: isFailure
                    ? `Job "${jobId}" exited with code ${exitCode} in ${durSec}s. Diagnose the error from the output above before retrying.`
                    : `Job "${jobId}" finished cleanly in ${durSec}s.${tooFast ? ' (very quick — verify it actually did the intended work)' : ''}`,
            });
        }
    }

    return JSON.stringify({
        jobId,
        terminalName: jobId,
        status: 'running',
        shellIntegrationAvailable: usedSI,
        // Issue #167: the previous hint promised the agent it would be
        // "automatically woken when this job ends" and instructed it to
        // "simply end your turn". That contract was incomplete — the agent
        // loop used to break out of its wait the moment the model produced
        // ANY closing sentence, leaving the just-spawned job orphaned. The
        // loop now refuses to end while one of this run's own bg jobs is
        // still alive, so the model MUST stay on duty. We restate the
        // contract honestly here to discourage the model from emitting
        // pseudo-completion messages like "I'll tell you when it's done".
        hint: [
            `Background job "${jobId}" started.`,
            usedSI
                ? [
                    `Shell integration active — this job keeps your turn alive until it ends: the loop refuses to close while it runs, and will re-invoke you with the real exit code + tail output as a <system-reminder> when the process exits. Do not emit pseudo-completion lines like "I'll let you know later".`,
                    `If the job will outlive a conversational step, hand the turn back with watch(...) + yield_turn — the "Long-running tasks" section of the system prompt has the details.`,
                    `CRITICAL: do NOT call ping, sleep, Start-Sleep, or any wait/poll command — it wastes time and blocks failure detection.`,
                    `CRITICAL: do NOT call read_terminal now — the system delivers the final result automatically. Either narrate genuine progress, or stay silent until you receive the end-of-job system-reminder.`,
                  ].join('\n')
                : [
                    `Shell integration unavailable — agent-loop CANNOT track this job's exit automatically; you must poll manually:`,
                    `  1. Wait: run_shell(command: "ping -n 16 127.0.0.1 > nul")  ← ~15 s pause on Windows`,
                    `  2. Check: read_terminal(terminal: "${jobId}")`,
                    `  Output shows "[exit N]" or "[finished]" when done; "[running]" means still active.`,
                    `Do NOT tell the user "I'll notify you when it's done" in this branch — there is no automatic notification.`,
                  ].join('\n'),
            `To cancel: ask the user to close the terminal named "${jobId}".`,
        ].join('\n'),
    });
}

module.exports = { toolRunShellBg };
