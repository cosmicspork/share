import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_EDITS, MAX_FILE_BYTES } from "../src/shared/limits";
import { admin, approved, commit, CONTENT, draft, ok, PERSON, preview, publish, r2Keys, rpc, send, stored, tool, upload } from "./helpers";

type Edits = Record<string, unknown>[];

const versionOf = async (slug: string): Promise<string> => (await tool("show", { slug })).version;
const edit = async (slug: string, edits: Edits, more: Record<string, unknown> = {}) => tool("bundle_edit", { slug, if_version: await versionOf(slug), edits, ...more });
const page = async (path: string) => (await send(`${CONTENT}/${path}`)).text();
const utf8 = (bytes: Uint8Array | undefined) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

/** Publish files of any bytes. */
async function bundle(slug: string, files: Record<string, string | Uint8Array>, body: Record<string, unknown> = {}) {
  const d = await draft({ slug, ...body });
  for (const [path, content] of Object.entries(files)) await ok(upload(d, encodeURI(path), content));
  await ok(commit(d));
  return d;
}

/** The edit is refused, saying each of `said`, and the bundle and its item are as they were. */
async function refuses(slug: string, edits: Edits, said: string[], more: Record<string, unknown> = {}) {
  const before = { item: await tool("show", { slug }), files: await stored(slug), keys: await r2Keys() };
  const { refused } = await edit(slug, edits, more);
  for (const words of said) expect(refused).toContain(words);
  expect({ item: await tool("show", { slug }), files: await stored(slug), keys: await r2Keys() }).toEqual(before);
}

describe("bundle_edit", () => {
  it("changes one line in 14 HTML files of 125 KB, and no other byte", async () => {
    const OLD = '<script src="/api/v1/content.js"></script>';
    const NEW = '<script src="/api/content/content.js?é"></script>';
    const files: Record<string, string | Uint8Array> = {};
    for (let i = 0; i < 14; i++) {
      // A BOM, CRLFs, characters of every length and no last newline: what a careless rewrite would lose.
      const lines = Array.from({ length: 1500 }, (_, n) => `<p>${i}.${n} é € 👋 ${"x".repeat(60)}</p>${n % 3 ? "\n" : "\r\n"}`);
      files[i === 0 ? "index.html" : `pages/p ${i}.html`] = `${i % 2 ? "\uFEFF" : ""}${lines.slice(0, 700).join("")}${OLD}\r\n${lines.slice(700).join("")}<!-- end -->`;
    }
    files["img/dot.png"] = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0, 255, ...new TextEncoder().encode(OLD));
    files["plain.css"] = "b{}";
    await bundle("site", files);
    const before = await stored("site");
    expect(before.get("index.html")!.byteLength).toBeGreaterThan(125_000);

    const out = await edit("site", [{ old_str: OLD, new_str: NEW, paths: "*" }]);
    expect(out.changes).toHaveLength(14);
    expect(out.changes.every((c: any) => c.change === "edited")).toBe(true);

    const after = await stored("site");
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [path, bytes] of before) {
      const expected = path.endsWith(".html") ? new TextEncoder().encode(utf8(bytes).replace(OLD, NEW)) : bytes;
      expect(after.get(path), path).toEqual(expected);
    }
    expect(await page("site/pages/p%203.html")).toContain(NEW);
  });

  it("keeps the URL, title, expiry and sandbox setting, and gives the new version", async () => {
    await publish({ "index.html": "one", "a.js": "1" }, { slug: "site", title: "My site", expires_in: "7d", sandbox: false });
    const before = await tool("show", { slug: "site" });
    const out = await edit("site", [{ old_str: "one", new_str: "three", paths: ["index.html"] }]);
    const after = await tool("show", { slug: "site" });
    const { slug, url, title, expires_at, sandbox, created_at, file_count } = before;
    expect(after).toMatchObject({ slug, url, title, expires_at, sandbox, created_at, file_count, size: before.size + 2 });
    expect(after.version).not.toBe(before.version);
    expect(out.version).toBe(after.version);
    expect((await tool("read", { slug: "site" })).version).toBe(after.version);
    expect((await tool("read", { slug: "site", path: "a.js" })).version).toBe(after.version);
    expect((await send(`${CONTENT}/site/`)).headers.get("Content-Security-Policy")).toBeNull();

    // Only the new version's files are left, and no draft of it.
    expect(await r2Keys()).toEqual([`b/site/${after.version}/a.js`, `b/site/${after.version}/index.html`]);
    expect(await env.DB.prepare("SELECT * FROM drafts").all()).toMatchObject({ results: [] });
  });

  it("adds, replaces and deletes whole files, in either encoding", async () => {
    await publish({ "index.html": "x", "old.css": "a{}", "gone.js": "1" }, { slug: "site" });
    const png = Uint8Array.of(0x89, 0x50, 0, 255);
    const out = await edit("site", [
      { path: "old.css", content: "é{}" },
      { path: "img/dot.png", content: btoa(String.fromCharCode(...png)), encoding: "base64" },
      { path: "gone.js", delete: true },
    ]);
    expect(out.changes).toEqual([
      { path: "gone.js", change: "deleted", size_before: 1, size_after: null },
      { path: "img/dot.png", change: "added", size_before: null, size_after: 4 },
      { path: "old.css", change: "replaced", size_before: 3, size_after: 4 },
    ]);
    const files = await stored("site");
    expect([...files.keys()].sort()).toEqual(["img/dot.png", "index.html", "old.css"]);
    expect(files.get("img/dot.png")).toEqual(png);
    expect((await send(`${CONTENT}/site/img/dot.png`)).headers.get("Content-Type")).toBe("image/png");
    expect((await send(`${CONTENT}/site/gone.js`)).status).toBe(404);
    expect(out).toMatchObject({ file_count: 3, size: 9 });
  });

  it("applies edits in order, each to what the ones before left", async () => {
    await publish({ "index.html": "one" }, { slug: "site" });
    await edit("site", [
      { old_str: "one", new_str: "two two", paths: ["index.html"] },
      { old_str: "two two", new_str: "two", paths: "*" },
      { path: "new.txt", content: "a two" },
      { old_str: "two", new_str: "$& three", paths: "*" },
      { path: "new.txt", delete: true },
      { path: "new.txt", content: "last" },
    ]);
    expect(await page("site/")).toBe("$& three");
    expect(await page("site/new.txt")).toBe("last");
  });

  it("refuses an old_str that is not exactly once in a file named, and says which file", async () => {
    await publish({ "index.html": "one", "twice.html": "ab ab", "over.html": "aaa" }, { slug: "site" });
    await refuses("site", [{ old_str: "ab", new_str: "c", paths: ["twice.html"] }], ["occurs 2 times in twice.html"]);
    await refuses("site", [{ old_str: "ab", new_str: "c", paths: "*" }], ["occurs 2 times in twice.html"]);
    await refuses("site", [{ old_str: "aa", new_str: "c", paths: ["over.html"] }], ["occurs 2 times in over.html"]);
    await refuses("site", [{ old_str: "one", new_str: "c", paths: ["index.html", "twice.html"] }], ["occurs 0 times in twice.html"]);
    await refuses("site", [{ old_str: "nowhere", new_str: "c", paths: "*" }], ["edits[0]", "in no text file"]);
    // A good edit beside a bad one is not applied either.
    await refuses("site", [{ old_str: "one", new_str: "c", paths: ["index.html"] }, { old_str: "ab", new_str: "c", paths: "*" }], ["edits[1]", "twice.html"]);
  });

  it("refuses a path that isn't there", async () => {
    await publish({ "index.html": "one" }, { slug: "site" });
    await refuses("site", [{ old_str: "one", new_str: "c", paths: ["index.html", "nope.html"] }], ["no file nope.html"]);
    await refuses("site", [{ path: "nope.html", delete: true }], ["no file nope.html"]);
    await refuses("site", [{ path: "a.txt", content: "x" }, { path: "a.txt", delete: true }, { old_str: "x", new_str: "y", paths: ["a.txt"] }], ["no file a.txt"]);
  });

  it("refuses an older version, and an item with no files", async () => {
    const first = await publish({ "index.html": "one" }, { slug: "site" });
    await edit("site", [{ path: "index.html", content: "two" }]);
    await refuses("site", [{ path: "index.html", content: "three" }], ["conflict", `site changed since you read it (its version is now ${await versionOf("site")})`], { if_version: first.version });
    await refuses("site", [{ path: "index.html", content: "three" }], ["if_version is required"], { if_version: undefined });
    await tool("publish_paste", { slug: "note", content: "x" });
    expect((await tool("bundle_edit", { slug: "note", if_version: "x", edits: [{ path: "a", content: "" }] })).refused).toContain("note is a paste");
    expect((await tool("bundle_edit", { slug: "none", if_version: "x", edits: [{ path: "a", content: "" }] })).refused).toContain('no item "none"');
  });

  it('never matches a binary file with "*"', async () => {
    const noise = Uint8Array.of(...new TextEncoder().encode("one"), 0xff, 0xfe);
    const nul = new TextEncoder().encode("one\0");
    await bundle("site", { "index.html": "one", "a.png": noise, "nul.html": nul });
    const out = await edit("site", [{ old_str: "one", new_str: "two", paths: "*" }]);
    expect(out.changes.map((c: any) => c.path)).toEqual(["index.html"]);
    expect((await stored("site")).get("a.png")).toEqual(noise);
    expect((await stored("site")).get("nul.html")).toEqual(nul);
    await refuses("site", [{ old_str: "one", new_str: "two", paths: "*" }], ["in no text file"]);
    await refuses("site", [{ old_str: "one", new_str: "two", paths: ["a.png"] }], ["a.png is not a text file"]);
  });

  it("cannot cut a character in half", async () => {
    await publish({ "index.html": "👋" }, { slug: "site" });
    await refuses("site", [{ old_str: "\ud83d", new_str: "x", paths: "*" }], ["surrogate"]);
    await refuses("site", [{ old_str: "👋", new_str: "\udc4b", paths: "*" }], ["surrogate"]);
  });

  it("cannot leave the bundle, or leave it without index.html", async () => {
    const other = await publish({ "index.html": "other" }, { slug: "other" });
    await publish({ "index.html": "one", "sub/a.html": "a" }, { slug: "site" });
    for (const path of ["..", "../x.html", `../../other/${other.version}/index.html`, "sub/../../x", "/etc/passwd", "./a", "a//b", "a\\b", "a\0b", ""]) {
      await refuses("site", [{ path, content: "x" }], ["cannot be published"]);
      await refuses("site", [{ path, delete: true }], ["cannot be published"]);
      await refuses("site", [{ old_str: "other", new_str: "x", paths: [path] }], ["site has no file"]);
    }
    await refuses("site", [{ path: "index.html", delete: true }], ["needs index.html at its root"]);
    expect(await page("other/")).toBe("other");
  });

  it("refuses a result over the limits", async () => {
    const d = await draft({ slug: "site" });
    await ok(upload(d, "index.html", "x"));
    await Promise.all(Array.from({ length: MAX_BUNDLE_FILES - 2 }, (_, i) => env.BUCKET.put(`b/site/${d.version}/f${i}.txt`, "tiny")));
    await env.BUCKET.put(`b/site/${d.version}/big.bin`, new Uint8Array(MAX_FILE_BYTES));
    await ok(commit(d));
    const keys = await r2Keys();
    const version = await versionOf("site");
    const refused = async (edits: Edits) => (await tool("bundle_edit", { slug: "site", if_version: version, edits })).refused;

    expect(await refused([{ path: "more.txt", content: "" }])).toContain(`${MAX_BUNDLE_FILES + 1} files`);
    expect(await refused([{ path: "f0.txt", content: "x".repeat(MAX_BUNDLE_BYTES - MAX_FILE_BYTES) }])).toContain(`at most ${MAX_BUNDLE_BYTES}`);
    // A small call that would grow every file: refused without holding what it would make.
    expect(await refused([{ old_str: "tiny", new_str: "x".repeat(1024 * 1024), paths: "*" }])).toContain(`at most ${MAX_BUNDLE_BYTES}`);
    expect(await r2Keys()).toEqual(keys);
    expect(await versionOf("site")).toBe(version);
    // One out, one in still fits.
    expect(await refused([{ path: "f0.txt", delete: true }, { path: "more.txt", content: "" }])).toBeUndefined();
    expect((await tool("show", { slug: "site" })).file_count).toBe(MAX_BUNDLE_FILES);
  });

  it("refuses one file over its limit", async () => {
    const d = await draft({ slug: "fat" });
    await ok(upload(d, "index.html", "x"));
    await env.BUCKET.put(`b/fat/${d.version}/a.txt`, `!${"x".repeat(MAX_FILE_BYTES - 1)}`);
    await ok(commit(d));
    await refuses("fat", [{ old_str: "!", new_str: "!!", paths: ["a.txt"] }], [`a.txt is larger than ${MAX_FILE_BYTES}`]);
  });

  it("refuses edits it cannot read", async () => {
    await publish({ "index.html": "one" }, { slug: "site" });
    const cases: [unknown, string][] = [
      [[], "1 to"],
      ["x", "1 to"],
      [Array(MAX_EDITS + 1).fill({ path: "a", content: "" }), `1 to ${MAX_EDITS}`],
      [[null], "must be an object"],
      [[{}], "must have either"],
      [[{ old_str: "one", new_str: "x", paths: "*", path: "a" }], "must have either"],
      [[{ old_str: "one", new_str: "x" }], "paths must list files"],
      [[{ old_str: "one", new_str: "x", paths: [] }], "paths must list files"],
      [[{ old_str: "one", new_str: "x", paths: "index.html" }], "paths must list files"],
      [[{ old_str: "", new_str: "x", paths: "*" }], "non-empty old_str"],
      [[{ old_str: "one", paths: "*" }], "a new_str"],
      [[{ old_str: "one", new_str: "one", paths: "*" }], "changes nothing"],
      [[{ path: "a" }], "content must be a string"],
      [[{ path: "a", content: "%", encoding: "base64" }], "not base64"],
      [[{ path: "a", content: "x", delete: true }], "both content and delete"],
      [[{ path: "a", delete: "yes" }], "must be true or false"],
    ];
    for (const [edits, said] of cases) await refuses("site", edits as Edits, [said]);
  });

  it("shows a reader the old bundle until the new one is whole", async () => {
    await publish({ "index.html": "old", "a.js": "old" }, { slug: "site" });
    const put = env.BUCKET.put.bind(env.BUCKET);
    const seen: string[] = [];
    vi.spyOn(env.BUCKET, "put").mockImplementation((async (...args: Parameters<typeof put>) => {
      const stored = await put(...args);
      seen.push((await page("site/")) + (await page("site/a.js")));
      return stored;
    }) as typeof env.BUCKET.put);
    await edit("site", [{ old_str: "old", new_str: "new", paths: "*" }]);
    expect(seen).toEqual(["oldold", "oldold"]);
    expect((await page("site/")) + (await page("site/a.js"))).toBe("newnew");
  });

  it("gives way to a change made while it was being written", async () => {
    await publish({ "index.html": "old" }, { slug: "site" });
    const put = env.BUCKET.put.bind(env.BUCKET);
    let raced = false;
    vi.spyOn(env.BUCKET, "put").mockImplementation((async (...args: Parameters<typeof put>) => {
      const stored = await put(...args);
      if (!raced) {
        raced = true;
        await publish({ "index.html": "theirs" }, { slug: "site", replace: true });
      }
      return stored;
    }) as typeof env.BUCKET.put);
    expect((await edit("site", [{ path: "index.html", content: "mine" }])).refused).toContain("site changed since you read it");
    expect(await page("site/")).toBe("theirs");
    expect(await r2Keys()).toEqual([`b/site/${await versionOf("site")}/index.html`]);
    expect(await env.DB.prepare("SELECT * FROM drafts").all()).toMatchObject({ results: [] });
  });

  it("leaves the live bundle alone when storage fails half way", async () => {
    await publish({ "index.html": "old", "a.js": "1" }, { slug: "site" });
    const version = await versionOf("site");
    const put = env.BUCKET.put.bind(env.BUCKET);
    let puts = 0;
    vi.spyOn(env.BUCKET, "put").mockImplementation((async (...args: Parameters<typeof put>) => {
      if (++puts === 2) throw new Error("storage is down");
      return put(...args);
    }) as typeof env.BUCKET.put);
    await expect(edit("site", [{ path: "index.html", content: "new" }])).rejects.toThrow("storage is down");
    expect(await page("site/")).toBe("old");
    expect(await versionOf("site")).toBe(version);
    // What was written is a draft's, which the sweep knows to delete.
    expect((await env.DB.prepare("SELECT version FROM drafts WHERE slug = 'site'").all()).results).toHaveLength(1);
  });

  it("marks the public copy of a document as changed, and the next publish still replaces it", async () => {
    const doc = async (op: string, args: object) => ok(admin("POST", `/api/docs/personal/${op}`, args));
    await doc("write", { slug: "guide-p", body: "<h1>one</h1>", format: "html" });
    const { slug } = await doc("publish", { slug: "guide-p" });
    await edit(slug, [{ old_str: "one", new_str: "two", paths: "*" }]);
    expect((await doc("read", { slug: "guide-p" })).public).toMatchObject({ slug, changed_since: true });
    expect((await doc("publish", { slug: "guide-p" })).slug).toBe(slug);
    expect(await page(`${slug}/`)).toBe("<h1>one</h1>");
  });
});

describe("a dry run of bundle_edit", () => {
  it("counts the matches and shows the lines, changing nothing", async () => {
    await publish({ "index.html": "<p>\n  a one b\n</p>\n", "b.html": "one", "c.html": "" }, { slug: "site" });
    const before = await tool("show", { slug: "site" });
    const keys = await r2Keys();
    expect(await edit("site", [{ old_str: "one", new_str: "1\n2", paths: "*" }, { path: "n.txt", content: "new" }], { dry_run: true })).toEqual({
      dry_run: true,
      slug: "site",
      version: before.version,
      would_apply: true,
      matches: [
        { edit: 0, path: "b.html", matches: 1, line: 1, before: "one", after: "1\n2" },
        { edit: 0, path: "index.html", matches: 1, line: 2, before: "  a one b", after: "  a 1\n2 b" },
      ],
      changes: [
        { path: "b.html", change: "edited", size_before: 3, size_after: 3 },
        { path: "index.html", change: "edited", size_before: 19, size_after: 19 },
        { path: "n.txt", change: "added", size_before: null, size_after: 3 },
      ],
      file_count: 4,
      size: 25,
    });
    expect(await tool("show", { slug: "site" })).toEqual(before);
    expect(await r2Keys()).toEqual(keys);
  });

  it("says what would be refused, with the counts", async () => {
    await publish({ "index.html": "one", "b.html": "one one" }, { slug: "site" });
    const out = await edit("site", [{ old_str: "one", new_str: "1", paths: "*" }], { dry_run: true });
    expect(out).toMatchObject({ would_apply: false, problems: ["edits[0]: old_str occurs 2 times in b.html; it must occur exactly once"] });
    expect(out.matches.map((m: any) => [m.path, m.matches])).toEqual([["b.html", 2], ["index.html", 1]]);
  });

  it("cuts long lines to what is near the change, never in the middle of a character", async () => {
    await publish({ "index.html": `${"👋".repeat(500)}one${"👋".repeat(500)}` }, { slug: "site" });
    for (const pad of ["", "x"]) {
      const { matches } = await edit("site", [{ old_str: "one", new_str: pad + "👋".repeat(400), paths: "*" }], { dry_run: true });
      expect(matches[0].before.length).toBeLessThan(200);
      expect(matches[0].before).toContain("👋one👋");
      expect(matches[0].before + matches[0].after).not.toMatch(/\p{Surrogate}/u);
    }
  });
});

describe("bundle_edit, for the node's card", () => {
  it("is shown whole, and applied only against what was shown", async () => {
    await publish({ "index.html": "one", "b.html": "one", "gone.js": "1" }, { slug: "site", title: "My site" });
    const args = {
      slug: "site",
      if_version: await versionOf("site"),
      edits: [{ old_str: "one", new_str: "two", paths: "*" }, { path: "n.txt", content: "```new" }, { path: "gone.js", delete: true }],
    };
    const { result } = await preview("bundle_edit", args, PERSON);
    expect(result).toMatchObject({ previewable: true, summary: "edit bundle site: 4 file(s) change" });
    for (const words of ["https://go.joshbowen.net/site", "My site", "| `b.html` | edited |", "```\none\n```", "```\ntwo\n```", "````\n```new\n````", "deletes `gone.js`"]) expect(result.body).toContain(words);
    expect(await page("site/")).toBe("one");

    // Its title moved after the card was shown.
    await tool("update", { slug: "site", title: "Other" });
    expect((await approved("bundle_edit", args, result.token)).error).toMatchObject({ code: -32002, data: { stale: true } });
    expect(await page("site/")).toBe("one");
    const again = (await preview("bundle_edit", args)).result;
    expect((await approved("bundle_edit", args, again.token)).result.isError).toBeUndefined();
    expect(await page("site/")).toBe("two");
    // The same card cannot be used twice.
    expect((await approved("bundle_edit", args, again.token)).error).toMatchObject({ data: { stale: true } });
  });

  it("says so when it would be refused", async () => {
    await publish({ "index.html": "one one" }, { slug: "site" });
    const args = { slug: "site", if_version: await versionOf("site"), edits: [{ old_str: "one", new_str: "two", paths: "*" }] };
    expect((await preview("bundle_edit", args)).error).toMatchObject({ code: -32003, message: expect.stringContaining("2 times in index.html") });
    expect((await preview("bundle_edit", { ...args, if_version: "x" })).error).toMatchObject({ code: -32003, message: expect.stringContaining("conflict") });
    expect((await preview("bundle_edit", { ...args, dry_run: true })).result.body).toContain("Changes nothing");
  });

  it("is refused to anyone else, a dry run too", async () => {
    await publish({ "index.html": "one" }, { slug: "site" });
    const args = { slug: "site", if_version: await versionOf("site"), edits: [{ path: "index.html", content: "two" }] };
    for (const claims of [PERSON, { common_name: "other.access" }]) {
      for (const dry_run of [false, true]) expect((await tool("bundle_edit", { ...args, dry_run }, claims)).refused).toContain("only from the Tracon node");
    }
    expect(await page("site/")).toBe("one");
    expect((await admin("POST", "/api/bundles/site/edit", args)).status).toBe(404);
    expect((await rpc("tools/list")).result.tools.find((t: any) => t.name === "bundle_edit").annotations.readOnlyHint).toBe(false);
  });
});
