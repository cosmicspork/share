// Zips sent with a one-time link. The content host takes one in (src/upload.ts),
// and it is published, or deleted unpublished, from the admin side alone
// (src/admin/uploads.ts).
import type { Env } from "../env";
import { nowSeconds } from "./items";
import { UPLOAD_SECONDS } from "./limits";
import { UPLOAD_SEGMENT } from "./slugs";

/** Where the links are on the content host. Reserved, so that no item can be there. */
export const UPLOAD_PATH = `/${UPLOAD_SEGMENT}/`;

/** Under a prefix that the content host never reads from. */
export const uploadKey = (id: string): string => `u/${id}`;

export interface UploadRow {
  id: string;
  token_hash: string | null;
  size: number;
  sha256: string;
  created_at: number;
  /** Set once the zip is in, and only then can it be published. */
  uploaded_at: number | null;
}

/**
 * A link's token: 256 random bits. It is hex because Cloudflare blanks a run of
 * 32 or more hex digits in the URLs it logs, and other alphabets only when
 * they happen to look random enough.
 */
export function newToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Delete an upload, its zip first, so that one that stops half way is found again. */
export async function deleteUpload(env: Env, id: string): Promise<void> {
  await env.BUCKET.delete(uploadKey(id));
  await env.DB.prepare("DELETE FROM uploads WHERE id = ?").bind(id).run();
}

/** Delete uploads that were not published within a day, and links nobody used. */
export async function sweepUploads(env: Env, now = nowSeconds()): Promise<number> {
  const { results } = await env.DB.prepare("SELECT id FROM uploads WHERE created_at <= ?").bind(now - UPLOAD_SECONDS).all<{ id: string }>();
  for (const { id } of results) await deleteUpload(env, id);
  return results.length;
}
