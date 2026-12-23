import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import type { AppConfig } from "./config.js";
import type { StoredCredentials } from "./tokenStore.js";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface TokenResponse {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope?: string;
  id_token?: string;
}

export interface UserInfo {
  sub: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  email?: string;
  email_verified?: boolean;
  picture?: string;
  locale?: unknown;
}

export function requireClientCredentials(config: AppConfig): { clientId: string; clientSecret: string } {
  if (!config.clientId || !config.clientSecret) {
    throw new Error(
      "LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET must be set to run the OAuth flow. " +
        "Create an app at https://www.linkedin.com/developers/apps, add the 'Share on LinkedIn' and " +
        "'Sign In with LinkedIn using OpenID Connect' products, and register the redirect URL " +
        `${config.redirectUri}.`,
    );
  }
  return { clientId: config.clientId, clientSecret: config.clientSecret };
}

export function buildAuthorizeUrl(config: AppConfig, state: string): string {
  const { clientId } = requireClientCredentials(config);
  const url = new URL(`${config.oauthBaseUrl}/authorization`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("scope", config.scopes.join(" "));
  return url.toString();
}

async function tokenRequest(config: AppConfig, params: Record<string, string>, fetchImpl: FetchLike): Promise<TokenResponse> {
  const res = await fetchImpl(`${config.oauthBaseUrl}/accessToken`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    /* non-JSON */
  }
  if (!res.ok || typeof body.access_token !== "string") {
    const desc = (body.error_description as string) ?? (body.error as string) ?? text ?? `HTTP ${res.status}`;
    throw new Error(`LinkedIn token request failed (HTTP ${res.status}): ${desc}`);
  }
  return body as unknown as TokenResponse;
}

export function exchangeCode(config: AppConfig, code: string, fetchImpl: FetchLike = fetch): Promise<TokenResponse> {
  const { clientId, clientSecret } = requireClientCredentials(config);
  return tokenRequest(
    config,
    { grant_type: "authorization_code", code, redirect_uri: config.redirectUri, client_id: clientId, client_secret: clientSecret },
    fetchImpl,
  );
}

export function refreshAccessToken(config: AppConfig, refreshToken: string, fetchImpl: FetchLike = fetch): Promise<TokenResponse> {
  const { clientId, clientSecret } = requireClientCredentials(config);
  return tokenRequest(
    config,
    { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret },
    fetchImpl,
  );
}

export async function fetchUserInfo(config: AppConfig, accessToken: string, fetchImpl: FetchLike = fetch): Promise<UserInfo> {
  const res = await fetchImpl(`${config.apiBaseUrl}/v2/userinfo`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `GET /v2/userinfo failed (HTTP ${res.status}). The token needs the "openid" and "profile" scopes ` +
        `to identify the member; alternatively set LINKEDIN_PERSON_URN=urn:li:person:<id>. ${text}`.trim(),
    );
  }
  const body = JSON.parse(text) as UserInfo;
  if (!body.sub) throw new Error("GET /v2/userinfo returned no 'sub' (member id).");
  return body;
}

export function credentialsFromToken(token: TokenResponse, info: UserInfo | undefined, now = Date.now()): StoredCredentials {
  const creds: StoredCredentials = { access_token: token.access_token, obtained_at: now };
  if (token.expires_in) creds.expires_at = now + token.expires_in * 1000;
  if (token.refresh_token) creds.refresh_token = token.refresh_token;
  if (token.refresh_token_expires_in) creds.refresh_token_expires_at = now + token.refresh_token_expires_in * 1000;
  if (token.scope) creds.scope = token.scope;
  if (info) {
    creds.person_urn = `urn:li:person:${info.sub}`;
    if (info.name) creds.name = info.name;
    if (info.email) creds.email = info.email;
  }
  return creds;
}

export function openInBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", '""', url.replace(/&/g, "^&")] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* best effort; URL is printed too */
  }
}

export interface PendingAuth {
  url: string;
  state: string;
  /** Resolves with the saved credentials once the browser redirect completes. */
  done: Promise<StoredCredentials>;
  close(): void;
}

const html = (title: string, msg: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="font-family:system-ui;max-width:560px;margin:64px auto;text-align:center">` +
  `<h2>${title}</h2><p>${msg}</p></body></html>`;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Starts a local HTTP server on the redirect URI, and returns the authorize URL.
 * The returned promise resolves once LinkedIn redirects back and the code is exchanged.
 */
export async function startLocalAuth(
  config: AppConfig,
  opts: {
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    onCredentials: (creds: StoredCredentials) => Promise<void>;
  },
): Promise<PendingAuth> {
  requireClientCredentials(config);
  const redirect = new URL(config.redirectUri);
  if (redirect.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname)) {
    throw new Error(
      `The local auth flow needs an http://localhost redirect URI (got ${config.redirectUri}). ` +
        "Set LINKEDIN_REDIRECT_URI=http://localhost:8765/callback and register it in your LinkedIn app.",
    );
  }
  const port = Number(redirect.port || 80);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const state = randomBytes(16).toString("hex");
  const url = buildAuthorizeUrl(config, state);

  let server: Server;
  let timer: NodeJS.Timeout | undefined;
  let settle!: { resolve: (c: StoredCredentials) => void; reject: (e: Error) => void };
  const done = new Promise<StoredCredentials>((resolve, reject) => (settle = { resolve, reject }));
  // Avoid unhandled rejection noise if nobody awaits `done`.
  done.catch(() => undefined);

  const close = () => {
    if (timer) clearTimeout(timer);
    server?.close();
    server?.closeAllConnections?.();
  };

  server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (reqUrl.pathname !== redirect.pathname) {
      res.writeHead(404).end();
      return;
    }
    const error = reqUrl.searchParams.get("error");
    const code = reqUrl.searchParams.get("code");
    const gotState = reqUrl.searchParams.get("state");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (error) {
      const desc = reqUrl.searchParams.get("error_description") ?? error;
      res.writeHead(400).end(html("LinkedIn authorization failed", escapeHtml(desc)));
      settle.reject(new Error(`LinkedIn authorization failed: ${desc}`));
      close();
      return;
    }
    if (!code || gotState !== state) {
      res.writeHead(400).end(html("Invalid callback", "Missing code or state mismatch. Please retry."));
      return; // keep waiting for a valid callback
    }
    try {
      const token = await exchangeCode(config, code, fetchImpl);
      let info: UserInfo | undefined;
      try {
        info = await fetchUserInfo(config, token.access_token, fetchImpl);
      } catch {
        info = undefined; // openid/profile scopes may be missing; person URN can come from env
      }
      const creds = credentialsFromToken(token, info);
      await opts.onCredentials(creds);
      res.writeHead(200).end(html("✅ LinkedIn connected", `Signed in${creds.name ? ` as <b>${escapeHtml(creds.name)}</b>` : ""}. You can close this tab.`));
      settle.resolve(creds);
    } catch (err) {
      res.writeHead(500).end(html("Token exchange failed", escapeHtml((err as Error).message)));
      settle.reject(err as Error);
    } finally {
      close();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) =>
      reject(err.code === "EADDRINUSE" ? new Error(`Port ${port} is already in use; change LINKEDIN_REDIRECT_URI.`) : err),
    );
    server.listen(port, redirect.hostname.replace(/^\[|\]$/g, ""), () => resolve());
  });

  timer = setTimeout(() => {
    settle.reject(new Error("Timed out waiting for LinkedIn authorization."));
    close();
  }, opts.timeoutMs ?? 5 * 60_000);
  timer.unref();

  return { url, state, done, close };
}
