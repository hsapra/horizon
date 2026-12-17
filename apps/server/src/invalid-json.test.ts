import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { InvalidJsonError, PayloadTooLargeError, readJson } from "./routes/context.js";
import { createHorizonControlPlane } from "./server.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function fakeReq(body: string | Buffer): IncomingMessage {
  const chunks = body.length === 0 ? [] : [Buffer.from(body)];
  return Readable.from(chunks) as unknown as IncomingMessage;
}

async function bootServer() {
  const dir = mkdtempSync(join(tmpdir(), "horizon-json-"));
  const cp = createHorizonControlPlane({ dataDir: dir });
  const baseUrl = await cp.listen(0);
  cleanups.push(async () => {
    await cp.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { baseUrl, adminToken: cp.adminToken };
}

describe("readJson", () => {
  it("returns {} for an empty body", async () => {
    expect(await readJson(fakeReq(""))).toEqual({});
    expect(await readJson(fakeReq("   \n"))).toEqual({});
  });

  it("returns {} for non-object JSON", async () => {
    expect(await readJson(fakeReq("[1,2]"))).toEqual({});
    expect(await readJson(fakeReq("42"))).toEqual({});
    expect(await readJson(fakeReq("null"))).toEqual({});
    expect(await readJson(fakeReq('"str"'))).toEqual({});
  });

  it("parses a valid object", async () => {
    expect(await readJson(fakeReq('{"a":1}'))).toEqual({ a: 1 });
  });

  it("throws InvalidJsonError on malformed JSON", async () => {
    await expect(readJson(fakeReq("{not json"))).rejects.toBeInstanceOf(InvalidJsonError);
  });

  it("throws PayloadTooLargeError for oversized bodies", async () => {
    await expect(readJson(fakeReq(Buffer.alloc(1024 * 1024 + 1, 0x61)))).rejects.toBeInstanceOf(
      PayloadTooLargeError,
    );
  });
});

describe("server malformed JSON handling", () => {
  const nudgeUrl = (baseUrl: string) =>
    `${baseUrl}/api/crews/${encodeURIComponent("crew/revenue")}/nudge`;

  it("returns 400 invalid_json without echoing the parser message", async () => {
    const { baseUrl, adminToken } = await bootServer();
    const res = await fetch(nudgeUrl(baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adminToken}`,
      },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_json" });
  });

  it("does not return 400 invalid_json for an empty body", async () => {
    const { baseUrl, adminToken } = await bootServer();
    const res = await fetch(nudgeUrl(baseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).not.toBe(500);
    const json = (await res.json()) as { error?: string };
    expect(json.error).not.toBe("invalid_json");
  });

  it("still returns 413 for oversized bodies", async () => {
    const { baseUrl, adminToken } = await bootServer();
    const res = await fetch(nudgeUrl(baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ message: "a".repeat(1024 * 1024 + 16) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
  });
});
