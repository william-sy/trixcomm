import { endCloudDrag } from "./cloudDrag";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { backend } from "./backend";
import { formatSize } from "./sizes";
import { t, type Key } from "./i18n";
import type { CloudFile } from "./types";

// Ways to look at a folder in Files besides the list: small and large icons, a tree that opens
// folders in place, and a map of what takes the space (each file and folder a block as big as
// its size, as WinDirStat and DiskMap draw it). And the bar with how much storage is used.

export type FilesView = "list" | "small" | "large" | "tree" | "map";
export const FILES_VIEWS: FilesView[] = ["list", "small", "large", "tree", "map"];
const VIEW_ICONS: Record<FilesView, string> = { list: "☰", small: "▦", large: "⊞", tree: "⌥", map: "◧" };

/** The view buttons; tree and map only work on a folder, not on Recent or search results. */
export function ViewSwitch({ view, onView, flat }: { view: FilesView; onView: (v: FilesView) => void; flat: boolean }) {
  return (
    <span className="files-views" role="radiogroup" aria-label={t("files.view.label")}>
      {FILES_VIEWS.map((v) => (
        <button key={v} role="radio" aria-checked={view === v} className={`icon-btn ${view === v ? "on" : ""}`} disabled={flat && (v === "tree" || v === "map")}
          title={t(`files.view.${v}` as Key)} onClick={() => onView(v)}>{VIEW_ICONS[v]}</button>
      ))}
    </span>
  );
}

/** What a row or tile can do with its file: the pane's own open, menu and preview. */
export interface FileActions {
  open: (f: CloudFile) => void;
  menu: (f: CloudFile, x: number, y: number) => void;
  /** The file's picture (a preview where Nextcloud has one, else its emoji) at about `px` pixels. */
  thumb: (f: CloudFile, px: number) => ReactNode;
  modified: (f: CloudFile) => string;
  /** Shown in the app's own viewer (else opening means the browser or another program). */
  viewable: (f: CloudFile) => boolean;
  /** Dragged out (into a chat: cloudDrag.ts). */
  drag?: (e: React.DragEvent, f: CloudFile) => void;
}

/** Small or large icons in a grid, as Explorer and Finder show them. */
export function IconGrid({ files, large, actions, highlight }: { files: CloudFile[]; large: boolean; actions: FileActions; highlight: string | null }) {
  return (
    <div className={`files-grid ${large ? "large" : "small"}`} role="list">
      {files.map((f) => (
        <button key={f.path} role="listitem" data-path={f.path} className={`files-tile ${highlight === f.path ? "highlight" : ""}`}
          title={`${f.name}\n${formatSize(f.size)}${actions.modified(f) ? ` · ${actions.modified(f)}` : ""}`}
          onClick={() => actions.open(f)}
          draggable onDragStart={(e) => actions.drag?.(e, f)} onDragEnd={endCloudDrag}
          onContextMenu={(e) => { e.preventDefault(); actions.menu(f, e.clientX, e.clientY); }}>
          <span className="files-tile-pic">{actions.thumb(f, large ? 256 : 96)}</span>
          <span className="files-tile-name">{f.name}</span>
        </button>
      ))}
    </div>
  );
}

/** The folder's contents with folders that open in place (▸), loaded when first opened. */
export function FileTree({ account, files, actions, highlight }: { account: string; files: CloudFile[]; actions: FileActions; highlight: string | null }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [children, setChildren] = useState<Map<string, CloudFile[] | "loading" | "failed">>(new Map());
  // Another folder or account: start closed.
  const top = files.map((f) => f.path).join("|");
  useEffect(() => { setOpen(new Set()); setChildren(new Map()); }, [account, top]);
  const toggle = (f: CloudFile) => {
    const next = new Set(open);
    if (next.has(f.path)) next.delete(f.path);
    else {
      next.add(f.path);
      if (!children.has(f.path)) {
        setChildren((m) => new Map(m).set(f.path, "loading"));
        backend.cloudFiles(account, f.path).then(
          (list) => setChildren((m) => new Map(m).set(f.path, list)),
          () => setChildren((m) => new Map(m).set(f.path, "failed")));
      }
    }
    setOpen(next);
  };
  const rows: ReactNode[] = [];
  const walk = (list: CloudFile[], depth: number) => {
    for (const f of list) {
      const isOpen = open.has(f.path);
      rows.push(
        <div key={f.path} role="treeitem" aria-level={depth + 1} aria-expanded={f.dir ? isOpen : undefined} data-path={f.path}
          className={`files-row files-tree-row ${highlight === f.path ? "highlight" : ""}`} onDoubleClick={() => (f.dir ? toggle(f) : actions.open(f))}
          draggable onDragStart={(e) => actions.drag?.(e, f)} onDragEnd={endCloudDrag}
          onContextMenu={(e) => { e.preventDefault(); actions.menu(f, e.clientX, e.clientY); }}>
          <span className="files-icon">{actions.thumb(f, 64)}</span>
          <span className="files-name" style={{ paddingLeft: depth * 18 }}>
            {f.dir ? <button className="files-twisty" aria-label={isOpen ? t("files.tree.close") : t("files.tree.open")} onClick={() => toggle(f)}>{isOpen ? "▾" : "▸"}</button> : <span className="files-twisty" />}
            <button className="link" onClick={() => (f.dir ? toggle(f) : actions.open(f))}>{f.name}</button>
          </span>
          <span className="muted">{actions.modified(f)}</span>
          <span className="muted">{formatSize(f.size)}</span>
          <span className="files-actions">
            <button className="icon-btn" title={t("files.more")} onClick={(e) => { e.stopPropagation(); actions.menu(f, e.clientX, e.clientY); }}>⋯</button>
          </span>
        </div>,
      );
      if (!f.dir || !isOpen) continue;
      const inside = children.get(f.path);
      if (inside === "loading" || inside === "failed" || (inside && !inside.length)) {
        rows.push(<div key={`${f.path}/…`} className="files-tree-note muted" style={{ paddingLeft: 48 + (depth + 1) * 18 }}>
          {inside === "loading" ? t("common.loading") : inside === "failed" ? t("files.tree.failed") : t("files.emptyFolder")}</div>);
      } else if (inside) walk(inside, depth + 1);
    }
  };
  walk(files, 0);
  return <div className="files-list files-tree" role="tree">{rows}</div>;
}

// ---- The map ----

type Kind = "folder" | "picture" | "video" | "sound" | "document" | "archive" | "other";
const KINDS: Kind[] = ["folder", "picture", "video", "sound", "document", "archive", "other"];

function kindOf(f: CloudFile): Kind {
  if (f.dir) return "folder";
  const mime = f.mime ?? "";
  const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
  if (mime.startsWith("image/")) return "picture";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "sound";
  if (/^(zip|tar|gz|tgz|7z|rar|bz2|xz|iso|dmg)$/.test(ext)) return "archive";
  if (mime.startsWith("text/") || mime === "application/pdf" || /^(docx?|odt|xlsx?|ods|csv|pptx?|odp|key|pages|numbers|md|txt|rtf)$/.test(ext)) return "document";
  return "other";
}

interface Rect { x: number; y: number; w: number; h: number }
interface Block<T> extends Rect { item: T }

/**
 * Squarified treemap (Bruls, Huizing & van Wijk): blocks as close to squares as the sizes allow,
 * biggest first, filling `box`. `sizes` must be sorted from big to small and all above zero.
 */
export function squarify<T>(items: T[], sizes: number[], box: Rect): Block<T>[] {
  const out: Block<T>[] = [];
  const total = sizes.reduce((a, b) => a + b, 0);
  if (!total || box.w <= 0 || box.h <= 0) return out;
  const scale = (box.w * box.h) / total;
  const areas = sizes.map((s) => s * scale);
  let rest = { ...box };
  let i = 0;
  // The worst (most stretched) ratio of a row of `row` areas laid along a side of `side`.
  const worst = (row: number[], side: number) => {
    const sum = row.reduce((a, b) => a + b, 0);
    const max = Math.max(...row);
    const min = Math.min(...row);
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  };
  while (i < areas.length) {
    const side = Math.min(rest.w, rest.h);
    const row = [areas[i]!];
    let j = i + 1;
    while (j < areas.length && worst([...row, areas[j]!], side) <= worst(row, side)) row.push(areas[j++]!);
    const sum = row.reduce((a, b) => a + b, 0);
    // Along the short side: a column on the left when wider than high, else a row on top.
    if (rest.w >= rest.h) {
      const w = sum / rest.h;
      let y = rest.y;
      row.forEach((a, k) => { const h = a / w; out.push({ x: rest.x, y, w, h, item: items[i + k]! }); y += h; });
      rest = { x: rest.x + w, y: rest.y, w: rest.w - w, h: rest.h };
    } else {
      const h = sum / rest.w;
      let x = rest.x;
      row.forEach((a, k) => { const w = a / h; out.push({ x, y: rest.y, w, h, item: items[i + k]! }); x += w; });
      rest = { x: rest.x, y: rest.y + h, w: rest.w, h: rest.h - h };
    }
    i = j;
  }
  return out;
}

/** More than this and the smallest go together into one "N small items" block. */
const MAP_MAX = 150;

/**
 * What takes the space in this folder: a block per file and folder, sized and coloured. A click
 * goes into a folder or shows a file in the viewer; a file the viewer can't show gets its menu
 * (the map is for looking around, so it never sends you off to the browser by itself).
 */
export function FolderMap({ files, actions }: { files: CloudFile[]; actions: FileActions }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const watch = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const total = files.reduce((a, f) => a + f.size, 0);
  const blocks = useMemo(() => {
    const sorted = files.filter((f) => f.size > 0).sort((a, b) => b.size - a.size);
    const shown: (CloudFile | { rest: number; size: number })[] = sorted.slice(0, MAP_MAX);
    const rest = sorted.slice(MAP_MAX);
    if (rest.length) shown.push({ rest: rest.length, size: rest.reduce((a, f) => a + f.size, 0) });
    shown.sort((a, b) => b.size - a.size);
    return squarify(shown, shown.map((s) => s.size), { x: 0, y: 0, w: size.w, h: size.h });
  }, [files, size.w, size.h]);
  const byKind = useMemo(() => {
    const sums = new Map<Kind, number>();
    for (const f of files) sums.set(kindOf(f), (sums.get(kindOf(f)) ?? 0) + f.size);
    return KINDS.filter((k) => sums.get(k)).map((k) => [k, sums.get(k)!] as const);
  }, [files]);
  return (
    <div className="files-map-wrap">
      <div className="files-map-legend">
        <b>{t("files.map.total", { size: formatSize(total) })}</b>
        {byKind.map(([k, n]) => <span key={k} className="files-map-key"><i className={`kind-${k}`} />{t(`files.kind.${k}` as Key)} {formatSize(n)}</span>)}
      </div>
      <div className="files-map" ref={box}>
        {!total && <p className="empty">{t("files.map.empty")}</p>}
        {blocks.map((b, i) => {
          const f = "rest" in b.item ? null : b.item;
          const label = f ? f.name : t("files.map.rest", { n: (b.item as { rest: number }).rest });
          const big = b.w > 70 && b.h > 34;
          const style = { left: b.x, top: b.y, width: b.w, height: b.h };
          return f ? (
            <button key={f.path} className={`files-map-block kind-${kindOf(f)}`} style={style}
              title={`${label}\n${formatSize(f.size)} · ${Math.round((f.size / total) * 1000) / 10}%${f.dir ? `\n${t("files.map.openHint")}` : ""}`}
              onClick={(e) => (f.dir || actions.viewable(f) ? actions.open(f) : actions.menu(f, e.clientX, e.clientY))}
              draggable onDragStart={(e) => actions.drag?.(e, f)} onDragEnd={endCloudDrag}
          onContextMenu={(e) => { e.preventDefault(); actions.menu(f, e.clientX, e.clientY); }}>
              {big && <><span>{label}</span><small>{formatSize(f.size)}</small></>}
            </button>
          ) : (
            <div key={`rest${i}`} className="files-map-block kind-other rest" style={style} title={`${label}\n${formatSize(b.item.size)}`}>
              {big && <><span>{label}</span><small>{formatSize(b.item.size)}</small></>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** "12.4 GB of 50 GB used" (or without a limit), as a bar under the files. */
export function QuotaBar({ account, reload }: { account: string; reload: number }) {
  const [quota, setQuota] = useState<{ used: number; available: number | null } | null>(null);
  useEffect(() => {
    let live = true;
    setQuota(null);
    backend.cloudQuota(account).then((q) => live && setQuota(q), () => {});
    return () => { live = false; };
  }, [account, reload]);
  if (!quota) return null;
  const limit = quota.available === null ? null : quota.used + quota.available;
  const share = limit ? quota.used / limit : 0;
  return (
    <footer className="files-quota" title={limit ? t("files.quota.left", { size: formatSize(quota.available!) }) : undefined}>
      {limit !== null && <progress className={share > 0.9 ? "full" : undefined} max={1} value={share} />}
      <span>{limit !== null ? t("files.quota.of", { used: formatSize(quota.used), limit: formatSize(limit) }) : t("files.quota.used", { used: formatSize(quota.used) })}</span>
    </footer>
  );
}
