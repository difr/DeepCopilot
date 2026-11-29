// Checks _loadSession (sliced out of provider.js) against fake runs/store: the
// restore-then-replay order, the no-run case, and the mid-delay session switch.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/chat/provider.js'), 'utf8');
const from = src.indexOf('    async _loadSession(id) {');
const to   = src.indexOf('    // Issue #142 P3-1: user-initiated `/compact [focus]` command.');
if (from < 0 || to < 0) throw new Error('_loadSession not found');
const Klass = new Function('return class {' + src.slice(from, to) + '};')();

function makeProvider(runs, activeSid) {
    const sent = [];
    const store = {
        sessionId: activeSid,
        load: async (...args) => {
            const [id, opts] = args;
            store.loaded = { id, optsPassed: args.length > 1 };
            // The real store posts this itself and reads busy from the run map;
            // _loadSession only starts the replay, and must pass no options.
            sent.push({ type: 'sessionLoaded', id });
        },
    };
    const host = Object.assign(new Klass(), {
        _runs: runs,
        _store: store,
        _post: (m) => sent.push(m),
        // `_loadSession` reports the opened session's pending edits; this stand is about replay.
        _pendingItems: () => [],
        _sent: sent,
        _loaded: () => store.loaded,
    });
    return host;
}

(async () => {
    const events = [{ type: 'streamDelta', text: 'x' }, { type: 'toolCall', name: 'read' }];
    const run = { sessionId: 'A', busy: true, events: events.slice() };

    // 1. Restore, then replay inside the envelope; busy comes from the live run.
    let p = makeProvider(new Map([['A', run]]), 'A');
    await p._loadSession('A');
    await new Promise((r) => setTimeout(r, 20));
    console.log('restore+replay:', p._sent.map((m) => m.type).join(' -> '));
    console.log('opts not passed:', JSON.stringify(p._loaded()), '(expect optsPassed: false)');

    // 2. No live run: just the restored history, no envelope.
    p = makeProvider(new Map(), 'B');
    await p._loadSession('B');
    await new Promise((r) => setTimeout(r, 20));
    console.log('no run        :', p._sent.map((m) => m.type).join(' -> '), '(expect sessionLoaded only)');

    // 3. Session switched during the 0-ms delay: close the envelope, keep the events.
    p = makeProvider(new Map([['A', run]]), 'A');
    const pending = p._loadSession('A');
    p._store.sessionId = 'C';
    await pending;
    await new Promise((r) => setTimeout(r, 20));
    console.log('switched      :', p._sent.map((m) => m.type).join(' -> '), '| events kept:', run.events.length);
})();
