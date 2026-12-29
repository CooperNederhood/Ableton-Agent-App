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
  type DecisionConfiguration,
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
const scope: DecisionConfiguration = {
  name: "Accompaniment",
  listenerId: "lead",
  sourceDeviceReference: randomUUID(),
  sourceTrackReference: lead,
  clips: [clip],
  track: { index: 1, expectedReference: randomUUID(), expectedName: "Drums" },
  model: "tev1:0.8b",
  policy: {
    trigger: "event",
    events: ["pattern-established"],
    inputs: [],
    historyBars: 1,
    minDwellBars: 1,
    choices: ["sparse"],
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
      deviceReference: scope.sourceDeviceReference,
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

const answer = { choice: "sparse", probabilities: { hold: 0, sparse: 1 } };
async function setup(start = scope, granted = true) {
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
    selectedClipReference: null,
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
  const live: Parameters<typeof createDecisionEvaluator>[0] = {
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
  const agents = createDecisionAgents(
    live,
    { snapshot, arm: async () => snapshot(), disarm: async () => snapshot() },
    record,
    eventSource,
    { decide },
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
    launch,
    record,
    liveContext,
    inspecting,
    delayInspection,
  };
}

describe("Wiring decision agents", () => {
  const context = {
    ...owner,
    trace: {
      traceId: randomUUID(),
      correlationId: randomUUID(),
      causationId: randomUUID(),
    },
  };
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
      const request = {
        ...scope,
        policy: { ...scope.policy, liveEventIds: [id] },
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
      first.configuration.track.expectedReference,
      second.configuration.track.expectedReference,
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
  it("budgets projected numbers per channel and limits only windowed sources to supported windows", () => {
    const input = {
      feature: "mel-grid/v1",
      channel: "all",
      format: "mean",
      source: "statistics",
    } as const;
    const check = (
      inputs: DecisionConfiguration["policy"]["inputs"],
      historyBars = 4,
    ) => validatePolicy(scope, { ...scope.policy, inputs, historyBars });
    expect(() => check([input])).toThrow("128");
    expect(() => check([{ ...input, channel: "right" }])).not.toThrow();
    expect(() => check([{ ...input, source: "trends" }], 3)).not.toThrow();
    expect(() => check([{ ...input, source: "deviations" }], 3)).toThrow(
      "historyBars",
    );
    expect(() => check([{ ...input, format: "change" }])).toThrow(
      "format mean",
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
      policy: {
        ...scope.policy,
        trigger: "both",
        historyBars: 2,
        inputs: [{ ...input, source: "statistics" }],
      },
    });
    const other = (
      await agents.execute(
        {
          action: "create-decision-agent",
          configuration: {
            ...scope,
            name: "Other",
            policy: {
              ...scope.policy,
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
    const policy: typeof scope.policy = {
      ...scope.policy,
      trigger: "bar",
      historyBars: 2,
      liveEventIds: ["bass"],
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
      choices: ["sparse", "driving"],
    };
    const { evaluator, view, decide, launch, liveContext } = await setup(
      {
        ...scope,
        policy,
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
      hold: "Stay silent or keep the current groove",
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
        ...scope.policy,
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
      policy: { ...scope.policy, trigger: "bar" },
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
