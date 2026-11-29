# Deep Copilot (difred) v1.5.0

**Topic: plan mode as a phase, a verb for every tool row, and output that cannot flood the prompt**

> Minor release. Seventeen changes: plan mode as a phase, a verb on every tool row, output that
> cannot flood the prompt, a checkpoint that no longer copies itself, a context budget the model can
> read, a truthful footer after a compaction, confirmations that expire, every suite under
> `npm test`, a patch that says which file it could not find, the search API's new limits, fields
> and operators, an edit that lands where it was clicked, a warning before it drops the turns below,
> a compaction card that counts the right thing, history stored on disk, desktop toasts for a
> finished turn and a waiting confirmation, a terminal capture that lets screen repaints overwrite
> instead of gluing, and one clean row per `read_terminal` read.

### 🗺️ 1. Plan mode is a phase, not a permission level

Plan used to be a third guard next to `denyTools` and `approvalMode`, with its own
`PLAN_MODE_FORBIDDEN` reply. Now it is a phase of work: the prompt says what a plan turn is for,
`save_plan` carries the deliverable, and the executor reads `approvalMode` alone. A plan turn under
Autopilot keeps Autopilot, and the setting is never rewritten.

The prompt section names no file or exec tool at all. It says the deliverable is a plan, so the
work is investigation — reads, searches, history, diagnostics, shell commands, memory notes — and
changing the code is not part of it. The settings description, its note and the README stopped
promising that write and shell tools are blocked.

`save_plan` stays writable under `readonly` on purpose: the plan file is the deliverable, not a
side effect.

### 🏷️ 2. Every tool row starts with a verb

`TOOL_META` covered eight tools. The other twenty-three fell through to a fallback that printed
the tool's own name, so the feed mixed `Read src/chat.js` with `str_replace_in_file
src/chat.js`. All thirty-one now have a verb, an icon and a `kind`:

```
Read media/chat.js, lines 1619 to 1626
Replaced media/chat.js
Patched media/chat.js
Searched for "ToolExecutor" in src
Ran git log --oneline -1
Checked status
Checked diagnostics media/chat.js
Read memory
Wrote memory
```

`read_terminal` and `update_plan` also gained real targets — `Deep Copilot, since 9:59007`,
`Deep Copilot, last 5` and `3 steps` — where they used to print the verb alone.

`detectShell` is gone. It parsed the command to find the program, and the row then replaced that
result with the word `shell` because the command already starts with the same word. The parser
survived only for the card header, and nothing else used it.

A failed row no longer inherits the standalone error card's metrics — 12px text, its own padding
and width — and its text is no longer red. It keeps the same size and colour as every other row and
marks the failure with a red dot before the exit code, the way a finished run gets a green one.

### 📝 3. Tool output is capped before it reaches the model

`logToolResult` trimmed the text for the webview and returned the raw result to the model. One
command piped through `more` produced 8 MB of `stdout` — a pager passes everything through, it
limits nothing — and the request reached 2.4M tokens, which nuclear-compacted the session. Now
`run_shell` caps each stream at 8 KB, keeping the head and the tail with a marker, on both the
normal and the timeout path; and every result — in the agent loop and in sub-agents alike —
passes a 32 KB ceiling in UTF-8 bytes: long fields shrink, the field budget halves down to a
floor, then lists are capped with a marker, so the envelope of any real tool result stays valid.
Bytes rather than characters, because a
character is not a unit of cost: Cyrillic costs two to three times the tokens of Latin text.

The prompt said "above ~8 KB" for every tool, which was true of the pane and false of the model.
It now names both numbers, and the `run_shell` description tells the truth about pagers: they
limit nothing because the output is already captured, and in a visible terminal they wait for a
keypress.

Two pairs of sections said the same thing in different places and were merged: `Tone & style`
absorbed `Output style contract`, and `Error recovery`, `File write verification` and `Retry
context discipline` became one section in the order the steps actually happen — verify the write,
classify the failure, then retry without repeating the content.

### 🧪 4. `npm test` runs every suite

`scripts/test-all.js` runs the committed `scripts/test-*.js`, then the stands in `scripts/verify/`,
reports every failure and exits non-zero at the end. Every suite works on scratch files under `tmp/`
and removes them, so a full run leaves the workspace untouched.

The stands used to live in the gitignored `.deep-copilot/`, so a suite that broke there stayed
broken — `test-provider-defaults` was asserting a `maxOutputTokens` the providers had stopped
using. `verify-css` now reports empty rules as warnings, so the two remaining ones stay where they
were.

### 🧭 5. The footer ring after a compaction

The recorded prompt size describes the history that produced it, and a compaction replaces that
history. The number was cleared after the session record had already been written, so the reset
lived only in memory: the ring kept the pre-compaction percentage until the popover was opened, and
a reload brought the old number back from `globalState`. The reset now happens before the write,
and the ring is refreshed through the same path the popover uses. `CTX_PUSH` in the debug log says
which number was published and whether it came from a measurement or an estimate.

### ⏳ 6. A confirmation nobody answers answers itself

The confirmation card parked the turn until somebody clicked. With nobody watching, the turn
stayed parked and the only way out was to abort it; `run_shell_bg` was worse still, because it
asked through a modal dialog that the chat never showed.

Every card now carries a thirty-second deadline. The countdown is drawn in the webview, but the
deadline lives in the extension, so a drifting clock cannot keep a dead card alive or kill a live
one. When it expires the card is retired before the call returns — a late click cannot look like it
worked — and the tool answers "no answer in 30 s" rather than "the user declined": the model is
told that nobody was at the keyboard, asked to postpone that step, carry on with the rest and name
what is left. A `keep waiting` link under the countdown stops the clock for that card only; the
next one gets its own thirty seconds.

`Deny` is filled red now: it is the button that stops the work, and it should not look like the
quiet alternative to the two that let it through.

### 🧩 7. A patch that names the wrong path says so

`apply_patch` opened whatever the patch named, and a path that did not exist was taken for a new
file: every hunk then failed as a context mismatch against an empty buffer, with nothing printed
after `Actual lines` — the buffer had no lines to print. The answer now says the file was not
found, counts the context lines the patch expected, and points at a same-named file one directory
down.

The same failed patch left a phantom row in **Pending edits**: the snapshot runs before the tool
and the recorder after it, so two absences read as a deletion of a file that was never there. A
patch that applied nothing now drops its rows, and a patch that applied to some paths keeps only
the ones its report marks ✓.

### 🔍 8. The search API's new limits, fields and operators

DeepSeek's Search guide now documents 100 requests a second for Search and 25 for Fetch, per
account and counted separately, where the code assumed five. The queue that spaces request starts
therefore sits at 50 ms instead of 200 — twenty a second, a fifth below the Fetch ceiling, which
leaves room for timer jitter and for the per-domain limit on top — so parallel sub-agents no longer
wait three seconds between each other's searches.

Results now carry a site name, printed beside the publication date and the authority grade, and the
tool description tells the model which query operators the engine understands — `site:`, `-site:`,
`"exact phrase"`, `-term`, `lang:zh,en`, `after:2025`, `before:2026-06-01` — with a note that the
free backends ignore them. `web_fetch` rejects a URL longer than the 8192 characters Fetch accepts,
instead of letting the request fail at the far end.

### 🧬 9. The checkpoint no longer copies itself

A compaction round sends the previous checkpoint to the model and asks it to merge that material
into one consolidated summary — and then the code prepended the same text to the answer again. Every
round added a copy: the checkpoint in the worst case reached 181 095 characters with the same
standing bullet repeated thirteen times, roughly 50k tokens riding along in every request. A reply
that passes validation is now taken as the consolidated checkpoint it is; older bodies are still
merged for the fact fallback and for `nuclearCompact`, which has no model to fold them.
`verify-compact-nesting` asserts the new contract, including that the request really carried the
previous checkpoint.

There is a second half to the same story. When the summariser failed — a 401, a 402, a timeout, or
two replies that were not checkpoints — the code fell back to a list of events and compacted anyway.
That replaced the history with a fact list moments before the request failed for the same reason, so
the only thing it bought was a lost context. The turn now stops with a card saying the history is
intact and the retry is up to you; the fact list survives in one place only, the emergency path,
which passes `noSummary` because it must not wait for the model.

### 📏 10. The model is told its budget

The prompt described the tool caps but never the window, so the agent could refuse a 30 KB file "in
case it overflows" while the session sat at fifteen percent of a million tokens. The system prompt
now states the window, the compaction threshold and the hard limit as fixed facts, next to the
`read_file` cap and the instruction not to economise; every user message opens with a
`<context-state>` line that says how much is used right now, how many messages that is, and where
compaction begins.

Both halves read one meter (`src/chat/context-meter.js`): it anchors on the provider's reported
prompt size and reprices only the growth since that report, which is the same arithmetic the
iteration loop used to carry inline while the footer counted it a second time. The state line rides
inside the user message rather than beside it, so the compaction anchor still finds the real turn
and the request stays byte-identical to the history that gets persisted.

A summary that is not shorter than the span it replaces is now rejected and retried: enlarging the
history is the opposite of compaction, and the reply used to pass validation as long as it had four
sections.

### ✏️ 11. An edit lands where it was clicked

The edit dialog numbered the bubbles it had rendered, while the history also carries the checkpoint
and internal reminders as `user` messages — a few turns into a session the two counts diverge, and
editing an old question cut the context at the wrong ordinal. Both sides now count real questions,
and count them from the end, where the panel and the context agree: the webview sends the distance
from the end, so a trimmed panel cannot shift the target. The prefill also drops the state line the
message now opens with.

### ✏️ 12. An edit warns before it drops the turns below it

Editing a question cuts the history at it: the turns below refer to text that no longer exists and
to tool calls paired with answers that no longer apply. The dialog said nothing about that, and the
cut happened the moment the dialog opened — cancelling left the context shorter than it looked, and
the next turn persisted it.

The cut now happens on save, where the abort, the store and the panel are handled together. A
question with turns below it answers the first Save with their count and a button that says "Drop N
turns"; the second press sends. Changing the text resets the confirmation, so a stale warning cannot
turn one click into a cut.

### 🧾 13. A compaction says what it changed, and the balance follows

The squeeze spends tokens of its own — it can carry the whole head as a prompt — but neither number
showed it: the footer balance refreshes on the chat's usage event, which the compaction path never
posted, and `turn_usage` counted only the loop's own requests. Summaries now return the usage of
every request they made, including the answer that was thrown away and the requests behind a squeeze
that failed outright, because those were paid for too; the main path and the force-final path both
fold the total into the turn's cost, the force-final block reports each of its own requests as it
lands, and a manual squeeze refreshes the balance whichever way it went.

The panel card also called its own count "messages", which contradicted the card the squeeze posts —
one number for the context that was replaced, another for the cards the panel dropped from view. It
says cards now, because that is what it counts.

### 💾 14. History lives on disk now

Every session used to sit in one `globalState` blob, `messages` and `apiMessages` included. VS Code
started warning at 22 MB and the renderer crashed; the state database had grown to 56.8 MB.

The Memento now holds an index — ids, titles, counts, flags, context facts — and the history moved
to one NDJSON file per session under the extension's storage folder. A turn appends its records, a
compaction rewrites the file atomically, and reading is lazy: opening a session parses one file, not
the whole list. Roles are stored as two-letter tags (`au`, `aa`, `at`, `pu`, `pa`, `ps`), so a
thousand messages cost a few kilobytes less than the API-shaped names would.

Existing sessions migrate on the first start after the upgrade, one at a time so activation is not
blocked, with a verbatim backup of the old blob kept for a week. `rename` no longer reorders the
sidebar: `updatedAt` now means content time only.

### 🔔 15. A desktop toast when the turn is done or a confirmation is waiting

VS Code's own notifications stay inside the window, so a turn that finishes while the editor is
minimised went unnoticed — and a confirmation card nobody saw simply expired in thirty seconds.
With `deepseekAgent.notifyOnTurnEnd` on (boolean, default on) and the VS Code window minimised
(hidden), the extension now raises a real Windows toast through the WinRT
`ToastNotificationManager` (a short PowerShell script — no packages, no quoting hazards). The short
outcome sound plays whenever a turn ends in an unfocused window; a minimised window additionally
raises the toast (its generic sound plus ours).

A finished turn shows the session name and its number — `<session> — turn #12 done` under the
common "Deep Copilot — turn-end notification" title; a failed turn says `failed` (and gets the
falling sound), and an aborted turn, a watcher suspension or a discarded run stays quiet. A
confirmation card mirrors to a toast while the window is minimised: the body names the session
and the turn — `want exec potentially destructive command` for a destructive gate, a plain
`want confirmation` for the rest; the command and the path are never printed in the
notification. A potentially destructive confirmation also plays a short urgent signal (three
quick tones) whether or not notifications are on or the window is focused; the unfocused-window
turn sound is two rising notes for done and two falling notes for failed. The three small WAVs
live in `media/sounds` and are played by the chat webview itself — no child processes, independent
of the Windows sound scheme; the first click or keypress in the chat unlocks audible playback, and
a refused `play()` is logged (`SOUND_FAILED`) and re-primed on the next gesture. The bell button next to Fast thinking in the composer toggles
the setting in one click; the setting lives in the Deep Copilot section of Settings.

### 🖥️ 16. Terminal capture lets a screen repaint overwrite instead of gluing

ConPTY redraws the screen with cursor addressing (`ESC[..H` per row, `ESC[K`, `ESC[..G`), and a
`chcp 1251` inside `login.sql` makes it repaint the whole visible screen. The capture stripped
every CSI and appended the text, so the repaint turned the screen into one phantom line
(`conn system@ci2exit ... @load_dict_settings.sqlcommit; ...`), which the model then read as a
broken paste. The capture keeps a cursor now: text writes at the column, `ESC[G/C/D` moves
horizontally, `ESC[K/X` erases, `ESC[A/B/E/F` reach the recent completed lines and edit them in
place, and `ESC[..H` starts a frame that replaces the last K rows bottom-up on the next line
feed (bottom row becomes the open line). Bare-CR progress lines keep the old "last frame" trim,
and CSI parameters are clamped so hostile output cannot hang the monitor.

### 🧾 17. One clean row per `read_terminal` read

Polling the same terminal reused one row and overwrote its previous output, so the feed hid
what had been read and when. Each `read_terminal` call now keeps its own row — consecutive ones
fold through the generic `.tl-group` — with the terminal name as the chip and the request detail
beside it (`Read Deep Copilot, since 9:59007` / `Read Deep Copilot, last 1`). The semantic label
counts reads, not shell commands: `Read Deep Copilot ×2`.

### 🧩 18. Skills are addressed as `/skill:<name>`, picked via `/skills`

The `/` popup no longer mixes discovered skills into the static command list (and `/tests` is
gone): it stays nine rows, with `/skills` last. Choosing `/skills` inserts the `/skill:` prefix
and opens the picker with the skills that apply to the current workspace (`applies_to`); typing
further filters the list. Picking one stages a `skill:<name>` chip in the attachments row above
the input — the textarea no longer shifts — and while the chip is staged, the skill's
`argument-hint` (from the SKILL.md frontmatter) is shown as the input placeholder.

The sent message carries a `skill:<name>` badge; the name is stored with the user message (an
additive `skill` field) so the badge survives a session reload, and editing the message keeps the
skill. A skill can be sent with no question at all. Typing `/skill:<name> [question]` by hand
works the same way (case-insensitive, canonical name restored): the token is stripped from the
text, the rest becomes the user's argument (`$ARGUMENTS` or `User argument:`), and an unknown
skill is reported in the chat with the typed text returned to the composer. The same restore
happens whenever a send is refused before a bubble exists (busy, missing API key). Creating a
skill with `skill_create` refreshes the `/skills` list immediately, without a window reload.

### ⚠️ Migrations

- Plan mode no longer changes what the executor allows: permissions stay with `approvalMode`.
  Under Autopilot a plan turn can write, and the prompt is what keeps it investigating; dangerous
  shell commands still stop at the confirmation card.
- Tool rows read differently: `str_replace_in_file x` became `Replaced x`, `git_status` became
  `Checked status`.
- Tool output is capped for the model: 8 KB per stream from `run_shell`, 32 KB per result for
  any other tool, both measured in UTF-8 bytes. A large build log or a whole-file read arrives
  cut, with the head, the tail and a `[N chars truncated]` marker.
- A confirmation left alone for thirty seconds is denied. The `keep waiting` link under the
  countdown removes the clock from the card you are reading; the model is told that nobody was at
  the keyboard, so it postpones that step and carries on.
- Dangerous background commands ask through the chat card instead of a modal dialog, and
  `Allow once` no longer remembers the command for the session — only `Allow for session` does.
- Desktop notifications: a short outcome sound plays whenever a turn ends in an unfocused
  window; a minimised (hidden) window additionally raises a Windows toast (a finished turn or a
  waiting confirmation), and a confirmation toast appears only while minimised. A potentially
  destructive confirmation always plays its warning sound. The bell next to Fast thinking in the
  composer (or `deepseekAgent.notifyOnTurnEnd`) turns notifications and sounds off.
- Skills are invoked as `/skill:<name>` (or picked through `/skills`) instead of a bare `/name`;
  the slash menu drops `/tests` and keeps skills out of the static command list.
- A user message that used a skill stores its name in an optional `skill` field and shows a
  `skill:<name>` badge in the transcript; older sessions load unchanged.
- `read_terminal` rows are no longer merged per terminal: each read keeps its own row, titled by
  its cursor (`since …`) or tail length (`last N`), and consecutive reads fold as a group.
- After a compaction the footer ring shows an estimate until the next request measures the real
  prompt size again; the tooltip marks the number `~` and adds `(estimate)`.
- The prompt changed, so the first request after upgrading pays one full cache miss. Later turns
  return to the usual 99%.

### 🔗 Related

- Upstream: Deep Copilot by ZhouChaunge — this fork is `difred` (`github.com/difr/DeepCopilot`)
- Previous release: `release/notes_v143.md`
- Full list: `git log v1.4.3..HEAD --oneline`
