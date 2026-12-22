// The app's extra windows: while sharing your screen the red border, the Stop sharing bar and
// the drawing layer; the meeting reminder; and a Talk call in a window of its own (popping it out
// and back in, docking it as a card).

use super::*;

pub(crate) const SHARE_BORDER: &str = "share-border";
pub(crate) const SHARE_BAR: &str = "share-bar";
/// Drawing on the shared screen: unlike the border and bar this layer is captured, so others see it.
pub(crate) const SHARE_DRAW: &str = "share-draw";

/// While sharing your screen: a red border around the shared screen (when a whole screen is
/// shared) and a small "Stop sharing" bar at its top. Both are kept out of screen captures,
/// so the people watching don't see them. `width`/`height` (the capture's size) find the screen;
/// otherwise the one the app is on.
#[tauri::command]
pub async fn share_overlay(app: AppHandle, border: bool, width: u32, height: u32) -> CmdResult<()> {
    close_share_overlay(&app);
    let monitors = app.available_monitors().map_err(|e| e.to_string())?;
    let fits = |m: &tauri::Monitor| {
        let (size, scale) = (m.size(), m.scale_factor());
        (size.width, size.height) == (width, height)
            || ((size.width as f64 / scale).round() as u32, (size.height as f64 / scale).round() as u32) == (width, height)
    };
    let current = app.get_webview_window("main").and_then(|w| w.current_monitor().ok().flatten());
    let monitor = monitors.iter().find(|m| fits(m)).cloned().or(current).or_else(|| monitors.first().cloned()).ok_or("no screen")?;
    let scale = monitor.scale_factor();
    let pos = monitor.position().to_logical::<f64>(scale);
    let size = monitor.size().to_logical::<f64>(scale);
    let overlay = |label: &str, hash: &str| {
        tauri::WebviewWindowBuilder::new(&app, label, tauri::WebviewUrl::App(format!("index.html#{hash}").into()))
            .title("Trixcomm")
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .always_on_top(true)
            .visible_on_all_workspaces(true)
            .skip_taskbar(true)
            .focused(false)
            .accept_first_mouse(true)
            .content_protected(label != SHARE_DRAW)
    };
    // Made in this order so the bar sits above the drawing layer, and that above the border.
    if border {
        for label in [SHARE_BORDER, SHARE_DRAW] {
            let window = overlay(label, label).position(pos.x, pos.y).inner_size(size.width, size.height).build().map_err(|e| e.to_string())?;
            let _ = window.set_ignore_cursor_events(true);
        }
    }
    // Drawing needs the whole screen (we don't know where a shared window is).
    let (bar_w, bar_h, hash) = if border { (760.0, 52.0, "share-bar:draw") } else { (440.0, 52.0, "share-bar") };
    overlay(SHARE_BAR, hash)
        .position(pos.x + (size.width - bar_w) / 2.0, pos.y + 40.0)
        .inner_size(bar_w, bar_h)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) const REMINDER_WINDOW: &str = "reminder";
pub(crate) const REMINDER_WIDTH: f64 = 480.0;
/// The window's height for one meeting, and for each one more (double booked).
pub(crate) const REMINDER_ROW: (f64, f64) = (84.0, 52.0);

/// Meeting reminders in a small window in the corner of the screen, on top of other windows
/// (also when Trixcomm is hidden or behind them). `reminders` (JSON) is the whole list, `count`
/// rows; an open window gets the new list and grows or shrinks to fit.
#[tauri::command]
pub async fn open_reminder(app: AppHandle, reminders: String, count: u32) -> CmdResult<()> {
    let monitor = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or("no screen")?;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (pos, size) = (area.position.to_logical::<f64>(scale), area.size.to_logical::<f64>(scale));
    let (w, h) = (REMINDER_WIDTH, REMINDER_ROW.0 + REMINDER_ROW.1 * f64::from(count.clamp(1, 8) - 1));
    let position = tauri::LogicalPosition::new(pos.x + size.width - w - 16.0, pos.y + size.height - h - 16.0);
    if let Some(window) = app.get_webview_window(REMINDER_WINDOW) {
        let _ = window.set_size(tauri::LogicalSize::new(w, h));
        let _ = window.set_position(position);
        let _ = app.emit_to(REMINDER_WINDOW, "trix://reminders", reminders);
        return Ok(());
    }
    let hash: String = url::form_urlencoded::byte_serialize(reminders.as_bytes()).collect();
    tauri::WebviewWindowBuilder::new(&app, REMINDER_WINDOW, tauri::WebviewUrl::App(format!("index.html#reminder={hash}").into()))
        .title("Trixcomm")
        .decorations(false)
        .transparent(true)
        .resizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focused(false)
        .accept_first_mouse(true)
        .position(position.x, position.y)
        .inner_size(w, h)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn close_reminder(app: AppHandle) {
    if let Some(window) = app.get_webview_window(REMINDER_WINDOW) {
        let _ = window.destroy();
    }
}

/// A button in the reminder window: the app acts on it (and updates or closes the window);
/// Join / Open chat / Open message bring the app to the front.
#[tauri::command]
pub async fn reminder_action(app: AppHandle, action: String, key: String) {
    if action == "join" || action == "chat" || action == "open" {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
        }
    }
    let _ = app.emit_to("main", "trix://reminder", serde_json::json!({ "action": action, "key": key }));
}

pub(crate) fn close_share_overlay(app: &AppHandle) {
    for label in [SHARE_BORDER, SHARE_DRAW, SHARE_BAR] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.destroy();
        }
    }
}

#[tauri::command]
pub async fn hide_share_overlay(app: AppHandle) {
    close_share_overlay(&app);
}

/// Drawing on the shared screen: `tool` (pen, highlighter, arrow, laser) turns it on and catches
/// the mouse; none hands the mouse back to what's below. The bar and the layer follow "trix://draw".
#[tauri::command]
pub async fn share_draw(app: AppHandle, tool: Option<String>, color: String) {
    let Some(layer) = app.get_webview_window(SHARE_DRAW) else { return };
    let _ = layer.set_ignore_cursor_events(tool.is_none());
    if tool.is_some() {
        let _ = layer.set_focus();
    }
    raise_share_bar(&app);
    let payload = serde_json::json!({ "tool": tool, "color": color });
    let _ = app.emit_to(SHARE_DRAW, "trix://draw", payload.clone());
    let _ = app.emit_to(SHARE_BAR, "trix://draw", payload);
}

/// Focusing or clicking the drawing layer brings it in front of the bar (same level); put the
/// bar back on top so its buttons stay clickable.
pub(crate) fn raise_share_bar(app: &AppHandle) {
    if let Some(bar) = app.get_webview_window(SHARE_BAR) {
        let _ = bar.show();
    }
}

#[tauri::command]
pub async fn share_raise_bar(app: AppHandle) {
    raise_share_bar(&app);
}

/// The big pointer while sharing a whole screen (Settings → Audio & video, or the bar's button):
/// `style` "off", "arrow", "glow", "comet" or "hand", `size` 1–4. The drawing layer draws it.
#[tauri::command]
pub async fn share_pointer_style(app: AppHandle, style: String, size: u8) {
    let payload = serde_json::json!({ "style": style, "size": size });
    let _ = app.emit_to(SHARE_DRAW, "trix://pointer", payload.clone());
    let _ = app.emit_to(SHARE_BAR, "trix://pointer", payload);
}

/// Where the mouse is over the drawing layer (logical pixels, the layer's own coordinates) and
/// whether its button is down; asked by the layer every frame while the big pointer is on.
/// The real pointer keeps working: the layer lets clicks through.
#[tauri::command]
pub fn share_pointer(app: AppHandle) -> Option<(f64, f64, bool)> {
    let layer = app.get_webview_window(SHARE_DRAW)?;
    let at = app.cursor_position().ok()?;
    let origin = layer.inner_position().ok()?;
    let scale = layer.scale_factor().ok()?;
    Some(((at.x - f64::from(origin.x)) / scale, (at.y - f64::from(origin.y)) / scale, mouse_down()))
}

/// The main mouse button, held down anywhere (no permission needed for asking).
fn mouse_down() -> bool {
    #[cfg(target_os = "macos")]
    {
        objc2_app_kit::NSEvent::pressedMouseButtons() & 1 != 0
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
        // SAFETY: reads the key state; no pointers involved.
        (unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON)) } as u16) & 0x8000 != 0
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        false
    }
}

/// Others drawing on your shared screen: the call page, the sharing bar and the drawing layer
/// tell each other about it (who may draw, someone asking, the answer, their strokes).
#[tauri::command]
pub async fn share_relay(app: AppHandle, event: String, payload: serde_json::Value) -> CmdResult<()> {
    const EVENTS: [&str; 10] = [
        "trix://draw-access", "trix://draw-ask", "trix://draw-answer", "trix://remote-draw", "trix://share-snapshot", "trix://share-snapshot-saved",
        "trix://share-pause", "trix://share-paused", "trix://share-switch", "trix://widget",
    ];
    if !EVENTS.contains(&event.as_str()) {
        return Err(format!("not a sharing event: {event}"));
    }
    app.emit(&event, payload).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn share_draw_clear(app: AppHandle) {
    let _ = app.emit_to(SHARE_DRAW, "trix://draw-clear", ());
}

/// "Stop sharing" on the bar: the call that is sharing (main window or call window) stops.
#[tauri::command]
pub async fn stop_sharing(app: AppHandle) {
    close_share_overlay(&app);
    let _ = app.emit("trix://stop-sharing", ());
}

/// A Talk call runs in a webview of its own, so it can move between the app and a window of
/// its own without hanging up: docked in the main window (filling it, or a small card in the
/// corner while minimised) or moved into CALL_POPOUT.
pub(crate) const CALL_WINDOW: &str = "talk-call";
pub(crate) const CALL_POPOUT: &str = "talk-call-window";
pub(crate) const MINI_WIDTH: f64 = 300.0;
pub(crate) const MINI_MARGIN: f64 = 20.0;

pub(crate) struct CallDock {
    popped: bool,
    /// Docked and minimised: the card's height.
    mini: Option<f64>,
    title: String,
    /// The card's corner (right, bottom), and how far it is being dragged from there.
    corner: (bool, bool),
    drag: Option<(f64, f64)>,
    /// What the card keeps clear of in the main window, as its page measured it.
    insets: CardInsets,
}

impl CallDock {
    const fn new() -> Self {
        CallDock { popped: false, mini: None, title: String::new(), corner: (true, true), drag: None, insets: CardInsets { top: 0.0, left: 0.0, boxes: Vec::new() } }
    }
}

/// The app's headers (`top`), rail (`left`) and message boxes (`boxes`: left, right, top), from callCard.ts.
#[derive(serde::Deserialize, Clone)]
pub(crate) struct CardInsets {
    top: f64,
    left: f64,
    boxes: Vec<[f64; 3]>,
}

pub(crate) static CALL_DOCK: Mutex<CallDock> = Mutex::new(CallDock::new());

/// Where the card goes in its corner: right of the rail, under the headers, above a message box
/// (with its Send button) below it; then as far as it's being dragged, inside the window. The
/// same rule as callCard.ts `cardOrigin`.
pub(crate) fn card_origin(dock: &CallDock, size: tauri::LogicalSize<f64>, height: f64) -> tauri::LogicalPosition<f64> {
    let (right, bottom) = dock.corner;
    let insets = &dock.insets;
    let x = if right { size.width - MINI_WIDTH - MINI_MARGIN } else { insets.left + MINI_MARGIN };
    let y = if bottom {
        let floor = insets.boxes.iter().filter(|[l, r, _]| *l < x + MINI_WIDTH && *r > x).map(|b| b[2]).fold(size.height, f64::min);
        floor - height - MINI_MARGIN
    } else {
        insets.top + MINI_MARGIN
    };
    let (dx, dy) = dock.drag.unwrap_or_default();
    tauri::LogicalPosition::new((x + dx).min(size.width - MINI_WIDTH).max(0.0), (y + dy).min(size.height - height).max(0.0))
}

/// The size of `window`'s content. On macOS read from its content view: Tauri measures a window
/// it thinks has no child webviews (one the call was moved into) by its first webview, so the call
/// would be told to keep the size it came with.
pub(crate) fn content_size(window: &tauri::Window) -> Option<tauri::LogicalSize<f64>> {
    #[cfg(target_os = "macos")]
    {
        let view = window.ns_view().ok()? as usize;
        let (tx, rx) = std::sync::mpsc::channel();
        window
            .run_on_main_thread(move || {
                // SAFETY: the window's own content view, read on the main thread.
                let view = unsafe { &*(view as *const objc2_app_kit::NSView) };
                let _ = tx.send(view.frame().size);
            })
            .ok()?;
        let size = rx.recv().ok()?;
        Some(tauri::LogicalSize::new(size.width, size.height))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let size = window.inner_size().ok()?;
        Some(size.to_logical(window.scale_factor().unwrap_or(1.0)))
    }
}

/// Where the call belongs: filling its own window, or docked in the main window (filling it, or
/// the card in the corner).
pub(crate) fn call_bounds(app: &AppHandle) -> Option<(tauri::Webview, tauri::LogicalPosition<f64>, tauri::LogicalSize<f64>)> {
    let popped = CALL_DOCK.lock().unwrap().popped;
    let window = app.get_window(if popped { CALL_POPOUT } else { "main" })?;
    let webview = app.get_webview(CALL_WINDOW)?;
    let size = content_size(&window)?;
    let dock = CALL_DOCK.lock().unwrap();
    Some(match dock.mini.filter(|_| !dock.popped) {
        Some(height) => (webview, card_origin(&dock, size, height), tauri::LogicalSize::new(MINI_WIDTH, height)),
        None => (webview, tauri::LogicalPosition::new(0.0, 0.0), size),
    })
}

/// Puts the call where it belongs (call_bounds). Also after either window is resized.
pub(crate) fn place_call(app: &AppHandle) {
    if let Some((webview, position, size)) = call_bounds(app) {
        let _ = webview.set_bounds(tauri::Rect { position: position.into(), size: size.into() });
    }
}

/// The call's page says how big it is laid out, after a move. WebKit can keep the size it had in
/// the other window although the webview has its new size, and setting that same size again
/// changes nothing: then it's nudged a pixel and back, as resizing the window by hand would.
/// (The page is a little less tall than its place: WebKit keeps it clear of the title bar.)
#[tauri::command]
pub async fn call_page_size(app: AppHandle, width: f64, height: f64) {
    let Some((webview, position, size)) = call_bounds(&app) else { return };
    if (width - size.width).abs() <= 2.0 && height <= size.height + 2.0 {
        return;
    }
    log::info!("call page is {width:.0}×{height:.0} instead of {:.0}×{:.0}; refitting", size.width, size.height);
    let nudged = tauri::LogicalSize::new(size.width - 1.0, size.height - 1.0);
    let _ = webview.set_bounds(tauri::Rect { position: position.into(), size: nudged.into() });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    place_call(&app);
}

pub(crate) fn call_popout_window(app: &AppHandle, title: &str) -> tauri::Result<tauri::Window> {
    if let Some(window) = app.get_window(CALL_POPOUT) {
        return Ok(window);
    }
    tauri::window::WindowBuilder::new(app, CALL_POPOUT)
        .title(title)
        .inner_size(1000.0, 680.0)
        .min_inner_size(420.0, 320.0)
        .build()
}

/// After moving the call to another window: placed now, and again once the window has settled
/// (a window that was just made can still report its size before macOS has laid it out).
pub(crate) fn place_call_soon(app: &AppHandle) {
    place_call(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        place_call(&app);
    });
}

/// Starts a Talk call (`params`, JSON: conversation, name, picture, video, join right away,
/// mic/camera, docked) in the app or in its own window; focuses it if one is running.
#[tauri::command]
pub async fn open_call_window(app: AppHandle, params: String, title: String, docked: bool) -> CmdResult<()> {
    if app.get_webview(CALL_WINDOW).is_some() {
        focus_call_window(app).await;
        return Ok(());
    }
    let hash: String = url::form_urlencoded::byte_serialize(params.as_bytes()).collect();
    let builder = tauri::webview::WebviewBuilder::new(CALL_WINDOW, tauri::WebviewUrl::App(format!("index.html#talk-call={hash}").into())).transparent(true);
    {
        let mut dock = CALL_DOCK.lock().unwrap();
        (dock.popped, dock.mini, dock.drag, dock.title) = (!docked, None, None, title.clone());
    }
    let origin = tauri::LogicalPosition::new(0.0, 0.0);
    if docked {
        let main = app.get_window("main").ok_or("no main window")?;
        main.add_child(builder, origin, tauri::LogicalSize::new(800.0, 600.0)).map_err(|e| e.to_string())?;
    } else {
        let window = call_popout_window(&app, &title).map_err(|e| e.to_string())?;
        window.add_child(builder, origin, tauri::LogicalSize::new(1000.0, 680.0)).map_err(|e| e.to_string())?;
    }
    place_call_soon(&app);
    Ok(())
}

/// The running call moves into a window of its own; the connection stays.
#[tauri::command]
pub async fn pop_out_call(app: AppHandle) -> CmdResult<()> {
    let webview = app.get_webview(CALL_WINDOW).ok_or("no call")?;
    let title = CALL_DOCK.lock().unwrap().title.clone();
    let window = call_popout_window(&app, &title).map_err(|e| e.to_string())?;
    webview.reparent(&window).map_err(|e| e.to_string())?;
    CALL_DOCK.lock().unwrap().popped = true;
    place_call_soon(&app);
    let _ = window.set_focus();
    let _ = app.emit_to(CALL_WINDOW, "trix://call-docked", false);
    Ok(())
}

/// The call's window goes; the call moves back into the app, still connected.
#[tauri::command]
pub async fn pop_in_call(app: AppHandle) -> CmdResult<()> {
    let webview = app.get_webview(CALL_WINDOW).ok_or("no call")?;
    let main = app.get_window("main").ok_or("no main window")?;
    webview.reparent(&main).map_err(|e| e.to_string())?;
    CALL_DOCK.lock().unwrap().popped = false;
    place_call_soon(&app);
    if let Some(window) = app.get_window(CALL_POPOUT) {
        let _ = window.destroy();
    }
    let _ = main.unminimize();
    let _ = main.show();
    let _ = main.set_focus();
    let _ = app.emit_to(CALL_WINDOW, "trix://call-docked", true);
    Ok(())
}

/// The call screen was minimised or restored: docked, it becomes the card in a corner (of
/// `height`; `corner` "tl", "tr", "bl" or "br") or fills the app again; in its own window, the
/// window is minimised (while you share your screen) or comes back.
#[tauri::command]
pub async fn dock_call_window(app: AppHandle, minimized: bool, height: f64, corner: Option<String>) {
    let popped = {
        let mut dock = CALL_DOCK.lock().unwrap();
        dock.mini = minimized.then_some(height);
        if let Some(corner) = corner.as_deref().filter(|c| matches!(*c, "tl" | "tr" | "bl" | "br")) {
            dock.corner = (corner.ends_with('r'), corner.starts_with('b'));
        }
        dock.popped
    };
    if !popped {
        return place_call(&app);
    }
    if let Some(window) = app.get_window(CALL_POPOUT) {
        let _ = if minimized { window.minimize() } else { window.unminimize() };
    }
}

/// The card is being dragged, (dx, dy) from its corner.
#[tauri::command]
pub async fn drag_call_card(app: AppHandle, dx: f64, dy: f64) {
    CALL_DOCK.lock().unwrap().drag = Some((dx, dy));
    place_call(&app);
}

/// The card was let go: it goes to the nearest corner, which is returned ("br", …) to be remembered.
#[tauri::command]
pub async fn drop_call_card(app: AppHandle) -> String {
    let size = app.get_window("main").and_then(|w| content_size(&w));
    let corner = {
        let mut dock = CALL_DOCK.lock().unwrap();
        if let (Some(size), Some(height)) = (size, dock.mini) {
            let at = card_origin(&dock, size, height);
            dock.corner = (at.x + MINI_WIDTH / 2.0 > size.width / 2.0, at.y + height / 2.0 > size.height / 2.0);
        }
        dock.drag = None;
        format!("{}{}", if dock.corner.1 { 'b' } else { 't' }, if dock.corner.0 { 'r' } else { 'l' })
    };
    place_call(&app);
    corner
}

/// The main window's headers, rail and message boxes moved (see CardInsets): the card keeps clear.
#[tauri::command]
pub async fn call_card_insets(app: AppHandle, insets: CardInsets) {
    let mini = {
        let mut dock = CALL_DOCK.lock().unwrap();
        dock.insets = insets;
        dock.mini.is_some() && !dock.popped
    };
    if mini {
        place_call(&app);
    }
}

#[tauri::command]
pub async fn focus_call_window(app: AppHandle) {
    let popped = CALL_DOCK.lock().unwrap().popped;
    if let Some(window) = app.get_window(if popped { CALL_POPOUT } else { "main" }) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    if !popped {
        let _ = app.emit_to(CALL_WINDOW, "trix://call-expand", ());
    }
}

/// The call ended: its webview (and window) go, and the app hears about it.
#[tauri::command]
pub async fn close_call_window(app: AppHandle) {
    let _ = app.emit_to("main", "trix://call-window", Option::<String>::None);
    if let Some(webview) = app.get_webview(CALL_WINDOW) {
        let _ = webview.close();
    }
    if let Some(window) = app.get_window(CALL_POPOUT) {
        let _ = window.destroy();
    }
    {
        let mut dock = CALL_DOCK.lock().unwrap();
        (dock.popped, dock.mini, dock.drag, dock.title) = (false, None, None, String::new());
    }
}

/// Which conversation the call is in, so the app shows it as busy / in a call.
#[tauri::command]
pub async fn call_window_state(app: AppHandle, conversation: Option<String>) {
    let _ = app.emit_to("main", "trix://call-window", conversation);
}
