import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { workerIndex, freshPanes, indexSignature, validOrchPayload } from './orch.js';
const code = readFileSync(new URL('./main.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace('export default ', '');

function harness(outcomes) {
  const calls = [], notices = [], store = new Map();
  const timers = [];
  const cx = { notify() {}, spawn() {}, timer: { every(ms, fn) { timers.push({ ms, fn }); } } };
  const run = async (name, args) => {
    calls.push({ name, args });
    const outcome = outcomes(calls.length);
    if (outcome === 'fail') throw new Error('pin refused');
  };
  const localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  const Agents = new Function('View', 'workerIndex', 'freshPanes', 'indexSignature', 'validOrchPayload', 'shared', 'exec', 'run', 'notify', 'props', 'localStorage',
    `${code}; return Agents;`)(class {}, workerIndex, freshPanes, indexSignature, validOrchPayload, () => null, async () => ({ code: 0, stdout: '{}' }), run, (n) => notices.push(n), () => null, localStorage);
  store.set('pins', JSON.stringify(['t1']));
  const view = new Agents();
  view.init({}, cx);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { view, calls, notices, store, timers, settle };
}
const live = (labels = {}) => [{ address: 't1', state: 'live', labels }];

const tickOf = (h) => h.timers.find((t) => t.ms === 5000).fn;
const tick = (h) => tickOf(h)({ notify() {}, spawn() {} });

test('a pin that fails once is retried only after the timer fires, then succeeds', async () => {
  const h = harness((n) => (n === 1 ? 'fail' : 'ok'));
  h.view.migratePins(live()); await h.settle();
  assert.equal(h.calls.length, 1);
  h.view.migratePins(live()); await h.settle();
  assert.equal(h.calls.length, 1);
  tick(h);
  h.view.migratePins(live()); await h.settle();
  assert.equal(h.calls.length, 2);
  assert.equal(h.notices.length, 0);
  tick(h);
  h.view.migratePins(live()); await h.settle();
  assert.equal(h.calls.length, 2);
});

test('a pin that always fails is attempted five times through timer ticks and notifies once', async () => {
  const h = harness(() => 'fail');
  for (let i = 0; i < 12; i++) { h.view.migratePins(live()); await h.settle(); h.view.migratePins(live()); await h.settle(); tick(h); }
  assert.equal(h.calls.length, 5);
  assert.equal(h.notices.length, 1);
  assert.deepEqual(JSON.parse(h.store.get('pins')), ['t1']);
});

test('an in-flight pin is not started twice, and a successful one is not repeated', async () => {
  const h = harness(() => 'ok');
  h.view.migratePins(live()); h.view.migratePins(live());
  assert.equal(h.calls.length, 1);
  await h.settle();
  h.view.migratePins(live()); await h.settle();
  assert.equal(h.calls.length, 1);
  h.view.migratePins(live({ 'herdr.pinned': '1' }));
  assert.equal(h.store.has('pins'), false);
});

test('the poll timer re-renders so a failed pin is retried', async () => {
  const h = harness(() => 'fail');
  let notified = 0;
  h.view.migratePins(live()); await h.settle();
  tickOf(h)({ notify() { notified++; }, spawn() {} });
  assert.equal(notified, 1);
  tickOf(h)({ notify() { notified++; }, spawn() {} });
  assert.equal(notified, 1);
});
