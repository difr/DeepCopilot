// Stand: session payloads on disk (NDJSON) and the index that stays in globalState.
// Uses a throwaway directory under tmp/ and a fake Memento, so nothing real is touched.
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..');
const _load = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return require(path.join(ROOT, 'scripts', '_vscode-stub.js'));
    return _load.call(this, request, parent, isMain);
};

const { initRegistry } = require(path.join(ROOT, 'src', 'providers'));
initRegistry([path.join(ROOT, 'src', 'providers')]);
const { SessionStore } = require(path.join(ROOT, 'src', 'chat', 'session-store.js'));
const { SessionStorage } = require(path.join(ROOT, 'src', 'chat', 'session-storage.js'));

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 300)));
    if (!cond) fails++;
}

function fakeGs(initial = {}) {
    const m = new Map(Object.entries(initial));
    return {
        _m: m,
        get(k, d) { return m.has(k) ? m.get(k) : d; },
        async update(k, v) { m.set(k, v); },
    };
}
const created = [];
function tempDir(tag) {
    const dir = path.join(ROOT, 'tmp', 'storage-' + tag + '-' + Date.now().toString(36));
    fs.mkdirSync(dir, { recursive: true });
    created.push(dir);
    return dir;
}
const api1 = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
const panel1 = [{ role: 'user', text: 'hi', ts: 1 }, { role: 'assistant', text: 'hello', thoughts: '', ts: 2 }];

(async () => {
    /* ── 1. Storage: append, read back, roles decoded, tags on disk ──────────────────────── */
    {
        const dir = tempDir('roundtrip');
        const st = new SessionStorage(dir);
        await st.append('s_1', { panel: panel1, api: api1 });
        const raw = fs.readFileSync(path.join(dir, 'sessions', 's_1.ndjson'), 'utf8');
        ok('the file starts with a header', raw.startsWith('{"__v":1}\n'));
        ok('roles are stored as tags', raw.includes('"t":"au"') && raw.includes('"t":"aa"'), raw);
        ok('no role field on disk', !raw.includes('"role"'));
        const back = await st.read('s_1');
        ok('the api history round-trips', back.api.length === 2 && back.api[0].role === 'user'
            && back.api[1].content === 'hello', JSON.stringify(back.api));
        ok('the panel round-trips', back.panel.length === 2 && back.panel[1].text === 'hello');

        const before = raw;
        await st.append('s_1', { panel: [{ role: 'user', text: 'again', ts: 3 }], api: [{ role: 'user', content: 'again' }] });
        const grown = fs.readFileSync(path.join(dir, 'sessions', 's_1.ndjson'), 'utf8');
        ok('a second turn appends, not rewrites', grown.startsWith(before) && grown.length > before.length);

        await st.append('s_1', { panel: [], api: [{ role: 'tool', content: 'x', tool_call_id: 'c1', _cacheFrozen: true }] });
        const frozen = await st.read('s_1');
        ok('internal `_` markers survive a round-trip', frozen.api[frozen.api.length - 1]._cacheFrozen === true);
    }

    /* ── 2. Torn tail, missing file, delete, copy, unknown tag ───────────────────────────── */
    {
        const dir = tempDir('edges');
        const st = new SessionStorage(dir);
        await st.rewrite('s_2', { panel: panel1, api: api1 });
        const file = path.join(dir, 'sessions', 's_2.ndjson');
        fs.appendFileSync(file, '{"t":"au","m":{"conte'); // cut mid-write
        const torn = await st.read('s_2');
        ok('a torn tail is dropped, not thrown', torn.api.length === 2 && torn.torn === true, JSON.stringify(torn.torn));
        await st.append('s_2', { panel: [{ role: 'user', text: 'after', ts: 9 }], api: [{ role: 'user', content: 'after' }] });
        const healed = await st.read('s_2');
        ok('the next write heals the file', healed.api.length === 3 && healed.api[2].content === 'after' && !healed.torn);

        const missing = await new SessionStorage(tempDir('empty')).read('s_none');
        ok('a missing file reads as empty history', missing.api.length === 0 && missing.missing === true);

        await st.copy('s_2', 's_3');
        const copy = await st.read('s_3');
        ok('fork copies the payload', copy.api.length === 3 && copy.panel.length === 3);
        await st.remove('s_3');
        ok('delete removes the file', !(await st.list()).includes('s_3'));

        fs.appendFileSync(file, JSON.stringify({ t: 'zz', m: {} }) + '\n');
        const unknown = await st.read('s_2');
        ok('an unknown tag is skipped, the rest survives', unknown.api.length === 3, JSON.stringify(unknown.api.length));
    }

    /* ── 2b. Optimistic rewrite: a foreign append is merged, not dropped ─────────────────── */
    {
        const dir = tempDir('merge');
        const a = new SessionStorage(dir);
        await a.rewrite('s_m', { panel: panel1, api: api1 });
        const b = new SessionStorage(dir);
        await b.append('s_m', { panel: [{ role: 'user', text: 'foreign', ts: 5 }],
                                api: [{ role: 'user', content: 'foreign' }] });
        // A still holds its stale snapshot; its rewrite (a compaction, say) must keep B's turn.
        await a.rewrite('s_m', { panel: [panel1[0]], api: [api1[0]] });
        const merged = await new SessionStorage(dir).read('s_m');
        ok('a foreign append survives our rewrite', merged.api.some((m) => m.content === 'foreign'),
            JSON.stringify(merged.api));

        const st = new SessionStorage(dir);
        await st.read('s_m');
        fs.appendFileSync(path.join(dir, 'sessions', 's_m.ndjson'),
            JSON.stringify({ t: 'pu', m: { text: 'external', ts: 6 } }) + '\n');
        ok('the cache notices an external append', (await st.read('s_m')).panel.some((m) => m.text === 'external'));
    }

    /* ── 3. Store on disk: index has no arrays, load paths read the file ─────────────────── */
    {
        const dir = tempDir('store');
        const gs = fakeGs();
        const posts = [];
        const store = new SessionStore(gs, {
            dir, getCurrentWs: () => 'W', post: (m) => posts.push(m), getBusy: () => false, onDeleteRun: () => {},
        });
        await store._ready;
        const id = await store.ensure('hello');
        await store.append(id, 'hello', 'world', '', { prompt_tokens: 10, completion_tokens: 2 }, api1);
        const index = gs.get('deepseekAgent.sessions');
        ok('the index carries no messages', index.length === 1
            && index[0].messages === undefined && index[0].apiMessages === undefined, JSON.stringify(index[0]).slice(0, 200));
        ok('the metadata is there', index[0].msgCount === 2 && !!index[0].preview, JSON.stringify(index[0]).slice(0, 200));
        ok('loadApiMessages reads the file', store.loadApiMessages(id).length === 2
            && store.loadApiMessages(id)[0].role === 'user');
        const beforeUpdated = index[0].updatedAt;
        const beforeFile = fs.readFileSync(path.join(dir, 'sessions', id + '.ndjson'), 'utf8');
        posts.length = 0;
        await store.rename(id, 'renamed');
        const delta = posts.filter((m) => m.type === 'sessions').pop();
        ok('a write refreshes the sidebar by itself', posts.some((m) => m.type === 'sessions'));
        ok('and it sends only what changed', !!delta && !delta.full
            && delta.changed.length === 1 && delta.changed[0].id === id,
            JSON.stringify(delta && Object.keys(delta)));
        ok('rename does not touch the file', fs.readFileSync(path.join(dir, 'sessions', id + '.ndjson'), 'utf8') === beforeFile);
        ok('rename does not bump updatedAt', gs.get('deepseekAgent.sessions')[0].updatedAt === beforeUpdated);
        ok('rename lands in the index', gs.get('deepseekAgent.sessions')[0].title === 'renamed');
        await store.delete(id);
        ok('delete takes the file with it', !fs.existsSync(path.join(dir, 'sessions', id + '.ndjson')));
    }

    /* ── 4. Migration v1 → v2: files, index, idempotency ─────────────────────────────────── */
    {
        const dir = tempDir('migrate');
        const blob = [
            { id: 's_a', title: 'A', ws: 'W', createdAt: 1, updatedAt: 2, messages: panel1, apiMessages: api1 },
            { id: 's_b', title: 'B', ws: 'W', createdAt: 1, updatedAt: 1, messages: [], apiMessages: api1 },
        ];
        const gs = fakeGs({ 'deepseekAgent.sessions': blob });
        const store = new SessionStore(gs, {
            dir, getCurrentWs: () => 'W', post: () => {}, getBusy: () => false, onDeleteRun: () => {},
        });
        await store._ready;
        const index = gs.get('deepseekAgent.sessions');
        ok('migration leaves an index of two', Array.isArray(index) && index.length === 2
            && index.every((s) => s.messages === undefined && s.apiMessages === undefined));
        ok('migration writes both payloads', fs.existsSync(path.join(dir, 'sessions', 's_a.ndjson'))
            && fs.existsSync(path.join(dir, 'sessions', 's_b.ndjson')));
        ok('migration keeps the api history', (await new SessionStorage(dir).read('s_a')).api.length === 2);
        ok('the version flag is set', gs.get('deepseekAgent.sessionsVersion') === 2);

        await store.append('s_a', 'next', 'turn', '', null, [...api1, { role: 'user', content: 'next' }]);
        ok('a turn appends after the migration', (await new SessionStorage(dir).read('s_a')).api.length === 3);

        const again = new SessionStore(gs, {
            dir, getCurrentWs: () => 'W', post: () => {}, getBusy: () => false, onDeleteRun: () => {},
        });
        await again._ready;
        ok('a second launch does not re-migrate', gs.get('deepseekAgent.sessions').length === 2
            && (await new SessionStorage(dir).read('s_a')).api.length === 3, '');
    }

    /* ── 5b. A mismatch on read-back aborts the migration and keeps the blob ───────────── */
    {
        const dir = tempDir('verifyfail');
        const gs = fakeGs({ 'deepseekAgent.sessions': [
            { id: 's_x', title: 'X', ws: 'W', updatedAt: 1, messages: panel1, apiMessages: api1 },
        ]});
        const proto = SessionStorage.prototype;
        const realRewrite = proto.rewrite;
        proto.rewrite = function (sid, payload) {
            // Drop the last api record: the read-back then differs from the source.
            return realRewrite.call(this, sid, { panel: payload.panel, api: payload.api.slice(0, -1) });
        };
        const store = new SessionStore(gs, {
            dir, getCurrentWs: () => 'W', post: () => {}, getBusy: () => false, onDeleteRun: () => {},
        });
        let failure = null;
        try { await store.ready(); } catch (e) { failure = e; }
        proto.rewrite = realRewrite;
        ok('a mismatch aborts the migration', !!failure && /verify mismatch/.test(failure.message),
            failure && failure.message);
        const blob = gs.get('deepseekAgent.sessions');
        ok('a mismatch leaves the blob in place', Array.isArray(blob[0].apiMessages) && blob[0].apiMessages.length === 2,
            JSON.stringify(blob[0]).slice(0, 120));
        ok('a mismatch does not set the version', gs.get('deepseekAgent.sessionsVersion') === undefined);

        await store.retryMigration();
        ok('a retry migrates once the failure is gone', gs.get('deepseekAgent.sessionsVersion') === 2
            && gs.get('deepseekAgent.sessions')[0].apiMessages === undefined);
        ok('and the file holds the session now', (await new SessionStorage(dir).read('s_x')).api.length === 2);
        ok('ready() resolves after a successful retry', await store.ready().then(() => true, () => false));
    }

    /* ── 5c. Switching sessions drops the rest of the cache ────────────────────────────── */
    {
        const dir = tempDir('evict');
        const st = new SessionStorage(dir);
        await st.rewrite('s_a', { panel: panel1, api: api1 });
        await st.rewrite('s_b', { panel: panel1, api: api1 });
        await st.read('s_a');
        await st.read('s_b');
        st.dropExcept(['s_a']);
        ok('switching sessions drops the rest of the cache', st._cache.has('s_a') && !st._cache.has('s_b'));
    }

    /* ── 6. Startup reconcile: orphans removed, entries without a file marked ──────────── */    {
        const dir = tempDir('reconcile');
        const gs = fakeGs({
            'deepseekAgent.sessionsVersion': 2,
            'deepseekAgent.sessions': [
                { id: 's_gone', title: 'Gone', ws: 'W', updatedAt: 1 },
                { id: 's_alive', title: 'Alive', ws: 'W', updatedAt: 2 },
            ],
        });
        const seed = new SessionStorage(dir);
        await seed.rewrite('s_alive', { panel: panel1, api: api1 });
        await seed.rewrite('s_orphan', { panel: [], api: [] });
        const old = new Date(Date.now() - 20 * 60_000);
        fs.utimesSync(path.join(dir, 'sessions', 's_orphan.ndjson'), old, old);
        await seed.rewrite('s_fresh', { panel: [], api: [] }); // just written: another window may be mid-save
        const store = new SessionStore(gs, {
            dir, getCurrentWs: () => 'W', post: () => {}, getBusy: () => false, onDeleteRun: () => {},
        });
        await store._ready;
        const idx = gs.get('deepseekAgent.sessions');
        ok('an entry without a file is marked missing', idx.find((s) => s.id === 's_gone').missing === true);
        ok('a healthy entry is not marked', !idx.find((s) => s.id === 's_alive').missing);
        ok('an orphan file is removed', !(await seed.list()).includes('s_orphan'));
        ok('a fresh orphan survives the pass', (await seed.list()).includes('s_fresh'));
    }

    /* ── 6b. A turn clears the missing flag once the payload exists ─────────────────────── */
    {
        const dir = tempDir('missingflag');
        const gs = fakeGs({
            'deepseekAgent.sessionsVersion': 2,
            'deepseekAgent.sessions': [{ id: 's_miss', title: 'M', ws: 'W', updatedAt: 1, msgCount: 2 }],
        });
        const store = new SessionStore(gs, {
            dir, getCurrentWs: () => 'W', post: () => {}, getBusy: () => false, onDeleteRun: () => {},
        });
        await store._ready;
        ok('a session without a file starts marked', gs.get('deepseekAgent.sessions')[0].missing === true);
        await store.append('s_miss', 'q', 'a', '', null, api1);
        ok('a turn clears the missing flag', gs.get('deepseekAgent.sessions')[0].missing === undefined);
    }

    /* ── 5b. No cap: a hundred and twenty sessions all stay in the index ────────────────── */
    {
        const dir = tempDir('cap');
        const gs = fakeGs();
        const store = new SessionStore(gs, {
            dir, getCurrentWs: () => 'W', post: () => {}, getBusy: () => false, onDeleteRun: () => {},
        });
        await store._ready;
        const list = [];
        for (let i = 0; i < 120; i++) {
            list.push({ id: 's_cap_' + i, title: 't' + i, ws: 'W', updatedAt: i, msgCount: 0 });
        }
        await store.set(list);
        ok('every session stays in the index', gs.get('deepseekAgent.sessions').length === 120);
    }

    /* ── 5. The index stays small regardless of history ─────────────────────────────────── */
    {
        const dir = tempDir('size');
        const gs = fakeGs();
        const store = new SessionStore(gs, {
            dir, getCurrentWs: () => 'W', post: () => {}, getBusy: () => false, onDeleteRun: () => {},
        });
        await store._ready;
        for (let i = 0; i < 30; i++) {
            const id = 's_' + i;
            await store.append(id, 'q' + i, 'a' + i, '', null, api1);
        }
        const size = Buffer.byteLength(JSON.stringify(gs.get('deepseekAgent.sessions')));
        ok('the index stays far below 1 MB', size < 1_000_000, String(size));
    }

    for (const d of created) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
