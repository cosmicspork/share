// share's tools over MCP, at /mcp on the admin host. Every request has passed
// the checks in ./index, Access included.
//
// Streamable HTTP without sessions: each POST carries one JSON-RPC message and
// is answered with one JSON body. There is nothing for the server to say on
// its own, so there is no event stream to GET.
//
// A read answers at once. A write runs at once only for the Tracon node whose
// service token TRACON_CLIENT_ID names, because the node asks the operator
// before it sends one. Anyone else's waits on the admin page (./pending).
import { ShareError } from "../../cli/client";
import type { Env } from "../env";
import { MAX_MCP_BYTES } from "../shared/limits";
import { call, type Preview, preview, ToolError, TOOLS, WRITES } from "../shared/tools";
import type { Identity } from "./auth";
import { localClient } from "./client";
import { DOC_PUBLISH, DOC_TOOLS, docOp, isDocTool, previewPublish } from "./docs";
import { ApiError, error, json } from "./http";
import { hold } from "./pending";
import { type Caller, enter, spacesOf } from "./spaces";

/** The protocol revisions this speaks, newest first. They differ in nothing used here. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

const INSTRUCTIONS =
  "share publishes static sites (bundles), text (pastes) and short links at public URLs that anyone with the link can open. " +
  "Publish only what the operator means to be public. " +
  "A write may answer with state pending: it has not happened, and waits for the operator to approve it on share's own page.";

interface Message {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { protocolVersion?: unknown; name?: unknown; arguments?: unknown };
}

const errorResult = (text: string) => ({ content: [{ type: "text", text }], isError: true });

const DOC_INSTRUCTIONS = (label: string) =>
  ` It also keeps the ${label} documents, which are private: the doc_ tools read and write them, and only doc_publish makes a copy public. Search before writing a new one.`;

/**
 * The space whose documents come with the publishing tools: the one the URL
 * names (/mcp/<space>), or at /mcp a service token's only one. A person, or a
 * token with several, gets none until the URL names it.
 */
function docSpace(env: Env, who: Identity, named: string | null): Caller | null {
  if (named !== null) return enter(env, who, named, "agent");
  const mine = who.service === null ? [] : spacesOf(env, who);
  return mine.length === 1 ? enter(env, who, mine[0]!, "agent") : null;
}

export async function handleMcp(req: Request, env: Env, who: Identity, named: string | null): Promise<Response> {
  let docs: Caller | null;
  try {
    docs = docSpace(env, who, named);
  } catch (e) {
    if (e instanceof ApiError) return error(e.status, e.code, e.message);
    throw e;
  }
  const tools = docs ? [...TOOLS, ...DOC_TOOLS] : TOOLS;
  if (req.method !== "POST") {
    const res = error(405, "method_not_allowed", "POST one JSON-RPC message; there is no event stream or session here");
    res.headers.set("Allow", "POST");
    return res;
  }
  // As on the API: a type a page on another origin cannot send unasked.
  const type = (req.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return error(415, "unsupported_media_type", "send Content-Type: application/json");
  const version = req.headers.get("MCP-Protocol-Version");
  if (version !== null && !VERSIONS.includes(version)) {
    return error(400, "bad_protocol_version", `this speaks MCP ${VERSIONS.join(", ")}`);
  }

  const tooLarge = () => rpcError(null, -32600, `a call can be at most ${MAX_MCP_BYTES} bytes; publish a larger site with the share CLI`, 413);
  if (Number(req.headers.get("Content-Length") ?? 0) > MAX_MCP_BYTES) return tooLarge();
  const body = await req.arrayBuffer();
  if (body.byteLength > MAX_MCP_BYTES) return tooLarge();
  let message: Message;
  try {
    message = JSON.parse(new TextDecoder().decode(body)) as Message;
  } catch {
    return rpcError(null, -32700, "not JSON", 400);
  }
  if (typeof message !== "object" || message === null || Array.isArray(message) || typeof message.method !== "string") {
    return rpcError(null, -32600, "send one JSON-RPC request", 400);
  }
  // A notification has no id and gets no answer.
  if (message.id === undefined || message.id === null) return new Response(null, { status: 202 });

  const answer = (result: unknown) => json({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize": {
      const asked = message.params?.protocolVersion;
      return answer({
        protocolVersion: typeof asked === "string" && VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "share", version: "1" },
        instructions: INSTRUCTIONS + (docs ? DOC_INSTRUCTIONS(env.SPACES[docs.space]!.label) : ""),
      });
    }
    case "ping":
      return answer({});
    case "tools/list":
      return answer({ tools });
    case "tools/call": {
      const name = message.params?.name;
      if (typeof name !== "string" || !tools.some((t) => t.name === name)) {
        return rpcError(message.id, -32602, `share has no tool ${String(name)}`);
      }
      const args = message.params?.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return rpcError(message.id, -32602, "arguments must be an object");
      try {
        const out = docs && isDocTool(name) ? await runDoc(env, who, docs, name, args as Record<string, unknown>) : await run(env, who, name, args as Record<string, unknown>);
        return answer({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        if (e instanceof ToolError) return answer(errorResult(e.message));
        if (e instanceof ApiError) return answer(errorResult(`${e.code}: ${e.message}`));
        if (e instanceof ShareError) return answer(errorResult(`${e.code}: ${e.message}`));
        throw e;
      }
    }
    default:
      return rpcError(message.id, -32601, `share has no ${message.method}`);
  }
}

async function run(env: Env, who: Identity, name: string, args: Record<string, unknown>): Promise<unknown> {
  const client = localClient(env);
  if (!WRITES.has(name) || asksFirst(env, who)) return call(client, name, args);
  // Refuses here, to the agent, what could not be applied anyway.
  return wait(env, who, name, args, await preview(client, name, args));
}

/** A document tool. All but publishing stay private and can be undone, so they run at once. */
async function runDoc(env: Env, who: Identity, caller: Caller, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name !== DOC_PUBLISH || asksFirst(env, who)) return docOp(env, caller, name.slice("doc_".length), args, "agent");
  // The space is the caller's, whatever the arguments say it is.
  return wait(env, who, name, { ...args, space: caller.space }, await previewPublish(env, caller.space, args));
}

async function wait(env: Env, who: Identity, tool: string, args: Record<string, unknown>, shown: Preview): Promise<unknown> {
  const waiting = await hold(env, { tool, args, caller: who.email ?? who.service ?? "unnamed", preview: shown });
  return {
    state: "pending",
    id: waiting.id,
    would: waiting.summary,
    approve_at: `https://${env.ADMIN_HOST}/`,
    message: "Nothing has changed yet. Ask the operator to approve or discard this on share's page; it is dropped after 7 days.",
  };
}

/** Whether the caller is the Tracon node, which puts a write to the operator before it calls. */
function asksFirst(env: Env, who: Identity): boolean {
  const node = (env.TRACON_CLIENT_ID ?? "").trim();
  return node !== "" && who.service === node;
}

const rpcError = (id: unknown, code: number, message: string, status = 200): Response =>
  json({ jsonrpc: "2.0", id, error: { code, message } }, status);
