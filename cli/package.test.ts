// The plugin archive, as far as it can be checked without a node: the
// manifest says what `share serve` does, and the page it ships can be served
// from under any path. Needs the page built (`just build-spa`).
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import packageJson from "../package.json";
import { ShareClient } from "./client";
import { PLUGIN } from "./serve";

const ROOT = join(import.meta.dir, "..");
const UI = join(ROOT, "spa", "dist");
const manifest = Bun.TOML.parse(readFileSync(join(ROOT, "tracon-plugin.toml"), "utf8")) as Record<string, any>;

test("the manifest is contract 1: a page, one credential, the admin host and no tools", () => {
  // The node refuses a key it does not know, so the set is exact.
  expect(Object.keys(manifest).sort()).toEqual(["contract", "credential", "egress", "exec", "name", "ui", "version"]);
  expect(manifest.name).toBe(PLUGIN);
  expect(manifest.version).toBe(packageJson.version);
  expect(manifest.contract).toBe(1);
  expect(manifest.exec).toEqual(["bin/share", "serve"]);
  expect(manifest.egress).toEqual(["go-admin.joshbowen.net:443"]);
  expect(manifest.credential).toEqual([{ name: "share", pattern: "share" }]);
  expect(Object.keys(manifest.ui).sort()).toEqual(["entry", "icon", "title"]);
});

test("the built page is there, with the entry and the icon the manifest names", () => {
  expect(existsSync(UI), "spa/dist is missing: run `just build-spa`").toBe(true);
  for (const path of [manifest.ui.entry, manifest.ui.icon]) {
    expect(path.startsWith("ui/"), path).toBe(true);
    expect(existsSync(join(UI, path.slice(3))), path).toBe(true);
  }
});

test("the page runs under any path: no inline script, and every file it names is relative", () => {
  const html = readFileSync(join(UI, "index.html"), "utf8");
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  const refs = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
  expect(refs.length).toBeGreaterThan(3);
  for (const ref of refs) expect(ref.startsWith("./"), ref).toBe(true);

  const webmanifest = JSON.parse(readFileSync(join(UI, "manifest.webmanifest"), "utf8"));
  for (const url of [webmanifest.start_url, webmanifest.scope, webmanifest.share_target.action, ...webmanifest.icons.map((i: any) => i.src)]) {
    expect(url.startsWith("./"), url).toBe(true);
  }
  // The stylesheet reaches its fonts beside itself, not from the site's root.
  const css = readdirSync(join(UI, "assets")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(UI, "assets", f), "utf8")).join("");
  const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]!.replace(/["']/g, ""));
  expect(urls.some((u) => u.endsWith(".woff2"))).toBe(true);
  for (const url of urls) expect(/^(\/|https?:)/.test(url), url).toBe(false);
});

test("the fonts' licence texts ship with the fonts", () => {
  const fonts = readdirSync(join(UI, "assets")).filter((f) => f.endsWith(".woff2"));
  expect(fonts.length).toBeGreaterThan(0);
  expect(readdirSync(join(UI, "licenses")).sort()).toEqual(["AtkinsonHyperlegibleNext-OFL.txt", "Monaspace-OFL.txt"]);
  expect(readFileSync(join(UI, "licenses", "Monaspace-OFL.txt"), "utf8")).toContain("SIL Open Font License");
});

test("the page's client asks for its API beside the page, wherever that is", async () => {
  const asked: string[] = [];
  const client = new ShareClient({
    adminUrl: ".",
    client: "ui",
    fetch: async (url) => {
      asked.push(url);
      return Response.json({ items: [] });
    },
  });
  await client.list({ kind: "link" });
  expect(asked).toEqual(["./api/items?kind=link"]);
});
