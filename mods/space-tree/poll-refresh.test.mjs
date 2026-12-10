import test from 'node:test';
import assert from 'node:assert/strict';
import { load, host } from './host.test.mjs';
import { mergeHuds, hudDataProblem, snapshotProblem } from './hub-model.js';
import * as poll from './poll.js';

const settle = () => new Promise(resolve => setImmediate(resolve));
const hud = model => ({ code: 0, stdout: JSON.stringify({ runs: [], terminals: [{ address: 't1', model }] }) });

function setup(options = {}) {
  const h = host();
  Object.assign(h, { now: 0, sleeps: [], execs: [], errors: [], machineNames: ['remote'], syncs: 0 }, options);
  h.cx.sleep = ms => new Promise(resolve => h.sleeps.push({ ms, resolve }));
  h.cx.spawn = fn => {
    const task = fn(h.cx);
    const handled = task.catch(error => h.errors.push(error));
    if (!fn.toString().includes('nextCommand')) h.tasks.push(handled);
    return task;
  };
  const Hub = class {
    snapshots = new Map();
    init() {}
    sync() { h.syncs++; if (h.fail === 'sync') { h.fail = null; throw new Error('sync'); } }
  };
  const deps = { ...h.deps, ...poll, Hub, Date: { now: () => h.now }, Plumbing: class { init() {} }, initRename() {},
    props: () => ({}), localStorage: { getItem() { return null; } },
    createPollGate: () => poll.createPollGate({ now: () => h.now }),
    nextCommand: () => new Promise(() => {}), spaces: () => [], panes: () => [],
    machines: () => { if (h.fail === 'machines-hostile') { h.fail = null;
        throw { get message() { throw new Error('hostile getter'); } }; }
      if (h.fail === 'machines') { h.fail = null; throw new Error('machines'); }
      return h.machineNames.map(name => ({ name })); },
    hudDataProblem, snapshotProblem, mergeHuds: snapshots => { if (h.fail === 'merge') { h.fail = null; throw new Error('merge'); }
      return mergeHuds(snapshots); },
    // The fresh view's initial hub.stale=false write is not the injected poll failure.
    // One-shot 'shared' targets the poll's own writes; hub.stale writes swallow their failures.
    setShared: (key, value) => { if (h.ready && ((h.fail === 'shared' && key !== 'hub.stale') || h.fail === 'shared-always')) {
      if (h.fail === 'shared') h.fail = null;
      throw new Error('shared');
    } return h.deps.setShared(key, value); },
    exec: (_command, _args, { on }) => {
      h.execs.push(on ?? null);
      if (h.execute) return h.execute(on);
      if (h.remoteHung && on) return new Promise(() => {});
      if (h.fail === 'exec') return Promise.reject(new Error('offline'));
      if (h.fail === 'json') return Promise.resolve({ code: 0, stdout: '{' });
      return Promise.resolve(hud(h.model ?? 'current'));
    },
  };
  const Tree = load(process.env.SPACE_TREE_MAIN ?? new URL('./main.js', import.meta.url), 'SpaceTree', deps);
  h.tree = new Tree(); h.ready = false; h.tree.init({}, h.cx); h.ready = true;
  h.refresh = () => h.intervals.find(timer => timer.ms === 3000).fn(h.cx);
  return h;
}

async function finishTick(h) {
  await settle();
  for (const sleep of h.sleeps.splice(0)) sleep.resolve();
  await h.flush();
}

test('a never-settling remote exec is never overlapped, even after 45 seconds', async () => {
  const h = setup({ remoteHung: true });
  await finishTick(h);
  for (let now = 3000; now <= 120000; now += 3000) {
    h.now = now;
    h.refresh(); await finishTick(h);
  }
  assert.equal(h.execs.filter(on => on === 'remote').length, 1);
  assert.match(h.shared.get('hub.lastError'), /remote: timed out/);
  assert.equal(h.shared.get('hub.stale'), true);
  assert.deepEqual(h.errors, []);
});

test('a timed-out remote stays in flight while local polls and retries after exec settles', async () => {
  // Arrange
  let resolveRemote;
  const h = setup({ execute: on => on
    ? new Promise(resolve => { resolveRemote = resolve; }) : Promise.resolve(hud('current')) });
  await settle();
  assert.equal(h.tree.orchLoaded, false);

  // Act
  for (const sleep of h.sleeps) { assert.equal(sleep.ms, poll.HUD_EXEC_TIMEOUT_MS); sleep.resolve(); }
  await settle();
  for (let tick = 0; tick < 3; tick++) { h.refresh(); await h.flush(); }

  // Assert
  assert.equal(h.execs.filter(on => on === 'remote').length, 1);
  assert.equal(h.execs.filter(on => on === null).length, 4);
  assert.equal(h.tree.orchLoaded, true);
  assert.equal(h.tree.lastModel.t1.model, 'current');
  assert.equal(h.tree.orchStale, true);
  assert.equal(h.shared.get('hub.stale'), true);

  // Arrange
  h.execute = () => Promise.resolve(hud('next'));

  // Act
  resolveRemote(hud('old')); await settle();
  h.refresh(); await h.flush();

  // Assert
  assert.equal(h.execs.filter(on => on === 'remote').length, 2);
  assert.equal(h.execs.filter(on => on === null).length, 5);
  assert.equal(h.tree.lastModel.t1.model, 'next');
  assert.equal(h.tree.orchStale, false);
  assert.equal(h.shared.get('hub.stale'), false);
  assert.deepEqual(h.errors, []);
});

test('a hub.sync exception releases the guard for the next tick', async () => {
  const h = setup({ fail: 'sync' });
  await settle();
  const count = h.execs.length;
  h.refresh(); await settle();
  assert.equal(h.execs.length, count + 2);
  assert.equal(h.syncs, 2);
  assert.equal(h.tree.orchStale, false);
  assert.deepEqual(h.errors, []);
});

for (const failure of ['exec', 'json', 'machines', 'merge', 'shared', 'shared-always', 'sync']) {
  test(`${failure} failure marks stale and permits recovery on the next tick`, async () => {
    const h = setup({ fail: failure });
    await settle();
    assert.equal(h.tree.orchStale, true);
    if (failure !== 'shared-always') assert.equal(h.shared.get('hub.stale'), true);
    const count = h.execs.length;
    h.fail = null; h.refresh(); await h.flush();
    assert.equal(h.execs.length, count + 2);
    assert.equal(h.tree.orchStale, false);
    assert.equal(h.shared.get('hub.stale'), false);
    assert.deepEqual(h.errors, []);
  });
}

test('pollFailureReason never throws on a throwing message getter or a Symbol message', () => {
  const hostile = { get message() { throw new Error('boom'); } };
  assert.equal(typeof poll.pollFailureReason(hostile), 'string');
  assert.ok(poll.pollFailureReason(hostile).length > 0);
  assert.equal(typeof poll.pollFailureReason({ message: Symbol('x') }), 'string');
  assert.equal(typeof poll.pollFailureReason(Symbol('y')), 'string');
});

test('a batch catch with a hostile error still sets batchError and hub.lastError', async () => {
  const h = setup({ fail: 'machines-hostile' });
  await settle();
  assert.ok(h.tree.batchError);
  assert.ok(h.shared.get('hub.lastError'));
  assert.deepEqual(h.errors, []);
});

test('a superseded poll cannot overwrite snapshots, cached labels, or merged hud', async () => {
  const pending = [];
  const h = setup({ execute: on => on
    ? new Promise(resolve => pending.push(resolve)) : Promise.resolve(hud('old')) });
  await settle();
  h.now = poll.POLL_STALE_MS + 1;
  h.machineNames = ['new']; h.execute = () => Promise.resolve(hud('new'));
  h.refresh(); await settle();
  assert.equal(h.tree.lastModel.t1?.model, 'new', 'stale in-flight work must be superseded');
  const orch = h.tree.orch, lastModel = structuredClone(h.tree.lastModel);
  const snapshots = [...h.tree.hub.snapshots], syncs = h.syncs;
  pending.forEach(resolve => resolve(hud('old')));
  await h.flush();
  assert.deepEqual([...h.tree.hub.snapshots], snapshots);
  assert.deepEqual(h.tree.lastModel, lastModel);
  assert.equal(h.tree.orch, orch);
  assert.equal(h.tree.orchStale, false);
  assert.equal(h.shared.get('hub.stale'), false);
  assert.equal(h.syncs, syncs);
  assert.deepEqual(h.errors, []);
});

test('a superseded poll that throws cannot mark the current hud stale', async () => {
  // Arrange
  const h = setup();
  await h.flush();
  const pollMachine = h.tree.pollMachine;
  let rejectOld;
  const pending = new Promise((_resolve, reject) => { rejectOld = reject; });
  h.tree.pollMachine = () => pending;
  h.refresh();
  h.now = poll.POLL_STALE_MS + 1;
  h.tree.pollMachine = pollMachine;
  h.refresh(); await settle();
  assert.equal(h.tree.orchStale, false);
  assert.equal(h.shared.get('hub.stale'), false);

  // Act
  rejectOld(new Error('superseded poll failed'));
  await h.flush();

  // Assert
  assert.equal(h.tree.orchStale, false);
  assert.equal(h.shared.get('hub.stale'), false);
  assert.deepEqual(h.errors, []);
});

test('a superseded success must preserve the current refresh failure reason', async () => {
  let finishRemote, finishPeer;
  const h = setup({ execute: on => on === 'remote'
    ? new Promise(resolve => { finishRemote = resolve; }) : Promise.resolve(hud('local')) });
  await settle();
  h.now = poll.POLL_STALE_MS + 1;
  h.machineNames = ['remote', 'peer'];
  h.execute = on => on === 'peer'
    ? new Promise(resolve => { finishPeer = resolve; }) : Promise.resolve(hud('local'));
  h.refresh();
  assert.equal(h.tree.pollFailures.get('remote'), 'previous poll still running');
  finishRemote(hud('superseded'));
  await settle();
  finishPeer(hud('peer'));
  await finishTick(h);
  assert.equal(h.shared.get('hub.stale'), true);
  assert.equal(h.shared.get('hub.lastError'), 'remote: previous poll still running');
});

test('a throwing hub.stale write keeps the local flags and is retried on the next recompute', async () => {
  const h = setup();
  const writes = [];
  const base = h.deps.setShared;
  let throwOnce = true;
  h.deps.setShared = (key, value) => {
    if (key === 'hub.stale' && throwOnce) { throwOnce = false; throw new Error('shared'); }
    if (key === 'hub.stale') writes.push(value);
    return base(key, value);
  };
  assert.doesNotThrow(() => h.tree.recordFailure('remote', 'offline'));
  assert.equal(h.tree.hudStale, true);
  assert.equal(h.tree.orchStale, true);
  h.tree.pollFailures.delete('remote');
  h.tree.updateStale();
  assert.equal(h.tree.orchStale, false);
  assert.deepEqual(writes, [false]);
});

test('a failed hub.stale write is reported in hub.lastError and cleared by the next successful write', async () => {
  const h = setup();
  const base = h.deps.setShared;
  let throwOnce = true;
  h.deps.setShared = (key, value) => {
    if (key === 'hub.stale' && throwOnce) { throwOnce = false; throw new Error('boom-7f3a'); }
    return base(key, value);
  };
  assert.doesNotThrow(() => h.tree.recordFailure('remote', 'offline'));
  assert.equal(h.tree.hudStale, true);
  assert.equal(h.tree.lastErrorText('remote: offline'), 'remote: offline; shared state write failed: boom-7f3a');
  h.tree.pollFailures.delete('remote');
  h.tree.updateStale();
  assert.equal(h.tree.hudStale, false);
  assert.equal(h.shared.get('hub.stale'), false);
  assert.equal(h.tree.lastErrorText(''), '');
});

function staleThrows(h, make) {
  const base = h.deps.setShared;
  h.deps.setShared = (key, value) => {
    if (key === 'hub.stale' && h.staleFails) throw make();
    return base(key, value);
  };
}

test('a stale write failing with a Symbol or a throwing message getter does not interrupt the caller', () => {
  const h = setup();
  h.staleFails = true;
  staleThrows(h, () => Symbol('sym-1'));
  assert.doesNotThrow(() => h.tree.recordFailure('remote', 'offline'));
  assert.equal(h.tree.staleWriteError, 'shared state write failed: Symbol(sym-1)');
  staleThrows(h, () => ({ get message() { throw new Error('getter'); } }));
  assert.doesNotThrow(() => h.tree.updateStale());
  assert.equal(h.tree.staleWriteError, 'shared state write failed: unknown error');
});

test('the poll summary does not erase a failed stale write diagnostic', async () => {
  const h = setup();
  h.staleFails = true;
  staleThrows(h, () => new Error('diag-9'));
  h.refresh(); await finishTick(h);
  assert.match(h.shared.get('hub.lastError'), /shared state write failed: diag-9/);
});

test('the batch catch keeps the stale write diagnostic next to the poll failure', async () => {
  const h = setup();
  h.staleFails = true;
  staleThrows(h, () => new Error('diag-b'));
  h.fail = 'sync';
  h.refresh(); await finishTick(h);
  assert.equal(h.shared.get('hub.lastError'), 'poll failed: sync; shared state write failed: diag-b');
});

test('a later successful stale write does not clear a newer batch error', () => {
  const h = setup();
  h.staleFails = true;
  staleThrows(h, () => new Error('x'));
  h.tree.updateStale();
  h.deps.setShared('hub.lastError', 'poll failed: newer');
  h.staleFails = false;
  h.tree.updateStale();
  assert.equal(h.shared.get('hub.lastError'), 'poll failed: newer');
  assert.equal(h.tree.staleWriteError, null);
});

test('a rejected hub.lastError write is not reported as a stale write failure', () => {
  const h = setup();
  const base = h.deps.setShared;
  let staleFails = true;
  h.deps.setShared = (key, value) => {
    if (key === 'hub.stale' && staleFails) throw new Error('first');
    if (key === 'hub.lastError') throw new Error('cleanup');
    return base(key, value);
  };
  h.tree.updateStale();
  staleFails = false;
  h.tree.updateStale();
  assert.equal(h.tree.staleWriteError, null);
  assert.equal(h.shared.get('hub.stale'), false);
});
