import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { backend, isLive, mediaUrl } from "./backend";
import { takeCloudUploadResult, startCloudUpload, useCloudUpload } from "./cloudUploads";
import { formatSize } from "./Composer";
import { ContextMenu } from "./ContextMenu";
import { ChatPickerDialog } from "./ForwardDialog";
import { Gallery, inGallery } from "./Gallery";
import { sharedWithMe, ShareDialog, TrashList, VersionsDialog } from "./FilesSharing";
import { FileTree, FolderMap, IconGrid, QuotaBar, ViewSwitch, FILES_VIEWS, type FileActions, type FilesView } from "./FilesViews";
import type { FilesReveal } from "./filesNav";
import { useEscape } from "./hooks";
import { dateLocale, t } from "./i18n";
import { isMac } from "./settings";
import type { CloudFile, Conversation, Org } from "./types";

// Nextcloud Files in the rail (like OneDrive in Teams): your folders, recently changed files and
// a search through everything; upload by dropping files on it; pictures and videos in a gallery,
// "Show in Files" from a chat lands here; open a file in Nextcloud
// (documents in Nextcloud Office) or on this computer, download it, copy a link, send it into a
// chat (shared into a Talk chat on the same Nextcloud, a link elsewhere), rename, move or delete it.

type Section = "files" | "recent" | "shared" | "trash";

/** Where Files is: an account's folder, Recent, or a search. */
interface Place { account: string; section: Section; path: string; query: string }
const samePlace = (a: Place, b: Place) => a.account === b.account && a.section === b.section && a.path === b.path && a.query.trim() === b.query.trim();

const FOLDER = "trix.filesFolder";
const VIEW = "trix.filesView";
const ACCOUNT = "trix.filesAccount";

const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* not kept */ } };

/** Pictures, videos and PDFs have a preview in Nextcloud. */
const previewable = (f: CloudFile) => !f.dir && !!f.fileId && /^(image|video)\/|^application\/pdf$/.test(f.mime ?? "");

function icon(f: CloudFile) {
  if (f.dir) return "📁";
  const mime = f.mime ?? "";
  const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
  if (mime.startsWith("image/")) return "🖼️";
  if (mime.startsWith("video/")) return "🎞️";
  if (mime.startsWith("audio/")) return "🎵";
  if (mime === "application/pdf") return "📕";
  if (/^(xlsx?|ods|csv)$/.test(ext)) return "📊";
  if (/^(pptx?|odp|key)$/.test(ext)) return "📽️";
  if (/^(zip|tar|gz|7z|rar)$/.test(ext)) return "🗜️";
  if (/^(md|txt)$/.test(ext)) return "📝";
  return "📄";
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

function modified(f: CloudFile) {
  if (!f.modified) return "";
  const d = new Date(f.modified);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString(dateLocale(), { day: "numeric", month: "short", year: "numeric" });
}

export function FilesPane({ orgs, convs, reveal }: { orgs: Org[]; convs: Conversation[]; reveal?: FilesReveal | null }) {
  const [account, setAccountState] = useState(() => orgs.find((o) => o.id === read(ACCOUNT))?.id ?? orgs[0]?.id ?? "");
  const [section, setSection] = useState<Section>("files");
  const [path, setPathState] = useState(() => read(`${FOLDER}.${account}`) ?? "/");
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<CloudFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [menu, setMenu] = useState<{ file: CloudFile; x: number; y: number } | null>(null);
  const [sending, setSending] = useState<CloudFile | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ path: string; name: string } | null>(null);
  // Escape: the box goes without saving, also if it's told it lost the focus as it goes.
  const cancelled = useRef(false);
  const [moving, setMoving] = useState<CloudFile | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  // The file Show in Files asked for, highlighted for a moment once its folder is listed.
  const [highlight, setHighlight] = useState<string | null>(null);
  // Runs outside this view: going elsewhere and back shows it (and how it ended) again.
  const { upload, result } = useCloudUpload();
  const [dropping, setDropping] = useState(false);
  const [sharing, setSharing] = useState<CloudFile | null>(null);
  const [versionsOf, setVersionsOf] = useState<CloudFile | null>(null);
  const [view, setViewState] = useState<FilesView>(() => FILES_VIEWS.find((v) => v === read(VIEW)) ?? "list");
  const setView = (v: FilesView) => { setViewState(v); write(VIEW, v); };

  // Back and forward through the places you've been (the mouse's back and forward buttons,
  // ⌘[ and ⌘] or Alt+← and Alt+→, the ‹ › buttons): a folder, Recent, a search, on an account.
  const [history, setHistory] = useState<{ back: Place[]; ahead: Place[] }>({ back: [], ahead: [] });
  const here: Place = { account, section, path, query };
  const goTo = (next: Place, record = true) => {
    if (record && !samePlace(next, here)) setHistory((h) => ({ back: [...h.back, here].slice(-50), ahead: [] }));
    setAccountState(next.account);
    write(ACCOUNT, next.account);
    setPathState(next.path);
    write(`${FOLDER}.${next.account}`, next.path);
    setSection(next.section);
    setQuery(next.query);
  };
  const goBack = () => {
    const prev = history.back[history.back.length - 1];
    if (!prev) return;
    setHistory((h) => ({ back: h.back.slice(0, -1), ahead: [...h.ahead, here] }));
    goTo(prev, false);
  };
  const goForward = () => {
    const next = history.ahead[history.ahead.length - 1];
    if (!next) return;
    setHistory((h) => ({ back: [...h.back, here], ahead: h.ahead.slice(0, -1) }));
    goTo(next, false);
  };
  const setAccount = (id: string, record = true) => goTo({ account: id, section: "files", path: read(`${FOLDER}.${id}`) ?? "/", query: "" }, record);
  const setPath = (p: string, record = true) => goTo({ account, section: "files", path: p, query: "" }, record);
  const searching = query.trim().length >= 2;

  // An account that left the view (organization switched): the first one that's there.
  useEffect(() => {
    if (!orgs.some((o) => o.id === account) && orgs[0]) setAccount(orgs[0].id, false);
  }, [orgs.map((o) => o.id).join("|")]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!account) return;
    let live = true;
    setError(null);
    const timer = window.setTimeout(() => {
      setFiles(null);
      // Deleted files have their own list (TrashList).
      if (section === "trash" && !searching) return setFiles([]);
      const load = searching ? backend.cloudSearch(account, query.trim()) : section === "recent" ? backend.cloudRecent(account)
        : section === "shared" ? sharedWithMe(account) : backend.cloudFiles(account, path);
      load.then((list) => live && setFiles(list), (e) => {
        if (!live) return;
        // A remembered folder may be gone; back to the top once.
        if (!searching && section === "files" && path !== "/") setPath("/", false);
        else { setError(String(e)); setFiles([]); }
      });
    }, searching ? 300 : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [account, section, path, searching ? query.trim() : "", reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const revealed = useRef(0);
  useEffect(() => {
    // Each request once, as soon as its account is in view.
    if (!reveal || reveal.at === revealed.current || !orgs.some((o) => o.id === reveal.account)) return;
    revealed.current = reveal.at;
    goTo({ account: reveal.account, section: "files", path: folderOf(reveal.path), query: "" });
    setViewing(null);
    // Looked for once that folder is listed (again, also when it's the one in view).
    setFiles(null);
    setReload((n) => n + 1);
    setHighlight(reveal.path);
  }, [reveal?.at, orgs.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!highlight || !files) return;
    const row = [...document.querySelectorAll<HTMLElement>(".files-row[data-path]")].find((r) => r.dataset.path === highlight);
    if (!row) { setNotice(t("files.notFound")); setHighlight(null); return; }
    row.scrollIntoView({ block: "center" });
    const timer = window.setTimeout(() => setHighlight(null), 2500);
    return () => window.clearTimeout(timer);
  }, [files, highlight]); // eslint-disable-line react-hooks/exhaustive-deps

  // The mouse's back and forward buttons: from the host on macOS, as mouse buttons 3 and 4
  // elsewhere. Back closes the gallery first.
  const nav = useRef({ back: goBack, forward: goForward });
  nav.current = { back: () => (viewing !== null ? setViewing(null) : goBack()), forward: goForward };
  useEffect(() => {
    const off = isLive ? listen<string>("trix://mouse-nav", (e) => (e.payload === "back" ? nav.current.back() : nav.current.forward())) : null;
    const onMouse = (e: MouseEvent) => {
      if (isMac || (e.button !== 3 && e.button !== 4)) return;
      // Keeps the web view from going back in its own history.
      e.preventDefault();
      if (e.type === "mouseup") (e.button === 3 ? nav.current.back : nav.current.forward)();
    };
    const onKey = (e: KeyboardEvent) => {
      const way = isMac ? (e.metaKey && e.key === "[" ? "back" : e.metaKey && e.key === "]" ? "forward" : null)
        : e.altKey && e.key === "ArrowLeft" ? "back" : e.altKey && e.key === "ArrowRight" ? "forward" : null;
      if (!way) return;
      e.preventDefault();
      nav.current[way]();
    };
    window.addEventListener("mousedown", onMouse);
    window.addEventListener("mouseup", onMouse);
    window.addEventListener("keydown", onKey);
    return () => {
      void off?.then((f) => f());
      window.removeEventListener("mousedown", onMouse);
      window.removeEventListener("mouseup", onMouse);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  useEffect(() => {
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // Files dropped on the window while this view is open (App routes them here); into the folder in view.
  const uploadPaths = async (paths: string[]) => {
    if (!paths.length || !account) return;
    await startCloudUpload(account, section === "files" && !searching ? path : "/", paths);
  };
  useEffect(() => {
    if (!result) return;
    takeCloudUploadResult();
    setReload((n) => n + 1);
    if ("error" in result) return setError(result.error);
    setNotice(t("files.uploaded", { count: result.count, folder: result.folder === "/" ? t("files.root") : result.folder.split("/").pop()! }));
    // Uploaded from Recent or a search: the folder it went to.
    if (result.account === account && (section !== "files" || searching)) setPath(result.folder);
  }, [result]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onDrag = (e: Event) => setDropping((e as CustomEvent<boolean>).detail);
    const onDrop = (e: Event) => { setDropping(false); void uploadPaths((e as CustomEvent<string[]>).detail); };
    window.addEventListener("trix:files-drag", onDrag);
    window.addEventListener("trix:files-drop", onDrop);
    return () => { window.removeEventListener("trix:files-drag", onDrag); window.removeEventListener("trix:files-drop", onDrop); };
  });

  const pickAndUpload = () => backend.pickFiles().then((picked) => uploadPaths(picked.map((p) => p.path))).catch((e) => setError(String(e)));

  const makeFolder = async (name: string) => {
    const clean = name.trim().replace(/[/\\]/g, "-");
    if (!clean) return;
    try {
      await backend.cloudMkdir(account, `${path === "/" ? "" : path}/${clean}`);
      setNaming(null);
      setReload((n) => n + 1);
    } catch (e) {
      setError(String(e));
    }
  };

  const media = (f: CloudFile) => `file:${f.fileId ?? ""}:${f.path}`;
  const remove = (f: CloudFile) => {
    if (!confirm(t(f.dir ? "files.deleteFolderConfirm" : "files.deleteConfirm", { name: f.name }))) return;
    backend.cloudDelete(account, f.path)
      .then(() => { setFiles((list) => list?.filter((x) => x.path !== f.path) ?? null); setNotice(t("files.deleted", { name: f.name })); })
      .catch((e) => setError(String(e)));
  };

  // Renamed in place (Enter or leaving the box saves, Escape doesn't), or moved to another folder.
  const rename = (f: CloudFile, name: string) => {
    setRenaming(null);
    if (cancelled.current) return void (cancelled.current = false);
    const clean = name.trim().replace(/[/\\]/g, "-");
    if (!clean || clean === f.name) return;
    const to = `${folderOf(f.path) === "/" ? "" : folderOf(f.path)}/${clean}`;
    backend.cloudMove(account, f.path, to)
      .then(() => setFiles((list) => list?.map((x) => (x.path === f.path ? { ...x, name: clean, path: to } : x)) ?? null))
      .catch((e) => setError(String(e)));
  };
  const move = async (f: CloudFile, folder: string) => {
    await backend.cloudMove(account, f.path, `${folder === "/" ? "" : folder}/${f.name}`);
    setMoving(null);
    setNotice(t("files.moved", { name: f.name, folder: folder === "/" ? t("files.myFiles") : folder.split("/").pop()! }));
    setReload((n) => n + 1);
  };

  const act = (what: "web" | "local" | "download" | "link" | "send" | "folder" | "delete" | "rename" | "move" | "share" | "versions", f: CloudFile) => {
    setMenu(null);
    const fail = (e: unknown) => setError(String(e));
    if (what === "web") return f.fileId ? void backend.openCloudFile(account, f.fileId).catch(fail) : undefined;
    if (what === "local") return void backend.openMedia(account, media(f), f.name).catch(fail);
    if (what === "download") return void backend.saveMedia(account, media(f), f.name).then((saved) => saved && setNotice(t("files.saved", { name: f.name })), fail);
    if (what === "link") return void backend.cloudShareLink(account, f.path).then((link) => navigator.clipboard.writeText(link)).then(() => setNotice(t("files.linkCopied")), fail);
    if (what === "send") return setSending(f);
    if (what === "share") return setSharing(f);
    if (what === "versions") return setVersionsOf(f);
    if (what === "delete") return remove(f);
    if (what === "rename") return setRenaming({ path: f.path, name: f.name });
    if (what === "move") return setMoving(f);
    setPath(folderOf(f.path));
  };
  // Pictures and videos open in the gallery, with the others of the list; other files in Nextcloud.
  const gallery = (files ?? []).filter(inGallery);
  // A file from a folder opened in the tree isn't in this folder's list: the viewer shows just it.
  const [loose, setLoose] = useState<CloudFile | null>(null);
  const open = (f: CloudFile) => {
    if (f.dir) return setPath(f.path);
    if (!inGallery(f)) return act("web", f);
    const i = gallery.indexOf(f);
    setLoose(i < 0 ? f : null);
    setViewing(Math.max(0, i));
  };

  // Into a chat: shared into a Talk chat on this Nextcloud, otherwise as a link in a message.
  const sendTo = async (f: CloudFile, target: Conversation, note: string | null) => {
    const link = await backend.attachCloudFile(account, f.path, target.id, note);
    if (link) await backend.send(target.id, { text: `${note ? `${note}\n` : ""}${f.dir ? "📁" : "📎"} ${f.name}\n${link}` });
    setSending(null);
    setNotice(t("files.sent", { name: f.name, chat: target.name }));
  };

  const crumbs = path.split("/").filter(Boolean);
  const flat = searching || section !== "files";
  const trash = section === "trash" && !searching;
  // Tree and map need a folder: Recent and search results show as a list.
  const shown: FilesView = flat && (view === "tree" || view === "map") ? "list" : view;
  const thumb = (f: CloudFile, px: number) => (previewable(f)
    ? <img src={mediaUrl(account, media(f), px)} alt="" loading="lazy" onError={(e) => e.currentTarget.replaceWith(icon(f))} />
    : icon(f));
  const actions: FileActions = { open, menu: (file, x, y) => setMenu({ file, x, y }), thumb, modified, viewable: inGallery };

  return (
    <div className="files-pane">
      <nav className="files-nav">
        {orgs.length > 1 && (
          <select value={account} onChange={(e) => setAccount(e.target.value)} title={t("files.account")}>
            {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        )}
        <button className={`files-nav-item ${section === "files" && !searching ? "active" : ""}`} onClick={() => setPath(path)}>📁 {t("files.myFiles")}</button>
        <button className={`files-nav-item ${section === "recent" && !searching ? "active" : ""}`} onClick={() => goTo({ account, section: "recent", path, query: "" })}>🕘 {t("files.recent")}</button>
        <button className={`files-nav-item ${section === "shared" && !searching ? "active" : ""}`} onClick={() => goTo({ account, section: "shared", path, query: "" })}>👥 {t("files.sharedWithMe")}</button>
        <button className={`files-nav-item ${trash ? "active" : ""}`} onClick={() => goTo({ account, section: "trash", path, query: "" })}>🗑️ {t("files.deleted")}</button>
      </nav>
      <section className={`files-main ${dropping ? "dropping" : ""}`}>
        <header className="files-head">
          <span className="files-history">
            <button className="icon-btn" title={t("files.back")} disabled={!history.back.length} onClick={goBack}>‹</button>
            <button className="icon-btn" title={t("files.forward")} disabled={!history.ahead.length} onClick={goForward}>›</button>
          </span>
          {searching ? <h2>{t("files.results", { query: query.trim() })}</h2>
            : section === "recent" ? <h2>{t("files.recent")}</h2>
            : section === "shared" ? <h2>{t("files.sharedWithMe")}</h2>
            : section === "trash" ? <h2>{t("files.deleted")}</h2>
            : (
              <PathBar path={path} onGo={setPath} />
            )}
          {flat && <span className="spacer" />}
          <input className="files-search" type="search" placeholder={t("files.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
          {section === "files" && !searching && <button className="btn small" onClick={() => setNaming("")}>{t("files.newFolder")}</button>}
          <button className="btn primary small" disabled={!!upload} onClick={() => void pickAndUpload()}>{t("files.upload")}</button>
          {!trash && <ViewSwitch view={shown} onView={setView} flat={flat} />}
          <button className="icon-btn" title={t("files.reload")} onClick={() => setReload((n) => n + 1)}>↻</button>
        </header>
        {naming !== null && (
          <form className="files-naming" onSubmit={(e) => { e.preventDefault(); void makeFolder(naming); }}>
            <input autoFocus value={naming} placeholder={t("files.folderName")} onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setNaming(null)} />
            <button className="btn small primary" disabled={!naming.trim()}>{t("files.create")}</button>
            <button type="button" className="btn small" onClick={() => setNaming(null)}>{t("common.cancel")}</button>
          </form>
        )}
        {upload && (
          <div className="upload-progress files-upload" title={t("files.uploadingHint")}>
            <span>{t("files.uploading", { name: upload.name, index: upload.index, count: upload.count, percent: Math.round(upload.fraction * 100) })}</span>
            <progress max={1} value={upload.fraction} />
          </div>
        )}
        {notice && <p className="files-status" role="status">{notice}</p>}
        {error && <p className="error files-status">{error} <button className="link" onClick={() => setError(null)}>{t("common.dismiss")}</button></p>}
        {trash && <TrashList account={account} reload={reload} onNotice={setNotice} />}
        {!trash && <>
        {shown !== "list" && !files && <div className="spinner" aria-label={t("common.loading")} />}
        {shown !== "list" && files && files.length === 0 && !error && (
          <p className="empty">{searching ? t("files.noResults") : section === "recent" ? t("files.noRecent") : section === "shared" ? t("files.noShared") : t("files.emptyFolder")}</p>
        )}
        {files && files.length > 0 && (shown === "small" || shown === "large") && <IconGrid files={files} large={shown === "large"} actions={actions} highlight={highlight} />}
        {files && files.length > 0 && shown === "tree" && <FileTree account={account} files={files} actions={actions} highlight={highlight} />}
        {files && shown === "map" && <FolderMap files={files} actions={actions} />}
        {shown === "list" && <div className="files-list" role="list">
          <div className="files-row files-columns" aria-hidden>
            <span />
            <span>{t("files.name")}</span>
            <span>{t("files.modified")}</span>
            <span>{t("files.size")}</span>
            <span />
          </div>
          {!files && <div className="spinner" aria-label={t("common.loading")} />}
          {files && files.length === 0 && !error && (
            <p className="empty">{searching ? t("files.noResults") : section === "recent" ? t("files.noRecent") : section === "shared" ? t("files.noShared") : t("files.emptyFolder")}</p>
          )}
          {files?.map((f) => (
            <div key={f.path} role="listitem" data-path={f.path} className={`files-row ${highlight === f.path ? "highlight" : ""}`} onDoubleClick={() => open(f)}
              onContextMenu={(e) => { e.preventDefault(); setMenu({ file: f, x: e.clientX, y: e.clientY }); }}>
              <span className="files-icon">{thumb(f, 64)}</span>
              <span className="files-name">
                {renaming?.path === f.path ? (
                  <input className="files-rename" autoFocus value={renaming.name} aria-label={t("files.rename")}
                    // The name without its extension is selected, as in Finder.
                    onFocus={(e) => { const dot = f.dir ? -1 : f.name.lastIndexOf("."); e.currentTarget.setSelectionRange(0, dot > 0 ? dot : f.name.length); }}
                    onChange={(e) => setRenaming({ path: f.path, name: e.target.value })}
                    onBlur={() => rename(f, renaming.name)} onDoubleClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { cancelled.current = true; e.currentTarget.blur(); } }} />
                ) : (
                  <button className="link" title={f.dir ? undefined : inGallery(f) ? t("files.view") : t("files.openWeb")} onClick={() => open(f)}>{f.name}</button>
                )}
                {flat && <small className="muted">{"owner" in f && f.owner ? t("files.sharedBy", { name: String(f.owner) }) : folderOf(f.path) === "/" ? t("files.myFiles") : folderOf(f.path).slice(1)}</small>}
              </span>
              <span className="muted">{modified(f)}</span>
              <span className="muted">{formatSize(f.size)}</span>
              <span className="files-actions">
                {!f.dir && <button className="icon-btn" title={t("files.copyLink")} onClick={() => act("link", f)}>🔗</button>}
                <button className="icon-btn" title={t("files.more")} onClick={(e) => { e.stopPropagation(); setMenu({ file: f, x: e.clientX, y: e.clientY }); }}>⋯</button>
              </span>
            </div>
          ))}
        </div>}
        </>}
        <QuotaBar account={account} reload={reload} />
        {dropping && <div className="files-drop">{t("files.dropHere", { folder: section === "files" && !searching && path !== "/" ? crumbs[crumbs.length - 1]! : t("files.myFiles") })}</div>}
      </section>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y}>
          {menu.file.dir ? (
            <button className="menu-item" onClick={() => { setMenu(null); setPath(menu.file.path); }}>{t("files.openFolder")}</button>
          ) : (
            <>
              {inGallery(menu.file) && <button className="menu-item" onClick={() => { setMenu(null); open(menu.file); }}>{t("files.view")}</button>}
              <button className="menu-item" disabled={!menu.file.fileId} onClick={() => act("web", menu.file)}>{t("files.openWeb")}</button>
              <button className="menu-item" onClick={() => act("local", menu.file)}>{t("files.openLocal")}</button>
              <button className="menu-item" onClick={() => act("download", menu.file)}>{t("files.download")}</button>
              <button className="menu-item" disabled={!menu.file.fileId} onClick={() => act("versions", menu.file)}>{t("files.versions")}</button>
            </>
          )}
          <div className="menu-sep" />
          <button className="menu-item" onClick={() => act("share", menu.file)}>{t("files.share")}</button>
          <button className="menu-item" onClick={() => act("link", menu.file)}>{t("files.copyLink")}</button>
          <button className="menu-item" onClick={() => act("send", menu.file)}>{t("files.sendToChat")}</button>
          {flat && <button className="menu-item" onClick={() => act("folder", menu.file)}>{t("files.showInFolder")}</button>}
          <div className="menu-sep" />
          <button className="menu-item" onClick={() => act("rename", menu.file)}>{t("files.rename")}</button>
          <button className="menu-item" onClick={() => act("move", menu.file)}>{t("files.moveTo")}</button>
          <button className="menu-item danger" onClick={() => act("delete", menu.file)}>{t("files.delete")}</button>
        </ContextMenu>
      )}
      {viewing !== null && (loose || gallery.length > 0) && (
        <Gallery account={account} files={loose ? [loose] : gallery} start={loose ? 0 : Math.max(0, viewing)} onClose={() => { setViewing(null); setLoose(null); }}
          onDownload={(f) => act("download", f)} onOpenLocal={(f) => act("local", f)} onOpenWeb={(f) => act("web", f)} />
      )}
      {sharing && <ShareDialog account={account} file={sharing} onClose={() => setSharing(null)} onNotice={setNotice} />}
      {versionsOf && <VersionsDialog account={account} file={versionsOf} onClose={() => setVersionsOf(null)}
        onRestored={() => { setNotice(t("versions.restored", { name: versionsOf.name })); setVersionsOf(null); setReload((n) => n + 1); }} />}
      {moving && <MoveDialog account={account} file={moving} onClose={() => setMoving(null)} onMove={(folder) => move(moving, folder)} />}
      {sending && (
        <ChatPickerDialog title={t("files.sendTitle")} convs={convs} onClose={() => setSending(null)}
          preview={<><b>{icon(sending)} {sending.name}</b><span>{sending.dir ? t("files.folderLinkHint") : t("files.sendHint")}</span></>}
          onSend={(target, note) => sendTo(sending, target, note)} />
      )}
    </div>
  );
}

/** Where to move a file or folder: browse the folders, then Move here. */
function MoveDialog({ account, file, onMove, onClose }: { account: string; file: CloudFile; onMove: (folder: string) => Promise<void>; onClose: () => void }) {
  useEscape(onClose);
  const from = folderOf(file.path);
  const [path, setPath] = useState(from);
  const [folders, setFolders] = useState<CloudFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    setFolders(null);
    backend.cloudFiles(account, path).then((list) => live && setFolders(list.filter((f) => f.dir)), (e) => live && setError(String(e)));
    return () => { live = false; };
  }, [account, path]);
  // A folder can't go into itself (or anywhere inside it).
  const inside = (p: string) => file.dir && (p === file.path || p.startsWith(`${file.path}/`));
  const crumbs = path.split("/").filter(Boolean);
  const go = () => {
    setBusy(true);
    setError(null);
    onMove(path).catch((e) => { setError(String(e)); setBusy(false); });
  };
  return (
    <div className="login-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="login-card cloud-picker single">
        <button className="icon-btn close" onClick={onClose} title={t("common.closeEsc")}>✕</button>
        <h1>{t("files.moveTitle", { name: file.name })}</h1>
        <nav className="cloud-crumbs">
          <button className="link" onClick={() => setPath("/")}>{t("files.myFiles")}</button>
          {crumbs.map((c, i) => (
            <span key={i}> › <button className="link" onClick={() => setPath(`/${crumbs.slice(0, i + 1).join("/")}`)}>{c}</button></span>
          ))}
        </nav>
        <div className="cloud-list" role="listbox">
          {!folders && !error && <div className="spinner" aria-label={t("common.loading")} />}
          {folders && folders.length === 0 && <p className="empty">{t("files.noFolders")}</p>}
          {folders?.map((f) => (
            <button key={f.path} role="option" aria-selected={false} className="cloud-row" disabled={inside(f.path)} onClick={() => setPath(f.path)}>
              <span className="cloud-icon">📁</span>
              <span className="cloud-name">{f.name}</span>
              <span className="muted" />
              <span className="muted">{modified(f)}</span>
            </button>
          ))}
        </div>
        {error && <p className="error">{error}</p>}
        <div className="edit-actions">
          <button className="btn small" onClick={onClose}>{t("common.cancel")}</button>
          <button className="btn primary small" disabled={busy || path === from || inside(path)} onClick={go}>
            {busy ? t("files.moving") : t("files.moveHere")}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Where you are, as in Windows Explorer: the folders to click, and a click beside them (or Ctrl+L,
 * ⌘L on a Mac) makes it a path to type or paste. Enter goes there, Escape or clicking away doesn't.
 * A link from Nextcloud's web Files (…/apps/files/?dir=/Documents) works too.
 */
function PathBar({ path, onGo }: { path: string; onGo: (path: string) => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const crumbs = path.split("/").filter(Boolean);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        setEditing(path);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [path]);
  const go = (typed: string) => {
    setEditing(null);
    let p = typed.trim();
    try { p = new URL(p).searchParams.get("dir") ?? p; } catch { /* not a link: a path */ }
    p = `/${p.replace(/\\/g, "/").split("/").filter((x) => x && x !== ".").join("/")}`;
    if (p !== path) onGo(p);
  };
  if (editing !== null) {
    return (
      <input className="files-path" autoFocus value={editing} aria-label={t("files.path")} spellCheck={false}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setEditing(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") go(editing);
          else if (e.key === "Escape") { e.stopPropagation(); setEditing(null); }
        }}
        onBlur={() => setEditing(null)} />
    );
  }
  return (
    <nav className="files-crumbs" title={t("files.pathHint")} onClick={(e) => { if (e.target === e.currentTarget) setEditing(path); }}>
      <button className="link" onClick={() => onGo("/")}>{t("files.myFiles")}</button>
      {crumbs.map((c, i) => (
        <span key={i}> › <button className="link" onClick={() => onGo(`/${crumbs.slice(0, i + 1).join("/")}`)}>{c}</button></span>
      ))}
    </nav>
  );
}
