import { useEffect, useRef, useState } from "react";
import { canPickSpeaker, SpeakerPicker } from "./SpeakerPicker";
import { t } from "./i18n";
import type { Settings } from "./settings";
import { startMeter } from "./voice";
import { BackgroundPicker } from "./BackgroundPicker";
import { Group, Row, Toggle } from "./SettingsRows";
import { processCamera, switchEffect } from "./cameraEffects";
import { CAMERA_QUALITIES, INCOMING_VIDEO, type CameraQuality, type IncomingVideo } from "./videoQuality";
import { applyGain, MIC_GAIN, NOISE_LEVELS, offeredNoise, processMic, type NoiseSuppression } from "./noiseSuppression";
import { playCallCue } from "./ringtone";
import { drawPointer, POINTER_STYLES, PointerState, type PointerStyle } from "./pointer";

type Section = { settings: Settings; set: (patch: Partial<Settings>) => void };

/** Settings → Audio & video: pick microphone, speaker and camera, and test them. */
export function AudioVideoSettings({ settings, set }: Section) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Device names only show once access is granted. Asking starts up the audio system
  // (a brief freeze on macOS), so it only happens on request: a test or "Show device names".
  const refresh = async (ask: boolean, camera = false) => {
    try {
      if (ask) (await navigator.mediaDevices.getUserMedia({ audio: true, video: camera }).catch(() => navigator.mediaDevices.getUserMedia({ audio: true }))).getTracks().forEach((track) => track.stop());
      setDevices(await navigator.mediaDevices.enumerateDevices());
      setError(null);
    } catch (e) {
      setError(t("av.noAccess", { error: String(e) }));
      setDevices(await navigator.mediaDevices.enumerateDevices().catch(() => []));
    }
  };
  useEffect(() => {
    // List what's known at once; get the real names a moment later, after the tab has drawn.
    void refresh(false).then(() => window.setTimeout(() => void refresh(true), 300));
    const onChange = () => void refresh(false);
    navigator.mediaDevices.addEventListener("devicechange", onChange);
    return () => navigator.mediaDevices.removeEventListener("devicechange", onChange);
  }, []);

  // Before access, WebKit lists one nameless placeholder per kind instead of the real devices.
  const unnamed = devices.some((d) => (d.kind === "audioinput" || d.kind === "videoinput") && !d.label);
  const of = (kind: MediaDeviceKind) => devices.filter((d) => d.kind === kind && d.deviceId !== "default" && d.deviceId !== "communications");

  // The saved device, also when its id changed since (matched by name).
  const resolve = (kind: MediaDeviceKind, id: string | null) => {
    if (!id || of(kind).some((d) => d.deviceId === id)) return id;
    return of(kind).find((d) => d.label && d.label === settings.deviceLabels[kind])?.deviceId ?? id;
  };
  const pick = (kind: MediaDeviceKind, field: "micId" | "speakerId" | "cameraId") => (id: string | null) => {
    const label = devices.find((d) => d.deviceId === id)?.label;
    set({ [field]: id, deviceLabels: { ...settings.deviceLabels, [kind]: label ?? "" } });
  };
  // Before access WebKit lists nameless placeholders (with an empty id, the same as "System
  // default"), and cameras stay nameless until the camera itself was asked for. So: asked for the
  // moment the list is clicked (or "Show all devices…" picked), and the saved device shows by its
  // remembered name meanwhile.
  const asking = useRef(false);
  const askFor = async (kind: MediaDeviceKind) => {
    if (asking.current || !of(kind).some((d) => !d.label)) return;
    asking.current = true;
    try {
      (await navigator.mediaDevices.getUserMedia(kind === "videoinput" ? { video: true } : { audio: true })).getTracks().forEach((track) => track.stop());
      setDevices(await navigator.mediaDevices.enumerateDevices());
      setError(null);
    } catch (e) {
      setError(t("av.noAccess", { error: String(e) }));
    } finally {
      asking.current = false;
    }
  };
  const ASK = "\u0000ask";
  const picker = (kind: MediaDeviceKind, value: string | null, onPick: (id: string | null) => void) => {
    const named = of(kind).filter((d) => d.label && d.deviceId);
    const shown = resolve(kind, value);
    const remembered = shown && !named.some((d) => d.deviceId === shown) ? settings.deviceLabels[kind] : undefined;
    return (
      <select value={remembered || named.some((d) => d.deviceId === shown) ? shown ?? "" : ""}
        onMouseDown={() => void askFor(kind)} onFocus={() => void askFor(kind)}
        onChange={(e) => (e.target.value === ASK ? void askFor(kind) : onPick(e.target.value || null))}>
        <option value="">{t("av.systemDefault")}</option>
        {remembered && <option value={shown!}>{remembered}</option>}
        {named.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label}</option>)}
        {named.length < of(kind).length && <option value={ASK}>{t("av.showAll")}</option>}
      </select>
    );
  };

  return (
    <>
      {unnamed && (
        <p className="hint av-names">{t("av.namesHidden")} <button className="link" onClick={() => void refresh(true, true)}>{t("av.showNames")}</button></p>
      )}
      <Group title={t("av.microphone")}>
        <Row label={t("av.device")}>{picker("audioinput", settings.micId, pick("audioinput", "micId"))}</Row>
        <Row label={t("av.testMicLabel")}><MicTest deviceId={resolve("audioinput", settings.micId)} noise={offeredNoise(settings.noiseSuppression)} gain={settings.micGain ?? 100} leveling={settings.micLevel !== false} onStarted={() => unnamed && void refresh(false)} /></Row>
        <Row label={t("av.noise")} hint={t("av.noiseHint")}>
          <select value={offeredNoise(settings.noiseSuppression)} onChange={(e) => set({ noiseSuppression: e.target.value as NoiseSuppression })}>
            {NOISE_LEVELS.map((l) => <option key={l} value={l}>{t(`av.noise.${l}`)}</option>)}
          </select>
        </Row>
        <Row label={t("av.boost")} hint={t("av.boostHint")}>
          <span className="mic-boost">
            <input type="range" min={MIC_GAIN.min} max={MIC_GAIN.max} step={MIC_GAIN.step} value={settings.micGain ?? 100} aria-label={t("av.boost")}
              onChange={(e) => set({ micGain: Number(e.target.value) })} onDoubleClick={() => set({ micGain: 100 })} />
            <span className="mic-boost-value">{settings.micGain ?? 100}%</span>
          </span>
        </Row>
        <Toggle label={t("av.level.label")} hint={t("av.levelHint")} checked={settings.micLevel !== false} onChange={(micLevel) => set({ micLevel })} />
        <Row label={t("av.noiseTestLabel")}>
          <NoiseTest deviceId={resolve("audioinput", settings.micId)} level={settings.noiseSuppression} speakerId={canPickSpeaker ? settings.speakerId : null} />
        </Row>
      </Group>
      <Group title={t("av.speaker")}>
        <Row label={t("av.device")}>{canPickSpeaker ? picker("audiooutput", settings.speakerId, pick("audiooutput", "speakerId")) : <SpeakerPicker />}</Row>
        <Toggle label={t("av.levelIncoming")} hint={t("av.levelIncomingHint")} checked={settings.levelIncoming !== false} onChange={(levelIncoming) => set({ levelIncoming })} />
        <Toggle label={t("av.callCues")} hint={t("av.callCuesHint")} checked={settings.callCues !== false} onChange={(callCues) => { set({ callCues }); if (callCues) playCallCue("join"); }} />
        <Row label={t("av.testSpeakerLabel")}><SpeakerTest deviceId={canPickSpeaker ? settings.speakerId : null} /></Row>
      </Group>
      <Group title={t("av.camera")}>
        <Row label={t("av.device")}>{picker("videoinput", settings.cameraId, pick("videoinput", "cameraId"))}</Row>
        <Row label={t("av.testCameraLabel")}>
          <CameraTest deviceId={resolve("videoinput", settings.cameraId)} effect={settings.cameraEffect} onStarted={() => unnamed && void refresh(false)} />
        </Row>
        <Row label={t("av.quality")} hint={t(settings.cameraQuality === "auto" ? "av.qualityAutoHint" : "av.qualityHint")}>
          <select value={settings.cameraQuality} onChange={(e) => set({ cameraQuality: e.target.value as CameraQuality })}>
            {CAMERA_QUALITIES.map((q) => <option key={q} value={q}>{t(`av.quality.${q}`)}</option>)}
          </select>
        </Row>
        <Toggle label={t("av.simulcast")} hint={t("av.simulcastHint")} checked={settings.sendSimulcast !== false} onChange={(sendSimulcast) => set({ sendSimulcast })} />
      </Group>
      <Group title={t("av.othersGroup")}>
        <Row label={t("av.incoming")} hint={t("av.incomingHint")}>
          <select value={settings.incomingVideo ?? "auto"} onChange={(e) => set({ incomingVideo: e.target.value as IncomingVideo })}>
            {INCOMING_VIDEO.map((v) => <option key={v} value={v}>{t(`av.incoming.${v}`)}</option>)}
          </select>
        </Row>
      </Group>
      <Group title={t("pointer.group")}>
        <Row label={t("pointer.style")} hint={t("pointer.styleHint")}>
          <select value={settings.sharePointer ?? "off"} onChange={(e) => set({ sharePointer: e.target.value as PointerStyle })}>
            {POINTER_STYLES.map((p) => <option key={p} value={p}>{t(`pointer.${p}`)}</option>)}
          </select>
        </Row>
        {settings.sharePointer !== "off" && (
          <>
            <Row label={t("pointer.size")}>
              <input type="range" min={1} max={4} step={1} value={settings.sharePointerSize ?? 2} onChange={(e) => set({ sharePointerSize: Number(e.target.value) })} aria-label={t("pointer.size")} />
            </Row>
            <Row hint={t("pointer.tryHint")} wide>
              <PointerPreview style={settings.sharePointer} size={settings.sharePointerSize ?? 2} />
            </Row>
          </>
        )}
      </Group>
      <Group title={t("bg.title")}>
        <Row hint={t("bg.settingsHint")} wide>
          <BackgroundPicker value={settings.cameraEffect} onPick={(cameraEffect) => set({ cameraEffect })} />
        </Row>
      </Group>
      {error && <p className="error">{error}</p>}
      <p className="hint">{t("av.hint")}</p>
    </>
  );
}

/** Try the big pointer: it follows the mouse over this box, clicks included. */
function PointerPreview({ style, size }: { style: PointerStyle; size: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const state = useRef(new PointerState());
  const at = useRef<[number, number] | null>(null);
  const down = useRef(false);
  useEffect(() => {
    let frame = 0;
    const render = () => {
      const c = canvas.current;
      const ctx = c?.getContext("2d");
      if (c && ctx) {
        const scale = window.devicePixelRatio || 1;
        const { width, height } = c.getBoundingClientRect();
        if (c.width !== Math.round(width * scale)) { c.width = Math.round(width * scale); c.height = Math.round(height * scale); }
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        ctx.clearRect(0, 0, width, height);
        const now = performance.now();
        if (at.current) {
          state.current.move(at.current[0], at.current[1], down.current, now);
          drawPointer(ctx, style, size, at.current[0], at.current[1], state.current, now);
        }
      }
      frame = requestAnimationFrame(render);
    };
    frame = requestAnimationFrame(render);
    return () => cancelAnimationFrame(frame);
  }, [style, size]);
  const place = (e: React.PointerEvent) => { const r = e.currentTarget.getBoundingClientRect(); at.current = [e.clientX - r.left, e.clientY - r.top]; };
  return (
    <canvas ref={canvas} className="pointer-preview"
      onPointerMove={place} onPointerLeave={() => (at.current = null)}
      onPointerDown={(e) => { place(e); down.current = true; }} onPointerUp={() => (down.current = false)} />
  );
}

/** The level others get: after noise suppression and the boost, as sent in a call. */
function MicTest({ deviceId, noise, gain, leveling, onStarted }: { deviceId: string | null; noise: NoiseSuppression; gain: number; leveling: boolean; onStarted: () => void }) {
  const [level, setLevel] = useState<number | null>(null);
  const stop = useRef<(() => void) | null>(null);
  const end = () => { stop.current?.(); stop.current = null; setLevel(null); };
  const begin = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
      const sent = await processMic(stream.getAudioTracks()[0]!, noise);
      const meter = startMeter(new MediaStream([sent]), setLevel);
      stop.current = () => { meter(); sent.stop(); stream.getTracks().forEach((track) => track.stop()); };
      onStarted(); // access is granted now, so the device names can be read
    } catch {
      setLevel(null);
    }
  };
  // Another device or noise level: the running test starts again with it.
  useEffect(() => {
    if (!stop.current) return;
    end();
    void begin();
  }, [deviceId, noise, leveling]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => end, []);
  // A new boost applies to the running test at once (Settings saves without telling the pages).
  useEffect(() => applyGain(), [gain]);
  return (
    <div className="av-test">
      <button className="btn small" onClick={() => (level === null ? void begin() : end())}>{level === null ? t("av.testMic") : t("av.stopTest")}</button>
      {level !== null && (
        <span className="vu big" aria-label={t("av.level")}>
          {Array.from({ length: 20 }, (_, i) => <span key={i} className={level * 20 > i ? "on" : ""} />)}
        </span>
      )}
      {level !== null && <span className="hint">{t("av.speakNow")}</span>}
    </div>
  );
}

/** Records a few seconds through the chosen noise suppression and plays it back: what others hear. */
function NoiseTest({ deviceId, level, speakerId }: { deviceId: string | null; level: NoiseSuppression; speakerId: string | null }) {
  const [phase, setPhase] = useState<"idle" | "recording" | "playing">("idle");
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
      const track = await processMic(stream.getAudioTracks()[0]!, level, setError);
      const recorder = new MediaRecorder(new MediaStream([track]));
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => chunks.push(e.data);
      recorder.onstop = async () => {
        track.stop();
        const url = URL.createObjectURL(new Blob(chunks, { type: recorder.mimeType }));
        const audio = new Audio(url) as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
        if (speakerId && audio.setSinkId) await audio.setSinkId(speakerId).catch(() => {});
        audio.onended = audio.onerror = () => { URL.revokeObjectURL(url); setPhase("idle"); };
        setPhase("playing");
        await audio.play().catch(() => setPhase("idle"));
      };
      recorder.start();
      setPhase("recording");
      window.setTimeout(() => recorder.stop(), 5000);
    } catch (e) {
      setError(String(e));
      setPhase("idle");
    }
  };
  return (
    <div className="av-test">
      <button className="btn small" disabled={phase !== "idle"} onClick={() => void run()}>{t("av.noiseTest")}</button>
      {phase !== "idle" && <span className="hint">{t(phase === "recording" ? "av.noiseRecording" : "av.noisePlaying")}</span>}
      {error && <span className="error">{error}</span>}
    </div>
  );
}

function SpeakerTest({ deviceId }: { deviceId: string | null }) {
  // A short two-tone chime, made on the fly so there's no sound file to ship.
  const play = async () => {
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    for (const [freq, at] of [[660, 0], [880, 0.18]] as const) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.25, ctx.currentTime + at);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + at + 0.35);
      osc.connect(gain).connect(dest);
      osc.start(ctx.currentTime + at);
      osc.stop(ctx.currentTime + at + 0.4);
    }
    const audio = new Audio();
    audio.srcObject = dest.stream;
    const sink = audio as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
    if (deviceId && sink.setSinkId) await sink.setSinkId(deviceId).catch(() => {});
    await audio.play().catch(() => {});
    window.setTimeout(() => { audio.pause(); void ctx.close(); }, 900);
  };
  return <div className="av-test"><button className="btn small" onClick={() => void play()}>{t("av.testSpeaker")}</button></div>;
}

function CameraTest({ deviceId, effect, onStarted }: { deviceId: string | null; effect: string; onStarted: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [on, setOn] = useState(false);
  const stream = useRef<MediaStream | null>(null);
  const show = () => requestAnimationFrame(() => { if (video.current) video.current.srcObject = stream.current && new MediaStream(stream.current.getTracks()); });
  const stop = () => { stream.current?.getTracks().forEach((track) => track.stop()); stream.current = null; setOn(false); };
  const start = async () => {
    try {
      const cam = await navigator.mediaDevices.getUserMedia({ video: deviceId ? { deviceId: { exact: deviceId } } : true });
      // The preview shows the chosen background, as others will see it.
      stream.current = new MediaStream([await processCamera(cam.getVideoTracks()[0]!, effect)]);
      setOn(true);
      onStarted();
      show();
    } catch {
      stop();
    }
  };
  useEffect(() => stop, [deviceId]);
  useEffect(() => {
    if (stream.current) void switchEffect(stream.current, [], effect).then(show);
  }, [effect]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="av-test">
      <button className="btn small" onClick={() => (on ? stop() : void start())}>{on ? t("av.stopTest") : t("av.testCamera")}</button>
      {on && <video ref={video} className="camera-preview" autoPlay muted playsInline />}
    </div>
  );
}
