import { randomUUID } from "node:crypto";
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
  );
  state.transportPlaying = true;
  state.globalBeat = 13;
  return {
    state,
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
  it("does not invalidate an edit twice for repeated disconnect notices", async () => {
    const { agents } = await setup();
    const agent = await createGranted(agents);
    agents.disconnect();
    agents.disconnect();
    expect(agents.list(owner.sessionId)[0]!.agent).toMatchObject({
      granted: false,
      version: agent.version + 1,
      status: "reconnecting",
    });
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
  it("yields on manual takeover even before a pattern event, then keeps deciding in shadow", async () => {
    const { agents, state, decide, launch } = await setup();
    await createGranted(agents);
    state.playingSlotIndex = 4;
    agents.onBar(bar(1), "pass", plan);
    await vi.waitFor(() =>
      expect(agents.list(owner.sessionId)[0]!.agent.granted).toBe(false),
    );
    expect(decide).not.toHaveBeenCalled();
    state.playingSlotIndex = -1;
    agents.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(decide).toHaveBeenCalledOnce());
    expect(launch).not.toHaveBeenCalled();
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
  it("invalidates pending permission on edit and restores only definitions", async () => {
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
    });
    expect(agents.list(owner.sessionId)[0]?.agent).toMatchObject({
      granted: false,
      playing: null,
      queued: null,
      decisions: [],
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
        if (confirmed) {
          state.playingSlotIndex = -2;
          state.selectedClipReference = null;
        }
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
          tempo: 120,
          liveSetId: "Set",
          playing: clip.expectedClipReference,
          playingSlotIndex: clip.sceneIndex,
          clipName: clip.expectedClipName,
        },
      });
      expect(launch).not.toHaveBeenCalled();
      expect(view.granted).toBe(confirmed);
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
    await vi.waitFor(() => expect(view.granted).toBe(false));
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

  it("does not dispatch when revoked during the final inspection", async () => {
    const { evaluator, view, launch, inspecting } = await setup();
    inspecting
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => evaluator.interrupt("revoked"));
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() =>
      expect(view.decisions[0]?.outcome).toBe("superseded"),
    );
    expect(view.reason).toBe("revoked");
    expect(launch).not.toHaveBeenCalled();
  });
  it("keeps a completed choice when the next snapshot arrives during launch readback", async () => {
    const { evaluator, inspecting, state, launch, view } = await setup({
      ...scope,
      wires: [{ ...monitor, trigger: "bar" }],
    });
    state.globalBeat = 11.9;
    inspecting
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        state.globalBeat = 12.5;
        evaluator.onBar(bar(3), "pass", plan);
      })
      .mockImplementationOnce(async () => {
        state.firedSlotIndex = clip.sceneIndex;
      });
    evaluator.onBar(bar(2), "pass", plan);
    await vi.waitFor(() => expect(view.decisions).toHaveLength(2));
    expect(view.decisions.map((d) => d.outcome)).toEqual([
      "queued",
      "launch pending",
    ]);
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
      release({
        ...answer,
        choice: reason === "outside bank" ? "other" : "sparse",
      });
      await vi.waitFor(() =>
        expect(record).toHaveBeenCalledWith("decision", expect.anything()),
      );
      expect(launch).not.toHaveBeenCalled();
      if (reason === "takeover") expect(view.granted).toBe(false);
    },
  );
});
