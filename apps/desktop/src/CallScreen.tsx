import { useEffect, useRef, useState } from "react";
import { dndActive } from "./dnd";
import { playRingtone } from "./ringtone";
import { Avatar } from "./Avatar";
import { CallIcon, CameraIcon, CameraOffIcon, ExpandIcon, MicIcon, MicOffIcon, NewWindowIcon, PopInIcon, ShareScreenIcon } from "./Icons";
import { useDockedCardDrag, useInPageCard } from "./callCard";
import { ScreenDrawBar, ScreenDrawLayer } from "./ScreenDraw";
import { saveSnapshot } from "./snapshot";
import { COLORS, type DrawState } from "./drawing";
import { useCallWindow } from "./callWindow";
import type { Calls, CallState } from "./calls";
import { t } from "./i18n";
import { currentSettings, onSettingsChanged } from "./settings";
import { canPickSpeaker } from "./SpeakerPicker";
import type { Conversation } from "./types";
import { formatDuration } from "./voice";
import { BackgroundButton, DeviceButton, ReactButton, SpeakerButton } from "./TalkCallScreen";
import { ZoomView } from "./ZoomView";

/** Plays a stream; uses the speaker chosen in Settings where the webview allows it. */
function Media({ stream, muted, className, audioOnly }: { stream?: MediaStream; muted?: boolean; className?: string; audioOnly?: boolean }) {
  const ref = useRef<HTMLVideoElement & { setSinkId?: (id: string) => Promise<void> }>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream ?? null;
    const speaker = currentSettings().speakerId;
    if (canPickSpeaker && !muted && speaker && el.setSinkId) void el.setSinkId(speaker).catch(() => {});
    // audioOnly swaps <audio> for <video> (their screen arriving): the new element needs the stream too.
  }, [stream, muted, audioOnly]);
  // A speaker picked during the call applies at once.
  useEffect(() => onSettingsChanged((st) => { const el = ref.current; if (canPickSpeaker && !muted && st.speakerId && el?.setSinkId) void el.setSinkId(st.speakerId).catch(() => {}); }), [muted]);
  if (audioOnly) return <audio ref={ref as React.RefObject<HTMLAudioElement>} autoPlay muted={muted} />;
  return <video ref={ref} className={className} autoPlay playsInline muted={muted} />;
}

/** Ringing (in and out) as a repeating two-tone, generated so there's no sound file. */
export function useRingtone(on: boolean, incoming: boolean) {
  useEffect(() => {
    if (!on) return;
    // Ringing for you: your ringtone (none during do not disturb). Calling out: the ringback tone below.
    if (incoming) return dndActive() ? undefined : playRingtone();
    const ctx = new AudioContext();
    const ring = () => {
      for (const freq of [440, 480]) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = freq;
        const start = ctx.currentTime;
        const length = 1.2;
        gain.gain.setValueAtTime(0.06, start);
        gain.gain.exponentialRampToValueAtTime(0.001, start + length);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + length);
      }
    };
    ring();
    const timer = window.setInterval(ring, 3500);
    return () => { window.clearInterval(timer); void ctx.close(); };
  }, [on, incoming]);
}

const endText = (reason?: string) =>
  reason === "missed" ? t("mxcall.ended.missed")
    : reason === "rejected" ? t("mxcall.ended.rejected")
    : reason === "invite_timeout" ? t("mxcall.ended.noAnswer")
    : reason === "answered_elsewhere" ? t("mxcall.ended.elsewhere")
    : reason === "user_busy" ? t("mxcall.ended.busy")
    : reason === "ice_failed" ? t("mxcall.ended.failed")
    : reason === "error" ? t("mxcall.ended.error")
    : t("mxcall.ended.done");

interface Props {
  calls: Calls;
  conversation?: Conversation;
  /** In the call's own webview (MatrixCallWindow): docked in the app or in a window of its own.
   *  Without it (the app itself) only an incoming call's ringing shows here. */
  inWindow?: { docked: boolean; onPopOut?: () => void; onPopIn?: () => void };
}

/** Ringing toast, full call screen, or a small floating panel while you keep chatting. */
export function CallScreen({ calls, conversation, inWindow }: Props) {
  const call = calls.call;
  const [now, setNow] = useState(Date.now());
  const win = useCallWindow();
  const card = useInPageCard(!inWindow && !!call?.minimized);
  const cardDrag = useDockedCardDrag();
  // Drawing on their shared screen (ScreenDraw): the tool, and "clear mine" for the preview.
  const [screenDraw, setScreenDraw] = useState<DrawState>({ tool: null, color: COLORS[0]! });
  const [clearKey, setClearKey] = useState(0);
  const [shotNotice, setShotNotice] = useState<string | null>(null);
  // Every full hour in the call: a hint to take a break, until you close it.
  const [breakSeen, setBreakSeen] = useState(0);
  useEffect(() => {
    if (!shotNotice) return;
    const timer = window.setTimeout(() => setShotNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [shotNotice]);
  // The app rings for an incoming call; the call's webview plays the ringback while calling out.
  useRingtone(!!call && call.phase === "ringing" && (inWindow ? call.direction === "out" : call.direction === "in"), call?.direction === "in");
  useEffect(() => {
    if (call?.phase !== "connected") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [call?.phase]);
  // An ended call shows its outcome briefly, then goes away.
  useEffect(() => {
    if (call?.phase !== "ended") return;
    const timer = window.setTimeout(calls.dismiss, 2500);
    return () => window.clearTimeout(timer);
  }, [call?.phase]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!call) return null;
  // The app shows only the ringing; the call itself is in its own webview.
  if (!inWindow && !(call.direction === "in" && call.phase === "ringing")) return null;
  if (screenDraw.tool && call.canDraw !== "yes") setScreenDraw({ ...screenDraw, tool: null });
  const name = conversation?.name || call.peer;
  const hours = call.phase === "connected" && call.connectedAt ? Math.floor((now - call.connectedAt) / 3_600_000) : 0;
  const avatar = <Avatar account={call.account} media={conversation?.avatar} name={name} className="big" />;
  const status = statusText(call, now);

  if (call.direction === "in" && call.phase === "ringing") {
    return (
      <div className="call-ring" role="alertdialog" aria-label={t("mxcall.incoming", { name })}>
        {avatar}
        <div className="call-ring-text">
          <b>{name}</b>
          <span>{call.video ? t("mxcall.incomingVideo") : t("mxcall.incomingVoice")}</span>
        </div>
        <button className="call-btn decline" title={t("mxcall.decline")} onClick={calls.hangup}><CallIcon /></button>
        <button className="call-btn accept" title={t("mxcall.acceptVoice")} onClick={() => calls.accept(false)}><CallIcon /></button>
        {call.video && <button className="call-btn accept" title={t("mxcall.acceptVideo")} onClick={() => calls.accept(true)}><CameraIcon /></button>}
      </div>
    );
  }

  const camera = call.remote && call.remote.getVideoTracks().some((tr) => tr.readyState === "live");
  const controls = (
    <div className="call-controls">
      <button className={`call-btn ${call.muted ? "off" : ""}`} title={call.muted ? t("mxcall.unmute") : t("mxcall.mute")} onClick={() => calls.setMuted(!call.muted)}>{call.muted ? <MicOffIcon /> : <MicIcon />}</button>
      <button className={`call-btn ${call.cameraOn ? "" : "off"}`} title={call.cameraOn ? t("mxcall.cameraOff") : t("mxcall.cameraOn")} disabled={call.phase !== "connected" && !call.cameraOn}
        onClick={() => calls.setCamera(!call.cameraOn)}>{call.cameraOn ? <CameraIcon /> : <CameraOffIcon />}</button>
      {!call.minimized && <BackgroundButton onPick={calls.setBackground} disabled={!call.local?.getVideoTracks().length} />}
      <button className={`call-btn ${call.sharing ? "on" : ""}`} title={call.sharing ? t("mxcall.stopShare") : t("mxcall.share")} disabled={call.phase !== "connected"}
        onClick={() => calls.setSharing(!call.sharing)}><ShareScreenIcon /></button>
      {!call.minimized && inWindow && <ReactButton onReact={calls.react} disabled={call.phase !== "connected"} />}
      <button className="call-btn decline" title={t("mxcall.hangup")} disabled={call.phase === "ended"} onClick={calls.hangup}><CallIcon /></button>
    </div>
  );

  if (call.minimized && (!inWindow || inWindow.docked)) {
    const mini = inWindow ? { ...cardDrag } : { ref: card.ref, style: card.style, ...card.handlers };
    return (
      <div className="call-mini" {...mini}>
        <Media stream={call.remote} audioOnly={!camera} className="call-mini-video" />
        {!camera && avatar}
        <div className="call-mini-text"><b>{name}</b><span>{status}</span></div>
        {controls}
        <button className="icon-btn" title={t("mxcall.expand")} onClick={() => calls.setMinimized(false)}><ExpandIcon /></button>
      </div>
    );
  }

  // Teams-like: a shared screen fills the stage, the camera becomes a tile next to it.
  const stage = call.remoteScreen ?? (camera ? call.remote : undefined);
  const own = !!inWindow;
  return (
    <div ref={own ? undefined : win.ref} className={`call-screen ${own ? "own-window" : win.className}`} style={own ? undefined : win.style}>
      <header className="call-head" onPointerDown={own ? undefined : win.onHeadPointerDown}>
        <b>{name}</b>
        <span className="muted">{status}</span>
        {call.sharing && <button className="sharing-pill" onClick={() => void calls.setSharing(false)}><ShareScreenIcon /> {t("share.youreSharing")} · <b>{t("mxcall.stopShare")}</b></button>}
        <span className="spacer" />
        {inWindow ? <DeviceButton calls={calls} /> : <SpeakerButton onNoise={calls.setNoise} />}
        {hours > breakSeen && (
          <span className="break-pill" role="status">{t("talkcall.breakHint", { count: hours })}<button title={t("talkcall.breakClose")} onClick={() => setBreakSeen(hours)}>✕</button></span>
        )}
        {stage && pipSupported() && <button className="icon-btn" title={t("mxcall.pip")} onClick={pictureInPicture}>⧉</button>}
        {!own && <button className="icon-btn" title={win.floating ? t("call.fullSize") : t("call.smallWindow")} onClick={win.toggle}>{win.floating ? <ExpandIcon /> : <PopInIcon />}</button>}
        {inWindow?.onPopOut && <button className="icon-btn" title={t("call.ownWindow")} onClick={inWindow.onPopOut}><NewWindowIcon /></button>}
        {inWindow?.onPopIn && <button className="btn small" title={t("call.backToAppHint")} onClick={inWindow.onPopIn}>{t("call.backToApp")}</button>}
        {(!own || inWindow?.docked) && <button className="icon-btn" title={t("mxcall.minimize")} onClick={() => calls.setMinimized(true)}>⤡</button>}
      </header>
      <div className="call-stage">
        {/* A shared screen can be zoomed into; the video keeps its class for picture-in-picture. */}
        {stage && stage === call.remoteScreen ? (
          <div className="talk-screen-wrap">
            <ZoomView className="call-zoom" resetKey={stage.id}>
              <Media stream={stage} className="call-main" />
              {call.canDraw === "yes" && <ScreenDrawLayer draw={screenDraw} clearKey={clearKey} send={calls.sendDraw} />}
            </ZoomView>
            <ScreenDrawBar sharer={{ name, canDraw: call.canDraw }} draw={screenDraw} onDraw={setScreenDraw} onAsk={calls.askToDraw}
              onSnapshot={() => void saveSnapshot(stage).then((path) => setShotNotice(t("snapshot.saved", { path })), (e) => setShotNotice(String(e)))}
              onClear={() => { calls.sendDraw({ kind: "clear" }); setClearKey((k) => k + 1); }} />
            {shotNotice && <div className="snapshot-notice" role="status">{shotNotice}</div>}
          </div>
        )
          : stage ? <Media stream={stage} className="call-main" /> : <div className="call-avatar">{avatar}{call.remoteMuted && <span className="call-muted-tag"><MicOffIcon size={16} /></span>}</div>}
        {/* Audio of the other side always plays, also when the stage shows their screen. */}
        {call.remote && stage !== call.remote && <Media stream={call.remote} audioOnly={!call.remoteScreen || !camera} className="call-tile remote" />}
        {call.local && call.cameraOn && <Media key={call.local.getVideoTracks()[0]?.id} stream={call.local} muted className="call-tile self" />}
      </div>
      {controls}
      {/* Reactions floating up over the call (theirs, when they use Trixcomm, and yours). */}
      <div className="talk-reactions" aria-live="polite">
        {(call.reactions ?? []).map((r, i) => (
          <span key={r.id} className="talk-reaction" style={{ left: `${8 + ((r.id * 37) % 60)}%`, animationDelay: `${(i % 3) * 0.05}s` }}>
            {r.emoji}{r.name && <small>{r.name}</small>}
          </span>
        ))}
      </div>
    </div>
  );
}

type PipVideo = HTMLVideoElement & { webkitSupportsPresentationMode?: (mode: string) => boolean; webkitSetPresentationMode?: (mode: string) => void };

/** The system's floating video window (stays on top of other apps), where the webview supports it. */
function pictureInPicture() {
  const video = document.querySelector<PipVideo>(".call-main, .call-mini-video");
  if (!video) return;
  if (document.pictureInPictureEnabled && video.requestPictureInPicture) void video.requestPictureInPicture().catch(() => {});
  else video.webkitSetPresentationMode?.("picture-in-picture");
}

const pipSupported = () =>
  !!document.pictureInPictureEnabled || typeof (HTMLVideoElement.prototype as PipVideo).webkitSetPresentationMode === "function";

function statusText(call: CallState, now: number) {
  if (call.phase === "ended") return endText(call.endReason);
  if (call.phase === "ringing") return t("mxcall.ringing");
  if (call.phase === "connecting") return t("mxcall.connecting");
  if (call.onHold) return t("mxcall.onHold");
  return formatDuration(now - (call.connectedAt ?? now));
}
