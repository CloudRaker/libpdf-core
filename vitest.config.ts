import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: ["**/node_modules/**", "**/checkouts/**"],
    testTimeout: 15000,
    projects: [
      {
        extends: true,
        test: { name: "node", include: ["src/**/*.test.ts"] },
      },
      {
        extends: true,
        plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
        test: { name: "workerd", include: ["src/**/*.test.ts"] },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/*.e2e.ts", "src/test-utils.ts", "src/test-pki.ts"],
      reporter: ["text", "html"],
    },
    benchmark: {
      include: ["benchmarks/**/*.bench.ts"],
      exclude: ["**/node_modules/**", "**/checkouts/**"],
    },
  },
});
