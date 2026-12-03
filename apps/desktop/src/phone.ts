// A USB desk phone for calls (Settings → External devices): the Yealink MP45, run by the host
// (src-tauri/src/phone.rs). The pages tell it about calls, and what's done on the phone comes back
// as events: picked up, hung up, Mute, keys during a call, a number called on the phone.
//
// Who does what: the app window handles Matrix calls, a ringing Talk call (TalkRing) and numbers
// called on the phone; a Talk call in progress lives in its own webview, which handles itself
// (usePhoneForTalkCall). Each call has a key (phoneKey): the host shows one call at a time (one in
// progress before one that rings) and its events name the call they're for.
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { backend, isLive } from "./backend";
import { currentSettings, updateSettings, type PhoneSettings, type Settings } from "./settings";
import { canPickSpeaker } from "./SpeakerPicker";
import { ringtoneWav } from "./ringtone";
import type { Calls } from "./calls";
import type { TalkCallHost, TalkCalls } from "./talkCallHost";
import { t } from "./i18n";
import type { Contact, Conversation, Org } from "./types";

export interface PhoneStatus {
  enabled: boolean;
  connected: boolean;
  /** Trixcomm's own screens on the phone; null until known. */
  callui: { installed: boolean; stockNext: boolean; running: boolean } | null;
  busy: "installing" | "restarting" | null;
  error: string | null;
  /** How many people the phone book on the phone has. */
  contacts: number | null;
}

/** `call`: the key of the call on the phone ("dial" for the number called on it). */
export type PhoneEvent =
  | { kind: "answer"; call: string | null }
  | { kind: "hangup"; call: string | null }
  | { kind: "mute"; call: string | null; muted: boolean }
  | { kind: "key"; call: string | null; key: string }
  | { kind: "dial"; number: string };

/** The phone's key for a call: a Matrix call by its id, a Talk call by its conversation. */
export const phoneKey = {
  matrix: (callId: string) => `matrix:${callId}`,
  talk: (conversation: string) => `talk:${conversation}`,
  /** The number called on the phone, until the app's call for it takes over. */
  dial: "dial",
};

type CallUpdate = "incoming" | "outgoing" | "active" | "ended";

/** Stock ringtones on the phone; "trixcomm" = the app's own ringtone, put on the phone. */
/** Light shows while ringing (callui); "custom" = your own pattern. */
export const PHONE_LIGHTS = ["blink", "chase", "bounce", "sparkle", "alternate", "off", "custom"] as const;

export const PHONE_RINGTONES = ["trixcomm", "Ring1.wav", "Ring2.wav", "Ring3.wav", "Ring4.wav", "Ring5.wav"] as const;

const on = () => isLive && currentSettings().phone.enabled;

export const phone = {
  configure: (p: PhoneSettings) =>
    invoke<PhoneStatus>("phone_configure", {
      enabled: p.enabled,
      settings: {
        level: p.level, dimLevel: p.dimLevel, dimAfter: p.dimAfter, offAfter: p.offAfter,
        ringtone: p.ringtone === "trixcomm" ? "trixcomm.wav" : p.ringtone, ringVolume: p.ringVolume, teamsKey: p.teamsKey,
        ringLights: p.ringLights, ringPattern: p.ringPattern,
      },
    }),
  status: () => invoke<PhoneStatus>("phone_status"),
  /** Is an MP45 plugged in (switched on in Trixcomm or not)? */
  scan: () => invoke<boolean>("phone_scan"),
  call: (key: string, state: CallUpdate, name?: string, number?: string) => { if (on()) void invoke("phone_call", { key, state, name: name ?? null, number: number ?? null }).catch(() => {}); },
  mute: (key: string, muted: boolean) => { if (on()) void invoke("phone_mute", { key, muted }).catch(() => {}); },
  installUi: () => invoke<void>("phone_install_ui"),
  uiMode: (stock: boolean) => invoke<void>("phone_ui_mode", { stock }),
  /** The light show on the phone for a few seconds (not during a call). */
  demoLights: () => invoke<void>("phone_demo_lights"),
  /** Rejects a pattern the phone wouldn't take, saying why. */
  checkLights: (pattern: string) => invoke<void>("phone_check_lights", { pattern }),
};

/** The phone's state for the settings page, kept up to date. */
export function usePhoneStatus(): PhoneStatus | null {
  const [status, setStatus] = useState<PhoneStatus | null>(null);
  useEffect(() => {
    if (!isLive) return;
    void phone.status().then(setStatus).catch(() => {});
    const off = listen<PhoneStatus>("trix://phone-status", (e) => setStatus(e.payload));
    return () => void off.then((f) => f());
  }, []);
  return status;
}

/** What's done on the phone; the handler may change between renders. */
export function usePhoneEvents(handler: (e: PhoneEvent) => void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    if (!isLive) return;
    const off = listen<PhoneEvent>("trix://phone", (e) => ref.current(e.payload));
    return () => void off.then((f) => f());
  }, []);
}

/** The phone's settings to the host: at start, when they change, and with the ringtone. */
export function usePhoneSetup(settings: PhoneSettings, appRingtone: string) {
  const key = JSON.stringify(settings);
  useEffect(() => {
    if (!isLive) return;
    // Never switched on: the host doesn't even start looking.
    if (!settings.enabled && !localStorage.getItem(USED)) return;
    try { localStorage.setItem(USED, "1"); } catch { /* not kept */ }
    // Each change is an upload to the phone: a slider being dragged sends where it stopped.
    const timer = window.setTimeout(() => void phone.configure(settings).catch(() => {}), 400);
    return () => window.clearTimeout(timer);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  // The app's ringtone (or your own file) for the phone; the host uploads it only when it changed.
  useEffect(() => {
    if (!on() || settings.ringtone !== "trixcomm") return;
    void ringtoneWav().then((wav) => invoke("phone_ringtone", { wav: toBase64(wav) })).catch((e) => console.warn("phone ringtone", e));
  }, [settings.enabled, settings.ringtone, appRingtone]); // eslint-disable-line react-hooks/exhaustive-deps
}
const USED = "Trixcomm.phone.used";

const toBase64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// ---- The phone book ----

/** Someone on the phone, and who that is in Trixcomm. */
export interface BookEntry {
  name: string;
  number: string;
  account: string;
  /** A person (their 1:1 chat is opened or started), or else a room's conversation (its call joined). */
  user?: string;
  conversation?: string;
  photo?: { account: string; media: string };
}

/** Who a number calls. */
export type DialTarget = { account: string; name: string; user?: string; conversation?: string };

let book: BookEntry[] = [];

/** Digits only, for comparing numbers ("+31 6-1234 5678" ~ "0612345678": the last 9 digits). */
const digits = (n: string) => n.replace(/[^\d*#]/g, "");
const sameNumber = (a: string, b: string) => {
  const [x, y] = [digits(a), digits(b)];
  if (x === y) return true;
  return x.length >= 9 && y.length >= 9 && !/[*#]/.test(x + y) && x.slice(-9) === y.slice(-9);
};

/** The phone book's number for a chat's person, so the phone shows their picture when they call. */
export const numberFor = (account: string, user?: string | null, conversation?: string) =>
  book.find((b) => b.account === account && ((user && b.user === user) || (conversation && b.conversation === conversation)))?.number;

// (v2: numbered per network; the first numbers, one series for all, are dropped.)
const EXTENSIONS = "Trixcomm.phone.extensions.v2";
/** The first digit after the star tells the network: *1… Nextcloud Talk, *2… Matrix, *3… Talk rooms. */
const NETWORK_DIGIT: Record<string, string> = { talk: "1", matrix: "2", room: "3" };
/**
 * A number of its own for a chat without a phone number: *101, *102, … for Talk, *201, … for
 * Matrix; kept, so a number stays someone's.
 */
function extension(protocol: string, key: string): string {
  const digit = NETWORK_DIGIT[protocol] ?? "9";
  let map: Record<string, string> = {};
  try { map = JSON.parse(localStorage.getItem(EXTENSIONS) ?? "{}"); } catch { /* new */ }
  if (!map[key]) {
    const taken = Object.values(map).filter((n) => n.startsWith(`*${digit}`)).map((n) => Number(n.slice(2)));
    map[key] = `*${digit}${String(Math.max(0, ...taken) + 1).padStart(2, "0")}`;
    try { localStorage.setItem(EXTENSIONS, JSON.stringify(map)); } catch { /* not kept */ }
  }
  return map[key]!;
}

const contactsCache = new Map<string, { at: number; list: Promise<Contact[]> }>();
function contactsOf(account: string): Promise<Contact[]> {
  const hit = contactsCache.get(account);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.list;
  const list = backend.contacts(account).catch(() => [] as Contact[]);
  contactsCache.set(account, { at: Date.now(), list });
  return list;
}

const phoneOf = (c: Contact) =>
  (c.phones.find((p) => p.kind === "mobile") ?? c.phones.find((p) => p.kind === "work") ?? c.phones.find((p) => p.kind !== "fax"))?.number;

/**
 * Who goes on the phone: people in your Nextcloud address books with a phone number and a Talk
 * or Matrix account, then your 1:1 chats (favourites first) with a number of their own.
 */
export async function buildPhoneBook(convs: Conversation[], orgs: Org[]): Promise<BookEntry[]> {
  const matrix = orgs.find((o) => o.protocol === "matrix");
  const dm = (account: string, user: string) => convs.find((c) => c.orgId === account && c.kind === "direct" && c.dmUser === user);
  const photoOf = (account: string, user: string) => {
    const c = dm(account, user);
    return c?.avatar ? { account, media: c.avatar } : undefined;
  };
  const { bookAccount: only, picked = [], onlyPicked = false } = currentSettings().phone;
  const out: BookEntry[] = [];
  const seen = new Set<string>();
  const add = (e: BookEntry) => {
    const key = `${e.account}|${e.user ?? e.conversation}`;
    if ((only && orgs.some((o) => o.id === only) && e.account !== only) || seen.has(key) || out.some((o) => digits(o.number) === digits(e.number))) return;
    seen.add(key);
    out.push(e);
  };
  const protocolOf = (account: string) => orgs.find((o) => o.id === account)?.protocol ?? "";
  // The chats you picked: always on the phone (whatever the account filter), and with "only the
  // ones I pick" the only ones.
  const pickedIds = new Set(picked.map((p) => p.id));
  for (const c of convs.filter((c) => pickedIds.has(c.id))) {
    if (c.kind === "direct" && c.dmUser) {
      out.push({ name: c.name, number: extension(protocolOf(c.orgId), `${c.orgId}|${c.dmUser}`), account: c.orgId, user: c.dmUser, photo: c.avatar ? { account: c.orgId, media: c.avatar } : undefined });
      seen.add(`${c.orgId}|${c.dmUser}`);
    } else if (protocolOf(c.orgId) === "talk") {
      out.push({ name: c.name, number: extension("room", c.id), account: c.orgId, conversation: c.id, photo: c.avatar ? { account: c.orgId, media: c.avatar } : undefined });
      seen.add(`${c.orgId}|${c.id}`);
    }
  }
  for (const org of orgs.filter((o) => !onlyPicked && o.protocol === "talk")) {
    for (const c of await contactsOf(org.id)) {
      const number = phoneOf(c);
      if (!number || !digits(number)) continue;
      const [account, user] = c.user ? [org.id, c.user] : c.matrix && matrix ? [matrix.id, c.matrix] : [null, null];
      if (account && user) add({ name: c.name, number: number.trim(), account, user, photo: photoOf(account, user) });
    }
  }
  const direct = convs
    .filter((c) => !onlyPicked && c.kind === "direct" && c.dmUser && !c.archived && !c.invitedBy)
    .sort((a, b) => Number(b.favourite) - Number(a.favourite) || b.sortKey - a.sortKey)
    .slice(0, 60);
  for (const c of direct) {
    add({ name: c.name, number: extension(protocolOf(c.orgId), `${c.orgId}|${c.dmUser}`), account: c.orgId, user: c.dmUser!, photo: c.avatar ? { account: c.orgId, media: c.avatar } : undefined });
  }
  // Talk's group conversations: calling one joins (or starts) its call. Matrix rooms have no group
  // calls in Trixcomm.
  if (currentSettings().phone.rooms && !onlyPicked) {
    const rooms = convs
      .filter((c) => c.kind !== "direct" && protocolOf(c.orgId) === "talk" && !c.archived && !c.invitedBy)
      .sort((a, b) => Number(b.favourite) - Number(a.favourite) || b.sortKey - a.sortKey)
      .slice(0, 60);
    for (const c of rooms) {
      add({ name: c.name, number: extension("room", c.id), account: c.orgId, conversation: c.id, photo: c.avatar ? { account: c.orgId, media: c.avatar } : undefined });
    }
  }
  // Someone there twice (on Talk and on Matrix): which is which, on the phone's screen too.
  const label: Record<string, string> = { talk: "Talk", matrix: "Matrix" };
  for (const e of out) {
    if (!e.user) continue;
    const networks = new Set(out.filter((o) => o.user && o.name === e.name).map((o) => protocolOf(o.account)));
    if (networks.size > 1) e.name = `${e.name} · ${label[protocolOf(e.account)] ?? ""}`.trim();
  }
  return out.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 200);
}

/** Can this chat go on the desk phone? 1:1 chats, and Talk group conversations (calling joins). */
export const phoneCanHold = (conv: Conversation, protocol: string) => (conv.kind === "direct" && !!conv.dmUser) || protocol === "talk";

/** Puts a chat on the desk phone, or takes it off (chat ⋯ menu, Settings → External devices). */
export function setOnPhone(conv: { id: string; name: string }, on: boolean) {
  const phone = currentSettings().phone;
  const picked = (phone.picked ?? []).filter((p) => p.id !== conv.id);
  updateSettings({ phone: { ...phone, picked: on ? [...picked, { id: conv.id, name: conv.name }] : picked } });
}

/** The phone book onto the phone (the host uploads only what changed). */
export async function syncPhoneBook(convs: Conversation[], orgs: Org[]) {
  book = await buildPhoneBook(convs, orgs);
  await invoke("phone_contacts", { contacts: book.map(({ name, number, photo }) => ({ name, number, photo: photo ?? null })) });
}

// ---- Calling out from the phone ----

/**
 * Who a number called on the phone is: someone in the phone book, or else someone with that
 * number in the address book of the account the dialling rules pick (a prefix, or the default
 * account). The prefix is taken off the number.
 */
export async function resolveDial(number: string, orgs: Org[]): Promise<DialTarget | null> {
  const p = currentSettings().phone;
  const rule = [...p.dialPrefixes].filter((r) => r.prefix && number.startsWith(r.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0];
  const rest = rule ? number.slice(rule.prefix.length) : number;
  const account = rule?.account ?? p.dialAccount ?? null;
  const inBook = book.find((b) => sameNumber(b.number, rest) && (!rule || b.account === rule.account)) ?? (rule ? undefined : book.find((b) => sameNumber(b.number, number)));
  if (inBook) return { account: inBook.account, user: inBook.user, conversation: inBook.conversation, name: inBook.name };
  const target = orgs.find((o) => o.id === account) ?? orgs.find((o) => o.protocol === "talk");
  if (!target) return null;
  // A Matrix account: someone whose card (in any Nextcloud) has their Matrix id.
  const books = target.protocol === "talk" ? [target] : orgs.filter((o) => o.protocol === "talk");
  for (const org of books) {
    for (const c of await contactsOf(org.id)) {
      if (!c.phones.some((ph) => sameNumber(ph.number, rest))) continue;
      if (target.protocol === "talk" && c.user) return { account: target.id, user: c.user, name: c.name };
      if (target.protocol === "matrix" && c.matrix) return { account: target.id, user: c.matrix, name: c.name };
    }
  }
  return null;
}

// ---- Calls ----

/** Matrix calls (app window) on the phone: ringing, calling, in a call, mute; and back. */
export function usePhoneForMatrixCalls(calls: Calls, convs: Conversation[]) {
  const c = calls.call;
  const state: CallUpdate = !c || c.phase === "ended" ? "ended"
    : c.phase === "ringing" ? (c.direction === "in" ? "incoming" : "outgoing")
      : c.phase === "connected" || c.direction === "in" ? "active" : "outgoing";
  // The call that ended is gone from `calls`: its key is kept.
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (c && c.phase !== "ended") {
      if (last.current && last.current !== phoneKey.matrix(c.id)) phone.call(last.current, "ended");
      last.current = phoneKey.matrix(c.id);
      const conv = convs.find((x) => x.id === c.conversation);
      phone.call(last.current, state, conv?.name ?? c.peer, numberFor(c.account, c.peer));
    } else if (last.current) {
      phone.call(last.current, "ended");
      last.current = null;
    }
  }, [c?.id, state]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (c && c.phase !== "ended") phone.mute(phoneKey.matrix(c.id), c.muted);
  }, [c?.muted]); // eslint-disable-line react-hooks/exhaustive-deps
  usePhoneEvents((e) => {
    const call = calls.call;
    if (!call || call.phase === "ended" || e.kind === "dial" || e.call !== phoneKey.matrix(call.id)) return;
    if (e.kind === "answer" && call.phase === "ringing" && call.direction === "in") calls.accept(false);
    else if (e.kind === "hangup") calls.hangup();
    else if (e.kind === "mute") calls.setMuted(e.muted);
    else if (e.kind === "key") calls.sendDtmf(e.key);
  });
}

/** A Talk call (in its own webview) on the phone: in the call once joined, alone or not. */
export function usePhoneForTalkCall(calls: TalkCalls, name: string, conversation: string) {
  const c = calls.call;
  const state: CallUpdate | null = !c ? null
    : c.phase === "ended" ? "ended"
      : c.phase === "prejoin" ? null
        : c.phase === "connected" ? "active" : "outgoing";
  const key = phoneKey.talk(conversation);
  useEffect(() => {
    if (state) phone.call(key, state, name);
  }, [state]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (c && c.phase !== "ended" && c.phase !== "prejoin") phone.mute(key, c.muted);
  }, [c?.muted]); // eslint-disable-line react-hooks/exhaustive-deps
  // The window goes when the call does; the phone shouldn't stay in a call it can't end (nor
  // ring on for a call picked up on it and then left before joining).
  useEffect(() => () => phone.call(key, "ended"), []); // eslint-disable-line react-hooks/exhaustive-deps
  usePhoneEvents((e) => {
    const call = calls.call;
    if (!call || call.phase === "ended" || call.phase === "prejoin" || e.kind === "dial" || e.call !== key) return;
    if (e.kind === "hangup") calls.leave("hung up on the phone");
    else if (e.kind === "mute") calls.setMuted(e.muted);
  });
}

/**
 * Call sound through the phone: its microphone, and its speaker (on macOS the Mac's output, as
 * Trixcomm's call sound follows it). Returns false when the phone's sound device isn't there.
 */
export async function soundThroughPhone(): Promise<boolean> {
  const isPhone = (label: string) => /MP45|Yealink/i.test(label);
  const devices = await navigator.mediaDevices.enumerateDevices();
  const mic = devices.find((d) => d.kind === "audioinput" && isPhone(d.label));
  const speaker = devices.find((d) => d.kind === "audiooutput" && isPhone(d.label));
  let done = false;
  if (mic) {
    updateSettings({ micId: mic.deviceId, deviceLabels: { ...currentSettings().deviceLabels, audioinput: mic.label } });
    done = true;
  }
  if (canPickSpeaker && speaker) {
    updateSettings({ speakerId: speaker.deviceId, deviceLabels: { ...currentSettings().deviceLabels, audiooutput: speaker.label } });
  } else if (isLive) {
    const out = (await backend.audioOutputs().catch(() => [])).find((o) => isPhone(o.name));
    if (out) {
      await backend.setAudioOutput(out.id);
      window.dispatchEvent(new Event("trix:audio-output"));
      done = true;
    }
  }
  return done;
}

/**
 * Everything the main window does with the desk phone: its settings and ringtone, Matrix calls
 * on it (a Talk call's own window does its own), the phone book (synced once the chat list has
 * settled for a bit), and numbers called on the phone (the person's chat opens, and the call
 * starts there).
 */
export function useDeskPhone({ settings, convs, convsRef, orgs, calls, talkCalls, onNotice, openChat }: {
  settings: Settings;
  convs: Conversation[];
  /** The current chat list, for work that finishes later. */
  convsRef: { current: Conversation[] };
  orgs: Org[];
  calls: Calls;
  talkCalls: Pick<TalkCallHost, "start">;
  onNotice: (message: string) => void;
  /** Shows a chat: `known` when it's in the list already, else it opens once it shows up. */
  openChat: (id: string, known: boolean) => void;
}) {
  usePhoneSetup(settings.phone, settings.ringtone);
  usePhoneForMatrixCalls(calls, convs);
  const phoneStatus = usePhoneStatus();
  const p = settings.phone;
  const phoneBookKey = p.enabled && p.contacts && phoneStatus?.connected
    ? JSON.stringify([orgs.map((o) => o.id), p.rooms, p.bookAccount, p.picked, p.onlyPicked,
      convs.filter((c) => p.rooms || c.kind === "direct").map((c) => [c.id, c.name, c.avatar, c.favourite])])
    : null;
  useEffect(() => {
    if (!phoneBookKey) return;
    // Not on every change in the chat list: once it has settled for a bit.
    const timer = window.setTimeout(() => void syncPhoneBook(convsRef.current, orgs).catch((e) => console.warn("phone book", e)), 5000);
    return () => window.clearTimeout(timer);
  }, [phoneBookKey]); // eslint-disable-line react-hooks/exhaustive-deps
  usePhoneEvents((e) => {
    if (e.kind !== "dial") return;
    void (async () => {
      const who = await resolveDial(e.number, orgs).catch(() => null);
      const org = who && orgs.find((o) => o.id === who.account);
      if (!who || !org) {
        phone.call(phoneKey.dial, "ended");
        return onNotice(t("phone.unknownNumber", { number: e.number }));
      }
      phone.call(phoneKey.dial, "outgoing", who.name);
      try {
        const known = who.conversation ? convsRef.current.find((c) => c.id === who.conversation)
          : convsRef.current.find((c) => c.orgId === who.account && c.kind === "direct" && c.dmUser === who.user);
        const id = known?.id ?? (who.user ? (await backend.createChat(who.account, [who.user], null)).open : null);
        if (!id) throw new Error(t("phone.cantCall", { name: who.name }));
        openChat(id, !!known);
        if (org.protocol === "matrix" && who.user) calls.start(id, who.account, who.user, false);
        else talkCalls.start(id, false, false, true);
      } catch (err) {
        phone.call(phoneKey.dial, "ended");
        onNotice(String(err));
      }
    })();
  });
}
