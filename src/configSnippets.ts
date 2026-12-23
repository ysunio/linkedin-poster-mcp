import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const CLIENTS = ["claude-desktop", "claude-code", "cursor", "vscode", "windsurf", "gemini-cli", "codex", "antigravity", "generic"] as const;
export type ClientName = (typeof CLIENTS)[number];

export interface LaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const PLACEHOLDER_ENV = {
  LINKEDIN_CLIENT_ID: "<your-client-id>",
  LINKEDIN_CLIENT_SECRET: "<your-client-secret>",
};

/** How an MCP client should launch this server. */
export function launchSpec(opts: { npx?: boolean; env?: Record<string, string> } = {}): LaunchSpec {
  const env = opts.env ?? PLACEHOLDER_ENV;
  const cliPath = resolve(fileURLToPath(import.meta.url), "..", "cli.js");
  const runningViaNpx = /[\\/]_npx[\\/]/.test(cliPath);
  if (opts.npx ?? runningViaNpx) return { command: "npx", args: ["-y", "linkedin-poster-mcp"], env };
  return { command: "node", args: [cliPath], env };
}

const q = (s: string) => (/^[\w@./:=<>-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

export function configSnippet(client: ClientName, spec: LaunchSpec, name = "linkedin"): { where: string; snippet: string } {
  const std = { command: spec.command, args: spec.args, env: spec.env };
  const json = (o: unknown) => JSON.stringify(o, null, 2);
  switch (client) {
    case "claude-desktop":
      return {
        where: "~/Library/Application Support/Claude/claude_desktop_config.json (macOS) or %APPDATA%\\Claude\\claude_desktop_config.json (Windows)",
        snippet: json({ mcpServers: { [name]: std } }),
      };
    case "claude-code":
      return {
        where: "Run in your terminal (add --scope user to make it global)",
        snippet: `claude mcp add ${name} ${Object.entries(spec.env).map(([k, v]) => `-e ${k}=${q(v)}`).join(" ")} -- ${[spec.command, ...spec.args].map(q).join(" ")}`,
      };
    case "cursor":
      return { where: "~/.cursor/mcp.json (global) or .cursor/mcp.json (project)", snippet: json({ mcpServers: { [name]: std } }) };
    case "vscode":
      return { where: ".vscode/mcp.json (workspace) or via 'MCP: Add Server…'", snippet: json({ servers: { [name]: { type: "stdio", ...std } } }) };
    case "windsurf":
      return { where: "~/.codeium/windsurf/mcp_config.json", snippet: json({ mcpServers: { [name]: std } }) };
    case "gemini-cli":
      return { where: "~/.gemini/settings.json (or .gemini/settings.json in a project)", snippet: json({ mcpServers: { [name]: std } }) };
    case "antigravity":
      return { where: "Antigravity → MCP servers → 'View raw config' (mcp_config.json)", snippet: json({ mcpServers: { [name]: std } }) };
    case "codex": {
      const env = Object.entries(spec.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(", ");
      return {
        where: "~/.codex/config.toml",
        snippet: `[mcp_servers.${name}]\ncommand = ${JSON.stringify(spec.command)}\nargs = ${JSON.stringify(spec.args)}\nenv = { ${env} }\n`,
      };
    }
    case "generic":
    default:
      return { where: "Any MCP client that supports stdio servers", snippet: json({ mcpServers: { [name]: std } }) };
  }
}
