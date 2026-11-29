// The `<handoff>` block is a service marker in a discussion reply, not HTML. The extension
// intercepts it, puts the summary into the discussion panel, and never shows the tags themselves.
//
//   <handoff to="session-b" subject="postList">
//   - checked: ...
//   - open: ...
//   </handoff>
//
// Same gating idea as `<ask>`: the tags are held back from the stream so they never flash as
// text, and a marker split across two deltas is still recognised.
'use strict';

const OPEN = '<handoff';
const CLOSE = '</handoff>';

// A summary longer than this is an answer, not a hand-off.
const MAX_HANDOFF_CHARS = 6000;

// CommonMark: a fence may be indented up to three spaces, and both ``` and ~~~ open one.
const FENCE_RE = /^ {0,3}(?:```|~~~)/gm;

function _fenceCount(s) {
    const m = String(s || '').match(FENCE_RE);
    return m ? m.length : 0;
}

/**
 * True when the marker at `idx` sits inside a fenced code block.
 * `inFence` carries the balance of everything already released: a fence opened in an earlier
 * delta is not in this buffer, and recomputing from the remainder alone made a fenced example
 * look like a real block.
 */
function _inCodeFence(buf, idx, inFence) {
    return ((inFence ? 1 : 0) + _fenceCount(buf.slice(0, idx))) % 2 === 1;
}

/**
 * The marker only counts at the start of a line — an inline mention is text to read.
 * `lineStart` says whether the buffer itself begins a line: `idx === 0` alone means only that the
 * marker is first in this chunk, and a chunk can start mid-line right after released text.
 */
function _findOpen(buf, inFence, lineStart) {
    let from = 0;
    for (;;) {
        const idx = buf.indexOf(OPEN, from);
        if (idx < 0) return -1;
        const atLineStart = idx === 0 ? !!lineStart : buf[idx - 1] === '\n';
        const next = buf[idx + OPEN.length];
        const isTag = next === '>' || next === ' ' || next === '\t' || next === '\r' || next === '\n' || next === undefined;
        if (atLineStart && isTag && !_inCodeFence(buf, idx, inFence)) return idx;
        from = idx + 1;
    }
}

/** True while the start of a line could still become a fence or a marker. */
function _canStartBlock(line) {
    if (line === '') return true;
    if (OPEN.startsWith(line)) return true;
    return /^ {0,3}(?:`{0,3}|~{0,3})$/.test(line);
}

class HandoffGate {
    constructor() {
        this._buf = '';
        this._block = '';
        this._found = false;
        this._closed = false;
        this._inFence = false;
        this._lineStart = true;   // true until something is released mid-line
    }

    /** @returns {string} text that may be shown to the user right now */
    push(text) {
        this._buf += typeof text === 'string' ? text : '';
        let out = '';
        for (;;) {
            if (this._closed) {
                out += this._buf;
                this._buf = '';
                break;
            }
            if (this._found) {
                const close = this._buf.indexOf(CLOSE);
                if (close < 0) break;
                this._block = this._buf.slice(0, close + CLOSE.length);
                this._buf = this._buf.slice(close + CLOSE.length);
                this._closed = true;
                continue;
            }
            const open = _findOpen(this._buf, this._inFence, this._lineStart);
            if (open >= 0) {
                out += this._buf.slice(0, open);
                this._buf = this._buf.slice(open);
                this._found = true;
                continue;
            }
            // Hold back only the untouched start of the current line: that is the one place a
            // fence or a marker can still appear. Everything past the first character of a line
            // is final, so a long paragraph streams instead of arriving at its end.
            const nl = this._buf.lastIndexOf('\n');
            const line = this._buf.slice(nl + 1);
            if (_canStartBlock(line)) {
                if (nl >= 0) {
                    out += this._buf.slice(0, nl + 1);
                    this._buf = line;
                }
            } else {
                out += this._buf;
                this._buf = '';
            }
            break;
        }
        // Track fences in what was actually released, so the next buffer starts from the truth.
        // Only real line starts count: a chunk that begins mid-line must not read its first
        // characters as a fence just because the string starts there.
        if (out) {
            let scan = out;
            if (!this._lineStart) {
                const k = scan.indexOf('\n');
                scan = k < 0 ? '' : scan.slice(k);
            }
            this._inFence = this._inFence !== ((_fenceCount(scan) % 2) === 1);
            this._lineStart = out.endsWith('\n');
        }
        return out;
    }

    /** @returns {{rest: string, block: string}} trailing text and the raw marker block */
    finish() {
        if (!this._found) {
            const rest = this._buf;
            this._buf = '';
            return { rest, block: '' };
        }
        if (!this._closed) {
            this._block = this._buf;
            this._buf = '';
        }
        const rest = this._buf;
        this._buf = '';
        return { rest, block: this._block };
    }
}

/**
 * Turns the raw marker into `{to, subject, text}`, or null when there is nothing usable.
 * Null is a normal outcome: the caller renders the block as a code fence and the turn goes on.
 * A block without </handoff> is broken, not a summary — the same rule the ask panel follows.
 */
function parseHandoffBlock(raw) {
    if (typeof raw !== 'string') return null;
    const start = raw.indexOf(OPEN);
    if (start < 0) return null;
    const gt = raw.indexOf('>', start + OPEN.length);
    if (gt < 0) return null;
    const end = raw.indexOf(CLOSE, gt + 1);
    if (end < 0) return null;
    const attrs = raw.slice(start + OPEN.length, gt);
    const body = raw.slice(gt + 1, end).trim();
    if (!body) return null;

    const attr = (name) => {
        const m = new RegExp(name + '\\s*=\\s*"([^"]*)"', 'i').exec(attrs);
        return m ? m[1].trim() : '';
    };

    return {
        to: attr('to').slice(0, 80),
        subject: attr('subject').slice(0, 120),
        text: body.slice(0, MAX_HANDOFF_CHARS),
    };
}

/** Keeps a broken block visible but readable: the tags go, the body stays in a code fence. */
function brokenHandoffAsCode(raw) {
    const text = String(raw || '');
    const start = text.indexOf(OPEN);
    if (start < 0) return text;
    const gt = text.indexOf('>', start + OPEN.length);
    const end = text.indexOf(CLOSE, gt >= 0 ? gt + 1 : start);
    const body = text.slice(gt >= 0 ? gt + 1 : start, end >= 0 ? end : text.length).trim();
    if (!body) return '';
    return '```\n' + body + '\n```';
}

module.exports = {
    OPEN,
    CLOSE,
    MAX_HANDOFF_CHARS,
    HandoffGate,
    parseHandoffBlock,
    brokenHandoffAsCode,
};
