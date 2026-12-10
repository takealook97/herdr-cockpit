import test from "node:test";
import assert from "node:assert/strict";
import { assignSectionColors, SECTION_PALETTE, tabIconColor, aggregateStatus, hubRowStatus, machineConnected, rowDisplay, buildTree, paneName, paneSub, foldDefault, pruneFolded, orchIndexes, aliasKey, machineId, renameAction, rowId } from "./model.js";

function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("stored rail colors never change, new spaces prefer unused colors", () => {
  for (const seed of [1, 2, 3, 42, 1234]) {
    const assign = (ids, stored) => assignSectionColors(ids, stored, SECTION_PALETTE, seededRng(seed));
    const stored = { a: SECTION_PALETTE[0], b: SECTION_PALETTE[0] };
    assert.deepEqual(assign(["a", "b"], stored), stored);
    const inserted = assign(["new", "a", "b"], stored);
    assert.equal(inserted.a, stored.a);
    assert.equal(inserted.b, stored.b);
    assert.notEqual(inserted.new, SECTION_PALETTE[0]);
    const many = Array.from({ length: 25 }, (_, i) => `space${i}`);
    const assigned = assign(many, {});
    for (const id of many) assert.ok(SECTION_PALETTE.includes(assigned[id]));
    const usage = SECTION_PALETTE.map(c => many.filter(id => assigned[id] === c).length);
    assert.ok(Math.max(...usage) - Math.min(...usage) <= 1);
    const withX = assign(["x", ...many], assigned);
    for (const id of many) assert.equal(withX[id], assigned[id]);
    const counts = SECTION_PALETTE.map(c => many.filter(id => assigned[id] === c).length);
    assert.equal(counts[SECTION_PALETTE.indexOf(withX.x)], Math.min(...counts));
    const all = assign(many.slice(0, 10), {});
    assert.equal(new Set(Object.values(all)).size, 10);
  }
});

test("old theme-key rail colors are re-assigned once to palette colors", () => {
  const ids = ["a", "b", "c"];
  const migrated = assignSectionColors(ids, { a: "ansi6", b: "ansi3", c: "ansi4" });
  for (const id of ids) assert.ok(SECTION_PALETTE.includes(migrated[id]), id);
  assert.deepEqual(assignSectionColors(ids, migrated), migrated);
});

test("rail palette is dark-mode jewel tones, not pastel", () => {
  const lightness = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255); return (Math.max(r, g, b) + Math.min(r, g, b)) / 2; };
  assert.equal(SECTION_PALETTE.length, 10);
  for (const c of SECTION_PALETTE) { assert.match(c, /^#[0-9a-f]{6}$/); assert.ok(lightness(c) >= 0.25 && lightness(c) <= 0.6, c); }
});

test("an agent pane on a machine with orch is a Head whether or not a run is active", () => {
  const p = pane("p", "tab", { terminal: "agent" });
  const terminals = [{ address: "agent", program: "codex" }];
  assert.equal(paneName(p, 0, orchIndexes({ orch: true, terminals })), "head");
  assert.equal(paneName(p, 0, orchIndexes({ orch: false, terminals })), "codex");
  const rows = buildTree({ spaces: [{ id: "s", name: "S", tabs: [{ id: "tab", name: "T" }] }], panes: [p], orch: { orch: true, terminals } });
  const row = rows.find(r => r.kind === "pane");
  assert.equal(row.head, true); assert.equal(row.name, "head"); assert.equal(row.orch, false);
  const worker = orchIndexes({ orch: true, terminals, runs: [{ head_terminal: "agent", workers: [{ terminal: "agent", name: "w1" }] }] });
  assert.equal(paneName(p, 0, worker), "w1");
  assert.equal(paneName(p, 0, worker, { "space-tree.alias.pane.agent": "Mine" }), "Mine");
});

test("pane model falls back to last resolved model", () => {
  const p = pane("p", "tab", { terminal: "agent" });
  const idx = orchIndexes({ terminals: [{ address: "agent", model: "" }], lastModel: { agent: { model: "claude-opus", effort: "high" } } });
  assert.equal(paneSub(p, idx), "claude-opus-high");
  idx.terminals.agent.model = "claude-sonnet";
  assert.equal(paneSub(p, idx), "claude-sonnet");
});

const pane = (id, tab = "tab", extra = {}) => ({ pane: id, terminal: `t-${id}`, tab, program: { name: "Codex" }, status: "working", ...extra });
const sp = (id, tabs = [], extra = {}) => ({ id, name: id, tabs, ...extra });
const tab = id => ({ id, name: id });
const orch = { runs: [{ workspace: "repo", tab: "tab", mode: "full", head_terminal: "head",
  workers: [{ terminal: "worker", name: "impl", label: "Impl", model: "gpt-6-luna", effort: "high", status: "done" },
    { terminal: "review", name: "review", label: "Review", status: "prompted" }] }],
  terminals: [{ address: "argv", model: "gpt-6.1-sol", effort: "low" }] };
const index = orchIndexes(orch);

test("unchanged rename is a no-op for automatic/custom names and aliases", () => {
  for (const kind of ["space", "tab", "machine", "pane"]) {
    for (const named of [false, true]) {
      assert.equal(renameAction(kind, "Shown name", "  Shown name  ", named), null);
      assert.equal(renameAction(kind, "", "  ", named), null);
    }
  }
});

test("rename restores automatic names, clears aliases, or applies trimmed text", () => {
  for (const kind of ["space", "tab"]) {
    for (const named of [false, true]) {
      assert.deepEqual(renameAction(kind, "Shown", "  ", named), { command: `${kind}.rename`, args: { name: "" } });
      assert.deepEqual(renameAction(kind, "Shown", " New ", named), { command: `${kind}.rename`, args: { name: "New" } });
    }
  }
  for (const kind of ["machine", "pane"]) {
    assert.deepEqual(renameAction(kind, "Shown", "", true), { alias: kind, value: null });
    assert.deepEqual(renameAction(kind, "Shown", " New ", false), { alias: kind, value: "New" });
  }
});

test("inactive folded repo still lists child worktree and active worktree tabs", () => {
  const spaces = [sp("repo", [tab("repo-tab")]), sp("wt", [tab("wt-tab")], { parentId: "repo", active: true })];
  const folded = { [rowId("space", "repo")]: true };
  const rows = buildTree({ spaces, folded });
  assert.deepEqual(rows.map(r => r.id), [null, "repo", "wt", "wt-tab"]);
  assert.equal(rows.find(r => r.id === "repo").open, false);
  assert.equal(rows.find(r => r.id === "wt").open, true);
  assert.equal(rows.find(r => r.id === "wt").active, true);
  assert.deepEqual(buildTree({ spaces, activeSpaceId: "elsewhere", folded: { ...folded, [rowId("space", "wt")]: true } }).map(r => r.id), [null, "repo", "wt"]);
});

test("only shown space's active tab and focused pane are highlighted", () => {
  const rows = buildTree({ spaces: [sp("shown", [{ ...tab("t1"), active: true }]), sp("other", [{ ...tab("t2"), active: true }])],
    panes: [pane("p1", "t1", { focused: true }), pane("p2", "t2", { focused: true })],
    activeSpaceId: "shown", folded: { "space:other": false } });
  assert.deepEqual(rows.filter(r => r.active).map(r => r.id), ["shown", "t1", "p1"]);
});

test("pane subtitle uses position when model unknown and argv when worker model empty", () => {
  assert.equal(paneSub(pane("p"), index, 2), "sub 2");
  assert.equal(paneSub(pane("p", "tab", { terminal: "argv" }), {
    ...index, workers: { argv: { model: "", effort: "high" } }
  }, 2), "gpt-6.1-sol-low");
  assert.equal(paneSub(pane("p", "tab", { terminal: "argv" }), {
    terminals: { argv: { model: "", effort: "high" } }
  }, 2), "sub 2");
  const rows = buildTree({ spaces: [sp("s", [tab("tab")])], activeSpaceId: "s", panes: [pane("a"), pane("b")] });
  assert.deepEqual(rows.filter(r => r.kind === "pane").map(r => [r.name, r.sub]), [
    ["codex", "main"], ["codex", "sub 1"]]);
});

test("pane naming precedence: alias, worker, Head, main, sub and fallback", () => {
  const w = pane("p", "tab", { terminal: "worker" });
  assert.equal(paneName(w, 0, index, { [aliasKey("pane", "worker")]: "내 이름" }), "내 이름");
  assert.equal(paneName(w, 0, index), "impl");
  assert.equal(paneName(pane("p", "tab", { terminal: "head", program: { name: "Codex", agent: true } }), 0,
    orchIndexes({ ...orch, orch: true })), "head");
  assert.equal(paneName(pane("p", "tab", { terminal: "head" }), 0, index), "codex");
  assert.equal(paneName(pane("p"), 0, index), "codex");
  assert.equal(paneName(pane("p"), 1, index), "codex");
  assert.equal(paneName(pane("p"), 4, index), "codex");
  assert.equal(paneName({ terminal: null, mod: "files" }), "files");
  assert.equal(paneName({}), "terminal");
  assert.equal(paneName(w, 0, index, { [aliasKey("pane", "worker")]: "" }), "impl");
});

test("pane detail uses worker model, argv model, then position", () => {
  assert.equal(paneSub(pane("p", "tab", { terminal: "worker" }), index), "gpt-6-luna-high");
  assert.equal(paneSub(pane("p", "tab", { terminal: "argv", status: "blocked" }), index), "gpt-6.1-sol-low");
  assert.equal(paneSub(pane("p", "tab", { terminal: "head" }), index), "main");
  assert.equal(paneSub({ status: null }), "main");
});

test("machines local first, remote alphabetic; preserve shipped space and tab/pane order", () => {
  const rows = buildTree({ machines: [{ name: "z/host" }, { name: "a" }], spaces: [
    sp("b", [tab("tb"), tab("ta")]), sp("a"), sp("z/host/s", [], { machine: "z/host" })],
    panes: [pane("2", "tb"), pane("1", "tb")], activeSpaceId: "b" });
  assert.deepEqual(rows.filter(r => r.kind === "machine").map(r => r.id), [null, "a", "z/host"]);
  assert.deepEqual(rows.filter(r => r.kind === "space").map(r => r.id), ["b", "a", "z/host/s"]);
  assert.deepEqual(rows.filter(r => r.kind === "tab").map(r => r.id), ["tb", "ta"]);
  assert.deepEqual(rows.filter(r => r.kind === "pane").map(r => r.id), ["2", "1"]);
  assert.deepEqual(rows.filter(r => r.kind === "pane").map(r => r.depth), [3, 3]);
});

test("shipped ordered worktrees nest under repo; folded parent hides only its tabs", () => {
  const spaces = [{ w: sp("repo", [tab("tab")]), i: 2, g: { name: "repo" } },
    { w: sp("wt", [tab("wt-tab")]), i: 0, tree: "└─" }, { w: sp("other"), i: 1 }];
  const input = { spaces, activeSpaceId: "repo", folded: { "space:wt": false }, panes: [pane("p", "wt-tab")] };
  const rows = buildTree(input);
  assert.deepEqual(rows.map(r => r.id), [null, "repo", "tab", "wt", "wt-tab", "p", "other"]);
  const child = rows.find(r => r.id === "wt");
  assert.equal(child.depth, 2); assert.equal(child.data.parentId, "repo"); assert.equal(child.guide, "└");
  assert.equal(rows.find(r => r.id === "repo").data.order, 2);
  assert.deepEqual(buildTree({ ...input, folded: { [rowId("space", "repo")]: true, [rowId("space", "wt")]: true } }).map(r => r.id), [null, "repo", "wt", "other"]);
});

test("defaults open machines, spaces and tabs; explicit fold values win", () => {
  assert.equal(foldDefault("machine", "local", "s"), false);
  assert.equal(foldDefault("space", "s", "s"), false);
  assert.equal(foldDefault("space", "other", "s"), false);
  assert.equal(foldDefault("tab", "t", "s"), false);
  const input = { spaces: [sp("s", [tab("t")]), sp("other", [tab("o")])], activeSpaceId: "s" };
  assert.deepEqual(buildTree(input).filter(r => r.kind === "tab").map(r => r.id), ["t", "o"]);
  assert.deepEqual(buildTree({ ...input, folded: { "space:s": true, "space:other": false } }).filter(r => r.kind === "tab").map(r => r.id), ["o"]);
  assert.equal(buildTree({ ...input, folded: { [machineId(null)]: true } }).length, 1);
});

test("prune removes dead keys and preserves explicit open/closed states without mutation", () => {
  const folded = { "space:gone": true, "tab:live": false, "machine:r/host": true };
  assert.deepEqual(pruneFolded(folded, ["tab:live", "machine:r/host"]), { "tab:live": false, "machine:r/host": true });
  assert.equal(Object.keys(folded).length, 3);
});

test("run data retains Head naming and drag guard without a tab badge", () => {
  const rows = buildTree({ spaces: [sp("repo", [tab("tab")])], activeSpaceId: "repo", orch: { ...orch, orch: true },
    panes: [pane("head-pane", "tab", { terminal: "head", focused: true, program: { name: "Codex", agent: true } })] });
  assert.equal(rows.find(r => r.kind === "space").badge, undefined);
  assert.equal(rows.find(r => r.kind === "tab").badge, undefined);
  const head = rows.find(r => r.kind === "pane");
  assert.equal(head.name, "head"); assert.equal(head.active, true);
  assert.equal(head.guide, "└");
  assert.equal(orchIndexes({ runs: [{ tab: "zero", workers: [] }] }).tabs.zero, true);
});

test("row display shows folded counts and appropriate dots and add button", () => {
  for (const count of [0, 1, 2, 3]) for (const open of [true, false]) {
    const display = rowDisplay({ kind: "tab", count, open });
    assert.equal(display.count, !open && count >= 2 ? `· ${count}` : "");
    assert.equal(display.dot, !open);
  }
  for (const open of [true, false]) assert.equal(rowDisplay({ kind: "space", open }).dot, !open);
  assert.equal(rowDisplay({ kind: "pane" }).dot, true);
  for (const connected of [true, false]) for (const hovered of [true, false]) {
    const display = rowDisplay({ kind: "machine" }, connected, hovered);
    assert.equal(display.dot, !connected);
    assert.equal(display.add, connected && hovered);
  }
});

test("machine connection logic preserves local, connected, ready and offline states", () => {
  assert.equal(machineConnected({ id: null, data: {} }), true);
  assert.equal(machineConnected({ id: "remote", data: {} }, { state: "connected" }), true);
  assert.equal(machineConnected({ id: "remote", data: { layout: "ready" } }), true);
  assert.equal(machineConnected({ id: "remote", data: { layout: "unavailable" } }, { state: "asleep" }), false);
});

test("folded space and tab statuses aggregate pane states in priority order", () => {
  assert.equal(aggregateStatus([]), "idle");
  for (const [statuses, expected] of [[["idle", "done"], "done"], [["done", "working"], "working"],
    [["working", "blocked"], "blocked"], [["unknown"], "idle"]]) assert.equal(aggregateStatus(statuses), expected);
  const input = { spaces: [sp("s", [tab("t"), tab("other")])], activeSpaceId: "s",
    panes: [pane("a", "t", { status: "done" }), pane("b", "t", { status: "working" }),
      pane("c", "other", { status: "blocked" })], folded: { "tab:t": true } };
  let rows = buildTree(input);
  assert.equal(rows.find(r => r.id === "s").status, "blocked");
  assert.equal(rows.find(r => r.id === "t").status, "working");
  assert.equal(rowDisplay(rows.find(r => r.id === "t")).count, "· 2");
  rows = buildTree({ ...input, folded: { "space:s": true } });
  assert.equal(rows.find(r => r.id === "s").status, "blocked");
});

test("remote identifiers containing slashes match whole addresses and aliases", () => {
  const address = "remote/host/t1", machine = "remote/host";
  const rows = buildTree({ machines: [{ name: machine }], activeSpaceId: "remote/host/sp", spaces: [
    sp("remote/host/sp", [tab("remote/host/tb")], { machine })], panes: [pane("remote/host/p", "remote/host/tb", { terminal: address })],
    aliases: { [aliasKey("machine", machine)]: "서버", [aliasKey("pane", address)]: "원격 작업" },
    orch: { runs: [{ head_terminal: address }], terminals: [{ address, model: "remote-model" }] } });
  assert.equal(rows.find(r => r.kind === "machine" && r.id === machine).name, "서버");
  const row = rows.find(r => r.kind === "pane");
  assert.equal(row.name, "원격 작업"); assert.equal(row.id, "remote/host/p");
  assert.equal(row.sub, "remote-model");
});

test("local computer fold key cannot collide with a remote named local", () => {
  assert.notEqual(machineId(null), machineId("local"));
  const rows = buildTree({ machines: [{ name: "local" }], spaces: [sp("remote", [], { machine: "local" })],
    folded: { [machineId(null)]: true } });
  assert.equal(rows.find(r => r.id === "remote").kind, "space");
});

test("tab icon color follows active state and actionable status", () => {
  for (const status of ["working", "blocked", "idle", undefined]) {
    assert.equal(tabIconColor(status, true), "foreground");
    assert.equal(tabIconColor(status, false), ["working", "blocked"].includes(status) ? status : "muted");
  }
});

test("section ownership follows the repository through worktrees, tabs and panes", () => {
  const rows = buildTree({ spaces: [sp("repo", [tab("rt")]), sp("wt", [tab("wt-tab")], { parentId: "repo" }), sp("other", [tab("ot")])],
    panes: [pane("rp", "rt"), pane("wp", "wt-tab"), pane("op", "ot")] });
  assert.deepEqual(rows.map(r => [r.id, r.sectionColorKey, r.sectionDepth]), [
    [null, undefined, undefined], ["repo", "repo", 1], ["rt", "repo", 1], ["rp", "repo", 1],
    ["wt", "repo", 1], ["wt-tab", "repo", 1], ["wp", "repo", 1],
    ["other", "other", 1], ["ot", "other", 1], ["op", "other", 1]]);
});


test("vanilla agents retain program names without a run", () => {
  const p = pane("p", "tab", { terminal: "argv", program: { name: "Codex" } });
  assert.equal(paneName(p, 0, index), "codex");
  assert.equal(paneSub(p, index), "gpt-6.1-sol-low");
});

test("hub view suppresses normal tab selection and exposes header count and head labels", () => {
  const input = { spaces: [{ id: "s", name: "Project", active: true,
    tabs: [{ id: "tb", name: "Review", active: true }] }],
    hub: { active: true, terminal: "t1", heads: [
      { address: "t1", spaceName: "Project", tabName: "Review", status: "working" },
    ] } };
  const rows = buildTree(input);
  assert.equal(rows.find(r => r.key === "hub-entry").count, 1);
  const head = rows.find(r => r.key === "hub-head:t1");
  assert.equal(head.spaceName, "Project");
  assert.equal(head.tabName, "Review");
  assert.equal(head.active, true);
  assert.equal(rows.find(r => r.kind === "tab").active, false);
  assert.equal(buildTree({ ...input, hub: { ...input.hub, active: false } })
    .find(r => r.kind === "tab").active, true);
});


test("hub row status aggregates only panes in the Head tab", () => {
  const head = { address: "head", tab: "target" };
  const headPane = pane("head", "target", { status: "idle" });
  const worker = pane("worker", "target", { status: "working" });
  const other = pane("other", "other", { status: "blocked" });
  assert.equal(hubRowStatus(head, [headPane, worker, other]), "working");
  assert.equal(hubRowStatus(head, [headPane, { ...worker, status: "blocked" }]), "blocked");
  assert.equal(hubRowStatus(head, [headPane, { ...worker, status: "idle" }, other]), "idle");
  assert.equal(hubRowStatus(head, [{ ...headPane, status: "done" }, worker]), "working");
  const rows = buildTree({ panes: [headPane, worker, other], hub: { heads: [head] } });
  assert.equal(rows.find(row => row.key === "hub-head:head").status, "working");
});

test("settled remote spaces disappear unless they contain visible descendants", () => {
  const hidden = id => ({ ...tab(id), settled: true });
  const spaces = [sp("local", [hidden("lt")]),
    sp("gone", [hidden("gt")], { machine: "remote" }),
    sp("parent", [hidden("pt")], { machine: "remote" }),
    sp("hidden-child", [hidden("hc")], { machine: "remote", parentId: "parent" }),
    sp("visible-child", [tab("vc")], { machine: "remote", parentId: "parent" }),
    sp("empty", [], { machine: "remote" }),
    sp("mixed", [hidden("mt1"), tab("mt2")], { machine: "remote" })];
  const input = { machines: [{ name: "remote" }, { name: "other" }], spaces };
  let rows = buildTree(input);
  assert.deepEqual(rows.map(r => r.id), [null, "local", "lt", "other", "remote", "parent", "visible-child", "vc", "empty", "mixed", "mt2"]);
  assert.equal(rows.find(r => r.id === "visible-child").guide, "└");
  spaces[1].tabs[0].settled = false;
  rows = buildTree(input);
  assert.ok(rows.find(r => r.id === "gone"));
  assert.ok(rows.find(r => r.id === "gt"));
  assert.deepEqual(spaces.at(-1).tabs.map(t => t.id), ["mt1", "mt2"]);
});

test("current terminal model and effort override stale worker launch metadata", () => {
  const p = pane("p", "tab", { terminal: "agent", status: "idle" });
  const idx = orchIndexes({ runs: [{ workers: [{ terminal: "agent", model: "launch", effort: "high" }] }],
    terminals: [{ address: "agent", model: "current", effort: "low" }] });
  assert.equal(paneSub(p, idx), "current-low");
  idx.terminals.agent.effort = "max";
  assert.equal(paneSub(p, idx), "current-max");
  idx.terminals.agent = { model: "" };
  assert.equal(paneSub(p, idx), "launch-high");
  idx.lastModel.agent = { model: "resolved", effort: "max" };
  assert.equal(paneSub(p, idx), "resolved-max");
});

test("nexus row sits directly before hub-entry, only under This computer", () => {
  const input = { machines: [{ name: "box", layout: "ready" }], spaces: [{ id: "s", name: "P", tabs: [] }],
    hub: { heads: [] }, nexus: { open: true, last: { label: "a · b", at: 5 } } };
  const rows = buildTree(input), at = rows.findIndex(r => r.key === "nexus-entry");
  assert.equal(rows[at + 1].key, "hub-entry");
  assert.equal(rows.filter(r => r.nexus).length, 1);
  const row = rows[at];
  assert.equal(row.hub, true); assert.equal(row.nexus, true); assert.equal(row.foldable, false);
  assert.equal(row.active, true); assert.deepEqual(row.last, { label: "a · b", at: 5 });
  assert.equal(buildTree({ ...input, nexus: undefined }).find(r => r.nexus).active, false);
  assert.equal(buildTree({ ...input, hub: undefined }).some(r => r.nexus), false);
});


test('cached models are hidden only for shell programs', () => {
  const index = { lastModel: { t: { model: 'opus', programKey: 'claude', at: 100 } } };
  const sub = program => paneSub({ terminal: 't', program }, index);
  for (const key of ['shell', 'zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'nu', 'pwsh', 'powershell', 'cmd']) {
    assert.equal(sub({ key }), 'main', key);
    assert.equal(sub({ name: key.toUpperCase() }), 'main', key);
  }
  for (const program of [undefined, { key: 'program' }, { key: 'codex' },
    { key: 'custom', name: 'bash', icon: 'icons/shell.svg', agent: false }]) {
    assert.equal(sub(program), 'opus');
  }
});
