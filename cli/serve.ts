// `share serve`: share as a Tracon plugin. A node starts this with a socket
// to listen on and serves the admin page (spa/) itself; the page's `api/...`
// requests arrive here, signed as the operator's, and are passed on to the
// admin host with the Access service token the node lent to that one request.
//
// So this process holds no credential: none in its environment, none on disk,
// none kept between requests. It offers no tools; the page is the plugin.
import { unlinkSync } from "node:fs";
import { parseArgs } from "node:util";
import { MAX_FILE_BYTES } from "../src/shared/limits";
import { DEFAULT_ADMIN_URL } from "./config";
import { ContextError, pageArgumentsSha256, Verifier } from "./contract";

export const PLUGIN = "share";
/** The tool name a node signs a page request under. */
const PAGE_TOOL = "tracon/ui";
const MCP_PROTOCOL = "2025-06-18";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body) + "\n", { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

/** An error in the admin API's own envelope, so the page reports it the same way. */
const refuse = (status: number, code: string, message: string): Response => json({ error: { code, message } }, status);

/** The MCP side: enough to tell a node this process is up and has no tools. */
function mcp(message: { id?: unknown; method?: unknown; params?: { protocolVersion?: unknown } }): Response {
  // A notification has no id and gets no answer.
  if (message.id === undefined || message.id === null) return new Response(null, { status: 202 });
  const answer = (result: unknown) => json({ jsonrpc: "2.0", id: message.id, result });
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
      return answer({ tools: [] });
    default:
      return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `share has no ${String(message.method)}` } });
  }
}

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

/** The request handler, apart from the socket, so tests can call it. */
export function handler(verifier: Verifier, upstream: Upstream): (req: Request) => Promise<Response> {
  return async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/mcp") {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      try {
        return mcp((await req.json()) as Parameters<typeof mcp>[0]);
      } catch {
        return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } }, 400);
      }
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
      // Only the operator's own page asks here; share offers nothing to an agent.
      if (ctx.caller?.kind !== "operator") throw new ContextError(7, "only the operator's page may call share");
      lent = ctx.credentials ?? {};
    } catch (e) {
      if (!(e instanceof ContextError)) throw e;
      console.error(`refused a request at check ${e.check}: ${e.message}`);
      return refuse(403, "bad_context", `not a request from this node (check ${e.check})`);
    }

    const token = Object.values(lent).find((c) => c.CF_ACCESS_CLIENT_ID && c.CF_ACCESS_CLIENT_SECRET);
    if (!token) {
      return refuse(
        503,
        "no_credential",
        "No share credential was lent: bind one with CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to this channel.",
      );
    }

    // The binding may name another admin host (a second deployment, or a
    // local one while developing); otherwise it is the one the manifest declares.
    let adminUrl = upstream.adminUrl;
    if (token.SHARE_ADMIN_URL) {
      try {
        adminUrl = new URL(token.SHARE_ADMIN_URL).origin;
      } catch {
        return refuse(503, "no_credential", "The share credential's SHARE_ADMIN_URL is not a URL.");
      }
    }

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
  if (!values.socket || !token || !nodeKey) {
    console.error("share: serve runs under Tracon, which starts it as a plugin (see the README)");
    process.exit(2);
  }
  if (contract !== "1") {
    console.error(`share: this build speaks plugin contract 1, not ${contract ?? "an unnamed one"}`);
    process.exit(2);
  }

  try {
    unlinkSync(values.socket);
  } catch {
    // No stale socket to remove.
  }
  const server = Bun.serve({
    unix: values.socket,
    // The largest file a bundle may hold, and room for a request around it.
    maxRequestBodySize: MAX_FILE_BYTES + 64 * 1024,
    fetch: handler(await Verifier.fromToken(PLUGIN, token, nodeKey), {
      adminUrl: DEFAULT_ADMIN_URL,
      fetch: (input, init) => fetch(input, init),
    }),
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
