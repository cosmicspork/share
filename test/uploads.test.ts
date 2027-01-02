import { env } from "cloudflare:workers";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { sweep } from "../src/shared/cleanup";
import { sha256 } from "../src/shared/hash";
import { LINK_SECONDS, MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_FILE_BYTES, MAX_UPLOAD_BYTES, UPLOAD_SECONDS } from "../src/shared/limits";
import { isValidSlug } from "../src/shared/slugs";
import { unzip } from "../src/shared/zip";
import uploadSource from "../src/upload.ts?raw";
import { admin, approved, CONTENT, errorCode, installAccess, PERSON, preview, publish, r2Keys, rpc, send, stored, tool } from "./helpers";
import { deflate, join, zip, type ZipEntry } from "./zip";

interface Link {
  upload_id: string;
  url: string;
  sha256: string;
}

const index: ZipEntry = { name: "index.html", content: "<h1>hi</h1>" };

/** A link for this zip. */
async function start(bytes: Uint8Array): Promise<Link> {
  const hash = await sha256(bytes);
  const { upload_id, url, refused } = await tool("upload_start", { size: bytes.byteLength, sha256: hash });
  if (refused) throw new Error(refused);
  return { upload_id, url, sha256: hash };
}
const put = (url: string, body: BodyInit | null, headers: Record<string, string> = {}) => send(url, { method: "PUT", body, headers });

/** Start, send, and expect it to be taken. */
async function sent(entries: ZipEntry[]): Promise<Link> {
  const bytes = await zip(entries);
  const link = await start(bytes);
  const res = await put(link.url, bytes);
  if (res.status !== 201) throw new Error(`${res.status}: ${await res.text()}`);
  return link;
}
const publishUpload = (link: Link, more: Record<string, unknown> = {}) => tool("publish_upload", { upload_id: link.upload_id, sha256: link.sha256, ...more });

/** All there is to tell two answers apart. */
const whole = async (res: Response) => ({ status: res.status, headers: [...res.headers].sort(), body: await res.text() });
const age = (seconds: number) => env.DB.prepare("UPDATE uploads SET created_at = created_at - ?").bind(seconds).run();

/** Nothing is published, and nothing of an upload is kept. */
async function nothingKept() {
  expect((await tool("list", {})).items).toEqual([]);
  expect(await r2Keys()).toEqual([]);
}

describe("sending a zip and publishing it", () => {
  it("publishes 14 HTML files of 1.8 MB, byte for byte", async () => {
    const files = new Map<string, Uint8Array>();
    for (let i = 0; i < 14; i++) {
      const lines = Array.from({ length: 1400 }, (_, n) => `<p>${i}.${n} é 👋 ${(n * 2654435761).toString(36)} ${"x".repeat(70)}</p>\r\n`);
      files.set(i === 0 ? "index.html" : `pages/p ${i}.html`, new TextEncoder().encode((i % 2 ? "\uFEFF" : "") + lines.join("")));
    }
    expect([...files.values()].reduce((n, b) => n + b.byteLength, 0)).toBeGreaterThan(1_800_000);

    const bytes = await zip([{ name: "pages/", mode: 0o040755, store: true }, ...[...files].map(([name, content]) => ({ name, content }))], "a comment");
    const link = await start(bytes);
    expect(link.url).toMatch(/^https:\/\/go\.joshbowen\.net\/_upload\/[0-9a-f]{64}$/);
    const res = await put(link.url, bytes);
    expect(res.status).toBe(201);
    expect(((await res.json()) as any).files).toEqual([...files].map(([path, b]) => ({ path, size: b.byteLength })));

    const item = await publishUpload(link, { slug: "site", title: "Mockups", expires: "7d" });
    expect(item).toMatchObject({ slug: "site", kind: "bundle", title: "Mockups", file_count: 14, sandbox: true });
    expect(await stored("site")).toEqual(new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1))));
    expect(new Uint8Array(await (await send(`${CONTENT}/site/pages/p%203.html`)).arrayBuffer())).toEqual(files.get("pages/p 3.html"));
    // The zip has served its purpose.
    expect(await r2Keys("u/")).toEqual([]);
    expect((await publishUpload(link, { slug: "again" })).refused).toContain("there is no upload");
  });

  it("publishes images and fonts byte for byte, deflated or stored", async () => {
    const noise = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 7 + (i >> 8) * 13) & 0xff);
    const files: Record<string, Uint8Array> = { "fonts/a.woff2": noise(300_000), "img/b.png": noise(70_001), "img/empty.png": new Uint8Array(0), "index.html": noise(10) };
    await publishUpload(await sent(Object.entries(files).map(([name, content], i) => ({ name, content, store: i % 2 === 0 }))), { slug: "site" });
    expect(await stored("site")).toEqual(new Map(Object.entries(files)));
  });

  it("keeps, on a replace, the title, expiry and sandbox setting that are left out", async () => {
    await publish({ "index.html": "old", "old.js": "1" }, { slug: "site", title: "Mine", expires_in: "7d", sandbox: false });
    const before = await tool("show", { slug: "site" });
    expect((await publishUpload(await sent([index]), { slug: "site" })).refused).toContain("already exists");
    const after = await publishUpload(await sent([index]), { slug: "site", replace: true });
    const { title, expires_at, sandbox, created_at } = before;
    expect(after).toMatchObject({ title, expires_at, sandbox, created_at, file_count: 1 });
    expect((await send(`${CONTENT}/site/old.js`)).status).toBe(404);

    expect(await publishUpload(await sent([index]), { slug: "site", replace: true, title: "", expires: "never", sandbox: true })).toMatchObject({ title: null, expires_at: null, sandbox: true });
    // Nothing to keep: the same as any new bundle.
    expect(await publishUpload(await sent([index]), { slug: "new", replace: true })).toMatchObject({ title: null, expires_at: null, sandbox: true });
  });

  it("asks for a new expiry in place of one that has passed", async () => {
    await publish({ "index.html": "old" }, { slug: "site", expires_in: "1h" });
    await env.DB.prepare("UPDATE items SET expires_at = 1000 WHERE slug = 'site'").run();
    const link = await sent([index]);
    expect((await publishUpload(link, { slug: "site", replace: true })).refused).toContain("give expires");
    expect((await publishUpload(link, { slug: "site", replace: true, expires: "never" })).expired).toBe(false);
  });

  it("refuses an upload whose hash is not the one in the call", async () => {
    const link = await sent([index]);
    expect((await publishUpload(link, { sha256: "0".repeat(64) })).refused).toContain("does not have the SHA-256 in the call");
    expect((await publishUpload(link, { sha256: "nope" })).refused).toContain("sha256 must be");
    // Nor one that is not what was sent, should storage ever hold something else.
    await env.BUCKET.put(`u/${link.upload_id}`, await zip([{ ...index, content: "other" }]));
    expect((await publishUpload(link)).refused).toContain("does not have the SHA-256 in the call");
    expect((await tool("list", {})).items).toEqual([]);
  });

  it("refuses an upload that isn't there, hasn't been sent or is a day old", async () => {
    const link = { upload_id: crypto.randomUUID(), url: "", sha256: "0".repeat(64) };
    expect((await publishUpload(link)).refused).toContain("there is no upload");
    expect((await publishUpload(await start(await zip([index])))).refused).toContain("nothing has been sent");
    const old = await sent([index]);
    await age(UPLOAD_SECONDS);
    expect((await publishUpload(old)).refused).toContain("there is no upload");
  });

  it("refuses a size or hash that no zip for a bundle has", async () => {
    const hash = "0".repeat(64);
    for (const size of [0, -1, 1.5, "9", undefined, MAX_UPLOAD_BYTES + 1]) expect((await tool("upload_start", { size, sha256: hash })).refused, String(size)).toContain("size must be");
    for (const sha256 of ["", "xyz", "0".repeat(63), 5]) expect((await tool("upload_start", { size: 9, sha256 })).refused, String(sha256)).toMatch(/sha256/);
  });
});

describe("the link", () => {
  it("answers a wrong, used or expired token, and a malformed one, with the same 404", async () => {
    const bytes = await zip([index]);
    const used = await start(bytes);
    expect((await put(used.url, bytes)).status).toBe(201);
    const published = await sent([index]);
    await publishUpload(published, { slug: "site" });
    const expired = await start(bytes);
    await env.DB.prepare("UPDATE uploads SET created_at = created_at - ? WHERE id = ?").bind(LINK_SECONDS, expired.upload_id).run();

    const wrong = await whole(await put(`${CONTENT}/_upload/${"0".repeat(64)}`, bytes));
    expect(wrong).toMatchObject({ status: 404, body: "Not found\n" });
    const live = await start(bytes);
    for (const url of [used.url, published.url, expired.url, `${CONTENT}/_upload/`, `${CONTENT}/_upload/x`, `${live.url}/`, `${live.url}0`, `${live.url}/index.html`, live.url.toUpperCase().replace("HTTPS://GO.JOSHBOWEN.NET/_UPLOAD", `${CONTENT}/_upload`)]) {
      expect(await whole(await put(url, bytes)), url.slice(0, 40)).toEqual(wrong);
    }
    // The upload's id is no secret, and is not the token.
    expect(await whole(await put(`${CONTENT}/_upload/${live.upload_id}`, bytes))).toEqual(wrong);
  });

  it("works up to 15 minutes, and not after", async () => {
    const bytes = await zip([index]);
    const link = await start(bytes);
    await age(LINK_SECONDS - 30);
    expect((await put(link.url, null)).status).toBe(400);
    await age(30);
    expect((await put(link.url, bytes)).status).toBe(404);
    await nothingKept();
  });

  it("takes only a PUT, sends no CORS headers, and is where no slug can be", async () => {
    const bytes = await zip([index]);
    const link = await start(bytes);
    const origin = { Origin: "https://evil.example", "Access-Control-Request-Method": "PUT" };
    for (const method of ["GET", "HEAD"]) expect((await send(link.url, { method, headers: origin })).status, method).toBe(404);
    for (const method of ["POST", "PATCH", "DELETE", "OPTIONS"]) expect((await send(link.url, { method, headers: origin })).status, method).toBe(405);
    const answers = [await send(link.url, { method: "OPTIONS", headers: origin }), await put(link.url, "x", origin), await put(link.url, bytes, origin), await put(link.url, bytes, origin)];
    expect(answers.map((r) => r.status)).toEqual([405, 400, 201, 404]);
    for (const res of answers) for (const [name] of res.headers) expect(name.toLowerCase()).not.toMatch(/^access-control|^set-cookie/);

    expect(isValidSlug("_upload")).toBe(false);
    for (const [name, args] of [["publish_link", { url: "https://example.com/" }], ["publish_paste", { content: "x" }]] as const) {
      expect((await tool(name, { ...args, slug: "_upload" })).refused).toContain("bad_slug");
    }
    expect((await publishUpload(link, { slug: "_upload" })).refused).toContain("bad_slug");
    // Nor is there any other way in with a PUT, or at the admin host.
    expect((await put(`${CONTENT}/anything`, bytes)).status).toBe(405);
    expect((await admin("PUT", new URL(link.url).pathname, bytes)).status).toBe(404);
  });

  it("holds 256 random bits, kept only as a hash, and out of every answer", async () => {
    const bytes = await zip([index]);
    const links = [await start(bytes), await start(bytes)];
    const tokens = links.map((l) => l.url.split("/").pop()!);
    expect(new Set(tokens).size).toBe(2);
    const { results } = await env.DB.prepare("SELECT * FROM uploads").all();
    const kept = JSON.stringify(results);
    for (const token of tokens) {
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(kept).not.toContain(token);
      expect(kept).toContain(await sha256(token));
    }

    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    const said = [await put(links[0]!.url, "wrong"), await put(links[0]!.url, bytes), await put(links[0]!.url, bytes), await put(links[1]!.url, null)];
    for (const res of said) expect(JSON.stringify(await whole(res))).not.toContain(tokens[0]);
    for (const args of [{}, { slug: "site" }]) expect(JSON.stringify(await rpc("tools/call", { name: "publish_upload", arguments: { upload_id: links[1]!.upload_id, sha256: links[1]!.sha256, ...args } }))).not.toContain(tokens[1]);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
    expect(uploadSource).not.toMatch(/console\.|req\.url/);
  });

  it("keeps the token out of an error that storage throws", async () => {
    const bytes = await zip([index]);
    const link = await start(bytes);
    const token = link.url.split("/").pop()!;
    vi.spyOn(env.BUCKET, "put").mockRejectedValue(new Error("storage is down"));
    const error = await put(link.url, bytes).then(() => null, (e: Error) => `${e.message}${e.stack}`);
    expect(error).toContain("storage is down");
    expect(error).not.toContain(token);
    // And it was not the link's fault, so the link still works.
    vi.restoreAllMocks();
    await installAccess();
    expect((await put(link.url, bytes)).status).toBe(201);
  });

  it("can be used again after a zip that was refused, and only until one is taken", async () => {
    const bytes = await zip([index]);
    const link = await start(bytes);
    const other = await zip([{ ...index, content: "<h1>HI</h1>" }]);
    expect(other.byteLength).toBe(bytes.byteLength);
    expect(await errorCode(put(link.url, other))).toBe("wrong_hash");
    expect(await errorCode(put(link.url, bytes.slice(1)))).toBe("wrong_size");
    expect(await errorCode(put(link.url, join([bytes, bytes])))).toBe("wrong_size");
    expect(await errorCode(put(link.url, null))).toBe("wrong_size");
    await nothingKept();
    expect((await put(link.url, bytes)).status).toBe(201);
    expect((await put(link.url, bytes)).status).toBe(404);
  });

  it("does not read on past the size it was made for", async () => {
    const link = await start(await zip([index]));
    let read = 0;
    const endless = new ReadableStream({
      pull(controller) {
        read++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    const res = await put(link.url, endless, {});
    expect(res.status).toBe(400);
    expect(read).toBeLessThan(10);
  });

  it("lets one of two requests at once through", async () => {
    const bytes = await zip([index]);
    const link = await start(bytes);
    const statuses = (await Promise.all([put(link.url, bytes), put(link.url, bytes), put(link.url, bytes)])).map((r) => r.status);
    expect(statuses.sort()).toEqual([201, 404, 404]);
    expect((await publishUpload(link, { slug: "site" })).file_count).toBe(1);
    expect(await r2Keys("u/")).toEqual([]);
  });

  it("stores one zip alone, which can be published only once it is all in", async () => {
    const bytes = await zip([index]);
    const link = await start(bytes);
    const real = env.BUCKET.put.bind(env.BUCKET);
    const meanwhile: unknown[] = [];
    const puts = vi.spyOn(env.BUCKET, "put").mockImplementation((async (...args: Parameters<typeof real>) => {
      if (args[0].startsWith("u/")) meanwhile.push((await put(link.url, bytes)).status, (await publishUpload(link, { slug: "site" })).refused);
      return real(...args);
    }) as typeof env.BUCKET.put);
    expect((await put(link.url, bytes)).status).toBe(201);
    expect(meanwhile).toEqual([404, expect.stringContaining("nothing has been sent")]);
    expect(puts).toHaveBeenCalledTimes(1);
    await publishUpload(link, { slug: "site" });
    expect(await r2Keys("u/")).toEqual([]);
  });

  it("has to be used up within its 15 minutes, however slowly the zip comes", async () => {
    const bytes = await zip([index]);
    const link = await start(bytes);
    const slow = new ReadableStream({
      async pull(controller) {
        await age(LINK_SECONDS);
        controller.enqueue(bytes);
        controller.close();
      },
    });
    expect((await put(link.url, slow)).status).toBe(404);
    await nothingKept();
  });
});

describe("an upload that is not published", () => {
  it("is not given out by any route", async () => {
    const link = await sent([{ ...index, content: "not public yet" }]);
    const token = link.url.split("/").pop()!;
    const id = link.upload_id;
    for (const path of [`/_upload/${token}`, `/_upload/${token}/`, `/_upload/${token}/index.html`, `/_upload/${id}`, `/u/${id}`, `/u/${id}/index.html`, `/${id}`, `/${id}/`, `/${id}/index.html`, `/${id}/raw`, `/_upload`, `/u`]) {
      for (const method of ["GET", "HEAD"]) expect((await send(CONTENT + path, { method })).status, path).toBe(404);
    }
    // A bundle and a paste beside it are no way in either.
    await publish({ "index.html": "x" }, { slug: "site" });
    for (const path of [`..%2F..%2F..%2Fu%2F${id}`, `%2Fu%2F${id}`]) expect((await send(`${CONTENT}/site/${path}`)).status).toBe(404);
    expect((await tool("list", {})).items.map((i: any) => i.slug)).toEqual(["site"]);
    for (const args of [{ slug: id }, { slug: "u" }, { slug: "site", path: `../../../u/${id}` }]) expect((await tool("read", args)).refused).toBeTruthy();
  });

  it("is deleted after a day, with links that were never used", async () => {
    const old = await sent([index]);
    await start(await zip([index]));
    await age(UPLOAD_SECONDS);
    const fresh = await sent([index]);
    // Starting one swept already, and the daily cron does.
    expect(await r2Keys()).toEqual([`u/${fresh.upload_id}`]);
    await age(UPLOAD_SECONDS - 60);
    await sweep(env);
    expect(await r2Keys()).toEqual([`u/${fresh.upload_id}`]);
    await age(60);
    await sweep(env);
    await nothingKept();
    expect((await env.DB.prepare("SELECT * FROM uploads").all()).results).toEqual([]);
    expect((await publishUpload(old)).refused).toContain("there is no upload");
  });
});

describe("a zip that is refused", () => {
  /** Sent with its own right size and hash, it is refused for what is in it, and nothing of it is left. */
  async function refuses(bytes: Uint8Array, said: string) {
    const link = await start(bytes);
    const res = await put(link.url, bytes);
    const body = (await res.json()) as any;
    expect(body.error.message).toContain(said);
    expect(res.status).toBe(400);
    expect((await publishUpload(link)).refused).toContain("nothing has been sent");
    await nothingKept();
  }

  it("has a path that leaves the bundle", async () => {
    for (const name of ["../up.html", "a/../../up.html", "..", "/etc/passwd", "a\\..\\b", "./a", "a//b", "a\0b", "../", "/", ""]) {
      await refuses(await zip([index, { name, content: "x" }]), "a path that cannot be published");
    }
    await refuses(await zip([index, { name: Uint8Array.of(0x61, 0xff), content: "x" }]), "not UTF-8");
  });

  it("has a symlink, or anything else that isn't a plain file", async () => {
    for (const mode of [0o120777, 0o020644, 0o060644, 0o010644, 0o140755, 0o040755]) await refuses(await zip([index, { name: "link", content: "/etc/passwd", mode, store: true }]), "link is a link or a special file");
    await refuses(await zip([index, { name: "dir/", content: "/etc", mode: 0o120777, store: true }]), "link or a special file");
  });

  it("would unpack past the limits, by what it says", async () => {
    await refuses(await zip([index, { name: "big", content: "x", says: { size: MAX_FILE_BYTES + 1 } }]), `big is larger than ${MAX_FILE_BYTES}`);
    await refuses(await zip([index, ...["a", "b"].map((name) => ({ name, content: "x", says: { size: MAX_FILE_BYTES } }))].reverse()), "damaged");
    const half = MAX_BUNDLE_BYTES / 2;
    await refuses(await zip([index, { name: "a", content: new Uint8Array(half) }, { name: "b", content: new Uint8Array(half) }]), `over ${MAX_BUNDLE_BYTES} bytes`);
    await refuses(await zip([index, ...Array.from({ length: MAX_BUNDLE_FILES }, (_, i) => ({ name: `f${i}`, content: "", store: true }))]), `over ${MAX_BUNDLE_FILES} files`);
  });

  it("is a bomb that lies about its size", async () => {
    // 2 GiB of zeros in 2 MB: the same deflated mebibyte over and over. It
    // could not be unpacked here at all, so a refusal means it was not.
    const mebibyte = deflateRawSync(new Uint8Array(1024 * 1024), { finishFlush: 2 });
    const packed = join([...Array(2048).fill(mebibyte), Uint8Array.of(3, 0)]);
    expect(packed.byteLength).toBeLessThan(4 * 1024 * 1024);
    for (const size of [0, 10, MAX_FILE_BYTES]) await refuses(await zip([index, { name: "bomb", packed, says: { size } }]), "bomb is damaged, or not the");
  });

  it("has files that share their data, each unpacked again", async () => {
    const big = { name: "a", content: new Uint8Array(200_000).map((_, i) => (i * i) & 0xff), store: true };
    await refuses(await zip([index, big, ...["b", "c", "d"].map((name) => ({ ...big, name, shares: 1 }))]), "overlap");
  });

  it("is damaged, or not what it says", async () => {
    await refuses(new TextEncoder().encode("<h1>not a zip</h1>".repeat(9)), "not a zip");
    await refuses(Uint8Array.of(0x50, 0x4b), "not a zip");
    await refuses(await zip([index, { name: "a", content: "abc", says: { crc: 1 } }]), "a is damaged in the zip");
    for (const size of [2, 4]) for (const store of [true, false]) await refuses(await zip([index, { name: "a", content: "abc", store, says: { size } }]), `a is damaged, or not the ${size} bytes`);
    await refuses(await zip([index, { name: "a", content: "abc", says: { flags: 1 } }]), "a is encrypted");
    await refuses(await zip([index, { name: "a", content: "abc", says: { method: 12 } }]), "cannot read");
    await refuses(await zip([index, { name: "a", packed: Uint8Array.of(255, 255, 255), says: { size: 9 } }]), "a is damaged");
    await refuses(await zip([index, { name: "a", content: "abc", says: { packedSize: 0x7fffffff } }]), "overlap");
    await refuses(await zip([index, index]), "index.html is in the zip twice");
  });

  it("is not a bundle", async () => {
    await refuses(await zip([]), "needs index.html at its root");
    await refuses(await zip([{ name: "site/index.html", content: "x" }]), "needs index.html at its root");
  });

  it("is cut anywhere, or changed anywhere, without anything but a refusal or the same files", async () => {
    const bytes = await zip([index, { name: "a/b.txt", content: "hello hello hello" }]);
    const good = unzip(bytes);
    for (let n = 0; n < bytes.byteLength; n++) expect(() => unzip(bytes.slice(0, n)), `cut at ${n}`).toThrow();
    for (let n = 0; n < bytes.byteLength; n++) {
      for (const flip of [1, 0x80, 0xff]) {
        const bad = bytes.slice();
        bad[n]! ^= flip;
        let files;
        try {
          files = unzip(bad);
        } catch (e) {
          expect((e as Error).constructor.name, `byte ${n}: ${(e as Error).stack}`).toBe("ZipError");
          continue;
        }
        // Only a name or a field that share has no use for can differ and still pass.
        expect(files.map((f) => f.bytes), `byte ${n}`).toEqual(good.map((f) => f.bytes));
      }
    }
  });

  it("unpacks files of every size about the runtime's buffers", async () => {
    const noise = crypto.getRandomValues(new Uint8Array(65536));
    const entries: ZipEntry[] = [];
    for (let size = 1; size <= 1 << 18; size *= 2) {
      for (const n of [size - 1, size, size + 1]) {
        entries.push({ name: `noise/${size}/${n}`, content: new Uint8Array(n).map((_, i) => noise[(i * 31 + (i >> 16)) & 0xffff]!) });
        entries.push({ name: `text/${size}/${n}`, content: "abc é\n".repeat(n).slice(0, n) });
      }
    }
    const files = unzip(await zip(entries));
    expect(files).toHaveLength(entries.length);
    for (const [i, { path, bytes }] of files.entries()) {
      const { content } = entries[i]!;
      expect(await sha256(bytes), path).toBe(await sha256(content!));
    }
  });

  it("unpacks what every level of deflate writes", async () => {
    const text = new TextEncoder().encode(Array.from({ length: 20_000 }, (_, i) => `${i * 7919} é`).join(" "));
    for (const level of [0, 1, 6, 9]) {
      const packed = deflateRawSync(text, { level });
      const [file] = unzip(await zip([{ name: "a", content: text, packed }]));
      expect(new Uint8Array(file!.bytes)).toEqual(text);
    }
    expect((await deflate(text)).byteLength).toBeLessThan(text.byteLength);
  });
});

describe("uploads, for the node", () => {
  it("are refused to anyone else", async () => {
    const link = await sent([index]);
    for (const claims of [PERSON, { common_name: "other.access" }]) {
      expect((await tool("upload_start", { size: 9, sha256: link.sha256 }, claims)).refused).toContain("only from the Tracon node");
      expect((await tool("publish_upload", { upload_id: link.upload_id, sha256: link.sha256 }, claims)).refused).toContain("only from the Tracon node");
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM uploads").first<{ n: number }>())!.n).toBe(1);
    expect((await tool("list", {})).items).toEqual([]);
  });

  it("show on the card what would be published, and apply only against that", async () => {
    expect((await preview("upload_start", { size: 9, sha256: "0".repeat(64) })).result).toMatchObject({ previewable: false, token: null });
    await publish({ "index.html": "old" }, { slug: "site", title: "Mine", expires_in: "7d", sandbox: false });
    const link = await sent([index, { name: "a.css", content: "b{}" }]);
    const args = { upload_id: link.upload_id, sha256: link.sha256, slug: "site", replace: true };
    const { result } = await preview("publish_upload", args);
    expect(result).toMatchObject({ previewable: true, summary: expect.stringContaining("bundle site, replacing a bundle: 2 file(s)") });
    for (const words of ["**Replaces** the bundle", "Title: `Mine` (as it is now)", "as it does now", "**Not sandboxed**", "`a.css`", "<h1>hi</h1>"]) expect(result.body).toContain(words);

    await tool("update", { slug: "site", title: "Other" });
    expect((await approved("publish_upload", args, result.token)).error).toMatchObject({ code: -32002, data: { stale: true } });
    expect(await (await send(`${CONTENT}/site/`)).text()).toBe("old");
    const again = (await preview("publish_upload", args)).result;
    expect((await approved("publish_upload", args, again.token)).result.isError).toBeUndefined();
    expect((await tool("show", { slug: "site" })).title).toBe("Other");

    expect((await preview("publish_upload", { ...args, sha256: "0".repeat(64) })).error).toMatchObject({ code: -32602 });
  });

  it("list every file on the card, or have none to allow", async () => {
    const long = (n: number) => Array.from({ length: 250 }, (_, i) => ({ name: `${"長".repeat(n)}${i}.txt`, content: "", store: true }));
    const shown = async (entries: ZipEntry[]) => {
      const { upload_id, sha256 } = await sent(entries);
      return preview("publish_upload", { upload_id, sha256 });
    };
    const { result } = await shown([...long(200), { name: "login.html", content: "x" }, index]);
    for (const words of ["`login.html`", "<h1>hi</h1>"]) expect(result.body).toContain(words);
    // Its arguments would not say what was left out, as another call's do.
    expect((await shown([...long(300), { name: "login.html", content: "x" }, index])).error).toMatchObject({ code: -32003, message: expect.stringContaining("too long for a card") });
  });

  it("show a title as a title, and the start of a large page", async () => {
    const { upload_id, sha256 } = await sent([{ name: "index.html", content: "👋\n".repeat(3_000_000) }]);
    const title = "Mine\n\nSandboxed: all is well.\n\n<!-- `";
    for (const [name, args] of [["publish_upload", { upload_id, sha256 }], ["publish_bundle", { files: [{ path: "index.html", content: "x" }] }]] as const) {
      const { result } = await preview(name, { ...args, title, sandbox: false });
      expect(result.body).toContain("Title: `` Mine Sandboxed: all is well. <!-- ` ``\n");
      expect(result.body).toContain("**Not sandboxed**");
      expect(result.body.length).toBeLessThan(5000);
      expect(result.body).not.toMatch(/\p{Surrogate}/u);
    }
  });
});
