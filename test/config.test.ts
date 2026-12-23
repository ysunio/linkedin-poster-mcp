import { describe, expect, it } from "vitest";
import { DEFAULT_REDIRECT_URI, DEFAULT_SCOPES, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig({ HOME: "/home/u", XDG_CONFIG_HOME: "/cfg" });
    expect(c.scopes).toEqual(DEFAULT_SCOPES);
    expect(c.redirectUri).toBe(DEFAULT_REDIRECT_URI);
    expect(c.tokenFile).toBe("/cfg/linkedin-poster-mcp/credentials.json");
    expect(c.dryRun).toBe(false);
    expect(c.apiBaseUrl).toBe("https://api.linkedin.com");
    expect(c.apiVersion).toBeUndefined();
  });

  it("reads overrides and trims blanks", () => {
    const c = loadConfig({
      LINKEDIN_ACCESS_TOKEN: "  tok  ",
      LINKEDIN_CLIENT_ID: "",
      LINKEDIN_SCOPES: "openid, w_member_social",
      LINKEDIN_API_VERSION: "202610",
      LINKEDIN_PERSON_URN: "urn:li:person:Ab-1_c",
      LINKEDIN_DRY_RUN: "TRUE",
      LINKEDIN_API_BASE_URL: "http://127.0.0.1:9999/",
    });
    expect(c.accessToken).toBe("tok");
    expect(c.clientId).toBeUndefined();
    expect(c.scopes).toEqual(["openid", "w_member_social"]);
    expect(c.apiVersion).toBe("202610");
    expect(c.personUrn).toBe("urn:li:person:Ab-1_c");
    expect(c.dryRun).toBe(true);
    expect(c.apiBaseUrl).toBe("http://127.0.0.1:9999");
  });

  it("validates version, person URN, timeout and retry formats", () => {
    expect(() => loadConfig({ LINKEDIN_API_VERSION: "2026-10" })).toThrow(/YYYYMM/);
    expect(() => loadConfig({ LINKEDIN_PERSON_URN: "abc" })).toThrow(/urn:li:person/);
    expect(() => loadConfig({ LINKEDIN_TIMEOUT_MS: "abc" })).toThrow(/LINKEDIN_TIMEOUT_MS/);
    expect(() => loadConfig({ LINKEDIN_TIMEOUT_MS: "0" })).toThrow(/LINKEDIN_TIMEOUT_MS/);
    expect(() => loadConfig({ LINKEDIN_MAX_RETRIES: "-1" })).toThrow(/LINKEDIN_MAX_RETRIES/);
    expect(() => loadConfig({ LINKEDIN_MAX_RETRIES: "1.5" })).toThrow(/LINKEDIN_MAX_RETRIES/);
  });
});
