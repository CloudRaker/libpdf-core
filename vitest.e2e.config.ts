import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// End-to-end tests against public services (`bun run test:e2e`), kept out of
// `test:run` so the default run never touches the network.
export default defineConfig({
  test: {
    exclude: ["**/node_modules/**", "**/checkouts/**"],
    testTimeout: 60_000,
    // Public services fail now and then; a test passes if one of three tries does.
    retry: 2,
    projects: [
      {
        extends: true,
        test: { name: "node", include: ["src/**/*.e2e.ts"] },
      },
      {
        extends: true,
        plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
        test: { name: "workerd", include: ["src/**/*.e2e.ts"] },
      },
    ],
  },
});
