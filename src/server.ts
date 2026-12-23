import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { LinkedInClient, MAX_COMMENT_CHARS, MAX_POST_CHARS, REACTION_TYPES, type ClientDeps } from "./client.js";
import type { AppConfig } from "./config.js";
import { LinkedInApiError } from "./errors.js";
import { startLocalAuth, openInBrowser, type PendingAuth } from "./auth.js";
import { resolveTarget, postUrl } from "./urn.js";
import { extractHashtags } from "./littleText.js";
import { VERSION } from "./version.js";

export const SERVER_NAME = "linkedin-poster-mcp";

const INSTRUCTIONS = `Tools for acting on LinkedIn as the authenticated member via the official LinkedIn REST API.
- Check linkedin_auth_status first if unsure whether the account is connected; use linkedin_auth_start to connect.
- Posts and comments are PUBLIC actions on the user's real account. Confirm wording with the user before publishing unless they explicitly asked you to post. Use dry_run=true to preview the exact request.
- Targets (post/comment) accept a LinkedIn URL ("Copy link to post" or a comment permalink) or a URN (urn:li:activity:..., urn:li:share:..., urn:li:ugcPost:..., urn:li:comment:(...)).
- Write plain text: reserved characters are escaped automatically and #hashtags become real hashtags.
- Limits: post ${MAX_POST_CHARS} chars, comment ${MAX_COMMENT_CHARS} chars. LinkedIn rejects duplicate identical content.`;

function ok(data: unknown): CallToolResult {
  const structured = (data && typeof data === "object" && !Array.isArray(data) ? data : { result: data }) as Record<string, unknown>;
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: structured };
}

function fail(err: unknown): CallToolResult {
  const payload =
    err instanceof LinkedInApiError
      ? err.toJSON()
      : { error: err instanceof Error ? err.message : String(err) };
  return { isError: true, content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

const target = z
  .string()
  .min(1)
  .describe("LinkedIn post URL (e.g. https://www.linkedin.com/posts/...-activity-123-abc or https://www.linkedin.com/feed/update/urn:li:activity:123/) or URN (urn:li:activity:123 / urn:li:share:123 / urn:li:ugcPost:123)");
const dryRun = z.boolean().optional().describe("If true, validate and return the exact API request without sending it.");
const actor = z
  .string()
  .regex(/^urn:li:(person|organization):[A-Za-z0-9_-]+$/)
  .optional()
  .describe("Act as this URN instead of the authenticated member, e.g. urn:li:organization:123 (requires w_organization_social and page admin role).");

export interface ServerDeps extends ClientDeps {
  client?: LinkedInClient;
  openBrowser?: (url: string) => void;
}

export function createServer(config: AppConfig, deps: ServerDeps = {}): { server: McpServer; client: LinkedInClient } {
  const client = deps.client ?? new LinkedInClient(config, deps);
  const server = new McpServer({ name: SERVER_NAME, version: VERSION, title: "LinkedIn Poster" }, { instructions: INSTRUCTIONS });
  let pendingAuth: PendingAuth | undefined;

  // ------------------------------------------------------------ auth / identity

  server.registerTool(
    "linkedin_auth_status",
    {
      title: "LinkedIn auth status",
      description: "Report whether a LinkedIn account is connected, which member it is, token expiry and the API version in use. Makes no changes.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      run(async () => {
        const stored = await client.tokenStore.load().catch((e: Error) => ({ error: e.message }) as const);
        const source = config.accessToken ? "env:LINKEDIN_ACCESS_TOKEN" : stored && !("error" in stored) ? `file:${client.tokenStore.file}` : null;
        const status: Record<string, unknown> = {
          authenticated: Boolean(source),
          tokenSource: source,
          apiVersion: client.apiVersion,
          dryRunMode: config.dryRun,
          oauthConfigured: Boolean(config.clientId && config.clientSecret),
        };
        if (stored && "error" in stored) status.credentialsError = stored.error;
        if (stored && !("error" in stored) && !config.accessToken) {
          status.expiresAt = stored.expires_at ? new Date(stored.expires_at).toISOString() : undefined;
          status.expired = stored.expires_at ? stored.expires_at <= Date.now() : undefined;
          status.canRefresh = Boolean(stored.refresh_token);
          status.scopes = stored.scope;
          status.member = stored.person_urn ? { personUrn: stored.person_urn, name: stored.name, email: stored.email } : undefined;
        }
        if (config.personUrn) status.member = { personUrn: config.personUrn, source: "env:LINKEDIN_PERSON_URN" };
        if (!source) {
          status.nextStep = status.oauthConfigured
            ? "Call linkedin_auth_start (or run `npx linkedin-poster-mcp auth`) to connect an account."
            : "Set LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET (then run auth) or set LINKEDIN_ACCESS_TOKEN.";
        }
        return status;
      }),
  );

  server.registerTool(
    "linkedin_auth_start",
    {
      title: "Connect LinkedIn account",
      description:
        "Start the LinkedIn OAuth sign-in. Opens the browser (and returns the URL) and waits on the local redirect URI; credentials are saved for future sessions. Requires LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET. Set wait=true to block until sign-in completes (max 5 min).",
      inputSchema: {
        wait: z.boolean().optional().describe("Wait for the user to finish signing in before returning (default false)."),
        open_browser: z.boolean().optional().describe("Try to open the system browser automatically (default true)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ wait, open_browser }) =>
      run(async () => {
        pendingAuth?.close();
        pendingAuth = await startLocalAuth(config, {
          fetchImpl: deps.fetch,
          onCredentials: async (creds) => {
            await client.tokenStore.save(creds);
            await client.getIdentity(true).catch(() => undefined);
          },
        });
        if (open_browser ?? true) (deps.openBrowser ?? openInBrowser)(pendingAuth.url);
        if (wait) {
          const creds = await pendingAuth.done;
          return { authenticated: true, member: { personUrn: creds.person_urn, name: creds.name }, savedTo: client.tokenStore.file };
        }
        return {
          authorizeUrl: pendingAuth.url,
          message: "Open the URL, approve access, then call linkedin_auth_status to confirm. The callback listener stays open for 5 minutes.",
          redirectUri: config.redirectUri,
        };
      }),
  );

  server.registerTool(
    "linkedin_get_profile",
    {
      title: "Get my LinkedIn profile",
      description: "Return the authenticated member's URN, name and email (OpenID userinfo). Useful to confirm which account will post.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () =>
      run(async () => {
        const id = await client.getIdentity(!config.personUrn);
        return { ...id, profileUrl: "https://www.linkedin.com/in/me/" };
      }),
  );

  server.registerTool(
    "linkedin_resolve_post",
    {
      title: "Resolve LinkedIn post reference",
      description: "Convert a LinkedIn post/comment URL into canonical URNs (offline, no API call). Use it to inspect what a URL points at.",
      inputSchema: { target },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ target }) =>
      run(async () => {
        const resolved = resolveTarget(target);
        return { ...resolved, url: postUrl(resolved.postUrn) };
      }),
  );

  // ------------------------------------------------------------ posts

  server.registerTool(
    "linkedin_create_post",
    {
      title: "Publish LinkedIn post",
      description:
        `Publish a post to the member's feed (or an organization page via 'author'). Supports plain text (max ${MAX_POST_CHARS} chars, #hashtags auto-linked), ` +
        "an optional link preview, or 1-20 images (local paths or http(s) URLs; JPEG/PNG/GIF). Returns the post URN and URL.",
      inputSchema: {
        text: z.string().max(MAX_POST_CHARS).describe("Post body as plain text. Newlines are preserved."),
        visibility: z.enum(["PUBLIC", "CONNECTIONS", "LOGGED_IN"]).optional().describe("Who can see the post (default PUBLIC)."),
        link_url: z.string().url().optional().describe("Attach a link/article preview."),
        link_title: z.string().max(400).optional().describe("Title for the link preview (defaults to the URL)."),
        link_description: z.string().max(4086).optional().describe("Description for the link preview."),
        images: z
          .array(z.object({ source: z.string().min(1).describe("Absolute local file path or http(s) URL"), alt_text: z.string().max(4086).optional() }))
          .max(20)
          .optional()
          .describe("Images to attach. Cannot be combined with link_url."),
        hashtags: z.boolean().optional().describe("Convert #words into LinkedIn hashtags (default true)."),
        raw_commentary: z.boolean().optional().describe("Advanced: send text verbatim as LinkedIn 'little text' (you must escape reserved chars yourself)."),
        disable_reshare: z.boolean().optional().describe("Prevent others from resharing (default false)."),
        author: actor,
        dry_run: dryRun,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) =>
      run(async () => {
        const res = await client.createPost({
          text: a.text,
          visibility: a.visibility,
          author: a.author,
          link: a.link_url ? { url: a.link_url, title: a.link_title, description: a.link_description } : undefined,
          images: a.images?.map((i) => ({ source: i.source, altText: i.alt_text })),
          hashtags: a.hashtags,
          rawCommentary: a.raw_commentary,
          disableReshare: a.disable_reshare,
          dryRun: a.dry_run,
        });
        return { ...res, characters: a.text.length, hashtags: a.hashtags === false ? [] : extractHashtags(a.text) };
      }),
  );

  server.registerTool(
    "linkedin_delete_post",
    {
      title: "Delete LinkedIn post",
      description: "Permanently delete a post authored by the member (or an organization they administer).",
      inputSchema: { target, dry_run: dryRun },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    ({ target, dry_run }) => run(() => client.deletePost(target, dry_run ?? config.dryRun)),
  );

  // ------------------------------------------------------------ comments

  server.registerTool(
    "linkedin_create_comment",
    {
      title: "Comment on LinkedIn post",
      description:
        `Post a comment on a LinkedIn post as the member (max ${MAX_COMMENT_CHARS} chars). To reply to a comment, pass the comment permalink as 'target' ` +
        "or set 'parent_comment' to the comment URN. Returns the comment URN and a link to it.",
      inputSchema: {
        target,
        text: z.string().min(1).max(MAX_COMMENT_CHARS).describe("Comment text (plain text)."),
        parent_comment: z
          .string()
          .optional()
          .describe("Reply to this comment: urn:li:comment:(urn:li:activity:123,456) or a comment permalink (…?commentUrn=…)."),
        actor,
        dry_run: dryRun,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (a) => run(() => client.createComment({ target: a.target, text: a.text, parentComment: a.parent_comment, actor: a.actor, dryRun: a.dry_run })),
  );

  server.registerTool(
    "linkedin_delete_comment",
    {
      title: "Delete LinkedIn comment",
      description: "Delete a comment the member authored. Pass the comment URN returned by linkedin_create_comment, or the comment permalink.",
      inputSchema: {
        comment: z.string().min(1).describe("urn:li:comment:(urn:li:activity:123,456) or a comment permalink"),
        actor,
        dry_run: dryRun,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (a) => run(() => client.deleteComment({ commentUrn: a.comment, actor: a.actor, dryRun: a.dry_run })),
  );

  server.registerTool(
    "linkedin_list_comments",
    {
      title: "List comments on a LinkedIn post",
      description:
        "List comments on a post (or replies to a comment). NOTE: requires the r_member_social scope, which LinkedIn grants only to approved Community Management API apps; most personal apps will get HTTP 403.",
      inputSchema: {
        target,
        start: z.number().int().min(0).optional(),
        count: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (a) => run(() => client.listComments(a)),
  );

  // ------------------------------------------------------------ reactions

  server.registerTool(
    "linkedin_react",
    {
      title: "React to LinkedIn post or comment",
      description: "Add a reaction to a post or comment. LIKE=Like, PRAISE=Celebrate, EMPATHY=Love, INTEREST=Insightful, APPRECIATION=Support, ENTERTAINMENT=Funny.",
      inputSchema: {
        target: target.describe("Post URL/URN, or comment URN/permalink to react to a comment"),
        reaction: z.enum(REACTION_TYPES).optional().describe("Reaction type (default LIKE)."),
        actor,
        dry_run: dryRun,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (a) => run(() => client.react({ target: a.target, reactionType: a.reaction, actor: a.actor, dryRun: a.dry_run })),
  );

  server.registerTool(
    "linkedin_remove_reaction",
    {
      title: "Remove LinkedIn reaction",
      description: "Remove the member's reaction from a post or comment.",
      inputSchema: { target, actor, dry_run: dryRun },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    (a) => run(() => client.removeReaction({ target: a.target, actor: a.actor, dryRun: a.dry_run })),
  );

  return { server, client };
}
