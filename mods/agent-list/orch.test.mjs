import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerIndex, isHidden, headSuffix, validOrchPayload } from './orch.js';

test('singular worker includes English working count', () => {
  const index = workerIndex({ runs: [{ head_terminal: 'head', workers: [{ terminal: 't1', status: 'prompted' }] }] });
  assert.equal(headSuffix('head', index), ' · 1 worker (1 working)');
});

test('empty or invalid data leaves agents visible', () => {
  for (const hud of [null, {}, { runs: null }, { runs: [null, { workers: null }] }]) {
    const index = workerIndex(hud);
    assert.equal(isHidden({ address: 't1' }, index), false);
    assert.equal(headSuffix('t1', index), '');
  }
});

test('hides workers in every status and counts active workers', () => {
  const statuses = ['spawned', 'prompted', 'done', 'closed', 'lost'];
  const index = workerIndex({ runs: [{ head_terminal: 'head', workers: statuses.map((status, i) => ({ terminal: `t${i}`, status })) }] });
  statuses.forEach((_, i) => assert.equal(isHidden({ address: `t${i}` }, index), true));
  assert.equal(isHidden({ terminal: 't0' }, index), true);
  assert.equal(isHidden({ address: 't0/child' }, index), false);
  assert.equal(headSuffix('head', index), ' · 3 workers (2 working)');
  assert.equal(headSuffix('other', index), '');
});

test('omits working count when none are working', () => {
  const index = workerIndex({ runs: [{ head_terminal: 'head', workers: [{ terminal: 't1', status: 'done' }] }] });
  assert.equal(headSuffix('head', index), ' · 1 worker');
});

test('hides observers from HUD labels and live terminal labels without runs', () => {
  const index = workerIndex({ terminals: [{ address: 't2', labels: { 'hub.observer': 't1' } }] });
  assert.equal(isHidden({ address: 't2' }, index), true);
  assert.equal(isHidden({ terminal: 't2' }, index), true);
  assert.equal(isHidden({ address: 't3', labels: { 'hub.observer': 'remote/t1' } }, index), true);
  assert.equal(isHidden({ address: 't1' }, index), false);
});

test('hides the nexus voice terminal from labels and HUD terminals', () => {
  const index = workerIndex({ terminals: [{ address: 't9', labels: { 'nexus.voice': '1' } }] });
  assert.equal(isHidden({ address: 't9' }, index), true);
  assert.equal(isHidden({ terminal: 't9' }, index), true);
  assert.equal(isHidden({ address: 't8', labels: { 'nexus.voice': '1' } }, workerIndex(null)), true);
  assert.equal(isHidden({ address: 't1' }, index), false);
});

test('validOrchPayload accepts well-formed payloads and rejects invalid rows', () => {
  const ok = { runs: [{ head_terminal: 'h', workers: [{ terminal: 't1', status: 'done' }] }], terminals: [{ address: 't2', labels: { 'hub.observer': 'h' } }, { address: 't3' }] };
  assert.equal(validOrchPayload(ok), true);
  assert.equal(validOrchPayload({ runs: [], terminals: [] }), true);
  assert.equal(validOrchPayload({ runs: [{ head_terminal: '', workers: [{ terminal: '' }] }], terminals: [] }), true);
  const bad = [null, [], 'x', { runs: [] }, { runs: [], terminals: {} }, { error: 'e', runs: [], terminals: [] },
    { runs: [null], terminals: [] }, { runs: [[]], terminals: [] }, { runs: ['x'], terminals: [] },
    { runs: [{ workers: 'x' }], terminals: [] }, { runs: [{ workers: [null] }], terminals: [] },
    { runs: [], terminals: [null] }, { runs: [], terminals: [{}] }, { runs: [], terminals: [{ address: 5 }] },
    { runs: [], terminals: [{ address: 't', labels: 'x' }] },
    { runs: [{}], terminals: [] }, { runs: [{ head_terminal: 'h', workers: [{ terminal: 42, status: 'prompted' }] }], terminals: [] },
    { runs: [{ head_terminal: 5, workers: [] }], terminals: [] }, { runs: [{ workers: [{}] }], terminals: [] }];
  for (const data of bad) assert.equal(validOrchPayload(data), false, JSON.stringify(data));
});
