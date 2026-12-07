// Sharing your screen in a call: picks what to share and, while sharing, shows a red border
// around the shared screen plus a small "Stop sharing" bar (two native windows the host
// keeps out of the capture, so others don't see them).

import { listen } from "@tauri-apps/api/event";
import { backend, isLive } from "./backend";
import { resumeAudio } from "./callMedia";
import { resumeMicEngines } from "./noiseSuppression";

let stopCurrent: (() => void) | null = null;
/** A whole screen is being shared (not a window): drawing on it is possible, for others too. */
export let wholeScreen = false;

if (isLive) void listen("trix://stop-sharing", () => stopCurrent?.());

/** Asks what to share; `onStop` runs when the bar's Stop sharing is clicked. */
export async function pickScreen(onStop: () => void): Promise<MediaStream> {
  let screen: MediaStream;
  try {
    screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
  } finally {
    // The system's picker can pause the audio engines (the microphone went silent for the
    // others while sharing); started again whether something was picked or not.
    resumeMicEngines();
    resumeAudio();
  }
  const settings = screen.getVideoTracks()[0]?.getSettings() as MediaTrackSettings & { displaySurface?: string };
  stopCurrent = onStop;
  // A whole screen gets the border; for a window we can't know where it is, so only the bar.
  wholeScreen = settings?.displaySurface !== "window" && settings?.displaySurface !== "browser";
  if (isLive) void backend.shareOverlay(wholeScreen, settings?.width ?? 0, settings?.height ?? 0).catch(() => {});
  return screen;
}

/** Sharing ended (stopped, call over): removes the border and bar. */
export function screenStopped() {
  if (!stopCurrent) return;
  stopCurrent = null;
  wholeScreen = false;
  if (isLive) void backend.hideShareOverlay().catch(() => {});
}
