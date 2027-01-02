import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_MCP_BYTES, MAX_READ_BYTES } from "../src/shared/limits";
import { accessToken, admin, ADMIN, commit, CONTENT, draft, ok, publish, r2Keys, send, upload } from "./helpers";

const TRACON = { common_name: env.TRACON_CLIENT_ID };
const PERSON = { email: "me@example.com" };

interface Rpc {
  result?: any;
  error?: { code: number; message: string };
}

async function post(body: unknown, claims: Record<string, unknown> = TRACON, headers: Record<string, string> = {}): Promise<Response> {
  return send(`${ADMIN}/mcp`, {
    method: "POST",
    headers: {
      "Cf-Access-Jwt-Assertion": await accessToken({ claims }),
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const rpc = async (method: string, params?: unknown, claims?: Record<string, unknown>): Promise<Rpc> =>
  (await post({ jsonrpc: "2.0", id: 1, method, params }, claims)).json();

/** A tool call's answer: what the text parses to, or the text of an error. */
async function tool(name: string, args: Record<string, unknown>, claims?: Record<string, unknown>): Promise<any> {
  const { result, error } = await rpc("tools/call", { name, arguments: args }, claims);
  if (error) throw new Error(error.message);
  const text = result.content[0].text as string;
  return result.isError ? { refused: text } : JSON.parse(text);
}

describe("the MCP endpoint", () => {
  it("is behind Access, and is not on the content host", async () => {
    const init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) };
    expect((await send(`${ADMIN}/mcp`, init)).status).toBe(401);
    expect((await send(`${CONTENT}/mcp`, init)).status).toBe(405);
    expect((await send(`${CONTENT}/mcp`)).status).toBe(404);
  });

  it("refuses what a page on another origin could send", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post(list, TRACON, { "Sec-Fetch-Site": "same-site" })).status).toBe(403);
    expect((await post(list, TRACON, { Origin: CONTENT })).status).toBe(403);
    expect((await post(list, TRACON, { "Content-Type": "text/plain" })).status).toBe(415);
  });

  it("shakes hands without a session, and has no event stream", async () => {
    const res = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {} } });
    expect(res.headers.get("Mcp-Session-Id")).toBeNull();
    expect(((await res.json()) as Rpc).result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "share" } });
    expect((await rpc("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion).toBe("2025-11-25");
    expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    expect((await rpc("ping")).result).toEqual({});
    const get = await admin("GET", "/mcp");
    expect(get.status).toBe(405);
    expect(get.headers.get("Allow")).toBe("POST");
  });

  it("answers bad messages as JSON-RPC does", async () => {
    expect((await post("{")).status).toBe(400);
    expect((await post([{ jsonrpc: "2.0", id: 1, method: "ping" }])).status).toBe(400);
    expect((await post({ jsonrpc: "2.0", id: 1, method: "ping" }, TRACON, { "MCP-Protocol-Version": "1999-01-01" })).status).toBe(400);
    expect((await rpc("resources/list")).error?.code).toBe(-32601);
    expect((await rpc("tools/call", { name: "nope" })).error?.code).toBe(-32602);
    expect((await post(" ".repeat(MAX_MCP_BYTES + 1))).status).toBe(413);
  });

  it("lists the tools, and none reads a file from a machine's disk", async () => {
    const { tools } = (await rpc("tools/list")).result;
    expect(tools.map((t: { name: string }) => t.name)).toEqual(["list", "show", "read", "publish_bundle", "publish_paste", "publish_link", "update", "delete"]);
    const said = JSON.stringify(tools);
    expect(said).not.toContain("source_path");
    expect(said).not.toContain("source_dir");
    expect(said).not.toContain("node's host");
    expect(said).not.toContain("pending");
    for (const t of tools) expect(t.annotations.readOnlyHint, t.name).toBe(["list", "show", "read"].includes(t.name));
  });
});

describe("a write from the Tracon node", () => {
  it("runs at once, for every kind", async () => {
    const paste = await tool("publish_paste", { content: "# hi", content_type: "text/markdown", slug: "note" });
    expect(paste.url).toBe(`${CONTENT}/note`);
    expect(await (await send(`${CONTENT}/note/raw`)).text()).toBe("# hi");

    await tool("publish_link", { url: "https://example.com/", slug: "ex" });
    expect((await send(`${CONTENT}/ex`)).headers.get("Location")).toBe("https://example.com/");

    const site = await tool("publish_bundle", {
      slug: "site",
      files: [
        { path: "index.html", content: "<h1>é</h1>" },
        { path: "img/dot.png", content: btoa("\x89PNG"), encoding: "base64" },
      ],
    });
    expect(site).toMatchObject({ kind: "bundle", file_count: 2, sandbox: true });
    expect(await (await send(`${CONTENT}/site/`)).text()).toBe("<h1>é</h1>");

    expect((await tool("update", { slug: "ex", title: "Example" })).title).toBe("Example");
    expect(await tool("delete", { slug: "ex" })).toEqual({ deleted: "ex" });
    expect((await send(`${CONTENT}/ex`)).status).toBe(404);
    expect((await tool("list", {})).items.map((i: { slug: string }) => i.slug).sort()).toEqual(["note", "site"]);
  });

  it("is refused as the API refuses it", async () => {
    await tool("publish_link", { url: "https://example.com/", slug: "ex" });
    expect((await tool("publish_link", { url: "https://example.org/", slug: "ex" })).refused).toContain("already exists");
    expect((await tool("publish_link", { url: "javascript:alert(1)" })).refused).toContain("only http");
    expect((await tool("publish_paste", { source_path: "/etc/passwd" })).refused).toContain("content must be a string");
    expect((await tool("publish_bundle", { source_dir: "/etc" })).refused).toContain("files must list");
    expect((await tool("show", { slug: "none" })).refused).toContain("not_found");
  });

  it("is refused for a bundle that could not be served as sent", async () => {
    const index = { path: "index.html", content: "<h1>hi</h1>" };
    const refused = async (files: unknown) => (await tool("publish_bundle", { slug: "site", files })).refused;
    expect(await refused([])).toContain("must list");
    expect(await refused([{ path: "a.css", content: "" }])).toContain("index.html at its root");
    expect(await refused([index, index])).toContain("listed twice");
    expect(await refused([index, { path: "../up", content: "" }])).toContain("cannot be published");
    expect(await refused([index, { path: "a.png", content: "%", encoding: "base64" }])).toContain("not base64");
    expect(await refused([index, { path: "a.txt", source_path: "/etc/passwd" }])).toContain("content must be a string");
    expect((await tool("list", {})).items).toEqual([]);
  });
});

describe("reading an item back", () => {
  /** A file's whole content, as `publish_bundle` or `publish_paste` takes it, however many parts it came in. */
  async function whole(args: Record<string, unknown>): Promise<{ content: string; encoding: string; parts: number }> {
    let content = "";
    let encoding: string | undefined;
    let offset: number | undefined;
    let parts = 0;
    do {
      const part = await tool("read", { ...args, ...(offset === undefined ? {} : { offset }) });
      if (part.refused) throw new Error(part.refused);
      expect(encoding ?? part.encoding).toBe(part.encoding);
      encoding = part.encoding as string;
      content += part.content;
      offset = part.next_offset;
      parts++;
    } while (offset !== undefined);
    return { content, encoding: encoding!, parts };
  }

  const bytesAt = async (key: string) => new Uint8Array(await (await env.BUCKET.get(key))!.arrayBuffer());

  /** Every stored file of a bundle, by its path. */
  async function stored(slug: string): Promise<Map<string, Uint8Array>> {
    const files = new Map<string, Uint8Array>();
    for (const key of await r2Keys(`b/${slug}/`)) files.set(key.split("/").slice(3).join("/"), await bytesAt(key));
    return files;
  }

  // Every byte there is, over and over: no part of it is UTF-8.
  const noise = (length: number) => Uint8Array.from({ length }, (_, i) => (i * 7 + (i >> 8)) & 0xff);

  it("lists a bundle's files", async () => {
    await publish({ "index.html": "<h1>é</h1>", "css/app.css": "b{}", LICENSE: "MIT" }, { slug: "site" });
    const out = await tool("read", { slug: "site" });
    expect(out).toMatchObject({ slug: "site", kind: "bundle" });
    expect(out.files).toEqual([
      { path: "LICENSE", size: 3, content_type: "application/octet-stream" },
      { path: "css/app.css", size: 3, content_type: "text/css; charset=utf-8" },
      { path: "index.html", size: 11, content_type: "text/html; charset=utf-8" },
    ]);
  });

  it("gives back files that publish as the same bundle, byte for byte", async () => {
    const files: Record<string, string | Uint8Array> = {
      "index.html": "\uFEFF<h1>é 👋</h1>\r\n\t`\"\\\n",
      "empty.txt": "",
      "img/dot.png": Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255),
      "fonts/a b.woff2": noise(MAX_READ_BYTES * 2 + 1),
      "latin1.html": Uint8Array.of(0x3c, 0x70, 0x3e, 0xe9),
      "nul.bin": Uint8Array.of(0x61, 0, 0x62),
      // Three bytes a character behind one of one, so that a part ends inside one.
      "long.js": "/" + "€".repeat(MAX_READ_BYTES),
    };
    const d = await draft({ slug: "one" });
    for (const [path, content] of Object.entries(files)) await ok(upload(d, encodeURI(path), content));
    await ok(commit(d));

    const again = [];
    for (const { path } of (await tool("read", { slug: "one" })).files) {
      const { content, encoding, parts } = await whole({ slug: "one", path });
      expect(encoding, path).toBe(["index.html", "empty.txt", "long.js"].includes(path) ? "utf8" : "base64");
      if (["fonts/a b.woff2", "long.js"].includes(path)) expect(parts, path).toBeGreaterThan(2);
      else expect(parts, path).toBe(1);
      again.push({ path, content, encoding });
    }
    expect(await tool("publish_bundle", { slug: "two", files: again })).toMatchObject({ kind: "bundle", file_count: 7 });

    const one = await stored("one");
    expect([...one.keys()].sort()).toEqual(Object.keys(files).sort());
    expect(await stored("two")).toEqual(one);
  });

  it("gives a file in parts, each saying where it stands", async () => {
    await publish({ "index.html": "x".repeat(MAX_READ_BYTES + 5) }, { slug: "long" });
    const first = await tool("read", { slug: "long", path: "index.html" });
    expect(first).toMatchObject({ path: "index.html", size: MAX_READ_BYTES + 5, content_type: "text/html; charset=utf-8", encoding: "utf8", offset: 0, next_offset: MAX_READ_BYTES });
    const last = await tool("read", { slug: "long", path: "index.html", offset: first.next_offset });
    expect(last).toMatchObject({ offset: MAX_READ_BYTES, content: "xxxxx" });
    expect(last).not.toHaveProperty("next_offset");

    // Replaced between two parts, which the reader can tell.
    expect(last.revision).toBe(first.revision);
    await publish({ "index.html": "y".repeat(MAX_READ_BYTES + 5) }, { slug: "long", replace: true });
    expect((await tool("read", { slug: "long", path: "index.html", offset: first.next_offset })).revision).not.toBe(first.revision);
  });

  it("refuses an offset no part starts at", async () => {
    await publish({ "index.html": "é" }, { slug: "site" });
    const refused = async (offset: unknown) => (await tool("read", { slug: "site", path: "index.html", offset })).refused;
    for (const offset of [-1, 1.5, "0"]) expect(await refused(offset)).toContain("offset must be a whole number");
    expect(await refused(1)).toContain("inside a character");
    expect(await refused(2)).toContain("past the end");
    expect((await tool("read", { slug: "site", offset: 0 })).refused).toContain("give path");
  });

  it("gives a paste's source, in parts too, and a link's target", async () => {
    const source = "# hi\n<b>é</b>\n";
    await tool("publish_paste", { slug: "note", content: source, content_type: "text/markdown" });
    expect(await tool("read", { slug: "note" })).toMatchObject({ slug: "note", kind: "paste", content_type: "text/markdown", encoding: "utf8", content: source });

    const long = "é\n".repeat(MAX_READ_BYTES);
    await tool("publish_paste", { slug: "long", content: long });
    expect((await whole({ slug: "long" })).content).toBe(long);

    await tool("publish_link", { slug: "ex", url: "https://example.com/a?b=c" });
    expect(await tool("read", { slug: "ex" })).toEqual({ slug: "ex", kind: "link", target: "https://example.com/a?b=c" });
  });

  it("gives a paste as text, even one with a NUL in it", async () => {
    await tool("publish_paste", { slug: "nul", content: "a\0b" });
    expect(await tool("read", { slug: "nul" })).toMatchObject({ encoding: "utf8", content: "a\0b" });
  });

  it("says so when there is no such item or file", async () => {
    await publish({ "index.html": "x" }, { slug: "site" });
    await tool("publish_paste", { slug: "note", content: "x" });
    await tool("publish_link", { slug: "ex", url: "https://example.com/" });
    expect((await tool("read", { slug: "none" })).refused).toContain('not_found: no item "none"');
    expect((await tool("read", {})).refused).toContain("slug is required");
    expect((await tool("read", { slug: "site", path: "nope.css" })).refused).toContain("site has no file nope.css");
    for (const slug of ["note", "ex"]) expect((await tool("read", { slug, path: "index.html" })).refused).toContain("has no files");
  });

  it("cannot leave the bundle", async () => {
    const other = await publish({ "index.html": "other" }, { slug: "other" });
    const site = await publish({ "index.html": "x", "css/a.css": "" }, { slug: "site" });
    const unpublished = await draft({ slug: "site", replace: true });
    await ok(upload(unpublished, "secret.html", "not published yet"));
    for (const path of [
      "..",
      "../",
      `../../other/${other.version}/index.html`,
      `../${unpublished.version}/secret.html`,
      `css/../../${unpublished.version}/secret.html`,
      `..%2F${unpublished.version}%2Fsecret.html`,
      `..\\${unpublished.version}\\secret.html`,
      `/b/site/${site.version}/index.html`,
      "css/../index.html",
      "./index.html",
      "css/",
    ]) {
      const out = await tool("read", { slug: "site", path });
      expect(out.refused, path).toMatch(/cannot be a file's path|has no file/);
    }
    for (const slug of ["../other", `other/${other.version}`, "..", "site/"]) expect((await tool("read", { slug })).refused, slug).toContain("not_found");
    expect((await tool("read", { slug: "site" })).files.map((f: { path: string }) => f.path)).toEqual(["css/a.css", "index.html"]);
  });

  it("answers anyone past Access, at /mcp alone", async () => {
    await publish({ "index.html": "x" }, { slug: "site" });
    for (const claims of [PERSON, { common_name: "other.access" }]) {
      expect((await tool("read", { slug: "site", path: "index.html" }, claims)).content).toBe("x");
    }
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { slug: "site" } } }),
    };
    expect((await send(`${ADMIN}/mcp`, init)).status).toBe(401);
    expect((await send(`${CONTENT}/mcp`, init)).status).toBe(405);
    for (const path of ["/api/read", "/api/items/site/read", "/api/items/site/files"]) expect((await admin("GET", path)).status, path).toBe(404);
    expect((await rpc("tracon/preview", { name: "read", arguments: { slug: "site" } })).result).toMatchObject({ previewable: false, token: null });
  });
});

const REFUSAL = "only from the Tracon node";

describe("a write from anyone else", () => {
  const WRITES: [string, Record<string, unknown>][] = [
    ["publish_paste", { content: "hello", slug: "note" }],
    ["publish_link", { url: "https://example.com/", slug: "note" }],
    ["publish_bundle", { slug: "note", files: [{ path: "index.html", content: "x" }] }],
    ["update", { slug: "kept", title: "New" }],
    ["delete", { slug: "kept" }],
  ];

  it("is refused, changing nothing, while reads still answer", async () => {
    await tool("publish_link", { url: "https://example.com/", slug: "kept", title: "Old" });
    // A person's own MCP client is an agent too: nothing says the person saw the call.
    for (const claims of [PERSON, { common_name: "other.access" }]) {
      for (const [name, args] of WRITES) expect((await tool(name, args, claims)).refused, name).toContain(REFUSAL);
      expect((await tool("show", { slug: "kept" }, claims)).title).toBe("Old");
      expect((await tool("list", {}, claims)).items).toHaveLength(1);
    }
    expect((await send(`${CONTENT}/note`)).status).toBe(404);
  });

  it("is refused when no node is named", async () => {
    const { default: worker } = await import("../src/index");
    const req = new Request(`${ADMIN}/mcp`, {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": await accessToken({ claims: { common_name: "" } }), "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "publish_paste", arguments: { content: "x" } } }),
    });
    const body = (await (await worker.fetch(req, { ...env, TRACON_CLIENT_ID: "" })).json()) as Rpc;
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain(REFUSAL);
    expect((await tool("list", {})).items).toEqual([]);
  });

  it("has nowhere to wait: share keeps no queue of its own", async () => {
    expect((await admin("GET", "/api/pending")).status).toBe(404);
    expect((await admin("POST", "/api/pending/x/approve")).status).toBe(404);
    expect((await admin("DELETE", "/api/pending/x")).status).toBe(404);
  });
});

describe("a preview, for the node's card", () => {
  const preview = (name: string, args: Record<string, unknown>, claims?: Record<string, unknown>) => rpc("tracon/preview", { name, arguments: args }, claims);
  const approved = (name: string, args: Record<string, unknown>, token: string) =>
    rpc("tools/call", { name, arguments: args, _meta: { tracon: { preview_token: token } } });

  it("says what a write would do, and writes nothing", async () => {
    const { result } = await preview("publish_paste", { content: "# hi", slug: "pv" });
    expect(result).toMatchObject({ previewable: true, summary: expect.stringContaining("paste pv") });
    expect(result.body).toContain("# hi");
    expect(typeof result.token).toBe("string");
    expect((await send(`${CONTENT}/pv`)).status).toBe(404);
    expect((await preview("publish_link", { url: "https://example.com/" })).result.token).toBeNull();
  });

  it("answers for a read, which has nothing to show", async () => {
    expect((await preview("list", {})).result).toMatchObject({ previewable: false, token: null });
    expect((await preview("nope", {})).error?.code).toBe(-32602);
  });

  it("refuses what the write would refuse", async () => {
    await tool("publish_paste", { content: "a", slug: "pv-taken" });
    const { error } = await preview("publish_paste", { content: "b", slug: "pv-taken" });
    expect(error).toMatchObject({ code: -32003, message: expect.stringContaining("taken") });
    expect((await preview("delete", { slug: "pv-none" })).error?.code).toBe(-32003);
  });

  it("applies an approved write only against what the card showed", async () => {
    await tool("publish_paste", { content: "one", slug: "pv-move" });
    const shown = (await preview("update", { slug: "pv-move", title: "T" })).result;
    expect(shown.changes).toEqual([{ field: "title", kind: "text", before: null, after: "T", argument: "title" }]);
    await tool("publish_paste", { content: "another", slug: "pv-move", replace: true });
    const stale = await approved("update", { slug: "pv-move", title: "T" }, shown.token);
    expect(stale.error).toMatchObject({ code: -32002, data: { stale: true } });
    expect((await tool("show", { slug: "pv-move" })).title).toBeNull();
    const fresh = (await preview("update", { slug: "pv-move", title: "T" })).result;
    expect((await approved("update", { slug: "pv-move", title: "T" }, fresh.token)).result.isError).toBeUndefined();
    expect((await tool("show", { slug: "pv-move" })).title).toBe("T");
  });

  it("keeps what it shows within what a card takes", async () => {
    const { result } = await preview("publish_paste", { content: "é".repeat(400_000) });
    expect(new TextEncoder().encode(result.body).byteLength).toBeLessThan(256 * 1024);
  });
});
