import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createAgentDesktops } from "./agent-desktop.js";

it("refuses a redirected crew mount before launching Docker", async () => {
  const root = mkdtempSync(join(tmpdir(), "desktop-boundary-"));
  try {
    mkdirSync(join(root, "crews"));
    symlinkSync(tmpdir(), join(root, "crews", "crew-a"));
    await expect(createAgentDesktops(root).ensure("crew/a", "owner")).rejects.toThrow(/workspace/);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

// Build packages/sandbox/docker/desktop.Dockerfile first. Only these disposable
// homes are deleted. A real stop or restart always preserves agent volumes.
const image = process.env.HORIZON_DESKTOP_TEST_IMAGE;
it.skipIf(!image)(
  "streams X11, shares crew work, and restores separate agent homes and browser sessions",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "desktop-integration-"));
    const crew = "crew/fixture";
    let desktop = createAgentDesktops(root, image);
    const homes = new Set<string>();
    const start = async (agent: string) => {
      const { name } = await desktop.ensure(crew, agent);
      homes.add(name);
      return name;
    };
    const shell = async (agent: string, command: string) => {
      const res = await desktop.exec(crew, agent, { command });
      expect(res.exitCode, res.stderr).toBe(0);
      return res.stdout.trim();
    };
    const browser = async (agent: string, script: string, storageStateName?: string) => {
      const result = await desktop.browser(crew, agent, {
        url: "http://127.0.0.1:8123/",
        startCommand: "python3 -m http.server 8123 --bind 127.0.0.1",
        port: 8123,
        screenshotName: "",
        steps: [{ action: "eval", script }],
        ...(storageStateName ? { storageStateName } : {}),
      });
      expect(result.ok, result.error).toBe(true);
      expect(result.title).toBe("Crew proof");
      return result.stepResults[0];
    };
    try {
      const [alice, again, bob] = await Promise.all([start("alice"), start("alice"), start("bob")]);
      expect(again).toBe(alice);
      expect(alice).not.toBe(bob);
      const inspect = () =>
        JSON.parse(execFileSync("docker", ["inspect", alice], { encoding: "utf8" }))[0];
      const initial = inspect();
      expect(initial.HostConfig).toMatchObject({
        NetworkMode: "none",
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
      });
      expect(initial.NetworkSettings.Ports).toEqual({});
      const viewer = await desktop.connect(crew, "alice");
      try {
        const [banner] = await once(viewer, "data", { signal: AbortSignal.timeout(5000) });
        expect(String(banner)).toMatch(/^RFB 003\./);
      } finally {
        viewer.destroy();
      }
      // A failed navigation must release its CDP connection without ending the desktop.
      const unavailable = await desktop.browser(crew, "alice", { url: "http://127.0.0.1:1/" });
      expect(unavailable.ok).toBe(false);
      expect(unavailable.error).toContain("ERR_");
      await shell(
        "alice",
        'echo private > "$HOME/notes"; echo "<title>Crew proof</title>" > index.html',
      );
      expect(await shell("bob", 'test ! -f "$HOME/notes" && cat index.html')).toBe(
        "<title>Crew proof</title>",
      );
      await browser("alice", "localStorage.setItem('proof','owner')");
      const read = "localStorage.getItem('proof')";
      expect(await browser("bob", read)).toMatchObject({ value: null });
      expect(await browser("alice", read, "other")).toMatchObject({ value: null });
      expect(await shell("alice", "xwininfo -root -tree")).toContain("Crew proof - Chromium");
      desktop = createAgentDesktops(root, image);
      await start("alice");
      expect(inspect().Id).toBe(initial.Id);
      await desktop.stop(crew);
      expect(await shell("alice", 'cat "$HOME/notes"')).toBe("private");
      expect(inspect().Id).not.toBe(initial.Id);
      expect(await browser("alice", read)).toMatchObject({ value: "owner" });
    } finally {
      await desktop.stop();
      for (const name of homes) execFileSync("docker", ["volume", "rm", name]);
      rmSync(root, { force: true, recursive: true });
    }
  },
  60000,
);
