// Tracon's plugin contract, version 1: the signed caller context a node sends
// with every call, and the checks a plugin makes before it acts on one.
//
// A context says which plugin, which start of it, which call and who is
// calling, and carries the credentials lent to that one call. It is signed
// with the node's ed25519 key over the ASCII label, the length of the body as
// a big-endian u32, and the body: the canonical JSON of the context as
// received, with `signature` taken out. See the plugin reference in
// cosmicspork/tracon (docs/reference/plugins.md).

export const LABEL = "tracon/v1/plugin-call";

const encoder = new TextEncoder();

function byteOrder(a: string, b: string): number {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i]! - y[i]!;
  }
  return x.length - y.length;
}

/**
 * Canonical JSON: keys sorted by byte order, no whitespace, `null` written
 * out, integers only. A float has no canonical form and is refused.
 */
export function canonical(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isSafeInteger(value)) throw new ContextError(0, "a number that is not an integer has no canonical form");
      return String(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      const object = value as Record<string, unknown>;
      const keys = Object.keys(object).sort(byteOrder);
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(object[k])}`).join(",")}}`;
    }
    default:
      throw new ContextError(0, `a ${typeof value} has no canonical form`);
  }
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function unhex(text: string, length: number): Uint8Array<ArrayBuffer> | null {
  if (text.length !== length * 2 || !/^[0-9a-f]*$/.test(text)) return null;
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256Hex(data: string | Uint8Array | ArrayBuffer): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource)));
}

/** The `arguments_sha256` of a tool call. Missing arguments hash as `{}`. */
export function callArgumentsSha256(args: unknown): Promise<string> {
  return sha256Hex(canonical(args ?? {}));
}

/**
 * The `arguments_sha256` of a request from the plugin's page: the method as
 * sent, the path with its query, and the hash of the body.
 */
export async function pageArgumentsSha256(method: string, path: string, body: Uint8Array | ArrayBuffer): Promise<string> {
  return sha256Hex(canonical({ body_sha256: await sha256Hex(body), method, path }));
}

/** The bytes a context is signed over. */
export function signingBytes(context: Record<string, unknown>): Uint8Array<ArrayBuffer> {
  const { signature: _, ...unsigned } = context;
  const body = encoder.encode(canonical(unsigned));
  const label = encoder.encode(LABEL);
  const out = new Uint8Array(label.length + 4 + body.length);
  out.set(label, 0);
  new DataView(out.buffer).setUint32(label.length, body.length, false);
  out.set(body, label.length + 4);
  return out;
}

/** A context that was refused, and at which of the contract's checks. */
export class ContextError extends Error {
  constructor(
    readonly check: number,
    message: string,
  ) {
    super(message);
    this.name = "ContextError";
  }
}

export interface Context {
  caller: { kind: string; session: string | null; harness: string | null };
  channel: string;
  approval_id: string | null;
  /** What was lent to this call, by binding name. */
  credentials: Record<string, Record<string, string>>;
}

/**
 * Checks 1 to 6 of the contract, in order, each refusing with no side
 * effect. A context that passes has used up its nonce.
 */
export class Verifier {
  private readonly nonces = new Map<string, number>();
  private key: Promise<CryptoKey> | undefined;

  constructor(
    private readonly plugin: string,
    /** sha256 of TRACON_PLUGIN_TOKEN, in hex. */
    private readonly instance: string,
    /** TRACON_NODE_KEY: the node's ed25519 public key, 64 hex characters. */
    private readonly nodeKey: string,
  ) {}

  static async fromToken(plugin: string, token: string, nodeKey: string): Promise<Verifier> {
    return new Verifier(plugin, await sha256Hex(token), nodeKey);
  }

  private publicKey(): Promise<CryptoKey> {
    return (this.key ??= (async () => {
      const raw = unhex(this.nodeKey, 32);
      if (!raw) throw new ContextError(4, "the node key is not 64 hex characters");
      return crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
    })());
  }

  async verify(received: unknown, tool: string, argumentsSha256: string, now = Date.now()): Promise<Context> {
    if (typeof received !== "object" || received === null || Array.isArray(received)) {
      throw new ContextError(1, "no caller context");
    }
    const ctx = received as Record<string, unknown>;

    // 1 to 3: for this plugin, this start of it, and this call.
    if (ctx.v !== 1 || ctx.plugin !== this.plugin) throw new ContextError(1, "the context is for another plugin or version");
    if (ctx.instance !== this.instance) throw new ContextError(2, "the context is for another start of this plugin");
    if (ctx.tool !== tool || ctx.arguments_sha256 !== argumentsSha256) {
      throw new ContextError(3, "the context was signed for another call");
    }

    // 4: signed by the node, over the object as received.
    const signature = typeof ctx.signature === "string" ? unhex(ctx.signature, 64) : null;
    if (!signature) throw new ContextError(4, "the context has no signature");
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = signingBytes(ctx);
    } catch {
      throw new ContextError(4, "the context has no canonical form");
    }
    if (!(await crypto.subtle.verify({ name: "Ed25519" }, await this.publicKey(), signature, bytes))) {
      throw new ContextError(4, "the context's signature does not verify");
    }

    // 5: fresh and short-lived.
    const { issued_ms: issued, expires_ms: expires } = ctx;
    if (
      !Number.isSafeInteger(issued) ||
      !Number.isSafeInteger(expires) ||
      now < (issued as number) - 5_000 ||
      now > (expires as number) + 5_000 ||
      (expires as number) - (issued as number) > 60_000
    ) {
      throw new ContextError(5, "the context has expired or lives too long");
    }

    // 6: once only.
    const nonce = ctx.nonce;
    if (typeof nonce !== "string" || !/^[0-9a-f]{32}$/.test(nonce)) throw new ContextError(6, "the context has no nonce");
    for (const [seen, forgetAt] of this.nonces) if (forgetAt < now) this.nonces.delete(seen);
    if (this.nonces.has(nonce)) throw new ContextError(6, "the context was already used");
    this.nonces.set(nonce, (expires as number) + 5_000);

    return ctx as unknown as Context;
  }
}
