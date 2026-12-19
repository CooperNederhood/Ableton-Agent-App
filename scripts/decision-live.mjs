import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, appendFile } from "node:fs/promises";
import { stageFixture } from "../packages/test-support/src/integration/staging.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { publishSignalSecrets } from "../apps/desktop/dist/main/signal-credentials.js";
import {
  createAgentRuntime,
  createListeningRuntimeHost,
  resolveAbletonSettingsFromEnvironment,
} from "../packages/runtime/dist/index.js";
import { resolveLiveAgentStorage } from "../packages/storage/dist/index.js";
import { provisionPackagedDependencies } from "../tests/electron/acceptance-dependencies.ts";
import { LiveProcessController } from "./lib/live-process-controller.mjs";
import { waitForRunnerOwnedLiveReady } from "./lib/live-ux-host.mjs";

export async function withLoad(dir, signal, sample, count) {
  // Frozen listeners disconnect on disarm. Start each pass in a fresh copy.
  const passes = [];
  for (let pass = 0; pass < count; pass++) {
    signal.throwIfAborted();
    const receipt = await runPass(dir, signal, sample, pass);
    await appendFile(join(dir, "live.jsonl"), JSON.stringify(receipt) + "\n");
    passes.push(receipt);
  }
  return passes;
}

async function runPass(dir, signal, sample, pass) {
  const fixtures = "integration/fixtures/monitoring-patterns";
  const fixture = JSON.parse(
    await readFile(`${fixtures}/fixture.json`, "utf8"),
  );
  const storage = resolveLiveAgentStorage({
    environment: {
      LIVE_AGENT_HOME: join(dir, "live-agent"),
      LIVE_AGENT_PROFILE: "automation",
    },
  });
  const staged = await stageFixture({
    fixture,
    runId: randomUUID(),
    catalogRoot: fixtures,
    workingRoot: dir,
    signal,
  });
  await provisionPackagedDependencies({
    resourcesPath: "/Applications/Signature.app/Contents/Resources",
    workingDirectory: staged.workingDirectory,
    dependencies: fixture.dependencies,
    listenerBindings: fixture.listenerBindings,
    storage,
    signal,
  });
  const fixturePath = join(staged.workingDirectory, "prepared.als");
  const controller = new LiveProcessController();
  const secret = randomUUID();
  const token = (
    await readFile(
      join(
        homedir(),
        "Music/Ableton/User Library/Remote Scripts/AbletonAgent/.ableton-agent-token",
      ),
      "utf8",
    )
  ).trim();
  const ableton = resolveAbletonSettingsFromEnvironment({
    ABLETON_AGENT_TOKEN: token,
  });
  const producerDiscovery = {
    descriptorPath: storage.signalIngressDescriptorPath,
    secretPath: storage.signalIngressSecretPath,
  };
  const owner = { sessionId: randomUUID(), agentId: randomUUID() };
  const context = {
    ...owner,
    actorKind: "agent",
    signal,
    trace: {
      traceId: randomUUID(),
      causationId: randomUUID(),
      correlationId: randomUUID(),
    },
  };
  let host;
  const runtime = createAgentRuntime({
    ableton,
    agent: {
      baseDirectory: storage.copilotDirectory,
      largeOutputDirectory: storage.copilotToolOutputDirectory,
    },
    signal: {
      ...producerDiscovery,
      secret,
      port: 0,
      independentMetricListeners: true,
    },
    listening: (deps) =>
      (host = createListeningRuntimeHost(deps, {
        independentMetricListeners: true,
        resolveOwner: async () => owner,
        resolveRepository: async () => {
          throw Error("Monitoring should not persist");
        },
      })),
  });
  const cleanup = [
      () => staged.verifySourceUnchanged(),
      () => controller.close(),
    ],
    errors = [];
  let receipt;
  try {
    const diagnostics = new Set();
    cleanup.push(
      runtime.signals.subscribe((event) => {
        if (event.type === "diagnostic" && !diagnostics.has(event.message)) {
          diagnostics.add(event.message);
          console.warn(event.message);
        }
      }),
    );
    cleanup.push(
      await publishSignalSecrets(secret, {
        canonical: {
          directory: storage.credentialsDirectory,
          secretPath: producerDiscovery.secretPath,
        },
      }),
    );
    await runtime.signals.start();
    cleanup.push(() => runtime.signals.stop());
    await controller.launch("/Applications/Ableton Live 11 Suite.app", 30000, {
      fixturePath,
      producerDiscovery,
      signal,
    });
    cleanup.push(() => controller.discardAfterFailure());
    await waitForRunnerOwnedLiveReady(controller, {
      fixturePath,
      port: ableton.port,
      requireAudio: true,
      discardRecovery: false,
      signal,
    });
    await runtime.application.start({ startAgent: false });
    cleanup.push(() => runtime.application.stop());
    const live = runtime.ableton;
    assert.match((await live.getCapabilities()).liveVersion, /^11\./);
    owner.liveSetId = (await live.getLiveIdentity()).liveSetId;
    const { registry, discover } = host.monitors;
    const readyListeners = async () => {
      const deadline = Date.now() + 45000;
      let ids = [],
        found;
      while (ids.length !== 2) {
        signal.throwIfAborted();
        assert(
          Date.now() < deadline,
          `Two ready listeners required: ${runtime.signals.getStatus().state}, ${runtime.signals.listConnections().length} connections, ${JSON.stringify(found?.listeners.map((l) => l.limitations))}`,
        );
        await sleep(500);
        found = await discover(context);
        ids = found.listeners.filter((l) => l.ready).map((l) => l.listenerId);
      }
      return ids;
    };
    const check = async () => {
      const view = await registry.read();
      assert.equal(view.status, "monitoring", JSON.stringify(view.error));
      assert.equal(view.tracks.length, 2);
      assert((await live.inspectSession()).isPlaying);
      return view.tracks.map((t) => t.lastBar);
    };
    await controller.validateOwnership();
    assert.equal((await live.getLiveIdentity()).liveSetId, owner.liveSetId);
    assert(!(await live.inspectSession()).isPlaying);
    await live.executeTransportOperation({ action: "seek", time: 0 });
    const ids = await readyListeners();
    const armed = await registry.arm({ listenerIds: ids }, context);
    assert.equal(armed.status, "armed", JSON.stringify(armed.error));
    await live.setPlaying(true);
    await sleep(6000, undefined, { signal });
    const before = await check();
    assert(
      before.every((bar) => bar > 0),
      "No sealed bars",
    );
    await sample(100);
    const after = await check();
    assert(
      after.every((bar, i) => bar > before[i] && bar <= 32),
      "Invalid loaded playback range",
    );
    receipt = { pass, before, after };
    await registry.disarm(ids, context);
    await live.setPlaying(false);
  } catch (e) {
    errors.push(e);
  }
  for (const close of cleanup.reverse()) {
    try {
      await close();
    } catch (e) {
      errors.push(e);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Live load or cleanup failed");
  return receipt;
}
