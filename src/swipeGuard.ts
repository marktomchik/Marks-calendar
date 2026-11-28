import { App, WorkspaceLeaf } from "obsidian";

/**
 * Obsidian on a phone opens the side menus with a horizontal swipe anywhere in a note.
 * It dispatches that gesture as an internal "swipe" event on the workspace, the root split
 * and the leaf. While a finger is down on the weather panel or the calendar grid we swallow
 * those events, so scrubbing the forecast or swiping between days doesn't open a sidebar.
 * Not an official API: if Obsidian changes it, this simply does nothing.
 */
export class SidebarSwipeGuard {
  private holds = 0;
  private until = 0;
  private restores: (() => void)[] = [];

  constructor(private app: App) {}

  install(): void {
    const ws = this.app.workspace as any;
    this.patch(ws);
    this.patch(ws.rootSplit);
    this.patch((WorkspaceLeaf as any)?.prototype);
  }

  uninstall(): void {
    this.restores.splice(0).reverse().forEach((r) => r());
  }

  /** Finger down in a protected area. */
  hold(): void { this.holds++; }

  /** Finger lifted; stays active a moment longer for gesture events that arrive after touchend. */
  release(): void {
    this.holds = Math.max(0, this.holds - 1);
    this.until = Date.now() + 120;
  }

  get active(): boolean {
    return this.holds > 0 || Date.now() < this.until;
  }

  /** Protects an element: any touch that starts inside it can't open a sidebar. */
  protect(el: HTMLElement, register: (el: HTMLElement, type: any, fn: (e: any) => void, opts?: AddEventListenerOptions) => void, stop = false): void {
    let down = false;
    const start = (e: TouchEvent) => {
      if (!down) { down = true; this.hold(); }
      if (stop) e.stopPropagation();
    };
    const move = (e: TouchEvent) => { if (stop) e.stopPropagation(); };
    const end = (e: TouchEvent) => {
      if (e.touches.length) return;
      if (down) { down = false; this.release(); }
    };
    register(el, "touchstart", start, { passive: true });
    register(el, "touchmove", move, { passive: true });
    register(el, "touchend", end, { passive: true });
    register(el, "touchcancel", end, { passive: true });
  }

  private patch(target: any): void {
    if (!target || typeof target.trigger !== "function") return;
    const own = Object.prototype.hasOwnProperty.call(target, "trigger");
    const orig = target.trigger;
    const guard = this;
    target.trigger = function (this: unknown, name: string, ...args: unknown[]) {
      if (name === "swipe" && guard.active) return;
      return orig.apply(this, [name, ...args]);
    };
    this.restores.push(() => {
      if (own) target.trigger = orig;
      else delete target.trigger;
    });
  }
}
