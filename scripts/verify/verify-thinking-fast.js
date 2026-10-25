// Renders the thinking chip against a DOM stub, for both modes, plus the
// mid-turn fold and the buffered-text flush on expand.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../media/chat.js'), 'utf8');
const blkVars = src.slice(src.indexOf('  /* ── Fast thinking: keep reasoning sections folded'), src.indexOf('  function setFastThinkingUI(on){'));
const blkUi   = src.slice(src.indexOf('  function setFastThinkingUI(on){'), src.indexOf('  function openModeDrop(){'));
const blkChip = src.slice(src.indexOf('  function makeThinkChip() {'), src.indexOf('  /* Group the trailing run of consecutive tool elements'));
if (!blkVars || !blkUi || !blkChip) throw new Error('thinking blocks not found');

const make = new Function('document', blkVars + blkUi + 'function ensureBubble(){}\n' + blkChip + `
    var curBubble = null, curThk = null, curThkHead = null;
    return {
        setFastThinkingUI, makeThinkChip, collapseThk,
        setBubble: (b) => { curBubble = b; curThk = null; curThkHead = null; },
        chip: () => ({ head: curThkHead, body: curThk }),
        buffer: (t) => { _thkBuf += t; },
    };`);

const mkEl = (tag) => ({
    tag, className: '', innerHTML: '', textContent: '', style: {}, children: [], dataset: {},
    appendChild(c) { this.children.push(c); },
    addEventListener(ev, fn) { this._click = fn; },
    querySelector(sel) { if (!this._q) this._q = {}; return (this._q[sel] = this._q[sel] || mkEl('span')); },
});

const flow = mkEl('div');
const bubble = { querySelector: (sel) => (sel === '.flow' ? flow : null) };
const api = make({ createElement: (tag) => mkEl(tag), getElementById: () => null });

// 1. Fast mode: chip is folded and its header is visible right away.
api.setFastThinkingUI(true);
api.setBubble(bubble);
api.makeThinkChip();
let chip = api.chip();
console.log('fast on  -> body:', chip.body.style.display, '| head:', chip.head.style.display,
    '| chevron right-pointing:', chip.head.innerHTML.includes('\u25b8'));

// 2. Normal mode: expanded header hidden until the first token, body open.
api.setFastThinkingUI(false);
api.setBubble(bubble);
api.makeThinkChip();
chip = api.chip();
console.log('fast off -> body:', chip.body.style.display, '| head:', chip.head.style.display,
    '| chevron down-pointing:', chip.head.innerHTML.includes('\u25be'));

// 3. Enabling it mid-turn folds the section that is streaming now.
api.setBubble(bubble);
api.makeThinkChip();
chip = api.chip();
api.buffer('reasoning text');
api.setFastThinkingUI(true);
console.log('mid-turn -> body:', chip.body.style.display, '| head:', chip.head.style.display);

// 4. Expanding in fast mode flushes the buffered text into the DOM.
chip.head._click();
console.log('expand   -> body:', chip.body.style.display, '| text:', JSON.stringify(chip.body.textContent));

// 5. Switching fast mode on mid-stream must not lose text already on screen:
//    the buffer holds only the tail, so the flush has to append.
api.setFastThinkingUI(false);
api.setBubble(bubble);
api.makeThinkChip();
chip = api.chip();
chip.body.textContent = 'start ';
api.setFastThinkingUI(true);
api.buffer('tail');
chip.head._click();
console.log('mid-stream fold -> text:', JSON.stringify(chip.body.textContent), '(expect "start tail")');
