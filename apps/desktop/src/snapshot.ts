// A screenshot of a shared screen during a call: one frame of the share, drawings included (the
// drawing layer is part of what's shared), saved as a PNG in the Downloads folder.
import { invoke } from "@tauri-apps/api/core";
import { backend } from "./backend";

/** One frame of a video stream, as a PNG. */
async function frameOf(stream: MediaStream): Promise<Blob> {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play().catch(() => {});
  if (!video.videoWidth) await new Promise<void>((resolve) => { video.onloadeddata = () => resolve(); window.setTimeout(resolve, 1500); });
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth || 1280;
  canvas.height = video.videoHeight || 720;
  canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
  video.srcObject = null;
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no picture"))), "image/png"));
}

const stamp = () => {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}`;
};

/** Saves a frame of `stream` to Downloads; where it went. */
export async function saveSnapshot(stream: MediaStream): Promise<string> {
  const blob = await frameOf(stream);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const path = await invoke<string>("save_picture", { name: `Shared screen ${stamp()}.png`, data: btoa(binary) });
  void backend.logUi(`screenshot of the shared screen saved: ${path}`).catch(() => {});
  return path;
}

/** Sharing: the sharing bar's 📸 asks the call (which has the screen) for a screenshot. */
export function onSnapshotAsked(screen: () => MediaStream | undefined) {
  return import("@tauri-apps/api/event").then(({ listen }) => listen("trix://share-snapshot", () => {
    const s = screen();
    if (!s) return;
    void saveSnapshot(s).then(
      (path) => invoke("share_relay", { event: "trix://share-snapshot-saved", payload: { path } }),
      (e) => invoke("share_relay", { event: "trix://share-snapshot-saved", payload: { error: String(e) } }),
    ).catch(() => {});
  }));
}
