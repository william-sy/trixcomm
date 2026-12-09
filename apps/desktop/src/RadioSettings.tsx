import { Fragment, useEffect, useState, type FormEvent } from "react";
import { backend, isLive, type MeshCorePermissions, type MeshCoreSettings, type MeshLinkPreview, type MeshSettings, type RadioLocation } from "./backend";
import { t } from "./i18n";
import { coordsText, parseCoords, Place } from "./MeshTools";
import { Group, Row, Toggle } from "./SettingsRows";

// A mesh radio's settings, on its account card, built from the same groups and rows as every
// settings page. Meshtastic: region, preset and hops (the radio restarts to apply them), its
// channels (rename, new key, remove, share as a link or QR code, join from a link), where it is,
// and who may administer it. MeshCore: announcing it, its channels, where it is, who may ask it
// things.

/** "EU_868" → "EU 868"; "LONG_FAST" → "Long Fast". */
const regionName = (r: string) => r.replace(/_/g, " ");
const presetName = (p: string) => p.toLowerCase().split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

type Run = (p: Promise<unknown>, done?: string) => Promise<unknown>;

/** Loads a radio's settings, and runs changes (reloading after, saying what happened). */
function useRadio<T>(account: string, load: (account: string) => Promise<T>) {
  const [s, setS] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const reload = () => load(account).then(setS, (e) => setError(String(e)));
  useEffect(() => { if (isLive) void reload(); }, [account]); // eslint-disable-line react-hooks/exhaustive-deps
  const run: Run = (p, done) => {
    setError(null);
    setNotice(null);
    return p.then(() => { if (done) setNotice(done); return reload(); }).catch((e) => setError(String(e)));
  };
  return { s, error, notice, reload, run };
}

function Messages({ notice, error }: { notice: string | null; error: string | null }) {
  return (
    <>
      {notice && <p className="hint radio-notice">{notice}</p>}
      {error && <p className="error">{error}</p>}
    </>
  );
}

function NotConnected({ reload }: { reload: () => unknown }) {
  return (
    <Group>
      <Row label={t("radio.notConnected")}>
        <button className="btn small" onClick={() => void reload()}>{t("radio.lookAgain")}</button>
      </Row>
    </Group>
  );
}

export function RadioSettings({ account }: { account: string }) {
  const { s, error, notice, reload, run } = useRadio(account, backend.meshSettings);
  if (!s) return error ? <p className="error">{error}</p> : null;
  if (!s.known) return <NotConnected reload={reload} />;
  return (
    <div className="radio-settings">
      <Group title={t("radio.radio")}>
        <Lora s={s} run={(region, preset, hops) => run(backend.meshSetLora(account, region, preset, hops), t("radio.restarting"))} />
      </Group>
      <Group title={t("radio.channels")}>
        {s.channels.map((c) => <ChannelRow key={c.index} account={account} c={c} preset={s.preset} run={run} />)}
        <AddChannel full={s.channels.length >= 8} onAdd={(name) => {
          // "#name": the public channel of that name (the default key), as MeshCore's hashtag channels.
          const hashtag = name.startsWith("#") && name.length > 1;
          const plain = hashtag ? name.slice(1) : name;
          return run(backend.meshSaveChannel(account, null, plain, false, hashtag), t("radio.added", { name: plain }));
        }} />
        <JoinLink account={account} run={run} />
      </Group>
      <Group title={t("mesh.location")}>
        <LocationRows location={s.location} hint={t("mesh.locationHint")}
          onSave={(at) => run(backend.meshSetPosition(account, at), t("mesh.locationSaved"))} onClear={() => run(backend.meshSetPosition(account, null))} />
      </Group>
      {s.security && <Security account={account} security={s.security} run={run} />}
      <Messages notice={notice} error={error} />
    </div>
  );
}

/** A confirmation as a row: what will happen on the left, the buttons on the right. */
function Confirm({ text, yes, danger, onYes, onNo }: { text: string; yes: string; danger?: boolean; onYes: () => void; onNo: () => void }) {
  return (
    <Row hint={text}>
      <button className={`btn small ${danger ? "danger" : "primary"}`} onClick={onYes}>{yes}</button>
      <button className="btn small" onClick={onNo}>{t("common.cancel")}</button>
    </Row>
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
  const reset = () => { setRegion(s.region); setPreset(s.preset); setHops(s.hopLimit); };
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
        <Row>
          <button className="btn primary small" disabled={region === "UNSET"} onClick={() => setConfirm(true)}>{t("radio.apply")}</button>
          <button className="btn small" onClick={reset}>{t("common.cancel")}</button>
        </Row>
      )}
      {confirm && <Confirm text={t("radio.applyWarning")} yes={t("radio.applyRestart")} onYes={() => { setConfirm(false); void run(region, preset, hops); }} onNo={() => setConfirm(false)} />}
    </>
  );
}

/** One channel: its name and key, and what can be done with it. */
function ChannelRow({ account, c, preset, run }: { account: string; c: MeshSettings["channels"][number]; preset: string; run: Run }) {
  const [mode, setMode] = useState<"rename" | "newKey" | "remove" | "share" | null>(null);
  const [name, setName] = useState(c.name);
  const [share, setShare] = useState<{ url: string; svg: string | null } | null>(null);
  const shown = c.name || (c.primary ? presetName(preset).replace(/ /g, "") : t("radio.unnamed"));
  const toggle = (m: NonNullable<typeof mode>) => setMode(mode === m ? null : m);
  const openShare = () => {
    toggle("share");
    if (mode !== "share") backend.meshShareChannel(account, c.index).then(([url, svg]) => setShare({ url, svg }), () => setShare(null));
  };
  return (
    <>
      <Row label={
        <span className="radio-channel-head">
          {shown}
          {c.primary && <span className="tag">{t("radio.primary")}</span>}
          <span className={`radio-key key-${c.key}`} title={t(`radio.keyHint.${c.key}`)}>{t(`radio.key.${c.key}`)}</span>
        </span>
      }>
        <button className="link small" onClick={openShare}>{t("radio.share")}</button>
        <button className="link small" onClick={() => { setName(c.name); toggle("rename"); }}>{t("radio.rename")}</button>
        <button className="link small" onClick={() => toggle("newKey")}>{t("radio.newKey")}</button>
        {!c.primary && <button className="link small danger" onClick={() => toggle("remove")}>{t("radio.remove")}</button>}
      </Row>
      {mode === "rename" && (
        <Row label={t("radio.rename")}>
          <form className="set-inline" onSubmit={(e) => { e.preventDefault(); setMode(null); void run(backend.meshSaveChannel(account, c.index, name, false, false)); }}>
            <input autoFocus value={name} maxLength={11} placeholder={c.primary ? presetName(preset).replace(/ /g, "") : ""} onChange={(e) => setName(e.target.value)} />
            <button className="btn primary small" disabled={!c.primary && !name.trim()}>{t("common.save")}</button>
          </form>
        </Row>
      )}
      {mode === "newKey" && (
        <Row hint={c.primary ? t("radio.newKeyPrimary") : t("radio.newKeyWarning")}>
          <button className="btn primary small" onClick={() => { setMode(null); void run(backend.meshSaveChannel(account, c.index, c.name, true, false), t("radio.newKeyDone")); }}>{t("radio.newKeyPrivate")}</button>
          {c.key !== "default" && <button className="btn small" onClick={() => { setMode(null); void run(backend.meshSaveChannel(account, c.index, c.name, false, true)); }}>{t("radio.newKeyPublic")}</button>}
          <button className="btn small" onClick={() => setMode(null)}>{t("common.cancel")}</button>
        </Row>
      )}
      {mode === "remove" && <Confirm danger text={t("radio.removeWarning", { name: shown })} yes={t("radio.remove")} onYes={() => { setMode(null); void run(backend.meshRemoveChannel(account, c.index)); }} onNo={() => setMode(null)} />}
      {mode === "share" && share && (
        <Row wide hint={c.key === "private" ? t("radio.sharePrivate") : t("radio.sharePublic")}>
          <div className="radio-share">
            {share.svg && <div className="verify-qr" dangerouslySetInnerHTML={{ __html: share.svg }} />}
            <Copyable value={share.url} />
          </div>
        </Row>
      )}
    </>
  );
}

/** A value to copy (a link, a key): read-only, selected on focus, with a Copy button. */
function Copyable({ value }: { value: string }) {
  return (
    <span className="set-inline grow">
      <input readOnly value={value} spellCheck={false} onFocus={(e) => e.currentTarget.select()} />
      <button className="btn small" onClick={() => navigator.clipboard.writeText(value).catch(() => {})}>{t("radio.copy")}</button>
    </span>
  );
}

function AddChannel({ full, onAdd }: { full: boolean; onAdd: (name: string) => Promise<unknown> }) {
  const [name, setName] = useState("");
  return (
    <Row label={t("radio.addTitle")} hint={full ? t("radio.full") : t("radio.addHint")}>
      <form className="set-inline" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void onAdd(name.trim()).then(() => setName("")); }}>
        <input value={name} maxLength={name.startsWith("#") ? 12 : 11} placeholder={t("radio.addPlaceholder")} disabled={full} onChange={(e) => setName(e.target.value)} />
        <button className="btn small" disabled={full || !name.trim() || name.trim() === "#"}>{name.trim().startsWith("#") ? t("radio.joinButton") : t("radio.add")}</button>
      </form>
    </Row>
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
    <>
      <Row label={t("radio.join")} hint={bad ?? t("radio.joinHint")}>
        <input value={url} placeholder="https://meshtastic.org/e/#…" spellCheck={false} onChange={(e) => setUrl(e.target.value)} />
      </Row>
      {preview && (
        <>
          <Row hint={[
            preview.channels.length ? t("radio.joinAdds", { names: preview.channels.join(", ") }) : "",
            preview.known.length ? t("radio.joinKnown", { names: preview.known.join(", ") }) : "",
            preview.full ? t("radio.full") : "",
          ].filter(Boolean).join(" · ")}>
            <button className="btn primary small" disabled={!preview.channels.length && !useTheirs} onClick={() => void join()}>{t("radio.joinButton")}</button>
          </Row>
          {(preview.preset || preview.region) && (
            <Toggle label={t("radio.joinUseTheirs", { settings: [preview.preset && presetName(preview.preset), preview.region && regionName(preview.region)].filter(Boolean).join(", ") })}
              checked={useTheirs} onChange={setUseTheirs} />
          )}
        </>
      )}
    </>
  );
}

/** Where the radio is: shown, and set by typing coordinates or pasting a map link (no map here). */
function LocationRows({ location, hint, onSave, onClear }: { location: RadioLocation | null; hint: string; onSave: (at: [number, number]) => Promise<unknown>; onClear: () => Promise<unknown> }) {
  const [text, setText] = useState("");
  const at = parseCoords(text);
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (at) void onSave(at).then(() => setText(""));
  };
  return (
    <>
      <Row label={t("mesh.locationNowLabel")} hint={location ? <><Place lat={location.latitude} lon={location.longitude} />{location.fixed === false && ` (${t("mesh.locationGps")})`}</> : t("mesh.locationNone")}>
        {location && <button className="btn small" onClick={() => void onClear()}>{t("mesh.locationClear")}</button>}
      </Row>
      <Row label={t("mesh.locationSet")} hint={text.trim() && !at ? t("mesh.locationBad") : at ? t("mesh.locationWillBe", { place: coordsText(at[0], at[1]) }) : hint}>
        <form className="set-inline" onSubmit={save}>
          <input value={text} placeholder={t("mesh.locationPlaceholder")} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          <button className="btn small" disabled={!at}>{t("common.save")}</button>
        </form>
      </Row>
    </>
  );
}

/** Who may administer the radio over the mesh: their radios' public keys; managed mode. */
function Security({ account, security, run }: { account: string; security: NonNullable<MeshSettings["security"]>; run: Run }) {
  const [keys, setKeys] = useState(security.adminKeys.join("\n"));
  const [managed, setManaged] = useState(security.managed);
  const [confirm, setConfirm] = useState(false);
  const reset = () => { setKeys(security.adminKeys.join("\n")); setManaged(security.managed); };
  useEffect(reset, [security.adminKeys.join(), security.managed]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = keys.split(/\s+/).filter(Boolean);
  const changed = list.join() !== security.adminKeys.join() || managed !== security.managed;
  const save = () => run(backend.meshSetAdmin(account, list, managed), t("radio.restarting"));
  return (
    <Group title={t("mesh.security")}>
      <Row label={t("mesh.publicKey")} hint={t("mesh.publicKeyHint")} wide>
        <Copyable value={security.publicKey} />
      </Row>
      <Row label={t("mesh.adminKeys")} hint={list.length > 3 ? t("mesh.adminKeysMax") : t("mesh.adminKeysHint")} wide>
        <textarea className="mesh-keys" rows={3} spellCheck={false} value={keys} placeholder={t("mesh.adminKeysPlaceholder")} onChange={(e) => setKeys(e.target.value)} />
      </Row>
      <Toggle label={t("mesh.managed")} hint={t("mesh.managedHint")} checked={managed} disabled={!list.length && !managed} onChange={setManaged} />
      {changed && !confirm && (
        <Row>
          <button className="btn primary small" disabled={list.length > 3} onClick={() => (managed && !security.managed ? setConfirm(true) : void save())}>{t("radio.apply")}</button>
          <button className="btn small" onClick={reset}>{t("common.cancel")}</button>
        </Row>
      )}
      {confirm && <Confirm danger text={t("mesh.managedWarning")} yes={t("mesh.managedConfirm")} onYes={() => { setConfirm(false); void save(); }} onNo={() => setConfirm(false)} />}
    </Group>
  );
}

/** A MeshCore radio on its account card: announce it, its channels, where it is, who may ask. */
export function MeshCoreCard({ account }: { account: string }) {
  const { s, error, notice, reload, run } = useRadio(account, backend.meshcoreSettings);
  if (!s) return error ? <p className="error">{error}</p> : null;
  if (!s.known) return <NotConnected reload={reload} />;
  const perms = s.permissions;
  return (
    <div className="radio-settings">
      <Group title={t("radio.radio")}>
        <Row label={t("meshcore.advert")} hint={t("meshcore.advertHint")}>
          <button className="btn small" onClick={() => void run(backend.meshcoreAdvert(account), t("meshcore.advertSent"))}>{t("meshcore.advertButton")}</button>
        </Row>
        {perms && <Toggle label={t("meshcore.autoAdd")} hint={t("meshcore.autoAddHint")} checked={perms.autoAdd} onChange={(autoAdd) => void run(backend.meshcoreSetPermissions(account, { ...perms, autoAdd }))} />}
      </Group>
      <CoreContacts account={account} s={s} run={run} />
      <CoreChannels account={account} s={s} run={run} />
      <Group title={t("mesh.location")}>
        <LocationRows location={s.location} hint={t("meshcore.locationHint")}
          onSave={(at) => run(backend.meshcoreSetLocation(account, at), t("mesh.locationSaved"))} onClear={() => run(backend.meshcoreSetLocation(account, null))} />
        {perms && <Toggle label={t("meshcore.shareLocation")} hint={t("meshcore.shareLocationHint")} checked={perms.shareLocation} onChange={(shareLocation) => void run(backend.meshcoreSetPermissions(account, { ...perms, shareLocation }))} />}
      </Group>
      {perms && <CorePermissions account={account} p={perms} run={run} />}
      <Messages notice={notice} error={error} />
    </div>
  );
}

/**
 * Contacts: radios heard that the radio didn't add (it adds them only when told to), to add one
 * by one, and a contact link from MeshCore's apps (Share contact) to add someone not heard yet.
 */
function CoreContacts({ account, s, run }: { account: string; s: MeshCoreSettings; run: Run }) {
  const [link, setLink] = useState("");
  const heard = s.heard ?? [];
  const ago = (at: number) => {
    const min = Math.max(0, Math.round((Date.now() - at) / 60_000));
    return min < 1 ? t("meshcore.heardNow") : min < 60 ? t("meshcore.heardMinutes", { count: min }) : t("meshcore.heardHours", { count: Math.round(min / 60) });
  };
  const add = () => run(backend.meshcoreAddContactLink(account, link.trim()).then((name) => { setLink(""); return name; }), t("meshcore.contactAdded"));
  return (
    <Group title={t("meshcore.contacts")}>
      <Row hint={heard.length ? t("meshcore.heardHint") : t("meshcore.heardNone")} />
      {heard.map((h) => (
        <Row key={h.prefix} label={<span className="radio-channel-head">{h.name || h.prefix}<span className="radio-key key-default">{t(`meshcore.kindOf.${h.kind}`)}</span></span>}
          hint={`${ago(h.heardAt)}${h.hops !== null ? ` · ${t("meshcore.hops", { count: h.hops })}` : ""}`}>
          <button className="btn small" onClick={() => void run(backend.meshcoreAddHeard(account, h.prefix), t("meshcore.contactAddedName", { name: h.name || h.prefix }))}>{t("meshcore.addContact")}</button>
        </Row>
      ))}
      <Row label={t("meshcore.addLink")} hint={t("meshcore.addLinkHint")}>
        <form className="set-inline" onSubmit={(e) => { e.preventDefault(); if (link.trim()) void add(); }}>
          <input value={link} placeholder="meshcore://…" spellCheck={false} onChange={(e) => setLink(e.target.value)} />
          <button className="btn small" disabled={!link.trim().startsWith("meshcore://")}>{t("meshcore.addContact")}</button>
        </form>
      </Row>
    </Group>
  );
}

function CoreChannels({ account, s, run }: { account: string; s: MeshCoreSettings; run: Run }) {
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [withKey, setWithKey] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const typed = name.trim();
  // A hashtag channel's key follows from its name; MeshCore's apps write them in lower case.
  const hashtag = typed.startsWith("#");
  const add = () => run(backend.meshcoreAddChannel(account, hashtag ? typed.toLowerCase() : typed, withKey && !hashtag ? secret.trim() : null), t("radio.added", { name: typed }))
    .then(() => { setName(""); setSecret(""); setWithKey(false); });
  return (
    <Group title={t("radio.channels")}>
      {s.channels.map((c) => (
        <Fragment key={c.index}>
          <Row label={
            <span className="radio-channel-head">
              {c.name}
              <span className={`radio-key key-${c.kind === "private" ? "private" : "default"}`} title={t(`meshcore.kindHint.${c.kind}`)}>{t(`meshcore.kind.${c.kind}`)}</span>
            </span>
          }>
            {c.kind === "private" && <button className="link small" onClick={() => setOpen(open === c.index ? null : c.index)}>{t("radio.share")}</button>}
            {c.index !== 0 && <button className="link small danger" onClick={() => setRemoving(removing === c.index ? null : c.index)}>{t("radio.remove")}</button>}
          </Row>
          {open === c.index && <Row wide hint={t("meshcore.shareKey", { name: c.name })}><Copyable value={c.secret} /></Row>}
          {removing === c.index && <Confirm danger text={t("radio.removeWarning", { name: c.name })} yes={t("radio.remove")} onYes={() => { setRemoving(null); void run(backend.meshcoreRemoveChannel(account, c.index)); }} onNo={() => setRemoving(null)} />}
        </Fragment>
      ))}
      <Row label={t("meshcore.addTitle")} hint={t("meshcore.addHint")}>
        <form className="set-inline" onSubmit={(e) => { e.preventDefault(); if (typed) void add(); }}>
          <input value={name} maxLength={31} placeholder={t("meshcore.addPlaceholder")} onChange={(e) => setName(e.target.value)} />
          <button className="btn small" disabled={!typed || (withKey && !hashtag && secret.trim().length !== 32)}>{hashtag ? t("radio.joinButton") : t("radio.add")}</button>
        </form>
      </Row>
      {!hashtag && <Toggle label={t("meshcore.withKey")} checked={withKey} onChange={setWithKey} />}
      {withKey && !hashtag && (
        <Row label={t("meshcore.key")}>
          <input value={secret} maxLength={32} placeholder={t("meshcore.keyPlaceholder")} spellCheck={false} onChange={(e) => setSecret(e.target.value.replace(/[^0-9a-fA-F]/g, ""))} />
        </Row>
      )}
    </Group>
  );
}

/** Who may ask the radio for its battery, location and sensors. Only contacts can ask at all
 * (a request from a radio that isn't a contact can't be read); "contacts I allow" are chosen on
 * each contact's profile. */
function CorePermissions({ account, p, run }: { account: string; p: MeshCorePermissions; run: Run }) {
  const set = (change: Partial<MeshCorePermissions>) => run(backend.meshcoreSetPermissions(account, { ...p, ...change }));
  const who = (field: "telemetryBase" | "telemetryLocation" | "telemetryEnvironment", label: string, hint?: string) => (
    <Row label={label} hint={hint}>
      <select value={p[field]} onChange={(e) => void set({ [field]: Number(e.target.value) })}>
        <option value={0}>{t("meshcore.allow.0")}</option>
        <option value={1}>{t("meshcore.allow.1")}</option>
        <option value={2}>{t("meshcore.allow.2")}</option>
      </select>
    </Row>
  );
  return (
    <Group title={t("meshcore.permissions")}>
      <Row hint={t("meshcore.permissionsHint")} />
      {who("telemetryBase", t("meshcore.allowBase"), t("meshcore.allowBaseHint"))}
      {who("telemetryLocation", t("meshcore.allowLocation"), t("meshcore.allowLocationHint"))}
      {who("telemetryEnvironment", t("meshcore.allowSensors"))}
    </Group>
  );
}
