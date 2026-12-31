import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decisionRecordingStore } from "@ableton-agent/project-state";
import {
  DecisionRecorder,
  type RecordingStorage,
} from "./decision-recording.js";
import { describe, it, expect, vi } from "vitest";
import {
  extractListeningFeature,
  inspectSessionListeningSourceResultSchema,
  listeningWindows,
  MonitoringObserver,
  type LaunchSessionClipParams,
} from "@ableton-agent/protocol";
import { createSyntheticMetricListeningObservation } from "@ableton-agent/protocol/testing";
import {
  decisionOperationSchema,
  decisionResultSchema,
  synthDrumPreset,
  type DecisionConfiguration,
  type DecisionMonitor,
  type LiveEventOccurrence,
  type DecisionView,
} from "@ableton-agent/agent-config/schemas";
import { createDecisionEvaluator } from "./decision-evaluator.js";
import { createDecisionAgents } from "./decision-agents.js";
import type { LiveEventRuntimeState } from "./live-event-runtime.js";
import {
  intensityCue,
  decisionState,
  validatePolicy,
  type DecisionProvider,
} from "./decision-model.js";
import {
  createMonitoringSnapshot,
  type MonitoringBarFeatures,
  type MonitoringBarReport,
} from "./monitoring-stream.js";
import type { MonitoringPassPlan } from "./monitoring-controller.js";

const owner = { liveSetId: "Set", sessionId: "session", agentId: "agent" };
const lead = randomUUID();
const clip = {
  sceneIndex: 1,
  expectedClipName: "Sparse",
  expectedClipReference: randomUUID(),
  role: "sparse",
  description: "Two kicks",
};
const monitor: DecisionMonitor = {
  kind: "monitor",
  enabled: true,
  responseMode: "automatic",
  listenerId: "lead",
  sourceDeviceReference: randomUUID(),
  sourceTrackReference: lead,
  trigger: "event",
  events: ["pattern-established"],
  inputs: [],
  historyBars: 1,
};
const scope: DecisionConfiguration = {
  name: "Accompaniment",
  wires: [monitor],
  clips: [clip],
  track: { index: 1, expectedReference: randomUUID(), expectedName: "Drums" },
  model: "tev1:0.8b",
  policy: {
    minDwellBars: 1,
    emptyClip: "Leave space",
    instructions: "Enter on a repeat",
  },
};
const plan: MonitoringPassPlan = {
  startBeat: 0,
  endBeat: 32,
  tracks: [
    {
      listenerId: "lead",
      trackReference: lead,
      deviceReference: monitor.sourceDeviceReference,
    },
  ],
  alignment: {
    version: 1,
    coordinate: "transport-beats",
    meter: { numerator: 4, denominator: 4 },
    barOriginBeat: 0,
    tempoBpm: 120,
    tempoEvidence: "message-rate-monitored-constant",
    provenance: "capture-snapshot/v1",
  },
};
function bar(n: number): MonitoringBarReport {
  const songBeat = (n - 1) * 4;
  const measured: MonitoringBarFeatures = {
    features: [],
    segment: {
      order: n,
      kind: "bar",
      coordinate: "transport-beats",
      sampleRate: 48000,
      alignment: plan.alignment,
      alignmentReason: null,
      startBeat: songBeat,
      endBeat: songBeat + 4,
      startSample: (n - 1) * 96000,
      endSample: n * 96000,
    },
  };
  return {
    memory: { recent: [], reference: null },
    listenerId: "lead",
    bar: n,
    songBeat,
    episodes:
      n === 2
        ? [
            {
              kind: "pattern-established",
              bar: 2,
              songBeat,
              periodBars: 1,
              patternVersion: 1,
              maxDistance: 0,
            },
          ]
        : [],
    snapshot: createMonitoringSnapshot(
      {
        state: "tracking",
        periodBars: 1,
        patternVersion: 1,
        barsObserved: n,
        lastBar: n,
        lastDistance: 0,
        threshold: 0.25,
      },
      { ...plan.tracks[0]!, ...measured, passId: "pass", sequence: n },
    ),
    measured,
  };
}

const answer = { choice: "sparse", probabilities: { empty: 0, sparse: 1 } };
async function setup(
  start = scope,
  granted = true,
  checkInstalled?: DecisionProvider["checkInstalled"],
  storage?: RecordingStorage,
  inspectBindings?: Parameters<typeof createDecisionAgents>[6],
) {
  const state = {
    transportPlaying: false,
    globalBeat: 0,
    startTimeBeats: 0,
    playingPosition: 0,
    targetPlaying: false,
    targetTriggered: false,
    targetRecording: false,
    playingSlotIndex: -1,
    arrangementEmpty: true,
    firedSlotIndex: -1,
    selectedClipReference: null as string | null,
  };
  const decide = vi.fn<DecisionProvider["decide"]>().mockResolvedValue(answer);
  const record = vi.fn();
  const liveContext = vi.fn(() => "Bass: playing");
  const inspecting = vi.fn<() => Promise<void>>();
  function delayInspection() {
    let release!: () => void;
    inspecting.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    return release;
  }
  const launch = vi.fn(async (params: LaunchSessionClipParams) => {
    const before = {
      trackPlayingSceneIndex: null,
      trackPlayingClipReference: null,
      targetIsPlaying: false,
      targetIsTriggered: false,
    };
    return {
      verified: true as const,
      before,
      after: { ...before, targetIsTriggered: true },
      clip: {
        reference: params.expectedClipReference,
        trackReference: params.expectedReference,
        trackIndex: 1,
        sceneIndex: 1,
        name: "Sparse",
        length: 4,
        noteCount: 2,
        kind: "midi" as const,
      },
    };
  });
  const stop =
    vi.fn<
      NonNullable<
        Parameters<typeof createDecisionEvaluator>[0]["executeTracksOperation"]
      >
    >();
  const live: Parameters<typeof createDecisionEvaluator>[0] = {
    executeTracksOperation: stop,
    inspectMidiNotes: vi.fn(),
    getLiveIdentity: async () => ({
      liveSetId: "Set",
      liveSetName: "Set",
      saved: true,
      diagnostics: [],
    }),
    inspectSessionListeningSource: async ({ target, queryId }) => {
      await inspecting();
      return inspectSessionListeningSourceResultSchema.parse({
        target,
        queryId,
        schemaVersion: 1,
        projectRevision: 1,
        evidence: "message-rate-only",
        nativeAlignment: "unverified",
        sourceKind: "midi",
        positionUnit: "beats",
        before: state,
        after: state,
        settings: {
          tempoBpm: 120,
          signatureNumerator: 4,
          signatureDenominator: 4,
          clipSignatureNumerator: 4,
          clipSignatureDenominator: 4,
          globalQuantization: 4,
          launchQuantization: 0,
          launchMode: 0,
          legato: false,
          followActionEnabled: false,
          startMarker: 0,
          endMarker: 4,
          loopStart: 0,
          loopEnd: 4,
          looping: true,
        },
      });
    },
    launchSessionClip: launch,
  };
  const snapshot: Parameters<
    typeof createDecisionAgents
  >[1]["snapshot"] = () => ({
    status: "armed",
    startBeat: 0,
    nextSequence: 0,
    episodes: [],
    tracks: [
      {
        ...plan.tracks[0]!,
        pending: false,
        barsRemaining: null,
        state: "armed",
        periodBars: null,
        patternVersion: 0,
        lastBar: null,
        lastDistance: null,
      },
    ],
  });
  const view: DecisionView = {
    agentId: randomUUID(),
    playbackEnabled: true,
    granted,
    configuration: start,
    version: 1,
    status: "waiting",
    playing: null,
    queued: null,
    skippedBars: 0,
    decisions: [],
  };
  const evaluator = createDecisionEvaluator(
    live,
    view,
    owner,
    record,
    { decide },
    liveContext,
  );
  const eventSource = vi.fn<Parameters<typeof createDecisionAgents>[3]>();
  const arm = vi.fn(async () => snapshot());
  const disarm = vi.fn(async () => snapshot());
  const agents = createDecisionAgents(
    live,
    { snapshot, arm, disarm },
    record,
    eventSource,
    { decide, ...(checkInstalled && { checkInstalled }) },
    storage,
    inspectBindings,
  );
  state.transportPlaying = true;
  state.globalBeat = 13;
  return {
    state,
    live,
    decide,
    evaluator,
    view,
    agents,
    eventSource,
    stop,
    launch,
    record,
    liveContext,
    inspecting,
    arm,
    disarm,
    delayInspection,
    inspectMidiNotes: vi.mocked(live.inspectMidiNotes),
  };
}

describe("Wiring decision agents", () => {
  it("restores a reopened Set's monitor and clip bank without transferring launch approval", async () => {
    const saved = structuredClone(scope);
    saved.track!.expectedReference = randomUUID();
    saved.clips[0]!.expectedClipReference = randomUUID();
    saved.wires = [
      {
        ...monitor,
        sourceDeviceReference: randomUUID(),
        sourceTrackReference: randomUUID(),
      },
    ];
    const bindings = {
      tracks: [
        { reference: lead, name: "Lead", index: 0, kind: "audio" as const },
        {
          reference: scope.track!.expectedReference,
          name: "Drums",
          index: 1,
          kind: "midi" as const,
        },
      ],
      clips: [
        {
          reference: clip.expectedClipReference,
          trackReference: scope.track!.expectedReference,
          name: clip.expectedClipName,
          sceneIndex: clip.sceneIndex,
          kind: "midi" as const,
        },
      ],
      listeners: [] as MonitoringPassPlan["tracks"],
    };
    const { agents, arm } = await setup(
      scope,
      false,
      undefined,
      undefined,
      async () => bindings,
    );
    const persist = vi.fn();
    agents.subscribe(persist);
    const entry = {
      id: randomUUID(),
      configuration: saved,
      version: 20,
      playbackEnabled: true,
      approvedLiveSetId: owner.liveSetId,
    };
    agents.restore(owner, entry);
    await vi.waitFor(() =>
      expect(agents.list(owner.sessionId)[0]!.agent.status).toBe("blocked"),
    );
    expect(arm).not.toHaveBeenCalled();
    bindings.listeners = plan.tracks;
    agents.reconnect();
    await vi.waitFor(() => expect(persist).toHaveBeenCalledWith(owner));
    expect(agents.list(owner.sessionId)[0]!.agent).toMatchObject({
      version: 21,
      configuration: scope,
      granted: false,
      playbackEnabled: true,
    });
    expect(arm).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedDevices: new Map([
          [monitor.listenerId, monitor.sourceDeviceReference],
        ]),
      }),
      expect.anything(),
    );

    agents.bind(undefined, undefined, []);
    arm.mockClear();
    bindings.clips[0]!.name = "Different clip";
    agents.restore(owner, entry);
    await vi.waitFor(() =>
      expect(agents.list(owner.sessionId)[0]!.agent.status).toBe("blocked"),
    );
    expect(agents.list(owner.sessionId)[0]!.agent.configuration).toEqual(saved);
    expect(arm).not.toHaveBeenCalled();
  });
  it("requires empty MIDI for silence and never interprets missing measurements as silence", async () => {
    const preset = synthDrumPreset(
      Array.from({ length: 4 }, (_, sceneIndex) => ({
        ...clip,
        sceneIndex,
        expectedClipReference: randomUUID(),
      })),
    );
    const config = {
      ...scope,
      ...preset,
      wires: [{ ...monitor, ...preset.monitor }],
    };
    validatePolicy(config);
    const { evaluator, inspectMidiNotes, decide, launch, view } =
      await setup(config);
    const silent = preset.clips[3]!;
    inspectMidiNotes.mockResolvedValue({
      clip: {
        reference: silent.expectedClipReference,
        trackReference: scope.track!.expectedReference,
        trackIndex: 1,
        sceneIndex: 3,
        name: "Sparse",
        length: 4,
        noteCount: 1,
      },
      notes: [],
      offset: 0,
      limit: 1,
      totalNotes: 1,
      truncated: true,
    });
    await expect(
      evaluator.validate(new AbortController().signal),
    ).rejects.toThrow("empty looping MIDI");
    expect(inspectMidiNotes).toHaveBeenCalledWith(
      expect.objectContaining({
        sceneIndex: 3,
        expectedClipReference: silent.expectedClipReference,
      }),
    );
    evaluator.onBar(bar(3), "pass", plan);
    await vi.waitFor(() =>
      expect(view.decisions[0]?.outcome).toContain("Missing synth"),
    );
    expect(decide).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });
  const context = {
    ...owner,
    trace: {
      traceId: randomUUID(),
      correlationId: randomUUID(),
      causationId: randomUUID(),
    },
  };
  it("records shared evidence once, reopens and reprojects the same decisions without Live", async () => {
    const dir = await mkdtemp(join(tmpdir(), "decision-take-"));
    const path = join(dir, "decision-recordings.sqlite");
    const storage = { path: async () => path, store: decisionRecordingStore };
    const { agents, decide, inspecting, launch, state } = await setup(
      scope,
      false,
      undefined,
      storage,
    );
    const recorder = agents.recording!;
    agents.bind(owner.sessionId, owner.liveSetId, [owner.agentId]);
    try {
      const projection = {
        fields: ["level-grid/v1" as const, "events" as const],
        resolution: "beat" as const,
        bars: 2 as const,
        channel: "all" as const,
        compare: [],
      };
      const other: DecisionMonitor = {
        ...monitor,
        listenerId: "other",
        responseMode: "next-prompt",
      };
      const configuration: DecisionConfiguration = {
        ...scope,
        wires: [
          { ...monitor, trigger: "bar", stateProjection: [projection] },
          other,
        ],
      };
      const multi = {
        ...plan,
        tracks: [...plan.tracks, { ...plan.tracks[0]!, listenerId: "other" }],
      };
      const create = async () =>
        (
          await agents.execute(
            { action: "create-decision-agent", configuration },
            owner,
            context,
          )
        ).agents[0]!;
      const agent = await create();
      await create();
      const inspect = { action: "inspect-decision-recording" as const };
      expect(
        (await agents.execute(inspect, owner, context)).review?.takes,
      ).toEqual([]);
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
      agents.onBar({ ...bar(1), listenerId: "other" }, "pass", multi);
      await recorder.start(owner.sessionId, [owner.agentId]);
      const sample = createSyntheticMetricListeningObservation({
        startSample: 0,
        endBeat: 4,
        tempoBpm: 351.5625,
      });
      const range = {
        ...sample.geometry,
        grid: {
          meter: plan.alignment.meter,
          phaseBeats: 0,
          cells: sample.geometry.rows,
        },
      };
      const observer = new MonitoringObserver<MonitoringBarFeatures>({
        distance: () => 0,
        maxWindowBars: 8,
        matchThreshold: 0.1,
      });
      for (const n of [2, 3, 6, 7]) {
        const report = bar(n);
        for (const frame of sample.metrics["spectral-centroid"].records)
          frame.centroidHz = n === 2 ? 500 : 2500;
        const measured = {
          ...report.measured!,
          features: [
            extractListeningFeature("level-grid/v1", sample, range),
            extractListeningFeature("centroid-grid/v1", sample, range),
          ],
        };
        const prior = observer.memory.recent;
        observer.observeBar({
          bar: n,
          songBeat: report.songBeat,
          features: measured,
        });
        const snapshot = createMonitoringSnapshot(observer.snapshot(), {
          ...multi.tracks[0]!,
          ...measured,
          prior,
          passId: "private-pass",
          sequence: n,
        });
        state.globalBeat = n * 4 + 1;
        agents.onBar(
          { ...report, measured, snapshot, memory: observer.memory },
          "pass",
          multi,
        );
        await vi.waitFor(() =>
          expect(
            agents
              .list(owner.sessionId)
              .every((a) => a.agent.decisions.at(-1)?.bar === n),
          ).toBe(true),
        );
      }
      await recorder.stop();
      expect(recorder.status.error).toBeUndefined();
      expect((await readFile(path)).toString()).not.toMatch(
        /private-pass|tempoBpm|sealedAt|songBeat/,
      );
      const liveCalls = inspecting.mock.calls.length;
      const reopened = new DecisionRecorder(storage, () => {}, { decide });
      reopened.bind(owner.sessionId);
      expect(reopened.active).toBe(false);
      expect(
        (await reopened.review(owner, inspect, context)).takes,
      ).toMatchObject([
        { take: 1, observations: 4, decisions: 8, status: "complete" },
      ]);
      expect(
        (
          await reopened.review(
            { ...owner, agentId: "other" },
            inspect,
            context,
          )
        ).takes,
      ).toEqual([]);
      const query = { take: 1, agentId: agent.agentId };
      const recorded = await reopened.review(
        owner,
        { ...inspect, ...query, detail: "decisions" },
        context,
      );
      const first = recorded.rows[0];
      if (first?.kind !== "decision")
        throw new Error("Expected a recorded inference");
      expect(first.request).toEqual(
        decide.mock.calls.find(([r]) => r.state.includes("Monitor other"))?.[0],
      );
      expect(JSON.stringify(first.request)).not.toContain("centroid");
      const replay = {
        ...query,
        action: "replay-decisions" as const,
        mode: "independent" as const,
        candidate: {
          projections: [
            {
              listenerId: "lead",
              stateProjection: [
                { ...projection, fields: ["centroid-grid/v1" as const] },
              ],
            },
          ],
        },
      };
      decide.mockClear();
      const independent = await reopened.review(owner, replay, context);
      expect(decide).toHaveBeenCalledTimes(4);
      expect(decide.mock.calls[1]![0].state).toMatch(
        /Current clip: none.*Spectral centroid.*500.*2500.*Monitor other \(2 bars old\)/s,
      );
      decide.mockClear();
      decide
        .mockResolvedValueOnce(answer)
        .mockResolvedValueOnce(answer)
        .mockResolvedValueOnce({
          choice: "empty",
          probabilities: { empty: 1, sparse: 0 },
        });
      const sequential = await reopened.review(
        owner,
        { ...replay, mode: "sequential" },
        context,
      );
      const observations = await reopened.review(
        owner,
        {
          ...inspect,
          ...query,
          detail: "observations",
          listenerId: "lead",
          fields: ["centroid-grid/v1"],
          limit: 1,
        },
        context,
      );
      expect(observations.rows[0]).toMatchObject({
        kind: "observation",
        bar: 1,
        measurements: [{ type: "centroid-grid/v1" }],
      });
      expect(observations.nextAfterId).toEqual(first.observations.lead);
      for (const review of [observations, recorded, sequential]) {
        decisionResultSchema.parse({ agents: [], availableEvents: [], review });
      }
      expect(decide.mock.calls[1]![0].state).toContain(
        "Current clip: sparse; bars held: 0",
      );
      expect(decide.mock.calls[2]![0].state).toContain(
        "Current clip: sparse; bars held: 3",
      );
      expect(decide.mock.calls[3]![0].state).toContain(
        "Current clip: none; bars held: 0",
      );
      const page = { ...replay, mode: "sequential" as const, limit: 1 };
      decide.mockResolvedValueOnce(answer);
      const start = await reopened.review(owner, page, context);
      const next = await reopened.review(
        owner,
        {
          ...page,
          replayId: start.replayId!,
          afterId: start.nextAfterId!,
        },
        context,
      );
      expect(next.rows[0]).toMatchObject({ playing: "sparse", held: 0 });
      const compare = {
        action: "compare-decisions" as const,
        replayId: sequential.replayId!,
        againstReplayId: independent.replayId!,
      };
      expect(await reopened.review(owner, compare, context)).toMatchObject({
        changed: 1,
      });
      const cancelled = new AbortController();
      cancelled.abort();
      await expect(
        reopened.review(owner, replay, {
          ...context,
          signal: cancelled.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(decide).toHaveBeenCalledTimes(6);
      decide.mockRejectedValueOnce(new Error("Model unavailable"));
      const failed = await reopened.review(
        owner,
        { ...replay, mode: "sequential", limit: 2 },
        context,
      );
      expect(failed.rows[0]).toMatchObject({
        gap: true,
        after: { error: "Error: Model unavailable" },
      });
      expect(failed.rows[1]).toMatchObject({ playing: null, held: 0 });
      expect(inspecting).toHaveBeenCalledTimes(liveCalls);
      expect(launch).not.toHaveBeenCalled();
      const inspectAgent = {
        action: "inspect-decision-agent" as const,
        agentId: agent.agentId,
      };
      const current = (await agents.execute(inspectAgent, owner, context))
        .agents[0]!;
      expect(current.configuration).toEqual(agent.configuration);
      expect(current.version).toBe(first.revision);
      const edit = {
        action: "update-decision-agent" as const,
        agentId: agent.agentId,
        expectedVersion: first.revision,
        changes: {
          wires: current.configuration.wires.map((wire) =>
            wire.kind === "monitor" && wire.listenerId === "lead"
              ? {
                  ...wire,
                  stateProjection:
                    replay.candidate.projections[0]!.stateProjection,
                }
              : wire,
          ),
        },
      };
      const updated = await agents.execute(edit, owner, context);
      expect(updated.agents[0]).toMatchObject({
        granted: false,
        version: first.revision + 1,
        configuration: { ...current.configuration, ...edit.changes },
      });
      await expect(agents.execute(edit, owner, context)).rejects.toThrow(
        "changed",
      );
      reopened.bind(undefined);
      reopened.bind(owner.sessionId);
      await expect(reopened.review(owner, compare, context)).rejects.toThrow(
        "unavailable",
      );
      await recorder.start(owner.sessionId, [owner.agentId]);
      recorder.bind(undefined);
      await recorder.stop();
      expect(
        (await reopened.review(owner, inspect, context)).takes?.[0],
      ).toMatchObject({ take: 2, status: "complete", decisions: 0 });
      const interrupted = await storage.store.start(path, [owner.agentId]);
      try {
        expect(
          (await reopened.review(owner, inspect, context)).takes?.[0],
        ).toMatchObject({ take: 3, status: "incomplete" });
      } finally {
        await interrupted.finish("interrupted");
      }
    } finally {
      await recorder.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("stops a failed recording without stopping the evaluator", async () => {
    const finish = vi.fn(async () => {});
    const { agents, decide } = await setup(scope, false, undefined, {
      path: async () => "unused",
      store: {
        ...decisionRecordingStore,
        start: async () => ({
          take: 1,
          write: async () => {
            throw new Error("disk full");
          },
          finish,
        }),
      },
    });
    agents.bind(owner.sessionId, owner.liveSetId, [owner.agentId]);
    await agents.execute(
      { action: "create-decision-agent", configuration: scope },
      owner,
      context,
    );
    await agents.recording!.start(owner.sessionId, [owner.agentId]);
    agents.onBar(bar(2), "pass", plan);
    await vi.waitFor(() =>
      expect(agents.recording!.status).toMatchObject({
        active: false,
        error: "Error: disk full",
      }),
    );
    expect(finish).toHaveBeenCalledWith("Error: disk full");
    expect(decide).toHaveBeenCalled();
  });
  it("requires a model and instructions without requiring wiring or running the model", async () => {
    const { agents, arm, inspecting, decide } = await setup();
    const action = "create-decision-agent";
    for (const configuration of [
      { name: "Selector", policy: scope.policy },
      { name: "Selector", model: scope.model },
      { name: "Selector", model: scope.model, policy: { instructions: " " } },
    ])
      expect(
        decisionOperationSchema.safeParse({ action, configuration }).success,
      ).toBe(false);
    const result = await agents.execute(
      decisionOperationSchema.parse({
        action,
        configuration: {
          name: "Selector",
          model: scope.model,
          policy: { instructions: "Follow the bass." },
        },
      }),
      owner,
      context,
    );
    expect(result.agents[0]).toMatchObject({
      granted: false,
      configuration: { wires: [], clips: [] },
      readiness: ["Connect a trigger", "Add a clip choice"],
    });
    expect(arm).not.toHaveBeenCalled();
    expect(inspecting).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    agents.disconnect();
    agents.disconnect();
    expect(agents.list(owner.sessionId)[0]!.agent.version).toBe(
      result.agents[0]!.version,
    );
  });
  it("keeps one clip editable but does not call Ollama until there is a second choice", async () => {
    const checkInstalled = vi.fn(async () => {});
    const { agents, decide } = await setup(scope, false, checkInstalled);
    const agent = (
      await agents.execute(
        {
          action: "create-decision-agent",
          configuration: {
            ...scope,
            policy: { ...scope.policy, emptyClip: undefined },
          },
        },
        owner,
        context,
      )
    ).agents[0]!;
    expect(agent.readiness).toContain("Select at least two choices");
    agents.onBar(bar(2), "pass", plan);
    await Promise.resolve();
    expect(checkInstalled).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
    await agents.execute(
      {
        action: "update-decision-agent",
        ...revision(agent),
        changes: { policy: scope.policy },
      },
      owner,
      context,
    );
    await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
    expect(decide.mock.calls[0]![0].state).toBe("Warmup only.");
    agents.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(decide).toHaveBeenCalledTimes(2));
  });
  it("does not activate event playback when the paired monitor fails to arm", async () => {
    const { agents, arm, eventSource } = await setup();
    const subscribeOccurrence = vi.fn(() => vi.fn());
    eventSource.mockReturnValue({
      subscribeOccurrence,
      getState: () => undefined,
      listStates: () => [],
    });
    arm.mockRejectedValueOnce(new Error("Monitor unavailable"));
    const result = await agents.execute(
      {
        action: "create-decision-agent",
        configuration: {
          ...scope,
          wires: [
            monitor,
            {
              kind: "event",
              eventId: `live-event.${randomUUID()}`,
              enabled: true,
              responseMode: "automatic",
            },
          ],
        },
      },
      owner,
      context,
    );
    expect(result.agents[0]?.status).toBe("blocked");
    expect(subscribeOccurrence).not.toHaveBeenCalled();
    agents.reconnect();
    await vi.waitFor(() => expect(subscribeOccurrence).toHaveBeenCalledOnce());
  });
  it("keeps playback enabled through disconnects and monitor failures", async () => {
    const { agents } = await setup();
    const agent = await createGranted(agents);
    agents.disconnect();
    agents.disconnect();
    expect(agents.list(owner.sessionId)[0]!.agent).toMatchObject({
      granted: true,
      version: agent.version,
      status: "reconnecting",
    });
    agents.interrupt("failed", monitor.listenerId, true);
    expect(agents.list(owner.sessionId)[0]!.agent.granted).toBe(true);
  });
  it("rewires to an event-only trigger, retaining scope and ignoring stopped playback", async () => {
    const { agents, eventSource, state, launch, decide, disarm } =
      await setup();
    const first = await createGranted(agents);
    const eventId = `live-event.${randomUUID()}`;
    const subscribeOccurrence = vi.fn<
      (
        receive: (event: LiveEventOccurrence) => void,
      ) => ReturnType<typeof vi.fn>
    >(() => vi.fn());
    eventSource.mockReturnValue({
      subscribeOccurrence,
      getState: () => undefined,
      listStates: () => [],
    });
    const updated = (
      await agents.execute(
        decisionOperationSchema.parse({
          action: "update-decision-agent",
          ...revision(first),
          changes: {
            wires: [
              {
                kind: "event",
                eventId,
                enabled: true,
                responseMode: "automatic",
              },
            ],
          },
        }),
        owner,
        context,
      )
    ).agents[0]!;
    expect(updated.granted).toBe(true);
    expect(updated.configuration.clips).toEqual(scope.clips);
    expect(disarm).toHaveBeenCalledWith(
      ["lead"],
      expect.anything(),
      first.agentId,
    );
    const emit = subscribeOccurrence.mock.calls[0]![0];
    const event: LiveEventOccurrence = {
      eventId,
      occurrenceId: randomUUID(),
      sequence: 1,
      observedAt: new Date().toISOString(),
      kind: "track.playing_clip_changed",
      target: { trackReference: lead, track: { name: "Keys" } },
      current: { state: "stopped" },
      summary: "Keys stopped",
    };
    state.transportPlaying = false;
    emit(event);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(decide).not.toHaveBeenCalled();
    state.transportPlaying = true;
    state.globalBeat = 1;
    emit({ ...event, occurrenceId: randomUUID(), sequence: 2 });
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    expect(launch.mock.calls[0]![0].jam?.targetBeat).toBe(4);
    expect(decide.mock.calls[0]![0].state).toContain(eventId);
    await agents.execute(
      {
        action: "update-decision-agent",
        ...revision(updated),
        changes: { wires: [] },
      },
      owner,
      context,
    );
    expect(subscribeOccurrence.mock.results[0]!.value).toHaveBeenCalledOnce();
    expect(agents.list(owner.sessionId)[0]!.agent).toMatchObject({
      granted: true,
      readiness: ["Connect a trigger"],
    });
  });
  it.each([true, false])(
    "combines simultaneous trigger reports once, first source leads: %s",
    async (first) => {
      const other: DecisionMonitor = {
        ...monitor,
        listenerId: "second",
        sourceDeviceReference: randomUUID(),
        sourceTrackReference: randomUUID(),
      };
      const multi = {
        ...plan,
        tracks: [
          ...plan.tracks,
          {
            listenerId: other.listenerId,
            deviceReference: other.sourceDeviceReference,
            trackReference: other.sourceTrackReference,
          },
        ],
      };
      const { evaluator, decide, launch } = await setup(
        { ...scope, wires: [monitor, other] },
        false,
      );
      const sources = first ? [monitor, other] : [other, monitor];
      for (const source of sources)
        evaluator.onBar(
          { ...bar(2), listenerId: source.listenerId },
          "pass",
          multi,
        );
      await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
      expect(decide.mock.calls[0]![0].state).toMatch(
        /Monitor lead .*Monitor second/s,
      );
      expect(launch).not.toHaveBeenCalled();
    },
  );
  it("labels lagging context, never waits for it or carries it into another pass", async () => {
    const other: DecisionMonitor = {
      ...monitor,
      listenerId: "other",
      responseMode: "next-prompt",
    };
    const multi = {
      ...plan,
      tracks: [...plan.tracks, { ...plan.tracks[0]!, listenerId: "other" }],
    };
    const { evaluator, decide, view } = await setup(
      { ...scope, wires: [monitor, other] },
      false,
    );
    evaluator.onBar({ ...bar(1), listenerId: "other" }, "pass", multi);
    expect(decide).not.toHaveBeenCalled();
    evaluator.onBar(bar(2), "pass", multi);
    await vi.waitFor(() => expect(view.decisions).toHaveLength(1));
    expect(view.decisions[0]!.input).toContain("Monitor other (1 bar old)");
    evaluator.onBar(bar(2), "next", multi);
    await vi.waitFor(() => expect(view.decisions).toHaveLength(2));
    expect(view.decisions[1]!.input).toContain("Monitor other: unknown");
  });
  it.each(["unresolved", "disabled", "resolved"])(
    "routes a %s event into one decision and dispatches only its delegated clip",
    async (status) => {
      const { agents, decide, state, eventSource, launch } = await setup();
      state.transportPlaying = false;
      const id = `live-event.${randomUUID()}`;
      const bass: LiveEventRuntimeState = {
        definition: {
          kind: "track.playing_clip_changed",
          classification: "discrete",
          id,
          name: "Bass playback",
          enabled: status !== "disabled",
          projectId: owner.liveSetId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          target: { track: { name: "Bass", occurrence: 0 } },
        },
        resolution:
          status === "unresolved"
            ? { status: "unresolved", reason: "not-connected" }
            : {
                status: "resolved",
                projectId: owner.liveSetId,
                trackReference: randomUUID(),
                track: { name: "Bass" },
              },
        latestState: {
          kind: "track.playing_clip_changed",
          state: { state: "stopped" },
        },
        history: [],
      } as const;
      eventSource.mockReturnValue({
        getState: () => bass,
        listStates: () => [bass],
      });
      expect(
        (
          await agents.execute(
            { action: "list-decision-agents" },
            owner,
            context,
          )
        ).availableEvents,
      ).toMatchObject(
        status === "disabled" ? [] : [{ id, name: "Bass playback" }],
      );
      const request: DecisionConfiguration = {
        ...scope,
        wires: [
          monitor,
          {
            kind: "event",
            eventId: id,
            enabled: true,
            responseMode: "next-prompt",
          },
        ],
      };
      const started = await createGranted(agents, request);
      state.transportPlaying = true;
      decide.mockClear();
      agents.onBar({ ...bar(2), listenerId: "sibling" }, "pass", plan);
      expect(decide).not.toHaveBeenCalled();
      agents.onBar(bar(2), "pass", plan);
      await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
      expect(decide).toHaveBeenCalledOnce();
      expect(decide.mock.calls[0]![0].state).toContain(
        status === "resolved"
          ? 'Live event "Bass playback": {"kind":"track.playing_clip_changed","state":{"state":"stopped"}}'
          : 'Live event "Bass playback": unknown',
      );
      expect(launch.mock.calls[0]![0].expectedClipReference).toBe(
        clip.expectedClipReference,
      );
      expect(agents.list(owner.sessionId)[0]?.agent.decisions[0]).toMatchObject(
        {
          version: started.version,
          choiceName: clip.expectedClipName,
          outcome: "queued",
        },
      );
    },
  );
  type Agents = ReturnType<typeof createDecisionAgents>;
  const revision = ({ agentId, version }: DecisionView) => ({
    agentId,
    expectedVersion: version,
  });
  async function createGranted(agents: Agents, configuration = scope) {
    const created = (
      await agents.execute(
        { action: "create-decision-agent", configuration },
        owner,
        context,
      )
    ).agents[0]!;
    const grant = {
      action: "grant-decision-agent-actions" as const,
      ...revision(created),
    };
    await agents.authorize(owner, grant, async () => true);
    return (await agents.execute(grant, owner, context)).agents[0]!;
  }
  it("requires a new grant before a launch-only agent can stop the track", async () => {
    const { agents, state, stop, decide } = await setup();
    state.playingSlotIndex = clip.sceneIndex;
    state.selectedClipReference = clip.expectedClipReference;
    const authorized = await createGranted(agents, {
      ...scope,
      clips: [
        clip,
        {
          ...clip,
          role: "drive",
          expectedClipReference: randomUUID(),
          sceneIndex: 2,
        },
      ],
      policy: { ...scope.policy, emptyClip: undefined },
    });
    expect(authorized.playing).toBe(clip.role);
    const {
      agents: [updated],
    } = await agents.execute(
      {
        action: "update-decision-agent",
        ...revision(authorized),
        changes: { policy: scope.policy },
      },
      owner,
      context,
    );
    expect(updated?.granted).toBe(false);
    decide.mockResolvedValueOnce({
      choice: "empty",
      probabilities: { empty: 1 },
    });
    agents.onBar(bar(2), "pass", plan);
    await vi.waitFor(() =>
      expect(agents.list(owner.sessionId)[0]?.agent.decisions[0]?.outcome).toBe(
        "shadow",
      ),
    );
    expect(stop).not.toHaveBeenCalled();
  });
  it("allows two independent targets and drops only the changed bank's permission", async () => {
    const { agents, launch } = await setup();
    const first = await createGranted(agents);
    const second = await createGranted(agents, {
      ...scope,
      name: "Bass",
      track: {
        index: 2,
        expectedName: "Bass",
        expectedReference: randomUUID(),
      },
      clips: [{ ...clip, expectedClipReference: randomUUID() }],
    });
    agents.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
    expect(
      launch.mock.calls.map(([params]) => params.expectedReference),
    ).toEqual([
      first.configuration.track!.expectedReference,
      second.configuration.track!.expectedReference,
    ]);
    await agents.execute(
      {
        action: "update-decision-agent",
        ...revision(first),
        changes: { clips: [{ ...clip, expectedClipReference: randomUUID() }] },
      },
      owner,
      context,
    );
    expect(agents.list(owner.sessionId).map((d) => d.agent.granted)).toEqual([
      false,
      true,
    ]);
  });
  it("keeps playback approval across a recorded first-bar mismatch and Stop recording", async () => {
    const dir = await mkdtemp(join(tmpdir(), "decision-playback-"));
    const { agents, state, launch } = await setup(scope, false, undefined, {
      path: async () => join(dir, "decision-recordings.sqlite"),
      store: decisionRecordingStore,
    });
    agents.bind(owner.sessionId, owner.liveSetId, [owner.agentId]);
    const agent = await createGranted(agents, {
      ...scope,
      wires: [{ ...monitor, trigger: "bar", includePattern: true }],
    });
    const recorder = agents.recording!;
    try {
      await recorder.start(owner.sessionId, [owner.agentId]);
      state.playingSlotIndex = 4;
      agents.onBar(bar(1), "pass", plan);
      await vi.waitFor(() =>
        expect(
          agents.list(owner.sessionId)[0]!.agent.decisions[0]?.outcome,
        ).toBe("playback changed"),
      );
      expect(launch).not.toHaveBeenCalled();
      expect(agents.list(owner.sessionId)[0]!.agent).toMatchObject({
        playbackEnabled: true,
        granted: true,
        version: agent.version,
      });
      state.playingSlotIndex = -1;
      agents.onBar(bar(2), "pass", plan);
      await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
      await recorder.stop();
      expect(agents.list(owner.sessionId)[0]!.agent).toMatchObject({
        playbackEnabled: true,
        granted: true,
        version: agent.version,
        queued: clip.role,
      });
    } finally {
      await recorder.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("allows large projections but still checks summary windows and formats", () => {
    const input = {
      feature: "mel-grid/v1",
      channel: "all",
      format: "mean",
      source: "statistics",
    } as const;
    const check = (inputs: DecisionMonitor["inputs"], historyBars = 4) =>
      validatePolicy({
        ...scope,
        wires: [{ ...monitor, inputs, historyBars }],
      });
    expect(() => check([input])).not.toThrow();
    expect(() => check([{ ...input, channel: "right" }])).not.toThrow();
    expect(() => check([{ ...input, source: "trends" }], 3)).not.toThrow();
    expect(() => check([{ ...input, source: "deviations" }], 3)).toThrow(
      "historyBars",
    );
    expect(() => check([{ ...input, format: "change" }])).toThrow(
      "format mean",
    );
  });
  it("delivers rich instructions, clip choices and longer history without clipping", async () => {
    const clips = Array.from({ length: 9 }, (_, sceneIndex) => ({
      ...clip,
      sceneIndex,
      expectedClipReference: randomUUID(),
      role: `beat${sceneIndex}`,
      description: "syncopated hats and soft kicks; ".repeat(6).trim(),
    }));
    const instructions = "Follow the synth, leaving space for fills. "
      .repeat(32)
      .trim();
    const { agents, decide, state } = await setup();
    const config = decisionOperationSchema.parse({
      action: "create-decision-agent",
      configuration: {
        ...scope,
        clips,
        policy: { ...scope.policy, instructions },
        wires: [
          {
            ...monitor,
            historyBars: 9,
            inputs: Array.from({ length: 9 }, () => ({
              feature: "level-grid/v1",
              channel: "left",
              format: "values",
            })),
          },
        ],
      },
    });
    await agents.execute(config, owner, context);
    state.globalBeat = 41;
    const recent = [];
    const feature = extractListeningFeature(
      "level-grid/v1",
      createSyntheticMetricListeningObservation(),
    );
    for (let n = 1; n <= 10; n++) {
      const report = bar(n);
      const measured = {
        ...report.measured!,
        features: [{ ...feature, values: Array<number>(32).fill(n / 10) }],
      };
      recent.push({ bar: n, songBeat: report.songBeat, features: measured });
      agents.onBar(
        {
          ...report,
          measured,
          memory: { recent: recent.slice(-8), reference: null },
          episodes:
            n === 10
              ? [
                  {
                    kind: "pattern-established",
                    bar: n,
                    songBeat: report.songBeat,
                    periodBars: 1,
                    patternVersion: 1,
                    maxDistance: 0,
                  },
                ]
              : [],
        },
        "pass",
        plan,
      );
    }
    await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
    const request = decide.mock.calls[0]![0];
    expect(request.instructions).toBe(instructions);
    expect(request.criteria.beat8).toBe(clips[8]!.description);
    const rows = request.state
      .split("\n")
      .filter((line) => line.startsWith("history "));
    expect(rows).toHaveLength(9);
    expect(rows[0]!.split(": ")[1]!.split(" / ")).toEqual(
      Array.from({ length: 9 }, (_, i) =>
        Array(16)
          .fill((i + 2) / 10)
          .join(" "),
      ),
    );
  });
  it("shares one snapshot across agents but isolates projections and launch authority", async () => {
    const { agents, launch, decide } = await setup();
    const input = {
      feature: "level-grid/v1",
      channel: "left",
      format: "mean",
    } as const;
    const first = await createGranted(agents, {
      ...scope,
      wires: [
        {
          ...monitor,
          trigger: "both",
          historyBars: 2,
          inputs: [{ ...input, source: "statistics" }],
        },
      ],
    });
    const other = (
      await agents.execute(
        {
          action: "create-decision-agent",
          configuration: {
            ...scope,
            name: "Other",
            wires: [
              {
                ...monitor,
                inputs: [
                  { ...input, source: "trends", channel: "right" },
                  { ...input, source: "deviations", channel: "all" },
                  {
                    ...input,
                    source: "trends",
                    feature: "centroid-grid/v1",
                    channel: "all",
                  },
                ],
              },
            ],
          },
        },
        owner,
        context,
      )
    ).agents[0]!;
    const grant = {
      action: "grant-decision-agent-actions" as const,
      ...revision(other),
    };
    await expect(
      agents.authorize(owner, grant, async () => true),
    ).rejects.toThrow("already controls");
    await expect(agents.execute(grant, owner, context)).rejects.toThrow(
      "Explicit",
    );
    decide.mockClear();
    const report = bar(2);
    const snapshot = {
      ...report.snapshot,
      projection: {
        ...report.snapshot.projection,
        ...listeningWindows({ [input.feature]: [0, 0.25] }, [
          { [input.feature]: [1, 0.5] },
        ]),
      },
    };
    agents.onBar({ ...report, snapshot }, "pass", plan);
    agents.onBar({ ...report, snapshot }, "pass", plan);
    await vi.waitFor(() =>
      expect(
        agents.list(owner.sessionId).map((d) => d.agent.decisions[0]?.outcome),
      ).toEqual(["queued", "shadow"]),
    );
    expect(launch).toHaveBeenCalledOnce();
    expect(decide).toHaveBeenCalledTimes(2);
    const rows = agents
      .list(owner.sessionId)
      .map(({ agent }) => agent.decisions[0]!);
    expect(rows.map((row) => row.snapshotId)).toEqual([
      snapshot.id,
      snapshot.id,
    ]);
    expect(rows[0]!.input.split("\n").slice(2)).toEqual([
      "statistics level-grid left 2 bars (count mean min max variance; linear-amplitude, variance linear-amplitude²): 2 0.5 0 1 0.25",
    ]);
    expect(rows[1]!.input.split("\n").slice(2)).toEqual([
      "trends level-grid right (delta linear-amplitude, run bars): -0.25 1",
      "deviations level-grid all vs prior 1-bar mean linear-amplitude: -1 -0.25",
      "trends centroid-grid all (delta Hz, run bars): ? ?",
    ]);
    await agents.execute(
      { action: "delete-decision-agent", ...revision(first) },
      owner,
      context,
    );
    expect(agents.list(owner.sessionId)).toHaveLength(1);
    await expect(
      agents.execute(
        { action: "inspect-decision-agent", agentId: other.agentId },
        { ...owner, agentId: "another" },
        context,
      ),
    ).rejects.toThrow("not found");
  });
  it("invalidates pending approval on edit and restores the saved playback choice", async () => {
    const { agents } = await setup();
    const first = await createGranted(agents, { ...scope, model: "tev1:4b" });
    const grant = {
      action: "grant-decision-agent-actions" as const,
      ...revision(first),
    };
    const approved = await agents.authorize(owner, grant, async () => {
      await agents.execute(
        decisionOperationSchema.parse({
          action: "update-decision-agent",
          ...revision(first),
          changes: { name: "New name" },
        }),
        owner,
        context,
      );
      return true;
    });
    expect(approved).toBe(false);
    const edited = agents.list(owner.sessionId)[0]!.agent;
    expect(edited).toMatchObject({
      granted: true,
      configuration: { model: "tev1:4b" },
    });
    agents.bind(undefined, undefined, []);
    agents.restore(owner, {
      id: first.agentId,
      version: edited.version,
      configuration: edited.configuration,
      playbackEnabled: true,
      approvedLiveSetId: "different-set",
    });
    expect(agents.list(owner.sessionId)[0]?.agent.granted).toBe(false);
    agents.bind(undefined, undefined, []);
    agents.restore(owner, {
      id: first.agentId,
      version: edited.version,
      configuration: edited.configuration,
      playbackEnabled: true,
      approvedLiveSetId: owner.liveSetId,
    });
    expect(agents.list(owner.sessionId)[0]?.agent).toMatchObject({
      granted: true,
      playing: null,
      queued: null,
      decisions: [],
    });
    const revoked = (
      await agents.execute(
        { action: "revoke-decision-agent-actions", ...revision(edited) },
        owner,
        context,
      )
    ).agents[0]!;
    expect(revoked.playbackEnabled).toBe(false);
    agents.bind(undefined, undefined, []);
    agents.restore(owner, {
      id: revoked.agentId,
      version: revoked.version,
      configuration: revoked.configuration,
      playbackEnabled: revoked.playbackEnabled,
    });
    expect(agents.list(owner.sessionId)[0]?.agent).toMatchObject({
      granted: false,
      playbackEnabled: false,
    });
  });
  it.each(["update", "delete", "revoke", "disconnect", "session close"])(
    "cancels inference on %s",
    async (reason) => {
      const { agents, launch, decide, record } = await setup();
      const session = new AbortController();
      const first = (
        await agents.execute(
          { action: "create-decision-agent", configuration: scope },
          owner,
          { ...context, sessionSignal: session.signal },
        )
      ).agents[0]!;
      const grant = {
        action: "grant-decision-agent-actions" as const,
        ...revision(first),
      };
      await agents.authorize(owner, grant, async () => true);
      const current = (await agents.execute(grant, owner, context)).agents[0]!;
      let release!: () => void;
      decide.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(answer);
          }),
      );
      agents.onBar(bar(2), "pass", plan);
      await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
      if (reason === "update")
        await agents.execute(
          {
            action: "update-decision-agent",
            ...revision(current),
            changes: { name: "Edited" },
          },
          owner,
          context,
        );
      if (reason === "delete")
        await agents.execute(
          { action: "delete-decision-agent", ...revision(current) },
          owner,
          context,
        );
      if (reason === "revoke")
        await agents.execute(
          { action: "revoke-decision-agent-actions", ...revision(current) },
          owner,
          context,
        );
      if (reason === "disconnect") agents.disconnect();
      if (reason === "session close") session.abort();
      release();
      await vi.waitFor(() =>
        expect(record).toHaveBeenCalledWith(
          "decision",
          expect.objectContaining({ outcome: "superseded" }),
        ),
      );
      expect(launch).not.toHaveBeenCalled();
      if (reason === "update" || reason === "revoke") {
        agents.onBar(bar(2), "next", plan);
        await vi.waitFor(() => expect(decide).toHaveBeenCalledTimes(2));
        expect(launch).toHaveBeenCalledTimes(reason === "update" ? 1 : 0);
      }
    },
  );
});
describe("Decision evaluator", () => {
  it("keeps older outcomes available without growing the live model snapshot", async () => {
    const { evaluator, view } = await setup(
      { ...scope, wires: [{ ...monitor, trigger: "bar" }] },
      false,
    );
    for (let n = 1; n <= 42; n++) {
      evaluator.onBar(bar(n), "pass", plan);
      await vi.waitFor(() => expect(view.decisions.at(-1)?.bar).toBe(n), {
        interval: 5,
      });
    }
    expect(view.decisions).toHaveLength(8);
    expect(
      [...evaluator.history, ...view.decisions].map((row) => row.bar),
    ).toEqual(Array.from({ length: 40 }, (_, i) => i + 3));
    expect(evaluator.history[0]).not.toHaveProperty("input");
  });

  it("keeps the playing clip without firing it or offering a duplicate option", async () => {
    const { evaluator, state, view, launch, stop, decide } = await setup();
    state.playingSlotIndex = clip.sceneIndex;
    state.selectedClipReference = clip.expectedClipReference;
    view.playing = await evaluator.validate(new AbortController().signal);
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(view.decisions[0]?.outcome).toBe("hold"));
    expect(decide.mock.calls[0]![0].criteria).toEqual({
      sparse: "Two kicks",
      empty: "Leave space",
    });
    expect(launch).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "verifies quantized Empty clip stop on only the delegated track (confirmed: %s)",
    async (confirmed) => {
      const { evaluator, state, view, launch, stop, decide } = await setup();
      state.playingSlotIndex = clip.sceneIndex;
      state.selectedClipReference = clip.expectedClipReference;
      view.playing = clip.role;
      decide.mockResolvedValueOnce({
        choice: "empty",
        probabilities: { empty: 1 },
      });
      stop.mockImplementationOnce(async () => {
        if (!confirmed) throw new Error("Unconfirmed track stop");
        state.playingSlotIndex = -2;
        state.selectedClipReference = null;
        const summary = {
          reference: scope.track!.expectedReference,
          index: scope.track!.index,
          kind: "regular",
          name: "Drums",
          trackType: "midi",
          colorIndex: null,
          isGroup: false,
          isFolded: false,
          monitoringState: null,
          canBeArmed: true,
          isArmed: false,
          isMuted: false,
          isSoloed: false,
          backToArrangement: false,
        } as const;
        return {
          action: "stop-clips",
          result: { before: summary, after: summary, verified: true },
        };
      });
      evaluator.onBar(bar(2), "pass", plan);
      await vi.waitFor(() =>
        expect(view.decisions[0]?.outcome).toBe(
          confirmed ? "stopped" : "Unconfirmed track stop",
        ),
      );
      expect(stop).toHaveBeenCalledExactlyOnceWith({
        action: "stop-clips",
        target: { kind: "regular", ...scope.track },
        quantized: true,
        jam: {
          targetBeat: 16,
          notBeforeBeat: 13,
          requireSilence: false,
          tempo: 120,
          liveSetId: "Set",
          playing: clip.expectedClipReference,
          playingSlotIndex: clip.sceneIndex,
          clipName: clip.expectedClipName,
        },
      });
      expect(launch).not.toHaveBeenCalled();
      expect(view.granted).toBe(true);
      expect(view.playing).toBe(confirmed ? null : clip.role);
    },
  );
  it("keeps the trigger's context while waiting for launch readback", async () => {
    const { evaluator, view, delayInspection, state } = await setup({
      ...scope,
      wires: [
        monitor,
        { ...monitor, listenerId: "context", responseMode: "next-prompt" },
      ],
    });
    const multi = {
      ...plan,
      tracks: [...plan.tracks, { ...plan.tracks[0]!, listenerId: "context" }],
    };
    view.queued = clip.role;
    state.playingSlotIndex = clip.sceneIndex;
    state.selectedClipReference = clip.expectedClipReference;
    const release = delayInspection();
    evaluator.onBar({ ...bar(1), listenerId: "context" }, "pass", multi);
    evaluator.onBar(bar(2), "pass", multi);
    await Promise.resolve();
    evaluator.onBar({ ...bar(2), listenerId: "context" }, "pass", multi);
    release();
    await vi.waitFor(() => expect(view.decisions).toHaveLength(1));
    expect(view.decisions[0]!.input).toContain("Monitor context (1 bar old)");
  });
  it("keeps pulse, silence, and unavailable measurements distinct", () => {
    const intensity = {
      waitForPattern: true,
      bands: [
        { role: "energetic", minAttacks: 8, minLevel: 0.13 },
        { role: "steady", minAttacks: 5, minLevel: 0.075 },
        { role: "sparse", minAttacks: 1, minLevel: 0.01 },
      ],
    };
    const cue = (positions: number[], level: number | null) =>
      intensityCue(intensity, [
        {
          type: "attack-activity-grid/v1",
          values: Array.from({ length: 16 }, (_, i) =>
            Number(positions.includes(i)),
          ),
        },
        {
          type: "level-grid/v1",
          values: Array.from({ length: 32 }, () => level),
        },
      ]);
    const pulse = cue([0, 4, 8, 12], 0.05364);
    expect(pulse).toContain("X...X...X...X...");
    expect(cue([], 0)).toContain("mean RMS 0; intensity match: none");
    expect(cue([0, 4], null)).toContain("mean RMS ?; intensity match: sparse");
  });
  it("asks the model about a loud rise with no attacks during acquisition, with every delegated choice", async () => {
    const policy: DecisionMonitor = {
      ...monitor,
      trigger: "bar",
      historyBars: 2,
      inputs: [
        {
          source: "current",
          feature: "level-grid/v1",
          channel: "left",
          format: "mean",
        },
        { feature: "level-grid/v1", channel: "left", format: "change" },
        {
          source: "pattern",
          feature: "level-grid/v1",
          channel: "left",
          format: "change",
        },
      ],
      intensity: {
        waitForPattern: false,
        bands: [
          { role: "driving", minAttacks: 8, minLevel: 0.13 },
          { role: "sparse", minAttacks: 1, minLevel: 0.01 },
        ],
      },
    };
    const { evaluator, view, decide, launch, liveContext } = await setup(
      {
        ...scope,
        wires: [
          policy,
          {
            kind: "event",
            enabled: true,
            responseMode: "next-prompt",
            eventId: "bass",
          },
        ],
        clips: [
          clip,
          {
            ...clip,
            role: "driving",
            description: "Full kit",
            sceneIndex: 2,
            expectedClipReference: randomUUID(),
          },
        ],
      },
      false,
    );
    const observation = createSyntheticMetricListeningObservation();
    const observer = new MonitoringObserver<MonitoringBarFeatures>({
      distance: (left, right) =>
        Math.abs(
          left.features[1]!.values![0]! - right.features[1]!.values![0]!,
        ),
      maxWindowBars: 8,
      matchThreshold: 0.05,
    });
    const measure = (n: number, level: number) => {
      const report = bar(n);
      const measured = {
        ...report.measured!,
        features: [
          {
            ...extractListeningFeature("attack-activity-grid/v1", observation),
            values: Array<number>(16).fill(0),
          },
          {
            ...extractListeningFeature("level-grid/v1", observation),
            values: Array<number>(32).fill(level),
          },
        ],
      };
      const episodes = observer.observeBar({
        bar: n,
        songBeat: report.songBeat,
        features: measured,
      });
      return {
        ...report,
        measured,
        episodes,
        snapshot: createMonitoringSnapshot(observer.snapshot(), {
          ...plan.tracks[0]!,
          ...measured,
          passId: "pass",
          sequence: n,
        }),
        memory: observer.memory,
      };
    };
    measure(1, 0.02);
    const report = measure(2, 0.14);
    evaluator.onBar(report, "pass", plan);
    await vi.waitFor(() => expect(view.decisions[0]?.outcome).toBe("shadow"));
    expect(launch).not.toHaveBeenCalled();
    expect(liveContext).toHaveBeenCalledWith(["bass"]);
    expect(decide).toHaveBeenCalledOnce();
    const request = decide.mock.calls[0]![0];
    expect(request.criteria).toEqual({
      empty: "Leave space",
      sparse: "Two kicks",
      driving: "Full kit",
    });
    expect(request.state).toContain(
      "current level-grid left mean linear-amplitude: 0.14",
    );
    expect(request.state).toContain(
      "history level-grid left change linear-amplitude: 0.12",
    );
    expect(request.state).toContain(
      "pattern level-grid left change linear-amplitude: ?",
    );
    expect(request.state).toContain(
      "attacks 0 ................; mean RMS 0.14; intensity match: driving",
    );
    expect(request.state).toContain("Bass: playing");
    expect(view.decisions[0]?.input).toBe(request.state);
    const historyOnly = decisionState(
      {
        ...monitor,
        trigger: "bar",
        historyBars: 2,
        inputs: [
          { feature: "level-grid/v1", channel: "right", format: "mean" },
        ],
      },
      report,
      null,
      0,
      [],
    );
    expect(historyOnly).toContain(
      "history level-grid right mean linear-amplitude: 0.02 / 0.14",
    );
    expect(historyOnly).not.toContain("attacks");
    measure(3, 0.02);
    measure(4, 0.14);
    const drift = decisionState(policy, measure(5, 0.05), null, 0, []);
    expect(drift).toContain("phase 1/2 bar 3");
    expect(drift).toContain(
      "pattern level-grid left change linear-amplitude: 0.03",
    );
    expect(drift).toContain(
      "history level-grid left change linear-amplitude: -0.09",
    );
  });
  it("starts the model during Live inspection but never acts on a stale playing clip", async () => {
    const { evaluator, delayInspection, decide, state, launch, view } =
      await setup();
    const release = delayInspection();
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
    expect(launch).not.toHaveBeenCalled();
    expect(view.decisions).toHaveLength(0);
    state.playingSlotIndex = 4;
    release();
    await vi.waitFor(() =>
      expect(view.decisions[0]?.outcome).toBe("playback changed"),
    );
    expect(view.granted).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  });

  it("waits for a queued launch to be confirmed before asking about the next clip", async () => {
    const { evaluator, inspecting, delayInspection, decide, state, view } =
      await setup();
    view.queued = clip.role;
    state.firedSlotIndex = clip.sceneIndex;
    const release = delayInspection();
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(inspecting).toHaveBeenCalledOnce());
    expect(decide).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() =>
      expect(view.decisions[0]?.outcome).toBe("launch pending"),
    );
    expect(decide).not.toHaveBeenCalled();
  });

  it("does not dispatch when revoked during inference", async () => {
    const { evaluator, view, launch, decide } = await setup();
    decide.mockImplementationOnce(async () => {
      evaluator.interrupt("revoked");
      return answer;
    });
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() =>
      expect(view.decisions[0]?.outcome).toBe("superseded"),
    );
    expect(view.reason).toBe("revoked");
    expect(launch).not.toHaveBeenCalled();
  });
  it("reuses confirmed playback until a Live event invalidates it", async () => {
    const { live, evaluator, inspecting, view, state, launch, decide } =
      await setup({
        ...scope,
        wires: [{ ...monitor, trigger: "bar" }],
      });
    const detach = vi.fn();
    const unsubscribe = vi.fn(async () => undefined);
    live.unsubscribeLiveEvent = unsubscribe;
    let changed!: () => void;
    let id = "";
    live.subscribeLiveEvents = (listener) => {
      changed = () =>
        listener({
          event: "live_event.occurred",
          sequence: 1,
          receivedAt: new Date().toISOString(),
          payload: {
            occurrenceId: randomUUID(),
            eventId: id,
            sequence: 0,
            observedAt: new Date().toISOString(),
            summary: "Manual launch",
            target: {
              trackReference: scope.track!.expectedReference,
              track: { name: "Drums" },
            },
            kind: "track.playing_clip_changed",
            current: { state: "session-clip", slotIndex: 4 },
          },
        });
      return detach;
    };
    live.subscribeLiveEvent = async ({ eventId, kind }) => {
      const target = {
        trackReference: scope.track!.expectedReference,
        track: { name: "Drums" },
      };
      const resolution = {
        ...target,
        status: "resolved" as const,
        liveSetId: "Set",
      };
      if (kind === "track.playing_clip_changed") {
        id = eventId;
        const state = { state: "stopped" as const };
        return {
          eventId,
          kind,
          resolution,
          target,
          state,
          initialState: { kind, state },
        };
      }
      if (kind !== "track.triggered_clip_changed") throw new Error(kind);
      const state = { state: "none" as const };
      return {
        eventId,
        kind,
        resolution,
        target,
        state,
        initialState: { kind, state },
      };
    };
    decide.mockResolvedValue({ choice: "empty", probabilities: { empty: 1 } });
    for (const n of [1, 2, 3, 4]) {
      state.globalBeat = n * 4 + 1;
      evaluator.onBar(bar(n), "pass", plan);
      await vi.waitFor(() => expect(view.decisions.at(-1)?.bar).toBe(n));
    }
    expect(inspecting).toHaveBeenCalledTimes(2);
    expect(decide).toHaveBeenCalledTimes(4);
    state.playingSlotIndex = 4;
    state.globalBeat = 21;
    changed();
    evaluator.onBar(bar(5), "pass", plan);
    await vi.waitFor(() =>
      expect(view.decisions.at(-1)?.outcome).toBe("playback changed"),
    );
    expect(inspecting).toHaveBeenCalledTimes(3);
    expect(launch).not.toHaveBeenCalled();
    evaluator.interrupt("stop");
    expect(detach).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
  it("releases the next bar without sending a second action during confirmation", async () => {
    const { evaluator, inspecting, launch, view, decide } = await setup({
      ...scope,
      wires: [{ ...monitor, trigger: "bar" }],
    });
    const send = launch.getMockImplementation()!;
    let release!: () => void;
    launch.mockImplementationOnce(async (params) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return send(params);
    });
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    expect(inspecting).toHaveBeenCalledOnce();
    evaluator.onBar(bar(3), "pass", plan);
    await vi.waitFor(() =>
      expect(view.decisions[0]?.outcome).toBe("confirmation pending"),
    );
    expect(decide).toHaveBeenCalledTimes(2);
    expect(inspecting).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenCalledOnce();
    release();
    await vi.waitFor(() => expect(view.queued).toBe(clip.role));
    expect(launch.mock.calls[0]![0].jam?.targetBeat).toBe(16);
  });
  it("does not follow a replacement device at the same listener path", async () => {
    const { evaluator, view, decide } = await setup();
    evaluator.onBar(bar(2), "pass", {
      ...plan,
      tracks: [{ ...plan.tracks[0]!, deviceReference: randomUUID() }],
    });
    expect(view.reason).toBe("monitor changed");
    expect(decide).not.toHaveBeenCalled();
  });
  it("uses the newest batched bar and retains its earlier pattern event", async () => {
    const { evaluator, decide, launch, record, view } = await setup();
    const previous = bar(2);
    const latest = bar(3);
    evaluator.onBar(previous, "pass", plan);
    evaluator.onBar(latest, "pass", plan);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    expect(decide).toHaveBeenCalledOnce();
    expect(view.skippedBars).toBe(1);
    expect(record).toHaveBeenCalledWith(
      "skipped",
      expect.objectContaining({
        snapshotId: previous.snapshot.id,
        reason: "superseded",
      }),
    );
    expect(view.decisions[0]?.snapshotId).toBe(latest.snapshot.id);
    expect(decide.mock.calls[0]![0].state).toMatch(
      /bar 3;.*\n.*pattern-established@2/,
    );
  });
  it("reserves the following boundary before inference when only 99ms remain", async () => {
    const { evaluator, state, launch, decide } = await setup();
    state.globalBeat = 15.552;
    decide.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      state.globalBeat = 16.1;
      return answer;
    });
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    expect(launch.mock.calls[0]![0].jam?.targetBeat).toBe(20);
  });
  it("waits for the chosen event, then queues against Live's clock rather than a delayed report", async () => {
    const { evaluator, view, launch, decide } = await setup();
    evaluator.onBar(bar(1), "pass", plan);
    expect(decide).not.toHaveBeenCalled();
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
    expect(launch.mock.calls[0]![0]).toMatchObject({
      expectedClipReference: clip.expectedClipReference,
      jam: { targetBeat: 16, playing: null },
    });
    expect(decide.mock.calls[0]![0].state).toContain("pattern-established@2");
    expect(view).toMatchObject({ queued: "sparse", playing: null });
  });
  it("drops an expired Live dispatch without retrying or ending the next decision", async () => {
    const { evaluator, view, launch, state, record } = await setup();
    launch.mockImplementationOnce(async () => {
      state.globalBeat = 16.1;
      throw new Error("Jam playback window expired");
    });
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() =>
      expect(record).toHaveBeenCalledWith(
        "decision",
        expect.objectContaining({ outcome: "missed window" }),
      ),
    );
    expect(launch).toHaveBeenCalledOnce();
    expect(view).toMatchObject({ status: "listening", queued: null });
  });
  it.each(["late", "takeover", "outside bank"])(
    "does not fire after %s",
    async (reason) => {
      const { evaluator, view, launch, decide, state, record } = await setup();
      let release!: (
        value: Awaited<ReturnType<DecisionProvider["decide"]>>,
      ) => void;
      decide.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      evaluator.onBar(bar(2), "pass", plan);
      await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
      if (reason === "late") state.globalBeat = 16.25;
      if (reason === "takeover") state.firedSlotIndex = 2;
      launch.mockImplementationOnce(async ({ jam }) => {
        if (jam && state.globalBeat >= jam.targetBeat - 0.25)
          throw new Error("Jam playback window expired");
        if (state.firedSlotIndex !== -1)
          throw new Error("Jam playback was taken over");
        throw new Error("Unexpected launch");
      });
      release({
        ...answer,
        choice: reason === "outside bank" ? "other" : "sparse",
      });
      await vi.waitFor(() =>
        expect(record).toHaveBeenCalledWith("decision", expect.anything()),
      );
      if (reason === "outside bank") expect(launch).not.toHaveBeenCalled();
      else {
        expect(launch).toHaveBeenCalledOnce();
        expect(view.decisions[0]?.outcome).toBe(
          reason === "late" ? "missed window" : "Jam playback was taken over",
        );
        expect(view.queued).toBeNull();
      }
      if (reason === "takeover") expect(view.granted).toBe(true);
    },
  );
});
