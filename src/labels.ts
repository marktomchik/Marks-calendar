import { EVENT_COLOR_NAMES, EVENT_COLOR_ORDER, EVENT_COLORS, type GEvent } from "./google";
import type { CalendarInfo, EventLabel } from "./settings";
import type { CalEvent } from "./store";

/**
 * Google Calendar categories ("event labels"): each has its own name and any colour, and belongs to one calendar.
 * They supersede the old fixed palette of 11 colours (`colorId`). Calendars whose categories could not be read
 * (no permission yet, or not supported) keep working with `colorId`.
 */
export interface Category {
  /** Stable key for grouping; categories with the same name in different calendars share it. */
  key: string;
  name: string;
  color: string;
  /** False for "no category". */
  labelled: boolean;
}

export const DEFAULT_COLOR = "#4ca8df";

const NAME_BY_HEX = new Map(Object.entries(EVENT_COLORS).map(([id, hex]) => [hex, EVENT_COLOR_NAMES[id]]));

export function hasLabels(cal: CalendarInfo | undefined): boolean {
  return !!cal?.labels?.length;
}

/** Categories may have no name in Google; then the name of the colour is shown. */
export function labelName(l: EventLabel): string {
  return l.name?.trim() || NAME_BY_HEX.get(l.color.toLowerCase()) || "Без назви";
}

export function labelOf(g: GEvent, cal: CalendarInfo | undefined): EventLabel | undefined {
  return g.eventLabelId ? cal?.labels?.find((l) => l.id === g.eventLabelId) : undefined;
}

/** Colour of an event, the same as in Google: category → old event colour → calendar. */
export function eventColor(g: GEvent, cal: CalendarInfo | undefined): string {
  return labelOf(g, cal)?.color ?? (g.colorId ? EVENT_COLORS[g.colorId] : undefined) ?? cal?.color ?? DEFAULT_COLOR;
}

/** Google only calls a label a category when it has a name; the rest are plain colours. */
const isNamed = (l: EventLabel) => !!l.name?.trim();

/** All named categories of a calendar, also those without events. */
export function categoriesOf(cal: CalendarInfo): Category[] {
  return (cal.labels ?? []).filter(isNamed).map((l) => ({ key: `name:${labelName(l).toLowerCase()}`, name: labelName(l), color: l.color, labelled: true }));
}

/** Category of an event. A colour without a name counts as "no category", like in Google. */
export function categoryOf(ev: CalEvent, cal: CalendarInfo | undefined, severalCalendars = false): Category {
  const color = eventColor(ev.g, cal);
  const label = labelOf(ev.g, cal);
  if (label && isNamed(label)) {
    const name = labelName(label);
    return { key: `name:${name.toLowerCase()}`, name, color, labelled: true };
  }
  // Calendars without categories: the old colours are the only way to group events.
  const colorName = ev.g.colorId && !hasLabels(cal) ? EVENT_COLOR_NAMES[ev.g.colorId] : undefined;
  if (colorName) return { key: `name:${colorName.toLowerCase()}`, name: colorName, color, labelled: true };
  // A category we know nothing about: its name can't be read yet, or it was deleted in Google.
  if (ev.g.eventLabelId && !label) return { key: `id:${ev.g.eventLabelId}`, name: "Невідома категорія", color, labelled: true };
  return {
    key: `none:${ev.calendarId}`,
    name: severalCalendars && cal ? `${cal.name} (без категорії)` : "Без категорії",
    color: cal?.color ?? DEFAULT_COLOR,
    labelled: false,
  };
}

// ---------- picking a category / colour ----------
// A "pick" is a category id when the calendar has categories, otherwise a colorId; "" = calendar's colour.

export function pickOf(g: GEvent, cal: CalendarInfo | undefined): string {
  return (hasLabels(cal) ? g.eventLabelId : g.colorId) ?? "";
}

/** [pick, colour, name] for the picker; the calendar's own colour comes first. */
export function pickOptions(cal: CalendarInfo | undefined): [string, string, string][] {
  const calColor = cal?.color ?? DEFAULT_COLOR;
  if (hasLabels(cal)) {
    // Named categories first, then plain colours, as in Google's own menu.
    const labels = [...cal!.labels!].sort((a, b) => Number(isNamed(b)) - Number(isNamed(a)) || (isNamed(a) ? labelName(a).localeCompare(labelName(b), "uk") : 0));
    return [["", calColor, "Без категорії"], ...labels.map((l) => [l.id, l.color, labelName(l)] as [string, string, string])];
  }
  return [
    ["", calColor, "Колір календаря"],
    ...EVENT_COLOR_ORDER.map((id) => [id, EVENT_COLORS[id], EVENT_COLOR_NAMES[id]] as [string, string, string]),
  ];
}

/** True for a label that is just a colour (no name in Google). */
export function isPlainColor(cal: CalendarInfo | undefined, pick: string): boolean {
  const l = pick ? cal?.labels?.find((x) => x.id === pick) : undefined;
  return !!l && !isNamed(l);
}

/** Fields to send to Google when the user picked a category / colour. */
export function pickPatch(cal: CalendarInfo | undefined, pick: string): Partial<GEvent> {
  return hasLabels(cal) ? { eventLabelId: pick } : { colorId: pick || null };
}

/** The event as it will look after the pick (shown before Google answers). */
export function withPick(g: GEvent, cal: CalendarInfo | undefined, pick: string): GEvent {
  return hasLabels(cal)
    ? { ...g, eventLabelId: pick || undefined, colorId: undefined }
    : { ...g, eventLabelId: undefined, colorId: pick || undefined };
}

/** Sent along with unrelated changes (time, title), so Google never drops the category. */
export function keepLabel(g: GEvent): Partial<GEvent> {
  return g.eventLabelId ? { eventLabelId: g.eventLabelId } : {};
}
