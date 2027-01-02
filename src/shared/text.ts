/** How often `old` occurs in `text`. Counted overlapping, so `aa` in `aaa` is two. */
export function countMatches(text: string, old: string): number {
  let matches = 0;
  for (let at = text.indexOf(old); at !== -1; at = text.indexOf(old, at + 1)) matches++;
  return matches;
}

/**
 * A file's text, or null when it is binary: not UTF-8, or with a NUL in it.
 * Encoding the text again gives the same bytes.
 */
export function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
