import { useState } from "react";
import { isLive } from "./backend";
import { t, type Key } from "./i18n";
import { PHONE_LIGHTS, PHONE_RINGTONES, phone, soundThroughPhone, usePhoneStatus } from "./phone";
import type { PhoneSettings, Settings } from "./settings";
import { Group, Row, Toggle } from "./SettingsRows";
import { useOrgs } from "./store";

// Settings → External devices: a USB desk phone for calls (the Yealink MP45). Scan finds it; once
// it's switched on here it's used whenever it's plugged in. Its own settings are kept on the phone
// and sent again when it's connected.

type Section = { settings: Settings; set: (patch: Partial<Settings>) => void };

/** Seconds; 0 = never. */
const TIMEOUTS = [0, 15, 30, 60, 120, 300, 600];

export function ExternalDevices({ settings, set }: Section) {
  const p = settings.phone;
  const setPhone = (patch: Partial<PhoneSettings>) => set({ phone: { ...p, ...patch } });
  const status = usePhoneStatus();
  const [scan, setScan] = useState<"scanning" | "found" | "none" | string | null>(null);
  const connected = !!status?.connected;

  const doScan = () => {
    setScan("scanning");
    phone.scan().then((found) => setScan(found ? "found" : "none"), (e) => setScan(String(e)));
  };
  const state: Key = !p.enabled ? "devices.mp45.off"
    : connected ? "devices.mp45.connected"
      : "devices.mp45.waiting";
  const scanText = scan === "scanning" ? t("devices.scanning") : scan === "found" ? t("devices.found") : scan === "none" ? t("devices.notFound") : scan;

  return (
    <>
      <Group title={t("devices.phones")}>
        <Row label={t("devices.mp45")} hint={t(state)}>
          <button className="btn small" disabled={!isLive || scan === "scanning"} onClick={doScan}>{t("devices.scan")}</button>
        </Row>
        {scanText && <Row hint={scanText} />}
        <Toggle label={t("devices.mp45.use")} hint={t("devices.mp45.useHint")} checked={p.enabled} disabled={!isLive} onChange={(enabled) => setPhone({ enabled })} />
        {p.enabled && status?.error && <Row><p className="error">{status.error}</p></Row>}
      </Group>
      {p.enabled && <>
        {connected && <PhoneScreens status={status!} />}
        <Group title={t("devices.group.phone")}>
          <Row label={t("devices.brightness")}>
            <input type="range" min={1} max={100} value={p.level} aria-label={t("devices.brightness")} onChange={(e) => setPhone({ level: Number(e.target.value) })} />
          </Row>
          <Row label={t("devices.dimmed")}>
            <input type="range" min={0} max={100} value={p.dimLevel} aria-label={t("devices.dimmed")} onChange={(e) => setPhone({ dimLevel: Number(e.target.value) })} />
          </Row>
          <Row label={t("devices.dimAfter")}>
            <Timeout value={p.dimAfter} onPick={(dimAfter) => setPhone({ dimAfter })} />
          </Row>
          <Row label={t("devices.offAfter")}>
            <Timeout value={p.offAfter} onPick={(offAfter) => setPhone({ offAfter })} />
          </Row>
          <Row label={t("devices.ringtone")} hint={p.ringtone === "trixcomm" ? t("devices.ringtoneHint") : undefined}>
            <select value={p.ringtone} onChange={(e) => setPhone({ ringtone: e.target.value })}>
              {PHONE_RINGTONES.map((r) => <option key={r} value={r}>{r === "trixcomm" ? t("devices.ringtone.trixcomm") : t("devices.ringtone.stock", { n: r.replace(/\D/g, "") })}</option>)}
            </select>
          </Row>
          <Row label={t("devices.ringVolume")}>
            <input type="range" min={0} max={15} value={p.ringVolume} aria-label={t("devices.ringVolume")} onChange={(e) => setPhone({ ringVolume: Number(e.target.value) })} />
          </Row>
          <RingLights p={p} setPhone={setPhone} connected={connected} />
          <Row label={t("devices.teamsKey")} hint={t("devices.teamsKeyHint")}>
            <select value={p.teamsKey} onChange={(e) => setPhone({ teamsKey: e.target.value as PhoneSettings["teamsKey"] })}>
              {(["both", "pc", "contacts"] as const).map((k) => <option key={k} value={k}>{t(`devices.teamsKey.${k}`)}</option>)}
            </select>
          </Row>
          <SoundRow />
        </Group>
        <Group title={t("devices.group.calling")}>
          <Toggle label={t("devices.contacts")} hint={status?.contacts != null ? t("devices.contactsCount", { n: status.contacts }) : t("devices.contactsHint")}
            checked={p.contacts} onChange={(contacts) => setPhone({ contacts })} />
          {p.contacts && <BookOptions p={p} setPhone={setPhone} />}
          <DialRules p={p} setPhone={setPhone} />
        </Group>
      </>}
    </>
  );
}

function Timeout({ value, onPick }: { value: number; onPick: (v: number) => void }) {
  const options = TIMEOUTS.includes(value) ? TIMEOUTS : [...TIMEOUTS, value].sort((a, b) => a - b);
  const label = (s: number) => s === 0 ? t("devices.never") : s < 60 ? t("devices.seconds", { n: s }) : t("devices.minutes", { n: s / 60 });
  return (
    <select value={value} onChange={(e) => onPick(Number(e.target.value))}>
      {options.map((s) => <option key={s} value={s}>{label(s)}</option>)}
    </select>
  );
}

/** Trixcomm's own screens on the phone (callui): installed?, put on, or Yealink's screens instead. */
function PhoneScreens({ status }: { status: NonNullable<ReturnType<typeof usePhoneStatus>> }) {
  const [error, setError] = useState<string | null>(null);
  const c = status.callui;
  const busy = status.busy;
  const state: Key | null = busy === "installing" ? "devices.ui.installing" : busy === "restarting" ? "devices.ui.restarting"
    : !c ? null
      : !c.installed ? "devices.ui.none"
        : c.stockNext ? "devices.ui.stock"
          : c.running ? "devices.ui.running" : "devices.ui.installed";
  const run = (job: Promise<void>) => { setError(null); job.catch((e) => setError(String(e))); };
  return (
    <Group title={t("devices.group.screens")}>
      <Row label={t("devices.ui")} hint={state ? t(state) : undefined}>
        <button className="btn small" disabled={!!busy || !c} onClick={() => run(phone.installUi())}>{c?.installed ? t("devices.ui.update") : t("devices.ui.install")}</button>
      </Row>
      {c?.installed && (
        <Toggle label={t("devices.ui.useStock")} hint={t("devices.ui.useStockHint")} checked={c.stockNext} disabled={!!busy}
          onChange={(stock) => run(phone.uiMode(stock))} />
      )}
      {error && <Row><p className="error">{error}</p></Row>}
    </Group>
  );
}

/** The light show while ringing: a preset or your own pattern, and Show to see it now. */
function RingLights({ p, setPhone, connected }: { p: PhoneSettings; setPhone: (patch: Partial<PhoneSettings>) => void; connected: boolean }) {
  const [pattern, setPattern] = useState(p.ringPattern);
  const [error, setError] = useState<string | null>(null);
  // A pattern is saved once the phone would take it.
  const typed = (value: string) => {
    setPattern(value);
    if (!isLive) return setPhone({ ringPattern: value });
    phone.checkLights(value).then(() => { setError(null); setPhone({ ringPattern: value }); }, (e) => setError(String(e)));
  };
  // Shown after the phone has the new setting (it reads it within about 2 seconds).
  const show = () => { setError(null); window.setTimeout(() => void phone.demoLights().catch((e) => setError(String(e))), 2500); };
  return (
    <>
      <Row label={t("devices.lights")} hint={t("devices.lightsHint")}>
        <span className="phone-lights">
          <select value={p.ringLights} onChange={(e) => setPhone({ ringLights: e.target.value })}>
            {PHONE_LIGHTS.map((l) => <option key={l} value={l}>{t(`devices.lights.${l}`)}</option>)}
          </select>
          <button className="btn small" disabled={!connected || p.ringLights === "off"} onClick={show}>{t("devices.lightsShow")}</button>
        </span>
      </Row>
      {p.ringLights === "custom" && (
        <Row label={t("devices.lightsPattern")} hint={t("devices.lightsPatternHint")} wide>
          <input className="phone-pattern" value={pattern} spellCheck={false} aria-label={t("devices.lightsPattern")} onChange={(e) => typed(e.target.value.toUpperCase().replace(/\s/g, ""))} />
        </Row>
      )}
      {error && <Row><p className="error">{error}</p></Row>}
    </>
  );
}

function SoundRow() {
  const [result, setResult] = useState<boolean | null>(null);
  return (
    <Row label={t("devices.sound")} hint={result === null ? t("devices.soundHint") : result ? t("devices.soundDone") : t("devices.soundMissing")}>
      <button className="btn small" disabled={!isLive} onClick={() => void soundThroughPhone().then(setResult, () => setResult(false))}>{t("devices.soundUse")}</button>
    </Row>
  );
}

/** What's in the phone book: the chats you picked, Talk rooms too, and every account or one. */
function BookOptions({ p, setPhone }: { p: PhoneSettings; setPhone: (patch: Partial<PhoneSettings>) => void }) {
  const orgs = useOrgs();
  const picked = p.picked ?? [];
  return (
    <>
      <Row label={t("devices.picked")} hint={t("devices.pickedHint")}>
        {picked.length ? (
          <ul className="phone-picked">
            {picked.map((c) => (
              <li key={c.id}><span>{c.name}</span><button className="icon-btn small" title={t("devices.picked.remove")} aria-label={t("devices.picked.remove")} onClick={() => setPhone({ picked: picked.filter((x) => x.id !== c.id) })}>✕</button></li>
            ))}
          </ul>
        ) : <span className="hint">{t("devices.picked.none")}</span>}
      </Row>
      <Toggle label={t("devices.onlyPicked")} hint={t("devices.onlyPickedHint")} checked={!!p.onlyPicked} onChange={(onlyPicked) => setPhone({ onlyPicked })} />
      {!p.onlyPicked && <><Toggle label={t("devices.rooms")} hint={t("devices.roomsHint")} checked={p.rooms} onChange={(rooms) => setPhone({ rooms })} />
      <Row label={t("devices.bookAccount")} hint={t("devices.bookAccountHint")}>
        <select value={p.bookAccount && orgs.some((o) => o.id === p.bookAccount) ? p.bookAccount : ""} onChange={(e) => setPhone({ bookAccount: e.target.value || null })}>
          <option value="">{t("devices.bookAccount.all")}</option>
          {orgs.map((o) => <option key={o.id} value={o.id}>{o.name} ({o.displayName})</option>)}
        </select>
      </Row></>}
    </>
  );
}

/** Which account a number called on the phone goes through, when it isn't in the phone's Contacts. */
function DialRules({ p, setPhone }: { p: PhoneSettings; setPhone: (patch: Partial<PhoneSettings>) => void }) {
  const orgs = useOrgs();
  const name = (id: string) => orgs.find((o) => o.id === id);
  const accountSelect = (value: string | null, onPick: (id: string) => void, withDefault: boolean) => (
    <select value={value ?? ""} onChange={(e) => onPick(e.target.value)}>
      {withDefault && <option value="">{t("devices.dialAccount.auto")}</option>}
      {orgs.map((o) => <option key={o.id} value={o.id}>{o.name} ({o.displayName})</option>)}
    </select>
  );
  const rules = p.dialPrefixes;
  const setRule = (i: number, patch: Partial<PhoneSettings["dialPrefixes"][number]>) =>
    setPhone({ dialPrefixes: rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  return (
    <>
      <Row label={t("devices.dialAccount")} hint={t("devices.dialAccountHint")}>
        {accountSelect(p.dialAccount && name(p.dialAccount) ? p.dialAccount : null, (id) => setPhone({ dialAccount: id || null }), true)}
      </Row>
      <Row label={t("devices.prefixes")} hint={t("devices.prefixesHint")} wide>
        <div className="phone-prefixes">
          {rules.map((r, i) => (
            <div key={i} className="phone-prefix">
              <input value={r.prefix} inputMode="tel" placeholder="9" aria-label={t("devices.prefix")} onChange={(e) => setRule(i, { prefix: e.target.value.replace(/[^\d*#]/g, "") })} />
              {accountSelect(r.account, (account) => setRule(i, { account }), false)}
              <button className="icon-btn" title={t("devices.prefixRemove")} aria-label={t("devices.prefixRemove")} onClick={() => setPhone({ dialPrefixes: rules.filter((_, j) => j !== i) })}>✕</button>
            </div>
          ))}
          <button className="btn small" disabled={!orgs.length} onClick={() => setPhone({ dialPrefixes: [...rules, { prefix: "", account: orgs[0]!.id }] })}>{t("devices.prefixAdd")}</button>
        </div>
      </Row>
    </>
  );
}
