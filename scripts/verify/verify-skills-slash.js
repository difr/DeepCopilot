/* Stand for the /skills + /skill:<name> UX:
   - /tests is gone, /skills sits at the bottom of the slash list and inserts the /skill: prefix;
   - skills live in their own list (applicable to the workspace only) and are filtered under /skill:;
   - the staged skill is a skill:<name> chip in the attachments row (no input-row layout shift);
   - the sent message carries a skill:<name> badge (echo + session replay), persisted with the turn;
   - typing /skill:<name> … by hand works like choosing it; a skill-only send is allowed. */
'use strict';

const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..', '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
let fails = 0;
function ok(label, cond) {
    if (cond) console.log('  ok   ' + label);
    else { fails++; console.log('FAIL ' + label); }
}

const chat = read('media/chat.js');
const html = read('src/webview/html.js');
const css = read('media/chat.css');
const prov = read('src/chat/provider.js');
const loop = read('src/chat/agent-loop.js');
const store = read('src/chat/session-store.js');
const sys = read('src/prompts/system.js');
const exec = read('src/chat/tool-executor.js');

ok('/tests is gone from the slash commands', !/name:\s*"\/tests"/.test(chat));
ok('/skills is the last slash command and inserts the /skill: prefix',
    /name:\s*"\/skills"[^}]*expand:\s*"\/skill:"/.test(chat)
    && chat.indexOf('"/skills"') < chat.indexOf('var SKILLS'));
ok('skills stay out of the static slash list and filter under /skill:',
    chat.includes('var SKILLS = []') && chat.includes('q.indexOf("skill:") === 0')
    && !chat.includes('_skillContent'));
ok('skillList uses workspace gating and is always resent (even empty)',
    prov.includes('discoverSkills(wsRoot()).map(s => ({ name: s.name, desc: s.desc, hint: s.hint }))')
    && prov.includes("this._post({ type: 'skillList', skills })")
    && !prov.includes('if (skills.length) this._post'));
ok('picking /skills reopens the popup with the skill list',
    chat.includes('if (it.expand === "/skill:")') && chat.includes('detectTrigger(); }, 0);'));
ok('a staged skill becomes a skill:<name> chip in the attachments row (no layout shift)',
    chat.includes("escHtml('skill:' + pendingSkill.name)") && chat.includes('chip-x-skill')
    && !chat.includes('skill-notice') && !html.includes('skill-notice') && !css.includes('#skill-notice')
    && css.includes('.chip-skill'));
ok('the sent bubble carries a skill:<name> badge, echoed and replayed',
    chat.includes('d.dataset.skill = skill') && chat.includes("escHtml('skill:' + skill)")
    && chat.includes('add("user", m.text || "", Date.now(), m.skill || null)')
    && chat.includes('add("user", mm.text || "", mm.ts, mm.skill || null)')
    && loop.includes("{ type: 'userEcho', text, skill: run.skillUsed || null }"));
ok('a skill-only send is allowed (chip without question)',
    chat.includes('&& !pendingSkill) return;')
    && loop.includes("if (!hasText && !hasAtt && !skillContent) { reject('empty'); return; }")
    && loop.includes("'Follow the loaded skill instructions.'"));
ok('typing /skill:<name> by hand works the same way (case-insensitive, canonical name)',
    prov.includes('rawText.match(/^\\/skill:([^\\s]+)(?:\\s+([\\s\\S]*))?$/i)')
    && prov.includes("sendText = (mSk[2] || '').trim()")
    && prov.includes("s.name.toLowerCase() === want.toLowerCase()")
    && prov.includes('this._loop.handleSend(sendText, attachments, skillContent, {'));
ok('editing a message keeps its skill (webview sends it, provider falls back and resolves before cutting)',
    chat.includes('var skill = msgU.dataset.skill || ""')
    && chat.includes('skillName: skill || null')
    && prov.includes('_resolveSkillContent(skillName, newText)')
    && prov.includes('this._loop.handleSend(newText, [], skillContent, {')
    && prov.includes('run.events[echoes[pos]]?.skill')
    && prov.includes('s0.messages[users0[pos]]?.skill'));
ok('a skill-only turn persists even when the assistant reply is empty',
    loop.includes('(r.user || r.asst || run.skillUsed)')
    && store.includes('if (!userText && !userSkill && !asstText && apiMessages === undefined) return;')
    && store.includes("if (!String(userText || '').trim() && !String(asstText || '').trim()) return;"));
ok('an unknown skill name stops the send with an error',
    prov.includes('not found — check ~/.deepcopilot/skills')
    && /if \(res\.error\) \{[\s\S]{0,600}?restoreInput[\s\S]{0,300}?break;/.test(prov));
ok('the skill name persists on the user message and replays with the session',
    store.includes('async append(sid, userText, asstText, thoughts, usage, apiMessages, userSkill = null)')
    && store.includes('if (userSkill) um.skill = String(userSkill);')
    && loop.includes('run.messages, run.skillUsed || null)'));
ok('the system prompt names /skill:<name> and /skills',
    sys.includes('`/skill:<name>` / the `/skills` picker'));
ok('argument-hint becomes the empty input placeholder while a skill chip is staged',
    chat.includes('var _inpPhDefault = inp ? (inp.placeholder || "") : "";')
    && chat.includes('var ph = (pendingSkill && pendingSkill.hint) ? pendingSkill.hint : _inpPhDefault;')
    && chat.includes('hint: it.hint || ""')
    && chat.includes('if (SKILLS[_si].name === m.skillName) { _skHint = SKILLS[_si].hint || ""; break; }'));
ok('a send that never reaches a bubble returns the text to the composer',
    loop.includes("reject('empty')") && loop.includes("reject('busy')") && loop.includes("reject('no-api-key')")
    && prov.includes("type: 'restoreInput', text: msg.text || '', skillName: msg.skillName || null")
    && prov.includes("onRejected: () => this._post({ type: 'restoreInput'")
    && chat.includes('m.type === "restoreInput"')
    && chat.includes('inp.value = inp.value.trim() ? (m.text + "\\n" + inp.value) : m.text;'));
ok('creating a skill refreshes the /skills list without a reload',
    exec.includes("if (name === 'skill_create') {") && exec.includes('const out = skillCreate(args, run, tcId);')
    && exec.includes("this._post({ type: 'skillList', skills })") && exec.includes('discoverSkills(wsRoot())'));

console.log(fails ? `\n${fails} FAIL` : '\nno FAIL');
process.exit(fails ? 1 : 0);
