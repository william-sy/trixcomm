// Your screen share in a call, the same for Talk and Matrix: who may draw on it (the sharing bar's
// choice, someone asking, your answer), their strokes onto the drawing layer, a screenshot,
// pausing it (the others see the last picture, marked paused) and switching to another screen
// without stopping. The call engine only says how its connections carry the share.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DrawAccess } from "./drawing";
import { pickScreen, wholeScreen } from "./screenShare";
import { onSnapshotAsked } from "./snapshot";
import { currentSettings } from "./settings";
import { t } from "./i18n";

/** What the call engine does for the share. */
export interface ShareTransport {
  /** Tells the viewers who may draw: everyone, or (`to`) one who just came in. */
  announce: (access: DrawAccess, allowed: Set<string>, to?: string) => void;
  /** Puts `track` in the place of `old` on every connection that sends the share. */
  replaceTrack: (old: MediaStreamTrack, track: MediaStreamTrack) => Promise<void>;
  /** The share shows another screen now (switched). */
  screenChanged: (screen: MediaStream) => void;
  /** Stop sharing (the new screen's own Stop, or its window closed). */
  stop: () => void;
  log: (message: string) => void;
}

const relay = (event: string, payload: unknown) => void invoke("share_relay", { event, payload }).catch(() => {});

export class ShareSession {
  private access: DrawAccess = currentSettings().othersDraw ?? "ask";
  private allowed = new Set<string>();
  private events: Promise<() => void>[] = [];
  /** Paused: the still picture sent instead, and what keeps it coming. */
  private paused: { track: MediaStreamTrack; timer: number } | null = null;

  constructor(private screen: MediaStream, private transport: ShareTransport) {
    this.events = [
      onSnapshotAsked(() => this.screen),
      listen<{ access: DrawAccess }>("trix://draw-access", (e) => {
        this.access = e.payload.access;
        if (this.access === "off") this.allowed.clear();
        transport.log(`others may draw on the shared screen: ${this.access}`);
        this.tell();
      }),
      listen<{ sid: string; allow: boolean }>("trix://draw-answer", (e) => {
        if (e.payload.allow) this.allowed.add(e.payload.sid);
        else this.allowed.delete(e.payload.sid);
        this.tell();
        // Taken back: what they drew goes too.
        if (!e.payload.allow) relay("trix://remote-draw", { kind: "clear", from: e.payload.sid });
      }),
      listen<{ paused: boolean }>("trix://share-pause", (e) => void this.setPaused(e.payload.paused)),
      listen("trix://share-switch", () => void this.switchScreen()),
    ];
  }

  /** Who may draw, said again (`to`: one viewer who just came in). */
  tell(to?: string) {
    this.transport.announce(wholeScreen ? this.access : "off", this.allowed, to);
  }

  /** A viewer's message: asking to draw, a stroke, or clearing theirs. */
  fromViewer(id: string, name: string, p: Record<string, unknown>) {
    if (!wholeScreen || this.access === "off") return;
    if (p.kind === "ask") {
      if (this.access === "anyone" || this.allowed.has(id)) return this.tell();
      this.transport.log(`${name} asks to draw on the shared screen`);
      return relay("trix://draw-ask", { sid: id, name });
    }
    if (this.access !== "anyone" && !this.allowed.has(id)) return;
    if (p.kind === "stroke" || p.kind === "clear") relay("trix://remote-draw", { ...p, from: id, name });
  }

  /**
   * Pausing: the others keep seeing the last picture, darkened and marked paused, while you do
   * something they shouldn't see; resuming sends the screen again.
   */
  async setPaused(on: boolean) {
    const live = this.screen.getVideoTracks()[0];
    if (!live || on === !!this.paused) return relay("trix://share-paused", { paused: !!this.paused });
    if (on) {
      const still = await stillOf(live);
      await this.transport.replaceTrack(live, still.track);
      this.paused = still;
      this.transport.log("screen share paused");
    } else if (this.paused) {
      await this.transport.replaceTrack(this.paused.track, live);
      window.clearInterval(this.paused.timer);
      this.paused.track.stop();
      this.paused = null;
      this.transport.log("screen share resumed");
    }
    relay("trix://share-paused", { paused: !!this.paused });
  }

  /** Another screen (or window) in the share's place, without stopping it. */
  async switchScreen() {
    const old = this.screen.getVideoTracks()[0];
    let next: MediaStream;
    try {
      next = await pickScreen(() => this.transport.stop());
    } catch {
      return; // the picker was closed: the share carries on as it was
    }
    const track = next.getVideoTracks()[0];
    if (!old || !track) return;
    if (this.paused) await this.setPaused(false);
    await this.transport.replaceTrack(old, track);
    old.onended = null;
    old.stop();
    track.onended = () => this.transport.stop();
    this.screen = next;
    this.transport.screenChanged(next);
    this.transport.log("switched to another screen");
    this.tell();
  }

  /** Sharing stopped: nobody may draw, the bar's events go. */
  stop() {
    this.events.forEach((off) => void off.then((f) => f()));
    this.events = [];
    if (this.paused) { window.clearInterval(this.paused.timer); this.paused.track.stop(); this.paused = null; }
    this.allowed.clear();
    this.transport.announce("off", this.allowed);
  }
}

/** The last picture of a screen as a video track, darkened with "Paused" on it, kept coming. */
async function stillOf(track: MediaStreamTrack): Promise<{ track: MediaStreamTrack; timer: number }> {
  const video = document.createElement("video");
  video.muted = true;
  video.srcObject = new MediaStream([track]);
  await video.play().catch(() => {});
  if (!video.videoWidth) await new Promise<void>((resolve) => { video.onloadeddata = () => resolve(); window.setTimeout(resolve, 1000); });
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth || 1280;
  canvas.height = video.videoHeight || 720;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  video.srcObject = null;
  const picture = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const paint = () => {
    ctx.putImageData(picture, 0, 0);
    ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const size = Math.round(canvas.height / 14);
    ctx.font = `600 ${size}px -apple-system, "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#fff";
    ctx.fillText(`⏸ ${t("share.paused")}`, canvas.width / 2, canvas.height / 2);
  };
  paint();
  const out = canvas.captureStream(2).getVideoTracks()[0]!;
  // A canvas that doesn't change may stop sending frames: drawn again now and then.
  const timer = window.setInterval(paint, 1000);
  return { track: out, timer };
}
