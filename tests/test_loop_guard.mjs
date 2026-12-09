/**
 * test_loop_guard.mjs — the repeat policy (call_registry.js › decide) is ONE decision table.
 *
 * These are the contracts real use depends on:
 *   · a read-only call repeats for free (replay), a side-effecting one is NEVER handed the old result;
 *   · a refusal repeats as a refusal (no second dialog, nothing ran);
 *   · a failed call gets exactly one retry inside the window, then it is held;
 *   · a timed-out side effect is never retried; a timed-out read gets one retry;
 *   · a resend of a HELD call is halted at once, and a halt is terminal until a new user turn;
 *   · `max` identical answers still halt a runaway replay loop;
 *   · every hold/halt carries the original request id and the honest time left in the window.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const context = vm.createContext({ console, setTimeout, clearTimeout, Date, Set, Map, WeakMap, JSON });
for (const file of ['constants.js', 'utils.js', 'call_registry.js']) {
  vm.runInContext(read(`content_scripts/${file}`), context);
}
const { WMB } = context;

const MAX = WMB.defaults.repeat.max;
const ok = { status: 'ok', text: 'result 1' };

// ───────────── 1. A fresh call runs; a READ-ONLY success replays inside the window ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: MAX });
  const key = registry.key('terminal', 'terminal_info', {});
  assert.equal(registry.decide(key, { readOnly: true }).action, 'run', 'nothing recorded yet: run');

  registry.record(key, ok, 1, 'req-1');
  const first = registry.decide(key, { readOnly: true });
  assert.equal(first.action, 'replay', 'a read-only tool may be answered from the previous result');
  assert.equal(first.reason, 'read_only');
  assert.equal(first.result, ok, 'with the previous result itself');
  assert.equal(first.originalRequestId, 'req-1', 'and the id of the original request');
  assert.ok(first.retryAfterMs > 55_000, 'the answer says how long the window still has');
}

// ───────────── 2. A SIDE-EFFECTING success is held: never replayed, never re-run ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: MAX });
  const key = registry.key('terminal', 'run_command', { command: 'echo SAME' });
  registry.record(key, ok, 1, 'req-side');
  const decision = registry.decide(key, { readOnly: false });
  assert.equal(decision.action, 'hold', 'the old result must not be passed off as a second run');
  assert.equal(decision.reason, 'side_effect');
  assert.equal(decision.result, ok, 'the policy still knows the previous result (for diagnostics)');
}

// ───────────── 3. A refusal repeats as a refusal, for every permission ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: MAX });
  const key = registry.key('terminal', 'run_command', { command: 'id' });
  registry.record(key, { status: 'rejected' }, 1, 'req-refused');
  const decision = registry.decide(key, { readOnly: false });
  assert.equal(decision.action, 'replay', 'a refusal is replayed without a second dialog');
  assert.equal(decision.reason, 'refusal');
}

// ───────────── 4. A failure: one retry inside the window, then held ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: MAX });
  const key = registry.key('terminal', 'run_command', { command: 'flaky' });
  registry.record(key, { status: 'error' }, 1, 'req-fail-1');
  const retry = registry.decide(key, { readOnly: false });
  assert.equal(retry.action, 'run', 'the first retry after a failure runs');
  assert.equal(retry.reason, 'retry');

  // The retry failed too: answered twice in the window.
  registry.record(key, { status: 'error' }, retry.repeats + 1, 'req-fail-2');
  const held = registry.decide(key, { readOnly: false });
  assert.equal(held.action, 'hold', 'a second failure is not retried again inside the window');
  assert.equal(held.reason, 'repeated_failure');
  assert.equal(held.repeats, 2);
}

// ───────────── 5. A blocked side effect is halted on the first resend ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: 4 });
  const key = registry.key('terminal', 'run_command', { command: 'echo LOOP' });
  registry.record(key, ok, 1);
  const actions = [];
  for (let i = 0; i < 5; i += 1) {
    const decision = registry.decide(key, { readOnly: false });
    actions.push(`${decision.action}:${decision.reason}`);
    registry.bump(key);
  }
  assert.deepEqual(actions, [
    'hold:side_effect', 'halt:ignored_hold', 'halt:halted', 'halt:halted', 'halt:halted',
  ], 'one hold, then the first resend of a blocked call is halted — never another hold to retry from');
}

// ───────────── 5b. The `max` guard still stops a runaway of READ-ONLY replay answers ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: 4 });
  const key = registry.key('terminal', 'terminal_info', {});
  registry.record(key, ok, 1);
  const actions = [];
  for (let i = 0; i < 5; i += 1) {
    const decision = registry.decide(key, { readOnly: true });
    actions.push(`${decision.action}:${decision.reason}`);
    registry.bump(key);
  }
  assert.deepEqual(actions, [
    'replay:read_only', 'replay:read_only', 'replay:read_only', 'halt:loop', 'halt:halted',
  ], 'a read-only call may replay, but `max` answers still stop the loop');
}

// ───────────── 5c. A TIMEOUT is ambiguous: a side effect is never retried, a read gets one retry ─────────────
{
  const side = new WMB.CallRegistry({ windowMs: 60_000, max: 4 });
  const sideKey = side.key('terminal', 'run_command', { command: 'mv a b' });
  side.record(sideKey, { status: 'timeout' }, 1, 'req-timeout');
  const held = side.decide(sideKey, { readOnly: false });
  assert.equal(held.action, 'hold', 'a timed-out side effect is not retried: it may have partially applied');
  assert.equal(held.reason, 'timeout_ambiguous');
  assert.equal(side.decide(sideKey, { readOnly: false }).reason, 'ignored_hold', 'a resend is halted, not retried');

  const read = new WMB.CallRegistry({ windowMs: 60_000, max: 4 });
  const readKey = read.key('terminal', 'terminal_info', {});
  read.record(readKey, { status: 'timeout' }, 1, 'req-read-timeout');
  const retry = read.decide(readKey, { readOnly: true });
  assert.equal(retry.action, 'run', 'a read-only timeout may be retried: it cannot change anything');
  assert.equal(retry.reason, 'retry');
  read.record(readKey, { status: 'timeout' }, retry.repeats + 1, 'req-read-timeout-2');
  assert.equal(read.decide(readKey, { readOnly: true }).action, 'hold', 'after that one retry it is held too');
}

// ───────────── 5d. A halt is terminal for the turn: the window does not reopen it ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 40, max: 4 });
  const key = registry.key('terminal', 'run_command', { command: 'rm -rf build' });
  registry.record(key, ok, 1, 'req-halt');
  assert.equal(registry.decide(key).action, 'hold');
  assert.equal(registry.decide(key).action, 'halt', 'a blocked call resent is halted');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(registry.decide(key).action, 'halt', 'even after the window, the halt stands');
  assert.equal(registry.decide(key).reason, 'halted', 'with the terminal reason');
  registry.clear(); // a real user turn (or a permission change)
  assert.equal(registry.decide(key).action, 'run', 'only a new user turn reopens the call');
}

// ───────────── 5e. The pre-batch snapshot separates a sibling halt from an earlier terminal call ─────────────
// Four identical calls in ONE message must all four get an answer; a call halted in an EARLIER message must
// not be answered again. The controller snapshots the halted keys before the batch to tell the two apart.
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: 4 });
  const key = registry.key('terminal', 'run_command', { command: 'echo BATCH' });
  registry.record(key, ok, 1, 'req-batch');
  const atStart = registry.snapshotHalted();
  assert.equal(atStart.has(key), false, 'nothing is terminal when the batch starts');
  assert.equal(registry.decide(key).action, 'hold', 'call 2 holds');
  assert.equal(registry.decide(key).action, 'halt', 'call 3 halts inside the batch');
  assert.equal(atStart.has(key), false, 'a sibling halt does NOT retroactively enter the pre-batch snapshot');
  assert.equal(registry.snapshotHalted().has(key), true, 'the NEXT message sees the call as terminal');
  registry.clear();
  assert.equal(registry.snapshotHalted().size, 0, 'a new user turn clears the terminal set');
}

// ───────────── 6. The window starts at the last RUN and never slides on an answer ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 200, max: MAX });
  const key = registry.key('terminal', 'terminal_info', { n: 1 });
  registry.record(key, ok, 1);
  const first = registry.decide(key, { readOnly: true });
  registry.bump(key);
  await new Promise((resolve) => setTimeout(resolve, 120));
  const later = registry.decide(key, { readOnly: true });
  assert.ok(later.retryAfterMs < first.retryAfterMs, 'the time left decreases with real time');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(registry.decide(key, { readOnly: true }).action, 'run', 'after the window, the identical call runs fresh');
  assert.equal(registry.repeats(key), 0, 'and the expired entry is gone');
}

// ───────────── 7. The original request id survives the retry record ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: MAX });
  const key = registry.key('terminal', 'run_command', { command: 'y' });
  registry.record(key, { status: 'error' }, 1, 'req-original');
  registry.record(key, { status: 'error' }, 2, 'req-retry');
  assert.equal(registry.decide(key).originalRequestId, 'req-original', 'retries do not hide which request started it');
}

// ───────────── 8. A changed call (or reordered keys) keeps its identity rules ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: MAX });
  const key = registry.key('terminal', 'run_command', { a: 1, b: { y: 2, x: 3 } });
  registry.record(key, ok, 1);
  assert.equal(registry.decide(registry.key('terminal', 'run_command', { A: 1, b: { y: 2, x: 3 } })).action, 'run', 'a changed argument is a different call');
  assert.equal(registry.decide(registry.key('terminal', 'run_command', { b: { x: 3, y: 2 }, a: 1 })).action, 'hold', 'reordered keys are the same call');
  assert.equal(registry.decide(registry.key('terminal', 'terminal_info', { a: 1, b: { y: 2, x: 3 } })).action, 'run', 'a different tool is a different call');
}

// ───────────── 9. Clear (a real user send / a permission change) forgets everything ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: MAX });
  const key = registry.key('terminal', 'run_command', { command: 'z' });
  registry.record(key, ok, 1);
  assert.equal(registry.decide(key).action, 'hold');
  registry.clear();
  assert.equal(registry.decide(key).action, 'run', 'after a real user turn the identical call may run again');
  assert.equal(registry.size, 0);
}

// ───────────── 10. Memory stays bounded even when every entry is a hold ─────────────
{
  const registry = new WMB.CallRegistry({ windowMs: 60_000, max: MAX });
  for (let i = 0; i < 60; i += 1) registry.record(registry.key('terminal', 'run_command', { n: i }), ok, 1);
  assert.equal(registry.size, 50, 'the cache never grows past its cap');
}

console.log('✔ test_loop_guard: the repeat policy (replay / hold / retry / halt) is deterministic and honest');
