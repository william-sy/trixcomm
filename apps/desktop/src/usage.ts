// Screen time: how long you typed and were in calls, and how many messages you sent, per day.
// Kept on this computer only (Settings → Screen time).

export interface DayUsage { typing: number; calls: number; sent: number }
type Days = Record<string, DayUsage>;

const KEY = "Trixcomm.usage";
const KEEP_DAYS = 400;
/** Keystrokes closer together than this count as one stretch of typing. */
const TYPING_GAP = 5_000;

let days: Days = load();
let lastKey = 0;
let dirty = false;

function load(): Days {
  try { return JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch { return {}; }
}

export const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

function add(field: keyof DayUsage, amount: number) {
  const key = dayKey(new Date());
  const day = (days[key] ??= { typing: 0, calls: 0, sent: 0 });
  day[field] += amount;
  dirty = true;
}

function flush() {
  if (!dirty) return;
  dirty = false;
  const oldest = dayKey(new Date(Date.now() - KEEP_DAYS * 86_400_000));
  for (const k of Object.keys(days)) if (k < oldest) delete days[k];
  try { localStorage.setItem(KEY, JSON.stringify(days)); } catch { /* not kept */ }
}
if (typeof window !== "undefined") {
  window.setInterval(flush, 15_000);
  window.addEventListener("beforeunload", flush);
}

/** A keystroke in the message box. */
export function noteTyping() {
  const now = Date.now();
  if (now - lastKey < TYPING_GAP) add("typing", now - lastKey);
  lastKey = now;
}

export function noteSent() { add("sent", 1); }

/** Time spent in a call (ms), added while it lasts. */
export function noteCall(ms: number) { add("calls", ms); }

/** Totals from `from` (a day, inclusive) up to today. */
export function usageSince(from: Date): DayUsage {
  flush();
  const start = dayKey(from);
  const out: DayUsage = { typing: 0, calls: 0, sent: 0 };
  for (const [k, d] of Object.entries(days)) {
    if (k < start) continue;
    out.typing += d.typing; out.calls += d.calls; out.sent += d.sent;
  }
  return out;
}

export function clearUsage() {
  days = {};
  dirty = true;
  flush();
}
