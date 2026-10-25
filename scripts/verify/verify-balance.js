// Balance pill on the three fetchBalance outcomes, plus the "unsupported" paths
// of fetchBalance itself (no network involved).
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(ROOT, 'scripts', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

// ── webview side ──────────────────────────────────────────────────────────────
const src = fs.readFileSync(path.join(ROOT, 'media/chat.js'), 'utf8');
const blk = src.slice(src.indexOf('  /* ─── Account balance display'), src.indexOf('  if (ftBalance){'));
if (!blk) throw new Error('balance block not found');

const el = { style: {}, textContent: '', title: '', classes: new Set(),
    set className(v) { this.classes = new Set(String(v).split(/\s+/).filter(Boolean)); },
    get className() { return [...this.classes].join(' '); },
    classList: {
        add: (c) => el.classes.add(c),
        remove: (c) => el.classes.delete(c),
    },
    dataset: { refresh: 'Click to refresh' } };
const api = new Function('document', 'fmtCny', blk + '\n return { updateBalance };')(
    { getElementById: () => el }, (n) => '¥' + Number(n).toFixed(2));

const show = (label) => console.log(label.padEnd(34),
    '| visibility:', JSON.stringify(el.style.display || 'visible'),
    '| text:', JSON.stringify(el.textContent),
    '| classes:', el.className || '(none)');

api.updateBalance({ available: true, balance_cny: 12.5, topped_up_cny: 20, granted_cny: 0 });
show('success ->');

api.updateBalance({ error: 'balance request failed: ECONNRESET' });
show('error after success ->');
console.log('   title:', JSON.stringify(el.title));

api.updateBalance({ unsupported: true });
show('unsupported ->');

api.updateBalance({ error: 'balance request failed: ECONNRESET' });
show('error with nothing kept ->');

api.updateBalance({ available: false });
show('account unavailable ->');

// A successful refresh must clear the stale marking again.
api.updateBalance({ available: true, balance_cny: 7.25, topped_up_cny: 10, granted_cny: 0 });
show('recovered ->');

// ── extension side: outcomes that mean "cannot report a balance" ──────────────
const client = require(path.join(ROOT, 'src/api/openai-client'));
(async () => {
    console.log('fetchBalance exported:', typeof client.fetchBalance === 'function');
    const f = client.fetchBalance;
    console.log('no endpoint   ->', await f({ apiKey: 'k', baseUrl: 'https://x', balanceEndpoint: '' }));
    console.log('no baseUrl    ->', await f({ apiKey: 'k', baseUrl: '', balanceEndpoint: '/user/balance' }));
    console.log('unusable URL  ->', await f({ apiKey: 'k', baseUrl: 'https://x', balanceEndpoint: 'http://[' }));
})();
