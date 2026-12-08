import { useEffect, useMemo, useRef, useState } from "react";
import { backend, formatTime, isLive, type SearchHit } from "./backend";
import { Avatar } from "./Avatar";
import { currentSettings, onSettingsChanged, type QuickSearchPrefs } from "./settings";
import { showInFiles } from "./filesNav";
import { icon } from "./FilesPane";
import { useOpenProfile } from "./Profile";
import { t } from "./i18n";
import { Highlight } from "./TitleBar";
import type { CloudFile, Conversation, Member, Org } from "./types";

// The search box in the title bar, Alfred-like: as you type, chats, people, messages and files
// from your accounts, grouped; arrow keys and Enter open one. Which groups and which accounts
// it searches is set in Settings → General → Search.

const PEOPLE_PROTOCOLS = new Set(["matrix", "talk", "mattermost", "zulip"]);
const PER_GROUP = 6;

type Result =
  | { kind: "chat"; key: string; conv: Conversation }
  | { kind: "person"; key: string; account: string; member: Member }
  | { kind: "message"; key: string; hit: SearchHit }
  | { kind: "file"; key: string; account: string; file: CloudFile };

export function useQuickSearchPrefs(): QuickSearchPrefs {
  const [prefs, setPrefs] = useState(currentSettings().quickSearch);
  useEffect(() => onSettingsChanged((s) => setPrefs(s.quickSearch)), []);
  return prefs;
}

/** What the search finds for `query`, in the accounts in view and allowed in Settings. */
function useResults(query: string, accounts: Org[], convs: Conversation[], matchCase: boolean, prefs: QuickSearchPrefs): Result[] {
  const term = query.trim();
  const ids = accounts.filter((o) => !prefs.skip.includes(o.id)).map((o) => o.id);
  const key = ids.join("|");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [people, setPeople] = useState<{ account: string; member: Member }[]>([]);
  const [files, setFiles] = useState<{ account: string; file: CloudFile }[]>([]);
  useEffect(() => {
    setHits([]); setPeople([]); setFiles([]);
    if (!isLive || term.length < 2) return;
    let live = true;
    const timer = window.setTimeout(() => {
      if (prefs.messages) {
        backend.searchMessages(term, null, matchCase).then((all) => live && setHits(all.filter((h) => ids.some((id) => h.conversation.startsWith(`${id}|`))))).catch(() => {});
      }
      if (prefs.people) {
        for (const o of accounts.filter((a) => ids.includes(a.id) && PEOPLE_PROTOCOLS.has(a.protocol))) {
          backend.searchUsers(o.id, term).then((found) => live && setPeople((p) => [...p, ...found.slice(0, PER_GROUP).map((member) => ({ account: o.id, member }))])).catch(() => {});
        }
      }
      if (prefs.files) {
        for (const o of accounts.filter((a) => ids.includes(a.id) && a.protocol === "talk")) {
          backend.cloudSearch(o.id, term).then((found) => live && setFiles((f) => [...f, ...found.slice(0, PER_GROUP).map((file) => ({ account: o.id, file }))])).catch(() => {});
        }
      }
    }, 250);
    return () => { live = false; window.clearTimeout(timer); };
  }, [term, key, matchCase, prefs.messages, prefs.people, prefs.files]); // eslint-disable-line react-hooks/exhaustive-deps

  return useMemo(() => {
    if (term.length < 2) return [];
    const lower = term.toLowerCase();
    const chats: Result[] = prefs.chats
      ? convs.filter((c) => ids.includes(c.orgId) && c.name.toLowerCase().includes(lower)).slice(0, PER_GROUP).map((conv) => ({ kind: "chat", key: `c:${conv.id}`, conv }))
      : [];
    return [
      ...chats,
      ...people.slice(0, PER_GROUP).map((p): Result => ({ kind: "person", key: `p:${p.account}:${p.member.userId}`, ...p })),
      ...hits.slice(0, PER_GROUP * 2).map((hit): Result => ({ kind: "message", key: `m:${hit.message}`, hit })),
      ...files.slice(0, PER_GROUP).map((f): Result => ({ kind: "file", key: `f:${f.account}:${f.file.path}`, ...f })),
    ];
  }, [term, convs, people, hits, files, prefs.chats, key]); // eslint-disable-line react-hooks/exhaustive-deps
}

const GROUP_TITLE = { chat: "search.chats", person: "search.people", message: "search.messages", file: "search.files" } as const;

/** The results under the search box. */
export function QuickSearchResults({ query, accounts, convs, matchCase, onOpenChat, onOpenMessage, onClose, indexed, keyRef }: {
  query: string; accounts: Org[]; convs: Conversation[]; matchCase: boolean;
  onOpenChat: (id: string) => void; onOpenMessage: (conversation: string, message: string) => void; onClose: () => void;
  indexed: number | null;
  /** The search box hands its arrow keys and Enter to the results through this. */
  keyRef: React.MutableRefObject<((e: React.KeyboardEvent) => boolean) | null>;
}) {
  const prefs = useQuickSearchPrefs();
  const results = useResults(query, accounts, convs, matchCase, prefs);
  const openProfile = useOpenProfile();
  const box = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  useEffect(() => setActive(0), [query]);
  const open = (r: Result) => {
    onClose();
    if (r.kind === "chat") onOpenChat(r.conv.id);
    else if (r.kind === "message") onOpenMessage(r.hit.conversation, r.hit.message);
    else if (r.kind === "file") showInFiles(r.account, r.file.path);
    else {
      const at = box.current?.getBoundingClientRect();
      openProfile(r.account, r.member.userId, { x: (at?.left ?? 200) + 40, y: (at?.top ?? 40) + 20 });
    }
  };
  keyRef.current = (e) => {
    if (!results.length) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const next = (active + (e.key === "ArrowDown" ? 1 : results.length - 1)) % results.length;
      setActive(next);
      box.current?.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (e.key === "Enter") { open(results[Math.min(active, results.length - 1)]!); return true; }
    return false;
  };
  const accountName = (id: string) => accounts.find((o) => o.id === id)?.name ?? "";
  const many = accounts.length > 1;
  const nothing = !prefs.chats && !prefs.people && !prefs.messages && !prefs.files;

  return (
    <div ref={box} className="menu search-results" role="listbox" onMouseDown={(e) => e.preventDefault()}>
      {results.length === 0 && <p className="empty small">{nothing ? t("search.allOff") : t("search.none")}</p>}
      {results.map((r, i) => (
        <div key={r.key}>
          {(i === 0 || results[i - 1]!.kind !== r.kind) && <div className="menu-title">{t(GROUP_TITLE[r.kind])}</div>}
          <button data-index={i} role="option" aria-selected={i === active} className={`search-hit ${i === active ? "active" : ""}`} onMouseEnter={() => setActive(i)} onClick={() => open(r)}>
            {r.kind === "chat" && (
              <span className="hit-row">
                <Avatar account={r.conv.orgId} media={r.conv.avatar} name={r.conv.name} className="small" />
                <span className="hit-main"><b>{r.conv.name}</b>{many && <small>{accountName(r.conv.orgId)}</small>}</span>
              </span>
            )}
            {r.kind === "person" && (
              <span className="hit-row">
                <Avatar account={r.account} media={r.member.avatar ?? undefined} name={r.member.name} className="small" />
                <span className="hit-main"><b>{r.member.name}</b><small>{r.member.userId}{many ? ` · ${accountName(r.account)}` : ""}</small></span>
              </span>
            )}
            {r.kind === "message" && (
              <>
                <span className="hit-top"><b>{r.hit.conversationName}</b><span className="row-time">{formatTime(r.hit.at)}</span></span>
                <span className="hit-text">{r.hit.senderName || t("search.you")}: <Highlight text={r.hit.snippet} query={query.trim()} /></span>
              </>
            )}
            {r.kind === "file" && (
              <span className="hit-row">
                <span className="hit-icon" aria-hidden>{icon(r.file)}</span>
                <span className="hit-main"><b>{r.file.name}</b><small>{r.file.path.slice(0, r.file.path.lastIndexOf("/")) || "/"}{many ? ` · ${accountName(r.account)}` : ""}</small></span>
              </span>
            )}
          </button>
        </div>
      ))}
      {prefs.messages && <p className="hint small">{indexed !== null ? t("search.hintIndexed", { count: indexed, formatted: indexed.toLocaleString() }) : t("search.hint")}</p>}
      {prefs.messages && <p className="hint small">{t("search.syntax")}</p>}
      <p className="hint small">{t("search.keys")}</p>
    </div>
  );
}
