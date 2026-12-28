import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sweepPending } from "../src/shared/cleanup";
import { MAX_MCP_BYTES, MAX_PENDING, PENDING_SECONDS } from "../src/shared/limits";
import { nowSeconds } from "../src/shared/items";
import { accessToken, admin, ADMIN, CONTENT, errorCode, ok, r2Keys, send } from "./helpers";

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

const approve = async (id: string, claims: Record<string, unknown> = PERSON) =>
  admin("POST", `/api/pending/${id}/approve`, undefined, { "Cf-Access-Jwt-Assertion": await accessToken({ claims }) });

const waiting = async () => (await ok(admin("GET", "/api/pending"))).pending as { id: string; caller: string; summary: string; body: string }[];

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
    expect(tools.map((t: { name: string }) => t.name)).toEqual(["list", "show", "publish_bundle", "publish_paste", "publish_link", "update", "delete"]);
    const said = JSON.stringify(tools);
    expect(said).not.toContain("source_path");
    expect(said).not.toContain("source_dir");
    expect(said).not.toContain("node's host");
    for (const t of tools) expect(t.annotations.readOnlyHint, t.name).toBe(["list", "show"].includes(t.name));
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
    expect(await waiting()).toEqual([]);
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

  it("says before and after when an update waits, and refuses one that changes nothing", async () => {
    await tool("publish_link", { url: "https://example.com/", slug: "ex", title: "Old" });
    expect((await tool("update", { slug: "ex", title: "Old" }, PERSON)).refused).toContain("changes nothing");
    expect((await tool("update", { slug: "ex", sandbox: false }, PERSON)).refused).toContain("only applies to bundles");
    await tool("update", { slug: "ex", title: "New", expires: "7d" }, PERSON);
    const [write] = await waiting();
    expect(write!.body).toContain("title: Old → New");
    expect(write!.body).toContain("expires: never → in 7d");
  });
});

describe("a write from anyone else", () => {
  it("waits, changing nothing, until a person approves it", async () => {
    for (const claims of [PERSON, { common_name: "other.access" }]) {
      const answer = await tool("publish_paste", { content: "hello", slug: "note" }, claims);
      expect(answer).toMatchObject({ state: "pending", approve_at: `${ADMIN}/` });
      expect((await send(`${CONTENT}/note`)).status).toBe(404);
      const [write] = await waiting();
      expect(write).toMatchObject({ id: answer.id, caller: Object.values(claims)[0] });
      expect(write!.body).toContain("hello");

      const { result } = await ok(approve(answer.id));
      expect(result.url).toBe(`${CONTENT}/note`);
      expect(await (await send(`${CONTENT}/note/raw`)).text()).toBe("hello");
      expect(await waiting()).toEqual([]);
      expect(await r2Keys("pending/")).toEqual([]);
      expect((await approve(answer.id)).status).toBe(404);
      await tool("delete", { slug: "note" });
    }
  });

  it("waits even with no node named", async () => {
    const { default: worker } = await import("../src/index");
    const req = new Request(`${ADMIN}/mcp`, {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": await accessToken({ claims: { common_name: "" } }), "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "publish_paste", arguments: { content: "x" } } }),
    });
    const body = (await (await worker.fetch(req, { ...env, TRACON_CLIENT_ID: "" })).json()) as Rpc;
    expect(body.result.content[0].text).toContain('"pending"');
  });

  it("cannot be approved with a service token", async () => {
    const { id } = await tool("publish_paste", { content: "x" }, PERSON);
    for (const claims of [TRACON, { common_name: "other.access" }]) {
      const res = await approve(id, claims);
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe("not_a_person");
    }
    expect(await waiting()).toHaveLength(1);
  });

  it("is refused at once when it could not be applied", async () => {
    await tool("publish_link", { url: "https://example.com/", slug: "ex" });
    expect((await tool("publish_link", { url: "https://example.org/", slug: "ex" }, PERSON)).refused).toContain("taken");
    expect((await tool("delete", { slug: "none" }, PERSON)).refused).toContain("nothing is published");
    expect(await waiting()).toEqual([]);
  });

  it("is dropped, writing nothing, when the item changed after it was asked for", async () => {
    // A bundle, because its version moves with every publish: updated_at has only a second's grain.
    const site = (content: string) => ({ slug: "site", replace: true, files: [{ path: "index.html", content }] });
    await tool("publish_bundle", site("one"));
    const { id } = await tool("publish_bundle", site("theirs"), PERSON);
    await tool("publish_bundle", site("two"));
    const res = await approve(id);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("stale");
    expect(await (await send(`${CONTENT}/site/`)).text()).toBe("two");
    expect(await waiting()).toEqual([]);
    expect(await r2Keys("pending/")).toEqual([]);
  });

  it("is applied once when approved twice at the same time", async () => {
    const { id } = await tool("publish_paste", { content: "x" }, PERSON);
    const statuses = (await Promise.all([approve(id), approve(id)])).map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([404, 409]).toContain(statuses[1]);
    expect((await tool("list", {})).items).toHaveLength(1);
  });

  it("can be discarded, and is dropped after a week", async () => {
    const first = await tool("publish_paste", { content: "a" }, PERSON);
    await tool("publish_paste", { content: "b" }, PERSON);
    expect((await admin("DELETE", `/api/pending/${first.id}`)).status).toBe(204);
    expect((await admin("DELETE", `/api/pending/${first.id}`)).status).toBe(404);
    expect(await r2Keys("pending/")).toHaveLength(1);
    expect(await sweepPending(env)).toBe(0);
    expect(await sweepPending(env, nowSeconds() + PENDING_SECONDS + 1)).toBe(1);
    expect(await r2Keys("pending/")).toEqual([]);
    expect((await tool("list", {})).items).toEqual([]);
  });

  it("is refused when too many wait", async () => {
    const now = nowSeconds();
    await env.DB.batch(
      Array.from({ length: MAX_PENDING }, (_, i) =>
        env.DB.prepare("INSERT INTO pending (id, tool, caller, summary, body, created_at) VALUES (?, 'delete', 'x', '', '', ?)").bind(`w${i}`, now),
      ),
    );
    expect((await tool("publish_paste", { content: "x" }, PERSON)).refused).toContain("already wait");
    expect(await r2Keys("pending/")).toEqual([]);
  });
});
