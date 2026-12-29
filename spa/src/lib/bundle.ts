// What a folder or a file the person picked would publish as, and whether the
// server would take it. The rules are the CLI's (cli/files.ts) and the checks
// are the commit's own (src/admin/api.ts), run here first so a doomed bundle
// is refused before anything is uploaded. The server checks again.
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_FILE_BYTES } from '../../../src/shared/limits';
import { normalizePath } from '../../../src/shared/paths';
import { bytes } from './format';

/** A file as it was picked: its path under whatever was picked, and its size. */
export interface Entry<F = unknown> {
  path: string;
  size: number;
  file: F;
}

export interface Skipped {
  path: string;
  reason: string;
}

export interface Check {
  id: 'index' | 'count' | 'total' | 'largest' | 'paths';
  ok: boolean;
  text: string;
}

export interface Plan<F = unknown> {
  /** The folder's or the file's own name, a starting point for the slug. */
  name: string;
  files: Entry<F>[];
  skipped: Skipped[];
  total: number;
  checks: Check[];
  ok: boolean;
}

/**
 * Turn what was picked into a bundle. `entries` carry paths relative to the
 * picked folder (`css/app.css`), or a bare name for a file picked on its own.
 * Dotfiles are left out at any depth; one `.html` file alone becomes the
 * bundle's `index.html`.
 */
export function plan<F>(name: string, entries: Entry<F>[]): Plan<F> {
  const skipped: Skipped[] = [];
  let files: Entry<F>[] = [];
  for (const entry of entries) {
    if (entry.path.split('/').some((segment) => segment.startsWith('.'))) {
      skipped.push({ path: entry.path, reason: 'dotfile' });
    } else {
      files.push(entry);
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));

  const alone = files.length === 1 && !files[0]!.path.includes('/') ? files[0]! : null;
  if (alone && /\.html?$/i.test(alone.path) && alone.path !== 'index.html') {
    files = [{ ...alone, path: 'index.html' }];
  }

  const total = files.reduce((sum, f) => sum + f.size, 0);
  const largest = files.reduce<Entry<F> | null>((max, f) => (max === null || f.size > max.size ? f : max), null);
  const unpublishable = files.filter((f) => normalizePath(f.path) === null);
  const checks: Check[] = [
    {
      id: 'index',
      ok: files.some((f) => f.path === 'index.html'),
      text: files.some((f) => f.path === 'index.html') ? 'index.html at the root' : 'no index.html at the root'
    },
    { id: 'count', ok: files.length <= MAX_BUNDLE_FILES, text: `${files.length} of ${MAX_BUNDLE_FILES} files` },
    { id: 'total', ok: total <= MAX_BUNDLE_BYTES, text: `${bytes(total)} of ${bytes(MAX_BUNDLE_BYTES)} total` },
    {
      id: 'largest',
      ok: largest === null || largest.size <= MAX_FILE_BYTES,
      text: largest === null ? 'no files' : `largest file ${bytes(largest.size)} of ${bytes(MAX_FILE_BYTES)}`
    },
    {
      id: 'paths',
      ok: unpublishable.length === 0,
      text:
        unpublishable.length === 0
          ? 'all paths valid'
          : `${unpublishable.length === 1 ? 'a file name' : `${unpublishable.length} file names`} cannot be published: ${unpublishable[0]!.path}`
    }
  ];
  return { name, files, skipped, total, checks, ok: files.length > 0 && checks.every((c) => c.ok) };
}

/** Whether a file breaks a limit by itself, for marking it in the list. */
export function fileProblem(entry: Entry): string | null {
  if (normalizePath(entry.path) === null) return 'name cannot be published';
  if (entry.size > MAX_FILE_BYTES) return `over ${bytes(MAX_FILE_BYTES)}`;
  return null;
}

/** A slug suggested by a folder or file name: `Q3 Report.html` gives `q3-report`. */
export function slugFrom(name: string): string {
  return name
    .replace(/\.html?$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

/** What was picked, before anything is made of it: its name and its files by path. */
export interface Picked<F = File> {
  name: string;
  entries: Entry<F>[];
}

/** From a file input. A folder input names each file `folder/sub/file`. */
export function fromInput(list: FileList | File[]): Plan<File> {
  const picked = pickedFromInput(list);
  return plan(picked.name, picked.entries);
}

/** From a drop: one folder, read to its leaves, or loose files. */
export async function fromDrop(data: DataTransfer): Promise<Plan<File>> {
  const picked = await pickedFromDrop(data);
  return plan(picked.name, picked.entries);
}

export function pickedFromInput(list: FileList | File[]): Picked {
  const files = Array.from(list);
  const relative = files.map((f) => f.webkitRelativePath || f.name);
  const folder = relative.every((p) => p.includes('/')) ? relative[0]!.split('/')[0]! : null;
  const entries = files.map((file, i) => ({
    path: folder === null ? relative[i]! : relative[i]!.slice(folder.length + 1),
    size: file.size,
    file
  }));
  return { name: folder ?? files[0]?.name ?? '', entries };
}

export async function pickedFromDrop(data: DataTransfer): Promise<Picked> {
  const roots = Array.from(data.items)
    .map((item) => item.webkitGetAsEntry?.() ?? null)
    .filter((entry): entry is FileSystemEntry => entry !== null);
  if (roots.length === 0) return pickedFromInput(data.files);

  const folder = roots.length === 1 && roots[0]!.isDirectory ? roots[0]! : null;
  const entries: Entry<File>[] = [];
  const walk = async (entry: FileSystemEntry, path: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((done, fail) => (entry as FileSystemFileEntry).file(done, fail));
      entries.push({ path, size: file.size, file });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      // A reader hands a folder over in batches and says it is done with an empty one.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((done, fail) => reader.readEntries(done, fail));
        if (batch.length === 0) break;
        for (const child of batch) await walk(child, path === '' ? child.name : `${path}/${child.name}`);
      }
    }
  };
  if (folder) await walk(folder, '');
  else for (const root of roots) await walk(root, root.name);
  return { name: folder?.name ?? roots[0]!.name, entries };
}
