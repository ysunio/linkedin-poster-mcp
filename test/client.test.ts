import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LinkedInClient, MAX_COMMENT_CHARS, MAX_POST_CHARS, versionMonthsBack } from "../src/client.js";
import { AuthRequiredError, LinkedInApiError } from "../src/errors.js";
import { TokenStore } from "../src/tokenStore.js";
import { fakeFetch, json, noSleep, silent, testConfig } from "./helpers.js";

describe("LinkedInClient", () => {
  it("creates a text post with little-text escaping and hashtags", async () => {
    const ff = fakeFetch([
      [
        "POST",
        "/rest/posts",
        (call) => {
          expect(call.headers.authorization).toBe("Bearer test-token");
          expect(call.headers["linkedin-version"]).toBe("202611");
          expect(call.headers["x-restli-protocol-version"]).toBe("2.0.0");
          expect(call.body).toEqual({
            author: "urn:li:person:abc123",
            commentary: "Shipping \\(v1\\) of {hashtag|\\#|MCP}!",
            visibility: "PUBLIC",
            distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
            lifecycleState: "PUBLISHED",
            isReshareDisabledByAuthor: false,
          });
          return json(undefined, 201, { "x-restli-id": "urn:li:share:999" });
        },
      ],
    ]);

    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    const res = await client.createPost({ text: "Shipping (v1) of #MCP!" });
    expect(res).toEqual({
      dryRun: false,
      postUrn: "urn:li:share:999",
      url: "https://www.linkedin.com/feed/update/urn:li:share:999/",
      author: "urn:li:person:abc123",
      visibility: "PUBLIC",
    });
  });

  it("creates a post with a link preview", async () => {
    const ff = fakeFetch([
      [
        "POST",
        "/rest/posts",
        (call) => {
          expect((call.body as Record<string, unknown>).content).toEqual({
            article: { source: "https://example.com/post", title: "My Article", description: "Read this" },
          });
          return json(undefined, 201, { "x-restli-id": "urn:li:share:1001" });
        },
      ],
    ]);
    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    const res = await client.createPost({
      text: "Check this out",
      visibility: "CONNECTIONS",
      link: { url: "https://example.com/post", title: "My Article", description: "Read this" },
    });
    expect(res.dryRun).toBe(false);
    if (!res.dryRun) expect(res.postUrn).toBe("urn:li:share:1001");
  });

  it("uploads local images and creates a single-image or multi-image post", async () => {
    const dir = await mkdtemp(join(tmpdir(), "li-img-"));
    try {
      const img1 = join(dir, "a.png");
      const img2 = join(dir, "b.jpg");
      await writeFile(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      await writeFile(img2, Buffer.from([0xff, 0xd8, 0xff]));

      let uploadCount = 0;
      const ff = fakeFetch([
        [
          "POST",
          "/rest/images",
          (call) => {
            expect(call.url.searchParams.get("action")).toBe("initializeUpload");
            uploadCount++;
            return json({
              value: {
                uploadUrl: `https://api.linkedin.com/mediaUpload/img-${uploadCount}`,
                image: `urn:li:image:C00${uploadCount}`,
              },
            });
          },
        ],
        [
          "PUT",
          /^\/mediaUpload\/img-\d+$/,
          (call) => {
            expect(call.headers["content-type"]).toMatch(/^image\/(png|jpeg)$/);
            return new Response(null, { status: 201 });
          },
        ],
        [
          "POST",
          "/rest/posts",
          (call) => {
            const b = call.body as Record<string, unknown>;
            expect(b.content).toEqual({
              multiImage: {
                images: [
                  { id: "urn:li:image:C001", altText: "first" },
                  { id: "urn:li:image:C002" },
                ],
              },
            });
            return json(undefined, 201, { "x-restli-id": "urn:li:ugcPost:555" });
          },
        ],
      ]);

      const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
      const res = await client.createPost({
        text: "Two pics",
        images: [{ source: img1, altText: "first" }, { source: img2 }],
      });
      expect(res.dryRun).toBe(false);
      if (!res.dryRun) expect(res.postUrn).toBe("urn:li:ugcPost:555");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports dry_run without making HTTP calls", async () => {
    const ff = fakeFetch([]);
    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    const res = await client.createPost({ text: "Preview only", dryRun: true });
    expect(res.dryRun).toBe(true);
    expect(ff.calls).toHaveLength(0);
  });

  it("validates post constraints", async () => {
    const client = new LinkedInClient(testConfig(), { fetch: fakeFetch([]), sleep: noSleep, log: silent });
    await expect(client.createPost({ text: "   " })).rejects.toThrow(/empty/i);
    await expect(client.createPost({ text: "a".repeat(MAX_POST_CHARS + 1) })).rejects.toThrow(/3000/);
    await expect(
      client.createPost({ text: "both", link: { url: "https://x.com" }, images: [{ source: "/a.png" }] }),
    ).rejects.toThrow(/not both/i);
    await expect(
      client.createPost({ text: "org", author: "urn:li:organization:123", visibility: "CONNECTIONS" }),
    ).rejects.toThrow(/CONNECTIONS/);
  });

  it("deletes a post", async () => {
    const ff = fakeFetch([
      [
        "DELETE",
        "/rest/posts/urn%3Ali%3Ashare%3A999",
        (call) => {
          expect(call.headers["x-restli-protocol-version"]).toBe("2.0.0");
          expect(call.headers["linkedin-version"]).toBe("202611");
          return new Response(null, { status: 204 });
        },
      ],
    ]);
    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    const res = await client.deletePost("https://www.linkedin.com/feed/update/urn:li:share:999/");
    expect(res).toEqual({ dryRun: false, deleted: "urn:li:share:999" });
  });

  it("comments on a post URL", async () => {
    const ff = fakeFetch([
      [
        "POST",
        "/rest/socialActions/urn%3Ali%3Aactivity%3A7123456789012345678/comments",
        (call) => {
          expect(call.body).toEqual({
            actor: "urn:li:person:abc123",
            object: "urn:li:activity:7123456789012345678",
            message: { text: "Great post!" },
          });
          return json({ id: "8888", $URN: "urn:li:comment:(urn:li:activity:7123456789012345678,8888)" }, 201);
        },
      ],
    ]);
    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    const res = await client.createComment({
      target: "https://www.linkedin.com/posts/jane_hello-activity-7123456789012345678-XyZ",
      text: "Great post!",
    });
    expect(res).toEqual({
      dryRun: false,
      commentUrn: "urn:li:comment:(urn:li:activity:7123456789012345678,8888)",
      commentId: "8888",
      postUrn: "urn:li:activity:7123456789012345678",
      parentComment: undefined,
      actor: "urn:li:person:abc123",
      url: "https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678/?commentUrn=urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A7123456789012345678%2C8888%29",
    });
  });

  it("replies to a comment with Rest.li 2.0 %28/%29 encoding and flattens reply-to-reply to the top-level comment", async () => {
    const ff = fakeFetch([
      [
        "POST",
        "/rest/socialActions/urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A7100000000000000001%2C55%29/comments",
        (call) => {
          expect(call.body).toEqual({
            actor: "urn:li:person:abc123",
            object: "urn:li:activity:7100000000000000001",
            parentComment: "urn:li:comment:(urn:li:activity:7100000000000000001,55)",
            message: { text: "Replying!" },
          });
          return json({ id: "99" }, 201);
        },
      ],
    ]);
    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    // Passing a nested reply URN should still attach to top-level comment 55
    const res = await client.createComment({
      target: "urn:li:comment:(urn:li:comment:(urn:li:activity:7100000000000000001,55),66)",
      text: "Replying!",
    });
    expect(res.dryRun).toBe(false);
    if (!res.dryRun) {
      expect(res.parentComment).toBe("urn:li:comment:(urn:li:activity:7100000000000000001,55)");
      expect(res.postUrn).toBe("urn:li:activity:7100000000000000001");
      expect(res.commentId).toBe("99");
    }
  });

  it("rejects empty or overly long comments", async () => {
    const client = new LinkedInClient(testConfig(), { fetch: fakeFetch([]), sleep: noSleep, log: silent });
    await expect(client.createComment({ target: "urn:li:activity:1234567890", text: "" })).rejects.toThrow(/empty/i);
    await expect(
      client.createComment({ target: "urn:li:activity:1234567890", text: "x".repeat(MAX_COMMENT_CHARS + 1) }),
    ).rejects.toThrow(/1250/);
  });

  it("deletes and lists comments", async () => {
    const ff = fakeFetch([
      [
        "DELETE",
        "/rest/socialActions/urn%3Ali%3Aactivity%3A7100000000000000001/comments/55",
        (call) => {
          expect(call.url.searchParams.get("actor")).toBe("urn:li:person:abc123");
          return new Response(null, { status: 204 });
        },
      ],
      [
        "GET",
        "/rest/socialActions/urn%3Ali%3Aactivity%3A7100000000000000001/comments",
        () =>
          json({
            elements: [{ $URN: "urn:li:comment:(urn:li:activity:7100000000000000001,55)", actor: "urn:li:person:x", message: { text: "Hi" } }],
            paging: { start: 0, count: 10, total: 1 },
          }),
      ],
    ]);
    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    expect(await client.deleteComment({ commentUrn: "urn:li:comment:(activity:7100000000000000001,55)" })).toEqual({
      dryRun: false,
      deleted: "urn:li:comment:(urn:li:activity:7100000000000000001,55)",
    });
    const list = await client.listComments({ target: "urn:li:activity:7100000000000000001" });
    expect(list.comments).toEqual([{ commentUrn: "urn:li:comment:(urn:li:activity:7100000000000000001,55)", actor: "urn:li:person:x", text: "Hi", created: undefined }]);
  });

  it("adds and removes reactions", async () => {
    const ff = fakeFetch([
      [
        "POST",
        "/rest/reactions",
        (call) => {
          expect(call.url.searchParams.get("actor")).toBe("urn:li:person:abc123");
          expect(call.body).toEqual({ root: "urn:li:activity:7100000000000000001", reactionType: "PRAISE" });
          return new Response(null, { status: 201 });
        },
      ],
      [
        "DELETE",
        "/rest/reactions/(actor:urn%3Ali%3Aperson%3Aabc123,entity:urn%3Ali%3Aactivity%3A7100000000000000001)",
        () => new Response(null, { status: 204 }),
      ],
    ]);
    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    expect(await client.react({ target: "urn:li:activity:7100000000000000001", reactionType: "PRAISE" })).toEqual({
      dryRun: false,
      reacted: "urn:li:activity:7100000000000000001",
      reactionType: "PRAISE",
      actor: "urn:li:person:abc123",
    });
    expect(await client.removeReaction({ target: "urn:li:activity:7100000000000000001" })).toEqual({
      dryRun: false,
      removed: "urn:li:activity:7100000000000000001",
      actor: "urn:li:person:abc123",
    });
  });

  it("percent-encodes parentheses when removing a reaction on a comment", async () => {
    const ff = fakeFetch([
      [
        "DELETE",
        "/rest/reactions/(actor:urn%3Ali%3Aperson%3Aabc123,entity:urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A7100000000000000001%2C55%29)",
        () => new Response(null, { status: 204 }),
      ],
    ]);
    const client = new LinkedInClient(testConfig(), { fetch: ff, sleep: noSleep, log: silent });
    expect(await client.removeReaction({ target: "urn:li:comment:(activity:7100000000000000001,55)" })).toEqual({
      dryRun: false,
      removed: "urn:li:comment:(urn:li:activity:7100000000000000001,55)",
      actor: "urn:li:person:abc123",
    });
  });

  it("attaches actionable hints to LinkedInApiError", () => {
    const getComments403 = new LinkedInApiError({
      status: 403,
      method: "GET",
      path: "/rest/socialActions/urn%3Ali%3Aactivity%3A123/comments",
      body: { message: "Forbidden" },
    });
    expect(getComments403.hint).toMatch(/r_member_social/);

    const post403 = new LinkedInApiError({
      status: 403,
      method: "POST",
      path: "/rest/posts",
      body: { message: "Not enough permissions" },
    });
    expect(post403.hint).toMatch(/w_member_social/);

    const version426 = new LinkedInApiError({
      status: 426,
      method: "POST",
      path: "/rest/posts",
      body: { code: "NONEXISTENT_VERSION", message: "Sunset" },
    });
    expect(version426.hint).toMatch(/LinkedIn-Version/);
  });

  it("auto-negotiates LinkedIn-Version on 426 NONEXISTENT_VERSION", async () => {
    const versionsSeen: string[] = [];
    const ff = fakeFetch([
      [
        "POST",
        "/rest/posts",
        (call) => {
          const v = call.headers["linkedin-version"]!;
          versionsSeen.push(v);
          if (v !== "202609") return json({ code: "NONEXISTENT_VERSION", message: "Version not active" }, 426);
          return json(undefined, 201, { "x-restli-id": "urn:li:share:42" });
        },
      ],
    ]);
    const client = new LinkedInClient(testConfig({ apiVersion: undefined }), {
      fetch: ff,
      sleep: noSleep,
      log: silent,
      now: () => new Date("2026-12-15T00:00:00Z"),
    });
    expect(client.apiVersion).toBe("202611");
    const res = await client.createPost({ text: "hello" });
    expect(res.dryRun).toBe(false);
    expect(versionsSeen).toEqual(["202611", "202610", "202609"]);
    expect(client.apiVersion).toBe("202609");
  });

  it("retries 429 and idempotent 5xx, does not retry non-idempotent POST 500", async () => {
    let getTries = 0;
    let postTries = 0;
    const ff = fakeFetch([
      [
        "GET",
        "/rest/socialActions/urn%3Ali%3Aactivity%3A1234567890/comments",
        () => {
          getTries++;
          if (getTries === 1) return json({ message: "slow down" }, 429, { "retry-after": "1" });
          if (getTries === 2) return json({ message: "oops" }, 503);
          return json({ elements: [] });
        },
      ],
      [
        "POST",
        "/rest/posts",
        () => {
          postTries++;
          return json({ message: "server boom" }, 500);
        },
      ],
    ]);

    const client = new LinkedInClient(testConfig({ maxRetries: 3 }), { fetch: ff, sleep: noSleep, log: silent });
    const list = await client.listComments({ target: "urn:li:activity:1234567890" });
    expect(list.comments).toEqual([]);
    expect(getTries).toBe(3);

    await expect(client.createPost({ text: "no dup" })).rejects.toBeInstanceOf(LinkedInApiError);
    expect(postTries).toBe(1);
  });

  it("refreshes expired stored tokens automatically", async () => {
    const dir = await mkdtemp(join(tmpdir(), "li-ref-"));
    try {
      const store = new TokenStore(join(dir, "creds.json"));
      const now = 1_700_000_000_000;
      await store.save({
        access_token: "old-tok",
        expires_at: now - 1000,
        refresh_token: "rtok",
        refresh_token_expires_at: now + 86_400_000,
        person_urn: "urn:li:person:me1",
      });
      const ff = fakeFetch([
        ["POST", "/oauth/v2/accessToken", () => json({ access_token: "new-tok", expires_in: 3600 })],
        [
          "POST",
          "/rest/posts",
          (call) => {
            expect(call.headers.authorization).toBe("Bearer new-tok");
            return json(undefined, 201, { "x-restli-id": "urn:li:share:77" });
          },
        ],
      ]);
      const client = new LinkedInClient(
        testConfig({ accessToken: undefined, personUrn: undefined, clientId: "cid", clientSecret: "csec", tokenFile: store.file }),
        { fetch: ff, tokenStore: store, sleep: noSleep, log: silent, now: () => new Date(now) },
      );
      const res = await client.createPost({ text: "refreshed" });
      expect(res.dryRun).toBe(false);
      expect((await store.load())?.access_token).toBe("new-tok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("throws AuthRequiredError when unauthenticated", async () => {
    const client = new LinkedInClient(testConfig({ accessToken: undefined }), { fetch: fakeFetch([]), sleep: noSleep, log: silent });
    await expect(client.getAccessToken()).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("computes versionMonthsBack across year boundaries", () => {
    expect(versionMonthsBack(new Date("2026-01-15T00:00:00Z"), 1)).toBe("202512");
    expect(versionMonthsBack(new Date("2026-03-01T00:00:00Z"), 3)).toBe("202512");
  });
});
