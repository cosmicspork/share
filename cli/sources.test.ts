import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HostFiles, loadHostFiles, readSource, resolveSource, SourceError, walkSource } from "./sources";

// A scratch tree: a root share may publish from, and a sibling it may not.
const base = realpathSync(mkdtempSync(join(tmpdir(), "share-sources-")));
const root = join(base, "root");
const outside = join(base, "outside");
mkdirSync(join(root, "site", "css"), { recursive: true });
mkdirSync(outside);
writeFileSync(join(root, "site", "index.html"), "<h1>hi</h1>");
writeFileSync(join(root, "site", "css", "app.css"), "h1{}");
writeFileSync(join(root, "site", ".env"), "SECRET=1");
writeFileSync(join(outside, "secret.txt"), "nope");
symlinkSync(join(outside, "secret.txt"), join(root, "escape.txt"));
symlinkSync(outside, join(root, "escape-dir"));
symlinkSync(join(root, "site", "index.html"), join(root, "inside-link.html"));
symlinkSync(join(outside, "secret.txt"), join(root, "site", "leak.txt"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const host: HostFiles = { roots: [root], settings: "/data/plugin.toml" };

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (e) {
    if (e instanceof SourceError) return e.message;
    throw e;
  }
  throw new Error("was not refused");
}

describe("publish_roots", () => {
  test("is off when plugin.toml is missing or does not set it", async () => {
    const data = mkdtempSync(join(base, "data-"));
    expect(await loadHostFiles(data)).toEqual({ roots: [], settings: join(data, "plugin.toml") });
    writeFileSync(join(data, "plugin.toml"), 'other = "x"\n');
    expect((await loadHostFiles(data)).roots).toEqual([]);
  });

  test("lists canonical directories, leaving out those that do not exist", async () => {
    const data = mkdtempSync(join(base, "data-"));
    writeFileSync(join(data, "plugin.toml"), `publish_roots = ["${root}/site/..", "${base}/missing"]\n`);
    expect((await loadHostFiles(data)).roots).toEqual([root]);
  });

  test("is a problem, refusing every path, when it is not a list of absolute paths or the file is not TOML", async () => {
    const data = mkdtempSync(join(base, "data-"));
    writeFileSync(join(data, "plugin.toml"), 'publish_roots = ["relative/dir"]\n');
    const relative = await loadHostFiles(data);
    expect(relative.problem).toContain("absolute");
    expect(await refusal(resolveSource({ ...relative, roots: [root] }, join(root, "site", "index.html"), "source_path"))).toContain("absolute");
    writeFileSync(join(data, "plugin.toml"), "publish_roots = [\n");
    expect((await loadHostFiles(data)).problem).toContain("not valid TOML");
  });
});

describe("a path source", () => {
  test("is refused when no roots are set, saying which setting enables it", async () => {
    const message = await refusal(resolveSource({ roots: [], settings: "/data/plugin.toml" }, join(root, "site", "index.html"), "source_path"));
    expect(message).toContain("publish_roots");
    expect(message).toContain("/data/plugin.toml");
  });

  test("inside a root resolves to its canonical path", async () => {
    expect(await resolveSource(host, join(root, "site", "index.html"), "f")).toBe(join(root, "site", "index.html"));
    expect(await resolveSource(host, join(root, "site", "css", "..", "index.html"), "f")).toBe(join(root, "site", "index.html"));
    // A symlink that stays inside the root is followed.
    expect(await resolveSource(host, join(root, "inside-link.html"), "f")).toBe(join(root, "site", "index.html"));
  });

  test("outside every root is refused, however it is written", async () => {
    for (const path of [
      join(outside, "secret.txt"),
      join(root, "..", "outside", "secret.txt"),
      join(root, "site", "..", "..", "outside", "secret.txt"),
      join(root, "escape.txt"),
      join(root, "escape-dir", "secret.txt"),
      // A sibling whose name merely starts with the root's.
      `${root}-not`,
    ]) {
      if (path === `${root}-not`) mkdirSync(path, { recursive: true });
      expect(await refusal(resolveSource(host, path, "f")), path).toContain("outside the directories");
    }
  });

  test("must be absolute and exist", async () => {
    expect(await refusal(resolveSource(host, "site/index.html", "f"))).toContain("absolute");
    expect(await refusal(resolveSource(host, join(root, "nope.html"), "f"))).toContain("there is no");
    expect(await refusal(resolveSource(host, 5, "f"))).toContain("must be a path");
  });

  test("is read only when it is a regular file within the limit", async () => {
    expect(new TextDecoder().decode(await readSource(join(root, "site", "index.html"), 1024, "f"))).toBe("<h1>hi</h1>");
    expect(await refusal(readSource(join(root, "site", "index.html"), 4, "f"))).toContain("more than 4");
    expect(await refusal(readSource(join(root, "site"), 1024, "f"))).toContain("not a regular file");
    // A symlink is not followed at the last step, even one resolved earlier.
    expect(await refusal(readSource(join(root, "inside-link.html"), 1024, "f"))).toContain("cannot open");
  });

  test("refuses a FIFO without blocking on it", async () => {
    const fifo = join(root, "pipe");
    if (spawnSync("mkfifo", [fifo]).status !== 0) return;
    expect(await refusal(readSource(fifo, 1024, "f"))).toContain("not a regular file");
  });
});

describe("a directory source", () => {
  test("lists its regular files, skipping dotfiles and symlinks", async () => {
    expect(await walkSource(join(root, "site"), "source_dir")).toEqual([
      { path: "css/app.css", source: join(root, "site", "css", "app.css") },
      { path: "index.html", source: join(root, "site", "index.html") },
    ]);
  });

  test("stops at more files than a bundle may hold", async () => {
    const many = join(root, "many");
    mkdirSync(many);
    for (let i = 0; i <= 256; i++) writeFileSync(join(many, `f${i}.txt`), "x");
    expect(await refusal(walkSource(many, "source_dir"))).toContain("more than 256 files");
  });

  test("is refused when it is a file", async () => {
    expect(await refusal(walkSource(join(root, "site", "index.html"), "source_dir"))).toContain("not a directory");
  });
});
