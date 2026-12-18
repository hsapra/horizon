import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface VaultPayload {
  readonly byName: Record<string, string>;
  // Preserve legacy envelopes for rollback. Never archive new credentials by ID.
  readonly byId: Record<string, string>;
}

export interface EncryptedHostVault {
  setNamed(name: string, secret: string): void;
  getNamed(name: string): string | undefined;
  deleteNamed(name: string): boolean;
}

function loadOrCreateMasterKey(dataDir: string, encPath: string): Buffer {
  mkdirSync(dataDir, { recursive: true });
  const keyPath = join(dataDir, "vault.key");
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath, "utf8").trim();
    if (!/^[0-9a-f]{64}$/i.test(raw))
      throw new Error("Invalid vault.key. Restore the matching key.");
    return Buffer.from(raw, "hex");
  }
  if (existsSync(encPath)) throw new Error("Missing vault.key. Restore it alongside vault.enc.");
  const key = randomBytes(32);
  writeFileSync(keyPath, key.toString("hex"), { mode: 0o600, flag: "wx" });
  return key;
}

/**
 * AES-256-GCM encrypted-at-rest host secret vault (`<dataDir>/vault.enc`).
 * Keeps Slack/GitHub/Teams/MCP/Sandbox/LLM tokens strictly on the host appliance,
 * survives Mac mini restarts, and never exposes raw credentials to sandboxes or browsers.
 */
export function createEncryptedHostVault(dataDir: string): EncryptedHostVault {
  const encPath = join(dataDir, "vault.enc");
  const key = loadOrCreateMasterKey(dataDir, encPath);

  let payload: VaultPayload = { byName: {}, byId: {} };
  if (existsSync(encPath)) {
    try {
      const raw = JSON.parse(readFileSync(encPath, "utf8")) as {
        iv: string;
        tag: string;
        data: string;
      };
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(raw.iv, "hex"));
      decipher.setAuthTag(Buffer.from(raw.tag, "hex"));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(raw.data, "hex")),
        decipher.final(),
      ]).toString("utf8");
      payload = JSON.parse(plain) as VaultPayload;
      for (const map of [payload.byName, payload.byId]) {
        if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error();
      }
    } catch {
      throw new Error(
        "Cannot open vault.enc. Restore vault.enc and vault.key from the same backup.",
      );
    }
  }

  function flush(): void {
    mkdirSync(dataDir, { recursive: true });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(payload), "utf8"),
      cipher.final(),
    ]);
    const envelope = JSON.stringify({
      iv: iv.toString("hex"),
      tag: cipher.getAuthTag().toString("hex"),
      data: encrypted.toString("hex"),
    });
    const tmpPath = `${encPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, envelope, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, encPath);
  }

  return {
    setNamed(name, secret) {
      payload = { ...payload, byName: { ...payload.byName, [name]: secret } };
      flush();
    },
    getNamed: (name) => (Object.hasOwn(payload.byName, name) ? payload.byName[name] : undefined),
    deleteNamed(name) {
      if (!Object.hasOwn(payload.byName, name)) {
        return false;
      }
      const nextByName = { ...payload.byName };
      delete nextByName[name];
      payload = { ...payload, byName: nextByName };
      flush();
      return true;
    },
  };
}
