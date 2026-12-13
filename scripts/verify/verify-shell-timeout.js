// Stand: what the model reads when a shell command outlives its timeout, and the guard that stops
// it from starting the same command twice. Pure functions lifted out of shell.js — no VS Code host
// needed, and no process is started here.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/tools/shell.js'), 'utf8');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}

function slice(startMarker, endMarker) {
    const a = src.indexOf(startMarker);
    if (a < 0) throw new Error('not found: ' + startMarker);
    const b = src.indexOf(endMarker, a);
    if (b < 0) throw new Error('end not found for: ' + startMarker);
    return src.slice(a, b);
}

eval(slice('function _fmtDur(', '/** What the model reads when a silent command'));
eval(slice('function _timeoutTextSilent(', '/** What the model reads when a visible terminal'));
eval(slice('function _timeoutTextTerminal(', 'function _isAlive('));
eval(slice('function _normCmd(', '\n// ─── Detached runs'));
eval(slice('function _runKeyOf(', 'function _isAlive('));
eval(slice('function findDuplicateRun(', '\n/**\n * Execute `command` inside'));

/* ── 1. Durations never round down to a meaningless zero ────────────────────────────────── */
{
    ok('sub-minute timeout reads in seconds', _fmtDur(30000) === '30s', _fmtDur(30000));
    ok('a minute reads as a minute', _fmtDur(60000) === '1 min', _fmtDur(60000));
    ok('two minutes reads correctly', _fmtDur(120000) === '2 min', _fmtDur(120000));
    ok('a short timeout still has a value', _fmtDur(1500) === '2s', _fmtDur(1500));
}

/* ── 2. The timeout message says what actually happened ─────────────────────────────────── */
{
    const t = _timeoutTextSilent({ timeoutMs: 30000, pid: 4242, silentSec: 8 });
    ok('it says the process was not killed', /was NOT killed/.test(t), t);
    ok('it names the pid', t.includes('4242'), t);
    ok('it says the output is gone', /no longer captures its output/.test(t), t);
    ok('it forbids a second run', /Do not run the same command again/.test(t), t);
    ok('it says how to stop it', t.includes('taskkill /PID 4242') && t.includes('kill 4242'), t);
    ok('it points at run_shell_bg', /run_shell_bg/.test(t), t);
    ok('no "0 min" bug', !/\b0 min\b/.test(t), t);
}

/* ── 3. The visible-terminal variant points at read_terminal ────────────────────────────── */
{
    const t = _timeoutTextTerminal({ jobId: 'deepseek-job-3', timeoutMs: 30000 });
    ok('it names the terminal', t.includes('deepseek-job-3'), t);
    ok('it says the process was not killed', /was NOT killed/.test(t), t);
    ok('it points at read_terminal', /read_terminal/.test(t), t);
    ok('it forbids a second run', /do not start it again/.test(t), t);
}

/* ── 4. A live detached command is refused, a dead one is forgotten ─────────────────────── */
{
    const map = new Map();
    const wsA = 'C:/ws/a';
    const wsB = 'C:/ws/b';
    map.set(_runKeyOf('  npm   run build ', wsA), { pid: 111, at: Date.now() });

    const live = findDuplicateRun(map, _runKeyOf('npm run build', wsA), () => true);
    ok('a live duplicate is found', !!live && live.pid === 111, JSON.stringify(live));
    ok('whitespace does not hide a duplicate', !!findDuplicateRun(map, _runKeyOf('npm   run   build', wsA), () => true));
    ok('the same command in another cwd is a different job',
        findDuplicateRun(map, _runKeyOf('npm run build', wsB), () => true) === null);

    const dead = findDuplicateRun(map, _runKeyOf('npm run build', wsA), () => false);
    ok('a dead pid is not a duplicate', dead === null, JSON.stringify(dead));
    ok('a dead pid is dropped from the map', map.size === 0, String(map.size));

    ok('an unrelated command is not a duplicate', findDuplicateRun(map, _runKeyOf('npm test', wsA), () => true) === null);
    ok('an empty map answers null', findDuplicateRun(new Map(), _runKeyOf('npm test', wsA), () => true) === null);
}

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
