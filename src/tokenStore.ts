import { chmod, mkdir, readFile, rm, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

export interface StoredCredentials {
  access_token: string;
  /** Epoch ms when the access token expires. */
  expires_at?: number;
  refresh_token?: string;
  refresh_token_expires_at?: number;
  scope?: string;
  person_urn?: string;
  name?: string;
  email?: string;
  obtained_at?: number;
}

/** Reads/writes OAuth credentials to a private (0600) JSON file. */
export class TokenStore {
  constructor(readonly file: string) {}

  async load(): Promise<StoredCredentials | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
    try {
      const parsed = JSON.parse(raw) as StoredCredentials;
      if (!parsed || typeof parsed.access_token !== "string" || !parsed.access_token) return undefined;
      return parsed;
    } catch {
      throw new Error(`Credentials file ${this.file} is corrupted. Delete it and re-run \`linkedin-poster-mcp auth\`.`);
    }
  }

  async save(creds: StoredCredentials): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(creds, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
    await chmod(this.file, 0o600).catch(() => undefined);
  }

  async clear(): Promise<boolean> {
    try {
      await rm(this.file);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }
}
