import { spaces, panes, terminals, focused, shared, setShared, layout, run, exec, notify } from 'herdr';
import { headsFrom, mergeHuds, desiredChild, gridFor, findNode, replaceNode, withStackActive, neighbor, zoomToggle } from './hub-model.js';

const plainLayout = () => JSON.parse(JSON.stringify(layout() ?? null));
// Host arguments have a 16-level limit; send the layout as a CLI JSON string.
const SET_LAYOUT = 'b="$HOME/.local/bin/herdr-app"; if [ -x "$b" ]; then exec "$b" do layout.set "$1"; fi; ' +
  'for a in /Applications/Herdr.app "$HOME/Applications/Herdr.app"; do ' +
  '[ -x "$a/Contents/MacOS/Herdr" ] && exec -a herdr-app "$a/Contents/MacOS/Herdr" do layout.set "$1"; done; exit 127';
function setLayout(tree) {
  return exec('/bin/bash', ['-c', SET_LAYOUT, 'hub', JSON.stringify({ layout: tree })]).then(result => {
    if (result.code !== 0) throw new Error(result.stderr?.trim() || `layout.set exited ${result.code}`);
  });
}
// A grid whose write failed is retried at most this often; a changed grid is tried at once.
const HUB_RETRY_MS = 10000;
const reportError = error => notify({ title: 'hub', body: String(error?.message ?? error), level: 'error', timeout: 6000 });

export default class Hub {
  init(_p, cx) {
    this.cx = cx;
    this.snapshots = new Map(); this.failures = new Map(); this.heads = []; this.signature = '';
    this.zoomed = null; this.request = 0;
    this.appliedChild = 'work-normal'; this.reportBeforeOpen = false;
    cx.timer.every(250, cx => this.sync(cx));
  }
  gridSignature() {
    return JSON.stringify([this.heads.map(h => [h.address, h.tabName, h.spaceName, h.space, h.tab]), this.zoomed, this.focusedAddress]);
  }
  updateGrid() { this.apply(this.cx); }
  render() {
    if (this.closed || !this.active()) return;
    const address = focused()?.terminal;
    if (!this.heads.some(h => h.address === address)) return;
    if (address === this.pendingFocus) return;
    this.focusTimer?.cancel(); this.pendingFocus = null;
    if (address === this.appliedFocus) return;
    this.pendingFocus = address;
    this.focusTimer = this.cx.timer.after(30, () => {
      this.pendingFocus = null;
      if (this.closed || !this.active()) return;
      this.focusedAddress = address;
      this.updateGrid();
    });
  }
  focusedTerminal() { return focused()?.terminal; }
  source(cx) {
    this.sourceAfter = shared("hub.source");
    if (!this.sourceAfter) return;
    setShared("hub.source", null);
    this.hide(cx);
  }
  active() { return !!shared('hub.open'); }
  wantChild() { return desiredChild(this.active(), shared('report.open') === true); }
  // Single owner of work-stack selection: select the child and put the tab bar in the matching state.
  showChild(child) {
    run('layout.select', { stack: 'work-stack', child });
    run(child === 'hub-view' ? 'layout.hide' : 'layout.show', { id: 'tabs' });
    this.appliedChild = child;
  }
  sync(cx) {
    if (this.closed) return;
    const hud = mergeHuds([...this.snapshots.values()]);
    const core = new Map(terminals().map(t => [t.address, t]));
    hud.terminals = hud.terminals.map(t => ({ ...core.get(t.address), ...t }));
    const localSpaces = spaces().filter(space => space.machine == null);
    this.heads = headsFrom(hud, panes(), localSpaces).filter(head => !head.address.includes('/'));
    const serialized = JSON.stringify(this.heads);
    if (serialized !== this.headsSerialized) { this.headsSerialized = serialized; setShared('hub.heads', this.heads); }
    const eligible = address => this.heads.some(h => h.address === address);
    if (this.zoomed && !eligible(this.zoomed)) this.zoomed = null;
    if (this.focusedAddress && !eligible(this.focusedAddress)) this.focusedAddress = null;
    if (this.focusAfter && !eligible(this.focusAfter)) this.focusAfter = null;
    if (this.pendingFocus && !eligible(this.pendingFocus)) {
      this.focusTimer?.cancel(); this.pendingFocus = null;
    }
    // An in-flight write must re-read membership before selecting or focusing.
    // The Report button only changes the wanted child, which the write picks up when it ends (no extra write).
    if (this.writing && this.gridSignature() !== this.writingSignature) this.request++;
    if (!this.active()) {
      // hub.open can be cleared from outside (the Report button); drop pending work so it cannot reselect work-normal.
      this.rebuildTimer?.cancel(); this.pendingSignature = null;
      this.focusTimer?.cancel(); this.pendingFocus = null; this.zoomed = null;
      // No layout write is pending, so report.open changes are applied here.
      if (!this.writing && this.wantChild() !== this.appliedChild) this.showChild(this.wantChild());
      return;
    }
    const signature = this.gridSignature();
    if (signature === this.signature) {
      this.rebuildTimer?.cancel(); this.pendingSignature = null; return;
    }
    if (signature === this.pendingSignature) return;
    if (this.coolingDown(signature)) return;
    this.rebuildTimer?.cancel(); this.pendingSignature = signature;
    this.rebuildTimer = cx.timer.after(500, cx => {
      this.pendingSignature = null;
      // The grid can have changed since scheduling; the write uses the current one, so check that one.
      if (this.coolingDown(this.gridSignature())) return;
      this.apply(cx);
    });
  }
  coolingDown(signature) {
    const failure = this.failures.get(signature);
    return !!failure && Date.now() - failure.at < HUB_RETRY_MS;
  }
  // Per-signature failure memory; entries are dropped only once their cooldown has passed.
  recordFailure(signature) {
    const now = Date.now();
    this.failures.delete(signature);
    for (const [key, failure] of this.failures) if (now - failure.at >= HUB_RETRY_MS) this.failures.delete(key);
    this.failures.set(signature, { at: now, notified: true });
  }
  apply(cx, focusAddress) {
    this.rebuildTimer?.cancel(); this.pendingSignature = null;
    // Serialize writes and reread shared state after each await so rapid toggle/zoom
    // cannot let an earlier CLI response reopen a now-hidden hub.
    this.request++;
    if (focusAddress) { this.focusAfter = focusAddress; this.focusedAddress = focusAddress; }
    if (this.writing) return;
    this.writing = true;
    cx.spawn(async cx => {
      let attempted = null;
      try {
        let applied;
        do {
          applied = this.request;
          if (this.closed) break;
          const signature = this.gridSignature(), focusedAddress = this.focusedAddress;
          // A grid that failed recently waits out its cooldown, whether a continuation, a sync or a row click on the open hub asks.
          // Opening a closed hub and hiding are user transitions and still write; the shown child is not in the signature.
          // The guard runs before layout validation so a click inside the cooldown cannot record a new failure.
          const rebuild = attempted !== null || (this.active() && !this.opening);
          if (rebuild && this.coolingDown(signature)) break;
          const tree = plainLayout();
          if (!findNode(tree, 'work-stack') || !findNode(tree, 'hub-grid')) { attempted = signature; throw new Error('Hub requires the cockpit work-stack layout.'); }
          this.writingSignature = signature; attempted = signature;
          const next = withStackActive(replaceNode(tree, 'hub-grid', gridFor(this.heads, this.zoomed, focusedAddress)), 'work-stack', this.wantChild());
          await setLayout(next);
          this.opening = false;
          if (this.closed) break;
          if (applied !== this.request) continue;
          this.signature = signature; this.appliedFocus = focusedAddress; this.failures.delete(signature);
          // Flags may have changed while the write was in flight; select what they say now.
          const child = this.wantChild(), open = child === 'hub-view';
          this.showChild(child);
          if (open && this.focusAfter) run('pane.focus', { terminal: this.focusAfter });
          this.focusAfter = null;
          if (!open && this.sourceAfter) {
            const source = this.sourceAfter; this.sourceAfter = null;
            run('space.select', { id: source.space });
            run('tab.select', { id: source.tab });
            run('pane.focus', { terminal: source.address });
          }
        } while (applied !== this.request);
      } catch (error) {
        const failedSignature = attempted ?? this.gridSignature();
        if (!this.failures.has(failedSignature)) reportError(error);
        this.signature = ''; this.recordFailure(failedSignature);
        this.rollbackOpen();
      }
      finally { this.writing = false; cx.notify(); }
    });
  }
  // Only the first write of a closed-to-open transition rolls back; a failed rebuild of an open hub just retries.
  rollbackOpen() {
    if (this.opening && this.active()) { setShared('hub.open', false); setShared('report.open', this.reportBeforeOpen); this.zoomed = null; }
    this.opening = false;
  }
  open(cx, address) {
    if (this.closed) return;
    if (!this.active()) { this.reportBeforeOpen = shared('report.open') === true; this.opening = true; }
    setShared('hub.open', true); setShared('report.open', false); this.sync(cx);
    const target = this.heads.find(h => h.address === address)?.address
      ?? this.heads.find(h => h.address === focused()?.terminal)?.address ?? this.heads[0]?.address;
    if (target && this.zoomed && target !== this.zoomed) this.zoomed = null;
    if (!target) { this.focusAfter = null; this.focusedAddress = null; }
    this.apply(cx, target);
  }
  hide(cx) {
    if (!this.active()) return;
    this.focusTimer?.cancel(); this.pendingFocus = null;
    setShared('hub.open', false); this.zoomed = null; this.opening = false;
    this.rebuildTimer?.cancel(); this.pendingSignature = null;
    this.apply(cx);
  }
  toggle(cx) { if (this.active()) this.hide(cx); else this.open(cx); }
  go(direction) {
    if (!this.active()) { run('pane.go', { direction }); return; }
    const shown = this.zoomed ? this.heads.filter(h => h.address === this.zoomed) : this.heads;
    const address = neighbor(shown, focused()?.terminal, direction);
    if (address) run('pane.focus', { terminal: address });
  }
  zoom(cx) {
    if (!this.active()) { run('pane.zoom'); return; }
    const address = focused()?.terminal;
    if (!this.heads.some(h => h.address === address)) return;
    this.zoomed = zoomToggle(this.zoomed, address); this.apply(cx, address);
  }
  close() { this.closed = true; this.rebuildTimer?.cancel(); this.focusTimer?.cancel(); }
}
