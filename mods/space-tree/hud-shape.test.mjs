import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './host.test.mjs';
import * as poll from './poll.js';
import { mergeHuds, hudDataProblem } from './hub-model.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(exec) {
  const Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', {
    ...poll, mergeHuds, hudDataProblem, Plumbing: class {}, Date, panes: () => [], setShared() {}, exec,
    machines: () => [{ name: 'remote' }], spaces: () => [],
  });
  const tree = new Tree();
  tree.hudInflight = new Map();
  tree.pollFailures = new Map();
  tree.lastSuccess = new Map();
  tree.pollGate = poll.createPollGate();
  tree.hub = { snapshots: new Map(), sync() {} };
  tree.lastModel = {};
  const spawned = [];
  const cx = { sleep: () => new Promise(() => {}), spawn: fn => spawned.push(fn(cx)), notify() {} };
  return { tree, cx, spawned };
}

const good = (worker) => JSON.stringify({ runs: [{ workers: [{ terminal: worker }] }], terminals: [] });

test('a malformed remote hud fails only that machine and keeps its last valid snapshot', async () => {
  let bad = false;
  const h = setup((_c, _a, { on }) => Promise.resolve({ code: 0,
    stdout: on && bad ? JSON.stringify({ runs: [{ workers: {} }], terminals: [] }) : good(on ? 'r1' : 'l1') }));
  h.tree.refreshOrch(h.cx);
  await Promise.all(h.spawned);
  const before = h.tree.hub.snapshots.get('remote');
  assert.ok(before);
  bad = true;
  h.spawned.length = 0;
  h.tree.refreshOrch(h.cx);
  await Promise.all(h.spawned);
  await settle();
  assert.match(h.tree.pollFailures.get('remote') ?? '', /^bad hud data: /);
  assert.equal([...h.tree.pollFailures.keys()].length, 1);
  assert.equal(h.tree.hub.snapshots.get('remote'), before);
  const workers = h.tree.orch.runs.flatMap(r => r.workers.map(w => w.terminal));
  assert.ok(workers.includes('l1'));
  assert.ok(workers.includes('remote/r1'));
});

test('hudDataProblem names the malformed part', () => {
  assert.equal(hudDataProblem({ runs: [], terminals: [] }), null);
  assert.equal(hudDataProblem({ runs: [{}], terminals: [] }), null);
  assert.match(hudDataProblem({ runs: [{ workers: {} }], terminals: [] }), /workers/);
  assert.match(hudDataProblem({ runs: [{ workers: [{ terminal: 1 }] }], terminals: [] }), /terminal/);
  assert.match(hudDataProblem({ runs: [null], terminals: [] }), /run/);
  assert.match(hudDataProblem({ runs: [], terminals: [3] }), /terminal/);
  assert.match(hudDataProblem({ runs: {}, terminals: [] }), /runs/);
});

test('mergeHuds skips a malformed stored snapshot', () => {
  const merged = mergeHuds([
    { machine: 'bad', data: { runs: [{ workers: {} }], terminals: [] } },
    { machine: null, data: { orch: true, runs: [{ workers: [{ terminal: 'l1' }] }], terminals: [] } },
  ]);
  assert.deepEqual(merged.runs.flatMap(r => r.workers.map(w => w.terminal)), ['l1']);
  assert.deepEqual(merged.orchMachines, ['']);
});
