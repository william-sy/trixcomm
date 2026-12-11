import type { CameraQuality, IncomingVideo } from "./videoQuality";
import type { NoiseSuppression } from "./noiseSuppression";
import type { Ringtone } from "./ringtone";
import type { PointerStyle } from "./pointer";
import type { DrawAccess } from "./drawing";
import { setClock, setLanguage, type Clock, type Key } from "./i18n";
import { applyWallpaper, type Wallpaper } from "./wallpaper";

// App settings, kept per device in localStorage until accounts sync settings.
// Notification and privacy choices are pushed to the Rust host (syncToHost).

export type ThemeChoice = "system" | "light" | "dark";
export type FontSize = "small" | "normal" | "large" | "xlarge";
/** High contrast: from the computer's setting (macOS "Increase contrast"), or always on or off. */
export type Contrast = "system" | "normal" | "high";
/** Less motion: from the computer's setting, or always (no animations or transitions). */
export type Motion = "system" | "reduced";

export type NotifyLevel = "all" | "mentions" | "off";

export type EmojiStyle = "system" | "twemoji" | "openmoji" | "noto";
export const EMOJI_STYLES: readonly EmojiStyle[] = ["system", "twemoji", "openmoji", "noto"];

/** The search box's groups, and the accounts it leaves out. */
export interface QuickSearchPrefs { chats: boolean; people: boolean; messages: boolean; files: boolean; skip: string[] }

export interface NotifyPrefs {
  chats: NotifyLevel;
  channels: NotifyLevel;
  calls: boolean;
  /** Calls started silently ring all the same. */
  silentCalls: boolean;
  keywords: string[];
}

/** "none", "default" (OS sound) or a macOS system sound name. */
export interface Sounds {
  message: string;
  mention: string;
  call: string;
}

/** A USB desk phone for calls (Settings → External devices): the Yealink MP45. */
export interface PhoneSettings {
  /** Used for calls when it's plugged in. */
  enabled: boolean;
  /** Its screen: brightness in use and dimmed (%), and seconds without use before it dims / goes off (0 = never). */
  level: number;
  dimLevel: number;
  dimAfter: number;
  offAfter: number;
  /** "trixcomm" (the app's ringtone, put on the phone) or one of the phone's own ("Ring1.wav" …). */
  ringtone: string;
  /** 0–15. */
  ringVolume: number;
  /** The Teams key: Trixcomm to the front and/or the phone's own Contacts. */
  teamsKey: "both" | "pc" | "contacts";
  /** The light show while ringing (phone.ts PHONE_LIGHTS); "custom" plays `ringPattern`. */
  ringLights: string;
  ringPattern: string;
  /** Your contacts and 1:1 chats in the phone's Contacts. */
  contacts: boolean;
  /** Talk group conversations too (calling one joins its call). */
  rooms: boolean;
  /** Chats you put on the phone yourself (chat ⋯ → Add to desk phone): always on it. The name is
   * for the list in Settings; the phone gets the chat's current one. */
  picked: { id: string; name: string }[];
  /** Only the picked chats on the phone, not your contacts and recent chats too. */
  onlyPicked: boolean;
  /** Only this account's people (and rooms) on the phone; null: every account. */
  bookAccount: string | null;
  /** A number called on the phone that isn't in its Contacts: looked up in this account (null: the first Nextcloud). */
  dialAccount: string | null;
  /** …or in this one, when the number starts with its prefix (taken off). */
  dialPrefixes: { prefix: string; account: string }[];
}

export const isMac = navigator.userAgent.includes("Mac");
/** Sounds that ship with macOS (/System/Library/Sounds). */
export const macSounds = ["Basso", "Blow", "Bottle", "Frog", "Funk", "Glass", "Hero", "Morse", "Ping", "Pop", "Purr", "Sosumi", "Submarine", "Tink"];

export interface Settings {
  theme: ThemeChoice;
  contrast: Contrast;
  motion: Motion;
  /** null = the theme's default accent. */
  accent: string | null;
  fontSize: FontSize;
  /** "system" or a language code from i18n.languages. */
  language: string;
  clock: Clock;
  notify: NotifyPrefs;
  sounds: Sounds;
  /** Let others see when you've read their messages / are typing. */
  shareReceipts: boolean;
  shareTyping: boolean;
  /** Closing the window keeps Trixcomm running in the tray. */
  closeToTray: boolean;
  spellCheck: boolean;
  /** Minutes without input before "available" shows as away; 0 = never. */
  awayAfter: number;
  /** Busy ("In a meeting") while a meeting in your Nextcloud calendar runs (Matrix accounts). */
  meetingStatus: boolean;
  /** ntfy add-on: notifications also to an ntfy topic (your phone), e.g. while you're away. */
  ntfy: { enabled: boolean; server: string; topic: string; when: "away" | "always"; includeText: boolean };
  /** Previews under messages with a link, fetched by the app itself. */
  linkPreviews: boolean;
  /** Ask GitHub Releases for a newer version at start and every few hours. */
  autoUpdate: boolean;
  /** Do not disturb until this time (ms; DND_FOREVER: until switched off), or off. */
  dndUntil: number | null;
  /** Changed keyboard shortcuts (id -> combo); missing ids use the defaults. */
  shortcuts: Record<string, string>;
  /** Your own colour per account (org id -> colour) for the org switcher and badges. */
  orgColors: Record<string, string>;
  /** Chosen devices (MediaDeviceInfo.deviceId); null = the system default. */
  micId: string | null;
  speakerId: string | null;
  cameraId: string | null;
  /** Camera background in calls: "none", "blur", "blur-strong", "preset:<id>" or "custom". */
  cameraEffect: string;
  /** How sharp the camera is sent in calls; "auto" as Talk's web app does it (videoQuality.ts). */
  cameraQuality: CameraQuality;
  /** Other people's video in Talk calls (through the video server). */
  incomingVideo: IncomingVideo;
  /** Our camera in three sizes to the video server (Talk), so each viewer gets the one that fits. */
  sendSimulcast: boolean;
  /** Background noise taken out of your microphone in calls (noiseSuppression.ts). */
  noiseSuppression: NoiseSuppression;
  /** Microphone boost in calls, percent (100 = unchanged; noiseSuppression.ts). */
  micGain: number;
  /** Your voice evened out to the same loudness in calls (noiseSuppression.ts). */
  micLevel: boolean;
  /** Other people's voices evened out in Talk calls (incomingLevel.ts). */
  levelIncoming: boolean;
  /** Their names, to find the same device again if its id changes. */
  deviceLabels: Record<string, string>;
  /** Enter sends (Shift+Enter = new line); off: Enter = new line, ⌘/Ctrl+Enter sends. */
  enterSends: boolean;
  density: "comfortable" | "compact";
  /** Ringtone for incoming calls and meeting reminders; "custom" = your own file (its name). */
  ringtone: Ringtone;
  /** The big pointer while sharing a whole screen (pointer.ts), and its size 1–4. */
  sharePointer: PointerStyle;
  sharePointerSize: number;
  /** Who may draw on your shared screen (others with Trixcomm; drawing.ts). */
  othersDraw: DrawAccess;
  /** What the search box searches (QuickSearch.tsx). */
  quickSearch: QuickSearchPrefs;
  /** A soft "tu-du" when someone joins or leaves a call (ringtone.ts playCallCue). */
  callCues: boolean;
  ringtoneName: string | null;
  /** The meeting reminder's sound (any ringtone; a short chime by default). */
  reminderSound: Ringtone;
  /** Minutes before a meeting its reminder comes; 0 = no reminders. */
  reminderMinutes: number;
  /** Meeting reminders pop up on top of other windows, or inside Trixcomm only. */
  meetingReminder: "window" | "app";
  /** Size of messages that are only emoji (or custom emoji). */
  emojiSize: "small" | "medium" | "large";
  /** How emoji look: the computer's own, Twemoji or OpenMoji (colour), or Noto Emoji (outline). */
  emojiStyle: EmojiStyle;
  /** Your skin tone for emoji that have one (skinTone.ts): 0 the default yellow, 1–5 light to dark. */
  skinTone: number;
  /** Own colours over the theme (CSS variable -> colour), e.g. "--bg-main". */
  colors: Record<string, string>;
  /** Behind the messages: a pattern, your own picture, or nothing (the background colour). */
  wallpaper: Wallpaper | null;
  /** When your own picture was saved (it's in the app's data folder): a new one is read again. */
  wallpaperPicture: number | null;
  /** Your picture filling the space (cropped), or repeated. */
  wallpaperFit: "fill" | "tile";
  /** How much of the theme's colour lies over your picture, 0–90 (%), so messages stay readable. */
  wallpaperFade: number;
  phone: PhoneSettings;
}

export const accents: { name: Key; color: string }[] = [
  { name: "accent.indigo", color: "#5b5fc7" },
  { name: "accent.blue", color: "#2b6cdf" },
  { name: "accent.teal", color: "#0e8a7e" },
  { name: "accent.green", color: "#3c8a2e" },
  { name: "accent.orange", color: "#d4661b" },
  { name: "accent.pink", color: "#c2185b" },
  { name: "accent.red", color: "#c4314b" },
  { name: "accent.graphite", color: "#5f6b7a" },
];

// The app's first name: kept, so settings carry over (index.html reads it too).
const KEY = "ms_trix.settings";
const defaults: Settings = {
  theme: "system",
  contrast: "system",
  motion: "system",
  accent: null,
  fontSize: "normal",
  language: "system",
  clock: "system",
  notify: { chats: "all", channels: "mentions", calls: true, silentCalls: false, keywords: [] },
  sounds: { message: "default", mention: "default", call: "default" },
  shareReceipts: true,
  shareTyping: true,
  closeToTray: false,
  spellCheck: true,
  awayAfter: 5,
  meetingStatus: true,
  dndUntil: null,
  linkPreviews: true,
  autoUpdate: true,
  ntfy: { enabled: false, server: "https://ntfy.sh", topic: "", when: "away", includeText: false },
  shortcuts: {},
  orgColors: {},
  micId: null,
  speakerId: null,
  cameraId: null,
  cameraEffect: "none",
  cameraQuality: "auto",
  incomingVideo: "auto",
  sendSimulcast: true,
  noiseSuppression: "off",
  micGain: 100,
  micLevel: true,
  levelIncoming: true,
  deviceLabels: {},
  enterSends: true,
  density: "comfortable",
  meetingReminder: "window",
  reminderMinutes: 5,
  ringtone: "tide",
  sharePointer: "off",
  sharePointerSize: 2,
  othersDraw: "ask",
  quickSearch: { chats: true, people: true, messages: true, files: true, skip: [] },
  callCues: true,
  reminderSound: "chime",
  ringtoneName: null,
  emojiSize: "medium",
  emojiStyle: "system",
  skinTone: 0,
  colors: {},
  wallpaper: null,
  wallpaperPicture: null,
  wallpaperFit: "fill",
  wallpaperFade: 40,
  phone: { enabled: false, level: 30, dimLevel: 5, dimAfter: 30, offAfter: 60, ringtone: "trixcomm", ringVolume: 8, teamsKey: "both", ringLights: "blink", ringPattern: "S:120,H:120,M:120,T:120,-:300", contacts: true, rooms: false, picked: [], onlyPicked: false, bookAccount: null, dialAccount: null, dialPrefixes: [] },
};

let current: Settings = defaults;
/** The settings in effect, for code outside React (e.g. typing notices). */
export const currentSettings = () => current;

export function loadSettings(): Settings {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return { ...defaults, ...stored, notify: { ...defaults.notify, ...stored.notify }, sounds: { ...defaults.sounds, ...stored.sounds }, shortcuts: { ...stored.shortcuts }, orgColors: { ...stored.orgColors }, deviceLabels: { ...stored.deviceLabels }, colors: { ...stored.colors }, ntfy: { ...defaults.ntfy, ...stored.ntfy }, phone: { ...defaults.phone, ...stored.phone }, quickSearch: { ...defaults.quickSearch, ...stored.quickSearch } };
  } catch {
    return defaults;
  }
}

export function saveSettings(s: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode: settings just won't persist */
  }
}

const listeners = new Set<(s: Settings) => void>();

/**
 * Changes settings from outside the Settings dialog (e.g. a call's background); the app's copy
 * follows. Onto the stored settings, not this page's copy: another page may have changed others.
 */
export function updateSettings(patch: Partial<Settings>) {
  const next = { ...loadSettings(), ...patch };
  saveSettings(next);
  applySettings(next);
  listeners.forEach((l) => l(next));
}

// Settings changed by another page of the app (a call's own webview: its devices, background):
// this page follows, so it won't later save its older copy over them.
window.addEventListener("storage", (e) => {
  if (e.key !== KEY) return;
  const next = loadSettings();
  applySettings(next);
  listeners.forEach((l) => l(next));
});

/**
 * The Settings dialog saved a change (App's setSettings): the parts of the app that follow a setting
 * (the skin tone, the search's groups, …) hear of it too, not only of changes made elsewhere.
 */
export function settingsChanged(next: Settings) {
  listeners.forEach((l) => l(next));
}

export function onSettingsChanged(listener: (s: Settings) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Theme colours that can be overridden in Settings. */
export const customColors = ["--bg-main", "--bg-list", "--bg-rail", "--bg-bubble", "--bg-bubble-mine"] as const;

const dark = window.matchMedia("(prefers-color-scheme: dark)");
const moreContrast = window.matchMedia("(prefers-contrast: more)");
const fontSizes: Record<FontSize, string> = { small: "13px", normal: "14px", large: "15.5px", xlarge: "17px" };

/** Applies settings to the document; "system" follows the OS live. */
export function applySettings(s: Settings) {
  current = s;
  const root = document.documentElement;
  const resolve = () => root.setAttribute("data-theme", s.theme === "system" ? (dark.matches ? "dark" : "light") : s.theme);
  resolve();
  dark.onchange = s.theme === "system" ? resolve : null;
  // High contrast brings its own colours: a chosen accent and own colours wait until it's off.
  const high = () => (s.contrast ?? "system") === "high" || ((s.contrast ?? "system") === "system" && moreContrast.matches);
  const own = () => {
    if (high()) root.setAttribute("data-contrast", "high");
    else root.removeAttribute("data-contrast");
    if (s.accent && !high()) root.style.setProperty("--accent", s.accent);
    else root.style.removeProperty("--accent");
    for (const name of customColors) {
      if (s.colors[name] && !high()) root.style.setProperty(name, s.colors[name]!);
      else root.style.removeProperty(name);
    }
    applyWallpaper(s, high());
  };
  own();
  moreContrast.onchange = (s.contrast ?? "system") === "system" ? own : null;
  // "System" is the stylesheet's prefers-reduced-motion; "reduced" turns it on regardless.
  if (s.motion === "reduced") root.setAttribute("data-motion", "reduced");
  else root.removeAttribute("data-motion");
  root.style.setProperty("--font-size", fontSizes[s.fontSize]);
  root.setAttribute("data-density", s.density);
  root.style.setProperty("--jumbo-size", { small: "28px", medium: "40px", large: "64px" }[s.emojiSize]);
  // An attribute, not a font variable: WebKit didn't redraw text when only a variable in the body's
  // font changed (the new style showed after a restart).
  // Switched once the style's font is there: WebKit drew the computer's emoji while it loaded and
  // didn't redraw when it arrived (the style showed after a restart).
  const style = EMOJI_STYLES.includes(s.emojiStyle) ? s.emojiStyle : "system";
  const family = style === "twemoji" ? '"Trix Twemoji"' : style === "openmoji" ? '"Trix OpenMoji"' : style === "noto" ? '"Trix Noto Emoji"' : null;
  const show = () => {
    if (current.emojiStyle !== s.emojiStyle) return; // chosen again meanwhile
    root.setAttribute("data-emoji", style);
    // A reflow, so text already on screen is drawn again in the new font.
    void document.body?.offsetHeight;
  };
  if (!family || !document.fonts) show();
  else void document.fonts.load(`16px ${family}`, "😀👍🎉❤️").then(show, show);
  setLanguage(s.language);
  setClock(s.clock);
}
