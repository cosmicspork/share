import { MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_FILE_BYTES } from "./limits";

/** Why these files cannot be a bundle, or null when they can. The commit of a draft checks the same. */
export function bundleProblem(files: readonly { path: string; size: number }[]): string | null {
  if (files.length > MAX_BUNDLE_FILES) return `${files.length} files; a bundle can have at most ${MAX_BUNDLE_FILES}`;
  const large = files.find((f) => f.size > MAX_FILE_BYTES);
  if (large) return `${large.path} is larger than ${MAX_FILE_BYTES} bytes`;
  if (!files.some((f) => f.path === "index.html")) return "a bundle needs index.html at its root";
  const total = files.reduce((sum, f) => sum + f.size, 0);
  if (total > MAX_BUNDLE_BYTES) return `${total} bytes; a bundle can be at most ${MAX_BUNDLE_BYTES}`;
  return null;
}
