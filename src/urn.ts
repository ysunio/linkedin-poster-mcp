/**
 * Helpers to turn whatever a user/agent pastes (post URL, URN, numeric id,
 * comment permalink) into the canonical URNs that the LinkedIn REST API expects.
 */

export type PostUrnType = "activity" | "share" | "ugcPost";

export interface ResolvedTarget {
  /** URN of the post (activity / share / ugcPost). */
  postUrn: string;
  /** Present when the input pointed at a specific comment. */
  commentUrn?: string;
  /** Present when the comment link pointed at a reply. */
  replyUrn?: string;
}

export interface ParsedCommentUrn {
  /** The thing that was commented on (post URN, or parent comment URN for replies). */
  parentUrn: string;
  commentId: string;
  urn: string;
}

const POST_URN_RE = /^urn:li:(activity|share|ugcPost):(\d+)$/;
const COMMENT_URN_PREFIX = "urn:li:comment:(";

export class InvalidTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTargetError";
  }
}

export function isPostUrn(value: string): boolean {
  return POST_URN_RE.test(value);
}

export function isCommentUrn(value: string): boolean {
  return value.startsWith(COMMENT_URN_PREFIX) && value.endsWith(")");
}

/**
 * Normalises the short form used in LinkedIn web URLs, e.g.
 * `urn:li:comment:(activity:123,456)` → `urn:li:comment:(urn:li:activity:123,456)`.
 * Also handles nested reply URNs.
 */
export function normalizeCommentUrn(raw: string): string {
  let value = raw.trim();
  if (!isCommentUrn(value)) throw new InvalidTargetError(`Not a comment URN: ${raw}`);
  // Expand "activity:123" / "ugcPost:123" / "share:123" that are not already prefixed with urn:li:
  value = value.replace(/(^|[(,])(activity|share|ugcPost):(\d+)/g, "$1urn:li:$2:$3");
  value = value.replace(/(^|[(,])comment:\(/g, "$1urn:li:comment:(");
  return value;
}

/** Splits `urn:li:comment:(<parentUrn>,<id>)` into its parts. */
export function parseCommentUrn(raw: string): ParsedCommentUrn {
  const urn = normalizeCommentUrn(raw);
  const inner = urn.slice(COMMENT_URN_PREFIX.length, -1);
  const lastComma = inner.lastIndexOf(",");
  if (lastComma <= 0) throw new InvalidTargetError(`Malformed comment URN: ${raw}`);
  const parentUrn = inner.slice(0, lastComma);
  const commentId = inner.slice(lastComma + 1);
  if (!/^\d+$/.test(commentId)) throw new InvalidTargetError(`Malformed comment id in URN: ${raw}`);
  if (!isPostUrn(parentUrn) && !isCommentUrn(parentUrn)) {
    throw new InvalidTargetError(`Unsupported parent in comment URN: ${raw}`);
  }
  return { parentUrn, commentId, urn };
}

/** The root post URN of a comment (walks up nested reply URNs). */
export function rootPostOfComment(commentUrn: string): string {
  let parent = parseCommentUrn(commentUrn).parentUrn;
  while (isCommentUrn(parent)) parent = parseCommentUrn(parent).parentUrn;
  return parent;
}

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/**
 * Resolve any supported reference into a post URN (+ optional comment URN).
 *
 * Supported inputs:
 *  - `urn:li:activity:123`, `urn:li:share:123`, `urn:li:ugcPost:123` (also URL-encoded)
 *  - `urn:li:comment:(urn:li:activity:123,456)` or short form `urn:li:comment:(activity:123,456)`
 *  - `https://www.linkedin.com/feed/update/urn:li:activity:123/`
 *  - `https://www.linkedin.com/feed/update/urn:li:activity:123?commentUrn=...&replyUrn=...`
 *  - `https://www.linkedin.com/posts/jane-doe_some-slug-activity-123-AbCd`
 *  - `https://www.linkedin.com/embed/feed/update/urn:li:share:123`
 *  - a bare numeric activity id `7123456789012345678`
 */
export function resolveTarget(input: string): ResolvedTarget {
  const raw = input?.trim();
  if (!raw) throw new InvalidTargetError("A post URL or URN is required.");

  const decoded = safeDecode(raw);

  if (/^\d{10,25}$/.test(decoded)) return { postUrn: `urn:li:activity:${decoded}` };
  if (isPostUrn(decoded)) return { postUrn: decoded };
  if (isCommentUrn(decoded)) {
    const commentUrn = normalizeCommentUrn(decoded);
    return { postUrn: rootPostOfComment(commentUrn), commentUrn };
  }

  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new InvalidTargetError(`Unrecognised post reference: "${input}". Pass a LinkedIn post URL or a URN like urn:li:activity:123.`);
  }
  if (!/(^|\.)linkedin\.com$/i.test(url.hostname) && !/^lnkd\.in$/i.test(url.hostname)) {
    throw new InvalidTargetError(`Not a LinkedIn URL: "${input}"`);
  }
  if (/^lnkd\.in$/i.test(url.hostname)) {
    throw new InvalidTargetError("Shortened lnkd.in links cannot be resolved offline. Open the link and pass the full linkedin.com post URL instead.");
  }

  const path = safeDecode(url.pathname);
  let postUrn: string | undefined;

  const urnInPath = path.match(/urn:li:(activity|share|ugcPost):(\d+)/);
  if (urnInPath) postUrn = `urn:li:${urnInPath[1]}:${urnInPath[2]}`;

  if (!postUrn) {
    // /posts/<vanity>_<slug>-activity-<id>-<hash>  (also -ugcPost- / -share-)
    const slug = path.match(/-(activity|ugcPost|share)-(\d{10,25})(?:-|\/|$)/);
    if (slug) postUrn = `urn:li:${slug[1]}:${slug[2]}`;
  }

  let commentUrn: string | undefined;
  let replyUrn: string | undefined;
  const c = url.searchParams.get("commentUrn");
  const r = url.searchParams.get("replyUrn");
  if (c) commentUrn = normalizeCommentUrn(c);
  if (r) replyUrn = normalizeCommentUrn(r);

  if (!postUrn && commentUrn) postUrn = rootPostOfComment(commentUrn);
  if (!postUrn) {
    throw new InvalidTargetError(`Could not find a post id in "${input}". Use the post's "Copy link to post" URL, or a URN like urn:li:activity:123.`);
  }

  const result: ResolvedTarget = { postUrn };
  if (commentUrn) result.commentUrn = commentUrn;
  if (replyUrn) result.replyUrn = replyUrn;
  return result;
}

/** Public web URL for a post URN. */
export function postUrl(urn: string): string {
  return `https://www.linkedin.com/feed/update/${urn}/`;
}
