import type { AppConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";

export interface RecordedCall {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
  rawBody: unknown;
}

export type Handler = (call: RecordedCall) => Response | Promise<Response>;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** A tiny router-style fake for `fetch` that records every call. */
export function fakeFetch(routes: Array<[method: string, path: string | RegExp, handler: Handler]>) {
  const calls: RecordedCall[] = [];
  const fn = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k.toLowerCase()] = v));
    let body: unknown = init.body;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: RecordedCall = { method: (init.method ?? "GET").toUpperCase(), url, headers, body, rawBody: init.body };
    calls.push(call);
    const rawPath = url.href.slice(url.origin.length).split("?")[0]!;
    for (const [m, p, h] of routes) {
      if (m !== call.method) continue;
      if (typeof p === "string" ? rawPath === p || url.pathname === p : p.test(rawPath)) return h(call);
    }
    return json({ message: `no route for ${call.method} ${rawPath}` }, 599);
  };
  return Object.assign(fn, { calls });
}

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...loadConfig({}),
    accessToken: "test-token",
    personUrn: "urn:li:person:abc123",
    apiVersion: "202611",
    tokenFile: "/nonexistent/credentials.json",
    maxRetries: 2,
    ...overrides,
  };
}

export const noSleep = async () => undefined;
export const silent = () => undefined;
