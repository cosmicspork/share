// A folder of documents, as `tracon doc export` writes it: <slug>.md, and the
// archived ones under archive/. A page can sit beside them as <slug>.html.
// Each is sent on its own, so one that is refused does not stop the rest, and
// a run can be tried first (`dryRun`) to see what it would do.
import { isDocSlug, type DocFormat } from '../../../src/shared/doc-kinds';

export interface DocFile<F = File> {
  slug: string;
  format: DocFormat;
  archived: boolean;
  /** Where it was in the folder, to say what was taken from where. */
  path: string;
  file: F;
}

/** The documents among what was picked. A slug in both places is taken from the folder itself. */
export function collect<F>(entries: { path: string; file: F }[]): { docs: DocFile<F>[]; skipped: string[] } {
  const docs = new Map<string, DocFile<F>>();
  const skipped: string[] = [];
  const folders = new Set<string>();
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const take = (archived: boolean) => {
    for (const { path, file } of sorted) {
      const parts = path.split('/');
      if (parts.some((p) => p.startsWith('.'))) continue;
      const inArchive = parts[0] === 'archive' && parts.length > 1;
      if (inArchive !== archived) continue;
      const rest = inArchive ? parts.slice(1) : parts;
      if (rest.length > 1) {
        const folder = `${inArchive ? 'archive/' : ''}${rest[0]}/`;
        if (!folders.has(folder)) skipped.push(`${folder}: a folder`);
        folders.add(folder);
        continue;
      }
      const m = /^(.+)\.(md|html)$/.exec(rest[0]!);
      const slug = m?.[1]?.toLowerCase() ?? '';
      if (!m) skipped.push(`${path}: not a .md or .html file`);
      else if (!isDocSlug(slug)) skipped.push(`${path}: not a usable slug`);
      else if (docs.has(slug)) skipped.push(`${path}: ${slug} is already taken from ${docs.get(slug)!.path}`);
      else docs.set(slug, { slug, format: m[2] === 'html' ? 'html' : 'markdown', archived, path, file });
    }
  };
  take(false);
  take(true);
  return { docs: [...docs.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1)), skipped };
}

export type Result = 'added' | 'updated' | 'unchanged' | 'changed_here' | 'deleted_here' | 'failed';

export interface Outcome {
  slug: string;
  result: Result;
  /** Why it was left alone, or what went wrong. */
  note: string;
}

const NOTES: Partial<Record<Result, string>> = {
  changed_here: 'changed here since, so left alone',
  deleted_here: 'deleted here, so left alone'
};

export interface ImportArgs {
  slug: string;
  body: string;
  format: DocFormat;
  archived: boolean;
  replace: boolean;
  dry_run: boolean;
}

export async function importAll<F>(
  docs: DocFile<F>[],
  opts: { replace: boolean; dryRun: boolean },
  read: (file: F) => Promise<string>,
  send: (args: ImportArgs) => Promise<{ result: Exclude<Result, 'failed'> }>,
  onprogress: (done: number, total: number) => void = () => {}
): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const doc of docs) {
    try {
      const { result } = await send({ slug: doc.slug, body: await read(doc.file), format: doc.format, archived: doc.archived, replace: opts.replace, dry_run: opts.dryRun });
      outcomes.push({ slug: doc.slug, result, note: NOTES[result] ?? '' });
    } catch (e) {
      // A caller that is refused will be refused for every one.
      const status = (e as { status?: number }).status;
      if (status === 401 || status === 403) throw e;
      outcomes.push({ slug: doc.slug, result: 'failed', note: e instanceof Error ? e.message : String(e) });
    }
    onprogress(outcomes.length, docs.length);
  }
  return outcomes;
}

const WORDS: Record<Result, string> = { added: 'added', updated: 'updated', unchanged: 'unchanged', changed_here: 'left alone', deleted_here: 'left alone', failed: 'failed' };
const ORDER = ['added', 'updated', 'unchanged', 'left alone', 'failed'];

/** `2 added, 1 unchanged, 1 left alone`. */
export function tally(outcomes: Outcome[]): string {
  const counts = new Map<string, number>();
  for (const o of outcomes) counts.set(WORDS[o.result], (counts.get(WORDS[o.result]) ?? 0) + 1);
  return ORDER.filter((w) => counts.has(w)).map((w) => `${counts.get(w)} ${w}`).join(', ') || 'nothing';
}
