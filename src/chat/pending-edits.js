// One wire shape for the pending-edits panel. Two producers need it: the executor, which takes
// snapshots during a turn, and the provider, which answers keep/discard when no run is live. Two
// hand-written copies drift the moment a field is added; one function cannot.
'use strict';

/**
 * @param {Map<string, object>|null|undefined} map absolute path → snapshot entry
 * @returns {Array<object>} pending entries, most recent first
 */
function serializePendingMap(map) {
    if (!map) return [];
    const out = [];
    for (const [abs, e] of map) {
        if (!e || e.status !== 'pending') continue;
        out.push({
            path:        abs,
            rel:         e.rel,
            tool:        e.tool,
            added:       e.added,
            removed:     e.removed,
            isNew:       !!e.isNew,
            isDelete:    !!e.isDelete,
            binary:      !!e.binary,
            approximate: !!e.approximate,
            updatedAt:   e.updatedAt,
        });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
}

module.exports = { serializePendingMap };
