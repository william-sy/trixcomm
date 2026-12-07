// A song's cover for the player: the picture inside the file (an MP3's ID3 tag, a FLAC picture
// block), or else an image beside it in the folder named the usual way (cover.jpg, folder.png,
// front, album, AlbumArt…).
import type { CloudFile } from "./types";

const FOLDER_COVER = /^(cover|folder|front|album|albumart[^.]*)\.(jpe?g|png|webp)$/i;

/** The folder's cover image among `files` (the song's neighbours), if there is one. */
export function folderCover(files: CloudFile[]): CloudFile | undefined {
  return files.find((f) => !f.dir && FOLDER_COVER.test(f.name));
}

/** The picture inside a song, as a blob; null when it has none (or it's a kind not read here). */
export function embeddedArt(buf: ArrayBuffer): Blob | null {
  const b = new Uint8Array(buf);
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return id3(b);
  if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) return flac(b);
  return null;
}

const syncsafe = (b: Uint8Array, at: number) => ((b[at]! & 0x7f) << 21) | ((b[at + 1]! & 0x7f) << 14) | ((b[at + 2]! & 0x7f) << 7) | (b[at + 3]! & 0x7f);
const u32 = (b: Uint8Array, at: number) => ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
const latin1 = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/** ID3v2.2–2.4: the first APIC (or v2.2 PIC) frame, the front cover preferred. */
function id3(b: Uint8Array): Blob | null {
  const version = b[3]!;
  const end = Math.min(b.length, 10 + syncsafe(b, 6));
  let at = 10;
  // An extended header comes first when flagged.
  if (b[5]! & 0x40) at += version === 4 ? syncsafe(b, 10) : u32(b, 10) + 4;
  let found: Blob | null = null;
  while (at + 10 < end) {
    const v22 = version === 2;
    const id = latin1(b, at, at + (v22 ? 3 : 4));
    const size = v22 ? (b[at + 3]! << 16) + (b[at + 4]! << 8) + b[at + 5]! : version === 4 ? syncsafe(b, at + 4) : u32(b, at + 4);
    const body = at + (v22 ? 6 : 10);
    if (!size || !/^[A-Z0-9]+$/.test(id)) break;
    if (id === "APIC" || id === "PIC") {
      const pic = picture(b, body, body + size, v22);
      if (pic && (pic.front || !found)) found = pic.blob;
      if (pic?.front) break;
    }
    at = body + size;
  }
  return found;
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
  at += 1;
  // The description ends with a nul (two for UTF-16).
  if (encoding === 1 || encoding === 2) {
    while (at + 1 < to && (b[at] !== 0 || b[at + 1] !== 0)) at += 2;
    at += 2;
  } else {
    while (at < to && b[at] !== 0) at += 1;
    at += 1;
  }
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
