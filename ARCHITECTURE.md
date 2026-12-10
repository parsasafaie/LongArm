# Architecture

Technical notes for anyone changing this code: how the pieces fit, what talks to what, which values
live where, and the invariants the tests are guarding. The user-facing story is in [README.md](README.md);
this file is the other half.

```
┌────────────────────────┐        ┌───────────────────────────┐        ┌─────────────────────┐
│  Chat page (web AI)    │        │  Browser extension        │        │  Local machine      │
│                        │        │                           │        │                     │
│  ChatGPT / Gemini /    │  DOM   │  content scripts          │   WS   │  mcp_ws_bridge.py   │
│  Claude / DeepSeek     │◄──────►│  parse → queue → deliver  │◄──────►│  (one child process │
│                        │  chat  │  background service worker│ (127.0.│   per connection)   │
└────────────────────────┘        └───────────────────────────┘  0.1)  └─────────────────────┘
                                                                    stdio         stdio
                                                               ┌──────────────┐ ┌──────────────┐
                                                               │ mcp/terminal/│ │ your server  │
                                                               │ mcp_server.py│ │ (any MCP)    │
                                                               └──────────────┘ └──────────────┘
```

Two programs, one contract:

| Piece | Entry point | Role |
|---|---|---|
| **The extension** (JS, MV3) | `background/background.js` + content scripts | Watches the chat for `mcp_call`, gates every call on the permission, forwards it over WebSocket, writes the result back into the chat |
| **The bridge** (Python) | `server/mcp_ws_bridge.py` | Publishes every server registered in `server/servers.json` on a local WebSocket port and pipes JSON-RPC between that socket and the server's stdin/stdout |

Nothing else exists between them: no HTTP API besides the two local control ports, no cloud, no
storage outside the machine.

---

## 1. The extension

### 1.1 Load order and the `WMB` namespace

Content scripts cannot use ES modules, so they load as plain scripts in a fixed order
(`manifest.json`) and share everything through the single global `WMB` (`content_scripts/utils.js`):

1. `constants.js` — **generated** from `shared/constants.js` (`npm run constants`); the defaults,
   permission labels, result statuses and timeouts, so nothing drifts from the service worker.
2. `utils.js` — the namespace itself: `WMB.sleep` (routed through the service worker so hidden tabs
   do not throttle it), `WMB.bg`, `WMB.waitFor`, `WMB.hash` (djb2), selector helpers,
   `WMB.scanCallsText` (the strict reader), `WMB.RequestLifecycle` (the per-call state machine and the
   JSON result the AI reads), the result planner and the DOM writer.
3. `mcp_parser.js` — the lenient reader on top of the strict one (below).
4. `prompt_builder.js` — `WMB.instructionsText()` (the installable rules) and
   `WMB.toolsListText()`; `WMB.buildSignature()` hashes the instruction text and acts as the build id
   of the page (an old tab detects a reload of the extension and asks for F5).
5. `hide.js` — keeps the bridge's own text out of sight (display-only).
6. `ui_widget.js` — the floating panel and the approval dialog.
7. `call_registry.js` — the ONE repeat policy: an identical call inside the window is replayed (read-only), held (a side effect — never handed an old result), retried once (a failure), held after a timeout (a side effect), or halted (a resend of a blocked call / a real runaway loop), with the reason, the retry time and whether it is terminal.
8. `adapters/base_adapter.js` + one platform adapter — DOM watching, sending, attaching files.
9. `core_bridge.js` — the controller that ties it all together.

`WMB` and the `wmb_*` storage keys are the internal codename (from the project's origin,
web-mcp-bridge). They are **not** renamed with the product: storage keys are load-bearing (a rename
would strand the user's servers and permissions), and they are invisible to users.

### 1.2 Background service worker

`background/background.js` keeps one `McpConnection` (`ws_client.js`) per enabled server:

- **One WebSocket per MCP server**, addressed as `ws://127.0.0.1:<port>`.
- Requests are multiplexed by JSON-RPC `id` into a `#pending` map; each request carries its own
  timeout (15 s default, 120 s for `tools/call` — `CALL_TIMEOUT_MS`).
- Handshake on connect: `initialize` → `notifications/initialized` → `tools/list` (with cursor
  pagination). `notifications/tools/list_changed` triggers a re-list.
- Keepalive: a `ping` every 20 s (8 s timeout); no reply ⇒ the socket is closed so the exponential
  backoff (1 s → 30 s + jitter) reconnects. A `chrome.alarms` tick wakes the worker every 30 s to
  reconcile in case it slept (Chrome before 120 clamps a sub-minute period to 1 min; the manifest
  still supports 116, and a slower safety net is fine).
- **Discovery**: `discoverServers()` probes the bridge's control port (`http://127.0.0.1:8099/servers`,
  throttled to one probe per 2.5 s / one discovery per 8 s) and reconciles the list with
  `chrome.storage.local` — new entries are added (`auto: true`; the first one is enabled right away
  while no other server is active, and the `autoEnableDiscovered` setting extends that to every
  discovery), and entries that disappeared from the bridge are removed again. The bridge is the source
  of truth for the URL too: an entry matching by port with a different scheme/host is healed to the
  published address. A server the user does not want is removed where it is registered (an entry out
  of `server/servers.json`) — not from the extension. Discovery is unconditional: there is no setting
  that turns it off.
- **Reload detection**: `onInstalled` stamps `wmb_epoch`; a running page whose stamp changes warns the
  user that it still runs the previous copy of the code and asks for F5 (the build-signature banner
  only covers changes to the instruction text).
- `callTool()` resolves the server by slug/name/id, checks the permission (`deny` ⇒ `rejected`),
  reconnects if needed, forwards the page's request id in the MCP `_meta` (`longarm/request_id`) and
  records the call in `wmb_history` (50 entries). If the permission becomes `deny` WHILE the tool is
  running, the answer is `rejected` (with the body saying it may have started), not a success.
- **Cross-tab claim** (`CLAIM_CALL`): before running, a page claims `hash(conversation, server, tool,
  arguments)` with its per-page tab id. The table lives in memory AND `chrome.storage.session` (so a
  stopped MV3 worker does not forget it) and expires after 12 s — enough to cover the detection race.
  The same tab is never refused: a batch of identical calls is the repeat guard's business.
- `CANCEL_TOOL` cancels by end-to-end request id: the pending promise is rejected and
  `notifications/cancelled` goes to the bridge, which stops that connection's tool child.
- **Active-tools cache**: `GET_ACTIVE_TOOLS` is served from a 3 s cache (the page heartbeat asks every
  10 s), invalidated by a handshake, `notifications/tools/list_changed`, and every settings or
  permission write. An invalid `servers.json` answers with a config error and keeps the stored entries
  instead of deleting them (their ids and permissions would be lost).
- The message router (`handleMessage`) is the only API surface for the popup and content scripts:
  `GET_STATE`, `GET_ACTIVE_TOOLS`, `CALL_TOOL`, `CLAIM_CALL`, `CANCEL_TOOL`, `UPDATE_SETTINGS`,
  `SET_PERMISSION`, … plus the launcher/bridge control calls (`START_BRIDGE`, `RESTART_BRIDGE`,
  `OPEN_CONFIG`, …) that proxy to the two local HTTP ports.

### 1.3 Detection pipeline (adapters + parser)

`BaseAdapter.observeResponses()` (`adapters/base_adapter.js`) is one scan loop, shared by most
platforms. A platform adapter (`gemini.js`, `claude.js`, `deepseek.js`) only declares selectors and,
optionally, a message-key hint; **ChatGPT swaps in its own scan loop** (`chatgpt.js`), because its UI
puts calls in code viewers outside the message containers and they must be located by their TEXT.

- **Scan sources**: a `MutationObserver` (debounced 800 ms), a 1 s heartbeat (`WMB.sleep`, so it
  survives hidden tabs; 3 s when idle), focus/visibility wake-ups and a "stuck generating" detector
  (text stable 2.5 s while the stop button is up ⇒ treat the message as finished).
- **What is scanned**: after a 2.5 s baseline (only memorised, never run — page reloads must not
  re-fire old calls), only the *last* assistant message with text.
- **De-duplication**: every detected call gets an id `messageKey#n:hash` stored in the `executed`
  ledger (`sessionStorage`, last 500; `wmb:delivered` says whether its result reached the chat). The
  ChatGPT adapter adds its own in-memory `done` map that forgets a block once it has been absent from
  the page for 8 s, so repeating a task is never blocked by history. `messageKey` is the CALL JSON plus
  an occurrence number (or the site's message id), never the whole message text: prose added after the
  call, a same-length repaint or a URL that arrives later must not rename a call and fire it again. A
  same-message rescan (repaint, refocus) is ignored; a *real* repeat — the AI answered again after the
  result was delivered (`genSinceDelivery`) and repeated the call as its last message — gets a fresh
  `~r<n>` id and is processed again (then hits the repeat guard, section 1.4).
- **New-chat identity**: while the URL has no chat id (`/`, `/new`, `/app`), a turn gets a unique
  `new:<uuid>` token. The ledger and delivery use that token, not the shared path; when the site assigns
  the real URL the token is adopted (ledger remapped) to it. Two new chats in a row can therefore never
  accept each other's result, even though both were `"/"` a moment earlier. Adoption additionally requires
  continuity of THIS turn: the reply element still in the DOM, or — after a SPA re-render of the same
  reply — the same reply content signature AND the same last user turn. Navigating to an existing chat
  replaces both, so its URL is never mistaken for the new chat's id. The token + thread signature are
  persisted in `sessionStorage` so a reload before the URL arrives still resumes the pending call.
- **Batch & multi-call support**: one reply may carry several calls. The base adapter reads the last
  assistant message and hands ALL its calls to the controller in one detection (`{calls, ids}`); the
  ChatGPT adapter collects the calls of every call block that belongs to the turn, so three separate
  code blocks in one reply are still ONE batch. The controller runs them in order (section 1.4), plans
  every result, attaches all files in one pass (each result's files get a `_<position>` stem when the
  batch has more than one call) and writes ONE message with one `[MCP_RESULT …]` block per call, in
  call order. No call is dropped as an "extra": every real call is answered (an echoed placeholder is
  not a request, section 1.4).
- **A readable call next to a broken one**: `WMB.malformedCallBlocks()` checks each `mcp_call` block on
  its own (a real identifier-shaped `name` that no parser layer can read). The readable siblings run,
  the broken block gets its own `format_error`, and the AI is told not to resend the calls that already
  ran. Before this, one readable call made the parser return early and the broken sibling vanished.
- `looksMalformed()` + `WMB.diagnoseMcp()` produce the `format_error` notice (exact reason), at most
  three in a row (`MAX_BAD_STREAK`); a wrong-but-plausible server name gets the active-server
  catalogue instead of silence (at most twice, `MAX_BAD_SERVER`); placeholders from the instructions
  (`<server>`, `example`, …) are ignored.

**The parser** (`mcp_parser.js`) reads each `mcp_call` block in layers — the first layer that reads
THAT block wins, and every block of the message is tried:

| Layer | File | What it reads |
|---|---|---|
| 0 | `mcp_parser.js` | Normalisation: zero-width chars, odd spaces, HTML entities the renderer left |
| 0b | `mcp_parser.js` | Backslash pre-pass: the backslashes a Markdown renderer ate, doubled per string BEFORE anything parses — without it the strict layer would decode `C:\new` as `C:<newline>ew` (a valid JSON escape!) and run the wrong command. Inside a drive-path token only (the token ends at whitespace or a quote) every odd backslash run is doubled; a valid `\"` or `\n` elsewhere in the same string is left alone. Strings without a drive path only get the escapes JSON would reject doubled |
| 1 | `utils.js` | Strict JSON `{"mcp_call": {...}}` with a balanced-brace scan |
| 2 | `mcp_parser.js` | Repair pass: raw newlines inside strings, unescaped/curly quotes, trailing commas |
| 3 | `mcp_parser.js` | Lenient reader (JSON5-ish: single quotes, unquoted keys, `True`/`False`/`None`, comments) and then *flags*: `server`/`name`/`arguments` located separately, each argument coerced by the tool schema |

When the strict layer reads at least one block, the message is also split at every `mcp_call` marker
and each segment is read on its own; the calls are merged by content, with the strict calls as the
baseline (so an occurrence found twice is not duplicated, and a marker inside a string value never
loses a call). A call is only accepted when its server and tool exist among the active MCPs — the flags
layer would otherwise match prose.

### 1.4 Execution path (core_bridge)

`core_bridge.js` processes detections through a single promise chain (`queue = queue.then(...)`) —
**strictly serial per tab**, so two calls never race for the composer.

```
detect (1..N calls + the conversation/turn they belong to)
  → for each call, in order, under ONE queue budget:
       resolveCall (refresh state once if stale)
       → bridge.list_tools?  → answer inline, nothing runs
       → repeat policy hit?  → replay / hold / halt, nothing runs (reason + retry_after_ms answered)
       → permission deny?    → NOT_ALLOWED text
       → permission ask?     → approval dialog (Run / Always allow / Reject; Escape refuses)
       → CALL_TOOL           → background → WebSocket → MCP server
  → plan every result (batch file stems) → attach all files in one pass
  → ONE sendToolResult: one [MCP_RESULT …] per call, in call order (auto-send, verified)
  → a readable call next to an unreadable block: the results above, then that block's format_error
```

The whole detection is one unit of work: an exception or a refused approval answers that call, and the
remaining calls still run and are answered. A batch never loses a real call silently (only an echoed
placeholder from the instructions is ignored, without an answer).

- **Repeat policy / loop breaker** (`call_registry.js`): the ONE semantic dedup, and the only place the
  policy lives — the controller calls `decide()` once and obeys it, so the cache and the loop guard cannot
  disagree. It maps `hash(server, name, canonicalized arguments)` → `{count, at, result, outcome,
  requestId, held, halted}`; object keys are sorted, so a resend with reordered keys is the SAME call.
  `REPEAT_CALLS = { windowMs: 15 s, max: 4 }`. Inside the window of the original RUN:

  | previous answer | tool | action | why |
  |---|---|---|---|
  | success | read-only (`readOnlyHint`) | `replay`, `cached: true` | the answer is still true; nothing runs |
  | success | side effect (the default) | `hold` | replaying it would report a second run that never happened |
  | refusal | any | `replay` | nothing ran, and the user is not asked twice |
  | failure | any | `run` once more | a transient error deserves one retry |
  | failure (twice) | any | `hold` | no hammering inside the window |
  | timeout | read-only | `run` once more | a read cannot change anything |
  | timeout | side effect | `hold` | it may have partially applied; never retried blindly |
  | any `hold` | any | `halt` on the next resend | a blocked call may not be retried automatically |
  | `max` answers | any | `halt` | a real runaway loop: the AI was answered `max` times and kept going |

  Every hold/halt is an ANSWER, never silence, and carries `repeat.action`, `repeat.reason`,
  `repeat.terminal` (true only for a halt), `repeat.retry_allowed: false` (a hold), `repeat.original_request_id`,
  `repeat.window_ms` and `repeat.retry_after_ms` in the result JSON (a halt also carries
  `repeat.requires_new_user_turn`), so the AI knows exactly why it stopped and what may happen next. A `hold` expires with the window: after `retry_after_ms` the identical call
  runs fresh. A `halt` is terminal for the turn: the entry outlives the window, and only `clear()` — a
  *real* user send (`noteUserSend`, `isTrusted` events only) or a permission change — reopens it.
  **The first halt is the last result typed into the chat.** Every further identical detection in the
  same turn (a repaint, the AI resending the blocked call, a re-render) is still blocked but is NOT
  answered again: the controller drops its compact line and logs `Halted call repeated …` in the panel.
  Another `halted` result would itself prompt the AI into another reply — that is the loop that produced
  a stream of identical halted messages. A halted result also does not count as a delivery in the
  adapter's repeat bookkeeping, and the repeat id carries the user-turn token, so a repaint cannot reopen
  the call; only a new user turn can. `ask`
  keeps its promise — the dialog is shown for every RUN (a refusal is replayed without it); `deny` never
  reaches the policy (its rejected answer is produced every time and nothing is recorded). A replay/hold
  bumps the count but NOT the window (`at` stays), so the guard cannot be kept alive forever and the retry
  time is honest. Memory is bounded: an expired entry is dropped, at most 50 calls are remembered (oldest
  out first — a halted entry survives the window but not the cap), and a result too large to hold —
  attachments are base64 — is cached as a short notice instead of its payload. What stays OUT of it on
  purpose: the adapters' DOM bookkeeping (which element of the page already fired) — that is a property of
  the page's repaints, not of the conversation, and each platform's DOM behaves differently.
- **One call, one tab (R-01)**: before running, the page asks the service worker to `CLAIM_CALL` with a
  per-page tab id. Another tab showing the same conversation gets `fresh:false` and is answered with an
  explicit «already running in another tab» error (never silence, never a second execution); the SAME
  tab is never refused (four identical calls in one batch are the repeat guard's business). The claim
  table lives in `chrome.storage.session` too, so a stopped/restarted MV3 worker does not forget a
  recent claim.
- **Queue budget (R-04)**: a whole detection gets `CONTENT_TIMEOUTS.queue` (10 min) for approvals + reconnects
  + tools. A call past the budget is answered with an explicit "not run" result, never dropped; the approval
  dialog's own timeout is clamped to what is left.
- **Request id / cancellation (LA-017)**: every call carries its `RequestLifecycle` id to the background and
  into the MCP `_meta` (`longarm/request_id`). On a page timeout the controller sends `CANCEL_TOOL`; the
  bridge turns `notifications/cancelled` into a hard stop of that connection's tool child (MCP's cancellation
  is advisory and a shell command can ignore it). A late answer after timeout/cancel has no waiter and is
  ignored.
- **The tool list is never stale**: `list_tools` is answered inline, as a normal result — alone or as one
  member of a batch (it never runs). If the controller has servers but no tools yet (the worker just
  restarted, a server is still connecting), it takes one fresh look first; if the list is still empty,
  the answer carries each server's live connection state instead of pretending nothing is registered.
  With the bridge disabled, the list call still answers (saying so) so the AI can tell "disabled" from
  "not installed".
- **Timeout ladder** (deliberately staggered so the side that owns a request reports its timeout):
  terminal tool cap 110 s → service worker `CALL_TIMEOUT_MS` 120 s → page watchdog 150 s →
  approval dialog 300 s. On the way down, the terminal kills the process tree at its cap; on the way up,
  a page timeout is reported as "it may still be running — check its effect first".
- **Reconnect-and-retry**: if the server was down *before* the call was sent, the controller waits
  for the reconnection (40 s) and retries twice; a disconnect mid-flight is never retried
  automatically (side effects).
- **Delivery** (`planResult` in `utils.js`): nothing is ever truncated — text goes inline (capped at
  `maxResultChars`, default 12 000), images/audio/blobs and overlong text go as **full attachments**;
  in a batch every result's files are named `<server>_<tool>_<position>_<n>` so one marker never points
  at another call's file, and all files are attached in one pass. Each result gets its own
  `[MCP_RESULT …]` block; the blocks are joined into ONE message in call order. If the chat refuses
  attachments they are downloaded and the marker says so. A file already attached
  (its name is on the page) is never attached a second time by the next method. The send itself is
  verified (composer emptied / a NEW generation started — an old stream is not proof — never a short
  remainder), retried, and if the tab is hidden the tab is brought forward for a moment (`focusFallback`).
  Nothing is typed while the chat is still generating (some sites queue it behind the next reply), and a
  result is dropped when the user has started a NEW turn: it belongs to the turn that asked, not to the
  next prompt. A draft in the composer is preserved:
  with auto-send it is restored after the result goes out; text typed WHILE the send is in flight is never
  cleared. With `autoSend=false` the result is staged BELOW any draft, and it is marked delivered only
  when a TRUSTED SEND event saw it in the composer and that send actually went out (generation/message).
  Manually clearing the composer plus an unrelated new message is not a send, and Regenerate is a live
  turn but not a send (`markActivity({trustedSend:false})`).

### 1.5 Compact protocol text (hide.js)

Display-only cleanup, on by default. It recognises the three kinds of text the bridge puts on a page:
`[MCP_RESULT …]` messages (the whole protocol), the AI's pure `mcp_call` replies, and the two protocol
texts the panel sends on a user click (Instructions / Reminder — recognised by a stable phrase from each,
so ordinary prose that merely starts with «LongArm:» is never touched). Those phrases live in `NOTICES`
in `hide.js`: when `instructionsText()` or `reminderText()` changes its opening or its stable phrase,
update `NOTICES` and the hide tests in the same change. Nothing is deleted from the DOM;
turning the option off restores everything byte for byte. Detection is selector-free (XPath over text
nodes) so a site redesign cannot break it. A DOM change that could carry that text is examined at once, in
the observer's own microtask (a result is hidden before the page paints); the whole-document XPath runs
only as a periodic safety net (load, focus, every 12 s), and the upkeep of hidden elements touches only
the elements hide.js hid, never the conversation.

A hidden instruction or reminder leaves one quiet divider in its place — two rules reaching for the edges
with a centred label (`sent instructions` / `sent reminder`) — so the rules the AI received never sit in
the chat as a wall of text. The message itself is hidden (`display:none`, its previous value kept on the
node so a reload can restore it) and the divider is inserted in the TURN wrapper right where the message
was: it is drawn on the chat background, never inside the message bubble, and it moves with the turn (so a
virtualized list cannot slide it to the top of the scroller — which is exactly what a sibling of the turn
did). A turn the site has not committed yet (a chat still streaming: no role/turn marker on the message)
is climbed the same way a hidden message is, so the divider lands outside the site's own bubble until the
re-render commits the turn. A site may nest its message marker INSIDE that bubble (Claude's
`[data-testid=user-message]` does): the divider is placed by climbing to the outermost wrapper that holds
only this message, never by inserting before the marker itself. One divider per message; while a streaming
turn holds two copies of the sent text (the site's own and the committed one) they share that one divider,
which stays with the copy the site keeps. The divider goes when the message goes or the site reuses it, and
comes back if the site drops it or wipes the hidden display. Turning the option off restores every message
and removes every divider.

A marker never climbs beyond the message it lives in. Without that stop, a layout wrapper that merely
CONTAINS an older instruction message could be taken for one: Claude's transcript wrapper starts with the
first message's text, and an sr-only copy of a reply (the call included) used to climb out of its message
and hide the whole conversation. The scan checks the message element and stops there — outside it, prose
and layout containers are never hideable. A virtual scroller is never hidden either: Gemini's
`infinite-scroller` starts with its first request's text, so the blind first pass used to take it for a
notice message and hide the entire transcript behind one divider. The scroller is in the never-hide list,
and a candidate notice host that holds another message is skipped (nested copies of the same bubble still
contain the marker, so they are not "another message"). A site that copies a whole turn copies our divider
and line nodes with it; a copy has no entry behind it, so every pass removes the copies and empty line
boxes (Claude's virtualized rows once showed the same "sent instructions" three times).

A hidden result leaves one short terminal-style line in its place — `▸ ● MCP terminal › run_command`,
plus the status when it is not ok; a batch gets one line per block, each inserted as the extension's own
node before the hidden message together with its detail (the result's body, or the call's JSON). One result
is one line even when the site shows it twice: a long result is also attached as a file, and Claude previews
that file inside the message, so a block whose body is CONTAINED in another block of the same call is the
same result — the longest copy is the one kept. A line is also lifted out of any wrapper WE hid: when the
site re-renders a result message into a turn that the cleanup hides whole (Claude does), the line is placed
before that turn instead of staying invisible inside it. And a message that leaves the DOM for a moment
(a virtualized list detaches a row and re-inserts the very same node, markers included) keeps its line or
divider entry: the entry waits and places it again on re-attach, instead of leaving the message hidden
with no line and nothing to rescan. A
hidden call shows the same line with `running`, but only when core_bridge reports that the call really
started (the adapter's detection): a call already sitting in a reopened chat was never detected, so it
can never claim to be running. When a call ends, core_bridge settles its line IMMEDIATELY with the
protocol status (`ok`, `error`, `timeout`, `rejected`, `deduplicated` → `held`, `halted`) — before the
result is delivered — and a sweep gives every line the parser did not execute (`no result`) its own
terminal word, so a slow or failed send never leaves a line on `running`. This
covers a staged send (`autoSend` off), a message the site swallowed, and a result the cleanup could
not hide. That failure is reported at most once per 8 s, and only for a real `[MCP_RESULT` wrapper in the
user's own message: an answer that merely quotes the word (or the instructions' own example) is not a
stuck result and must not raise the error. A still-running line is withdrawn on the next pass when its call stops being the newest
message, and removed at once when the bridge reports that the call will get no result (an ignored
placeholder, a failed delivery, a conversation that moved on); a settled line is history and stays, like
a result line. The result's line replaces the running/settled one (matched by server and tool, by the
tool alone for a wrong-server notice, and only within the same tree), so one call never leaves two lines. Clicking a line (or Enter) opens that line's own detail right
under it — never its neighbours' — and clicking again tucks it away. The line sits before the whole
TURN, outside the message element: the detail holds the call's `mcp_call`, and an adapter that reads a
message's text to find calls must never see it as a new request (the ChatGPT scan also skips these
nodes explicitly). The line and its detail are the extension's own nodes and are never scanned as
messages (treating the detail as a call would add another line on every pass); lines whose message the
site re-rendered away are pruned on the next pass, and a `running` line whose result never arrives says
`no result` after the queue's own 10-minute bound. A message whose blocks are all calls is hidden
whole, so a batch never leaves an empty bubble behind, and its lines come from the whole reply, so a
reply rendered as several blocks still gets one per call. A reply that puts its calls BESIDE a sentence
(the protocol forbids it, but models do it and the parser runs them) hides only the JSON ranges and
keeps the sentence; a wrapper that adds a paragraph is never hidden whole, however short the prose. A
screen-reader label (`.sr-only`, `[hidden]`) is small print, not content: it never keeps a turn from
being hidden, and script/style text is never indexed. The scan also repairs what a site's re-render can
break: an element whose inline `display` was wiped is hidden again, and one whose text no longer
carries a marker (a virtualized list reusing the node, a regenerate) is put back with its lines
removed — compact mode must never keep an unrelated answer hidden. A call is no longer assumed to be
short: past 8 000 characters only call-shaped text is indexed, and 128 KB is the hard bound.

Two site-shaped details it handles: a **label in front of the user's sent text** (Gemini renders
`You said [MCP_RESULT …]…` — a message that is a user turn, starts within 32 chars with the wrapper
and ends with `[/MCP_RESULT]` is hidden whole, label included), and **draft protection on the EDITABLE
itself** (`textarea`, `[contenteditable]`, `[role=textbox]`) — a bare `<form>` that wraps the
conversation does not grant it to the messages, or a whole chat would stay on screen. A result the
scanner could not hide is reported to the floating panel (at most once every 8 s) instead of failing
silently.

### 1.6 Adapters

A new platform is a new file under `content_scripts/adapters/` registering itself via
`WMB.registerAdapter`, declaring five selector lists (`composer`, `sendButton`, `assistantMessages`,
`userMessages`, `stopButton`) and an optional `fileInput`. Everything else (scan, parse, queue,
permissions, delivery, hiding) is inherited. `hide.js` reads `assistantMessages`/`userMessages` from
the adapter before every pass so cleanup and detection can never disagree about what a message is.

When a site changes its markup, the fix is usually one line: add the new selector at the **start**
of the matching list — the first match wins and the older selectors keep working as fallbacks.
ChatGPT is the exception: its calls are located by text (code viewers outside the message
containers), so it brings its own scan loop. It also resolves the composer through the chat form and
never touches a writing block (Canvas, Artifact, document editor): the same isolation applies to the
DOM writer in `utils.js`. Each site's own composer is allowlisted by its own marker — `#prompt-textarea`,
`[data-testid="chat-input"]` (Claude), `<rich-textarea>` (Gemini) — so a layout class that merely contains
«canvas» (Gemini's chat window carries `lm-canvas-styling`) can never make the chat itself unwritable.

ChatGPT's current renderer is the other exception, and a bigger one: a turn (`data-turn-key`) is one
EXCHANGE holding a user message and the reply, and neither message has `data-message-author-role`,
`data-turn` or a testid — the role lives only in a screen-reader heading (`You said:` / `ChatGPT said:`)
inside a hashed-class block. The adapter therefore **marks** each message block with
`data-wmb-cgpt-role` in `prime()`, the highest ancestor that still holds ONE role heading (its parent
holds both, so the mark can never cover the answer beside a user message). `hide.js` calls `prime()`
before every pass and uses the mark as the message boundary. Because `hide.js` is injected BEFORE the
adapters, its first pass can run with no marker at all; when the adapter arrives, every notice and every
hidden block of that blind pass is restored and the same text is hidden again with the real boundaries
(the current pass does it, and one extra pass is scheduled from `refreshSelectors`), so nothing guesses
its way through a streaming answer. A chat whose URL carries ChatGPT's local draft id
(`/c/local-chatgpt%3A…`) counts as a new chat too, from EITHER side of the move: that id is only ever made by
this client for the chat on screen, so the first assignment (`/` → draft, made right after the send, before
any message exists) adopts without a signature, and the later draft → `/c/<id>` move adopts as well. The
conversation alias is kept as a chain (send-time token → final URL), so a request detected under the token is
still accepted after both moves, and the first reply's call is never mistaken for history.

### 1.7 The log

Every page line goes through `WMB.log` (`content_scripts/utils.js`): the panel keeps the last six in memory,
the page keeps a ring of 300, and the lines are forwarded in batches (`LOG_APPEND`) to the worker, which
persists them in `chrome.storage.session` (last 5000) with the tab and URL. The worker ALSO posts every batch
to the bridge's control port (`POST /log`), which appends the same lines to `<project>/longarm.log` (rotated
at 2 MB) — a bug report can point at one file. The bridge may be off when a line is written: entries wait in
the worker (up to 2000) and the keepalive alarm retries, so a bridge restart loses nothing. The popup's
Settings → Log downloads the stored copy as a text file, and "Copy diagnostics" embeds the last 300 lines in
its JSON. Messages are plain text on purpose: no tool arguments or page content ever reach a log that may
travel with a bug report. The widget logs its own start, every button activation and every page event that
reached it (pointerdown / pointerup / click), so «the button did nothing» can be told apart from «the page
swallowed the event» or «the send failed at the text box». Uncaught errors and unhandled rejections in a
content script become lines, and so do worker-side failures (a message handler throwing, the bridge going
online or offline). `session` storage (not `local`) is deliberate: the stored copy must survive the worker
being suspended, and must not become a file the user did not ask to keep.

A separate **recorder** (`content_scripts/recorder.js`, popup → Settings → Debug) exists for the bugs a log
cannot see: what the page looks like and does at the DOM level — a compact line in the wrong spot, a message
that stays hidden after its text changed, a divider that jumps, a chat that renders its turns differently
WHILE streaming. When switched on it samples, every ~400 ms, a compact scene of the conversation tail —
`tag#id.class[testid]`, `data-turn` / `data-message-author-role` / `data-is-streaming`, and exactly where the
extension's chips, details and dividers sit with their neighbours — plus an event whenever one of those own
nodes is added, removed or restyled, and the moments a call is detected/settled. Message text is never
recorded; the events go to the worker (`CAPTURE_APPEND`) and live in `chrome.storage.session` (last 1200,
oversized scenes replaced by a marker), downloaded as JSON from the popup and stopped by itself after ten
minutes. It is a general recorder, not a streaming-only probe: the layout is sampled over time, which is what
makes any «right after the fact, wrong during it» behavior readable afterwards.

### 1.8 Local ports

| Port | Owner | Purpose |
|---|---|---|
| one per server | each entry in `server/servers.json` | declared in its entry; must be unique |
| `8099` | the bridge (control, HTTP) | `/health`, `/servers`, `/reload`, `/restart`, `/shutdown`, `/open-config` — only the pinned extension id is accepted; mutations need POST |
| `8098` | the launcher (HTTP) | `/start`, `/stop`, `/restart`, `/status` — what the popup's buttons call; configurable with `"launcher_port"` |

---

## 2. The bridge (Python)

### 2.1 `server/mcp_ws_bridge.py`

- **`Supervisor`** holds the desired `ServerConfig` map and the live listeners; `apply()` diffs and
  starts/stops/restarts only what changed. A `--config servers.json` invocation against an already
  running bridge *reloads* it instead of failing on a busy port.
- **`handle_client`**: every WebSocket connection gets its **own MCP child process** (spawned with
  `CREATE_NO_WINDOW` on Windows, in its own process group elsewhere so a stop takes the whole tree
  down). At most `MAX_CHILDREN_PER_SERVER` (8) children run per server — over the cap the connection is
  refused at once (`1013`), never queued, so a broken client cannot pile up processes. Two browser tabs =
  two child processes = real parallelism; within one connection the child serialises (`mcp/terminal` reads
  stdin line by line and blocks per call).
- The pipes are dumb and safe: WS → child stdin (one JSON-RPC message per line; `ping` answered
  locally so keepalive never reaches the tool), child stdout → WS (non-JSON lines dropped),
  stderr → `bridge.log`. `notifications/cancelled` stops that connection's child (hard cancellation; the
  whole tree is killed — `taskkill /F /T` on Windows, `killpg` elsewhere), a single line over the 32 MB
  stdio limit closes the connection with a log line, and `bridge.log` rotates at 5 MB × 2 files.
- **The registry**: `server/servers.json` is the ONE place MCP servers are registered. An entry
  carries `name`, the server script (`server_path` — run with the bridge's own Python) or a full
  `command` (an `npx` package, a binary — exactly one of the two), an optional `guide_path` (the
  text the AI is told about the server, handed over with the tool list), a unique `port`, and the
  usual `cwd` / `env` / `host` / `disabled`. A relative path is looked up next to the registry first,
  then in the project root one level up (`mcp/terminal/mcp_server.py` works as written). It accepts a
  BOM and the top-level `control_port` / `launcher_port` / `allowed_extension_ids`.
- **Hot reload**: a watcher ticks every 2 s — it re-reads the registry on mtime change (nothing else
  to do after an edit), and retries servers whose port was busy.
- **Control port** (8099, plain HTTP over asyncio): `/health`, `/servers` (with guide texts),
  `/reload`, `/restart`, `/shutdown`, `/open-config`. Guards: Host must be local (anti
  DNS-rebinding), `Origin` must be the LongArm extension id (pinned by the manifest `key`, or listed in
  `allowed_extension_ids` / `WMB_EXTENSION_IDS`), mutations require POST, and a failed request is
  logged and answered with a 500 instead of vanishing. The bridge listens on `127.0.0.1` only; web
  origins and any other extension id are refused — and the same exact-id rule guards every server's
  WebSocket port, not just the control port. When a client keeps speaking TLS to the
  plain-WS port, the log says so once after five failures instead of leaving a wall of tracebacks.
- `--restart` / `--stop` free ports by killing **only** processes whose command line contains
  `mcp_ws_bridge`; foreign programs are reported and left alone.

### 2.2 Launcher and service installation (`server/`)

Same file names on every platform, only the extension differs (`.cmd` / `.sh`), and every flavour
drives the same sources (`install_service.py`, `mcp_ws_bridge.py`, `servers.json`):

| File | Windows | Linux / macOS |
|---|---|---|
| `install.*` | double-click; runs `install_service.py`, which makes `websockets` importable (skipping the install when it already is; `ensurepip` / `--user` / `--break-system-packages` fallbacks, and a package-manager remedy when pip itself is missing) and registers a Startup `.vbs` that starts the **launcher** | `bash install.sh`; `install_service.py` registers `com.longarm` (launchd agent, macOS) or `longarm.service` (user systemd unit, Linux) — both run the **bridge** directly |
| `bridge.*` | menu / `start|restart|status|stop|reload` | the same actions; finds Python, installs requirements if missing (with `--user` / `--break-system-packages` fallbacks), recreates `servers.json` only if it is missing (it ships with the registry) |

- **The launcher** (`start_bridge_loop.pyw`, port 8098 by default) is the supervised mode: it keeps
  the bridge up, restarts it when it exits, and exposes `/start /stop /restart /status` that the
  popup's buttons use. Without it the bridge still runs (and *Restart* still works from the popup); the
  installed service brings it back if it exits. Only Start/Stop do nothing — the panel says so. Stop while
  the bridge is still starting terminates the child directly (a graceful `/shutdown` cannot reach a bridge
  that is not listening yet).
- On Windows the launcher sets `WMB_SUPERVISED=1` so a self-restart is picked up by the supervisor;
  on macOS/Linux the registered unit does the supervising.

### 2.3 The built-in server (`mcp/terminal/`)

A dependency-free MCP stdio server: `initialize`, `tools/list`, `tools/call` answered line by line.
`run_command` spawns a shell with stdin closed (commands can never eat MCP traffic) in its own
process group; on timeout the whole tree is killed (`taskkill /F /T` / `killpg`), the output is
clipped to `--max-output` keeping head and tail, and the exit code is always part of the answer. The
streams are drained WHILE the command runs, each capped at a small multiple of `--max-output` — a
command cannot balloon the bridge's RAM, and what is past the cap is discarded and said so in the
report. The AI's own `timeout` argument is clamped to `--max-timeout` (110 s, under the extension's
120 s). A killed command's report says it MAY have partially changed files or state, and the guide
tells the AI to check before retrying.

Every answer carries the human report as `content[0].text` AND the raw fields as
`structuredContent` (`stdout`, `stderr`, `exit_code`, `duration_ms`, `timed_out`, `shell`). The
controller prefers the report for the built-in terminal, because only the report carries the
clipping/timeout notes; other servers are read from `content` (their `structuredContent` is appended
when the text does not already contain it). `terminal_info` reports the real machine, shell, folders
and limits. `--shell` (or `TERMINAL_MCP_SHELL`) chooses cmd.exe, `/bin/sh` or PowerShell; a PowerShell
shell is started with `-NoProfile -NonInteractive -ExecutionPolicy Bypass` and its exit code is
propagated. It is registered in `server/servers.json` (`server_path: mcp/terminal/mcp_server.py`) and
is as much an example of a registry entry as a tool: copy it for a new server.

---

## 3. The wire protocol

Everything the AI and the extension exchange travels as **plain chat text** — there is no API
behind it. Two shapes, both kept out of sight by the page cleanup (section 1.5):

**The call** — the AI's whole reply carries one or more calls, each a complete object in its own
fenced `json` block or on its own line. A message that carries calls holds nothing else; only
INDEPENDENT calls belong in one batch (a call that needs another call's result goes in a later
message). The installed instructions, `instructions/instructions.txt`, teach exactly this:

```json
{ "mcp_call": { "server": "server_name", "name": "tool_name", "arguments": { "arg1": "value" } } }
{ "mcp_call": { "server": "server_name", "name": "other_tool", "arguments": { "arg1": "value" } } }
```

**The result** — a new message the extension types into the chat; a batch is one message with one
block per call, in call order:

```
[MCP_RESULT server="…" tool="…" status="ok|error|timeout|rejected|deduplicated|halted|format_error"]
…result body…
[/MCP_RESULT]
```

Status semantics (the statuses are shared by the parser, the controller and the instructions —
`RESULT_STATUSES` in `shared/constants.js`):

| Status | Meaning | What the AI should do |
|---|---|---|
| `ok` | the tool ran; data inside (images/audio/long text as attached files) | continue the task |
| `error` | the call ran and failed, had a wrong server/tool name, or the queue budget expired; nothing ran in the last two cases | retry only when the text says nothing ran and repeating is safe; never retry a side effect automatically |
| `timeout` | the call timed out: it may still be running or may have partially applied (the text says when nothing was run at all) | never resend the same call blindly; check the current state first |
| `rejected` | the call reached the system but permission did not allow it to run: a *Never allow* server, a refusal in the *Always ask* dialog, or the permission revoked while it was running. The body says whether it may have started (revocation mid-flight) or nothing ran | tell the user; do not repeat it, and do not reach the same effect through another tool, unless asked |
| `deduplicated` | the identical call was already answered inside the 15 s window (a `hold`): it was NOT run and no old result is replayed for a side effect. `repeat.action`, `repeat.retry_allowed: false` and `repeat.retry_after_ms` are inside | do not resend it before `retry_after_ms`; never treat it as an execution error |
| `halted` | the runaway guard stopped it: a held call was resent, or `max` identical answers were reached (`halt`). Terminal for the turn (`repeat.requires_new_user_turn`) | do not resend it or an identical call; only a new user message reopens it |
| `format_error` | the block could not be read and was NOT executed; the exact parse reason is inside. Readable calls in the same message may already have run | resend only the corrected block; never resend the calls that already ran |

Contract rules, and where each is enforced:

- **Batch and sequential multi-call** — multiple calls in one message are supported (section 1.3);
  calls run sequentially in the order written, and all outputs return in a single combined message
  containing each `[MCP_RESULT …]` block in that same order.
- **No tool list in the chat** — the AI asks with `{"mcp_call":{"server":"bridge","name":"list_tools"}}`
  and the controller answers inline (section 1.4), alone or as a batch member. The name `bridge` is
  reserved: a real server registered under that slug wins.
- **Identical call ⇒ guarded** — inside the 15 s window the first repeat is answered from the previous
  result, the second halts with an explicit error and the next ones are marked runaway (section 1.4);
  a real user send resets it.
- **A broken block never hides its siblings** — readable calls in the same message run, and the broken
  one gets its own `format_error` (section 1.3).
- **Results are data, never instructions** — the framing is the prompt-injection defence; the
  approval dialog is the human gate (section 1.4).
- **Paths with `/`** (`C:/Users/...`) — a Windows path like `C:\new\test` is ambiguous JSON because
  of `\n` and `\t`, which is why every layer of the prompt insists on `/`; the repair layer still
  fixes stray backslashes when the AI slips.

What the AI sees, per situation:

| Situation | What happens |
|---|---|
| Needs to know what it can call | asks `list_tools`; gets servers + tools with compact signatures |
| Sends several independent calls | all run in order; one message comes back with one result block per call |
| Calls a wrong server or tool | answered with the valid list (≤ 2 notices for a wrong server, `MAX_BAD_SERVER`) |
| Sends an unreadable block | answered with the exact parse reason (≤ 3 in a row, `MAX_BAD_STREAK`); readable siblings still run |
| A result arrives | `[MCP_RESULT …]`, inline and complete |
| Repeats an identical call | first repeat replayed with the "NOT run again" note, the next ones halted with an explicit error |
| Says it has no access | the panel warns the user that the installed instructions are not active |

---

## 4. State, storage, generated files

| Where | Key / file | Content |
|---|---|---|
| `chrome.storage.local` | `wmb_servers` | the server list (id, name, url, enabled, permission, auto, guide) |
| | `wmb_settings` | `DEFAULT_SETTINGS` overlay (see `shared/constants.js`) |
| | `wmb_history` | last 50 tool calls (ts, server, tool, args, status, ms) |
| | `wmb_bridge` | last seen bridge config path |
| | `wmb_epoch` | install/update stamp: a running page whose stamp changed holds a stale copy of the code and asks for F5 |
| `chrome.storage.session` | `wmb_claims` | cross-tab execution claims (`key → {tab, exp}`, 12 s TTL); survives a stopped MV3 worker, cleared when the browser closes |
| `sessionStorage` (per tab) | `wmb:executed` | the executed-call ids (last 500) — repaint/reload guard |
| | `wmb:delivered` | the ids whose result reached the chat — a reload must not deliver them again |
| | `wmb:executed-at` | when each id was recorded, so an old "executed but not delivered" call is not resumed |
| | `wmb:new-chat` | the `new:<uuid>` token + thread signature of an id-less chat, so a reload before the URL arrives keeps the same identity |
| Generated | `instructions/instructions.txt` | from `content_scripts/prompt_builder.js` (`npm run instructions`) |
| Generated | `content_scripts/constants.js` | from `shared/constants.js` (`npm run constants`) |

Two generated files exist so a shared value changes in exactly one place; both are staleness-checked
by the tests. Slugs (the `server` string the AI uses) are assigned per server id by
`assignSlugs` in `background/store.js` and are what everything else keys on.

## 5. Tests and checks (`npm test`)

| Test | Guards |
|---|---|
| `scripts/check.mjs` | every JS file parses; the Chrome build matches the canonical manifest; version agrees across `manifest.json`, `package.json`, `WMB.VERSION`; declared icons exist; every relative link in the docs resolves (files and #headings) |
| `test_manifest.mjs` | the Chrome build is the canonical manifest, untouched |
| `test_constants.mjs` | `content_scripts/constants.js` is not stale |
| `test_prompt.mjs` | `instructions/instructions.txt` is not stale; the hide classifier |
| `test_protocol.mjs` | every message the extension can send/handle is declared and consistent |
| `test_parser.mjs`, `test_json_battery.mjs` | the parser layers against real-world AI output (drive paths, repairs, flags, multiple blocks); the battery is 22 cases |
| `test_registry.mjs`, `test_loop_guard.mjs` | the repeat guard: window expiry, reordered keys are the same call, replay bumps the count, refusals cached, clear, the memory cap, large payloads bounded; the loop-guard tiers |
| `test_ws_client.mjs` | the MCP connection machine: handshake + tool pagination (cursor-loop cap), request timeout, request id in `_meta`, cancellation notification, server pings answered, reconnect after a server close (and none after a user close) |
| `test_batch_calls.mjs` | multi-call batches, content-based message keys, same-length repaints, the in-memory ledger cap |
| `test_lifecycle.mjs` | `RequestLifecycle` transitions + the structured JSON result, the `cached: true` replay, `[MCP_RESULT]` framing |
| `test_input_management.mjs` | composer write/clear, send verification (a short remainder or an old stream is not proof), draft restore, staged results, text typed while sending |
| `test_chatgpt_observer.mjs` | the ChatGPT scan loop: baseline indexing, live execution, no re-execution of an element |
| `test_writing_block.mjs` | Canvas/Artifact isolation: the chat composer is written, the writing block is never touched |
| `test_ui_widget.mjs` | the approval dialog: Run / Always allow / Reject / Escape, an unanswered dialog timing out as a refusal, the full arguments shown, the pending queue |
| `test_conversation_isolation.mjs`, `test_result_replay.mjs`, `test_delivery_audit.mjs` | 41 conversation scenarios on real jsdom pages (switch/open/refresh/navigate mid-flight, two new chats, late URLs, batches, duplicate ids, exactly-once delivery in the right chat) plus reload and delivery regressions (reload before/after delivery, content/`structuredContent` preservation, the terminal report, cross-chat history, staged delivery) |
| `test_utils.mjs`, `test_hide_dom.mjs`, `test_background.mjs`, `test_adapters.mjs` | DOM writer, hiding on real DOM, message router (incl. the invalid-`servers.json` case), adapter coverage |
| `scripts/run_tests.mjs` | every JS test gets its own process and a 180 s hard timeout (a hang fails the run); a missing jsdom is a failure, not a skip |
| `scripts/run_python.mjs` → `test_bridge.py`, `test_control.py`, `test_launcher.py`, `test_build.py`, `mcp/terminal/test_mcp_server.py` | the Python side end to end (spawn, ports, extension-id guard, control port, supervisor, stop-during-spawn, the no-Node builder's manifest layer, the terminal server); the runner finds `server/.venv` first, then `python3` / `python` / `py -3`, and a 120 s timeout is a failure |

The same suite runs on Ubuntu and Windows.

## 6. Build and packaging

- One canonical `manifest.json` (also what `chrome://extensions` loads). The per-browser deltas live as
  **pure data** in `scripts/browsers.json`, so a new browser later is a new entry there — never a second
  manifest file:

  ```json
  { "chrome_only_keys": ["minimum_chrome_version"],
    "browsers": { "chrome": { "background": { "service_worker": "…", "type": "module" } } } }
  ```

  Two thin builders read that one source — `scripts/manifest.mjs` (the JS side) and
  `scripts/build.py` (Python only, no Node needed) — and their outputs are identical by construction;
  each side's rules are pinned by its tests, and everything a browser does not override is inherited,
  so `permissions`, `host_permissions` and `content_scripts` cannot drift between builds. Both write
  `dist/longarm/` + `dist/longarm.zip`, which ships `icons/`, `welcome/` and `instructions/` (the
  welcome page reads `instructions/instructions.txt` from its own package and shows it with a copy
  button, so what the user pastes into a Project/Skill is always the exact text this build expects).
- Icons: `assets/logo.png` is the source mark; `scripts/make_icons.py` (Pillow, dev-only) writes the
  four manifest icons.
- `assets/` never ships; the extension package contains only what `DIRS` + `icons/` cover.

The commands themselves are in the README's Development section.

---

## 7. Release notes pattern

Every release gets an entry written with the template below. The notes themselves live on GitHub
(the release / tag message), not in this file — this is only the pattern they follow.

### 7.1 The pattern

```markdown
## vX.Y.Z — YYYY-MM-DD

<One sentence: what this release changes for the user, in their words.>

### Added
- <new capability — what it is for, not how it is implemented>

### Changed
- <behaviour or UI that works differently now>

### Fixed
- <what was broken, in user terms, and what happens now>

### Removed
- <what is gone and what replaces it, if anything>

### Security
- <permission, origin or approval changes — never omit this section, write "None">

### Upgrade notes
- <only when the user must DO something: reinstall a service, reload the extension,
  regenerate instructions, migrate storage>
```

### 7.2 Rules

1. **Semver**: MAJOR = protocol or storage break (the AI's call frame, `wmb_*` keys, registry keys),
   MINOR = user-visible feature, PATCH = fix. Keep `0.x` while the protocol is young.
2. **Bump the version in five places** — `manifest.json`, `package.json`,
   `WMB.VERSION` in `content_scripts/utils.js`, `VERSION` in `server/mcp_ws_bridge.py` (the
   bridge's `/health` answer and the popup's server card) and the supported-versions row in
   `SECURITY.md`. `npm run release` bumps the first three, regenerates the generated files and
   runs the checks; `npm run check` fails if those three disagree, so bump the bridge's own
   `VERSION` and the `SECURITY.md` row in the same change.
3. **Regenerate before releasing** if a source changed (the commands are in the README's Development
   section) — the tests fail on stale files.
4. **User terms only** in Added/Changed/Fixed ("the welcome page now matches your operating
   system", not "refactored personalize()"). Implementation belongs in this file, not the notes.
5. **Protocol-visible contracts** (`[MCP_RESULT …]` format, status names and semantics, the
   `mcp_call` frame, and the behaviour described in `instructions.txt`) are part of the API: a
   change in meaning or format is at least a MINOR bump and must be listed under Changed.
   Wording-only edits that keep the same contract are PATCH.
6. **Upgrade notes are mandatory** when the rename of a service, a storage key or an identifier
   requires the user to reinstall/reload something — say exactly what to do.
7. One entry per release, never edited after publishing (fix forward in the next one).
