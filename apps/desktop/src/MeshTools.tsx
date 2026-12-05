import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { backend, type MeshCoreReading, type MeshCoreStatus, type MeshRemoteNode, type MeshRoute, type MeshTelemetry, type Profile, type RadioLocation } from "./backend";
import { t, type Key } from "./i18n";

// Mesh radios beyond messages: a place to set (no map, coordinates), what a node can be asked
// (traceroute, position, battery, status), a MeshCore repeater's console, and administering
// another Meshtastic node over the mesh.

/** "52.37, 4.89", "52.37 4.89", or a map link with the place in it (OpenStreetMap, Google Maps). */
export function parseCoords(text: string): [number, number] | null {
  const s = text.trim();
  const patterns = [
    /mlat=(-?\d+(?:\.\d+)?)&mlon=(-?\d+(?:\.\d+)?)/,
    /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,
    /[?&](?:q|ll|query)=(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/,
    /#map=\d+\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)/,
    /^(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)$/,
  ];
  for (const p of patterns) {
    const m = s.match(p);
    if (!m) continue;
    const lat = Number(m[1]);
    const lon = Number(m[2]);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat !== 0 || lon !== 0)) return [lat, lon];
  }
  return null;
}

export const coordsText = (lat: number, lon: number) => `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
const mapUrl = (lat: number, lon: number) => `https://www.openstreetmap.org/?mlat=${lat.toFixed(5)}&mlon=${lon.toFixed(5)}#map=15/${lat.toFixed(5)}/${lon.toFixed(5)}`;

/** A place, shown with a link to see it on a map in the browser. */
export function Place({ lat, lon }: { lat: number; lon: number }) {
  return (
    <span className="mesh-place">
      {coordsText(lat, lon)} <button className="link small" onClick={() => void backend.openUrl(mapUrl(lat, lon)).catch(() => {})}>{t("mesh.onMap")}</button>
    </span>
  );
}

/** Where a radio is (or says it is): set by typing coordinates or pasting a map link. */
export function LocationEditor({ location, onSave, onClear }: { location: RadioLocation | null; onSave: (at: [number, number]) => Promise<unknown>; onClear?: () => Promise<unknown> }) {
  const [text, setText] = useState("");
  const at = parseCoords(text);
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (at) void onSave(at).then(() => setText(""));
  };
  return (
    <div className="mesh-location">
      <p className="hint">
        {location ? <>{t("mesh.locationNow")} <Place lat={location.latitude} lon={location.longitude} />{location.fixed === false && ` (${t("mesh.locationGps")})`}</> : t("mesh.locationNone")}
      </p>
      <form className="radio-inline" onSubmit={save}>
        <input value={text} placeholder={t("mesh.locationPlaceholder")} spellCheck={false} onChange={(e) => setText(e.target.value)} />
        <button className="btn small" disabled={!at}>{t("common.save")}</button>
        {location && onClear && <button type="button" className="btn small" onClick={() => void onClear()}>{t("mesh.locationClear")}</button>}
      </form>
      {text.trim() && !at && <p className="hint">{t("mesh.locationBad")}</p>}
      {at && <p className="hint">{t("mesh.locationWillBe", { place: coordsText(at[0], at[1]) })}</p>}
    </div>
  );
}

const duration = (s: number) => {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};

type Answer =
  | { kind: "route"; route: MeshRoute }
  | { kind: "position"; at: [number, number] | null }
  | { kind: "telemetry"; t: MeshTelemetry }
  | { kind: "status"; s: MeshCoreStatus }
  | { kind: "readings"; r: MeshCoreReading[] };

/** What can be asked of a node, on its profile card; `onTool` opens the bigger tools. */
export function NodeActions({ account, protocol, userId, radio, onTool }: { account: string; protocol: string; userId: string; radio: NonNullable<Profile["radio"]>; onTool: (tool: "admin" | "console") => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ask = (what: string, p: Promise<Answer>) => {
    setBusy(what);
    setError(null);
    setAnswer(null);
    p.then(setAnswer, (e) => setError(String(e))).finally(() => setBusy(null));
  };
  const mesh = protocol === "mesh";
  const server = radio.role === "repeater" || radio.role === "room";
  return (
    <div className="mesh-actions">
      <div className="radio-actions">
        {mesh && <button className="btn small" disabled={!!busy} onClick={() => ask("route", backend.meshTraceroute(account, userId).then((route) => ({ kind: "route", route })))}>{t("mesh.traceroute")}</button>}
        {mesh && <button className="btn small" disabled={!!busy} onClick={() => ask("position", backend.meshAskPosition(account, userId).then((at) => ({ kind: "position", at })))}>{t("mesh.askPosition")}</button>}
        {mesh && <button className="btn small" disabled={!!busy} onClick={() => ask("telemetry", backend.meshAskTelemetry(account, userId).then((tm) => ({ kind: "telemetry", t: tm })))}>{t("mesh.askTelemetry")}</button>}
        {!mesh && <button className="btn small" disabled={!!busy} onClick={() => ask("status", backend.meshcoreStatus(account, userId).then((s) => ({ kind: "status", s })))}>{t("mesh.askStatus")}</button>}
        {!mesh && <button className="btn small" disabled={!!busy} onClick={() => ask("readings", backend.meshcoreTelemetry(account, userId).then((r) => ({ kind: "readings", r })))}>{t("mesh.askReadings")}</button>}
        {mesh && <button className="btn small" onClick={() => onTool("admin")}>{t("mesh.administer")}</button>}
        {!mesh && <button className="btn small" onClick={() => onTool("console")}>{radio.role === "room" ? t("mesh.roomLogin") : t("mesh.console")}</button>}
      </div>
      {busy && <p className="hint">{t("mesh.asking")}</p>}
      {error && <p className="error small">{error}</p>}
      {answer && <AnswerView answer={answer} />}
      {radio.latitude !== null && radio.longitude !== null && !answer && <p className="hint">{t("mesh.lastPosition")} <Place lat={radio.latitude} lon={radio.longitude} /></p>}
      {!mesh && !server && <ContactAllow account={account} contact={userId} />}
    </div>
  );
}

/** What a MeshCore contact may ask your radio for, when "who may ask" is set to the contacts you
 * allow (Settings → Accounts → the radio). */
function ContactAllow({ account, contact }: { account: string; contact: string }) {
  const [bits, setBits] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void backend.meshcoreContactPermissions(account, contact).then(setBits).catch(() => setBits(null)); }, [account, contact]);
  if (bits === null) return null;
  const flip = (bit: number) => {
    const next = bits ^ bit;
    setBits(next);
    setError(null);
    backend.meshcoreSetContactPermissions(account, contact, next).catch((e) => { setBits(bits); setError(String(e)); });
  };
  return (
    <div className="mesh-allow">
      <span className="hint">{t("mesh.mayAsk")}</span>
      {([[1, "meshcore.allowBase"], [2, "meshcore.allowLocation"], [4, "meshcore.allowSensors"], [8, "meshcore.allowCommands"]] as const).map(([bit, label]) => (
        <label key={bit} title={bit === 8 ? t("meshcore.allowCommandsHint") : undefined}><input type="checkbox" checked={(bits & bit) !== 0} onChange={() => flip(bit)} /> {t(label)}</label>
      ))}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}

/** A sensor reading's name in the app's language, where there's a translation. */
function readingName(kind: string) {
  const key = `mesh.reading.${kind}`;
  const text = t(key as Key);
  return text === key ? kind : text;
}

function AnswerView({ answer }: { answer: Answer }) {
  const rows = (list: [string, string | null | undefined][]) => (
    <dl className="profile-radio">{list.filter((r): r is [string, string] => !!r[1]).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
  );
  switch (answer.kind) {
    case "route": {
      const path = (hops: MeshRoute["towards"]) => hops.map((h, i) => <span key={i} className="mesh-hop">{i > 0 && <span className="mesh-arrow">→</span>}{h.name}{h.snr !== null && <small> {h.snr.toFixed(1)} dB</small>}</span>);
      return (
        <div className="mesh-route">
          <div><b>{t("mesh.routeThere")}</b> {path(answer.route.towards)}</div>
          {answer.route.back.length > 0 && <div><b>{t("mesh.routeBack")}</b> {path(answer.route.back)}</div>}
        </div>
      );
    }
    case "position":
      return answer.at ? <p className="hint"><Place lat={answer.at[0]} lon={answer.at[1]} /></p> : <p className="hint">{t("mesh.noPosition")}</p>;
    case "telemetry":
      return rows([
        [t("profile.radio.battery"), answer.t.battery === null ? null : answer.t.battery > 100 ? t("profile.radio.powered") : `${answer.t.battery}%`],
        [t("mesh.voltage"), answer.t.voltage === null ? null : `${answer.t.voltage.toFixed(2)} V`],
        [t("mesh.channelBusy"), answer.t.channelUtilization === null ? null : `${answer.t.channelUtilization.toFixed(1)}%`],
        [t("mesh.airtime"), answer.t.airUtilTx === null ? null : `${answer.t.airUtilTx.toFixed(1)}%`],
        [t("mesh.uptime"), answer.t.uptimeSeconds === null ? null : duration(answer.t.uptimeSeconds)],
      ]);
    case "status":
      return rows([
        [t("mesh.voltage"), `${(answer.s.batteryMv / 1000).toFixed(2)} V`],
        [t("mesh.uptime"), duration(answer.s.uptimeSeconds)],
        [t("mesh.heardSent"), `${answer.s.received} / ${answer.s.sent}`],
        [t("mesh.airtime"), duration(answer.s.airtimeSeconds)],
        [t("mesh.noise"), `${answer.s.noiseFloor} dBm`],
        [t("mesh.lastSignal"), `${answer.s.lastRssi} dBm, ${answer.s.lastSnr.toFixed(1)} dB`],
      ]);
    case "readings":
      return answer.r.length ? rows(answer.r.map((r) => [`${readingName(r.kind)}${r.channel > 1 ? ` (${r.channel})` : ""}`, r.value])) : <p className="hint">{t("mesh.noReadings")}</p>;
  }
}

/** A dialog over everything (also over the profile card it was opened from). */
function ToolDialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="login-backdrop mesh-tool" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`login-card mesh-tool-card${wide ? " wide" : ""}`} role="dialog" aria-label={title}>
        <button className="icon-btn close" onClick={onClose} title={t("common.close")}>✕</button>
        <h1>{title}</h1>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** A MeshCore node's console. A repeater or room server: log in first (a room server then
 * sends its posts). Someone's own radio: no login, it takes commands when its owner allows
 * yours to send them. */
export function RepeaterConsole({ account, contact, name, room, login: needsLogin = true, onClose }: { account: string; contact: string; name: string; room: boolean; login?: boolean; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [loggedIn, setLoggedIn] = useState(!needsLogin);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [command, setCommand] = useState("");
  const [lines, setLines] = useState<{ cmd: string; reply: string; failed?: boolean }[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [back, setBack] = useState(-1);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => { void backend.meshcoreRemembered(account, contact).then(setRemember).catch(() => {}); }, [account, contact]);
  useEffect(() => { log.current?.scrollTo(0, log.current.scrollHeight); }, [lines]);
  const login = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    backend.meshcoreLogin(account, contact, password, remember).then(() => { setLoggedIn(true); setPassword(""); }, (err) => setError(String(err))).finally(() => setBusy(false));
  };
  const logout = () => backend.meshcoreLogout(account, contact).then(() => { setLoggedIn(false); setLines([]); }, (err) => setError(String(err)));
  const send = (e: FormEvent) => {
    e.preventDefault();
    const cmd = command.trim();
    if (!cmd) return;
    setCommand("");
    setBack(-1);
    setHistory((h) => [cmd, ...h.filter((x) => x !== cmd)].slice(0, 30));
    setBusy(true);
    backend.meshcoreCli(account, contact, cmd).then((reply) => setLines((l) => [...l, { cmd, reply }]), (err) => setLines((l) => [...l, { cmd, reply: String(err), failed: true }])).finally(() => setBusy(false));
  };
  const recall = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const next = Math.max(-1, Math.min(history.length - 1, back + (e.key === "ArrowUp" ? 1 : -1)));
    setBack(next);
    setCommand(next < 0 ? "" : history[next]!);
  };
  return (
    <ToolDialog title={room ? t("mesh.roomTitle", { name }) : needsLogin ? t("mesh.consoleTitle", { name }) : t("mesh.commandsTitle", { name })} onClose={onClose} wide={!room}>
      {!loggedIn ? (
        <form onSubmit={login}>
          <p className="muted">{room ? t("mesh.roomIntro") : t("mesh.consoleIntro")}</p>
          <label>
            {t("login.password")}
            <input autoFocus type="password" value={password} autoComplete="off" onChange={(e) => setPassword(e.target.value)} placeholder={t("mesh.passwordPlaceholder")} />
          </label>
          <label className="radio-theirs">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span>{t("mesh.remember")}</span>
          </label>
          <button className="btn primary wide" disabled={busy}>{busy ? t("mesh.loggingIn") : t("mesh.login")}</button>
        </form>
      ) : room ? (
        <div className="mesh-console">
          <p>{t("mesh.roomLoggedIn")}</p>
          <div className="dialog-buttons">
            <button className="btn" onClick={() => void logout()}>{t("mesh.logout")}</button>
            <button className="btn primary" onClick={onClose}>{t("common.close")}</button>
          </div>
        </div>
      ) : (
        <div className="mesh-console">
          <div className="mesh-console-log" ref={log}>
            {!lines.length && <p className="hint">{needsLogin ? t("mesh.consoleHint") : t("mesh.commandsHint")}</p>}
            {lines.map((l, i) => (
              <div key={i}>
                <div className="mesh-cmd">&gt; {l.cmd}</div>
                <pre className={l.failed ? "error" : ""}>{l.reply}</pre>
              </div>
            ))}
            {busy && <p className="hint">{t("mesh.waitingReply")}</p>}
          </div>
          <form className="radio-inline" onSubmit={send}>
            <input autoFocus value={command} spellCheck={false} maxLength={150} placeholder="ver · clock · get radio · advert" onKeyDown={recall} onChange={(e) => setCommand(e.target.value)} />
            <button className="btn small primary" disabled={busy || !command.trim()}>{t("mesh.send")}</button>
          </form>
          {needsLogin && (
            <div className="dialog-buttons">
              <button className="btn" onClick={() => void logout()}>{t("mesh.logout")}</button>
            </div>
          )}
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </ToolDialog>
  );
}

/** Another Meshtastic node, administered over the mesh (it lists this radio's key as an admin key). */
export function RemoteAdmin({ account, node, name, onClose }: { account: string; node: string; name: string; onClose: () => void }) {
  const [n, setN] = useState<MeshRemoteNode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [longName, setLongName] = useState("");
  const [shortName, setShortName] = useState("");
  const [region, setRegion] = useState("");
  const [preset, setPreset] = useState("");
  const [hops, setHops] = useState(3);
  const [confirm, setConfirm] = useState<"lora" | "reboot" | null>(null);
  const open = () => {
    setError(null);
    setBusy(true);
    backend.meshRemoteOpen(account, node).then((r) => {
      setN(r);
      setLongName(r.longName);
      setShortName(r.shortName);
      setRegion(r.region);
      setPreset(r.preset);
      setHops(r.hopLimit);
    }, (e) => setError(String(e))).finally(() => setBusy(false));
  };
  useEffect(open, [account, node]); // eslint-disable-line react-hooks/exhaustive-deps
  const run = (p: Promise<unknown>, done: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    return p.then(() => setNotice(done), (e) => setError(String(e))).finally(() => setBusy(false));
  };
  const words = (s: string) => s.replace(/_/g, " ");
  return (
    <ToolDialog title={t("mesh.adminTitle", { name })} onClose={onClose}>
      {!n ? (
        <>
          <p className="muted">{t("mesh.adminIntro")}</p>
          {busy && <p className="hint">{t("mesh.adminOpening")}</p>}
          {error && <button className="btn small" onClick={open}>{t("mesh.tryAgain")}</button>}
        </>
      ) : (
        <div className="radio-settings mesh-admin">
          <h3>{t("mesh.adminName")}</h3>
          <form className="radio-inline" onSubmit={(e) => { e.preventDefault(); void run(backend.meshRemoteRename(account, node, longName, shortName), t("mesh.adminSaved")); }}>
            <input value={longName} maxLength={39} onChange={(e) => setLongName(e.target.value)} />
            <input className="short" value={shortName} maxLength={4} onChange={(e) => setShortName(e.target.value)} />
            <button className="btn small" disabled={busy || !longName.trim() || !shortName.trim() || (longName === n.longName && shortName === n.shortName)}>{t("common.save")}</button>
          </form>
          <h3>{t("mesh.adminRadio")}</h3>
          <div className="radio-inline">
            <select value={region} onChange={(e) => setRegion(e.target.value)}>{n.regions.map((r) => <option key={r} value={r}>{words(r)}</option>)}</select>
            <select value={preset} onChange={(e) => setPreset(e.target.value)}>{n.presets.map((p) => <option key={p} value={p}>{words(p)}</option>)}</select>
            <select value={hops} onChange={(e) => setHops(Number(e.target.value))} title={t("radio.hops")}>{[1, 2, 3, 4, 5, 6, 7].map((h) => <option key={h} value={h}>{h}</option>)}</select>
            <button className="btn small" disabled={busy || (region === n.region && preset === n.preset && hops === n.hopLimit)} onClick={() => setConfirm("lora")}>{t("radio.apply")}</button>
          </div>
          {confirm === "lora" && (
            <div className="radio-confirm">
              <p>{t("mesh.adminLoraWarning")}</p>
              <div className="radio-actions">
                <button className="btn primary small" onClick={() => { setConfirm(null); void run(backend.meshRemoteSetLora(account, node, region, preset, hops), t("mesh.adminRestarting")); }}>{t("radio.applyRestart")}</button>
                <button className="btn small" onClick={() => setConfirm(null)}>{t("common.cancel")}</button>
              </div>
            </div>
          )}
          <h3>{t("mesh.location")}</h3>
          <LocationEditor location={n.location} onSave={([lat, lon]) => run(backend.meshRemoteSetPosition(account, node, lat, lon), t("mesh.adminSaved")).then(() => setN({ ...n, location: { latitude: lat, longitude: lon, fixed: true } }))} />
          <h3>{t("mesh.adminRestart")}</h3>
          {confirm === "reboot" ? (
            <div className="radio-confirm">
              <p>{t("mesh.adminRebootWarning")}</p>
              <div className="radio-actions">
                <button className="btn danger small" onClick={() => { setConfirm(null); void run(backend.meshRemoteReboot(account, node), t("mesh.adminRestarting")); }}>{t("mesh.adminReboot")}</button>
                <button className="btn small" onClick={() => setConfirm(null)}>{t("common.cancel")}</button>
              </div>
            </div>
          ) : <button className="btn small" disabled={busy} onClick={() => setConfirm("reboot")}>{t("mesh.adminReboot")}</button>}
          {busy && <p className="hint">{t("mesh.asking")}</p>}
          {notice && <p className="hint radio-notice">{notice}</p>}
        </div>
      )}
      {error && <p className="error">{error}</p>}
    </ToolDialog>
  );
}
