// share's agent tools, however they are reached: from a Tracon node, through
// `share serve` (cli/tools.ts), or from any MCP client, through the Worker's
// own /mcp (src/admin/mcp.ts). It speaks to share through the admin API's
// client and has no dependency on either runtime.
//
// `preview` says what a write would make public (or stop being), for the
// operator to read before they allow it. The allowed call is applied against
// that preview: if the item it showed has changed since, nothing is written
// and the call is refused as stale. Under a node, a publish may name files on
// the node's host by path (cli/sources.ts); the preview token then carries a
// digest of each file the card showed, and the call publishes only bytes that
// still match it.
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, MAX_FILE_BYTES, MAX_MCP_BYTES, MAX_PASTE_BYTES } from "./limits";
import { normalizePath } from "./paths";
import { type BundleFile, type CommonOptions, type Item, ShareClient, ShareError } from "../../cli/client";
import { canonical, sha256Hex } from "../../cli/contract";

/** The setting in the plugin's plugin.toml that names the directories it may read. */
export const SETTING = "publish_roots";

/** Files on the machine the tools run on, which only `share serve` has. */
export interface HostReader {
  /** The canonical path a source names, refused when it may not be read. */
  resolve(path: unknown, field: string): Promise<string>;
  size(real: string, field: string): Promise<number>;
  read(real: string, limit: number, field: string): Promise<Uint8Array>;
  walk(dir: string, field: string): Promise<{ path: string; source: string }[]>;
}

/** A path source refused: outside the roots, missing, not a regular file, too large. */
export class SourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceError";
  }
}

/** Where there is no host to read from: every path source is refused. */
export const NO_HOST: HostReader = {
  resolve: async (_path, field) => {
    throw new SourceError(`${field} names a file on a Tracon node's host, which share cannot read from here; write the content in the call`);
  },
  size: async () => 0,
  read: async () => new Uint8Array(),
  walk: async () => [],
};

/** A tool as `tools/list` gives it, and as `tracon-plugin.toml` declares it. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean>;
}

const string = (description: string) => ({ type: "string", description });
// What a call publishes, as opposed to where it goes: Tracon shows it on the
// card as written, never rendered, and does not match it against its policy's
// deny patterns, so a page that quotes a denied path or command is still asked
// rather than refused (tracon#1416).
const source = (description: string) => ({ ...string(description), "x-tracon-format": "source" });
const SLUG = string("The item's slug: the path after the public host, e.g. report for https://go.joshbowen.net/report.");
const NEW_SLUG = string(
  "The slug to publish at: 1-63 lowercase letters, digits or dashes, starting with a letter or digit. Leave it out for a random one.",
);
const TITLE = string("A title, shown in the operator's library. At most 200 characters.");
const EXPIRES = string('When it stops being served: a duration ("36h", "7d", "2w") or an ISO 8601 time. Leave it out to keep it until deleted.');
const REPLACE = {
  type: "boolean",
  description: "Overwrite the item already at slug, whatever kind it is. Without it, a slug that is taken is refused.",
};

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const SIGN_OFF = "Runs only once the operator approves this call on a card showing what it publishes.";
const FROM_HOST =
  `A path is a file on the host the Tracon node runs on, not in your sandbox, and is read only under the directories the operator lists in share's ${SETTING} setting (off unless set). ` +
  "The card shows each such file's size and SHA-256, and the approved call publishes it only if it still has that digest; if anything changed, nothing is published and you call again for a fresh card.";

export const TOOLS: ToolDefinition[] = [
  {
    name: "list",
    description:
      "List what is published on share: bundles (static sites), pastes and links, newest first, each with its public URL, title, size and expiry.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["bundle", "paste", "link"], description: "Only this kind." },
        limit: { type: "integer", minimum: 1, maximum: 1000, description: "At most this many; 200 unless you say." },
      },
    },
    annotations: read,
  },
  {
    name: "show",
    description: "One published item by slug: its kind, public URL, title, size, file count, sandbox and expiry.",
    inputSchema: { type: "object", properties: { slug: SLUG }, required: ["slug"] },
    annotations: read,
  },
  {
    name: "publish_bundle",
    description:
      "Publish a static site (HTML, CSS, JS, images) at a public URL anyone with the link can open, outside Tracon. " +
      "Use it when a page or report has to be reachable by people or tools that cannot see this session. " +
      "Give every file: index.html at the root is the page served at the URL. " +
      "Write a file's content in the call (text as written; binary files such as images and fonts base64-encoded with encoding base64), " +
      "or name it by source_path, or give source_dir to publish a whole directory. " +
      FROM_HOST +
      ` At most ${MAX_BUNDLE_FILES} files and ${MAX_BUNDLE_BYTES / 1024 / 1024} MiB. ` +
      "Pages are sandboxed unless sandbox is false: scripts run, but with no cookies, storage or same-origin requests. " +
      SIGN_OFF,
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          description: "Files of the site, each with content or a source_path. With source_dir, files beside it, at paths it does not hold.",
          items: {
            type: "object",
            properties: {
              path: string("Path inside the site, forward slashes, e.g. index.html or css/app.css."),
              content: source("The file's content: as written, or base64 with encoding base64."),
              encoding: { type: "string", enum: ["utf8", "base64"], description: "How content is written; utf8 unless you say." },
              source_path: string("In place of content: the absolute path of a regular file on the node's host, under a publish root."),
            },
            required: ["path"],
          },
        },
        source_dir: string(
          "The absolute path of a directory on the node's host, under a publish root, published as the site: every regular file under it at its path relative to it, skipping dotfiles and symlinks. It needs index.html at its top.",
        ),
        slug: NEW_SLUG,
        title: TITLE,
        expires: EXPIRES,
        sandbox: {
          type: "boolean",
          description: "Serve the pages sandboxed (the default). false only for pages you wrote and the operator trusts.",
        },
        replace: REPLACE,
      },
    },
    annotations: write,
  },
  {
    name: "publish_paste",
    description:
      "Publish text or Markdown at a public URL anyone with the link can read, outside Tracon; /raw beside it serves it as plain text. " +
      "Give the text as content, or name a UTF-8 text file by source_path. " +
      FROM_HOST +
      ` At most ${MAX_PASTE_BYTES / 1024 / 1024} MiB. ` +
      SIGN_OFF,
    inputSchema: {
      type: "object",
      properties: {
        content: source("The text."),
        source_path: string("In place of content: the absolute path of a text file on the node's host, under a publish root."),
        content_type: string(
          "A text/* media type: text/markdown renders as Markdown; text/plain unless you say, or text/markdown for a source_path ending .md.",
        ),
        slug: NEW_SLUG,
        title: TITLE,
        expires: EXPIRES,
        replace: REPLACE,
      },
    },
    annotations: write,
  },
  {
    name: "publish_link",
    description: "Publish a short public link that redirects to an http(s) URL. " + SIGN_OFF,
    inputSchema: {
      type: "object",
      properties: {
        url: string("Where the link goes: an absolute http or https URL."),
        slug: NEW_SLUG,
        title: TITLE,
        expires: EXPIRES,
        replace: REPLACE,
      },
      required: ["url"],
    },
    annotations: write,
  },
  {
    name: "update",
    description:
      "Change a published item's title, expiry or (for a bundle) sandbox, keeping its content and URL. Give only what changes. " + SIGN_OFF,
    inputSchema: {
      type: "object",
      properties: {
        slug: SLUG,
        title: string('Its new title; "" removes it.'),
        expires: string('When it stops being served: a duration ("7d"), an ISO 8601 time, or "never".'),
        sandbox: { type: "boolean", description: "Bundles only: serve its pages sandboxed or not." },
      },
      required: ["slug"],
    },
    annotations: write,
  },
  {
    name: "delete",
    description: "Delete a published item: its URL stops working at once and its content is removed. " + SIGN_OFF,
    inputSchema: { type: "object", properties: { slug: SLUG }, required: ["slug"] },
    annotations: write,
  },
];

const WORKER_SIGN_OFF =
  "Unless share is set to trust your client, this waits on share's own page for the operator to approve it, and answers with state pending.";

/**
 * The same tools as the Worker's /mcp offers them. There is no node's host to
 * read from there, so a publish is written wholly in the call and the
 * arguments that name a path are left out.
 */
export const WORKER_TOOLS: ToolDefinition[] = TOOLS.map((tool) => {
  const definition = structuredClone(tool);
  definition.description = tool.description.replace(SIGN_OFF, WORKER_SIGN_OFF);
  const { properties } = definition.inputSchema as { properties: Record<string, any> };
  if (tool.name === "publish_bundle") {
    definition.description =
      "Publish a static site (HTML, CSS, JS, images) at a public URL anyone with the link can open. " +
      "Give every file with its content: text as written; binary files such as images and fonts base64-encoded with encoding base64. " +
      "index.html at the root is the page served at the URL. " +
      `At most ${MAX_BUNDLE_FILES} files, and ${MAX_MCP_BYTES / 1024 / 1024} MiB for the whole call. ` +
      "Pages are sandboxed unless sandbox is false: scripts run, but with no cookies, storage or same-origin requests. " +
      WORKER_SIGN_OFF;
    delete properties.source_dir;
    properties.files.description = "Files of the site, each with its content.";
    delete properties.files.items.properties.source_path;
    properties.files.items.required = ["path", "content"];
    definition.inputSchema.required = ["files"];
  }
  if (tool.name === "publish_paste") {
    definition.description =
      "Publish text or Markdown at a public URL anyone with the link can read; /raw beside it serves it as plain text. " +
      `At most ${MAX_PASTE_BYTES / 1024 / 1024} MiB. ` +
      WORKER_SIGN_OFF;
    delete properties.source_path;
    properties.content_type.description = "A text/* media type: text/markdown renders as Markdown; text/plain unless you say.";
    definition.inputSchema.required = ["content"];
  }
  return definition;
});

/** The tools that change something: each needs the operator's approval. */
export const WRITES: ReadonlySet<string> = new Set(TOOLS.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name));

/** A refusal the agent can act on: bad arguments, a taken slug. */
export class ToolError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

const invalid = (message: string) => new ToolError(-32602, message);
/** What jira-review uses for a write the plugin would refuse, so the card shows it. */
const REFUSED = -32003;
export const STALE = -32002;

type Args = Record<string, unknown>;

function optionalString(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalid(`${key} must be a string`);
  return value;
}

function optionalBool(args: Args, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw invalid(`${key} must be true or false`);
  return value;
}

function requiredString(args: Args, key: string): string {
  const value = optionalString(args, key);
  if (value === undefined || value === "") throw invalid(`${key} is required`);
  return value;
}

/** `expires` as the admin API takes it. "never" only where `never` is allowed. */
function expiry(value: string | undefined, never: boolean): { expires_in?: string; expires_at?: string | null } {
  if (value === undefined) return {};
  const text = value.trim();
  if (never && text.toLowerCase() === "never") return { expires_at: null };
  if (/^\d+[smhdw]$/.test(text)) return { expires_in: text };
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) throw invalid(`expires must be a duration like "7d" or an ISO 8601 time${never ? ', or "never"' : ""}`);
  return { expires_at: new Date(ms).toISOString() };
}

function common(args: Args): CommonOptions {
  const slug = optionalString(args, "slug");
  const title = optionalString(args, "title");
  return {
    ...(slug ? { slug } : {}),
    ...(title ? { title } : {}),
    ...(expiry(optionalString(args, "expires"), false) as Pick<CommonOptions, "expires_in" | "expires_at">),
    ...(optionalBool(args, "replace") ? { replace: true } : {}),
  };
}

/** A host file that cannot be published, refused as the plugin's decision, so the card shows why. */
async function fromHost<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (e) {
    if (e instanceof SourceError) throw new ToolError(REFUSED, e.message);
    if ((e as { code?: unknown }).code) throw new ToolError(REFUSED, (e as Error).message);
    throw e;
  }
}

interface DecodedFile {
  path: string;
  bytes: Uint8Array;
  sha256: string;
  /** The canonical path it was read from on the node's host; absent when it was written in the call. */
  source?: string;
}

/** A bundle file as planned: inline bytes, or a host file and the size it had when resolved. */
interface Planned {
  path: string;
  size: number;
  bytes?: Uint8Array;
  source?: string;
  field: string;
}

function decodeInline(path: string, content: unknown, encoding: unknown): Uint8Array {
  if (typeof content !== "string") throw invalid(`${path}: content must be a string`);
  if (encoding === "base64") {
    try {
      return Uint8Array.from(atob(content.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
    } catch {
      throw invalid(`${path}: content is not base64`);
    }
  }
  if (encoding === "utf8") return new TextEncoder().encode(content);
  throw invalid(`${path}: encoding must be utf8 or base64`);
}

/**
 * A bundle's files, checked as the commit checks them, before anything is
 * sent. Host files are resolved and sized first, and read only once the
 * count and sizes are known to fit.
 */
async function bundleFiles(args: Args, host: HostReader): Promise<DecodedFile[]> {
  const files = args.files ?? [];
  const dir = args.source_dir ?? undefined;
  if (!Array.isArray(files)) throw invalid("files must list the site's files");
  if (files.length === 0 && dir === undefined) throw invalid("files must list the site's files, or source_dir name a directory of them");
  if (files.length > MAX_BUNDLE_FILES) throw invalid(`${files.length} files; a bundle can have at most ${MAX_BUNDLE_FILES}`);

  const planned: Planned[] = [];
  for (const [i, file] of files.entries()) {
    if (typeof file !== "object" || file === null) throw invalid(`files[${i}] must be an object`);
    const { path, content, encoding } = file as Args;
    const source_path = (file as Args).source_path ?? undefined;
    if (typeof path !== "string" || normalizePath(path) === null) throw invalid(`files[${i}].path cannot be published: ${String(path)}`);
    if (source_path === undefined) {
      const bytes = decodeInline(path, content, encoding ?? "utf8");
      planned.push({ path, size: bytes.byteLength, bytes, field: path });
      continue;
    }
    if (content != null || encoding != null) throw invalid(`${path}: give content or source_path, not both`);
    const field = `files[${i}].source_path`;
    const source = await fromHost(host.resolve(source_path, field));
    planned.push({ path, size: await fromHost(host.size(source, field)), source, field });
  }
  if (dir !== undefined) {
    const root = await fromHost(host.resolve(dir, "source_dir"));
    for (const found of await fromHost(host.walk(root, "source_dir"))) {
      const field = `source_dir ${found.path}`;
      if (normalizePath(found.path) === null) throw new ToolError(REFUSED, `${field}: the name cannot be published`);
      planned.push({ path: found.path, size: await fromHost(host.size(found.source, field)), source: found.source, field });
    }
  }

  if (planned.length > MAX_BUNDLE_FILES) throw invalid(`${planned.length} files; a bundle can have at most ${MAX_BUNDLE_FILES}`);
  const seen = new Set<string>();
  let total = 0;
  for (const f of planned) {
    if (seen.has(f.path)) throw invalid(`${f.path} is listed twice`);
    seen.add(f.path);
    if (f.size > MAX_FILE_BYTES) throw invalid(`${f.path} is larger than ${MAX_FILE_BYTES} bytes`);
    total += f.size;
  }
  if (!seen.has("index.html")) throw invalid("a bundle needs index.html at its root");
  if (total > MAX_BUNDLE_BYTES) throw invalid(`${total} bytes; a bundle can be at most ${MAX_BUNDLE_BYTES}`);

  const out: DecodedFile[] = [];
  total = 0;
  for (const f of planned) {
    const bytes = f.bytes ?? (await fromHost(host.read(f.source!, MAX_FILE_BYTES, f.field)));
    total += bytes.byteLength;
    out.push({ path: f.path, bytes, sha256: await sha256Hex(bytes), ...(f.source ? { source: f.source } : {}) });
  }
  // A host file may have grown between its size and its read.
  if (total > MAX_BUNDLE_BYTES) throw invalid(`${total} bytes; a bundle can be at most ${MAX_BUNDLE_BYTES}`);
  return out;
}

interface Paste {
  content: string;
  type: string | undefined;
  bytes: number;
  sha256?: string;
  source?: string;
}

async function pasteContent(args: Args, host: HostReader): Promise<Paste> {
  const { content } = args;
  const source_path = args.source_path ?? undefined;
  const type = optionalString(args, "content_type") || undefined;
  if (source_path !== undefined) {
    if (content != null) throw invalid("give content or source_path, not both");
    const source = await fromHost(host.resolve(source_path, "source_path"));
    const bytes = await fromHost(host.read(source, MAX_PASTE_BYTES, "source_path"));
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      throw new ToolError(REFUSED, `source_path: ${source} is not UTF-8 text`);
    }
    const markdown = /\.(md|markdown)$/i.test(source) ? "text/markdown" : undefined;
    return { content: text, type: type ?? markdown, bytes: bytes.byteLength, sha256: await sha256Hex(bytes), source };
  }
  if (typeof content !== "string") throw invalid("content must be a string");
  const bytes = new TextEncoder().encode(content).byteLength;
  if (bytes > MAX_PASTE_BYTES) throw invalid(`a paste can be at most ${MAX_PASTE_BYTES} bytes`);
  return { content, type, bytes };
}

/**
 * What the card binds the host files to: one digest over each one's served
 * path, source, size and SHA-256, so the preview token stays small whatever
 * the count. null when nothing was read from the host.
 */
async function sourcesDigest(files: { path: string; source?: string; sha256?: string; bytes: number }[]): Promise<string | null> {
  const read = files.filter((f) => f.source !== undefined);
  if (read.length === 0) return null;
  return sha256Hex(canonical(read.map((f) => ({ path: f.path, sha256: f.sha256!, size: f.bytes, source: f.source! }))));
}

const bundleSources = (files: DecodedFile[]) => sourcesDigest(files.map((f) => ({ ...f, bytes: f.bytes.byteLength })));
const pasteSources = (paste: Paste) => sourcesDigest([{ path: "", source: paste.source, sha256: paste.sha256, bytes: paste.bytes }]);

function linkTarget(args: Args): string {
  const url = requiredString(args, "url");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid("url is not an absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw invalid("only http and https URLs can be linked");
  return parsed.href;
}

/** The item at `slug`, or null when there is none. */
async function current(client: ShareClient, slug: string): Promise<Item | null> {
  try {
    return await client.get(slug);
  } catch (e) {
    if (e instanceof ShareError && e.status === 404) return null;
    throw e;
  }
}

/**
 * What an approved call is applied against: the item as the preview saw it,
 * and the digest of the host files it showed. null when there is neither: a
 * new item at a random slug, written wholly in the call.
 */
function tokenOf(slug: string | undefined, item: Item | null, sources: string | null = null): string | null {
  const bound = sources === null ? {} : { sources };
  if (!slug) return sources === null ? null : canonical(bound);
  return canonical(item ? { slug, updated_at: item.updated_at, version: item.version, ...bound } : { slug, absent: true, ...bound });
}

/** The token a write would be checked against now. */
async function stateToken(client: ShareClient, args: Args, sources: string | null): Promise<string | null> {
  const slug = optionalString(args, "slug");
  return tokenOf(slug || undefined, slug ? await current(client, slug) : null, sources);
}

/** The host-file digest a token carries, if it carries one. */
function sourcesIn(token: string): string | null {
  try {
    const parsed = JSON.parse(token) as { sources?: unknown };
    return typeof parsed.sources === "string" ? parsed.sources : null;
  } catch {
    return null;
  }
}

const size = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

const when = (iso: string | null | undefined): string => (iso ? iso.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC") : "never");

function expiresLine(args: Args): string {
  const e = expiry(optionalString(args, "expires"), false);
  if (e.expires_in) return `Expires in ${e.expires_in}.`;
  if (e.expires_at) return `Expires at ${when(e.expires_at)}.`;
  return "Never expires: it stays until deleted.";
}

/** A fenced block that the text cannot close early. */
function fenced(text: string, lang = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

function excerpt(text: string, lines = 40, chars = 4000): string {
  const kept = text.split("\n").slice(0, lines).join("\n").slice(0, chars);
  return kept.length < text.length ? `${kept}\n…` : kept;
}

export interface Preview {
  previewable: boolean;
  summary: string;
  body: string;
  token: string | null;
  changes?: { field: string; kind: string; before: string | null; after: string; argument?: string }[];
}

/** Where it would land, and what it would overwrite. */
async function target(
  client: ShareClient,
  kind: string,
  args: Args,
  sources: string | null = null,
): Promise<{ where: string; lines: string[]; token: string | null }> {
  const slug = optionalString(args, "slug");
  if (!slug) return { where: `a new ${kind} at a random slug`, lines: [], token: tokenOf(undefined, null, sources) };
  const existing = await current(client, slug);
  if (existing && !optionalBool(args, "replace")) {
    throw new ToolError(REFUSED, `${slug} is taken by a ${existing.kind} (${existing.url}); call again with replace to overwrite it`);
  }
  if (!existing) return { where: `${kind} ${slug}`, lines: [], token: tokenOf(slug, null, sources) };
  return {
    where: `${kind} ${slug}, replacing a ${existing.kind}`,
    lines: [
      `**Replaces** the ${existing.kind} at ${existing.url}${existing.title ? ` ("${existing.title}")` : ""}, published ${when(existing.created_at)}. Its content is deleted.`,
    ],
    token: tokenOf(slug, existing, sources),
  };
}

/** A table cell's code span: a pipe would end the cell, a backtick the span. */
const cell = (text: string): string => {
  const escaped = text.replace(/\|/g, "\\|");
  return escaped.includes("`") ? `\`\` ${escaped} \`\`` : `\`${escaped}\``;
};

const FROM_HOST_LINE =
  "Files with a source are read from the node's host. The approved call reads them again and publishes nothing unless each still has the SHA-256 shown here.";

const PUBLIC = "Anyone with the link can open it, without signing in.";

/** `tracon/preview` for a write: what would be published, changed or removed. A pure read. */
export async function preview(client: ShareClient, name: string, args: Args, host: HostReader = NO_HOST): Promise<Preview> {
  switch (name) {
    case "publish_bundle": {
      const files = await bundleFiles(args, host);
      common(args);
      const sandbox = optionalBool(args, "sandbox") ?? true;
      const total = files.reduce((n, f) => n + f.bytes.byteLength, 0);
      const sources = await bundleSources(files);
      const { where, lines, token } = await target(client, "bundle", args, sources);
      const index = new TextDecoder().decode(files.find((f) => f.path === "index.html")!.bytes);
      const table =
        sources === null
          ? ["| File | Size |", "|---|---|", ...files.map((f) => `| ${cell(f.path)} | ${size(f.bytes.byteLength)} |`)]
          : [
              FROM_HOST_LINE,
              "",
              "| File | Source | Size | SHA-256 |",
              "|---|---|---|---|",
              ...files.map(
                (f) => `| ${cell(f.path)} | ${f.source ? cell(f.source) : "in the call"} | ${f.bytes.byteLength} B | ${cell(f.sha256)} |`,
              ),
            ];
      return {
        previewable: true,
        summary: `publish ${where}: ${files.length} file(s), ${size(total)}`,
        body: [
          `Publishes a static site at a public URL. ${PUBLIC}`,
          ...lines,
          optionalString(args, "title") ? `Title: ${optionalString(args, "title")}` : "",
          expiresLine(args),
          sandbox
            ? "Sandboxed: its scripts run without cookies, storage or same-origin requests."
            : "**Not sandboxed**: its scripts run with the content host's own origin.",
          "",
          ...table,
          "",
          "`index.html`:",
          "",
          fenced(excerpt(index), "html"),
        ]
          .filter((l, i, all) => l !== "" || all[i - 1] !== "")
          .join("\n"),
        token,
      };
    }
    case "publish_paste": {
      const paste = await pasteContent(args, host);
      common(args);
      const type = paste.type || "text/plain";
      const sources = await pasteSources(paste);
      const { where, lines, token } = await target(client, "paste", args, sources);
      const from = paste.source
        ? [`Read from ${cell(paste.source)} on the node's host: ${paste.bytes} B, SHA-256 ${cell(paste.sha256!)}.`, "The approved call reads it again and publishes nothing unless it still has this SHA-256."]
        : [];
      return {
        previewable: true,
        summary: `publish ${where}: ${size(paste.bytes)} of ${type}`,
        body: [`Publishes this text at a public URL. ${PUBLIC}`, ...lines, ...from, expiresLine(args), "", fenced(excerpt(paste.content, 80, 8000))].join(
          "\n",
        ),
        token,
      };
    }
    case "publish_link": {
      const url = linkTarget(args);
      common(args);
      const { where, lines, token } = await target(client, "link", args);
      return {
        previewable: true,
        summary: `publish ${where} to ${url}`,
        body: [`Publishes a public short link that redirects to <${url}>. ${PUBLIC}`, ...lines, expiresLine(args)].join("\n\n"),
        token,
      };
    }
    case "update": {
      const slug = requiredString(args, "slug");
      const item = await current(client, slug);
      if (!item) throw new ToolError(REFUSED, `nothing is published at ${slug}`);
      const changes: NonNullable<Preview["changes"]> = [];
      const title = optionalString(args, "title");
      if (title !== undefined && (title || null) !== item.title) {
        changes.push({ field: "title", kind: "text", before: item.title, after: title, argument: "title" });
      }
      const e = expiry(optionalString(args, "expires"), true);
      if (e.expires_in !== undefined || (e.expires_at !== undefined && e.expires_at !== item.expires_at)) {
        const after = e.expires_in ? `in ${e.expires_in}` : when(e.expires_at);
        changes.push({ field: "expires", kind: "text", before: when(item.expires_at), after, argument: "expires" });
      }
      const sandbox = optionalBool(args, "sandbox");
      if (sandbox !== undefined) {
        if (item.kind !== "bundle") throw invalid("sandbox only applies to bundles");
        if (sandbox !== item.sandbox) {
          changes.push({ field: "sandbox", kind: "text", before: String(item.sandbox), after: String(sandbox) });
        }
      }
      if (changes.length === 0) throw new ToolError(REFUSED, `the call changes nothing on ${slug}`);
      return {
        previewable: true,
        summary: `update ${item.kind} ${slug}`,
        body: [
          `Changes ${item.url}; its content and URL stay.`,
          "",
          ...changes.map((c) => `- ${c.field}: ${c.before || "none"} → ${c.after || "none"}`),
          sandbox === false ? "\n**Not sandboxed** after this: its scripts run with the content host's own origin." : "",
        ].join("\n"),
        token: tokenOf(slug, item),
        changes,
      };
    }
    case "delete": {
      const slug = requiredString(args, "slug");
      const item = await current(client, slug);
      if (!item) throw new ToolError(REFUSED, `nothing is published at ${slug}`);
      return {
        previewable: true,
        summary: `delete ${item.kind} ${slug}`,
        body: [
          `Deletes ${item.url}${item.title ? ` ("${item.title}")` : ""}: the URL stops working at once and its content is removed.`,
          `A ${item.kind}${item.kind === "bundle" ? ` of ${item.file_count} file(s)` : ""}, ${size(item.size)}, published ${when(item.created_at)}.`,
        ].join("\n\n"),
        token: tokenOf(slug, item),
      };
    }
    default:
      throw new ToolError(-32602, `${name} changes nothing to preview`);
  }
}

/** Fields of an item worth telling an agent. */
const shown = (item: Item) => ({
  slug: item.slug,
  kind: item.kind,
  url: item.url,
  title: item.title,
  ...(item.kind === "link" ? { target: item.target } : {}),
  ...(item.kind === "paste" ? { content_type: item.content_type } : {}),
  ...(item.kind === "bundle" ? { file_count: item.file_count, sandbox: item.sandbox } : {}),
  size: item.size,
  created_at: item.created_at,
  updated_at: item.updated_at,
  expires_at: item.expires_at,
  expired: item.expired,
});

/**
 * A `tools/call`. `previewToken` is the token of the card the operator
 * approved, when there was one: a write is applied only while the item it
 * names is as the card showed it.
 */
export async function call(
  client: ShareClient,
  name: string,
  args: Args,
  previewToken?: string,
  host: HostReader = NO_HOST,
): Promise<unknown> {
  // A publish's content is read before the check, and what is checked is
  // what is sent: a host file is read once, here, and its bytes are both
  // hashed against the card and uploaded.
  let files: DecodedFile[] | undefined;
  let paste: Paste | undefined;
  let sources: string | null = null;
  if (name === "publish_bundle") sources = await bundleSources((files = await bundleFiles(args, host)));
  if (name === "publish_paste") sources = await pasteSources((paste = await pasteContent(args, host)));
  if (sources !== null && previewToken === undefined) {
    throw new ToolError(
      REFUSED,
      "files named by path are published only from a card that previewed their digests, and this approval carries no preview; nothing was published.",
    );
  }
  if (WRITES.has(name) && previewToken !== undefined && (await stateToken(client, args, sources)) !== previewToken) {
    const message =
      sources !== null && sourcesIn(previewToken) !== sources
        ? "a file named by path is not what the card showed (its digest, size or the set of files differs); nothing was published. Call again for a fresh card."
        : "the item has changed since the card was shown; nothing was written. Call again for a fresh card.";
    throw new ToolError(STALE, message, { stale: true });
  }
  switch (name) {
    case "list": {
      const kind = optionalString(args, "kind");
      if (kind !== undefined && !["bundle", "paste", "link"].includes(kind)) throw invalid("kind must be bundle, paste or link");
      const limit = args.limit;
      if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > 1000)) {
        throw invalid("limit must be a whole number from 1 to 1000");
      }
      const items = await client.list({ kind: kind as Item["kind"] | undefined, limit: limit as number | undefined });
      return { items: items.map(shown) };
    }
    case "show":
      return shown(await client.get(requiredString(args, "slug")));
    case "publish_bundle": {
      const upload: BundleFile[] = files!.map((f) => ({ path: f.path, body: f.bytes }));
      const sandbox = optionalBool(args, "sandbox");
      return shown(await client.publishBundle(upload, { ...common(args), ...(sandbox === undefined ? {} : { sandbox }) }));
    }
    case "publish_paste": {
      const { content, type } = paste!;
      return shown(await client.createPaste({ ...common(args), content, ...(type ? { content_type: type } : {}) }));
    }
    case "publish_link":
      return shown(await client.createLink({ ...common(args), url: linkTarget(args) }));
    case "update": {
      const slug = requiredString(args, "slug");
      const title = optionalString(args, "title");
      const sandbox = optionalBool(args, "sandbox");
      const changes = {
        ...(title === undefined ? {} : { title: title || null }),
        ...expiry(optionalString(args, "expires"), true),
        ...(sandbox === undefined ? {} : { sandbox }),
      };
      if (Object.keys(changes).length === 0) throw invalid("give title, expires or sandbox to change");
      return shown(await client.patch(slug, changes));
    }
    case "delete": {
      const slug = requiredString(args, "slug");
      await client.remove(slug);
      return { deleted: slug };
    }
    default:
      throw new ToolError(-32602, `share has no tool ${name}`);
  }
}
