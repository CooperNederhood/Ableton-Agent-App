import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import { mkdir, readFile, rm, writeFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { _electron as electron, expect, test } from "@playwright/test";
import { AbletonBridgeService } from "@ableton-agent/bridge";
import { sendAutomationMessage } from "@ableton-agent/debug-control";
import { automationDiscoveryDescriptorSchema } from "@ableton-agent/debug-control/contracts";
import { InMemoryEventPublisher } from "@ableton-agent/shared";
import { devicesMapModulationParamsSchema } from "@ableton-agent/tools";
import {
  bindFixtureProject,
  stageFixture,
  validateFixture,
} from "@ableton-agent/test-support/integration";
import { resolveBridgeCredential } from "../../apps/desktop/src/main/bridge-credentials.js";
import { LiveProcessController } from "../../scripts/lib/live-process-controller.mjs";
import { waitForRunnerOwnedLiveReady } from "../../scripts/lib/live-ux-host.mjs";
import {
  buildSignatureLfo,
  lfoDeviceFile as deviceFile,
} from "../../scripts/signature-lfo-device.mjs";
import { AcceptanceEvents } from "./acceptance-events.js";
import { inspectAcceptanceProject } from "./acceptance-project.js";
import { closeOwnedPackagedApplication } from "./packaged-cleanup.js";
import { finderLikeEnvironment, packagedExecutable } from "./packaged-paths.js";
import {
  setupRedux,
  mapApproval,
  readMovement,
  masterLocation,
  loadRedux,
  sourceOn,
  sourceIdentity,
} from "./signature-lfo-case.js";

const cold = process.env.SIGNATURE_LFO_COLD === "1";
const title = cold
  ? "packaged Default places Signature LFO and maps Redux on Master"
  : "packaged Default maps the original Signature LFO to Redux Sample Rate";
test(title, async () => {
  const info = test.info();
  test.setTimeout(480_000);
  const executablePath = await packagedExecutable();
  const asset = await readFile(
    resolve(
      dirname(executablePath),
      "../Resources/ableton-integrations/signature-lfo",
      deviceFile,
    ),
  );
  assert.ok(
    asset.equals(await buildSignatureLfo()),
    "Packaged LFO differs from current generated device; rebuild with pnpm desktop:dist",
  );
  const credential = await resolveBridgeCredential({
    environment: process.env,
    homeDirectory: homedir(),
  });
  assert.ok(
    credential.token,
    "Installed Remote Script bridge credential required",
  );
  const controller = new LiveProcessController();
  const runId = randomUUID();
  const root = resolve(".test-artifacts", `signature-lfo-message-${runId}`);
  const profile = join(root, "profile");
  const descriptorPath = join(profile, "automation-endpoint.json");
  const catalogRoot = resolve("integration/fixtures/session-clip-identify");
  const fixture: unknown = JSON.parse(
    await readFile(join(catalogRoot, "fixture.json"), "utf8"),
  );
  validateFixture(fixture);
  assert.equal(fixture.listenerBindings?.length, 1);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const staged = await stageFixture({
    fixture,
    catalogRoot,
    workingRoot: root,
    runId,
  });
  const fixturePath = join(staged.workingDirectory, "Modulation.als");
  const raw = await readFile(staged.projectPath);
  const prepared = cold
    ? raw
    : bindFixtureProject(
        raw,
        [{ ...fixture.listenerBindings[0]!, dependency: "signature-lfo" }],
        [{ id: "signature-lfo", target: deviceFile }],
        staged.workingDirectory,
      );
  if (!cold)
    inspectAcceptanceProject(
      prepared,
      new Set([...staged.resources.map((r) => r.target), deviceFile]),
      true,
      fixture.builtinResources,
    );
  if (!cold)
    await writeFile(join(staged.workingDirectory, deviceFile), asset, {
      flag: "wx",
    });
  await writeFile(fixturePath, prepared, { flag: "wx" });
  if (cold) {
    const resources = resolve(dirname(executablePath), "../Resources");
    const library = await realpath(
      process.env.SIGNATURE_LFO_TEST_LIBRARY ?? staged.workingDirectory,
    );
    assert.ok(
      library.startsWith(resolve(".test-artifacts") + "/"),
      "Use a runner-owned library under .test-artifacts, never the ordinary User Library",
    );
    await mkdir(join(staged.workingDirectory, "Ableton Project Info"), {
      recursive: true,
    });
    await promisify(execFile)(
      executablePath,
      [
        join(resources, "app.asar/dist/main/ableton-integrations-cli.js"),
        "install",
        "--components",
        "signature-lfo",
        "--user-library",
        library,
        "--resources",
        resources,
        "--confirm",
      ],
      {
        cwd: root,
        env: finderLikeEnvironment({
          ELECTRON_RUN_AS_NODE: "1",
          LIVE_AGENT_PROFILE: "automation",
          LIVE_AGENT_HOME: join(root, "installer"),
        }),
        timeout: 60_000,
      },
    );
    assert.ok(
      asset.equals(
        await readFile(
          join(
            library,
            "Presets",
            "Audio Effects",
            "Max Audio Effect",
            "Signature LFO",
            deviceFile,
          ),
        ),
      ),
    );
  }

  const bridge = new AbletonBridgeService({
    authenticationToken: credential.token,
    events: new InMemoryEventPublisher(),
    reconnect: { maxAttempts: 0 },
  });
  async function connect() {
    assert.ok(
      await controller.hasLoadedFixture(fixturePath),
      "Runner-owned Live must have the staged Set open",
    );
    await bridge.start();
    const status = await bridge.getStatus();
    assert.ok(
      status.state === "connected" && status.liveVersion.startsWith("11."),
      "Connected Live 11 bridge required",
    );
  }
  let application: Awaited<ReturnType<typeof electron.launch>> | undefined;
  const closeDesktop = async () => {
    if (!application) return;
    assert.ok(
      (await closeOwnedPackagedApplication(application)).successful,
      "Owned Desktop cleanup failed",
    );
    application = undefined;
  };
  try {
    await controller.launch("/Applications/Ableton Live 11 Suite.app", 30_000, {
      fixturePath,
    });
    await waitForRunnerOwnedLiveReady(controller, {
      fixturePath,
      discardRecovery: false,
      requireAudio: true,
    });
    await connect();
    const preplaced = cold ? undefined : await setupRedux(bridge);
    const track = cold ? await masterLocation(bridge) : preplaced!.source;
    if (cold)
      assert.equal(
        (
          await bridge.inspectDevices({ ...track, offset: 0, limit: 128 })
        ).devices.some(
          (d) => d.name === "Signature LFO" || d.className === "Redux2",
        ),
        false,
      );
    const redux = preplaced?.target ?? (await loadRedux(bridge, track));
    let mapping = preplaced;
    await bridge.stop();
    let decide = mapping ? mapApproval(mapping) : undefined;
    await mkdir(profile, { mode: 0o700 });
    application = await electron.launch({
      executablePath,
      args: [
        "--automation",
        "--automation-profile",
        profile,
        "--automation-descriptor",
        descriptorPath,
        "--automation-agent",
        "default",
      ],
      cwd: staged.workingDirectory,
      env: finderLikeEnvironment({ LIVE_AGENT_PROFILE: "automation" }),
      artifactsDir: join(root, "electron-artifacts"),
    });
    assert.ok(
      await application.evaluate(
        ({ app }) =>
          app.isPackaged &&
          app.getAppPath().endsWith("app.asar") &&
          !process.argv.includes("--automation-yolo"),
      ),
    );
    const page = await application.firstWindow();
    await expect
      .poll(
        async () => {
          try {
            return automationDiscoveryDescriptorSchema.parse(
              JSON.parse(await readFile(descriptorPath, "utf8")),
            ).processId;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          }
        },
        { timeout: 60_000 },
      )
      .toBe(application.process().pid);
    assert.equal(
      await page.evaluate(
        async () => (await window.desktop.preferences.get()).approvalPolicy,
      ),
      "risky",
      "Isolated Desktop must prompt for mutations",
    );
    const target = await (async () => {
      for (const deadline = Date.now() + 60_000; Date.now() < deadline;) {
        const state = await page.evaluate(async () => {
          const api = window.desktop;
          const output = await api.outputs.list();
          const session = (await api.agent.getSessions()).find(
            (s) => s.id === output.activeSessionId,
          );
          const agent = (await api.agents.listActive()).find(
            (a) => a.id === session?.selectedAgentInstanceId,
          );
          return {
            sessionId: session?.id,
            agent,
            auth: await api.agents.getAuthStatus(),
            lifecycle: await api.lifecycle.get(),
            connection: await api.ableton.getStatus(),
          };
        });
        if (state.lifecycle === "ready" && state.auth.state !== "authenticated")
          throw new Error(
            `Packaged authentication prerequisite: ${state.auth.state}`,
          );
        const { agent, sessionId } = state;
        if (
          agent?.lifecycle === "ready" &&
          agent.sdkSessionId &&
          sessionId &&
          state.auth.state === "authenticated" &&
          state.connection.state === "connected"
        ) {
          assert.ok(
            agent.definitionName === "default" &&
              !agent.modified &&
              !agent.autoApprove &&
              agent.mode !== "plan",
            "Unmodified Default agent with normal approvals required",
          );
          return {
            appSessionId: sessionId,
            agentInstanceId: agent.id,
            sdkSessionId: agent.sdkSessionId,
          };
        }
        await delay(250);
      }
      throw new Error("Packaged agent or Live connection not ready");
    })();
    const events = new AcceptanceEvents();
    const unsubscribe = await events.attach(page);
    const accepted = await sendAutomationMessage({
      descriptorPath,
      expectedTarget: target,
      message: "add some movement/randomness to Redux rate",
    });
    assert.deepEqual(accepted.turn?.target, target);
    const owner = {
      operationId: accepted.messageId,
      appSessionId: target.appSessionId,
      agentId: target.agentInstanceId,
      conversationId: target.sdkSessionId,
    };
    let approved: ReturnType<ReturnType<typeof mapApproval>> = false;
    let loaded = false;
    let answer = "";
    let complete = false;
    let completedOperation = false;
    let cursor = 0;
    for (
      const deadline = Date.now() + 180_000;
      !complete || !completedOperation;
    ) {
      assert.ok(
        Date.now() < deadline,
        "Timed out waiting for packaged map turn",
      );
      for (const event of events.read().slice(cursor)) {
        cursor++;
        if (event.type === "approval.requested") {
          assert.ok(
            event.operationId === owner.operationId &&
              event.appSessionId === owner.appSessionId &&
              event.agentInstanceId === owner.agentId &&
              event.sdkSessionId === owner.conversationId,
            "Foreign approval; not resolved",
          );
          const { tool } = event.approval;
          const canLoad = Boolean(
            cold &&
            !loaded &&
            tool?.argumentsComplete &&
            !event.approval.destructive &&
            tool?.name === "ableton_devices" &&
            tool.action === "add-lfo" &&
            event.approval.risk === "medium" &&
            isDeepStrictEqual(tool.arguments, {
              action: "add-lfo",
              ...track,
            }),
          );
          if (loaded && !decide && tool?.action === "map-modulation") {
            const args = devicesMapModulationParamsSchema.parse(tool.arguments);
            assert.equal(args.expectedDeviceName, "Signature LFO");
            const source = sourceIdentity(track, {
              name: "Signature LFO",
              index: args.deviceIndex,
              reference: args.expectedDeviceReference,
            });
            mapping = {
              source,
              target: { ...redux, deviceIndex: args.target.deviceIndex },
            };
            decide = mapApproval(mapping);
          }
          const settings =
            tool?.argumentsComplete &&
            tool.action &&
            decide &&
            decide(
              {
                ...owner,
                tool: tool.name,
                action: tool.action,
                risk: event.approval.risk,
                destructive: event.approval.destructive,
                arguments: tool.arguments,
              },
              owner,
            );
          const allowed = settings || canLoad;
          assert.ok(
            await page.evaluate(
              ({ id, decision }) =>
                window.desktop.approvals.resolve(id, decision),
              {
                id: event.approval.id,
                decision: allowed ? ("approve" as const) : ("deny" as const),
              },
            ),
          );
          assert.ok(
            allowed,
            `Unexpected approval: ${tool?.name}/${tool?.action} (${event.approval.risk}); ${JSON.stringify(tool?.arguments).slice(0, 2000)}`,
          );
          if (canLoad) loaded = true;
          if (settings) approved = settings;
        }
        if (
          !("agentInstanceId" in event) ||
          event.agentInstanceId !== target.agentInstanceId ||
          !("sdkSessionId" in event) ||
          event.sdkSessionId !== target.sdkSessionId
        )
          continue;
        if (
          event.type === "agent.message_complete" &&
          event.messageId === accepted.turn?.assistantMessageId
        ) {
          complete = true;
          answer = event.content;
        }
        if (
          event.type === "operation.changed" &&
          event.operation.id === accepted.messageId
        ) {
          assert.ok(
            !["partial", "failed", "cancelled"].includes(
              event.operation.status,
            ),
            `Turn ${event.operation.status}`,
          );
          completedOperation = event.operation.status === "completed";
        }
      }
      await delay(100);
    }
    assert.ok(
      approved,
      `No attributable map approval. Placement approved: ${loaded}; Default: ${answer.slice(0, 1200)}`,
    );
    assert.ok(mapping);
    await unsubscribe();
    await closeDesktop();
    await connect();
    if (cold) {
      assert.equal(loaded, true);
      await sourceOn(bridge, track, mapping.source.expectedDeviceReference);
    }
    const evidence = await readMovement(bridge, mapping);
    const applied = evidence.binding.settings;
    assert.equal(applied.waveform, approved.waveform);
    assert.equal(applied.clock.mode, approved.clock.mode);
    const rate = (clock: typeof applied.clock) =>
      clock.mode === "free" ? clock.hz : clock.beats;
    assert.ok(Math.abs(rate(applied.clock) - rate(approved.clock)) < 0.001);
    assert.ok(Math.abs(applied.low - approved.low) < 0.001);
    assert.ok(Math.abs(applied.high - approved.high) < 0.001);
    for (const key of [
      "depth",
      "offset",
      "phase",
      "jitter",
      "smooth",
    ] as const) {
      assert.ok(
        Math.abs(
          applied[key]! - (approved[key] ?? (key === "depth" ? 100 : 0)),
        ) < 0.001,
        `${key} differs from approved settings`,
      );
    }
    const path = info.outputPath("live-readback.json");
    await writeFile(
      path,
      JSON.stringify(
        {
          messageId: accepted.messageId,
          ...(cold
            ? { startedWithoutLfo: true, placementApproved: loaded }
            : {}),
          mapping,
          approvedSettings: approved,
          ...evidence,
        },
        null,
        2,
      ),
    );
    await info.attach("live-readback", {
      contentType: "application/json",
      path,
    });
  } finally {
    try {
      await closeDesktop();
    } finally {
      await bridge.stop();
      if (controller.publicRecord()) await controller.discardAfterFailure();
      else await controller.close();
    }
    await staged.verifySourceUnchanged();
    await rm(root, { recursive: true });
  }
});
