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

  it("waits for a person when an agent asks, and shows only a person what it holds", async () => {
    await doc("write", { slug: "note-p", body: "# Plans\n\nxyzzy" });
    const { id, state } = await tool("doc_publish", { slug: "note-p", public_slug: "plans", space: "work", held: { space: "work", by: "operator" } }, HOME, "/mcp", env);
    expect(state).toBe("pending");
    const waiting = async (claims: Claims) => (await ok(admin("GET", "/api/pending", undefined, await as(claims)))).pending;
    expect((await waiting(PERSON))[0]).toMatchObject({ id, caller: "home.access" });
    expect((await waiting(PERSON))[0].body).toContain("xyzzy");
    for (const claims of [STRANGER, MAC, HOME]) expect(await waiting(claims)).toEqual([]);
    expect((await api("publish", { slug: "note-p" }, HOME)).status).toBe(403);
    expect((await admin("POST", `/api/pending/${id}/approve`, undefined, await as(HOME))).status).toBe(403);
    await ok(admin("POST", `/api/pending/${id}/approve`));
    expect(await (await send(`${CONTENT}/plans/raw`)).text()).toContain("xyzzy");
  });

  it("publishes nothing when the document changed after it was asked for", async () => {
    const { hash } = await doc("write", { slug: "note-p", body: "shown" });
    const { id } = await tool("doc_publish", { slug: "note-p", public_slug: "p" }, HOME, "/mcp", env);
    await doc("write", { slug: "note-p", body: "not shown", if_hash: hash });
    expect(await errorCode(admin("POST", `/api/pending/${id}/approve`))).toBe("stale");
    expect((await send(`${CONTENT}/p`)).status).toBe(404);
  });

  it("runs at once for the node that asks first", async () => {
    await doc("write", { slug: "note-p", body: "hi" });
    const made = await tool("doc_publish", { slug: "note-p" });
    expect(await (await send(`${made.url}/raw`)).text()).toBe("hi");
  });
});

describe("an agent's write", () => {
  const approve = (id: string) => admin("POST", `/api/pending/${id}/approve`);
  const ask = (name: string, args: object, claims: Claims = HOME, path = "/mcp") => tool(name, args, claims, path, env);

  it("changes nothing until a person approves it, whichever it is", async () => {
    const created = await ask("doc_write", { slug: "note-q", body: "# Quokka", held: { space: "work", by: "operator" } });
    expect(created).toMatchObject({ state: "pending", would: "create Personal document note-q" });
    expect((await api("read", { slug: "note-q" })).status).toBe(404);
    await ok(approve(created.id));
    const { hash, created_by } = await doc("read", { slug: "note-q" });
    expect(created_by).toBe("agent:home");
    expect((await doc("list", {}, "work")).docs).toEqual([]);

    const edit = await ask("doc_edit", { slug: "note-q", if_hash: hash, edits: [{ old_str: "Quokka", new_str: "Quoll" }] });
    const [held] = (await ok(admin("GET", "/api/pending"))).pending;
    for (const s of ["Quokka", "Quoll"]) expect(held.body).toContain(s);
    expect((await doc("read", { slug: "note-q" })).hash).toBe(hash);
    await ok(approve(edit.id));
    expect((await doc("read", { slug: "note-q" })).body).toBe("# Quoll");

    await ok(approve((await ask("doc_archive", { slug: "note-q", archived: true })).id));
    expect((await doc("read", { slug: "note-q" })).archived).toBe(true);
    // A person's own MCP client is an agent too.
    const gone = await ask("doc_delete", { slug: "note-q" }, PERSON, "/mcp/personal");
    expect((await api("read", { slug: "note-q" })).status).toBe(200);
    await ok(approve(gone.id));
    expect((await api("read", { slug: "note-q" })).status).toBe(404);
  });

  it("is dropped if the document changed, appeared or went meanwhile", async () => {
    await doc("write", { slug: "note-s", body: "one" });
    const over = await ask("doc_write", { slug: "note-s", body: "theirs" });
    const fresh = await ask("doc_write", { slug: "note-t", body: "theirs" });
    const del = await ask("doc_delete", { slug: "note-s" });
    await doc("write", { slug: "note-s", body: "two" });
    await doc("write", { slug: "note-t", body: "mine" });
    for (const { id } of [over, fresh, del]) expect(await errorCode(approve(id))).toBe("stale");
    expect([(await doc("read", { slug: "note-s" })).body, (await doc("read", { slug: "note-t" })).body]).toEqual(["two", "mine"]);
  });

  it("is refused at once when it could not be applied, and reads never wait", async () => {
    const { hash } = await doc("write", { slug: "note-v", body: "v" });
    expect((await ask("doc_write", { slug: "note-v", body: "x", if_hash: "old" })).refused).toContain("conflict");
    expect((await ask("doc_edit", { slug: "note-v", if_hash: hash, edits: [{ old_str: "z", new_str: "y" }] })).refused).toContain("matches 0 times");
    expect((await ask("doc_delete", { slug: "none" })).refused).toContain("not_found");
    expect((await ask("doc_read", { slug: "note-v" })).body).toBe("v");
    expect((await ask("doc_list", {})).docs).toHaveLength(1);
    expect((await ask("doc_search", { query: "v" })).hits).toHaveLength(1);
    expect((await ok(admin("GET", "/api/pending"))).pending).toEqual([]);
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
