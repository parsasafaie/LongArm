import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// Set up VM context mimicking browser for chatgpt.js
const mockElements = [];
const documentMock = {
  hidden: false,
  hasFocus: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
  body: {
    addEventListener: () => {},
    removeEventListener: () => {},
  },
  querySelectorAll: (selector) => {
    if (selector === 'pre') {
      return mockElements.filter(e => e.tagName === 'PRE');
    }
    return [];
  },
  querySelector: (selector) => null,
  createTreeWalker: () => ({ nextNode: () => null }),
};

class MockMutationObserver {
  observe() {}
  disconnect() {}
}

const context = vm.createContext({
  console,
  setTimeout,
  clearTimeout,
  Date,
  Set,
  Map,
  WeakMap,
  Proxy,
  Node: { TEXT_NODE: 3, ELEMENT_NODE: 1, DOCUMENT_POSITION_FOLLOWING: 4 },
  NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
  document: documentMock,
  window: { addEventListener: () => {}, removeEventListener: () => {} },
  MutationObserver: MockMutationObserver,
  location: { pathname: '/c/test-chat', href: 'https://chatgpt.com/c/test-chat' },
});

vm.runInContext(read('content_scripts/constants.js'), context);
vm.runInContext(read('content_scripts/utils.js'), context);
vm.runInContext(read('content_scripts/mcp_parser.js'), context);
vm.runInContext(read('content_scripts/adapters/base_adapter.js'), context);
vm.runInContext('globalThis.WMB.adapters = []; globalThis.WMB.registerAdapter = (a) => globalThis.WMB.adapters.push(a);', context);
vm.runInContext(read('content_scripts/adapters/chatgpt.js'), context);

const adapter = context.WMB.findAdapter('chatgpt.com');
assert.ok(adapter, 'ChatGPT adapter registered');

// Test 1: During baseline, calls are indexed and callback is not fired
let fired = [];
const unobserve = adapter.observeResponses((detected) => {
  fired.push(detected);
});

// Create a pre element containing a valid call
function createPre(text) {
  return {
    tagName: 'PRE',
    nodeType: 1,
    childNodes: [{ nodeType: 3, nodeValue: text }],
    textContent: text,
    closest: () => null,
    querySelector: () => null,
    contains: () => false,
    matches: (s) => s === 'pre',
    compareDocumentPosition: () => 0,
    classList: { contains: () => false },
  };
}

const callPre = createPre('{"mcp_call": {"server": "terminal", "name": "run_command", "arguments": {"command": "echo baseline"}}}');
mockElements.push(callPre);

// Trigger rescan while in baseline
adapter.rescan();
assert.equal(fired.length, 0, 'In baseline period, old calls are not executed');

// Test 2: After baseline ends, a NEW call IS executed
adapter.baselineUntil = 0; // Simulate baseline expired / user activity
adapter.markActivity();   // the user sent a message: the next reply is a live turn
const newCallPre = createPre('{"mcp_call": {"server": "terminal", "name": "run_command", "arguments": {"command": "echo new_call"}}}');
mockElements.push(newCallPre);

adapter.rescan();

const now = Date.now();
context.Date.now = () => now + 2000;

adapter.rescan();


assert.equal(fired.length, 1, 'New call after baseline was executed!');
assert.equal(fired[0].call.name, 'run_command');
assert.equal(fired[0].call.arguments.command, 'echo new_call');

// Test 3: Verify that the SAME executed element is NEVER re-executed on subsequent scans (Bug 1 fix)
// Simulate tool delivery
adapter.deliveries += 1;
adapter.lastDeliveryAt = Date.now();
adapter.genSinceDelivery = true; // Even if generation is marked
if (typeof adapter.onDelivery === 'function') adapter.onDelivery();

// Run multiple scans
adapter.rescan();
context.Date.now = () => now + 4000;
adapter.rescan();
context.Date.now = () => now + 6000;
adapter.rescan();

assert.equal(fired.length, 1, 'Bug 1 Fix: Executed element must NEVER re-fire on subsequent scans!');

// Test 4: the compact line's detail holds the call's JSON — it is display, never a new call.
const ownDetail = createPre(JSON.stringify({ mcp_call: { server: 'terminal', name: 'run_command', arguments: { command: 'echo new_call' } } }, null, 2));
ownDetail.closest = (selector) => (String(selector).includes('data-wmb-detail') ? ownDetail : null);
mockElements.push(ownDetail);
adapter.rescan();
context.Date.now = () => now + 8000;
adapter.rescan();
assert.equal(fired.length, 1, 'the extension’s own line/detail is not read as a call');

unobserve();

// Test 8: a chat whose URL carries ChatGPT's LOCAL draft id is still a "new chat": when the server assigns /c/<id>
// the turn must stay armed — otherwise the first reply's list_tools call is indexed as history and never runs.
assert.equal(adapter.isNewChatPath('/c/local-chatgpt%3Ac10dec1d-9e87-4066-8640-18f4006d48ec'), true, 'the local draft id is a new chat');
assert.equal(adapter.isNewChatPath('/c/local-chatgpt:c10dec1d-9e87'), true, 'the decoded form too');
assert.equal(adapter.isNewChatPath('/c/6b129b0a-8878-83eb-a776-5f029b157ac7'), false, 'a real chat is not a new chat');
assert.equal(adapter.isNewChatPath('/'), true, 'the root is a new chat');
assert.equal(adapter.isLocalDraftPath('/c/local-chatgpt%3A1483af9b-297b'), true, 'the local draft id is recognised');

// Test 9: a chat adopted twice (send-time token → local draft id → server id) keeps the ORIGINAL identity
// resolvable, or a request detected under the token would be refused once the final URL arrives.
adapter.adoptConversation('token-x', '/c/local-chatgpt%3Aabc');
adapter.adoptConversation('/c/local-chatgpt%3Aabc', '/c/server-id');
assert.equal(adapter.conversationAlias.from, 'token-x', 'the alias still starts at the send-time identity');
assert.equal(adapter.conversationAlias.to, '/c/server-id', 'and ends at the final URL');

console.log('✔ test_chatgpt_observer: baseline indexing, execution, and duplicate suppression verification passed');
