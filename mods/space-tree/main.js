import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { spaces, machines, panes, terminals, run, exec, shared, setShared, theme, openOverlay, closeOverlay, nextCommand, props, notify } from "herdr";
import Plumbing from "./plumbing.js";
import Hub from "./hub.js";
import { mergeHuds, hudDataProblem, snapshotProblem } from "./hub-model.js";
import { createPollGate, withTimeout, HUD_EXEC_TIMEOUT_MS, pollFailureReason, summarizePollFailures } from "./poll.js";
import { buildTree, aliasKey, machineId, rowId, pruneFolded, assignSectionColors, SECTION_PALETTE } from "./model.js";
import { clearDrag, beginTabDrag, hoverTabTarget, dropTab } from "./drag.js";
import { treeRow, hubRow, nexusRow } from "./rows.js";
import { initRename, startRename, finishRename, renameId } from "./rename.js";
import { menuView } from "./tree-menu.js";

const NEXUS_DIALOG_W = 640, NEXUS_DIALOG_H = 420, NEXUS_HEADER_PX = 26;
const NEXUS_HEARTBEAT_MS = 2500, NEXUS_OPEN_GRACE_MS = 1500, NEXUS_RECORD_MS = 400;
// Never throws: a Symbol or a throwing message getter still yields text.
const describeError = e => {
  try { return String(e?.message ?? e); } catch { return "unknown error"; }
};
const formatAge = ms => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
};
const HUD = ["-c", 'exec "$HOME/.local/bin/herdr-hud" "$@"', "hud"];

// The local helper's error keeps its own text; a remote one is prefixed with its machine.
const orchErrorText = (machine, reason) => machine == null ? reason : `${machine}: ${reason}`;

export default class SpaceTree extends Plumbing {
  init(p, cx) {
    this.handle = cx.focus_handle();
    initRename(this);
    if (props()?.treeMenu) { this.handle.focus(); return; }
    super.init(p, cx);
    this.cx = cx;
    try { this.treeFolded = JSON.parse(localStorage.getItem("tree.folded") ?? "{}"); } catch { this.treeFolded = {}; }
    this.pollGate = createPollGate();
    this.hudInflight = new Map();
    this.pollFailures = new Map();
    this.orch = {};
    this.lastModel = {};
    this.lastSuccess = new Map();
    this.orchError = null;
    this.hudStale = false;
    this.orchStale = false;
    this.batchError = null;
    this.orchLoaded = false;
    try { setShared("hub.stale", false); } catch {}
    this.highlight = null;
    this.hub = new Hub();
    this.hub.init(p, cx);
    this.refreshOrch(cx);
    cx.timer.every(3000, cx => this.refreshOrch(cx));
    cx.timer.every(60000, cx => this.prune(cx));
    cx.spawn(async cx => {
      for (;;) {
        const command = await nextCommand();
        if (command == null || this.closed) break;
        try {
          if (command === "focus") this.handle.focus();
          else if (command === "hub") this.hub.toggle(cx);
          else if (command === "hub-close") this.hub.hide(cx);
          else if (["go-left", "go-right", "go-up", "go-down"].includes(command)) this.hub.go(command.slice(3));
          else if (command === "zoom") this.hub.zoom(cx);
          else if (command === "source") this.hub.source(cx);
          else if (command === "nexus") this.toggleNexus(false);
          else if (command === "nexus-listen") this.toggleNexus(true);
        } catch (error) { notify({ title: "hub", body: String(error), level: "error" }); }
        cx.notify();
      }
    });
  }

  refreshOrch(cx) {
    const token = this.pollGate.begin();
    // Retire left machines even while the gate is held by an earlier batch.
    if (!token) { this.trySyncMachines(); return; }
    cx.spawn(async cx => {
      try {
        const names = this.syncMachines();
        // Results are keyed by machine and the generation the poll guard used.
        const generations = names.map(machine => this.machineGen.get(machine));
        const results = await Promise.all(names.map(machine => this.pollMachine(cx, machine, token)));
        this.applyOrch(cx, names, results, token, generations);
      } catch (error) {
        if (this.pollGate.isCurrent(token)) {
          this.batchError = pollFailureReason(error);
          try { this.updateStale(); setShared("hub.lastError", this.lastErrorText("poll failed: " + this.batchError)); } catch {}
        }
      } finally {
        this.pollGate.end(token);
        cx.notify();
      }
    });
  }

  machineNames() {
    return [...new Set([null, ...machines().map(m => m.name), ...spaces().map(s => s.machine ?? null)])];
  }

  // Track a generation per machine that grows each time it enters the set, and
  // drop retired machines' failures, snapshots, warning and orchError at once.
  syncMachines() {
    const names = this.machineNames();
    this.machineGen ??= new Map();
    this.machineGenNext ??= 0;
    for (const machine of [...this.machineGen.keys()]) if (!names.includes(machine)) this.machineGen.delete(machine);
    for (const machine of names) if (!this.machineGen.has(machine)) this.machineGen.set(machine, ++this.machineGenNext);
    let pruned = false;
    for (const machine of [...this.pollFailures.keys()]) if (!names.includes(machine)) { this.pollFailures.delete(machine); pruned = true; }
    if (pruned) {
      this.refreshOrchError();
      this.updateStale();
    }
    const snapshots = this.hub?.snapshots;
    if (snapshots) for (const machine of [...snapshots.keys()]) if (!names.includes(machine)) snapshots.delete(machine);
    return names;
  }

  // A machine list failure here is reported by the next poll batch instead.
  trySyncMachines() {
    try { this.syncMachines(); } catch {}
  }

  // A result is dropped unless its machine is still present with the attempt's generation.
  isRetired(machine, generation) {
    this.syncMachines();
    return this.machineGen.get(machine) !== generation;
  }

  async pollMachine(cx, machine, token) {
    const startedAt = Date.now();
    this.machineGen ??= new Map();
    if (!this.machineGen.has(machine)) this.syncMachines();
    const generation = this.machineGen.get(machine);
    // Keyed by generation: a re-added machine is not blocked by its old exec.
    const key = `${machine ?? ""}#${generation}`, previous = this.hudInflight.get(key);
    // The host cannot cancel exec, so a timed-out poll keeps its guard; keep its cause too.
    if (previous) {
      if (!this.pollFailures.has(machine)) { this.pollFailures.set(machine, "previous poll still running"); this.updateStale(); }
      return false;
    }
    const attempt = { startedAt };
    this.hudInflight.set(key, attempt);
    const release = () => {
      if (this.hudInflight.get(key) === attempt) this.hudInflight.delete(key);
    };
    let pending;
    try {
      pending = exec("sh", [...HUD, "panes"], { on: machine || undefined });
      const settled = pending.finally(release);
      settled.catch(() => {});
      const r = await withTimeout(settled, HUD_EXEC_TIMEOUT_MS, ms => cx.sleep(ms));
      if (r.code !== 0) throw new Error(`exit code ${r.code}`);
      let data;
      try { data = JSON.parse(r.stdout); } catch { throw new Error("invalid JSON"); }
      if (!data || typeof data !== "object") throw new Error("bad hud data");
      if (typeof data.error === "string" && data.error) throw new Error(data.error);
      if (data.error) throw new Error("bad hud data");
      const problem = hudDataProblem(data);
      if (problem) throw new Error(`bad hud data: ${problem}`);
      const observed = new Map(panes().map(p => [p.terminal, p.program?.key]));
      const qualify = id => !id || !machine || id.includes("/") ? id : `${machine}/${id}`;
      const at = Date.now();
      for (const info of [...data.terminals, ...data.runs.flatMap(run => run.workers ?? [])]) {
        const key = observed.get(qualify(info.address ?? info.terminal));
        const reported = info.program?.replace(/-code$/, "");
        info.programKey = !reported || reported === key?.replace(/-code$/, "") ? key : info.program;
        info.at = at;
      }
      if (this.isRetired(machine, generation)) return null;
      if (this.pollGate.isCurrent(token)) this.recordSuccess(machine, data, at);
      return true;
    } catch (error) {
      if (!pending) release();
      if (this.isRetired(machine, generation)) return null;
      if (this.pollGate.isCurrent(token)) this.recordFailure(machine, pollFailureReason(error));
      return false;
    }
  }

  recordSuccess(machine, data, at) {
    // A snapshot that cannot merge alone fails only its machine and keeps the last good one.
    const problem = snapshotProblem({ machine, data });
    if (problem) return this.recordFailure(machine, `bad hud data: ${problem}`);
    this.hub.snapshots.set(machine, { machine, data });
    // Merge this machine's result into the move guard's index before lifting its failure.
    this.orch = { ...mergeHuds([...this.hub.snapshots.values()]), lastModel: this.lastModel };
    this.pollFailures.delete(machine);
    this.lastSuccess.set(machine, at);
    this.refreshOrchError();
    this.updateStale();
    if (machine != null) return;
    setShared("hud.panes.local", { ...data, at });
  }

  // orchError names the latest remaining failure; the warning reads pollFailures directly.
  refreshOrchError() {
    const left = [...this.pollFailures].pop();
    this.orchError = left ? orchErrorText(...left) : null;
  }

  recordFailure(machine, reason) {
    this.pollFailures.set(machine, reason);
    this.orchError = orchErrorText(machine, reason);
    this.updateStale();
  }

  // The only writer of hudStale, orchStale and hub.stale (after init).
  // hudStale: HUD poll failures only; the tab-move guard reads it, so a machine
  // list failure never blocks moves. orchStale and hub.stale drive the display:
  // hudStale or a machine list error, the same inputs staleText() reads.
  updateStale() {
    this.hudStale = this.pollFailures.size > 0 || this.batchError != null;
    this.orchStale = this.hudStale || !!this.machinesError;
    // A failed shared write must not abort the caller; the next recompute writes again.
    // Its cause is kept for lastErrorText() and cleared once a later write succeeds.
    try {
      setShared("hub.stale", this.orchStale);
      this.staleWriteError = null;
    } catch (e) {
      this.staleWriteError = "shared state write failed: " + describeError(e);
    }
  }

  // The only composition of hub.lastError: the poll summary plus any stale-write cause.
  lastErrorText(summary) {
    return [summary, this.staleWriteError].filter(Boolean).join("; ");
  }

  // Warning text: each failing machine's cause and the age of its last good data.
  staleText() {
    this.trySyncMachines();
    const now = Date.now();
    const lines = [...this.pollFailures].map(([machine, reason]) => {
      const at = this.lastSuccess.get(machine);
      return `${machine ?? "local"}: ${reason} · ${at == null ? "no data yet" : `last update ${formatAge(now - at)}`}`;
    });
    if (this.batchError) lines.push(`poll: ${this.batchError}`);
    if (this.machinesError) lines.push(`machine list: ${this.machinesError}`);
    return lines.join("\n");
  }

  // Keep remembered models only for terminals in their machine's latest successful snapshot.
  pruneLastModel(names, results, data) {
    const polled = new Set(names.filter((_, i) => results[i]));
    const known = new Set(names);
    const present = new Set([...data.terminals.map(t => t.address), ...data.runs.flatMap(run => (run.workers ?? []).map(w => w.terminal))]);
    const machineOf = key => key.includes("/") ? key.slice(0, key.indexOf("/")) : null;
    this.lastModel = Object.fromEntries(Object.entries(this.lastModel)
      .filter(([key]) => present.has(key) || (known.has(machineOf(key)) && !polled.has(machineOf(key)))));
  }

  applyOrch(cx, polledNames, polledResults, token, generations = []) {
    if (!this.pollGate.isCurrent(token)) return;
    // Retired machines (result null, gone, or re-added under a new generation) take no part in the outcome.
    const current = this.syncMachines();
    const isCurrentGen = i => generations[i] === undefined || this.machineGen.get(polledNames[i]) === generations[i];
    const kept = polledNames.map((m, i) => [m, polledResults[i], i])
      .filter(([m, r, i]) => r !== null && current.includes(m) && isCurrentGen(i));
    const names = kept.map(([m]) => m), results = kept.map(([, r]) => r);
    const data = mergeHuds([...this.hub.snapshots.values()]);
    for (const info of data.runs.flatMap(run => run.workers ?? [])) {
      if (info.terminal && info.model && (!this.lastModel[info.terminal]?.model || this.lastModel[info.terminal].programKey !== info.programKey))
        this.lastModel[info.terminal] = { model: info.model, effort: info.effort, programKey: info.programKey, at: info.at };
    }
    for (const info of data.terminals) {
      if (info.address && info.model) this.lastModel[info.address] = { model: info.model, effort: info.effort, programKey: info.programKey, at: info.at };
    }
    this.pruneLastModel(names, results, data);
    data.lastModel = this.lastModel;
    this.orch = data;
    this.batchError = null;
    this.updateStale();
    this.orchLoaded = this.orchLoaded || results.some(Boolean);
    setShared("hub.lastError", this.lastErrorText(summarizePollFailures(names, this.pollFailures)));
    this.hub.sync(cx);
  }

  inputs() {
    const sp = this.ordered(), ps = panes(), aliases = {};
    const ms = [...machines()];
    for (const m of this.machines) if (!ms.some(k => k.name === m.name)) ms.push({ ...m, layout: "unavailable" });
    for (const m of [null, ...ms.map(m => m.name)]) {
      const key = aliasKey("machine", m ?? "local"); aliases[key] = shared(key);
    }
    for (const p of ps) if (p.terminal) {
      const key = aliasKey("pane", p.terminal); aliases[key] = shared(key);
    }
    const core = new Map(terminals().map(t => [t.address, t]));
    const orch = { ...this.orch, terminals: (this.orch.terminals ?? []).map(t => ({ ...core.get(t.address), ...t })) };
    return { machines: ms, spaces: sp, panes: ps, orch, aliases,
      hub: { heads: this.hub.heads, active: this.hubActive(), terminal: this.hub.focusedTerminal() },
      nexus: { open: this.nexusIsOpen(), last: shared("nexus.last") ?? null },
      activeSpaceId: spaces().find(s => s.active)?.id };
  }

  liveKeys(input) {
    return ["hub-entry", "nexus-entry", machineId(null), ...input.machines.map(m => machineId(m.name)),
      ...input.spaces.flatMap(e => [rowId("space", e.w.id), ...(e.w.tabs ?? []).map(t => rowId("tab", t.id))]),
      ...input.panes.map(p => rowId("pane", p.pane))];
  }
  saveFold(cx) {
    localStorage.setItem("tree.folded", JSON.stringify(this.treeFolded));
    cx.notify();
  }
  toggle(row, cx, open = !row.open) {
    if (!row.foldable) return;
    this.treeFolded[row.key] = !open;
    this.highlight = row.key;
    this.handle.focus(); this.saveFold(cx);
  }
  foldAll(closed, cx) {
    for (const key of this.liveKeys(this.inputs())) if (!key.startsWith("pane:")) this.treeFolded[key] = closed;
    this.handle.focus(); this.saveFold(cx);
  }

  prune(cx) {
    this.pruneGit?.();
    const input = this.inputs();
    // Offline machines may return their spaces; only prune when layouts are ready.
    if (input.machines.every(m => m.layout === "ready")) {
      this.treeFolded = pruneFolded(this.treeFolded, this.liveKeys(input));
      this.saveFold(cx);
    }
    const known = shared("space-tree.alias.pane.keys") ?? [];
    const live = new Set(terminals().map(t => t.address));
    const kept = [];
    for (const address of known) {
      const remote = input.machines.filter(m => m.name && address.startsWith(`${m.name}/`))
        .sort((a, b) => b.name.length - a.name.length)[0];
      const unavailable = remote ? remote.layout !== "ready" : address.includes("/");
      if (live.has(address) || unavailable) kept.push(address);
      else setShared(aliasKey("pane", address), null);
    }
    if (kept.length !== known.length) setShared("space-tree.alias.pane.keys", kept);
    const storedMachines = shared("space-tree.alias.machine.keys") ?? [];
    // Enroll aliases created before the machine-key registry was introduced.
    const machineKeys = [...new Set([...storedMachines, ...input.machines
      .map(m => m.name ?? "local").filter(name => shared(aliasKey("machine", name)))])];
    const liveMachines = new Set(["local", ...machines().map(m => m.name)]);
    const keptMachines = machineKeys.filter(name => {
      if (liveMachines.has(name)) return true;
      setShared(aliasKey("machine", name), null);
      return false;
    });
    if (JSON.stringify(keptMachines) !== JSON.stringify(storedMachines)) setShared("space-tree.alias.machine.keys", keptMachines);
  }

  close() { this.closed = true; this.cancelNexusOpen(); this.hub?.close(); this.input?.release(); }

  hubActive() { return this.hub?.active() ?? false; }
  // Open means the dialog mod's heartbeat is fresh; shared values outlive overlays, so a flag alone is not trusted.
  nexusIsOpen() {
    const beat = Number(shared("nexus.heartbeat")) || 0;
    return beat > 0 && Date.now() - beat < NEXUS_HEARTBEAT_MS;
  }
  // The dialog is global. Claude mode embeds the voice terminal: Cmd-Shift-Space starts/ends recording
  // with one key press; Cmd-Shift-N only opens (no recording) or closes.
  toggleNexus(listen) {
    this.reconcileNexus();
    if (!this.nexusIsOpen() && this.justOpened()) {
      // Second press before the first heartbeat: close the overlay we just opened.
      const id = this.nexusOverlay;
      this.cancelNexusOpen();
      closeOverlay(id);
      return;
    }
    if (this.nexusIsOpen()) {
      const apple = shared("nexus.mode") === "apple";
      if (listen && this.nexusRecordPending) { this.nexusRecordPending = false; return; }
      if (listen && apple) { setShared("nexus.listenToggle", (Number(shared("nexus.listenToggle")) || 0) + 1); return; }
      if (listen) { this.voiceRecord(); return; }
      const id = shared("nexus.overlayId") ?? this.nexusOverlay;
      this.cancelNexusOpen();
      if (id) closeOverlay(id);
      return;
    }
    if (this.nexusPending) {
      // A press while ensure is still pending cancels that pending open instead of queuing another.
      this.nexusRequest = (this.nexusRequest ?? 0) + 1;
      this.nexusPending = false;
      return;
    }
    const request = this.nexusRequest = (this.nexusRequest ?? 0) + 1;
    this.nexusPending = true;
    exec("sh", [...HUD, "nexus", "voice", "ensure"])
      .then(r => JSON.parse(r.stdout))
      .catch(error => ({ action: "error", error: `음성 터미널을 준비하지 못했습니다: ${String(error?.message ?? error)}` }))
      .then(reply => {
        if (request === this.nexusRequest) this.nexusPending = false;
        if (this.closed || request !== this.nexusRequest) return;
        if (reply?.mode === "claude" && reply.terminal) this.openVoiceDialog(reply.terminal, !!listen);
        else if (reply?.mode === "apple") this.openAppleBar(!!listen);
        else notify({ title: "Nexus", body: reply?.error || "음성 입력을 시작하지 못했습니다", level: "error" });
      });
  }
  // Open overlays are keyed by id; a just-opened dialog has no heartbeat yet, so it counts as open briefly.
  // Drop our record of an overlay that is gone: closed by the header × (closedOverlay) or heartbeat gone stale.
  reconcileNexus() {
    if (!this.nexusOverlay) return;
    const closed = shared("nexus.closedOverlay") === this.nexusOverlay;
    const stale = !this.nexusIsOpen() && !this.justOpened();
    if (closed || stale) this.cancelNexusOpen();
  }
  // Every close path ends here: pending focus/recording callbacks must not outlive their overlay.
  cancelNexusOpen() {
    this.nexusGen = (this.nexusGen ?? 0) + 1;
    this.nexusTimers?.forEach(t => t?.cancel?.());
    this.nexusTimers = [];
    this.nexusOverlay = null; this.nexusOpenedAt = 0; this.nexusRecordPending = false;
  }
  justOpened() { return !!this.nexusOverlay && Date.now() - (this.nexusOpenedAt ?? 0) < NEXUS_OPEN_GRACE_MS; }
  openAppleBar(listen) {
    this.reconcileNexus();
    if (this.nexusIsOpen() || this.justOpened()) return;
    this.nexusOverlay = openOverlay({ mod: "nexus", kind: "dialog", width: 560, height: 150, props: { listen } });
    this.nexusOpenedAt = Date.now();
  }
  voiceRecord() {
    return exec("sh", [...HUD, "nexus", "voice", "record"])
      .then(r => { const reply = JSON.parse(r.stdout); if (reply?.action === "error") throw new Error(reply.error); })
      .catch(error => notify({ title: "Nexus", body: `녹음 키를 보내지 못했습니다: ${String(error?.message ?? error)}`, level: "error" }));
  }
  openVoiceDialog(terminal, record) {
    this.reconcileNexus();
    if (this.nexusIsOpen() || this.justOpened()) return;
    this.cancelNexusOpen();
    const gen = this.nexusGen;
    this.nexusOverlay = openOverlay({ kind: "dialog", width: NEXUS_DIALOG_W, height: NEXUS_DIALOG_H, layout: { type: "column", children: [
      { type: "block", size: { px: NEXUS_HEADER_PX }, content: { mod: "nexus", props: { header: true } } },
      { type: "block", content: { terminal } }] } });
    this.nexusOpenedAt = Date.now();
    const overlay = this.nexusOverlay;
    this.nexusRecordPending = !!record;
    // The voice terminal lives only inside the overlay layout, so Herdr has no pane to focus; recording is driven by the helper.
    const live = () => !this.closed && gen === this.nexusGen && shared("nexus.closedOverlay") !== overlay;
    this.nexusTimers = [
      this.cx.timer.after(NEXUS_RECORD_MS, () => {
        if (!live()) return;
        if (record && this.nexusRecordPending) { this.nexusRecordPending = false; this.voiceRecord(); }
      })];
  }
  select(row, cx) {
    if (this.editing || this.movingTab) return;
    if (row.nexus) { this.toggleNexus(false); return; }
    if (row.hub) { this.hub.open(cx, row.terminal); return; }
    if (["space", "tab", "pane"].includes(row.kind)) this.hub.hide(cx);
    this.highlight = row.key; this.handle.focus();
    if (row.kind === "space" || row.kind === "tab") run(`${row.kind}.select`, { id: row.id });
    if (row.kind === "pane") run("pane.focus", { pane: row.id });
    cx.notify();
  }
  contextMenu(row) {
    if (row.hub) return;
    if (row.kind === "space") return this.menu({ id: row.id });
    if (row.kind === "tab") return openOverlay({ mod: "menu", kind: "popup", width: 200,
      props: { tab: "tab", target: { id: row.id, space: row.space } } });
    openOverlay({ mod: "space-tree", kind: "popup", width: 200,
      props: { treeMenu: true, kind: row.kind, id: renameId(row), current: row.name,
        target: { pane: row.id, terminal: row.terminal } } });
  }
  beginTabDrag(row, cx) { this.pressed = null; this.over = null; beginTabDrag(this, row, cx, this.dragApi()); }
  hoverTabTarget(row, cx) { hoverTabTarget(this, row, cx, this.dragApi()); }
  dragApi() {
    return { run, spaces, panes,
      warn: body => notify({ title: "Cannot move tab", body, level: "warning", timeout: 5000 }),
      notice: body => notify({ title: "Tab moved", body, level: "info", timeout: 5000 }) };
  }
  dropTab(row, cx) { return dropTab(this, row, cx, this.dragApi()); }
  dragOver(row, cx) {
    if (this.tabDrag) { this.hoverTabTarget(row, cx); return; }
    const current = spaces();
    const source = current.find(s => s.id === this.pressed?.id);
    const target = current.find(s => s.id === row.id);
    const over = source && target && (source.machine ?? null) === (target.machine ?? null) ? target.id : null;
    if (this.pressed != null && this.over !== over) { this.over = over; cx.notify(); }
  }
  dropSpace(row, cx) {
    if (this.dropTab(row, cx)) return;
    const from = this.pressed, over = this.over;
    this.pressed = null; this.over = null;
    const current = spaces(), source = current.find(s => s.id === from?.id);
    const i = current.findIndex(s => s.id === row.id), target = current[i];
    if (Number.isFinite(from?.at) && Date.now() - from.at <= 10000 && source && target && over === target.id && source.id !== target.id &&
        (source.machine ?? null) === (target.machine ?? null) && (source.machine ?? null) === from.machine) {
      run("space.move", { id: source.id, index: i + 1 });
    }
    cx.notify();
  }
  key(e, cx) {
    if (e.key === "escape" && this.tabDrag) { clearDrag(this, cx); cx.stop_propagation(); return; }
    if (this.editing) {
      if (e.key === "escape") { finishRename(this, cx, true); cx.stop_propagation(); }
      return;
    }
    const rows = this.visible ?? [], at = Math.max(0, rows.findIndex(r => r.key === this.highlight)), row = rows[at];
    if (!row) return;
    if (e.key === "up" || e.key === "down") {
      this.highlight = rows[Math.max(0, Math.min(rows.length - 1, at + (e.key === "up" ? -1 : 1)))].key;
    } else if (e.key === "left" || e.key === "right") this.toggle(row, cx, e.key === "right");
    else if (e.key === "enter") this.select(row, cx);
    else if (e.key === "f2" && !row.hub && renameId(row) != null) startRename(this, row.kind, renameId(row), row.data?.named ? row.data.name : row.name, cx, row.data?.named);
    else return;
    cx.stop_propagation(); cx.notify();
  }

  render() {
    this.hub?.render();
    if (props()?.treeMenu) return menuView(this);
    const t = theme(), input = this.inputs();
    this.visible = buildTree({ ...input, folded: this.treeFolded });
    if (!this.visible.some(r => r.key === this.highlight)) this.highlight = this.visible.find(r => r.active)?.key ?? this.visible[0]?.key;
    const stored = shared("space.colors") ?? {};
    const sectionIds = buildTree({ ...input, folded: {} }).filter(row => row.kind === "space" && !row.hub && row.sectionColorKey === row.id && row.name !== "~").map(row => row.id);
    const colors = assignSectionColors(sectionIds, stored, SECTION_PALETTE);
    if (JSON.stringify(colors) !== JSON.stringify(stored)) setShared("space.colors", colors);
    const button = (id, icon, label, action) => div().id(id).size(24).flex_none().flex().items_center().justify_center()
      .rounded(4).tooltip(label).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click(action).child(svg(`mods/space-tree/${icon}.svg`).size(12));
    return v_flex().id("space-tree").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).bg(t.chrome).text_size(12)
      .on_hover((hovered, cx) => {
        if (!hovered && (this.pressed || this.over || this.tabDrag || this.tabOver)) clearDrag(this, cx);
      })
      .on_mouse_up("left", (_e, cx) => clearDrag(this, cx))
      .child(h_flex().h(30).flex_none().pl(12).pr(8).items_center().text_color(t.muted)
        .child(div().flex_1().child("Spaces"))
        .when(this.orchStale, el => el.child(div().text_size(10).text_color(t.dim)
          .tooltip(`herdr-hud unavailable; retaining last data\n${this.staleText()}`).child("⚠")))
        .child(button("expand-all", "chevron-down", "Expand all", (_e, cx) => this.foldAll(false, cx)))
        .child(button("collapse-all", "chevron-up", "Collapse all", (_e, cx) => this.foldAll(true, cx)))
        .child(button("new-space", "plus", "New space", () => run("space.new"))))
      .child(v_flex().id("tree-list").flex_1().min_h(0).px(4).pb(10).overflow_y_scroll()
        .children(this.treeChildren(t)));
  }

  // Nexus and hub rows sit directly in the list, followed by a hairline divider.
  treeChildren(t) {
    const out = [];
    this.visible.forEach((row, i) => {
      if (row.nexus) { out.push(nexusRow(this, row, t)); return; }
      if (row.hub) {
        out.push(hubRow(this, row, t));
        if (!this.visible[i + 1]?.hub) out.push(div().id("hub-divider").mx(12).my(6).h(1).bg(t.border));
        return;
      }
      out.push(treeRow(this, row, t)
        .when(row.kind === "space" && !row.data.parentId && this.visible[i - 1]?.sectionColorKey != null && !this.visible[i - 1]?.hub, el => el.mt(4)));
    });
    return out;
  }
}
