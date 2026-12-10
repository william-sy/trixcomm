// Emoji by their shortcodes (":smile:", the names Slack, Element and GitHub use; emojibase's iamcal
// set), for the message box's ":smi…" suggestions. Loaded the first time it's needed.

interface Code { name: string; emoji: string }

let index: Promise<Code[]> | null = null;
/** Emoji → its shortcode, once loaded (with and without the emoji variation selector). */
const byEmoji = new Map<string, string>();
const bare = (emoji: string) => emoji.replace(/\uFE0F/g, "");

function load(): Promise<Code[]> {
  index ??= Promise.all([import("emojibase-data/en/shortcodes/iamcal.json"), import("emojibase-data/en/compact.json")]).then(([codes, data]) => {
    const byHex = new Map((data.default as { hexcode: string; unicode: string }[]).map((e) => [e.hexcode, e.unicode]));
    const out: Code[] = [];
    for (const [hex, names] of Object.entries(codes.default as Record<string, string | string[]>)) {
      const emoji = byHex.get(hex);
      if (!emoji) continue;
      for (const name of Array.isArray(names) ? names : [names]) out.push({ name, emoji });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    // The first (and shortest) name for each emoji.
    for (const c of [...out].sort((a, b) => a.name.length - b.name.length)) if (!byEmoji.has(bare(c.emoji))) byEmoji.set(bare(c.emoji), c.name);
    return out;
  });
  return index;
}

/** Loads the shortcodes (for `shortcodeOf`); resolves once they're there. */
export const loadShortcodes = () => load().then(() => undefined);

/** An emoji's shortcode ("joy" for 😂), once loaded; skin tones fall back to the base emoji's. */
export function shortcodeOf(emoji: string): string | undefined {
  const plain = bare(emoji);
  return byEmoji.get(plain) ?? byEmoji.get(plain.replace(/[\u{1F3FB}-\u{1F3FF}]/gu, ""));
}

/** Shortcodes for `term`: names starting with it first (shortest first), then names containing it. */
export async function emojiByShortcode(term: string, limit = 8): Promise<Code[]> {
  const q = term.toLowerCase();
  const all = await load();
  const starts = all.filter((c) => c.name.startsWith(q)).sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  const within = all.filter((c) => !c.name.startsWith(q) && c.name.includes(q));
  return [...starts, ...within].slice(0, limit);
}
