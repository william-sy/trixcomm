import { useState } from "react";
import { backend, isLive, pickedUrl, videoThumb, type PickedFile } from "./backend";
import { t } from "./i18n";
import type { Attachment } from "./types";

// Files waiting in the message box (per chat, and per thread) until Send: picked, dropped or
// pasted, with a picture's thumbnail or a video's still for the tray.

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|heic|bmp)$/i;
const VIDEO_EXT = /\.(mp4|m4v|mov|webm)$/i;

export function useStagedFiles(onNotice: (message: string) => void) {
  const [staged, setStaged] = useState<Record<string, Attachment[]>>({});
  const stagingKey = (key: string, threadRoot?: string) => (threadRoot ? `${key}#${threadRoot}` : key);
  const stage = (key: string, items: Attachment[]) => setStaged((s) => ({ ...s, [key]: [...(s[key] ?? []), ...items] }));
  /** Makes a still for a staged video: shown in the tray and sent with it. */
  const addStill = (key: string, id: string, src: string) =>
    videoThumb(src).then((thumb) => {
      const preview = URL.createObjectURL(new Blob([new Uint8Array(thumb.data)], { type: "image/jpeg" }));
      setStaged((s) => ({ ...s, [key]: (s[key] ?? []).map((a) => (a.id === id ? { ...a, preview, thumb } : a)) }));
    }).catch(() => { /* sent without a still */ });
  const stagePaths = (key: string, files: PickedFile[]) => {
    const items = files.map((f) => ({ id: crypto.randomUUID(), name: f.name, size: f.size, path: f.path }));
    stage(key, items);
    files.forEach((f, i) => VIDEO_EXT.test(f.name) && void addStill(key, items[i]!.id, pickedUrl(f.token)));
    // Thumbnails for images; the webview can't load local paths directly.
    for (const item of items.filter((i) => IMAGE_EXT.test(i.name))) {
      backend.filePreview(item.path).then((bytes) => {
        const preview = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
        setStaged((s) => ({ ...s, [key]: (s[key] ?? []).map((a) => (a.id === item.id ? { ...a, preview } : a)) }));
      }).catch(() => {});
    }
  };
  const pickFiles = (key: string) =>
    isLive ? void backend.pickFiles().then((files) => stagePaths(key, files)).catch((e) => onNotice(String(e))) : onNotice(t("desktopOnly.files"));
  const addFiles = (key: string, files: File[]) => {
    const items = files.map((file) => ({
      id: crypto.randomUUID(),
      name: file.name && file.name !== "image.png" ? file.name : `pasted-${new Date().toISOString().replace(/[:.]/g, "-")}.png`,
      size: file.size,
      file,
      preview: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
    }));
    stage(key, items);
    for (const item of items.filter((i) => i.file.type.startsWith("video/"))) {
      const src = URL.createObjectURL(item.file);
      void addStill(key, item.id, src).finally(() => URL.revokeObjectURL(src));
    }
  };
  const removeStaged = (key: string, id: string) =>
    setStaged((s) => {
      const gone = s[key]?.find((a) => a.id === id);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return { ...s, [key]: (s[key] ?? []).filter((a) => a.id !== id) };
    });
  /** Sent (or dropped): the tray empties. */
  const clearStaged = (key: string) => setStaged((s) => ({ ...s, [key]: [] }));
  return { staged, stagingKey, stagePaths, pickFiles, addFiles, removeStaged, clearStaged };
}
