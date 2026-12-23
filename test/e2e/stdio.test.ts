import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);
const CLI = resolve(import.meta.dirname, "../../dist/cli.js");

describe("stdio e2e & CLI", () => {
  let mockServer: Server;
  let baseUrl: string;
  const received: Array<{ method: string; url: string; body: unknown }> = [];

  beforeAll(async () => {
    mockServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      received.push({ method: req.method ?? "GET", url: req.url ?? "/", body });

      if (req.method === "POST" && req.url === "/rest/posts") {
        res.writeHead(201, { "Content-Type": "application/json", "x-restli-id": "urn:li:share:7001" }).end();
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/rest/socialActions/") && req.url.endsWith("/comments")) {
        res
          .writeHead(201, { "Content-Type": "application/json" })
          .end(JSON.stringify({ id: "9001", $URN: "urn:li:comment:(urn:li:share:7001,9001)" }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ message: "not found" }));
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", () => r()));
    const addr = mockServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => mockServer.close(() => r()));
  });

  it("spawns the built CLI over stdio and posts + comments against a mock LinkedIn API", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI],
      env: {
        ...process.env,
        LINKEDIN_ACCESS_TOKEN: "e2e-token",
        LINKEDIN_PERSON_URN: "urn:li:person:e2e1",
        LINKEDIN_API_VERSION: "202611",
        LINKEDIN_API_BASE_URL: baseUrl,
      },
    });
    const client = new Client({ name: "e2e-client", version: "0.0.1" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.some((t) => t.name === "linkedin_create_comment")).toBe(true);

      const post = await client.callTool({ name: "linkedin_create_post", arguments: { text: "E2E post #test" } });
      expect(post.isError).toBeFalsy();
      const postData = JSON.parse((post.content as Array<{ text: string }>)[0]!.text);
      expect(postData.postUrn).toBe("urn:li:share:7001");

      const comment = await client.callTool({
        name: "linkedin_create_comment",
        arguments: { target: postData.url, text: "E2E comment!" },
      });
      expect(comment.isError).toBeFalsy();
      const commentData = JSON.parse((comment.content as Array<{ text: string }>)[0]!.text);
      expect(commentData.commentUrn).toBe("urn:li:comment:(urn:li:share:7001,9001)");
    } finally {
      await client.close();
    }
  });

  it("supports CLI subcommands (config, post --dry-run, comment --dry-run, --help)", async () => {
    const { stdout: help } = await execFileAsync(process.execPath, [CLI, "--help"]);
    expect(help).toContain("linkedin-poster-mcp");

    const { stdout: cfg } = await execFileAsync(process.execPath, [CLI, "config", "gemini-cli"]);
    expect(cfg).toContain("mcpServers");
    expect(cfg).toContain("LINKEDIN_CLIENT_ID");

    const { stdout: dryPost } = await execFileAsync(process.execPath, [CLI, "post", "Hello (world)", "--dry-run"], {
      env: { ...process.env, LINKEDIN_PERSON_URN: "urn:li:person:cli1" },
    });
    expect(JSON.parse(dryPost)).toMatchObject({
      dryRun: true,
      request: { method: "POST", path: "/rest/posts", body: { commentary: "Hello \\(world\\)" } },
    });

    const { stdout: dryComment } = await execFileAsync(
      process.execPath,
      [CLI, "comment", "https://www.linkedin.com/feed/update/urn:li:activity:7123456789012345678/", "Nice!"],
      { env: { ...process.env, LINKEDIN_PERSON_URN: "urn:li:person:cli1", LINKEDIN_DRY_RUN: "true" } },
    );
    expect(JSON.parse(dryComment)).toMatchObject({
      dryRun: true,
      request: {
        method: "POST",
        path: "/rest/socialActions/urn%3Ali%3Aactivity%3A7123456789012345678/comments",
        body: { actor: "urn:li:person:cli1", object: "urn:li:activity:7123456789012345678", message: { text: "Nice!" } },
      },
    });
  });
});
