// The `upload_start` and `publish_upload` tools: a bundle sent as a zip, by a
// shell that has it on disk, rather than written out in a call. The first gives
// a one-time link, src/upload.ts takes the zip in, and the second publishes it.
import type { Env } from "../env";
import { bundleProblem } from "../shared/bundle";
import type { CommonOptions, Item, ShareClient } from "../shared/client";
import { sha256 } from "../shared/hash";
import { nowSeconds } from "../shared/items";
import { LINK_SECONDS, MAX_PREVIEW_BYTES, MAX_UPLOAD_BYTES, UPLOAD_SECONDS } from "../shared/limits";
import {
  current,
  expiresLine,
  expiry,
  inline,
  invalid,
  optionalBool,
  optionalString,
  type Preview,
  previewBundle,
  REFUSED,
  requiredString,
  requireUnchanged,
  shown,
  ToolError,
  when,
} from "../shared/tools";
import { deleteUpload, newToken, sweepUploads, UPLOAD_PATH, uploadKey, type UploadRow } from "../shared/uploads";
import { unzip, type ZipFile, ZipError } from "../shared/zip";
import { localClient } from "./client";

type Args = Record<string, unknown>;

function hashOf(args: Args): string {
  const hash = requiredString(args, "sha256").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw invalid("sha256 must be the zip's SHA-256 in hex: 64 digits, as sha256sum prints it");
  return hash;
}

export async function startUpload(env: Env, args: Args) {
  const hash = hashOf(args);
  const { size } = args;
  if (!Number.isSafeInteger(size) || (size as number) < 1 || (size as number) > MAX_UPLOAD_BYTES) {
    throw invalid(`size must be the zip's length in bytes, at most ${MAX_UPLOAD_BYTES}`);
  }
  await sweepUploads(env);
  const id = crypto.randomUUID();
  const token = newToken();
  const now = nowSeconds();
  await env.DB.prepare("INSERT INTO uploads (id, token_hash, size, sha256, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, await sha256(token), size, hash, now)
    .run();
  return {
    upload_id: id,
    url: `https://${env.CONTENT_HOST}${UPLOAD_PATH}${token}`,
    method: "PUT",
    expires_at: new Date((now + LINK_SECONDS) * 1000).toISOString(),
  };
}

/** The files of an upload that is there to be published, and is the one whose hash the call gives. */
async function filesOf(env: Env, args: Args): Promise<{ id: string; files: ZipFile[] }> {
  const id = requiredString(args, "upload_id");
  const hash = hashOf(args);
  const upload = await env.DB.prepare("SELECT * FROM uploads WHERE id = ? AND created_at > ?").bind(id, nowSeconds() - UPLOAD_SECONDS).first<UploadRow>();
  if (!upload) throw invalid(`there is no upload ${id}: one is kept for a day, or until it is published`);
  if (upload.uploaded_at === null) throw invalid(`nothing has been sent to the link of upload ${id}`);
  const object = upload.sha256 === hash ? await env.BUCKET.get(uploadKey(id)) : null;
  const zip = object && new Uint8Array(await object.arrayBuffer());
  if (!zip || (await sha256(zip)) !== hash) throw invalid(`upload ${id} does not have the SHA-256 in the call; nothing was published`);
  try {
    const files = unzip(zip);
    const problem = bundleProblem(files.map((f) => ({ path: f.path, size: f.bytes.byteLength })));
    if (problem) throw invalid(problem);
    return { id, files };
  } catch (e) {
    if (e instanceof ZipError) throw invalid(e.message);
    throw e;
  }
}

interface Settings {
  options: CommonOptions & { sandbox: boolean };
  /** The same, as the operator's card says them. */
  lines: string[];
}

/** How it is published. A replace keeps the title, expiry and sandbox setting that the call leaves out. */
async function settingsOf(client: ShareClient, args: Args): Promise<Settings> {
  const slug = optionalString(args, "slug") || undefined;
  const replace = optionalBool(args, "replace") ?? false;
  const old: Item | null = slug && replace ? await current(client, slug) : null;

  const askedTitle = optionalString(args, "title");
  const title = askedTitle ?? old?.title ?? "";
  const askedExpiry = optionalString(args, "expires");
  const expires = expiry(askedExpiry, true);
  const kept = askedExpiry === undefined && old ? old.expires_at : null;
  if (kept !== null && old!.expired) throw invalid(`${slug} expired at ${when(kept)}; give expires to say how long the new one lasts, or "never"`);

  return {
    options: {
      ...(slug ? { slug } : {}),
      ...(replace ? { replace } : {}),
      ...(title ? { title } : {}),
      ...(kept === null ? expires : { expires_at: kept }),
      sandbox: optionalBool(args, "sandbox") ?? old?.sandbox ?? true,
    },
    lines: [
      title ? `Title: ${inline(title)}${askedTitle === undefined ? " (as it is now)" : ""}` : "",
      kept === null ? expiresLine(args) : `Expires at ${when(kept)}, as it does now.`,
    ],
  };
}

/** `token` is the one its card's preview carried, when the node sent one. */
export async function publishUpload(env: Env, args: Args, token?: string): Promise<unknown> {
  const client = localClient(env);
  await requireUnchanged(client, args, token);
  const { id, files } = await filesOf(env, args);
  const { options } = await settingsOf(client, args);
  const item = await client.publishBundle(
    files.map((f) => ({ path: f.path, body: f.bytes })),
    options,
  );
  // It is live, so the call succeeded whatever becomes of the zip, which the sweep deletes if this does not.
  await deleteUpload(env, id).catch(() => {});
  return shown(item);
}

/** What publishing an upload would make public, for the node's card. */
export async function previewUpload(env: Env, args: Args): Promise<Preview> {
  const client = localClient(env);
  const { files } = await filesOf(env, args);
  const { options, lines } = await settingsOf(client, args);
  const shown = await previewBundle(client, files, args, options.sandbox, lines);
  // The call's arguments do not say what is in the zip, so the card has to, in full.
  if (new TextEncoder().encode(shown.body).byteLength > MAX_PREVIEW_BYTES) {
    throw new ToolError(REFUSED, "the zip's file names are too long for a card to list them all; use shorter ones, or leave it to the operator, who can publish the files on share's own page");
  }
  return shown;
}
