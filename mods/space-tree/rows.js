import { div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, shared } from "herdr";
import { nameElement, startRename, renameId } from "./rename.js";
import { headTag } from "./head-tag.js";
import { tabIconColor, machineConnected, rowDisplay } from "./model.js";

const asset = name => `mods/space-tree/${name}.svg`;
const tone = (t, status) => t[status] ?? t.dim;
// Shared by hub and tree rows: hollow ring when idle, filled tone otherwise, pulsing while working.
const statusIndicator = (status, t) => div().size(6).rounded(3).flex_none()
  .when(status === "idle", e => e.border(1).border_color(t.dim))
  .when(status !== "idle", e => e.bg(tone(t, status)))
  .when(status === "working", e => e.loop("opacity", { from: 0.35, to: 1, period: 1800 }));
const glyph = (name, t) => svg(asset(name)).size(13).flex_none().text_color(t.dim);

// Palette hex values are used as stored; the hub rail and unknown values fall back to theme colors.
const sectionRailColor = (key, t, stored) => key === "hub" ? t.ansi5 : /^#[0-9a-f]{6}$/i.test(stored[key] ?? "") ? stored[key] : t.accent;

function icon(row, t) {
  if (row.kind === "machine") return glyph(row.id ? "server" : "monitor", t);
  if (row.kind === "space") return row.data.parentId ? glyph("branch", t) : null;
  if (row.kind === "tab") return svg(asset("tab")).size(13).flex_none().text_color(t[tabIconColor(row.status, row.active)]);
  const program = row.data.program;
  if (program?.icon) return program.tint ? svg(program.icon).size(14).flex_none().text_color(t.muted) : image(program.icon).size(14).flex_none();
  return div().size(14).flex_none().text_color(t.muted).child("›_");
}
// Head rows highlight the model text in the accent color; workers keep the dim style.
const subLabel = (row, t, keepWidth = false) => {
  const isHead = row.head && !row.hub;
  const base = keepWidth ? div().flex_none() : div().flex_1().min_w(0);
  const label = base.truncate().text_size(11).text_color(isHead ? t.accent : t.dim);
  return (isHead ? label.font_semibold() : label).child(row.sub);
};
export function treeRow(view, row, t) {
  const stop = (_e, cx) => { view.pressed = null; view.over = null; cx.stop_propagation(); };
  const editing = view.editing?.kind === row.kind && view.editing?.id === renameId(row);
  const tag = row.head && !row.hub && !editing
    ? headTag(row, t, cx => startRename(view, "pane", row.terminal, row.name, cx)) : null;
  // The default "head" name is replaced by the pill; an alias (any text, even "head") keeps it and the pill follows.
  const name = row.hub ? row.name : tag && !row.alias ? tag : nameElement(view, row, t);
  const trailingTag = tag && row.alias ? tag : null;
  // With a trailing pill the alias shrinks and truncates first; the pill and model text keep their width.
  const paneName = () => trailingTag ? div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(name)
    : div().flex_none().min_w(0).max_w_3_5().truncate().text_size(12).text_color(t.foreground).child(name);
  const main = h_flex().w_full().min_w(0).items_center().gap(row.kind === "pane" ? 6 : 5)
    .child(div().w(row.kind === "space" && !row.data.parentId ? 3 : 9).h(17).self_start().mt(-4).flex_none()
      .when(Boolean(row.guide), el => el.border_l(1).border_b(1).rounded_bl(6).border_color(t.border)))
    .child(row.foldable ? div().id(`fold-${row.key}`).size(12).flex_none()
      .on_mouse_down("left", stop).on_mouse_up("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); view.toggle(row, cx); })
      .child(svg(asset(row.open ? "chevron-down" : "chevron-right")).size(12).text_color(t.dim)) : div().w(12).flex_none())
    .when(row.kind !== "space" || !!row.data.parentId, el => el.child(icon(row, t)))
    .child(row.kind === "pane" ? paneName() : row.kind === "space" ? div().flex_1().min_w(0).text_size(12.5).text_color(t.muted ?? t.dim).child(name) : name)
    .when(Boolean(trailingTag), el => el.child(trailingTag))
    .when(row.kind === "pane", el => el.child(subLabel(row, t, Boolean(trailingTag))));
  const display = rowDisplay(row);
  if (display.count) main.child(div().text_size(11).text_color(t.dim).child(display.count));
  if (row.kind === "machine") {
    const machine = view.machines.find(m => m.name === row.id) ?? view.reconnecting[row.id]?.machine;
    const repair = view.reconnecting[row.id];
    const rebuilt = view.rebuilt(machine) || !!repair;
    const connected = machineConnected(row, machine);
    if (rebuilt) main.child(div().id(`connect-${row.key}`).text_size(11).text_color(t.working)
      .tooltip(repair?.error || "Connect to rebuilt machine")
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); view.reconnect(machine, cx); })
      .child(repair?.busy ? "Connecting…" : "Connect"));
    else if (!connected) main.child(div().text_size(11).text_color(t.dim).child((machine?.state ?? row.data.layout ?? "asleep").replace(/_/g, " ")));
    if (rowDisplay(row, connected, view.hoveredMachine === row.key).add) main.child(div().id(`add-${row.key}`).px(3).text_color(t.dim).hover(s => s.text_color(t.foreground))
      .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: row.id ?? "" }); }).child("+"));
    if (!connected) main.child(div().size(6).flex_none().rounded(3).bg(t.dim));
  } else if (display.dot) main.child(statusIndicator(row.status ?? "idle", t));
  const crossSpaceTab = row.kind === "tab" && !!view.tabDrag && view.tabDrag.space !== row.space;
  const el = h_flex().id(row.key).relative().h(row.kind === "space" && !row.data.parentId ? 26 : 24)
    .flex_none().pl(2 + row.depth * 12).pr(6).items_center().rounded(5).text_size(12)
    .text_color(row.kind === "machine" ? t.muted : row.orch && view.orchStale ? t.dim : t.foreground)
    .bg(row.kind === "tab" && row.active ? t.selected : t.chrome)
    .hover(s => s.bg(t.hover))
    .when(row.hub, e => e.tooltip("Head hub · Cmd-Shift-H"))
    .on_click((_e, cx) => { if (Date.now() >= (view.suppressClickUntil ?? 0)) view.select(row, cx); })
    .on_mouse_down("right", (_e, cx) => { view.pressed = null; view.over = null; cx.stop_propagation(); if (!row.hub) view.contextMenu(row); })
    .when(row.sectionColorKey != null, e => e.child(div().absolute().left(2 + row.sectionDepth * 12).top(0).bottom(0).w(2)
      .bg(sectionRailColor(row.sectionColorKey, t, shared("space.colors") ?? {}))))
    .when(row.guide === "├", e => e.child(div().absolute().top(0).bottom(0)
      .left(2 + row.depth * 12).border_l(1).border_color(t.border)))
    .child(main)
    .when(view.tabDrag && view.tabOver === row.key && !crossSpaceTab, e => e.child(div().absolute().inset_0()
      .rounded(5).border_1().border_color(t.accent)))
    // A tab from another space lands at this row's position: show an insertion line on the top edge.
    .when(view.tabDrag && view.tabOver === row.key && crossSpaceTab, e => e.child(div().absolute().left(0).right(0).h(2)
      .top(0).bg(t.accent)));
  if (row.kind === "machine") el.on_hover((hovered, cx) => {
    const next = hovered ? row.key : view.hoveredMachine === row.key ? null : view.hoveredMachine;
    if (next !== view.hoveredMachine) { view.hoveredMachine = next; cx.notify(); }
  });
  if (row.kind === "tab" && !row.hub) {
    el.when(view.tabDrag?.id === row.id && view.tabOver && view.tabOver !== row.key, e => e.opacity(0.5))
      .on_mouse_down("left", (_e, cx) => view.beginTabDrag(row, cx))
      .on_mouse_move((_e, cx) => view.hoverTabTarget(row, cx))
      .on_mouse_up("left", (_e, cx) => { if (view.tabDrag?.id !== row.id) view.dropTab(row, cx); });
  }
  if (row.kind === "tab" || row.kind === "space") {
    el.on_hover((hovered, cx) => {
      if (!hovered && view.tabOver === row.key) { view.tabOver = null; cx.notify(); }
    });
  }
  if (row.kind === "space" && !row.hub) {
    const i = row.data.order;
    const from = view.visible?.find(r => r.kind === "space" && r.id === view.pressed?.id)?.data.order;
    el.on_mouse_down("left", () => { view.pressed = null; view.over = null; if (!view.movingTab) { view.tabDrag = null; view.pressed = { id: row.id, machine: row.data.machine ?? null, at: Date.now() }; view.over = row.id; } })
      .on_mouse_move((_e, cx) => view.dragOver(row, cx))
      .on_mouse_up("left", (_e, cx) => view.dropSpace(row, cx))
      .when(view.pressed?.id === row.id && view.over !== row.id, e => e.opacity(0.5))
      .when(view.pressed != null && view.over === row.id && view.pressed.id !== row.id, e => e.child(div().absolute().left(0).right(0).h(2).bg(t.accent)
        .when(from < i, line => line.bottom(0)).when(from > i, line => line.top(0))));
  }
  return el;
}

// The hub is a plain section; only its focused Head receives a floating card.
export function hubRow(view, row, t) {
  const header = row.kind === "space";
  const el = h_flex().id(row.key).h(26).flex_none().items_center().gap(8)
    .tooltip(header ? "Head hub · Cmd-Shift-H" : "Show in hub")
    .on_click((_e, cx) => { if (Date.now() >= (view.suppressClickUntil ?? 0)) view.select(row, cx); })
    // A tab dropped here goes through the normal refusal path ("Hub is a locked section.") and clears the drag.
    .on_mouse_up("left", (_e, cx) => { if (view.tabDrag) view.dropTab(row, cx); });
  if (header) {
    return el.mx(10)
      .child(div().text_size(11).font_semibold().text_color(row.active ? t.accent : t.dim)
        .hover(s => s.text_color(row.active ? t.accent : t.muted)).child("HUB"))
      .child(div().px(6).rounded(8).bg(t.hover).text_size(10.5)
        .text_color(row.active ? t.accent : t.muted).child(String(row.count ?? 0)))
      .child(div().flex_1().h(1).bg(t.border));
  }
  const status = row.status ?? "idle";
  return el.mx(6).px(8).rounded(7).text_size(12)
    .opacity(status === "idle" || status === "done" ? 0.62 : 1)
    .when(row.active, e => e.bg(t.background).border(1).border_color(t.border))
    .hover(s => s.bg(t.hover))
    .child(statusIndicator(status, t))
    .child(h_flex().flex_1().min_w(0).truncate()
      .child(div().flex_none().text_color(t.dim).child(`${row.spaceName} · `))
      .child(div().min_w(0).truncate().text_color(t.foreground).child(row.tabName)));
}

export function ageLabel(ms, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

export const nexusHint = (last, now = Date.now()) =>
  last?.label && Number.isFinite(last.at) ? `→ ${last.label} · ${ageLabel(last.at, now)}` : "⌘⇧N";

// Global command line to the Heads: opens the nexus dialog.
export function nexusRow(view, row, t) {
  return h_flex().id(row.key).relative().h(30).flex_none().mx(6).px(8).items_center().gap(8).rounded(7)
    .tooltip("Nexus · Cmd-Shift-N")
    .when(row.active, e => e.bg(t.background).border(1).border_color(t.border))
    .hover(s => s.bg(t.hover))
    .on_click((_e, cx) => { if (Date.now() >= (view.suppressClickUntil ?? 0)) view.select(row, cx); })
    .child(div().absolute().left(0).top(6).bottom(6).w(2).bg(t.accent))
    .child(div().text_size(11.5).font_bold().text_color(t.accent).child("NEXUS"))
    .child(div().flex_1())
    .child(div().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(nexusHint(row.last)));
}
