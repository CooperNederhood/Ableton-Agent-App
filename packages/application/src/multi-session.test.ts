import { randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  memoryFingerprint,
  readSkillDocument,
  type AgentEventListener,
} from "@ableton-agent/agent-config";
import { describe, expect, it, vi } from "vitest";
import type {
  ModelInfo,
  PermissionRequest,
  ResumeSessionConfig,
  SessionConfig,
  SessionEvent,
} from "@github/copilot-sdk";

import { SqliteMcQuizStore } from "@ableton-agent/project-state";
import { InMemoryEventPublisher, type AppEvent } from "@ableton-agent/shared";
import type {
  MidiNotesOperationParams,
  TracksOperationParams,
} from "@ableton-agent/protocol";
import {
  PROTOCOL_VERSION,
  summarizeMetricListeningResult,
  LISTENING_FEATURE_DEFINITIONS,
} from "@ableton-agent/protocol";
import { createSyntheticPartialMetricListeningObservation } from "@ableton-agent/protocol/testing";

import {
  CopilotAgentService,
  isMissingCopilotSessionError,
  MissingCopilotSessionError,
  PLAN_REMINDER,
  PLAN_REMINDER_VERSION,
  type AgentRuntimeEvent,
  type AgentSkillDescriptor,
  type ArtifactAuthoringContext,
  type ArtifactAuthoringPort,
  type AgentSessionConfiguration,
  type CopilotAgentServiceOptions,
} from "./index.js";
import {
  AUTOMATIC_LIVE_EVENT_IDENTITY_GUIDANCE,
  hiddenSubagentResult,
  VERIFIED_TOOL_RESULT_GUIDANCE,
} from "./agent-policy.js";
import type { SignalTurnRequest } from "./signal-delivery.js";
import type { LiveEventTurnRequest } from "./live-event-delivery.js";
import { ListeningFailure } from "./listening-coordinator.js";
import { ArtifactWorkspace } from "./artifact-workspace.js";
import {
  agentSchemaActionVariant,
  analysisPageSchema,
  type ListeningOperationParams,
} from "@ableton-agent/tools";

const disconnected = { state: "disconnected" } as const;
const trackAReference = "00000000-0000-4000-8000-000000000001";
const trackBReference = "00000000-0000-4000-8000-000000000002";
const emptySnapshot = {
  tempo: 120,
  timeSignature: { numerator: 4, denominator: 4 },
  isPlaying: false,
  trackCount: 0,
  tracks: [],
};

function musicalReadFixture(sessionId = "production-metric-reader") {
  const target = {
    kind: "capture" as const,
    sessionId,
    liveSetId: "set",
    contextId: "context",
    coordinate: "transport-beats" as const,
    range: { startBeat: 0, endBeat: 4 },
  };
  return {
    action: "read" as const,
    nextCursor: null,
    analyses: [
      analysisPageSchema.parse({
        source: {
          name: "Measured track",
          nameTruncated: false,
          location: "Arrangement regular track 1",
          capturedAt: "2026-10-25T23:00:00.000Z",
          coordinate: target.coordinate,
          observedRange: target.range,
          requestedRange: target.range,
          freshness: "fresh",
          readTarget: target,
        },
        readTarget: target,
        status: "ready",
        reason: null,
        overviewIncluded: true,
        overview: LISTENING_FEATURE_DEFINITIONS.map((definition) => ({
          type: definition.type,
          units: definition.units,
          basis: definition.grid ? "grid-cells" : "segment-summaries",
          availableSegments: definition.type === "peak-summary/v1" ? 1 : 0,
          totalSegments: 1,
          validValues: definition.type === "peak-summary/v1" ? 2 : 0,
          expectedValues: definition.dimensions,
          minimum: definition.type === "peak-summary/v1" ? 0.5 : null,
          maximum: definition.type === "peak-summary/v1" ? 0.5 : null,
          reason: definition.type === "peak-summary/v1" ? null : "unavailable",
        })),
        timeline: [
          {
            kind: "segment-summary",
            segment: {
              startBeat: 0,
              endBeat: 4,
              kind: "unaligned",
              startSample: 0,
              endSample: 96000,
              sampleRate: 48000,
              alignment: null,
              alignmentReason: "musical-bar-alignment-not-established",
            },
            startBeat: 0,
            endBeat: 4,
            elapsedStartSeconds: 0,
            elapsedEndSeconds: 2,
            fragment: 0,
            complete: true,
            features: [
              {
                type: "peak-summary/v1",
                units: "linear-amplitude",
                normalization: "none",
                dimensions: ["left", "right"],
                status: "ready",
                reason: null,
                values: [0.5, 0.5],
                coveredSamples: 96000,
                expectedSamples: 96000,
              },
            ],
          },
        ],
        overviewExtent: target.range,
        detail: {
          offset: 0,
          returnedItems: 1,
          totalItems: 1,
          truncated: false,
          nextCursor: null,
        },
      }),
    ],
  };
}

function skillDescriptor(name: string): AgentSkillDescriptor {
  return {
    name,
    description: `Description for ${name}`,
    sourcePath: `/repo/skills/${name}/SKILL.md`,
    fingerprint: "a".repeat(64),
  };
}

async function createSkillDescriptor(
  root: string,
  name: string,
  body: string,
): Promise<AgentSkillDescriptor> {
  const directory = join(root, name);
  const sourcePath = join(directory, "SKILL.md");
  await mkdir(directory, { recursive: true });
  await writeFile(
    sourcePath,
    [
      "---",
      `name: ${name}`,
      `description: Description for ${name}`,
      "---",
      "",
      body,
    ].join("\n"),
  );
  const document = await readSkillDocument(sourcePath, name);
  return {
    ...document.metadata,
    sourcePath,
    fingerprint: document.fingerprint,
  };
}

function configuration(
  instanceId: string,
  overrides: Partial<Omit<AgentSessionConfiguration, "instanceId">> = {},
): AgentSessionConfiguration {
  const resolvedOperations =
    overrides.resolvedOperations ??
    (overrides.resolvedTools === undefined
      ? ["session.inspect", "tracks.create"]
      : undefined);
  return {
    instanceId,
    productionSessionId: `production-${instanceId}`,
    definitionName: `${instanceId}-definition`,
    label: `Agent ${instanceId}`,
    description: `Description for ${instanceId}`,
    systemPrompt: `System prompt for ${instanceId}`,
    resolvedTools: ["ableton_session", "ableton_tracks"],
    ...(resolvedOperations === undefined ? {} : { resolvedOperations }),
    editScope: ["session"],
    boundTracks: [],
    skills: [],
    availableSkills: [],
    ...overrides,
  };
}

function baseOptions(
  overrides: Partial<CopilotAgentServiceOptions>,
): CopilotAgentServiceOptions {
  const sessionStateDirectory = join(
    tmpdir(),
    `ableton-agent-test-session-state-${randomUUID()}`,
  );
  return {
    events: new InMemoryEventPublisher(),
    largeOutputDirectory: join(sessionStateDirectory, "tool-output"),
    artifactWorkspaceDirectory: join(sessionStateDirectory, "workspaces"),
    resolvePlanArtifactPaths: (productionSessionId: string) => {
      const sessionDirectory = join(sessionStateDirectory, productionSessionId);
      const artifactsDirectory = join(sessionDirectory, "artifacts");
      return {
        sessionDirectory,
        artifactsDirectory,
        planPath: join(artifactsDirectory, "plan.md"),
      };
    },
    getAbletonStatus: async () => disconnected,
    inspectSession: async () => emptySnapshot,
    signalContext: {
      provider: {
        getPendingContexts: async () => [],
        markDelivered: async () => undefined,
      },
    },
    ...overrides,
  } as unknown as CopilotAgentServiceOptions;
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function userMessage(
  eventId: string,
  content: string,
  timestamp: string,
): SessionEvent {
  return {
    type: "user.message",
    id: eventId,
    parentId: null,
    timestamp,
    data: { content },
  };
}

function assistantMessage(
  eventId: string,
  messageId: string,
  content: string,
  timestamp: string,
): SessionEvent {
  return {
    type: "assistant.message",
    id: eventId,
    parentId: null,
    timestamp,
    data: { messageId, content },
  };
}

function assistantDelta(content: string): SessionEvent {
  return {
    type: "assistant.message_delta",
    id: `delta-${content}`,
    parentId: null,
    timestamp: "2026-08-08T00:00:01.000Z",
    ephemeral: true,
    data: { messageId: `message-${content}`, deltaContent: content },
  };
}

function toolStart(
  toolCallId: string,
  toolName: string,
  args: Extract<
    SessionEvent,
    { type: "tool.execution_start" }
  >["data"]["arguments"] = {},
): SessionEvent {
  return {
    type: "tool.execution_start",
    id: `start-${toolCallId}`,
    parentId: null,
    timestamp: "2026-08-08T00:00:02.000Z",
    data: { toolCallId, toolName, arguments: args },
  };
}

function toolComplete(toolCallId: string): SessionEvent {
  return {
    type: "tool.execution_complete",
    id: `complete-${toolCallId}`,
    parentId: null,
    timestamp: "2026-08-08T00:00:03.000Z",
    data: { toolCallId, success: true },
  };
}

function createFakeSession(
  sessionId: string,
  options: {
    onSend?: (
      prompt: string,
      emit: (event: SessionEvent) => void,
    ) => Promise<{ data: { content: string } } | undefined>;
    history?: readonly SessionEvent[];
    getEvents?: () => Promise<readonly SessionEvent[]>;
    abort?: () => Promise<void>;
    rpc?: {
      ui: {
        handlePendingExitPlanMode: (request: {
          requestId: string;
          response: {
            approved: boolean;
            selectedAction?: "interactive" | "exit_only";
            feedback?: string;
          };
        }) => Promise<{ success: boolean }>;
      };
    };
  } = {},
) {
  const listeners = new Set<(event: SessionEvent) => void>();
  const prompts: string[] = [];
  const messages: Array<{
    prompt: string;
    agentMode?: "interactive" | "plan";
  }> = [];
  const disconnect = vi.fn(async () => undefined);
  const abort = vi.fn(options.abort ?? (async () => undefined));
  let modelId = "model-a";
  const setModel = vi.fn(async (model: string) => {
    modelId = model;
  });
  const emit = (event: SessionEvent): void => {
    for (const listener of listeners) listener(event);
  };
  const send = vi.fn(
    async (message: { prompt: string; agentMode?: "interactive" | "plan" }) => {
      const prompt = message.prompt;
      prompts.push(prompt);
      messages.push(message);
      const response =
        options.onSend === undefined
          ? { data: { content: `reply:${sessionId}:${prompt}` } }
          : await options.onSend(prompt, emit);
      if (response !== undefined) {
        emit(
          assistantMessage(
            `assistant-${messages.length}`,
            `message-${messages.length}`,
            response.data.content,
            new Date().toISOString(),
          ),
        );
      }
      emit({
        type: "session.idle",
        id: `idle-${messages.length}`,
        parentId: null,
        timestamp: new Date().toISOString(),
        ephemeral: true,
        data: { mode: "interactive" },
      });
      return `message-${messages.length}`;
    },
  );
  return {
    sessionId,
    prompts,
    messages,
    emit,
    send,
    abort,
    disconnect,
    on: (receivedListener: (event: SessionEvent) => void) => {
      listeners.add(receivedListener);
      return () => {
        listeners.delete(receivedListener);
      };
    },
    setModel,
    rpc: {
      ...options.rpc,
      model: {
        getCurrent: async (): Promise<{ modelId?: string }> => ({ modelId }),
        list: async () => ({ list: [{ id: "model-a" }] }),
      },
      history: {
        compact: vi.fn(async () => ({ success: true })),
        abortManualCompaction: vi.fn(async () => undefined),
      },
    },
    ...(options.getEvents === undefined && options.history === undefined
      ? {}
      : {
          getEvents: vi.fn(
            options.getEvents ?? (async () => options.history ?? []),
          ),
        }),
  };
}

function modelInfo(id: string, overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    name: `Model ${id}`,
    capabilities: {
      supports: { vision: true, reasoningEffort: true },
      limits: {
        max_prompt_tokens: 32_000,
        max_context_window_tokens: 64_000,
      },
    },
    policy: { state: "enabled", terms: "" },
    supportedReasoningEfforts: ["low", "medium", "high"],
    defaultReasoningEffort: "medium",
    ...overrides,
  };
}

describe("CopilotAgentService managed sessions", () => {
  it("anchors context estimates to main request input without carrying corrections across models", async () => {
    const events = new InMemoryEventPublisher();
    const updates: Extract<
      AppEvent,
      { type: "agent.context_usage_changed" }
    >["usage"][] = [];
    events.subscribe((event) => {
      if (event.type === "agent.context_usage_changed")
        updates.push(event.usage);
    });
    const session = createFakeSession("budget");
    const service = new CopilotAgentService(
      baseOptions({
        events,
        clientFactory: () => ({
          createSession: async () => session,
          resumeSession: async () => session,
          stop: async () => undefined,
        }),
      }),
    );
    const base = {
      parentId: null,
      timestamp: new Date().toISOString(),
      ephemeral: true as const,
    };
    const estimate = (currentTokens: number, tokenLimit = 200000) =>
      session.emit({
        ...base,
        id: `estimate-${currentTokens}`,
        type: "session.usage_info",
        data: {
          currentTokens,
          tokenLimit,
          messagesLength: 4,
          systemTokens: 9819,
          toolDefinitionsTokens: 78872,
        },
      });
    try {
      await service.start();
      await service.createManagedAgent(configuration("budget"));
      estimate(100734);
      session.emit({
        ...base,
        id: "sonnet",
        type: "assistant.usage",
        data: { model: "sonnet", inputTokens: 156479, cacheReadTokens: 142380 },
      });
      expect(updates.at(-1)).toMatchObject({
        currentTokens: 156479,
        reportedInput: true,
        tokenLimit: 200000,
      });
      estimate(103321);
      expect(updates.at(-1)?.currentTokens).toBe(159066);
      expect(updates.at(-1)?.reportedInput).not.toBe(true);
      session.emit({
        ...base,
        id: "child",
        agentId: "child",
        type: "assistant.usage",
        data: { model: "sonnet", inputTokens: 900 },
      });
      session.emit({
        ...base,
        id: "summary",
        type: "assistant.usage",
        data: {
          model: "sonnet",
          interactionType: "conversation-compaction",
          inputTokens: 120,
        },
      });
      expect(updates.at(-1)?.currentTokens).toBe(159066);
      session.emit({
        ...base,
        id: "second",
        type: "assistant.usage",
        data: { model: "sonnet", inputTokens: 159556 },
      });
      estimate(104321);
      expect(updates.at(-1)?.currentTokens).toBe(160556);
      session.emit({
        ...base,
        id: "switch",
        type: "session.model_change",
        data: { newModel: "astra" },
      });
      estimate(76234, 272000);
      expect(updates.at(-1)?.currentTokens).toBe(76234);
      session.emit({
        ...base,
        id: "astra",
        type: "assistant.usage",
        data: {
          model: "astra",
          inputTokens: 63418,
          interactionType: "conversation-agent",
        },
      });
      estimate(76992, 272000);
      expect(updates.at(-1)?.currentTokens).toBe(64176);
    } finally {
      await service.stop();
    }
  });

  it("reports only root context snapshots and counts each completed attempt once", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const service = new CopilotAgentService(
      baseOptions({
        events,
        clientFactory: () => ({
          createSession: async () =>
            createFakeSession("sdk-context", {
              onSend: async (_prompt, emit) => {
                const base = {
                  parentId: null,
                  timestamp: new Date().toISOString(),
                  ephemeral: true as const,
                };
                const data = {
                  currentTokens: 14000,
                  tokenLimit: 64000,
                  messagesLength: 4,
                  conversationTokens: 2000,
                  systemTokens: 0,
                  toolDefinitionsTokens: 12000,
                };
                emit({
                  ...base,
                  id: "usage",
                  type: "session.usage_info",
                  data,
                });
                emit({
                  ...base,
                  id: "child",
                  agentId: "child-agent",
                  type: "session.usage_info",
                  data: { ...data, currentTokens: 1 },
                });
                emit({
                  ...base,
                  id: "start",
                  type: "session.compaction_start",
                  data: { currentTokens: 14000, tokenLimit: 64000 },
                });
                emit({
                  ...base,
                  id: "complete",
                  type: "session.compaction_complete",
                  data: {
                    success: true,
                    compactionAttemptId: "attempt",
                    postCompactionTokens: 42,
                    summaryContent: "private",
                  },
                });
                emit({
                  ...base,
                  id: "duplicate",
                  type: "session.compaction_complete",
                  data: { success: true, compactionAttemptId: "attempt" },
                });
                emit({
                  ...base,
                  id: "failed",
                  type: "session.compaction_complete",
                  data: { success: false },
                });
                emit({
                  ...base,
                  id: "failed",
                  type: "session.compaction_complete",
                  data: { success: false },
                });
                emit({
                  ...base,
                  id: "updated",
                  type: "session.usage_info",
                  data: {
                    currentTokens: 7000,
                    tokenLimit: 64000,
                    messagesLength: 3,
                    systemTokens: -1,
                  },
                });
                return { data: { content: "done" } };
              },
            }),
          resumeSession: async () => {
            throw new Error("unused");
          },
          stop: async () => undefined,
        }),
      }),
    );
    try {
      await service.start();
      await service.createManagedAgent(configuration("context"));
      await service.sendToManagedAgent("context", "Inspect context");
      const shared = {
        type: "agent.context_usage_changed",
        agentInstanceId: "context",
        sdkSessionId: "sdk-context",
      };
      const first = {
        currentTokens: 14000,
        tokenLimit: 64000,
        systemTokens: 0,
        conversationTokens: 2000,
        toolDefinitionsTokens: 12000,
      };
      expect(received.filter(({ type }) => type === shared.type)).toEqual([
        {
          ...shared,
          usage: { ...first, compactions: 0, failedCompactions: 0 },
        },
        {
          ...shared,
          usage: { ...first, compactions: 1, failedCompactions: 0 },
        },
        {
          ...shared,
          usage: { ...first, compactions: 1, failedCompactions: 1 },
        },
        {
          ...shared,
          usage: {
            currentTokens: 7000,
            tokenLimit: 64000,
            compactions: 1,
            failedCompactions: 1,
          },
        },
      ]);
    } finally {
      await service.stop();
    }
  });

  it.each([true, false])(
    "retains attributable SDK latency and compaction diagnostics (success=%s)",
    async (success) => {
      const observed: AgentRuntimeEvent[] = [];
      const service = new CopilotAgentService(
        baseOptions({
          runtimeObserver: { enqueue: (event) => observed.push(event) },
          clientFactory: () => ({
            createSession: vi.fn(async () =>
              createFakeSession("sdk-diagnostics", {
                onSend: async (_prompt, emit) => {
                  const base = {
                    parentId: null,
                    timestamp: new Date().toISOString(),
                    ephemeral: true as const,
                  };
                  emit({
                    ...base,
                    id: "compact-start",
                    type: "session.compaction_start",
                    data: {
                      currentTokens: 120000,
                      tokenLimit: 160000,
                      model: "test-model",
                      trigger: "threshold",
                    },
                  });
                  emit({
                    ...base,
                    id: "compact-end",
                    type: "session.compaction_complete",
                    data: {
                      success,
                      tokensRemoved: 70000,
                      summaryContent: "private-compaction-body",
                      ...(success ? {} : { error: "private-error-body" }),
                    },
                  });
                  emit({
                    ...base,
                    id: "model-usage",
                    type: "assistant.usage",
                    data: {
                      model:
                        "Authorization: Bearer synthetic-diagnostic-secret",
                      duration: 81000,
                      inputTokens: 70000,
                      outputTokens: 80,
                      outputTtftMs: 80000,
                      finishReason: "tool_calls",
                    },
                  });
                  return { data: { content: "done" } };
                },
              }),
            ),
            resumeSession: vi.fn(async () => {
              throw new Error("unused");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      try {
        await service.start();
        await service.createManagedAgent(configuration("diagnostics"));
        await service.sendToManagedAgent(
          "diagnostics",
          "Inspect stored features",
        );
        const diagnostics = observed.filter(
          (e) => e.type === "agent.sdk.diagnostic",
        );
        expect(diagnostics).toHaveLength(3);
        expect(diagnostics.map((e) => e.data.kind)).toEqual([
          "session.compaction_start",
          "session.compaction_complete",
          "assistant.usage",
        ]);
        expect(diagnostics[1]?.data).toMatchObject({
          success,
          tokensRemoved: 70000,
        });
        expect(diagnostics[2]?.data).toMatchObject({
          durationMs: 81000,
          outputTtftMs: 80000,
          inputTokens: 70000,
        });
        expect(
          diagnostics.every(
            (e) =>
              e.agentInstanceId === "diagnostics" &&
              e.sessionId === "sdk-diagnostics" &&
              e.trace?.traceId,
          ),
        ).toBe(true);
        expect(new Set(diagnostics.map((e) => e.trace?.traceId)).size).toBe(1);
        expect(JSON.stringify(diagnostics)).not.toContain("private-");
        expect(JSON.stringify(diagnostics)).not.toContain(
          "synthetic-diagnostic-secret",
        );
      } finally {
        await service.stop();
      }
    },
  );

  it.each([
    { label: "full", operations: undefined, actionCount: 6 },
    { label: "launch-only", operations: ["clips.launch"], actionCount: 1 },
  ])(
    "registers containing-track Session clip guidance with the SDK ($label)",
    async ({ operations, actionCount }) => {
      const configs: SessionConfig[] = [];
      const service = new CopilotAgentService(
        baseOptions({
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return createFakeSession(`session-clips-${configs.length}`);
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("unused");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      try {
        await service.start();
        await service.createManagedAgent(
          configuration("session-clips", {
            resolvedTools: ["ableton_session_clips"],
            ...(operations === undefined
              ? {}
              : { resolvedOperations: operations }),
          }),
        );
        const tool = configs
          .at(-1)
          ?.tools?.find(
            (candidate) => candidate.name === "ableton_session_clips",
          );
        expect(tool).toBeDefined();
        const parameters = tool?.parameters as {
          toJSONSchema(): Record<string, unknown>;
        };
        const wire = JSON.parse(
          JSON.stringify({
            description: tool?.description,
            parameters: parameters.toJSONSchema(),
          }),
        ) as {
          description: string;
          parameters: {
            properties: {
              expectedName?: { description?: string };
              action: { enum?: string[]; const?: string };
            };
            oneOf?: Array<{
              properties: { expectedName: { description?: string } };
            }>;
          };
        };
        expect(wire.description).toContain(
          "expectedName is the containing track's name, never the clip's name",
        );
        const actions = wire.parameters.properties.action.enum ?? [
          wire.parameters.properties.action.const,
        ];
        expect(actions).toHaveLength(actionCount);
        if (operations !== undefined) expect(actions).toEqual(["launch"]);
        const declarations = wire.parameters.oneOf ?? [wire.parameters];
        expect(declarations).toHaveLength(actionCount);
        for (const action of actions) {
          const branch = agentSchemaActionVariant(
            wire.parameters,
            action ?? "",
          ) as { properties: { expectedName?: { description?: string } } };
          expect(branch.properties.expectedName?.description).toContain(
            "containing track",
          );
          expect(branch.properties.expectedName?.description).toContain(
            "not the clip",
          );
        }
      } finally {
        await service.stop();
      }
    },
  );

  it.each(
    [
      { label: "full", operations: undefined, actions: undefined },
      {
        label: "playback",
        operations: ["transport.set_playing"],
        actions: ["set-playing"],
      },
      { label: "inspection", operations: ["transport.get"], actions: ["get"] },
      {
        label: "tempo and loop",
        operations: ["transport.set_tempo", "transport.set_arrangement_loop"],
        actions: ["set-tempo", "set-arrangement-loop"],
      },
      {
        label: "cue deletion",
        operations: ["transport.delete_cue_point"],
        actions: ["delete-cue-point"],
      },
    ].flatMap((testCase) =>
      (testCase.operations === undefined ? [false] : [false, true]).map(
        (capabilityScope) => ({ ...testCase, capabilityScope }),
      ),
    ),
  )(
    "registers truthful $label transport guidance and schemas with the SDK (capabilityScope=$capabilityScope)",
    async ({ operations, actions, capabilityScope }) => {
      const configs: SessionConfig[] = [];
      const service = new CopilotAgentService(
        baseOptions({
          ...(capabilityScope
            ? {
                getAbletonCapabilities: async () => ({
                  selectedProtocolVersion: PROTOCOL_VERSION,
                  liveVersion: "11.3.42",
                  remoteScriptVersion: "0.1.0",
                  liveSetId: "transport-test",
                  liveSetName: "Transport test",
                  saved: false,
                  diagnostics: [],
                  capabilities: Object.fromEntries(
                    (operations ?? []).map((operation) => [operation, true]),
                  ),
                  limits: { maxFrameBytes: 1024 * 1024, maxBatchItems: 64 },
                }),
              }
            : {}),
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return createFakeSession(`transport-${configs.length}`);
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("unused");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      try {
        await service.start();
        await service.createManagedAgent(
          configuration("transport", {
            resolvedTools: ["ableton_transport"],
            ...(operations === undefined || capabilityScope
              ? {}
              : { resolvedOperations: operations }),
          }),
        );
        const transport = configs
          .at(-1)
          ?.tools?.find((tool) => tool.name === "ableton_transport");
        expect(transport).toBeDefined();
        const parameters = transport?.parameters as {
          toJSONSchema(): Record<string, unknown>;
        };
        const wire = JSON.parse(
          JSON.stringify({
            name: transport?.name,
            description: transport?.description,
            parameters: parameters.toJSONSchema(),
          }),
        ) as {
          description: string;
          parameters: {
            type: string;
            properties: { action: { enum?: string[]; const?: string } };
            oneOf?: unknown[];
          };
        };
        expect(wire.parameters.type).toBe("object");
        const registeredActions = wire.parameters.properties.action.enum ?? [
          wire.parameters.properties.action.const,
        ];
        if (actions === undefined) {
          expect(registeredActions).toHaveLength(17);
          expect(wire.parameters.oneOf).toHaveLength(17);
        } else {
          expect(registeredActions).toEqual(expect.arrayContaining(actions));
          expect(registeredActions).toHaveLength(actions.length);
        }
        if (actions === undefined || actions.includes("set-playing")) {
          expect(wire.description).toContain(
            'Stop playback with action: "set-playing", isPlaying: false',
          );
          expect(wire.description).toContain(
            'start playback with action: "set-playing", isPlaying: true',
          );
        } else {
          expect(wire.description).not.toContain("Stop playback");
          expect(wire.description).not.toContain('"set-playing"');
        }
        for (const action of [
          "set-tempo",
          "set-arrangement-loop",
          "delete-cue-point",
        ]) {
          expect(wire.description.includes(`"${action}"`)).toBe(
            actions === undefined || actions.includes(action),
          );
        }
        expect(wire.description).toContain(
          "Recording controls are intentionally excluded",
        );
      } finally {
        await service.stop();
      }
    },
  );

  it("uses plan.md as the approval source and rejects stale approvals", async () => {
    const sessionStateDirectory = await mkdtemp(
      join(tmpdir(), "ableton-plan-session-"),
    );
    const configs: SessionConfig[] = [];
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const service = new CopilotAgentService(
      baseOptions({
        events,
        resolvePlanArtifactPaths: (productionSessionId: string) => {
          const sessionDirectory = join(
            sessionStateDirectory,
            productionSessionId,
          );
          const artifactsDirectory = join(sessionDirectory, "artifacts");
          return {
            sessionDirectory,
            artifactsDirectory,
            planPath: join(artifactsDirectory, "plan.md"),
          };
        },
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    try {
      await service.start();
      await service.createManagedAgent(
        configuration("planner", {
          productionSessionId: "production-session",
        }),
      );
      const config = configs[1];
      if (config?.onExitPlanModeRequest === undefined) {
        throw new Error("Expected exit-plan handler");
      }

      await expect(
        config.onExitPlanModeRequest(
          {
            summary: "Ready for review",
            planContent: "# Ignored SDK payload",
            actions: ["interactive"],
            recommendedAction: "interactive",
          },
          { sessionId: "session-2" },
        ),
      ).resolves.toMatchObject({ approved: false });

      const first = await service.writeManagedAgentPlan("planner", {
        content: "# Canonical plan\n\n1. Inspect the Live Set.\n",
      });
      if (!first.exists) throw new Error("Expected plan artifact");
      const approval = config.onExitPlanModeRequest(
        {
          summary: "Ready for review",
          planContent: "# Ignored SDK payload",
          actions: ["interactive"],
          recommendedAction: "interactive",
        },
        { sessionId: "session-2" },
      );
      await vi.waitFor(() =>
        expect(
          received.some(
            (event) => event.type === "agent.plan_approval_requested",
          ),
        ).toBe(true),
      );
      const requested = [...received]
        .reverse()
        .find((event) => event.type === "agent.plan_approval_requested");
      expect(requested).toMatchObject({
        type: "agent.plan_approval_requested",
        agentInstanceId: "planner",
        request: {
          planContent: first.content,
          planRevision: first.revision,
        },
      });
      if (requested?.type !== "agent.plan_approval_requested") {
        throw new Error("Expected plan approval request");
      }

      const updated = await service.writeManagedAgentPlan("planner", {
        content: "# Revised plan\n\n1. Inspect.\n2. Verify.\n",
        expectedRevision: first.revision,
      });
      if (!updated.exists) throw new Error("Expected revised plan artifact");
      await expect(
        service.resolveManagedAgentPlan("planner", {
          requestId: requested.request.requestId,
          approved: true,
          planRevision: first.revision,
          selectedAction: "interactive",
        }),
      ).rejects.toThrow("changed while it was being reviewed");
      await expect(
        service.resolveManagedAgentPlan("planner", {
          requestId: requested.request.requestId,
          approved: true,
          planRevision: updated.revision,
          selectedAction: "interactive",
        }),
      ).resolves.toBe(true);
      await expect(approval).resolves.toMatchObject({
        approved: true,
        selectedAction: "interactive",
      });
    } finally {
      await service.stop();
      await rm(sessionStateDirectory, { recursive: true, force: true });
    }
  });

  it("publishes and resolves structured elicitation requests", async () => {
    const configs: SessionConfig[] = [];
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const service = new CopilotAgentService(
      baseOptions({
        events,
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(
      configuration("planner", {
        resolvedTools: ["task", "skill", "bash"],
        skills: [],
      }),
    );
    const handler = configs[1]?.onElicitationRequest;
    if (handler === undefined) throw new Error("Expected elicitation handler");
    const legacyHandler = configs[1]?.onUserInputRequest;
    if (legacyHandler === undefined) {
      throw new Error("Expected user-input compatibility handler");
    }
    expect(configs[1]?.availableTools).toContain("builtin:task");
    expect(configs[1]?.availableTools).toContain("builtin:bash");
    expect(configs[1]?.availableTools).toContain("builtin:ask_user");
    expect(configs[1]?.availableTools).not.toContain("builtin:skill");
    expect(configs[1]?.availableTools).not.toContain("custom:skill");
    expect(configs[1]?.toolSearch).toEqual({ enabled: false });

    const result = handler({
      sessionId: "session-2",
      mode: "form",
      message: "Choose the arrangement length.",
      requestedSchema: {
        type: "object",
        properties: {
          bars: {
            type: "integer",
            title: "Bars",
            minimum: 8,
            maximum: 128,
          },
          style: {
            type: "string",
            title: "Style",
            enum: ["compact", "extended"],
          },
        },
        required: ["bars", "style"],
      },
    });
    await flushMicrotasks();
    const requested = [...received]
      .reverse()
      .find((event) => event.type === "agent.elicitation_requested");
    expect(requested).toMatchObject({
      type: "agent.elicitation_requested",
      agentInstanceId: "planner",
      request: {
        message: "Choose the arrangement length.",
        required: ["bars", "style"],
      },
    });
    if (requested?.type !== "agent.elicitation_requested") {
      throw new Error("Expected elicitation request");
    }
    await expect(
      service.resolveManagedAgentElicitation("planner", {
        requestId: requested.request.requestId,
        action: "accept",
        content: { bars: 32, style: "custom" },
      }),
    ).rejects.toThrow("Elicitation field 'style' has an invalid choice");
    await expect(
      service.resolveManagedAgentElicitation("planner", {
        requestId: requested.request.requestId,
        action: "accept",
        content: { bars: 32, style: "compact" },
      }),
    ).resolves.toBe(true);
    await expect(result).resolves.toEqual({
      action: "accept",
      content: { bars: 32, style: "compact" },
    });
    expect(received.at(-1)).toMatchObject({
      type: "agent.elicitation_completed",
      action: "accept",
    });

    const legacyResult = legacyHandler(
      {
        question: "Choose the bass style.",
        choices: ["Minimal", "Syncopated", "Melodic"],
        allowFreeform: false,
      },
      { sessionId: "session-2" },
    );
    await flushMicrotasks();
    const legacyRequested = [...received]
      .reverse()
      .find((event) => event.type === "agent.elicitation_requested");
    expect(legacyRequested).toMatchObject({
      type: "agent.elicitation_requested",
      request: {
        message: "Choose the bass style.",
        properties: {
          answer: {
            type: "string",
            enum: ["Minimal", "Syncopated", "Melodic"],
            allowFreeform: true,
            minLength: 1,
            maxLength: 8_192,
          },
        },
        required: ["answer"],
      },
    });
    if (legacyRequested?.type !== "agent.elicitation_requested") {
      throw new Error("Expected compatibility elicitation request");
    }
    await expect(
      service.resolveManagedAgentElicitation("planner", {
        requestId: legacyRequested.request.requestId,
        action: "accept",
        content: { answer: "Syncopated" },
      }),
    ).resolves.toBe(true);
    await expect(legacyResult).resolves.toEqual({
      answer: "Syncopated",
      wasFreeform: false,
    });

    const freeformResult = legacyHandler(
      {
        question: "Choose another bass style.",
        choices: ["Minimal", "Syncopated", "Melodic"],
        allowFreeform: false,
      },
      { sessionId: "session-2" },
    );
    await flushMicrotasks();
    const freeformRequested = [...received]
      .reverse()
      .find((event) => event.type === "agent.elicitation_requested");
    if (freeformRequested?.type !== "agent.elicitation_requested") {
      throw new Error("Expected freeform compatibility request");
    }
    await expect(
      service.resolveManagedAgentElicitation("planner", {
        requestId: freeformRequested.request.requestId,
        action: "accept",
        content: { answer: "Sparse with octave jumps" },
      }),
    ).resolves.toBe(true);
    await expect(freeformResult).resolves.toEqual({
      answer: "Sparse with octave jumps",
      wasFreeform: true,
    });
    await service.stop();
  });

  it("pauses the active-work timeout until every human gate settles", async () => {
    vi.useFakeTimers();
    const sessionStateDirectory = await mkdtemp(
      join(tmpdir(), "ableton-human-gate-timeout-"),
    );
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const toolApproval = deferred<boolean>();
    let config: SessionConfig | undefined;
    events.subscribe((event) => received.push(event));
    const managedSession = createFakeSession("managed-session", {
      onSend: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        if (
          config?.onElicitationRequest === undefined ||
          config.onExitPlanModeRequest === undefined ||
          config.onPermissionRequest === undefined
        ) {
          throw new Error("Expected human-interaction handlers");
        }
        const [question, plan, permission] = await Promise.all([
          config.onElicitationRequest({
            sessionId: "managed-session",
            mode: "form",
            message: "Choose a direction.",
            requestedSchema: {
              type: "object",
              properties: {
                direction: {
                  type: "string",
                  enum: ["A", "B"],
                },
              },
              required: ["direction"],
            },
          }),
          config.onExitPlanModeRequest(
            {
              summary: "Ready",
              planContent: "Ignored",
              actions: ["interactive"],
              recommendedAction: "interactive",
            },
            { sessionId: "managed-session" },
          ),
          config.onPermissionRequest(
            {
              kind: "custom-tool",
              toolName: "ableton_tracks",
              toolDescription: "Create a track",
              args: { action: "create", kind: "midi" },
            },
            { sessionId: "managed-session" },
          ),
        ]);
        return {
          data: {
            content: `${question.action}:${plan.approved}:${permission.kind}`,
          },
        };
      },
    });
    const createSession = vi
      .fn()
      .mockResolvedValueOnce(createFakeSession("default-session"))
      .mockImplementationOnce(async (receivedConfig: SessionConfig) => {
        config = receivedConfig;
        return managedSession;
      });
    const service = new CopilotAgentService(
      baseOptions({
        events,
        resolvePlanArtifactPaths: (productionSessionId: string) => {
          const sessionDirectory = join(
            sessionStateDirectory,
            productionSessionId,
          );
          const artifactsDirectory = join(sessionDirectory, "artifacts");
          return {
            sessionDirectory,
            artifactsDirectory,
            planPath: join(artifactsDirectory, "plan.md"),
          };
        },
        turnTimeoutMs: 50,
        requestToolApproval: async () => await toolApproval.promise,
        runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    try {
      await service.start();
      await service.createManagedAgent(configuration("planner"));
      await service.writeManagedAgentPlan("planner", {
        content: "# Plan\n\nReview the arrangement.",
      });
      const turn = service.sendToManagedAgent("planner", "Prepare the plan");
      await vi.advanceTimersByTimeAsync(20);
      await vi.waitFor(() =>
        expect(
          received.some(
            (event) => event.type === "agent.plan_approval_requested",
          ),
        ).toBe(true),
      );
      await vi.advanceTimersByTimeAsync(1_000);

      expect(
        runtimeEvents.some((event) => event.type === "agent.turn.timeout"),
      ).toBe(false);
      const question = received.find(
        (event) => event.type === "agent.elicitation_requested",
      );
      const plan = received.find(
        (event) => event.type === "agent.plan_approval_requested",
      );
      if (question?.type !== "agent.elicitation_requested") {
        throw new Error("Expected elicitation request");
      }
      if (plan?.type !== "agent.plan_approval_requested") {
        throw new Error("Expected plan request");
      }

      await service.resolveManagedAgentElicitation("planner", {
        requestId: question.request.requestId,
        action: "accept",
        content: { direction: "A" },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(
        runtimeEvents.some((event) => event.type === "agent.turn.timeout"),
      ).toBe(false);

      toolApproval.resolve(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(
        runtimeEvents.some((event) => event.type === "agent.turn.timeout"),
      ).toBe(false);

      await service.resolveManagedAgentPlan("planner", {
        requestId: plan.request.requestId,
        approved: true,
        planRevision: plan.request.planRevision,
        selectedAction: "interactive",
      });
      await expect(turn).resolves.toBe("accept:true:approve-once");

      const pauseEvents = runtimeEvents.filter(
        (event) => event.type === "agent.turn.timeout.paused",
      );
      const resumeEvents = runtimeEvents.filter(
        (event) => event.type === "agent.turn.timeout.resumed",
      );
      expect(pauseEvents.map((event) => event.data.reason).sort()).toEqual([
        "elicitation",
        "plan_approval",
        "tool_approval",
      ]);
      expect(
        pauseEvents.map((event) => event.data.pendingHumanGateCount).sort(),
      ).toEqual([1, 2, 3]);
      expect(
        resumeEvents.map((event) => event.data.pendingHumanGateCount).sort(),
      ).toEqual([0, 1, 2]);
      expect(resumeEvents.at(-1)?.data).toMatchObject({
        pendingHumanGateCount: 0,
        timerResumed: true,
        remainingMs: 30,
      });
      expect(
        runtimeEvents.some((event) => event.type === "agent.turn.completed"),
      ).toBe(true);
    } finally {
      await service.stop();
      await rm(sessionStateDirectory, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it("validates resumed adapters and narrowly classifies missing SDK sessions", async () => {
    const defaultSession = createFakeSession("default");
    const missing = createFakeSession("missing", {
      getEvents: async () => {
        throw new Error(
          "Request session.getMessages failed with message: Session not found for sessionId: missing",
        );
      },
    });

    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession: vi.fn(async () => defaultSession),
          resumeSession: vi.fn(async () => missing),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();

    const error = await service
      .resumeManagedAgent(configuration("managed"), "missing")
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(MissingCopilotSessionError);
    expect(isMissingCopilotSessionError(error)).toBe(true);
    expect(missing.disconnect).toHaveBeenCalledOnce();
    expect(
      isMissingCopilotSessionError(
        new Error("Request timed out while finding a session"),
      ),
    ).toBe(false);
    expect(
      isMissingCopilotSessionError(
        new Error("Session not found for sessionId: missing"),
      ),
    ).toBe(false);
    await service.stop();
  });

  it("validates a real resumed adapter before committing it", async () => {
    const defaultSession = createFakeSession("default");
    const resumed = createFakeSession("resumed", { history: [] });
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession: vi.fn(async () => defaultSession),
          resumeSession: vi.fn(async () => resumed),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.resumeManagedAgent(configuration("managed"), "resumed");
    expect(resumed.getEvents).toHaveBeenCalledOnce();
    expect(service.getManagedAgentSessionId("managed")).toBe("resumed");
    await service.stop();
  });

  it("keeps the prior managed session usable when validation or SDK creation fails", async () => {
    const history = [
      userMessage("old-user", "Original prompt", "2026-08-08T00:00:00.000Z"),
    ];
    const defaultSession = createFakeSession("default-session");
    const oldSession = createFakeSession("old-sdk", { history });
    let rejectCreate = false;
    const createSession = vi.fn(async () => {
      if (rejectCreate) throw new Error("create failed");
      return createSession.mock.calls.length === 1
        ? defaultSession
        : oldSession;
    });
    const resumeSession = vi.fn(async () => {
      throw new Error("resume not expected");
    });
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession,
          resumeSession,
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(configuration("managed"));

    await expect(
      service.reconfigureManagedAgent(
        configuration("managed", {
          skills: ["missing-skill"],
          availableSkills: [],
        }),
      ),
    ).rejects.toThrow("missing-skill");
    expect(resumeSession).not.toHaveBeenCalled();

    rejectCreate = true;
    await expect(
      service.createManagedAgent(
        configuration("managed", { definitionName: "replacement" }),
      ),
    ).rejects.toThrow("create failed");

    expect(service.getManagedAgentSessionId("managed")).toBe("old-sdk");
    await expect(
      service.getManagedAgentHistory("managed"),
    ).resolves.toMatchObject([
      {
        content: "Original prompt",
        agentInstanceId: "managed",
        sdkSessionId: "old-sdk",
      },
    ]);
    await expect(
      service.sendToManagedAgent("managed", "after failures"),
    ).resolves.toBe("reply:old-sdk:after failures");
    expect(oldSession.disconnect).not.toHaveBeenCalled();
    await service.stop();
  });

  it("keeps prior mapping, history, attribution, and prompts when SDK resume fails", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const defaultSession = createFakeSession("default-session");
    const oldSession = createFakeSession("old-sdk", {
      history: [
        assistantMessage(
          "old-assistant",
          "old-message",
          "Original answer",
          "2026-08-08T00:00:00.000Z",
        ),
      ],
    });
    const createSession = vi.fn(async () =>
      createSession.mock.calls.length === 1 ? defaultSession : oldSession,
    );
    const service = new CopilotAgentService(
      baseOptions({
        events,
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("resume failed");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(configuration("managed"));
    await expect(
      service.reconfigureManagedAgent(
        configuration("managed", { definitionName: "replacement" }),
      ),
    ).rejects.toThrow("resume failed");

    oldSession.emit(assistantDelta("still-old"));
    expect(received).toContainEqual({
      type: "agent.message_delta",
      content: "still-old",
      agentInstanceId: "managed",
      sdkSessionId: "old-sdk",
    });
    await expect(
      service.getManagedAgentHistory("managed"),
    ).resolves.toMatchObject([
      {
        content: "Original answer",
        agentInstanceId: "managed",
        sdkSessionId: "old-sdk",
      },
    ]);
    await expect(
      service.sendToManagedAgent("managed", "after resume failure"),
    ).resolves.toBe("reply:old-sdk:after resume failure");
    expect(oldSession.disconnect).not.toHaveBeenCalled();
    await service.stop();
  });

  it("cleans up a replacement whose event hookup fails and restores the old agent", async () => {
    const defaultSession = createFakeSession("default-session");
    const oldSession = createFakeSession("old-sdk");
    const replacement = {
      ...createFakeSession("old-sdk"),
      on: vi.fn(() => {
        throw new Error("event hookup failed");
      }),
    };
    const createSession = vi.fn(async () =>
      createSession.mock.calls.length === 1 ? defaultSession : oldSession,
    );
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => replacement),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(configuration("managed"));
    await expect(
      service.reconfigureManagedAgent(
        configuration("managed", { definitionName: "replacement" }),
      ),
    ).rejects.toThrow("event hookup failed");

    expect(replacement.disconnect).toHaveBeenCalledOnce();
    expect(oldSession.disconnect).not.toHaveBeenCalled();
    expect(service.getManagedAgentSessionId("managed")).toBe("old-sdk");
    await expect(
      service.sendToManagedAgent("managed", "after hookup failure"),
    ).resolves.toBe("reply:old-sdk:after hookup failure");
    await service.stop();
  });

  it("serializes concurrent reconfigurations and leaves only the final replacement owning the instance", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const defaultSession = createFakeSession("default-session");
    const originalSession = createFakeSession("managed-sdk");
    const firstReplacement = createFakeSession("managed-sdk");
    const hold = deferred<void>();
    const secondReplacement = createFakeSession("managed-sdk", {
      history: [
        assistantMessage(
          "final-history",
          "final-message",
          "Final history",
          "2026-08-08T00:00:00.000Z",
        ),
      ],
      onSend: async (prompt) => {
        if (prompt === "hold") await hold.promise;
        return { data: { content: `final:${prompt}` } };
      },
      abort: async () => hold.resolve(),
    });
    const firstResume = deferred<void>();
    const secondResume = deferred<void>();
    const resumeConfigs: ResumeSessionConfig[] = [];
    const createSession = vi.fn(async () =>
      createSession.mock.calls.length === 1 ? defaultSession : originalSession,
    );
    const resumeSession = vi.fn(
      async (_sessionId: string, config: ResumeSessionConfig) => {
        resumeConfigs.push(config);
        const call = resumeSession.mock.calls.length;
        if (call === 1) {
          await firstResume.promise;
          return firstReplacement;
        }
        await secondResume.promise;
        return secondReplacement;
      },
    );
    const service = new CopilotAgentService(
      baseOptions({
        events,
        clientFactory: () => ({
          createSession,
          resumeSession,
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(configuration("managed"));
    const first = service.reconfigureManagedAgent(
      configuration("managed", {
        definitionName: "first",
        systemPrompt: "First prompt",
      }),
    );
    const second = service.reconfigureManagedAgent(
      configuration("managed", {
        definitionName: "second",
        systemPrompt: "Second prompt",
      }),
    );

    await flushMicrotasks();
    expect(resumeSession).toHaveBeenCalledOnce();
    firstResume.resolve();
    await flushMicrotasks();
    expect(resumeSession).toHaveBeenCalledTimes(2);
    expect(originalSession.disconnect).toHaveBeenCalledOnce();
    secondResume.resolve();
    await Promise.all([first, second]);

    expect(resumeConfigs.map(({ agent }) => agent)).toEqual([
      "first",
      "second",
    ]);
    expect(firstReplacement.disconnect).toHaveBeenCalledOnce();
    expect(secondReplacement.disconnect).not.toHaveBeenCalled();
    expect(service.getManagedAgentSessionId("managed")).toBe("managed-sdk");

    received.length = 0;
    firstReplacement.emit(assistantDelta("stale"));
    secondReplacement.emit(assistantDelta("current"));
    expect(received).toEqual([
      {
        type: "agent.message_delta",
        content: "current",
        agentInstanceId: "managed",
        sdkSessionId: "managed-sdk",
      },
    ]);

    const automatic = {
      deliveryId: "final-delivery",
      context: {
        assignmentId: "final-assignment",
        producerId: "producer",
        consumer: { kind: "agent-instance", id: "managed" },
        deliveryMode: "automatic-analysis",
        sequence: 1,
        capturedAt: 1_750_000_000_000,
        sourceIdentity: "Producer",
        content: "Final signal",
      },
      usageInstruction: "Analyze it.",
    } satisfies SignalTurnRequest;
    await expect(service.enqueueSignalTurn(automatic)).resolves.toContain(
      "final:[Internal signal event",
    );
    expect(firstReplacement.prompts).toHaveLength(0);
    expect(secondReplacement.prompts.at(-1)).toContain("Internal signal event");

    await expect(
      service.sendToManagedAgent("managed", "after race"),
    ).resolves.toBe("final:after race");
    await expect(service.getManagedAgentHistory("managed")).resolves.toEqual([
      {
        role: "assistant",
        content: "Final history",
        timestamp: "2026-08-08T00:00:00.000Z",
        eventId: "final-history",
        messageId: "final-message",
        agentInstanceId: "managed",
        sdkSessionId: "managed-sdk",
      },
    ]);
    const pending = service.sendToManagedAgent("managed", "hold");
    await flushMicrotasks();
    await expect(service.cancelManagedAgent("managed")).resolves.toBe(true);
    await expect(pending).resolves.toBe("final:hold");
    await service.stop();
  });

  it("admits steering and queued messages on the same session before the user turn finishes", async () => {
    const session = createFakeSession("mix-session");
    const admitted = deferred<string>();
    session.send
      .mockReturnValueOnce(admitted.promise)
      .mockResolvedValueOnce("steer-id")
      .mockResolvedValueOnce("queue-id");
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession: vi
            .fn()
            .mockResolvedValueOnce(createFakeSession("default"))
            .mockResolvedValueOnce(session),
          resumeSession: vi.fn(),
          stop: vi.fn(),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("mix"));
    const turn = service.sendToManagedAgent("mix", "Listen", "interactive");
    try {
      const steer = service.deliverManagedAgentMessage(
        "mix",
        "Only the kick",
        "immediate",
      );
      await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(1));
      admitted.resolve("first-id");
      await steer;
      await service.deliverManagedAgentMessage(
        "mix",
        "Check the bass next",
        "enqueue",
      );
      expect(session.send.mock.calls.map(([options]) => options)).toEqual([
        { prompt: "Listen", agentMode: "interactive" },
        {
          prompt: "Only the kick",
          agentMode: "interactive",
          mode: "immediate",
        },
        {
          prompt: "Check the bass next",
          agentMode: "interactive",
          mode: "enqueue",
        },
      ]);
      expect(session.abort).not.toHaveBeenCalled();
    } finally {
      session.emit(
        assistantMessage(
          "final",
          "reply",
          "Finished",
          new Date().toISOString(),
        ),
      );
      session.emit({
        type: "session.idle",
        id: "idle",
        parentId: null,
        timestamp: new Date().toISOString(),
        ephemeral: true,
        data: { mode: "interactive" },
      });
      await turn;
      await service.stop();
    }
  });

  it("orders deactivation after an in-progress reconfiguration", async () => {
    const defaultSession = createFakeSession("default-session");
    const originalSession = createFakeSession("managed-sdk");
    const replacement = createFakeSession("managed-sdk");
    const resume = deferred<void>();
    const createSession = vi.fn(async () =>
      createSession.mock.calls.length === 1 ? defaultSession : originalSession,
    );
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            await resume.promise;
            return replacement;
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(configuration("managed"));
    const reconfigure = service.reconfigureManagedAgent(
      configuration("managed", { definitionName: "replacement" }),
    );
    const deactivate = service.deactivateManagedAgent("managed");
    await flushMicrotasks();
    expect(originalSession.disconnect).not.toHaveBeenCalled();

    resume.resolve();
    await Promise.all([reconfigure, deactivate]);
    expect(originalSession.disconnect).toHaveBeenCalledOnce();
    expect(replacement.disconnect).toHaveBeenCalledOnce();
    expect(service.getManagedAgentSessionId("managed")).toBeUndefined();
    expect(() =>
      service.sendToManagedAgent("managed", "after deactivate"),
    ).toThrow("not active");
    await service.stop();
  });

  it("enforces each managed agent's edit scope at the SDK tool execution boundary", async () => {
    let projectId = "project-1";
    let snapshot = {
      ...emptySnapshot,
      trackCount: 2,
      tracks: [
        {
          index: 0,
          reference: trackAReference,
          name: "Track A",
          kind: "midi" as const,
          color: null,
          isMuted: false,
          isSoloed: false,
          isArmed: false,
          volume: 0.8,
          pan: 0,
        },
        {
          index: 1,
          reference: trackBReference,
          name: "Track B",
          kind: "midi" as const,
          color: null,
          isMuted: false,
          isSoloed: false,
          isArmed: false,
          volume: 0.8,
          pan: 0,
        },
      ],
    };
    const renameTrack = vi.fn(
      async (params: {
        expectedReference: string;
        index: number;
        expectedName: string;
        name: string;
      }) => ({
        reference: params.expectedReference,
        index: params.index,
        beforeName: params.expectedName,
        afterName: params.name,
        verified: true as const,
      }),
    );
    const createTrack = vi.fn(async () => {
      throw new Error("global mutation should not reach Ableton");
    });
    const configs: SessionConfig[] = [];
    const requestToolApproval = vi.fn(async () => true);
    const createSession = vi.fn(async (config: SessionConfig) => {
      configs.push(config);
      return createFakeSession(`session-${configs.length}`);
    });
    const service = new CopilotAgentService(
      baseOptions({
        getAbletonStatus: async () =>
          ({
            state: "connected",
            liveSetId: projectId,
            liveSetName: "Test Set",
            saved: true,
          }) as never,
        inspectSession: async () => snapshot,
        renameTrack,
        createTrack,
        requestToolApproval,
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(
      configuration("track-a", {
        resolvedTools: ["ableton_session", "ableton_tracks"],
        resolvedOperations: [
          "session.inspect",
          "tracks.rename",
          "tracks.create",
        ],
        editScope: [{ track: { name: "Track A", occurrence: 0 } }],
        boundTracks: [
          {
            selector: { track: { name: "Track A", occurrence: 0 } },
            projectId: "project-1",
            trackReference: trackAReference,
            trackIndex: 0,
            expectedName: "Track A",
          },
        ],
      }),
    );
    const scopedTools = configs[1]?.tools ?? [];
    const inspect = scopedTools.find(({ name }) => name === "ableton_session")!;
    const rename = scopedTools.find(({ name }) => name === "ableton_tracks")!;
    const create = scopedTools.find(({ name }) => name === "ableton_tracks")!;
    const invocation = {
      sessionId: "session-2",
      toolCallId: "tool-1",
      toolName: "",
      arguments: {},
    };

    await expect(
      inspect.handler?.({ action: "inspect" }, invocation),
    ).resolves.toEqual(snapshot);
    await expect(
      configs[1]?.onPermissionRequest?.(
        {
          kind: "custom-tool",
          toolName: "ableton_tracks",
          toolDescription: "Rename track",
          args: {
            action: "rename",
            index: 0,
            expectedReference: trackAReference,
            expectedName: "Track A",
            name: "Track A renamed",
          },
        },
        { sessionId: "session-2" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requestToolApproval).toHaveBeenCalledWith(
      expect.objectContaining({ agentInstanceId: "track-a" }),
    );
    requestToolApproval.mockClear();
    await expect(
      rename.handler?.(
        {
          action: "rename",
          index: 0,
          expectedReference: trackAReference,
          expectedName: "Track A",
          name: "Track A renamed",
        },
        invocation,
      ),
    ).resolves.toMatchObject({ reference: trackAReference, verified: true });
    await expect(
      rename.handler?.(
        {
          action: "rename",
          index: 1,
          expectedReference: trackBReference,
          expectedName: "Track B",
          name: "Forbidden",
        },
        invocation,
      ),
    ).rejects.toMatchObject({ code: "track_scope_required" });
    expect(requestToolApproval).not.toHaveBeenCalled();
    await expect(
      create.handler?.(
        { action: "create", kind: "midi", name: "Forbidden" },
        invocation,
      ),
    ).rejects.toMatchObject({ code: "session_scope_required" });

    projectId = "project-2";
    await expect(
      rename.handler?.(
        {
          action: "rename",
          index: 0,
          expectedReference: trackAReference,
          expectedName: "Track A",
          name: "Cross-project",
        },
        invocation,
      ),
    ).rejects.toMatchObject({ code: "binding_cross_project" });
    projectId = "project-1";
    snapshot = {
      ...snapshot,
      tracks: snapshot.tracks.map((track) =>
        track.index === 0 ? { ...track, name: "Externally renamed" } : track,
      ),
    };
    await expect(
      rename.handler?.(
        {
          action: "rename",
          index: 0,
          expectedReference: trackAReference,
          expectedName: "Track A",
          name: "Stale",
        },
        invocation,
      ),
    ).rejects.toMatchObject({ code: "binding_stale" });
    expect(renameTrack).toHaveBeenCalledOnce();
    expect(createTrack).not.toHaveBeenCalled();
    await service.stop();
  });

  it("records target-aware lifecycle for descriptor-backed operations", async () => {
    const deviceReference = "00000000-0000-4000-8000-000000000040";
    const configs: SessionConfig[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const moveDevice = vi.fn(async () => ({
      deviceReference,
      before: {
        kind: "track-device" as const,
        track: {
          index: 0,
          reference: trackAReference,
          name: "Track A",
        },
        device: {
          index: 0,
          reference: deviceReference,
          name: "Operator",
        },
      },
      after: {
        kind: "track-device" as const,
        track: {
          index: 1,
          reference: trackBReference,
          name: "Track B",
        },
        device: {
          index: 0,
          reference: deviceReference,
          name: "Operator",
        },
      },
      requestedDestinationIndex: 0,
      preflightIndex: 0,
      moveReturnedIndex: 0,
      sameParent: false,
      verified: true as const,
    }));
    const service = new CopilotAgentService(
      baseOptions({
        moveDevice,
        getAbletonStatus: async () =>
          ({
            state: "connected",
            projectId: "project-1",
          }) as never,
        runtimeObserver: {
          enqueue: (event) => runtimeEvents.push(event),
        },
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(
      configuration("device-editor", {
        resolvedTools: ["ableton_devices"],
        resolvedOperations: ["devices.move"],
        editScope: ["session"],
      }),
    );
    const move = configs[1]?.tools?.find(
      ({ name }) => name === "ableton_devices",
    )?.handler;
    const args = {
      action: "move" as const,
      source: {
        kind: "track-device" as const,
        track: {
          index: 0,
          expectedReference: trackAReference,
          expectedName: "Track A",
        },
        device: {
          index: 0,
          expectedReference: deviceReference,
          expectedName: "Operator",
        },
      },
      destination: {
        kind: "track" as const,
        track: {
          index: 1,
          expectedReference: trackBReference,
          expectedName: "Track B",
        },
        deviceIndex: 0,
      },
    };

    await expect(
      move?.(args, {
        sessionId: "session-2",
        toolCallId: "move-tool-call",
        toolName: "ableton_devices",
        arguments: args,
      }),
    ).resolves.toMatchObject({ verified: true });

    const operationEvents = runtimeEvents.filter((event) =>
      event.type.startsWith("agent.operation."),
    );
    expect(operationEvents.map(({ type }) => type)).toEqual([
      "agent.operation.requested",
      "agent.operation.policy",
      "agent.operation.queued",
      "agent.operation.started",
      "agent.operation.verification",
      "agent.operation.completed",
    ]);
    expect(operationEvents[0]).toMatchObject({
      sessionId: "session-2",
      agentInstanceId: "device-editor",
      data: {
        toolCallId: "move-tool-call",
        operationDescriptorId: "devices.move",
        action: "move",
        targetIdentity: {
          domain: "devices",
          action: "move",
          targetKind: "track-device-to-track",
          targetReferences: [trackAReference, trackBReference, deviceReference],
        },
      },
    });
    expect(operationEvents.at(-2)?.data.verified).toBe(true);
    expect(typeof operationEvents.at(-2)?.data.durationMs).toBe("number");
    expect(typeof operationEvents.at(-2)?.data.executionDurationMs).toBe(
      "number",
    );
    expect(typeof operationEvents.at(-1)?.data.durationMs).toBe("number");
    expect(moveDevice).toHaveBeenCalledWith({
      source: args.source,
      destination: args.destination,
    });
    await service.stop();
  });

  it("emits action-specific lifecycle for consolidated read and mutation tools", async () => {
    const configs: SessionConfig[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const executeMidiNotesOperation = vi.fn(
      async (params: MidiNotesOperationParams) =>
        params.action === "query"
          ? {
              action: "query" as const,
              notes: [],
              total: 0,
              offset: params.offset,
              limit: params.limit,
              truncated: false,
            }
          : {
              action: "remove" as const,
              beforeNoteCount: 1,
              afterNoteCount: 0,
              affectedNoteIds: [7],
              verified: true as const,
            },
    );
    const executeTracksOperation = vi.fn(
      async (params: TracksOperationParams) => {
        if (params.action !== "set-color") {
          throw new Error("Unexpected track operation");
        }
        const before = {
          kind: "regular" as const,
          index: 0,
          reference: trackAReference,
          name: "Track A",
          trackType: "midi" as const,
          colorIndex: 1,
          isGroup: false,
          isFolded: false,
          monitoringState: 1,
          canBeArmed: true,
          isArmed: false,
          isMuted: false,
          isSoloed: false,
          backToArrangement: false,
        };
        return {
          action: "set-color" as const,
          result: {
            before,
            after: { ...before, colorIndex: params.colorIndex },
            verified: true as const,
          },
        };
      },
    );
    const service = new CopilotAgentService(
      baseOptions({
        executeMidiNotesOperation,
        executeTracksOperation,
        getAbletonStatus: async () =>
          ({ state: "connected", projectId: "project-1" }) as never,
        runtimeObserver: {
          enqueue: (event) => runtimeEvents.push(event),
        },
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(
      configuration("note-editor", {
        resolvedTools: ["ableton_midi_notes", "ableton_tracks"],
        editScope: ["session"],
      }),
    );
    const handler = configs[1]?.tools?.find(
      ({ name }) => name === "ableton_midi_notes",
    )?.handler;
    const target = {
      view: "session" as const,
      track: {
        kind: "regular" as const,
        index: 0,
        expectedReference: trackAReference,
        expectedName: "Track A",
      },
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000003",
      expectedClipName: "Beat",
    };

    await handler?.(
      { action: "query", target, offset: 0, limit: 32 },
      {
        sessionId: "session-2",
        toolCallId: "query-notes",
        toolName: "ableton_midi_notes",
        arguments: {},
      },
    );
    await handler?.(
      { action: "remove", target, noteIds: [7] },
      {
        sessionId: "session-2",
        toolCallId: "remove-notes",
        toolName: "ableton_midi_notes",
        arguments: {},
      },
    );
    const trackHandler = configs[1]?.tools?.find(
      ({ name }) => name === "ableton_tracks",
    )?.handler;
    await trackHandler?.(
      {
        action: "set-color",
        target: {
          kind: "regular",
          index: 0,
          expectedReference: trackAReference,
          expectedName: "Track A",
        },
        colorIndex: 2,
      },
      {
        sessionId: "session-2",
        toolCallId: "set-track-color",
        toolName: "ableton_tracks",
        arguments: {},
      },
    );

    expect(
      runtimeEvents
        .filter((event) => event.type === "agent.operation.requested")
        .map((event) => event.data.operationDescriptorId),
    ).toEqual(["midi_notes.query", "midi_notes.remove", "tracks.set_color"]);
    expect(
      runtimeEvents
        .filter((event) => event.type === "agent.operation.verification")
        .map((event) => event.data.verified),
    ).toEqual([false, true, true]);
    await service.stop();
  });

  it("supplies invoking-session ownership and fresh query traces to resumed inventory hooks", async () => {
    const configs: SessionConfig[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const getSessionContextInventory = vi.fn<
      NonNullable<CopilotAgentServiceOptions["getSessionContextInventory"]>
    >(async () => "Historical observations: none");
    const service = new CopilotAgentService(
      baseOptions({
        getSessionContextInventory,
        runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            const sessionId = `session-${configs.length}`;
            return createFakeSession(sessionId, {
              onSend: async (prompt) => {
                await config.hooks?.onUserPromptSubmitted?.(
                  {
                    sessionId,
                    timestamp: new Date(),
                    workingDirectory: "/tmp",
                    prompt,
                  },
                  { sessionId },
                );
                return { data: { content: "Context inspected" } };
              },
            });
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("agent-a"));
    await service.createManagedAgent(configuration("agent-b"));
    for (const [index, agent] of [
      [1, "agent-a"],
      [2, "agent-b"],
    ] as const) {
      const hook = configs[index]?.hooks?.onUserPromptSubmitted;
      expect(hook).toBeDefined();
      await service.sendToManagedAgent(agent, "What context is available?");
      expect(getSessionContextInventory.mock.lastCall?.[0]).toBe(
        `production-${agent}`,
      );
      expect(getSessionContextInventory.mock.lastCall?.[1]).toMatchObject({
        sessionId: `production-${agent}`,
        agentId: agent,
      });
    }
    const contexts = getSessionContextInventory.mock.calls.map(
      ([, context]) => context,
    );
    expect(contexts).toHaveLength(2);
    expect(contexts[0]?.trace.traceId).not.toBe(contexts[1]?.trace.traceId);
    const inventoryEvents = runtimeEvents.filter(
      ({ type }) => type === "agent.context_inventory.started",
    );
    expect(inventoryEvents).toHaveLength(2);
    contexts.forEach(({ trace }, index) => {
      expect(inventoryEvents[index]?.trace?.traceId).toBe(trace.traceId);
      expect(inventoryEvents[index]?.data.correlationId).toBe(
        trace.correlationId,
      );
      expect(inventoryEvents[index]?.data.contextRequestId).toBe(
        trace.causationId,
      );
    });
    await service.stop();
  });

  it("rejects listening registration without a terminal completion boundary", () => {
    expect(
      () =>
        new CopilotAgentService(
          baseOptions({
            executeListeningOperation: vi.fn(),
          }),
        ),
    ).toThrow("owned-pass completion boundary");
  });

  it("guides listening agents through terminal results without polling and makes explicit no-retry requests override retryable tool errors", async () => {
    const configs: (SessionConfig | ResumeSessionConfig)[] = [];
    const service = new CopilotAgentService(
      baseOptions({
        executeListeningOperation: vi.fn(),
        waitForListeningPass: vi.fn(),
        executeContextOperation: vi.fn(),
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(
            async (sessionId: string, config: ResumeSessionConfig) => {
              configs.push(config);
              return createFakeSession(sessionId);
            },
          ),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    try {
      await service.start();
      await service.createManagedAgent(
        configuration("listener", {
          resolvedTools: ["ableton_listening", "ableton_context", "bash"],
        }),
      );
      await service.createManagedAgent(
        configuration("lookup", {
          resolvedTools: ["ableton_context"],
        }),
      );
      expect(configs[2]?.customAgents?.[0]?.prompt).not.toContain("tev1:4b");
      await service.resumeManagedAgent(
        configuration("resumed-listener", {
          resolvedTools: [
            "ableton_listening",
            "ableton_context",
            "ableton_decision_agents",
          ],
        }),
        "persisted-sdk",
      );
      expect(service.getManagedAgentSessionId("resumed-listener")).toBe(
        "persisted-sdk",
      );
      expect(configs[3]?.customAgents?.[0]?.prompt).toContain(
        "250–300 total input tokens",
      );
      for (const index of [1, 3]) {
        const prompt = configs[index]?.customAgents?.[0]?.prompt;
        expect(prompt).toContain("automatically derived musical values");
        expect(prompt).toContain("Listen returns capture status");
        expect(prompt).toContain("never batch or parallelize listening calls");
        expect(prompt).toContain(
          "no playback, derivation or inventory call is needed",
        );
        expect(prompt).toContain("through ordinary approvals");
        expect(prompt).toContain("stopped transport and Back to Arrangement");
        expect(prompt).toContain("Session clips and Arrangement are distinct");
        expect(prompt).toContain(
          "Never repair/retry a rejected pass automatically",
        );
        const postListen = await configs[index]?.hooks?.onPostToolUse?.(
          {
            sessionId: `session-${index}`,
            timestamp: new Date(),
            workingDirectory: "/tmp",
            toolName: "ableton_listening",
            toolArgs: {
              action: "play-session-and-listen",
              target: {
                view: "session",
                track: {
                  kind: "regular",
                  index: 0,
                  expectedReference: "00000000-0000-4000-8000-000000000001",
                  expectedName: "track",
                },
                sceneIndex: 0,
                expectedClipReference: "00000000-0000-4000-8000-000000000002",
                expectedClipName: "clip",
              },
            },
            toolResult: {
              resultType: "success",
              textResultForLlm:
                '{"action":"play-session-and-listen","job":{"phase":"completed","cleanupPolicy":"leave-running"}}',
            },
          },
          { sessionId: `session-${index}` },
        );
        expect(postListen?.additionalContext).toContain("FIRST stop transport");
        expect(postListen?.additionalContext).toContain("only if it is moving");
        expect(postListen?.additionalContext).toContain("already stopped");
        expect(postListen?.additionalContext).toContain("isPlaying=false");
        expect(postListen?.additionalContext).not.toContain("derive-features");
        expect(postListen?.modifiedResult).toBeUndefined();
        expect(prompt).toContain("source/range");
        expect(prompt).toContain(
          "Read stored values with ableton_context read",
        );
        expect(prompt).toContain("readTarget");
        expect(prompt).toContain("Follow nextCursor for remaining values");
        expect(prompt).toContain("Missing evidence never authorizes replay");
        expect(prompt).toContain(
          "Never repair/retry a rejected pass automatically",
        );
      }
      for (const index of [1, 2, 3]) {
        const postTool = await configs[index]?.hooks?.onPostToolUse?.(
          {
            sessionId: `session-${index}`,
            timestamp: new Date(),
            workingDirectory: "/tmp",
            toolName: "ableton_context",
            toolArgs: { action: "list-features" },
            toolResult: {
              resultType: "success",
              textResultForLlm:
                '{"action":"list-features","inventory":{"features":[],"provenance":[],"segments":[],"sources":[],"metadata":[]}}',
            },
          },
          { sessionId: `session-${index}` },
        );
        expect(postTool?.additionalContext).not.toContain("get-feature");
        expect(postTool?.additionalContext).toContain("verified tool result");
        const contextTool = configs[index]?.tools?.find(
          ({ name }) => name === "ableton_context",
        );
        const guidance = [
          contextTool?.description,
          ...(index === 2 ? [] : [configs[index]?.customAgents?.[0]?.prompt]),
        ];
        for (const text of guidance) {
          expect(text).toContain("readTarget");
          expect(text).toContain("peak-summary/v1");
          expect(text).toContain("mel-grid/v1");
          expect(text).toContain("pitch-grid/v1");
        }
      }
      expect(configs[2]?.customAgents?.[0]?.prompt).not.toContain(
        "Queued or arming is not completion or failure",
      );
    } finally {
      await service.stop();
    }
  });

  it.each([
    { operations: undefined },
    {
      operations: ["context.read", "context.compare", "context.search"],
    },
    { operations: ["context.read"] },
  ])(
    "registers cursor-only musical reads and attributes offset denial ($operations)",
    async ({ operations }) => {
      const configs: SessionConfig[] = [];
      const events: AgentRuntimeEvent[] = [];
      const executeContextOperation = vi
        .fn<
          NonNullable<CopilotAgentServiceOptions["executeContextOperation"]>
        >()
        .mockResolvedValue(musicalReadFixture());
      const service = new CopilotAgentService(
        baseOptions({
          executeContextOperation,
          runtimeObserver: { enqueue: (event) => events.push(event) },
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return createFakeSession(`feature-pages-${configs.length}`);
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("unused");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      try {
        await service.start();
        await service.createManagedAgent(
          configuration("feature-pages", {
            resolvedTools: ["ableton_context"],
            ...(operations === undefined
              ? {}
              : { resolvedOperations: operations }),
          }),
        );
        const tool = configs
          .at(-1)
          ?.tools?.find(({ name }) => name === "ableton_context");
        if (tool === undefined)
          throw new Error("Missing registered context tool");
        const sdkDescription = JSON.parse(
          JSON.stringify({ description: tool.description }),
        ) as { description: string };
        expect(sdkDescription.description).toContain(
          'Read continuations need only {action:"read",cursor:nextCursor}',
        );
        expect(sdkDescription.description).toContain("pinned continuations");
        expect(sdkDescription.description).toContain(
          "no discovery or Bash is needed",
        );
        expect(sdkDescription.description).toContain(
          "Read stored musical analysis",
        );
        interface Variant {
          description?: string;
          properties?: Record<
            string,
            { const?: unknown; description?: string }
          >;
          oneOf?: Variant[];
          anyOf?: Variant[];
        }
        const parameters = tool.parameters as { toJSONSchema(): Variant };
        const wire = JSON.parse(
          JSON.stringify(parameters.toJSONSchema()),
        ) as Variant;
        const inventory = (
          wire.properties?.action?.const === "read"
            ? [wire]
            : (wire.oneOf ?? wire.anyOf ?? [])
        ).find((variant) => variant.properties?.action?.const === "read");
        expect(inventory?.properties).toHaveProperty("cursor");
        expect(inventory?.properties).toHaveProperty("target");
        expect(inventory?.properties).not.toHaveProperty("offset");
        const args = {
          action: "read",
          target: musicalReadFixture().analyses[0]!.readTarget,
          offset: 0,
          limit: 8,
        };
        const denied = await tool.handler?.(args, {
          sessionId: "feature-pages-2",
          toolCallId: "invalid-offset",
          toolName: "ableton_context",
          arguments: args,
        });
        expect(denied).toMatchObject({ resultType: "failure" });
        expect(denied).toHaveProperty(
          "error",
          expect.stringContaining("invalid_tool_arguments"),
        );
        expect(executeContextOperation).not.toHaveBeenCalled();
        expect(
          events.filter(({ type }) => type === "agent.operation.completed"),
        ).toHaveLength(0);
        const failures = events.filter(
          ({ type }) => type === "agent.operation.failed",
        );
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({
          agentInstanceId: "feature-pages",
          sessionId: "feature-pages-2",
          data: {
            toolCallId: "invalid-offset",
            toolName: "ableton_context",
            operationDescriptorId: "context.read",
            errorCode: "invalid_tool_arguments",
            targetIdentity: {
              domain: "context",
              action: "read",
              targetKind: "invalid-arguments",
            },
          },
        });
        const continuation = { action: "read", cursor: "signed-cursor" };
        await expect(
          tool.handler?.(continuation, {
            sessionId: "feature-pages-2",
            toolCallId: "cursor-read",
            toolName: "ableton_context",
            arguments: continuation,
          }),
        ).resolves.toEqual(musicalReadFixture());
        expect(executeContextOperation).toHaveBeenCalledOnce();
        expect(executeContextOperation.mock.lastCall?.[0]).toEqual(
          continuation,
        );
        expect(failures[0]?.data.durationMs).toEqual(expect.any(Number));
      } finally {
        await service.stop();
      }
    },
  );

  it.each([undefined, "evidence"] as const)(
    "routes musical reads (%s) through scoped SDK context with attributed lifecycle and failures",
    async (detail) => {
      const configs: SessionConfig[] = [];
      const events: AgentRuntimeEvent[] = [];
      const executeContextOperation = vi.fn<
        NonNullable<CopilotAgentServiceOptions["executeContextOperation"]>
      >(async () => {
        const read = musicalReadFixture("production-feature-reader");
        if (detail === "evidence") {
          const page = read.analyses[0]!;
          page.timeline = [
            {
              ...page.timeline[0]!,
              kind: "support",
              features: [],
              featureType: "level-grid/v1",
              support: [0, 6000],
              supportCoordinate: "segment-relative-samples",
              supportChannel: "aggregate",
              supportOffset: 0,
            },
          ];
        }
        return read;
      });
      const service = new CopilotAgentService(
        baseOptions({
          executeContextOperation,
          runtimeObserver: { enqueue: (event) => events.push(event) },
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return createFakeSession(`session-${configs.length}`);
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("resume not expected");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      try {
        await service.start();
        await service.createManagedAgent(
          configuration("feature-reader", {
            resolvedTools: ["ableton_context"],
            resolvedOperations: ["context.read"],
          }),
        );
        const handler = configs[1]?.tools?.find(
          ({ name }) => name === "ableton_context",
        )?.handler;
        expect(handler).toBeDefined();
        const args = {
          action: "read",
          target: musicalReadFixture("production-feature-reader").analyses[0]!
            .readTarget,
          ...(detail ? { detail } : {}),
        };
        await expect(
          handler?.(args, {
            sessionId: "session-2",
            toolCallId: "feature-call",
            toolName: "ableton_context",
            arguments: args,
          }),
        ).resolves.toMatchObject({
          action: "read",
          analyses: [
            {
              timeline: [
                detail === "evidence"
                  ? { kind: "support", support: [0, 6000], features: [] }
                  : { features: [{ values: [0.5, 0.5] }] },
              ],
            },
          ],
        });
        expect(executeContextOperation.mock.lastCall?.[0]).toMatchObject(args);
        expect(executeContextOperation.mock.lastCall?.[1]).toMatchObject({
          sessionId: "production-feature-reader",
          agentId: "feature-reader",
          trace: { causationId: "feature-call" },
        });
        const operations = events.filter((event) =>
          event.type.startsWith("agent.operation."),
        );
        expect(operations.map((event) => event.type)).toEqual([
          "agent.operation.requested",
          "agent.operation.started",
          "agent.operation.verification",
          "agent.operation.completed",
        ]);
        expect(operations.at(-1)?.data).toMatchObject({
          operationDescriptorId: "context.read",
          toolCallId: "feature-call",
        });
        expect(typeof operations.at(-1)?.data?.durationMs).toBe("number");
        executeContextOperation.mockRejectedValueOnce(
          new Error("Feature source unavailable"),
        );
        await Promise.resolve(
          handler?.(args, {
            sessionId: "session-2",
            toolCallId: "feature-failure",
            toolName: "ableton_context",
            arguments: args,
          }),
        ).catch(() => undefined);
        expect(
          events
            .filter((event) => event.type.startsWith("agent.operation."))
            .at(-1),
        ).toMatchObject({
          type: "agent.operation.failed",
          data: {
            operationDescriptorId: "context.read",
            toolCallId: "feature-failure",
          },
        });
      } finally {
        await service.stop();
      }
    },
  );

  it("routes bounded musical values through the SDK with ordered owner-attributed lifecycle and failures", async () => {
    const configs: SessionConfig[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const read = musicalReadFixture();
    const executeContextOperation = vi.fn<
      NonNullable<CopilotAgentServiceOptions["executeContextOperation"]>
    >(async () => read);
    const service = new CopilotAgentService(
      baseOptions({
        executeContextOperation,
        runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    try {
      await service.start();
      await service.createManagedAgent(
        configuration("metric-reader", {
          resolvedTools: ["ableton_context"],
          resolvedOperations: ["context.read"],
        }),
      );
      const handler = configs[1]?.tools?.find(
        ({ name }) => name === "ableton_context",
      )?.handler;
      expect(handler).toBeDefined();
      const args = {
        action: "read",
        target: read.analyses[0]!.readTarget,
      };
      await expect(
        handler?.(args, {
          sessionId: "session-2",
          toolCallId: "report-call",
          toolName: "ableton_context",
          arguments: args,
        }),
      ).resolves.toMatchObject({
        action: "read",
        analyses: [{ timeline: [{ features: [{ values: [0.5, 0.5] }] }] }],
      });
      expect(executeContextOperation.mock.lastCall?.[1]).toMatchObject({
        sessionId: "production-metric-reader",
        agentId: "metric-reader",
        trace: { causationId: "report-call" },
      });
      expect(executeContextOperation.mock.lastCall?.[0]).toEqual({
        action: "read",
        target: read.analyses[0]!.readTarget,
      });
      const events = runtimeEvents.filter((event) =>
        event.type.startsWith("agent.operation."),
      );
      expect(events.map(({ type }) => type)).toEqual([
        "agent.operation.requested",
        "agent.operation.started",
        "agent.operation.verification",
        "agent.operation.completed",
      ]);
      expect(events.at(-1)).toMatchObject({
        agentInstanceId: "metric-reader",
        data: {
          operationDescriptorId: "context.read",
          toolCallId: "report-call",
        },
      });
      expect(events.at(-1)?.data).toHaveProperty("durationMs");
      executeContextOperation.mockRejectedValueOnce(
        new Error("Scoped metric context unavailable password=report-secret"),
      );
      await Promise.resolve(
        handler?.(args, {
          sessionId: "session-2",
          toolCallId: "report-failure",
          toolName: "ableton_context",
          arguments: args,
        }),
      ).catch(() => undefined);
      expect(
        runtimeEvents
          .filter((event) => event.type.startsWith("agent.operation."))
          .at(-1),
      ).toMatchObject({
        type: "agent.operation.failed",
        data: {
          operationDescriptorId: "context.read",
          toolCallId: "report-failure",
        },
      });
      expect(
        JSON.stringify(
          runtimeEvents
            .filter((event) => event.type === "agent.operation.failed")
            .at(-1),
        ),
      ).not.toContain("report-secret");
      const dense = structuredClone(read);
      dense.analyses[0]!.timeline = Array.from({ length: 48 }, () =>
        structuredClone(read.analyses[0]!.timeline[0]!),
      );
      dense.analyses[0]!.detail.returnedItems = 48;
      dense.analyses[0]!.detail.totalItems = 48;
      executeContextOperation.mockResolvedValueOnce(dense);
      const boundedResult = await handler?.(args, {
        sessionId: "session-2",
        toolCallId: "report-inline-budget",
        toolName: "ableton_context",
        arguments: args,
      });
      const modelContent =
        JSON.stringify(boundedResult) +
        `\n\nTool "ableton_context" succeeded. Additional guidance from postToolUse hooks:\n${VERIFIED_TOOL_RESULT_GUIDANCE}`;
      const modelBytes = Buffer.byteLength(modelContent);
      expect(modelBytes).toBeGreaterThan(20 * 1024);
      expect(modelBytes).toBeLessThanOrEqual(
        configs[1]?.largeOutput?.maxSizeBytes ?? 0,
      );
      for (const part of ["status", "timeline"] as const) {
        const invalid = structuredClone(read);
        Reflect.set(invalid.analyses[0]!, part, "invalid-evidence");
        executeContextOperation.mockResolvedValueOnce(invalid);
        const toolCallId = `read-invalid-${part}`;
        const result = await handler?.(args, {
          sessionId: "session-2",
          toolCallId,
          toolName: "ableton_context",
          arguments: args,
        });
        expect(result).toMatchObject({ resultType: "failure" });
        expect(result).not.toHaveProperty("analyses");
        expect(executeContextOperation.mock.lastCall?.[1]).toMatchObject({
          sessionId: "production-metric-reader",
          agentId: "metric-reader",
          trace: { causationId: toolCallId },
        });
        const events = runtimeEvents.filter((event) =>
          event.type.startsWith("agent.operation."),
        );
        expect(events.at(-1)).toMatchObject({
          type: "agent.operation.failed",
          agentInstanceId: "metric-reader",
          data: { operationDescriptorId: "context.read", toolCallId },
        });
        expect(
          events.filter(
            (event) =>
              event.type === "agent.operation.completed" &&
              Reflect.get(event.data, "toolCallId") === toolCallId,
          ),
        ).toHaveLength(0);
      }
    } finally {
      await service.stop();
    }
  });

  it("attributes context queries to the invoking App session and agent, not the selected session", async () => {
    const configs: SessionConfig[] = [];
    const executeContextOperation = vi.fn<
      NonNullable<CopilotAgentServiceOptions["executeContextOperation"]>
    >(async (_params, context) => musicalReadFixture(context.sessionId));
    const service = new CopilotAgentService(
      baseOptions({
        executeContextOperation,
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(
      configuration("agent-a", {
        resolvedTools: ["ableton_context"],
      }),
    );
    await service.createManagedAgent(
      configuration("agent-b", {
        resolvedTools: ["ableton_context"],
      }),
    );
    for (const [index, agent] of [
      [1, "agent-a"],
      [2, "agent-b"],
    ] as const) {
      const handler = configs[index]?.tools?.find(
        ({ name }) => name === "ableton_context",
      )?.handler;
      expect(handler).toBeDefined();
      await handler?.(
        {
          action: "read",
          target: musicalReadFixture(`production-${agent}`).analyses[0]!
            .readTarget,
        },
        {
          sessionId: `session-${index + 1}`,
          toolCallId: `context-${agent}`,
          toolName: "ableton_context",
          arguments: {
            action: "read",
            target: musicalReadFixture(`production-${agent}`).analyses[0]!
              .readTarget,
          },
        },
      );
      expect(executeContextOperation.mock.lastCall?.[0].action).toBe("read");
      expect(executeContextOperation.mock.lastCall?.[1]).toMatchObject({
        sessionId: `production-${agent}`,
        agentId: agent,
        trace: { causationId: `context-${agent}` },
      });
    }
    await service.stop();
  });

  it("binds a decision grant to the exact agent, revision and one SDK invocation", async () => {
    const configs: SessionConfig[] = [];
    const args = {
      action: "grant-decision-agent-actions" as const,
      agentId: trackAReference,
      expectedVersion: 2,
    };
    const approve = vi.fn<
      NonNullable<CopilotAgentServiceOptions["requestToolApproval"]>
    >(async () => true);
    const execute = vi.fn<
      NonNullable<CopilotAgentServiceOptions["executeListeningOperation"]>
    >(async () => ({
      action: args.action,
      agents: [],
      availableEvents: [],
    }));
    const service = new CopilotAgentService(
      baseOptions({
        getAbletonStatus: async () => ({
          state: "connected",
          liveVersion: "11.3.43",
          remoteScriptVersion: "0.4.0",
          liveSetId: "set",
          liveSetName: "Test",
          saved: true,
        }),
        resolveListeningOperation: async (input) => input,
        executeListeningOperation: execute,
        requestToolApproval: approve,
        waitForListeningPass: async () => {
          throw new Error("Decision agents are not capture jobs");
        },
        clientFactory: () => ({
          createSession: async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`decision-${configs.length}`);
          },
          resumeSession: async () => {
            throw new Error("Unexpected resume");
          },
          stop: async () => undefined,
        }),
      }),
    );
    try {
      await service.start();
      const toolName = "ableton_decision_agents";
      await service.createManagedAgent(
        configuration("controller", { resolvedTools: [toolName] }),
      );
      const config = configs[1]!;
      expect(config.customAgents?.[0]?.prompt).toContain(
        "250–300 total input tokens",
      );
      const handler = config.tools?.find((t) => t.name === toolName)?.handler;
      if (!handler || !config.onPermissionRequest)
        throw new Error("Missing decision agent boundary");
      const sessionId = "decision-2";
      for (const [toolCallId, input] of [
        ["changed-agent", { ...args, agentId: trackBReference }],
        ["changed-version", { ...args, expectedVersion: 3 }],
        ["exact", args],
        ["denied", args],
      ] as const) {
        if (toolCallId === "denied") approve.mockResolvedValueOnce(false);
        await expect(
          config.onPermissionRequest(
            {
              kind: "custom-tool",
              toolName,
              toolDescription: "Grant decision agent actions",
              toolCallId,
              args,
            },
            { sessionId },
          ),
        ).resolves.toMatchObject({
          kind: toolCallId === "denied" ? "reject" : "approve-once",
        });
        expect(approve.mock.calls.at(-1)![0].arguments).toStrictEqual(args);
        const call = { sessionId, toolName, toolCallId, arguments: input };
        expect(await handler(input, call)).toMatchObject(
          toolCallId === "exact"
            ? { action: args.action, agents: [], availableEvents: [] }
            : { resultType: "failure" },
        );
        expect(await handler(args, { ...call, arguments: args })).toMatchObject(
          { resultType: "failure" },
        );
      }
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]![0]).toStrictEqual(args);
    } finally {
      await service.stop();
    }
    expect(execute.mock.calls[0]![1].sessionSignal?.aborted).toBe(true);
  });

  it.each(
    (
      ["play-session-and-listen", "play-arrangement-and-listen"] as const
    ).flatMap((action) => [
      ...(
        ["completed", "partial", "failed", "cancelled", "interrupted"] as const
      ).map((stage) => ({
        action,
        stage,
        fault: undefined,
        analysisFault: undefined,
      })),
      ...(["foreign-pass", "missing-context", "nonterminal"] as const).map(
        (fault) => ({
          action,
          stage: "completed" as const,
          fault,
          analysisFault: undefined,
        }),
      ),
      ...(
        [
          "failed",
          "cancelled",
          "timed-out",
          "unavailable",
          "throw",
          "source-failure",
        ] as const
      ).map((analysisFault) => ({
        action,
        stage: "completed" as const,
        fault: undefined,
        analysisFault,
      })),
    ]),
  )(
    "$action delivers the terminal $stage result (fault=$fault, analysis=$analysisFault) while retaining its transport lease",
    async ({ action, stage, fault, analysisFault }) => {
      const configs: SessionConfig[] = [];
      const runtimeEvents: AgentRuntimeEvent[] = [];
      const contextIds =
        analysisFault === "source-failure"
          ? ["published-context", "failed-context", "later-context"]
          : ["published-context"];
      let queuedMutation: Promise<unknown> = Promise.resolve();
      const executeContextOperation = vi.fn<
        NonNullable<CopilotAgentServiceOptions["executeContextOperation"]>
      >(async (params, context) => {
        expect(params).toEqual({
          action: "read-captures",
          contextIds,
          summaryBudgetBytes: expect.any(Number) as number,
        });
        // This would deadlock if analysis waiting retained the capture mutation lease.
        await queuedMutation;
        if (analysisFault === "throw")
          throw new Error("Shared derivation unavailable");
        const page = musicalReadFixture(context.sessionId).analyses[0]!;
        const analysis = {
          source: page.source,
          readTarget: page.readTarget,
          status: page.status,
          reason: page.reason,
          grid: null,
          peakAmplitude: null,
          featureRelationships: [],
          candidateChecks: [],
        };
        if (analysisFault && analysisFault !== "source-failure") {
          analysis.status = analysisFault;
          analysis.reason = "Automatic derivation did not produce values";
        }
        analysis.readTarget.contextId = "published-context";
        analysis.source.readTarget.contextId = "published-context";
        const later = structuredClone(analysis);
        later.readTarget.contextId = "later-context";
        later.source.readTarget.contextId = "later-context";
        return {
          action: "read-captures",
          summaries:
            analysisFault === "source-failure" ? [analysis, later] : [analysis],
          failures:
            analysisFault === "source-failure"
              ? [
                  {
                    contextId: "failed-context",
                    status: "failed",
                    code: "analysis_not_fresh",
                    reason: "Source is stale",
                  },
                ]
              : [],
        };
      });
      const terminal =
        deferred<
          Awaited<
            ReturnType<
              NonNullable<CopilotAgentServiceOptions["waitForListeningPass"]>
            >
          >
        >();
      const executeListeningOperation = vi.fn<
        NonNullable<CopilotAgentServiceOptions["executeListeningOperation"]>
      >(async () => ({
        action,
        job: {
          passId: "owned-pass",
          stage: "capturing",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          durationMs: 0,
          contextIds: [],
        },
      }));
      const waitForListeningPass = vi.fn<
        NonNullable<CopilotAgentServiceOptions["waitForListeningPass"]>
      >(() => terminal.promise);
      const createTrack = vi.fn(async () => ({
        beforeTrackCount: 0,
        afterTrackCount: 1,
        track: {
          reference: trackAReference,
          index: 0,
          name: "New",
          kind: "midi" as const,
        },
        verified: true,
      }));
      const service = new CopilotAgentService(
        baseOptions({
          getAbletonStatus: async () => ({
            state: "connected",
            liveVersion: "11.3.42",
            remoteScriptVersion: "0.4.0",
            liveSetId: "set",
            liveSetName: "Test Set",
            saved: true,
          }),
          executeListeningOperation,
          waitForListeningPass,
          executeContextOperation,
          createTrack,
          runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return createFakeSession(`session-${configs.length}`);
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("resume not expected");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );

      await service.start();
      await service.createManagedAgent(
        configuration("listener", {
          resolvedTools: ["ableton_listening"],
        }),
      );
      await service.createManagedAgent(
        configuration("other", {
          resolvedTools: ["ableton_tracks"],
        }),
      );
      const listen = configs[1]?.tools?.find(
        ({ name }) => name === "ableton_listening",
      )?.handler;
      const create = configs[2]?.tools?.find(
        ({ name }) => name === "ableton_tracks",
      )?.handler;
      expect(listen).toBeDefined();
      expect(create).toBeDefined();
      const args =
        action === "play-arrangement-and-listen"
          ? { action, listenerIds: ["tap"], startBeat: 0, endBeat: 16 }
          : {
              action,
              listenerIds: ["tap"],
              target: {
                view: "session",
                track: {
                  kind: "regular",
                  index: 0,
                  expectedReference: trackAReference,
                  expectedName: "Track",
                },
                sceneIndex: 0,
                expectedClipReference: trackBReference,
                expectedClipName: "Clip",
              },
            };
      let delivered = false;
      const response = Promise.resolve(
        listen?.(args, {
          sessionId: "session-2",
          toolCallId: "listen-call",
          toolName: "ableton_listening",
          arguments: args,
        }),
      ).then((result) => {
        delivered = true;
        return result;
      });
      await flushMicrotasks();
      const queued = create?.(
        { action: "create", kind: "midi", name: "New" },
        {
          sessionId: "session-3",
          toolCallId: "other-call",
          toolName: "ableton_tracks",
          arguments: {},
        },
      );
      queuedMutation = Promise.resolve(queued);
      await flushMicrotasks();
      expect(createTrack).not.toHaveBeenCalled();
      expect(waitForListeningPass).toHaveBeenCalledOnce();
      expect(waitForListeningPass.mock.lastCall?.[1]).toEqual(
        executeListeningOperation.mock.lastCall?.[1],
      );
      const deliveredBeforeCompletion = delivered;
      terminal.resolve({
        passId: fault === "foreign-pass" ? "another-pass" : "owned-pass",
        stage: fault === "nonterminal" ? "arming" : stage,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        durationMs: 42,
        contextIds:
          fault !== "missing-context" &&
          (stage === "completed" || stage === "partial")
            ? contextIds
            : [],
        ...(stage === "partial"
          ? {
              metricResults: [
                summarizeMetricListeningResult(
                  createSyntheticPartialMetricListeningObservation(),
                ),
              ],
            }
          : {}),
      });
      const result = await response;
      await queued;
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
        64 * 1024,
      );
      expect(deliveredBeforeCompletion).toBe(false);
      const successful =
        fault === undefined && (stage === "completed" || stage === "partial");
      if (successful) {
        expect(result).toMatchObject({
          action,
          analysisStatus:
            analysisFault === "source-failure"
              ? "partial"
              : analysisFault === "throw"
                ? "failed"
                : (analysisFault ?? "ready"),
          job: {
            passId: "owned-pass",
            stage,
            contextIds,
            durationMs: 42,
          },
        });
        if (!analysisFault || analysisFault === "source-failure")
          expect(result).toMatchObject({
            summaries: (analysisFault === "source-failure"
              ? ["published-context", "later-context"]
              : ["published-context"]
            ).map((contextId) => ({
              readTarget: { contextId },
              featureRelationships: [],
            })),
          });
        if (analysisFault === "source-failure")
          expect(result).toMatchObject({
            analysisFailures: [
              {
                contextId: "failed-context",
                status: "failed",
                code: "analysis_not_fresh",
                reason: "Source is stale",
              },
            ],
          });
        if (analysisFault === "throw")
          expect(result).toMatchObject({
            analysisError:
              "Analysis wait ended without values; durable capture is preserved. Read this recorded source later; do not replay",
          });
        expect(executeContextOperation).toHaveBeenCalledOnce();
      } else {
        expect(result).toMatchObject({ resultType: "failure" });
        expect(executeContextOperation).not.toHaveBeenCalled();
      }
      expect(executeListeningOperation).toHaveBeenCalledOnce();
      expect(createTrack).toHaveBeenCalledOnce();
      const listeningEvents = runtimeEvents.filter(
        (event) => event.data.toolCallId === "listen-call",
      );
      const terminalType = successful
        ? "completed"
        : stage === "cancelled"
          ? "cancelled"
          : "failed";
      expect(listeningEvents.at(-1)?.type).toBe(
        `agent.operation.${terminalType}`,
      );
      expect(
        listeningEvents.some(
          (event) => event.type === "agent.operation.completed",
        ),
      ).toBe(successful);
      await service.stop();
    },
  );

  it.each([
    "cancelled",
    "failed",
    "disconnect",
    "timeout",
    "shutdown",
    "sdk-abort",
  ] as const)(
    "cancels an owned pending listening call and surfaces %s cleanup",
    async (scenario) => {
      const stage = scenario === "failed" ? "failed" : "cancelled";
      const configs: SessionConfig[] = [];
      const events: AgentRuntimeEvent[] = [];
      const terminal =
        deferred<
          Awaited<
            ReturnType<
              NonNullable<CopilotAgentServiceOptions["waitForListeningPass"]>
            >
          >
        >();
      const job = (status: "capturing" | typeof stage) => ({
        passId: "owned-pass",
        stage: status,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        durationMs: 0,
        contextIds: [],
        ...(status === "failed" ? { error: "Listener disarm failed" } : {}),
      });
      const execute = vi.fn<
        NonNullable<CopilotAgentServiceOptions["executeListeningOperation"]>
      >(async (params, context) => {
        if (params.action === "cancel") {
          terminal.resolve(job(stage));
          return { action: "cancel", job: job(stage) };
        }
        if (scenario === "sdk-abort") {
          context.signal?.addEventListener(
            "abort",
            () => terminal.resolve(job("cancelled")),
            { once: true },
          );
        }
        return { action: "play-arrangement-and-listen", job: job("capturing") };
      });
      const service = new CopilotAgentService(
        baseOptions({
          ...(scenario === "timeout" ? { turnTimeoutMs: 20 } : {}),
          executeListeningOperation: execute,
          getAbletonStatus: async () => ({
            state: "connected",
            liveVersion: "11.3.42",
            remoteScriptVersion: "0.4.0",
            liveSetId: "set",
            liveSetName: "Test Set",
            saved: true,
          }),
          waitForListeningPass: () => terminal.promise,
          runtimeObserver: { enqueue: (event) => events.push(event) },
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return createFakeSession(`session-${configs.length}`, {
                ...(scenario === "timeout"
                  ? {
                      onSend: async () => {
                        await terminal.promise;
                        return undefined;
                      },
                    }
                  : {}),
              });
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("Unexpected resume");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      await service.start();
      await service.createManagedAgent(
        configuration("listener", { resolvedTools: ["ableton_listening"] }),
      );
      await service.createManagedAgent(
        configuration("other", { resolvedTools: ["ableton_listening"] }),
      );
      const handler = configs[1]?.tools?.find(
        ({ name }) => name === "ableton_listening",
      )?.handler;
      if (handler === undefined) throw new Error("Missing listening tool");
      const args = {
        action: "play-arrangement-and-listen",
        listenerIds: ["tap"],
        startBeat: 0,
        endBeat: 4,
      };
      const sdkAbort = new AbortController();
      const response = handler(args, {
        sessionId: "session-2",
        toolCallId: "listen-cancel-call",
        toolName: "ableton_listening",
        arguments: args,
        signal: sdkAbort.signal,
      });
      await flushMicrotasks();
      const original = execute.mock.calls[0]?.[1];
      if (original === undefined) throw new Error("Missing invocation owner");
      await expect(service.cancelManagedAgent("other")).resolves.toBe(false);
      expect(original.signal?.aborted).toBe(false);
      if (scenario === "sdk-abort") {
        sdkAbort.abort();
        await expect(response).resolves.toMatchObject({
          resultType: "failure",
        });
        await flushMicrotasks();
        expect(original.signal?.aborted).toBe(true);
        expect(execute).toHaveBeenCalledOnce();
        expect(
          events
            .filter((event) => event.data.toolCallId === "listen-cancel-call")
            .at(-1)?.type,
        ).toBe("agent.operation.cancelled");
        await service.stop();
        return;
      } else if (scenario === "timeout") {
        await expect(
          service.sendToManagedAgent("listener", "Wait for listening"),
        ).rejects.toThrow("timed out");
      } else if (scenario === "shutdown") {
        await service.stop();
      } else if (scenario === "disconnect") {
        await service.deactivateManagedAgent("listener");
        expect(service.getManagedAgentSessionId("listener")).toBeUndefined();
      } else if (stage === "cancelled")
        await expect(service.cancelManagedAgent("listener")).resolves.toBe(
          true,
        );
      else
        await expect(service.cancelManagedAgent("listener")).rejects.toThrow(
          "Listening cancellation did not complete cleanly",
        );
      expect(original.signal?.aborted).toBe(true);
      expect(execute.mock.calls[1]).toEqual([
        { action: "cancel", passId: "owned-pass" },
        original,
      ]);
      const cancellation = events.filter((event) =>
        event.type.startsWith("agent.listening_cancel."),
      );
      expect(cancellation.map((event) => event.type)).toEqual([
        "agent.listening_cancel.queued",
        "agent.listening_cancel.started",
        ...(stage === "cancelled" ? ["agent.listening_cancel.progress"] : []),
        `agent.listening_cancel.${stage === "cancelled" ? "completed" : "failed"}`,
      ]);
      for (const event of cancellation) {
        expect(event.agentInstanceId).toBe("listener");
        expect(event.trace?.traceId).toBe(original.trace.traceId);
        expect(event.trace?.turnId).toBe(original.trace.correlationId);
        expect(event.data.toolCallId).toBe(original.trace.causationId);
        expect(event.data.appSessionId).toBe(original.sessionId);
      }
      await expect(response).resolves.toMatchObject({ resultType: "failure" });
      await service.stop();
    },
  );

  it.each([
    {
      code: "live_set_changed",
      message: "This chat is bound to a different Ableton Live Set.",
      recovery: "Start a new chat with the current Live Set open.",
    },
    {
      code: "stale_session_target",
      message: "The Session clip did not match the requested target.",
      recovery:
        "Inspect the Session again and use the exact track, slot, clip reference, and clip name before requesting a new capture.",
    },
    {
      code: "listener_not_found",
      message: "listener_not_found",
      recovery:
        "Report this to the user; do not retry until they change the Live Set.",
    },
  ])(
    "reports $code instead of a generic SDK permission denial",
    async ({ code, message, recovery }) => {
      const events = new InMemoryEventPublisher();
      const received: AppEvent[] = [];
      events.subscribe((event) => received.push(event));
      const session = createFakeSession("changed-set-session");
      const configs: SessionConfig[] = [];
      const approve = vi.fn(async () => true);
      const resolve = vi.fn<
        NonNullable<CopilotAgentServiceOptions["resolveListeningOperation"]>
      >(async () => {
        throw new ListeningFailure(code, code);
      });
      const execute = vi.fn(async () => {
        throw new Error("Unexpected listening execution");
      });
      const service = new CopilotAgentService(
        baseOptions({
          events,
          requestToolApproval: approve,
          resolveListeningOperation: resolve,
          executeListeningOperation: execute,
          waitForListeningPass: async () => {
            throw new Error("Unexpected listening completion wait");
          },
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return configs.length === 1
                ? createFakeSession("default")
                : session;
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("Unexpected resume");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      try {
        await service.start();
        await service.createManagedAgent(
          configuration("listener", { resolvedTools: ["ableton_listening"] }),
        );
        const args = {
          action: "play-session-and-listen",
          target: {
            view: "session",
            track: {
              kind: "regular",
              index: 0,
              expectedReference: trackAReference,
              expectedName: "Track",
            },
            sceneIndex: 0,
            expectedClipReference: trackBReference,
            expectedClipName: "Clip",
          },
        };
        const toolCallId = "changed-set-capture";
        session.emit(toolStart(toolCallId, "ableton_listening", args));
        const denial = await configs[1]?.onPermissionRequest?.(
          {
            kind: "custom-tool",
            toolName: "ableton_listening",
            toolDescription: "Listen",
            toolCallId,
            args,
          },
          { sessionId: session.sessionId },
        );
        expect(denial).toMatchObject({
          kind: "reject",
          feedback: `${message} ${recovery}`,
        });
        session.emit({
          type: "tool.execution_complete",
          id: "changed-set-complete",
          parentId: null,
          timestamp: "2026-11-18T18:37:40.885Z",
          data: {
            toolCallId,
            success: false,
            error: {
              code: "denied",
              message:
                "Permission denied and could not request permission from user",
            },
          },
        });
        expect(received).toContainEqual(
          expect.objectContaining({
            type: "operation.failed",
            operationId: toolCallId,
            code,
            message,
            failureSource: "application_policy",
            retryable: false,
            recovery,
          }),
        );
        expect(resolve).toHaveBeenCalledOnce();
        expect(approve).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
        if (code === "listener_not_found") {
          resolve.mockImplementationOnce(async (input) => ({
            ...input,
            listenerIds: ["new-listener"],
            durationBeats: 4,
          }));
          const config = configs[1]!;
          const invocation = { sessionId: session.sessionId };
          expect(
            await config.hooks!.onPreToolUse!(
              {
                ...invocation,
                timestamp: new Date(),
                workingDirectory: "/tmp",
                toolName: "ableton_listening",
                toolArgs: args,
              },
              invocation,
            ),
          ).toBeUndefined();
          await expect(
            config.onPermissionRequest!(
              {
                kind: "custom-tool",
                toolName: "ableton_listening",
                toolDescription: "Listen",
                toolCallId: "capture-after-listener-added",
                args,
              },
              invocation,
            ),
          ).resolves.toMatchObject({ kind: "approve-once" });
          expect(approve).toHaveBeenCalledTimes(1);
          expect(approve.mock.calls[0]).toMatchObject([
            { arguments: { listenerIds: ["new-listener"] } },
          ]);
        }
      } finally {
        await service.stop();
      }
    },
  );

  it.each(
    (
      ["play-session-and-listen", "play-arrangement-and-listen"] as const
    ).flatMap((action) =>
      (
        [
          "approved",
          "explicit",
          "denied",
          "changed-arguments",
          "resolution-failed",
          "mutated-resolution",
          "sdk-cancelled",
          "missing-tool-call-id",
          "changed-action",
          "cancel-resolution",
          "foreign-sdk-session",
        ] as const
      ).map((outcome) => ({ action, outcome })),
    ),
  )(
    "freezes $action canonical listenerIds.0 before SDK user approval ($outcome)",
    async ({ action, outcome }) => {
      const configs: SessionConfig[] = [];
      const events: AgentRuntimeEvent[] = [];
      const phases: string[] = [];
      let frozen: ListeningOperationParams | undefined;
      const resolutionGate = deferred<void>();
      const track = {
        kind: "regular" as const,
        index: 0,
        expectedReference: trackAReference,
        expectedName: "Track",
      };
      const sourceArgs =
        action === "play-session-and-listen"
          ? {
              action,
              target: {
                view: "session" as const,
                track,
                sceneIndex: 0,
                expectedClipReference: trackBReference,
                expectedClipName: "Clip",
              },
            }
          : { action, sources: [{ track }] };
      const args =
        outcome === "explicit"
          ? {
              ...sourceArgs,
              listenerIds: ["approved-tap"],
              ...(action === "play-session-and-listen"
                ? { durationBeats: 4 }
                : { startBeat: 0, endBeat: 64 }),
            }
          : sourceArgs;
      const resolve = vi.fn<
        NonNullable<CopilotAgentServiceOptions["resolveListeningOperation"]>
      >(async (input) => {
        phases.push("resolve");
        if (outcome === "resolution-failed")
          throw new ListeningFailure(
            "source_changed",
            "Source changed before approval",
          );
        if (outcome === "changed-action")
          return { action: "inspect-listeners" };
        if (outcome === "cancel-resolution") await resolutionGate.promise;
        if (
          input.action !== "play-session-and-listen" &&
          input.action !== "play-arrangement-and-listen"
        )
          return input;
        frozen = {
          ...input,
          listenerIds: [
            phases.filter((phase) => phase === "resolve").length === 1
              ? "approved-tap"
              : "different-tap",
          ],
          ...(input.action === "play-arrangement-and-listen"
            ? { startBeat: 0, endBeat: 64 }
            : { durationBeats: 4 }),
        };
        return frozen;
      });
      const approve = vi.fn<
        NonNullable<CopilotAgentServiceOptions["requestToolApproval"]>
      >(async (request) => {
        phases.push("approval");
        const listeners = request.arguments.listenerIds;
        return (
          outcome !== "denied" &&
          Array.isArray(listeners) &&
          listeners[0] === "approved-tap" &&
          (action === "play-session-and-listen"
            ? request.arguments.durationBeats === 4
            : request.arguments.startBeat === 0 &&
              request.arguments.endBeat === 64)
        );
      });
      const job = {
        passId: "approved-pass",
        stage: "completed" as const,
        createdAt: "2026-11-17T00:00:00.000Z",
        updatedAt: "2026-11-17T00:00:01.000Z",
        durationMs: 1000,
        contextIds: ["captured-context"],
      };
      const execute = vi.fn<
        NonNullable<CopilotAgentServiceOptions["executeListeningOperation"]>
      >(async () => {
        phases.push("capture");
        return { action, job: { ...job, stage: "queued", contextIds: [] } };
      });
      const service = new CopilotAgentService(
        baseOptions({
          getAbletonStatus: async () => ({
            state: "connected",
            liveVersion: "11.3.43",
            remoteScriptVersion: "0.4.0",
            liveSetId: "set",
            liveSetName: "Test",
            saved: true,
          }),
          resolveListeningOperation: resolve,
          executeListeningOperation: execute,
          waitForListeningPass: async () => job,
          requestToolApproval: approve,
          runtimeObserver: { enqueue: (event) => events.push(event) },
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return createFakeSession(`approval-session-${configs.length}`);
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("Unexpected resume");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      try {
        await service.start();
        await service.createManagedAgent(
          configuration("listener", { resolvedTools: ["ableton_listening"] }),
        );
        const config = configs[1]!;
        const handler = config.tools?.find(
          ({ name }) => name === "ableton_listening",
        )?.handler;
        if (!handler || !config.onPermissionRequest)
          throw new Error("Missing SDK listening boundary");
        const permission = config.onPermissionRequest(
          {
            kind: "custom-tool",
            toolName: "ableton_listening",
            toolDescription: "Listen",
            ...(outcome === "missing-tool-call-id"
              ? {}
              : { toolCallId: "capture-rule" }),
            args,
          },
          { sessionId: "approval-session-2" },
        );
        if (outcome === "approved")
          await expect(
            config.onPermissionRequest(
              {
                kind: "custom-tool",
                toolName: "ableton_listening",
                toolDescription: "Listen",
                toolCallId: "capture-rule",
                args,
              },
              { sessionId: "approval-session-2" },
            ),
          ).rejects.toThrow("already has a resolved approval");
        if (outcome === "cancel-resolution") {
          const rejected = expect(permission).rejects.toThrow(
            "Listening caller cancelled",
          );
          await flushMicrotasks();
          await service.stop();
          resolutionGate.resolve(undefined);
          await rejected;
          expect(approve).not.toHaveBeenCalled();
        } else if (
          outcome === "resolution-failed" ||
          outcome === "changed-action"
        ) {
          await expect(permission).resolves.toMatchObject({
            kind: "reject",
            feedback: expect.stringContaining(
              outcome === "resolution-failed"
                ? "Source changed before approval"
                : "changed the requested action",
            ) as string,
          });
          expect(approve).not.toHaveBeenCalled();
        } else if (outcome === "missing-tool-call-id") {
          await expect(permission).rejects.toThrow("exact SDK tool call ID");
          expect(approve).not.toHaveBeenCalled();
        } else {
          await expect(permission).resolves.toMatchObject({
            kind: outcome === "denied" ? "reject" : "approve-once",
          });
          expect(approve.mock.calls[0]![0].arguments).toMatchObject({
            ...args,
            listenerIds: ["approved-tap"],
          });
          if (
            outcome === "mutated-resolution" &&
            frozen &&
            "listenerIds" in frozen
          )
            frozen.listenerIds = ["unapproved-tap"];
          const executionArgs =
            outcome === "changed-arguments"
              ? { ...args, maximumDurationMs: 1 }
              : args;
          const cancelled = new AbortController();
          if (outcome === "sdk-cancelled")
            cancelled.abort(new Error("SDK cancelled capture"));
          const response = Promise.resolve(
            handler(executionArgs, {
              sessionId:
                outcome === "foreign-sdk-session"
                  ? "another-sdk-session"
                  : "approval-session-2",
              toolCallId: "capture-rule",
              toolName: "ableton_listening",
              arguments: executionArgs,
              signal: cancelled.signal,
            }),
          );
          if (outcome === "sdk-cancelled") {
            await expect(response).rejects.toThrow("SDK cancelled capture");
          } else if (outcome === "approved" || outcome === "explicit") {
            const result = await response;
            expect(result).toMatchObject({
              action,
              job: { stage: "completed", passId: "approved-pass" },
            });
            expect(execute.mock.calls[0]![0]).toMatchObject({
              ...args,
              listenerIds: ["approved-tap"],
            });
            if (outcome === "explicit")
              expect(execute.mock.calls[0]![0]).toEqual({
                ...args,
                maximumDurationMs: 900000,
              });
            expect(execute.mock.calls[0]![1].trace).toEqual(
              resolve.mock.calls[0]![1].trace,
            );
            expect(phases).toEqual(["resolve", "approval", "capture"]);
          } else
            await expect(response).resolves.toMatchObject({
              resultType: "failure",
            });
        }
        expect(resolve).toHaveBeenCalledTimes(
          outcome === "missing-tool-call-id" ? 0 : 1,
        );
        expect(execute).toHaveBeenCalledTimes(
          outcome === "approved" || outcome === "explicit" ? 1 : 0,
        );
        const resolution = events.filter((event) =>
          event.type.startsWith("agent.listening_resolution."),
        );
        expect(resolution.map((event) => event.type.split(".").at(-1))).toEqual(
          outcome === "missing-tool-call-id"
            ? []
            : outcome === "cancel-resolution"
              ? ["queued", "started", "cancelled"]
              : outcome === "resolution-failed" || outcome === "changed-action"
                ? ["queued", "started", "failed"]
                : ["queued", "started", "progress", "completed"],
        );
        for (const event of resolution) {
          expect(event).toMatchObject({
            sessionId: "approval-session-2",
            agentInstanceId: "listener",
            data: {
              appSessionId: "production-listener",
              toolCallId: "capture-rule",
            },
          });
          expect(event.trace?.traceId).toBe(
            resolve.mock.calls[0]![1].trace.traceId,
          );
          expect(event.data.durationMs).toBeGreaterThanOrEqual(0);
        }
      } finally {
        await service.stop();
      }
    },
  );

  it.each(["denied", "cancel-before-admission"] as const)(
    "reports $0 admission without waiting or starting another pass",
    async (scenario) => {
      const configs: SessionConfig[] = [];
      const events: AgentRuntimeEvent[] = [];
      const wait =
        vi.fn<
          NonNullable<CopilotAgentServiceOptions["waitForListeningPass"]>
        >();
      const execute = vi.fn<
        NonNullable<CopilotAgentServiceOptions["executeListeningOperation"]>
      >(async (_params, context) => {
        if (scenario === "cancel-before-admission") {
          const signal = context.signal;
          if (!signal) throw new Error("Missing admission signal");
          await new Promise<never>((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                const reason: unknown = signal.reason;
                reject(
                  reason instanceof Error
                    ? reason
                    : new Error("Admission cancelled"),
                );
              },
              { once: true },
            );
          });
        }
        throw new ListeningFailure("permission_denied", "Source is not owned");
      });
      const service = new CopilotAgentService(
        baseOptions({
          getAbletonStatus: async () => ({
            state: "connected",
            liveVersion: "11.3.43",
            remoteScriptVersion: "0.4.0",
            liveSetId: "set",
            liveSetName: "Test Set",
            saved: true,
          }),
          executeListeningOperation: execute,
          waitForListeningPass: wait,
          runtimeObserver: { enqueue: (event) => events.push(event) },
          clientFactory: () => ({
            createSession: vi.fn(async (config: SessionConfig) => {
              configs.push(config);
              return createFakeSession("denial-session");
            }),
            resumeSession: vi.fn(async () => {
              throw new Error("Unexpected resume");
            }),
            stop: vi.fn(async () => undefined),
          }),
        }),
      );
      try {
        await service.start();
        const handler = configs[0]?.tools?.find(
          ({ name }) => name === "ableton_listening",
        )?.handler;
        if (!handler) throw new Error("Missing listening handler");
        const args = {
          action: "play-arrangement-and-listen",
          listenerIds: ["tap"],
          startBeat: 0,
          endBeat: 4,
        };
        const response = handler(args, {
          sessionId: "denial-session",
          toolCallId: "denied-start",
          toolName: "ableton_listening",
          arguments: args,
        });
        await flushMicrotasks();
        if (scenario === "cancel-before-admission") {
          await expect(service.cancel()).resolves.toBe(true);
        }
        await expect(response).resolves.toMatchObject({
          resultType: "failure",
        });
        await flushMicrotasks();
        expect(execute).toHaveBeenCalledOnce();
        expect(wait).not.toHaveBeenCalled();
        const lifecycle = events.filter(
          (event) => event.data.toolCallId === "denied-start",
        );
        expect(lifecycle.at(-1)?.type).toBe(
          scenario === "denied"
            ? "agent.operation.failed"
            : "agent.operation.cancelled",
        );
        expect(
          lifecycle.some((event) => event.type === "agent.operation.completed"),
        ).toBe(false);
      } finally {
        await service.stop();
      }
    },
  );

  it("shares overlap-aware mutation locks across active agent instances", async () => {
    const snapshot = {
      ...emptySnapshot,
      trackCount: 2,
      tracks: [
        {
          index: 0,
          reference: trackAReference,
          name: "Track A",
          kind: "midi" as const,
          color: null,
          isMuted: false,
          isSoloed: false,
          isArmed: false,
          volume: 0.8,
          pan: 0,
        },
        {
          index: 1,
          reference: trackBReference,
          name: "Track B",
          kind: "midi" as const,
          color: null,
          isMuted: false,
          isSoloed: false,
          isArmed: false,
          volume: 0.8,
          pan: 0,
        },
      ],
    };
    const releases: Array<() => void> = [];
    const started: string[] = [];
    const renameTrack = vi.fn(
      async (params: {
        expectedReference: string;
        index: number;
        expectedName: string;
        name: string;
      }) => {
        started.push(params.expectedReference);
        await new Promise<void>((resolve) => releases.push(resolve));
        return {
          reference: params.expectedReference,
          index: params.index,
          beforeName: params.expectedName,
          afterName: params.name,
          verified: true as const,
        };
      },
    );
    let releaseGlobal!: () => void;
    const createTrack = vi.fn(async () => {
      started.push("session");
      await new Promise<void>((resolve) => {
        releaseGlobal = resolve;
      });
      return {
        beforeTrackCount: 2,
        afterTrackCount: 3,
        track: {
          index: 2,
          reference: "00000000-0000-4000-8000-000000000003",
          name: "New",
          kind: "midi" as const,
        },
        verified: true,
      };
    });
    const configs: SessionConfig[] = [];
    const service = new CopilotAgentService(
      baseOptions({
        getAbletonStatus: async () =>
          ({
            state: "connected",
            liveSetId: "project-1",
            liveSetName: "Test Set",
            saved: true,
          }) as never,
        inspectSession: async () => snapshot,
        renameTrack,
        createTrack,
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    const scopedConfiguration = (
      instanceId: string,
      name: string,
      trackReference: string,
      trackIndex: number,
    ) =>
      configuration(instanceId, {
        resolvedTools: ["ableton_tracks"],
        resolvedOperations: ["tracks.rename"],
        editScope: [{ track: { name, occurrence: 0 } }],
        boundTracks: [
          {
            selector: { track: { name, occurrence: 0 } },
            projectId: "project-1",
            trackReference,
            trackIndex,
            expectedName: name,
          },
        ],
      });

    await service.start();
    await service.createManagedAgent(
      scopedConfiguration("agent-a", "Track A", trackAReference, 0),
    );
    await service.createManagedAgent(
      scopedConfiguration("agent-b", "Track B", trackBReference, 1),
    );
    const renameA = configs[1]?.tools?.find(
      ({ name }) => name === "ableton_tracks",
    )?.handler;
    const renameB = configs[2]?.tools?.find(
      ({ name }) => name === "ableton_tracks",
    )?.handler;
    const create = configs[0]?.tools?.find(
      ({ name }) => name === "ableton_tracks",
    )?.handler;
    const invocation = {
      sessionId: "session",
      toolCallId: "tool",
      toolName: "",
      arguments: {},
    };
    const renameArgs = (
      index: number,
      expectedReference: string,
      expectedName: string,
    ) => ({
      action: "rename" as const,
      index,
      expectedReference,
      expectedName,
      name: `${expectedName} renamed`,
    });

    const firstA = renameA?.(
      renameArgs(0, trackAReference, "Track A"),
      invocation,
    );
    const firstB = renameB?.(
      renameArgs(1, trackBReference, "Track B"),
      invocation,
    );
    await vi.waitFor(() =>
      expect(started).toEqual([trackAReference, trackBReference]),
    );

    const secondA = renameA?.(
      renameArgs(0, trackAReference, "Track A"),
      invocation,
    );
    const global = create?.(
      { action: "create", kind: "midi", name: "New" },
      invocation,
    );
    await flushMicrotasks();
    expect(started).toEqual([trackAReference, trackBReference]);

    releases[1]?.();
    await firstB;
    expect(started).toEqual([trackAReference, trackBReference]);
    releases[0]?.();
    await firstA;
    await vi.waitFor(() =>
      expect(started).toEqual([trackAReference, trackBReference, "session"]),
    );
    releaseGlobal();
    await global;
    await vi.waitFor(() =>
      expect(started).toEqual([
        trackAReference,
        trackBReference,
        "session",
        trackAReference,
      ]),
    );
    releases[2]?.();
    await secondA;
    await service.stop();
  });

  it("isolates model-selected skills while allowing catalog-wide direct invocation", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const root = await mkdtemp(join(tmpdir(), "ableton-agent-skills-"));
    const midiSkill = await createSkillDescriptor(
      root,
      "midi-compose",
      "# MIDI compose\n\nKeep phrases playable.",
    );
    const mixSkill = await createSkillDescriptor(
      root,
      "mix-review",
      "# Mix review\n\nPreserve dynamics.",
    );
    const availableSkills = [midiSkill, mixSkill];
    const resolveSkill = async (_productionSessionId: string, name: string) => {
      const descriptor = availableSkills.find((skill) => skill.name === name);
      if (descriptor === undefined) return undefined;
      const document = await readSkillDocument(
        descriptor.sourcePath,
        descriptor.name,
      );
      return { ...descriptor, fingerprint: document.fingerprint };
    };
    const defaultSession = createFakeSession("default-session");
    const midiHistory: SessionEvent[] = [];
    const midiSession = createFakeSession("midi-session", {
      history: midiHistory,
    });
    const mixSession = createFakeSession("mix-session");
    const createSession = vi.fn(async (config: SessionConfig) => {
      void config;
      const next = [defaultSession, midiSession, mixSession][
        createSession.mock.calls.length - 1
      ];
      if (next === undefined) throw new Error("unexpected createSession call");
      return next;
    });
    const service = new CopilotAgentService(
      baseOptions({
        events,
        resolveSkill,
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(
      configuration("midi-agent", {
        skills: ["midi-compose"],
        availableSkills,
      }),
    );
    await service.createManagedAgent(
      configuration("mix-agent", {
        skills: ["mix-review"],
        availableSkills,
      }),
    );

    const midiConfig = createSession.mock.calls[1]?.[0];
    const mixConfig = createSession.mock.calls[2]?.[0];
    expect(midiConfig?.customAgents?.[0]).not.toHaveProperty("skills");
    expect(midiConfig).not.toHaveProperty("skillDirectories");
    expect(mixConfig?.customAgents?.[0]).not.toHaveProperty("skills");
    expect(mixConfig).not.toHaveProperty("skillDirectories");
    expect(midiConfig?.systemMessage?.content).toContain("name: midi-compose");
    expect(midiConfig?.systemMessage?.content).not.toContain(
      "Active plan-mode reminder",
    );
    expect(midiConfig?.systemMessage?.content).not.toContain(
      "Keep phrases playable.",
    );
    expect(mixConfig?.systemMessage?.content).toContain("name: mix-review");
    expect(mixConfig?.systemMessage?.content).not.toContain(
      "Active plan-mode reminder",
    );
    expect(mixConfig?.systemMessage?.content).not.toContain(
      "Preserve dynamics.",
    );
    expect(midiConfig?.availableTools).toContain("custom:skill");
    const midiSkillTool = midiConfig?.tools?.find(
      (tool) => tool.name === "skill",
    );
    // Without this the runtime runs its own built-in skill tool instead.
    expect(midiSkillTool?.overridesBuiltInTool).toBe(true);
    await expect(
      midiSkillTool?.handler?.(
        { skill_name: "midi-compose" },
        {
          sessionId: "midi-session",
          toolCallId: "skill-call-1",
          toolName: "skill",
          arguments: { skill_name: "midi-compose" },
        },
      ),
    ).resolves.toContain("Keep phrases playable.");
    await expect(
      midiSkillTool?.handler?.(
        { skill_name: "mix-review" },
        {
          sessionId: "midi-session",
          toolCallId: "skill-call-2",
          toolName: "skill",
          arguments: { skill_name: "mix-review" },
        },
      ),
    ).rejects.toThrow("not enabled");
    await expect(
      midiConfig?.onPermissionRequest?.(
        {
          kind: "custom-tool",
          toolName: "skill",
          toolDescription: "Load a skill",
          args: { skill_name: "midi-compose" },
        },
        { sessionId: "midi-session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    midiSession.emit(toolStart("skill-load", "skill"));
    midiSession.emit({
      type: "tool.execution_complete",
      id: "complete-skill-load",
      parentId: null,
      timestamp: "2026-08-08T00:00:03.000Z",
      data: {
        toolCallId: "skill-load",
        success: true,
        result: { content: "Keep phrases playable." },
      },
    });
    const completedSkillLoad = received.find(
      (event) =>
        event.type === "operation.completed" &&
        event.operationId === "skill-load",
    );
    expect(completedSkillLoad).toMatchObject({
      type: "operation.completed",
      operationId: "skill-load",
    });
    expect(completedSkillLoad).not.toHaveProperty("result");

    await expect(
      service.invokeManagedAgentSkill(
        "midi-agent",
        "/midi-compose keep the pickup notes and syncopation",
      ),
    ).resolves.toContain("keep the pickup notes and syncopation");
    await expect(
      service.sendToManagedAgent("mix-agent", "/mix-review preserve dynamics"),
    ).resolves.toContain("preserve dynamics");
    await expect(
      service.invokeManagedAgentSkill("mix-agent", "/mix-review"),
    ).resolves.toContain("Follow these skill instructions for this turn.");
    await expect(
      service.sendToManagedAgent("midi-agent", "Write a legacy prompt"),
    ).resolves.toBe("reply:midi-session:Write a legacy prompt");

    expect(midiSession.prompts[0]).toContain("Keep phrases playable.");
    expect(midiSession.prompts[0]).toContain(
      "keep the pickup notes and syncopation",
    );
    expect(midiSession.prompts[1]).toBe("Write a legacy prompt");
    expect(mixSession.prompts[0]).toContain("Preserve dynamics.");
    expect(mixSession.prompts[0]).toContain("preserve dynamics");
    expect(mixSession.prompts[1]).toContain(
      "Follow these skill instructions for this turn.",
    );
    await expect(
      service.invokeManagedAgentSkill("midi-agent", "/mix-review rebalance"),
    ).resolves.toContain("rebalance");
    expect(midiSession.prompts[2]).toContain("Preserve dynamics.");
    await expect(
      service.invokeManagedAgentSkill(
        "midi-agent",
        "/midi-compose draft the arrangement",
        "plan",
      ),
    ).resolves.toContain("draft the arrangement");
    const planSkillPrompt = midiSession.prompts[3]!;
    expect(planSkillPrompt.indexOf("Keep phrases playable.")).toBeLessThan(
      planSkillPrompt.indexOf("draft the arrangement"),
    );
    expect(planSkillPrompt.indexOf("draft the arrangement")).toBeLessThan(
      planSkillPrompt.indexOf(PLAN_REMINDER),
    );
    expect(planSkillPrompt.endsWith(PLAN_REMINDER)).toBe(true);
    expect(midiSession.messages[3]).toMatchObject({ agentMode: "plan" });
    await expect(
      service.invokeManagedAgentSkill("midi-agent", "/unknown-skill request"),
    ).rejects.toThrow("Unknown skill '/unknown-skill'.");
    await expect(
      service.sendToManagedAgent("midi-agent", "/Not-A-Skill request"),
    ).rejects.toThrow("Invalid skill invocation");
    expect(midiSession.prompts).toHaveLength(4);
    midiHistory.push(
      userMessage(
        "direct-skill-user",
        midiSession.prompts[0]!,
        "2026-08-08T00:00:00.000Z",
      ),
    );
    await expect(service.getManagedAgentHistory("midi-agent")).resolves.toEqual(
      [
        expect.objectContaining({
          role: "user",
          content: "/midi-compose keep the pickup notes and syncopation",
        }),
      ],
    );

    await writeFile(
      midiSkill.sourcePath,
      "---\nname: midi-compose\ndescription: Changed.\n---\n\n# Changed",
    );
    await expect(
      midiSkillTool?.handler?.(
        { skill_name: "midi-compose" },
        {
          sessionId: "midi-session",
          toolCallId: "skill-call-3",
          toolName: "skill",
          arguments: { skill_name: "midi-compose" },
        },
      ),
    ).resolves.toContain("# Changed");
    await expect(
      service.invokeManagedAgentSkill(
        "midi-agent",
        "/midi-compose use the revised instructions",
      ),
    ).resolves.toContain("use the revised instructions");
    expect(midiSession.prompts.at(-1)).toContain("# Changed");

    await service.stop();
  });

  it("resurfaces only consulted memory after compaction across turns and resume", async () => {
    const root = await mkdtemp(join(tmpdir(), "consulted-memory-"));
    const workspace = ArtifactWorkspace.forSession(root, "production-reader");
    const path = (name: string) =>
      join(workspace.root, "memory/profile", `${name}.md`);
    const view = (id: string, name: string) =>
      toolStart(id, "view", { path: path(name) });
    const session = createFakeSession("resumed", {
      history: [
        view("first", "bass"),
        toolComplete("first"),
        view("second", "mix"),
        toolComplete("second"),
      ],
    });
    let config: SessionConfig | undefined;
    const service = new CopilotAgentService(
      baseOptions({
        artifactWorkspaceDirectory: root,
        artifactAuthoring: {
          loadContext: async () => ({
            memory: [
              {
                scope: "profile",
                available: true,
                topics: ["bass", "mix", "drums"].map((name) => ({
                  name,
                  description: `About ${name}`,
                  content: "Private body",
                  fingerprint: memoryFingerprint("Private body"),
                })),
              },
            ],
            skills: [],
            skillScopes: [],
          }),
          publish: vi.fn(),
        },
        clientFactory: () => ({
          createSession: async () => createFakeSession("default"),
          resumeSession: async (_id, next) => {
            config = next;
            return session;
          },
          stop: async () => undefined,
        }),
      }),
    );
    const invocation = { sessionId: session.sessionId };
    const input = {
      ...invocation,
      timestamp: new Date(),
      workingDirectory: root,
    };
    const post = async (agentId?: string) =>
      (
        await config?.hooks?.onPostToolUse?.(
          {
            ...input,
            ...(agentId ? { agentId } : {}),
            toolName: "view",
            toolArgs: { path: path("INDEX") },
            toolResult: { resultType: "success", textResultForLlm: "index" },
          },
          invocation,
        )
      )?.additionalContext;
    const compact = (id: string, success = true) =>
      session.emit({
        type: "session.compaction_complete",
        id,
        parentId: null,
        timestamp: new Date().toISOString(),
        data: { success, compactionAttemptId: id },
      });
    try {
      await service.start();
      await service.resumeManagedAgent(
        configuration("reader"),
        session.sessionId,
      );
      session.emit(view("third", "bass"));
      session.emit(toolComplete("third"));
      session.emit(view("failed", "drums"));
      session.emit({
        type: "tool.execution_complete",
        id: "failed",
        parentId: null,
        timestamp: new Date().toISOString(),
        data: { toolCallId: "failed", success: false },
      });
      await service.sendToManagedAgent("reader", "Next turn");
      compact("failed-compaction", false);
      expect(await post()).toBeUndefined();
      compact("one");
      expect(await post("child")).toBeUndefined();
      const expected = `You previously consulted:\n- \`${path("bass")}\` - About bass\n- \`${path("mix")}\` - About mix`;
      expect(await post()).toBe(expected);
      compact("one");
      expect(await post()).toBeUndefined();
      compact("two");
      const prompt = await config?.hooks?.onUserPromptSubmitted?.(
        { ...input, prompt: "Continue" },
        invocation,
      );
      expect(prompt?.additionalContext).toContain(expected);
      expect(await post()).toBeUndefined();
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("drafts memory through the authoring skill and publishes only after review", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    events.subscribe((event) => received.push(event));
    const root = await mkdtemp(join(tmpdir(), "ableton-agent-authoring-"));
    const updateMemory = await createSkillDescriptor(
      root,
      "update-memory",
      "# Update memory\n\nChoose a scope.",
    );
    const existing =
      "---\nname: mixing\ndescription: Mix habits\n---\n\nKeep headroom.\n";
    const context: ArtifactAuthoringContext = {
      memory: [
        {
          scope: "profile",
          available: true,
          topics: [
            {
              name: "mixing",
              description: "Mix habits",
              content: existing,
              fingerprint: memoryFingerprint(existing),
            },
          ],
        },
        { scope: "session", available: true, topics: [] },
      ],
      skillScopes: [{ scope: "profile", available: true }],
      skills: [],
    };
    const publish = vi.fn<ArtifactAuthoringPort["publish"]>(async () => ({
      published: [
        { scope: "profile", path: "/memory/genres.md", change: "added" },
      ],
    }));
    const evaluation = await createSkillDescriptor(
      root,
      "training-program-recreation-eval",
      "# Evaluate",
    );
    const session = createFakeSession("authoring-session", {
      onSend: async (prompt) => {
        if (prompt.includes("# Evaluate")) {
          await expect(
            tool("skill")({ skill_name: "update-memory" }),
          ).rejects.toThrow(/read-only/);
        }
        return { data: { content: prompt } };
      },
    });
    let config: SessionConfig | undefined;
    const workspaceDirectory = join(root, "workspaces");
    const workspace = ArtifactWorkspace.forSession(
      workspaceDirectory,
      "production-writer",
    );
    const service = new CopilotAgentService(
      baseOptions({
        events,
        artifactWorkspaceDirectory: workspaceDirectory,
        artifactAuthoring: { loadContext: async () => context, publish },
        runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
        clientFactory: () => ({
          createSession: vi.fn(async (next: SessionConfig) => {
            config = next;
            return session;
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(
      configuration("writer", {
        skills: [],
        availableSkills: [updateMemory, evaluation],
      }),
    );
    expect(config?.systemMessage?.content).toContain("name: update-memory");
    expect(config?.systemMessage?.content).toContain(
      "mixing | Mix habits | ./mixing.md",
    );
    const tool = (name: string) => {
      const found = config?.tools?.find((candidate) => candidate.name === name);
      if (found?.handler === undefined) throw new Error(`missing ${name}`);
      return (args: Record<string, unknown>) =>
        found.handler!(args, {
          sessionId: "authoring-session",
          toolCallId: `${name}-call`,
          toolName: name,
          arguments: args,
        });
    };
    expect(config?.availableTools).toEqual(
      expect.arrayContaining(
        ["view", "create", "edit", "apply_patch", "glob", "grep"].map(
          (n) => `builtin:${n}`,
        ),
      ),
    );
    expect(config?.systemMessage?.content).toContain(workspace.root);
    const permission = async (request: Record<string, unknown>) =>
      config!.onPermissionRequest!(request as never, {
        sessionId: "authoring-session",
      });
    const genres = join(workspace.root, "memory/session/genres.md");
    await service.sendToManagedAgent(
      "writer",
      "/training-program-recreation-eval patch operator hard iters=1",
    );
    expect(session.prompts.at(-1)).toContain("# Evaluate");
    await expect(
      readFile(join(workspace.root, "memory/profile/mixing.md"), "utf8"),
    ).resolves.toBe(existing);
    await expect(
      permission({
        kind: "read",
        toolCallId: "view-1",
        intention: "Read",
        path: join(workspace.root, "memory/profile/mixing.md"),
      }),
    ).resolves.toMatchObject({ kind: "approve-once" });
    await expect(
      permission({
        kind: "read",
        toolCallId: "view-2",
        intention: "Read",
        path: join(root, "update-memory/SKILL.md"),
      }),
    ).resolves.toMatchObject({ kind: "reject" });
    await expect(
      permission({
        kind: "write",
        toolCallId: "create-1",
        intention: "Create",
        fileName: genres,
        diff: "",
      }),
    ).resolves.toMatchObject({ kind: "reject" });
    expect(
      JSON.stringify(
        await permission({
          kind: "write",
          toolCallId: "create-1b",
          intention: "Create",
          fileName: genres,
          diff: "",
        }),
      ),
    ).toContain("read-only");
    await expect(
      tool("submit_artifact_draft")({ summary: "Too early" }),
    ).resolves.toMatchObject({
      resultType: "failure",
      textResultForLlm: expect.stringContaining("No draft is open") as string,
    });
    await expect(
      tool("skill")({ skill_name: "update-memory" }),
    ).resolves.toContain(workspace.root);
    await expect(
      permission({
        kind: "write",
        toolCallId: "create-2",
        intention: "Create",
        fileName: genres,
        diff: "",
      }),
    ).resolves.toMatchObject({ kind: "approve-once" });
    await expect(
      permission({
        kind: "write",
        toolCallId: "edit-index",
        intention: "Edit",
        fileName: join(workspace.root, "memory/session/INDEX.md"),
        diff: "",
      }),
    ).resolves.toMatchObject({ kind: "reject" });
    // A patch may still be running when another write finishes and submit starts.
    session.emit(toolStart("patch-1", "apply_patch"));
    session.emit(toolStart("create-2", "create"));
    session.emit(toolComplete("create-2"));
    const submitted = tool("submit_artifact_draft")({
      summary: "Remember the user's genre",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      received.some(
        (event) => event.type === "agent.artifact_review_requested",
      ),
    ).toBe(false);
    await writeFile(
      genres,
      "---\nname: genres\ndescription: Genres the user makes\n---\n\nDrum and bass only.\n",
    );
    session.emit(toolComplete("patch-1"));
    await vi.waitFor(() =>
      expect(
        received.some(
          (event) => event.type === "agent.artifact_review_requested",
        ),
      ).toBe(true),
    );
    const requested = received.find(
      (event) => event.type === "agent.artifact_review_requested",
    );
    if (requested?.type !== "agent.artifact_review_requested") {
      throw new Error("missing review");
    }
    await expect(
      permission({
        kind: "write",
        toolCallId: "create-3",
        intention: "Create",
        fileName: join(workspace.root, "memory/session/other.md"),
        diff: "",
      }),
    ).resolves.toMatchObject({
      kind: "reject",
      feedback: "The draft is waiting for the user's review.",
    });
    await expect(
      service.resolveManagedAgentArtifactReview("writer", {
        requestId: requested.request.requestId,
        revision: requested.request.revision + 1,
        decision: "approve",
      }),
    ).rejects.toThrow("changed while it was being reviewed");
    await expect(
      service.resolveManagedAgentArtifactReview("writer", {
        requestId: requested.request.requestId,
        revision: requested.request.revision,
        decision: "approve",
        targets: [{ fileId: "memory:genres@session", scope: "profile" }],
      }),
    ).resolves.toMatchObject({ outcome: "published" });
    await expect(submitted).resolves.toContain("Published");
    expect(publish).toHaveBeenCalledWith(
      "production-writer",
      expect.objectContaining({
        kind: "memory",
        scopes: [
          expect.objectContaining({
            scope: "profile",
            writes: [expect.objectContaining({ name: "genres" })],
          }),
        ],
      }),
    );
    expect(received).toContainEqual(
      expect.objectContaining({
        type: "agent.artifact_review_completed",
        outcome: "published",
      }),
    );
    expect(runtimeEvents.map(({ type }) => type)).toEqual(
      expect.arrayContaining([
        "agent.artifact_workspace.completed",
        "agent.artifact_draft.started",
        "agent.artifact_draft.progress",
        "agent.artifact_review.scope_changed",
        "agent.artifact_publish.completed",
      ]),
    );
    expect(
      runtimeEvents.find(
        (event) =>
          event.type === "agent.permission.requested" &&
          JSON.stringify(event).includes("generated_index"),
      ),
    ).toMatchObject({
      data: {
        artifactWorkspacePolicy: {
          stage: "generated_index",
          workspacePath: "memory/session/INDEX.md",
        },
      },
    });
    expect(JSON.stringify(runtimeEvents)).not.toContain("Drum and bass only.");

    const prompt = await service.sendToManagedAgent(
      "writer",
      "/update-memory remember sidechain --scope session",
    );
    expect(prompt).toContain("remember sidechain");
    expect(session.prompts.at(-1)).toContain(
      "Write every topic to memory/session/",
    );
    expect(session.prompts.at(-1)).not.toContain("--scope");
    await expect(
      permission({
        kind: "write",
        toolCallId: "create-4",
        intention: "Create",
        fileName: genres,
        diff: "",
      }),
    ).resolves.toMatchObject({ kind: "reject" });
    await service.stop();
    await vi.waitFor(() => expect(stat(workspace.root)).rejects.toThrow());
  });

  it("reports every review outcome to the agent and keeps unsaved edits out", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const root = await mkdtemp(join(tmpdir(), "ableton-agent-outcomes-"));
    const updateMemory = await createSkillDescriptor(
      root,
      "update-memory",
      "# Update memory",
    );
    const context: ArtifactAuthoringContext = {
      memory: [{ scope: "session", available: true, topics: [] }],
      skillScopes: [{ scope: "profile", available: true }],
      skills: [],
    };
    const publish = vi.fn<ArtifactAuthoringPort["publish"]>(async () => {
      throw new Error("disk full");
    });
    const session = createFakeSession("outcome-session");
    let config: SessionConfig | undefined;
    const workspaceDirectory = join(root, "workspaces");
    const workspace = ArtifactWorkspace.forSession(
      workspaceDirectory,
      "production-writer",
    );
    const service = new CopilotAgentService(
      baseOptions({
        events,
        artifactWorkspaceDirectory: workspaceDirectory,
        artifactAuthoring: { loadContext: async () => context, publish },
        clientFactory: () => ({
          createSession: vi.fn(async (next: SessionConfig) => {
            config = next;
            return session;
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(
      configuration("writer", { skills: [], availableSkills: [updateMemory] }),
    );
    const tool = (name: string) => {
      const found = config?.tools?.find((candidate) => candidate.name === name);
      if (found?.handler === undefined) throw new Error(`missing ${name}`);
      return (args: Record<string, unknown>) =>
        found.handler!(args, {
          sessionId: "outcome-session",
          toolCallId: `${name}-call`,
          toolName: name,
          arguments: args,
        }) as Promise<unknown>;
    };
    const genres = join(workspace.root, "memory/session/genres.md");
    const draftGenres = async (body: string) => {
      await tool("skill")({ skill_name: "update-memory" });
      await writeFile(
        genres,
        `---\nname: genres\ndescription: Genres\n---\n\n${body}\n`,
      );
    };
    const submitForReview = async () => {
      const before = received.length;
      const result = tool("submit_artifact_draft")({ summary: "Genres" });
      await vi.waitFor(() =>
        expect(
          received
            .slice(before)
            .some((event) => event.type === "agent.artifact_review_requested"),
        ).toBe(true),
      );
      const requested = received
        .slice(before)
        .find((event) => event.type === "agent.artifact_review_requested");
      if (requested?.type !== "agent.artifact_review_requested") {
        throw new Error("missing review");
      }
      return { result, request: requested.request };
    };
    const decide = (
      request: { requestId: string; revision: number },
      decision: "approve" | "request_changes" | "discard",
      feedback?: string,
    ) =>
      service.resolveManagedAgentArtifactReview("writer", {
        requestId: request.requestId,
        revision: request.revision,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      });

    await draftGenres("House.");
    const first = await submitForReview();
    await decide(first.request, "request_changes", "Be specific");
    await expect(first.result).resolves.toContain(
      "requested changes: Be specific",
    );
    await writeFile(
      genres,
      "---\nname: genres\ndescription: Genres\n---\n\nDeep house.\n",
    );
    const revised = await submitForReview();
    expect(revised.request.files[0]?.after).toContain("Deep house.");
    await decide(revised.request, "discard");
    await expect(revised.result).resolves.toContain("Nothing was saved");
    await vi.waitFor(() => expect(stat(genres)).rejects.toThrow());

    await draftGenres("Techno.");
    const failing = await submitForReview();
    await expect(decide(failing.request, "approve")).resolves.toMatchObject({
      outcome: "publish_failed",
    });
    await expect(failing.result).resolves.toContain(
      "Publishing failed and nothing was saved: disk full",
    );
    await vi.waitFor(() => expect(stat(genres)).rejects.toThrow());

    await draftGenres("Ambient.");
    const abandoned = await submitForReview();
    await service.stop();
    await expect(abandoned.result).resolves.toContain(
      "The review was cancelled",
    );
    expect(
      received.flatMap((event) =>
        event.type === "agent.artifact_review_completed" ? [event.outcome] : [],
      ),
    ).toEqual([
      "changes_requested",
      "discarded",
      "publish_failed",
      "cancelled",
    ]);
  });

  it("auto-approves memory drafts without user review when enabled for the agent", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const root = await mkdtemp(join(tmpdir(), "ableton-agent-yolo-mem-"));
    const updateMemory = await createSkillDescriptor(
      root,
      "update-memory",
      "# Update memory",
    );
    const context: ArtifactAuthoringContext = {
      memory: [{ scope: "session", available: true, topics: [] }],
      skillScopes: [{ scope: "profile", available: true }],
      skills: [],
    };
    const publish = vi.fn<ArtifactAuthoringPort["publish"]>(async () => ({
      published: [
        {
          scope: "session",
          path: "memory/session/genres.md",
          change: "added",
        },
      ],
    }));
    const session = createFakeSession("yolo-mem-session");
    let config: SessionConfig | undefined;
    const workspaceDirectory = join(root, "workspaces");
    const workspace = ArtifactWorkspace.forSession(
      workspaceDirectory,
      "production-writer",
    );
    const service = new CopilotAgentService(
      baseOptions({
        events,
        artifactWorkspaceDirectory: workspaceDirectory,
        shouldAutoApproveMemory: (instanceId) => instanceId === "writer",
        artifactAuthoring: { loadContext: async () => context, publish },
        clientFactory: () => ({
          createSession: vi.fn(async (next: SessionConfig) => {
            config = next;
            return session;
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(
      configuration("writer", { skills: [], availableSkills: [updateMemory] }),
    );
    const tool = (name: string) => {
      const found = config?.tools?.find((candidate) => candidate.name === name);
      if (found?.handler === undefined) throw new Error(`missing ${name}`);
      return (args: Record<string, unknown>) =>
        found.handler!(args, {
          sessionId: "yolo-mem-session",
          toolCallId: `${name}-call`,
          toolName: name,
          arguments: args,
        }) as Promise<unknown>;
    };

    const genres = join(workspace.root, "memory/session/genres.md");
    await tool("skill")({ skill_name: "update-memory" });
    await writeFile(
      genres,
      "---\nname: genres\ndescription: Genres\n---\n\nBreakbeat.\n",
    );
    const result = await tool("submit_artifact_draft")({
      summary: "Save breakbeat preference",
    });

    expect(result).toContain("Published: added memory/session/genres.md");
    expect(publish).toHaveBeenCalledTimes(1);
    expect(
      received.some(
        (event) => event.type === "agent.artifact_review_requested",
      ),
    ).toBe(false);
    expect(
      received.some(
        (event) =>
          event.type === "agent.artifact_review_completed" &&
          event.outcome === "published",
      ),
    ).toBe(true);
    await service.stop();
  });

  it("offers SDK file tools only when artifact authoring is configured", async () => {
    let config: SessionConfig | undefined;
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession: vi.fn(async (next: SessionConfig) => {
            config = next;
            return createFakeSession("plain-session");
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("plain"));
    for (const name of [
      "view",
      "create",
      "edit",
      "apply_patch",
      "glob",
      "grep",
    ]) {
      expect(config?.availableTools).not.toContain(`builtin:${name}`);
    }
    await expect(
      config!.onPermissionRequest!(
        {
          kind: "write",
          toolCallId: "w",
          intention: "Create",
          fileName: "/tmp/anything.md",
          diff: "",
        } as never,
        { sessionId: "plain-session" },
      ),
    ).resolves.not.toMatchObject({ kind: "approve-once" });
    await service.stop();
  });

  it("captures each approval's actual SDK turn trace at the permission boundary", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    events.subscribe((event) => received.push(event));
    const requestToolApproval = vi.fn<
      NonNullable<CopilotAgentServiceOptions["requestToolApproval"]>
    >(async () => true);
    let sessions = 0;
    let permission: SessionConfig["onPermissionRequest"];
    const service = new CopilotAgentService(
      baseOptions({
        events,
        requestToolApproval,
        runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            const sessionId = `session-${++sessions}`;
            if (sessions === 2) permission = config.onPermissionRequest;
            return createFakeSession(sessionId, {
              onSend: async () => {
                await config.onPermissionRequest?.(
                  {
                    kind: "custom-tool",
                    toolName: "ableton_tracks",
                    toolDescription: "Create track",
                    args: { action: "create", kind: "midi" },
                  },
                  { sessionId },
                );
                return { data: { content: "done" } };
              },
            });
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    try {
      await service.start();
      await service.createManagedAgent(configuration("managed-agent"));
      await service.sendToManagedAgent("managed-agent", "First");
      await service.sendToManagedAgent("managed-agent", "Second");
      const started = received.filter(
        (event) =>
          event.type === "agent.working_update" &&
          event.update.kind === "started",
      );
      const permissions = runtimeEvents.filter(
        (event) => event.type === "agent.permission.requested",
      );
      expect(requestToolApproval).toHaveBeenCalledTimes(2);
      for (const [index, call] of requestToolApproval.mock.calls.entries()) {
        expect(call[0]).toMatchObject({
          agentInstanceId: "managed-agent",
          sdkSessionId: "session-2",
          trace: {
            traceId:
              started[index]?.type === "agent.working_update"
                ? started[index].update.activityId
                : undefined,
            correlationId:
              started[index]?.type === "agent.working_update"
                ? started[index].update.activityId
                : undefined,
            causationId: permissions[index]?.data.permissionId,
          },
        });
      }
      expect(
        requestToolApproval.mock.calls[0]?.[0].trace?.correlationId,
      ).not.toBe(requestToolApproval.mock.calls[1]?.[0].trace?.correlationId);
      await permission?.(
        {
          kind: "custom-tool",
          toolName: "ableton_tracks",
          toolDescription: "Create track",
          args: { action: "create", kind: "midi" },
        },
        { sessionId: "session-2" },
      );
      expect(requestToolApproval.mock.calls[2]?.[0].trace).toBeUndefined();
    } finally {
      await service.stop();
    }
  });

  it("attributes managed-agent approval requests to the originating instance and SDK session", async () => {
    const configs: SessionConfig[] = [];
    const requestToolApproval = vi.fn(async () => true);
    const service = new CopilotAgentService(
      baseOptions({
        requestToolApproval,
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("managed-agent"));

    await expect(
      configs[1]?.onPermissionRequest?.(
        {
          kind: "custom-tool",
          toolName: "ableton_tracks",
          toolDescription: "Create track",
          args: { action: "create", kind: "midi" },
        },
        { sessionId: "session-2" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requestToolApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        agentInstanceId: "managed-agent",
        sdkSessionId: "session-2",
      }),
    );
    await service.stop();
  });

  it("serializes turns per agent instance while allowing cross-session concurrency", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));

    let releaseFirstA: (() => void) | undefined;
    let activeA = 0;
    let activeB = 0;
    let maxActiveA = 0;
    let maxActiveB = 0;
    let activeTotal = 0;
    let maxActiveTotal = 0;

    const defaultSession = createFakeSession("default-session");
    const sessionA = createFakeSession("session-a", {
      history: [
        userMessage("user-1", "Shape the bass", "2026-08-08T00:00:00.000Z"),
        userMessage(
          "automatic-1",
          '<live-event-trigger delivery-id="delivery-1" occurrence-id="occurrence-1">\nQueued pattern1\n</live-event-trigger>',
          "2026-08-08T00:00:02.000Z",
        ),
        assistantMessage(
          "assistant-1",
          "message-1",
          "Done shaping the bass",
          "2026-08-08T00:00:04.000Z",
        ),
      ],
      onSend: async (prompt, emit) => {
        activeA += 1;
        activeTotal += 1;
        maxActiveA = Math.max(maxActiveA, activeA);
        maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
        try {
          emit(assistantDelta(`delta:${prompt}`));
          emit(
            toolStart(`tool-${prompt}`, "ableton_session", {
              action: "inspect",
            }),
          );
          emit(toolComplete(`tool-${prompt}`));
          if (prompt === "A1") {
            await new Promise<void>((resolve) => {
              releaseFirstA = resolve;
            });
          }
          return { data: { content: `A:${prompt}` } };
        } finally {
          activeA -= 1;
          activeTotal -= 1;
        }
      },
    });
    const sessionB = createFakeSession("session-b", {
      onSend: async (prompt) => {
        activeB += 1;
        activeTotal += 1;
        maxActiveB = Math.max(maxActiveB, activeB);
        maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
        try {
          await new Promise((resolve) => setImmediate(resolve));
          return { data: { content: `B:${prompt}` } };
        } finally {
          activeB -= 1;
          activeTotal -= 1;
        }
      },
    });

    const createSession = vi.fn(async (config: SessionConfig) => {
      void config;
      const next = [defaultSession, sessionA, sessionB][
        createSession.mock.calls.length - 1
      ];
      if (next === undefined) throw new Error("unexpected createSession call");
      return next;
    });
    const service = new CopilotAgentService(
      baseOptions({
        events,
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );

    await service.start();
    await service.createManagedAgent(configuration("agent-a"));
    await service.createManagedAgent(configuration("agent-b"));

    const firstA = service.sendToManagedAgent("agent-a", "A1");
    const secondA = service.sendToManagedAgent("agent-a", "A2");
    await vi.waitFor(() => expect(releaseFirstA).toBeDefined());
    const firstB = service.sendToManagedAgent("agent-b", "B1");
    await vi.waitFor(() => expect(maxActiveTotal).toBe(2));
    releaseFirstA!();

    await expect(Promise.all([firstA, secondA, firstB])).resolves.toEqual([
      "A:A1",
      "A:A2",
      "B:B1",
    ]);

    expect(maxActiveA).toBe(1);
    expect(maxActiveB).toBe(1);
    expect(maxActiveTotal).toBe(2);
    expect(sessionA.prompts).toEqual(["A1", "A2"]);
    expect(sessionB.prompts).toEqual(["B1"]);
    await expect(service.getManagedAgentHistory("agent-a")).resolves.toEqual([
      {
        role: "user",
        content: "Shape the bass",
        timestamp: "2026-08-08T00:00:00.000Z",
        eventId: "user-1",
        agentInstanceId: "agent-a",
        sdkSessionId: "session-a",
      },
      {
        role: "assistant",
        content: "Done shaping the bass",
        timestamp: "2026-08-08T00:00:04.000Z",
        eventId: "assistant-1",
        messageId: "message-1",
        agentInstanceId: "agent-a",
        sdkSessionId: "session-a",
      },
    ]);
    expect(received).toContainEqual({
      type: "agent.message_delta",
      content: "delta:A1",
      agentInstanceId: "agent-a",
      sdkSessionId: "session-a",
    });
    expect(received).toContainEqual({
      type: "operation.started",
      operationId: "tool-A1",
      label: "Inspect Ableton session",
      toolName: "ableton_session",
      arguments: { action: "inspect" },
      operationDescriptorId: "session.inspect",
      action: "inspect",
      targetIdentity: {
        domain: "session",
        action: "inspect",
        targetKind: "session",
        targetReferences: [],
      },
      agentInstanceId: "agent-a",
      sdkSessionId: "session-a",
    });
    expect(received).toContainEqual({
      type: "operation.completed",
      operationId: "tool-A1",
      label: "Inspect Ableton session",
      summary: "Inspect Ableton session completed",
      toolName: "ableton_session",
      arguments: { action: "inspect" },
      operationDescriptorId: "session.inspect",
      action: "inspect",
      targetIdentity: {
        domain: "session",
        action: "inspect",
        targetKind: "session",
        targetReferences: [],
      },
      durationMs: 1_000,
      agentInstanceId: "agent-a",
      sdkSessionId: "session-a",
    });

    await service.stop();
  });

  it("formats trigger and included reports once per prompt without leaking musical context", async () => {
    const selection = (trackReference: string) => [
      { trackReference, mode: "playing" as const },
    ];
    const trigger = automaticLiveEvent();
    trigger.listener.projectSelection = selection("trigger");
    const report = (deliveryId: string, sequence: number) => ({
      ...trigger,
      deliveryId,
      occurrence: { ...trigger.occurrence, sequence },
      listener: {
        ...trigger.listener,
        responseMode: "next-prompt" as const,
        projectSelection: selection(deliveryId),
      },
    });
    const reports = [report("excluded", 1), report("included", 2)];
    const signals = [1, 2].map((sequence) => ({
      deliveryId: `signal-${sequence}`,
      projectSelection: selection(`signal-${sequence}`),
      context: {
        assignmentId: "assignment",
        producerId: "source",
        consumer: { kind: "agent-instance", id: "managed" },
        deliveryMode: "next-prompt" as const,
        sequence,
        capturedAt: sequence,
        sourceIdentity: "source",
        content: `observation-${sequence}`,
      },
    }));
    const markDelivered = vi.fn(async () => undefined);
    const markLiveEventContextsDelivered = vi.fn(async () => undefined);
    const previewProjectContext = vi.fn(() => ({
      text: "private note rows",
      status: "partial" as const,
      noteCount: 12,
      clipCount: 2,
      omittedCount: 1,
    }));
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const contexts: string[] = [];
    let sessions = 0;
    const service = new CopilotAgentService(
      baseOptions({
        runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
        preparedContextProvider: {
          getPreparedContext: () => "base",
          previewProjectContext,
        },
        signalContext: {
          provider: {
            getPendingContexts: async () => signals.splice(0),
            markDelivered,
          },
        },
        liveEventContext: {
          maximumContexts: 1,
          provider: {
            getPendingLiveEventContexts: async () =>
              markLiveEventContextsDelivered.mock.calls.length ? [] : reports,
            markLiveEventContextsDelivered,
          },
        },
        clientFactory: () => ({
          createSession: async (config: SessionConfig) => {
            const sessionId = `session-${++sessions}`;
            return createFakeSession(sessionId, {
              onSend: async (prompt) => {
                const result = await config.hooks?.onUserPromptSubmitted?.(
                  {
                    sessionId,
                    timestamp: new Date(),
                    workingDirectory: process.cwd(),
                    prompt,
                  },
                  { sessionId },
                );
                contexts.push(result?.additionalContext ?? "");
                if (prompt === "fail") throw new Error("send failed");
                return { data: { content: prompt } };
              },
            });
          },
          resumeSession: vi.fn(),
          stop: vi.fn(),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("managed"));
    await expect(
      service.sendToManagedAgent(
        "managed",
        "Variation",
        undefined,
        undefined,
        selection("schedule"),
      ),
    ).resolves.toBe("Variation");
    expect(markDelivered).toHaveBeenCalledWith("managed", ["signal-2"]);
    expect(markLiveEventContextsDelivered).toHaveBeenCalledWith("managed", [
      "included",
    ]);
    expect(previewProjectContext).toHaveBeenCalledExactlyOnceWith([
      selection("schedule"),
      selection("signal-2"),
      selection("included"),
    ]);
    expect(contexts[0]).toContain("base");
    expect(contexts[0]).toContain("observation-2");
    expect(contexts[0]).toMatch(/private note rows$/);
    expect(
      runtimeEvents.find(({ type }) => type === "agent.prompt.project_context"),
    ).toMatchObject({
      trace: { deliveryIds: ["signal-2", "included"] },
      data: {
        status: "partial",
        noteCount: 12,
        clipCount: 2,
        omittedCount: 1,
        durationMs: expect.any(Number) as unknown,
      },
    });
    expect(JSON.stringify(runtimeEvents)).not.toContain("private note rows");

    await service.enqueueLiveEventTurn({
      ...trigger,
      contextSnapshot: reports,
    });
    expect(previewProjectContext).toHaveBeenLastCalledWith([
      selection("trigger"),
      selection("included"),
    ]);
    expect(markLiveEventContextsDelivered).toHaveBeenCalledTimes(1);
    await service.sendToManagedAgent("managed", "plain");
    expect(contexts.at(-1)).toBe("base");
    await expect(
      service.sendToManagedAgent(
        "managed",
        "fail",
        undefined,
        undefined,
        selection("failed"),
      ),
    ).rejects.toThrow("send failed");
    await service.sendToManagedAgent("managed", "after failure");
    expect(contexts.at(-1)).toBe("base");
    expect(previewProjectContext).toHaveBeenCalledTimes(3);
    await service.stop();
  });

  it("routes signals by instance, preserves the legacy facade, and cold-reconfigures the same SDK session", async () => {
    const markDelivered = vi.fn(async () => undefined);
    let releaseManaged!: () => void;
    const blockedTurn = new Promise<void>((resolve) => {
      releaseManaged = resolve;
    });

    const defaultSession = createFakeSession("legacy-session", {
      onSend: async (prompt) => ({ data: { content: `legacy:${prompt}` } }),
    });
    let managedConfig: SessionConfig | undefined;
    const submittedContexts: string[] = [];
    const managedSession = createFakeSession("managed-session", {
      abort: async () => {
        releaseManaged();
      },
      onSend: async (prompt) => {
        const submitted = await managedConfig?.hooks?.onUserPromptSubmitted?.(
          {
            sessionId: "managed-session",
            timestamp: new Date(),
            workingDirectory: "/tmp",
            prompt,
          },
          { sessionId: "managed-session" },
        );
        submittedContexts.push(submitted?.additionalContext ?? "");
        if (prompt === "hold") {
          await blockedTurn;
          return undefined;
        }
        return { data: { content: `managed:${prompt}` } };
      },
    });
    const reconfiguredSession = createFakeSession("managed-session", {
      onSend: async (prompt) => ({
        data: { content: `reconfigured:${prompt}` },
      }),
    });

    let latestResumeConfig: ResumeSessionConfig | undefined;
    const stop = vi.fn(async () => undefined);
    const createSession = vi.fn(async (config: SessionConfig) => {
      const next = [defaultSession, managedSession][
        createSession.mock.calls.length - 1
      ];
      if (next === undefined) throw new Error("unexpected createSession call");
      if (next === managedSession) managedConfig = config;
      return next;
    });
    const resumeSession = vi.fn(
      async (sessionId: string, config: ResumeSessionConfig) => {
        latestResumeConfig = config;
        expect(sessionId).toBe("managed-session");
        return reconfiguredSession;
      },
    );
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const getPreparedContext = vi.fn(
      (agentInstanceId: string, listener?: AgentEventListener) =>
        [
          `prepared:${agentInstanceId}:${listener?.id ?? "default"}`,
          '{"projectRevision":7,"freshness":"stale","identityPolicy":"guarded-exact-reference"}',
        ].join("\n"),
    );
    const service = new CopilotAgentService(
      baseOptions({
        runtimeObserver: {
          enqueue: (event) => runtimeEvents.push(event),
        },
        signalContext: {
          provider: {
            getPendingContexts: async () => [],
            markDelivered,
          },
        },
        preparedContextProvider: { getPreparedContext },
        clientFactory: () => ({
          createSession,
          resumeSession,
          stop,
        }),
      }),
    );

    await service.start();
    expect(service.sessionId).toBe("legacy-session");
    await expect(service.send("legacy")).resolves.toBe("legacy:legacy");

    const initial = configuration("managed", {
      label: "Managed Agent",
      description: "Initial managed session",
      systemPrompt: "Initial managed prompt",
      resolvedTools: ["ableton_session"],
      resolvedOperations: ["session.inspect"],
    });
    await expect(service.createManagedAgent(initial)).resolves.toBe(
      "managed-session",
    );
    expect(service.getManagedAgentSessionId("managed")).toBe("managed-session");

    const pendingTurn = service.sendToManagedAgent("managed", "hold");
    const busy = service.pendingAgentTurns("managed");
    expect(busy).toBeDefined();
    await new Promise((resolve) => setImmediate(resolve));
    await expect(service.cancelManagedAgent("managed")).resolves.toBe(true);
    await expect(service.cancel()).resolves.toBe(false);
    await expect(pendingTurn).rejects.toThrow("without an assistant response");
    await busy;
    expect(service.pendingAgentTurns("managed")).toBeUndefined();

    const automatic = {
      deliveryId: "delivery-1",
      context: {
        assignmentId: "assignment-1",
        producerId: "producer-1",
        consumer: { kind: "agent-instance", id: "managed" },
        deliveryMode: "automatic-action",
        sequence: 1,
        capturedAt: 1_750_000_000_000,
        sourceIdentity: "Producer [managed]",
        content: "Kick on beat one",
      },
      usageInstruction: "Apply the observation safely.",
    } satisfies SignalTurnRequest;
    await expect(service.enqueueSignalTurn(automatic)).resolves.toContain(
      "Internal signal event",
    );
    expect(markDelivered).toHaveBeenCalledWith("managed", ["delivery-1"]);
    expect(managedSession.prompts.at(-1)).toContain("Internal signal event");

    const liveEventTurn = {
      deliveryId: "live-delivery-1",
      agentInstanceId: "managed",
      listener: {
        id: "event-listener.00000000-0000-4000-8000-000000000001",
        eventId: "live-event.00000000-0000-4000-8000-000000000001",
        enabled: true,
        responseMode: "automatic",
        messagePrefix: "Check the launch.",
      },
      occurrence: {
        occurrenceId: "00000000-0000-4000-8000-000000000003",
        eventId: "live-event.00000000-0000-4000-8000-000000000001",
        kind: "track.playing_clip_changed",
        sequence: 3,
        projectRevision: 8,
        observedAt: "2026-08-29T18:00:03.000Z",
        target: {
          trackReference: trackAReference,
          track: { name: "Keys" },
        },
        summary: "Keys started clip 1.",
        current: { state: "session-clip", slotIndex: 0 },
      },
    } satisfies LiveEventTurnRequest;
    await expect(
      service.enqueueLiveEventTurn(liveEventTurn),
    ).resolves.toContain('"slotIndex":0');
    expect(managedSession.prompts.at(-1)).toContain(
      'Check the launch.\n{"occurrenceId"',
    );
    expect(managedSession.prompts.at(-1)).not.toContain("Internal Live event");
    expect(managedSession.prompts.at(-1)).not.toContain(
      '"identityPolicy":"guarded-exact-reference"',
    );
    expect(getPreparedContext).toHaveBeenCalledWith(
      "managed",
      liveEventTurn.listener,
    );
    expect(submittedContexts.at(-1)).toContain(
      AUTOMATIC_LIVE_EVENT_IDENTITY_GUIDANCE,
    );
    expect(
      submittedContexts
        .slice(0, -1)
        .every(
          (context) =>
            !context.includes(AUTOMATIC_LIVE_EVENT_IDENTITY_GUIDANCE),
        ),
    ).toBe(true);
    const outputTurn = runtimeEvents.find(
      (event) =>
        event.type === "agent.turn.started" &&
        event.data.origin === "output.automatic",
    );
    expect(outputTurn?.trace).toMatchObject({
      traceId: "assignment-1",
      occurrenceIds: ["assignment-1"],
      deliveryIds: ["delivery-1"],
    });
    const liveEventRuntimeTurn = runtimeEvents.find(
      (event) =>
        event.type === "agent.turn.started" &&
        event.data.origin === "live-event.automatic",
    );
    expect(liveEventRuntimeTurn?.trace).toMatchObject({
      traceId: "00000000-0000-4000-8000-000000000003",
      occurrenceIds: ["00000000-0000-4000-8000-000000000003"],
      deliveryIds: ["live-delivery-1"],
    });
    expect(defaultSession.prompts).toEqual(["legacy"]);

    const updated = configuration("managed", {
      definitionName: "managed-updated",
      label: "Updated Managed Agent",
      description: "Updated managed session",
      systemPrompt: "Updated managed prompt",
      resolvedTools: ["ableton_session", "ableton_tracks"],
      resolvedOperations: ["session.inspect", "tracks.create"],
      skills: ["mix-balance"],
      availableSkills: [skillDescriptor("mix-balance")],
    });
    await service.reconfigureManagedAgent(updated);
    const updatedSnapshot = runtimeEvents
      .filter((event) => event.type === "agent.session.configuration")
      .at(-1)?.data;
    expect(updatedSnapshot).toMatchObject({
      customAgentPrompt: "Updated managed prompt",
    });
    expect(JSON.stringify(updatedSnapshot?.skills)).toContain(
      `"fingerprint":"${"a".repeat(64)}"`,
    );
    expect(JSON.stringify(updatedSnapshot?.tools)).toContain(
      '"name":"ableton_tracks"',
    );

    expect(managedSession.disconnect).toHaveBeenCalledOnce();
    expect(service.getManagedAgentSessionId("managed")).toBe("managed-session");
    expect(resumeSession).toHaveBeenCalledOnce();
    expect(latestResumeConfig?.agent).toBe("managed-updated");
    expect(latestResumeConfig?.availableTools).toEqual([
      "custom:ableton_session",
      "custom:ableton_tracks",
      "custom:set_sql_search",
      "custom:read_plan",
      "custom:write_plan",
      "custom:skill",
      "builtin:ask_user",
      "builtin:exit_plan_mode",
    ]);
    expect(latestResumeConfig?.customAgents).toEqual([
      {
        name: "managed-updated",
        displayName: "Updated Managed Agent",
        description: "Updated managed session",
        prompt:
          "Updated managed prompt\n\nFor questions about prior Live Sets, saves, devices, clips, or agent trajectories, use set_sql_search against the local read-only Set History views. Treat it as historical evidence and inspect the current Live Set before acting.",
        infer: false,
      },
    ]);
    expect(latestResumeConfig).not.toHaveProperty("skillDirectories");
    expect(latestResumeConfig?.systemMessage?.content).toContain(
      "name: mix-balance",
    );
    await expect(service.send("still legacy")).resolves.toBe(
      "legacy:still legacy",
    );

    await service.stop();
    expect(stop).toHaveBeenCalledOnce();
  });
});

it("forwards plan mode and resolves only the owning pending plan request", async () => {
  const events = new InMemoryEventPublisher();
  const received: AppEvent[] = [];
  const runtimeEvents: AgentRuntimeEvent[] = [];
  events.subscribe((event) => received.push(event));
  let managedConfig: SessionConfig | undefined;
  const defaultSession = createFakeSession("default-session");
  const managedSession = createFakeSession("managed-session");
  const createSession = vi
    .fn()
    .mockResolvedValueOnce(defaultSession)
    .mockImplementationOnce(async (config: SessionConfig) => {
      managedConfig = config;
      return managedSession;
    });
  const service = new CopilotAgentService(
    baseOptions({
      events,
      runtimeObserver: {
        enqueue: (event) => runtimeEvents.push(event),
      },
      clientFactory: () => ({
        createSession,
        resumeSession: vi.fn(async () => {
          throw new Error("resume not expected");
        }),
        stop: vi.fn(async () => undefined),
      }),
    }),
  );

  await service.start();
  await service.createManagedAgent(configuration("managed"));
  await service.sendToManagedAgent("managed", "Draft an arrangement", "plan");

  expect(managedSession.messages).toContainEqual({
    prompt: `Draft an arrangement\n\n${PLAN_REMINDER}`,
    agentMode: "plan",
  });
  expect(
    runtimeEvents.find((event) => event.type === "agent.turn.started")?.data,
  ).toMatchObject({
    prompt: `Draft an arrangement\n\n${PLAN_REMINDER}`,
    agentMode: "plan",
    planReminderApplied: true,
    planReminderVersion: PLAN_REMINDER_VERSION,
  });

  managedSession.emit({
    type: "session.mode_changed",
    id: "mode-event",
    parentId: null,
    timestamp: "2026-08-08T00:00:00.000Z",
    data: { previousMode: "interactive", newMode: "plan" },
  } as unknown as SessionEvent);
  expect(received).toContainEqual({
    type: "agent.mode_changed",
    previousMode: "interactive",
    mode: "plan",
    agentInstanceId: "managed",
    sdkSessionId: "managed-session",
  });
  await expect(
    service.resolveManagedAgentPlan("managed", {
      requestId: "unknown-request",
      approved: false,
    }),
  ).resolves.toBe(false);

  const plan = await service.writeManagedAgentPlan("managed", {
    content: "# Plan\n\nInspect, then arrange.",
  });
  if (!plan.exists) throw new Error("Expected plan artifact");

  const directResult = managedConfig?.onExitPlanModeRequest?.(
    {
      summary: "Direct arrangement plan",
      planContent: "# Plan\n\nInspect, then arrange.",
      recommendedAction: "autopilot",
      actions: ["interactive", "autopilot", "exit_only"],
    },
    { sessionId: "managed-session" },
  );
  expect(directResult).toBeDefined();
  await vi.waitFor(() =>
    expect(
      received.filter(
        (event) =>
          event.type === "agent.plan_approval_requested" &&
          event.request.summary === "Direct arrangement plan",
      ),
    ).toHaveLength(1),
  );
  const directRequest = received.find(
    (event) =>
      event.type === "agent.plan_approval_requested" &&
      event.request.summary === "Direct arrangement plan",
  );
  if (directRequest?.type !== "agent.plan_approval_requested") {
    throw new Error("Direct plan request was not published");
  }
  await expect(
    service.resolveManagedAgentPlan("managed", {
      requestId: directRequest.request.requestId,
      approved: true,
      planRevision: plan.revision,
      selectedAction: "interactive",
    }),
  ).resolves.toBe(true);
  await expect(directResult).resolves.toEqual({
    approved: true,
    selectedAction: "interactive",
  });
  expect(received).toContainEqual({
    type: "agent.plan_approval_completed",
    requestId: directRequest.request.requestId,
    approved: true,
    selectedAction: "interactive",
    agentInstanceId: "managed",
    sdkSessionId: "managed-session",
  });
});

it("bounds plan approval payloads and settles a pending managed request on cancellation", async () => {
  const turn = deferred<void>();
  const events = new InMemoryEventPublisher();
  const received: AppEvent[] = [];
  const runtimeEvents: AgentRuntimeEvent[] = [];
  events.subscribe((event) => received.push(event));
  let managedConfig: SessionConfig | undefined;
  const managedSession = createFakeSession("managed-session", {
    onSend: async () => {
      await turn.promise;
      return { data: { content: "cancelled turn settled" } };
    },
  });
  const createSession = vi
    .fn()
    .mockResolvedValueOnce(createFakeSession("default-session"))
    .mockImplementationOnce(async (config: SessionConfig) => {
      managedConfig = config;
      return managedSession;
    });
  const service = new CopilotAgentService(
    baseOptions({
      events,
      turnTimeoutMs: 600_000,
      runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
      clientFactory: () => ({
        createSession,
        resumeSession: vi.fn(async () => {
          throw new Error("resume not expected");
        }),
        stop: vi.fn(async () => undefined),
      }),
    }),
  );

  await service.start();
  await service.createManagedAgent(configuration("managed"));
  const response = service.sendToManagedAgent(
    "managed",
    "Prepare a bounded plan",
    "plan",
  );
  await vi.waitFor(() => expect(managedSession.send).toHaveBeenCalled());
  const plan = await service.writeManagedAgentPlan("managed", {
    content: "p".repeat(100_000),
  });
  if (!plan.exists) throw new Error("Expected plan artifact");
  const exitRequest = managedConfig?.onExitPlanModeRequest?.(
    {
      summary: "s".repeat(9_000),
      planContent: "p".repeat(110_000),
      recommendedAction: "interactive",
      actions: ["interactive", "exit_only"],
    },
    { sessionId: "managed-session" },
  );
  await vi.waitFor(() =>
    expect(
      received.some((event) => event.type === "agent.plan_approval_requested"),
    ).toBe(true),
  );
  const approval = received.find(
    (event) => event.type === "agent.plan_approval_requested",
  );
  if (approval?.type !== "agent.plan_approval_requested") {
    throw new Error("Plan approval was not published");
  }
  expect(approval.request.summary).toHaveLength(8_192);
  expect(approval.request.planContent).toHaveLength(100_000);

  await expect(service.cancelManagedAgent("managed")).resolves.toBe(true);
  const started = runtimeEvents.find(
    (event) => event.type === "agent.turn.started",
  );
  expect(started?.data.queuedAt).toBeTypeOf("string");
  expect(
    runtimeEvents.find((event) => event.type === "agent.turn.cancelled"),
  ).toMatchObject({
    sessionId: started?.sessionId,
    trace: { turnId: started?.trace?.turnId },
    data: { queuedAt: started?.data.queuedAt },
  });
  await expect(exitRequest).resolves.toEqual({ approved: false });
  expect(managedSession.abort).toHaveBeenCalledOnce();
  expect(received).toContainEqual({
    type: "agent.plan_approval_completed",
    requestId: approval.request.requestId,
    approved: false,
    agentInstanceId: "managed",
    sdkSessionId: "managed-session",
  });
  expect(
    runtimeEvents.find(
      (event) => event.type === "agent.plan.resolution.cancelled",
    ),
  ).toMatchObject({
    sessionId: "managed-session",
    agentInstanceId: "managed",
    data: {
      requestId: approval.request.requestId,
      reason: "user_cancelled",
    },
  });
  expect(
    runtimeEvents.find(
      (event) =>
        event.type === "agent.turn.timeout.paused" &&
        event.data.reason === "plan_approval",
    ),
  ).toMatchObject({
    sessionId: "managed-session",
    agentInstanceId: "managed",
  });
  expect(
    runtimeEvents.find(
      (event) =>
        event.type === "agent.turn.timeout.cancelled" &&
        event.data.reason === "plan_approval",
    ),
  ).toMatchObject({
    sessionId: "managed-session",
    agentInstanceId: "managed",
    data: {
      cancellationReason: "user_cancelled",
      pendingHumanGateCount: 0,
    },
  });
  await expect(
    service.resolveManagedAgentPlan("managed", {
      requestId: approval.request.requestId,
      approved: true,
      selectedAction: "interactive",
    }),
  ).resolves.toBe(false);

  turn.resolve();
  await expect(response).resolves.toBe("cancelled turn settled");
  await service.stop();
});

it("always exposes bounded planning controls across empty and deduplicated agent tool lists", async () => {
  const sessions = [
    createFakeSession("default-session"),
    createFakeSession("empty-session"),
    createFakeSession("deduplicated-session"),
  ];
  const configs: SessionConfig[] = [];
  const createSession = vi.fn(async (config: SessionConfig) => {
    configs.push(config);
    const session = sessions[configs.length - 1];
    if (session === undefined) throw new Error("unexpected createSession call");
    return session;
  });
  const service = new CopilotAgentService(
    baseOptions({
      clientFactory: () => ({
        createSession,
        resumeSession: vi.fn(async () => {
          throw new Error("resume not expected");
        }),
        stop: vi.fn(async () => undefined),
      }),
    }),
  );

  await service.start();
  await service.createManagedAgent(
    configuration("empty", { resolvedTools: [], resolvedOperations: [] }),
  );
  await service.createManagedAgent(
    configuration("deduplicated", {
      resolvedTools: ["custom:ableton_session", "ableton_session"],
      resolvedOperations: ["session.inspect"],
    }),
  );

  expect(configs[1]?.availableTools).toEqual([
    "custom:set_sql_search",
    "custom:read_plan",
    "custom:write_plan",
    "builtin:ask_user",
    "builtin:exit_plan_mode",
  ]);
  expect(configs[1]?.customAgents?.[0]).not.toHaveProperty("tools");
  expect(configs[2]?.availableTools).toEqual([
    "custom:ableton_session",
    "custom:set_sql_search",
    "custom:read_plan",
    "custom:write_plan",
    "builtin:ask_user",
    "builtin:exit_plan_mode",
  ]);
  expect(configs[2]?.customAgents?.[0]).not.toHaveProperty("tools");
  for (const config of configs) {
    expect(config.largeOutput?.enabled).toBe(true);
    expect(config.largeOutput?.maxSizeBytes).toBe(64 * 1024);
    expect(config.largeOutput?.outputDirectory).toContain("tool-output");
    expect(config.availableTools).toContain("builtin:ask_user");
    expect(config.availableTools).not.toContain("builtin:task");
    expect(config.availableTools).not.toContain("builtin:task_complete");
    expect(config.availableTools).not.toContain("builtin:skill");
    expect(config.customAgents?.[0]).not.toHaveProperty("tools");
  }

  await service.stop();
});

it("configures profile-owned spill output and gates bash to read-only spill inspection", async () => {
  const root = await mkdtemp(join(tmpdir(), "ableton-agent-shell-"));
  const largeOutputDirectory = join(root, "copilot", "tool-output");
  const configs: SessionConfig[] = [];
  const runtimeEvents: AgentRuntimeEvent[] = [];
  const events = new InMemoryEventPublisher();
  const received: AppEvent[] = [];
  events.subscribe((event) => received.push(event));
  const shellSession = createFakeSession("shell-session");
  const service = new CopilotAgentService(
    baseOptions({
      events,
      largeOutputDirectory,
      runtimeObserver: {
        enqueue: (event) => runtimeEvents.push(event),
      },
      clientFactory: () => ({
        createSession: vi.fn(async (config: SessionConfig) => {
          configs.push(config);
          return shellSession;
        }),
        resumeSession: vi.fn(async () => {
          throw new Error("resume not expected");
        }),
        stop: vi.fn(async () => undefined),
      }),
    }),
  );
  try {
    await service.start();
    const spillFile = join(
      largeOutputDirectory,
      "123-copilot-tool-output-abcdef0123456789.txt",
    );
    await writeFile(spillFile, '{"pads":[]}\n');
    const fullCommandText = `jq '.pads | length' '${spillFile}'`;
    const request = {
      kind: "shell",
      canOfferSessionApproval: false,
      commands: [{ identifier: fullCommandText, readOnly: false }],
      commandSegments: [
        {
          identifier: "jq",
          fullCommandText,
        },
      ],
      fullCommandText,
      hasWriteFileRedirection: false,
      intention: "Inspect spilled JSON",
      possiblePaths: [],
      possibleUrls: [],
    } satisfies Extract<PermissionRequest, { kind: "shell" }>;
    expect(configs[0]?.largeOutput).toEqual({
      enabled: true,
      maxSizeBytes: 64 * 1024,
      outputDirectory: largeOutputDirectory,
    });
    expect(configs[0]?.workingDirectory).toBe(largeOutputDirectory);
    expect(
      runtimeEvents
        .filter((event) => event.type.startsWith("agent.large_output_storage."))
        .map((event) => event.type),
    ).toEqual([
      "agent.large_output_storage.queued",
      "agent.large_output_storage.started",
      "agent.large_output_storage.completed",
    ]);
    await expect(
      configs[0]?.onPermissionRequest?.(request, {
        sessionId: "shell-session",
      }),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(
      runtimeEvents.find(
        (event) =>
          event.type === "agent.permission.completed" &&
          (event.data.shellPolicy as { stage?: string } | undefined)?.stage ===
            "approved",
      )?.data.shellPolicy,
    ).toMatchObject({
      stage: "approved",
      commandIdentifiers: ["jq"],
      commandCount: 1,
      segmentCount: 1,
      fileOperandCount: 1,
      sdkCommandSummaryDisagrees: true,
      sdkPathSummaryDisagrees: true,
    });
    await expect(
      configs[0]?.onPermissionRequest?.(
        {
          ...request,
          commands: [{ identifier: "rm", readOnly: false }],
          commandSegments: [
            { identifier: "rm", fullCommandText: `rm '${spillFile}'` },
          ],
          fullCommandText: `rm '${spillFile}'`,
        },
        { sessionId: "shell-session" },
      ),
    ).resolves.toMatchObject({ kind: "reject" });

    const deniedCommand = `tail -n +32 '${spillFile}'`;
    const denial = await configs[0]?.onPermissionRequest?.(
      {
        ...request,
        toolCallId: "shell-denied",
        commands: [{ identifier: deniedCommand, readOnly: false }],
        commandSegments: [
          { identifier: "tail", fullCommandText: deniedCommand },
        ],
        fullCommandText: deniedCommand,
      },
      { sessionId: "shell-session" },
    );
    expect(denial?.kind).toBe("reject");
    if (denial?.kind !== "reject") {
      throw new Error("Expected a rejected shell request");
    }
    expect(denial.feedback).toContain("reads through end-of-file");
    shellSession.emit(
      toolStart("shell-denied", "bash", {
        command: deniedCommand,
        authorization: "Bearer never-persist-this",
      }),
    );
    shellSession.emit({
      type: "tool.execution_complete",
      id: "complete-shell-denied",
      parentId: null,
      timestamp: "2026-08-08T00:00:03.000Z",
      data: {
        toolCallId: "shell-denied",
        success: false,
        error: {
          code: "denied",
          message:
            "The user rejected this tool call. User feedback: The requested shell syntax or arguments are not allowed.",
        },
      },
    });

    const failed = received.find(
      (event) =>
        event.type === "operation.failed" &&
        event.operationId === "shell-denied",
    );
    expect(failed).toMatchObject({
      type: "operation.failed",
      code: "shell_policy_blocked",
      message: "Blocked by shell safety policy",
      failureSource: "application_policy",
      details: {
        shellPolicy: { stage: "unbounded_output" },
      },
    });
    expect(
      failed?.type === "operation.failed" ? failed.recovery : undefined,
    ).toContain("reads through end-of-file");
    expect(JSON.stringify(received)).not.toContain(
      "The user rejected this tool call",
    );
    expect(JSON.stringify(received)).not.toContain("never-persist-this");
  } finally {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { name: "supported", support: { supported: true }, sandboxed: true },
  {
    name: "unsupported",
    support: { supported: false, reason: "seatbelt unavailable" },
    sandboxed: false,
  },
  { name: "probe failure", support: new Error("rpc down"), sandboxed: false },
  { name: "unreported", support: undefined, sandboxed: false },
])(
  "sandboxes bash for scratch computation only when the host supports it ($name)",
  async ({ support, sandboxed }) => {
    const root = await mkdtemp(join(tmpdir(), "ableton-agent-sandbox-"));
    const largeOutputDirectory = join(root, "copilot", "tool-output");
    const configs: SessionConfig[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const getSandboxHostSupport = vi.fn(async () => {
      if (support instanceof Error) throw support;
      return support as { supported: boolean; reason?: string };
    });
    const service = new CopilotAgentService(
      baseOptions({
        largeOutputDirectory,
        runtimeObserver: { enqueue: (event) => runtimeEvents.push(event) },
        clientFactory: () => ({
          createSession: vi.fn(async (config: SessionConfig) => {
            configs.push(config);
            return createFakeSession(`session-${configs.length}`);
          }),
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          ...(support === undefined ? {} : { getSandboxHostSupport }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    try {
      await service.start();
      await service.createManagedAgent(
        configuration("composer", {
          resolvedTools: ["ableton_session", "bash"],
          skills: [],
        }),
      );
      const config = configs.at(-1)!;
      const prompt = config.customAgents?.[0]?.prompt ?? "";
      const python = `python3 -c "import json; print(json.dumps([60, 64, 67]))" > notes.json`;
      const request = {
        kind: "shell",
        toolCallId: "shell-python",
        canOfferSessionApproval: false,
        commands: [{ identifier: "python3", readOnly: false }],
        commandSegments: [{ identifier: "python3", fullCommandText: python }],
        fullCommandText: python,
        hasWriteFileRedirection: true,
        intention: "Generate MIDI note data",
        possiblePaths: ["notes.json"],
        possibleUrls: [],
      } satisfies Extract<PermissionRequest, { kind: "shell" }>;
      const decide = (
        overrides: Partial<Extract<PermissionRequest, { kind: "shell" }>>,
      ) =>
        config.onPermissionRequest?.(
          { ...request, ...overrides },
          { sessionId: "session-2" },
        );

      if (sandboxed) {
        expect(config.sandboxConfig).toEqual({
          enabled: true,
          allowBypass: false,
          userPolicy: {
            filesystem: {
              deniedPaths: expect.arrayContaining<unknown>([
                expect.stringMatching(/credentials$/),
                expect.stringMatching(/observability$/),
                expect.stringMatching(/\.ssh$/),
              ]) as unknown,
            },
            network: { allowOutbound: false, allowLocalNetwork: false },
            seatbelt: { keychainAccess: false },
          },
        });
        expect(prompt).toContain("runs inside an OS sandbox");
        await expect(decide({})).resolves.toEqual({ kind: "approve-once" });
        await expect(
          decide({ requestSandboxBypass: true }),
        ).resolves.toMatchObject({ kind: "reject" });
        await expect(
          decide({ requestSandboxPermissive: true }),
        ).resolves.toMatchObject({ kind: "reject" });
        await expect(
          decide({ possibleUrls: [{ url: "https://example.com" }] }),
        ).resolves.toMatchObject({ kind: "reject" });
      } else {
        expect(config).not.toHaveProperty("sandboxConfig");
        expect(prompt).toContain("restricted to bounded, read-only inspection");
        await expect(decide({})).resolves.toMatchObject({ kind: "reject" });
      }
      expect(
        runtimeEvents.find(
          (event) =>
            event.type === "agent.permission.completed" &&
            event.data.permissionId !== undefined &&
            (event.data.shellPolicy as { sandboxed?: boolean } | undefined) !==
              undefined,
        )?.data.shellPolicy,
      ).toMatchObject({
        sandboxed,
        stage: sandboxed ? "sandboxed" : "write_redirection",
      });
      expect(
        runtimeEvents
          .filter((event) => event.type.startsWith("agent.shell_sandbox."))
          .map((event) => event.type),
      ).toEqual([
        "agent.shell_sandbox.queued",
        "agent.shell_sandbox.started",
        support instanceof Error
          ? "agent.shell_sandbox.failed"
          : "agent.shell_sandbox.completed",
      ]);
    } finally {
      await service.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("directs memory edits to the native editor even with a writable shell workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "ableton-agent-sandbox-"));
  const workspaceDirectory = join(root, "workspaces");
  let config: SessionConfig | undefined;
  const service = new CopilotAgentService(
    baseOptions({
      largeOutputDirectory: join(root, "copilot", "tool-output"),
      artifactWorkspaceDirectory: workspaceDirectory,
      artifactAuthoring: {
        loadContext: async () => ({ memory: [], skillScopes: [], skills: [] }),
        publish: async () => ({ published: [] }),
      },
      clientFactory: () => ({
        createSession: vi.fn(async (next: SessionConfig) => {
          config = next;
          return createFakeSession("sandboxed-authoring");
        }),
        resumeSession: vi.fn(async () => {
          throw new Error("resume not expected");
        }),
        getSandboxHostSupport: vi.fn(async () => ({ supported: true })),
        stop: vi.fn(async () => undefined),
      }),
    }),
  );
  try {
    await service.start();
    await service.createManagedAgent(
      configuration("writer", { resolvedTools: ["bash"], skills: [] }),
    );
    const workspaceRoot = ArtifactWorkspace.forSession(
      workspaceDirectory,
      "production-writer",
    ).root;
    expect(
      config?.sandboxConfig?.userPolicy?.filesystem?.readwritePaths,
    ).toEqual([workspaceRoot]);
    expect(config?.customAgents?.[0]?.prompt ?? "").toContain("apply_patch");
  } finally {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("blocks plan-mode mutations until interactive approval", async () => {
  const turn = deferred<void>();
  const events = new InMemoryEventPublisher();
  const received: AppEvent[] = [];
  events.subscribe((event) => received.push(event));
  const createTrack = vi.fn(async () => ({
    beforeTrackCount: 0,
    afterTrackCount: 1,
    track: {
      reference: "track-1",
      index: 0,
      name: "Approved track",
      kind: "midi" as const,
    },
    verified: true as const,
  }));
  let managedConfig: SessionConfig | undefined;
  const managedSession = createFakeSession("managed-session", {
    onSend: async () => {
      await turn.promise;
      return { data: { content: "done" } };
    },
  });
  const createSession = vi
    .fn()
    .mockResolvedValueOnce(createFakeSession("default-session"))
    .mockImplementationOnce(async (config: SessionConfig) => {
      managedConfig = config;
      return managedSession;
    });
  const service = new CopilotAgentService(
    baseOptions({
      events,
      getAbletonStatus: async () =>
        ({
          state: "connected",
          liveSetId: "project-1",
          liveSetName: "Test Set",
          saved: true,
        }) as never,
      createTrack,
      clientFactory: () => ({
        createSession,
        resumeSession: vi.fn(async () => {
          throw new Error("resume not expected");
        }),
        stop: vi.fn(async () => undefined),
      }),
    }),
  );

  await service.start();
  await service.createManagedAgent(configuration("managed"));
  const response = service.sendToManagedAgent(
    "managed",
    "Plan a new MIDI track",
    "plan",
  );
  await vi.waitFor(() => expect(managedSession.send).toHaveBeenCalled());
  const create = managedConfig?.tools?.find(
    ({ name }) => name === "ableton_tracks",
  );
  const inspect = managedConfig?.tools?.find(
    ({ name }) => name === "ableton_session",
  );
  const invocation = {
    sessionId: "managed-session",
    toolCallId: "tool-1",
    toolName: "ableton_tracks",
    arguments: {},
  };

  await expect(
    inspect?.handler?.({ action: "inspect" }, invocation),
  ).resolves.toBeDefined();
  expect(
    managedConfig?.hooks?.onPreToolUse?.(
      {
        sessionId: "managed-session",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "exit_plan_mode",
        toolArgs: {
          summary: "Create the approved track",
          planContent: "Create one MIDI track.",
        },
      },
      { sessionId: "managed-session" },
    ),
  ).toBeUndefined();
  await expect(
    create?.handler?.(
      { action: "create", kind: "midi", name: "Must not exist yet" },
      invocation,
    ),
  ).rejects.toMatchObject({ code: "plan_mode_read_only" });
  expect(createTrack).not.toHaveBeenCalled();

  const plan = await service.writeManagedAgentPlan("managed", {
    content: "# Plan\n\nCreate one MIDI track.",
  });
  if (!plan.exists) throw new Error("Expected plan artifact");

  const exitRequest = managedConfig?.onExitPlanModeRequest?.(
    {
      summary: "Create the approved track",
      planContent: "# Plan\n\nCreate one MIDI track.",
      recommendedAction: "interactive",
      actions: ["interactive", "exit_only"],
    },
    { sessionId: "managed-session" },
  );
  await vi.waitFor(() =>
    expect(
      received.some((event) => event.type === "agent.plan_approval_requested"),
    ).toBe(true),
  );
  const approval = received.find(
    (event) => event.type === "agent.plan_approval_requested",
  );
  if (approval?.type !== "agent.plan_approval_requested") {
    throw new Error("Plan approval was not published");
  }
  await expect(
    service.resolveManagedAgentPlan("managed", {
      requestId: approval.request.requestId,
      approved: true,
      planRevision: plan.revision,
      selectedAction: "interactive",
    }),
  ).resolves.toBe(true);
  await expect(exitRequest).resolves.toEqual({
    approved: true,
    selectedAction: "interactive",
  });
  await expect(
    create?.handler?.(
      { action: "create", kind: "midi", name: "Approved track" },
      invocation,
    ),
  ).resolves.toMatchObject({ verified: true });
  expect(createTrack).toHaveBeenCalledOnce();

  turn.resolve();
  await expect(response).resolves.toBe("done");
  await service.stop();
});

function automaticLiveEvent(
  occurrenceId = "00000000-0000-4000-8000-000000000101",
): LiveEventTurnRequest {
  return {
    deliveryId: `delivery-${occurrenceId}`,
    agentInstanceId: "managed",
    listener: {
      id: "event-listener.00000000-0000-4000-8000-000000000001",
      eventId: "live-event.00000000-0000-4000-8000-000000000001",
      enabled: true,
      responseMode: "automatic",
      messagePrefix: "Check the launch.",
    },
    occurrence: {
      occurrenceId,
      eventId: "live-event.00000000-0000-4000-8000-000000000001",
      kind: "track.triggered_clip_changed",
      sequence: 1,
      observedAt: "2026-08-30T20:00:00.000Z",
      target: {
        trackReference: trackAReference,
        track: { name: "Lead drum" },
      },
      summary: "Queued pattern2 in scene 2",
      current: { state: "session-clip", slotIndex: 1, clipName: "pattern2" },
    },
  };
}

describe("CopilotAgentService model selection", () => {
  it("shows the SDK's preferred model before its first turn without setting a model", async () => {
    const session = createFakeSession("chat");
    vi.spyOn(session.rpc.model, "getCurrent").mockResolvedValue({});
    vi.spyOn(session.rpc.model, "list").mockResolvedValue({
      list: [{ id: "preferred" }, { id: "other" }],
    });
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession: async () => session,
          resumeSession: async () => session,
          stop: async () => {},
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("drums"));
    expect(await service.getManagedAgentModel("drums")).toBe("preferred");
    expect(session.setModel).not.toHaveBeenCalled();
    expect(session.send).not.toHaveBeenCalled();
    await service.stop();
  });
  it.each([
    "success",
    "empty",
    "compaction failure",
    "switch failure",
    "cancel",
  ] as const)("hands a chat to a new model: %s", async (outcome) => {
    const targetModel = modelInfo("model-b");
    if (outcome === "success") delete targetModel.policy;
    const session = createFakeSession("chat", {
      history:
        outcome === "empty"
          ? []
          : [
              userMessage(
                "previous",
                "Remember the drum track.",
                new Date().toISOString(),
              ),
            ],
    });
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession: async () => session,
          resumeSession: async () => session,
          listModels: async () => [targetModel],
          stop: async () => {},
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("drums"));
    const { compact } = session.rpc.history;
    if (outcome === "compaction failure")
      compact.mockResolvedValueOnce({ success: false });
    if (outcome === "switch failure")
      session.setModel.mockRejectedValueOnce(new Error("not available"));
    if (outcome === "cancel")
      compact.mockImplementationOnce(async () => {
        await service.cancelManagedAgent("drums");
        return { success: true };
      });
    const applied = vi.fn(async () => {});
    const send = () =>
      service.sendToManagedAgent("drums", "Which track?", "interactive", {
        model: "model-b",
        applied,
      });
    if (outcome === "success" || outcome === "empty") {
      await send();
      if (outcome === "empty") expect(compact).not.toHaveBeenCalled();
      else {
        expect(compact).toHaveBeenCalledWith({ trigger: "model_switch" });
        expect(compact.mock.invocationCallOrder[0]).toBeLessThan(
          session.setModel.mock.invocationCallOrder[0]!,
        );
      }
      expect(applied).toHaveBeenCalledWith({ model: "model-b" }, "chat");
      expect(applied.mock.invocationCallOrder[0]).toBeLessThan(
        session.send.mock.invocationCallOrder[0]!,
      );
      expect(await service.getManagedAgentModel("drums")).toBe("model-b");
      await send();
      expect(session.setModel).toHaveBeenCalledTimes(1);
    } else {
      await expect(send()).rejects.toThrow(
        outcome === "compaction failure"
          ? /compact/
          : outcome === "cancel"
            ? /cancelled/
            : /switch/,
      );
      expect(applied).not.toHaveBeenCalled();
      expect(session.send).not.toHaveBeenCalled();
      expect(await service.getManagedAgentModel("drums")).toBe("model-a");
    }
    await service.stop();
  });
  it("maps the live SDK model catalog and propagates discovery errors", async () => {
    const listModels = vi
      .fn()
      .mockResolvedValueOnce([
        modelInfo("auto", {
          capabilities: {
            supports: {},
            limits: { max_context_window_tokens: 0 },
          } as ModelInfo["capabilities"],
        }),
        modelInfo("model-a"),
        modelInfo("partial", {
          capabilities: {
            supports: {},
            limits: { max_context_window_tokens: 0 },
          },
          supportedReasoningEfforts: [
            "none",
            "minimal",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
          ],
        } as unknown as Partial<ModelInfo>),
      ])
      .mockRejectedValueOnce(new Error("catalog unavailable"));
    const getAuthStatus = vi
      .fn()
      .mockResolvedValueOnce({
        isAuthenticated: true,
        authType: "gh-cli" as const,
        host: "https://github.com",
        login: "octocat",
      })
      .mockResolvedValueOnce({
        isAuthenticated: false,
        statusMessage: "Not authenticated",
      });
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession: vi.fn(async () => createFakeSession("default")),
          resumeSession: vi.fn(async () => {
            throw new Error("unused");
          }),
          listModels,
          getAuthStatus,
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();

    await expect(service.listModels()).resolves.toEqual([
      {
        id: "model-a",
        displayName: "Model model-a",
        policyState: "enabled",
        capabilities: {
          vision: true,
          reasoningEffort: true,
          maxPromptTokens: 32_000,
          maxContextWindowTokens: 64_000,
        },
        supportedReasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "medium",
      },
      {
        id: "partial",
        displayName: "Model partial",
        policyState: "enabled",
        capabilities: {
          vision: false,
          reasoningEffort: false,
        },
        supportedReasoningEfforts: [
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
        ],
        defaultReasoningEffort: "medium",
      },
    ]);
    await expect(service.listModels()).rejects.toThrow("catalog unavailable");
    await expect(service.getAuthenticationStatus()).resolves.toEqual({
      state: "authenticated",
      authType: "gh-cli",
      host: "https://github.com",
      login: "octocat",
    });
    await expect(service.getAuthenticationStatus()).resolves.toEqual({
      state: "authentication-required",
      message: "Not authenticated",
    });
    await service.stop();
  });

  it("restarts the runtime and resumes idle sessions when authentication is refreshed", async () => {
    const originalStop = vi.fn(async () => undefined);
    const replacementStop = vi.fn(async () => undefined);
    const replacementResume = vi.fn(async (sessionId: string) =>
      createFakeSession(sessionId),
    );
    const clients = [
      {
        createSession: vi.fn(async () => createFakeSession("default-session")),
        resumeSession: vi.fn(async () => {
          throw new Error("unused");
        }),
        getAuthStatus: vi.fn(async () => ({
          isAuthenticated: false,
          statusMessage: "Not authenticated",
        })),
        stop: originalStop,
      },
      {
        createSession: vi.fn(async () => {
          throw new Error("unused");
        }),
        resumeSession: replacementResume,
        getAuthStatus: vi.fn(async () => ({
          isAuthenticated: true,
          authType: "gh-cli" as const,
          host: "https://github.com",
          login: "octocat",
        })),
        stop: replacementStop,
      },
    ];
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => {
          const client = clients.shift();
          if (client === undefined) throw new Error("unexpected client");
          return client;
        },
      }),
    );
    await service.start();

    await expect(service.refreshAuthentication()).resolves.toEqual({
      state: "authenticated",
      authType: "gh-cli",
      host: "https://github.com",
      login: "octocat",
    });
    expect(replacementResume).toHaveBeenCalledWith(
      "default-session",
      expect.any(Object),
    );
    expect(originalStop).toHaveBeenCalledOnce();
    expect(service.sessionId).toBe("default-session");

    await service.stop();
    expect(replacementStop).toHaveBeenCalledOnce();
  });

  it("rotates an ephemeral SDK session when refresh cannot resume it", async () => {
    const clients = [
      {
        createSession: vi.fn(async () =>
          createFakeSession("ephemeral-session"),
        ),
        resumeSession: vi.fn(async () => {
          throw new Error("unused");
        }),
        stop: vi.fn(async () => undefined),
      },
      {
        createSession: vi.fn(async () =>
          createFakeSession("replacement-session"),
        ),
        resumeSession: vi.fn(async (sessionId: string) => {
          throw new Error(`Session not found: ${sessionId}`);
        }),
        getAuthStatus: vi.fn(async () => ({
          isAuthenticated: true,
          authType: "gh-cli" as const,
        })),
        stop: vi.fn(async () => undefined),
      },
    ];
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => {
          const client = clients.shift();
          if (client === undefined) throw new Error("unexpected client");
          return client;
        },
      }),
    );
    await service.start();

    await expect(service.refreshAuthentication()).resolves.toEqual({
      state: "authenticated",
      authType: "gh-cli",
    });
    expect(service.sessionId).toBe("replacement-session");
    await service.stop();
  });

  it("keeps runtime defaults isolated from managed model and reasoning settings", async () => {
    const configs: SessionConfig[] = [];
    const resumeConfigs: ResumeSessionConfig[] = [];
    const createSession = vi.fn(async (config: SessionConfig) => {
      configs.push(config);
      return createFakeSession(`session-${configs.length}`);
    });
    const resumeSession = vi.fn(
      async (_sessionId: string, config: ResumeSessionConfig) => {
        resumeConfigs.push(config);
        return createFakeSession("resumed-session");
      },
    );
    const service = new CopilotAgentService(
      baseOptions({
        model: "runtime-default",
        reasoningEffort: "high",
        clientFactory: () => ({
          createSession,
          resumeSession,
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("sdk-default"));
    await service.createManagedAgent(
      configuration("explicit", {
        model: "model-b",
        reasoningEffort: "xhigh",
      }),
    );
    await service.resumeManagedAgent(
      configuration("resumed", {
        model: "model-c",
        reasoningEffort: "max",
      }),
      "resumed-session",
    );

    expect(configs[0]?.model).toBe("runtime-default");
    expect(configs[0]?.reasoningEffort).toBe("high");
    expect(configs[1]).not.toHaveProperty("model");
    expect(configs[1]).not.toHaveProperty("reasoningEffort");
    expect(configs[2]?.model).toBe("model-b");
    expect(configs[2]?.reasoningEffort).toBe("xhigh");
    expect(resumeConfigs[0]?.model).toBe("model-c");
    expect(resumeConfigs[0]?.reasoningEffort).toBe("max");
    await service.stop();
  });
});

describe("CopilotAgentService missing-session automatic recovery", () => {
  it("rotates once and retries an automatic event before any tool starts", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const sessions = [
      createFakeSession("default"),
      createFakeSession("missing", {
        onSend: async () => {
          throw new Error(
            "Request session.send failed with message: Session not found for sessionId: missing",
          );
        },
      }),
      createFakeSession("replacement", {
        onSend: async () => ({ data: { content: "recovered" } }),
      }),
    ];
    const createSession = vi.fn(async () => sessions.shift()!);
    const service = new CopilotAgentService(
      baseOptions({
        events,
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("unused");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("managed"));

    await expect(
      service.enqueueLiveEventTurn(automaticLiveEvent()),
    ).resolves.toBe("recovered");
    expect(createSession).toHaveBeenCalledTimes(3);
    expect(received).toContainEqual({
      type: "agent.sdk_session_rotated",
      agentInstanceId: "managed",
      oldSdkSessionId: "missing",
      newSdkSessionId: "replacement",
      reason: "missing-session",
    });
    expect(
      received.filter(
        (event) => event.type === "agent.live_event_trigger_changed",
      ),
    ).toHaveLength(2);
    await service.stop();
  });

  it("does not retry after a tool may have mutated Live", async () => {
    const missing = createFakeSession("missing", {
      onSend: async (_prompt, emit) => {
        emit(
          toolStart("tool-1", "ableton_tracks", {
            action: "create",
            kind: "midi",
          }),
        );
        throw new Error(
          "Request session.send failed with message: Session not found for sessionId: missing",
        );
      },
    });
    const createSession = vi
      .fn()
      .mockResolvedValueOnce(createFakeSession("default"))
      .mockResolvedValueOnce(missing);
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("unused");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("managed"));
    await expect(
      service.enqueueLiveEventTurn(automaticLiveEvent()),
    ).rejects.toThrow("Session not found");
    expect(createSession).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("shares one replacement across concurrently queued automatic events", async () => {
    const missing = createFakeSession("missing", {
      onSend: async () => {
        throw new Error(
          "Request session.send failed with message: Session not found for sessionId: missing",
        );
      },
    });
    const replacement = createFakeSession("replacement", {
      onSend: async (prompt) => ({ data: { content: prompt } }),
    });
    const createSession = vi
      .fn()
      .mockResolvedValueOnce(createFakeSession("default"))
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(replacement);
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("unused");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("managed"));
    await Promise.all([
      service.enqueueLiveEventTurn(automaticLiveEvent()),
      service.enqueueLiveEventTurn(
        automaticLiveEvent("00000000-0000-4000-8000-000000000102"),
      ),
    ]);
    expect(createSession).toHaveBeenCalledTimes(3);
    expect(replacement.send).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("fails closed when replacement session creation fails", async () => {
    const createSession = vi
      .fn()
      .mockResolvedValueOnce(createFakeSession("default"))
      .mockResolvedValueOnce(
        createFakeSession("missing", {
          onSend: async () => {
            throw new Error(
              "Request session.send failed with message: Session not found for sessionId: missing",
            );
          },
        }),
      )
      .mockRejectedValueOnce(new Error("replacement failed"));
    const service = new CopilotAgentService(
      baseOptions({
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("unused");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(configuration("managed"));
    await expect(
      service.enqueueLiveEventTurn(automaticLiveEvent()),
    ).rejects.toThrow("replacement failed");
    expect(service.getManagedAgentSessionId("managed")).toBe("missing");
    await service.stop();
  });
});

describe("CopilotAgentService sub-agents", () => {
  function subagentEvent(
    type: "subagent.started" | "subagent.completed" | "subagent.failed",
    agentId: string,
  ): SessionEvent {
    const base = {
      id: `${type}-${agentId}`,
      parentId: null,
      timestamp: "2026-08-08T00:00:01.000Z",
      agentId,
    };
    if (type === "subagent.started")
      return {
        ...base,
        type,
        data: {
          toolCallId: "task-call",
          agentName: "compose",
          agentDisplayName: "Compose",
          agentDescription: "Writes MIDI",
          executionMode: "background",
        },
      };
    if (type === "subagent.failed")
      return {
        ...base,
        type,
        data: {
          toolCallId: "task-call",
          agentName: "compose",
          agentDisplayName: "Compose",
          error: "sub-agent failed",
        },
      };
    return {
      ...base,
      type,
      data: {
        toolCallId: "task-call",
        agentName: "compose",
        agentDisplayName: "Compose",
      },
    };
  }

  const compose = {
    definitionName: "compose",
    label: "Compose",
    description: "Writes MIDI",
    systemPrompt: "Compose prompt",
    resolvedTools: ["ableton_session", "ableton_midi_notes", "ask_user"],
    skills: ["midi-compose"],
  };

  async function startWith(
    overrides: Partial<Omit<AgentSessionConfiguration, "instanceId">>,
    options: {
      onSend?: NonNullable<Parameters<typeof createFakeSession>[1]>["onSend"];
      requestToolApproval?: CopilotAgentServiceOptions["requestToolApproval"];
      mcQuizStore?: CopilotAgentServiceOptions["mcQuizStore"];
      inspectSession?: CopilotAgentServiceOptions["inspectSession"];
      executeMidiNotesOperation?: CopilotAgentServiceOptions["executeMidiNotesOperation"];
      executeContextOperation?: CopilotAgentServiceOptions["executeContextOperation"];
    } = {},
  ) {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    events.subscribe((event) => received.push(event));
    const observed: AgentRuntimeEvent[] = [];
    const configs: SessionConfig[] = [];
    const managed = createFakeSession("managed-session", {
      ...(options.onSend === undefined ? {} : { onSend: options.onSend }),
    });
    const createSession = vi.fn(async (config: SessionConfig) => {
      configs.push(config);
      return configs.length === 1
        ? createFakeSession("default-session")
        : managed;
    });
    const service = new CopilotAgentService(
      baseOptions({
        events,
        runtimeObserver: { enqueue: (event) => observed.push(event) },
        ...(options.requestToolApproval === undefined
          ? {}
          : { requestToolApproval: options.requestToolApproval }),
        ...(options.mcQuizStore === undefined
          ? {}
          : { mcQuizStore: options.mcQuizStore }),
        ...(options.inspectSession === undefined
          ? {}
          : { inspectSession: options.inspectSession }),
        ...(options.executeMidiNotesOperation === undefined
          ? {}
          : { executeMidiNotesOperation: options.executeMidiNotesOperation }),
        ...(options.executeContextOperation === undefined
          ? {}
          : { executeContextOperation: options.executeContextOperation }),
        clientFactory: () => ({
          createSession,
          resumeSession: vi.fn(async () => {
            throw new Error("resume not expected");
          }),
          stop: vi.fn(async () => undefined),
        }),
      }),
    );
    await service.start();
    await service.createManagedAgent(
      configuration("parent", {
        resolvedTools: ["ableton_session", "ableton_tracks", "task"],
        availableSkills: [skillDescriptor("midi-compose")],
        ...overrides,
      }),
    );
    return { service, managed, config: configs[1]!, received, observed };
  }

  it("offers delegatable definitions as inferable custom agents limited to the parent's tools", async () => {
    const { config } = await startWith({
      delegates: [
        compose,
        { ...compose, definitionName: "parent-definition" },
        {
          ...compose,
          definitionName: "mix",
          resolvedTools: ["ableton_mixer"],
          skills: [],
        },
      ],
    });

    expect(
      config.customAgents?.map(({ name, infer }) => [name, infer]),
    ).toEqual([
      ["parent-definition", false],
      ["compose", true],
    ]);
    const delegate = config.customAgents?.[1];
    expect(delegate?.tools).toEqual(["ableton_session", "skill"]);
    expect(delegate?.prompt).toContain("Compose prompt");
    expect(delegate?.prompt).toContain("delegated sub-agent");
    expect(delegate?.prompt).toContain("name: midi-compose");
    expect(config.availableTools).toContain("builtin:task");
    expect(config.availableTools).toContain("custom:skill");
  });

  it("hides a hidden-result delegate's reply through the configured session hooks", async () => {
    const { config } = await startWith({
      delegates: [{ ...compose, hideResultFromParent: true }],
    });

    const stop = await config.hooks?.onSubagentStop?.(
      {
        sessionId: "managed-session",
        timestamp: new Date(0),
        workingDirectory: "/tmp",
        transcriptPath: "/tmp/t",
        agentId: "sub-1",
        agentName: "compose",
        agentType: "compose",
        response: "notes: C1 on every beat",
        stopReason: "end_turn",
      },
      { sessionId: "managed-session" },
    );
    expect(stop).toEqual({
      modifiedResponse: hiddenSubagentResult("compose"),
    });
  });

  it("scopes MC quiz tools by caller and hands off only sanitized public questions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mc-quiz-app-test-"));
    const store = new SqliteMcQuizStore(join(dir, "quiz-history.sqlite"));
    try {
      const quizzer = {
        ...compose,
        definitionName: "quiz-multiple-choice",
        label: "Quiz Multiple Choice",
        model: "claude-sonnet-4.6",
        resolvedTools: [
          "ableton_session",
          "ableton_tracks",
          "list_mc_questions",
          "create_mc_question",
        ],
        hideResultFromParent: true,
      };
      let emitSessionEvent: ((event: SessionEvent) => void) | undefined;
      const { config, service } = await startWith(
        {
          model: "gpt-5.3-codex",
          resolvedTools: [
            "ableton_session",
            "ableton_tracks",
            "task",
            "answer_mc_question",
          ],
          delegates: [quizzer, compose],
        },
        {
          mcQuizStore: store,
          onSend: async (_prompt, emit) => {
            emitSessionEvent = emit;
            emit({
              ...subagentEvent("subagent.started", "sub-mc-1"),
              data: {
                toolCallId: "sub-mc-1",
                agentName: "quiz-multiple-choice",
                agentDisplayName: "Quiz Multiple Choice",
                agentDescription: "Quizzer",
              },
            } as unknown as SessionEvent);
            return { data: { content: "ok" } };
          },
        },
      );

      // Parent customAgent excludes create_mc_question and list_mc_questions; subagent excludes answer_mc_question.
      expect(config.customAgents?.[0]?.tools).toContain("answer_mc_question");
      expect(config.customAgents?.[0]?.tools).not.toContain(
        "create_mc_question",
      );
      expect(config.customAgents?.[0]?.tools).not.toContain(
        "list_mc_questions",
      );
      const quizzerAgent = config.customAgents?.find(
        (agent) => agent.name === "quiz-multiple-choice",
      );
      expect(quizzerAgent?.tools).toContain("create_mc_question");
      expect(quizzerAgent?.tools).toContain("list_mc_questions");
      expect(quizzerAgent?.tools).not.toContain("answer_mc_question");

      const listTool = config.tools?.find(
        (tool) => tool.name === "list_mc_questions",
      );
      const createTool = config.tools?.find(
        (tool) => tool.name === "create_mc_question",
      );
      const answerTool = config.tools?.find(
        (tool) => tool.name === "answer_mc_question",
      );
      expect(listTool).toBeDefined();
      expect(createTool).toBeDefined();
      expect(answerTool).toBeDefined();

      // Trigger subagent.started so state.subagents tracks sub-mc-1.
      await service.sendToManagedAgent("parent", "Start quiz");

      const sampleQuestion = {
        program: "ear-training",
        topic: "hi-hat rhythm",
        difficulty: "medium" as const,
        whatItTests:
          "PRIVATE-RATIONALE: tests 16th-note hi-hat subdivision perception against 8th-note distractors.",
        envSetup: "PRIVATE: placed 16th-note closed hats on track 2 slot 0",
        setupInstructions: "Listen to track 2 slot 0 for 2 bars.",
        question: "What subdivision are the hi-hats playing?",
        choices: {
          A: "Quarter notes",
          B: "Eighth notes",
          C: "Sixteenth notes",
          D: "Triplets",
        },
        correctChoice: "C" as const,
        ifWrongInstructions: "Inspect MIDI notes on track 2 slot 0.",
      };

      // Parent cannot call create_mc_question.
      await expect(
        createTool!.handler!(sampleQuestion, {
          sessionId: "managed-session",
          toolCallId: "tc-parent",
          toolName: "create_mc_question",
          arguments: sampleQuestion,
        }),
      ).rejects.toThrow("only be called by a quiz sub-agent");

      // Quizzer sub-agent CAN call create_mc_question.
      const created = (await createTool!.handler!(sampleQuestion, {
        sessionId: "managed-session",
        toolCallId: "tc-sub",
        toolName: "create_mc_question",
        arguments: sampleQuestion,
        agentId: "sub-mc-1",
      })) as { questionId: string; status: string };
      expect(created.status).toBe("created");

      // Subagent cannot call answer_mc_question.
      await expect(
        answerTool!.handler!(
          { questionId: created.questionId, choice: "C" },
          {
            sessionId: "managed-session",
            toolCallId: "tc-sub-ans",
            toolName: "answer_mc_question",
            arguments: {},
            agentId: "sub-mc-1",
          },
        ),
      ).rejects.toThrow("only be called by the main agent");

      // onSubagentStop delivers ONLY sanitized public JSON (no secret leakage).
      const stop = await config.hooks?.onSubagentStop?.(
        {
          sessionId: "managed-session",
          timestamp: new Date(0),
          workingDirectory: "/tmp",
          transcriptPath: "/tmp/t",
          agentId: "sub-mc-1",
          agentName: "quiz-multiple-choice",
          agentType: "quiz-multiple-choice",
          response: "SECRET: C is sixteenth notes",
          stopReason: "end_turn",
        },
        { sessionId: "managed-session" },
      );
      expect(stop?.modifiedResponse).toContain(created.questionId);
      expect(stop?.modifiedResponse).toContain(
        "What subdivision are the hi-hats playing?",
      );
      expect(stop?.modifiedResponse).not.toContain("PRIVATE:");
      expect(stop?.modifiedResponse).not.toContain("PRIVATE-RATIONALE:");
      expect(stop?.modifiedResponse).not.toContain("SECRET:");
      expect(stop?.modifiedResponse).not.toContain("whatItTests");
      expect(stop?.modifiedResponse).not.toContain("correctChoice");
      expect(stop?.modifiedResponse).not.toContain("ifWrongInstructions");

      // Parent answers incorrectly -> gets correctChoice + ifWrongInstructions.
      const wrong = await answerTool!.handler!(
        {
          questionId: created.questionId,
          choice: "B",
          reasoning: "Sounded like eighth notes.",
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-parent-ans",
          toolName: "answer_mc_question",
          arguments: {},
        },
      );
      expect(wrong).toMatchObject({
        questionId: created.questionId,
        isCorrect: false,
        selectedChoice: "B",
        correctChoice: "C",
        ifWrongInstructions: "Inspect MIDI notes on track 2 slot 0.",
      });

      // Parent cannot call list_mc_questions.
      await expect(
        listTool!.handler?.(
          { program: "ear-training", outcome: "failed" },
          {
            sessionId: "managed-session",
            toolCallId: "tc-parent-list",
            toolName: "list_mc_questions",
            arguments: {},
          },
        ),
      ).rejects.toThrow("can only be called by a quiz sub-agent");

      // Quizzer sub-agent can list failed questions and sees auto-captured models.
      const listed = (await listTool!.handler?.(
        { program: "ear-training", outcome: "failed" },
        {
          sessionId: "managed-session",
          toolCallId: "tc-sub-list",
          toolName: "list_mc_questions",
          arguments: {},
          agentId: "sub-mc-1",
        },
      )) as {
        count: number;
        questions: Array<{
          questionId: string;
          quizzerModel: string | null;
          answererModel: string | null;
        }>;
      };
      expect(listed.count).toBe(1);
      expect(listed.questions[0]).toMatchObject({
        questionId: created.questionId,
        quizzerModel: "claude-sonnet-4.6",
        answererModel: "model-a",
      });

      // Simulate background sub-agent finishing Round 1 (subagent.completed) and
      // then waking up on Round 2 via write_agent with the same agentId (no second subagent.started).
      emitSessionEvent?.({
        ...subagentEvent("subagent.completed", "sub-mc-1"),
        data: {
          toolCallId: "sub-mc-1",
          agentName: "quiz-multiple-choice",
          agentDisplayName: "Quiz Multiple Choice",
        },
      } as unknown as SessionEvent);

      const round2Listed = (await listTool!.handler?.(
        { program: "ear-training", outcome: "all" },
        {
          sessionId: "managed-session",
          toolCallId: "tc-sub-list-r2",
          toolName: "list_mc_questions",
          arguments: {},
          agentId: "sub-mc-1",
        },
      )) as { count: number };
      expect(round2Listed.count).toBe(1);

      const round2Created = (await createTool!.handler!(
        { ...sampleQuestion, difficulty: "adversarial" as const },
        {
          sessionId: "managed-session",
          toolCallId: "tc-sub-r2",
          toolName: "create_mc_question",
          arguments: sampleQuestion,
          agentId: "sub-mc-1",
        },
      )) as { questionId: string; status: string };
      expect(round2Created.status).toBe("created");
      expect(round2Created.questionId).not.toBe(created.questionId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("scopes recreation tools, enforces no-peeking guard, hides private setup, and grades listening IoU", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recreation-quiz-"));
    try {
      const store = new SqliteMcQuizStore(join(dir, "quiz-history.sqlite"));
      const trackRef = "11111111-1111-4111-8111-111111111111";
      const refClipRef = "22222222-2222-4222-8222-222222222222";
      const wsClipRef = "33333333-3333-4333-8333-333333333333";

      const { service, config } = await startWith(
        {
          skills: [],
          availableSkills: [
            await createSkillDescriptor(
              dir,
              "training-program-recreation-eval",
              "Evaluate.",
            ),
          ],
          delegates: [
            {
              ...compose,
              definitionName: "quiz-recreation",
              label: "Quiz Recreation",
              description: "Creates hidden recreation challenges",
              model: "claude-sonnet-4.6",
              skills: [],
              resolvedTools: [
                "ableton_session_snapshot",
                "ableton_midi_notes",
                "list_recreation_challenges",
                "create_recreation_challenge",
              ],
              hideResultFromParent: true,
            },
          ],
          resolvedTools: [
            "ableton_session_snapshot",
            "ableton_midi_notes",
            "ableton_devices",
            "task",
            "read_agent",
            "write_agent",
            "grade_recreation_challenge",
          ],
        },
        {
          mcQuizStore: store,
          onSend: async (_prompt, emit) => {
            emit({
              ...subagentEvent("subagent.started", "sub-rec-1"),
              data: {
                toolCallId: "sub-rec-1",
                agentName: "quiz-recreation",
                agentDisplayName: "Quiz Recreation",
              },
            } as unknown as SessionEvent);
            return { data: { content: "started" } };
          },
          inspectSession: async () => ({
            tempo: 120,
            timeSignature: { numerator: 4, denominator: 4 },
            isPlaying: false,
            trackCount: 1,
            tracks: [
              {
                index: 0,
                reference: trackRef,
                name: "808 Kit",
                kind: "midi" as const,
                color: null,
                isMuted: false,
                isSoloed: false,
                isArmed: false,
                volume: 0.85,
                pan: 0,
              },
            ],
            clips: [
              {
                reference: refClipRef,
                trackReference: trackRef,
                trackIndex: 0,
                sceneIndex: 0,
                name: "Ref 1",
                kind: "midi" as const,
                length: 4,
                noteCount: 2,
              },
              {
                reference: wsClipRef,
                trackReference: trackRef,
                trackIndex: 0,
                sceneIndex: 1,
                name: "Attempt 1",
                kind: "midi" as const,
                length: 4,
                noteCount: 2,
              },
            ],
          }),
          executeMidiNotesOperation: async (params) => {
            if (params.action !== "query") {
              throw new Error("unexpected action");
            }
            const isRef = params.target.expectedClipReference === refClipRef;
            return {
              action: "query" as const,
              notes: isRef
                ? [
                    {
                      noteId: 1,
                      pitch: 36,
                      startTime: 0,
                      duration: 0.25,
                      velocity: 100,
                      mute: false,
                      probability: 1,
                      velocityDeviation: 0,
                      releaseVelocity: 64,
                    },
                    {
                      noteId: 2,
                      pitch: 38,
                      startTime: 1,
                      duration: 0.25,
                      velocity: 100,
                      mute: false,
                      probability: 1,
                      velocityDeviation: 0,
                      releaseVelocity: 64,
                    },
                  ]
                : [
                    {
                      noteId: 1,
                      pitch: 36,
                      startTime: 0.01,
                      duration: 0.25,
                      velocity: 100,
                      mute: false,
                      probability: 1,
                      velocityDeviation: 0,
                      releaseVelocity: 64,
                    },
                    {
                      noteId: 2,
                      pitch: 42,
                      startTime: 2,
                      duration: 0.25,
                      velocity: 100,
                      mute: false,
                      probability: 1,
                      velocityDeviation: 0,
                      releaseVelocity: 64,
                    },
                  ],
              total: 2,
              offset: 0,
              limit: 256,
              truncated: false,
            };
          },
        },
      );

      expect(config.customAgents?.[0]?.tools).toContain(
        "grade_recreation_challenge",
      );
      expect(config.customAgents?.[0]?.tools).not.toContain(
        "create_recreation_challenge",
      );
      const quizzerAgent = config.customAgents?.find(
        (a) => a.name === "quiz-recreation",
      );
      expect(quizzerAgent?.tools).toContain("create_recreation_challenge");
      expect(quizzerAgent?.tools).toContain("list_recreation_challenges");
      expect(quizzerAgent?.tools).not.toContain("grade_recreation_challenge");

      const createTool = config.tools?.find(
        (t) => t.name === "create_recreation_challenge",
      );
      const gradeTool = config.tools?.find(
        (t) => t.name === "grade_recreation_challenge",
      );
      expect(createTool).toBeDefined();
      expect(gradeTool).toBeDefined();

      await service.sendToManagedAgent("parent", "Start recreation quiz");

      const created = (await createTool!.handler!(
        {
          program: "listening",
          topic: "808-drums",
          difficulty: "hard",
          whatItTests: "Tests kick/snare transcription.",
          envSetup: "Kick on 1, snare on 2.",
          setupInstructions:
            "Listen to Ref 1 (track 0, slot 0) and recreate in Attempt 1 (track 0, slot 1).",
          targetSpec: {
            referenceTrackIndex: 0,
            referenceClipSlotIndex: 0,
            workspaceTrackIndex: 0,
            workspaceClipSlotIndex: 1,
          },
          ifWrongInstructions: "Inspect missing snare on beat 2.",
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-rec-create",
          toolName: "create_recreation_challenge",
          arguments: {},
          agentId: "sub-rec-1",
        },
      )) as { challengeId: string; status: string };
      expect(created.status).toBe("created");

      // Hidden subagent result hook returns sanitized public payload only.
      const subagentStop = await config.hooks?.onSubagentStop?.(
        {
          agentName: "quiz-recreation",
          agentId: "sub-rec-1",
          response: "SECRET: Kick on 1, snare on 2",
        } as unknown as Parameters<
          NonNullable<NonNullable<typeof config.hooks>["onSubagentStop"]>
        >[0],
        { sessionId: "managed-session" },
      );
      expect(subagentStop?.modifiedResponse).toContain(created.challengeId);
      expect(subagentStop?.modifiedResponse).not.toContain(
        "Kick on 1, snare on 2",
      );
      expect(subagentStop?.modifiedResponse).not.toContain(
        "ifWrongInstructions",
      );

      // No-peeking guard blocks reading MIDI notes on Reference clip (track 0, slot 0),
      // while allowing Workspace clip (track 0, slot 1).
      const peekBlocked = await config.hooks?.onPreToolUse?.(
        {
          toolName: "ableton_midi_notes",
          toolArgs: {
            action: "query",
            target: {
              view: "session",
              track: { kind: "regular", index: 0 },
              sceneIndex: 0,
            },
          },
        } as unknown as Parameters<
          NonNullable<NonNullable<typeof config.hooks>["onPreToolUse"]>
        >[0],
        { sessionId: "managed-session" },
      );
      expect(peekBlocked?.permissionDecision).toBe("deny");
      expect(peekBlocked?.permissionDecisionReason).toMatch(/Peeking blocked/i);

      const workspaceAllowed = await config.hooks?.onPreToolUse?.(
        {
          toolName: "ableton_midi_notes",
          toolArgs: {
            action: "query",
            target: {
              view: "session",
              track: { kind: "regular", index: 0 },
              sceneIndex: 1,
            },
          },
        } as unknown as Parameters<
          NonNullable<NonNullable<typeof config.hooks>["onPreToolUse"]>
        >[0],
        { sessionId: "managed-session" },
      );
      expect(workspaceAllowed?.permissionDecision).toBeUndefined();

      // Main agent grades the challenge: 1 matched / 3 union = 0.3333 (< 0.90 hard threshold => failed).
      const graded = (await gradeTool!.handler!(
        {
          challengeId: created.challengeId,
          reasoning: "My best ear transcription.",
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-rec-grade",
          toolName: "grade_recreation_challenge",
          arguments: {},
        },
      )) as {
        score: number;
        isPassed: boolean;
        ifWrongInstructions?: string;
        envSetup?: string;
      };
      expect(graded.isPassed).toBe(false);
      expect(graded.score).toBeCloseTo(1 / 3, 3);
      expect(graded.ifWrongInstructions).toContain("snare");
      expect(graded).not.toHaveProperty("learningDirective");
      expect(graded.envSetup).toContain("Kick on 1");

      // After grading, the no-peeking guard is lifted so the main agent can inspect the Reference clip to learn.
      const postGradeAllowed = await config.hooks?.onPreToolUse?.(
        {
          toolName: "ableton_midi_notes",
          toolArgs: {
            action: "query",
            target: {
              view: "session",
              track: { kind: "regular", index: 0 },
              sceneIndex: 0,
            },
          },
        } as unknown as Parameters<
          NonNullable<NonNullable<typeof config.hooks>["onPreToolUse"]>
        >[0],
        { sessionId: "managed-session" },
      );
      expect(postGradeAllowed?.permissionDecision).toBeUndefined();
      await service.sendToManagedAgent(
        "parent",
        "/training-program-recreation-eval listening 808-drums hard iters=1",
      );
      const val = (await createTool!.handler!(
        {
          validationRound: 1,
          program: "listening",
          topic: "808-drums",
          difficulty: "hard",
          whatItTests: "Transcription",
          envSetup: "Secret rhythm",
          ifWrongInstructions: "None",
          setupInstructions: "Recreate the groove.",
          targetSpec: {
            referenceTrackIndex: 0,
            referenceClipSlotIndex: 0,
            workspaceTrackIndex: 0,
            workspaceClipSlotIndex: 1,
          },
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-val-create",
          toolName: "create_recreation_challenge",
          arguments: {},
          agentId: "sub-rec-1",
        },
      )) as { challengeId: string };
      const result = await gradeTool!.handler!(
        { challengeId: val.challengeId },
        {
          sessionId: "managed-session",
          toolCallId: "tc-rec-val",
          toolName: "grade_recreation_challenge",
          arguments: {},
        },
      );
      expect(result).toMatchObject({
        phase: "val",
        isPassed: false,
        score: expect.closeTo(1 / 3, 3) as unknown,
      });
      expect(result).not.toHaveProperty("envSetup");
      expect(result).not.toHaveProperty("ifWrongInstructions");
      expect(result).toHaveProperty("grade", {
        kind: "midi-note-iou",
        score: expect.closeTo(1 / 3, 3) as unknown,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("grades effect and patch recreation from metric streams and surfaces structured errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "recreation-effect-stream-"));
    try {
      const store = new SqliteMcQuizStore(join(dir, "quiz-history.sqlite"));
      const contextCalls: Array<{
        action: string;
        contextId?: string;
        metric?: string;
        cursor?: string;
      }> = [];

      const makeStreamOverview = (contextId: string) => ({
        action: "stream-overview" as const,
        entry: { contextId, kind: "metric-record-stream-context/v1" },
        overview: {
          geometry: {
            sampleRate: 48_000,
            startSample: 1_000,
            tempoBpm: 120,
            startBeat: 0,
            endBeat: 2,
          },
          source: {
            view: "session",
            kind: "midi",
            target: {
              view: "session",
              track: { index: contextId === "ref-ctx" ? 0 : 1 },
              sceneIndex: 0,
              expectedClipReference: "reference-midi",
            },
          },
          metrics: [
            {
              metric: "mel-bands",
              availability: "available",
              status: "complete",
            },
            { metric: "level", availability: "available", status: "complete" },
            {
              metric: "spectral-shape",
              availability: "available",
              status: "complete",
            },
            {
              metric: "spectral-centroid",
              availability: "available",
              status: "complete",
            },
            {
              metric: "attacks",
              availability: "available",
              status: "complete",
            },
          ],
        },
      });

      const { config } = await startWith(
        {
          productionSessionId: "app-session-effect-1",
          resolvedTools: ["grade_recreation_challenge"],
        },
        {
          mcQuizStore: store,
          executeMidiNotesOperation: async (params) => {
            if (
              params.action !== "query" ||
              params.target.expectedClipReference !== "reference-midi"
            )
              throw new Error("Unexpected timing query");
            return {
              action: "query",
              total: 1,
              offset: 0,
              limit: 256,
              truncated: false,
              notes: [
                {
                  noteId: 1,
                  pitch: 60,
                  startTime: 0,
                  duration: 1,
                  velocity: 100,
                  mute: false,
                  probability: 1,
                  velocityDeviation: 0,
                  releaseVelocity: 64,
                },
              ],
            };
          },
          executeContextOperation: (async (params: {
            action: string;
            contextId?: string;
            metric?: string;
            cursor?: string;
          }) => {
            contextCalls.push({
              action: params.action,
              ...(params.contextId ? { contextId: params.contextId } : {}),
              ...(params.metric ? { metric: params.metric } : {}),
              ...(params.cursor ? { cursor: params.cursor } : {}),
            });
            if (params.action === "stream-overview") {
              if (params.contextId === "missing-ctx") {
                throw new Error("Unknown contextId 'missing-ctx'");
              }
              return makeStreamOverview(params.contextId!);
            }
            if (params.action === "stream-records") {
              const isRef = params.contextId === "ref-ctx";
              if (params.metric === "mel-bands") {
                if (params.cursor === undefined) {
                  return {
                    action: "stream-records" as const,
                    page: {
                      metric: "mel-bands" as const,
                      records: [
                        {
                          support: { startSample: 1000, endSample: 25000 },
                          magnitudes: [
                            [0.8, 0.4, 0.2],
                            [0.8, 0.4, 0.2],
                          ],
                        },
                      ],
                    },
                    nextCursor: "mel-page-2",
                  };
                }
                return {
                  action: "stream-records" as const,
                  page: {
                    metric: "mel-bands" as const,
                    records: [
                      {
                        support: { startSample: 25000, endSample: 49000 },
                        magnitudes: isRef
                          ? [
                              [0.6, 0.5, 0.3],
                              [0.6, 0.5, 0.3],
                            ]
                          : [
                              [0.6, 0.5, 0.3],
                              [0.6, 0.5, 0.3],
                            ],
                      },
                    ],
                  },
                };
              }
              if (params.metric === "level") {
                return {
                  action: "stream-records" as const,
                  page: {
                    metric: "level" as const,
                    records: [
                      {
                        support: { startSample: 1000, endSample: 25000 },
                        rms: [0.2, 0.2],
                      },
                      {
                        support: { startSample: 25000, endSample: 49000 },
                        rms: [0.1, 0.1],
                      },
                    ],
                  },
                };
              }
              if (params.metric === "spectral-shape") {
                return {
                  action: "stream-records" as const,
                  page: {
                    metric: "spectral-shape" as const,
                    records: [
                      {
                        support: { startSample: 1000, endSample: 49000 },
                        channels: [
                          {
                            state: "valid",
                            flatnessDb: -20,
                            rolloffHz: 4000,
                            spreadHz: 1200,
                          },
                        ],
                      },
                    ],
                  },
                };
              }
              if (params.metric === "spectral-centroid") {
                return {
                  action: "stream-records" as const,
                  page: {
                    metric: "spectral-centroid" as const,
                    records: [
                      {
                        support: { startSample: 1000, endSample: 49000 },
                        centroidHz: 2200,
                      },
                    ],
                  },
                };
              }
              if (params.metric === "attacks") {
                return {
                  action: "stream-records" as const,
                  page: {
                    metric: "attacks" as const,
                    records: [
                      {
                        support: { startSample: 1000, endSample: 49000 },
                        events:
                          params.contextId === "stock-ctx"
                            ? [{ sample: 1_000 }]
                            : [{ sample: 1_000 }, { sample: 25_000 }],
                      },
                    ],
                  },
                };
              }
            }
            throw new Error(`Unexpected context action: ${params.action}`);
          }) as unknown as NonNullable<
            Parameters<typeof startWith>[1]
          >["executeContextOperation"],
        },
      );

      const gradeTool = config.tools?.find(
        (t) => t.name === "grade_recreation_challenge",
      );
      expect(gradeTool).toBeDefined();

      const challenge = {
        program: "effect",
        topic: "multiband-dynamics",
        difficulty: "hard",
        whatItTests: "OTT multiband compression matching",
        setupInstructions: "Match the Multiband Dynamics preset on Reference.",
        targetSpec: {
          referenceTrackIndex: 0,
          referenceClipSlotIndex: 0,
          workspaceTrackIndex: 1,
          workspaceClipSlotIndex: 0,
          referenceDeviceIndex: 1,
          workspaceDeviceIndex: 1,
        },
        envSetup: "OTT preset on Reference",
        ifWrongInstructions: "Check upward/downward thresholds.",
      } as const;
      const created = await store.createRecreationChallenge(challenge);

      // First verify errors return structured failure objects instead of throwing.
      const failed = (await gradeTool!.handler!(
        {
          challengeId: created.challengeId,
          referenceContextId: "missing-ctx",
          baselineContextId: "stock-ctx",
          attemptContextId: "att-ctx",
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-eff-grade-fail",
          toolName: "grade_recreation_challenge",
          arguments: {},
        },
      )) as { resultType?: string; error?: string; textResultForLlm?: string };
      expect(failed.resultType).toBe("failure");
      expect(failed.error).toContain("missing-ctx");
      expect(failed.textResultForLlm).toContain("missing-ctx");

      // Now grade with valid stream captures (including paginated mel-bands).
      const graded = (await gradeTool!.handler!(
        {
          challengeId: created.challengeId,
          referenceContextId: "ref-ctx",
          baselineContextId: "stock-ctx",
          attemptContextId: "att-ctx",
          reasoning: "Matched compression and spectral balance.",
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-eff-grade-ok",
          toolName: "grade_recreation_challenge",
          arguments: {},
        },
      )) as {
        score: number;
        isPassed: boolean;
        grade: {
          kind: string;
          breakdown: {
            melBands: number;
            level: number;
            centroid: number;
            attacks: number;
          };
        };
      };
      expect(graded.isPassed).toBe(true);
      expect(graded).not.toHaveProperty("learningDirective");
      expect(graded.score).toBe(1);
      expect(graded.grade.kind).toBe("audio-similarity");
      expect(graded.grade).toMatchObject({
        baselineSimilarity: 0.0545,
        attemptSimilarity: 1,
        componentDiffs: { attacks: 0.9455 },
      });
      expect(graded.grade.breakdown.melBands).toBe(1);
      expect(graded.grade.breakdown.level).toBe(1);
      expect(graded.grade.breakdown.centroid).toBe(1);
      expect(graded.grade.breakdown.attacks).toBe(1);
      expect(graded.grade).not.toHaveProperty("flatnessFeedback");
      const patch = await store.createRecreationChallenge({
        ...challenge,
        program: "patch",
        topic: "operator",
        targetSpec: { ...challenge.targetSpec, presetName: "Acid Bass.adv" },
      });
      const patchResult = await gradeTool!.handler!(
        {
          challengeId: patch.challengeId,
          referenceContextId: "ref-ctx",
          baselineContextId: "stock-ctx",
          attemptContextId: "att-ctx",
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-patch-grade",
          toolName: "grade_recreation_challenge",
          arguments: {},
        },
      );
      expect(patchResult).toMatchObject({
        score: 1,
        grade: {
          flatnessFeedback: {
            overall: { differenceDb: 0 },
            phases: {
              attack: null,
              sustain: null,
              release: { pairedFrames: 1 },
            },
          },
        },
      });
      const retry = await store.createRecreationChallenge(challenge);
      const miss = await gradeTool!.handler!(
        {
          challengeId: retry.challengeId,
          referenceContextId: "ref-ctx",
          baselineContextId: "stock-ctx",
          attemptContextId: "stock-ctx",
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-eff-grade-miss",
          toolName: "grade_recreation_challenge",
          arguments: {},
        },
      );
      expect(miss).toMatchObject({
        isPassed: false,
        ifWrongInstructions: challenge.ifWrongInstructions,
        learningDirective: expect.stringContaining("Workspace") as unknown,
      });
      const val = await store.createRecreationChallenge({
        ...challenge,
        phase: "val",
        validationRound: 1,
      });
      const heldOut = await gradeTool!.handler!(
        {
          challengeId: val.challengeId,
          referenceContextId: "ref-ctx",
          baselineContextId: "stock-ctx",
          attemptContextId: "stock-ctx",
        },
        {
          sessionId: "managed-session",
          toolCallId: "tc-eff-val",
          toolName: "grade_recreation_challenge",
          arguments: {},
        },
      );
      expect(heldOut).toMatchObject({
        phase: "val",
        isPassed: false,
        score: 0.0545,
      });
      for (const field of [
        "envSetup",
        "ifWrongInstructions",
        "parameterDiffs",
        "learningDirective",
      ])
        expect(heldOut).not.toHaveProperty(field);
      expect(contextCalls.some((c) => c.action === "get")).toBe(false);
      expect(
        contextCalls.some(
          (c) =>
            c.action === "stream-records" &&
            c.metric === "mel-bands" &&
            c.cursor === "mel-page-2",
        ),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto-inlines matching program spec on /skill invocation and allows subsequent skill(program) reads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "training-program-slash-"));
    try {
      const skillDir = join(dir, "training-program");
      const programsDir = join(skillDir, "programs");
      await mkdir(programsDir, { recursive: true });
      const skillPath = join(skillDir, "SKILL.md");
      await writeFile(
        skillPath,
        [
          "---",
          "name: training-program",
          "description: Run a training program.",
          "---",
          "",
          "# Training program",
          "Follow the selected program.",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(programsDir, "ear-training.md"),
        "# Ear Training Program\nDo not inspect MIDI before answering.\n",
        "utf8",
      );
      const { readSkillDocument } = await import("@ableton-agent/agent-config");
      const doc = await readSkillDocument(skillPath, "training-program");
      const { service, config, managed } = await startWith({
        skills: [],
        availableSkills: [
          {
            name: "training-program",
            description: "Run a training program.",
            sourcePath: skillPath,
            fingerprint: doc.fingerprint,
          },
        ],
        delegates: [
          {
            ...compose,
            definitionName: "quiz-multiple-choice",
            skills: ["training-program"],
          },
        ],
      });
      await service.sendToManagedAgent(
        "parent",
        "/training-program ear-training reverb",
      );
      const sentPrompt = managed.send.mock.calls[0]?.[0]?.prompt;
      expect(sentPrompt).toContain("## Selected program: ear-training");
      expect(sentPrompt).toContain("Do not inspect MIDI before answering.");

      const skillTool = config.tools?.find((tool) => tool.name === "skill");
      expect(skillTool).toBeDefined();
      const body = await skillTool!.handler?.(
        { skill_name: "training-program", prompt: "ear-training reverb" },
        {
          sessionId: "managed-session",
          toolCallId: "tc-parent-skill",
          toolName: "skill",
          arguments: {},
        },
      );
      expect(body).toContain("## Selected program: ear-training");
      expect(body).toContain("Do not inspect MIDI before answering.");
      expect(body).toContain("ear-training reverb");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not offer sub-agents when the parent lacks the task tool", async () => {
    const { config } = await startWith({
      resolvedTools: ["ableton_session", "ableton_tracks"],
      delegates: [compose],
    });

    expect(config.customAgents).toHaveLength(1);
    expect(config.availableTools).not.toContain("builtin:task");
  });

  it("keeps sub-agent text out of the parent chat and final reply", async () => {
    const { service, received, observed } = await startWith(
      { delegates: [compose] },
      {
        onSend: async (_prompt, emit) => {
          emit(subagentEvent("subagent.started", "sub-1"));
          emit({ ...assistantDelta("hidden-notes"), agentId: "sub-1" });
          emit({
            ...assistantMessage(
              "sub-msg",
              "sub-msg",
              "hidden-notes",
              "2026-08-08T00:00:02.000Z",
            ),
            agentId: "sub-1",
          });
          emit(subagentEvent("subagent.completed", "sub-1"));
          return { data: { content: "parent reply" } };
        },
      },
    );

    await expect(
      service.sendToManagedAgent("parent", "Delegate a clip"),
    ).resolves.toBe("parent reply");

    expect(
      received.some(
        (event) =>
          event.type === "agent.message_delta" &&
          event.content === "hidden-notes",
      ),
    ).toBe(false);
    const working = received.flatMap((event) =>
      event.type === "agent.working_update" ? [event.update] : [],
    );
    expect(working).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "subagent_started",
          subagentId: "sub-1",
          label: "Compose",
          executionMode: "background",
        }),
        expect.objectContaining({
          kind: "subagent_finished",
          subagentId: "sub-1",
          outcome: "completed",
        }),
      ]),
    );
    expect(
      observed.find((event) => event.type === "agent.subagent.started")?.data,
    ).toMatchObject({ agentId: "sub-1", subagentName: "compose" });
    expect(
      observed.find(
        (event) =>
          event.type === "agent.assistant.final" &&
          event.data.agentId === "sub-1",
      ),
    ).toBeDefined();
  });

  it("attributes sub-agent approvals and scopes skills to the sub-agent", async () => {
    const requestToolApproval = vi.fn(async () => true);
    const { managed, config } = await startWith(
      { delegates: [compose] },
      { requestToolApproval },
    );
    const renameArgs = {
      action: "rename",
      index: 0,
      expectedReference: trackAReference,
      expectedName: "Track A",
      name: "Track A renamed",
    };
    managed.emit(subagentEvent("subagent.started", "sub-1"));
    managed.emit({
      ...toolStart("sub-call", "ableton_tracks", renameArgs),
      agentId: "sub-1",
    });

    await config.onPermissionRequest?.(
      {
        kind: "custom-tool",
        toolCallId: "sub-call",
        toolName: "ableton_tracks",
        toolDescription: "Rename track",
        args: renameArgs,
      },
      { sessionId: "managed-session" },
    );
    expect(requestToolApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        subagent: { agentId: "sub-1", label: "Compose" },
      }),
    );

    const skill = config.tools?.find((tool) => tool.name === "skill");
    await expect(
      skill?.handler?.(
        { skill_name: "midi-compose" },
        {
          sessionId: "managed-session",
          toolCallId: "parent-skill",
          toolName: "skill",
          arguments: {},
        },
      ),
    ).rejects.toThrow("not enabled for managed agent");
    await expect(
      skill?.handler?.(
        { skill_name: "mix-review" },
        {
          sessionId: "managed-session",
          toolCallId: "sub-skill",
          toolName: "skill",
          arguments: {},
          agentId: "sub-1",
        },
      ),
    ).rejects.toThrow("not enabled for sub-agent 'compose'");
  });

  it("marks sub-agent tool operations with the sub-agent label", async () => {
    const { managed, received } = await startWith({ delegates: [compose] });
    managed.emit(subagentEvent("subagent.started", "sub-1"));
    managed.emit({
      ...toolStart("sub-read", "ableton_session", { action: "read" }),
      agentId: "sub-1",
    });
    managed.emit(toolStart("parent-read", "ableton_session", {}));

    const started = received.flatMap((event) =>
      event.type === "operation.started" ? [event] : [],
    );
    expect(
      started.find((event) => event.operationId === "sub-read"),
    ).toMatchObject({
      subagentLabel: "Compose",
      label: expect.stringMatching(/^Compose: /) as unknown,
    });
    expect(
      started.find((event) => event.operationId === "parent-read"),
    ).not.toHaveProperty("subagentLabel");
  });
});
