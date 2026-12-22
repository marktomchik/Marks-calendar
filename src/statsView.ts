import { ItemView, Platform, setIcon, WorkspaceLeaf } from "obsidian";
import type MarkCalendarPlugin from "./main";
import { categoriesOf, categoryOf, eventColor } from "./labels";
import { localDate, ymd } from "./store";
import { axisStep, Bucket, computeStats, daysIn, hoursText, Period, periodRange, Range, shiftRange, Stats } from "./stats";
import { LABELS_HINT } from "./view";

export const STATS_VIEW_TYPE = "mark-calendar-stats";

const PERIODS: [Period, string][] = [["day", "День"], ["week", "Тиждень"], ["month", "Місяць"], ["year", "Рік"], ["custom", "Період"]];
const PREVIOUS: Record<Period, string> = {
  day: "за попередній день", week: "за попередній тиждень", month: "за попередній місяць", year: "за попередній рік", custom: "за попередній такий самий період",
};
const HOUR = 3_600_000;
const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("uk-UA", o);
const dayLong = fmt({ weekday: "long", day: "numeric", month: "long", year: "numeric" });
const dayShort = fmt({ day: "numeric", month: "short", year: "numeric" });
const dayTip = fmt({ weekday: "short", day: "numeric", month: "long" });
const monthLong = fmt({ month: "long", year: "numeric" });
const monthShort = fmt({ month: "short" });
const weekday = fmt({ weekday: "short" });

/** How much time went to each category: day, week, month, year or any period. */
export class StatsView extends ItemView {
  private period: Period = "month";
  private range!: Range;
  private expanded = new Set<string>();
  private unsub: (() => void) | null = null;
  private loadRun = 0;
  private bodyEl!: HTMLElement;
  private headEl!: HTMLElement;

  constructor(leaf: WorkspaceLeaf, private plugin: MarkCalendarPlugin) {
    super(leaf);
  }

  getViewType(): string { return STATS_VIEW_TYPE; }
  getDisplayText(): string { return "Статистика часу"; }
  getIcon(): string { return "bar-chart-2"; }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("mc-stats");
    root.toggleClass("mc-stats-mobile", Platform.isMobile);
    const saved = this.plugin.settings.statsPeriod as Period;
    this.period = saved !== "custom" && PERIODS.some(([p]) => p === saved) ? saved : "month";
    this.range = this.rangeAt(new Date());
    this.headEl = root.createDiv({ cls: "mc-stats-head" });
    this.bodyEl = root.createDiv({ cls: "mc-stats-body" });
    this.unsub = this.plugin.store.onChange(() => this.reload());
    this.renderHead();
    await this.reload();
  }

  async onClose(): Promise<void> {
    this.unsub?.();
    this.loadRun++;
  }

  refresh(): void {
    this.plugin.store.refresh();
    this.plugin.syncLabels().catch((e) => console.warn("[mark-calendar] categories", e));
  }

  private rangeAt(d: Date): Range {
    return this.period === "custom" ? this.range : periodRange(this.period, d, this.plugin.settings.firstDay);
  }

  private show(range: Range): void {
    this.range = range;
    this.renderHead();
    this.reload();
  }

  private setPeriod(p: Period, range?: Range): void {
    const now = new Date();
    // Keep looking at the same time: today if it is on screen, otherwise the start of the period.
    const anchor = now >= this.range.start && now < this.range.end ? now : this.range.start;
    this.period = p;
    this.plugin.settings.statsPeriod = p;
    this.plugin.saveSettings();
    this.show(range ?? this.rangeAt(anchor));
  }

  // ---------- header ----------

  private renderHead(): void {
    const el = this.headEl;
    const s = this.plugin.settings;
    el.empty();

    const tabs = el.createDiv({ cls: "mc-stats-tabs" });
    for (const [p, name] of PERIODS) {
      const b = tabs.createEl("button", { text: name, cls: p === this.period ? "is-active" : "" });
      b.setAttr("aria-pressed", String(p === this.period));
      b.onclick = () => this.setPeriod(p);
    }

    const nav = el.createDiv({ cls: "mc-stats-nav" });
    this.iconButton(nav, "chevron-left", "Попередній період", () => this.show(shiftRange(this.period, this.range, -1)));
    if (this.period === "custom") this.renderDates(nav);
    else nav.createDiv({ cls: "mc-stats-title", text: this.rangeTitle() });
    this.iconButton(nav, "chevron-right", "Наступний період", () => this.show(shiftRange(this.period, this.range, 1)));

    const tools = el.createDiv({ cls: "mc-stats-tools" });
    if (this.period !== "custom") {
      tools.createEl("button", { text: "Сьогодні" }).onclick = () => this.show(this.rangeAt(new Date()));
    }
    const label = tools.createEl("label", { cls: "mc-stats-planned" });
    label.setAttr("title", "Рахувати також події, які ще не відбулися");
    const box = label.createEl("input", { type: "checkbox" });
    box.checked = s.statsPlanned;
    box.onchange = () => { s.statsPlanned = box.checked; this.plugin.saveSettings(); this.reload(); };
    label.createSpan({ text: "Із запланованим" });
    this.iconButton(tools, "calendar-days", "Відкрити календар", () => this.plugin.activateView());
    this.iconButton(tools, "refresh-cw", "Оновити з Google", () => this.refresh());
  }

  private iconButton(el: HTMLElement, icon: string, label: string, fn: () => void): void {
    const b = el.createEl("button", { cls: "mc-stats-icon" });
    setIcon(b, icon);
    b.setAttr("aria-label", label);
    b.onclick = fn;
  }

  private renderDates(el: HTMLElement): void {
    const box = el.createDiv({ cls: "mc-stats-dates" });
    const input = (label: string, value: Date, set: (d: Date) => void) => {
      const i = box.createEl("input", { type: "date" });
      i.value = ymd(value);
      i.setAttr("aria-label", label);
      // "change" also fires for half-typed years, so ignore anything implausible.
      i.onchange = () => { if (/^[12]\d{3}-/.test(i.value)) set(localDate(i.value)); };
    };
    const after = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
    const { start, end } = this.range;
    input("Від", start, (d) => this.show({ start: d, end: d < end ? end : after(d, 1) }));
    box.createSpan({ text: "–" });
    input("До (включно)", after(end, -1), (d) => this.show({ start: d < start ? d : start, end: after(d, 1) }));
  }

  private rangeTitle(): string {
    const { start, end } = this.range;
    if (this.period === "year") return String(start.getFullYear());
    if (this.period === "month") return monthLong.format(start);
    if (this.period === "day") return dayLong.format(start);
    return `${dayShort.format(start)} – ${dayShort.format(new Date(end.getTime() - 1))}`;
  }

  // ---------- data ----------

  private async reload(): Promise<void> {
    const run = ++this.loadRun;
    if (!this.plugin.google.connected) {
      this.message("Google Calendar не підключено. Натисніть, щоб відкрити налаштування.", () => this.plugin.openSettings());
      return;
    }
    if (!this.bodyEl.childElementCount) this.message("Завантажую події…");
    this.bodyEl.addClass("is-loading");
    const range = this.range;
    const prev = shiftRange(this.period, range, -1);
    const store = this.plugin.store;
    const events = await store.range(range.start, range.end);
    const error = store.lastError;
    const before = await store.range(prev.start, prev.end);
    const prevError = store.lastError;
    if (run !== this.loadRun) return; // another period was chosen meanwhile
    this.plugin.noticeEvents(events);

    const now = new Date();
    const visible = this.plugin.settings.calendars.filter((c) => c.enabled);
    const several = visible.length > 1;
    const known = visible.flatMap(categoriesOf);
    const color = (ev: Parameters<typeof categoryOf>[0]) => eventColor(ev.g, this.plugin.calendarById(ev.calendarId));
    const cat = (ev: Parameters<typeof categoryOf>[0]) => categoryOf(ev, this.plugin.calendarById(ev.calendarId), several);
    const until = this.plugin.settings.statsPlanned || now > range.end ? range.end : now;
    // A period still going on is compared with the same part of the previous one.
    const partial = until < range.end && until > range.start;
    const prevUntil = partial ? new Date(Math.min(prev.end.getTime(), prev.start.getTime() + until.getTime() - range.start.getTime())) : prev.end;
    this.render(computeStats(events, range, until, cat, color, known), prevError ? null : computeStats(before, prev, prevUntil, cat, color), until, partial, error);
  }

  private message(text: string, onClick?: () => void): void {
    this.bodyEl.empty();
    this.bodyEl.removeClass("is-loading");
    const el = this.bodyEl.createDiv({ cls: "mc-stats-empty", text });
    if (onClick) { el.addClass("is-link"); el.onclick = onClick; }
  }

  // ---------- body ----------

  private render(st: Stats, prev: Stats | null, until: Date, partial: boolean, error: string | null): void {
    const el = this.bodyEl;
    const scroll = el.scrollTop;
    el.empty();
    el.removeClass("is-loading");

    if (this.plugin.google.labelsDenied) {
      const hint = el.createDiv({ cls: "mc-connect-hint", text: LABELS_HINT });
      hint.onclick = () => this.plugin.connectGoogle();
    }
    if (error) el.createDiv({ cls: "mc-stats-error", text: `Не всі події завантажено, цифри можуть бути неповними: ${error}` });
    if (!st.count) {
      const future = until <= this.range.start;
      el.createDiv({ cls: "mc-stats-empty", text: future ? "Цей період ще попереду. Увімкніть «Із запланованим», щоб побачити майбутні події." : "За цей період немає подій із часом." });
      if (st.allDay) this.footnote(el, st);
      return;
    }

    const sum = el.createDiv({ cls: "mc-stats-sum" });
    const tile = (label: string, value: string, note = "") => {
      const t = sum.createDiv({ cls: "mc-stats-tile" });
      t.createDiv({ cls: "mc-stats-tile-l", text: label });
      t.createDiv({ cls: "mc-stats-tile-v", text: value });
      if (note) t.createDiv({ cls: "mc-stats-tile-n", text: note });
    };
    tile("Усього", hoursText(st.total), prev?.total ? `${this.delta(st.total - prev.total)} ${PREVIOUS[this.period]}${partial ? " на цей момент" : ""}` : "");
    const days = daysIn({ start: this.range.start, end: partial ? new Date(until.getFullYear(), until.getMonth(), until.getDate() + 1) : this.range.end });
    if (days > 1) tile("У середньому за день", hoursText(st.total / days), `за ${days} дн.`);
    tile("Подій", String(st.count));

    if (st.buckets.length > 1) this.chart(el, st);
    this.list(el, st, prev);
    this.footnote(el, st);
    el.scrollTop = scroll;
  }

  private delta(ms: number): string {
    if (Math.abs(ms) < 60_000) return "стільки ж, як";
    return `${hoursText(Math.abs(ms))} ${ms > 0 ? "більше" : "менше"}, ніж`;
  }

  private footnote(el: HTMLElement, st: Stats): void {
    const notes = ["Якщо події накладаються, кожна рахується повністю."];
    if (st.allDay) notes.push(`Подій на весь день: ${st.allDay} — вони не мають годин, тому не враховані.`);
    el.createDiv({ cls: "mc-stats-foot", text: notes.join(" ") });
  }

  /** Stacked columns: hours per day (per month for long periods). */
  private chart(el: HTMLElement, st: Stats): void {
    const byMonth = daysIn(this.range) > 62;
    const max = Math.max(...st.buckets.map((b) => b.ms)) / HOUR;
    const step = axisStep(max);
    const top = Math.max(step, Math.ceil(max / step) * step);

    const box = el.createDiv({ cls: "mc-chart" });
    box.createDiv({ cls: "mc-chart-h", text: byMonth ? "Години за місяцями" : "Години за днями" });
    const plot = box.createDiv({ cls: "mc-chart-plot" });
    for (let h = 0; h <= top; h += step) {
      const line = plot.createDiv({ cls: "mc-chart-line" });
      line.style.bottom = `${(h / top) * 100}%`;
      line.createSpan({ text: String(h) });
    }
    const cols = plot.createDiv({ cls: "mc-chart-cols" });
    const axis = box.createDiv({ cls: "mc-chart-axis" });
    const tip = plot.createDiv({ cls: "mc-chart-tip mc-hidden" });
    const every = Math.ceil(st.buckets.length / (Platform.isMobile ? 8 : 16));
    const today = new Date();

    st.buckets.forEach((b, i) => {
      const col = cols.createEl("button", { cls: "mc-chart-col" });
      const name = byMonth ? monthLong.format(b.start) : dayTip.format(b.start);
      col.setAttr("aria-label", `${name}: ${hoursText(b.ms)}`);
      const stack = col.createDiv({ cls: "mc-chart-stack" });
      stack.style.height = `${(b.ms / HOUR / top) * 100}%`;
      // The biggest category of the period sits at the baseline in every column.
      for (const c of st.categories) {
        const ms = b.parts.get(c.key);
        if (!ms) continue;
        const seg = stack.createDiv({ cls: "mc-chart-seg" });
        seg.style.flexGrow = String(ms);
        seg.style.background = c.color;
      }
      const showTip = () => this.showTip(tip, plot, col, b, st, name);
      col.addEventListener("mouseenter", showTip);
      col.addEventListener("focus", showTip);
      col.addEventListener("mouseleave", () => tip.addClass("mc-hidden"));
      col.addEventListener("blur", () => tip.addClass("mc-hidden"));
      // Phone: a tap shows the numbers; computer: a click opens that day / month.
      col.onclick = () => {
        if (Platform.isMobile) { showTip(); return; }
        const p = byMonth ? "month" : "day";
        this.setPeriod(p, periodRange(p, b.start, this.plugin.settings.firstDay));
      };

      const isNow = today >= b.start && today < b.end;
      const text = byMonth ? monthShort.format(b.start) : st.buckets.length <= 7 ? `${weekday.format(b.start)} ${b.start.getDate()}` : String(b.start.getDate());
      axis.createSpan({ cls: isNow ? "is-now" : "", text: i % every === 0 ? text : "" });
    });
  }

  private showTip(tip: HTMLElement, plot: HTMLElement, col: HTMLElement, b: Bucket, st: Stats, name: string): void {
    tip.empty();
    tip.createDiv({ cls: "mc-chart-tip-h", text: `${name} · ${hoursText(b.ms)}` });
    const parts = st.categories.filter((c) => b.parts.has(c.key)).sort((x, y) => b.parts.get(y.key)! - b.parts.get(x.key)!);
    for (const c of parts.slice(0, 10)) {
      const r = tip.createDiv({ cls: "mc-chart-tip-r" });
      r.createSpan({ cls: "mc-cat-dot" }).style.background = c.color;
      r.createSpan({ cls: "mc-chart-tip-n", text: c.name });
      r.createSpan({ text: hoursText(b.parts.get(c.key)!) });
    }
    if (parts.length > 10) tip.createDiv({ text: `і ще ${parts.length - 10}` });
    tip.removeClass("mc-hidden");
    const p = plot.getBoundingClientRect(), c = col.getBoundingClientRect();
    const x = c.left - p.left + c.width / 2 - tip.offsetWidth / 2;
    tip.style.left = `${Math.max(0, Math.min(x, p.width - tip.offsetWidth))}px`;
  }

  /** Categories from the biggest; a click shows the events inside. */
  private list(el: HTMLElement, st: Stats, prev: Stats | null): void {
    const box = el.createDiv({ cls: "mc-stats-list" });
    const max = Math.max(...st.categories.map((c) => c.ms));
    const before = new Map(prev?.categories.map((c) => [c.key, c.ms]));
    for (const c of st.categories) {
      const item = box.createDiv({ cls: "mc-stats-item" + (c.ms ? "" : " is-empty") });
      const row = item.createEl("button", { cls: "mc-stats-row" });
      row.createSpan({ cls: "mc-cat-dot" }).style.background = c.color;
      row.createSpan({ cls: "mc-stats-name", text: c.name });
      row.createSpan({ cls: "mc-stats-time", text: hoursText(c.ms) });
      const share = (c.ms / st.total) * 100;
      row.createSpan({ cls: "mc-stats-pct", text: !c.ms ? "" : share < 1 ? "<1%" : `${Math.round(share)}%` });
      if (!c.ms) { row.disabled = true; continue; }
      const bar = row.createDiv({ cls: "mc-stats-bar" }).createDiv();
      bar.style.width = `${(c.ms / max) * 100}%`;
      bar.style.background = c.color;

      const details = item.createDiv({ cls: "mc-stats-details" });
      const sync = () => {
        const open = this.expanded.has(c.key);
        row.setAttr("aria-expanded", String(open));
        details.toggleClass("mc-hidden", !open);
        if (!open || details.childElementCount) return;
        if (prev?.total) details.createDiv({ cls: "mc-stats-tile-n", text: `${this.delta(c.ms - (before.get(c.key) ?? 0))} ${PREVIOUS[this.period]}` });
        for (const t of c.titles.slice(0, 30)) {
          const r = details.createDiv({ cls: "mc-stats-sub" });
          // Events without a category may still have different colours.
          if (!c.labelled) r.createSpan({ cls: "mc-cat-dot" }).style.background = t.color;
          r.createSpan({ cls: "mc-stats-sub-n", text: t.count > 1 ? `${t.title} × ${t.count}` : t.title });
          r.createSpan({ text: hoursText(t.ms) });
        }
        if (c.titles.length > 30) details.createDiv({ cls: "mc-stats-tile-n", text: `і ще ${c.titles.length - 30}` });
      };
      row.onclick = () => { if (!this.expanded.delete(c.key)) this.expanded.add(c.key); sync(); };
      sync();
    }
  }
}
