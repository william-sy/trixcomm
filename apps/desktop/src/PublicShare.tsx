import { useState } from "react";
import { backend } from "./backend";
import type { CloudFile } from "./types";
import { formatSize } from "./sizes";
import { Gallery, inGallery } from "./Gallery";
import { icon } from "./FilesPane";
import { useEscape } from "./hooks";
import { t } from "./i18n";
import type { PublicShareOpen } from "./filesNav";

// Someone's public share link (…/s/…) on one of your own servers, opened in Trixcomm instead of
// the browser: a shared file straight in the viewer, a shared folder as a list to open from.

const media = (f: CloudFile) => `file::${f.path}`;

export function PublicShare({ share, onClose, onNotice }: { share: PublicShareOpen; onClose: () => void; onNotice: (text: string) => void }) {
  const { account, link, files } = share;
  const viewable = files.filter(inGallery);
  const single = files.length === 1 && !files[0]!.dir ? files[0]! : null;
  const [viewing, setViewing] = useState<number | null>(single && inGallery(single) ? 0 : null);
  const fail = (e: unknown) => onNotice(String(e));
  const save = (f: CloudFile) => void backend.saveMedia(account, media(f), f.name).then((saved) => saved && onNotice(t("files.saved", { name: f.name })), fail);
  const openLocal = (f: CloudFile) => void backend.openMedia(account, media(f), f.name).catch(fail);
  const web = () => { void backend.openUrl(link).catch(fail); onClose(); };
  useEscape(() => (viewing === null ? onClose() : single ? onClose() : setViewing(null)));

  if (viewing !== null) {
    return (
      <Gallery account={account} files={single ? [single] : viewable} start={viewing}
        onClose={() => (single ? onClose() : setViewing(null))} onDownload={save} onOpenLocal={openLocal} onOpenWeb={web} />
    );
  }
  return (
    <div className="login-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="login-card public-share">
        <button className="icon-btn close" onClick={onClose} title={t("common.closeEsc")}>✕</button>
        <h1>{t("publicShare.title")}</h1>
        <p className="hint">{t("publicShare.hint")}</p>
        <div className="public-share-list">
          {files.map((f) => (
            <div key={f.path} className="public-share-row">
              <button className="public-share-name" title={f.name} onClick={() => {
                if (f.dir) return web();
                const at = viewable.indexOf(f);
                return at >= 0 ? setViewing(at) : openLocal(f);
              }}>
                <span aria-hidden>{icon(f)}</span> {f.name}
              </button>
              {!f.dir && <span className="muted small">{formatSize(f.size)}</span>}
              {!f.dir && <button className="link small" onClick={() => save(f)}>{t("files.download")}</button>}
            </div>
          ))}
        </div>
        <button className="btn" onClick={web}>{t("files.openWeb")}</button>
      </div>
    </div>
  );
}
