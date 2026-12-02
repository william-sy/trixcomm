// Talk group calls in Trixcomm's own call screen.
//
// Membership (joining the conversation and the call) and the signalling settings go
// through Talk's REST API via the host (`backend.callApi`). Signalling then runs either
// over the high-performance backend (HPB: a WebSocket, with or without an MCU/video server)
// or over Talk's built-in signalling (HTTP polling). Media is WebRTC in this webview.
//
// Message shapes follow Talk's own web client: data { to, type, roomType, sid, payload }.
// Every step is logged (backend.logUi) so problems can be traced on the real server.
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { backend, isLive } from "./backend";
import { useCardInsets } from "./callCard";
import { currentSettings, isMac, onSettingsChanged } from "./settings";
import { applyCameraLevel, cameraConstraints, cameraLevel, incomingLayer, openedAt, type CameraLevel } from "./videoQuality";
import { openMic } from "./voice";
import { currentEffect, processCamera, rawCamera, switchEffect, type CameraEffect } from "./cameraEffects";
import { currentNoise, processMic, switchNoise, type NoiseSuppression } from "./noiseSuppression";
import { pickScreen, screenStopped } from "./screenShare";
import { playCallCue } from "./ringtone";

const API = "/ocs/v2.php/apps/spreed/api";
/**
 * Our camera to the video server in three sizes (simulcast), as Talk's web app sends it: full at
 * most 0.9 Mbit/s, half 0.3, a quarter 0.1. The video server passes each viewer the one that fits
 * (a small tile, a slow connection).
 */
const SIMULCAST: RTCRtpEncodingParameters[] = [
  { rid: "h", active: true, maxBitrate: 900_000 },
  { rid: "m", active: true, maxBitrate: 300_000, scaleResolutionDownBy: 2 },
  { rid: "l", active: true, maxBitrate: 100_000, scaleResolutionDownBy: 4 },
];
// Talk's in-call flags.
const IN_CALL = 1, WITH_AUDIO = 2, WITH_VIDEO = 4;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export interface TalkPeerView {
  sid: string;
  name: string;
  /** Their Nextcloud user id, for their picture (guests have none). */
  userId?: string;
  stream?: MediaStream;
  screen?: MediaStream;
  audioOn: boolean;
  videoOn: boolean;
  speaking: boolean;
  /** When they raised their hand (lowered: undefined). */
  handRaised?: number;
}

/** A reaction floating over the call for a few seconds. */
export interface FloatingReaction {
  id: number;
  emoji: string;
  name: string;
}

export interface TalkCallState {
  conversation: string;
  account: string;
  /** "prejoin": preview and device check before actually joining (like Teams). */
  phase: "prejoin" | "joining" | "connected" | "ended";
  /** The microphone (and camera) are being opened: the first time can take seconds. */
  starting?: "audio" | "video";
  peers: TalkPeerView[];
  local?: MediaStream;
  screen?: MediaStream;
  muted: boolean;
  cameraOn: boolean;
  sharing: boolean;
  minimized: boolean;
  speakingSelf: boolean;
  handRaised: boolean;
  reactions: FloatingReaction[];
  /** The call is being recorded (Talk's recording server); "failed" only matters to those who can record. */
  recording?: "starting" | "on" | "stopping" | "failed";
  /** You may start and stop recording: a moderator, on a server with Talk's recording server. */
  canRecord?: boolean;
  /** Joining needs your consent to the call being recorded (the server or conversation asks it), and whether you gave it. */
  consent?: boolean;
  consented?: boolean;
  connectedAt?: number;
  /** When the call itself started (someone may have been in it before you), if Talk tells. */
  startedAt?: number;
  error?: string;
}

interface Peer extends TalkPeerView {
  pcs: Partial<Record<"video" | "screen", RTCPeerConnection>>;
  pending: Partial<Record<"video" | "screen", RTCIceCandidateInit[]>>;
  inCall: number;
  offerTimer?: number;
  /** They tell us when they speak (Talk's data channel); our own meter of their sound is then off. */
  toldSpeaking?: boolean;
  announceTimer?: number;
  meter?: () => void;
}

const log = (msg: string) => { console.info("[talk-call]", msg); void backend.logUi(`talk call: ${msg}`).catch(() => {}); };
export const callLog = log;

// Audio engines (speaking detection). WebKit can start one paused on a page nobody has clicked
// yet (the call's own page, opened from the app): resumed now, and on the next click or key.
const contexts = new Set<AudioContext>();
/** In the log: whether the speaking meters' audio engines run ("suspended" ones hear nothing). */
const engines = () => [...contexts].map((c) => c.state).join(", ") || "none";

/** The media elements playing each stream (registered by the call screen), for the sound check. */
const players = new Map<MediaStream, Set<HTMLMediaElement & { sinkId?: string }>>();
export function registerPlayer(stream: MediaStream, el: HTMLMediaElement): () => void {
  const set = players.get(stream) ?? new Set();
  players.set(stream, set.add(el));
  return () => { set.delete(el); if (!set.size) players.delete(stream); };
}
/** In the log, for "I can't hear them": is their sound playing, and where to. */
function playback(stream?: MediaStream): string {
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
function speakingMeter(stream: MediaStream, on: (speaking: boolean) => void): () => void {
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
function sentMeter(pc: RTCPeerConnection, on: (speaking: boolean) => void): () => void {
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

interface Signaling {
  ownSid: string;
  mcu: boolean;
  send: (to: string, data: Any) => void;
  close: () => void;
}

export class TalkCall {
  state: TalkCallState;
  peers = new Map<string, Peer>();
  sig?: Signaling;
  token: string;
  names = new Map<string, string>(); // signalling session id -> display name
  userIds = new Map<string, string>(); // signalling session id -> Nextcloud user id
  nextcloudSid = "";
  /** Our display name; Talk names call tiles (and "raised their hand") after the nick in our offers. */
  nick = "";
  /** The call was minimised for screen sharing and comes back when sharing stops. */
  restoreAfterShare = false;
  /** The preview's camera background being applied (joining waits for it). */
  effectReady: Promise<void> = Promise.resolve();
  /** The preview being (re)opened, one at a time; joining waits for it. */
  private preparing: Promise<void> = Promise.resolve();
  iceServers: RTCIceServer[] = [];
  /** When "client_not_found" was last answered (logged once in a while). */
  private quietErrorAt = 0;
  publishers: Partial<Record<"video" | "screen", RTCPeerConnection>> = {};
  ownPending: Partial<Record<"video" | "screen", RTCIceCandidateInit[]>> = {};
  selfMeter?: () => void;
  closed = false;
  /**
   * Our status for everyone receiving us, over Talk's data channel "status" (the video server passes
   * it on): microphone, camera, speaking and name. Talk's apps show someone muted and never speaking
   * until it tells them otherwise; signalling messages alone don't reach all of them.
   */
  private status?: RTCDataChannel;
  private statusTimer?: number;
  /** Our Nextcloud user id, for the status' name message (none for guests). */
  private userId: string | null = null;
  /** Started with "Start call silently": the others aren't rung. */
  silent = false;
  /** The camera quality last set (videoQuality.ts), for the camera it was set on; when we last spoke. */
  private quality?: { camera: MediaStreamTrack; level: CameraLevel };
  private spokeAt = 0;
  private spokeTimer?: number;
  /** What the server and conversation say about recording, read once with the preview (joining waits for it). */
  private roomRead?: Promise<void>;
  /** The server records calls (Talk's recording server is set up). */
  private recordable = false;
  /** Checks the conversation now rather than at the next round. */
  private wakeRoom?: () => void;
  /** When you stopped the recording: it shows as stopping until the recording server has left. */
  private stoppedAt = 0;
  /** How wide each person's tile is on screen (device pixels; 0: not on screen), from the screen. */
  private tileSizes?: Map<string, number>;
  /** The video layer last asked of the video server, per person. */
  private layers = new Map<string, string>();

  constructor(conversation: string, private update: (s: TalkCallState) => void) {
    const [account, token] = conversation.split("|") as [string, string];
    this.token = token;
    this.state = { conversation, account, phase: "prejoin", peers: [], muted: false, cameraOn: false, sharing: false, minimized: false, speakingSelf: false, handRaised: false, reactions: [] };
  }

  private set(patch: Partial<TalkCallState>) {
    this.state = { ...this.state, ...patch, peers: [...this.peers.values()].map(({ sid, name, userId, stream, screen, audioOn, videoOn, speaking, handRaised }) => ({ sid, name, userId, stream, screen, audioOn, videoOn, speaking, handRaised })) };
    this.update(this.state);
    this.adjustQuality();
  }

  /**
   * The camera at the quality chosen in the settings, or Automatic's for the call as it is now
   * (who has a camera or microphone on, whether you speak or did in the last 5 seconds, a
   * background effect); changed only when that differs. Also after the setting changes.
   */
  adjustQuality() {
    const track = this.state.local?.getVideoTracks()[0];
    if (!track || track.readyState === "ended" || this.closed) return;
    const camera = rawCamera(track);
    const peers = [...this.peers.values()];
    const level = cameraLevel({
      videos: peers.filter((p) => p.videoOn).length,
      audios: peers.filter((p) => p.audioOn).length,
      speaking: this.state.speakingSelf || Date.now() - this.spokeAt < 5000,
      effect: camera !== track,
    });
    if (this.quality?.camera === camera && this.quality.level === level) return;
    this.quality = { camera, level };
    void applyCameraLevel(camera, level).then((size) => log(`camera quality: ${level}${currentSettings().cameraQuality === "auto" ? " (automatic)" : ""}${size ? `, ${size}` : ""}`));
  }

  /** The Nextcloud address, for the signalling server's backend check. */
  server = "";

  private async api(method: string, path: string, form: Record<string, string> = {}, timeout = 30): Promise<Any> {
    const [json, server] = await backend.callApi(this.state.account, method, `${API}${path}`, Object.entries(form), timeout);
    this.server = server;
    return JSON.parse(json);
  }

  /**
   * Pre-join: open microphone (and camera) for the preview. One at a time: WebKit can refuse a
   * device asked for while the previous request is still open (devices picked in quick succession).
   */
  prepare(video: boolean, micId?: string | null, cameraId?: string | null): Promise<void> {
    this.roomRead ??= this.checkRecording();
    this.preparing = this.preparing.then(() => this.openPreview(video, micId, cameraId));
    return this.preparing;
  }

  /**
   * Before joining: whether the server records calls (and you may start one), and whether joining
   * needs your consent to being recorded (Talk 18 on; the server asks it of every call, or lets
   * each conversation choose). Unknown counts as not needed: Talk then says so when joining.
   */
  private async checkRecording() {
    try {
      const [caps, room] = await Promise.all([backend.callApi(this.state.account, "GET", "/ocs/v2.php/cloud/capabilities", []).then(([json]) => JSON.parse(json)), this.api("GET", `/v4/room/${this.token}`)]);
      const talk = caps?.capabilities?.spreed ?? {};
      const features: string[] = talk.features ?? [];
      const call = talk.config?.call ?? {};
      this.recordable = features.includes("recording-v1") && call.recording === true;
      const asked = Number(call["recording-consent"] ?? 0);
      const consent = features.includes("recording-consent") && (asked === 1 || (asked === 2 && Number(room?.recordingConsent) === 1));
      if (consent) log("joining needs consent to recording");
      this.set({ consent });
      this.readRoom(room);
    } catch (e) {
      log(`couldn't check recording: ${String(e)}`);
    }
  }

  /** You agree (or no longer) to the call being recorded, when joining asks it. */
  setConsent(agreed: boolean) {
    this.set({ consented: agreed });
  }

  private async openPreview(video: boolean, micId?: string | null, cameraId?: string | null) {
    if (this.closed || this.state.phase === "connected") return;
    const asked = performance.now();
    try {
      this.selfMeter?.();
      this.state.local?.getTracks().forEach((t) => t.stop());
      this.set({ starting: video ? "video" : "audio" });
      // The preview shows the plain camera at once; the background follows when it's ready.
      const local = await openMedia(video, micId, cameraId, false);
      local.getAudioTracks().forEach((t) => (t.enabled = !this.state.muted));
      local.getAudioTracks().forEach(watchMic);
      this.selfMeter = speakingMeter(local, this.onSpeaking);
      this.set({ local, cameraOn: local.getVideoTracks().length > 0, starting: undefined });
      // In the log, for "the camera is slow": how long the devices took, and since the page opened.
      log(`${local.getVideoTracks().length ? "camera" : "microphone"} ready after ${Math.round(performance.now() - asked)} ms (page open ${Math.round(performance.now())} ms)`);
      this.effectReady = Promise.all([
        switchEffect(local, [], currentEffect()).then((changed) => {
          if (changed) log(`background ready after ${Math.round(performance.now())} ms`);
          return changed;
        }, () => false),
        switchNoise(local, [], currentNoise(), log).then((changed) => {
          if (changed) log(`noise suppression (${currentNoise()}) ready after ${Math.round(performance.now())} ms`);
          return changed;
        }, () => false),
      ]).then(([background, noise]) => { if (background || noise) this.set({ local }); });
    } catch (e) {
      log(`couldn't open the microphone or camera: ${String(e)}`);
      this.set({ error: String(e), starting: undefined });
    }
  }

  /** Leaves the preview without joining. */
  cancel() {
    this.closed = true;
    this.selfMeter?.();
    this.state.local?.getTracks().forEach((t) => t.stop());
    this.set({ phase: "ended", local: undefined });
  }

  async start() {
    await this.roomRead;
    // Joining needs your consent first: the box to tick shows in the pre-join screen.
    if (this.state.consent && !this.state.consented) return;
    this.set({ phase: "joining" });
    try {
      const settings = await this.api("GET", `/v3/signaling/settings`, { token: this.token });
      log(`signaling mode ${settings.signalingMode}, server ${settings.server || "(built-in)"}`);
      this.userId = settings.userId ?? null;
      this.iceServers = [...(settings.stunservers ?? []), ...(settings.turnservers ?? [])].map((s: Any) => ({ urls: s.urls, username: s.username, credential: s.credential }));

      const room = await this.api("POST", `/v4/room/${this.token}/participants/active`, { force: "true" });
      this.nextcloudSid = room.sessionId;
      log(`joined the conversation, Nextcloud session ${this.nextcloudSid.slice(0, 8)}…`);
      const names = this.loadNames().then(() => { this.nick = this.names.get(this.nextcloudSid) ?? ""; });

      // "Join now" pressed before the preview was ready: joins with it, camera included.
      await this.preparing;
      const local = this.state.local ?? await openMedia(false);
      await this.effectReady;
      // A camera switched off in the preview joins switched off.
      local.getVideoTracks().forEach((t) => (t.enabled = this.state.cameraOn));
      rememberCamera(local.getVideoTracks().length > 0 && this.state.cameraOn);

      this.sig = settings.signalingMode === "internal" || !settings.server
        ? this.internalSignaling()
        : await this.externalSignaling(settings);
      const flags = IN_CALL | WITH_AUDIO | (local.getVideoTracks().length && this.state.cameraOn ? WITH_VIDEO : 0);
      await this.api("POST", `/v4/call/${this.token}`, { flags: String(flags), silent: String(this.silent), ...(this.state.consent && this.state.consented ? { recordingConsent: "true" } : {}) });
      log(`in the call (flags ${flags}${this.state.muted ? ", muted" : ""}), ${this.sig.mcu ? "via the video server (MCU)" : "peer to peer"}`);
      void logSpeaker();
      await names;
      if (this.sig.mcu) await this.publish("video", local);
      this.set({ phase: "connected", connectedAt: Date.now() });
      void this.watchRoom();
    } catch (e) {
      log(`failed to start: ${String(e)}`);
      this.set({ error: String(e) });
      await this.leave("it couldn't start");
    }
  }

  // ---- signalling: high-performance backend (WebSocket) ----

  private externalSignaling(settings: Any): Promise<Signaling> {
    return new Promise((resolve, reject) => {
      const base = String(settings.server).replace(/^http/, "ws").replace(/\/$/, "");
      const ws = new WebSocket(base.endsWith("/spreed") ? base : `${base}/spreed`);
      let id = 1;
      const out = (msg: Any) => ws.send(JSON.stringify({ id: String(id++), ...msg }));
      const sig: Signaling = {
        ownSid: "", mcu: false,
        send: (to, data) => out({ type: "message", message: { recipient: { type: "session", sessionid: to }, data } }),
        close: () => ws.close(),
      };
      ws.onopen = () => {
        const backendUrl = `${this.server}${API}/v3/signaling/backend`;
        const v2 = settings.helloAuthParams?.["2.0"];
        out(v2
          ? { type: "hello", hello: { version: "2.0", auth: { type: "client", url: backendUrl, params: v2 } } }
          : { type: "hello", hello: { version: "1.0", auth: { url: backendUrl, params: settings.helloAuthParams?.["1.0"] ?? { userid: settings.userId, ticket: settings.ticket } } } });
      };
      ws.onerror = () => reject(new Error("couldn't connect to the signalling server"));
      ws.onclose = () => { if (!this.closed) void this.leave("the signalling connection closed"); };
      ws.onmessage = (e) => {
        const msg = JSON.parse(String(e.data));
        switch (msg.type) {
          case "hello":
            sig.ownSid = msg.hello.sessionid;
            sig.mcu = (msg.hello.server?.features ?? []).includes("mcu");
            log(`signalling hello, session ${sig.ownSid.slice(0, 8)}…, features ${(msg.hello.server?.features ?? []).join(",")}`);
            out({ type: "room", room: { roomid: this.token, sessionid: this.nextcloudSid } });
            break;
          case "room":
            log("joined the signalling room");
            resolve(sig);
            break;
          case "error":
            // Asking the video server for someone who isn't publishing (yet): connectPeer asks again
            // a few times, so that's expected; once in the log is enough.
            if (msg.error?.code === "client_not_found" && sig.ownSid) {
              if (Date.now() - this.quietErrorAt > 30_000) log("the video server has no stream for someone yet (asking again)");
              this.quietErrorAt = Date.now();
              break;
            }
            log(`signalling error: ${msg.error?.code} ${msg.error?.message ?? ""}`);
            if (!sig.ownSid) reject(new Error(msg.error?.message ?? "signalling error"));
            break;
          case "message":
            void this.onData(msg.message.sender?.sessionid, msg.message.data);
            break;
          case "event":
            this.onEvent(msg.event);
            break;
        }
      };
    });
  }

  private onEvent(event: Any) {
    if (event.target === "room" && event.type === "join") {
      for (const j of event.join ?? []) {
        if (j.user?.displayname) this.names.set(j.sessionid, j.user.displayname);
        if (j.userid) this.userIds.set(j.sessionid, j.userid);
      }
    }
    if (event.target === "room" && event.type === "leave") {
      for (const sid of event.leave ?? []) this.dropPeer(sid);
    }
    if (event.target === "participants" && event.type === "update") {
      const users = event.update?.users ?? [];
      void this.onUsers(users.map((u: Any) => ({ sid: u.sessionId, inCall: Number(u.inCall ?? 0), userId: u.userId, name: u.displayName })));
    }
  }

  // ---- signalling: Talk's built-in (HTTP polling, peer to peer only) ----

  private internalSignaling(): Signaling {
    const sig: Signaling = {
      ownSid: this.nextcloudSid, mcu: false,
      send: (to, data) => {
        const messages = JSON.stringify([{ ev: "message", fn: JSON.stringify({ ...data, to }), sessionId: this.nextcloudSid }]);
        void this.api("POST", `/v3/signaling/${this.token}`, { messages }).catch((e) => log(`send failed: ${String(e)}`));
      },
      close: () => {},
    };
    void (async () => {
      while (!this.closed) {
        try {
          const items: Any[] = await this.api("GET", `/v3/signaling/${this.token}`, {}, 40);
          for (const item of items ?? []) {
            if (item.type === "usersInRoom") {
              await this.onUsers((item.data ?? []).map((u: Any) => ({ sid: u.sessionId, inCall: Number(u.inCall ?? 0), userId: u.userId })));
            } else if (item.type === "message") {
              const data = typeof item.data === "string" ? JSON.parse(item.data) : item.data;
              await this.onData(data.from, data);
            }
          }
        } catch (e) {
          if (this.closed) break;
          log(`polling failed: ${String(e)}`);
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    })();
    return sig;
  }

  // ---- participants ----

  private async onUsers(users: { sid: string; inCall: number; userId?: string; name?: string }[]) {
    const sig = this.sig;
    if (!sig) return;
    const inCall = users.filter((u) => u.sid && u.sid !== sig.ownSid && u.sid !== this.nextcloudSid && u.inCall & IN_CALL);
    if (inCall.some((u) => !this.names.has(u.sid) && !u.name)) await this.loadNames();
    for (const u of inCall) {
      if (u.name) this.names.set(u.sid, u.name);
      if (u.userId) this.userIds.set(u.sid, u.userId);
      let peer = this.peers.get(u.sid);
      if (!peer) {
        peer = { sid: u.sid, name: this.names.get(u.sid) ?? u.userId ?? "…", userId: this.userIds.get(u.sid), pcs: {}, pending: {}, inCall: u.inCall, audioOn: !!(u.inCall & WITH_AUDIO), videoOn: !!(u.inCall & WITH_VIDEO), speaking: false };
        this.peers.set(u.sid, peer);
        log(`participant joined: ${peer.name} (flags ${u.inCall})`);
        // Not for the people already there when we come in.
        if (Date.now() - (this.state.connectedAt ?? Infinity) > 3000) playCallCue("join");
        this.connectPeer(peer);
        this.announceTo(peer);
        if (this.state.screen) this.sendScreenTo(peer);
      }
      peer.inCall = u.inCall;
      peer.userId ??= this.userIds.get(u.sid);
    }
    // Who left the call (flags 0 or gone from the list).
    for (const sid of [...this.peers.keys()]) {
      const u = users.find((x) => x.sid === sid);
      if (u && !(u.inCall & IN_CALL)) this.dropPeer(sid);
    }
    this.set({});
  }

  private async loadNames() {
    try {
      const list: Any[] = await this.api("GET", `/v4/room/${this.token}/participants`, { includeStatus: "false" });
      for (const p of list ?? []) {
        for (const sid of p.sessionIds ?? []) {
          this.names.set(sid, p.displayName || p.actorId);
          if (p.actorType === "users") this.userIds.set(sid, p.actorId);
        }
      }
    } catch { /* names are a nicety */ }
  }

  private connectPeer(peer: Peer) {
    const sig = this.sig!;
    if (sig.mcu) {
      // The video server sends us an offer for each publisher we ask for. Someone who
      // just joined may not be publishing yet, so ask again a few times.
      let tries = 0;
      const ask = () => {
        if (this.closed || !this.peers.has(peer.sid) || peer.pcs.video || tries++ >= 6) return;
        if (peer.inCall & (WITH_AUDIO | WITH_VIDEO)) sig.send(peer.sid, { type: "requestoffer", roomType: "video" });
        peer.offerTimer = window.setTimeout(ask, 3000);
      };
      ask();
      return;
    }
    // Peer to peer: one side offers; the other waits (and offers itself if nothing comes).
    if (sig.ownSid > peer.sid) void this.offerTo(peer, "video");
    else peer.offerTimer = window.setTimeout(() => !peer.pcs.video && void this.offerTo(peer, "video"), 4000);
  }

  /**
   * Tells someone who joined whether our microphone and camera are on, as Talk's own clients do.
   * Talk's web app keeps a participant silent until told (Talk 32 and older can't tell from the
   * media in Firefox and Safari), and forgets it while still connecting: sent after 0, 1, 2, 4, 8
   * and 16 s, like Talk does.
   */
  private announceTo(peer: Peer, wait = 0) {
    if (!wait) this.announceStatus();
    peer.announceTimer = window.setTimeout(() => {
      if (this.closed || this.peers.get(peer.sid) !== peer) return;
      const send = (type: string, payload: Any) => this.sig?.send(peer.sid, { to: peer.sid, roomType: "video", type, payload });
      send(this.state.muted ? "mute" : "unmute", { name: "audio" });
      send(this.state.cameraOn ? "unmute" : "mute", { name: "video" });
      if (this.nick) send("nickChanged", { name: this.nick });
      if (!wait) log(`telling ${peer.name}: microphone ${this.state.muted ? "off" : "on"}, camera ${this.state.cameraOn ? "on" : "off"}`);
      if (wait < 16000) this.announceTo(peer, wait ? wait * 2 : 1000);
    }, wait);
  }

  /** The status to everyone on the same schedule, restarted when someone joins (as Talk does). */
  private announceStatus(wait = 0) {
    window.clearTimeout(this.statusTimer);
    this.statusTimer = window.setTimeout(() => {
      if (this.closed) return;
      this.sendStatus();
      if (wait < 16000) this.announceStatus(wait ? wait * 2 : 1000);
    }, wait);
  }

  /** One status message: `{ type, payload }` as JSON, the way Talk's apps send them. */
  private dc(type: string, payload?: Any) {
    if (this.status?.readyState === "open") this.status.send(JSON.stringify(payload === undefined ? { type } : { type, payload }));
  }

  /** Our whole status: microphone, speaking, camera, name. */
  private sendStatus() {
    this.dc(this.state.muted ? "audioOff" : "audioOn");
    this.dc(this.state.speakingSelf && !this.state.muted ? "speaking" : "stoppedSpeaking");
    this.dc(this.state.cameraOn ? "videoOn" : "videoOff");
    if (this.nick) this.dc("nickChanged", this.userId ? { name: this.nick, userid: this.userId } : this.nick);
  }

  /**
   * Someone's status message: speaking (measured by their own app, so it works however their sound
   * plays here; our meter of their sound is the fallback for apps that don't send it), microphone
   * and camera.
   */
  private onStatus(peer: Peer, raw: unknown) {
    let msg: Any;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    switch (msg?.type) {
      case "speaking":
      case "stoppedSpeaking":
        if (!peer.toldSpeaking) { peer.toldSpeaking = true; peer.meter?.(); peer.meter = undefined; }
        peer.speaking = msg.type === "speaking";
        break;
      case "audioOn":
      case "audioOff":
        peer.audioOn = msg.type === "audioOn";
        break;
      case "videoOn":
      case "videoOff":
        peer.videoOn = msg.type === "videoOn";
        break;
      default:
        return;
    }
    this.set({});
  }

  /** Our speaking meter: the ring on our own tile, and "speaking" for everyone else. */
  private onSpeaking = (speakingSelf: boolean) => {
    // Automatic keeps full quality for 5 seconds after you stop speaking (as Talk does).
    if (this.state.speakingSelf && !speakingSelf) {
      this.spokeAt = Date.now();
      window.clearTimeout(this.spokeTimer);
      this.spokeTimer = window.setTimeout(() => this.adjustQuality(), 5100);
    }
    this.set({ speakingSelf });
    if (!this.state.muted) this.dc(speakingSelf ? "speaking" : "stoppedSpeaking");
  };

  private dropPeer(sid: string) {
    const peer = this.peers.get(sid);
    if (!peer) return;
    window.clearTimeout(peer.offerTimer);
    window.clearTimeout(peer.announceTimer);
    peer.meter?.();
    Object.values(peer.pcs).forEach((pc) => pc?.close());
    this.peers.delete(sid);
    log(`participant left: ${peer.name}`);
    if (!this.closed) playCallCue("leave");
    this.set({});
  }

  // ---- WebRTC ----

  private newPc(onCandidate: (c: RTCIceCandidate) => void): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    pc.onicecandidate = (e) => e.candidate && onCandidate(e.candidate);
    return pc;
  }

  private candidateData(to: string, roomType: string, c: RTCIceCandidate) {
    return { to, type: "candidate", roomType, sid: "", payload: { candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex } } };
  }

  /** MCU: send our camera/mic (or screen) to the video server via our own session. */
  private async publish(roomType: "video" | "screen", stream: MediaStream) {
    const sig = this.sig!;
    const pc = this.newPc((c) => sig.send(sig.ownSid, this.candidateData(sig.ownSid, roomType, c)));
    const camera = roomType === "video" && currentSettings().sendSimulcast !== false ? stream.getVideoTracks()[0] : undefined;
    for (const track of stream.getTracks()) {
      try {
        pc.addTransceiver(track, { direction: "sendonly", streams: [stream], ...(track === camera ? { sendEncodings: SIMULCAST } : {}) });
      } catch (e) {
        // Three sizes refused here: the camera as one, as before.
        log(`simulcast not possible: ${String(e)}`);
        pc.addTransceiver(track, { direction: "sendonly", streams: [stream] });
      }
    }
    // Before the offer, so it's negotiated with the media.
    if (roomType === "video") {
      this.status = pc.createDataChannel("status");
      this.status.onopen = () => this.sendStatus();
    }
    this.publishers[roomType] = pc;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sig.send(sig.ownSid, { to: sig.ownSid, type: "offer", roomType, sid: String(Date.now()), payload: { type: "offer", sdp: offer.sdp, nick: this.nick } });
    log(`publishing ${roomType} to the video server${camera ? (offer.sdp?.includes("a=simulcast") ? " (camera in three sizes)" : " (camera in one size: three weren't offered)") : ""}`);
    if (roomType === "video") {
      void connected(pc, 15000).then(() => {
        if (this.closed || this.publishers.video !== pc) return;
        // From now on our speaking comes from what's sent (see sentMeter).
        this.selfMeter?.();
        this.selfMeter = sentMeter(pc, this.onSpeaking);
        soundCheck(pc, (s) => `sound check, you: ${s.sent ? `sending (${kb(s.sent)})` : "nothing sent"}${this.state.muted ? ", muted in the call" : ""}${level(s.outLevel)}; audio engines ${engines()}`);
      });
    }
  }

  /** Peer to peer: offer our media to one participant. */
  private async offerTo(peer: Peer, roomType: "video" | "screen") {
    const sig = this.sig!;
    const pc = this.peerPc(peer, roomType);
    const stream = roomType === "screen" ? this.state.screen : this.state.local;
    for (const track of stream?.getTracks() ?? []) pc.addTrack(track, stream!);
    if (roomType === "video" && !this.state.local?.getVideoTracks().length) pc.addTransceiver("video", { direction: "recvonly" });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sig.send(peer.sid, { to: peer.sid, type: "offer", roomType, sid: String(Date.now()), payload: { type: "offer", sdp: offer.sdp, nick: this.nick } });
  }

  private peerPc(peer: Peer, roomType: "video" | "screen"): RTCPeerConnection {
    const existing = peer.pcs[roomType];
    if (existing) return existing;
    const sig = this.sig!;
    const pc = this.newPc((c) => sig.send(peer.sid, this.candidateData(peer.sid, roomType, c)));
    pc.ontrack = (e) => {
      const given = e.streams[0];
      if (roomType === "screen") peer.screen = given ?? new MediaStream([e.track]);
      else {
        // Sound and picture normally come as one stream. Some senders split them, or send no
        // stream at all: keep the kind we already have, or the picture replaces the sound.
        const other = (peer.stream?.getTracks() ?? []).filter((t) => t.kind !== e.track.kind && t.readyState === "live" && !given?.getTracks().some((g) => g.kind === t.kind));
        if (other.length) log(`${peer.name}: sound and picture came separately; kept together`);
        const stream = other.length ? new MediaStream([...(given?.getTracks() ?? [e.track]), ...other]) : given ?? new MediaStream([e.track]);
        peer.stream = stream;
        peer.meter?.();
        if (!peer.toldSpeaking) peer.meter = speakingMeter(stream, (speaking) => { peer.speaking = speaking; this.set({}); });
      }
      this.set({});
    };
    // Their status over Talk's data channel (the video server passes it on), as Talk's apps read it.
    pc.ondatachannel = (e) => { e.channel.onmessage = (m) => this.onStatus(peer, m.data); };
    pc.onconnectionstatechange = () => {
      log(`${peer.name} ${roomType}: ${pc.connectionState}`);
      if (pc.connectionState === "connected" && roomType === "video") this.checkSound(peer, pc);
      if (pc.connectionState === "failed" && roomType === "screen") { peer.screen = undefined; this.set({}); }
    };
    peer.pcs[roomType] = pc;
    return pc;
  }

  private async onData(from: string | undefined, data: Any) {
    if (!data || !this.sig) return;
    const roomType: "video" | "screen" = data.roomType === "screen" ? "screen" : "video";
    // The video server answering what we publish.
    if (from === this.sig.ownSid || (this.sig.mcu && data.from === this.sig.ownSid)) {
      const pc = this.publishers[roomType];
      if (data.type === "answer" && pc) await pc.setRemoteDescription(data.payload);
      if (data.type === "candidate" && pc && data.payload?.candidate?.candidate) await pc.addIceCandidate(data.payload.candidate).catch(() => {});
      return;
    }
    const sid = from ?? data.from;
    if (!sid) return;
    let peer = this.peers.get(sid);
    if (!peer && (data.type === "offer" || data.type === "candidate")) {
      // Media from someone the participant list didn't announce yet.
      peer = { sid, name: this.names.get(sid) ?? "…", userId: this.userIds.get(sid), pcs: {}, pending: {}, inCall: IN_CALL, audioOn: true, videoOn: true, speaking: false };
      this.peers.set(sid, peer);
      this.announceTo(peer);
    }
    if (!peer) return;
    switch (data.type) {
      case "offer": {
        window.clearTimeout(peer.offerTimer);
        const pc = this.peerPc(peer, roomType);
        await pc.setRemoteDescription(data.payload);
        // Peer to peer: send our own media back on the same connection.
        if (!this.sig.mcu && roomType === "video" && pc.getSenders().length === 0) {
          for (const track of this.state.local?.getTracks() ?? []) pc.addTrack(track, this.state.local!);
        }
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sig.send(sid, { to: sid, type: "answer", roomType, sid: data.sid ?? "", payload: { type: "answer", sdp: answer.sdp, nick: this.nick } });
        for (const c of peer.pending[roomType] ?? []) await pc.addIceCandidate(c).catch(() => {});
        peer.pending[roomType] = [];
        // Their video from the video server: the size for their tile, once it flows (again).
        if (this.sig.mcu && roomType === "video") {
          void connected(pc, 15000).then(() => { if (peer.pcs.video === pc) { this.layers.delete(sid); this.chooseLayers(); } });
        }
        break;
      }
      case "answer":
        await peer.pcs[roomType]?.setRemoteDescription(data.payload);
        break;
      case "candidate": {
        const c = data.payload?.candidate;
        if (!c?.candidate) break;
        const pc = peer.pcs[roomType];
        if (pc?.remoteDescription) await pc.addIceCandidate(c).catch(() => {});
        else (peer.pending[roomType] ??= []).push(c);
        break;
      }
      case "mute":
      case "unmute":
        if (data.payload?.name === "audio") peer.audioOn = data.type === "unmute";
        if (data.payload?.name === "video") peer.videoOn = data.type === "unmute";
        this.set({});
        break;
      case "shareScreen":
        if (this.sig.mcu) this.sig.send(sid, { type: "requestoffer", roomType: "screen" });
        break;
      case "unshareScreen":
        peer.pcs.screen?.close();
        delete peer.pcs.screen;
        peer.screen = undefined;
        this.set({});
        break;
      // Talk's raise hand and reactions travel as signalling messages too.
      case "raiseHand":
        peer.handRaised = data.payload?.state ? Number(data.payload.timestamp) || Date.now() : undefined;
        this.set({});
        break;
      case "reaction":
        if (typeof data.payload?.reaction === "string") this.float(data.payload.reaction, peer.name);
        break;
    }
  }

  /** Talk tells everyone when a call is recorded; check the conversation now and then. */
  private async watchRoom() {
    while (!this.closed) {
      try {
        this.readRoom(await this.api("GET", `/v4/room/${this.token}`));
      } catch { /* try again next round */ }
      // Sooner while a recording starts or stops: the recording server joins (or leaves) within seconds.
      const soon = this.state.recording === "starting" || this.state.recording === "stopping";
      await new Promise<void>((r) => { this.wakeRoom = r; window.setTimeout(r, soon ? 2_000 : 15_000); });
    }
  }

  /** Whether the call is being recorded (and you may start or stop that), and when it started (Talk 17 on). */
  private readRoom(room: Any) {
    // callRecording: 0 off, 1 video, 2 audio, 3/4 starting, 5 failed.
    const status = Number(room?.callRecording ?? 0);
    const on = status === 1 || status === 2;
    if (!on) this.stoppedAt = 0;
    const recording = on ? (Date.now() - this.stoppedAt < 60_000 ? "stopping" : "on") : status === 3 || status === 4 ? "starting" : status === 5 ? "failed" : undefined;
    // Owners and moderators (not guests) of a conversation on this server.
    const canRecord = this.recordable && [1, 2].includes(Number(room?.participantType)) && !room?.remoteServer;
    // The server's clock: never later than when we joined (a call we started ourselves).
    const started = Number(room?.callStartTime ?? 0) * 1000;
    const startedAt = started > 0 ? Math.min(started, this.state.connectedAt ?? Date.now()) : undefined;
    if (recording !== this.state.recording || canRecord !== !!this.state.canRecord || startedAt !== this.state.startedAt) this.set({ recording, canRecord, startedAt });
  }

  /** Has Talk's recording server record the call (with video, or only the sound), or stop (moderators). */
  async setRecording(kind: "video" | "audio" | null) {
    if (kind) {
      await this.api("POST", `/v1/recording/${this.token}`, { status: kind === "video" ? "1" : "2" });
      this.set({ recording: "starting" });
    } else {
      await this.api("DELETE", `/v1/recording/${this.token}`);
      this.stoppedAt = Date.now();
      this.set({ recording: "stopping" });
    }
    log(kind ? `recording asked for (${kind})` : "recording stopped");
    this.wakeRoom?.();
  }

  /**
   * The call screen's tile sizes: each person's video from the video server in the size that fits
   * (see incomingLayer), none for someone not on screen. Without the video server everyone's
   * video comes straight from them, as they send it.
   */
  setTileSizes(sizes: Record<string, number>) {
    this.tileSizes = new Map(Object.entries(sizes));
    this.chooseLayers();
  }

  /** Asks the video server for each person's layer where it changed (also after the setting changes). */
  chooseLayers() {
    if (!this.sig?.mcu || !this.tileSizes || this.closed) return;
    const choice = currentSettings().incomingVideo ?? "auto";
    for (const peer of this.peers.values()) {
      if (!peer.pcs.video) continue;
      const layer = incomingLayer(choice, this.tileSizes.get(peer.sid) ?? 0);
      const key = JSON.stringify(layer);
      if (this.layers.get(peer.sid) === key) continue;
      this.layers.set(peer.sid, key);
      this.sig.send(peer.sid, { to: peer.sid, roomType: "video", type: "selectStream", payload: layer });
      log(`video from ${peer.name}: ${layer.video ? ["small", "medium", "full"][layer.substream] : "off"}`);
    }
  }

  private reactionId = 0;

  /** Shows a reaction over the call for a few seconds. */
  private float(emoji: string, name: string) {
    const id = ++this.reactionId;
    this.set({ reactions: [...this.state.reactions, { id, emoji: emoji.slice(0, 8), name }].slice(-12) });
    window.setTimeout(() => this.set({ reactions: this.state.reactions.filter((r) => r.id !== id) }), 4000);
  }

  setHand(raised: boolean) {
    this.broadcast({ type: "raiseHand", payload: { state: raised, timestamp: Date.now() } });
    this.set({ handRaised: raised });
  }

  react(emoji: string) {
    this.broadcast({ type: "reaction", payload: { reaction: emoji } });
    this.float(emoji, "");
  }

  private broadcast(data: Any) {
    for (const sid of this.peers.keys()) this.sig?.send(sid, { to: sid, roomType: "video", ...data });
  }

  // ---- controls ----

  setMuted(muted: boolean) {
    this.state.local?.getAudioTracks().forEach((t) => (t.enabled = !muted));
    if (this.state.phase === "prejoin") return this.set({ muted });
    this.broadcast({ type: muted ? "mute" : "unmute", payload: { name: "audio" } });
    this.dc(muted ? "audioOff" : "audioOn");
    if (muted) this.dc("stoppedSpeaking");
    this.set({ muted });
  }

  setCamera(on: boolean) {
    const track = this.state.local?.getVideoTracks()[0];
    if (!track) return; // joined without a camera
    track.enabled = on;
    if (this.state.phase === "prejoin") return this.set({ cameraOn: on });
    rememberCamera(on);
    this.broadcast({ type: on ? "unmute" : "mute", payload: { name: "video" } });
    this.dc(on ? "videoOn" : "videoOff");
    this.set({ cameraOn: on });
  }

  /** The connections that send our camera and microphone. */
  private videoConnections() {
    return [this.publishers.video, ...[...this.peers.values()].map((p) => p.pcs.video)];
  }

  /** Blur or replace the camera background (also in the pre-join preview). */
  async setBackground(effect: CameraEffect) {
    await switchEffect(this.state.local, this.videoConnections(), effect);
    this.set({ local: this.state.local });
  }

  /** Background noise out of your microphone, or back in (also in the pre-join preview). */
  async setNoise(level: NoiseSuppression) {
    if (await switchNoise(this.state.local, this.videoConnections(), level, log)) log(`noise suppression: ${level}`);
    this.set({ local: this.state.local });
  }

  /** In the call: another microphone or camera (`null`: the system's), sent to everyone at once. */
  async switchDevice(kind: "audioinput" | "videoinput", id: string | null) {
    const local = this.state.local;
    const audio = kind === "audioinput";
    const old = audio ? local?.getAudioTracks()[0] : local?.getVideoTracks()[0];
    if (!local || !old) return;
    const want = id ? { deviceId: { exact: id } } : true;
    try {
      // Another camera opens at the quality in use.
      const level = this.quality?.level ?? cameraLevel();
      const opened = await navigator.mediaDevices.getUserMedia(audio ? { audio: want } : { video: cameraConstraints(level, id ? { exact: id } : undefined) });
      if (!audio) openedAt(opened.getVideoTracks()[0], level);
      const raw = (audio ? opened.getAudioTracks() : opened.getVideoTracks())[0]!;
      const track = audio ? await processMic(raw, currentNoise(), log) : await processCamera(raw);
      track.enabled = old.enabled;
      for (const pc of this.videoConnections()) {
        for (const sender of pc?.getSenders() ?? []) if (sender.track === old) await sender.replaceTrack(track).catch(() => {});
      }
      local.removeTrack(old);
      old.stop();
      local.addTrack(track);
      if (audio) {
        watchMic(raw);
        this.selfMeter?.();
        this.selfMeter = this.publishers.video ? sentMeter(this.publishers.video, this.onSpeaking) : speakingMeter(local, this.onSpeaking);
      }
      this.set({ local });
    } catch (e) {
      log(`couldn't switch the ${audio ? "microphone" : "camera"}: ${String(e)}`);
      this.set({ error: String(e) });
    }
  }

  async setSharing(on: boolean) {
    if (!this.sig) return;
    if (on) {
      const screen = await pickScreen(() => void this.setSharing(false));
      screen.getVideoTracks()[0]!.onended = () => void this.setSharing(false);
      // Out of the way while sharing, or the shared screen shows the call showing the screen…
      this.restoreAfterShare = !this.state.minimized;
      this.set({ screen, sharing: true, minimized: true });
      if (this.sig.mcu) {
        await this.publish("screen", screen);
        // The server can only offer the screen to others once it receives it.
        await connected(this.publishers.screen, 10_000);
      }
      for (const peer of this.peers.values()) this.sendScreenTo(peer);
    } else {
      this.state.screen?.getTracks().forEach((t) => t.stop());
      screenStopped();
      this.publishers.screen?.close();
      delete this.publishers.screen;
      for (const peer of this.peers.values()) { peer.pcs.screen?.close(); delete peer.pcs.screen; }
      this.broadcast({ type: "unshareScreen", roomType: "screen" });
      this.set({ screen: undefined, sharing: false, ...(this.restoreAfterShare ? { minimized: false } : {}) });
      this.restoreAfterShare = false;
    }
  }

  /**
   * Shows our shared screen to one participant. With the video server it's the server that
   * offers our screen to them, asked for with "sendoffer" (as Talk's web app does).
   */
  private sendScreenTo(peer: Peer) {
    if (!this.sig) return;
    if (this.sig.mcu) this.sig.send(peer.sid, { type: "sendoffer", roomType: "screen" });
    else void this.offerTo(peer, "screen");
    log(`sharing the screen with ${peer.name}`);
  }

  /** `why` goes into the log ("left the call (…)"). */
  async leave(why = "you hung up") {
    if (this.closed) return;
    this.closed = true;
    this.selfMeter?.();
    window.clearTimeout(this.statusTimer);
    for (const sid of [...this.peers.keys()]) this.dropPeer(sid);
    Object.values(this.publishers).forEach((pc) => pc?.close());
    this.state.local?.getTracks().forEach((t) => t.stop());
    this.state.screen?.getTracks().forEach((t) => t.stop());
    screenStopped();
    this.sig?.close();
    await this.api("DELETE", `/v4/call/${this.token}`).catch(() => {});
    await this.api("DELETE", `/v4/room/${this.token}/participants/active`).catch(() => {});
    log(`left the call (${why})`);
    this.set({ phase: "ended", local: undefined, screen: undefined });
  }

  /** In the log, a few seconds on: what arrives from them and whether it plays. */
  private checkSound(peer: Peer, pc: RTCPeerConnection, when = "") {
    soundCheck(pc, (s) => `sound check${when}, ${peer.name}: ${s.received ? `arriving (${kb(s.received)})` : "nothing arriving"}${peer.stream?.getAudioTracks().length ? "" : ", no sound in their stream"}${level(s.inLevel)}; ${playback(peer.stream)}`
      + (this.sig?.mcu ? "" : `; you: ${s.sent ? `sending (${kb(s.sent)})` : "nothing sent"}`));
  }

  /** The sound check again for everyone (after a layout change: the players are new). */
  recheckSound(when: string) {
    for (const peer of this.peers.values()) if (peer.pcs.video) this.checkSound(peer, peer.pcs.video, ` ${when}`);
  }

  setMinimized(minimized: boolean) {
    this.set({ minimized });
  }
}

/** In the log, for "they can't hear me": which microphone, and whether the system muted it. */
function watchMic(track: MediaStreamTrack) {
  log(`microphone: ${track.label || "unnamed"} (${track.readyState}${track.muted ? ", muted by the system" : ""})`);
  track.onmute = () => log(`microphone muted by the system: ${track.label}`);
  track.onunmute = () => log(`microphone back: ${track.label}`);
  track.onended = () => log(`microphone stopped: ${track.label}`);
}

/**
 * The camera picked now, or else the saved one (found by name if its id changed), at the quality
 * for a call just starting (videoQuality.ts); null: none.
 */
async function openCamera(cameraId?: string | null, effect = false): Promise<MediaStream | null> {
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
async function openMedia(video: boolean, micId?: string | null, cameraId?: string | null, effects = true): Promise<MediaStream> {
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
async function logSpeaker() {
  // macOS: call sound follows the Mac's output (see SpeakerPicker).
  const id = isMac ? null : currentSettings().speakerId;
  const devices = id ? await navigator.mediaDevices.enumerateDevices().catch(() => []) : [];
  log(`speaker: ${id ? devices.find((d) => d.kind === "audiooutput" && d.deviceId === id)?.label ?? "the one picked (not listed now)" : isMac ? "the Mac's sound output" : "system default"}`);
}

interface SoundStats { sent: number; received: number; outLevel?: number; inLevel?: number }

/**
 * In the log, for "I can't hear them" / "they can't hear me": a few seconds after connecting,
 * how much sound went each way, and how loud (0–1) it was.
 */
function soundCheck(pc: RTCPeerConnection, describe: (s: SoundStats) => string) {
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

const kb = (bytes: number) => `${Math.round(bytes / 1024)} kB`;
const level = (l?: number) => (l === undefined ? "" : `, level ${l.toFixed(2)}`);

/** Resolves when `pc` is connected, fails or `ms` have passed. */
function connected(pc: RTCPeerConnection | undefined, ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (!pc || pc.connectionState === "connected") return resolve();
    const timer = window.setTimeout(done, ms);
    function done() { window.clearTimeout(timer); pc!.removeEventListener("connectionstatechange", check); resolve(); }
    function check() { if (pc!.connectionState !== "connecting" && pc!.connectionState !== "new") done(); }
    pc.addEventListener("connectionstatechange", check);
  });
}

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
  setCamera: (on: boolean) => void;
  setSharing: (on: boolean) => void;
  setBackground: (effect: CameraEffect) => void;
  setNoise: (level: NoiseSuppression) => void;
  /** Pre-join: you agree to the call being recorded (when joining asks it). */
  setConsent: (agreed: boolean) => void;
  /** Start recording the call (video, or sound only) or stop it (`null`); moderators. */
  setRecording: (kind: "video" | "audio" | null) => void;
  setHand: (raised: boolean) => void;
  react: (emoji: string) => void;
  setMinimized: (minimized: boolean) => void;
  /** The sound check again, e.g. "after switching to speaker". */
  recheckSound: (when: string) => void;
  dismiss: () => void;
}

export const TalkCallsContext = createContext<TalkCallHost | null>(null);

// ---- Calls in their own window ----

const OWN_WINDOW = "trix.callOwnWindow";
const CAMERA_ON = "trix.callCameraOn";
/** Joining a running call: with the camera on or off, as you last were in a call (on at first). */
export const lastCameraOn = () => { try { return localStorage.getItem(CAMERA_ON) !== "0"; } catch { return true; } };
const rememberCamera = (on: boolean) => { try { localStorage.setItem(CAMERA_ON, on ? "1" : "0"); } catch { /* not kept */ } };
export const callsInOwnWindow = () => { try { return localStorage.getItem(OWN_WINDOW) === "1"; } catch { return false; } };
export const setCallsInOwnWindow = (on: boolean) => { try { localStorage.setItem(OWN_WINDOW, on ? "1" : "0"); } catch { /* not kept */ } };

/** What a call's webview gets to start with. */
export interface CallWindowParams {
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
}

/** What the rest of the app sees of a Talk call: the call itself runs in a webview of its own. */
export interface TalkCallHost {
  call: { conversation: string; phase: TalkCallState["phase"] } | null;
  start: (conversation: string, video: boolean, silent?: boolean, phone?: boolean) => void;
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
  // Minimised in the app, the call's card stays clear of the message box and headers.
  useCardInsets(isLive && !!inCall, (insets) => void backend.callCardInsets(insets).catch(() => {}));
  return {
    call: inCall ? { conversation: inCall, phase: "connected" } : null,
    start: (conversation, video, silent, phone) => {
      if (inCall) return void backend.focusCallWindow();
      setInCall(conversation);
      const params: CallWindowParams = { conversation, ...describe(conversation), video, silent, docked: !callsInOwnWindow(), phone };
      void backend.openCallWindow(JSON.stringify(params), params.name, params.docked).catch((e) => { setInCall(null); onError(String(e)); });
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
    setCamera: (on) => current.current?.setCamera(on),
    setSharing: (on) => void current.current?.setSharing(on).catch((e) => onError(String(e))),
    setBackground: (effect) => void current.current?.setBackground(effect).catch((e) => onError(String(e))),
    setNoise: (level) => void current.current?.setNoise(level).catch((e) => onError(String(e))),
    setConsent: (agreed) => current.current?.setConsent(agreed),
    setRecording: (kind) => void current.current?.setRecording(kind).catch((e) => onError(String(e))),
    setHand: (raised) => current.current?.setHand(raised),
    react: (emoji) => current.current?.react(emoji),
    setMinimized: (m) => current.current?.setMinimized(m),
    recheckSound: (when) => current.current?.recheckSound(when),
    dismiss: () => { current.current = null; setCall(null); },
  };
}
