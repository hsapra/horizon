import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readOptionalFile, writeAtomicFile } from "./persistence.js";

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

function loadOrCreateMasterKey(dataDir: string, hasVault: boolean): Buffer {
  mkdirSync(dataDir, { recursive: true });
  const keyPath = join(dataDir, "vault.key");
  const raw = readOptionalFile(keyPath)?.trim();
  if (raw !== undefined) {
    if (!/^[a-f0-9]{64}$/i.test(raw))
      throw new Error("Invalid vault.key. Restore the original key before restarting.");
    return Buffer.from(raw, "hex");
  }
  if (hasVault)
    throw new Error("Missing vault.key for vault.enc. Restore the original key before restarting.");
  const key = randomBytes(32);
  writeFileSync(keyPath, key.toString("hex"), { mode: 0o600, flag: "wx" });
  return key;
}

function isSecretMap(value: unknown): value is Record<string, string> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((secret) => typeof secret === "string")
  );
}

/**
 * AES-256-GCM encrypted-at-rest host secret vault (`<dataDir>/vault.enc`).
 * Keeps Slack/GitHub/Teams/MCP/Sandbox/LLM tokens strictly on the host appliance,
 * survives Mac mini restarts, and never exposes raw credentials to sandboxes or browsers.
 */
export function createEncryptedHostVault(dataDir: string): EncryptedHostVault {
  const encPath = join(dataDir, "vault.enc");
  const contents = readOptionalFile(encPath);
  const key = loadOrCreateMasterKey(dataDir, contents !== undefined);

  let payload: VaultPayload = { byName: {}, byId: {} };
  if (contents !== undefined) {
    try {
      const raw = JSON.parse(contents) as {
        iv: string;
        tag: string;
        data: string;
      };
      if (
        !/^[a-f0-9]{24}$/i.test(raw.iv) ||
        !/^[a-f0-9]{32}$/i.test(raw.tag) ||
        !/^(?:[a-f0-9]{2})+$/i.test(raw.data)
      )
        throw new Error("Invalid vault envelope");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(raw.iv, "hex"));
      decipher.setAuthTag(Buffer.from(raw.tag, "hex"));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(raw.data, "hex")),
        decipher.final(),
      ]).toString("utf8");
      const parsed = JSON.parse(plain) as Partial<VaultPayload>;
      if (!isSecretMap(parsed.byName) || !isSecretMap(parsed.byId))
        throw new Error("Invalid vault entries");
      payload = { byName: parsed.byName, byId: parsed.byId };
    } catch {
      throw new Error(
        "Cannot decrypt or validate vault.enc. Restore the matching vault and key before restarting.",
      );
    }
  }

  function flush(next: VaultPayload): void {
    mkdirSync(dataDir, { recursive: true });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(next), "utf8"), cipher.final()]);
    const envelope = JSON.stringify({
      iv: iv.toString("hex"),
      tag: cipher.getAuthTag().toString("hex"),
      data: encrypted.toString("hex"),
    });
    writeAtomicFile(encPath, envelope);
    payload = next;
  }

  return {
    setNamed(name, secret) {
      const slug =
        name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .slice(0, 16) || "key";
      const secretId = `sec_${slug}_${randomBytes(6).toString("hex")}`;
      flush({
        byName: { ...payload.byName, [name]: secret },
        byId: { ...payload.byId, [secretId]: secret },
      });
      return secretId;
    },
    getNamed: (name) => payload.byName[name],
    deleteNamed(name) {
      if (!(name in payload.byName)) {
        return false;
      }
      const nextByName = { ...payload.byName };
      delete nextByName[name];
      flush({ ...payload, byName: nextByName });
      return true;
    },
    getById: (id) => payload.byId[id],
    listSecretIds: () => Object.keys(payload.byId),
  };
}
