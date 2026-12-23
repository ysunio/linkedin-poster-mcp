import { describe, expect, it } from "vitest";
import { buildAuthorizeUrl, exchangeCode, fetchUserInfo, refreshAccessToken, startLocalAuth } from "../src/auth.js";
import type { StoredCredentials } from "../src/tokenStore.js";
import { fakeFetch, json, testConfig } from "./helpers.js";

describe("OAuth helpers", () => {
  it("builds a valid LinkedIn authorization URL", () => {
    const cfg = testConfig({ clientId: "cid", clientSecret: "csec", scopes: ["openid", "profile", "w_member_social"] });
    const url = new URL(buildAuthorizeUrl(cfg, "state-xyz"));
    expect(url.origin + url.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("redirect_uri")).toBe(cfg.redirectUri);
    expect(url.searchParams.get("state")).toBe("state-xyz");
    expect(url.searchParams.get("scope")).toBe("openid profile w_member_social");
  });

  it("exchanges an authorization code for a token", async () => {
    const ff = fakeFetch([
      [
        "POST",
        "/oauth/v2/accessToken",
        (call) => {
          const p = new URLSearchParams(String(call.rawBody));
          expect(p.get("grant_type")).toBe("authorization_code");
          expect(p.get("code")).toBe("code-123");
          expect(p.get("client_id")).toBe("cid");
          expect(p.get("client_secret")).toBe("csec");
          return json({ access_token: "tok-1", expires_in: 5184000, scope: "openid w_member_social" });
        },
      ],
    ]);
    const cfg = testConfig({ clientId: "cid", clientSecret: "csec" });
    const token = await exchangeCode(cfg, "code-123", ff);
    expect(token.access_token).toBe("tok-1");
    expect(token.expires_in).toBe(5184000);
  });

  it("refreshes an access token", async () => {
    const ff = fakeFetch([
      [
        "POST",
        "/oauth/v2/accessToken",
        (call) => {
          const p = new URLSearchParams(String(call.rawBody));
          expect(p.get("grant_type")).toBe("refresh_token");
          expect(p.get("refresh_token")).toBe("rtok-1");
          return json({ access_token: "tok-2", expires_in: 5184000 });
        },
      ],
    ]);
    const cfg = testConfig({ clientId: "cid", clientSecret: "csec" });
    const token = await refreshAccessToken(cfg, "rtok-1", ff);
    expect(token.access_token).toBe("tok-2");
  });

  it("fetches userinfo", async () => {
    const ff = fakeFetch([
      [
        "GET",
        "/v2/userinfo",
        (call) => {
          expect(call.headers.authorization).toBe("Bearer tok-1");
          return json({ sub: "member42", name: "Ada Lovelace", email: "ada@example.com" });
        },
      ],
    ]);
    const info = await fetchUserInfo(testConfig(), "tok-1", ff);
    expect(info.sub).toBe("member42");
    expect(info.name).toBe("Ada Lovelace");
  });
});

describe("startLocalAuth", () => {
  it("completes the local callback flow and rejects mismatched state", async () => {
    const port = 34567 + Math.floor(Math.random() * 10000);
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const cfg = testConfig({ clientId: "cid", clientSecret: "csec", redirectUri });
    const ff = fakeFetch([
      ["POST", "/oauth/v2/accessToken", () => json({ access_token: "fresh-tok", expires_in: 3600, scope: "openid w_member_social" })],
      ["GET", "/v2/userinfo", () => json({ sub: "u99", name: "Grace Hopper", email: "grace@example.com" })],
    ]);

    let saved: StoredCredentials | undefined;
    const pending = await startLocalAuth(cfg, {
      fetchImpl: ff,
      timeoutMs: 10_000,
      onCredentials: async (c) => {
        saved = c;
      },
    });

    try {
      // Wrong state should return 400 and keep waiting
      const badRes = await fetch(`${redirectUri}?code=abc&state=wrong`);
      expect(badRes.status).toBe(400);

      // Valid callback
      const okRes = await fetch(`${redirectUri}?code=good-code&state=${pending.state}`);
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toContain("Grace Hopper");

      const creds = await pending.done;
      expect(creds.access_token).toBe("fresh-tok");
      expect(creds.person_urn).toBe("urn:li:person:u99");
      expect(saved?.access_token).toBe("fresh-tok");
    } finally {
      pending.close();
    }
  });

  it("handles OAuth error query params", async () => {
    const port = 34567 + Math.floor(Math.random() * 10000);
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    const cfg = testConfig({ clientId: "cid", clientSecret: "csec", redirectUri });

    const pending = await startLocalAuth(cfg, {
      timeoutMs: 10_000,
      onCredentials: async () => undefined,
    });

    try {
      const res = await fetch(`${redirectUri}?error=user_cancelled_login&error_description=User+cancelled`);
      expect(res.status).toBe(400);
      await expect(pending.done).rejects.toThrow(/User cancelled/);
    } finally {
      pending.close();
    }
  });
});
