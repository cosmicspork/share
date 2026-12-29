import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

it("keeps no table for the approval queue share once had", async () => {
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name LIKE 'pending%'").all();
  expect(results).toEqual([]);
});
