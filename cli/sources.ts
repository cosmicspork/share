// Files an agent names by path on the node's host, for the publish tools.
//
// A path names a file on the machine `share serve` runs on, not in the
// caller's sandbox, and what it publishes is public. So share reads host files
// only under the directories the operator lists in `publish_roots`, in the
// plugin.toml of the channel's data directory; with none listed, a path is
// refused. A path counts as under a root only once symlinks and `..` are
// resolved, and only regular files are read.
import { constants } from "node:fs";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { MAX_BUNDLE_FILES } from "../src/shared/limits";

/** Where share may read host files from, as the operator set it. */
export interface HostFiles {
  /** Canonical directories a source must lie under; empty when none are set. */
  roots: string[];
  /** The file that sets them, to name in a refusal. */
  settings: string;
  /** Why the settings could not be used, when they could not. */
  problem?: string;
}

/** A path source refused: outside the roots, missing, not a regular file, too large. */
export class SourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceError";
  }
}

export const SETTING = "publish_roots";

/**
 * `publish_roots` from `<data>/plugin.toml`, read at each use so a change
 * applies without a restart. A root that does not exist is left out: it holds
 * nothing to publish.
 */
export async function loadHostFiles(dataDir: string): Promise<HostFiles> {
  const settings = join(dataDir, "plugin.toml");
  let text: string;
  try {
    text = await readFile(settings, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { roots: [], settings };
    return { roots: [], settings, problem: `cannot read ${settings}: ${(e as Error).message}` };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch (e) {
    return { roots: [], settings, problem: `${settings} is not valid TOML: ${(e as Error).message}` };
  }
  const listed = parsed[SETTING];
  if (listed === undefined) return { roots: [], settings };
  if (!Array.isArray(listed) || !listed.every((r) => typeof r === "string" && isAbsolute(r) && !r.includes("\0"))) {
    return { roots: [], settings, problem: `${SETTING} in ${settings} must be a list of absolute directory paths` };
  }
  const roots: string[] = [];
  for (const root of listed as string[]) {
    try {
      const real = await realpath(root);
      if ((await stat(real)).isDirectory()) roots.push(real);
    } catch {
      // Missing or unreadable: nothing under it can be published.
    }
  }
  return { roots, settings };
}

const within = (path: string, root: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The canonical path `path` names, once it is known to lie under a root.
 * Refuses when no roots are set, the path is relative, missing or outside.
 */
export async function resolveSource(host: HostFiles, path: unknown, field: string): Promise<string> {
  if (host.problem) throw new SourceError(`${field} cannot be read: ${host.problem}`);
  if (host.roots.length === 0) {
    throw new SourceError(
      `${field} names a file on the node's host, which share reads only under the directories its operator lists in ${SETTING}, ` +
        `and none are set. The operator enables it with ${SETTING} = ["/a/directory"] in ${host.settings}.`,
    );
  }
  if (typeof path !== "string" || path === "") throw new SourceError(`${field} must be a path`);
  if (!isAbsolute(path) || path.includes("\0")) throw new SourceError(`${field} must be an absolute path on the node's host: ${path}`);
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new SourceError(`${field}: there is no ${path} on the node's host`);
  }
  if (!host.roots.some((root) => within(real, root))) {
    const shown = real === path ? path : `${path} (${real})`;
    throw new SourceError(`${field}: ${shown} is outside the directories share may publish from (${host.roots.join(", ")})`);
  }
  return real;
}

/** A regular file's size, refusing anything else (a directory, a FIFO, a device). */
export async function regularFileSize(real: string, field: string): Promise<number> {
  const info = await stat(real);
  if (!info.isFile()) throw new SourceError(`${field}: ${real} is not a regular file`);
  return info.size;
}

/**
 * A file's bytes, at most `limit` of them. Opened without following a
 * symlink and without blocking, and checked again once open, so a file
 * swapped since it was resolved is refused rather than read.
 */
export async function readSource(real: string, limit: number, field: string): Promise<Uint8Array> {
  let handle;
  try {
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    throw new SourceError(`${field}: cannot open ${real}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new SourceError(`${field}: ${real} is not a regular file`);
    if (info.size > limit) throw new SourceError(`${field}: ${real} is ${info.size} bytes, more than ${limit}`);
    // One byte of room past the size, to notice a file that grew while read.
    const buffer = new Uint8Array(info.size + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (filled !== info.size) throw new SourceError(`${field}: ${real} changed while it was read`);
    return buffer.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

/** How many directories a walk may enter: enough for any site, not for a home directory. */
const MAX_DIRECTORIES = 1024;

/**
 * The regular files under a directory, as bundle paths and canonical source
 * paths, sorted. As the CLI does, it skips dotfiles and does not follow
 * symlinks, so nothing it finds lies outside the directory. Stops as soon as
 * there are more files than a bundle may hold.
 */
export async function walkSource(dir: string, field: string): Promise<{ path: string; source: string }[]> {
  if (!(await stat(dir)).isDirectory()) throw new SourceError(`${field}: ${dir} is not a directory`);
  const found: { path: string; source: string }[] = [];
  let directories = 0;
  const walk = async (abs: string, prefix: string): Promise<void> => {
    if (++directories > MAX_DIRECTORIES) throw new SourceError(`${field}: more than ${MAX_DIRECTORIES} directories under ${dir}`);
    const entries = await readdir(abs, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = join(abs, entry.name);
      if (entry.isDirectory()) await walk(child, `${prefix}${entry.name}/`);
      else if (entry.isFile()) {
        found.push({ path: prefix + entry.name, source: child });
        if (found.length > MAX_BUNDLE_FILES) {
          throw new SourceError(`${field}: more than ${MAX_BUNDLE_FILES} files under ${dir}; a bundle can have at most ${MAX_BUNDLE_FILES}`);
        }
      }
    }
  };
  await walk(dir, "");
  return found;
}
