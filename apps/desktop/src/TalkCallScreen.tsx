import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { canPickSpeaker, SpeakerPicker } from "./SpeakerPicker";
import { BackgroundPicker } from "./BackgroundPicker";
import { rawCamera } from "./cameraEffects";
import { useRingtone } from "./CallScreen";
import { useDockedCardDrag } from "./callCard";
import { Avatar } from "./Avatar";
import { usePaneSize } from "./hooks";
import { backend } from "./backend";
import { dndActive } from "./dnd";
import { AddPersonIcon, CallIcon, CameraIcon, CameraOffIcon, EmojiIcon, ExpandIcon, GearIcon, HandIcon, LayoutIcon, MicIcon, MicOffIcon, PinIcon, RecordIcon, ShareScreenIcon, SparkleIcon, NewWindowIcon } from "./Icons";
import { dateLocale, t } from "./i18n";
import { currentSettings, onSettingsChanged, updateSettings } from "./settings";
import { callLog, registerPlayer } from "./callMedia";
import type { TalkCalls } from "./talkCallHost";
import type { TalkPeerView } from "./talkCalls";
import type { Conversation, Member } from "./types";
import { formatDuration } from "./voice";
import { CAMERA_QUALITIES, INCOMING_VIDEO, type CameraQuality, type IncomingVideo } from "./videoQuality";
import { currentNoise, MIC_GAIN, NOISE_LEVELS, offeredNoise, rawMic, type NoiseSuppression } from "./noiseSuppression";
import { ZoomView } from "./ZoomView";
import { useLevelledVolume } from "./incomingLevel";
import { ScreenDrawBar, ScreenDrawLayer } from "./ScreenDraw";
import { saveSnapshot } from "./snapshot";
import { COLORS, type DrawState } from "./drawing";
import { numberFor, phone, phoneKey, usePhoneEvents } from "./phone";

type Player = HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };

/** Plays `stream` in a media element: its sound unless muted, retried on the next click if blocked. */
function usePlayer(ref: React.RefObject<Player | null>, stream: MediaStream | undefined, muted: boolean, logAs?: MediaStream) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream ?? null;
    const speaker = currentSettings().speakerId;
    if (canPickSpeaker && !muted && speaker && el.setSinkId) void el.setSinkId(speaker).catch(() => {});
    if (!stream || muted) return;
    const unregister = registerPlayer(logAs ?? stream, el);
    // Sound that may not start on its own (no click on this page yet) plays on the next click.
    const play = () => void el.play().catch((e) => {
      // Aborted: this element got another stream or left the screen; not a block worth logging.
      if (e?.name !== "AbortError") callLog(`playback blocked (${String(e)}); retrying on the next click`);
      window.addEventListener("pointerdown", play, { once: true, capture: true });
    });
    play();
    // macOS: another speaker was picked (the system output); reconnect so the sound follows.
    const reattach = () => { el.srcObject = null; el.srcObject = stream; play(); };
    window.addEventListener("trix:audio-output", reattach);
    return () => { unregister(); window.removeEventListener("pointerdown", play, { capture: true }); window.removeEventListener("trix:audio-output", reattach); };
  }, [stream, muted]); // eslint-disable-line react-hooks/exhaustive-deps
  // A speaker picked during the call applies at once.
  useEffect(() => onSettingsChanged((st) => { const el = ref.current; if (canPickSpeaker && !muted && st.speakerId && el?.setSinkId) void el.setSinkId(st.speakerId).catch(() => {}); }), [muted]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** A picture: a camera (always muted, the sound is in Sound) or a shared screen (with its sound). */
function Video({ stream, muted = false, mirror, className }: { stream?: MediaStream; muted?: boolean; mirror?: boolean; className?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  usePlayer(ref, stream, muted);
  const whole = useWholeWhenNarrow(ref);
  return <video ref={ref} className={`${className ?? ""} ${mirror ? "mirror" : ""} ${whole ? "whole" : ""}`} autoPlay playsInline muted={muted} />;
}

/** Cropping to fill the tile stops when it would cut away more than this share of the picture. */
const MAX_CROP = 0.35;

/**
 * Whether a video should be shown whole (letterboxed) instead of filling its tile: a wide camera
 * in a tall, narrow tile would lose the sides, and with them a face that isn't in the middle.
 */
function useWholeWhenNarrow(ref: React.RefObject<HTMLVideoElement | null>) {
  const [whole, setWhole] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => {
      const { videoWidth: vw, videoHeight: vh, clientWidth: w, clientHeight: h } = el;
      if (!vw || !vh || !w || !h) return;
      const video = vw / vh, tile = w / h;
      setWhole(1 - Math.min(video, tile) / Math.max(video, tile) > MAX_CROP);
    };
    const observer = new ResizeObserver(check);
    observer.observe(el);
    el.addEventListener("resize", check);
    el.addEventListener("loadedmetadata", check);
    return () => { observer.disconnect(); el.removeEventListener("resize", check); el.removeEventListener("loadedmetadata", check); };
  }, [ref]);
  return whole;
}

/**
 * Someone's sound, in an audio element of its own, whatever their tile shows. It used to play in
 * their video element, hidden (display: none) without a camera: WebKit reported it playing but
 * nothing was heard (participants without video, e.g. voice-only callers).
 */
function Sound({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLAudioElement>(null);
  usePlayer(ref, stream, false);
  // Turned down while louder than the others, when that's on (incomingLevel.ts).
  useLevelledVolume(ref, stream);
  return <audio ref={ref} autoPlay />;
}

/** The speaker choice during a call (headphones plugged in halfway, …), and noise suppression. */
export function SpeakerButton({ onNoise }: { onNoise?: (level: NoiseSuppression) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="bg-anchor">
      <button className={`icon-btn ${open ? "on" : ""}`} title={t("av.speaker")} onClick={() => setOpen(!open)}><GearIcon /></button>
      {open && (
        <div className="menu speaker-menu" onMouseLeave={() => setOpen(false)}>
          <b>{t("av.speaker")}</b><SpeakerPicker />
          {onNoise && <><b>{t("av.noise")}</b><NoiseSelect onPick={onNoise} /></>}
          {onNoise && <><b>{t("av.boost")}</b><MicBoost onChange={() => onNoise(currentNoise())} /><MicLevelToggle onChange={() => onNoise(currentNoise())} /></>}
        </div>
      )}
    </span>
  );
}

/** The device a microphone or camera track comes from (behind noise suppression or a background effect, too). */
const inUse = (track?: MediaStreamTrack) => (track && (track.kind === "audio" ? rawMic(track) : rawCamera(track)).getSettings().deviceId) ?? null;

/** Microphone or camera list; a device picked is saved, so the next call starts with it. */
function DeviceSelect({ kind, devices, value, onPick }: {
  kind: "audioinput" | "videoinput"; devices: MediaDeviceInfo[]; value: string | null; onPick: (id: string | null) => void;
}) {
  return (
    <select value={value ?? ""} onChange={(e) => {
      const id = e.target.value || null;
      const label = devices.find((d) => d.deviceId === id)?.label ?? "";
      updateSettings({ [kind === "audioinput" ? "micId" : "cameraId"]: id, deviceLabels: { ...currentSettings().deviceLabels, [kind]: label } });
      callLog(`${kind === "audioinput" ? "microphone" : "camera"} saved for next time: ${label || "system default"}`);
      onPick(id);
    }}>
      <option value="">{t("av.systemDefault")}</option>
      {devices.filter((d) => d.kind === kind && d.deviceId !== "default").map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || t("av.unnamed", { n: i + 1 })}</option>)}
    </select>
  );
}

/** The camera's quality (the same setting as in Settings); the call changes it at once. */
function QualitySelect() {
  const [quality, setQuality] = useState(currentSettings().cameraQuality);
  useEffect(() => onSettingsChanged((s) => setQuality(s.cameraQuality)), []);
  return (
    <select value={quality} title={t(quality === "auto" ? "av.qualityAutoHint" : "av.qualityHint")} onChange={(e) => updateSettings({ cameraQuality: e.target.value as CameraQuality })}>
      {CAMERA_QUALITIES.map((q) => <option key={q} value={q}>{t(`av.quality.${q}`)}</option>)}
    </select>
  );
}

/** Other people's video (the same setting as in Settings); the call follows at once. */
function IncomingSelect() {
  const [choice, setChoice] = useState(currentSettings().incomingVideo ?? "auto");
  useEffect(() => onSettingsChanged((s) => setChoice(s.incomingVideo ?? "auto")), []);
  return (
    <select value={choice} title={t("av.incomingHint")} onChange={(e) => updateSettings({ incomingVideo: e.target.value as IncomingVideo })}>
      {INCOMING_VIDEO.map((v) => <option key={v} value={v}>{t(`av.incoming.${v}`)}</option>)}
    </select>
  );
}

/** Noise suppression (the same setting as in Settings); the call changes it at once. */
function NoiseSelect({ onPick }: { onPick: (level: NoiseSuppression) => void }) {
  const [level, setLevel] = useState(currentNoise());
  useEffect(() => onSettingsChanged((s) => setLevel(offeredNoise(s.noiseSuppression))), []);
  return (
    <select value={level} title={t("av.noiseHint")} onChange={(e) => onPick(e.target.value as NoiseSuppression)}>
      {NOISE_LEVELS.map((l) => <option key={l} value={l}>{t(`av.noise.${l}`)}</option>)}
    </select>
  );
}

/**
 * Microphone boost (the same setting as in Settings), applied at once. `onChange`: the call
 * starts (or ends) the audio engine when the boost alone needs it.
 */
export function MicBoost({ onChange }: { onChange?: () => void }) {
  const [value, setValue] = useState(currentSettings().micGain ?? 100);
  useEffect(() => onSettingsChanged((s) => setValue(s.micGain ?? 100)), []);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const pick = (micGain: number) => {
    setValue(micGain);
    updateSettings({ micGain });
    window.clearTimeout(timer.current);
    if (onChange) timer.current = window.setTimeout(onChange, 300);
  };
  return (
    <span className="mic-boost" title={t("av.boostHint")}>
      <input type="range" min={MIC_GAIN.min} max={MIC_GAIN.max} step={MIC_GAIN.step} value={value} aria-label={t("av.boost")}
        onChange={(e) => pick(Number(e.target.value))} onDoubleClick={() => pick(100)} />
      <span className="mic-boost-value">{value}%</span>
    </span>
  );
}

/** "Even out my voice" (the same setting as in Settings); `onChange` lets the call rebuild its audio. */
export function MicLevelToggle({ onChange }: { onChange?: () => void }) {
  const [on, setOn] = useState(currentSettings().micLevel !== false);
  useEffect(() => onSettingsChanged((s) => setOn(s.micLevel !== false)), []);
  return (
    <label className="mic-level" title={t("av.levelHint")}>
      <input type="checkbox" checked={on} onChange={(e) => { setOn(e.target.checked); updateSettings({ micLevel: e.target.checked }); onChange?.(); }} />
      {t("av.level.label")}
    </label>
  );
}

/** What the device menu needs of a call (Talk or Matrix). */
interface DeviceCalls {
  call: { local?: MediaStream } | null;
  switchDevice: (kind: "audioinput" | "videoinput", id: string | null) => void;
  setNoise: (level: NoiseSuppression) => void;
}

/** In a call: microphone, speaker, camera and its quality, switched without leaving. */
export function DeviceButton({ calls }: { calls: DeviceCalls }) {
  const [open, setOpen] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => { if (open) void navigator.mediaDevices.enumerateDevices().then(setDevices); }, [open]);
  const mic = calls.call?.local?.getAudioTracks()[0];
  const camera = calls.call?.local?.getVideoTracks()[0];
  return (
    <span className="bg-anchor">
      <button className={`icon-btn ${open ? "on" : ""}`} title={t("talkcall.devices")} onClick={() => setOpen(!open)}><GearIcon /></button>
      {open && (
        <div className="menu speaker-menu" onMouseLeave={() => setOpen(false)}>
          {mic && <><b>{t("av.microphone")}</b><DeviceSelect kind="audioinput" devices={devices} value={inUse(mic)} onPick={(id) => calls.switchDevice("audioinput", id)} /></>}
          {mic && <><b>{t("av.noise")}</b><NoiseSelect onPick={calls.setNoise} /></>}
          {mic && <><b>{t("av.boost")}</b><MicBoost onChange={() => calls.setNoise(currentNoise())} /><MicLevelToggle onChange={() => calls.setNoise(currentNoise())} /></>}
          <b>{t("av.speaker")}</b><SpeakerPicker />
          {camera && <><b>{t("av.camera")}</b><DeviceSelect kind="videoinput" devices={devices} value={inUse(camera)} onPick={(id) => calls.switchDevice("videoinput", id)} /></>}
          {camera && <><b>{t("av.quality")}</b><QualitySelect /></>}
          <b>{t("av.incoming")}</b><IncomingSelect />
        </div>
      )}
    </span>
  );
}

/** Moderators, on a server that records calls: start recording (with video, or only the sound), or stop. */
function RecordButton({ calls }: { calls: TalkCalls }) {
  const [open, setOpen] = useState(false);
  const recording = calls.call?.recording === "on" || calls.call?.recording === "starting";
  const pick = (kind: "video" | "audio" | null) => { setOpen(false); calls.setRecording(kind); };
  return (
    <span className="bg-anchor">
      <button className={`icon-btn ${recording ? "recording" : ""}`} title={recording ? t("talkcall.stopRecording") : t("talkcall.record")} disabled={calls.call?.recording === "stopping"} onClick={() => setOpen(!open)}><RecordIcon /></button>
      {open && (
        <div className="menu layout-menu" onMouseLeave={() => setOpen(false)}>
          {recording ? (
            <button className="menu-item" onClick={() => pick(null)}>{t("talkcall.stopRecording")}</button>
          ) : (
            <>
              <div className="menu-label">{t("talkcall.recordHint")}</div>
              <button className="menu-item" onClick={() => pick("video")}>{t("talkcall.recordVideo")}</button>
              <button className="menu-item" onClick={() => pick("audio")}>{t("talkcall.recordAudio")}</button>
            </>
          )}
        </div>
      )}
    </span>
  );
}

/** One person: their camera, or picture and name; a ring while they speak. */
function Tile({ account, name, media, stream, videoOn, audioOn, speaking, self, small, pinned, onPin, onHide, onMute, hand, onSize }: {
  account: string; name: string; media?: string; stream?: MediaStream; videoOn: boolean; audioOn: boolean; speaking: boolean; self?: boolean; small?: boolean;
  /** Your own tile: hide it (only for you). */
  onHide?: () => void;
  /** Mute their microphone (moderators, while it's on). */
  onMute?: () => void;
  pinned?: boolean; onPin?: () => void; hand?: boolean;
  /** Its width in device pixels as it changes (null: gone), for the size of their video. */
  onSize?: (tile: object, width: number | null) => void;
}) {
  const hasVideo = videoOn && !!stream?.getVideoTracks().some((tr) => tr.readyState === "live" && tr.enabled !== false);
  // Keyed by the camera track: a background effect swaps it within the same stream.
  const videoKey = stream?.getVideoTracks()[0]?.id;
  const box = useRef<HTMLDivElement>(null);
  const sizeTo = useRef(onSize);
  sizeTo.current = onSize;
  useEffect(() => {
    const el = box.current;
    if (!el || !sizeTo.current) return;
    const tile = {};
    const observer = new ResizeObserver(() => sizeTo.current?.(tile, Math.round(el.clientWidth * window.devicePixelRatio)));
    observer.observe(el);
    return () => { observer.disconnect(); sizeTo.current?.(tile, null); };
  }, []);
  return (
    <div ref={box} className={`talk-tile ${speaking ? "speaking" : ""} ${small ? "small" : ""} ${pinned ? "pinned" : ""}`} onDoubleClick={onPin}>
      {onPin && <button className="talk-pin" title={pinned ? t("talkcall.unpin") : t("talkcall.pin")} onClick={onPin}><PinIcon size={16} /></button>}
      {onHide && <button className="talk-pin" title={t("talkcall.hideSelf")} onClick={onHide}>✕</button>}
      {hasVideo ? <Video key={videoKey} stream={stream} muted mirror={self} className="talk-tile-video" /> : (
        <div className="talk-tile-avatar"><Avatar account={account} media={media} name={name} className="big" /></div>
      )}
      {/* Their sound, the same element whether or not the picture shows. */}
      {!self && stream && <Sound stream={stream} />}
      {hand && <span className="talk-hand" title={t("talkcall.handRaised")}>✋</span>}
      {onMute && <button className="talk-mute" title={t("talkcall.muteOther", { name })} onClick={(e) => { e.stopPropagation(); onMute(); }}><MicIcon /></button>}
      <span className="talk-tile-name">{!audioOn && <MicOffIcon size={14} />}{self ? t("talkcall.you") : name}</span>
    </div>
  );
}

/**
 * Tile sizes for the video server: each tile reports its width; a moment later the call gets the
 * widest per person (0: not on screen), so their video comes in the size that fits. With the
 * window hidden, everyone small.
 */
function useTileSizes(calls: TalkCalls) {
  const tiles = useRef(new Map<object, { sid: string; width: number }>());
  const timer = useRef(0);
  const callsRef = useRef(calls);
  callsRef.current = calls;
  const flush = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const call = callsRef.current.call;
      if (call?.phase !== "connected") return;
      const hidden = document.visibilityState === "hidden";
      const sizes: Record<string, number> = Object.fromEntries(call.peers.map((p) => [p.sid, 0]));
      for (const { sid, width } of tiles.current.values()) {
        if (sid in sizes) sizes[sid] = Math.max(sizes[sid]!, hidden ? Math.min(width, 1) : width);
      }
      callsRef.current.setTileSizes(sizes);
    }, 400);
  };
  useEffect(() => {
    document.addEventListener("visibilitychange", flush);
    return () => { document.removeEventListener("visibilitychange", flush); window.clearTimeout(timer.current); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Someone joining or leaving: their entry (0 until their tile shows).
  useEffect(flush, [calls.call?.phase, calls.call?.peers.map((p) => p.sid).join(" ")]); // eslint-disable-line react-hooks/exhaustive-deps
  return (sid: string) => (tile: object, width: number | null) => {
    if (width === null) tiles.current.delete(tile);
    else tiles.current.set(tile, { sid, width });
    flush();
  };
}

type Layout = "auto" | "gallery" | "large" | "speaker";
const LAYOUT = "trix.callLayout";
/** How a shared screen is shown: faces beside it, above it, or hidden (sound keeps playing). */
type ShareView = "side" | "top" | "content";
const SHARE_VIEW = "trix.callShareView";
/** Your own video hidden from your screen (the others still see it). */
const HIDE_SELF = "trix.callHideSelf";
/** The strip of faces in one or two lines: rows, or columns beside a shared screen. */
const STRIP_LINES = "trix.callStripLines";
/** How long someone talks before taking the stage, and how long whoever has it keeps it (ms). */
const TAKE_STAGE = 1500;
const KEEP_STAGE = 3000;
/** Tiles per page: Teams' gallery and large gallery. */
const PER_PAGE = { gallery: 9, large: 49 };

const remembered = <T extends string>(key: string, fallback: T): T => { try { return (localStorage.getItem(key) as T) || fallback; } catch { return fallback; } };
const remember = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* not remembered */ } };

/** Background choice in a small panel above the controls. */
export function BackgroundButton({ onPick, disabled }: { onPick: (effect: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="bg-anchor">
      <button className={`call-btn ${open ? "on" : ""}`} title={t("bg.title")} disabled={disabled} onClick={() => setOpen(!open)}><SparkleIcon /></button>
      {open && (
        <div className="bg-popover" onMouseLeave={() => setOpen(false)}>
          <b>{t("bg.title")}</b>
          <BackgroundPicker onPick={onPick} />
        </div>
      )}
    </span>
  );
}

/**
 * Talk group call, Teams-like. Gallery: everyone in a grid, 9 to a page (large gallery: 49).
 * Speaker: one person large (who's talking, or who you pinned) with the others in a strip.
 * Auto: speaker for 1:1, gallery for groups. A shared screen fills the stage with a strip of
 * faces beside or above it, or on its own.
 */
export function TalkCallScreen({ calls, conversation, me, docked, onPopOut, onPopIn }: {
  calls: TalkCalls; conversation?: Conversation;
  /** You: your tile's name and picture. */
  me?: { name: string; avatar?: string };
  /** In the app (minimising makes it the card in the corner) or in a window of its own. */
  docked: boolean;
  /** In the app: move the call into its own window. */
  onPopOut?: () => void;
  /** In its own window: move the call back into the app. */
  onPopIn?: () => void;
}) {
  const call = calls.call;
  const sizeOf = useTileSizes(calls);
  const [now, setNow] = useState(Date.now());
  const [layout, setLayoutState] = useState<Layout>(() => remembered(LAYOUT, "auto"));
  const [shareView, setShareViewState] = useState<ShareView>(() => remembered(SHARE_VIEW, "side"));
  const [hideSelf, setHideSelfState] = useState(() => remembered<string>(HIDE_SELF, "") === "1");
  const setHideSelf = (hide: boolean) => { setHideSelfState(hide); setLayoutMenu(false); remember(HIDE_SELF, hide ? "1" : ""); };
  const [layoutMenu, setLayoutMenu] = useState(false);
  const [stripLines, setStripLinesState] = useState<1 | 2>(() => (remembered<string>(STRIP_LINES, "1") === "2" ? 2 : 1));
  const setStripLines = (n: 1 | 2) => { setStripLinesState(n); setLayoutMenu(false); remember(STRIP_LINES, String(n)); };
  // The strip's size, dragged at its inside edge: its width beside a shared screen; its height
  // above one (dragged at the bottom) or under the speaker (at the top). Per one or two lines.
  const sideStrip = usePaneSize(`trix.callStripWidth.${stripLines}`, 120, 320, "left");
  const rowStrip = usePaneSize(`trix.callStripHeight.${stripLines}`, 70, 200, call?.peers.some((p) => p.screen) && shareView === "top" ? "bottom" : "top");
  const [page, setPage] = useState(0);
  const [pinned, setPinned] = useState<string | null>(null);
  /** The full hours in the call whose break hint you closed. */
  const [breakSeen, setBreakSeen] = useState(0);
  const cardDrag = useDockedCardDrag();
  // Who's on stage, and since when; and since when each person has been talking (see below).
  const stageOwner = useRef<{ sid: string; since: number } | null>(null);
  const talkingSince = useRef(new Map<string, number>());
  const setLayout = (l: Layout) => { callLog(`layout: ${l}`); calls.recheckSound(`after switching to ${l}`); setLayoutState(l); setLayoutMenu(false); setPage(0); remember(LAYOUT, l); };
  const setShareView = (v: ShareView) => { setShareViewState(v); setLayoutMenu(false); remember(SHARE_VIEW, v); };
  useEffect(() => {
    if (call?.phase !== "connected") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [call?.phase]);
  // Drawing on someone's shared screen (ScreenDraw): the tool, and "clear mine" for the preview.
  const [screenDraw, setScreenDraw] = useState<DrawState>({ tool: null, color: COLORS[0]! });
  const [clearKey, setClearKey] = useState(0);
  // A screenshot of their screen: where it was saved, shown for a moment.
  const [shotNotice, setShotNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!shotNotice) return;
    const timer = window.setTimeout(() => setShotNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [shotNotice]);
  useEffect(() => {
    if (call?.phase !== "ended") return;
    const timer = window.setTimeout(calls.dismiss, 2000);
    return () => window.clearTimeout(timer);
  }, [call?.phase]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!call) return null;
  if (call.phase === "prejoin") return <PreJoin calls={calls} name={conversation?.name ?? ""} onPopOut={onPopOut} />;

  const name = conversation?.name ?? "";
  const status = call.phase === "joining" ? t("talkcall.joining") : call.phase === "ended" ? t("talkcall.ended") : formatDuration(now - (call.startedAt ?? call.connectedAt ?? now));
  const sharer = call.peers.find((p) => p.screen);
  // "Anna muted you", for a few seconds or until you turn your microphone back on.
  const mutedBy = call.mutedBy && call.muted && now - call.mutedBy.at < 8000 ? call.mutedBy : null;
  // No longer allowed (or the share ended): the pen is put down.
  if (screenDraw.tool && sharer?.canDraw !== "yes") setScreenDraw({ ...screenDraw, tool: null });
  // Since the call started, if Talk tells (it may have been on before you joined), else since you joined.
  const start = call.phase === "connected" ? call.startedAt ?? call.connectedAt : undefined;
  const since = start ? new Date(start).toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" }) : null;
  // Every full hour in the call: a hint to take a break, until you close it.
  const hours = start ? Math.floor((now - start) / 3_600_000) : 0;
  // The stage moves calmly in banter: someone takes it after talking for a moment (TAKE_STAGE),
  // and whoever has it keeps it a while (KEEP_STAGE) unless they've stopped talking. Short sounds
  // ("mm", a laugh) don't move it at all. Checked on every update (at least once a second).
  const clock = Date.now();
  for (const p of call.peers) {
    if (!p.speaking) talkingSince.current.delete(p.sid);
    else if (!talkingSince.current.has(p.sid)) talkingSince.current.set(p.sid, clock);
  }
  if (stageOwner.current && !call.peers.some((p) => p.sid === stageOwner.current!.sid)) stageOwner.current = null;
  const challenger = [...talkingSince.current].filter(([sid]) => sid !== stageOwner.current?.sid).sort((a, b) => a[1] - b[1])[0];
  if (challenger) {
    const onStageTalking = call.peers.some((p) => p.sid === stageOwner.current?.sid && p.speaking);
    const settled = !stageOwner.current || clock - stageOwner.current.since >= KEEP_STAGE || !onStageTalking;
    if (!stageOwner.current || (clock - challenger[1] >= TAKE_STAGE && settled)) stageOwner.current = { sid: challenger[0], since: clock };
  }
  const pinnedPeer = call.peers.find((p) => p.sid === pinned);
  const self = { name: me?.name ?? "", media: me?.avatar, stream: call.local, videoOn: call.cameraOn, audioOn: !call.muted, speaking: call.speakingSelf };
  const pin = (sid: string) => setPinned(pinned === sid ? null : sid);
  const tile = (p: TalkPeerView, small?: boolean) => (
    <Tile key={p.sid} account={call.account} name={p.name} media={p.userId && `user:${p.userId}`} stream={p.stream} videoOn={p.videoOn} audioOn={p.audioOn} speaking={p.speaking} small={small}
      pinned={pinned === p.sid} onPin={() => pin(p.sid)} hand={!!p.handRaised} onSize={sizeOf(p.sid)}
      onMute={call.canMute && p.audioOn && call.phase === "connected" ? () => calls.muteOther(p.sid) : undefined} />
  );
  const selfTile = (small?: boolean) => <Tile key="self" account={call.account} self small={small} hand={call.handRaised} onHide={() => setHideSelf(true)} {...self} />;
  // Hidden only from your own screen; while minimised you still see yourself when no one else is on.
  const selfShown = !hideSelf;
  /** The strip of faces with its handle: beside a shared screen (`side`), or a row. */
  const strip = (tiles: ReactNode, side: boolean) => {
    const pane = side ? sideStrip : rowStrip;
    const style = pane.size ? (side ? { width: pane.size } : { height: pane.size, "--strip-h": `${pane.size}px` }) : undefined;
    return (
      <div className={`talk-strip-wrap ${side ? "side" : "row"} ${stripLines === 2 ? "double" : ""}`} style={style as CSSProperties}>
        <div className="strip-resize" title={t("talkcall.stripResize")} {...pane.handle} />
        <div className={`talk-strip ${side ? "" : "row"} ${stripLines === 2 ? "double" : ""}`}>{tiles}</div>
      </div>
    );
  };
  // People who aren't on screen (another page, content only, minimised) must still be heard.
  const sound = (peers: TalkPeerView[]) => peers.map((p) => p.stream && <Sound key={`sound-${p.sid}`} stream={p.stream} />);
  const effective = layout === "auto" ? (call.peers.length <= 1 || pinnedPeer ? "speaker" : "gallery") : layout;
  const onStage = pinnedPeer ?? call.peers.find((p) => p.sid === stageOwner.current?.sid) ?? call.peers[0];
  const perPage = effective === "large" ? PER_PAGE.large : PER_PAGE.gallery;
  const pages = Math.max(1, Math.ceil(call.peers.length / perPage));
  const shownPage = Math.min(page, pages - 1);
  const paged = !sharer && effective !== "speaker" && pages > 1;

  const controls = (
    <div className="call-controls">
      <button className={`call-btn ${call.muted ? "off" : ""}`} title={call.muted ? t("mxcall.unmute") : t("mxcall.mute")} onClick={() => calls.setMuted(!call.muted)}>{call.muted ? <MicOffIcon /> : <MicIcon />}</button>
      <button className={`call-btn ${call.cameraOn ? "" : "off"}`} title={call.cameraOn ? t("mxcall.cameraOff") : t("mxcall.cameraOn")} disabled={!call.local?.getVideoTracks().length} onClick={() => calls.setCamera(!call.cameraOn)}>{call.cameraOn ? <CameraIcon /> : <CameraOffIcon />}</button>
      {!call.minimized && <BackgroundButton onPick={calls.setBackground} disabled={!call.local?.getVideoTracks().length} />}
      <button className={`call-btn ${call.sharing ? "on" : ""}`} title={call.sharing ? t("mxcall.stopShare") : t("mxcall.share")} disabled={call.phase !== "connected"} onClick={() => calls.setSharing(!call.sharing)}><ShareScreenIcon /></button>
      <button className={`call-btn ${call.handRaised ? "on" : ""}`} title={call.handRaised ? t("talkcall.lowerHand") : t("talkcall.raiseHand")} disabled={call.phase !== "connected"} onClick={() => calls.setHand(!call.handRaised)}><HandIcon /></button>
      {!call.minimized && <ReactButton onReact={calls.react} disabled={call.phase !== "connected"} />}
      {!call.minimized && call.canAdd && <AddPeopleButton calls={calls} />}
      <button className="call-btn decline" title={t("talkcall.leave")} disabled={call.phase === "ended"} onClick={() => calls.leave()}><CallIcon /></button>
    </div>
  );

  if (call.minimized && docked) {
    const speaker = onStage;
    return (
      <div className="call-mini" {...cardDrag}>
        {speaker ? tile(speaker) : selfTile()}
        {sound(call.peers.filter((p) => p !== speaker))}
        <div className="call-mini-text"><b>{name}</b><span>{status} · {t("talkcall.people", { count: call.peers.length + 1 })}</span></div>
        {controls}
        <button className="icon-btn" title={t("mxcall.expand")} onClick={() => calls.setMinimized(false)}><ExpandIcon /></button>
      </div>
    );
  }

  const stage = (() => {
    if (sharer) {
      return (
        <div className={`talk-stage-share ${shareView}`}>
          {shareView === "content" ? sound(call.peers) : strip(<>{call.peers.map((p) => tile(p, true))}{selfShown && selfTile(true)}</>, shareView === "side")}
          <div className="talk-screen-wrap">
            <ZoomView className="talk-screen" resetKey={sharer.screen?.id}>
              <Video stream={sharer.screen} />
              {sharer.canDraw === "yes" && <ScreenDrawLayer draw={screenDraw} clearKey={clearKey} send={(payload) => calls.sendDraw(sharer.sid, payload)} />}
            </ZoomView>
            <ScreenDrawBar sharer={sharer} draw={screenDraw} onDraw={setScreenDraw} onAsk={() => calls.askToDraw(sharer.sid)}
              onSnapshot={() => sharer.screen && void saveSnapshot(sharer.screen).then((path) => setShotNotice(t("snapshot.saved", { path })), (e) => setShotNotice(String(e)))}
              onClear={() => { calls.sendDraw(sharer.sid, { kind: "clear" }); setClearKey((k) => k + 1); }} />
            {shotNotice && <div className="snapshot-notice" role="status">{shotNotice}</div>}
          </div>
        </div>
      );
    }
    if (effective === "speaker" && onStage) {
      const others = call.peers.filter((p) => p !== onStage);
      return (
        <div className="talk-speaker">
          <div className="talk-speaker-main">
            {tile(onStage)}
            {/* You, small in the corner. */}
            {selfShown && selfTile(true)}
          </div>
          {others.length > 0 && strip(others.map((p) => tile(p, true)), false)}
        </div>
      );
    }
    // Gallery: you get an equal tile once there's more than one other person and room for you.
    const visible = call.peers.slice(shownPage * perPage, (shownPage + 1) * perPage);
    const selfInGrid = selfShown && call.peers.length !== 1 && pages === 1 && visible.length < perPage;
    const count = Math.max(visible.length + (selfInGrid ? 1 : 0), 1);
    const columns = count <= 2 ? 1 : Math.ceil(Math.sqrt(count));
    return (
      <div className={`talk-grid ${columns > 3 ? "dense" : ""}`} style={{ gridTemplateColumns: `repeat(${columns}, 1fr)` }}>
        {call.peers.length === 0 && call.phase === "connected" && <p className="talk-alone">{t("talkcall.alone")}</p>}
        {visible.map((p) => tile(p))}
        {(selfShown || call.peers.length === 0) && selfTile(!selfInGrid)}
        {sound(call.peers.filter((p) => !visible.includes(p)))}
      </div>
    );
  })();

  return (
    <div className="call-screen talk own-window">
      <header className="call-head">
        <b>{name}</b>
        <span className="muted">{status}{since && ` · ${t("talkcall.since", { time: since })}`} · {t("talkcall.people", { count: call.peers.length + 1 })}</span>
        {mutedBy && <span className="talk-muted-by" role="status"><MicOffIcon size={14} /> {mutedBy.name ? t("talkcall.mutedBy", { name: mutedBy.name }) : t("talkcall.mutedByModerator")}</span>}
        {hours > breakSeen && (
          <span className="break-pill" role="status">{t("talkcall.breakHint", { count: hours })}<button title={t("talkcall.breakClose")} onClick={() => setBreakSeen(hours)}>✕</button></span>
        )}
        {call.sharing && <button className="sharing-pill" onClick={() => void calls.setSharing(false)}><ShareScreenIcon /> {t("share.youreSharing")} · <b>{t("mxcall.stopShare")}</b></button>}
        {call.recording && (call.recording !== "failed" || call.canRecord) && (
          <span className="talk-recording" role="status">● {t(call.recording === "on" ? "talkcall.recording" : call.recording === "starting" ? "talkcall.recordingStarting" : call.recording === "stopping" ? "talkcall.recordingStopping" : "talkcall.recordingFailed")}</span>
        )}
        <span className="spacer" />
        {paged && (
          <span className="talk-pager">
            <button className="icon-btn" title={t("talkcall.prevPage")} disabled={shownPage === 0} onClick={() => setPage(shownPage - 1)}>‹</button>
            {t("talkcall.page", { page: shownPage + 1, pages })}
            <button className="icon-btn" title={t("talkcall.nextPage")} disabled={shownPage === pages - 1} onClick={() => setPage(shownPage + 1)}>›</button>
          </span>
        )}
        {call.canRecord && <RecordButton calls={calls} />}
        <DeviceButton calls={calls} />
        <span className="bg-anchor">
          <button className="icon-btn" title={t("talkcall.layout")} onClick={() => setLayoutMenu(!layoutMenu)}><LayoutIcon /></button>
          {layoutMenu && (
            <div className="menu layout-menu" onMouseLeave={() => setLayoutMenu(false)}>
              {(["auto", "gallery", "large", "speaker"] as Layout[]).map((l) => (
                <button key={l} className="menu-item" onClick={() => setLayout(l)}>{layout === l ? "✓ " : ""}{t(`talkcall.layout.${l}`)}</button>
              ))}
              <div className="menu-sep" />
              <div className="menu-label">{t("talkcall.shareView")}</div>
              {(["side", "top", "content"] as ShareView[]).map((v) => (
                <button key={v} className="menu-item" onClick={() => setShareView(v)}>{shareView === v ? "✓ " : ""}{t(`talkcall.shareView.${v}`)}</button>
              ))}
              <div className="menu-sep" />
              <div className="menu-label">{t("talkcall.strip")}</div>
              {([1, 2] as const).map((n) => (
                <button key={n} className="menu-item" onClick={() => setStripLines(n)}>
                  {stripLines === n ? "✓ " : ""}{t(sharer && shareView === "side" ? `talkcall.strip.columns${n}` : `talkcall.strip.rows${n}`)}
                </button>
              ))}
              {pinned && <button className="menu-item" onClick={() => { setPinned(null); setLayoutMenu(false); }}>{t("talkcall.unpin")}</button>}
              <div className="menu-sep" />
              <button className="menu-item" onClick={() => setHideSelf(!hideSelf)}>{hideSelf ? t("talkcall.showSelf") : t("talkcall.hideSelf")}</button>
            </div>
          )}
        </span>
        {onPopOut && <button className="icon-btn" title={t("call.ownWindow")} onClick={onPopOut}><NewWindowIcon /></button>}
        {onPopIn && <button className="btn small" title={t("call.backToAppHint")} onClick={onPopIn}>{t("call.backToApp")}</button>}
        {docked && <button className="icon-btn" title={t("mxcall.minimize")} onClick={() => calls.setMinimized(true)}>⤡</button>}
      </header>
      {stage}
      <div className="talk-reactions" aria-live="polite">
        {call.reactions.map((r, i) => (
          <span key={r.id} className="talk-reaction" style={{ left: `${8 + ((r.id * 37) % 60)}%`, animationDelay: `${(i % 3) * 0.05}s` }}>
            {r.emoji}{r.name && <small>{r.name}</small>}
          </span>
        ))}
      </div>
      {controls}
    </div>
  );
}

const REACTIONS = ["👍", "❤️", "😂", "👏", "😮", "🎉"];

export function ReactButton({ onReact, disabled }: { onReact: (emoji: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="bg-anchor">
      <button className={`call-btn ${open ? "on" : ""}`} title={t("talkcall.react")} disabled={disabled} onClick={() => setOpen(!open)}><EmojiIcon /></button>
      {open && (
        <div className="react-popover" onMouseLeave={() => setOpen(false)}>
          {REACTIONS.map((e) => <button key={e} onClick={() => { onReact(e); setOpen(false); }}>{e}</button>)}
        </div>
      )}
    </span>
  );
}

/** Before joining: see yourself, hear your mic level, pick devices, choose mic/camera on or off. */
function PreJoin({ calls, name, onPopOut }: { calls: TalkCalls; name: string; onPopOut?: () => void }) {
  const call = calls.call!;
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [micId, setMicId] = useState<string | null>(null);
  const [cameraId, setCameraId] = useState<string | null>(null);
  useEffect(() => { void navigator.mediaDevices.enumerateDevices().then(setDevices); }, [call.local]);
  const hasCamera = !!call.local?.getVideoTracks().length;
  return (
    <div className="call-screen talk prejoin">
      <header className="call-head"><b>{name}</b><span className="muted">{t("talkcall.prejoin")}</span><span className="spacer" />
        {onPopOut && <button className="icon-btn" title={t("call.ownWindow")} onClick={onPopOut}><NewWindowIcon /></button>}</header>
      <div className="prejoin-body">
        {/* The preview with the microphone and camera buttons under it, as in the call. */}
        <div className="prejoin-stage">
          <div className={`prejoin-preview ${call.speakingSelf && !call.muted ? "speaking" : ""}`}>
            {call.starting ? (
              // The first time (after a restart or sleep) the camera can take a few seconds.
              <span className="prejoin-starting"><i className="spinner" />{t(call.starting === "video" ? "talkcall.startingCamera" : "talkcall.startingMic")}</span>
            ) : hasCamera && call.cameraOn ? <Video key={call.local?.getVideoTracks()[0]?.id} stream={call.local} muted mirror className="talk-tile-video" /> : <span className="muted">{t("talkcall.cameraOff")}</span>}
          </div>
          <div className="call-controls">
            <button className={`call-btn ${call.muted ? "off" : ""}`} title={call.muted ? t("mxcall.unmute") : t("mxcall.mute")} onClick={() => calls.setMuted(!call.muted)}>{call.muted ? <MicOffIcon /> : <MicIcon />}</button>
            <button className={`call-btn ${call.cameraOn ? "" : "off"}`} title={call.cameraOn ? t("mxcall.cameraOff") : t("mxcall.cameraOn")}
              onClick={() => (hasCamera ? calls.setCamera(!call.cameraOn) : calls.reprepare(true, micId, cameraId))}>{hasCamera && call.cameraOn ? <CameraIcon /> : <CameraOffIcon />}</button>
          </div>
          {/* The biggest choice, as wide as the preview (two rows), keeping the side column short. */}
          {hasCamera && (
            <div className="prejoin-bg">
              <span>{t("bg.title")}</span>
              <BackgroundPicker onPick={calls.setBackground} />
            </div>
          )}
        </div>
        <div className="prejoin-side">
          {/* The device in use (saved in Settings, or the system's) until another is picked. */}
          <label>{t("av.microphone")}<DeviceSelect kind="audioinput" devices={devices} value={micId ?? inUse(call.local?.getAudioTracks()[0])} onPick={(id) => { setMicId(id); calls.reprepare(hasCamera, id, cameraId); }} /></label>
          <label>{t("av.noise")}<NoiseSelect onPick={calls.setNoise} /></label>
          <label>{t("av.boost")}<MicBoost onChange={() => calls.setNoise(currentNoise())} /></label>
          <MicLevelToggle onChange={() => calls.setNoise(currentNoise())} />
          <label>{t("av.speaker")}<SpeakerPicker /></label>
          <label>{t("av.camera")}<DeviceSelect kind="videoinput" devices={devices} value={cameraId ?? inUse(call.local?.getVideoTracks()[0])} onPick={(id) => { setCameraId(id); calls.reprepare(true, micId, id); }} /></label>
          {hasCamera && <label>{t("av.quality")}<QualitySelect /></label>}
          {call.recording === "on" && <p className="prejoin-recorded">● {t("talkcall.beingRecorded")}</p>}
          {call.consent && (
            <label className="prejoin-consent"><input type="checkbox" checked={!!call.consented} onChange={(e) => calls.setConsent(e.target.checked)} />{t("talkcall.consent")}</label>
          )}
          <div className="prejoin-actions">
            <button className="btn" onClick={calls.cancel}>{t("common.cancel")}</button>
            <button className="btn primary" disabled={call.consent && !call.consented} title={call.consent && !call.consented ? t("talkcall.consentFirst") : undefined} onClick={calls.join}>{t("talkcall.joinNow")}</button>
          </div>
        </div>
      </div>
    </div>
  );
}


/**
 * Someone started a Talk call: a ringing pop-up (in group chats too; muted conversations stay
 * quiet), and the Dock icon bounces. Talk has no "decline"; dismissing just stops the ringing here.
 */
export function TalkRing({ convs, talkOrgs, busy, onJoin, onMove }: {
  convs: Conversation[]; talkOrgs: Set<string>; busy: string | null; onJoin: (key: string, phone?: boolean) => void;
  /** A call started in a conversation that continues the one you're in a call in: go there. */
  onMove?: (key: string) => void;
}) {
  const known = useRef<Map<string, boolean> | null>(null);
  const [ringing, setRinging] = useState<string | null>(null);
  useEffect(() => {
    const now = new Map(convs.filter((c) => talkOrgs.has(c.orgId)).map((c) => [c.id, !!c.callActive]));
    const before = known.current;
    // The first list (calls already going at start-up) doesn't ring.
    known.current = now.size ? now : before;
    if (!before) return;
    // Someone added people to the 1:1 call you're in: Talk carries the call on in a new group
    // conversation. That one doesn't ring; the call moves there (as in Talk's own app).
    const moved = busy ? convs.find((c) => c.extends === busy && now.get(c.id) && before.get(c.id) !== true) : undefined;
    if (moved && onMove) return onMove(moved.id);
    // A call started silently doesn't ring, unless silent calls should ring too (Settings).
    const started = convs.find((c) => now.get(c.id) && before.get(c.id) === false && c.id !== busy && !c.muted && (!c.callSilent || currentSettings().notify.silentCalls));
    if (started && currentSettings().notify.calls) {
      setRinging(started.id);
      if (!dndActive()) void backend.requestAttention().catch(() => {});
    }
    if (ringing && !now.get(ringing)) setRinging(null);
  }, [convs]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!ringing) return;
    const timer = window.setTimeout(() => setRinging(null), 45_000);
    return () => window.clearTimeout(timer);
  }, [ringing]);
  useEffect(() => { if (busy && busy === ringing) setRinging(null); }, [busy, ringing]);
  const conv = convs.find((c) => c.id === ringing);
  useRingtone(!!conv, true);
  // The desk phone rings too; picked up there, the call is joined (and the phone stays in it).
  const pickedUp = useRef(false);
  useEffect(() => {
    if (!conv) return;
    pickedUp.current = false;
    // The same key as the call's window, which carries on with it when picked up on the phone.
    const key = phoneKey.talk(conv.id);
    phone.call(key, "incoming", conv.name, numberFor(conv.orgId, conv.dmUser, conv.id));
    return () => { if (!pickedUp.current) phone.call(key, "ended"); };
  }, [conv?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  usePhoneEvents((e) => {
    if (!conv || e.kind === "dial" || e.call !== phoneKey.talk(conv.id)) return;
    if (e.kind === "answer") {
      pickedUp.current = true;
      setRinging(null);
      onJoin(conv.id, true);
    } else if (e.kind === "hangup") {
      setRinging(null);
    }
  });
  if (!conv) return null;
  return (
    <div className="call-ring" role="alertdialog" aria-label={t("talkcall.incoming", { name: conv.name })}>
      <Avatar account={conv.orgId} media={conv.avatar} name={conv.name} className="big" />
      <div className="call-ring-text">
        <b>{conv.name}</b>
        <span>{conv.kind === "direct" ? t("talkcall.incomingDirect") : t("talkcall.incomingGroup")}</span>
      </div>
      <button className="call-btn decline" title={t("talkcall.dismiss")} onClick={() => setRinging(null)}><CallIcon /></button>
      <button className="call-btn accept" title={t("talkcall.joinNow")} onClick={() => { setRinging(null); onJoin(conv.id); }}><CallIcon /></button>
    </div>
  );
}

/**
 * Add people to the call: search the server's people, pick one or more, then add and ring them.
 * In a 1:1 this makes a new group conversation for everyone, and the call moves there.
 */
function AddPeopleButton({ calls }: { calls: TalkCalls }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="bg-anchor">
      <button className={`call-btn ${open ? "on" : ""}`} title={t("talkcall.addPeople")} disabled={calls.call?.phase !== "connected"} onClick={() => setOpen(!open)}><AddPersonIcon /></button>
      {open && calls.call && <AddPeople account={calls.call.account} direct={!!calls.call.direct} inCall={calls.call.peers.map((p) => p.userId).filter((u): u is string => !!u)}
        onAdd={(people) => calls.addPeople(people)} onClose={() => setOpen(false)} />}
    </span>
  );
}

function AddPeople({ account, direct, inCall, onAdd, onClose }: {
  account: string; direct: boolean; inCall: string[];
  onAdd: (people: Member[]) => Promise<void>; onClose: () => void;
}) {
  const [term, setTerm] = useState("");
  const [found, setFound] = useState<Member[]>([]);
  const [picked, setPicked] = useState<Member[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const q = term.trim();
    if (q.length < 2) return setFound([]);
    let live = true;
    const timer = window.setTimeout(() => backend.searchUsers(account, q).then((list) => live && setFound(list), () => live && setFound([])), 250);
    return () => { live = false; window.clearTimeout(timer); };
  }, [term, account]);
  const add = () => {
    setBusy(true);
    setError(null);
    onAdd(picked).then(onClose, (e) => { setError(String(e)); setBusy(false); });
  };
  const shown = found.filter((m) => !picked.some((p) => p.userId === m.userId) && !inCall.includes(m.userId));
  return (
    <div className="menu add-people" onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <b>{t("talkcall.addPeople")}</b>
      {direct && <p className="hint">{t("talkcall.addPeopleDirect")}</p>}
      {picked.length > 0 && (
        <div className="add-people-picked">
          {picked.map((m) => <button key={m.userId} className="chip" title={t("common.remove")} onClick={() => setPicked(picked.filter((p) => p !== m))}>{m.name} ✕</button>)}
        </div>
      )}
      <input autoFocus value={term} placeholder={t("talkcall.addPeopleSearch")} aria-label={t("talkcall.addPeopleSearch")}
        spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off" onChange={(e) => setTerm(e.target.value)} />
      <div className="add-people-found">
        {shown.map((m) => (
          <button key={m.userId} className="menu-item" onClick={() => { setPicked([...picked, m]); setTerm(""); }}>
            <Avatar account={account} media={m.avatar ?? undefined} name={m.name} /> {m.name}
          </button>
        ))}
        {term.trim().length >= 2 && shown.length === 0 && <p className="empty">{t("talkcall.addPeopleNone")}</p>}
      </div>
      {error && <p className="error">{error}</p>}
      <div className="edit-actions">
        <button className="btn small" onClick={onClose}>{t("common.cancel")}</button>
        <button className="btn primary small" disabled={!picked.length || busy} onClick={add}>{busy ? t("talkcall.adding") : t("talkcall.addAndCall")}</button>
      </div>
    </div>
  );
}
