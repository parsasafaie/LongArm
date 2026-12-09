// The first turn of a brand-new ChatGPT chat: the URL goes `/` → `/c/local-chatgpt%3A<uuid>` (the client draft
// id) → `/c/<server id>`. Neither move is a navigation: the turn must stay armed, the ledger must follow, and
// the first reply's `list_tools` call must still be detected and run.
//
// This is the regression that made the Instruction button look broken on ChatGPT: the draft-id assignment (made
// right after the send, before any message exists) reset the turn, so the streaming call was indexed as history.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const CALL = '{"mcp_call":{"server":"bridge","name":"list_tools"}}';

const dom = new JSDOM('<!doctype html><html><body><main id="root"></main></body></html>', {
  url: 'https://chatgpt.com/', runScripts: 'outside-only',
});
for (const file of ['content_scripts/constants.js', 'content_scripts/utils.js', 'content_scripts/mcp_parser.js', 'content_scripts/adapters/base_adapter.js', 'content_scripts/adapters/chatgpt.js']) {
  dom.window.eval(read(file));
}
const w = dom.window;
const doc = w.document;
const adapter = w.WMB.findAdapter('chatgpt.com');
assert.ok(adapter, 'the ChatGPT adapter is registered');

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let streaming = false;
adapter.isStreaming = () => streaming;

const detected = [];
adapter.observeResponses((result) => detected.push(result));
await settle(2700); // the page-load baseline window ends before the user sends

// The send: the turn is armed with a unique token (the URL has no chat id yet).
adapter.markActivity({ trustedSend: false });
const token = adapter.newChatToken;
const armed = adapter.turnStartedAt;
assert.ok(armed && token, 'the send arms the turn');

// ChatGPT assigns its LOCAL draft id right after the send, before any message is on screen.
dom.reconfigure({ url: 'https://chatgpt.com/c/local-chatgpt%3A1483af9b-297b-4c7e-9fa4-7f96dddb0868' });
adapter.rescan();
assert.equal(adapter.turnStartedAt, armed, 'the draft-id assignment did not reset the turn');

// The sent instruction and the reply the AI starts writing (a call block inside the assistant message).
streaming = true;
const main = doc.getElementById('root');
main.innerHTML = `<div data-turn-key="x1"><div><div class="relative flex flex-col"><div class="group flex flex-col">`
  + `<div class="column">`
  + `<div class="msg-block"><div><h4 class="sr-only">You said: …</h4></div>`
  + `<div class="group/user-message flex flex-col items-end"><div class="w-full"><div class="group/user-message flex w-full flex-col">`
  + `<div class="bg-user-message text-user-message min-w-0"><p>LongArm: this chat has real tools.</p></div></div></div></div></div>`
  + `<div class="msg-block"><div><h4 class="sr-only">ChatGPT said: …</h4></div>`
  + `<div class="assistant-content"><pre><code>${CALL}</code></pre></div></div></div></div></div></div></div>`;
adapter.rescan();

// The server id arrives while the reply is still streaming: the SAME chat again.
await settle(600);
dom.reconfigure({ url: 'https://chatgpt.com/c/6b1467ae-6504-83ea-bb8f-84fbd43b7f8a' });
adapter.rescan();
assert.equal(adapter.turnStartedAt, armed, 'the server-id assignment did not reset the turn');

await settle(3000); // the call stays stable while streaming (STUCK_MS), then fires
streaming = false;
await settle(1500);
assert.ok(detected.length >= 1, 'the streaming list_tools call is detected');
assert.equal(detected[0].calls?.[0]?.server, 'bridge');
assert.equal(detected[0].calls?.[0]?.name, 'list_tools');
assert.equal(adapter.isSameConversation(token), true, 'the send-time identity still answers after the final URL');
assert.equal(adapter.conversationAlias.from, token, 'the alias starts at the send-time identity');
assert.equal(adapter.conversationAlias.to, '/c/6b1467ae-6504-83ea-bb8f-84fbd43b7f8a', 'and ends at the server id');

console.log('✔ test_chatgpt_new_chat: draft-id adoption keeps the turn armed and list_tools runs');
process.exit(0);
