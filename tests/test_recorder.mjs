// Tests for the debug recorder (content_scripts/recorder.js): it samples the conversation STRUCTURE while it
// records, notes the moments the extension's own nodes appear, and never carries message text.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const dom = new JSDOM(`<!doctype html><html><body><main>
  <div data-testid="thread">
    <article data-turn="user"><div data-message-author-role="user"><p>check the machine</p></div></article>
    <article data-turn="assistant"><div data-message-author-role="assistant" data-is-streaming="false">
      <h5 class="sr-only">assistant said:</h5><div class="markdown"><p>a private answer</p></div>
    </div></article>
  </div>
</main></body></html>`, { url: 'https://chatgpt.com/c/1', runScripts: 'outside-only' });
for (const file of ['content_scripts/constants.js', 'content_scripts/utils.js', 'content_scripts/recorder.js']) {
  dom.window.eval(read(file));
}
const w = dom.window;
const doc = w.document;
const batches = [];
w.WMB.bg = async (message) => { batches.push(structuredClone(message)); };
const events = () => batches.flatMap((batch) => batch.events ?? []);
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// 1) Turning the switch on starts recording with a start event and a first scene of the conversation tail.
w.WMB.recorder.configure(true);
assert.equal(w.WMB.recorder.recording, true, 'the switch starts it');
w.WMB.recorder.flush();
await settle();
assert.ok(events().some((event) => event.what === 'start'), 'a recording opens with a start event');
const sample = events().find((event) => event.kind === 'sample');
assert.ok(sample, 'a scene is sampled');
assert.equal(sample.scene.url, 'https://chatgpt.com/c/1', 'the scene names the page');
assert.equal(sample.scene.streaming, null, 'no adapter in this test: streaming is unknown, not guessed');
assert.ok(sample.scene.turns.length >= 2, 'the turns are in the scene');
assert.ok(JSON.stringify(sample.scene.turns).includes('role=assistant'), 'the structure is recorded (markers, not text)');
assert.ok(!JSON.stringify(batches).includes('a private answer'), 'message text is never recorded');

// 2) One of our own nodes appearing is recorded with where it sits — the heart of a placement bug.
const chip = doc.createElement('div');
chip.setAttribute('data-wmb-chip', '1');
chip.textContent = 'MCP terminal › run_command';
doc.querySelector('.markdown').append(chip);
await settle();
w.WMB.recorder.flush();
await settle();
assert.ok(events().some((event) => event.what === 'wmb-added' && String(event.at).includes('data-wmb-chip')),
  'the moment a chip appears is recorded with its element description');

// 3) Turning it off stops the sampling: the only line after the switch is the stop itself.
w.WMB.recorder.configure(false);
assert.equal(w.WMB.recorder.recording, false, 'the switch stops it');
w.WMB.recorder.flush();
await settle();
const samplesAtStop = events().filter((event) => event.kind === 'sample').length;
assert.ok(events().some((event) => event.what === 'stop'), 'the recording closes with a stop event');
w.WMB.recorder.sampleNow();
w.WMB.recorder.flush();
await settle();
assert.equal(events().filter((event) => event.kind === 'sample').length, samplesAtStop, 'nothing is sampled after the switch is off');

console.log('✔ test_recorder: samples, own-node events, and the no-text rule all hold');
process.exit(0);
