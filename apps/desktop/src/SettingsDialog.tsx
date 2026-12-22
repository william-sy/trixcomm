import { useEffect, useRef, useState, type ReactNode } from "react";
import { clearUsage, usageSince, type DayUsage } from "./usage";
import { getVersion } from "@tauri-apps/api/app";
import { Avatar } from "./Avatar";
import { ImageCropper } from "./ImageCropper";
import { backend, isLive, type DeviceInfo, type Profile } from "./backend";
import { RadioNote } from "./Profile";
import { MeshCoreCard, RadioSettings } from "./RadioSettings";
import { dateLocale, languages, t, t as tr, type Clock } from "./i18n";
import { accents, customColors, isMac, macSounds, type Contrast, type FontSize, type Motion, type NotifyLevel, type Settings, type Sounds, type ThemeChoice } from "./settings";
import { Group, Row, Toggle } from "./SettingsRows";
import { comboLabel, comboOf, defaults, keyLabel, shortcuts, type ShortcutId } from "./shortcuts";
import { VERIFIED_EVENT } from "./VerificationDialog";
import { useOrgs } from "./store";
import { OrgAvatar } from "./OrgSwitcher";
import { AudioVideoSettings } from "./AudioVideoSettings";
import { EmojiSettings } from "./EmojiSettings";
import { ExternalDevices } from "./ExternalDevices";
import { playRingtone, RINGTONES, type Ringtone } from "./ringtone";
import { checkForUpdate, installUpdate, updateText, useFromStore, useUpdates } from "./updates";
import type { Org } from "./types";
import { ReconnectButton } from "./Offline";
import { PATTERNS, patternUrl, saveWallpaperPicture, wallpaperPictureUrl, type Wallpaper } from "./wallpaper";

interface Props {
  initialTab?: SettingsTab;
  settings: Settings;
  onChange: (s: Settings) => void;
  onClose: () => void;
}

export type SettingsTab = "general" | "accounts" | "notifications" | "audio" | "devices" | "emoji" | "privacy" | "usage" | "shortcuts" | "about";
const tabs: SettingsTab[] = ["general", "accounts", "notifications", "audio", "devices", "emoji", "privacy", "usage", "shortcuts", "about"];

export function SettingsDialog({ initialTab = "general", settings, onChange, onClose }: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  useEffect(() => setTab(initialTab), [initialTab]);
  useEffect(() => {
    // Escape inside a field cancels that field instead (see the editors below).
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !(e.target instanceof HTMLInputElement) && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const set = (patch: Partial<Settings>) => onChange({ ...settings, ...patch });

  return (
    <div className="login-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="login-card settings">
        <button className="icon-btn close" onClick={onClose} title={t("common.closeEsc")}>✕</button>
        <nav className="settings-nav">
          <h1>{t("settings.title")}</h1>
          {tabs.map((id) => (
            <button key={id} className={`settings-tab ${tab === id ? "on" : ""}`} onClick={() => setTab(id)}>{t(`settings.tab.${id}`)}</button>
          ))}
        </nav>
        <div className="settings-body">
          {tab === "general" && <General settings={settings} set={set} />}
          {tab === "accounts" && <Accounts settings={settings} set={set} />}
          {tab === "notifications" && <Notifications settings={settings} set={set} />}
          {tab === "audio" && <AudioVideoSettings settings={settings} set={set} />}
          {tab === "devices" && <ExternalDevices settings={settings} set={set} />}
          {tab === "emoji" && <EmojiSettings settings={settings} set={set} />}
          {tab === "privacy" && <Privacy settings={settings} set={set} />}
          {tab === "usage" && <ScreenTime />}
          {tab === "shortcuts" && <Shortcuts settings={settings} set={set} />}
          {tab === "about" && <About settings={settings} set={set} />}
        </div>
      </div>
    </div>
  );
}

type Section = { settings: Settings; set: (patch: Partial<Settings>) => void };

function Segmented<T extends string>({ value, options, label, onPick }: { value: T; options: readonly T[]; label: (v: T) => string; onPick: (v: T) => void }) {
  return (
    <div className="segmented" role="radiogroup">
      {options.map((o) => (
        <button key={o} role="radio" aria-checked={value === o} className={value === o ? "on" : ""} onClick={() => onPick(o)}>{label(o)}</button>
      ))}
    </div>
  );
}

/** The chat wallpaper: none, a pattern or your own picture; for a picture, how it fits and fades. */
function WallpaperRows({ settings, set }: Section) {
  const [picture, setPicture] = useState<string | null>(null);
  useEffect(() => void wallpaperPictureUrl(settings.wallpaperPicture).then(setPicture), [settings.wallpaperPicture]);
  const [failed, setFailed] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const tile = (value: Wallpaper | null, label: string, content: ReactNode, pattern?: string) => (
    <button type="button" key={value ?? "none"} className={`bg-tile ${pattern ? "pattern" : ""} ${settings.wallpaper === value ? "on" : ""}`} title={label} aria-label={label}
      aria-pressed={settings.wallpaper === value} style={pattern ? { backgroundImage: `url("${pattern}")` } : undefined} onClick={() => set({ wallpaper: value })}>
      {content}
    </button>
  );
  return (
    <>
      <Row label={t("settings.wallpaper")} hint={t("settings.wallpaperHint")} wide>
        <div className="bg-grid">
          {tile(null, t("settings.wallpaper.none"), <span>⃠</span>)}
          {PATTERNS.map((p) => tile(p, t(`settings.wallpaper.${p}`), null, patternUrl(p)))}
          {picture && tile("picture", t("settings.wallpaper.picture"), <img src={picture} alt="" />)}
          <button type="button" className="bg-tile add" title={t("settings.wallpaper.upload")} aria-label={t("settings.wallpaper.upload")} onClick={() => file.current?.click()}>＋</button>
        </div>
        <input ref={file} type="file" accept="image/*" hidden onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (!f) return;
          setFailed(false);
          saveWallpaperPicture(f).then((at) => set({ wallpaper: "picture", wallpaperPicture: at }), () => setFailed(true));
        }} />
        {failed && <p className="error">{t("settings.wallpaper.failed")}</p>}
      </Row>
      {settings.wallpaper === "picture" && <>
        <Row label={t("settings.wallpaperFit")}>
          <Segmented value={settings.wallpaperFit} options={["fill", "tile"] as const} label={(v) => t(`settings.wallpaperFit.${v}`)} onPick={(wallpaperFit) => set({ wallpaperFit })} />
        </Row>
        <Row label={t("settings.wallpaperFade")} hint={t("settings.wallpaperFadeHint")}>
          <input type="range" className="wallpaper-fade" min={0} max={90} step={5} value={settings.wallpaperFade} aria-label={t("settings.wallpaperFade")}
            onChange={(e) => set({ wallpaperFade: Number(e.target.value) })} />
        </Row>
      </>}
    </>
  );
}

function General({ settings, set }: Section) {
  return (
    <>
      <Group title={t("settings.group.look")}>
        <Row label={t("settings.theme")}>
          <Segmented value={settings.theme} options={["system", "light", "dark"] as ThemeChoice[]} label={(v) => tr(`settings.theme.${v}`)} onPick={(theme) => set({ theme })} />
        </Row>
        <Row label={t("settings.contrast")} hint={t("settings.contrastHint")}>
          <Segmented value={settings.contrast ?? "system"} options={["system", "normal", "high"] as Contrast[]} label={(v) => t(`settings.contrast.${v}`)} onPick={(contrast) => set({ contrast })} />
        </Row>
        <Row label={t("settings.motion")} hint={t("settings.motionHint")}>
          <Segmented value={settings.motion ?? "system"} options={["system", "reduced"] as Motion[]} label={(v) => t(`settings.motion.${v}`)} onPick={(motion) => set({ motion })} />
        </Row>
        <Row label={t("settings.textSize")}>
          <Segmented value={settings.fontSize} options={["small", "normal", "large", "xlarge"] as FontSize[]} label={(v) => t(`settings.size.${v}`)} onPick={(fontSize) => set({ fontSize })} />
        </Row>
        <Row label={t("settings.accent")} wide>
          <div className="swatches">
            <button className={`swatch default ${settings.accent === null ? "on" : ""}`} title={t("settings.accentDefault")} onClick={() => set({ accent: null })}>A</button>
            {accents.map((a) => (
              <button key={a.color} className={`swatch ${settings.accent === a.color ? "on" : ""}`} title={t(a.name)} style={{ background: a.color }} onClick={() => set({ accent: a.color })} />
            ))}
            <label className="swatch custom" title={t("settings.accentCustom")}>
              <input type="color" value={settings.accent ?? "#5b5fc7"} onChange={(e) => set({ accent: e.target.value })} />
            </label>
          </div>
        </Row>
        <Row label={t("settings.colors")} wide>
          <div className="color-grid">
            {customColors.map((name) => (
              <label key={name} className="color-pick">
                <input type="color" value={settings.colors[name] ?? (getComputedStyle(document.documentElement).getPropertyValue(name).trim().slice(0, 7) || "#ffffff")}
                  onChange={(e) => set({ colors: { ...settings.colors, [name]: e.target.value } })} />
                <span>{t(`settings.color.${name.slice(2)}` as Parameters<typeof t>[0])}</span>
              </label>
            ))}
          </div>
          {Object.keys(settings.colors).length > 0 && <button className="btn small" onClick={() => set({ colors: {} })}>{t("settings.colorsReset")}</button>}
        </Row>
        <WallpaperRows settings={settings} set={set} />
      </Group>

      <Group title={t("settings.group.region")}>
        <Row label={t("settings.language")}>
          <select className="language" value={settings.language} onChange={(e) => set({ language: e.target.value })}>
            <option value="system">{t("settings.languageSystem")}</option>
            {languages.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
          </select>
        </Row>
        <Row label={t("settings.clock")}>
          <Segmented value={settings.clock} options={["system", "24", "12"] as Clock[]} label={(v) => t(`settings.clock.${v}`)} onPick={(clock) => set({ clock })} />
        </Row>
      </Group>

      <Group title={t("settings.app")}>
        <Autostart />
        <Toggle label={t("settings.app.closeToTray")} checked={settings.closeToTray} onChange={(closeToTray) => set({ closeToTray })} />
        <Toggle label={t("settings.app.spellCheck")} checked={settings.spellCheck} onChange={(spellCheck) => set({ spellCheck })} />
      </Group>

      <Group title={t("settings.messages")}>
        <Row label={t("settings.sendWith")} hint={settings.enterSends ? t("settings.sendWith.enterHint") : t("settings.sendWith.modHint", { key: isMac ? "⌘" : "Ctrl" })}>
          <Segmented value={settings.enterSends ? "enter" : "mod"} options={["enter", "mod"] as const}
            label={(v) => (v === "enter" ? t("settings.sendWith.enter") : isMac ? "⌘ + Enter" : "Ctrl + Enter")} onPick={(v) => set({ enterSends: v === "enter" })} />
        </Row>
        <Row label={t("settings.emojiSize")}>
          <Segmented value={settings.emojiSize} options={["small", "medium", "large"] as const} label={(v) => t(`settings.size.${v === "medium" ? "normal" : v}`)} onPick={(emojiSize) => set({ emojiSize })} />
        </Row>
        <Row label={t("settings.density")}>
          <Segmented value={settings.density} options={["comfortable", "compact"] as const} label={(v) => t(`settings.density.${v}`)} onPick={(density) => set({ density })} />
        </Row>
      </Group>

      <Group title={t("settings.presence")}>
        <Row label={t("settings.presence.awayAfter")}>
          <select value={settings.awayAfter} onChange={(e) => set({ awayAfter: Number(e.target.value) })}>
            {[5, 10, 15, 30, 60].map((m) => <option key={m} value={m}>{t("settings.presence.minutes", { count: m })}</option>)}
            <option value={0}>{t("settings.presence.never")}</option>
          </select>
        </Row>
        <Toggle label={t("settings.presence.meetings")} checked={settings.meetingStatus} onChange={(meetingStatus) => set({ meetingStatus })} />
      </Group>

      <SearchSettings settings={settings} set={set} />

      <p className="hint">{t("settings.hint")}</p>
    </>
  );
}

/** What the search box searches: its groups, and the accounts it leaves out. */
function SearchSettings({ settings, set }: Section) {
  const orgs = useOrgs();
  const q = settings.quickSearch;
  const put = (patch: Partial<typeof q>) => set({ quickSearch: { ...q, ...patch } });
  return (
    <Group title={t("settings.search")}>
      <Row hint={t("settings.search.hint")} />
      <Toggle label={t("settings.search.chats")} checked={q.chats} onChange={(chats) => put({ chats })} />
      <Toggle label={t("settings.search.people")} checked={q.people} onChange={(people) => put({ people })} />
      <Toggle label={t("settings.search.messages")} checked={q.messages} onChange={(messages) => put({ messages })} />
      <Toggle label={t("settings.search.files")} checked={q.files} onChange={(files) => put({ files })} />
      {orgs.length > 1 && (
        <Row label={t("settings.search.accounts")} wide>
          <div className="search-accounts">
            {orgs.map((o) => (
              <label key={o.id} className="search-account">
                <input type="checkbox" checked={!q.skip.includes(o.id)} onChange={(e) => put({ skip: e.target.checked ? q.skip.filter((id) => id !== o.id) : [...q.skip, o.id] })} />
                <span>{o.name}</span>
              </label>
            ))}
          </div>
        </Row>
      )}
    </Group>
  );
}

/** Start-at-login lives in the OS, so it's read from and written to the host. */
function Autostart() {
  const [on, setOn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const store = useFromStore();
  useEffect(() => { if (isLive) backend.autostart().then(setOn).catch(() => setOn(false)); }, []);
  const toggle = (value: boolean) => backend.setAutostart(value).then(() => { setOn(value); setError(null); }).catch((e) => setError(String(e)));
  // A copy from the Microsoft Store starts with Windows through its package, switched in Windows.
  if (store) return <Row label={t("settings.app.autostart")} hint={t("settings.app.autostartStore")} />;
  return <Toggle label={t("settings.app.autostart")} hint={error ?? undefined} checked={!!on} disabled={on === null} onChange={toggle} />;
}

// ---- Accounts ----

function Accounts({ settings, set }: Section) {
  const orgs = useOrgs();
  if (!orgs.length) return <p className="empty">{t("settings.accounts.none")}</p>;
  return <>{orgs.map((o) => <AccountCard key={o.id} org={o} settings={settings} set={set} />)}</>;
}

function AccountCard({ org, settings, set }: { org: Org } & Section) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(org.displayName);
  const [error, setError] = useState<string | null>(null);
  const [cropping, setCropping] = useState(false);
  const run = (p: Promise<unknown>) => p.then(() => setError(null)).catch((e) => setError(String(e)));

  const saveName = () => {
    setEditing(false);
    if (name.trim() && name.trim() !== org.displayName) run(backend.setDisplayName(org.id, name.trim()));
  };

  return (
    <section className="account-card">
      <div className="account-head">
        <button className="room-avatar editable" title={org.protocol === "mesh" || org.protocol === "meshcore" ? undefined : t("settings.accounts.changePicture")} disabled={!isLive || org.protocol === "mesh" || org.protocol === "meshcore"} onClick={() => setCropping(true)}>
          <Avatar account={org.id} media={org.avatar} name={org.displayName} className="big" />
        </button>
        <div className="account-text">
          {editing ? (
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onBlur={saveName} onKeyDown={(e) => { if (e.key === "Enter") saveName(); if (e.key === "Escape") { setName(org.displayName); setEditing(false); } }} />
          ) : (
            <button className="field editable" title={t("room.clickToEdit")} onClick={() => { setName(org.displayName); setEditing(true); }}>{org.displayName}</button>
          )}
          <span className="muted">{org.userId}</span>
          <span className="muted">{org.name} · {t(`settings.protocol.${org.protocol}`)}</span>
          {org.offline && (
            <span className="offline-line">
              <span className="offline-dot" /> {t("offline.label")}: {org.offline} <ReconnectButton accounts={[org.id]} />
            </span>
          )}
        </div>
        {/* Colour of this account's tile in the org switcher and its badges. */}
        <label className="org-color" title={t("settings.accounts.color")}>
          <OrgAvatar org={org} size={28} />
          <input type="color" value={org.color} onChange={(e) => set({ orgColors: { ...settings.orgColors, [org.id]: e.target.value } })} />
        </label>
        {settings.orgColors[org.id] && (
          <button className="link small" onClick={() => { const { [org.id]: _, ...rest } = settings.orgColors; set({ orgColors: rest }); }}>{t("shortcuts.reset")}</button>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      {cropping && <ImageCropper title={t("settings.accounts.changePicture")} onCrop={(png) => backend.setAvatar(org.id, png)} onClose={() => setCropping(false)} />}
      {org.protocol === "matrix" && <ContactInfos org={org} />}
      {org.protocol === "mesh" || org.protocol === "meshcore" ? <RadioCard org={org} /> : <Sessions org={org} />}
    </section>
  );
}

/** A mesh radio: how it's doing (its name is edited above, as for any account), its settings. */
function RadioCard({ org }: { org: Org }) {
  const [radio, setRadio] = useState<Profile["radio"]>(null);
  useEffect(() => {
    if (isLive) void backend.profile(org.id, org.userId).then((p) => setRadio(p.radio ?? null)).catch(() => {});
  }, [org.id, org.userId, org.displayName]);
  return (
    <div className="radio-card">
      <p className="hint">{t("settings.accounts.radioHint")}</p>
      {radio && <RadioNote node={radio} />}
      {org.protocol === "meshcore" ? <MeshCoreCard account={org.id} /> : <RadioSettings account={org.id} />}
    </div>
  );
}

function Sessions({ org }: { org: Org }) {
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [page, setPage] = useState<string | null>(null);
  const load = () =>
    backend.devices(org.id).then((d) => { setDevices(d); setError(null); }).catch((e) => {
      if (!String(e).includes("not supported")) return setError(String(e));
      setUnsupported(true);
      backend.securityPage(org.id).then(setPage, () => {});
    });
  useEffect(() => {
    if (!isLive) return;
    load();
    window.addEventListener(VERIFIED_EVENT, load);
    return () => window.removeEventListener(VERIFIED_EVENT, load);
  }, [org.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (unsupported) return page ? (
    <div className="sessions">
      <h2>{t("settings.sessions.title")}</h2>
      <p className="hint">{t("settings.sessions.onServer")}</p>
      <button className="btn small" onClick={() => void backend.openUrl(page).catch(() => {})}>{t("settings.sessions.openServer")}</button>
    </div>
  ) : <p className="hint">{t("settings.sessions.unsupported")}</p>;
  return (
    <div className="sessions">
      <h2>{t("settings.sessions.title")}</h2>
      {error && <p className="error">{error}</p>}
      {!devices && !error && <p className="muted">{t("common.loading")}</p>}
      {devices?.map((d) => <Session key={d.id} org={org} device={d} onChanged={load} />)}
    </div>
  );
}

/** Email addresses and phone numbers linked to the account (used for password resets, finding you). */
function ContactInfos({ org }: { org: Org }) {
  const [items, setItems] = useState<{ medium: string; address: string }[] | null>(null);
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<null | { token: string; stage: "mail" | "password" | "browser"; session?: string }>(null);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const load = () => backend.contactInfos(org.id).then(setItems).catch((e) => setError(String(e)));
  useEffect(() => { if (isLive) load(); }, [org.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const start = () => backend.addEmailStart(org.id, email.trim()).then((token) => { setStep({ token, stage: "mail" }); setError(null); }).catch((e) => setError(String(e)));
  const finish = async (auth: Parameters<typeof backend.addEmailFinish>[2]) => {
    if (!step) return;
    try {
      const result = await backend.addEmailFinish(org.id, step.token, auth);
      if (result.kind === "done") { setStep(null); setEmail(""); setPassword(""); setError(null); return load(); }
      if (result.kind === "needsPassword") return setStep({ ...step, stage: "password" });
      backend.openUrl(result.url);
      setStep({ ...step, stage: "browser", session: result.session });
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div className="contact-infos">
      <h2>{t("settings.contacts.title")}</h2>
      {items?.length === 0 && <p className="hint">{t("settings.contacts.none")}</p>}
      {items?.map((c) => (
        <div key={`${c.medium}:${c.address}`} className="contact-row">
          <span>{c.medium === "email" ? "✉️" : "📱"} {c.address}</span>
          <button className="icon-btn" title={t("common.remove")} onClick={() => confirm(t("settings.contacts.removeConfirm", { address: c.address })) && backend.removeContactInfo(org.id, c.medium, c.address).then(load).catch((e) => setError(String(e)))}>✕</button>
        </div>
      ))}
      {!step && (
        <form className="contact-add" onSubmit={(e) => { e.preventDefault(); if (email.includes("@")) void start(); }}>
          <input type="email" value={email} placeholder={t("settings.contacts.addPlaceholder")} onChange={(e) => setEmail(e.target.value)} />
          <button className="btn small" disabled={!email.includes("@")}>{t("settings.contacts.add")}</button>
        </form>
      )}
      {step?.stage === "mail" && (
        <div className="session-confirm">
          <span className="muted">{t("settings.contacts.checkMail", { email })}</span>
          <button className="btn primary small" onClick={() => void finish({ kind: "none" })}>{t("settings.contacts.confirmed")}</button>
          <button className="btn small" onClick={() => setStep(null)}>{t("common.cancel")}</button>
        </div>
      )}
      {step?.stage === "password" && (
        <form className="session-confirm" onSubmit={(e) => { e.preventDefault(); void finish({ kind: "password", password }); }}>
          <input type="password" autoFocus placeholder={t("settings.sessions.password")} value={password} onChange={(e) => setPassword(e.target.value)} />
          <button className="btn primary small" disabled={!password}>{t("settings.contacts.add")}</button>
          <button type="button" className="btn small" onClick={() => setStep(null)}>{t("common.cancel")}</button>
        </form>
      )}
      {step?.stage === "browser" && (
        <div className="session-confirm">
          <span className="muted">{t("settings.sessions.browserStep")}</span>
          <button className="btn primary small" onClick={() => void finish({ kind: "browser", session: step.session! })}>{t("settings.sessions.browserDone")}</button>
          <button className="btn small" onClick={() => setStep(null)}>{t("common.cancel")}</button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function Session({ org, device, onChanged }: { org: Org; device: DeviceInfo; onChanged: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(device.name ?? "");
  const [step, setStep] = useState<null | { kind: "password" } | { kind: "browser"; session: string }>(null);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);

  const rename = () => {
    setRenaming(false);
    if (name.trim() && name.trim() !== device.name) backend.renameDevice(org.id, device.id, name.trim()).then(onChanged).catch((e) => setError(String(e)));
  };

  const signOut = async (auth: Parameters<typeof backend.signOutDevice>[2]) => {
    try {
      const result = await backend.signOutDevice(org.id, device.id, auth);
      if (result.kind === "done") return onChanged();
      if (result.kind === "needsPassword") return setStep({ kind: "password" });
      backend.openUrl(result.url);
      setStep({ kind: "browser", session: result.session });
    } catch (e) {
      setError(String(e));
    }
  };

  const seen = device.lastSeenTs ? new Date(device.lastSeenTs).toLocaleString(dateLocale(), { dateStyle: "medium", timeStyle: "short" }) : null;
  return (
    <div className="session">
      <div className="session-main">
        {renaming ? (
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onBlur={rename} onKeyDown={(e) => { if (e.key === "Enter") rename(); if (e.key === "Escape") setRenaming(false); }} />
        ) : (
          <button className="field editable" title={t("settings.sessions.rename")} onClick={() => setRenaming(true)}>{device.name || device.id}</button>
        )}
        <span className="muted">
          {device.id}
          {seen && ` · ${t("settings.sessions.lastSeen", { when: seen })}`}
          {device.lastSeenIp && ` · ${device.lastSeenIp}`}
        </span>
      </div>
      <div className="session-badges">
        {device.current && <span className="tag accent">{t("settings.sessions.current")}</span>}
        {device.verified !== null && <span className={`tag ${device.verified ? "ok" : "warn"}`}>{device.verified ? t("settings.sessions.verified") : t("settings.sessions.unverified")}</span>}
        {device.verified === false && !step && (
          <button className="btn small" onClick={() => backend.startVerification(org.id, org.userId, device.current ? null : device.id).catch((e) => setError(String(e)))}>
            {device.current ? t("verify.thisSession") : t("verify.start")}
          </button>
        )}
        {!device.current && !step && <button className="btn small" onClick={() => signOut({ kind: "none" })}>{t("settings.sessions.signOut")}</button>}
      </div>
      {step?.kind === "password" && (
        <form className="session-confirm" onSubmit={(e) => { e.preventDefault(); signOut({ kind: "password", password }); setPassword(""); }}>
          <input type="password" autoFocus placeholder={t("settings.sessions.password")} value={password} onChange={(e) => setPassword(e.target.value)} />
          <button className="btn primary small" disabled={!password}>{t("settings.sessions.signOut")}</button>
          <button type="button" className="btn small" onClick={() => setStep(null)}>{t("common.cancel")}</button>
        </form>
      )}
      {step?.kind === "browser" && (
        <div className="session-confirm">
          <span className="muted">{t("settings.sessions.browserStep")}</span>
          <button className="btn primary small" onClick={() => signOut({ kind: "browser", session: step.session })}>{t("settings.sessions.browserDone")}</button>
          <button className="btn small" onClick={() => setStep(null)}>{t("common.cancel")}</button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

// ---- Notifications ----

const levels: NotifyLevel[] = ["all", "mentions", "off"];

function Notifications({ settings, set }: Section) {
  const notify = settings.notify;
  const [keyword, setKeyword] = useState("");
  const setNotify = (patch: Partial<Settings["notify"]>) => set({ notify: { ...notify, ...patch } });
  const addKeyword = () => {
    const k = keyword.trim();
    if (k && !notify.keywords.some((x) => x.toLowerCase() === k.toLowerCase())) setNotify({ keywords: [...notify.keywords, k] });
    setKeyword("");
  };

  return (
    <>
      <Group title={t("settings.notify.group")}>
        <Row label={t("settings.notify.chats")}>
          <Segmented value={notify.chats} options={levels} label={(v) => t(`settings.notify.level.${v}`)} onPick={(chats) => setNotify({ chats })} />
        </Row>
        <Row label={t("settings.notify.channels")}>
          <Segmented value={notify.channels} options={levels} label={(v) => t(`settings.notify.level.${v}`)} onPick={(channels) => setNotify({ channels })} />
        </Row>
        <Toggle label={t("settings.notify.calls")} checked={notify.calls} onChange={(calls) => setNotify({ calls })} />
        {notify.calls && <Toggle label={t("settings.notify.silentCalls")} hint={t("settings.notify.silentCallsHint")} checked={notify.silentCalls} onChange={(silentCalls) => setNotify({ silentCalls })} />}
      </Group>

      <Group title={t("settings.notify.meetings")}>
        <Row label={t("settings.notify.meetingsWhen")}>
          <select value={settings.reminderMinutes} onChange={(e) => set({ reminderMinutes: Number(e.target.value) })}>
            {REMINDER_MINUTES.map((m) => <option key={m} value={m}>{m ? t("settings.notify.minutesBefore", { count: m }) : t("settings.notify.noReminder")}</option>)}
          </select>
        </Row>
        {settings.reminderMinutes > 0 && (
          <Row label={t("settings.notify.meetingsHow")} hint={t("settings.notify.meetingsHint")}>
            <Segmented value={settings.meetingReminder} options={["window", "app"] as Settings["meetingReminder"][]} label={(v) => t(`settings.notify.meetings.${v}`)} onPick={(meetingReminder) => set({ meetingReminder })} />
          </Row>
        )}
      </Group>

      <Group title={t("settings.notify.keywords")}>
        <Row hint={t("settings.notify.keywordsHint")} wide>
          <div className="keywords">
            {notify.keywords.map((k) => (
              <span key={k} className="chip">{k}<button title={t("common.remove")} onClick={() => setNotify({ keywords: notify.keywords.filter((x) => x !== k) })}>✕</button></span>
            ))}
            <input value={keyword} placeholder={t("settings.notify.addKeyword")} onChange={(e) => setKeyword(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") addKeyword(); }} onBlur={addKeyword} />
          </div>
        </Row>
      </Group>

      <Group title={t("settings.sound.title")}>
        {(["message", "mention", "call"] as (keyof Sounds)[]).map((kind) => (
          <SoundRow key={kind} kind={kind} value={settings.sounds[kind]} onPick={(v) => set({ sounds: { ...settings.sounds, [kind]: v } })} />
        ))}
        <RingtoneRow field="ringtone" settings={settings} set={set} />
        <RingtoneRow field="reminderSound" settings={settings} set={set} />
      </Group>
      <NtfySection settings={settings} set={set} />
      <p className="hint">{t("settings.notify.perChat")}</p>
    </>
  );
}

/** A long random topic name: on ntfy.sh anyone who knows a topic can read it. */
const randomTopic = () => `trixcomm-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join("")}`;

/** ntfy add-on: notifications also to an ntfy topic (the ntfy app on your phone), e.g. while you're away. */
function NtfySection({ settings, set }: Section) {
  const ntfy = settings.ntfy;
  const update = (patch: Partial<Settings["ntfy"]>) => set({ ntfy: { ...ntfy, ...patch } });
  const [token, setToken] = useState("");
  const [hasToken, setHasToken] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => { if (isLive) void backend.hasNtfyToken().then(setHasToken).catch(() => {}); }, []);
  const saveToken = (value: string | null) => backend.setNtfyToken(value).then(() => { setToken(""); setHasToken(!!value); }, (e) => setStatus(String(e)));
  return (
    <Group title={t("settings.ntfy.title")} className="ntfy">
      <Toggle label={t("settings.ntfy.enable")} hint={t("settings.ntfy.hint")} checked={ntfy.enabled} onChange={(enabled) => update({ enabled, topic: ntfy.topic || randomTopic() })} />
      {ntfy.enabled && (
        <>
          <Row label={t("settings.ntfy.server")}>
            <input value={ntfy.server} placeholder="https://ntfy.sh" onChange={(e) => update({ server: e.target.value.trim() })} />
          </Row>
          <Row label={t("settings.ntfy.topic")} hint={t("settings.ntfy.topicHint")}>
            <input value={ntfy.topic} onChange={(e) => update({ topic: e.target.value.replace(/[^A-Za-z0-9_-]/g, "") })} />
            <button type="button" className="btn small" onClick={() => update({ topic: randomTopic() })}>{t("settings.ntfy.newTopic")}</button>
          </Row>
          <Row label={t("settings.ntfy.token")}>
            <input type="password" value={token} placeholder={hasToken ? t("settings.ntfy.tokenSaved") : t("settings.ntfy.tokenNone")} onChange={(e) => setToken(e.target.value)} />
            <button type="button" className="btn small" disabled={!token.trim()} onClick={() => void saveToken(token)}>{t("common.save")}</button>
            {hasToken && <button type="button" className="btn small" onClick={() => void saveToken(null)}>{t("common.remove")}</button>}
          </Row>
          <Row label={t("settings.ntfy.whenLabel")}>
            <Segmented value={ntfy.when} options={["away", "always"] as const} label={(v) => t(`settings.ntfy.when.${v}`)} onPick={(when) => update({ when })} />
          </Row>
          <Toggle label={t("settings.ntfy.includeText")} hint={t("settings.ntfy.includeTextHint")} checked={ntfy.includeText} onChange={(includeText) => update({ includeText })} />
          <Row label={status ?? undefined}>
            <button type="button" className="btn small" disabled={!isLive || !ntfy.topic}
              onClick={() => { setStatus(null); backend.testNtfy().then(() => setStatus(t("settings.ntfy.testSent")), (e) => setStatus(String(e))); }}>{t("settings.ntfy.test")}</button>
          </Row>
        </>
      )}
    </Group>
  );
}

const RINGTONE_MAX = 5 * 1024 * 1024;
const REMINDER_MINUTES = [1, 5, 10, 15, 30, 0];

/** The ringtone or the reminder sound: one of Trixcomm's tunes or your own sound file, with a preview. */
function RingtoneRow({ field, settings, set }: Section & { field: "ringtone" | "reminderSound" }) {
  const [stop, setStop] = useState<(() => void) | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => () => stop?.(), [stop]);
  const preview = (which: Ringtone = settings[field]) => {
    stop?.();
    const end = playRingtone(1, which);
    const done = () => { end(); setStop(null); };
    setStop(() => done);
    window.setTimeout(done, 8000);
  };
  // Previewed once the dropdown has closed.
  const pick = (which: Ringtone) => { set({ [field]: which }); window.setTimeout(() => preview(which), 150); };
  const upload = async (file: File) => {
    setError(null);
    if (file.size > RINGTONE_MAX) return setError(t("settings.ringtone.tooBig"));
    try {
      await backend.saveRingtone(new Uint8Array(await file.arrayBuffer()));
      set({ [field]: "custom", ringtoneName: file.name });
      preview("custom");
    } catch (e) { setError(String(e)); }
  };
  return (
    <Row label={t(field === "ringtone" ? "settings.ringtone" : "settings.reminderSound")} hint={error ?? (field === "reminderSound" ? t("settings.ringtone.hint") : undefined)}>
      <select value={settings[field]} onChange={(e) => pick(e.target.value as Ringtone)}>
        {RINGTONES.filter((r) => field === "reminderSound" || r !== "chime").map((r) => <option key={r} value={r}>{t(`settings.ringtone.${r}`)}</option>)}
        {settings.ringtoneName && <option value="custom">{t("settings.ringtone.custom", { name: settings.ringtoneName })}</option>}
      </select>
      <button className="btn small" onClick={() => (stop ? stop() : preview())}>{stop ? t("settings.ringtone.stop") : t("settings.ringtone.play")}</button>
      <label className={`btn small file-btn ${isLive ? "" : "disabled"}`}>
        {t("settings.ringtone.choose")}
        <input type="file" accept="audio/*" hidden disabled={!isLive} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void upload(f); }} />
      </label>
    </Row>
  );
}

function SoundRow({ kind, value, onPick }: { kind: keyof Sounds; value: string; onPick: (v: string) => void }) {
  return (
    <Row label={t(`settings.sound.${kind}`)}>
      <select value={value} onChange={(e) => onPick(e.target.value)}>
        <option value="default">{t("settings.sound.default")}</option>
        <option value="none">{t("settings.sound.none")}</option>
        {isMac && macSounds.map((s) => <option key={s} value={s}>{s}</option>)}
      </select>
      {/* The host reads the sound from its prefs, which the parent has just pushed. */}
      <button className="btn small" disabled={!isLive} onClick={() => backend.testNotification(kind, t("settings.sound.testTitle"), t(`settings.sound.${kind}`)).catch(() => {})}>{t("settings.sound.test")}</button>
    </Row>
  );
}

// ---- Shortcuts ----

function Shortcuts({ settings, set }: Section) {
  // The shortcut being recorded; the next key press (with modifiers) becomes its combo.
  const [recording, setRecording] = useState<ShortcutId | null>(null);
  const combo = (id: ShortcutId) => settings.shortcuts[id] ?? defaults[id];
  const ids = Object.keys(defaults) as ShortcutId[];
  const clash = (id: ShortcutId) => ids.find((other) => other !== id && combo(other) === combo(id));
  const assign = (id: ShortcutId, value: string | null) => {
    const next = { ...settings.shortcuts };
    if (value === null || value === defaults[id]) delete next[id];
    else next[id] = value;
    set({ shortcuts: next });
  };
  const capture = (id: ShortcutId) => (e: React.KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation(); // don't run the old shortcut while recording
    if (e.key === "Escape") return setRecording(null);
    const value = comboOf(e);
    if (!value) return; // just a modifier so far
    assign(id, value);
    setRecording(null);
  };
  return (
    <>
      {shortcuts.map((g) => (
        <section key={g.group}>
          <h2>{t(g.group)}</h2>
          <dl className="shortcut-list">
            {g.items.map((s) => (
              <div key={"id" in s ? s.id : s.keys}>
                <dt>{t(s.label)}</dt>
                <dd>
                  {"id" in s ? (
                    <>
                      {clash(s.id) && <span className="tag warn" title={t("shortcuts.clashHint")}>{t("shortcuts.clash")}</span>}
                      {settings.shortcuts[s.id] && <button className="link small" onClick={() => assign(s.id, null)}>{t("shortcuts.reset")}</button>}
                      <button className={`shortcut-capture ${recording === s.id ? "on" : ""}`} title={t("shortcuts.change")}
                        onClick={() => setRecording(recording === s.id ? null : s.id)} onKeyDown={recording === s.id ? capture(s.id) : undefined} onBlur={() => setRecording(null)}>
                        {recording === s.id ? t("shortcuts.pressKeys") : <kbd>{comboLabel(combo(s.id))}</kbd>}
                      </button>
                    </>
                  ) : (
                    <kbd className="fixed">{keyLabel(s.keys)}</kbd>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
      <div className="shortcut-footer">
        <p className="hint">{t("shortcuts.howTo")}</p>
        {Object.keys(settings.shortcuts).length > 0 && <button className="btn small" onClick={() => set({ shortcuts: {} })}>{t("shortcuts.resetAll")}</button>}
      </div>
    </>
  );
}

// ---- Privacy ----

const SPONSOR = "https://selectedwithtrust.com";

function About({ settings, set }: Section) {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => { if (isLive) void getVersion().then(setVersion).catch(() => {}); }, []);
  const update = useUpdates();
  const store = useFromStore();
  return (
    <>
      <section>
        <h2>Trixcomm</h2>
        <p>{t("about.version", { version: version ?? "—" })}</p>
        {store ? <p className="hint">{t("update.fromStore")}</p> : (
        <>
        <div className="about-update">
          {update.available ? (
            <>
              <span>{updateText(update)}</span>
              <button className="btn primary small" disabled={update.blocked || update.installing !== undefined} title={update.blocked ? t("update.afterCall") : undefined} onClick={() => void installUpdate()}>{t("update.restart")}</button>
            </>
          ) : (
            <>
              <button className="btn small" disabled={!isLive || update.checking} onClick={() => void checkForUpdate()}>{update.checking ? t("update.checking") : t("update.checkNow")}</button>
              {update.upToDate && <span className="muted">{t("update.upToDate")}</span>}
            </>
          )}
        </div>
        {update.error && <p className="error">{update.error}</p>}
        <label className="toggle-row">
          <input type="checkbox" checked={settings.autoUpdate} onChange={(e) => set({ autoUpdate: e.target.checked })} />
          <span>{t("update.auto")}</span>
        </label>
        <p className="hint">{t("update.autoHint")}</p>
        </>
        )}
      </section>
      <section>
        <h2>{t("about.supported")}</h2>
        <ul className="about-list">
          <li>{t("about.matrix")}</li>
          <li>{t("about.talk")}</li>
        </ul>
      </section>
      <section>
        <h2>{t("about.credits")}</h2>
        <ul className="about-list">
          <li>{t("about.idea")}</li>
          <li>{t("about.sponsor")} <button className="link" onClick={() => void backend.openUrl(SPONSOR).catch(() => {})}>selectedwithtrust.com</button></li>
          <li>{t("about.claude")}</li>
        </ul>
      </section>
      <section>
        <h2>{t("about.licence")}</h2>
        <p>{t("about.licenceText")}</p>
      </section>
    </>
  );
}

/** How long you typed and were in calls, and how many messages you sent: today, this week, this month. */
function ScreenTime() {
  const [, redraw] = useState(0);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7));
  const periods = [
    { label: t("usage.today"), u: usageSince(today) },
    { label: t("usage.week"), u: usageSince(monday) },
    { label: t("usage.month"), u: usageSince(new Date(now.getFullYear(), now.getMonth(), 1)) },
  ];
  const span = (ms: number) => {
    const min = Math.round(ms / 60_000);
    return min < 60 ? t("usage.minutes", { count: min }) : t("usage.hours", { h: Math.floor(min / 60), m: String(min % 60).padStart(2, "0") });
  };
  const rows: [string, (u: DayUsage) => string][] = [
    [t("usage.typing"), (u) => span(u.typing)],
    [t("usage.calls"), (u) => span(u.calls)],
    [t("usage.sent"), (u) => String(u.sent)],
  ];
  return (
    <Group title={t("settings.tab.usage")}>
      <p className="hint">{t("usage.hint")}</p>
      <table className="usage-table">
        <thead><tr><th />{periods.map((p) => <th key={p.label}>{p.label}</th>)}</tr></thead>
        <tbody>
          {rows.map(([label, show]) => (
            <tr key={label}><th scope="row">{label}</th>{periods.map((p) => <td key={p.label}>{show(p.u)}</td>)}</tr>
          ))}
        </tbody>
      </table>
      <button className="btn small" onClick={() => { if (confirm(t("usage.clearConfirm"))) { clearUsage(); redraw((n) => n + 1); } }}>{t("usage.clear")}</button>
    </Group>
  );
}

function Privacy({ settings, set }: Section) {
  return (
    <Group title={t("settings.tab.privacy")}>
      <Toggle label={t("settings.privacy.receipts")} hint={t("settings.privacy.receiptsHint")} checked={settings.shareReceipts} onChange={(shareReceipts) => set({ shareReceipts })} />
      <Toggle label={t("settings.privacy.typing")} hint={t("settings.privacy.typingHint")} checked={settings.shareTyping} onChange={(shareTyping) => set({ shareTyping })} />
      <Toggle label={t("settings.privacy.linkPreviews")} hint={t("settings.privacy.linkPreviewsHint")} checked={settings.linkPreviews} onChange={(linkPreviews) => set({ linkPreviews })} />
    </Group>
  );
}
