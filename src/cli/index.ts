import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CLI_VERSION = "0.0.1-v2.0";

export type CliResult = {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
};

const HELP_TEXT = [
  `Horizon V2 (${CLI_VERSION}) — goal-native runtime`,
  "",
  "Usage:",
  "  npm run horizon -- [--help | --version]",
  "  npm run bench -- --suite repo-probe --system baseline --seed <1|2|3> [--live]",
  "",
  "Options:",
  "  -h, --help     Show this help message",
  "  -v, --version  Show the CLI version",
  "",
].join("\n");

export function runCli(argv: readonly string[]): CliResult {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    if (argv.length > 1) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unexpected extra argument: ${argv[1]}\nRun with --help for usage.\n`,
      };
    }
    return {
      exitCode: 0,
      stdout: HELP_TEXT,
      stderr: "",
    };
  }

  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    return {
      exitCode: 0,
      stdout: `horizon ${CLI_VERSION}\n`,
      stderr: "",
    };
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `Unknown argument: ${argv[0]}\nRun with --help for usage.\n`,
  };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const result = runCli(process.argv.slice(2));
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}
