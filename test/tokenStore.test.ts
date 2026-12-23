import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TokenStore } from "../src/tokenStore.js";

describe("TokenStore", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "li-mcp-store-"));
    file = join(dir, "nested", "credentials.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("returns undefined when file does not exist", async () => {
    const store = new TokenStore(file);
    expect(await store.load()).toBeUndefined();
    expect(await store.clear()).toBe(false);
  });

  it("saves with 0600 permissions, loads, and clears", async () => {
    const store = new TokenStore(file);
    await store.save({
      access_token: "secret-tok",
      expires_at: 1_900_000_000_000,
      person_urn: "urn:li:person:42",
      name: "Ada Lovelace",
    });

    const loaded = await store.load();
    expect(loaded).toEqual({
      access_token: "secret-tok",
      expires_at: 1_900_000_000_000,
      person_urn: "urn:li:person:42",
      name: "Ada Lovelace",
    });

    if (process.platform !== "win32") {
      const mode = (await stat(file)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    expect(await store.clear()).toBe(true);
    expect(await store.load()).toBeUndefined();
  });

  it("throws a helpful error on corrupted JSON", async () => {
    const store = new TokenStore(file);
    await store.save({ access_token: "ok" });
    await writeFile(file, "{bad json", "utf8");
    await expect(store.load()).rejects.toThrow(/corrupted/i);
  });
});
