import { describe, expect, it } from "vitest";
import { CLI_VERSION, runCli } from "../src/cli/index.js";

describe("horizon CLI (Session 1)", () => {
  it("prints help text when invoked with no arguments or --help", () => {
    const emptyResult = runCli([]);
    const helpResult = runCli(["--help"]);

    expect(emptyResult.exitCode).toBe(0);
    expect(emptyResult.stderr).toBe("");
    expect(emptyResult.stdout).toContain(`Horizon V2 (${CLI_VERSION})`);
    expect(helpResult).toEqual(emptyResult);
  });

  it("prints the CLI version for --version", () => {
    const result = runCli(["--version"]);

    expect(result).toEqual({
      exitCode: 0,
      stdout: `horizon ${CLI_VERSION}\n`,
      stderr: "",
    });
  });

  it("rejects unknown or extra arguments with a non-zero exit code", () => {
    const unknown = runCli(["bogus"]);
    const extra = runCli(["--help", "extra"]);

    expect(unknown.exitCode).toBe(1);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toContain("Unknown argument: bogus");

    expect(extra.exitCode).toBe(1);
    expect(extra.stdout).toBe("");
    expect(extra.stderr).toContain("Unexpected extra argument: extra");
  });
});
