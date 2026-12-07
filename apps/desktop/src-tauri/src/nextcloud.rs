// Commands for an account's Nextcloud: files (with sharing, versions and deleted files), notes,
// calendars, contacts and Teams, the server's notifications and its other apps. Each asks the
// account's adapter; the UI calls them through backend.ts.

use super::*;

/// The Nextcloud Teams an account is in (Contacts).
#[tauri::command]
pub async fn server_teams(state: State<'_, AppState>, account: String) -> CmdResult<Vec<trix_core::ServerTeam>> {
    adapter_for(&state, &account)?.server_teams().await.map_err(|e| e.to_string())
}

/// A Nextcloud Team's members and what's shared with it.
#[tauri::command]
pub async fn server_team(state: State<'_, AppState>, account: String, id: String) -> CmdResult<trix_core::ServerTeamDetails> {
    adapter_for(&state, &account)?.server_team(&id).await.map_err(|e| e.to_string())
}

/// The people in a Nextcloud account's address books (Contacts).
#[tauri::command]
pub async fn contacts(state: State<'_, AppState>, account: String) -> CmdResult<Vec<trix_core::Contact>> {
    adapter_for(&state, &account)?.contacts().await.map_err(|e| e.to_string())
}

/// The apps a Nextcloud offers you in its web pages (More in the rail).
#[tauri::command]
pub async fn server_apps(state: State<'_, AppState>, account: String) -> CmdResult<Vec<trix_core::ServerApp>> {
    adapter_for(&state, &account)?.server_apps().await.map_err(|e| e.to_string())
}

/// A Nextcloud account's own notifications (None: unchanged since `etag`), for Activity.
#[tauri::command]
pub async fn server_notifications(state: State<'_, AppState>, account: String, etag: Option<String>) -> CmdResult<Option<(Vec<trix_core::ServerNotification>, Option<String>)>> {
    adapter_for(&state, &account)?.server_notifications(etag.as_deref()).await.map_err(|e| e.to_string())
}

/// Removes a server notification (`id` None: all), on the server.
#[tauri::command]
pub async fn dismiss_server_notification(state: State<'_, AppState>, account: String, id: Option<i64>) -> CmdResult<()> {
    adapter_for(&state, &account)?.dismiss_server_notification(id).await.map_err(|e| e.to_string())
}

/// One of a server notification's buttons (Accept, Decline, …).
#[tauri::command]
pub async fn server_notification_action(state: State<'_, AppState>, account: String, link: String, method: String, form: Vec<(String, String)>) -> CmdResult<()> {
    adapter_for(&state, &account)?.server_notification_action(&link, &method, &form).await.map_err(|e| e.to_string())
}

/// A folder of a Nextcloud account's Files.
#[tauri::command]
pub async fn cloud_files(state: State<'_, AppState>, account: String, path: String) -> CmdResult<Vec<trix_core::CloudFile>> {
    adapter_for(&state, &account)?.cloud_files(&path).await.map_err(|e| e.to_string())
}

/// A file's earlier versions (Files → Versions).
#[tauri::command]
pub async fn cloud_versions(state: State<'_, AppState>, account: String, file_id: String) -> CmdResult<Vec<trix_core::CloudVersion>> {
    adapter_for(&state, &account)?.cloud_versions(&file_id).await.map_err(|e| e.to_string())
}

/// Makes an earlier version of a file the current one.
#[tauri::command]
pub async fn cloud_restore_version(state: State<'_, AppState>, account: String, file_id: String, version: String) -> CmdResult<()> {
    adapter_for(&state, &account)?.cloud_restore_version(&file_id, &version).await.map_err(|e| e.to_string())
}

/// The account's deleted files (Files → Deleted files).
#[tauri::command]
pub async fn cloud_trash(state: State<'_, AppState>, account: String) -> CmdResult<Vec<trix_core::TrashItem>> {
    adapter_for(&state, &account)?.cloud_trash().await.map_err(|e| e.to_string())
}

/// Puts a deleted file back where it was.
#[tauri::command]
pub async fn cloud_trash_restore(state: State<'_, AppState>, account: String, id: String) -> CmdResult<()> {
    adapter_for(&state, &account)?.cloud_trash_restore(&id).await.map_err(|e| e.to_string())
}

/// Deletes one deleted file for good, or (no id) empties the bin.
#[tauri::command]
pub async fn cloud_trash_delete(state: State<'_, AppState>, account: String, id: Option<String>) -> CmdResult<()> {
    adapter_for(&state, &account)?.cloud_trash_delete(id.as_deref()).await.map_err(|e| e.to_string())
}

/// Storage used and left on a Nextcloud account (the bar under Files).
#[tauri::command]
pub async fn cloud_quota(state: State<'_, AppState>, account: String) -> CmdResult<trix_core::CloudQuota> {
    adapter_for(&state, &account)?.cloud_quota().await.map_err(|e| e.to_string())
}

/// Recently changed files of a Nextcloud account (the Files view).
#[tauri::command]
pub async fn cloud_recent(state: State<'_, AppState>, account: String) -> CmdResult<Vec<trix_core::CloudFile>> {
    adapter_for(&state, &account)?.cloud_recent().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cloud_search(state: State<'_, AppState>, account: String, term: String) -> CmdResult<Vec<trix_core::CloudFile>> {
    adapter_for(&state, &account)?.cloud_search(&term).await.map_err(|e| e.to_string())
}

/// Uploads files picked or dropped into a folder; returns their paths in Files.
#[tauri::command]
pub async fn cloud_upload_paths(app: AppHandle, state: State<'_, AppState>, account: String, folder: String, paths: Vec<String>) -> CmdResult<Vec<String>> {
    let adapter = adapter_for(&state, &account)?;
    let mut stored = vec![];
    for path in paths {
        let path = PathBuf::from(path);
        if path.is_dir() {
            return Err(format!("{} is a folder; only files can be uploaded", path.display()));
        }
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
        let read = path.clone();
        let data = tauri::async_runtime::spawn_blocking(move || std::fs::read(read)).await.map_err(|e| e.to_string())?.map_err(|e| format!("{name}: {e}"))?;
        // "trix://cloud-upload" {name, sent, total}, at most once per percent.
        let shown = std::sync::atomic::AtomicU64::new(u64::MAX);
        let (emitter, file) = (app.clone(), name.clone());
        let progress: trix_core::adapter::Progress = std::sync::Arc::new(move |sent: u64, total: u64| {
            let percent = if total == 0 { 100 } else { sent * 100 / total };
            if shown.swap(percent, std::sync::atomic::Ordering::Relaxed) != percent {
                let _ = emitter.emit("trix://cloud-upload", serde_json::json!({ "name": file, "sent": sent, "total": total }));
            }
        });
        stored.push(adapter.cloud_upload(&folder, &name, data, progress).await.map_err(|e| format!("{name}: {e}"))?);
    }
    Ok(stored)
}

#[tauri::command]
pub async fn cloud_mkdir(state: State<'_, AppState>, account: String, path: String) -> CmdResult<()> {
    adapter_for(&state, &account)?.cloud_mkdir(&path).await.map_err(|e| e.to_string())
}

/// Renames or moves a stored file or folder (`to` is its new full path).
#[tauri::command]
pub async fn cloud_move(state: State<'_, AppState>, account: String, from: String, to: String) -> CmdResult<()> {
    adapter_for(&state, &account)?.cloud_move(&from, &to).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cloud_delete(state: State<'_, AppState>, account: String, path: String) -> CmdResult<()> {
    adapter_for(&state, &account)?.cloud_delete(&path).await.map_err(|e| e.to_string())
}

/// A read-only public link to a stored file or folder.
#[tauri::command]
pub async fn cloud_share_link(state: State<'_, AppState>, account: String, path: String) -> CmdResult<String> {
    adapter_for(&state, &account)?.cloud_link(&path).await.map_err(|e| e.to_string())
}

/// Opens a stored file in the Nextcloud web interface (documents in Nextcloud Office).
#[tauri::command]
pub async fn open_cloud_file(app: AppHandle, account: String, file_id: String) -> CmdResult<()> {
    let url = adapter_for(&app.state::<AppState>(), &account)?.cloud_web_url(&file_id).await.map_err(|e| e.to_string())?;
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Attaches a stored file to a chat: shared into the conversation when it's on the same
/// Nextcloud, otherwise returns a public link for the UI to send as a message.
#[tauri::command]
pub async fn attach_cloud_file(state: State<'_, AppState>, account: String, path: String, key: String, caption: Option<String>) -> CmdResult<Option<String>> {
    let id = conv(&key)?;
    let adapter = adapter_for(&state, &account)?;
    if id.account.0 == account {
        adapter.share_cloud_file(&id, &path, caption.as_deref()).await.map_err(|e| e.to_string())?;
        return Ok(None);
    }
    adapter.cloud_link(&path).await.map(Some).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn notes(state: State<'_, AppState>, account: String, content: Option<bool>) -> CmdResult<Vec<trix_core::Note>> {
    adapter_for(&state, &account)?.notes(content.unwrap_or(false)).await.map_err(|e| {
        log::info!("notes for {account}: {e}");
        e.to_string()
    })
}

#[tauri::command]
pub async fn note(state: State<'_, AppState>, account: String, id: u64) -> CmdResult<trix_core::Note> {
    adapter_for(&state, &account)?.note(id).await.map_err(|e| e.to_string())
}

/// Creates (no id) or saves a note; `etag` keeps a change made elsewhere from being overwritten.
#[tauri::command]
pub async fn save_note(state: State<'_, AppState>, account: String, id: Option<u64>, etag: Option<String>, change: trix_core::NoteChange) -> CmdResult<trix_core::Note> {
    adapter_for(&state, &account)?.save_note(id, etag.as_deref(), &change).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_note(state: State<'_, AppState>, account: String, id: u64) -> CmdResult<()> {
    adapter_for(&state, &account)?.delete_note(id).await.map_err(|e| e.to_string())
}

/// The conversation a link points to on one of our accounts (a Talk call link), so it opens here
/// instead of in the browser; None for other links.
#[tauri::command]
pub fn link_target(state: State<'_, AppState>, url: String) -> Option<String> {
    let engine = state.engine.lock().unwrap();
    engine.accounts().iter().filter_map(|a| engine.adapter(&a.id)).find_map(|adapter| adapter.link_target(&url))
}

#[derive(serde::Serialize)]
pub struct CloudPlace {
    account: String,
    path: String,
}

/// Where a link to a file on one of our Nextcloud servers is in that account's files, so "Show
/// in Files" can open it there; None for other links (those open in the browser).
#[tauri::command]
pub async fn locate_cloud_link(state: State<'_, AppState>, url: String) -> CmdResult<Option<CloudPlace>> {
    let adapters: Vec<(String, Arc<dyn trix_core::ProtocolAdapter>)> = {
        let engine = state.engine.lock().unwrap();
        engine.accounts().iter().filter_map(|a| Some((a.id.0.clone(), engine.adapter(&a.id)?))).collect()
    };
    for (account, adapter) in adapters {
        match adapter.cloud_locate(&url).await {
            Ok(Some(path)) => return Ok(Some(CloudPlace { account, path })),
            Ok(None) => {}
            Err(e) => log::info!("locating a link on {account}: {e}"),
        }
    }
    Ok(None)
}

/// A public share link (someone else's) on one of the accounts' servers: the account, and the
/// share's files (their paths work like stored files' for viewing and saving).
#[tauri::command]
pub async fn cloud_public_share(state: State<'_, AppState>, url: String) -> CmdResult<Option<(String, Vec<trix_core::CloudFile>)>> {
    let adapters: Vec<(String, Arc<dyn trix_core::ProtocolAdapter>)> = {
        let engine = state.engine.lock().unwrap();
        engine.accounts().iter().filter_map(|a| Some((a.id.0.clone(), engine.adapter(&a.id)?))).collect()
    };
    for (account, adapter) in adapters {
        match adapter.public_share(&url).await {
            Ok(Some(files)) => return Ok(Some((account, files))),
            Ok(None) => {}
            Err(e) => {
                log::info!("public share on {account}: {e}");
                return Ok(None);
            }
        }
    }
    Ok(None)
}

/// A stored file downloaded once to the cache, to be played from there (videos in the gallery:
/// the player asks for many byte ranges); the picked-file token it's served under.
#[tauri::command]
pub async fn cloud_view_file(app: AppHandle, account: String, path: String, name: Option<String>) -> CmdResult<String> {
    let adapter = adapter_for(&app.state::<AppState>(), &account)?;
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("viewed");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // What was viewed earlier goes (one file at a time is enough).
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
        let _ = std::fs::remove_file(entry.path());
    }
    let bytes = adapter.cloud_file_bytes(&path).await.map_err(|e| e.to_string())?;
    // Only the name part, so a hostile name can't escape the folder.
    // (A shared file's own name when given: a public share's path may not end in it.)
    let name = std::path::Path::new(name.as_deref().unwrap_or(&path)).file_name().map(|n| n.to_owned()).unwrap_or_else(|| "file".into());
    let file = dir.join(name);
    std::fs::write(&file, bytes).map_err(|e| e.to_string())?;
    Ok(describe(file).token)
}

/// The apps the account's server offers (Nextcloud navigation ids, e.g. "calendar").
#[tauri::command]
pub async fn cloud_apps(state: State<'_, AppState>, account: String) -> CmdResult<Vec<String>> {
    adapter_for(&state, &account)?.cloud_apps().await.map_err(|e| e.to_string())
}

/// Markdown as HTML (as messages render it), for the notes preview.
#[tauri::command]
pub fn render_markdown(text: String) -> Option<String> {
    trix_matrix::markdown_html(&text)
}

#[tauri::command]
pub async fn calendars(state: State<'_, AppState>, account: String) -> CmdResult<Vec<trix_core::Calendar>> {
    adapter_for(&state, &account)?.calendars().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn calendar_events(state: State<'_, AppState>, account: String, from: String, to: String) -> CmdResult<Vec<trix_core::CalendarEvent>> {
    adapter_for(&state, &account)?.calendar_events(&from, &to).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_event(state: State<'_, AppState>, account: String, event: trix_core::NewEvent) -> CmdResult<()> {
    adapter_for(&state, &account)?.create_event(&event).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_event(state: State<'_, AppState>, account: String, href: String, etag: Option<String>, event: trix_core::NewEvent) -> CmdResult<()> {
    adapter_for(&state, &account)?.update_event(&href, etag.as_deref(), &event).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_event(state: State<'_, AppState>, account: String, href: String, etag: Option<String>, occurrence: Option<String>) -> CmdResult<()> {
    adapter_for(&state, &account)?.delete_event(&href, etag.as_deref(), occurrence.as_deref()).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn respond_event(state: State<'_, AppState>, account: String, href: String, etag: Option<String>, status: String) -> CmdResult<()> {
    adapter_for(&state, &account)?.respond_event(&href, etag.as_deref(), &status).await.map_err(|e| e.to_string())
}

/// When you (first) and `people` (email addresses) are busy between `from` and `to` (UTC iCalendar times).
#[tauri::command]
pub async fn calendar_free_busy(state: State<'_, AppState>, account: String, people: Vec<String>, from: String, to: String) -> CmdResult<Vec<trix_core::FreeBusy>> {
    adapter_for(&state, &account)?.free_busy(&people, &from, &to).await.map_err(|e| {
        log::info!("free/busy for {account}: {e}");
        e.to_string()
    })
}

#[tauri::command]
pub async fn calendar_people(state: State<'_, AppState>, account: String, term: String) -> CmdResult<Vec<trix_core::Attendee>> {
    adapter_for(&state, &account)?.calendar_people(&term).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cloud_file_bytes(state: State<'_, AppState>, account: String, path: String) -> CmdResult<Vec<u8>> {
    adapter_for(&state, &account)?.cloud_file_bytes(&path).await.map_err(|e| e.to_string())
}
