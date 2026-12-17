import { ChildProcess } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { createDaemonSupervisor } from "./daemon";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function fixture() {
  const listener = { state: "offline" as "online" | "offline" | "other" | "timeout" };
  const probe = vi.fn(async () => {
    switch (listener.state) {
      case "online":
        return Response.json({ status: "ok", crews: 1, openInbox: 0, busSeq: 3 });
      case "other":
        return Response.json({ status: "ok" });
      case "timeout":
        throw new DOMException("Timeout", "TimeoutError");
      case "offline":
        throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    }
  });
  vi.stubGlobal("fetch", probe);
  const launch = vi.fn(() => {
    listener.state = "online";
    const child = new ChildProcess();
    vi.spyOn(child, "kill").mockImplementation((signal) => {
      listener.state = "offline";
      child.emit("exit", null, signal);
      return true;
    });
    return child;
  });
  const daemon = createDaemonSupervisor("http://127.0.0.1:4310", launch, () => {});
  return { daemon, launch, listener, probe };
}

it("reuses a healthy service, tolerates sleep and coalesces recovery on resume", async () => {
  const { daemon, launch, listener } = fixture();
  listener.state = "online";
  expect((await daemon.start()).state).toBe("running");
  listener.state = "timeout";
  await daemon.reconcile();
  listener.state = "other";
  expect((await daemon.reconcile()).state).toBe("failed");
  expect(launch).not.toHaveBeenCalled();
  listener.state = "offline";
  const statuses = await Promise.all([daemon.reconcile(), daemon.start(), daemon.reconcile()]);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(statuses.every((s) => s.state === "running")).toBe(true);
  const owned = launch.mock.results[0]?.value;
  listener.state = "timeout";
  await daemon.reconcile();
  expect(owned.kill).not.toHaveBeenCalled();
  await daemon.stop();
  expect(owned.kill).toHaveBeenCalledWith("SIGTERM");
  expect((await daemon.reconcile()).state).toBe("stopped");
  expect(launch).toHaveBeenCalledTimes(1);
});

it("keeps retrying crashes at a bounded rate until an explicit stop", async () => {
  vi.useFakeTimers();
  const { daemon, launch, listener } = fixture();
  await daemon.start();
  for (const delay of [2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    const count = launch.mock.calls.length;
    listener.state = "offline";
    launch.mock.results.at(-1)?.value.emit("exit", 1);
    await vi.advanceTimersByTimeAsync(delay - 1);
    await daemon.reconcile();
    expect(launch).toHaveBeenCalledTimes(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(launch).toHaveBeenCalledTimes(count + 1);
  }
  listener.state = "offline";
  launch.mock.results.at(-1)?.value.emit("exit", 1);
  await daemon.stop();
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(launch).toHaveBeenCalledTimes(8);
});

it("honors stop while the first health probe is pending", async () => {
  const { daemon, launch, probe } = fixture();
  let rejectProbe: ((reason: Error) => void) | undefined;
  probe.mockImplementationOnce(
    () =>
      new Promise<Response>((_resolve, reject) => {
        rejectProbe = reject;
      }),
  );
  const start = daemon.start();
  await daemon.stop();
  rejectProbe?.(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }));
  await start;
  expect(launch).not.toHaveBeenCalled();
});
