// Other people's voices evened out in Talk calls (Settings → Audio & video): someone louder than
// the rest is turned down, each person on their own; quiet voices stay as they are.
//
// Done with each person's own player volume, measured from their sound: the sound itself keeps
// playing the way WebKit plays call audio. (It used to be played through Web Audio, turned up or
// down there. That sound bypassed the Mac's echo cancellation: on speakers the loudest voice came
// back into the microphone, and macOS then turned all those voices down together.)
import { useEffect, useState, type RefObject } from "react";
import { currentSettings, onSettingsChanged } from "./settings";

/** Speech is brought down to about this RMS (about -20 dBFS, where calls usually sit). */
const TARGET = 0.1;
/** Quieter than this (about -46 dBFS) counts as a pause: the volume holds. */
const GATE = 0.005;
/** A loud speaker is turned down at most to this. */
const MIN_VOLUME = 0.25;
const EVERY_MS = 50;
/** How fast someone's speech level follows: up quickly (a loud start), down slowly (seconds). */
const RISE = 0.35;
const FALL = 0.02;

export const levelIncoming = (): boolean => currentSettings().levelIncoming !== false;

let shared: AudioContext | null = null;

function engine(): AudioContext {
  if (!shared) {
    shared = new AudioContext();
    const ctx = shared;
    // WebKit may start it paused on a page nobody has clicked yet; meanwhile nobody is turned down.
    const resume = () => { if (ctx.state === "suspended") void ctx.resume().catch(() => {}); };
    for (const kind of ["pointerdown", "keydown"]) window.addEventListener(kind, resume, true);
    resume();
  }
  return shared;
}

/** The volume for someone whose speech is at `speech` RMS: down when louder than the target, never up. */
export function volumeFor(speech: number): number {
  return Math.min(1, Math.max(MIN_VOLUME, TARGET / Math.max(speech, 1e-4)));
}

/** Turns `ref`'s player down while `stream` is louder than the others should be (setting on). */
export function useLevelledVolume(ref: RefObject<HTMLMediaElement | null>, stream: MediaStream | undefined) {
  const [on, setOn] = useState(levelIncoming());
  useEffect(() => onSettingsChanged((s) => setOn(s.levelIncoming !== false)), []);
  const trackId = stream?.getAudioTracks()[0]?.id;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.volume = 1;
    if (!on || !stream || !trackId) return;
    let source: MediaStreamAudioSourceNode;
    let analyser: AnalyserNode;
    try {
      const ctx = engine();
      source = ctx.createMediaStreamSource(stream);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      // Measured only: the analyser goes nowhere, so nothing plays twice.
      source.connect(analyser);
    } catch {
      return;
    }
    const samples = new Float32Array(analyser.fftSize);
    let speech = TARGET;
    let volume = 1;
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const s of samples) sum += s * s;
      const rms = Math.sqrt(sum / samples.length);
      if (rms > GATE) speech += (rms - speech) * (rms > speech ? RISE : FALL);
      // Glides there over a few steps: no jumps in loudness.
      volume += (volumeFor(speech) - volume) * 0.4;
      el.volume = Math.min(1, Math.max(0, volume));
    }, EVERY_MS);
    return () => {
      window.clearInterval(timer);
      source.disconnect();
      el.volume = 1;
    };
  }, [ref, stream, trackId, on]);
}
