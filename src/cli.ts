#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import * as util from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { defaultTokenFile, loadConfig } from "./config.js";
import { createServer, SERVER_NAME } from "./server.js";
import { startHttpServer } from "./http.js";
import { LinkedInClient } from "./client.js";
import { TokenStore } from "./tokenStore.js";
import { openInBrowser, startLocalAuth } from "./auth.js";
import { CLIENTS, configSnippet, launchSpec, type ClientName } from "./configSnippets.js";
import { LinkedInApiError } from "./errors.js";
import { VERSION } from "./version.js";

const HELP = `${SERVER_NAME} v${VERSION} — LinkedIn MCP server (official LinkedIn API)

Usage:
  linkedin-poster-mcp [serve]                 Run the MCP server over stdio (default)
  linkedin-poster-mcp serve --http [--port 3333] [--host 127.0.0.1]
                                              Run as Streamable HTTP server at /mcp
  linkedin-poster-mcp auth [--no-browser]     Sign in with LinkedIn (OAuth) and save credentials
  linkedin-poster-mcp status                  Show auth status and the connected member
  linkedin-poster-mcp logout                  Delete saved credentials
  linkedin-poster-mcp config [client] [--npx] Print MCP config for a client:
                                              ${CLIENTS.join(", ")}
  linkedin-poster-mcp post "<text>" [--visibility PUBLIC|CONNECTIONS] [--link URL] [--image PATH]... [--dry-run]
  linkedin-poster-mcp comment <post-url-or-urn> "<text>" [--dry-run]

Global options:
  --env-file <path>   Load environment variables from a .env file
  -h, --help          Show help
  -v, --version       Show version

Environment:
  LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET  OAuth app credentials (for auth + refresh)
  LINKEDIN_ACCESS_TOKEN                        Use a token directly instead of the saved one
  LINKEDIN_PERSON_URN                          urn:li:person:<id> (skip /userinfo lookup)
  LINKEDIN_REDIRECT_URI                        default http://localhost:8765/callback
  LINKEDIN_SCOPES                              default "openid profile email w_member_social"
  LINKEDIN_API_VERSION                         YYYYMM; auto-negotiated when unset
  LINKEDIN_TOKEN_FILE                          default ~/.config/linkedin-poster-mcp/credentials.json
  LINKEDIN_DRY_RUN=true                        Never send write requests (preview only)
  MCP_HTTP_TOKEN                               Require this bearer token in HTTP mode

A .env file at ~/.config/linkedin-poster-mcp/.env is loaded automatically if present.
`;

function loadEnvFile(path: string, override = false) {
  const text = readFileSync(path, "utf8");
  const parse = (util as unknown as { parseEnv?: (s: string) => Record<string, string> }).parseEnv;
  const vars: Record<string, string> = parse
    ? parse(text)
    : Object.fromEntries(
        text
          .split(/\r?\n/)
          .map((l) => l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/))
          .filter((m): m is RegExpMatchArray => Boolean(m))
          .map((m) => [m[1]!, (m[2] ?? "").replace(/^(['"])(.*)\1$/, "$2")]),
      );
  for (const [k, v] of Object.entries(vars)) if (override || process.env[k] === undefined) process.env[k] = v;
}

const out = (s: string) => process.stdout.write(`${s}\n`);
const err = (s: string) => process.stderr.write(`${s}\n`);

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      "env-file": { type: "string" },
      http: { type: "boolean" },
      port: { type: "string" },
      host: { type: "string" },
      npx: { type: "boolean" },
      "no-browser": { type: "boolean" },
      "dry-run": { type: "boolean" },
      visibility: { type: "string" },
      link: { type: "string" },
      image: { type: "string", multiple: true },
      json: { type: "boolean" },
    },
  });

  if (values.version) return out(VERSION), 0;
  if (values.help) return out(HELP), 0;

  if (values["env-file"]) loadEnvFile(values["env-file"], true);
  const defaultEnv = join(dirname(defaultTokenFile()), ".env");
  if (existsSync(defaultEnv)) loadEnvFile(defaultEnv);

  const [cmd = "serve", ...rest] = positionals;
  const config = loadConfig();

  switch (cmd) {
    case "serve": {
      if (values.http) {
        const { url } = await startHttpServer(config, {
          port: Number(values.port ?? process.env.PORT ?? 3333),
          host: values.host ?? "127.0.0.1",
          authToken: process.env.MCP_HTTP_TOKEN,
        });
        err(`${SERVER_NAME} v${VERSION} listening on ${url}`);
        return await new Promise<number>(() => undefined); // run until killed
      }
      const { server } = createServer(config);
      await server.connect(new StdioServerTransport());
      err(`${SERVER_NAME} v${VERSION} running on stdio`);
      return await new Promise<number>(() => undefined);
    }

    case "auth": {
      const store = new TokenStore(config.tokenFile);
      const pending = await startLocalAuth(config, { onCredentials: (c) => store.save(c) });
      err("Open this URL to authorize LinkedIn access:\n");
      err(`  ${pending.url}\n`);
      if (!values["no-browser"]) openInBrowser(pending.url);
      err(`Waiting for redirect on ${config.redirectUri} …`);
      const creds = await pending.done;
      err(`\n✅ Connected${creds.name ? ` as ${creds.name}` : ""}${creds.person_urn ? ` (${creds.person_urn})` : ""}.`);
      err(`   Credentials saved to ${config.tokenFile}`);
      if (creds.expires_at) err(`   Token expires ${new Date(creds.expires_at).toISOString()}${creds.refresh_token ? " (auto-refresh enabled)" : ""}`);
      if (!creds.person_urn) err("   ⚠ Could not read your member id (missing openid/profile scope). Set LINKEDIN_PERSON_URN.");
      return 0;
    }

    case "status": {
      const store = new TokenStore(config.tokenFile);
      const stored = await store.load();
      const client = new LinkedInClient(config);
      const status: Record<string, unknown> = {
        tokenSource: config.accessToken ? "env:LINKEDIN_ACCESS_TOKEN" : stored ? config.tokenFile : null,
        oauthConfigured: Boolean(config.clientId && config.clientSecret),
        dryRun: config.dryRun,
      };
      if (stored && !config.accessToken) {
        status.member = stored.name ? `${stored.name} (${stored.person_urn})` : stored.person_urn;
        status.expiresAt = stored.expires_at ? new Date(stored.expires_at).toISOString() : "unknown";
        status.scopes = stored.scope;
      }
      if (status.tokenSource) {
        try {
          const id = await client.getIdentity(true);
          status.verified = `token valid for ${id.name ?? id.personUrn}`;
        } catch (e) {
          status.verified = `could not verify token: ${(e as Error).message}`;
        }
      } else {
        status.nextStep = "Run `linkedin-poster-mcp auth` (requires LINKEDIN_CLIENT_ID/SECRET) or set LINKEDIN_ACCESS_TOKEN.";
      }
      out(JSON.stringify(status, null, 2));
      return status.tokenSource ? 0 : 1;
    }

    case "whoami": {
      const id = await new LinkedInClient(config).getIdentity(true);
      out(JSON.stringify(id, null, 2));
      return 0;
    }

    case "logout": {
      const removed = await new TokenStore(config.tokenFile).clear();
      err(removed ? `Removed ${config.tokenFile}` : "No saved credentials.");
      return 0;
    }

    case "config": {
      const which = (rest[0] ?? "all") as ClientName | "all";
      if (which !== "all" && !CLIENTS.includes(which)) {
        err(`Unknown client "${which}". Choose one of: ${CLIENTS.join(", ")}`);
        return 2;
      }
      const spec = launchSpec({ npx: values.npx });
      for (const c of which === "all" ? CLIENTS.filter((c) => c !== "generic") : [which]) {
        const { where, snippet } = configSnippet(c, spec);
        out(`# ${c} — ${where}\n${snippet}\n`);
      }
      return 0;
    }

    case "post": {
      const text = rest.join(" ");
      if (!text) throw new Error('Usage: linkedin-poster-mcp post "<text>"');
      const vis = values.visibility?.toUpperCase();
      if (vis && !["PUBLIC", "CONNECTIONS", "LOGGED_IN"].includes(vis)) throw new Error("--visibility must be PUBLIC, CONNECTIONS or LOGGED_IN");
      const res = await new LinkedInClient(config).createPost({
        text,
        visibility: vis as "PUBLIC" | "CONNECTIONS" | "LOGGED_IN" | undefined,
        link: values.link ? { url: values.link } : undefined,
        images: values.image?.map((source) => ({ source })),
        dryRun: values["dry-run"],
      });
      out(JSON.stringify(res, null, 2));
      return 0;
    }

    case "comment": {
      const [target, ...words] = rest;
      const text = words.join(" ");
      if (!target || !text) throw new Error('Usage: linkedin-poster-mcp comment <post-url-or-urn> "<text>"');
      const res = await new LinkedInClient(config).createComment({ target, text, dryRun: values["dry-run"] });
      out(JSON.stringify(res, null, 2));
      return 0;
    }

    case "help":
      out(HELP);
      return 0;

    default:
      err(`Unknown command "${cmd}".\n`);
      err(HELP);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof LinkedInApiError) {
      err(`Error: ${e.message}`);
      if (e.hint) err(`Hint: ${e.hint}`);
    } else {
      err(`Error: ${e instanceof Error ? e.message : String(e)}`);
    }
    process.exit(1);
  },
);
