// Matrix 1:1 calls (VoIP spec v1, like Element): signalling goes through room events
// (m.call.invite / answer / candidates / select_answer / negotiate / hangup / reject),
// sent and received via the host; media flows over WebRTC.
//
// A call runs in a webview of its own (OwnCallWindow → MatrixCallWindow, docked in the app or
// in a window of its own, moving between them without hanging up): useMatrixCallEngine there.
// The app keeps the ringing (useMatrixCalls): an incoming call rings in the app, and picking it
// up opens the call's webview with the invite. The app sees the call through the state the
// webview sends ("trix://mxcall-state") and steers it with commands ("trix://mxcall-cmd").
//
// Between two Trixcomm apps a data channel ("trix") carries drawing on a shared screen.
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { backend, isLive, onCallSignal, type CallSignal } from "./backend";
import { currentSettings } from "./settings";
import { openMic } from "./voice";
import { currentEffect, processCamera, switchEffect, type CameraEffect } from "./cameraEffects";
import { currentNoise, processMic, switchNoise, type NoiseSuppression } from "./noiseSuppression";
import { cameraConstraints, cameraLevel } from "./videoQuality";
import { pickScreen, screenStopped, wholeScreen } from "./screenShare";
import type { DrawAccess, RemoteStroke } from "./drawing";
import { onSnapshotAsked } from "./snapshot";
import { callsInOwnWindow } from "./talkCalls";
import { useCardInsets } from "./callCard";

export type CallPhase = "ringing" | "connecting" | "connected" | "ended";

export interface CallState {
  id: string;
  conversation: string;
  account: string;
  peer: string;
  direction: "out" | "in";
  /** The call was offered with video. */
  video: boolean;
  phase: CallPhase;
  muted: boolean;
  cameraOn: boolean;
  sharing: boolean;
  /** Put on hold with /holdcall: no audio or video either way until resumed. */
  onHold: boolean;
  remote?: MediaStream;
  remoteScreen?: MediaStream;
  local?: MediaStream;
  remoteMuted: boolean;
  /** When it started ringing. */
  startedAt?: number;
  connectedAt?: number;
  endReason?: string;
  minimized: boolean;
  /** Reactions floating over the call for a few seconds (between Trixcomm apps). */
  reactions?: { id: number; emoji: string; name: string }[];
  /** Whether we may draw on their shared screen (they share with Trixcomm): "ask" first, "asked" and waiting, "yes". */
  canDraw?: "ask" | "asked" | "yes";
}

/** Unique per app run, so our own events can be told apart from our other sessions'. The call's
 *  webview takes the app's (it's the same device). */
let PARTY = Math.random().toString(36).slice(2, 10);
const VERSION = "1";
const LIFETIME = 60_000;
const METADATA = "org.matrix.msc3077.sdp_stream_metadata";
/** A camera background redrawn this often: the call shares the app's page with the chats. */
const EFFECT_FPS = 15;
/** STUN for calls when the homeserver hands out no TURN relay. */
const FALLBACK_STUN: RTCIceServer[] = [{ urls: "stun:turn.matrix.org" }];
/** In the app's log, so a call that doesn't connect can be traced. */
const log = (msg: string) => { console.info("[matrix-call]", msg); void backend.logUi(`matrix call: ${msg}`).catch(() => {}); };

type Json = Record<string, unknown>;

class Call {
  pc?: RTCPeerConnection;
  state: CallState;
  opponent?: string;
  offer?: RTCSessionDescriptionInit;
  pending: RTCIceCandidateInit[] = [];
  outbox: RTCIceCandidateInit[] = [];
  canSendCandidates = false;
  /** The call was minimised for screen sharing and comes back when sharing stops. */
  restoreAfterShare = false;
  flushTimer = 0;
  inviteTimer = 0;
  screen?: MediaStream;
  remoteMeta: Record<string, { purpose?: string; audio_muted?: boolean; video_muted?: boolean }> = {};
  /** Drawing on a shared screen, between Trixcomm apps: the channel, and the other side's name. */
  dc?: RTCDataChannel;
  peerName = "";
  /** Sharing: who may draw (and whether they were allowed); viewing: what they told us. */
  private drawAccess: DrawAccess = "off";
  private drawAllowed = false;
  private drawEvents: Promise<() => void>[] = [];
  private theirAccess: { access: DrawAccess; allowed: boolean } | null = null;
  private asked = false;

  constructor(state: CallState, private update: (s: CallState) => void) {
    this.state = state;
  }

  set(patch: Partial<CallState>) {
    this.state = { ...this.state, ...patch };
    this.update(this.state);
  }

  send(type: string, content: Json) {
    return backend.sendCallEvent(this.state.conversation, `m.call.${type}`, JSON.stringify({ call_id: this.state.id, party_id: PARTY, version: VERSION, ...content }));
  }

  metadata(): Json {
    const out: Json = {};
    const local = this.state.local;
    if (local) out[local.id] = { purpose: "m.usermedia", audio_muted: this.state.muted, video_muted: !this.state.cameraOn };
    if (this.screen) out[this.screen.id] = { purpose: "m.screenshare" };
    return out;
  }

  async connect() {
    const turn = await backend.turnServers(this.state.account).catch(() => null);
    // Without the homeserver's TURN relay at least a STUN server (as Element falls back to), so
    // two people behind home routers still find each other; with none only the local network works.
    const pc = new RTCPeerConnection({ iceServers: turn ? [{ urls: turn.uris, username: turn.username, credential: turn.password }] : FALLBACK_STUN });
    this.pc = pc;
    log(turn ? `relay: the homeserver's TURN (${turn.uris.length} addresses)` : "relay: none from the homeserver, STUN only");
    pc.oniceconnectionstatechange = () => log(`connection: ${pc.iceConnectionState}`);
    pc.onicecandidate = (e) => {
      // Batched like Element; an empty candidate marks the end.
      this.outbox.push(e.candidate ? e.candidate.toJSON() : { candidate: "", sdpMid: "0", sdpMLineIndex: 0 });
      this.scheduleFlush();
    };
    // Calling: the drawing channel goes in the offer (Element ignores it); answering, it arrives.
    if (this.state.direction === "out") this.attachChannel(pc.createDataChannel("trix"));
    pc.ondatachannel = (e) => { if (e.channel.label === "trix") this.attachChannel(e.channel); };
    pc.ontrack = (e) => {
      const stream = e.streams[0];
      if (!stream) return;
      const purpose = this.remoteMeta[stream.id]?.purpose;
      log(`their stream ${stream.id.slice(0, 8)}: ${purpose ?? "no description"}, ${stream.getTracks().map((tr) => tr.kind).join(" + ")}`);
      // Without a description, a second stream with no sound next to the one we hear is their
      // screen: it may never take the place of their voice.
      const current = this.state.remote;
      const screen = purpose === "m.screenshare"
        || (!purpose && !!current && current.id !== stream.id && current.getAudioTracks().length > 0 && stream.getAudioTracks().length === 0);
      if (screen) this.set({ remoteScreen: stream });
      else this.set({ remote: stream });
      stream.onremovetrack = () => {
        if (stream.getTracks().length === 0 && this.state.remoteScreen?.id === stream.id) {
          this.theirAccess = null;
          this.asked = false;
          this.set({ remoteScreen: undefined, canDraw: undefined });
        }
      };
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected" && this.state.phase !== "connected") {
        window.clearTimeout(this.inviteTimer);
        this.set({ phase: "connected", connectedAt: Date.now() });
      }
      if (pc.connectionState === "failed") void this.hangup("ice_failed");
    };
    // Adding/removing video or screen sharing during the call.
    pc.onnegotiationneeded = async () => {
      if (this.state.phase !== "connected") return;
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await this.send("negotiate", { description: { type: offer.type, sdp: offer.sdp }, lifetime: LIFETIME, [METADATA]: this.metadata() });
    };
    for (const track of this.state.local?.getTracks() ?? []) pc.addTrack(track, this.state.local!);
    return pc;
  }

  // ---- drawing on a shared screen ----

  private attachChannel(dc: RTCDataChannel) {
    this.dc = dc;
    dc.onopen = () => { log("drawing channel open"); this.tellDrawAccess(); };
    dc.onmessage = (m) => { try { this.onDraw(JSON.parse(String(m.data))); } catch { /* not ours */ } };
  }

  private dcSend(payload: unknown) {
    if (this.dc?.readyState === "open") this.dc.send(JSON.stringify(payload));
  }

  private reactionId = 0;
  /** A reaction over the call for a few seconds; ours goes to them too. */
  float(emoji: string, name: string) {
    const id = ++this.reactionId;
    this.set({ reactions: [...(this.state.reactions ?? []), { id, emoji: emoji.slice(0, 8), name }].slice(-12) });
    window.setTimeout(() => this.set({ reactions: (this.state.reactions ?? []).filter((r) => r.id !== id) }), 4000);
  }

  react(emoji: string) {
    this.dcSend({ kind: "reaction", emoji });
    this.float(emoji, "");
  }

  /** Another microphone or camera during the call. */
  async switchDevice(kind: "audioinput" | "videoinput", id: string | null) {
    const local = this.state.local;
    const audio = kind === "audioinput";
    const old = audio ? local?.getAudioTracks()[0] : local?.getVideoTracks()[0];
    if (!local || !old) return;
    const want = id ? { deviceId: { exact: id } } : true;
    const opened = await navigator.mediaDevices.getUserMedia(audio ? { audio: want } : { video: id ? { ...cameraConstraint(), deviceId: { exact: id } } : cameraConstraint() });
    const raw = (audio ? opened.getAudioTracks() : opened.getVideoTracks())[0]!;
    const track = audio ? await processMic(raw, currentNoise(), log) : await processCamera(raw, currentEffect(), EFFECT_FPS);
    track.enabled = old.enabled;
    for (const sender of this.pc?.getSenders() ?? []) if (sender.track === old) await sender.replaceTrack(track).catch(() => {});
    local.removeTrack(old);
    old.stop();
    local.addTrack(track);
    log(`switched the ${audio ? "microphone" : "camera"}`);
    this.set({ local });
  }

  private onDraw(p: Record<string, unknown>) {
    if (p.kind === "reaction" && typeof p.emoji === "string") return this.float(p.emoji, this.peerName || this.state.peer);
    if (p.kind === "access") {
      this.theirAccess = { access: p.access === "ask" || p.access === "anyone" ? p.access : "off", allowed: !!p.allowed };
      if (this.theirAccess.allowed || this.theirAccess.access !== "ask") this.asked = false;
      return this.set({ canDraw: this.canDraw() });
    }
    if (!this.screen || !wholeScreen || this.drawAccess === "off") return;
    if (p.kind === "ask") {
      if (this.drawAccess === "anyone" || this.drawAllowed) return this.tellDrawAccess();
      log("they ask to draw on the shared screen");
      return void invoke("share_relay", { event: "trix://draw-ask", payload: { sid: "peer", name: this.peerName || this.state.peer } }).catch(() => {});
    }
    if (this.drawAccess !== "anyone" && !this.drawAllowed) return;
    if (p.kind === "stroke" || p.kind === "clear") {
      void invoke("share_relay", { event: "trix://remote-draw", payload: { ...p, from: "peer", name: this.peerName || this.state.peer } }).catch(() => {});
    }
  }

  private canDraw(): CallState["canDraw"] {
    const a = this.theirAccess;
    if (!a || a.access === "off" || !this.state.remoteScreen) return undefined;
    if (a.access === "anyone" || a.allowed) return "yes";
    return this.asked ? "asked" : "ask";
  }

  private tellDrawAccess() {
    this.dcSend({ kind: "access", access: this.screen && wholeScreen ? this.drawAccess : "off", allowed: this.drawAllowed });
  }

  /** Sharing started or stopped: follow the sharing bar's choices while it lasts. */
  private watchDrawing(on: boolean) {
    this.drawEvents.forEach((off) => void off.then((f) => f()));
    this.drawEvents = [];
    this.drawAllowed = false;
    if (!on) return;
    this.drawAccess = currentSettings().othersDraw ?? "ask";
    this.drawEvents = [
      onSnapshotAsked(() => this.screen),
      listen<{ access: DrawAccess }>("trix://draw-access", (e) => {
        this.drawAccess = e.payload.access;
        if (this.drawAccess === "off") this.drawAllowed = false;
        this.tellDrawAccess();
      }),
      listen<{ sid: string; allow: boolean }>("trix://draw-answer", (e) => {
        if (e.payload.sid !== "peer") return;
        this.drawAllowed = e.payload.allow;
        this.tellDrawAccess();
        if (!e.payload.allow) void invoke("share_relay", { event: "trix://remote-draw", payload: { kind: "clear", from: "peer" } }).catch(() => {});
      }),
    ];
  }

  askToDraw() {
    this.asked = true;
    this.dcSend({ kind: "ask" });
    this.set({ canDraw: this.canDraw() });
  }

  sendDraw(payload: RemoteStroke | { kind: "clear" }) {
    this.dcSend(payload);
  }

  scheduleFlush() {
    if (this.flushTimer || !this.canSendCandidates) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = 0;
      const candidates = this.outbox.splice(0);
      if (candidates.length) void this.send("candidates", { candidates });
    }, 200);
  }

  async addCandidates(list: RTCIceCandidateInit[]) {
    if (!this.pc?.remoteDescription) return void this.pending.push(...list);
    for (const c of list) {
      if (!c.candidate) continue; // end of candidates
      await this.pc.addIceCandidate(c).catch(() => {});
    }
  }

  async flushPending() {
    const list = this.pending.splice(0);
    await this.addCandidates(list);
  }

  async start() {
    const pc = await this.connect();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const peer = this.state.peer;
    await this.send("invite", { lifetime: LIFETIME, offer: { type: offer.type, sdp: offer.sdp }, invitee: peer, [METADATA]: this.metadata() });
    this.canSendCandidates = true;
    this.scheduleFlush();
    this.inviteTimer = window.setTimeout(() => this.state.phase === "ringing" && void this.hangup("invite_timeout"), LIFETIME);
  }

  async accept(video: boolean) {
    this.set({ phase: "connecting" });
    const local = await openMedia(video && this.state.video);
    this.set({ local, cameraOn: local.getVideoTracks().length > 0 });
    const pc = await this.connect();
    await pc.setRemoteDescription(this.offer!);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await this.send("answer", { answer: { type: answer.type, sdp: answer.sdp }, [METADATA]: this.metadata() });
    this.canSendCandidates = true;
    this.scheduleFlush();
    await this.flushPending();
  }

  async onSignal(type: string, c: Json, fromMe: boolean) {
    const party = c.party_id as string | undefined;
    const meta = c[METADATA] as Call["remoteMeta"] | undefined;
    if (meta && !fromMe) {
      this.remoteMeta = { ...this.remoteMeta, ...meta };
      const usermedia = Object.values(meta).find((m) => m.purpose === "m.usermedia");
      if (usermedia) this.set({ remoteMuted: !!usermedia.audio_muted });
    }
    switch (type) {
      case "m.call.answer":
        if (fromMe) return this.end(this.state.direction === "in" ? "answered_elsewhere" : undefined); // our other session picked up
        if (this.state.direction !== "out" || this.opponent) return;
        this.opponent = party;
        await this.pc?.setRemoteDescription(c.answer as RTCSessionDescriptionInit);
        await this.send("select_answer", { selected_party_id: party });
        this.set({ phase: "connecting" });
        await this.flushPending();
        return;
      case "m.call.select_answer":
        if (c.selected_party_id !== PARTY) this.end("answered_elsewhere");
        return;
      case "m.call.candidates":
        if (fromMe || (this.opponent && party !== this.opponent)) return;
        return this.addCandidates((c.candidates as RTCIceCandidateInit[]) ?? []);
      case "m.call.negotiate": {
        if (fromMe || !this.pc) return;
        const desc = c.description as RTCSessionDescriptionInit;
        await this.pc.setRemoteDescription(desc);
        if (desc.type === "offer") {
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          await this.send("negotiate", { description: { type: answer.type, sdp: answer.sdp }, lifetime: LIFETIME, [METADATA]: this.metadata() });
        }
        return;
      }
      case "m.call.hangup":
      case "m.call.reject":
        if (fromMe && this.state.phase === "ringing" && this.state.direction === "in") return this.end("answered_elsewhere");
        if (!fromMe) this.end((c.reason as string) ?? (type === "m.call.reject" ? "rejected" : "hangup"));
        return;
    }
  }

  async hangup(reason = "user_hangup") {
    const declining = this.state.direction === "in" && this.state.phase === "ringing";
    await (declining ? this.send("reject", {}) : this.send("hangup", { reason })).catch(() => {});
    this.end(reason === "user_hangup" ? undefined : reason);
  }

  end(reason?: string) {
    window.clearTimeout(this.inviteTimer);
    window.clearTimeout(this.flushTimer);
    this.state.local?.getTracks().forEach((t) => t.stop());
    this.screen?.getTracks().forEach((t) => t.stop());
    this.watchDrawing(false);
    screenStopped();
    this.pc?.close();
    this.set({ phase: "ended", endReason: reason, remote: undefined, remoteScreen: undefined });
  }

  /** Hold = every stream inactive; resuming renegotiates back to send/receive. */
  setHold(on: boolean) {
    if (!this.pc || this.state.phase !== "connected") return;
    for (const tr of this.pc.getTransceivers()) if (tr.currentDirection !== "stopped") tr.direction = on ? "inactive" : "sendrecv";
    this.set({ onHold: on });
  }

  setMuted(muted: boolean) {
    this.state.local?.getAudioTracks().forEach((t) => (t.enabled = !muted));
    this.set({ muted });
    void this.send("sdp_stream_metadata_changed", { [METADATA]: this.metadata() });
  }

  /** A key pressed on a desk phone during the call, as a DTMF tone. */
  sendDtmf(key: string) {
    const sender = this.pc?.getSenders().find((x) => x.track?.kind === "audio");
    try { sender?.dtmf?.insertDTMF(key, 120, 70); } catch { /* no DTMF on this connection */ }
  }

  async setCamera(on: boolean) {
    const local = this.state.local;
    const track = local?.getVideoTracks()[0];
    if (track) {
      track.enabled = on;
    } else if (on && local && this.pc) {
      // A voice call turning video on: add a camera track (renegotiates).
      const cam = await navigator.mediaDevices.getUserMedia({ video: cameraConstraint() });
      const t = await processCamera(cam.getVideoTracks()[0]!, currentEffect(), EFFECT_FPS);
      local.addTrack(t);
      this.pc.addTrack(t, local);
    }
    this.set({ cameraOn: on });
    void this.send("sdp_stream_metadata_changed", { [METADATA]: this.metadata() });
  }

  /** Background noise out of your microphone, or back in. */
  async setNoise(level: NoiseSuppression) {
    await switchNoise(this.state.local, [this.pc], level, log);
    this.set({ local: this.state.local });
  }

  /** Blur or replace the camera background; the same stream keeps its id (stream metadata). */
  async setBackground(effect: CameraEffect) {
    await switchEffect(this.state.local, [this.pc], effect, EFFECT_FPS);
    this.set({ local: this.state.local });
  }

  async setSharing(on: boolean) {
    if (!this.pc) return;
    if (on) {
      const screen = await pickScreen(() => void this.setSharing(false));
      this.screen = screen;
      for (const t of screen.getTracks()) {
        this.pc.addTrack(t, screen);
        t.onended = () => void this.setSharing(false); // stopped from the system's own control
      }
      // Out of the way while sharing, or the shared screen shows the call showing the screen…
      this.restoreAfterShare = !this.state.minimized;
      this.set({ sharing: true, minimized: true });
      this.watchDrawing(true);
      this.tellDrawAccess();
    } else if (this.screen) {
      this.watchDrawing(false);
      for (const sender of this.pc.getSenders()) if (sender.track && this.screen.getTracks().includes(sender.track)) this.pc.removeTrack(sender);
      this.screen.getTracks().forEach((t) => t.stop());
      this.screen = undefined;
      screenStopped();
      this.tellDrawAccess();
      this.set({ sharing: false, ...(this.restoreAfterShare ? { minimized: false } : {}) });
      this.restoreAfterShare = false;
    }
  }
}

/** The chosen camera at the chosen quality (Automatic: full, or HD with a background effect). */
const cameraConstraint = (): MediaTrackConstraints => {
  const id = currentSettings().cameraId;
  return cameraConstraints(cameraLevel({ videos: 1, audios: 1, speaking: false, effect: currentEffect() !== "none" }), id ? { ideal: id } : undefined);
};

/** Microphone (the one chosen in Settings) and, for video calls, the camera. */
async function openMedia(video: boolean): Promise<MediaStream> {
  const [mic, cam] = await Promise.all([
    openMic(),
    // No camera: carry on with audio.
    video ? navigator.mediaDevices.getUserMedia({ video: cameraConstraint() }).catch(() => null) : null,
  ]);
  for (const t of cam?.getVideoTracks() ?? []) mic.addTrack(await processCamera(t, currentEffect(), EFFECT_FPS));
  const raw = mic.getAudioTracks()[0];
  const cleaned = raw && await processMic(raw, currentNoise(), log);
  if (raw && cleaned !== raw) { mic.removeTrack(raw); mic.addTrack(cleaned!); }
  return mic;
}

/** One finished call, kept on this device for the Calls view. */
export interface CallRecord {
  id: string;
  conversation: string;
  peer: string;
  direction: "out" | "in";
  video: boolean;
  at: number;
  /** Talk time in ms; 0 when it never connected. */
  duration: number;
  /** End reason (missed, rejected, invite_timeout, ...) or null for a normal hang-up. */
  outcome: string | null;
}

const HISTORY_KEY = "Trixcomm.calls.history";
const loadHistory = (): CallRecord[] => {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? "[]"); } catch { return []; }
};

export interface Calls {
  call: CallState | null;
  history: CallRecord[];
  clearHistory: () => void;
  start: (conversation: string, account: string, peer: string, video: boolean) => void;
  accept: (video: boolean) => void;
  hangup: () => void;
  setMuted: (muted: boolean) => void;
  setCamera: (on: boolean) => void;
  setSharing: (on: boolean) => void;
  setBackground: (effect: CameraEffect) => void;
  setNoise: (level: NoiseSuppression) => void;
  setMinimized: (minimized: boolean) => void;
  setHold: (on: boolean) => void;
  sendDtmf: (key: string) => void;
  /** Another microphone or camera during the call. */
  switchDevice: (kind: "audioinput" | "videoinput", id: string | null) => void;
  /** A reaction over the call (seen by them when they use Trixcomm). */
  react: (emoji: string) => void;
  /** Drawing on their shared screen (the call's webview only). */
  askToDraw: () => void;
  sendDraw: (payload: RemoteStroke | { kind: "clear" }) => void;
  dismiss: () => void;
}

export const CallsContext = createContext<Calls | null>(null);
export const useCalls = () => useContext(CallsContext);

/** What the call's webview gets to start with (CallWindowParams.matrix). */
export interface MatrixCallParams {
  /** The app's party id: the same device. */
  party: string;
  account: string;
  peer: string;
  /** Calling out with or without video… */
  video: boolean;
  /** …or picking up an invite that rang in the app. */
  answer?: { id: string; opponent: string; offer: RTCSessionDescriptionInit; meta?: Call["remoteMeta"]; candidates: RTCIceCandidateInit[]; startedAt: number; offeredVideo: boolean; withVideo: boolean; lifetimeEnd: number };
}

/** The state the app gets from the call's webview: everything but the media. */
const forApp = (s: CallState): CallState => ({ ...s, remote: undefined, remoteScreen: undefined, local: undefined });

type Command = { cmd: "hangup" | "setMuted" | "setCamera" | "setSharing" | "setBackground" | "setNoise" | "setMinimized" | "setHold" | "sendDtmf" | "react"; arg?: unknown };

/**
 * The call itself, in its webview: calls out, or picks up the invite the app handed over; reports
 * its state to the app and takes the app's commands (the desk phone, the minimised card's buttons).
 */
export function useMatrixCallEngine(conversation: string, name: string, p: MatrixCallParams, onError: (message: string) => void): Calls {
  const [call, setCall] = useState<CallState | null>(null);
  const current = useRef<Call | null>(null);
  const handlers = useRef(onError);
  handlers.current = onError;
  const guard = (f: () => Promise<void> | void) => {
    Promise.resolve().then(f).catch((e) => {
      handlers.current(String(e));
      current.current?.end("error");
    });
  };
  // The app follows the call.
  useEffect(() => { if (call) void emit("trix://mxcall-state", forApp(call)); }, [call]);
  useEffect(() => {
    PARTY = p.party;
    const offs = [
      onCallSignal((sig) => {
        const c = current.current;
        let content: Json;
        try { content = JSON.parse(sig.content); } catch { return; }
        if (!c || content.party_id === PARTY || content.call_id !== c.state.id || c.state.phase === "ended" || sig.eventType === "m.call.invite") return;
        void c.onSignal(sig.eventType, content, sig.fromMe).catch((e) => handlers.current(String(e)));
      }),
      listen<Command>("trix://mxcall-cmd", (e) => run(e.payload)),
    ];
    // Started a moment after mounting (in development React mounts twice; that unmount would end it).
    const timer = window.setTimeout(() => guard(async () => {
      if (current.current) return;
      const a = p.answer;
      const make = (state: CallState) => {
        const c = new Call(state, (st) => setCall({ ...st }));
        c.peerName = name;
        current.current = c;
        setCall(state);
        return c;
      };
      if (a) {
        const c = make({ id: a.id, conversation, account: p.account, peer: p.peer, direction: "in", video: a.offeredVideo, phase: "connecting", muted: false, cameraOn: false, sharing: false, onHold: false, remoteMuted: false, minimized: false, startedAt: a.startedAt });
        c.opponent = a.opponent;
        c.offer = a.offer;
        if (a.meta) c.remoteMeta = a.meta;
        c.pending = [...a.candidates];
        await c.accept(a.withVideo);
      } else {
        const local = await openMedia(p.video);
        const c = make({
          id: `c${Date.now()}${Math.random().toString(36).slice(2, 8)}`, conversation, account: p.account, peer: p.peer, direction: "out", video: p.video,
          phase: "ringing", muted: false, cameraOn: local.getVideoTracks().length > 0, sharing: false, onHold: false, local, remoteMuted: false, minimized: false, startedAt: Date.now(),
        });
        await c.start();
      }
    }), 0);
    return () => {
      window.clearTimeout(timer);
      offs.forEach((off) => void off.then((f) => f()));
      // The webview going (its window closed) ends the call properly.
      const c = current.current;
      if (c && c.state.phase !== "ended") void c.hangup();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const run = ({ cmd, arg }: Command) => {
    const c = current.current;
    if (!c) return;
    if (cmd === "hangup") guard(() => c.hangup());
    else if (cmd === "setMuted") c.setMuted(!!arg);
    else if (cmd === "setCamera") guard(() => c.setCamera(!!arg));
    else if (cmd === "setSharing") guard(() => c.setSharing(!!arg));
    else if (cmd === "setBackground") void c.setBackground(arg as CameraEffect).catch((e) => handlers.current(String(e)));
    else if (cmd === "setNoise") void c.setNoise(arg as NoiseSuppression).catch((e) => handlers.current(String(e)));
    else if (cmd === "setMinimized") c.set({ minimized: !!arg });
    else if (cmd === "setHold") c.setHold(!!arg);
    else if (cmd === "sendDtmf") c.sendDtmf(String(arg));
    else if (cmd === "react") c.react(String(arg));
  };
  return {
    call,
    history: [],
    clearHistory: () => {},
    start: () => {},
    accept: () => {},
    hangup: () => run({ cmd: "hangup" }),
    setMuted: (muted) => run({ cmd: "setMuted", arg: muted }),
    setCamera: (on) => run({ cmd: "setCamera", arg: on }),
    setSharing: (on) => run({ cmd: "setSharing", arg: on }),
    setBackground: (effect) => run({ cmd: "setBackground", arg: effect }),
    setNoise: (level) => run({ cmd: "setNoise", arg: level }),
    setMinimized: (minimized) => run({ cmd: "setMinimized", arg: minimized }),
    setHold: (on) => run({ cmd: "setHold", arg: on }),
    sendDtmf: (key) => run({ cmd: "sendDtmf", arg: key }),
    switchDevice: (kind, id) => void current.current?.switchDevice(kind, id).catch((e) => handlers.current(String(e))),
    react: (emoji) => run({ cmd: "react", arg: emoji }),
    askToDraw: () => current.current?.askToDraw(),
    sendDraw: (payload) => current.current?.sendDraw(payload),
    dismiss: () => {},
  };
}

/** What the app needs to open a call's webview: the chat's name and picture, and you. */
export type DescribeCall = (conversation: string) => { name: string; avatar?: string; me?: { name: string; avatar?: string } };

/**
 * Matrix calls as the app sees them: incoming calls ring here; a call (picked up, or started)
 * runs in its own webview, followed through the state it reports. One call at a time; invites
 * while busy are left to ring elsewhere.
 */
export function useMatrixCalls(onError: (message: string) => void, onRing: (conversation: string, peer: string, video: boolean) => void, describe: DescribeCall): Calls {
  const [call, setCallState] = useState<CallState | null>(null);
  const callRef = useRef<CallState | null>(null);
  const setCall = (next: CallState | null) => { callRef.current = next; setCallState(next); };
  /** The invite ringing here (before it's picked up), with the candidates that came meanwhile. */
  const ringing = useRef<{ content: Json; candidates: RTCIceCandidateInit[]; timer: number } | null>(null);
  const [history, setHistoryState] = useState<CallRecord[]>(loadHistory);
  const setHistory = (next: CallRecord[]) => {
    setHistoryState(next);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); } catch { /* private mode */ }
  };
  const recorded = useRef(new Set<string>());
  // Every call that ends goes into the history once.
  useEffect(() => {
    if (!call || call.phase !== "ended" || recorded.current.has(call.id)) return;
    recorded.current.add(call.id);
    const entry: CallRecord = {
      id: call.id, conversation: call.conversation, peer: call.peer, direction: call.direction, video: call.video,
      at: call.startedAt ?? Date.now(), duration: call.connectedAt ? Date.now() - call.connectedAt : 0, outcome: call.endReason ?? null,
    };
    setHistory([entry, ...loadHistory().filter((r) => r.id !== entry.id)].slice(0, 200));
  }, [call?.phase]); // eslint-disable-line react-hooks/exhaustive-deps
  const handlers = useRef({ onError, onRing, describe });
  handlers.current = { onError, onRing, describe };

  const busy = () => !!callRef.current && callRef.current.phase !== "ended";
  // Minimised in the app, the call's card stays clear of the message box and headers.
  useCardInsets(isLive && !!call && call.phase !== "ended" && !ringing.current, (insets) => void backend.callCardInsets(insets).catch(() => {}));
  const endHere = (reason?: string) => {
    if (ringing.current) window.clearTimeout(ringing.current.timer);
    ringing.current = null;
    const c = callRef.current;
    if (c && c.phase !== "ended") setCall({ ...c, phase: "ended", endReason: reason });
  };

  useEffect(() => {
    if (!isLive) return;
    const offs = [
      onCallSignal((sig) => void onSignal(sig)),
      // The call's webview reports its state (from the moment the call exists there).
      listen<CallState>("trix://mxcall-state", (e) => { if (!ringing.current) setCall(e.payload); }),
      // The call's webview went (closed, or it broke) while the call was on: over here too.
      listen<string | null>("trix://call-window", (e) => { if (e.payload === null && !ringing.current) endHere(); }),
    ];
    return () => offs.forEach((off) => void off.then((f) => f()));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const onSignal = async (sig: CallSignal) => {
    let content: Json;
    try { content = JSON.parse(sig.content); } catch { return; }
    if (content.party_id === PARTY) return; // our own echo
    if (sig.eventType === "m.call.invite") {
      const lifetime = Number(content.lifetime ?? LIFETIME);
      if (sig.fromMe || sig.ageMs > lifetime || busy()) return; // busy: let it ring on other devices
      const offer = content.offer as RTCSessionDescriptionInit;
      const state: CallState = {
        id: content.call_id as string, conversation: sig.conversation, account: sig.conversation.split("|")[0]!, peer: sig.sender,
        direction: "in", video: /m=video/.test(offer?.sdp ?? ""), phase: "ringing", muted: false, cameraOn: false, sharing: false, onHold: false, remoteMuted: false, minimized: false, startedAt: Date.now(),
      };
      ringing.current = { content, candidates: [], timer: window.setTimeout(() => endHere("missed"), lifetime - sig.ageMs) };
      setCall(state);
      handlers.current.onRing(sig.conversation, sig.sender, state.video);
      return;
    }
    // Only the invite ringing here; the call's webview handles the rest of a call it runs.
    const r = ringing.current;
    if (!r || content.call_id !== r.content.call_id) return;
    if (sig.eventType === "m.call.candidates" && !sig.fromMe) r.candidates.push(...((content.candidates as RTCIceCandidateInit[]) ?? []));
    else if (sig.eventType === "m.call.answer" && sig.fromMe) endHere("answered_elsewhere");
    else if (sig.eventType === "m.call.hangup" || sig.eventType === "m.call.reject") endHere(sig.fromMe ? "answered_elsewhere" : (content.reason as string) ?? (sig.eventType === "m.call.reject" ? "rejected" : "hangup"));
  };

  /** Opens the call's webview: docked in the app, or in a window of its own as last time. */
  const open = (conversation: string, params: MatrixCallParams, video: boolean) => {
    const d = handlers.current.describe(conversation);
    const window = { kind: "matrix", conversation, account: params.account, name: d.name, avatar: d.avatar, me: d.me, video, docked: !callsInOwnWindow(), matrix: params };
    void backend.openCallWindow(JSON.stringify(window), d.name, window.docked).catch((e) => { handlers.current.onError(String(e)); endHere("error"); });
  };
  const command = (cmd: Command["cmd"], arg?: unknown) => void emit("trix://mxcall-cmd", { cmd, arg });

  return {
    call,
    history,
    clearHistory: () => setHistory([]),
    start: (conversation, account, peer, video) => {
      if (busy()) return void backend.focusCallWindow();
      // Until the webview reports the call.
      setCall({ id: `pending-${Date.now()}`, conversation, account, peer, direction: "out", video, phase: "ringing", muted: false, cameraOn: video, sharing: false, onHold: false, remoteMuted: false, minimized: false, startedAt: Date.now() });
      open(conversation, { party: PARTY, account, peer, video }, video);
    },
    accept: (video) => {
      const r = ringing.current;
      const c = callRef.current;
      if (!r || !c) return;
      window.clearTimeout(r.timer);
      ringing.current = null;
      const lifetime = Number(r.content.lifetime ?? LIFETIME);
      setCall({ ...c, phase: "connecting" });
      open(c.conversation, {
        party: PARTY, account: c.account, peer: c.peer, video,
        answer: { id: c.id, opponent: r.content.party_id as string, offer: r.content.offer as RTCSessionDescriptionInit, meta: r.content[METADATA] as Call["remoteMeta"] | undefined, candidates: r.candidates, startedAt: c.startedAt ?? Date.now(), offeredVideo: c.video, withVideo: video, lifetimeEnd: Date.now() + lifetime },
      }, video);
    },
    hangup: () => {
      const r = ringing.current;
      const c = callRef.current;
      // Declining a call that rings here.
      if (r && c) {
        void backend.sendCallEvent(c.conversation, "m.call.reject", JSON.stringify({ call_id: c.id, party_id: PARTY, version: VERSION })).catch(() => {});
        return endHere();
      }
      command("hangup");
    },
    setMuted: (muted) => command("setMuted", muted),
    setCamera: (on) => command("setCamera", on),
    setSharing: (on) => command("setSharing", on),
    setBackground: (effect) => command("setBackground", effect),
    setNoise: (level) => command("setNoise", level),
    setMinimized: (minimized) => command("setMinimized", minimized),
    setHold: (on) => command("setHold", on),
    sendDtmf: (key) => command("sendDtmf", key),
    switchDevice: () => {},
    react: (emoji) => command("react", emoji),
    askToDraw: () => {},
    sendDraw: () => {},
    dismiss: () => setCall(null),
  };
}
