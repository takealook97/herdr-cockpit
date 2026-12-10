import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { workerIndex, freshPanes, indexSignature, validOrchPayload } from './orch.js';
const code = readFileSync(new URL('./main.js', import.meta.url), 'utf8').replace(/^import .*;\n/gm, '').replace('export default ', '');
function harness(response = { code: 0, stdout: JSON.stringify({ runs: [], terminals: [] }) }) {
  let data;
  let calls = 0, notifications = 0;
  let current = response;
  let held = null;
  const tasks = [];
  const cx = { notify() { notifications++; }, spawn(fn) { tasks.push(fn(cx)); } };
  const Agents = new Function('View', 'workerIndex', 'freshPanes', 'indexSignature', 'validOrchPayload', 'shared', 'exec', `${code}; return Agents;`)(class {}, workerIndex, freshPanes, indexSignature, validOrchPayload, () => data, async () => { calls++; const result = current; if (held) await held; if (result instanceof Error) throw result; return result; });
  const view = new Agents();
  return { view, cx, set(value) { data = value; }, respond(value) { current = value; }, hold() { let release; held = new Promise((r) => { release = r; }); return () => { held = null; release(); }; }, get calls() { return calls; }, get notifications() { return notifications; }, async flush() { await Promise.all(tasks.splice(0)); } };
}
test('fresh shared panes avoid exec, and timestamp-only changes avoid redraw', async () => {
  const h = harness();
  h.set({ at: new Date().toISOString(), runs: [], terminals: [{ address: 't1', labels: { 'hub.observer': 't2' } }] });
  h.view.loadOrch(h.cx);
  assert.equal(h.calls, 0);
  assert.equal(h.notifications, 1);
  h.set({ at: new Date().toISOString(), runs: [], terminals: [{ address: 't1', labels: { 'hub.observer': 't2' } }] });
  h.view.loadOrch(h.cx);
  assert.equal(h.notifications, 1);
  h.set({ at: new Date().toISOString(), runs: [], terminals: [] });
  h.view.loadOrch(h.cx);
  assert.equal(h.notifications, 2);
});
test('missing and stale shared data poll once while a request is in flight', async () => {
  const h = harness();
  h.view.loadOrch(h.cx); h.view.loadOrch(h.cx);
  await h.flush();
  assert.equal(h.calls, 1);
  h.set({ at: new Date(Date.now() - 10001).toISOString(), runs: [] });
  h.view.loadOrch(h.cx); await h.flush();
  assert.equal(h.calls, 2);
  assert.equal(h.notifications, 1);
});
test('invalid and future timestamps cannot suppress fallback polling', () => {
  for (const at of [undefined, 'invalid', Date.now() + 100000]) assert.equal(freshPanes({ at }), null);
});

const good = { runs: [{ head_terminal: 'head', workers: [{ terminal: 'worker', status: 'prompted' }] }], terminals: [{ address: 'observer', labels: { 'hub.observer': 'head' } }] };
const invalid = [null, [], {}, 'text', { runs: [] }, { terminals: [] },
  { runs: {}, terminals: [] }, { runs: [], terminals: {} },
  { error: 'cannot list terminals', runs: [], terminals: [] },
  { error: null, runs: [], terminals: [] }];
test('helper error JSON and malformed responses retain the complete last good index on both paths', async () => {
  for (const data of invalid) for (const cached of [true, false]) {
    const h = harness({ code: 0, stdout: JSON.stringify(data) });
    h.view.applyOrch(good, h.cx); const previous = h.view.orch;
    h.set(cached && data && typeof data === 'object' ? { ...data, at: new Date().toISOString() } : null);
    h.view.loadOrch(h.cx); await h.flush();
    assert.equal(h.view.orch, previous, JSON.stringify({ data, cached }));
    assert.equal(h.view.orch.workers.size, 1); assert.equal(h.view.orch.heads.size, 1); assert.equal(h.view.orch.observers.size, 1);
    assert.equal(h.notifications, 1);
  }
});
test('nonzero exits and invalid JSON retain the index and release the polling flag', async () => {
  for (const response of [{ code: 1, stdout: JSON.stringify({ runs: [], terminals: [] }) }, { code: 0, stdout: 'not json' }]) {
    const h = harness(response); h.view.applyOrch(good, h.cx); const previous = h.view.orch;
    h.view.loadOrch(h.cx); await h.flush(); assert.equal(h.view.orch, previous); assert.equal(h.view.orchLoading, false);
  }
});
test('empty well-formed success replaces the index on both paths', async () => {
  for (const cached of [true, false]) {
    const h = harness(); h.view.applyOrch(good, h.cx);
    if (cached) h.set({ at: new Date().toISOString(), runs: [], terminals: [] });
    h.view.loadOrch(h.cx); await h.flush();
    assert.equal(h.view.orch.workers.size, 0); assert.equal(h.view.orch.heads.size, 0); assert.equal(h.view.orch.observers.size, 0);
    assert.equal(h.notifications, 2); assert.equal(h.calls, cached ? 0 : 1);
  }
});

test('a failed poll keeps the index, records orchError, and a later success clears it', async () => {
  for (const failure of [{ code: 1, stdout: '' }, { code: 0, stdout: 'not json' }, new Error('spawn failed')]) {
    const h = harness({ code: 0, stdout: JSON.stringify(good) });
    h.view.loadOrch(h.cx); await h.flush();
    const previous = h.view.orch;
    assert.equal(h.view.orchError, null);
    h.respond(failure);
    h.view.loadOrch(h.cx); await h.flush();
    assert.equal(h.view.orch, previous);
    assert.equal(typeof h.view.orchError.message, 'string'); assert.ok(h.view.orchError.message.length > 0);
    assert.equal(typeof h.view.orchError.at, 'number');
    h.respond({ code: 0, stdout: JSON.stringify({ runs: [], terminals: [] }) });
    h.view.loadOrch(h.cx); await h.flush();
    assert.equal(h.view.orchError, null);
    assert.equal(h.view.orch.workers.size, 0);
    assert.equal(h.calls, 3);
  }
});
test('a malformed helper reply is a failure too', async () => {
  const h = harness({ code: 0, stdout: JSON.stringify({ error: 'cannot list terminals', runs: [], terminals: [] }) });
  h.view.loadOrch(h.cx); await h.flush();
  assert.match(h.view.orchError.message, /cannot list terminals|invalid/);
});
test('a fresh shared snapshot clears orchError and starts no exec', async () => {
  const h = harness({ code: 1, stdout: '' });
  h.view.loadOrch(h.cx); await h.flush();
  assert.ok(h.view.orchError);
  h.set({ at: Date.now(), ...good });
  h.view.loadOrch(h.cx);
  assert.equal(h.calls, 1);
  assert.equal(h.view.orchError, null);
  assert.equal(h.view.orch.workers.size, 1);
});

test('a fresh shared value with an invalid payload falls back to the own poll and keeps orchError', async () => {
  const h = harness({ code: 1, stdout: '' });
  h.set({ at: Date.now(), runs: [], terminals: [] });
  h.view.loadOrch(h.cx); h.view.orchError = { message: 'old', at: 1 };
  h.set({ at: Date.now(), runs: [], terminals: 'x' });
  h.view.loadOrch(h.cx); await h.flush();
  assert.equal(h.calls, 1);
  assert.ok(h.view.orchError);
  assert.match(h.view.orchError.message, /code 1/);
});

test('rows that fail validation keep the previous index and record orchError on both paths', async () => {
  const rows = [{ runs: [null], terminals: [null] }, { runs: [{ workers: [null] }], terminals: [] }, { runs: [], terminals: [{ address: 5 }] }, { runs: [{}], terminals: [] }, { runs: [{ head_terminal: 'head', workers: [{ terminal: 42, status: 'prompted' }] }], terminals: [] }];
  for (const data of rows) {
    const h = harness({ code: 0, stdout: JSON.stringify(data) });
    h.view.applyOrch(good, h.cx); const previous = h.view.orch;
    h.set({ at: Date.now(), ...data });
    h.view.loadOrch(h.cx); await h.flush();
    assert.equal(h.view.orch, previous, JSON.stringify(data));
    assert.equal(h.view.orch.workers.size, 1);
    assert.equal(h.calls, 1);
    assert.match(h.view.orchError.message, /invalid/);
  }
});

test('an older own poll cannot overwrite or fail after a newer shared snapshot', async () => {
  for (const late of [{ code: 0, stdout: JSON.stringify({ runs: [], terminals: [] }) }, { code: 1, stdout: '' }]) {
    const h = harness(late);
    const release = h.hold();
    h.view.loadOrch(h.cx);
    h.set({ at: Date.now(), ...good });
    h.view.loadOrch(h.cx);
    assert.equal(h.view.orch.workers.size, 1);
    release(); await h.flush();
    assert.equal(h.view.orch.workers.size, 1);
    assert.equal(h.view.orchError, null);
    assert.equal(h.view.orchLoading, false);
  }
});
