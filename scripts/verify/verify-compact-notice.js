// What the two cards read like with the numbers from the log that raised the question.
const path = require('path');
const { t, tf } = require(path.join(__dirname, '..', '..', 'src', 'utils', 'strings'));

const cases = [
    ['trim only   ', false, '754K → 704K tokens'],
    ['compacted   ', true,  '751K → 333K tokens'],
    ['manual trim ', false, '749K → 704K tokens'],
    ['manual full ', true,  '434 → 177 messages'],
];

for (const [label, replaced, range] of cases) {
    const title = tf(replaced ? 'noticeCompactedTitle' : 'noticeTrimmedTitle', { range });
    const body = t(replaced ? 'noticeCompactedBody' : 'noticeTrimmedBody');
    console.log(`${label} | ${title}`);
    console.log(`               ${body}`);
}

const bad = ['noticeCompactedTitle', 'noticeCompactedBody', 'noticeTrimmedTitle', 'noticeTrimmedBody']
    .filter(k => t(k) === k);
console.log(bad.length ? `\nMISSING KEYS: ${bad.join(', ')}` : '\nall four keys resolve');
process.exit(bad.length ? 1 : 0);
