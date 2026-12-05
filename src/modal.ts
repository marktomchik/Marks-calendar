import { App, Modal, Notice, Platform, Setting, setIcon } from "obsidian";
import { EVENT_COLOR_NAMES, EVENT_COLOR_ORDER, EVENT_COLORS, GEvent, textColorFor } from "./google";
import type { CalendarInfo } from "./settings";
import type { CalEvent } from "./store";
import { ymd } from "./store";
import { durationString, timeString } from "./notes";

export interface EventModalActions {
  calendars: CalendarInfo[];
  defaultCalendarId: string;
  save(calendarId: string, body: Partial<GEvent>, existing?: CalEvent): Promise<void>;
  /** Changes only the colour ("" = colour of the calendar) and writes it to Google right away. */
  setColor(ev: CalEvent, colorId: string): Promise<void>;
  remove(ev: CalEvent): Promise<void>;
  openNote(ev: CalEvent): Promise<void>;
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** Options of Google's colour picker: "calendar colour" first, then the 11 event colours. */
export function colorOptions(calColor: string): [string, string, string][] {
  return [
    ["", calColor, "Колір календаря"],
    ...EVENT_COLOR_ORDER.map((id) => [id, EVENT_COLORS[id], EVENT_COLOR_NAMES[id]] as [string, string, string]),
  ];
}

/** Round swatches like in Google Calendar, with the name of the chosen colour underneath. */
export function renderPalette(el: HTMLElement, calColor: string, selected: string, onPick: (id: string) => void): void {
  el.empty();
  const options = colorOptions(calColor);
  for (const [id, hex, name] of options) {
    const b = el.createEl("button", { cls: "mc-color" + (id ? "" : " mc-color-default") });
    b.style.background = hex;
    b.style.color = textColorFor(hex);
    b.setAttr("aria-label", name);
    b.setAttr("title", name);
    b.setAttr("type", "button");
    if (id === selected) { b.addClass("is-selected"); setIcon(b, "check"); }
    b.onclick = (e) => { e.preventDefault(); onPick(id); };
  }
  const chosen = options.find(([id]) => id === selected) ?? options[0];
  el.createDiv({ cls: "mc-color-name", text: chosen[2] });
}

/**
 * Phone: one small chip "● Павич ▾" instead of 12 big circles. Tap it → a tight 6×2 grid of dots;
 * picking a colour folds the grid back.
 */
export class CompactPalette {
  private open = false;
  private calColor = "#4ca8df";
  private selected = "";

  constructor(private el: HTMLElement, private label: string, private onPick: (id: string) => void) {
    el.addClass("mc-cpal");
  }

  render(calColor: string, selected: string): void {
    this.calColor = calColor;
    this.selected = selected;
    const el = this.el;
    el.empty();
    const options = colorOptions(calColor);
    const chosen = options.find(([id]) => id === selected) ?? options[0];

    el.createSpan({ cls: "mc-cpal-label", text: this.label });
    const chip = el.createEl("button", { cls: "mc-cpal-chip" + (this.open ? " is-open" : "") });
    chip.setAttr("type", "button");
    chip.setAttr("aria-expanded", String(this.open));
    const dot = chip.createSpan({ cls: "mc-cpal-dot" });
    dot.style.background = chosen[1];
    chip.createSpan({ cls: "mc-cpal-name", text: chosen[2] });
    setIcon(chip.createSpan({ cls: "mc-cpal-chev" }), "chevron-down");
    chip.onclick = (e) => { e.preventDefault(); this.open = !this.open; this.render(this.calColor, this.selected); };

    if (!this.open) return;
    const grid = el.createDiv({ cls: "mc-cpal-grid" });
    for (const [id, hex, name] of options) {
      const b = grid.createEl("button", { cls: "mc-color mc-cpal-swatch" + (id ? "" : " mc-color-default") });
      b.style.background = hex;
      b.style.color = textColorFor(hex);
      b.setAttr("aria-label", name);
      b.setAttr("type", "button");
      if (id === selected) { b.addClass("is-selected"); setIcon(b, "check"); }
      b.onclick = (e) => { e.preventDefault(); this.open = false; this.onPick(id); };
    }
  }
}

function addDays(s: string, n: number): string {
  const [y, m, d] = s.split("-").map(Number);
  return ymd(new Date(y, m - 1, d + n));
}

/** Details view for an existing event, with buttons for note / edit / delete. */
export class EventDetailsModal extends Modal {
  constructor(app: App, private ev: CalEvent, private calName: string, private color: string, private actions: EventModalActions) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, ev } = this;
    contentEl.addClass("mc-details");
    const head = contentEl.createDiv({ cls: "mc-details-head" });
    const dot = head.createSpan({ cls: "mc-dot" });
    dot.style.background = this.color;
    head.createEl("h3", { text: ev.g.summary ?? "Без назви" });

    const fmt = new Intl.DateTimeFormat("uk-UA", { weekday: "long", day: "numeric", month: "long" });
    const rows: [string, string][] = [
      ["📅", `${fmt.format(ev.start)} · ${timeString(ev)}`],
      ["⏱", `Тривалість: ${durationString(ev)}`],
      ["🗂", this.calName],
    ];
    if (ev.g.location) rows.push(["📍", ev.g.location]);
    if (ev.g.recurringEventId) rows.push(["🔁", "Повторювана подія (зміни стосуються лише цього разу)"]);
    for (const [i, t] of rows) {
      const r = contentEl.createDiv({ cls: "mc-details-row" });
      r.createSpan({ text: i });
      r.createSpan({ text: t });
    }
    if (ev.g.description) {
      contentEl.createDiv({ cls: "mc-details-desc", text: ev.g.description.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "") });
    }

    const cal = this.actions.calendars.find((c) => c.id === ev.calendarId);
    const readOnly = cal?.readOnly;
    if (!readOnly) {
      const calColor = cal?.color ?? "#4ca8df";
      const palette = contentEl.createDiv({ cls: "mc-colors mc-details-colors" });
      let current = ev.g.colorId ?? "";
      let busy = false;
      let compact: CompactPalette | null = null;
      const paint = (onPick: (id: string) => void) => {
        if (Platform.isMobile) {
          compact ??= new CompactPalette(palette, "Колір", (id) => onPick(id));
          compact.render(calColor, current);
        } else renderPalette(palette, calColor, current, onPick);
      };
      const draw = () => paint(async (id) => {
        if (busy || id === current) return;
        const before = current;
        busy = true;
        current = id;
        dot.style.background = (id && EVENT_COLORS[id]) || calColor;
        draw();
        try {
          await this.actions.setColor(this.ev, id);
          this.ev.g.colorId = id || undefined; // so «Редагувати» opens with the new colour
        } catch (e: any) {
          current = before;
          dot.style.background = (before && EVENT_COLORS[before]) || calColor;
          draw();
          new Notice(`Колір не змінено: ${e.message ?? String(e)}`, 8000);
        } finally {
          busy = false;
        }
      });
      draw();
    }
    const s = new Setting(contentEl).setClass("mc-buttons");
    s.addButton((b) => b.setButtonText("📝 Нотатка").setCta().onClick(async () => { this.close(); await this.actions.openNote(ev); }));
    if (!readOnly) {
      s.addButton((b) => b.setButtonText("Редагувати").onClick(() => {
        this.close();
        new EventEditModal(this.app, this.actions, { existing: ev }).open();
      }));
      s.addButton((b) => b.setButtonText("Видалити").setWarning().onClick(async () => {
        b.setDisabled(true);
        try { await this.actions.remove(ev); this.close(); } catch (e: any) { new Notice(e.message); b.setDisabled(false); }
      }));
    }
    if (ev.g.htmlLink) s.addExtraButton((b) => b.setIcon("external-link").setTooltip("Відкрити в Google").onClick(() => window.open(ev.g.htmlLink)));
  }

  onClose(): void { this.contentEl.empty(); }
}

/** Create / edit form. */
export class EventEditModal extends Modal {
  private title = "";
  private location = "";
  private description = "";
  private allDay = false;
  private date = "";
  private endDate = "";
  private start = "09:00";
  private end = "10:00";
  private calendarId: string;
  /** Google colorId ("1"–"11"), or "" = colour of the calendar. */
  private colorId = "";
  private colorsEl!: HTMLElement;

  constructor(app: App, private actions: EventModalActions, private init: { existing?: CalEvent; start?: Date; end?: Date; allDay?: boolean }) {
    super(app);
    const ex = init.existing;
    this.calendarId = ex?.calendarId ?? actions.defaultCalendarId ?? actions.calendars[0]?.id;
    if (ex) {
      this.title = ex.g.summary ?? "";
      this.colorId = ex.g.colorId ?? "";
      this.location = ex.g.location ?? "";
      this.description = ex.g.description ?? "";
      this.allDay = ex.allDay;
      this.date = ymd(ex.start);
      this.endDate = ex.allDay ? addDays(ymd(ex.end), -1) : ymd(ex.end);
      this.start = hhmm(ex.start);
      this.end = hhmm(ex.end);
    } else {
      const s = init.start ?? new Date();
      const e = init.end ?? new Date(s.getTime() + 3_600_000);
      this.allDay = !!init.allDay;
      this.date = ymd(s);
      this.endDate = this.allDay ? addDays(ymd(e), -1) : ymd(e);
      if (this.endDate < this.date) this.endDate = this.date;
      this.start = hhmm(s);
      this.end = hhmm(e);
    }
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("mc-edit");
    this.titleEl.setText(this.init.existing ? "Редагувати подію" : "Нова подія");

    const ex = this.init.existing;
    if (Platform.isMobile) this.modalEl.addClass("mc-mobile-modal");
    if (ex?.g.recurringEventId) contentEl.createDiv({ cls: "mc-edit-note", text: "🔁 Повторювана подія — зміни стосуються лише цього разу" });

    new Setting(contentEl).setName("Назва").addText((t) => {
      t.setValue(this.title).onChange((v) => (this.title = v));
      // On a phone the keyboard would cover the form when you only want to tweak an existing event.
      if (!ex || !Platform.isMobile) window.setTimeout(() => t.inputEl.focus(), 50);
      t.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") this.submit(); });
    });

    const writable = this.actions.calendars.filter((c) => !c.readOnly && (c.enabled || c.id === this.calendarId));
    if (writable.length > 1 && !this.init.existing) {
      new Setting(contentEl).setName("Календар").addDropdown((d) => {
        writable.forEach((c) => d.addOption(c.id, c.name));
        d.setValue(this.calendarId).onChange((v) => { this.calendarId = v; this.renderColors(); });
      });
    }

    if (Platform.isMobile) {
      this.compact = new CompactPalette(contentEl.createDiv(), "Колір", (id) => { this.colorId = id; this.renderColors(); });
    } else {
      const colorRow = new Setting(contentEl).setName("Колір").setClass("mc-color-setting");
      this.colorsEl = colorRow.controlEl.createDiv({ cls: "mc-colors" });
    }
    this.renderColors();

    new Setting(contentEl).setName("Весь день").addToggle((t) => t.setValue(this.allDay).onChange((v) => { this.allDay = v; this.renderTimes(); }));
    this.timesEl = contentEl.createDiv();
    this.renderTimes();

    new Setting(contentEl).setName("Місце").addText((t) => t.setValue(this.location).onChange((v) => (this.location = v)));
    new Setting(contentEl).setName("Опис").addTextArea((t) => {
      t.setValue(this.description).onChange((v) => (this.description = v));
      t.inputEl.rows = 3;
    });

    const buttons = new Setting(contentEl).setClass("mc-buttons");
    buttons.addButton((b) => b.setButtonText("Зберегти").setCta().onClick(() => this.submit()));
    if (ex) {
      // Tapping an event on the phone opens this form straight away, so note and delete live here too.
      buttons.addButton((b) => b.setButtonText("📝 Нотатка").onClick(async () => { this.close(); await this.actions.openNote(ex); }));
      buttons.addButton((b) => b.setButtonText("Видалити").setWarning().onClick(async () => {
        b.setDisabled(true);
        try { await this.actions.remove(ex); this.close(); } catch (e: any) { new Notice(e.message ?? String(e)); b.setDisabled(false); }
      }));
      if (ex.g.htmlLink) buttons.addExtraButton((b) => b.setIcon("external-link").setTooltip("Відкрити в Google").onClick(() => window.open(ex.g.htmlLink)));
    }
  }

  private timesEl!: HTMLElement;

  /** Google's 11 event colours plus "calendar colour", with the name of the chosen one. */
  private compact: CompactPalette | null = null;

  private renderColors(): void {
    const calColor = this.actions.calendars.find((c) => c.id === this.calendarId)?.color ?? "#4ca8df";
    if (this.compact) { this.compact.render(calColor, this.colorId); return; }
    if (!this.colorsEl) return;
    renderPalette(this.colorsEl, calColor, this.colorId, (id) => { this.colorId = id; this.renderColors(); });
  }

  private renderTimes(): void {
    const el = this.timesEl;
    el.empty();
    const input = (s: Setting, type: string, value: string, set: (v: string) => void) =>
      s.addText((t) => { t.inputEl.type = type; t.setValue(value).onChange(set); });
    const a = new Setting(el).setName(this.allDay ? "Від" : "Початок");
    input(a, "date", this.date, (v) => { if (this.endDate < v) this.endDate = v; this.date = v; });
    if (!this.allDay) input(a, "time", this.start, (v) => (this.start = v));
    const b = new Setting(el).setName(this.allDay ? "До" : "Кінець");
    input(b, "date", this.endDate, (v) => (this.endDate = v));
    if (!this.allDay) input(b, "time", this.end, (v) => (this.end = v));
  }

  private saving = false;

  private async submit(): Promise<void> {
    if (this.saving) return;
    if (!this.title.trim()) { new Notice("Вкажіть назву"); return; }
    let body: Partial<GEvent>;
    if (this.allDay) {
      body = { start: { date: this.date }, end: { date: addDays(this.endDate < this.date ? this.date : this.endDate, 1) } };
    } else {
      const s = new Date(`${this.date}T${this.start}`);
      let e = new Date(`${this.endDate}T${this.end}`);
      if (e <= s) e = new Date(s.getTime() + 3_600_000);
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      body = { start: { dateTime: s.toISOString(), timeZone: tz }, end: { dateTime: e.toISOString(), timeZone: tz } };
    }
    body.summary = this.title.trim();
    body.location = this.location;
    body.description = this.description;
    if (this.colorId) body.colorId = this.colorId;
    else if (this.init.existing?.g.colorId) body.colorId = null; // back to the calendar's colour
    this.saving = true;
    try {
      await this.actions.save(this.calendarId, body, this.init.existing);
      this.close();
    } catch (e: any) {
      console.error("[mark-calendar] save failed", e);
      new Notice(`Подію не збережено: ${e.message ?? String(e)}`, 10000);
    } finally {
      this.saving = false;
    }
  }

  onClose(): void { this.contentEl.empty(); }
}
