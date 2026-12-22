// Bridge to the Rust host. In a plain browser (npm run dev) there is no host,
// and the app falls back to mock data.
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Attendee, Calendar, CalendarEvent, CloudFile, CloudVersion, TrashItem, Conversation, FreeBusy, ConversationKind, Member, Message, NewEvent, Note, NoteChange, Org, Outgoing, Protocol, ServerApp, ServerNotification, Contact, ServerTeam, ServerTeamDetails } from "./types";
import { dateLocale, t } from "./i18n";
import { describeEvent, type RoomEvent } from "./roomEvents";
import type { NotifyPrefs, Sounds } from "./settings";
import type { CardInsets, Corner } from "./callCard";

export interface DeviceInfo {
  id: string;
  name: string | null;
  lastSeenIp: string | null;
  lastSeenTs: number | null;
  current: boolean;
  verified: boolean | null;
}
export type DeviceAuth = { kind: "none" } | { kind: "password"; password: string } | { kind: "browser"; session: string };
export type VerificationState =
  | { kind: "requested" }
  | { kind: "waiting" }
  | { kind: "ready"; qr: string | null; scan: boolean }
  | { kind: "qrScanned" }
  | { kind: "emojis"; emojis: [string, string][]; decimals: [number, number, number] }
  | { kind: "confirmed" }
  | { kind: "done" }
  | { kind: "cancelled"; reason: string; byUs: boolean };
export interface Verification {
  account: string;
  flowId: string;
  userId: string;
  deviceId: string | null;
  deviceName: string | null;
  weStarted: boolean;
  state: VerificationState;
}
export type VerificationAction = "accept" | "startSas" | "confirm" | "mismatch" | "cancel";
export type SignOutDevice = { kind: "done" } | { kind: "needsPassword" } | { kind: "needsBrowser"; url: string; session: string };

export const isLive = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// ---- Wire types (mirror trix-core / trix-matrix serde output) ----

interface AccountWire {
  id: string;
  protocol: string;
  org_name: string;
  user_id: string;
  display_name: string;
  avatar_url: string | null;
}

interface ConversationWire {
  key: string;
  account: string;
  kind: ConversationKind;
  team: string | null;
  name: string;
  topic?: string | null;
  favourite: boolean;
  archived: boolean;
  muted: boolean;
  mentionsOnly: boolean;
  encrypted: boolean;
  unread: number;
  mentions: number;
  marked: boolean;
  preview: string;
  lastAt: number;
  avatar: string | null;
  readers: { userId: string; name: string; avatar: string | null; pos: number }[];
  typing: string[];
  presence: Conversation["presence"];
  status: string | null;
  invitedBy: string | null;
  dmUser: string | null;
  callActive: boolean;
  callSilent: boolean;
  canPin: boolean;
  pins: string | null;
}

interface MessageWire {
  conversation: string;
  id: string;
  pos: number;
  sender: string;
  senderName: string;
  sentAt: number;
  body: string;
  html: string | null;
  fromMe: boolean;
  senderAvatar: string | null;
  replyTo: string | null;
  threadRoot: string | null;
  media: Message["media"] | null;
  poll: string | null;
  reactions: Message["reactions"];
  edited: boolean;
  deleted: boolean;
  encrypted: boolean;
  untrusted: boolean;
  event: RoomEvent | null;
}

export interface SecurityStatus {
  deviceVerified: boolean;
  recovery: "unknown" | "enabled" | "incomplete" | "disabled";
}

export interface DirectoryRoom {
  id: string;
  alias: string | null;
  name: string;
  topic: string | null;
  members: number;
  avatar: string | null;
  isSpace: boolean;
  joined: string | null;
  /** How to get in (inside teams): public, restricted (team members), knock (ask), invite. */
  joinRule: "public" | "restricted" | "knock" | "invite" | null;
}

export interface TeamView {
  key: string;
  account: string;
  name: string;
  topic: string | null;
  avatar: string | null;
  channels: string[];
  spaceId: string;
  notJoined: number;
  /** Key of the team this one sits in. */
  parent: string | null;
  /** Sort key shared with Element (MSC3230). */
  order: string | null;
}

export interface ActivityItem {
  id: string;
  kind: "mention" | "reply" | "reaction" | "keyword";
  conversation: string;
  conversationName: string;
  message: string;
  senderName: string;
  senderAvatar: string | null;
  preview: string;
  reaction: string | null;
  at: number;
}

export interface Profile {
  userId: string;
  name: string;
  avatar: string | null;
  verified: boolean | null;
  shared: string[];
  ignored: boolean;
  /** Out of office now (Nextcloud). */
  absence: { until: number | null; shortMessage: string; message: string; replacement: string | null } | null;
  /** A Meshtastic node: how it's doing, as last heard. */
  radio?: { shortName: string; role: "repeater" | "room" | null; lastHeard: number | null; battery: number | null; snr: number | null; hopsAway: number | null; latitude: number | null; longitude: number | null } | null;
}

/** A Mattermost server, before signing in. */
export interface MattermostServer {
  server: string;
  name: string;
  version: string | null;
  password: boolean;
  /** AD/LDAP sign-in, by the name the server gives its login field. */
  ldap: string | null;
  /** Single sign-on services the server offers ("gitlab", "saml", …). */
  sso: string[];
}

/** A Zulip organisation's server, before signing in. */
export interface ZulipServer {
  server: string;
  name: string;
  version: string | null;
  password: boolean;
  /** The login must be an email address (otherwise an LDAP username works too). */
  emailLogin: boolean;
  /** Single sign-on services it offers, and where each starts. */
  sso: { name: string; url: string }[];
}

/** How Trixcomm reaches a radio. */
export type RadioLink = { kind: "serial"; port: string } | { kind: "tcp"; address: string } | { kind: "bluetooth"; name: string };

export interface RadioLocation { latitude: number; longitude: number; fixed?: boolean }

/** A traceroute: the nodes there and back (both ends included); SNR in dB where known. */
export interface MeshRoute {
  towards: { id: string; name: string; snr: number | null }[];
  back: { id: string; name: string; snr: number | null }[];
}

export interface MeshTelemetry { battery: number | null; voltage: number | null; channelUtilization: number | null; airUtilTx: number | null; uptimeSeconds: number | null }

/** Another Meshtastic node, opened for administering. */
export interface MeshRemoteNode {
  id: string;
  longName: string;
  shortName: string;
  region: string;
  preset: string;
  hopLimit: number;
  regions: string[];
  presets: string[];
  location: RadioLocation | null;
}

/** Who may ask a MeshCore radio things: 0 nobody, 1 contacts given permission (in MeshCore's app), 2 everyone. */
export interface MeshCorePermissions { shareLocation: boolean; autoAdd: boolean; telemetryBase: number; telemetryLocation: number; telemetryEnvironment: number }

export interface MeshCoreStatus {
  batteryMv: number; uptimeSeconds: number; airtimeSeconds: number; rxAirtimeSeconds: number; received: number; sent: number;
  floodSent: number; directSent: number; duplicates: number; queue: number; noiseFloor: number; lastRssi: number; lastSnr: number;
}

export interface MeshCoreReading { channel: number; kind: string; value: string }

/** A Meshtastic radio's settings, as Settings → Accounts shows them. */
export interface MeshSettings {
  /** False until the radio is connected and has sent its settings. */
  known: boolean;
  region: string;
  preset: string;
  hopLimit: number;
  regions: string[];
  presets: string[];
  channels: { index: number; name: string; primary: boolean; key: "none" | "default" | "private" }[];
  /** Where the radio says it is; null: no position yet. */
  location: RadioLocation | null;
  /** Who may administer it; null before firmware 2.5. */
  security: { publicKey: string; adminKeys: string[]; managed: boolean } | null;
}

/** A MeshCore radio's channels. */
export interface MeshCoreSettings {
  known: boolean;
  channels: { index: number; name: string; kind: "public" | "hashtag" | "private"; secret: string }[];
  location: RadioLocation | null;
  /** null until the radio is connected. */
  permissions: MeshCorePermissions | null;
  /** Radios heard that aren't contacts, the most recent first. */
  heard: { prefix: string; name: string; kind: "chat" | "repeater" | "room" | "sensor"; heardAt: number; hops: number | null }[];
}

/** What joining a Meshtastic channel link would add. */
export interface MeshLinkPreview {
  channels: string[];
  known: string[];
  preset: string | null;
  region: string | null;
  full: boolean;
}

export interface RoomDetails {
  name: string;
  topic: string | null;
  avatar: string | null;
  alias: string | null;
  encrypted: boolean;
  isDirect: boolean;
  notifications: "all" | "mentions" | "mute";
  canEdit: boolean;
  canInvite: boolean;
  members: RoomMember[];
  joinRule: "public" | "invite" | "knock" | "restricted";
  /** In a team, so "members of the team" can be chosen. */
  inTeam: boolean;
  canSetJoinRule: boolean;
  canEncrypt: boolean;
  canSetAlias: boolean;
  canKick: boolean;
  canBan: boolean;
  canSetRoles: boolean;
  myLevel: number;
  banned: RoomMember[];
  historyVisibility: "world_readable" | "shared" | "invited" | "joined";
  canSetHistory: boolean;
  /** [action, level] pairs, e.g. ["events_default", 0] = everyone may send messages. */
  permissions: [string, number][];
  /** [allow, deny] server lists, or null without an ACL. */
  serverAcl: [string[], string[]] | null;
  canSetAcl: boolean;
}

export interface RoomMember {
  userId: string;
  name: string;
  avatar: string | null;
  role: "admin" | "moderator" | null;
  level: number;
}

export interface SearchHit {
  conversation: string;
  conversationName: string;
  message: string;
  senderName: string;
  snippet: string;
  at: number;
}

export interface PickedFile {
  path: string;
  name: string;
  size: number;
  /** Readable by the webview as trixmedia "picked/<token>" (video stills). */
  token: string;
}

/** A still from a video being sent, with the video's size and length. */
export interface VideoThumb {
  data: number[];
  width: number;
  height: number;
  videoWidth: number;
  videoHeight: number;
  durationMs: number;
}

/** Address of a picked file for <video>/<img> in the webview. */
export const pickedUrl = (token: string) => (isLive ? convertFileSrc(`picked/${token}`, "trixmedia") : "");

/** A still about a second into the video, at most 800 px wide, as JPEG. */
export function videoThumb(src: string): Promise<VideoThumb> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "auto";
    video.playsInline = true;
    const timer = window.setTimeout(() => { video.src = ""; reject(new Error("no still")); }, 15_000);
    video.onerror = () => { window.clearTimeout(timer); reject(new Error("unreadable video")); };
    video.onloadedmetadata = () => { video.currentTime = Math.min(1, (video.duration || 0) / 10); };
    video.onseeked = () => {
      const scale = Math.min(1, 800 / (video.videoWidth || 800));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
      canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
      canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(async (blob) => {
        window.clearTimeout(timer);
        if (!blob) return reject(new Error("no still"));
        resolve({
          data: Array.from(new Uint8Array(await blob.arrayBuffer())),
          width: canvas.width,
          height: canvas.height,
          videoWidth: video.videoWidth,
          videoHeight: video.videoHeight,
          durationMs: Math.round((video.duration || 0) * 1000),
        });
        video.src = "";
      }, "image/jpeg", 0.8);
    };
    video.src = src;
  });
}

export interface LoginMethods {
  homeserver: string;
  password: boolean;
  sso: boolean;
  /** OAuth 2.0 (Matrix Authentication Service): sign in on the server's page. */
  oauth: boolean;
  identity_providers: { id: string; name: string }[];
}

// ---- Mapping to UI types ----

const palette = ["#e4572e", "#0dbd8b", "#7c6fd8", "#2d9cdb", "#d4a017", "#c2185b", "#00897b", "#6d4c41"];

const colorFor = (id: string) => palette[[...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % palette.length]!;

const toOrg = (a: AccountWire): Org => ({
  id: a.id,
  name: a.org_name,
  protocol: a.protocol as Protocol,
  userId: a.user_id,
  displayName: a.display_name,
  color: colorFor(a.id),
  avatar: a.avatar_url ?? undefined,
  presence: "available",
});

/** A message waiting to be sent later. */
export interface ScheduledMessage {
  id: string;
  conversation: string;
  at: number;
  text: string;
  html?: string;
  /** Why the last attempt failed (it's tried again a minute later). */
  error?: string;
}

/** A web page's title, description and picture, for a link's preview card. */
export interface LinkPreviewData {
  /** Where the link ended up after redirects. */
  finalUrl: string;
  siteName?: string;
  title?: string;
  description?: string;
  /** A data: URL. */
  image?: string;
}

export function formatTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(dateLocale(), { hour: "2-digit", minute: "2-digit" });
  if (now.getTime() - ts < 6 * 864e5) return d.toLocaleDateString(dateLocale(), { weekday: "short" });
  return d.toLocaleDateString(dateLocale(), { day: "2-digit", month: "2-digit" });
}

const toConversation = (c: ConversationWire): Conversation => ({
  id: c.key,
  orgId: c.account,
  kind: c.kind,
  name: c.name,
  topic: c.topic ?? undefined,
  team: c.team ?? undefined,
  preview: c.preview,
  time: formatTime(c.lastAt),
  sortKey: c.lastAt,
  favourite: c.favourite,
  archived: c.archived,
  muted: c.muted,
  mentionsOnly: c.mentionsOnly,
  encrypted: c.encrypted,
  unread: c.unread,
  mentions: c.mentions,
  marked: c.marked,
  avatar: c.avatar ?? undefined,
  readers: c.readers,
  typing: c.typing,
  presence: c.presence,
  status: c.status,
  invitedBy: c.invitedBy,
  dmUser: c.dmUser,
  callActive: c.callActive,
  callSilent: c.callSilent,
  canPin: c.canPin,
  pins: c.pins,
});

const toMessage = (m: MessageWire): Message => ({
  id: m.id,
  pos: m.pos,
  sender: m.fromMe ? t("message.you") : m.senderName,
  senderId: m.sender,
  time: new Date(m.sentAt).toLocaleString(dateLocale(), { weekday: "long", hour: "2-digit", minute: "2-digit" }),
  ts: m.sentAt,
  body: m.body,
  html: m.html ?? undefined,
  fromMe: m.fromMe,
  avatar: m.senderAvatar ?? undefined,
  replyTo: m.replyTo ?? undefined,
  threadRoot: m.threadRoot ?? undefined,
  media: m.media ?? undefined,
  poll: m.poll ?? undefined,
  reactions: m.reactions,
  edited: m.edited,
  deleted: m.deleted,
  encrypted: m.encrypted,
  untrusted: m.untrusted,
  event: m.event ?? undefined,
  system: !!m.event,
  ...(m.event ? { body: describeEvent(m.event) } : {}),
});

/** URL the webview can load for a media id, via the host's trixmedia:// protocol. */
export const mediaUrl = (account: string, media: string, size?: number, mime?: string | null) => {
  if (!isLive) return undefined;
  const params = [size ? `w=${size}&h=${size}` : "", mime ? `type=${encodeURIComponent(mime)}` : ""].filter(Boolean).join("&");
  return convertFileSrc(`${account}/${media}`, "trixmedia") + (params ? `?${params}` : "");
};

// ---- Commands ----

/** A thread in a conversation (the list of threads). */
export interface ThreadInfo {
  root: string;
  senderName: string;
  senderAvatar: string | null;
  preview: string;
  sentAt: number;
  replies: number;
  latestName: string | null;
  latestAt: number | null;
  mine: boolean;
}

/** Someone whose encryption identity changed (invisible crypto). */
export interface IdentityWarning {
  userId: string;
  name: string;
  /** You had verified them; sending stops until you verify again or withdraw it. */
  wasVerified: boolean;
}

/** Fired (on window) after a calendar change made in the app; meeting reminders look again. */
export const CALENDAR_CHANGED = "trix:calendar-changed";
const calendarChanged = <T,>(done: Promise<T>) => done.then((v) => { window.dispatchEvent(new Event(CALENDAR_CHANGED)); return v; });

export const backend = {
  accounts: async () => (await invoke<AccountWire[]>("accounts")).map(toOrg),
  restored: () => invoke<boolean>("restored"),
  /** Accounts and chat list saved by the previous run, to show while reconnecting. */
  cachedChatList: async () => {
    const cached = await invoke<[AccountWire[], ConversationWire[]] | null>("cached_chat_list");
    return cached ? { orgs: cached[0].map(toOrg), convs: cached[1].map(toConversation) } : null;
  },
  conversations: async () => (await invoke<ConversationWire[]>("conversations")).map(toConversation),
  /** Half-written messages by chat key (or chat key#thread), kept across restarts (see drafts.ts). */
  drafts: () => invoke<Record<string, string>>("drafts"),
  saveDrafts: (drafts: Record<string, string>) => invoke<void>("save_drafts", { drafts }),
  /** Each account's link to its server, by account id. */
  connections: () => invoke<Record<string, Connection>>("connections"),
  /** Tries an account's server again now, instead of at its next retry. */
  reconnect: (account: string) => invoke<void>("reconnect", { account }),
  teams: () => invoke<TeamView[]>("teams"),
  activity: () => invoke<ActivityItem[]>("activity"),
  /** Full history (local encrypted index) plus loaded messages; optionally one conversation. */
  /** Words, "exact phrases", *wildcards*, #tags; `matchCase` for the exact capitals. */
  searchMessages: (query: string, conversation: string | null = null, matchCase = false) => invoke<SearchHit[]>("search_messages", { query, conversation, matchCase }),
  /** Translations for texts made in Rust ("rust.*" keys without the prefix). */
  imagePacks: (key: string) => invoke<ImagePack[]>("image_packs", { key }),
  ownPack: (account: string) => invoke<ImagePack>("own_pack", { account }),
  saveOwnPack: (account: string, pack: ImagePack) => invoke<void>("save_own_pack", { account, pack }),
  uploadImage: (account: string, mime: string, data: string) => invoke<string>("upload_image", { account, mime, data }),
  poll: (key: string, poll: string) => invoke<PollView>("poll", { key, poll }),
  vote: (key: string, poll: string, answers: string[]) => invoke<void>("vote", { key, poll, answers }),
  endPoll: (key: string, poll: string) => invoke<void>("end_poll", { key, poll }),
  createPoll: (key: string, question: string, answers: string[], maxSelections: number, disclosed: boolean) =>
    invoke<void>("create_poll", { key, question, answers, maxSelections, disclosed }),
  sendSticker: (key: string, url: string, body: string) => invoke<void>("send_sticker", { key, url, body }),
  sendVoice: (key: string, v: { mime: string; data: string; durationMs: number; waveform: number[] }) =>
    invoke<void>("send_voice", { key, mime: v.mime, data: v.data, durationMs: v.durationMs, waveform: v.waveform }),
  /** Talk call engine: Talk's call/signalling REST API; returns [JSON data, server URL]. */
  callApi: (account: string, method: string, path: string, form: [string, string][], timeout = 30) =>
    invoke<[string, string]>("call_api", { account, method, path, form, timeout }),
  logUi: (message: string) => invoke<void>("log_ui", { message }),
  sendCallEvent: (key: string, eventType: string, content: string) => invoke<void>("send_call_event", { key, eventType, content }),
  turnServers: (account: string) => invoke<{ uris: string[]; username: string; password: string } | null>("turn_servers", { account }),
  setTexts: (texts: Record<string, string>) => invoke<void>("set_texts", { texts }),
  cloudFiles: (account: string, path: string) => invoke<CloudFile[]>("cloud_files", { account, path }),
  /** The Nextcloud Teams an account is in, by name. */
  serverTeams: (account: string) => invoke<ServerTeam[]>("server_teams", { account }),
  /** A Nextcloud Team's members and what's shared with it. */
  serverTeam: (account: string, id: string) => invoke<ServerTeamDetails>("server_team", { account, id }),
  /** The people in a Nextcloud account's address books, by name. */
  contacts: (account: string) => invoke<Contact[]>("contacts", { account }),
  /** The apps a Nextcloud offers in its web pages, in its order. */
  serverApps: (account: string) => invoke<ServerApp[]>("server_apps", { account }),
  /** A Nextcloud's own notifications and the tag for next time; null when unchanged since `etag`. */
  serverNotifications: (account: string, etag: string | null) => invoke<[ServerNotification[], string | null] | null>("server_notifications", { account, etag }),
  /** Removes it on the server (`id` null: all of them). */
  dismissServerNotification: (account: string, id: number | null) => invoke<void>("dismiss_server_notification", { account, id }),
  serverNotificationAction: (account: string, link: string, method: string, form: [string, string][] = []) =>
    invoke<void>("server_notification_action", { account, link, method, form }),
  /** Files changed in the last month, newest first. */
  cloudRecent: (account: string) => invoke<CloudFile[]>("cloud_recent", { account }),
  cloudVersions: (account: string, fileId: string) => invoke<CloudVersion[]>("cloud_versions", { account, fileId }),
  cloudRestoreVersion: (account: string, fileId: string, version: string) => invoke<void>("cloud_restore_version", { account, fileId, version }),
  cloudTrash: (account: string) => invoke<TrashItem[]>("cloud_trash", { account }),
  cloudTrashRestore: (account: string, id: string) => invoke<void>("cloud_trash_restore", { account, id }),
  /** One item for good, or (no id) the whole bin. */
  cloudTrashDelete: (account: string, id?: string) => invoke<void>("cloud_trash_delete", { account, id: id ?? null }),
  /** Storage used and left (null: no limit). */
  cloudQuota: (account: string) => invoke<{ used: number; available: number | null }>("cloud_quota", { account }),
  cloudSearch: (account: string, term: string) => invoke<CloudFile[]>("cloud_search", { account, term }),
  /** Uploads local files (picked or dropped) into a folder, never over an existing one; their new paths. */
  cloudUploadPaths: (account: string, folder: string, paths: string[]) => invoke<string[]>("cloud_upload_paths", { account, folder, paths }),
  cloudMkdir: (account: string, path: string) => invoke<void>("cloud_mkdir", { account, path }),
  /** Renames or moves (`to`: the new full path); never over something already there. */
  cloudMove: (account: string, from: string, to: string) => invoke<void>("cloud_move", { account, from, to }),
  /** To Nextcloud's deleted files, where it can be restored for a while. */
  cloudDelete: (account: string, path: string) => invoke<void>("cloud_delete", { account, path }),
  /** A read-only public link. */
  cloudShareLink: (account: string, path: string) => invoke<string>("cloud_share_link", { account, path }),
  /** Where a link to a file on one of our Nextcloud servers is in that account's files (Show in Files). */
  locateCloudLink: (url: string) => invoke<{ account: string; path: string } | null>("locate_cloud_link", { url }),
  /** Downloads a stored file once to the cache (videos in the gallery); its picked-file token. */
  cloudViewFile: (account: string, path: string, name?: string) => invoke<string>("cloud_view_file", { account, path, name: name ?? null }),
  /** Someone's public share link on one of your servers: the account and what's shared. */
  cloudPublicShare: (url: string) => invoke<[string, import("./types").CloudFile[]] | null>("cloud_public_share", { url }),
  /** In the browser, in Nextcloud (documents open in Nextcloud Office). */
  openCloudFile: (account: string, fileId: string) => invoke<void>("open_cloud_file", { account, fileId }),
  /** Shares a Nextcloud file into the chat; returns a public link instead when the chat is on another account. */
  attachCloudFile: (account: string, path: string, key: string, caption: string | null) =>
    invoke<string | null>("attach_cloud_file", { account, path, key, caption }),
  calendars: (account: string) => invoke<Calendar[]>("calendars", { account }),
  calendarEvents: (account: string, from: string, to: string) => invoke<CalendarEvent[]>("calendar_events", { account, from, to }),
  /** Nextcloud Notes (fails where the server has no Notes app). */
  /** `content`: with each note's text (slower; for searching in them). */
  notes: (account: string, content = false) => invoke<Note[]>("notes", { account, content }),
  note: (account: string, id: number) => invoke<Note>("note", { account, id }),
  /** Creates (no id) or saves a note; with the etag, a change made elsewhere isn't overwritten. */
  saveNote: (account: string, id: number | null, etag: string | null, change: NoteChange) => invoke<Note>("save_note", { account, id, etag, change }),
  deleteNote: (account: string, id: number) => invoke<void>("delete_note", { account, id }),
  /** The apps the account's Nextcloud offers us (navigation ids such as "calendar"). */
  cloudApps: (account: string) => invoke<string[]>("cloud_apps", { account }),
  /** The conversation a link points to on one of our accounts (a Talk call link), or null. */
  linkTarget: (url: string) => invoke<string | null>("link_target", { url }),
  /** Markdown as HTML, rendered as messages are (null for plain text). */
  renderMarkdown: (text: string) => invoke<string | null>("render_markdown", { text }),
  createEvent: (account: string, event: NewEvent) => calendarChanged(invoke<void>("create_event", { account, event })),
  updateEvent: (account: string, href: string, etag: string | null, event: NewEvent) => calendarChanged(invoke<void>("update_event", { account, href, etag, event })),
  deleteEvent: (account: string, href: string, etag: string | null, occurrence: string | null = null) => calendarChanged(invoke<void>("delete_event", { account, href, etag, occurrence })),
  respondEvent: (account: string, href: string, etag: string | null, status: "ACCEPTED" | "TENTATIVE" | "DECLINED") =>
    calendarChanged(invoke<void>("respond_event", { account, href, etag, status })),
  /** A silent system notification (the app plays the sound itself), e.g. a meeting reminder. */
  notify: (title: string, body: string) => invoke<void>("notify", { title, body }),
  /** Do not disturb until this time (ms), or off: the core then shows no system notifications. */
  setDnd: (until: number | null) => invoke<void>("set_dnd", { until }),
  /** An incoming Matrix call's notification (none during do not disturb; also to ntfy). */
  notifyCall: (title: string, body: string) => invoke<void>("notify_call", { title, body }),
  /** An incoming call: the Dock icon bounces (taskbar button flashes) until the app is in front. */
  requestAttention: () => invoke<void>("request_attention"),
  /** ntfy add-on: its settings (null: off); the access token goes into the keychain. */
  setNtfy: (prefs: { server: string; topic: string; onlyAway: boolean; awayAfterSecs: number; includeText: boolean } | null) => invoke<void>("set_ntfy", { prefs }),
  setNtfyToken: (token: string | null) => invoke<void>("set_ntfy_token", { token }),
  hasNtfyToken: () => invoke<boolean>("has_ntfy_token"),
  testNtfy: () => invoke<void>("test_ntfy"),
  /** Send later: the message goes out at `at` (ms), sent by this app. */
  scheduleMessage: (key: string, m: Outgoing, at: number) =>
    invoke<string>("schedule_message", { key, at, text: m.text, emote: !!m.emote, replyTo: m.replyTo ?? null, threadRoot: m.threadRoot ?? null, mentions: m.mentions ?? [], html: m.html ?? null, msgtype: m.msgtype ?? null, emotes: m.emotes ?? null }),
  scheduledMessages: () => invoke<ScheduledMessage[]>("scheduled_messages"),
  /** Takes a scheduled message off the list; returns it (to edit it again). */
  cancelScheduled: (id: string) => invoke<ScheduledMessage | null>("cancel_scheduled", { id }),
  sendScheduledNow: (id: string) => invoke<void>("send_scheduled_now", { id }),
  /** A link's preview, fetched by the app itself (not via the homeserver); null when there's none. */
  linkPreview: (url: string) => invoke<LinkPreviewData | null>("link_preview", { url }),
  /** Your own ringtone: saved in the app's data folder / read back. */
  saveRingtone: (data: Uint8Array) => invoke<void>("save_ringtone", data),
  ringtone: () => invoke<ArrayBuffer>("ringtone"),
  /** Your own moving camera background (video or GIF): saved in the app's data folder / read back. */
  saveBackgroundVideo: (data: Uint8Array) => invoke<void>("save_background_video", data),
  backgroundVideo: () => invoke<ArrayBuffer>("background_video"),
  saveWallpaper: (data: Uint8Array) => invoke<void>("save_wallpaper", data),
  wallpaper: () => invoke<ArrayBuffer>("wallpaper"),
  /** Meeting reminders (JSON list, `count` rows) in a small window on top of everything. */
  openReminder: (reminders: string, count: number) => invoke<void>("open_reminder", { reminders, count }),
  closeReminder: () => invoke<void>("close_reminder"),
  /** A button in the reminder window, for the app to act on (it keeps the list). */
  reminderAction: (action: string, key: string) => invoke<void>("reminder_action", { action, key }),
  /** Red border (whole screen shared) and Stop sharing bar; width/height of the capture find the screen. */
  shareOverlay: (border: boolean, width: number, height: number) => invoke<void>("share_overlay", { border, width, height }),
  hideShareOverlay: () => invoke<void>("hide_share_overlay"),
  stopSharing: () => invoke<void>("stop_sharing"),
  callApiUpload: (account: string, path: string, field: string, fileName: string, mime: string, data: number[]) =>
    invoke<string>("call_api_upload", { account, path, field, fileName, mime, data }),
  cloudFileBytes: (account: string, path: string) => invoke<number[]>("cloud_file_bytes", { account, path }),
  openCallWindow: (params: string, title: string, docked: boolean) => invoke<void>("open_call_window", { params, title, docked }),
  popOutCall: () => invoke<void>("pop_out_call"),
  popInCall: () => invoke<void>("pop_in_call"),
  dockCallWindow: (minimized: boolean, height: number, corner?: Corner) => invoke<void>("dock_call_window", { minimized, height, corner: corner ?? null }),
  /** The minimised call's card is being dragged (from its corner); let go, it goes to the nearest corner. */
  dragCallCard: (dx: number, dy: number) => invoke<void>("drag_call_card", { dx, dy }),
  dropCallCard: () => invoke<Corner>("drop_call_card"),
  /** What the call's card keeps clear of in the app window. */
  callCardInsets: (insets: CardInsets) => invoke<void>("call_card_insets", { insets }),
  callPageSize: (width: number, height: number) => invoke<void>("call_page_size", { width, height }),
  focusCallWindow: () => invoke<void>("focus_call_window"),
  closeCallWindow: () => invoke<void>("close_call_window"),
  callWindowState: (conversation: string | null) => invoke<void>("call_window_state", { conversation }),
  audioOutputs: () => invoke<{ id: number; name: string; current: boolean }[]>("audio_outputs"),
  setAudioOutput: (id: number) => invoke<void>("set_audio_output", { id }),
  forwardMessage: (key: string, message: string, target: string, note: string | null) => invoke<void>("forward_message", { key, message, target, note }),
  calendarPeople: (account: string, term: string) => invoke<Attendee[]>("calendar_people", { account, term }),
  /** You (first) and `people`: when each is busy between `from` and `to` (UTC iCalendar times). */
  calendarFreeBusy: (account: string, people: string[], from: string, to: string) => invoke<FreeBusy[]>("calendar_free_busy", { account, people, from, to }),
  conversationLink: (key: string) => invoke<string>("conversation_link", { key }),
  shared: (key: string, kind: "media" | "files" | "links", before: number | null) => invoke<SharedItem[]>("shared", { key, kind, before }),
  /** Messages in the local index, or null when there's no index (keychain unavailable). */
  searchStatus: () => invoke<number | null>("search_status"),
  messages: async (key: string) => (await invoke<MessageWire[]>("messages", { key })).map(toMessage),
  loginMethods: (homeserver: string) => invoke<LoginMethods>("login_methods", { homeserver }),
  loginPassword: (homeserver: string, username: string, password: string) =>
    invoke<AccountWire>("login_password", { homeserver, username, password }),
  loginSso: (homeserver: string, identityProvider: string | null) => invoke<AccountWire>("login_sso", { homeserver, identityProvider }),
  loginOauth: (homeserver: string) => invoke<AccountWire>("login_oauth", { homeserver }),
  loginTalk: (server: string) => invoke<AccountWire>("login_talk", { server }),
  /** ntfy: watch these topics on the server; the token is optional. */
  loginNtfy: (server: string, topics: string[], token: string | null) => invoke<AccountWire>("login_ntfy", { server, topics, token }),
  /** Meshtastic: a radio on a USB port, over Bluetooth, or a node on the network ("192.168.1.20", port 4403). */
  loginMesh: (link: RadioLink) => invoke<AccountWire>("login_mesh", { link }),
  /** MeshCore: a radio with MeshCore's companion firmware, on USB, Bluetooth or the network (port 5000). */
  loginMeshcore: (link: RadioLink) => invoke<AccountWire>("login_meshcore", { link }),
  /** Mattermost: what the server is and how one signs in. */
  mattermostServer: (server: string) => invoke<MattermostServer>("mattermost_server", { server }),
  /** `mfa`: the 2FA code, once an error containing "mfa: " asked for it. */
  loginMattermost: (server: string, login: string, password: string, mfa: string | null) => invoke<AccountWire>("login_mattermost", { server, login, password, mfa }),
  loginMattermostToken: (server: string, token: string) => invoke<AccountWire>("login_mattermost_token", { server, token }),
  /** Zulip: what the organisation's server is and how one signs in. */
  zulipServer: (server: string) => invoke<ZulipServer>("zulip_server", { server }),
  loginZulip: (server: string, username: string, password: string) => invoke<AccountWire>("login_zulip", { server, username, password }),
  loginZulipKey: (server: string, email: string, key: string) => invoke<AccountWire>("login_zulip_key", { server, email, key }),
  /** Single sign-on in a window of Trixcomm's (`loginUrl` from the server's info). */
  loginZulipSso: (server: string, loginUrl: string) => invoke<AccountWire>("login_zulip_sso", { server, loginUrl }),
  loginMattermostSso: (server: string, service: string) => invoke<AccountWire>("login_mattermost_sso", { server, service }),
  /** Radios of this kind nearby over Bluetooth, by name (takes a few seconds). */
  meshBluetoothScan: (protocol: "mesh" | "meshcore") => invoke<string[]>("mesh_bluetooth_scan", { protocol }),
  /** Meshtastic: the way to a node and back. */
  meshTraceroute: (account: string, node: string) => invoke<MeshRoute>("mesh_traceroute", { account, node }),
  /** Meshtastic: asks a node where it is; null when it doesn't share that. */
  meshAskPosition: (account: string, node: string) => invoke<[number, number] | null>("mesh_ask_position", { account, node }),
  meshAskTelemetry: (account: string, node: string) => invoke<MeshTelemetry>("mesh_ask_telemetry", { account, node }),
  /** Fixes the radio's position; null takes it away. */
  meshSetPosition: (account: string, position: [number, number] | null) => invoke<void>("mesh_set_position", { account, position }),
  /** Who may administer the radio (their radios' public keys), and whether it's managed. */
  meshSetAdmin: (account: string, keys: string[], managed: boolean) => invoke<void>("mesh_set_admin", { account, keys, managed }),
  meshRemoteOpen: (account: string, node: string) => invoke<MeshRemoteNode>("mesh_remote_open", { account, node }),
  meshRemoteRename: (account: string, node: string, longName: string, shortName: string) => invoke<void>("mesh_remote_rename", { account, node, longName, shortName }),
  meshRemoteSetLora: (account: string, node: string, region: string, preset: string, hopLimit: number) => invoke<void>("mesh_remote_set_lora", { account, node, region, preset, hopLimit }),
  meshRemoteSetPosition: (account: string, node: string, latitude: number, longitude: number) => invoke<void>("mesh_remote_set_position", { account, node, latitude, longitude }),
  meshRemoteReboot: (account: string, node: string) => invoke<void>("mesh_remote_reboot", { account, node }),
  /** MeshCore: the location the radio announces; null takes it away. */
  meshcoreSetLocation: (account: string, position: [number, number] | null) => invoke<void>("meshcore_set_location", { account, position }),
  meshcoreSetPermissions: (account: string, permissions: MeshCorePermissions) => invoke<void>("meshcore_set_permissions", { account, permissions }),
  /** Logs in to a repeater or room server; `remember`: again at each connect. */
  meshcoreLogin: (account: string, contact: string, password: string, remember: boolean) => invoke<void>("meshcore_login", { account, contact, password, remember }),
  meshcoreLogout: (account: string, contact: string) => invoke<void>("meshcore_logout", { account, contact }),
  meshcoreRemembered: (account: string, contact: string) => invoke<boolean>("meshcore_remembered", { account, contact }),
  /** A command for a repeater (its CLI); its reply. */
  meshcoreCli: (account: string, contact: string, command: string) => invoke<string>("meshcore_cli", { account, contact, command }),
  meshcoreStatus: (account: string, contact: string) => invoke<MeshCoreStatus>("meshcore_status", { account, contact }),
  /** What a contact may ask for (battery 1, location 2, sensors 4) when "who may ask" is the contacts you allow. */
  meshcoreContactPermissions: (account: string, contact: string) => invoke<number>("meshcore_contact_permissions", { account, contact }),
  meshcoreSetContactPermissions: (account: string, contact: string, permissions: number) => invoke<void>("meshcore_set_contact_permissions", { account, contact, permissions }),
  meshcoreTelemetry: (account: string, contact: string) => invoke<MeshCoreReading[]>("meshcore_telemetry", { account, contact }),
  /** A MeshCore radio's channels. */
  meshcoreSettings: (account: string) => invoke<MeshCoreSettings>("meshcore_settings", { account }),
  /** Adds "#name" (a hashtag channel), a channel with a key you were given (hex), or a new private one. */
  meshcoreAddHeard: (account: string, prefix: string) => invoke<void>("meshcore_add_heard", { account, prefix }),
  meshcoreAddContactLink: (account: string, link: string) => invoke<string>("meshcore_add_contact_link", { account, link }),
  meshcoreAddChannel: (account: string, name: string, secret: string | null) => invoke<number>("meshcore_add_channel", { account, name, secret }),
  meshcoreRemoveChannel: (account: string, index: number) => invoke<void>("meshcore_remove_channel", { account, index }),
  /** Announces the radio on the mesh, so others can add it as a contact. */
  meshcoreAdvert: (account: string) => invoke<void>("meshcore_advert", { account }),
  /** The USB serial ports a Meshtastic radio could be on. */
  meshPorts: () => invoke<string[]>("mesh_ports"),
  /** A Meshtastic radio's settings: region, preset, hops and channels. */
  meshSettings: (account: string) => invoke<MeshSettings>("mesh_settings", { account }),
  /** Region, preset and hops; the radio restarts to apply them. */
  meshSetLora: (account: string, region: string, preset: string, hopLimit: number) => invoke<void>("mesh_set_lora", { account, region, preset, hopLimit }),
  /** Adds a channel (index null: first free slot) or changes one; a new private or the public key on request. */
  meshSaveChannel: (account: string, index: number | null, name: string, newKey: boolean, publicKey: boolean) =>
    invoke<number>("mesh_save_channel", { account, index, name, newKey, public: publicKey }),
  meshRemoveChannel: (account: string, index: number) => invoke<void>("mesh_remove_channel", { account, index }),
  /** A link (and QR code as SVG) that adds this channel to another radio. */
  meshShareChannel: (account: string, index: number) => invoke<[string, string | null]>("mesh_share_channel", { account, index }),
  meshPreviewLink: (account: string, url: string) => invoke<MeshLinkPreview>("mesh_preview_link", { account, url }),
  meshJoinLink: (account: string, url: string, useItsRadioSettings: boolean) => invoke<string[]>("mesh_join_link", { account, url, useItsRadioSettings }),
  signOut: (account: string) => invoke<void>("sign_out", { account }),
  /** Resolves to the new message's id. */
  send: (key: string, m: Outgoing) =>
    invoke<string>("send", { key, text: m.text, emote: !!m.emote, replyTo: m.replyTo ?? null, threadRoot: m.threadRoot ?? null, mentions: m.mentions ?? [], html: m.html ?? null, msgtype: m.msgtype ?? null, emotes: m.emotes ?? null }),
  members: (key: string) => invoke<Member[]>("members", { key }),
  runCommand: (key: string, name: string, args: string) => invoke<CommandOutput>("run_command", { key, name, args }),
  pickFiles: () => invoke<PickedFile[]>("pick_files"),
  describeFiles: (paths: string[]) => invoke<PickedFile[]>("describe_files", { paths }),
  filePreview: (path: string) => invoke<number[]>("file_preview", { path }),
  /** `threadRoot`: into that thread (Matrix; elsewhere to the chat); `replyTo`: as a reply to it. */
  sendFilePaths: (key: string, paths: string[], caption: string | null, thumb: VideoThumb | null = null, threadRoot: string | null = null, replyTo: string | null = null) =>
    invoke<void>("send_file_paths", { key, paths, caption, thumb, threadRoot, replyTo }),
  sendFileBytes: (key: string, name: string, mime: string | null, data: number[], caption: string | null, thumb: VideoThumb | null = null, threadRoot: string | null = null, replyTo: string | null = null) =>
    invoke<void>("send_file_bytes", { key, name, mime, data, caption, thumb, threadRoot, replyTo }),
  focus: (key: string | null) => invoke<void>("focus", { key }),
  markUnread: (key: string) => invoke<void>("mark_unread", { key }),
  markRead: (key: string) => invoke<void>("mark_read", { key }),
  setFavourite: (key: string, value: boolean) => invoke<void>("set_favourite", { key, value }),
  setHistoryVisibility: (key: string, visibility: string) => invoke<void>("set_history_visibility", { key, visibility }),
  setPermission: (key: string, permission: string, level: number) => invoke<void>("set_permission", { key, permission, level }),
  setServerAcl: (key: string, allow: string[], deny: string[]) => invoke<void>("set_server_acl", { key, allow, deny }),
  setTeamRoom: (team: string, room: string, add: boolean) => invoke<void>("set_team_room", { team, room, add }),
  setTeamOrder: (team: string, order: string | null) => invoke<void>("set_team_order", { team, order }),
  enableEncryption: (key: string) => invoke<void>("enable_encryption", { key }),
  /** "restricted": members of the team(s) the room is in can join. */
  setJoinRule: (key: string, rule: "public" | "invite" | "restricted") => invoke<void>("set_join_rule", { key, rule }),
  setRoomAlias: (key: string, name: string) => invoke<string>("set_room_alias", { key, name }),
  setArchived: (key: string, value: boolean) => invoke<void>("set_archived", { key, value }),
  loadOlder: (key: string, limit: number | null = null) => invoke<boolean>("load_older", { key, limit }),
  /** First loaded message at/after `ts` (ms) and the oldest loaded time, for /jumptodate. */
  messageContext: async (key: string, message: string) => (await invoke<MessageWire[]>("message_context", { key, message })).map(toMessage),
  /** The pinned messages, the latest pinned first. */
  pinnedMessages: async (key: string) => (await invoke<MessageWire[]>("pinned_messages", { key })).map(toMessage),
  setPinned: (key: string, message: string, pinned: boolean) => invoke<void>("set_pinned", { key, message, pinned }),
  messageAt: (key: string, ts: number) => invoke<[string | null, number | null]>("message_at", { key, ts }),
  loadThread: (key: string, root: string) => invoke<void>("load_thread", { key, root }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  /** A newer version on GitHub Releases, or null (fails in development builds). */
  checkUpdate: () => invoke<UpdateInfo | null>("check_update"),
  /** Installed from the Microsoft Store: the Store updates it (Windows). */
  storeInstall: () => invoke<boolean>("store_install"),
  /** Downloads and installs it, then restarts; progress as "trix://update-progress" (0–100). */
  installUpdate: () => invoke<void>("install_update"),
  openCall: (key: string, title: string) => invoke<void>("open_call", { key, title }),
  setPresence: (account: string, presence: string, status: string | null) => invoke<void>("set_presence", { account, presence, status }),
  acceptInvite: (key: string) => invoke<void>("accept_invite", { key }),
  /** A QR code in a picture: its text ("" if unreadable), or null. */
  qrInMedia: (account: string, media: string) => invoke<string | null>("qr_in_media", { account, media }),
  /** Leave a chat, or decline an invite. */
  leave: (key: string) => invoke<void>("leave", { key }),
  searchUsers: (account: string, term: string) => invoke<Member[]>("search_users", { account, term }),
  /** A room; `space`: a team; `team`: a channel in that team (its room id). */
  createRoom: (account: string, room: { name: string; topic: string | null; public: boolean; encrypted: boolean; alias: string | null; invite: string[]; space?: boolean; team?: string | null }) =>
    invoke<CommandOutput>("create_room", { account, room }),
  /** macOS: the system spell checker's correction for the last word of `text`. */
  spellSuggestion: (text: string) => invoke<string | null>("spell_suggestion", { text }),
  threads: (key: string, mine: boolean) => invoke<ThreadInfo[]>("threads", { key, mine }),
  identityWarnings: (key: string) => invoke<IdentityWarning[]>("identity_warnings", { key }),
  acceptIdentity: (account: string, userId: string) => invoke<void>("accept_identity", { account, userId }),
  createChat: (account: string, users: string[], name: string | null) => invoke<CommandOutput>("create_chat", { account, users, name }),
  roomPreview: (account: string, address: string, via: string[]) => invoke<DirectoryRoom>("room_preview", { account, address, via }),
  knock: (account: string, address: string, via: string | null = null) => invoke<void>("knock", { account, address, via }),
  joinRoom: (account: string, address: string, via: string | null = null) => invoke<CommandOutput>("join_room", { account, address, via }),
  directory: (account: string, server: string, term: string, spaces: boolean) =>
    invoke<DirectoryRoom[]>("directory", { account, server: server || null, term, spaces }),
  /** An account's custom emoji (its server's own, or a Matrix account's packs). */
  customEmoji: (account: string) => invoke<PackImage[]>("custom_emoji", { account }),
  spaceRooms: (account: string, space: string) => invoke<DirectoryRoom[]>("space_rooms", { account, space }),
  homeServer: (account: string) => invoke<string | null>("home_server", { account }),
  securityPage: (account: string) => invoke<string | null>("security_page", { account }),
  canTranslate: (account: string) => invoke<boolean>("can_translate", { account }),
  translate: (account: string, text: string, to: string) => invoke<{ text: string; from: string | null }>("translate", { account, text, to }),
  toggleReaction: (key: string, target: string, emoji: string) => invoke<void>("toggle_reaction", { key, target, emoji }),
  editMessage: (key: string, target: string, text: string) => invoke<void>("edit_message", { key, target, text }),
  deleteMessage: (key: string, target: string) => invoke<void>("delete_message", { key, target }),
  profile: (account: string, userId: string) => invoke<Profile>("profile", { account, userId }),
  roomDetails: (key: string) => invoke<RoomDetails>("room_details", { key }),
  updateRoom: (key: string, change: { name?: string; topic?: string }) => invoke<void>("update_room", { key, name: change.name ?? null, topic: change.topic ?? null }),
  pickImageFile: () => invoke<string | null>("pick_image_file"),
  setRoomMemberAvatar: (key: string, png: string) => invoke<void>("set_room_member_avatar", { key, png }),
  setRoomAvatar: (key: string, png: string) => invoke<void>("set_room_avatar", { key, png }),
  setNotificationLevel: (key: string, level: string) => invoke<void>("set_notification_level", { key, level }),
  inviteUser: (key: string, userId: string) => invoke<void>("invite_user", { key, userId }),
  setTyping: (key: string, typing: boolean) => invoke<void>("set_typing", { key, typing }),
  saveMedia: (account: string, media: string, name: string) => invoke<boolean>("save_media", { account, media, name }),
  openMedia: (account: string, media: string, name: string) => invoke<void>("open_media", { account, media, name }),
  setNotifyPrefs: (prefs: NotifyPrefs, sounds: Sounds) => invoke<void>("set_notify_prefs", { prefs, sounds }),
  testNotification: (kind: "message" | "mention" | "call", title: string, body: string) => invoke<void>("test_notification", { kind, title, body }),
  setCloseToTray: (enabled: boolean, openLabel: string, quitLabel: string) => invoke<void>("set_close_to_tray", { enabled, openLabel, quitLabel }),
  autostart: () => invoke<boolean>("autostart"),
  setAutostart: (enabled: boolean) => invoke<void>("set_autostart", { enabled }),
  idleSeconds: () => invoke<number | null>("idle_seconds"),
  setTrayUnread: (count: number, tooltip: string) => invoke<void>("set_tray_unread", { count, tooltip }),
  setPrivacy: (shareReceipts: boolean, shareTyping: boolean) => invoke<void>("set_privacy", { shareReceipts, shareTyping }),
  setDisplayName: (account: string, name: string) => invoke<void>("set_display_name", { account, name }),
  setAvatar: (account: string, png: string) => invoke<void>("set_avatar", { account, png }),
  devices: (account: string) => invoke<DeviceInfo[]>("devices", { account }),
  renameDevice: (account: string, deviceId: string, name: string) => invoke<void>("rename_device", { account, deviceId, name }),
  contactInfos: (account: string) => invoke<{ medium: string; address: string }[]>("contact_infos", { account }),
  removeContactInfo: (account: string, medium: string, address: string) => invoke<void>("remove_contact_info", { account, medium, address }),
  addEmailStart: (account: string, email: string) => invoke<string>("add_email_start", { account, email }),
  addEmailFinish: (account: string, token: string, auth: DeviceAuth) => invoke<SignOutDevice>("add_email_finish", { account, token, auth }),
  signOutDevice: (account: string, deviceId: string, auth: DeviceAuth) => invoke<SignOutDevice>("sign_out_device", { account, deviceId, auth }),
  serverKeywords: () => invoke<string[]>("server_keywords"),
  syncKeywords: (keywords: string[]) => invoke<void>("sync_keywords", { keywords }),
  userDevices: (account: string, userId: string) => invoke<DeviceInfo[]>("user_devices", { account, userId }),
  setIgnored: (account: string, userId: string, ignored: boolean) => invoke<void>("set_ignored", { account, userId, ignored }),
  startVerification: (account: string, userId: string, deviceId: string | null = null) => invoke<void>("start_verification", { account, userId, deviceId }),
  scanVerificationQr: (v: Verification, data: number[]) => invoke<void>("scan_verification_qr", { account: v.account, userId: v.userId, flowId: v.flowId, data }),
  verificationAction: (v: Verification, action: VerificationAction) => invoke<void>("verification_action", { account: v.account, userId: v.userId, flowId: v.flowId, action }),
  securityStatus: (account: string) => invoke<SecurityStatus>("security_status", { account }),
  recover: (account: string, recoveryKey: string) => invoke<SecurityStatus>("recover", { account, recoveryKey }),
};

export interface BackendEvents {
  accounts: (orgs: Org[]) => void;
  conversations: (convs: Conversation[]) => void;
  removed: (keys: string[]) => void;
  messages: (msgs: { key: string; message: Message }[]) => void;
  restored: () => void;
  accountError: (userId: string, error: string) => void;
  connection: (account: string, connection: Connection) => void;
  teams: (teams: TeamView[]) => void;
  activity: (items: ActivityItem[]) => void;
  verification: (v: Verification) => void;
  upload: (p: UploadProgress) => void;
}

/** Result of a command; `text` is set when the UI should word it in its own language. */
export interface CommandOutput {
  message: string;
  open: string | null;
  text: { key: string; args: Record<string, string> } | null;
}

/** Custom emoji / sticker pack (MSC2545). */
export interface ImagePack {
  name: string;
  images: { shortcode: string; url: string; body: string | null; emoticon: boolean; sticker: boolean }[];
}
export type PackImage = ImagePack["images"][number];

export interface SharedItem {
  message: string;
  senderName: string;
  fromMe: boolean;
  at: number;
  media: { id: string; kind: "image" | "video" | "audio" | "file" | "sticker"; name: string; mime: string | null } | null;
  links: string[];
  text: string;
}

export interface UpdateInfo {
  version: string;
  /** The release's notes (Markdown). */
  notes: string | null;
}

/** An account's link to its server. */
export interface Connection {
  /** Synced at least once this run, so its chat list is the server's. */
  connected: boolean;
  /** Why the server can't be reached right now. */
  error: string | null;
}

export interface UploadProgress {
  conversation: string;
  name: string;
  sent: number;
  total: number;
}

export interface CallSignal {
  conversation: string;
  eventType: string;
  /** JSON text of the event content. */
  content: string;
  sender: string;
  fromMe: boolean;
  ageMs: number;
}

export interface PollView {
  question: string;
  /** [answer id, text, votes] */
  answers: [string, string, number][];
  maxSelections: number;
  disclosed: boolean;
  ended: boolean;
  mine: string[];
  voters: number;
  ours: boolean;
}

/** Fires with (conversation, poll id) when someone votes in or ends a poll. */
export const onPollChanged = (cb: (conversation: string, poll: string) => void) => listen<[string, string]>("trix://poll", (e) => cb(...e.payload));

/** 1:1 call events (m.call.*) for the call engine in calls.ts. */
export const onCallSignal = (cb: (sig: CallSignal) => void) => listen<CallSignal>("trix://call", (e) => cb(e.payload));

/** Fired on window when the signed-in accounts change or one reconnects, e.g. so failed pictures retry. */
export const ACCOUNTS_CHANGED = "Trixcomm:accounts";

export async function subscribe(on: BackendEvents): Promise<UnlistenFn> {
  const offs = await Promise.all([
    listen<AccountWire[]>("trix://accounts", (e) => { on.accounts(e.payload.map(toOrg)); window.dispatchEvent(new Event(ACCOUNTS_CHANGED)); }),
    listen<ConversationWire[]>("trix://conversations", (e) => on.conversations(e.payload.map(toConversation))),
    listen<string[]>("trix://removed", (e) => on.removed(e.payload)),
    listen<MessageWire[]>("trix://messages", (e) => on.messages(e.payload.map((m) => ({ key: m.conversation, message: toMessage(m) })))),
    listen("trix://restored", () => on.restored()),
    listen<TeamView[]>("trix://teams", (e) => on.teams(e.payload)),
    listen<ActivityItem[]>("trix://activity", (e) => on.activity(e.payload)),
    listen<Verification>("trix://verification", (e) => on.verification(e.payload)),
    listen<UploadProgress>("trix://upload", (e) => on.upload(e.payload)),
    listen<[string, string]>("trix://account-error", (e) => on.accountError(...e.payload)),
    listen<[string, Connection]>("trix://connection", (e) => {
      on.connection(...e.payload);
      if (e.payload[1].connected && !e.payload[1].error) window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
    }),
  ]);
  return () => offs.forEach((off) => off());
}
