//! A USB desk phone for Trixcomm's calls: the Yealink MP45 (Settings → External devices), driven
//! with the `yealink-mp45` crate instead of Microsoft Teams.
//!
//! One thread looks for the phone (every few seconds while it's switched on in Settings: plug it in
//! any time), and once it's there handles the calls: the screen and ringing it shows, and what you
//! do on it (handset, buttons, keypad), which goes to the app as `trix://phone` events. A second
//! thread does the slow work over the phone's management channel (settings, the phone book and its
//! photos, installing its own screens), so a call never waits for an upload.
//!
//! The pages tell it about calls with `phone_call` (incoming / outgoing / active / ended) and
//! `phone_mute`; the Matrix calls in the app window, a Talk call in its own webview. Calls placed
//! on the phone itself come in as a `dial` event: the host must acknowledge those at once (or the
//! phone's line stays busy), so it does, and ends the call again when the app doesn't take it up.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use yealink_mp45::{self as mp45, CallState, Event, Field, Mp45, Rc8, RingLights, UiMode};

/// What the settings page shows about the phone.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneStatus {
    /// Switched on in Settings: looked for, and used when it's there.
    enabled: bool,
    connected: bool,
    /// Trixcomm's own screens on the phone (callui); None until asked.
    callui: Option<Callui>,
    /// Something slow going on (installing, restarting), for the page to say.
    busy: Option<String>,
    /// The last thing that went wrong with it.
    error: Option<String>,
    /// How many people the phone book on the phone has (once put on it this run).
    contacts: Option<usize>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Callui {
    installed: bool,
    /// The phone starts Yealink's own screens next time (callui stays installed).
    stock_next: bool,
    running: bool,
}

/// The phone's own settings (Settings → External devices), kept on the phone.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PhoneSettings {
    /// Backlight when in use and dimmed, 1–100 / 0–100.
    level: u8,
    dim_level: u8,
    /// Seconds without use before the screen dims / goes off; 0 = never.
    dim_after: u32,
    off_after: u32,
    /// A ringtone of the phone's own ("Ring1.wav" … "Ring5.wav") or "trixcomm.wav" (uploaded).
    ringtone: String,
    ring_volume: u8,
    /// What the Teams key does: "both", "pc" or "contacts".
    teams_key: String,
    /// The light show while ringing: "blink", "chase", "bounce", "sparkle", "alternate", "off" or
    /// "custom" (then `ring_pattern`, e.g. "S:120,H:120,-:300").
    #[serde(default)]
    ring_lights: String,
    #[serde(default)]
    ring_pattern: String,
}

/// Someone in the phone's phone book.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneContact {
    name: String,
    number: String,
    /// Their picture: the account and its media id (as the app's pictures).
    photo: Option<PhotoRef>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PhotoRef {
    account: String,
    media: String,
}

/// Something done on the phone, for the app.
#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum PhoneEvent {
    /// Picked up a ringing call (handset, Speaker key or the screen's button). `call`: the key
    /// the app gave that call in `phone_call`, so only that call reacts (several can be going).
    Answer { call: Option<String> },
    /// Hung up, or declined a ringing call.
    Hangup { call: Option<String> },
    /// The Mute key: the phone shows `muted` now.
    Mute { call: Option<String>, muted: bool },
    /// A key pressed during a call (DTMF).
    Key { call: Option<String>, key: String },
    /// A number called on the phone. The phone shows "Calling…": answer with `phone_call`
    /// "outgoing" (with the name), "active" or "ended".
    Dial { number: String },
}

enum Cmd {
    Enable(bool),
    /// Is a phone plugged in? Asked on the phone's thread: see `phone_scan`.
    Scan(Sender<bool>),
    Settings(PhoneSettings),
    Contacts(Vec<PhoneContact>),
    Ringtone(Vec<u8>),
    Call { key: String, state: String, name: String, number: String },
    Mute { key: String, muted: bool },
    /// Slow work over the management channel, answered on the sender.
    Job(Job, Sender<Result<String, String>>),
}

type Job = Box<dyn FnOnce(&Rc8, &AppHandle) -> Result<String, String> + Send>;

struct Service {
    tx: Sender<Cmd>,
    status: Arc<Mutex<PhoneStatus>>,
}

static SERVICE: OnceLock<Service> = OnceLock::new();

/// The phone's thread, started the first time the app mentions the phone (so a computer without
/// one never touches USB devices for it).
fn service(app: &AppHandle) -> &'static Service {
    SERVICE.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        let status = Arc::new(Mutex::new(PhoneStatus::default()));
        let (app, shared) = (app.clone(), status.clone());
        thread::Builder::new()
            .name("mp45".into())
            .spawn(move || Worker::new(app, shared).run(rx))
            .expect("phone thread");
        Service { tx, status }
    })
}

fn send(app: &AppHandle, cmd: Cmd) {
    let _ = service(app).tx.send(cmd);
}

fn status_of(app: &AppHandle) -> PhoneStatus {
    service(app).status.lock().unwrap().clone()
}

fn set_status(app: &AppHandle, shared: &Mutex<PhoneStatus>, change: impl FnOnce(&mut PhoneStatus)) {
    let now = {
        let mut s = shared.lock().unwrap();
        change(&mut s);
        s.clone()
    };
    let _ = app.emit("trix://phone-status", now);
}

fn emit(app: &AppHandle, event: PhoneEvent) {
    let _ = app.emit("trix://phone", event);
}

// ---- Commands ----

/// Switches the phone on or off in Trixcomm, with its settings (at start and when they change).
#[tauri::command]
pub fn phone_configure(app: AppHandle, enabled: bool, settings: PhoneSettings) -> PhoneStatus {
    send(&app, Cmd::Settings(settings));
    send(&app, Cmd::Enable(enabled));
    status_of(&app)
}

#[tauri::command]
pub fn phone_status(app: AppHandle) -> PhoneStatus {
    status_of(&app)
}

/// Is an MP45 plugged in? (Also while it's switched off in Trixcomm; connects at once if it's on.)
///
/// Looked up on the phone's own thread, never here: on macOS hidapi ties its device watching to
/// the run loop of the first thread that uses it, and a pool thread that has ended since crashed
/// the app when the phone was plugged in again.
#[tauri::command]
pub async fn phone_scan(app: AppHandle) -> Result<bool, String> {
    let (tx, rx) = mpsc::channel();
    send(&app, Cmd::Scan(tx));
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(10)).map_err(|_| "no answer from the phone's thread".to_owned()))
        .await
        .map_err(|e| e.to_string())?
}

/// A call's state for the phone: "incoming" (rings, with the name and number), "outgoing",
/// "active" or "ended". `key` tells the calls apart (a Matrix call, a Talk conversation, "dial"
/// for the number called on the phone): the phone shows one of them, a call in progress before
/// one that rings, and its events name the call they're for.
#[tauri::command]
pub fn phone_call(app: AppHandle, key: String, state: String, name: Option<String>, number: Option<String>) {
    send(&app, Cmd::Call { key, state, name: name.unwrap_or_default(), number: number.unwrap_or_default() });
}

#[tauri::command]
pub fn phone_mute(app: AppHandle, key: String, muted: bool) {
    send(&app, Cmd::Mute { key, muted });
}

/// The phone book for the phone; only what changed goes onto it.
#[tauri::command]
pub fn phone_contacts(app: AppHandle, contacts: Vec<PhoneContact>) {
    send(&app, Cmd::Contacts(contacts));
}

/// Trixcomm's ringtone for the phone (WAV, PCM 16 kHz 16-bit mono, base64), as "trixcomm.wav".
#[tauri::command]
pub fn phone_ringtone(app: AppHandle, wav: String) -> Result<(), String> {
    use base64::Engine;
    let wav = base64::engine::general_purpose::STANDARD.decode(wav).map_err(|e| e.to_string())?;
    mp45::callui::check_ringtone_wav(&wav).map_err(|e| e.to_string())?;
    send(&app, Cmd::Ringtone(wav));
    Ok(())
}

async fn job(app: &AppHandle, work: impl FnOnce(&Rc8, &AppHandle) -> Result<String, String> + Send + 'static) -> Result<String, String> {
    let (tx, rx) = mpsc::channel();
    send(app, Cmd::Job(Box::new(work), tx));
    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or_else(|_| Err("the phone is gone".into())))
        .await
        .map_err(|e| e.to_string())?
}

/// Puts Trixcomm's own screens on the phone (or updates them) and restarts it (about a minute
/// and a half without the phone).
#[tauri::command]
pub async fn phone_install_ui(app: AppHandle) -> Result<(), String> {
    let dist = callui_dist(&app).ok_or("the phone's screens aren't included in this build")?;
    job(&app, move |rc8, app| {
        busy(app, Some("installing"));
        let done = rc8.install_callui(&dist, UiMode::Callui).and_then(|_| rc8.reboot());
        busy(app, done.is_ok().then_some("restarting"));
        done.map(|_| String::new()).map_err(|e| e.to_string())
    })
    .await
    .map(|_| ())
}

/// Which screens the phone starts with: Trixcomm's (`stock` false) or Yealink's own. Restarts it.
#[tauri::command]
pub async fn phone_ui_mode(app: AppHandle, stock: bool) -> Result<(), String> {
    job(&app, move |rc8, app| {
        let done = rc8.set_ui_mode(if stock { UiMode::Stock } else { UiMode::Callui }).and_then(|_| rc8.reboot());
        busy(app, done.is_ok().then_some("restarting"));
        done.map(|_| String::new()).map_err(|e| e.to_string())
    })
    .await
    .map(|_| ())
}

/// Plays the light show on the phone for a few seconds (only while it isn't in a call).
#[tauri::command]
pub async fn phone_demo_lights(app: AppHandle) -> Result<(), String> {
    job(&app, |rc8, _| rc8.demo_ring_lights().map(|_| String::new()).map_err(|e| e.to_string())).await.map(|_| ())
}

/// Is this a light pattern the phone takes ("custom" in Settings)?
#[tauri::command]
pub fn phone_check_lights(pattern: String) -> Result<(), String> {
    mp45::callui::check_ring_pattern(&pattern).map_err(|e| e.to_string())
}

/// The setting as the crate's choice; an unknown name or a bad pattern: the standard blink.
fn ring_lights(name: &str, pattern: &str) -> RingLights {
    match name {
        "chase" => RingLights::Chase,
        "bounce" => RingLights::Bounce,
        "sparkle" => RingLights::Sparkle,
        "alternate" => RingLights::Alternate,
        "off" => RingLights::Off,
        "custom" if mp45::callui::check_ring_pattern(pattern).is_ok() => RingLights::Custom(pattern.to_owned()),
        _ => RingLights::Blink,
    }
}

fn busy(app: &AppHandle, what: Option<&str>) {
    if let Some(s) = SERVICE.get() {
        set_status(app, &s.status, |st| st.busy = what.map(str::to_owned));
    }
}

/// The phone's screens (callui-dist), bundled with the app; in development from the source tree.
fn callui_dist(app: &AppHandle) -> Option<PathBuf> {
    let complete = |p: &Path| ["callui", "run.sh", "logo.png"].iter().all(|f| p.join(f).is_file());
    let bundled = app.path().resource_dir().ok().map(|d| d.join("mp45-callui"));
    let source = cfg!(debug_assertions).then(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../trixcomm-mp45/callui-dist"));
    bundled.into_iter().chain(source).find(|p| complete(p))
}

// ---- The phone's thread ----

#[derive(Clone, Copy, Debug, PartialEq)]
enum Phase {
    Idle,
    Incoming,
    /// Calling out; `until`: placed on the phone and not yet taken up by the app.
    Outgoing { until: Option<Instant> },
    Active,
}

/// How long the app gets to take up a call placed on the phone.
const DIAL_ANSWER: Duration = Duration::from_secs(10);
/// How long a call picked up on the phone may wait for the app to say it's in it.
const ANSWER_TAKEN: Duration = Duration::from_secs(30);
/// Updates for a call hung up on the phone are ignored this long (the app is ending it).
const HUNG_UP: Duration = Duration::from_secs(10);
/// The key of the call placed on the phone, until the app's own call takes over.
const DIAL_KEY: &str = "dial";
/// A number and the handset going off-hook belong together when this close.
const DIAL_PAIR: Duration = Duration::from_secs(3);
const LOOK_EVERY: Duration = Duration::from_secs(3);

struct Worker {
    app: AppHandle,
    status: Arc<Mutex<PhoneStatus>>,
    enabled: bool,
    settings: Option<PhoneSettings>,
    contacts: Option<Vec<PhoneContact>>,
    ringtone: Option<Vec<u8>>,
    /// What's on the phone already (kept in the app's data folder), so only changes are uploaded.
    synced: Arc<Mutex<Synced>>,
    /// The app's calls, oldest first.
    calls: Vec<CallEntry>,
    /// Calls hung up on the phone, and when.
    hung_up: Vec<(String, Instant)>,
}

/// A call the app has told about. `state`: "incoming", "outgoing", "active", or "answered"
/// (picked up on the phone; the app hasn't confirmed yet, see [`ANSWER_TAKEN`]).
#[derive(Clone, Debug)]
struct CallEntry {
    key: String,
    state: String,
    name: String,
    number: String,
    since: Instant,
}

impl CallEntry {
    /// Under way (not just ringing).
    fn live(&self) -> bool {
        self.state != "incoming"
    }
}

#[cfg(test)]
impl CallEntry {
    fn new(key: &str, state: &str) -> Self {
        Self { key: key.into(), state: state.into(), name: String::new(), number: String::new(), since: Instant::now() }
    }
}

struct Conn {
    _phone: Mp45,
    tel: mp45::Telephony,
    ui: mp45::Display,
    events: mp45::EventListener,
    mgmt: Sender<Box<dyn FnOnce(&Rc8) + Send>>,
    phase: Phase,
    /// The call on the phone's screen, and the state it was shown in.
    shown: Option<String>,
    shown_state: String,
    dialed: Option<(String, Instant)>,
    off_hook: Option<Instant>,
}

impl Worker {
    fn new(app: AppHandle, status: Arc<Mutex<PhoneStatus>>) -> Self {
        let synced = Arc::new(Mutex::new(Synced::load(&app)));
        Self { app, status, enabled: false, settings: None, contacts: None, ringtone: None, synced, calls: Vec::new(), hung_up: Vec::new() }
    }

    fn set(&self, change: impl FnOnce(&mut PhoneStatus)) {
        set_status(&self.app, &self.status, change);
    }

    fn run(mut self, rx: Receiver<Cmd>) {
        // Looked for every few seconds while switched on, and at once after a command (switched
        // on, "Scan"); everything waiting is handled first (settings come with "switch on").
        loop {
            let wait = if self.enabled { LOOK_EVERY } else { Duration::from_secs(3600) };
            match rx.recv_timeout(wait) {
                Ok(cmd) => self.idle_cmd(cmd),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            while let Ok(cmd) = rx.try_recv() {
                self.idle_cmd(cmd);
            }
            if !self.enabled {
                continue;
            }
            match self.connect() {
                Ok(Some(conn)) => {
                    log::info!("MP45 connected");
                    self.set(|s| { s.connected = true; s.error = None; s.busy = None; });
                    let gone = self.connected(conn, &rx);
                    log::info!("MP45 disconnected");
                    // Restarting after an install: the phone comes back with its new screens.
                    self.set(|s| { s.connected = false; s.callui = None; });
                    if gone {
                        return;
                    }
                }
                // Not there (any more): an earlier problem with it doesn't count now.
                Ok(None) => {
                    if self.status.lock().unwrap().error.is_some() {
                        self.set(|s| s.error = None);
                    }
                }
                Err(e) => {
                    let e = friendly(&e);
                    if self.status.lock().unwrap().error.as_deref() != Some(&e) {
                        log::warn!("MP45: {e}");
                        self.set(|s| s.error = Some(e));
                    }
                }
            }
        }
    }

    /// A command while there's no phone.
    fn idle_cmd(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Enable(on) => {
                if on != self.enabled {
                    self.enabled = on;
                    self.set(|s| { s.enabled = on; s.error = None; });
                }
            }
            Cmd::Settings(s) => self.settings = Some(s),
            Cmd::Contacts(c) => self.contacts = Some(c),
            Cmd::Ringtone(w) => self.ringtone = Some(w),
            Cmd::Job(_, reply) => {
                let _ = reply.send(Err("the phone isn't connected".into()));
            }
            Cmd::Scan(reply) => {
                let _ = reply.send(Mp45::new().is_ok_and(|p| p.is_connected()));
            }
            Cmd::Call { key, state, name, number } => self.track(key, state, name, number),
            Cmd::Mute { .. } => {}
        }
    }

    fn connect(&self) -> mp45::Result<Option<Conn>> {
        let phone = Mp45::new()?;
        if !phone.is_connected() {
            return Ok(None);
        }
        // macOS opens HID devices exclusively by default; the phone's telephony collection is
        // opened twice (writing the call state, reading its buttons).
        #[cfg(target_os = "macos")]
        phone.api().set_open_exclusive(false);
        let tel = phone.open_telephony()?;
        let events = phone.listen()?;
        let ui = phone.open_display()?;
        let rc8 = phone.open_management()?;
        let (mgmt, jobs) = mpsc::channel::<Box<dyn FnOnce(&Rc8) + Send>>();
        thread::Builder::new()
            .name("mp45-mgmt".into())
            .spawn(move || {
                for work in jobs {
                    work(&rc8);
                }
            })
            .map_err(mp45::Error::Io)?;
        let conn = Conn { _phone: phone, tel, ui, events, mgmt, phase: Phase::Idle, shown: None, shown_state: String::new(), dialed: None, off_hook: None };
        // It has no clock battery: the time on every connect. Then what it should show and do.
        let app = self.app.clone();
        let status = self.status.clone();
        let _ = conn.mgmt.send(Box::new(move |rc8| {
            if let Err(e) = rc8.set_clock(None) {
                log::warn!("MP45 clock: {e}");
            }
            refresh_callui(rc8, &app, &status);
        }));
        if let Some(s) = self.settings.clone() {
            self.push_settings(&conn, s);
        }
        if let Some(w) = self.ringtone.clone() {
            self.push_ringtone(&conn, w);
        }
        if let Some(c) = self.contacts.clone() {
            self.push_contacts(&conn, c);
        }
        Ok(Some(conn))
    }

    /// Handles the phone until it's gone; true when the app is closing.
    fn connected(&mut self, mut conn: Conn, rx: &Receiver<Cmd>) -> bool {
        // Plugged in during a call: it shows it.
        self.reconcile(&mut conn);
        loop {
            match conn.events.recv_timeout(Duration::from_millis(40)) {
                Ok(Some(ev)) => self.on_event(&mut conn, ev),
                Ok(None) => {}
                // Every reader stopped: unplugged (or restarting).
                Err(_) => return false,
            }
            loop {
                match rx.try_recv() {
                    Ok(cmd) => self.on_cmd(&mut conn, cmd),
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => return true,
                }
                if !self.enabled {
                    // Switched off: the phone goes back to idle and is let go.
                    end_call(&mut conn);
                    return false;
                }
            }
            if let Phase::Outgoing { until: Some(t) } = conn.phase {
                if Instant::now() > t {
                    log::info!("MP45: the app didn't take up the call placed on the phone");
                    self.calls.retain(|c| c.key != DIAL_KEY);
                    emit(&self.app, PhoneEvent::Hangup { call: Some(DIAL_KEY.into()) });
                    self.reconcile(&mut conn);
                }
            }
            // Picked up on the phone, and the app never joined.
            let before = self.calls.len();
            self.calls.retain(|c| c.state != "answered" || c.since.elapsed() < ANSWER_TAKEN);
            if self.calls.len() != before {
                log::info!("MP45: the app didn't take up the call answered on the phone");
                self.reconcile(&mut conn);
            }
            if conn.dialed.as_ref().is_some_and(|(_, at)| at.elapsed() > DIAL_PAIR) {
                conn.dialed = None;
            }
        }
    }

    fn on_event(&mut self, conn: &mut Conn, ev: Event) {
        // Not the keys pressed in a call: they can be a PIN.
        if !matches!(ev, Event::Report(_) | Event::Volume(_) | Event::Key(_)) {
            log::info!("MP45 event {ev:?} ({:?})", conn.phase);
        }
        let report = |r: mp45::Result<()>| if let Err(e) = r { log::warn!("MP45: {e}") };
        let call = conn.shown.clone();
        match ev {
            Event::HookChanged(true) => match conn.phase {
                Phase::Incoming => {
                    report(conn.tel.answer());
                    report(conn.ui.set_call_state(CallState::Active));
                    conn.phase = Phase::Active;
                    if let Some(c) = self.calls.iter_mut().find(|c| Some(&c.key) == call.as_ref()) {
                        c.state = "answered".into();
                        c.since = Instant::now();
                        conn.shown_state = c.state.clone();
                    }
                    emit(&self.app, PhoneEvent::Answer { call });
                }
                Phase::Idle => {
                    conn.off_hook = Some(Instant::now());
                    self.dial(conn);
                }
                _ => {}
            },
            Event::HookChanged(false) => {
                conn.off_hook = None;
                if conn.phase != Phase::Idle {
                    // Only the call on the screen ends; another one shows next (or rings).
                    conn.shown = None;
                    end_call(conn);
                    if let Some(key) = &call {
                        self.calls.retain(|c| &c.key != key);
                        self.hung_up.push((key.clone(), Instant::now()));
                    }
                    emit(&self.app, PhoneEvent::Hangup { call });
                    self.reconcile(conn);
                }
            }
            Event::NumberDialed(number) if conn.phase == Phase::Idle => {
                conn.dialed = Some((number, Instant::now()));
                self.dial(conn);
            }
            Event::MuteButton if conn.phase == Phase::Active => {
                report(conn.tel.toggle_mute());
                emit(&self.app, PhoneEvent::Mute { call, muted: conn.tel.is_muted() });
            }
            Event::Key(c) if conn.phase == Phase::Active => emit(&self.app, PhoneEvent::Key { call, key: c.to_string() }),
            // Trixcomm to the front (unless the key only opens the phone's own Contacts).
            Event::TeamsButton(true) => crate::show_main(&self.app),
            _ => {}
        }
    }

    /// A number called on the phone: acknowledged at once (the phone shows "Calling…"), and the
    /// app asked to place it.
    fn dial(&mut self, conn: &mut Conn) {
        let recent = |t: &Option<Instant>| t.is_some_and(|t| t.elapsed() < DIAL_PAIR);
        if conn.phase != Phase::Idle || !recent(&conn.off_hook) || !recent(&conn.dialed.as_ref().map(|d| d.1)) {
            return;
        }
        let (number, _) = conn.dialed.take().unwrap();
        conn.off_hook = None;
        if let Err(e) = conn.tel.answer().and_then(|_| conn.ui.set_call_state(CallState::Outgoing)) {
            log::warn!("MP45: {e}");
        }
        conn.phase = Phase::Outgoing { until: Some(Instant::now() + DIAL_ANSWER) };
        self.calls.retain(|c| c.key != DIAL_KEY);
        self.calls.push(CallEntry { key: DIAL_KEY.into(), state: "dialing".into(), name: String::new(), number: number.clone(), since: Instant::now() });
        conn.shown = Some(DIAL_KEY.into());
        conn.shown_state = "dialing".into();
        emit(&self.app, PhoneEvent::Dial { number });
    }

    /// The app says how a call is going (its calls are kept while no phone is connected too).
    fn track(&mut self, key: String, state: String, name: String, number: String) {
        log::info!("MP45 call {key} {state}");
        self.hung_up.retain(|(_, at)| at.elapsed() < HUNG_UP);
        if self.hung_up.iter().any(|(k, _)| *k == key) && state != "ended" {
            return;
        }
        // The number called on the phone was hung up before the app's call for it came: that
        // call is hung up too.
        let new = !self.calls.iter().any(|c| c.key == key);
        if new && state == "outgoing" {
            if let Some(i) = self.hung_up.iter().position(|(k, at)| k == DIAL_KEY && at.elapsed() < DIAL_PAIR) {
                self.hung_up[i].0 = key.clone();
                emit(&self.app, PhoneEvent::Hangup { call: Some(key) });
                return;
            }
        }
        track(&mut self.calls, key, state, name, number);
    }

    /// The phone shows the call that matters (see [`pick`]); idle when there's none.
    fn reconcile(&self, conn: &mut Conn) {
        let Some(t) = pick(&self.calls, conn.shown.as_deref()).cloned() else {
            conn.shown = None;
            end_call(conn);
            return;
        };
        // The app's call for the number called on the phone is the same call.
        let adopted = conn.shown.as_deref() == Some(DIAL_KEY) && t.key != DIAL_KEY && matches!(conn.phase, Phase::Outgoing { .. });
        let switched = !adopted && conn.shown.as_deref() != Some(t.key.as_str());
        if !switched && !adopted && conn.shown_state == t.state {
            return;
        }
        conn.shown = Some(t.key.clone());
        conn.shown_state = t.state.clone();
        show(conn, &t, switched);
    }

    fn on_cmd(&mut self, conn: &mut Conn, cmd: Cmd) {
        let report = |r: mp45::Result<()>| if let Err(e) = r { log::warn!("MP45: {e}") };
        match cmd {
            Cmd::Enable(on) => {
                self.enabled = on;
                self.set(|s| s.enabled = on);
            }
            Cmd::Scan(reply) => {
                let _ = reply.send(true);
            }
            Cmd::Settings(s) => {
                if self.settings.as_ref() != Some(&s) {
                    self.push_settings(conn, s.clone());
                }
                self.settings = Some(s);
            }
            Cmd::Contacts(c) => {
                self.push_contacts(conn, c.clone());
                self.contacts = Some(c);
            }
            Cmd::Ringtone(w) => {
                self.push_ringtone(conn, w.clone());
                self.ringtone = Some(w);
            }
            Cmd::Job(work, reply) => {
                let app = self.app.clone();
                let _ = conn.mgmt.send(Box::new(move |rc8| { let _ = reply.send(work(rc8, &app)); }));
            }
            Cmd::Mute { key, muted } => {
                if conn.phase == Phase::Active && conn.shown.as_deref() == Some(key.as_str()) {
                    report(conn.tel.set_muted(muted));
                }
            }
            Cmd::Call { key, state, name, number } => {
                self.track(key, state, name, number);
                self.reconcile(conn);
            }
        }
    }

    fn push_settings(&self, conn: &Conn, s: PhoneSettings) {
        let app = self.app.clone();
        let status = self.status.clone();
        let _ = conn.mgmt.send(Box::new(move |rc8| {
            let teams = match s.teams_key.as_str() { "pc" => mp45::TeamsKey::Pc, "contacts" => mp45::TeamsKey::Contacts, _ => mp45::TeamsKey::Both };
            let done = rc8.update_callui_conf(&[
                ("level", s.level.clamp(1, 100).to_string()),
                ("dim_level", s.dim_level.min(100).to_string()),
                ("dim", s.dim_after.to_string()),
                ("off", s.off_after.to_string()),
                ("ringtone", s.ringtone.clone()),
                ("ring_volume", s.ring_volume.min(15).to_string()),
                ("teams_key", teams.as_conf().to_owned()),
            ]).and_then(|_| rc8.set_ring_lights(&ring_lights(&s.ring_lights, &s.ring_pattern)));
            if let Err(e) = done {
                log::warn!("MP45 settings: {e}");
                set_status(&app, &status, |st| st.error = Some(friendly(&e)));
            }
        }));
    }

    fn push_ringtone(&self, conn: &Conn, wav: Vec<u8>) {
        let synced = self.synced.clone();
        let app = self.app.clone();
        let _ = conn.mgmt.send(Box::new(move |rc8| {
            let sum = checksum(&wav);
            if synced.lock().unwrap().ringtone == Some(sum) {
                return;
            }
            let done = rc8.run(&format!("mkdir -p {}", mp45::callui::RINGTONES_DIR), Duration::from_millis(500))
                .and_then(|_| rc8.upload(&wav, &format!("{}/trixcomm.wav", mp45::callui::RINGTONES_DIR), 0o644));
            match done {
                Ok(()) => synced.lock().unwrap().set_ringtone(&app, sum),
                Err(e) => log::warn!("MP45 ringtone: {e}"),
            }
        }));
    }

    fn push_contacts(&self, conn: &Conn, contacts: Vec<PhoneContact>) {
        let synced = self.synced.clone();
        let app = self.app.clone();
        let status = self.status.clone();
        let _ = conn.mgmt.send(Box::new(move |rc8| {
            match sync_contacts(rc8, &app, &synced, &contacts) {
                Ok(n) => set_status(&app, &status, |s| s.contacts = Some(n)),
                Err(e) => {
                    log::warn!("MP45 phone book: {e}");
                    set_status(&app, &status, |s| s.error = Some(e));
                }
            }
        }));
    }
}

/// Each call state from the app in the log, with what the phone was doing (to trace a call).
/// A call's new state, in the list of calls.
fn track(calls: &mut Vec<CallEntry>, key: String, state: String, name: String, number: String) {
    if state == "ended" {
        calls.retain(|c| c.key != key);
        return;
    }
    if !matches!(state.as_str(), "incoming" | "outgoing" | "active") {
        return;
    }
    let now = Instant::now();
    if let Some(c) = calls.iter_mut().find(|c| c.key == key) {
        c.state = state;
        c.since = now;
        if !name.is_empty() {
            c.name = name;
        }
        if !number.is_empty() {
            c.number = number;
        }
        return;
    }
    // The app's own call for the number called on the phone takes over from it.
    if state != "incoming" {
        calls.retain(|c| c.key != DIAL_KEY);
    }
    calls.push(CallEntry { key, state, name, number, since: now });
}

/// The call the phone shows: the one on its screen while that's still under way, else another
/// call under way, else one that rings.
fn pick<'a>(calls: &'a [CallEntry], shown: Option<&str>) -> Option<&'a CallEntry> {
    let shown = shown.and_then(|k| calls.iter().find(|c| c.key == k));
    shown.filter(|c| c.live())
        .or_else(|| calls.iter().find(|c| c.live()))
        .or(shown)
        .or_else(|| calls.first())
}

/// Puts a call on the phone's screen. `switched`: it showed another call before.
fn show(conn: &mut Conn, call: &CallEntry, switched: bool) {
    log::info!("MP45 shows {} {} ({:?})", call.key, call.state, conn.phase);
    let report = |r: mp45::Result<()>| if let Err(e) = r { log::warn!("MP45: {e}") };
    let name = |conn: &mut Conn| {
        if !call.name.is_empty() {
            report(conn.ui.set_text(Field::PartyName, &call.name));
        }
    };
    let ring = |conn: &mut Conn| {
        report(conn.ui.incoming_call(&call.name, &call.number));
        report(conn.tel.ring());
        conn.phase = Phase::Incoming;
    };
    match (call.state.as_str(), conn.phase) {
        ("incoming", Phase::Idle) => ring(conn),
        ("incoming", Phase::Incoming) => {
            if switched {
                report(conn.ui.incoming_call(&call.name, &call.number));
            }
        }
        // The call it showed is over; this one rings.
        ("incoming", _) => {
            end_call(conn);
            ring(conn);
        }
        // A call started in the app: "Calling…" with the name and number (callui of 2026-11-30
        // and later; older versions ignore it from idle), then the line open.
        ("outgoing", Phase::Idle | Phase::Incoming) => {
            report(conn.ui.set_call_state(CallState::Outgoing));
            name(conn);
            if !call.number.is_empty() {
                report(conn.ui.set_text(Field::Number, &call.number));
            }
            report(conn.tel.answer());
            conn.phase = Phase::Outgoing { until: None };
        }
        // Answered in the app (or plugged in during a call): the call screen.
        ("active", Phase::Idle | Phase::Incoming) => {
            report(conn.tel.answer());
            report(conn.ui.set_call_state(CallState::Active));
            name(conn);
            conn.phase = Phase::Active;
        }
        // The app took up the call placed on the phone: its name instead of the number.
        ("outgoing", Phase::Outgoing { .. }) => {
            name(conn);
            conn.phase = Phase::Outgoing { until: None };
        }
        // Calling out, the line is open already.
        ("active", Phase::Outgoing { .. }) => {
            report(conn.ui.set_call_state(CallState::Active));
            conn.phase = Phase::Active;
        }
        ("outgoing" | "active", Phase::Active) => {
            if switched {
                name(conn);
            }
        }
        _ => {}
    }
}

/// Back to idle: the line free, "Ended" for a moment, then the clock.
fn end_call(conn: &mut Conn) {
    if conn.phase == Phase::Idle {
        return;
    }
    conn.phase = Phase::Idle;
    if let Err(e) = conn.tel.end_call().and_then(|_| conn.ui.finish_call()) {
        log::warn!("MP45: {e}");
    }
}

fn refresh_callui(rc8: &Rc8, app: &AppHandle, status: &Mutex<PhoneStatus>) {
    match rc8.callui_status() {
        Ok(c) => set_status(app, status, |s| {
            s.callui = Some(Callui { installed: c.installed, stock_next: c.next_boot == UiMode::Stock, running: c.running })
        }),
        Err(e) => log::warn!("MP45 callui status: {e}"),
    }
}

/// The phone book onto the phone, and the pictures that changed. Returns how many people.
fn sync_contacts(rc8: &Rc8, app: &AppHandle, synced: &Mutex<Synced>, contacts: &[PhoneContact]) -> Result<usize, String> {
    let list: Vec<mp45::Contact> = contacts.iter().map(|c| mp45::Contact::new(c.name.clone(), c.number.clone())).collect();
    let book = mp45::callui::contacts_file(&list).map_err(|e| e.to_string())?;
    let sum = checksum(book.as_bytes());
    if synced.lock().unwrap().book != Some(sum) {
        rc8.set_contacts(&list).map_err(|e| friendly(&e))?;
        synced.lock().unwrap().set_book(app, sum);
        log::info!("MP45: phone book with {} people", list.len());
    }
    // Pictures: fetched like the app's own, square-ish thumbnails; only new or changed ones.
    let wanted: BTreeMap<String, &PhotoRef> = contacts.iter().filter_map(|c| Some((c.number.clone(), c.photo.as_ref()?))).collect();
    let had = synced.lock().unwrap().photos.clone();
    for number in had.keys().filter(|n| !wanted.contains_key(*n)) {
        if rc8.remove_contact_photo(number).is_ok() {
            synced.lock().unwrap().set_photo(app, number, None);
        }
    }
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("mp45");
    let _ = std::fs::create_dir_all(&dir);
    for (number, photo) in wanted {
        // "small": pictures from before they were made small again are replaced.
        let key = checksum(format!("small:{}/{}", photo.account, photo.media).as_bytes());
        if had.get(&number) == Some(&key) {
            continue;
        }
        let Some(jpeg) = fetch_photo(app, photo).and_then(|b| small_photo(&b)) else { continue };
        let file = dir.join("photo.jpg");
        if std::fs::write(&file, &jpeg).is_err() {
            continue;
        }
        match rc8.set_contact_photo(&number, &file) {
            Ok(()) => synced.lock().unwrap().set_photo(app, &number, Some(key)),
            Err(e) => log::warn!("MP45 photo for {number}: {e}"),
        }
    }
    Ok(list.len())
}

fn fetch_photo(app: &AppHandle, photo: &PhotoRef) -> Option<Vec<u8>> {
    let adapter = app.state::<crate::AppState>().engine.lock().unwrap().adapter(&trix_core::AccountId(photo.account.clone()))?;
    let media = photo.media.clone();
    tauri::async_runtime::block_on(async move { adapter.fetch_media(&media, Some((200, 200))).await.ok() })
}

/// A picture as the phone wants it: a 200×200 JPEG, cut square from the middle. Servers don't
/// always send the small size asked for, and a full-size picture (345 KB) made the phone restart.
fn small_photo(bytes: &[u8]) -> Option<Vec<u8>> {
    let img = image::load_from_memory(bytes).ok()?;
    let small = img.resize_to_fill(200, 200, image::imageops::FilterType::Triangle).to_rgb8();
    let mut out = std::io::Cursor::new(Vec::new());
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85).encode_image(&small).ok()?;
    Some(out.into_inner())
}

/// What's on the phone already: checksums of the phone book, ringtone and each picture.
#[derive(Default, Serialize, Deserialize)]
struct Synced {
    book: Option<u64>,
    ringtone: Option<u64>,
    photos: BTreeMap<String, u64>,
}

impl Synced {
    fn path(app: &AppHandle) -> Option<PathBuf> {
        Some(app.path().app_data_dir().ok()?.join("mp45.json"))
    }
    fn load(app: &AppHandle) -> Self {
        Self::path(app).and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }
    fn save(&self, app: &AppHandle) {
        if let (Some(p), Ok(json)) = (Self::path(app), serde_json::to_vec(self)) {
            let _ = std::fs::write(p, json);
        }
    }
    fn set_book(&mut self, app: &AppHandle, sum: u64) {
        self.book = Some(sum);
        self.save(app);
    }
    fn set_ringtone(&mut self, app: &AppHandle, sum: u64) {
        self.ringtone = Some(sum);
        self.save(app);
    }
    fn set_photo(&mut self, app: &AppHandle, number: &str, key: Option<u64>) {
        match key {
            Some(k) => self.photos.insert(number.to_owned(), k),
            None => self.photos.remove(number),
        };
        self.save(app);
    }
}

/// FNV-1a: the same on every run and Rust version (unlike the std hasher's promise).
fn checksum(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x100000001b3))
}

/// Errors in words for the settings page.
fn friendly(e: &mp45::Error) -> String {
    match e {
        mp45::Error::CollectionNotFound(_) | mp45::Error::CallUiNotFound => {
            "The phone is there but can't be used: quit Microsoft Teams and Yealink USB Connect, then unplug it and plug it in again.".into()
        }
        mp45::Error::Hid(h) => format!("USB: {h}. Is Microsoft Teams or Yealink USB Connect using the phone?"),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(calls: &mut Vec<CallEntry>, key: &str, state: &str) {
        track(calls, key.into(), state.into(), String::new(), String::new());
    }

    #[test]
    fn a_call_in_progress_stays_on_the_phone() {
        let mut calls = Vec::new();
        call(&mut calls, "matrix:a", "active");
        call(&mut calls, "talk:b", "incoming");
        assert_eq!(pick(&calls, Some("matrix:a")).unwrap().key, "matrix:a");
        // The second call declined in the app: the first one is still shown.
        call(&mut calls, "talk:b", "ended");
        assert_eq!(pick(&calls, Some("matrix:a")).unwrap().key, "matrix:a");
        // The first one over while the second rings: that rings now.
        call(&mut calls, "talk:b", "incoming");
        call(&mut calls, "matrix:a", "ended");
        assert_eq!(pick(&calls, Some("matrix:a")).unwrap().key, "talk:b");
        call(&mut calls, "talk:b", "ended");
        assert!(pick(&calls, None).is_none());
    }

    #[test]
    fn a_ringing_call_gives_way_to_one_under_way() {
        let mut calls = Vec::new();
        call(&mut calls, "talk:b", "incoming");
        call(&mut calls, "matrix:a", "outgoing");
        assert_eq!(pick(&calls, Some("talk:b")).unwrap().key, "matrix:a");
    }

    #[test]
    fn the_apps_call_takes_over_from_the_number_dialled() {
        let mut calls = vec![CallEntry::new(DIAL_KEY, "dialing")];
        call(&mut calls, DIAL_KEY, "outgoing");
        call(&mut calls, "talk:b", "incoming");
        assert_eq!(calls.len(), 2);
        call(&mut calls, "matrix:a", "outgoing");
        assert_eq!(calls.iter().map(|c| c.key.as_str()).collect::<Vec<_>>(), ["talk:b", "matrix:a"]);
    }

    #[test]
    fn checksum_is_stable() {
        assert_eq!(checksum(b""), 0xcbf29ce484222325);
        assert_eq!(checksum(b"a"), 0xaf63dc4c8601ec8c);
    }

    #[test]
    fn photos_become_small_squares() {
        let big = image::RgbImage::from_pixel(1200, 800, image::Rgb([200, 30, 30]));
        let mut png = std::io::Cursor::new(Vec::new());
        big.write_to(&mut png, image::ImageFormat::Png).unwrap();
        let jpeg = small_photo(png.get_ref()).unwrap();
        assert!(jpeg.starts_with(&[0xFF, 0xD8]));
        let back = image::load_from_memory(&jpeg).unwrap();
        assert_eq!((back.width(), back.height()), (200, 200));
        assert!(jpeg.len() < 20_000);
        assert!(small_photo(b"not a picture").is_none());
    }
}
