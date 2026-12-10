import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './host.test.mjs';
import * as poll from './poll.js';
import { beginTabDrag } from './drag.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(exec) {
  let names = ['remote'];
  const Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', {
    ...poll, Plumbing: class {}, Date, panes: () => [], setShared() {}, exec,
    machines: () => names.map(name => ({ name })), spaces: () => [],
  });
  const tree = new Tree();
  tree.hudInflight = new Map();
  tree.pollFailures = new Map();
  tree.lastSuccess = new Map();
  tree.pollGate = poll.createPollGate();
  tree.hub = { snapshots: new Map() };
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
