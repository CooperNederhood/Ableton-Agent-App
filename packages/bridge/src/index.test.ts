import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

import { afterEach, describe, expect, it } from "vitest";

import {
  InMemoryEventPublisher,
  PRODUCT_VERSIONS,
  type AppEvent,
} from "@ableton-agent/shared";
import {
  registerCorrelationContext,
  unregisterCorrelationContext,
  withCorrelation,
} from "@ableton-agent/correlation";
import {
  telemetryEventEnvelopeSchema,
  type TelemetryEventEnvelope,
} from "@ableton-agent/observability";
import { PROTOCOL_VERSION } from "@ableton-agent/protocol";

import {
  AbletonBridgeService,
  type AbletonLiveEvent,
  type AbletonLiveSetSaveEvent,
} from "./index.js";

const token = "test-token-that-is-at-least-thirty-two-characters";
let simulator: ChildProcessWithoutNullStreams | undefined;

async function startSimulator(
  expectedToken = token,
  options: {
    delayCommand?: string;
    delayMs?: number;
    emitSaveEvent?: boolean;
    listeningFixture?: boolean;
    sessionLaunchTimeoutFixture?: boolean;
  } = {},
): Promise<number> {
  const args = [
    "remote-script/simulator.py",
    "--token",
    expectedToken,
    ...(options.delayCommand === undefined
      ? []
      : ["--delay-command", options.delayCommand]),
    ...(options.delayMs === undefined
      ? []
      : ["--delay-ms", String(options.delayMs)]),
    ...(options.emitSaveEvent === true ? ["--emit-save-event"] : []),
    ...(options.listeningFixture === true ? ["--listening-fixture"] : []),
    ...(options.sessionLaunchTimeoutFixture === true
      ? ["--session-launch-timeout-fixture"]
      : []),
  ];
  simulator = spawn("python3", args, {
    cwd: new URL("../../..", import.meta.url),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: simulator.stdout });
  const line = await new Promise<string>((resolve, reject) => {
    lines.once("line", resolve);
    simulator?.once("error", reject);
    simulator?.once("exit", (code) => {
      reject(new Error(`Simulator exited before startup with code ${code}`));
    });
  });
  lines.close();
  return (JSON.parse(line) as { port: number }).port;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(() => {
  simulator?.kill();
  simulator = undefined;
});

describe("AbletonBridgeService", () => {
  it("reads complete loaded Arrangement MIDI through the traced read-only subrange boundary", async () => {
    const port = await startSimulator();
    const telemetry: TelemetryEventEnvelope[] = [];
    const requests: string[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      port,
      events: new InMemoryEventPublisher(),
      telemetry: { enqueue: (event) => telemetry.push(event) },
      onRequest: (request) => requests.push(request.command),
    });
    await service.start();
    try {
      const { track } = await service.createTrack({
        kind: "midi",
        name: "Inspection",
      });
      const target = {
        index: track.index,
        expectedReference: track.reference,
        expectedName: track.name,
      };
      const { clip } = await service.createArrangementMidiClip({
        ...target,
        startTime: 16,
        length: 16,
        name: "Loaded MIDI",
      });
      const notes = [
        { pitch: 60, startTime: 1, duration: 0.5, velocity: 100, mute: false },
      ];
      await service.replaceArrangementMidiNotes({
        ...target,
        expectedClipReference: clip.reference,
        expectedStartTime: 16,
        allowPerNoteExpressionLoss: false,
        notes,
      });
      const snapshot = await service.inspectSession();
      const baselineRequests = requests.length;
      const params = {
        schemaVersion: 1 as const,
        queryId: "10000000-0000-4000-8000-000000000073",
        track: { kind: "regular" as const, ...target },
        range: { startBeat: 20, endBeat: 24 },
      };
      const result = await withCorrelation(
        {
          traceId: params.queryId,
          correlationId: "arrangement-midi-read",
          causationId: "midi-source-admission",
        },
        () => service.inspectArrangementListeningSource(params),
      );
      expect(requests.slice(baselineRequests)).toEqual([
        "listening.inspect_arrangement_source",
      ]);
      expect(result.range).toEqual(params.range);
      expect(result.clips).toHaveLength(1);
      expect(result.clips[0]).toMatchObject({
        clipId: clip.reference,
        startBeat: 16,
        endBeat: 32,
        filePath: null,
        midi: { notes, totalNotes: 1, offset: 0, truncated: false },
      });
      expect(result.instrumentChain).toMatchObject({
        before: { devices: [], total: 0 },
        devices: [],
        after: { devices: [], total: 0 },
      });
      expect(await service.inspectSession()).toEqual(snapshot);
      const events = telemetry.filter(
        (event) =>
          event.attributes.command === "listening.inspect_arrangement_source",
      );
      expect(events.map((event) => event.name)).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.completed",
      ]);
      expect(
        events.every(
          (event) =>
            event.trace?.traceId === params.queryId &&
            event.correlationId === "arrangement-midi-read" &&
            event.causationId === "midi-source-admission",
        ),
      ).toBe(true);
    } finally {
      await service.stop();
    }
  });

  it("reads exact Arrangement ranges through the authenticated read-only traced boundary", async () => {
    const port = await startSimulator(token, { listeningFixture: true });
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      port,
      events: new InMemoryEventPublisher(),
      telemetry: { enqueue: (event) => telemetry.push(event) },
    });
    await service.start();
    try {
      const snapshot = await service.inspectSession();
      const track = snapshot.tracks[0]!;
      const params = {
        schemaVersion: 1 as const,
        queryId: "10000000-0000-4000-8000-000000000063",
        track: {
          kind: "regular" as const,
          index: track.index,
          expectedReference: track.reference,
          expectedName: track.name,
        },
        range: { startBeat: 0, endBeat: 8 },
      };
      const result = await withCorrelation(
        {
          traceId: params.queryId,
          correlationId: "arrangement-read",
          causationId: "source-admission",
        },
        () => service.inspectArrangementListeningSource(params),
      );
      expect(result.range).toEqual(params.range);
      expect(result.clips).toHaveLength(1);
      expect(result.evidence).toBe("message-rate-only");
      expect(await service.inspectSession()).toEqual(snapshot);
      const events = telemetry.filter(
        (event) =>
          event.attributes.command === "listening.inspect_arrangement_source",
      );
      expect(events.map((event) => event.name)).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.completed",
      ]);
      expect(
        events.every(
          (event) =>
            event.trace?.traceId === params.queryId &&
            event.correlationId === "arrangement-read" &&
            event.causationId === "source-admission",
        ),
      ).toBe(true);
      await expect(
        service.inspectArrangementListeningSource({
          ...params,
          track: { ...params.track, expectedName: "Wrong" },
        }),
      ).rejects.toThrow();
      const controller = new AbortController();
      controller.abort();
      await expect(
        service.inspectArrangementListeningSource(params, {
          signal: controller.signal,
        }),
      ).rejects.toThrow();
    } finally {
      await service.stop();
    }
  });
  const cancellableSourceParams = {
    schemaVersion: 1 as const,
    queryId: "10000000-0000-4000-8000-000000000063",
    target: {
      view: "session" as const,
      track: {
        kind: "regular" as const,
        index: 0,
        expectedReference: "10000000-0000-4000-8000-000000000064",
        expectedName: "Track",
      },
      sceneIndex: 0,
      expectedClipReference: "10000000-0000-4000-8000-000000000065",
      expectedClipName: "Clip",
    },
  };

  it("never dispatches a caller-cancelled queued Session request", async () => {
    const port = await startSimulator(token, {
      delayCommand: "system.ping",
      delayMs: 100,
    });
    const telemetry: TelemetryEventEnvelope[] = [];
    const requests: string[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      telemetry: { enqueue: (event) => telemetry.push(event) },
      onRequest: (request) => requests.push(request.command),
    });
    await service.start();
    try {
      const blocker = service.ping();
      const controller = new AbortController();
      const pending = service.inspectSessionListeningSource(
        cancellableSourceParams,
        { signal: controller.signal },
      );
      const rejected = expect(pending).rejects.toMatchObject({
        code: "conflict",
        retryable: false,
        details: { mutated: false, dispatchState: "cancelled-before-dispatch" },
      });
      controller.abort();
      await blocker;
      await rejected;
      expect(requests).not.toContain("listening.inspect_session_source");
      expect(
        telemetry
          .filter(
            (event) =>
              event.attributes.command === "listening.inspect_session_source",
          )
          .map((event) => event.name),
      ).toEqual(["bridge.request.queued", "bridge.request.cancelled"]);
    } finally {
      await service.stop();
    }
  });

  it("rechecks Session cancellation immediately before committing dispatch", async () => {
    const port = await startSimulator();
    const controller = new AbortController();
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      telemetry: { enqueue: (event) => telemetry.push(event) },
      onRequest: (request) => {
        if (request.command === "listening.inspect_session_source")
          controller.abort();
      },
    });
    await service.start();
    try {
      await expect(
        service.inspectSessionListeningSource(cancellableSourceParams, {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { mutated: false },
      });
      expect(
        telemetry.some(
          (event) =>
            event.attributes.command === "listening.inspect_session_source" &&
            event.name === "bridge.request.dispatched",
        ),
      ).toBe(false);
    } finally {
      await service.stop();
    }
  });

  it("does not claim a Session request was prevented after dispatch", async () => {
    const port = await startSimulator(token, {
      delayCommand: "listening.inspect_session_source",
      delayMs: 100,
    });
    const controller = new AbortController();
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      telemetry: { enqueue: (event) => telemetry.push(event) },
    });
    await service.start();
    try {
      const pending = service.inspectSessionListeningSource(
        cancellableSourceParams,
        { signal: controller.signal },
      );
      const rejected = expect(pending).rejects.toMatchObject({
        code: "stale_reference",
      });
      await waitFor(() =>
        telemetry.some(
          (event) =>
            event.attributes.command === "listening.inspect_session_source" &&
            event.name === "bridge.request.dispatched",
        ),
      );
      controller.abort();
      await rejected;
      expect(
        telemetry
          .filter(
            (event) =>
              event.attributes.command === "listening.inspect_session_source",
          )
          .map((event) => event.name),
      ).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.failed",
      ]);
    } finally {
      await service.stop();
    }
  });

  it("reads exact Session source metadata with traces but no launch authority or mutation", async () => {
    const port = await startSimulator();
    const telemetry: TelemetryEventEnvelope[] = [];
    const requests: string[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      telemetry: { enqueue: (event) => telemetry.push(event) },
      onRequest: (request) => requests.push(request.command),
    });
    await service.start();
    try {
      const snapshot = await service.inspectSession();
      const track = snapshot.tracks[0]!;
      const { clip } = await service.createMidiClip({
        index: track.index,
        expectedReference: track.reference,
        expectedName: track.name,
        sceneIndex: 0,
        length: 4,
        name: "Source",
      });
      const baseline = await service.inspectSession();
      const params = {
        schemaVersion: 1 as const,
        queryId: "10000000-0000-4000-8000-000000000063",
        target: {
          view: "session" as const,
          track: {
            kind: "regular" as const,
            index: track.index,
            expectedReference: track.reference,
            expectedName: track.name,
          },
          sceneIndex: 0,
          expectedClipReference: clip.reference,
          expectedClipName: clip.name,
        },
      };
      const requestCount = requests.length;
      const result = await withCorrelation(
        {
          traceId: "10000000-0000-4000-8000-000000000064",
          correlationId: "session-source-query",
          causationId: "read-only-probe",
        },
        () => service.inspectSessionListeningSource(params),
      );
      expect(result).toMatchObject({
        ...params,
        evidence: "message-rate-only",
        nativeAlignment: "unverified",
        sourceKind: "midi",
        positionUnit: "beats",
        before: { transportPlaying: false, targetPlaying: false },
        settings: { followActionEnabled: null },
      });
      expect(requests.slice(requestCount)).toEqual([
        "listening.inspect_session_source",
      ]);
      const stages = telemetry.filter(
        (event) =>
          event.attributes.command === "listening.inspect_session_source",
      );
      expect(stages.map((event) => event.name)).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.completed",
      ]);
      expect(
        stages.every(
          (event) =>
            event.trace?.traceId === "10000000-0000-4000-8000-000000000064" &&
            event.causationId === "read-only-probe" &&
            event.correlationId === "session-source-query",
        ),
      ).toBe(true);
      expect(stages.at(-1)?.durationMs).toBeGreaterThanOrEqual(0);
      expect(await service.inspectSession()).toEqual(baseline);
      await expect(
        service.inspectSessionListeningSource({
          ...params,
          target: { ...params.target, expectedClipName: "Replaced" },
        }),
      ).rejects.toMatchObject({ code: "stale_reference" });
      expect(
        telemetry.some(
          (event) =>
            event.name === "bridge.request.failed" &&
            event.attributes.command === "listening.inspect_session_source",
        ),
      ).toBe(true);
      const count = requests.length;
      await expect(
        service.inspectSessionListeningSource({
          ...params,
          target: { ...params.target, sceneIndex: 256 },
        }),
      ).rejects.toThrow();
      expect(requests).toHaveLength(count);
    } finally {
      await service.stop();
    }
  });

  it("cancels Session source inspection on shutdown without dispatching playback", async () => {
    const port = await startSimulator(token, {
      delayCommand: "listening.inspect_session_source",
      delayMs: 100,
    });
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      telemetry: { enqueue: (event) => telemetry.push(event) },
    });
    await service.start();
    try {
      const snapshot = await service.inspectSession();
      const track = snapshot.tracks[0]!;
      const result = service.inspectSessionListeningSource({
        schemaVersion: 1,
        queryId: "10000000-0000-4000-8000-000000000063",
        target: {
          view: "session",
          track: {
            kind: "regular",
            index: track.index,
            expectedReference: track.reference,
            expectedName: track.name,
          },
          sceneIndex: 0,
          expectedClipReference: "10000000-0000-4000-8000-000000000065",
          expectedClipName: "Source",
        },
      });
      const settled = Promise.allSettled([result]);
      await waitFor(() =>
        telemetry.some(
          (event) =>
            event.name === "bridge.request.dispatched" &&
            event.attributes.command === "listening.inspect_session_source",
        ),
      );
      await service.stop();
      expect((await settled)[0]?.status).toBe("rejected");
      expect(
        telemetry.some(
          (event) =>
            event.name === "bridge.request.cancelled" &&
            event.attributes.command === "listening.inspect_session_source",
        ),
      ).toBe(true);
    } finally {
      await service.stop();
    }
  });

  it("positions fractional Arrangement playback before arm with fresh readback and correlated mutation lifecycle", async () => {
    const port = await startSimulator(token, { listeningFixture: true });
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      telemetry: { enqueue: (event) => telemetry.push(event) },
    });
    await service.start();
    try {
      expect((await service.getCapabilities()).capabilities).toMatchObject({
        "listening.position_playback": true,
        "listening.start_playback": true,
        "listening.stop_playback": false,
      });
      const inspection = await service.inspectListeningContext({
        schemaVersion: 1,
        bindingQueryId: "10000000-0000-4000-8000-000000000057",
        listeners: [{ canonicalPath: "live_set tracks 0 devices 1" }],
        range: { startBeat: 5.25, endBeat: 9.5 },
      });
      expect(inspection.bindingQueryId).toBe(
        "10000000-0000-4000-8000-000000000057",
      );
      expect(inspection.listeners[0]).toMatchObject({
        sessionOverride: false,
        sourceEvidence: {
          schemaVersion: 1,
          state: "arrangement",
          reason: "track-clear",
          trackBackToArranger: false,
          songBackToArranger: false,
          playingSlotIndex: -1,
          firedSlotIndex: -1,
        },
      });
      const params = {
        schemaVersion: 1 as const,
        mode: "arrangement" as const,
        ownerId: "session",
        passId: "10000000-0000-4000-8000-000000000001",
        expectedLiveSetId: "simulated-live-set",
        expectedProjectRevision: inspection.projectRevision,
        listeners: [inspection.listeners[0]!.binding],
        range: { startBeat: 5.25, endBeat: 9.5 },
      };
      for (const change of [
        { expectedLiveSetId: "another-set" },
        { expectedProjectRevision: inspection.projectRevision + 1 },
      ])
        await expect(
          service.positionListeningPlayback({ ...params, ...change }),
        ).rejects.toMatchObject({ code: "conflict" });
      const read = () =>
        service.inspectListeningContext({
          schemaVersion: 1,
          listeners: params.listeners,
          range: params.range,
        });
      expect((await read()).transport).toMatchObject({
        playing: false,
        currentBeat: 0,
      });
      registerCorrelationContext({
        correlationId: "guarded-position",
        traceId: "11111111-1111-4111-8111-111111111111",
        causationId: "approved-listening",
      });
      expect(
        await withCorrelation("guarded-position", () =>
          service.positionListeningPlayback(params),
        ),
      ).toMatchObject({
        requestedStartBeat: 5.25,
        insertMarkerBeat: 5.25,
        currentBeat: 5.25,
        playing: false,
        sourceOnset: "unverified",
        cleanupPolicy: "leave-running",
        changed: { insertMarker: true, currentPosition: true },
      });
      expect((await read()).transport).toMatchObject({
        playing: false,
        currentBeat: 5.25,
      });
      expect((await service.positionListeningPlayback(params)).changed).toEqual(
        {
          insertMarker: false,
          currentPosition: false,
        },
      );
      const stages = telemetry.filter(
        (event) =>
          event.attributes.command === "listening.position_playback" &&
          event.correlationId === "guarded-position",
      );
      expect(stages.map((event) => event.name)).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.completed",
      ]);
      expect(
        stages.every(
          (event) =>
            event.trace?.traceId === "11111111-1111-4111-8111-111111111111",
        ),
      ).toBe(true);
      await service.startListeningPlayback({
        ...params,
        expectedProjectRevision: (await read()).projectRevision,
      });
      expect((await read()).transport).toMatchObject({
        playing: true,
        currentBeat: 5.25,
      });
      await expect(
        service.positionListeningPlayback(params),
      ).rejects.toMatchObject({
        code: "conflict",
      });
      expect((await read()).transport.playing).toBe(true);
    } finally {
      unregisterCorrelationContext("guarded-position");
      await service.stop();
    }
  });
  it("starts guarded Arrangement playback, leaves it running, and never enables stop ownership", async () => {
    const port = await startSimulator(token, { listeningFixture: true });
    const requests: string[] = [];
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      onRequest: (request) => requests.push(request.command),
      telemetry: {
        enqueue: (event) => {
          telemetry.push(event);
        },
      },
    });
    await service.start();
    try {
      const capabilities = await service.getCapabilities();
      expect(capabilities.capabilities).toMatchObject({
        "listening.start_playback": true,
        "listening.stop_playback": false,
      });
      expect(
        capabilities.capabilityDetails?.["listening.start_playback"]?.evidence,
      ).toBe("public");
      expect(
        capabilities.capabilityDetails?.["listening.start_playback"]
          ?.limitations.length,
      ).toBeGreaterThan(0);
      const context = await service.inspectListeningContext({
        schemaVersion: 1,
        listeners: [{ canonicalPath: "live_set tracks 0 devices 1" }],
        range: { startBeat: 0, endBeat: 8 },
      });
      const requestCount = requests.length;
      const passId = "10000000-0000-4000-8000-000000000001";
      const start = {
        schemaVersion: 1 as const,
        mode: "arrangement" as const,
        ownerId: "session",
        passId,
        expectedLiveSetId: "simulated-live-set",
        expectedProjectRevision: context.projectRevision,
        listeners: [context.listeners[0]!.binding],
        range: { startBeat: 0, endBeat: 8 },
      };
      const deniedStarts: Array<[Partial<typeof start>, string]> = [
        [{ expectedLiveSetId: "changed-set" }, "conflict"],
        [{ expectedProjectRevision: context.projectRevision + 1 }, "conflict"],
        [{ range: { startBeat: 4, endBeat: 8 } }, "conflict"],
        [
          {
            listeners: [
              {
                ...context.listeners[0]!.binding,
                expectedDeviceReference: passId,
              },
            ],
          },
          "stale_reference",
        ],
      ];
      for (const [change, code] of deniedStarts)
        await expect(
          service.startListeningPlayback({ ...start, ...change }),
        ).rejects.toMatchObject({ code });
      expect(
        (
          await service.inspectListeningContext({
            schemaVersion: 1,
            listeners: [context.listeners[0]!.binding],
            range: { startBeat: 0, endBeat: 8 },
          })
        ).transport,
      ).toMatchObject({ playing: false, currentBeat: 0 });
      registerCorrelationContext({
        correlationId: "guarded-start",
        traceId: "11111111-1111-4111-8111-111111111111",
        causationId: "approved-listening",
      });
      expect(
        await withCorrelation("guarded-start", () =>
          service.startListeningPlayback(start),
        ),
      ).toEqual({
        schemaVersion: 1,
        mode: "arrangement",
        cleanupPolicy: "leave-running",
        startedAtBeat: 0,
        sourceOnset: "unverified",
      });
      const stages = telemetry.filter(
        (event) =>
          event.attributes.command === "listening.start_playback" &&
          event.correlationId === "guarded-start",
      );
      expect(stages.map((event) => event.name)).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.completed",
      ]);
      expect(
        stages.every(
          (event) =>
            event.trace?.traceId === "11111111-1111-4111-8111-111111111111",
        ),
      ).toBe(true);
      await expect(service.startListeningPlayback(start)).rejects.toMatchObject(
        { code: "conflict" },
      );
      const afterStartCount = requests.length;
      await expect(
        service.startListeningPlayback({
          ...start,
          mode: "session",
          clip: {
            view: "session",
            track: start.listeners[0]!.track,
            sceneIndex: 0,
            expectedClipReference: passId,
            expectedClipName: "Audio",
          },
        }),
      ).rejects.toMatchObject({ code: "unsupported_capability" });
      const afterSessionCount = requests.length;
      await expect(
        service.stopListeningPlayback({
          schemaVersion: 1,
          ownership: {
            ownerId: "session",
            passId,
            generation: passId,
            liveSetId: "simulated-live-set",
          },
        }),
      ).rejects.toMatchObject({ code: "unsupported_capability" });
      expect(requests.length).toBeGreaterThan(requestCount);
      expect(afterSessionCount).toBe(afterStartCount + 1);
      expect(requests).toHaveLength(afterSessionCount);
      expect(requests).not.toContain("transport.set_playing");
      const running = await service.inspectListeningContext({
        schemaVersion: 1,
        listeners: [context.listeners[0]!.binding],
        range: { startBeat: 0, endBeat: 8 },
      });
      expect(running.transport.playing).toBe(true);
      expect(running.listeners[0]?.sessionOverride).toBe(false);
    } finally {
      unregisterCorrelationContext("guarded-start");
      await service.stop();
    }
  });
  it("independently attests canonical listening paths with per-query trace linkage", async () => {
    const port = await startSimulator(token, { listeningFixture: true });
    const telemetry: TelemetryEventEnvelope[] = [];
    const requests: Array<{
      command: string;
      correlationId?: string;
      params: Readonly<Record<string, unknown>>;
    }> = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      onRequest: (request) => requests.push(request),
      telemetry: {
        enqueue: (event) =>
          telemetry.push(telemetryEventEnvelopeSchema.parse(event)),
      },
    });
    const queryId = "10000000-0000-4000-8000-000000000001";
    const params = {
      schemaVersion: 1 as const,
      bindingQueryId: queryId,
      listeners: [{ canonicalPath: "live_set tracks 0 devices 1" }],
      range: { startBeat: 0, endBeat: 16 },
    };
    await service.start();
    registerCorrelationContext({
      correlationId: "path-binding-query",
      traceId: "11111111-1111-4111-8111-111111111111",
      causationId: "binding-discovery",
    });
    try {
      const result = await withCorrelation("path-binding-query", () =>
        service.inspectListeningContext(params),
      );
      const listener = result.listeners[0]!;
      expect(result.bindingQueryId).toBe(queryId);
      expect(listener.pathAttestation).toEqual({
        schemaVersion: 1,
        source: "remote-script-lom",
        canonicalTrackPath: "live_set tracks 0",
        canonicalDevicePath: "live_set tracks 0 devices 1",
        trackReference: listener.binding.track.expectedReference,
        deviceReference: listener.binding.expectedDeviceReference,
        placement: { kind: "track-device", deviceIndex: 1 },
      });
      expect(listener.binding.expectedClassName).toBe("MxDeviceAudioEffect");
      expect(result.transport.playing).toBe(false);
      expect(requests.at(-1)).toMatchObject({
        correlationId: "path-binding-query",
        params: { bindingQueryId: queryId },
      });
      const stages = telemetry.filter(
        (event) => event.attributes.command === "listening.inspect_context",
      );
      expect(stages.map((event) => event.name)).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.completed",
      ]);
      expect(
        stages.every(
          (event) =>
            event.trace?.traceId === "11111111-1111-4111-8111-111111111111",
        ),
      ).toBe(true);
      for (const [path, code] of [
        ["live_set tracks 0 devices 0", "conflict"],
        ["live_set tracks 0 devices 2", "not_found"],
        [
          "live_set tracks 0 devices 1 chains 0 devices 0",
          "unsupported_capability",
        ],
      ]) {
        await expect(
          service.inspectListeningContext({
            ...params,
            listeners: [{ canonicalPath: path! }],
          }),
        ).rejects.toMatchObject({ code });
      }
      const requestCount = requests.length;
      await expect(
        service.inspectListeningContext({
          ...params,
          listeners: [{ canonicalPath: "live_set this_device" }],
        }),
      ).rejects.toThrow();
      expect(requests).toHaveLength(requestCount);
      expect(
        (await service.inspectListeningContext(params)).transport.playing,
      ).toBe(false);
    } finally {
      unregisterCorrelationContext("path-binding-query");
      await service.stop();
    }
  });
  it("cancels bounded listening inspection and clears its read-only queue on shutdown", async () => {
    const port = await startSimulator(token, {
      listeningFixture: true,
      delayCommand: "listening.inspect_context",
      delayMs: 100,
    });
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      telemetry: {
        enqueue: (event) =>
          telemetry.push(telemetryEventEnvelopeSchema.parse(event)),
      },
    });
    await service.start();
    const snapshot = await service.inspectSession();
    const track = snapshot.tracks[0]!;
    const devices = await service.inspectDevices({
      index: 0,
      expectedReference: track.reference,
      expectedName: track.name,
      offset: 0,
      limit: 32,
    });
    const device = devices.devices.find(
      (item) => item.className === "MxDeviceAudioEffect",
    )!;
    const params = {
      schemaVersion: 1 as const,
      listeners: [
        {
          track: {
            kind: "regular" as const,
            index: 0,
            expectedReference: track.reference,
            expectedName: track.name,
          },
          deviceIndex: device.index,
          expectedDeviceReference: device.reference,
          expectedDeviceName: device.name,
          expectedClassName: device.className,
        },
      ],
      range: { startBeat: 0, endBeat: 8 },
    };
    const results = Promise.allSettled([
      service.inspectListeningContext(params),
      service.inspectListeningContext(params),
    ]);
    try {
      await waitFor(
        () =>
          telemetry.filter(
            (event) =>
              event.name === "bridge.request.queued" &&
              event.attributes.command === "listening.inspect_context",
          ).length === 2,
      );
      await service.stop();
      expect(
        (await results).every((result) => result.status === "rejected"),
      ).toBe(true);
      expect(
        telemetry.filter(
          (event) =>
            event.name === "bridge.request.cancelled" &&
            event.attributes.command === "listening.inspect_context",
        ),
      ).toHaveLength(2);
    } finally {
      await service.stop();
    }
  });
  it("inspects bounded listening context with truthful clip identity and inherited traces", async () => {
    const port = await startSimulator(token, { listeningFixture: true });
    const telemetry: TelemetryEventEnvelope[] = [];
    const requests: Array<{ command: string; correlationId?: string }> = [];
    const events = new InMemoryEventPublisher();
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events,
      port,
      onRequest: (request) => requests.push(request),
      telemetry: {
        enqueue: (event) =>
          telemetry.push(telemetryEventEnvelopeSchema.parse(event)),
      },
    });
    await service.start();
    try {
      const snapshot = await service.inspectSession();
      const track = snapshot.tracks[0]!;
      const devices = await service.inspectDevices({
        index: 0,
        expectedReference: track.reference,
        expectedName: track.name,
        offset: 0,
        limit: 32,
      });
      const device = devices.devices.find(
        (item) => item.className === "MxDeviceAudioEffect",
      )!;
      const params = {
        schemaVersion: 1 as const,
        listeners: [
          {
            track: {
              kind: "regular" as const,
              index: 0,
              expectedReference: track.reference,
              expectedName: track.name,
            },
            deviceIndex: device.index,
            expectedDeviceReference: device.reference,
            expectedDeviceName: device.name,
            expectedClassName: device.className,
          },
        ],
        range: { startBeat: 0, endBeat: 16 },
        maxParameters: 1,
      };
      registerCorrelationContext({
        correlationId: "listening-inspection",
        traceId: "11111111-1111-4111-8111-111111111111",
        causationId: "approved-listening",
      });
      const context = await withCorrelation("listening-inspection", () =>
        service.inspectListeningContext(params),
      );
      unregisterCorrelationContext("listening-inspection");
      expect(context.transport).toMatchObject({
        playing: false,
        safeToStart: true,
        recording: { recordMode: false, sessionRecord: false },
      });
      expect(context.listeners[0]).toMatchObject({
        verified: true,
        canonicalPath: "live_set tracks 0 devices 1",
        dependenciesTruncated: true,
        fingerprint: { completeness: "unknown" },
        clips: [
          {
            target: {
              view: "arrangement",
              expectedClipName: "Listening Source",
            },
            interval: { startBeat: 0, endBeat: 8 },
            activity: "inactive",
            fingerprint: { completeness: "unknown" },
          },
        ],
      });
      const stages = telemetry.filter(
        (event) => event.attributes.command === "listening.inspect_context",
      );
      expect(stages.map((event) => event.name)).toEqual([
        "bridge.request.queued",
        "bridge.request.dispatched",
        "bridge.request.completed",
      ]);
      expect(
        stages.every(
          (event) =>
            event.trace?.traceId === "11111111-1111-4111-8111-111111111111",
        ),
      ).toBe(true);
      expect(stages.at(-1)).toMatchObject({
        causationId: "approved-listening",
      });
      expect(stages.at(-1)?.durationMs).toBeGreaterThanOrEqual(0);
      expect(requests.at(-1)).toMatchObject({
        command: "listening.inspect_context",
        correlationId: "listening-inspection",
      });
      const count = requests.length;
      await expect(
        service.inspectListeningContext({ ...params, maxClips: 65 }),
      ).rejects.toThrow();
      expect(requests).toHaveLength(count);
      await expect(
        service.inspectListeningContext({
          ...params,
          listeners: [{ ...params.listeners[0]!, expectedDeviceName: "Moved" }],
        }),
      ).rejects.toMatchObject({ code: "stale_reference" });
      expect(
        telemetry.some(
          (event) =>
            event.name === "bridge.request.failed" &&
            event.attributes.command === "listening.inspect_context",
        ),
      ).toBe(true);
      await service.executeRecordingOperation({
        action: "set-arrangement-record",
        enabled: true,
      });
      expect(
        (await service.inspectListeningContext(params)).transport.safeToStart,
      ).toBe(false);
      await service.executeRecordingOperation({
        action: "set-arrangement-record",
        enabled: false,
      });
      await service.setPlaying(true);
      expect(
        (await service.inspectListeningContext(params)).listeners[0]?.clips[0]
          ?.activity,
      ).toBe("active");
      await service.setPlaying(false);
    } finally {
      unregisterCorrelationContext("listening-inspection");
      await service.stop();
    }
  });
  it("validates and publishes identity-complete Live Set save events", async () => {
    const port = await startSimulator(token, { emitSaveEvent: true });
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      eventSubscriptions: ["live_set.save_observed"],
    });
    const saves: AbletonLiveSetSaveEvent[] = [];
    service.subscribeLiveSetSaves((event) => saves.push(event));
    await service.start();
    await waitFor(() => saves.length === 1);

    expect(saves[0]).toMatchObject({
      event: "live_set.save_observed",
      sequence: 0,
      projectRevision: 0,
      payload: {
        liveSetId: "simulated-live-set",
        liveSetName: "Simulator Set",
        saved: true,
        fileModifiedTimeNs: "1700000000000000000",
        fileSizeBytes: 4096,
        firstSave: false,
      },
    });
    expect(saves[0]?.payload).not.toHaveProperty("filePath");
    await service.stop();
  });

  it("negotiates capabilities and sends ping across the Python protocol", async () => {
    const port = await startSimulator();
    const requests: {
      requestId: string;
      correlationId?: string;
      command: string;
      params: Readonly<Record<string, unknown>>;
    }[] = [];
    const responses: Array<{
      requestId: string;
      correlationId?: string;
      command: string;
      durationMs: number;
      ok: boolean;
      result?: unknown;
    }> = [];
    const telemetry: TelemetryEventEnvelope[] = [];
    const events = new InMemoryEventPublisher();
    const appEvents: AppEvent[] = [];
    events.subscribe((event) => appEvents.push(event));
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events,
      port,
      onRequest: (request) => requests.push(request),
      onResponse: (response) => responses.push(response),
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });

    expect(service.getCurrentLiveSetId()).toBeUndefined();
    await service.start();
    expect(service.getCurrentLiveSetId()).toBe("simulated-live-set");

    expect(await service.getStatus()).toEqual({
      state: "connected",
      liveVersion: "11.3-simulator",
      remoteScriptVersion: PRODUCT_VERSIONS.remoteScript,
      liveSetId: "simulated-live-set",
      liveSetName: "Simulated Set",
      saved: false,
    });
    await expect(service.getCapabilities()).resolves.toMatchObject({
      selectedProtocolVersion: PROTOCOL_VERSION,
      capabilities: {
        "system.ping": true,
        "transport.set_tempo": true,
        "transport.set_playing": true,
        "transport.inspect_arrangement": true,
        "transport.set_arrangement_loop": true,
        "transport.create_cue_point": true,
        "transport.delete_cue_point": true,
        "tracks.create": true,
        "tracks.delete": true,
        "tracks.rename": true,
        "tracks.set_mixer": true,
        "devices.inspect": true,
        "devices.inspect_parameters": true,
        "devices.inspect_rack_chains": true,
        "devices.inspect_rack_chain_devices": true,
        "devices.inspect_drum_rack_pads": true,
        "devices.inspect_drum_pad_chains": true,
        "devices.inspect_drum_pad_chain_devices": true,
        "devices.inspect_chain_mixer": true,
        "devices.find_position": true,
        "devices.move": true,
        "devices.set_chain_properties": true,
        "devices.set_chain_mixer": true,
        "devices.set_enabled": true,
        "devices.set_parameter": true,
        "browser.inspect_roots": true,
        "browser.inspect_children": true,
        "browser.search": true,
        "browser.load_item": true,
        "clips.create_midi": true,
        "clips.replace_notes": true,
        "clips.launch": true,
        "clips.duplicate": true,
        "clips.delete": true,
        "clips.set_properties": true,
        "arrangement.create_midi_clip": true,
        "arrangement.duplicate_clip": true,
        "arrangement.fill_region": true,
        "arrangement.set_clip_properties": true,
      },
    });
    const upstreamTraceId = "00000000-0000-4000-8000-000000000001";
    const toolSpanId = "00000000-0000-4000-8000-000000000002";
    registerCorrelationContext({
      correlationId: "tool-call-123",
      traceId: upstreamTraceId,
      parentSpanId: toolSpanId,
      causationId: "turn-123",
      liveSetId: "live-set-123",
      liveProjectId: "live-project-123",
      sessionId: "session-123",
      activeAgentId: "agent-123",
      liveEventId: "event-123",
      toolName: "ableton_session",
      operationId: "session.connection_status",
      action: "connection-status",
    });
    await expect(
      withCorrelation("tool-call-123", () => service.ping()),
    ).resolves.toEqual({ pong: true });
    unregisterCorrelationContext("tool-call-123");
    const pingRequest = requests.find(
      (request) => request.correlationId === "tool-call-123",
    );
    expect(pingRequest).toMatchObject({
      correlationId: "tool-call-123",
      command: "system.ping",
      params: {},
    });
    expect(typeof pingRequest?.requestId).toBe("string");
    expect(
      responses.find((response) => response.correlationId === "tool-call-123"),
    ).toMatchObject({
      requestId: pingRequest?.requestId,
      command: "system.ping",
      ok: true,
      result: { pong: true },
    });
    const tracedRequest = telemetry.find(
      ({ name, correlationId }) =>
        name === "bridge.request.dispatched" &&
        correlationId === "tool-call-123",
    );
    const tracedResponse = telemetry.find(
      ({ name, correlationId }) =>
        name === "bridge.request.completed" &&
        correlationId === "tool-call-123",
    );
    expect(tracedRequest?.attributes).toMatchObject({
      requestId: pingRequest?.requestId,
      command: "system.ping",
      correlationId: "tool-call-123",
      operationId: "session.connection_status",
      action: "connection-status",
    });
    expect(tracedResponse).toMatchObject({
      outcome: "success",
      correlationId: "tool-call-123",
      causationId: "turn-123",
      liveSetId: "live-set-123",
      liveProjectId: "live-project-123",
      sessionId: "session-123",
      activeAgentId: "agent-123",
      liveEventId: "event-123",
      toolName: "ableton_session",
      trace: {
        traceId: upstreamTraceId,
        spanId: tracedRequest?.trace?.spanId,
        parentSpanId: toolSpanId,
      },
    });
    expect(tracedResponse?.attributes).toMatchObject({
      operationId: "session.connection_status",
      action: "connection-status",
    });
    expect(tracedResponse?.trace?.spanId).toBe(tracedRequest?.trace?.spanId);
    expect(tracedResponse?.durationMs).toBeGreaterThanOrEqual(0);
    await expect(service.inspectSession()).resolves.toMatchObject({
      tempo: 120,
      trackCount: 2,
      tracks: [{ name: "Drums" }, { name: "Bass" }],
    });
    await expect(service.setTempo(132)).resolves.toEqual({
      beforeTempo: 120,
      afterTempo: 132,
      verified: true,
    });
    expect(appEvents).toContainEqual(
      expect.objectContaining({
        type: "ableton.project_mutated",
        command: "transport.set_tempo",
      }),
    );
    await expect(service.setPlaying(true)).resolves.toEqual({
      beforeIsPlaying: false,
      afterIsPlaying: true,
      verified: true,
    });
    const initialTransport = await service.inspectArrangementTransport({
      offset: 1,
      limit: 1,
    });
    expect(initialTransport).toMatchObject({
      loop: { enabled: false, start: 0, length: 16 },
      totalCuePoints: 2,
      cuePoints: [{ name: "Verse", time: 16 }],
    });
    await expect(
      service.setArrangementLoop({
        enabled: true,
        start: 8,
        length: 16,
      }),
    ).resolves.toEqual({
      before: { enabled: false, start: 0, length: 16 },
      after: { enabled: true, start: 8, length: 16 },
      verified: true,
    });
    await expect(service.setPlaying(false)).resolves.toEqual({
      beforeIsPlaying: true,
      afterIsPlaying: false,
      verified: true,
    });
    const createdCuePoint = await service.createCuePoint({
      time: 32,
      name: "Chorus",
    });
    expect(createdCuePoint).toMatchObject({
      cuePoint: { name: "Chorus", time: 32 },
      beforeCuePointCount: 2,
      afterCuePointCount: 3,
      verified: true,
    });
    const transportAfterCreate = await service.inspectArrangementTransport({
      offset: 2,
      limit: 1,
    });
    expect(transportAfterCreate).toMatchObject({
      loop: { enabled: true, start: 8, length: 16 },
      cuePoints: [
        {
          reference: createdCuePoint.cuePoint.reference,
          name: "Chorus",
          time: 32,
        },
      ],
      totalCuePoints: 3,
    });
    await expect(
      service.deleteCuePoint({
        expectedReference: createdCuePoint.cuePoint.reference,
        expectedName: "Wrong",
        expectedTime: 32,
      }),
    ).rejects.toMatchObject({ code: "stale_reference" });
    await expect(
      service.deleteCuePoint({
        expectedReference: createdCuePoint.cuePoint.reference,
        expectedName: "Chorus",
        expectedTime: 32,
      }),
    ).resolves.toMatchObject({
      beforeCuePointCount: 3,
      afterCuePointCount: 2,
      verified: true,
    });
    await expect(
      service.createTrack({ kind: "audio", name: "Vocals" }),
    ).resolves.toMatchObject({
      beforeTrackCount: 2,
      afterTrackCount: 3,
      track: { index: 2, name: "Vocals", kind: "audio" },
      verified: true,
    });
    const snapshot = await service.inspectSession();
    const bass = snapshot.tracks.find((track) => track.name === "Bass");
    expect(bass).toBeDefined();
    await expect(
      service.deleteTrack({
        index: 1,
        expectedReference: bass?.reference ?? "",
        expectedName: "Bass",
        expectedKind: "midi",
      }),
    ).resolves.toEqual({
      beforeTrackCount: 3,
      afterTrackCount: 2,
      track: {
        index: 1,
        reference: bass?.reference,
        name: "Bass",
        kind: "midi",
      },
      verified: true,
    });
    const afterDelete = await service.inspectSession();
    const drums = afterDelete.tracks.find((track) => track.name === "Drums");
    expect(drums).toBeDefined();
    await expect(
      service.renameTrack({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Drums",
        name: "Main Drums",
      }),
    ).resolves.toEqual({
      reference: drums?.reference,
      index: 0,
      beforeName: "Drums",
      afterName: "Main Drums",
      verified: true,
    });
    await expect(
      service.setTrackMixer({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        isMuted: true,
        volume: 0.65,
        pan: 0.2,
      }),
    ).resolves.toMatchObject({
      reference: drums?.reference,
      index: 0,
      before: { isMuted: false, volume: 0.85, pan: 0 },
      after: { isMuted: true, volume: 0.65, pan: 0.2 },
      verified: true,
    });
    const devices = await service.inspectDevices({
      index: 0,
      expectedReference: drums?.reference ?? "",
      expectedName: "Main Drums",
      offset: 0,
      limit: 1,
    });
    expect(devices).toMatchObject({
      total: 1,
      devices: [
        {
          name: "Drum Rack",
          enabled: true,
          parameterCount: 3,
        },
      ],
    });
    const device = devices.devices[0];
    expect(device).toBeDefined();
    const parameters = await service.inspectDeviceParameters({
      index: 0,
      expectedReference: drums?.reference ?? "",
      expectedName: "Main Drums",
      deviceIndex: device?.index ?? 0,
      expectedDeviceReference: device?.reference ?? "",
      expectedDeviceName: device?.name ?? "",
      offset: 1,
      limit: 2,
    });
    expect(parameters).toMatchObject({
      total: 3,
      parameters: [
        { name: "Dry/Wet", normalizedValue: 0.5 },
        { name: "Mode", isQuantized: true },
      ],
    });
    const rackTarget = {
      index: 0,
      expectedReference: drums?.reference ?? "",
      expectedName: "Main Drums",
      deviceIndex: device?.index ?? 0,
      expectedDeviceReference: device?.reference ?? "",
      expectedDeviceName: device?.name ?? "",
    };
    const chains = await service.inspectRackChains({
      ...rackTarget,
      offset: 0,
      limit: 1,
    });
    expect(chains).toMatchObject({
      total: 2,
      chains: [{ name: "Kick", deviceCount: 1 }],
    });
    const chain = chains.chains[0];
    const chainDevices = await service.inspectRackChainDevices({
      ...rackTarget,
      chainIndex: chain?.index ?? 0,
      expectedChainReference: chain?.reference ?? "",
      expectedChainName: chain?.name ?? "",
      offset: 0,
      limit: 1,
    });
    expect(chainDevices).toMatchObject({
      total: 1,
      devices: [{ name: "Simpler" }],
    });
    const pads = await service.inspectDrumRackPads({
      ...rackTarget,
      offset: 36,
      limit: 1,
    });
    expect(pads).toMatchObject({
      total: 128,
      pads: [{ note: 36, name: "Kick", chainCount: 1 }],
    });
    const pad = pads.pads[0];
    const padChains = await service.inspectDrumPadChains({
      ...rackTarget,
      padIndex: pad?.index ?? 0,
      expectedPadReference: pad?.reference ?? "",
      expectedPadNote: pad?.note ?? 0,
      expectedPadName: pad?.name ?? "",
      offset: 0,
      limit: 1,
    });
    const padChain = padChains.chains[0];
    await expect(
      service.inspectDrumPadChainDevices({
        ...rackTarget,
        padIndex: pad?.index ?? 0,
        expectedPadReference: pad?.reference ?? "",
        expectedPadNote: pad?.note ?? 0,
        expectedPadName: pad?.name ?? "",
        chainIndex: padChain?.index ?? 0,
        expectedChainReference: padChain?.reference ?? "",
        expectedChainName: padChain?.name ?? "",
        offset: 0,
        limit: 1,
      }),
    ).resolves.toMatchObject({
      total: 1,
      devices: [{ name: "Simpler" }],
    });
    const chainDevice = chainDevices.devices[0];
    const moveParams = {
      source: {
        kind: "rack-chain-device" as const,
        track: {
          index: drums?.index ?? 0,
          expectedReference: drums?.reference ?? "",
          expectedName: "Main Drums",
        },
        rack: {
          index: device?.index ?? 0,
          expectedReference: device?.reference ?? "",
          expectedName: device?.name ?? "",
        },
        chain: {
          index: chain?.index ?? 0,
          expectedReference: chain?.reference ?? "",
          expectedName: chain?.name ?? "",
        },
        device: {
          index: chainDevice?.index ?? 0,
          expectedReference: chainDevice?.reference ?? "",
          expectedName: chainDevice?.name ?? "",
        },
      },
      destination: {
        kind: "track" as const,
        track: {
          index: drums?.index ?? 0,
          expectedReference: drums?.reference ?? "",
          expectedName: "Main Drums",
        },
        deviceIndex: 1,
      },
    };
    await expect(service.findDevicePosition(moveParams)).resolves.toMatchObject(
      {
        requestedIndex: 1,
        resolvedIndex: 1,
        exact: true,
      },
    );
    await expect(service.moveDevice(moveParams)).resolves.toMatchObject({
      deviceReference: chainDevice?.reference,
      after: {
        kind: "track-device",
        device: { index: 1 },
      },
      verified: true,
    });
    await expect(
      service.setChainProperties({
        target: {
          kind: "rack-chain",
          track: moveParams.source.track,
          rack: moveParams.source.rack,
          chain: moveParams.source.chain,
        },
        name: "Layer",
        colorIndex: 17,
      }),
    ).resolves.toMatchObject({
      before: { name: "Kick", color: 0x06_06_06, colorIndex: 5 },
      after: { name: "Layer", color: 0x12_12_12, colorIndex: 17 },
      verified: true,
    });
    await expect(
      service.setChainProperties({
        target: {
          kind: "rack-chain",
          track: moveParams.source.track,
          rack: moveParams.source.rack,
          chain: {
            ...moveParams.source.chain,
            expectedName: "Layer",
          },
        },
        colorIndex: 70,
      }),
    ).rejects.toBeDefined();
    const inspectedMixer = await service.inspectChainMixer({
      target: {
        kind: "rack-chain",
        track: moveParams.source.track,
        rack: moveParams.source.rack,
        chain: {
          ...moveParams.source.chain,
          expectedName: "Layer",
        },
      },
    });
    const mixer = inspectedMixer.mixer;
    await expect(
      service.setChainMixer({
        target: {
          kind: "rack-chain",
          track: moveParams.source.track,
          rack: moveParams.source.rack,
          chain: {
            ...moveParams.source.chain,
            expectedName: "Layer",
          },
        },
        mute: true,
        volume: {
          expectedParameterReference: mixer?.volume?.reference ?? "",
          expectedParameterName: mixer?.volume?.name ?? "",
          normalizedValue: 0.5,
        },
      }),
    ).resolves.toMatchObject({
      after: { mute: true, volume: { normalizedValue: 0.5 } },
      verified: true,
    });
    const mode = parameters.parameters[1];
    await expect(
      service.setDeviceParameter({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        deviceIndex: device?.index ?? 0,
        expectedDeviceReference: device?.reference ?? "",
        expectedDeviceName: device?.name ?? "",
        parameterIndex: mode?.index ?? 0,
        expectedParameterReference: "00000000-0000-4000-8000-000000000099",
        expectedParameterName: mode?.name ?? "",
        normalizedValue: 0.6,
      }),
    ).rejects.toMatchObject({ code: "stale_reference" });
    await expect(
      service.setDeviceParameter({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        deviceIndex: device?.index ?? 0,
        expectedDeviceReference: device?.reference ?? "",
        expectedDeviceName: device?.name ?? "",
        parameterIndex: mode?.index ?? 0,
        expectedParameterReference: mode?.reference ?? "",
        expectedParameterName: mode?.name ?? "",
        normalizedValue: 0.6,
      }),
    ).resolves.toMatchObject({
      requestedNormalizedValue: 0.6,
      after: { value: 1, normalizedValue: 0.5 },
      verified: true,
    });
    await expect(
      service.setDeviceEnabled({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        deviceIndex: device?.index ?? 0,
        expectedDeviceReference: device?.reference ?? "",
        expectedDeviceName: device?.name ?? "",
        enabled: false,
      }),
    ).resolves.toMatchObject({
      beforeEnabled: true,
      afterEnabled: false,
      verified: true,
    });
    const createdClip = await service.createMidiClip({
      index: 0,
      expectedReference: drums?.reference ?? "",
      expectedName: "Main Drums",
      sceneIndex: 0,
      length: 4,
      name: "Beat",
    });
    expect(createdClip).toMatchObject({
      clip: {
        trackReference: drums?.reference,
        trackIndex: 0,
        sceneIndex: 0,
        name: "Beat",
        length: 4,
        noteCount: 0,
      },
      verified: true,
    });
    await expect(service.inspectSession()).resolves.toMatchObject({
      clips: [
        {
          reference: createdClip.clip.reference,
          trackReference: drums?.reference,
          trackIndex: 0,
          sceneIndex: 0,
          kind: "midi",
        },
      ],
    });
    const browserRoots = await service.inspectBrowserRoots();
    const instruments = browserRoots.roots.find(
      (root) => root.root === "instruments",
    );
    expect(instruments).toBeDefined();
    const drumsRoot = browserRoots.roots.find((root) => root.root === "drums");
    expect(drumsRoot).toMatchObject({
      isFolder: false,
      isNavigable: true,
    });
    await expect(
      service.inspectBrowserChildren({
        expectedItemReference: instruments?.reference ?? "",
        expectedItemRoot: "instruments",
        expectedItemPath: [],
        expectedItemName: instruments?.name ?? "",
        expectedItemUri: instruments?.uri ?? "",
        offset: 0,
        limit: 1,
      }),
    ).resolves.toMatchObject({
      total: 1,
      items: [{ name: "Synths", isFolder: true }],
    });
    const browserSearch = await service.searchBrowser({
      query: "operator",
      roots: ["instruments"],
      maxNodes: 8,
      maxResults: 1,
      maxDepth: 3,
      maxDurationMs: 100,
    });
    expect(browserSearch).toMatchObject({
      visitedNodes: 3,
      stopReason: "result_limit",
      items: [{ name: "Operator", isBuiltInDevice: true }],
    });
    await expect(
      service.searchBrowser({
        query: "808",
        roots: ["drums"],
        maxNodes: 8,
        maxResults: 2,
        maxDepth: 3,
        maxDurationMs: 100,
      }),
    ).resolves.toMatchObject({
      visitedNodes: 2,
      items: [
        {
          name: "808 Core Kit.adg",
          isLoadableDevice: true,
          isBuiltInDevice: true,
        },
      ],
    });
    const browserItem = browserSearch.items[0];
    await expect(
      service.loadBrowserItem({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        expectedItemReference: browserItem?.reference ?? "",
        expectedItemRoot: browserItem?.root ?? "instruments",
        expectedItemPath: browserItem?.path ?? [],
        expectedItemName: browserItem?.name ?? "",
        expectedItemUri: browserItem?.uri ?? "",
      }),
    ).resolves.toMatchObject({
      item: { name: "Operator" },
      before: { deviceCount: 2, sessionClipCount: 1 },
      after: { deviceCount: 3, sessionClipCount: 1 },
      addedDevices: [{ name: "Operator" }],
      verified: true,
    });
    await expect(
      service.replaceMidiNotes({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        sceneIndex: 0,
        expectedClipReference: createdClip.clip.reference,
        allowPerNoteExpressionLoss: true,
        notes: [
          {
            pitch: 36,
            startTime: 0,
            duration: 0.25,
            velocity: 110,
            mute: false,
          },
        ],
      }),
    ).resolves.toMatchObject({
      clip: { reference: createdClip.clip.reference, noteCount: 1 },
      beforeNoteCount: 0,
      afterNoteCount: 1,
      verified: true,
    });
    await expect(
      service.replaceMidiNotes({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        sceneIndex: 0,
        expectedClipReference: createdClip.clip.reference,
        allowPerNoteExpressionLoss: false,
        notes: [],
      }),
    ).rejects.toMatchObject({ code: "conflict", retryable: false });
    await expect(
      service.launchSessionClip({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        sceneIndex: 0,
        expectedClipReference: createdClip.clip.reference,
      }),
    ).resolves.toMatchObject({
      clip: {
        reference: createdClip.clip.reference,
        isPlaying: false,
        isTriggered: true,
      },
      before: { targetIsPlaying: false, targetIsTriggered: false },
      after: {
        trackPlayingSceneIndex: null,
        targetIsPlaying: false,
        targetIsTriggered: true,
      },
      verified: true,
    });
    const sessionDuplicate = await service.duplicateSessionClip({
      index: 0,
      expectedReference: drums?.reference ?? "",
      expectedName: "Main Drums",
      sceneIndex: 0,
      expectedClipReference: createdClip.clip.reference,
      destinationTrackIndex: 0,
      expectedDestinationTrackReference: drums?.reference ?? "",
      expectedDestinationTrackName: "Main Drums",
      destinationSceneIndex: 1,
    });
    expect(sessionDuplicate).toMatchObject({
      sourceClip: { reference: createdClip.clip.reference, noteCount: 1 },
      clip: {
        trackReference: drums?.reference,
        sceneIndex: 1,
        name: "Beat",
        noteCount: 1,
      },
      verified: true,
    });
    await expect(
      service.setSessionClipProperties({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        sceneIndex: 1,
        expectedClipReference: sessionDuplicate.clip.reference,
        name: "Beat Copy",
        muted: true,
        looping: false,
      }),
    ).resolves.toMatchObject({
      before: { name: "Beat", muted: false, looping: true },
      after: { name: "Beat Copy", muted: true, looping: false },
      clip: { name: "Beat Copy", muted: true, looping: false },
      verified: true,
    });
    await expect(
      service.duplicateSessionClip({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        sceneIndex: 0,
        expectedClipReference: createdClip.clip.reference,
        destinationTrackIndex: 0,
        expectedDestinationTrackReference: drums?.reference ?? "",
        expectedDestinationTrackName: "Main Drums",
        destinationSceneIndex: 1,
      }),
    ).rejects.toMatchObject({ code: "conflict", retryable: false });
    await expect(
      service.deleteSessionClip({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        sceneIndex: 1,
        expectedClipReference: sessionDuplicate.clip.reference,
      }),
    ).resolves.toMatchObject({
      clip: { reference: sessionDuplicate.clip.reference },
      beforeClipCount: 2,
      afterClipCount: 1,
      verified: true,
    });
    await expect(
      service.createArrangementMidiClip({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        startTime: 8,
        length: 4,
        name: "Verse",
      }),
    ).resolves.toMatchObject({
      clip: {
        trackReference: drums?.reference,
        trackIndex: 0,
        name: "Verse",
        startTime: 8,
        endTime: 12,
        length: 4,
        noteCount: 0,
      },
      verified: true,
    });
    const duplicated = await service.duplicateClipToArrangement({
      index: 0,
      expectedReference: drums?.reference ?? "",
      expectedName: "Main Drums",
      sceneIndex: 0,
      expectedClipReference: createdClip.clip.reference,
      destinationTime: 16,
    });
    expect(duplicated).toMatchObject({
      sourceClip: {
        reference: createdClip.clip.reference,
        kind: "midi",
        noteCount: 1,
      },
      clip: { name: "Beat", startTime: 16, endTime: 20, noteCount: 1 },
      beforeClipCount: 1,
      afterClipCount: 2,
      verified: true,
    });
    await expect(
      service.setArrangementClipProperties({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        expectedClipReference: duplicated.clip.reference,
        expectedStartTime: 16,
        name: "Chorus",
        muted: true,
        looping: false,
      }),
    ).resolves.toMatchObject({
      before: { name: "Beat", muted: false, looping: true },
      after: { name: "Chorus", muted: true, looping: false },
      clip: {
        reference: duplicated.clip.reference,
        name: "Chorus",
        muted: true,
        looping: false,
      },
      verified: true,
    });
    const updatedArrangement = await service.inspectArrangement({
      offset: 0,
      limit: 10,
    });
    expect(
      updatedArrangement.clips.find(
        (clip) => clip.reference === duplicated.clip.reference,
      ),
    ).toMatchObject({
      name: "Chorus",
      muted: true,
      looping: false,
    });
    await expect(
      service.setArrangementClipProperties({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        expectedClipReference: duplicated.clip.reference,
        expectedStartTime: 16,
      }),
    ).rejects.toThrow("At least one clip property is required");
    await expect(
      service.duplicateClipToArrangement({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        sceneIndex: 0,
        expectedClipReference: createdClip.clip.reference,
        destinationTime: 9,
      }),
    ).rejects.toMatchObject({ code: "conflict", retryable: false });
    const arrangement = await service.inspectArrangement({
      offset: 0,
      limit: 10,
    });
    expect(arrangement).toMatchObject({
      total: 2,
      clips: [
        { name: "Verse", kind: "midi", startTime: 8 },
        { name: "Chorus", kind: "midi", startTime: 16 },
      ],
    });
    await expect(
      service.fillArrangementRegion({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        sceneIndex: 0,
        expectedClipReference: createdClip.clip.reference,
        regionStart: 24,
        regionEnd: 34,
      }),
    ).resolves.toMatchObject({
      fullTileCount: 2,
      coveredEnd: 32,
      unusedRemainder: 2,
      clips: [
        { startTime: 24, endTime: 28 },
        { startTime: 28, endTime: 32 },
      ],
      verified: true,
    });
    await expect(
      service.replaceArrangementMidiNotes({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        expectedClipReference: arrangement.clips[0]?.reference ?? "",
        expectedStartTime: 8,
        allowPerNoteExpressionLoss: false,
        notes: [
          {
            pitch: 60,
            startTime: 0,
            duration: 1,
            velocity: 100,
            mute: false,
          },
        ],
      }),
    ).resolves.toMatchObject({
      beforeNoteCount: 0,
      afterNoteCount: 1,
      clip: { noteCount: 1 },
      verified: true,
    });
    await expect(
      service.inspectArrangementMidiNotes({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        expectedClipReference: arrangement.clips[0]?.reference ?? "",
        expectedStartTime: 8,
        offset: 0,
        limit: 16,
      }),
    ).resolves.toMatchObject({
      clip: { name: "Verse", noteCount: 1 },
      notes: [
        {
          pitch: 60,
          startTime: 0,
          duration: 1,
          velocity: 100,
          mute: false,
        },
      ],
      totalNotes: 1,
      offset: 0,
      limit: 16,
      truncated: false,
    });
    await expect(
      service.deleteArrangementClip({
        index: 0,
        expectedReference: drums?.reference ?? "",
        expectedName: "Main Drums",
        expectedClipReference: arrangement.clips[0]?.reference ?? "",
        expectedStartTime: 8,
      }),
    ).resolves.toMatchObject({
      beforeClipCount: 4,
      afterClipCount: 3,
      verified: true,
    });
    const vocals = afterDelete.tracks.find((track) => track.name === "Vocals");
    expect(vocals).toBeDefined();
    await expect(
      service.createArrangementMidiClip({
        index: 1,
        expectedReference: vocals?.reference ?? "",
        expectedName: "Vocals",
        startTime: 8,
        length: 4,
      }),
    ).rejects.toMatchObject({
      code: "unsupported_capability",
      retryable: false,
    });
    await service.stop();
  });

  it("routes a native Compressor using the refreshed channel snapshot", async () => {
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port: await startSimulator(),
    });
    await service.start();
    try {
      const { tracks } = await service.inspectSession();
      const track = {
        index: 0,
        expectedName: tracks[0]!.name,
        expectedReference: tracks[0]!.reference,
      };
      const search = await service.searchBrowser({
        query: "Compressor",
        roots: ["audio_effects"],
        maxNodes: 16,
        maxResults: 4,
        maxDepth: 3,
        maxDurationMs: 100,
      });
      const item = search.items[0]!;
      const loaded = await service.loadBrowserItem({
        ...track,
        expectedItemReference: item.reference,
        expectedItemRoot: item.root,
        expectedItemPath: item.path,
        expectedItemName: item.name,
        expectedItemUri: item.uri,
      });
      const device = loaded.addedDevices[0]!;
      const target = {
        kind: "track-device" as const,
        track,
        device: {
          index: device.index,
          expectedName: device.name,
          expectedReference: device.reference,
        },
      };
      const state = await service.executeMixerRoutingOperation({
        action: "inspect-compressor-sidechain",
        target,
      });
      if (state.action !== "inspect-compressor-sidechain")
        throw new Error("Expected compressor inspection");
      expect(state.channel.options).toEqual([]);
      const source = state.source.options.find(
        ({ displayName }) => displayName === tracks[1]!.name,
      )!;
      const routed = await service.executeMixerRoutingOperation({
        action: "set-compressor-sidechain",
        target,
        chooser: "source",
        snapshotId: state.snapshotId,
        optionToken: source.token,
        expectedDisplayName: source.displayName,
      });
      if (routed.action !== "set-compressor-sidechain")
        throw new Error("Expected source assignment");
      const tap = routed.channel.options.find(
        ({ displayName }) => displayName === "Post FX",
      )!;
      await expect(
        service.executeMixerRoutingOperation({
          action: "set-compressor-sidechain",
          target,
          chooser: "channel",
          snapshotId: routed.snapshotId,
          optionToken: tap.token,
          expectedDisplayName: tap.displayName,
        }),
      ).resolves.toMatchObject({
        verified: true,
        source: { current: source.displayName },
        channel: { current: tap.displayName },
      });
    } finally {
      await service.stop();
    }
  });

  it("loads and removes an effect on an exact return or master without touching regular track zero", async () => {
    const port = await startSimulator();
    const service = new AbletonBridgeService({
      authenticationToken: token,
      port,
      events: new InMemoryEventPublisher(),
    });
    await service.start();
    try {
      await service.executeTracksOperation({
        action: "create-return",
        name: "Return A",
      });
      const tracks = await service.executeTracksOperation({
        action: "list",
        trackKind: "all",
        offset: 0,
        limit: 16,
      });
      if (tracks.action !== "list") throw new Error("Missing track list");
      const [effect] = (
        await service.searchBrowser({
          query: "Echo",
          roots: ["audio_effects"],
          maxNodes: 16,
          maxResults: 4,
          maxDepth: 3,
          maxDurationMs: 100,
        })
      ).items;
      if (!effect) throw new Error("Missing Echo");
      const regular = tracks.tracks[0]!;
      const regularPage = {
        index: 0,
        expectedName: regular.name,
        expectedReference: regular.reference,
        offset: 0,
        limit: 32,
      };
      const before = await service.inspectDevices(regularPage);
      for (const kind of ["return", "master"] as const) {
        const bus = tracks.tracks.find((track) => track.kind === kind)!;
        const target = {
          kind,
          ...(bus.index === null ? {} : { index: bus.index }),
          expectedName: bus.name,
          expectedReference: bus.reference,
        };
        const loaded = await service.loadBrowserItem({
          ...target,
          expectedItemName: effect.name,
          expectedItemReference: effect.reference,
          expectedItemRoot: effect.root,
          expectedItemPath: effect.path,
          expectedItemUri: effect.uri,
        });
        const device = loaded.addedDevices[0]!;
        expect(device).toMatchObject({
          trackKind: kind,
          trackIndex: bus.index,
          trackReference: bus.reference,
        });
        const source = {
          kind: "track-device" as const,
          track: target,
          device: {
            index: device.index,
            expectedName: device.name,
            expectedReference: device.reference,
          },
        };
        await expect(
          service.deleteDevice({
            source: {
              ...source,
              track: {
                kind: "regular",
                index: 0,
                expectedName: regular.name,
                expectedReference: bus.reference,
              },
            },
          }),
        ).rejects.toMatchObject({ code: "stale_reference" });
        await expect(service.deleteDevice({ source })).resolves.toMatchObject({
          deleted: { device: { reference: device.reference } },
          verified: true,
          remainingDeviceReferences: [],
        });
        expect(
          (await service.inspectDevices({ ...target, offset: 0, limit: 32 }))
            .total,
        ).toBe(0);
      }
      expect(await service.inspectDevices(regularPage)).toEqual(before);
    } finally {
      await service.stop();
    }
  });

  it("executes split core-domain commands against the simulator", async () => {
    const port = await startSimulator();
    const events = new InMemoryEventPublisher();
    const appEvents: AppEvent[] = [];
    events.subscribe((event) => appEvents.push(event));
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events,
      port,
    });

    await service.start();
    const capabilities = (await service.getCapabilities()).capabilities;
    expect(capabilities).toMatchObject({
      "scenes.list": true,
      "scenes.delete": true,
      "tracks.list": true,
      "tracks.create_return": true,
      "mixer_routing.routing_options": true,
      "mixer_routing.set_routing": true,
      "transport.get": true,
      "transport.set_link": true,
      "midi_notes.query": true,
      "midi_notes.quantize": true,
      "audio_clips.inspect": true,
      "audio_clips.warp_markers": true,
    });
    expect(
      (await service.getCapabilities()).capabilityDetails?.[
        "recording.inspect"
      ],
    ).toMatchObject({
      supported: true,
      evidence: "public",
      minimumLiveVersion: "11.0",
    });

    const scenes = await service.executeScenesOperation({
      action: "list",
      offset: 0,
      limit: 2,
    });
    if (scenes.action !== "list") {
      throw new Error("Expected a scene list");
    }
    expect(scenes).toMatchObject({
      action: "list",
      total: 2,
    });
    expect(scenes.scenes.map(({ index }) => index)).toEqual([0, 1]);
    expect(scenes.scenes.every(({ reference }) => reference.length > 0)).toBe(
      true,
    );
    const createdScene = await service.executeScenesOperation({
      action: "create",
      index: -1,
      name: "Bridge Scene",
    });
    if (createdScene.action !== "create") {
      throw new Error("Expected a created scene");
    }
    const renamedScene = await service.executeScenesOperation({
      action: "rename",
      target: {
        index: createdScene.scene.index,
        expectedReference: createdScene.scene.reference,
        expectedName: createdScene.scene.name,
      },
      name: "Bridge Scene Renamed",
    });
    expect(renamedScene).toMatchObject({
      action: "rename",
      after: { name: "Bridge Scene Renamed" },
      verified: true,
    });

    const tracks = await service.executeTracksOperation({
      action: "list",
      trackKind: "all",
      offset: 0,
      limit: 16,
    });
    if (tracks.action !== "list") {
      throw new Error("Expected a track list");
    }
    expect(tracks.tracks.map(({ kind }) => kind)).toEqual(
      expect.arrayContaining(["regular", "master"]),
    );
    const drums = tracks.tracks.find(
      ({ kind, name }) => kind === "regular" && name === "Drums",
    );
    expect(drums).toBeDefined();
    const drumsTarget = {
      kind: "regular" as const,
      index: drums?.index ?? 0,
      expectedReference: drums?.reference ?? "",
      expectedName: drums?.name ?? "",
    };
    const createdReturn = await service.executeTracksOperation({
      action: "create-return",
      name: "Bridge Return",
    });
    expect(createdReturn).toMatchObject({
      action: "create-return",
      track: { kind: "return", name: "Bridge Return" },
      verified: true,
    });

    const mixer = await service.executeMixerRoutingOperation({
      action: "inspect",
      target: drumsTarget,
    });
    if (mixer.action !== "inspect") {
      throw new Error("Expected mixer state");
    }
    await expect(
      service.executeMixerRoutingOperation({
        action: "set-volume",
        value: {
          target: drumsTarget,
          expectedParameterReference: mixer.mixer.volume.reference,
          expectedParameterName: mixer.mixer.volume.name,
          normalizedValue: 0.7,
        },
      }),
    ).resolves.toMatchObject({
      action: "set-volume",
      result: { after: { normalizedValue: 0.7 }, verified: true },
    });
    const routing = await service.executeMixerRoutingOperation({
      action: "routing-options",
      target: drumsTarget,
      direction: "input-type",
    });
    if (routing.action !== "routing-options") {
      throw new Error("Expected routing options");
    }
    expect(routing.currentOptionToken).toBe(routing.options[0]?.token);
    const externalMidi = routing.options.find(
      ({ isExternalMidi }) => isExternalMidi,
    );
    expect(externalMidi).toBeDefined();
    await expect(
      service.executeMixerRoutingOperation({
        action: "set-routing",
        target: drumsTarget,
        direction: "input-type",
        snapshotId: "00000000-0000-4000-8000-000000000099",
        optionToken: externalMidi?.token ?? "",
        expectedDisplayName: externalMidi?.displayName ?? "",
      }),
    ).rejects.toMatchObject({ code: "stale_reference" });
    await expect(
      service.executeMixerRoutingOperation({
        action: "set-routing",
        target: drumsTarget,
        direction: "input-type",
        snapshotId: routing.snapshotId,
        optionToken: externalMidi?.token ?? "",
        expectedDisplayName: externalMidi?.displayName ?? "",
      }),
    ).resolves.toMatchObject({
      action: "set-routing",
      after: { isExternalMidi: true },
      warnings: [expect.stringMatching(/external MIDI/i)],
      verified: true,
    });

    const transport = await service.executeTransportOperation({
      action: "get",
      offset: 0,
      limit: 4,
    });
    if (transport.action !== "get") {
      throw new Error("Expected transport state");
    }
    await expect(
      service.executeTransportOperation({
        action: "set-metronome",
        enabled: !transport.transport.metronome,
      }),
    ).resolves.toMatchObject({
      action: "set-metronome",
      after: { metronome: !transport.transport.metronome },
      verified: true,
    });

    const clip = await service.createMidiClip({
      index: drums?.index ?? 0,
      expectedReference: drums?.reference ?? "",
      expectedName: drums?.name ?? "",
      sceneIndex: 0,
      length: 4,
      name: "Modern Notes",
    });
    const clipTarget = {
      view: "session" as const,
      track: drumsTarget,
      sceneIndex: 0,
      expectedClipReference: clip.clip.reference,
      expectedClipName: clip.clip.name,
    };
    const added = await service.executeMidiNotesOperation({
      action: "add",
      target: clipTarget,
      notes: [
        {
          pitch: 60,
          startTime: 0.13,
          duration: 0.5,
          velocity: 100.5,
          mute: false,
          probability: 0.75,
          velocityDeviation: -8.5,
          releaseVelocity: 64.5,
        },
      ],
    });
    expect(added).toMatchObject({
      action: "add",
      beforeNoteCount: 0,
      afterNoteCount: 1,
      verified: true,
    });
    const queried = await service.executeMidiNotesOperation({
      action: "query",
      target: clipTarget,
      fromTime: 0,
      timeSpan: 4,
      fromPitch: 0,
      pitchSpan: 128,
      offset: 0,
      limit: 16,
    });
    expect(queried).toMatchObject({
      action: "query",
      notes: [
        {
          pitch: 60,
          probability: 0.75,
          velocity: 100.5,
          velocityDeviation: -8.5,
          releaseVelocity: 64.5,
        },
      ],
      total: 1,
      truncated: false,
    });
    if (queried.action !== "query") {
      throw new Error("Expected queried MIDI notes");
    }
    await expect(
      service.executeMidiNotesOperation({
        action: "quantize",
        target: clipTarget,
        noteIds: [queried.notes[0]?.noteId ?? -1],
        gridBeats: 0.25,
        amount: 1,
      }),
    ).resolves.toMatchObject({
      action: "quantize",
      affectedNoteIds: [queried.notes[0]?.noteId],
      verified: true,
    });
    await expect(
      service.executeAudioClipsOperation({
        action: "inspect",
        target: clipTarget,
      }),
    ).rejects.toBeDefined();

    if (createdReturn.action !== "create-return") {
      throw new Error("Expected a created return track");
    }
    await service.executeTracksOperation({
      action: "delete",
      target: {
        kind: "return",
        index: createdReturn.track.index ?? 0,
        expectedReference: createdReturn.track.reference,
        expectedName: createdReturn.track.name,
      },
    });
    await service.executeScenesOperation({
      action: "delete",
      target: {
        index:
          renamedScene.action === "rename"
            ? renamedScene.after.index
            : createdScene.scene.index,
        expectedReference:
          renamedScene.action === "rename"
            ? renamedScene.after.reference
            : createdScene.scene.reference,
        expectedName:
          renamedScene.action === "rename"
            ? renamedScene.after.name
            : createdScene.scene.name,
      },
    });

    expect(
      appEvents.filter(
        (event) =>
          event.type === "ableton.project_mutated" &&
          event.command === "scenes.inspect",
      ),
    ).toHaveLength(0);
    expect(appEvents).toContainEqual(
      expect.objectContaining({
        type: "ableton.project_mutated",
        command: "scenes.mutate",
      }),
    );
    await service.stop();
  });

  it("executes final Live 11 workflow reads against the simulator", async () => {
    const port = await startSimulator();
    const events = new InMemoryEventPublisher();
    const appEvents: AppEvent[] = [];
    const telemetry: TelemetryEventEnvelope[] = [];
    events.subscribe((event) => appEvents.push(event));
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events,
      port,
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });

    await service.start();
    await expect(
      service.executeRecordingOperation({ action: "inspect" }),
    ).resolves.toMatchObject({
      action: "inspect",
      state: {
        arrangementRecord: false,
        sessionRecord: false,
      },
    });
    await expect(
      service.executeGrooveOperation({ action: "list", offset: 0, limit: 16 }),
    ).resolves.toMatchObject({ action: "list" });
    await expect(
      service.executeSelectionViewOperation({ action: "inspect-selection" }),
    ).resolves.toMatchObject({ action: "inspect-selection" });
    await expect(
      service.executeLiveHistoryOperation({ action: "inspect" }),
    ).resolves.toMatchObject({
      action: "inspect",
      warnings: [expect.stringContaining("global")],
    });
    const curatedState = await service.inspectCuratedLiveState();
    expect(curatedState.states.map(({ topic }) => topic)).toEqual(
      expect.arrayContaining(["transport", "meters"]),
    );
    await expect(
      service.executeWorkflowJobOperation({
        action: "list",
        offset: 0,
        limit: 16,
      }),
    ).resolves.toMatchObject({ action: "list", jobs: [] });
    const tracks = await service.executeTracksOperation({
      action: "list",
      trackKind: "regular",
      offset: 0,
      limit: 16,
    });
    if (tracks.action !== "list" || tracks.tracks[0] === undefined) {
      throw new Error("Expected a regular track");
    }
    const track = tracks.tracks[0];
    const scenes = await service.executeScenesOperation({
      action: "list",
      offset: 0,
      limit: 16,
    });
    if (scenes.action !== "list" || scenes.scenes[0] === undefined) {
      throw new Error("Expected a scene");
    }
    const scene = scenes.scenes[0];
    await service.setTrackMixer({
      index: track.index ?? 0,
      expectedReference: track.reference,
      expectedName: track.name,
      isArmed: true,
    });
    await expect(
      service.executeRecordingOperation({
        action: "record-session-slot",
        target: {
          track: {
            kind: "regular",
            index: track.index ?? 0,
            expectedReference: track.reference,
            expectedName: track.name,
          },
          sceneIndex: 0,
          expectedSceneReference: "99999999-9999-4999-8999-999999999999",
          expectedSceneName: scene.name,
          expectedHasClip: false,
        },
        durationBeats: 4,
        runtimeContext: {
          ownerId: "agent-a",
          correlationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          traceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          trackReferences: [track.reference],
        },
      }),
    ).rejects.toMatchObject({ code: "stale_reference" });
    const correlationId = "11111111-1111-4111-8111-111111111111";
    const traceId = "22222222-2222-4222-8222-222222222222";
    await expect(
      service.executeRecordingOperation({
        action: "record-session-slot",
        target: {
          track: {
            kind: "regular",
            index: track.index ?? 0,
            expectedReference: track.reference,
            expectedName: track.name,
          },
          sceneIndex: 0,
          expectedSceneReference: scene.reference,
          expectedSceneName: scene.name,
          expectedHasClip: false,
        },
        durationBeats: 4,
        runtimeContext: {
          ownerId: "agent-a",
          correlationId,
          traceId,
          trackReferences: [track.reference],
        },
      }),
    ).resolves.toMatchObject({
      action: "record-session-slot",
      job: { status: "running", correlationId, traceId },
    });
    await waitFor(
      () =>
        appEvents.filter(
          (event) =>
            event.type === "ableton.event_received" &&
            event.event.startsWith("workflow_job."),
        ).length === 3,
    );
    const jobs = await service.executeWorkflowJobOperation({
      action: "list",
      offset: 0,
      limit: 16,
    });
    if (jobs.action !== "list" || jobs.jobs[0] === undefined) {
      throw new Error("Expected a running workflow job");
    }
    await expect(
      service.executeWorkflowJobOperation({
        action: "get",
        jobId: jobs.jobs[0].jobId,
      }),
    ).resolves.toMatchObject({
      action: "get",
      job: { status: "completed" },
    });
    await waitFor(
      () =>
        appEvents.filter(
          (event) =>
            event.type === "ableton.event_received" &&
            event.event.startsWith("workflow_job."),
        ).length === 4,
    );
    const secondScene = scenes.scenes[1];
    if (secondScene === undefined) {
      throw new Error("Expected a second scene");
    }
    const secondRecording = await service.executeRecordingOperation({
      action: "record-session-slot",
      target: {
        track: {
          kind: "regular",
          index: track.index ?? 0,
          expectedReference: track.reference,
          expectedName: track.name,
        },
        sceneIndex: 1,
        expectedSceneReference: secondScene.reference,
        expectedSceneName: secondScene.name,
        expectedHasClip: false,
      },
      durationBeats: 4,
      runtimeContext: {
        ownerId: "agent-a",
        correlationId: "33333333-3333-4333-8333-333333333333",
        traceId: "44444444-4444-4444-8444-444444444444",
        trackReferences: [track.reference],
      },
    });
    if (secondRecording.action !== "record-session-slot") {
      throw new Error("Expected a second recording job");
    }
    await expect(
      service.executeWorkflowJobOperation({
        action: "cancel",
        jobId: secondRecording.job.jobId,
        runtimeContext: { ownerId: "agent-b" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      service.executeWorkflowJobOperation({
        action: "cancel",
        jobId: secondRecording.job.jobId,
        runtimeContext: { ownerId: "agent-a" },
      }),
    ).resolves.toMatchObject({
      action: "cancel",
      cancelled: true,
      job: { status: "cancelled" },
    });
    await expect(
      service.executeWorkflowJobOperation({
        action: "get",
        jobId: secondRecording.job.jobId,
      }),
    ).resolves.toMatchObject({
      action: "get",
      job: { status: "cancelled" },
    });
    expect(
      appEvents
        .filter(
          (event) =>
            event.type === "ableton.event_received" &&
            event.event.startsWith("workflow_job."),
        )
        .map((event) => ("event" in event ? event.event : ""))
        .slice(0, 4),
    ).toEqual([
      "workflow_job.queued",
      "workflow_job.started",
      "workflow_job.progress",
      "workflow_job.completed",
    ]);
    const completedTelemetry = telemetry.find(
      (event) =>
        event.name === "bridge.event.received" &&
        event.attributes.eventName === "workflow_job.completed",
    );
    expect(completedTelemetry?.correlationId).toBe(correlationId);
    expect(completedTelemetry?.trace?.traceId).toBe(traceId);
    expect(completedTelemetry?.attributes.jobStatus).toBe("completed");
    expect(
      appEvents.some(
        (event) =>
          event.type === "ableton.event_received" &&
          event.event === "workflow_job.cancelled",
      ),
    ).toBe(true);
    await service.stop();
  });

  it("manages simulator subscriptions and decodes typed Live events", async () => {
    const port = await startSimulator();
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      eventSubscriptions: ["live_event.occurred", "live_event.invalidated"],
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });
    const liveEvents: AbletonLiveEvent[] = [];
    service.subscribeLiveEvents((event) => liveEvents.push(event));

    await service.start();
    const selection = await service.inspectEventSelection();
    expect(selection.parameter).not.toBeNull();
    const eventId = "live-event.00000000-0000-4000-8000-000000000123";
    const result = await service.subscribeLiveEvent({
      ...selection.parameter!,
      eventId,
      kind: "parameter.value_changed",
      liveSetId: "simulated-live-set",
      observationPolicy: {
        minimumNormalizedDelta: 0.01,
        throttleMs: 100,
      },
    });
    expect(result).toMatchObject({
      eventId,
      kind: "parameter.value_changed",
      resolution: { status: "resolved" },
      initialState: { kind: "parameter.value_changed" },
    });
    expect(service.getLiveEventSubscriptionStatuses()).toMatchObject([
      { eventId, status: "resolved" },
    ]);

    await service.setDeviceParameter({
      ...selection.parameter!,
      normalizedValue: 0.9,
    });
    await waitFor(() => liveEvents.length === 1);
    expect(liveEvents).toHaveLength(1);
    expect(liveEvents[0]).toMatchObject({
      event: "live_event.occurred",
      payload: {
        eventId,
        kind: "parameter.value_changed",
        sequence: 0,
      },
    });
    expect(typeof liveEvents[0]?.receivedAt).toBe("string");
    const occurrenceTrace = telemetry.find(
      ({ name, attributes }) =>
        name === "live-event.received" && attributes.eventId === eventId,
    );
    const emittedOccurrence = liveEvents[0];
    if (emittedOccurrence?.event !== "live_event.occurred") {
      throw new Error("Expected a Live event occurrence");
    }
    expect(occurrenceTrace?.trace).toMatchObject({
      traceId: emittedOccurrence.payload.occurrenceId,
      spanId: emittedOccurrence.payload.occurrenceId,
    });
    expect(occurrenceTrace).toMatchObject({
      correlationId: emittedOccurrence.payload.occurrenceId,
      liveSetId: "simulated-live-set",
      liveEventId: eventId,
    });
    await expect(service.listLiveEventSubscriptions()).resolves.toMatchObject({
      subscriptions: [{ eventId }],
    });
    await expect(service.unsubscribeLiveEvent(eventId)).resolves.toEqual({
      eventId,
      unsubscribed: true,
    });
    expect(service.getLiveEventSubscriptionStatuses()).toEqual([]);
    await service.subscribeLiveEvent({
      ...selection.parameter!,
      eventId,
      kind: "parameter.value_changed",
      liveSetId: "simulated-live-set",
    });
    await expect(service.clearLiveEventSubscriptions()).resolves.toEqual({
      clearedEventIds: [eventId],
    });
    await waitFor(() => liveEvents.at(-1)?.event === "live_event.invalidated");
    expect(liveEvents.at(-1)).toMatchObject({
      event: "live_event.invalidated",
      payload: { eventId, reason: "subscription-cleared" },
    });
    expect(service.getLiveEventSubscriptionStatuses()).toMatchObject([
      { eventId, status: "invalidated" },
    ]);
    await service.stop();
  });

  it("uses the existing long budget only for explicit full instrument-tree inspection", async () => {
    const port = await startSimulator(token, {
      delayCommand: "devices.inspect",
      delayMs: 300,
    });
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      requestTimeoutMs: 200,
      longRequestTimeoutMs: 1_000,
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });
    try {
      await service.start();
      const track = (await service.inspectSession()).tracks[0]!;
      const target = {
        index: track.index,
        expectedReference: track.reference,
        expectedName: track.name,
        offset: 0,
        limit: 1,
      };
      await expect(
        service.inspectDevices({ ...target, includeInstrumentTree: true }),
      ).resolves.toMatchObject({ total: 1 });
      await expect(
        service.inspectDevices({ ...target, includeInstrumentTree: false }),
      ).rejects.toThrow("timed out");
      const dispatched = telemetry.filter(
        (event) =>
          event.name === "bridge.request.dispatched" &&
          event.attributes.command === "devices.inspect",
      );
      expect(
        dispatched.map(({ attributes }) => ({
          timeoutClass: attributes.timeoutClass,
          timeoutMs: attributes.timeoutMs,
        })),
      ).toEqual([
        { timeoutClass: "long", timeoutMs: 1_000 },
        { timeoutClass: "normal", timeoutMs: 200 },
      ]);
    } finally {
      await service.stop();
    }
  });

  it("receives a deferred Session launch outcome past the ordinary bridge deadline without poisoning later reads", async () => {
    const port = await startSimulator(token, {
      delayCommand: "listening.launch_session_pass",
      delayMs: 350,
      sessionLaunchTimeoutFixture: true,
    });
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      requestTimeoutMs: 200,
      longRequestTimeoutMs: 2_000,
    });
    try {
      await service.start();
      await expect(
        service.sessionListeningPass({
          action: "launch",
          schemaVersion: 1,
          ownerId: "00000000-0000-4000-8000-000000000001",
          passId: "00000000-0000-4000-8000-000000000002",
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        message: "Fixture: Session launch onset was not confirmed",
      });
      await expect(service.inspectSession()).resolves.toHaveProperty("tracks");
    } finally {
      await service.stop();
    }
  });

  it("serializes concurrent requests and starts timeouts at dispatch", async () => {
    const port = await startSimulator(token, {
      delayCommand: "devices.inspect_parameters",
      delayMs: 300,
    });
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      requestTimeoutMs: 200,
      longRequestTimeoutMs: 1_000,
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });

    await service.start();
    const track = (await service.inspectSession()).tracks[0]!;
    const device = (
      await service.inspectDevices({
        index: track.index,
        expectedReference: track.reference,
        expectedName: track.name,
        offset: 0,
        limit: 1,
      })
    ).devices[0]!;
    const lifecycleStart = telemetry.length;
    await expect(
      Promise.all([
        service.inspectDeviceParameters({
          index: track.index,
          expectedReference: track.reference,
          expectedName: track.name,
          deviceIndex: device.index,
          expectedDeviceReference: device.reference,
          expectedDeviceName: device.name,
          offset: 0,
          limit: 1,
        }),
        service.ping(),
      ]),
    ).resolves.toEqual([expect.objectContaining({ total: 3 }), { pong: true }]);

    const lifecycle = telemetry
      .slice(lifecycleStart)
      .filter(
        ({ name, attributes }) =>
          ["devices.inspect_parameters", "system.ping"].includes(
            String(attributes.command),
          ) &&
          [
            "bridge.request.queued",
            "bridge.request.dispatched",
            "bridge.request.completed",
          ].includes(name),
      );
    expect(lifecycle.map(({ name }) => name)).toEqual([
      "bridge.request.queued",
      "bridge.request.queued",
      "bridge.request.dispatched",
      "bridge.request.completed",
      "bridge.request.dispatched",
      "bridge.request.completed",
    ]);
    const parameterDispatch = lifecycle.find(
      ({ name, attributes }) =>
        name === "bridge.request.dispatched" &&
        attributes.command === "devices.inspect_parameters",
    );
    expect(parameterDispatch?.attributes).toMatchObject({
      timeoutClass: "long",
      timeoutMs: 1_000,
    });
    const pingCompleted = lifecycle.find(
      ({ name, attributes }) =>
        name === "bridge.request.completed" &&
        attributes.command === "system.ping",
    );
    expect(pingCompleted?.attributes).toMatchObject({
      timeoutClass: "normal",
      timeoutMs: 200,
    });
    expect(pingCompleted?.attributes.queueWaitMs).toBeGreaterThanOrEqual(250);
    expect(pingCompleted?.attributes.totalDurationMs).toBeGreaterThan(200);
    await service.stop();
  });

  it("cancels in-flight and queued requests when stopped", async () => {
    const port = await startSimulator(token, {
      delayCommand: "system.ping",
      delayMs: 100,
    });
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      requestTimeoutMs: 200,
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });

    await service.start();
    const resultsPromise = Promise.allSettled([service.ping(), service.ping()]);
    await waitFor(
      () =>
        telemetry.filter(
          ({ name, attributes }) =>
            name === "bridge.request.queued" &&
            attributes.command === "system.ping",
        ).length === 2,
    );
    await service.stop();

    const results = await resultsPromise;
    expect(results.every(({ status }) => status === "rejected")).toBe(true);
    expect(
      telemetry.filter(
        ({ name, attributes }) =>
          name === "bridge.request.cancelled" &&
          attributes.command === "system.ping",
      ),
    ).toHaveLength(2);
  });

  it("rejects and records request queue saturation", async () => {
    const port = await startSimulator(token, {
      delayCommand: "system.ping",
      delayMs: 40,
    });
    const telemetry: TelemetryEventEnvelope[] = [];
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
      requestTimeoutMs: 80,
      requestQueueLimit: 1,
      telemetry: {
        enqueue: (event) => {
          telemetry.push(telemetryEventEnvelopeSchema.parse(event));
        },
      },
    });

    await service.start();
    const first = service.ping();
    await expect(service.ping()).rejects.toMatchObject({
      code: "queue_full",
      retryable: true,
    });
    await expect(first).resolves.toEqual({ pong: true });
    expect(
      telemetry.find(
        ({ name, attributes }) =>
          name === "bridge.request.failed" &&
          attributes.errorCode === "queue_full",
      )?.attributes,
    ).toMatchObject({
      command: "system.ping",
      queueDepth: 1,
      queueLimit: 1,
    });
    await service.stop();
  });

  it("reports a connection error without crashing startup", async () => {
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port: 1,
      requestTimeoutMs: 100,
    });

    await service.start();

    expect(await service.getStatus()).toMatchObject({
      state: "error",
      code: "connection_failed",
    });
  });

  it("preserves authentication failures as stable connection errors", async () => {
    const port = await startSimulator(
      "different-token-that-is-at-least-thirty-two-characters",
    );
    const service = new AbletonBridgeService({
      authenticationToken: token,
      events: new InMemoryEventPublisher(),
      port,
    });

    await service.start();

    expect(await service.getStatus()).toMatchObject({
      state: "error",
      code: "authentication_failed",
    });
  });
});
