import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { AppConfig } from "./config.js";
import { AuthRequiredError, LinkedInApiError } from "./errors.js";
import { credentialsFromToken, fetchUserInfo, refreshAccessToken, type FetchLike } from "./auth.js";
import { TokenStore, type StoredCredentials } from "./tokenStore.js";
import { isCommentUrn, parseCommentUrn, postUrl, resolveTarget, rootPostOfComment } from "./urn.js";
import { toCommentary } from "./littleText.js";

export const MAX_POST_CHARS = 3000;
export const MAX_COMMENT_CHARS = 1250;
export const REACTION_TYPES = ["LIKE", "PRAISE", "EMPATHY", "INTEREST", "APPRECIATION", "ENTERTAINMENT"] as const;
export type ReactionType = (typeof REACTION_TYPES)[number];
export type Visibility = "PUBLIC" | "CONNECTIONS" | "LOGGED_IN";

export interface Identity {
  personUrn: string;
  name?: string;
  email?: string;
  source: "env" | "credentials" | "userinfo";
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  rawBody?: RequestInit["body"];
  headers?: Record<string, string>;
  /** Send LinkedIn-Version + Rest.li headers (default true). */
  versioned?: boolean;
  /** Is the call safe to retry on 5xx / network errors? Defaults to GET/DELETE/PUT. */
  idempotent?: boolean;
}

export interface ApiResponse<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
}

export interface ImageInput {
  /** Local file path or http(s) URL. */
  source: string;
  altText?: string;
}

export interface CreatePostInput {
  text: string;
  visibility?: Visibility;
  author?: string;
  link?: { url: string; title?: string; description?: string };
  images?: ImageInput[];
  /** Convert #words into real hashtags (default true). */
  hashtags?: boolean;
  /** Send `text` verbatim as little-text (caller handles escaping). */
  rawCommentary?: boolean;
  disableReshare?: boolean;
  dryRun?: boolean;
}

export interface ClientDeps {
  fetch?: FetchLike;
  tokenStore?: TokenStore;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (msg: string) => void;
}

const MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif" };

/** YYYYMM for `monthsBack` months before `date` (UTC). */
export function versionMonthsBack(date: Date, monthsBack: number): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - monthsBack, 1));
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function previousVersion(v: string): string {
  const y = Number(v.slice(0, 4));
  const m = Number(v.slice(4, 6));
  return versionMonthsBack(new Date(Date.UTC(y, m - 1, 1)), 1);
}

/**
 * RFC 3986 / Rest.li 2.0 percent-encoding for URN path keys.
 * JavaScript's `encodeURIComponent` leaves `(` and `)` unencoded, which breaks
 * Rest.li 2.0 resource keys such as `urn:li:comment:(urn:li:activity:123,456)`.
 */
export function encodeUrn(urn: string): string {
  return encodeURIComponent(urn).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

const enc = encodeUrn;

export class LinkedInClient {
  readonly config: AppConfig;
  private readonly fetchImpl: FetchLike;
  readonly tokenStore: TokenStore;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;
  private version: string;
  private versionConfirmed = false;
  private identity?: Identity;

  constructor(config: AppConfig, deps: ClientDeps = {}) {
    this.config = config;
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
    this.tokenStore = deps.tokenStore ?? new TokenStore(config.tokenFile);
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? ((msg) => process.stderr.write(`[linkedin-poster-mcp] ${msg}\n`));
    this.version = config.apiVersion ?? versionMonthsBack(this.now(), 1);
  }

  get apiVersion(): string {
    return this.version;
  }

  // ---------------------------------------------------------------- auth

  /** Resolve a usable access token: env > credentials file (refreshing when possible). */
  async getAccessToken(): Promise<string> {
    if (this.config.accessToken) return this.config.accessToken;
    const creds = await this.tokenStore.load();
    if (!creds) throw new AuthRequiredError();
    const nowMs = this.now().getTime();
    if (creds.expires_at && creds.expires_at - 60_000 <= nowMs) {
      const canRefresh =
        creds.refresh_token &&
        (!creds.refresh_token_expires_at || creds.refresh_token_expires_at > nowMs) &&
        this.config.clientId &&
        this.config.clientSecret;
      if (!canRefresh) throw new AuthRequiredError("The stored LinkedIn access token has expired.");
      const refreshed = await refreshAccessToken(this.config, creds.refresh_token!, this.fetchImpl);
      const next: StoredCredentials = {
        ...creds,
        ...credentialsFromToken(refreshed, undefined, nowMs),
        person_urn: creds.person_urn,
        name: creds.name,
        email: creds.email,
      };
      if (!refreshed.refresh_token) {
        next.refresh_token = creds.refresh_token;
        next.refresh_token_expires_at = creds.refresh_token_expires_at;
      }
      await this.tokenStore.save(next);
      this.log("Access token refreshed.");
      return next.access_token;
    }
    return creds.access_token;
  }

  /** The authenticated member. */
  async getIdentity(forceRefresh = false): Promise<Identity> {
    if (this.identity && !forceRefresh) return this.identity;
    if (this.config.personUrn && !forceRefresh) {
      return (this.identity = { personUrn: this.config.personUrn, source: "env" });
    }
    if (!this.config.accessToken && !forceRefresh) {
      const creds = await this.tokenStore.load();
      if (creds?.person_urn) {
        return (this.identity = { personUrn: creds.person_urn, name: creds.name, email: creds.email, source: "credentials" });
      }
    }
    const token = await this.getAccessToken();
    try {
      const info = await fetchUserInfo(this.config, token, this.fetchImpl);
      this.identity = { personUrn: `urn:li:person:${info.sub}`, name: info.name, email: info.email, source: "userinfo" };
    } catch (err) {
      if (this.config.personUrn) return (this.identity = { personUrn: this.config.personUrn, source: "env" });
      throw err;
    }
    return this.identity;
  }

  private async resolveActor(actor?: string, dryRun = false): Promise<string> {
    if (actor) {
      if (!/^urn:li:(person|organization):[A-Za-z0-9_-]+$/.test(actor)) {
        throw new Error(`Invalid actor/author URN "${actor}". Use urn:li:person:<id> or urn:li:organization:<id>.`);
      }
      return actor;
    }
    if (dryRun) {
      return this.getIdentity()
        .then((i) => i.personUrn)
        .catch(() => "urn:li:person:<you>");
    }
    return (await this.getIdentity()).personUrn;
  }

  // ---------------------------------------------------------------- http

  async request<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
    const versioned = opts.versioned ?? true;
    const idempotent = opts.idempotent ?? ["GET", "DELETE", "PUT", "HEAD"].includes(method);
    const url = new URL(path.startsWith("http") ? path : `${this.config.apiBaseUrl}${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    // Rest.li 2.0 expects reserved URN characters in query params percent-encoded; URLSearchParams already does that.

    const token = await this.getAccessToken();
    let attempt = 0;
    let versionAttempts = 0;
    for (;;) {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}`, ...opts.headers };
      if (versioned) {
        headers["LinkedIn-Version"] = this.version;
        headers["X-Restli-Protocol-Version"] = "2.0.0";
      }
      let body: RequestInit["body"] | undefined = opts.rawBody;
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(opts.body);
      }

      let res: Response;
      try {
        res = await this.fetchImpl(url.toString(), { method, headers, body, signal: AbortSignal.timeout(this.config.timeoutMs) });
      } catch (err) {
        if (idempotent && attempt < this.config.maxRetries) {
          attempt++;
          await this.sleep(this.backoff(attempt));
          continue;
        }
        throw new Error(`Network error calling LinkedIn ${method} ${url.pathname}: ${(err as Error).message}`);
      }

      const text = await res.text();
      let parsed: unknown = undefined;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }

      if (res.ok) {
        if (versioned) this.versionConfirmed = true;
        return { status: res.status, headers: res.headers, body: parsed as T };
      }

      const code = parsed && typeof parsed === "object" ? (parsed as { code?: string }).code : undefined;
      if (versioned && (res.status === 426 || code === "NONEXISTENT_VERSION") && !this.versionConfirmed && versionAttempts < 12) {
        const prev = this.version;
        this.version = previousVersion(prev);
        versionAttempts++;
        this.log(`LinkedIn-Version ${prev} not active; retrying with ${this.version}.`);
        continue;
      }

      const retryable = res.status === 429 || (idempotent && res.status >= 500);
      if (retryable && attempt < this.config.maxRetries) {
        attempt++;
        const ra = Number(res.headers.get("retry-after"));
        await this.sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 60_000) : this.backoff(attempt));
        continue;
      }

      throw new LinkedInApiError({ status: res.status, method, path: url.pathname, body: parsed });
    }
  }

  private backoff(attempt: number): number {
    return Math.min(500 * 2 ** (attempt - 1), 8_000);
  }

  // ---------------------------------------------------------------- images

  private async readImage(source: string): Promise<{ data: Uint8Array; contentType: string }> {
    if (/^https?:\/\//i.test(source)) {
      const res = await this.fetchImpl(source, { signal: AbortSignal.timeout(this.config.timeoutMs) });
      if (!res.ok) throw new Error(`Could not download image ${source}: HTTP ${res.status}`);
      const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
      if (!/^image\/(jpeg|png|gif)$/.test(contentType)) {
        throw new Error(`Unsupported image type "${contentType || "unknown"}" for ${source}. LinkedIn accepts JPEG, PNG and GIF.`);
      }
      return { data: new Uint8Array(await res.arrayBuffer()), contentType };
    }
    const contentType = MIME[extname(source).toLowerCase()];
    if (!contentType) throw new Error(`Unsupported image file "${source}". LinkedIn accepts .jpg, .jpeg, .png and .gif.`);
    try {
      return { data: new Uint8Array(await readFile(source)), contentType };
    } catch (err) {
      throw new Error(`Cannot read image file "${source}": ${(err as Error).message}`);
    }
  }

  /** Uploads an image via the Images API and returns its `urn:li:image:...`. */
  async uploadImage(source: string, owner: string): Promise<string> {
    const { data, contentType } = await this.readImage(source);
    const init = await this.request<{ value?: { uploadUrl?: string; image?: string } }>("POST", "/rest/images", {
      query: { action: "initializeUpload" },
      body: { initializeUploadRequest: { owner } },
    });
    const uploadUrl = init.body?.value?.uploadUrl;
    const image = init.body?.value?.image;
    if (!uploadUrl || !image) throw new Error("LinkedIn did not return an upload URL for the image.");
    const token = await this.getAccessToken();
    const res = await this.fetchImpl(uploadUrl, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": contentType },
      body: data,
      signal: AbortSignal.timeout(Math.max(this.config.timeoutMs, 120_000)),
    });
    if (!res.ok) {
      throw new LinkedInApiError({ status: res.status, method: "PUT", path: "image upload", body: await res.text().catch(() => "") });
    }
    return image;
  }

  // ---------------------------------------------------------------- posts

  async createPost(input: CreatePostInput) {
    const text = input.text ?? "";
    if (!text.trim() && !input.images?.length && !input.link) throw new Error("Post text must not be empty.");
    if (text.length > MAX_POST_CHARS) throw new Error(`Post text is ${text.length} characters; LinkedIn allows at most ${MAX_POST_CHARS}.`);
    if (input.link && input.images?.length) throw new Error("A post can contain either a link preview or images, not both.");
    if ((input.images?.length ?? 0) > 20) throw new Error("A post can contain at most 20 images.");
    if (input.link && !/^https?:\/\//i.test(input.link.url)) throw new Error("link.url must be an absolute http(s) URL.");

    const dryRun = input.dryRun ?? this.config.dryRun;
    const author = await this.resolveActor(input.author, dryRun);
    const visibility = input.visibility ?? "PUBLIC";
    if (author.startsWith("urn:li:organization:") && visibility === "CONNECTIONS") {
      throw new Error("CONNECTIONS visibility is only valid for member (person) posts.");
    }

    const payload: Record<string, unknown> = {
      author,
      commentary: input.rawCommentary ? text : toCommentary(text, { hashtags: input.hashtags ?? true }),
      visibility,
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: input.disableReshare ?? false,
    };

    if (input.link) {
      payload.content = {
        article: {
          source: input.link.url,
          title: input.link.title?.trim() || input.link.url,
          ...(input.link.description ? { description: input.link.description } : {}),
        },
      };
    }

    if (dryRun) {
      if (input.images?.length) {
        payload.content =
          input.images.length === 1
            ? { media: { id: `<uploaded:${input.images[0]!.source}>`, ...(input.images[0]!.altText ? { altText: input.images[0]!.altText } : {}) } }
            : { multiImage: { images: input.images.map((i) => ({ id: `<uploaded:${i.source}>`, ...(i.altText ? { altText: i.altText } : {}) })) } };
      }
      return { dryRun: true as const, request: { method: "POST", path: "/rest/posts", body: payload } };
    }

    if (input.images?.length) {
      const ids: string[] = [];
      for (const img of input.images) ids.push(await this.uploadImage(img.source, author));
      payload.content =
        ids.length === 1
          ? { media: { id: ids[0], ...(input.images[0]!.altText ? { altText: input.images[0]!.altText } : {}) } }
          : { multiImage: { images: ids.map((id, i) => ({ id, ...(input.images![i]!.altText ? { altText: input.images![i]!.altText } : {}) })) } };
    }

    const res = await this.request("POST", "/rest/posts", { body: payload });
    const urn = res.headers.get("x-restli-id") ?? res.headers.get("x-linkedin-id") ?? undefined;
    return { dryRun: false as const, postUrn: urn, url: urn ? postUrl(urn) : undefined, author, visibility };
  }

  async deletePost(target: string, dryRun = this.config.dryRun) {
    const { postUrn } = resolveTarget(target);
    const path = `/rest/posts/${enc(postUrn)}`;
    if (dryRun) return { dryRun: true as const, request: { method: "DELETE", path } };
    await this.request("DELETE", path);
    return { dryRun: false as const, deleted: postUrn };
  }

  // ---------------------------------------------------------------- comments

  /**
   * Comment on a post, or reply to a comment.
   * @param target post URL/URN, or a comment URN / comment permalink (then the comment is replied to)
   */
  async createComment(input: { target: string; text: string; parentComment?: string; actor?: string; dryRun?: boolean }) {
    const text = input.text ?? "";
    if (!text.trim()) throw new Error("Comment text must not be empty.");
    if (text.length > MAX_COMMENT_CHARS) throw new Error(`Comment is ${text.length} characters; LinkedIn allows at most ${MAX_COMMENT_CHARS}.`);

    const resolved = resolveTarget(input.target);
    const parent = input.parentComment
      ? resolveTarget(input.parentComment).commentUrn ?? (() => { throw new Error(`parent_comment "${input.parentComment}" is not a comment URN or comment link.`); })()
      : resolved.replyUrn ?? resolved.commentUrn;
    // LinkedIn only supports one level of nesting: replying to a reply attaches to its top-level comment.
    let parentComment = parent;
    if (parentComment) {
      const p = parseCommentUrn(parentComment);
      if (isCommentUrn(p.parentUrn)) parentComment = p.parentUrn;
    }
    const rootPost = parentComment ? rootPostOfComment(parentComment) : resolved.postUrn;

    const dryRun = input.dryRun ?? this.config.dryRun;
    const actor = await this.resolveActor(input.actor, dryRun);
    const pathTarget = parentComment ?? rootPost;
    const path = `/rest/socialActions/${enc(pathTarget)}/comments`;
    const body: Record<string, unknown> = { actor, object: rootPost, message: { text } };
    if (parentComment) body.parentComment = parentComment;

    if (dryRun) return { dryRun: true as const, request: { method: "POST", path, body } };

    const res = await this.request<Record<string, unknown>>("POST", path, { body });
    const b = res.body && typeof res.body === "object" ? res.body : {};
    const id = (b.id as string | undefined) ?? res.headers.get("x-restli-id") ?? undefined;
    const commentUrn =
      (b.$URN as string | undefined) ??
      (b.commentUrn as string | undefined) ??
      (id && /^\d+$/.test(id) ? `urn:li:comment:(${pathTarget},${id})` : id?.startsWith("urn:li:comment:") ? id : undefined);
    return {
      dryRun: false as const,
      commentUrn,
      commentId: id && /^\d+$/.test(id) ? id : commentUrn ? parseCommentUrn(commentUrn).commentId : undefined,
      postUrn: rootPost,
      parentComment,
      actor,
      url: commentUrn ? `${postUrl(rootPost)}?commentUrn=${enc(commentUrn)}` : postUrl(rootPost),
    };
  }

  async deleteComment(input: { commentUrn: string; actor?: string; dryRun?: boolean }) {
    const resolved = resolveTarget(input.commentUrn);
    const urn = resolved.replyUrn ?? resolved.commentUrn;
    if (!urn) throw new Error("comment must be a comment URN (urn:li:comment:(...)) or a comment permalink.");
    const { parentUrn, commentId } = parseCommentUrn(urn);
    const dryRun = input.dryRun ?? this.config.dryRun;
    const actor = await this.resolveActor(input.actor, dryRun);
    const path = `/rest/socialActions/${enc(parentUrn)}/comments/${commentId}`;
    if (dryRun) return { dryRun: true as const, request: { method: "DELETE", path, query: { actor } } };
    await this.request("DELETE", path, { query: { actor } });
    return { dryRun: false as const, deleted: urn };
  }

  /** Requires r_member_social (restricted to approved partners). */
  async listComments(input: { target: string; start?: number; count?: number }) {
    const { postUrn, commentUrn } = resolveTarget(input.target);
    const t = commentUrn ?? postUrn;
    const res = await this.request<{ elements?: Array<Record<string, unknown>>; paging?: unknown }>("GET", `/rest/socialActions/${enc(t)}/comments`, {
      query: { start: input.start ?? 0, count: input.count ?? 10 },
    });
    const elements = res.body?.elements ?? [];
    return {
      target: t,
      paging: res.body?.paging,
      comments: elements.map((c) => ({
        commentUrn: c.$URN ?? c.commentUrn,
        actor: c.actor,
        text: (c.message as { text?: string } | undefined)?.text,
        created: (c.created as { time?: number } | undefined)?.time,
      })),
    };
  }

  // ---------------------------------------------------------------- reactions

  async react(input: { target: string; reactionType?: ReactionType; actor?: string; dryRun?: boolean }) {
    const resolved = resolveTarget(input.target);
    const root = resolved.replyUrn ?? resolved.commentUrn ?? resolved.postUrn;
    const reactionType = input.reactionType ?? "LIKE";
    if (!REACTION_TYPES.includes(reactionType)) throw new Error(`reaction must be one of ${REACTION_TYPES.join(", ")}`);
    const dryRun = input.dryRun ?? this.config.dryRun;
    const actor = await this.resolveActor(input.actor, dryRun);
    const body = { root, reactionType };
    if (dryRun) return { dryRun: true as const, request: { method: "POST", path: "/rest/reactions", query: { actor }, body } };
    await this.request("POST", "/rest/reactions", { query: { actor }, body });
    return { dryRun: false as const, reacted: root, reactionType, actor };
  }

  async removeReaction(input: { target: string; actor?: string; dryRun?: boolean }) {
    const resolved = resolveTarget(input.target);
    const entity = resolved.replyUrn ?? resolved.commentUrn ?? resolved.postUrn;
    const dryRun = input.dryRun ?? this.config.dryRun;
    const actor = await this.resolveActor(input.actor, dryRun);
    const path = `/rest/reactions/(actor:${enc(actor)},entity:${enc(entity)})`;
    if (dryRun) return { dryRun: true as const, request: { method: "DELETE", path } };
    await this.request("DELETE", path);
    return { dryRun: false as const, removed: entity, actor };
  }
}
