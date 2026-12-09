/**
 * test_halted_cycle.mjs — integration: a terminal (`halted`) request is answered ONCE, never re-dispatched,
 * and only a new user turn starts a new cycle.
 *
 * Drives the REAL content scripts (`core_bridge`, `call_registry`, the ChatGPT adapter, `hide`) against a
 * ChatGPT-like page in jsdom. The counters are taken at the real boundaries:
 *   · dispatch  — a `CALL_TOOL` message to the service worker (the tool really runs);
 *   · delivery  — a message written into the chat (`sendMessage` / `sendToolResult`);
 *   · decisions — `CallRegistry.decide()` calls, i.e. what the request controller decided.
 * The final request state is read from the delivered result JSON (the same contract the AI sees).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(new URL('../package.json', import.meta.url));
let JSDOM;
try { ({ JSDOM } = require('jsdom')); } catch {
  console.error('✘ test_halted_cycle needs jsdom: run `npm install`');
  process.exit(1);
}

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SCRIPTS = [
  'content_scripts/constants.js',
  'content_scripts/utils.js',
  'content_scripts/mcp_parser.js',
  'content_scripts/prompt_builder.js',
  'content_scripts/hide.js',
  'content_scripts/ui_widget.js',
  'content_scripts/call_registry.js',
  'content_scripts/adapters/base_adapter.js',
  'content_scripts/adapters/chatgpt.js',
  'content_scripts/core_bridge.js',
];

const CMD = 'echo HALTED_CYCLE';
const CALL = `{"mcp_call":{"server":"terminal","name":"run_command","arguments":{"command":"${CMD}"}}}`;
const block = (text) => `<pre><code class="language-json">${text}</code></pre>`;
const turn = (role, inner) => `<article data-turn="${role}"><div data-message-author-role="${role}"><div class="markdown prose">${inner}</div></div></article>`;
const shell = (thread) => `<!doctype html><html><body><main><div class="thread">${thread}</div></main>
<form><div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox"></div>
<button data-testid="send-button" aria-label="Send prompt">Send</button></form></body></html>`;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One page load with the real scripts and a fake background that counts dispatches. */
function load() {
  const dom = new JSDOM(shell(''), { url: 'https://chatgpt.com/c/halted-cycle' });
  const { window } = dom;
  const sent = [];
  const storage = {};
  const stats = { dispatches: 0, decisions: [], registry: null };
  const session = {
    getItem: (key) => storage[key] ?? null,
    setItem: (key, value) => { storage[key] = String(value); },
    removeItem: (key) => { delete storage[key]; },
  };
  const context = vm.createContext({
    console, setTimeout, clearTimeout, Date, JSON, Set, Map, WeakMap, Promise, Math,
    window, document: window.document, location: window.location,
    Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement, Element: window.Element,
    HTMLTextAreaElement: window.HTMLTextAreaElement, HTMLInputElement: window.HTMLInputElement,
    getSelection: () => window.getSelection(), DataTransfer: window.DataTransfer, File: window.File, atob,
    InputEvent: window.InputEvent, Event: window.Event, ClipboardEvent: window.ClipboardEvent,
    DragEvent: window.DragEvent, MouseEvent: window.MouseEvent, KeyboardEvent: window.KeyboardEvent,
    sessionStorage: session,
    requestAnimationFrame: (fn) => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
    getComputedStyle: window.getComputedStyle.bind(window),
    navigator: window.navigator, crypto,
  });
  context.globalThis = context;

  const servers = [{ id: 's1', slug: 'terminal', name: 'terminal', url: 'ws://x', enabled: true, permission: 'allow', status: 'connected' }];
  const tools = [{ server: 'terminal', name: 'run_command', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } }];
  context.chrome = {
    runtime: {
      id: 'ext',
      onMessage: { addListener: () => {} },
      sendMessage: async (message) => {
        switch (message.type) {
          case 'GET_STATE':
            return { ok: true, epoch: 1, settings: { bridgeEnabled: true, autoSend: true, maxResultChars: 12000, hideProtocol: false, focusFallback: false }, servers };
          case 'GET_ACTIVE_TOOLS':
            return { ok: true, tools, guides: {} };
          case 'CLAIM_CALL':
            return { ok: true, fresh: true };
          case 'CALL_TOOL':
            stats.dispatches += 1; // the real boundary: the tool is dispatched
            return { ok: true, result: { content: [{ type: 'text', text: `out:${message.arguments?.command}` }] } };
          default:
            return { ok: true };
        }
      },
    },
  };

  for (const file of SCRIPTS) {
    // Instrument the ONE controller decision point (before core_bridge creates its registry).
    if (file.endsWith('core_bridge.js')) {
      const decide = context.WMB.CallRegistry.prototype.decide;
      context.WMB.CallRegistry.prototype.decide = function instrumented(key, options) {
        const decision = decide.call(this, key, options);
        stats.decisions.push({ action: decision.action, reason: decision.reason });
        stats.registry = this;
        return decision;
      };
    }
    vm.runInContext(read(file), context);
  }

  const WMB = context.WMB;
  WMB.isVisible = () => true;
  WMB.dom.setText = async (element, text, { append = true } = {}) => {
    sent.push(text); // one entry per message the extension writes into the chat
    element.textContent = append && element.textContent ? `${element.textContent}\n${text}` : text;
    return true;
  };
  WMB.dom.clearText = async (element) => { if (element) element.textContent = ''; };
  WMB.waitFor = async (fn) => fn() || true;
  const adapter = WMB.findAdapter('chatgpt.com');
  adapter.submit = async () => true;

  const append = (html) => window.document.querySelector('.thread').insertAdjacentHTML('beforeend', html);
  return { window, document: window.document, WMB, adapter, sent, stats, append };
}

/** The JSON body of a `[MCP_RESULT …]` message. */
const payloadOf = (message) => JSON.parse(message.slice(message.indexOf('\n') + 1, message.lastIndexOf('\n[/MCP_RESULT]')));

async function until(page, predicate, label, timeoutMs = 12_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return;
    page.adapter.rescan?.();
    await wait(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** An assistant message holding an old result as text (what a re-render / a quoted answer looks like). */
function appendResultText(page, text) {
  const article = page.document.createElement('article');
  article.setAttribute('data-turn', 'assistant');
  const holder = page.document.createElement('div');
  holder.setAttribute('data-message-author-role', 'assistant');
  const body = page.document.createElement('div');
  body.className = 'markdown prose';
  const paragraph = page.document.createElement('p');
  paragraph.textContent = text;
  body.append(paragraph);
  holder.append(body);
  article.append(holder);
  page.document.querySelector('.thread').append(article);
}

const page = load();
// `rescan` exists from the constructor (a no-op), so wait for the observer's own state: turnStartEls is
// null before observeResponses ran and a Set after it.
await until(page, () => page.adapter.turnStartEls != null, 'the adapter observer');

// ───────────── 1. One successful request: the original request id is born here ─────────────
page.adapter.markActivity();
page.append(turn('assistant', block(CALL)));
await until(page, () => page.sent.length === 1, 'the first result');
assert.equal(page.stats.dispatches, 1, 'the first call dispatched exactly once');
assert.match(page.sent[0], /status="ok"/);
const first = payloadOf(page.sent[0]);
assert.equal(first.status, 'completed');
assert.equal(first.cached, false);
assert.equal(typeof first.request_id, 'string');
const originalRequestId = first.request_id;

// ───────────── 2. The identical call inside the window: deduplicated / hold ─────────────
page.append(turn('assistant', block(CALL)));
await until(page, () => page.sent.length === 2, 'the deduplicated result');
assert.equal(page.stats.dispatches, 1, 'a duplicate is NOT dispatched');
assert.match(page.sent[1], /status="deduplicated"/);
const deduplicated = payloadOf(page.sent[1]);
assert.equal(deduplicated.status, 'deduplicated');
assert.equal(deduplicated.repeat.action, 'hold');
assert.equal(deduplicated.repeat.retry_allowed, false);
assert.equal(deduplicated.repeat.terminal, false);
assert.equal(deduplicated.repeat.original_request_id, originalRequestId);
assert.ok(deduplicated.repeat.retry_after_ms > 0, 'the retry window is reported');

// ───────────── 3. The next resend is halted: terminal for the turn ─────────────
page.append(turn('assistant', block(CALL)));
await until(page, () => page.sent.length === 3, 'the halted result');
assert.equal(page.stats.dispatches, 1, 'the halted call is NOT dispatched');
assert.match(page.sent[2], /status="halted"/);
const halted = payloadOf(page.sent[2]);
assert.equal(halted.status, 'halted');
assert.equal(halted.repeat.action, 'halt');
assert.equal(halted.repeat.terminal, true);
assert.equal(halted.repeat.requires_new_user_turn, true);
assert.equal(halted.repeat.original_request_id, originalRequestId);
assert.equal(page.stats.registry.snapshotHalted().size, 1, 'the controller holds ONE terminal key');

// ───────────── 4. More identical detections + old results: nothing new may run or be delivered ─────────────
const beforeDuplicates = { dispatches: page.stats.dispatches, deliveries: page.sent.length, decisions: page.stats.decisions.length };
for (let i = 0; i < 3; i += 1) {
  page.append(turn('assistant', block(CALL)));
  await wait(1300);
  page.adapter.rescan?.();
}
// A site re-render of the FIRST call message: a new DOM node, the same call.
const firstBlock = page.document.querySelector('pre');
const firstArticle = firstBlock.closest('article');
firstArticle.innerHTML = turn('assistant', block(CALL)).replace(/^<article[^>]*>|<\/article>$/g, '');
await wait(1300);
page.adapter.rescan?.();
// Old results quoted back into the conversation: data, never requests.
appendResultText(page, page.sent[2]);
appendResultText(page, page.sent[1]);
await wait(1300);
page.adapter.rescan?.();

assert.equal(page.stats.dispatches, beforeDuplicates.dispatches, 'NO new dispatch after the halt');
assert.equal(page.sent.length, beforeDuplicates.deliveries, 'NO duplicate result delivered after the halt');
assert.ok(
  page.stats.decisions.slice(beforeDuplicates.decisions).every((decision) => decision.action !== 'run'),
  'the controller never decided to run again',
);
assert.equal(page.sent.filter((message) => message.includes('status="halted"')).length, 1, 'the halted answer was delivered exactly once');
assert.equal(page.stats.registry.snapshotHalted().size, 1, 'the request is still terminal');

// ───────────── 5. A new USER turn is the only thing that reopens the cycle ─────────────
page.append(turn('user', '<p>run it again</p>'));
await wait(700); // the user-message observer clears the repeat registry
page.adapter.markActivity();
page.append(turn('assistant', block(CALL)));
await until(page, () => page.sent.length === 4, 'the result of the new turn');

assert.equal(page.stats.dispatches, 2, 'the new user turn allows ONE new dispatch');
assert.match(page.sent[3], /status="ok"/);
const fresh = payloadOf(page.sent[3]);
assert.equal(fresh.status, 'completed');
assert.ok(!('repeat' in fresh), 'the new turn is a normal run, not a repeat answer');
assert.notEqual(fresh.request_id, originalRequestId, 'it is a NEW request, not the terminal one');
assert.ok(!page.sent[3].includes(originalRequestId), 'the terminal request id is not reactivated');
assert.equal(page.stats.registry.snapshotHalted().size, 0, 'the terminal entry was cleared by the new user turn');

// ───────────── Report ─────────────
const actions = page.stats.decisions.map((d) => d.action);
const decisionTrace = page.stats.decisions.map((d) => `${d.action}:${d.reason}`).join(' → ');
// The first three are the ladder. Duplicate detections that still reach the controller must be halted
// (never run/hold) until the new user turn, which is the ONLY `run` after them.
assert.deepEqual(actions.slice(0, 3), ['run', 'hold', 'halt'], 'the request ladder is run → hold → halt');
assert.ok(actions.slice(3, -1).every((action) => action === 'halt'), 'after the halt, duplicate detections are only halted');
assert.equal(actions.at(-1), 'run', 'the new user turn is the next (and only) run');
assert.equal(actions.filter((action) => action === 'run').length, 2, 'exactly one dispatch per user turn');
console.log(`✔ test_halted_cycle: dispatch ${page.stats.dispatches} · delivery ${page.sent.length} · decisions ${decisionTrace}`);
console.log(`  halted state: delivered once, terminal until a new user turn · final state: ${fresh.status}`);
process.exit(0);

