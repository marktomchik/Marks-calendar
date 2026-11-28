import type { Calendar } from "@fullcalendar/core";

export interface SwipeOptions {
  /** `.mc-calendar` element (gets the CSS classes / variable). */
  calEl: HTMLElement;
  getCalendar: () => Calendar | null;
  enabled: () => boolean;
  /** Finger down / up — used to keep Obsidian's sidebars closed during the gesture. */
  onHold?: () => void;
  onRelease?: () => void;
}

const LOCK_PX = 10;        // movement before we decide horizontal vs vertical
const LONG_PRESS_MS = 300; // FullCalendar starts dragging an event after 350 ms
const EDGE_PX = 14;        // leave screen edges to the system back gesture
const ANIM_MS = 220;

type Mode = "idle" | "pending" | "swipe" | "ignore";

/**
 * Swipe left / right to move through the calendar, like Google / Notion Calendar.
 * - 3 days / day: the day columns follow the finger and snap to whole days (a short swipe in
 *   «3 дні» moves 1 day, a fling moves further); the hour axis stays in place.
 * - week, month, list: one page per swipe.
 * On a desktop a horizontal trackpad scroll does the same.
 */
export class SwipeNav {
  private mode: Mode = "idle";
  private x0 = 0; private y0 = 0; private t0 = 0;
  private dx = 0;
  private samples: [number, number][] = [];
  private colW = 0; private cols = 1; private pageW = 0;
  private kind: "cols" | "page" = "cols";
  private dayStep = false;
  private raf = 0;
  private busy = false;
  private resetTimer = 0;
  private slideIn = 0;
  private held = false;
  // trackpad
  private wheelTimer = 0;
  private wheelQuietTimer = 0;
  private wheelLocked = false;

  constructor(private o: SwipeOptions) {}

  attach(register: (el: HTMLElement, type: any, fn: (e: any) => void, opts?: AddEventListenerOptions) => void, mobile: boolean): void {
    const el = this.o.calEl;
    register(el, "touchstart", this.onTouchStart, { passive: true });
    register(el, "touchmove", this.onTouchMove, { passive: false });
    register(el, "touchend", this.onTouchEnd, { passive: true });
    register(el, "touchcancel", this.onTouchEnd, { passive: true });
    if (!mobile) register(el, "wheel", this.onWheel, { passive: false });
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    window.clearTimeout(this.resetTimer);
    window.clearTimeout(this.wheelTimer);
    window.clearTimeout(this.wheelQuietTimer);
    if (this.held) { this.held = false; this.o.onRelease?.(); }
  }

  /** Call from FullCalendar's `datesSet`: the new days are on screen, drop the transform. */
  onDatesSet(): void {
    if (!this.busy) return;
    window.clearTimeout(this.resetTimer);
    if (this.slideIn) {
      // Month / list: the new page slides in from the side it was swiped to.
      const from = this.slideIn;
      this.slideIn = 0;
      this.setX(from, false);
      void this.o.calEl.offsetWidth;
      this.setX(0, true);
      this.resetTimer = window.setTimeout(() => this.reset(), ANIM_MS + 30);
    } else {
      this.reset();
    }
  }

  // ---------- touch ----------

  private onTouchStart = (e: TouchEvent): void => {
    if (e.touches.length !== 1) { this.cancel(); return; }
    if (this.busy || !this.o.enabled()) { this.mode = "ignore"; return; }
    const t = e.touches[0];
    const target = e.target as HTMLElement;
    if (
      target.closest(".fc-toolbar, .fc-popover, .fc-event-resizer, .fc-event-mirror")
      || this.o.calEl.querySelector(".fc-event-dragging, .fc-event-resizing")
      || t.clientX < EDGE_PX || t.clientX > window.innerWidth - EDGE_PX
    ) { this.mode = "ignore"; return; }
    this.mode = "pending";
    this.x0 = t.clientX; this.y0 = t.clientY; this.t0 = performance.now();
    this.dx = 0;
    this.samples = [[this.t0, t.clientX]];
    if (!this.held) { this.held = true; this.o.onHold?.(); }
  };

  private onTouchMove = (e: TouchEvent): void => {
    if (this.mode === "idle" || this.mode === "ignore") return;
    const t = e.touches[0];
    if (!t) return;
    const dx = t.clientX - this.x0, dy = t.clientY - this.y0;
    if (this.mode === "pending") {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < LOCK_PX) return;
      const late = performance.now() - this.t0 > LONG_PRESS_MS;
      if (late || Math.abs(dx) < Math.abs(dy) * 1.2 || !this.begin()) { this.mode = "ignore"; return; }
      this.mode = "swipe";
      this.x0 += Math.sign(dx) * LOCK_PX; // no jump when the swipe locks in
      // FullCalendar starts dragging an event / selecting time after a 350 ms press unless the page
      // scrolled meanwhile. We block scrolling, so tell it a scroll happened: no drag, no "new event".
      this.o.calEl.dispatchEvent(new Event("scroll"));
    }
    // mode === "swipe"
    e.preventDefault();
    e.stopPropagation();
    this.dx = t.clientX - this.x0;
    const now = performance.now();
    this.samples.push([now, t.clientX]);
    if (this.samples.length > 8) this.samples.shift();
    this.schedule();
  };

  private onTouchEnd = (e: TouchEvent): void => {
    if (e.touches.length) return;
    if (this.mode === "swipe") this.finish(this.velocity());
    this.mode = "idle";
    if (this.held) { this.held = false; this.o.onRelease?.(); }
  };

  private cancel(): void {
    if (this.mode === "swipe") this.finish(0, true);
    this.mode = "ignore";
  }

  private velocity(): number {
    const now = performance.now();
    const recent = this.samples.filter(([t]) => now - t < 100);
    if (recent.length < 2) return 0;
    const [ta, xa] = recent[0], [tb, xb] = recent[recent.length - 1];
    return tb > ta ? (xb - xa) / (tb - ta) : 0; // px per ms, + = finger moving right
  }

  // ---------- trackpad (desktop) ----------

  private onWheel = (e: WheelEvent): void => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || !this.o.enabled()) return;
    if (Math.abs(e.deltaX) <= Math.abs(e.deltaY) * 1.5 || Math.abs(e.deltaX) < 1) return;
    e.preventDefault();
    // Ignore the momentum tail of a scroll that already moved the calendar.
    window.clearTimeout(this.wheelQuietTimer);
    this.wheelQuietTimer = window.setTimeout(() => (this.wheelLocked = false), 160);
    if (this.wheelLocked || this.busy) return;
    if (this.mode !== "swipe") {
      if (!this.begin()) return;
      this.mode = "swipe";
      this.dx = 0;
    }
    const d = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaX;
    const limit = this.kind === "cols" && this.dayStep ? this.colW * this.cols : this.pageW;
    this.dx = Math.max(-limit, Math.min(limit, this.dx - d));
    this.schedule();
    window.clearTimeout(this.wheelTimer);
    this.wheelTimer = window.setTimeout(() => {
      this.mode = "idle";
      this.wheelLocked = true;
      this.finish(0);
    }, 90);
  };

  // ---------- core ----------

  /** Measures the view; false if this view can't be swiped. */
  private begin(): boolean {
    const cal = this.o.getCalendar();
    if (!cal || this.busy) return false;
    const type = cal.view.type;
    const el = this.o.calEl;
    if (type.startsWith("timeGrid")) {
      const cells = el.querySelectorAll<HTMLElement>(".fc-col-header-cell");
      if (!cells.length) return false;
      this.kind = "cols";
      this.cols = cells.length;
      this.colW = cells[0].getBoundingClientRect().width || 1;
      this.pageW = this.colW * this.cols;
      this.dayStep = this.cols <= 4; // 1–4 day views move by days, the week by whole weeks
      const axis = el.querySelector<HTMLElement>(".fc-timegrid-cols td.fc-timegrid-axis");
      el.style.setProperty("--mc-axis-w", `${axis?.getBoundingClientRect().width ?? 0}px`);
    } else {
      const harness = el.querySelector<HTMLElement>(".fc-view-harness");
      if (!harness) return false;
      this.kind = "page";
      this.pageW = harness.getBoundingClientRect().width || 1;
    }
    el.addClass(this.kind === "cols" ? "mc-swiping" : "mc-swiping-page");
    return true;
  }

  private schedule(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (this.mode === "swipe") this.setX(this.resist(this.dx), false);
    });
  }

  /** A little resistance beyond one page, so it's clear how far a swipe goes. */
  private resist(x: number): number {
    const lim = this.pageW;
    if (Math.abs(x) <= lim) return x;
    return Math.sign(x) * (lim + (Math.abs(x) - lim) * 0.3);
  }

  private setX(x: number, animate: boolean): void {
    const el = this.o.calEl;
    el.toggleClass("mc-swipe-anim", animate);
    el.style.setProperty("--mc-swipe-x", `${x}px`);
  }

  private finish(v: number, cancel = false): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    const cal = this.o.getCalendar();
    const dx = this.resist(this.dx);
    let steps = 0; // + = forward in time
    if (!cancel && cal) {
      if (this.kind === "cols" && this.dayStep && this.cols > 1) {
        // Snap to whole days; a fling adds momentum.
        const projected = -(dx + v * 160);
        steps = Math.round(projected / this.colW);
        if (steps === 0 && Math.abs(v) > 0.35 && Math.abs(dx) > 24) steps = v < 0 ? 1 : -1;
        steps = Math.max(-this.cols * 2, Math.min(this.cols * 2, steps));
      } else {
        const far = Math.abs(dx) > this.pageW * 0.22;
        const fling = Math.abs(v) > 0.35 && Math.abs(dx) > 30 && Math.sign(v) === Math.sign(dx);
        if (far || fling) steps = dx < 0 ? 1 : -1;
      }
    }
    this.busy = true;
    const unit = this.kind === "cols" && this.dayStep ? this.colW : this.pageW;
    this.setX(-steps * unit, true);
    window.clearTimeout(this.resetTimer);
    this.resetTimer = window.setTimeout(() => {
      if (!steps || !cal) { this.reset(); return; }
      if (this.kind === "page") this.slideIn = steps > 0 ? this.pageW * 0.35 : -this.pageW * 0.35;
      if (this.kind === "cols" && this.dayStep) cal.incrementDate({ days: steps });
      else if (steps > 0) cal.next();
      else cal.prev();
      // datesSet normally resets us; this is a fallback.
      this.resetTimer = window.setTimeout(() => this.reset(), 500);
    }, ANIM_MS);
  }

  private reset(): void {
    window.clearTimeout(this.resetTimer);
    const el = this.o.calEl;
    el.removeClass("mc-swiping", "mc-swiping-page", "mc-swipe-anim");
    el.style.removeProperty("--mc-swipe-x");
    this.busy = false;
    this.slideIn = 0;
    this.dx = 0;
  }
}
