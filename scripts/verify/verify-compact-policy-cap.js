// The budget and the hard limit must never sit above the point where the provider starts
// rejecting requests: that space is taken by the output cap, not by history.
const path = require('path');
const { readCompactPolicy } = require(path.join(__dirname, '..', '..', 'src', 'chat', 'compact-policy'));

const cfg = { get: () => undefined };
let failures = 0;
const ok = (name, cond, extra) => {
    console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? '  (' + extra + ')' : ''));
    if (!cond) failures++;
};

const big = readCompactPolicy(cfg, { contextWindow: 1000000, maxOutputTokens: 384000 });
const small = readCompactPolicy(cfg, { contextWindow: 1000000, maxOutputTokens: 64000 });
const noCap = readCompactPolicy(cfg, { contextWindow: 65536 });

// 1 000 000 - 384 000 = 616 000, which is below the 750 000 the 75% share asks for.
ok('a 384k cap pulls the budget under the provider limit', big.budget === 616000, big.budget);
ok('the hard limit is clamped too', big.hardLimit === 616000, big.hardLimit);
ok('the clamp is reported', big.warnings.some(w => /output cap/.test(w)));

// 1 000 000 - 80 000 = 920 000, so both the 75% share and the 90% limit stand on their own.
ok('an 80k cap leaves the 75% share alone', small.budget === 750000, small.budget);
ok('and its hard limit stays at 90%', small.hardLimit === 900000, small.hardLimit);
ok('no warning when nothing was clamped', small.warnings.length === 0, small.warnings.join('; '));

// A model entry without an output cap keeps the plain window-based numbers.
ok('no cap means no clamp', noCap.budget === 49152 && noCap.hardLimit === 58982, noCap.budget + ' / ' + noCap.hardLimit);

console.log(failures ? `\n${failures} FAIL` : '\nno FAIL');
process.exit(failures ? 1 : 0);
