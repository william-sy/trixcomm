import { backend } from "./backend";
import type { Settings } from "./settings";

// The chat wallpaper (Settings → General): a pattern or your own picture behind the messages of the
// open chat, over its background colour. Patterns are small SVG tiles drawn here, in a faint grey
// that suits both themes; your picture is kept in the app's data folder (local storage is small,
// and the camera background uses it). A layer of the theme's colour over the picture (Fade) keeps
// the messages readable. High contrast shows none.

export const PATTERNS = ["dots", "grid", "waves", "bubbles"] as const;
export type Pattern = (typeof PATTERNS)[number];
export type Wallpaper = Pattern | "picture";

// Each tile: width, height and what's drawn, in a grey a fifth strong (faint on light and dark).
const TILES: Record<Pattern, [number, number, string]> = {
  dots: [22, 22, `<circle cx="11" cy="11" r="1.7" fill="#808080"/>`],
  grid: [26, 26, `<path d="M26 .5H.5V26" fill="none" stroke="#808080"/>`],
  waves: [44, 18, `<path d="M0 9q11-9 22 0t22 0" fill="none" stroke="#808080" stroke-width="1.5"/>`],
  // The app's own two bubbles with typing dots, scattered.
  bubbles: [72, 72, `<g fill="none" stroke="#808080" stroke-width="1.5" stroke-linejoin="round"><rect x="6" y="8" width="26" height="15" rx="6"/><path d="M12 23l-3 5 8-5"/><rect x="40" y="42" width="24" height="14" rx="6"/><path d="M58 56l3 5-8-5"/></g><g fill="#808080"><circle cx="13" cy="15.5" r="1.5"/><circle cx="19" cy="15.5" r="1.5"/><circle cx="25" cy="15.5" r="1.5"/></g>`],
};

/** A pattern's tile as an address for CSS. */
export function patternUrl(p: Pattern): string {
  const [w, h, art] = TILES[p];
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><g opacity=".22">${art}</g></svg>`)}`;
}

const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = reject;
  img.src = src;
});

/** Saves `file` as your wallpaper picture (scaled down to screen size); returns when, to store in the settings. */
export async function saveWallpaperPicture(file: File): Promise<number> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const scale = Math.min(1, 2560 / img.width, 1600 / img.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    // PNG keeps see-through parts; photos go as JPEG.
    const type = file.type === "image/png" ? "image/png" : "image/jpeg";
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.88));
    if (!blob) throw new Error("unreadable");
    await backend.saveWallpaper(new Uint8Array(await blob.arrayBuffer()));
    return Date.now();
  } finally {
    URL.revokeObjectURL(url);
  }
}

let cache: { at: number; url: Promise<string | null> } | null = null;

/** Your wallpaper picture as an address on this page, read from disk once per picture. */
export function wallpaperPictureUrl(at: number | null): Promise<string | null> {
  if (!at) return Promise.resolve(null);
  if (cache?.at !== at) {
    void cache?.url.then((old) => old && URL.revokeObjectURL(old));
    cache = { at, url: backend.wallpaper().then((data) => URL.createObjectURL(new Blob([data])), () => null) };
  }
  return cache.url;
}

let applied = 0;

/** Shows the chosen wallpaper behind the messages (from applySettings). */
export function applyWallpaper(s: Settings, highContrast: boolean) {
  const root = document.documentElement;
  const n = ++applied;
  const show = (image: string | null, fill = false, fade = 0) => {
    if (!image) {
      root.removeAttribute("data-wallpaper");
      return;
    }
    root.setAttribute("data-wallpaper", fill ? "fill" : "tile");
    root.style.setProperty("--wallpaper", `url("${image}")`);
    root.style.setProperty("--wallpaper-fade", `${fade}%`);
  };
  const choice = highContrast ? null : s.wallpaper;
  if (choice === "picture") {
    // Until it's read (once per picture), what was there stays.
    void wallpaperPictureUrl(s.wallpaperPicture).then((url) => n === applied && show(url, s.wallpaperFit === "fill", s.wallpaperFade));
  } else {
    show(choice ? patternUrl(choice) : null);
  }
}
