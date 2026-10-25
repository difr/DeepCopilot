// Window bounds for DeepSeek's off-peak policy (peak: Mon-Fri 09-12, 14-18 CST).
const path = require('path');

// pricing.js -> providers -> logger does `require('vscode')`; reuse the repo stub.
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const PROVIDER_DIR = path.join(__dirname, '..', '..', 'src', 'providers');
const { initRegistry } = require(path.join(__dirname, '..', '..', 'src', 'providers'));
// Eager init looks at __dirname/providers (the bundled layout); point it at source.
initRegistry([PROVIDER_DIR]);

const { getPricingMode } = require(path.join(__dirname, '..', '..', 'src', 'pricing'));

const MODEL = 'deepseek-v4-pro';
const CST = { timeZone: 'Asia/Shanghai', hour12: false, month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' };
const fmt = (ms) => new Date(ms).toLocaleString('en-US', CST);

const show = (label, iso) => {
    const at = Date.parse(iso);
    const m = getPricingMode(MODEL, at);
    if (!m || !m.window) { console.log(label.padEnd(22), '-> no window'); return; }
    const startMs = at - (m.window - m.windowLeft) * 60000;
    const endMs   = at + m.windowLeft * 60000;
    console.log(label.padEnd(22),
        '| off_peak:', String(m.off_peak).padEnd(5),
        '| window:', fmt(startMs).padEnd(17), '->', fmt(endMs).padEnd(17),
        '| left', (m.windowLeft / 60).toFixed(2) + 'h of', (m.window / 60).toFixed(2) + 'h',
        '| fill', Math.round(100 * m.windowLeft / m.window) + '%');
};

show('Mon 10:00 CST (peak)',   '2026-09-14T02:00:00Z');  // inside 09-12
show('Mon 11:30 CST (peak)',   '2026-09-14T03:30:00Z');
show('Mon 13:00 CST (lunch)',  '2026-09-14T05:00:00Z');  // 12-14 gap
show('Mon 17:00 CST (peak)',   '2026-09-14T09:00:00Z');  // inside 14-18
show('Mon 19:00 CST (eve)',    '2026-09-14T11:00:00Z');  // after 18:00
show('Fri 20:00 CST (w-eve)',  '2026-09-18T12:00:00Z');  // until Monday 09:00
show('Sun 12:00 CST (w-eve)',  '2026-09-20T04:00:00Z');
