// The built admin page: its files are there and it names them all relative to
// itself. Needs the page built (`just build-spa`).
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ShareClient } from "../../src/shared/client";

const UI = join(import.meta.dir, "..", "dist");

test("the built page is there, with its entry and its icon", () => {
  expect(existsSync(UI), "spa/dist is missing: run `just build-spa`").toBe(true);
  for (const path of ["index.html", "icon.svg"]) {
    expect(existsSync(join(UI, path)), path).toBe(true);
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
  const asked: [string, string | null][] = [];
  const client = new ShareClient({
    adminUrl: ".",
    client: "ui",
    fetch: async (url, init) => {
      asked.push([url, new Headers(init?.headers).get("X-Share-Client")]);
      return Response.json({ items: [] });
    },
  });
  await client.list({ kind: "link" });
  expect(asked).toEqual([["./api/items?kind=link", "ui"]]);
});
