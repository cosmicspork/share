// Private documents, for one space: what the page calls at
// /api/docs/<space>/<op> and agents call as doc_<op> at /mcp.
//
// D1 has no interactive transactions, so a write is one batch whose first
// statement holds the condition (the version it was made against) and marks
// the row with its own write_id; the rest act only where that mark is.
import type { Env } from "../env";
import { DOC_KINDS, type DocFormat, htmlText, isDocSlug, kindOf, OTHER, sections, titleOf } from "../shared/doc-kinds";
import { type ItemRow, isExpired, nowSeconds } from "../shared/items";
import { DELETED_DOC_SECONDS, MAX_DOC_BYTES } from "../shared/limits";
import { excerpt, expiresLine, expiry, fenced, type Preview, PUBLIC, SIGN_OFF, STALE, ToolError, type ToolDefinition } from "../shared/tools";
import { renderMarkdown } from "../markdown";
import { localClient } from "./client";
import { ApiError } from "./http";
import type { Caller } from "./spaces";

type Args = Record<string, unknown>;

interface DocRow {
  space: string;
  slug: string;
  title: string;
  format: DocFormat;
  body: string;
  hash: string;
  version: number;
  archived: number;
  created_at: number;
  created_by: string;
  updated_at: number;
  updated_by: string;
  deleted_at: number | null;
}

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
const bad = (message: string) => new ApiError(400, "bad_request", message);
const missing = (slug: string) => new ApiError(404, "not_found", `no document ${slug}`);
const changed = (hash: string) =>
  new ApiError(409, "conflict", `the document changed since you read it (its hash is now ${hash}); read it again. Nothing was written.`);

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- arguments -------------------------------------------------------------

function text(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw bad(`${key} must be a string`);
  return value;
}

function flag(args: Args, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw bad(`${key} must be true or false`);
  return value;
}

function slugOf(args: Args): string {
  const slug = text(args, "slug")?.trim() ?? "";
  if (!isDocSlug(slug)) throw bad("slug must be <kind>-<name>: at most 120 lowercase letters, digits, dashes, dots or underscores");
  return slug;
}

function bodyOf(args: Args): string {
  const body = text(args, "body");
  if (body === undefined) throw bad("body is required");
  if (new TextEncoder().encode(body).byteLength > MAX_DOC_BYTES) throw new ApiError(413, "too_large", `a document can be at most ${MAX_DOC_BYTES} bytes`);
  return body;
}

function formatOf(args: Args): DocFormat {
  const format = text(args, "format") ?? "markdown";
  if (format !== "markdown" && format !== "html") throw bad("format must be markdown or html");
  return format;
}

function kindArg(args: Args): string | undefined {
  const kind = text(args, "kind");
  if (kind !== undefined && kind !== OTHER && !DOC_KINDS.some((k) => k.kind === kind)) {
    throw bad(`kind must be one of ${[...DOC_KINDS.map((k) => k.kind), OTHER].join(", ")}`);
  }
  return kind;
}

// ---- reading ---------------------------------------------------------------

async function find(env: Env, space: string, slug: string): Promise<DocRow | null> {
  return env.DB.prepare("SELECT * FROM docs WHERE space = ? AND slug = ?").bind(space, slug).first<DocRow>();
}

async function live(env: Env, space: string, slug: string): Promise<DocRow> {
  const doc = await find(env, space, slug);
  if (!doc || doc.deleted_at !== null) throw missing(slug);
  return doc;
}

/** The public item copied from a document, if one still is. */
async function publicItem(env: Env, space: string, slug: string): Promise<ItemRow | null> {
  return env.DB.prepare("SELECT * FROM items WHERE doc_space = ? AND doc_slug = ? ORDER BY updated_at DESC LIMIT 1").bind(space, slug).first<ItemRow>();
}

const publication = (env: Env, item: ItemRow | null, hash: string) =>
  item && !isExpired(item)
    ? {
        slug: item.slug,
        url: `https://${env.CONTENT_HOST}/${item.slug}`,
        published_at: iso(item.updated_at),
        expires_at: item.expires_at === null ? null : iso(item.expires_at),
        changed_since: item.doc_hash !== hash,
      }
    : null;

const about = (doc: Omit<DocRow, "body">) => ({
  slug: doc.slug,
  kind: kindOf(doc.slug),
  title: doc.title,
  format: doc.format,
  hash: doc.hash,
  version: doc.version,
  archived: doc.archived === 1,
  created_at: iso(doc.created_at),
  created_by: doc.created_by,
  updated_at: iso(doc.updated_at),
  updated_by: doc.updated_by,
});

const viewPath = (space: string, slug: string): string => `/docs/${encodeURIComponent(space)}/${encodeURIComponent(slug)}/`;

/**
 * A private HTML document, as the page it is. It is one self-contained file
 * that somebody or some agent wrote, on the admin host's name, so it runs in
 * an origin of its own (the sandbox, as a public bundle's page does) and may
 * load and send nothing.
 */
export const VIEW_CSP = [
  "sandbox allow-scripts allow-popups",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export async function viewDoc(env: Env, space: string, slug: string): Promise<Response> {
  const doc = isDocSlug(slug) ? await live(env, space, slug) : null;
  if (doc?.format !== "html") throw missing(slug);
  return new Response(doc.body, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": VIEW_CSP } });
}

/** `render` is the page's: Markdown as the HTML it reads as, with any HTML in the source escaped. */
async function read(env: Env, space: string, args: Args, render: boolean) {
  const doc = await live(env, space, slugOf(args));
  return {
    ...about(doc),
    ...(doc.format === "html" ? { view_url: `https://${env.ADMIN_HOST}${viewPath(space, doc.slug)}` } : {}),
    public: publication(env, await publicItem(env, space, doc.slug), doc.hash),
    body: doc.body,
    ...(render && doc.format === "markdown" ? { html: renderMarkdown(doc.body) } : {}),
  };
}

async function list(env: Env, space: string, args: Args) {
  const kind = kindArg(args);
  const deleted = flag(args, "deleted") ?? false;
  const { results } = await env.DB.prepare(
    `SELECT space, slug, title, format, hash, version, archived, created_at, created_by, updated_at, updated_by, deleted_at,
            EXISTS (SELECT 1 FROM items i WHERE i.doc_space = docs.space AND i.doc_slug = docs.slug AND (i.expires_at IS NULL OR i.expires_at > ?3)) AS is_public
       FROM docs WHERE space = ?1 AND (deleted_at IS NOT NULL) = ?2 ORDER BY updated_at DESC, slug`,
  )
    .bind(space, Number(deleted), nowSeconds())
    .all<Omit<DocRow, "body"> & { is_public: number }>();
  const archived = flag(args, "archived") ?? false;
  return {
    docs: results
      .filter((d) => (deleted || (d.archived === 1) === archived) && (kind === undefined || kindOf(d.slug) === kind))
      .map((d) => ({ ...about(d), is_public: d.is_public === 1, ...(d.deleted_at === null ? {} : { gone_after: iso(d.deleted_at + DELETED_DOC_SECONDS) }) })),
  };
}

async function search(env: Env, space: string, args: Args) {
  const kind = kindArg(args);
  const limit = args.limit ?? 8;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 50) throw bad("limit must be a whole number from 1 to 50");
  // Words only, each quoted, so nothing typed is read as FTS5's own syntax.
  const words = (text(args, "query") ?? "").match(/[\p{L}\p{N}_]+/gu)?.slice(0, 24).map((w) => `"${w}"`) ?? [];
  if (words.length === 0) throw bad("query needs a word to look for");
  const run = async (query: string) =>
    (
      await env.DB.prepare(
        `SELECT d.slug, d.title, d.updated_at, snippet(docs_fts, 1, '', '', '…', 32) AS snippet
           FROM docs_fts JOIN doc_sections s ON s.id = docs_fts.rowid JOIN docs d ON d.space = s.space AND d.slug = s.slug
          WHERE docs_fts MATCH ?1 AND s.space = ?2 AND d.archived = 0 AND d.deleted_at IS NULL
          ORDER BY bm25(docs_fts, 4.0, 1.0) LIMIT 400`,
      )
        .bind(query, space)
        .all<{ slug: string; title: string; updated_at: number; snippet: string }>()
    ).results;
  // Sections with every word, then, so that one stray word finds something, those with any.
  let rows = await run(words.join(" "));
  if (rows.length === 0 && words.length > 1) rows = await run(words.join(" OR "));
  const best = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!best.has(row.slug) && (kind === undefined || kindOf(row.slug) === kind)) best.set(row.slug, row);
  return {
    hits: [...best.values()].slice(0, limit as number).map((r) => ({ slug: r.slug, kind: kindOf(r.slug), title: r.title, snippet: r.snippet, updated_at: iso(r.updated_at) })),
  };
}

async function history(env: Env, space: string, args: Args) {
  const slug = slugOf(args);
  const { results } = await env.DB.prepare("SELECT version, title, format, hash, at, by FROM doc_revisions WHERE space = ? AND slug = ? ORDER BY version DESC")
    .bind(space, slug)
    .all<{ version: number; title: string; format: DocFormat; hash: string; at: number; by: string }>();
  if (results.length === 0) throw missing(slug);
  return { revisions: results.map((r) => ({ ...r, at: iso(r.at) })) };
}

async function revision(env: Env, space: string, args: Args) {
  const slug = slugOf(args);
  if (!Number.isSafeInteger(args.version)) throw bad("version must be a whole number");
  const row = await env.DB.prepare("SELECT version, title, format, hash, body, at, by FROM doc_revisions WHERE space = ? AND slug = ? AND version = ?")
    .bind(space, slug, args.version as number)
    .first<{ version: number; title: string; format: DocFormat; hash: string; body: string; at: number; by: string }>();
  if (!row) throw new ApiError(404, "not_found", `no version ${String(args.version)} of ${slug}`);
  return { ...row, at: iso(row.at) };
}

// ---- writing ---------------------------------------------------------------

/**
 * Give a document a new body, against the row it was decided on (null: none
 * there). False when that row has moved since. A deleted document written to
 * comes back, with its history.
 */
async function put(env: Env, who: Pick<Caller, "space" | "by">, slug: string, body: string, format: DocFormat, was: DocRow | null, archived: boolean): Promise<boolean> {
  const id = crypto.randomUUID();
  const now = nowSeconds();
  const { space, by } = who;
  const title = titleOf(slug, body, format);
  const hash = await sha256(body);
  const pieces = sections(format === "html" ? htmlText(body) : body);
  const db = env.DB;
  const mine = "EXISTS (SELECT 1 FROM docs WHERE space = ?1 AND slug = ?2 AND write_id = ?3)";
  const results = await db.batch([
    was
      ? db
          .prepare(
            `UPDATE docs SET title = ?4, format = ?12, body = ?5, hash = ?6, write_id = ?3, version = version + 1, archived = ?7, updated_at = ?8, updated_by = ?9, deleted_at = NULL
              WHERE space = ?1 AND slug = ?2 AND version = ?10 AND deleted_at IS ?11`,
          )
          .bind(space, slug, id, title, body, hash, Number(archived), now, by, was.version, was.deleted_at, format)
      : db
          .prepare(
            `INSERT INTO docs (space, slug, write_id, title, format, body, hash, version, archived, created_at, created_by, updated_at, updated_by)
             VALUES (?1, ?2, ?3, ?4, ?10, ?5, ?6, 1, ?7, ?8, ?9, ?8, ?9) ON CONFLICT DO NOTHING`,
          )
          .bind(space, slug, id, title, body, hash, Number(archived), now, by, format),
    db
      .prepare(
        `INSERT INTO doc_revisions (space, slug, version, title, format, body, hash, at, by)
         SELECT space, slug, version, title, format, body, hash, updated_at, updated_by FROM docs WHERE space = ?1 AND slug = ?2 AND write_id = ?3`,
      )
      .bind(space, slug, id),
    db.prepare(`DELETE FROM docs_fts WHERE rowid IN (SELECT id FROM doc_sections WHERE space = ?1 AND slug = ?2) AND ${mine}`).bind(space, slug, id),
    db.prepare(`DELETE FROM doc_sections WHERE space = ?1 AND slug = ?2 AND ${mine}`).bind(space, slug, id),
    db
      .prepare(`INSERT INTO doc_sections (space, slug, n) SELECT ?1, ?2, key FROM json_each(?4) WHERE ${mine}`)
      .bind(space, slug, id, JSON.stringify(pieces.map(() => 0))),
    db
      .prepare(
        `INSERT INTO docs_fts (rowid, title, text) SELECT s.id, ?4, j.value FROM json_each(?5) j
           JOIN doc_sections s ON s.space = ?1 AND s.slug = ?2 AND s.n = j.key WHERE ${mine}`,
      )
      .bind(space, slug, id, title, JSON.stringify(pieces)),
  ]);
  return results[0]!.meta.changes > 0;
}

async function write(env: Env, who: Caller, args: Args) {
  const slug = slugOf(args);
  const body = bodyOf(args);
  return save(env, who, slug, body, formatOf(args), text(args, "if_hash"));
}

async function save(env: Env, who: Caller, slug: string, body: string, format: DocFormat, ifHash: string | undefined) {
  const was = await find(env, who.space, slug);
  const there = was !== null && was.deleted_at === null;
  if (ifHash && !there) throw missing(slug);
  if (ifHash && was!.hash !== ifHash) throw changed(was!.hash);
  if (!there || was.body !== body || was.format !== format) {
    if (!(await put(env, who, slug, body, format, was, there && was.archived === 1))) throw changed((await find(env, who.space, slug))?.hash ?? "gone");
  }
  const now = await live(env, who.space, slug);
  return { slug, hash: now.hash, version: now.version, format: now.format, title: now.title, created: !there };
}

const MAX_EDITS = 64;

function applyEdits(body: string, edits: unknown): string {
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > MAX_EDITS) throw bad(`edits must be 1 to ${MAX_EDITS} items of {old_str, new_str}`);
  let out = body;
  edits.forEach((edit: unknown, i) => {
    const { old_str: old, new_str: next } = (edit ?? {}) as Args;
    if (typeof old !== "string" || old === "" || typeof next !== "string") throw bad(`edits[${i}] needs a non-empty old_str and a new_str, both strings`);
    const at = out.indexOf(old);
    // Counted overlapping, so `aa` in `aaa` is two.
    let matches = 0;
    for (let j = at; j !== -1; j = out.indexOf(old, j + 1)) matches++;
    if (matches !== 1) {
      throw new ApiError(409, "no_single_match", `edits[${i}].old_str matches ${matches} times in the document as edited so far; it must match exactly once, so nothing was written`);
    }
    out = out.slice(0, at) + next + out.slice(at + old.length);
  });
  return out;
}

async function edit(env: Env, who: Caller, args: Args) {
  const slug = slugOf(args);
  const ifHash = text(args, "if_hash");
  if (!ifHash) throw bad("if_hash is required: pass the hash doc_read returned");
  const doc = await live(env, who.space, slug);
  if (doc.hash !== ifHash) throw changed(doc.hash);
  return save(env, who, slug, bodyOf({ body: applyEdits(doc.body, args.edits) }), doc.format, ifHash);
}

/** Set a flag on a document as it was read, leaving its body and history alone. */
async function mark(env: Env, who: Caller, args: Args, set: string, value: number | null): Promise<DocRow> {
  const slug = slugOf(args);
  const ifHash = text(args, "if_hash");
  const doc = await live(env, who.space, slug);
  if (ifHash && doc.hash !== ifHash) throw changed(doc.hash);
  const { meta } = await env.DB.prepare(`UPDATE docs SET ${set} = ?1 WHERE space = ?2 AND slug = ?3 AND version = ?4 AND deleted_at IS NULL`)
    .bind(value, who.space, slug, doc.version)
    .run();
  if (meta.changes === 0) throw changed((await find(env, who.space, slug))?.hash ?? "gone");
  return doc;
}

async function archive(env: Env, who: Caller, args: Args) {
  const archived = flag(args, "archived");
  if (archived === undefined) throw bad("archived is required: true to archive the document, false to restore it");
  const doc = await mark(env, who, args, "archived", Number(archived));
  return { slug: doc.slug, archived };
}

async function remove(env: Env, who: Caller, args: Args) {
  const now = nowSeconds();
  const doc = await mark(env, who, args, "deleted_at", now);
  const copy = publication(env, await publicItem(env, who.space, doc.slug), doc.hash);
  return {
    deleted: doc.slug,
    gone_after: iso(now + DELETED_DOC_SECONDS),
    ...(copy ? { still_public: copy.url, message: "Its public copy is still up. Delete that item too to take it down." } : {}),
  };
}

async function undelete(env: Env, who: Caller, args: Args) {
  const slug = slugOf(args);
  const { meta } = await env.DB.prepare("UPDATE docs SET deleted_at = NULL WHERE space = ? AND slug = ? AND deleted_at IS NOT NULL").bind(who.space, slug).run();
  if (meta.changes === 0) throw new ApiError(404, "not_found", `no deleted document ${slug}`);
  return about(await live(env, who.space, slug));
}

const IMPORTER = "import";

/**
 * One document of another corpus. Run again, it follows changes made there,
 * but a document written here since is left alone unless `replace` is set.
 */
async function importOne(env: Env, who: Caller, args: Args) {
  const slug = slugOf(args);
  const body = bodyOf(args);
  const format = formatOf(args);
  const archived = flag(args, "archived") ?? false;
  const was = await find(env, who.space, slug);
  const there = was !== null && was.deleted_at === null;
  const same = there && was.body === body && was.format === format;
  if (same && (was.archived === 1) === archived) return { slug, result: "unchanged" };
  if (was && !(flag(args, "replace") ?? false) && (!there || was.updated_by !== IMPORTER)) return { slug, result: there ? "changed_here" : "deleted_here" };
  if (!flag(args, "dry_run")) {
    if (same) await mark(env, who, { slug }, "archived", Number(archived));
    else if (!(await put(env, { space: who.space, by: IMPORTER }, slug, body, format, was, archived))) throw changed("moving");
  }
  return { slug, result: there ? "updated" : "added" };
}

// ---- publishing ------------------------------------------------------------


interface Publishing {
  doc: DocRow;
  /** The document's public item, which publishing again replaces. */
  item: ItemRow | null;
  slug: string | undefined;
  /** What it was decided on: the exact body, and what is public now. */
  token: string;
}

async function publishing(env: Env, space: string, args: Args): Promise<Publishing> {
  const doc = await live(env, space, slugOf(args));
  const ifHash = text(args, "if_hash");
  if (ifHash && doc.hash !== ifHash) throw changed(doc.hash);
  const item = await publicItem(env, space, doc.slug);
  const asked = text(args, "public_slug") || undefined;
  if (item && asked && asked !== item.slug) {
    throw new ApiError(409, "already_public", `${doc.slug} is public at ${item.slug}; delete that item first to publish it somewhere else`);
  }
  return { doc, item, slug: item?.slug ?? asked, token: JSON.stringify({ hash: doc.hash, item: item && [item.slug, item.doc_hash, item.updated_at] }) };
}

/** What publishing would make public. */
async function previewPublish(env: Env, space: string, args: Args): Promise<Preview> {
  const { doc, item, slug, token } = await publishing(env, space, args);
  if (!item && slug && (await env.DB.prepare("SELECT 1 FROM items WHERE slug = ?").bind(slug).first())) {
    throw new ApiError(409, "slug_exists", `${slug} is taken`);
  }
  const label = env.SPACES[space]!.label;
  return {
    previewable: true,
    summary: `publish ${label} document ${doc.slug} at ${slug ?? "a random slug"}`,
    body: [
      `Makes a public copy of the private document **${doc.title}** (\`${doc.slug}\`, ${label}). ${PUBLIC} Later edits stay private until it is published again.`,
      item ? `Replaces the copy published ${iso(item.updated_at)}.` : "",
      item && text(args, "expires") === undefined ? "Its expiry stays as it is." : expiresLine(args),
      fenced(excerpt(doc.body, 200, 20_000), doc.format),
    ]
      .filter(Boolean)
      .join("\n\n"),
    token,
  };
}

async function publish(env: Env, space: string, args: Args, token?: string | null) {
  const { doc, item, slug, token: now } = await publishing(env, space, args);
  if (token && token !== now) throw new ToolError(STALE, "the document or its public copy changed since the card was shown; nothing was published. Call again for a fresh card.", { stale: true });
  const asked = expiry(text(args, "expires"), true);
  const kept = item && item.expires_at !== null && !isExpired(item) ? { expires_at: iso(item.expires_at) } : {};
  const expires = text(args, "expires") === undefined ? kept : asked.expires_at === null ? {} : (asked as { expires_in?: string; expires_at?: string });
  const common = { title: doc.title.slice(0, 200), ...(slug ? { slug } : {}), ...(item ? { replace: true } : {}), ...expires };
  const client = localClient(env);
  const made =
    doc.format === "html"
      ? await client.publishBundle([{ path: "index.html", body: doc.body }], common)
      : await client.createPaste({ content: doc.body, content_type: "text/markdown", ...common });
  await env.DB.prepare("UPDATE items SET doc_space = ?, doc_slug = ?, doc_hash = ? WHERE slug = ? AND kind = ? AND updated_at = ?")
    .bind(space, doc.slug, doc.hash, made.slug, made.kind, Math.floor(Date.parse(made.updated_at) / 1000))
    .run();
  return { slug: made.slug, kind: made.kind, url: made.url, title: made.title, document: doc.slug, hash: doc.hash, expires_at: made.expires_at };
}

// ---- what a card shows ----------------------------------------------------

/** What a card was decided on: the document as it stood, or that there was none. */
const stateOf = (doc: DocRow | null): string => JSON.stringify(doc && doc.deleted_at === null ? { hash: doc.hash, archived: doc.archived } : null);

/** What a write would do, for the operator to read before allowing it. A pure read, and it refuses what the write would. */
export async function previewDoc(env: Env, space: string, name: string, args: Args): Promise<Preview> {
  if (name === "doc_publish") return previewPublish(env, space, args);
  const slug = slugOf(args);
  const was = await find(env, space, slug);
  const doc = was?.deleted_at === null ? was : null;
  const ifHash = text(args, "if_hash");
  if (!doc && (name !== "doc_write" || ifHash)) throw missing(slug);
  if (doc && ifHash && doc.hash !== ifHash) throw changed(doc.hash);
  const which = `${env.SPACES[space]!.label} document ${slug}`;
  const named = doc ? `**${doc.title}** (\`${slug}\`)` : `\`${slug}\``;
  const shown = (verb: string, ...body: string[]): Preview => ({ previewable: true, summary: `${verb} ${which}`, body: body.join("\n\n"), token: stateOf(was) });
  switch (name) {
    case "doc_write": {
      const body = bodyOf(args);
      const format = formatOf(args);
      return shown(doc ? "replace" : "create", `${doc ? "Replaces" : "Creates"} the private document ${named}.${doc ? " Its present text is kept in its history." : ""}`, fenced(excerpt(body, 5000, 200_000), format));
    }
    case "doc_edit": {
      if (!ifHash) throw bad("if_hash is required: pass the hash doc_read returned");
      bodyOf({ body: applyEdits(doc!.body, args.edits) });
      const edits = args.edits as { old_str: string; new_str: string }[];
      return shown("edit", `Changes the private document ${named}. Its present text is kept in its history.`, ...edits.flatMap((e, i) => [`**Change ${i + 1}**, from:`, fenced(e.old_str), "to:", fenced(e.new_str)]));
    }
    case "doc_archive": {
      const archived = flag(args, "archived");
      if (archived === undefined) throw bad("archived is required: true to archive the document, false to restore it");
      return shown(archived ? "archive" : "restore", archived ? `Archives ${named}: it can still be read, but is left out of lists and search.` : `Restores ${named} from the archive.`);
    }
    case "doc_delete":
      return shown("delete", `Deletes ${named}. It can be brought back for 30 days.`);
    default:
      throw new ToolError(-32602, `${name} changes nothing to preview`);
  }
}

/**
 * An agent's write. `token` is the one its card's preview carried, when the
 * node sent one: the write is applied only while the document is as the
 * operator was shown it.
 */
export async function docWrite(env: Env, who: Caller, name: string, args: Args, token?: string): Promise<unknown> {
  const op = name.slice("doc_".length);
  if (token === undefined) return docOp(env, who, op, args, "agent");
  if (name === "doc_publish") return publish(env, who.space, args, token);
  const was = await find(env, who.space, slugOf(args));
  if (stateOf(was) !== token) throw new ToolError(STALE, "the document changed since the card was shown; nothing was written. Call again for a fresh card.", { stale: true });
  // Pinned to that state, so a write that lands in between is refused too.
  const pinned = was?.deleted_at === null ? { ...args, if_hash: was.hash } : args;
  return docOp(env, who, op, pinned, "agent");
}

// ---- the operations --------------------------------------------------------

const READS: ReadonlySet<string> = new Set(["list", "search", "read", "history", "revision"]);

/** One operation in the caller's space. */
export async function docOp(env: Env, who: Caller, op: string, args: Args, via: "page" | "agent" = "page"): Promise<unknown> {
  // An agent's write is put to the operator, by the node that sent it or by
  // ./mcp. Nothing would ask here, so a service token only reads.
  if (via === "page" && !who.person && !READS.has(op)) throw new ApiError(403, "not_a_person", "only a person signed in to the admin page can change documents here; an agent uses /mcp");
  switch (op) {
    case "list":
      return list(env, who.space, args);
    case "search":
      return search(env, who.space, args);
    case "read":
      return read(env, who.space, args, via === "page" && flag(args, "render") === true);
    case "history":
      return history(env, who.space, args);
    case "revision":
      return revision(env, who.space, args);
    case "write":
      return write(env, who, args);
    case "edit":
      return edit(env, who, args);
    case "archive":
      return archive(env, who, args);
    case "delete":
      return remove(env, who, args);
    case "undelete":
      return undelete(env, who, args);
    case "import":
      return importOne(env, who, args);
    case "publish":
      return publish(env, who.space, args);
    default:
      throw new ApiError(404, "not_found", "not found");
  }
}

const string = (description: string) => ({ type: "string", description });
const SLUG = string("The document's slug, `<kind>-<name>`, as doc_list and doc_search return it.");
const IF_HASH = string("The hash doc_read returned: the call is refused if the document changed since.");
const KIND = { type: "string", enum: [...DOC_KINDS.map((k) => k.kind), OTHER], description: "Only this kind." };
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const undoable = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[], annotations: Record<string, boolean>): ToolDefinition => ({
  name,
  description,
  inputSchema: { type: "object", properties, required },
  annotations,
});

export const DOC_TOOLS: ToolDefinition[] = [
  tool("doc_list", "List the private documents, most recently updated first: slug, kind, title, hash and dates.", { kind: KIND, archived: { type: "boolean", description: "List the archived ones instead." } }, [], readOnly),
  tool(
    "doc_search",
    "Find private documents by the words in them. Returns slugs with a snippet; doc_read gives the whole document. Archived ones are left out.",
    { query: string("Words to look for."), kind: KIND, limit: { type: "integer", minimum: 1, maximum: 50, description: "At most this many; 8 unless you say." } },
    ["query"],
    readOnly,
  ),
  tool("doc_read", "Read a private document by its slug: its body, its hash, and where its public copy is if it has one.", { slug: SLUG }, ["slug"], readOnly),
  tool(
    "doc_write",
    `Create a private document, or replace one whole. It is Markdown, or with format html one self-contained page (styles, scripts and images inline: it can load nothing). The slug is <kind>-<name>, with kind one of ${DOC_KINDS.map((k) => `${k.kind} (${k.description})`).join(", ")}; anything else is filed as ${OTHER}. ` +
      "Its title is its first # heading, or the page's <title>. The body it replaces is kept in its history. For a small change, doc_edit sends only what changes. " + SIGN_OFF,
    { slug: SLUG, body: string("The whole document. At most 1 MiB."), format: { type: "string", enum: ["markdown", "html"], description: "markdown unless you say." }, if_hash: IF_HASH },
    ["slug", "body"],
    undoable,
  ),
  tool(
    "doc_edit",
    "Change a private document by exact replacements. Each old_str must occur exactly once in the document as the edits before it left it. They apply in order, all or none. " + SIGN_OFF,
    {
      slug: SLUG,
      if_hash: IF_HASH,
      edits: {
        type: "array",
        minItems: 1,
        maxItems: MAX_EDITS,
        items: { type: "object", properties: { old_str: string("The text to replace."), new_str: string("What to put there.") }, required: ["old_str", "new_str"] },
      },
    },
    ["slug", "if_hash", "edits"],
    undoable,
  ),
  tool(
    "doc_archive",
    "Archive a private document that is done or superseded, or restore one. An archived document can still be read, but is left out of doc_list and doc_search. " + SIGN_OFF,
    { slug: SLUG, archived: { type: "boolean", description: "true to archive, false to restore." }, if_hash: IF_HASH },
    ["slug", "archived"],
    undoable,
  ),
  tool("doc_delete", "Delete a private document. The operator can bring it back for 30 days. To retire a document, use doc_archive. " + SIGN_OFF, { slug: SLUG, if_hash: IF_HASH }, ["slug"], { ...undoable, destructiveHint: true }),
  tool(
    "doc_publish",
    "Publish a copy of a private document, as it is now, at a public URL anyone with the link can read. A Markdown document becomes a paste and an HTML one a bundle. Later edits stay private until it is published again, which updates the same URL. To take it down, delete the public item. " + SIGN_OFF,
    {
      slug: SLUG,
      public_slug: string("The slug to publish at, on the first publish. Leave it out for a random one."),
      expires: string('When the copy stops being served: a duration ("7d"), an ISO 8601 time, or "never".'),
      if_hash: IF_HASH,
    },
    ["slug"],
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  ),
];

export const DOC_WRITES: ReadonlySet<string> = new Set(DOC_TOOLS.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name));
export const isDocTool = (name: string): boolean => DOC_TOOLS.some((t) => t.name === name);
