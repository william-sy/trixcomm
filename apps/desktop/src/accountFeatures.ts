import { useEffect, useRef, useState } from "react";
import { backend } from "./backend";

// What each account offers beyond chat (Notes, a calendar, translation): asked once it's
// connected, and again while it's still connecting.

/**
 * Whether a Nextcloud account uses calendars: the Calendar app is in its navigation (the calendar
 * store itself exists without it). Servers without that API: a calendar we can write in.
 */
export async function hasCalendar(account: string): Promise<boolean> {
  try {
    return (await backend.cloudApps(account)).includes("calendar");
  } catch (e) {
    if (/not signed in|network/i.test(String(e))) throw e;
    return (await backend.calendars(account)).some((c) => c.writable);
  }
}

/**
 * The accounts (of `ids`) where `check` says yes. Asked until the account answers: at start it may
 * still be connecting, or the network may be down; any other answer (no, not found, not
 * supported) is final.
 */
export function useAccountsWith(ids: string[], check: (id: string) => Promise<boolean>): string[] {
  const [yes, setYes] = useState<string[]>([]);
  const asked = useRef(new Set<string>());
  const tries = useRef(0);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    for (const id of ids) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      check(id).then((ok) => { if (ok) setYes((list) => [...new Set([...list, id])]); }, (e) => {
        if (!/not signed in|network/i.test(String(e))) return;
        asked.current.delete(id);
        // Soon at first, then less often.
        window.setTimeout(() => setRetry((n) => n + 1), Math.min(30_000, 3000 * 2 ** tries.current++));
      });
    }
  }, [ids.join("|"), retry]); // eslint-disable-line react-hooks/exhaustive-deps
  return yes;
}
