import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import type { AbletonBridgeService } from "@ableton-agent/bridge";
import {
  metricRecordChunkSchema,
  type PatternListen,
} from "@ableton-agent/protocol";
import {
  expandArrangementDescriptor,
  verifyPersistedMetricStream,
  type DriverContext,
} from "@ableton-agent/test-support/integration";
import type {
  DesktopLiveSetSnapshot,
  DesktopLiveEventState,
  TelemetryEventPage,
} from "../../apps/desktop/src/contracts.js";
import type { DesktopListeningJob } from "../../apps/desktop/src/listening-contracts.js";
import { readArrangementMetricChunks } from "./acceptance-arrangement.js";
import { sessionStructureFingerprint } from "./acceptance-source.js";

const names = ["BUS", "DRUM-A", "DRUM-B"] as const;
const installedListener = /^Machine-Listening-Development(?:\.amxd)?$/u;
function sortedIds(value: unknown): string[] {
  assert(
    Array.isArray(value) &&
      value.every((id): id is string => typeof id === "string"),
  );
  return [...value].sort();
}
type Binding = {
  trackId: string;
  name: string;
  index: number;
  listenerId: string;
  deviceId: string;
};

export async function inspectGroupWorld(
  bridge: AbletonBridgeService,
  fold: boolean,
  scenario: string,
  project: string,
) {
  const list = await bridge.executeTracksOperation({
    action: "list",
    trackKind: "regular",
    offset: 0,
    limit: 32,
  });
  assert(list.action === "list" && list.total === 3);
  const bus = list.tracks[0]!;
  assert(bus.name === "BUS" && bus.isGroup && bus.index === 0);
  if (fold) {
    const result = await bridge.executeSelectionViewOperation({
      action: "set-track-fold",
      target: {
        kind: "regular",
        index: 0,
        expectedName: bus.name,
        expectedReference: bus.reference,
      },
      folded: true,
    });
    assert(
      result.action === "set-track-fold" && result.verified && result.after,
    );
  } else assert(bus.isFolded, "BUS was unfolded");
  const sceneList = await bridge.executeScenesOperation({
    action: "list",
    offset: 0,
    limit: 16,
  });
  assert(sceneList.action === "list" && sceneList.total === 8);
  const snap = await bridge.inspectSession();
  if (fold && scenario !== "scene") {
    // The saved Set reopens stopped, with Back to Arrangement lit.
    // Restore the intended playback source only in the owned working copy.
    assert(!snap.isPlaying);
    const restored = await bridge.executeTransportOperation({
      action: "back-to-arrangement",
    });
    assert(
      restored.action === "back-to-arrangement" &&
        "before" in restored &&
        restored.verified,
    );
    assert(!restored.before.isPlaying && !restored.after.backToArrangement);
    assert.deepEqual(restored.after, {
      ...restored.before,
      backToArrangement: false,
    });
  }
  if (fold && scenario === "monitoring") {
    // The saved playhead is inside bar one. Cue the runner's copy before
    // arming, so the four complete monitored bars contain the fixture music.
    assert(!snap.isPlaying);
    await bridge.executeTransportOperation({ action: "seek", time: 0 });
  }
  const tracks = [];
  for (const [index, track] of list.tracks.entries()) {
    assert.equal(track.name, names[index]);
    const target = {
      kind: "regular" as const,
      index,
      expectedName: track.name,
      expectedReference: track.reference,
    };
    const routes = await bridge.executeMixerRoutingOperation({
      action: "routing-options",
      target,
      direction: "output-type",
    });
    assert(routes.action === "routing-options");
    const route = routes.options.find(
      (r) => r.token === routes.currentOptionToken,
    )?.displayName;
    assert(
      index === 0 ? route === "Master" : route === "Group" || route === "BUS",
      `Unexpected ${track.name} route: ${route}`,
    );
    if (track.isGroup) {
      // Group tracks have no clip lane; Live 11 doesn't expose their
      // arrangement_clips property. Verify the empty lane via the Set inventory.
      const inventory = await bridge.inspectArrangement({
        offset: 0,
        limit: 32,
      });
      assert.equal(inventory.total, inventory.clips.length);
      assert(!inventory.clips.some((c) => c.trackIndex === index));
      assert(!snap.clips?.some((c) => c.trackReference === track.reference));
      tracks.push({
        route,
        muted: track.isMuted,
        soloed: track.isSoloed,
        session: undefined,
        clips: [],
      });
      continue;
    }
    const arrangement = await bridge.inspectArrangementListeningSource({
      schemaVersion: 1,
      queryId: randomUUID(),
      track: target,
      range: { startBeat: 0, endBeat: 16 },
    });
    assert.equal(
      arrangement.projectPath,
      project,
      "Live is observing a different Set",
    );
    if (fold)
      assert(
        arrangement.after.arrangementRecord === false &&
          arrangement.after.sessionRecord === false &&
          !snap.isPlaying,
      );
    if (scenario !== "scene")
      assert(
        arrangement.after.arrangementEligible === true &&
          arrangement.after.playingSessionClips === 0 &&
          arrangement.after.queuedSessionClips === 0 &&
          arrangement.after.transportPlaying === !fold,
        `${track.name} was not observing Arrangement playback: ${JSON.stringify(arrangement.after)}`,
      );
    if (fold && scenario === "monitoring")
      assert.equal(arrangement.after.currentBeat, 0);
    const sessionClip = snap.clips?.find(
      (c) => c.trackReference === track.reference && c.sceneIndex === 0,
    );
    const session = sessionClip
      ? await bridge.inspectMidiNotes({
          ...target,
          sceneIndex: 0,
          expectedClipReference: sessionClip.reference,
          offset: 0,
          limit: 16,
        })
      : undefined;
    const expected = index === 1 ? [1, 3] : [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5];
    if (index !== 0) {
      assert(session && !session.truncated && arrangement.clips.length === 4);
      for (const notes of [
        session.notes,
        ...arrangement.clips.map((c) => c.midi!.notes),
      ]) {
        assert.deepEqual(
          notes.map((n) => n.startTime).sort((a, b) => a - b),
          expected,
        );
        assert(
          notes.every(
            (n) =>
              n.pitch === (index === 1 ? 38 : 42) &&
              n.velocity === 100 &&
              !n.mute,
          ),
        );
      }
    }
    tracks.push({
      route,
      muted: track.isMuted,
      soloed: track.isSoloed,
      session: session?.notes,
      clips: arrangement.clips.map(({ clipId, ...clip }) => {
        assert(clipId);
        return clip;
      }),
    });
  }
  return { scene: sceneList.scenes[0]!, sceneCount: sceneList.total, tracks };
}

export function checkGroupBaseline(
  snapshot: DesktopLiveSetSnapshot,
  sceneCount: number,
) {
  names.forEach((name, index) => {
    const track = snapshot.tracks.find(
      (t) => t.index === index && t.name === name,
    );
    assert(track && !track.armed && !track.muted && !track.soloed);
    const clips = snapshot.arrangementClips?.filter(
      (c) => c.trackId === track.id,
    );
    const session = snapshot.sessionClips?.filter(
      (c) => c.trackId === track.id,
    );
    assert.deepEqual(
      clips?.map((c) => [c.startTime, c.endTime, c.name]),
      index === 0
        ? []
        : [0, 4, 8, 12].map((start) => [start, start + 4, `clip-${index}`]),
    );
    assert.deepEqual(
      session?.map((c) => [c.sceneIndex, c.name, c.lengthBeats]),
      index === 0 ? [] : [[0, `clip-${index}`, 4]],
    );
  });
  assert(!snapshot.devices?.some((d) => installedListener.test(d.name)));
  return {
    tempo: snapshot.tempo,
    transportPlaying: snapshot.transport?.isPlaying ?? null,
    sceneCount,
    sessionClips: snapshot.sessionClips?.length ?? -1,
    arrangementClips: snapshot.arrangementClips?.length ?? -1,
  };
}

export class GroupListeningEvidence {
  bindings: Binding[] = [];
  readonly approvals = new Map<string, number>();
  readonly observationFacts: Record<string, string | number> = {};
  capture?: {
    job: DesktopListeningJob;
    mode: "scene" | "arrangement";
    proofs: string[];
  };
  startedMonitoring = false;
  transportChanges?: () => number;
  constructor(
    readonly baseline: DesktopLiveSetSnapshot,
    readonly world: Awaited<ReturnType<typeof inspectGroupWorld>>,
  ) {}

  async observeMonitorPatterns(page: Page, ctx: DriverContext) {
    // Unassigned events expose the ephemeral listen in Desktop history without
    // arming monitors, sending agent prompts, or starting a durable capture.
    const observers = new Map<string, string>();
    for (const binding of this.bindings) {
      const event = await page.evaluate(
        ({ name, listenerId, deviceId }) =>
          window.desktop.events.create({
            kind: "track.pattern_changed",
            classification: "discrete",
            enabled: true,
            name: `Observe ${name}`,
            target: {
              track: { name, occurrence: 0 },
              listenerId,
              deviceReference: deviceId,
            },
          }),
        binding,
      );
      observers.set(event.id, binding.trackId);
    }
    for (;;) {
      ctx.signal.throwIfAborted();
      const states = await page.evaluate(
        async () => (await window.desktop.events.list()).events,
      );
      if (
        [...observers].every(([id, ref]) =>
          states.some(
            (s) =>
              s.definition.id === id &&
              s.resolution.status === "resolved" &&
              s.resolution.trackReference === ref &&
              !s.listeners.length,
          ),
        )
      )
        return;
      assert(
        Date.now() < ctx.deadlineAt,
        "Desktop pattern observers did not resolve",
      );
      await delay(100, undefined, { signal: ctx.signal });
    }
  }

  async checkPlacement(page: Page, ctx: DriverContext) {
    const snapshot = await page.evaluate(() =>
      window.desktop.ableton.requestSnapshot(),
    );
    const deadline = Math.min(ctx.deadlineAt, Date.now() + 15000);
    let monitors = await page.evaluate(() => window.desktop.monitors.refresh());
    while (
      !this.bindings.length &&
      monitors.listeners.filter((m) => m.ready && m.connected).length < 3 &&
      Date.now() < deadline
    ) {
      await delay(500, undefined, { signal: ctx.signal });
      monitors = await page.evaluate(() => window.desktop.monitors.refresh());
    }
    const bindings = names.map((name, index) => {
      const track = this.baseline.tracks.find(
        (t) => t.name === name && t.index === index,
      )!;
      const device = snapshot.devices?.find(
        (d) => d.trackId === track.id && d.index === track.devices.length,
      );
      assert(
        device?.enabled &&
          device.className === "MxDeviceAudioEffect" &&
          installedListener.test(device.name),
        `Missing appended listener on ${name}`,
      );
      const ready = monitors.listeners.filter(
        (m) => m.trackReference === track.id && m.ready && m.connected,
      );
      assert.equal(ready.length, 1, `Expected one ready ${name} binding`);
      return {
        index,
        name,
        trackId: track.id,
        deviceId: device.id,
        listenerId: ready[0]!.listenerId,
      };
    });
    assert.equal(new Set(bindings.map((b) => b.listenerId)).size, 3);
    assert.equal(new Set(bindings.map((b) => b.deviceId)).size, 3);
    if (this.bindings.length) assert.deepEqual(bindings, this.bindings);
    this.bindings = bindings;
    const ids = new Set(bindings.map((b) => b.deviceId));
    const originalOnly = {
      ...snapshot,
      devices: snapshot.devices!.filter((d) => !ids.has(d.id)),
      tracks: snapshot.tracks.map((t) => ({
        ...t,
        devices: t.devices.filter((d) => !ids.has(d.id)),
      })),
    };
    assert.equal(
      sessionStructureFingerprint(originalOnly),
      sessionStructureFingerprint(this.baseline),
      "A clip, routing, mixer setting or unrelated device changed",
    );
  }

  normalizeApproval(args: Record<string, unknown>) {
    const identity = (index: number) => {
      const track = this.baseline.tracks.find(
        (t) => t.index === index && t.name === names[index],
      )!;
      return {
        kind: "regular",
        index,
        expectedReference: track.id,
        expectedName: track.name,
      };
    };
    if (args.action === "add-listener") {
      assert(
        names.some((_, i) => {
          const track = args.track as ReturnType<typeof identity> | undefined;
          return (
            track?.index === i &&
            track.expectedReference === identity(i).expectedReference
          );
        }),
      );
      return args;
    }
    if (
      args.action !== "play-scene-and-listen" &&
      args.action !== "play-arrangement-and-listen"
    )
      return args;
    assert.equal(this.bindings.length, 3);
    const { listenerIds, sources, maximumDurationMs, ...rest } = args;
    assert(maximumDurationMs === undefined || maximumDurationMs === 900_000);
    assert(listenerIds !== undefined || sources !== undefined);
    if (listenerIds !== undefined) {
      assert.deepEqual(
        sortedIds(listenerIds),
        this.bindings.map((b) => b.listenerId).sort(),
      );
    }
    if (sources !== undefined) {
      assert(Array.isArray(sources) && sources.length === 3);
      const indexes = sources.map((source: unknown) => {
        assert(source && typeof source === "object" && "track" in source);
        const { track, ...rest } = source;
        const listenerDeviceReference =
          "listenerDeviceReference" in rest
            ? rest.listenerDeviceReference
            : undefined;
        assert.deepEqual(
          rest,
          listenerDeviceReference === undefined
            ? {}
            : { listenerDeviceReference },
        );
        assert(
          track &&
            typeof track === "object" &&
            "index" in track &&
            typeof track.index === "number",
        );
        assert.deepEqual(track, identity(track.index));
        if (listenerDeviceReference !== undefined)
          assert.equal(
            listenerDeviceReference,
            this.bindings[track.index]!.deviceId,
          );
        return track.index;
      });
      assert.deepEqual(indexes.sort(), [0, 1, 2]);
    }
    if (args.action === "play-scene-and-listen") {
      const scene = this.world.scene;
      assert.deepEqual(args.scene, {
        index: 0,
        expectedReference: scene.reference,
        expectedName: scene.name,
      });
    }
    return { ...rest, sources: names.map((_, i) => ({ track: identity(i) })) };
  }

  async verifyCapture(
    page: Page,
    ctx: DriverContext,
    job: DesktopListeningJob,
    mode: "scene" | "arrangement",
    restored: boolean,
  ) {
    assert.equal(job.stage, "completed");
    assert.equal(new Set(job.contextIds).size, 3);
    assert.equal(job.contextIds.length, 3);
    const sessionId = job.sessionId;
    const list = (query: { passId?: string; subjectId?: string }) =>
      page.evaluate((q) => window.desktop.entityContext.list(q), {
        sessionId,
        ...query,
      });
    const pass = await list({ passId: job.passId });
    assert.deepEqual(
      pass.entries.map((e) => e.contextId).sort(),
      [...job.contextIds].sort(),
    );
    const signals = new Map<string, Signal>();
    const proofs: string[] = [];
    for (const contextId of job.contextIds) {
      const record = await page.evaluate(
        (q) => window.desktop.entityContext.getMetricCapture(q),
        { sessionId, contextId },
      );
      assert(
        record &&
          record.status === "completed" &&
          record.metadata.pass.complete,
      );
      const { metadata } = record;
      const descriptor = expandArrangementDescriptor(record.descriptor);
      const { source, ownership, geometry } = descriptor;
      assert.equal(ownership.passId, job.passId);
      const b = this.bindings.find(
        (b) => b.listenerId === ownership.listenerId,
      );
      assert(
        b && !signals.has(b.name) && metadata.producer.deviceId === b.deviceId,
      );
      assert(
        source.view === mode && source.target.expectedReference === b.trackId,
      );
      assert.equal(metadata.subject.trackId, b.trackId);
      assert.equal(metadata.pass.id, job.passId);
      assert.equal(
        metadata.pass.actualMode,
        mode === "scene" ? "session" : "arrangement",
      );
      assert.deepEqual(metadata.pass.actualRange, {
        startBeat: 0,
        endBeat: 16,
      });
      assert.deepEqual(
        [...metadata.pass.listenerIds].sort(),
        this.bindings.map((b) => b.listenerId).sort(),
      );
      assert.equal(
        metadata.subject.kind,
        mode === "scene" ? "track" : "arrangement-range",
      );
      assert.equal(geometry.startBeat, 0);
      assert.equal(geometry.endBeat, 16);
      assert.equal(geometry.tempoBpm, 120);
      const clips = (metadata.contributors ?? []).filter(
        (s) => s.kind === "clip",
      );
      const expectedClips = (
        mode === "scene"
          ? this.baseline.sessionClips
          : this.baseline.arrangementClips
      )!.filter((c) => c.trackId === b.trackId);
      assert.equal(clips.length, expectedClips.length);
      if (source.view === "scene") {
        assert.deepEqual(
          metadata.pass.scene?.clips.map((c) => c.expectedClipReference).sort(),
          this.baseline.sessionClips!.map((c) => c.id).sort(),
        );
        assert.equal(
          source.scene.expectedReference,
          this.world.scene.reference,
        );
        assert.equal(
          source.clip?.expectedClipReference ?? null,
          expectedClips[0]?.id ?? null,
        );
      }
      for (const clip of expectedClips) {
        const subject: typeof metadata.subject | undefined = clips.find(
          (s) =>
            s.trackId === b.trackId &&
            s.binding.previousRuntimeBindings.includes(clip.id),
        );
        assert(subject, `Missing ${b.name} contributing clip`);
        assert.deepEqual(
          (await list({ subjectId: subject.id })).entries.map((e) => [
            e.contextId,
            e.subjectId,
          ]),
          [[contextId, subject.id]],
        );
      }
      assert.deepEqual(
        (await list({ subjectId: metadata.subject.id })).entries.map(
          (e) => e.contextId,
        ),
        [contextId],
      );
      const signal: Signal = {
        rms: [],
        attacks: [],
        centroidEnergy: 0,
        centroidMoment: 0,
      };
      const result = await verifyPersistedMetricStream({
        contextId,
        descriptor,
        manifest: record.manifest,
        persistedState: record.state,
        chunks: readArrangementMetricChunks(
          (q) =>
            page.evaluate(
              (q) => window.desktop.entityContext.listMetricChunks(q),
              q,
            ),
          {
            sessionId,
            captureId: contextId,
            signal: ctx.signal,
            deadlineAt: ctx.deadlineAt,
          },
        ),
        operationId: job.trace.causationId,
        expectedTraceId: job.trace.traceId,
        expectedCorrelationId: job.trace.correlationId,
        expectedCausationId: job.trace.causationId,
        playbackPlaying: mode === "arrangement",
        sourceReleaseConfirmed:
          job.cleanupPolicy ===
            (mode === "scene" ? "stop-owned" : "leave-running") &&
          (await page.evaluate(() => window.desktop.ableton.requestSnapshot()))
            .transport?.isPlaying ===
            (mode === "arrangement"),
        afterOwnedRestart: restored,
        signal: ctx.signal,
        onChunk: async (raw) => {
          const c = metricRecordChunkSchema.parse(raw);
          if (c.metric === "level")
            for (const r of c.records) signal.rms[r.index] = Math.max(...r.rms);
          if (c.metric === "attacks")
            for (const r of c.records)
              for (const e of r.events)
                signal.attacks.push(
                  (e.sample - geometry.startSample) / (geometry.sampleRate / 2),
                );
          if (c.metric === "spectral-centroid")
            for (const r of c.records) {
              signal.centroidEnergy += r.spectralEnergy;
              signal.centroidMoment += (r.centroidHz ?? 0) * r.spectralEnergy;
            }
        },
      });
      assert.equal(result.proof.chunkCount, record.chunkCount);
      proofs.push(result.proof.recordsSha256);
      signals.set(b.name, signal);
      if (!restored) {
        this.observationFacts["group.passId"] = job.passId;
        this.observationFacts[`group.${b.name}.context`] = contextId;
        this.observationFacts[`group.${b.name}.recordHash`] =
          result.proof.recordsSha256;
        this.observationFacts[`group.${b.name}.clipIds`] = expectedClips
          .map((c) => c.id)
          .join(",");
        this.observationFacts[`group.${b.name}.attacks`] =
          signal.attacks.length;
        this.observationFacts[`group.${b.name}.centroidHz`] =
          signal.centroidMoment / signal.centroidEnergy;
      }
    }
    verifyDrumSignals(signals);
    if (restored) assert.deepEqual(proofs, this.capture!.proofs);
    else this.capture = { job, mode, proofs };
    return proofs.length;
  }
}

interface Signal {
  rms: number[];
  attacks: number[];
  centroidMoment: number;
  centroidEnergy: number;
}
export function verifyDrumSignals(signals: Map<string, Signal>) {
  const [bus, snare, hat] = names.map((n) => signals.get(n)!);
  assert(bus && snare && hat);
  const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  const energy = (s: Signal, backbeat: boolean) =>
    mean(s.rms.filter((_, i) => i % 2 === 0 && (i % 8 === 4) === backbeat));
  for (const s of [bus, snare, hat]) {
    assert.equal(s.rms.length, 64);
    assert(s.centroidEnergy > 0 && s.attacks.length > 0);
  }
  assert(
    energy(snare, true) > energy(snare, false) * 2,
    "DRUM-A lacks isolated backbeats",
  );
  assert(
    energy(hat, false) > mean(hat.rms.filter((_, i) => i % 2 === 1)),
    "DRUM-B lacks repeated eighth notes",
  );
  assert(
    energy(bus, true) > energy(bus, false) && energy(bus, false) > 0,
    "BUS lacks subdivisions and backbeat accents",
  );
  const hitCount = (s: Signal, positions: number[]) =>
    positions.filter((p) =>
      s.attacks.some((t) => t >= p - 0.05 && t <= p + 0.25),
    ).length;
  const backbeats = Array.from({ length: 8 }, (_, i) => 1 + 2 * i);
  const offbeats = Array.from({ length: 16 }, (_, i) => i + 0.5);
  // The installed 808 hat produces 16/16 offbeats and the isolated snare 8/8
  // backbeats in the 100 ms detector. Allow missed crossings after rack processing.
  assert(
    hitCount(snare, backbeats) >= 6 && hitCount(snare, offbeats) <= 2,
    "Wrong snare attack pattern",
  );
  for (const s of [hat, bus])
    assert(hitCount(s, offbeats) >= 10, "Missing eighth-note attacks");
  assert(
    hat.centroidMoment / hat.centroidEnergy >
      snare.centroidMoment / snare.centroidEnergy,
    "Hat should be brighter than the isolated snare",
  );
  assert.notDeepEqual(bus.rms, hat.rms);
  assert.notDeepEqual(bus.rms, snare.rms);
}

export function checkGroupAnswer(text: string) {
  const sections = (name: string) =>
    Array.from(
      text.matchAll(
        new RegExp(
          `\\b${name}\\b([\\s\\S]*?)(?=\\bDRUM-[AB]\\b|\\bBUS\\b|$)`,
          "gi",
        ),
      ),
      (m) => m[1],
    ).join(" ");
  assert(
    /\bsnare|backbeat|\bclap/i.test(sections("DRUM-A")),
    "Answer did not attribute the backbeat",
  );
  assert(
    /hi.?hat|hats?|eighth|8th/i.test(sections("DRUM-B")),
    "Answer did not identify the hat subdivisions",
  );
  assert(
    /both|combin|together|mix|layer|\bsum of (?:the two|a and b|b and a)\b|(?:snare|backbeat|clap).*hat|hat.*(?:snare|backbeat|clap)/is.test(
      sections("BUS"),
    ),
    "Answer did not describe the combined BUS",
  );
}

export function verifyGroupMonitoring(
  events: TelemetryEventPage["items"],
  bindings: Binding[],
  patternEvents: DesktopLiveEventState[],
) {
  const only = (name: string) =>
    events.filter((e) => e.name === `listening.monitoring.${name}`);
  const armed = only("armed"),
    ended = only("pass-ended");
  assert.equal(armed.length, 1);
  assert.equal(ended.length, 1);
  const a = armed[0]!.attributes,
    e = ended[0]!.attributes;
  assert.deepEqual(
    sortedIds(a.listenerIds),
    bindings.map((b) => b.listenerId).sort(),
  );
  assert.equal(a.passId, e.passId);
  assert(e.launched && e.passBars === 4 && e.barsSealed === 4 && !e.replan);
  const patterns = new Map<string, PatternListen>();
  const endBars = bindings.map((b) => {
    const episodes = only("episode").filter(
      ({ attributes }) =>
        attributes.trackReference === b.trackId &&
        attributes.listenerId === b.listenerId,
    );
    const established = episodes.filter(
      ({ attributes }) =>
        (attributes.episode as { kind?: string } | undefined)?.kind ===
        "pattern-established",
    );
    assert.equal(
      established.length,
      1,
      `Expected one settled pattern on ${b.name}`,
    );
    const heard = patternEvents
      .flatMap((s) => s.history)
      .filter(
        (o) =>
          o.kind === "track.pattern_changed" &&
          o.target.trackReference === b.trackId &&
          o.sequence === established[0]!.attributes.sequence,
      );
    assert.equal(
      heard.length,
      1,
      `Missing Desktop pattern occurrence for ${b.name}`,
    );
    const occurrence = heard[0]!;
    assert(
      occurrence.kind === "track.pattern_changed" &&
        occurrence.current.episode === "pattern-established" &&
        occurrence.current.listen,
    );
    patterns.set(b.name, occurrence.current.listen);
    const closed = episodes.filter(({ attributes }) => {
      const episode = attributes.episode as
        { kind?: string; reason?: string; bar?: number } | undefined;
      return (
        episode?.kind === "closed" &&
        episode.reason === "completed" &&
        typeof episode.bar === "number"
      );
    });
    assert.equal(
      closed.length,
      1,
      `Missing bounded monitor evidence for ${b.name}`,
    );
    return (closed[0]!.attributes.episode as { bar: number }).bar;
  });
  assert.equal(
    new Set(endBars).size,
    1,
    "Monitors did not complete in the same bar",
  );
  return {
    ...verifyMonitorPatterns(patterns),
    "group.monitorPassId": String(a.passId),
    "group.barsSealed": Number(e.barsSealed),
    "group.finalBar": endBars[0]!,
    "group.runnerStarts": 1,
  };
}

export function verifyMonitorPatterns(
  patterns: ReadonlyMap<string, PatternListen>,
) {
  const facts: Record<string, number> = {};
  const measure = (name: string) => {
    const listen = patterns.get(name),
      grid = listen?.grid;
    assert(
      listen?.periodBars === 1 &&
        listen.endBeat - listen.startBeat === 4 &&
        grid?.binCount === 16 &&
        grid.stepBeats === 0.25 &&
        grid.firstBinBeats === 0.25,
    );
    assert.deepEqual(grid.attackCoverage, [[0, 16]]);
    const attacks = grid.attacks.map(([bin]) => Math.floor(bin / 2));
    const count = grid.attacks.reduce((n, [, hits]) => n + hits, 0);
    // Grouped capture XkCMsp measured 8/32/32 attacks across four bars:
    // two backbeats on A, all eight subdivisions on B and on their group.
    if (name === "DRUM-A") {
      assert.deepEqual(
        attacks,
        [2, 6],
        "DRUM-A monitor lacks the isolated backbeat",
      );
      assert.equal(count, 2);
    } else {
      assert(
        new Set(attacks).size >= 7 && count >= 7 && count <= 9,
        `${name} monitor lacks eighth notes`,
      );
    }
    let accent = 0,
      other = 0,
      energy = 0,
      moment = 0;
    assert(grid.rmsAmplitude.length === 16 && grid.centroidHz.length === 16);
    for (let i = 0; i < 16; i++) {
      const rms = grid.rmsAmplitude[i],
        hz = grid.centroidHz[i];
      assert(rms != null);
      if (Math.floor(i / 2) % 4 === 2) accent += rms;
      else other += rms;
      if (hz != null) {
        energy += rms * rms;
        moment += hz * rms * rms;
      }
    }
    assert(energy > 0);
    facts[`group.${name}.monitorAttacks`] = count;
    facts[`group.${name}.monitorCentroidHz`] = moment / energy;
    return { centroid: moment / energy, accent, other };
  };
  const a = measure("DRUM-A"),
    b = measure("DRUM-B"),
    bus = measure("BUS");
  assert(
    b.other > 0 && bus.other > 0 && bus.accent / bus.other > b.accent / b.other,
    "BUS monitor lacks the added snare accent",
  );
  assert(
    a.centroid < bus.centroid && bus.centroid < b.centroid,
    "Expected BUS monitor brightness between snare and hat",
  );
  return facts;
}

export async function startOwnedGroupPlayback(
  pid: number,
  signal: AbortSignal,
) {
  // Simulate the musician pressing Play, not another agent tool or bridge client.
  await promisify(execFile)(
    "/usr/bin/osascript",
    [
      "-e",
      `on run argv
    set ownedPID to (item 1 of argv) as integer
    tell application "System Events"
      tell (first application process whose unix id is ownedPID)
        if not (exists window 1) then error "Missing owned Live window"
        if exists sheet 1 of window 1 then error "Unexpected Live dialog"
        set frontmost to true
        if not frontmost then error "Owned Live not foreground"
        key code 49
      end tell
    end tell
  end run`,
      String(pid),
    ],
    { signal, timeout: 10000 },
  );
}
