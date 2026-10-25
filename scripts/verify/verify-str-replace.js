/* toolStrReplaceInFile has two jobs that are easy to break silently: match a block whose trailing
   whitespace the caller could not see, and explain a miss precisely enough that the next attempt
   is not a guess. Both are asserted here, against a scratch file under tmp/ that is removed at
   the end — nothing in the workspace is touched. */
'use strict';
const path = require('path');
const fs = require('fs');
const Module = require('module');

const STUB = path.join(__dirname, '..', '_vscode-stub.js');
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'vscode') return STUB;
    return orig.call(this, request, ...rest);
};

/* Path arithmetic resolves against the workspace root, and the shared stub has no folders. */
const stub = require(STUB);
stub.workspace.workspaceFolders = [{ uri: { fsPath: path.join(__dirname, '..', '..') } }];

const { toolStrReplaceInFile } = require('../../src/tools/file-write');

let fails = 0;
const ok = (name, cond, extra) => {
    console.log((cond ? ' ok  ' : 'FAIL ') + name + (cond || !extra ? '' : '\n       ' + extra));
    if (!cond) fails++;
};

(async () => {
    const dir = path.join(__dirname, '..', '..', 'tmp');
    const file = path.join(dir, 'str-replace-check.txt');
    try {
        fs.mkdirSync(dir, { recursive: true });
        // Trailing whitespace the caller cannot see: three spaces and a tab.
        fs.writeFileSync(file, 'bindpw secret;   \nuser cn=x\t\nlast line\n');

        const loose = await toolStrReplaceInFile({
            path: file,
            old_string: 'bindpw secret;\nuser cn=x',
            new_string: 'bindpw secret; // changed\nuser cn=x',
            expected_replacements: 1,
        });
        ok('a block matches although the caller omitted trailing whitespace',
            /^OK: 1 replacement/.test(String(loose)), loose);
        ok('the report says the match ignored whitespace',
            /ignoring trailing whitespace/.test(String(loose)), loose);
        ok('the file really changed',
            fs.readFileSync(file, 'utf8').includes('// changed'));

        const miss = await toolStrReplaceInFile({
            path: file,
            old_string: 'bindpw secret;\nuser cn=Z',
            new_string: 'x',
        });
        ok('a miss is reported as not found',
            /old_string not found/.test(String(miss)), miss);
        ok('the report points at the closest block',
            /Closest block starts at line 1/.test(String(miss)), miss);
        ok('the report shows the line that differs',
            /Line 1 differs/.test(String(miss)), miss);

        const wrong = await toolStrReplaceInFile({
            path: file,
            old_string: 'last line',
            new_string: 'LAST',
            expected_replacements: 2,
        });
        ok('too few matches are reported with the count',
            /expected_replacements=2/.test(String(wrong)) && /matched 1 time/.test(String(wrong)), wrong);

        const nowhere = await toolStrReplaceInFile({
            path: file,
            old_string: 'not in this file\nat all',
            new_string: 'x',
        });
        ok('an anchor that appears nowhere says so',
            /appears nowhere in the file/.test(String(nowhere)), nowhere);
    } finally {
        try { fs.unlinkSync(file); } catch { /* already gone */ }
    }

    console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
    process.exit(fails ? 1 : 0);
})();
