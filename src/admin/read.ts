// The `read` tool: a published item's content, as it is stored. It is offered
// at /mcp only, and has no route of its own under /api.
import type { Env } from "../env";
import { MAX_READ_BYTES } from "../shared/limits";
import { contentTypeFor } from "../shared/mime";
import { normalizePath } from "../shared/paths";
import { bundleKey, listBundle, pasteKey } from "../shared/storage";
import { invalid, optionalString, requiredString } from "../shared/tools";
import { requireItem } from "./api";
import { ApiError } from "./http";

type Args = Record<string, unknown>;

export async function readItem(env: Env, args: Args) {
  const slug = requiredString(args, "slug");
  const path = optionalString(args, "path") || undefined;
  const offset = offsetOf(args);
  const item = await requireItem(env, slug);
  const { kind } = item;
  if (path !== undefined && kind !== "bundle") throw invalid(`${slug} is a ${kind}, which has no files; leave path out`);

  if (kind === "link") return { slug, kind, target: item.target };

  if (kind === "paste") {
    const object = await env.BUCKET.get(pasteKey(slug));
    if (!object) throw new ApiError(404, "not_found", `${slug} has no content`);
    const bytes = new Uint8Array(await object.arrayBuffer());
    return { slug, kind, content_type: item.content_type, revision: object.etag, ...part(bytes, "utf8", offset) };
  }

  const version = item.version!;
  if (path === undefined) {
    if (offset !== undefined) throw invalid("offset is a place in a file; give path too");
    const files = await listBundle(env.BUCKET, slug, version);
    return { slug, kind, revision: version, files: files.map((f) => ({ ...f, content_type: contentTypeFor(f.path) })) };
  }
  // Checked as an upload's path is, so the key stays under this version's prefix.
  if (normalizePath(path) === null) throw invalid(`${path} cannot be a file's path; read ${slug} without path to list its files`);
  const object = await env.BUCKET.get(bundleKey(slug, version, path));
  if (!object) throw new ApiError(404, "not_found", `${slug} has no file ${path}; read it without path to list its files`);
  const bytes = new Uint8Array(await object.arrayBuffer());
  return { slug, kind, path, content_type: contentTypeFor(path), revision: version, ...part(bytes, isText(bytes) ? "utf8" : "base64", offset) };
}

function offsetOf(args: Args): number | undefined {
  const { offset } = args;
  if (offset === undefined || offset === null) return undefined;
  if (!Number.isSafeInteger(offset) || (offset as number) < 0) throw invalid("offset must be a whole number: the next_offset of the part before");
  return offset as number;
}

/** Whether publishing the text gives the same bytes. Judged over the whole file, so that its parts share one encoding. */
function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** The second and later bytes of a UTF-8 character. */
const continues = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80;

/** What one call gives of a file, from `offset` on. Parts joined in order are its whole content. */
function part(bytes: Uint8Array, encoding: "utf8" | "base64", offset = 0) {
  const size = bytes.byteLength;
  if (offset > 0 && offset >= size) throw invalid(`offset ${offset} is past the end: there are ${size} bytes`);
  if (encoding === "utf8" && continues(bytes[offset])) throw invalid(`offset ${offset} is inside a character; use the next_offset of the part before`);
  let end = Math.min(offset + MAX_READ_BYTES, size);
  if (encoding === "utf8") while (continues(bytes[end])) end--;
  const piece = bytes.subarray(offset, end);
  return {
    size,
    offset,
    ...(end < size ? { next_offset: end } : {}),
    encoding,
    content: encoding === "utf8" ? new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(piece) : base64(piece),
  };
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
