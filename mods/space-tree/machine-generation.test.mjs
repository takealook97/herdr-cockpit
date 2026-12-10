import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './host.test.mjs';
import * as poll from './poll.js';
import { beginTabDrag } from './drag.js';
import { mergeHuds } from './hub-model.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(exec) {
  let names = ['remote'];
  const Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', {
    ...poll, mergeHuds, Plumbing: class {}, Date, panes: () => [], setShared() {}, exec,
    machines: () => names.map(name => ({ name })), spaces: () => [],
  });
  const tree = new Tree();
  tree.hudInflight = new Map();
  tree.pollFailures = new Map();
  tree.lastSuccess = new Map();
  tree.pollGate = poll.createPollGate();
  tree.hub = { snapshots: new Map(), sync() {} };
  tree.lastModel = {};
  tree.orchStale = true;
  const spawned = [];
  const cx = { sleep: () => new Promise(() => {}), spawn: fn => spawned.push(fn(cx)), notify() {} };
  return { tree, cx, spawned, setNames: next => { names = next; } };
}

test('retiring a machine while the poll gate is held clears its warning and refusal at once', async () => {
  const h = setup((_c, _a, { on }) => Promise.resolve(on ? { code: 3, stdout: '' } : { code: 0, stdout: JSON.stringify({ runs: [], terminals: [] }) }));
  h.tree.refreshOrch(h.cx);
  await Promise.all(h.spawned);
  assert.match(h.tree.staleText(), /remote: exit code 3/);
  assert.match(h.tree.orchError, /remote/);
  const held = h.tree.pollGate.begin();
  assert.ok(held);
  h.setNames([]);
  h.tree.refreshOrch(h.cx);
  assert.doesNotMatch(h.tree.staleText(), /remote/);
  assert.equal(h.tree.orchError, null);
  assert.equal(h.tree.hub.snapshots.has('remote'), false);
  const warned = [];
  const api = { spaces: () => [{ id: 's', tabs: [{ id: 't', index: 1 }] }], panes: () => [], warn: r => warned.push(r) };
  beginTabDrag(h.tree, { id: 't', space: 's' }, h.cx, api);
  h.setNames(['remote']);
  beginTabDrag(h.tree, { id: 't', space: 's' }, h.cx, api);
  for (const reason of warned) assert.doesNotMatch(reason, /remote/);
  h.tree.pollGate.end(held);
});

test('an attempt started before remove and re-add drops its error', async () => {
  let fail;
  const h = setup(() => new Promise((_resolve, reject) => { fail = reject; }));
  const token = h.tree.pollGate.begin();
  h.tree.syncMachines();
  const attempt = h.tree.pollMachine(h.cx, 'remote', token);
  h.setNames([]);
  h.tree.syncMachines();
  h.setNames(['remote']);
  h.tree.syncMachines();
  fail(new Error('old attempt'));
  assert.equal(await attempt, null);
  await settle();
  assert.equal(h.tree.pollFailures.has('remote'), false);
  assert.equal(h.tree.orchError ?? null, null);
  h.tree.pollGate.end(token);
});

test('a re-added machine polls while the old generation exec is still pending', async () => {
  const calls = [];
  const h = setup((_c, _a, { on }) => {
    if (calls.push(on) === 1) return new Promise(() => {});
    return Promise.resolve({ code: 0, stdout: JSON.stringify({ runs: [], terminals: [{ address: 'x' }] }) });
  });
  const token = h.tree.pollGate.begin();
  h.tree.syncMachines();
  const old = h.tree.pollMachine(h.cx, 'remote', token);
  h.setNames([]);
  h.tree.syncMachines();
  h.setNames(['remote']);
  h.tree.syncMachines();
  assert.equal(await h.tree.pollMachine(h.cx, 'remote', token), true);
  assert.equal(calls.length, 2);
  assert.equal(h.tree.hub.snapshots.has('remote'), true);
  void old;
  h.tree.pollGate.end(token);
});

test('the header warning clears at once when the only failed machine retires', async () => {
  const h = setup((_c, _a, { on }) => Promise.resolve(on ? { code: 3, stdout: '' } : { code: 0, stdout: JSON.stringify({ runs: [], terminals: [] }) }));
  h.tree.refreshOrch(h.cx);
  await Promise.all(h.spawned);
  assert.equal(h.tree.orchStale, true);
  const held = h.tree.pollGate.begin();
  h.setNames([]);
  h.tree.refreshOrch(h.cx);
  assert.equal(h.tree.orchStale, false);
  h.tree.pollGate.end(held);
});

test('a batch drops an old generation failure when the machine is removed and re-added', async () => {
  let resolveLocal;
  const h = setup((_c, _a, { on }) => on
    ? Promise.resolve({ code: 3, stdout: '' })
    : new Promise(resolve => { resolveLocal = resolve; }));
  h.tree.orchStale = false;
  h.tree.hub.sync = () => {};
  h.tree.lastModel = {};
  h.tree.refreshOrch(h.cx);
  await settle();
  assert.match(h.tree.staleText(), /remote/);
  h.setNames([]);
  h.tree.refreshOrch(h.cx);
  h.setNames(['remote']);
  h.tree.refreshOrch(h.cx);
  assert.equal(h.tree.staleText(), '');
  resolveLocal({ code: 0, stdout: JSON.stringify({ runs: [], terminals: [] }) });
  await Promise.all(h.spawned);
  assert.equal(h.tree.staleText(), '');
  assert.equal(h.tree.orchStale, false);
});
