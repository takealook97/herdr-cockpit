import test from "node:test";
import assert from "node:assert/strict";
import { buildTree, canMoveTab, isAgentPane, isHeadPane, isObserverPane, isWorkerPane, orchIndexes } from "./model.js";
import { mergeHuds } from "./hub-model.js";

const pane = (terminal, extra = {}) => ({ pane: `p-${terminal}`, terminal, tab: "tab", program: { name: "Claude" }, ...extra });
const idx = (terminals, extra = {}) => orchIndexes({ orch: true, terminals, ...extra });

test("an agent pane with orch and no run is a Head, and stays one after its run disappears", () => {
  const terminals = [{ address: "t1", program: "claude-code" }];
  assert.equal(isHeadPane(pane("t1"), idx(terminals)), true);
  assert.equal(isHeadPane(pane("t1"), idx(terminals, { runs: [{ head_terminal: "t1" }] })), true);
  assert.equal(isHeadPane(pane("t1", { program: { name: "x", agent: true } }), idx([])), true);
});

test("workers by run map or by label are never Heads", () => {
  const terminals = [{ address: "t1", program: "codex" }];
  assert.equal(isWorkerPane(pane("t1"), idx(terminals, { runs: [{ workers: [{ terminal: "t1" }] }] })), true);
  assert.equal(isHeadPane(pane("t1"), idx(terminals, { runs: [{ workers: [{ terminal: "t1" }] }] })), false);
  for (const labels of [{ "orch.worker": "impl" }, { "orch.run": "r1" }]) {
    assert.equal(isHeadPane(pane("t1"), idx([{ address: "t1", program: "codex", labels }])), false);
  }
});

test("observers and voice terminals are not Heads", () => {
  for (const labels of [{ "hub.observer": "" }, { "hub.observer": "t9" }, { "nexus.voice": "1" }]) {
    const index = idx([{ address: "t1", program: "claude-code", labels }]);
    assert.equal(isObserverPane(pane("t1"), index), true);
    assert.equal(isHeadPane(pane("t1"), index), false);
  }
});

test("non-agent programs and machines without orch are not Heads", () => {
  assert.equal(isAgentPane(pane("t1"), idx([{ address: "t1", program: "vim" }])), false);
  assert.equal(isHeadPane(pane("t1"), idx([{ address: "t1", program: "vim" }])), false);
  assert.equal(isHeadPane(pane("t1"), orchIndexes({ orch: false, terminals: [{ address: "t1", program: "claude-code" }] })), false);
});

test("a remote pane follows its own machine's orch flag", () => {
  const merged = mergeHuds([
    { machine: null, data: { orch: false, terminals: [{ address: "t1", program: "claude-code" }] } },
    { machine: "box", data: { orch: true, terminals: [{ address: "t2", program: "codex" }] } },
  ]);
  assert.deepEqual(merged.orchMachines, ["box"]);
  const index = orchIndexes(merged);
  assert.equal(isHeadPane(pane("t1"), index), false);
  assert.equal(isHeadPane(pane("box/t2"), index), true);
});

test("tree rows carry the Head flag with an alias; drag guards ignore it", () => {
  const orch = { orch: true, terminals: [{ address: "t1", program: "claude-code" }] };
  const rows = buildTree({ spaces: [{ id: "s", name: "S", tabs: [{ id: "tab", name: "T" }] }], panes: [pane("t1")],
    orch, aliases: { "space-tree.alias.pane.t1": "Lead" } });
  const row = rows.find(r => r.kind === "pane");
  assert.equal(row.head, true); assert.equal(row.name, "Lead");
  assert.deepEqual(canMoveTab({ tab: { id: "tab" }, panes: [pane("t1")], orchIndex: orchIndexes(orch),
    fromSpace: "s", toSpace: "s2" }), { ok: true });
});

test("H1: a helper entry whose labels could not be read is not a Head and blocks the tab move", () => {
  const terminals = [{ address: "t1", program: "codex", labels_unknown: true }];
  assert.equal(isHeadPane(pane("t1"), idx(terminals)), false);
  assert.deepEqual(canMoveTab({ tab: { id: "tab" }, panes: [pane("t1")], orchIndex: idx(terminals), fromSpace: "s", toSpace: "s2" }),
    { ok: false, reason: "Could not read this tab's terminal labels; try again shortly." });
  const stale = orchIndexes({ orch: true, stale: true, terminals: [] });
  const agent = pane("t1", { program: { name: "Codex", agent: true } });
  assert.equal(isHeadPane(agent, stale), false);
  assert.equal(canMoveTab({ tab: { id: "tab" }, panes: [agent], orchIndex: stale, fromSpace: "s", toSpace: "s2" }).ok, false);
  assert.equal(isHeadPane(pane("t1"), idx([{ address: "t1", program: "codex", labels: {} }])), true);
});

test("H3: a pane whose program says it is not an agent ignores an older helper entry", () => {
  const terminals = [{ address: "t1", program: "codex" }];
  const shell = pane("t1", { program: { key: "zsh", name: "Zsh", shell: true, agent: false } });
  assert.equal(isAgentPane(shell, idx(terminals)), false);
  assert.equal(isHeadPane(shell, idx(terminals)), false);
  assert.equal(isHeadPane(pane("t1", { program: { name: "x", shell: true } }), idx(terminals)), false);
  assert.equal(isHeadPane(pane("t1"), idx(terminals)), true);
});

test("H4: tree rows record whether the pane name came from an alias", () => {
  const orch = { orch: true, terminals: [{ address: "t1", program: "claude-code" }] };
  const tree = aliases => buildTree({ spaces: [{ id: "s", name: "S", tabs: [{ id: "tab", name: "T" }] }], panes: [pane("t1")], orch, aliases })
    .find(r => r.kind === "pane");
  const aliased = tree({ "space-tree.alias.pane.t1": "head" });
  assert.equal(aliased.name, "head"); assert.equal(aliased.alias, true);
  assert.equal(tree({}).alias, false);
});

test("H5: labels_unknown only affects agent panes on a machine with orch", () => {
  const move = (p, index) => canMoveTab({ tab: { id: "tab" }, panes: [p], orchIndex: index, fromSpace: "s", toSpace: "s2" });
  const vim = [{ address: "t1", program: "vim", labels_unknown: true }];
  const vimPane = pane("t1", { program: { name: "Vim" } });
  assert.equal(isHeadPane(vimPane, idx(vim)), false);
  assert.deepEqual(move(vimPane, idx(vim)), { ok: true });
  const agent = [{ address: "t1", program: "codex", labels_unknown: true }];
  const noOrch = orchIndexes({ orch: false, terminals: agent });
  assert.equal(isHeadPane(pane("t1"), noOrch), false);
  assert.deepEqual(move(pane("t1"), noOrch), { ok: true });
  const staleNoOrch = orchIndexes({ orch: false, stale: true, terminals: [] });
  assert.deepEqual(move(pane("t1", { program: { name: "Codex", agent: true } }), staleNoOrch), { ok: true });
  const merged = orchIndexes(mergeHuds([{ machine: "box", data: { orch: false, terminals: [{ address: "t2", program: "codex", labels_unknown: true }] } }]));
  assert.deepEqual(move(pane("box/t2"), merged), { ok: true });
  assert.equal(move(pane("t1"), idx(agent)).ok, false);
});
