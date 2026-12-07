// What a song tells about itself, for the player: its cover (the picture inside the file, an
// MP3's ID3 tag or a FLAC picture block, or else an image beside it named the usual way:
// cover.jpg, folder.png, front, album, AlbumArt…), its title, artist and album, and its lyrics
// (ID3 USLT text, or SYLT / LRC lines with times, which then follow the song).
import type { CloudFile } from "./types";

const FOLDER_COVER = /^(cover|folder|front|album|albumart[^.]*)\.(jpe?g|png|webp)$/i;

/** The folder's cover image among `files` (the song's neighbours), if there is one. */
export function folderCover(files: CloudFile[]): CloudFile | undefined {
  return files.find((f) => !f.dir && FOLDER_COVER.test(f.name));
}

/** A line of lyrics with its time (milliseconds), when the song gives times. */
export interface TimedLine { at: number; text: string }

export interface SongTags {
  art?: Blob;
  title?: string;
  artist?: string;
  album?: string;
  /** Lyrics as text (section markers like "[Verse 1]" kept), or lines with times. */
  lyrics?: string;
  timed?: TimedLine[];
}

/** What's in a song's tags (MP3 ID3v2, FLAC pictures); empty for other kinds. */
export function songTags(buf: ArrayBuffer): SongTags {
  const b = new Uint8Array(buf);
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return id3(b);
  if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) return { art: flac(b) ?? undefined };
  return {};
}

/** Just the picture inside a song (kept for callers that only want the cover). */
export const embeddedArt = (buf: ArrayBuffer): Blob | null => songTags(buf).art ?? null;

const syncsafe = (b: Uint8Array, at: number) => ((b[at]! & 0x7f) << 21) | ((b[at + 1]! & 0x7f) << 14) | ((b[at + 2]! & 0x7f) << 7) | (b[at + 3]! & 0x7f);
const u32 = (b: Uint8Array, at: number) => ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
const latin1 = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** Text in one of ID3's encodings: 0 Latin-1, 1 UTF-16 with BOM, 2 UTF-16BE, 3 UTF-8. */
function decode(b: Uint8Array, encoding: number): string {
  if (encoding === 1 || encoding === 2) {
    const le = encoding === 1 ? !(b[0] === 0xfe && b[1] === 0xff) : false;
    const bom = encoding === 1 && (b[0] === 0xff || b[0] === 0xfe) ? 2 : 0;
    return new TextDecoder(le ? "utf-16le" : "utf-16be").decode(b.subarray(bom));
  }
  return new TextDecoder(encoding === 3 ? "utf-8" : "iso-8859-1").decode(b);
}

/** Where the text that starts at `at` ends (its nul: two bytes for UTF-16), and where the next part starts. */
function terminated(b: Uint8Array, at: number, to: number, encoding: number): [number, number] {
  if (encoding === 1 || encoding === 2) {
    let i = at;
    while (i + 1 < to && (b[i] !== 0 || b[i + 1] !== 0)) i += 2;
    return [i, Math.min(to, i + 2)];
  }
  let i = at;
  while (i < to && b[i] !== 0) i += 1;
  return [i, Math.min(to, i + 1)];
}

const clean = (s: string) => s.replace(/\0+$/g, "").split("\0")[0]!.trim() || undefined;

/** ID3v2.2–2.4: cover (front preferred), title, artist, album, lyrics. */
function id3(b: Uint8Array): SongTags {
  const version = b[3]!;
  const end = Math.min(b.length, 10 + syncsafe(b, 6));
  const v22 = version === 2;
  let at = 10;
  // An extended header comes first when flagged.
  if (b[5]! & 0x40) at += version === 4 ? syncsafe(b, 10) : u32(b, 10) + 4;
  const tags: SongTags = {};
  let front = false;
  while (at + (v22 ? 6 : 10) < end) {
    const id = latin1(b, at, at + (v22 ? 3 : 4));
    const size = v22 ? (b[at + 3]! << 16) + (b[at + 4]! << 8) + b[at + 5]! : version === 4 ? syncsafe(b, at + 4) : u32(b, at + 4);
    const body = at + (v22 ? 6 : 10);
    const to = Math.min(end, body + size);
    if (!size || !/^[A-Z0-9]+$/.test(id)) break;
    const text = () => clean(decode(b.subarray(body + 1, to), b[body]!));
    if ((id === "APIC" || id === "PIC") && !front) {
      const pic = picture(b, body, to, v22);
      if (pic) { tags.art = pic.blob; front = pic.front; }
    } else if (id === "TIT2" || id === "TT2") tags.title ??= text();
    else if (id === "TPE1" || id === "TP1") tags.artist ??= text();
    else if (id === "TALB" || id === "TAL") tags.album ??= text();
    else if ((id === "USLT" || id === "ULT") && !tags.lyrics) {
      const encoding = b[body]!;
      const [, start] = terminated(b, body + 4, to, encoding); // after the language and description
      const lyrics = decode(b.subarray(start, to), encoding).replace(/\0+$/g, "").replace(/\r\n?/g, "\n").trim();
      if (lyrics) tags.lyrics = lyrics;
    } else if ((id === "SYLT" || id === "SLT") && !tags.timed) {
      tags.timed = sylt(b, body, to);
    }
    at = body + size;
  }
  // Lyrics written with LRC times ("[01:23.45] line") follow the song too.
  if (!tags.timed?.length && tags.lyrics) {
    const lrc = parseLrc(tags.lyrics);
    if (lrc.length) tags.timed = lrc;
  }
  if (!tags.timed?.length) delete tags.timed;
  return tags;
}

/** ID3 SYLT: lines with times (only in milliseconds; MPEG frame counts aren't read). */
function sylt(b: Uint8Array, from: number, to: number): TimedLine[] | undefined {
  const encoding = b[from]!;
  if (b[from + 4] !== 2) return undefined;
  let [, at] = terminated(b, from + 6, to, encoding); // after language, format, type and description
  const lines: TimedLine[] = [];
  while (at < to) {
    const [textEnd, next] = terminated(b, at, to, encoding);
    if (next + 4 > to) break;
    lines.push({ at: u32(b, next), text: decode(b.subarray(at, textEnd), encoding).replace(/^\n/, "").trim() });
    at = next + 4;
  }
  return lines.length ? lines.sort((x, y) => x.at - y.at) : undefined;
}

/** "[mm:ss.xx]" times at the start of lines (several per line allowed). */
export function parseLrc(text: string): TimedLine[] {
  const out: TimedLine[] = [];
  for (const line of text.split("\n")) {
    const times = [...line.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    if (!times.length || line.search(/\[\d/) !== 0) continue;
    const words = line.replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, "").trim();
    for (const m of times) out.push({ at: (Number(m[1]) * 60 + Number(m[2]!.replace(":", "."))) * 1000, text: words });
  }
  return out.sort((x, y) => x.at - y.at);
}

function picture(b: Uint8Array, from: number, to: number, v22: boolean): { blob: Blob; front: boolean } | null {
  const encoding = b[from]!;
  let at = from + 1;
  let mime: string;
  if (v22) {
    const format = latin1(b, at, at + 3).toLowerCase();
    mime = format === "png" ? "image/png" : "image/jpeg";
    at += 3;
  } else {
    const nul = b.indexOf(0, at);
    if (nul < 0 || nul >= to) return null;
    mime = latin1(b, at, nul) || "image/jpeg";
    if (!mime.includes("/")) mime = `image/${mime.toLowerCase() === "png" ? "png" : "jpeg"}`;
    at = nul + 1;
  }
  const type = b[at]!;
  [, at] = terminated(b, at + 1, to, encoding);
  if (at >= to) return null;
  return { blob: new Blob([b.slice(at, to)], { type: mime }), front: type === 3 };
}

/** FLAC: a PICTURE metadata block (type 6), the front cover preferred. */
function flac(b: Uint8Array): Blob | null {
  let at = 4;
  let found: Blob | null = null;
  while (at + 4 <= b.length) {
    const last = (b[at]! & 0x80) !== 0;
    const kind = b[at]! & 0x7f;
    const size = (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
    const body = at + 4;
    if (kind === 6 && body + 32 <= b.length) {
      const type = u32(b, body);
      const mimeLen = u32(b, body + 4);
      const mime = latin1(b, body + 8, body + 8 + mimeLen);
      let p = body + 8 + mimeLen;
      p += 4 + u32(b, p); // description
      p += 16; // width, height, depth, colours
      const len = u32(b, p);
      const blob = new Blob([b.slice(p + 4, p + 4 + len)], { type: mime || "image/jpeg" });
      if (type === 3) return blob;
      found ??= blob;
    }
    if (last) break;
    at = body + size;
  }
  return found;
}
