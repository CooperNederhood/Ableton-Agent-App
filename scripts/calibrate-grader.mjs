import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { publishSignalSecrets } from "../apps/desktop/dist/main/signal-credentials.js";
import { gradeAudioObservationSimilarity } from "../packages/application/dist/recreation-grader.js";
import { createInMemorySessionContextStore } from "../packages/project-state/dist/index.js";
import {
  createAgentRuntime,
  createListeningRuntimeHost,
  resolveAbletonSettingsFromEnvironment,
} from "../packages/runtime/dist/index.js";
import { resolveLiveAgentStorage } from "../packages/storage/dist/index.js";
import { browserItemIdentity } from "../packages/tools/dist/index.js";
import { LiveProcessController } from "./lib/live-process-controller.mjs";
import { waitForRunnerOwnedLiveReady } from "./lib/live-ux-host.mjs";

const { values } = parseArgs({
  options: {
    instrument: { type: "string", default: "operator" },
    sweep: { type: "boolean" },
    evidence: { type: "boolean" },
    preset: { type: "string", multiple: true },
  },
});
assert.equal(
  values.instrument.toLowerCase(),
  "operator",
  "Only Operator is supported",
);
const root = resolve(".test-artifacts", "calibration", randomUUID());
const storage = resolveLiveAgentStorage({
  environment: {
    LIVE_AGENT_HOME: join(root, "live-agent"),
    LIVE_AGENT_PROFILE: "automation",
  },
});
const controller = new LiveProcessController();
const notes = [
  [48, 0, 0.5, 90],
  [55, 1, 0.25, 110],
  [60, 2, 1.5, 80],
  [48, 4, 3, 96],
].map(([pitch, startTime, duration, velocity]) => ({
  pitch,
  startTime,
  duration,
  velocity,
  mute: false,
}));
const repeats = 5;
const durationBeats = 8;
let sequence = 0;
assert(!(values.sweep && values.evidence), "Choose --sweep or --evidence");
const captures = [];
const sweeps = [];
const steps = [0.01, 0.05, 0.1, 0.25];
const abort = new globalThis.AbortController();
process.once("SIGINT", () => abort.abort());
process.once("SIGTERM", () => abort.abort());

async function presets(ableton) {
  const search = await ableton.searchBrowser({
    query: "Operator",
    roots: ["instruments"],
    maxDepth: 1,
    maxNodes: 128,
    maxResults: 20,
    maxDurationMs: 250,
  });
  const operator = search.items.find(
    (item) => item.name === "Operator" && item.path.length === 1,
  );
  assert(operator, "Operator not found in Live's Instruments browser");
  const children = async (item) =>
    (
      await ableton.inspectBrowserChildren({
        ...browserItemIdentity(item),
        offset: 0,
        limit: 64,
      })
    ).items;
  const folders = (await children(operator)).filter((item) => item.isFolder);
  const choices = [];
  for (const folder of folders) {
    const items = (await children(folder)).filter(
      (item) => item.isLoadable && item.name.endsWith(".adv"),
    );
    if (items.length) choices.push(items);
  }
  const selected = [];
  for (let i = 0; i < 64 && selected.length < 10; i++) {
    for (const items of choices) {
      if (items[i]) selected.push(items[i]);
      if (selected.length === 10) break;
    }
  }
  assert.equal(selected.length, 10, "Expected ten factory Operator presets");
  return [operator, ...selected];
}

async function snapshot(store, id, tempoBpm, silent) {
  const capture = await store.getMetricCapture(id);
  assert.equal(capture?.status, "completed");
  const { sampleRate, startSample } = capture.descriptor.geometry;
  const records = {};
  let afterSequence;
  do {
    const page = await store.listMetricChunks({ captureId: id, afterSequence });
    for (const chunk of page.items) {
      (records[chunk.metric] ??= []).push(...chunk.records);
    }
    afterSequence = page.nextSequence;
  } while (afterSequence !== undefined);
  for (const metric of [
    "level",
    "mel-bands",
    "spectral-shape",
    "spectral-centroid",
    "attacks",
  ]) {
    assert(records[metric]?.length, `Missing ${metric} records for ${id}`);
  }
  assert(
    silent ||
      records.level.some((frame) => frame.rms.some((value) => value > 0)),
    "Unexpected silent capture",
  );
  return {
    sampleRate,
    startSample,
    tempoBpm,
    durationBeats,
    level: records.level,
    melBands: records["mel-bands"],
    spectralShape: records["spectral-shape"],
    spectralCentroid: records["spectral-centroid"],
    attacks: { available: true, records: records.attacks },
  };
}

function flatnessTrace(data) {
  return data.spectralShape.map(({ channels, support }) => {
    const valid = channels.filter((c) => c.state === "valid");
    return {
      seconds: (support.startSample - data.startSample) / data.sampleRate,
      db: valid.length
        ? valid.reduce((sum, c) => sum + c.flatnessDb, 0) / valid.length
        : null,
    };
  });
}

function flatnessError(reference, frames) {
  const differences = [];
  for (let i = 0; i < Math.min(reference.length, frames.length); i++) {
    if (reference[i].db !== null && frames[i].db !== null)
      differences.push(frames[i].db - reference[i].db);
  }
  const mean = (values) =>
    values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  return {
    pairedFrames: differences.length,
    meanSignedDb: mean(differences),
    meanAbsoluteDb: mean(differences.map(Math.abs)),
  };
}

async function sweepParameters(
  ableton,
  device,
  name,
  capture,
  check,
  evidenceKey,
) {
  const { parameters } = await ableton.inspectDeviceParameters({
    ...device,
    offset: 0,
    limit: 256,
  });
  const reference = await capture({ label: "reference" });
  const trial = {
    name,
    reference: flatnessTrace(reference),
    edits: [],
    skipped: [],
  };
  sweeps.push(trial);
  const save = async () => {
    if (values.evidence) return;
    const path = join(root, "sweep.json");
    await writeFile(
      `${path}.tmp`,
      JSON.stringify({ notes, steps, sweeps }, null, 2),
    );
    await rename(`${path}.tmp`, path);
  };
  await save();
  const compare = async (label, edit) => {
    const data = await capture({ label, ...edit });
    if (values.evidence) return;
    edit ??= { parameter: label === "repeat" ? "unchanged" : label, delta: 0 };
    const grade = gradeAudioObservationSimilarity(reference, data);
    const frames = flatnessTrace(data);
    trial.edits.push({
      ...edit,
      ...grade,
      flatnessError: flatnessError(trial.reference, frames),
      frames,
    });
    await save();
    console.log(name, edit.parameter, edit.delta, grade.breakdown.flatness);
  };
  await compare("repeat");
  for (const key of evidenceKey
    ? [evidenceKey]
    : ["Volume", "Osc-B Level", "Filter Freq", "Be Sustain"]) {
    const param = parameters.find((p) => p.name === key);
    assert(param, `Missing Operator parameter ${key}`);
    if (!param.isEnabled || param.isQuantized) {
      trial.skipped.push(key);
      continue;
    }
    const initial = param.normalizedValue;
    const set = async (delta) => {
      await check();
      const { after } = await ableton.setDeviceParameter({
        ...device,
        parameterIndex: param.index,
        expectedParameterName: key,
        expectedParameterReference: param.reference,
        normalizedValue: initial + delta,
      });
      assert.equal(after.reference, param.reference);
      return after;
    };
    for (const step of evidenceKey
      ? [0.01, 0.25]
      : key === "Volume"
        ? [0.05]
        : steps) {
      const delta = (key === "Volume" ? initial >= step : initial > 0.5)
        ? -step
        : step;
      const after = await set(delta);
      await compare("edit", {
        parameter: key,
        delta,
        initial,
        actual: after.normalizedValue,
        before: param.displayValue,
        after: after.displayValue,
      });
    }
    const restored = await set(0);
    assert(
      Math.abs(restored.normalizedValue - initial) < 0.0001,
      `Failed to restore ${key}`,
    );
  }
  await compare("restored");
}

async function measure(runtime, host, owner, store, item, effect) {
  const { ableton } = runtime;
  const name = item.path.map((p) => p.name).join("/");
  const check = async () => {
    abort.signal.throwIfAborted();
    await controller.validateOwnership();
    assert.equal((await ableton.getLiveIdentity()).liveSetId, owner.liveSetId);
  };
  await check();
  let { afterTempo: tempoBpm } = await ableton.setTempo(120);
  const { track } = await ableton.createTrack({
    kind: "midi",
    name: "Calibration",
  });
  const identity = {
    index: track.index,
    expectedName: track.name,
    expectedReference: track.reference,
  };
  const target = { kind: "regular", ...identity };
  const loaded = await ableton.loadBrowserItem({
    ...target,
    ...browserItemIdentity(item),
  });
  assert.equal(loaded.track.reference, track.reference);
  assert(
    loaded.addedDevices.some((device) => device.className === "Operator"),
    `Expected Operator: ${name}`,
  );
  if (effect) {
    await check();
    const result = await ableton.loadBrowserItem({
      ...target,
      ...browserItemIdentity(effect),
    });
    assert.equal(result.track.reference, track.reference);
    assert.equal(result.addedDevices.length, 1);
  }
  const { clip } = await ableton.createMidiClip({
    ...identity,
    sceneIndex: 0,
    length: durationBeats,
    name: "Calibration",
  });
  const replace = (phrase) =>
    ableton.replaceMidiNotes({
      ...identity,
      sceneIndex: 0,
      expectedClipReference: clip.reference,
      // Only this newly created clip, containing our own generated notes.
      allowPerNoteExpressionLoss: values.evidence === true,
      notes: phrase,
    });
  await replace(notes);
  const context = {
    sessionId: owner.sessionId,
    agentId: owner.agentId,
    actorKind: "agent",
    signal: abort.signal,
    trace: {
      traceId: randomUUID(),
      correlationId: randomUUID(),
      causationId: randomUUID(),
    },
  };
  const placed = await host.executeListeningOperation(
    { action: "add-listener", track: target },
    context,
  );
  const deadline = Date.now() + 45000;
  while (true) {
    const inventory = await host.executeListeningOperation(
      { action: "inspect-listeners" },
      context,
    );
    if (
      inventory.listeners.some(
        (l) =>
          l.trackReference === track.reference &&
          l.deviceReference === placed.deviceReference,
      )
    )
      break;
    assert(
      Date.now() < deadline,
      `Listener did not register: ${inventory.listeners.length} visible, truncated=${inventory.truncated}`,
    );
    await sleep(500);
  }
  const capture = async (condition = {}, retryPartial = true) => {
    await check();
    const request = await host.resolveListeningOperation(
      {
        action: "play-session-and-listen",
        target: {
          view: "session",
          track: target,
          sceneIndex: 0,
          expectedClipReference: clip.reference,
          expectedClipName: clip.name,
        },
        durationBeats,
        maximumDurationMs: 30000,
      },
      context,
    );
    const started = await host.executeListeningOperation(request, context);
    const job = await host.waitForListeningPass(started.job.passId, context);
    if (job.stage === "partial" && retryPartial) {
      console.warn(
        name,
        "Discarding partial pass and replaying once",
        started.job.passId,
        JSON.stringify(job.metricResults),
      );
      await sleep(1000);
      return capture(condition, false);
    }
    assert.equal(
      job.stage,
      "completed",
      JSON.stringify({
        name,
        passId: started.job.passId,
        stage: job.stage,
        error: job.error,
        metrics: job.metricResults,
      }),
    );
    assert.equal(job.contextIds.length, 1);
    const data = await snapshot(
      store,
      job.contextIds[0],
      tempoBpm,
      condition.silent,
    );
    if (values.evidence) {
      const path = join(root, `${String(++sequence).padStart(3, "0")}.json.gz`);
      const entry = { name, effect: effect?.name, notes, ...condition, data };
      await writeFile(`${path}.tmp`, gzipSync(JSON.stringify(entry)));
      await rename(`${path}.tmp`, path);
      console.log(sequence, name, effect?.name ?? "", condition.label);
    }
    await sleep(1000);
    return data;
  };
  if (effect) {
    await capture({ label: "reference" });
    await capture({ label: "repeat" });
  } else if (values.sweep || values.evidence) {
    const device = loaded.addedDevices.find((d) => d.className === "Operator");
    const key =
      item.name === "Bells Brushed Hits.adv"
        ? "Be Sustain"
        : item.name === "Operator"
          ? "Volume"
          : "Osc-B Level";
    await sweepParameters(
      ableton,
      {
        ...target,
        deviceIndex: device.index,
        expectedDeviceReference: device.reference,
        expectedDeviceName: device.name,
      },
      name,
      capture,
      check,
      values.evidence ? key : undefined,
    );
    if (values.evidence && item.name === "Operator") {
      const bar = notes.slice(0, 3);
      for (const [label, bpm, phrase] of [
        [
          "repeated",
          120,
          [...bar, ...bar.map((n) => ({ ...n, startTime: n.startTime + 4 }))],
        ],
        ["slow", 90, notes],
        ["fast", 150, notes],
        ["high", 120, notes.map((n) => ({ ...n, pitch: n.pitch + 12 }))],
        ["quiet-tail", 120, [{ ...notes[0], velocity: 15 }]],
        ["silence", 120, notes.map((n) => ({ ...n, mute: true }))],
      ]) {
        await check();
        ({ afterTempo: tempoBpm } = await ableton.setTempo(bpm));
        await replace(phrase);
        await capture({ label, notes: phrase, silent: label === "silence" });
      }
    }
  } else {
    for (let i = 0; i < repeats; i++) {
      captures.push({ name, take: i + 1, data: await capture() });
      console.log(name, i + 1, "of", repeats);
    }
  }
  await check();
  await ableton.deleteTrack({ ...identity, expectedKind: "midi" });
}

function report() {
  const pairs = [];
  for (const [i, a] of captures.entries()) {
    for (const b of captures.slice(i + 1)) {
      const { score, breakdown, limitingDimension } =
        gradeAudioObservationSimilarity(a.data, b.data);
      pairs.push({
        left: a.name,
        right: b.name,
        leftTake: a.take,
        rightTake: b.take,
        score,
        ...breakdown,
        limitingDimension,
      });
    }
  }
  const summarize = (rows) => {
    const metrics = {};
    for (const key of [
      "score",
      "melBands",
      "level",
      "flatness",
      "rolloff",
      "spread",
      "centroid",
      "attacks",
    ]) {
      const sorted = rows.map((r) => r[key]).sort((a, b) => a - b);
      assert(sorted.every(Number.isFinite), `Incomplete ${key}`);
      metrics[key] = {
        min: sorted[0],
        median:
          (sorted[Math.floor((rows.length - 1) / 2)] +
            sorted[Math.floor(rows.length / 2)]) /
          2,
        max: sorted.at(-1),
      };
    }
    return {
      count: rows.length,
      passes: rows.filter((r) => r.score >= 0.9).length,
      metrics,
    };
  };
  const same = pairs.filter((p) => p.left === p.right);
  const perPreset = Object.fromEntries(
    [...new Set(captures.map((c) => c.name))].map((name) => [
      name,
      summarize(same.filter((p) => p.left === name)),
    ]),
  );
  return {
    notes,
    repeats,
    threshold: 0.9,
    perPreset,
    same: summarize(same),
    different: summarize(pairs.filter((p) => p.left !== p.right)),
    pairs,
  };
}

async function run() {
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
  assert(token.length >= 32, "Install Signature's Remote Script first");
  const ableton = resolveAbletonSettingsFromEnvironment({
    ABLETON_AGENT_TOKEN: token,
  });
  const producerDiscovery = {
    descriptorPath: storage.signalIngressDescriptorPath,
    secretPath: storage.signalIngressSecretPath,
  };
  const owner = { sessionId: randomUUID(), agentId: randomUUID() };
  let host, store;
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
    listening: (deps) => {
      host = createListeningRuntimeHost(deps, {
        independentMetricListeners: true,
        resolveOwner: async () => owner,
        resolveRepository: async () => store,
      });
      return host;
    },
  });
  await mkdir(root, { recursive: true, mode: 0o700 });
  console.log("Calibration directory:", root);
  const cleanup = [];
  const errors = [];
  try {
    await controller.launch(
      process.env.ABLETON_LIVE_APP ?? "/Applications/Ableton Live 11 Suite.app",
      undefined,
      { producerDiscovery, signal: abort.signal },
    );
    cleanup.push(() => controller.discardAfterFailure());
    await waitForRunnerOwnedLiveReady(controller, {
      port: ableton.port,
      requireAudio: true,
      discardRecovery: false,
      signal: abort.signal,
    });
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
    await runtime.application.start({ startAgent: false });
    cleanup.push(() => runtime.application.stop());
    assert.match(
      (await runtime.ableton.getCapabilities()).liveVersion,
      /^11\./,
    );
    const identity = await runtime.ableton.getLiveIdentity();
    assert(!identity.saved, "Calibration requires an unsaved Set");
    owner.liveSetId = identity.liveSetId;
    const baseline = await runtime.ableton.inspectSession();
    assert(
      !baseline.isPlaying && !baseline.clips?.length,
      "Expected an empty stopped Session",
    );
    const available = await presets(runtime.ableton);
    const items = values.preset
      ? available.filter((item) => values.preset.includes(item.name))
      : available;
    if (values.preset) {
      assert(
        values.sweep || values.evidence,
        "--preset requires --sweep or --evidence",
      );
      assert.equal(
        items.length,
        values.preset.length,
        "Expected a unique match for each preset name",
      );
    }
    console.log(items.map((item) => item.name));
    const measureItem = async (item, effect) => {
      store = await createInMemorySessionContextStore(owner);
      await measure(runtime, host, owner, store, item, effect);
      await store.close();
      store = undefined;
    };
    if (values.evidence) {
      const names = [
        "Bells Brushed Hits.adv",
        "Celesta Sustained.adv",
        "Operator",
      ];
      const ordered = [
        ...new Set([
          ...names
            .map((name) => items.find((item) => item.name === name))
            .filter(Boolean),
          ...items,
        ]),
      ];
      for (const item of ordered) {
        await measureItem(item);
        if (item.name !== "Operator") continue;
        for (const query of ["Reverb", "Auto Filter"]) {
          const search = await runtime.ableton.searchBrowser({
            query,
            roots: ["audio_effects"],
            maxNodes: 256,
            maxResults: 32,
            maxDepth: 6,
            maxDurationMs: 250,
          });
          const matches = search.items.filter(
            (item) =>
              item.name === query &&
              item.isBuiltInDevice &&
              item.isDevice &&
              item.isLoadable,
          );
          if (matches.length === 1) await measureItem(item, matches[0]);
          else console.warn("Skipping ambiguous or missing effect", query);
        }
      }
    } else {
      for (const item of items) await measureItem(item);
    }
    if (!values.sweep && !values.evidence) {
      const result = report();
      await writeFile(
        join(root, "report.json"),
        JSON.stringify(result, null, 2),
      );
      console.log(result.same, result.different);
    }
  } catch (error) {
    errors.push(error);
  }
  for (const close of [
    ...cleanup.reverse(),
    () => store?.close(),
    () => controller.close(),
  ]) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Calibration or cleanup failed");
}
await run();
