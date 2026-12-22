/** A category ("event label") of a Google calendar. */
export interface EventLabel {
  id: string;
  /** May be empty: Google lets a category have just a colour. */
  name: string;
  color: string;
}

export interface CalendarInfo {
  id: string;
  name: string;
  color: string;
  enabled: boolean;
  readOnly: boolean;
  primary?: boolean;
  /** Colour of the calendar in Google; `color` follows it unless the user picked their own. */
  googleColor?: string;
  customColor?: boolean;
  /** Categories from Google; missing until they could be read. */
  labels?: EventLabel[];
}

export interface GoogleTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  email?: string;
}

export interface Settings {
  clientId: string;
  clientSecret: string;
  tokens: GoogleTokens | null;
  calendars: CalendarInfo[];
  defaultCalendarId: string;

  desktopView: string;
  mobileView: string;
  firstDay: number;
  slotMinTime: string;
  slotMaxTime: string;
  scrollTime: string;
  refreshMinutes: number;
  /** Swipe left / right (or a horizontal trackpad scroll) to go to the previous / next days. */
  swipeNav: boolean;
  /** When the calendar list (names, colours) was last synced from Google. */
  calendarsSyncedAt: number;
  /** Vertical zoom of the time grid (1 = default), separately for desktop and mobile. */
  timeZoom: number;
  timeZoomMobile: number;

  notesFolder: string;
  noteTemplate: string;
  openDailyNoteOnDateClick: boolean;

  remindersEnabled: boolean;
  defaultReminderMinutes: number;

  weatherEnabled: boolean;
  weatherCity: string;
  weatherLat: number;
  weatherLon: number;
  weatherPanelOpen: boolean;

  /** Statistics tab: last chosen period, and whether future events count too. */
  statsPeriod: string;
  statsPlanned: boolean;
}

export const DEFAULT_TEMPLATE =
  "# {{title}}\n\n**Дата**: {{date}}\n**Час**: {{time}}\n**Місце**: {{location}}\n**Календар**: {{calendar}}\n\n{{description}}";

export const DEFAULT_SETTINGS: Settings = {
  clientId: "",
  clientSecret: "",
  tokens: null,
  calendars: [],
  defaultCalendarId: "",

  desktopView: "timeGridWeek",
  mobileView: "timeGridThreeDay",
  firstDay: 1,
  slotMinTime: "00:00",
  slotMaxTime: "24:00",
  scrollTime: "08:00",
  refreshMinutes: 5,
  swipeNav: true,
  calendarsSyncedAt: 0,
  timeZoom: 1,
  timeZoomMobile: 1,

  notesFolder: "06 Календар",
  noteTemplate: DEFAULT_TEMPLATE,
  openDailyNoteOnDateClick: true,

  remindersEnabled: true,
  defaultReminderMinutes: 10,

  weatherEnabled: true,
  weatherCity: "Kraków",
  weatherLat: 50.0647,
  weatherLon: 19.945,
  weatherPanelOpen: true,

  statsPeriod: "month",
  statsPlanned: false,
};

export const VIEW_LABELS: Record<string, string> = {
  dayGridMonth: "Місяць",
  timeGridWeek: "Тиждень",
  timeGridThreeDay: "3 дні",
  timeGridDay: "День",
  listWeek: "Список",
};
