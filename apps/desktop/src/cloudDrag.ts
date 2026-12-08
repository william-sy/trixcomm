// Dragging a file from Files into a chat. Files and the chats aren't on screen together, so the
// rail's Chat and Teams buttons open when a file is held over them (spring-loaded, as in
// Finder), and the chat it's dropped on gets it: shared from Nextcloud when the chat is on the
// same Nextcloud, otherwise as a link.
import type { DragEvent } from "react";
import type { CloudFile } from "./types";

export const CLOUD_FILE = "application/x-trixcomm-cloud-file";

/** What's being dragged (also kept here: some engines hide the data until the drop). */
let dragged: { account: string; file: CloudFile } | null = null;

export function startCloudDrag(e: DragEvent, account: string, file: CloudFile) {
  dragged = { account, file };
  e.dataTransfer.setData(CLOUD_FILE, JSON.stringify(dragged));
  e.dataTransfer.setData("text/plain", file.name);
  e.dataTransfer.effectAllowed = "copy";
}

export const endCloudDrag = () => { dragged = null; };

/** Whether a drag carries a file from Files. */
export const isCloudDrag = (e: DragEvent) => e.dataTransfer.types.includes(CLOUD_FILE);

/** The dragged file, at the drop. */
export function droppedCloudFile(e: DragEvent): { account: string; file: CloudFile } | null {
  try {
    const raw = e.dataTransfer.getData(CLOUD_FILE);
    if (raw) return JSON.parse(raw);
  } catch { /* fall back to what was kept */ }
  return dragged;
}

/** Hold-to-open for a rail button while a file is dragged over it. */
export function springLoad(open: () => void) {
  let timer = 0;
  return {
    onDragEnter: (e: DragEvent) => { if (isCloudDrag(e)) { window.clearTimeout(timer); timer = window.setTimeout(open, 450); } },
    onDragOver: (e: DragEvent) => { if (isCloudDrag(e)) e.preventDefault(); },
    onDragLeave: () => window.clearTimeout(timer),
    onDrop: () => window.clearTimeout(timer),
  };
}
