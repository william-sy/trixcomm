// Single sign-on for Zulip and Mattermost (GitLab, Google, SAML …) in a window of Trixcomm's own.
// Both servers end their mobile sign-in by sending the app to an address of its own (`zulip://…`,
// `mmauth://…`) with the key or token. That address is caught here, in the window, so Trixcomm
// doesn't register (and take over) the official apps' link schemes with the system. The window
// shows the server's own pages only, with no access to Trixcomm.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::oneshot;

use super::*;

const LABEL: &str = "sso";

/// Opens `start` in a sign-in window and waits until it's sent to `scheme`; that address, and
/// (for Mattermost) the session cookie of `cookie_url` when there is one.
async fn sign_in_window(app: &AppHandle, start: &str, scheme: &'static str, cookie_url: Option<&str>) -> CmdResult<(String, Option<String>)> {
    if let Some(old) = app.get_webview_window(LABEL) {
        let _ = old.close();
    }
    let start: tauri::Url = start.parse().map_err(|_| "not a sign-in address".to_owned())?;
    let (done_tx, done_rx) = oneshot::channel::<String>();
    let done = Arc::new(Mutex::new(Some(done_tx)));
    let caught = done.clone();
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(start))
        .title("Sign in")
        .inner_size(520.0, 720.0)
        .on_navigation(move |url| {
            if url.scheme() == scheme {
                if let Some(tx) = caught.lock().unwrap().take() {
                    let _ = tx.send(url.to_string());
                }
                return false;
            }
            true
        })
        .build()
        .map_err(|e| e.to_string())?;
    let (closed_tx, closed_rx) = oneshot::channel::<()>();
    let closed = Mutex::new(Some(closed_tx));
    window.on_window_event(move |event| {
        // Only its closing ends the wait (any other event leaves the sender in place).
        if !matches!(event, WindowEvent::Destroyed) {
            return;
        }
        if let Some(tx) = closed.lock().unwrap().take() {
            let _ = tx.send(());
        }
    });
    let callback = tokio::select! {
        url = done_rx => url.map_err(|_| "the sign-in window closed".to_owned())?,
        _ = closed_rx => return Err("sign-in cancelled".into()),
        _ = tokio::time::sleep(Duration::from_secs(15 * 60)) => {
            let _ = window.close();
            return Err("the sign-in took too long".into());
        }
    };
    // The session cookie, for a server that put the token there instead of in the address.
    let cookie = cookie_url.and_then(|u| u.parse().ok()).and_then(|u| window.cookies_for_url(u).ok()).and_then(|cookies| cookies.iter().find(|c| c.name() == "MMAUTHTOKEN").map(|c| c.value().to_owned()));
    let _ = window.close();
    Ok((callback, cookie))
}

/// Zulip: signs in through one of the organisation's services (`login_url` from its server info).
#[tauri::command]
pub async fn login_zulip_sso(app: AppHandle, server: String, login_url: String) -> CmdResult<Account> {
    let (start, otp) = trix_zulip::sso_start(&server, &login_url);
    let (callback, _) = sign_in_window(&app, &start, "zulip", None).await?;
    let result = trix_zulip::login_sso(&server, &callback, &otp).await;
    finish_login(&app, result).await
}

/// Mattermost: signs in through one of the server's services ("gitlab", "saml", …).
#[tauri::command]
pub async fn login_mattermost_sso(app: AppHandle, server: String, service: String) -> CmdResult<Account> {
    let start = trix_mattermost::sso_url(&server, &service);
    let base = start.split("/oauth/").next().unwrap_or(&start).split("/login/").next().unwrap_or(&start).to_owned();
    let (callback, cookie) = sign_in_window(&app, &start, "mmauth", Some(&base)).await?;
    let token = trix_mattermost::sso_token(&callback).or(cookie).ok_or_else(|| "the server didn't hand over a session".to_owned())?;
    let result = trix_mattermost::login_session(&server, &token).await;
    finish_login(&app, result).await
}
