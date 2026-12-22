// "Remind me about this message": kept on this device; the meeting reminder's pop-up shows them.
import { useSyncExternalStore } from "react";
import { sendLaterChoices } from "./scheduled";
import { t } from "./i18n";

export interface MessageReminder {
  id: string;
  conversation: string;
  message: string;
  sender: string;
  preview: string;
  /** When to remind (ms). */
  at: number;
}

const KEY = "Trixcomm.messageReminders";
const listeners = new Set<() => void>();
let all: MessageReminder[] = load();

function load(): MessageReminder[] {
  try { return JSON.parse(localStorage.getItem(KEY) ?? "[]"); } catch { return []; }
}

function save(next: MessageReminder[]) {
  all = next;
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* not kept */ }
  listeners.forEach((l) => l());
}

/** One reminder per message: a new time replaces the old one. */
export function remindAbout(r: Omit<MessageReminder, "id">) {
  save([...all.filter((x) => !(x.conversation === r.conversation && x.message === r.message)), { ...r, id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` }]);
}

export function forgetReminder(id: string) {
  save(all.filter((x) => x.id !== id));
}

export function snoozeReminder(id: string, minutes: number) {
  moveReminder(id, Date.now() + minutes * 60_000);
}

export function moveReminder(id: string, at: number) {
  save(all.map((x) => (x.id === id ? { ...x, at } : x)));
}

const subscribe = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));

export function useMessageReminders(): MessageReminder[] {
  return useSyncExternalStore(subscribe, () => all);
}

/** The reminder set on a message, if any. */
export function useReminderFor(conversation: string, message: string): MessageReminder | undefined {
  return useSyncExternalStore(subscribe, () => all.find((x) => x.conversation === conversation && x.message === message));
}

/** In 20 minutes, in an hour, in 3 hours, then tomorrow morning and Monday morning. */
export function remindChoices(now = new Date()): { at: number; label: string }[] {
  const soon = [20, 60, 180].map((m) => ({ at: now.getTime() + m * 60_000, label: m < 60 ? t("remind.inMinutes", { count: m }) : t("remind.inHours", { count: m / 60 }) }));
  return [...soon, ...sendLaterChoices(now).filter((c) => c.at > now.getTime() + 180 * 60_000)];
}
