import { homedir } from "node:os";
import { join } from "node:path";

/** Runtime configuration, resolved from environment variables. */
export interface AppConfig {
  /** Static access token (takes precedence over the stored credentials file). */
  accessToken?: string;
  /** OAuth app client id (needed for `auth` and token refresh). */
  clientId?: string;
  /** OAuth app client secret (needed for `auth` and token refresh). */
  clientSecret?: string;
  /** OAuth redirect URI registered on the LinkedIn app. */
  redirectUri: string;
  /** Space separated OAuth scopes. */
  scopes: string[];
  /** Explicit member URN (urn:li:person:xxx). Skips the /userinfo lookup. */
  personUrn?: string;
  /** Pinned LinkedIn-Version header (YYYYMM). If unset, a recent version is auto-negotiated. */
  apiVersion?: string;
  /** Location of the persisted credentials file. */
  tokenFile: string;
  /** When true, write operations are validated and previewed but never sent. */
  dryRun: boolean;
  /** Base URL for LinkedIn REST API (overridable for tests). */
  apiBaseUrl: string;
  /** Base URL for LinkedIn OAuth endpoints (overridable for tests). */
  oauthBaseUrl: string;
  /** Per-request timeout in ms. */
  timeoutMs: number;
  /** Max retries for 429 / 5xx responses. */
  maxRetries: number;
}

export const DEFAULT_SCOPES = ["openid", "profile", "email", "w_member_social"];
export const DEFAULT_REDIRECT_URI = "http://localhost:8765/callback";

function truthy(v: string | undefined): boolean {
  return v !== undefined && /^(1|true|yes|on)$/i.test(v.trim());
}

function nonEmpty(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t ? t : undefined;
}

export function defaultTokenFile(env: NodeJS.ProcessEnv = process.env): string {
  const base = nonEmpty(env.XDG_CONFIG_HOME) ?? join(homedir(), ".config");
  return join(base, "linkedin-poster-mcp", "credentials.json");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const scopes = nonEmpty(env.LINKEDIN_SCOPES)?.split(/[\s,]+/).filter(Boolean) ?? DEFAULT_SCOPES;
  const apiVersion = nonEmpty(env.LINKEDIN_API_VERSION);
  if (apiVersion && !/^\d{6}(\d{2})?$/.test(apiVersion)) {
    throw new Error(`LINKEDIN_API_VERSION must be in YYYYMM format (got "${apiVersion}")`);
  }
  const personUrn = nonEmpty(env.LINKEDIN_PERSON_URN);
  if (personUrn && !/^urn:li:person:[A-Za-z0-9_-]+$/.test(personUrn)) {
    throw new Error(`LINKEDIN_PERSON_URN must look like urn:li:person:<id> (got "${personUrn}")`);
  }
  const timeoutMs = Number(nonEmpty(env.LINKEDIN_TIMEOUT_MS) ?? 30_000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`LINKEDIN_TIMEOUT_MS must be a positive number (got "${env.LINKEDIN_TIMEOUT_MS}")`);
  }
  const maxRetries = Number(nonEmpty(env.LINKEDIN_MAX_RETRIES) ?? 3);
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error(`LINKEDIN_MAX_RETRIES must be a non-negative integer (got "${env.LINKEDIN_MAX_RETRIES}")`);
  }
  return {
    accessToken: nonEmpty(env.LINKEDIN_ACCESS_TOKEN),
    clientId: nonEmpty(env.LINKEDIN_CLIENT_ID),
    clientSecret: nonEmpty(env.LINKEDIN_CLIENT_SECRET),
    redirectUri: nonEmpty(env.LINKEDIN_REDIRECT_URI) ?? DEFAULT_REDIRECT_URI,
    scopes,
    personUrn,
    apiVersion,
    tokenFile: nonEmpty(env.LINKEDIN_TOKEN_FILE) ?? defaultTokenFile(env),
    dryRun: truthy(env.LINKEDIN_DRY_RUN),
    apiBaseUrl: (nonEmpty(env.LINKEDIN_API_BASE_URL) ?? "https://api.linkedin.com").replace(/\/+$/, ""),
    oauthBaseUrl: (nonEmpty(env.LINKEDIN_OAUTH_BASE_URL) ?? "https://www.linkedin.com/oauth/v2").replace(/\/+$/, ""),
    timeoutMs,
    maxRetries,
  };
}
