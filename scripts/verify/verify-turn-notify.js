// Stand: OS toast when a turn ends in a background VS Code window. The setting gates it, the
// webview carries the bell toggle next to Fast thinking, agent-loop only fires it when the
// window is unfocused and the turn really finished (not aborted, not a watcher yield, not a
// discarded run), and the PowerShell toast script is safe to build from arbitrary user text.
const fs = require('fs');
const path = require('path');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}

const root = path.join(__dirname, '../..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

/* 1. Setting in package.json. */
const pkg = JSON.parse(read('package.json'));
const prop = pkg.contributes.configuration.properties['deepseekAgent.notifyOnTurnEnd'];
ok('notifyOnTurnEnd is a boolean setting, default on', prop && prop.type === 'boolean' && prop.default === true);

/* 2. notify-os: pure module, safe script, no shell. */
let mod = null;
try { mod = require(path.join(root, 'src/chat/notify-os.js')); } catch { }
ok('notify-os loads without vscode', !!(mod && mod.buildToastScript && mod.notifyOs && mod.xmlEscape));

if (mod) {
    const script = mod.buildToastScript('A & <b> "q"', "it's done <script>");
    ok('toast XML escapes markup', script.includes('&amp;') && script.includes('&lt;b&gt;') && script.includes('&#39;s done') && !script.includes('<script>'), script);
    ok('toast script uses WinRT ToastNotificationManager', /ToastNotificationManager, Windows\.UI\.Notifications/.test(script) && /ToastGeneric/.test(script) && /CreateToastNotifier/.test(script));
    ok('PowerShell AppId is the toast source', script.includes('WindowsPowerShell\\v1.0\\powershell.exe') || script.includes('WindowsPowerShell\\\\v1.0\\\\powershell.exe'));
    ok('xmlEscape kills newlines (single-line toast body)', !mod.xmlEscape('a\r\nb').includes('\n'));
    const loud = mod.buildToastScript('T', 'B', { long: true, activate: 'vscode://file/c:/work' });
    ok('a confirmation toast can stay long, sound a reminder and open a URI on click',
        loud.includes('duration="long"') && loud.includes('ms-winsoundevent:Notification.Reminder')
        && loud.includes('activationType="protocol"') && loud.includes('launch="vscode://file/c:/work"'), loud);
    ok('an activate value without a scheme is ignored',
        !mod.buildToastScript('T', 'B', { activate: 'not a uri' }).includes('activationType'));
    ok('clickTarget builds a vscode://file URI from the workspace path',
        typeof mod.clickTarget === 'function'
        && mod.clickTarget('vscode', 'D:\\Work\\x y') === 'vscode://file/D:/Work/x%20y'
        && mod.clickTarget('vscode', '') === 'vscode://' && mod.clickTarget('', 'x') === '');
}

const os = read('src/chat/notify-os.js');
ok('non-Windows bails out', os.includes("process.platform !== 'win32'"));
ok('toast script goes to a temp .ps1 with a UTF-8 BOM and runs with -File',
    os.includes("'\\ufeff'") && os.includes("'-File'") && os.includes("SCRIPT_PREFIX"));
ok('spawn is argument-based, hidden, no shell', /spawn\('powershell\.exe'/.test(os) && os.includes('windowsHide: true') && !/shell\s*:/.test(os));
ok('a refused spawn is retried and finally logged, temp file removed',
    os.includes("child.on('error'") && os.includes('ATTEMPTS') && os.includes('NOTIFY_OS_FAILED') && os.includes('unlinkSync'));

/* 3. agent-loop fires it only in the right moments. */
const loop = read('src/chat/agent-loop.js');
ok('turn-end hook reads the setting and the focus state',
    loop.includes("ncfg.get('notifyOnTurnEnd') !== false") && loop.includes('vscode.window.state') && loop.includes('focused === false'));
ok('skips abort / yield / discarded turns',
    loop.includes('!wasAborted && !yielded && !run.discarded') && loop.includes('yielded = true;') && loop.includes('turnFailed = true;'));
ok('turn-end toast is titled turn-end notification and ends with done/failed',
    loop.includes("'Deep Copilot — turn-end notification'") && loop.includes("turnFailed ? 'failed' : 'done'"));
ok('turn toast names the session and turn number, not the prompt',
    loop.includes('sessTitle') && loop.includes('turn #${turnNo}') && !loop.includes("String((r && r.user) || '')"));
ok('hook is guarded against throwing', loop.includes("require('./notify-os')") && loop.includes('catch { /* a notification must never fail a turn */ }'));

/* 4. provider wires the toggle both ways. */
const prov = read('src/chat/provider.js');
ok('ready pushes the setting to the webview', prov.includes('notifyOnTurnEnd: cfg.get(\'notifyOnTurnEnd\') !== false'));
ok('webview toggle persists to settings', prov.includes("case 'setNotifyOnTurnEnd'") && prov.includes("cfg.update('notifyOnTurnEnd', !!msg.value"));

/* 5. webview bell button next to Fast thinking. */
const html = read('src/webview/html.js');
const chat = read('media/chat.js');
const css = read('media/chat.css');
const strings = read('src/utils/strings.js');
const codicon = read('media/codicon.css');
ok('composer carries the bell button', html.includes('id="notifyBtn"') && html.includes('ui.notifyTurnEnd') && strings.includes('wvNotifyTurnEnd'));
ok('button sits after Fast thinking', html.indexOf('id="notifyBtn"') > html.indexOf('id="fastThinkingBtn"'));
ok('both bell icons exist in the font', /\.codicon-bell:before/.test(codicon) && /\.codicon-bell-slash:before/.test(codicon));
ok('webview toggles the setting and swaps the icon',
    chat.includes('setNotifyOnTurnEnd') && chat.includes('setNotifyUI(m.notifyOnTurnEnd)') && chat.includes('codicon-bell-slash'));
ok('button styled like its neighbours', css.includes('#composer-bar #notifyBtn.active'));

/* 6. A waiting confirmation mirrors to a toast too (same bell toggle, same focus guard). */
if (mod) ok('notify-os keeps the notifyTurnEnd alias', typeof mod.notifyTurnEnd === 'function');
if (mod) ok('notify-os spawns no sound processes anymore',
    typeof mod.playWarnSound === 'undefined' && typeof mod.playTurnSound === 'undefined');
const exec = read('src/chat/tool-executor.js');
const loopSrc = read('src/chat/agent-loop.js');
ok('a destructive confirmation posts the warning sound to the chat webview',
    exec.includes('danger: true') && exec.includes('if (danger)')
    && exec.includes("type: 'playSound', kind: 'warn'")
    && !exec.includes("title === t('dangerCmdTitle')")
    && !/playSound[\s\S]{0,80}focused/.test(exec)
    && !os.includes('System.Media.SoundPlayer') && !os.includes('[console]::Beep'));
ok('three wav files are played by the webview, unlocked by the first gesture',
    fs.existsSync(path.join(root, 'media/sounds/notify-done.wav'))
    && fs.existsSync(path.join(root, 'media/sounds/notify-failed.wav'))
    && fs.existsSync(path.join(root, 'media/sounds/notify-warn.wav'))
    && chat.includes('new Audio(') && chat.includes('function playSound')
    && chat.includes('pointerdown') && chat.includes('keydown')
    && html.includes('media-src ${webview.cspSource}')
    && html.includes('data-snd-done') && html.includes('data-snd-warn') && html.includes('data-snd-failed'));
ok('a refused play() is logged and flips the webview back to re-prime on the next gesture',
    chat.includes('_needPrime') && chat.includes('NotAllowedError') && chat.includes('onSoundGesture')
    && prov.includes("case 'soundFailed'") && prov.includes('SOUND_FAILED'));
ok('a turn end always sounds when unfocused; a minimised window also gets the toast',
    loopSrc.includes("type: 'playSound', kind: turnFailed ? 'failed' : 'done'")
    && loopSrc.indexOf("type: 'playSound'") < loopSrc.indexOf('if (isViewHidden())')
    && loopSrc.includes('turnsBefore') && loopSrc.includes('turnNo = turnsBefore + 1')
    && exec.includes('focused === false && isViewHidden()')
    && prov.includes("case 'viewVisibility'") && prov.includes('setViewHidden')
    && prov.includes('setViewHidden(false)')
    && read('media/chat.js').includes('visibilitychange')
    && read('media/chat.js').includes('type:"viewVisibility"'));
ok('confirmation toasts name the session and turn, never the command or path',
    exec.includes('want exec potentially destructive command')
    && exec.includes("'want confirmation'")
    && exec.includes('${sessTitle} — turn #${turnNo}')
    && exec.includes('this._sessionInfo(sid)')
    && prov.includes('sessionInfo: (sid)')
    && !exec.includes('Potentially destructive command — open VS Code'));
ok('a confirmation mirrors to a toast when the window is unfocused',
    exec.includes("'Deep Copilot — confirmation needed'") && exec.includes('notifyOs({')
    && exec.includes('focused === false') && exec.includes('notifyOnTurnEnd'));
ok('the bell tooltip mentions confirmations', strings.includes('confirmation needed'));
ok('both toasts take their click target from clickTarget() with the workspace folder',
    loopSrc.includes('clickTarget(vscode.env && vscode.env.uriScheme')
    && exec.includes('clickTarget(vscode.env && vscode.env.uriScheme')
    && exec.includes('long: true'));
ok('the toast click opens VS Code\'s own vscode://file URI — no marker file',
    os.includes('function clickTarget') && os.includes("'://file/'")
    && !os.includes('deepcopilot://') && !os.includes('focus-protocol.ok'));
const clickProp = JSON.parse(read('package.json')).contributes.configuration.properties['deepseekAgent.toastClickFocus'];
ok('the click is gated by the deepseekAgent.toastClickFocus setting',
    !!(clickProp && clickProp.type === 'boolean' && clickProp.default === true)
    && loopSrc.includes("ncfg.get('toastClickFocus') !== false")
    && exec.includes("ncfg.get('toastClickFocus') !== false"));
ok('the extension never invokes the registry editor (corporate rule)',
    !os.includes('execFileSync') && !/['"]reg['"]/.test(os) && !os.includes('HKCU')
    && !os.includes('HKCR') && !os.includes('ensureFocusProtocol') && !os.includes('protocolRegistered'));

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
