import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load, host, element } from './host.test.mjs';
import * as model from './hub-model.js';
import * as poll from './poll.js';
import { buildTree, assignSectionColors, machineId, rowId } from './model.js';

// Heartbeat checks compare against Date.now; pin it so slow machines cannot cross the 2.5 s window.
const atFixedNow = fn => async () => {
  const realNow = Date.now; Date.now = () => 10000;
  try { await fn(); } finally { Date.now = realNow; }
};

function setup(existing) {
  const h = existing ?? host(); h.overlays = [];
  const deps = { ...h.deps, ...model, ...poll, spaces: () => [], panes: () => [], terminals: () => [], machines: () => [],
    focused: () => ({}), layout: () => ({}), nextCommand: () => new Promise(resolve => { h.command = resolve; }),
    exec: async () => ({ code: 0, stdout: '{"runs":[],"terminals":[]}' }),
    openOverlay: spec => { h.overlays.push(['open', spec]); return 'ov1'; },
    closeOverlay: id => { h.overlays.push(['close', id]); return null; },
  };
  const Hub = class { init() {} close() {} snapshots = new Map(); sync() {} hide() {} toggle() {} };
  const Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', { ...deps, Hub,
    Plumbing: class { init() {} }, initRename() {}, props: () => ({}), localStorage: { getItem() { return null; } },
    v_flex: element, svg: element, buildTree, assignSectionColors, machineId, rowId, nexusRow() {}, treeRow() {}, hubRow() {},
    mergeHuds: () => ({ runs: [], terminals: [] }) });
  h.tree = new Tree(); h.tree.init({}, h.cx);
  return h;
}

const ensure = reply => ({ exec: async (_c, args) => { ensure.args = args; return { code: 0, stdout: JSON.stringify(typeof reply === 'function' ? await reply() : reply) }; } });
const settle = () => new Promise(resolve => setImmediate(resolve));

function setupVoice(reply, existing) {
  const h = existing ?? host(); h.overlays = [];
  const deps = { ...h.deps, ...model, ...poll, spaces: () => [], panes: () => [], terminals: () => [], machines: () => [],
    focused: () => ({ terminal: h.focusedTerminal }), layout: () => ({}), nextCommand: () => new Promise(resolve => { h.command = resolve; }), ...ensure(reply),
    openOverlay: spec => { h.overlays.push(['open', spec]); return 'ov1'; },
    closeOverlay: id => { h.overlays.push(['close', id]); return null; } };
  const Hub = class { init() {} close() {} snapshots = new Map(); sync() {} hide() {} toggle() {} };
  const Tree = load(new URL('./main.js', import.meta.url), 'SpaceTree', { ...deps, Hub,
    Plumbing: class { init() {} }, initRename() {}, props: () => ({}), localStorage: { getItem() { return null; } },
    v_flex: element, svg: element, buildTree, assignSectionColors, machineId, rowId, nexusRow() {}, treeRow() {}, hubRow() {},
    mergeHuds: () => ({ runs: [], terminals: [] }) });
  h.tree = new Tree(); h.tree.init({}, h.cx);
  return h;
}

test('claude mode opens a layout dialog with the header mod and the voice terminal, and never focuses it', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.tree.toggleNexus(false); await settle();
  assert.deepEqual(ensure.args.slice(-3), ['nexus', 'voice', 'ensure']);
  assert.deepEqual(h.overlays[0], ['open', { kind: 'dialog', width: 640, height: 420, layout: { type: 'column', children: [
    { type: 'block', size: { px: 26 }, content: { mod: 'nexus', props: { header: true } } },
    { type: 'block', content: { terminal: 't9' } }] } }]);
  assert.deepEqual(h.calls.filter(c => c.run), []);
  h.tick(120); h.tick(400);
  assert.deepEqual(h.calls.filter(c => c.run), [], 'no pane.focus for the overlay voice terminal');
  assert.deepEqual(ensure.args.slice(-3), ['nexus', 'voice', 'ensure'], 'plain open does not record');
});

test('nexus-listen when closed opens without focusing, then sends one record toggle through the helper', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.tree.toggleNexus(true); await settle();
  assert.equal(h.overlays.filter(o => o[0] === 'open').length, 1);
  assert.deepEqual(ensure.args.slice(-3), ['nexus', 'voice', 'ensure']);
  h.tick(120); await settle();
  assert.deepEqual(ensure.args.slice(-3), ['nexus', 'voice', 'ensure'], 'recording waits for the 400 ms timer');
  h.tick(400); await settle();
  assert.deepEqual(ensure.args.slice(-3), ['nexus', 'voice', 'record']);
  assert.deepEqual(h.calls.filter(c => c.run), []);
});

test('nexus-listen when open in claude mode sends the record toggle instead of closing', atFixedNow(async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.shared.set('nexus.heartbeat', Date.now()); h.shared.set('nexus.overlayId', 'ov1'); h.shared.set('nexus.mode', 'claude');
  h.tree.toggleNexus(true); await settle();
  assert.deepEqual(ensure.args.slice(-3), ['nexus', 'voice', 'record']);
  assert.equal(h.overlays.length, 0);
}));

test('a failed voice key reports an error toast', atFixedNow(async () => {
  const h = setupVoice({ action: 'error', error: 'no terminal' });
  h.shared.set('nexus.heartbeat', Date.now()); h.shared.set('nexus.mode', 'claude');
  h.tree.toggleNexus(true); await settle();
  assert.match(h.calls.find(c => c.notify).notify.body, /no terminal/);
}));

test('nexus when open closes the dialog by overlayId and does not run ensure', atFixedNow(() => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' }); ensure.args = null;
  h.shared.set('nexus.heartbeat', Date.now()); h.shared.set('nexus.overlayId', 'ovX'); h.shared.set('nexus.mode', 'claude');
  h.tree.toggleNexus(false);
  assert.deepEqual(h.overlays, [['close', 'ovX']]);
  assert.equal(ensure.args, null);
}));

test('a stale heartbeat counts as closed: nexus opens instead of closing', atFixedNow(async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.shared.set('nexus.heartbeat', Date.now() - 2600); h.shared.set('nexus.overlayId', 'old');
  h.tree.toggleNexus(false); await settle();
  assert.deepEqual(h.overlays.map(o => o[0]), ['open']);
}));

test('nexus-listen in apple mode toggles the mic while the bar is open; nexus closes it', atFixedNow(() => {
  const h = setupVoice({ mode: 'apple' });
  h.shared.set('nexus.heartbeat', Date.now()); h.shared.set('nexus.overlayId', 'ovA'); h.shared.set('nexus.mode', 'apple');
  h.tree.toggleNexus(true); h.tree.toggleNexus(true);
  assert.equal(h.shared.get('nexus.listenToggle'), 2);
  assert.deepEqual(h.overlays, []);
  h.tree.toggleNexus(false);
  assert.deepEqual(h.overlays, [['close', 'ovA']]);
}));

test('a second nexus press while ensure is pending cancels that open', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.tree.toggleNexus(false); h.tree.toggleNexus(false); await settle();
  assert.equal(h.overlays.filter(o => o[0] === 'open').length, 0);
  h.tree.toggleNexus(false); await settle();
  assert.equal(h.overlays.filter(o => o[0] === 'open').length, 1, 'a later press opens again');
});

test('a nexus-listen press while ensure is pending also cancels', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.tree.toggleNexus(false); h.tree.toggleNexus(true); await settle();
  assert.equal(h.overlays.length, 0);
});

test('a close() before ensure resolves opens no dialog and takes no focus', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.tree.toggleNexus(false); h.tree.close(); await settle();
  assert.equal(h.overlays.length, 0);
  assert.deepEqual(h.calls.filter(c => c.run || c.notify), []);
});

test('apple mode keeps the old bar and passes the listen flag', async () => {
  const h = setupVoice({ mode: 'apple' });
  h.tree.toggleNexus(true); await settle();
  assert.deepEqual(h.overlays[0], ['open', { mod: 'nexus', kind: 'dialog', width: 560, height: 150, props: { listen: true } }]);
});

test('ensure errors notify instead of opening a dialog, and a later press retries', async () => {
  const h = setupVoice({ action: 'error', error: 'claude를 찾지 못했습니다' });
  h.tree.toggleNexus(false); await settle();
  assert.equal(h.overlays.length, 0);
  assert.deepEqual(h.calls.find(c => c.notify).notify, { title: 'Nexus', body: 'claude를 찾지 못했습니다', level: 'error' });
  h.tree.toggleNexus(false); await settle();
  assert.equal(h.calls.filter(c => c.notify).length, 2);
});

test('init leaves the shared nexus state alone', () => {
  const h = host({ 'nexus.open': true, 'nexus.heartbeat': 123 });
  const s = setup(h);
  assert.equal(s.shared.get('nexus.open'), true);
  assert.equal(s.shared.get('nexus.heartbeat'), 123);
});

test('selecting the nexus row toggles the dialog instead of the hub', () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' }); let hubOpened = false; h.tree.hub.open = () => { hubOpened = true; };
  h.tree.select({ nexus: true, hub: true, key: 'nexus-entry' }, h.cx);
  assert.equal(ensure.args.at(-1), 'ensure'); assert.equal(hubOpened, false);
});

test('main.js wires commands and live keys', () => {
  const main = readFileSync(new URL('./main.js', import.meta.url), 'utf8');
  assert.match(main, /command === "nexus"\) this\.toggleNexus\(false\)/);
  assert.match(main, /command === "nexus-listen"\) this\.toggleNexus\(true\)/);
  assert.match(main, /return \["hub-entry", "nexus-entry"/);
});

test('closing the dialog cancels pending focus and recording callbacks', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  const execs = []; h.tree.voiceRecord = () => execs.push('record');
  h.tree.toggleNexus(true); await settle();
  h.shared.set('nexus.heartbeat', Date.now()); h.shared.set('nexus.overlayId', 'ov1');
  h.tree.toggleNexus(false);
  h.tick(120); h.tick(400);
  assert.deepEqual(h.calls.filter(c => c.run), []);
  assert.deepEqual(execs, []);
});

test('header close then immediate reopen opens a new dialog', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.tree.toggleNexus(false); await settle();
  h.shared.set('nexus.heartbeat', 0); h.shared.set('nexus.overlayId', null); h.shared.set('nexus.closedOverlay', 'ov1');
  h.tree.toggleNexus(false); await settle();
  assert.equal(h.overlays.filter(x => x[0] === 'open').length, 2);
});

test('header close cancels pending callbacks of that dialog', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  const execs = []; h.tree.voiceRecord = () => execs.push('record');
  h.tree.toggleNexus(true); await settle();
  h.shared.set('nexus.closedOverlay', 'ov1');
  h.tick(120); h.tick(400);
  assert.deepEqual(h.calls.filter(c => c.run), []);
  assert.deepEqual(execs, []);
});

test('second press before the first heartbeat closes the just-opened dialog', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  h.tree.toggleNexus(false); await settle();
  h.tree.toggleNexus(false); await settle();
  assert.deepEqual(h.overlays.map(x => x[0]), ['open', 'close']);
  assert.equal(h.overlays[1][1], 'ov1');
});

test('second press before the first heartbeat closes the apple bar', async () => {
  const h = setupVoice({ mode: 'apple' });
  h.tree.toggleNexus(false); await settle();
  h.tree.toggleNexus(false); await settle();
  assert.deepEqual(h.overlays.map(x => x[0]), ['open', 'close']);
});

test('second listen press while the initial record is pending cancels it without recording', async () => {
  const h = setupVoice({ mode: 'claude', terminal: 't9' });
  const execs = []; h.tree.voiceRecord = () => execs.push('record');
  h.tree.toggleNexus(true); await settle();
  h.shared.set('nexus.heartbeat', Date.now()); h.shared.set('nexus.mode', 'claude');
  h.tree.toggleNexus(true);
  h.tick(120); h.tick(400);
  assert.deepEqual(execs, []);
});

test('close then same-millisecond reopen is not treated as closed', async () => {
  const realNow = Date.now; Date.now = () => 10000;
  try {
    const h = setupVoice({ mode: 'claude', terminal: 't9' });
    const execs = []; h.tree.voiceRecord = () => execs.push('record');
    h.shared.set('nexus.closedOverlay', 'ov0');
    h.tree.toggleNexus(true); await settle();
    h.tick(120); h.tick(400);
    assert.deepEqual(execs, ['record']);
    h.tree.toggleNexus(false); await settle();
    assert.deepEqual(h.overlays.map(x => x[0]), ['open', 'close']);
  } finally { Date.now = realNow; }
});
