// share's tools over MCP, at /mcp on the admin host. Every request has passed
// the checks in ./index, Access included.
//
// Streamable HTTP without sessions: each POST carries one JSON-RPC message and
// is answered with one JSON body. There is nothing for the server to say on
// its own, so there is no event stream to GET.
//
// A read answers at once. A write runs only for the Tracon node whose service
// token TRACON_CLIENT_ID names, because the node asks the operator before it
// sends one (but for upload_start, which publishes nothing and need not be asked about). Anyone else's is refused: share asks nobody itself, so that the
// operator is asked in one place.
//
// For the card the node asks with, `tracon/preview` says what a write would do
// (a node asks it where the server's entry sets `preview`). The approved call
// brings that preview's token back, and is applied only against what it showed.
import { ShareError } from "../shared/client";
import type { Env } from "../env";
import { MAX_MCP_BYTES } from "../shared/limits";
import { call, type Preview, preview, REFUSED, ToolError, TOOLS, WRITES } from "../shared/tools";
import type { Identity } from "./auth";
import { localClient } from "./client";
import { DOC_TOOLS, DOC_WRITES, docOp, docWrite, isDocTool, previewDoc } from "./docs";
import { editBundle, previewEdit } from "./edit";
import { ApiError, error, json } from "./http";
import { readItem } from "./read";
import { type Caller, enter, spacesOf } from "./spaces";
import { previewUpload, publishUpload, startUpload } from "./uploads";

/** The protocol revisions this speaks, newest first. They differ in nothing used here. */
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

const INSTRUCTIONS =
  "share publishes static sites (bundles), text (pastes) and short links at public URLs that anyone with the link can open. " +
  "Publish only what the operator means to be public. " +
  "A write runs only when it is called through the operator's Tracon node, which asks them first. From any other client it is refused, and nothing waits.";

interface Message {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { protocolVersion?: unknown; name?: unknown; arguments?: unknown; _meta?: { tracon?: { preview_token?: unknown } } };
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

  const tooLarge = () => rpcError(null, -32600, `a call can be at most ${MAX_MCP_BYTES} bytes; send a larger site as a zip, with upload_start`, 413);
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
      const shown = message.params?._meta?.tracon?.preview_token;
      const token = typeof shown === "string" ? shown : undefined;
      try {
        const out =
          docs && isDocTool(name) ? await runDoc(env, who, docs, name, args as Record<string, unknown>, token) : await run(env, who, name, args as Record<string, unknown>, token);
        return answer({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        // What the card showed has moved: the node reads `data.stale`, and asks again.
        if (e instanceof ToolError && e.data !== undefined) return rpcError(message.id, e.code, e.message, 200, e.data);
        if (e instanceof ToolError) return answer(errorResult(e.message));
        if (e instanceof ApiError) return answer(errorResult(`${e.code}: ${e.message}`));
        if (e instanceof ShareError) return answer(errorResult(`${e.code}: ${e.message}`));
        throw e;
      }
    }
    case "tracon/preview": {
      const name = message.params?.name;
      if (typeof name !== "string" || !tools.some((t) => t.name === name)) {
        return rpcError(message.id, -32602, `share has no tool ${String(name)}`);
      }
      const args = message.params?.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) return rpcError(message.id, -32602, "arguments must be an object");
      try {
        return answer(bounded(await show(env, docs, name, args as Record<string, unknown>)));
      } catch (e) {
        // A write that would be refused: the card says so in place of a preview.
        if (e instanceof ToolError) return rpcError(message.id, e.code, e.message);
        if (e instanceof ApiError || e instanceof ShareError) return rpcError(message.id, REFUSED, `${e.code}: ${e.message}`);
        throw e;
      }
    }
    default:
      return rpcError(message.id, -32601, `share has no ${message.method}`);
  }
}

async function run(env: Env, who: Identity, name: string, args: Record<string, unknown>, token?: string): Promise<unknown> {
  if (WRITES.has(name)) asked(env, who);
  if (name === "read") return readItem(env, args);
  if (name === "bundle_edit") return editBundle(env, args, token);
  if (name === "upload_start") return startUpload(env, args);
  if (name === "publish_upload") return publishUpload(env, args, token);
  return call(localClient(env), name, args, token);
}

/** What a call would do. A pure read, so anyone who can call the tool may ask. */
async function show(env: Env, docs: Caller | null, name: string, args: Record<string, unknown>): Promise<Preview> {
  if (docs && isDocTool(name)) {
    if (DOC_WRITES.has(name)) return previewDoc(env, docs.space, name, args);
  } else if (name === "bundle_edit") return previewEdit(env, args);
  else if (name === "publish_upload") return previewUpload(env, args);
  else if (name === "upload_start") return { previewable: false, summary: "upload_start: a one-time link to send a zip to", body: "It publishes nothing.", token: null };
  else if (WRITES.has(name)) return preview(localClient(env), name, args);
  return { previewable: false, summary: `${name}: a read`, body: "A read: it changes nothing.", token: null };
}

/** A card takes 256 KiB of preview. Past that the node would refuse the answer, and the card could not be allowed. */
const MAX_PREVIEW_BYTES = 200 * 1024;
const CUT = "\n\n… The rest is not shown here: the call is too large for a card. Its exact arguments are on the card.";

function bounded(shown: Preview): Preview {
  const bytes = new TextEncoder().encode(shown.body);
  if (bytes.byteLength <= MAX_PREVIEW_BYTES) return shown;
  // Cut on a character, and close a code block the cut left open.
  const kept = new TextDecoder().decode(bytes.slice(0, MAX_PREVIEW_BYTES)).replace(/\uFFFD+$/, "");
  const fences = [...kept.matchAll(/^(`{3,})/gm)];
  const open = fences.length % 2 === 1 ? `\n${fences[fences.length - 1]![1]}` : "";
  const { changes: _dropped, ...rest } = shown;
  return { ...rest, body: kept + open + CUT };
}

/** A document tool, in the caller's space. */
async function runDoc(env: Env, who: Identity, caller: Caller, name: string, args: Record<string, unknown>, token?: string): Promise<unknown> {
  if (!DOC_WRITES.has(name)) return docOp(env, caller, name.slice("doc_".length), args, "agent");
  asked(env, who);
  return docWrite(env, caller, name, args, token);
}

/** Refuse a write nobody is known to have been asked about. A person's own MCP client is an agent too. */
function asked(env: Env, who: Identity): void {
  if (asksFirst(env, who)) return;
  throw new ToolError(
    REFUSED,
    "share takes a write over MCP only from the Tracon node, which asks the operator first; nothing was changed. " +
      "Call this tool through Tracon, or leave it to the operator, who can do it on share's own page.",
  );
}

/** Whether the caller is the Tracon node, which puts a write to the operator before it calls. */
function asksFirst(env: Env, who: Identity): boolean {
  const node = (env.TRACON_CLIENT_ID ?? "").trim();
  return node !== "" && who.service === node;
}

const rpcError = (id: unknown, code: number, message: string, status = 200, data?: unknown): Response =>
  json({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } }, status);
