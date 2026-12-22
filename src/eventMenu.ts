import { App, Notice, setIcon } from "obsidian";
import { hasLabels, pickOf } from "./labels";
import { EventEditModal, EventModalActions, removeEvent, renderCategories } from "./modal";
import type { CalEvent } from "./store";

let closeOpen: (() => void) | null = null;

/** Closes the event menu if it is open. */
export function closeEventMenu(): void { closeOpen?.(); }

/** Right-click menu of an event, laid out like Google Calendar's: actions, categories, colours, "none". */
export function openEventMenu(app: App, actions: EventModalActions, ev: CalEvent, e: MouseEvent): void {
  closeEventMenu();
  const cal = actions.calendars.find((c) => c.id === ev.calendarId);
  const win = e.view ?? window; // the calendar may be in a pop-out window
  const doc = win.document;
  const before = doc.activeElement as HTMLElement | null;
  const el = doc.body.createDiv({ cls: "mc-event-menu" });
  el.setAttr("role", "dialog");
  el.setAttr("aria-label", ev.g.summary ?? "Подія");
  el.tabIndex = -1;

  const outside = (x: Event) => { if (!el.contains(x.target as Node)) close(); };
  const onKey = (x: KeyboardEvent) => {
    if (x.key === "Escape") { x.preventDefault(); x.stopPropagation(); close(); before?.focus?.(); return; }
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[x.key];
    if (!step) return;
    x.preventDefault();
    x.stopPropagation();
    const all = Array.from(el.querySelectorAll("button"));
    const at = all.indexOf(doc.activeElement as HTMLButtonElement);
    all[at < 0 ? (step > 0 ? 0 : all.length - 1) : (at + step + all.length) % all.length].focus();
  };
  const close = () => {
    if (closeOpen !== close) return;
    closeOpen = null;
    el.remove();
    doc.removeEventListener("pointerdown", outside, true);
    doc.removeEventListener("wheel", outside, true);
    doc.removeEventListener("keydown", onKey, true);
    win.removeEventListener("resize", close);
    win.removeEventListener("blur", close);
  };
  closeOpen = close;

  const item = (icon: string, title: string, run: () => void) => {
    const b = el.createEl("button", { cls: "mc-event-menu-item" });
    b.setAttr("type", "button");
    setIcon(b.createSpan({ cls: "mc-event-menu-icon" }), icon);
    b.createSpan({ text: title });
    b.onclick = () => { close(); run(); };
  };
  item("file-text", "Нотатка", () => { void actions.openNote(ev); });
  if (!cal?.readOnly) {
    item("pencil", "Редагувати", () => new EventEditModal(app, actions, { existing: ev }).open());
    item("trash-2", "Видалити", () => { void removeEvent(app, actions, ev, () => new Notice("Видалено")); });
    el.createDiv({ cls: "mc-event-menu-line" });
    renderCategories(el, cal, pickOf(ev.g, cal), async (id) => {
      close();
      try { await actions.setColor(ev, id); }
      catch (err: any) { new Notice(`${hasLabels(cal) ? "Категорію" : "Колір"} не змінено: ${err.message ?? String(err)}`, 8000); }
    });
  }

  // Next to the cursor, but always fully on screen.
  const { width, height } = el.getBoundingClientRect();
  el.style.left = `${Math.max(8, Math.min(e.clientX, win.innerWidth - width - 8))}px`;
  el.style.top = `${Math.max(8, Math.min(e.clientY, win.innerHeight - height - 8))}px`;
  el.focus({ preventScroll: true });

  doc.addEventListener("pointerdown", outside, true);
  doc.addEventListener("wheel", outside, true);
  doc.addEventListener("keydown", onKey, true);
  win.addEventListener("resize", close);
  win.addEventListener("blur", close);
}
