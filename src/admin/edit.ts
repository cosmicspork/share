// The `bundle_edit` tool: changes to some files of a published bundle, sent as
// the changes alone. Like `read` it is offered at /mcp only.
//
// An edit is a publish of the whole bundle: the files it leaves alone are
// copied beside the changed ones under a new version, and the item's row moves
// to it in one statement that holds only while the version edited is the one
// that is live.
import type { Env } from "../env";
import { bundleProblem } from "../shared/bundle";
import { type ItemRow, itemToJson, nowSeconds } from "../shared/items";
import { MAX_BUNDLE_BYTES, MAX_EDITS, MAX_READ_BYTES } from "../shared/limits";
import { contentTypeFor } from "../shared/mime";
import { normalizePath } from "../shared/paths";
import { newVersionId } from "../shared/slugs";
import { bundleKey, deleteBundleVersion, inTurn, listBundle } from "../shared/storage";
import { countMatches, textOf } from "../shared/text";
import { cell, decodeInline, excerpt, fenced, inline, invalid, optionalBool, type Preview, PUBLIC, REFUSED, requiredString, shown, size, STALE, tokenOf, ToolError } from "../shared/tools";
import { requireItem } from "./api";
import { ApiError } from "./http";

type Args = Record<string, unknown>;

interface Replace {
  kind: "replace";
  old: string;
  next: string;
  /** null for every text file that has `old`. */
  paths: ReadonlySet<string> | null;
}
type Edit = Replace | { kind: "put"; path: string; bytes: Uint8Array } | { kind: "delete"; path: string };

const conflict = (slug: string, version: string | null) =>
  new ApiError(409, "conflict", `${slug} changed since you read it (its version is now ${version ?? "gone"}); read it again. Nothing was written.`);

// ---- arguments -------------------------------------------------------------

/** Half of a character outside the BMP. It has no UTF-8 of its own, so it can neither be found in a file nor be put in one. */
const LONE_SURROGATE = /\p{Surrogate}/u;

function editsOf(args: Args): Edit[] {
  const { edits } = args;
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > MAX_EDITS) throw invalid(`edits must be 1 to ${MAX_EDITS} items`);
  return edits.map((edit: unknown, i): Edit => {
    const at = `edits[${i}]`;
    if (typeof edit !== "object" || edit === null) throw invalid(`${at} must be an object`);
    const { old_str: old, new_str: next, paths, path, content, encoding, delete: remove } = edit as Args;
    const replaces = old !== undefined || next !== undefined || paths !== undefined;
    const wholeFile = path !== undefined || content !== undefined || encoding !== undefined || remove !== undefined;
    if (replaces === wholeFile) throw invalid(`${at} must have either old_str, new_str and paths, or path with content or delete`);

    if (replaces) {
      if (typeof old !== "string" || old === "" || typeof next !== "string") throw invalid(`${at} needs a non-empty old_str and a new_str, both strings`);
      if (old === next) throw invalid(`${at} changes nothing: old_str and new_str are the same`);
      if (LONE_SURROGATE.test(old) || LONE_SURROGATE.test(next)) throw invalid(`${at} has half of a surrogate pair, which no text file can hold`);
      if (paths === "*") return { kind: "replace", old, next, paths: null };
      if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === "string")) throw invalid(`${at}.paths must list files, or be "*" for every text file`);
      return { kind: "replace", old, next, paths: new Set(paths as string[]) };
    }

    if (typeof path !== "string" || normalizePath(path) === null) throw invalid(`${at}.path cannot be published: ${String(path)}`);
    if (remove !== undefined && typeof remove !== "boolean") throw invalid(`${at}.delete must be true or false`);
    if (remove === true) {
      if (content !== undefined) throw invalid(`${at} has both content and delete`);
      return { kind: "delete", path };
    }
    return { kind: "put", path, bytes: decodeInline(path, content, encoding ?? "utf8") };
  });
}

/** The bundle to edit, which must still be at the version the caller read. */
async function bundleAt(env: Env, args: Args): Promise<ItemRow & { version: string }> {
  const slug = requiredString(args, "slug");
  const version = requiredString(args, "if_version");
  const item = await requireItem(env, slug);
  if (item.kind !== "bundle") throw invalid(`${slug} is a ${item.kind}; only a bundle has files to edit`);
  if (item.version !== version) throw conflict(slug, item.version);
  return { ...item, version };
}

// ---- working out the result ------------------------------------------------

/** How often an old_str is in a file, and the lines the first one is on. */
interface Match {
  edit: number;
  path: string;
  matches: number;
  line?: number;
  before?: string;
  after?: string;
}

interface Change {
  path: string;
  change: "edited" | "added" | "replaced" | "deleted";
  size_before: number | null;
  size_after: number | null;
}

interface Plan {
  /** Every file of the result. */
  files: { path: string; size: number }[];
  /** What the changed ones hold. */
  content: Map<string, Uint8Array>;
  changes: Change[];
  matches: Match[];
  /** Why it cannot be done, when it cannot. */
  problems: string[];
}

const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** What the edits would make of the bundle. A pure read. */
async function plan(env: Env, item: ItemRow & { version: string }, edits: Edit[]): Promise<Plan> {
  const { slug, version } = item;
  const had = new Map((await listBundle(env.BUCKET, slug, version)).map((f) => [f.path, f.size]));
  const everywhere = edits.some((e) => e.kind === "replace" && e.paths === null);
  const named = edits.flatMap((e) => (e.kind === "replace" ? [...(e.paths ?? [])] : [e.path]));

  const result = new Map(had);
  const content = new Map<string, Uint8Array>();
  const changes: Change[] = [];
  const matches: Match[] = [];
  const problems: { edit: number; path: string; text: string }[] = [];
  let changed = 0;

  // A file at a time, with every edit that touches it in order, so that no
  // more than a few files are held besides the changed ones.
  await inTurn(new Set([...(everywhere ? had.keys() : []), ...named]), async (path) => {
    const before = had.get(path);
    let bytes: Uint8Array | null = null;
    let text: string | null = null;
    let there = before !== undefined;
    let touched = false;
    if (before !== undefined && edits.some((e) => e.kind === "replace" && (e.paths === null || e.paths.has(path)))) {
      bytes = await stored(env, item, path);
      text = textOf(bytes);
    }

    for (const [i, edit] of edits.entries()) {
      // What an edit that fails would have left is unknown, so this file stops here.
      const fail = (why: string) => void problems.push({ edit: i, path, text: `edits[${i}]: ${why}` });
      if (edit.kind === "replace") {
        if (edit.paths !== null && !edit.paths.has(path)) continue;
        if (!there || text === null) {
          if (edit.paths === null) continue;
          return fail(there ? `${path} is not a text file; replace it whole` : `${slug} has no file ${path}`);
        }
        const count = countMatches(text, edit.old);
        if (count === 0 && edit.paths === null) continue;
        matches.push({ edit: i, path, matches: count, ...(count === 0 ? {} : lines(text, edit)) });
        if (count !== 1) return fail(`old_str occurs ${count} times in ${path}; it must occur exactly once`);
        const at = text.indexOf(edit.old);
        text = text.slice(0, at) + edit.next + text.slice(at + edit.old.length);
        bytes = null;
        touched = true;
      } else if (edit.path === path) {
        if (edit.kind === "delete" && !there) return fail(`${slug} has no file ${path}`);
        there = edit.kind === "put";
        bytes = edit.kind === "put" ? edit.bytes : null;
        text = bytes && textOf(bytes);
        touched = true;
      }
    }

    if (!touched) return;
    if (!there) {
      result.delete(path);
      if (before !== undefined) changes.push({ path, change: "deleted", size_before: before, size_after: null });
      return;
    }
    const after = bytes ?? new TextEncoder().encode(text!);
    result.set(path, after.byteLength);
    const whole = edits.some((e) => e.kind !== "replace" && e.path === path);
    changes.push({ path, change: before === undefined ? "added" : whole ? "replaced" : "edited", size_before: before ?? null, size_after: after.byteLength });
    // Past the limit it will be refused, so there is no need to hold any of it.
    changed += after.byteLength;
    if (changed > MAX_BUNDLE_BYTES) content.clear();
    else content.set(path, after);
  });

  for (const [i, edit] of edits.entries()) {
    if (edit.kind !== "replace" || edit.paths !== null || matches.some((m) => m.edit === i)) continue;
    problems.push({ edit: i, path: "", text: `edits[${i}]: old_str is in no text file of ${slug}` });
  }
  problems.sort((a, b) => a.edit - b.edit || byPath(a, b));
  const files = [...result].map(([path, bytes]) => ({ path, size: bytes })).sort(byPath);
  // An edit that failed leaves files unchanged that it might have brought within the limits.
  const limit = problems.length === 0 ? bundleProblem(files) : null;
  return {
    files,
    content,
    changes: changes.sort(byPath),
    matches: matches.sort((a, b) => a.edit - b.edit || byPath(a, b)),
    problems: limit ? [limit] : problems.map((p) => p.text),
  };
}

/** A file of the version being edited. Its files go only when another version has taken its place. */
async function stored(env: Env, item: ItemRow & { version: string }, path: string): Promise<Uint8Array> {
  const object = await env.BUCKET.get(bundleKey(item.slug, item.version, path));
  if (!object) throw conflict(item.slug, (await requireItem(env, item.slug)).version);
  return new Uint8Array(await object.arrayBuffer());
}

/** The whole lines an edit's first match is on, before and after it. A long line is cut to what is near the change. */
function lines(text: string, { old, next }: Replace): Pick<Match, "line" | "before" | "after"> {
  const at = text.indexOf(old);
  const end = at + old.length;
  const start = at === 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const stop = text.indexOf("\n", end);
  const head = text.slice(start, at);
  const tail = text.slice(end, stop === -1 ? undefined : stop);
  const near = (middle: string) =>
    (head.length > 80 ? `…${whole(head.slice(-80))}` : head) +
    (middle.length > 400 ? `${whole(middle.slice(0, 400))}…` : middle) +
    (tail.length > 80 ? `${whole(tail.slice(0, 80))}…` : tail);
  return { line: countMatches(text.slice(0, start), "\n") + 1, before: near(old), after: near(next) };
}

/** Text without the half characters that a cut leaves at its ends. */
const whole = (text: string): string => text.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");

/** The matches an answer has room for the lines of. The rest keep their counts. */
function bounded(matches: Match[]): Match[] {
  let room = MAX_READ_BYTES;
  return matches.map((m) => {
    room -= (m.before?.length ?? 0) + (m.after?.length ?? 0);
    return room >= 0 ? m : { edit: m.edit, path: m.path, matches: m.matches, line: m.line };
  });
}

const refusal = (problems: string[]): string =>
  problems.slice(0, 10).join("; ") + (problems.length > 10 ? `; and ${problems.length - 10} more` : "") + ". Nothing was changed.";

// ---- the tool --------------------------------------------------------------

/** `token` is the one its card's preview carried, when the node sent one. */
export async function editBundle(env: Env, args: Args, token?: string): Promise<unknown> {
  if (token !== undefined) {
    const item = await requireItem(env, requiredString(args, "slug"));
    if (tokenOf(item.slug, itemToJson(item, env)) !== token) {
      throw new ToolError(STALE, "the item has changed since the card was shown; nothing was written. Call again for a fresh card.", { stale: true });
    }
  }
  const edits = editsOf(args);
  const dryRun = optionalBool(args, "dry_run") ?? false;
  const item = await bundleAt(env, args);
  const planned = await plan(env, item, edits);
  if (dryRun) {
    return {
      dry_run: true,
      slug: item.slug,
      version: item.version,
      would_apply: planned.problems.length === 0,
      ...(planned.problems.length ? { problems: planned.problems } : {}),
      matches: bounded(planned.matches),
      changes: planned.changes,
      file_count: planned.files.length,
      size: planned.files.reduce((sum, f) => sum + f.size, 0),
    };
  }
  if (planned.problems.length) throw invalid(refusal(planned.problems));
  await write(env, item, planned);
  return { ...shown(itemToJson(await requireItem(env, item.slug), env)), changes: planned.changes };
}

/** Put the result under a version of its own, then move the item to it if it is still where it was. */
async function write(env: Env, item: ItemRow & { version: string }, { files, content }: Plan): Promise<void> {
  const { slug } = item;
  const version = newVersionId();
  const now = nowSeconds();
  // As for any publish, a draft until then: if this stops half way, the sweep deletes its files.
  await env.DB.prepare("INSERT INTO drafts (slug, version, title, sandbox, expires_at, replace, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)")
    .bind(slug, version, item.title, item.sandbox, item.expires_at, now)
    .run();
  await inTurn(files, async ({ path }) => {
    const bytes = content.get(path) ?? (await stored(env, item, path));
    await env.BUCKET.put(bundleKey(slug, version, path), bytes, { httpMetadata: { contentType: contentTypeFor(path) } });
  });

  const total = files.reduce((sum, f) => sum + f.size, 0);
  const [moved] = await env.DB.batch([
    // It is no longer the copy that a private document was published as, so doc_hash
    // goes. Publishing that document again still replaces it.
    env.DB.prepare("UPDATE items SET version = ?1, size = ?2, file_count = ?3, updated_at = ?4, doc_hash = NULL WHERE slug = ?5 AND kind = 'bundle' AND version = ?6").bind(
      version,
      total,
      files.length,
      now,
      slug,
      item.version,
    ),
    env.DB.prepare("DELETE FROM drafts WHERE slug = ?1 AND version = ?2 AND EXISTS (SELECT 1 FROM items WHERE slug = ?1 AND version = ?2)").bind(slug, version),
  ]);
  if (moved!.meta.changes > 0) return deleteBundleVersion(env.BUCKET, slug, item.version);
  // Something else changed it meanwhile. That stands, and this goes.
  await deleteBundleVersion(env.BUCKET, slug, version);
  await env.DB.prepare("DELETE FROM drafts WHERE slug = ? AND version = ?").bind(slug, version).run();
  throw conflict(slug, (await requireItem(env, slug)).version);
}

/** What an edit would change, for the node's card. It refuses what the edit would. */
export async function previewEdit(env: Env, args: Args): Promise<Preview> {
  const edits = editsOf(args);
  const item = await bundleAt(env, args);
  const json = itemToJson(item, env);
  const token = tokenOf(item.slug, json);
  const planned = await plan(env, item, edits);
  if (optionalBool(args, "dry_run")) {
    return { previewable: true, summary: `dry run of an edit to bundle ${item.slug}`, body: `Changes nothing: it says what an edit of ${json.url} would change.`, token };
  }
  if (planned.problems.length) throw new ToolError(REFUSED, refusal(planned.problems));

  const where = (i: number) => planned.matches.filter((m) => m.edit === i).map((m) => m.path);
  return {
    previewable: true,
    summary: `edit bundle ${item.slug}: ${planned.changes.length} file(s) change`,
    body: [
      `Changes files of ${json.url}${item.title ? ` (${inline(item.title)})` : ""}. ${PUBLIC} Its URL, title, expiry and sandbox setting stay.`,
      ["| File | Change | Size |", "|---|---|---|", ...planned.changes.map((c) => `| ${cell(c.path)} | ${c.change} | ${sizes(c)} |`)].join("\n"),
      ...edits.flatMap((e, i) => {
        if (e.kind === "delete") return [`**Change ${i + 1}** deletes ${cell(e.path)}.`];
        if (e.kind === "replace") return [`**Change ${i + 1}**, in ${where(i).map(cell).join(", ")}, from:`, fenced(e.old), "to:", fenced(e.next)];
        const text = textOf(e.bytes);
        return [`**Change ${i + 1}** writes the whole of ${cell(e.path)}:`, text === null ? `${size(e.bytes.byteLength)} that are not text.` : fenced(excerpt(text, 80, 8000))];
      }),
    ].join("\n\n"),
    token,
  };
}

const sizes = ({ size_before: before, size_after: after }: Change): string =>
  [before, after].flatMap((n) => (n === null ? [] : [size(n)])).join(" → ");
