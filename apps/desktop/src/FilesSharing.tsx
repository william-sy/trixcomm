import { useEffect, useState } from "react";
import { backend } from "./backend";
import { formatSize } from "./Composer";
import { useEscape } from "./hooks";
import { dateLocale, t } from "./i18n";
import type { CloudFile, CloudVersion, TrashItem } from "./types";

// Sharing, earlier versions and deleted files in Files, as Nextcloud's web interface has them:
// share a file or folder with people, groups, teams, email addresses or a public link (view or
// edit, a password and an end date for links), see and change what's shared, files shared with
// you, restore an earlier version, and get back what was deleted.

const SHARES = "/ocs/v2.php/apps/files_sharing/api/v1/shares";
const SHAREES = "/ocs/v2.php/apps/files_sharing/api/v1/sharees";

/** Nextcloud's share types (people are 0). */
const GROUP = 1, LINK = 3, EMAIL = 4, REMOTE = 6, TEAM = 7, TALK = 10;
/** Permission bits: read, update, create, delete (share, 16, left out: no resharing from here). */
const VIEW = 1;
const editBits = (dir: boolean) => (dir ? 1 | 2 | 4 | 8 : 1 | 2);

interface Share {
  id: string;
  share_type: number;
  share_with?: string | null;
  share_with_displayname?: string | null;
  permissions: number;
  expiration?: string | null;
  url?: string | null;
  password?: string | null;
  label?: string | null;
}

async function api<T>(account: string, method: string, path: string, form: Record<string, string | number> = {}): Promise<T> {
  const [json] = await backend.callApi(account, method, path, Object.entries(form).map(([k, v]) => [k, String(v)]));
  return JSON.parse(json) as T;
}

const shareIcon = (type: number) => (type === LINK ? "🔗" : type === GROUP ? "👥" : type === TEAM ? "🫂" : type === EMAIL ? "✉️" : type === REMOTE ? "🌐" : type === TALK ? "💬" : "👤");

/** Files shared with you by others, as files in your own storage (where Nextcloud puts them). */
export async function sharedWithMe(account: string): Promise<(CloudFile & { owner?: string })[]> {
  const list = await api<Record<string, unknown>[]>(account, "GET", SHARES, { shared_with_me: "true" });
  const seen = new Set<string>();
  const out: (CloudFile & { owner?: string })[] = [];
  for (const s of list) {
    const path = String(s.file_target ?? s.path ?? "");
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push({
      name: path.split("/").pop() ?? path,
      path,
      dir: s.item_type === "folder",
      size: Number(s.item_size ?? 0),
      mime: s.mimetype ? String(s.mimetype) : undefined,
      modified: s.item_mtime ? new Date(Number(s.item_mtime) * 1000).toUTCString() : s.stime ? new Date(Number(s.stime) * 1000).toUTCString() : undefined,
      fileId: s.file_source != null ? String(s.file_source) : undefined,
      owner: s.displayname_owner ? String(s.displayname_owner) : undefined,
    });
  }
  return out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

/** "Share 'Report.pdf'": who has it, and adding people, groups, teams, email addresses or a link. */
export function ShareDialog({ account, file, onClose, onNotice }: { account: string; file: CloudFile; onClose: () => void; onNotice: (m: string) => void }) {
  useEscape(onClose);
  const [shares, setShares] = useState<Share[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ label: string; type: number; with: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const fail = (e: unknown) => { setError(String(e)); setBusy(false); };
  const load = () => api<Share[]>(account, "GET", SHARES, { path: file.path, reshares: "false" }).then((list) => setShares(list.filter((s) => s.share_type !== TALK)), fail);
  useEffect(() => { void load(); }, [account, file.path]); // eslint-disable-line react-hooks/exhaustive-deps

  // Whom you can share with, as you type (people, groups, teams, an email address).
  useEffect(() => {
    const term = query.trim();
    if (term.length < 2) return setFound([]);
    let live = true;
    const timer = window.setTimeout(() => {
      api<Record<string, unknown>>(account, "GET", SHAREES, { search: term, itemType: file.dir ? "folder" : "file", perPage: 20, lookup: "false" }).then((data) => {
        if (!live) return;
        const exact = (data.exact ?? {}) as Record<string, unknown>;
        const groups = ["users", "groups", "circles", "emails", "remotes"];
        const all = groups.flatMap((g) => [...((exact[g] as unknown[]) ?? []), ...((data[g] as unknown[]) ?? [])]) as { label: string; shareWithDisplayNameUnique?: string; value: { shareType: number; shareWith: string } }[];
        const taken = new Set((shares ?? []).map((s) => `${s.share_type}|${s.share_with}`));
        const seen = new Set<string>();
        setFound(all.filter((r) => {
          const key = `${r.value.shareType}|${r.value.shareWith}`;
          if (seen.has(key) || taken.has(key)) return false;
          seen.add(key);
          return true;
        }).map((r) => ({ label: r.shareWithDisplayNameUnique && r.shareWithDisplayNameUnique !== r.label ? `${r.label} (${r.shareWithDisplayNameUnique})` : r.label, type: r.value.shareType, with: r.value.shareWith })));
      }, () => live && setFound([]));
    }, 250);
    return () => { live = false; window.clearTimeout(timer); };
  }, [query, account, file.dir, shares]);

  const add = (type: number, shareWith?: string) => {
    setBusy(true);
    setError(null);
    const form: Record<string, string | number> = { path: file.path, shareType: type, permissions: type === LINK || type === EMAIL ? VIEW : editBits(file.dir) };
    if (shareWith) form.shareWith = shareWith;
    api<Share>(account, "POST", SHARES, form).then((made) => {
      setQuery("");
      setFound([]);
      setBusy(false);
      if (made.url) void navigator.clipboard.writeText(made.url).then(() => onNotice(t("files.linkCopied")));
      void load();
    }, fail);
  };
  const change = (s: Share, form: Record<string, string | number>) => api(account, "PUT", `${SHARES}/${s.id}`, form).then(load, fail);
  const remove = (s: Share) => api(account, "DELETE", `${SHARES}/${s.id}`).then(load, fail);

  const hasLink = shares?.some((s) => s.share_type === LINK);
  return (
    <div className="login-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="login-card share-dialog">
        <button className="icon-btn close" onClick={onClose} title={t("common.closeEsc")}>✕</button>
        <h1 className="dialog-file-title" title={file.name}>{t("share.title", { name: file.name })}</h1>
        <div className="share-add">
          <input autoFocus type="search" value={query} placeholder={t("share.search")} aria-label={t("share.search")} onChange={(e) => setQuery(e.target.value)} />
          {found.length > 0 && (
            <div className="menu share-found" role="listbox">
              {found.map((r) => (
                <button key={`${r.type}|${r.with}`} role="option" aria-selected={false} className="menu-item" disabled={busy} onClick={() => add(r.type, r.with)}>
                  {shareIcon(r.type)} {r.label}
                </button>
              ))}
            </div>
          )}
        </div>
        <ul className="share-list">
          {!shares && !error && <div className="spinner" aria-label={t("common.loading")} />}
          {shares && shares.length === 0 && <li className="muted">{t("share.none")}</li>}
          {shares?.map((s) => <ShareRow key={s.id} share={s} dir={file.dir} onChange={(form) => change(s, form)} onRemove={() => remove(s)} onNotice={onNotice} />)}
        </ul>
        {error && <p className="error">{error}</p>}
        <div className="edit-actions">
          <button className="btn small" disabled={busy} onClick={() => add(LINK)}>🔗 {hasLink ? t("share.anotherLink") : t("share.makeLink")}</button>
          <span className="spacer" />
          <button className="btn primary small" onClick={onClose}>{t("common.close")}</button>
        </div>
      </div>
    </div>
  );
}

/** One share: who, view or edit, and for links the address, a password and an end date. */
function ShareRow({ share: s, dir, onChange, onRemove, onNotice }: { share: Share; dir: boolean; onChange: (form: Record<string, string | number>) => void; onRemove: () => void; onNotice: (m: string) => void }) {
  const link = s.share_type === LINK;
  const [password, setPassword] = useState<string | null>(null);
  const canEdit = (s.permissions & 2) !== 0;
  const name = link ? (s.label || t("share.link")) : s.share_with_displayname || s.share_with || "";
  return (
    <li className="share-row">
      <span className="share-who">{shareIcon(s.share_type)} {name}{s.share_type === GROUP && <small className="muted"> · {t("share.group")}</small>}{s.share_type === TEAM && <small className="muted"> · {t("share.team")}</small>}</span>
      <select value={canEdit ? "edit" : "view"} aria-label={t("share.permission")} onChange={(e) => onChange({ permissions: e.target.value === "edit" ? editBits(dir) : VIEW })}>
        <option value="view">{t("share.view")}</option>
        <option value="edit">{t("share.edit")}</option>
      </select>
      <button className="icon-btn" title={t("share.remove")} aria-label={t("share.remove")} onClick={onRemove}>✕</button>
      {link && (
        <span className="share-link-extra">
          {s.url && <button className="link" onClick={() => void navigator.clipboard.writeText(s.url!).then(() => onNotice(t("files.linkCopied")))}>{t("files.copyLink")}</button>}
          <label>{t("share.until")} <input type="date" value={(s.expiration ?? "").slice(0, 10)} onChange={(e) => onChange({ expireDate: e.target.value })} /></label>
          {password === null ? (
            <button className="link" onClick={() => setPassword("")}>{s.password ? t("share.passwordChange") : t("share.passwordSet")}</button>
          ) : (
            <form className="share-password" onSubmit={(e) => { e.preventDefault(); onChange({ password }); setPassword(null); }}>
              <input type="password" autoFocus value={password} placeholder={t("share.password")} aria-label={t("share.password")} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setPassword(null))} />
              <button className="btn small" disabled={!password}>{t("common.save")}</button>
            </form>
          )}
        </span>
      )}
    </li>
  );
}

const when = (http?: string) => {
  const d = http ? new Date(http) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString(dateLocale(), { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
};

/** A file's earlier versions, newest first; restoring one keeps the current one as a version too. */
export function VersionsDialog({ account, file, onClose, onRestored }: { account: string; file: CloudFile; onClose: () => void; onRestored: () => void }) {
  useEscape(onClose);
  const [versions, setVersions] = useState<CloudVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    if (!file.fileId) return setError(t("versions.unknown"));
    // Newer Nextclouds list the current file among its versions (named by its own time): that one
    // is shown above as Current, not offered for restoring.
    const current = file.modified ? Math.floor(Date.parse(file.modified) / 1000) : NaN;
    backend.cloudVersions(account, file.fileId).then((list) => setVersions(list.filter((v) => Number(v.id) !== current)), (e) => setError(String(e)));
  }, [account, file.fileId]);
  const restore = (v: CloudVersion) => {
    if (!confirm(t("versions.confirm", { name: file.name, when: when(v.modified) }))) return;
    setBusy(v.id);
    backend.cloudRestoreVersion(account, file.fileId!, v.id).then(onRestored, (e) => { setError(String(e)); setBusy(null); });
  };
  return (
    <div className="login-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="login-card versions-dialog">
        <button className="icon-btn close" onClick={onClose} title={t("common.closeEsc")}>✕</button>
        <h1 className="dialog-file-title" title={file.name}>{t("versions.title", { name: file.name })}</h1>
        <p className="hint">{t("versions.current", { when: when(file.modified), size: formatSize(file.size) })}</p>
        <ul className="versions-list">
          {!versions && !error && <div className="spinner" aria-label={t("common.loading")} />}
          {versions && versions.length === 0 && <li className="muted">{t("versions.none")}</li>}
          {versions?.map((v) => (
            <li key={v.id} className="versions-row">
              <span><b>{v.label ?? when(v.modified)}</b>{v.label && <small className="muted"> · {when(v.modified)}</small>}{v.author && <small className="muted"> · {v.author}</small>}</span>
              <span className="muted">{formatSize(v.size)}</span>
              <button className="btn small" disabled={busy !== null} onClick={() => restore(v)}>{busy === v.id ? t("versions.restoring") : t("versions.restore")}</button>
            </li>
          ))}
        </ul>
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}

/** Deleted files: put back where they were, delete for good, or empty the bin. */
export function TrashList({ account, onNotice, reload }: { account: string; onNotice: (m: string) => void; reload: number }) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => backend.cloudTrash(account).then(setItems, (e) => { setError(String(e)); setItems([]); });
  useEffect(() => { setItems(null); setError(null); void load(); }, [account, reload]); // eslint-disable-line react-hooks/exhaustive-deps
  const run = (job: Promise<void>, notice: string) => {
    setBusy(true);
    job.then(() => { onNotice(notice); return load(); }, (e) => setError(String(e))).finally(() => setBusy(false));
  };
  const deletedAt = (s?: number) => (s ? new Date(s * 1000).toLocaleString(dateLocale(), { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
  return (
    <div className="files-list trash-list" role="list">
      <div className="trash-head">
        <span className="hint">{t("trash.hint")}</span>
        <button className="btn small danger" disabled={busy || !items?.length} onClick={() => confirm(t("trash.emptyConfirm")) && run(backend.cloudTrashDelete(account), t("trash.emptied"))}>{t("trash.empty")}</button>
      </div>
      {error && <p className="error files-status">{error}</p>}
      {!items && <div className="spinner" aria-label={t("common.loading")} />}
      {items && items.length === 0 && !error && <p className="empty">{t("trash.none")}</p>}
      {items?.map((i) => (
        <div key={i.id} role="listitem" className="files-row trash-row">
          <span className="files-icon">{i.dir ? "📁" : "📄"}</span>
          <span className="files-name">
            <span>{i.name}</span>
            <small className="muted">{t("trash.was", { folder: i.original.slice(0, i.original.lastIndexOf("/")) || "/" })}</small>
          </span>
          <span className="muted">{deletedAt(i.deleted)}</span>
          <span className="muted">{formatSize(i.size)}</span>
          <span className="trash-actions">
            <button className="btn small" disabled={busy} onClick={() => run(backend.cloudTrashRestore(account, i.id), t("trash.restored", { name: i.name }))}>{t("trash.restore")}</button>
            <button className="icon-btn" disabled={busy} title={t("trash.deleteForGood")} aria-label={t("trash.deleteForGood")}
              onClick={() => confirm(t("trash.deleteConfirm", { name: i.name })) && run(backend.cloudTrashDelete(account, i.id), t("trash.deleted", { name: i.name }))}>✕</button>
          </span>
        </div>
      ))}
    </div>
  );
}

