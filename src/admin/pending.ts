// Writes asked for over /mcp that wait for the operator.
//
// Everything on the content host is public, and an MCP client may run its
// tools without asking anyone. So a write from a client that is not known to
// ask first is kept here, with what it would do, until the operator approves
// or discards it on the admin page. An approved write is applied against the
// item it was previewed on, as an approved card is under Tracon.
import type { Env } from "../env";
import { nowSeconds } from "../shared/items";
import type { PendingWrite } from "../shared/api-types";
import { MAX_PENDING } from "../shared/limits";
import { pendingKey } from "../shared/storage";
import { call, type Preview, STALE, ToolError } from "../shared/tools";
import { isDocTool, runHeldDoc } from "./docs";
import { type ShareClient, ShareError } from "../../cli/client";
import { ApiError } from "./http";

interface PendingRow {
  id: string;
  tool: string;
  caller: string;
  summary: string;
  body: string;
  token: string | null;
  created_at: number;
  claimed_at: number | null;
}

/** An approval that has not finished by now never will: its Worker is gone. */
const CLAIM_SECONDS = 5 * 60;

const toJson = (row: PendingRow): PendingWrite => ({
  id: row.id,
  tool: row.tool,
  caller: row.caller,
  summary: row.summary,
  body: row.body,
  created_at: new Date(row.created_at * 1000).toISOString(),
});

export async function hold(
  env: Env,
  write: { tool: string; args: Record<string, unknown>; caller: string; preview: Preview },
): Promise<PendingWrite> {
  const waiting = await env.DB.prepare("SELECT COUNT(*) AS n FROM pending").first<{ n: number }>();
  if ((waiting?.n ?? 0) >= MAX_PENDING) {
    throw new ToolError(-32003, `${MAX_PENDING} writes already wait for approval at https://${env.ADMIN_HOST}/; nothing was kept`);
  }
  const row: PendingRow = {
    id: crypto.randomUUID(),
    tool: write.tool,
    caller: write.caller,
    summary: write.preview.summary,
    body: write.preview.body,
    token: write.preview.token,
    created_at: nowSeconds(),
    claimed_at: null,
  };
  // The arguments first, so a row never names some that are not there.
  await env.BUCKET.put(pendingKey(row.id), JSON.stringify(write.args));
  await env.DB.prepare(
    "INSERT INTO pending (id, tool, caller, summary, body, token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(row.id, row.tool, row.caller, row.summary, row.body, row.token, row.created_at)
    .run();
  return toJson(row);
}

export async function listPending(env: Env): Promise<PendingWrite[]> {
  const { results } = await env.DB.prepare("SELECT * FROM pending ORDER BY created_at, id").all<PendingRow>();
  return results.map(toJson);
}

const gone = () => new ApiError(404, "not_found", "nothing waits under that id; it was already approved, discarded or expired");

async function remove(env: Env, id: string): Promise<void> {
  await env.DB.prepare("DELETE FROM pending WHERE id = ?").bind(id).run();
  await env.BUCKET.delete(pendingKey(id));
}

export async function discard(env: Env, id: string): Promise<void> {
  const row = await env.DB.prepare("SELECT id FROM pending WHERE id = ?").bind(id).first();
  if (!row) throw gone();
  await remove(env, id);
}

/** Run a waiting write as it was asked for, and forget it. */
export async function approve(env: Env, client: ShareClient, id: string): Promise<unknown> {
  // Claimed in one statement, so two taps cannot publish it twice.
  const now = nowSeconds();
  const row = await env.DB.prepare(
    "UPDATE pending SET claimed_at = ?1 WHERE id = ?2 AND (claimed_at IS NULL OR claimed_at < ?3) RETURNING *",
  )
    .bind(now, id, now - CLAIM_SECONDS)
    .first<PendingRow>();
  if (!row) {
    if (await env.DB.prepare("SELECT 1 FROM pending WHERE id = ?").bind(id).first()) {
      throw new ApiError(409, "in_progress", "this write is already being applied");
    }
    throw gone();
  }
  const stored = await env.BUCKET.get(pendingKey(id));
  if (!stored) {
    await remove(env, id);
    throw gone();
  }
  try {
    const args = (await stored.json()) as Record<string, unknown>;
    const result = isDocTool(row.tool) ? await runHeldDoc(env, row.tool, args, row.token) : await call(client, row.tool, args, row.token ?? undefined);
    await remove(env, id);
    return result;
  } catch (e) {
    if (e instanceof ToolError && e.code === STALE) {
      // It can never apply now, so it does not go on waiting.
      await remove(env, id);
      throw new ApiError(409, "stale", "the item changed after this was asked for, so nothing was written; it has to be asked for again");
    }
    // Anything else may work on another try.
    await env.DB.prepare("UPDATE pending SET claimed_at = NULL WHERE id = ?").bind(id).run();
    if (e instanceof ToolError) throw new ApiError(400, "refused", e.message);
    if (e instanceof ShareError) throw new ApiError(e.status, e.code, e.message);
    throw e;
  }
}
