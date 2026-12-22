import { useEffect, useRef, useState } from "react";
import { ContextMenu } from "./ContextMenu";
import { showInFiles } from "./filesNav";
import { formatDuration } from "./voice";
import { ACCOUNTS_CHANGED, backend, isLive, mediaUrl } from "./backend";
import type { Message } from "./types";
import { t } from "./i18n";
import { useEscape } from "./hooks";

type Media = NonNullable<Message["media"]>;

export interface MediaActions {
  view: (media: Media) => void;
  menu: (media: Media, x: number, y: number) => void;
}

/** The most a picture takes in a bubble (a video a little wider, for its controls). */
const MAX_W = 360, MAX_H = 320, VIDEO_W = 420;

/** Pictures that failed to load (deleted, gone from the server), by address, and when; the app
 *  answers them as missing for ten minutes too, so they aren't fetched on every redraw. */
const missing = new Map<string, number>();
const isMissing = (src: string) => Date.now() - (missing.get(src) ?? 0) < 600_000;

/** QR codes found in pictures, by account/media: their text ("" unreadable), or null for none. */
const qrFound = new Map<string, string | null>();
const qrWaiting = new Map<string, Promise<string | null>>();
let qrQueue: Promise<unknown> = Promise.resolve();
/** Pictures with a QR code you chose to see anyway (this session). */
const qrShown = new Set<string>();

/** Looks for a QR code in a picture, one picture at a time. */
function checkQr(account: string, id: string): Promise<string | null> {
  const key = `${account}/${id}`;
  let p = qrWaiting.get(key);
  if (!p) {
    p = qrQueue.then(() => backend.qrInMedia(account, id)).catch(() => null).then((found) => { qrFound.set(key, found); return found; });
    qrQueue = p;
    qrWaiting.set(key, p);
  }
  return p;
}

/** A QR code in this picture still hidden behind its warning: its text, else null. */
function useQr(account: string, media: Media): [string | null, () => void] {
  const key = `${account}/${media.id}`;
  const check = isLive && media.kind === "image";
  const [found, setFound] = useState<string | null>(() => qrFound.get(key) ?? null);
  const [shown, setShown] = useState(() => qrShown.has(key));
  useEffect(() => {
    if (!check || qrFound.has(key)) return;
    let live = true;
    void checkQr(account, media.id).then((f) => live && setFound(f));
    return () => { live = false; };
  }, [key, check]); // eslint-disable-line react-hooks/exhaustive-deps
  return [found !== null && !shown ? found : null, () => { qrShown.add(key); setShown(true); }];
}

/** Image, sticker or file chip inside a message bubble; `cell`: one picture in a gallery. */
export function MediaBody({ media, account, actions, cell }: { media: Media; account: string; actions: MediaActions; cell?: boolean }) {
  const url = mediaUrl(account, media.id);
  // Once loaded, its own width (scaled to fit): the bubble then wraps the picture, instead of
  // stretching to the full size of, say, a wide screenshot.
  const [width, setWidth] = useState<number | null>(null);
  const [failed, setFailed] = useState(() => !!url && isMissing(url));
  // An account coming back (its server was down): try once more.
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!failed || !url) return;
    const again = () => { missing.delete(url); setFailed(false); setRetry((n) => n + 1); };
    window.addEventListener(ACCOUNTS_CHANGED, again);
    return () => window.removeEventListener(ACCOUNTS_CHANGED, again);
  }, [failed, url]);
  const src = url && retry ? `${url}?retry=${retry}` : url;
  const [qr, showQr] = useQr(account, media);
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    actions.menu(media, e.clientX, e.clientY);
  };
  if ((media.kind === "image" || media.kind === "sticker") && src && failed) {
    return (
      <span className="msg-missing" title={media.name} onContextMenu={onContextMenu}>
        <MissingPictureIcon />
        {t("media.missing")}
      </span>
    );
  }
  if ((media.kind === "image" || media.kind === "sticker") && src) {
    const img = (
      <img className={`${media.kind === "sticker" ? "msg-sticker" : "msg-image"} ${qr !== null ? "qr-blurred" : ""}`} src={src} alt={media.name} loading="lazy"
        style={!cell && width ? { width } : undefined}
        onLoad={(e) => {
          const img = e.currentTarget;
          if (!cell && media.kind === "image" && img.naturalWidth) setWidth(Math.round(img.naturalWidth * Math.min(1, MAX_W / img.naturalWidth, MAX_H / img.naturalHeight)));
        }}
        onError={() => { missing.set(url!, Date.now()); setFailed(true); }}
        onClick={() => (qr === null ? actions.view(media) : undefined)} onContextMenu={onContextMenu} role="button" tabIndex={0} />
    );
    if (qr === null) return img;
    // A QR code: blurred, saying where it leads, until you choose to see it.
    return (
      <span className={`qr-guard ${cell ? "cell" : ""}`}>
        {img}
        <span className="qr-warning" role="alert">
          <b>⚠️ {t("qr.title")}</b>
          {!cell && <span>{t("qr.hint")}</span>}
          {!cell && qr && <span className="qr-target" title={qr}>{t("qr.leadsTo", { target: qr.length > 80 ? `${qr.slice(0, 80)}…` : qr })}</span>}
          <button className="btn small" title={cell && qr ? t("qr.leadsTo", { target: qr }) : undefined} onClick={(e) => { e.stopPropagation(); showQr(); }}>{t("qr.show")}</button>
        </span>
      </span>
    );
  }
  if (media.kind === "video" && src) return <VideoBody media={media} account={account} onContextMenu={onContextMenu} />;
  if (media.kind === "audio" && src && media.voice) {
    return <VoicePlayer src={mediaUrl(account, media.id, undefined, media.mime)!} voice={media.voice} onContextMenu={onContextMenu} />;
  }
  if (media.kind === "audio" && src) {
    return (
      <span className="msg-audio" onContextMenu={onContextMenu}>
        <span className="audio-name">🎵 {media.name}</span>
        <audio src={mediaUrl(account, media.id, undefined, media.mime)} controls preload="metadata" />
      </span>
    );
  }
  return (
    <button className="file-chip" title={t("media.open")} onClick={() => isLive && backend.openMedia(account, media.id, media.name)} onContextMenu={onContextMenu}>
      📎 {media.name}
    </button>
  );
}

/**
 * A video in a bubble. One this computer's player gives up on (an MKV on a Mac) shows its name and
 * opens in the computer's own app instead (VLC, IINA, …). Always tried first: canPlayType says no
 * to some that play (an iPhone's .mov on Windows).
 */
function VideoBody({ media, account, onContextMenu }: { media: Media; account: string; onContextMenu: (e: React.MouseEvent) => void }) {
  const [unplayable, setUnplayable] = useState(false);
  // Its own size scaled to fit, once known (the widest until then): the bubble then wraps the video
  // instead of stretching to the full width of the chat around it.
  const [width, setWidth] = useState<number | null>(null);
  if (unplayable) {
    return (
      <span className="msg-video-unplayable" onContextMenu={onContextMenu}>
        <span className="file-chip">🎬 {media.name}</span>
        <span className="muted">{t("media.videoCantPlay")}</span>
        <button className="btn small" onClick={() => isLive && void backend.openMedia(account, media.id, media.name).catch((e) => alert(String(e)))}>{t("media.openInApp")}</button>
      </span>
    );
  }
  return (
    <video className="msg-video" src={`${mediaUrl(account, media.id, undefined, media.mime)}#t=0.1`} controls preload="metadata" onContextMenu={onContextMenu}
      style={{ width: width ?? VIDEO_W }}
      onLoadedMetadata={(e) => {
        const { videoWidth: w, videoHeight: h } = e.currentTarget;
        if (w && h) setWidth(Math.round(w * Math.min(1, VIDEO_W / w, MAX_H / h)));
      }}
      // 3: it can't be decoded, 4: the format isn't supported (not 2: the network, which may come back).
      onError={(e) => { const code = e.currentTarget.error?.code; if (code === 3 || code === 4) setUnplayable(true); }} />
  );
}

/**
 * A picture full size, with ‹ › (and the arrow keys) through the other pictures of the chat: the
 * rest of a set sent together, and the ones before and after it.
 */
export function Lightbox({ media, account, onClose, onNotice, pictures = [] }: {
  media: Media; account: string; onClose: () => void; onNotice: (m: string) => void;
  /** The chat's pictures in order (this one among them); without them only this one is shown. */
  pictures?: Media[];
}) {
  useEscape(onClose);
  const list = pictures.some((p) => p.id === media.id) ? pictures : [media];
  const [index, setIndex] = useState(() => Math.max(0, list.findIndex((p) => p.id === media.id)));
  const shown = list[Math.min(index, list.length - 1)] ?? media;
  const step = (by: number) => setIndex((i) => Math.max(0, Math.min(list.length - 1, i + by)));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "ArrowRight") step(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [list.length]); // eslint-disable-line react-hooks/exhaustive-deps
  // The neighbours load while this one is looked at.
  useEffect(() => {
    for (const n of [list[index + 1], list[index - 1]]) if (n) new Image().src = mediaUrl(account, n.id) ?? "";
  }, [index]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="lightbox gallery" onClick={onClose}>
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <span className="lightbox-name">{shown.name}</span>
        {list.length > 1 && <span className="gallery-count">{t("gallery.count", { n: index + 1, total: list.length })}</span>}
        <button className="btn small" onClick={() => save(account, shown, onNotice)}>{t("media.saveAs")}</button>
        <button className="btn small" onClick={() => backend.openMedia(account, shown.id, shown.name).catch((e) => onNotice(String(e)))}>{t("media.openInApp")}</button>
        <button className="icon-btn" title={t("common.closeEsc")} onClick={onClose}>✕</button>
      </div>
      {index > 0 && <button className="gallery-nav prev" title={t("gallery.previous")} onClick={(e) => { e.stopPropagation(); step(-1); }}>‹</button>}
      <img key={shown.id} src={mediaUrl(account, shown.id)} alt={shown.name} onClick={(e) => e.stopPropagation()} />
      {index < list.length - 1 && <button className="gallery-nav next" title={t("gallery.next")} onClick={(e) => { e.stopPropagation(); step(1); }}>›</button>}
    </div>
  );
}

export function MediaMenu({ media, account, x, y, onView, onClose, onNotice }: {
  media: Media; account: string; x: number; y: number; onView: () => void; onClose: () => void; onNotice: (m: string) => void;
}) {
  useEffect(() => {
    const close = () => onClose();
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [onClose]);

  const isImage = media.kind === "image" || media.kind === "sticker";
  const place = cloudPath(media.id);
  return (
    <ContextMenu x={x} y={y}>
      {isImage && <button className="menu-item" onClick={() => { onView(); onClose(); }}>{t("media.view")}</button>}
      <button className="menu-item" onClick={() => { save(account, media, onNotice); onClose(); }}>{t("media.saveAs")}</button>
      <button className="menu-item" onClick={() => { backend.openMedia(account, media.id, media.name).catch((e) => onNotice(String(e))); onClose(); }}>{t("media.openDefault")}</button>
      {place && <button className="menu-item" onClick={() => { showInFiles(account, place); onClose(); }}>{t("files.showInFiles")}</button>}
    </ContextMenu>
  );
}

/** A Talk file message's place in your own files ("file:<id>:<path>"), for Show in Files. */
function cloudPath(id: string): string | null {
  const rest = id.startsWith("file:") ? id.slice(5) : null;
  const path = rest?.slice(rest.indexOf(":") + 1).replace(/^\/+/, "");
  return isLive && rest?.includes(":") && path ? `/${path}` : null;
}

function save(account: string, media: Media, onNotice: (m: string) => void) {
  if (!isLive) return onNotice(t("desktopOnly.saveFiles"));
  backend.saveMedia(account, media.id, media.name).catch((e) => onNotice(String(e)));
}

/** Which media is in the lightbox / context menu, shared by main chat and thread panel. */
export function useMediaUi() {
  const [viewing, setViewing] = useState<Media | null>(null);
  const [menu, setMenu] = useState<{ media: Media; x: number; y: number } | null>(null);
  const actions: MediaActions = { view: setViewing, menu: (media, x, y) => setMenu({ media, x, y }) };
  return { viewing, setViewing, menu, setMenu, actions };
}

/** Voice message: play/pause, waveform bars that fill as it plays (click to jump), time. */
function VoicePlayer({ src, voice, onContextMenu }: { src: string; voice: { durationMs: number; waveform: number[] }; onContextMenu: (e: React.MouseEvent) => void }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const duration = voice.durationMs / 1000 || audio.current?.duration || 0;
  // Older clients send no waveform; draw a flat line of bars then.
  const bars = voice.waveform.length ? resample(voice.waveform, 48) : Array.from({ length: 48 }, () => 0.3);
  const progress = duration ? at / duration : 0;
  const toggle = () => {
    const el = audio.current;
    if (!el) return;
    if (el.paused) void el.play(); else el.pause();
  };
  const seek = (e: React.MouseEvent<HTMLSpanElement>) => {
    const el = audio.current;
    if (!el || !duration) return;
    const rect = e.currentTarget.getBoundingClientRect();
    el.currentTime = ((e.clientX - rect.left) / rect.width) * duration;
    setAt(el.currentTime);
  };
  return (
    <span className="voice-player" onContextMenu={onContextMenu}>
      <button className="voice-play" title={playing ? t("voice.pause") : t("voice.play")} onClick={toggle}>{playing ? "❚❚" : "▶"}</button>
      <span className="voice-bars" onClick={seek} role="slider" tabIndex={0} aria-label={t("voice.position")} aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(at)}
        onKeyDown={(e) => {
          // Arrow keys: 5 seconds back or on.
          const el = audio.current;
          const step = e.key === "ArrowLeft" || e.key === "ArrowDown" ? -5 : e.key === "ArrowRight" || e.key === "ArrowUp" ? 5 : 0;
          if (!el || !step) return;
          e.preventDefault();
          el.currentTime = Math.min(duration, Math.max(0, el.currentTime + step));
          setAt(el.currentTime);
        }}>
        {bars.map((v, i) => <span key={i} className={i / bars.length < progress ? "played" : ""} style={{ height: `${Math.max(12, v * 100)}%` }} />)}
      </span>
      <span className="voice-time">{formatDuration((playing || at ? at : duration) * 1000)}</span>
      <audio ref={audio} src={src} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setAt(0); }} onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)} />
    </span>
  );
}

function resample(values: number[], n: number): number[] {
  return Array.from({ length: n }, (_, i) => {
    const from = Math.floor((i / n) * values.length);
    const to = Math.max(from + 1, Math.floor(((i + 1) / n) * values.length));
    const slice = values.slice(from, to);
    return slice.reduce((a, b) => Math.max(a, b), 0);
  });
}

/** A picture frame with a slash through it. */
function MissingPictureIcon() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="M21 16l-5-5-8 8" />
      <path d="M3 3l18 18" />
    </svg>
  );
}
