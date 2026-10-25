// Renders the summary card exactly as media/chat.js does, against a minimal DOM
// stub, to check both branches: with a body and without one.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../media/chat.js'), 'utf8');
const from = src.indexOf('var card = document.createElement("div");', src.indexOf('else if (mm.role === "summary")'));
const to   = src.indexOf('msgs.insertBefore(card, thk); else msgs.appendChild(card);', from) + 'msgs.insertBefore(card, thk); else msgs.appendChild(card);'.length;
if (from < 0 || to < 0) throw new Error('summary card block not found');

const code = src.slice(from, to);

const mkEl = (tag) => ({
    tag, className: '', innerHTML: '', children: [],
    appendChild(c) { this.children.push(c); },
    insertBefore(c) { this.children.push(c); },
    insertAdjacentHTML(_pos, html) { this.innerHTML += html; },
    querySelector(sel) {
        if (!this._q) this._q = {};
        return (this._q[sel] = this._q[sel] || { innerHTML: '' });
    },
});

const documentStub = { createElement: (tag) => mkEl(tag) };
const run = (text, compacted) => new Function(
    'document', 'msgs', 'thk', 'renderMd', 'mm',
    code + '\nreturn card;',
)(documentStub, mkEl('div'), null, (md) => '<md>' + md + '</md>', { text, compacted });

const withBody = run('key events here', 7);
console.log('with body    : title =', JSON.stringify(withBody.innerHTML));
console.log('               body  =', JSON.stringify(withBody.querySelector('.sys-notice-body').innerHTML));

const withoutBody = run('', 3);
console.log('without body : title =', JSON.stringify(withoutBody.innerHTML));
console.log('               body  =', JSON.stringify(withoutBody.querySelector('.sys-notice-body').innerHTML));
