// Session storage: the heavy half of a session record, one NDJSON file per session.
//
// The index (ids, titles, counts, flags) stays in globalState — it is small, synchronous and
// shared between windows. Everything that grows without bound lives here, on disk, and is read
// only when a session is opened or a turn starts.
//
// File layout (one record per line):
//   {"__v":1}
//   {"t":"au","m":{"content":"…"}}                     api: user
//   {"t":"aa","m":{"content":"…","tool_calls":[…]}}     api: assistant
//   {"t":"at","m":{"content":"…","tool_call_id":"…"}}   api: tool
//   {"t":"pu","m":{"text":"…","ts":…}}                  panel: user
//   {"t":"pa","m":{"text":"…","thoughts":"…","ts":…}}   panel: assistant
//   {"t":"ps","m":{"text":"…","compacted":…,"ts":…}}    panel: summary card
'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Logger } = require('../logger');

const HEADER = { __v: 1 };
const VALID_ID = /^[A-Za-z0-9_-]+$/;

// api role → tag, and back. Panel has its own set: the summary card is not an api role.
const API_TAGS = { user: 'au', assistant: 'aa', tool: 'at' };
const TAG_ROLES = { au: 'user', aa: 'assistant', at: 'tool', pu: 'user', pa: 'assistant', ps: 'summary' };

// Fields the payload format knows about. Anything else is dropped — but said out loud, once per
// key, because a field that silently disappears is worse than one that fails to load. Keys starting
// with `_` are internal markers (e.g. `_cacheFrozen`, set by the compactor): they are persisted
// verbatim and stripped before the HTTP call by providers/index.js, so they must survive a reload.
const API_KEYS = new Set(['content', 'tool_calls', 'tool_call_id', 'reasoning_content']);
const PANEL_KEYS = new Set(['text', 'thoughts', 'compacted', 'ts']);
const _warned = new Set();

function _warnUnknown(kind, key) {
    const id = kind + '.' + key;
    if (_warned.has(id)) return;
    _warned.add(id);
    Logger.info('SESSION_PAYLOAD_UNKNOWN_FIELD', { kind, field: key });
}

function encodeApiMessage(m) {
    const tag = API_TAGS[m && m.role];
    if (!tag) return null;
    const out = {};
    for (const k of Object.keys(m)) {
        if (k === 'role') continue;
        if (!API_KEYS.has(k) && !k.startsWith('_')) { _warnUnknown('api', k); continue; }
        out[k] = m[k];
    }
    return { t: tag, m: out };
}

function encodePanelMessage(m) {
    const map = { user: 'pu', assistant: 'pa', summary: 'ps' };
    const tag = map[m && m.role];
    if (!tag) return null;
    const out = {};
    for (const k of Object.keys(m)) {
        if (k === 'role') continue;
        if (!PANEL_KEYS.has(k) && !k.startsWith('_')) { _warnUnknown('panel', k); continue; }
        out[k] = m[k];
    }
    return { t: tag, m: out };
}

function decodeRecord(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const role = TAG_ROLES[rec.t];
    if (!role) {
        Logger.info('SESSION_PAYLOAD_UNKNOWN_TAG', { tag: rec.t });
        return null;
    }
    return { role, ...(rec.m || {}) };
}

/** Key order is irrelevant for equality: sort it before comparing a decoded record with its source. */
function canonical(v) {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === 'object') {
        const out = {};
        for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
        return out;
    }
    return v;
}

class SessionStorage {
    constructor(dir) {
        this._dir = path.join(dir, 'sessions');
        this._cache = new Map();   // sid → { panel, api, torn }
    }

    _file(sid) {
        if (!VALID_ID.test(String(sid || ''))) throw new Error('invalid session id: ' + sid);
        return path.join(this._dir, sid + '.ndjson');
    }

    async ensureDir() {
        await fsp.mkdir(this._dir, { recursive: true });
    }

    _parse(text) {
        const panel = [];
        const api = [];
        let torn = false;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (!line) continue;
            let rec;
            try { rec = JSON.parse(line); } catch {
                // A line that will not parse at the very end was cut mid-write. Anything else is
                // real corruption and is dropped the same way, but without the torn flag.
                if (i === lines.length - 1) torn = true;
                Logger.info('SESSION_PAYLOAD_TORN', { index: i, torn });
                continue;
            }
            if (rec.__v !== undefined) continue;
            const m = decodeRecord(rec);
            if (!m) continue;
            if (rec.t.startsWith('p')) panel.push(m);
            else api.push(m);
        }
        return { panel, api, torn };
    }

    readSync(sid) {
        const c = this._cache.get(sid);
        if (c) {
            let st = null;
            try { st = fs.statSync(this._file(sid)); } catch { /* gone */ }
            if ((st && this._same(st, c.stat)) || (!st && c.missing)) return c;
            // The file changed under us (another window): fall through and parse it again.
        }
        let text = '';
        let missing = false;
        let stat = null;
        try {
            stat = fs.statSync(this._file(sid));
            text = fs.readFileSync(this._file(sid), 'utf8');
        } catch { missing = true; }
        if (!missing) Logger.info('SESSION_CACHE_MISS', { sid, bytes: stat ? stat.size : 0 });
        const parsed = { ...this._parse(text), missing, stat: stat && { size: stat.size, mtimeMs: stat.mtimeMs } };
        this._cache.set(sid, parsed);
        return parsed;
    }

    async read(sid) {        const c = this._cache.get(sid);
        if (c) {
            let st = null;
            try { st = await fsp.stat(this._file(sid)); } catch { /* gone */ }
            if ((st && this._same(st, c.stat)) || (!st && c.missing)) return c;
        }
        let text = '';
        let missing = false;
        let stat = null;
        try {
            stat = await fsp.stat(this._file(sid));
            text = await fsp.readFile(this._file(sid), 'utf8');
        } catch { missing = true; }
        const parsed = { ...this._parse(text), missing, stat: stat && { size: stat.size, mtimeMs: stat.mtimeMs } };
        this._cache.set(sid, parsed);
        return parsed;
    }

    _same(st, snap) {
        return !!(st && snap && st.size === snap.size && st.mtimeMs === snap.mtimeMs);
    }

    async _writeAtomic(file, text) {
        const tmp = file + '.' + process.pid + '.tmp';
        await fsp.writeFile(tmp, text, 'utf8');
        await fsp.rename(tmp, file);
    }

    _recordsText(panel, api) {
        const lines = [JSON.stringify(HEADER)];
        for (const m of api) {
            const r = encodeApiMessage(m);
            if (r) lines.push(JSON.stringify(r));
        }
        for (const m of panel) {
            const r = encodePanelMessage(m);
            if (r) lines.push(JSON.stringify(r));
        }
        return lines.join('\n') + '\n';
    }

    /**
     * Replace the whole file. If another window appended since we read it, its records are merged
     * onto ours instead of being replaced: the rewrite may drop a compacted head, but it must not
     * drop a turn somebody else just wrote. Optimistic, no lock file.
     */
    async rewrite(sid, { panel, api }) {
        await this.ensureDir();
        const file = this._file(sid);
        const cached = this._cache.get(sid);
        let merged = { panel: panel || [], api: api || [] };

        const snap = cached && cached.stat;
        if (snap) {
            let now = null;
            try { now = await fsp.stat(file); } catch { /* missing: write fresh */ }
            if (now && !this._same(now, snap)) {
                const fresh = this._parse(await fsp.readFile(file, 'utf8'));
                const tailPanel = fresh.panel.slice(cached.panel.length);
                const tailApi = fresh.api.slice(cached.api.length);
                if (tailPanel.length || tailApi.length) {
                    Logger.info('SESSION_REWRITE_MERGED', { sid, panel: tailPanel.length, api: tailApi.length });
                    merged = { panel: merged.panel.concat(tailPanel), api: merged.api.concat(tailApi) };
                }
                // Deliberately one check, not a retry loop: a merge followed by another stat could
                // pull in records that our own merge already copied, and duplicates are worse than
                // the narrow window between this stat and the rename below.
            }
        }

        await this._writeAtomic(file, this._recordsText(merged.panel, merged.api));
        let st = null;
        try { st = await fsp.stat(file); } catch { /* keep the cache without a snapshot */ }
        this._cache.set(sid, {
            panel: merged.panel.slice(), api: merged.api.slice(), torn: false,
            stat: st && { size: st.size, mtimeMs: st.mtimeMs },
        });
    }

    async append(sid, { panel = [], api = [] }) {
        // Load first: without a snapshot the tail alone would be written over the file and the
        // history above it lost. `read` returns the cache when it is still valid.
        const cached = await this.read(sid);
        const file = this._file(sid);
        if (cached.torn) {
            // Torn tail: appending would glue a new line to the cut one. Rewrite instead.
            await this.rewrite(sid, { panel: cached.panel.concat(panel), api: cached.api.concat(api) });
            return;
        }
        await this.ensureDir();
        const lines = [];
        for (const m of api) {
            const r = encodeApiMessage(m);
            if (r) lines.push(JSON.stringify(r));
        }
        for (const m of panel) {
            const r = encodePanelMessage(m);
            if (r) lines.push(JSON.stringify(r));
        }
        if (!lines.length) return;
        let stat = null;
        try { stat = await fsp.stat(file); } catch { /* missing */ }
        if (!stat) {
            await this.rewrite(sid, { panel: cached.panel.concat(panel), api: cached.api.concat(api) });
            return;
        }
        await fsp.appendFile(file, lines.join('\n') + '\n', 'utf8');
        cached.panel = cached.panel.concat(panel);
        cached.api = cached.api.concat(api);
        cached.torn = false;
        try {
            const st = await fsp.stat(file);
            cached.stat = { size: st.size, mtimeMs: st.mtimeMs };
        } catch { /* the next rewrite will compare against nothing and simply write */ }
    }

    async remove(sid) {
        this._cache.delete(sid);
        try { await fsp.unlink(this._file(sid)); } catch { /* already gone */ }
    }

    async copy(from, to) {
        const src = await this.read(from);
        await this.rewrite(to, { panel: src.panel, api: src.api });
    }

    async list() {
        try {
            const names = await fsp.readdir(this._dir);
            return names.filter((n) => n.endsWith('.ndjson')).map((n) => n.slice(0, -'.ndjson'.length));
        } catch { return []; }
    }

    /** Keep only the given sessions in memory — called when the user switches sessions. */
    dropExcept(ids) {
        const keep = new Set(ids);
        for (const sid of Array.from(this._cache.keys())) {
            if (!keep.has(sid)) this._cache.delete(sid);
        }
    }

    async ageMs(sid) {
        try {
            const st = await fsp.stat(this._file(sid));
            return Math.max(0, Date.now() - st.mtimeMs);
        } catch { return null; }
    }

    async totalBytes() {
        let sum = 0;
        for (const sid of await this.list()) {
            try { sum += (await fsp.stat(this._file(sid))).size; } catch { /* skip */ }
        }
        return sum;
    }
}

module.exports = { SessionStorage, encodeApiMessage, encodePanelMessage, decodeRecord, canonical, VALID_ID, HEADER };
