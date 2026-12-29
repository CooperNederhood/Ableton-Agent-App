import { fileURLToPath } from "node:url";

import { configDefaults, defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: {
    exclude: [
      ...configDefaults.exclude,
      "tests/electron/**",
      "max-patches/**/*.test.{cjs,mjs}",
      ".test-artifacts/**",
    ],
    // CI runners are several times slower than a dev machine.
    testTimeout: process.env.CI ? 30_000 : 10_000,
    hookTimeout: process.env.CI ? 30_000 : 10_000,
    retry: 0,
  },
  resolve: {
    alias: {
      "@ableton-agent/agent-config/schemas": source(
        "./packages/agent-config/src/schemas.ts",
      ),
      "@ableton-agent/observability/contracts": source(
        "./packages/observability/src/contracts.ts",
      ),
      "@ableton-agent/test-support/integration": source(
        "./packages/test-support/src/integration/index.ts",
      ),
      "@ableton-agent/debug-control/contracts": source(
        "./packages/debug-control/src/contracts.ts",
      ),
      "@ableton-agent/protocol/testing": source(
        "./packages/protocol/src/testing.ts",
      ),
      "@ableton-agent/signal-routing/testing": source(
        "./packages/signal-routing/src/listener-metric-test-support.ts",
      ),
      "@ableton-agent/ableton-contracts": source(
        "./packages/ableton-contracts/src/index.ts",
      ),
      "@ableton-agent/application": source(
        "./packages/application/src/index.ts",
      ),
      "@ableton-agent/bridge": source("./packages/bridge/src/index.ts"),
      "@ableton-agent/correlation": source(
        "./packages/correlation/src/index.ts",
      ),
      "@ableton-agent/debug-control": source(
        "./packages/debug-control/src/index.ts",
      ),
      "@ableton-agent/observability": source(
        "./packages/observability/src/index.ts",
      ),
      "@ableton-agent/protocol": source("./packages/protocol/src/index.ts"),
      "@ableton-agent/project-state/metric-capture-schemas": source(
        "./packages/project-state/src/metric-capture-schemas.ts",
      ),
      "@ableton-agent/project-state": source(
        "./packages/project-state/src/index.ts",
      ),
      "@ableton-agent/runtime": source("./packages/runtime/src/index.ts"),
      "@ableton-agent/signal-routing": source(
        "./packages/signal-routing/src/index.ts",
      ),
      "@ableton-agent/shared/m4l-devices": source(
        "./packages/shared/src/m4l-devices.ts",
      ),
      "@ableton-agent/shared": source("./packages/shared/src/index.ts"),
      "@ableton-agent/storage": source("./packages/storage/src/index.ts"),
      "@ableton-agent/test-support": source(
        "./packages/test-support/src/index.ts",
      ),
      "@ableton-agent/tools": source("./packages/tools/src/index.ts"),
    },
  },
});
