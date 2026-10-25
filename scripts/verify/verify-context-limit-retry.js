// The provider validates `prompt + max_tokens` against its window, and the model's own output
// cap (384 000 for deepseek) makes that sum exceed the window long before the history alone
// would. The client is supposed to catch that 400, read both numbers out of it and retry once
// with the cap trimmed to what is left.
const path = require('path');
const Module = require('module');
const _resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
    if (request === 'vscode') return path.join(__dirname, '..', '_vscode-stub.js');
    return _resolve.call(this, request, parent, ...rest);
};

const sent = [];
let failFirst = true;

class FakeOpenAI {
    constructor() {
        this.chat = {
            completions: {
                create: async (payload) => {
                    sent.push(JSON.parse(JSON.stringify(payload)));
                    if (failFirst && sent.length === 1) {
                        const msg = "400 This model's maximum context length is 1048576 tokens. "
                            + 'However, you requested 1049184 tokens (665184 in the messages, 384000 '
                            + 'in the completion). Please reduce the length of the messages or completion.';
                        const err = new Error(msg);
                        err.status = 400;
                        err.error = {
                            message: msg.replace(/^400 /, ''),
                            type: 'invalid_request_error', param: null, code: 'invalid_request_error',
                        };
                        throw err;
                    }
                    return (async function* () {
                        yield { choices: [{ delta: { content: 'partial' } }] };
                        yield { choices: [], usage: { prompt_tokens: 665184, completion_tokens: 3 } };
                    })();
                },
            },
        };
    }
}

const id = require.resolve('openai', { paths: [path.join(__dirname, '..', '..')] });
require.cache[id] = { id, filename: id, loaded: true, exports: { OpenAI: FakeOpenAI } };

const { streamChat } = require(path.join(__dirname, '..', '..', 'src', 'api', 'openai-client'));

let failures = 0;
const ok = (name, cond) => { console.log((cond ? 'ok   ' : 'FAIL ') + name); if (!cond) failures++; };

(async () => {
    const res = await streamChat(
        { apiKey: 'k', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
          messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 384000 },
        { onDelta: () => {} },
    );

    ok('the request was retried', sent.length === 2);
    ok('first attempt carried the model cap', sent[0].max_tokens === 384000);
    ok('retry trimmed the cap to the remainder', sent[1].max_tokens === 1048576 - 665184 - 2048);
    ok('messages were untouched by the retry', JSON.stringify(sent[1].messages) === JSON.stringify(sent[0].messages));
    ok('the stream still produced content', res && typeof res === 'object' && !!res.usage);
    ok('usage came through', res.usage && res.usage.prompt_tokens === 665184);

    // A plain 400 without the window wording must go straight up, untouched.
    failFirst = false;
    sent.length = 0;
    let threw = null;
    class BadOpenAI extends FakeOpenAI {
        constructor() { super(); this.chat.completions.create = async () => {
            const err = new Error('400 invalid temperature'); err.status = 400; err.error = {}; throw err;
        }; }
    }
    require.cache[id].exports = { OpenAI: BadOpenAI };
    delete require.cache[require.resolve(path.join(__dirname, '..', '..', 'src', 'api', 'openai-client'))];
    const { streamChat: again } = require(path.join(__dirname, '..', '..', 'src', 'api', 'openai-client'));
    try {
        await again({ apiKey: 'k', messages: [{ role: 'user', content: 'hi' }], maxOutputTokens: 384000 }, { onDelta: () => {} });
    } catch (e) { threw = e; }
    ok('an unrelated 400 is not retried', !!threw && /API 400/.test(threw.message));

    console.log(failures ? `\n${failures} FAIL` : '\nno FAIL');
    process.exit(failures ? 1 : 0);
})();
