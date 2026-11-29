import { describe, expect, test } from "bun:test";
import { callArgumentsSha256, canonical, ContextError, pageArgumentsSha256, sha256Hex, signingBytes, Verifier } from "./contract";
import vectors from "./fixtures/contract-vectors.json";

type Case = { call: { tool: string; arguments: unknown }; context: Record<string, unknown> };
const PLUGIN = vectors.valid.context.plugin;
const verifier = () => new Verifier(PLUGIN, vectors.instance, vectors.public_key);
const check = (c: Case, v = verifier()) =>
  callArgumentsSha256(c.call.arguments).then((sha) => v.verify(c.context, c.call.tool, sha, vectors.now_ms));
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function refusedAt(run: Promise<unknown>): Promise<number | "accepted"> {
  try {
    await run;
    return "accepted";
  } catch (e) {
    if (e instanceof ContextError) return e.check;
    throw e;
  }
}

describe("the contract vectors", () => {
  test("the instance is the hash of the token", async () => {
    expect(await sha256Hex(vectors.plugin_token)).toBe(vectors.instance);
  });

  test("the valid call's arguments and signing bytes are the node's, byte for byte", async () => {
    expect(canonical(vectors.valid.call.arguments)).toBe(vectors.valid.arguments_canonical);
    expect(await callArgumentsSha256(vectors.valid.call.arguments)).toBe(vectors.valid.context.arguments_sha256);
    expect(hex(signingBytes(vectors.valid.context))).toBe(vectors.valid.signing_bytes_hex);
  });

  test("the valid contexts verify and hand back what was lent", async () => {
    const ctx = await check(vectors.valid);
    expect(ctx.credentials).toEqual(vectors.valid.context.credentials);
    expect(ctx.caller.kind).toBe("agent");
    await check(vectors.valid_preview_token as Case);
  });

  test("each refused case is refused at the check it names", async () => {
    for (const c of vectors.refused as (Case & { name: string; check: number; after?: string })[]) {
      const v = verifier();
      if (c.after === "valid") await check(vectors.valid, v);
      // Check 7 is each plugin's own rule about its tools; checks 1 to 6 pass it.
      expect(await refusedAt(check(c, v)), c.name).toBe(c.check === 7 ? "accepted" : c.check);
    }
  });

  test("a refusal before the nonce check does not use the nonce up", async () => {
    const v = verifier();
    expect(await refusedAt(v.verify(vectors.valid.context, "another", vectors.valid.context.arguments_sha256, vectors.now_ms))).toBe(3);
    await check(vectors.valid, v);
    expect(await refusedAt(check(vectors.valid, v))).toBe(6);
  });
});

describe("canonical JSON", () => {
  test("sorts keys by bytes, drops whitespace, writes null and escapes as serde_json does", () => {
    expect(canonical({ b: [1, { d: null, c: 'x"y' }], a: true })).toBe('{"a":true,"b":[1,{"c":"x\\"y","d":null}]}');
    expect(canonical({ "é": 1, z: 2, "😀": 3, "￿": 4 })).toBe('{"z":2,"é":1,"￿":4,"😀":3}');
    expect(canonical("a\n\u0001\u007f")).toBe('"a\\n\\u0001\u007f"');
  });

  test("refuses a float", () => {
    expect(() => canonical({ n: 1.5 })).toThrow();
  });
});

test("a page request hashes its method, its path with the query, and its body", async () => {
  const body = new TextEncoder().encode('{"title":"Ship it"}');
  const expected = await sha256Hex(
    `{"body_sha256":"${await sha256Hex(body)}","method":"POST","path":"/api/things?limit=5&q=a%20b"}`,
  );
  expect(await pageArgumentsSha256("POST", "/api/things?limit=5&q=a%20b", body)).toBe(expected);
});
