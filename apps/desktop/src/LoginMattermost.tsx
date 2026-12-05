import { useState, type FormEvent } from "react";
import { backend, type MattermostServer, type ZulipServer } from "./backend";
import { t } from "./i18n";

// Signing in to a Mattermost or Zulip server, after its address. Mattermost: an email or username
// and password (and the 2FA code, once the server asks for it), a personal access token, or single
// sign-on. Zulip: an email and password, its API key, or single sign-on. Single sign-on (GitLab,
// SAML, Google …) opens the service's page in a window of Trixcomm's.

export function MattermostSignIn({ info, onDone, onBack }: { info: MattermostServer; onDone: () => void; onBack: () => void }) {
  const [useToken, setUseToken] = useState(!info.password && !info.ldap);
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [askCode, setAskCode] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const host = new URL(info.server).host;
  const sso = (signIn: Promise<unknown>) => {
    setBusy(true);
    setError(null);
    signIn.then(onDone, (err) => setError(String(err))).finally(() => setBusy(false));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const signIn = useToken ? backend.loginMattermostToken(info.server, token) : backend.loginMattermost(info.server, login, password, askCode ? code : null);
    signIn.then(onDone, (err) => {
      const text = String(err);
      // The server wants the code from an authenticator app (or the one given was wrong).
      if (!useToken && text.includes("mfa: ")) {
        setError(askCode ? text.slice(text.indexOf("mfa: ") + 5) : null);
        setAskCode(true);
      } else {
        setError(text);
      }
    }).finally(() => setBusy(false));
  };

  return (
    <form onSubmit={submit}>
      <button type="button" className="link back kind-back" onClick={onBack}>{t("login.otherServer")}</button>
      <h1>{t("login.signInTo", { server: info.name !== "Mattermost" ? info.name : host })}</h1>
      <p className="muted">{host}{info.version ? ` · Mattermost ${info.version}` : ""}</p>
      {info.sso.length > 0 && (
        <div className="sso">
          {info.sso.map((s) => (
            <button key={s} type="button" className="btn wide" disabled={busy} onClick={() => sso(backend.loginMattermostSso(info.server, s))}>{t("login.continueWith", { provider: t(`login.sso.${s}` as never) })}</button>
          ))}
          <div className="or"><span>{t("login.or")}</span></div>
        </div>
      )}
      {useToken ? (
        <label>
          {t("login.mattermostToken")}
          <input autoFocus type="password" value={token} autoComplete="off" spellCheck={false} onChange={(e) => setToken(e.target.value)} />
        </label>
      ) : (
        <>
          <label>
            {info.ldap && !info.password ? info.ldap : t("login.mattermostLogin")}
            <input autoFocus value={login} autoComplete="username" onChange={(e) => setLogin(e.target.value)} placeholder={t("login.mattermostLoginPlaceholder")} />
          </label>
          <label>
            {t("login.password")}
            <input type="password" value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)} />
          </label>
          {askCode && (
            <label>
              {t("login.mfaCode")}
              <input autoFocus value={code} inputMode="numeric" autoComplete="one-time-code" onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="123456" />
            </label>
          )}
        </>
      )}
      {useToken && <p className="hint">{t("login.mattermostTokenHint")}</p>}
      <button className="btn primary wide" disabled={busy || (useToken ? !token.trim() : !login.trim() || !password || (askCode && code.length < 6))}>{busy ? t("login.signingIn") : t("login.signIn")}</button>
      {(info.password || info.ldap) && (
        <button type="button" className="link" onClick={() => { setUseToken(!useToken); setError(null); }}>{useToken ? t("login.mattermostUsePassword") : t("login.mattermostUseToken")}</button>
      )}
      {error && <p className="error">{error}</p>}
    </form>
  );
}

/** Zulip: an email (or LDAP username) and password, or an email and API key. */
export function ZulipSignIn({ info, onDone, onBack }: { info: ZulipServer; onDone: () => void; onBack: () => void }) {
  const [useKey, setUseKey] = useState(!info.password);
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const host = new URL(info.server).host;
  const sso = (signIn: Promise<unknown>) => {
    setBusy(true);
    setError(null);
    signIn.then(onDone, (err) => setError(String(err))).finally(() => setBusy(false));
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    (useKey ? backend.loginZulipKey(info.server, login, key) : backend.loginZulip(info.server, login, password)).then(onDone, (err) => setError(String(err))).finally(() => setBusy(false));
  };
  return (
    <form onSubmit={submit}>
      <button type="button" className="link back kind-back" onClick={onBack}>{t("login.otherServer")}</button>
      <h1>{t("login.signInTo", { server: info.name })}</h1>
      <p className="muted">{host}{info.version ? ` · Zulip ${info.version}` : ""}</p>
      {info.sso.length > 0 && (
        <div className="sso">
          {info.sso.map((s) => (
            <button key={s.url} type="button" className="btn wide" disabled={busy} onClick={() => sso(backend.loginZulipSso(info.server, s.url))}>{t("login.continueWith", { provider: s.name })}</button>
          ))}
          <div className="or"><span>{t("login.or")}</span></div>
        </div>
      )}
      <label>
        {useKey || info.emailLogin ? t("login.email") : t("login.zulipLogin")}
        <input autoFocus value={login} autoComplete="username" onChange={(e) => setLogin(e.target.value)} placeholder={t("login.mattermostLoginPlaceholder")} />
      </label>
      {useKey ? (
        <label>
          {t("login.zulipKey")}
          <input type="password" value={key} autoComplete="off" spellCheck={false} onChange={(e) => setKey(e.target.value)} />
        </label>
      ) : (
        <label>
          {t("login.password")}
          <input type="password" value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)} />
        </label>
      )}
      {useKey && <p className="hint">{t("login.zulipKeyHint")}</p>}
      <button className="btn primary wide" disabled={busy || !login.trim() || (useKey ? !key.trim() : !password)}>{busy ? t("login.signingIn") : t("login.signIn")}</button>
      {info.password && <button type="button" className="link" onClick={() => { setUseKey(!useKey); setError(null); }}>{useKey ? t("login.mattermostUsePassword") : t("login.zulipUseKey")}</button>}
      {error && <p className="error">{error}</p>}
    </form>
  );
}
