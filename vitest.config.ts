import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.example",
            ACCESS_AUD: "test-audience",
            TRACON_CLIENT_ID: "tracon-node.access",
            SPACES: {
              personal: { label: "Personal", agents: { "home.access": "home", "both.access": "both" } },
              work: { label: "Work", agents: { "mac.access": "mac", "both.access": "both" } },
            },
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      // The page's own tests (spa/) run under bun, not in the Workers runtime.
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/setup.ts"],
      testTimeout: 30_000,
    },
  };
});
