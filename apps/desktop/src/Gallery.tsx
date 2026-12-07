import { useEffect, useRef, useState } from "react";
import { backend, mediaUrl, pickedUrl } from "./backend";
import { RichText } from "./RichText";
import { t } from "./i18n";
import type { CloudFile } from "./types";
import { folderCover, songTags, type SongTags, type TimedLine } from "./albumArt";
import { useEscape } from "./hooks";

// Pictures, videos, PDFs, sound and text files from Nextcloud Files in the app's own viewer, with
// ‹ › (and the arrow keys) through the others in the list they were opened from.

const ext = (f: CloudFile) => f.name.toLowerCase().split(".").pop() ?? "";
export const isPicture = (f: CloudFile) => !f.dir && (/^image\/(jpeg|png|gif|webp|heic|heif|bmp|tiff|avif|jxl)$/.test(f.mime ?? "") || ext(f) === "jxl");
export const isVideo = (f: CloudFile) => !f.dir && /^video\//.test(f.mime ?? "");
const isPdf = (f: CloudFile) => !f.dir && (f.mime === "application/pdf" || ext(f) === "pdf");
const isAudio = (f: CloudFile) => !f.dir && (/^audio\//.test(f.mime ?? "") || ["mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac"].includes(ext(f)));
const isMarkdown = (f: CloudFile) => !f.dir && (f.mime === "text/markdown" || ["md", "markdown"].includes(ext(f)));
/** Text up to this size is shown; a bigger log opens on the computer. */
const TEXT_MAX = 2_000_000;
const isText = (f: CloudFile) => !f.dir && f.size <= TEXT_MAX && (isMarkdown(f) || f.mime === "text/plain"
  || ["txt", "log", "csv", "json", "xml", "yaml", "yml", "ini", "conf"].includes(ext(f)));
/** Shown in the viewer rather than opened in Nextcloud. */
export const inGallery = (f: CloudFile) => isPicture(f) || isVideo(f) || isPdf(f) || isAudio(f) || isText(f);

const media = (f: CloudFile) => `file:${f.fileId ?? ""}:${f.path}`;

export function Gallery({ account, files, start, onClose, onDownload, onOpenLocal, onOpenWeb }: {
  account: string;
  /** The pictures and videos of the list, in its order. */
  files: CloudFile[];
  start: number;
  onClose: () => void;
  onDownload: (f: CloudFile) => void;
  onOpenLocal: (f: CloudFile) => void;
  onOpenWeb: (f: CloudFile) => void;
}) {
  const [index, setIndex] = useState(start);
  const f = files[Math.min(index, files.length - 1)];
  useEscape(onClose);
  const step = (by: number) => setIndex((i) => Math.max(0, Math.min(files.length - 1, i + by)));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") step(-1);
      else if (e.key === "ArrowRight") step(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [files.length]); // eslint-disable-line react-hooks/exhaustive-deps
  // The next and previous pictures load while this one is looked at.
  useEffect(() => {
    for (const n of [files[index + 1], files[index - 1]]) {
      if (n && isPicture(n)) new Image().src = mediaUrl(account, media(n), 2048) ?? "";
    }
  }, [index]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!f) return null;

  return (
    <div className="lightbox gallery" onClick={onClose}>
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <span className="lightbox-name">{f.name}</span>
        {files.length > 1 && <span className="gallery-count">{t("gallery.count", { n: index + 1, total: files.length })}</span>}
        <button className="btn small" onClick={() => onDownload(f)}>{t("files.download")}</button>
        <button className="btn small" onClick={() => onOpenLocal(f)}>{t("files.openLocal")}</button>
        {f.fileId && <button className="btn small" onClick={() => onOpenWeb(f)}>{t("files.openWeb")}</button>}
        <button className="icon-btn" title={t("common.closeEsc")} onClick={onClose}>✕</button>
      </div>
      {index > 0 && <button className="gallery-nav prev" title={t("gallery.previous")} onClick={(e) => { e.stopPropagation(); step(-1); }}>‹</button>}
      <Viewer key={f.path} account={account} file={f} cover={isAudio(f) ? folderCover(files) : undefined} onOpenLocal={() => onOpenLocal(f)} />
      {index < files.length - 1 && <button className="gallery-nav next" title={t("gallery.next")} onClick={(e) => { e.stopPropagation(); step(1); }}>›</button>}
    </div>
  );
}

/** The right viewer for the file. */
function Viewer({ account, file, cover, onOpenLocal }: { account: string; file: CloudFile; cover?: CloudFile; onOpenLocal: () => void }) {
  if (isPicture(file)) return <Picture account={account} file={file} onOpenLocal={onOpenLocal} />;
  return <Downloaded account={account} file={file} cover={cover} onOpenLocal={onOpenLocal} />;
}

/** Can't be shown here: open it on the computer instead. */
function CantShow({ onOpenLocal }: { onOpenLocal: () => void }) {
  return (
    <div className="gallery-message" onClick={(e) => e.stopPropagation()}>
      <p>{t("gallery.cantShow")}</p>
      <button className="btn small" onClick={onOpenLocal}>{t("files.openLocal")}</button>
    </div>
  );
}

/** A song's lyrics: lines that follow the song when it gives times, else the text with its sections. */
function Lyrics({ text, timed, time }: { text?: string; timed?: TimedLine[]; time: number }) {
  const box = useRef<HTMLDivElement>(null);
  const current = timed ? timed.findLastIndex((l) => l.at <= time) : -1;
  useEffect(() => {
    const line = box.current?.querySelector<HTMLElement>(".lyrics-line.now");
    if (line && box.current) box.current.scrollTo({ top: line.offsetTop - box.current.clientHeight / 2 + line.clientHeight / 2, behavior: "smooth" });
  }, [current]);
  return (
    <div ref={box} className="gallery-lyrics">
      {timed
        ? timed.map((l, i) => <p key={i} className={`lyrics-line ${i === current ? "now" : ""} ${i < current ? "past" : ""}`}>{l.text || "♪"}</p>)
        : text!.split("\n").map((line, i) => (/^\[[^\]]+\]$/.test(line.trim())
          ? <h4 key={i} className="lyrics-section">{line.trim().slice(1, -1)}</h4>
          : <p key={i} className="lyrics-line">{line || "\u00a0"}</p>))}
    </div>
  );
}

/**
 * Nextcloud's large preview (quick, and HEIC or TIFF become something any system shows); the
 * original if there's none, and for GIFs (which move). JPEG XL: macOS shows it, Windows may not.
 */
function Picture({ account, file, onOpenLocal }: { account: string; file: CloudFile; onOpenLocal: () => void }) {
  const [original, setOriginal] = useState(file.mime === "image/gif");
  const [failed, setFailed] = useState(false);
  if (failed) return <CantShow onOpenLocal={onOpenLocal} />;
  return (
    <img src={original ? mediaUrl(account, media(file)) : mediaUrl(account, media(file), 2048)} alt={file.name}
      onClick={(e) => e.stopPropagation()} onError={() => (original ? setFailed(true) : setOriginal(true))} />
  );
}

/**
 * Videos, PDFs, sound and text: downloaded once to the app's cache and shown from there (players
 * ask for many parts; the PDF viewer and text need the whole file).
 */
function Downloaded({ account, file, cover, onOpenLocal }: { account: string; file: CloudFile; cover?: CloudFile; onOpenLocal: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  // A song's tags: its cover (else the folder's cover image), title, artist and lyrics.
  const [art, setArt] = useState<string | null>(null);
  const [tags, setTags] = useState<SongTags>({});
  useEffect(() => {
    if (!src || !isAudio(file)) return;
    let url: string | null = null;
    let live = true;
    void fetch(src).then((r) => r.arrayBuffer()).then((buf) => {
      if (!live) return;
      const found = songTags(buf);
      setTags(found);
      if (found.art) setArt((url = URL.createObjectURL(found.art)));
    }).catch(() => {});
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [src]); // eslint-disable-line react-hooks/exhaustive-deps
  const [time, setTime] = useState(0);
  const folderArt = cover ? mediaUrl(account, media(cover), 512) : undefined;
  useEffect(() => {
    let live = true;
    backend.cloudViewFile(account, file.path, file.name).then((token) => live && setSrc(pickedUrl(token)), () => live && setFailed(true));
    return () => { live = false; };
  }, [account, file.path]);
  if (failed) return <CantShow onOpenLocal={onOpenLocal} />;
  if (!src) return <div className="spinner" aria-label={t("common.loading")} />;
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  if (isVideo(file)) return <video src={src} controls autoPlay onClick={stop} onError={() => setFailed(true)} />;
  if (isAudio(file)) {
    return (
      <div className="gallery-audio" onClick={stop}>
        {art || folderArt ? <img className="gallery-audio-art" src={art ?? folderArt} alt="" onError={(e) => (e.currentTarget.style.display = "none")} /> : <span className="gallery-audio-icon" aria-hidden>🎵</span>}
        <b>{tags.title ?? file.name}</b>
        {(tags.artist || tags.album) && <span className="gallery-audio-artist">{[tags.artist, tags.album !== tags.artist ? tags.album : undefined].filter(Boolean).join(" · ")}</span>}
        <audio src={src} controls autoPlay onError={() => setFailed(true)} onTimeUpdate={(e) => setTime(e.currentTarget.currentTime * 1000)} />
        {(tags.timed || tags.lyrics) && <Lyrics text={tags.lyrics} timed={tags.timed} time={time} />}
      </div>
    );
  }
  if (isPdf(file)) return <iframe className="gallery-doc" src={src} title={file.name} onClick={stop} />;
  return <TextFile src={src} markdown={isMarkdown(file)} account={account} onFailed={() => setFailed(true)} />;
}

/** A text file as it is, or Markdown formatted (as a note's preview). */
function TextFile({ src, markdown, account, onFailed }: { src: string; markdown: boolean; account: string; onFailed: () => void }) {
  const [text, setText] = useState<string | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch(src).then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then(async (body) => {
        const formatted = markdown ? await backend.renderMarkdown(body).catch(() => null) : null;
        if (live) { setText(body); setHtml(formatted); }
      })
      .catch(() => live && onFailed());
    return () => { live = false; };
  }, [src, markdown]); // eslint-disable-line react-hooks/exhaustive-deps
  if (text === null) return <div className="spinner" aria-label={t("common.loading")} />;
  return (
    <div className="gallery-doc gallery-text" onClick={(e) => e.stopPropagation()}>
      {markdown ? <div className="note-preview"><RichText body={text} html={html ?? undefined} account={account} /></div> : <pre>{text}</pre>}
    </div>
  );
}
