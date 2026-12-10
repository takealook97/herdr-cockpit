import test from 'node:test';
import assert from 'node:assert/strict';
import { load, host } from './host.test.mjs';

const settle = () => new Promise(resolve => setImmediate(resolve));
const STATUS = '# branch.head main\n# branch.ab +1 -0\n';

function setup(options = {}) {
  const h = host();
  Object.assign(h, { spaces: [], panes: [], hcReply: { code: 0, stdout: '{"machines":[]}' }, hcCalls: 0 }, options);
  const deps = { ...h.deps, spaces: () => h.spaces, machines: () => [], panes: () => h.panes, openOverlay() {},
    watchFolder: () => new Promise(() => {}), window: () => ({ active: false }),
    localStorage: { getItem() { return null; }, setItem() {} },
    exec: (cmd, args, opts) => h.exec(args, opts),
    hc: () => { h.hcCalls++; return typeof h.hcReply === 'function' ? h.hcReply() : Promise.resolve(h.hcReply); },
  };
  const Spaces = load(new URL('./plumbing.js', import.meta.url), 'Spaces', deps);
  h.view = new Spaces(); h.view.init({}, h.cx);
  return h;
}

const gitExec = ({ status = { code: 0, stdout: STATUS }, common = { code: 0, stdout: '/r/a/.git\n' } } = {}) => args => {
  if (args.includes('status')) return Promise.resolve(typeof status === 'function' ? status() : status);
  if (args.includes('--show-toplevel')) return Promise.resolve({ code: 0, stdout: '/r/a\n' });
  return Promise.resolve(typeof common === 'function' ? common() : common);
};

test('a failing rev-parse --git-common-dir keeps the previous value and marks the path unsure', async () => {
  const key = JSON.stringify([null, '/r/b']);
  const h = setup({ exec: gitExec({ common: { code: 128, stdout: '', stderr: 'fatal' } }) });
  h.view.git[key] = { name: 'b', repo: JSON.stringify([null, '/r/b/.git']), branch: 'dev' };
  const before = h.view.git[key];
  await h.view.check(key, h.cx);
  assert.equal(h.view.git[key], before);
  assert.ok(h.view.unsure.has(key));
  const fresh = JSON.stringify([null, '/r/c']);
  await h.view.check(fresh, h.cx);
  assert.notEqual(h.view.git[fresh]?.repo, JSON.stringify([null, '']));
});

test('a failing status after a good one keeps the branch', async () => {
  let fail = false;
  const key = JSON.stringify([null, '/r/a']);
  const h = setup({ exec: gitExec({ status: () => fail ? { code: 1, stdout: '', stderr: 'index.lock exists' } : { code: 0, stdout: STATUS } }) });
  await h.view.check(key, h.cx);
  assert.equal(h.view.git[key].branch, 'main');
  fail = true;
  await h.view.check(key, h.cx);
  assert.equal(h.view.git[key]?.branch, 'main');
  assert.ok(h.view.unsure.has(key));
});

test('refreshMachines records failures, keeps the list, and never overlaps', async () => {
  const h = setup();
  await h.flush();
  h.view.machines = [{ name: 'old' }];
  h.hcReply = { code: 1, stdout: '', stderr: 'boom' };
  h.view.refreshMachines(h.cx); await h.flush();
  assert.match(h.view.machinesError, /boom|exit code 1/);
  assert.deepEqual(h.view.machines, [{ name: 'old' }]);
  let finish; h.hcReply = () => new Promise(resolve => { finish = resolve; });
  const calls = h.hcCalls;
  h.view.refreshMachines(h.cx); h.view.refreshMachines(h.cx); await settle();
  assert.equal(h.hcCalls, calls + 1);
  finish({ code: 0, stdout: '{"machines":[{"name":"new"}]}' }); await h.flush();
  assert.equal(h.view.machinesError, null);
  assert.deepEqual(h.view.machines, [{ name: 'new' }]);
});

test('pruneGit drops git, checked and unsure entries for paths no longer in use', async () => {
  const h = setup({ exec: gitExec() });
  for (let i = 0; i < 10; i++) { const k = JSON.stringify([null, `/p/${i}`]); h.view.git[k] = null; h.view.checked[k] = 1; h.view.unsure.add(k); }
  h.spaces = [{ id: 's', folder: '/p/1', tabs: [] }];
  h.view.pruneGit();
  const kept = JSON.stringify([null, '/p/1']);
  assert.deepEqual(Object.keys(h.view.git), [kept]);
  assert.deepEqual(Object.keys(h.view.checked), [kept]);
  assert.deepEqual([...h.view.unsure], [kept]);
});

test('review: malformed machine list retains previous valid list', async () => {
  const h = setup(); await h.flush();
  h.view.machines = [{name: 'old'}];
  h.hcReply = { code: 0, stdout: '{}' };
  h.view.refreshMachines(h.cx); await h.flush();
  assert.deepEqual(h.view.machines, [{name: 'old'}]);
  assert.ok(h.view.machinesError);
});

test('an unsure path is listed top-level, not nested by its cached repo, and keeps its branch', async () => {
  const main = JSON.stringify([null, '/r/a']), wt = JSON.stringify([null, '/r/wt']);
  const h = setup({ exec: gitExec({ common: { code: 128, stdout: '', stderr: 'fatal' } }),
    spaces: [{ id: 's1', folder: '/r/a', tabs: [] }, { id: 's2', folder: '/r/wt', tabs: [] }] });
  h.view.git[main] = { name: 'a', branch: 'main', repo: JSON.stringify([null, '/r/a/.git']), linked: false };
  h.view.git[wt] = { name: 'a', branch: 'feat', repo: JSON.stringify([null, '/r/a/.git']), linked: true };
  assert.equal(h.view.ordered().find(r => r.w.id === 's2').tree, '└─');
  await h.view.check(wt, h.cx);
  assert.ok(h.view.unsure.has(wt));
  const rows = h.view.ordered();
  assert.deepEqual(rows.map(r => [r.w.id, r.tree]), [['s1', null], ['s2', null]]);
  assert.equal(rows[1].g.branch, 'feat');
});

test('refreshMachines recomputes stale flags on failure and on recovery', async () => {
  const h = setup(); await h.flush();
  const seen = [];
  h.view.updateStale = () => seen.push(h.view.machinesError);
  h.hcReply = { code: 1, stdout: '', stderr: 'boom' };
  h.view.refreshMachines(h.cx); await h.flush();
  h.hcReply = { code: 0, stdout: '{"machines":[]}' };
  h.view.refreshMachines(h.cx); await h.flush();
  assert.equal(seen.length, 2);
  assert.match(seen[0], /boom/);
  assert.equal(seen[1], null);
});

test('refreshMachines still notifies when the stale recompute throws', async () => {
  const h = setup(); await h.flush();
  let notified = 0; h.cx.notify = () => { notified++; };
  h.view.updateStale = () => { throw new Error('shared'); };
  h.hcReply = { code: 1, stdout: '', stderr: 'offline' };
  let rejected = null;
  const spawn = h.cx.spawn; h.cx.spawn = fn => { const t = spawn(fn); t?.catch?.(e => { rejected = e; }); return t; };
  h.view.refreshMachines(h.cx); await h.flush(); await settle();
  assert.match(h.view.machinesError, /offline/);
  assert.equal(h.view.machinesBusy, false);
  assert.equal(notified, 1);
  assert.equal(rejected, null);
});
