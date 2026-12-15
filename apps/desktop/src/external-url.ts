/**
 * Returns true only for well-formed http: and https: URLs.
 * Used to gate shell.openExternal so that other schemes (file:, javascript:,
 * data:, custom protocol handlers) are never handed to the OS.
 */
export function isSafeExternalUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}
