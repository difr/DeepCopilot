// deepseek-web against a local stand-in server: request shape, response mapping, error status.
const path = require('path');
const http = require('http');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const dw = require(path.join(__dirname, '..', '..', 'src', 'tools', 'deepseek-web'));

let failures = 0;
const ok = (name, cond, extra) => {
    console.log((cond ? 'ok   ' : 'FAIL ') + name + (extra !== undefined ? '  (' + extra + ')' : ''));
    if (!cond) failures++;
};

const seen = [];
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
        seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
        if (req.url === '/v1/tools/search') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                results: [
                    { rerank_score: 2.4, title: 'Good <b>one</b>', url: 'https://example.com/a', snippet: 'short',
                      summary: 'long summary text', site_name: 'Ex', date: '2026-06-01T00:00:00+00:00', authority: 3 },
                    { rerank_score: 0.4, title: 'Weak', url: 'ftp://nope.example/x', authority: -1 },
                    { rerank_score: 0.2, title: 'Unusable', url: 'https://example.com/b' },
                ],
            }));
            return;
        }
        if (req.url === '/v1/tools/fetch') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ title: 'Page', content: '# Page\n\nbody' }));
            return;
        }
        res.writeHead(402, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'no balance' } }));
    });
});

server.listen(0, '127.0.0.1', async () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const { results } = await dw.search({ query: 'q', apiKey: 'k', baseUrl: base, max: 7, oriQuestion: 'the question' });
        ok('search request path', seen[0].url === '/v1/tools/search', seen[0].url);
        ok('bearer auth', seen[0].auth === 'Bearer k');
        ok('count from max', seen[0].body.count === 7);
        ok('need_content off', seen[0].body.need_content === false);
        ok('ori_question forwarded', seen[0].body.ori_question === 'the question');
        ok('non-http url dropped', results.length === 2, results.length);
        ok('summary wins over snippet', results[0].snippet === 'long summary text');
        ok('title tags stripped', results[0].title === 'Good one', results[0].title);
        ok('date kept', results[0].date === '2026-06-01T00:00:00+00:00');
        ok('authority kept', results[0].authority === 3);
        ok('site name kept', results[0].site === 'Ex', results[0].site);
        ok('score kept', results[0].score === 2.4);
        ok('missing authority defaults to -1', results[1].authority === -1);

        const page = await dw.fetchPage({ url: 'https://example.com/a', apiKey: 'k', baseUrl: base });
        ok('fetch path', seen[1].url === '/v1/tools/fetch');
        ok('fetch body', seen[1].body.url === 'https://example.com/a');
        ok('fetch content', page.content.startsWith('# Page'));

        // A trailing /v1 on the configured base must not become /v1/v1.
        ok('base with /v1 normalised', dw.apiBase(base + '/v1/') === base, dw.apiBase(base + '/v1/'));

        // Error path: the stand-in answers 402 for any path it does not know.
        let status = 0;
        let message = '';
        try { await dw.search({ query: 'q', apiKey: 'k', baseUrl: base + '/broken', max: 1 }); }
        catch (e) { status = e.status; message = e.message; }
        ok('HTTP status surfaced on the error', status === 402, status);
        ok('error message names the API', /DeepSeek web API HTTP 402/.test(message), message.slice(0, 60));
    } catch (e) {
        failures++;
        console.log('FAIL threw: ' + e.message);
    } finally {
        server.close();
    }
    console.log(failures ? `\n${failures} FAIL` : '\nno FAIL');
    process.exit(failures ? 1 : 0);
});
