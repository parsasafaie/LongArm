/**
 * recorder.js — Records what the page does while the user reproduces a bug (a debug aid, off by default).
 *
 * The hard bugs of this project are behavioral, not textual: a compact line lands in the wrong spot, a hidden
 * message stays hidden after its text changed, a divider jumps, a chat renders its turns differently WHILE
 * streaming. A screenshot after the fact says nothing about any of that. When "Record page structure" is on
 * (popup → Settings → Debug), this module samples the conversation every few hundred milliseconds and records
 * the moments our own nodes are added, removed or restyled, as compact structure — tag, class, `data-testid`,
 * turn/role/streaming flags, and where the extension's lines/divider sit with their neighbours. It is a
 * general recorder; streaming is only one of the states it can capture. It never records message text.
 *
 * The events are batched to the worker (`CAPTURE_APPEND`) and kept in `chrome.storage.session`; the popup
 * downloads them as JSON. Recording stops on its own after CAPTURE_MAX_MS so a forgotten switch cannot keep
 * sampling forever, and the in-page queue is bounded.
 */
(() => {
  'use strict';
  const WMB = globalThis.WMB;

  const SAMPLE_MS = 400;      // how often the scene is sampled while recording
  const MIN_GAP_MS = 200;     // two samples are never closer than this (mutations can be frequent)
  const FLUSH_MS = 1200;      // queued events travel to the worker in batches
  const MAX_QUEUE = 600;      // in-page ring: a wedged worker can never grow the tab without end
  const MAX_EVENTS = 4000;    // a recording is a bug report, not a session dump
  const CAPTURE_MAX_MS = 10 * 60 * 1000;

  let on = false;
  let timer = 0;
  let startedAt = 0;
  let queue = [];
  let flushTimer = 0;
  let observer = null;
  let lastSample = 0;

  /** `div.group/turn.bubble[data-turn=user][data-message-author-role=user]` — structure only, never text. */
  const desc = (el) => {
    if (!el || el.nodeType !== 1) return null;
    const tag = String(el.tagName || '').toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim()
      ? `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}` : '';
    const testid = el.getAttribute?.('data-testid');
    const turn = el.getAttribute?.('data-turn');
    const role = el.getAttribute?.('data-message-author-role');
    const streaming = el.getAttribute?.('data-is-streaming');
    const ours = ['data-wmb-hide-message', 'data-wmb-notice-message', 'data-wmb-chip', 'data-wmb-detail', 'data-wmb-notice', 'data-wmb-hidden']
      .filter((name) => el.hasAttribute?.(name)).map((name) => `[${name}]`).join('');
    return `${tag}${id}${cls}${testid ? `[${testid}]` : ''}${turn ? `[data-turn=${turn}]` : ''}`
      + `${role ? `[role=${role}]` : ''}${streaming ? `[streaming=${streaming}]` : ''}${ours}`;
  };

  /** A tiny tree of an element: enough to see WHAT changed, never the words inside. */
  const tree = (el, depth) => (depth > 0
    ? { at: desc(el), kids: [...(el.children ?? [])].slice(0, 8).map((child) => tree(child, depth - 1)) }
    : desc(el));

  const shape = (el) => ({
    at: desc(el),
    display: typeof getComputedStyle === 'function' ? getComputedStyle(el).display : '',
  });

  /** Every element our own code put in the page, with exactly where it sits (its neighbours are the signal). */
  function ownNodes() {
    return [...document.querySelectorAll('[data-wmb-chip], [data-wmb-detail], [data-wmb-notice]')]
      .slice(-12)
      .map((el) => ({
        ...shape(el),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
        parent: desc(el.parentElement),
        prev: desc(el.previousElementSibling),
        next: desc(el.nextElementSibling),
      }));
  }

  /** The messages of the conversation tail, in document order, with the extension's marks on them. */
  function turnNodes() {
    const adapter = WMB.findAdapter?.(location.hostname);
    // The adapter may need to mark its messages before any selector can see them (ChatGPT's current renderer
    // carries the role only in a screen-reader heading). Idempotent, and it keeps the capture readable.
    try { adapter?.prime?.(); } catch { /* a marker failure must never stop a recording */ }
    const any = [...document.querySelectorAll(adapter
      ? [...(adapter.selectors?.assistantMessages ?? []), ...(adapter.selectors?.userMessages ?? [])].join(', ')
      : '[data-message-author-role], [data-turn], [data-testid="user-message"], [data-testid="assistant-message"]')];
    return any.slice(-4).map((el) => ({
      ...shape(el),
      hidden: el.hasAttribute('data-wmb-hide-message') || el.hasAttribute('data-wmb-notice-message'),
      tree: tree(el, 1),
    }));
  }

  function scene() {
    let streaming = null;
    try { streaming = WMB.findAdapter?.(location.hostname)?.isStreaming?.() ?? null; } catch { /* no adapter */ }
    return {
      url: location.href,
      streaming,
      own: ownNodes(),
      turns: turnNodes(),
    };
  }

  const push = (event) => {
    if (!on && event?.what !== 'stop') return; // the stop event is the one line written after the switch is off
    queue.push({ t: Date.now(), ...event });
    if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
    if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
  };

  function flush() {
    flushTimer = 0;
    if (!queue.length) return;
    const events = queue.splice(0, Math.min(queue.length, 80));
    try { WMB.bg({ type: 'CAPTURE_APPEND', events }); } catch { /* extension reloaded: the ring keeps the rest */ }
    if (queue.length) flushTimer = setTimeout(flush, FLUSH_MS);
  }

  /** One scene now (also the unit tests' entry point). */
  function sampleNow(extra = {}) {
    const now = Date.now();
    if (now - lastSample < MIN_GAP_MS) return;
    lastSample = now;
    push({ kind: 'sample', scene: scene(), ...extra });
  }

  function schedule() {
    if (!on) return;
    timer = setTimeout(() => {
      timer = 0;
      sampleNow();
      if (Date.now() - startedAt > CAPTURE_MAX_MS) { stop('time limit'); return; }
      schedule();
    }, SAMPLE_MS);
  }

  /** Records an event the page itself produced (a mutation batch touching our nodes, a phase from the bridge). */
  function note(what, detail = {}) {
    push({ kind: 'event', what, ...detail });
  }

  function start(reason = 'switch') {
    if (on) return;
    on = true;
    startedAt = Date.now();
    queue = [];
    lastSample = 0;
    WMB.log?.('info', `recorder: ON (${reason}) · ${location.href}`);
    note('start', { scene: scene() });
    // Our own nodes appearing/disappearing IS the failure story: watch the whole document but keep only batches
    // that touch a data-wmb marker, and only their structure (no text).
    try {
      observer = new MutationObserver((records) => {
        let touched = 0;
        for (const record of records) {
          const candidates = [record.target, ...(record.addedNodes ?? []), ...(record.removedNodes ?? [])];
          for (const node of candidates) {
            const el = node?.nodeType === 1 ? node : node?.parentElement;
            if (!el?.closest?.('[data-wmb-hide-message], [data-wmb-notice-message], [data-wmb-chip], [data-wmb-detail], [data-wmb-notice], [data-wmb-hidden]')) continue;
            touched += 1;
            if (touched > 6) break;
            const what = record.addedNodes?.length ? 'added' : record.removedNodes?.length ? 'removed' : 'changed';
            note(`wmb-${what}`, { at: desc(el), parent: desc(el.parentElement), kind2: record.type });
          }
          if (touched > 6) break;
        }
        if (touched) sampleNow({ afterMutation: true });
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['style', 'data-wmb-hide-message', 'data-wmb-notice-message'] });
    } catch { /* no MutationObserver: the samples alone still tell the story */ }
    sampleNow({ first: true });
    schedule();
  }

  function stop(reason = 'switch') {
    if (!on) return;
    on = false;
    if (timer) { clearTimeout(timer); timer = 0; }
    try { observer?.disconnect(); } catch { /* noop */ }
    observer = null;
    note('stop', { reason, scene: scene() });
    WMB.log?.('info', `recorder: OFF (${reason})`);
    flush();
  }

  /** The popup's switch. Off by default; the caller (core_bridge) passes the persisted setting. */
  function configure(value) {
    const wanted = Boolean(value);
    if (wanted === on) return;
    if (wanted) start(); else stop();
  }

  WMB.recorder = { configure, sampleNow, note, flush, scene, get recording() { return on; } };
})();
