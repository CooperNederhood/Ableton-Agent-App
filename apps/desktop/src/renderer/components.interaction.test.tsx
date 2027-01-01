// @vitest-environment jsdom

import { act, createRef, useReducer, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DecisionEstimate } from "./DecisionEstimate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decisionConfigurationSchema,
  levelAndPulse,
  phraseChanges,
  type CurrentAgentDefinition,
} from "@ableton-agent/agent-config/schemas";

import type {
  ApprovalRequest,
  DesktopActiveAgent,
  DesktopAgentModel,
  DesktopApi,
  DesktopAppEvent,
  DesktopLiveEventState,
  DesktopLiveSetSnapshot,
  DecisionView,
} from "../contracts";
import {
  App,
  AgentsView,
  ApprovalPanel,
  ConnectionHeader,
  Composer,
  DesktopComposer,
  EventsView,
  EventHistoryView,
  Inspector,
  OperationCard,
  SkillsView,
  Timeline,
  openListeningFailureHistory,
  slashCompletionsForState,
  WorkingDisclosure,
  Workspace,
  type WorkspaceSidebarWidths,
} from "./App";
import {
  ArmAllButton,
  monitorPatternEvent,
  WiringView,
  WiringMonitors,
} from "./WiringView";
import { listeningFailureFixture } from "./test-fixtures/listening-failure.js";
import {
  pendingListeningFixture,
  type ListeningStartAction,
} from "./test-fixtures/pending-listening.js";
import type { DesktopListeningJob } from "../listening-contracts";
import {
  desktopReducer,
  initialState,
  selectedAgentWorkspace,
  type DesktopAction,
  type DesktopState,
} from "./state";

const agentId = "00000000-0000-4000-8000-000000000001";
const sessionId = "production-session";
function projectSnapshot(): DesktopLiveSetSnapshot {
  return {
    liveSetId: "live-set-1",
    liveSetName: "Project",
    tempo: 120,
    timeSignature: "4/4",
    tracks: ["Hihats", "Kick"].map((name, index) => ({
      name,
      index,
      id: crypto.randomUUID(),
      kind: "midi",
      volume: 1,
      pan: 0,
      muted: false,
      color: "orange",
      devices: [],
      clips: (index ? ["Pulse"] : ["1/8s", "1/16s"]).map(
        (clip, sceneIndex) => ({
          id: crypto.randomUUID(),
          name: clip,
          sceneIndex,
          lengthBeats: 4,
          status: sceneIndex ? "stopped" : "playing",
        }),
      ),
    })),
  };
}
function failedListeningJob(): DesktopListeningJob {
  return {
    passId: "history-failure",
    sessionId,
    liveSetId: "live-set-1",
    agentId,
    trace: {
      traceId: agentId,
      correlationId: "history-fixture",
      causationId: "fixture",
    },
    stage: "failed",
    createdAt: "2026-10-12T00:00:00.000Z",
    updatedAt: "2026-10-12T00:00:00.000Z",
    durationMs: 1034,
    contextIds: [],
    cleanupPolicy: "leave-running",
    evidence: "lifecycle-only",
    error: "stale_native_preflight",
    failureEvidence: listeningFailureFixture(agentId, "history-failure"),
  };
}
const models: DesktopAgentModel[] = [
  {
    id: "model-a",
    displayName: "Model A",
    policyState: "enabled",
    capabilities: { vision: false, reasoningEffort: true },
    supportedReasoningEfforts: ["high"],
  },
  {
    id: "model-b",
    displayName: "Model B",
    policyState: "enabled",
    capabilities: { vision: false, reasoningEffort: true },
    supportedReasoningEfforts: ["xhigh"],
  },
];

function activeAgent(
  update: Partial<DesktopActiveAgent> = {},
): DesktopActiveAgent {
  return {
    id: agentId,
    definitionName: "default",
    definitionFingerprint: "a".repeat(64),
    label: "Default",
    model: "model-a",
    reasoningEffort: "high",
    autoApprove: false,
    lifecycle: "ready",
    config: {
      description: "General agent.",
      systemPrompt: "Help.",
      tools: ["*"],
      resolvedTools: [],
      editScope: ["session"],
      skills: [],
    },
    boundTracks: [],
    outputSubscriptions: [],
    eventListeners: [],
    modified: false,
    ...update,
  };
}

function rendererState(active = true): DesktopState {
  return {
    ...initialState,
    agentWorkspaces: { ...initialState.agentWorkspaces },
    lifecycle: "ready",
    ...(active ? { activeSessionId: sessionId } : {}),
    sessions: [
      {
        version: 4,
        id: sessionId,
        title: "Session",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        liveSetId: "live-set-1",
        liveSetName: "Project",
        activeAgents: [activeAgent()],
        selectedAgentInstanceId: agentId,
        productionPlan: [],
        outputAssignments: [],
        liveEvents: [],
        armedMonitors: [],
      },
    ],
    agentCatalog: {
      revision: "1".repeat(64),
      definitions: [
        {
          version: 2,
          name: "default",
          color: "#ffa529",
          label: "Default",
          description: "General agent.",
          systemPrompt: "Help.",
          tools: ["*"],
          resolvedTools: [],
          editScope: ["session"],
          skills: [],
          model: "model-a",
          reasoningEffort: "high",
          autoApprove: false,
          origin: "bundled",
          inherited: true,
          overrides: [],
          sourceFile: "default.yaml",
          fingerprint: "a".repeat(64),
        },
      ],
      skills: [],
      diagnostics: [],
    },
    eventsLoad: { status: "loaded" },
  };
}

function desktopApi(
  overrides: Partial<DesktopApi["agents"]> = {},
  profileOverrides: Partial<DesktopApi["profiles"]> = {},
  skillOverrides: Partial<DesktopApi["skills"]> = {},
): DesktopApi {
  return {
    agents: {
      getAuthStatus: vi.fn().mockResolvedValue({
        state: "authenticated",
        authType: "gh-cli",
        host: "https://github.com",
        login: "octocat",
      }),
      refreshAuthentication: vi.fn().mockResolvedValue({
        state: "authenticated",
        authType: "gh-cli",
      }),
      listModels: vi.fn().mockResolvedValue(models),
      getCurrentModel: vi.fn().mockResolvedValue("model-a"),
      stageModel: vi.fn().mockResolvedValue(true),
      saveDefinition: vi.fn(),
      createDefinition: vi.fn(),
      readPlan: vi.fn().mockResolvedValue({
        exists: false,
        productionSessionId: sessionId,
      }),
      writePlan: vi.fn(),
      resolveElicitation: vi.fn(),
      ...overrides,
    },
    skills: {
      read: vi.fn(),
      create: vi.fn(),
      save: vi.fn(),
      ...skillOverrides,
    },
    profiles: {
      get: vi.fn().mockResolvedValue({
        revision: "a".repeat(64),
        activeProfile: "default",
        selectedProfile: "default",
        profiles: [],
        artifacts: [],
      }),
      status: vi.fn().mockResolvedValue({
        revision: "a".repeat(64),
        activeProfile: "default",
        profiles: [
          {
            name: "default",
            active: true,
            reserved: false,
          },
        ],
      }),
      ...profileOverrides,
    },
  } as unknown as DesktopApi;
}

function SkillHarness({
  state,
  onProfilesChanged,
}: {
  state: DesktopState;
  onProfilesChanged?: (() => void) | undefined;
}): React.JSX.Element {
  const [current, dispatch] = useReducer(desktopReducer, state);
  return (
    <>
      <SkillsView
        state={current}
        dispatch={dispatch}
        onProfilesChanged={onProfilesChanged}
      />
      <output data-testid="skill-completions">
        {slashCompletionsForState("/", current)
          .map(({ name }) => `/${name}`)
          .join(" ")}
      </output>
    </>
  );
}

function AgentHarness({
  state,
  onProfilesChanged,
}: {
  state: DesktopState;
  onProfilesChanged?: (() => void) | undefined;
}): React.JSX.Element {
  const [current, dispatch] = useReducer(desktopReducer, state);
  return (
    <>
      <ConnectionHeader state={current} dispatch={dispatch} />
      <AgentsView
        state={current}
        dispatch={dispatch}
        onProfilesChanged={onProfilesChanged}
      />
    </>
  );
}

function ResizeHarness(): React.JSX.Element {
  const [widths, setWidths] = useState<WorkspaceSidebarWidths>({
    left: 250,
    right: 290,
  });
  const [leftVisible, setLeftVisible] = useState(true);
  const [rightVisible, setRightVisible] = useState(true);
  return (
    <Workspace
      state={rendererState()}
      dispatch={vi.fn()}
      leftSidebarVisible={leftVisible}
      rightSidebarVisible={rightVisible}
      sidebarWidths={widths}
      onSidebarWidthChange={(side, width) =>
        setWidths((current) => ({ ...current, [side]: width }))
      }
      onToggleLeftSidebar={() => setLeftVisible((visible) => !visible)}
      onToggleRightSidebar={() => setRightVisible((visible) => !visible)}
    />
  );
}

function pointerEvent(
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  clientX: number,
  pointerId = 1,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    clientX: { value: clientX },
    pointerId: { value: pointerId },
  });
  return event;
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (match === undefined) throw new Error(`Button '${label}' not found`);
  return match;
}

async function click(container: HTMLElement, label: string): Promise<void> {
  await act(async () => {
    button(container, label).click();
    await Promise.resolve();
  });
}

async function clickAria(container: HTMLElement, label: string): Promise<void> {
  const control = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  if (control === null) throw new Error(`Button '${label}' not found`);
  await act(async () => {
    control.click();
    await Promise.resolve();
  });
}

async function choose(
  container: HTMLElement,
  label: string,
  value: string,
): Promise<void> {
  const select = container.querySelector<HTMLSelectElement>(
    `select[aria-label="${label}"]`,
  );
  if (select === null) throw new Error(`Select '${label}' not found`);
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}

async function replaceText(
  control: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  await act(async () => {
    control.setRangeText(value, 0, control.value.length, "end");
    control.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("desktop component interactions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(HTMLDialogElement.prototype, {
      showModal(this: HTMLDialogElement) {
        this.open = true;
      },
      close(this: HTMLDialogElement) {
        this.open = false;
      },
    });
    (
      globalThis as typeof globalThis & {
        IS_REACT_ACT_ENVIRONMENT: boolean;
      }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  it("runs a fully typed slash command on Enter and completes a partial one", async () => {
    const onChange = vi.fn();
    const onSubmit = vi.fn((event: React.FormEvent) => {
      event.preventDefault();
      return Promise.resolve();
    });
    const press = async (value: string) => {
      await act(async () => {
        root.render(
          <Composer
            state={rendererState()}
            value={value}
            busy={false}
            composerRef={createRef<HTMLTextAreaElement>()}
            onChange={onChange}
            onSubmit={onSubmit}
            dispatch={vi.fn()}
          />,
        );
      });
      const prompt = container.querySelector("textarea");
      if (prompt === null) throw new Error("Expected composer textarea");
      await act(async () => {
        prompt.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
        await Promise.resolve();
      });
    };

    await press("/yo");
    expect(onChange).toHaveBeenLastCalledWith("/yolo ");
    expect(onSubmit).not.toHaveBeenCalled();

    onChange.mockClear();
    await press("/yolo");
    expect(onChange).not.toHaveBeenCalled();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("opens the owned failure trace through typed History and navigates to the existing History view", async () => {
    const state = rendererState();
    const dispatch = vi.fn<(action: DesktopAction) => void>();
    const page = { items: [], page: { totalItems: 0 } };
    const trace = vi.fn().mockResolvedValue(page);
    const set = vi.fn().mockResolvedValue(state.preferences);
    const api = {
      eventHistory: { trace },
      preferences: { set },
    } as unknown as DesktopApi;
    await openListeningFailureHistory(
      state,
      dispatch,
      failedListeningJob(),
      api,
    );
    expect(trace).toHaveBeenCalledExactlyOnceWith(agentId, {
      limit: 100,
      order: "asc",
    });
    expect(set).toHaveBeenCalledWith({
      ...state.preferences,
      eventsViewMode: "history",
    });
    expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual([
      "event",
      "view",
      "event-history-select-trace",
      "event-history-trace-loaded",
    ]);
    expect(dispatch).toHaveBeenCalledWith({ type: "view", view: "events" });
    expect(dispatch).toHaveBeenCalledWith({
      type: "event-history-trace-loaded",
      traceId: agentId,
      page,
      append: false,
    });
    let reduced = state;
    for (const [action] of dispatch.mock.calls)
      reduced = desktopReducer(reduced, action);
    expect(reduced.activeView).toBe("events");
    expect(reduced.preferences.eventsViewMode).toBe("history");
    expect(reduced.eventHistory.selectedTraceId).toBe(agentId);
    await act(async () =>
      root.render(
        <EventHistoryView
          state={{
            ...reduced,
            preferences: { ...reduced.preferences, eventsViewMode: "live" },
          }}
          dispatch={dispatch}
          onModeChange={vi.fn()}
        />,
      ),
    );
    expect(container.textContent).toContain("Trace detail");
    expect(container.textContent).toContain(`Diagnostic trace: ${agentId}`);
    expect(container.textContent).toContain(
      "evidence may be unavailable or pending",
    );
  });

  it("denies stale failure owners and reports typed History read/save failures without capture changes", async () => {
    const state = rendererState();
    const dispatch = vi.fn<(action: DesktopAction) => void>();
    const trace = vi
      .fn()
      .mockRejectedValue(new Error("Synthetic History unavailable"));
    const set = vi
      .fn()
      .mockRejectedValue(new Error("Synthetic preference save unavailable"));
    const api = {
      eventHistory: { trace },
      preferences: { set },
    } as unknown as DesktopApi;
    for (const change of [
      { sessionId: "foreign" },
      { liveSetId: "foreign" },
      { agentId: "00000000-0000-4000-8000-000000000002" },
    ])
      await openListeningFailureHistory(
        state,
        dispatch,
        { ...failedListeningJob(), ...change },
        api,
      );
    expect(trace).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(
      dispatch.mock.calls.some(
        ([action]) =>
          action.type === "event" &&
          action.event.type === "diagnostic" &&
          action.event.message.includes("owner changed"),
      ),
    ).toBe(true);
    await openListeningFailureHistory(
      state,
      dispatch,
      failedListeningJob(),
      api,
    );
    const messages = dispatch.mock.calls.flatMap(([action]) =>
      action.type === "event" && action.event.type === "diagnostic"
        ? [action.event.message]
        : [],
    );
    expect(
      messages.some((message) => message.includes("History unavailable")),
    ).toBe(true);
    expect(
      messages.some((message) =>
        message.includes("preference save unavailable"),
      ),
    ).toBe(true);
    expect(
      dispatch.mock.calls.some(
        ([action]) => action.type === "event-history-trace-loaded",
      ),
    ).toBe(false);
  });

  it.each([
    ["Approve", "approve"],
    ["Deny", "deny"],
  ] as const)(
    "discloses Session side effects before %s and resolves the exact approval",
    async (label, decision) => {
      const approval: ApprovalRequest = {
        id: "session-approval",
        title: "Play and listen to audio",
        risk: "medium",
        summary:
          "Launches the selected Session clip and starts transport. Playback stays running after completion, failure or cancellation; other selected Session sources may resume. Cancel stops capture only and cannot retract an accepted launch.",
        changes: [
          'action: "play-session-and-listen"',
          'listenerIds: ["listener-1"]',
          "durationBeats: 4",
        ],
        destructive: false,
      };
      const resolve = vi.fn<DesktopApi["approvals"]["resolve"]>();
      const previous = window.desktop;
      window.desktop = { ...desktopApi(), approvals: { resolve } };
      const dispatch = vi.fn();
      try {
        await act(async () =>
          root.render(
            <ApprovalPanel
              state={{ ...initialState, approval }}
              dispatch={dispatch}
            />,
          ),
        );
        expect(container.textContent).toContain(
          "Playback stays running after completion, failure or cancellation",
        );
        expect(container.textContent).toContain(
          "Cancel stops capture only and cannot retract an accepted launch",
        );
        await click(container, label);
        expect(resolve).toHaveBeenCalledExactlyOnceWith(approval.id, decision);
        expect(dispatch).toHaveBeenCalledWith({ type: "dismiss-approval" });
      } finally {
        window.desktop = previous;
      }
    },
  );

  it("reuses only the pattern event for the same device on a track", () => {
    const monitor = {
      listenerId: "L1",
      deviceReference: "d1",
      trackReference: "track-1",
    };
    const pattern = (
      id: string,
      name: string,
      resolution: DesktopLiveEventState["resolution"],
    ) =>
      ({
        definition: {
          id,
          kind: "track.pattern_changed",
          target: {
            listenerId: "L1",
            deviceReference: "d1",
            track: { name, occurrence: 0 },
          },
        },
        resolution,
      }) as unknown as DesktopLiveEventState;
    const snapshot = {
      tracks: [{ id: "track-1", name: "1 808 Core Kit" }],
    } as unknown as DesktopLiveSetSnapshot;
    const unresolved = { status: "unresolved", reason: "missing" } as const;
    const stale = pattern("stale", "1-MIDI", unresolved);
    const aimed = pattern("aimed", "1 808 Core Kit", unresolved);
    const resolved = pattern("resolved", "1-MIDI", {
      status: "resolved",
      trackReference: "track-1",
    } as DesktopLiveEventState["resolution"]);

    expect(
      monitorPatternEvent([stale, aimed, resolved], monitor, snapshot)
        ?.definition.id,
    ).toBe("resolved");
    expect(
      monitorPatternEvent([stale, aimed], monitor, snapshot)?.definition.id,
    ).toBe("aimed");
    expect(monitorPatternEvent([stale], monitor, snapshot)).toBeUndefined();
    expect(
      monitorPatternEvent(
        [aimed, resolved],
        { ...monitor, listenerId: "L2" },
        snapshot,
      ),
    ).toBeUndefined();
    expect(
      monitorPatternEvent(
        [aimed, resolved],
        { ...monitor, deviceReference: "d2" },
        snapshot,
      ),
    ).toBeUndefined();
  });

  it("edits monitor context and cadence without changing response mode or episode filters", async () => {
    vi.useFakeTimers();
    const previous = window.desktop;
    const state = rendererState();
    const eventId = `live-event.${agentId}`;
    const listener = {
      id: `event-listener.${agentId}`,
      eventId,
      enabled: true,
      responseMode: "next-prompt" as const,
      when: ["fill" as const],
    };
    const monitor = {
      listenerId: "lead",
      deviceReference: "lead-device",
      trackReference: agentId,
      displayName: "Synth",
      ready: true,
      connected: true,
      armed: true,
      pending: false,
      state: null,
      periodBars: null,
      lastBar: 12,
    };
    const event: DesktopLiveEventState = {
      definition: {
        id: eventId,
        name: "Synth",
        kind: "track.pattern_changed",
        classification: "discrete",
        projectId: "set",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        enabled: true,
        target: {
          listenerId: "lead",
          deviceReference: "lead-device",
          track: { name: "Synth", occurrence: 0 },
        },
      },
      resolution: {
        status: "resolved",
        projectId: "set",
        trackReference: agentId,
        track: { name: "Synth" },
      },
      history: [],
      listeners: [
        { agentInstanceId: agentId, agentLabel: "Default", listener },
      ],
    };
    state.events = {
      events: [event],
      monitors: { available: true, status: "armed", listeners: [monitor] },
    };
    const inspect = vi.fn().mockResolvedValue({
      latest: {
        id: "pass:12",
        publishedAtMs: Date.now() - 3000,
        bar: 12,
        available: 5,
        total: 7,
      },
      skippedBars: 2,
    });
    const updateListener = vi.fn().mockResolvedValue(undefined);
    const refresh = vi.fn().mockResolvedValue(undefined);
    window.desktop = {
      ...desktopApi(),
      events: { ...desktopApi().events, updateListener },
      monitors: {
        ...desktopApi().monitors,
        inspect,
        refresh,
      },
    };
    const render = () =>
      act(async () =>
        root.render(
          <WiringView
            state={{ ...state }}
            dispatch={vi.fn()}
            onModeChange={vi.fn()}
            agentColor={() => "orange"}
            renderEventDetails={() => null}
            onError={vi.fn()}
          />,
        ),
      );
    try {
      await render();
      await clickAria(container, "Edit connection Synth to Default");
      expect(inspect).toHaveBeenCalledWith({
        sessionId,
        listenerId: "lead",
        deviceReference: "lead-device",
        trackReference: agentId,
        wire: { id: listener.id, eventId },
      });
      expect(container.textContent).toContain(
        "Last bar 12 · 3 s ago · Coverage 5/7 · Skipped bars: 2",
      );
      const option = (text: string) =>
        [...container.querySelectorAll(".wiring-check")]
          .find((label) => label.textContent === text)
          ?.querySelector("input");
      expect(option("A fill or one-off")?.checked).toBe(true);
      inspect.mockResolvedValueOnce({
        previewSource: "example",
        previews: [
          {
            id: "example:8",
            bar: 8,
            level: 0.1,
            text: "[Rhythm]\nAttack count: 4",
          },
        ],
      });
      await click(container, "Edit projection…");
      expect(container.textContent).toContain("Example data");
      expect(container.textContent).not.toContain("Estimated response");
      inspect.mockResolvedValueOnce({
        previewSource: "monitor",
        previews: [
          {
            id: "live:1",
            bar: 1,
            level: 0.2,
            text: "[Rhythm]\nAttack count: 7",
          },
        ],
      });
      await choose(container, "Projection preset", "Phrase changes");
      expect(container.textContent).not.toContain("Example data");
      expect(container.textContent).toContain("Attack count: 7");
      await click(container, "Apply projection");
      expect(updateListener).toHaveBeenLastCalledWith(agentId, eventId, {
        stateProjection: phraseChanges,
      });
      await click(container, "Every bar");
      expect(updateListener).toHaveBeenLastCalledWith(agentId, eventId, {
        monitorCadence: "every-bar",
      });
      event.listeners[0]!.listener = {
        ...listener,
        stateProjection: phraseChanges,
        monitorCadence: "every-bar",
      };
      await render();
      expect(container.textContent).toContain("Attack positions");
      expect(option("A fill or one-off")).toBeUndefined();
      expect(container.textContent).toContain(
        "automatic turns and your next message",
      );
      expect(container.textContent).toContain("model credits");
      expect(
        container.querySelector(".wiring-wires .line.next"),
      ).not.toBeNull();
      await click(
        container.querySelector<HTMLElement>(".wiring-inspector")!,
        "Trigger",
      );
      expect(updateListener).toHaveBeenLastCalledWith(agentId, eventId, {
        responseMode: "automatic",
      });
      event.listeners[0]!.listener.responseMode = "automatic";
      await render();
      expect(container.querySelector(".wiring-wires .line.next")).toBeNull();
      await click(container, "Selected changes");
      expect(updateListener).toHaveBeenLastCalledWith(agentId, eventId, {
        monitorCadence: "changes",
      });
      inspect.mockResolvedValue({});
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(container.textContent).not.toContain("pass:12");
      expect(container.textContent).toContain("Waiting for a completed bar");
      expect(refresh).toHaveBeenCalledOnce();
      state.snapshot = projectSnapshot();
      await render();
      await click(container, "+ Add track…");
      await choose(container, "Include", "all");
      await click(container, "Attach track");
      expect(updateListener).toHaveBeenLastCalledWith(agentId, eventId, {
        projectSelection: [
          { trackReference: state.snapshot.tracks[0]!.id, mode: "all" },
        ],
      });
    } finally {
      vi.useRealTimers();
      window.desktop = previous;
    }
  });

  it("estimates model beats from recent inference, not queue time or the listening bar", async () => {
    const configuration = decisionConfigurationSchema.parse({
      name: "Pulse",
      policy: { instructions: "Follow the bass", emptyClip: "Quiet" },
      model: "tev1:4b",
      clips: [
        {
          role: "pulse",
          sceneIndex: 0,
          expectedClipName: "Pulse",
          expectedClipReference: "00000000-0000-4000-8000-000000000003",
          description: "Strong pulse",
        },
      ],
    });
    const agent: DecisionView = {
      agentId,
      version: 2,
      configuration,
      status: "listening",
      granted: false,
      playbackEnabled: false,
      playing: null,
      queued: null,
      skippedBars: 0,
      decisions: [9000, 590, 600, 610].map((inferenceMs, bar) => ({
        version: bar ? 2 : 1,
        bar,
        snapshotId: `pass:${bar}`,
        targetBeat: 4 * (bar + 1),
        input: "Current clip: none; bars held: 0\nAttack count: 4",
        outcome: "shadow",
        inferenceMs,
        inferenceStartMs: 1200,
        elapsedMs: inferenceMs + 1200,
      })),
    };
    const render = (tempo: number, projection: string) =>
      act(async () =>
        root.render(
          <DecisionEstimate
            agent={agent}
            tempo={tempo}
            projection={projection}
          />,
        ),
      );
    await render(120, "Attack count: 4");
    expect(container.textContent).toContain("1.2 beats at 120 BPM");
    await render(60, "Attack count: 4");
    expect(container.textContent).toContain("0.6 beats at 60 BPM");
    await render(60, "Attack count: 4".repeat(20));
    expect(container.textContent).not.toContain("0.6 beats");
  });

  it("routes shared monitor wires, live edits and permission changes by decision ID and revision", async () => {
    const previous = window.desktop;
    const recordDecisions = vi.fn<DesktopApi["events"]["recordDecisions"]>();
    const decisionModels = vi.fn<DesktopApi["events"]["decisionModels"]>();
    const model = {
      model: "tev1:4b" as const,
      total: 4_360_000_000,
      completed: 0,
    };
    decisionModels.mockResolvedValue([{ ...model, status: "available" }]);
    const decision = vi.fn<DesktopApi["events"]["decision"]>();
    window.desktop = {
      ...desktopApi(),
      events: {
        ...desktopApi().events,
        decision,
        recordDecisions,
        decisionModels,
      },
      monitors: {
        ...desktopApi().monitors,
        inspect: vi.fn().mockResolvedValue({
          previewSource: "example",
          previews: [
            { id: "example:1", bar: 1, level: 0.1, text: "Attack count: 4" },
          ],
        }),
        refresh: vi.fn().mockResolvedValue(undefined),
      },
    };
    const trackId = "00000000-0000-4000-8000-000000000002";
    const clipId = "00000000-0000-4000-8000-000000000003";
    const sourceId = "00000000-0000-4000-8000-000000000004";
    const eventId = `live-event.${sourceId}`;
    const monitor = {
      listenerId: "lead",
      deviceReference: "lead-device",
      trackReference: sourceId,
      displayName: "Synth",
      ready: true,
      connected: true,
      armed: true,
      pending: false,
      state: null,
      periodBars: null,
      lastBar: null,
    };
    const state = rendererState();
    state.snapshot = {
      liveSetId: "live-set-1",
      liveSetName: "Project",
      tempo: 120,
      timeSignature: "4/4",
      tracks: [
        {
          id: trackId,
          index: 2,
          kind: "midi",
          name: "Drums",
          color: "",
          pan: 0,
          volume: 1,
          muted: false,
          devices: [],
          clips: [
            {
              id: clipId,
              name: "Sparse",
              sceneIndex: 4,
              lengthBeats: 4,
              status: "stopped",
            },
            ...["Steady", "Dense", "Empty"].map((name, sceneIndex) => ({
              id: `00000000-0000-4000-8000-00000000001${sceneIndex}`,
              name,
              sceneIndex,
              lengthBeats: 4,
              status: "stopped" as const,
            })),
          ],
        },
      ],
    };
    state.events = {
      events: [
        {
          definition: {
            id: eventId,
            kind: "track.playing_clip_changed",
            name: "Bass clip",
            enabled: true,
          },
          resolution: { status: "unresolved" },
          listeners: [],
          history: [],
        } as unknown as DesktopLiveEventState,
      ],
      monitors: { available: true, status: "armed", listeners: [monitor] },
    };
    const render = async () =>
      act(async () =>
        root.render(
          <WiringView
            state={{ ...state }}
            dispatch={vi.fn()}
            onModeChange={vi.fn()}
            agentColor={() => "orange"}
            renderEventDetails={() => null}
            onError={vi.fn()}
          />,
        ),
      );
    const initial = {
      agentId: "00000000-0000-4000-8000-000000000005",
      status: "waiting" as const,
      version: 1,
      granted: false,
      playbackEnabled: true,
      playing: null,
      queued: null,
      skippedBars: 0,
      decisions: [],
    };
    const snapshot = state.snapshot;
    const sources = state.events;
    state.snapshot = undefined;
    state.events = {
      events: [],
      monitors: { available: false, status: "off", listeners: [] },
    };
    const inspector = () =>
      container.querySelector<HTMLElement>(".wiring-inspector")!;
    const connect = async (source: string) => {
      await clickAria(container, `Connect ${source} to an agent`);
      await clickAria(container, "Connect to Pulse");
    };
    let current: DecisionView;
    decision.mockImplementation(async (_id, op) => {
      if (op.action === "create-decision-agent") {
        current = {
          ...initial,
          configuration: op.configuration,
          readiness: ["Connect a trigger.", "Add choices."],
        };
      } else if (op.action === "update-decision-agent") {
        current = {
          ...current,
          version: current.version + 1,
          configuration: decisionConfigurationSchema.parse({
            ...current.configuration,
            ...op.changes,
            track:
              op.changes.track === null
                ? undefined
                : (op.changes.track ?? current.configuration.track),
          }),
        };
      } else if (op.action === "grant-decision-agent-actions") {
        current = { ...current, version: current.version + 1, granted: true };
      } else throw new Error("Unexpected operation");
      return { agents: [current], availableEvents: [] };
    });
    try {
      state.events.recording = { active: false, pending: false };
      recordDecisions.mockResolvedValue(state.events);
      await render();
      await click(container, "Record decisions");
      expect(recordDecisions).toHaveBeenCalledWith(state.activeSessionId, true);
      state.events.recording = { active: true, pending: false, take: 2 };
      await render();
      expect(container.textContent).toContain("Take 2");
      await click(container, "Stop recording");
      expect(recordDecisions).toHaveBeenLastCalledWith(
        state.activeSessionId,
        false,
      );
      expect(decision).not.toHaveBeenCalled();
      await render();
      await click(container, "Add decision agent…");
      expect(button(container, "Create decision agent").disabled).toBe(true);
      await replaceText(
        container.querySelector<HTMLInputElement>(".decision-panel input")!,
        "Pulse",
      );
      expect(button(container, "Create decision agent").disabled).toBe(true);
      decisionModels.mockResolvedValueOnce([
        { ...model, status: "downloading", completed: 2_180_000_000 },
      ]);
      await choose(container, "Local model", "tev1:4b");
      expect(decisionModels).toHaveBeenLastCalledWith({
        action: "download",
        model: "tev1:4b",
      });
      expect(inspector().querySelector("progress")?.value).toBe(50);
      const instructions = inspector().querySelector("textarea")!;
      await replaceText(instructions, "   ");
      expect(button(container, "Create decision agent").disabled).toBe(true);
      await replaceText(instructions, "Follow the bass.");
      expect(button(container, "Create decision agent").disabled).toBe(true);
      await click(inspector(), "Cancel");
      expect(decisionModels).toHaveBeenLastCalledWith({
        action: "cancel",
        model: "tev1:4b",
      });
      decisionModels.mockResolvedValueOnce([
        { ...model, status: "failed", error: "Download interrupted" },
      ]);
      await click(inspector(), "Download");
      expect(inspector().textContent).toContain("Download interrupted");
      decisionModels.mockResolvedValue([
        { ...model, status: "ready", completed: model.total },
      ]);
      await click(inspector(), "Retry");
      expect(inspector().textContent).toContain("Ready offline");
      await click(container, "Create decision agent");
      expect(decision).toHaveBeenCalledTimes(1);
      expect(decision.mock.calls[0]).toMatchObject([
        agentId,
        {
          action: "create-decision-agent",
          configuration: {
            name: "Pulse",
            model: "tev1:4b",
            wires: [],
            clips: [],
            policy: { instructions: "Follow the bass." },
          },
        },
      ]);
      const card = container.querySelector('[aria-label="Edit Pulse"]');
      for (const item of [card, inspector()]) {
        expect(item?.textContent).toContain("Connect a trigger.");
        expect(item?.textContent).toContain("Add choices.");
      }
      const permission = () =>
        [...inspector().querySelectorAll("label")]
          .find((label) => label.textContent?.includes("Allow clip launches"))!
          .querySelector("input")!;
      expect(permission().checked).toBe(true);
      state.snapshot = snapshot;
      state.events = {
        ...sources,
        decisions: [{ agentInstanceId: agentId, agent: current! }],
      };
      await render();
      await connect("Bass clip");
      expect(button(inspector(), "Trigger").getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect(inspector().querySelector("textarea")).toBeNull();
      await click(container, "Save connection");
      const eventWire = {
        kind: "event",
        eventId,
        enabled: true,
        responseMode: "automatic",
      };
      expect(decision).toHaveBeenLastCalledWith(agentId, {
        action: "update-decision-agent",
        agentId: initial.agentId,
        expectedVersion: 1,
        changes: { wires: [eventWire] },
      });
      const port = container.querySelector(
        '[aria-label="Connect Bass clip to an agent"]',
      )!;
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: () => container.querySelector('[aria-label="Edit Pulse"]'),
      });
      await act(async () => {
        port.dispatchEvent(
          new MouseEvent("pointerdown", { bubbles: true, clientX: 0 }),
        );
        port.dispatchEvent(
          new MouseEvent("pointerup", { bubbles: true, clientX: 50 }),
        );
      });
      expect(decision).toHaveBeenCalledTimes(2);
      await click(inspector(), "Pause");
      expect(current!.configuration.wires).toEqual([
        { ...eventWire, enabled: false },
      ]);
      await clickAria(container, "Edit connection Bass clip to Pulse");
      await click(inspector(), "Resume");
      await choose(container, "Target track", trackId);
      const toggleClip = async (name: string) =>
        act(async () => {
          inspector()
            .querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!
            .click();
        });
      await toggleClip("Sparse");
      expect(button(container, "Save changes").disabled).toBe(true);
      await replaceText(
        container.querySelector<HTMLTextAreaElement>(
          '[aria-label="Musical description for Sparse"]',
        )!,
        "Leave space",
      );
      await toggleClip("Empty clip");
      await click(container, "Save changes");
      expect(current!.configuration).toMatchObject({
        track: { expectedReference: trackId, index: 2 },
        clips: [
          {
            description: "Leave space",
            sceneIndex: 4,
            expectedClipReference: clipId,
          },
        ],
        policy: { emptyClip: "Stop playback on this track only." },
      });
      expect(current!.granted).toBe(true);
      await connect("Synth");
      expect(
        button(inspector(), "Context only").getAttribute("aria-pressed"),
      ).toBe("true");
      await choose(container, "Decision trigger", "both");
      expect(button(inspector(), "Save connection").disabled).toBe(true);
      await act(async () =>
        inspector()
          .querySelector<HTMLInputElement>('input[type="checkbox"]')!
          .click(),
      );
      await click(container, "Edit projection…");
      expect(container.textContent).toMatch(
        /Estimated response: .* beats at 120 BPM/,
      );
      expect(container.textContent).toContain("tokens · This monitor");
      await click(container, "8 bars");
      await click(container, "Left");
      await click(container, "Beat");
      await act(async () => {
        inspector()
          .querySelector<HTMLInputElement>(
            '[aria-label="Include Attack positions"]',
          )!
          .click();
      });
      await click(container, "Apply projection");
      await click(container, "Save connection");
      const saved = current!.configuration;
      expect(saved.wires).toMatchObject([
        eventWire,
        {
          kind: "monitor",
          listenerId: "lead",
          sourceDeviceReference: "lead-device",
          sourceTrackReference: sourceId,
          responseMode: "next-prompt",
          trigger: "both",
          events: ["pattern-established"],
          stateProjection: [
            {
              fields: ["level-grid/v1"],
              bars: 8,
              channel: "left",
              resolution: "beat",
            },
            levelAndPulse[1],
            { fields: ["attack-positions"], bars: 1 },
          ],
        },
      ]);
      expect(container.querySelectorAll(".line.decision.next")).toHaveLength(1);
      await clickAria(container, "Edit connection Synth to Pulse");
      await click(inspector(), "Trigger");
      await click(container, "Save connection");
      expect(current!.configuration.wires).toEqual([
        eventWire,
        { ...saved.wires[1], responseMode: "automatic" },
      ]);
      state.events = {
        ...state.events,
        monitors: {
          ...state.events.monitors,
          listeners: [{ ...monitor, deviceReference: "replacement" }],
        },
        decisions: [{ agentInstanceId: agentId, agent: current! }],
      };
      await render();
      await connect("Synth");
      await click(container, "Reconnect monitor");
      expect(current!.configuration.wires).toEqual([
        eventWire,
        {
          ...saved.wires[1],
          sourceDeviceReference: "replacement",
          responseMode: "automatic",
        },
      ]);
      for (const source of ["Synth", "Bass clip"]) {
        await clickAria(container, `Edit connection ${source} to Pulse`);
        await click(inspector(), "Remove connection");
      }
      expect(current!.configuration).toEqual({ ...saved, wires: [] });
      await replaceText(container.querySelector("textarea")!, "Local edit");
      const configuration = { ...saved, name: "Pocket" };
      const agent: DecisionView = {
        ...initial,
        configuration,
        version: 2,
        granted: true,
        status: "listening",
        skippedBars: 3,
        decisions: [
          {
            bar: 8,
            snapshotId: "pass:8",
            version: 2,
            targetBeat: 40,
            input: "Quiet passage",
            choice: saved.clips[0]!.role,
            outcome: "queued",
            elapsedMs: 100,
          },
        ],
        queued: saved.clips[0]!.role,
      };
      const sibling = {
        ...initial,
        agentId: "00000000-0000-4000-8000-000000000006",
        configuration: { ...saved, name: "Bass" },
      };
      const secondMonitor = {
        ...monitor,
        listenerId: "keys",
        displayName: "Keys",
        deviceReference: "keys-device",
        trackReference: "00000000-0000-4000-8000-000000000007",
      };
      state.events = {
        ...state.events,
        monitors: {
          ...state.events.monitors,
          listeners: [monitor, secondMonitor],
        },
        decisions: [
          { agentInstanceId: agentId, agent: sibling },
          { agentInstanceId: agentId, agent },
        ],
      };
      await render();
      expect(button(container, "Save changes").disabled).toBe(true);
      await click(container, "Reload configuration");
      await clickAria(container, "Edit connection Synth to Bass");
      expect(
        button(inspector(), "Context only").getAttribute("aria-pressed"),
      ).toBe("true");
      await clickAria(container, "Edit Bass");
      expect(permission().checked).toBe(true);
      expect(container.textContent).not.toContain("Permission:");
      expect(container.textContent).toContain("Waiting for input");
      await clickAria(container, "Edit Pocket");
      expect(container.textContent).toContain("Playing: — · Queued: Sparse");
      expect(container.textContent).toContain("Skipped bars: 3");
      expect(container.textContent).toContain(
        "Last input: bar 8 · Sparse · queued",
      );
      expect(
        container.querySelector(
          '[aria-label="Edit connection Bass clip to Pocket"]',
        ),
      ).not.toBeNull();
      expect(
        container.querySelector(
          '[aria-label="Edit connection Synth to Pocket"]',
        ),
      ).not.toBeNull();
      await replaceText(
        container.querySelector("textarea")!,
        "Leave more space",
      );
      decision.mockResolvedValueOnce({
        agents: [{ ...agent, version: 3 }],
        availableEvents: [],
      });
      await click(container, "Save changes");
      expect(decision).toHaveBeenLastCalledWith(agentId, {
        action: "update-decision-agent",
        agentId: agent.agentId,
        expectedVersion: 2,
        changes: {
          policy: { ...saved.policy, instructions: "Leave more space" },
        },
      });
      decision.mockResolvedValueOnce({
        agents: [
          { ...agent, version: 4, granted: false, playbackEnabled: false },
        ],
        availableEvents: [],
      });
      await act(async () => permission().click());
      await click(container, "Save changes");
      expect(decision).toHaveBeenLastCalledWith(agentId, {
        action: "revoke-decision-agent-actions",
        agentId: agent.agentId,
        expectedVersion: 3,
      });
      expect(permission().checked).toBe(false);
      decision.mockResolvedValueOnce({
        agents: [{ ...agent, version: 5, granted: true }],
        availableEvents: [],
      });
      await act(async () => permission().click());
      await click(container, "Save changes");
      expect(decision).toHaveBeenLastCalledWith(agentId, {
        action: "grant-decision-agent-actions",
        agentId: agent.agentId,
        expectedVersion: 4,
      });
      current = { ...agent, version: 5 };
      await clickAria(container, "Connect Keys to an agent");
      await clickAria(container, "Connect to Pocket");
      await click(container, "Save connection");
      expect(current.configuration.wires.slice(0, 2)).toEqual(saved.wires);
      expect(current.configuration.wires[2]).toMatchObject({
        listenerId: "keys",
        historyBars: 4,
      });
      await toggleClip("Empty clip");
      for (const clip of snapshot.tracks[0]!.clips.slice(1))
        await toggleClip(clip.name);
      await choose(container, "Preset monitor", "1");
      await click(container, "Use Tev 4B synth preset");
      expect(
        [
          ...container.querySelectorAll<HTMLTextAreaElement>(
            '[aria-label^="Musical description for "]',
          ),
        ].filter((input) => input.value.trim()),
      ).toHaveLength(4);
      expect(
        container.querySelector<HTMLTextAreaElement>(".decision-panel textarea")
          ?.value,
      ).toContain("25% RMS");
      await click(container, "Save changes");
      expect(decision.mock.calls.at(-1)?.[1]).toMatchObject({
        action: "update-decision-agent",
        agentId: agent.agentId,
        changes: {
          clips: [
            { role: "sparse" },
            { role: "steady" },
            { role: "dense" },
            { role: "silence" },
          ],
          wires: [
            eventWire,
            saved.wires[1],
            { kind: "monitor", synthBar: true, inputs: [], listenerId: "keys" },
          ],
        },
      });
      state.events = {
        ...state.events,
        monitors: {
          ...state.events.monitors,
          listeners: [
            {
              ...monitor,
              deviceReference: "other-device",
            },
          ],
        },
      };
      await render();
      expect(permission().disabled).toBe(false);
      expect(inspector().textContent).toContain("Missing: lead");
      expect(
        container.querySelector(
          '[aria-label="Edit connection Synth to Pocket"]',
        ),
      ).toBeNull();
      decision.mockResolvedValueOnce({ agents: [], availableEvents: [] });
      await click(container, "Delete decision agent");
      expect(decision).toHaveBeenLastCalledWith(agentId, {
        action: "delete-decision-agent",
        agentId: agent.agentId,
        expectedVersion: 2,
      });
      await click(container, "Add decision agent…");
      expect(button(container, "Create decision agent").disabled).toBe(true);
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
      window.desktop = previous;
    }
  });

  it("edits exact Session clips on an event wire and previews only the returned text", async () => {
    const state = rendererState();
    state.snapshot = projectSnapshot();
    const [hats, kick] = state.snapshot.tracks;
    const eventId = `live-event.${agentId}`;
    const event: DesktopLiveEventState = {
      definition: {
        id: eventId,
        name: "Bass clip",
        kind: "track.playing_clip_changed",
        enabled: true,
        projectId: "set",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        classification: "discrete",
        target: { track: { name: "Bass", occurrence: 0 } },
      },
      resolution: { status: "unresolved", reason: "missing" },
      listeners: [
        {
          agentInstanceId: agentId,
          agentLabel: "Default",
          listener: {
            id: `event-listener.${agentId}`,
            eventId,
            enabled: true,
            responseMode: "next-prompt",
          },
        },
      ],
      history: [],
    };
    state.events.events = [event];
    const updateListener = vi.fn().mockResolvedValue(undefined);
    const text = "Clip: 1/16s\n42 0.2578125 0.125 95";
    const previewProjectContext = vi.fn().mockResolvedValue({
      text,
      clipCount: 1,
      noteCount: 1,
      status: "partial",
    });
    const previous = window.desktop;
    window.desktop = {
      ...desktopApi(),
      events: { ...desktopApi().events, updateListener, previewProjectContext },
    };
    const render = () =>
      act(async () =>
        root.render(
          <WiringView
            state={{ ...state }}
            dispatch={vi.fn()}
            onModeChange={vi.fn()}
            agentColor={() => "orange"}
            renderEventDetails={() => null}
            onError={vi.fn()}
          />,
        ),
      );
    try {
      await render();
      await clickAria(container, "Edit connection Bass clip to Default");
      await click(container, "+ Add track…");
      await choose(container, "Include", "specific");
      expect(button(container, "Attach track").disabled).toBe(true);
      await act(async () => {
        container
          .querySelectorAll<HTMLInputElement>(".project-track input")[1]!
          .click();
      });
      await click(container, "Attach track");
      const selection = [
        {
          trackReference: hats!.id,
          mode: "specific" as const,
          clipReferences: [hats!.clips[1]!.id],
        },
      ];
      expect(updateListener).toHaveBeenLastCalledWith(agentId, eventId, {
        projectSelection: selection,
      });
      event.listeners[0]!.listener.projectSelection = selection;
      await render();
      await click(container, "Preview…");
      expect(previewProjectContext).toHaveBeenLastCalledWith({
        sessionId,
        selection,
      });
      expect(container.querySelector(".project-dialog pre")?.textContent).toBe(
        text,
      );
      expect(
        container.querySelector(".project-context")?.textContent,
      ).toContain("Partial");
      expect(updateListener).toHaveBeenCalledOnce();
      await click(
        container.querySelector<HTMLElement>(".project-context")!,
        "Close",
      );
      hats!.clips.pop();
      await render();
      expect(container.textContent).toContain("Unavailable clip");
      await clickAria(container, "Edit Hihats");
      expect(button(container, "Apply changes").disabled).toBe(true);
      await choose(container, "Track", kick!.id);
      await click(container, "Apply changes");
      expect(updateListener).toHaveBeenLastCalledWith(agentId, eventId, {
        projectSelection: [{ trackReference: kick!.id, mode: "playing" }],
      });
      await clickAria(container, "Remove Hihats");
      expect(updateListener).toHaveBeenLastCalledWith(agentId, eventId, {
        projectSelection: null,
      });
    } finally {
      window.desktop = previous;
    }
  });

  it("wires one schedule to multiple chat agents and removes just the selected wire", async () => {
    const state = rendererState();
    const session = state.sessions[0]!;
    const second = activeAgent({ id: crypto.randomUUID(), label: "Bass" });
    session.activeAgents.push(second);
    const source = {
      id: crypto.randomUUID(),
      name: "Drums",
      message: "Play",
      everyBars: 16,
      enabled: true,
      agentInstanceIds: [agentId],
    };
    session.scheduledMessages = [source];
    const schedule = vi.fn().mockResolvedValue(undefined);
    const previous = window.desktop;
    window.desktop = {
      ...desktopApi(),
      events: { ...desktopApi().events, schedule },
    };
    const render = () =>
      act(async () =>
        root.render(
          <WiringView
            state={{ ...state }}
            dispatch={vi.fn()}
            onModeChange={vi.fn()}
            agentColor={() => "orange"}
            renderEventDetails={() => null}
            onError={vi.fn()}
          />,
        ),
      );
    try {
      await render();
      await click(container, "Schedule message…");
      await replaceText(
        container.querySelector<HTMLInputElement>(".wiring-field input")!,
        "Harmony",
      );
      await replaceText(
        container.querySelector<HTMLTextAreaElement>(".wiring-field textarea")!,
        "Play",
      );
      await click(container, "Create schedule");
      expect(schedule).toHaveBeenCalledWith({
        sessionId,
        change: {
          ...source,
          id: expect.any(String) as string,
          name: "Harmony",
          agentInstanceIds: [],
        },
      });
      await clickAria(container, "Connect Drums to an agent");
      await clickAria(container, "Connect to Bass");
      const change = { ...source, agentInstanceIds: [agentId, second.id] };
      expect(schedule).toHaveBeenCalledWith({ sessionId, change });
      state.snapshot = projectSnapshot();
      const other = {
        [second.id]: [
          {
            trackReference: state.snapshot.tracks[1]!.id,
            mode: "all" as const,
          },
        ],
      };
      session.scheduledMessages = [{ ...change, projectSelections: other }];
      await render();
      await clickAria(container, "Edit connection Drums to Default");
      await click(container, "+ Add track…");
      await click(container, "Attach track");
      const attached = {
        ...change,
        projectSelections: {
          ...other,
          [agentId]: [
            {
              trackReference: state.snapshot.tracks[0]!.id,
              mode: "playing" as const,
            },
          ],
        },
      };
      expect(schedule).toHaveBeenLastCalledWith({
        sessionId,
        change: attached,
      });
      session.scheduledMessages = [attached];
      await render();
      await click(container, "Edit schedule");
      await click(container, "Save changes");
      expect(schedule).toHaveBeenLastCalledWith({
        sessionId,
        change: attached,
      });
      await clickAria(container, "Edit connection Drums to Default");
      await click(container, "Remove connection");
      expect(schedule).toHaveBeenLastCalledWith({
        sessionId,
        change: {
          ...source,
          agentInstanceIds: [second.id],
          projectSelections: other,
        },
      });
    } finally {
      window.desktop = previous;
    }
  });

  it("aligns upcoming schedule markers, replaces queued deliveries and drops stale timing", async () => {
    const state = rendererState();
    const source = {
      id: crypto.randomUUID(),
      name: "Drums",
      message: "Play",
      everyBars: 16,
      enabled: true,
      agentInstanceIds: [agentId],
    };
    const bass = {
      ...source,
      id: crypto.randomUUID(),
      name: "Bass",
      everyBars: 8,
    };
    state.sessions[0]!.scheduledMessages = [source, bass];
    const item = { id: source.id, agentInstanceId: agentId, due: 16 };
    const render = async (playing: boolean | undefined, due: number) => {
      state.events = {
        ...state.events,
        scheduleStatus: {
          playing,
          elapsedBars: due,
          lanes: [
            { id: source.id, next: due + 16, count: 1 },
            { id: bass.id, next: due + 8, count: 2 },
          ],
          queued: [{ ...item, due }],
          history: [{ ...item, outcome: "coalesced" }],
        },
      };
      await act(async () =>
        root.render(
          <WiringMonitors state={state} agentColor={() => "orange"} />,
        ),
      );
    };
    await render(true, 16);
    expect(
      [...container.querySelectorAll<HTMLElement>(".schedule-marker")].map(
        (node) => node.style.left,
      ),
    ).toEqual(["50%", "100%", "25%", "50%", "75%", "100%"]);
    expect(
      container.querySelector(".schedule-marker")?.getAttribute("aria-label"),
    ).toBe("Performance bar 33 · Play → Default");
    const row = container.querySelector(".schedule-queue div");
    expect(row?.textContent).toContain("due bar 17");
    await render(true, 32);
    expect(container.querySelector(".schedule-queue div")).toBe(row);
    expect(row?.textContent).toContain("due bar 33");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(".schedule-row button")!
        .click(),
    );
    expect(container.textContent).toContain("coalesced");
    await render(undefined, 32);
    expect(
      container.querySelector(".schedule-marker, .schedule-queue div"),
    ).toBeNull();
    expect(container.textContent).toContain("Timing unavailable");
  });

  it("creates one pattern event when a monitor is dropped again mid-connect", async () => {
    let finishSnapshot!: (snapshot: DesktopLiveSetSnapshot) => void;
    const requestSnapshot = vi.fn(
      () =>
        new Promise<DesktopLiveSetSnapshot>((resolve) => {
          finishSnapshot = resolve;
        }),
    );
    const create = vi.fn().mockResolvedValue({ id: "event-1" });
    const assignListener = vi.fn().mockResolvedValue(undefined);
    const previous = window.desktop;
    window.desktop = {
      ...desktopApi(),
      ableton: { requestSnapshot },
      events: { create, assignListener },
      monitors: { refresh: vi.fn().mockResolvedValue(undefined) },
    } as unknown as DesktopApi;
    const state = rendererState();
    state.events = {
      events: [],
      monitors: {
        available: true,
        status: "on",
        listeners: [
          {
            listenerId: "listener-1",
            deviceReference: "device-1",
            trackReference: "track-1",
            displayName: "Drums",
            ready: true,
            connected: true,
            armed: false,
            pending: false,
            state: null,
            periodBars: null,
            lastBar: null,
          },
        ],
      },
    } as unknown as DesktopState["events"];
    try {
      await act(async () =>
        root.render(
          <WiringView
            state={state}
            dispatch={vi.fn()}
            onModeChange={vi.fn()}
            agentColor={() => "#ffa529"}
            renderEventDetails={() => null}
            onError={vi.fn()}
          />,
        ),
      );
      const port = container.querySelector<HTMLElement>(
        '[aria-label="Connect Drums to an agent"]',
      )!;
      const agent = container.querySelector<HTMLElement>(
        `[data-agent-id="${agentId}"]`,
      )!;
      const input = agent.querySelector(".wiring-port.in");
      Object.defineProperty(document, "elementFromPoint", {
        configurable: true,
        value: () => input,
      });
      const drop = async () => {
        await act(async () => {
          port.dispatchEvent(
            new MouseEvent("pointerdown", { bubbles: true, clientX: 0 }),
          );
          port.dispatchEvent(
            new MouseEvent("pointermove", { bubbles: true, clientX: 50 }),
          );
        });
        await act(async () =>
          port.dispatchEvent(
            new MouseEvent("pointerup", { bubbles: true, clientX: 50 }),
          ),
        );
      };
      await drop();
      expect(requestSnapshot).toHaveBeenCalledOnce();
      expect(requestSnapshot).toHaveBeenCalledWith("wiring");
      expect(container.querySelector(".wiring-wires .pending")).not.toBeNull();
      expect(container.textContent).toContain("Connecting…");
      await drop();
      await act(async () =>
        finishSnapshot({
          tracks: [{ id: "track-1", name: "Drums" }],
        } as unknown as DesktopLiveSetSnapshot),
      );

      expect(requestSnapshot).toHaveBeenCalledOnce();
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0]?.[0]).toMatchObject({
        target: { listenerId: "listener-1", deviceReference: "device-1" },
      });
      expect(container.querySelector(".wiring-wires .pending")).toBeNull();
      expect(assignListener).toHaveBeenCalledExactlyOnceWith(
        agentId,
        "event-1",
        {
          enabled: true,
          responseMode: "next-prompt",
          stateProjection: levelAndPulse,
        },
      );
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
      window.desktop = previous;
    }
  });

  it("shows Arming… and blocks a second click while monitors arm", async () => {
    let finish!: () => void;
    const arm = vi.fn(
      () =>
        new Promise<never>((resolve) => {
          finish = () => resolve(undefined as never);
        }),
    );
    const previous = window.desktop;
    window.desktop = {
      ...desktopApi(),
      monitors: { ...desktopApi().monitors, arm },
    };
    const monitor = {
      listenerId: "listener-1",
      deviceReference: "device-1",
      trackReference: "track-1",
      displayName: "Drums",
      ready: true,
      connected: true,
      armed: false,
      pending: false,
      state: null,
      periodBars: null,
      lastBar: null,
    };
    try {
      await act(async () =>
        root.render(<ArmAllButton monitors={[monitor]} onError={vi.fn()} />),
      );
      await clickAria(container, "Arm all monitors, 0 of 1 armed");
      const control = container.querySelector("button")!;
      expect(control.textContent).toContain("Arming…");
      expect(control.disabled).toBe(true);
      await act(async () => finish());
      expect(control.textContent).toContain("Arm all");
      expect(arm).toHaveBeenCalledOnce();
    } finally {
      window.desktop = previous;
    }
  });

  describe.each<ListeningStartAction>([
    "play-session-and-listen",
    "play-arrangement-and-listen",
  ])("pending %s terminal delivery", (action) => {
    it.each(["completed", "partial", "failed", "cancelled"] as const)(
      "retains one running operation, cancellation and original owner until %s",
      async (stage) => {
        const cancel = vi.fn().mockResolvedValue({ cancelled: true });
        Object.defineProperty(window, "desktop", {
          configurable: true,
          value: desktopApi({ cancel }),
        });
        let state = rendererState();
        const owner = {
          sessionId,
          liveSetId: "live-set-1",
          agent: activeAgent(),
        };
        const otherAgentId = "00000000-0000-4000-8000-000000000002";
        const otherSessionId = "other-listening-session";
        state.sessions.push({
          ...state.sessions[0]!,
          id: otherSessionId,
          activeAgents: [activeAgent({ id: otherAgentId })],
          selectedAgentInstanceId: otherAgentId,
        });
        const composerRef = createRef<HTMLTextAreaElement>();
        const render = async (events: DesktopAppEvent[] = []) => {
          for (const event of events)
            state = desktopReducer(state, { type: "event", event });
          const workspace = selectedAgentWorkspace(state);
          await act(async () =>
            root.render(
              <>
                {workspace.operations.map((operation) => (
                  <OperationCard key={operation.id} operation={operation} />
                ))}
                {workspace.messages.map((message) =>
                  message.working === undefined ? null : (
                    <WorkingDisclosure
                      key={message.id}
                      working={message.working}
                    />
                  ),
                )}
                <Composer
                  state={state}
                  value="Next request"
                  busy={false}
                  composerRef={composerRef}
                  onChange={vi.fn()}
                  onSubmit={vi.fn()}
                  dispatch={vi.fn()}
                />
              </>,
            ),
          );
        };
        let deliver!: () => void;
        const pending = new Promise<void>((resolve) => {
          deliver = resolve;
        });
        let delivered = false;
        const terminal = pending.then(async () => {
          delivered = true;
          await render(pendingListeningFixture(owner, action, stage, 4).events);
        });
        for (const [index, progress] of (
          ["queued", "capturing", "persisting"] as const
        ).entries()) {
          await render(
            pendingListeningFixture(owner, action, progress, index + 1).events,
          );
          expect(container.querySelectorAll(".operation")).toHaveLength(1);
          expect(
            container.querySelector(".operation-running")?.textContent,
          ).toContain(`Listening pass: ${progress}`);
          expect(container.querySelector(".working-running")).not.toBeNull();
          expect(
            container.querySelector('[aria-label="Stop agent"]'),
          ).not.toBeNull();
          expect(
            container.querySelector('[aria-label="Send message"]'),
          ).toBeNull();
          expect(delivered).toBe(false);
        }
        if (stage === "cancelled") {
          await clickAria(container, "Stop agent");
          expect(cancel).toHaveBeenCalledExactlyOnceWith(agentId);
          expect(delivered).toBe(false);
          expect(container.querySelector(".operation-running")).not.toBeNull();
        }
        await render([
          {
            type: "sessions.changed",
            sessions: state.sessions,
            activeSessionId: otherSessionId,
          },
        ]);
        expect(container.querySelectorAll(".operation")).toHaveLength(0);
        expect(container.querySelector('[aria-label="Stop agent"]')).toBeNull();
        deliver();
        await terminal;
        expect(container.querySelectorAll(".operation")).toHaveLength(0);
        expect(
          container.querySelector('[aria-label="Send message"]'),
        ).not.toBeNull();
        expect(state.agentWorkspaces[otherAgentId]?.operations ?? []).toEqual(
          [],
        );
        await render([
          {
            type: "sessions.changed",
            sessions: state.sessions,
            activeSessionId: sessionId,
          },
        ]);
        const status = stage === "partial" ? "completed" : stage;
        expect(container.querySelectorAll(".operation")).toHaveLength(1);
        expect(container.querySelector(`.operation-${status}`)).not.toBeNull();
        expect(container.querySelector(`.working-${status}`)).not.toBeNull();
        expect(container.querySelector('[aria-label="Stop agent"]')).toBeNull();
        expect(
          container.querySelector<HTMLButtonElement>(
            '[aria-label="Send message"]',
          )?.disabled,
        ).toBe(false);
        if (stage === "failed") {
          expect(container.textContent).toContain("stale_native_preflight");
          expect(container.textContent).toContain("Inspect the failure");
        }
        expect(cancel).toHaveBeenCalledTimes(stage === "cancelled" ? 1 : 0);
      },
    );
  });

  it("keeps Working open while running and allows reopening after completion", async () => {
    const running = {
      activityId: "00000000-0000-4000-8000-000000000021",
      status: "running" as const,
      intent: "Inspecting the arrangement",
      summary: "Checking available clips.",
      responseStarted: true,
      startedAt: 1,
      updatedAt: 2,
    };
    await act(async () => root.render(<WorkingDisclosure working={running} />));
    const disclosure = container.querySelector("details");
    expect(disclosure?.open).toBe(true);

    await act(async () =>
      root.render(
        <WorkingDisclosure
          working={{ ...running, status: "completed", updatedAt: 3 }}
        />,
      ),
    );
    expect(disclosure?.open).toBe(false);

    await act(async () => {
      if (disclosure === null) throw new Error("Expected Working disclosure");
      disclosure.open = true;
      disclosure.dispatchEvent(new Event("toggle"));
    });
    expect(disclosure?.open).toBe(true);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("edits an existing skill body without exposing mutable frontmatter", async () => {
    const state = rendererState();
    state.agentCatalog.skills = [
      {
        name: "mix-review",
        description: "Review the mix.",
        origin: "bundled",
        inherited: true,
        overrides: [],
        sourceFile: "mix-review/SKILL.md",
        fingerprint: "b".repeat(64),
      },
    ];
    const read = vi.fn().mockResolvedValue({
      name: "mix-review",
      description: "Review the mix.",
      body: "# Mix review\n\nPreserve headroom.",
      origin: "bundled",
      fingerprint: "b".repeat(64),
    });
    const save = vi.fn().mockResolvedValue({
      document: {
        name: "mix-review",
        description: "Review the mix.",
        body: "# Mix review\n\nPreserve dynamics.",
        origin: "session",
        fingerprint: "c".repeat(64),
      },
      catalog: {
        ...state.agentCatalog,
        revision: "2".repeat(64),
        skills: [
          {
            ...state.agentCatalog.skills[0]!,
            origin: "session",
            fingerprint: "c".repeat(64),
          },
        ],
      },
      profileSnapshot: {
        revision: "2".repeat(64),
        activeProfile: "default",
        selectedProfile: "default",
        activeSessionId: sessionId,
        profiles: [],
        artifacts: [],
      },
    });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({}, {}, { read, save }),
    });

    await act(async () => {
      root.render(<SkillHarness state={state} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const body = container.querySelector<HTMLTextAreaElement>(
      ".skill-markdown-editor textarea",
    );
    if (body === null) throw new Error("Expected skill body editor");
    await replaceText(body, "# Mix review\n\nPreserve dynamics.");
    await click(container, "Save to Session");

    expect(save).toHaveBeenCalledWith(
      "mix-review",
      "# Mix review\n\nPreserve dynamics.",
      "a".repeat(64),
      "b".repeat(64),
    );
    await clickAria(container, "Skill overview");
    expect(
      container.querySelector<HTMLInputElement>('input[value="mix-review"]')
        ?.disabled,
    ).toBe(true);
    expect(container.textContent).toContain(
      "Published skill metadata is immutable",
    );
  });

  it("does not read a skill catalog that belongs to another session", async () => {
    const state = rendererState();
    state.agentCatalog = {
      ...state.agentCatalog,
      sessionId: "previous-session",
      skills: [
        {
          name: "interview-me",
          description: "Interview the user.",
          origin: "session",
          sourceFile: "interview-me/SKILL.md",
          fingerprint: "b".repeat(64),
        },
      ],
    };
    const read = vi.fn();
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({}, {}, { read }),
    });

    await act(async () => {
      root.render(<SkillHarness state={state} />);
      await Promise.resolve();
    });

    expect(read).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("interview-me");
    expect(container.textContent).toContain("No skills yet");
  });

  it("publishes new skill metadata and adds the skill to the navigator", async () => {
    const state = rendererState();
    const create = vi.fn().mockResolvedValue({
      document: {
        name: "session-groove",
        description: "Shape a session groove.",
        body: "# Groove\n\nUse syncopation.",
        origin: "session",
        fingerprint: "c".repeat(64),
      },
      catalog: {
        ...state.agentCatalog,
        revision: "2".repeat(64),
        skills: [
          {
            name: "session-groove",
            description: "Shape a session groove.",
            origin: "session",
            inherited: false,
            overrides: [],
            sourceFile: "session-groove/SKILL.md",
            fingerprint: "c".repeat(64),
          },
        ],
      },
      profileSnapshot: {
        revision: "2".repeat(64),
        activeProfile: "default",
        selectedProfile: "default",
        activeSessionId: sessionId,
        profiles: [],
        artifacts: [],
      },
    });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({}, {}, { create }),
    });

    await act(async () => root.render(<SkillHarness state={state} />));
    await click(container, "New skill");
    const name = container.querySelector<HTMLInputElement>(
      ".skill-overview-grid input",
    );
    const description = container.querySelector<HTMLTextAreaElement>(
      ".skill-overview-grid textarea",
    );
    if (name === null || description === null) {
      throw new Error("Expected new skill metadata fields");
    }
    await replaceText(name, "session-groove");
    await replaceText(description, "Shape a session groove.");
    await clickAria(container, "Skill instructions");
    const body = container.querySelector<HTMLTextAreaElement>(
      ".skill-markdown-editor textarea",
    );
    if (body === null) throw new Error("Expected skill body editor");
    await replaceText(body, "# Groove\n\nUse syncopation.");
    await click(container, "Save to Session");

    expect(create).toHaveBeenCalledWith(
      "session-groove",
      "Shape a session groove.",
      "# Groove\n\nUse syncopation.",
      "a".repeat(64),
    );
    expect(container.textContent).toContain("session-groove");
    expect(
      container.querySelector('[data-testid="skill-completions"]')?.textContent,
    ).toContain("/session-groove");
  });

  it("saves conversation defaults into the Session definition", async () => {
    const state = rendererState();
    const savedDefinition = {
      ...state.agentCatalog.definitions[0]!,
      model: "model-b",
      reasoningEffort: "xhigh" as const,
      origin: "session" as const,
      inherited: false,
      overrides: ["bundled" as const],
      fingerprint: "b".repeat(64),
    };
    const saveDefinition = vi.fn().mockResolvedValue({
      catalog: {
        ...state.agentCatalog,
        revision: "2".repeat(64),
        definitions: [savedDefinition],
      },
      profileSnapshot: {},
    });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ saveDefinition }),
    });

    await act(async () => {
      root.render(<AgentHarness state={state} />);
      await Promise.resolve();
    });
    await choose(container, "Model for Default", "model-b");
    await choose(container, "Reasoning for Default", "xhigh");
    const save = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".agent-detail:not([hidden]) .agent-detail-actions button",
      ),
    ].find(
      (candidate) =>
        candidate.textContent?.trim() === "Save Session definition",
    );
    if (save === undefined) throw new Error("Definition save not found");
    await act(async () => save.click());

    expect(saveDefinition).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 2,
        name: "default",
        model: "model-b",
        reasoningEffort: "xhigh",
      }),
      "a".repeat(64),
      "a".repeat(64),
    );
    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="Model for Default"]',
      )?.value,
    ).toBe("model-b");
    expect(container.textContent).toContain("session · default.yaml");
  });

  it("keeps the editor and draft open when definition saving fails", async () => {
    const saveDefinition = vi
      .fn()
      .mockRejectedValue(new Error("persistence failed"));
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ saveDefinition }),
    });

    await act(async () => {
      root.render(<AgentHarness state={rendererState()} />);
      await Promise.resolve();
    });
    await choose(container, "Model for Default", "model-b");
    await choose(container, "Reasoning for Default", "xhigh");
    await click(container, "Save Session definition");

    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="Model for Default"]',
      )?.value,
    ).toBe("model-b");
    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="Reasoning for Default"]',
      )?.value,
    ).toBe("xhigh");
    expect(button(container, "Save Session definition").disabled).toBe(false);
  });

  it("discards unapplied conversation drafts", async () => {
    const saveDefinition = vi.fn();
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ saveDefinition }),
    });

    await act(async () => {
      root.render(<AgentHarness state={rendererState()} />);
      await Promise.resolve();
    });
    await choose(container, "Model for Default", "model-b");
    await choose(container, "Reasoning for Default", "xhigh");
    await click(container, "Discard changes");

    expect(saveDefinition).not.toHaveBeenCalled();
    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="Model for Default"]',
      )?.value,
    ).toBe("model-a");
    expect(
      container.querySelector<HTMLSelectElement>(
        'select[aria-label="Reasoning for Default"]',
      )?.value,
    ).toBe("high");
  });

  it("switches semantic detail tabs and preserves per-agent drafts", async () => {
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi(),
    });

    await act(async () => {
      root.render(<AgentHarness state={rendererState()} />);
      await Promise.resolve();
    });
    await clickAria(container, "Capabilities");
    const prompt = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Session prompt for Default"]',
    );
    if (prompt === null) throw new Error("Expected session prompt editor");
    await act(async () => {
      prompt.setRangeText("Keep this draft", 0, prompt.value.length, "end");
      prompt.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickAria(container, "General");
    await clickAria(container, "Capabilities");
    expect(
      container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Session prompt for Default"]',
      )?.value,
    ).toBe("Keep this draft");
  });

  it("lists active instances first and creates from an inactive definition", async () => {
    const state = rendererState();
    state.sessions[0]!.activeAgents.push(
      activeAgent({
        id: "00000000-0000-4000-8000-000000000002",
        label: "Default 2",
      }),
    );
    state.agentCatalog.definitions.push({
      version: 2,
      name: "compose",
      color: "#e0e05a",
      label: "Compose",
      description: "Composition agent.",
      systemPrompt: "Compose.",
      tools: ["*"],
      resolvedTools: [],
      editScope: ["session"],
      skills: [],
      model: null,
      reasoningEffort: null,
      autoApprove: false,
      origin: "bundled",
      inherited: true,
      overrides: [],
      sourceFile: "compose.yaml",
      fingerprint: "b".repeat(64),
    });
    const created = activeAgent({
      id: "00000000-0000-4000-8000-000000000003",
      definitionName: "compose",
      definitionFingerprint: "b".repeat(64),
      label: "Compose",
      config: {
        ...activeAgent().config,
        description: "Composition agent.",
        systemPrompt: "Compose.",
      },
    });
    const create = vi.fn().mockResolvedValue(created);
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ create }),
    });

    await act(async () => {
      root.render(<AgentHarness state={state} />);
      await Promise.resolve();
    });
    const navigationItems = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".agent-navigation-item",
      ),
    ];
    expect(navigationItems.map((item) => item.textContent)).toEqual([
      "Default",
      "Default 2",
      "Compose",
    ]);
    expect(
      navigationItems.map((item) =>
        item
          .querySelector(".agent-activity-light")
          ?.classList.contains("is-active"),
      ),
    ).toEqual([true, true, false]);

    await act(async () => {
      navigationItems[2]!.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector(".agent-detail:not([hidden]) h3")?.textContent,
    ).toBe("Compose");
    await click(container, "Start agent");
    expect(create).toHaveBeenCalledWith("compose");
    expect(
      container.querySelector(".agent-detail:not([hidden]) h3")?.textContent,
    ).toBe("Compose");
  });

  it("saves a complete inactive definition and refreshes Profiles", async () => {
    const state = rendererState();
    state.agentCatalog.definitions.push({
      version: 2,
      name: "compose",
      color: "#e0e05a",
      label: "Compose",
      description: "Composition agent.",
      systemPrompt: "Compose.",
      tools: ["*"],
      resolvedTools: [],
      editScope: ["session"],
      skills: [],
      model: null,
      reasoningEffort: null,
      autoApprove: false,
      origin: "profile",
      inherited: true,
      overrides: ["bundled"],
      sourceFile: "compose.yaml",
      fingerprint: "b".repeat(64),
    });
    const saveDefinition = vi
      .fn()
      .mockImplementation((draft: CurrentAgentDefinition) =>
        Promise.resolve({
          catalog: {
            ...state.agentCatalog,
            revision: "2".repeat(64),
            definitions: state.agentCatalog.definitions.map((definition) =>
              definition.name === "compose"
                ? {
                    ...definition,
                    ...draft,
                    origin: "session" as const,
                    fingerprint: "c".repeat(64),
                  }
                : definition,
            ),
          },
          profileSnapshot: {},
        }),
      );
    const onProfilesChanged = vi.fn();
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ saveDefinition }),
    });

    await act(async () => {
      root.render(
        <AgentHarness state={state} onProfilesChanged={onProfilesChanged} />,
      );
      await Promise.resolve();
    });
    const inactive = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".agent-navigation-item",
      ),
    ].find((candidate) => candidate.textContent?.includes("Compose"));
    if (inactive === undefined) throw new Error("Inactive agent not found");
    await act(async () => inactive.click());
    const displayName = container.querySelector<HTMLInputElement>(
      'input[aria-label="Display name for Compose"]',
    );
    if (displayName === null) throw new Error("Display name editor not found");
    await replaceText(displayName, "New Compose");
    await choose(container, "Model for New Compose", "model-b");
    await choose(container, "Reasoning for New Compose", "xhigh");
    const visibleDetail = container.querySelector<HTMLElement>(
      ".agent-detail:not([hidden])",
    );
    if (visibleDetail === null) throw new Error("Definition detail not found");
    const automaticApproval = [
      ...visibleDetail.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]',
      ),
    ].find((input) =>
      input.parentElement?.textContent?.includes(
        "Ask me before it changes Live",
      ),
    );
    if (automaticApproval === undefined) {
      throw new Error("Automatic approval control not found");
    }
    await act(async () => automaticApproval.click());
    await clickAria(container, "Use color #d47fd4 for New Compose");
    const inactiveSave = [
      ...container.querySelectorAll<HTMLButtonElement>(
        ".agent-detail:not([hidden]) .agent-detail-actions button",
      ),
    ].find(
      (candidate) =>
        candidate.textContent?.trim() === "Save Session definition",
    );
    if (inactiveSave === undefined)
      throw new Error("Definition save not found");
    await act(async () => inactiveSave.click());

    expect(saveDefinition).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 2,
        name: "compose",
        label: "New Compose",
        model: "model-b",
        reasoningEffort: "xhigh",
        autoApprove: true,
        color: "#d47fd4",
      }),
      "a".repeat(64),
      "b".repeat(64),
    );
    expect(onProfilesChanged).toHaveBeenCalledOnce();
    expect(
      [
        ...container.querySelectorAll<HTMLElement>(
          ".agent-navigation-item strong",
        ),
      ].some((label) => label.textContent === "New Compose"),
    ).toBe(true);
  });

  it("creates a new agent definition from the New agent draft", async () => {
    const state = rendererState();
    const createDefinition = vi
      .fn()
      .mockImplementation((definition: CurrentAgentDefinition) =>
        Promise.resolve({
          catalog: {
            ...state.agentCatalog,
            revision: "2".repeat(64),
            definitions: [
              ...state.agentCatalog.definitions,
              {
                ...definition,
                resolvedTools: [],
                origin: "session" as const,
                inherited: false,
                overrides: [],
                sourceFile: `${definition.name}.yaml`,
                fingerprint: "c".repeat(64),
              },
            ],
          },
          profileSnapshot: {},
        }),
      );
    const onProfilesChanged = vi.fn();
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ createDefinition }),
    });

    await act(async () => {
      root.render(
        <AgentHarness state={state} onProfilesChanged={onProfilesChanged} />,
      );
      await Promise.resolve();
    });
    const newAgent = [
      ...container.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "New agent");
    if (newAgent === undefined) throw new Error("New agent button not found");
    await act(async () => newAgent.click());
    const card = container.querySelector<HTMLElement>(
      'article[aria-label="New agent"]:not([hidden])',
    );
    if (card === null) throw new Error("New agent draft not shown");
    const [label] = card.querySelectorAll<HTMLInputElement>("input");
    const [description] =
      card.querySelectorAll<HTMLTextAreaElement>("textarea");
    await replaceText(label!, "Drum Coach");
    await replaceText(description!, "Helps with drums.");
    expect(card.textContent).toContain("Saved as drum-coach.yaml");
    const create = [...card.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Create in Session",
    );
    if (create === undefined) throw new Error("Create button not found");
    await act(async () => create.click());

    expect(createDefinition).toHaveBeenCalledWith(
      expect.objectContaining({
        version: 2,
        name: "drum-coach",
        label: "Drum Coach",
        description: "Helps with drums.",
        tools: ["*"],
      }),
      "a".repeat(64),
    );
    expect(onProfilesChanged).toHaveBeenCalledOnce();
    expect(
      container.querySelector('article[aria-label="New agent"]'),
    ).toBeNull();
    expect(
      container.querySelector(".agent-navigation-item.active")?.textContent,
    ).toContain("Drum Coach");
  });

  it("saves editable capability fields from one detail workspace", async () => {
    const state = rendererState();
    const saveDefinition = vi.fn().mockResolvedValue({
      catalog: {
        ...state.agentCatalog,
        revision: "2".repeat(64),
        definitions: [
          {
            ...state.agentCatalog.definitions[0]!,
            systemPrompt: "Arrange carefully.",
            tools: ["session.inspect"],
            origin: "session" as const,
            fingerprint: "b".repeat(64),
          },
        ],
      },
      profileSnapshot: {},
    });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ saveDefinition }),
    });

    await act(async () => {
      root.render(<AgentHarness state={state} />);
      await Promise.resolve();
    });
    await clickAria(container, "Capabilities");
    const prompt = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Session prompt for Default"]',
    );
    const tools = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Tool patterns for Default"]',
    );
    if (prompt === null || tools === null) {
      throw new Error("Expected capability editors");
    }
    await replaceText(prompt, "Arrange carefully.");
    await replaceText(tools, "session.inspect");
    await click(container, "Save Session definition");

    expect(saveDefinition).toHaveBeenCalledWith(
      expect.objectContaining({
        systemPrompt: "Arrange carefully.",
        tools: ["session.inspect"],
        editScope: ["session"],
        skills: [],
      }),
      "a".repeat(64),
      "a".repeat(64),
    );
  });

  it("picks edit-scope tracks and tool groups from menus", async () => {
    const state = rendererState();
    const track = (id: string, name: string) => ({
      id,
      name,
      kind: "midi" as const,
      color: "#79c2ff",
      volume: 0.8,
      pan: 0,
      muted: false,
      clips: [],
      devices: [],
    });
    state.snapshot = {
      liveSetId: "project-1",
      liveSetName: "Test Set",
      tempo: 120,
      timeSignature: "4/4",
      tracks: [track("t1", "Drums"), track("t2", "Bass"), track("t3", "Drums")],
    };
    const saveDefinition = vi.fn().mockResolvedValue({
      catalog: state.agentCatalog,
      profileSnapshot: {},
    });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ saveDefinition }),
    });

    await act(async () => {
      root.render(<AgentHarness state={state} />);
      await Promise.resolve();
    });
    await clickAria(container, "Capabilities");
    await click(container, "Selected tracks");
    const trackBox = (name: string): HTMLInputElement => {
      const option = [
        ...container.querySelectorAll<HTMLLabelElement>(".track-scope-option"),
      ].find((label) => label.textContent?.trim() === name);
      if (option === undefined) throw new Error(`Track '${name}' not found`);
      return option.querySelector("input")!;
    };
    expect(trackBox("Drums #1").checked).toBe(true);
    await act(async () => trackBox("Drums #2").click());
    const shell = container.querySelector<HTMLInputElement>(
      'input[aria-label="Allow Shell tools"]',
    );
    if (shell === null) throw new Error("Shell group not found");
    expect(shell.checked).toBe(true);
    await act(async () => shell.click());
    await click(container, "Save Session definition");

    const saved = saveDefinition.mock.calls[0]![0] as {
      editScope: unknown;
      tools: string[];
    };
    expect(saved.editScope).toEqual([
      { track: { name: "Drums", occurrence: 0 } },
      { track: { name: "Drums", occurrence: 1 } },
    ]);
    expect(saved.tools).not.toContain("*");
    expect(saved.tools).not.toContain("bash");
    expect(saved.tools).toContain("ableton_tracks");
  });

  it("keeps capability drafts available when definition saving fails", async () => {
    const saveDefinition = vi
      .fn()
      .mockRejectedValue(new Error("configuration persistence failed"));
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ saveDefinition }),
    });

    await act(async () => {
      root.render(<AgentHarness state={rendererState()} />);
      await Promise.resolve();
    });
    await clickAria(container, "Capabilities");
    const prompt = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Session prompt for Default"]',
    );
    if (prompt === null) throw new Error("Expected capability editor");
    await replaceText(prompt, "Keep failed draft");
    await click(container, "Save Session definition");

    expect(saveDefinition).toHaveBeenCalledOnce();
    expect(
      container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Session prompt for Default"]',
      )?.value,
    ).toBe("Keep failed draft");
    expect(button(container, "Save Session definition").disabled).toBe(false);
  });

  it("keeps reset confirmation and deactivation scoped to the inspected instance", async () => {
    const reset = vi.fn().mockResolvedValue(
      activeAgent({
        config: {
          ...activeAgent().config,
          systemPrompt: "Reset prompt.",
        },
      }),
    );
    const deactivate = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ reset, deactivate }),
    });

    await act(async () => {
      root.render(<AgentHarness state={rendererState()} />);
      await Promise.resolve();
    });
    await click(container, "Reset to current definition");
    expect(reset).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Confirm reset");
    await click(container, "Keep current conversation");
    expect(container.textContent).not.toContain("Confirm reset");
    await click(container, "Reset to current definition");
    await click(container, "Confirm reset");
    expect(reset).toHaveBeenCalledWith(agentId);
    await clickAria(container, "Capabilities");
    expect(
      container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Session prompt for Default"]',
      )?.value,
    ).toBe("Help.");

    await click(container, "Deactivate");
    expect(deactivate).toHaveBeenCalledWith(agentId);
  });

  it("does not invoke Agent or Event mutations for stored inactive state", async () => {
    const create = vi.fn();
    const disable = vi.fn();
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: {
        ...desktopApi({ create }),
        events: { disable },
      },
    });
    const state = rendererState(false);
    state.events = {
      monitors: { available: false, status: "off" as const, listeners: [] },
      events: [
        {
          definition: {
            id: "live-event.00000000-0000-4000-8000-000000000011",
            kind: "track.playing_clip_changed",
            classification: "discrete",
            name: "Keys clip",
            projectId: "project",
            enabled: true,
            target: { track: { name: "Keys", occurrence: 0 } },
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
          },
          resolution: { status: "unresolved", reason: "missing" },
          history: [],
          listeners: [],
        },
      ],
    };

    await act(async () => {
      root.render(
        <>
          <AgentsView state={state} dispatch={vi.fn()} />
          <EventsView state={state} dispatch={vi.fn()} />
        </>,
      );
      await Promise.resolve();
    });
    expect(button(container, "Start agent").disabled).toBe(true);
    expect(button(container, "Add event…").disabled).toBe(true);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          ".wiring-node.event .wiring-node-main",
        )
        ?.click();
      await Promise.resolve();
    });
    expect(button(container, "Disable").disabled).toBe(true);
    await click(container, "Start agent");
    await click(container, "Add event…");
    await click(container, "Disable");

    expect(create).not.toHaveBeenCalled();
    expect(disable).not.toHaveBeenCalled();
  });

  it("shows actionable GitHub authentication recovery before loading models", async () => {
    const getAuthStatus = vi
      .fn()
      .mockResolvedValueOnce({
        state: "authentication-required",
        message:
          "GitHub CLI is not authenticated. Run 'gh auth login', then restart Signature.",
      })
      .mockResolvedValueOnce({
        state: "authenticated",
        authType: "gh-cli",
        host: "https://github.com",
        login: "octocat",
      });
    const listModels = vi.fn().mockResolvedValue(models);
    const refreshAuthentication = vi.fn().mockResolvedValue({
      state: "authenticated",
      authType: "gh-cli",
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({
        getAuthStatus,
        listModels,
        refreshAuthentication,
      }),
    });

    await act(async () => {
      root.render(<AgentHarness state={rendererState()} />);
      await Promise.resolve();
    });

    expect(container.textContent).toContain("GitHub authentication required.");
    expect(container.textContent).toContain("gh auth login");
    expect(listModels).not.toHaveBeenCalled();
    await click(container, "Copy sign-in command");
    expect(writeText).toHaveBeenCalledWith("gh auth login");

    await click(container, "Check again");
    expect(refreshAuthentication).toHaveBeenCalledOnce();
    expect(getAuthStatus).toHaveBeenCalledTimes(2);
    expect(listModels).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain(
      "GitHub authentication required.",
    );
  });

  it("sends one voice transcript to the original chat without touching the draft", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    const state = rendererState();
    const send = vi.fn().mockResolvedValue({ messageId: "voice-message" });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: {
        ...desktopApi(),
        lifecycle: { get: async () => "ready" },
        ableton: { getStatus: async () => ({ state: "disconnected" }) },
        preferences: { get: async () => initialState.preferences },
        agent: { getSessions: async () => state.sessions },
        agents: desktopApi({
          getCatalog: async () => state.agentCatalog,
          hydrateHistory: async () => [],
          send,
        }).agents,
        outputs: {
          list: async () => ({
            ...initialState.outputs,
            activeSessionId: sessionId,
          }),
        },
        events: {
          list: async () => initialState.events,
          subscribe: (listener: typeof publish) => {
            publish = listener;
            return vi.fn();
          },
        },
      },
    });
    await act(async () => root.render(<App />));
    const prompt = container.querySelector<HTMLTextAreaElement>("#prompt")!;
    await replaceText(prompt, "my unsent draft");
    await clickAria(container, "Change chat model: Model A");
    await choose(container, "Model for next message", "model-b");
    expect(container.textContent).toContain("Model B on next send");
    const record = () =>
      publish({ type: "voice", phase: "recording", text: "" });
    const transcript = (text: string) =>
      publish({ type: "voice", phase: "transcript", text });
    await act(async () => record());
    expect(container.textContent).toContain("Release Option+Shift+/ to send");
    for (const percent of [0, 62]) {
      await act(async () =>
        publish({ type: "voice", phase: "downloading", text: "", percent }),
      );
      const bar = container.querySelector<HTMLProgressElement>(
        'progress[aria-label="Parakeet download"]',
      );
      expect(bar?.position).toBe(percent / 100);
      expect(container.textContent).toContain(`${percent}%`);
    }
    await act(async () =>
      publish({ type: "voice", phase: "loading", text: "" }),
    );
    expect(container.querySelector(".voice-download")).toBeNull();
    expect(container.textContent).toContain("Loading Parakeet");
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      transcript("  Mute the bass  ");
      transcript("Mute the bass");
    });
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(
      agentId,
      "Mute the bass",
      [],
      "interactive",
      "model-b",
      undefined,
    );
    expect(prompt.value).toBe("my unsent draft");
    await act(async () => {
      record();
      transcript("/yolo on");
    });
    expect(container.textContent).toContain("without a slash command");
    await act(async () => {
      record();
      publish({
        type: "agent.instance_changed",
        instance: { ...activeAgent(), mode: "plan" },
        change: "mode-changed",
      });
    });
    await act(async () => transcript("Change the tempo"));
    expect(send).toHaveBeenCalledOnce();
    expect(container.textContent).toContain("Check the selected chat");
  });

  it("waits for context restoration before hydrating Agent history", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    const hydrateHistory = vi.fn().mockResolvedValue([]);
    const state = rendererState(false);
    const desktop = {
      lifecycle: { get: vi.fn().mockResolvedValue("ready") },
      ableton: {
        getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
      },
      preferences: {
        get: vi.fn().mockResolvedValue(initialState.preferences),
      },
      agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
      agents: desktopApi({
        getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
        hydrateHistory,
      }).agents,
      outputs: { list: vi.fn().mockResolvedValue(initialState.outputs) },
      events: {
        list: vi.fn().mockResolvedValue(initialState.events),
        subscribe: vi.fn((listener: (event: DesktopAppEvent) => void) => {
          publish = listener;
          return vi.fn();
        }),
      },
    } as unknown as DesktopApi;
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktop,
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hydrateHistory).not.toHaveBeenCalled();

    await act(async () => {
      publish({
        type: "session.context_restored",
        session: state.sessions[0]!,
      });
      await Promise.resolve();
    });
    expect(hydrateHistory).toHaveBeenCalledOnce();
    expect(hydrateHistory).toHaveBeenCalledWith(agentId);
  });

  it.each([false, true])(
    "preserves the draft, staged model and Wiring inspector across views (advanced views %s)",
    async (showAdvancedViews) => {
      const state = rendererState();
      const desktop = {
        lifecycle: { get: vi.fn().mockResolvedValue("ready") },
        ableton: {
          getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
        },
        preferences: {
          get: vi.fn().mockResolvedValue({
            ...initialState.preferences,
            showAdvancedViews,
          }),
        },
        agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
        agents: {
          getCurrentModel: vi.fn().mockResolvedValue("model-a"),
          stageModel: vi.fn().mockResolvedValue(true),
          getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
          hydrateHistory: vi.fn().mockResolvedValue([]),
          readPlan: vi.fn().mockResolvedValue({
            exists: false,
            productionSessionId: sessionId,
          }),
          getAuthStatus: vi.fn().mockResolvedValue({
            state: "authenticated",
            authType: "gh-cli",
          }),
          refreshAuthentication: vi.fn().mockResolvedValue({
            state: "authenticated",
            authType: "gh-cli",
          }),
          listModels: vi.fn().mockResolvedValue(models),
        },
        outputs: {
          list: vi.fn().mockResolvedValue({
            ...initialState.outputs,
            activeSessionId: sessionId,
          }),
        },
        events: {
          list: vi.fn().mockResolvedValue(initialState.events),
          subscribe: vi.fn(() => vi.fn()),
        },
      } as unknown as DesktopApi;
      Object.defineProperty(window, "desktop", {
        configurable: true,
        value: desktop,
      });

      await act(async () => {
        root.render(<App />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const prompt = container.querySelector<HTMLTextAreaElement>("#prompt");
      if (prompt === null) throw new Error("Expected Workspace composer");
      await replaceText(prompt, "Preserve this workspace draft");
      await clickAria(container, "Change chat model: Model A");
      await choose(container, "Model for next message", "model-b");
      await clickAria(container, "Add inspector view");
      await click(
        container.querySelector<HTMLElement>(".inspector-add-menu")!,
        "Wiring",
      );
      const checkWorkspace = () => {
        expect(container.textContent).toContain("Model B on next send");
        expect(
          container
            .querySelector('[role="tab"][aria-label="Wiring"]')
            ?.getAttribute("aria-selected"),
        ).toBe("true");
      };
      checkWorkspace();

      await click(container, "More");
      const navigation = [
        ...container.querySelectorAll("#application-views button"),
      ].map((button) => button.textContent);
      for (const advanced of ["Browser", "Diagnostics"]) {
        expect(navigation.includes(advanced)).toBe(showAdvancedViews);
      }
      expect(navigation).toEqual(
        expect.arrayContaining(["Agents", "Memory", "Outputs", "Settings"]),
      );
      await click(container, "More");

      for (const [view, inMoreMenu] of [
        ["Agents", false],
        ["Wiring", false],
        ["Outputs", true],
        ["Settings", true],
      ] as const) {
        if (inMoreMenu) await click(container, "More");
        await click(container, view);
        expect(container.querySelector("#prompt")).toBeNull();
      }

      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "k", metaKey: true }),
        );
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(
        container.querySelector<HTMLTextAreaElement>("#prompt")?.value,
      ).toBe("Preserve this workspace draft");
      checkWorkspace();
      expect(document.activeElement).toBe(
        container.querySelector<HTMLTextAreaElement>("#prompt"),
      );
    },
  );

  it("routes only selected-agent interactions and focuses the structured deck", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    const state = rendererState();
    const backgroundAgentId = "00000000-0000-4000-8000-000000000002";
    state.sessions[0]!.activeAgents.push(
      activeAgent({ id: backgroundAgentId, label: "Background" }),
    );
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: {
        lifecycle: { get: vi.fn().mockResolvedValue("ready") },
        ableton: {
          getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
        },
        preferences: {
          get: vi.fn().mockResolvedValue(initialState.preferences),
        },
        agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
        agents: {
          getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
          hydrateHistory: vi.fn().mockResolvedValue([]),
          readPlan: vi.fn().mockResolvedValue({
            exists: false,
            productionSessionId: sessionId,
          }),
          getAuthStatus: vi.fn().mockResolvedValue({
            state: "authenticated",
            authType: "gh-cli",
          }),
          refreshAuthentication: vi.fn().mockResolvedValue({
            state: "authenticated",
            authType: "gh-cli",
          }),
          listModels: vi.fn().mockResolvedValue(models),
        },
        outputs: {
          list: vi.fn().mockResolvedValue({
            ...initialState.outputs,
            activeSessionId: sessionId,
          }),
        },
        events: {
          list: vi.fn().mockResolvedValue(initialState.events),
          subscribe: vi.fn((listener: (event: DesktopAppEvent) => void) => {
            publish = listener;
            return vi.fn();
          }),
        },
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await click(container, "More");
    await click(container, "Outputs");
    const request = {
      requestId: "plan-routing",
      summary: "Review routing",
      planContent: "# Plan",
      planRevision: "a".repeat(64),
      planUpdatedAt: "2026-01-01T00:00:00.000Z",
      recommendedAction: "interactive" as const,
      actions: ["interactive" as const],
    };
    await act(async () => {
      publish({
        type: "agent.plan_approval_requested",
        agentInstanceId: backgroundAgentId,
        request,
      });
      await Promise.resolve();
    });
    expect(button(container, "More").classList.contains("selected")).toBe(true);

    await act(async () => {
      publish({
        type: "agent.plan_approval_requested",
        agentInstanceId: agentId,
        request: { ...request, requestId: "plan-selected" },
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(button(container, "Workspace").classList.contains("selected")).toBe(
      true,
    );
    expect(document.activeElement).toBe(
      container.querySelector<HTMLTextAreaElement>(
        "textarea[data-workspace-interaction-focus]",
      ),
    );
  });

  it("reloads the shared plan when returning to a production session", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    const secondAgentId = "00000000-0000-4000-8000-000000000002";
    const state = rendererState(false);
    const secondSession = {
      ...state.sessions[0]!,
      id: "second-production-session",
      title: "Second session",
      activeAgents: [activeAgent({ id: secondAgentId, label: "Second" })],
      selectedAgentInstanceId: secondAgentId,
    };
    state.sessions.push(secondSession);
    const readPlan = vi.fn().mockImplementation((instanceId: string) =>
      Promise.resolve({
        exists: true,
        productionSessionId:
          instanceId === agentId ? sessionId : secondSession.id,
        content: instanceId === agentId ? "# First plan" : "# Second plan",
        revision: instanceId === agentId ? "a".repeat(64) : "b".repeat(64),
        updatedAt: "2026-01-01T00:00:00.000Z",
        bytes: 12,
      }),
    );
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: {
        lifecycle: { get: vi.fn().mockResolvedValue("ready") },
        ableton: {
          getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
        },
        preferences: {
          get: vi.fn().mockResolvedValue(initialState.preferences),
        },
        agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
        agents: desktopApi({
          getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
          hydrateHistory: vi.fn().mockResolvedValue([]),
          readPlan,
        }).agents,
        outputs: { list: vi.fn().mockResolvedValue(initialState.outputs) },
        events: {
          list: vi.fn().mockResolvedValue(initialState.events),
          subscribe: vi.fn((listener: (event: DesktopAppEvent) => void) => {
            publish = listener;
            return vi.fn();
          }),
        },
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      publish({
        type: "session.context_restored",
        session: state.sessions[0]!,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      publish({ type: "session.context_restored", session: secondSession });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      publish({
        type: "session.context_restored",
        session: state.sessions[0]!,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(readPlan).toHaveBeenNthCalledWith(1, agentId);
    expect(readPlan).toHaveBeenNthCalledWith(2, secondAgentId);
    expect(readPlan).toHaveBeenNthCalledWith(3, agentId);
    expect(container.textContent).toContain("First plan");
  });

  it("waits for an actionable lifecycle before loading the shared plan", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    const state = rendererState();
    const readPlan = vi.fn().mockResolvedValue({
      exists: false,
      productionSessionId: sessionId,
    });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: {
        lifecycle: { get: vi.fn().mockResolvedValue("starting") },
        ableton: {
          getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
        },
        preferences: {
          get: vi.fn().mockResolvedValue(initialState.preferences),
        },
        agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
        agents: desktopApi({
          getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
          hydrateHistory: vi.fn().mockResolvedValue([]),
          readPlan,
        }).agents,
        outputs: { list: vi.fn().mockResolvedValue(initialState.outputs) },
        events: {
          list: vi.fn().mockResolvedValue(initialState.events),
          subscribe: vi.fn((listener: (event: DesktopAppEvent) => void) => {
            publish = listener;
            return vi.fn();
          }),
        },
      },
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      publish({
        type: "session.context_restored",
        session: state.sessions[0]!,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readPlan).not.toHaveBeenCalled();

    await act(async () => {
      publish({ type: "lifecycle.changed", state: "ready" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readPlan).toHaveBeenCalledOnce();
    expect(readPlan).toHaveBeenCalledWith(agentId);
  });

  it("opens the selected Agent Inspector for a plan event and submits feedback", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    const resolvePlan = vi.fn().mockResolvedValue(true);
    const state = rendererState();
    const desktop = {
      lifecycle: { get: vi.fn().mockResolvedValue("ready") },
      ableton: {
        getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
      },
      preferences: {
        get: vi.fn().mockResolvedValue(initialState.preferences),
      },
      agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
      agents: desktopApi({
        getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
        hydrateHistory: vi.fn().mockResolvedValue([]),
        resolvePlan,
      }).agents,
      outputs: {
        list: vi.fn().mockResolvedValue({
          ...initialState.outputs,
          activeSessionId: sessionId,
        }),
      },
      events: {
        list: vi.fn().mockResolvedValue(initialState.events),
        subscribe: vi.fn((listener: (event: DesktopAppEvent) => void) => {
          publish = listener;
          return vi.fn();
        }),
      },
    } as unknown as DesktopApi;
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktop,
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const hideInspector = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide inspector sidebar"]',
    );
    if (hideInspector === null) throw new Error("Inspector toggle not found");
    await act(async () => hideInspector.click());
    expect(
      container.querySelector<HTMLElement>('[aria-label="Inspector workspace"]')
        ?.hidden,
    ).toBe(true);
    await click(container, "Agents");
    expect(container.querySelector("#prompt")).toBeNull();

    await act(async () => {
      publish({
        type: "agent.plan_artifact_changed",
        agentInstanceId: agentId,
        sdkSessionId: "sdk-1",
        artifact: {
          exists: true,
          productionSessionId: sessionId,
          content: "# Plan\n\nBuild an intro.",
          revision: "a".repeat(64),
          updatedAt: "2026-01-01T00:00:00.000Z",
          bytes: 31,
        },
      });
      publish({
        type: "agent.plan_approval_requested",
        agentInstanceId: agentId,
        sdkSessionId: "sdk-1",
        request: {
          requestId: "plan-1",
          summary: "Arrangement plan",
          planContent: "# Plan\n\nBuild an intro.",
          planRevision: "a".repeat(64),
          planUpdatedAt: "2026-01-01T00:00:00.000Z",
          recommendedAction: "interactive",
          actions: ["interactive", "exit_only"],
        },
      });
      await Promise.resolve();
    });
    expect(button(container, "Agents").classList.contains("selected")).toBe(
      true,
    );
    expect(container.querySelector("#prompt")).toBeNull();
    await click(container, "Workspace");
    expect(
      container.querySelector<HTMLElement>('[aria-label="Inspector workspace"]')
        ?.hidden,
    ).toBe(false);
    expect(container.textContent).not.toContain("Arrangement plan");
    expect(container.textContent).toContain("Review plan.md");
    expect(container.textContent).toContain("Build an intro.");
    expect(button(container, "Approve and continue").disabled).toBe(false);
    expect(button(container, "Exit plan mode").disabled).toBe(false);

    const feedback = container.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder^="Describe what should change"]',
    );
    if (feedback === null) throw new Error("Plan feedback field not found");
    await act(async () => {
      feedback.setRangeText(
        "Use fewer tracks",
        0,
        feedback.value.length,
        "end",
      );
      feedback.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    expect(button(container, "Request changes").disabled).toBe(false);
    await click(container, "Request changes");
    expect(resolvePlan).toHaveBeenCalledWith(agentId, {
      requestId: "plan-1",
      approved: false,
      planRevision: "a".repeat(64),
      feedback: "Use fewer tracks",
    });

    await act(async () => {
      publish({
        type: "agent.plan_approval_completed",
        agentInstanceId: agentId,
        sdkSessionId: "sdk-1",
        requestId: "plan-1",
        approved: false,
        feedback: "Use fewer tracks",
      });
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Arrangement plan");
  });

  it("reviews a memory draft in the Inspector, moves its scope, and publishes", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    const resolveArtifactReview = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: "publish_failed",
        error: "Project memory changed since the draft",
      })
      .mockResolvedValue({ outcome: "published" });
    const state = rendererState();
    const desktop = {
      lifecycle: { get: vi.fn().mockResolvedValue("ready") },
      ableton: {
        getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
      },
      preferences: {
        get: vi.fn().mockResolvedValue(initialState.preferences),
      },
      agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
      agents: desktopApi({
        getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
        hydrateHistory: vi.fn().mockResolvedValue([]),
        resolveArtifactReview,
      }).agents,
      outputs: {
        list: vi.fn().mockResolvedValue({
          ...initialState.outputs,
          activeSessionId: sessionId,
        }),
      },
      events: {
        list: vi.fn().mockResolvedValue(initialState.events),
        subscribe: vi.fn((listener: (event: DesktopAppEvent) => void) => {
          publish = listener;
          return vi.fn();
        }),
      },
    } as unknown as DesktopApi;
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktop,
    });
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      publish({
        type: "agent.artifact_review_requested",
        agentInstanceId: agentId,
        sdkSessionId: "sdk-1",
        request: {
          requestId: "review-1",
          draftId: "draft-1",
          kind: "memory",
          summary: "Remember the mix bus chain",
          revision: 1,
          maxTopicsPerScope: 19,
          scopes: [
            {
              scope: "system",
              label: "System",
              meaning: "Every profile",
              available: false,
              unavailableReason: "System memory is read-only",
            },
            {
              scope: "project",
              label: "Project",
              meaning: "This project",
              available: true,
              topicCount: 2,
            },
            {
              scope: "session",
              label: "Session",
              meaning: "This session",
              available: true,
              topicCount: 0,
            },
          ],
          files: [
            {
              id: "memory:mix-bus@session",
              kind: "memory_topic",
              name: "mix-bus",
              change: "added",
              scope: "session",
              movable: true,
              after: "# Mix bus\n\nGlue compressor first.\n",
              currentByScope: {
                project: "# Mix bus\n\nSaturator first.\n",
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    await click(container, "Workspace");
    expect(container.textContent).toContain("Remember the mix bus chain");
    expect(container.textContent).toContain("Review 1 memory change");
    expect(container.textContent).toContain("mix-bus.md");
    expect(container.textContent).toContain("+3 −0");

    const rungs = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '.artifact-scope-bar [role="radio"]',
      ),
    ];
    const rung = (label: string): HTMLButtonElement => {
      const match = rungs.find((candidate) =>
        candidate.textContent?.includes(label),
      );
      if (match === undefined) throw new Error(`Scope '${label}' not found`);
      return match;
    };
    expect(rung("System").disabled).toBe(true);
    expect(rung("System").title).toContain("System memory is read-only");
    expect(rung("Session").getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      rung("Project").click();
      await Promise.resolve();
    });
    expect(rung("Project").getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("modified");
    expect(container.textContent).toContain("+1 −1");
    expect(
      container.querySelector(".artifact-diff-line.del code")?.textContent,
    ).toBe("Saturator first.");

    await click(container, "Approve & publish");
    expect(resolveArtifactReview).toHaveBeenCalledWith(agentId, {
      requestId: "review-1",
      revision: 1,
      decision: "approve",
      targets: [{ fileId: "memory:mix-bus@session", scope: "project" }],
    });
    expect(container.textContent).toContain(
      "Project memory changed since the draft",
    );

    await act(async () => {
      publish({
        type: "agent.artifact_review_completed",
        agentInstanceId: agentId,
        sdkSessionId: "sdk-1",
        requestId: "review-1",
        draftId: "draft-1",
        kind: "memory",
        outcome: "published",
      });
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Remember the mix bus chain");
    expect(container.querySelector("#prompt")).not.toBeNull();
  });

  it("blocks publishing a shadowed skill and sends change requests", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    const resolveArtifactReview = vi
      .fn()
      .mockResolvedValue({ outcome: "changes_requested" });
    const state = rendererState();
    const desktop = {
      lifecycle: { get: vi.fn().mockResolvedValue("ready") },
      ableton: {
        getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
      },
      preferences: {
        get: vi.fn().mockResolvedValue(initialState.preferences),
      },
      agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
      agents: desktopApi({
        getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
        hydrateHistory: vi.fn().mockResolvedValue([]),
        resolveArtifactReview,
      }).agents,
      outputs: {
        list: vi.fn().mockResolvedValue({
          ...initialState.outputs,
          activeSessionId: sessionId,
        }),
      },
      events: {
        list: vi.fn().mockResolvedValue(initialState.events),
        subscribe: vi.fn((listener: (event: DesktopAppEvent) => void) => {
          publish = listener;
          return vi.fn();
        }),
      },
    } as unknown as DesktopApi;
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktop,
    });
    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      publish({
        type: "agent.artifact_review_requested",
        agentInstanceId: agentId,
        sdkSessionId: "sdk-1",
        request: {
          requestId: "review-2",
          draftId: "draft-2",
          kind: "skill",
          summary: "Teach sidechain setup",
          revision: 2,
          maxTopicsPerScope: 19,
          scopes: [
            {
              scope: "profile",
              label: "Profile",
              meaning: "Every project",
              available: true,
            },
            {
              scope: "session",
              label: "Session",
              meaning: "This session",
              available: true,
            },
          ],
          files: [
            {
              id: "skill:sidechain",
              kind: "skill",
              name: "sidechain",
              change: "modified",
              scope: "profile",
              movable: true,
              after:
                "---\nname: sidechain\ndescription: Duck pads\n---\n\nUse a compressor.\n",
              currentByScope: {},
              existingOrigin: "session",
            },
          ],
        },
      });
      await Promise.resolve();
    });
    await click(container, "Workspace");
    expect(container.textContent).toContain("Review skill 'sidechain'");
    expect(container.textContent).toContain("Revision 2");
    expect(container.textContent).toContain("would still win over this one");
    expect(button(container, "Approve & publish").disabled).toBe(true);

    const select = container.querySelector<HTMLSelectElement>(
      'select[aria-label="Scope for sidechain"]',
    );
    if (select === null) throw new Error("Scope select not found");
    await act(async () => {
      select.value = "session";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(button(container, "Approve & publish").disabled).toBe(false);

    await click(container, "Source");
    expect(container.querySelector(".artifact-source")?.textContent).toContain(
      "Use a compressor.",
    );

    const feedback = container.querySelector<HTMLTextAreaElement>(
      'textarea[placeholder^="Describe what the agent should change"]',
    );
    if (feedback === null) throw new Error("Draft feedback field not found");
    await act(async () => {
      feedback.setRangeText("Mention the threshold", 0, 0, "end");
      feedback.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    await click(container, "Request changes");
    expect(resolveArtifactReview).toHaveBeenCalledWith(agentId, {
      requestId: "review-2",
      revision: 2,
      decision: "request_changes",
      feedback: "Mention the threshold",
    });
  });

  it("keeps a stale plan visible after resolution failure and prevents double submission", async () => {
    let publish!: (event: DesktopAppEvent) => void;
    let finishFirst!: (resolved: boolean) => void;
    const firstResolution = new Promise<boolean>((resolve) => {
      finishFirst = resolve;
    });

    const resolvePlan = vi
      .fn()
      .mockImplementationOnce(() => firstResolution)
      .mockResolvedValueOnce(true);
    const state = rendererState();
    const desktop = {
      lifecycle: { get: vi.fn().mockResolvedValue("ready") },
      ableton: {
        getStatus: vi.fn().mockResolvedValue({ state: "disconnected" }),
      },
      preferences: {
        get: vi.fn().mockResolvedValue(initialState.preferences),
      },
      agent: { getSessions: vi.fn().mockResolvedValue(state.sessions) },
      agents: desktopApi({
        getCatalog: vi.fn().mockResolvedValue(state.agentCatalog),
        hydrateHistory: vi.fn().mockResolvedValue([]),
        resolvePlan,
      }).agents,
      outputs: {
        list: vi.fn().mockResolvedValue({
          ...initialState.outputs,
          activeSessionId: sessionId,
        }),
      },
      events: {
        list: vi.fn().mockResolvedValue(initialState.events),
        subscribe: vi.fn((listener: (event: DesktopAppEvent) => void) => {
          publish = listener;
          return vi.fn();
        }),
      },
    } as unknown as DesktopApi;
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktop,
    });

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      publish({
        type: "agent.plan_approval_requested",
        agentInstanceId: agentId,
        sdkSessionId: "sdk-1",
        request: {
          requestId: "plan-stale",
          summary: "Pending plan",
          planContent: "Wait for approval.",
          planRevision: "a".repeat(64),
          planUpdatedAt: "2026-01-01T00:00:00.000Z",
          recommendedAction: "interactive",
          actions: ["interactive"],
        },
      });
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Exit plan mode");
    const approve = button(container, "Approve and continue");
    await act(async () => {
      approve.click();
      approve.click();
      await Promise.resolve();
    });
    expect(resolvePlan).toHaveBeenCalledTimes(1);
    expect(approve.disabled).toBe(true);

    await act(async () => {
      finishFirst(false);
      await firstResolution;
      await Promise.resolve();
    });
    expect(container.textContent).toContain(
      "This plan request is no longer pending.",
    );
    expect(container.textContent).not.toContain("Pending plan");
    expect(container.textContent).toContain("Review plan.md");
    expect(button(container, "Approve and continue").disabled).toBe(false);
    await click(container, "Approve and continue");
    expect(resolvePlan).toHaveBeenCalledTimes(2);
  });

  it("prioritizes structured questions and preserves the ordinary composer draft", async () => {
    const resolveElicitation = vi.fn().mockResolvedValue(true);
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ resolveElicitation }),
    });
    const state = rendererState();
    state.agentWorkspaces[agentId] = {
      messages: [],
      operations: [],
      triggers: [],
      planApproval: {
        requestId: "plan-1",
        summary: "Plan ready",
        planContent: "# Plan",
        planRevision: "a".repeat(64),
        planUpdatedAt: "2026-01-01T00:00:00.000Z",
        recommendedAction: "interactive",
        actions: ["interactive"],
      },
      elicitation: {
        requestId: "question-1",
        message: "Choose the arrangement style.",
        properties: {
          style: {
            type: "string",
            title: "Style",
            enum: ["compact", "extended"],
            allowFreeform: true,
            minLength: 1,
            maxLength: 8_192,
          },
          normalize: {
            type: "boolean",
            title: "Normalize",
          },
        },
        required: ["style", "normalize"],
      },
    };
    const composerRef = createRef<HTMLTextAreaElement>();
    await act(async () => {
      root.render(
        <DesktopComposer
          state={state}
          composerRef={composerRef}
          dispatch={vi.fn()}
          value="preserve this draft"
          error=""
          onValueChange={vi.fn()}
          onErrorChange={vi.fn()}
          planEditorOpen
          onPlanEditorClose={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("Choose the arrangement style.");
    expect(container.textContent).not.toContain("Review plan.md");
    const compact = container.querySelector<HTMLInputElement>(
      'input[type="radio"][value="compact"]',
    );
    if (compact === null) throw new Error("Style option not found");
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Custom answer for Style"]',
      ),
    ).not.toBeNull();
    await act(async () => {
      compact.click();
    });
    await click(container, "Submit response");
    expect(resolveElicitation).toHaveBeenCalledWith(agentId, {
      requestId: "question-1",
      action: "accept",
      content: { style: "compact", normalize: false },
    });

    const completed = desktopReducer(state, {
      type: "event",
      event: {
        type: "agent.elicitation_completed",
        requestId: "question-1",
        action: "accept",
        agentInstanceId: agentId,
        sdkSessionId: "sdk-1",
      },
    });
    completed.agentWorkspaces[agentId] = {
      ...completed.agentWorkspaces[agentId]!,
      planApproval: undefined,
    };
    await act(async () => {
      root.render(
        <DesktopComposer
          state={completed}
          composerRef={composerRef}
          dispatch={vi.fn()}
          value="preserve this draft"
          error=""
          onValueChange={vi.fn()}
          onErrorChange={vi.fn()}
        />,
      );
    });
    expect(container.querySelector<HTMLTextAreaElement>("#prompt")?.value).toBe(
      "preserve this draft",
    );
  });

  it("steers on Enter and queues from the clock without stopping the active agent", async () => {
    const send = vi
      .fn()
      .mockResolvedValue({ accepted: true, messageId: "followup" });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ send }),
    });
    const state = rendererState();
    state.sessions[0]!.activeAgents = [activeAgent({ lifecycle: "busy" })];
    await act(async () =>
      root.render(
        <DesktopComposer
          state={state}
          value="Use the kick"
          composerRef={createRef()}
          dispatch={vi.fn()}
          error=""
          onValueChange={vi.fn()}
          onErrorChange={vi.fn()}
        />,
      ),
    );
    const input = container.querySelector("textarea")!;
    const enter = (shiftKey: boolean) =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey,
          bubbles: true,
          cancelable: true,
        }),
      );
    await act(async () => {
      enter(true);
    });
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      enter(false);
    });
    expect(send).toHaveBeenLastCalledWith(
      agentId,
      "Use the kick",
      [],
      "interactive",
      undefined,
      "immediate",
    );
    const clock = container.querySelector('[aria-label="Queue message"]')!;
    expect(clock.nextElementSibling?.getAttribute("aria-label")).toBe(
      "Stop agent",
    );
    await clickAria(container, "Queue message");
    expect(send).toHaveBeenLastCalledWith(
      agentId,
      "Use the kick",
      [],
      "interactive",
      undefined,
      "enqueue",
    );
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("stages the destination in the composer without sending or editing the definition", async () => {
    const send = vi
      .fn()
      .mockResolvedValue({ accepted: true, messageId: "test-message" });
    const saveDefinition = vi.fn();
    const api = desktopApi({ send, saveDefinition });
    const stageModel = vi.spyOn(api.agents, "stageModel");
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: api,
    });
    const state = rendererState();
    state.sessions[0]!.activeAgents[0]!.sdkSessionId = "sdk-model-switch";
    await act(async () =>
      root.render(
        <DesktopComposer
          state={state}
          value="Which track?"
          composerRef={createRef()}
          dispatch={vi.fn()}
          error=""
          onValueChange={vi.fn()}
          onErrorChange={vi.fn()}
        />,
      ),
    );
    await clickAria(container, "Change chat model: Model A");
    await choose(container, "Model for next message", "model-b");
    expect(container.textContent).toContain("Model B on next send");
    expect(stageModel).toHaveBeenCalledWith(
      agentId,
      "sdk-model-switch",
      "model-b",
    );
    expect(send).not.toHaveBeenCalled();
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(send).toHaveBeenCalledWith(
      agentId,
      "Which track?",
      [],
      "interactive",
      "model-b",
      undefined,
    );
    expect(saveDefinition).not.toHaveBeenCalled();
  });

  it("shows submission waiting and preserves the draft when acceptance fails", async () => {
    let rejectSend!: (error: Error) => void;
    const send = vi.fn(
      () =>
        new Promise<{ accepted: true; messageId: string }>(
          (_resolve, reject) => {
            rejectSend = reject;
          },
        ),
    );
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ send }),
    });
    const onValueChange = vi.fn();
    const onErrorChange = vi.fn();
    await act(async () => {
      root.render(
        <DesktopComposer
          state={rendererState()}
          composerRef={createRef<HTMLTextAreaElement>()}
          dispatch={vi.fn()}
          value="hello"
          error=""
          onValueChange={onValueChange}
          onErrorChange={onErrorChange}
        />,
      );
    });

    await act(async () => {
      const form = container.querySelector("form");
      if (form === null) throw new Error("Composer form not found");
      form.requestSubmit();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Waiting for message acceptance");
    expect(
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="Waiting for message acceptance"]',
      )?.disabled,
    ).toBe(true);
    expect(onValueChange).not.toHaveBeenCalledWith("");

    await act(async () => {
      rejectSend(new Error("message was not sent; retry"));
      await Promise.resolve();
    });
    expect(onErrorChange).toHaveBeenCalledWith("message was not sent; retry");
    expect(onValueChange).not.toHaveBeenCalledWith("");
  });

  it("submits a custom radio answer and resizes the question panel upward", async () => {
    const resolveElicitation = vi.fn().mockResolvedValue(true);
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ resolveElicitation }),
    });
    const state = rendererState();
    state.agentWorkspaces[agentId] = {
      messages: [],
      operations: [],
      triggers: [],
      elicitation: {
        requestId: "question-custom",
        message: "Choose the groove.",
        properties: {
          groove: {
            type: "string",
            title: "Groove",
            enum: ["straight", "swung"],
            allowFreeform: true,
            minLength: 1,
            maxLength: 8_192,
          },
        },
        required: ["groove"],
      },
    };
    await act(async () => {
      root.render(
        <DesktopComposer
          state={state}
          composerRef={createRef<HTMLTextAreaElement>()}
          dispatch={vi.fn()}
          value="ordinary draft"
          error=""
          onValueChange={vi.fn()}
          onErrorChange={vi.fn()}
        />,
      );
    });
    const custom = container.querySelector<HTMLInputElement>(
      'input[aria-label="Custom answer for Groove"]',
    );
    if (custom === null) throw new Error("Custom answer not found");
    await act(async () => {
      custom.setRangeText("Loose pocket", 0, custom.value.length, "end");
      custom.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(container, "Submit response");
    expect(resolveElicitation).toHaveBeenCalledWith(agentId, {
      requestId: "question-custom",
      action: "accept",
      content: { groove: "Loose pocket" },
    });

    const deck = container.querySelector<HTMLElement>(".elicitation-deck");
    const handle = container.querySelector<HTMLElement>(
      ".interaction-resize-handle",
    );
    if (deck === null || handle === null) {
      throw new Error("Resizable question panel not found");
    }
    vi.spyOn(deck, "getBoundingClientRect").mockReturnValue({
      width: 800,
      height: 240,
      top: 460,
      right: 800,
      bottom: 700,
      left: 0,
      x: 0,
      y: 460,
      toJSON: () => ({}),
    });
    await act(async () => {
      const down = pointerEvent("pointerdown", 0, 9);
      Object.defineProperty(down, "clientY", { value: 460 });
      handle.dispatchEvent(down);
      const move = pointerEvent("pointermove", 0, 9);
      Object.defineProperty(move, "clientY", { value: 400 });
      handle.dispatchEvent(move);
      handle.dispatchEvent(pointerEvent("pointerup", 0, 9));
    });
    expect(deck.style.height).toBe("300px");
  });

  it("edits plan Markdown with optimistic revision checks in the composer", async () => {
    const writePlan = vi.fn().mockResolvedValue({
      exists: true,
      productionSessionId: sessionId,
      content: "# Revised plan",
      revision: "b".repeat(64),
      updatedAt: "2026-01-01T00:01:00.000Z",
      bytes: 14,
    });
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi({ writePlan }),
    });
    const state = rendererState();
    state.agentWorkspaces[agentId] = {
      messages: [],
      operations: [],
      triggers: [],
      planArtifact: {
        exists: true,
        productionSessionId: sessionId,
        content: "# Original plan",
        revision: "a".repeat(64),
        updatedAt: "2026-01-01T00:00:00.000Z",
        bytes: 15,
      },
    };
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <DesktopComposer
          state={state}
          composerRef={createRef<HTMLTextAreaElement>()}
          dispatch={vi.fn()}
          value="ordinary draft"
          error=""
          onValueChange={vi.fn()}
          onErrorChange={vi.fn()}
          planEditorOpen
          onPlanEditorClose={onClose}
        />,
      );
    });
    const editor = container.querySelector<HTMLTextAreaElement>(
      "#plan-markdown-editor",
    );
    if (editor === null) throw new Error("Plan editor not found");
    await act(async () => {
      editor.setRangeText("# Revised plan", 0, editor.value.length, "end");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const remotelyUpdatedState: DesktopState = {
      ...state,
      agentWorkspaces: {
        ...state.agentWorkspaces,
        [agentId]: {
          ...state.agentWorkspaces[agentId],
          planArtifact: {
            exists: true,
            productionSessionId: sessionId,
            content: "# Remote plan",
            revision: "b".repeat(64),
            updatedAt: "2026-01-01T00:01:00.000Z",
            bytes: 13,
          },
        },
      },
    };
    await act(async () => {
      root.render(
        <DesktopComposer
          state={remotelyUpdatedState}
          composerRef={createRef<HTMLTextAreaElement>()}
          dispatch={vi.fn()}
          value="ordinary draft"
          error=""
          onValueChange={vi.fn()}
          onErrorChange={vi.fn()}
          planEditorOpen
          onPlanEditorClose={onClose}
        />,
      );
    });
    expect(
      container.querySelector<HTMLTextAreaElement>("#plan-markdown-editor")
        ?.value,
    ).toBe("# Revised plan");
    await click(container, "Save plan.md");
    expect(writePlan).toHaveBeenCalledWith(agentId, {
      content: "# Revised plan",
      expectedRevision: "a".repeat(64),
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("cycles prior user commands with ArrowUp and ArrowDown in the composer", async () => {
    const state = rendererState();
    state.agentWorkspaces[agentId] = {
      messages: [
        {
          id: "u1",
          role: "user",
          content: "/training-program ear-training easy",
          streaming: false,
          timestamp: 1,
        },
        {
          id: "a1",
          role: "assistant",
          content: "Quiz 1",
          streaming: false,
          timestamp: 2,
        },
        {
          id: "u2",
          role: "user",
          content: "/training-program ear-training hard",
          streaming: false,
          timestamp: 3,
        },
      ],
      operations: [],
      triggers: [],
    };
    const composerRef = createRef<HTMLTextAreaElement>();
    let currentValue = "partial draft";
    const render = async () => {
      await act(async () => {
        root.render(
          <Composer
            state={state}
            value={currentValue}
            busy={false}
            composerRef={composerRef}
            onChange={(next) => {
              currentValue = next;
            }}
            onSubmit={vi.fn()}
            dispatch={vi.fn()}
          />,
        );
      });
    };
    await render();
    const textarea = container.querySelector<HTMLTextAreaElement>("#prompt")!;

    // Up recalls newest user command.
    textarea.setSelectionRange(currentValue.length, currentValue.length);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
      );
    });
    await render();
    expect(currentValue).toBe("/training-program ear-training hard");

    // Second Up recalls older command even though previous value is a slash command.
    textarea.setSelectionRange(currentValue.length, currentValue.length);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
      );
    });
    await render();
    expect(currentValue).toBe("/training-program ear-training easy");

    // Down steps forward, then restores the unsent draft.
    textarea.setSelectionRange(currentValue.length, currentValue.length);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    await render();
    expect(currentValue).toBe("/training-program ear-training hard");

    textarea.setSelectionRange(currentValue.length, currentValue.length);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });
    await render();
    expect(currentValue).toBe("partial draft");

    // Multi-line draft on line 2 does not hijack ArrowUp.
    currentValue = "line one\nline two";
    await render();
    textarea.setSelectionRange(currentValue.length, currentValue.length);
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
      );
    });
    await render();
    expect(currentValue).toBe("line one\nline two");
  });

  it("adds Wiring beside Context without replacing it", async () => {
    const state = rendererState();
    state.sessions[0]!.activeAgents = [
      activeAgent({ sdkSessionId: "sdk-current" }),
    ];
    state.snapshot = {
      tracks: [{ id: "track-1", name: "Analog synth" }],
    } as unknown as DesktopLiveSetSnapshot;
    state.events = {
      ...state.events,
      monitors: {
        ...state.events.monitors,
        available: true,
        listeners: [
          {
            listenerId: "listener-1",
            deviceReference: "device-1",
            trackReference: "track-1",
            displayName: "Machine Listening",
            ready: true,
            connected: true,
            armed: true,
            pending: false,
            state: "tracking",
            periodBars: null,
            lastBar: null,
          },
        ],
      },
    };
    const refresh = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("desktop", { monitors: { refresh } });
    await act(async () =>
      root.render(<Inspector state={state} dispatch={vi.fn()} />),
    );
    await clickAria(container, "Context");
    expect(
      container.querySelector('[role="tab"][aria-label="Wiring"]'),
    ).toBeNull();
    await clickAria(container, "Add inspector view");
    await click(container, "Wiring");
    const wiring = container.querySelector('[aria-label="Wiring inspector"]');
    expect(wiring?.textContent).toContain("Analog synth");
    expect(wiring?.textContent).toContain("Established");
    const monitor = state.events.monitors.listeners[0]!;
    monitor.periodBars = 1;
    monitor.patternVersion = 2;
    monitor.history = [
      { kind: "pattern-established", patternVersion: 1, bar: 4, periodBars: 2 },
      { kind: "pattern-changed", patternVersion: 1, bar: 9 },
      {
        kind: "pattern-established",
        patternVersion: 2,
        bar: 10,
        periodBars: 1,
      },
      { kind: "fill", patternVersion: 2, bar: 14 },
    ];
    monitor.pattern = [
      { rhythm: [1, null], pitch: [0.5, 0.7], energy: [0.2, 0.8] },
    ];
    await act(async () =>
      root.render(<Inspector state={{ ...state }} dispatch={vi.fn()} />),
    );
    const fold = container.querySelector<HTMLButtonElement>(".monitor-fold")!;
    expect(fold.textContent).toContain("BPattern · 1 bar");
    expect(fold.textContent).toContain("Fill detected · Bar 14");
    expect(wiring?.querySelector(".monitor-chart")).toBeNull();
    await act(async () => fold.click());
    expect(wiring?.querySelectorAll(".monitor-chart rect")).toHaveLength(1);
    await clickAria(container, "Next visualization");
    expect(wiring?.querySelectorAll(".monitor-chart rect")).toHaveLength(2);
    await clickAria(container, "Next visualization");
    expect(wiring?.textContent).toContain("Energy");
    await clickAria(container, "Next visualization");
    expect(wiring?.textContent).toContain("Rhythm");
    const history = wiring!.querySelector("details")!;
    expect(history.open).toBe(false);
    await act(async () => history.querySelector("summary")!.click());
    expect(history.open).toBe(true);
    expect(history.textContent).toContain("A ended");
    expect(history.textContent).not.toContain("Bar 14");
    monitor.state = "acquiring";
    monitor.history.push({
      kind: "pattern-changed",
      patternVersion: 2,
      bar: 18,
    });
    await act(async () =>
      root.render(<Inspector state={{ ...state }} dispatch={vi.fn()} />),
    );
    expect(fold.textContent).toContain("B ended · Bar 18");
    expect(wiring?.querySelector(".monitor-chart")).toBeNull();
    expect(history.textContent).toContain("Fill on B");
    expect(refresh).toHaveBeenCalledOnce();
    await clickAria(container, "Context");
    expect(
      container.querySelector('[aria-label="Context inspector"]'),
    ).not.toBeNull();
    vi.unstubAllGlobals();
  });

  it("updates the open Wiring clip bank on session events without relabeling prior decisions", async () => {
    let state = rendererState();
    vi.stubGlobal("desktop", {
      monitors: { refresh: vi.fn().mockResolvedValue(undefined) },
    });
    const clip = {
      role: "a",
      expectedClipName: "Sparse",
      sceneIndex: 0,
      expectedClipReference: crypto.randomUUID(),
      description: "Leave space",
    };
    const row = {
      bar: 8,
      snapshotId: "take:8",
      version: 1,
      targetBeat: 40,
      input: "Quiet",
      choice: "a",
      choiceName: "Sparse",
      outcome: "queued",
      elapsedMs: 123,
    };
    const agent: DecisionView = {
      agentId: crypto.randomUUID(),
      version: 1,
      status: "listening",
      granted: true,
      playbackEnabled: true,
      playing: null,
      queued: "a",
      skippedBars: 0,
      decisions: [row],
      configuration: {
        name: "Kit",
        model: "tev1:4b",
        wires: [],
        clips: [clip],
        policy: {
          instructions: "Follow",
          minDwellBars: 1,
          emptyClip: "Drop out",
        },
      },
    };
    const publish = async (
      agents: DecisionView[],
      history: (typeof row)[] = [],
    ) => {
      state = desktopReducer(state, {
        type: "event",
        event: {
          type: "events.changed",
          events: {
            ...state.events,
            activeSessionId: state.activeSessionId,
            decisions: agents.map((agent) => ({
              agentInstanceId: "owner",
              agent,
              history,
            })),
          },
        },
      });
      await act(async () =>
        root.render(<Inspector state={state} dispatch={vi.fn()} />),
      );
    };
    await publish([agent]);
    await clickAria(container, "Context");
    await clickAria(container, "Add inspector view");
    await click(container, "Wiring");
    const tile = container.querySelector(".decision-tile")!;
    expect(tile.querySelector(".chosen")?.textContent).toContain("Sparse");
    expect(tile.textContent).toContain("Empty clip");
    await act(async () => tile.querySelector("summary")!.click());
    const edited = {
      ...agent,
      version: 2,
      queued: null,
      configuration: {
        ...agent.configuration,
        clips: [
          {
            ...clip,
            expectedClipReference: crypto.randomUUID(),
            expectedClipName: "Driving",
          },
        ],
        policy: { instructions: "Follow", minDwellBars: 1 },
      },
    };
    await publish([edited]);
    expect(tile.querySelector("details")?.open).toBe(true);
    expect(tile.querySelector("ul")?.textContent).toContain("Driving");
    expect(tile.textContent).not.toContain("Empty clip");
    expect(tile.querySelector(".chosen")).toBeNull();
    expect(tile.querySelector(".decision-latest")?.textContent).toContain(
      "Queued Sparse",
    );
    await publish([
      {
        ...edited,
        playing: "a",
        decisions: [
          row,
          {
            ...row,
            bar: 10,
            snapshotId: "take:10",
            version: 2,
            choiceName: "Driving",
            outcome: "hold",
          },
        ],
      },
    ]);
    expect(tile.querySelector(".chosen")?.textContent).toContain("Playing");
    expect(tile.querySelector(".decision-latest")?.textContent).toContain(
      "Kept Driving",
    );
    expect(tile.querySelector("details")?.textContent).toContain(
      "Queued Sparse",
    );
    const rows = Array.from({ length: 40 }, (_, i) => ({
      ...row,
      bar: i + 3,
      snapshotId: `take:${i + 3}`,
    }));
    await publish(
      [{ ...edited, decisions: rows.slice(-8) }],
      rows.slice(0, -8),
    );
    const history = tile.querySelector('[aria-label="Kit decision history"]')!;
    expect(history.children).toHaveLength(39);
    expect(history.firstElementChild?.textContent).toContain("Bar 41");
    expect(history.lastElementChild?.textContent).toContain(
      "Bar 3Queued Sparse",
    );
    expect(tile.querySelector(".decision-latest")?.textContent).toContain(
      "Bar 42",
    );
    await publish([]);
    expect(container.querySelector(".decision-tile")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("shows reported context usage only for the matching SDK conversation", async () => {
    let state = rendererState();
    const instance = activeAgent({ sdkSessionId: "sdk-current" });
    state.sessions[0]!.activeAgents = [instance];
    const render = async () => {
      await act(async () =>
        root.render(<Inspector state={state} dispatch={vi.fn()} />),
      );
    };
    const report = (
      sdkSessionId: string,
      currentTokens: number,
      agentInstanceId = agentId,
      reportedInput = false,
    ) => {
      state = desktopReducer(state, {
        type: "event",
        event: {
          type: "agent.context_usage_changed",
          agentInstanceId,
          sdkSessionId,
          usage: {
            currentTokens,
            reportedInput,
            tokenLimit: 4000,
            systemTokens: reportedInput ? 200 : 0,
            ...(reportedInput
              ? { toolDefinitionsTokens: 600, conversationTokens: 200 }
              : {}),
            compactions: 2,
            failedCompactions: 1,
          },
        },
      });
    };
    await render();
    expect(container.textContent).toContain("Waiting for token usage");
    report("sdk-current", 400);
    report("sdk-next", 500);
    report("sdk-current", 900, "00000000-0000-4000-8000-000000000009");
    await render();
    expect(container.textContent).toContain(
      `400 / ${(4000).toLocaleString()} tokens used`,
    );
    expect(
      container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow"),
    ).toBe("400");
    expect(
      container.querySelector<HTMLElement>(
        '[role="meter"] [data-token-kind="unclassified"]',
      )?.style.width,
    ).toBe("10%");
    expect(
      container.querySelector('[role="meter"] [data-token-kind="system"]'),
    ).toBeNull();
    expect(container.querySelector("dl")?.textContent).toContain(
      "System messages0Tool definitionsNot reportedConversationNot reported",
    );
    expect(
      container.querySelector(".context-budget-compactions")?.textContent,
    ).toContain("Compactions2Failed compactions1");
    expect(container.textContent).not.toContain("Latest reported tokens");
    expect(container.textContent).toContain("Estimated usage");
    report("sdk-current", 750, agentId, true);
    await render();
    expect(
      container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow"),
    ).toBe("750");
    expect(container.textContent).toContain("Last request input");
    expect(container.textContent).toContain("Estimated breakdown");
    const segments = container.querySelectorAll<HTMLElement>(
      '[role="meter"] [data-token-kind]',
    );
    expect(
      Array.from(segments, (segment) => [
        segment.dataset.tokenKind,
        segment.style.width,
      ]),
    ).toEqual([
      ["system", "3.75%"],
      ["tools", "11.25%"],
      ["conversation", "3.75%"],
    ]);
    expect(container.querySelector("dl")?.textContent).toContain(
      "System messages200Tool definitions600Conversation200",
    );
    state = desktopReducer(state, {
      type: "event",
      event: {
        type: "agent.instance_changed",
        instance: { ...instance, sdkSessionId: "sdk-next" },
        change: "session-rotated",
      },
    });
    report("sdk-current", 600);
    await render();
    expect(
      container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow"),
    ).toBe("500");
    state = desktopReducer(state, {
      type: "event",
      event: {
        type: "agent.instance_changed",
        instance: { ...instance, sdkSessionId: "sdk-reset" },
        change: "reset",
      },
    });
    await render();
    expect(container.textContent).toContain("Waiting for token usage");
    expect(container.querySelector('[role="meter"]')).toBeNull();
  });

  it("follows a growing turn only while the timeline is scrolled to the end", async () => {
    let scrollHeight = 1_000;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(
      () => scrollHeight,
    );
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
    let state = rendererState();
    const message = (id: string, role: "user" | "assistant", at: number) => {
      state = desktopReducer(state, {
        type: "event",
        event: {
          type: "agent.user_message_submitted",
          messageId: id,
          content: `${role} ${id}`,
          agentInstanceId: agentId,
          agentMode: "interactive",
          origin: "automation",
          timestamp: at,
          traceId: "trace",
          correlationId: "correlation",
          causationId: "causation",
        },
      });
    };
    const render = async () => {
      await act(async () => root.render(<Timeline state={state} />));
    };
    const timeline = () =>
      container.querySelector<HTMLElement>('[aria-label="Recent activity"]')!;
    message("first", "user", 1);
    await render();
    expect(timeline().scrollTop).toBe(1_000);

    scrollHeight = 1_400;
    state = desktopReducer(state, {
      type: "event",
      event: {
        type: "agent.message_delta",
        messageId: "answer",
        content: "Streaming",
        agentInstanceId: agentId,
      },
    });
    await render();
    expect(timeline().scrollTop).toBe(1_400);

    timeline().scrollTop = 300;
    timeline().dispatchEvent(new Event("scroll"));
    scrollHeight = 1_800;
    state = desktopReducer(state, {
      type: "event",
      event: {
        type: "agent.message_delta",
        messageId: "answer",
        content: " more",
        agentInstanceId: agentId,
      },
    });
    await render();
    expect(timeline().scrollTop).toBe(300);

    scrollHeight = 2_000;
    message("second", "user", Date.now() + 1_000);
    await render();
    expect(timeline().scrollTop).toBe(2_000);
  });

  it("switches, closes, and re-adds modular inspector views", async () => {
    const state = rendererState();
    state.agentWorkspaces[agentId] = {
      messages: [],
      operations: [],
      triggers: [],
      planArtifact: {
        exists: true,
        productionSessionId: sessionId,
        content: "# Plan\n\nArrange the chorus.",
        revision: "a".repeat(64),
        updatedAt: "2026-01-01T00:00:00.000Z",
        bytes: 28,
      },
      approval: {
        id: "approval-1",
        title: "Create clips",
        risk: "medium",
        summary: "Create two arrangement clips.",
        changes: ["Create clips"],
        destructive: false,
      },
    };
    await act(async () => {
      root.render(<Inspector state={state} dispatch={vi.fn()} />);
    });
    expect(container.textContent).toContain("Arrange the chorus.");
    const approvalTab = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Approval"]',
    );
    if (approvalTab === null) throw new Error("Approval tab not found");
    await act(async () => approvalTab.click());
    expect(container.textContent).toContain("Create two arrangement clips.");

    const closeApproval = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close Approval tab"]',
    );
    if (closeApproval === null) throw new Error("Approval close not found");
    await act(async () => closeApproval.click());
    expect(container.querySelector('button[aria-label="Approval"]')).toBeNull();
    const add = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add inspector view"]',
    );
    if (add === null) throw new Error("Inspector add button not found");
    await act(async () => add.click());
    await click(container, "Approval");
    expect(
      container.querySelector('button[aria-label="Approval"]'),
    ).not.toBeNull();
  });

  it("drags each sidebar independently and restores the session width after hiding", async () => {
    await act(async () => {
      root.render(<ResizeHarness />);
      await Promise.resolve();
    });
    const workspace = container.querySelector<HTMLElement>(".workspace");
    if (workspace === null) throw new Error("Workspace not found");
    vi.spyOn(workspace, "getBoundingClientRect").mockReturnValue({
      width: 1_200,
      height: 700,
      top: 0,
      right: 1_200,
      bottom: 700,
      left: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const leftHandle = container.querySelector<HTMLElement>(
      ".sidebar-resize-handle-left",
    );
    const rightHandle = container.querySelector<HTMLElement>(
      ".sidebar-resize-handle-right",
    );
    if (leftHandle === null || rightHandle === null) {
      throw new Error("Resize handles not found");
    }

    await act(async () => {
      leftHandle.dispatchEvent(pointerEvent("pointerdown", 250));
      leftHandle.dispatchEvent(pointerEvent("pointermove", 330));
      leftHandle.dispatchEvent(pointerEvent("pointerup", 330));
      await Promise.resolve();
    });
    expect(workspace.style.getPropertyValue("--project-sidebar-width")).toBe(
      "330px",
    );
    expect(workspace.style.getPropertyValue("--inspector-sidebar-width")).toBe(
      "290px",
    );

    await act(async () => {
      rightHandle.dispatchEvent(pointerEvent("pointerdown", 910, 2));
      rightHandle.dispatchEvent(pointerEvent("pointermove", 830, 2));
      rightHandle.dispatchEvent(pointerEvent("pointercancel", 830, 2));
      rightHandle.dispatchEvent(pointerEvent("pointermove", 700, 2));
      await Promise.resolve();
    });
    expect(workspace.style.getPropertyValue("--inspector-sidebar-width")).toBe(
      "370px",
    );

    const hideProject = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide project sidebar"]',
    );
    if (hideProject === null) throw new Error("Project toggle not found");
    await act(async () => hideProject.click());
    expect(container.querySelector(".sidebar-resize-handle-left")).toBeNull();
    const showProject = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show project sidebar"]',
    );
    if (showProject === null)
      throw new Error("Project restore toggle not found");
    await act(async () => showProject.click());
    expect(workspace.style.getPropertyValue("--project-sidebar-width")).toBe(
      "330px",
    );
  });
  it("confirms and closes the active session when switching profiles", async () => {
    const switchProfile = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: desktopApi(
        {},
        {
          status: vi.fn().mockResolvedValue({
            revision: "b".repeat(64),
            activeProfile: "default",
            activeSessionId: sessionId,
            profiles: [
              { name: "default", active: true, reserved: false },
              { name: "ambient", active: false, reserved: false },
            ],
          }),
          switch: switchProfile,
        },
      ),
    });
    const state = rendererState();
    await act(async () => {
      root.render(<AgentHarness state={state} />);
    });

    await choose(container, "Active Profile", "ambient");
    expect(container.textContent).toContain(
      "The active session will be saved and closed",
    );
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "Switch")
        ?.click(),
    );

    expect(switchProfile).toHaveBeenCalledWith("ambient", "b".repeat(64), true);
  });
});
