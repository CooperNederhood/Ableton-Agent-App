import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { intakeProject } from "../../.github/skills/author-integration-test/scripts/intake-project.ts";
import { verifyInstalledLiveResources } from "../../tests/electron/acceptance-project.ts";
import { createDecision, inspectClip, runPass } from "../decision-live.mjs";
import { summarize } from "./decision-timing.mjs";
import { names, setHash } from "./decision-dataset.mjs";

const model = "tev1:4b";
const monitor = {
  kind: "monitor",
  enabled: true,
  responseMode: "automatic",
  trigger: "bar",
  events: [],
  historyBars: 1,
  inputs: ["level-grid/v1", "attack-activity-grid/v1"].map((feature) => ({
    feature,
    source: "current",
    channel: "all",
    format: "mean",
  })),
};
const policy = {
  minDwellBars: 1,
  instructions:
    "Follow the synth's intensity. Level is mean linear RMS; attack activity is the fraction of active steps. Choose embers for quiet sustained playing, pocket for moderate energy, overdrive for loud rapid playing. Select the current clip for silence or when it fits.",
};

export async function localArrangement(dir, path, signal) {
  const project = join(dir, "input"),
    output = join(dir, "catalog");
  await mkdir(project);
  await mkdir(output);
  await copyFile(path, join(project, "project.als"));
  const { copy, inventory, externalReferences } = await intakeProject({
    project,
    output,
    signal,
  });
  // Only this reviewed Set has the arrangement, device slots and dependency
  // inventory below. Do not follow arbitrary references in a supplied Set.
  assert.equal(
    inventory[0].sha256,
    setHash,
    "Expected the original system-one-failures.als",
  );
  const app = "/Applications/Ableton Live 11 Suite.app";
  const xml = gunzipSync(await readFile(join(copy, "project.als"))).toString();
  const samples = new Map();
  for (const [block] of xml.matchAll(
    /<FileRef(?:\s[^>]*)?>[\s\S]*?<\/FileRef>/gu,
  )) {
    const relative = block.match(
      /<RelativePath Value="(Samples\/[^"]+)"/u,
    )?.[1];
    if (!relative || samples.has(relative)) continue;
    const bytes = Number(block.match(/<OriginalFileSize Value="(\d+)"/u)[1]);
    const data = await readFile(
      join(app, "Contents/App-Resources/Core Library", relative),
      { signal },
    );
    samples.set(relative, {
      path: relative,
      bytes,
      sha256: createHash("sha256").update(data).digest("hex"),
    });
  }
  assert.equal(samples.size, 60);
  const coreLibraryResources = [...samples.values()];
  const coreHash = await verifyInstalledLiveResources(
    coreLibraryResources,
    app,
    signal,
    "Core Library",
  );
  assert.equal(
    coreHash,
    "198bbdddc8f4cdb20b83cbf4c9fc7875683f26adecd889810b0e9596193ac4c7",
    "909 Core Library sample contents changed",
  );
  const sourcePath = externalReferences.find((r) =>
    r.relativePath.endsWith(".amxd"),
  ).relativePath;
  const fixture = {
    schemaVersion: 1,
    id: "system-one-failures",
    qualification: "reviewed-live",
    provenance: {
      ownership: "user-authorized",
      description: "Local timing benchmark; not for redistribution.",
    },
    resources: [{ ...inventory[0], target: "project.als" }],
    dependencies: ["machine-listening"],
    listenerBindings: [
      {
        slot: "MidiTrack:12/DeviceChain/DeviceChain/Devices/MxDeviceAudioEffect:2",
        trackIndex: 0,
        deviceIndex: 1,
        dependency: "machine-listening",
        sourcePath,
      },
    ],
    coreLibraryResources,
    baseline: { tempo: 120, signatureNumerator: 4, signatureDenominator: 4 },
  };
  await writeFile(
    join(dir, "fixture.json"),
    JSON.stringify({ fixture, coreHash }, null, 2),
  );
  return { fixture, catalogRoot: copy };
}

const trackTarget = (t) => ({
  index: t.index,
  expectedReference: t.reference,
  expectedName: t.name,
});

export async function prepare({ live, host, ids, context }, receipt) {
  const {
    tracks,
    clips: bank,
    tempo,
    timeSignature,
  } = await live.inspectSession();
  assert.equal(tempo, 120);
  assert.deepEqual(timeSignature, { numerator: 4, denominator: 4 });
  assert.deepEqual(
    tracks.map((t) => t.name),
    ["synth", "2-909 Core Kit"],
  );
  const [lead, drums] = tracks;
  assert(tracks.every((t) => !t.isMuted && !t.isSoloed));
  const track = trackTarget(drums);
  const arrangement = await live.inspectArrangementListeningSource({
    schemaVersion: 1,
    queryId: randomUUID(),
    track: { kind: "regular", ...trackTarget(lead) },
    range: { startBeat: 0, endBeat: 128 },
  });
  const { after } = arrangement;
  receipt.preflight = after;
  assert.equal(after.currentBeat, 0);
  assert.equal(
    after.arrangementEligible,
    true,
    "Synth Session override or unavailable Arrangement",
  );
  assert.equal(after.loopEnabled, false);
  assert.equal(after.arrangementRecord, false);
  assert.equal(after.sessionRecord, false);
  assert.equal(after.playingSessionClips, 0);
  assert.equal(after.queuedSessionClips, 0);
  receipt.arrangement = arrangement.clips.map(
    ({ startBeat, endBeat, clipId, name }) => ({
      startBeat,
      endBeat,
      clipId,
      name,
    }),
  );
  assert.deepEqual(
    receipt.arrangement.map((c) => [c.startBeat, c.endBeat]),
    [
      [0, 32],
      [32, 64],
      [64, 96],
      [96, 128],
    ],
  );
  assert.equal(
    (await live.inspectArrangement({})).total,
    4,
    "Competing drum Arrangement",
  );
  const targets = bank.filter((c) => c.trackReference === drums.reference);
  assert.deepEqual(
    targets.map((c) => c.name),
    names,
  );
  const clips = targets.map((c, i) => ({
    sceneIndex: c.sceneIndex,
    expectedClipReference: c.reference,
    expectedClipName: c.name,
    role: c.name.toLowerCase(),
    description: ["Sparse groove", "Medium groove", "High energy groove"][i],
  }));
  for (const clip of clips) {
    const source = await inspectClip(live, track, clip);
    assert.equal(source.sourceKind, "midi");
    assert.equal(source.settings.looping, true);
    assert.equal(source.after.firedSlotIndex, -1);
    assert(
      [-1, -2].includes(source.after.playingSlotIndex),
      "Remembered drum clip",
    );
  }
  const source = (await host.monitors.discover(context)).listeners.find(
    (item) => item.ready && ids.includes(item.listenerId),
  );
  assert(source);
  assert.equal(source.trackReference, lead.reference);
  assert.equal(source.deviceReference, lead.devices[1].reference);
  return {
    name: "Arrangement follower",
    wires: [
      {
        ...monitor,
        listenerId: source.listenerId,
        sourceDeviceReference: source.deviceReference,
        sourceTrackReference: lead.reference,
        ...(receipt.rich && {
          historyBars: 4,
          inputs: [
            ...monitor.inputs,
            ...monitor.inputs.flatMap((input) =>
              ["statistics", "trends", "deviations"].map((source) => ({
                ...input,
                source,
              })),
            ),
          ],
        }),
      },
    ],
    track,
    clips,
    model,
    policy,
  };
}

async function measure(runtime, receipt) {
  const {
    live,
    host,
    context: { signal },
  } = runtime;
  const configuration = await prepare(runtime, receipt);
  const { track, clips } = configuration;
  const agent = await createDecision(runtime, configuration, true);
  const armed = host.monitors.registry.snapshot();
  assert.equal(armed.status, "armed", JSON.stringify(armed.error));
  receipt.liveSetId = runtime.owner.liveSetId;
  const { samples, decisions, readbacks, inspections } = receipt;
  const remember = async () => {
    const view = await agent.inspect();
    receipt.agent = view;
    for (const row of view.decisions)
      if (
        !decisions.some(
          (d) =>
            d.bar === row.bar &&
            d.passId === row.passId &&
            d.version === row.version,
        )
      )
        decisions.push(row);
  };
  await remember();
  const play = performance.now();
  assert((await live.setPlaying(true)).afterIsPlaying);
  samples.push({
    beat: 0,
    sent: play,
    received: performance.now(),
    kind: "play",
  });
  let lastInspection = -1;
  while (samples.at(-1).beat < 128) {
    await sleep(100, undefined, { signal });
    await remember();
    const sent = performance.now();
    const { transport } = await live.executeTransportOperation({
      action: "get",
      limit: 1,
    });
    const beat = transport.currentSongTime;
    samples.push({
      sent,
      received: performance.now(),
      beat,
      gapMs: sent - samples.at(-1).received,
    });
    assert(transport.isPlaying && transport.tempo === 120);
    assert.deepEqual(transport.timeSignature, { numerator: 4, denominator: 4 });
    // Read only after a due launch; do not scan tracks in the queue window.
    const due = decisions.findLast(
      (d) => ["queued", "playing"].includes(d.outcome) && d.targetBeat <= beat,
    );
    if (
      !due ||
      readbacks.some((r) => r.requested === due.targetBeat) ||
      beat - lastInspection < 0.5 ||
      beat % 4 > 3
    )
      continue;
    lastInspection = beat;
    const clip = clips.find((c) => c.role === due.choice);
    const before = performance.now();
    const { after } = await inspectClip(live, track, clip);
    const observedAt = performance.now();
    inspections.push({ sent: before, observedAt, role: clip.role, ...after });
    if (
      after.transportPlaying &&
      after.targetPlaying &&
      after.playingSlotIndex === clip.sceneIndex &&
      after.selectedClipReference === clip.expectedClipReference &&
      Number.isFinite(after.startTimeBeats) &&
      Number.isFinite(after.globalBeat) &&
      after.globalBeat >= after.startTimeBeats &&
      after.playingPosition !== null &&
      after.playingPosition >= 0
    )
      readbacks.push({
        role: clip.role,
        reference: after.selectedClipReference,
        requested: due.targetBeat,
        start: after.startTimeBeats,
        beat: after.globalBeat,
        observedAt,
      });
  }
  await remember();
  await agent.remove();
  assert.equal(host.monitors.registry.snapshot().status, "off");
}

function print(name, { entry, changes, hits, total }) {
  const line = ({
    bar,
    previous,
    role,
    status,
    first,
    decision,
    start,
    playback: p,
    stages,
  }) => ({
    bar,
    previous,
    role,
    status,
    first: first?.bar,
    decision: decision?.bar,
    choice: decision?.choice,
    requested: decision?.targetBeat,
    start,
    ms: p?.ms?.toFixed(1),
    bounds: p?.bounds?.map(Math.round).join("–"),
    bars: p?.bars,
    goal: p?.goal,
    missed: p?.missedBoundaries,
    firstLegal: stages.firstLegalBeat,
    deferred: stages.reservedLater,
  });
  console.log(name, "entry");
  console.table([line(entry)]);
  console.log(name, `one-bar hits: ${hits}/${total}`);
  console.table(changes.map(line));
  console.table(
    [entry, ...changes].map(({ bar, stages }) => ({
      bar,
      ...Object.fromEntries(
        Object.entries(stages)
          .filter(([key]) => key.endsWith("Ms"))
          .map(([key, value]) => [key, Math.round(value)]),
      ),
    })),
  );
}

export async function benchmarkArrangement(dir, path) {
  const local = await localArrangement(
    dir,
    path,
    globalThis.AbortSignal.timeout(30000),
  );
  let verified;
  for (const name of ["controlled", "model", "rich"]) {
    const root = join(dir, name);
    await mkdir(root);
    const signal = globalThis.AbortSignal.timeout(210000);
    const controlled = name === "controlled";
    const receipt = {
      controlled,
      rich: name === "rich",
      bars: [],
      samples: [],
      inspections: [],
      readbacks: [],
      decisions: [],
      events: [],
      setHash: local.fixture.resources[0].sha256,
    };
    let passId;
    const observer = {
      ...local,
      telemetry: {
        enqueueConfigurationSnapshot() {},
        enqueue({ name, attributes, outcome }) {
          if (name === "listening.monitoring.armed") passId = attributes.passId;
          if (
            outcome === "failure" ||
            [
              "listening.monitoring.armed",
              "listening.monitoring.pass-ended",
              "listening.decision.skipped",
              "listening.decision.yielded",
              "listening.decision.warmup-failed",
            ].includes(name)
          )
            receipt.events.push({ name, at: performance.now(), attributes });
        },
      },
      onBar({ bar, songBeat, listenerId, measured, snapshot }) {
        receipt.bars.push({
          bar,
          passId: snapshot.passId ?? passId,
          snapshotId: snapshot.id,
          endBeat: snapshot.endBeat,
          sealedAt: snapshot.sealedAt,
          publishedAt: snapshot.publishedAt,
          familyAt: snapshot.familyAt,
          slowestFamily: snapshot.slowestFamily,
          gaps: snapshot.gaps,
          songBeat,
          listenerId,
          deliveredAt: performance.now(),
          measured: !!measured,
        });
      },
    };
    if (controlled)
      observer.decisionProvider = {
        async decide({ state }) {
          const bar = Number(/^bar (\d+);/u.exec(state)?.[1]);
          const report = receipt.bars.findLast((b) => b.bar === bar);
          if (bar) assert(report, "Expected delivered evidence for decision");
          const choice = report
            ? Math.floor(report.songBeat / 32) % 2
              ? "pocket"
              : "embers"
            : "embers";
          return { choice, probabilities: { [choice]: 1 } };
        },
      };
    try {
      if (!controlled) {
        const response = await fetch("http://127.0.0.1:11439/api/tags", {
          signal,
          redirect: "error",
        });
        const tag = (await response.json()).models.find(
          (t) => t.name === model,
        );
        assert(tag?.digest, `Missing local ${model}`);
        receipt.model = { name: model, digest: tag.digest };
      }
      await runPass(
        root,
        signal,
        undefined,
        name,
        (runtime) => measure(runtime, receipt),
        observer,
      );
    } catch (error) {
      receipt.error = String(error);
      throw error;
    } finally {
      receipt.summary = summarize(receipt);
      await writeFile(
        join(root, "receipt.json"),
        JSON.stringify(receipt, null, 2),
      );
      print(name, receipt.summary);
    }
    if (controlled)
      verified = [receipt.summary.entry, ...receipt.summary.changes].every(
        (row) =>
          row.status === "switched" &&
          row.role === row.expected &&
          row.start === row.decision.targetBeat,
      );
  }
  assert(
    verified,
    "Controlled playback not verified; inspect per-transition receipts",
  );
}
