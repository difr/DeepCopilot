// SessionStore: persistence layer for all chat sessions.
// Owns sessionId (current foreground session), CRUD via VS Code globalState,
// and the auto-naming heuristic.
//
// Dependencies: vscode, strings. Never imports provider or agent-loop.
'use strict';

const vscode = require('vscode');
const { randomBytes } = require('crypto');
const { str } = require('../utils/settings');
const { t, tf } = require('../utils/strings');
const { Logger } = require('../logger');
const { readCompactPolicy } = require('./compact-policy');
const { smoothScale, clampScale } = require('./token-scale');
const { SessionStorage, canonical } = require('./session-storage');

// What the index may carry. Anything else that reaches `set()` is dropped and logged: the heavy
// arrays belong to the payload file, and a new field has to be classified on purpose.
const INDEX_FIELDS = [
    'id', 'title', 'preview', 'msgCount', 'model', 'mode', 'ws',
    'createdAt', 'updatedAt', 'lastOpenedAt', 'pinned', 'unread',
    'lastPromptTokens', 'lastEstTokens', 'ctxEstScale', 'totals', 'missing',
];
const LEGACY_ONLY_FIELDS = new Set(['messages', 'apiMessages', 'archived']);

// A compact summary is a user-role message carrying this marker (see
// `_isCompactSummary` in compact.js). The check is duplicated here on purpose:
// requiring compact.js would drag the API client into the store, and this file
// only needs the marker, not the machinery.
const COMPACT_SUMMARY_MARKER = '<compact-summary>';

function _isSummaryNode(m) {    return m && m.role === 'user' && typeof m.content === 'string'
        && m.content.includes(COMPACT_SUMMARY_MARKER);
}

function _isInternalReminder(m) {
    return m && typeof m.content === 'string'
        && m.content.trimStart().startsWith('<system-reminder>');
}

// How many real user prompts survive in an api tail. Summaries and internal
// reminders are user-role messages too, and counting them would leave the panel
// longer than the context it is supposed to mirror.
function _countUserPrompts(msgs) {
    return msgs.filter(m => m.role === 'user' && !_isSummaryNode(m) && !_isInternalReminder(m)).length;
}

// Indices of the messages a reader would call questions: user role, not a checkpoint, not an
// internal reminder.
function _userPromptIndices(msgs) {
    const out = [];
    if (!Array.isArray(msgs)) return out;
    for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (m && m.role === 'user' && !_isSummaryNode(m) && !_isInternalReminder(m)) out.push(i);
    }
    return out;
}

// Which message an edit dialog means. The dialog numbers the bubbles it rendered, while the
// context also carries checkpoints and reminders with role 'user' — counting raw user messages
// splices at the wrong ordinal. Both sides count real questions, and count them from the end:
// the panel is a trimmed suffix of the context, the reminders are not in it.
function _editTargetIndex(msgs, { index, indexFromEnd } = {}) {
    const real = _userPromptIndices(msgs);
    const fromEnd = Number(indexFromEnd);
    const pos = Number.isFinite(fromEnd) ? real.length - 1 - fromEnd : Number(index);
    return (Number.isFinite(pos) && pos >= 0 && pos < real.length) ? real[pos] : -1;
}

// How many turns an edit discards: every real question after the edited one. The dialog says this
// before it saves, because the cut cannot be undone and is not obvious from the text alone.
function _editDroppedTurns(msgs, coords = {}) {
    const at = _editTargetIndex(msgs, coords);
    if (at < 0) return 0;
    return _userPromptIndices(msgs).filter((i) => i > at).length;
}

// Keep as many panel turns as the api tail still carries prompts, so what the
// user reads and what the model is sent cannot drift apart.
function _trimPanel(panel, keptPrompts) {
    if (!Array.isArray(panel)) return panel;
    if (keptPrompts <= 0) return panel.slice(-2);
    let seen = 0;
    for (let i = panel.length - 1; i >= 0; i--) {
        if (panel[i].role !== 'user') continue;
        if (++seen === keptPrompts) return panel.slice(i);
    }
    return panel; // the panel holds fewer prompts than the tail: nothing to cut
}

// Body of a compact summary: what the model reads back on the next turn.
function _summaryText(m) {
    const inner = String(m.content || '').match(/<compact-summary>([\s\S]*?)<\/compact-summary>/);
    return inner ? inner[1].trim() : '';
}

// Panel entry that stands in for a compaction: the fact (how many turns went
// into it) plus the summary body, collapsed in the webview.
function _summaryCard(text, compacted) {
    return { role: 'summary', text: text || '', compacted: Math.max(0, compacted | 0), ts: Date.now() };
}

// Auto-generated session titles are capped by characters. The model names the
// session in the language of the conversation, so the cap has to fit Cyrillic
// and Latin words too — not just the ~10 CJK glyphs the old prompt asked for.
const TITLE_MAX_CHARS = 40;

// ─── Orphan tool_calls sanitizer ───────────────────────────────────────────
// Removes ANY incomplete assistant{tool_calls} group from a message array,
// regardless of position (head / middle / tail).
//
// DeepSeek/OpenAI Chat Completions require every `assistant` message that
// declares `tool_calls` to be IMMEDIATELY followed by a contiguous block of
// `tool` messages — one per declared `tool_call_id`. If any id is missing
// (or the block is interrupted by a non-tool message), the API returns
// HTTP 400 "insufficient tool messages following tool_calls message".
//
// Earlier versions only fixed orphan groups at the very tail (issue #70).
// Issue #145 showed that history compaction, truncation, or a mid-turn crash
// can also produce orphans in the MIDDLE of the array — those slipped past
// the old tail-only check and corrupted every subsequent turn.
//
// Algorithm (single forward pass):
//   - Skip any leading orphan `tool` messages.
//   - On each `assistant` with non-empty `tool_calls`:
//       1. Collect the expected `tool_call_id` set.
//       2. Walk forward consuming the contiguous `tool` block, recording the
//          ids actually present.
//       3. If every expected id is present → keep the whole group.
//          Otherwise → drop the assistant message AND the (partial) tool
//          block that followed it. The next iteration resumes at the first
//          non-tool message after the dropped block.
//   - All other messages pass through unchanged.
//
// Returns a NEW array. Original input is never mutated.
function _dropOrphanToolCallGroups(msgs) {
    if (!Array.isArray(msgs) || msgs.length === 0) return msgs;
    const out = [];
    let i = 0;
    // Skip leading orphan tool messages.
    while (i < msgs.length && msgs[i].role === 'tool') i++;
    while (i < msgs.length) {
        const m = msgs[i];
        if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
            const expectedIds = m.tool_calls.map(tc => tc && tc.id).filter(Boolean);
            const expectedSet = new Set(expectedIds);
            // Walk forward through the contiguous tool block.  We accept ONLY
            // tool messages whose tool_call_id belongs to expectedIds; extras
            // (unknown id, duplicate id, missing id) are dropped even when the
            // group is otherwise complete — leaving them would re-introduce
            // the exact HTTP 400 this sanitizer is meant to prevent.
            let j = i + 1;
            const seenIds = new Set();
            const acceptedToolBlock = [];
            while (j < msgs.length && msgs[j].role === 'tool') {
                const tid = msgs[j].tool_call_id;
                if (tid && expectedSet.has(tid) && !seenIds.has(tid)) {
                    seenIds.add(tid);
                    acceptedToolBlock.push(msgs[j]);
                }
                // tool messages with missing / unknown / duplicate ids are
                // silently dropped from the block.
                j++;
            }
            const complete = expectedIds.length > 0 && expectedIds.every(id => seenIds.has(id));
            if (complete) {
                out.push(m);
                for (const t of acceptedToolBlock) out.push(t);
            }
            // If incomplete, drop both the assistant and its partial tool block.
            i = j;
            continue;
        }
        // Orphan `tool` message mid-stream (assistant{tool_calls} above was
        // already dropped, or it never existed). Skip it — keeping it would
        // re-introduce the same HTTP 400.
        if (m.role === 'tool') { i++; continue; }
        out.push(m);
        i++;
    }
    return out;
}

// Everything the sidebar shows about one session, folded into a string. Used to tell a changed
// record from an unchanged one, so a turn can post one entry instead of the whole list.
function _itemSig(i) {
    return [i.id, i.updatedAt || 0, i.title || '', i.preview || '', i.msgCount || 0,
        i.pinned ? 1 : 0, i.unread ? 1 : 0, i.busy ? 1 : 0, i.ws || '', i.model || '', i.mode || ''].join('|');
}

class SessionStore {
    /**
     * @param {vscode.Memento}  globalState
     * @param {{
     *   getCurrentWs : () => string,
     *   post         : (msg: object) => void,
     *   getBusy      : (id: string) => boolean,
     *   onDeleteRun  : (id: string) => void,
     * }} opts
     */
    constructor(globalState, { getCurrentWs, post, getBusy, onDeleteRun, dir }) {
        this._gs         = globalState;
        this._getCurrentWs = getCurrentWs;  // () => workspace root path
        this._post       = post;            // (msg) => void  (direct webview send)
        this._getBusy    = getBusy;         // (id) => bool   (is that session's run busy?)
        this._onDeleteRun = onDeleteRun;    // (id) => void   (abort + remove from _runs)
        this.sessionId   = null;            // currently displayed session id (null = empty view)
        this._postedItems = null;           // id → signature of the last list sent to the webview
        this._postedActive = null;          // activeId of that same post
        this._postedWs = null;              // workspace of that post: the sidebar filters by it

        // Disk mode: the heavy arrays live in one NDJSON file per session under `dir`; the
        // Memento keeps the index. Without `dir` (older tests, environments with no storage
        // path) the store keeps everything in Memento exactly as before.
        this._disk = dir ? new SessionStorage(dir) : null;
        this._migrated = !this._disk;
        // Disk storage becomes usable only when the migration finished: until then the legacy
        // blob in Memento is the only complete copy, and a turn that ran in between would write
        // its tail into an empty file and lose the history above it.
        this._startupError = null;
        this._ready = (async () => {
            try {
                if (this._disk) await this._migrateStorageIfNeeded();
                await this._reconcileStorage();
            } catch (err) {
                // Failure is state, not a crashed promise: the user can ask for a retry, and a
                // rejected `_ready` would keep rejecting afterwards even once the retry worked.
                this._startupError = err;
                Logger.info('SESSION_STARTUP_FAILED', { message: (err && err.message) || String(err) });
            }
        })();
        this._migrateArchivedFlagIfNeeded();
    }

    /** Resolves once the store is usable; throws the startup failure so activation can react. */
    async ready() {
        await this._ready;
        if (this._startupError) throw this._startupError;
    }

    /** Disk storage is live only after v1 → v2 has completed. */
    get _live() { return !!(this._disk && this._migrated); }

    /**
     * One-time migration for issue #169. Idempotent: subsequent runs no-op
     * because the `archiveSemanticsV2Migrated` flag is set on first success.
     * Errors are swallowed (logged via Logger) — failure here must not
     * block extension activation; the next launch will retry automatically
     * because the flag was never written.
     */
    async _migrateArchivedFlagIfNeeded() {
        try {
            if (this._gs.get('deepseekAgent.archiveSemanticsV2Migrated', false)) return;
            const list = this.all();
            let touched = false;
            for (const s of list) {
                if (s.archived) { s.archived = false; touched = true; }
            }
            if (touched) await this.set(list);
            await this._gs.update('deepseekAgent.archiveSemanticsV2Migrated', true);
        } catch (err) {
            // Non-fatal: next launch will retry. Route through Logger so the
            // diagnostic respects deepseekAgent.enableDebugLog and lands in
            // the "Deep Copilot Debug" output channel/log file.
            Logger.info('ARCHIVE_V2_MIGRATION_FAILED', {
                message: (err && err.message) || String(err),
                stack:   (err && err.stack)   || undefined,
            });
        }
    }

    // ─── Raw storage ────────────────────────────────────────────────────────

    all() {
        return this._gs.get('deepseekAgent.sessions', []);
    }

    async set(list) {
        list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        // No cap: the index entry is ~250 bytes, and dropping the oldest record would now mean
        // deleting its payload file at the next reconcile — a silent loss the old blob cap never
        // caused. The sidebar shows whatever the index holds.
        // Disk mode keeps only the index here; the arrays are already in the payload file.
        const out = this._live ? list.map((s) => this._indexEntry(s)) : list;
        await this._gs.update('deepseekAgent.sessions', out);
        // Single notification point: every index write goes through `set`, so no mutator can
        // forget to refresh the sidebar and no caller has to remember the order.
        this.postList();
    }

    /** One index record: metadata only, unknown fields reported and dropped. */
    _indexEntry(s) {
        const out = {};
        for (const k of INDEX_FIELDS) if (s[k] !== undefined) out[k] = s[k];
        for (const k of Object.keys(s)) {
            if (out[k] === undefined && !LEGACY_ONLY_FIELDS.has(k)) {
                Logger.info('SESSION_INDEX_UNKNOWN_FIELD', { id: s.id, field: k });
            }
        }
        return out;
    }

    /**
     * Read a session's payload into the cache without touching the index record. `load()` and the
     * activation warm-up use it so the synchronous read in `loadApiMessages` hits memory instead
     * of the disk on the extension-host thread.
     */
    async preload(id) {
        if (!this._live) return;
        try {
            this._disk.dropExcept([id]);
            await this._disk.read(id);
        } catch { /* a broken file opens empty, not fatal */ }
    }

    /** Warm the session this window will open; best effort, never blocks activation. */
    async preloadActive() {
        try {
            await this._ready;
            if (this._startupError) return;
            const s = this.workspaceSession();
            if (s) await this.preload(s.id);
        } catch { /* best effort */ }
    }

    /** Fill a record's arrays from disk. No-op in memory mode, or when already loaded. */
    _hydrate(s) {        if (!this._live || !s) return s;
        if (Array.isArray(s.messages) && Array.isArray(s.apiMessages)) return s;
        const p = this._disk.readSync(s.id);
        s.messages = p.panel.slice();
        s.apiMessages = p.api.slice();
        if (p.missing) s.missing = true;
        return s;
    }

    /**
     * v1 → v2: the heavy arrays move into one NDJSON file per session, the Memento key keeps the
     * index. Asynchronous and chunked (one session per tick) so activation never blocks on tens of
     * megabytes; idempotent, with a lock so two windows do not migrate in parallel.
     */
    async _migrateStorageIfNeeded() {
        const gs = this._gs;
        let acquired = false;
        try {
            if ((Number(gs.get('deepseekAgent.sessionsVersion', 0)) || 0) >= 2) { this._migrated = true; return; }
            const blob = gs.get('deepseekAgent.sessions', []);
            const hasArrays = Array.isArray(blob)
                && blob.some((s) => Array.isArray(s.messages) || Array.isArray(s.apiMessages));
            if (!hasArrays) {
                // Already an index, only the version flag is missing (a crash between the two
                // writes). Do not migrate again.
                await gs.update('deepseekAgent.sessionsVersion', 2);
                this._migrated = true;
                return;
            }
            const startedAt = Number(gs.get('deepseekAgent.sessionsMigrating', 0)) || 0;
            if (startedAt && Date.now() - startedAt < 2 * 60_000) {
                // Another window is migrating. It will replace the blob with the index, so this
                // window can neither migrate (two writers) nor work (its turns would land in a blob
                // that is about to be replaced). Wait for it, and fail loudly rather than quietly
                // falling back to the old format.
                const deadline = Date.now() + 60_000;
                while (Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, 250));
                    if ((Number(gs.get('deepseekAgent.sessionsVersion', 0)) || 0) >= 2) {
                        this._migrated = true;
                        Logger.info('SESSION_STORAGE_MIGRATED_ELSEWHERE', {});
                        return;
                    }
                }
                throw new Error('another window is migrating and did not finish in time');
            }
            await gs.update('deepseekAgent.sessionsMigrating', Date.now());
            acquired = true;

            const index = [];
            for (const s of blob) {
                const messages = Array.isArray(s.messages) ? s.messages : [];
                const apiMessages = Array.isArray(s.apiMessages) ? s.apiMessages : [];
                await this._disk.rewrite(s.id, { panel: messages, api: apiMessages });
                // Verify by content, not by count: a converter that loses a field but keeps the
                // record count would pass a count check and fail this one. All-or-nothing: a
                // single mismatch aborts the migration and the blob stays the source of truth.
                const back = await this._disk.read(s.id);
                const same = JSON.stringify(canonical(back.panel)) === JSON.stringify(canonical(messages))
                    && JSON.stringify(canonical(back.api)) === JSON.stringify(canonical(apiMessages));
                if (!same) throw new Error('verify mismatch: ' + s.id);
                const entry = { ...s };
                delete entry.messages;
                delete entry.apiMessages;
                delete entry.archived; // legacy flag, reset by the #169 migration anyway
                index.push(entry);
                await new Promise((r) => setTimeout(r, 0)); // let other extensions breathe
            }
            await this.set(index);
            await gs.update('deepseekAgent.sessionsVersion', 2);
            await gs.update('deepseekAgent.sessionsMigrating', 0);
            this._migrated = true;
            Logger.info('SESSION_STORAGE_MIGRATED', { sessions: index.length });
        } catch (err) {
            Logger.info('SESSION_STORAGE_MIGRATION_FAILED', { message: (err && err.message) || String(err) });
            // Only the owner clears the lock: a window that merely waited must not wipe the
            // migrator's marker, or a third window would start a second migration.
            if (acquired) {
                try { await gs.update('deepseekAgent.sessionsMigrating', 0); } catch { /* best effort */ }
            }
            throw err; // activation must not continue in the old format
        }
    }

    /** Re-run the migration after the user asked for another attempt. Throws on failure. */
    async retryMigration() {
        if (!this._disk) return;
        try {
            await this._migrateStorageIfNeeded();
            await this._reconcileStorage();
            this._startupError = null;
        } catch (err) {
            this._startupError = err;
            throw err;
        }
    }

    /**
     * Startup reconciliation: a file with no index entry is an orphan (deleted), an index entry
     * with no file is marked `missing` so the session opens empty instead of throwing.
     */
    async _reconcileStorage() {
        if (!this._live) return;
        try {
            const files = new Set(await this._disk.list());
            const index = this.all();
            let touched = false;
            for (const s of index) {
                const has = files.has(s.id);
                if (!has && !s.missing) { s.missing = true; touched = true; Logger.info('SESSION_FILE_MISSING', { id: s.id }); }
                else if (has && s.missing) { delete s.missing; touched = true; }
            }
            for (const id of files) {
                if (index.some((s) => s.id === id)) continue;
                // A file with no index entry may be a session another window has just written:
                // the design writes the file first and the index second. Only an orphan nobody
                // has touched for a while is really orphaned.
                const age = await this._disk.ageMs(id);
                if (age === null || age < 10 * 60_000) continue;
                await this._disk.remove(id);
                Logger.info('SESSION_ORPHAN_REMOVED', { id, age_s: Math.round(age / 1000) });
            }
            if (touched) await this.set(index);
        } catch (err) {
            Logger.info('SESSION_RECONCILE_FAILED', { message: (err && err.message) || String(err) });
        }
    }

    // ─── Session list broadcast ─────────────────────────────────────────────

    postList(forceFull) {
        const items = this.all().filter(s => !s.archived).map(s => ({
            id: s.id, title: s.title, preview: s.preview, msgCount: s.msgCount,
            model: s.model, mode: s.mode, ws: s.ws || '',
            createdAt: s.createdAt, updatedAt: s.updatedAt,
            busy: this._getBusy(s.id),
            pinned: !!s.pinned, unread: !!s.unread,
        }));
        const activeId = this.sessionId;

        // A full list is sent once, when the webview asks for it, and after that only what
        // changed. A turn touches one record; posting all of them every turn is what made a big
        // history expensive, not the rendering.
        if (forceFull || !this._postedItems) {
            this._postedItems = new Map(items.map((i) => [i.id, _itemSig(i)]));
            this._postedActive = activeId;
            this._postedWs = this._getCurrentWs();
            this._post({ type: 'sessions', full: true, currentWs: this._getCurrentWs(), items, activeId });
            return;
        }

        const changed = [];
        const seen = new Set();
        for (const it of items) {
            seen.add(it.id);
            const sig = _itemSig(it);
            if (this._postedItems.get(it.id) !== sig) { changed.push(it); this._postedItems.set(it.id, sig); }
        }
        const removed = [];
        for (const id of Array.from(this._postedItems.keys())) {
            if (!seen.has(id)) { removed.push(id); this._postedItems.delete(id); }
        }
        const ws = this._getCurrentWs();
        if (!changed.length && !removed.length && this._postedActive === activeId && this._postedWs === ws) return;
        this._postedActive = activeId;
        this._postedWs = ws;
        this._post({ type: 'sessions', currentWs: ws, changed, removed, activeId });
    }

    // ─── Active session per workspace ───────────────────────────────────────

    /**
     * Session to open for the current workspace: the last one the user opened
     * there, else the most recently updated one. Null when this workspace has
     * none, so the panel stays empty instead of showing another project's chat.
     *
     * Sorted here rather than trusting the stored order: `all()` is newest-first
     * only because set() sorts before writing, and older or hand-edited state can
     * break that.
     */
    workspaceSession() {
        const ws = this._getCurrentWs() || ''; // no folder open -> ''
        return this.all()
            .filter(s => !s.archived && (s.ws || '') === ws)
            .sort((a, b) => (b.lastOpenedAt || b.updatedAt || 0) - (a.lastOpenedAt || a.updatedAt || 0))[0] || null;
    }

    // ─── Session lifecycle ──────────────────────────────────────────────────

    /** Ensure a session exists and return its id. Creates one if needed. */
    async ensure(initialUserText) {
        if (this.sessionId) return this.sessionId;
        const id = 's_' + Date.now().toString(36) + '_' + randomBytes(2).toString('hex');
        const list = this.all();
        list.unshift({
            id,
            title: (initialUserText || t('sessionUntitled')).slice(0, 15),
            createdAt: Date.now(), updatedAt: Date.now(),
            ws: this._getCurrentWs(),
            messages: [], preview: '', msgCount: 0,
        });
        this.sessionId = id;
        await this.set(list);
        return id;
    }

    /** Return persisted API-format messages for cross-turn context restore. */
    loadApiMessages(sid) {
        if (this._live) {
            const p = this._disk.readSync(sid);
            return _dropOrphanToolCallGroups(p.api);
        }
        const s = this.all().find(x => x.id === sid);
        if (!s || !Array.isArray(s.apiMessages)) return [];
        // Self-heal legacy sessions: drop ANY orphan `assistant{tool_calls}`
        // group (head, middle, or tail) plus any orphan `tool` messages.
        // See issues #70 and #145 — a mid-array orphan was the missing case
        // that the old tail-only sanitizer could not repair, causing every
        // subsequent API call on that session to fail with HTTP 400.
        return _dropOrphanToolCallGroups(s.apiMessages);
    }

    /** Latest real prompt size the provider reported for this session. */
    notePromptTokens(sid, n, estTokens) {
        const s = this.all().find(x => x.id === sid);
        if (!s) return;
        // Deliberately no `set` here, and not a forgotten await: the calibration belongs to the
        // turn that produced it, and `append` at the end of that same turn writes this very record,
        // so a persisted turn always carries its measurement. A turn that dies before `append`
        // takes its measurement with it — as it should, since its history is not persisted either.
        // This rides on Memento returning the stored object itself rather than a copy; if that ever
        // changes, the numbers lose their correction but no history is lost.
        // 0 clears both: after a compaction the recorded sizes describe a prompt
        // that no longer exists, and /context must not quote them.
        s.lastPromptTokens = Math.max(0, Number(n) || 0);
        // The heuristic of the same array. Kept so a reloaded window can still
        // price the next turn's growth in provider units instead of rescaling
        // from 1 — which is what put a tilde and a ~2x-low number in the ring
        // on the first iteration after a restart.
        s.lastEstTokens = Math.max(0, Number(estTokens) || 0);
        // Smoothed provider/heuristic ratio, so the ring, the popup and /context
        // all price their estimates in provider units instead of each deriving
        // its own factor. Deliberately survives the 0/0 reset above: the
        // calibration belongs to the content, not to the current history.
        const raw = (s.lastPromptTokens > 0 && s.lastEstTokens > 0)
            ? s.lastPromptTokens / s.lastEstTokens
            : 0;
        if (raw > 0) s.ctxEstScale = smoothScale(s.ctxEstScale, raw);
    }

    /**
     * Smoothed provider/heuristic factor for a session: the last reported prompt
     * over the heuristic of the same array. Falls back to the raw ratio, then to
     * 1. Callers that price estimates in provider units (the footer ring, the
     * popup, /context, the agent loop's expectations) all read it from here.
     */
    estScale(sid) {
        const s = this.all().find(x => x.id === sid);
        if (!s) return 1;
        const smoothed = clampScale(s.ctxEstScale);
        if (smoothed > 0) return smoothed;
        const fact = Number(s.lastPromptTokens) || 0;
        const est  = Number(s.lastEstTokens) || 0;
        return (fact > 0 && est > 0) ? (clampScale(fact / est) || 1) : 1;
    }

    /**
     * Append one completed turn to a session record.
     * @param {string}   sid
     * @param {string}   userText
     * @param {string}   asstText
     * @param {string}   thoughts
     * @param {object}   usage        — { prompt_tokens, completion_tokens, cost_cny, … }
     * @param {object[]} apiMessages  — full API-format history to persist
     */
    async append(sid, userText, asstText, thoughts, usage, apiMessages, userSkill = null) {
        if (!sid) return;
        // Issue #142 P3-1: allow apiMessages-only updates (used by the
        // /compact command which persists a compacted history without
        // adding a new user/assistant turn).
        if (!userText && !userSkill && !asstText && apiMessages === undefined) return;
        const list = this.all();
        let s = list.find(x => x.id === sid);
        if (!s) {
            s = {
                id: sid,
                title: (userText || t('sessionUntitled')).slice(0, 15),
                createdAt: Date.now(), updatedAt: Date.now(),
                ws: this._getCurrentWs(), messages: [],
            };
            list.unshift(s);
        } else if (!s.ws) {
            s.ws = this._getCurrentWs();
        }
        this._hydrate(s);
        if (!Array.isArray(s.messages)) s.messages = [];
        const before = {
            panel: s.messages.length,
            api: Array.isArray(s.apiMessages) ? s.apiMessages.length : 0,
        };

        const cfg = vscode.workspace.getConfiguration('deepseekAgent');
        const providers = require('../providers');
        s.model = providers.resolveModel(str(cfg.get('provider')) || 'deepseek', str(cfg.get('defaultModel')));
        s.mode  = str(cfg.get('approvalMode')) || 'manual';

        // Same policy the agent loop runs on: the persisted history has to be cut
        // at the same two points, otherwise a reload hands the loop a history
        // that immediately compacts again.
        const policy = readCompactPolicy(
            cfg,
            providers.getModel(str(cfg.get('provider')) || 'deepseek', s.model) || {},
            Logger,
        );
        const MAX_HISTORY  = policy.maxMessages; // was a hardcoded 400
        const KEEP_HISTORY = policy.keepTail;    // was a hardcoded 200

        const ts = Date.now();
        // A skill-only turn (`/skill:<name>` with no question) persists an empty-text user
        // message carrying the skill name, so the badge survives a session reload.
        if (userText || userSkill) {
            const um = { role: 'user', text: userText || '', ts };
            if (userSkill) um.skill = String(userSkill);
            s.messages.push(um);
        }
        if (asstText || thoughts) s.messages.push({ role: 'assistant', text: asstText || '', thoughts: thoughts || '', ts });

        if (apiMessages !== undefined) {
            // reasoning_content is intentionally kept here.  Stripping it at
            // persist time caused HTTP 400 ("reasoning_content must be passed
            // back") when a session was reloaded after a VS Code restart —
            // the in-memory run was gone, messages came back from storage
            // without the field, and DeepSeek rejected the next turn.
            // sanitizeMessages() in adapter.js already handles per-model
            // stripping at API-call time, so we don't need to do it here.
            const messagesToPersist = Array.isArray(apiMessages) ? [...apiMessages] : [];
            // Drop in steps instead of sliding every turn: cutting 400 back to
            // 200 leaves the head of the history byte-stable between drops,
            // which is what the server-side prefix cache matches on. A sliding
            // window rewrote the first message on every turn, so each new turn
            // paid a full miss. Never start with an orphan `tool` message —
            // DeepSeek requires every tool message to follow its
            // assistant{tool_calls}. See issue #70.
            let sanitized = messagesToPersist;
            if (messagesToPersist.length > MAX_HISTORY) {
                let startIdx = messagesToPersist.length - KEEP_HISTORY;
                while (startIdx < messagesToPersist.length && messagesToPersist[startIdx].role === 'tool') {
                    startIdx++;
                }
                sanitized = messagesToPersist.slice(startIdx);
            }
            // The panel is rebuilt from the api tail whenever that tail carries a
            // summary: a compaction drops the history far below MAX_HISTORY, so
            // waiting for the count limit would leave the card out until some
            // later overflow.
            //
            // A turn costs ~2 panel entries against ~10 api messages, so one
            // shared limit let the visible history run an order of magnitude
            // longer than the context the model gets. A summary is what the model
            // carries forward, so it becomes a panel entry of its own and every
            // turn older than it goes: those messages are already folded in.
            // A summary node is what the model carries forward, so the panel is
            // cut from it whether or not its body survived. The marker alone is
            // the signal; a card without text still beats dropping turns with no
            // trace at all.
            const lastSummaryIdx = sanitized.findLastIndex(_isSummaryNode);
            const hasSummary = lastSummaryIdx >= 0;
            const summaryText = hasSummary ? _summaryText(sanitized[lastSummaryIdx]) : '';
            const overflow = messagesToPersist.length > MAX_HISTORY;
            if (hasSummary || overflow) {
                const keptPrompts = hasSummary
                    ? _countUserPrompts(sanitized.slice(lastSummaryIdx + 1))
                    : _countUserPrompts(sanitized);
                const panelBefore = s.messages.length;
                // With a summary in play, nothing above it survives in the api
                // tail either. Keeping the slice(-2) safety net here would put
                // turns back in the panel that the model no longer has.
                const panelTail = (hasSummary && keptPrompts === 0)
                    ? []
                    : _trimPanel(s.messages, keptPrompts).filter(m => m.role !== 'summary');
                s.messages = [
                    ...(hasSummary ? [_summaryCard(summaryText, panelBefore - panelTail.length)] : []),
                    ...panelTail,
                ];
                // A session with no run in flight can be redrawn right away.
                // During a turn the webview owns the transcript and rebuilding it
                // would kill the live stream, so the card waits for the next
                // session load there.
                const redrawn = typeof this._getBusy === 'function' && !this._getBusy(sid);
                if (redrawn) {
                    this._post({ type: 'sessionLoaded', id: sid, messages: s.messages, busy: false, totals: s.totals || null });
                }
                // Names say which array each number belongs to: the api history is
                // cut by the count limit, while the panel follows the summary. A
                // line reading "dropped: 0" used to look like a failed trim when it
                // was in fact a panel rebuild.
                Logger.info('PERSIST_TRIM', {
                    sid,
                    reason: hasSummary ? (overflow ? 'summary+overflow' : 'summary') : 'overflow',
                    api_before : messagesToPersist.length,
                    api_after  : sanitized.length,
                    api_dropped: messagesToPersist.length - sanitized.length,
                    panel_before : panelBefore,
                    panel_after  : s.messages.length,
                    panel_dropped: panelBefore - s.messages.length,
                    kept_prompts: keptPrompts,
                    keep_tail   : KEEP_HISTORY,
                    summary: hasSummary,
                    redrawn,
                });
            }
            // Drop ANY orphan assistant{tool_calls} group (head/middle/tail)
            // so a mid-turn interruption or a slice-induced split never
            // persists a broken sequence. See issue #145.
            sanitized = _dropOrphanToolCallGroups(sanitized);

            // DeepSeek prefix-cache tuning: removed the eager
            // pre-compaction-on-persist branch (formerly compressed the
            // history to 40% of the model's context window every time the
            // turn was saved). That pass rewrote the head of the history on
            // session save and reload, which broke the byte-stable prefix
            // the server-side KV cache depends on — every "reopen the same
            // session" then paid a full prefix-cache miss on the next turn.
            //
            // Compaction now fires lazily inside the agent loop, either when the
            // expected prompt size (reported fact plus growth, in provider
            // units) exceeds the configured budget, or when the history passes
            // the message cap. On reload, agent-loop.js still defends against
            // an oversized history via the same path, so we don't need to do
            // anything proactively here.

            s.apiMessages = sanitized;
        }

        const last = s.messages[s.messages.length - 1];
        s.preview   = (last && last.text || '').replace(/\s+/g, ' ').slice(0, 80);
        s.msgCount  = s.messages.length;
        s.updatedAt = Date.now();

        if (usage && (usage.prompt_tokens || usage.completion_tokens)) {
            s.totals = s.totals || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_cny: 0, cache_hit_tokens: 0, turns: 0 };
            s.totals.prompt_tokens     += Number(usage.prompt_tokens     || 0);
            s.totals.completion_tokens += Number(usage.completion_tokens || 0);
            s.totals.total_tokens      += Number(usage.total_tokens      || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0));
            s.totals.cost_cny          += Number(usage.cost_cny          || 0);
            s.totals.cache_hit_tokens  += Number(usage.prompt_cache_hit_tokens || 0);
            s.totals.turns             += 1;
            // The footer shows the turn count, and the webview cannot count
            // turns itself: one turn emits several usage events, and only the
            // last one looks like a turn boundary. Stream the running totals,
            // for the active session only.
            if (sid === this.sessionId) this._post({ type: 'totals', totals: s.totals });
        }

        if (this._live) {
            const apiArr = Array.isArray(s.apiMessages) ? s.apiMessages : [];
            const apiChanged = apiMessages !== undefined;
            const trimmed = s.messages.length < before.panel
                || (apiChanged && apiArr.length < before.api);
            if (trimmed) {
                await this._disk.rewrite(sid, { panel: s.messages, api: apiArr });
            } else {
                await this._disk.append(sid, {
                    panel: s.messages.slice(before.panel),
                    api: apiChanged ? apiArr.slice(before.api) : [],
                });
            }
            delete s.missing; // the payload exists now, whatever the index said at startup
        }
        await this.set(list);
    }

    // ─── Session commands (webview → extension) ─────────────────────────────

    async load(id) {
        const list = this.all();
        const s = list.find(x => x.id === id);
        if (!s) return;
        await this.preload(id);
        this._hydrate(s);
        this.sessionId = s.id;
        // Opening a session "activates" it: lastOpenedAt is the first key
        // workspaceSession() sorts by, so the panel comes back to this one. It is
        // deliberately not updatedAt — that one drives the sidebar timestamps and
        // must keep meaning "when the content changed".
        s.lastOpenedAt = Date.now();
        try { await this.set(list); } catch { /* activation is best-effort */ }
        // busy comes from the live run (getBusy in the constructor). The panel is
        // rebuilt whenever it is reopened or switched to, and it has to know whether
        // a turn is still in flight to restore the spinner; the run map is the single
        // source for that, so no caller needs to pass it in.
        const busy = typeof this._getBusy === 'function' && !!this._getBusy(s.id);
        this._post({ type: 'sessionLoaded', id: s.id, messages: s.messages || [], busy, totals: s.totals || null });
        return id;
    }

    async newSession() {
        this.sessionId = null;
        this._post({ type: 'sessionLoaded', id: null, messages: [] });
        this.postList();
    }

    async delete(id) {
        this._onDeleteRun(id); // let provider abort + remove run
        let list = this.all().filter(x => x.id !== id);
        if (this.sessionId === id) this.sessionId = null;
        await this.set(list);
        if (this._live) await this._disk.remove(id);
        if (!this.sessionId) this._post({ type: 'sessionLoaded', id: null, messages: [] });
    }

    async rename(id, title) {
        const list = this.all();
        const s = list.find(x => x.id === id);
        if (!s) return;
        // updatedAt means "when the content changed" and drives the sidebar order; renaming is
        // metadata, so it must not move the session up the list (see the storage brief).
        s.title = String(title || '').slice(0, 80) || s.title;
        await this.set(list);
    }

    // Issue #142 P3-5: deep-clone an existing session under a new id.  The
    // resulting session has its own message history; subsequent edits do not
    // affect the original.  Caller may pass a custom title.
    async fork(id, title) {
        const list = this.all();
        const src = list.find(x => x.id === id);
        if (!src) return null;
        this._hydrate(src);
        const clone = JSON.parse(JSON.stringify(src));
        // Use crypto.randomBytes for fork id rather than Math.random to satisfy
        // CodeQL js/insecure-randomness, though session ids are not security-critical.
        let _rand4 = '0000';
        try {
            const _crypto = require('crypto');
            _rand4 = _crypto.randomBytes(2).toString('hex');
        } catch { /* fallback only if node:crypto unavailable */ }
        // Keep id shape consistent with ensure(): `s_<ts>_<rand>` (Copilot
        // review feedback on PR #144).
        clone.id = `s_${Date.now().toString(36)}_${_rand4}`;
        clone.title = String(title || `${src.title || 'Fork'} (fork)`).slice(0, 80);
        clone.createdAt = Date.now();
        clone.ws = this._getCurrentWs();
        clone.updatedAt = Date.now();
        clone.pinned = false;
        delete clone.busy;
        list.unshift(clone);
        if (this._live) await this._disk.copy(id, clone.id);
        this.sessionId = clone.id;   // set before the write, so the list post carries the new active id
        await this.set(list);
        this._post({ type: 'sessionLoaded', id: clone.id, messages: clone.messages || [] });
        return clone.id;
    }

    async pin(id) {
        const list = this.all();
        const s = list.find(x => x.id === id);
        if (!s) return;
        s.pinned = !s.pinned;
        await this.set(list);
    }

    async unread(id) {
        const list = this.all();
        const s = list.find(x => x.id === id);
        if (!s) return;
        s.unread = !s.unread;
        await this.set(list);
    }

    /**
     * "Archive" a session — issues #165, #169.
     *
     * Behaviour evolution:
     *   pre-#165 : soft-hide toggle (flip `archived`, disappear from list).
     *   #165/#166: render to Markdown + soft-hide (export AND hide).
     *   #169     : pure export. Render to Markdown, leave session state
     *              completely untouched — it stays in the sidebar, stays
     *              the active session, can be archived again to produce
     *              another snapshot.
     *
     * Contract:
     *   - exportSessionToMarkdown returns absolute path → toast + done.
     *   - returns null (user cancelled folder picker / save dialog) → silent.
     *   - throws → toast error; no state change.
     *
     * Session state (`archived` flag, current sessionId, list ordering) is
     * never mutated by this method.
     */
    async archive(id) {
        const s = this.all().find(x => x.id === id);
        if (!s) return;
        this._hydrate(s);

        let savedPath = null;
        try {
            const { exportSessionToMarkdown } = require('./archive-export');
            savedPath = await exportSessionToMarkdown(s);
        } catch (err) {
            const msg = (err && err.message) || String(err);
            vscode.window.showErrorMessage(tf('archiveFailed', { msg }));
            return;
        }
        if (!savedPath) return; // user cancelled

        this._notifyArchived(savedPath);
    }

    /**
     * Show the bottom-right toast with "Open" / "Reveal in Explorer" buttons.
     * Path display is workspace-relative when possible so users see
     *   ".deep-copilot/archives/20260526-….md"
     * instead of a long absolute path. Delegates the relativisation to
     * `findContainingFolder` so multi-root + nested-root cases stay correct.
     */
    _notifyArchived(absPath) {
        const { findContainingFolder } = require('../utils/paths');
        const hit = findContainingFolder(absPath);
        const display = hit ? hit.rel : absPath;

        const openLabel   = t('archiveOpenFile');
        const revealLabel = t('archiveRevealInOS');
        // `showInformationMessage` already returns a thenable, so we can
        // chain `.then()` directly. We still attach `.catch()` defensively
        // because the action handler itself is async and may reject if a
        // command call throws synchronously before reaching our try/catch.
        vscode.window.showInformationMessage(
            tf('archiveSaved', { path: display }), openLabel, revealLabel,
        ).then(async (choice) => {
            if (!choice) return;
            const uri = vscode.Uri.file(absPath);
            try {
                if (choice === openLabel) {
                    await vscode.window.showTextDocument(uri);
                } else if (choice === revealLabel) {
                    await vscode.commands.executeCommand('revealFileInOS', uri);
                }
            } catch (err) {
                const msg = (err && err.message) || String(err);
                vscode.window.showWarningMessage(tf('archiveOpenFailed', { msg }));
            }
        }, () => { /* swallow toast-promise rejection, if any */ });
    }

    // ─── Auto-naming ────────────────────────────────────────────────────────

    /**
     * Attempt to name a session from its first turn.
     * @param {() => Promise<string>} getApiKey
     * @param {() => string}          getApiBase
     */
    async maybeAutoName(sid, userText, asstText, getApiKey, getApiBase) {
        const list = this.all();
        const s = list.find(x => x.id === sid);
        if (!s) return;
        if (s.msgCount > 2) return; // only name on first turn
        if (!String(userText || '').trim() && !String(asstText || '').trim()) return;
        const originalPrefix = (userText || '').slice(0, 40);
        if (s.title && s.title !== originalPrefix && s.title !== t('sessionUntitled')) return;

        let title = null;

        // LLM-powered title (tiny non-streaming call).
        try {
            const apiKey = await getApiKey();
            if (apiKey) title = await this._llmTitle(apiKey, getApiBase(), userText, asstText);
        } catch (_) { /* fall through */ }

        // Heuristic fallback.
        if (!title) {
            const stripCode = (txt) => String(txt || '')
                .replace(/```[\s\S]*?```/g, ' ')
                .replace(/`[^`]*`/g, ' ');
            const firstSentence = (txt) => {
                const cleaned = stripCode(txt).replace(/\s+/g, ' ').trim();
                if (!cleaned) return '';
                const m = cleaned.match(/^(.{8,80}?)([。.!?！？\n]|$)/);
                return m ? m[1].trim() : cleaned.slice(0, 60);
            };
            title = firstSentence(asstText);
            if (title.length < 8) title = firstSentence(userText);
            title = title.slice(0, TITLE_MAX_CHARS).trim();
        }

        if (!title) return;
        s.title = title;
        s.updatedAt = Date.now();
        await this.set(list);
    }

    /** Fire a tiny non-streaming API call to get a short (≤ TITLE_MAX_CHARS) session title. */
    async _llmTitle(apiKey, baseUrl, userText, asstText) {
        const https = require('https');
        const http  = require('http');
        const base  = (baseUrl || 'https://api.deepseek.com').replace(/\/$/, '');
        const urlObj = new URL('/chat/completions', base);
        const isHttps = urlObj.protocol === 'https:';

        const strip = (t) => String(t || '')
            .replace(/```[\s\S]*?```/g, '')
            .replace(/`[^`]*`/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 300);

        const prompt =
            'Summarize the topic of the conversation below as a short title of at most 6 words. ' +
            'Write the title in the same language as the conversation. ' +
            'Output only the title, with no punctuation, no quotes and no explanation:\n' +
            `User: ${strip(userText)}\nAssistant: ${strip(asstText)}`;

        const body = JSON.stringify({
            model: 'deepseek-flash',
            messages: [{ role: 'user', content: prompt }],
            stream: false, max_tokens: 20, temperature: 0.3,
        });

        return new Promise((resolve) => {
            const mod = isHttps ? https : http;
            const req = mod.request({
                hostname: urlObj.hostname,
                port:     urlObj.port || (isHttps ? 443 : 80),
                path:     urlObj.pathname + (urlObj.search || ''),
                method:   'POST',
                headers: {
                    'Authorization':  `Bearer ${apiKey}`,
                    'Content-Type':   'application/json',
                    'Content-Length': Buffer.byteLength(body),
                },
                timeout: 8000,
            }, (res) => {
                let raw = '';
                res.on('data', (d) => { raw += d; });
                res.on('end', () => {
                    try {
                        const data = JSON.parse(raw);
                        const text = (data?.choices?.[0]?.message?.content || '').trim();
                        const clean = text
                            .replace(/["""''「」『』【】《》<>（）()\[\]{}\.\!\?。！？，,、；;：:\-—]/g, '')
                            .split('\n')[0]
                            .replace(/\s+/g, ' ')
                            .trim()
                            .slice(0, TITLE_MAX_CHARS);
                        resolve(clean || null);
                    } catch (_) { resolve(null); }
                });
            });
            req.on('error',   () => resolve(null));
            req.on('timeout', () => { req.destroy(); resolve(null); });
            req.write(body);
            req.end();
        });
    }
}

module.exports = { SessionStore, _dropOrphanToolCallGroups, _userPromptIndices, _editTargetIndex, _editDroppedTurns };
