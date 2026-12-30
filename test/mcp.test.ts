import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_MCP_BYTES } from "../src/shared/limits";
import { accessToken, admin, ADMIN, CONTENT, send } from "./helpers";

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
    expect(tools.map((t: { name: string }) => t.name)).toEqual(["list", "show", "publish_bundle", "publish_paste", "publish_link", "update", "delete"]);
    const said = JSON.stringify(tools);
    expect(said).not.toContain("source_path");
    expect(said).not.toContain("source_dir");
    expect(said).not.toContain("node's host");
    expect(said).not.toContain("pending");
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
