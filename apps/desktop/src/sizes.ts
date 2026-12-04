import { dateLocale } from "./i18n";

// Sizes and dates as the app shows them (files, versions, deleted files), in one place.

/** 512 B, 14 KB, 3.9 MB, 12.4 GB, 1.2 TB (storage totals reach the gigabytes). */
export function formatSize(bytes: number): string {
  const units = ["KB", "MB", "GB", "TB"];
  if (bytes < 1024) return `${bytes} B`;
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

const valid = (d: Date | string | number | undefined | null): Date | null => {
  if (d === undefined || d === null || d === "") return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** A file list's date: the time for today, else "3 Dec 2026". */
export function listDate(d: Date | string | number | undefined | null): string {
  const date = valid(d);
  if (!date) return "";
  return new Date().toDateString() === date.toDateString()
    ? date.toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(dateLocale(), { day: "numeric", month: "short", year: "numeric" });
}

/** "3 Dec 2026, 14:05". */
export function dateTime(d: Date | string | number | undefined | null): string {
  const date = valid(d);
  return date ? date.toLocaleString(dateLocale(), { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
}

/** What one Meshtastic message may hold, in bytes (as the radio counts: UTF-8). */
export const MESH_MAX_TEXT = 200;
/** The same for MeshCore (its firmware takes 160; some room is kept). */
export const MESHCORE_MAX_TEXT = 150;
/** The size of `text` as sent (UTF-8 bytes: an emoji takes 4). */
export const utf8Length = (text: string) => new TextEncoder().encode(text).length;
