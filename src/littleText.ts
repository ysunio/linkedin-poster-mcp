/**
 * LinkedIn's Posts API `commentary` field is parsed as "little text format".
 * Reserved characters that are not escaped can cause the post to be silently
 * truncated or rejected, e.g. a "(" in the text cuts everything after it.
 *
 * Reserved: \ | { } @ [ ] ( ) < > # * _ ~
 * Docs: https://learn.microsoft.com/linkedin/compliance/integrations/shares/little-text-format
 */

const RESERVED = /[\\|{}@[\]()<>#*_~]/g;

export function escapeLittleText(text: string): string {
  return text.replace(RESERVED, (ch) => `\\${ch}`);
}

// A hashtag is "#" + word chars, at start of text or after whitespace/punctuation that isn't part of a word.
const HASHTAG = /(^|[^\p{L}\p{N}_&\\/])#([\p{L}\p{N}_]*[\p{L}][\p{L}\p{N}_]*)/gu;

/**
 * Convert plain user text into safe little-text commentary:
 *  - all reserved characters are escaped so the text is published verbatim
 *  - `#hashtags` are turned into real LinkedIn hashtags (`{hashtag|\#|tag}`) unless disabled
 */
export function toCommentary(text: string, opts: { hashtags?: boolean } = {}): string {
  const hashtags = opts.hashtags ?? true;
  if (!hashtags) return escapeLittleText(text);

  let out = "";
  let last = 0;
  for (const m of text.matchAll(HASHTAG)) {
    const prefix = m[1] ?? "";
    const tag = m[2] ?? "";
    const start = m.index ?? 0;
    out += escapeLittleText(text.slice(last, start) + prefix);
    out += `{hashtag|\\#|${escapeLittleText(tag)}}`;
    last = start + m[0].length;
  }
  out += escapeLittleText(text.slice(last));
  return out;
}

/** Extract hashtags (without "#") from plain text — handy for previews. */
export function extractHashtags(text: string): string[] {
  return [...text.matchAll(HASHTAG)].map((m) => m[2] ?? "").filter(Boolean);
}
