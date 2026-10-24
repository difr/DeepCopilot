# DeepCopilot project rules for Copilot / AI review

> Read by GitHub Copilot Code Review and Copilot Chat as project context for a pull request.
> DeepCopilot itself also loads this file as workspace instructions on every turn, so everything
> here has to hold while working on the code, not only while reviewing a diff. Rules that exist
> purely for the shape of a review belong in `.github/workflows/ai-review.yml`, where the CI
> reviewer gets its prompt.

## Project overview

DeepCopilot is a VS Code extension:

- a conversational coding assistant backed by the DeepSeek API
- a chat UI rendered in a webview (`media/`, `src/webview/`)
- tool calls (`src/tools/`) that let the model read and write files, run commands, fetch pages
- MCP integration (`src/mcp.js`) and skills as extension points

## Stack

- Node.js + JavaScript (not TypeScript)
- VS Code Extension API
- esbuild bundle (`esbuild.config.js`)
- webview with plain HTML/CSS/JS (KaTeX, DOMPurify)

## Red lines

1. **Secrets and credentials.** Never hard-code an API key or token into any file, and never log
   a key in full — not in output, not in an exception message.
2. **Command execution.** `src/tools/exec.js` and `src/tools/shell.js` run commands: no unchecked
   user input concatenated into a command line, and never `shell: true` together with raw input.
3. **Filesystem.** `src/tools/file-read.js` and `file-write.js` must keep every path inside the
   workspace; a `..` segment must not escape it.
4. **Webview CSP.** In `src/webview/html.js` the CSP must not loosen to `unsafe-eval` or
   `unsafe-inline`, except for the existing nonce scheme.
5. **Network access.** `web-fetch.js` and `web-search.js` must not bypass the user's consent and
   must not allow `file://` or SSRF against localhost.
6. **Dependencies.** Every addition or removal in `package.json` needs its purpose stated in the
   PR description; abandoned and high-risk packages are refused.

## Code style

- 2-space indent, single quotes, semicolons where needed
- errors go through the helpers in `src/errors.js`; no `console.log` debugging
- UI strings go through `src/utils/strings.js` (English-only, `t()` / `tf()`)
- paths go through `src/utils/paths.js`; never join them by hand
