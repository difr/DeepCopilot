// Checks the workspace-aware session pick with a stubbed host: `workspaceSession`
// and `load`-activation sliced out of the real session-store.js.
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../../src/chat/session-store.js'), 'utf8');
const from = src.indexOf('    /**\n     * Session to open for the current workspace');
const to   = src.indexOf('    /** Ensure a session exists and return its id.');
if (from < 0 || to < 0) throw new Error('workspace-session helpers not found');

const from2 = src.indexOf('    async load(id) {');
const to2   = src.indexOf('    async newSession()');
if (from2 < 0 || to2 < 0) throw new Error('load() not found');
const Klass = new Function('return class {' + src.slice(from, to) + src.slice(from2, to2) + '};')();

function makeStore(sessions, ws, storedOrder) {
    const sent = [];
    const host = Object.assign(new Klass(), {
        sessionId: null,
        _getCurrentWs: () => ws,
        all: () => (storedOrder || sessions).slice(),   // stub: no sorting of its own
        set: async (list) => { host._saved = list; },
        postList: () => {},
        _post: (m) => sent.push(m),
        _getBusy: (id) => host._busyId === id,
        _hydrate: (x) => x,   // storage is out of scope here: the sliced load() only needs the call
        preload: async () => {},
        _sent: sent,
    });
    return host;
}

// A: in X, updated long ago but opened last;  C: in X, updated recently.
const A = { id: 'A', ws: 'X', updatedAt: 100, lastOpenedAt: 900, messages: [] };
const C = { id: 'C', ws: 'X', updatedAt: 800, messages: [] };
const B = { id: 'B', ws: 'Y', updatedAt: 999, messages: [] };
const ARCH = { id: 'Z', ws: 'X', updatedAt: 1000, archived: true, messages: [] };

// 1. The workspace's own last-activated session wins, even over a newer one.
let s = makeStore([A, C, B, ARCH], 'X');
console.log('ws=X, A opened last ->', (s.workspaceSession() || {}).id, '(expect A)');

// 2. Nothing activated yet: the most recently updated of this workspace.
s = makeStore([{ ...A, lastOpenedAt: undefined }, C, B, ARCH], 'X');
console.log('ws=X, none opened   ->', (s.workspaceSession() || {}).id, '(expect C, never B)');

// 3. Another workspace is never picked, even when it is the newest overall.
s = makeStore([A, C, B, ARCH], 'Y');
console.log('ws=Y                ->', (s.workspaceSession() || {}).id, '(expect B)');

// 4. Unknown workspace: empty view instead of someone else's chat.
s = makeStore([A, C, B, ARCH], 'Z');
console.log('ws=Z                ->', s.workspaceSession(), '(expect null)');

// 5. Archived sessions are ignored.
s = makeStore([ARCH], 'X');
console.log('only archived       ->', s.workspaceSession(), '(expect null)');

// 6. Stored order must not matter (the reason for sorting inside the helper).
s = makeStore([C, B, A], 'X');
console.log('shuffled order      ->', (s.workspaceSession() || {}).id, '(expect A)');

// 7. Opening a session activates it: the real load() sets lastOpenedAt and persists.
s = makeStore([A, C], 'X');
const before = A.lastOpenedAt;
(async () => {
    await s.load('A');
    console.log('activation          -> sessionId:', s.sessionId, '| lastOpenedAt moved:', A.lastOpenedAt > before, '| persisted:', !!s._saved);

    // 8. A reopened panel gets the session back, and the store reads busy itself.
    s = makeStore([A, C], 'X');
    s._busyId = 'A';
    await s.load('A');
    const first = s._sent.filter((m) => m.type === 'sessionLoaded').pop();
    console.log('busy from the run   -> id:', first && first.id, '| busy:', first && first.busy, '(expect A, true)');

    // 9. A session with no live run comes back without a spinner.
    s._busyId = null;
    await s.load('C');
    const second = s._sent.filter((m) => m.type === 'sessionLoaded').pop();
    console.log('idle session        -> id:', second && second.id, '| busy:', second && second.busy, '(expect C, false)');
})();
