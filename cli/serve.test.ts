import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callArgumentsSha256, canonical, pageArgumentsSha256, sha256Hex, signingBytes, Verifier } from "./contract";
import { handler, PLUGIN } from "./serve";
import { loadHostFiles } from "./sources";
import { type HostLoader, TOOLS } from "./tools";

// A node, as far as the plugin can tell: a key that signs contexts.
const TOKEN = "a-plugin-token";
const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const hex = (bytes: ArrayBuffer | Uint8Array) =>
  Array.from(new Uint8Array(bytes as ArrayBuffer), (b) => b.toString(16).padStart(2, "0")).join("");
const NODE_KEY = hex(await crypto.subtle.exportKey("raw", keys.publicKey));
const LENT = { share: { CF_ACCESS_CLIENT_ID: "id.access", CF_ACCESS_CLIENT_SECRET: "s3cret" } };

let n = 0;
async function signed(method: string, path: string, body: string | Uint8Array = "", change: Record<string, unknown> = {}) {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const now = Date.now();
  const ctx: Record<string, unknown> = {
    v: 1,
    plugin: PLUGIN,
    instance: await sha256Hex(TOKEN),
    tool: "tracon/ui",
    arguments_sha256: await pageArgumentsSha256(method, path, bytes),
    caller: { kind: "operator", session: null, harness: null },
    channel: "personal",
    approval_id: null,
    issued_ms: now,
    expires_ms: now + 30_000,
    nonce: (++n).toString(16).padStart(32, "0"),
    credentials: LENT,
    ...change,
  };
  ctx.signature = hex(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, signingBytes(ctx)));
  return btoa(canonical(ctx)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A plugin process and the admin host behind it, which records what it was asked. */
async function plugin(answer: (url: string, init: RequestInit) => Response = () => Response.json({ items: [] }), host?: HostLoader) {
  const asked: { url: string; init: RequestInit }[] = [];
  const handle = handler(
    await Verifier.fromToken(PLUGIN, TOKEN, NODE_KEY),
    {
      adminUrl: "https://admin.example",
      fetch: async (url, init = {}) => {
        asked.push({ url, init });
        return answer(url, init);
      },
    },
    host,
  );
  const page = async (method: string, path: string, body?: string, context?: string, headers: Record<string, string> = {}) =>
    handle(
      new Request(`http://localhost${path}`, {
        method,
        body,
        headers: { ...headers, ...(context === undefined ? {} : { "tracon-context": context }) },
      }),
    );
  return { asked, handle, page };
}

const rpc = (handle: (r: Request) => Promise<Response>, message: unknown) =>
  handle(new Request("http://localhost/", { method: "POST", body: JSON.stringify(message) }));

describe("the tool protocol", () => {
  test("answers initialize and ping, and lists its tools", async () => {
    const { handle } = await plugin();
    const init = (await (await rpc(handle, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.serverInfo.name).toBe("share");
    expect(await (await rpc(handle, { jsonrpc: "2.0", id: 2, method: "ping" })).json()).toMatchObject({ id: 2, result: {} });
    expect(await (await rpc(handle, { jsonrpc: "2.0", id: 3, method: "tools/list" })).json()).toMatchObject({ result: { tools: TOOLS } });
    expect((await rpc(handle, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const call = (await (await rpc(handle, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "x" } })).json()) as { error: { code: number } };
    expect(call.error.code).toBe(-32602);
    const other = (await (await rpc(handle, { jsonrpc: "2.0", id: 5, method: "resources/list" })).json()) as { error: { code: number } };
    expect(other.error.code).toBe(-32601);
  });
});

describe("a request from the page", () => {
  test("is passed to the admin host with the lent token, and the answer comes back", async () => {
    const { asked, page } = await plugin(() =>
      new Response('{"items":[]}', { status: 200, headers: { "Content-Type": "application/json", ETag: '"e"', "Set-Cookie": "x=1", "X-Extra": "y" } }),
    );
    const res = await page("GET", "/api/items?kind=link", undefined, await signed("GET", "/api/items?kind=link"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [] });
    expect(res.headers.get("etag")).toBe('"e"');
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-extra")).toBeNull();

    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe("https://admin.example/api/items?kind=link");
    const sent = asked[0]!.init.headers as Record<string, string>;
    expect(sent["CF-Access-Client-Id"]).toBe("id.access");
    expect(sent["CF-Access-Client-Secret"]).toBe("s3cret");
    expect(sent["X-Share-Client"]).toBe("tracon");
    expect(asked[0]!.init.redirect).toBe("manual");
    expect(asked[0]!.init.body).toBeUndefined();
  });

  test("carries a body and its content type, and passes an error through as it is", async () => {
    const { asked, page } = await plugin(() => Response.json({ error: { code: "slug_exists", message: "taken" } }, { status: 409 }));
    const body = '{"url":"https://example.com","slug":"ex"}';
    const res = await page("POST", "/api/links", body, await signed("POST", "/api/links", body), { "content-type": "application/json" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("slug_exists");
    expect(new TextDecoder().decode(asked[0]!.init.body as Uint8Array)).toBe(body);
    expect((asked[0]!.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });

  test("is refused, and the admin host never asked, unless the node signed exactly it", async () => {
    const { asked, page } = await plugin();
    const refusals: [string, Promise<Response>][] = [
      ["no context", page("GET", "/api/items")],
      ["not a context", page("GET", "/api/items", undefined, "bm90IGpzb24")],
      ["another path", page("GET", "/api/items/gh", undefined, await signed("GET", "/api/items"))],
      ["another method", page("DELETE", "/api/items/gh", undefined, await signed("GET", "/api/items/gh"))],
      ["another body", page("POST", "/api/links", '{"url":"https://evil.example"}', await signed("POST", "/api/links", '{"url":"https://example.com"}'))],
      ["a tool call's context", page("GET", "/api/items", undefined, await signed("GET", "/api/items", "", { tool: "items" }))],
      ["another plugin's", page("GET", "/api/items", undefined, await signed("GET", "/api/items", "", { plugin: "hora" }))],
      ["another start's", page("GET", "/api/items", undefined, await signed("GET", "/api/items", "", { instance: await sha256Hex("old") }))],
      ["an agent's", page("GET", "/api/items", undefined, await signed("GET", "/api/items", "", { caller: { kind: "agent", session: "s", harness: "claude" } }))],
      ["expired", page("GET", "/api/items", undefined, await signed("GET", "/api/items", "", { issued_ms: 1, expires_ms: 30_001 }))],
    ];
    for (const [name, pending] of refusals) {
      const res = await pending;
      expect(res.status, name).toBe(403);
      expect(((await res.json()) as { error: { code: string } }).error.code, name).toBe("bad_context");
    }
    const once = await signed("GET", "/api/items");
    expect((await page("GET", "/api/items", undefined, once)).status).toBe(200);
    expect((await page("GET", "/api/items", undefined, once)).status).toBe(403);
    expect(asked).toHaveLength(1);
  });

  test("says so when no credential was lent, or Access turns the token away", async () => {
    const none = await plugin();
    const res = await none.page("GET", "/api/items", undefined, await signed("GET", "/api/items", "", { credentials: {} }));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("no_credential");
    expect(none.asked).toHaveLength(0);

    const login = await plugin(() => new Response(null, { status: 302, headers: { Location: "https://team.cloudflareaccess.com/login" } }));
    const turned = await login.page("GET", "/api/items", undefined, await signed("GET", "/api/items"));
    expect(turned.status).toBe(502);
    expect(((await turned.json()) as { error: { code: string } }).error.code).toBe("access_denied");
    expect(turned.headers.get("location")).toBeNull();
  });

  test("goes to the admin host the binding names, when it names one", async () => {
    const { asked, page } = await plugin();
    const lent = { share: { ...LENT.share, SHARE_ADMIN_URL: "http://127.0.0.1:8787/ignored/path" } };
    expect((await page("GET", "/api/items", undefined, await signed("GET", "/api/items", "", { credentials: lent }))).status).toBe(200);
    expect(asked[0]!.url).toBe("http://127.0.0.1:8787/api/items");

    const bad = { share: { ...LENT.share, SHARE_ADMIN_URL: "not a url" } };
    expect((await page("GET", "/api/items", undefined, await signed("GET", "/api/items", "", { credentials: bad }))).status).toBe(503);
    expect(asked).toHaveLength(1);
  });

  test("answers only under /api/", async () => {
    const { asked, page } = await plugin();
    expect((await page("GET", "/index.html", undefined, await signed("GET", "/index.html"))).status).toBe(404);
    expect(asked).toHaveLength(0);
  });
});

/** A caller context for a tool call or preview, as a node signs it for an agent. */
async function toolContext(tool: string, args: unknown, change: Record<string, unknown> = {}) {
  const now = Date.now();
  const ctx: Record<string, unknown> = {
    v: 1,
    plugin: PLUGIN,
    instance: await sha256Hex(TOKEN),
    tool,
    arguments_sha256: await callArgumentsSha256(args),
    caller: { kind: "agent", session: "01a1e94d", harness: "claude" },
    channel: "personal",
    approval_id: null,
    issued_ms: now,
    expires_ms: now + 30_000,
    nonce: (++n).toString(16).padStart(32, "0"),
    credentials: LENT,
    ...change,
  };
  ctx.signature = hex(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, signingBytes(ctx)));
  return ctx;
}

const ITEM = {
  slug: "report",
  kind: "bundle",
  url: "https://go.example/report",
  title: "Q4",
  target: null,
  version: "v1",
  content_type: null,
  sandbox: true,
  size: 10,
  file_count: 1,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  expires_at: null,
  expired: false,
};

/** An admin host with `existing` published, answering as the Worker does. */
function admin(existing: Record<string, unknown> | null) {
  return (url: string, init: RequestInit): Response => {
    const { pathname } = new URL(url);
    const method = init.method ?? "GET";
    if (method === "GET" && pathname.startsWith("/api/items/")) {
      return existing ? Response.json(existing) : Response.json({ error: { code: "not_found", message: "no such item" } }, { status: 404 });
    }
    if (method === "GET" && pathname === "/api/items") return Response.json({ items: existing ? [existing] : [] });
    if (method === "POST" && pathname === "/api/bundles") return Response.json({ slug: "report", version: "v2", upload_url: "", commit_url: "" }, { status: 201 });
    if (method === "PUT") return new Response(null, { status: 204 });
    if (method === "POST" && pathname.endsWith("/commit")) return Response.json({ ...ITEM, version: "v2" }, { status: 201 });
    if (method === "POST" && pathname === "/api/pastes") return Response.json({ ...ITEM, kind: "paste", content_type: "text/markdown" }, { status: 201 });
    if (method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 });
  };
}

async function tool(handle: (r: Request) => Promise<Response>, method: string, name: string, args: unknown, change: Record<string, unknown> = {}) {
  const message = { jsonrpc: "2.0", id: 1, method, params: { name, arguments: args, _meta: { tracon: await toolContext(name, args, change) } } };
  return (await (await rpc(handle, message)).json()) as {
    result?: { content?: { text: string }[]; isError?: boolean; previewable?: boolean; summary?: string; body?: string; token?: string | null };
    error?: { code: number; message: string; data?: unknown };
  };
}

const BUNDLE = {
  slug: "report",
  title: "Q4",
  files: [
    { path: "index.html", content: "<h1>Q4</h1>" },
    { path: "img/dot.png", content: btoa("\x89PNG"), encoding: "base64" },
  ],
};

describe("an agent's tool call", () => {
  test("reads at once, with the token lent to the call", async () => {
    const { asked, handle } = await plugin(admin(ITEM));
    const out = await tool(handle, "tools/call", "list", { kind: "bundle", limit: 5 });
    expect(out.result?.isError).toBeUndefined();
    expect(JSON.parse(out.result!.content![0]!.text).items[0].url).toBe("https://go.example/report");
    expect(asked[0]!.url).toBe("https://admin.example/api/items?kind=bundle&limit=5");
    expect((asked[0]!.init.headers as Record<string, string>)["CF-Access-Client-Id"]).toBe("id.access");
  });

  test("is refused for a write the operator has not approved, and nothing is sent", async () => {
    const { asked, handle } = await plugin(admin(null));
    for (const [name, args] of [["publish_bundle", BUNDLE], ["delete", { slug: "report" }]] as const) {
      const out = await tool(handle, "tools/call", name, args);
      expect(out.error?.code, name).toBe(-32001);
    }
    expect(asked).toHaveLength(0);
  });

  test("previews a bundle as what goes public, reading only", async () => {
    const { asked, handle } = await plugin(admin(null));
    const out = await tool(handle, "tracon/preview", "publish_bundle", BUNDLE);
    expect(out.result?.previewable).toBe(true);
    expect(out.result?.summary).toBe("publish bundle report: 2 file(s), 15 B");
    expect(out.result?.body).toContain("Anyone with the link");
    expect(out.result?.body).toContain("`img/dot.png`");
    expect(out.result?.token).toBe(canonical({ absent: true, slug: "report" }));
    expect(asked.map((a) => a.init.method ?? "GET")).toEqual(["GET"]);
  });

  test("refuses on the card a slug that is taken, unless it replaces", async () => {
    const { handle } = await plugin(admin(ITEM));
    const taken = await tool(handle, "tracon/preview", "publish_bundle", BUNDLE);
    expect(taken.error?.code).toBe(-32003);
    expect(taken.error?.message).toContain("replace");
    const replacing = await tool(handle, "tracon/preview", "publish_bundle", { ...BUNDLE, replace: true });
    expect(replacing.result?.body).toContain("**Replaces** the bundle at https://go.example/report");
  });

  test("publishes an approved bundle against the preview it showed", async () => {
    const { asked, handle } = await plugin(admin(null));
    const token = canonical({ absent: true, slug: "report" });
    const out = await tool(handle, "tools/call", "publish_bundle", BUNDLE, { approval_id: "ap1", preview_token: token });
    expect(out.result?.isError).toBeUndefined();
    expect(JSON.parse(out.result!.content![0]!.text).url).toBe("https://go.example/report");
    const sent = asked.map((a) => `${a.init.method ?? "GET"} ${new URL(a.url).pathname}`);
    expect(sent[0]).toBe("GET /api/items/report");
    expect(sent[1]).toBe("POST /api/bundles");
    expect(sent.slice(2, 4).sort()).toEqual(["PUT /api/bundles/report/v2/files/img/dot.png", "PUT /api/bundles/report/v2/files/index.html"]);
    expect(sent[4]).toBe("POST /api/bundles/report/v2/commit");
    const png = asked.find((a) => a.url.endsWith("dot.png"))!.init.body as Uint8Array;
    expect([...png]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test("writes nothing, and says stale, when the item moved after the card", async () => {
    const { asked, handle } = await plugin(admin({ ...ITEM, updated_at: "2026-12-04T00:00:00Z" }));
    const shownToken = canonical({ slug: "report", updated_at: ITEM.updated_at, version: "v1" });
    const out = await tool(handle, "tools/call", "delete", { slug: "report" }, { approval_id: "ap1", preview_token: shownToken });
    expect(out.error?.code).toBe(-32002);
    expect(out.error?.data).toEqual({ stale: true });
    expect(asked.map((a) => a.init.method ?? "GET")).toEqual(["GET"]);
  });

  test("previews an update as the fields it changes", async () => {
    const { handle } = await plugin(admin(ITEM));
    const out = await tool(handle, "tracon/preview", "update", { slug: "report", title: "Q4", expires: "never" });
    expect(out.error?.code).toBe(-32003);
    expect(out.error?.message).toContain("changes nothing");
    const real = await tool(handle, "tracon/preview", "update", { slug: "report", title: "Q4 final", sandbox: false });
    expect(real.result?.body).toContain("title: Q4 → Q4 final");
    expect(real.result?.body).toContain("**Not sandboxed**");
  });

  test("answers as an error result when no credential was lent or the arguments are wrong", async () => {
    const { asked, handle } = await plugin(admin(ITEM));
    const none = await tool(handle, "tools/call", "show", { slug: "report" }, { credentials: {} });
    expect(none.result?.isError).toBe(true);
    expect(none.result?.content?.[0]?.text).toContain("No share credential was lent");
    const bad = await tool(handle, "tools/call", "publish_paste", { content: 5 }, { approval_id: "ap1" });
    expect(bad.result?.isError).toBe(true);
    expect(bad.result?.content?.[0]?.text).toBe("content must be a string");
    expect(asked).toHaveLength(0);
  });
});

// The node's host, as far as share can see it: a channel data directory whose
// plugin.toml lists one publish root, a site under the root, and a file outside.
const host = realpathSync(mkdtempSync(join(tmpdir(), "share-serve-")));
afterAll(() => rmSync(host, { recursive: true, force: true }));
const DATA = join(host, "data");
const ROOT = join(host, "root");
const SITE = join(ROOT, "mockup");
mkdirSync(DATA);
mkdirSync(join(SITE, "fonts"), { recursive: true });
writeFileSync(join(DATA, "plugin.toml"), `publish_roots = ["${ROOT}"]\n`);
writeFileSync(join(SITE, "index.html"), "<h1>Mockup</h1>");
writeFileSync(join(SITE, "fonts", "a.woff2"), new Uint8Array([0, 1, 2, 255]));
writeFileSync(join(ROOT, "notes.md"), "# Notes\n");
writeFileSync(join(host, "secret.txt"), "outside");
const onHost: HostLoader = () => loadHostFiles(DATA);
const sha = (text: string | Uint8Array) => sha256Hex(typeof text === "string" ? new TextEncoder().encode(text) : text);
const sent = (asked: { url: string; init: RequestInit }[]) => asked.map((a) => `${a.init.method ?? "GET"} ${new URL(a.url).pathname}`);

describe("files named by path on the node's host", () => {
  test("are refused while publish_roots is unset, naming the setting, and nothing is read or sent", async () => {
    const empty = mkdtempSync(join(host, "data-"));
    for (const loader of [undefined, () => loadHostFiles(empty)]) {
      const { asked, handle } = await plugin(admin(null), loader);
      const args = { slug: "report", source_dir: SITE };
      const shown = await tool(handle, "tracon/preview", "publish_bundle", args);
      expect(shown.error?.code).toBe(-32003);
      expect(shown.error?.message).toContain("publish_roots");
      const ran = await tool(handle, "tools/call", "publish_bundle", args, { approval_id: "ap1", preview_token: "{}" });
      expect(ran.result?.isError).toBe(true);
      expect(ran.result?.content?.[0]?.text).toContain("publish_roots");
      expect(asked).toHaveLength(0);
    }
  });

  test("are refused outside the roots", async () => {
    const { asked, handle } = await plugin(admin(null), onHost);
    for (const path of [join(host, "secret.txt"), join(ROOT, "..", "secret.txt")]) {
      const out = await tool(handle, "tracon/preview", "publish_bundle", { files: [{ path: "index.html", source_path: path }] });
      expect(out.error?.code, path).toBe(-32003);
      expect(out.error?.message, path).toContain("outside the directories");
    }
    expect(asked).toHaveLength(0);
  });

  test("preview as each file's source, size and SHA-256, bound into the token", async () => {
    const { asked, handle } = await plugin(admin(null), onHost);
    const args = { slug: "report", source_dir: SITE, files: [{ path: "notes.md", source_path: join(ROOT, "notes.md") }] };
    const out = await tool(handle, "tracon/preview", "publish_bundle", args);
    expect(out.error).toBeUndefined();
    expect(out.result?.summary).toBe("publish bundle report: 3 file(s), 27 B");
    const body = out.result!.body!;
    expect(body).toContain("| File | Source | Size | SHA-256 |");
    expect(body).toContain(`| \`fonts/a.woff2\` | \`${join(SITE, "fonts", "a.woff2")}\` | 4 B | \`${await sha(new Uint8Array([0, 1, 2, 255]))}\` |`);
    expect(body).toContain(`| \`index.html\` | \`${join(SITE, "index.html")}\` | 15 B | \`${await sha("<h1>Mockup</h1>")}\` |`);
    expect(body).toContain("<h1>Mockup</h1>");
    const token = JSON.parse(out.result!.token!);
    expect(token).toMatchObject({ slug: "report", absent: true });
    expect(token.sources).toMatch(/^[0-9a-f]{64}$/);
    expect(sent(asked)).toEqual(["GET /api/items/report"]);

    // At a random slug the token still binds the files.
    const random = await tool(handle, "tracon/preview", "publish_bundle", { source_dir: SITE });
    expect(Object.keys(JSON.parse(random.result!.token!))).toEqual(["sources"]);
  });

  test("publish, once approved, the bytes the card showed", async () => {
    const { asked, handle } = await plugin(admin(null), onHost);
    const args = { slug: "report", source_dir: SITE };
    const { result } = await tool(handle, "tracon/preview", "publish_bundle", args);
    const out = await tool(handle, "tools/call", "publish_bundle", args, { approval_id: "ap1", preview_token: result!.token });
    expect(out.result?.isError).toBeUndefined();
    expect(sent(asked).filter((s) => !s.startsWith("GET")).sort()).toEqual([
      "POST /api/bundles",
      "POST /api/bundles/report/v2/commit",
      "PUT /api/bundles/report/v2/files/fonts/a.woff2",
      "PUT /api/bundles/report/v2/files/index.html",
    ]);
    const font = asked.find((a) => a.url.endsWith("a.woff2"))!.init.body as Uint8Array;
    expect([...font]).toEqual([0, 1, 2, 255]);
  });

  test("publish nothing, and say stale, when a file changed after the card", async () => {
    const dir = join(ROOT, "changing");
    mkdirSync(dir);
    writeFileSync(join(dir, "index.html"), "v1");
    const { asked, handle } = await plugin(admin(null), onHost);
    const args = { slug: "report", source_dir: dir };
    const { result } = await tool(handle, "tracon/preview", "publish_bundle", args);
    for (const change of [() => writeFileSync(join(dir, "index.html"), "v2"), () => writeFileSync(join(dir, "added.css"), "")]) {
      change();
      const out = await tool(handle, "tools/call", "publish_bundle", args, { approval_id: "ap1", preview_token: result!.token });
      expect(out.error?.code).toBe(-32002);
      expect(out.error?.data).toEqual({ stale: true });
      expect(out.error?.message).toContain("not what the card showed");
    }
    expect(sent(asked).every((s) => s.startsWith("GET"))).toBe(true);
  });

  test("publish nothing when the approval carries no preview to check them against", async () => {
    const { asked, handle } = await plugin(admin(null), onHost);
    const out = await tool(handle, "tools/call", "publish_bundle", { source_dir: SITE }, { approval_id: "ap1" });
    expect(out.result?.isError).toBe(true);
    expect(out.result?.content?.[0]?.text).toContain("previewed their digests");
    expect(asked).toHaveLength(0);
  });

  test("are held to a bundle's limits before they are read", async () => {
    const big = join(ROOT, "big");
    mkdirSync(big);
    writeFileSync(join(big, "index.html"), "");
    truncateSync(join(big, "index.html"), 17 * 1024 * 1024);
    for (const name of ["a.bin", "b.bin"]) {
      writeFileSync(join(big, name), "");
      truncateSync(join(big, name), 11 * 1024 * 1024);
    }
    const { handle } = await plugin(admin(null), onHost);
    const tooLarge = await tool(handle, "tracon/preview", "publish_bundle", { files: [{ path: "index.html", source_path: join(big, "index.html") }] });
    expect(tooLarge.error?.message).toContain("larger than");
    const files = [{ path: "index.html", content: "x" }, ...["a.bin", "b.bin"].map((n) => ({ path: n, source_path: join(big, n) }))];
    const tooMuch = await tool(handle, "tracon/preview", "publish_bundle", { files });
    expect(tooMuch.error?.message).toContain("a bundle can be at most");
    const both = await tool(handle, "tracon/preview", "publish_bundle", { files: [{ path: "index.html", content: "x", source_path: join(SITE, "index.html") }] });
    expect(both.error?.message).toContain("not both");
    const twice = await tool(handle, "tracon/preview", "publish_bundle", { source_dir: SITE, files: [{ path: "index.html", content: "x" }] });
    expect(twice.error?.message).toContain("listed twice");
  });

  test("publish a paste from a text file, as Markdown when it ends .md", async () => {
    const { asked, handle } = await plugin(admin(null), onHost);
    const args = { slug: "notes", source_path: join(ROOT, "notes.md") };
    const { result } = await tool(handle, "tracon/preview", "publish_paste", args);
    expect(result?.summary).toBe("publish paste notes: 8 B of text/markdown");
    expect(result?.body).toContain(await sha("# Notes\n"));
    expect(result?.body).toContain("# Notes");
    const out = await tool(handle, "tools/call", "publish_paste", args, { approval_id: "ap1", preview_token: result!.token });
    expect(out.result?.isError).toBeUndefined();
    const post = asked.find((a) => a.init.method === "POST")!;
    expect(JSON.parse(post.init.body as string)).toMatchObject({ slug: "notes", content: "# Notes\n", content_type: "text/markdown" });

    writeFileSync(join(ROOT, "binary.txt"), new Uint8Array([0xff, 0xfe, 0x00]));
    const binary = await tool(handle, "tracon/preview", "publish_paste", { source_path: join(ROOT, "binary.txt") });
    expect(binary.error?.message).toContain("not UTF-8");
  });
});
