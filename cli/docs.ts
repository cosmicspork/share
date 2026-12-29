import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDocSlug } from "../src/shared/doc-kinds";
import { type ShareClient, ShareError } from "./client";

export interface DocFile {
  slug: string;
  format: "markdown" | "html";
  archived: boolean;
  path: string;
}

/**
 * The documents in a folder, as `tracon doc export` writes them: <slug>.md,
 * and archived ones under archive/. A page can sit beside them as
 * <slug>.html. A slug that is in both places is taken from the folder itself.
 */
export async function collectDocs(dir: string): Promise<{ docs: DocFile[]; skipped: string[] }> {
  const docs = new Map<string, DocFile>();
  const skipped: string[] = [];
  const walk = async (from: string, shown: string, archived: boolean) => {
    const entries = await readdir(from, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (archived || entry.name !== "archive") skipped.push(`${shown}${entry.name}/: a folder`);
        continue;
      }
      const m = /^(.+)\.(md|html)$/.exec(entry.name);
      const slug = m?.[1]?.toLowerCase() ?? "";
      if (!entry.isFile() || !m) skipped.push(`${shown}${entry.name}: not a .md or .html file`);
      else if (!isDocSlug(slug)) skipped.push(`${shown}${entry.name}: not a usable slug`);
      else if (docs.has(slug)) skipped.push(`${shown}${entry.name}: ${slug} is already taken from ${docs.get(slug)!.path}`);
      else docs.set(slug, { slug, format: m[2] === "html" ? "html" : "markdown", archived, path: join(from, entry.name) });
    }
  };
  await walk(dir, "", false);
  const archive = join(dir, "archive");
  if ((await readdir(dir, { withFileTypes: true })).some((e) => e.isDirectory() && e.name === "archive")) await walk(archive, "archive/", true);
  return { docs: [...docs.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1)), skipped };
}

type Result = "added" | "updated" | "unchanged" | "changed_here" | "deleted_here";
const NOTES: Partial<Record<Result, string>> = {
  changed_here: "changed in share since, so left alone; --replace overwrites it",
  deleted_here: "deleted in share, so left alone; --replace brings it back",
};

/** Import a folder, one document a call. Returns how many failed. */
export async function importDocs(
  client: ShareClient,
  dir: string,
  opts: { space: string; dryRun: boolean; replace: boolean },
  say: (line: string) => void,
): Promise<number> {
  const { docs, skipped } = await collectDocs(dir);
  if (docs.length === 0) throw new Error(`${dir}: no <slug>.md or <slug>.html files`);
  for (const line of skipped) say(`skipped  ${line}`);
  const counts = new Map<string, number>();
  for (const doc of docs) {
    let result: string;
    try {
      const body = await readFile(doc.path, "utf8");
      const answer = await client.doc<{ result: Result }>(opts.space, "import", {
        slug: doc.slug, body, format: doc.format, archived: doc.archived, replace: opts.replace, dry_run: opts.dryRun,
      });
      result = answer.result;
      if (result !== "unchanged") say(`${result.replace("_", " ")}  ${doc.slug}${NOTES[answer.result] ? `: ${NOTES[answer.result]}` : ""}`);
    } catch (e) {
      // A refused caller will be refused for every one.
      if (e instanceof ShareError && (e.status === 401 || e.status === 403)) throw e;
      result = "failed";
      say(`failed  ${doc.slug}: ${(e as Error).message}`);
    }
    counts.set(result, (counts.get(result) ?? 0) + 1);
  }
  say(`${opts.dryRun ? "would be: " : ""}${[...counts].map(([k, n]) => `${n} ${k.replace("_", " ")}`).join(", ")}`);
  return counts.get("failed") ?? 0;
}
