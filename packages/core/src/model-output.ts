/**
 * Extracts the first balanced JSON object from raw LLM text (fenced or plain),
 * so trailing prose or accidental second tool objects never break parsing.
 */
export function extractFirstJsonObject(raw: string): string | null {
  const fenceStart = raw.indexOf("```");
  let candidate = raw;
  if (fenceStart >= 0) {
    const firstNewline = raw.indexOf("\n", fenceStart + 3);
    const fenceEnd = firstNewline >= 0 ? raw.indexOf("```", firstNewline + 1) : -1;
    if (firstNewline >= 0 && fenceEnd > firstNewline) {
      candidate = raw.slice(firstNewline + 1, fenceEnd);
    }
  }
  const start = candidate.indexOf("{");
  if (start === -1) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return null;
}
