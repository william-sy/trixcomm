//! Mattermost's REST API (v4): requests with the session's token, and its errors in words.

use std::time::Duration;

use reqwest::{Method, RequestBuilder, Response};
use serde_json::Value;
use trix_core::adapter::{AdapterError, Result};

/// A server and the token to reach it with.
#[derive(Clone)]
pub struct Api {
    pub http: reqwest::Client,
    /// "https://chat.example.org" (no trailing slash).
    pub server: String,
    pub token: String,
}

pub fn client() -> reqwest::Client {
    reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(60)).user_agent("Trixcomm").build().expect("http client")
}

/// "chat.example.org" → "https://chat.example.org"; a path after the host stays (subpath installs).
pub fn normalize(server: &str) -> String {
    let server = server.trim().trim_end_matches('/');
    if server.starts_with("http://") || server.starts_with("https://") { server.to_owned() } else { format!("https://{server}") }
}

pub fn network(e: reqwest::Error) -> AdapterError {
    AdapterError::Network(e.to_string())
}

/// Mattermost's error body: `{ "id": "api.…", "message": "…", "status_code": 401 }`.
pub async fn check(response: Response) -> Result<Response> {
    let status = response.status();
    if status.is_success() {
        return Ok(response);
    }
    let body: Value = response.json().await.unwrap_or(Value::Null);
    let id = body["id"].as_str().unwrap_or_default();
    let message = body["message"].as_str().filter(|m| !m.is_empty()).map(ToOwned::to_owned).unwrap_or_else(|| format!("the server answered {status}"));
    Err(match status.as_u16() {
        // Asked for a 2FA code (or the one given was wrong): the sign-in screen asks for it.
        _ if id.contains("mfa") => AdapterError::Auth(format!("{MFA}{message}")),
        401 => AdapterError::Auth(message),
        _ => AdapterError::Other(message),
    })
}

/// Marks an error that means "ask for the 2FA code" (the rest is the server's message).
pub const MFA: &str = "mfa: ";

impl Api {
    pub fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.http.request(method, format!("{}/api/v4{path}", self.server)).bearer_auth(&self.token)
    }

    pub async fn json(&self, req: RequestBuilder) -> Result<Value> {
        let response = check(req.send().await.map_err(network)?).await?;
        if response.status() == reqwest::StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        let text = response.text().await.map_err(network)?;
        Ok(if text.trim().is_empty() { Value::Null } else { serde_json::from_str(&text).map_err(|e| AdapterError::Other(format!("unreadable answer: {e}")))? })
    }

    pub async fn get(&self, path: &str) -> Result<Value> {
        self.json(self.request(Method::GET, path)).await
    }

    pub async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        self.json(self.request(Method::POST, path).json(body)).await
    }

    pub async fn put(&self, path: &str, body: &Value) -> Result<Value> {
        self.json(self.request(Method::PUT, path).json(body)).await
    }

    pub async fn delete(&self, path: &str) -> Result<Value> {
        self.json(self.request(Method::DELETE, path)).await
    }

    pub async fn bytes(&self, path: &str) -> Result<Vec<u8>> {
        let response = check(self.request(Method::GET, path).send().await.map_err(network)?).await?;
        Ok(response.bytes().await.map_err(network)?.to_vec())
    }

    /// The WebSocket address for live events ("wss://…/api/v4/websocket").
    pub fn websocket_url(&self) -> String {
        let base = self.server.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1);
        format!("{base}/api/v4/websocket")
    }
}

/// What the sign-in screen needs to know about a server before asking anything.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    /// The address as it will be used ("https://…").
    pub server: String,
    /// The site's own name ("Mattermost" unless set).
    pub name: String,
    pub version: Option<String>,
    /// Email or username with a password.
    pub password: bool,
    /// AD/LDAP sign-in (also with a password, under the name the server gives it).
    pub ldap: Option<String>,
    /// Sign-in through another service, in the browser: "gitlab", "google", "office365",
    /// "openid", "saml". Not supported here yet; shown so the user knows to use a token.
    pub sso: Vec<String>,
}

/// Asks a server what it is and how one signs in (its public client settings).
pub async fn server_info(server: &str) -> Result<ServerInfo> {
    let server = normalize(server);
    let http = client();
    let ping = http.get(format!("{server}/api/v4/system/ping")).timeout(Duration::from_secs(15)).send().await.map_err(network)?;
    if !ping.status().is_success() {
        return Err(AdapterError::Other("that doesn't look like a Mattermost server (no answer at /api/v4/system/ping)".into()));
    }
    let response = check(http.get(format!("{server}/api/v4/config/client?format=old")).send().await.map_err(network)?).await?;
    let version = response.headers().get("x-version-id").and_then(|v| v.to_str().ok()).map(|v| v.split('.').take(3).collect::<Vec<_>>().join("."));
    let config: Value = response.json().await.map_err(network)?;
    Ok(info_from(server, &config, version))
}

fn info_from(server: String, config: &Value, version: Option<String>) -> ServerInfo {
    let on = |key: &str| config[key].as_str() == Some("true");
    let sso = [("EnableSignUpWithGitLab", "gitlab"), ("EnableSignUpWithGoogle", "google"), ("EnableSignUpWithOffice365", "office365"), ("EnableSignUpWithOpenId", "openid"), ("EnableSaml", "saml")]
        .iter()
        .filter(|(key, _)| on(key))
        .map(|(_, name)| (*name).to_owned())
        .collect();
    ServerInfo {
        server,
        name: config["SiteName"].as_str().filter(|s| !s.is_empty()).unwrap_or("Mattermost").to_owned(),
        version,
        // Older servers don't send these: then assume email sign-in is on (the default).
        password: config.get("EnableSignInWithEmail").is_none() || on("EnableSignInWithEmail") || on("EnableSignInWithUsername"),
        ldap: on("EnableLdap").then(|| config["LdapLoginFieldName"].as_str().filter(|s| !s.is_empty()).unwrap_or("AD/LDAP").to_owned()),
        sso,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_how_a_server_signs_in() {
        let config = serde_json::json!({ "SiteName": "Acme Chat", "EnableSignInWithEmail": "true", "EnableLdap": "true", "LdapLoginFieldName": "", "EnableSaml": "true", "EnableSignUpWithGitLab": "false" });
        let info = info_from("https://chat.acme.org".into(), &config, Some("10.5.1".into()));
        assert_eq!(info.name, "Acme Chat");
        assert!(info.password);
        assert_eq!(info.ldap.as_deref(), Some("AD/LDAP"));
        assert_eq!(info.sso, vec!["saml"]);
        assert_eq!(normalize(" chat.acme.org/ "), "https://chat.acme.org");
        let api = Api { http: client(), server: "https://chat.acme.org/mm".into(), token: String::new() };
        assert_eq!(api.websocket_url(), "wss://chat.acme.org/mm/api/v4/websocket");
    }
}

#[cfg(test)]
mod live {
    #[tokio::test]
    #[ignore = "needs the internet (Mattermost's community server)"]
    async fn asks_a_real_server() {
        let info = super::server_info("community.mattermost.com").await.expect("server info");
        assert!(info.password || info.ldap.is_some() || !info.sso.is_empty(), "{info:?}");
        println!("{info:?}");
        // The live connection gets through TLS to the server (which then refuses a made-up token).
        let api = super::Api { http: super::client(), server: info.server, token: "not-a-token".into() };
        match crate::ws::connect(&api).await {
            Ok(_) => println!("socket open (the server checks the token after)"),
            Err(e) => {
                let e = e.to_string();
                println!("{e}");
                assert!(e.contains("401") || e.contains("HTTP"), "{e}");
            }
        }
    }
}
