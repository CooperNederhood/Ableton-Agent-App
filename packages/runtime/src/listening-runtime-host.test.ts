import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSyntheticAnalyzerReadiness,
  withSyntheticAnalyzerTimelines,
} from "@ableton-agent/protocol/testing";
import type {
  ListeningExecutionContext,
  ListeningJob,
} from "@ableton-agent/application";
import { createInMemorySessionContextStore } from "@ableton-agent/project-state";
import {
  inspectListeningContextParamsSchema,
  metricRecordStreamContextReferenceSchema,
  type InspectListeningContextParams,
  type InspectListeningContextResult,
} from "@ableton-agent/protocol";
import {
  listenerRegistrationMetricSchema,
  type ListenerDescriptor,
  type ListenerService,
} from "@ableton-agent/signal-routing";
import { createSyntheticMetricWireFixture } from "@ableton-agent/signal-routing/testing";
import type { ListeningRuntimeDependencies } from "./composition.js";
import {
  createListeningRuntimeHost,
  type ConcreteListeningRuntimeHost,
} from "./listening-runtime-host.js";
import {
  createSyntheticMetricListenerPeer,
  withSyntheticMetricStreamRegistration,
} from "./metric-listening-test-support.js";

const uuid = (index: number) =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const owner = { sessionId: "session", agentId: "agent", liveSetId: "set" };
const context: ListeningExecutionContext = {
  sessionId: owner.sessionId,
  agentId: owner.agentId,
  trace: { traceId: uuid(1), correlationId: "listen", causationId: "caller" },
  actorKind: "agent",
};
const hosts: ConcreteListeningRuntimeHost[] = [];
const stores: Awaited<ReturnType<typeof createInMemorySessionContextStore>>[] =
  [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

function inspection(
  input: InspectListeningContextParams,
): InspectListeningContextResult {
  inspectListeningContextParamsSchema.parse(input);
  return {
    schemaVersion: 1,
    bindingScope: "live-connection",
    ...(input.bindingQueryId ? { bindingQueryId: input.bindingQueryId } : {}),
    projectRevision: 1,
    transport: {
      playing: false,
      currentBeat: 0,
      tempo: 120,
      timeSignature: { numerator: 4, denominator: 4 },
      recording: {
        recordMode: false,
        sessionRecord: false,
        arrangementOverdub: false,
        sessionAutomationRecord: false,
      },
      safeToStart: true,
    },
    listeners: input.listeners.map((selector) => {
      if (!("canonicalPath" in selector))
        throw new Error("Expected canonical selector");
      return {
        binding: {
          track: {
            kind: "regular",
            index: 0,
            expectedReference: uuid(10),
            expectedName: "Track",
          },
          deviceIndex: 0,
          expectedDeviceReference: uuid(20),
          expectedDeviceName: "Synthetic listener",
          expectedClassName: "MxDeviceAudioEffect",
        },
        canonicalPath: selector.canonicalPath,
        pathAttestation: {
          schemaVersion: 1,
          source: "remote-script-lom",
          canonicalDevicePath: selector.canonicalPath,
          canonicalTrackPath: "live_set tracks 0",
          trackReference: uuid(10),
          deviceReference: uuid(20),
          placement: { kind: "track-device", deviceIndex: 0 },
        },
        verified: true,
        enabled: true,
        sessionOverride: false,
        clips: [],
        clipsTruncated: false,
        trackEvidence: [],
        upstreamDevices: [],
        dependenciesTruncated: false,
        fingerprint: {
          algorithm: "sha256",
          scope: "available-live-fields/v1",
          digest: "a".repeat(64),
          completeness: "unknown",
          unknownReasons: ["routing-unmeasured"],
        },
        attribution: "nonexclusive",
        unknownReasons: ["routing-unmeasured"],
      };
    }),
  };
}

async function fixture(
  partial = false,
  enabled = true,
  completeOnStart = true,
  provideMelBands = true,
  analyzers = false,
) {
  const data = createSyntheticMetricWireFixture("arrangement", partial);
  if (analyzers) {
    data.observation = withSyntheticAnalyzerTimelines(data.observation);
    data.ready.analyzerProducerAbi = 3;
    data.proof.armed.analyzerProducerAbi = 3;
  }
  const log: string[] = [];
  const jobs: ListeningJob[] = [];
  const telemetryEnqueue =
    vi.fn<NonNullable<ListeningRuntimeDependencies["telemetry"]>["enqueue"]>();
  const listener: ListenerDescriptor = {
    connectionId: data.wire.connectionId,
    producer: {
      producerId: "listener-0",
      instanceId: "synthetic-instance",
      signalKind: "audio",
      schemaVersion: "metric-audio-observation/v1",
      displayName: "Synthetic listener; not physical DSP evidence",
      track: { id: "500" },
      device: { id: "600" },
    },
    binding: { trackId: "500", deviceId: "600" },
    registration: withSyntheticMetricStreamRegistration(
      listenerRegistrationMetricSchema.parse({
        ...data.registration,
        ...(analyzers
          ? {
              capabilities: [
                ...data.registration.capabilities,
                "audio-listener/analyzer-timelines-v1",
              ],
              analyzerReadiness: createSyntheticAnalyzerReadiness(),
            }
          : {}),
        nativeStatus: {
          ...data.registration.nativeStatus,
          readiness: "BLOCKED",
          reason: "fresh_per_pass_native_validation_required",
          executedGen: null,
        },
      }),
    ),
    phase: "idle",
  };
  const peer = createSyntheticMetricListenerPeer(
    listener,
    data,
    (action) => log.push(`metric:${action}`),
    { provideMelBands },
  );
  const requestListenerControl = vi.fn(
    peer.service.requestListenerControl.bind(peer.service),
  );
  const service = { ...peer.service, requestListenerControl };
  const repository = await createInMemorySessionContextStore(owner);
  stores.push(repository);
  const reservePass = vi.spyOn(repository, "reservePass");
  const releaseReservation = vi.spyOn(repository, "releaseReservation");
  const finalizeMetricCaptures = vi.spyOn(repository, "finalizeMetricCaptures");
  const inspectListeningContext = vi.fn(
    async (input: InspectListeningContextParams) => inspection(input),
  );
  const inspectSession = vi.fn(async () => ({
    tempo: 120,
    timeSignature: { numerator: 4, denominator: 4 },
    isPlaying: false,
    trackCount: 1,
    tracks: [
      {
        index: 0,
        reference: uuid(10),
        name: "Track",
        kind: "audio" as const,
        color: null,
        isMuted: false,
        isSoloed: false,
        isArmed: false,
        volume: 0.8,
        pan: 0,
      },
    ],
    clips: [
      {
        reference: uuid(30),
        trackReference: uuid(10),
        trackIndex: 0,
        sceneIndex: 0,
        name: "Clip",
        kind: "audio" as const,
        length: 8,
        noteCount: null,
      },
    ],
  }));
  const inspectArrangement = vi.fn(async () => ({
    offset: 0,
    limit: 512,
    total: 1,
    clips: [
      {
        reference: uuid(30),
        trackReference: uuid(10),
        trackIndex: 0,
        name: "Clip",
        kind: "audio" as const,
        startTime: 4,
        endTime: 12,
        length: 8,
        noteCount: null,
      },
    ],
  }));
  const positionListeningPlayback = vi.fn<
    NonNullable<
      ListeningRuntimeDependencies["ableton"]["positionListeningPlayback"]
    >
  >(async (input) => {
    log.push("position");
    return {
      schemaVersion: 1,
      mode: "arrangement",
      requestedStartBeat: input.range.startBeat,
      sourceOnset: "unverified",
      insertMarkerBeat: input.range.startBeat,
      currentBeat: input.range.startBeat,
      playing: false,
      changed: { insertMarker: false, currentPosition: false },
      cleanupPolicy: "leave-running",
    };
  });
  const startListeningPlayback = vi.fn<
    NonNullable<
      ListeningRuntimeDependencies["ableton"]["startListeningPlayback"]
    >
  >(async () => {
    log.push("start");
    peer.launch();
    if (completeOnStart) peer.complete();
    return {
      schemaVersion: 1,
      mode: "arrangement",
      cleanupPolicy: "leave-running",
      startedAtBeat: data.config.geometry.startBeat,
      sourceOnset: "unverified",
    };
  });
  const dependencies = {
    ableton: {
      getLiveIdentity: vi.fn(async () => ({
        liveSetId: owner.liveSetId,
        liveSetName: "Synthetic Set",
        saved: true,
        diagnostics: [],
      })),
      inspectListeningContext,
      inspectSession,
      inspectArrangement,
      positionListeningPlayback,
      startListeningPlayback,
    },
    signals: { listeners: service, listenerTransport: service },
    events: { publish: vi.fn(), subscribe: vi.fn(() => () => {}) },
    telemetry: { enqueue: telemetryEnqueue },
  } as unknown as ListeningRuntimeDependencies;
  const host = createListeningRuntimeHost(dependencies, {
    independentMetricListeners: enabled,
    decisionProvider: {
      decide: async () => ({ choice: "beat", probabilities: { beat: 1 } }),
    },
    resolveOwner: async () => owner,
    resolveRepository: async () => repository,
    resolveTimingPolicy: () => data.config.timingPolicy,
    onChange: (job) => jobs.push(job),
  });
  hosts.push(host);
  const request = {
    action: "play-arrangement-and-listen" as const,
    listenerIds: [listener.producer.producerId],
    startBeat: data.config.geometry.startBeat,
    endBeat: data.config.geometry.endBeat,
    maximumDurationMs: 5_000,
  };
  const begin = async (signal?: AbortSignal) => {
    const result = await host.executeListeningOperation(request, {
      ...context,
      ...(signal ? { signal } : {}),
    });
    if (!("job" in result)) throw new Error("Expected owned listening job");
    return result.job.passId;
  };
  return {
    data,
    listener,
    log,
    jobs,
    telemetryEnqueue,
    peer,
    repository,
    host,
    dependencies,
    reservePass,
    releaseReservation,
    finalizeMetricCaptures,
    requestListenerControl,
    positionListeningPlayback,
    startListeningPlayback,
    inspectSession,
    inspectArrangement,
    begin,
    run: async () => host.waitForListeningPass(await begin(), context),
  };
}

describe("production v5 Arrangement listening host with synthetic native peer", () => {
  it("arms Monitoring with the same analyzer inputs as an explicit listen", async () => {
    const f = await fixture();
    await f.host.monitors!.registry.arm(
      { listenerIds: ["listener-0"], maxBars: 2 },
      context,
    );
    const prepare = f.requestListenerControl.mock.calls.find(
      ([, control]) => control.action === "prepare",
    );
    expect(prepare?.[1]).toMatchObject({
      config: {
        requestedMetrics: [
          "level",
          "spectral-centroid",
          "attacks",
          "mel-bands",
          "pitch",
          "spectral-shape",
        ],
      },
    });
  });

  const sourceTrack = {
    kind: "regular" as const,
    index: 0,
    expectedReference: uuid(10),
    expectedName: "Track",
  };
  const sourceRequest = {
    action: "play-arrangement-and-listen" as const,
    sources: [{ track: sourceTrack }],
    maximumDurationMs: 5000,
  };

  it.each([
    "complete",
    "queued-after-transport",
    "source-interrupted",
  ] as const)(
    "arms three scene taps before one launch and publishes only after verified release: %s",
    async (scenario) => {
      const f = await fixture();
      const scene = { index: 0, expectedReference: uuid(90), expectedName: "" };
      const tracks = ["DRUM-A", "DRUM-B", "BUS"].map((expectedName, index) => ({
        ...sourceTrack,
        index,
        expectedName,
        expectedReference: uuid(10 + index),
      }));
      const clips = tracks.slice(0, 2).map((track, index) => ({
        view: "session" as const,
        track,
        sceneIndex: 0,
        expectedClipName: "",
        expectedClipReference: uuid(40 + index),
      }));
      const log: string[] = [];
      const peers = tracks.map((track, index) => {
        const data = createSyntheticMetricWireFixture("session", false, {
          tempoBpm: 120,
          startBeat: 0,
          endBeat: 16,
          launchBeat: 8,
        });
        const trackId = String(500 + index),
          deviceId = String(600 + index);
        return createSyntheticMetricListenerPeer(
          {
            ...f.listener,
            connectionId: uuid(50 + index),
            producer: {
              ...f.listener.producer,
              producerId: `l${index}`,
              instanceId: `instance-${index}`,
              track: { id: trackId },
              device: { id: deviceId },
            },
            binding: { trackId, deviceId },
            registration: listenerRegistrationMetricSchema.parse({
              ...f.listener.registration,
              connectionEpoch: uuid(60 + index),
              trackCanonicalPath: `live_set tracks ${track.index}`,
              deviceCanonicalPath: `live_set tracks ${track.index} devices 0`,
            }),
          },
          data,
          (action) => log.push(`${action}:${index}`),
        );
      });
      const service: ListenerService = {
        inspectListeners: () =>
          peers.flatMap((p) => p.service.inspectListeners()),
        onListenerResult: (cb) => {
          const off = peers.map((p) => p.service.onListenerResult(cb));
          return () => off.forEach((fn) => fn());
        },
        requestListenerControl: (id, control) =>
          peers
            .find((p) => p.service.inspectListeners()[0]!.connectionId === id)!
            .service.requestListenerControl(id, control),
      };
      const stop = vi.fn(async () => ({
        schemaVersion: 1 as const,
        ownership: "owned" as const,
        stopped: true,
        covered: scenario !== "source-interrupted",
      }));
      const host = createListeningRuntimeHost(
        {
          ...f.dependencies,
          signals: { ...f.dependencies.signals, listeners: service },
          ableton: {
            ...f.dependencies.ableton,
            inspectListeningContext: async (input) => {
              const snapshot = inspection(input);
              for (const item of snapshot.listeners) {
                const index = Number(item.canonicalPath.split(" ")[2]);
                item.binding.track = tracks[index]!;
                item.binding.expectedDeviceReference = uuid(20 + index);
                Object.assign(item.pathAttestation!, {
                  canonicalTrackPath: `live_set tracks ${index}`,
                  trackReference: uuid(10 + index),
                  deviceReference: uuid(20 + index),
                });
              }
              return {
                ...snapshot,
                ...(input.scene ? { scene: { target: scene, clips } } : {}),
              };
            },
            stopListeningPlayback: stop,
            startListeningPlayback: async (input) => {
              if (input.mode !== "scene") throw new Error("not scene");
              log.push("launch");
              peers.forEach((p) => p.launch());
              peers.forEach((p) => p.complete());
              return {
                schemaVersion: 1,
                mode: "scene",
                startedAtBeat: scenario === "queued-after-transport" ? 9 : 8,
                scene: input.scene,
                cleanupPolicy: "stop-owned",
                ownership: {
                  passId: input.passId,
                  generation: uuid(80),
                  ownerId: input.ownerId,
                  liveSetId: owner.liveSetId,
                },
              };
            },
          },
        },
        {
          independentMetricListeners: true,
          requestedMetrics: ["level"],
          resolveOwner: async () => owner,
          resolveRepository: async () => f.repository,
          resolveTimingPolicy: () => f.data.config.timingPolicy,
        },
      );
      hosts.push(host);
      const resolved = await host.resolveListeningOperation(
        {
          action: "play-scene-and-listen",
          scene,
          sources: tracks.map((track) => ({ track })),
          durationBeats: 16,
          maximumDurationMs: 30000,
        },
        context,
      );
      const started = await host.executeListeningOperation(resolved, context);
      if (!("job" in started)) throw new Error("no pass");
      const job = await host.waitForListeningPass(started.job.passId, context);
      expect(log).toEqual([
        "prepare:0",
        "prepare:1",
        "prepare:2",
        "arm:0",
        "arm:1",
        "arm:2",
        "launch",
      ]);
      expect(stop).toHaveBeenCalledOnce();
      expect(f.positionListeningPlayback).not.toHaveBeenCalled();
      if (scenario !== "complete") {
        expect(job.stage).not.toBe("completed");
        expect(job.contextIds).toEqual([]);
        expect(await f.repository.getPass(job.passId)).toBeUndefined();
        return;
      }
      expect(job, JSON.stringify(job)).toMatchObject({
        stage: "completed",
        cleanupPolicy: "stop-owned",
      });
      expect(job.contextIds).toHaveLength(3);
      for (const [i, id] of job.contextIds.entries()) {
        const record = await f.repository.getMetricCapture(id);
        expect(record?.descriptor.source).toMatchObject({
          view: "scene",
          target: tracks[i],
          scene,
          clip: clips[i] ?? null,
        });
      }
    },
  );

  it("shares a shadow agent between tool creation, Wiring edits and inspection", async () => {
    const { host, jobs } = await fixture();
    const decisions = host.monitors!.decisions!;
    const operation = await host.resolveListeningOperation(
      {
        action: "create-decision-agent",
        configuration: {
          name: "Accompaniment",
          track: {
            index: 1,
            expectedName: "Drums",
            expectedReference: uuid(11),
          },
          clips: [
            {
              sceneIndex: 0,
              expectedClipName: "Beat",
              expectedClipReference: uuid(12),
              role: "beat",
              description: "Two kicks",
            },
          ],
          model: "tev1:4b",
          wires: [
            {
              kind: "monitor",
              enabled: true,
              responseMode: "automatic",
              listenerId: "listener-0",
              sourceDeviceReference: uuid(20),
              sourceTrackReference: uuid(10),
              trigger: "bar",
              events: [],
              inputs: [
                {
                  feature: "attack-activity-grid/v1",
                  channel: "all",
                  format: "mean",
                },
              ],
              historyBars: 1,
            },
          ],
          policy: {
            minDwellBars: 1,
            emptyClip: "Leave space",
            instructions: "Follow the keys",
          },
        },
      },
      context,
    );
    const created = await host.executeListeningOperation(operation, context);
    const wired = decisions.list(owner.sessionId)[0]!;
    expect(created).toMatchObject({ agents: [wired.agent] });
    const config = wired.agent.configuration;
    const edited = await decisions.execute(
      {
        action: "update-decision-agent",
        agentId: wired.agent.agentId,
        expectedVersion: wired.agent.version,
        changes: {
          policy: { ...config.policy, instructions: "Leave more space" },
        },
      },
      owner,
      context,
    );
    expect(edited.agents[0]).toMatchObject({
      agentId: wired.agent.agentId,
      granted: false,
      configuration: {
        ...config,
        policy: { ...config.policy, instructions: "Leave more space" },
      },
    });
    expect(
      await host.executeListeningOperation(
        { action: "inspect-decision-agent", agentId: wired.agent.agentId },
        context,
      ),
    ).toMatchObject(edited);
    expect(jobs).toEqual([]);
  });

  it("uses the bound top-level device for both agent and Wiring placement without starting a pass", async () => {
    const f = await fixture();
    Object.assign(f.dependencies.ableton, {
      inspectDevices: async () => ({
        devices: [
          {
            reference: uuid(20),
            trackReference: uuid(10),
            index: 0,
            name: "Synthetic listener",
            className: "MxDeviceAudioEffect",
            enabled: true,
          },
        ],
        total: 1,
      }),
    });
    const agent = await f.host.executeListeningOperation(
      { action: "add-listener", track: sourceTrack },
      context,
    );
    expect(agent).toMatchObject({
      placement: "reused",
      deviceReference: uuid(20),
      listenerId: "listener-0",
      ready: true,
    });
    expect(
      await f.host.monitors!.add(sourceTrack.expectedReference, context),
    ).toEqual(agent);
    expect(f.jobs).toEqual([]);
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
    expect(f.requestListenerControl).not.toHaveBeenCalled();
  });

  it("resolves only selected Arrangement clips and records cancellable attributed range resolution", async () => {
    const f = await fixture();
    const first = (await f.inspectArrangement()).clips[0]!;
    f.inspectArrangement.mockResolvedValue({
      offset: 0,
      limit: 512,
      total: 3,
      clips: [
        first,
        {
          ...first,
          reference: uuid(31),
          startTime: 16,
          endTime: 20,
          length: 4,
        },
        {
          ...first,
          reference: uuid(32),
          trackReference: uuid(99),
          startTime: 0,
          endTime: 200,
          length: 200,
        },
      ],
    });
    expect(
      await f.host.resolveListeningOperation(sourceRequest, context),
    ).toMatchObject({
      listenerIds: ["listener-0"],
      startBeat: 4,
      endBeat: 20,
    });
    expect(f.requestListenerControl).not.toHaveBeenCalled();
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
    const events = f.telemetryEnqueue.mock.calls
      .map(([event]) => event)
      .filter((event) =>
        event.name.startsWith(
          "listening.runtime.arrangement-range-resolution.",
        ),
      );
    expect(events.map((event) => event.name.split(".").at(-1))).toEqual([
      "queued",
      "started",
      "progress",
      "completed",
    ]);
    expect(
      events.every(
        (event) =>
          event.trace?.traceId === context.trace.traceId &&
          event.sessionId === owner.sessionId,
      ),
    ).toBe(true);
  });

  it.each(["renamed", "reordered"])(
    "rejects %s source guards even with explicit bounds",
    async (change) => {
      const f = await fixture();
      await expect(
        f.host.resolveListeningOperation(
          {
            ...sourceRequest,
            sources: [
              {
                track: {
                  ...sourceTrack,
                  ...(change === "renamed"
                    ? { expectedName: "Other" }
                    : { index: 3 }),
                },
              },
            ],
            startBeat: 0,
            endBeat: 8,
          },
          context,
        ),
      ).rejects.toThrow();
      expect(f.startListeningPlayback).not.toHaveBeenCalled();
    },
  );

  it.each([
    "empty",
    "wrong-index",
    "duplicate",
    "bad-range",
    "wrong-offset",
    "changing-total",
  ])(
    "rejects %s Arrangement clip inventory rather than guessing bounds",
    async (fault) => {
      const f = await fixture();
      const clip = (await f.inspectArrangement()).clips[0]!;
      if (fault === "empty")
        f.inspectArrangement.mockResolvedValue({
          offset: 0,
          limit: 512,
          total: 0,
          clips: [],
        });
      if (fault === "wrong-index")
        f.inspectArrangement.mockResolvedValue({
          offset: 0,
          limit: 512,
          total: 1,
          clips: [{ ...clip, trackIndex: 9 }],
        });
      if (fault === "duplicate")
        f.inspectArrangement.mockResolvedValue({
          offset: 0,
          limit: 512,
          total: 2,
          clips: [clip, clip],
        });
      if (fault === "bad-range")
        f.inspectArrangement.mockResolvedValue({
          offset: 0,
          limit: 512,
          total: 1,
          clips: [{ ...clip, endTime: 2 }],
        });
      if (fault === "wrong-offset")
        f.inspectArrangement.mockResolvedValue({
          offset: 1,
          limit: 512,
          total: 1,
          clips: [clip],
        });
      if (fault === "changing-total")
        f.inspectArrangement
          .mockResolvedValueOnce({
            offset: 0,
            limit: 512,
            total: 2,
            clips: [clip],
          })
          .mockResolvedValueOnce({
            offset: 1,
            limit: 512,
            total: 3,
            clips: [{ ...clip, reference: uuid(31) }],
          });
      await expect(
        f.host.resolveListeningOperation(sourceRequest, context),
      ).rejects.toThrow();
      expect(f.startListeningPlayback).not.toHaveBeenCalled();
      expect(f.reservePass).not.toHaveBeenCalled();
    },
  );

  it("discovers and resolves two monitors on one track in requested device order", async () => {
    const f = await fixture();
    const sibling = { ...structuredClone(f.listener), connectionId: uuid(101) };
    sibling.producer.producerId = "listener-1";
    sibling.producer.instanceId = "instance-1";
    sibling.registration.connectionEpoch = uuid(201);
    sibling.registration.deviceCanonicalPath = "live_set tracks 0 devices 1";
    vi.spyOn(
      f.dependencies.signals.listeners!,
      "inspectListeners",
    ).mockReturnValue([f.listener, sibling]);
    f.dependencies.ableton.inspectListeningContext = async (input) => {
      const result = inspection(input);
      for (const item of result.listeners) {
        if (item.canonicalPath !== sibling.registration.deviceCanonicalPath)
          continue;
        item.binding.deviceIndex = 1;
        item.binding.expectedDeviceReference = uuid(21);
        Object.assign(item.pathAttestation!, {
          deviceReference: uuid(21),
          placement: { kind: "track-device", deviceIndex: 1 },
        });
      }
      return result;
    };
    expect((await f.host.monitors!.discover(context)).listeners).toMatchObject([
      {
        listenerId: "listener-0",
        trackReference: uuid(10),
        deviceReference: uuid(20),
      },
      {
        listenerId: "listener-1",
        trackReference: uuid(10),
        deviceReference: uuid(21),
      },
    ]);
    expect(
      await f.host.resolveListeningOperation(
        {
          action: "start-monitoring",
          sources: [21, 20].map((id) => ({
            track: sourceTrack,
            listenerDeviceReference: uuid(id),
          })),
          maxWindowBars: 8,
        },
        context,
      ),
    ).toMatchObject({ listenerIds: ["listener-1", "listener-0"] });
  });

  it("resolves a listener after eight unrelated devices without selecting an arbitrary one", async () => {
    const f = await fixture();
    const descriptors = Array.from({ length: 9 }, (_, index) => {
      const descriptor = {
        ...structuredClone(f.listener),
        connectionId: uuid(100 + index),
      };
      descriptor.producer.producerId = `listener-${index}`;
      descriptor.producer.instanceId = `instance-${index}`;
      descriptor.registration.connectionEpoch = uuid(200 + index);
      descriptor.registration.deviceCanonicalPath = `live_set tracks ${index} devices 0`;
      descriptor.registration.trackCanonicalPath = `live_set tracks ${index}`;
      return descriptor;
    });
    vi.spyOn(
      f.dependencies.signals.listeners!,
      "inspectListeners",
    ).mockReturnValue(descriptors);
    f.dependencies.ableton.inspectListeningContext = async (input) => {
      const result = inspection(input);
      const index = Number(result.listeners[0]!.canonicalPath.split(" ")[2]);
      const bound = result.listeners[0]!;
      bound.binding.track = {
        ...sourceTrack,
        index,
        expectedReference: uuid(10 + index),
      };
      bound.pathAttestation!.trackReference = uuid(10 + index);
      bound.pathAttestation!.canonicalTrackPath = `live_set tracks ${index}`;
      return result;
    };
    expect(
      await f.host.resolveListeningOperation(
        {
          ...sourceRequest,
          sources: [
            {
              track: { ...sourceTrack, index: 8, expectedReference: uuid(18) },
            },
          ],
          startBeat: 0,
          endBeat: 8,
        },
        context,
      ),
    ).toMatchObject({ listenerIds: ["listener-8"] });
    const snapshot = await f.inspectSession();
    f.inspectSession.mockResolvedValue({
      ...snapshot,
      trackCount: 2,
      tracks: [
        ...snapshot.tracks,
        { ...snapshot.tracks[0]!, index: 8, reference: uuid(18) },
      ],
    });
    const extent = (await f.inspectArrangement()).clips[0]!;
    expect(
      await f.host.resolveListeningOperation(
        {
          ...sourceRequest,
          sources: [
            { track: sourceTrack },
            {
              track: { ...sourceTrack, index: 8, expectedReference: uuid(18) },
            },
          ],
        },
        context,
      ),
    ).toMatchObject({
      listenerIds: ["listener-0", "listener-8"],
      startBeat: extent.startTime,
      endBeat: extent.endTime,
    });
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
  });

  it("pages actual Arrangement clip extents and never falls back to transport loops", async () => {
    const f = await fixture();
    const clip = (await f.inspectArrangement()).clips[0]!;
    f.inspectArrangement.mockClear();
    f.inspectArrangement
      .mockResolvedValueOnce({ offset: 0, limit: 512, total: 2, clips: [clip] })
      .mockResolvedValueOnce({
        offset: 1,
        limit: 512,
        total: 2,
        clips: [{ ...clip, reference: uuid(31), startTime: 24, endTime: 32 }],
      });
    expect(
      await f.host.resolveListeningOperation(sourceRequest, context),
    ).toMatchObject({
      startBeat: 4,
      endBeat: 32,
    });
    expect(f.inspectArrangement.mock.calls).toEqual([
      [{ offset: 0, limit: 512 }],
      [{ offset: 1, limit: 512 }],
    ]);
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
  });

  it("rejects incomplete bounded Arrangement inventories without returning partial extents", async () => {
    const f = await fixture();
    const clip = (await f.inspectArrangement()).clips[0]!;
    f.inspectArrangement.mockClear();
    f.inspectArrangement.mockResolvedValue({
      offset: 0,
      limit: 512,
      total: 4097,
      clips: [clip],
    });
    await expect(
      f.host.resolveListeningOperation(sourceRequest, context),
    ).rejects.toThrow("arrangement_inventory_limit");
    expect(f.inspectArrangement).toHaveBeenCalledTimes(1);
    expect(f.reservePass).not.toHaveBeenCalled();
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
  });

  it("cancels range inspection without resource allocation and discards late results", async () => {
    const f = await fixture();
    const page = await f.inspectArrangement();
    let release!: (value: typeof page) => void;
    let reached!: () => void;
    const atRange = new Promise<void>((resolve) => {
      reached = resolve;
    });
    f.inspectArrangement.mockImplementation(() => {
      reached();
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const controller = new AbortController();
    const pending = f.host.resolveListeningOperation(sourceRequest, {
      ...context,
      signal: controller.signal,
    });
    await atRange;
    controller.abort(new Error("token=range-private-secret"));
    await expect(pending).rejects.toThrow();
    release(page);
    await Promise.resolve();
    expect(f.reservePass).not.toHaveBeenCalled();
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
    const events = f.telemetryEnqueue.mock.calls
      .map(([event]) => event)
      .filter((event) =>
        event.name.startsWith(
          "listening.runtime.arrangement-range-resolution.",
        ),
      );
    expect(events.at(-1)?.name).toBe(
      "listening.runtime.arrangement-range-resolution.cancelled",
    );
    expect(events.some((event) => event.name.endsWith(".completed"))).toBe(
      false,
    );
    expect(JSON.stringify(events)).not.toContain("range-private-secret");
  });

  it("persists monitored Arrangement meter as canonical musical alignment", async () => {
    const f = await fixture();
    const result = await f.run();
    expect(result.stage).toBe("completed");
    expect(
      (await f.repository.getEntry(result.contextIds[0]!))?.musicalAlignment,
    ).toEqual({
      version: 1,
      coordinate: "transport-beats",
      meter: { numerator: 4, denominator: 4 },
      barOriginBeat: 0,
      tempoBpm: 120,
      tempoEvidence: "message-rate-monitored-constant",
      provenance: "capture-snapshot/v1",
    });
  });
  it("links each Arrangement clip only to its own span of the track observation", async () => {
    const f = await fixture();
    const { startBeat, endBeat } = f.data.config.geometry;
    const midpoint = (startBeat + endBeat) / 2;
    f.dependencies.ableton.inspectListeningContext = async (input) => {
      const snapshot = inspection(input);
      const listener = snapshot.listeners[0]!;
      listener.clips = [startBeat, midpoint].map((start, index) => ({
        target: {
          view: "arrangement",
          track: listener.binding.track,
          expectedClipReference: uuid(30 + index),
          expectedClipName: "Repeated pattern",
          expectedStartTime: start,
        },
        interval: {
          startBeat: start,
          endBeat: index === 0 ? midpoint : endBeat,
        },
        activity: "unknown",
        isAudioClip: false,
        isRecording: false,
        settings: [],
        fingerprint: listener.fingerprint,
      }));
      return snapshot;
    };
    const result = await f.run();
    expect(result.stage).toBe("completed");
    const { items } = await f.repository.listLinks({
      entryId: result.contextIds[0]!,
    });
    for (const [index, start] of [startBeat, midpoint].entries()) {
      expect(
        items.find((link) =>
          link.sourceFingerprint.previousRuntimeBindings.includes(
            uuid(30 + index),
          ),
        ),
      ).toMatchObject({
        relationship: "contributor",
        coverage: {
          startBeat: start,
          endBeat: index === 0 ? midpoint : endBeat,
        },
      });
    }
  });
  it("does not invent musical alignment for an unknown Arrangement meter", async () => {
    const f = await fixture();
    f.dependencies.ableton.inspectListeningContext = async (input) => {
      const snapshot = inspection(input);
      snapshot.transport.timeSignature = null;
      return snapshot;
    };
    const result = await f.run();
    expect(result.stage).toBe("completed");
    expect(
      (await f.repository.getEntry(result.contextIds[0]!))?.musicalAlignment,
    ).toBeUndefined();
  });
  it("rejects meter changes before native capture and releases owned resources", async () => {
    const f = await fixture();
    let reads = 0;
    f.dependencies.ableton.inspectListeningContext = async (input) => {
      const snapshot = inspection(input);
      if (++reads > 1)
        snapshot.transport.timeSignature = { numerator: 3, denominator: 4 };
      return snapshot;
    };
    expect((await f.run()).stage).toBe("failed");
    expect(f.finalizeMetricCaptures).not.toHaveBeenCalled();
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
    expect(f.peer.subscribers.size).toBe(0);
  });
  it("exposes the authenticated continuous capability without claiming fresh native readiness or starting playback", async () => {
    const f = await fixture(false, true, true, true, true);
    const continuous = structuredClone(f.listener);
    vi.spyOn(
      f.dependencies.signals.listeners!,
      "inspectListeners",
    ).mockReturnValue([continuous]);
    const result = await f.host.executeListeningOperation(
      { action: "inspect-listeners" },
      context,
    );
    expect(result).toMatchObject({
      listeners: [
        {
          capabilities: continuous.registration.capabilities,
          ready: false,
        },
      ],
    });
    expect(result).toHaveProperty(
      "listeners.0.limitations",
      expect.arrayContaining(["native_per_pass_validation_required"]),
    );
    expect(f.requestListenerControl).not.toHaveBeenCalled();
    expect(f.positionListeningPlayback).not.toHaveBeenCalled();
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
  });
  it("journals independently checked listener-owner release before publishing without stopping playback", async () => {
    const f = await fixture();
    const result = await f.run();
    expect(result.stage).toBe("completed");
    const events = f.telemetryEnqueue.mock.calls.map(([event]) => event);
    const released = events.find(
      (event) =>
        event.name === "listening.runtime.arrangement-source-cleanup.completed",
    );
    expect(released).toMatchObject({
      sessionId: owner.sessionId,
      activeAgentId: owner.agentId,
      correlationId: context.trace.correlationId,
      causationId: context.trace.causationId,
      trace: { traceId: context.trace.traceId },
      outcome: "success",
      attributes: {
        passId: result.passId,
        cleanupPolicy: "leave-running",
        sourceOwnership: "authenticated-listener-registry",
        listenerOwnerReleased: true,
        listeners: [
          {
            listenerId: f.listener.producer.producerId,
            connectionId: f.listener.connectionId,
            connectionEpoch: f.listener.registration.connectionEpoch,
            generation: f.peer.stream!.descriptor.ownership.generation,
            nativeEpoch: f.peer.stream!.descriptor.ownership.nativeEpoch,
          },
        ],
      },
    });
    expect(released?.durationMs).toBeGreaterThanOrEqual(0);
    const cleanupIndex = events.indexOf(released!);
    const publicationIndex = events.findIndex(
      (event) => event.name === "listening.runtime.publication.started",
    );
    expect(publicationIndex).toBeGreaterThan(cleanupIndex);
  });
  it("denies publication when a new native owner occupies the listener at source cleanup", async () => {
    const f = await fixture();
    const service = f.dependencies.signals.listeners!;
    const inspect = service.inspectListeners.bind(service);
    vi.spyOn(service, "inspectListeners").mockImplementation(() => {
      const current = inspect();
      const cleanupStarted = f.telemetryEnqueue.mock.calls.some(
        ([event]) =>
          event.name === "listening.runtime.arrangement-source-cleanup.started",
      );
      return cleanupStarted
        ? current.map((item) => ({
            ...item,
            phase: "armed" as const,
            jobId: "foreign-job",
            passId: "foreign-pass",
          }))
        : current;
    });
    const result = await f.run();
    expect(result.stage).toBe("failed");
    expect(f.finalizeMetricCaptures).not.toHaveBeenCalled();
    expect(
      f.telemetryEnqueue.mock.calls.some(
        ([event]) =>
          event.name === "listening.runtime.arrangement-source-cleanup.failed",
      ),
    ).toBe(true);
    expect(
      f.telemetryEnqueue.mock.calls.some(
        ([event]) =>
          event.name ===
          "listening.runtime.arrangement-source-cleanup.completed",
      ),
    ).toBe(false);
  });
  it.each([180, 600])(
    "does not advertise or start an unsupported %ss producer pass",
    async (seconds) => {
      const f = await fixture(false, true, true, true, true);
      Object.assign(f.listener, {
        registration: listenerRegistrationMetricSchema.parse(
          f.data.registration,
        ),
      });
      const result = await f.host.executeListeningOperation(
        {
          action: "play-arrangement-and-listen",
          listenerIds: [f.listener.producer.producerId],
          startBeat: 0,
          endBeat: seconds * 2,
          maximumDurationMs: seconds * 1000,
        },
        context,
      );
      if (!("job" in result)) throw new Error("Expected owned listening job");
      const job = await f.host.waitForListeningPass(result.job.passId, context);
      expect(job.stage).toBe("failed");
      expect(f.requestListenerControl).not.toHaveBeenCalled();
      expect(f.positionListeningPlayback).not.toHaveBeenCalled();
      expect(f.startListeningPlayback).not.toHaveBeenCalled();
      expect(f.finalizeMetricCaptures).not.toHaveBeenCalled();
    },
  );
  it("discovers an actual three-capability ABI3 registration and captures all six metric families without dropping readiness", async () => {
    const f = await fixture(false, true, true, true, true);
    const discovery = await f.host.executeListeningOperation(
      { action: "inspect-listeners" },
      context,
    );
    expect(discovery).toMatchObject({
      action: "inspect-listeners",
      truncated: false,
      listeners: [
        {
          listenerId: "listener-0",
          trackReference: uuid(10),
          deviceReference: uuid(20),
          capabilities: [...f.listener.registration.capabilities],
          ready: false,
        },
      ],
    });
    const discoveryEvents = f.telemetryEnqueue.mock.calls
      .map(([event]) => event)
      .filter((event) => event.name.startsWith("listening.runtime.discovery."));
    expect(discoveryEvents.map((event) => event.name)).toEqual([
      "listening.runtime.discovery.queued",
      "listening.runtime.discovery.started",
      "listening.runtime.discovery.completed",
    ]);
    for (const event of discoveryEvents) {
      expect(event).toMatchObject({
        sessionId: context.sessionId,
        activeAgentId: context.agentId,
        trace: { traceId: context.trace.traceId },
        correlationId: context.trace.correlationId,
        causationId: context.trace.causationId,
      });
      expect(event.durationMs).toBeGreaterThanOrEqual(0);
    }
    // The app's arm controls only need the device to sit on a resolved track.
    expect(
      (await f.host.monitors!.discover(context)).listeners.map(
        ({ ready }) => ready,
      ),
    ).toEqual([true]);
    const job = await f.run();
    expect(job.stage, JSON.stringify({ job, log: f.log })).toBe("completed");
    const observed = metricRecordStreamContextReferenceSchema.parse(
      (await f.repository.getEntry(job.contextIds[0]!))?.payload,
    ).descriptor;
    expect(observed.requestedMetrics).toEqual([
      "level",
      "spectral-centroid",
      "attacks",
      "mel-bands",
      "pitch",
      "spectral-shape",
    ]);
    const manifest = (await f.repository.getMetricCapture(job.contextIds[0]!))
      ?.manifest;
    expect(
      manifest?.metrics.find((metric) => metric.metric === "pitch")?.status,
    ).toBe("complete");
    expect(
      manifest?.metrics.find((metric) => metric.metric === "spectral-shape")
        ?.status,
    ).toBe("complete");
    expect(f.listener.registration).toHaveProperty(
      "analyzerReadiness",
      createSyntheticAnalyzerReadiness(),
    );
    expect(f.peer.subscribers.size).toBe(0);
    expect(f.releaseReservation).toHaveBeenCalledOnce();
  });
  it.each(["missing", "sample-rate", "abi", "unadvertised"] as const)(
    "denies %s analyzer registration during discovery and before capture controls",
    async (failure) => {
      const f = await fixture(false, true, true, true, true);
      const receipt = createSyntheticAnalyzerReadiness();
      Object.assign(
        f.listener.registration,
        failure === "unadvertised"
          ? {
              capabilities: [
                "audio-listener/independent-metric-timelines-v1",
                "audio-listener/mel-band-timelines-v1",
              ],
            }
          : {
              analyzerReadiness:
                failure === "missing"
                  ? undefined
                  : {
                      ...receipt,
                      ...(failure === "sample-rate"
                        ? { sampleRate: 44100 }
                        : {}),
                      ...(failure === "abi" ? { producerAbi: 2 } : {}),
                    },
            },
      );
      expect(
        await f.host.executeListeningOperation(
          { action: "inspect-listeners" },
          context,
        ),
      ).toMatchObject({ listeners: [], truncated: true });
      const job = await f.run();
      expect(job.stage).toBe("failed");
      expect(f.requestListenerControl).not.toHaveBeenCalled();
      expect(f.startListeningPlayback).not.toHaveBeenCalled();
      expect(f.finalizeMetricCaptures).not.toHaveBeenCalled();
    },
  );
  it.each([false, true])(
    "positions and publishes negotiated metric partial=%s without legacy assembly",
    async (partial) => {
      const f = await fixture(partial);
      const job = await f.run();
      expect(job.stage, JSON.stringify({ job, log: f.log })).toBe(
        partial ? "partial" : "completed",
      );
      expect(f.log.indexOf("position")).toBeLessThan(
        f.log.indexOf("metric:prepare"),
      );
      expect(f.log.indexOf("metric:arm")).toBeLessThan(f.log.indexOf("start"));
      expect(f.positionListeningPlayback).toHaveBeenCalledOnce();
      expect(f.finalizeMetricCaptures).toHaveBeenCalledOnce();
      expect((await f.repository.getEntry(job.contextIds[0]!))?.kind).toBe(
        "metric-record-stream-context/v1",
      );
      expect((await f.repository.listEntries({})).items).toHaveLength(1);
      expect(f.jobs.at(-1)?.contextIds).toHaveLength(1);
      const observed = metricRecordStreamContextReferenceSchema.parse(
        (await f.repository.getEntry(job.contextIds[0]!))?.payload,
      ).descriptor;
      expect(observed).toMatchObject({
        requestedMetrics: [
          "level",
          "spectral-centroid",
          "attacks",
          "mel-bands",
          "pitch",
          "spectral-shape",
        ],
      });
      expect(
        (await f.repository.getMetricCapture(job.contextIds[0]!))?.manifest
          ?.metrics,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ metric: "mel-bands", status: "complete" }),
        ]),
      );
      const [melChunk] = (
        await f.repository.listMetricChunks({
          captureId: job.contextIds[0]!,
          metric: "mel-bands",
        })
      ).items;
      expect(melChunk?.metric).toBe("mel-bands");
      expect(melChunk?.records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            magnitudes: [Array<number>(24).fill(0), Array<number>(24).fill(0)],
          }),
        ]),
      );
      expect(f.peer.subscribers.size).toBe(0);
      expect(f.releaseReservation).toHaveBeenCalledOnce();
    },
  );

  it("publishes honest unavailable mel alongside healthy metrics and releases ownership", async () => {
    const f = await fixture(false, true, true, false);
    const job = await f.run();
    expect(job.stage).toBe("partial");
    expect(f.startListeningPlayback).toHaveBeenCalledOnce();
    expect(f.finalizeMetricCaptures).toHaveBeenCalledOnce();
    expect(job.metricResults?.[0]?.metrics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ metric: "mel-bands", status: "failed" }),
        expect.objectContaining({ metric: "level", status: "complete" }),
      ]),
    );
    expect(f.peer.subscribers.size).toBe(0);
    expect(f.releaseReservation).toHaveBeenCalledOnce();
  });

  it("denies disabled qualification before controls, playback or publication", async () => {
    const f = await fixture(false, false);
    expect((await f.run()).stage).toBe("failed");
    expect(f.requestListenerControl).not.toHaveBeenCalled();
    expect(f.positionListeningPlayback).not.toHaveBeenCalled();
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
    expect(f.finalizeMetricCaptures).not.toHaveBeenCalled();
    expect(f.peer.subscribers.size).toBe(0);
  });

  it("requires authorized positioning before native prepare", async () => {
    const f = await fixture();
    delete f.dependencies.ableton.positionListeningPlayback;
    expect((await f.run()).stage).toBe("failed");
    expect(f.requestListenerControl).not.toHaveBeenCalled();
    expect(f.startListeningPlayback).not.toHaveBeenCalled();
    expect(f.finalizeMetricCaptures).not.toHaveBeenCalled();
    expect(f.peer.subscribers.size).toBe(0);
  });

  it("cancels a launched incomplete capture without publishing and releases ownership", async () => {
    const f = await fixture(false, true, false);
    const abort = new AbortController();
    const passId = await f.begin(abort.signal);
    await vi.waitFor(() => expect(f.jobs.at(-1)?.stage).toBe("capturing"));
    abort.abort();
    const job = await f.host.waitForListeningPass(passId, context);
    expect(job.stage, JSON.stringify({ job, log: f.log })).toBe("cancelled");
    expect(f.finalizeMetricCaptures).not.toHaveBeenCalled();
    expect(f.log).toContain("metric:cancel");
    expect(f.peer.subscribers.size).toBe(0);
    expect(f.releaseReservation).toHaveBeenCalledOnce();
  });
});
