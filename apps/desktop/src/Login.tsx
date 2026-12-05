import { useEffect, useState, type FormEvent } from "react";
import { backend, type LoginMethods, type MattermostServer, type ZulipServer } from "./backend";
import { t } from "./i18n";
import { MatrixBadge, MattermostBadge, MeshBadge, MeshCoreBadge, NtfyBadge, TalkBadge, ZulipBadge } from "./Icons";
import { MattermostSignIn, ZulipSignIn } from "./LoginMattermost";

type Step = { kind: "pick" } | { kind: "server" } | { kind: "method"; methods: LoginMethods } | { kind: "sso"; methods: LoginMethods } | { kind: "talk" } | { kind: "mattermost"; info: MattermostServer } | { kind: "zulip"; info: ZulipServer };
type Protocol = "matrix" | "talk" | "ntfy" | "mesh" | "meshcore" | "mattermost" | "zulip";
type Via = "serial" | "bluetooth" | "tcp";

/** The kinds of account, as tiles: what to add first, its settings on the next step. Those
 * marked `soon` are planned: shown, not yet chosen. */
const KINDS: { id: Protocol; badge: () => JSX.Element; soon?: true }[] = [
  { id: "matrix", badge: MatrixBadge },
  { id: "talk", badge: TalkBadge },
  { id: "ntfy", badge: NtfyBadge },
  { id: "mesh", badge: MeshBadge },
  { id: "meshcore", badge: MeshCoreBadge },
  { id: "mattermost", badge: MattermostBadge },
  { id: "zulip", badge: ZulipBadge },
];

/** Bluetooth on Windows works the same way, but nobody has tried it yet. */
const windows = navigator.userAgent.includes("Windows");

interface Props {
  /** Shown as a dialog over the app (adding a 2nd account) instead of full screen. */
  dialog?: boolean;
  onDone: () => void;
  onCancel?: () => void;
}

export function Login({ dialog, onDone, onCancel }: Props) {
  const [step, setStep] = useState<Step>({ kind: "pick" });
  const [protocol, setProtocol] = useState<Protocol>("matrix");
  const [server, setServer] = useState("matrix.org");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  // ntfy: the topics to watch, and an optional access token.
  const [topics, setTopics] = useState("");
  const [token, setToken] = useState("");
  // A radio on a USB port, over Bluetooth, or a node on the network.
  const [via, setVia] = useState<Via>("serial");
  const [ports, setPorts] = useState<string[] | null>(null);
  const [port, setPort] = useState("");
  // Bluetooth: radios found nearby (null: looking), and the one chosen.
  const [nearby, setNearby] = useState<string[] | null>(null);
  const [device, setDevice] = useState("");
  const [scanError, setScanError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const findPorts = () => {
    setPorts(null);
    backend.meshPorts().then((found) => { setPorts(found); setPort((p) => (found.includes(p) ? p : found[0] ?? "")); }, () => setPorts([]));
  };
  const scan = () => {
    setNearby(null);
    setScanError(null);
    backend.meshBluetoothScan(protocol === "meshcore" ? "meshcore" : "mesh").then(
      (found) => { setNearby(found); setDevice((d) => (found.includes(d) ? d : found[0] ?? "")); },
      (e) => { setNearby([]); setScanError(String(e)); },
    );
  };
  useEffect(() => {
    if (protocol !== "mesh" && protocol !== "meshcore") return;
    if (via === "serial") findPorts();
    if (via === "bluetooth") scan();
  }, [protocol, via]);

  /** A LoRa radio (Meshtastic or MeshCore): connected by USB or the network. */
  const radio = protocol === "mesh" || protocol === "meshcore";
  const discover = (e: FormEvent) => {
    e.preventDefault();
    if (radio) {
      return run(async () => {
        const link = via === "serial" ? { kind: "serial" as const, port } : via === "bluetooth" ? { kind: "bluetooth" as const, name: device } : { kind: "tcp" as const, address: server.trim() };
        await (protocol === "meshcore" ? backend.loginMeshcore(link) : backend.loginMesh(link));
        onDone();
      });
    }
    if (protocol === "ntfy") {
      return run(async () => {
        await backend.loginNtfy(server, topics.split(/[\s,]+/).filter(Boolean), token.trim() || null);
        onDone();
      });
    }
    if (protocol === "mattermost") {
      return run(async () => setStep({ kind: "mattermost", info: await backend.mattermostServer(server) }));
    }
    if (protocol === "zulip") {
      return run(async () => setStep({ kind: "zulip", info: await backend.zulipServer(server) }));
    }
    if (protocol === "talk") {
      // Nextcloud: straight to the browser (Login Flow v2).
      setStep({ kind: "talk" });
      return run(async () => {
        try {
          await backend.loginTalk(server);
          onDone();
        } catch (err) {
          setStep({ kind: "server" });
          throw err;
        }
      });
    }
    run(async () => setStep({ kind: "method", methods: await backend.loginMethods(server) }));
  };

  const pickProtocol = (p: Protocol) => {
    setProtocol(p);
    setServer(p === "matrix" ? "matrix.org" : p === "ntfy" ? "https://ntfy.sh" : "");
    setError(null);
  };

  const loginPassword = (e: FormEvent, methods: LoginMethods) => {
    e.preventDefault();
    run(async () => {
      await backend.loginPassword(methods.homeserver, username, password);
      onDone();
    });
  };

  const loginSso = (methods: LoginMethods, idp: string | null) => {
    setStep({ kind: "sso", methods });
    run(async () => {
      try {
        await (methods.oauth ? backend.loginOauth(methods.homeserver) : backend.loginSso(methods.homeserver, idp));
        onDone();
      } catch (e) {
        setStep({ kind: "method", methods });
        throw e;
      }
    });
  };

  const body = (() => {
    switch (step.kind) {
      case "pick":
        return (
          <div>
            <h1>{t("login.pickTitle")}</h1>
            <p className="muted">{t("login.pickIntro")}</p>
            <div className="kind-tiles">
              {KINDS.map(({ id, badge: Badge, soon }) => (
                <button key={id} className={`kind-tile kind-${id}`} disabled={soon} title={soon ? t("login.soon") : undefined}
                  onClick={() => { if (soon) return; pickProtocol(id as Protocol); setStep({ kind: "server" }); }}>
                  <span className="kind-badge"><Badge /></span>
                  <span className="kind-words">
                    <b>{t(`login.protocol.${id}`)}{soon && <span className="kind-soon">{t("login.soon")}</span>}</b>
                    <span className="kind-text">{t(`login.pick.${id}`)}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        );
      case "server": {
        const Badge = KINDS.find((k) => k.id === protocol)!.badge;
        return (
          <form onSubmit={discover}>
            <button type="button" className="link back kind-back" onClick={() => { setError(null); setStep({ kind: "pick" }); }}>{t("login.otherKind")}</button>
            <h1 className="kind-title"><span className={`kind-badge small kind-${protocol}`}><Badge /></span>{t(`login.protocol.${protocol}`)}</h1>
            <p className="muted">{protocol === "talk" ? t("login.introTalk") : protocol === "ntfy" ? t("login.introNtfy") : protocol === "mesh" ? t("login.introMesh") : protocol === "meshcore" ? t("login.introMeshcore") : protocol === "mattermost" ? t("login.introMattermost") : protocol === "zulip" ? t("login.introZulip") : t("login.intro")}</p>
            {radio && (
              <div className="segmented" role="radiogroup" aria-label={t("login.meshVia")}>
                {(["serial", "bluetooth", "tcp"] as const).map((v) => (
                  <button type="button" key={v} role="radio" aria-checked={via === v} className={via === v ? "on" : ""} onClick={() => setVia(v)}>{t(`login.meshVia.${v}`)}</button>
                ))}
              </div>
            )}
            {radio && via === "bluetooth" ? (
              <>
                <label>
                  {t("login.meshRadio")}
                  <span className="field-row">
                    <select value={device} onChange={(e) => setDevice(e.target.value)} disabled={!nearby?.length}>
                      {nearby === null && <option value="">{t("login.meshScanning")}</option>}
                      {nearby?.length === 0 && <option value="">{t("login.meshNoneNearby")}</option>}
                      {nearby?.map((d) => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <button type="button" className="btn small" onClick={scan} disabled={nearby === null}>{t("login.meshRefresh")}</button>
                  </span>
                </label>
                {scanError && <p className="error small">{scanError}</p>}
                {windows && <p className="hint"><span className="tag warn">{t("login.experimental")}</span> {t("login.bluetoothWindows")}</p>}
              </>
            ) : radio && via === "serial" ? (
              <label>
                {t("login.meshPort")}
                <span className="field-row">
                  <select value={port} onChange={(e) => setPort(e.target.value)} disabled={!ports?.length}>
                    {ports === null && <option value="">{t("login.meshLooking")}</option>}
                    {ports?.length === 0 && <option value="">{t("login.meshNoPorts")}</option>}
                    {ports?.map((p) => <option key={p} value={p}>{p}</option>)}
                  </select>
                  <button type="button" className="btn small" onClick={findPorts}>{t("login.meshRefresh")}</button>
                </span>
              </label>
            ) : (
            <label>
              {radio ? t("login.meshAddress") : t("login.server")}
              <input autoFocus value={server} onChange={(e) => setServer(e.target.value)}
                placeholder={protocol === "talk" ? t("login.talkPlaceholder") : protocol === "ntfy" ? "https://ntfy.sh" : protocol === "mesh" ? t("login.meshAddressPlaceholder") : protocol === "meshcore" ? t("login.meshcoreAddressPlaceholder") : protocol === "mattermost" ? t("login.mattermostPlaceholder") : protocol === "zulip" ? t("login.zulipPlaceholder") : t("login.serverPlaceholder")} />
            </label>
            )}
            {radio && <p className="hint">{via === "bluetooth" ? t(protocol === "meshcore" ? "login.meshcoreBluetoothHint" : "login.meshBluetoothHint") : t(protocol === "meshcore" ? "login.meshcoreHint" : "login.meshHint")}</p>}
            {protocol === "ntfy" && (
              <>
                <label>
                  {t("login.ntfyTopics")}
                  <input value={topics} onChange={(e) => setTopics(e.target.value)} placeholder={t("login.ntfyTopicsPlaceholder")} />
                </label>
                <label>
                  {t("login.ntfyToken")}
                  <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={t("login.ntfyTokenPlaceholder")} autoComplete="off" />
                </label>
              </>
            )}
            <button className="btn primary wide" disabled={busy || (radio && via === "serial" ? !port : radio && via === "bluetooth" ? !device : !server.trim()) || (protocol === "ntfy" && !topics.trim())}>
              {busy ? (radio ? t("login.meshConnecting") : t("login.checking")) : protocol === "ntfy" ? t("login.ntfyAdd") : radio ? t("login.meshAdd") : t("login.continue")}
            </button>
          </form>
        );
      }
      case "mattermost":
        return <MattermostSignIn info={step.info} onDone={onDone} onBack={() => setStep({ kind: "server" })} />;
      case "zulip":
        return <ZulipSignIn info={step.info} onDone={onDone} onBack={() => setStep({ kind: "server" })} />;
      case "method": {
        const m = step.methods;
        const idps = m.identity_providers;
        return (
          <div>
            <h1>{t("login.signInTo", { server: new URL(m.homeserver).host })}</h1>
            {/* OAuth (MAS) covers the server's own sign-in options, SSO included. */}
            {m.oauth && (
              <div className="sso">
                <button className="btn primary wide" disabled={busy} onClick={() => loginSso(m, null)}>{t("login.oauth")}</button>
                <p className="muted small">{t("login.oauthHint")}</p>
              </div>
            )}
            {m.sso && !m.oauth && (
              <div className="sso">
                {idps.length > 0 ? (
                  idps.map((p) => (
                    <button key={p.id} className="btn primary wide" disabled={busy} onClick={() => loginSso(m, p.id)}>{t("login.continueWith", { provider: p.name })}</button>
                  ))
                ) : (
                  <button className="btn primary wide" disabled={busy} onClick={() => loginSso(m, null)}>{t("login.sso")}</button>
                )}
              </div>
            )}
            {(m.sso || m.oauth) && m.password && <div className="or"><span>{t("login.or")}</span></div>}
            {m.password && (
              <form onSubmit={(e) => loginPassword(e, m)}>
                <label>
                  {t("login.username")}
                  <input autoFocus={!m.sso && !m.oauth} value={username} onChange={(e) => setUsername(e.target.value)} placeholder={t("login.usernamePlaceholder")} autoComplete="username" />
                </label>
                <label>
                  {t("login.password")}
                  <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
                </label>
                <button className={`btn wide ${m.sso || m.oauth ? "" : "primary"}`} disabled={busy || !username || !password}>{busy ? t("login.signingIn") : t("login.signIn")}</button>
              </form>
            )}
            {!m.sso && !m.password && !m.oauth && <p className="error">{t("login.unsupported")}</p>}
            <button className="link back" onClick={() => setStep({ kind: "server" })}>{t("login.otherServer")}</button>
          </div>
        );
      }
      case "talk":
        return (
          <div>
            <h1>{t("login.browserTitle")}</h1>
            <p className="muted">{t("login.talkBrowserText")}</p>
            <div className="spinner" aria-label={t("login.waiting")} />
          </div>
        );
      case "sso":
        return (
          <div>
            <h1>{t("login.browserTitle")}</h1>
            <p className="muted">{t("login.browserText")}</p>
            <div className="spinner" aria-label={t("login.waiting")} />
          </div>
        );
    }
  })();

  return (
    <div className={dialog ? "login-backdrop" : "login-screen"}>
      <div className="login-card">
        {dialog && onCancel && <button className="icon-btn close" onClick={onCancel} title={t("common.close")}>✕</button>}
        {body}
        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}
