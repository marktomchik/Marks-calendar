import type { GEvent } from "./google";

/** What to delete when the event repeats; same choice as in Google Calendar. */
export type DeleteScope = "this" | "following" | "all";

type When = { date?: string; dateTime?: string } | undefined;

const compact = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d+/, "");
const utc = (ms: number) => compact(new Date(ms).toISOString());

/** Comparable start; all-day dates are compared as UTC midnights. */
export function whenMs(w: When): number {
  return w?.dateTime ? Date.parse(w.dateTime) : w?.date ? Date.parse(w.date + "T00:00:00Z") : NaN;
}

/** The slot of the series an occurrence belongs to, even if it was moved to another time. */
export const slotOf = (g: GEvent): When => g.originalStartTime ?? g.start;

/** "20261222T100000" in the given time zone. */
function wallTime(ms: number, timeZone: string): string {
  const p: Record<string, string> = {};
  for (const { type, value } of new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(ms)) p[type] = value;
  return `${p.year}${p.month}${p.day}T${p.hour}${p.minute}${p.second}`;
}

/** Recurrence lines of a series that must stop right before `slot`. */
export function endBefore(master: GEvent, slot: When): string[] {
  const ms = whenMs(slot);
  // UNTIL is inclusive and has to be a plain date for all-day series, UTC otherwise.
  const until = slot?.date ? utc(ms - 86_400_000).slice(0, 8) : utc(ms - 1000);
  const out: string[] = [];
  for (const line of master.recurrence ?? []) {
    if (/^RRULE[:;]/i.test(line)) {
      const colon = line.indexOf(":");
      const parts = line.slice(colon + 1).split(";").filter((p) => p && !/^(UNTIL|COUNT)=/i.test(p));
      out.push(`${line.slice(0, colon)}:${[...parts, `UNTIL=${until}`].join(";")}`);
    } else if (/^RDATE[:;]/i.test(line)) {
      // Extra dates are not limited by UNTIL.
      const colon = line.indexOf(":");
      const tz = /TZID=([^;:]+)/i.exec(line.slice(0, colon))?.[1] ?? master.start.timeZone ?? "UTC";
      const limit = slot?.date ? utc(ms).slice(0, 8) : "";
      const keep = line.slice(colon + 1).split(",").filter((d) => d < (limit || (d.endsWith("Z") ? utc(ms) : wallTime(ms, tz))));
      if (keep.length) out.push(`${line.slice(0, colon)}:${keep.join(",")}`);
    } else out.push(line);
  }
  return out;
}
