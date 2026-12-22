import { App, moment, normalizePath, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, TFolder } from "obsidian";
import { DEFAULT_SETTINGS, DEFAULT_TEMPLATE, Settings, VIEW_LABELS, CalendarInfo } from "./settings";
import { GoogleClient } from "./google";
import { EventStore, CalEvent } from "./store";
import { SidebarSwipeGuard } from "./swipeGuard";
import { LinkedNotes } from "./notes";
import { Reminders } from "./reminders";
import { WeatherService, searchPlaces } from "./weather";
import { categoriesOf, categoryOf, hasLabels, pickOf, pickPatch, withPick } from "./labels";
import { slotOf, whenMs } from "./recurrence";
import { CalendarView, LABELS_HINT, VIEW_TYPE } from "./view";
import { StatsView, STATS_VIEW_TYPE } from "./statsView";
import { EventEditModal, EventModalActions } from "./modal";
import { MobileAuthModal } from "./authModal";
import { LinkLoginModal, QrConfirmModal, QrShowModal, parseProtocolParams, scanQrAndConnect } from "./qrLogin";

export default class MarkCalendarPlugin extends Plugin {
  settings!: Settings;
  google!: GoogleClient;
  store!: EventStore;
  notes!: LinkedNotes;
  private settingTab?: MarkCalendarSettingTab;
  weather!: WeatherService;
  swipeGuard!: SidebarSwipeGuard;

  async onload(): Promise<void> {
    await this.loadSettings();
    // 1.0.0 auto-picked the first writable calendar as default, often a hidden one —
    // new events then went into a calendar that isn't shown. Repair that once.
    const fixed = this.pickDefaultCalendar();
    if (fixed && fixed !== this.settings.defaultCalendarId && !this.calendarById(this.settings.defaultCalendarId)?.enabled) {
      this.settings.defaultCalendarId = fixed;
      await this.saveSettings();
    }

    this.google = new GoogleClient({
      getClient: () => ({ clientId: this.settings.clientId, clientSecret: this.settings.clientSecret }),
      getTokens: () => this.settings.tokens,
      setTokens: async (t) => { this.settings.tokens = t; await this.saveSettings(); },
    });
    const vault = this.app.vault.getName();
    this.store = new EventStore(
      this.google, () => this.settings.calendars,
      () => `mark-calendar-events:${vault}`, () => this.settings.tokens?.email ?? "",
    );
    this.weather = new WeatherService(`mark-calendar-weather:${vault}`);
    // Stops Obsidian's swipe-to-open-sidebar while a finger is on the weather panel or the calendar.
    this.swipeGuard = new SidebarSwipeGuard(this.app);
    if (Platform.isMobile) {
      try { this.swipeGuard.install(); } catch (e) { console.warn("[mark-calendar] swipe guard", e); }
    }
    this.notes = new LinkedNotes(this.app, () => this.settings.notesFolder, () => this.settings.noteTemplate);
    this.notes.register((ref) => this.registerEvent(ref));

    this.registerView(VIEW_TYPE, (leaf) => new CalendarView(leaf, this));
    this.registerView(STATS_VIEW_TYPE, (leaf) => new StatsView(leaf, this));
    this.addRibbonIcon("calendar-days", "Відкрити календар", () => this.activateView());

    this.addCommand({ id: "open", name: "Відкрити календар", callback: () => this.activateView() });
    this.addCommand({ id: "open-tab", name: "Відкрити календар у новій вкладці", callback: () => this.activateView(true) });
    this.addCommand({ id: "stats", name: "Статистика часу за категоріями", callback: () => this.activateStats() });
    this.addCommand({
      id: "new-event", name: "Нова подія",
      callback: () => new EventEditModal(this.app, this.modalActions(), { start: nextHalfHour() }).open(),
    });
    this.addCommand({ id: "refresh", name: "Оновити події", callback: () => { this.views().forEach((v) => v.refresh()); this.statsViews().forEach((v) => v.refresh()); } });
    this.addCommand({ id: "today", name: "Перейти на сьогодні", callback: () => this.views().forEach((v) => v.today()) });
    this.addCommand({ id: "zoom-in", name: "Масштаб часу: детальніше", callback: () => this.views().forEach((v) => v.zoomIn()) });
    this.addCommand({ id: "zoom-out", name: "Масштаб часу: компактніше", callback: () => this.views().forEach((v) => v.zoomOut()) });
    this.addCommand({ id: "zoom-reset", name: "Масштаб часу: скинути", callback: () => this.views().forEach((v) => v.zoomReset()) });

    this.settingTab = new MarkCalendarSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    // Sign-in transferred from another device: obsidian://mark-calendar?locked=… (with a password) or ?connect=…
    this.registerObsidianProtocolHandler("mark-calendar", (params) => {
      const t = parseProtocolParams(params);
      if (t) new QrConfirmModal(this.app, this, t, () => this.refreshSettingsTab()).open();
      else if (params.connect || params.locked) new Notice("Посилання для входу пошкоджене — створіть нове на іншому пристрої.");
    });

    new Reminders(
      this.app, this.store,
      () => ({ enabled: this.settings.remindersEnabled, minutes: this.settings.defaultReminderMinutes }),
      (id) => this.registerInterval(id),
    ).start();

    // Periodic background refresh of open views (cached events stay on screen meanwhile).
    this.registerInterval(window.setInterval(() => {
      if (!this.anyViewOpen() || document.hidden) return;
      this.store.refresh();
      if (Date.now() - this.labelsAt > 30 * 60_000) this.syncLabels().catch((e) => console.warn("[mark-calendar] categories", e));
    }, Math.max(1, this.settings.refreshMinutes) * 60_000));
    // Phone: returning to Obsidian re-checks events that may have changed meanwhile.
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!document.hidden && this.anyViewOpen() && this.store.hasStale()) this.store.rerender();
    });

    this.app.workspace.onLayoutReady(() => {
      // Build the event → note index early, so 📝 markers appear on the first render.
      window.setTimeout(() => this.notes.ready().then(() => this.store.rerender()), 300);
      // Keep calendar names / colours in sync with Google (at most twice a day).
      if (this.google.connected && Date.now() - (this.settings.calendarsSyncedAt || 0) > 12 * 3_600_000) {
        window.setTimeout(() => this.refreshCalendarList().catch((e) => console.warn("[mark-calendar] calendar list", e)), 3000);
      } else if (this.google.connected) {
        window.setTimeout(() => this.syncLabels().catch((e) => console.warn("[mark-calendar] categories", e)), 1500);
      }
    });
  }

  onunload(): void {
    this.swipeGuard?.uninstall();
    this.store?.save();
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  /** Re-renders the settings tab if it is open (after signing in from a link). */
  refreshSettingsTab(): void {
    const tab = this.settingTab;
    if (tab?.containerEl.isConnected) tab.display();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  views(): CalendarView[] {
    return this.app.workspace.getLeavesOfType(VIEW_TYPE).map((l) => l.view).filter((v): v is CalendarView => v instanceof CalendarView);
  }

  statsViews(): StatsView[] {
    return this.app.workspace.getLeavesOfType(STATS_VIEW_TYPE).map((l) => l.view).filter((v): v is StatsView => v instanceof StatsView);
  }

  private anyViewOpen(): boolean {
    return this.views().length + this.statsViews().length > 0;
  }

  async activateStats(): Promise<void> {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(STATS_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = ws.getLeaf("tab");
      await leaf.setViewState({ type: STATS_VIEW_TYPE, active: true });
    }
    ws.revealLeaf(leaf);
  }

  async activateView(newTab = false): Promise<void> {
    const ws = this.app.workspace;
    const existing = ws.getLeavesOfType(VIEW_TYPE)[0];
    if (existing && !newTab) { ws.revealLeaf(existing); return; }
    const leaf = ws.getLeaf("tab");
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    ws.revealLeaf(leaf);
  }

  openSettings(): void {
    const setting = (this.app as any).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  calendarById(id: string | undefined): CalendarInfo | undefined {
    return this.settings.calendars.find((c) => c.id === id);
  }

  private isPrimary(c: CalendarInfo): boolean {
    return !!c.primary || (!!this.settings.tokens?.email && c.id === this.settings.tokens.email);
  }

  /** Best calendar for new events: the chosen default if visible, else primary, else any visible writable one. */
  pickDefaultCalendar(): string {
    const cals = this.settings.calendars.filter((c) => !c.readOnly);
    const chosen = cals.find((c) => c.id === this.settings.defaultCalendarId);
    if (chosen?.enabled) return chosen.id;
    return (cals.find((c) => c.enabled && this.isPrimary(c))
      ?? cals.find((c) => c.enabled)
      ?? chosen
      ?? cals.find((c) => this.isPrimary(c))
      ?? cals[0])?.id ?? "";
  }

  async openNote(ev: CalEvent): Promise<void> {
    try {
      const cal = this.calendarById(ev.calendarId);
      const category = categoryOf(ev, cal);
      const file = await this.notes.openOrCreate(ev, cal?.name ?? "", category.labelled ? category.name : "");
      await this.app.workspace.getLeaf(Platform.isMobile ? false : "tab").openFile(file);
    } catch (e: any) {
      new Notice(`Не вдалося відкрити нотатку: ${e.message ?? e}`);
    }
  }

  /** Opens (or creates) the daily note using the core Daily notes settings. */
  async openDailyNote(date: Date): Promise<void> {
    const opts = (this.app as any).internalPlugins?.getPluginById?.("daily-notes")?.instance?.options ?? {};
    const format: string = opts.format || "YYYY-MM-DD";
    const folder: string = (opts.folder || "").trim();
    const mo = moment as unknown as (d?: Date) => any;
    const m = mo(date);
    const path = normalizePath(`${folder ? folder + "/" : ""}${m.format(format)}.md`);
    let file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      let content = "";
      if (opts.template) {
        const tpl = this.app.metadataCache.getFirstLinkpathDest(opts.template, "");
        if (tpl) {
          content = (await this.app.vault.read(tpl))
            .replace(/\{\{\s*date\s*(?::(.+?))?\}\}/gi, (_x, f) => m.format(f?.trim() || format))
            .replace(/\{\{\s*title\s*\}\}/gi, m.format(format))
            .replace(/\{\{\s*time\s*(?::(.+?))?\}\}/gi, (_x, f) => mo().format(f?.trim() || "HH:mm"));
        }
      }
      const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (dir && !(this.app.vault.getAbstractFileByPath(dir) instanceof TFolder)) await this.app.vault.createFolder(dir);
      file = await this.app.vault.create(path, content);
    }
    await this.app.workspace.getLeaf(Platform.isMobile ? false : "tab").openFile(file as TFile);
  }

  modalActions(): EventModalActions {
    return {
      calendars: this.settings.calendars,
      defaultCalendarId: this.pickDefaultCalendar(),
      save: async (calendarId, body, existing) => {
        if (!this.google.connected) throw new Error("Google не підключено — відкрийте налаштування Mark Calendar і натисніть «Підключити»");
        if (existing) {
          const patch: any = { ...body };
          if (body.start?.date) { patch.start = { ...body.start, dateTime: null, timeZone: null }; patch.end = { ...body.end, dateTime: null, timeZone: null }; }
          else { patch.start = { ...body.start, date: null }; patch.end = { ...body.end, date: null }; }
          const updated = await this.google.patchEvent(existing.calendarId, existing.g.id, patch);
          this.store.upsert(existing.calendarId, updated);
        } else {
          if (!calendarId) throw new Error("Немає календаря для запису — підключіть Google у налаштуваннях");
          const created = await this.google.insertEvent(calendarId, body);
          if (!created?.id) throw new Error("Google не повернув створену подію");
          this.store.upsert(calendarId, created);
          const cal = this.calendarById(calendarId);
          if (cal && !cal.enabled) {
            cal.enabled = true;
            await this.saveSettings();
            new Notice(`Подію створено в «${cal.name}». Цей календар був прихований — тепер він показується.`, 8000);
          } else {
            new Notice(`Подію створено${cal ? ` у «${cal.name}»` : ""} ✅`);
          }
        }
      },
      setColor: async (ev, pick) => {
        if (!this.google.connected) throw new Error("Google не підключено — відкрийте налаштування Mark Calendar і натисніть «Підключити»");
        const cal = this.calendarById(ev.calendarId);
        if (pickOf(ev.g, cal) === pick) return;
        const prev = ev.g;
        // Show the new colour at once; roll back if Google refuses.
        this.store.upsert(ev.calendarId, withPick(prev, cal, pick));
        try {
          const updated = await this.google.patchEvent(ev.calendarId, prev.id, pickPatch(cal, pick));
          this.store.upsert(ev.calendarId, updated);
        } catch (e) {
          this.store.upsert(ev.calendarId, prev);
          throw e;
        }
      },
      remove: async (ev, scope = "this") => {
        const series = ev.g.recurringEventId;
        if (!series || scope === "this") {
          await this.google.deleteEvent(ev.calendarId, ev.g.id);
          this.store.removeEvent(ev.calendarId, ev.g.id);
          return;
        }
        try {
          if (scope === "all") await this.google.deleteEvent(ev.calendarId, series);
          else await this.google.deleteFollowing(ev.calendarId, ev.g);
        } catch (e) {
          this.store.refresh(); // part of it may be gone already: show what Google really has
          throw e;
        }
        const from = scope === "all" ? -Infinity : whenMs(slotOf(ev.g));
        this.store.removeWhere(ev.calendarId, (g) => g.recurringEventId === series && whenMs(slotOf(g)) >= from);
      },
      openNote: (ev) => this.openNote(ev),
    };
  }

  async refreshCalendarList(): Promise<void> {
    const fresh = await this.google.listCalendars();
    const old = new Map(this.settings.calendars.map((c) => [c.id, c]));
    this.settings.calendars = fresh.map((c) => {
      const o = old.get(c.id);
      if (!o) return c;
      // Follow the colour from Google unless it was changed here. Older settings have no flag:
      // treat a colour that differs from Google's as the user's own.
      const custom = o.customColor ?? (o.color !== (o.googleColor ?? c.color));
      return { ...c, labels: o.labels, enabled: o.enabled, color: custom ? o.color : c.color, customColor: custom };
    });
    this.settings.calendarsSyncedAt = Date.now();
    if (!this.calendarById(this.settings.defaultCalendarId)?.enabled) {
      this.settings.defaultCalendarId = this.pickDefaultCalendar();
    }
    await this.saveSettings();
    this.store.rerender();
    await this.syncLabels().catch((e) => console.warn("[mark-calendar] categories", e));
  }

  private labelsAt = 0;
  private syncingLabels: Promise<void> | null = null;

  /** Reads the categories (names, colours) of the visible calendars from Google. */
  syncLabels(): Promise<void> {
    this.syncingLabels ??= (async () => {
      if (!this.google.connected) return;
      this.labelsAt = Date.now();
      const denied = this.google.labelsDenied;
      let changed = false;
      await Promise.all(this.settings.calendars.filter((c) => c.enabled).map(async ({ id }) => {
        const labels = await this.google.getLabels(id);
        const cal = this.calendarById(id); // the list may have been replaced meanwhile
        if (!labels || !cal || JSON.stringify(labels) === JSON.stringify(cal.labels ?? [])) return;
        cal.labels = labels;
        changed = true;
      }));
      if (changed) await this.saveSettings();
      if (changed || denied !== this.google.labelsDenied) this.store.rerender();
    })().finally(() => (this.syncingLabels = null));
    return this.syncingLabels;
  }

  /** Events use a category we haven't seen (just created in Google): read the list again, at most once a minute. */
  noticeEvents(events: CalEvent[]): void {
    if (this.google.labelsDenied || Date.now() - this.labelsAt < 60_000) return;
    const known = new Map(this.settings.calendars.map((c) => [c.id, new Set(c.labels?.map((l) => l.id))]));
    if (events.some((e) => e.g.eventLabelId && !known.get(e.calendarId)?.has(e.g.eventLabelId))) {
      this.syncLabels().catch((e) => console.warn("[mark-calendar] categories", e));
    }
  }

  /** Google sign-in; also used to sign in again (new permissions) without losing the calendar settings. */
  async connectGoogle(onDone: () => void = () => this.refreshSettingsTab()): Promise<void> {
    const before = this.settings.tokens?.email;
    const done = () => {
      if (before && this.settings.tokens?.email !== before) this.store.clear();
      this.store.refresh();
      onDone();
    };
    if (!Platform.isDesktopApp) { new MobileAuthModal(this.app, this, done).open(); return; }
    try {
      await this.google.connect();
      await this.refreshCalendarList();
      new Notice(this.google.labelsDenied
        ? "Google підключено, але без дозволу на категорії — підключіться ще раз і поставте всі галочки."
        : "Google Calendar підключено ✅", 8000);
    } catch (e: any) { new Notice(e.message ?? String(e)); }
    done();
  }
}

function nextHalfHour(): Date {
  const d = new Date();
  d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
  return d;
}

class MarkCalendarSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: MarkCalendarPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const p = this.plugin;
    const s = p.settings;
    const save = async () => { await p.saveSettings(); };
    containerEl.empty();

    // ---------- Google ----------
    new Setting(containerEl).setName("Google Calendar").setDesc(`Mark Calendar ${p.manifest.version}`).setHeading();
    const help = containerEl.createDiv({ cls: "setting-item-description mc-help" });
    help.innerHTML =
      "1. У <a href=\"https://console.cloud.google.com/\">Google Cloud Console</a> створіть проєкт і увімкніть <b>Google Calendar API</b>.<br>" +
      "2. <b>Google Auth Platform → Audience</b>: тип External, додайте свою пошту в <b>Test users</b>.<br>" +
      "3. <b>Clients → Create client</b>, тип <b>Desktop app</b> (не Web application!).<br>" +
      "4. Вставте Client ID і Client Secret нижче й натисніть «Підключити» — працює і на комп'ютері, і на телефоні.<br>" +
      "Уже підключено на іншому пристрої? Пропустіть кроки 1–4 і перенесіть вхід посиланням або QR з паролем: «Вхід за посиланням або QR».<br>" +
      "Детальна інструкція — у README на GitHub.";

    new Setting(containerEl).setName("Client ID").addText((t) =>
      t.setPlaceholder("…apps.googleusercontent.com").setValue(s.clientId).onChange(async (v) => { s.clientId = v.trim(); await save(); }));
    new Setting(containerEl).setName("Client Secret").addText((t) => {
      t.inputEl.type = "password";
      t.setValue(s.clientSecret).onChange(async (v) => { s.clientSecret = v.trim(); await save(); });
    });

    const acc = new Setting(containerEl)
      .setName(p.google.connected ? `Підключено${s.tokens?.email ? `: ${s.tokens.email}` : ""}` : "Не підключено");
    if (p.google.connected) {
      acc.addButton((b) => b.setButtonText("Оновити список календарів").onClick(async () => {
        try { await p.refreshCalendarList(); this.display(); } catch (e: any) { new Notice(e.message); }
      }));
      if (p.google.labelsDenied) acc.setDesc(LABELS_HINT);
      acc.addButton((b) => {
        b.setButtonText("Підключити знову").onClick(() => { b.setDisabled(true); p.connectGoogle(() => this.display()); });
        if (p.google.labelsDenied) b.setCta();
      });
      acc.addButton((b) => b.setButtonText("Відключити").setWarning().onClick(async () => {
        await p.google.disconnect(); s.calendars = []; await save(); p.store.clear(); this.display();
      }));
    } else {
      acc.addButton((b) => b.setButtonText("Підключити").setCta().onClick(async () => {
        if (Platform.isDesktopApp) b.setDisabled(true).setButtonText("Чекаю на браузер…");
        await p.connectGoogle(() => this.display());
      }));
    }

    // Moving the sign-in between devices: a link or a QR, protected with a password (like Drive Vault Sync).
    if (!p.google.connected) {
      const other = Platform.isDesktopApp ? "телефоні" : "комп'ютері";
      const row = new Setting(containerEl)
        .setName("Вхід за посиланням або QR")
        .setDesc(`Якщо на ${other} календар уже підключений: створіть там посилання з паролем, а тут вставте його (або відскануйте QR) і введіть пароль. Client ID і Secret заповняться самі.`);
      if (!Platform.isDesktopApp) {
        row.addButton((b) => b.setButtonText("Сканувати QR").setCta().onClick(() => scanQrAndConnect(p, () => this.display())));
      }
      row.addButton((b) => {
        b.setButtonText("Вставити посилання").onClick(() => new LinkLoginModal(this.app, p, () => this.display()).open());
        if (Platform.isDesktopApp) b.setCta();
      });
    }
    const share = new Setting(containerEl)
      .setName(Platform.isDesktopApp ? "QR / посилання для іншого пристрою" : "Передати на комп'ютер")
      .setDesc(p.google.connected
        ? "Створіть посилання з паролем і QR-код. На іншому пристрої відскануйте QR або вставте посилання й введіть пароль."
        : "Спочатку підключіться — тоді зможете передати вхід на інший пристрій.");
    share.addButton((b) => {
      b.setButtonText(Platform.isDesktopApp ? "QR для телефону" : "Передати на комп'ютер").onClick(() => new QrShowModal(this.app, p).open());
      if (p.google.connected) b.setCta(); else b.setDisabled(true);
    });

    if (s.calendars.length) {
      new Setting(containerEl).setName("Календарі").setHeading();
      containerEl.createDiv({
        cls: "setting-item-description",
        text: "Кольори календарів беруться з Google і оновлюються самі. Якщо змінити колір тут — він залишиться вашим (↺ повертає колір Google). Категорії подій (назви й кольори) теж беруться з Google; вибрати категорію можна у вікні події.",
      });
      for (const c of s.calendars) {
        const row = new Setting(containerEl)
          .setName(c.name)
          .setDesc([c.readOnly ? "лише перегляд" : "", categoriesOf(c).length ? `Категорії: ${categoriesOf(c).map((x) => x.name).join(", ")}` : ""].filter(Boolean).join(" · "));
        if (c.customColor && c.googleColor && c.googleColor !== c.color) {
          row.addExtraButton((b) => b.setIcon("rotate-ccw").setTooltip("Повернути колір з Google").onClick(async () => {
            c.color = c.googleColor!; c.customColor = false; await save(); p.store.rerender(); this.display();
          }));
        }
        row.addColorPicker((cp) => cp.setValue(c.color).onChange(async (v) => {
            c.color = v; c.customColor = v !== c.googleColor; await save(); p.store.rerender();
          }))
          .addToggle((t) => t.setValue(c.enabled).onChange(async (v) => { c.enabled = v; await save(); p.store.rerender(); if (v) p.syncLabels().catch(() => undefined); }));
      }
      new Setting(containerEl).setName("Календар для нових подій").addDropdown((d) => {
        s.calendars.filter((c) => !c.readOnly).forEach((c) => d.addOption(c.id, c.name));
        d.setValue(s.defaultCalendarId).onChange(async (v) => { s.defaultCalendarId = v; await save(); });
      });
    }

    // ---------- View ----------
    new Setting(containerEl).setName("Вигляд").setHeading();
    const viewDropdown = (name: string, get: () => string, set: (v: string) => void) =>
      new Setting(containerEl).setName(name).addDropdown((d) => {
        Object.entries(VIEW_LABELS).forEach(([k, v]) => d.addOption(k, v));
        d.setValue(get()).onChange(async (v) => { set(v); await save(); });
      });
    viewDropdown("Початковий вигляд (комп'ютер)", () => s.desktopView, (v) => (s.desktopView = v));
    viewDropdown("Початковий вигляд (телефон)", () => s.mobileView, (v) => (s.mobileView = v));
    new Setting(containerEl).setName("Перший день тижня").addDropdown((d) => {
      d.addOption("1", "Понеділок").addOption("0", "Неділя").setValue(String(s.firstDay))
        .onChange(async (v) => { s.firstDay = Number(v); await save(); });
    });
    const timeSetting = (name: string, get: () => string, set: (v: string) => void) =>
      new Setting(containerEl).setName(name).addText((t) => {
        t.inputEl.type = "time";
        t.setValue(get()).onChange(async (v) => { set(v); await save(); });
      });
    timeSetting("Показувати з", () => s.slotMinTime, (v) => (s.slotMinTime = v || "00:00"));
    timeSetting("Показувати до", () => s.slotMaxTime === "24:00" ? "23:59" : s.slotMaxTime, (v) => (s.slotMaxTime = !v || v === "23:59" ? "24:00" : v));
    timeSetting("Прокрутити до", () => s.scrollTime, (v) => (s.scrollTime = v || "08:00"));
    new Setting(containerEl)
      .setName("Гортати свайпом")
      .setDesc("Телефон: проведіть пальцем вліво / вправо по календарю. Комп'ютер: горизонтальна прокрутка трекпадом. У режимі «3 дні» можна зсунути на 1–2 дні.")
      .addToggle((t) => t.setValue(s.swipeNav).onChange(async (v) => { s.swipeNav = v; await save(); }));
    new Setting(containerEl).setName("Оновлювати події кожні (хв)").addSlider((sl) =>
      sl.setLimits(1, 30, 1).setValue(s.refreshMinutes).setDynamicTooltip().onChange(async (v) => { s.refreshMinutes = v; await save(); }));
    containerEl.createDiv({ cls: "setting-item-description", text: "Зміни вигляду застосуються після повторного відкриття календаря." });

    // ---------- Notes ----------
    new Setting(containerEl).setName("Нотатки").setHeading();
    new Setting(containerEl).setName("Папка для нотаток подій").addText((t) =>
      t.setValue(s.notesFolder).onChange(async (v) => { s.notesFolder = v.trim(); p.notes.reset(); await save(); }));
    new Setting(containerEl)
      .setName("Шаблон нотатки")
      .setDesc("Змінні: {{title}} {{date}} {{isoDate}} {{time}} {{duration}} {{location}} {{calendar}} {{category}} {{description}} {{link}}")
      .addTextArea((t) => {
        t.setValue(s.noteTemplate).onChange(async (v) => { s.noteTemplate = v; await save(); });
        t.inputEl.rows = 7;
        t.inputEl.addClass("mc-template");
      })
      .addExtraButton((b) => b.setIcon("rotate-ccw").setTooltip("Скинути").onClick(async () => {
        s.noteTemplate = DEFAULT_TEMPLATE; await save(); this.display();
      }));
    new Setting(containerEl)
      .setName("Клік на дату відкриває щоденну нотатку")
      .setDesc("Використовує налаштування базового плагіна «Щоденні нотатки». Ctrl/Cmd + клік на подію — одразу її нотатка.")
      .addToggle((t) => t.setValue(s.openDailyNoteOnDateClick).onChange(async (v) => { s.openDailyNoteOnDateClick = v; await save(); }));

    // ---------- Reminders ----------
    new Setting(containerEl).setName("Нагадування").setHeading();
    new Setting(containerEl).setName("Увімкнути нагадування").addToggle((t) =>
      t.setValue(s.remindersEnabled).onChange(async (v) => { s.remindersEnabled = v; await save(); }));
    new Setting(containerEl)
      .setName("За скільки хвилин")
      .setDesc("Для подій зі своїми нагадуваннями в Google використовуються вони.")
      .addText((t) => {
        t.inputEl.type = "number";
        t.setValue(String(s.defaultReminderMinutes)).onChange(async (v) => { s.defaultReminderMinutes = Math.max(0, Number(v) || 0); await save(); });
      });

    // ---------- Weather ----------
    new Setting(containerEl).setName("Погода").setHeading();
    new Setting(containerEl).setName("Показувати погоду").addToggle((t) =>
      t.setValue(s.weatherEnabled).onChange(async (v) => { s.weatherEnabled = v; await save(); }));
    const city = new Setting(containerEl).setName("Місто").setDesc(`${s.weatherCity} (${s.weatherLat.toFixed(2)}, ${s.weatherLon.toFixed(2)})`);
    const results = containerEl.createDiv({ cls: "mc-city-results" });
    let timer: number | null = null;
    city.addText((t) => t.setPlaceholder("Пошук міста…").onChange((q) => {
      if (timer) window.clearTimeout(timer);
      timer = window.setTimeout(async () => {
        results.empty();
        try {
          for (const pl of await searchPlaces(q)) {
            const b = results.createEl("button", { text: `${pl.name}${pl.admin ? ", " + pl.admin : ""}, ${pl.country}` });
            b.onclick = async () => {
              s.weatherCity = pl.name; s.weatherLat = pl.lat; s.weatherLon = pl.lon;
              await save(); this.display();
            };
          }
        } catch (e: any) { results.setText(e.message); }
      }, 350);
    }));
  }
}
