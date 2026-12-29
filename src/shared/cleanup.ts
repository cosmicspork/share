import type { Env } from "../env";
import { type ItemRow, nowSeconds } from "./items";
import { DELETED_DOC_SECONDS, PENDING_SECONDS, STALE_DRAFT_SECONDS } from "./limits";
import { deleteBundleVersion, deleteItemContent, pendingKey } from "./storage";

/** Delete bundle drafts that were never committed, and their uploaded files. */
export async function sweepStaleDrafts(env: Env, now = nowSeconds()): Promise<number> {
  const cutoff = now - STALE_DRAFT_SECONDS;
  // The join protects a live version: if a draft row somehow outlived its own
  // commit, its files are the published bundle and must stay.
  const { results } = await env.DB.prepare(
    `SELECT d.slug, d.version, (i.slug IS NOT NULL) AS live
       FROM drafts d
       LEFT JOIN items i ON i.slug = d.slug AND i.kind = 'bundle' AND i.version = d.version
      WHERE d.created_at < ?`,
  )
    .bind(cutoff)
    .all<{ slug: string; version: string; live: number }>();

  for (const d of results) {
    if (!d.live) await deleteBundleVersion(env.BUCKET, d.slug, d.version);
    await env.DB.prepare("DELETE FROM drafts WHERE slug = ? AND version = ?")
      .bind(d.slug, d.version)
      .run();
  }
  return results.length;
}

/** Delete expired items and their content. */
export async function sweepExpired(env: Env, now = nowSeconds()): Promise<number> {
  const { results } = await env.DB.prepare(
    "SELECT slug, kind, version FROM items WHERE expires_at IS NOT NULL AND expires_at <= ?",
  )
    .bind(now)
    .all<Pick<ItemRow, "slug" | "kind" | "version">>();

  for (const item of results) {
    // Row first, and only if it is still the expired one: the slug may have
    // been republished since the SELECT.
    const res = await env.DB.prepare(
      `DELETE FROM items
        WHERE slug = ? AND kind = ? AND version IS ?
          AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
      .bind(item.slug, item.kind, item.version, now)
      .run();
    if (res.meta.changes > 0) await deleteItemContent(env.BUCKET, item);
  }
  return results.length;
}

/** Drop writes nobody approved or discarded in time. */
export async function sweepPending(env: Env, now = nowSeconds()): Promise<number> {
  const { results } = await env.DB.prepare("DELETE FROM pending WHERE created_at < ? RETURNING id")
    .bind(now - PENDING_SECONDS)
    .all<{ id: string }>();
  if (results.length > 0) await env.BUCKET.delete(results.map((r) => pendingKey(r.id)));
  return results.length;
}

/** Forget documents deleted too long ago to bring back. */
export async function sweepDeletedDocs(env: Env, now = nowSeconds()): Promise<number> {
  const gone = "(SELECT space, slug FROM docs WHERE deleted_at < ?1)";
  const sql = [
    `DELETE FROM docs_fts WHERE rowid IN (SELECT id FROM doc_sections WHERE (space, slug) IN ${gone})`,
    `DELETE FROM doc_sections WHERE (space, slug) IN ${gone}`,
    `DELETE FROM doc_revisions WHERE (space, slug) IN ${gone}`,
    `UPDATE items SET doc_space = NULL, doc_slug = NULL, doc_hash = NULL WHERE (doc_space, doc_slug) IN ${gone}`,
    "DELETE FROM docs WHERE deleted_at < ?1",
  ];
  const results = await env.DB.batch(sql.map((s) => env.DB.prepare(s).bind(now - DELETED_DOC_SECONDS)));
  return results.at(-1)!.meta.changes;
}

export async function sweep(env: Env, now = nowSeconds()): Promise<void> {
  await sweepExpired(env, now);
  await sweepStaleDrafts(env, now);
  await sweepPending(env, now);
  await sweepDeletedDocs(env, now);
}
