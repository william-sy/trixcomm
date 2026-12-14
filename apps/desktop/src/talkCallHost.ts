// Talk calls in React (talkCalls.ts runs a call): the context the app and the call screen
// share, starting and moving a call between the main window and a window of its own, and the
// engine hook that runs one call in this webview.
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { backend, isLive } from "./backend";
import { useCardInsets } from "./callCard";
import { onSettingsChanged } from "./settings";
import { type CameraEffect } from "./cameraEffects";
import { type NoiseSuppression } from "./noiseSuppression";
import { TalkCall, callsInOwnWindow, lastCameraOn, type TalkCallState } from "./talkCalls";
import type { RemoteStroke } from "./drawing";

export interface TalkCalls {
  call: TalkCallState | null;
  /** Opens the pre-join screen; `silent`: joining won't ring the others. */
  start: (conversation: string, video: boolean, silent?: boolean) => void;
  /** Joins straight away with these choices (a call moved between windows). */
  join: () => void;
  cancel: () => void;
  /** Pre-join: switch camera on/off or devices (reopens the preview). */
  reprepare: (video: boolean, micId?: string | null, cameraId?: string | null) => void;
  /** In the call: another microphone or camera. */
  switchDevice: (kind: "audioinput" | "videoinput", id: string | null) => void;
  /** How wide each person's tile is (device pixels; 0: not on screen), for their video's size. */
  setTileSizes: (sizes: Record<string, number>) => void;
  /** `why`: for the log; you hanging up when left out. */
  leave: (why?: string) => void;
  setMuted: (muted: boolean) => void;
  /** Mutes someone else's microphone (owners and moderators; see TalkCall.muteOther). */
  muteOther: (sid: string) => void;
  setCamera: (on: boolean) => void;
  setSharing: (on: boolean) => void;
  setBackground: (effect: CameraEffect) => void;
  setNoise: (level: NoiseSuppression) => void;
  /** Pre-join: you agree to the call being recorded (when joining asks it). */
  setConsent: (agreed: boolean) => void;
  /** Start recording the call (video, or sound only) or stop it (`null`); moderators. */
  setRecording: (kind: "video" | "audio" | null) => void;
  setHand: (raised: boolean) => void;
  /** Adds people (see TalkCall.addPeople); a 1:1 call then moves to a new group conversation. */
  addPeople: (people: { userId: string; name: string }[]) => Promise<void>;
  react: (emoji: string) => void;
  /** Drawing on someone's shared screen (TalkCall.askToDraw / sendDraw). */
  askToDraw: (sid: string) => void;
  sendDraw: (sid: string, payload: RemoteStroke | { kind: "clear" }) => void;
  setMinimized: (minimized: boolean) => void;
  /** The sound check again, e.g. "after switching to speaker". */
  recheckSound: (when: string) => void;
  dismiss: () => void;
}

export const TalkCallsContext = createContext<TalkCallHost | null>(null);

/** What a call's webview gets to start with. */
export interface CallWindowParams {
  /** A Talk call (the default) or a Matrix 1:1 call (with what it starts from). */
  kind?: "talk" | "matrix";
  matrix?: import("./calls").MatrixCallParams;
  conversation: string;
  account: string;
  name: string;
  avatar?: string;
  /** You (your tile's name and picture). */
  me?: { name: string; avatar?: string };
  video: boolean;
  /** Started silently: the others aren't rung. */
  silent?: boolean;
  /** Starts in the app, rather than in a window of its own. */
  docked: boolean;
  /** Picked up or called on the desk phone: joins straight away, without the camera. */
  phone?: boolean;
  /** The call moved here from another conversation (people were added to a 1:1 call): joins
   *  straight away, the camera as it was. */
  moved?: boolean;
}

/** What the rest of the app sees of a Talk call: the call itself runs in a webview of its own. */
export interface TalkCallHost {
  call: { conversation: string; phase: TalkCallState["phase"] } | null;
  start: (conversation: string, video: boolean, silent?: boolean, phone?: boolean) => void;
  /** Carries the call on in `to` (it continues the conversation the call is in): leaves this
   *  one, then joins there straight away; `ring`: joining rings the others (you made it). */
  move: (to: string, ring?: boolean) => void;
  /** Brings the call to the front (restored, when minimised). */
  show: () => void;
}

/**
 * Starts Talk calls in their own webview (OwnCallWindow): docked in the app, or in a window of
 * their own if that's where you last had one. Moving between the two keeps the call connected.
 */
export function useTalkCallHost(describe: (conversation: string) => Omit<CallWindowParams, "conversation" | "video" | "silent" | "docked">, onError: (message: string) => void): TalkCallHost {
  const [inCall, setInCall] = useState<string | null>(null);
  useEffect(() => {
    if (!isLive) return;
    const off = listen<string | null>("trix://call-window", (e) => setInCall(e.payload));
    return () => void off.then((f) => f());
  }, []);
  // A move under way: once the old call's window has gone, the call opens in the new conversation.
  const moving = useRef<{ to: string; video: boolean; ring: boolean } | null>(null);
  const open = (conversation: string, video: boolean, silent?: boolean, phone?: boolean, moved?: boolean) => {
    setInCall(conversation);
    const params: CallWindowParams = { conversation, ...describe(conversation), video, silent, docked: !callsInOwnWindow(), phone, moved };
    void backend.openCallWindow(JSON.stringify(params), params.name, params.docked).catch((e) => { setInCall(null); onError(String(e)); });
  };
  useEffect(() => {
    const m = moving.current;
    if (inCall || !m) return;
    moving.current = null;
    // Silently when the others are in the call there already (or on their way); ringing them
    // when you added them.
    open(m.to, m.video, !m.ring, false, true);
  }, [inCall]); // eslint-disable-line react-hooks/exhaustive-deps
  // Minimised in the app, the call's card stays clear of the message box and headers.
  useCardInsets(isLive && !!inCall, (insets) => void backend.callCardInsets(insets).catch(() => {}));
  return {
    call: inCall ? { conversation: inCall, phase: "connected" } : null,
    start: (conversation, video, silent, phone) => {
      if (inCall) return void backend.focusCallWindow();
      open(conversation, video, silent, phone);
    },
    move: (to, ring) => {
      if (!inCall || inCall === to || moving.current) return;
      moving.current = { to, video: lastCameraOn(), ring: !!ring };
      void emit("trix://call-move", to);
      // Should the old call not answer (its page stuck), its window is closed after a while.
      window.setTimeout(() => { if (moving.current?.to === to) void backend.closeCallWindow().catch(() => {}); }, 6000);
    },
    show: () => void backend.focusCallWindow(),
  };
}

export const useTalkCalls = () => useContext(TalkCallsContext);

export function useTalkCallEngine(onError: (message: string) => void): TalkCalls {
  const [call, setCall] = useState<TalkCallState | null>(null);
  const current = useRef<TalkCall | null>(null);
  useEffect(() => () => void current.current?.leave("the call page closed"), []);
  // Camera quality chosen in the settings (also from the call's own settings window).
  useEffect(() => onSettingsChanged(() => { current.current?.adjustQuality(); current.current?.chooseLayers(); }), []);
  useEffect(() => {
    if (call?.error) onError(call.error);
  }, [call?.error]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    call,
    start: (conversation, video, silent) => {
      if (current.current && current.current.state.phase !== "ended") return;
      const c = new TalkCall(conversation, (s) => setCall({ ...s }));
      c.silent = !!silent;
      current.current = c;
      setCall(c.state);
      void c.prepare(video);
    },
    join: () => void current.current?.start(),
    cancel: () => current.current?.cancel(),
    reprepare: (video, micId, cameraId) => void current.current?.prepare(video, micId, cameraId),
    switchDevice: (kind, id) => void current.current?.switchDevice(kind, id),
    setTileSizes: (sizes) => current.current?.setTileSizes(sizes),
    leave: (why) => void current.current?.leave(why),
    setMuted: (m) => current.current?.setMuted(m),
    muteOther: (sid) => current.current?.muteOther(sid),
    setCamera: (on) => current.current?.setCamera(on),
    setSharing: (on) => void current.current?.setSharing(on).catch((e) => onError(String(e))),
    setBackground: (effect) => void current.current?.setBackground(effect).catch((e) => onError(String(e))),
    setNoise: (level) => void current.current?.setNoise(level).catch((e) => onError(String(e))),
    setConsent: (agreed) => current.current?.setConsent(agreed),
    setRecording: (kind) => void current.current?.setRecording(kind).catch((e) => onError(String(e))),
    setHand: (raised) => current.current?.setHand(raised),
    addPeople: async (people) => {
      const to = await current.current?.addPeople(people);
      // The app moves the call there (and opens the conversation); joining there rings everyone.
      if (to) await emit("trix://call-extend", to);
    },
    react: (emoji) => current.current?.react(emoji),
    askToDraw: (sid) => current.current?.askToDraw(sid),
    sendDraw: (sid, payload) => current.current?.sendDraw(sid, payload),
    setMinimized: (m) => current.current?.setMinimized(m),
    recheckSound: (when) => current.current?.recheckSound(when),
    dismiss: () => { current.current = null; setCall(null); },
  };
}
