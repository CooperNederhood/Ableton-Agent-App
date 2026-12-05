import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/electron",
  timeout: 30_000,
  retries: 0,
  workers: 1,
  reporter: [["list"]],
  projects: [
    ...(process.env.ORCHESTRA_GROUP_ACCEPTANCE === "1"
      ? [
          {
            name: "orchestra-group",
            testMatch: /orchestra-group\.spec\.ts$/u,
            tsconfig: "./tsconfig.test-runtime.json",
            use: { trace: "off" as const },
          },
        ]
      : []),
    ...(process.env.SIGNATURE_LFO_ACCEPTANCE === "1"
      ? [
          {
            name: "signature-lfo",
            testMatch: /signature-lfo\.spec\.ts$/u,
            tsconfig: "./tsconfig.test-runtime.json",
            use: { trace: "off" as const },
          },
        ]
      : []),
    {
      name: "electron",
      testMatch: /(^|\/)(desktop|agent-history)\.spec\.ts$/u,
    },
    {
      name: "electron-packaged",
      testMatch: /(^|\/)packaged-desktop\.spec\.ts$/u,
    },
  ],
  use: {
    trace: "retain-on-failure",
  },
});
