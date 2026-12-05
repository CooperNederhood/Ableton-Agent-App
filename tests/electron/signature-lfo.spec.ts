import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify, isDeepStrictEqual } from "node:util";
import { mkdir, readFile, rm, writeFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "@playwright/test";
import { AbletonBridgeService } from "@ableton-agent/bridge";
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
import { inspectAcceptanceProject } from "./acceptance-project.js";
import { runPackagedMessage } from "./packaged-message.js";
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
    const approvals: Exclude<
      ReturnType<ReturnType<typeof mapApproval>>,
      false
    >[] = [];
    let loaded = false;
    const { messageId, answer } = await runPackagedMessage({
      executablePath,
      root,
      cwd: staged.workingDirectory,
      message: "add some movement/randomness to Redux rate",
      allow(approval, owner) {
        const { tool } = approval;
        const canLoad = Boolean(
          cold &&
          !loaded &&
          tool?.name === "ableton_devices" &&
          tool.action === "add-lfo" &&
          approval.risk === "medium" &&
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
              risk: approval.risk,
              destructive: approval.destructive,
              arguments: tool.arguments,
            },
            owner,
          );
        if (canLoad) loaded = true;
        if (settings) approvals.push(settings);
        return Boolean(settings || canLoad);
      },
    });
    const [approved] = approvals;
    assert.ok(
      approved,
      `No attributable map approval. Placement approved: ${loaded}; Default: ${answer.slice(0, 1200)}`,
    );
    assert.ok(mapping);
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
          messageId,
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
    await bridge.stop();
    if (controller.publicRecord()) await controller.discardAfterFailure();
    else await controller.close();
    await staged.verifySourceUnchanged();
    await rm(root, { recursive: true });
  }
});
