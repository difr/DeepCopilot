// Shared helpers used by multiple tool modules.
// - truncate: cap output to bound LLM context spend
// - ensurePathAllowed: workspace boundary enforcement (with user-approval cache)
//
// Keep this file small — only add things needed by ≥2 tool sub-modules.
'use strict';

const vscode = require('vscode');
const { t } = require('../utils/strings');

// ─── Output truncation ───────────────────────────────────────────────────────

const MAX_OUTPUT = 32000;

function truncate(text, max = MAX_OUTPUT) {
    if (typeof text !== 'string') text = String(text);
    if (text.length <= max) return text;
    let headLen = Math.floor(max * 0.6);
    let tailStart = text.length - Math.floor(max * 0.3);
    /* A cut between the halves of a surrogate pair leaves a lone unit, which renders as a
       replacement character and is not text the model can use. Step one unit back on the head
       and forward over the low half on the tail, so both sides keep whole characters. */
    const isHigh = (c) => c >= 0xD800 && c <= 0xDBFF;
    const isLow = (c) => c >= 0xDC00 && c <= 0xDFFF;
    if (headLen > 0 && isHigh(text.charCodeAt(headLen - 1))) headLen--;
    if (tailStart > 0 && isLow(text.charCodeAt(tailStart))) tailStart--;
    const dropped = tailStart - headLen;
    return `${text.slice(0, headLen)}\n\n... [${dropped} chars truncated] ...\n\n${text.slice(tailStart)}`;
}

/* Last gate before a tool result reaches the model. Tool-level limits are best-effort: one
   `git show` of an 8 MB file once put 8 MB into a single result, which cost 2.4M prompt tokens
   and a nuclear compaction of the whole session. Every path — the agent loop and sub-agents
   alike — sends its results through here.

   The budget is bytes, not characters. A character is not a unit of cost: Cyrillic and CJK take
   two to three bytes each and cost far more tokens than Latin text, so a character budget lets a
   Russian result through three times heavier than an English one. `truncate()` still slices by
   characters, so the character budget is derived from the text's own bytes-per-character. */
function _charBudget(text, maxBytes) {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (!bytes) return 0;
    return Math.max(1, Math.floor((maxBytes * text.length) / bytes));
}

/* A list longer than this is cut with a marker: the model needs the head and the size, not every
   record, and the envelope has to stay parseable. Only applied after shrinking the long strings
   was not enough — a list next to one huge log field must survive whole. */
const MODEL_ARRAY_CAP = 100;

/* Tried in order. The tightest tiers are for lists of medium records and for lists of lists:
   twenty-five whole items read better than a hundred chopped ones, and ten of ten is what makes
   a nested array fit at all. Either way the envelope stays valid. */
const MODEL_ARRAY_CAPS = [Infinity, MODEL_ARRAY_CAP, 25, 10];

function capFields(v, maxBytes, arrayCap) {
    if (typeof v === 'string') {
        const size = Buffer.byteLength(v, 'utf8');
        if (size <= maxBytes) return v;
        const cut = truncate(v, _charBudget(v, maxBytes));
        /* The marker costs about forty characters, so "capping" a short string can grow it.
           Keep the original when the cut is not smaller; the loop then moves on to a tighter
           list cap, which is what actually shrinks a payload like [[...], [...]] . */
        return Buffer.byteLength(cut, 'utf8') < size ? cut : v;
    }
    if (Array.isArray(v)) {
        /* Length matters as much as field size: thousands of short records add up, and trimming
           each of them changes nothing. Keep the head and say how much is missing — the marker is
           a plain string, so the array stays valid JSON. `arrayCap` is Infinity on the first
           attempt, so a list that is not the problem is left alone. */
        const keep = Number.isFinite(arrayCap) ? Math.min(v.length, arrayCap) : v.length;
        const head = v.slice(0, keep).map(x => capFields(x, maxBytes, arrayCap));
        if (keep < v.length) head.push(`…[${v.length - keep} more items]`);
        return head;
    }
    if (v && typeof v === 'object') {
        const out = {};
        for (const k of Object.keys(v)) out[k] = capFields(v[k], maxBytes, arrayCap);
        return out;
    }
    return v;
}

function capForModel(text, maxBytes = MAX_OUTPUT) {
    if (typeof text !== 'string') return text;
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
    /* A structured result keeps its shape: only the long fields are shortened, so the envelope
       stays parseable and the model still reads exitCode and friends. At each budget the passes go
       from "leave the lists alone" to tighter caps, so a list is shortened only when the strings
       are already small; the budget itself halves down to 16 bytes. A payload with hundreds of
       fields still exceeds the ceiling on markers alone — past that point the last-resort cut is
       all that is left. */
    if (text[0] === '{' || text[0] === '[') {
        try {
            const p = JSON.parse(text);
            if (p && typeof p === 'object') {
                for (let budget = maxBytes; budget >= 16; budget = Math.floor(budget / 2)) {
                    for (const arrayCap of MODEL_ARRAY_CAPS) {
                        const capped = JSON.stringify(capFields(p, budget, arrayCap));
                        if (Buffer.byteLength(capped, 'utf8') <= maxBytes) return capped;
                    }
                }
            }
        } catch { /* not JSON — fall through to a plain cut */ }
    }
    /* Last resort: many fields, each already small, still add up. Cutting the text keeps the
       size promise and loses the envelope — the alternative is letting the payload through. */
    return truncate(text, _charBudget(text, maxBytes));
}

// ─── Workspace boundary ──────────────────────────────────────────────────────
// Paths approved for out-of-workspace access are cached per extension session.
// The set survives reloads but not a full VS Code restart.

const _outsideWsApprovals = new Set();

async function ensurePathAllowed(absPath, intent /* 'read' | 'write' */) {
    const { isInsideWorkspace } = require('../utils/paths');
    if (isInsideWorkspace(absPath)) return true;
    if (_outsideWsApprovals.has(absPath)) return true;

    // Issue #94: the extension's own skill directories live outside the
    // workspace by design (~/.deepcopilot/skills, ~/.claude/skills,
    // ~/.copilot/skills). Reads from them are part of normal operation and
    // must not trigger an approval dialog. Writes are still gated below.
    //
    // Containment is checked with `path.relative` (not string-prefix) so that
    // `..` segments inside `absPath` cannot escape the whitelisted dirs and
    // platform-specific normalization (case-insensitive comparison on Windows,
    // drive-letter handling) is delegated to Node.
    if (intent === 'read') {
        try {
            const path = require('path');
            const { SKILL_DIRS } = require('../skills');
            const resolved = path.resolve(absPath);
            for (const dir of SKILL_DIRS) {
                const base = path.resolve(dir);
                const rel = path.relative(base, resolved);
                if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
                    return true;
                }
            }
        } catch { /* skills module unavailable — fall through to normal flow */ }
    }

    // In autopilot mode silently allow all out-of-workspace access —
    // the user has already granted blanket approval by choosing that mode.
    const mode = vscode.workspace.getConfiguration('deepseekAgent').get('approvalMode') || 'manual';
    if (mode === 'autopilot') {
        _outsideWsApprovals.add(absPath);
        return true;
    }

    try {
        const choice = await vscode.window.showWarningMessage(
            `${t('pathOutsideWsConfirm')}\n\n${absPath}\n\n(${intent})`,
            { modal: true },
            t('dangerAllowOnce'),
            t('dangerDeny'),
        );
        if (choice === t('dangerAllowOnce')) {
            _outsideWsApprovals.add(absPath);
            return true;
        }
    } catch { /* fall through */ }
    return false;
}

module.exports = { truncate, ensurePathAllowed, capForModel, MAX_OUTPUT };
