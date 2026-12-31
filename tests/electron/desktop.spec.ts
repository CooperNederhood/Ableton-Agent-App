import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

import { _electron as electron, expect, test } from "@playwright/test";
import { sendAutomationMessage } from "../../packages/debug-control/src/client.js";
import { AbletonBridgeService } from "../../packages/bridge/src/index.js";
import { InMemoryEventPublisher } from "../../packages/shared/src/index.js";
import { resolveLiveAgentStorage } from "../../packages/storage/src/index.js";
import { resolveAbletonToolMetadata } from "../../packages/tools/src/index.js";
import { summarizeMetricListeningResult } from "../../packages/protocol/src/index.js";
import { createSyntheticPartialMetricListeningObservation } from "../../packages/protocol/src/testing.js";
import { toDesktopApproval } from "../../apps/desktop/src/main/approvals.js";
import type { DesktopEntityContextApi } from "../../apps/desktop/src/context-contracts.js";
import type {
  DesktopListeningJob,
  DesktopListeningPage,
} from "../../apps/desktop/src/listening-contracts.js";
import { listeningFailureFixture } from "../../apps/desktop/src/renderer/test-fixtures/listening-failure.js";
import {
  pendingListeningFixture,
  type ListeningStartAction,
} from "../../apps/desktop/src/renderer/test-fixtures/pending-listening.js";
import { preferencesSchema } from "../../apps/desktop/src/contracts.js";
import type {
  DesktopApi,
  DesktopAppEvent,
  RequestOf,
} from "../../apps/desktop/src/contracts.js";
import {
  listeningFixtureSessionId,
  seedListeningContext,
} from "./listening-context-fixture.js";
import {
  createDesktopTestEnvironment,
  openView,
  writeDesktopTestPreferences,
} from "./desktop-test-environment.js";

const desktopPath = resolve("apps/desktop");

interface ElectronTestDesktopApi {
  lifecycle: DesktopApi["lifecycle"];
  eventHistory: DesktopApi["eventHistory"];
  agent: DesktopApi["agent"];
  ableton: DesktopApi["ableton"];
  entityContext: DesktopEntityContextApi;
  agents: {
    listActive(): Promise<Array<{ id: string }>>;
  };
}

interface PendingListeningUiCall {
  page: DesktopListeningPage;
  cancellationRequests: RequestOf<"agents:cancel">[];
  result?: { action: ListeningStartAction; job: DesktopListeningJob };
  finish(
    result: { action: ListeningStartAction; job: DesktopListeningJob },
    events: DesktopAppEvent[],
  ): Promise<void>;
}
type ListeningFixtureMain = typeof globalThis & {
  pendingListeningUiCall: PendingListeningUiCall;
};

test.setTimeout(60_000);
const ownedRejectingBridges = new Set<Server>();
test.afterEach(async () => {
  await Promise.all(
    [...ownedRejectingBridges].map(async (server) => {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      ownedRejectingBridges.delete(server);
    }),
  );
});

async function isolatedTestEnvironment(
  profile: string,
  overrides: Record<string, string> = {},
  signalPort?: number,
  automation = false,
) {
  const bridge = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  ownedRejectingBridges.add(bridge);
  const address = bridge.address();
  if (address === null || typeof address === "string")
    throw new Error("Expected owned rejecting bridge port");
  const environment = createDesktopTestEnvironment({
    profile,
    bridgePort: address.port,
    automation,
    overrides,
  });
  await mkdir(environment.HOME!, { recursive: true });
  await mkdir(environment.TMPDIR!, { recursive: true });
  if (signalPort === undefined) {
    const reservation = createServer();
    await new Promise<void>((resolve) =>
      reservation.listen(0, "127.0.0.1", resolve),
    );
    const reserved = reservation.address();
    await new Promise<void>((resolve, reject) =>
      reservation.close((error) => (error ? reject(error) : resolve())),
    );
    if (reserved === null || typeof reserved === "string")
      throw new Error("Expected owned signal fixture port");
    signalPort = reserved.port;
  }
  await writeDesktopTestPreferences(environment, signalPort);
  return environment;
}

async function launchIsolatedDesktop(
  overrides: Record<string, string> = {},
  signalPort?: number,
  setup?: (profile: string) => Promise<void>,
) {
  const profile = await mkdtemp(join(process.cwd(), "ableton-agent-electron-"));
  try {
    await setup?.(profile);
    const environment = await isolatedTestEnvironment(
      profile,
      overrides,
      signalPort,
    );
    const application = await electron.launch({
      args: [desktopPath, `--user-data-dir=${join(profile, "electron")}`],
      cwd: process.cwd(),
      env: environment,
    });
    return { application, profile, environment };
  } catch (error) {
    try {
      await rm(profile, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Electron launch and owned-profile cleanup failed",
      );
    }
    throw error;
  }
}

async function launchAutomationDesktop() {
  const profile = await mkdtemp(join(process.cwd(), "ableton-agent-electron-"));
  const application = await electron.launch({
    args: [
      desktopPath,
      `--user-data-dir=${join(profile, "electron")}`,
      "--automation",
      "--automation-profile",
      profile,
      "--automation-agent",
      "default",
      "--automation-yolo",
      "--automation-metric-listeners",
    ],
    cwd: process.cwd(),
    env: await isolatedTestEnvironment(profile, {}, undefined, true),
  });
  return { application, profile };
}

test("binds first-connected Live ownership through production main/preload and restores it after restart", async () => {
  const { application, profile, environment } = await launchIsolatedDesktop();
  const initialProcess = application.process();
  let restarted: typeof application | undefined;
  let simulator: ReturnType<typeof spawn> | undefined;
  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");
    const sessions = () =>
      window.evaluate(() =>
        (
          globalThis.window as unknown as {
            desktop: ElectronTestDesktopApi;
          }
        ).desktop.agent.getSessions(),
      );
    await expect
      .poll(async () => (await sessions()).length, { timeout: 30_000 })
      .toBe(1);
    const orphan = (await sessions())[0]!;
    expect(orphan.liveSetId).toBe(`orphan:${orphan.id}`);
    const port = Number(environment.ABLETON_AGENT_PORT);
    const rejectingBridge = [...ownedRejectingBridges].find((server) => {
      const address = server.address();
      return (
        address !== null && typeof address !== "string" && address.port === port
      );
    });
    if (rejectingBridge === undefined)
      throw new Error("Expected this test's rejecting bridge");
    await new Promise<void>((resolve, reject) =>
      rejectingBridge.close((error) => (error ? reject(error) : resolve())),
    );
    ownedRejectingBridges.delete(rejectingBridge);
    simulator = spawn(
      "python3",
      [
        "remote-script/simulator.py",
        "--port",
        String(port),
        "--token",
        environment.ABLETON_AGENT_TOKEN!,
        "--connections",
        "10",
        "--saved-live-set",
      ],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );
    const lines = createInterface({ input: simulator.stdout! });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Simulator startup timed out")),
          5000,
        );
        const finish = (error?: Error) => {
          clearTimeout(timer);
          if (error === undefined) resolve();
          else reject(error);
        };
        lines.once("line", (line) => {
          try {
            expect(JSON.parse(line)).toMatchObject({ host: "127.0.0.1", port });
            finish();
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        });
        simulator!.once("error", finish);
        simulator!.once("exit", (code) =>
          finish(new Error(`Simulator exited ${code}`)),
        );
      });
    } finally {
      lines.close();
    }
    await window.evaluate(() =>
      (
        globalThis.window as unknown as { desktop: ElectronTestDesktopApi }
      ).desktop.ableton.connect(),
    );
    await expect
      .poll(async () => (await sessions())[0]?.liveSetId)
      .toBe("simulated-live-set");
    expect((await sessions())[0]?.id).toBe(orphan.id);
    await window
      .getByRole("button", { name: "Refresh Live Set snapshot", exact: true })
      .click();
    await expect(
      window.getByText("Live Set snapshot updated.", { exact: true }),
    ).toBeVisible();
    await openView(window, "Profile");
    await window
      .getByRole("button", { name: "Expand unassigned Live Sets" })
      .click();
    await expect(
      window.getByRole("button", {
        name: "Expand Simulated Set Live Set",
      }),
    ).toBeVisible();
    await expect(
      window.getByRole("button", {
        name: "Expand No connected Live Set Live Set",
      }),
    ).toHaveCount(0);
    await application.close();
    restarted = await electron.launch({
      args: [desktopPath, `--user-data-dir=${join(profile, "electron")}`],
      cwd: process.cwd(),
      env: environment,
    });
    const reopened = await restarted.firstWindow();
    await expect
      .poll(() =>
        reopened.evaluate(() =>
          (
            globalThis.window as unknown as { desktop: ElectronTestDesktopApi }
          ).desktop.agent.getSessions(),
        ),
      )
      .toContainEqual(
        expect.objectContaining({
          id: orphan.id,
          liveSetId: "simulated-live-set",
        }),
      );
  } finally {
    await restarted?.close();
    if (initialProcess.exitCode === null) await application.close();
    if (simulator !== undefined && simulator.exitCode === null) {
      const exited = new Promise<void>((resolve) =>
        simulator!.once("exit", () => resolve()),
      );
      simulator.kill();
      await exited;
    }
    await rm(profile, { recursive: true, force: true });
  }
});

test("reads complete MIDI preflight through production main and preload without audio or mutation", async () => {
  const token = "synthetic-midi-preflight-protocol-test-only";
  const simulator = spawn(
    "python3",
    [
      "remote-script/simulator.py",
      "--port",
      "0",
      "--token",
      token,
      "--connections",
      "10",
      "--saved-live-set",
    ],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  let seed: AbletonBridgeService | undefined;
  let launched: Awaited<ReturnType<typeof launchIsolatedDesktop>> | undefined;
  try {
    const lines = createInterface({ input: simulator.stdout });
    const port = await new Promise<number>((resolve, reject) => {
      const finish = (error?: Error, port?: number) => {
        clearTimeout(timer);
        lines.close();
        simulator.off("error", failed);
        simulator.off("exit", exited);
        if (error) reject(error);
        else if (port !== undefined) resolve(port);
      };
      const failed = (error: Error) => finish(error);
      const exited = (code: number | null) =>
        finish(new Error(`MIDI simulator exited before readiness: ${code}`));
      const timer = setTimeout(
        () => finish(new Error("MIDI simulator readiness timed out")),
        5000,
      );
      simulator.once("error", failed);
      simulator.once("exit", exited);
      lines.once("line", (line) => {
        try {
          const ready: unknown = JSON.parse(line);
          if (
            ready === null ||
            typeof ready !== "object" ||
            !("port" in ready) ||
            typeof ready.port !== "number" ||
            !Number.isInteger(ready.port) ||
            ready.port <= 0 ||
            ready.port > 65535
          )
            throw new Error("Invalid MIDI simulator readiness");
          finish(undefined, ready.port);
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    seed = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
    });
    await seed.start();
    const snapshot = await seed.inspectSession();
    const track = snapshot.tracks[1]!;
    const target = {
      index: track.index,
      expectedReference: track.reference,
      expectedName: track.name,
    };
    const { clip } = await seed.createMidiClip({
      ...target,
      sceneIndex: 0,
      length: 4,
      name: "Preflight source",
    });
    const notes = [
      { pitch: 69, startTime: 0, duration: 0.25, velocity: 100, mute: false },
    ];
    await seed.replaceMidiNotes({
      ...target,
      sceneIndex: 0,
      expectedClipReference: clip.reference,
      allowPerNoteExpressionLoss: false,
      notes,
    });
    const inventory = await seed.inspectDevices({
      ...target,
      offset: 0,
      limit: 8,
    });
    const instrument = inventory.devices[0]!;
    const parameters = await seed.inspectDeviceParameters({
      ...target,
      deviceIndex: instrument.index,
      expectedDeviceReference: instrument.reference,
      expectedDeviceName: instrument.name,
      offset: 0,
      limit: 256,
    });
    await seed.stop();
    seed = undefined;

    launched = await launchIsolatedDesktop({
      ABLETON_AGENT_PORT: String(port),
      ABLETON_AGENT_TOKEN: token,
    });
    const window = await launched.application.firstWindow();
    await expect
      .poll(() =>
        window.evaluate(() =>
          (
            globalThis.window as unknown as { desktop: ElectronTestDesktopApi }
          ).desktop.ableton.getStatus(),
        ),
      )
      .toMatchObject({ state: "connected" });
    await expect
      .poll(
        () =>
          window.evaluate(() =>
            (
              globalThis.window as unknown as {
                desktop: ElectronTestDesktopApi;
              }
            ).desktop.lifecycle.get(),
          ),
        { timeout: 30_000 },
      )
      .toMatch(/^(ready|degraded)$/u);
    const request = {
      schemaVersion: 1 as const,
      queryId: randomUUID(),
      target: {
        view: "session" as const,
        track: { kind: "regular" as const, ...target },
        sceneIndex: 0,
        expectedClipReference: clip.reference,
        expectedClipName: clip.name,
      },
    };
    const preflight = await window.evaluate(
      (request) =>
        (
          globalThis.window as unknown as { desktop: ElectronTestDesktopApi }
        ).desktop.ableton.inspectSessionListeningPreflight(request),
      request,
    );
    expect(preflight).not.toHaveProperty("audio");
    expect(preflight).toMatchObject({
      source: {
        queryId: request.queryId,
        target: request.target,
        sourceKind: "midi",
        nativeAlignment: "unverified",
        before: { transportPlaying: false, targetPlaying: false },
        after: { transportPlaying: false, targetPlaying: false },
      },
      midi: {
        notes,
        totalNotes: 1,
        offset: 0,
        truncated: false,
      },
      instrumentChain: {
        before: inventory,
        devices: [parameters],
        after: inventory,
      },
    });
    const readTrace = () =>
      window.evaluate(
        (queryId) =>
          (
            globalThis.window as unknown as { desktop: ElectronTestDesktopApi }
          ).desktop.eventHistory.trace(queryId, { limit: 100, order: "asc" }),
        request.queryId,
      );
    await expect
      .poll(async () =>
        (await readTrace()).items
          .filter((event) => event.name === "bridge.request.completed")
          .map((event) => event.attributes.command),
      )
      .toEqual([
        "listening.inspect_session_source",
        "clips.inspect_notes",
        "devices.inspect",
        "devices.inspect_parameters",
        "devices.inspect",
        "recording.inspect",
      ]);
    const trace = await readTrace();
    const requests = trace.items
      .filter((event) => event.name === "bridge.request.completed")
      .map((event) => event.attributes.requestId);
    expect(new Set(requests).size).toBe(6);
    for (const requestId of requests) {
      const events = trace.items.filter(
        (event) => event.attributes.requestId === requestId,
      );
      expect(events.map((event) => event.name)).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.completed",
      ]);
      for (const event of events) {
        expect(event.trace?.traceId).toBe(request.queryId);
        expect(event.correlationId).toBe(request.queryId);
      }
      expect(events.at(-1)?.durationMs).toBeGreaterThanOrEqual(0);
    }
    const repeated = await window.evaluate(
      (request) =>
        (
          globalThis.window as unknown as { desktop: ElectronTestDesktopApi }
        ).desktop.ableton.inspectSessionListeningPreflight(request),
      { ...request, queryId: randomUUID() },
    );
    expect(repeated).toEqual({
      ...preflight,
      source: { ...preflight.source, queryId: repeated.source.queryId },
    });
  } finally {
    await seed?.stop();
    try {
      await launched?.application.close();
    } finally {
      if (simulator.exitCode === null && simulator.signalCode === null) {
        const exited = new Promise<void>((resolve) =>
          simulator.once("exit", () => resolve()),
        );
        simulator.kill();
        await exited;
      }
      if (launched)
        await rm(launched.profile, { recursive: true, force: true });
    }
  }
});

test("round-trips listening Settings through typed preload and the isolated profile across restart without Live", async () => {
  const launched = await launchIsolatedDesktop();
  let application = launched.application;
  try {
    let window = await application.firstWindow();
    await openView(window, "Settings");
    const mode = window.getByRole("combobox", {
      name: "Listening timing mode",
    });
    const limit = window.getByRole("spinbutton", {
      name: "Timing target (samples)",
    });
    await expect(mode).toHaveValue("descriptive");
    await expect(
      window.getByText(/descriptive target is advisory, not a capture limit/),
    ).toBeVisible();
    await expect(limit).toHaveValue("64");
    await limit.fill("128");
    await expect(limit).toHaveValue("128");
    await window
      .getByRole("button", { name: "Save settings", exact: true })
      .click();
    await expect(
      window.getByText("Settings saved.", { exact: true }),
    ).toBeVisible();
    await expect(limit).toHaveValue("128");
    expect(
      (await window.evaluate(() => globalThis.window.desktop.preferences.get()))
        .listening,
    ).toEqual({
      mode: "descriptive",
      maxClockDisagreementSamples: 128,
    });
    await mode.selectOption("strict");
    await expect(limit).toBeDisabled();
    await expect(limit).toHaveValue("0");
    await expect(
      window.getByText("Settings saved.", { exact: true }),
    ).not.toBeVisible();
    await window
      .getByRole("button", { name: "Save settings", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (
            await window.evaluate(() =>
              globalThis.window.desktop.preferences.get(),
            )
          ).listening,
      )
      .toEqual({
        mode: "strict",
        maxClockDisagreementSamples: 0,
      });
    const storage = resolveLiveAgentStorage({
      environment: launched.environment,
    });
    const persisted = preferencesSchema.parse(
      JSON.parse(await readFile(storage.preferencesPath, "utf8")),
    );
    expect(persisted.listening).toEqual({
      mode: "strict",
      maxClockDisagreementSamples: 0,
    });
    await application.close();
    application = await electron.launch({
      args: [
        desktopPath,
        `--user-data-dir=${join(launched.profile, "electron")}`,
      ],
      cwd: process.cwd(),
      env: launched.environment,
    });
    window = await application.firstWindow();
    await openView(window, "Settings");
    await expect(
      window.getByRole("combobox", { name: "Listening timing mode" }),
    ).toHaveValue("strict");
    await expect(
      window.getByRole("spinbutton", {
        name: "Timing target (samples)",
      }),
    ).toBeDisabled();
    await expect(
      window.getByText(
        /All new observations remain approximate and descriptive-only/,
      ),
    ).toBeVisible();
  } finally {
    await application.close();
    await rm(launched.profile, { recursive: true, force: true });
  }
});

test("shows synthetic listening lifecycle through real preload events and read-only IPC without starting Live", async () => {
  const bridge = createServer((socket) => socket.destroy());
  const reservation = createServer();
  let application: Awaited<ReturnType<typeof electron.launch>> | undefined;
  let profile: string | undefined;
  try {
    await new Promise<void>((resolve) =>
      bridge.listen(0, "127.0.0.1", resolve),
    );
    await new Promise<void>((resolve) =>
      reservation.listen(0, "127.0.0.1", resolve),
    );
    const address = bridge.address();
    const signalAddress = reservation.address();
    if (
      address === null ||
      typeof address === "string" ||
      signalAddress === null ||
      typeof signalAddress === "string"
    )
      throw new Error("Expected owned isolated fixture ports");
    await new Promise<void>((resolve, reject) =>
      reservation.close((error) => (error ? reject(error) : resolve())),
    );
    const launched = await launchIsolatedDesktop(
      {
        ABLETON_AGENT_TOKEN: "isolated-listening-lifecycle-synthetic-fixture",
        ABLETON_AGENT_PORT: String(address.port),
      },
      signalAddress.port,
      seedListeningContext,
    );
    application = launched.application;
    profile = launched.profile;
    const window = await application.firstWindow();
    await expect(
      window.getByRole("combobox", { name: "Active Agent", exact: true }),
    ).toBeEnabled({ timeout: 30_000 });
    await openView(window, "Outputs");
    await expect(
      window.getByText("Listening passes", { exact: true }),
    ).toBeVisible();
    await expect(
      window.getByText(
        "No listening passes for this agent in this App session.",
      ),
    ).toBeVisible();
    const owner = await window.evaluate(async () => {
      const desktop = globalThis.window.desktop;
      const outputs = await desktop.outputs.list();
      const sessions = await desktop.agent.getSessions();
      const session = sessions.find(({ id }) => id === outputs.activeSessionId);
      if (session?.selectedAgentInstanceId === undefined)
        throw new Error("Missing isolated selected agent");
      return {
        sessionId: session.id,
        liveSetId: session.liveSetId,
        agentId: session.selectedAgentInstanceId,
      };
    });
    const args = {
      action: "play-session-and-listen",
      listenerIds: ["ableton-audio-listener:path:" + "a".repeat(32)],
      durationBeats: 4,
      maximumDurationMs: 30000,
      target: {
        view: "session",
        track: {
          kind: "regular",
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000002",
          expectedName: "Synthetic instrument",
        },
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000003",
        expectedClipName: "Synthetic-Session-" + "x".repeat(100),
      },
    };
    const approval = toDesktopApproval("synthetic-session-approval", {
      metadata: resolveAbletonToolMetadata("ableton_listening", args)!,
      arguments: args,
    });
    await openView(window, "Workspace");
    await application.evaluate(
      ({ BrowserWindow }, payload) => {
        const target = BrowserWindow.getAllWindows()[0];
        if (target === undefined) throw new Error("Missing isolated window");
        target.webContents.send("app:event", {
          type: "approval.requested",
          agentInstanceId: payload.agentId,
          approval: payload.approval,
        });
      },
      { agentId: owner.agentId, approval },
    );
    const preview = window.getByRole("region", {
      name: "Approval and change preview",
    });
    await expect(preview).toContainText(
      "Playback stays running after completion, failure or cancellation",
    );
    await expect(preview).toContainText(
      "Cancel stops capture only and cannot retract an accepted launch",
    );
    expect(
      await preview
        .locator("li")
        .evaluateAll((items) =>
          items.every((item) => item.scrollWidth <= item.clientWidth + 1),
        ),
    ).toBe(true);
    await preview.getByRole("button", { name: "Deny", exact: true }).click();
    await expect(preview).not.toBeVisible();
    await openView(window, "Outputs");
    const page: DesktopListeningPage = {
      sessionId: owner.sessionId,
      revision: 100,
      jobs: [
        {
          ...owner,
          passId: "synthetic-electron-pass-not-measured",
          trace: {
            traceId: "00000000-0000-4000-8000-000000000001",
            correlationId: "synthetic-electron",
            causationId: "fixture",
          },
          stage: "queued",
          createdAt: "2026-10-12T00:00:00.000Z",
          updatedAt: "2026-10-12T00:00:00.000Z",
          durationMs: 1250,
          contextIds: [],
          cleanupPolicy: "leave-running",
          evidence: "lifecycle-only",
          session: {
            clipName: "Synthetic Session clip",
            trackName: "Synthetic instrument",
            sceneIndex: 0,
            durationBeats: 4,
            launch: { state: "queued", mutationState: "indeterminate" },
          },
          error: "Synthetic lifecycle fixture—not measured audio.",
        },
      ],
    };
    const inject = async (value: DesktopListeningPage) => {
      await application!.evaluate(({ BrowserWindow }, snapshot) => {
        // Test-owned Electron fixture only; no production injection/debug endpoint.
        for (const browser of BrowserWindow.getAllWindows())
          browser.webContents.send("app:event", {
            type: "listening.changed",
            page: snapshot,
          });
      }, value);
    };
    await inject(page);
    await expect(window.locator("[data-listening-stage=queued]")).toBeVisible();
    await expect(window.getByLabel("Session source and launch")).toContainText(
      "Session clip Synthetic Session clip on Synthetic instrument",
    );
    await expect(window.getByLabel("Session source and launch")).toContainText(
      "Launch: queued. Host mutation: indeterminate.",
    );
    delete page.jobs[0]!.session!.durationBeats;
    page.revision++;
    await inject(page);
    await expect(window.getByLabel("Session source and launch")).toContainText(
      "Requested full active loop or nonlooping start/end region.",
    );
    await expect(
      window.getByLabel("Session source and launch"),
    ).not.toContainText("range [0, )");
    await expect(
      window.getByText("Synthetic lifecycle fixture—not measured audio.", {
        exact: false,
      }),
    ).toBeVisible();
    await window
      .getByRole("button", {
        name: "Cancel owned capture (not transport)",
        exact: true,
      })
      .click();
    await expect(
      window.getByText(
        "No cancellable work remains for this agent. Refresh listening passes.",
      ),
    ).toBeVisible();
    for (const stage of [
      "capturing",
      "failed",
      "completed",
      "cancelled",
    ] as const) {
      page.revision++;
      page.jobs[0] = { ...page.jobs[0]!, stage };
      await inject(page);
      await expect(
        window.locator(`[data-listening-stage=${stage}]`),
      ).toBeVisible();
    }
    page.revision++;
    page.jobs[0] = {
      ...page.jobs[0]!,
      stage: "partial",
      error: undefined,
      contextIds: ["synthetic-partial-context-not-measured"],
      metricResults: [
        summarizeMetricListeningResult(
          createSyntheticPartialMetricListeningObservation(),
        ),
      ],
    };
    await inject(page);
    const partial = window.locator("[data-listening-stage=partial]");
    await expect(partial).toContainText("Partial listening result saved");
    await expect(partial).toContainText("Missing measurements are not silence");
    await expect(
      partial.getByLabel("Metric acquisition summary"),
    ).toContainText(
      "spectral-centroid: partial. 10 of 11 expected records retained",
    );
    await expect(partial.getByRole("alert")).toHaveCount(0);
    await expect(
      window.getByRole("button", {
        name: "Cancel owned capture (not transport)",
        exact: true,
      }),
    ).toBeDisabled();
    const placementError =
      "Listener placement no longer matches its attested device. Wait for placement refresh, inspect listeners again, and start a new capture.";
    page.revision++;
    page.jobs[0] = {
      ...page.jobs[0],
      stage: "failed",
      error: placementError,
      metricResults: undefined,
      contextIds: [],
    };
    await inject(page);
    await expect(
      window.getByRole("alert").filter({ hasText: placementError }),
    ).toBeVisible();
    page.revision++;
    page.jobs.push({
      ...page.jobs[0],
      passId: "synthetic-fresh-pass-after-placement-refresh",
      stage: "completed",
      contextIds: ["synthetic-prior-context-reference-not-measured"],
      error: undefined,
    });
    await inject(page);
    await expect(
      window.locator("[data-listening-stage=completed]"),
    ).toHaveCount(1);
    await expect(window.locator("[data-listening-stage=failed]")).toHaveCount(
      1,
    );
    await expect(
      window.getByRole("alert").filter({ hasText: placementError }),
    ).toBeVisible();
    await expect(
      window.getByText(
        "Cancel capture does not stop transport or retract an accepted Session launch.",
        {
          exact: false,
        },
      ),
    ).toBeVisible();
    for (const error of [
      "native_measurement_queue_overflow",
      "native_measurement_delivery_failed",
      "arrangement_session_override: A Session source overrides the selected track. Return to Arrangement in Live, then explicitly request a new listening pass.",
      "arrangement_source_unknown: Arrangement source selection could not be verified. Request a fresh inspection. No Session takeover is confirmed.",
    ]) {
      page.revision++;
      page.jobs[0] = { ...page.jobs[0], stage: "failed", error };
      await inject(page);
      const refusal = window.locator("[data-listening-stage=failed]");
      await expect(refusal.getByRole("alert")).toContainText(error);
      await expect(refusal).toContainText("0 stored observation references");
      await expect(refusal).not.toContainText(
        "timing certification and context storage",
      );
      await expect(refusal).toContainText("Playback policy: leave running");
      await expect(
        window.locator("[data-listening-stage=completed]"),
      ).toContainText("1 stored observation references");
      await expect(
        window.getByRole("button", {
          name: "Cancel owned capture (not transport)",
          exact: true,
        }),
      ).toBeDisabled();
    }
    const failedJob = page.jobs[0];
    failedJob.failureEvidence = listeningFailureFixture(
      failedJob.trace.traceId,
      failedJob.passId,
    );
    failedJob.error = "stale_native_preflight";
    page.revision++;
    await inject(page);
    const diagnostic = window.getByRole("region", {
      name: "Listening failure evidence",
    });
    await expect(diagnostic).toContainText("native-controller / preflight");
    await expect(diagnostic).toContainText("preflight.accepted-clock-age");
    await expect(diagnostic).toContainText("Actual: 1034 ms");
    await expect(diagnostic).toContainText("Expected (at-most): 1000 ms");
    await expect(diagnostic).toContainText("Coverage: partial");
    await expect(diagnostic).toContainText("missing-operands");
    await expect(diagnostic).toContainText("unavailable (not-reported)");
    await expect(diagnostic).toContainText(
      `Diagnostic trace: ${failedJob.trace.traceId}`,
    );
    await window
      .getByRole("button", { name: "View failure in History" })
      .click();
    await expect(
      window.getByRole("tab", { name: "History", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      window.getByRole("heading", { name: "Trace detail", exact: true }),
    ).toBeVisible();
    await expect(window.locator(".trace-inspector")).toContainText(
      `Diagnostic trace: ${failedJob.trace.traceId}`,
    );
    await openView(window, "Outputs");
    await expect(
      window.getByText(
        "No listening passes for this agent in this App session.",
      ),
    ).toBeVisible();
    const inventory = await window.evaluate(
      async ({ sessionId, agentId }) =>
        globalThis.window.desktop.listening.list({ sessionId, agentId }),
      owner,
    );
    expect(inventory.jobs).toEqual([]);
    expect(
      await window.evaluate(() =>
        Object.keys(globalThis.window.desktop.listening),
      ),
    ).toEqual(["list"]);
    await expect(
      window.evaluate(
        async ({ sessionId, agentId }) =>
          globalThis.window.desktop.listening.list(
            Object.assign({ sessionId, agentId }, { sql: "SELECT *" }),
          ),
        owner,
      ),
    ).rejects.toThrow();
    await application.evaluate(({ BrowserWindow }) => {
      for (const browser of BrowserWindow.getAllWindows())
        browser.webContents.send("app:event", {
          type: "listening.reset",
          reason: "shutdown",
        });
    });
    await expect(window.locator("[data-listening-stage]")).toHaveCount(0);
    await expect(
      window.getByText(
        "Listening runtime stopped. Restart the app before retrying.",
      ),
    ).toBeVisible();
  } finally {
    await application?.close();
    if (reservation.listening)
      await new Promise<void>((resolve, reject) =>
        reservation.close((error) => (error ? reject(error) : resolve())),
      );
    await new Promise<void>((resolve, reject) =>
      bridge.close((error) => (error ? reject(error) : resolve())),
    );
    if (profile !== undefined)
      await rm(profile, { recursive: true, force: true });
  }
});

for (const action of [
  "play-session-and-listen",
  "play-arrangement-and-listen",
] as const) {
  for (const stage of [
    "completed",
    "partial",
    "failed",
    "cancelled",
  ] as const) {
    test(`keeps pending ${action} visible and owned until ${stage} terminal delivery`, async () => {
      const { application, profile } = await launchIsolatedDesktop();
      try {
        const window = await application.firstWindow();
        await expect(
          window.getByLabel("Active Agent", { exact: true }),
        ).toBeEnabled({ timeout: 30_000 });
        const sessions = await window.evaluate(() =>
          globalThis.window.desktop.agent.getSessions(),
        );
        const session = sessions[0]!;
        const agent = session.activeAgents.find(
          ({ id }) => id === session.selectedAgentInstanceId,
        );
        if (agent === undefined)
          throw new Error("Missing isolated selected agent");
        const owner = {
          sessionId: session.id,
          liveSetId: session.liveSetId,
          agent,
        };
        const queued = pendingListeningFixture(owner, action, "queued", 100);
        await application.evaluate(({ BrowserWindow, ipcMain }, initial) => {
          const send = (events: DesktopAppEvent[]) => {
            for (const target of BrowserWindow.getAllWindows())
              for (const event of events)
                target.webContents.send("app:event", event);
          };
          let resolve!: (value: {
            result: NonNullable<PendingListeningUiCall["result"]>;
            events: DesktopAppEvent[];
          }) => void;
          const pendingTool = new Promise<{
            result: NonNullable<PendingListeningUiCall["result"]>;
            events: DesktopAppEvent[];
          }>((finish) => {
            resolve = finish;
          });
          const delivered = pendingTool.then(({ result, events }) => {
            fixture.result = result;
            fixture.page = {
              ...fixture.page,
              revision: 104,
              jobs: [result.job],
            };
            send(events);
          });
          const fixture: PendingListeningUiCall = {
            page: initial.page,
            cancellationRequests: [],
            finish: async (result, events) => {
              resolve({ result, events });
              await delivered;
            },
          };
          (globalThis as ListeningFixtureMain).pendingListeningUiCall = fixture;
          // Owned-process seams only: real preload calls/events, no SDK or Live.
          ipcMain.removeHandler("listening:list");
          ipcMain.handle(
            "listening:list",
            (_event, request: RequestOf<"listening:list">) =>
              request.sessionId === fixture.page.sessionId
                ? fixture.page
                : { sessionId: request.sessionId, revision: 0, jobs: [] },
          );
          ipcMain.removeHandler("agents:cancel");
          ipcMain.handle(
            "agents:cancel",
            (_event, request: RequestOf<"agents:cancel">) => {
              if (
                request.instanceId !== initial.job.agentId ||
                (request.sessionId !== undefined &&
                  request.sessionId !== initial.job.sessionId)
              )
                throw new Error("Synthetic cancellation owner mismatch");
              fixture.cancellationRequests.push(request);
              return { cancelled: true };
            },
          );
          send(initial.events);
        }, queued);
        const operation = window.locator("details.operation");
        await expect(operation).toHaveCount(1);
        await expect(operation).toHaveClass(/operation-running/u);
        await operation.locator("summary").click();
        await expect(operation).toContainText(action);
        await expect(window.locator(".working-running")).toBeVisible();
        await expect(
          window.getByRole("button", { name: "Stop agent", exact: true }),
        ).toBeEnabled();
        await expect(
          window.getByRole("button", { name: "Send message", exact: true }),
        ).toHaveCount(0);

        await openView(window, "Outputs");
        const cancel = window.getByRole("button", {
          name: "Cancel owned capture (not transport)",
          exact: true,
        });
        for (const [index, progress] of (
          ["capturing", "persisting"] as const
        ).entries()) {
          const update = pendingListeningFixture(
            owner,
            action,
            progress,
            101 + index,
          );
          await application.evaluate(({ BrowserWindow }, update) => {
            (globalThis as ListeningFixtureMain).pendingListeningUiCall.page =
              update.page;
            for (const target of BrowserWindow.getAllWindows())
              for (const event of update.events)
                target.webContents.send("app:event", event);
          }, update);
          await expect(window.locator("[data-listening-stage]")).toHaveCount(1);
          await expect(
            window.locator(`[data-listening-stage=${progress}]`),
          ).toBeVisible();
          await expect(cancel).toBeEnabled();
          if (action === "play-arrangement-and-listen") {
            const coverage = window.getByRole("progressbar", {
              name: "Persisted capture coverage",
              exact: true,
            });
            await expect(coverage).toHaveAttribute("max", "8640000");
            await expect(coverage).toHaveAttribute(
              "value",
              progress === "capturing" ? "2880000" : "8640000",
            );
            await expect(
              window.getByText(
                "Coverage progress is not terminal verification",
                {
                  exact: false,
                },
              ),
            ).toBeVisible();
          }
          expect(
            await application.evaluate(
              () =>
                (globalThis as ListeningFixtureMain).pendingListeningUiCall
                  .result ?? null,
            ),
          ).toBeNull();
          await openView(window, "Workspace");
          await expect(operation).toHaveCount(1);
          await expect(operation).toHaveClass(/operation-running/u);
          await expect(operation).toContainText(`Listening pass: ${progress}`);
          await expect(
            window.getByRole("button", { name: "Stop agent", exact: true }),
          ).toBeEnabled();
          await openView(window, "Outputs");
        }
        if (stage === "cancelled") {
          await cancel.click();
          await expect(
            window.getByText("Await terminal status", { exact: false }),
          ).toBeVisible();
          const requests = await application.evaluate(
            () =>
              (globalThis as ListeningFixtureMain).pendingListeningUiCall
                .cancellationRequests,
          );
          expect(requests).toHaveLength(1);
          expect(requests[0]).toMatchObject({
            instanceId: agent.id,
            sessionId: session.id,
          });
          expect(requests[0]?.trace).toMatchObject({
            traceId: expect.any(String),
            correlationId: expect.any(String),
            causationId: expect.any(String),
          });
          expect(
            await application.evaluate(
              () =>
                (globalThis as ListeningFixtureMain).pendingListeningUiCall
                  .result ?? null,
            ),
          ).toBeNull();
        }
        // Switch only the selected UI session while the original invocation waits.
        const otherSession = {
          ...session,
          id: "synthetic-other-session",
          title: "Synthetic other session",
          activeAgents: [],
          selectedAgentInstanceId: undefined,
        };
        const switchSession = async (activeSessionId: string) => {
          await application.evaluate(
            ({ BrowserWindow }, event: DesktopAppEvent) => {
              for (const target of BrowserWindow.getAllWindows())
                target.webContents.send("app:event", event);
            },
            {
              type: "sessions.changed" as const,
              sessions: [session, otherSession],
              activeSessionId,
            },
          );
        };
        await switchSession(otherSession.id);
        await expect(window.locator("[data-listening-stage]")).toHaveCount(0);
        const terminal = pendingListeningFixture(owner, action, stage, 104);
        await application.evaluate(
          async (_electron, terminal) => {
            await (
              globalThis as ListeningFixtureMain
            ).pendingListeningUiCall.finish(
              { action: terminal.action, job: terminal.job },
              terminal.events,
            );
          },
          { ...terminal, action },
        );
        await expect(window.locator("[data-listening-stage]")).toHaveCount(0);
        await openView(window, "Workspace");
        await expect(operation).toHaveCount(0);
        await expect(
          window
            .getByLabel("Active Agent", { exact: true })
            .locator(`option[value="${agent.id}"]`),
        ).toHaveCount(0);
        await expect(
          window.getByRole("button", { name: "Stop agent", exact: true }),
        ).toHaveCount(0);
        await switchSession(session.id);
        const status = stage === "partial" ? "completed" : stage;
        await expect(operation).toHaveCount(1);
        await expect(operation).toHaveClass(
          new RegExp(`operation-${status}`, "u"),
        );
        await expect(window.locator(`.working-${status}`)).toBeVisible();
        await expect(
          window.getByRole("button", { name: "Stop agent", exact: true }),
        ).toHaveCount(0);
        await window
          .getByRole("textbox", { name: "Message the active agent" })
          .fill("Next request");
        await expect(
          window.getByRole("button", { name: "Send message", exact: true }),
        ).toBeEnabled();
        if (stage === "failed") {
          await expect(operation).toContainText("stale_native_preflight");
          await expect(operation).toContainText("Inspect the failure");
        }
        await openView(window, "Outputs");
        await expect(
          window.locator(`[data-listening-stage=${stage}]`),
        ).toBeVisible();
        await expect(cancel).toBeDisabled();
        if (stage === "failed") {
          await expect(
            window.getByRole("region", { name: "Listening failure evidence" }),
          ).toContainText("preflight.accepted-clock-age");
        }
        const result = await application.evaluate(() => ({
          result: (globalThis as ListeningFixtureMain).pendingListeningUiCall
            .result,
          cancellations: (globalThis as ListeningFixtureMain)
            .pendingListeningUiCall.cancellationRequests.length,
        }));
        expect(result).toEqual({
          result: { action, job: terminal.job },
          cancellations: stage === "cancelled" ? 1 : 0,
        });
      } finally {
        await application.close();
        await rm(profile, { recursive: true, force: true });
      }
    });
  }
}

test("records separate decision takes from Wiring without Live", async () => {
  const { application, profile } = await launchIsolatedDesktop(
    {},
    undefined,
    seedListeningContext,
  );
  try {
    const window = await application.firstWindow();
    // Recording does not require inference. Keep this fixture offline and
    // independent of the developer's installed weights.
    await application.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("events:decision-models");
      ipcMain.handle("events:decision-models", () => [
        { model: "tev1:4b", status: "ready", completed: 1, total: 1 },
      ]);
    });
    await expect(
      window.getByRole("combobox", { name: "Active Agent", exact: true }),
    ).toBeEnabled({ timeout: 30000 });
    await openView(window, "Wiring");
    await window.getByRole("button", { name: "Add decision agent…" }).click();
    const panel = window.locator(".decision-panel");
    await panel.getByLabel("Name", { exact: true }).fill("Pulse");
    await panel.getByLabel("Local model").selectOption("tev1:4b");
    await panel.getByLabel("Standing instructions").fill("Follow the bass.");
    await panel.getByRole("button", { name: "Create decision agent" }).click();
    const playback = panel.getByLabel("Allow clip launches and stops in Live");
    await expect(playback).toBeChecked();
    const record = window.getByRole("button", {
      name: "Record decisions",
      exact: true,
    });
    await record.click();
    await expect(window.getByText("Take 1", { exact: true })).toBeVisible();
    await expect(playback).toBeChecked();
    await playback.scrollIntoViewIfNeeded();
    await window.screenshot({ path: test.info().outputPath("wiring.png") });
    await window
      .getByRole("button", { name: "Stop recording", exact: true })
      .click();
    await expect(playback).toBeChecked();
    await playback.uncheck();
    await panel.getByRole("button", { name: "Save changes" }).click();
    await expect(
      panel.getByRole("button", { name: "Save changes" }),
    ).toHaveCount(0);
    await record.click();
    await expect(window.getByText("Take 2", { exact: true })).toBeVisible();
    await expect(playback).not.toBeChecked();
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("reopens the current stream context through typed IPC after restart", async () => {
  const launched = await launchIsolatedDesktop(
    {},
    undefined,
    seedListeningContext,
  );
  const { profile } = launched;
  let application: typeof launched.application | undefined =
    launched.application;
  let original: string | undefined;
  try {
    for (let cycle = 0; cycle < 2; cycle++) {
      application ??= await electron.launch({
        args: [desktopPath, `--user-data-dir=${join(profile, "electron")}`],
        cwd: process.cwd(),
        env: launched.environment,
      });
      const window = await application.firstWindow();
      await expect(
        window.getByRole("combobox", { name: "Active Agent", exact: true }),
      ).toBeEnabled({ timeout: 30_000 });
      await openView(window, "Outputs");
      await window
        .getByRole("button", { name: "Refresh Outputs", exact: true })
        .click();
      const sessions = await window.evaluate(() =>
        globalThis.window.desktop.agent.getSessions(),
      );
      await application.evaluate(
        ({ BrowserWindow }, event: DesktopAppEvent) => {
          for (const target of BrowserWindow.getAllWindows())
            target.webContents.send("app:event", event);
        },
        {
          type: "sessions.changed",
          sessions,
          activeSessionId: listeningFixtureSessionId,
        },
      );
      await window.getByLabel("Include historical context").check();
      const result = await window.evaluate(async (sessionId) => {
        const api = globalThis.window.desktop.entityContext;
        const page = await api.list({ sessionId, includeHistorical: true });
        if (page.entries.length !== 1)
          throw new Error("Expected one stream context");
        return api.get({
          sessionId,
          contextId: page.entries[0]!.contextId,
          includeHistorical: true,
        });
      }, listeningFixtureSessionId);
      expect(result.observation.schema).toBe("metric-record-stream-context/v1");
      if (cycle === 0) original = JSON.stringify(result.observation);
      else expect(JSON.stringify(result.observation)).toBe(original);
      await window
        .getByRole("button", {
          name: `View observation ${result.entry.contextId}`,
        })
        .click();
      const view = window.getByRole("region", { name: "Observation detail" });
      await expect(view).toContainText("electron-stream-capture");
      await expect(view).toContainText("48000 Hz");
      await expect(view).toContainText("mel-bands");
      await expect(view).toContainText("not a measurement summary");
      await expect(view).not.toContainText("RMS (dBFS");
      await application.close();
      application = undefined;
    }
  } finally {
    await application?.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("normal startup advertises metric listening and keeps producer credentials inside the isolated profile", async () => {
  const bridge = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  const address = bridge.address();
  if (address === null || typeof address === "string")
    throw new Error("Expected owned bridge port");
  const reservation = createServer();
  await new Promise<void>((resolve) =>
    reservation.listen(0, "127.0.0.1", resolve),
  );
  const signalAddress = reservation.address();
  if (signalAddress === null || typeof signalAddress === "string")
    throw new Error("Expected owned signal port");
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  );
  const token = "isolated-electron-producer-authentication-fixture";
  const { application, profile } = await launchIsolatedDesktop(
    {
      ABLETON_AGENT_TOKEN: token,
      ABLETON_AGENT_PORT: String(address.port),
    },
    signalAddress.port,
  );
  const storage = resolveLiveAgentStorage({
    environment: {
      LIVE_AGENT_HOME: join(profile, "live-agent"),
      LIVE_AGENT_PROFILE: "default",
    },
  });
  try {
    const window = await application.firstWindow();
    await expect(window).toHaveTitle("Signature");
    await expect
      .poll(async () => {
        try {
          return await readFile(storage.signalIngressSecretPath, "utf8");
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          )
            return null;
          throw error;
        }
      })
      .toBe(`${token}\n`);
    await expect
      .poll(async () => {
        try {
          return await readFile(storage.signalIngressDescriptorPath, "utf8");
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          )
            return null;
          throw error;
        }
      })
      .not.toBeNull();
    const descriptor: unknown = JSON.parse(
      await readFile(storage.signalIngressDescriptorPath, "utf8"),
    );
    expect(descriptor).toMatchObject({
      secretPath: storage.signalIngressSecretPath,
      port: signalAddress.port,
      maxFrameBytes: 2 * 1024 * 1024,
      listenerVersions: [5],
      listenerCapabilities: [
        "audio-listener/independent-metric-timelines-v1",
        "audio-listener/mel-band-timelines-v1",
        "audio-listener/analyzer-timelines-v1",
        "audio-listener/finite-metric-stream-v1",
      ],
    });
    expect(JSON.stringify(descriptor)).not.toContain(token);
    await expect(window.locator("body")).not.toContainText(token);
  } finally {
    await application.close();
    await new Promise<void>((resolve, reject) =>
      bridge.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(profile, { recursive: true, force: true });
  }
});

test("launches the built desktop contract securely", async () => {
  const { application, profile, environment } = await launchIsolatedDesktop();
  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");
    await expect
      .poll(async () => {
        const preferences = await window.evaluate(() =>
          globalThis.window.desktop.preferences.get(),
        );
        return preferences.abletonPort;
      })
      .toBe(Number(environment.ABLETON_AGENT_PORT));
    await expect(window).toHaveTitle("Signature");
    await expect(
      window.getByRole("navigation", { name: "Application views" }),
    ).toBeVisible();
    await expect(
      window.getByRole("button", { name: "Workspace" }),
    ).toBeVisible();
    await window.getByRole("button", { name: "Hide project sidebar" }).click();
    await expect(
      window.getByRole("complementary", { name: "Project outline" }),
    ).toHaveCount(0);
    await window.getByRole("button", { name: "Show project sidebar" }).click();
    await expect(
      window.getByRole("complementary", { name: "Project outline" }),
    ).toBeVisible();
    await window
      .getByRole("button", { name: "Hide inspector sidebar" })
      .click();
    await expect(
      window.getByRole("complementary", { name: "Inspector workspace" }),
    ).toBeHidden();
    await window
      .getByRole("button", { name: "Show inspector sidebar" })
      .click();
    await expect(
      window.getByRole("complementary", { name: "Inspector workspace" }),
    ).toBeVisible();
    await window
      .getByRole("button", { name: "Hide application toolbar" })
      .click();
    await expect(window.locator("#application-toolbar")).toHaveCount(0);
    await expect(
      window.getByRole("navigation", { name: "Application views" }),
    ).toBeVisible();
    await window
      .getByRole("button", { name: "Show application toolbar" })
      .click();
    await expect(window.locator("#application-toolbar")).toBeVisible();
    const composer = window.getByRole("textbox", {
      name: "Message the active agent",
    });
    await composer.fill("Keep this draft");
    const views = window.getByRole("navigation", { name: "Application views" });
    await views.getByRole("button", { name: "More", exact: true }).click();
    for (const advanced of ["Browser", "Diagnostics"]) {
      await expect(
        views.getByRole("menuitem", { name: advanced, exact: true }),
      ).toHaveCount(0);
    }
    await views.getByRole("menuitem", { name: "Settings" }).click();
    await expect(composer).toHaveCount(0);
    await window.getByRole("checkbox", { name: "Show advanced views" }).check();
    await window.getByRole("button", { name: "Save settings" }).click();
    await openView(window, "Browser");
    await expect(
      window.getByRole("heading", { name: "Browser & plug-ins" }),
    ).toBeVisible();
    await views.getByRole("button", { name: "More", exact: true }).click();
    await expect(
      views.getByRole("menuitem", { name: "Diagnostics", exact: true }),
    ).toBeVisible();
    await window.keyboard.press("Escape");

    await openView(window, "Agents");
    await expect(
      window.getByRole("heading", { name: "Agents", exact: true }),
    ).toBeVisible();
    await expect(composer).toHaveCount(0);

    await openView(window, "Wiring");
    await expect(
      window.getByRole("heading", { name: "Wiring", exact: true }),
    ).toBeVisible();
    await expect(composer).toHaveCount(0);
    await expect(
      window.getByText("No Live Events. Add one to watch a clip or knob."),
    ).toBeVisible();

    await openView(window, "Skills");
    await expect(
      window.getByRole("heading", { name: "Skills", exact: true }),
    ).toBeVisible();
    await expect(composer).toHaveCount(0);
    await window.getByText("/mix-review", { exact: true }).first().click();
    await expect(
      window.getByRole("textbox", { name: "Markdown instructions" }),
    ).toBeVisible();
    await window.getByRole("tab", { name: "Skill overview" }).click();
    await expect(window.getByRole("textbox", { name: "Name" })).toBeDisabled();
    await expect(
      window.getByRole("textbox", { name: "Description" }),
    ).toBeDisabled();

    await openView(window, "Profile");
    await expect(
      window.getByRole("heading", { name: "Profiles", exact: true }),
    ).toBeVisible();
    await expect(composer).toHaveCount(0);
    await expect(
      window.getByRole("heading", { name: "System", exact: true }),
    ).toBeVisible();
    await window
      .getByRole("button", { name: "Expand unassigned Live Sets" })
      .click();
    await window
      .getByRole("button", { name: "Expand No connected Live Set Live Set" })
      .click();
    await expect(
      window.getByText("In memory · saves on first customization"),
    ).toBeVisible();
    await expect(
      window.getByText(/Profile switching is disabled/u),
    ).toBeVisible();
    await expect(
      window.getByLabel("Active Profile", { exact: true }),
    ).toBeDisabled();
    await window.getByRole("button", { name: "Create profile" }).click();
    await window.getByLabel("New profile").fill("ambient");
    await window.getByRole("button", { name: "Create", exact: true }).click();
    const ambientProfile = window.getByRole("button", {
      name: "ambient",
      exact: true,
    });
    await expect(ambientProfile).toBeVisible();
    await ambientProfile.click({ button: "right" });
    await expect(
      window.getByRole("menuitem", { name: "Rename" }),
    ).toBeVisible();
    await expect(window.getByText("Selected artifact")).toHaveCount(0);

    const isolation = await window.evaluate(() => ({
      desktop: typeof globalThis.window.desktop,
      require: typeof (window as unknown as { require?: unknown }).require,
      process: typeof (window as unknown as { process?: unknown }).process,
    }));
    expect(isolation).toEqual({
      desktop: "object",
      require: "undefined",
      process: "undefined",
    });

    const shortcutModifier = process.platform === "darwin" ? "Meta" : "Control";
    await window.keyboard.press(`${shortcutModifier}+,`);
    await expect(
      window.getByRole("heading", { name: "Settings" }),
    ).toBeVisible();
    const activeWorkTimeout = window.getByRole("spinbutton", {
      name: "Active-work timeout (minutes)",
    });
    await expect(activeWorkTimeout).toBeVisible();
    await expect(activeWorkTimeout).toHaveAttribute("min", "0");
    await expect(activeWorkTimeout).toHaveAttribute("max", "120");
    const reasoningVisibility = window.getByRole("combobox", {
      name: "Agent reasoning visibility",
    });
    await expect(reasoningVisibility).toBeVisible();
    await expect(reasoningVisibility).toHaveValue("concise");
    await reasoningVisibility.selectOption("detailed");
    await expect(reasoningVisibility).toHaveValue("detailed");
    await expect(composer).toHaveCount(0);
    await window.keyboard.press(`${shortcutModifier}+k`);
    await expect(
      window.getByRole("region", {
        name: "Conversation and operation timeline",
      }),
    ).toBeVisible();
    await expect(composer).toBeEnabled();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("Keep this draft");
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("exposes essential landmarks and labels", async () => {
  const { application, profile } = await launchIsolatedDesktop();
  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");
    await expect(window.locator("main#main-content")).toBeVisible();
    await expect(window.locator("header")).toBeVisible();
    await expect(window.locator("nav[aria-label]")).toHaveCount(1);
    const unnamedButtons = await window
      .locator("button")
      .evaluateAll(
        (buttons) =>
          buttons.filter(
            (button) =>
              !button.getAttribute("aria-label")?.trim() &&
              !button.textContent?.trim(),
          ).length,
      );
    expect(unnamedButtons).toBe(0);
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("renders useful successful and blocked tool disclosures", async () => {
  const { application, profile } = await launchAutomationDesktop();
  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");
    const rendererUrl = window.url();
    await expect
      .poll(
        () =>
          window.evaluate(async () => {
            const desktop = (
              window as unknown as {
                desktop: ElectronTestDesktopApi;
              }
            ).desktop;
            try {
              const agents = await desktop.agents.listActive();
              return agents[0]?.id ?? "";
            } catch {
              return "";
            }
          }),
        { timeout: 15_000 },
      )
      .not.toBe("");
    const agentInstanceId = await window.evaluate(async () => {
      const desktop = (
        window as unknown as {
          desktop: ElectronTestDesktopApi;
        }
      ).desktop;
      const agents = await desktop.agents.listActive();
      const selected = agents[0];
      if (selected === undefined)
        throw new Error("Expected an active test agent");
      return selected.id;
    });

    const publish = async (events: readonly unknown[]) => {
      const delivered = await application.evaluate(
        ({ BrowserWindow }, input) => {
          const desktopWindow = BrowserWindow.getAllWindows().find(
            (candidate) => candidate.webContents.getURL() === input.url,
          );
          for (const event of input.events)
            desktopWindow?.webContents.send("app:event", event);
          return desktopWindow !== undefined;
        },
        { events, url: rendererUrl },
      );
      expect(delivered).toBe(true);
    };

    const disclosureEvents = [
      {
        type: "operation.changed",
        agentInstanceId,
        operation: {
          id: "inspect-parameters",
          label: "Inspect device parameters · sine-kick › Operator",
          toolName: "ableton_devices",
          action: "inspect-parameters",
          status: "running",
          request: {
            details: [
              { label: "Expected Name", value: "sine-kick" },
              { label: "Expected Device Name", value: "Operator" },
              { label: "Limit", value: "128" },
            ],
          },
          warnings: [],
          changed: [],
          unchanged: [],
          retryable: false,
          undoable: false,
          timestamp: 1,
        },
      },
      {
        type: "operation.changed",
        agentInstanceId,
        operation: {
          id: "inspect-parameters",
          label: "Inspect device parameters · sine-kick › Operator",
          status: "completed",
          outcome: {
            kind: "observed",
            details: [
              { label: "Total Parameters", value: "195" },
              { label: "Parameters", value: "128 items" },
            ],
          },
          durationMs: 420,
          warnings: [],
          changed: [],
          unchanged: [],
          retryable: false,
          undoable: false,
          timestamp: 2,
        },
      },
      {
        type: "operation.changed",
        agentInstanceId,
        operation: {
          id: "blocked-shell",
          label: "Run shell command",
          toolName: "bash",
          status: "failed",
          request: {
            details: [
              {
                label: "Command",
                value: "tail -n +32 <spill-file>",
                format: "code",
              },
            ],
          },
          failure: {
            source: "application_policy",
            code: "shell_policy_blocked",
            message: "Blocked by shell safety policy",
            recovery: "Use bounded tail -n N or a jq slice.",
            details: [
              {
                label: "Shell Policy",
                value: '{ "stage": "unbounded_output" }',
                format: "code",
              },
            ],
          },
          warnings: [],
          changed: [],
          unchanged: [],
          retryable: false,
          undoable: false,
          timestamp: 3,
        },
      },
      {
        type: "operation.changed",
        agentInstanceId,
        operation: {
          id: "changed-set-listening",
          label: "Play Session clip and listen",
          toolName: "ableton_listening",
          status: "failed",
          failure: {
            source: "application_policy",
            code: "live_set_changed",
            message: "This chat is bound to a different Ableton Live Set.",
            recovery: "Start a new chat with the current Live Set open.",
            details: [],
          },
          warnings: [],
          changed: [],
          unchanged: [],
          retryable: false,
          undoable: false,
          timestamp: 4,
        },
      },
      {
        type: "operation.changed",
        agentInstanceId,
        operation: {
          id: "subagent-read",
          label: "Compose: Read session overview",
          toolName: "ableton_session",
          subagentLabel: "Compose",
          status: "completed",
          warnings: [],
          changed: [],
          unchanged: [],
          retryable: false,
          undoable: false,
          timestamp: 5,
        },
      },
    ];

    await publish(disclosureEvents);
    const successful = window
      .locator("details.operation")
      .filter({ hasText: "Device parameters · sine-kick › Operator" });
    await expect(successful.locator("summary")).toContainText("420 ms");
    await successful.locator("summary").click();
    await expect(successful).toContainText("Requested");
    await expect(successful).toContainText("Expected Device Name");
    await expect(successful).toContainText("Observed");
    await expect(successful).toContainText("195");
    await expect(successful).not.toContainText("Changed:");

    const blocked = window
      .locator("details.operation")
      .filter({ hasText: "Run shell command" });
    await blocked.locator("summary").click();
    await expect(blocked).toContainText("Blocked by application policy");
    await expect(blocked).toContainText("shell_policy_blocked");
    await expect(blocked).toContainText("How to correct it");
    await expect(blocked).toContainText("tail -n +32 <spill-file>");
    await expect(blocked).not.toContainText("The user rejected this tool call");
    const changedSet = window
      .locator("details.operation")
      .filter({ hasText: "Play Session clip and listen" });
    await changedSet.locator("summary").click();
    await expect(changedSet).toContainText("live_set_changed");
    await expect(changedSet).toContainText(
      "Start a new chat with the current Live Set open.",
    );
    await expect(changedSet).not.toContainText("Permission denied");
    const subagentOperation = window.locator(
      "details.operation.operation-subagent",
    );
    await expect(subagentOperation).toHaveCount(1);
    await expect(
      subagentOperation.locator(".operation-subagent-label"),
    ).toHaveText("Compose");
    await expect(subagentOperation.locator(".operation-label")).toHaveText(
      "Read session overview",
    );
    await expect(subagentOperation).toHaveCSS(
      "border-left-color",
      "rgb(224, 224, 90)",
    );
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("can scroll back to the final line of a reply that grew offscreen", async () => {
  const { application, profile } = await launchAutomationDesktop();
  try {
    const window = await application.firstWindow();
    const timeline = window.locator(".timeline");
    await expect(
      window.getByRole("textbox", { name: "Message the active agent" }),
    ).toBeEnabled({ timeout: 15_000 });
    const agentId = await window.evaluate(async () => {
      const [agent] = await globalThis.window.desktop.agents.listActive();
      if (!agent) throw new Error("Expected an active test agent");
      return agent.id;
    });
    const publish = (messages: { messageId: string; content: string }[]) =>
      application.evaluate(
        ({ BrowserWindow }, input) => {
          const target = BrowserWindow.getAllWindows().find(
            (w) => w.webContents.getURL() === input.url,
          );
          if (!target) throw new Error("Expected desktop window");
          for (const message of input.messages)
            target.webContents.send("app:event", {
              type: "agent.message_complete",
              agentInstanceId: input.agentId,
              ...message,
            });
        },
        { agentId, url: window.url(), messages },
      );
    await publish(
      Array.from({ length: 75 }, (_, i) => ({
        messageId: `reply-${i}`,
        content: `Earlier reply ${i}`,
      })),
    );
    await expect(timeline.locator(".message")).toHaveCount(75);
    await timeline.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(
      timeline.getByText("Earlier reply 0", { exact: true }),
    ).toBeInViewport();
    await publish([
      {
        messageId: "reply-74",
        content:
          "Listening detail.\n\n".repeat(60) + "End of listening report.",
      },
    ]);
    const last = timeline.getByText("End of listening report.", {
      exact: true,
    });
    await expect(last).toBeAttached();
    await timeline.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(last).toBeInViewport({ ratio: 1 });
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("supports a terminal-sized chat-only window", async () => {
  const { application, profile } = await launchIsolatedDesktop();

  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");

    await window.getByRole("button", { name: "Hide project sidebar" }).click();
    await window
      .getByRole("button", { name: "Hide inspector sidebar" })
      .click();
    await window
      .getByRole("button", { name: "Hide application toolbar" })
      .click();

    const size = await application.evaluate(({ BrowserWindow }) => {
      const desktopWindow = BrowserWindow.getAllWindows()[0];
      if (desktopWindow === undefined)
        throw new Error("Desktop window missing");
      desktopWindow.setSize(320, 360);
      return desktopWindow.getSize();
    });

    expect(size).toEqual([320, 360]);
    const welcomeLogo = window.getByRole("img", {
      name: "Signature — Find your sonic signature",
    });
    await expect(welcomeLogo).toBeInViewport({ ratio: 1 });
    expect(
      await welcomeLogo.evaluate(
        (element) =>
          element instanceof HTMLImageElement && element.naturalWidth > 0,
      ),
    ).toBe(true);
    await expect(
      window.getByRole("region", {
        name: "Conversation and operation timeline",
      }),
    ).toBeVisible();
    const composer = window.getByRole("textbox", {
      name: "Message the active agent",
    });
    await expect(composer).toBeVisible();
    await composer.fill("Compact chat");
    await expect(composer).toHaveValue("Compact chat");
    await expect(
      window.getByRole("button", { name: "Show application toolbar" }),
    ).toBeVisible();
    await expect(
      window.getByRole("button", { name: "Show project sidebar" }),
    ).toBeVisible();
    await expect(
      window.getByRole("button", { name: "Show inspector sidebar" }),
    ).toBeVisible();
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("accepts an MCP-style user message in the visible desktop session", async () => {
  const profilePath = await mkdtemp(
    join(process.cwd(), "ableton-agent-electron-automation-"),
  );
  const descriptorPath = join(profilePath, "automation-endpoint.json");
  const application = await electron.launch({
    args: [
      desktopPath,
      "--automation",
      "--automation-profile",
      profilePath,
      "--automation-agent",
      "default",
      "--automation-yolo",
      "--automation-metric-listeners",
    ],
    cwd: process.cwd(),
    env: await isolatedTestEnvironment(profilePath, {}, undefined, true),
  });
  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");
    const storage = resolveLiveAgentStorage({
      environment: {
        LIVE_AGENT_HOME: join(profilePath, "live-agent"),
        LIVE_AGENT_PROFILE: "automation",
      },
    });
    await expect
      .poll(async () => {
        try {
          const descriptor: unknown = JSON.parse(
            await readFile(storage.signalIngressDescriptorPath, "utf8"),
          );
          return descriptor;
        } catch (error) {
          if (!(
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          ))
            throw error;
          return null;
        }
      })
      .toMatchObject({
        listenerVersions: [5],
        listenerCapabilities: [
          "audio-listener/independent-metric-timelines-v1",
          "audio-listener/mel-band-timelines-v1",
          "audio-listener/analyzer-timelines-v1",
          "audio-listener/finite-metric-stream-v1",
        ],
      });
    await expect
      .poll(
        async () =>
          sendAutomationMessage({
            descriptorPath,
            message: "Verify this message is visible in the desktop app.",
          })
            .then(() => "accepted")
            .catch(() => "waiting"),
        { timeout: 15_000 },
      )
      .toBe("accepted");
    await expect(
      window.getByText("Verify this message is visible in the desktop app.", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      window.getByText("YOLO", { exact: true }).first(),
    ).toBeVisible();
  } finally {
    await application.close();
    await rm(profilePath, { recursive: true, force: true });
  }
});

test("renders plan.md in the Inspector and routes composer approval through IPC", async () => {
  const { application, profile } = await launchIsolatedDesktop();
  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");
    await expect
      .poll(
        () =>
          window.evaluate(async () => {
            const desktop = (
              window as unknown as {
                desktop: {
                  lifecycle: { get: () => Promise<string> };
                };
              }
            ).desktop;
            return await desktop.lifecycle.get();
          }),
        { timeout: 30_000 },
      )
      .toMatch(/ready|degraded/u);
    const agentInstanceId = await window.evaluate(async () => {
      const desktop = (
        window as unknown as {
          desktop: {
            agent: {
              getSessions: () => Promise<
                Array<{ selectedAgentInstanceId?: string }>
              >;
              createSession: () => Promise<string>;
            };
          };
        }
      ).desktop;
      let sessions = await desktop.agent.getSessions();
      if (!sessions.some((session) => session.selectedAgentInstanceId)) {
        await desktop.agent.createSession();
        sessions = await desktop.agent.getSessions();
      }
      const selected = sessions.find(
        (session) => session.selectedAgentInstanceId !== undefined,
      )?.selectedAgentInstanceId;
      if (selected === undefined) throw new Error("Selected agent missing");
      return selected;
    });
    await expect(
      window.getByLabel("Active Agent", { exact: true }),
    ).toHaveValue(agentInstanceId);
    const composer = window.getByRole("textbox", {
      name: "Message the active agent",
    });
    await composer.fill("Preserve this ordinary draft");
    await window
      .getByRole("button", { name: "Hide inspector sidebar" })
      .click();
    await expect(
      window.getByRole("complementary", { name: "Inspector workspace" }),
    ).toBeHidden();

    await application.evaluate(
      ({ BrowserWindow }, selectedAgentInstanceId: string) => {
        const desktopWindow = BrowserWindow.getAllWindows()[0];
        if (desktopWindow === undefined)
          throw new Error("Desktop window missing");
        desktopWindow.webContents.send("app:event", {
          type: "agent.elicitation_requested",
          agentInstanceId: selectedAgentInstanceId,
          request: {
            requestId: "electron-question",
            message: "Choose the arrangement density.",
            properties: {
              density: {
                type: "string",
                title: "Density",
                enum: ["Sparse", "Dense"],
                allowFreeform: true,
                minLength: 1,
                maxLength: 8_192,
              },
            },
            required: ["density"],
          },
        });
      },
      agentInstanceId,
    );
    await expect(window.getByRole("radio", { name: "Sparse" })).toBeVisible();
    await expect(window.getByRole("radio", { name: "Dense" })).toBeVisible();
    await expect(
      window.getByRole("textbox", { name: "Custom answer for Density" }),
    ).toBeVisible();
    const questionDeck = window.locator(".elicitation-deck");
    const questionBefore = await questionDeck.boundingBox();
    const questionResize = window.getByRole("separator", {
      name: "Resize question panel",
    });
    const questionResizeBox = await questionResize.boundingBox();
    if (questionBefore === null || questionResizeBox === null) {
      throw new Error("Question panel geometry is unavailable");
    }
    await window.mouse.move(
      questionResizeBox.x + questionResizeBox.width / 2,
      questionResizeBox.y + questionResizeBox.height / 2,
    );
    await window.mouse.down();
    await window.mouse.move(
      questionResizeBox.x + questionResizeBox.width / 2,
      questionResizeBox.y - 45,
    );
    await window.mouse.up();
    await expect
      .poll(async () => (await questionDeck.boundingBox())?.height)
      .toBeGreaterThan(questionBefore.height + 25);
    await application.evaluate(
      ({ BrowserWindow }, selectedAgentInstanceId: string) => {
        const desktopWindow = BrowserWindow.getAllWindows()[0];
        if (desktopWindow === undefined)
          throw new Error("Desktop window missing");
        desktopWindow.webContents.send("app:event", {
          type: "agent.elicitation_completed",
          requestId: "electron-question",
          action: "cancel",
          agentInstanceId: selectedAgentInstanceId,
        });
      },
      agentInstanceId,
    );
    await expect(composer).toHaveValue("Preserve this ordinary draft");

    const revision = "a".repeat(64);
    const updatedAt = new Date().toISOString();
    await application.evaluate(
      (
        { BrowserWindow },
        payload: {
          agentInstanceId: string;
          revision: string;
          updatedAt: string;
        },
      ) => {
        const desktopWindow = BrowserWindow.getAllWindows()[0];
        if (desktopWindow === undefined)
          throw new Error("Desktop window missing");
        desktopWindow.webContents.send("app:event", {
          type: "agent.plan_artifact_changed",
          agentInstanceId: payload.agentInstanceId,
          artifact: {
            exists: true,
            productionSessionId: "electron-production-session",
            content:
              "# Electron plan\n\n- Inspect the Arrangement\n- Place existing clips\n\n## Implementation\n\nPreserve the canonical plan artifact.",
            revision: payload.revision,
            updatedAt: payload.updatedAt,
            bytes: 139,
          },
        });
        desktopWindow.webContents.send("app:event", {
          type: "agent.plan_approval_requested",
          agentInstanceId: payload.agentInstanceId,
          request: {
            requestId: "electron-plan-request",
            summary: "Electron approval plan",
            planContent:
              "# Electron plan\n\n- Inspect the Arrangement\n- Place existing clips\n\n## Implementation\n\nPreserve the canonical plan artifact.",
            planRevision: payload.revision,
            planUpdatedAt: payload.updatedAt,
            recommendedAction: "interactive",
            actions: ["interactive", "exit_only"],
          },
        });
        desktopWindow.webContents.send("app:event", {
          type: "approval.requested",
          agentInstanceId: payload.agentInstanceId,
          approval: {
            id: "electron-tool-approval",
            title: "Create arrangement clips",
            risk: "medium",
            summary: "Create the clips described by the plan.",
            changes: ["Create two clips"],
            destructive: false,
          },
        });
      },
      {
        agentInstanceId,
        revision,
        updatedAt,
      },
    );

    await expect(
      window.getByRole("complementary", { name: "Inspector workspace" }),
    ).toBeVisible();
    await expect(window.getByRole("tab", { name: "Plan" })).toBeVisible();
    await expect(window.getByRole("tab", { name: "Approval" })).toBeVisible();
    const contextTab = window.getByRole("tab", { name: "Context" });
    await contextTab.click();
    await expect(
      window.getByText("Waiting for token usage from Copilot."),
    ).toBeVisible();
    const contextAgent = await window.evaluate(async (id) => {
      const { desktop } = window as unknown as {
        desktop: ElectronTestDesktopApi;
      };
      return (await desktop.agent.getSessions())
        .flatMap(({ activeAgents }) => activeAgents)
        .find((agent) => agent.id === id);
    }, agentInstanceId);
    if (contextAgent === undefined) throw new Error("Context agent missing");
    const sdkSessionId =
      contextAgent.sdkSessionId ?? "synthetic-context-session";
    const contextEvents: DesktopAppEvent[] = [
      {
        type: "agent.context_usage_changed",
        agentInstanceId,
        sdkSessionId,
        usage: {
          currentTokens: 300,
          tokenLimit: 800,
          systemTokens: 100,
          conversationTokens: 200,
          compactions: 1,
          failedCompactions: 0,
        },
      },
      ...(contextAgent.sdkSessionId === undefined
        ? [
            {
              type: "agent.instance_changed" as const,
              instance: { ...contextAgent, sdkSessionId },
              change: "session-rotated" as const,
            },
          ]
        : []),
    ];
    await application.evaluate(({ BrowserWindow }, events) => {
      const target = BrowserWindow.getAllWindows()[0];
      if (target === undefined) throw new Error("Desktop window missing");
      for (const event of events) target.webContents.send("app:event", event);
    }, contextEvents);
    const contextBudget = window.getByRole("region", {
      name: "Context budget",
    });
    await expect(contextBudget.locator(".context-budget-total")).toHaveText(
      "Estimated usage\n300 / 800 tokens used",
      { useInnerText: true },
    );
    const meter = contextBudget.getByRole("meter", {
      name: "Context window usage",
    });
    await expect(meter).toHaveAttribute("aria-valuenow", "300");
    await expect(meter.locator('[data-token-kind="system"]')).toHaveCSS(
      "background-color",
      "rgb(180, 140, 242)",
    );
    await expect(
      meter.locator('[data-token-kind="conversation"]'),
    ).toBeVisible();
    await expect(contextBudget.locator("dt")).toHaveText([
      "System messages",
      "Tool definitions",
      "Conversation",
      "Compactions",
    ]);
    await expect(contextBudget.locator("dd")).toHaveText([
      "100",
      "Not reported",
      "200",
      "1",
    ]);
    await expect(window.getByText("Electron approval plan")).toHaveCount(0);
    await window.getByRole("tab", { name: "Plan" }).click();
    await expect(window.locator(".plan-approval-content li")).toHaveCount(2);
    await expect(
      window.getByRole("heading", { name: "Implementation" }),
    ).toBeVisible();
    await expect(
      window.getByRole("region", { name: "Session plan" }),
    ).toBeVisible();
    await expect(
      window.getByRole("region", { name: "Plan approval" }),
    ).toBeVisible();
    await window
      .getByRole("tab", { name: "Plan" })
      .dragTo(window.locator(".inspector-split-drop-after").first());
    await expect(window.locator(".inspector-pane")).toHaveCount(2);
    const paneDivider = window.locator(".inspector-pane-divider");
    await expect(paneDivider).toBeVisible();
    const paneContents = window.locator(".inspector-pane-content");
    await expect(paneContents).toHaveCount(2);
    await expect
      .poll(() =>
        paneContents.evaluateAll((elements) =>
          elements.every(
            (element) => getComputedStyle(element).overflowY === "auto",
          ),
        ),
      )
      .toBe(true);
    const firstPaneBefore = await window
      .locator(".inspector-pane")
      .first()
      .boundingBox();
    const dividerBox = await paneDivider.boundingBox();
    if (firstPaneBefore === null || dividerBox === null) {
      throw new Error("Inspector split geometry is unavailable");
    }
    await window.mouse.move(
      dividerBox.x + dividerBox.width / 2,
      dividerBox.y + dividerBox.height / 2,
    );
    await window.mouse.down();
    await window.mouse.move(
      dividerBox.x + dividerBox.width / 2,
      dividerBox.y + 45,
    );
    await window.mouse.up();
    await expect
      .poll(
        async () =>
          (await window.locator(".inspector-pane").first().boundingBox())
            ?.height,
      )
      .toBeGreaterThan(firstPaneBefore.height + 25);
    await window.getByRole("button", { name: "Approve and continue" }).click();
    await expect(
      window.getByText("This plan request is no longer pending."),
    ).toBeVisible();
    await expect(window.getByText("Electron approval plan")).toHaveCount(0);
    await application.evaluate(
      ({ BrowserWindow }, selectedAgentInstanceId: string) => {
        const desktopWindow = BrowserWindow.getAllWindows()[0];
        if (desktopWindow === undefined)
          throw new Error("Desktop window missing");
        desktopWindow.webContents.send("app:event", {
          type: "agent.plan_approval_completed",
          requestId: "electron-plan-request",
          approved: false,
          agentInstanceId: selectedAgentInstanceId,
        });
      },
      agentInstanceId,
    );
    await expect(composer).toHaveValue("Preserve this ordinary draft");
    await window.getByRole("button", { name: "Edit Markdown" }).click();
    const planEditor = window.getByRole("textbox", { name: "Plan Markdown" });
    await expect(planEditor).toHaveValue(/# Electron plan/u);
    await window.getByRole("button", { name: "Cancel" }).click();
    await expect(composer).toHaveValue("Preserve this ordinary draft");
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("fills the content area with a usable conversation at common widths", async () => {
  const { application, profile } = await launchIsolatedDesktop();
  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");
    await expect(window.locator(".workspace")).toBeVisible({
      timeout: 30_000,
    });
    for (const [width, height] of [
      [1440, 827],
      [1100, 900],
    ] as const) {
      await application.evaluate(
        ({ BrowserWindow }, size) => {
          BrowserWindow.getAllWindows()[0]?.setSize(size.width, size.height);
        },
        { width, height },
      );
      const measure = () =>
        window.evaluate(() => {
          const box = (selector: string) =>
            document.querySelector(selector)?.getBoundingClientRect();
          const rail = box(".navigation-rail");
          return {
            viewport: document.documentElement.clientWidth,
            main: Math.round(box("#main-content")?.width ?? 0),
            workspace: Math.round(box(".workspace")?.width ?? 0),
            conversation: Math.round(box("section.conversation")?.width ?? 0),
            clippedLabels: Array.from(
              document.querySelectorAll<HTMLElement>(
                ".navigation-rail .rail-item span",
              ),
            )
              .filter((label) => {
                const rect = label.getBoundingClientRect();
                return (
                  rail === undefined ||
                  rect.left < rail.left ||
                  rect.right > rail.right
                );
              })
              .map((label) => label.textContent),
          };
        });
      await expect
        .poll(async () => (await measure()).viewport)
        .toBeLessThanOrEqual(width);
      await expect
        .poll(async () => {
          const layout = await measure();
          return {
            fillsContent: layout.workspace >= layout.main - 1,
            usableConversation: layout.conversation >= 400,
            clippedLabels: layout.clippedLabels,
            layout,
          };
        })
        .toMatchObject({
          fillsContent: true,
          usableConversation: true,
          clippedLabels: [],
        });
    }
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("resizes both workspace sidebars and restores their session widths", async () => {
  const { application, profile } = await launchIsolatedDesktop();
  try {
    const window = await application.firstWindow();
    await window.waitForLoadState("domcontentloaded");
    await expect
      .poll(
        () =>
          window.evaluate(async () => {
            const desktop = (
              window as unknown as {
                desktop: {
                  lifecycle: { get: () => Promise<string> };
                };
              }
            ).desktop;
            return await desktop.lifecycle.get();
          }),
        { timeout: 30_000 },
      )
      .toMatch(/ready|degraded/u);
    await application.evaluate(({ BrowserWindow }) => {
      const desktopWindow = BrowserWindow.getAllWindows()[0];
      if (desktopWindow === undefined) {
        throw new Error("Desktop window missing");
      }
      desktopWindow.setSize(1440, 780);
    });
    const workspace = window.locator(".workspace");
    await expect(workspace).toBeVisible({ timeout: 30_000 });
    const project = window.getByRole("complementary", {
      name: "Project outline",
    });
    const inspector = window.getByRole("complementary", {
      name: "Inspector workspace",
    });
    const leftHandle = window.locator(".sidebar-resize-handle-left");
    const rightHandle = window.locator(".sidebar-resize-handle-right");
    await expect(project).toBeVisible();
    await expect(inspector).toBeVisible();
    await expect(leftHandle).toBeVisible();
    await expect(rightHandle).toBeVisible();
    const projectBefore = await project.boundingBox();
    const inspectorBefore = await inspector.boundingBox();
    const leftHandleBox = await leftHandle.boundingBox();
    if (
      projectBefore === null ||
      inspectorBefore === null ||
      leftHandleBox === null
    ) {
      throw new Error("Workspace resize geometry is unavailable");
    }

    await window.mouse.move(
      leftHandleBox.x + leftHandleBox.width / 2,
      leftHandleBox.y + 40,
    );
    await window.mouse.down();
    await window.mouse.move(leftHandleBox.x + 70, leftHandleBox.y + 40);
    await window.mouse.up();
    await expect
      .poll(async () => (await project.boundingBox())?.width)
      .toBeGreaterThan(projectBefore.width + 40);
    const expandedProject = await project.boundingBox();
    const rightHandleBox = await rightHandle.boundingBox();
    if (expandedProject === null || rightHandleBox === null) {
      throw new Error("Updated workspace resize geometry is unavailable");
    }

    await window.mouse.move(
      rightHandleBox.x + rightHandleBox.width / 2,
      rightHandleBox.y + 40,
    );
    await window.mouse.down();
    await window.mouse.move(rightHandleBox.x - 70, rightHandleBox.y + 40);
    await window.mouse.up();
    await expect
      .poll(async () => (await inspector.boundingBox())?.width)
      .toBeGreaterThan(inspectorBefore.width + 40);
    const expandedHandleBox = await rightHandle.boundingBox();
    if (expandedHandleBox === null) {
      throw new Error("Expanded Inspector resize handle is unavailable");
    }
    await window.mouse.move(
      expandedHandleBox.x + expandedHandleBox.width / 2,
      expandedHandleBox.y + 40,
    );
    await window.mouse.down();
    await window.mouse.move(0, expandedHandleBox.y + 40);
    await window.mouse.up();
    await expect
      .poll(async () => (await inspector.boundingBox())?.width)
      .toBeGreaterThan(560);
    await expect
      .poll(
        async () =>
          (await window.locator("section.conversation").boundingBox())?.width,
      )
      .toBeGreaterThanOrEqual(319);
    const expandedInspector = await inspector.boundingBox();
    if (expandedInspector === null) {
      throw new Error("Expanded Inspector geometry is unavailable");
    }

    await window.getByRole("button", { name: "Hide project sidebar" }).click();
    await expect(project).toHaveCount(0);
    await window.getByRole("button", { name: "Show project sidebar" }).click();
    await expect
      .poll(async () => (await project.boundingBox())?.width)
      .toBeCloseTo(expandedProject.width, 0);
    await expect
      .poll(async () => (await inspector.boundingBox())?.width)
      .toBeCloseTo(expandedInspector.width, 0);
  } finally {
    await application.close();
    await rm(profile, { recursive: true, force: true });
  }
});
