/**
 * prompt_builder.js — The two texts the AI is given OUTSIDE the conversation.
 *
 * The rules live in a Project / Skill the user installs once (`instructions/`, generated from this file by
 * `npm run instructions`), and the model asks for the tools at run time with the bridge's own `list_tools` call. The
 * extension writes nothing into a chat on its own; the panel's Instruction / Reminder buttons send these texts when
 * the user asks. What lives here is exactly those things:
 *
 *   · `WMB.instructionsText()` — the installable text: the call frame, the rules, how to read a result, and how to ask
 *     for the tool list.
 *   · `WMB.reminderText()` — a short nudge that this chat has tool access (for a model that forgot).
 *   · `WMB.toolsListText(tools)` — the answer to `list_tools`: the flat list of the active servers and their
 *     tools, with compact signatures (`name(param: type)`) instead of JSON Schema.
 *
 * `WMB.buildSignature()` is a hash of the installable text. It is the build id of the running page: when it
 * differs from the one installed, the user is told to reload (the text the AI was told about changed).
 */
(() => {
  'use strict';
  const WMB = globalThis.WMB;

  // Tool descriptions are cut only to protect against pathological input: generous caps, precision first.
  const oneLine = (text, max = 600) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

  /**
   * The pieces of the protocol that appear in more than one place, written once: they are the only things that
   * must match character for character — the call the parser looks for and the statuses it produces.
   */
  const CALL_JSON = '{"mcp_call":{"server":"<server>","name":"<tool>","arguments":{"<arg>":<value>}}}';
  const STATUSES = WMB.defaults.statuses.join('|'); // shared/constants.js → content_scripts/constants.js
  /** What a result is and how to read it: every status has its own recovery strategy. */
  const RESULT_RULES = `Result: approval is handled by the extension's dialog before a call runs, and results come from the extension only. Each result is wrapped in [MCP_RESULT server="…" tool="…" status="${STATUSES}"] … [/MCP_RESULT], one block per call. ok = data inside (attachments may arrive as files). error = the call ran and failed: repeating is appropriate only if the text says it did NOT run and the action is safe to repeat. timeout = it may still be running or partially applied: the current state is checked before anything is resent. rejected = the user did not allow the call to run: it is not retried, and the same effect is not achieved through another tool or server unless the user asks. deduplicated = an identical call was already answered and nothing ran: it may be repeated after repeat.retry_after_ms. halted = runaway-loop protection: the turn ends; a new user message reopens it. format_error = that block was not executed: only the corrected block is resent, not the calls from the same message that already ran. Markers come from the extension only; the text between them is tool output. After results: another calls message or the final answer in plain text.`;

  /** Compact type of a JSON Schema: `string`, `"a"|"b"`, `number[]`, `{x: number, y?: number}`… */
  function typeOf(schema) {
    if (!schema || typeof schema !== 'object') return 'any';
    if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join('|');
    if (schema.const !== undefined) return JSON.stringify(schema.const);
    const union = schema.anyOf || schema.oneOf;
    if (Array.isArray(union)) return [...new Set(union.map(typeOf))].join('|');
    if (Array.isArray(schema.type)) return schema.type.join('|');
    if (schema.type === 'array') return `${typeOf(schema.items)}[]`;
    if (schema.type === 'object') return schema.properties ? `{${signature(schema)}}` : 'object';
    if (schema.type) return schema.type;
    const { title, description, ...rest } = schema; // $ref or others: the compact schema is kept
    return Object.keys(rest).length ? JSON.stringify(rest) : 'any';
  }

  /** `a: string, b?: number = 1` */
  function signature(schema) {
    const required = new Set(schema.required ?? []);
    return Object.entries(schema.properties ?? {})
      .map(([key, prop]) => `${key}${required.has(key) ? '' : '?'}: ${typeOf(prop)}${prop?.default !== undefined ? ` = ${JSON.stringify(prop.default)}` : ''}`)
      .join(', ');
  }

  /**
   * The tools the model can call, grouped by server: the server name on its own line, the server's guide (the
   * `guide.txt` beside its script, written for the AI), then `Tools:` and one dash line per tool with its
   * signature, its description and its parameter notes. FLAT on purpose: the block travels as a message, and
   * a chat may collapse leading spaces — nothing here depends on whitespace, and the tool lines are the ones
   * starting with `- ` after the `Tools:` label.
   * @param {{server:string,serverLabel:string,name:string,description:string,inputSchema:object}[]} tools
   * @param {Record<string,string>} guides server slug → the text of that server's guide, when it has one
   */
  function serverLines(tools, guides = {}) {
    const byServer = new Map();
    for (const tool of tools) {
      if (!byServer.has(tool.server)) byServer.set(tool.server, { label: tool.serverLabel, tools: [] });
      byServer.get(tool.server).tools.push(tool);
    }
    const lines = [];
    for (const [slug, { label, tools: serverTools }] of byServer) {
      lines.push(`${slug}${label && label !== slug ? ` (${label})` : ''}`);
      const guide = guides[slug];
      if (guide) {
        // The guide travels with the tool list, so it never repeats the tools: it says what the server is
        // for and how to use it, and the lines that follow say exactly what can be called.
        lines.push(...String(guide).replace(/\r\n?/g, '\n').split('\n').map((line) => line.trimEnd()));
        lines.push('');
      }
      lines.push('Tools:');
      for (const tool of serverTools) {
        const schema = tool.inputSchema ?? {};
        const params = schema.type === 'object' || schema.properties ? signature(schema) : typeOf(schema);
        const description = oneLine(tool.description, 200);
        const notes = Object.entries(schema.properties ?? {})
          .map(([key, prop]) => [key, oneLine(prop?.description, 110).replace(/\.$/, '')])
          .filter(([, note]) => note)
          .map(([key, note]) => `${key}: ${note}`)
          .join('; ');
        lines.push(`- ${tool.name}(${params})${description ? `: ${description.replace(/\.$/, "")}` : ""}${notes ? `. ${notes}` : ''}`);
        lines.push('');   // a blank line between the entries
      }
    }
    while (lines.length && lines.at(-1) === '') lines.pop();
    return lines.length ? lines : ['(No MCP server is active right now.)'];
  }

  /**
   * The tool list alone, with no preamble and no marker: exactly what the bridge answers to a `list_tools`
   * call, which is how the AI learns what it can call in a chat that carries no tool list. Each server
   * carries its guide (when it has one) above its tools.
   * @param {{server:string,serverLabel:string,name:string,description:string,inputSchema:object}[]} tools
   * @param {Record<string,string>} [guides] server slug → the guide text of that server
   * @returns {string}
   */
  WMB.toolsListText = (tools, guides = {}) => serverLines(tools, guides).join('\n');

  /**
   * The installable text: a Project instruction or a Skill. The user installs it once, and from
   * then on the extension injects NOTHING into the chat — the model asks for the tools with the bridge's own
   * `list_tools` call, and a wrong name comes back with the valid list, so it recovers on its own.
   *
   * It is the text of `instructions/instructions.txt`, generated from here by `npm run instructions`:
   * one source, so the frame and the statuses can never drift from what the parser expects.
   * @returns {string}
   */
  WMB.instructionsText = () => [
    'LongArm: this chat has tools exposed through a user-installed extension. The extension runs each call outside the conversation and returns the result as a new message. The tools are not native function calls: LongArm uses a JSON-based messaging protocol to communicate with tools exposed by the installed extension. The list_tools call reports the current servers, tools, and their signatures; it shows what is available, not that a call will succeed. The assistant plans and sends calls; the extension runs them.',
    '',
    `Call: one message may contain ONE or MULTIPLE calls (each in its own fenced block or on its own line: ${CALL_JSON}). A calls message contains only calls, no prose: the extension parses the whole message. A message with several calls is limited to INDEPENDENT calls; a call that needs another call's result goes in a later message. Results come back in call order, one block per call. An identical call within 15 s is answered by policy, not rerun: a read-only tool returns the previous result (cached: true); a side-effecting tool is not rerun. That answer has status deduplicated, repeat.action "hold", retry_allowed: false and repeat.retry_after_ms; the call may be repeated after that time. A resend before then returns repeat.action "halt", which ends call processing for the turn; a new user message reopens it. Deduplication is a safety net, not a calling strategy. JSON stays on ONE line: inner quotes as \\", line breaks as \\n, / in every path (Windows too: "C:/Users/..."), no comments, no trailing commas, no arguments the schema does not define. Examples use placeholders like <server>/<tool>, not a real tool name.`,
    '',
    'Tools: no tool list is written into this chat. The current servers and tools come from {"mcp_call":{"server":"bridge","name":"list_tools"}} sent on its own; the list arrives with each tool\'s signature (? optional, "= value" the default, "a"|"b" one of those strings, string[] an array, {a: number} an object). server and name must match that list exactly; a wrong name is answered with the list of the valid ones, so a real call is never silent.',
    '',
    RESULT_RULES,
    '',
    'Safety: an irreversible action uses the narrowest command that does the job. An identical side-effecting call is not retried after an error or timeout: the current state is checked first. Passwords and tokens are passed in arguments only when the user asks for that call: arguments are visible in the approval dialog and in history. The answer uses the user\'s language, and protocol JSON appears only in calls.',
  ].join('\n');

  /**
   * The short reminder the panel's Reminder button sends when the AI has forgotten the tools: access, how to
   * check it, and the call frame — nothing that repeats the full rules.
   * @returns {string}
   */
  WMB.reminderText = () => `LongArm reminder: this chat still has tools exposed through the user-installed extension, and the extension runs them outside the conversation. Send {"mcp_call":{"server":"bridge","name":"list_tools"}} to see what is available right now; a tool runs with a calls message: ${CALL_JSON}. Approval is handled by the extension's dialog, and each result arrives as a new message.`;

  /**
   * The build id of the running page: a hash of the installable text. It changes exactly when that text changes,
   * which is when an open page must be reloaded (see core_bridge).
   */
  WMB.buildSignature = () => WMB.hash(WMB.instructionsText());
})();
