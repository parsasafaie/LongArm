/**
 * constants.js - Constants shared between the service worker and the popup.
 * (Content scripts are not modules; they receive these values via messages.)
 */

/**
 * Maximum number of MCP servers active at once.
 *
 * Infinity means no ceiling: every usable server can be switched on, which is what you want when you
 * have a toolkit of them installed. Nothing blocks a toggle any more - but the cost the old cap was
 * guarding against has not gone away, so the popup still shows the running tool-token estimate and
 * warns once more than RECOMMENDED_ACTIVE_SERVERS are on. Watch that number: the tool definitions of
 * every active server go into the instructions of each chat (once per chat, not per message).
 */
export const MAX_ACTIVE_SERVERS = Infinity;

/** Recommended number of active servers (more = more context tokens). A warning, not a limit. */
export const RECOMMENDED_ACTIVE_SERVERS = 1;

export const STORAGE_KEYS = {
  servers: 'wmb_servers',
  settings: 'wmb_settings',
  history: 'wmb_history',
  bridge: 'wmb_bridge',
  /** Stamp of the last install/update: a running page whose stamp changed holds a stale copy of the code. */
  epoch: 'wmb_epoch',
};

/** Permission per MCP: allow = never asks · ask = asks on every call · deny = blocked. */
export const PERMISSIONS = ['allow', 'ask', 'deny'];
export const PERMISSION_LABELS = { allow: 'Always allow', ask: 'Always ask', deny: 'Never allow' };

export const DEFAULT_SETTINGS = {
  /** Master switch: when false there are no connections and no injection. */
  bridgeEnabled: true,
  /** Permission the new MCPs get (and the one the global selector shows). */
  defaultPermission: 'ask',
  /** Send the result to the chat automatically. */
  autoSend: true,
  /** Maximum characters of a result inside the message. Anything over it is attached COMPLETE as a file (it is never truncated). */
  maxResultChars: 12000,
  /**
   * Keeps the protocol text out of sight: every tool result (the tool list and the notices too) becomes one short
   * terminal-style line saying which tool ran, clickable to show the raw result; a call the bridge actually starts
   * shows the same line as `running`, and the result's line replaces it. All of it is still SENT to the AI (the
   * text stays in the DOM, display-only), and turning this off shows everything again. On by default: the chat
   * reads like a coding tool. Anything the extension wrote but no longer writes (an instruction block, a
   * reminder) is recognised and hidden too, so older chats come out clean as well.
   */
  hideProtocol: true,
  /** If the chat will not send with the tab hidden, brings the tab forward for a moment and returns to the previous one. */
  focusFallback: true,
  /** Also enables the detected servers (up to the maximum). If false, only the first one is enabled when none is active. */
  autoEnableDiscovered: false,
  /**
   * Debug aid: records a compact trace of the page (messages present, generating/hidden state, where the
   * extension's own lines and dividers sit, and the moments they change) while the user reproduces a problem.
   * Structure only — never message text. General on purpose: placement/cleanup bugs, streaming states, hidden
   * messages. Off by default; stops itself after ten minutes.
   */
  debugCapture: false,
  /** Bridge control port (http://127.0.0.1:PORT/servers). */
  controlPort: 8099,
};


export const PROTOCOL_VERSION = '2025-03-26';
export const CALL_TIMEOUT_MS = 120_000;
export const HISTORY_LIMIT = 50;

/**
 * The statuses a result can carry. They are distinct on purpose: the AI's recovery strategy differs for each
 * one, so a deduplication rejection must never look like an ordinary execution error.
 *
 *   ok            the tool ran and succeeded
 *   error         the tool ran and failed (a real execution error)
 *   timeout       the call timed out: it may still be running or have partially applied
 *   rejected      the user did not allow it (nothing ran, or it was revoked mid-flight)
 *   deduplicated  an identical call was already answered inside the window — nothing ran (hold)
 *   halted        the runaway-loop guard stopped it — terminal for the current turn (halt)
 *   format_error  the block could not be parsed, so it was not executed
 *
 * `content_scripts/constants.js` (generated from here) carries them into the page, where ES modules cannot be
 * imported.
 */
export const RESULT_STATUSES = ['ok', 'error', 'timeout', 'rejected', 'deduplicated', 'halted', 'format_error'];

/**
 * The waits the controller uses inside the page. `tool` is deliberately LONGER than `CALL_TIMEOUT_MS`: the page
 * gives up a little after the service worker does, so a timeout is reported by the side that owns the request
 * instead of both racing to answer. `approval` bounds a dialog nobody answered (the queue must not stall).
 */
export const CONTENT_TIMEOUTS = {
  tool: 150_000,       // one tool call (longer than CALL_TIMEOUT_MS on purpose)
  deliver: 120_000,    // writing a result into the chat
  approval: 300_000,   // one unanswered approval dialog
  queue: 600_000,      // the WHOLE batch behind one detection: approvals + reconnects + tools
  heartbeat: 10_000,
};

/**
 * The identical-call window (15 s). The window starts at the RUN that produced a result and is never extended
 * by a replay or a refused duplicate, so "retry after N ms" is always honest.
 *
 * Inside one window the policy (call_registry.js) answers an identical call — it is not run again blindly:
 *   · a read-only tool (MCP `readOnlyHint`) with a previous success → the previous result is replayed;
 *   · a previous refusal → replayed (nothing ran; no second dialog);
 *   · a side effect that already succeeded → held (never replayed: that would report a second run);
 *   · a previous failure → one retry is allowed, then held;
 *   · a previous timeout → never retried blindly when it has side effects (it may have partially run);
 *   · a resend of a call already HELD → halted at once: a blocked call may not be retried automatically;
 *   · `max` answers reach a call → it is halted as a real runaway loop.
 *
 * A `hold` lasts until `retry_after_ms` has passed (after that the identical call runs fresh). A `halt` is
 * terminal for the turn: it survives the window, and only a new user message (or an explicit permission change)
 * reopens the call.
 */
export const REPEAT_CALLS = { windowMs: 15_000, max: 4 };

export const SUPPORTED_URL_PATTERNS = [
  'https://chatgpt.com/*',
  'https://gemini.google.com/*',
  'https://claude.ai/*',
  'https://chat.deepseek.com/*',
];