// Small things remembered on this computer (the last folder, a view, a switch): localStorage, which
// can throw (private mode, storage full or switched off). Then nothing is remembered and reading
// gives null, never an error.

export function stored(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function store(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* not remembered */ }
}
