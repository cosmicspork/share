import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { VIEW_CSP } from "../src/admin/docs";
import { htmlText, sections, titleOf } from "../src/shared/doc-kinds";
import { sweepDeletedDocs } from "../src/shared/cleanup";
import { nowSeconds } from "../src/shared/items";
import { DELETED_DOC_SECONDS } from "../src/shared/limits";
import { accessToken, admin, ADMIN, CONTENT, errorCode, ok, send } from "./helpers";

type Claims = Record<string, unknown>;
const PERSON = { email: "me@example.com" };
const HOME = { common_name: "home.access" };
const MAC = { common_name: "mac.access" };
const BOTH = { common_name: "both.access" };
const STRANGER = { common_name: "other.access" };
/** Where HOME is the node that asks before it calls, so its writes run at once. */
const ASKED = { ...env, TRACON_CLIENT_ID: "home.access" };

const as = async (claims: Claims) => ({ "Cf-Access-Jwt-Assertion": await accessToken({ claims }) });
const api = async (op: string, args: object = {}, claims: Claims = PERSON, space = "personal") => admin("POST", `/api/docs/${space}/${op}`, args, await as(claims));
const doc = async (op: string, args: object = {}, space = "personal") => ok(api(op, args, PERSON, space));

async function rpc(method: string, params: unknown, claims: Claims = HOME, path = "/mcp", e = env) {
  const init = { method: "POST", headers: { ...(await as(claims)), "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) };
  return worker.fetch(new Request(ADMIN + path, init), e);
}
async function tool(name: string, args: object = {}, claims?: Claims, path?: string, e: typeof env = ASKED): Promise<any> {
  const { result, error } = (await (await rpc("tools/call", { name, arguments: args }, claims, path, e)).json()) as any;
  if (error) throw new Error(error.message);
  return result.isError ? { refused: result.content[0].text } : JSON.parse(result.content[0].text);
}
const tools = async (claims: Claims, path?: string): Promise<string[]> => ((await (await rpc("tools/list", {}, claims, path)).json()) as any).result.tools.map((t: any) => t.name);

describe("a space", () => {
  it("is reached only by a person and the tokens that list it", async () => {
    await doc("write", { slug: "note-w", body: "work secret" }, "work");
    expect((await tool("doc_write", { slug: "note-h", body: "# Home" })).created).toBe(true);
    expect((await tool("doc_list")).docs.map((d: any) => [d.slug, d.created_by])).toEqual([["note-h", "agent:home"]]);
    expect((await tool("doc_list", {}, MAC)).docs.map((d: any) => d.slug)).toEqual(["note-w"]);
    expect((await tool("doc_list", {}, BOTH, "/mcp/work")).docs.map((d: any) => d.slug)).toEqual(["note-w"]);

    // Someone else's space and one that isn't there answer the same, everywhere.
    for (const space of ["work", "nowhere", "__proto__"]) {
      expect((await rpc("tools/list", {}, HOME, `/mcp/${space}`)).status, space).toBe(403);
      expect(await errorCode(api("list", {}, HOME, space)), space).toBe("no_such_space");
      expect(await errorCode(admin("GET", `/docs/${space}/note-w/`, undefined, await as(HOME))), space).toBe("no_such_space");
    }
    expect((await api("list", {}, STRANGER)).status).toBe(403);
    expect((await ok(admin("GET", "/api/spaces", undefined, await as(HOME)))).spaces).toEqual([{ id: "personal", label: "Personal" }]);
    expect((await ok(admin("GET", "/api/spaces"))).spaces).toHaveLength(2);
  });

  it("gives document tools only where the space is settled", async () => {
    const documents = async (claims: Claims, path?: string) => (await tools(claims, path)).filter((t) => t.startsWith("doc_")).length;
    expect(await documents(HOME)).toBe(8);
    for (const claims of [PERSON, STRANGER, BOTH]) expect(await documents(claims)).toBe(0);
    expect(await documents(PERSON, "/mcp/work")).toBe(8);
    await expect(tool("doc_list", {}, STRANGER)).rejects.toThrow("no tool");
  });

  it("can't be reached by a slug, a search or an argument from another", async () => {
    await doc("write", { slug: "note-x", body: "zebra" }, "work");
    for (const [name, args] of [
      ["doc_read", {}],
      ["doc_edit", { if_hash: "x", edits: [{ old_str: "zebra", new_str: "y" }] }],
      ["doc_archive", { archived: true }],
      ["doc_delete", {}],
      ["doc_publish", {}],
    ] as const) {
      expect((await tool(name, { slug: "note-x", space: "work", ...args })).refused, name).toContain("no document note-x");
    }
    expect((await tool("doc_search", { query: "zebra", space: "work" })).hits).toEqual([]);
    await tool("doc_write", { slug: "note-x", body: "mine", space: "work" });
    expect((await doc("read", { slug: "note-x" }, "work")).body).toBe("zebra");
  });
});

describe("a document", () => {
  it("keeps every body it has had, and refuses a stale write", async () => {
    const one = await doc("write", { slug: "guide-a", body: "# One\n\ntext" });
    expect(one).toMatchObject({ title: "One", version: 1, created: true });
    const two = await doc("write", { slug: "guide-a", body: "# Two", if_hash: one.hash });
    expect(await errorCode(api("write", { slug: "guide-a", body: "# Late", if_hash: one.hash }))).toBe("conflict");
    expect(await errorCode(api("write", { slug: "guide-new", body: "x", if_hash: one.hash }))).toBe("not_found");
    expect((await doc("write", { slug: "guide-a", body: "# Two" })).version).toBe(2);
    expect((await doc("history", { slug: "guide-a" })).revisions.map((r: any) => [r.version, r.title, r.by])).toEqual([[2, "Two", "operator"], [1, "One", "operator"]]);
    expect((await doc("revision", { slug: "guide-a", version: 1 })).body).toBe("# One\n\ntext");
    expect((await doc("read", { slug: "guide-a" })).hash).toBe(two.hash);
  });

  it("takes one of several writes raced from the same read, whole", async () => {
    const { hash } = await doc("write", { slug: "note-r", body: "start" });
    const raced = await Promise.all(["apple", "banana", "cherry"].map((w) => api("write", { slug: "note-r", body: w, if_hash: hash })));
    expect(raced.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const { body } = await doc("read", { slug: "note-r" });
    expect((await doc("history", { slug: "note-r" })).revisions).toHaveLength(2);
    for (const w of ["start", "apple", "banana", "cherry"]) expect((await doc("search", { query: w })).hits.length, w).toBe(w === body ? 1 : 0);
  });

  it("is edited by replacements that each match once, all or none", async () => {
    const { hash } = await doc("write", { slug: "note-e", body: "a b b aaa" });
    const edit = (edits: object[], if_hash = hash) => api("edit", { slug: "note-e", if_hash, edits });
    expect(await errorCode(edit([{ old_str: "a b", new_str: "c b" }, { old_str: "b", new_str: "x" }]))).toBe("no_single_match");
    expect(await errorCode(edit([{ old_str: "aa", new_str: "x" }]))).toBe("no_single_match");
    expect(await errorCode(edit([]))).toBe("bad_request");
    expect((await doc("read", { slug: "note-e" })).body).toBe("a b b aaa");
    // `$&` is text here, not a pattern.
    await ok(edit([{ old_str: "a b b", new_str: "$& c" }, { old_str: "c aaa", new_str: "d" }]));
    expect((await doc("read", { slug: "note-e" })).body).toBe("$& d");
    expect(await errorCode(edit([{ old_str: "d", new_str: "e" }]))).toBe("conflict");
  });

  it("can be archived, deleted and brought back", async () => {
    await doc("write", { slug: "note-d", body: "walrus" });
    await doc("archive", { slug: "note-d", archived: true });
    expect((await doc("list")).docs).toEqual([]);
    expect((await doc("search", { query: "walrus" })).hits).toEqual([]);
    expect((await doc("list", { archived: true })).docs).toHaveLength(1);
    expect((await doc("read", { slug: "note-d" })).archived).toBe(true);

    await doc("delete", { slug: "note-d" });
    expect((await api("read", { slug: "note-d" })).status).toBe(404);
    expect((await doc("list", { deleted: true })).docs[0].slug).toBe("note-d");
    expect(await sweepDeletedDocs(env)).toBe(0);
    await doc("undelete", { slug: "note-d" });
    await doc("archive", { slug: "note-d", archived: false });
    expect((await doc("search", { query: "walrus" })).hits).toHaveLength(1);

    await doc("write", { slug: "note-keep", body: "walrus too" });
    await doc("delete", { slug: "note-d" });
    expect(await sweepDeletedDocs(env, nowSeconds() + DELETED_DOC_SECONDS + 5)).toBe(1);
    expect((await api("undelete", { slug: "note-d" })).status).toBe(404);
    expect((await api("history", { slug: "note-d" })).status).toBe(404);
    expect((await doc("search", { query: "walrus" })).hits.map((h: any) => h.slug)).toEqual(["note-keep"]);
  });

  it("is found by its words, best first, with a snippet", async () => {
    await doc("write", { slug: "guide-deploy", body: "# Deploying\n\nHow the relay is deployed to the cluster every week." });
    await doc("write", { slug: "note-misc", body: "# Misc\n\nThe relay is mentioned here." });
    const find = async (query: string, more: object = {}) => (await doc("search", { query, ...more })).hits;
    expect((await find("deploy relay")).map((h: any) => h.slug)).toEqual(["guide-deploy"]);
    expect((await find("relay"))[0].snippet).toContain("relay");
    expect((await find("relay", { kind: "note" })).map((h: any) => h.slug)).toEqual(["note-misc"]);
    expect((await find("relay unheardof")).length).toBe(2);
    // FTS5's own syntax is only words here.
    for (const q of ['"', 'relay" OR "x', "title:relay", "relay*", "NEAR(relay)"]) expect((await api("search", { query: q })).status, q).toBeLessThan(500);
  });

  it("refuses what it can't hold", async () => {
    for (const slug of ["", "Note-A", "a/b", ".x", "a".repeat(121)]) expect((await api("write", { slug, body: "x" })).status, slug).toBe(400);
    expect((await api("write", { slug: "note-big", body: "é".repeat(600_000) })).status).toBe(413);
    expect((await api("write", { slug: "note-big", body: "word ".repeat(200_000) })).status).toBe(200);
    expect((await api("write", { slug: "note-a", body: "x", format: "pdf" })).status).toBe(400);
  });
});

describe("the page's reading view", () => {
  it("gets a Markdown document rendered, with any HTML in it escaped", async () => {
    await doc("write", { slug: "note-r", body: "# Title\n\nSee [the guide](/docs/personal/guide-x).\n\n<script>alert(1)</script>" });
    const { html, body } = await doc("read", { slug: "note-r", render: true });
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain('href="/docs/personal/guide-x"');
    expect(html).not.toContain("<script>");
    expect(body).toContain("<script>");
    expect(await doc("read", { slug: "note-r" })).not.toHaveProperty("html");
  });

  it("is not given for an HTML document, nor to an agent", async () => {
    await doc("write", { slug: "note-h", body: "<title>T</title><p>x", format: "html" });
    expect(await doc("read", { slug: "note-h", render: true })).not.toHaveProperty("html");
    await doc("write", { slug: "note-m", body: "# M" });
    expect(await tool("doc_read", { slug: "note-m", render: true })).not.toHaveProperty("html");
  });
});

describe("an HTML document", () => {
  const page = "<!doctype html><title>Q4 &amp; more</title><style>p{color:red}</style><script>var hidden=1</script><p>Giraffe<p>two";

  it("is a private page of its own, sandboxed and able to load nothing", async () => {
    const made = await doc("write", { slug: "estimate-1", body: page, format: "html" });
    expect(made).toMatchObject({ format: "html", title: "Q4 & more" });
    const { view_url } = await doc("read", { slug: "estimate-1" });
    expect(view_url).toBe(`${ADMIN}/docs/personal/estimate-1/`);
    const res = await admin("GET", "/docs/personal/estimate-1/");
    expect(await res.text()).toBe(page);
    expect(res.headers.get("Content-Security-Policy")).toBe(VIEW_CSP);
    expect(VIEW_CSP).toMatch(/^sandbox /);
    expect(VIEW_CSP).not.toContain("allow-same-origin");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect((await send(view_url)).status).toBe(401);
    expect((await admin("GET", "/docs/personal/nope/")).status).toBe(404);
    // Markdown is never handed out as a page.
    await doc("write", { slug: "note-m", body: "<script>1</script>" });
    expect((await admin("GET", "/docs/personal/note-m/")).status).toBe(404);
    expect((await doc("search", { query: "giraffe" })).hits).toHaveLength(1);
    expect((await doc("search", { query: "hidden" })).hits).toEqual([]);
  });

  it("is published as a bundle, and Markdown in its place as a paste", async () => {
    await doc("write", { slug: "estimate-1", body: page, format: "html" });
    expect(await doc("publish", { slug: "estimate-1", public_slug: "est" })).toMatchObject({ kind: "bundle", url: `${CONTENT}/est` });
    const res = await send(`${CONTENT}/est/`);
    expect(await res.text()).toBe(page);
    expect(res.headers.get("Content-Security-Policy")).toMatch(/^sandbox /);
    await doc("write", { slug: "estimate-1", body: "# Now Markdown" });
    await doc("publish", { slug: "estimate-1" });
    expect(await (await send(`${CONTENT}/est/raw`)).text()).toBe("# Now Markdown");
  });
});

describe("publishing", () => {
  it("is the only way anything reaches the public host", async () => {
    await doc("write", { slug: "note-p", body: "# Title\n\nxyzzy" });
    const paths = ["/note-p", "/note-p/", "/note-p/raw", "/docs/personal/note-p", "/docs/personal/note-p/", "/personal/note-p", "/api/docs/personal/read", "/api/docs/personal/list", "/mcp/personal", "/api/pending"];
    await tool("doc_publish", { slug: "note-p" }, HOME, "/mcp", env);
    for (const path of paths) {
      for (const method of ["GET", "HEAD", "POST"]) {
        const res = await send(CONTENT + path, { method, headers: await as(PERSON) });
        expect(res.status, `${method} ${path}`).toBeGreaterThanOrEqual(400);
        expect(await res.text()).not.toContain("xyzzy");
      }
    }
  });

  it("makes a frozen copy, which publishing again updates in place", async () => {
    const { hash } = await doc("write", { slug: "guide-p", body: "# First" });
    const first = await doc("publish", { slug: "guide-p", expires: "7d" });
    const raw = async () => (await send(`${first.url}/raw`)).text();
    expect(await raw()).toBe("# First");
    expect((await doc("read", { slug: "guide-p" })).public).toMatchObject({ url: first.url, changed_since: false });
    await doc("write", { slug: "guide-p", body: "# Second", if_hash: hash });
    expect(await raw()).toBe("# First");
    expect((await doc("read", { slug: "guide-p" })).public.changed_since).toBe(true);
    const again = await doc("publish", { slug: "guide-p" });
    expect([again.url, again.expires_at]).toEqual([first.url, first.expires_at]);
    expect(await raw()).toBe("# Second");
    expect(await errorCode(api("publish", { slug: "guide-p", public_slug: "elsewhere" }))).toBe("already_public");
    expect((await doc("publish", { slug: "guide-p", expires: "never" })).expires_at).toBeNull();

    expect((await doc("delete", { slug: "guide-p" })).still_public).toBe(first.url);
    await doc("undelete", { slug: "guide-p" });
    await ok(admin("DELETE", `/api/items/${first.slug}`));
    expect((await doc("read", { slug: "guide-p" })).public).toBeNull();
  });

  it("forgets the link when something else takes the slug, and never takes one", async () => {
    await doc("write", { slug: "guide-p", body: "# Mine" });
    await ok(admin("POST", "/api/links", { url: "https://example.com", slug: "taken" }));
    expect(await errorCode(api("publish", { slug: "guide-p", public_slug: "taken" }))).toBe("slug_exists");
    expect(await errorCode(api("publish", { slug: "guide-p", expires: "someday" }))).toBe("bad_request");
    await doc("publish", { slug: "guide-p", public_slug: "mine" });
    await ok(admin("POST", "/api/pastes", { content: "other", slug: "mine", replace: true }));
    expect((await doc("read", { slug: "guide-p" })).public).toBeNull();
    expect(await (await send(`${CONTENT}/mine/raw`)).text()).toBe("other");
  });

  it("runs for the node that asks first, and for no other agent", async () => {
    await doc("write", { slug: "note-p", body: "hi" });
    expect((await tool("doc_publish", { slug: "note-p", public_slug: "p" }, HOME, "/mcp", env)).refused).toContain(REFUSAL);
    expect((await tool("doc_publish", { slug: "note-p", public_slug: "p" }, PERSON, "/mcp/personal")).refused).toContain(REFUSAL);
    expect((await send(`${CONTENT}/p`)).status).toBe(404);
    const made = await tool("doc_publish", { slug: "note-p" });
    expect(await (await send(`${made.url}/raw`)).text()).toBe("hi");
  });
});

const REFUSAL = "only from the Tracon node";

describe("an agent's write", () => {
  /** An agent share has no reason to think asked anyone. */
  const unasked = (name: string, args: object, claims: Claims = HOME, path = "/mcp") => tool(name, args, claims, path, env);

  it("runs for the node that asks first, as that agent and in its own space", async () => {
    await tool("doc_write", { slug: "note-q", body: "# Quokka", space: "work", held: { space: "work", by: "operator" } });
    const { hash, created_by } = await doc("read", { slug: "note-q" });
    expect(created_by).toBe("agent:home");
    expect((await doc("list", {}, "work")).docs).toEqual([]);

    await tool("doc_edit", { slug: "note-q", if_hash: hash, edits: [{ old_str: "Quokka", new_str: "Quoll" }] });
    expect((await doc("read", { slug: "note-q" })).body).toBe("# Quoll");
    await tool("doc_archive", { slug: "note-q", archived: true });
    expect((await doc("read", { slug: "note-q" })).archived).toBe(true);
    await tool("doc_delete", { slug: "note-q" });
    expect((await api("read", { slug: "note-q" })).status).toBe(404);
  });

  it("is refused from any other agent, changing nothing, and reads still run", async () => {
    const { hash } = await doc("write", { slug: "note-v", body: "v" });
    const writes: [string, object][] = [
      ["doc_write", { slug: "note-v", body: "x" }],
      ["doc_write", { slug: "note-new", body: "x" }],
      ["doc_edit", { slug: "note-v", if_hash: hash, edits: [{ old_str: "v", new_str: "x" }] }],
      ["doc_archive", { slug: "note-v", archived: true }],
      ["doc_delete", { slug: "note-v" }],
      ["doc_publish", { slug: "note-v" }],
    ];
    // A person's own MCP client is an agent too.
    for (const [claims, path] of [[HOME, "/mcp"], [PERSON, "/mcp/personal"]] as const) {
      for (const [name, args] of writes) expect((await unasked(name, args, claims, path)).refused, name).toContain(REFUSAL);
      expect((await unasked("doc_read", { slug: "note-v" }, claims, path)).body).toBe("v");
      expect((await unasked("doc_list", {}, claims, path)).docs).toHaveLength(1);
      expect((await unasked("doc_search", { query: "v" }, claims, path)).hits).toHaveLength(1);
    }
    expect(await doc("read", { slug: "note-v" })).toMatchObject({ hash, archived: false });
    expect((await ok(admin("GET", "/api/items"))).items).toEqual([]);
  });

  it("is refused as the page refuses it when it could not be applied", async () => {
    const { hash } = await doc("write", { slug: "note-v", body: "v" });
    expect((await tool("doc_write", { slug: "note-v", body: "x", if_hash: "old" })).refused).toContain("conflict");
    expect((await tool("doc_edit", { slug: "note-v", if_hash: hash, edits: [{ old_str: "z", new_str: "y" }] })).refused).toContain("matches 0 times");
    expect((await tool("doc_delete", { slug: "none" })).refused).toContain("not_found");
  });

  it("can't go around that through the API", async () => {
    await doc("write", { slug: "note-v", body: "v" });
    for (const op of ["write", "edit", "archive", "delete", "undelete", "import", "publish"]) {
      const res = await api(op, { slug: "note-v", body: "x", archived: true }, HOME);
      expect([res.status, await errorCode(res)], op).toEqual([403, "not_a_person"]);
    }
    expect((await ok(api("read", { slug: "note-v" }, HOME))).body).toBe("v");
  });
});

describe("a preview of an agent's write, for the node's card", () => {
  const ask = async (name: string, args: object, path = "/mcp") => (await (await rpc("tracon/preview", { name, arguments: args }, HOME, path, ASKED)).json()) as any;
  const approved = async (name: string, args: object, token: string) =>
    (await (await rpc("tools/call", { name, arguments: args, _meta: { tracon: { preview_token: token } } }, HOME, "/mcp", ASKED)).json()) as any;

  it("shows each write, and changes nothing", async () => {
    const made = (await ask("doc_write", { slug: "note-v", body: "# V\n\none" })).result;
    expect(made).toMatchObject({ previewable: true, summary: "create Personal document note-v" });
    expect(made.body).toContain("one");
    expect((await doc("list")).docs).toEqual([]);
    const { hash } = await doc("write", { slug: "note-v", body: "# V\n\none" });
    expect((await ask("doc_write", { slug: "note-v", body: "# V\n\ntwo" })).result.summary).toBe("replace Personal document note-v");
    const edit = (await ask("doc_edit", { slug: "note-v", if_hash: hash, edits: [{ old_str: "one", new_str: "uno" }] })).result;
    expect(edit.body).toContain("uno");
    expect((await ask("doc_archive", { slug: "note-v", archived: true })).result.summary).toBe("archive Personal document note-v");
    expect((await ask("doc_delete", { slug: "note-v" })).result.summary).toBe("delete Personal document note-v");
    expect((await ask("doc_publish", { slug: "note-v", public_slug: "v" })).result.summary).toBe("publish Personal document note-v at v");
    expect((await ask("doc_read", { slug: "note-v" })).result).toMatchObject({ previewable: false, token: null });
    expect(await doc("read", { slug: "note-v" })).toMatchObject({ body: "# V\n\none", version: 1, archived: false });
  });

  it("refuses what the write would refuse", async () => {
    expect((await ask("doc_delete", { slug: "note-none" })).error.code).toBe(-32003);
    expect((await ask("doc_write", { slug: "Not A Slug", body: "x" })).error.code).toBe(-32003);
  });

  it("keeps an approved write to the document the card showed", async () => {
    await doc("write", { slug: "note-s", body: "one" });
    const { token } = (await ask("doc_write", { slug: "note-s", body: "from the agent" })).result;
    await doc("write", { slug: "note-s", body: "the operator got there first" });
    expect((await approved("doc_write", { slug: "note-s", body: "from the agent" }, token)).error).toMatchObject({ code: -32002, data: { stale: true } });
    expect((await doc("read", { slug: "note-s" })).body).toBe("the operator got there first");
    const fresh = (await ask("doc_write", { slug: "note-s", body: "from the agent" })).result.token;
    expect((await approved("doc_write", { slug: "note-s", body: "from the agent" }, fresh)).result.isError).toBeUndefined();
    expect(await doc("read", { slug: "note-s" })).toMatchObject({ body: "from the agent", updated_by: "agent:home" });
  });

  it("keeps an approved publish to the body the card showed", async () => {
    await doc("write", { slug: "note-q", body: "safe to publish" });
    const { token } = (await ask("doc_publish", { slug: "note-q", public_slug: "q" })).result;
    await doc("write", { slug: "note-q", body: "now with a secret" });
    expect((await approved("doc_publish", { slug: "note-q", public_slug: "q" }, token)).error).toMatchObject({ code: -32002, data: { stale: true } });
    expect((await send(`${CONTENT}/q`)).status).toBe(404);
  });
});

describe("an import", () => {
  const bring = (args: object, claims: Claims = PERSON) => api("import", { slug: "note-i", ...args }, claims).then((r) => ok(r)).then((r) => r.result);

  it("follows its source, but not over what was written here", async () => {
    expect(await bring({ body: "one", dry_run: true })).toBe("added");
    expect((await doc("list")).docs).toEqual([]);
    expect(await bring({ body: "one" })).toBe("added");
    expect(await bring({ body: "one" })).toBe("unchanged");
    expect(await bring({ body: "two" })).toBe("updated");
    expect(await bring({ body: "two", archived: true })).toBe("updated");
    expect((await doc("read", { slug: "note-i" })).archived).toBe(true);
    await doc("write", { slug: "note-i", body: "edited here" });
    expect(await bring({ body: "three" })).toBe("changed_here");
    expect((await doc("read", { slug: "note-i" })).body).toBe("edited here");
    expect(await bring({ body: "three", replace: true })).toBe("updated");
    await doc("delete", { slug: "note-i" });
    expect(await bring({ body: "three" })).toBe("deleted_here");
    expect((await api("import", { slug: "note-j", body: "x" }, STRANGER)).status).toBe(403);
  });
});

it("titles and sections are read from the text", () => {
  expect(titleOf("note-two-words", "no heading", "markdown")).toBe("two words");
  expect(titleOf("x", "intro\n# Real title  \n", "markdown")).toBe("Real title");
  expect(htmlText("<head><title>t</title></head><h1>A</h1><p>b &lt;c&gt;</p>")).toBe("A\n\nb <c>");
  const long = "word ".repeat(10);
  expect(sections(`# A\n\n${long}\n\n## B\n\n${long}\n\n\`\`\`\n# not a heading\n\`\`\``)).toHaveLength(2);
  expect(sections("# A\n\n## B\n\nshort")).toHaveLength(1);
});
