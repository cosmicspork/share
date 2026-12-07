// `share serve`: share as a Tracon plugin. A node starts this with a socket
// to listen on and serves the admin page (spa/) itself; the page's `api/...`
// requests arrive here, signed as the operator's, and are passed on to the
// admin host with the Access service token the node lent to that one request.
//
// It also offers agents tools (cli/tools.ts): reads answer at once, and every
// write runs only from a card the operator approved, against the preview the
// card showed. Each call is made with the token lent to that call.
//
// So this process holds no credential: none in its environment, none on disk,
// none kept between requests.
import { unlinkSync } from "node:fs";
import { parseArgs } from "node:util";
import { MAX_FILE_BYTES } from "../src/shared/limits";
import { ShareClient, ShareError } from "./client";
import { DEFAULT_ADMIN_URL } from "./config";
import { callArgumentsSha256, type Context, ContextError, pageArgumentsSha256, Verifier } from "./contract";
import { loadHostFiles } from "./sources";
import { call, type HostLoader, NO_HOST_FILES, preview, TOOLS, ToolError, WRITES } from "./tools";

export const PLUGIN = "share";
/** The tool name a node signs a page request under. */
const PAGE_TOOL = "tracon/ui";
const MCP_PROTOCOL = "2025-06-18";
/** A call or preview its caller context does not allow. */
const REFUSED = -32001;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body) + "\n", { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

/** An error in the admin API's own envelope, so the page reports it the same way. */
const refuse = (status: number, code: string, message: string): Response => json({ error: { code, message } }, status);

interface Message {
  id?: unknown;
  method?: unknown;
  params?: {
    protocolVersion?: unknown;
    name?: unknown;
    arguments?: unknown;
    _meta?: { tracon?: unknown };
  };
}

/** The lent token, as a client for the admin host it names, or why there is none. */
function lentClient(lent: Context["credentials"] | undefined, upstream: Upstream): ShareClient | string {
  const token = Object.values(lent ?? {}).find((c) => c.CF_ACCESS_CLIENT_ID && c.CF_ACCESS_CLIENT_SECRET);
  if (!token) return "No share credential was lent: bind one with CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to this channel.";
  // The binding may name another admin host (a second deployment, or a
  // local one while developing); otherwise it is the one the manifest declares.
  let adminUrl = upstream.adminUrl;
  if (token.SHARE_ADMIN_URL) {
    try {
      adminUrl = new URL(token.SHARE_ADMIN_URL).origin;
    } catch {
      return "The share credential's SHARE_ADMIN_URL is not a URL.";
    }
  }
  return new ShareClient({
    adminUrl,
    client: "tracon",
    clientId: token.CF_ACCESS_CLIENT_ID,
    clientSecret: token.CF_ACCESS_CLIENT_SECRET,
    fetch: upstream.fetch,
  });
}

/** The MCP side: the tools, their previews, and calls the node signed. */
async function mcp(message: Message, verifier: Verifier, upstream: Upstream, host: HostLoader): Promise<Response> {
  // A notification has no id and gets no answer.
  if (message.id === undefined || message.id === null) return new Response(null, { status: 202 });
  const answer = (result: unknown) => json({ jsonrpc: "2.0", id: message.id, result });
  const fail = (code: number, text: string, data?: unknown) =>
    json({ jsonrpc: "2.0", id: message.id, error: { code, message: text, ...(data === undefined ? {} : { data }) } });
  switch (message.method) {
    case "initialize":
      return answer({
        protocolVersion: typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : MCP_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: PLUGIN, version: "1" },
      });
    case "ping":
      return answer({});
    case "tools/list":
      return answer({ tools: TOOLS });
    case "tools/call":
    case "tracon/preview": {
      const name = message.params?.name;
      if (typeof name !== "string" || !TOOLS.some((t) => t.name === name)) return fail(-32602, `share has no tool ${String(name)}`);
      const args = message.params?.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return fail(-32602, "arguments must be an object");
      let ctx: Context & { preview_token?: string };
      try {
        ctx = await verifier.verify(message.params?._meta?.tracon, name, await callArgumentsSha256(args));
        // 7: a write runs only from a card the operator approved.
        if (message.method === "tools/call" && WRITES.has(name) && !ctx.approval_id) {
          throw new ContextError(7, `${name} runs only once the operator has approved it on a card`);
        }
      } catch (e) {
        if (!(e instanceof ContextError)) throw e;
        console.error(`refused ${String(message.method)} ${name} at check ${e.check}: ${e.message}`);
        return fail(REFUSED, `refused: ${e.message} (check ${e.check})`);
      }
      const client = lentClient(ctx.credentials, upstream);
      const asPreview = message.method === "tracon/preview";
      if (typeof client === "string") return asPreview ? fail(-32003, client) : answer(errorResult(client));
      try {
        if (asPreview) {
          if (!WRITES.has(name)) return answer({ previewable: false, summary: `${name} on share`, body: "A read: it changes nothing.", token: null });
          return answer(await preview(client, name, args as Record<string, unknown>, host));
        }
        const out = await call(client, name, args as Record<string, unknown>, ctx.preview_token, host);
        return answer({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        if (e instanceof ToolError) {
          // A preview's refusal shows on the card; a stale write fails its approval.
          if (asPreview || e.data !== undefined) return fail(e.code, e.message, e.data);
          return answer(errorResult(e.message));
        }
        if (e instanceof ShareError) {
          const text = `${e.code}: ${e.message}`;
          return asPreview ? fail(-32003, text) : answer(errorResult(text));
        }
        throw e;
      }
    }
    default:
      return fail(-32601, `share has no ${String(message.method)}`);
  }
}

const errorResult = (text: string) => ({ content: [{ type: "text", text }], isError: true });

function decodeContext(header: string | null): unknown {
  if (!header) return null;
  try {
    const padded = header.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
}

export interface Upstream {
  adminUrl: string;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
}

/**
 * The request handler, apart from the socket, so tests can call it. `host`
 * reads the operator's settings for files on this host, which are off unless
 * the channel's plugin.toml sets publish_roots.
 */
export function handler(verifier: Verifier, upstream: Upstream, host: HostLoader = NO_HOST_FILES): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/mcp") {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      let message: Message;
      try {
        message = (await req.json()) as Message;
      } catch {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } }, 400);
      }
      return mcp(message, verifier, upstream, host);
    }
    if (!url.pathname.startsWith("/api/")) return refuse(404, "not_found", "not found");

    // The request as the node signed it: its method, its path with the query, its body.
    const body = new Uint8Array(await req.arrayBuffer());
    const path = url.pathname + url.search;
    let lent: Record<string, Record<string, string>>;
    try {
      const ctx = await verifier.verify(
        decodeContext(req.headers.get("tracon-context")),
        PAGE_TOOL,
        await pageArgumentsSha256(req.method, path, body),
      );
      // Only the operator's own page asks here; agents use the tools.
      if (ctx.caller?.kind !== "operator") throw new ContextError(7, "only the operator's page may call share");
      lent = ctx.credentials ?? {};
    } catch (e) {
      if (!(e instanceof ContextError)) throw e;
      console.error(`refused a request at check ${e.check}: ${e.message}`);
      return refuse(403, "bad_context", `not a request from this node (check ${e.check})`);
    }

    const client = lentClient(lent, upstream);
    if (typeof client === "string") return refuse(503, "no_credential", client);
    const token = Object.values(lent).find((c) => c.CF_ACCESS_CLIENT_ID && c.CF_ACCESS_CLIENT_SECRET)!;
    const adminUrl = client.base;

    const headers: Record<string, string> = {
      "CF-Access-Client-Id": token.CF_ACCESS_CLIENT_ID!,
      "CF-Access-Client-Secret": token.CF_ACCESS_CLIENT_SECRET!,
      // The page's own copy of this header does not survive the node.
      "X-Share-Client": "tracon",
    };
    for (const name of ["content-type", "accept"]) {
      const value = req.headers.get(name);
      if (value) headers[name] = value;
    }
    let res: Response;
    try {
      res = await upstream.fetch(adminUrl + path, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        // An Access login redirect means the service token was not accepted.
        redirect: "manual",
      });
    } catch (e) {
      return refuse(502, "unreachable", `could not reach ${new URL(adminUrl).host}: ${(e as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      return refuse(502, "access_denied", "Cloudflare Access did not accept the service token lent to this channel");
    }

    // Only what a node passes on to the page anyway.
    const out = new Headers();
    for (const name of ["content-type", "etag"]) {
      const value = res.headers.get(name);
      if (value) out.set(name, value);
    }
    return new Response(res.body, { status: res.status, headers: out });
  };
}

export async function serve(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { socket: { type: "string" }, data: { type: "string" } } });
  const { TRACON_PLUGIN_TOKEN: token, TRACON_NODE_KEY: nodeKey, TRACON_CONTRACT: contract } = process.env;
  if (!values.socket || !values.data || !token || !nodeKey) {
    console.error("share: serve runs under Tracon, which starts it as a plugin (see the README)");
    process.exit(2);
  }
  if (contract !== "1") {
    console.error(`share: this build speaks plugin contract 1, not ${contract ?? "an unnamed one"}`);
    process.exit(2);
  }

  const data = values.data;
  try {
    unlinkSync(values.socket);
  } catch {
    // No stale socket to remove.
  }
  const server = Bun.serve({
    unix: values.socket,
    // The largest file a bundle may hold, and room for a request around it.
    maxRequestBodySize: MAX_FILE_BYTES + 64 * 1024,
    fetch: handler(
      await Verifier.fromToken(PLUGIN, token, nodeKey),
      { adminUrl: DEFAULT_ADMIN_URL, fetch: (input, init) => fetch(input, init) },
      // Read at each use, so the operator's change applies without a restart.
      () => loadHostFiles(data),
    ),
    error: (e) => {
      console.error(`request failed: ${e.message}`);
      return refuse(500, "internal", "share could not handle that request");
    },
  });
  console.error(`serving on ${values.socket}`);

  const stop = () => {
    void server.stop(true).finally(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
