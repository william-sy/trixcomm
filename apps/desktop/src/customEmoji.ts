import { useEffect, useState } from "react";
import { backend, isLive, mediaUrl } from "./backend";

// An account's custom emoji (a Mattermost or Zulip server's own, a Matrix account's packs): what
// ":name:" shows as in messages and reactions. Loaded once per account, again after a while.

type Emoji = Map<string, string>;

const AGAIN_AFTER = 10 * 60 * 1000;
const cache = new Map<string, { at: number; emoji: Promise<Emoji> }>();

function load(account: string): Promise<Emoji> {
  const known = cache.get(account);
  if (known && Date.now() - known.at < AGAIN_AFTER) return known.emoji;
  const emoji = backend.customEmoji(account).then((images) => new Map(images.map((i) => [i.shortcode, i.url] as const)), () => new Map<string, string>());
  cache.set(account, { at: Date.now(), emoji });
  return emoji;
}

const EMPTY: Emoji = new Map();

/** Shortcode → the picture's media id, for `account` (empty until loaded, or outside the app). */
export function useCustomEmoji(account: string): Emoji {
  const [emoji, setEmoji] = useState<Emoji>(EMPTY);
  useEffect(() => {
    if (!isLive || !account) return;
    let live = true;
    void load(account).then((e) => { if (live) setEmoji(e); });
    return () => { live = false; };
  }, [account]);
  return emoji;
}

export const SHORTCODE = /:([A-Za-z0-9_+-]+):/g;

/** Whether a text has a ":name:" this account has a picture for. */
export function hasCustom(text: string, emoji: Emoji): boolean {
  if (!emoji.size || !text.includes(":")) return false;
  return [...text.matchAll(SHORTCODE)].some((m) => emoji.has(m[1]!));
}

/** The picture for a reaction key: a ":name:" of the account's, or a Matrix mxc:// image. */
export function reactionPicture(account: string, key: string, emoji: Emoji): string | undefined {
  if (key.startsWith("mxc://")) return mediaUrl(account, key, 64);
  const name = /^:([A-Za-z0-9_+-]+):$/.exec(key)?.[1];
  const media = name ? emoji.get(name) : undefined;
  return media ? mediaUrl(account, media, 64) : undefined;
}
