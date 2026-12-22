import { ItemView, Menu, Notice, Platform, setIcon, WorkspaceLeaf } from "obsidian";
import { Calendar, EventInput, EventApi } from "@fullcalendar/core";
import ukLocale from "@fullcalendar/core/locales/uk";
import dayGridPlugin from "@fullcalendar/daygrid";
import timeGridPlugin from "@fullcalendar/timegrid";
import listPlugin from "@fullcalendar/list";
import interactionPlugin from "@fullcalendar/interaction";
import type MarkCalendarPlugin from "./main";
import { textColorFor } from "./google";
import { eventColor, hasLabels, keepLabel, pickOf, pickOptions } from "./labels";
import type { CalEvent } from "./store";
import { ymd } from "./store";
import { EventDetailsModal, EventEditModal } from "./modal";
import { WeatherPanel } from "./weatherPanel";
import { icon as wIcon, type Forecast } from "./weather";
import { VIEW_LABELS } from "./settings";
import { TimeZoom, ZOOM_STEP } from "./zoom";
import { SwipeNav } from "./swipe";

export const VIEW_TYPE = "mark-calendar-view";
export const LABELS_HINT = "Щоб показати категорії та їхні кольори з Google, потрібен ще один дозвіл. Натисніть, щоб підключити Google знову (налаштування не зникнуть).";
/** A press at least this long counts as "hold" (FullCalendar starts a drag after 350 ms). */
const HOLD_MS = 330;

export class CalendarView extends ItemView {
  private calendar: Calendar | null = null;
  private weather: WeatherPanel | null = null;
  private weatherPill: HTMLElement | null = null;
  private resizeObs: ResizeObserver | null = null;
  private unsub: (() => void) | null = null;
  private byKey = new Map<string, CalEvent>();
  private labelsHint: HTMLElement | null = null;
  private zoom: TimeZoom | null = null;
  private zoomSaveTimer = 0;
  private swipe: SwipeNav | null = null;
  private prefetchTimer = 0;
  /** Phone gestures: how long the last finger press lasted and when the last drag ended. */
  private pressStart = 0;
  private pressMs = 0;
  private dragEndedAt = 0;

  constructor(leaf: WorkspaceLeaf, private plugin: MarkCalendarPlugin) {
    super(leaf);
  }

  getViewType(): string { return VIEW_TYPE; }
  getDisplayText(): string { return "Календар"; }
  getIcon(): string { return "calendar-days"; }

  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass("mc-root");
    root.toggleClass("mc-mobile", Platform.isMobile);

    const s = this.plugin.settings;
    const mobile = Platform.isMobile;
    if (s.weatherEnabled) {
      this.weather = new WeatherPanel(root, () => s.weatherCity, () => this.loadWeather(true));
      this.weather.setVisible(s.weatherPanelOpen);
      // Scrubbing the forecast or scrolling the day chips must not open Obsidian's side menus.
      if (mobile) this.plugin.swipeGuard.protect(this.weather.el, (el, t, fn, o) => this.registerDomEvent(el, t, fn, o), true);
    }

    if (!this.plugin.google.connected) {
      const hint = root.createDiv({ cls: "mc-connect-hint" });
      hint.setText("Google Calendar не підключено. Відкрийте налаштування плагіна «Mark Calendar».");
      hint.onclick = () => this.plugin.openSettings();
    }
    const labelsHint = root.createDiv({ cls: "mc-connect-hint" });
    this.labelsHint = labelsHint;
    labelsHint.setText(LABELS_HINT);
    labelsHint.onclick = () => this.plugin.connectGoogle();
    this.updateLabelsHint();

    const calEl = root.createDiv({ cls: "mc-calendar" });
    const views = "dayGridMonth,timeGridWeek,timeGridThreeDay,timeGridDay,listWeek";

    this.calendar = new Calendar(calEl, {
      plugins: [dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin],
      locale: ukLocale,
      timeZone: "local",
      initialView: mobile ? s.mobileView : s.desktopView,
      firstDay: s.firstDay,
      height: "100%",
      nowIndicator: true,
      navLinks: true,
      editable: true,
      selectable: true,
      selectMirror: true,
      dayMaxEvents: true,
      weekNumbers: false,
      slotMinTime: s.slotMinTime,
      slotMaxTime: s.slotMaxTime,
      scrollTime: s.scrollTime,
      slotLabelFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
      eventTimeFormat: { hour: "2-digit", minute: "2-digit", hour12: false },
      longPressDelay: 350,
      views: {
        timeGridThreeDay: { type: "timeGrid", duration: { days: 3 }, buttonText: VIEW_LABELS.timeGridThreeDay },
        dayGridMonth: { buttonText: VIEW_LABELS.dayGridMonth },
        timeGridWeek: { buttonText: VIEW_LABELS.timeGridWeek },
        timeGridDay: { buttonText: VIEW_LABELS.timeGridDay },
        listWeek: { buttonText: VIEW_LABELS.listWeek },
      },
      headerToolbar: mobile
        ? { left: "prev,next", center: "title", right: "today" }
        : { left: "prev,next today", center: "title", right: views },
      footerToolbar: mobile ? { center: "dayGridMonth,timeGridThreeDay,timeGridDay,listWeek" } : false,

      events: (info, ok, fail) => {
        this.plugin.store.range(info.start, info.end).then((list) => {
          this.byKey.clear();
          this.plugin.noticeEvents(list);
          ok(list.map((e) => this.toInput(e)));
          if (this.plugin.store.lastError) new Notice(`Календар: ${this.plugin.store.lastError}`);
        }, fail);
      },
      eventClassNames: (arg) => {
        const ev = this.byKey.get(arg.event.id);
        return ev && this.plugin.notes.hasNote(ev) ? ["mc-has-note"] : [];
      },
      eventClick: (arg) => {
        arg.jsEvent.preventDefault();
        const ev = this.byKey.get(arg.event.id);
        if (!ev) return;
        // Phone: a press-and-hold is for moving the event, never for opening it.
        if (mobile && (this.pressMs >= HOLD_MS || Date.now() - this.dragEndedAt < 500)) return;
        if (arg.jsEvent.ctrlKey || arg.jsEvent.metaKey) { this.plugin.openNote(ev); return; }
        const cal = this.plugin.calendarById(ev.calendarId);
        // Phone: a tap opens the edit form right away (read-only calendars show the details).
        if (mobile && !cal?.readOnly) { new EventEditModal(this.app, this.plugin.modalActions(), { existing: ev }).open(); return; }
        new EventDetailsModal(this.app, ev, cal?.name ?? "", this.colorOf(ev), this.plugin.modalActions()).open();
      },
      eventDidMount: (arg) => {
        arg.el.addEventListener("contextmenu", (e) => {
          const ev = this.byKey.get(arg.event.id);
          if (!ev) return;
          e.preventDefault();
          e.stopPropagation();
          // On a phone a long press fires "contextmenu" too — there it only starts moving the event.
          if (mobile) return;
          this.eventMenu(ev, e);
        });
      },
      eventDragStart: () => { if (mobile) navigator.vibrate?.(15); },
      eventDragStop: () => { this.dragEndedAt = Date.now(); },
      eventResizeStart: () => { if (mobile) navigator.vibrate?.(15); },
      eventResizeStop: () => { this.dragEndedAt = Date.now(); },
      select: (arg) => {
        this.calendar?.unselect();
        if (!this.plugin.google.connected) { new Notice("Google не підключено — подію не можна створити. Підключіть у налаштуваннях."); this.plugin.openSettings(); return; }
        new EventEditModal(this.app, this.plugin.modalActions(), { start: arg.start, end: arg.end, allDay: arg.allDay }).open();
      },
      eventDrop: (arg) => this.moveEvent(arg.event, arg.revert),
      eventResize: (arg) => this.moveEvent(arg.event, arg.revert),
      eventAllow: (_span, ev) => !this.plugin.calendarById(ev?.extendedProps.calendarId)?.readOnly,
      navLinkDayClick: (date) => {
        if (s.openDailyNoteOnDateClick) this.plugin.openDailyNote(date);
        else this.calendar?.changeView("timeGridDay", date);
      },
      dayHeaderContent: (arg) => this.dayHeader(arg.date, arg.text),
      datesSet: (arg) => {
        this.swipe?.onDatesSet();
        // Load the neighbouring months quietly, so the next swipe shows events at once.
        window.clearTimeout(this.prefetchTimer);
        this.prefetchTimer = window.setTimeout(() => this.plugin.store.prefetch(arg.start, arg.end), 400);
      },
    });
    this.calendar.render();
    this.addWeatherButton(calEl);
    this.addStatsButton(calEl);

    // Measure every finger press, so a hold on an event (= move) is not also taken as a tap (= edit).
    if (mobile) {
      this.registerDomEvent(calEl, "touchstart", (e) => { if (e.touches.length === 1) { this.pressStart = Date.now(); this.pressMs = 0; } }, { passive: true, capture: true });
      this.registerDomEvent(calEl, "touchend", () => { if (this.pressStart) this.pressMs = Date.now() - this.pressStart; this.pressStart = 0; }, { passive: true, capture: true });
      this.registerDomEvent(calEl, "touchcancel", () => { this.pressMs = HOLD_MS; this.pressStart = 0; }, { passive: true, capture: true });
    }

    // Vertical zoom: Ctrl/Cmd + scroll, Shift + scroll or trackpad pinch.
    const zoomKey = mobile ? "timeZoomMobile" : "timeZoom";
    this.zoom = new TimeZoom({
      host: root,
      calEl,
      getCalendar: () => this.calendar,
      get: () => s[zoomKey] || 1,
      set: (z) => {
        s[zoomKey] = z;
        window.clearTimeout(this.zoomSaveTimer);
        this.zoomSaveTimer = window.setTimeout(() => this.plugin.saveSettings(), 600);
      },
    });
    this.registerDomEvent(calEl, "wheel", this.zoom.onWheel, { passive: false, capture: true });

    // Swipe left / right (phone) or horizontal trackpad scroll (computer) between days.
    this.swipe = new SwipeNav({
      calEl,
      getCalendar: () => this.calendar,
      enabled: () => s.swipeNav,
      onHold: () => this.plugin.swipeGuard.hold(),
      onRelease: () => this.plugin.swipeGuard.release(),
    });
    this.swipe.attach((el, t, fn, o) => this.registerDomEvent(el, t, fn, o), mobile);

    this.resizeObs = new ResizeObserver(() => this.calendar?.updateSize());
    this.resizeObs.observe(calEl);

    // Phone: keep the view switcher above Obsidian's floating bottom bar and the system nav bar.
    if (mobile) {
      const update = () => this.updateBottomInset();
      this.registerEvent(this.app.workspace.on("layout-change", update));
      this.registerEvent(this.app.workspace.on("resize", update));
      this.registerDomEvent(window, "resize", update);
      this.registerDomEvent(window, "orientationchange", () => window.setTimeout(update, 300));
      this.resizeObs.observe(root);
      window.requestAnimationFrame(update);
      window.setTimeout(update, 500);
    }
    this.unsub = this.plugin.store.onChange(() => { this.updateLabelsHint(); this.calendar?.refetchEvents(); });

    if (s.weatherEnabled) this.loadWeather(false);
  }

  private updateLabelsHint(): void {
    this.labelsHint?.toggleClass("mc-hidden", !this.plugin.google.labelsDenied);
  }

  /** How much of the view's bottom is covered by Obsidian's mobile bottom bar → CSS var. */
  private updateBottomInset(): void {
    const root = this.contentEl;
    const rect = root.getBoundingClientRect();
    if (!rect.height) return;
    let cover = 0;
    document.querySelectorAll<HTMLElement>(".mobile-navbar").forEach((bar) => {
      const r = bar.getBoundingClientRect();
      if (!r.height || !r.width) return;
      const cs = getComputedStyle(bar);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return;
      // Only count bars that actually overlap this view (floating navbar sits on top of content).
      if (r.right <= rect.left || r.left >= rect.right) return;
      if (r.top < rect.bottom && r.bottom > rect.top) cover = Math.max(cover, rect.bottom - r.top);
    });
    const value = cover > 0 ? `${Math.ceil(cover) + 8}px` : "0px";
    if (root.style.getPropertyValue("--mc-bottom-inset") !== value) {
      root.style.setProperty("--mc-bottom-inset", value);
      this.calendar?.updateSize();
    }
  }

  async onClose(): Promise<void> {
    this.unsub?.();
    this.swipe?.destroy();
    this.swipe = null;
    window.clearTimeout(this.prefetchTimer);
    this.resizeObs?.disconnect();
    this.zoom?.destroy();
    this.zoom = null;
    if (this.zoomSaveTimer) { window.clearTimeout(this.zoomSaveTimer); await this.plugin.saveSettings(); }
    this.calendar?.destroy();
    this.weather?.destroy();
    this.calendar = null;
  }

  refresh(): void {
    this.plugin.store.refresh();
    this.plugin.syncLabels().catch((e) => console.warn("[mark-calendar] categories", e));
    if (this.plugin.settings.weatherEnabled) this.loadWeather(true);
  }

  today(): void { this.calendar?.today(); }

  zoomIn(): void { this.zoom?.zoomBy(ZOOM_STEP); }
  zoomOut(): void { this.zoom?.zoomBy(1 / ZOOM_STEP); }
  zoomReset(): void { this.zoom?.reset(); }

  // ---------- helpers ----------

  /** Right-click menu on an event: Google's categories / colours (saved to Google at once), note, edit. */
  private eventMenu(ev: CalEvent, e: MouseEvent): void {
    const cal = this.plugin.calendarById(ev.calendarId);
    const actions = this.plugin.modalActions();
    const menu = new Menu();
    menu.addItem((i) => i.setTitle("📝 Нотатка").setIcon("file-text").onClick(() => this.plugin.openNote(ev)));
    if (!cal?.readOnly) {
      menu.addItem((i) => i.setTitle("Редагувати").setIcon("pencil").onClick(() => new EventEditModal(this.app, actions, { existing: ev }).open()));
      menu.addSeparator();
      const current = pickOf(ev.g, cal);
      for (const [id, hex, name] of pickOptions(cal)) {
        menu.addItem((i) => {
          i.setTitle(name).setIcon(id === current ? "check-circle-2" : "circle").onClick(async () => {
            try { await actions.setColor(ev, id); }
            catch (err: any) { new Notice(`${hasLabels(cal) ? "Категорію" : "Колір"} не змінено: ${err.message ?? String(err)}`, 8000); }
          });
          const iconEl: HTMLElement | undefined = (i as any).iconEl;
          if (iconEl) { iconEl.addClass("mc-menu-swatch"); iconEl.style.setProperty("--mc-swatch", hex); }
        });
      }
    }
    menu.showAtMouseEvent(e);
  }

  private colorOf(ev: CalEvent): string {
    return eventColor(ev.g, this.plugin.calendarById(ev.calendarId));
  }

  private toInput(ev: CalEvent): EventInput {
    this.byKey.set(ev.key, ev);
    const color = this.colorOf(ev);
    const ro = this.plugin.calendarById(ev.calendarId)?.readOnly;
    return {
      id: ev.key,
      title: ev.g.summary ?? "(без назви)",
      start: ev.start,
      end: ev.end,
      allDay: ev.allDay,
      backgroundColor: color,
      borderColor: color,
      textColor: textColorFor(color),
      editable: !ro,
      extendedProps: { calendarId: ev.calendarId },
    };
  }

  private async moveEvent(e: EventApi, revert: () => void): Promise<void> {
    const ev = this.byKey.get(e.id);
    if (!ev || !e.start) { revert(); return; }
    const end = e.end ?? new Date(e.start.getTime() + (e.allDay ? 86_400_000 : 3_600_000));
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const patch: any = e.allDay
      ? { start: { date: ymd(e.start), dateTime: null, timeZone: null }, end: { date: ymd(end), dateTime: null, timeZone: null } }
      : { start: { dateTime: e.start.toISOString(), date: null, timeZone: tz }, end: { dateTime: end.toISOString(), date: null, timeZone: tz } };
    try {
      const updated = await this.plugin.google.patchEvent(ev.calendarId, ev.g.id, { ...patch, ...keepLabel(ev.g) });
      this.plugin.store.upsert(ev.calendarId, updated);
    } catch (err: any) {
      revert();
      new Notice(`Не вдалося перемістити: ${err.message ?? err}`);
    }
  }

  private dayHeader(date: Date, text: string): { domNodes: Node[] } {
    const wrap = document.createElement("span");
    wrap.className = "mc-dayhead";
    wrap.createSpan({ text });
    const f = this.plugin.settings.weatherEnabled ? this.plugin.weather.peek() : null;
    const d = f?.days.find((x) => x.date === ymd(date));
    const viewType = this.calendar?.view?.type ?? "";
    if (d && !viewType.startsWith("dayGrid")) {
      const w = wrap.createSpan({ cls: "mc-dayhead-w" });
      setIcon(w.createSpan({ cls: "mc-dayhead-ico" }), wIcon(d.code));
      w.createSpan({ text: `${Math.round(d.max)}°` });
      w.setAttr("title", `${Math.round(d.max)}° / ${Math.round(d.min)}°, опади ${d.precipProb}%`);
    }
    return { domNodes: [wrap] };
  }

  private addStatsButton(calEl: HTMLElement): void {
    const chunk = calEl.querySelector(".fc-header-toolbar .fc-toolbar-chunk:last-child");
    if (!chunk) return;
    const b = createEl("button", { cls: "mc-stats-btn" });
    setIcon(b, "chart-column");
    if (!b.querySelector("svg")) setIcon(b, "bar-chart-2"); // older Obsidian icon set
    b.setAttr("aria-label", "Статистика часу");
    b.onclick = () => this.plugin.activateStats();
    chunk.prepend(b);
  }

  private addWeatherButton(calEl: HTMLElement): void {
    if (!this.plugin.settings.weatherEnabled) return;
    const chunk = calEl.querySelector(".fc-header-toolbar .fc-toolbar-chunk:last-child");
    if (!chunk) return;
    const pill = createEl("button", { cls: "mc-weather-pill" });
    chunk.prepend(pill);
    pill.onclick = async () => {
      const s = this.plugin.settings;
      s.weatherPanelOpen = !s.weatherPanelOpen;
      this.weather?.setVisible(s.weatherPanelOpen);
      pill.toggleClass("is-active", s.weatherPanelOpen);
      await this.plugin.saveSettings();
    };
    pill.toggleClass("is-active", this.plugin.settings.weatherPanelOpen);
    this.weatherPill = pill;
    pill.setText("…");
  }

  private async loadWeather(force: boolean): Promise<void> {
    const s = this.plugin.settings;
    // Show the last known forecast right away (also offline), then refresh it.
    const cached = !force ? this.plugin.weather.cachedFor(s.weatherLat, s.weatherLon) : null;
    if (cached) this.showWeather(cached);
    try {
      const f = await this.plugin.weather.get(s.weatherLat, s.weatherLon, force);
      if (f !== cached) this.showWeather(f);
    } catch (e: any) {
      if (!cached) this.weather?.showError(e.message ?? String(e));
    }
  }

  private showWeather(f: Forecast): void {
    this.weather?.update(f);
    if (this.weatherPill) {
      this.weatherPill.empty();
      setIcon(this.weatherPill.createSpan({ cls: "mc-pill-ico" }), wIcon(f.current.code, f.current.isDay));
      this.weatherPill.createSpan({ text: `${Math.round(f.current.temp)}°` });
    }
    // Re-render day headers with weather icons.
    this.calendar?.setOption("dayHeaderContent", (arg) => this.dayHeader(arg.date, arg.text));
  }
}
