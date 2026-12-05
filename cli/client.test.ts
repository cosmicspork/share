import { expect, test } from "bun:test";
import { ShareClient } from "./client";

function recording() {
  const sent: Record<string, string>[] = [];
  const fetch = async (_input: string, init?: RequestInit) => {
    sent.push({ ...(init?.headers as Record<string, string>) });
    return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { sent, fetch };
}

test("names the client in X-Share-Client, cli by default", async () => {
  const { sent, fetch } = recording();
  await new ShareClient({ adminUrl: ".", fetch }).list();
  await new ShareClient({ adminUrl: ".", client: "ui", fetch }).list();
  expect(sent.map((h) => h["X-Share-Client"])).toEqual(["cli", "ui"]);
});

test("sends no X-Share-Client when client is null", async () => {
  const { sent, fetch } = recording();
  await new ShareClient({ adminUrl: ".", client: null, fetch }).list();
  expect(Object.keys(sent[0]!)).not.toContain("X-Share-Client");
});
