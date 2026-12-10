import test from 'node:test';
import assert from 'node:assert/strict';
import { load, host } from './host.test.mjs';
import { mergeHuds, hudDataProblem, snapshotProblem } from './hub-model.js';
import * as poll from './poll.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
const hud = (terminals = [{ address: 't1', model: 'm' }]) => ({ code: 0, stdout: JSON.stringify({ runs: [], terminals }) });

function setup(options = {}) {
  const h = host();
  Object.assign(h, { now: 0, sleeps: [], machineNames: ['remote'] }, options);
  h.cx.sleep = ms => new Promise(resolve => h.sleeps.push({ ms, resolve }));
  const Hub = class { snapshots = new Map(); init() {} sync() {} };
  const deps = { ...h.deps, ...poll, Hub, mergeHuds, hudDataProblem, snapshotProblem, Date: { now: () => h.now }, Plumbing: class { init() {} }, initRename() {},
    props: () => ({}), localStorage: { getItem() { return null; } },
    createPollGate: () => poll.createPollGate({ now: () => h.now }),
    nextCommand: () => new Promise(() => {}), spaces: () => [], panes: () => [],
    machines: () => h.machineNames.map(name => ({ name })),
    exec: (_c, _a, { on }) => h.execute(on ?? null),
  };
  h.Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', deps);
  h.tree = new h.Tree(); h.tree.init({}, h.cx);
  h.refresh = () => h.intervals.find(timer => timer.ms === 3000).fn(h.cx);
  h.tick = async () => { await settle(); for (const s of h.sleeps.splice(0)) s.resolve(); await h.flush(); };
  return h;
}

// The warning text, the header flag and hub.stale always agree.
function assertStaleAgrees(h, label) {
  const stale = h.tree.staleText() !== '';
  assert.equal(h.tree.orchStale, stale, `${label ?? ''} orchStale vs staleText`);
  assert.equal(h.shared.get('hub.stale'), stale, `${label ?? ''} hub.stale vs staleText`);
}

test('a timed-out poll reports the timeout on the following ticks, not "previous poll still running"', async () => {
  const h = setup({ execute: on => on ? new Promise(() => {}) : Promise.resolve(hud()) });
  await h.tick();
  assert.match(h.tree.pollFailures.get('remote'), /timed out/);
  h.now = 3000; h.refresh(); await h.tick();
  assert.match(h.tree.pollFailures.get('remote'), /timed out/);
  assert.doesNotMatch(h.shared.get('hub.lastError'), /previous poll still running/);
});

test('the tree warning shows the cause and the age of the last good data', async () => {
  let fail = false;
  const h = setup({ execute: on => on && fail ? Promise.reject(new Error('offline')) : Promise.resolve(hud()) });
  h.now = 1000; await h.tick();
  fail = true; h.now = 1000 + 3 * 60000; h.refresh(); await h.tick();
  assert.equal(h.tree.staleText(), 'remote: offline · last update 3m ago');
  assertStaleAgrees(h);
  assert.ok(h.tree.hub.snapshots.has('remote'), 'old snapshot stays');
});

test('view.orchError follows the local helper poll', async () => {
  let fail = true;
  const h = setup({ machineNames: [], execute: () => fail ? Promise.resolve({ code: 3, stdout: '' }) : Promise.resolve(hud()) });
  await h.tick();
  assert.match(h.tree.orchError, /exit code 3/);
  fail = false; h.now = 3000; h.refresh(); await h.tick();
  assert.equal(h.tree.orchError, null);
});

test('a successful local poll publishes hud.panes.local with a numeric at', async () => {
  const h = setup({ machineNames: [], now: 4242, execute: () => Promise.resolve(hud()) });
  await h.tick();
  const value = h.shared.get('hud.panes.local');
  assert.equal(value.at, 4242);
  assert.deepEqual(value.runs, []);
  assert.equal(value.terminals[0].address, 't1');
});

test('lastModel drops terminals missing from a successful snapshot but keeps failed machines', async () => {
  let local = Array.from({ length: 20 }, (_, i) => ({ address: `t${i}`, model: 'm' }));
  let remoteFails = false;
  const h = setup({ execute: on => on
    ? (remoteFails ? Promise.reject(new Error('x')) : Promise.resolve(hud([{ address: 'r1', model: 'm' }])))
    : Promise.resolve(hud(local)) });
  await h.tick();
  assert.ok(Object.keys(h.tree.lastModel).length >= 21);
  local = []; remoteFails = true; h.now = 3000; h.refresh(); await h.tick();
  assert.deepEqual(Object.keys(h.tree.lastModel), ['remote/r1']);
});

test('review: real helper at does not shadow numeric snapshot at', async () => {
  const h = setup({ machineNames: [], now: 4242, execute: () => Promise.resolve({
    code: 0, stdout: '{"at":"2026-12-10T00:00:00Z","runs":[],"terminals":[]}'
  }) });
  await h.tick();
  assert.equal(h.shared.get('hud.panes.local').at, 4242);
});

test('review: surface helper error on a failed local poll', async () => {
  const h = setup({ machineNames: [], execute: () => Promise.resolve({
    code: 0, stdout: '{"error":"cannot read runs","runs":[],"terminals":[]}'
  }) });
  await h.tick();
  assert.equal(h.tree.orchError, 'cannot read runs');
});

test('review: removed machines do not leak lastModel entries', async () => {
  const h = setup({ execute: () => Promise.resolve(hud()) });
  await h.tick();
  assert.ok(h.tree.lastModel['remote/t1']);
  h.machineNames = []; h.now = 3000; h.refresh(); await h.tick();
  assert.equal(h.tree.hub.snapshots.has('remote'), false);
  assert.equal(h.tree.lastModel['remote/t1'], undefined);
});

test('view.orchError names the failing remote machine and clears when every poll succeeds', async () => {
  let fail = true;
  const h = setup({ execute: on => on && fail
    ? Promise.resolve({ code: 0, stdout: '{"error":"cannot read runs","runs":[],"terminals":[]}' })
    : Promise.resolve(hud()) });
  await h.tick();
  assert.equal(h.tree.orchError, 'remote: cannot read runs');
  fail = false; h.now = 3000; h.refresh(); await h.tick();
  assert.equal(h.tree.orchError, null);
});

test('a removed machine no longer reports its old poll error', async () => {
  const h = setup({ execute: on => on
    ? Promise.resolve({ code: 0, stdout: '{"error":"cannot read runs","runs":[],"terminals":[]}' })
    : Promise.resolve(hud()) });
  await h.tick();
  assert.equal(h.tree.orchError, 'remote: cannot read runs');
  h.machineNames = []; h.now = 3000; h.refresh(); await h.tick();
  assert.equal(h.tree.orchStale, false);
  assert.ok(!h.tree.orchError);
  assert.equal(h.tree.staleText(), '');
  assertStaleAgrees(h);
});

test('pruning a retired machine recomputes orchError even while every remaining poll is in flight', async () => {
  let remoteFails = false;
  const h = setup({ execute: on => on
    ? (remoteFails ? Promise.resolve({ code: 0, stdout: '{"error":"cannot read runs","runs":[],"terminals":[]}' }) : Promise.resolve(hud()))
    : new Promise(() => {}) });
  await h.tick();
  assert.match(h.tree.pollFailures.get(null), /timed out/);
  remoteFails = true; h.now = 3000; h.refresh(); await h.tick();
  assert.equal(h.tree.orchError, 'remote: cannot read runs');
  h.machineNames = []; h.now = 6000; h.refresh(); await h.tick();
  assert.doesNotMatch(h.tree.orchError ?? '', /remote/);
  assert.match(h.tree.orchError, /timed out/);
  assert.doesNotMatch(h.tree.staleText(), /remote/);
  assertStaleAgrees(h);
});

test('a poll that finishes after its machine was removed publishes nothing', async () => {
  for (const outcome of ['error', 'success']) {
    let release;
    const h = setup({ execute: on => on
      ? new Promise(resolve => { release = resolve; })
      : Promise.resolve(hud()) });
    await settle();
    h.machineNames = []; h.now = 1000; h.refresh(); await settle();
    release(outcome === 'error'
      ? { code: 0, stdout: '{"error":"removed during poll","runs":[],"terminals":[]}' }
      : hud([{ address: 'r1', model: 'm' }]));
    await h.tick();
    assert.ok(!h.tree.orchError, `${outcome}: orchError ${h.tree.orchError}`);
    assert.equal(h.tree.pollFailures.has('remote'), false, outcome);
    assert.equal(h.tree.hub.snapshots.has('remote'), false, outcome);
    assert.doesNotMatch(h.tree.staleText(), /remote/, outcome);
    assert.equal(h.tree.orchStale, false, outcome);
    assertStaleAgrees(h, outcome);
    assert.equal(h.tree.lastModel['remote/r1'], undefined, outcome);
  }
});

test('a remote failure marks both stale flags while the local poll is still pending', async () => {
  const h = setup({ execute: on => on ? Promise.reject(new Error('offline')) : new Promise(() => {}) });
  await settle();
  assert.match(h.tree.staleText(), /remote: offline/);
  assert.equal(h.tree.orchStale, true);
  assert.equal(h.shared.get('hub.stale'), true);
  assertStaleAgrees(h);
});

test('a remote recovery clears both stale flags while the local poll is still pending', async () => {
  let recovered = false;
  const h = setup({ execute: on => on
    ? (recovered ? Promise.resolve(hud()) : Promise.reject(new Error('offline')))
    : (recovered ? new Promise(() => {}) : Promise.resolve(hud())) });
  await h.tick();
  assert.equal(h.tree.orchStale, true);
  assertStaleAgrees(h, 'after failure');
  recovered = true; h.now = 3000; h.refresh(); await settle();
  assert.equal(h.tree.staleText(), '');
  assert.equal(h.tree.orchStale, false);
  assert.equal(h.shared.get('hub.stale'), false);
  assertStaleAgrees(h, 'after recovery');
});
