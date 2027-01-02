// Takes in the zip that a one-time link was made for (src/admin/uploads.ts).
// This is the only write on the content host, and nobody has signed in: the
// token in the URL is all that lets it through. It publishes nothing.
//
// Nothing here may log, or put in an answer, the token or the URL it is in.
import type { Env } from "./env";
import { bundleProblem } from "./shared/bundle";
import { sha256 } from "./shared/hash";
import { nowSeconds } from "./shared/items";
import { LINK_SECONDS } from "./shared/limits";
import { type UploadRow, uploadKey } from "./shared/uploads";
import { unzip, type ZipFile, ZipError } from "./shared/zip";

export interface Answer {
  status: number;
  body: unknown;
}

const refuse = (code: string, message: string): Answer => ({ status: 400, body: { error: { code, message } } });

/**
 * Take in an upload. null when the link is not one that can be used, whether
 * it never was, has been, or has expired: the caller answers all of those alike.
 * A zip that is refused leaves the link usable, so that it can be sent again.
 */
export async function receiveUpload(req: Request, env: Env, token: string): Promise<Answer | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const hash = await sha256(token);
  const upload = await env.DB.prepare("SELECT * FROM uploads WHERE token_hash = ? AND created_at > ?")
    .bind(hash, nowSeconds() - LINK_SECONDS)
    .first<UploadRow>();
  if (!upload) return null;

  const zip = await bodyOf(req, upload.size);
  if (!zip) return refuse("wrong_size", `the link was made for a zip of ${upload.size} bytes, and this is not that long`);
  if ((await sha256(zip)) !== upload.sha256) return refuse("wrong_hash", "the zip's SHA-256 is not the one the link was made for");
  let files: ZipFile[];
  try {
    files = unzip(zip);
  } catch (e) {
    if (e instanceof ZipError) return refuse("bad_zip", e.message);
    throw e;
  }
  const sizes = files.map((f) => ({ path: f.path, size: f.bytes.byteLength }));
  const problem = bundleProblem(sizes);
  if (problem) return refuse("bad_bundle", problem);

  // Use the link up before storing anything, so that of two requests only one
  // ever stores, and nothing is stored once the upload can be published or swept.
  const { meta } = await env.DB.prepare("UPDATE uploads SET token_hash = NULL WHERE id = ? AND token_hash = ? AND created_at > ?")
    .bind(upload.id, hash, nowSeconds() - LINK_SECONDS)
    .run();
  if (meta.changes === 0) return null;
  try {
    await env.BUCKET.put(uploadKey(upload.id), zip);
  } catch (e) {
    await env.DB.prepare("UPDATE uploads SET token_hash = ? WHERE id = ?").bind(hash, upload.id).run();
    throw e;
  }
  await env.DB.prepare("UPDATE uploads SET uploaded_at = ? WHERE id = ?").bind(nowSeconds(), upload.id).run();
  return {
    status: 201,
    body: { files: sizes, file_count: sizes.length, size: sizes.reduce((sum, f) => sum + f.size, 0), message: "Received, and not public. publish_upload makes it live." },
  };
}

/** The request's body when it is exactly `size` bytes, or null. It reads no more than that, whatever is sent. */
async function bodyOf(req: Request, size: number): Promise<Uint8Array | null> {
  const declared = req.headers.get("Content-Length");
  if (!req.body || (declared !== null && Number(declared) !== size)) return null;
  // Kept as it comes, so that a request holds no more memory than it has sent.
  const parts: Uint8Array[] = [];
  let length = 0;
  const reader = req.body.getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    length += read.value.byteLength;
    if (length > size) {
      await reader.cancel();
      return null;
    }
    parts.push(read.value);
  }
  if (length !== size) return null;
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
