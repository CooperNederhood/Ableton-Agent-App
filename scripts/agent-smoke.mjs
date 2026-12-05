import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile, stat } from "node:fs/promises";
import { dirname, extname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  describeScenarioError as describeError,
  writeScenarioReceipt as writeReceipt,
} from "./lib/scenario-receipts.mjs";

import {
  LiveProcessController,
  createComputerUseLiveController,
  runProcess,
} from "./lib/live-process-controller.mjs";
import {
  loadScenarioSuite,
  selectScenarioGroups,
} from "./lib/scenario-suite.mjs";
import {
  classifyScenario,
  collectToolNames,
  recoverScenarioTrace,
  shouldRetryAgentScenario,
} from "./lib/scenario-evidence.mjs";
import { createIsolatedScenarioSession } from "./lib/scenario-session.mjs";
import { checkGroupEffectAppend } from "./lib/orchestra-group-smoke.mjs";
import {
  SCENARIO_RECEIPT_VERSION,
  finalizeScenarioRecord,
  publishScenarioRecord,
  scenarioPassed,
  summarizeScenarioRun,
} from "./lib/scenario-results.mjs";
import {
  admitNativeScenarios,
  createNativeListeningRunner,
  reviewNativeScenario,
  runNativeScenarioGroup,
} from "./lib/native-listening-runner.mjs";

function option(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? undefined : process.argv[index + 1];
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

const applicationPath =
  option("live-app") ?? "/Applications/Ableton Live 11 Suite.app";
const remoteScriptTarget = resolve(
  option("remote-script-target") ??
    `${process.env.HOME}/Music/Ableton/User Library/Remote Scripts/AbletonAgent`,
);
const output = resolve(
  option("output") ??
    `.test-artifacts/agent-smoke/run-${new Date().toISOString().replaceAll(":", "-")}.json`,
);
const requestedScenarios = (option("scenarios") ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const controller = hasFlag("computer-use")
  ? createComputerUseLiveController()
  : new LiveProcessController();
const evidence = {
  formatVersion: SCENARIO_RECEIPT_VERSION,
  finalization: "checkpoint",
  runId: randomUUID(),
  startedAt: new Date().toISOString(),
  applicationPath,
  selection: {
    group: option("group"),
    scenario: option("scenario"),
    scenarios: requestedScenarios,
    resumeFrom: option("resume-from"),
  },
  groups: [],
  scenarios: [],
  cleanup: [],
  selectedScenarioIds: [],
  buildPolicy: {
    skipBuild: hasFlag("skip-build"),
    skipInstall: hasFlag("skip-install"),
  },
};
const coveredTools = new Set();

let failed = false;
let activeGroup;
let activeScenario;
let activeScenarioPhase;
let privateProject;
let privateFixturePath;
try {
  const suite = await loadScenarioSuite();
  const selectedGroups = selectScenarioGroups(suite, evidence.selection);
  evidence.selectedScenarioIds = selectedGroups.flatMap(
    (group) => group.scenarios,
  );
  const revision = await runProcess("git", ["rev-parse", "HEAD"], {
    timeoutMs: 5_000,
  });
  if (revision.status !== 0)
    throw new Error("Could not identify runner source revision");
  evidence.sourceRevision = revision.stdout.trim();
  const sourceStatus = await runProcess(
    "git",
    ["status", "--porcelain", "--untracked-files=normal"],
    { timeoutMs: 5_000 },
  );
  if (sourceStatus.status !== 0)
    throw new Error("Could not identify runner worktree state");
  evidence.sourceDirty = sourceStatus.stdout.trim().length > 0;
  if (
    hasFlag("approve-all") &&
    selectedGroups.some((group) => group.id === "transport")
  ) {
    throw new Error("Transport scenarios require ordinary guarded approvals");
  }
  const nativeGroups = new Map();
  for (const group of selectedGroups.filter((entry) =>
    [
      "native-listening",
      "native-listening-metric",
      "native-listening-metric-silent-tail",
      "native-listening-metric-long",
      "native-listening-descriptive",
      "native-listening-session",
      "native-listening-dual",
      "native-listening-source-investigation",
      "native-listening-rebinding",
      "native-listening-repeated",
    ].includes(entry.id),
  )) {
    const manifests = await Promise.all(group.scenarios.map(loadManifest));
    if (manifests.some((manifest) => manifest.group !== group.id))
      throw new Error(
        "Native selection group does not match its reviewed manifest",
      );
    nativeGroups.set(group.id, manifests);
  }
  await admitNativeScenarios({
    manifests: [...nativeGroups.values()].flat(),
    skipInstall: hasFlag("skip-install"),
    computerUse: hasFlag("computer-use"),
    approveAll: hasFlag("approve-all"),
    inputV1: option("native-fixture-input"),
    inputV2: option("native-v2-fixture-input"),
    inputV3: option("native-v3-fixture-input"),
    inputV4: option("native-v4-fixture-input"),
    inputV5: option("native-v5-fixture-input"),
  });
  if (selectedGroups.some(({ id }) => id === "private-group-effects")) {
    if (hasFlag("computer-use"))
      throw new Error(
        "The group-effect fixture requires the exact-PID shell launch path",
      );
    const source = option("group-effect-fixture");
    if (!source || extname(source).toLowerCase() !== ".als")
      throw new Error(
        "Provide the private Live Set with --group-effect-fixture <file.als>",
      );
    const project = resolve(
      ".test-artifacts",
      `group-effect-${evidence.runId} Project`,
    );
    await mkdir(dirname(project), { recursive: true });
    await mkdir(project, { mode: 0o700 });
    privateProject = project;
    await mkdir(resolve(project, "Ableton Project Info"));
    privateFixturePath = resolve(project, "Group Effect.als");
    await cp(resolve(source), privateFixturePath, {
      dereference: true,
      force: false,
      errorOnExist: true,
    });
  }
  await controller.assertNoPreExistingLive();
  if (!hasFlag("skip-build")) {
    const build = await runProcess("pnpm", ["build"], { timeoutMs: 600_000 });
    if (build.status !== 0) {
      throw new Error(`Build failed:\n${build.stderr || build.stdout}`);
    }
  }
  if (!hasFlag("skip-install")) {
    await installRemoteScript(remoteScriptTarget);
  }
  const token = (
    await readFile(resolve(remoteScriptTarget, ".ableton-agent-token"), "utf8")
  ).trim();
  if (token.length < 32) {
    throw new Error("Installed Remote Script token is missing or invalid");
  }
  const environment = { ...process.env, ABLETON_AGENT_TOKEN: token };
  for (const selectedGroup of selectedGroups) {
    const group = selectedGroup.id;
    activeGroup = group;
    const scenarios =
      nativeGroups.get(group) ??
      (await Promise.all(selectedGroup.scenarios.map(loadManifest)));
    for (const manifest of scenarios) {
      if (manifest.group !== group) {
        throw new Error(
          `Scenario '${manifest.id}' declares group '${manifest.group}', expected '${group}'`,
        );
      }
    }
    const groupEvidence = {
      id: group,
      scenarioIds: selectedGroup.scenarios,
      startedAt: new Date().toISOString(),
      passed: false,
    };
    evidence.groups.push(groupEvidence);
    if (
      scenarios.some(
        (manifest) => manifest.execution === "native-listening-runtime",
      )
    ) {
      const results = await runNativeScenarioGroup({
        manifests: scenarios,
        controller,
        applicationPath,
        createRunner: (manifest, scenarioRunId) =>
          createNativeListeningRunner({
            manifest,
            inputPath: option(
              reviewNativeScenario(manifest).nativeVersion === 5
                ? "native-v5-fixture-input"
                : reviewNativeScenario(manifest).nativeVersion === 4
                  ? "native-v4-fixture-input"
                  : reviewNativeScenario(manifest).nativeVersion === 3
                    ? "native-v3-fixture-input"
                    : reviewNativeScenario(manifest).nativeVersion === 2
                      ? "native-v2-fixture-input"
                      : "native-fixture-input",
            ),
            directory: resolve(
              ".test-artifacts",
              `native-listening-${scenarioRunId}`,
            ),
            environment,
            runId: scenarioRunId,
          }),
        onCheckpoint: (...args) => publishNativeResult("checkpoint", ...args),
        onResult: (...args) => publishNativeResult("final", ...args),
      });
      groupEvidence.passed =
        results.length === scenarios.length &&
        results.every(({ result }) => result.ok);
      groupEvidence.finishedAt = new Date().toISOString();
      if (!groupEvidence.passed) {
        failed = true;
        break;
      }
      continue;
    }
    let fixturePath =
      group === "private-group-effects" ? privateFixturePath : undefined;
    if (group === "modulation") {
      const { buildSignatureLfo, lfoDeviceFile } =
        await import("./signature-lfo-device.mjs");
      const project = resolve(
        ".test-artifacts",
        `signature-lfo-${evidence.runId} Project`,
      );
      await mkdir(project);
      await mkdir(resolve(project, "Ableton Project Info"));
      fixturePath = resolve(project, "Modulation.als");
      const fixture = resolve("integration/fixtures/session-clip-identify");
      const { bindFixtureProject } =
        await import("../packages/test-support/dist/integration/index.js");
      const manifest = JSON.parse(
        await readFile(resolve(fixture, "fixture.json"), "utf8"),
      );
      const staged = bindFixtureProject(
        await readFile(resolve(fixture, "project.als")),
        manifest.listenerBindings.map((binding) => ({
          ...binding,
          dependency: "signature-lfo",
        })),
        [{ id: "signature-lfo", target: lfoDeviceFile }],
        project,
      );
      await cp(resolve(fixture, "Samples"), resolve(project, "Samples"), {
        recursive: true,
      });
      await writeFile(fixturePath, staged, { flag: "wx" });
      await writeFile(
        resolve(project, lfoDeviceFile),
        await buildSignatureLfo(),
        { flag: "wx" },
      );
    }
    await controller.launch(
      applicationPath,
      undefined,
      fixturePath ? { fixturePath } : {},
    );
    evidence.liveProcess = controller.publicRecord();
    if (hasFlag("computer-use")) {
      console.log(
        JSON.stringify({
          type: "runner.process_owned",
          liveProcess: evidence.liveProcess,
        }),
      );
    }
    await waitForBridge(
      environment,
      controller,
      evidence,
      hasFlag("computer-use") ? 600_000 : 120_000,
      group === "private-group-effects" ? fixturePath : undefined,
    );
    let groupPassed = true;
    for (const manifest of scenarios) {
      const tracePath = resolve(
        dirname(output),
        "traces",
        evidence.runId,
        `${manifest.id}.json`,
      );
      activeScenario = {
        id: manifest.id,
        group,
        executionStarted: false,
        classification: "blocked",
        passed: false,
        finalization: "checkpoint",
        toolNames: [],
        tracePath,
      };
      activeScenarioPhase = "setup";
      evidence.scenarios.push(activeScenario);
      if (
        manifest.execution === "live-event-runtime" ||
        manifest.execution === "capability-surface" ||
        manifest.execution === "group-effect-runtime" ||
        manifest.execution === "cue-point-runtime" ||
        manifest.execution === "routing-runtime"
      ) {
        activeScenario.executionStarted = true;
        activeScenario.classification = "fail";
        activeScenarioPhase = "execution";
        const result =
          manifest.execution === "live-event-runtime"
            ? await runLiveEventRuntimeScenario(manifest, environment)
            : ["capability-surface", "group-effect-runtime"].includes(
                  manifest.execution,
                )
              ? await runDirectCheckScenario(manifest, environment, fixturePath)
              : manifest.execution === "cue-point-runtime"
                ? await runCuePointRuntimeScenario(manifest, environment)
                : await runRoutingRuntimeScenario(manifest, environment);
        const classification = result.ok ? "pass" : "fail";
        Object.assign(activeScenario, {
          id: manifest.id,
          group,
          status: result.ok ? 0 : 5,
          classification,
          passed: false,
          finalization: "checkpoint",
          toolNames: [],
          tracePath,
          result,
          stderr: "",
        });
        activeScenarioPhase = "checkpoint-persistence";
        await writeReceipt(tracePath, {
          ...result,
          finalization: "checkpoint",
        });
        activeScenario = undefined;
        if (!result.ok) {
          groupPassed = false;
          failed = true;
          break;
        }
        continue;
      }
      const attempts = [];
      let sessionId;
      let result;
      let classification;
      let finalTracePath = tracePath;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        sessionId = await createIsolatedScenarioSession((args) =>
          runCli(args, environment),
        );
        finalTracePath =
          attempt === 1
            ? tracePath
            : resolve(
                dirname(output),
                "traces",
                evidence.runId,
                `${manifest.id}.attempt-2.json`,
              );
        activeScenario.executionStarted = true;
        activeScenario.classification = "fail";
        activeScenarioPhase = "execution";
        result = await runCli(
          [
            "run",
            manifest.prompt,
            "--scenario",
            manifest.id,
            "--session",
            sessionId,
            "--trace",
            finalTracePath,
            "--timeout-ms",
            String(manifest.timeoutMs),
            "--json",
            "--quiet",
          ],
          manifest.id === "transport-stop"
            ? {
                ...environment,
                ABLETON_AGENT_SCENARIO_LIVE_PID: String(
                  controller.publicRecord().pid,
                ),
                ABLETON_AGENT_SCENARIO_RUN_ID: controller.publicRecord().runId,
              }
            : environment,
          manifest.timeoutMs + 30_000,
        );
        result = await recoverScenarioTrace(
          result,
          finalTracePath,
          manifest.id,
        );
        classification = classifyScenario(manifest, result);
        attempts.push({
          attempt,
          sessionId,
          status: result.status,
          classification,
          tracePath: finalTracePath,
          evidenceSource: result.evidenceSource,
          traceEvidenceError: result.traceEvidenceError,
        });
        if (
          classification !== "fail" ||
          manifest.id === "transport-stop" ||
          attempt === 2 ||
          !shouldRetryAgentScenario(result)
        ) {
          break;
        }
      }
      if (
        sessionId === undefined ||
        result === undefined ||
        classification === undefined
      ) {
        throw new Error(`Scenario '${manifest.id}' did not execute`);
      }
      const toolNames = collectToolNames(result);
      for (const toolName of toolNames) coveredTools.add(toolName);
      Object.assign(activeScenario, {
        id: manifest.id,
        group,
        status: result.status,
        classification,
        passed: false,
        finalization: "checkpoint",
        sessionId,
        attempts,
        toolNames,
        tracePath: finalTracePath,
        evidenceSource: result.evidenceSource,
        traceEvidenceError: result.traceEvidenceError,
        result: result.json,
        stderr: bounded(result.stderr),
      });
      activeScenario = undefined;
      if (classification === "fail") {
        groupPassed = false;
        failed = true;
        break;
      }
    }

    if (groupPassed) {
      await cleanupOwnedLive(group === "private-group-effects");
      if (group === "modulation" && hasFlag("verify-saved-mapping")) {
        await controller.launch(applicationPath, undefined, { fixturePath });
        await waitForBridge(environment, controller, evidence, 120_000);
        const { createAgentRuntime, resolveAbletonSettingsFromEnvironment } =
          await import("../packages/runtime/dist/index.js");
        const runtime = createAgentRuntime({
          ableton: resolveAbletonSettingsFromEnvironment(environment),
        });
        try {
          await runtime.application.start({ startAgent: false });
          const previous = evidence.scenarios
            .find((s) => s.id === "signature-lfo-mapping")
            .result.assertions.find(
              (a) => a.assertion === "signature-lfo-mapping",
            ).evidence;
          const saved = (
            await runtime.application.inspectSession()
          ).tracks.find((t) => t.name === previous.track.expectedName);
          if (!saved)
            throw new Error("Saved destination track missing on reopen");
          const track = {
            kind: "regular",
            index: saved.index,
            expectedReference: saved.reference,
            expectedName: saved.name,
          };
          const devices = (
            await runtime.ableton.inspectDevices({
              ...track,
              offset: 0,
              limit: 64,
            })
          ).devices;
          const source = devices.find((d) => d.name === "Signature LFO");
          const second = devices.filter((d) => d.className === "Redux2")[1];
          if (!source || !second)
            throw new Error("Saved LFO or second Redux missing on reopen");
          const { runModulation } =
            await import("../packages/tools/dist/modulation.js");
          const result = await runModulation(runtime.ableton, {
            ...track,
            deviceIndex: source.index,
            expectedDeviceName: source.name,
            expectedDeviceReference: source.reference,
            action: "inspect-modulation",
          });
          evidence.reopenedModulation = {
            pid: controller.publicRecord().pid,
            fixturePath,
            result,
          };
          if (
            result.target?.deviceReference !== second.reference ||
            result.target.parameterName !== "Sample Rate" ||
            JSON.stringify(result.settings) !==
              JSON.stringify(previous.inspected.settings)
          )
            throw new Error(
              "Reopened Set did not retain the exact mapped Redux and settings",
            );
        } finally {
          await runtime.application.stop();
        }
        await cleanupOwnedLive(false);
      }
      groupEvidence.passed = true;
      groupEvidence.finishedAt = new Date().toISOString();
    } else {
      await cleanupOwnedLive(true);
      groupEvidence.finishedAt = new Date().toISOString();
      break;
    }
  }
} catch (error) {
  failed = true;
  evidence.error = describeError(error);
  if (activeScenario?.finalization === "checkpoint") {
    activeScenario.executionClassification = activeScenario.classification;
    activeScenario.classification = activeScenario.executionStarted
      ? error?.name === "AbortError"
        ? "cancelled"
        : "fail"
      : "blocked";
    activeScenario.executionClassification =
      activeScenarioPhase === "checkpoint-persistence"
        ? activeScenario.executionClassification
        : activeScenario.classification;
    activeScenario.error = evidence.error;
    if (activeScenarioPhase === "checkpoint-persistence")
      activeScenario.persistenceError = evidence.error;
  }
  if (controller.publicRecord() !== undefined) {
    try {
      await cleanupOwnedLive(true);
    } catch (cleanupError) {
      evidence.cleanupError = describeError(cleanupError);
    }
  }
} finally {
  try {
    await controller.close();
    if (privateProject)
      await rm(privateProject, { recursive: true, force: true });
  } catch (error) {
    failed = true;
    evidence.cleanupError ??= describeError(error);
  }
  evidence.finishedAt = new Date().toISOString();
  Object.assign(
    evidence,
    summarizeScenarioRun(
      evidence.selectedScenarioIds,
      evidence.scenarios,
      failed,
    ),
  );
  evidence.finalization = "final";
  evidence.observedTools = {
    count: coveredTools.size,
    names: [...coveredTools].sort(),
  };
  for (const group of evidence.groups) {
    const summary = summarizeScenarioRun(
      group.scenarioIds,
      evidence.scenarios.filter((scenario) => scenario.group === group.id),
      group.id === activeGroup && failed,
    );
    Object.assign(group, {
      passed: summary.passed,
      outcome: summary.outcome,
      coverage: summary.coverage,
    });
    group.finishedAt ??= evidence.finishedAt;
  }
  failed = !evidence.passed;
  try {
    await writeReceipt(output, evidence);
    console.log(`Wrote agent smoke evidence to ${output}`);
  } catch (error) {
    failed = true;
    console.error(
      `Could not persist agent smoke evidence: ${describeError(error)}`,
    );
  }
}

if (failed) process.exitCode = 1;

async function cleanupOwnedLive(discard) {
  const owner = controller.publicRecord();
  if (owner === undefined)
    throw new Error("Cleanup requires exact runner ownership");
  const started = performance.now();
  const spanId = randomUUID();
  const emit = (phase) => {
    evidence.cleanup.push({
      version: 2,
      id: randomUUID(),
      occurredAt: new Date().toISOString(),
      name: `integration.agent_smoke.cleanup.${phase}`,
      source: "application",
      stage: phase,
      level: phase === "failed" ? "error" : "info",
      outcome:
        phase === "completed"
          ? "success"
          : phase === "failed"
            ? "failure"
            : "unknown",
      durationMs: Math.max(0, performance.now() - started),
      trace: { traceId: evidence.runId, spanId },
      correlationId: evidence.runId,
      causationId: owner.runId,
      attributes: { pid: owner.pid, discard },
    });
  };
  emit("started");
  // Retain actor state first, but never strand an owned process on a journal error.
  let checkpointError;
  try {
    await writeReceipt(output, evidence);
  } catch (error) {
    checkpointError = error;
  }
  try {
    if (discard) await controller.discardAfterFailure();
    else await controller.gracefulStop();
    emit("completed");
  } catch (error) {
    emit("failed");
    finalizeGroupCleanup({ status: "failed", errors: [describeError(error)] });
    throw error;
  }
  finalizeGroupCleanup({
    status: checkpointError === undefined ? "completed" : "failed",
    errors:
      checkpointError === undefined ? [] : [describeError(checkpointError)],
  });
  if (checkpointError !== undefined) throw checkpointError;
}

function finalizeGroupCleanup(cleanup) {
  evidence.scenarios = evidence.scenarios.map((scenario) =>
    scenario.group === activeGroup && scenario.finalization === "checkpoint"
      ? finalizeScenarioRecord(scenario, cleanup)
      : scenario,
  );
}

async function publishNativeResult(
  phase,
  manifest,
  result,
  scenarioRunId,
  liveProcess,
) {
  const tracePath = resolve(
    dirname(output),
    "traces",
    evidence.runId,
    `${manifest.id}${phase === "checkpoint" ? ".checkpoint" : ""}.json`,
  );
  const classification =
    result.classification ?? result.executionClassification;
  const previous = evidence.scenarios.find(
    (scenario) => scenario.id === manifest.id,
  );
  const toolNames = result.observedToolNames ?? [];
  for (const name of toolNames) coveredTools.add(name);
  evidence.liveProcess = liveProcess ?? evidence.liveProcess;
  await publishScenarioRecord(
    evidence.scenarios,
    {
      id: manifest.id,
      group: manifest.group,
      scenarioRunId,
      liveProcess,
      executionStarted: result.executionStarted,
      executionClassification: result.executionClassification,
      classification,
      finalization: phase,
      passed: phase === "final" && scenarioPassed(classification),
      status: result.ok ? 0 : 5,
      toolNames,
      tracePath,
      ...(phase === "checkpoint"
        ? { checkpointPath: tracePath }
        : previous?.checkpointPath
          ? { checkpointPath: previous.checkpointPath }
          : {}),
      result,
      stderr: "",
    },
    () => writeReceipt(tracePath, result),
    describeError,
  );
}

async function installRemoteScript(target) {
  await mkdir(target, { recursive: true });
  await cp(resolve("remote-script", "AbletonAgent"), target, {
    recursive: true,
    force: true,
  });
}

async function loadManifest(id) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new Error(`Invalid scenario ID: ${id}`);
  }
  const manifest = JSON.parse(
    await readFile(
      resolve("integration", "live-scenarios", `${id}.json`),
      "utf8",
    ),
  );
  if (manifest.id !== id || typeof manifest.group !== "string") {
    throw new Error(`Invalid scenario manifest: ${id}`);
  }
  if (
    manifest.execution !== undefined &&
    manifest.execution !== "live-event-runtime" &&
    manifest.execution !== "capability-surface" &&
    manifest.execution !== "group-effect-runtime" &&
    manifest.execution !== "cue-point-runtime" &&
    manifest.execution !== "routing-runtime" &&
    manifest.execution !== "native-listening-runtime"
  ) {
    throw new Error(`Invalid scenario execution mode: ${manifest.execution}`);
  }
  if (manifest.execution === "native-listening-runtime")
    reviewNativeScenario(manifest);
  if (
    (manifest.execution === "live-event-runtime" ||
      manifest.execution === "capability-surface" ||
      manifest.execution === "group-effect-runtime" ||
      manifest.execution === "cue-point-runtime" ||
      manifest.execution === "routing-runtime") &&
    (!Number.isInteger(manifest.timeoutMs) ||
      manifest.timeoutMs < 10_000 ||
      manifest.timeoutMs > 60_000)
  ) {
    throw new Error(`Invalid direct scenario timeout: ${manifest.timeoutMs}`);
  }
  return manifest;
}

async function findNativeAudioEffect(app, name) {
  const search = await app.searchBrowser({
    query: name,
    roots: ["audio_effects"],
    maxNodes: 256,
    maxResults: 32,
    maxDepth: 6,
    maxDurationMs: 250,
  });
  const matches = search.items.filter(
    (item) =>
      item.name === name &&
      item.isBuiltInDevice &&
      item.isDevice &&
      item.isLoadable,
  );
  if (matches.length !== 1)
    throw new Error(`Expected one native ${name} Browser item`);
  return matches[0];
}

async function loadNativeDevicePair(app, track, name, className) {
  const item = await findNativeAudioEffect(app, name);
  for (let n = 0; n < 2; n++) {
    await app.loadBrowserItem({
      ...track,
      expectedItemReference: item.reference,
      expectedItemRoot: item.root,
      expectedItemPath: item.path,
      expectedItemUri: item.uri,
      expectedItemName: item.name,
    });
  }
  const chain = await app.inspectDevices({ ...track, offset: 0, limit: 128 });
  const targets = chain.devices
    .filter((device) => device.className === className)
    .map((device) => ({
      kind: "track-device",
      track,
      device: {
        index: device.index,
        expectedName: device.name,
        expectedReference: device.reference,
      },
    }));
  if (
    targets.length !== 2 ||
    targets[0].device.expectedReference === targets[1].device.expectedReference
  )
    throw new Error(`Expected two distinct ${name} devices`);
  return targets;
}

async function checkReduxRateTargets(app, track, includeLfo = false) {
  const { prepareModulationTarget } =
    await import("../packages/tools/dist/modulation.js");
  const targets = await loadNativeDevicePair(app, track, "Redux", "Redux2");
  const readings = [];
  for (const { device } of targets) {
    const result = await app.inspectDeviceParameters({
      ...track,
      deviceIndex: device.index,
      expectedDeviceName: device.expectedName,
      expectedDeviceReference: device.expectedReference,
      offset: 0,
      limit: 128,
    });
    const rates = result.parameters.filter((p) => p.name === "Sample Rate");
    if (rates.length !== 1)
      throw new Error(
        `Expected one Redux Sample Rate; Live exposed ${result.parameters.map((p) => p.name).join(", ")}`,
      );
    const [rate] = rates;
    readings.push(
      await prepareModulationTarget(
        app,
        {
          ...track,
          deviceIndex: device.index,
          expectedDeviceReference: device.expectedReference,
          expectedDeviceName: device.expectedName,
          parameterIndex: rate.index,
          expectedParameterReference: rate.reference,
          expectedParameterName: rate.name,
        },
        { low: 0.6, high: 0.9 },
      ),
    );
  }
  if (includeLfo) {
    const { runModulation } =
      await import("../packages/tools/dist/modulation.js");
    const inventory = (
      await app.inspectDevices({ ...track, offset: 0, limit: 64 })
    ).devices;
    const lfo = inventory.find(
      (d) =>
        d.className === "MxDeviceAudioEffect" && d.name === "Signature LFO",
    );
    if (!lfo)
      throw new Error(
        `Missing staged LFO: ${inventory.map((d) => d.name).join(", ")}`,
      );
    const source = {
      ...track,
      deviceIndex: lfo.index,
      expectedDeviceName: lfo.name,
      expectedDeviceReference: lfo.reference,
    };
    // Loading an effect can move its neighbours. Re-read the chain by identity.
    const current = inventory;
    const redux = readings.map(({ parameter: p }) => {
      const d = current.find((x) => x.reference === p.deviceReference);
      if (!d) throw new Error("Redux missing after source insertion");
      return {
        deviceIndex: d.index,
        expectedDeviceName: d.name,
        expectedDeviceReference: d.reference,
        parameterIndex: p.index,
        expectedParameterName: p.name,
        expectedParameterReference: p.reference,
      };
    });
    const settings = {
      waveform: hasFlag("sync-sine") ? "sine" : "random",
      depth: 100,
      offset: 0,
      phase: 25,
      jitter: 10,
      smooth: 35,
      clock: hasFlag("sync-sine")
        ? { mode: "sync", beats: 1 }
        : { mode: "free", hz: 2 },
      low: 0.2,
      high: 0.7,
    };
    const mapped = await runModulation(app, {
      ...source,
      action: "map-modulation",
      target: redux[1],
      settings,
    });
    const inspected = await runModulation(app, {
      ...source,
      action: "inspect-modulation",
    });
    const samples = [];
    for (let i = 0; i < 8; i++) {
      await new Promise((resolve) => setTimeout(resolve, 110));
      const pair = [];
      for (const {
        deviceIndex,
        expectedDeviceName,
        expectedDeviceReference,
        parameterIndex,
      } of redux) {
        const [p] = (
          await app.inspectDeviceParameters({
            ...track,
            deviceIndex,
            expectedDeviceName,
            expectedDeviceReference,
            offset: parameterIndex,
            limit: 1,
          })
        ).parameters;
        pair.push(p.value);
      }
      samples.push(pair);
    }
    if (hasFlag("verify-saved-mapping")) {
      const fixturePath = resolve(
        ".test-artifacts",
        `signature-lfo-${evidence.runId} Project`,
        "Modulation.als",
      );
      await controller.validateOwnership();
      const expectedSetId = createHash("sha256")
        .update(fixturePath)
        .digest("hex")
        .slice(0, 24);
      if ((await app.getStatus()).liveSetId !== expectedSetId)
        throw new Error("Refusing save verification outside the owned fixture");
      const original = (await stat(fixturePath)).mtimeMs;
      console.log(
        JSON.stringify({
          type: "runner.save_mapped_set",
          fixturePath,
          pid: controller.publicRecord().pid,
        }),
      );
      const deadline = Date.now() + 120_000;
      while ((await stat(fixturePath)).mtimeMs === original) {
        if (Date.now() >= deadline)
          throw new Error("Owned mapped Set was not saved within two minutes");
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    const released = await runModulation(app, {
      ...source,
      action: "unmap-modulation",
    });
    const edit = await app.setDeviceParameter({
      ...track,
      ...redux[1],
      normalizedValue: 0.8,
    });
    return {
      assertion: "signature-lfo-mapping",
      passed:
        mapped.target?.parameterReference ===
          redux[1].expectedParameterReference &&
        inspected.target?.parameterReference ===
          mapped.target.parameterReference &&
        !released.mapped &&
        edit.verified &&
        samples.every(
          ([a, b]) =>
            a === readings[0].parameter.value &&
            b >= settings.low - 0.001 &&
            b <= settings.high + 0.001,
        ) &&
        new Set(samples.map(([, b]) => b)).size > 1,
      evidence: {
        track,
        mapped,
        inspected,
        samples,
        released,
        manualEdit: edit.after,
      },
    };
  }
  return {
    assertion: "redux-rate-targets",
    passed: readings[0].parameter.reference !== readings[1].parameter.reference,
    evidence: { track, targets, readings },
  };
}

async function checkCompressorRouting(app, track, sourceName) {
  const targets = await loadNativeDevicePair(
    app,
    track,
    "Compressor",
    "Compressor2",
  );
  const route = (params) => app.executeMixerRoutingOperation(params);
  const inspect = (target) =>
    route({ action: "inspect-compressor-sidechain", target });
  const mixerInput = async () => {
    const result = [];
    for (const direction of ["input-type", "input-channel"]) {
      const state = await route({
        action: "routing-options",
        target: track,
        direction,
      });
      result.push(
        state.options.find((item) => item.token === state.currentOptionToken)
          ?.displayName ?? null,
      );
    }
    return result;
  };
  const set = (state, chooser, name) => {
    const options = state[chooser].options.filter(
      (option) => option.displayName === name,
    );
    if (options.length !== 1)
      throw new Error(`Missing or ambiguous ${chooser}: ${name}`);
    return route({
      action: "set-compressor-sidechain",
      target: targets[0],
      chooser,
      snapshotId: state.snapshotId,
      optionToken: options[0].token,
      expectedDisplayName: name,
    });
  };
  const beforeInput = await mixerInput();
  const beforeOther = await inspect(targets[1]);
  const routed = await set(await inspect(targets[0]), "source", sourceName);
  await set(routed, "channel", "Post FX");
  const after = await inspect(targets[0]);
  const afterOther = await inspect(targets[1]);
  const afterInput = await mixerInput();
  return {
    assertion: "compressor-sidechain",
    passed:
      after.source.current === sourceName &&
      after.channel.current === "Post FX" &&
      afterOther.source.current === beforeOther.source.current &&
      afterOther.channel.current === beforeOther.channel.current &&
      JSON.stringify(afterInput) === JSON.stringify(beforeInput),
    evidence: { beforeInput, afterInput, beforeOther, afterOther, after },
  };
}

async function checkDeviceLifecycle(ableton, regular) {
  const { createListenerPlacement } =
    await import("../packages/runtime/dist/listener-device.js");
  const devices = async (target) =>
    (await ableton.inspectDevices({ ...target, offset: 0, limit: 128 }))
      .devices;
  const refs = async (target) =>
    (await devices(target)).map((d) => d.reference);
  const remove = (track, d) =>
    ableton.deleteDevice({
      source: {
        kind: "track-device",
        track,
        device: {
          index: d.index,
          expectedName: d.name,
          expectedReference: d.reference,
        },
      },
    });
  const initial = await refs(regular);
  const place = createListenerPlacement(ableton);
  // Deliberately model delayed registration: Live's device chain must prevent a second insertion.
  const pending = async () => ({
    action: "inspect-listeners",
    listeners: [],
    truncated: false,
  });
  const added = await place(regular, pending);
  const reused = await place(regular, pending);
  const listener = (await devices(regular)).find(
    (d) => d.reference === added.deviceReference,
  );
  if (
    !listener ||
    added.placement !== "added" ||
    reused.placement !== "reused" ||
    reused.deviceReference !== listener.reference
  )
    throw new Error(
      "Listener insertion and reuse did not resolve the same device",
    );
  await remove(regular, listener);

  const tracks = await ableton.executeTracksOperation({
    action: "list",
    trackKind: "all",
    offset: 0,
    limit: 64,
  });
  const search = await ableton.searchBrowser({
    query: "EQ Eight",
    roots: ["audio_effects"],
    maxNodes: 256,
    maxResults: 32,
    maxDepth: 6,
    maxDurationMs: 250,
  });
  const [eq] = search.items.filter(
    (i) => i.name === "EQ Eight" && i.isBuiltInDevice && i.isLoadable,
  );
  if (!eq) throw new Error("EQ Eight not found in the factory Browser");
  const readings = [];
  for (const kind of ["return", "master"]) {
    const bus = tracks.tracks.find((t) => t.kind === kind);
    if (!bus) throw new Error(`Missing ${kind} in the test set`);
    const track = {
      kind,
      ...(bus.index === null ? {} : { index: bus.index }),
      expectedName: bus.name,
      expectedReference: bus.reference,
    };
    const before = await refs(track);
    const {
      addedDevices: [d],
      track: loadedTrack,
    } = await ableton.loadBrowserItem({
      ...track,
      expectedItemReference: eq.reference,
      expectedItemRoot: eq.root,
      expectedItemPath: eq.path,
      expectedItemUri: eq.uri,
      expectedItemName: eq.name,
    });
    if (loadedTrack.reference !== track.expectedReference)
      throw new Error(`Load changed ${kind} track identity`);
    const loadedTarget = { ...track, expectedName: loadedTrack.name };
    const target = {
      ...loadedTarget,
      deviceIndex: d.index,
      expectedDeviceName: d.name,
      expectedDeviceReference: d.reference,
    };
    const inspect = async () =>
      (
        await ableton.inspectDeviceParameters({
          ...target,
          offset: 0,
          limit: 128,
        })
      ).parameters;
    const page = await inspect();
    const freq = page.find((p) => p.name === "1 Frequency A");
    const gain = page.find((p) => p.name === "Output Gain");
    if (
      !freq ||
      !gain ||
      !/hz/i.test(freq.displayValue) ||
      !/db/i.test(gain.displayValue)
    )
      throw new Error(
        `Missing Live EQ frequency/gain units on ${kind}: ${freq?.displayValue}, ${gain?.displayValue}`,
      );
    await ableton.setDeviceParameter({
      ...target,
      parameterIndex: gain.index,
      expectedParameterReference: gain.reference,
      expectedParameterName: gain.name,
      normalizedValue: 0.25,
    });
    const after = (await inspect()).find((p) => p.reference === gain.reference);
    if (
      !after ||
      after.displayValue === gain.displayValue ||
      !/db/i.test(after.displayValue)
    )
      throw new Error(`EQ gain did not change on ${kind}`);
    readings.push({
      kind,
      frequency: freq.displayValue,
      beforeGain: gain.displayValue,
      afterGain: after.displayValue,
    });
    await remove(loadedTarget, d);
    if (JSON.stringify(await refs(track)) !== JSON.stringify(before))
      throw new Error(`Deletion did not restore the ${kind} chain`);
  }
  return {
    assertion: "device-target-lifecycle",
    passed: JSON.stringify(await refs(regular)) === JSON.stringify(initial),
    evidence: { added, reused, readings },
  };
}

async function runRoutingRuntimeScenario(manifest, environment) {
  const { createAgentRuntime, resolveAbletonSettingsFromEnvironment } =
    await import("../packages/runtime/dist/index.js");
  const runtime = createAgentRuntime({
    ableton: resolveAbletonSettingsFromEnvironment(environment),
  });
  const assertions = [];
  const artifactPrefix = `${manifest.artifactPrefix}${randomUUID().slice(0, 8)}_`;
  const sourceName = `${artifactPrefix}Source`;
  const destinationName = `${artifactPrefix}Destination`;
  let baseline;
  let observed;
  let cleanupError;
  try {
    await runtime.application.start({ startAgent: false });
    baseline = await runtime.application.inspectSession();
    const source = await runtime.application.createTrack({
      kind: manifest.id === "compressor-sidechain" ? "audio" : "midi",
      name: sourceName,
    });
    const makeDestination = async () => {
      if (manifest.id !== "signature-lfo-mapping")
        return runtime.application.createTrack({
          kind: "audio",
          name: destinationName,
        });
      const prepared = baseline.tracks.find(
        (t) => t.name === "audio-track" && t.kind === "audio",
      );
      if (!prepared) throw new Error("Missing prepared LFO track");
      const { track: copy } = await runtime.application.executeTracksOperation({
        action: "duplicate",
        target: {
          kind: "regular",
          index: prepared.index,
          expectedName: prepared.name,
          expectedReference: prepared.reference,
        },
      });
      const renamed = await runtime.application.renameTrack({
        index: copy.index,
        expectedName: copy.name,
        expectedReference: copy.reference,
        name: destinationName,
      });
      return {
        track: {
          index: renamed.index,
          reference: renamed.reference,
          name: renamed.afterName,
        },
      };
    };
    const destination = await makeDestination();
    if (!destination.track) throw new Error("Missing prepared audio-track");
    const target = {
      kind: "regular",
      index: destination.track.index,
      expectedReference: destination.track.reference,
      expectedName: destination.track.name,
    };
    if (
      manifest.id === "redux-rate-targets" ||
      manifest.id === "signature-lfo-mapping"
    ) {
      assertions.push(
        await checkReduxRateTargets(
          runtime.ableton,
          target,
          manifest.id === "signature-lfo-mapping",
        ),
      );
    } else if (manifest.id === "device-target-lifecycle") {
      assertions.push(await checkDeviceLifecycle(runtime.ableton, target));
    } else if (manifest.id === "compressor-sidechain") {
      assertions.push(
        await checkCompressorRouting(runtime.application, target, sourceName),
      );
    } else {
      const beforeType = await runtime.application.executeMixerRoutingOperation(
        {
          action: "routing-options",
          target,
          direction: "input-type",
        },
      );
      if (beforeType.action !== "routing-options") {
        throw new Error("Expected input-type routing options");
      }
      const beforeCurrent = beforeType.options.find(
        ({ token }) => token === beforeType.currentOptionToken,
      );
      const sourceOption = beforeType.options.find(
        ({ displayName }) => displayName === sourceName,
      );
      if (beforeCurrent === undefined || sourceOption === undefined) {
        throw new Error(
          "Fresh audio input type did not resolve its current or source routing option",
        );
      }
      const assignedType =
        await runtime.application.executeMixerRoutingOperation({
          action: "set-routing",
          target,
          direction: "input-type",
          snapshotId: beforeType.snapshotId,
          optionToken: sourceOption.token,
          expectedDisplayName: sourceOption.displayName,
        });
      const afterType = await runtime.application.executeMixerRoutingOperation({
        action: "routing-options",
        target,
        direction: "input-type",
      });
      if (afterType.action !== "routing-options") {
        throw new Error("Expected refreshed input-type routing options");
      }
      const currentType = afterType.options.find(
        ({ token }) => token === afterType.currentOptionToken,
      );
      const beforeChannel =
        await runtime.application.executeMixerRoutingOperation({
          action: "routing-options",
          target,
          direction: "input-channel",
        });
      if (beforeChannel.action !== "routing-options") {
        throw new Error("Expected input-channel routing options");
      }
      const beforeCurrentChannel = beforeChannel.options.find(
        ({ token }) => token === beforeChannel.currentOptionToken,
      );
      const postFx = beforeChannel.options.find(
        ({ displayName }) => displayName === "Post FX",
      );
      if (beforeCurrentChannel === undefined || postFx === undefined) {
        throw new Error(
          "Source-track input channels did not resolve the current channel and Post FX",
        );
      }
      const assignedChannel =
        await runtime.application.executeMixerRoutingOperation({
          action: "set-routing",
          target,
          direction: "input-channel",
          snapshotId: beforeChannel.snapshotId,
          optionToken: postFx.token,
          expectedDisplayName: postFx.displayName,
        });
      const afterChannel =
        await runtime.application.executeMixerRoutingOperation({
          action: "routing-options",
          target,
          direction: "input-channel",
        });
      if (afterChannel.action !== "routing-options") {
        throw new Error("Expected refreshed input-channel routing options");
      }
      const currentChannel = afterChannel.options.find(
        ({ token }) => token === afterChannel.currentOptionToken,
      );
      observed = {
        source,
        destination,
        beforeCurrent,
        assignedType,
        currentType,
        beforeCurrentChannel,
        assignedChannel,
        currentChannel,
      };
      assertions.push({
        assertion: "audio-input-routing",
        passed:
          source.verified === true &&
          destination.verified === true &&
          assignedType.action === "set-routing" &&
          assignedType.verified === true &&
          currentType?.displayName === sourceName &&
          assignedChannel.action === "set-routing" &&
          assignedChannel.verified === true &&
          currentChannel?.displayName === "Post FX",
        evidence: observed,
      });
    }
  } catch (error) {
    assertions.push({
      assertion: "scenario-execution",
      passed: false,
      message: error instanceof Error ? error.message : String(error),
      evidence: observed,
    });
  } finally {
    if (baseline !== undefined) {
      try {
        const current = await runtime.application.inspectSession();
        const generated = current.tracks
          .filter(
            (track) =>
              track.kind !== "master" &&
              track.kind !== "return" &&
              track.name.startsWith(artifactPrefix),
          )
          .sort((left, right) => right.index - left.index);
        for (const track of generated) {
          await runtime.application.deleteTrack({
            index: track.index,
            expectedReference: track.reference,
            expectedName: track.name,
            expectedKind: track.kind,
          });
        }
        const after = await runtime.application.inspectSession();
        assertions.push({
          assertion: "routing-cleanup",
          passed: JSON.stringify(after) === JSON.stringify(baseline),
          evidence: { baseline, after },
        });
      } catch (error) {
        cleanupError = error instanceof Error ? error.message : String(error);
      }
    }
    try {
      await runtime.application.stop();
    } catch (error) {
      cleanupError ??= error instanceof Error ? error.message : String(error);
    }
  }
  if (cleanupError !== undefined) {
    assertions.push({
      assertion: "runtime-cleanup",
      passed: false,
      message: cleanupError,
    });
  }
  return {
    ok: assertions.every(({ passed }) => passed),
    scenarioId: manifest.id,
    assertions,
  };
}

async function runCuePointRuntimeScenario(manifest, environment) {
  const { createAgentRuntime, resolveAbletonSettingsFromEnvironment } =
    await import("../packages/runtime/dist/index.js");
  const runtime = createAgentRuntime({
    ableton: resolveAbletonSettingsFromEnvironment(environment),
  });
  const assertions = [];
  let stopError;
  try {
    await runtime.application.start({ startAgent: false });
    const baseline = await runtime.application.inspectArrangementTransport({
      offset: 0,
      limit: 100,
    });
    const created = await runtime.application.createCuePoint({
      time: 32,
      name: `${manifest.artifactPrefix}Chorus`,
    });
    const inspected = await runtime.application.inspectArrangementTransport({
      offset: 0,
      limit: 100,
    });
    const observed = inspected.cuePoints.find(
      ({ reference }) => reference === created.cuePoint.reference,
    );
    await runtime.application.deleteCuePoint({
      expectedReference: created.cuePoint.reference,
      expectedName: created.cuePoint.name,
      expectedTime: created.cuePoint.time,
    });
    const after = await runtime.application.inspectArrangementTransport({
      offset: 0,
      limit: 100,
    });
    assertions.push({
      assertion: "cue-point-lifecycle",
      passed:
        created.verified === true &&
        observed?.time === 32 &&
        observed.name === created.cuePoint.name &&
        JSON.stringify(after) === JSON.stringify(baseline),
      evidence: { baseline, created, observed, after },
    });
  } catch (error) {
    assertions.push({
      assertion: "scenario-execution",
      passed: false,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      await runtime.application.stop();
    } catch (error) {
      stopError = error instanceof Error ? error.message : String(error);
    }
  }
  if (stopError !== undefined) {
    assertions.push({
      assertion: "runtime-cleanup",
      passed: false,
      message: stopError,
    });
  }
  return {
    ok: assertions.every(({ passed }) => passed),
    scenarioId: manifest.id,
    assertions,
  };
}

async function runDirectCheckScenario(manifest, environment, fixturePath) {
  const { createAgentRuntime, resolveAbletonSettingsFromEnvironment } =
    await import("../packages/runtime/dist/index.js");
  const runtime = createAgentRuntime({
    ableton: resolveAbletonSettingsFromEnvironment(environment),
  });
  const assertions = [];
  let stopError;
  try {
    await runtime.application.start({ startAgent: false });
    if (manifest.execution === "group-effect-runtime") {
      const expectedSetId = createHash("sha256")
        .update(fixturePath)
        .digest("hex")
        .slice(0, 24);
      const assertOwned = async () => {
        await controller.validateOwnership();
        if (
          (await runtime.ableton.getLiveIdentity()).liveSetId !== expectedSetId
        )
          throw new Error(
            "Refusing to edit outside the staged group-effect Set",
          );
      };
      await assertOwned();
      const item = await findNativeAudioEffect(
        runtime.ableton,
        "Glue Compressor",
      );
      assertions.push(
        await checkGroupEffectAppend(runtime.ableton, item, assertOwned),
      );
    } else {
      const status = await runtime.application.getStatus();
      const capabilities = await runtime.ableton.getCapabilities();
      const requirement = manifest.assertions.find(
        ({ type }) => type === "connection-capabilities",
      );
      const requiredCapabilities = requirement?.requiredCapabilities ?? [];
      const missing = requiredCapabilities.filter(
        (capability) => capabilities.capabilities[capability] !== true,
      );
      assertions.push({
        assertion: "connection-capabilities",
        passed: status.state === "connected" && missing.length === 0,
        evidence: {
          status,
          selectedProtocolVersion: capabilities.selectedProtocolVersion,
          requiredCapabilities,
          missing,
        },
      });
    }
  } catch (error) {
    assertions.push({
      assertion: "scenario-execution",
      passed: false,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    try {
      await runtime.application.stop();
    } catch (error) {
      stopError = error instanceof Error ? error.message : String(error);
    }
  }
  if (stopError !== undefined) {
    assertions.push({
      assertion: "runtime-cleanup",
      passed: false,
      message: stopError,
    });
  }
  return {
    ok: assertions.every(({ passed }) => passed),
    scenarioId: manifest.id,
    assertions,
  };
}

async function runLiveEventRuntimeScenario(manifest, environment) {
  const { createAgentRuntime, resolveAbletonSettingsFromEnvironment } =
    await import("../packages/runtime/dist/index.js");
  const transitions = [];
  const runtime = createAgentRuntime({
    ableton: resolveAbletonSettingsFromEnvironment(environment),
  });
  const unsubscribe = runtime.liveEvents.subscribe((event) => {
    if (event.type === "diagnostic") {
      transitions.push({
        diagnostic: event.level,
        message: event.message,
      });
      return;
    }
    transitions.push({
      eventId: event.state.definition.id,
      status: event.state.resolution.status,
      resolution: event.state.resolution,
      latestState: event.state.latestState,
    });
  });
  const assertions = [];
  let baseline;
  let stopError;
  try {
    await runtime.application.start({ startAgent: false });
    const status = await runtime.application.getStatus();
    baseline = await runtime.application.inspectSession();
    const track = await firstEventCapableTrack(runtime.application, baseline);
    if (status.state !== "connected" || track === undefined) {
      throw new Error(
        "Live Event smoke requires one connected non-Group Live track",
      );
    }
    const occurrence = baseline.tracks
      .slice(0, track.index)
      .filter(({ name }) => name === track.name).length;
    const definitionTime = Date.now();
    const now = new Date(definitionTime).toISOString();
    const eventId = `live-event.${randomUUID()}`;
    const definition = {
      id: eventId,
      name: "Runner triggered clip",
      projectId: status.liveSetId,
      kind: "track.triggered_clip_changed",
      classification: "discrete",
      enabled: true,
      target: { track: { name: track.name, occurrence } },
      createdAt: now,
      updatedAt: now,
    };

    runtime.liveEvents.setConfiguration([definition], []);
    const resolved = await waitForLiveEventState(
      runtime.liveEvents,
      eventId,
      (state) =>
        state.resolution.status === "resolved" &&
        state.latestState?.kind === "track.triggered_clip_changed",
      manifest.timeoutMs,
    );
    assertions.push({
      assertion: "event-resolved-with-initial-state",
      passed:
        resolved.resolution.status === "resolved" &&
        resolved.resolution.trackReference === track.reference,
      evidence: resolved,
    });

    const disabled = {
      ...definition,
      enabled: false,
      updatedAt: new Date(definitionTime + 1).toISOString(),
    };
    runtime.liveEvents.setConfiguration([disabled], []);
    await waitForSubscriptionCount(runtime.ableton, 0, manifest.timeoutMs);
    assertions.push({
      assertion: "disable-unsubscribes",
      passed: true,
    });

    const reenabled = {
      ...disabled,
      enabled: true,
      updatedAt: new Date(definitionTime + 2).toISOString(),
    };
    runtime.liveEvents.setConfiguration([reenabled], []);
    await waitForSubscriptionCount(runtime.ableton, 1, manifest.timeoutMs);
    assertions.push({
      assertion: "reenable-resubscribes-once",
      passed: true,
    });

    const missing = {
      ...reenabled,
      target: {
        track: {
          name: `AA_EVENT_MISSING_${randomUUID()}`,
          occurrence: 0,
        },
      },
      updatedAt: new Date(definitionTime + 3).toISOString(),
    };
    runtime.liveEvents.setConfiguration([missing], []);
    const unresolved = await waitForLiveEventState(
      runtime.liveEvents,
      eventId,
      (state) => state.resolution.status === "unresolved",
      manifest.timeoutMs,
    );
    await waitForSubscriptionCount(runtime.ableton, 0, manifest.timeoutMs);
    assertions.push({
      assertion: "missing-target-is-bounded-and-unsubscribed",
      passed:
        unresolved.resolution.status === "unresolved" &&
        unresolved.resolution.detail?.includes("was not found") === true,
      evidence: unresolved.resolution,
    });

    const corrected = {
      ...reenabled,
      updatedAt: new Date(definitionTime + 4).toISOString(),
    };
    runtime.liveEvents.setConfiguration([corrected], []);
    await waitForLiveEventState(
      runtime.liveEvents,
      eventId,
      (state) => state.resolution.status === "resolved",
      manifest.timeoutMs,
    );
    await waitForSubscriptionCount(runtime.ableton, 1, manifest.timeoutMs);
    assertions.push({
      assertion: "corrected-target-recovers",
      passed: true,
    });

    runtime.liveEvents.setConfiguration([], []);
    await waitForSubscriptionCount(runtime.ableton, 0, manifest.timeoutMs);
    const after = await runtime.application.inspectSession();
    assertions.push({
      assertion: "cleanup-and-session-unchanged",
      passed: JSON.stringify(after) === JSON.stringify(baseline),
      evidence:
        JSON.stringify(after) === JSON.stringify(baseline)
          ? undefined
          : { baseline, after },
    });
  } catch (error) {
    assertions.push({
      assertion: "scenario-execution",
      passed: false,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    unsubscribe();
    try {
      await runtime.application.stop();
    } catch (error) {
      stopError = error instanceof Error ? error.message : String(error);
    }
  }
  if (stopError !== undefined) {
    assertions.push({
      assertion: "runtime-cleanup",
      passed: false,
      message: stopError,
    });
  }
  return {
    ok: assertions.every(({ passed }) => passed),
    scenarioId: manifest.id,
    assertions,
    transitions,
  };
}

async function firstEventCapableTrack(application, snapshot) {
  for (const track of snapshot.tracks) {
    try {
      await application.inspectDevices({
        index: track.index,
        expectedReference: track.reference,
        expectedName: track.name,
        offset: 0,
        limit: 1,
      });
      return track;
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "conflict"
      ) {
        continue;
      }
      throw error;
    }
  }
  return undefined;
}

async function waitForLiveEventState(
  liveEvents,
  eventId,
  predicate,
  timeoutMs,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = liveEvents.getState(eventId);
    if (state !== undefined && predicate(state)) return state;
    await new Promise((resolve_) => setTimeout(resolve_, 25));
  }
  throw new Error(
    `Timed out waiting for Live Event state '${eventId}': ${JSON.stringify(liveEvents.getState(eventId)?.resolution)}`,
  );
}

async function waitForSubscriptionCount(ableton, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await ableton.listLiveEventSubscriptions();
    if (result.subscriptions.length === expected) return;
    await new Promise((resolve_) => setTimeout(resolve_, 25));
  }
  throw new Error(`Timed out waiting for ${expected} Live Event subscriptions`);
}

async function waitForBridge(
  environment,
  liveController,
  runEvidence,
  timeoutMs = 120_000,
  fixturePath,
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    const dismissed = await liveController.dismissKnownStartupDialogs({
      discardRecovery: hasFlag("discard-recovery"),
    });
    if (dismissed !== "none") {
      runEvidence.dismissedDialogs ??= [];
      if (
        !runEvidence.dismissedDialogs.some(
          (dialog) => dialog.type === dismissed,
        )
      ) {
        runEvidence.dismissedDialogs.push({
          type: dismissed,
          dismissedAt: new Date().toISOString(),
        });
      }
    }
    const status = await runCli(
      ["status", "--json", "--quiet"],
      environment,
      10_000,
    );
    if (
      status.status === 0 &&
      status.json?.healthy === true &&
      (!fixturePath || (await liveController.hasLoadedFixture(fixturePath)))
    )
      return;
    lastError = status.stderr || status.stdout;
    await new Promise((resolve_) => setTimeout(resolve_, 1_000));
  }
  throw new Error(
    `Runner-owned Live did not reach bridge readiness. Manual dialog or Control Surface intervention may be required. ${bounded(lastError)}`,
  );
}

async function runCli(args, environment, timeoutMs = 30_000) {
  const result = await runProcess(
    process.execPath,
    [resolve("apps", "cli", "dist", "main.js"), ...args],
    { env: environment, timeoutMs },
  );
  let json;
  const lines = result.stdout.trim().split("\n").filter(Boolean);
  try {
    json = JSON.parse(lines.at(-1) ?? "");
  } catch {
    json = undefined;
  }
  return { ...result, json };
}

function bounded(value) {
  return String(value ?? "").slice(0, 8_000);
}
