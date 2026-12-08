// Emoji by their shortcodes (":smile:", the names Slack, Element and GitHub use; emojibase's iamcal
// set), for the message box's ":smi…" suggestions. Loaded the first time it's needed.

interface Code { name: string; emoji: string }

let index: Promise<Code[]> | null = null;

function load(): Promise<Code[]> {
  index ??= Promise.all([import("emojibase-data/en/shortcodes/iamcal.json"), import("emojibase-data/en/compact.json")]).then(([codes, data]) => {
    const byHex = new Map((data.default as { hexcode: string; unicode: string }[]).map((e) => [e.hexcode, e.unicode]));
    const out: Code[] = [];
    for (const [hex, names] of Object.entries(codes.default as Record<string, string | string[]>)) {
      const emoji = byHex.get(hex);
      if (!emoji) continue;
      for (const name of Array.isArray(names) ? names : [names]) out.push({ name, emoji });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  });
  return index;
}

/** Shortcodes for `term`: names starting with it first (shortest first), then names containing it. */
export async function emojiByShortcode(term: string, limit = 8): Promise<Code[]> {
  const q = term.toLowerCase();
  const all = await load();
  const starts = all.filter((c) => c.name.startsWith(q)).sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  const within = all.filter((c) => !c.name.startsWith(q) && c.name.includes(q));
  return [...starts, ...within].slice(0, limit);
}
