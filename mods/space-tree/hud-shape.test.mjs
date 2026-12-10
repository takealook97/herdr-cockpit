import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from './host.test.mjs';
import * as poll from './poll.js';
import { mergeHuds, hudDataProblem, snapshotProblem } from './hub-model.js';

const settle = () => new Promise(resolve => setImmediate(resolve));

function setup(exec) {
  const Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', {
    ...poll, mergeHuds, hudDataProblem, snapshotProblem, Plumbing: class {}, Date, panes: () => [], setShared() {}, exec,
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

test('hudDataProblem rejects non-string fields the merge reads', () => {
  const run = extra => ({ runs: [{ workers: [], ...extra }], terminals: [] });
  assert.match(hudDataProblem(run({ workspace: 123 })), /workspace/);
  assert.match(hudDataProblem(run({ head_terminal: 7 })), /head_terminal/);
  assert.match(hudDataProblem(run({ tab: 4 })), /tab/);
  assert.match(hudDataProblem({ runs: [], terminals: [{ address: 9 }] }), /address/);
  assert.match(hudDataProblem({ runs: [], terminals: [{ address: 't', program: 1 }] }), /program/);
  assert.match(hudDataProblem({ runs: [], terminals: [{ address: 't', labels: { a: 1 } }] }), /labels/);
  assert.match(hudDataProblem({ runs: [{ workers: [{ terminal: 't', model: {} }] }], terminals: [] }), /model/);
  assert.equal(hudDataProblem({ runs: [{ id: 'r', workspace: 'w', tab: 't', head_terminal: 'h', workers: [{ terminal: 'x', program: 'claude' }] }],
    terminals: [{ address: 'a', program: 'codex', model: 'm', labels: { k: 'v' } }] }), null);
});

test('mergeHuds isolates a snapshot whose merge throws', () => {
  const evil = { workers: [] };
  Object.defineProperty(evil, 'workspace', { enumerable: true, get() { throw new Error('boom'); } });
  const merged = mergeHuds([
    { machine: 'bad', data: { runs: [evil], terminals: [] } },
    { machine: null, data: { runs: [{ workers: [{ terminal: 'l1' }] }], terminals: [] } },
  ]);
  assert.deepEqual(merged.runs.flatMap(r => r.workers.map(w => w.terminal)), ['l1']);
});


async function pollTwice(stdoutFor) {
  let round = 0;
  const h = setup((_c, _a, { on }) => Promise.resolve({ code: 0, stdout: stdoutFor(on, round) }));
  h.tree.refreshOrch(h.cx);
  await Promise.all(h.spawned);
  round = 1;
  h.spawned.length = 0;
  h.tree.refreshOrch(h.cx);
  await Promise.all(h.spawned);
  await settle();
  return h;
}

for (const [name, payload] of [
  ['numeric workspace', { runs: [{ workspace: 123, workers: [] }], terminals: [] }],
  ['numeric address', { runs: [], terminals: [{ address: 5 }] }],
  ['numeric head_terminal', { runs: [{ head_terminal: 8, workers: [] }], terminals: [] }],
  ['numeric tab', { runs: [{ tab: 3, workers: [] }], terminals: [] }],
]) {
  test(`a remote hud with ${name} fails only the remote`, async () => {
    const h = await pollTwice((on, round) => on && round ? JSON.stringify(payload) : good(on ? 'r1' : `l${round}`));
    assert.deepEqual([...h.tree.pollFailures.keys()], ['remote']);
    assert.match(h.tree.pollFailures.get('remote'), /^bad hud data: /);
    const workers = h.tree.orch.runs.flatMap(r => r.workers.map(w => w.terminal));
    assert.ok(workers.includes('l1'));
    assert.ok(workers.includes('remote/r1'));
  });
}

const VALID = { orch: true, runs: [{ id: 'run', head_terminal: 'h1', workspace: 'w1', tab: 'tb', mode: 'light',
  workers: [{ terminal: 'r1', pane: 'p', name: 'n', key: 'k', family: 'f', role: 'r', purpose: 'p', status: 's', label: 'l', model: 'm', effort: 'e' }] }],
  terminals: [{ address: 'h1', program: 'claude-code', model: 'm', effort: 'e', cwd: '/', labels: { a: 'b' } }] };

function corrupt(seed) {
  let s = seed * 2654435761 >>> 0;
  const rand = n => { s = (s * 1103515245 + 12345) >>> 0; return s % n; };
  const copy = structuredClone(VALID);
  const holders = [copy, copy.runs[0], copy.runs[0].workers[0], copy.terminals[0], copy.terminals[0].labels];
  const values = [1, 0, true, false, {}, [], [1], { x: 1 }, -3.5];
  for (let n = 0; n <= rand(2); n++) {
    const holder = holders[rand(holders.length)], keys = Object.keys(holder);
    holder[keys[rand(keys.length)]] = values[rand(values.length)];
  }
  return copy;
}

test('fuzzed remote corruption never fails the healthy local machine', async () => {
  for (let seed = 1; seed <= 40; seed++) {
    const h = await pollTwice((on, round) => on && round ? JSON.stringify(corrupt(seed)) : good(on ? 'r1' : `l${round}`));
    assert.equal(h.tree.pollFailures.has(null), false, `seed ${seed}`);
    assert.equal(h.tree.pollFailures.has(undefined), false, `seed ${seed}`);
    const workers = h.tree.orch.runs.flatMap(r => r.workers.map(w => w.terminal));
    assert.ok(workers.includes('l1'), `seed ${seed}`);
  }
});
