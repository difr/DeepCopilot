// User-visible UI strings for Deep Copilot — English only.
//
// Everything the user can see lives here so wording stays consistent across
// the extension host, the webview template, and the tools. `t(key)` returns
// the string, `tf(key, params)` additionally substitutes {placeholder} tokens.
'use strict';

const STRINGS = {
    // ── API key / base URL ────────────────────────────────────────────────
    apiKeyPrompt:       'Enter your API key (stored in VS Code SecretStorage, never written to settings.json)',
    apiKeySaved:        'Deep Copilot: API key saved.',
    apiKeyDeleted:      'Deep Copilot: API key deleted.',
    apiKeyMissing:      'Set your API key first — click the key icon in the toolbar.',
    baseUrlIntl:        'International (default)',
    baseUrlCustom:      'Custom...',
    baseUrlClear:       'Clear (use default)',
    baseUrlEnter:       'Enter an OpenAI-compatible Base URL',
    baseUrlSet:         'Deep Copilot: Base URL = ',
    baseUrlCurrent:     'Current: ',
    baseUrlDefault:     'default (international)',
    baseUrlDefaultNote: '(default international)',
    firstRunInstalled:  'Deep Copilot is installed. Set your API key to get started.',
    firstRunSetKey:     'Set API Key',
    firstRunLater:      'Later',
    statusBarTooltip:   'Click to open Deep Copilot',

    // ── "API settings" quick pick ─────────────────────────────────────────
    apiStatusTitle:         'Deep Copilot · API Settings',
    apiStatusPlaceholder:   'Pick an item to configure (Esc to close)',
    apiStatusApiKey:        'API key',
    apiStatusRequired:      '(required)',
    apiStatusApiKeyDetail:  'Powers chat and tool calls · get one at platform.deepseek.com/api_keys',
    apiStatusConfigured:    'Configured · ',
    apiStatusNotSet:        'Not set',
    apiStatusNotSetSearch:  'Not set (web_search disabled)',
    apiStatusBaseUrl:       'Base URL',
    apiStatusBaseUrlDetail: 'Works with any OpenAI-compatible endpoint',
    apiStatusCurrent:       'Current config',
    apiStatusCurrentDetail: 'Model: {model} · Approval mode: {mode} (change in VS Code settings)',

    // ── Standalone builds (no server, no terminal UI) ─────────────────────
    standaloneNoServer: 'Deep Copilot runs standalone — there is no backend server to restart.',
    standaloneNoTui:    'Deep Copilot has no separate terminal UI — the chat opens in a VS Code tab.',

    // ── Debug log ─────────────────────────────────────────────────────────
    logFileLabel:    'Log file: ',
    logOpenInEditor: 'Open in Editor',
    logCopyPath:     'Copy Path',
    logRevealInOS:   'Reveal in File Explorer',
    logPathCopied:   'Log path copied.',
    logNotInit:      'Log not initialized yet (send a message first).',

    // ── Approval prompts ──────────────────────────────────────────────────
    approvalRequest:      'Deep Copilot wants to: ',
    approvalApprove:      'Approve',
    approvalDeny:         'Deny',
    deniedByUser:         'Denied by user.',
    deniedByTimeout:      'Denied: no answer within {s} s. Nobody was at the keyboard, so the confirmation expired — this is not a refusal. Do not retry or ask again in this turn: postpone that step, carry on with everything the rest of the turn allows, leave scratch files where they are, and name what is left at the end.',
    dangerCmdTitle:       'Potentially destructive command',
    dangerAllowOnce:      'Allow once',
    dangerDeny:           'Deny',
    dangerBlocked:        'Blocked: command flagged as potentially destructive and the user declined to approve it. Do NOT retry the same command. Explain to the user what you intended and ask whether to proceed, or propose a safer alternative.',
    dangerBlockedTimeout: 'Blocked: no answer within {s} s, so the command was not run. Nobody was at the keyboard; the confirmation expired rather than being refused. Do not retry or ask again in this turn: postpone the destructive step, carry on with the rest, leave scratch files where they are, and name what is left at the end.',
    blockedOutsideWs:     'Blocked: path is outside the workspace and was not approved.',
    pathOutsideWsConfirm: 'Deep Copilot wants to access a path outside the workspace:',
    deniedReadonly:       'Denied: Read-Only mode is active.',
    writeFileLabel:       'Write file: ',
    runCmdLabel:          'Run: ',
    createSkillLabel:     'Create skill: ',
    sessionUntitled:      'Untitled',

    // ── Error cards ───────────────────────────────────────────────────────
    errTitle:      'Request failed',
    errTitle401:   'Invalid or expired API Key',
    errTip401:     'Click the 🔑 button and enter your API key again. Make sure the key has not expired or been disabled.',
    errTitle402:   'Insufficient account balance',
    errTip402:     'Top up your account and try again.',
    errTitle429:   'Rate limit exceeded',
    errTip429:     'You have hit the provider rate limit. Wait a few seconds and click Retry.',
    errTitle400:   'Bad request',
    errTip400:     'The context may be too long or the message format may be invalid. Try clearing the session (Ctrl+K) and retrying.',
    errTitle5xx:   'Service error',
    errTip5xx:     'Server returned {code}. This is usually a temporary issue — retry in a few seconds.',
    // Compaction is the one place where a failure must not degrade anything: the history is the
    // product, so the turn stops and the messages stay exactly as they were.
    errCompactTitle: 'Compaction failed',
    errCompactTip:   'The summariser returned no checkpoint, so the turn stopped before anything was dropped — the history is intact. Check the account and the model, then retry.',
    errNetwork:    'Network connection failed',
    errTipNetwork: 'Cannot reach the API. Check your network, proxy, or firewall settings.',
    errAborted:    'Generation stopped',
    errTipAborted: 'Generation was interrupted by the user.',

    // ── Webview (chat panel) ──────────────────────────────────────────────
    wvWelcomeSub:        'Open, fair, and accessible AI productivity for all',
    wvWelcomeHint:       'Type a message and press Enter to send',
    wvSessions:          'Sessions',
    wvWorkspace:         'Workspace',
    wvWorkspaceTitle:    'Show only current workspace sessions',
    wvAll:               'All',
    wvSearchPlaceholder: 'Search sessions...',
    wvNewSession:        'New Session',
    wvNoSessions:        'No sessions',
    wvThinking:          '● ● ● Thinking...',
    wvInputPlaceholder:  'Describe what you want to build',
    wvSend:              'Send',
    wvSettings:          'Settings',
    wvPeakHours:         'Peak hours',
    wvOffPeakHours:      'Off-peak hours ({0} discount)',
    wvWindowLeft:        '{0} left',
    wvSwitchModel:       'Switch model',
    wvApprovalMode:      'Approval Mode',
    wvInteractionMode:   'Interaction Mode',
    wvFastThinking:      'Fast thinking — fold reasoning sections while a turn runs',
    wvNotifyTurnEnd:     'Desktop notifications (turn finished, confirmation needed) — toasts when the VS Code window is minimised, a sound whenever a turn ends unfocused',
    wvBalanceRefresh:    'Click to refresh',
    wvBalanceInit:       '💰 Checking...',

    // Pending-edits panel (review agent-authored writes before keep/discard)
    wvPendingEditsTitle:      'Pending edits',
    wvPendingEditsKeep:       'Keep',
    wvPendingEditsKeepAll:    'Keep all',
    wvPendingEditsDiscard:    'Discard',
    wvPendingEditsDiscardAll: 'Discard all',
    wvPendingEditsNew:        'new',
    wvPendingEditsDeleted:    'deleted',
    wvPendingEditsBinary:     'binary',

    // Sidebar launcher hint page — shown in the left activity-bar view.
    sidebarHintLead:     'For the best experience, open Deep Copilot as an editor tab',
    sidebarHintBenefit1: 'Larger, dedicated chat area',
    sidebarHintBenefit2: 'Left activity bar free for Explorer, Git & more',
    sidebarHintButton:   'Open now',
    sidebarHintFooter:   '⊙ Or click Deep Copilot in the status bar below',

    // ── In-flight status lines ────────────────────────────────────────────
    // The bracketed `[Note: ...]` prefix is a stable marker token the LLM is
    // instructed (via tools/schema.js) to detect; keep it identical verbatim.
    shellNoOutput:          '[Note: no output for last {sec}s]',
    shellSilentTimeout:     '[Note: process was silent for last {sec}s before timeout — likely hung (e.g. port in use, waiting for input, blocked on external resource). Do NOT retry blindly; report the situation to the user.]',
    statusAutoResumed:      '🔔 Auto-resumed ({trigger})',
    statusCompacting:       '🗜 Compacting history…',
    statusEmergencyCompact: '⚠️ Context near limit — emergency compaction applied…',
    statusNuclearCompact:   '🔥 Nuclear compaction applied ({before}K→{after}K tokens)…',
    statusSuspended:        '💤 Suspended: {reason} ({count} watcher(s) armed)',

    // ── Compaction notices posted into the transcript ─────────────────────
    // Two different events wear the same card: history replaced by a checkpoint, and
    // tool output shortened in place. The dropped-message count tells them apart, and
    // promising a summary that was never written is worse than saying nothing.
    noticeCompactedTitle: 'History compacted — {range}',
    compactUnavailable:   'Compaction unavailable — history kept as it is',
    noticeCompactedBody:  'Older turns were replaced by a summary of themselves; it is kept as a card in the session panel.',
    noticeTrimmedTitle:   'Tool output trimmed — {range}',
    noticeTrimmedBody:    'Oversized tool results were shortened; the conversation itself is unchanged.',

    // ── Session archive → Markdown export (issue #165) ────────────────────
    archiveSaved:         'Session archived to {path}',
    archiveFailed:        'Deep Copilot: failed to archive session — {msg}',
    archiveOpenFile:      'Open File',
    archiveRevealInOS:    'Reveal in Explorer',
    archiveSaveLabel:     'Save Archive',
    archivePickWorkspace: 'Pick a workspace folder to save the archive into',
    archiveErrEscape:     'Refused to write archive: resolved path is outside the workspace.',
    archiveOpenFailed:    'Could not open the archived file — {msg}',
    archiveRoleUser:      'User',
    archiveRoleAssistant: 'Assistant',
    archiveThoughtsLabel: 'Reasoning',

    // ── Discussions between sessions ──────────────────────────────────────
    discussNoSession:     'No active session to discuss from',
    discussRunning:       'A discussion is already running — press Stop first',
    discussNoPeers:       'No other sessions in this folder',
    discussNeedTwo:       'A discussion needs two different sessions',
    discussNotFound:      'Session "{name}" not found in this folder',
    discussBusy:          'The session is still working — wait for its turn to finish',
    discussPeerGone:      'That session no longer exists',
    cwdMissing:           'cwd does not exist — {p}',
    cwdNotDir:            'cwd is not a directory — {p}',
    cwdOutside:           'Refused: cwd is outside the workspace — {p}',
    cwdNotAccessible:     'cwd is not accessible — {p}',
};

function t(key) {
    return STRINGS[key] != null ? STRINGS[key] : key;
}

// Formatted variant of t() — substitutes {placeholder} tokens with values
// from params. Use for strings that need runtime values interpolated.
function tf(key, params) {
    let s = t(key);
    if (params) {
        for (const k of Object.keys(params)) {
            s = s.split('{' + k + '}').join(String(params[k]));
        }
    }
    return s;
}

module.exports = { t, tf };
