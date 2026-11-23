// Context meter — one place that turns a message array into the number the compaction trigger,
// the model-facing note and the footer all quote.
//
// Two inputs matter. The provider reports `prompt_tokens` for the request it just served: exact,
// but it describes a request that is already gone. A character heuristic over the current array
// is immediate, but runs about three times low on dense tool output. The meter anchors on the
// fact and reprices only what changed since it, which is how DeepSeek Harness publishes its
// occupancy figure — exact anchor, estimated delta.
'use strict';

/**
 * Expected prompt size in provider units.
 *
 * @param {number} estTokens  heuristic size of the current array
 * @param {number} lastFact   provider-reported prompt_tokens of the last request (0 when unknown)
 * @param {number} lastEst    heuristic size that fact belonged to (0 when unknown)
 * @param {number} scale      session's smoothed fact/estimate ratio, used before the first fact
 * @returns {number}
 */
function expectedTokens(estTokens, lastFact, lastEst, scale) {
    const fact = Math.max(0, Number(lastFact) || 0);
    const est0 = Math.max(0, Number(lastEst) || 0);
    if (fact > 0 && est0 > 0) {
        const ratio = fact / est0;
        const delta = Math.max(0, estTokens - est0);
        return fact + Math.round(delta * ratio);
    }
    return Math.round(estTokens * Math.max(1, Number(scale) || 1));
}

/**
 * Measure one history against a system prompt.
 *
 * @param {object}   o
 * @param {Function} o.estimate       (messages, ctx) => tokens, the provider-aware heuristic
 * @param {string}   o.systemPrompt   the prompt this history would be sent with
 * @param {Array}    o.history        messages, without the prompt
 * @param {object}   o.tokensCtx      { provider, model } for the tokenizer
 * @param {number}   [o.lastFact]     provider-reported prompt_tokens of the previous request
 * @param {number}   [o.lastEst]      heuristic size that fact belonged to
 * @param {number}   [o.scale]        smoothed ratio for the no-fact case
 * @returns {{used:number, estTokens:number, source:'sample'|'estimate'}}
 */
function measure({ estimate, systemPrompt, history, tokensCtx, lastFact = 0, lastEst = 0, scale = 1 }) {
    const estTokens = estimate([{ role: 'system', content: systemPrompt }, ...history], tokensCtx);
    const fact = Math.max(0, Number(lastFact) || 0);
    const est0 = Math.max(0, Number(lastEst) || 0);
    return {
        estTokens,
        used: expectedTokens(estTokens, fact, est0, scale),
        source: fact > 0 && est0 > 0 ? 'sample' : 'estimate',
    };
}

/** 152000 -> "152k", 999999 -> "1M", 980 -> "980". */
function humanTokens(n) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    if (v >= 1_000_000) return (v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1).replace(/\.0$/, '') + 'M';
    // Rounding to thousands can reach a thousand on its own: 999 999 is a megabyte, not "1000k".
    if (v >= 1000) {
        const k = Math.round(v / 1000);
        return k >= 1000 ? '1M' : k + 'k';
    }
    return String(v);
}

/**
 * The block prepended to a user message: what the window looked like before this turn started.
 * It is not a separate message on purpose — a second `user` entry would be mistaken for the
 * turn's intent by the compaction anchor, and a separate message would also diverge from what
 * the panel shows.
 */
function contextStateBlock({ used, window, messages, maxMessages, budget }) {
    const pct = window > 0 ? Math.round((used / window) * 100) : 0;
    return '<context-state>\n'
        + `Before this turn: ${humanTokens(used)} of ${humanTokens(window)} tokens used (${pct}%), `
        + `${messages} of ${maxMessages} messages. Compaction starts at ${humanTokens(budget)}.\n`
        + '</context-state>';
}

/**
 * The stable half: window, thresholds and tool caps. These change only when the model or the
 * settings change, so they live in the system prompt where the prefix cache keeps them free.
 */
function budgetSection({ window, budget, hardLimit, readCapKB = 32 }) {
    return '# Context budget\n'
        + `Your window holds ${humanTokens(window)} tokens, and this prompt plus the tool schemas already `
        + `count against it. The harness rewrites older history into a checkpoint at about ${humanTokens(budget)} `
        + `tokens and refuses a request past ${humanTokens(hardLimit)}; recent turns stay verbatim. Tool output `
        + `is capped before it reaches you — read_file returns at most ${readCapKB} KB, roughly `
        + `${Math.round(readCapKB / 4)}k tokens, a fraction of a percent of the window.\n\n`
        + 'Never decline to read a file, shrink a range, or skip a search because it might overflow the '
        + 'context. One read cannot do that, and the harness compacts, truncates and retries on its own. '
        + 'Decide by what the task needs, not by what you fear the window can hold.';
}

module.exports = { expectedTokens, measure, humanTokens, contextStateBlock, budgetSection };
