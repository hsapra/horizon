export interface ExtractJsonOptions {
  /** When true, prefer the contents of the first ``` or ```json fenced block. */
  stripFence?: boolean;
}

/**
 * Returns the substring spanning the first "{" to the last "}" of the input,
 * or null when no such span exists. Never throws and does not validate JSON.
 */
export function extractJsonObjectString(
  raw: string,
  options: ExtractJsonOptions = {},
): string | null {
  let candidate = raw;
  if (options.stripFence) {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    candidate = fenced?.[1] ?? raw;
  }
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  return candidate.slice(start, end + 1);
}
