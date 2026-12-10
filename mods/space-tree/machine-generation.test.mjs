import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './host.test.mjs';
import * as poll from './poll.js';
import { beginTabDrag, dropTab } from './drag.js';
import { mergeHuds, hudDataProblem, snapshotProblem } from './hub-model.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(exec) {
  let names = ['remote'];
  const Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', {
    ...poll, mergeHuds, hudDataProblem, snapshotProblem, Plumbing: class {}, Date, panes: () => [], setShared() {}, exec,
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

test('a recovered machine applies its HUD result before lifting stale, so a drop refuses its worker', async () => {
  const hud = { runs: [{ workers: [{ terminal: 't1' }] }], terminals: [] };
  const h = setup(() => Promise.resolve({ code: 0, stdout: JSON.stringify(hud) }));
  h.tree.orchLoaded = true;
  h.tree.orch = { runs: [], terminals: [] };
  h.tree.pollFailures.set('remote', 'offline');
  h.tree.updateStale();
  const token = h.tree.pollGate.begin();
  h.tree.syncMachines();
  assert.equal(await h.tree.pollMachine(h.cx, 'remote', token), true);
  assert.equal(h.tree.orchStale, false);
  const warned = [], ran = [];
  const spaces = [{ id: 'remote/a', machine: 'remote', tabs: [{ id: 'tab', index: 1 }] }, { id: 'remote/b', machine: 'remote', tabs: [] }];
  const api = { spaces: () => spaces, panes: () => [{ tab: 'tab', terminal: 'remote/t1' }], warn: r => warned.push(r), run: (...a) => ran.push(a) };
  beginTabDrag(h.tree, { id: 'tab', space: 'remote/a' }, h.cx, api);
  dropTab(h.tree, { kind: 'space', id: 'remote/b' }, { ...h.cx, timer: { after() {} } }, api);
  assert.deepEqual(ran, []);
  assert.match(warned.join('\n'), /Workers are running in this tab/);
  h.tree.pollGate.end(token);
});

test('a fresh view defines both stale flags as false before the first poll completes', () => {
  const shared = {};
  const Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', {
    ...poll, mergeHuds, hudDataProblem, snapshotProblem, Date, panes: () => [], exec: () => new Promise(() => {}),
    setShared: (k, v) => { shared[k] = v; }, machines: () => [], spaces: () => [], props: () => ({}),
    initRename() {}, createPollGate: poll.createPollGate, Plumbing: class { init() {} }, Hub: class { init() {} }, nextCommand: () => new Promise(() => {}),
  });
  const tree = new Tree();
  const cx = { focus_handle: () => ({ focus() {} }), spawn() {}, notify() {}, timer: { every() {} } };
  tree.init({}, cx);
  assert.equal(tree.orchStale, false);
  assert.equal(shared['hub.stale'], false);
  assert.equal(tree.orchLoaded, false);
});

function crossDrop(tree, cx) {
  const warned = [], ran = [];
  const spaces = [{ id: 'remote/a', machine: 'remote', tabs: [{ id: 'tab', index: 1 }] }, { id: 'remote/b', machine: 'remote', tabs: [] }];
  const api = { spaces: () => spaces, panes: () => [{ tab: 'tab', terminal: 'remote/t9' }], warn: r => warned.push(r), run: (...a) => ran.push(a) };
  beginTabDrag(tree, { id: 'tab', space: 'remote/a' }, cx, api);
  dropTab(tree, { kind: 'space', id: 'remote/b' }, { ...cx, timer: { after() {} } }, api);
  return { warned, ran };
}

function healthy(h) {
  h.tree.orchLoaded = true;
  h.tree.orch = { runs: [], terminals: [] };
  h.tree.pollFailures.clear();
  h.tree.hub.snapshots.set('remote', {});
  h.tree.updateStale();
}

test('a machine list failure marks the display stale but still lets a tab move', () => {
  const h = setup(() => new Promise(() => {}));
  healthy(h);
  h.tree.machinesError = 'exit code 1'; h.tree.updateStale();
  assert.equal(h.tree.orchStale, true);
  assert.equal(h.tree.orchStale, h.tree.staleText() !== '');
  const { warned, ran } = crossDrop(h.tree, h.cx);
  assert.deepEqual(warned, []);
  assert.ok(ran.length > 0);
  h.tree.machinesError = null; h.tree.updateStale();
  assert.equal(h.tree.orchStale, false);
  assert.equal(h.tree.staleText(), '');
});

test('a HUD failure plus a machine list failure refuses moves with the HUD error', () => {
  const h = setup(() => new Promise(() => {}));
  healthy(h);
  h.tree.machinesError = 'exit code 1'; h.tree.updateStale();
  h.tree.recordFailure('remote', 'offline');
  assert.equal(h.tree.orchStale, true);
  const { warned, ran } = crossDrop(h.tree, h.cx);
  assert.deepEqual(ran, []);
  assert.match(warned.join('\n'), /orch status unavailable: .*offline/);
  h.tree.machinesError = null; h.tree.updateStale();
  assert.equal(h.tree.orchStale, true);
});
