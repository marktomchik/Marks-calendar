import { App, Modal, Notice, Platform, Setting, setIcon } from "obsidian";
import { GEvent, textColorFor } from "./google";
import { categoryOf, eventColor, hasLabels, keepLabel, pickOf, isPlainColor, pickOptions, pickPatch, withPick } from "./labels";
import type { DeleteScope } from "./recurrence";
import type { CalendarInfo } from "./settings";
import type { CalEvent } from "./store";
import { ymd } from "./store";
import { durationString, timeString } from "./notes";

export interface EventModalActions {
  calendars: CalendarInfo[];
  defaultCalendarId: string;
  save(calendarId: string, body: Partial<GEvent>, existing?: CalEvent): Promise<void>;
  /** Changes only the category / colour ("" = none, colour of the calendar) and writes it to Google right away. */
  setColor(ev: CalEvent, pick: string): Promise<void>;
  /** `scope` matters only for repeating events. */
  remove(ev: CalEvent, scope?: DeleteScope): Promise<void>;
  openNote(ev: CalEvent): Promise<void>;
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** Categories as in Google Calendar: named chips, then plain colours as dots, then "none". */
export function renderCategories(el: HTMLElement, cal: CalendarInfo | undefined, selected: string, onPick: (id: string) => void): void {
  const [none, ...rest] = pickOptions(cal);
  const named = hasLabels(cal) ? rest.filter(([id]) => !isPlainColor(cal, id)) : [];
  const plain = rest.filter((o) => !named.includes(o));
  const box = el.createDiv({ cls: "mc-cats" });
  const button = (parent: HTMLElement, cls: string, id: string) => {
    const b = parent.createEl("button", { cls: cls + (id === selected ? " is-selected" : "") });
    b.setAttr("type", "button");
    b.setAttr("aria-pressed", String(id === selected));
    b.onclick = (e) => { e.preventDefault(); onPick(id); };
    return b;
  };
  const paint = (b: HTMLElement, hex: string) => {
    b.style.setProperty("--mc-cat", hex);
    b.style.setProperty("--mc-cat-text", textColorFor(hex));
  };
  if (named.length) {
    const row = box.createDiv({ cls: "mc-cat-chips" });
    for (const [id, hex, name] of named) {
      const b = button(row, "mc-cat", id);
      paint(b, hex);
      const dot = b.createSpan({ cls: "mc-cat-dot" });
      if (id === selected) setIcon(dot, "check");
      b.createSpan({ cls: "mc-cat-name", text: name });
    }
  }
  if (plain.length) {
    const row = box.createDiv({ cls: "mc-cat-dots" });
    for (const [id, hex, name] of plain) {
      const b = button(row, "mc-cat-plain", id);
      paint(b, hex);
      b.setAttr("aria-label", hasLabels(cal) ? `Колір без категорії: ${name}` : name);
      if (id === selected) setIcon(b, "check");
    }
  }
  const b = button(box, "mc-cat-none", none[0]);
  paint(b, none[1]);
  b.createSpan({ cls: "mc-cat-ring" });
  b.createSpan({ text: none[2] });
}

/** Round swatches like in Google Calendar, with the name of the chosen colour underneath. */
export function renderPalette(el: HTMLElement, cal: CalendarInfo | undefined, selected: string, onPick: (id: string) => void): void {
  el.empty();
  const options = pickOptions(cal);
  if (hasLabels(cal)) { renderCategories(el, cal, selected, onPick); return; }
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
  private cal: CalendarInfo | undefined;
  private selected = "";

  constructor(private el: HTMLElement, private onPick: (id: string) => void) {
    el.addClass("mc-cpal");
  }

  render(cal: CalendarInfo | undefined, selected: string): void {
    this.cal = cal;
    this.selected = selected;
    const el = this.el;
    el.empty();
    const options = pickOptions(cal);
    const chosen = options.find(([id]) => id === selected) ?? options[0];

    el.createSpan({ cls: "mc-cpal-label", text: hasLabels(cal) ? "Категорія" : "Колір" });
    const chip = el.createEl("button", { cls: "mc-cpal-chip" + (this.open ? " is-open" : "") });
    chip.setAttr("type", "button");
    chip.setAttr("aria-expanded", String(this.open));
    const dot = chip.createSpan({ cls: "mc-cpal-dot" });
    dot.style.background = chosen[1];
    chip.createSpan({ cls: "mc-cpal-name", text: chosen[2] });
    setIcon(chip.createSpan({ cls: "mc-cpal-chev" }), "chevron-down");
    chip.onclick = (e) => { e.preventDefault(); this.open = !this.open; this.render(this.cal, this.selected); };

    if (!this.open) return;
    if (hasLabels(cal)) {
      renderCategories(el, cal, selected, (id) => { this.open = false; this.onPick(id); });
      return;
    }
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

/** Deletes an event; a repeating one asks first which occurrences to delete. */
export async function removeEvent(app: App, actions: EventModalActions, ev: CalEvent, done: () => void): Promise<void> {
  if (ev.g.recurringEventId) { new RecurringDeleteModal(app, actions, ev, done).open(); return; }
  try { await actions.remove(ev); done(); } catch (e: any) { new Notice(`Подію не видалено: ${e.message ?? String(e)}`, 8000); }
}

/** "Delete recurring event" like in Google Calendar. */
export class RecurringDeleteModal extends Modal {
  private which: DeleteScope = "this";

  constructor(app: App, private actions: EventModalActions, private ev: CalEvent, private done: () => void) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    this.modalEl.addClass("mc-delete-modal");
    this.titleEl.setText("Видалити повторювану подію");
    const list = contentEl.createDiv({ cls: "mc-scopes" });
    list.setAttr("role", "radiogroup");
    const options: [DeleteScope, string][] = [["this", "Цю подію"], ["following", "Цю та наступні події"], ["all", "Усі події"]];
    const inputs = options.map(([scope, name]) => {
      const row = list.createEl("label", { cls: "mc-scope" });
      const input = row.createEl("input", { type: "radio" });
      input.name = "mc-delete-scope";
      input.checked = scope === this.which;
      input.onchange = () => { this.which = scope; };
      row.createSpan({ text: name });
      return input;
    });
    const s = new Setting(contentEl).setClass("mc-buttons");
    s.addButton((b) => b.setButtonText("Скасувати").onClick(() => this.close()));
    s.addButton((b) => b.setButtonText("Видалити").setWarning().onClick(async () => {
      const lock = (on: boolean) => { b.setDisabled(on); inputs.forEach((i) => { i.disabled = on; }); };
      lock(true);
      try {
        await this.actions.remove(this.ev, this.which);
        this.close();
        this.done();
      } catch (e: any) {
        new Notice(`Не видалено: ${e.message ?? String(e)}`, 8000);
        lock(false);
      }
    }));
  }

  onClose(): void { this.contentEl.empty(); }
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
    const cal = this.actions.calendars.find((c) => c.id === ev.calendarId);
    const category = categoryOf(ev, cal);
    // Editable calendars show the category in the picker below.
    if (cal?.readOnly && category.labelled) rows.push(["🏷", category.name]);
    if (ev.g.location) rows.push(["📍", ev.g.location]);
    if (ev.g.recurringEventId) rows.push(["🔁", "Повторювана подія (редагування стосується лише цього разу)"]);
    for (const [i, t] of rows) {
      const r = contentEl.createDiv({ cls: "mc-details-row" });
      r.createSpan({ text: i });
      r.createSpan({ text: t });
    }
    if (ev.g.description) {
      contentEl.createDiv({ cls: "mc-details-desc", text: ev.g.description.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "") });
    }

    const readOnly = cal?.readOnly;
    if (!readOnly) {
      const palette = contentEl.createDiv({ cls: "mc-colors mc-details-colors" });
      let current = pickOf(ev.g, cal);
      let busy = false;
      let compact: CompactPalette | null = null;
      const paint = (onPick: (id: string) => void) => {
        if (Platform.isMobile) {
          compact ??= new CompactPalette(palette, (id) => onPick(id));
          compact.render(cal, current);
        } else renderPalette(palette, cal, current, onPick);
      };
      const draw = () => paint(async (id) => {
        if (busy || id === current) return;
        const before = this.ev.g;
        busy = true;
        current = id;
        dot.style.background = eventColor(withPick(before, cal, id), cal);
        draw();
        try {
          await this.actions.setColor(this.ev, id);
          this.ev.g = withPick(before, cal, id); // so «Редагувати» opens with the new category
        } catch (e: any) {
          current = pickOf(before, cal);
          dot.style.background = eventColor(before, cal);
          draw();
          new Notice(`${hasLabels(cal) ? "Категорію" : "Колір"} не змінено: ${e.message ?? String(e)}`, 8000);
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
        await removeEvent(this.app, this.actions, ev, () => this.close());
        b.setDisabled(false);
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
  /** Category id (or colorId in calendars without categories), "" = none. */
  private pick = "";
  private colorsEl!: HTMLElement;

  constructor(app: App, private actions: EventModalActions, private init: { existing?: CalEvent; start?: Date; end?: Date; allDay?: boolean }) {
    super(app);
    const ex = init.existing;
    this.calendarId = ex?.calendarId ?? actions.defaultCalendarId ?? actions.calendars[0]?.id;
    if (ex) {
      this.title = ex.g.summary ?? "";
      this.pick = pickOf(ex.g, this.calendar());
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

  private calendar(): CalendarInfo | undefined {
    return this.actions.calendars.find((c) => c.id === this.calendarId);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("mc-edit");
    this.titleEl.setText(this.init.existing ? "Редагувати подію" : "Нова подія");

    const ex = this.init.existing;
    if (Platform.isMobile) this.modalEl.addClass("mc-mobile-modal");
    if (ex?.g.recurringEventId) contentEl.createDiv({ cls: "mc-edit-note", text: "🔁 Повторювана подія — редагування стосується лише цього разу" });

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
        d.setValue(this.calendarId).onChange((v) => { this.calendarId = v; this.pick = ""; this.renderColors(); });
      });
    }

    if (Platform.isMobile) {
      this.compact = new CompactPalette(contentEl.createDiv(), (id) => { this.pick = id; this.renderColors(); });
    } else {
      const colorRow = this.colorRow = new Setting(contentEl).setClass("mc-color-setting");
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
        await removeEvent(this.app, this.actions, ex, () => this.close());
        b.setDisabled(false);
      }));
      if (ex.g.htmlLink) buttons.addExtraButton((b) => b.setIcon("external-link").setTooltip("Відкрити в Google").onClick(() => window.open(ex.g.htmlLink)));
    }
  }

  private timesEl!: HTMLElement;

  private colorRow: Setting | null = null;
  private compact: CompactPalette | null = null;

  private renderColors(): void {
    const cal = this.calendar();
    if (this.compact) { this.compact.render(cal, this.pick); return; }
    if (!this.colorsEl) return;
    this.colorRow?.setName(hasLabels(cal) ? "Категорія" : "Колір");
    renderPalette(this.colorsEl, cal, this.pick, (id) => { this.pick = id; this.renderColors(); });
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
    const ex = this.init.existing;
    const cal = this.calendar();
    if (this.pick !== (ex ? pickOf(ex.g, cal) : "")) Object.assign(body, pickPatch(cal, this.pick));
    else if (ex) Object.assign(body, keepLabel(ex.g));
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
