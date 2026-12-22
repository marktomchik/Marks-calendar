import type { GEvent, GoogleClient } from "./google";
import type { CalendarInfo } from "./settings";

export interface CalEvent {
  key: string; // `${calendarId}::${event.id}`
  calendarId: string;
  g: GEvent;
  start: Date;
  end: Date;
  allDay: boolean;
}

/** Events of one calendar for one month. */
interface Chunk { at: number; used: number; events: CalEvent[]; sig: string }

/** After this, a month is shown from cache right away and re-checked with Google in the background. */
const TTL = 4 * 60_000;
/** localStorage budget for the offline cache (characters). */
const SAVE_BUDGET = 1_500_000;
/** Version of the offline copy; 2 = events carry their category. */
const SAVE_VERSION = 2;

export function toCalEvent(calendarId: string, g: GEvent): CalEvent {
  const allDay = !!g.start.date;
  const start = allDay ? localDate(g.start.date!) : new Date(g.start.dateTime!);
  const end = allDay ? localDate(g.end.date ?? g.start.date!) : new Date(g.end.dateTime ?? g.start.dateTime!);
  return { key: `${calendarId}::${g.id}`, calendarId, g, start, end, allDay };
}

/** Parse "YYYY-MM-DD" as local midnight. */
export function localDate(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
}

export function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ---------- months ----------

const monthId = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
function monthStart(id: string): Date {
  const [y, m] = id.split("-").map(Number);
  return new Date(y, m - 1, 1);
}
const nextMonth = (id: string) => { const d = monthStart(id); return monthId(new Date(d.getFullYear(), d.getMonth() + 1, 1)); };

/** Month ids that overlap [start, end). */
export function monthsOf(start: Date, end: Date): string[] {
  const out: string[] = [];
  const last = new Date(end.getTime() - 1);
  for (let id = monthId(start); id <= monthId(last); id = nextMonth(id)) out.push(id);
  return out;
}

function overlaps(ev: CalEvent, from: Date, to: Date): boolean {
  const s = ev.start.getTime(), e = ev.end.getTime();
  if (s >= to.getTime()) return false;
  return e > from.getTime() || (e === s && s >= from.getTime());
}

function signature(events: CalEvent[]): string {
  return events.map((e) => `${e.g.id}:${e.g.etag ?? e.g.updated ?? ""}`).sort().join("|");
}

/**
 * Events cached per (calendar, month).
 * - Navigating inside loaded months is instant; neighbouring months are prefetched.
 * - Stale months are shown immediately and refreshed in the background ("stale-while-revalidate").
 * - Edits update the cache locally, so the view doesn't flash or wait for a full reload.
 * - The cache survives restarts (localStorage), so the phone shows events before the network answers.
 */
export class EventStore {
  private chunks = new Map<string, Chunk>(); // `${calId}|${YYYY-MM}`
  private pending = new Map<string, Promise<boolean>>();
  private listeners = new Set<() => void>();
  private saveTimer = 0;
  private emitTimer = 0;
  lastError: string | null = null;

  constructor(
    private google: GoogleClient,
    private calendars: () => CalendarInfo[],
    private storageKey: () => string,
    private account: () => string,
  ) {
    this.load();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Re-render views without touching the data (colours, visibility). Coalesced to one call per frame. */
  rerender(): void {
    if (this.emitTimer) return;
    this.emitTimer = window.setTimeout(() => {
      this.emitTimer = 0;
      this.listeners.forEach((f) => f());
    }, 16);
  }

  /** Marks everything as out of date; visible months reload in the background, cached events stay on screen. */
  refresh(notify = true): void {
    for (const c of this.chunks.values()) c.at = 0;
    if (notify) this.rerender();
  }

  /** True if anything shown is older than the TTL (used when the app comes back to the foreground). */
  hasStale(): boolean {
    const now = Date.now();
    for (const c of this.chunks.values()) if (now - c.used < 10 * 60_000 && now - c.at > TTL) return true;
    return false;
  }

  /** Drops all data, also the saved copy (sign-out). */
  clear(): void {
    this.chunks.clear();
    this.pending.clear();
    try { window.localStorage.removeItem(this.storageKey()); } catch { /* ignore */ }
    this.rerender();
  }

  async range(start: Date, end: Date, force = false): Promise<CalEvent[]> {
    if (!this.google.connected) return [];
    const cals = this.calendars().filter((c) => c.enabled);
    const months = monthsOf(start, end);
    let failed: string | null = null;
    await Promise.all(cals.map((c) => this.ensure(c.id, months, force).catch((e) => {
      failed = String(e?.message ?? e);
      console.warn("[mark-calendar]", c.name, e);
    })));
    this.lastError = failed;

    const out: CalEvent[] = [];
    const seen = new Set<string>();
    const now = Date.now();
    for (const c of cals) {
      for (const m of months) {
        const ch = this.chunks.get(`${c.id}|${m}`);
        if (!ch) continue;
        ch.used = now;
        for (const ev of ch.events) {
          if (seen.has(ev.key) || !overlaps(ev, start, end)) continue;
          seen.add(ev.key);
          out.push(ev);
        }
      }
    }
    return out;
  }

  /** Loads the months around a visible range in the background, so swiping to them is instant. */
  prefetch(start: Date, end: Date): void {
    if (!this.google.connected) return;
    const months = monthsOf(start, end);
    const before = monthId(new Date(monthStart(months[0]).getTime() - 86_400_000));
    const want = [before, ...months, nextMonth(months[months.length - 1])];
    for (const c of this.calendars().filter((x) => x.enabled)) {
      this.ensure(c.id, want, false).catch(() => { /* shown again when actually visible */ });
    }
  }

  // ---------- local updates after writes ----------

  /** Puts a created / changed event into the cache and redraws. */
  upsert(calendarId: string, g: GEvent): void {
    if (!g?.id) return;
    if (g.status === "cancelled") { this.removeEvent(calendarId, g.id); return; }
    const ev = toCalEvent(calendarId, g);
    for (const [k, ch] of this.chunks) {
      if (!k.startsWith(calendarId + "|")) continue;
      const m = k.slice(calendarId.length + 1);
      const from = monthStart(m), to = monthStart(nextMonth(m));
      const rest = ch.events.filter((e) => e.key !== ev.key);
      if (overlaps(ev, from, to)) rest.push(ev);
      ch.events = rest;
      ch.sig = signature(rest);
    }
    this.scheduleSave();
    this.rerender();
  }

  removeEvent(calendarId: string, eventId: string): void {
    this.removeWhere(calendarId, (g) => g.id === eventId);
  }

  /** Drops every cached event of a calendar that matches (e.g. a whole series). */
  removeWhere(calendarId: string, gone: (g: GEvent) => boolean): void {
    for (const [k, ch] of this.chunks) {
      if (!k.startsWith(calendarId + "|")) continue;
      ch.events = ch.events.filter((e) => !gone(e.g));
      ch.sig = signature(ch.events);
    }
    this.scheduleSave();
    this.rerender();
  }

  // ---------- loading ----------

  private ensure(calId: string, months: string[], force: boolean): Promise<void> {
    const now = Date.now();
    const missing: string[] = [];
    const stale: string[] = [];
    const waits: Promise<unknown>[] = [];
    for (const m of months) {
      const k = `${calId}|${m}`;
      const ch = this.chunks.get(k);
      const p = this.pending.get(k);
      if (p) { if (!ch) waits.push(p); continue; }
      if (!ch) missing.push(m);
      else if (force || now - ch.at > TTL) stale.push(m);
    }
    // Stale months: keep showing the cache, update quietly, redraw only if something changed.
    for (const run of runs(stale)) {
      this.fetchRun(calId, run).then((changed) => { if (changed) this.rerender(); }, (e) => console.warn("[mark-calendar] refresh", e));
    }
    for (const run of runs(missing)) waits.push(this.fetchRun(calId, run));
    return Promise.all(waits).then(() => undefined);
  }

  /** One request for a run of consecutive months, split into per-month chunks. */
  private fetchRun(calId: string, months: string[]): Promise<boolean> {
    const from = monthStart(months[0]);
    const to = monthStart(nextMonth(months[months.length - 1]));
    const p = this.google.listEvents(calId, from, to).then((list) => {
      const all = list.map((g) => toCalEvent(calId, g));
      const now = Date.now();
      let changed = false;
      for (const m of months) {
        const k = `${calId}|${m}`;
        const ms = monthStart(m), me = monthStart(nextMonth(m));
        const events = all.filter((e) => overlaps(e, ms, me));
        const sig = signature(events);
        const old = this.chunks.get(k);
        if (!old || old.sig !== sig) changed = true;
        this.chunks.set(k, { at: now, used: old?.used ?? now, events, sig });
      }
      this.scheduleSave();
      return changed;
    });
    for (const m of months) this.pending.set(`${calId}|${m}`, p);
    const done = () => { for (const m of months) if (this.pending.get(`${calId}|${m}`) === p) this.pending.delete(`${calId}|${m}`); };
    p.then(done, done);
    return p;
  }

  // ---------- offline copy ----------

  private load(): void {
    try {
      const raw = window.localStorage.getItem(this.storageKey());
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data?.v !== SAVE_VERSION || data.account !== this.account()) return;
      for (const [k, at, used, list] of data.chunks as [string, number, number, GEvent[]][]) {
        const calId = k.slice(0, k.lastIndexOf("|"));
        const events = list.map((g) => toCalEvent(calId, g));
        // Saved data is shown at once but always re-checked with Google on first use.
        this.chunks.set(k, { at: Math.min(at, Date.now() - TTL - 1), used, events, sig: signature(events) });
      }
    } catch (e) {
      console.warn("[mark-calendar] cache load", e);
    }
  }

  private scheduleSave(): void {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.save(), 2000);
  }

  /** Writes the most recently used months to localStorage (within a size budget). */
  save(): void {
    window.clearTimeout(this.saveTimer);
    try {
      const entries = [...this.chunks.entries()].sort((a, b) => b[1].used - a[1].used);
      const out: [string, number, number, GEvent[]][] = [];
      let size = 0;
      for (const [k, ch] of entries) {
        const item: [string, number, number, GEvent[]] = [k, ch.at, ch.used, ch.events.map((e) => e.g)];
        const len = JSON.stringify(item).length;
        if (size + len > SAVE_BUDGET) continue;
        size += len;
        out.push(item);
      }
      window.localStorage.setItem(this.storageKey(), JSON.stringify({ v: SAVE_VERSION, account: this.account(), chunks: out }));
    } catch (e) {
      console.warn("[mark-calendar] cache save", e);
    }
  }
}

/** Splits month ids into runs of consecutive months. */
function runs(months: string[]): string[][] {
  const out: string[][] = [];
  for (const m of [...months].sort()) {
    const last = out[out.length - 1];
    if (last && nextMonth(last[last.length - 1]) === m) last.push(m);
    else out.push([m]);
  }
  return out;
}
