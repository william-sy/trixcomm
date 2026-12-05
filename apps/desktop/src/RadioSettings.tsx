import { useEffect, useState } from "react";
import { backend, isLive, type MeshCorePermissions, type MeshCoreSettings, type MeshLinkPreview, type MeshSettings } from "./backend";
import { t } from "./i18n";
import { LocationEditor } from "./MeshTools";
import { Row } from "./SettingsRows";

// A Meshtastic radio's settings, on its account card: region, preset and hops (the radio
// restarts to apply them), its channels (rename, new key, remove, share as a link or QR code),
// and joining channels from a link someone shared; where it is, and who may administer it.

/** "EU_868" → "EU 868"; "LONG_FAST" → "Long Fast". */
const regionName = (r: string) => r.replace(/_/g, " ");
const presetName = (p: string) => p.toLowerCase().split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

export function RadioSettings({ account }: { account: string }) {
  const [s, setS] = useState<MeshSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const load = () => backend.meshSettings(account).then(setS, (e) => setError(String(e)));
  useEffect(() => { if (isLive) void load(); }, [account]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Runs a change; reloads what the radio is set to (and says what happened). */
  const run = (p: Promise<unknown>, done?: string) => {
    setError(null);
    setNotice(null);
    return p.then(() => { if (done) setNotice(done); return load(); }).catch((e) => setError(String(e)));
  };
  if (!s) return error ? <p className="error">{error}</p> : null;
  if (!s.known) {
    return (
      <div className="radio-settings">
        <p className="hint">{t("radio.notConnected")}</p>
        <button className="btn small" onClick={() => void load()}>{t("radio.lookAgain")}</button>
      </div>
    );
  }
  return (
    <div className="radio-settings">
      <Lora s={s} run={(region, preset, hops) => run(backend.meshSetLora(account, region, preset, hops), t("radio.restarting"))} />
      <h3>{t("radio.channels")}</h3>
      {s.channels.map((c) => <ChannelRow key={c.index} account={account} c={c} preset={s.preset} run={run} />)}
      <AddChannel full={s.channels.length >= 8} onAdd={(name) => run(backend.meshSaveChannel(account, null, name, false, false), t("radio.added", { name }))} />
      <JoinLink account={account} run={run} />
      <h3>{t("mesh.location")}</h3>
      <LocationEditor location={s.location} onSave={(at) => run(backend.meshSetPosition(account, at), t("mesh.locationSaved"))} onClear={() => run(backend.meshSetPosition(account, null))} />
      <p className="hint">{t("mesh.locationHint")}</p>
      {s.security && <Security account={account} security={s.security} run={run} />}
      {notice && <p className="hint radio-notice">{notice}</p>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/** Region, preset and hops, saved together after a confirmation (the radio restarts). */
function Lora({ s, run }: { s: MeshSettings; run: (region: string, preset: string, hops: number) => Promise<unknown> }) {
  const [region, setRegion] = useState(s.region);
  const [preset, setPreset] = useState(s.preset);
  const [hops, setHops] = useState(s.hopLimit);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => { setRegion(s.region); setPreset(s.preset); setHops(s.hopLimit); }, [s.region, s.preset, s.hopLimit]);
  const changed = region !== s.region || preset !== s.preset || hops !== s.hopLimit;
  return (
    <>
      <Row label={t("radio.region")} hint={s.region === "UNSET" ? t("radio.regionUnset") : undefined}>
        <select value={region} onChange={(e) => setRegion(e.target.value)}>
          {s.region === "UNSET" && <option value="UNSET">{t("radio.choose")}</option>}
          {s.regions.map((r) => <option key={r} value={r}>{regionName(r)}</option>)}
        </select>
      </Row>
      <Row label={t("radio.preset")} hint={t("radio.presetHint")}>
        <select value={preset} onChange={(e) => setPreset(e.target.value)}>
          {!s.presets.includes(s.preset) && <option value={s.preset}>{presetName(s.preset)}</option>}
          {s.presets.map((p) => <option key={p} value={p}>{presetName(p)}</option>)}
        </select>
      </Row>
      <Row label={t("radio.hops")} hint={t("radio.hopsHint")}>
        <select value={hops} onChange={(e) => setHops(Number(e.target.value))}>
          {[1, 2, 3, 4, 5, 6, 7].map((h) => <option key={h} value={h}>{h}</option>)}
        </select>
      </Row>
      {changed && !confirm && (
        <div className="radio-actions">
          <button className="btn primary small" disabled={region === "UNSET"} onClick={() => setConfirm(true)}>{t("radio.apply")}</button>
          <button className="btn small" onClick={() => { setRegion(s.region); setPreset(s.preset); setHops(s.hopLimit); }}>{t("common.cancel")}</button>
        </div>
      )}
      {confirm && (
        <div className="radio-confirm">
          <p>{t("radio.applyWarning")}</p>
          <div className="radio-actions">
            <button className="btn primary small" onClick={() => { setConfirm(false); void run(region, preset, hops); }}>{t("radio.applyRestart")}</button>
            <button className="btn small" onClick={() => setConfirm(false)}>{t("common.cancel")}</button>
          </div>
        </div>
      )}
    </>
  );
}

type Run = (p: Promise<unknown>, done?: string) => Promise<unknown>;

/** Who may administer the radio over the mesh: their radios' public keys; managed mode. */
function Security({ account, security, run }: { account: string; security: NonNullable<MeshSettings["security"]>; run: Run }) {
  const [keys, setKeys] = useState(security.adminKeys.join("\n"));
  const [managed, setManaged] = useState(security.managed);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => { setKeys(security.adminKeys.join("\n")); setManaged(security.managed); }, [security.adminKeys.join(), security.managed]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = keys.split(/\s+/).filter(Boolean);
  const changed = list.join() !== security.adminKeys.join() || managed !== security.managed;
  const save = () => run(backend.meshSetAdmin(account, list, managed), t("radio.restarting"));
  return (
    <>
      <h3>{t("mesh.security")}</h3>
      <p className="hint">{t("mesh.publicKeyHint")}</p>
      <div className="radio-inline">
        <input readOnly value={security.publicKey} onFocus={(e) => e.currentTarget.select()} />
        <button className="btn small" onClick={() => navigator.clipboard.writeText(security.publicKey).catch(() => {})}>{t("radio.copy")}</button>
      </div>
      <p className="hint">{t("mesh.adminKeysHint")}</p>
      <textarea className="mesh-keys" rows={3} spellCheck={false} value={keys} placeholder={t("mesh.adminKeysPlaceholder")} onChange={(e) => setKeys(e.target.value)} />
      <label className="radio-theirs">
        <input type="checkbox" checked={managed} disabled={!list.length && !managed} onChange={(e) => setManaged(e.target.checked)} />
        <span>{t("mesh.managed")}</span>
      </label>
      {changed && !confirm && (
        <div className="radio-actions">
          <button className="btn primary small" disabled={list.length > 3} onClick={() => (managed && !security.managed ? setConfirm(true) : void save())}>{t("radio.apply")}</button>
          <button className="btn small" onClick={() => { setKeys(security.adminKeys.join("\n")); setManaged(security.managed); }}>{t("common.cancel")}</button>
          {list.length > 3 && <span className="hint">{t("mesh.adminKeysMax")}</span>}
        </div>
      )}
      {confirm && (
        <div className="radio-confirm">
          <p>{t("mesh.managedWarning")}</p>
          <div className="radio-actions">
            <button className="btn danger small" onClick={() => { setConfirm(false); void save(); }}>{t("mesh.managedConfirm")}</button>
            <button className="btn small" onClick={() => setConfirm(false)}>{t("common.cancel")}</button>
          </div>
        </div>
      )}
    </>
  );
}

/** A MeshCore radio: who may ask it for its battery, location and sensors; what it shares. */
function CorePermissions({ account, p, run }: { account: string; p: MeshCorePermissions; run: Run }) {
  const set = (change: Partial<MeshCorePermissions>) => run(backend.meshcoreSetPermissions(account, { ...p, ...change }));
  const who = (field: "telemetryBase" | "telemetryLocation" | "telemetryEnvironment", label: string) => (
    <Row label={label}>
      <select value={p[field]} onChange={(e) => void set({ [field]: Number(e.target.value) })}>
        <option value={0}>{t("meshcore.allow.0")}</option>
        {p[field] === 1 && <option value={1}>{t("meshcore.allow.1")}</option>}
        <option value={2}>{t("meshcore.allow.2")}</option>
      </select>
    </Row>
  );
  return (
    <>
      <h3>{t("meshcore.permissions")}</h3>
      <p className="hint">{t("meshcore.permissionsHint")}</p>
      {who("telemetryBase", t("meshcore.allowBase"))}
      {who("telemetryLocation", t("meshcore.allowLocation"))}
      {who("telemetryEnvironment", t("meshcore.allowSensors"))}
      <label className="radio-theirs">
        <input type="checkbox" checked={p.shareLocation} onChange={(e) => void set({ shareLocation: e.target.checked })} />
        <span>{t("meshcore.shareLocation")}</span>
      </label>
      <label className="radio-theirs">
        <input type="checkbox" checked={p.autoAdd} onChange={(e) => void set({ autoAdd: e.target.checked })} />
        <span>{t("meshcore.autoAdd")}</span>
      </label>
    </>
  );
}

/** One channel: its name and key, and what can be done with it. */
function ChannelRow({ account, c, preset, run }: { account: string; c: MeshSettings["channels"][number]; preset: string; run: Run }) {
  const [mode, setMode] = useState<"rename" | "newKey" | "remove" | "share" | null>(null);
  const [name, setName] = useState(c.name);
  const [share, setShare] = useState<{ url: string; svg: string | null } | null>(null);
  const shown = c.name || (c.primary ? presetName(preset).replace(/ /g, "") : t("radio.unnamed"));
  const openShare = () => {
    if (mode === "share") return setMode(null);
    setMode("share");
    backend.meshShareChannel(account, c.index).then(([url, svg]) => setShare({ url, svg }), () => setShare(null));
  };
  return (
    <div className="radio-channel">
      <div className="radio-channel-head">
        <b>{shown}</b>
        {c.primary && <span className="tag">{t("radio.primary")}</span>}
        <span className={`radio-key key-${c.key}`} title={t(`radio.keyHint.${c.key}`)}>{t(`radio.key.${c.key}`)}</span>
        <span className="spacer" />
        <button className="link small" onClick={openShare}>{t("radio.share")}</button>
        <button className="link small" onClick={() => { setName(c.name); setMode(mode === "rename" ? null : "rename"); }}>{t("radio.rename")}</button>
        <button className="link small" onClick={() => setMode(mode === "newKey" ? null : "newKey")}>{t("radio.newKey")}</button>
        {!c.primary && <button className="link small danger" onClick={() => setMode(mode === "remove" ? null : "remove")}>{t("radio.remove")}</button>}
      </div>
      {mode === "rename" && (
        <form className="radio-inline" onSubmit={(e) => { e.preventDefault(); setMode(null); void run(backend.meshSaveChannel(account, c.index, name, false, false)); }}>
          <input autoFocus value={name} maxLength={11} placeholder={c.primary ? presetName(preset).replace(/ /g, "") : ""} onChange={(e) => setName(e.target.value)} />
          <button className="btn primary small" disabled={!c.primary && !name.trim()}>{t("common.save")}</button>
        </form>
      )}
      {mode === "newKey" && (
        <div className="radio-confirm">
          <p>{c.primary ? t("radio.newKeyPrimary") : t("radio.newKeyWarning")}</p>
          <div className="radio-actions">
            <button className="btn primary small" onClick={() => { setMode(null); void run(backend.meshSaveChannel(account, c.index, c.name, true, false), t("radio.newKeyDone")); }}>{t("radio.newKeyPrivate")}</button>
            {c.key !== "default" && <button className="btn small" onClick={() => { setMode(null); void run(backend.meshSaveChannel(account, c.index, c.name, false, true)); }}>{t("radio.newKeyPublic")}</button>}
            <button className="btn small" onClick={() => setMode(null)}>{t("common.cancel")}</button>
          </div>
        </div>
      )}
      {mode === "remove" && (
        <div className="radio-confirm">
          <p>{t("radio.removeWarning", { name: shown })}</p>
          <div className="radio-actions">
            <button className="btn danger small" onClick={() => { setMode(null); void run(backend.meshRemoveChannel(account, c.index)); }}>{t("radio.remove")}</button>
            <button className="btn small" onClick={() => setMode(null)}>{t("common.cancel")}</button>
          </div>
        </div>
      )}
      {mode === "share" && share && (
        <div className="radio-share">
          {share.svg && <div className="verify-qr" dangerouslySetInnerHTML={{ __html: share.svg }} />}
          <p className="hint">{c.key === "private" ? t("radio.sharePrivate") : t("radio.sharePublic")}</p>
          <div className="radio-inline">
            <input readOnly value={share.url} onFocus={(e) => e.currentTarget.select()} />
            <button className="btn small" onClick={() => navigator.clipboard.writeText(share.url).catch(() => {})}>{t("radio.copy")}</button>
          </div>
        </div>
      )}
    </div>
  );
}

function AddChannel({ full, onAdd }: { full: boolean; onAdd: (name: string) => Promise<unknown> }) {
  const [name, setName] = useState("");
  return (
    <form className="radio-inline radio-add" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void onAdd(name.trim()).then(() => setName("")); }}>
      <input value={name} maxLength={11} placeholder={t("radio.addPlaceholder")} disabled={full} onChange={(e) => setName(e.target.value)} />
      <button className="btn small" disabled={full || !name.trim()}>{t("radio.add")}</button>
      {full && <span className="hint">{t("radio.full")}</span>}
    </form>
  );
}

/** Paste a channel link someone shared: what it adds is shown before joining. */
function JoinLink({ account, run }: { account: string; run: Run }) {
  const [url, setUrl] = useState("");
  const [preview, setPreview] = useState<MeshLinkPreview | null>(null);
  const [bad, setBad] = useState<string | null>(null);
  const [useTheirs, setUseTheirs] = useState(false);
  useEffect(() => {
    setPreview(null);
    setBad(null);
    if (!url.trim()) return;
    backend.meshPreviewLink(account, url.trim()).then((p) => { setPreview(p); setUseTheirs(false); }, (e) => setBad(String(e)));
  }, [url, account]);
  const join = () => run(backend.meshJoinLink(account, url.trim(), useTheirs), preview?.channels.length ? t("radio.joined", { names: preview.channels.join(", ") }) : undefined).then(() => setUrl(""));
  return (
    <div className="radio-join">
      <h3>{t("radio.join")}</h3>
      <input value={url} placeholder="https://meshtastic.org/e/#…" onChange={(e) => setUrl(e.target.value)} />
      {bad && <p className="hint">{bad}</p>}
      {preview && (
        <div className="radio-preview">
          {preview.channels.length > 0 && <p>{t("radio.joinAdds", { names: preview.channels.join(", ") })}</p>}
          {preview.known.length > 0 && <p className="hint">{t("radio.joinKnown", { names: preview.known.join(", ") })}</p>}
          {preview.full && <p className="hint">{t("radio.full")}</p>}
          {(preview.preset || preview.region) && (
            <label className="radio-theirs">
              <input type="checkbox" checked={useTheirs} onChange={(e) => setUseTheirs(e.target.checked)} />
              <span>{t("radio.joinUseTheirs", { settings: [preview.preset && presetName(preview.preset), preview.region && regionName(preview.region)].filter(Boolean).join(", ") })}</span>
            </label>
          )}
          <button className="btn primary small" disabled={!preview.channels.length && !useTheirs} onClick={() => void join()}>{t("radio.joinButton")}</button>
        </div>
      )}
    </div>
  );
}

/** A MeshCore radio on its account card: rename it (above), announce it, its channels. */
export function MeshCoreCard({ account }: { account: string }) {
  const [s, setS] = useState<MeshCoreSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [withKey, setWithKey] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const load = () => backend.meshcoreSettings(account).then(setS, (e) => setError(String(e)));
  useEffect(() => { if (isLive) void load(); }, [account]); // eslint-disable-line react-hooks/exhaustive-deps
  const run = (p: Promise<unknown>, done?: string) => {
    setError(null);
    setNotice(null);
    return p.then(() => { if (done) setNotice(done); return load(); }).catch((e) => setError(String(e)));
  };
  if (!s) return error ? <p className="error">{error}</p> : null;
  const typed = name.trim();
  // A hashtag channel's key follows from its name; MeshCore's apps write them in lower case.
  const hashtag = typed.startsWith("#");
  const add = () => run(backend.meshcoreAddChannel(account, hashtag ? typed.toLowerCase() : typed, withKey && !hashtag ? secret.trim() : null), t("radio.added", { name: typed }))
    .then(() => { setName(""); setSecret(""); setWithKey(false); });
  return (
    <div className="radio-card radio-settings">
      <p className="hint">{t("settings.accounts.radioHint")}</p>
      <div className="radio-actions">
        <button className="btn small" disabled={!s.known} onClick={() => void run(backend.meshcoreAdvert(account), t("meshcore.advertSent"))}>{t("meshcore.advert")}</button>
      </div>
      <p className="hint">{t("meshcore.advertHint")}</p>
      {!s.known && (
        <>
          <p className="hint">{t("radio.notConnected")}</p>
          <button className="btn small" onClick={() => void load()}>{t("radio.lookAgain")}</button>
        </>
      )}
      {s.known && (
        <>
          <h3>{t("radio.channels")}</h3>
          {s.channels.map((c) => (
            <div key={c.index} className="radio-channel">
              <div className="radio-channel-head">
                <b>{c.name}</b>
                <span className={`radio-key key-${c.kind === "private" ? "private" : "default"}`} title={t(`meshcore.kindHint.${c.kind}`)}>{t(`meshcore.kind.${c.kind}`)}</span>
                <span className="spacer" />
                {c.kind === "private" && <button className="link small" onClick={() => setOpen(open === c.index ? null : c.index)}>{t("radio.share")}</button>}
                {c.index !== 0 && <button className="link small danger" onClick={() => setRemoving(removing === c.index ? null : c.index)}>{t("radio.remove")}</button>}
              </div>
              {open === c.index && (
                <div className="radio-share">
                  <p className="hint">{t("meshcore.shareKey", { name: c.name })}</p>
                  <div className="radio-inline">
                    <input readOnly value={c.secret} onFocus={(e) => e.currentTarget.select()} />
                    <button className="btn small" onClick={() => navigator.clipboard.writeText(c.secret).catch(() => {})}>{t("radio.copy")}</button>
                  </div>
                </div>
              )}
              {removing === c.index && (
                <div className="radio-confirm">
                  <p>{t("radio.removeWarning", { name: c.name })}</p>
                  <div className="radio-actions">
                    <button className="btn danger small" onClick={() => { setRemoving(null); void run(backend.meshcoreRemoveChannel(account, c.index)); }}>{t("radio.remove")}</button>
                    <button className="btn small" onClick={() => setRemoving(null)}>{t("common.cancel")}</button>
                  </div>
                </div>
              )}
            </div>
          ))}
          <h3>{t("meshcore.addTitle")}</h3>
          <p className="hint">{t("meshcore.addHint")}</p>
          <form className="radio-inline" onSubmit={(e) => { e.preventDefault(); if (typed) void add(); }}>
            <input value={name} maxLength={31} placeholder={t("meshcore.addPlaceholder")} onChange={(e) => setName(e.target.value)} />
            <button className="btn small" disabled={!typed || (withKey && !hashtag && secret.trim().length !== 32)}>{hashtag ? t("radio.joinButton") : t("radio.add")}</button>
          </form>
          {!hashtag && (
            <label className="radio-theirs">
              <input type="checkbox" checked={withKey} onChange={(e) => setWithKey(e.target.checked)} />
              <span>{t("meshcore.withKey")}</span>
            </label>
          )}
          {withKey && !hashtag && (
            <div className="radio-inline">
              <input value={secret} maxLength={32} placeholder={t("meshcore.keyPlaceholder")} spellCheck={false} onChange={(e) => setSecret(e.target.value.replace(/[^0-9a-fA-F]/g, ""))} />
            </div>
          )}
          <h3>{t("mesh.location")}</h3>
          <LocationEditor location={s.location} onSave={(at) => run(backend.meshcoreSetLocation(account, at), t("mesh.locationSaved"))} onClear={() => run(backend.meshcoreSetLocation(account, null))} />
          <p className="hint">{t("meshcore.locationHint")}</p>
          {s.permissions && <CorePermissions account={account} p={s.permissions} run={run} />}
        </>
      )}
      {notice && <p className="hint radio-notice">{notice}</p>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
