// Media for Talk calls (talkCalls.ts): the call log, whether people are speaking (meters on
// their sound), which elements play whose sound, opening the microphone and camera, and the
// sound check written to the log a few seconds after connecting.
import { backend } from "./backend";
import { currentSettings, isMac } from "./settings";
import { cameraConstraints, cameraLevel, openedAt } from "./videoQuality";
import { openMic } from "./voice";
import { currentEffect, processCamera } from "./cameraEffects";
import { currentNoise, processMic } from "./noiseSuppression";

export const log = (msg: string) => { console.info("[talk-call]", msg); void backend.logUi(`talk call: ${msg}`).catch(() => {}); };
export const callLog = log;

// Audio engines (speaking detection). WebKit can start one paused on a page nobody has clicked
// yet (the call's own page, opened from the app): resumed now, and on the next click or key.
export const contexts = new Set<AudioContext>();
/** In the log: whether the speaking meters' audio engines run ("suspended" ones hear nothing). */
export const engines = () => [...contexts].map((c) => c.state).join(", ") || "none";

/** The media elements playing each stream (registered by the call screen), for the sound check. */
export const players = new Map<MediaStream, Set<HTMLMediaElement & { sinkId?: string }>>();
export function registerPlayer(stream: MediaStream, el: HTMLMediaElement): () => void {
  const set = players.get(stream) ?? new Set();
  players.set(stream, set.add(el));
  return () => { set.delete(el); if (!set.size) players.delete(stream); };
}
/** In the log, for "I can't hear them": is their sound playing, and where to. */
export function playback(stream?: MediaStream): string {
  const els = [...(stream ? players.get(stream) ?? [] : [])];
  const tracks = (stream?.getAudioTracks() ?? []).map((t) => `${t.readyState}${t.muted ? " muted" : ""}${t.enabled ? "" : " disabled"}`).join("/");
  const shown = els.map((el) => `${el.paused ? "paused" : "playing"}${el.muted ? ", muted" : ""}${el.volume < 1 ? `, volume ${el.volume}` : ""}${el.sinkId ? ", to a picked speaker" : ""}`);
  return `their sound ${shown.length ? shown.join(" / ") : "has no player"} (track ${tracks || "none"}); audio engines ${engines()}`;
}
export function resumeAudio() {
  for (const ctx of contexts) if (ctx.state === "suspended") void ctx.resume().catch(() => {});
}
for (const kind of ["pointerdown", "keydown"]) window.addEventListener(kind, resumeAudio, true);

/** Speaking detection: calls `on(true/false)` as the level crosses a threshold. */
export function speakingMeter(stream: MediaStream, on: (speaking: boolean) => void): () => void {
  if (!stream.getAudioTracks().length) return () => {};
  const ctx = new AudioContext();
  contexts.add(ctx);
  if (ctx.state !== "running") {
    log(`audio engine ${ctx.state}; resuming`);
    void ctx.resume().catch(() => {});
  }
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const data = new Float32Array(analyser.fftSize);
  let speaking = false;
  const timer = window.setInterval(() => {
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const v of data) sum += v * v;
    const now = Math.sqrt(sum / data.length) > 0.02;
    if (now !== speaking) { speaking = now; on(now); }
  }, 150);
  return () => { window.clearInterval(timer); contexts.delete(ctx); void ctx.close(); };
}

/**
 * Our own speaking during a call, from the microphone level the connection reports for what it
 * sends: WebKit stops feeding an audio engine from the microphone once a call sends it (the ring
 * on our tile stood still, and so did "speaking" for everyone else).
 */
export function sentMeter(pc: RTCPeerConnection, on: (speaking: boolean) => void): () => void {
  let speaking = false;
  let quiet = 0;
  // In the log once, to tune the thresholds: how loud it got in the first 20 seconds.
  let loudest = 0;
  const started = Date.now();
  const timer = window.setInterval(async () => {
    const report = await pc.getStats().catch(() => null);
    let level = 0;
    report?.forEach((r) => {
      if (r.type === "media-source" && (r.kind ?? r.mediaType) === "audio" && typeof r.audioLevel === "number") level = Math.max(level, r.audioLevel);
    });
    if (started && Date.now() - started < 20_000) loudest = Math.max(loudest, level);
    else if (loudest >= 0) { log(`speaking meter: loudest sent level in 20 s ${loudest.toFixed(3)} (speaking above 0.03)`); loudest = -1; }
    // On at once; off after a short quiet spell, so the ring doesn't flicker between words.
    if (level > 0.03) { quiet = 0; if (!speaking) { speaking = true; on(true); } }
    else if (speaking && level < 0.015 && ++quiet >= 3) { speaking = false; on(false); }
  }, 200);
  return () => window.clearInterval(timer);
}


/** In the log, for "they can't hear me": which microphone, and whether the system muted it. */
export function watchMic(track: MediaStreamTrack) {
  log(`microphone: ${track.label || "unnamed"} (${track.readyState}${track.muted ? ", muted by the system" : ""})`);
  track.onmute = () => log(`microphone muted by the system: ${track.label}`);
  track.onunmute = () => log(`microphone back: ${track.label}`);
  track.onended = () => log(`microphone stopped: ${track.label}`);
}

/**
 * The camera picked now, or else the saved one (found by name if its id changed), at the quality
 * for a call just starting (videoQuality.ts); null: none.
 */
export async function openCamera(cameraId?: string | null, effect = false): Promise<MediaStream | null> {
  const { cameraId: saved, deviceLabels } = currentSettings();
  const id = cameraId ?? saved;
  const level = cameraLevel({ videos: 0, audios: 0, speaking: false, effect });
  try {
    let stream = await navigator.mediaDevices.getUserMedia({ video: cameraConstraints(level, id ? { ideal: id } : undefined) });
    const want = deviceLabels.videoinput;
    if (!cameraId && saved && want && stream.getVideoTracks()[0]?.label !== want) {
      const match = (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === "videoinput" && d.label === want);
      if (match) {
        log(`camera opened again: the saved one (${want}) had another id`);
        stream.getTracks().forEach((t) => t.stop());
        stream = await navigator.mediaDevices.getUserMedia({ video: cameraConstraints(level, { exact: match.deviceId }) });
      }
    }
    openedAt(stream.getVideoTracks()[0], level);
    return stream;
  } catch (e) {
    log(`no camera: ${String(e)}`);
    return null;
  }
}

/** Microphone and camera, opened side by side; `effects`: with the camera background. */
export async function openMedia(video: boolean, micId?: string | null, cameraId?: string | null, effects = true): Promise<MediaStream> {
  const [mic, cam] = await Promise.all([
    micId ? navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: micId } } }) : openMic(),
    // No camera: audio only.
    video ? openCamera(cameraId, effects && currentEffect() !== "none") : null,
  ]);
  for (const t of cam?.getVideoTracks() ?? []) mic.addTrack(effects ? await processCamera(t) : t);
  const raw = mic.getAudioTracks()[0];
  const cleaned = raw && effects ? await processMic(raw, currentNoise(), log) : raw;
  if (raw && cleaned !== raw) { mic.removeTrack(raw); mic.addTrack(cleaned!); }
  return mic;
}

/** In the log, for "I can't hear them": where their sound goes. */
export async function logSpeaker() {
  // macOS: call sound follows the Mac's output (see SpeakerPicker).
  const id = isMac ? null : currentSettings().speakerId;
  const devices = id ? await navigator.mediaDevices.enumerateDevices().catch(() => []) : [];
  log(`speaker: ${id ? devices.find((d) => d.kind === "audiooutput" && d.deviceId === id)?.label ?? "the one picked (not listed now)" : isMac ? "the Mac's sound output" : "system default"}`);
}

export interface SoundStats { sent: number; received: number; outLevel?: number; inLevel?: number }

/**
 * In the log, for "I can't hear them" / "they can't hear me": a few seconds after connecting,
 * how much sound went each way, and how loud (0–1) it was.
 */
export function soundCheck(pc: RTCPeerConnection, describe: (s: SoundStats) => string) {
  window.setTimeout(async () => {
    if (pc.connectionState === "closed") return;
    const report = await pc.getStats().catch(() => null);
    if (!report) return;
    const s: SoundStats = { sent: 0, received: 0 };
    report.forEach((r) => {
      if ((r.kind ?? r.mediaType) !== "audio") return;
      if (r.type === "outbound-rtp") s.sent += r.bytesSent ?? 0;
      if (r.type === "inbound-rtp") { s.received += r.bytesReceived ?? 0; if (typeof r.audioLevel === "number") s.inLevel = r.audioLevel; }
      if (r.type === "media-source" && typeof r.audioLevel === "number") s.outLevel = r.audioLevel;
    });
    log(describe(s));
  }, 6000);
}

export const kb = (bytes: number) => `${Math.round(bytes / 1024)} kB`;
export const level = (l?: number) => (l === undefined ? "" : `, level ${l.toFixed(2)}`);

/** Resolves when `pc` is connected, fails or `ms` have passed. */
export function connected(pc: RTCPeerConnection | undefined, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (!pc || pc.connectionState === "connected") return resolve();
    const timer = window.setTimeout(done, ms);
    function done() { window.clearTimeout(timer); pc!.removeEventListener("connectionstatechange", check); resolve(); }
    function check() { if (pc!.connectionState !== "connecting" && pc!.connectionState !== "new") done(); }
    pc.addEventListener("connectionstatechange", check);
  });
}
