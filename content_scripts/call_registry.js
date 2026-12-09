/**
 * call_registry.js — The ONE semantic repeat-guard of the extension.
 *
 * An identical call (same server, same tool, same arguments) inside the window is answered by POLICY, never by
 * running it again blindly. `decide()` is that policy, and it is the only place it lives — the controller asks
 * once and obeys, so the cache and the loop guard can never disagree:
 *
 *   · read-only tool (MCP `readOnlyHint`) with a previous SUCCESS → `replay` that result (`cached: true`):
 *     the answer is still true, and re-reading anything changes nothing.
 *   · a previous REFUSAL → `replay` it: nothing ran, so it is truthful, and the user is not asked twice.
 *   · a previous SUCCESS of anything else (a side effect!) → `hold`: the call already ran, and replaying the
 *     old result would tell the AI a second run happened. It gets an error that says so, with the original
 *     request id and the time left in the window.
 *   · a previous FAILURE → `run` once more (a transient error deserves one retry), then `hold`.
 *   · a previous TIMEOUT → `hold` for a side effect (it may have partially applied); a read-only tool gets
 *     the same single retry as a failure.
 *   · a resend of a call already HELD → `halt` at once: an automatic retry of a blocked call is a loop, even
 *     if the window has not run out.
 *   · `max` answers for the same call inside one window → `halt` (a real runaway loop).
 *
 * The window starts at the RUN that produced a result and is never extended by a replay/hold, so
 * `retryAfterMs` is honest: after it, an identical call runs fresh — unless it was halted. A `halt` is
 * terminal for the turn: the entry outlives the window and only `clear()` (a real user send or a permission
 * change) reopens it.
 *
 * Memory is bounded on purpose: the window expires an entry, at most MAX_ENTRIES calls are remembered
 * (oldest out first), and a result too large to hold (attachments are base64!) is replaced with a short
 * notice — a long conversation must never grow this map without limit.
 *
 * This is deliberately the only dedup here. The adapters keep their own small DOM bookkeeping (which
 * element on the page was already fired — a property of the page's repaints, not of the conversation);
 * everything that is a property of the CONVERSATION lives here.
 */
(() => {
  'use strict';
  const WMB = globalThis.WMB;
  if (!WMB || WMB.CallRegistry) return;

  /** Entries kept at most (the oldest are dropped first). */
  const MAX_ENTRIES = 50;
  /** A result larger than this is not kept: the replay gets a short honest notice instead. */
  const MAX_RESULT_CHARS = 256_000;
  /** Replays of a FAILED call allowed inside one window: one retry, then it is held. */
  const RETRY_LIMIT = 1;

  /**
   * JSON with object keys in a fixed order (arrays keep theirs): `{"a":1,"b":2}` and `{"b":2,"a":1}` are the
   * SAME call. Without it a model that resends the call with reordered keys would run the side effect again.
   */
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
    }
    return value;
  };

  /** What a previous answer may be replayed as: a success, a refusal, or nothing (a failure is not an answer). */
  const outcomeOf = (result) => {
    if (result?.status === 'ok') return 'ok';
    if (result?.status === 'rejected') return 'rejected';
    if (result?.status === 'timeout') return 'timeout';
    return 'error'; // error | format_error | unknown: nothing truthful to replay
  };

  /** What the repeat path stores for a result: the result itself, or a small stand-in when it is huge. */
  function bounded(result) {
    if (!result || typeof result !== 'object') return null;
    let size;
    try { size = JSON.stringify(result).length; } catch { size = Infinity; } // circular: never keep it
    if (size <= MAX_RESULT_CHARS) return result;
    return {
      status: result.status,
      text: `(the previous result was ${size.toLocaleString('en')} characters long and is not kept in memory; the call was not run again)`,
    };
  }

  class CallRegistry {
    /** @type {Map<string, {count:number, at:number, result:object, outcome:string, requestId:string|null, held:boolean, halted:boolean}>} */
    #entries = new Map();

    constructor({ windowMs = WMB.defaults.repeat.windowMs, max = WMB.defaults.repeat.max } = {}) {
      this.windowMs = windowMs;
      this.max = max;
    }

    /** The key of a call: its content, so a repaint of the same message collides and a changed call does not. */
    key(server, name, args) {
      return WMB.hash(JSON.stringify([server, name, canonical(args ?? {})]));
    }

    /**
     * The live entry, or null — an expired one is dropped on sight (and never answered from). A HALTED entry
     * never expires: the halt is terminal for the turn, and only `clear()` reopens the call.
     */
    #live(key) {
      const entry = this.#entries.get(key);
      if (!entry) return null;
      if (!entry.halted && Date.now() - entry.at >= this.windowMs) {
        this.#entries.delete(key);
        return null;
      }
      return entry;
    }

    /**
     * Everything the policy needs about the previous identical call, or null.
     * @returns {{repeats:number, result:object|null, outcome:string, requestId:string|null,
     *            held:boolean, halted:boolean, retryAfterMs:number}|null}
     */
    entry(key) {
      const entry = this.#live(key);
      if (!entry) return null;
      return {
        repeats: entry.count,
        result: entry.result,
        outcome: entry.outcome,
        requestId: entry.requestId,
        held: entry.held,
        halted: entry.halted,
        retryAfterMs: Math.max(0, this.windowMs - (Date.now() - entry.at)),
      };
    }

    /** How many times this exact call was recorded inside the window (0 = it would run fresh). */
    repeats(key) {
      return this.#live(key)?.count ?? 0;
    }

    /** The result the previous identical run produced, for the replay path (null when there is none). */
    lastResult(key) {
      return this.#live(key)?.result ?? null;
    }

    /**
     * The keys that are ALREADY terminal before a detection begins. The controller uses it to tell a call
     * that was halted in an earlier message (do not answer it again) from one halted by a SIBLING in the
     * same batch (that call still gets its own answer, as the protocol requires).
     * @returns {Set<string>}
     */
    snapshotHalted() {
      const halted = new Set();
      for (const [key, entry] of this.#entries) if (entry.halted) halted.add(key);
      return halted;
    }

    /** Remember that this call was blocked, so a resend is not answered with another hold. */
    #held(key) {
      const entry = this.#entries.get(key);
      if (entry) entry.held = true;
    }

    /** Make the block terminal for the turn: the entry stops expiring (only `clear()` reopens it). */
    #halted(key) {
      const entry = this.#entries.get(key);
      if (entry) entry.halted = true;
    }

    /**
     * The single decision for an identical call seen again inside the window.
     *
     * action: 'run'    → nothing to replay: execute it (a fresh call, or the one retry after a failure)
     *         'replay' → answer from `result` without running anything (`cached: true`)
     *         'hold'   → do NOT run it and do NOT replay an old result; answer with the reason
     *         'halt'   → terminal: the runaway guard stopped it, or a held call was resent
     * reason: 'fresh' | 'retry' | 'read_only' | 'refusal' | 'side_effect' | 'repeated_failure'
     *         | 'timeout_ambiguous' | 'ignored_hold' | 'loop' | 'halted'
     *
     * @param {string} key
     * @param {{readOnly?: boolean}} [options] `readOnly`: the tool declares MCP `readOnlyHint: true`
     * @returns {{action:'run'|'replay'|'hold'|'halt', reason:string, repeats:number, retryAfterMs:number,
     *            originalRequestId:string|null, result:object|null, outcome:string|null}}
     */
    decide(key, { readOnly = false } = {}) {
      const previous = this.entry(key);
      if (!previous) {
        return { action: 'run', reason: 'fresh', repeats: 0, retryAfterMs: 0, originalRequestId: null, result: null, outcome: null };
      }
      const verdict = {
        repeats: previous.repeats,
        retryAfterMs: previous.retryAfterMs,
        originalRequestId: previous.requestId,
        result: previous.result,
        outcome: previous.outcome,
      };
      // A halt is terminal: no time window reopens it, only clear() (a real user turn / permission change).
      if (previous.halted) return { ...verdict, action: 'halt', reason: 'halted' };
      // A held call is already blocked. Resending it is exactly the retry loop the guard exists to stop, so
      // the next attempt is halted at once instead of getting another hold (the AI kept going after a block).
      if (previous.held) {
        this.#halted(key);
        return { ...verdict, action: 'halt', reason: 'ignored_hold' };
      }
      if (previous.repeats >= this.max) {
        this.#halted(key);
        return { ...verdict, action: 'halt', reason: 'loop' };
      }
      if (previous.outcome === 'rejected') return { ...verdict, action: 'replay', reason: 'refusal' };
      if (previous.outcome === 'ok') {
        if (readOnly) return { ...verdict, action: 'replay', reason: 'read_only' };
        this.#held(key);
        return { ...verdict, action: 'hold', reason: 'side_effect' };
      }
      // A timeout is AMBIGUOUS: the call may still be running or have partially applied. A side effect is
      // never retried on that basis; a read-only tool may (it cannot change anything).
      if (previous.outcome === 'timeout') {
        if (readOnly && previous.repeats <= RETRY_LIMIT) return { ...verdict, action: 'run', reason: 'retry' };
        this.#held(key);
        return { ...verdict, action: 'hold', reason: 'timeout_ambiguous' };
      }
      if (previous.repeats <= RETRY_LIMIT) return { ...verdict, action: 'run', reason: 'retry' };
      this.#held(key);
      return { ...verdict, action: 'hold', reason: 'repeated_failure' };
    }

    /**
     * Records a run — or a refusal: a model that resends a refused call gets the same refusal, not a new dialog.
     * `count` is how many identical answers exist after this one (the original run is 1); `requestId` is the
     * id of THIS run, and the FIRST one is kept as the original the later answers point at.
     */
    record(key, result, count = 1, requestId = null) {
      const previous = this.#live(key);
      this.#entries.set(key, {
        count,
        at: Date.now(),
        result: bounded(result),
        outcome: outcomeOf(result),
        requestId: previous?.requestId ?? requestId ?? null,
        // A real run (or a refusal) starts a fresh sequence: the pending hold/halt flags do not carry over.
        held: false,
        halted: false,
      });
      if (this.#entries.size > MAX_ENTRIES) {
        const oldest = [...this.#entries.entries()].sort((a, b) => a[1].at - b[1].at);
        for (const [oldKey] of oldest.slice(0, this.#entries.size - MAX_ENTRIES)) this.#entries.delete(oldKey);
      }
    }

    /** The replay/refusal counts as another answer, without resetting the expiration window. */
    bump(key) {
      const entry = this.#live(key);
      if (entry) { entry.count += 1; }
    }

    clear() {
      this.#entries.clear();
    }

    /** How many calls are remembered right now (tests and diagnostics). */
    get size() {
      return this.#entries.size;
    }
  }

  WMB.CallRegistry = CallRegistry;
})();
