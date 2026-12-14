// Talk group calls in Trixcomm's own call screen.
//
// Membership (joining the conversation and the call) and the signalling settings go
// through Talk's REST API via the host (`backend.callApi`). Signalling then runs either
// over the high-performance backend (HPB: a WebSocket, with or without an MCU/video server)
// or over Talk's built-in signalling (HTTP polling). Media is WebRTC in this webview.
//
// Message shapes follow Talk's own web client: data { to, type, roomType, sid, payload }.
// Every step is logged (backend.logUi) so problems can be traced on the real server.
import { backend } from "./backend";
import { currentSettings } from "./settings";
import { applyCameraLevel, cameraConstraints, cameraLevel, incomingLayer, openedAt, type CameraLevel } from "./videoQuality";
import { currentEffect, processCamera, rawCamera, switchEffect, type CameraEffect } from "./cameraEffects";
import { currentNoise, processMic, switchNoise, type NoiseSuppression } from "./noiseSuppression";
import { pickScreen, screenStopped } from "./screenShare";
import { ShareSession, type ShareTransport } from "./shareSession";
import type { DrawAccess, RemoteStroke } from "./drawing";
import { playCallCue } from "./ringtone";
import { store, stored } from "./localStore";
import { connected, engines, kb, level, log, logSpeaker, openMedia, playback, sentMeter, soundCheck, speakingMeter, watchMic } from "./callMedia";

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
  /**
   * Whether we may draw on their shared screen (they share with Trixcomm): "ask" first, "asked"
   * and waiting, "yes"; undefined: not at all.
   */
  canDraw?: "ask" | "asked" | "yes";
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
  /** You may add people to this conversation: a moderator, or anyone in a 1:1 (it becomes a new group). */
  canAdd?: boolean;
  /** You may mute others' microphones: an owner or moderator, as in Talk's apps. */
  canMute?: boolean;
  /** A moderator just muted your microphone: who ("" when unknown), and when. */
  mutedBy?: { name: string; at: number };
  /** A 1:1 conversation: adding people carries the call on in a new group conversation. */
  direct?: boolean;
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
  /** Their shared screen: who may draw on it as they last told, and whether we asked. */
  drawAccess?: DrawAccess;
  drawAllowed?: boolean;
  drawAsked?: boolean;
}

interface Signaling {
  ownSid: string;
  mcu: boolean;
  send: (to: string, data: Any) => void;
  /** Talk's moderator messages ("forceMute"); the signalling server passes them on from moderators only. */
  control: (to: string, data: Any) => void;
  close: () => void;
}

/** Whether we may draw on a peer's shared screen, from what they told us. */
function canDrawOn(p: { drawAccess?: DrawAccess; drawAllowed?: boolean; drawAsked?: boolean }): TalkPeerView["canDraw"] {
  if (!p.drawAccess || p.drawAccess === "off") return undefined;
  if (p.drawAccess === "anyone" || p.drawAllowed) return "yes";
  return p.drawAsked ? "asked" : "ask";
}

export class TalkCall {
  state: TalkCallState;
  /** Your screen share while it lasts: drawing by others, pause, switching screens (shareSession.ts). */
  private share?: ShareSession;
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
    this.state = { ...this.state, ...patch, peers: [...this.peers.values()].map(({ sid, name, userId, stream, screen, audioOn, videoOn, speaking, handRaised, ...p }) => ({ sid, name, userId, stream, screen, audioOn, videoOn, speaking, handRaised, canDraw: canDrawOn(p) })) };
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
        control: (to, data) => out({ type: "control", control: { recipient: { type: "session", sessionid: to }, data } }),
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
          case "control":
            void this.onData(msg.control.sender?.sessionid, { type: "control", payload: msg.control.data });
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
      // As Talk's web app sends them here: an ordinary message of type "control".
      control: (to, data) => sig.send(to, { type: "control", roomType: "video", payload: data }),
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
    if (data.type === "control") return this.onControl(sid, data.payload);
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
        peer.drawAccess = undefined;
        peer.drawAllowed = peer.drawAsked = false;
        this.set({});
        break;
      // Drawing on a shared screen, between Trixcomm apps (Talk's own apps ignore it; they see
      // the drawings in the shared screen itself).
      case "trixDraw":
        this.onDraw(peer, data.payload ?? {});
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
    // Type 1: one-to-one. Owners, moderators and guest moderators may add people elsewhere.
    const direct = Number(room?.type) === 1;
    if (direct) this.partner = { id: String(room?.name ?? ""), name: String(room?.displayName ?? room?.name ?? "") };
    const canAdd = !room?.remoteServer && (direct || [1, 2, 6].includes(Number(room?.participantType)));
    if (direct !== !!this.state.direct || canAdd !== !!this.state.canAdd) this.set({ direct, canAdd });
    // Owners and moderators, as Talk's apps allow it (not guest moderators).
    const canMute = [1, 2].includes(Number(room?.participantType));
    if (canMute !== !!this.state.canMute) this.set({ canMute });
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

  /** The other person in a 1:1 (its room name is their user id). */
  private partner: { id: string; name: string } | null = null;

  /**
   * Adds people to the call. In a group conversation they're added to it and rung (moderators).
   * In a 1:1 a new group conversation is made for everyone, linked to this one as Talk's own app
   * does it, and its key returned: the call carries on there, where joining rings them all.
   */
  async addPeople(people: { userId: string; name: string }[]): Promise<string | null> {
    if (!people.length) return null;
    if (!this.state.direct) {
      for (const p of people) await this.api("POST", `/v4/room/${this.token}/participants`, { newParticipant: p.userId, source: "users" });
      log(`added ${people.length} to the conversation`);
      const list: Any[] = await this.api("GET", `/v4/room/${this.token}/participants`).catch(() => []);
      for (const p of people) {
        const attendee = list.find((a) => a.actorType === "users" && a.actorId === p.userId);
        if (attendee?.attendeeId) await this.api("POST", `/v4/call/${this.token}/ring/${attendee.attendeeId}`).catch((e) => log(`couldn't ring ${p.name}: ${String(e)}`));
      }
      return null;
    }
    const partner = this.partner;
    if (!partner?.id) throw new Error("the other person in this call isn't known");
    const roomName = [partner.name, ...people.map((p) => p.name)].join(", ").slice(0, 255);
    const create = (linked: boolean) => this.api("POST", "/v4/room", { roomType: "2", roomName, ...(linked ? { objectType: "extended_conversation", objectId: this.token } : {}) });
    // Linked to this 1:1 where the server knows that (Talk 20 on); else a plain group.
    const room = await create(true).catch((e) => { log(`couldn't link the new conversation (${String(e)}); a plain group instead`); return create(false); });
    const token = String(room?.token ?? "");
    if (!token) throw new Error("Talk made no conversation");
    for (const id of [partner.id, ...people.map((p) => p.userId)]) {
      await this.api("POST", `/v4/room/${token}/participants`, { newParticipant: id, source: "users" }).catch((e) => log(`couldn't add ${id}: ${String(e)}`));
    }
    log(`new group conversation for ${people.length + 2}; the call moves there`);
    return `${this.state.account}|${token}`;
  }

  setHand(raised: boolean) {
    this.broadcast({ type: "raiseHand", payload: { state: raised, timestamp: Date.now() } });
    this.set({ handRaised: raised });
  }

  react(emoji: string) {
    this.broadcast({ type: "reaction", payload: { reaction: emoji } });
    this.float(emoji, "");
  }

  // ---- drawing on a shared screen ----

  private onDraw(peer: Peer, p: Any) {
    if (p.kind === "access") {
      // The sharer says who may draw.
      peer.drawAccess = p.access === "ask" || p.access === "anyone" ? p.access : "off";
      peer.drawAllowed = Array.isArray(p.allowed) && p.allowed.includes(this.sig?.ownSid);
      if (peer.drawAllowed || peer.drawAccess !== "ask") peer.drawAsked = false;
      this.set({});
      return;
    }
    // To us, sharing: someone asks, draws or clears what they drew.
    if (this.state.sharing) this.share?.fromViewer(peer.sid, peer.name, p);
  }

  /** The share on its connections: the video server's (one), or each peer's (peer to peer). */
  private shareTransport(): ShareTransport {
    return {
      announce: (access, allowed, to) => {
        const data = { type: "trixDraw", payload: { kind: "access", access, allowed: [...allowed] } };
        if (to) this.sig?.send(to, { to, roomType: "video", ...data });
        else this.broadcast(data);
      },
      replaceTrack: async (old, track) => {
        const pcs = [this.publishers.screen, ...[...this.peers.values()].map((p) => p.pcs.screen)];
        for (const pc of pcs) for (const sender of pc?.getSenders() ?? []) if (sender.track === old) await sender.replaceTrack(track).catch(() => {});
      },
      screenChanged: (screen) => this.set({ screen }),
      stop: () => void this.setSharing(false),
      log,
    };
  }

  /** Viewing someone's shared screen: ask to draw on it. */
  askToDraw(sid: string) {
    const peer = this.peers.get(sid);
    if (!peer) return;
    peer.drawAsked = true;
    this.sig?.send(sid, { to: sid, roomType: "video", type: "trixDraw", payload: { kind: "ask" } });
    this.set({});
  }

  /** A stroke (or part of one) on someone's shared screen, or "clear" for all of ours. */
  sendDraw(sid: string, payload: RemoteStroke | { kind: "clear" }) {
    this.sig?.send(sid, { to: sid, roomType: "video", type: "trixDraw", payload });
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

  /**
   * Mutes someone's microphone (owners and moderators), as Talk's apps do: "forceMute" to everyone
   * in the call, so they mute themselves and the others show them muted at once.
   */
  muteOther(sid: string) {
    const peer = this.peers.get(sid);
    if (!peer || !this.sig || !this.state.canMute) return;
    for (const to of this.peers.keys()) this.sig.control(to, { action: "forceMute", peerId: sid });
    peer.audioOn = false;
    peer.speaking = false;
    log(`muted ${peer.name}`);
    this.set({});
  }

  /** A moderator muted someone: us (the microphone goes off, and the screen says who), or another. */
  private onControl(from: string, payload: Any) {
    if (payload?.action !== "forceMute") return;
    const target = String(payload.peerId ?? "");
    if (target === this.sig?.ownSid || target === this.nextcloudSid) {
      if (this.state.muted) return;
      const name = this.peers.get(from)?.name ?? this.names.get(from) ?? "";
      log(`muted by ${name || "a moderator"}`);
      this.setMuted(true);
      this.set({ mutedBy: { name, at: Date.now() } });
      return;
    }
    const peer = this.peers.get(target);
    if (!peer) return;
    peer.audioOn = false;
    peer.speaking = false;
    this.set({});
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
      this.share = new ShareSession(screen, this.shareTransport());
      this.share.tell();
    } else {
      this.share?.stop();
      this.share = undefined;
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
    this.share?.tell(peer.sid);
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
    this.share?.stop();
    this.share = undefined;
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

// ---- Calls in their own window ----

const OWN_WINDOW = "trix.callOwnWindow";
const CAMERA_ON = "trix.callCameraOn";
/** Joining a running call: with the camera on or off, as you last were in a call (on at first). */
export const lastCameraOn = () => stored(CAMERA_ON) !== "0";
const rememberCamera = (on: boolean) => store(CAMERA_ON, on ? "1" : "0");
export const callsInOwnWindow = () => stored(OWN_WINDOW) === "1";
export const setCallsInOwnWindow = (on: boolean) => store(OWN_WINDOW, on ? "1" : "0");
