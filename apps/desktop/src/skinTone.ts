// Your skin tone for emoji that have one (👍 🙏 👋 …), as chosen in Settings → Emoji & stickers or
// in the emoji picker: the picker, the quick reactions and the ":name" suggestions use it.
// Which emoji have tones comes from emojibase's data, loaded the first time it's needed.
import { useEffect, useState } from "react";
import { currentSettings, onSettingsChanged } from "./settings";

/** 0: the default yellow; 1–5: light to dark (Fitzpatrick 1-2 to 6). */
export type SkinTone = 0 | 1 | 2 | 3 | 4 | 5;
export const SKIN_SWATCHES = ["✋", "✋🏻", "✋🏼", "✋🏽", "✋🏾", "✋🏿"] as const;

const bare = (emoji: string) => emoji.replace(/️/g, "");
let tones: Map<string, string[]> | null = null;
let loading: Promise<void> | null = null;

function load(): Promise<void> {
  loading ??= import("emojibase-data/en/compact.json").then((m) => {
    const map = new Map<string, string[]>();
    for (const e of m.default as { unicode: string; skins?: { unicode: string }[] }[]) {
      if (e.skins?.length === 5) map.set(bare(e.unicode), e.skins.map((s) => s.unicode));
    }
    tones = map;
  });
  return loading;
}

/** `emoji` in your skin tone, when it has tones (and they're loaded). */
export function toned(emoji: string, tone: number = currentSettings().skinTone ?? 0): string {
  if (!tone || !tones) return emoji;
  return tones.get(bare(emoji))?.[tone - 1] ?? emoji;
}

/** Your skin tone, following Settings; loads which emoji have tones. */
export function useSkinTone(): number {
  const [tone, setTone] = useState(currentSettings().skinTone ?? 0);
  const [, setReady] = useState(!!tones);
  useEffect(() => onSettingsChanged((s) => setTone(s.skinTone ?? 0)), []);
  useEffect(() => { if (tone && !tones) void load().then(() => setReady(true)); }, [tone]);
  return tone;
}
