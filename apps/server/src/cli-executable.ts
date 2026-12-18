import { constants, accessSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

// Resolve on the host before a goal switches to a fresh cwd and restricted PATH.
// Never search the current workspace through empty or relative PATH entries.
export function resolveCliExecutable(binary: string): string {
  const home = homedir();
  for (const dir of [
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".npm-global", "bin"),
    ...(process.env.PATH ?? "/usr/bin:/bin").split(delimiter),
  ]) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, binary);
    // npm prepends project-controlled binaries to PATH when it runs scripts.
    if (dirname(path) === process.cwd() || dirname(path).endsWith("/node_modules/.bin")) continue;
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // Ignore inaccessible entries and broken symlinks.
    }
  }
  throw new Error(`Cannot find an executable ${binary} on the host.`);
}
