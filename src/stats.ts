import type { Category } from "./labels";
import type { CalEvent } from "./store";

export type Period = "day" | "week" | "month" | "year" | "custom";
export interface Range { start: Date; end: Date }

export interface TitleStat { title: string; color: string; ms: number; count: number }
export interface CategoryStat extends Category { ms: number; count: number; titles: TitleStat[] }
export interface Bucket extends Range { ms: number; parts: Map<string, number> }
export interface Stats { total: number; count: number; allDay: number; categories: CategoryStat[]; buckets: Bucket[] }

const day = (d: Date, add = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + add);

/** Calendar days in a range (correct across the summer / winter time change). */
export function daysIn(r: Range): number {
  return Math.round((r.end.getTime() - r.start.getTime()) / 86_400_000);
}

export function periodRange(period: Exclude<Period, "custom">, anchor: Date, firstDay: number): Range {
  const y = anchor.getFullYear(), m = anchor.getMonth();
  if (period === "year") return { start: new Date(y, 0, 1), end: new Date(y + 1, 0, 1) };
  if (period === "month") return { start: new Date(y, m, 1), end: new Date(y, m + 1, 1) };
  if (period === "day") return { start: day(anchor), end: day(anchor, 1) };
  const start = day(anchor, -((anchor.getDay() - firstDay + 7) % 7));
  return { start, end: day(start, 7) };
}

/** The same kind of period, n steps later (or earlier). */
export function shiftRange(period: Period, r: Range, n: number): Range {
  const { start, end } = r;
  const y = start.getFullYear(), m = start.getMonth();
  if (period === "year") return { start: new Date(y + n, 0, 1), end: new Date(y + n + 1, 0, 1) };
  if (period === "month") return { start: new Date(y, m + n, 1), end: new Date(y, m + n + 1, 1) };
  const len = daysIn(r);
  return { start: day(start, n * len), end: day(end, n * len) };
}

/** Columns of the chart: days, or months for long periods. */
export function bucketsOf(r: Range): Range[] {
  const byMonth = daysIn(r) > 62;
  const out: Range[] = [];
  for (let s = r.start; s < r.end;) {
    const next = byMonth ? new Date(s.getFullYear(), s.getMonth() + 1, 1) : day(s, 1);
    const e = next < r.end ? next : r.end;
    out.push({ start: s, end: e });
    s = e;
  }
  return out;
}

/**
 * Adds up event time per category. Only the part of an event inside [start, until) counts.
 * `known` categories are listed even with no time.
 * All-day events have no hours, so they are only counted. Overlapping events each count in full.
 */
export function computeStats(events: CalEvent[], r: Range, until: Date, categoryOf: (ev: CalEvent) => Category, colorOf: (ev: CalEvent) => string, known: Category[] = []): Stats {
  const from = r.start.getTime();
  const to = Math.min(r.end.getTime(), until.getTime());
  const cats = new Map<string, CategoryStat>();
  const titles = new Map<string, Map<string, TitleStat>>();
  const buckets: Bucket[] = bucketsOf(r).map((b) => ({ ...b, ms: 0, parts: new Map() }));
  let total = 0, count = 0, allDay = 0;

  for (const ev of events) {
    const s = Math.max(ev.start.getTime(), from), e = Math.min(ev.end.getTime(), to);
    if (e <= s) continue;
    if (ev.allDay) { allDay++; continue; }
    const c = categoryOf(ev);
    let cat = cats.get(c.key);
    if (!cat) { cats.set(c.key, cat = { ...c, ms: 0, count: 0, titles: [] }); titles.set(c.key, new Map()); }
    cat.ms += e - s; cat.count++;
    total += e - s; count++;

    const title = ev.g.summary?.trim() || "(без назви)";
    const byTitle = titles.get(c.key)!;
    const t = byTitle.get(title.toLowerCase()) ?? { title, color: colorOf(ev), ms: 0, count: 0 };
    t.ms += e - s; t.count++;
    byTitle.set(title.toLowerCase(), t);

    for (const b of buckets) {
      const part = Math.min(e, b.end.getTime()) - Math.max(s, b.start.getTime());
      if (part <= 0) continue;
      b.ms += part;
      b.parts.set(c.key, (b.parts.get(c.key) ?? 0) + part);
    }
  }
  for (const c of known) if (!cats.has(c.key)) { cats.set(c.key, { ...c, ms: 0, count: 0, titles: [] }); titles.set(c.key, new Map()); }
  // Categories from the biggest, then everything without a category, then the empty ones.
  const group = (c: CategoryStat) => (!c.ms ? 2 : c.labelled ? 0 : 1);
  const categories = [...cats.values()].sort((a, b) => group(a) - group(b) || b.ms - a.ms || a.name.localeCompare(b.name, "uk"));
  for (const c of categories) c.titles = [...titles.get(c.key)!.values()].sort((a, b) => b.ms - a.ms);
  return { total, count, allDay, categories, buckets };
}

/** "12 год 30 хв" */
export function hoursText(ms: number): string {
  const min = Math.round(ms / 60_000);
  const h = Math.floor(min / 60), m = min % 60;
  if (!h) return `${m} хв`;
  return m ? `${h} год ${m} хв` : `${h} год`;
}

/** Round axis step in hours giving at most four grid lines. */
export function axisStep(maxHours: number): number {
  for (const s of [1, 2, 3, 6, 12, 24, 50, 100, 200, 250]) if (maxHours / s <= 4) return s;
  return Math.ceil(maxHours / 400) * 100;
}
