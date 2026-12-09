/**
 * hide.js — Keeps the bridge's own text out of the chat page (on by default).
 *
 * Two kinds of message carry it:
 *
 *   · RESULT      — `[MCP_RESULT …] … [/MCP_RESULT]`: every tool result, the tool list the AI asked for, and the
 *                   notices about a wrong name or an unreadable call. This is the one written all the time;
 *                   nothing else is ever sent into a conversation.
 *   · CALL        — `{"mcp_call": …}` as the whole reply of the AI. It is the AI's own message, so it is only
 *                   ever touched when it is nothing but the call (which is what the protocol asks it to send).
 *
 * Nothing is deleted: a message that is nothing but generated text is hidden as a whole (its text stays in the
 * DOM, and in `textContent`), and a part of a message is wrapped in a hidden <span>. A hidden result leaves a
 * single short terminal-style line behind (`MCP · server › tool`, plus its status); a call leaves the same line
 * with `running` until its result replaces it. Each line carries its own detail — the result's text, or the
 * call's JSON — opened right under it. The AI keeps whatever it received, and turning the option off puts every
 * message back exactly as it was.
 *
 * Matching is deliberately tolerant: whitespace is collapsed, quotes may come back as typographic ones, and the
 * text may be split over several elements. Nothing is matched by a site selector, so a chat that changes its
 * markup needs no new code.
 *
 * Cleaning is event-driven: a DOM change that can carry the protocol text (a result landing, a call completing)
 * is examined at once — in the same microtask, before the page paints — while a whole-document sweep is only the
 * safety net (on load, on focus, and now and then). Every other change costs a pass over the elements this module
 * hid, never a walk of the conversation.
 *
 * The module starts ENABLED: the setting only has to turn it off. Hiding must not depend on the extension
 * answering a state query — if that call fails, a page would silently keep showing the protocol.
 */
(() => {
  'use strict';
  const WMB = globalThis.WMB;
  if (!WMB) return;
  // The page may already run an instance (the scripts are reinjected when the extension is reloaded, but the
  // old copy keeps its observer): a second one would only scan twice for the same result.
  if (WMB.hide) return;

  const MESSAGE_ATTR = 'data-wmb-hide-message';   // a message that is hidden whole
  const HIDDEN_ATTR = 'data-wmb-hidden';          // the <span> that hides one part of a message
  const DISPLAY_ATTR = 'data-wmb-display';        // the inline display the site had, to put it back
  const CHIP_ATTR = 'data-wmb-chip';              // the compact line that stands in for a hidden result
  const DETAIL_ATTR = 'data-wmb-detail';          // the raw call/result text one line opens
  const NOTICE_ATTR = 'data-wmb-notice';          // the divider that stands in for an instruction/reminder
  const HOST_ID = 'wmb-host';                     // the floating panel (its text is never touched)

  /**
   * The words the extension wrote. All matching happens on the whitespace-collapsed text, so a chat
   * that turns line breaks into spaces still matches; quotes are compared loosely, because a renderer may
   * turn them into typographic ones.
   */
  const RESULT_START = /^\[\s*MCP_RESULT\b/i;                                            // a message of the bridge
  const RESULT_END = /\[\s*\/\s*MCP_RESULT\s*\]/i;
  /** One whole result block: the header attributes and the body between the wrapper tags (a batch has several). */
  const RESULT_BLOCK = /\[\s*MCP_RESULT\b([^\]]*)\]([\s\S]*?)\[\s*\/\s*MCP_RESULT\s*\]/gi;
  /** Some sites prepend a tiny label to the user's own text ("You said ") before rendering it. */
  const PREFIXED_RESULT_START = /^[\s\S]{0,32}\[\s*MCP_RESULT\b/i;
  const RESULT_AT_END = /\[\s*\/\s*MCP_RESULT\s*\]\s*$/i;

  /**
   * The AI's own message (fallback list) and the user's own message: the text of neither is touched except for
   * the AI's pure `mcp_call` (see findTarget). A site's adapter declares its own `assistantMessages` and
   * `userMessages`, and `refreshSelectors()` reads them before each pass, so the cleanup and the call detection
   * cannot drift apart when a site renames its markup (exactly what happened with Claude's `.font-claude-message`).
   * These two lists are what is used when no adapter matches the host.
   */
  const ASSISTANT_FALLBACK = [
    '[data-message-author-role="assistant"]',
    '[data-turn="assistant"]',
    '.agent-turn',
    '.font-claude-response',
    '.font-claude-message',
    '[data-testid="assistant-message"]',
    'model-response',
    '.model-response-text',
    '.ds-markdown',
    'div[data-is-streaming]',
  ];
  const USER_FALLBACK = [
    '[data-message-author-role="user"]',
    '[data-turn="user"]',
    '[data-testid="user-message"]',
    '.font-user-message',
    'user-query',
  ];
  let ASSISTANT_SEL = ASSISTANT_FALLBACK.join(',');
  let USER_SEL = USER_FALLBACK.join(',');

  /**
   * The site's own selectors plus the fallbacks, resolved again before every pass: the adapters are the source of
   * truth for the sites they know (the extension needs them anyway to read the page), so a selector added there
   * reaches the cleanup too. The adapters load after this script, which is why this runs at scan time, not at
   * load — and why the fallbacks exist at all (the very first pass may run before they are registered).
   */
  let selectorsSource; // rebuilt only when the adapter itself changes (it registers once, after this script)
  function refreshSelectors() {
    const adapter = globalThis.WMB?.findAdapter?.(location.hostname) ?? null;
    // An adapter may need to MARK its messages before any selector can see them (ChatGPT's current renderer
    // carries the role only in a screen-reader heading). Cheap and idempotent; run before every pass.
    try { adapter?.prime?.(); } catch { /* a broken marker never stops the cleanup */ }
    if (adapter === selectorsSource) return;
    const firstAdapter = selectorsSource === null && adapter !== null;
    selectorsSource = adapter;
    const selectors = adapter?.selectors ?? {};
    const withFallback = (fromAdapter, fallback) => [...new Set([...(fromAdapter ?? []), ...fallback])].join(',');
    ASSISTANT_SEL = withFallback(selectors.assistantMessages, ASSISTANT_FALLBACK);
    USER_SEL = withFallback(selectors.userMessages, USER_FALLBACK);
    // hide.js is injected BEFORE the site adapters, so the first pass ran without them. On a renderer whose
    // message markers are not the standard ones (ChatGPT's current DOM) that pass could only guess: it may
    // have taken a wrapper holding SEVERAL messages, a screen-reader copy or a layout box. Those guesses are
    // put back now that the markers are known, and the same text is hidden again with the real boundaries
    // (this pass does it immediately; the scheduled pass catches anything it missed).
    if (!firstAdapter) return;
    for (const entry of [...notices]) restoreNotice(entry.targets[0] ?? entry.target);
    for (const el of [...hiddenMessages]) restoreMessage(el);
    for (const span of [...hiddenSpans]) unwrapSpan(span);
    setTimeout(scan, 0);
  }

  /** The composer: a draft is never touched, whatever it holds. */
  const COMPOSER_SEL = 'form, textarea, [contenteditable="true"], [role="textbox"]';
  /** The editable itself — the draft protection that must NEVER be waived. */
  const EDITABLE_SEL = 'textarea, [contenteditable="true"], [role="textbox"]';

  /**
   * A whole message (either role): the outermost element that is still this message and nothing else. It is
   * where hiding stops — the avatar and the buttons of the turn go with it, and the layout container (which also
   * holds other messages, or the text box) never does.
   */
  const MESSAGE_SEL = [
    '[data-wmb-cgpt-role]',
    '[data-message-author-role]',
    '[data-turn]',
    '[data-testid="user-message"]',
    '[data-testid="assistant-message"]',
    'user-query',
    'model-response',
    '.font-user-message',
    '.font-claude-message',
    '.ds-message',
  ].join(',');

  /** Layout containers: never hidden, whatever the text inside them happens to be. A virtual scroller is one of
   *  them: it starts with its first message's text, and hiding it would erase the whole conversation. */
  const NEVER_HIDE_SEL = 'main, [role="main"], [role="log"], [role="feed"], [role="list"], #root, #app, #__next, '
    + 'infinite-scroller, .chat-history-scroll-container';

  /** What makes text a message instead of small print: a paragraph, a list, a table, a code block. A caption,
   *  a label or a button word never is one, and that difference is what tells a message from a block inside it. */
  const CONTENT_SEL = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, table, pre';
  /** A label nobody sees (a screen-reader heading, a hidden note) is small print, not content: it must not keep a
   *  message from being hidden — ChatGPT's turn carries `<h5 class="sr-only">ChatGPT said:</h5>` like this. */
  const VISUALLY_HIDDEN = '.sr-only, .visually-hidden, .screen-reader-only, [hidden]';
  /** Subtrees whose text is never a message: site scripts hold the conversation data too (RSC/JSON payloads), and
   *  indexing them would be wrong as well as huge. */
  const NOT_TEXT_SEL = 'script, style, noscript, template';

  const COLLAPSE = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

  /**
   * A pure call used to be a short message; with batching (and long arguments, a file body) it can be large. Past
   * the prose bound, only call-shaped text is indexed; past the hard bound nothing is (the climb inside the AI's
   * own message stops there, so no huge reply is ever mapped just to look for a call).
   */
  const CALL_PROSE_CHARS = 8000;
  const MAX_CALL_CHARS = 131072;
  /** What a call message starts with: the JSON, behind a fence or the caption a code block renders. */
  const CALL_SHAPE = /^(?:json|code|copy code|copy)?\s*(?:```[a-z0-9_-]*\s*)?[{[]/i;

  /**
   * The two protocol texts the panel sends on a user click (the pill's Instruction / Reminder buttons). They are
   * the extension's own words too, so compact mode turns them into one divider instead of a wall of rules.
   * Each needs its own stable phrase — a message that merely starts with «LongArm:» is never swallowed.
   */
  const NOTICES = [
    { start: /^LongArm\s+reminder\s*:/i, need: /never say you cannot access tools/i, label: 'sent reminder' },
    { start: /^LongArm\s*:\s*this chat has real tools/i, need: /never claim you cannot run tools/i, label: 'sent instructions' },
  ];
  /** Some pages put a tiny label in front of the user's own text ("You said "): only that over is tolerated. */
  const NOTICE_LEAD = 32;

  /**
   * The notice a collapsed message is (the label its divider shows), or null. Pure, and shared by the plan and
   * the DOM path — so what is hidden and what the divider says can never disagree.
   * @param {string} flat
   * @returns {{label:string}|null}
   */
  function noticeOf(flat) {
    return noticeOfFlat(COLLAPSE(flat));
  }

  /** The same, for text already collapsed (the DOM path has it that way — no second pass over a long result). */
  function noticeOfFlat(text) {
    const at = text.search(/LongArm\b/i);
    if (at < 0 || at > NOTICE_LEAD) return null;
    const body = text.slice(at);
    for (const notice of NOTICES) if (notice.start.test(body) && notice.need.test(body)) return notice;
    return null;
  }

  /**
   * What of a message the extension wrote and the page must not show, as `[start, end)` ranges of the
   * whitespace-collapsed text. Pure, so it can be tested without a page. A result message hides WHOLE:
   * the note ("only the first call was run…") rides after its closing tag, and it is the extension's too.
   * An instruction / reminder hides whole and leaves one divider (kind `notice`).
   * @param {string} text
   * @returns {{start:number,end:number,kind:'result'|'notice',label?:string}[]}
   */
  function planHiddenRanges(text) {
    return planHiddenRangesFlat(COLLAPSE(text));
  }

  /** The plan for text that is already collapsed (textIndex produces exactly that form). */
  function planHiddenRangesFlat(flat) {
    if (RESULT_START.test(flat) && RESULT_END.test(flat)) {
      return [{ start: 0, end: flat.length, kind: 'result' }];
    }
    const notice = noticeOfFlat(flat);
    if (notice) return [{ start: 0, end: flat.length, kind: 'notice', label: notice.label }];
    return [];
  }

  /** The text that stays visible when those ranges are taken out. */
  function remainingText(flat, ranges) {
    let out = '';
    let at = 0;
    for (const range of ranges) {
      out += flat.slice(at, range.start);
      at = Math.max(at, range.end);
    }
    return out + flat.slice(at);
  }

  /**
   * Is this a message that is nothing but the extension's own text? Pure: the tests use it, and the page uses it
   * to decide between hiding the whole message and hiding a part of it.
   */
  function isBridgeMessage(text) {
    const flat = COLLAPSE(text);
    const ranges = planHiddenRangesFlat(flat);
    if (ranges.length > 0 && !remainingText(flat, ranges).trim()) return true;
    // Gemini renders a result as `You said [MCP_RESULT …]…`: still the extension's own message. The adapters
    // use this to refuse to read a call out of a result (a result is data, never a new request).
    return PREFIXED_RESULT_START.test(flat) && RESULT_END.test(flat);
  }

  // ───────────────────────── The AI's own call ─────────────────────────
  // The ONE thing of the AI's own message that is hidden: a reply that is nothing but one `mcp_call`, which is
  // exactly what the protocol asks it to send. Reading it is pure, so it is tested without a page.

  /**
   * An echo of the format — `<server>`, `<tool>`, «arg», `…` — is not a call: the frame the instructions spell
   * out must never be mistaken for one (a chat where the AI shows the format keeps its message).
   */
  const FRAME_VALUE = /^(?:[.\u2026]+|[<«][^>»]*[>»])$/;
  const isFrameValue = (value) => FRAME_VALUE.test(String(value ?? '').trim());

  /** The caption a rendered code block may carry around the code (`JSON`, `Copy code`): it is not part of it. */
  const EDGE_CHROME = /^(?:copy(?: code)?|code|json)\s*|\s*(?:copy(?: code)?|code|json)$/gi;
  /**
   * The small print that may sit BETWEEN the blocks of one message (a `JSON` header per code block, the action
   * labels). Stripped only when a whole message is checked; a call's own text is never touched.
   */
  const BETWEEN_CHROME = /```[a-z0-9_-]*|copy(?: code)?|code|json|retry|regenerate|edit/gi;

  /**
   * The top-level JSON values of a text, as `[start, end)` ranges. A batch is several objects (one per line or in
   * its own fenced block), and the page collapses its line breaks into spaces, so the values are found by bracket
   * balance, not by splitting lines. Strings are respected: a brace inside an argument never splits a call.
   * @returns {{start:number,end:number}[]|null} null when the brackets do not balance
   */
  function jsonValueRanges(text) {
    const ranges = [];
    let depth = 0;
    let start = -1;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') { if (depth === 0) start = i; depth += 1; }
      else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth < 0) return null;
        if (depth === 0) { ranges.push({ start, end: i + 1 }); start = -1; }
      }
    }
    return depth === 0 ? ranges : null;
  }

  /**
   * A call value — `{"mcp_call": {"name": …}}` — or null when the JSON is not one. A name or server that is still
   * the instruction's placeholder is an echo of the format, not a call.
   */
  function callOf(parsed) {
    const call = parsed?.mcp_call;
    if (!call || typeof call.name !== 'string' || !call.name) return null;
    if (isFrameValue(call.name) || isFrameValue(call.server)) return null;
    return {
      server: typeof call.server === 'string' ? call.server : '',
      name: call.name,
      json: JSON.stringify({ mcp_call: call }, null, 2), // what the line shows when it is opened
    };
  }

  /** The calls of one top-level JSON value (a call object, or a non-empty array of them), or null. */
  function callsOfValue(text) {
    let parsed;
    for (const candidate of [text, text.replace(/[\u201c\u201d\u201e\u2033]/g, '"')]) {
      try { parsed = JSON.parse(candidate); break; } catch { /* try the next form */ }
    }
    if (Array.isArray(parsed)) {
      const calls = parsed.map(callOf);
      return calls.length > 0 && calls.every(Boolean) ? calls : null;
    }
    const one = callOf(parsed);
    return one ? [one] : null;
  }

  /**
   * The calls a text is NOTHING but — one object, an array, or several objects (one per line or per fenced
   * block) — or null. A fence and the caption a rendered code block carries around the code (`JSON`, `Copy
   * code`) are tolerated: they are not part of it. `tolerant` also allows that small print BETWEEN blocks,
   * which is what a message holding several rendered code blocks looks like; prose never is.
   * @param {string} text
   * @param {boolean} [tolerant]
   * @returns {{server:string,name:string,json:string}[]|null}
   */
  function parsePureCalls(text, tolerant = false) {
    const bare = String(text ?? '').trim()
      .replace(/^```[a-z0-9_-]*\s*/i, '').replace(/\s*```$/, '')
      .replace(EDGE_CHROME, '')
      .trim();
    if (!bare.includes('mcp_call')) return null;

    // The page collapses line breaks into spaces and may keep the fences, so the values are found by bracket
    // balance, not by splitting lines. Strings are respected: a brace inside an argument never splits a call.
    const values = jsonValueRanges(bare);
    if (!values || values.length === 0) return null;
    let outside = '';
    let at = 0;
    for (const value of values) {
      outside += bare.slice(at, value.start);
      at = value.end;
    }
    outside += bare.slice(at);
    outside = outside.replace(/```[a-z0-9_-]*/gi, '');
    if (tolerant) outside = outside.replace(BETWEEN_CHROME, '');
    if (outside.trim()) return null;

    const calls = [];
    for (const value of values) {
      const part = callsOfValue(bare.slice(value.start, value.end));
      if (!part) return null;
      calls.push(...part);
    }
    return calls.length ? calls : null;
  }

  /** Is this text nothing but one or more `mcp_call` objects? (the result/quoted-message decisions use this) */
  function isPureCall(text) {
    return parsePureCalls(text) !== null;
  }

  /**
   * The call values of ANY text, with their ranges: a reply that puts a sentence before its calls is still a
   * request (the parser runs it), so its JSON must be hidden too — but only the JSON, never the words around it.
   * @returns {{start:number,end:number,calls:{server:string,name:string,json:string}[]}[]}
   */
  function callParts(text) {
    const ranges = jsonValueRanges(text);
    if (!ranges) return [];
    const parts = [];
    for (const range of ranges) {
      const calls = callsOfValue(text.slice(range.start, range.end));
      if (calls) parts.push({ start: range.start, end: range.end, calls });
    }
    return parts;
  }

  // ───────────────────────── DOM ─────────────────────────

  /**
   * The text of an element's text nodes, collapsed to single spaces, plus the way back to the DOM: `map[i]` is
   * the raw offset of the character that produced the i-th collapsed character, and `nodes` lists the text nodes
   * with their raw ranges. A chat may render every line as its own paragraph; matching on the collapsed text is
   * what makes the block recognisable either way.
   */
  function textIndex(root) {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let raw = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.nodeValue ?? '';
      if (!value) continue;
      nodes.push({ node, start: raw.length, end: raw.length + value.length });
      raw += value;
    }

    let text = '';
    const map = [];
    let space = false; // a whitespace run is waiting to become one space
    for (let i = 0; i < raw.length; i += 1) {
      if (/\s/.test(raw[i])) {
        if (text) space = true;
        continue;
      }
      if (space) { text += ' '; map.push(i); space = false; }
      text += raw[i];
      map.push(i);
    }
    return { text, map, nodes, raw };
  }

  /** The text node and offset of a raw offset. */
  function locate(index, offset) {
    for (const entry of index.nodes) {
      if (offset < entry.end) return { node: entry.node, offset: offset - entry.start };
    }
    const last = index.nodes[index.nodes.length - 1];
    return last ? { node: last.node, offset: last.node.nodeValue.length } : null;
  }

  /** A collapsed range as a raw one, with the whitespace around it taken along (no blank line is left). */
  function toRawRange(index, range) {
    let start = index.map[range.start] ?? index.raw.length;
    let end = range.end < index.map.length ? index.map[range.end] : index.raw.length;
    while (start > 0 && /\s/.test(index.raw[start - 1])) start -= 1;
    while (end < index.raw.length && /\s/.test(index.raw[end])) end += 1;
    return { start, end };
  }

  /** Wraps one raw range in a hidden <span>, keeping its text in the DOM. */
  function wrapRange(index, range) {
    const from = locate(index, range.start);
    const to = locate(index, range.end);
    if (!from || !to) return;
    const dom = document.createRange();
    try {
      dom.setStart(from.node, from.offset);
      dom.setEnd(to.node, to.offset);
    } catch { return; }

    const span = document.createElement('span');
    span.setAttribute(HIDDEN_ATTR, '1');
    span.style.display = 'none';
    try {
      dom.surroundContents(span);
    } catch {
      // The range crosses elements (a chat that splits the text into paragraphs): move it in instead.
      try {
        span.append(dom.extractContents());
        dom.insertNode(span);
      } catch { /* the DOM changed under us: the next scan retries */ }
    }
    if (span.parentNode) { hiddenSpans.add(span); watchDisplay(span); }
  }

  /** The small print a bubble may carry around the message (a label, a button caption): it may ride along. */
  const CHROME_CHARS = 60;

  /** Does this element hold text of its own that is content — a paragraph — rather than small print? */
  function addsContent(parent, target) {
    for (const el of parent.querySelectorAll(CONTENT_SEL)) {
      if (el.contains(target) || target.contains(el)) continue;
      if (el.matches(VISUALLY_HIDDEN)) continue; // a label nobody sees is not content riding along
      return true;
    }
    return false;
  }

  /** Is this element the whole message (a caption aside), or only a block of it, with prose around it? */
  function isWholeMessage(holder, el) {
    const all = COLLAPSE(holder.textContent);
    const own = COLLAPSE(el.textContent);
    if (!own || !all.includes(own)) return false;
    return all.split(own).join('').length <= CHROME_CHARS && !addsContent(holder, el);
  }

  /** Does this element hold a message OTHER than the one being hidden? Then it is not ours to hide. */
  function holdsAnotherMessage(parent, target) {
    for (const el of parent.querySelectorAll(`${MESSAGE_SEL},${ASSISTANT_SEL}`)) {
      if (el !== target && !el.contains(target) && !target.contains(el)) return true;
    }
    return false;
  }

  /**
   * Climbs to the turn that holds this message alone. Entered: wrappers that carry this message and nothing else,
   * plus the few characters of small print a bubble may add (a "You said:" label, a button caption, a code-block
   * header) — because the element the text was found in is NOT where hiding stops: the bubble and its box usually
   * sit above it, and stopping there would leave an empty bubble on screen.
   * A wrapper that adds CONTENT — a paragraph, a list, a table, another code block — is the message itself or a
   * neighbouring one, so the climb stops there: prose is never swallowed with a call, however short it is. That
   * holds for a whole message too: its own paragraphs sit INSIDE the target, so they never stop the climb.
   */
  function messageElement(el) {
    let target = el;
    let own = COLLAPSE(target.textContent);
    let budget = CHROME_CHARS;
    for (let depth = 0; depth < 6 && own; depth += 1) {
      const parent = target.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) break;
      if (parent.id === HOST_ID || parent.querySelector(COMPOSER_SEL)) break;
      if (parent.matches(NEVER_HIDE_SEL)) break;
      if (holdsAnotherMessage(parent, target)) break;
      if (addsContent(parent, target)) break;
      const all = COLLAPSE(parent.textContent);
      if (!all.includes(own)) break;
      budget -= all.split(own).join('').length; // everything the wrapper adds on top of the message
      if (budget < 0) break;
      target = parent;
    }
    return target;
  }

  /**
   * The smallest element around a call text that ALSO carries other text (a lead-in sentence, a label). The call
   * is still a request — the parser runs it — but the element is not nothing but calls, so hiding it whole would
   * swallow prose: only the JSON ranges go. Null when no whole call sits in the element.
   */
  function findInline(node) {
    let el = node.parentElement;
    for (let depth = 0; el && depth < 6 && el !== document.body && el !== document.documentElement; depth += 1, el = el.parentElement) {
      if (el.id === HOST_ID) return null;
      if (el.closest(`[${CHIP_ATTR}], [${DETAIL_ATTR}], [${NOTICE_ATTR}], [${NOTICE_MESSAGE_ATTR}], ${NOT_TEXT_SEL}`)) return null;
      if (el.closest(USER_SEL)) return null; // the user's own text is never ours
      if (el.closest(EDITABLE_SEL) && !el.closest(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`)) return null;
      if (el.closest('form') && !el.closest(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`)) return null;
      const text = el.textContent ?? '';
      if (text.length > MAX_CALL_CHARS) return null;
      if (text.includes('MCP_RESULT')) return null; // bridge data, never a request
      if (text.length > CALL_PROSE_CHARS && !CALL_SHAPE.test(text.trimStart())) return null;
      const index = textIndex(el);
      const parts = callParts(index.text);
      if (parts.length) return { el, index, parts };
    }
    return null;
  }

  /** Hides exactly the call JSON of an inline element; a range an earlier pass wrapped is left alone. */
  function hideInline({ index, parts }) {
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const range = toRawRange(index, parts[i]);
      const at = locate(index, range.start);
      if (at?.node.parentElement?.closest(`[${HIDDEN_ATTR}]`)) continue;
      wrapRange(index, range);
    }
  }

  /** Hides a message that is nothing but generated text. Its text stays in the DOM. Null when it was hidden already. */
  function hideMessage(el) {
    const target = messageElement(el);
    if (target.hasAttribute(MESSAGE_ATTR)) return null;
    try { target.setAttribute(DISPLAY_ATTR, JSON.stringify({ value: target.style.getPropertyValue('display'), priority: target.style.getPropertyPriority('display') })); } catch { /* noop */ }
    target.setAttribute(MESSAGE_ATTR, '1');
    target.style.setProperty('display', 'none', 'important');
    hiddenMessages.add(target);
    watchDisplay(target);
    return target;
  }

  // ───────────────────────── The compact line ─────────────────────────
  // A hidden message does not vanish without a trace: one short terminal-style line says what ran, so the chat
  // reads like a coding tool. A call gets its line at once (`running`), and the line becomes the result's when
  // that arrives. The raw text of what the line stands for is kept beside it (the call's JSON, the result's
  // body): clicking the line opens exactly that one, right under it, so a batch stays independent widgets.

  const CHIP_STYLE = 'display:flex;align-items:center;gap:8px;width:fit-content;max-width:100%;'
    + 'margin:6px 0;padding:5px 10px;border:1px solid rgba(128,128,128,.28);border-radius:8px;'
    + 'background:rgba(128,128,128,.10);font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;'
    + 'cursor:pointer;user-select:none;align-self:flex-start;box-sizing:border-box;direction:ltr';
  const DETAIL_STYLE = 'display:none;margin:-2px 0 8px;padding:8px 10px;border:1px solid rgba(128,128,128,.22);'
    + 'border-radius:8px;background:rgba(128,128,128,.06);font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;'
    + 'white-space:pre-wrap;word-break:break-word;max-height:320px;overflow:auto;direction:ltr;text-align:left;box-sizing:border-box';
  const STATUS_COLOR = {
    ok: '#22c55e', error: '#ef4444', timeout: '#f97316', rejected: '#f59e0b', format_error: '#f59e0b',
    deduplicated: '#f59e0b', halted: '#ef4444', no_result: '#94a3b8',
    running: '#60a5fa', stale: '#94a3b8',
  };
  /** A `running` line whose result never arrives stops claiming it is running (the queue's own bound is 10 min). */
  const PENDING_STALE_MS = 620_000;

  /** Result lines, and the `running` line each hidden call left behind, waiting for its result. */
  const chips = [];
  const pending = [];

  /** The status word of a line once the call is over. `cancelled` is the protocol's `rejected`. */
  const SETTLED_WORD = {
    ok: 'ok', completed: 'ok', error: 'error', failed: 'error', timeout: 'timeout',
    rejected: 'rejected', cancelled: 'rejected',
    deduplicated: 'held', halted: 'halted', no_result: 'no result',
  };
  const slugOf = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

  /** A `server="…"` attribute of a result header (typographic quotes are tolerated, as everywhere else). */
  function headerAttr(header, name) {
    return new RegExp(`${name}\\s*=\\s*["\u201c\u201d']?([^\\s"\u201c\u201d'\\]]+)`, 'i').exec(header)?.[1] ?? '';
  }

  function span(text, style) {
    const el = document.createElement('span');
    applyStyle(el, style);
    el.append(text);
    return el;
  }

  /** Inline styles through CSSOM: a page's CSP can block a `style` attribute, but not these setters. */
  function applyStyle(el, css) {
    for (const rule of String(css ?? '').split(';')) {
      const at = rule.indexOf(':');
      if (at > 0) el.style.setProperty(rule.slice(0, at).trim(), rule.slice(at + 1).trim());
    }
  }

  /**
   * The shell of a line: caret, status dot, `MCP`, `server › tool`, an optional status word. A click (or Enter)
   * toggles the detail that follows it — never the message it stands before.
   * @returns {{chip:HTMLElement, caret:HTMLElement, dot:HTMLElement, statusEl:HTMLElement|null, setWord:(word:string)=>void}}
   */
  function makeChip(detail, { server, tool, status, color, show, hide }) {
    const chip = document.createElement('div');
    chip.setAttribute(CHIP_ATTR, '1');
    applyStyle(chip, CHIP_STYLE);
    chip.setAttribute('role', 'button');
    chip.tabIndex = 0;

    const name = [server, tool].filter(Boolean).join(' \u203a ') || 'MCP call';
    let word = status ? status.replace(/_/g, ' ') : '';
    const caret = span('\u25b8');
    const dot = span('\u25cf', `color:${color};font-size:10px`);
    const statusEl = word ? span(`\u00b7 ${word}`, 'opacity:.8') : null;
    chip.append(
      caret,
      dot,
      span('MCP', 'opacity:.55;letter-spacing:.08em;font-size:10px'),
      span(name, 'font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis'),
    );
    if (statusEl) chip.append(statusEl);

    let open = false;
    const sync = () => {
      chip.title = open ? hide : show;
      chip.setAttribute('aria-expanded', open ? 'true' : 'false');
      chip.setAttribute('aria-label', `MCP ${name}${word ? ` \u2014 ${word}` : ''}. ${chip.title}`);
      if (caret.firstChild) caret.firstChild.nodeValue = open ? '\u25be' : '\u25b8';
    };
    const toggle = () => {
      open = !open;
      if (open) detail.style.removeProperty('display');
      else detail.style.setProperty('display', 'none', 'important');
      sync();
    };
    chip.addEventListener('click', toggle);
    chip.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); }
    });
    sync();

    const setWord = (next) => {
      word = next;
      if (statusEl?.firstChild) statusEl.firstChild.nodeValue = next ? `\u00b7 ${next}` : '';
      sync();
    };
    return { chip, caret, dot, statusEl, setWord };
  }

  /**
   * One line and the detail it opens, inserted together before the hidden message — the line first, its own
   * detail right after it — so every block of a batch expands independently. Both live inside their own
   * column box: on a chat whose message row is a ROW flex container (Gemini), two separate siblings would sit
   * side by side, and the detail would open to the RIGHT of the line instead of under it.
   */
  const LINE_BOX_STYLE = 'display:flex;flex-direction:column;align-items:flex-start;min-width:0;max-width:100%';
  function addLine(target, { server, tool, status, color, show, hide, text, detailLabel, running = false }) {
    const detail = document.createElement('pre');
    detail.setAttribute(DETAIL_ATTR, '1');
    applyStyle(detail, DETAIL_STYLE);
    detail.setAttribute('aria-label', detailLabel);
    detail.append(text);

    const made = makeChip(detail, { server, tool, status, color, show, hide });
    const box = document.createElement('div');
    box.setAttribute('data-wmb-line', '1');
    applyStyle(box, LINE_BOX_STYLE);
    box.append(made.chip, detail);
    const line = { ...made, detail, box };
    if (running) {
      line.animation = made.dot.animate?.(
        [{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }],
        { duration: 1200, iterations: Infinity },
      );
    }
    target.parentNode.insertBefore(box, target);
    return line;
  }

  /** A result's line: its status word only when it is not ok (the dot carries `ok`). */
  function addResultLine(header, body, target) {
    const status = headerAttr(header, 'status');
    // Same words as a settled call line: deduplicated → held, halted → halted.
    const word = status && status !== 'ok' ? (SETTLED_WORD[status] ?? status) : '';
    return addLine(target, {
      server: headerAttr(header, 'server'),
      tool: headerAttr(header, 'tool'),
      status: word,
      color: STATUS_COLOR[status] ?? STATUS_COLOR.stale,
      show: 'Show the full result',
      hide: 'Hide the result',
      text: body || '(the result was empty)',
      detailLabel: 'The raw result',
    });
  }

  /** The `running` line a call leaves until its result arrives; its detail is the call's JSON. */
  function addCallLine(call, target) {
    return addLine(target, {
      server: call.server,
      tool: call.name,
      status: 'running',
      color: STATUS_COLOR.running,
      show: 'Show the full call',
      hide: 'Hide the call',
      text: call.json,
      detailLabel: 'The call sent',
      running: true,
    });
  }

  /** The `running` line of this result, if its call is still waiting: exact names first, then the tool alone
   *  (a wrong server name is answered under the bridge's own name, with the requested tool). Only a call in the
   *  same tree can be waiting for it. A line that already settled says the outcome; a still-running one goes
   *  first, so a finished line never steals the widget of a call of the same name. */
  function takePending(server, tool, resultTarget) {
    const root = (node) => { let at = node; while (at?.parentNode) at = at.parentNode; return at; };
    const tree = root(resultTarget);
    const waiting = (entry) => root(entry.target) === tree;
    const pick = (where) => {
      for (const settled of [false, true]) {
        const at = pending.findIndex((entry) => waiting(entry) && Boolean(entry.done) === settled && where(entry));
        if (at !== -1) return at;
      }
      return -1;
    };
    let at = pick((entry) => slugOf(entry.server) === slugOf(server) && slugOf(entry.name) === slugOf(tool));
    if (at === -1) at = pick((entry) => slugOf(entry.name) === slugOf(tool));
    if (at === -1 && slugOf(server) === 'bridge' && slugOf(tool) === 'listtools') {
      at = pick((entry) => slugOf(entry.server) === 'bridge');
    }
    if (at === -1) return;
    const [entry] = pending.splice(at, 1);
    entry.animation?.cancel();
    removeLine(entry);
  }

  // ───────────────────────── The divider of an instruction / reminder ─────────────────────────
  // A protocol text is the extension's own words, not the conversation: in compact mode it becomes one quiet
  // line — two rules reaching for the edges and a centred label, like `──── sent reminder ────` — so the chat
  // stays readable while the AI still receives the full text.

  const NOTICE_STYLE = 'display:flex;align-items:center;gap:12px;width:100%;max-width:100%;box-sizing:border-box;'
    + 'margin:14px 0;padding:0 6px;user-select:none;direction:ltr';
  // The rules fade toward the page edges and stay solid beside the label: `──── sent reminder ────`.
  // `currentColor` + a moderate opacity keeps the label and the rules readable on a light AND on a dark chat,
  // in the chat's own text colour, without competing with the messages themselves.
  const NOTICE_RULE_START = 'flex:1 1 0;height:1px;min-width:24px;border-radius:999px;opacity:.45;'
    + 'background:linear-gradient(90deg,transparent,currentColor)';
  const NOTICE_RULE_END = 'flex:1 1 0;height:1px;min-width:24px;border-radius:999px;opacity:.45;'
    + 'background:linear-gradient(90deg,currentColor,transparent)';
  const NOTICE_LABEL_STYLE = 'flex:none;white-space:nowrap;'
    + 'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;font-weight:600;line-height:1.4;'
    + 'letter-spacing:.12em;text-transform:uppercase;color:inherit;opacity:.65';

  const NOTICE_MESSAGE_ATTR = 'data-wmb-notice-message'; // the message element a divider replaced
  const NOTICE_DISPLAY_ATTR = 'data-wmb-notice-display'; // the inline display it had (survives a reload)

  /**
   * One divider per notice message. The message itself is hidden (display:none, like every protocol text) and
   * the divider goes right before it, INSIDE the turn wrapper — so it is drawn on the chat background, at the
   * message's own place. A sibling of the TURN was tried first: on ChatGPT's virtualized list it left the flow
   * and drew a page-wide line above the conversation.
   * An entry can stand for several copies of the SAME message: while a turn is still streaming the site may
   * render the sent text twice (its own copy plus the committed one). One divider covers them all; the copies
   * are restored together, and when one goes the divider stays with the one the site still keeps.
   */
  const notices = [];

  /**
   * The message element a notice replaces: the nearest message-level element whose own text IS the notice.
   * A wrapper that carries other content is never chosen (that would swallow the conversation).
   * Finding it is only half: the divider is placed by the climb below, because a site may nest its message
   * marker INSIDE the visual bubble (Claude's `[data-testid=user-message]` lives inside the blue bubble), and
   * inserting before the marker would leave the divider inside that bubble.
   */
  function noticeHost(el) {
    let host = el;
    for (let at = el; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
      if (!at.matches?.(MESSAGE_SEL) && !at.matches?.(ASSISTANT_SEL)) continue;
      // A virtual-scroller / layout wrapper can start with the same text as its first message (Gemini's
      // `infinite-scroller` does once the instruction is the first turn). It is never one notice: hiding it
      // would erase the whole conversation. Nested copies of the same bubble (ChatGPT's repeated
      // `group/user-message` classes) still contain the marker, so they are not "another message".
      if (holdsAnotherMessage(at, el)) continue;
      if (noticeOfFlat(COLLAPSE(at.textContent))) { host = at; break; }
    }
    // A turn the site has not committed yet (a chat still streaming) carries no marker at all: the text sits
    // inside the site's own bubble. Climb the way a hidden message does and take the child of the outermost
    // wrapper that holds only this text, so the bubble goes with the message and the divider lands on the
    // turn background — never inside the bubble, which is exactly what a bare `el` fallback left behind.
    const outer = messageElement(host);
    if (outer === host) return host;
    let target = host;
    while (target.parentElement && target.parentElement !== outer) target = target.parentElement;
    return target;
  }

  /** Are two result bodies the same result? A preview/excerpt of a result is CONTAINED in the full body. */
  function sameBody(a, b) {
    if (a === b) return true;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return short.length >= 40 && long.includes(short);
  }

  /** Are two elements parts of the SAME message? (A message hidden in two steps must not count a result twice.) */
  function sameMessage(a, b) {
    if (!a || !b) return false;
    if (a === b || a.contains?.(b) || b.contains?.(a)) return true;
    try {
      const any = `${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`;
      const ma = a.closest?.(any);
      return Boolean(ma && ma === b.closest?.(any));
    } catch { return false; }
  }

  /** Do two notice targets stand for the same place in the conversation — no other message between them?
   *  Two real sends always have a reply (or another turn) in between; two copies of one send sit together.
   *  One target containing the other counts only when it is a pure wrapper: a container that holds several
   *  messages (Claude's transcript wrapper) merely STARTS with the message's text, and merging it hid the chat. */
  function samePlace(a, b) {
    if (a === b) return true;
    if (a.contains?.(b) || b.contains?.(a)) {
      const [outer, inner] = a.contains?.(b) ? [a, b] : [b, a];
      return COLLAPSE(outer.textContent).length - COLLAPSE(inner.textContent).length <= CHROME_CHARS;
    }
    let range;
    try {
      // Order the nodes: a range built backwards would collapse and see nothing between them.
      const first = (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? a : b;
      const second = first === a ? b : a;
      range = document.createRange();
      range.setStartAfter(first);
      range.setEndBefore(second);
    } catch { return false; } // different trees, or the nodes moved: never assume they are one message
    for (const other of document.querySelectorAll?.(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`) ?? []) {
      if (other === a || other === b || other.contains(a) || other.contains(b)) continue;
      try { if (range.intersectsNode(other)) return false; } catch { /* node went away */ }
    }
    return true;
  }

  /** Hides one message a divider stands for, remembering its previous display for a full restore. */
  function hideNoticeTarget(entry, target) {
    try {
      target.setAttribute(NOTICE_DISPLAY_ATTR, JSON.stringify({
        value: target.style.getPropertyValue('display'),
        priority: target.style.getPropertyPriority('display'),
      }));
    } catch { /* noop */ }
    target.setAttribute(NOTICE_MESSAGE_ATTR, '1');
    target.style.setProperty('display', 'none', 'important');
    watchDisplay(target);
    dirtyHidden.delete(target);
    if (!entry.targets.includes(target)) entry.targets.push(target);
  }

  /** The entry a hidden notice copy belongs to, if any. */
  function noticeEntryOf(el) {
    return notices.find((entry) => entry.targets.includes(el)) ?? null;
  }

  /** The divider that stands in for a hidden instruction / reminder, in the turn background. */
  function addNoticeLine(target, label) {
    const existing = notices.find((entry) => entry.targets.includes(target)
      || (entry.label === label && entry.targets.some((other) => other.isConnected !== false && samePlace(other, target))));
    if (existing) { // another copy of the very same message: one divider covers it, never a second one
      hideNoticeTarget(existing, target);
      return;
    }
    const parent = target.parentElement;
    if (!parent) return;
    const line = document.createElement('div');
    line.setAttribute(NOTICE_ATTR, '1');
    line.setAttribute('role', 'separator');
    applyStyle(line, NOTICE_STYLE);
    const rule = (css) => { const el = document.createElement('div'); applyStyle(el, css); return el; };
    const text = document.createElement('span');
    applyStyle(text, NOTICE_LABEL_STYLE);
    text.append(label);
    line.append(rule(NOTICE_RULE_START), text, rule(NOTICE_RULE_END));
    // The message goes; the divider takes its place in the SAME parent (the turn), so the page's layout —
    // a virtualized list included — keeps it where the message was.
    const entry = { el: line, label, target, targets: [] };
    hideNoticeTarget(entry, target);
    parent.insertBefore(line, target);
    notices.push(entry);
  }

  /** Puts one hidden copy back exactly as it was: visible again, its marker and its saved display dropped. */
  function restoreNoticeTarget(el) {
    let saved = null;
    try { saved = JSON.parse(el.getAttribute(NOTICE_DISPLAY_ATTR) ?? 'null'); } catch { /* no saved value */ }
    if (saved?.value) el.style.setProperty('display', saved.value, saved.priority || undefined);
    else el.style.removeProperty('display');
    el.removeAttribute(NOTICE_MESSAGE_ATTR);
    el.removeAttribute(NOTICE_DISPLAY_ATTR);
    dirtyHidden.delete(el);
    unwatchDisplay(el);
  }

  /** Puts a notice message back exactly as it was: visible again, divider gone (every copy of it). */
  function restoreNotice(el) {
    const entry = noticeEntryOf(el);
    if (!entry) { restoreNoticeTarget(el); return; }
    for (const target of entry.targets) restoreNoticeTarget(target);
    entry.el.remove();
    notices.splice(notices.indexOf(entry), 1);
  }

  /** Keeps a divider with its message: gone when the message goes, back in place when the site dropped it.
   *  A message that leaves the DOM for a moment (virtualized list) keeps its entry: the divider comes back
   *  with the message instead of leaving it hidden and unlabelled.
   *  `verifyText` re-reads every notice (the sweep); otherwise only one whose text mutated is re-checked. */
  function pruneNotices(verifyText = false) {
    for (let i = notices.length - 1; i >= 0; i -= 1) {
      const entry = notices[i];
      // The copy list is NOT rewritten: a detached copy may be re-inserted by a virtualized list, and the entry
      // must still know about it when it comes back.
      const live = entry.targets.filter((target) => target.isConnected !== false && target.parentNode);
      if (!live.length) {
        entry.el.remove(); // the divider waits with the entry for a message that may be re-inserted
        continue;
      }
      if (live.some((target) => (verifyText || dirtyHidden.has(target))
        && !noticeOfFlat(COLLAPSE(target.textContent ?? '')))) {
        restoreNotice(live[0]); // the site reused the message for an unrelated reply
        continue;
      }
      // The divider lives with the first copy the site still keeps, right before it — so when the streaming
      // copy goes and the committed one stays, the divider moves with the message instead of vanishing. If the
      // message sits inside one of our own hidden wrappers, the divider goes before that wrapper (visible).
      const primary = live[0];
      const anchor = hiddenAncestorOf(primary) ?? primary;
      if (entry.target !== primary || entry.el.parentNode !== anchor.parentNode) {
        entry.target = primary;
        anchor.parentNode?.insertBefore(entry.el, anchor);
      }
      for (const target of entry.targets) {
        if (target.style.getPropertyValue('display') !== 'none') target.style.setProperty('display', 'none', 'important');
      }
    }
  }

  /**
   * A site that copies a whole turn (Claude's virtualized rows) copies our line and divider with it. A copy has
   * no entry behind it: it can say nothing true, and leaving it behind showed the same "sent instructions" three
   * times. Only the entry that created a node owns it; everything else is debris.
   */
  function pruneForeign() {
    const boxes = new Set();
    const nodes = new Set();
    for (const entry of [...chips, ...pending]) {
      if (entry.box) boxes.add(entry.box);
      if (entry.chip) nodes.add(entry.chip);
      if (entry.detail) nodes.add(entry.detail);
    }
    for (const el of document.querySelectorAll?.(`[data-wmb-line]`) ?? []) {
      if (!boxes.has(el) || !el.querySelector?.(`[${CHIP_ATTR}], [${DETAIL_ATTR}]`)) el.remove();
    }
    for (const el of document.querySelectorAll?.(`[${CHIP_ATTR}], [${DETAIL_ATTR}]`) ?? []) {
      if (!nodes.has(el)) el.remove();
    }
    const dividers = new Set(notices.map((entry) => entry.el));
    for (const el of document.querySelectorAll?.(`[${NOTICE_ATTR}]`) ?? []) {
      if (!dividers.has(el)) el.remove();
    }
  }

  /** A batch result is several blocks in one message: one line (with its own detail) per block. */
  function addResultChips(target, text) {
    if (!target.parentNode) return;
    // The same result can sit twice in one message's text: a long result is attached as a FILE too, and the site
    // previews that file inside the message (Claude does). The preview is the same block with an excerpt body,
    // so two bodies where one CONTAINS the other are one result — one line, and the full copy is kept.
    const groups = [];
    for (const match of String(text).matchAll(RESULT_BLOCK)) {
      const header = match[1];
      const body = String(match[2]).trim();
      const key = COLLAPSE(body);
      const same = groups.find((group) => group.header === header && sameBody(group.key, key));
      if (same) {
        if (key.length > same.key.length) { same.body = body; same.key = key; }
        continue;
      }
      groups.push({ header, body, key });
    }
    for (const group of groups) {
      const server = headerAttr(group.header, 'server');
      const tool = headerAttr(group.header, 'tool');
      // The same message can be hidden in two steps (a site may split one result across blocks): the second
      // block must not add a second line for a result this message already has. The line keeps the LONGEST
      // copy, because the first one may be a truncated file preview.
      const at = chips.findIndex((entry) => entry.server === server && entry.tool === tool && entry.bodyKey
        && sameMessage(entry.target, target) && sameBody(entry.bodyKey, group.key));
      if (at !== -1) {
        const entry = chips[at];
        if (group.key.length > entry.bodyKey.length) {
          entry.detail.replaceChildren(group.body || '(the result was empty)');
          entry.bodyKey = group.key;
        }
        continue;
      }
      takePending(server, tool, target);
      const line = addResultLine(group.header, group.body, target);
      chips.push({ box: line.box, chip: line.chip, detail: line.detail, target, server, tool, bodyKey: group.key });
    }
  }

  /** One `running` line per call, before the element the call lives in (a whole message, or its block). */
  function addCallChipsFor(target, calls) {
    if (!target.parentNode) return;
    const seen = new Set();
    for (const call of calls) {
      const key = `${call.server}\u0000${call.name}\u0000${call.json}`;
      if (seen.has(key)) continue; // the same call seen through two text nodes of one element
      seen.add(key);
      const line = addCallLine(call, target);
      pending.push({ ...line, target, server: call.server, name: call.name, at: Date.now(), done: false });
    }
  }

  /** Our own hidden elements around `el` (the turn a message was hidden inside); null when there is none. */
  function hiddenAncestorOf(el) {
    let found = null;
    for (let at = el?.parentElement; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
      if (at.hasAttribute?.(MESSAGE_ATTR) || at.hasAttribute?.(NOTICE_MESSAGE_ATTR)) found = at; // the outermost
    }
    return found;
  }

  /** Takes a line's nodes out of the page (the entry itself may stay: see pruneChips). The box takes the chip
   *  and the detail with it; only a legacy entry without one is removed node by node. */
  function removeLine(line) {
    if (line.box) line.box.remove();
    else { line.chip.remove(); line.detail.remove(); }
  }

  /** Put a line's nodes back before its message (the site may have dropped them). A line
   *  inside one of our OWN hidden wrappers is invisible (Claude hides the whole turn when its message is
   *  replaced): the line is lifted out, before that wrapper, and keeps pointing there. */
  function placeLine(line) {
    removeLine(line);
    const hidden = hiddenAncestorOf(line.target);
    if (hidden) line.target = hidden;
    const anchor = line.target;
    if (!anchor.parentNode) return;
    anchor.parentNode.insertBefore(line.box ?? line.chip, anchor);
    if (!line.box) anchor.parentNode.insertBefore(line.detail, anchor);
  }

  /** A line whose message is gone must not keep claiming anything; one the site dropped goes back in place.
   *  A RESULT entry is KEPT when its message leaves the DOM: a virtualized chat (Claude) detaches a hidden turn
   *  and re-inserts the very same node later — with our markers still on it, so the scan would skip it and the
   *  message would stay hidden with no line. The entry waits and places the line again on re-attach. */
  function pruneChips() {
    for (let i = chips.length - 1; i >= 0; i -= 1) {
      const line = chips[i];
      if (!line.target.parentNode) {
        removeLine(line);
        continue; // the message may come back (virtualized list): the line returns with it
      }
      if (!line.box?.parentNode || hiddenAncestorOf(line.target)) {
        placeLine(line); // the site re-rendered the message but dropped the line, or hid the turn around it
      }
    }
    let latest = null;
    let latestKnown = false;
    const newest = () => {
      if (!latestKnown) { latestKnown = true; latest = lastMessage(); }
      return latest;
    };
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const entry = pending[i];
      if (!entry.target.parentNode) {
        entry.animation?.cancel();
        removeLine(entry);
        pending.splice(i, 1);
        continue;
      }
      if (!entry.box?.parentNode || hiddenAncestorOf(entry.target)) placeLine(entry);
      // A line that already says how the call ended is history, like a result line: it stays (and keeps its
      // status) even after newer messages arrive. Only a line still claiming `running` is withdrawn.
      if (entry.done) continue;
      // A call that is no longer the newest thing on the page is history (the chat finished rendering, or the
      // user moved on): keeping its `running` line would be a lie. The result's own line stands on its own.
      if (!isLatestMessage(entry.target, newest())) {
        entry.animation?.cancel();
        removeLine(entry);
        pending.splice(i, 1);
        continue;
      }
      if (entry.at + PENDING_STALE_MS < Date.now()) {
        entry.at = Infinity; // once
        entry.animation?.cancel();
        entry.dot.style.setProperty('color', STATUS_COLOR.stale);
        entry.setWord('no result');
      }
    }
  }

  /**
   * The lines that belong to the message `element` lives in. A batch may render one call per block: the bridge
   * reports the first block, but every block of that reply belongs to the same message.
   */
  function inMessageOf(element) {
    const root = element?.__raw ?? element; // ChatGPT's Proxy (see running())
    if (!root) return () => false;
    const messageOf = (node) => node.closest?.(`${MESSAGE_SEL}, ${ASSISTANT_SEL}`) ?? node;
    const message = messageOf(root);
    return (entry) => entry.target === root || root.contains(entry.target) || entry.target.contains(root)
      || (message !== root && messageOf(entry.target) === message);
  }

  /** The bridge will not deliver a result for this call (ignored, or delivery failed): the `running` line must
   *  not linger. With a call, only that call's line goes; without, every running line of this message.
   *  Called by core_bridge on the paths that produce no result. */
  function dropped(element, call = null) {
    const inMessage = inMessageOf(element);
    const wanted = call
      ? (entry) => slugOf(entry.server) === slugOf(call.server) && slugOf(entry.name) === slugOf(call.name)
      : () => true;
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      const entry = pending[i];
      if (!inMessage(entry) || !wanted(entry)) continue;
      entry.animation?.cancel();
      removeLine(entry);
      pending.splice(i, 1);
    }
  }

  /**
   * The call is OVER: its `running` line must say how it ended. The result's own line takes over whenever the
   * result message is hidden (that is `takePending`); this is what keeps the widget honest when it is not — a
   * staged result (`autoSend` off), a site that swallowed the message, a result the cleanup could not hide.
   * Without it such a line sits on `running` until the 10-minute floor, which is not what happened.
   * Called by core_bridge as soon as a call's execution is terminal (before delivery), with the protocol
   * status; `call: null` settles every line of the message that no execution accounted for.
   * @param {Element} element the message the call was detected in (the same one given to running())
   * @param {{server?:string,name?:string}|null} call
   * @param {'ok'|'error'|'timeout'|'rejected'|'deduplicated'|'halted'|'no_result'|'cancelled'} status
   */
  function settled(element, call, status) {
    if (!enabled) return;
    const inMessage = inMessageOf(element);
    const word = SETTLED_WORD[status] ?? String(status ?? 'done');
    const color = STATUS_COLOR[status] ?? STATUS_COLOR[word] ?? STATUS_COLOR.stale;
    for (const entry of pending) {
      if (entry.done || !inMessage(entry)) continue;
      if (call && (slugOf(entry.server) !== slugOf(call.server) || slugOf(entry.name) !== slugOf(call.name))) continue;
      entry.done = true;
      entry.animation?.cancel();
      entry.dot.style.setProperty('color', color);
      entry.setWord(word);
    }
  }

  /** The lines that stand for an element (or a part of it) go with it when the element comes back. */
  function forgetLines(target) {
    for (const list of [chips, pending]) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i];
        if (entry.target !== target && !target.contains(entry.target) && !entry.target.contains(target)) continue;
        entry.animation?.cancel();
        removeLine(entry);
        list.splice(i, 1);
      }
    }
  }

  /** Puts one hidden element back exactly as it was (a click on the setting, or a message the site replaced). */
  function restoreMessage(el) {
    let saved = null;
    try { saved = JSON.parse(el.getAttribute(DISPLAY_ATTR) ?? 'null'); } catch { /* no saved value */ }
    if (saved?.value) el.style.setProperty('display', saved.value, saved.priority || undefined);
    else el.style.removeProperty('display');
    el.removeAttribute(MESSAGE_ATTR);
    el.removeAttribute(DISPLAY_ATTR);
    hiddenMessages.delete(el);
    dirtyHidden.delete(el);
    unwatchDisplay(el);
    forgetLines(el);
  }

  /** Takes one of our hidden spans out again, putting its content back in place. */
  function unwrapSpan(span) {
    const parent = span.parentNode;
    hiddenSpans.delete(span);
    dirtyHidden.delete(span);
    unwatchDisplay(span);
    if (!parent) return;
    while (span.firstChild) parent.insertBefore(span.firstChild, span);
    parent.removeChild(span);
    parent.normalize?.(); // the two halves of a text node become one again
  }

  /** Elements this instance hides; `dirtyHidden` holds the few whose text mutated since the last pass. */
  const hiddenMessages = new Set();
  const hiddenSpans = new Set();
  const dirtyHidden = new Set();
  /** Messages whose call is still streaming in (a marker was seen, nothing was hideable yet). */
  const watched = new Set();
  const dirtyWatched = new Set();
  const BRIDGE_TEXT = /mcp_call|MCP_RESULT/;

  /**
   * A site that re-renders its chat wipes the inline `display` of what we hid (React owns that attribute). Watching
   * only OUR elements catches it at once, without looking at every style change of the page.
   */
  let styleObserver = null;
  function ensureStyleObserver() {
    if (styleObserver || typeof MutationObserver === 'undefined') return;
    styleObserver = new MutationObserver((records) => {
      for (const record of records) {
        const el = record.target;
        if (el.style?.getPropertyValue('display') === 'none') continue; // our own write, or still hidden
        if (hiddenMessages.has(el)) repairMessage(el, true);
        else if (hiddenSpans.has(el)) repairSpan(el, true);
        else if (notices.some((entry) => entry.targets.includes(el))) repairNoticeMessage(el);
      }
    });
  }
  function watchDisplay(el) {
    ensureStyleObserver();
    try { styleObserver?.observe(el, { attributes: true, attributeFilter: ['style'] }); } catch { /* noop */ }
  }
  function unwatchDisplay(el) {
    try { styleObserver?.unobserve?.(el); } catch { /* noop */ }
  }

  /** Re-hides one message, or puts it back when the site reused it for different text. */
  function repairMessage(el, verifyText) {
    if (el.isConnected === false) { restoreMessage(el); return; }
    if (verifyText && !BRIDGE_TEXT.test(el.textContent ?? '')) { restoreMessage(el); return; }
    if (el.style.getPropertyValue('display') !== 'none') el.style.setProperty('display', 'none', 'important');
  }

  /** The same for a part of a message, hidden as a <span>. */
  function repairSpan(span, verifyText) {
    if (span.isConnected === false) { unwrapSpan(span); return; }
    if (verifyText && !BRIDGE_TEXT.test(span.textContent ?? '')) { unwrapSpan(span); return; }
    if (span.style.getPropertyValue('display') !== 'none') span.style.setProperty('display', 'none', 'important');
  }

  /** A notice message stays replaced only while its own text is still a protocol text. */
  function repairNoticeMessage(target) {
    if (target.isConnected === false || !noticeOfFlat(COLLAPSE(target.textContent ?? ''))) { restoreNotice(target); return; }
    if (target.style.getPropertyValue('display') !== 'none') target.style.setProperty('display', 'none', 'important');
  }

  /** Hidden elements a previous copy of this script left behind (an extension reload): the sweep adopts them. */
  function adoptForeign() {
    for (const el of document.querySelectorAll?.(`[${MESSAGE_ATTR}]`) ?? []) {
      if (hiddenMessages.has(el)) continue;
      hiddenMessages.add(el);
      watchDisplay(el);
    }
    for (const span of document.querySelectorAll?.(`[${HIDDEN_ATTR}]`) ?? []) {
      if (hiddenSpans.has(span)) continue;
      hiddenSpans.add(span);
      watchDisplay(span);
    }
  }

  /**
   * Keeps the hidden state honest while the option is on. A site re-renders its chat: it may wipe the inline
   * `display` (React owns that attribute) or reuse an element for DIFFERENT content (virtualized lists, regenerate,
   * history prepended). Without this, a wiped element shows the raw protocol again, and a reused one keeps an
   * unrelated answer hidden forever — the compact line would be hiding the chat, not the bridge's text.
   * So: no marker left → the element comes back; marker still there → it is hidden again.
   * Runs over OUR elements only (a handful, not the whole document); only one whose subtree mutated is re-read,
   * because nothing else can have replaced its text.
   */
  function maintainHidden(verifyText = false) {
    for (const el of hiddenMessages) repairMessage(el, verifyText || dirtyHidden.has(el));
    for (const span of hiddenSpans) repairSpan(span, verifyText || dirtyHidden.has(span));
  }

  // ───────────────────────── Applying the plan ─────────────────────────

  /** Applies the plan to one message: hide the whole thing, or wrap the parts the extension wrote. */
  function applyHidden({ el, index, ranges, call }) {
    // A pure call has no partial plan: its whole text is generated and disappears like a result.
    if (call || !remainingText(index.text, ranges).trim()) {
      const notice = ranges.find((range) => range.kind === 'notice');
      // A notice keeps its message element in flow and replaces its body: the page's own layout (and its
      // virtualized list) then keeps the divider where the message was.
      if (notice) { addNoticeLine(noticeHost(el), notice.label); return; }
      const target = hideMessage(el);
      if (target && !call) addResultChips(target, index.text);
      return;
    }
    // From the end backwards: wrapping a range splits its text node, and the earlier offsets must stay valid.
    for (let i = ranges.length - 1; i >= 0; i -= 1) wrapRange(index, toRawRange(index, ranges[i]));
  }

  /**
   * The bridge is starting the call in this message NOW. This is the ONLY source of a `running` line: a call
   * sitting in history was never detected as live, so a reopened chat can never claim one is running. Hiding is
   * done here too (when the scan has not got to it yet), so the raw protocol never flashes on screen.
   * Called by core_bridge with the assistant message element the adapter detected the call in.
   */
  function running(element) {
    const root = element?.__raw ?? element; // ChatGPT hands its block-aware Proxy: hide needs the real node
    if (!enabled || !root || root.nodeType !== 1) return;
    // The WHOLE reply, not only the block the adapter reported: one reply is one batch, and its calls may sit in
    // several blocks (or beside a sentence). Walking the message covers every one of them.
    const scope = root.closest(`${MESSAGE_SEL}, ${ASSISTANT_SEL}`) ?? root;
    const nodes = [];
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeValue.includes('mcp_call')) nodes.push(node);
    }
    // The line goes before the whole TURN, never inside it: the detail holds the call's JSON, and a site adapter
    // reads a message's text to find calls — our own text must not look like a request. The message's own text
    // supplies the calls (a batch may render one per block; the adapter reports only the first block).
    const lineOf = (node) => {
      let line = node.closest?.(`${MESSAGE_SEL}, ${ASSISTANT_SEL}`) ?? node;
      for (let up = line.parentElement, depth = 0; up && depth < 4; up = up.parentElement, depth += 1) {
        if (!up.matches?.(`${MESSAGE_SEL}, ${ASSISTANT_SEL}`)) break;
        line = up; // the outermost wrapper that is still this message (the article around the bubble)
      }
      return line;
    };
    const lines = new Map(); // line element -> calls
    const add = (line, calls) => {
      if (!line || !calls.length) return;
      const list = lines.get(line) ?? [];
      list.push(...calls);
      lines.set(line, list);
    };
    for (const node of nodes) {
      if (node.parentElement?.closest(`[${CHIP_ATTR}], [${DETAIL_ATTR}], [${NOTICE_ATTR}], [${NOTICE_MESSAGE_ATTR}]`)) continue;
      const wrapped = node.parentElement?.closest(`[${HIDDEN_ATTR}]`);
      const found = wrapped ? null : findTarget(node);
      if (!found) {
        const inline = findInline(node);
        if (!inline) continue;
        hideInline(inline); // already wrapped by the scan: a no-op
        const block = inline.el.closest(CONTENT_SEL) ?? inline.el;
        if (!block.parentNode || block.closest(`[${MESSAGE_ATTR}]`)) continue;
        add(lineOf(block), inline.parts.flatMap((part) => part.calls));
        continue;
      }
      let host = null;
      try { host = hideMessage(found.el); } catch { /* the next scan retries */ }
      host = host ?? found.el.closest(`[${MESSAGE_ATTR}]`) ?? found.el;
      add(lineOf(host), callParts(host.textContent).flatMap((part) => part.calls));
    }
    for (const [line, calls] of lines) {
      if (pending.some((entry) => entry.target === line || line.contains(entry.target))) continue;
      addCallChipsFor(line, calls);
    }
  }

  /**
   * The newest message on the page, in document order. One lookup per upkeep pass (not one per line): a call that
   * is no longer the newest has been answered or the user moved on, and its `running` line would be a lie.
   * (Whether a call is running at all is decided by core_bridge, which reports its own detections — see `running()`.)
   */
  function lastMessage() {
    const all = document.querySelectorAll?.(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`) ?? [];
    for (let i = all.length - 1; i >= 0; i -= 1) if (all[i].isConnected !== false) return all[i];
    return null;
  }

  /** Is this element (or the turn holding it) still the newest thing? No newest message at all counts as yes. */
  function isLatestMessage(el, latest) {
    if (latest) return latest === el || el.contains(latest);
    // No message list to compare against (a page without messages, or a tree that cannot be queried): walk out
    // from the element and look at what follows it, level by level.
    const anyMessage = `${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`;
    for (let at = el; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
      for (let sibling = at.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
        if (sibling.matches?.(anyMessage) || sibling.querySelector?.(anyMessage)) return false;
      }
    }
    return true;
  }

  /**
   * The smallest element that holds a whole generated range, or null when the text is not in a message (the
   * composer, the panel, the AI's reply, or nothing the patterns recognise).
   * The AI's own message is never matched, with ONE exception: a message that is nothing but an `mcp_call`
   * (exactly what the protocol asks the AI to send) disappears like everything else.
   */
  /** Set when findTarget walked off the page without ever finding a hideable container for a result marker. */
  let climbExhausted = false;
  /** The panel (core_bridge) wires a reporter here; results that could not be hidden are told through it. */
  let onBlocked = null;
  let lastBlockedReport = 0;

  /** How many message elements this element is or holds: a message holds one, a layout wrapper holds several. */
  function messageCount(el) {
    try {
      const any = `${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`;
      return (el.matches?.(any) ? 1 : 0) + el.querySelectorAll(any).length;
    } catch { return 0; }
  }

  function findTarget(node) {
    let el = node.parentElement;
    climbExhausted = false;
    // A marker never climbs beyond the message it lives in. A layout wrapper that merely CONTAINS an older
    // instruction message must never be taken for one: Claude's transcript wrapper starts with the first
    // message's text, and climbing into it hid the whole conversation.
    const scope = el?.closest?.(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`) ?? null;
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.id === HOST_ID) return null;
      // Our own lines carry the call's text (`mcp_call` in the detail). They are never messages: scanning them
      // would hide them and add another line — a loop that grew the chat without end.
      if (el.closest(`[${CHIP_ATTR}], [${DETAIL_ATTR}], [${NOTICE_ATTR}], [${NOTICE_MESSAGE_ATTR}], ${NOT_TEXT_SEL}`)) return null;
      // The editable itself is never touched: a draft keeps whatever it holds. UNLESS the editable (or a
      // container with an editable in it) IS a message element — some sites render sent messages in
      // role=textbox containers, and those must hide like any other message.
      if (el.closest(EDITABLE_SEL) && !el.closest(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`)) return null;
      // A bare <form> that wraps the conversation (some sites put the sent messages inside the composer's
      // form) must not grant draft protection to the messages in it — the editable above is the draft.
      if (el.closest('form') && !el.closest(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`)) return null;
      const inAssistant = Boolean(el.closest(ASSISTANT_SEL));
      const inUser = Boolean(el.closest(USER_SEL));
      // The AI's own message is never touched — EXCEPT a pure call, the one thing the protocol asks it to send.
      // Recognising it needs the element whose text is nothing but the call, so the climb goes on inside the AI's
      // message: past the prose bound only call-shaped text is indexed, and the hard bound stops outright (which
      // keeps textIndex off the large elements of the conversation).
      if (inAssistant) {
        const text = el.textContent ?? '';
        if (text.length > MAX_CALL_CHARS) return null;
        if (text.length > CALL_PROSE_CHARS && !CALL_SHAPE.test(text.trimStart())) return null;
      }
      const index = textIndex(el);
      let ranges = planHiddenRangesFlat(index.text);
      // Gemini (and sites like it) render the user's sent text with a tiny label in front ("You said "):
      // the message then does not START with the wrapper, but it is the user's own message, it ENDS with
      // the closing tag and carries nothing else — hide it whole, label and all. (Assistant messages stay
      // out: an AI reply quoting a result must remain on screen.)
      if (!ranges.length && inUser && PREFIXED_RESULT_START.test(index.text) && RESULT_AT_END.test(index.text)) {
        ranges = [{ start: 0, end: index.text.length, kind: 'result' }];
      }
      if (inAssistant && ranges.length) return null; // a result quoted in the AI's words: left alone, on purpose
      // The text of a LAYOUT wrapper can start with the first message's text (Claude's transcript wrapper
      // starts with the instruction) but it holds several messages: layout is never hideable.
      if (ranges.length && messageCount(el) > 1) return null;
      // A pure call disappears whether the assistant's markup is recognised or not — but never when the message
      // is the user's own (a call pasted into it is their text) and never when prose surrounds the call.
      const call = !inUser && isPureCall(index.text);
      if (ranges.length) return { el, index, ranges };
      if (call) {
        // A pure call carries no wrapper: this element's own text is the whole thing. Only a block of a longer
        // reply (prose around the call) has to stop where it is — the message itself is not ours to hide then.
        const holder = el.closest(MESSAGE_SEL) ?? el;
        // A batch may render one call per block. When the whole message is nothing but calls (plus the small
        // print blocks carry), hiding only the found block would leave an empty bubble behind: the message goes,
        // and every call in it leaves its `running` line when the bridge starts it.
        if (holder !== el && parsePureCalls(COLLAPSE(holder.textContent), true)) {
          return { el: holder, index: textIndex(holder), ranges: [], call: true };
        }
        return { el, index, ranges: [], call: true };
      }
      if (scope && el === scope) break; // the message itself was checked: there is nothing above it to hide
      el = el.parentElement;
    }
    climbExhausted = true; // no element inside the message holds the full result text
    return null;
  }

  // ───────────────────────── Scan ─────────────────────────

  /**
   * The markers every generated message carries — the result wrapper and the call — as one XPath
   * lookup. The word alone is enough for the call: a renderer may put typographic quotes around it, or split the
   * quoted key across several elements, and a text node that holds only `mcp_call` must still be found.
   */
  const XPATH_NODE = `text()[contains(., 'MCP_RESULT') or contains(., 'mcp_call')
    or starts-with(normalize-space(.), 'LongArm')]`;
  const XPATH = `//${XPATH_NODE}`;
  /** Cheap gate on a mutation: could this text hold the bridge's words? */
  const MAYBE_BRIDGE = /MCP_RESULT|mcp_call|LongArm/;
  /** Never scanned: our own lines, and elements we already hid. */
  const SKIP_SEL = `[${HIDDEN_ATTR}], [${MESSAGE_ATTR}], [${CHIP_ATTR}], [${DETAIL_ATTR}], [${NOTICE_ATTR}], [${NOTICE_MESSAGE_ATTR}]`;

  /** A RESULT the scan could not hide: the user is looking at bridge text that should have vanished. */
  function reportBlocked(node) {
    if (Date.now() - lastBlockedReport < 8000) return; // at most once per 8 s, through the panel's reporter
    lastBlockedReport = Date.now();
    const sample = node.nodeValue.replace(/\s+/g, ' ').trim().slice(0, 90);
    try { onBlocked?.(`no element holding the full result was found — starts with: ${sample}`); } catch { /* no reporter */ }
  }

  /** A call that is not hideable yet is probably still streaming in: keep its message in sight. */
  function watchNode(node) {
    if (!String(node?.nodeValue ?? '').includes('mcp_call')) return;
    const host = node.parentElement?.closest?.(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`) ?? node.parentElement;
    if (host) watched.add(host);
  }

  /** Hides what one marker text node holds: the whole message, a part of it, or the JSON inside a reply. */
  function processTextNode(node) {
    const parent = node?.parentElement;
    if (!parent || parent.closest(SKIP_SEL)) return; // already hidden, or ours
    // A screen-reader copy ("You said: …" / "Claude responded: …") duplicates the message text; it is chrome,
    // never the message itself, so it must never start a hide plan of its own.
    if (parent.closest(VISUALLY_HIDDEN)) return;
    const target = findTarget(node);
    if (target) {
      try { applyHidden(target); } catch { /* the DOM changed under us: the next scan retries */ }
      return;
    }
    if (!node.nodeValue.includes('MCP_RESULT')) {
      // Not the whole element, but a call with prose beside it: only the JSON is bridge text. The line for it
      // comes from core_bridge (see running()); the scan hides a call found in history.
      const inline = findInline(node);
      if (inline) { try { hideInline(inline); } catch { /* the next scan retries */ } return; }
    } else if (climbExhausted && /\[\s*MCP_RESULT\b/i.test(node.nodeValue) && parent.closest(USER_SEL)) {
      // Only a real wrapper in the user's own message is a result this extension wrote and failed to hide. The
      // word alone (an answer quoting `MCP_RESULT`) or the protocol's example inside the instructions is not.
      reportBlocked(node);
    }
    watchNode(node); // not hideable yet: it may still be streaming in
  }

  /** One pass over a subtree that just changed: the same cleanup, without walking the whole page. */
  function scanSubtree(root) {
    if (!enabled || !root) return;
    refreshSelectors(); // cached: the adapter registers once
    if (root.nodeType === 3) { processTextNode(root); return; }
    if (root.nodeType !== 1) return;
    let found;
    try { found = document.evaluate(`.//${XPATH_NODE}`, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); } catch { return; }
    for (let i = 0; i < found.snapshotLength; i += 1) processTextNode(found.snapshotItem(i));
  }

  /** The safety net: everything the marker mutations did not catch (a site that re-renders in its own way). */
  function scan() {
    if (!enabled) return;
    adoptForeign();
    maintainHidden(true);
    pruneChips();
    pruneNotices(true);
    pruneForeign();
    refreshSelectors(); // the site's adapter (when there is one) contributes its own selectors to this pass
    let found;
    try { found = document.evaluate(XPATH, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); } catch { return; }
    for (let i = 0; i < found.snapshotLength; i += 1) processTextNode(found.snapshotItem(i));
    // A watched message that is hidden, gone, or no longer carries a call is done waiting.
    for (const el of watched) {
      if (el.isConnected === false || el.closest?.(`[${MESSAGE_ATTR}]`) || !MAYBE_BRIDGE.test(el.textContent ?? '')) watched.delete(el);
    }
    dirtyHidden.clear();
  }

  /** Cheap upkeep of our own nodes only: no page-wide selector, no XPath. */
  function maintain() {
    if (!enabled) return;
    maintainHidden(false);
    pruneChips();
    pruneNotices(false);
    flushWatched();
    dirtyHidden.clear();
  }

  /** Watched messages whose text changed: re-read them (at most once per upkeep pass, so streaming stays cheap). */
  function flushWatched() {
    if (!dirtyWatched.size) return;
    const roots = [...dirtyWatched];
    dirtyWatched.clear();
    for (const el of roots) {
      if (!watched.has(el)) continue;
      if (el.isConnected === false || el.closest?.(`[${MESSAGE_ATTR}]`)) { watched.delete(el); continue; }
      try { scanSubtree(el); } catch { /* the next pass retries */ }
      if (el.closest?.(`[${MESSAGE_ATTR}]`) || !MAYBE_BRIDGE.test(el.textContent ?? '')) watched.delete(el);
    }
  }

  /** A node inside our own markup (or the panel): its text is display, never a message. */
  function isOurs(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    return Boolean(el && (el.id === HOST_ID || el.closest?.(SKIP_SEL)));
  }

  /** Typing in the composer must not schedule a scan; a sent message that happens to BE one still does. */
  function isComposerOnly(node) {
    const el = node?.nodeType === 1 ? node : node?.parentElement;
    return Boolean(el?.closest?.(EDITABLE_SEL) && !el.closest(`${MESSAGE_SEL}, ${ASSISTANT_SEL}, ${USER_SEL}`));
  }

  /** The message a watched call lives in, when the mutated node belongs to it. */
  function watchedHost(node) {
    if (!watched.size) return null;
    let el = node?.nodeType === 1 ? node : node?.parentElement;
    for (let depth = 0; el && depth < 20; el = el.parentElement, depth += 1) {
      if (watched.has(el)) return el;
    }
    return null;
  }

  /**
   * Every DOM change passes through here; only the ones that can carry the bridge's words cost anything. A result
   * lands as an added subtree (or a rewritten text node) and is hidden in this same microtask, before the page is
   * painted. Everything else only schedules the cheap upkeep: nothing walks the whole document on a keystroke.
   */
  function onMutations(records) {
    if (!enabled) return;
    const roots = [];
    const addRoot = (node) => {
      if (!node || isOurs(node) || isComposerOnly(node)) return;
      for (const root of roots) if (root === node || root.contains?.(node)) return;
      for (let i = roots.length - 1; i >= 0; i -= 1) if (node.contains?.(roots[i])) roots.splice(i, 1);
      roots.push(node);
    };
    for (const record of records) {
      // A node inside one of ours was touched (a wipe or a reuse), or a call we are waiting for grew.
      let streaming = false;
      for (const node of [record.target, ...(record.addedNodes ?? [])]) {
        const el = node.nodeType === 1 ? node : node.parentElement;
        if (el) {
          const marked = el.closest?.(`[${MESSAGE_ATTR}], [${HIDDEN_ATTR}], [${NOTICE_MESSAGE_ATTR}]`);
          if (marked) dirtyHidden.add(marked);
        }
        const host = watchedHost(node);
        if (host) { dirtyWatched.add(host); streaming = true; }
      }
      // A call still streaming in is re-read on the throttled upkeep, never once per token.
      if (streaming) continue;
      if (record.type === 'characterData') {
        if (MAYBE_BRIDGE.test(record.target.nodeValue ?? '')) addRoot(record.target);
      } else if (record.type === 'childList') {
        for (const node of record.addedNodes) {
          const text = node.nodeType === 3 ? node.nodeValue ?? '' : node.textContent ?? '';
          if (MAYBE_BRIDGE.test(text)) addRoot(node);
        }
      }
    }
    for (const root of roots) {
      try { scanSubtree(root); } catch { /* the sweep retries */ }
    }
    schedule();
  }

  let enabled = true; // on by default: the setting only has to turn it OFF (see the header)
  let observer = null;
  let timer = null;
  let lastUpkeep = 0;
  let sweepTimer = null;

  // Upkeep is cheap (our own elements only): at most one pass every 400 ms of page activity.
  function schedule() {
    if (!enabled || timer) return;
    const wait = Math.max(0, 400 - (Date.now() - lastUpkeep));
    timer = setTimeout(() => { timer = null; lastUpkeep = Date.now(); maintain(); }, wait);
  }

  // The full sweep is the safety net: a site that changes the page without leaving a marker mutation behind is
  // caught here, at a cost that never competes with the page's own rendering.
  function scheduleSweep() {
    if (!enabled || sweepTimer) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      if (!enabled) return;
      if (!document.hidden) scan();
      scheduleSweep();
    }, 12000);
    sweepTimer?.unref?.(); // Node (the tests run this file outside a page): a safety net must not hold the process
  }

  function start() {
    if (observer || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    schedule();
    scheduleSweep();
  }

  function stop() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
    styleObserver?.disconnect?.(); // everything is put back next: nothing left to watch
    styleObserver = null;
    if (!observer) return;
    observer.disconnect();
    observer = null;
  }

  /** Puts every hidden message and part back on screen: the chat is exactly what it was before. */
  function unhideAll() {
    for (const entry of pending) entry.animation?.cancel();
    for (const el of document.querySelectorAll(`[${NOTICE_MESSAGE_ATTR}]`)) restoreNotice(el);
    for (const el of document.querySelectorAll?.(`[data-wmb-line], [${CHIP_ATTR}], [${DETAIL_ATTR}], [${NOTICE_ATTR}]`) ?? []) el.remove();
    chips.length = 0;
    pending.length = 0;
    notices.length = 0;
    for (const el of document.querySelectorAll(`[${MESSAGE_ATTR}]`)) {
      let saved = null;
      try { saved = JSON.parse(el.getAttribute(DISPLAY_ATTR) ?? 'null'); } catch { /* no saved value */ }
      if (saved?.value) el.style.setProperty('display', saved.value, saved.priority || undefined);
      else el.style.removeProperty('display');
      el.removeAttribute(MESSAGE_ATTR);
      el.removeAttribute(DISPLAY_ATTR);
      hiddenMessages.delete(el);
      dirtyHidden.delete(el);
      unwatchDisplay(el);
    }
    for (const span of document.querySelectorAll(`[${HIDDEN_ATTR}]`)) unwrapSpan(span);
    hiddenMessages.clear();
    hiddenSpans.clear();
    dirtyHidden.clear();
    watched.clear();
    dirtyWatched.clear();
  }

  /**
   * Turns the option on or off. Called by core_bridge with the setting, on every refresh.
   * Only an explicit `false` turns it off: a missing value (the first refresh before the extension answers, or an
   * older stored setting) must not leave the protocol on screen.
   * @param {unknown} value
   */
  function configure(value) {
    const on = value !== false;
    if (on === enabled) return;
    enabled = on;
    if (!enabled) {
      stop();
      unhideAll();
      return;
    }
    start();
    scan();
  }

  WMB.hide = {
    configure,
    scan,
    unhideAll,
    running,
    dropped,
    settled,
    /** core_bridge wires its panel logger here: hide reports results it could not hide (at most one per 8 s). */
    set reporter(fn) { onBlocked = fn; },
  };
  WMB.planHiddenRanges = planHiddenRanges; // pure: the tests exercise them without a page
  WMB.isBridgeMessage = isBridgeMessage;
  WMB.isPureCall = isPureCall;             // pure: the AI's own call, the one message of it that is hidden
  /**
   * The decisions of the DOM path, for `tests/test_hide_dom.mjs` (which drives them on a fake tree): which
   * element a message is, where hiding lands, whether the found text is the whole message, and the plan applied.
   * The page itself only ever calls `WMB.hide`.
   */
  WMB.hideInternals = { findTarget, findInline, hideInline, messageElement, hideMessage, isWholeMessage, applyHidden, noticeHost, addNoticeLine };

  if (typeof document !== 'undefined') {
    // Lines left behind by a previous copy of this script (an extension reload): this instance owns none yet, and
    // a stale `running` line from that copy would never be withdrawn. The scan below recreates the current ones.
    for (const el of document.querySelectorAll?.(`[${NOTICE_MESSAGE_ATTR}]`) ?? []) restoreNotice(el);
    for (const el of document.querySelectorAll?.(`[data-wmb-line], [${CHIP_ATTR}], [${DETAIL_ATTR}], [${NOTICE_ATTR}]`) ?? []) el.remove();
    // Enabled from the start, before the extension has said anything: the protocol must never be on screen just
    // because a state query was slow or failed. The setting can only turn it off afterwards.
    start();
    scan();
    // A hidden tab is throttled; when it comes back, whatever arrived meanwhile is cleaned up at once.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) scan(); });
    if (typeof window !== 'undefined') window.addEventListener('focus', () => scan());
  }
})();
