/** Error raised for any non-2xx LinkedIn API response, with an actionable hint. */
export class LinkedInApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly serviceErrorCode?: number;
  readonly body: unknown;
  readonly hint?: string;
  readonly method: string;
  readonly path: string;

  constructor(args: { status: number; method: string; path: string; body: unknown; message?: string }) {
    const b = (args.body && typeof args.body === "object" ? args.body : {}) as Record<string, unknown>;
    const apiMessage = typeof b.message === "string" ? b.message : typeof args.body === "string" ? args.body : undefined;
    const code = typeof b.code === "string" ? b.code : undefined;
    const serviceErrorCode = typeof b.serviceErrorCode === "number" ? b.serviceErrorCode : undefined;
    const message = args.message ?? `LinkedIn API ${args.method} ${args.path} failed with HTTP ${args.status}${apiMessage ? `: ${apiMessage}` : ""}`;
    super(message);
    this.name = "LinkedInApiError";
    this.status = args.status;
    this.code = code;
    this.serviceErrorCode = serviceErrorCode;
    this.body = args.body;
    this.method = args.method;
    this.path = args.path;
    this.hint = hintFor(args.status, code, apiMessage ?? "", args.method, args.path);
  }

  toJSON() {
    return {
      error: this.message,
      status: this.status,
      code: this.code,
      serviceErrorCode: this.serviceErrorCode,
      hint: this.hint,
    };
  }
}

export class AuthRequiredError extends Error {
  constructor(message = "Not authenticated with LinkedIn.") {
    super(
      `${message} Run \`npx linkedin-poster-mcp auth\` in a terminal (needs LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET), ` +
        "call the linkedin_auth_start tool, or set LINKEDIN_ACCESS_TOKEN.",
    );
    this.name = "AuthRequiredError";
  }
}

function hintFor(status: number, code: string | undefined, message: string, method: string, path: string): string | undefined {
  const m = message.toLowerCase();
  if (status === 401) {
    return "The access token is invalid or expired (LinkedIn tokens last 60 days). Re-run `linkedin-poster-mcp auth` or refresh LINKEDIN_ACCESS_TOKEN.";
  }
  if (status === 403) {
    if (method.toUpperCase() === "GET" && path.includes("/comments")) {
      return "Reading comments requires the r_member_social scope, which LinkedIn only grants to approved Community Management API partners.";
    }
    if (m.includes("organization") || m.includes("organisation")) {
      return "Acting as an organization requires the w_organization_social scope and an ADMINISTRATOR/CONTENT_ADMIN role on the page.";
    }
    return "The token lacks a required permission. Ensure the 'Share on LinkedIn' product is added to your app and the token was granted the w_member_social scope (re-run auth after changing scopes).";
  }
  if (status === 426 || code === "NONEXISTENT_VERSION") {
    return "The LinkedIn-Version header is not active. Unset LINKEDIN_API_VERSION to auto-negotiate, or set it to a recent YYYYMM value.";
  }
  if (status === 404) {
    return "The post/comment was not found or is not visible to this account. Check the URL/URN (activity vs share vs ugcPost) and that the post is not deleted.";
  }
  if (status === 422 || (status === 400 && m.includes("duplicate"))) {
    return "LinkedIn rejected the content. Duplicate posts/comments with identical text are blocked; also check length limits (post 3000 chars, comment 1250 chars).";
  }
  if (status === 429) {
    return "Rate limited by LinkedIn (member daily limits apply). Wait and try again later.";
  }
  if (status >= 500) return "LinkedIn returned a server error. It is usually transient; retry shortly.";
  return undefined;
}
