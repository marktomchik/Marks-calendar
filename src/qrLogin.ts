import { App, Modal, Notice, Platform, Setting } from "obsidian";
import qrcode from "qrcode-generator";
import type MarkCalendarPlugin from "./main";

/**
 * Moving a Google sign-in from one device to another with a link or a QR code.
 *
 *   obsidian://mark-calendar?connect=…  — open link (OAuth client + refresh token, base64url JSON)
 *   obsidian://mark-calendar?locked=…   — the same, encrypted with a password
 *                                         (PBKDF2-SHA256 → AES-256-GCM, like Drive Vault Sync)
 */
const BASE = "obsidian://mark-calendar?";
const PBKDF2_ITERATIONS = 200_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

export interface Transfer { clientId: string; clientSecret: string; refreshToken: string; email?: string }

/** What a pasted link / scanned QR turned out to be. */
export type ParsedTransfer =
  | { locked: false; transfer: Transfer }
  | { locked: true; blob: Uint8Array };

// ---------- encoding ----------

function bytesToB64url(bytes: Uint8Array): string {
  let s = "";
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlToBytes(text: string): Uint8Array {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function packTransfer(t: Transfer): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([1, t.clientId, t.clientSecret, t.refreshToken, t.email ?? ""]));
}

function unpackTransfer(bytes: Uint8Array): Transfer | null {
  try {
    const a = JSON.parse(new TextDecoder().decode(bytes));
    if (!Array.isArray(a) || a[0] !== 1 || !a[1] || !a[2] || !a[3]) return null;
    return { clientId: a[1], clientSecret: a[2], refreshToken: a[3], email: a[4] || undefined };
  } catch {
    return null;
  }
}

async function deriveKey(password: string, salt: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/** salt ‖ iv ‖ ciphertext, in one base64url string — keeps the QR as small as possible. */
async function encrypt(plain: Uint8Array, password: string): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(password, salt, "encrypt");
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  const out = new Uint8Array(salt.length + iv.length + ct.length);
  out.set(salt, 0);
  out.set(iv, salt.length);
  out.set(ct, salt.length + iv.length);
  return out;
}

/** Decrypts a locked link. Throws a readable error on a wrong password. */
export async function unlockTransfer(blob: Uint8Array, password: string): Promise<Transfer> {
  const salt = blob.slice(0, SALT_BYTES);
  const iv = blob.slice(SALT_BYTES, SALT_BYTES + IV_BYTES);
  const ct = blob.slice(SALT_BYTES + IV_BYTES);
  let plain: ArrayBuffer;
  try {
    const key = await deriveKey(password, salt, "decrypt");
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  } catch {
    throw new Error("Неправильний пароль (або посилання пошкоджене).");
  }
  const t = unpackTransfer(new Uint8Array(plain));
  if (!t) throw new Error("Посилання пошкоджене — створіть нове на іншому пристрої.");
  return t;
}

/** Builds the link on a signed-in device; with a password the link is encrypted. */
export async function transferLink(plugin: MarkCalendarPlugin, password?: string): Promise<string> {
  const s = plugin.settings;
  if (!s.tokens?.refreshToken) throw new Error("Спочатку підключіть Google на цьому пристрої.");
  const plain = packTransfer({ clientId: s.clientId, clientSecret: s.clientSecret, refreshToken: s.tokens.refreshToken, email: s.tokens.email });
  if (!password) return `${BASE}connect=${bytesToB64url(plain)}`;
  return `${BASE}locked=${bytesToB64url(await encrypt(plain, password))}`;
}

/**
 * Accepts the full obsidian:// link (open or locked), just the value after connect= / locked=,
 * or any text that contains such a link (e.g. a forwarded message).
 */
export function parseTransfer(text: string): ParsedTransfer | null {
  const t = text.trim();
  try {
    const locked = t.match(/[?&]locked=([A-Za-z0-9_-]+)/);
    if (locked) {
      const blob = b64urlToBytes(locked[1]);
      return blob.length > SALT_BYTES + IV_BYTES + 16 ? { locked: true, blob } : null;
    }
    const m = t.match(/[?&]connect=([A-Za-z0-9_-]+)/);
    const payload = m ? m[1] : /^[A-Za-z0-9_-]{100,}$/.test(t) ? t : null;
    if (!payload) return null;
    const transfer = unpackTransfer(b64urlToBytes(payload));
    return transfer ? { locked: false, transfer } : null;
  } catch {
    return null;
  }
}

/** Parses params from the obsidian:// protocol handler. */
export function parseProtocolParams(params: Record<string, string>): ParsedTransfer | null {
  if (params.locked) return parseTransfer(`?locked=${params.locked}`);
  if (params.connect) return parseTransfer(`?connect=${params.connect}`);
  return null;
}

export async function importTransfer(plugin: MarkCalendarPlugin, t: Transfer): Promise<void> {
  const s = plugin.settings;
  s.clientId = t.clientId;
  s.clientSecret = t.clientSecret;
  s.tokens = { accessToken: "", refreshToken: t.refreshToken, expiresAt: 0, email: t.email };
  await plugin.saveSettings();
  try {
    await plugin.refreshCalendarList();
  } catch (e) {
    s.tokens = null;
    await plugin.saveSettings();
    throw new Error(`Посилання прочитано, але Google не прийняв вхід: ${(e as Error).message}. Створіть нове посилання / QR на іншому пристрої.`);
  }
}

function connectedNotice(t: Transfer): void {
  new Notice(`Google Calendar підключено ✅${t.email ? ` (${t.email})` : ""}`);
}

/** Small helper for a password input row. */
function passwordRow(container: HTMLElement, name: string, placeholder: string, onChange: (v: string) => void, onEnter?: () => void): Setting {
  return new Setting(container).setName(name).addText((text) => {
    text.inputEl.type = "password";
    text.inputEl.autocomplete = "off";
    text.setPlaceholder(placeholder).onChange(onChange);
    if (onEnter) text.inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") onEnter(); });
  });
}

// ---------- Show (on the device that is already signed in) ----------

export class QrShowModal extends Modal {
  private timer = 0;
  private usePassword = true;
  private password = "";
  private confirm = "";
  private resultEl!: HTMLElement;
  private errorEl!: HTMLElement;

  constructor(app: App, private plugin: MarkCalendarPlugin) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("mc-qr");
    const toComputer = !Platform.isDesktopApp;
    this.titleEl.setText(toComputer ? "Вхід на комп'ютері з телефону" : "Вхід на іншому пристрої");

    if (!this.plugin.settings.tokens?.refreshToken) {
      contentEl.setText("Спочатку підключіть Google на цьому пристрої.");
      return;
    }

    contentEl.createEl("p", {
      cls: "mc-auth-lead",
      text: "Створіть посилання з паролем: на іншому пристрої його можна відкрити, вставити або відсканувати як QR — і ввести пароль.",
    });

    const pass1 = passwordRow(contentEl, "Пароль", "Придумайте пароль", (v) => (this.password = v), () => void this.generate());
    const pass2 = passwordRow(contentEl, "Повторіть пароль", "Ще раз", (v) => (this.confirm = v), () => void this.generate());
    new Setting(contentEl)
      .setName("Захистити паролем")
      .setDesc("Рекомендовано. Без пароля той, хто побачить QR чи посилання, отримає доступ до календаря.")
      .addToggle((tg) => tg.setValue(true).onChange((v) => {
        this.usePassword = v;
        pass1.settingEl.toggleClass("mc-hidden", !v);
        pass2.settingEl.toggleClass("mc-hidden", !v);
        this.resultEl.empty();
        this.errorEl.setText("");
      }));
    // Toggle above the password fields.
    contentEl.appendChild(pass1.settingEl);
    contentEl.appendChild(pass2.settingEl);

    this.errorEl = contentEl.createEl("p", { cls: "mc-error-text" });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Створити QR і посилання").setCta().onClick(() => void this.generate(b)))
      .addButton((b) => b.setButtonText("Закрити").onClick(() => this.close()));
    this.resultEl = contentEl.createDiv();

    this.timer = window.setTimeout(() => this.close(), 5 * 60_000);
  }

  private busy = false;

  private async generate(btn?: { setDisabled(v: boolean): unknown; setButtonText(t: string): unknown }): Promise<void> {
    if (this.busy) return;
    this.errorEl.setText("");
    if (this.usePassword) {
      if (this.password.length < 4) { this.errorEl.setText("Пароль — щонайменше 4 символи."); return; }
      if (this.password !== this.confirm) { this.errorEl.setText("Паролі не збігаються."); return; }
    }
    this.busy = true;
    btn?.setDisabled(true); btn?.setButtonText("Створюю…");
    try {
      const link = await transferLink(this.plugin, this.usePassword ? this.password : undefined);
      this.renderResult(link);
    } catch (e: any) {
      this.errorEl.setText(e?.message ?? String(e));
    } finally {
      this.busy = false;
      btn?.setDisabled(false); btn?.setButtonText("Створити QR і посилання");
    }
  }

  private renderResult(link: string): void {
    const el = this.resultEl;
    el.empty();
    const toComputer = !Platform.isDesktopApp;

    const qr = qrcode(0, "L");
    qr.addData(link, "Byte");
    qr.make();
    const box = el.createDiv({ cls: "mc-qr-code" });
    box.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true });

    const steps = el.createEl("ol", { cls: "mc-auth-steps" });
    if (toComputer) {
      steps.createEl("li", { text: "Натисніть «Скопіювати посилання» і надішліть його собі (Telegram «Збережене», нотатки, пошта)." });
      steps.createEl("li", { text: "На комп'ютері натисніть на посилання — відкриється Obsidian. Або: Налаштування → Mark Calendar → «Вхід за посиланням або QR» → вставте посилання." });
    } else {
      steps.createEl("li", { text: "На телефоні: Налаштування → Mark Calendar → «Сканувати QR» і сфотографуйте цей код. Або «Вставити посилання», якщо надіслали його собі." });
      steps.createEl("li", { text: "Або наведіть звичайну камеру — якщо вона запропонує відкрити посилання в Obsidian, натисніть «Відкрити»." });
    }
    steps.createEl("li", {
      text: this.usePassword ? "Введіть той самий пароль — і календар підключиться." : "Підтвердіть «Підключити» — і календар підключиться.",
    });

    el.createDiv({
      cls: "setting-item-description",
      text: this.usePassword
        ? "🔒 Посилання зашифроване паролем. Пароль надсилайте окремо або просто пам'ятайте його."
        : "⚠️ Без пароля: код і посилання дають доступ до вашого Google Календаря — не показуйте й не пересилайте їх іншим.",
    });

    const buttons = new Setting(el).addButton((b) => {
      b.setButtonText("Скопіювати посилання").onClick(async () => {
        try {
          await navigator.clipboard.writeText(link);
          new Notice("Посилання скопійовано — надішліть собі й відкрийте/вставте на іншому пристрої");
        } catch { new Notice("Не вдалося скопіювати — спробуйте «Поділитися»"); }
      });
      if (toComputer) b.setCta();
    });
    if (typeof (navigator as any).share === "function") {
      buttons.addButton((b) => b.setButtonText("Поділитися…").onClick(async () => {
        try { await (navigator as any).share({ text: link }); } catch { /* cancelled */ }
      }));
    }
  }

  onClose(): void {
    window.clearTimeout(this.timer);
    this.contentEl.empty();
  }
}

// ---------- Read a QR from a photo / screenshot ----------

async function loadImage(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function decodeQr(img: HTMLImageElement): Promise<string | null> {
  // Native detector first (fast, handles photos of screens well).
  const BD = (window as any).BarcodeDetector;
  if (BD) {
    try {
      const codes = await new BD({ formats: ["qr_code"] }).detect(img);
      if (codes?.[0]?.rawValue) return codes[0].rawValue as string;
    } catch { /* fall back to jsQR */ }
  }
  for (const max of [1000, 1600, 700, 2400]) {
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h);
    // Loaded only when needed: keeps ~130 KB of decoder out of every plugin start.
    const jsQR = (await import("jsqr")).default;
    const res = jsQR(data.data, w, h, { inversionAttempts: "attemptBoth" });
    if (res?.data) return res.data;
  }
  return null;
}

/** Opens the camera (or gallery), reads the QR and signs in (asking for the password if the code is locked). */
export function scanQrAndConnect(plugin: MarkCalendarPlugin, onDone: () => void): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.setAttribute("capture", "environment");
  input.style.display = "none";
  document.body.appendChild(input);
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    const notice = new Notice("Читаю QR…", 0);
    try {
      const text = await decodeQr(await loadImage(file));
      if (!text) throw new Error("QR не знайдено. Сфотографуйте (або зробіть скріншот) код ближче, рівно і без відблисків.");
      const parsed = parseTransfer(text);
      if (!parsed) throw new Error("Це не QR від Mark Calendar.");
      notice.hide();
      if (parsed.locked) {
        new QrConfirmModal(plugin.app, plugin, parsed, onDone).open();
        return;
      }
      await importTransfer(plugin, parsed.transfer);
      connectedNotice(parsed.transfer);
      onDone();
    } catch (e: any) {
      new Notice(e.message ?? String(e), 10000);
    } finally {
      notice.hide();
    }
  });
  input.click();
}

// ---------- Paste a link (any device) ----------

export class LinkLoginModal extends Modal {
  private password = "";

  constructor(app: App, private plugin: MarkCalendarPlugin, private onDone: () => void) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("mc-auth");
    this.titleEl.setText("Вхід за посиланням або QR");
    const other = Platform.isDesktopApp ? "телефоні" : "комп'ютері";

    const steps = contentEl.createEl("ol", { cls: "mc-auth-steps" });
    steps.createEl("li", { text: `На ${other}, де календар уже підключений: Налаштування → Mark Calendar → «${Platform.isDesktopApp ? "Передати на комп'ютер" : "QR / посилання для іншого пристрою"}».` });
    steps.createEl("li", { text: "Придумайте пароль, натисніть «Створити QR і посилання» → «Скопіювати посилання» і надішліть його собі." });
    steps.createEl("li", { text: "Вставте посилання нижче, введіть пароль і натисніть «Підключити». Client ID і Secret заповняться самі." });

    const area = contentEl.createEl("textarea", {
      cls: "mc-auth-input",
      attr: { rows: "4", placeholder: "obsidian://mark-calendar?locked=…" },
    });

    const passRow = passwordRow(contentEl, "Пароль", "Пароль з іншого пристрою", (v) => (this.password = v), () => connectBtn?.buttonEl.click());
    const hint = contentEl.createDiv({ cls: "setting-item-description" });
    const refresh = () => {
      const p = parseTransfer(area.value);
      passRow.settingEl.toggleClass("mc-hidden", !!p && !p.locked);
      hint.setText(!area.value.trim() ? "" : !p ? "⚠️ Це не схоже на посилання від Mark Calendar." : p.locked ? "🔒 Посилання з паролем." : "Посилання без пароля — пароль не потрібен.");
    };
    area.addEventListener("input", refresh);

    let connectBtn: { buttonEl: HTMLButtonElement } | undefined;
    const connect = async (b: { setDisabled(v: boolean): unknown; setButtonText(t: string): unknown }) => {
      const parsed = parseTransfer(area.value);
      if (!parsed) { new Notice("Це не посилання від Mark Calendar. Скопіюйте його на іншому пристрої ще раз.", 8000); return; }
      if (parsed.locked && !this.password) { new Notice("Введіть пароль."); return; }
      b.setDisabled(true); b.setButtonText("Перевіряю…");
      try {
        const t = parsed.locked ? await unlockTransfer(parsed.blob, this.password) : parsed.transfer;
        b.setButtonText("Підключаю…");
        await importTransfer(this.plugin, t);
        connectedNotice(t);
        this.close();
        this.onDone();
      } catch (e: any) {
        new Notice(e.message ?? String(e), 10000);
        b.setDisabled(false); b.setButtonText("Підключити");
      }
    };

    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Вставити з буфера").onClick(async () => {
        try { area.value = await navigator.clipboard.readText(); refresh(); } catch { new Notice("Не вдалося прочитати буфер — вставте вручну"); }
      }))
      .addButton((b) => { connectBtn = b; b.setButtonText("Підключити").setCta().onClick(() => connect(b)); });

    contentEl.createDiv({ cls: "setting-item-description", text: Platform.isDesktopApp ? "Або виберіть скріншот/фото QR-коду:" : "Або відскануйте QR-код камерою:" });
    new Setting(contentEl).addButton((b) => b.setButtonText(Platform.isDesktopApp ? "Вибрати зображення з QR" : "Сканувати QR").onClick(() => {
      this.close();
      scanQrAndConnect(this.plugin, this.onDone);
    }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/** Confirmation (and password, for a locked link) when a link is opened from the camera, a message or a scanned QR. */
export class QrConfirmModal extends Modal {
  private password = "";

  constructor(app: App, private plugin: MarkCalendarPlugin, private parsed: ParsedTransfer, private onDone: () => void = () => {}) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("mc-auth");
    this.titleEl.setText("Підключити Google Calendar?");
    const p = this.parsed;
    if (p.locked) {
      contentEl.createEl("p", { text: "🔒 Посилання захищене паролем. Введіть пароль, який ви придумали на іншому пристрої." });
    } else {
      contentEl.createEl("p", { text: p.transfer.email ? `Акаунт: ${p.transfer.email}` : "Підключити акаунт Google з іншого пристрою." });
    }

    let go: (() => void) | undefined;
    if (p.locked) passwordRow(contentEl, "Пароль", "Пароль", (v) => (this.password = v), () => go?.());
    const errorEl = contentEl.createEl("p", { cls: "mc-error-text" });

    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Скасувати").onClick(() => this.close()))
      .addButton((b) => {
        let busy = false;
        go = async () => {
          if (busy) return;
          errorEl.setText("");
          if (p.locked && !this.password) { errorEl.setText("Введіть пароль."); return; }
          busy = true;
          b.setDisabled(true).setButtonText(p.locked ? "Перевіряю…" : "Підключаю…");
          try {
            const t = p.locked ? await unlockTransfer(p.blob, this.password) : p.transfer;
            b.setButtonText("Підключаю…");
            await importTransfer(this.plugin, t);
            connectedNotice(t);
            this.close();
            this.onDone();
          } catch (e: any) {
            errorEl.setText(e.message ?? String(e));
            b.setDisabled(false).setButtonText("Підключити");
          } finally {
            busy = false;
          }
        };
        b.setButtonText("Підключити").setCta().onClick(() => go?.());
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
