// Desktop toast (a finished turn, a waiting confirmation). VS Code's own notifications stay
// inside the app; a real OS notification needs the WinRT ToastNotificationManager, reached
// through Windows PowerShell (bundled with every Windows: no packages, no app registration).
// The toast XML rides in a temporary .ps1 file (UTF-8 with BOM, so PowerShell 5.1 reads
// Cyrillic titles right) — a long base64 `-EncodedCommand` plus a hidden window is the classic
// malware shape and Kaspersky/Defender occasionally refuse that spawn with EPERM, so failures
// are retried and finally logged instead of disappearing.
'use strict';

const { spawn } = require('child_process');
const fs   = require('fs');
const os   = require('os');
const path = require('path');

// PowerShell's own AppUserModelID: toasts shown with it are attributed to "Windows PowerShell".
const APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe';
const SCRIPT_PREFIX = 'deep-copilot-toast-';
const ATTEMPTS = 3;

function xmlEscape(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/[\r\n]+/g, ' ');
}

function buildToastScript(title, body, opts = {}) {
    /* Click behaviour: a protocol-activated toast opens `launch` — the extension passes a
       `vscode://file/<workspace>` URI when the scheme is registered, so the click brings the
       window showing that folder back to the front. Confirmation toasts stay long and sound a
       reminder so they are not missed during the 30 s decision window. */
    const activate = (typeof opts.activate === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(opts.activate))
        ? ' activationType="protocol" launch="' + xmlEscape(opts.activate) + '"'
        : '';
    const duration = opts.long ? ' duration="long"' : '';
    const audio = opts.long ? '<audio src="ms-winsoundevent:Notification.Reminder"/>' : '';
    const xml = '<toast' + duration + activate + '><visual><binding template="ToastGeneric">'
        + '<text>' + xmlEscape(title) + '</text>'
        + '<text>' + xmlEscape(body) + '</text>'
        + '</binding></visual>' + audio + '</toast>';
    return [
        '$ErrorActionPreference = "Stop"',
        '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
        '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
        "$xml.LoadXml('" + xml + "')",
        '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('" + APP_ID + "').Show($toast)",
    ].join('\n');
}

/* A failed spawn must be visible somewhere: the log file is where "почему тост не пришёл"
   gets answered. Logger pulls in vscode, so it is required lazily and never allowed to throw. */
function _fail(reason) {
    try { require('../logger').Logger.info('NOTIFY_OS_FAILED', { reason: String(reason || '').slice(0, 200) }); } catch {}
}

function _cleanupStale() {
    try {
        const dir = os.tmpdir();
        const now = Date.now();
        for (const f of fs.readdirSync(dir)) {
            if (!f.startsWith(SCRIPT_PREFIX) || !f.endsWith('.ps1')) continue;
            const p = path.join(dir, f);
            try { if (now - fs.statSync(p).mtimeMs > 60000) fs.unlinkSync(p); } catch {}
        }
    } catch {}
}

/* Clicking a toast brings VS Code to the front through VS Code's own `vscode://` protocol:
   the toast opens `vscode://file/<workspace folder>` and the running VS Code focuses the window
   that already shows that folder. Whether the click is attached at all is the
   `deepseekAgent.toastClickFocus` setting (default on); a portable VS Code needs the protocol
   registered once by hand (see README). The extension never touches the registry itself. */
function clickTarget(scheme, fsPath) {
    if (!scheme) return '';
    if (!fsPath) return scheme + '://';
    const p = String(fsPath).replace(/\\/g, '/')
        .replace(/%/g, '%25').replace(/ /g, '%20').replace(/#/g, '%23').replace(/\?/g, '%3F');
    return scheme + '://file/' + p;
}

/** Fire-and-forget OS toast; returns true when a PowerShell toast script was launched. */
function notifyOs({ title, body, activate, long } = {}) {
    if (process.platform !== 'win32') return false;
    const file = path.join(os.tmpdir(), SCRIPT_PREFIX + process.pid + '-' + Date.now() + '.ps1');
    let launched = false;
    const drop = () => { try { fs.unlinkSync(file); } catch {} };
    try {
        _cleanupStale();
        /* The BOM makes PowerShell 5.1 read the file as UTF-8, not as the ANSI code page. */
        fs.writeFileSync(file, '\ufeff' + buildToastScript(title || 'Deep Copilot', body || '', { activate, long }), 'utf8');
        let settled = false;
        const attempt = (n) => {
            if (settled) return;
            let child;
            try {
                child = spawn('powershell.exe',
                    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
                    { windowsHide: true, stdio: 'ignore' });
            } catch (e) {
                if (n < ATTEMPTS) { setTimeout(() => attempt(n + 1), 180 * n); return; }
                settled = true; _fail(e); drop(); return;
            }
            launched = true;
            child.on('error', (e) => {
                if (n < ATTEMPTS) {
                    launched = false;
                    setTimeout(() => attempt(n + 1), 180 * n);
                    return;
                }
                settled = true; _fail(e && e.code || e); drop();
            });
            child.on('exit', (code) => {
                if (!settled) {
                    settled = true;
                    if (code !== 0 && code !== null) _fail('powershell exit ' + code);
                }
                drop();
            });
            child.unref();
        };
        attempt(1);
        return true;
    } catch (e) {
        _fail(e);
        drop();
        return launched;
    }
}

module.exports = { notifyOs, notifyTurnEnd: notifyOs, buildToastScript, xmlEscape, clickTarget, APP_ID };
