// Other people's voices evened out in Talk calls (Settings → Audio & video): each person's sound
// goes through the same automatic level as your own microphone (levelWorklet.js) before it plays,
// so a quiet and a loud speaker come out about equally loud. One audio engine for the page.
import { useEffect, useState } from "react";
import levelWorklet from "./levelWorklet.js?url";
import { currentSettings, onSettingsChanged } from "./settings";

/** Someone quiet is turned up at most this much (more would bring up their room too). */
const MAX_GAIN = 4;

export const levelIncoming = (): boolean => currentSettings().levelIncoming !== false;

let shared: Promise<AudioContext> | null = null;

function engine(): Promise<AudioContext> {
  shared ??= (async () => {
    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule(levelWorklet);
    // WebKit may start it paused on a page nobody has clicked yet; meanwhile the plain sound plays.
    const resume = () => { if (ctx.state === "suspended") void ctx.resume().catch(() => {}); };
    for (const kind of ["pointerdown", "keydown"]) window.addEventListener(kind, resume, true);
    resume();
    return ctx;
  })();
  shared.catch(() => { shared = null; });
  return shared;
}

/**
 * `stream` evened out, or null while it can't be (setting off, no sound in it yet, the engine not
 * running): then the stream itself should play.
 */
export function useLevelled(stream: MediaStream | undefined): MediaStream | null {
  const [out, setOut] = useState<MediaStream | null>(null);
  const [on, setOn] = useState(levelIncoming());
  useEffect(() => onSettingsChanged((s) => setOn(s.levelIncoming !== false)), []);
  const trackId = stream?.getAudioTracks()[0]?.id;
  useEffect(() => {
    setOut(null);
    if (!on || !stream || !trackId) return;
    let cancelled = false;
    let stop = () => {};
    void engine().then((ctx) => {
      if (cancelled) return;
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, "trix-level", { processorOptions: { maxGain: MAX_GAIN }, outputChannelCount: [1] });
      const dest = ctx.createMediaStreamDestination();
      // Someone turned up who suddenly gets loud: no clipping before the level catches up.
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -3;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.1;
      source.connect(node).connect(limiter).connect(dest);
      const follow = () => { if (!cancelled) setOut(ctx.state === "running" ? dest.stream : null); };
      ctx.addEventListener("statechange", follow);
      follow();
      stop = () => {
        ctx.removeEventListener("statechange", follow);
        source.disconnect();
        node.disconnect();
        limiter.disconnect();
        dest.stream.getTracks().forEach((t) => t.stop());
      };
    }).catch(() => {});
    return () => { cancelled = true; stop(); };
  }, [stream, trackId, on]);
  return out;
}
