//! Zulip's REST API (`/api/v1`): requests signed in with the email and API key (HTTP basic auth),
//! form-encoded as Zulip takes them, and its errors in words.

use std::time::Duration;

use reqwest::{Method, RequestBuilder};
use serde_json::Value;
use trix_core::adapter::{AdapterError, Result};

#[derive(Clone)]
pub struct Api {
    pub http: reqwest::Client,
    /// "https://chat.example.org" (the organisation's own address).
    pub server: String,
    pub email: String,
    pub key: String,
}

pub fn client() -> reqwest::Client {
    // No overall timeout here: the event queue's long poll sets its own.
    reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).user_agent("Trixcomm").build().expect("http client")
}

pub fn normalize(server: &str) -> String {
    let server = server.trim().trim_end_matches('/');
    if server.starts_with("http://") || server.starts_with("https://") { server.to_owned() } else { format!("https://{server}") }
}

pub fn network(e: reqwest::Error) -> AdapterError {
    AdapterError::Network(e.to_string())
}

/// Zulip answers `{ "result": "success", … }` or `{ "result": "error", "msg": "…", "code": "…" }`.
pub async fn answer(response: reqwest::Response) -> Result<Value> {
    let status = response.status();
    let body: Value = response.json().await.unwrap_or(Value::Null);
    if status.is_success() && body["result"] != "error" {
        return Ok(body);
    }
    let msg = body["msg"].as_str().filter(|m| !m.is_empty()).map(ToOwned::to_owned).unwrap_or_else(|| format!("the server answered {status}"));
    Err(match (status.as_u16(), body["code"].as_str()) {
        (_, Some("BAD_EVENT_QUEUE_ID")) => AdapterError::Other(format!("{QUEUE_GONE}{msg}")),
        (401, _) | (_, Some("INVALID_API_KEY" | "USER_DEACTIVATED" | "REALM_DEACTIVATED")) => AdapterError::Auth(msg),
        _ => AdapterError::Other(msg),
    })
}

/// Marks the error for an event queue the server dropped (registered again then).
pub const QUEUE_GONE: &str = "queue gone: ";

impl Api {
    pub fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.http.request(method, format!("{}/api/v1{path}", self.server)).basic_auth(&self.email, Some(&self.key)).timeout(Duration::from_secs(60))
    }

    pub async fn send(&self, req: RequestBuilder) -> Result<Value> {
        answer(req.send().await.map_err(network)?).await
    }

    pub async fn get(&self, path: &str, query: &[(&str, String)]) -> Result<Value> {
        self.send(self.request(Method::GET, path).query(query)).await
    }

    pub async fn form(&self, method: Method, path: &str, form: &[(&str, String)]) -> Result<Value> {
        self.send(self.request(method, path).form(form)).await
    }

    /// A file of the server's (an upload, a picture), signed in.
    pub async fn bytes(&self, url: &str) -> Result<Vec<u8>> {
        let same_server = url.starts_with('/') || url.starts_with(&self.server);
        let url = if url.starts_with('/') { format!("{}{url}", self.server) } else { url.to_owned() };
        let mut req = self.http.get(url).timeout(Duration::from_secs(120));
        if same_server {
            req = req.basic_auth(&self.email, Some(&self.key));
        }
        let response = req.send().await.map_err(network)?;
        if !response.status().is_success() {
            return Err(AdapterError::Other(format!("the server answered {}", response.status())));
        }
        Ok(response.bytes().await.map_err(network)?.to_vec())
    }
}

/// What the sign-in screen needs to know about a server first.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    /// The organisation's address ("https://…"), as the server gives it.
    pub server: String,
    pub name: String,
    pub version: Option<String>,
    /// Email (or LDAP username) and password.
    pub password: bool,
    /// The login must be an email address (otherwise an LDAP username works too).
    pub email_login: bool,
    /// Sign-in through other services (Google, GitHub, SAML …), in a window of Trixcomm's.
    pub sso: Vec<Sso>,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sso {
    pub name: String,
    /// Where it starts, on the server ("/accounts/login/social/google").
    pub url: String,
}

pub async fn server_info(server: &str) -> Result<ServerInfo> {
    let server = normalize(server);
    let response = client().get(format!("{server}/api/v1/server_settings")).timeout(Duration::from_secs(15)).send().await.map_err(network)?;
    let settings = answer(response).await.map_err(|_| AdapterError::Other("that doesn't look like a Zulip server (no answer at /api/v1/server_settings)".into()))?;
    Ok(info_from(&server, &settings))
}

fn info_from(server: &str, s: &Value) -> ServerInfo {
    let methods = &s["authentication_methods"];
    let on = |k: &str| methods[k].as_bool() == Some(true);
    ServerInfo {
        server: s["realm_url"].as_str().or(s["realm_uri"].as_str()).map(|u| u.trim_end_matches('/').to_owned()).unwrap_or_else(|| server.to_owned()),
        name: s["realm_name"].as_str().filter(|n| !n.is_empty()).unwrap_or("Zulip").to_owned(),
        version: s["zulip_version"].as_str().map(|v| v.split('-').next().unwrap_or(v).to_owned()),
        password: on("password") || on("email") || on("ldap"),
        email_login: s["require_email_format_usernames"].as_bool().unwrap_or(true),
        sso: s["external_authentication_methods"].as_array().into_iter().flatten().filter_map(|m| Some(Sso { name: m["display_name"].as_str()?.to_owned(), url: m["login_url"].as_str()?.to_owned() })).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_how_a_server_signs_in() {
        let s = serde_json::json!({ "realm_name": "Acme", "realm_uri": "https://acme.zulipchat.com/", "zulip_version": "10.4-dev-12", "require_email_format_usernames": true,
            "authentication_methods": { "password": true, "github": true }, "external_authentication_methods": [{ "name": "github", "display_name": "GitHub", "login_url": "/accounts/login/social/github" }] });
        let info = info_from("https://acme.zulipchat.com", &s);
        assert_eq!((info.server.as_str(), info.name.as_str(), info.version.as_deref()), ("https://acme.zulipchat.com", "Acme", Some("10.4")));
        assert!(info.password && info.email_login);
        assert_eq!(info.sso, vec![Sso { name: "GitHub".into(), url: "/accounts/login/social/github".into() }]);
    }
}

#[cfg(test)]
mod live {
    #[tokio::test]
    #[ignore = "needs the internet (Zulip's community server)"]
    async fn asks_a_real_server() {
        let info = super::server_info("chat.zulip.org").await.expect("server info");
        println!("{info:?}");
        assert!(info.password);
    }
}
