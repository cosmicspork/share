import { describe, expect, test } from "bun:test";
import { canonical, pageArgumentsSha256, sha256Hex, signingBytes, Verifier } from "./contract";
import { handler, PLUGIN } from "./serve";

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
async function plugin(answer: (url: string, init: RequestInit) => Response = () => Response.json({ items: [] })) {
  const asked: { url: string; init: RequestInit }[] = [];
  const handle = handler(await Verifier.fromToken(PLUGIN, TOKEN, NODE_KEY), {
    adminUrl: "https://admin.example",
    fetch: async (url, init = {}) => {
      asked.push({ url, init });
      return answer(url, init);
    },
  });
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
  test("answers initialize and ping, and lists no tools", async () => {
    const { handle } = await plugin();
    const init = (await (await rpc(handle, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json()) as {
      result: { protocolVersion: string; serverInfo: { name: string } };
    };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.serverInfo.name).toBe("share");
    expect(await (await rpc(handle, { jsonrpc: "2.0", id: 2, method: "ping" })).json()).toMatchObject({ id: 2, result: {} });
    expect(await (await rpc(handle, { jsonrpc: "2.0", id: 3, method: "tools/list" })).json()).toMatchObject({ result: { tools: [] } });
    expect((await rpc(handle, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const call = (await (await rpc(handle, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "x" } })).json()) as { error: { code: number } };
    expect(call.error.code).toBe(-32601);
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
