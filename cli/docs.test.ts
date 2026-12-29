import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShareClient } from "./client";
import { importDocs } from "./docs";

test("a folder is imported a document at a time, and what is left out is said", async () => {
  const dir = await mkdtemp(join(tmpdir(), "share-docs-"));
  try {
    await mkdir(join(dir, "archive"));
    await mkdir(join(dir, "img"));
    for (const [path, body] of Object.entries({ "note-a.md": "# A", "plan-b.html": "<p>b", "README.txt": "", "bad name.md": "", "archive/note-old.md": "old", "archive/note-a.md": "older" })) {
      await writeFile(join(dir, path), body);
    }
    const sent: any[] = [];
    const client = new ShareClient({
      adminUrl: "https://admin.example",
      fetch: async (url, init) => {
        const args = JSON.parse(init!.body as string);
        sent.push([new URL(url).pathname, args.slug, args.format, args.archived, args.body]);
        return Response.json({ slug: args.slug, result: args.slug === "note-a" ? "changed_here" : "added" });
      },
    });
    const said: string[] = [];
    expect(await importDocs(client, dir, { space: "personal", dryRun: false, replace: false }, (l) => said.push(l))).toBe(0);
    const at = "/api/docs/personal/import";
    expect(sent).toEqual([
      [at, "note-a", "markdown", false, "# A"],
      [at, "note-old", "markdown", true, "old"],
      [at, "plan-b", "html", false, "<p>b"],
    ]);
    const text = said.join("\n");
    for (const s of ["README.txt", "bad name.md", "archive/note-a.md: note-a is already taken", "img/: a folder", "left alone", "2 added"]) expect(text).toContain(s);
  } finally {
    await rm(dir, { recursive: true });
  }
});
