// The search syntax in the UI, matching the core's (trix_core::query): plain words start a word,
// "exact phrases", *wildcards* within a word, #hashtags, from:sender (van: in Dutch, from:me for
// your own); optionally matching case.

/** A #hashtag, by the core's rule (trix_core::hashtags): not inside a word or link, at least two
 *  characters with a letter among them, and not a room address (#room:server). */
export const HASHTAG = String.raw`(?<![\p{L}\p{N}_#&/])#((?=[\p{N}_-]*\p{L})[\p{L}\p{N}_][\p{L}\p{N}_-]*[\p{L}\p{N}_])(?!-*[\p{L}\p{N}_]|:[\p{L}\p{N}])`;

export interface ParsedQuery {
  words: string[];
  phrases: string[];
  globs: RegExp[];
  tags: string[];
  /** Senders (from:), lowercased. */
  from: string[];
  matchCase: boolean;
}

/** `from:` or `van:` at the start of a word: the rest is a sender's name. */
const SENDER = /^(from|van):/i;
const ME = ["me", "mij", "ik"];

const WORD = /[\p{L}\p{N}]+/gu;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function parseQuery(input: string, matchCase = false): ParsedQuery {
  const norm = (s: string) => (matchCase ? s : s.toLowerCase());
  const q: ParsedQuery = { words: [], phrases: [], globs: [], tags: [...input.matchAll(new RegExp(HASHTAG, "gu"))].map((m) => m[1]!.toLowerCase()), from: [], matchCase };
  // from: right before a quote: the quoted part is the sender's name, not a phrase.
  let senderNext = false;
  input.replace(/[“”„]/g, '"').split('"').forEach((part, i) => {
    if (i % 2 === 1) {
      const phrase = part.trim().split(/\s+/).join(" ");
      if (phrase) (senderNext ? q.from : q.phrases).push(senderNext ? phrase.toLowerCase() : norm(phrase));
      senderNext = false;
      return;
    }
    const tokens = part.split(/\s+/).filter(Boolean);
    senderNext = part.endsWith(":") && SENDER.test(tokens[tokens.length - 1] ?? "") && (tokens[tokens.length - 1] ?? "").replace(SENDER, "") === "";
    for (const token of tokens) {
      if (SENDER.test(token)) {
        const name = token.replace(SENDER, "");
        if (name) q.from.push(name.toLowerCase());
        continue;
      }
      if (token.includes("*")) {
        const pattern = norm([...token].filter((c) => c === "*" || /[\p{L}\p{N}]/u.test(c)).join(""));
        if (/[\p{L}\p{N}]/u.test(pattern)) q.globs.push(new RegExp(`^${pattern.split("*").map(escape).join("[\\p{L}\\p{N}]*")}$`, "u"));
      } else {
        q.words.push(...(norm(token).match(WORD) ?? []));
      }
    }
  });
  return q;
}

export function queryMatches(q: ParsedQuery, text: string): boolean {
  const norm = q.matchCase ? text : text.toLowerCase();
  const words = norm.match(WORD) ?? [];
  const tags = q.tags.length ? [...text.matchAll(new RegExp(HASHTAG, "gu"))].map((m) => m[1]!.toLowerCase()) : [];
  return q.phrases.every((p) => norm.includes(p))
    && q.globs.every((g) => words.some((w) => g.test(w)))
    && q.words.every((t) => words.some((w) => ([...t].length <= 2 ? w === t : w.startsWith(t))))
    && q.tags.every((t) => tags.includes(t));
}

/** Is a message from the sender(s) asked for? Each word of a from: name starts a word of theirs. */
export function senderMatches(q: ParsedQuery, sender: string, fromMe: boolean): boolean {
  const words = sender.toLowerCase().match(WORD) ?? [];
  return q.from.every((f) => (ME.includes(f) ? fromMe : (f.match(WORD) ?? []).every((w) => words.some((n) => n.startsWith(w)))));
}

/** What to mark in a result: the first phrase, or else the longest plain part of the first word. */
export function markTerm(input: string): string {
  // Not the sender's name (from:anna, from:"Anna de Vries").
  input = input.replace(/(?:^|\s)(?:from|van):(?:"[^"]*"|\S*)/gi, " ");
  const phrase = /["“]([^"”]+)["”]/.exec(input)?.[1]?.trim();
  if (phrase) return phrase;
  const first = input.trim().split(/\s+/)[0] ?? "";
  return first.split("*").sort((a, b) => b.length - a.length)[0] ?? "";
}
