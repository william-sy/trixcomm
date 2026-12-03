import { useMemo, useState } from "react";
import { Avatar } from "./Avatar";
import { useEscape } from "./hooks";
import { t } from "./i18n";
import type { Conversation, Org } from "./types";

// Go to a chat by typing a bit of its name (⌘K / Ctrl+K, as in Element and Slack): every chat,
// room and channel of every account, best match first; ↑ ↓ to choose, Enter to open. Empty, it
// lists the chats you were in last.

const MAX = 12;

/** How well `name` fits what's typed: a start beats a word start beats anywhere; null: not at all. */
function score(name: string, typed: string): number | null {
  const n = name.toLowerCase();
  if (n.startsWith(typed)) return 0;
  if (new RegExp(`(^|[^\\p{L}\\p{N}])${typed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u").test(n)) return 1;
  if (n.includes(typed)) return 2;
  // Letters in order ("jdv" for "Jan de Vries"), as a last resort.
  let at = 0;
  for (const c of typed) {
    at = n.indexOf(c, at);
    if (at < 0) return null;
    at++;
  }
  return 3;
}

export function QuickSwitcher({ convs, orgs, onOpen, onClose }: {
  convs: Conversation[];
  orgs: Org[];
  onOpen: (conv: Conversation) => void;
  onClose: () => void;
}) {
  useEscape(onClose);
  const [typed, setTyped] = useState("");
  const [index, setIndex] = useState(0);
  const orgName = (id: string) => orgs.find((o) => o.id === id)?.name ?? "";
  const shown = useMemo(() => {
    const open = convs.filter((c) => c.kind !== "team" && !c.invitedBy);
    const q = typed.trim().toLowerCase();
    if (!q) return [...open].sort((a, b) => b.sortKey - a.sortKey).slice(0, MAX);
    return open
      .map((c) => ({ c, s: score(c.name, q) }))
      .filter((x): x is { c: Conversation; s: number } => x.s !== null)
      // Best fit first; then not archived, then the most recent.
      .sort((a, b) => a.s - b.s || Number(!!a.c.archived) - Number(!!b.c.archived) || b.c.sortKey - a.c.sortKey)
      .slice(0, MAX)
      .map((x) => x.c);
  }, [convs, typed]);
  const pick = (c: Conversation | undefined) => { if (c) { onOpen(c); onClose(); } };

  return (
    <div className="quick-switcher-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="quick-switcher" role="dialog" aria-label={t("quick.title")}>
        <input autoFocus value={typed} placeholder={t("quick.placeholder")} aria-label={t("quick.title")}
          spellCheck={false} autoCorrect="off" autoCapitalize="off" autoComplete="off"
          role="combobox" aria-expanded aria-controls="quick-switcher-list" aria-activedescendant={shown[index] ? `quick-${index}` : undefined}
          onChange={(e) => { setTyped(e.target.value); setIndex(0); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(shown.length - 1, i + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
            else if (e.key === "Enter") { e.preventDefault(); pick(shown[index]); }
          }} />
        {!typed.trim() && shown.length > 0 && <div className="quick-switcher-title">{t("quick.recent")}</div>}
        <div className="quick-switcher-list" id="quick-switcher-list" role="listbox">
          {shown.length === 0 && <p className="empty">{t("quick.none")}</p>}
          {shown.map((c, i) => (
            <button key={c.id} id={`quick-${i}`} role="option" aria-selected={i === index} className={`quick-switcher-row ${i === index ? "on" : ""}`}
              onMouseEnter={() => setIndex(i)} onClick={() => pick(c)}>
              <Avatar account={c.orgId} media={c.avatar} name={c.name} channel={c.kind === "channel"} />
              <span className="quick-switcher-name">{c.name}</span>
              {orgs.length > 1 && <small className="muted">{orgName(c.orgId)}</small>}
              {c.unread > 0 && !c.muted && <span className="count">{c.unread > 99 ? "99+" : c.unread}</span>}
            </button>
          ))}
        </div>
        <div className="quick-switcher-hint">{t("quick.hint")}</div>
      </div>
    </div>
  );
}
