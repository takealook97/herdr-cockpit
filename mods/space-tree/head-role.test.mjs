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
