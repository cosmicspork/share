// share's agent tools, as the Worker's /mcp offers them (src/admin/mcp.ts).
// They speak to share through the admin API's client, but for those that work
// on stored files themselves: `read`, `bundle_edit`, `upload_start` and
// `publish_upload` (src/admin/read.ts, edit.ts and uploads.ts).
//
// `preview` says what a write would make public (or stop being), for the
// operator to read before they allow it. The allowed call is applied against
// that preview: if the item it showed has changed since, nothing is written
// and the call is refused as stale.
import { bundleProblem } from "./bundle";
import { MAX_BUNDLE_FILES, MAX_EDITS, MAX_MCP_BYTES, MAX_PASTE_BYTES, MAX_READ_BYTES, MAX_UPLOAD_BYTES } from "./limits";
import { normalizePath } from "./paths";
import { type BundleFile, type CommonOptions, type Item, ShareClient, ShareError } from "./client";

/** A tool as `tools/list` gives it. */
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
export const SIGN_OFF =
  "It runs only when called through the operator's Tracon node, which asks them first; from any other client it is refused.";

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
    description: "One published item by slug: its kind, public URL, title, size and expiry, and a bundle's version, file count and sandbox.",
    inputSchema: { type: "object", properties: { slug: SLUG }, required: ["slug"] },
    annotations: read,
  },
  {
    name: "read",
    description:
      "What a published item holds, as it is stored. A bundle's slug alone lists its files, and with path gives one of them; " +
      "a paste gives its source, and a link its target. " +
      "content is as publish_bundle and publish_paste take it: text as utf8, anything else as base64. " +
      `At most ${MAX_READ_BYTES / 1024} KiB comes at once. While there is a next_offset, call again with it as offset and join the contents in order; ` +
      "if version changes on the way, the item was changed: start again. " +
      "To change a bundle, pass its version to bundle_edit as if_version.",
    inputSchema: {
      type: "object",
      properties: {
        slug: SLUG,
        path: string("Bundles only: a file to read, as the list gives its path, e.g. css/app.css. Leave it out to list the files."),
        offset: { type: "integer", minimum: 0, description: "Where to go on from in a long file or paste: the next_offset of the part before." },
      },
      required: ["slug"],
    },
    annotations: read,
  },
  {
    name: "publish_bundle",
    description:
      "Publish a static site (HTML, CSS, JS, images) at a public URL anyone with the link can open. " +
      "Give every file with its content: text as written; binary files such as images and fonts base64-encoded with encoding base64. " +
      "index.html at the root is the page served at the URL. " +
      `At most ${MAX_BUNDLE_FILES} files, and ${MAX_MCP_BYTES / 1024 / 1024} MiB for the whole call. ` +
      "For files that are on a disk, upload_start takes a zip of them instead. " +
      "Pages are sandboxed unless sandbox is false: scripts run, but with no cookies, storage or same-origin requests. " +
      SIGN_OFF,
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          description: "Files of the site, each with its content.",
          items: {
            type: "object",
            properties: {
              path: string("Path inside the site, forward slashes, e.g. index.html or css/app.css."),
              content: source("The file's content: as written, or base64 with encoding base64."),
              encoding: { type: "string", enum: ["utf8", "base64"], description: "How content is written; utf8 unless you say." },
            },
            required: ["path", "content"],
          },
        },
        slug: NEW_SLUG,
        title: TITLE,
        expires: EXPIRES,
        sandbox: {
          type: "boolean",
          description: "Serve the pages sandboxed (the default). false only for pages you wrote and the operator trusts.",
        },
        replace: REPLACE,
      },
      required: ["files"],
    },
    annotations: write,
  },
  {
    name: "upload_start",
    description:
      "Get a one-time link to send a zip of a static site to, from a shell that has its files: the way to publish one that is large or has binary files without writing it out in a call. " +
      "Zip the files with index.html at the zip's root, give the zip's size and SHA-256 here, and within 15 minutes send it: curl --fail-with-body -T site.zip <url>. " +
      "The answer lists the files, or says what is wrong, and the link can then be used again. Nothing is public until publish_upload, within a day. " +
      "Keep the url to yourself: whoever has it can send the zip. " +
      "It runs only when called through the operator's Tracon node; from any other client it is refused.",
    inputSchema: {
      type: "object",
      properties: {
        size: { type: "integer", minimum: 1, maximum: MAX_UPLOAD_BYTES, description: "The zip's length in bytes." },
        sha256: string("The zip's SHA-256 in hex, as sha256sum prints it."),
      },
      required: ["size", "sha256"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "publish_upload",
    description:
      "Publish the zip sent to an upload_start link as a static site, at a public URL anyone with the link can open. " +
      "With replace, a title, expiry or sandbox setting left out stays as it is. " +
      SIGN_OFF,
    inputSchema: {
      type: "object",
      properties: {
        upload_id: string("The upload_id that upload_start gave."),
        sha256: string("The zip's SHA-256 again: an upload with another is refused."),
        slug: NEW_SLUG,
        title: string('A title, shown in the operator\'s library. At most 200 characters; "" for none.'),
        expires: string('When it stops being served: a duration ("36h", "7d", "2w"), an ISO 8601 time, or "never".'),
        sandbox: { type: "boolean", description: "Serve the pages sandboxed, as a new site is unless you say. false only for pages you wrote and the operator trusts." },
        replace: REPLACE,
      },
      required: ["upload_id", "sha256"],
    },
    annotations: write,
  },
  {
    name: "bundle_edit",
    description:
      "Change files of a published bundle, keeping its URL, title, expiry and sandbox. Each edit is one of: " +
      "old_str, new_str and paths, to replace text that occurs exactly once in each of those files; " +
      "path and content, to add a file or replace it whole; or path and delete true, to delete it. " +
      "Edits apply in order, each to the files as the ones before left them, and all or none: a reader sees the old bundle or the new one. " +
      "dry_run says what would change, and changes nothing. " +
      SIGN_OFF,
    inputSchema: {
      type: "object",
      properties: {
        slug: SLUG,
        if_version: string("The version that show or read gave: the call is refused if the bundle changed since."),
        edits: {
          type: "array",
          minItems: 1,
          maxItems: MAX_EDITS,
          items: {
            type: "object",
            properties: {
              old_str: source("The text to replace, exactly as it is in the file, with enough around it to occur once."),
              new_str: source("What to put there."),
              paths: {
                anyOf: [{ type: "array", items: { type: "string" }, minItems: 1 }, { type: "string", enum: ["*"] }],
                description: 'The files to replace old_str in, each of which must have it; or "*" for every text file that has it, at least one.',
              },
              path: string("For a whole file: its path inside the site, e.g. css/app.css."),
              content: source("The whole file's new content: as written, or base64 with encoding base64."),
              encoding: { type: "string", enum: ["utf8", "base64"], description: "How content is written; utf8 unless you say." },
              delete: { type: "boolean", description: "true to delete the file at path." },
            },
          },
        },
        dry_run: { type: "boolean", description: "Change nothing: say how often each old_str occurs in each file, and which lines would change." },
      },
      required: ["slug", "if_version", "edits"],
    },
    annotations: write,
  },
  {
    name: "publish_paste",
    description:
      "Publish text or Markdown at a public URL anyone with the link can read; /raw beside it serves it as plain text. " +
      `At most ${MAX_PASTE_BYTES / 1024 / 1024} MiB. ` +
      SIGN_OFF,
    inputSchema: {
      type: "object",
      properties: {
        content: source("The text."),
        content_type: string("A text/* media type: text/markdown renders as Markdown; text/plain unless you say."),
        slug: NEW_SLUG,
        title: TITLE,
        expires: EXPIRES,
        replace: REPLACE,
      },
      required: ["content"],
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

/** The tools that change something: each is taken only from the node, which asks the operator first. */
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

export const invalid = (message: string) => new ToolError(-32602, message);
/** A write share will not run. */
export const REFUSED = -32003;
export const STALE = -32002;

type Args = Record<string, unknown>;

export function optionalString(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalid(`${key} must be a string`);
  return value;
}

export function optionalBool(args: Args, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw invalid(`${key} must be true or false`);
  return value;
}

export function requiredString(args: Args, key: string): string {
  const value = optionalString(args, key);
  if (value === undefined || value === "") throw invalid(`${key} is required`);
  return value;
}

/** `expires` as the admin API takes it. "never" only where `never` is allowed. */
export function expiry(value: string | undefined, never: boolean): { expires_in?: string; expires_at?: string | null } {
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

interface DecodedFile {
  path: string;
  bytes: Uint8Array;
}

export function decodeInline(path: string, content: unknown, encoding: unknown): Uint8Array {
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

/** A bundle's files, checked as the commit checks them, before anything is sent. */
function bundleFiles(args: Args): DecodedFile[] {
  const { files } = args;
  if (!Array.isArray(files) || files.length === 0) throw invalid("files must list the site's files");
  if (files.length > MAX_BUNDLE_FILES) throw invalid(`${files.length} files; a bundle can have at most ${MAX_BUNDLE_FILES}`);

  const out: DecodedFile[] = [];
  const seen = new Set<string>();
  for (const [i, file] of files.entries()) {
    if (typeof file !== "object" || file === null) throw invalid(`files[${i}] must be an object`);
    const { path, content, encoding } = file as Args;
    if (typeof path !== "string" || normalizePath(path) === null) throw invalid(`files[${i}].path cannot be published: ${String(path)}`);
    const bytes = decodeInline(path, content, encoding ?? "utf8");
    if (seen.has(path)) throw invalid(`${path} is listed twice`);
    seen.add(path);
    out.push({ path, bytes });
  }
  const problem = bundleProblem(out.map((f) => ({ path: f.path, size: f.bytes.byteLength })));
  if (problem) throw invalid(problem);
  return out;
}

interface Paste {
  content: string;
  type: string | undefined;
  bytes: number;
}

function pasteContent(args: Args): Paste {
  const { content } = args;
  const type = optionalString(args, "content_type") || undefined;
  if (typeof content !== "string") throw invalid("content must be a string");
  const bytes = new TextEncoder().encode(content).byteLength;
  if (bytes > MAX_PASTE_BYTES) throw invalid(`a paste can be at most ${MAX_PASTE_BYTES} bytes`);
  return { content, type, bytes };
}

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
export async function current(client: ShareClient, slug: string): Promise<Item | null> {
  try {
    return await client.get(slug);
  } catch (e) {
    if (e instanceof ShareError && e.status === 404) return null;
    throw e;
  }
}

/**
 * What an approved call is applied against: the item as the preview saw it.
 * null for a new item at a random slug.
 */
export function tokenOf(slug: string | undefined, item: Item | null): string | null {
  if (!slug) return null;
  if (!item) return JSON.stringify({ absent: true, slug });
  // Times are whole seconds, so what else a write changes is in it too.
  const { kind, updated_at, version, size, title, target, expires_at, sandbox } = item;
  return JSON.stringify({ slug, kind, updated_at, version, size, title, target, expires_at, sandbox });
}

/** Refuse an approved write when the item it names is no longer as its card showed it. No token: there was no preview. */
export async function requireUnchanged(client: ShareClient, args: Args, previewToken: string | undefined): Promise<void> {
  if (previewToken === undefined) return;
  const slug = optionalString(args, "slug");
  if (tokenOf(slug || undefined, slug ? await current(client, slug) : null) === previewToken) return;
  throw new ToolError(STALE, "the item has changed since the card was shown; nothing was written. Call again for a fresh card.", { stale: true });
}

export const size = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

export const when = (iso: string | null | undefined): string => (iso ? iso.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC") : "never");

export function expiresLine(args: Args): string {
  const e = expiry(optionalString(args, "expires"), true);
  if (e.expires_in) return `Expires in ${e.expires_in}.`;
  if (e.expires_at) return `Expires at ${when(e.expires_at)}.`;
  return "Never expires: it stays until deleted.";
}

/** A fenced block that the text cannot close early. */
export function fenced(text: string, lang = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${text}\n${fence}`;
}

export function excerpt(text: string, lines = 40, chars = 4000): string {
  // Cut first: a file can be megabytes of lines. Nor may a cut leave half a character.
  const kept = text.slice(0, chars).split("\n").slice(0, lines).join("\n").replace(/[\uD800-\uDBFF]$/, "");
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
): Promise<{ where: string; lines: string[]; token: string | null }> {
  const slug = optionalString(args, "slug");
  if (!slug) return { where: `a new ${kind} at a random slug`, lines: [], token: tokenOf(undefined, null) };
  const existing = await current(client, slug);
  if (existing && !optionalBool(args, "replace")) {
    throw new ToolError(REFUSED, `${slug} is taken by a ${existing.kind} (${existing.url}); call again with replace to overwrite it`);
  }
  if (!existing) return { where: `${kind} ${slug}`, lines: [], token: tokenOf(slug, null) };
  return {
    where: `${kind} ${slug}, replacing a ${existing.kind}`,
    lines: [
      `**Replaces** the ${existing.kind} at ${existing.url}${existing.title ? ` (${inline(existing.title)})` : ""}, published ${when(existing.created_at)}. Its content is deleted.`,
    ],
    token: tokenOf(slug, existing),
  };
}

/** Text from a call in a line of the card, where it can be neither Markdown nor a line of its own. */
export const inline = (text: string): string => {
  const line = text.replace(/[\s\p{Cc}]+/gu, " ");
  return line.includes("`") ? `\`\` ${line.replace(/``+/g, "`")} \`\`` : `\`${line}\``;
};

/** A table cell's code span: a pipe would end the cell, a backtick the span. */
export const cell = (text: string): string => {
  const escaped = text.replace(/\|/g, "\\|");
  return escaped.includes("`") ? `\`\` ${escaped} \`\`` : `\`${escaped}\``;
};

export const PUBLIC = "Anyone with the link can open it, without signing in.";

/** What publishing these files as a bundle would do. `settings` says the title and the expiry. */
export async function previewBundle(client: ShareClient, files: DecodedFile[], args: Args, sandbox: boolean, settings: string[]): Promise<Preview> {
  const total = files.reduce((n, f) => n + f.bytes.byteLength, 0);
  const { where, lines, token } = await target(client, "bundle", args);
  // More than the excerpt shows, and no more than that of what can be 16 MiB.
  const index = new TextDecoder().decode(files.find((f) => f.path === "index.html")!.bytes.subarray(0, 32 * 1024));
  return {
    previewable: true,
    summary: `publish ${where}: ${files.length} file(s), ${size(total)}`,
    body: [
      `Publishes a static site at a public URL. ${PUBLIC}`,
      ...lines,
      ...settings,
      sandbox
        ? "Sandboxed: its scripts run without cookies, storage or same-origin requests."
        : "**Not sandboxed**: its scripts run with the content host's own origin.",
      "",
      "| File | Size |",
      "|---|---|",
      ...files.map((f) => `| ${cell(f.path)} | ${size(f.bytes.byteLength)} |`),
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

/** What a write would do: what would be published, changed or removed. A pure read. */
export async function preview(client: ShareClient, name: string, args: Args): Promise<Preview> {
  switch (name) {
    case "publish_bundle": {
      const files = bundleFiles(args);
      common(args);
      const title = optionalString(args, "title");
      return previewBundle(client, files, args, optionalBool(args, "sandbox") ?? true, [title ? `Title: ${inline(title)}` : "", expiresLine(args)]);
    }
    case "publish_paste": {
      const paste = pasteContent(args);
      common(args);
      const type = paste.type || "text/plain";
      const { where, lines, token } = await target(client, "paste", args);
      return {
        previewable: true,
        summary: `publish ${where}: ${size(paste.bytes)} of ${type}`,
        body: [`Publishes this text at a public URL. ${PUBLIC}`, ...lines, expiresLine(args), "", fenced(excerpt(paste.content, 80, 8000))].join(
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
          `Deletes ${item.url}${item.title ? ` (${inline(item.title)})` : ""}: the URL stops working at once and its content is removed.`,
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
export const shown = (item: Item) => ({
  slug: item.slug,
  kind: item.kind,
  url: item.url,
  title: item.title,
  ...(item.kind === "link" ? { target: item.target } : {}),
  ...(item.kind === "paste" ? { content_type: item.content_type } : {}),
  ...(item.kind === "bundle" ? { version: item.version, file_count: item.file_count, sandbox: item.sandbox } : {}),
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
export async function call(client: ShareClient, name: string, args: Args, previewToken?: string): Promise<unknown> {
  if (WRITES.has(name)) await requireUnchanged(client, args, previewToken);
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
      const upload: BundleFile[] = bundleFiles(args).map((f) => ({ path: f.path, body: f.bytes }));
      const sandbox = optionalBool(args, "sandbox");
      return shown(await client.publishBundle(upload, { ...common(args), ...(sandbox === undefined ? {} : { sandbox }) }));
    }
    case "publish_paste": {
      const { content, type } = pasteContent(args);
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
