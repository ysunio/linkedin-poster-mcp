# linkedin-poster-mcp

An accurate, well-tested **Model Context Protocol (MCP)** server for interacting with LinkedIn on behalf of your account using the **official LinkedIn REST API** (OAuth 2.0, no scraping or browser cookies).

Publish posts (plain text, link previews, single or multi-image), comment on posts, reply to comments, and react — from any MCP-compatible AI agent or directly from the CLI.

---

## Features

- **Official LinkedIn REST API (`/rest/posts`, `/rest/socialActions`, `/rest/reactions`, `/rest/images`, `/v2/userinfo`)** — compliant with LinkedIn's terms and safe for your account.
- **Automatic `LinkedIn-Version` negotiation** — automatically steps back on `426 NONEXISTENT_VERSION` instead of breaking whenever LinkedIn sunsets a monthly API version.
- **LinkedIn "little text" escaping + `#hashtag` conversion** — escapes reserved characters (`( ) [ ] { } @ * _ ~` etc.) so posts are never silently truncated, and turns `#hashtags` into real clickable hashtags.
- **Smart URL & URN resolution** — paste any LinkedIn post URL (`/posts/...-activity-...`, `/feed/update/...`), comment permalink (`?commentUrn=...`), or raw URN (`urn:li:activity:...`, `urn:li:share:...`, `urn:li:ugcPost:...`, `urn:li:comment:(...)`).
- **One-command OAuth 2.0 login** — `linkedin-poster-mcp auth` or the `linkedin_auth_start` MCP tool handles the browser redirect and saves credentials privately (`0600`) with automatic token refresh when supported.
- **Dry-run preview mode** — pass `dry_run: true` or set `LINKEDIN_DRY_RUN=true` to inspect exact API requests without posting.
- **Dual transport** — stdio (default, works with every local agent/CLI) and stateless **Streamable HTTP** (`serve --http`) with optional bearer token protection.
- **Built-in config generator** — `linkedin-poster-mcp config <client>` prints ready-to-paste config for Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, Gemini CLI, Codex, and Antigravity.

---

## Prerequisites: LinkedIn Developer App (one-time, ~2 minutes)

1. Go to the [LinkedIn Developer Portal](https://www.linkedin.com/developers/apps) and click **Create app**.
2. Open the **Products** tab and request access to both:
   - **Share on LinkedIn** (grants `w_member_social` for posting, commenting, and reacting)
   - **Sign In with LinkedIn using OpenID Connect** (grants `openid`, `profile`, `email` so the server can identify your `urn:li:person:<id>`)
3. Open the **Auth** tab:
   - Copy your **Client ID** and **Client Secret**.
   - Under **OAuth 2.0 settings → Authorized redirect URLs**, add:
     ```
     http://localhost:8765/callback
     ```

---

## Install & Authenticate

```bash
npm install
npm run build
```

Run the interactive OAuth login (opens your browser and saves credentials to `~/.config/linkedin-poster-mcp/credentials.json` with `0600` permissions):

```bash
LINKEDIN_CLIENT_ID="your-client-id" \
LINKEDIN_CLIENT_SECRET="your-client-secret" \
node dist/cli.js auth
```

You can also store `LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET` in `~/.config/linkedin-poster-mcp/.env` — it is loaded automatically on startup.

Verify your connection:

```bash
node dist/cli.js status
```

> **Alternative:** If you already have a LinkedIn OAuth access token, you can skip `auth` and pass `LINKEDIN_ACCESS_TOKEN` (and optionally `LINKEDIN_PERSON_URN=urn:li:person:<id>`).

---

## Configure with Any Agent or CLI

Run `node dist/cli.js config` (or `node dist/cli.js config <client>`) to generate exact snippets with your local path (or pass `--npx` if published to npm):

```bash
node dist/cli.js config claude-desktop
node dist/cli.js config claude-code
node dist/cli.js config cursor
node dist/cli.js config vscode
node dist/cli.js config windsurf
node dist/cli.js config gemini-cli
node dist/cli.js config codex
node dist/cli.js config antigravity
```

### Claude Desktop / Cursor / Windsurf / Gemini CLI / Antigravity

Add to your client's MCP config file (`claude_desktop_config.json`, `~/.cursor/mcp.json`, `~/.gemini/settings.json`, etc.):

```json
{
  "mcpServers": {
    "linkedin": {
      "command": "node",
      "args": ["/absolute/path/to/linkedin-poster-mcp/dist/cli.js"],
      "env": {
        "LINKEDIN_CLIENT_ID": "<your-client-id>",
        "LINKEDIN_CLIENT_SECRET": "<your-client-secret>"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add linkedin \
  -e LINKEDIN_CLIENT_ID=<your-client-id> \
  -e LINKEDIN_CLIENT_SECRET=<your-client-secret> \
  -- node /absolute/path/to/linkedin-poster-mcp/dist/cli.js
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "linkedin": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/linkedin-poster-mcp/dist/cli.js"],
      "env": {
        "LINKEDIN_CLIENT_ID": "<your-client-id>",
        "LINKEDIN_CLIENT_SECRET": "<your-client-secret>"
      }
    }
  }
}
```

### OpenAI Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.linkedin]
command = "node"
args = ["/absolute/path/to/linkedin-poster-mcp/dist/cli.js"]
env = { LINKEDIN_CLIENT_ID = "<your-client-id>", LINKEDIN_CLIENT_SECRET = "<your-client-secret>" }
```

### Streamable HTTP Mode (Remote / Web Clients)

```bash
MCP_HTTP_TOKEN="choose-a-secret" node dist/cli.js serve --http --port 3333
# Serves MCP at http://127.0.0.1:3333/mcp (and GET /health)
```

---

## MCP Tools

| Tool | Description | Annotations |
| --- | --- | --- |
| `linkedin_auth_status` | Check whether an account is connected, token expiry, scopes, and API version | read-only |
| `linkedin_auth_start` | Start the local OAuth sign-in flow and return the authorize URL | idempotent |
| `linkedin_get_profile` | Fetch the authenticated member's URN, name, and email (`/v2/userinfo`) | read-only |
| `linkedin_resolve_post` | Offline parser converting any LinkedIn post/comment URL to canonical URNs | read-only |
| `linkedin_create_post` | Publish a post (plain text up to 3,000 chars, optional link preview, or 1–20 JPEG/PNG/GIF images) | write |
| `linkedin_delete_post` | Permanently delete a post authored by the member (or administered org) | destructive |
| `linkedin_create_comment` | Comment on a post or reply to a comment (up to 1,250 chars) | write |
| `linkedin_delete_comment` | Delete a comment authored by the member | destructive |
| `linkedin_list_comments` | List comments on a post (requires LinkedIn's restricted `r_member_social` partner scope) | read-only |
| `linkedin_react` | React to a post or comment (`LIKE`, `PRAISE`, `EMPATHY`, `INTEREST`, `APPRECIATION`, `ENTERTAINMENT`) | idempotent |
| `linkedin_remove_reaction` | Remove the member's reaction from a post or comment | destructive |

---

## Direct CLI Usage

```bash
# Preview a post without sending
node dist/cli.js post "Shipping our new #MCP server (v1.0)!" --dry-run

# Publish a post with a link or image
node dist/cli.js post "Check out this release" --link https://example.com
node dist/cli.js post "Architecture diagram" --image ./diagram.png

# Comment on a post using its "Copy link to post" URL
node dist/cli.js comment "https://www.linkedin.com/posts/jane_slug-activity-7123456789012345678-AbCd" "Great write-up!"
```

---

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `LINKEDIN_CLIENT_ID` | — | OAuth app Client ID (needed for `auth` and token refresh) |
| `LINKEDIN_CLIENT_SECRET` | — | OAuth app Client Secret |
| `LINKEDIN_ACCESS_TOKEN` | — | Static access token (overrides saved credentials file) |
| `LINKEDIN_PERSON_URN` | — | Explicit `urn:li:person:<id>` (skips `/v2/userinfo` call) |
| `LINKEDIN_REDIRECT_URI` | `http://localhost:8765/callback` | OAuth callback URL registered in your LinkedIn app |
| `LINKEDIN_SCOPES` | `openid profile email w_member_social` | Space- or comma-separated OAuth scopes |
| `LINKEDIN_API_VERSION` | auto-negotiated | Pin a `YYYYMM` `LinkedIn-Version` header |
| `LINKEDIN_TOKEN_FILE` | `~/.config/linkedin-poster-mcp/credentials.json` | Where OAuth tokens are stored |
| `LINKEDIN_DRY_RUN` | `false` | When `true`, all write operations return previews instead of calling LinkedIn |
| `MCP_HTTP_TOKEN` | — | Require `Authorization: Bearer <token>` in `--http` mode |

---

## Development & Testing

```bash
npm run typecheck   # TypeScript strict check
npm test            # Unit, integration (in-memory & HTTP), and stdio e2e tests
npm run build       # Compile dist/ and mark dist/cli.js executable
npm run inspect     # Launch MCP Inspector against the built server
```

## License

MIT
