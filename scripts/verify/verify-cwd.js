// Stand: `resolveCwd` decides where a shell command actually runs, so its refusals matter as much
// as its approvals. The function is lifted out of shell.js and evaluated with stubs — the module
// itself needs a VS Code host, and only the workspace helpers are replaced. Containment is stubbed
// with the same lexical rule paths.js uses (path.relative, no '..', no other drive).
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..', 'tmp', 'cwd-stand-ws');
const root2 = path.resolve(__dirname, '..', '..', 'tmp', 'cwd-stand-ws2');
const sub = path.join(root, 'sub');
const sub2 = path.join(root, 'sub2');
const subRoot2 = path.join(root2, 'svc');
const file = path.join(root, 'afile.txt');
fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(root2, { recursive: true, force: true });
fs.mkdirSync(sub, { recursive: true });
fs.mkdirSync(sub2, { recursive: true });
fs.mkdirSync(subRoot2, { recursive: true });
fs.writeFileSync(file, 'x');

let fails = 0;
function ok(name, cond, extra) {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + String(extra).slice(0, 240)));
    if (!cond) fails++;
}

const src = fs.readFileSync(path.join(__dirname, '../../src/tools/shell.js'), 'utf8');
const start = src.indexOf('function resolveCwd(raw) {');
if (start < 0) throw new Error('resolveCwd not found');
const end = src.indexOf('\n}\n', start);
const fnSrc = src.slice(start, end + 3);

const wsRoot = () => root;
const resolvePath = (p) => (path.isAbsolute(p) ? path.normalize(p) : path.join(root, p));
const _isContainedBy = (abs, r) => {
    const rel = path.relative(r, abs);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
/* Same contract as paths.js: the containing folder wins, longest first, and it also supplies the
   relative name — a multi-root workspace must not be sliced against the first folder. */
const findContainingFolder = (abs) => {
    for (const r of [root2, root].sort((a, b) => b.length - a.length)) {
        if (_isContainedBy(abs, r)) {
            return { folder: { uri: { fsPath: r } }, rel: path.relative(r, abs).replace(/\\/g, '/') };
        }
    }
    return null;
};
const tf = (key, vars) => `${key}:${vars && vars.p}`;
eval(fnSrc);

/* ── 1. No cwd means the workspace root ──────────────────────────────────────────────────── */
{
    const r = resolveCwd(undefined);
    ok('empty cwd resolves to the root', r.cwd === root && r.rel === '', JSON.stringify(r));
}

/* ── 2. A subdirectory is accepted and reported relative ─────────────────────────────────── */
{
    const r = resolveCwd('sub');
    ok('subdirectory accepted', r.cwd === sub && r.rel === 'sub', JSON.stringify(r));
}

/* ── 3. Normalisation happens before the check ───────────────────────────────────────────── */
{
    const r = resolveCwd('sub/../sub2');
    ok('path is normalised', r.cwd === sub2 && r.rel === 'sub2', JSON.stringify(r));
}

/* ── 4. Leaving the workspace is refused ─────────────────────────────────────────────────── */
{
    const r = resolveCwd('..');
    ok('parent directory refused', !!r.error && /cwdOutside/.test(r.error), JSON.stringify(r));
    const a = resolveCwd(path.resolve(root, '..', 'elsewhere'));
    ok('absolute path outside refused', !!a.error && /cwdOutside/.test(a.error), JSON.stringify(a));
}

/* ── 5. An absolute path inside is fine ──────────────────────────────────────────────────── */
{
    const r = resolveCwd(sub);
    ok('absolute path inside accepted', r.cwd === sub && r.rel === 'sub', JSON.stringify(r));
}

/* ── 6. Missing and non-directory paths get their own message ────────────────────────────── */
{
    const miss = resolveCwd('nope');
    ok('missing path refused', !!miss.error && /cwdMissing/.test(miss.error), JSON.stringify(miss));
    const notDir = resolveCwd('afile.txt');
    ok('a file is not a cwd', !!notDir.error && /cwdNotDir/.test(notDir.error), JSON.stringify(notDir));
}

/* ── 7. The exact root is the root, not a subdirectory ───────────────────────────────────── */
{
    const r = resolveCwd('.');
    ok('dot resolves to the root', r.cwd === root && r.rel === '', JSON.stringify(r));
}

/* ── 8. A path in the second workspace folder keeps a correct relative name ──────────────── */
{
    const r = resolveCwd(subRoot2);
    ok('second folder accepted', r.cwd === subRoot2 && !r.error, JSON.stringify(r));
    ok('relative name comes from its own folder', r.rel === 'svc', JSON.stringify(r));
}

fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(root2, { recursive: true, force: true });

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
