import { RnnoiseWorkletNode, loadRnnoise } from "@sapphi-red/web-noise-suppressor";
import rnnoiseWorklet from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";
import rnnoiseWasm from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasm from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";
import deepFilterWasm from "../models/deepfilternet3.wasm?url";
import deepFilterWorklet from "./deepFilterWorklet.js?url";
import levelWorklet from "./levelWorklet.js?url";
import { currentSettings, onSettingsChanged, updateSettings } from "./settings";

// Noise suppression for the microphone in calls, on this computer: the microphone goes through
// an audio worklet and only the cleaned sound is sent. Standard is RNNoise (light; steady noise
// such as fans and hum), High is DeepFilterNet 3 (keyboards, voices in the room, the street;
// about 4% of a CPU core). Like the camera background: the processed track remembers the
// microphone behind it, and stopping it stops both. The same audio engine boosts a soft
// microphone (Microphone boost, before the model, so it hears the voice too).

/**
 * High takes noise down by at most this much (dB). Unlimited (100) also ate the soft parts of the
 * voice: speech came out quiet and choppy. 20 dB still makes a fan or keyboard hard to hear.
 */
const HIGH_ATTEN_DB = 20;

export type NoiseSuppression = "off" | "standard" | "high";
/** The levels on offer. High is switched off for now (quieter and choppier than Standard in tests,
 * and typing still came through); its code and model stay for tuning later. */
export const NOISE_LEVELS: NoiseSuppression[] = ["off", "standard"];

/** A saved level as offered now: who had High gets Standard. */
export const offeredNoise = (level: NoiseSuppression | undefined): NoiseSuppression =>
  NOISE_LEVELS.includes(level ?? "off") ? level ?? "off" : "standard";
export const currentNoise = (): NoiseSuppression => offeredNoise(currentSettings().noiseSuppression);

/** Microphone boost, percent: 100 = as the microphone gives it. */
export const MIC_GAIN = { min: 50, max: 800, step: 10 } as const;
/** Your voice evened out to the same loudness (levelWorklet.js); on unless switched off. */
export const currentLeveling = (): boolean => currentSettings().micLevel !== false;

/** The boost as a factor. */
export const currentGain = (): number => Math.min(MIC_GAIN.max, Math.max(MIC_GAIN.min, currentSettings().micGain ?? 100)) / 100;

const binaries: Partial<Record<NoiseSuppression, Promise<ArrayBuffer>>> = {};

/** The level's WebAssembly, fetched once (from the app itself, nothing from the internet). */
function binary(level: "standard" | "high"): Promise<ArrayBuffer> {
  const loaded = binaries[level] ??= level === "high"
    ? fetch(deepFilterWasm).then((r) => r.arrayBuffer())
    : loadRnnoise({ url: rnnoiseWasm, simdUrl: rnnoiseSimdWasm });
  loaded.catch(() => { delete binaries[level]; });
  return loaded;
}

/** Loads the chosen level's model ahead of a call, so the microphone starts without a wait. */
export function warmUpNoise() {
  const level = currentNoise();
  if (level !== "off") void binary(level).catch(() => {});
}

// WebKit starts an audio engine paused on a page nobody has clicked yet (the call's own page):
// the cleaned microphone is silent until then. Resumed on the first click or key ("Join now").
const engines = new Set<AudioContext>();
const resume = () => engines.forEach((ctx) => { if (ctx.state === "suspended") void ctx.resume().catch(() => {}); });
for (const kind of ["pointerdown", "keydown"]) window.addEventListener(kind, resume, true);
/** Wakes the microphone's audio engines (after the screen picker, which can pause them). */
export const resumeMicEngines = resume;

interface Pipeline {
  raw: MediaStreamTrack;
  level: NoiseSuppression;
  leveling: boolean;
  gain: GainNode;
  stop: () => void;
}

const pipelines = new WeakMap<MediaStreamTrack, Pipeline>();
/** Running pipelines: a new boost applies to them at once. */
const running = new Set<Pipeline>();
/** The current boost to every running pipeline. */
export function applyGain() {
  const gain = currentGain();
  running.forEach((p) => { p.gain.gain.value = gain; });
}
onSettingsChanged(applyGain);

/** Does the microphone need the audio engine at this level and the current boost? */
const needsEngine = (level: NoiseSuppression) => level !== "off" || currentGain() !== 1 || currentLeveling();

/** The microphone behind a track that may be cleaned. */
export const rawMic = (track: MediaStreamTrack): MediaStreamTrack => pipelines.get(track)?.raw ?? track;

/**
 * The microphone track to send for `raw` at `level`; the raw track itself when off, or when the
 * suppression can't run here (`onError` says why). `onError` also hears of a model that stops.
 */
export async function processMic(raw: MediaStreamTrack, level = currentNoise(), onError?: (why: string) => void): Promise<MediaStreamTrack> {
  if (!needsEngine(level)) return raw;
  let ctx: AudioContext | undefined;
  try {
    // Both models work on 48 kHz. High runs its model inside the audio callback: a bigger buffer
    // gives a slow moment room instead of a stutter (some 20 ms more delay).
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: level === "high" ? "playback" : "interactive" });
    if (ctx.sampleRate !== 48000) throw new Error(`the audio engine runs at ${ctx.sampleRate} Hz`);
    const leveling = currentLeveling();
    let node: AudioWorkletNode | null = null;
    if (level !== "off") {
      const [wasmBinary] = await Promise.all([binary(level), ctx.audioWorklet.addModule(level === "high" ? deepFilterWorklet : rnnoiseWorklet)]);
      node = level === "high"
        ? new AudioWorkletNode(ctx, "trix-deepfilter", { processorOptions: { wasmBinary, attenLim: HIGH_ATTEN_DB }, outputChannelCount: [1] })
        : new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary });
      node.port.onmessage = (e) => { if (e.data?.error) onError?.(`noise suppression stopped: ${e.data.error}`); };
    }
    // One channel in and out (a stereo microphone is mixed down first), with the boost.
    const gain = ctx.createGain();
    gain.channelCount = 1;
    gain.channelCountMode = "explicit";
    gain.gain.value = currentGain();
    const source = ctx.createMediaStreamSource(new MediaStream([raw]));
    const out = ctx.createMediaStreamDestination();
    out.channelCount = 1;
    out.channelCountMode = "explicit";
    // A boosted voice may not clip: a limiter just below full scale.
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;
    // The boost, noise suppression, evening out, the limiter.
    let chain: AudioNode = source.connect(gain);
    if (node) chain = chain.connect(node);
    if (leveling) {
      await ctx.audioWorklet.addModule(levelWorklet);
      chain = chain.connect(new AudioWorkletNode(ctx, "trix-level", { outputChannelCount: [1] }));
    }
    chain.connect(limiter).connect(out);
    engines.add(ctx);
    if (ctx.state !== "running") void ctx.resume().catch(() => {});
    // Paused by the system later on (the screen picker, another app taking the audio): the
    // cleaned microphone would go silent for the others, so it's started again at once.
    const live = ctx;
    live.onstatechange = () => {
      if (live.state === "running" || live.state === "closed") return;
      onError?.(`microphone audio engine ${live.state}; resuming`);
      void live.resume().catch(() => {});
    };
    const track = out.stream.getAudioTracks()[0]!;
    const engine = ctx;
    const nativeStop = track.stop.bind(track);
    const pipeline: Pipeline = {
      raw, level, leveling, gain,
      stop: () => {
        source.disconnect();
        node?.port.postMessage("free");
        running.delete(pipeline);
        engines.delete(engine);
        void engine.close().catch(() => {});
        nativeStop();
      },
    };
    // Stopping the cleaned track (hang up, leave) also releases the microphone.
    track.stop = () => { pipeline.stop(); raw.stop(); };
    pipelines.set(track, pipeline);
    running.add(pipeline);
    return track;
  } catch (e) {
    void ctx?.close().catch(() => {});
    onError?.(`noise suppression unavailable: ${String(e)}`);
    return raw;
  }
}

/**
 * Switches the microphone in `stream` to `level` (and saves it as the setting): swaps the track
 * in the stream and in every connection sending it. Returns whether it changed. Also called after
 * the boost changes: it starts or ends the audio engine when the boost alone needs it.
 */
export async function switchNoise(stream: MediaStream | undefined, connections: (RTCPeerConnection | undefined)[], level: NoiseSuppression, onError?: (why: string) => void): Promise<boolean> {
  if (currentNoise() !== level) updateSettings({ noiseSuppression: level });
  const current = stream?.getAudioTracks()[0];
  if (!stream || !current) return false;
  const pipeline = pipelines.get(current);
  if (pipeline ? pipeline.level === level && pipeline.leveling === currentLeveling() && needsEngine(level) : !needsEngine(level)) return false;
  const next = await processMic(pipeline?.raw ?? current, level, onError);
  if (next === current) return false;
  next.enabled = current.enabled;
  for (const pc of connections) {
    for (const sender of pc?.getSenders() ?? []) if (sender.track === current) await sender.replaceTrack(next).catch(() => {});
  }
  stream.removeTrack(current);
  stream.addTrack(next);
  // Ends the old pipeline but keeps the microphone itself running.
  pipeline?.stop();
  return true;
}
