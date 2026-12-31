import { afterEach, describe, expect, it, vi } from "vitest";

import type { MonitoringUpdate } from "./monitoring-controller.js";
import { projectionRow } from "@ableton-agent/agent-config/schemas";
import {
  createMonitoringSnapshot,
  type MonitoringBarReport,
} from "./monitoring-stream.js";
import {
  constructNextPromptLiveEventContext,
  formatAutomaticLiveEventPrompt,
  type LiveEventTurnRequest,
} from "@ableton-agent/application";
import type {
  AgentEventListener,
  LiveEventDefinition,
  LiveEventOccurrence,
} from "@ableton-agent/agent-config";
import type {
  AbletonLiveEvent,
  LiveEventReconciliationSignal,
  LiveEventSubscriptionStatus,
} from "@ableton-agent/bridge";
import type {
  InspectDeviceParametersParams,
  InspectDevicesParams,
  SubscribeEventParams,
  SubscribeEventResult,
} from "@ableton-agent/protocol";
import {
  telemetryEventEnvelopeSchema,
  type TelemetryEventEnvelope,
} from "@ableton-agent/observability";

import {
  DefaultLiveEventRuntime,
  type AgentLiveEventListener,
  type LiveEventBridge,
  type LiveEventRuntimeState,
} from "./live-event-runtime.js";

const trackReference = "00000000-0000-4000-8000-000000000010";
const deviceReference = "00000000-0000-4000-8000-000000000011";
const parameterReference = "00000000-0000-4000-8000-000000000012";
const eventOne = "live-event.00000000-0000-4000-8000-000000000001";
const eventTwo = "live-event.00000000-0000-4000-8000-000000000002";
const listenerOne = "event-listener.00000000-0000-4000-8000-000000000001";
const listenerTwo = "event-listener.00000000-0000-4000-8000-000000000002";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function definition(
  id = eventOne,
  kind:
    | "track.playing_clip_changed"
    | "track.triggered_clip_changed"
    | "parameter.value_changed" = "track.playing_clip_changed",
): LiveEventDefinition {
  const base = {
    id,
    name: id,
    projectId: "project",
    enabled: true,
    createdAt: "2026-08-29T18:00:00.000Z",
    updatedAt: "2026-08-29T18:00:00.000Z",
  };
  return kind === "parameter.value_changed"
    ? {
        ...base,
        kind,
        classification: "continuous",
        target: {
          track: { name: "Keys", occurrence: 0 },
          device: { name: "Rack", occurrence: 0 },
          parameter: { name: "Macro 1", occurrence: 0 },
        },
        observationPolicy: { minimumNormalizedDelta: 0.01, throttleMs: 25 },
      }
    : {
        ...base,
        kind,
        classification: "discrete",
        target: { track: { name: "Keys", occurrence: 0 } },
      };
}

function monitorDefinition(): LiveEventDefinition {
  return {
    ...definition(),
    kind: "track.pattern_changed",
    classification: "discrete",
    target: {
      track: { name: "Keys", occurrence: 0 },
      listenerId: "L1",
      deviceReference,
    },
    initialState: undefined,
  };
}

function report(bar: number, source = deviceReference): MonitoringBarReport {
  const songBeat = (bar - 1) * 4;
  return {
    bar,
    songBeat,
    listenerId: "L1",
    episodes: [],
    memory: { recent: [], reference: null },
    snapshot: createMonitoringSnapshot(
      {
        state: "tracking",
        periodBars: 1,
        patternVersion: 1,
        barsObserved: bar,
        lastBar: bar,
        lastDistance: 0,
        threshold: 0.25,
      },
      {
        passId: "pass",
        sequence: bar,
        listenerId: "L1",
        trackReference,
        deviceReference: source,
        features: [],
        segment: {
          order: bar,
          kind: "bar",
          coordinate: "transport-beats",
          sampleRate: 48000,
          startBeat: songBeat,
          endBeat: songBeat + 4,
          startSample: (bar - 1) * 96000,
          endSample: bar * 96000,
          alignmentReason: null,
          alignment: {
            version: 1,
            coordinate: "transport-beats",
            meter: { numerator: 4, denominator: 4 },
            barOriginBeat: 0,
            tempoBpm: 120,
            tempoEvidence: "message-rate-monitored-constant",
            provenance: "capture-snapshot/v1",
          },
        },
      },
    ),
  };
}

function listener(
  id: string,
  eventId: string,
  responseMode: "next-prompt" | "automatic",
  messagePrefix?: string,
): AgentEventListener {
  return {
    id,
    eventId,
    enabled: true,
    responseMode,
    ...(messagePrefix === undefined ? {} : { messagePrefix }),
  };
}

function occurrence(
  id: string,
  eventId: string,
  sequence: number,
  kind:
    | "track.playing_clip_changed"
    | "parameter.value_changed" = "track.playing_clip_changed",
): LiveEventOccurrence {
  const base = {
    occurrenceId: id,
    eventId,
    sequence,
    observedAt: new Date(
      Date.parse("2026-08-29T18:00:00.000Z") + sequence * 1_000,
    ).toISOString(),
    target: {
      trackReference,
      track: { name: "Keys" },
    },
    summary: `summary ${sequence}`,
  };
  return kind === "parameter.value_changed"
    ? {
        ...base,
        kind,
        current: {
          normalizedValue: sequence / 10,
          value: sequence,
          displayValue: String(sequence),
        },
      }
    : {
        ...base,
        kind,
        current: { state: "session-clip", slotIndex: sequence },
      };
}

function triggeredOccurrence(
  id: string,
  sequence: number,
  current:
    | { state: "none" }
    | { state: "stop" }
    | { state: "session-clip"; slotIndex: number; clipName?: string },
): LiveEventOccurrence {
  return {
    occurrenceId: id,
    eventId: eventOne,
    kind: "track.triggered_clip_changed",
    sequence,
    observedAt: new Date(
      Date.parse("2026-08-29T18:00:00.000Z") + sequence * 1_000,
    ).toISOString(),
    target: {
      trackReference,
      track: { name: "Keys" },
    },
    summary: `trigger summary ${sequence}`,
    current,
  };
}

class FakeBridge implements LiveEventBridge {
  readonly subscribed: SubscribeEventParams[] = [];
  readonly unsubscribed: string[] = [];
  eventListener: ((event: AbletonLiveEvent) => void) | undefined;
  reconciliationListener:
    ((signal: LiveEventReconciliationSignal) => void) | undefined;
  statuses: LiveEventSubscriptionStatus[] = [];
  unsubscribeFailures = 0;
  inspectSessionCalls = 0;
  inspectSessionFailures: Error[] = [];
  subscribeAttempts = 0;
  subscribeFailures: Error[] = [];
  includeTargetTrack = true;
  trackName = "Keys";

  async inspectSession() {
    this.inspectSessionCalls += 1;
    const failure = this.inspectSessionFailures.shift();
    if (failure !== undefined) throw failure;
    return {
      tempo: 120,
      timeSignature: { numerator: 4, denominator: 4 },
      isPlaying: false,
      trackCount: this.includeTargetTrack ? 1 : 0,
      tracks: this.includeTargetTrack
        ? [
            {
              index: 0,
              reference: trackReference,
              name: this.trackName,
              kind: "midi" as const,
              color: null,
              isMuted: false,
              isSoloed: false,
              isArmed: false,
              volume: 0.8,
              pan: 0,
            },
          ]
        : [],
    };
  }

  async inspectEventSelection() {
    return {
      track: {
        index: 0,
        expectedReference: trackReference,
        expectedName: "Keys",
      },
      parameter: null,
    };
  }

  async inspectDevices(_params: InspectDevicesParams) {
    void _params;
    return {
      devices: [
        {
          reference: deviceReference,
          trackReference,
          trackIndex: 0,
          index: 0,
          name: "Rack",
          className: "InstrumentGroupDevice",
          classDisplayName: "Instrument Rack",
          enabled: true,
          parameterCount: 1,
          canHaveChains: true,
          canHaveDrumPads: false,
        },
      ],
      total: 1,
      offset: 0,
      limit: 128,
    };
  }

  async inspectDeviceParameters(_params: InspectDeviceParametersParams) {
    void _params;
    return {
      device: (await this.inspectDevices({} as InspectDevicesParams))
        .devices[0]!,
      parameters: [
        {
          reference: parameterReference,
          deviceReference,
          index: 0,
          name: "Macro 1",
          value: 0,
          normalizedValue: 0,
          min: 0,
          max: 127,
          isQuantized: false,
          isEnabled: true,
          valueItemCount: 0,
        },
      ],
      total: 1,
      offset: 0,
      limit: 256,
    };
  }

  async subscribeLiveEvent(
    params: SubscribeEventParams,
  ): Promise<SubscribeEventResult> {
    this.subscribeAttempts += 1;
    const failure = this.subscribeFailures.shift();
    if (failure !== undefined) throw failure;
    this.subscribed.push(params);
    const target = {
      trackReference,
      track: { name: "Keys" },
    };
    const resolution = {
      status: "resolved" as const,
      liveSetId: "project",
      trackReference,
      track: { name: "Keys" },
    };
    if (params.kind === "parameter.value_changed") {
      const parameterTarget = {
        ...target,
        deviceReference,
        parameterReference,
      };
      return {
        eventId: params.eventId,
        kind: params.kind,
        target: parameterTarget,
        resolution: {
          ...resolution,
          deviceReference,
          parameterReference,
        },
        state: { normalizedValue: 0, value: 0, displayValue: "0" },
        initialState: {
          kind: params.kind,
          state: { normalizedValue: 0, value: 0, displayValue: "0" },
        },
      };
    }
    if (params.kind === "track.playing_clip_changed") {
      return {
        eventId: params.eventId,
        kind: params.kind,
        target,
        resolution,
        state: { state: "stopped" },
        initialState: {
          kind: params.kind,
          state: { state: "stopped" },
        },
      };
    }
    if (params.kind === "track.triggered_clip_changed") {
      return {
        eventId: params.eventId,
        kind: params.kind,
        target,
        resolution,
        state: { state: "none" },
        initialState: {
          kind: params.kind,
          state: { state: "none" },
        },
      };
    }
    return {
      eventId: params.eventId,
      kind: params.kind,
      target,
      resolution,
      state: { recording: false, source: "track" },
      initialState: {
        kind: params.kind,
        state: { recording: false, source: "track" },
      },
    };
  }

  async unsubscribeLiveEvent(eventId: string) {
    this.unsubscribed.push(eventId);
    if (this.unsubscribeFailures > 0) {
      this.unsubscribeFailures -= 1;
      throw new Error("unsubscribe failed");
    }
    return { eventId, unsubscribed: true };
  }

  async reconcileLiveEventSubscriptions() {
    return this.statuses;
  }

  subscribeLiveEvents(listener: (event: AbletonLiveEvent) => void) {
    this.eventListener = listener;
    return () => {
      this.eventListener = undefined;
    };
  }

  subscribeLiveEventReconciliation(
    listener: (signal: LiveEventReconciliationSignal) => void,
  ) {
    this.reconciliationListener = listener;
    return () => {
      this.reconciliationListener = undefined;
    };
  }

  emit(value: LiveEventOccurrence): void {
    this.eventListener?.({
      event: "live_event.occurred",
      sequence: value.sequence,
      payload: value,
      receivedAt: value.observedAt,
    });
  }

  emitReconnect() {
    this.reconciliationListener?.({
      reason: "reconnect",
      subscriptions: this.statuses,
    });
  }
}

function binding(
  agentInstanceId: string,
  value: AgentEventListener,
): AgentLiveEventListener {
  return { agentInstanceId, listener: value };
}

describe("DefaultLiveEventRuntime", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("publishes accepted parameter and clip changes without System 2 listeners", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    const observe = vi.fn();
    const unsubscribe = runtime.subscribeOccurrence(observe);
    runtime.setConfiguration(
      [
        definition(eventOne, "track.triggered_clip_changed"),
        definition(eventTwo, "parameter.value_changed"),
      ],
      [],
    );
    await runtime.start();
    expect(bridge.subscribed).toHaveLength(2);
    expect(observe).not.toHaveBeenCalled();
    bridge.emit(
      occurrence(
        "00000000-0000-4000-8000-000000000101",
        eventTwo,
        1,
        "parameter.value_changed",
      ),
    );
    bridge.emit(
      triggeredOccurrence("00000000-0000-4000-8000-000000000102", 2, {
        state: "none",
      }),
    );
    const change = triggeredOccurrence(
      "00000000-0000-4000-8000-000000000103",
      3,
      { state: "stop" },
    );
    bridge.emit(change);
    bridge.emit(change);
    unsubscribe();
    bridge.emit(
      triggeredOccurrence("00000000-0000-4000-8000-000000000104", 4, {
        state: "stop",
      }),
    );
    expect(observe.mock.calls).toEqual([
      [expect.objectContaining({ eventId: eventTwo })],
      [change],
    ]);
    await runtime.stop();
  });

  it("snapshots the latest context per wire independently of ordered user delivery", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    const automatic = vi
      .fn<(request: LiveEventTurnRequest) => Promise<string>>()
      .mockResolvedValue("ok");
    runtime.setDeliveryService({ enqueueLiveEventTurn: automatic });
    const bar = binding("agent", {
      ...listener(listenerOne, eventOne, "next-prompt"),
      monitorCadence: "every-bar",
      stateProjection: [projectionRow(["version"])],
    });
    const trigger = binding(
      "agent",
      listener(listenerTwo, eventTwo, "automatic"),
    );
    const eventThree = "live-event.00000000-0000-4000-8000-000000000003";
    const change = binding(
      "agent",
      listener(
        "event-listener.00000000-0000-4000-8000-000000000003",
        eventThree,
        "next-prompt",
      ),
    );
    const definitions = [
      monitorDefinition(),
      definition(eventTwo),
      definition(eventThree),
    ];
    runtime.setConfiguration(definitions, [bar, trigger, change]);
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    runtime.recordMonitorBar(report(1));
    runtime.recordMonitorBar(report(2));
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000101", eventThree, 1),
    );
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000102", eventThree, 2),
    );
    expect(automatic).not.toHaveBeenCalled();
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000103", eventTwo, 3),
    );
    await vi.waitFor(() => expect(automatic).toHaveBeenCalledTimes(1));
    const request = automatic.mock.calls[0]![0];
    const prompt = formatAutomaticLiveEventPrompt(request);
    expect(prompt).toContain("Latest monitored bar:");
    expect(prompt).toContain("summary 2");
    expect(prompt).not.toContain("summary 1");
    expect(prompt).toContain("summary 3");
    const pending = await runtime.getPendingLiveEventContexts("agent");
    expect(pending.map(({ occurrence }) => occurrence.sequence)).toEqual([
      1, 2, 2,
    ]);
    expect(request.contextSnapshot).toEqual([pending[2], pending[1]]);
    await runtime.markLiveEventContextsDelivered(
      "agent",
      constructNextPromptLiveEventContext(pending).deliveryIds,
    );
    expect(await runtime.getPendingLiveEventContexts("agent")).toEqual([]);
    runtime.setConfiguration(definitions, [bar, trigger]);
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000104", eventTwo, 4),
    );
    await vi.waitFor(() => expect(automatic).toHaveBeenCalledTimes(2));
    expect(automatic.mock.calls[1]![0].contextSnapshot).toEqual([pending[2]]);
    await runtime.stop();
  });

  it("keeps only the latest bar per wire alongside ordered confirmation evidence until acknowledged", async () => {
    const runtime = new DefaultLiveEventRuntime({
      bridge: new FakeBridge(),
      nextPromptDiscreteLimit: 2,
    });
    const automatic = vi
      .fn<(request: LiveEventTurnRequest) => Promise<string>>()
      .mockResolvedValue("ok");
    runtime.setDeliveryService({ enqueueLiveEventTurn: automatic });
    runtime.setConfiguration(
      [monitorDefinition()],
      [
        binding("agent", {
          ...listener(listenerOne, eventOne, "next-prompt"),
          monitorCadence: "every-bar",
          stateProjection: [projectionRow(["version"])],
        }),
        binding("agent", {
          ...listener(listenerTwo, eventOne, "next-prompt"),
          when: ["pattern-established"],
          stateProjection: [projectionRow(["state"])],
        }),
        binding(
          "eager",
          listener(
            "event-listener.00000000-0000-4000-8000-000000000003",
            eventOne,
            "automatic",
          ),
        ),
      ],
    );
    runtime.setActiveAgentInstances(["agent", "eager"]);
    await runtime.start();
    for (const bar of [1, 2]) {
      const sealed = report(bar);
      runtime.recordMonitorUpdate({
        sequence: bar,
        listenerId: "L1",
        trackReference,
        deviceReference,
        track: {} as MonitoringUpdate["track"],
        report: sealed,
        episode: {
          kind: "pattern-established",
          bar,
          songBeat: sealed.songBeat,
          patternVersion: bar,
          periodBars: 1,
          maxDistance: 0,
        },
      });
      runtime.recordMonitorBar(sealed);
    }
    await vi.waitFor(() => expect(automatic).toHaveBeenCalledTimes(2));
    expect(
      automatic.mock.calls.map(([entry]) => entry.monitorEvidence?.bar),
    ).toEqual([1, 2]);
    expect(runtime.getState(eventOne)?.history).toHaveLength(2);
    expect(runtime.getState(eventOne)?.history[1]?.previous).toMatchObject({
      bar: 1,
    });
    const pending = await runtime.getPendingLiveEventContexts("agent");
    expect(pending.map((entry) => entry.monitorEvidence?.bar)).toEqual([
      1, 2, 2,
    ]);
    expect(pending[2]!.monitorEvidence!.projection).toBe(
      "[Pattern]\nPattern version: 1",
    );
    const prompt = constructNextPromptLiveEventContext(pending);
    expect(prompt.additionalContext).toContain(
      "Pattern recognition state: tracking",
    );
    expect(prompt.additionalContext).toContain(
      "Evidence at change confirmation:",
    );
    expect(prompt.additionalContext).toContain("Latest monitored bar:");
    runtime.recordMonitorBar(report(3));
    runtime.recordMonitorBar(report(4, parameterReference));
    await runtime.markLiveEventContextsDelivered("agent", prompt.deliveryIds);
    expect(await runtime.getPendingLiveEventContexts("agent")).toMatchObject([
      { occurrence: { kind: "monitor.bar", current: { bar: 3 } } },
    ]);
    expect(runtime.getState(eventOne)?.monitorSkippedBars?.[listenerOne]).toBe(
      2,
    );
    expect(runtime.getState(eventOne)?.latestState).toMatchObject({
      state: { bar: 2 },
    });
    await runtime.stop();
    expect(await runtime.getPendingLiveEventContexts("agent")).toEqual([]);
  });

  it("waits behind a user turn, coalesces during automatic turns and drops invalidated bars", async () => {
    const runtime = new DefaultLiveEventRuntime({ bridge: new FakeBridge() });
    const user = deferred<void>();
    const first = deferred<string>();
    const automatic = vi
      .fn<(request: LiveEventTurnRequest) => Promise<string>>()
      .mockResolvedValue("ok")
      .mockReturnValueOnce(first.promise);
    runtime.setDeliveryService({
      pendingAgentTurns: vi.fn().mockReturnValueOnce(user.promise),
      enqueueLiveEventTurn: automatic,
    });
    const wire = binding("agent", {
      ...listener(listenerOne, eventOne, "automatic", "Comment"),
      monitorCadence: "every-bar",
    });
    runtime.setConfiguration([monitorDefinition()], [wire]);
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    runtime.recordMonitorBar(report(1));
    runtime.recordMonitorBar(report(2));
    expect(automatic).not.toHaveBeenCalled();
    user.resolve();
    await vi.waitFor(() => expect(automatic).toHaveBeenCalledTimes(1));
    expect(
      formatAutomaticLiveEventPrompt(automatic.mock.calls[0]![0]),
    ).toContain("Comment\nLatest monitored bar:");
    runtime.recordMonitorBar(report(3));
    runtime.recordMonitorBar(report(4));
    first.resolve("ok");
    await vi.waitFor(() => expect(automatic).toHaveBeenCalledTimes(2));
    expect(
      automatic.mock.calls.map(([entry]) => entry.monitorEvidence?.bar),
    ).toEqual([2, 4]);
    expect(runtime.getState(eventOne)?.history).toEqual([]);
    const blocked = deferred<void>();
    runtime.setDeliveryService({
      pendingAgentTurns: vi.fn().mockReturnValueOnce(blocked.promise),
      enqueueLiveEventTurn: automatic,
    });
    runtime.recordMonitorBar(report(5));
    runtime.setConfiguration(
      [monitorDefinition()],
      [binding("agent", { ...wire.listener, monitorCadence: "changes" })],
    );
    blocked.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(automatic).toHaveBeenCalledTimes(2);
    await runtime.stop();
  });

  it("does not replay bars from a previous Set, inactive agent or missing monitor source", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    runtime.setConfiguration(
      [monitorDefinition()],
      [
        binding("agent", {
          ...listener(listenerOne, eventOne, "next-prompt"),
          monitorCadence: "every-bar",
        }),
      ],
    );
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    const previous = report(1);
    runtime.recordMonitorBar({
      ...previous,
      snapshot: { ...previous.snapshot, liveSetId: "previous" },
    });
    expect(await runtime.getPendingLiveEventContexts("agent")).toEqual([]);
    runtime.recordMonitorBar(report(2));
    runtime.setActiveAgentInstances([]);
    runtime.recordMonitorBar(report(3));
    runtime.setActiveAgentInstances(["agent"]);
    expect(await runtime.getPendingLiveEventContexts("agent")).toEqual([]);
    runtime.recordMonitorBar(report(4));
    expect(await runtime.getPendingLiveEventContexts("agent")).toHaveLength(1);
    runtime.recordMonitorUpdate({
      sequence: 5,
      listenerId: "L1",
      trackReference,
      deviceReference,
      track: {} as MonitoringUpdate["track"],
      episode: { kind: "uncertain", bar: null, reason: "transport-stopped" },
    });
    expect(await runtime.getPendingLiveEventContexts("agent")).toEqual([]);
    runtime.recordMonitorBar(report(1));
    expect(await runtime.getPendingLiveEventContexts("agent")).toHaveLength(1);
    bridge.includeTargetTrack = false;
    bridge.emitReconnect();
    await vi.waitFor(() =>
      expect(runtime.getState(eventOne)?.resolution.status).toBe("unresolved"),
    );
    expect(await runtime.getPendingLiveEventContexts("agent")).toEqual([]);
    await runtime.stop();
  });

  it("routes monitor episodes only to the same device, filtered by when", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    const pattern = monitorDefinition();
    runtime.setConfiguration(
      [pattern],
      [
        binding("agent-all", listener(listenerOne, eventOne, "next-prompt")),
        binding("agent-changes", {
          ...listener(listenerTwo, eventOne, "next-prompt"),
          when: ["pattern-changed"],
        }),
      ],
    );
    runtime.setActiveAgentInstances(["agent-all", "agent-changes"]);
    await runtime.start();
    await vi.waitFor(() =>
      expect(runtime.getState(eventOne)?.resolution.status).toBe("resolved"),
    );
    expect(bridge.subscribed).toHaveLength(0);

    const update = (
      sequence: number,
      episode: MonitoringUpdate["episode"],
      track = trackReference,
    ): MonitoringUpdate => ({
      sequence,
      listenerId: "L1",
      deviceReference,
      trackReference: track,
      episode,
      track: {} as MonitoringUpdate["track"],
    });
    const listen: NonNullable<MonitoringUpdate["listen"]> = {
      startBeat: 12,
      endBeat: 28,
      periodBars: 4,
      grid: {
        startBeat: 12,
        firstBinBeats: 0.25,
        stepBeats: 0.25,
        binCount: 64,
        aggregation: "native",
        attacks: [
          [0, 1],
          [8, 2],
        ],
        attackCoverage: [[0, 64]],
        rmsAmplitude: [],
        centroidHz: [],
      },
      peakAmplitude: 0.8,
      featureRelationships: [],
      candidateChecks: [],
    };
    runtime.recordMonitorUpdate({
      ...update(0, {
        kind: "pattern-established",
        bar: 3,
        songBeat: 12,
        periodBars: 4,
        patternVersion: 1,
        maxDistance: 0.1,
      }),
      listen,
    });
    runtime.recordMonitorUpdate({
      ...update(1, {
        kind: "pattern-changed",
        bar: 11,
        songBeat: 44,
        previousPatternVersion: 1,
        distances: [0.5],
      }),
      listen,
    });
    runtime.recordMonitorUpdate(
      update(
        2,
        { kind: "closed", bar: 12, reason: "stopped" },
        "00000000-0000-4000-8000-000000000099",
      ),
    );

    const closed = update(3, { kind: "closed", bar: 12, reason: "stopped" });
    runtime.recordMonitorUpdate({ ...closed, listenerId: "L2" });
    runtime.recordMonitorUpdate({
      ...closed,
      deviceReference: parameterReference,
    });
    expect(runtime.getState(eventOne)?.history[0]?.target).toMatchObject({
      listenerId: "L1",
      deviceReference,
    });
    expect(runtime.getState(eventOne)?.latestState).toEqual({
      kind: "track.pattern_changed",
      state: { episode: "pattern-changed", bar: 11, patternVersion: 1, listen },
    });
    expect(
      (await runtime.getPendingLiveEventContexts("agent-all")).map(
        ({ occurrence: item }) => item.summary,
      ),
    ).toEqual([
      "A 4-bar pattern settled on 'Keys' at bar 3",
      "The pattern changed on 'Keys' at bar 11",
    ]);
    expect(
      (await runtime.getPendingLiveEventContexts("agent-changes")).map(
        ({ occurrence: item }) => item.sequence,
      ),
    ).toEqual([1]);
    await runtime.stop();
  });

  it("keeps a resolved pattern event on its track after Live renames it", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    runtime.setConfiguration(
      [
        {
          ...definition(),
          kind: "track.pattern_changed",
          classification: "discrete",
          target: {
            track: { name: "Keys", occurrence: 0 },
            listenerId: "L1",
            deviceReference,
          },
          initialState: undefined,
        },
      ],
      [],
    );
    await runtime.start();
    await vi.waitFor(() =>
      expect(runtime.getState(eventOne)?.resolution.status).toBe("resolved"),
    );

    bridge.trackName = "808 Core Kit";
    const calls = bridge.inspectSessionCalls;
    bridge.emitReconnect();
    await vi.waitFor(() =>
      expect(bridge.inspectSessionCalls).toBeGreaterThan(calls),
    );

    expect(runtime.getState(eventOne)?.resolution).toMatchObject({
      status: "resolved",
      trackReference,
    });
    await runtime.stop();
  });

  it("recovers a subscription after a retryable inspection timeout", async () => {
    vi.useFakeTimers();
    const bridge = new FakeBridge();
    bridge.inspectSessionFailures.push(
      Object.assign(new Error("session inspection timed out"), {
        code: "operation_timeout",
        retryable: true,
      }),
    );
    const telemetry: TelemetryEventEnvelope[] = [];
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      subscriptionRetryDelaysMs: [10],
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });
    runtime.setConfiguration([definition()], []);

    await runtime.start();
    expect(runtime.getState(eventOne)?.resolution).toMatchObject({
      status: "unresolved",
      detail: "session inspection timed out",
    });

    await vi.advanceTimersByTimeAsync(10);

    expect(bridge.inspectSessionCalls).toBe(2);
    expect(bridge.subscribed).toHaveLength(1);
    expect(runtime.getState(eventOne)).toMatchObject({
      resolution: { status: "resolved" },
      latestState: {
        kind: "track.playing_clip_changed",
        state: { state: "stopped" },
      },
    });
    expect(
      telemetry.some(
        ({ name }) => name === "live-event.subscription.retry-scheduled",
      ),
    ).toBe(true);
    expect(
      telemetry.find(({ name }) => name === "live-event.subscription.resolved")
        ?.attributes,
    ).toMatchObject({ recovered: true });
    await runtime.stop();
  });

  it("bounds repeated retryable failures without a retry storm", async () => {
    vi.useFakeTimers();
    const bridge = new FakeBridge();
    bridge.inspectSessionFailures.push(
      ...Array.from({ length: 4 }, () =>
        Object.assign(new Error("still busy"), {
          code: "operation_timeout",
          retryable: true,
        }),
      ),
    );
    const telemetry: TelemetryEventEnvelope[] = [];
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      subscriptionRetryDelaysMs: [10, 20],
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });
    runtime.setConfiguration([definition()], []);

    await runtime.start();
    await vi.runAllTimersAsync();

    expect(bridge.inspectSessionCalls).toBe(3);
    expect(bridge.subscribed).toHaveLength(0);
    expect(
      telemetry.filter(
        ({ name }) => name === "live-event.subscription.retry-scheduled",
      ),
    ).toHaveLength(2);
    expect(
      telemetry.filter(
        ({ name }) => name === "live-event.subscription.retry-exhausted",
      ),
    ).toHaveLength(1);
    await runtime.stop();
  });

  it("recovers when the subscription command fails transiently", async () => {
    vi.useFakeTimers();
    const bridge = new FakeBridge();
    bridge.subscribeFailures.push(
      Object.assign(new Error("subscription timed out"), {
        code: "operation_timeout",
        retryable: true,
      }),
    );
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      subscriptionRetryDelaysMs: [10],
    });
    runtime.setConfiguration([definition()], []);

    await runtime.start();
    await vi.advanceTimersByTimeAsync(10);

    expect(bridge.subscribeAttempts).toBe(2);
    expect(bridge.subscribed).toHaveLength(1);
    expect(runtime.getState(eventOne)?.resolution.status).toBe("resolved");
    await runtime.stop();
  });

  it("does not retry a semantic target-resolution failure", async () => {
    vi.useFakeTimers();
    const bridge = new FakeBridge();
    bridge.includeTargetTrack = false;
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      subscriptionRetryDelaysMs: [10],
    });
    runtime.setConfiguration([definition()], []);

    await runtime.start();
    await vi.runAllTimersAsync();

    expect(bridge.inspectSessionCalls).toBe(1);
    expect(bridge.subscribed).toHaveLength(0);
    expect(runtime.getState(eventOne)?.resolution).toMatchObject({
      status: "unresolved",
      detail: "Track 'Keys' was not found",
    });
    await runtime.stop();
  });

  it("cancels pending retries when an Event is deleted or disabled", async () => {
    vi.useFakeTimers();
    const retryable = () =>
      Object.assign(new Error("busy"), {
        code: "operation_timeout",
        retryable: true,
      });
    const deletedBridge = new FakeBridge();
    deletedBridge.inspectSessionFailures.push(retryable());
    const deletedRuntime = new DefaultLiveEventRuntime({
      bridge: deletedBridge,
      subscriptionRetryDelaysMs: [10],
    });
    deletedRuntime.setConfiguration([definition()], []);
    await deletedRuntime.start();
    deletedRuntime.setConfiguration([], []);

    const disabledBridge = new FakeBridge();
    disabledBridge.inspectSessionFailures.push(retryable());
    const disabledRuntime = new DefaultLiveEventRuntime({
      bridge: disabledBridge,
      subscriptionRetryDelaysMs: [10],
    });
    disabledRuntime.setConfiguration([definition(eventTwo)], []);
    await disabledRuntime.start();
    disabledRuntime.setConfiguration(
      [{ ...definition(eventTwo), enabled: false }],
      [],
    );

    await vi.runAllTimersAsync();

    expect(deletedBridge.inspectSessionCalls).toBe(1);
    expect(disabledBridge.inspectSessionCalls).toBe(1);
    expect(deletedBridge.subscribed).toHaveLength(0);
    expect(disabledBridge.subscribed).toHaveLength(0);
    await deletedRuntime.stop();
    await disabledRuntime.stop();
  });

  it("retries a definition that failed before subscribe when Live reconnects", async () => {
    vi.useFakeTimers();
    const bridge = new FakeBridge();
    bridge.inspectSessionFailures.push(
      Object.assign(new Error("connection closed"), {
        code: "connection_closed",
        retryable: true,
      }),
    );
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      subscriptionRetryDelaysMs: [60_000],
    });
    runtime.setConfiguration([definition()], []);
    await runtime.start();

    bridge.emitReconnect();
    bridge.emitReconnect();
    await vi.advanceTimersByTimeAsync(0);

    expect(bridge.subscribed).toHaveLength(1);
    expect(runtime.getState(eventOne)?.resolution.status).toBe("resolved");
    await vi.runAllTimersAsync();
    expect(bridge.subscribed).toHaveLength(1);
    await runtime.stop();
  });

  it("recovers a subscription whose reconnect replay failed transiently", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    runtime.setConfiguration([definition()], []);
    await runtime.start();
    bridge.statuses = [
      {
        eventId: eventOne,
        status: "unresolved",
        error: {
          code: "operation_timeout",
          message: "replay timed out",
          retryable: true,
        },
      },
    ];

    bridge.emitReconnect();
    await vi.waitFor(() => expect(bridge.subscribed).toHaveLength(2));

    expect(runtime.getState(eventOne)?.resolution.status).toBe("resolved");
    await runtime.stop();
  });

  it("discards an in-flight subscription result after the definition changes", async () => {
    const bridge = new FakeBridge();
    const inspection =
      deferred<Awaited<ReturnType<FakeBridge["inspectSession"]>>>();
    vi.spyOn(bridge, "inspectSession").mockImplementationOnce(
      () => inspection.promise,
    );
    const runtime = new DefaultLiveEventRuntime({ bridge });
    const stateEvents: LiveEventRuntimeState[] = [];
    runtime.subscribe((event) => {
      if (event.type === "state.changed") stateEvents.push(event.state);
    });
    runtime.setConfiguration([definition()], []);
    const starting = runtime.start();
    await Promise.resolve();

    const edited = {
      ...definition(),
      name: "Edited",
      updatedAt: "2026-08-29T18:01:00.000Z",
    };
    runtime.setConfiguration([edited], []);
    inspection.resolve(await new FakeBridge().inspectSession());
    await starting;
    await vi.waitFor(() => expect(bridge.subscribed).toHaveLength(2));

    expect(bridge.unsubscribed).toEqual([eventOne]);
    expect(runtime.getState(eventOne)).toMatchObject({
      definition: { name: "Edited" },
      resolution: { status: "resolved" },
    });
    expect(
      stateEvents.filter(({ resolution }) => resolution.status === "resolved"),
    ).toHaveLength(1);
    await runtime.stop();
  });

  it("cleans up an in-flight subscription when the runtime stops", async () => {
    const bridge = new FakeBridge();
    const inspection =
      deferred<Awaited<ReturnType<FakeBridge["inspectSession"]>>>();
    vi.spyOn(bridge, "inspectSession").mockImplementationOnce(
      () => inspection.promise,
    );
    const runtime = new DefaultLiveEventRuntime({ bridge });
    runtime.setConfiguration([definition()], []);
    const starting = runtime.start();
    await Promise.resolve();

    const stopping = runtime.stop();
    inspection.resolve(await new FakeBridge().inspectSession());
    await Promise.all([starting, stopping]);

    expect(bridge.subscribed).toHaveLength(1);
    expect(bridge.unsubscribed).toEqual([eventOne]);
    expect(runtime.getState(eventOne)?.resolution.status).toBe("unresolved");
  });
  it("exposes the current Ableton event selection", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });

    await expect(runtime.inspectSelection()).resolves.toEqual({
      track: {
        index: 0,
        expectedReference: trackReference,
        expectedName: "Keys",
      },
      parameter: null,
    });
  });
  it("subscribes once, keeps bounded state, fans out, and isolates agents", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      historyLimit: 2,
    });

    runtime.setConfiguration(
      [definition()],
      [
        binding("agent-one", listener(listenerOne, eventOne, "next-prompt")),
        binding("agent-two", listener(listenerTwo, eventOne, "next-prompt")),
      ],
    );
    runtime.setActiveAgentInstances(["agent-one", "agent-two"]);
    await runtime.start();
    runtime.setConfiguration(
      [definition()],
      [
        binding("agent-one", listener(listenerOne, eventOne, "next-prompt")),
        binding("agent-two", listener(listenerTwo, eventOne, "next-prompt")),
      ],
    );
    await vi.waitFor(() => expect(bridge.subscribed).toHaveLength(1));

    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000101", eventOne, 1),
    );
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000102", eventOne, 2),
    );
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000103", eventOne, 3),
    );

    expect(
      runtime.getState(eventOne)?.history.map(({ sequence }) => sequence),
    ).toEqual([2, 3]);
    expect(
      (await runtime.getPendingLiveEventContexts("agent-one")).map(
        ({ occurrence: item }) => item.sequence,
      ),
    ).toEqual([1, 2, 3]);
    expect(await runtime.getPendingLiveEventContexts("other")).toEqual([]);
    await runtime.markLiveEventContextsDelivered(
      "agent-one",
      (await runtime.getPendingLiveEventContexts("agent-one")).map(
        ({ deliveryId }) => deliveryId,
      ),
    );
    expect(await runtime.getPendingLiveEventContexts("agent-one")).toEqual([]);
    expect(await runtime.getPendingLiveEventContexts("agent-two")).toHaveLength(
      3,
    );
  });

  it("traces an occurrence through history, fan-out, dispatch, and ack", async () => {
    const bridge = new FakeBridge();
    const telemetry: TelemetryEventEnvelope[] = [];
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });
    runtime.setConfiguration(
      [definition()],
      [binding("agent", listener(listenerOne, eventOne, "next-prompt"))],
    );
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    const item = occurrence(
      "00000000-0000-4000-8000-000000000121",
      eventOne,
      1,
    );
    bridge.emit(item);

    const [pending] = await runtime.getPendingLiveEventContexts("agent");
    expect(pending).toBeDefined();
    await runtime.markLiveEventContextsDelivered("agent", [
      pending!.deliveryId,
    ]);

    const history = telemetry.find(
      ({ name }) => name === "live-event.history.recorded",
    );
    const dispatch = telemetry.find(
      ({ name }) => name === "live-event.dispatch.requested",
    );
    const acknowledged = telemetry.find(
      ({ name }) => name === "live-event.delivery.acknowledged",
    );
    expect(history).toMatchObject({
      occurredAt: item.observedAt,
      correlationId: item.occurrenceId,
      liveSetId: "project",
      liveEventId: item.eventId,
      trace: { traceId: item.occurrenceId, spanId: item.occurrenceId },
      attributes: { occurrenceId: item.occurrenceId, historySize: 1 },
    });
    expect(history?.durationMs).toBeGreaterThanOrEqual(0);
    expect(dispatch?.trace).toMatchObject({
      traceId: item.occurrenceId,
      parentSpanId: item.occurrenceId,
    });
    expect(dispatch).toMatchObject({
      correlationId: item.occurrenceId,
      causationId: item.occurrenceId,
      liveSetId: "project",
      activeAgentId: "agent",
      liveEventId: item.eventId,
    });
    expect(acknowledged?.trace?.spanId).toBe(dispatch?.trace?.spanId);
    expect(
      telemetry.some(
        ({ name }) => name === "live-event.listener-fanout.completed",
      ),
    ).toBe(true);
  });

  it("records triggered-clip none state without delivering it to listeners", async () => {
    const bridge = new FakeBridge();
    const telemetry: TelemetryEventEnvelope[] = [];
    const getPreparedContext = vi.fn(
      (agentInstanceId: string) => `prepared:${agentInstanceId}`,
    );
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      preparedContextProvider: { getPreparedContext },
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });
    runtime.setConfiguration(
      [definition(eventOne, "track.triggered_clip_changed")],
      [
        binding("agent-auto", listener(listenerOne, eventOne, "automatic")),
        binding("agent-next", listener(listenerTwo, eventOne, "next-prompt")),
      ],
    );
    runtime.setActiveAgentInstances(["agent-auto", "agent-next"]);
    const delivered: Array<{ sequence: number; preparedContext?: string }> = [];
    runtime.setDeliveryService({
      enqueueLiveEventTurn: async ({ occurrence: item, preparedContext }) => {
        delivered.push({
          sequence: item.sequence,
          ...(preparedContext === undefined ? {} : { preparedContext }),
        });
        return "ok";
      },
    });
    await runtime.start();

    bridge.emit(
      triggeredOccurrence("00000000-0000-4000-8000-000000000121", 1, {
        state: "session-clip",
        slotIndex: 1,
        clipName: "Verse",
      }),
    );
    await vi.waitFor(() =>
      expect(delivered).toEqual([
        { sequence: 1, preparedContext: "prepared:agent-auto" },
      ]),
    );
    expect(getPreparedContext).toHaveBeenCalledWith(
      "agent-auto",
      expect.objectContaining({ id: listenerOne }),
    );
    expect(
      await runtime.getPendingLiveEventContexts("agent-next"),
    ).toHaveLength(1);

    bridge.emit(
      triggeredOccurrence("00000000-0000-4000-8000-000000000122", 2, {
        state: "none",
      }),
    );
    expect(runtime.getState(eventOne)?.latestState).toEqual({
      kind: "track.triggered_clip_changed",
      state: { state: "none" },
    });
    expect(
      runtime.getState(eventOne)?.history.map(({ sequence }) => sequence),
    ).toEqual([1, 2]);
    expect(delivered).toEqual([
      { sequence: 1, preparedContext: "prepared:agent-auto" },
    ]);
    expect(
      await runtime.getPendingLiveEventContexts("agent-next"),
    ).toHaveLength(1);
    expect(
      telemetry.find(
        ({ name, attributes }) =>
          name === "live-event.runtime.skipped" &&
          attributes.reason === "non-actionable-trigger-reset",
      ),
    ).toMatchObject({
      outcome: "cancelled",
      liveEventId: eventOne,
      attributes: { sequence: 2 },
    });

    bridge.emit(
      triggeredOccurrence("00000000-0000-4000-8000-000000000123", 3, {
        state: "stop",
      }),
    );
    await vi.waitFor(() =>
      expect(delivered).toEqual([
        { sequence: 1, preparedContext: "prepared:agent-auto" },
        { sequence: 3, preparedContext: "prepared:agent-auto" },
      ]),
    );
    expect(
      await runtime.getPendingLiveEventContexts("agent-next"),
    ).toHaveLength(2);
  });

  it("keeps only latest continuous next-prompt context", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    runtime.setConfiguration(
      [definition(eventOne, "parameter.value_changed")],
      [binding("agent", listener(listenerOne, eventOne, "next-prompt"))],
    );
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    bridge.emit(
      occurrence(
        "00000000-0000-4000-8000-000000000101",
        eventOne,
        1,
        "parameter.value_changed",
      ),
    );
    bridge.emit(
      occurrence(
        "00000000-0000-4000-8000-000000000102",
        eventOne,
        2,
        "parameter.value_changed",
      ),
    );
    expect(
      (await runtime.getPendingLiveEventContexts("agent")).map(
        ({ occurrence: item }) => item.sequence,
      ),
    ).toEqual([2]);
  });

  it("settles continuous automatic turns and preserves discrete order while busy", async () => {
    vi.useFakeTimers();
    try {
      const bridge = new FakeBridge();
      const runtime = new DefaultLiveEventRuntime({
        bridge,
        continuousSettleMs: 50,
      });
      runtime.setConfiguration(
        [definition(eventOne, "parameter.value_changed"), definition(eventTwo)],
        [
          binding("agent", listener(listenerOne, eventOne, "automatic")),
          binding("agent", listener(listenerTwo, eventTwo, "automatic")),
        ],
      );
      runtime.setActiveAgentInstances(["agent"]);
      await runtime.start();
      const delivered: number[] = [];
      let release: (() => void) | undefined;
      runtime.setDeliveryService({
        enqueueLiveEventTurn: async ({ occurrence: item }) => {
          delivered.push(item.sequence);
          if (item.sequence === 10) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return "ok";
        },
      });
      bridge.emit(
        occurrence("00000000-0000-4000-8000-000000000110", eventTwo, 10),
      );
      bridge.emit(
        occurrence("00000000-0000-4000-8000-000000000111", eventTwo, 11),
      );
      bridge.emit(
        occurrence("00000000-0000-4000-8000-000000000112", eventTwo, 12),
      );
      bridge.emit(
        occurrence(
          "00000000-0000-4000-8000-000000000101",
          eventOne,
          1,
          "parameter.value_changed",
        ),
      );
      bridge.emit(
        occurrence(
          "00000000-0000-4000-8000-000000000102",
          eventOne,
          2,
          "parameter.value_changed",
        ),
      );
      await vi.advanceTimersByTimeAsync(50);
      expect(delivered).toEqual([10]);
      release!();
      await vi.waitFor(() => expect(delivered).toEqual([10, 11, 12, 2]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("cascades deletion and reconciles current truth without triggering", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    runtime.setConfiguration(
      [definition()],
      [binding("agent", listener(listenerOne, eventOne, "next-prompt"))],
    );
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000101", eventOne, 1),
    );
    bridge.statuses = [
      {
        eventId: eventOne,
        status: "resolved",
        subscription: {
          eventId: eventOne,
          kind: "track.playing_clip_changed",
          target: { trackReference, track: { name: "Keys" } },
          resolution: {
            status: "resolved",
            liveSetId: "project",
            trackReference,
            track: { name: "Keys" },
          },
          state: { state: "arrangement" },
        },
      },
    ];
    bridge.reconciliationListener?.({
      reason: "sequence-gap",
      expectedSequence: 2,
      receivedSequence: 3,
    });
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000103", eventOne, 3),
    );
    await vi.waitFor(() =>
      expect(runtime.getState(eventOne)?.latestState).toEqual({
        kind: "track.playing_clip_changed",
        state: { state: "arrangement" },
      }),
    );
    expect(await runtime.getPendingLiveEventContexts("agent")).toHaveLength(1);

    runtime.setConfiguration([], []);
    await vi.waitFor(() => expect(bridge.unsubscribed).toContain(eventOne));
    expect(runtime.getState(eventOne)).toBeUndefined();
    expect(await runtime.getPendingLiveEventContexts("agent")).toEqual([]);
  });

  it("continues automatic delivery after one listener fails", async () => {
    const bridge = new FakeBridge();
    const telemetry: TelemetryEventEnvelope[] = [];
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });
    runtime.setConfiguration(
      [definition()],
      [binding("agent", listener(listenerOne, eventOne, "automatic"))],
    );
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    const delivered: number[] = [];
    runtime.setDeliveryService({
      enqueueLiveEventTurn: async ({ occurrence: item }) => {
        delivered.push(item.sequence);
        if (item.sequence === 1) throw new Error("failed");
        return "ok";
      },
    });
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000101", eventOne, 1),
    );
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000102", eventOne, 2),
    );
    await vi.waitFor(() => expect(delivered).toEqual([1, 2]));
    expect(
      telemetry.find(({ name }) => name === "live-event.delivery.failed"),
    ).toMatchObject({ outcome: "failure", level: "error" });
    const completed = telemetry.find(
      ({ name }) => name === "live-event.delivery.completed",
    );
    const acknowledged = telemetry.find(
      ({ name }) => name === "live-event.delivery.acknowledged",
    );
    expect(completed).toMatchObject({ outcome: "success" });
    expect(acknowledged?.trace?.spanId).toBe(completed?.trace?.spanId);
  });

  it("deactivates the old subscription when an edited target is unresolved", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    runtime.setConfiguration([definition()], []);
    await runtime.start();
    expect(bridge.subscribed).toHaveLength(1);

    const edited = definition();
    if (edited.kind !== "track.playing_clip_changed") {
      throw new Error("Expected a track event definition");
    }
    runtime.setConfiguration(
      [
        {
          ...edited,
          target: { track: { name: "Missing", occurrence: 0 } },
          updatedAt: "2026-08-29T18:01:00.000Z",
        },
      ],
      [],
    );

    await vi.waitFor(() => expect(bridge.unsubscribed).toContain(eventOne));
    expect(runtime.getState(eventOne)?.resolution.status).toBe("unresolved");
  });

  it("retries deactivation when unsubscribing an unresolved edit fails", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    const edited = definition();
    if (edited.kind !== "track.playing_clip_changed") {
      throw new Error("Expected a track event definition");
    }
    const unresolvedEdit = {
      ...edited,
      target: { track: { name: "Missing", occurrence: 0 } },
      updatedAt: "2026-08-29T18:01:00.000Z",
    };
    runtime.setConfiguration([definition()], []);
    await runtime.start();
    bridge.unsubscribeFailures = 1;

    runtime.setConfiguration([unresolvedEdit], []);
    await vi.waitFor(() => expect(bridge.unsubscribed).toHaveLength(1));
    runtime.setConfiguration([unresolvedEdit], []);

    await vi.waitFor(() => expect(bridge.unsubscribed).toHaveLength(2));
  });

  it("discards queued deliveries when listener settings change", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({ bridge });
    runtime.setConfiguration(
      [definition()],
      [binding("agent", listener(listenerOne, eventOne, "automatic", "Old"))],
    );
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    const delivered: number[] = [];
    let release: (() => void) | undefined;
    runtime.setDeliveryService({
      enqueueLiveEventTurn: async ({ occurrence: item }) => {
        delivered.push(item.sequence);
        if (item.sequence === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return "ok";
      },
    });
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000101", eventOne, 1),
    );
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000102", eventOne, 2),
    );

    runtime.setConfiguration(
      [definition()],
      [binding("agent", listener(listenerOne, eventOne, "next-prompt", "New"))],
    );
    bridge.emit(
      occurrence("00000000-0000-4000-8000-000000000103", eventOne, 3),
    );
    release!();

    await vi.waitFor(() => expect(delivered).toEqual([1]));
    expect(
      (await runtime.getPendingLiveEventContexts("agent")).map(
        ({ occurrence: item }) => item.sequence,
      ),
    ).toEqual([3]);
  });

  it("bounds queued automatic discrete occurrences", async () => {
    const bridge = new FakeBridge();
    const runtime = new DefaultLiveEventRuntime({
      bridge,
      automaticDiscreteLimit: 2,
    });
    runtime.setConfiguration(
      [definition()],
      [binding("agent", listener(listenerOne, eventOne, "automatic"))],
    );
    runtime.setActiveAgentInstances(["agent"]);
    await runtime.start();
    const delivered: number[] = [];
    let release: (() => void) | undefined;
    runtime.setDeliveryService({
      enqueueLiveEventTurn: async ({ occurrence: item }) => {
        delivered.push(item.sequence);
        if (item.sequence === 1) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return "ok";
      },
    });
    for (const sequence of [1, 2, 3, 4]) {
      bridge.emit(
        occurrence(
          `00000000-0000-4000-8000-${String(100 + sequence).padStart(12, "0")}`,
          eventOne,
          sequence,
        ),
      );
    }
    release!();

    await vi.waitFor(() => expect(delivered).toEqual([1, 3, 4]));
  });
});
