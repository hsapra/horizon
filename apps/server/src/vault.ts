import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface VaultPayload {
  readonly byName: Record<string, string>;
  readonly byId: Record<string, string>;
}

export interface EncryptedHostVault {
  setNamed(name: string, secret: string): string;
  getNamed(name: string): string | undefined;
  deleteNamed(name: string): boolean;
  getById(secretId: string): string | undefined;
  listSecretIds(): readonly string[];
}

function loadOrCreateMasterKey(dataDir: string): Buffer {
  mkdirSync(dataDir, { recursive: true });
  const keyPath = join(dataDir, "vault.key");
  if (existsSync(keyPath)) {
    const raw = Buffer.from(readFileSync(keyPath, "utf8").trim(), "hex");
    if (raw.byteLength === 32) {
      return raw;
    }
  }
  const key = randomBytes(32);
  writeFileSync(keyPath, key.toString("hex"), { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(keyPath, 0o600);
  } catch {
    // Ignore on platforms that do not support POSIX chmod.
  }
  return key;
}

/**
 * AES-256-GCM encrypted-at-rest host secret vault (`<dataDir>/vault.enc`).
 * Keeps Slack/GitHub/Teams/MCP/Sandbox/LLM tokens strictly on the host appliance,
 * survives Mac mini restarts, and never exposes raw credentials to sandboxes or browsers.
 */
export function createEncryptedHostVault(dataDir: string): EncryptedHostVault {
  const key = loadOrCreateMasterKey(dataDir);
  const encPath = join(dataDir, "vault.enc");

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
      const parsed = JSON.parse(plain) as Partial<VaultPayload>;
      payload = {
        byName: parsed.byName ?? {},
        byId: parsed.byId ?? {},
      };
    } catch {
      payload = { byName: {}, byId: {} };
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
      const slug =
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .slice(0, 16) || "key";
      const secretId = `sec_${slug}_${randomBytes(6).toString("hex")}`;
      payload = {
        byName: { ...payload.byName, [name]: secret },
        byId: { ...payload.byId, [secretId]: secret },
      };
      flush();
      return secretId;
    },
    getNamed: (name) => payload.byName[name],
    deleteNamed(name) {
      if (!(name in payload.byName)) {
        return false;
      }
      const nextByName = { ...payload.byName };
      delete nextByName[name];
      payload = { ...payload, byName: nextByName };
      flush();
      return true;
    },
    getById: (id) => payload.byId[id],
    listSecretIds: () => Object.keys(payload.byId),
  };
}
