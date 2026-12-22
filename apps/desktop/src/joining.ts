import { useSyncExternalStore } from "react";

/** Invites being accepted: a join can take a while (over federation, minutes), and the Accept buttons say so meanwhile. */
const joining = new Set<string>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/** Runs `join` for `key` unless it is already running; the key counts as joining until it settles. */
export function trackJoin(key: string, join: () => Promise<void>): Promise<void> | undefined {
  if (joining.has(key)) return undefined;
  joining.add(key);
  changed();
  return join().finally(() => {
    joining.delete(key);
    changed();
  });
}

export function useJoining(key: string): boolean {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => joining.has(key),
  );
}
