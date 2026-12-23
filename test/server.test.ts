import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../src/server.js";
import { startHttpServer } from "../src/http.js";
import { fakeFetch, json, noSleep, silent, testConfig } from "./helpers.js";

async function connectInMemory(routes: Parameters<typeof fakeFetch>[0] = [], cfgOverrides = {}) {
  const ff = fakeFetch(routes);
  const { server } = createServer(testConfig(cfgOverrides), { fetch: ff, sleep: noSleep, log: silent });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server, ff, close: () => Promise.all([client.close(), server.close()]) };
}

function parseText(res: { content: Array<{ type: string; text?: string }> }) {
  const t = res.content.find((c) => c.type === "text")?.text;
  return t ? JSON.parse(t) : undefined;
}

describe("MCP server (in-memory)", () => {
  it("exposes all expected tools with annotations", async () => {
    const { client, close } = await connectInMemory();
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "linkedin_auth_start",
        "linkedin_auth_status",
        "linkedin_create_comment",
        "linkedin_create_post",
        "linkedin_delete_comment",
        "linkedin_delete_post",
        "linkedin_get_profile",
        "linkedin_list_comments",
        "linkedin_react",
        "linkedin_remove_reaction",
        "linkedin_resolve_post",
      ]);
      const del = tools.find((t) => t.name === "linkedin_delete_post");
      expect(del?.annotations?.destructiveHint).toBe(true);
      const status = tools.find((t) => t.name === "linkedin_auth_status");
      expect(status?.annotations?.readOnlyHint).toBe(true);
    } finally {
      await close();
    }
  });

  it("calls auth_status, resolve_post, create_post, create_comment, react", async () => {
    const { client, close } = await connectInMemory([
      ["POST", "/rest/posts", () => json(undefined, 201, { "x-restli-id": "urn:li:share:321" })],
      [
        "POST",
        "/rest/socialActions/urn%3Ali%3Ashare%3A321/comments",
        () => json({ id: "777", $URN: "urn:li:comment:(urn:li:share:321,777)" }, 201),
      ],
      ["POST", "/rest/reactions", () => new Response(null, { status: 201 })],
    ]);
    try {
      const st = await client.callTool({ name: "linkedin_auth_status", arguments: {} });
      expect(st.isError).toBeFalsy();
      expect(parseText(st as never)).toMatchObject({ authenticated: true, tokenSource: "env:LINKEDIN_ACCESS_TOKEN" });

      const resolved = await client.callTool({
        name: "linkedin_resolve_post",
        arguments: { target: "https://www.linkedin.com/posts/alice_demo-activity-7123456789012345678-AbCd" },
      });
      expect(parseText(resolved as never)).toMatchObject({ postUrn: "urn:li:activity:7123456789012345678" });

      const post = await client.callTool({
        name: "linkedin_create_post",
        arguments: { text: "Hello #LinkedIn!" },
      });
      expect(post.isError).toBeFalsy();
      expect(parseText(post as never)).toMatchObject({ postUrn: "urn:li:share:321", hashtags: ["LinkedIn"] });

      const comment = await client.callTool({
        name: "linkedin_create_comment",
        arguments: { target: "urn:li:share:321", text: "First comment!" },
      });
      expect(comment.isError).toBeFalsy();
      expect(parseText(comment as never)).toMatchObject({
        commentUrn: "urn:li:comment:(urn:li:share:321,777)",
        postUrn: "urn:li:share:321",
      });

      const react = await client.callTool({
        name: "linkedin_react",
        arguments: { target: "urn:li:share:321", reaction: "INTEREST" },
      });
      expect(react.isError).toBeFalsy();
      expect(parseText(react as never)).toMatchObject({ reacted: "urn:li:share:321", reactionType: "INTEREST" });
    } finally {
      await close();
    }
  });

  it("returns structured error + hint when LinkedIn returns 403", async () => {
    const { client, close } = await connectInMemory([
      ["POST", "/rest/posts", () => json({ message: "Not enough permissions" }, 403)],
    ]);
    try {
      const res = await client.callTool({ name: "linkedin_create_post", arguments: { text: "blocked" } });
      expect(res.isError).toBe(true);
      const body = parseText(res as never);
      expect(body.status).toBe(403);
      expect(body.hint).toMatch(/w_member_social/);
    } finally {
      await close();
    }
  });
});

describe("MCP server (Streamable HTTP)", () => {
  it("serves MCP tools over HTTP and enforces bearer auth", async () => {
    const ff = fakeFetch([["POST", "/rest/posts", () => json(undefined, 201, { "x-restli-id": "urn:li:share:555" })]]);
    const srv = await startHttpServer(
      testConfig(),
      { port: 0, host: "127.0.0.1", authToken: "topsecret" },
      { fetch: ff, sleep: noSleep, log: silent },
    );
    try {
      // Unauthenticated request rejected
      const unauth = await fetch(srv.url, { method: "POST", body: "{}" });
      expect(unauth.status).toBe(401);

      // Health check works
      const health = await fetch(`http://127.0.0.1:${srv.port}/health`);
      expect(health.status).toBe(200);

      // Authenticated MCP client works
      const transport = new StreamableHTTPClientTransport(new URL(srv.url), {
        requestInit: { headers: { Authorization: "Bearer topsecret" } },
      });
      const client = new Client({ name: "http-test", version: "0.0.1" });
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.length).toBe(11);
      const res = await client.callTool({ name: "linkedin_create_post", arguments: { text: "via http" } });
      expect(parseText(res as never)).toMatchObject({ postUrn: "urn:li:share:555" });
      await client.close();
    } finally {
      await new Promise<void>((r) => srv.http.close(() => r()));
    }
  });
});
