/**
 * test_hide_compact.mjs — the compact view after the SITE touches the page.
 *
 * Two real-world failures these guard:
 *   · a reply that puts its calls beside a sentence stayed raw on screen (the parser ran them, no widget appeared);
 *   · a site that re-rendered a hidden element — wiping the inline display, or reusing the node for a different
 *     message — left the raw protocol visible again, or kept an unrelated answer hidden forever.
 *
 * Drives the real `hide.js` against a ChatGPT-like page in jsdom: everything asserted here is what the user sees.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../package.json', import.meta.url));
let JSDOM;
try { ({ JSDOM } = require('jsdom')); } catch {
  console.error('✘ test_hide_compact needs jsdom: run `npm install`');
  process.exit(1);
}

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SCRIPTS = ['content_scripts/constants.js', 'content_scripts/utils.js', 'content_scripts/mcp_parser.js', 'content_scripts/prompt_builder.js', 'content_scripts/hide.js'];
const CALL = (cmd) => `{"mcp_call":{"server":"terminal","name":"run_command","arguments":{"command":"${cmd}"}}}`;
const RESULT = (cmd) => `[MCP_RESULT server="terminal" tool="run_command" status="ok"] ${cmd}: 0 (0.10 s) [/MCP_RESULT]`;
const MESSAGE_ATTR = 'data-wmb-hide-message';
const CHIP_ATTR = 'data-wmb-chip';
const HIDDEN_ATTR = 'data-wmb-hidden';
const NOTICE_ATTR = 'data-wmb-notice';
const NOTICE_MESSAGE_ATTR = 'data-wmb-notice-message';

// Reality: every turn carries a screen-reader label, and a reply carries its action bar (Copy, Good response…).
const article = (role, inner) => `<article data-turn="${role}"><h5 class="sr-only select-none">${role} said:</h5>`
  + `<div data-message-author-role="${role}"><div class="markdown">${inner}</div></div>`
  + (role === 'assistant' ? '<div class="actions"><button>Copy</button><button>Good response</button></div>' : '')
  + '</article>';
/** A rendered JSON code block: the language label and the Copy button live inside the <pre>. */
const code = (text) => `<pre><div class="hdr"><span>json</span><button>Copy code</button></div><div><code>${text}</code></div></pre>`;
const chat = (inner) => `<main><div id="thread">${article('user', '<p>check the machine</p>')}${article('assistant', inner)}</div></main>`;

function load(inner) {
  const dom = new JSDOM(`<!doctype html><html><body>${chat(inner)}</body></html>`, { url: 'https://chatgpt.com/c/1', runScripts: 'outside-only' });
  for (const file of SCRIPTS) dom.window.eval(read(file));
  return dom.window;
}

/** What the user sees: our lines and hidden text taken out, the rest of the message as one string. */
function visible(el) {
  const clone = el.cloneNode(true);
  for (const node of clone.querySelectorAll(`[${HIDDEN_ATTR}], [${MESSAGE_ATTR}], [${CHIP_ATTR}], [${NOTICE_ATTR}], [data-wmb-detail], script, style, noscript, template`)) node.remove();
  return clone.textContent.replace(/\s+/g, ' ').trim();
}
const chips = (doc) => [...doc.querySelectorAll(`[${CHIP_ATTR}]`)].map((chip) => chip.textContent);
const hiddenText = (doc) => [...doc.querySelectorAll(`[${HIDDEN_ATTR}]`)].map((span) => span.textContent).join(' ');
const assistant = (doc) => doc.querySelector('[data-message-author-role="assistant"]');

// 1. A pure batch rendered as two code blocks: the message goes, and every call of the reply gets its line.
{
  const w = load(`${code(CALL('ver'))}\n${code(CALL('hostname'))}`);
  const doc = w.document;
  const message = assistant(doc);
  w.WMB.hide.scan();
  assert.ok(message.closest(`[${MESSAGE_ATTR}]`), 'a pure call message disappears');
  // core_bridge reports the FIRST block the adapter detected: the whole message still supplies every call.
  w.WMB.hide.running(message.querySelector('pre'));
  assert.equal(chips(doc).length, 2, 'both calls of the batch leave their running line');
  assert.ok(chips(doc).every((text) => text.includes('running')), 'and they say running');
}

// 2. Calls beside a sentence (the protocol was broken, but the calls run): only the JSON hides, with widgets.
{
  const w = load(`<p>Let me check both: ${CALL('ver')} ${CALL('hostname')}</p>`);
  const doc = w.document;
  const message = assistant(doc);
  const paragraph = message.querySelector('p');
  w.WMB.hide.scan();
  assert.ok(!message.closest(`[${MESSAGE_ATTR}]`), 'the message itself is not hidden: the sentence is the AI’s');
  assert.equal(visible(message), 'Let me check both:', 'only the call JSON is gone');
  assert.ok(hiddenText(doc).includes('run_command'), 'the calls are hidden in place');
  w.WMB.hide.running(paragraph);
  assert.equal(chips(doc).length, 2, 'and each inline call gets its widget');
}

// 3. The site re-rendered the hidden element and wiped the inline display: the hiding is applied again.
{
  const w = load(code(CALL('ver')));
  const doc = w.document;
  w.WMB.hide.scan();
  const target = doc.querySelector(`[${MESSAGE_ATTR}]`);
  assert.ok(target, 'the call message was hidden');
  target.style.removeProperty('display'); // React owns the style attribute; the site's repaint drops our inline rule
  w.WMB.hide.scan();
  assert.equal(target.style.getPropertyValue('display'), 'none', 'the raw protocol does not stay on screen');
}

// 4. The site reused the hidden element for an UNRELATED reply: that reply must come back, with no line left behind.
{
  const w = load(code(CALL('ver')));
  const doc = w.document;
  w.WMB.hide.scan();
  w.WMB.hide.running(assistant(doc).querySelector('pre'));
  assert.equal(chips(doc).length, 1, 'the call was running');
  const target = doc.querySelector(`[${MESSAGE_ATTR}]`);
  target.innerHTML = '<div class="markdown"><p>Your OS is Windows 11 and the host is PARSA-PC.</p></div>';
  w.WMB.hide.scan();
  assert.ok(!target.hasAttribute(MESSAGE_ATTR), 'a reused element is not hidden any more');
  assert.equal(visible(target), 'Your OS is Windows 11 and the host is PARSA-PC.', 'the unrelated answer is back');
  assert.equal(chips(doc).length, 0, 'and the call’s line went with it');
}

// 5. Prose in the same message is never swallowed with the call, however short it is.
{
  const w = load(`<p>One moment.</p>${code(CALL('ver'))}`);
  const doc = w.document;
  const message = assistant(doc);
  w.WMB.hide.scan();
  assert.ok(!message.closest(`[${MESSAGE_ATTR}]`), 'the reply with prose stays');
  assert.equal(visible(message), 'One moment.', 'the prose is not deleted with the call block');
}

// 6. A batch result: one line per block, and the call's running line is replaced, not duplicated.
{
  const w = load(`${code(CALL('ver'))}\n${code(CALL('hostname'))}`);
  const doc = w.document;
  w.WMB.hide.scan();
  w.WMB.hide.running(assistant(doc).querySelector('pre'));
  assert.equal(chips(doc).length, 2, 'two calls were running');
  const thread = doc.getElementById('thread');
  const result = doc.createElement('article');
  result.setAttribute('data-turn', 'user');
  result.innerHTML = `<div data-message-author-role="user"><div class="markdown"><p>${RESULT('ver')}\n${RESULT('hostname')}</p></div></div>`;
  thread.append(result);
  w.WMB.hide.scan();
  const resultLines = chips(doc);
  assert.equal(resultLines.length, 2, 'the two result blocks get one line each');
  assert.ok(resultLines.every((text) => !text.includes('running')), 'nothing keeps claiming it is running');
  assert.ok(result.closest(`[${MESSAGE_ATTR}]`), 'the raw result is out of sight');
}

// 6b. A deduplicated/halted result line says held/halted — never the raw status and never `running`.
{
  const w = load('');
  const doc = w.document;
  const thread = doc.getElementById('thread');
  const result = doc.createElement('article');
  result.setAttribute('data-turn', 'user');
  result.innerHTML = `<div data-message-author-role="user"><div class="markdown"><p>`
    + `[MCP_RESULT server="terminal" tool="run_command" status="deduplicated"] held [/MCP_RESULT]\n`
    + `[MCP_RESULT server="terminal" tool="run_command" status="halted"] halted [/MCP_RESULT]`
    + `</p></div></div>`;
  thread.append(result);
  w.WMB.hide.scan();
  const lines = chips(doc).join(' | ');
  assert.ok(lines.includes('held'), 'a deduplicated result shows held');
  assert.ok(lines.includes('halted'), 'a halted result shows halted');
  assert.ok(!lines.includes('deduplicated'), 'the protocol word does not leak into the widget');
  assert.ok(!lines.includes('running'), 'neither line claims to be running');
}

// 7. A screen-reader label or the turn's action bar must not keep a hidden turn on screen.
{
  const w = load(code(CALL('ver')));
  const doc = w.document;
  w.WMB.hide.scan();
  const turn = doc.querySelector('[data-turn="assistant"]');
  assert.ok(turn.hasAttribute(MESSAGE_ATTR), 'the whole turn goes, not only its bubble');
  assert.ok(doc.querySelector('.actions').closest(`[${MESSAGE_ATTR}]`) === turn, 'its action bar goes with it');
  const result = doc.createElement('article');
  result.setAttribute('data-turn', 'user');
  result.innerHTML = `<h5 class="sr-only">You said:</h5><div data-message-author-role="user"><div class="markdown"><p>${RESULT('ver')}</p></div></div>`;
  doc.getElementById('thread').append(result);
  w.WMB.hide.scan();
  assert.ok(result.getAttribute(MESSAGE_ATTR) === '1', 'a result turn with a screen-reader label hides whole too');
}

// 8. Our inline spans are repaired like whole messages: a wiped display must not expose the JSON again.
{
  const w = load(`<p>Let me check: ${CALL('ver')}</p>`);
  const doc = w.document;
  w.WMB.hide.scan();
  const span = doc.querySelector(`[${HIDDEN_ATTR}]`);
  assert.ok(span, 'the inline JSON was wrapped');
  span.style.removeProperty('display');
  w.WMB.hide.scan();
  assert.equal(span.style.getPropertyValue('display'), 'none', 'the JSON stays out of sight after a re-render');
}

// 9. A span the site kept while replacing its text must not hide unrelated content.
{
  const w = load(`<p>Let me check: ${CALL('ver')}</p>`);
  const doc = w.document;
  w.WMB.hide.scan();
  const span = doc.querySelector(`[${HIDDEN_ATTR}]`);
  span.textContent = 'the rest of the sentence';
  w.WMB.hide.scan();
  assert.equal(doc.querySelector(`[${HIDDEN_ATTR}]`), null, 'the stale span is unwrapped');
  assert.ok(visible(assistant(doc)).includes('the rest of the sentence'), 'and its new text is visible');
}

// 10. A batch beside a sentence: every hidden block of the reply gets its line, not only the detected block.
{
  const w = load(`<p>Let me check both:</p>${code(CALL('ver'))}${code(CALL('hostname'))}`);
  const doc = w.document;
  const message = assistant(doc);
  w.WMB.hide.scan();
  assert.equal(message.querySelectorAll(`[${MESSAGE_ATTR}]`).length, 2, 'both call blocks are hidden');
  w.WMB.hide.running(message.querySelector('pre'));
  assert.equal(chips(doc).length, 2, 'one running line per call of the batch');
  assert.equal(visible(message), 'Let me check both:', 'the sentence still stays');
}

// 11. Site scripts carry the conversation data too: their text is never a message (and is never indexed).
{
  const w = load(`<script type="application/json">${CALL('ver')}</script><p>Hello</p>${code(CALL('hostname'))}`);
  const doc = w.document;
  const message = assistant(doc);
  w.WMB.hide.scan();
  assert.equal(doc.querySelector('script').closest(`[${MESSAGE_ATTR}]`), null, 'a script is not a message');
  assert.equal(message.closest(`[${MESSAGE_ATTR}]`), null, 'the script does not get its reply hidden');
  assert.equal(message.querySelectorAll(`[${MESSAGE_ATTR}]`).length, 1, 'the real call block still hides');
  assert.equal(visible(message), 'Hello', 'and the sentence stays');
}

// 12. Turning the option off puts everything back (including inline spans); on hides it again.
{
  const w = load(`<p>Let me check: ${CALL('ver')}</p>${code(CALL('hostname'))}`);
  const doc = w.document;
  const message = assistant(doc);
  w.WMB.hide.scan();
  w.WMB.hide.running(message.querySelector('pre'));
  assert.ok(doc.querySelector(`[${HIDDEN_ATTR}]`) || doc.querySelector(`[${MESSAGE_ATTR}]`), 'something is hidden');
  w.WMB.hide.configure(false);
  assert.equal(doc.querySelector(`[${MESSAGE_ATTR}]`), null, 'no hidden message is left');
  assert.equal(doc.querySelector(`[${HIDDEN_ATTR}]`), null, 'no hidden span is left');
  assert.equal(chips(doc).length, 0, 'no line is left');
  assert.ok(visible(message).includes('run_command'), 'the raw protocol is back');
  w.WMB.hide.configure(true);
  assert.ok(doc.querySelector(`[${HIDDEN_ATTR}]`), 'turning it on hides the inline call again');
}

// 13. A reply may mix a call beside a sentence with a call block: both get their line, and none stays raw.
{
  const w = load(`<p>First: ${CALL('ver')}</p>${code(CALL('hostname'))}`);
  const doc = w.document;
  const message = assistant(doc);
  w.WMB.hide.scan();
  w.WMB.hide.running(message.querySelector('pre'));
  assert.equal(chips(doc).length, 2, 'the inline call and the block each get a running line');
  assert.ok(visible(message).includes('First:'), 'the sentence stays');
  assert.ok(!visible(message).includes('mcp_call'), 'no raw call is left visible');
}

// 14. A call whose result never becomes a line (staged send, a site that swallowed the message, a cleanup
//     miss) must leave `running` when the tool ends — the lifecycle cannot depend on the result being hidden.
{
  const w = load(code(CALL('ver')));
  const doc = w.document;
  const message = assistant(doc);
  w.WMB.hide.scan();
  w.WMB.hide.running(message.querySelector('pre'));
  const line = () => doc.querySelector(`[${CHIP_ATTR}]`);
  assert.ok(line().textContent.includes('running'), 'the call is running');
  w.WMB.hide.settled(message, { server: 'terminal', name: 'run_command' }, 'ok');
  assert.ok(!line().textContent.includes('running'), 'a finished call does not keep claiming it is running');
  assert.ok(line().textContent.includes('ok'), 'and it says how it ended');
  // The chat moves on: a settled line is history (like a result line), not a lie, so it stays.
  const later = doc.createElement('article');
  later.setAttribute('data-turn', 'user');
  later.innerHTML = '<div data-message-author-role="user"><p>thanks</p></div>';
  doc.getElementById('thread').append(later);
  w.WMB.hide.scan();
  assert.ok(line(), 'a settled line is not withdrawn as if it were still running');
}

// 15. A timeout and a refusal get their own word, not `running` and not `ok`.
{
  const w = load(`${code(CALL('slow'))}\n${code(CALL('denied'))}`);
  const doc = w.document;
  w.WMB.hide.scan();
  w.WMB.hide.running(assistant(doc).querySelector('pre'));
  const lines = () => chips(doc).join(' | ');
  w.WMB.hide.settled(assistant(doc), { server: 'terminal', name: 'run_command' }, 'timeout');
  assert.ok(lines().includes('timeout'), 'a timed-out call says timeout');
  assert.ok(!lines().includes('running'), 'and none of them still says running');
}

// 16. When the result line DOES arrive, it replaces the settled line: one widget, no duplicate.
{
  const w = load(code(CALL('ver')));
  const doc = w.document;
  w.WMB.hide.scan();
  w.WMB.hide.running(assistant(doc).querySelector('pre'));
  w.WMB.hide.settled(assistant(doc), { server: 'terminal', name: 'run_command' }, 'ok');
  const thread = doc.getElementById('thread');
  const result = doc.createElement('article');
  result.setAttribute('data-turn', 'user');
  result.innerHTML = `<div data-message-author-role="user"><div class="markdown"><p>${RESULT('ver')}</p></div></div>`;
  thread.append(result);
  w.WMB.hide.scan();
  const lines = chips(doc);
  assert.equal(lines.length, 1, 'the result line replaced the settled one');
  assert.ok(!lines[0].includes('running'), 'nothing is left on running');
}

/** A user message holding exactly the given text (textContent: the protocol text contains <…> placeholders). */
function appendUserText(w, text) {
  const doc = w.document;
  const art = doc.createElement('article');
  art.setAttribute('data-turn', 'user');
  const bubble = doc.createElement('div');
  bubble.setAttribute('data-message-author-role', 'user');
  const p = doc.createElement('p');
  p.textContent = text;
  bubble.append(p);
  art.append(bubble);
  doc.getElementById('thread').append(art);
  return art;
}

/**
 * A Claude turn as the site renders it today: `[data-testid=transcript-row]` > `div[role=article]` > `div.mt-6`
 * > `.group/message-row` > the message. A USER message marker (`[data-testid=user-message]`) sits INSIDE the
 * visual bubble; an ASSISTANT reply carries an sr-only `h3` that duplicates its text (the call included).
 */
function claudeTurn(w, role, key, html, label = '') {
  const doc = w.document;
  const sizer = doc.querySelector('[data-testid="transcript-sizer"]');
  const row = doc.createElement('div');
  row.setAttribute('data-testid', 'transcript-row');
  const article = doc.createElement('div');
  article.setAttribute('role', 'article');
  const outer = doc.createElement('div');
  outer.className = role === 'user' ? 'mt-6' : 'mt-xs';
  const group = doc.createElement('div');
  group.className = 'group/message-row';
  const turn = doc.createElement('div');
  turn.className = 'group/message-row';
  turn.setAttribute('data-turn-key', key);
  if (role === 'user') {
    const bubble = doc.createElement('div');
    bubble.className = 'group/bubble';
    const body = doc.createElement('div');
    body.className = 'cds-user-message-body';
    const marker = doc.createElement('div');
    marker.setAttribute('data-testid', 'user-message');
    const contents = doc.createElement('div');
    contents.className = 'contents';
    contents.innerHTML = html;
    marker.append(contents);
    body.append(marker);
    bubble.append(body);
    // Claude's sr-only copy of the turn, OUTSIDE the message marker: chrome that happens to carry the text.
    const hiddenLabel = doc.createElement('h3');
    hiddenLabel.className = 'sr-only select-none';
    hiddenLabel.textContent = `You said: ${contents.textContent}`;
    turn.append(hiddenLabel, bubble);
  } else {
    turn.setAttribute('data-testid', 'assistant-message');
    turn.setAttribute('data-is-streaming', 'false');
    const contents = doc.createElement('div');
    contents.className = 'contents';
    contents.innerHTML = html;
    const hiddenLabel = doc.createElement('h3');
    hiddenLabel.className = 'sr-only';
    hiddenLabel.textContent = `Claude responded: ${label}`;
    turn.append(hiddenLabel, contents);
  }
  group.append(turn);
  outer.append(group);
  article.append(outer);
  row.append(article);
  sizer.append(row);
  return { row, article, outer, group, turn, marker: turn.querySelector(role === 'user' ? '[data-testid="user-message"]' : '[data-testid="assistant-message"]') };
}

// 16b. deduplicated / halted / unaccounted lines are terminal words, never `running` left behind.
{
  const named = (name) => `{"mcp_call":{"server":"terminal","name":"${name}","arguments":{}}}`;
  const w = load(`${code(CALL('dup'))}\n${code(named('other_tool'))}\n${code(named('ghost'))}`);
  const doc = w.document;
  const message = assistant(doc);
  w.WMB.hide.scan();
  w.WMB.hide.running(message.querySelector('pre'));
  const lines = () => chips(doc).join(' | ');
  assert.equal((lines().match(/running/g) ?? []).length, 3, 'three calls are running');

  w.WMB.hide.settled(message, { server: 'terminal', name: 'run_command' }, 'deduplicated');
  assert.ok(lines().includes('held'), 'a deduplicated (hold) result says held');
  w.WMB.hide.settled(message, { server: 'terminal', name: 'other_tool' }, 'halted');
  assert.ok(lines().includes('halted'), 'a halted call says halted');
  assert.ok(lines().includes('running'), 'the call nobody accounted for is still running at this point');

  // core_bridge's sweep after a delivery: any line the parser did not execute gets an honest terminal word.
  w.WMB.hide.settled(message, null, 'no_result');
  assert.ok(lines().includes('no result'), 'the unaccounted call says no result');
  assert.ok(!lines().includes('running'), 'no widget is left on running');
}

// 17. The Reminder text (the pill's button) becomes one centred divider, not a wall of rules.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const message = appendUserText(w, w.WMB.reminderText());
  w.WMB.hide.scan();
  const bubble = message.querySelector('[data-message-author-role="user"]');
  assert.ok(bubble.hasAttribute(NOTICE_MESSAGE_ATTR), 'the reminder message is replaced by a divider');
  assert.equal(bubble.style.getPropertyValue('display'), 'none', 'the message itself is hidden');
  assert.equal(chips(doc).length, 0, 'it is not a tool result: no MCP line');
  const divider = doc.querySelector(`[${NOTICE_ATTR}]`);
  assert.ok(divider, 'a divider stands in for it');
  assert.equal(divider.parentElement, message, 'the divider sits in the turn background, not inside the bubble');
  assert.equal(divider.nextElementSibling, bubble, 'and takes the place of that message in the turn');
  assert.equal(divider.getAttribute('role'), 'separator', 'and it is a separator for assistive tech');
  assert.match(divider.textContent, /sent reminder/, 'the label says what was sent');
  assert.equal(divider.children.length, 3, 'two rules with the centred label between them');
  assert.equal(divider.children[1].textContent, 'sent reminder', 'the label is the middle child');
  assert.equal(divider.children[0].textContent, '', 'the left rule is decoration');
  assert.equal(divider.children[2].textContent, '', 'the right rule is decoration');
  assert.ok(divider.children[0].style.getPropertyValue('flex'), 'and they stretch (flex) toward the edges');
}

// 18. The Instruction text is labelled as such; a second scan does not add another divider.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  appendUserText(w, w.WMB.instructionsText());
  w.WMB.hide.scan();
  w.WMB.hide.scan();
  const dividers = [...doc.querySelectorAll(`[${NOTICE_ATTR}]`)];
  assert.equal(dividers.length, 1, 'one divider, however many scans ran');
  assert.match(dividers[0].textContent, /sent instructions/, 'the instructions get their own label');
}

// 19. The site reused the hidden message for another reply: the divider goes and the text comes back.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const message = appendUserText(w, w.WMB.reminderText());
  const bubble = message.querySelector('[data-message-author-role="user"]');
  w.WMB.hide.scan();
  assert.ok(doc.querySelector(`[${NOTICE_ATTR}]`), 'the divider is there');
  bubble.innerHTML = '<p>a normal question</p>';
  w.WMB.hide.scan();
  assert.equal(doc.querySelector(`[${NOTICE_ATTR}]`), null, 'the divider of a reused message is gone');
  assert.ok(!bubble.hasAttribute(NOTICE_MESSAGE_ATTR), 'and the message is not a notice any more');
  assert.notEqual(bubble.style.getPropertyValue('display'), 'none', 'the new text is visible');
}

// 20. A site re-render that keeps the message but drops our divider (or brings a child back) is repaired:
//     the divider goes back inside the message and every other child is hidden again.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const message = appendUserText(w, w.WMB.reminderText());
  const bubble = message.querySelector('[data-message-author-role="user"]');
  w.WMB.hide.scan();
  const divider = doc.querySelector(`[${NOTICE_ATTR}]`);
  divider.remove();
  bubble.style.removeProperty('display');
  w.WMB.hide.scan();
  const repaired = doc.querySelector(`[${NOTICE_ATTR}]`);
  assert.ok(repaired, 'the divider is back after the site dropped it');
  assert.equal(repaired.parentElement, message, 'in the same turn');
  assert.equal(repaired.nextElementSibling, bubble, 'right before its message');
  assert.equal(bubble.style.getPropertyValue('display'), 'none', 'and the message is hidden again');
}

// 20. Turning compact off removes the divider and puts the text back; turning it on hides it again.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const message = appendUserText(w, w.WMB.reminderText());
  const bubble = message.querySelector('[data-message-author-role="user"]');
  w.WMB.hide.scan();
  w.WMB.hide.configure(false);
  assert.equal(doc.querySelector(`[${NOTICE_ATTR}]`), null, 'no divider with compact off');
  assert.ok(!bubble.hasAttribute(NOTICE_MESSAGE_ATTR), 'the message is not a notice any more');
  assert.notEqual(bubble.style.getPropertyValue('display'), 'none', 'the protocol text is back on screen');
  w.WMB.hide.configure(true);
  assert.ok(doc.querySelector(`[${NOTICE_ATTR}]`), 'turning it on brings the divider back');
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 1, 'exactly one');
}

// 21. A user message that merely STARTS with the word LongArm is never swallowed.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const message = appendUserText(w, 'LongArm: this is my own question, please ignore the rest.');
  w.WMB.hide.scan();
  assert.equal(doc.querySelector(`[${NOTICE_ATTR}]`), null, 'no divider for ordinary prose');
  assert.ok(!message.hasAttribute(NOTICE_MESSAGE_ATTR), 'and the message is not a notice');
}

// 22. Normal mode (compact off) shows no lines at all: the lifecycle events are harmless there.
{
  const w = load(code(CALL('ver')));
  const doc = w.document;
  w.WMB.hide.configure(false);
  w.WMB.hide.running(assistant(doc).querySelector('pre'));
  w.WMB.hide.settled(assistant(doc), { server: 'terminal', name: 'run_command' }, 'ok');
  assert.equal(chips(doc).length, 0, 'no compact line exists with the option off');
  assert.ok(visible(assistant(doc)).includes('mcp_call'), 'and the raw call is on screen, as before');
}

// 23. A result that lands BY ITSELF is hidden by the mutation pass, before any sweep — and a node the site
// reuses for different text is put back by the cheap upkeep, without scan() being called for either.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const message = appendUserText(w, RESULT('ver'));
  await new Promise((resolve) => setTimeout(resolve, 20)); // the observer's own microtask
  assert.ok(message.closest(`[${MESSAGE_ATTR}]`), 'the result is hidden without scan() being called');
  assert.equal(doc.querySelectorAll(`[${CHIP_ATTR}]`).length, 1, 'and its compact line is already there');

  message.querySelector('p').textContent = 'an unrelated answer';
  await new Promise((resolve) => setTimeout(resolve, 500)); // the upkeep pass (400 ms at most)
  assert.equal(message.closest(`[${MESSAGE_ATTR}]`), null, 'a reused node comes back on its own');
  assert.equal(doc.querySelectorAll(`[${CHIP_ATTR}]`).length, 0, 'and its line goes with it');
  w.close();
}

// 24. A turn the site has not committed yet (a chat still streaming: no role/turn marker on the message, the
//     text sits inside the site's bubble) still gets its divider on the chat background — the bubble goes too.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const turn = doc.createElement('article'); // the turn wrapper, still without any marker
  const bubble = doc.createElement('div'); // the site's blue bubble
  const body = doc.createElement('div');
  body.textContent = w.WMB.reminderText();
  bubble.append(body);
  turn.append(bubble);
  doc.getElementById('thread').append(turn);
  w.WMB.hide.scan();
  const divider = doc.querySelector(`[${NOTICE_ATTR}]`);
  assert.ok(divider, 'the reminder became a divider');
  assert.equal(divider.parentElement, turn, 'the divider sits in the turn, not inside the site bubble');
  assert.equal(divider.nextElementSibling, bubble, 'right where the bubble was');
  assert.equal(bubble.style.getPropertyValue('display'), 'none', 'the whole bubble is hidden, not only its text');

  // The site commits the turn (a re-render with its markers): one divider, in the same place, no duplicate.
  turn.replaceChildren();
  const committed = doc.createElement('div');
  committed.setAttribute('data-message-author-role', 'user');
  const text = doc.createElement('p');
  text.textContent = w.WMB.reminderText();
  committed.append(text);
  turn.append(committed);
  w.WMB.hide.scan();
  const dividers = [...doc.querySelectorAll(`[${NOTICE_ATTR}]`)];
  assert.equal(dividers.length, 1, 'still exactly one divider after the re-render');
  assert.equal(dividers[0].parentElement, turn, 'in the turn background');
  assert.equal(dividers[0].nextElementSibling, committed, 'right before the committed message');
}

// 25. While a turn is still streaming the site can hold TWO copies of the sent text (its own and the
//     committed one): one divider covers both, and it stays when the copy the site dropped goes away.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const text = w.WMB.reminderText();
  const pending = doc.createElement('article'); // the streaming copy: no markers
  const bubble = doc.createElement('div');
  bubble.textContent = text;
  pending.append(bubble);
  doc.getElementById('thread').append(pending);
  w.WMB.hide.scan();
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 1, 'the streaming copy gets its divider');

  const committed = doc.createElement('article'); // the committed copy, with the site's own markers
  committed.setAttribute('data-turn', 'user');
  const message = doc.createElement('div');
  message.setAttribute('data-message-author-role', 'user');
  const p = doc.createElement('p');
  p.textContent = text;
  message.append(p);
  committed.append(message);
  doc.getElementById('thread').append(committed);
  w.WMB.hide.scan();
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 1, 'the second copy does not add a second divider');
  assert.equal(message.style.getPropertyValue('display'), 'none', 'and the committed copy is hidden too');

  pending.remove(); // the site drops the streaming copy once the answer begins
  w.WMB.hide.scan();
  const dividers = [...doc.querySelectorAll(`[${NOTICE_ATTR}]`)];
  assert.equal(dividers.length, 1, 'one divider survives the copy the site removed');
  assert.equal(dividers[0].parentElement, committed, 'it moved to the copy that stayed');
  assert.equal(dividers[0].nextElementSibling, message, 'right before the message');

  // Two reminders the user really sent apart keep their own dividers: the reply between them is content.
  const reply = doc.createElement('article');
  reply.setAttribute('data-turn', 'assistant');
  const answer = doc.createElement('div');
  answer.setAttribute('data-message-author-role', 'assistant');
  answer.innerHTML = '<p>done</p>';
  reply.append(answer);
  doc.getElementById('thread').append(reply);
  appendUserText(w, w.WMB.reminderText());
  w.WMB.hide.scan();
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 2, 'a separate send keeps its own divider');
}

// 26. Claude's real shape: transcript rows, the user marker INSIDE the bubble, and an sr-only copy of every
//     assistant reply (the call included). The divider lands on the turn background, and the reply that only
//     quotes a call never climbs out and swallows the rest of the conversation.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const main = doc.querySelector('main');
  const list = doc.createElement('div');
  list.setAttribute('data-testid', 'transcript-list');
  const sizer = doc.createElement('div');
  sizer.setAttribute('data-testid', 'transcript-sizer');
  list.append(sizer);
  main.append(list);

  const reminder = claudeTurn(w, 'user', 'u1', `<p>${w.WMB.reminderText()}</p>`);
  const callRow = claudeTurn(w, 'assistant', 'a1', code(CALL('ver')), CALL('ver'));
  const proseCall = claudeTurn(w, 'assistant', 'a3', `<p>One moment.</p>${code(CALL('hostname'))}`, 'One moment.');
  const answer = claudeTurn(w, 'assistant', 'a2', '<p>The connection works.</p>', 'The connection works.');
  w.WMB.hide.scan();

  const divider = doc.querySelector(`[${NOTICE_ATTR}]`);
  assert.ok(divider, 'the reminder became a divider');
  assert.equal(divider.closest('.cds-user-message-body'), null, 'the divider is never inside the message bubble');
  assert.equal(divider.closest('[class~="group/bubble"]'), null, 'and not inside its wrapper either');
  assert.equal(divider.parentElement, reminder.article, 'it sits on the turn background');
  assert.equal(divider.nextElementSibling, reminder.outer, 'right where the message was');
  assert.equal(reminder.outer.style.getPropertyValue('display'), 'none', 'the message row (bubble included) is hidden');
  assert.equal(doc.querySelector(`[${NOTICE_MESSAGE_ATTR}]`), reminder.outer, 'one notice message: the reminder only');

  // The Claude "everything disappears" regression: the wrapper that starts with the reminder text is not a
  // notice, however many assistant rows follow it.
  assert.equal(sizer.style.getPropertyValue('display'), '', 'the transcript wrapper is NOT hidden');
  assert.equal(answer.row.querySelector(`[${MESSAGE_ATTR}]`), null, 'the final answer row is not hidden');
  assert.ok(visible(answer.row).includes('The connection works.'), 'and its text stays on screen');
  assert.ok(callRow.turn.hasAttribute(MESSAGE_ATTR), 'a calls-only reply is replaced by its line, as on ChatGPT');
  assert.ok(!proseCall.turn.hasAttribute(MESSAGE_ATTR), 'prose beside a call keeps its message');
  assert.ok(visible(proseCall.row).includes('One moment.'), 'and the prose is still on screen');
}

// 27. One result, two copies of its block in the message text: a long result is attached as a FILE too, and
//     Claude previews that file inside the message (the preview is the same block with a shorter body). One
//     compact line, and it keeps the LONGEST copy.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const list = doc.createElement('div');
  list.setAttribute('data-testid', 'transcript-list');
  const sizer = doc.createElement('div');
  sizer.setAttribute('data-testid', 'transcript-sizer');
  list.append(sizer);
  doc.querySelector('main').append(list);
  const body = `${'line of output '.repeat(12)}END`;
  const block = (value) => `[MCP_RESULT server="terminal" tool="run_command" status="ok"] ${value} [/MCP_RESULT]`;
  claudeTurn(w, 'user', 'r1', `<p>${block(body.slice(0, 50))}</p><p>${block(body)}</p>`);
  w.WMB.hide.scan();
  const lines = [...doc.querySelectorAll(`[${CHIP_ATTR}]`)];
  assert.equal(lines.length, 1, 'the file preview does not add a second line');
  const detail = lines[0].nextElementSibling;
  assert.ok(detail?.hasAttribute('data-wmb-detail'), 'the line carries its own detail');
  assert.ok((detail.textContent || '').includes('END'), 'and the detail is the full result, not the preview');
  // The line and its detail live in ONE column box: on a row-flex message (Gemini) they would otherwise sit
  // side by side and the detail would open to the RIGHT of the line.
  const box = lines[0].parentElement;
  assert.equal(detail.parentElement, box, 'the line and the detail share their box');
  assert.equal(box.getAttribute('data-wmb-line'), '1', 'the box is ours');
  assert.match(box.style.getPropertyValue('flex-direction'), /column/, 'and it stacks them vertically');
}

// 28. ChatGPT's CURRENT renderer (verified live): one `[data-turn-key]` per message, no
//     `data-message-author-role` / `data-turn`, and the user turn carries `group/user-message`. The boundaries
//     must come from the turn marker: the divider stays out of the bubble, hiding stays inside the turn, and an
//     answer turn beside a call turn is never swallowed (the old selectors made the notice machinery grab
//     layout wrappers like the app header while the page streamed).
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const main = doc.querySelector('main');
  // The real shape: an EXCHANGE (`data-turn-key`) holds a column with TWO message blocks, and the role lives
  // only in each block's sr-only heading. The real adapter has to mark them before any selector can see it.
  const exchange = (key, userHtml, assistantHtml) => {
    const turn = doc.createElement('div');
    turn.setAttribute('data-turn-key', key);
    turn.innerHTML = `<div><div class="relative flex flex-col"><div class="group flex flex-col">`
      + `<div class="column">`
      + `<div class="msg-block"><div><h4 class="sr-only">You said: …</h4></div>${userHtml}</div>`
      + `<div class="msg-block"><div><h4 class="sr-only">ChatGPT said: …</h4></div>${assistantHtml}</div>`
      + `</div></div></div></div>`;
    main.append(turn);
    return {
      turn,
      column: turn.querySelector('.column'),
      userBlock: turn.querySelectorAll('.msg-block')[0],
      answerBlock: turn.querySelectorAll('.msg-block')[1],
    };
  };
  const userBubble = (text) => `<div class="group/user-message flex flex-col items-end"><div class="w-full">`
    + `<div class="group/user-message flex w-full flex-col"><div class="bg-user-message text-user-message min-w-0">`
    + `<p>${text}</p></div></div></div></div>`;
  const first = exchange('x1', userBubble(w.WMB.reminderText()), `<div class="assistant-content">${code(CALL('ver'))}</div>`);
  const second = exchange('x2', userBubble(RESULT('ver')), '<div class="assistant-content"><p>The connection works.</p></div>');

  // The REAL ChatGPT adapter: its `prime()` marks the blocks from the sr-only headings.
  w.eval(read('content_scripts/adapters/base_adapter.js'));
  w.eval(read('content_scripts/adapters/chatgpt.js'));
  const adapter = w.WMB.findAdapter('chatgpt.com');
  assert.ok(adapter, 'the ChatGPT adapter is registered');
  assert.equal(adapter.getAssistantMessages().length, 2, 'the adapter finds the two assistant blocks');
  assert.equal(adapter.getUserMessages().length, 2, 'and the two user blocks');

  w.WMB.hide.scan();

  const divider = doc.querySelector(`[${NOTICE_ATTR}]`);
  assert.ok(divider, 'the reminder became a divider');
  assert.equal(divider.closest('[class~="group/user-message"]'), null, 'the divider is outside the bubble');
  assert.equal(divider.parentElement, first.column, 'it sits in the turn background, beside the exchange');
  assert.equal(divider.nextElementSibling, first.userBlock, 'right where the message was');
  assert.equal(first.userBlock.style.getPropertyValue('display'), 'none', 'the user message block is hidden');
  assert.ok(first.answerBlock.hasAttribute(MESSAGE_ATTR), 'the calls-only reply is replaced by its line');
  assert.equal(doc.querySelectorAll(`[${NOTICE_MESSAGE_ATTR}]`).length, 1, 'one notice message only');
  assert.ok(!doc.querySelector(`[${NOTICE_MESSAGE_ATTR}]`).textContent.includes('The connection works.'), 'and it never covers an answer');

  assert.equal(doc.querySelectorAll(`[${CHIP_ATTR}]`).length, 1, 'the result leaves exactly one line');
  assert.ok(second.column.contains(doc.querySelector(`[${CHIP_ATTR}]`)), 'the line sits in the result exchange');
  assert.ok(second.userBlock.hasAttribute(MESSAGE_ATTR), 'the result block is hidden');
  assert.ok(!second.answerBlock.hasAttribute(MESSAGE_ATTR), 'the answer block next to it is NOT hidden');
  assert.ok(visible(second.answerBlock).includes('The connection works.'), 'and its text stays on screen');
  assert.ok(first.answerBlock.hasAttribute(MESSAGE_ATTR), 'the calls-only reply is replaced by its line');
}

// 29. hide.js is injected BEFORE the site adapters, so its first pass is blind on the current ChatGPT renderer.
//     When the adapter arrives, every guess is put back and the same text is hidden again with real boundaries:
//     one divider, outside the bubble, and the answer is untouched (the divider used to churn mid-stream).
{
  const dom = new JSDOM('<!doctype html><html><body><main id="root"></main></body></html>', { url: 'https://chatgpt.com/c/x', runScripts: 'outside-only' });
  for (const file of SCRIPTS) dom.window.eval(read(file));
  const w = dom.window;
  const doc = w.document;
  const main = doc.getElementById('root');
  const exchange = doc.createElement('div');
  exchange.setAttribute('data-turn-key', 'x1');
  exchange.innerHTML = `<div><div class="relative flex flex-col"><div class="group flex flex-col">`
    + `<div class="column">`
    + `<div class="msg-block"><div><h4 class="sr-only">You said: …</h4></div>`
    + `<div class="group/user-message flex flex-col items-end"><div class="w-full">`
    + `<div class="group/user-message flex w-full flex-col"><div class="bg-user-message text-user-message min-w-0">`
    + `<p>${w.WMB.reminderText()}</p></div></div></div></div></div>`
    + `<div class="msg-block"><div><h4 class="sr-only">ChatGPT said: …</h4></div>`
    + `<div class="assistant-content"><p>The connection works.</p></div></div>`
    + `</div></div></div></div>`;
  main.append(exchange);

  // The blind pass (no adapter registered yet): it may guess, and it does.
  w.WMB.hide.scan();
  const blind = doc.querySelectorAll(`[${NOTICE_ATTR}]`).length;

  // The adapters register (as in the real injection batch), and the next pass repairs the guesses.
  w.eval(read('content_scripts/adapters/base_adapter.js'));
  w.eval(read('content_scripts/adapters/chatgpt.js'));
  w.WMB.hide.scan();
  await new Promise((resolve) => setTimeout(resolve, 80)); // the repair schedules one clean pass
  const dividers = [...doc.querySelectorAll(`[${NOTICE_ATTR}]`)];
  assert.equal(dividers.length, 1, `one divider after the repair (the blind pass made ${blind})`);
  assert.equal(dividers[0].closest('[class~="group/user-message"]'), null, 'and it is outside the bubble');
  assert.equal(doc.querySelectorAll(`[${NOTICE_MESSAGE_ATTR}]`).length, 1, 'exactly one notice message');
  assert.ok(!doc.querySelector(`[${NOTICE_MESSAGE_ATTR}]`).textContent.includes('The connection works.'), 'the notice never covers the answer');
  const answer = exchange.querySelectorAll('.msg-block')[1];
  assert.ok(!answer.hasAttribute(MESSAGE_ATTR), 'the answer block stays visible');
  assert.ok(visible(answer).includes('The connection works.'), 'with its text on screen');
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 1, 'and no second divider appears on the follow-up pass');
}

// 30. A line must stay VISIBLE when the site re-renders its message inside a turn we hide (Claude hides the
//     whole turn when the result message is replaced): the line is lifted before that hidden wrapper.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  appendUserText(w, RESULT('ver'));
  w.WMB.hide.scan();
  const line = doc.querySelector(`[${CHIP_ATTR}]`);
  assert.ok(line, 'the result line exists');
  const hidden = doc.querySelector(`[${MESSAGE_ATTR}]`);
  assert.ok(hidden, 'the result message is hidden');
  // What the site did: a new turn wrapper (also hidden by us) now holds the message AND our line.
  const turn = doc.createElement('div');
  turn.setAttribute(MESSAGE_ATTR, '1');
  turn.style.setProperty('display', 'none', 'important');
  hidden.parentNode.insertBefore(turn, hidden);
  const box = line.closest('[data-wmb-line]') ?? line;
  turn.append(box, hidden);
  assert.ok(box.closest(`[${MESSAGE_ATTR}]`), 'the line is inside the hidden turn before the pass');

  w.WMB.hide.scan();
  assert.equal(box.closest(`[${MESSAGE_ATTR}]`), null, 'the line was lifted out of the hidden turn');
  assert.equal(line.nextElementSibling?.hasAttribute('data-wmb-detail'), true, 'with its detail beside it');
  assert.equal(box.parentElement, turn.parentElement, 'and it stands where the turn is');
}

// 31. A virtualized chat detaches a hidden message and re-inserts the SAME node: the result line must come
//     back with it (it used to be dropped for good, leaving the message hidden with no line).
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  appendUserText(w, RESULT('ver'));
  w.WMB.hide.scan();
  const target = doc.querySelector(`[${MESSAGE_ATTR}]`);
  assert.ok(target && doc.querySelector(`[${CHIP_ATTR}]`), 'the result is hidden with its line');

  const parent = target.parentNode;
  target.remove(); // the virtualized list detaches the hidden turn
  w.WMB.hide.scan();
  assert.equal(doc.querySelectorAll(`[${CHIP_ATTR}]`).length, 0, 'the line goes while the message is away');

  parent.append(target); // …and re-inserts the very same node
  w.WMB.hide.scan();
  const line = doc.querySelector(`[${CHIP_ATTR}]`);
  assert.ok(line, 'the line is back with the message');
  assert.equal(line.nextElementSibling?.hasAttribute('data-wmb-detail'), true, 'with its detail');
}

// 32. Same for an instruction divider: the entry waits while the message is detached.
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  const message = appendUserText(w, w.WMB.reminderText());
  w.WMB.hide.scan();
  const hidden = doc.querySelector(`[${NOTICE_MESSAGE_ATTR}]`);
  assert.ok(hidden && doc.querySelector(`[${NOTICE_ATTR}]`), 'the reminder is replaced by its divider');

  const parent = hidden.parentNode;
  hidden.remove();
  w.WMB.hide.scan();
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 0, 'the divider goes while the message is away');

  parent.append(hidden);
  w.WMB.hide.scan();
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 1, 'the divider is back with the message');
  assert.equal(doc.querySelector(`[${NOTICE_ATTR}]`).nextElementSibling, hidden, 'in its place');
}

// 33. Gemini renders the sent prompt optimistically, before the committed `user-query` exists. The notice must
//     never climb to the virtual scroller (its text starts with the prompt): that hid the whole conversation.
{
  const INSTRUCTION = 'LongArm: this chat has tools exposed through a user-installed extension. The extension runs each call '
    + 'outside the conversation and returns the result as a new message. The tools are not native function calls: LongArm '
    + 'uses a JSON-based messaging protocol to communicate with tools exposed by the installed extension.';
  const page = (scrollInner) => `<!doctype html><html><body><main id="main-content"><div id="chat-history" class="chat-history-scroll-container lm">`
    + '<infinite-scroller class="chat-history enable-lm-fast-follows">' + scrollInner + '</infinite-scroller></div></main></body></html>';
  const dom = new JSDOM(page(`<div class="optimistic"><div class="prompt">${INSTRUCTION}</div></div>`),
    { url: 'https://gemini.google.com/app/1', runScripts: 'outside-only' });
  for (const file of SCRIPTS) dom.window.eval(read(file));
  const w = dom.window;
  const doc = w.document;
  const scroller = doc.querySelector('infinite-scroller');
  w.WMB.hide.scan();
  assert.ok(!scroller.hasAttribute(NOTICE_MESSAGE_ATTR), 'the virtual scroller is never the notice’s message');
  assert.equal(scroller.style.getPropertyValue('display'), '', 'the transcript stays on screen');

  // Gemini commits the message: the optimistic copy is replaced by the real turn.
  scroller.innerHTML = `<div class="conversation-container"><user-query><div class="query-text">${INSTRUCTION}</div></user-query></div>`
    + '<div class="conversation-container"><model-response><message-content><p>Understood.</p></message-content></model-response></div>';
  w.WMB.hide.scan();
  const committed = doc.querySelector('user-query');
  assert.ok(committed.hasAttribute(NOTICE_MESSAGE_ATTR), 'the committed instruction is hidden');
  assert.ok(!scroller.hasAttribute(NOTICE_MESSAGE_ATTR), 'and the scroller still holds the conversation');
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 1, 'one divider stands for it');
  assert.equal(doc.querySelector(`[${NOTICE_ATTR}]`).textContent.trim(), 'sent instructions');
  assert.ok(visible(scroller).includes('Understood.'), 'the AI’s reply is untouched');

  // The next user turn is a result: it leaves one compact line, not another swallowed transcript.
  const resultTurn = doc.createElement('div');
  resultTurn.className = 'conversation-container';
  resultTurn.innerHTML = `<user-query><div class="query-text">${RESULT('date')}</div></user-query>`;
  scroller.append(resultTurn);
  w.WMB.hide.scan();
  const resultHidden = resultTurn.hasAttribute(MESSAGE_ATTR)
    || Boolean(resultTurn.querySelector('user-query')?.closest(`[${MESSAGE_ATTR}]`));
  assert.ok(resultHidden, 'the result message disappears');
  assert.ok(!scroller.hasAttribute(MESSAGE_ATTR), 'the result never hides the transcript');
  assert.equal(chips(doc).length, 1, 'and leaves its compact line');
}

// 34. An answer that quotes the word `MCP_RESULT` (or the instructions' own example) is not a stuck result:
//     the compact reporter must not raise a false "no element holding the full result" every few seconds.
{
  const w = load('<p>The protocol name is MCP_RESULT, a word in this answer, not a wrapper.</p>');
  const doc = w.document;
  const reports = [];
  w.WMB.hide.reporter = (message) => reports.push(String(message));
  w.WMB.hide.scan();
  assert.equal(reports.length, 0, 'a quoted word does not report a stuck result');
  assert.ok(visible(assistant(doc)).includes('MCP_RESULT'), 'and the answer stays on screen');
}

// 35. A site that copies a whole turn (Claude's virtualized rows) copies our divider and line with it. A copy
//     has no entry behind it: it is removed, and the real one stays (three "sent instructions" were on screen).
{
  const w = load('<p>ok</p>');
  const doc = w.document;
  appendUserText(w, w.WMB.reminderText());
  appendUserText(w, RESULT('ver'));
  w.WMB.hide.scan();
  const divider = doc.querySelector(`[${NOTICE_ATTR}]`);
  const chip = doc.querySelector(`[${CHIP_ATTR}]`);
  assert.ok(divider && chip, 'the divider and the line exist');
  const dividerCopy = divider.cloneNode(true);
  divider.parentElement.append(dividerCopy);
  const lineCopy = chip.parentElement.cloneNode(true);
  chip.parentElement.parentElement.append(lineCopy);

  w.WMB.hide.scan();
  assert.equal(doc.querySelectorAll(`[${NOTICE_ATTR}]`).length, 1, 'the copied divider is removed');
  assert.equal(doc.querySelectorAll(`[${CHIP_ATTR}]`).length, 1, 'the copied line is removed');
  assert.ok(divider.isConnected && chip.isConnected, 'the real divider and line stay');
}

console.log('✔ test_hide_compact: inline calls, batch widgets, instruction/reminder dividers, wiped display, reused elements, lifecycle settlement and screen-reader labels all keep the chat honest');
process.exit(0);
