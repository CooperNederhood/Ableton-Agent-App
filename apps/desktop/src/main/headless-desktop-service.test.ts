import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { projectionRow } from "@ableton-agent/agent-config/schemas";

import {
  createFakeApplication,
  defaultFakeState,
} from "@ableton-agent/test-support";
import {
  MissingCopilotSessionError,
  type AgentSkillDescriptor,
  type ListeningJob,
} from "@ableton-agent/application";
import type {
  AgentLiveEventListener,
  LiveSetSaveActionContext,
  LiveEventRuntime,
  PerformanceSample,
  ListeningMonitors,
  LiveEventRuntimeEvent,
  LiveEventRuntimeState,
  SignalRuntime,
  SignalRuntimeEvent,
} from "@ableton-agent/runtime";
import type { LiveEventDefinition } from "@ableton-agent/agent-config";
import type {
  OutputAssignment,
  OutputConnection,
} from "@ableton-agent/signal-routing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { abletonToolMetadata } from "@ableton-agent/tools";
import { summarizeMetricListeningResult } from "@ableton-agent/protocol";
import { createSyntheticPartialMetricListeningObservation } from "@ableton-agent/protocol/testing";
import type {
  RetentionPolicy,
  TelemetryEventEnvelope,
} from "@ableton-agent/observability";
import {
  resolveLiveAgentStorage,
  resolveNestedSessionStorage,
} from "@ableton-agent/storage";
import { SESSION_CONTEXT_STORE_REFERENCE } from "@ableton-agent/project-state";
import { randomUUID } from "node:crypto";
import { currentCorrelationContext } from "@ableton-agent/correlation";
import {
  recordingInspectionFixture,
  sessionListeningPreflightFixture,
  sessionListeningMidiPreflightFixture,
  sessionListeningSourceFixture,
} from "../renderer/test-fixtures/session-listening-source.js";
import { listeningFailureFixture } from "../renderer/test-fixtures/listening-failure.js";

import {
  appEventSchema,
  desktopAgentCatalogSchema,
  desktopSessionContextStoreReferenceSchema,
  preferencesSchema,
  sessionSchema,
  type DesktopAppEvent,
  type DesktopActiveAgent,
  type DesktopAgentCatalog,
  type DesktopAgentModel,
  type DesktopPreferences,
  type DesktopSession,
} from "../contracts.js";
import { ApprovalCoordinator, ApprovalPolicyController } from "./approvals.js";
import {
  createSnapshotHistoryRepository,
  DesktopJournalHost,
} from "./composition.js";
import { JsonPreferencesStore, JsonSessionStore } from "./desktop-service.js";
import {
  HeadlessDesktopService,
  type DesktopEventJournal,
  type LiveSetSnapshotHistoryRepository,
} from "./headless-desktop-service.js";
import {
  JsonLiveSetSessionStore,
  type LiveSetSessionStore,
} from "./live-set-session-store.js";

const temporaryDirectories: string[] = [];

function defaultCatalog(): DesktopAgentCatalog {
  return desktopAgentCatalogSchema.parse({
    definitions: [
      {
        name: "default",
        label: "Default",
        description: "General-purpose Ableton agent.",
        systemPrompt: "Help with Ableton.",
        tools: ["*"],
        resolvedTools: ["ableton_session"],
        resolvedOperations: ["session.inspect"],
        editScope: ["session"],
        skills: [],
        model: null,
        reasoningEffort: null,
        autoApprove: false,
        color: "#ffa529",
        eventListeners: [],
        origin: "bundled",
        inherited: false,
        overrides: [],
        sourceFile: "default.yaml",
        fingerprint: "a".repeat(64),
      },
    ],
  });
}

function agentModel(
  id: string,
  overrides: Partial<DesktopAgentModel> = {},
): DesktopAgentModel {
  return {
    id,
    displayName: `Model ${id}`,
    policyState: "enabled",
    capabilities: {
      vision: true,
      reasoningEffort: true,
      maxPromptTokens: 32_000,
      maxContextWindowTokens: 64_000,
    },
    supportedReasoningEfforts: ["low", "medium", "high"],
    defaultReasoningEffort: "medium",
    ...overrides,
  };
}

class FakeSignalRuntime implements SignalRuntime {
  readonly provider = {
    getPendingContexts: () => Promise.resolve([]),
    markDelivered: () => Promise.resolve(),
  };
  readonly assignments = new Map<string, OutputAssignment>();
  readonly connections: OutputConnection[] = [
    {
      connectionId: "connection-1",
      producer: {
        producerId: "producer-1",
        instanceId: "instance-1",
        displayName: "MIDI Capture",
        signalKind: "midi",
        schemaVersion: "midi-sample/v1",
      },
      status: "connected",
      connectedAt: 1,
      lastHeartbeatAt: 1,
    },
  ];
  activeSessionId: string | undefined;
  activeAgentIds: string[] = [];
  constructor(readonly lifecycle: string[] = []) {}
  getStatus() {
    return { state: "listening" as const, host: "127.0.0.1", port: 45832 };
  }
  start() {
    this.lifecycle.push("signals:start");
    return Promise.resolve();
  }
  stop() {
    this.lifecycle.push("signals:stop");
    return Promise.resolve();
  }
  setActiveAgentInstances(agentInstanceIds: readonly string[]) {
    this.activeAgentIds = [...agentInstanceIds];
  }
  addActiveAgentInstance(agentInstanceId: string) {
    void agentInstanceId;
  }
  removeActiveAgentInstance(agentInstanceId: string) {
    this.activeAgentIds = this.activeAgentIds.filter(
      (id) => id !== agentInstanceId,
    );
  }
  setActiveSession(sessionId: string | undefined) {
    this.activeSessionId = sessionId;
  }
  setDeliveryService() {}
  listConnections() {
    return this.connections;
  }
  listAssignments() {
    return [...this.assignments.values()];
  }
  upsertAssignment(assignment: OutputAssignment) {
    this.assignments.set(assignment.assignmentId, assignment);
    return assignment;
  }
  removeAssignment(assignmentId: string) {
    return this.assignments.delete(assignmentId);
  }
  readonly subscribers = new Set<(event: SignalRuntimeEvent) => void>();
  subscribe(listener: (event: SignalRuntimeEvent) => void) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }
  emit(event: SignalRuntimeEvent) {
    for (const listener of this.subscribers) listener(event);
  }
}

class FakeLiveEventRuntime implements LiveEventRuntime {
  readonly provider = this;
  recordMonitorUpdate(): void {}
  recordMonitorBar(): void {}
  readonly states = new Map<string, LiveEventRuntimeState>();
  readonly subscribers = new Set<(event: LiveEventRuntimeEvent) => void>();
  configurations: Array<{
    definitions: readonly LiveEventDefinition[];
    listeners: readonly AgentLiveEventListener[];
  }> = [];
  activeAgentIds: string[] = [];
  inspectSelectionResult = {
    track: {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000010",
      expectedName: "Keys",
    },
    parameter: null,
  };
  start() {
    return Promise.resolve();
  }
  stop() {
    return Promise.resolve();
  }
  setDeliveryService() {}
  setActiveAgentInstances(agentInstanceIds: readonly string[]) {
    this.activeAgentIds = [...agentInstanceIds];
  }
  setConfiguration(
    definitions: readonly LiveEventDefinition[],
    listeners: readonly AgentLiveEventListener[],
  ) {
    this.configurations.push({ definitions, listeners });
    const ids = new Set(definitions.map(({ id }) => id));
    for (const id of this.states.keys()) {
      if (!ids.has(id)) this.states.delete(id);
    }
    for (const definition of definitions) {
      const existing = this.states.get(definition.id);
      this.states.set(definition.id, {
        definition,
        resolution: existing?.resolution ?? {
          status: "unresolved",
          reason: "not-connected",
        },
        ...(existing?.latestState === undefined
          ? {}
          : { latestState: existing.latestState }),
        history: existing?.history ?? [],
      });
    }
  }
  inspectSelection() {
    return Promise.resolve(this.inspectSelectionResult);
  }
  listStates() {
    return [...this.states.values()];
  }
  getState(eventId: string) {
    return this.states.get(eventId);
  }
  subscribe(listener: (event: LiveEventRuntimeEvent) => void) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }
  getPendingLiveEventContexts() {
    return Promise.resolve([]);
  }
  markLiveEventContextsDelivered() {
    return Promise.resolve();
  }
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(
    join(process.cwd(), ".ableton-desktop-test-"),
  );
  temporaryDirectories.push(directory);
  return directory;
}

async function harness(
  options: Parameters<typeof createFakeApplication>[0] = {},
  serviceOptions: {
    onApprovalPolicyChange?: (
      policy: ReturnType<typeof preferencesSchema.parse>["approvalPolicy"],
    ) => void;
    onAgentTurnTimeoutChange?: (minutes: number) => void;
    onListeningTimingPolicyChange?: (
      policy: ReturnType<typeof preferencesSchema.parse>["listening"],
    ) => void;
    onAgentReasoningVisibilityChange?: (
      visibility: ReturnType<
        typeof preferencesSchema.parse
      >["agentReasoningVisibility"],
    ) => void;
    agentCatalog?: {
      current: DesktopAgentCatalog;
      runtimeSkills?: readonly AgentSkillDescriptor[];
      refresh: () => Promise<DesktopAgentCatalog>;
      refreshForSession?: (sessionId?: string) => Promise<DesktopAgentCatalog>;
    };
    signals?: SignalRuntime;
    liveEvents?: LiveEventRuntime;
    projectContext?: NonNullable<
      ConstructorParameters<typeof HeadlessDesktopService>[0]["projectContext"]
    >;
    playbackClock?: NonNullable<
      ConstructorParameters<typeof HeadlessDesktopService>[0]["playbackClock"]
    >;
    monitors?: ListeningMonitors;
    onAutoApprovedAgentIdsChange?: (
      agentInstanceIds: ReadonlySet<string>,
    ) => void;
    liveSetSessionStore?: LiveSetSessionStore;
    liveSetIdentityPollIntervalMs?: number;
    saveCaptureDelayMs?: number;
    eventJournal?: DesktopEventJournal;
    reconfigureEventJournal?: (policy: RetentionPolicy) => Promise<void>;
    snapshotHistory?: LiveSetSnapshotHistoryRepository;
    copilotCliAvailable?: boolean;
  } = {},
) {
  const directory = await temporaryDirectory();
  const preferencesStore = new JsonPreferencesStore(
    join(directory, "preferences.json"),
  );
  const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
  const fake = createFakeApplication(options);
  const approvals = new ApprovalCoordinator();
  const catalog = serviceOptions.agentCatalog?.current ?? defaultCatalog();
  const {
    agentCatalog,
    liveSetSessionStore: providedLiveSetSessionStore,
    ...remainingServiceOptions
  } = serviceOptions;
  const liveSetSessionStore =
    providedLiveSetSessionStore ??
    new JsonLiveSetSessionStore(join(directory, "live-set-sessions.json"));
  const service = new HeadlessDesktopService({
    application: fake.application,
    approvals,
    preferencesStore,
    sessionStore,
    liveSetSessionStore,
    agentCatalog: agentCatalog ?? {
      current: catalog,
      refresh: () => Promise.resolve(catalog),
    },
    ...remainingServiceOptions,
  });
  const events: DesktopAppEvent[] = [];
  service.subscribe((event) => events.push(event));
  return {
    ...fake,
    approvals,
    service,
    events,
    sharedEvents: fake.events,
    directory,
    liveSetSessionStore,
    preferencesStore,
    sessionStore,
  };
}

function firstSaveContext(
  liveSetId: string,
  liveSetName: string,
  liveProjectId?: string,
): LiveSetSaveActionContext {
  return {
    observation: {
      liveSetId,
      liveSetName,
      saved: true,
      ...(liveProjectId === undefined
        ? {}
        : {
            liveProjectId,
            liveProjectName: "Album",
          }),
      diagnostics: [],
      observedAt: "2026-09-20T20:00:00.000Z",
      fileModifiedTimeNs: "1234567890123456789",
      fileSizeBytes: 4096,
      firstSave: true,
    },
    receivedAt: "2026-09-20T20:00:00.000Z",
    signal: new AbortController().signal,
    reportProgress: vi.fn(),
  };
}

async function settle(): Promise<void> {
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

async function expectDeferredSessionMutationOrder(options: {
  initialAutoApprove: boolean;
  requestedAutoApprove: boolean;
  mutate: (
    fixture: Awaited<ReturnType<typeof harness>> & {
      first: DesktopActiveAgent;
      second: DesktopActiveAgent;
    },
  ) => Promise<void>;
  isMutationApplied: (session: DesktopSession) => boolean;
}): Promise<void> {
  const published: string[][] = [];
  const fixture = await harness(
    {},
    {
      onAutoApprovedAgentIdsChange: (ids) => published.push([...ids].sort()),
    },
  );
  const { service, sessionStore, events } = fixture;
  await service.start();
  const first = (await service.listActiveAgents())[0]!;
  const second = await service.createActiveAgent("default");
  if (options.initialAutoApprove) {
    await service.setAutoApproval("all", true);
  }

  events.length = 0;
  const entered = deferred<void>();
  const release = deferred<void>();
  const snapshots: DesktopSession[][] = [];
  const originalSave = sessionStore.save.bind(sessionStore);
  let blocked = false;
  vi.spyOn(sessionStore, "save").mockImplementation(async (sessions) => {
    const snapshot = structuredClone([...sessions]);
    snapshots.push(snapshot);
    if (
      !blocked &&
      snapshot[0]?.activeAgents.every(
        ({ autoApprove }) => autoApprove === options.requestedAutoApprove,
      )
    ) {
      blocked = true;
      entered.resolve();
      await release.promise;
    }
    await originalSave(sessions);
  });

  const yolo = service.setAutoApproval("all", options.requestedAutoApprove);
  await entered.promise;
  const mutation = options.mutate({ ...fixture, first, second });
  await settle();
  expect(snapshots).toHaveLength(1);
  expect(options.isMutationApplied(snapshots[0]![0]!)).toBe(false);

  release.resolve();
  await Promise.all([yolo, mutation]);

  const memory = (await service.getSessions())[0]!;
  const disk = (await sessionStore.load())[0]!;
  const changed = events.filter((event) => event.type === "sessions.changed");
  expect(options.isMutationApplied(memory)).toBe(true);
  expect(disk).toEqual(memory);
  expect(changed.at(-1)?.sessions[0]).toEqual(memory);
  expect(
    memory.activeAgents.every(
      ({ autoApprove }) => autoApprove === options.requestedAutoApprove,
    ),
  ).toBe(true);
  expect(published.at(-1)).toEqual(
    options.requestedAutoApprove
      ? memory.activeAgents.map(({ id }) => id).sort()
      : [],
  );
  expect(options.isMutationApplied(snapshots.at(-1)![0]!)).toBe(true);
  await service.stop();
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("desktop persistence stores", () => {
  it("uses defaults only for a missing preference file", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "preferences.json");
    const store = new JsonPreferencesStore(path);

    await expect(store.load()).resolves.toEqual(preferencesSchema.parse({}));
    await writeFile(path, "{not-json", "utf8");
    await expect(store.load()).rejects.toThrow(
      "Preferences could not be loaded",
    );
    expect(await readFile(path, "utf8")).toBe("{not-json");
  });

  it("rejects obsolete unversioned session records", async () => {
    const directory = await temporaryDirectory();
    const sessionsPath = join(directory, "sessions.json");
    await writeFile(
      sessionsPath,
      JSON.stringify([
        {
          id: "obsolete-session",
          title: "Obsolete",
          updatedAt: new Date().toISOString(),
          liveSetId: "live-set-1",
          liveSetName: "Old Project",
          productionPlan: [],
          outputAssignments: [],
        },
      ]),
      "utf8",
    );

    await expect(new JsonSessionStore(sessionsPath).load()).rejects.toThrow(
      "Sessions could not be loaded",
    );
  });

  it("round-trips multiple instances, selection, overrides, and subscriptions", async () => {
    const directory = await temporaryDirectory();
    const storage = resolveLiveAgentStorage({
      homeDirectory: directory,
      profile: "test",
    });
    const path = storage.sessionsPath;
    const store = new JsonSessionStore(path, storage);
    const firstId = "00000000-0000-4000-8000-000000000001";
    const secondId = "00000000-0000-4000-8000-000000000002";
    const baseAgent = {
      definitionName: "default",
      definitionFingerprint: "a".repeat(64),
      autoApprove: false,
      config: {
        description: "General-purpose Ableton agent.",
        systemPrompt: "Help with Ableton.",
        tools: ["*"],
        resolvedTools: ["ableton_session"],
        resolvedOperations: ["session.inspect"],
        editScope: ["session" as const],
        skills: [],
      },
      lifecycle: "ready" as const,
      boundTracks: [],
      outputSubscriptions: [],
      eventListeners: [],
      modified: false,
    };
    const sessions = [
      {
        version: 4 as const,
        id: "00000000-0000-4000-8000-000000000010",
        title: "App session",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
        liveSetId: "live-set-1",
        liveSetName: "Set",
        liveProjectId: "live-project-1",
        liveProjectName: "Project",
        activeAgents: [
          {
            ...baseAgent,
            id: firstId,
            label: "Default A",
            sdkSessionId: "sdk-a",
          },
          {
            ...baseAgent,
            id: secondId,
            label: "Default B",
            sdkSessionId: "sdk-b",
            autoApprove: true,
            modified: true,
            config: {
              ...baseAgent.config,
              systemPrompt: "Focus on drums.",
            },
            boundTracks: [
              {
                selector: { track: { name: "Drums", occurrence: 0 } },
                projectId: "project-1",
                trackReference: "00000000-0000-4000-8000-000000000020",
                trackIndex: 0,
                expectedName: "Drums",
              },
            ],
            outputSubscriptions: [
              {
                assignmentId: "assignment-1",
                producerId: "producer-1",
                enabled: true,
                deliveryMode: "automatic-analysis" as const,
                usageInstruction: "Analyze the latest groove.",
                processingPolicyIds: ["latest-window"],
              },
            ],
          },
        ],
        selectedAgentInstanceId: secondId,
        productionPlan: [],
        outputAssignments: [],
        liveEvents: [],
        armedMonitors: [],
      },
    ];

    await store.save(sessions);

    await expect(store.load()).resolves.toEqual(sessions);
    await expect(
      store.resolveOwnership("00000000-0000-4000-8000-000000000010"),
    ).resolves.toEqual({
      liveSetId: "live-set-1",
      liveProjectId: "live-project-1",
      sessionId: "00000000-0000-4000-8000-000000000010",
    });
    await expect(store.resolveOwnership("missing")).resolves.toBeUndefined();
    const sessionPaths = resolveNestedSessionStorage(storage, {
      liveSetId: "live-set-1",
      liveProjectId: "live-project-1",
      sessionId: "00000000-0000-4000-8000-000000000010",
    });
    expect(await readdir(sessionPaths.sessionDirectory)).toEqual([
      "agents",
      "artifact-state",
      "artifacts",
      "memory",
      "session.json",
      "skills",
    ]);
    expect(
      JSON.parse(
        await readFile(
          join(sessionPaths.sessionDirectory, "session.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({
      version: 1,
      appSessionId: "00000000-0000-4000-8000-000000000010",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      activeAgentIds: [firstId, secondId],
      sdkSessionIds: ["sdk-a", "sdk-b"],
    });
  });

  it("relocates the complete Live Set subtree when its Project changes", async () => {
    const directory = await temporaryDirectory();
    const storage = resolveLiveAgentStorage({
      homeDirectory: directory,
      profile: "test",
    });
    const store = new JsonSessionStore(storage.sessionsPath, storage);
    const session = sessionSchema.parse({
      version: 4,
      id: "00000000-0000-4000-8000-000000000010",
      title: "App session",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      liveSetId: "live-set-1",
      liveSetName: "Writing",
      activeAgents: [],
      productionPlan: [],
      outputAssignments: [],
      liveEvents: [],
      armedMonitors: [],
    });
    await store.save([session]);
    const source = resolveNestedSessionStorage(storage, {
      liveSetId: session.liveSetId,
      sessionId: session.id,
    });
    await mkdir(source.skillsDirectory, { recursive: true });
    await writeFile(join(source.skillsDirectory, "interview-me.md"), "Updated");
    await writeFile(source.decisionRecordingsPath, "recording fixture");

    await store.save([
      {
        ...session,
        liveProjectId: "live-project-1",
        liveProjectName: "Album",
      },
    ]);

    const destination = resolveNestedSessionStorage(storage, {
      liveProjectId: "live-project-1",
      liveSetId: session.liveSetId,
      sessionId: session.id,
    });
    await expect(
      readFile(join(destination.skillsDirectory, "interview-me.md"), "utf8"),
    ).resolves.toBe("Updated");
    await expect(
      readFile(destination.decisionRecordingsPath, "utf8"),
    ).resolves.toBe("recording fixture");
    await expect(
      readFile(join(source.skillsDirectory, "interview-me.md"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps prior session ownership when a relocated manifest cannot be written", async () => {
    const directory = await temporaryDirectory();
    const storage = resolveLiveAgentStorage({
      homeDirectory: directory,
      profile: "test",
    });
    const store = new JsonSessionStore(storage.sessionsPath, storage);
    const session = sessionSchema.parse({
      version: 4,
      id: "00000000-0000-4000-8000-000000000010",
      title: "App session",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      liveSetId: "live-set-1",
      liveSetName: "Writing",
      activeAgents: [],
      productionPlan: [],
      outputAssignments: [],
      liveEvents: [],
      armedMonitors: [],
    });
    await store.save([session]);
    const source = resolveNestedSessionStorage(storage, {
      liveSetId: session.liveSetId,
      sessionId: session.id,
    });
    await writeFile(join(source.skillsDirectory, "interview-me.md"), "Updated");
    await rm(source.manifestPath);
    await mkdir(source.manifestPath);

    await expect(
      store.save([
        {
          ...session,
          liveProjectId: "live-project-1",
          liveProjectName: "Album",
        },
      ]),
    ).rejects.toMatchObject({ code: "EISDIR" });

    await expect(store.load()).resolves.toEqual([session]);
    await expect(
      readFile(join(source.skillsDirectory, "interview-me.md"), "utf8"),
    ).resolves.toBe("Updated");
  });

  it("restores hierarchy metadata when a relocated session save fails", async () => {
    const directory = await temporaryDirectory();
    const storage = resolveLiveAgentStorage({
      homeDirectory: directory,
      profile: "test",
    });
    const store = new JsonSessionStore(storage.sessionsPath, storage);
    const session = sessionSchema.parse({
      version: 4,
      id: "00000000-0000-4000-8000-000000000010",
      title: "App session",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      liveSetId: "live-set-1",
      liveSetName: "Writing",
      activeAgents: [],
      productionPlan: [],
      outputAssignments: [],
      liveEvents: [],
      armedMonitors: [],
    });
    await store.save([session]);
    await mkdir(join(storage.liveProjectsRegistryPath, ".."), {
      recursive: true,
    });
    await writeFile(storage.liveProjectsRegistryPath, "{invalid-json");

    await expect(
      store.save([
        {
          ...session,
          liveProjectId: "live-project-1",
          liveProjectName: "Album",
        },
      ]),
    ).rejects.toThrow("JSON");

    await expect(store.load()).resolves.toEqual([session]);
    await expect(
      readFile(storage.liveProjectsRegistryPath, "utf8"),
    ).resolves.toBe("{invalid-json");
    const destination = resolveNestedSessionStorage(storage, {
      liveProjectId: "live-project-1",
      liveSetId: session.liveSetId,
      sessionId: session.id,
    });
    await expect(
      readFile(destination.project!.metadataPath, "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects pre-v4 sessions instead of migrating them at runtime", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "sessions.json");
    await writeFile(
      path,
      JSON.stringify([
        {
          version: 3,
          id: "production-session",
          title: "Version three",
          updatedAt: new Date().toISOString(),
          projectName: "Set",
          projectId: "project-1",
          activeAgents: [],
          productionPlan: [],
          outputAssignments: [],
          liveEvents: [],
          armedMonitors: [],
        },
      ]),
      "utf8",
    );

    await expect(new JsonSessionStore(path).load()).rejects.toThrow(
      "Sessions could not be loaded",
    );
  });

  it("rejects invalid and corrupt session data without overwriting it", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "sessions.json");
    const store = new JsonSessionStore(path);
    const invalid = JSON.stringify([
      {
        version: 2,
        id: "production-session",
        title: "Invalid",
        updatedAt: new Date().toISOString(),
        liveSetId: "live-set-1",
        liveSetName: "Set",
        activeAgents: [],
        selectedAgentInstanceId: "00000000-0000-4000-8000-000000000001",
      },
    ]);
    await writeFile(path, invalid, "utf8");
    await expect(store.load()).rejects.toThrow("Sessions could not be loaded");
    expect(await readFile(path, "utf8")).toBe(invalid);
    await writeFile(path, "{not-json", "utf8");
    await expect(store.load()).rejects.toThrow("Sessions could not be loaded");
    expect(await readFile(path, "utf8")).toBe("{not-json");
  });

  it("saves preferences atomically without leaving temporary files", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "preferences.json");
    const store = new JsonPreferencesStore(path);
    const preferences = preferencesSchema.parse({ loggingLevel: "debug" });

    await store.save(preferences);

    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(preferences);
    expect(await readdir(directory)).toEqual(["preferences.json"]);
  });

  it("loads obsolete model and reasoning preferences and removes them on save", async () => {
    const directory = await temporaryDirectory();
    const path = join(directory, "preferences.json");
    const store = new JsonPreferencesStore(path);
    await writeFile(
      path,
      JSON.stringify({ version: 1, model: "gpt-5.6", reasoning: "high" }),
      "utf8",
    );

    const preferences = await store.load();

    expect(preferences).toEqual(preferencesSchema.parse({}));
    expect(preferences).not.toHaveProperty("model");
    expect(preferences).not.toHaveProperty("reasoning");
    await store.save(preferences);
    const saved: unknown = JSON.parse(await readFile(path, "utf8"));
    expect(saved).not.toHaveProperty("model");
    expect(saved).not.toHaveProperty("reasoning");
  });
});

describe("desktop adapter over the shared application", () => {
  it("publishes listening policy only after persistence, preserves failed saves, and drains queued changes", async () => {
    const onListeningTimingPolicyChange =
      vi.fn<(policy: DesktopPreferences["listening"]) => void>();
    const { service, preferencesStore, events } = await harness(
      {},
      {
        onListeningTimingPolicyChange,
      },
    );
    await service.start();
    events.length = 0;
    const original = await service.getPreferences();
    expect(original.listening).toEqual({
      mode: "descriptive",
      maxClockDisagreementSamples: 64,
    });
    await service.setPreferences({ ...original, loggingLevel: "debug" });
    expect(onListeningTimingPolicyChange).not.toHaveBeenCalled();
    events.length = 0;
    const save = vi.spyOn(preferencesStore, "save");
    save.mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(
      service.setPreferences({
        ...original,
        listening: { mode: "strict", maxClockDisagreementSamples: 0 },
      }),
    ).rejects.toThrow("disk unavailable");
    expect(onListeningTimingPolicyChange).not.toHaveBeenCalled();
    expect((await service.getPreferences()).listening).toEqual(
      original.listening,
    );

    let release: (() => void) | undefined;
    save.mockRestore();
    const persist = preferencesStore.save.bind(preferencesStore);
    const delayed = vi
      .spyOn(preferencesStore, "save")
      .mockImplementationOnce(async (value) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await persist(value);
      });
    const strict = service.setPreferences({
      ...original,
      listening: { mode: "strict", maxClockDisagreementSamples: 0 },
    });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    expect(onListeningTimingPolicyChange).not.toHaveBeenCalled();
    const descriptive = service.setPreferences({
      ...original,
      listening: { mode: "descriptive", maxClockDisagreementSamples: 480 },
    });
    release?.();
    await Promise.all([strict, descriptive]);
    expect(
      onListeningTimingPolicyChange.mock.calls.map(([policy]) => policy),
    ).toEqual([
      { mode: "strict", maxClockDisagreementSamples: 0 },
      { mode: "descriptive", maxClockDisagreementSamples: 480 },
    ]);
    const firstPolicy = onListeningTimingPolicyChange.mock.calls[0]?.[0];
    expect(Object.isFrozen(firstPolicy)).toBe(true);
    expect(firstPolicy).toEqual({
      mode: "strict",
      maxClockDisagreementSamples: 0,
    });
    expect((await preferencesStore.load()).listening).toEqual({
      mode: "descriptive",
      maxClockDisagreementSamples: 480,
    });
    expect(
      events.filter((event) => event.type === "preferences.changed"),
    ).toHaveLength(2);
    delayed.mockRestore();
    await service.stop();
    await expect(service.setPreferences(original)).rejects.toThrow(
      "not accepting actions",
    );
    expect(onListeningTimingPolicyChange).toHaveBeenCalledTimes(2);
  });

  it("relays sanitized correlated failure evidence, latches the first failure and keeps owner-scoped immutable reads", async () => {
    const records: Parameters<DesktopEventJournal["enqueue"]>[0][] = [];
    const eventJournal = {
      enqueue: vi.fn(
        async (event: Parameters<DesktopEventJournal["enqueue"]>[0]) => {
          records.push(event);
        },
      ),
      enqueueConfigurationSnapshot: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
    } as unknown as DesktopEventJournal;
    const { service, events } = await harness({}, { eventJournal });
    await service.start();
    const first = (await service.listActiveAgents())[0]!;
    const second = await service.createActiveAgent("default");
    const session = (await service.getSessions()).find((value) =>
      value.activeAgents.some(({ id }) => id === first.id),
    )!;
    const trace = {
      traceId: randomUUID(),
      correlationId: "failure-fixture",
      causationId: "fixture",
    };
    const evidence = listeningFailureFixture(trace.traceId, "failure-pass");
    evidence.summary = "Bearer secret-first-failure";
    evidence.facts.push({
      field: "sourceIdentity",
      actual: { state: "observed", value: "password=secret-actual" },
      expected: { state: "observed", value: "token=secret-expected" },
      unit: "identity",
    });
    const job: ListeningJob = {
      passId: "failure-pass",
      owner: {
        sessionId: session.id,
        liveSetId: session.liveSetId,
        agentId: first.id,
      },
      trace,
      stage: "failed",
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:00.000Z",
      durationMs: 1034,
      contextIds: [],
      cleanupPolicy: "leave-running",
      error: "stale_native_preflight",
      failureEvidence: evidence,
    };
    service.reportListeningJob(job);
    const request = { sessionId: session.id, agentId: first.id };
    const initial = (await service.listListeningJobs(request)).jobs[0]!;
    expect(initial.failureEvidence).toMatchObject({
      checkId: "preflight.accepted-clock-age",
      coverage: "partial",
      reference: { traceId: trace.traceId, passId: job.passId },
      facts: [
        {
          field: "acceptedClockAge",
          actual: { state: "observed", value: 1034 },
          expected: { state: "observed", value: 1000 },
        },
        {
          field: "lastRejectedClock",
          actual: { state: "unavailable", reason: "not-reported" },
        },
        {
          field: "sourceIdentity",
          actual: { state: "observed", value: "password=[REDACTED]" },
          expected: { state: "observed", value: "token=[REDACTED]" },
        },
      ],
    });
    expect(initial.failureEvidence?.summary).toContain("[REDACTED]");
    evidence.summary = "mutated producer object";
    service.reportListeningJob({
      ...job,
      durationMs: 2000,
      error: "cleanup_failed",
      failureEvidence: { ...evidence, checkId: "cleanup.disarm" },
    });
    expect((await service.listListeningJobs(request)).jobs[0]).toMatchObject({
      error: "stale_native_preflight",
      failureEvidence: initial.failureEvidence,
    });
    initial.failureEvidence!.facts.splice(0);
    expect(
      (await service.listListeningJobs(request)).jobs[0]?.failureEvidence
        ?.facts,
    ).toHaveLength(3);
    expect(
      (await service.listListeningJobs({ ...request, agentId: second.id }))
        .jobs,
    ).toEqual([]);
    for (const reference of [
      { ...evidence.reference, passId: "foreign" },
      { ...evidence.reference, traceId: randomUUID() },
    ])
      expect(() =>
        service.reportListeningJob({
          ...job,
          failureEvidence: { ...evidence, reference },
        }),
      ).toThrow("owning");
    expect(() =>
      service.reportListeningJob({
        ...job,
        failureEvidence: {
          ...evidence,
          facts: Array.from({ length: 25 }, () => evidence.facts[0]!),
        },
      }),
    ).toThrow();
    await settle();
    const presentation = records.filter(
      (event) => event.name === "desktop.listening.presentation.completed",
    );
    expect(presentation).toHaveLength(2);
    for (const record of presentation) {
      expect(record).toMatchObject({
        sessionId: session.id,
        liveSetId: session.liveSetId,
        activeAgentId: first.id,
        trace: { traceId: trace.traceId },
        correlationId: trace.correlationId,
        causationId: trace.causationId,
        attributes: {
          failureEvidence: {
            checkId: "preflight.accepted-clock-age",
            coverage: "partial",
          },
        },
      });
      expect(record.durationMs).toBeGreaterThanOrEqual(0);
    }
    const changed = events.filter(
      (event) => event.type === "listening.changed",
    );
    expect(changed).toHaveLength(2);
    expect(JSON.stringify({ changed, records })).not.toMatch(
      /secret-first-failure|secret-actual|secret-expected|mutated producer object|cleanup.disarm/u,
    );
    await service.stop();
  });

  it("marks locally truncated evidence partial and does not invent late evidence for a legacy first failure", async () => {
    const { service } = await harness();
    await service.start();
    const agent = (await service.listActiveAgents())[0]!;
    const session = (await service.getSessions()).find((value) =>
      value.activeAgents.some(({ id }) => id === agent.id),
    )!;
    const trace = {
      traceId: randomUUID(),
      correlationId: "bounds-fixture",
      causationId: "fixture",
    };
    const evidence = listeningFailureFixture(trace.traceId, "bounded-failure");
    evidence.coverage = "complete";
    evidence.coverageReasons = [];
    evidence.summary = `${"x".repeat(1030)} Bearer secret-summary`;
    evidence.facts[0]!.actual = {
      state: "observed",
      value: `${"y".repeat(260)} password=secret-fact`,
    };
    const job: ListeningJob = {
      passId: "bounded-failure",
      owner: {
        sessionId: session.id,
        liveSetId: session.liveSetId,
        agentId: agent.id,
      },
      trace,
      stage: "failed",
      error: "stale_native_preflight",
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:00.000Z",
      durationMs: 1034,
      contextIds: [],
      cleanupPolicy: "leave-running",
      failureEvidence: evidence,
    };
    service.reportListeningJob(job);
    const request = { sessionId: session.id, agentId: agent.id };
    const bounded = (await service.listListeningJobs(request)).jobs[0]!
      .failureEvidence!;
    expect(bounded.summary).toHaveLength(1024);
    expect(bounded.facts[0]!.actual).toEqual({
      state: "observed",
      value: "y".repeat(256),
    });
    expect(bounded).toMatchObject({
      coverage: "partial",
      coverageReasons: ["diagnostic-truncated"],
    });
    const { failureEvidence, ...legacyFields } = job;
    expect(failureEvidence).toBeDefined();
    const legacy = { ...legacyFields, passId: "legacy-failure" };
    service.reportListeningJob(legacy);
    service.reportListeningJob({
      ...legacy,
      failureEvidence: listeningFailureFixture(trace.traceId, legacy.passId),
    });
    expect(
      (await service.listListeningJobs(request)).jobs.find(
        (value) => value.passId === legacy.passId,
      ),
    ).toMatchObject({
      error: "stale_native_preflight",
      failureEvidence: undefined,
    });
    const { error, ...successFields } = legacy;
    expect(error).toBe("stale_native_preflight");
    service.reportListeningJob({
      ...successFields,
      passId: "fresh-success",
      stage: "completed",
    });
    expect(
      (await service.listListeningJobs(request)).jobs.find(
        (value) => value.passId === "fresh-success",
      ),
    ).toMatchObject({ stage: "completed", cleanupPolicy: "leave-running" });
    expect(
      JSON.stringify(await service.listListeningJobs(request)),
    ).not.toMatch(/secret-summary|secret-fact/u);
    await service.stop();
  });

  it("forwards bounded durable progress through typed Desktop inventory and events", async () => {
    const { service, events } = await harness();
    await service.start();
    const agent = (await service.listActiveAgents())[0]!;
    const owner = (await service.getSessions()).find((session) =>
      session.activeAgents.some(({ id }) => id === agent.id),
    )!;
    const captureProgress = {
      sampleRate: 48_000 as const,
      requestedSamples: 8_640_000,
      persistedSamples: 2_880_000,
      persistedChunks: 30,
    };
    const job: ListeningJob = {
      passId: "synthetic-stream-progress",
      owner: {
        sessionId: owner.id,
        liveSetId: owner.liveSetId,
        agentId: agent.id,
      },
      trace: {
        traceId: randomUUID(),
        correlationId: "stream-progress",
        causationId: "fixture",
      },
      stage: "capturing",
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:01:00.000Z",
      durationMs: 60_000,
      contextIds: [],
      captureProgress,
      cleanupPolicy: "leave-running",
    };
    service.reportListeningJob(job);
    const request = { sessionId: owner.id, agentId: agent.id };
    expect((await service.listListeningJobs(request)).jobs[0]).toMatchObject({
      stage: "capturing",
      captureProgress,
      contextIds: [],
    });
    expect(
      events.some(
        (event) =>
          event.type === "listening.changed" &&
          event.page.jobs.some(
            (entry) => entry.captureProgress?.persistedChunks === 30,
          ),
      ),
    ).toBe(true);
    expect(() =>
      service.reportListeningJob({
        ...job,
        captureProgress: { ...captureProgress, persistedSamples: 8_640_001 },
      }),
    ).toThrow();
    service.reportListeningJob({
      ...job,
      stage: "cancelled",
      updatedAt: "2026-10-12T00:01:01.000Z",
    });
    captureProgress.persistedSamples = 0;
    expect((await service.listListeningJobs(request)).jobs[0]).toMatchObject({
      stage: "cancelled",
      captureProgress: { persistedSamples: 2_880_000 },
      contextIds: [],
    });
    await service.stop();
  });

  it("preserves and redacts terminal partial metric publication in owned Desktop inventory", async () => {
    const { service, events } = await harness();
    await service.start();
    const agent = (await service.listActiveAgents())[0]!;
    const owner = (await service.getSessions()).find((session) =>
      session.activeAgents.some(({ id }) => id === agent.id),
    )!;
    const summary = summarizeMetricListeningResult(
      createSyntheticPartialMetricListeningObservation(),
    );
    summary.listenerId = "Bearer secret-metric-listener";
    const job: ListeningJob = {
      passId: "synthetic-partial-pass",
      owner: {
        sessionId: owner.id,
        liveSetId: owner.liveSetId,
        agentId: agent.id,
      },
      trace: {
        traceId: randomUUID(),
        correlationId: "partial",
        causationId: "fixture",
      },
      stage: "partial",
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:01.000Z",
      durationMs: 1_000,
      contextIds: ["context"],
      metricResults: [summary],
      cleanupPolicy: "leave-running",
    };
    service.reportListeningJob(job);
    const request = { sessionId: owner.id, agentId: agent.id };
    const page = await service.listListeningJobs(request);
    expect(page.jobs[0]).toMatchObject({
      stage: "partial",
      contextIds: ["context"],
      metricResults: [
        {
          outcome: "partial",
          metrics: [
            { metric: "level", status: "complete" },
            {
              metric: "spectral-centroid",
              status: "partial",
              missingRecords: 1,
            },
            { metric: "attacks", status: "complete" },
          ],
        },
      ],
    });
    expect(JSON.stringify(page)).not.toContain("secret-metric-listener");
    expect(page.jobs[0]!.error).toBeUndefined();
    expect(
      events.some(
        (event) =>
          event.type === "listening.changed" &&
          event.page.jobs.some((entry) => entry.stage === "partial"),
      ),
    ).toBe(true);
    summary.metrics[1]!.missingRecords = 999;
    expect(
      (await service.listListeningJobs(request)).jobs[0]!.metricResults![0]!
        .metrics[1]!.missingRecords,
    ).toBe(1);
    service.reportListeningJob({
      ...job,
      metricResults: page.jobs[0]!.metricResults!,
      stage: "capturing",
    });
    expect((await service.listListeningJobs(request)).jobs[0]!.stage).toBe(
      "partial",
    );
    await service.stop();
  });

  it("publishes bounded redacted owned listening lifecycle and traced read-only inventory without model-agent query attribution", async () => {
    const records: Parameters<DesktopEventJournal["enqueue"]>[0][] = [];
    const eventJournal = {
      enqueue: vi.fn(
        async (event: Parameters<DesktopEventJournal["enqueue"]>[0]) => {
          records.push(event);
        },
      ),
      enqueueConfigurationSnapshot: vi.fn().mockResolvedValue(undefined),
      shutdown: vi.fn().mockResolvedValue(undefined),
    } as unknown as DesktopEventJournal;
    const { service, events, agent } = await harness({}, { eventJournal });
    await service.start();
    const first = (await service.listActiveAgents())[0]!;
    const second = await service.createActiveAgent("default");
    const owner = (await service.getSessions()).find((value) =>
      value.activeAgents.some(({ id }) => id === first.id),
    )!;
    const trace = {
      traceId: randomUUID(),
      correlationId: "synthetic-lifecycle",
      causationId: "fixture",
    };
    const job: ListeningJob = {
      passId: "synthetic-service-pass",
      owner: {
        sessionId: owner.id,
        liveSetId: owner.liveSetId,
        agentId: first.id,
      },
      trace,
      stage: "queued",
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:00.000Z",
      durationMs: 0,
      contextIds: [],
      cleanupPolicy: "leave-running",
    };
    const failureDetail = [
      "Synthetic fixture:",
      "Bearer",
      "secret-do-not-expose-1234567890",
    ].join(" ");
    expect(failureDetail).toContain("secret-do-not-expose");
    for (const stage of [
      "queued",
      "validating",
      "reserving-context",
      "arming",
      "starting-playback",
      "capturing",
      "persisting",
      "failed",
    ] as const)
      service.reportListeningJob({
        ...job,
        stage,
        error: failureDetail,
        durationMs: 2000,
        session: {
          clipName: failureDetail,
          trackName: "MIDI track",
          sceneIndex: 0,
          durationBeats: 4,
          launch: { state: "queued", mutationState: "indeterminate" },
        },
      });
    service.reportListeningJob({ ...job, stage: "queued" });
    const queryTrace = {
      ...trace,
      traceId: randomUUID(),
      causationId: "query",
    };
    const request = {
      sessionId: owner.id,
      agentId: first.id,
      trace: queryTrace,
    };
    const result = await service.listListeningJobs(request);
    expect(result.jobs).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      stage: "failed",
      evidence: "lifecycle-only",
      cleanupPolicy: "leave-running",
      session: {
        trackName: "MIDI track",
        durationBeats: 4,
        launch: { state: "queued", mutationState: "indeterminate" },
      },
    });
    expect(JSON.stringify(result)).not.toContain("secret-do-not-expose");
    result.jobs.splice(0);
    expect((await service.listListeningJobs(request)).jobs).toHaveLength(1);
    expect(
      (await service.listListeningJobs({ ...request, agentId: second.id }))
        .jobs,
    ).toEqual([]);
    await expect(
      service.listListeningJobs({ ...request, sessionId: "foreign" }),
    ).rejects.toThrow("Unknown App session");
    await expect(
      service.listListeningJobs({ ...request, agentId: randomUUID() }),
    ).rejects.toThrow("Unknown App session");
    await expect(
      service.listListeningJobs({ ...request, limit: 101 }),
    ).rejects.toThrow();
    expect(() =>
      service.reportListeningJob({
        ...job,
        owner: { ...job.owner, liveSetId: "foreign" },
      }),
    ).toThrow("owner");
    expect(() =>
      service.reportListeningJob({
        ...job,
        owner: { ...job.owner, agentId: second.id },
      }),
    ).toThrow("rebound");
    expect(() =>
      service.reportListeningJob({ ...job, cleanupPolicy: "stop-owned" }),
    ).not.toThrow();
    expect(() =>
      service.reportListeningJob({ ...job, passId: "x".repeat(129) }),
    ).toThrow();
    await settle();
    const queryEvents = records.filter(
      (value) => value.trace?.traceId === queryTrace.traceId,
    );
    expect(queryEvents.slice(0, 4).map((value) => value.stage)).toEqual([
      "queued",
      "started",
      "progress",
      "completed",
    ]);
    expect(
      queryEvents.every((value) => value.activeAgentId === undefined),
    ).toBe(true);
    expect(
      queryEvents.every((value) => typeof value.durationMs === "number"),
    ).toBe(true);
    expect(queryEvents[1]?.causationId).toBe(queryEvents[0]?.id);
    expect(JSON.stringify(records)).not.toContain("secret-do-not-expose");
    expect(events.some((event) => event.type === "listening.changed")).toBe(
      true,
    );
    const cancellationTrace = {
      ...trace,
      traceId: randomUUID(),
      causationId: "cancel",
    };
    vi.spyOn(agent, "cancelManagedAgent").mockRejectedValueOnce(
      new DOMException(failureDetail, "AbortError"),
    );
    const cancellation = service.cancelActiveAgent(first.id, {
      sessionId: owner.id,
      trace: cancellationTrace,
    });
    await expect(cancellation).rejects.toMatchObject({ name: "AbortError" });
    await expect(cancellation).rejects.not.toThrow("secret-do-not-expose");
    await settle();
    const cancellationEvents = records.filter(
      (value) => value.trace?.traceId === cancellationTrace.traceId,
    );
    expect(cancellationEvents.map((value) => value.stage)).toEqual([
      "queued",
      "started",
      "progress",
      "cancelled",
    ]);
    expect(
      cancellationEvents.every((value) => value.activeAgentId === undefined),
    ).toBe(true);
    expect(JSON.stringify(cancellationEvents)).not.toContain(
      "secret-do-not-expose",
    );
    await service.stop();
    expect(
      events.some(
        (event) =>
          event.type === "listening.reset" && event.reason === "shutdown",
      ),
    ).toBe(true);
    expect(() => service.reportListeningJob(job)).toThrow("owner");
  });

  it("bounds active listening jobs, evicts only terminal entries and resets inventory when ownership disappears", async () => {
    const { service, events } = await harness();
    await service.start();
    const first = (await service.listActiveAgents())[0]!;
    const owner = (await service.getSessions()).find((value) =>
      value.activeAgents.some(({ id }) => id === first.id),
    )!;
    const job: ListeningJob = {
      passId: "synthetic-bounded",
      owner: {
        sessionId: owner.id,
        liveSetId: owner.liveSetId,
        agentId: first.id,
      },
      trace: {
        traceId: randomUUID(),
        correlationId: "synthetic",
        causationId: "fixture",
      },
      stage: "queued",
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:00.000Z",
      durationMs: 0,
      contextIds: [],
    };
    for (let index = 0; index < 100; index++)
      service.reportListeningJob({ ...job, passId: `synthetic-${index}` });
    expect(() => service.reportListeningJob(job)).toThrow("inventory is full");
    service.reportListeningJob({
      ...job,
      passId: "synthetic-0",
      stage: "completed",
    });
    service.reportListeningJob(job);
    const page = await service.listListeningJobs({
      sessionId: owner.id,
      agentId: first.id,
    });
    expect(page.jobs).toHaveLength(100);
    expect(page.jobs.some(({ passId }) => passId === "synthetic-0")).toBe(
      false,
    );
    expect(() =>
      service.reportListeningJob({
        ...job,
        passId: "synthetic-0",
        stage: "completed",
      }),
    ).toThrow("owner");
    await service.deactivateActiveAgent(first.id);
    expect(
      events.some(
        (event) =>
          event.type === "listening.reset" &&
          event.reason === "ownership-changed",
      ),
    ).toBe(true);
    await service.stop();
  });

  it("uses original managed cancellation after SDK idle and denies stale-session and failed cancellations explicitly", async () => {
    const { service, agent } = await harness();
    await service.start();
    const first = (await service.listActiveAgents())[0]!;
    const owner = (await service.getSessions()).find((value) =>
      value.activeAgents.some(({ id }) => id === first.id),
    )!;
    const cancel = vi
      .spyOn(agent, "cancelManagedAgent")
      .mockResolvedValueOnce(true);
    await expect(
      service.cancelActiveAgent(first.id, { sessionId: owner.id }),
    ).resolves.toEqual({ cancelled: true });
    expect(cancel).toHaveBeenCalledWith(first.id);
    await expect(
      service.cancelActiveAgent(first.id, { sessionId: "stale" }),
    ).rejects.toThrow("selected App session changed");
    expect(cancel).toHaveBeenCalledTimes(1);
    cancel.mockRejectedValueOnce(new Error("Synthetic cleanup failed"));
    await expect(
      service.cancelActiveAgent(first.id, { sessionId: owner.id }),
    ).rejects.toThrow("cleanup failed");
    await service.stop();
  });

  it("resets closed-session lifecycle without accepting retired late callbacks on resume", async () => {
    const { service, events } = await harness();
    await service.start();
    const first = (await service.listActiveAgents())[0]!;
    const owner = (await service.getSessions()).find((value) =>
      value.activeAgents.some(({ id }) => id === first.id),
    )!;
    const job: ListeningJob = {
      passId: "synthetic-closed-pass",
      owner: {
        sessionId: owner.id,
        liveSetId: owner.liveSetId,
        agentId: first.id,
      },
      trace: {
        traceId: randomUUID(),
        correlationId: "synthetic",
        causationId: "fixture",
      },
      stage: "cancelled",
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:00.000Z",
      durationMs: 1000,
      contextIds: [],
    };
    service.reportListeningJob(job);
    await service.closeSession();
    expect(
      events.some(
        (event) =>
          event.type === "listening.reset" && event.reason === "session-closed",
      ),
    ).toBe(true);
    expect(
      (
        await service.listListeningJobs({
          sessionId: owner.id,
          agentId: first.id,
        })
      ).jobs,
    ).toEqual([]);
    await service.resumeSession(owner.id);
    expect(() => service.reportListeningJob(job)).toThrow("owner");
    await service.stop();
  });

  it("maps missing CLI authentication and refreshes through the application", async () => {
    const { service, application } = await harness(
      {},
      { copilotCliAvailable: false },
    );
    const getAuthenticationStatus = vi
      .spyOn(application, "getAuthenticationStatus")
      .mockResolvedValueOnce({
        state: "authentication-required",
        message: "Not authenticated",
      })
      .mockResolvedValueOnce({
        state: "authenticated",
        authType: "gh-cli",
        host: "https://github.com",
        login: "octocat",
      });
    const refreshAuthentication = vi
      .spyOn(application, "refreshAuthentication")
      .mockResolvedValue({
        state: "authenticated",
        authType: "gh-cli",
      });
    await service.start();

    await expect(service.getCopilotAuthStatus()).resolves.toEqual({
      state: "cli-unavailable",
      message:
        "GitHub CLI was not found. Install GitHub CLI and run 'gh auth login'.",
    });
    await expect(service.refreshCopilotAuthentication()).resolves.toEqual({
      state: "authenticated",
      authType: "gh-cli",
      host: "https://github.com",
      login: "octocat",
    });
    expect(refreshAuthentication).toHaveBeenCalledOnce();
    expect(getAuthenticationStatus).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("uses root pagination for history and preserves trace page metadata", async () => {
    const traceId = "00000000-0000-4000-8000-000000000100";
    const roots = {
      version: 2 as const,
      items: [
        {
          rootTraceId: traceId,
          eventCount: 2,
          firstSequence: 1,
          lastSequence: 2,
          firstOccurredAt: "2026-01-01T00:00:00.000Z",
          lastOccurredAt: "2026-01-01T00:00:01.000Z",
          firstEventName: "agent.turn",
          lastEventName: "agent.completed",
          hasErrors: false,
        },
      ],
      page: {
        limit: 10,
        returnedItems: 1,
        totalItems: 1,
        hasMore: false,
        order: "desc" as const,
      },
    };
    const trace = {
      version: 2 as const,
      items: [],
      page: {
        limit: 10,
        returnedItems: 0,
        totalItems: 2,
        hasMore: true,
        order: "asc" as const,
      },
      nextCursor: "next",
      trace: {
        rootTraceId: traceId,
        totalEvents: 2,
        firstSequence: 1,
        lastSequence: 2,
      },
    };
    const readRootTraces = vi.fn().mockResolvedValue(roots);
    const readTrace = vi.fn().mockResolvedValue(trace);
    const { service } = await harness(
      {},
      {
        eventJournal: {
          readRootTraces,
          readTrace,
        } as unknown as DesktopEventJournal,
      },
    );

    await expect(
      service.searchEventHistory({ limit: 10, order: "desc" }),
    ).resolves.toEqual(roots);
    await expect(
      service.getEventTrace(traceId, { limit: 10, order: "asc" }),
    ).resolves.toEqual(trace);
    expect(readRootTraces).toHaveBeenCalledWith({
      limit: 10,
      order: "desc",
    });

    expect(readTrace).toHaveBeenCalledWith(traceId, {
      limit: 10,
      order: "asc",
    });
  });

  it("delegates typed agent History and surfaces unavailable journals", async () => {
    const readAgentHistory = vi
      .fn()
      .mockResolvedValue({ version: 1, items: [] });
    const { service } = await harness(
      {},
      {
        eventJournal: { readAgentHistory } as unknown as DesktopEventJournal,
      },
    );
    const query = {
      appSessionId: "app",
      agentSessionId: "sdk",
      turnId: "turn",
      limit: 100,
    };
    await expect(service.readAgentHistory(query)).resolves.toEqual({
      version: 1,
      items: [],
    });
    expect(readAgentHistory).toHaveBeenCalledExactlyOnceWith(query);
    readAgentHistory.mockRejectedValueOnce(new Error("journal unavailable"));
    await expect(service.readAgentHistory(query)).rejects.toThrow(
      "journal unavailable",
    );
  });

  it("keeps queries and shutdown bound to a recovered journal after retention fails", async () => {
    const roots = {
      version: 2 as const,
      items: [],
      page: {
        limit: 10,
        returnedItems: 0,
        totalItems: 0,
        hasMore: false,
        order: "desc" as const,
      },
    };
    const journal = (readRoots = vi.fn().mockResolvedValue(roots)) => ({
      enqueue: vi.fn().mockResolvedValue(undefined),
      enqueueConfigurationSnapshot: vi.fn().mockResolvedValue(undefined),
      readRootTraces: readRoots,
      readTrace: vi.fn(),
      readConfigurationSnapshots: vi.fn(),
      getHealth: vi.fn().mockResolvedValue({
        retention: {
          maxAgeDays: 30,
          maxBytes: 250 * 1024 * 1024,
        },
      }),
      runRetention: vi.fn(),
      deleteTrace: vi.fn(),
      clear: vi.fn(),
      shutdown: vi.fn().mockResolvedValue(undefined),
    });

    const first = journal();
    const recovered = journal();
    const open = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("replacement denied"))
      .mockResolvedValueOnce(recovered);
    const host = await DesktopJournalHost.create({
      path: "journal.sqlite",
      retention: { maxAgeDays: 30, maxBytes: 250 * 1024 * 1024 },
      enabled: true,
      open: open as never,
    });
    const { service } = await harness(
      {},
      {
        eventJournal: host,
        reconfigureEventJournal: (policy) => host.reconfigure(policy),
      },
    );
    await service.start();
    const preferences = await service.getPreferences();

    await expect(
      service.setPreferences({
        ...preferences,
        eventHistoryRetentionDays: 7,
      }),
    ).rejects.toThrow("replacement denied");
    await expect(service.getPreferences()).resolves.toEqual(preferences);
    await expect(service.getDiagnostics()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Event journal", status: "warn" }),
      ]),
    );
    await expect(
      service.searchEventHistory({ limit: 10, order: "desc" }),
    ).resolves.toEqual(roots);
    expect(recovered.readRootTraces).toHaveBeenCalledOnce();

    await service.stop();
    expect(first.shutdown).toHaveBeenCalledOnce();
    expect(recovered.shutdown).toHaveBeenCalledOnce();
  });

  it("journals grouped operation identity and action", async () => {
    const entries: Parameters<DesktopEventJournal["enqueue"]>[0][] = [];
    const enqueue = vi.fn(
      async (entry: Parameters<DesktopEventJournal["enqueue"]>[0]) => {
        entries.push(entry);
      },
    );
    const eventJournal = {
      enqueue,
      enqueueConfigurationSnapshot: vi.fn().mockResolvedValue(undefined),
      readRootTraces: vi.fn(),
      readTrace: vi.fn(),
      readConfigurationSnapshots: vi.fn(),
      getHealth: vi.fn(),
      runRetention: vi.fn(),
      deleteTrace: vi.fn(),
      shutdown: vi.fn(),
    } as unknown as DesktopEventJournal;
    const { service, sharedEvents } = await harness({}, { eventJournal });
    await service.start();

    sharedEvents.publish({
      type: "operation.started",
      operationId: "tool-1",
      label: "Set Ableton tempo",
      toolName: "ableton_transport",
      arguments: { action: "set-tempo", tempo: 128 },
      operationDescriptorId: "transport.set_tempo",
      action: "set-tempo",
    } as never);
    sharedEvents.publish({
      type: "operation.completed",
      operationId: "tool-1",
      label: "Set Ableton tempo",
      summary: "Set Ableton tempo completed",
      toolName: "ableton_transport",
      arguments: { action: "set-tempo", tempo: 128 },
      result: JSON.stringify({ tempo: 128, verified: true }),
      durationMs: 250,
      operationDescriptorId: "transport.set_tempo",
      action: "set-tempo",
    });
    await settle();

    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(entries[0]).toMatchObject({
      name: "operation.started",
      toolName: "ableton_transport",
    });
    expect(entries[0]?.attributes).toMatchObject({
      operation_id: "tool-1",
      operation_descriptor_id: "transport.set_tempo",
      action: "set-tempo",
      request: {
        details: [{ label: "Tempo", value: "128" }],
      },
    });
    expect(entries[1]?.attributes).toMatchObject({
      operation_id: "tool-1",
      duration_ms: 250,
      request: {
        details: [{ label: "Tempo", value: "128" }],
      },
      outcome: {
        kind: "result",
      },
    });
    const outcome = entries[1]?.attributes.outcome;
    expect(
      outcome !== null && typeof outcome === "object"
        ? (outcome as { details?: unknown }).details
        : undefined,
    ).toEqual([
      { label: "Tempo", value: "128" },
      { label: "Verified", value: "true" },
    ]);
    await service.stop();
  });

  it("does not reconfigure or prune history when preference persistence fails", async () => {
    const roots = {
      version: 2 as const,
      items: [],
      page: {
        limit: 10,
        returnedItems: 0,
        totalItems: 0,
        hasMore: false,
        order: "desc" as const,
      },
    };
    const readRootTraces = vi.fn().mockResolvedValue(roots);
    const eventJournal = {
      enqueue: vi.fn(),
      enqueueConfigurationSnapshot: vi.fn(),
      readRootTraces,
      readTrace: vi.fn(),
      readConfigurationSnapshots: vi.fn(),
      getHealth: vi.fn(),
      runRetention: vi.fn(),
      deleteTrace: vi.fn(),
      clear: vi.fn(),
      shutdown: vi.fn(),
    } as unknown as DesktopEventJournal;
    const reconfigureEventJournal = vi.fn().mockResolvedValue(undefined);
    const { service, preferencesStore } = await harness(
      {},
      { eventJournal, reconfigureEventJournal },
    );
    await service.start();
    const preferences = await service.getPreferences();
    vi.spyOn(preferencesStore, "save").mockRejectedValueOnce(
      new Error("disk full"),
    );

    await expect(
      service.setPreferences({
        ...preferences,
        eventHistoryRetentionDays: 7,
      }),
    ).rejects.toThrow("disk full");
    expect(reconfigureEventJournal).not.toHaveBeenCalled();
    await expect(
      service.searchEventHistory({ limit: 10, order: "desc" }),
    ).resolves.toEqual(roots);
    expect(readRootTraces).toHaveBeenCalledOnce();
    await service.stop();
  });

  it("resolves track edit selectors into authoritative bindings before activation and reconfiguration", async () => {
    const catalog = defaultCatalog();
    catalog.definitions.push({
      name: "bass-editor",
      color: "#ffa529",
      description: "Edits only the bass track.",
      systemPrompt: "Edit the bound bass track.",
      tools: ["tracks.rename", "session.inspect"],
      resolvedTools: ["ableton_session", "ableton_tracks"],
      resolvedOperations: ["session.inspect", "tracks.rename"],
      editScope: [{ track: { name: "Bass", occurrence: 0 } }],
      skills: [],
      sourceFile: "bass-editor.yaml",
      fingerprint: "b".repeat(64),
    });
    const { service, agent, ableton, sessionStore } = await harness(
      {},
      {
        agentCatalog: {
          current: catalog,
          refresh: () => Promise.resolve(catalog),
        },
      },
    );
    await service.start();

    const created = await service.createActiveAgent("bass-editor");
    expect(created.boundTracks).toEqual([
      {
        selector: { track: { name: "Bass", occurrence: 0 } },
        projectId: "set-fake",
        trackReference: ableton.state.snapshot.tracks[0]?.reference,
        trackIndex: 0,
        expectedName: "Bass",
      },
    ]);
    expect(agent.managedConfigurations.get(created.id)).toMatchObject({
      editScope: [{ track: { name: "Bass", occurrence: 0 } }],
      boundTracks: created.boundTracks,
    });
    expect((await sessionStore.load())[0]?.activeAgents).toContainEqual(
      expect.objectContaining({
        id: created.id,
        boundTracks: created.boundTracks,
      }),
    );

    await expect(
      service.configureActiveAgent(created.id, {
        editScope: [{ track: { name: "Bass", occurrence: 1 } }],
      }),
    ).rejects.toMatchObject({ code: "binding_missing" });
    expect(agent.managedConfigurations.get(created.id)?.boundTracks).toEqual(
      created.boundTracks,
    );
    await service.stop();
  });

  it("manages duplicate definition instances with independent history, selection, and reset snapshots", async () => {
    const initial = defaultCatalog();
    initial.definitions[0]!.skills = ["analyze"];
    initial.skills = [
      {
        name: "analyze",
        description: "Analyze material.",
        sourceFile: "skills/analyze/SKILL.md",
        fingerprint: "c".repeat(64),
      },
    ];
    const refreshed = desktopAgentCatalogSchema.parse({
      ...initial,
      definitions: initial.definitions.map((definition) => ({
        ...definition,
        systemPrompt: "Use the refreshed definition.",
        fingerprint: "b".repeat(64),
      })),
    });
    const agentCatalog = {
      current: initial,
      refreshCount: 0,
      async refresh() {
        this.refreshCount += 1;
        if (this.refreshCount === 1) return initial;
        this.current = refreshed;
        return refreshed;
      },
    };
    const { service, agent, sessionStore } = await harness(
      {},
      { agentCatalog },
    );
    await service.start();

    const first = await service.createActiveAgent("default");
    const second = await service.createActiveAgent("default");
    const selection = [
      { id: "track:1", kind: "track" as const, label: "Drums" },
      { id: "clip:2", kind: "clip" as const, label: "Main Beat" },
      { id: "device:3", kind: "device" as const, label: "Drum Rack" },
    ];
    expect(first.id).not.toBe(second.id);
    expect(
      (await service.listActiveAgents()).filter(
        ({ definitionName }) => definitionName === "default",
      ),
    ).toHaveLength(3);
    await service.setActiveAgentMode(second.id, "plan");
    expect(
      (await service.listActiveAgents()).find(({ id }) => id === second.id)
        ?.mode,
    ).toBe("plan");
    await expect(
      service.resolveActiveAgentPlan(second.id, {
        requestId: "plan-request",
        approved: true,
        selectedAction: "interactive",
      }),
    ).resolves.toBe(true);
    expect(
      (await service.listActiveAgents()).find(({ id }) => id === second.id)
        ?.mode,
    ).toBe("interactive");

    await service.sendToActiveAgent(first.id, "first history", []);
    await settle();
    await service.setContext([
      { id: "track:1", kind: "track", label: "Stale drums" },
    ]);
    await service.sendToActiveAgent(second.id, "second history", selection);
    await settle();
    await service.invokeActiveAgentSkill(
      second.id,
      "analyze",
      "the drums",
      selection,
    );
    await settle();
    const managedPrompts = agent.managedPrompts.get(second.id) ?? [];
    expect(managedPrompts[0]).not.toContain("Mode:");
    expect(managedPrompts[0]).toContain("- track: Drums (track:1)");
    expect(managedPrompts[0]).not.toContain("Stale drums");
    expect(managedPrompts[0]?.match(/- track:/g)).toHaveLength(1);
    expect(managedPrompts[0]).toContain("- clip: Main Beat (clip:2)");
    expect(managedPrompts[0]).toContain("- device: Drum Rack (device:3)");
    expect(managedPrompts[0]?.endsWith("second history")).toBe(true);
    expect(managedPrompts[1]).not.toContain("Mode:");
    expect(managedPrompts[1]).toContain("- track: Drums (track:1)");
    expect(managedPrompts[1]?.match(/- track:/g)).toHaveLength(1);
    expect(managedPrompts[1]?.endsWith("the drums")).toBe(true);
    await expect(
      service.invokeActiveAgentSkill(second.id, "missing", "", []),
    ).rejects.toThrow("Unknown skill");
    expect(
      (await service.hydrateActiveAgentHistory(first.id)).some(
        ({ role, content }) =>
          role === "user" && content.includes("first history"),
      ),
    ).toBe(true);
    expect(
      (await service.hydrateActiveAgentHistory(second.id)).some(
        ({ role, content }) =>
          role === "user" && content.includes("second history"),
      ),
    ).toBe(true);
    await service.renameActiveAgent(second.id, "Drum specialist");
    const configured = await service.configureActiveAgent(second.id, {
      systemPrompt: "Focus only on drums.",
    });
    expect(configured.modified).toBe(true);
    await service.selectActiveAgent(second.id);
    expect((await sessionStore.load())[0]?.selectedAgentInstanceId).toBe(
      second.id,
    );

    await service.refreshAgentCatalog();
    expect(
      (await service.listActiveAgents()).find(({ id }) => id === first.id)
        ?.definitionFingerprint,
    ).toBe("a".repeat(64));
    const reset = await service.resetActiveAgent(second.id);
    expect(reset).toMatchObject({
      id: second.id,
      label: "Default",
      definitionFingerprint: "b".repeat(64),
      modified: false,
      config: { systemPrompt: "Use the refreshed definition." },
    });
    expect(agent.managedConfigurations.get(second.id)?.systemPrompt).toBe(
      "Use the refreshed definition.",
    );
    await expect(service.createActiveAgent("missing")).rejects.toThrow(
      "Agent definition 'missing' not found",
    );
    await expect(
      service.selectActiveAgent("00000000-0000-4000-8000-000000000099"),
    ).rejects.toThrow("not found");
    await service.stop();
  });

  it("changes one agent model and reasoning with a fresh session while preserving instance state", async () => {
    const liveEvents = new FakeLiveEventRuntime();
    const catalog = defaultCatalog();
    const { service, agent, approvals, sharedEvents, sessionStore, events } =
      await harness(
        {},
        {
          liveEvents,
          agentCatalog: {
            current: catalog,
            refresh: () => Promise.resolve(catalog),
          },
        },
      );
    agent.models = [agentModel("model-a"), agentModel("model-b")];
    await service.start();
    const original = (await service.listActiveAgents())[0]!;
    const createManagedAgent = vi.spyOn(agent, "createManagedAgent");
    await service.assignOutput(original.id, "producer-1");
    const event = await service.createLiveEvent({
      kind: "track.playing_clip_changed",
      classification: "discrete",
      name: "Keys clip",
      enabled: true,
      target: { track: { name: "Keys", occurrence: 0 } },
    });
    await service.assignLiveEventListener(original.id, event.id, {
      enabled: true,
      responseMode: "automatic",
      messagePrefix: "Check it.",
    });
    await service.setAutoApproval(original.id, true);
    sharedEvents.publish({
      type: "agent.live_event_trigger_changed",
      trigger: {
        deliveryId: "model-trigger",
        occurrenceId: "00000000-0000-4000-8000-000000000101",
        eventId: "live-event.00000000-0000-4000-8000-000000000001",
        listenerId: "event-listener.00000000-0000-4000-8000-000000000001",
        agentInstanceId: original.id,
        sdkSessionId: original.sdkSessionId!,
        kind: "track.triggered_clip_changed",
        sourceTrack: "Lead drum",
        state: {
          kind: "track.triggered_clip_changed",
          state: { state: "session-clip", slotIndex: 1 },
        },
        observedAt: "2026-08-30T20:00:00.000Z",
        occurrence: "{}",
        summary: "Queued pattern2 in scene 2",
        status: "completed",
        updatedAt: "2026-08-30T20:00:01.000Z",
      },
    });
    await settle();
    await settle();
    const pendingApproval = approvals.request({
      metadata: {
        name: "ableton_tracks",
        title: "Create track",
        risk: "reversible",
        duration: "short",
        mutationTarget: "session",
        operationId: "tracks.create",
        action: "create",
      },
      arguments: { action: "create", kind: "midi" },
      agentInstanceId: original.id,
      sdkSessionId: original.sdkSessionId!,
    });
    const before = (await service.listActiveAgents())[0]!;
    const eventStart = events.length;

    const changed = await service.setActiveAgentConversationSettings(
      original.id,
      { model: "model-a", reasoningEffort: "high" },
    );

    expect(changed).toMatchObject({
      id: original.id,
      label: original.label,
      model: "model-a",
      reasoningEffort: "high",
      config: original.config,
      boundTracks: original.boundTracks,
      eventListeners: before.eventListeners,
      outputSubscriptions: before.outputSubscriptions,
      autoApprove: true,
      triggerHistory: [],
      forkedHistory: [],
    });
    expect(changed.eventListeners).toEqual(before.eventListeners);
    expect(changed.sdkSessionId).not.toBe(original.sdkSessionId);
    expect(createManagedAgent).toHaveBeenCalledOnce();
    expect(agent.managedConfigurations.get(original.id)?.model).toBe("model-a");
    expect(agent.managedConfigurations.get(original.id)?.reasoningEffort).toBe(
      "high",
    );
    expect((await service.getSessions())[0]?.selectedAgentInstanceId).toBe(
      original.id,
    );
    await expect(pendingApproval).resolves.toBe(false);
    expect(approvals.pendingCount).toBe(0);
    expect(events.slice(eventStart)).toContainEqual({
      type: "agent.instance_changed",
      instance: changed,
      change: "conversation-settings-changed",
    });
    expect((await sessionStore.load())[0]?.activeAgents[0]).toMatchObject({
      id: original.id,
      model: "model-a",
      reasoningEffort: "high",
      triggerHistory: [],
    });

    Object.assign(catalog.definitions[0]!, {
      label: "Updated default",
      fingerprint: "b".repeat(64),
      model: "model-b",
      reasoningEffort: "low",
      autoApprove: false,
    });
    const reset = await service.resetActiveAgent(original.id);
    expect(reset).toMatchObject({
      label: "Updated default",
      definitionFingerprint: "b".repeat(64),
      model: "model-b",
      reasoningEffort: "low",
      autoApprove: false,
    });
    expect(before.eventListeners).not.toHaveLength(0);
    expect(reset.eventListeners).toEqual(before.eventListeners);
    expect(reset.outputSubscriptions).toEqual(before.outputSubscriptions);
    expect(agent.managedConfigurations.get(original.id)?.model).toBe("model-b");
    expect(agent.managedConfigurations.get(original.id)?.reasoningEffort).toBe(
      "low",
    );
    await service.stop();
  });

  it("replaces the conversation once when only reasoning changes", async () => {
    const { service, agent } = await harness();
    agent.models = [agentModel("model-a")];
    await service.start();
    const original = (await service.listActiveAgents())[0]!;
    const configured = await service.setActiveAgentConversationSettings(
      original.id,
      { model: "model-a", reasoningEffort: "low" },
    );
    const createManagedAgent = vi.spyOn(agent, "createManagedAgent");

    const changed = await service.setActiveAgentConversationSettings(
      original.id,
      { model: "model-a", reasoningEffort: "high" },
    );

    expect(createManagedAgent).toHaveBeenCalledOnce();
    expect(changed.model).toBe("model-a");
    expect(changed.reasoningEffort).toBe("high");
    expect(changed.sdkSessionId).not.toBe(configured.sdkSessionId);
    await service.stop();
  });

  it("rejects session switching while conversation settings are changing", async () => {
    const { service, agent } = await harness();
    agent.models = [agentModel("model-a")];
    await service.start();
    const session = (await service.getSessions())[0]!;
    const original = session.activeAgents[0]!;
    const models = deferred<readonly DesktopAgentModel[]>();
    vi.spyOn(agent, "listModels").mockReturnValueOnce(models.promise);

    const changing = service.setActiveAgentConversationSettings(original.id, {
      model: "model-a",
    });
    await settle();

    await expect(service.resumeSession(session.id)).rejects.toThrow(
      "conversation settings are changing",
    );

    models.resolve([agentModel("model-a")]);
    await expect(changing).resolves.toMatchObject({ model: "model-a" });
    await service.stop();
  });

  it.each(["model-a", null])(
    "keeps a chat model separate from the %s definition default across restart",
    async (defaultModel) => {
      const catalog = defaultCatalog();
      catalog.definitions[0]!.model = defaultModel;
      const agentCatalog = { current: catalog, refresh: async () => catalog };
      const first = await harness({}, { agentCatalog });
      await first.service.start();
      const original = (await first.service.listActiveAgents())[0]!;
      vi.spyOn(first.application, "sendToManagedAgent").mockImplementation(
        async (_id, _message, _mode, handoff) => {
          await handoff!.applied(
            { model: handoff!.model },
            original.sdkSessionId!,
          );
          return "reply";
        },
      );
      await first.service.sendToActiveAgent(
        original.id,
        "Remember the drum track",
        [],
        "interactive",
        "model-b",
      );
      await vi.waitFor(async () =>
        expect((await first.service.listActiveAgents())[0]).toMatchObject({
          chatModel: { model: "model-b" },
          lifecycle: "ready",
          sdkSessionId: original.sdkSessionId,
        }),
      );
      await first.service.stop();
      const second = createFakeApplication();
      const reopened = new HeadlessDesktopService({
        application: second.application,
        approvals: new ApprovalCoordinator(),
        preferencesStore: first.preferencesStore,
        sessionStore: first.sessionStore,
        liveSetSessionStore: first.liveSetSessionStore,
        agentCatalog,
      });
      await reopened.start();
      expect(second.agent.managedConfigurations.get(original.id)?.model).toBe(
        "model-b",
      );
      expect(catalog.definitions[0]?.model).toBe(defaultModel);
      const fresh = await reopened.createActiveAgent("default");
      expect(second.agent.managedConfigurations.get(fresh.id)?.model).toBe(
        defaultModel ?? undefined,
      );
      expect(
        (await reopened.listActiveAgents()).find(
          (agent) => agent.id === original.id,
        )?.sdkSessionId,
      ).toBe(original.sdkSessionId);
      await reopened.stop();
    },
  );

  it("restores persisted per-agent conversation settings after a desktop restart", async () => {
    const directory = await temporaryDirectory();
    const preferencesStore = new JsonPreferencesStore(
      join(directory, "preferences.json"),
    );
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    const catalog = defaultCatalog();
    const first = createFakeApplication();
    first.agent.models = [agentModel("model-a")];
    const firstService = new HeadlessDesktopService({
      application: first.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore,
      sessionStore,
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
    });
    await firstService.start();
    const original = (await firstService.listActiveAgents())[0]!;
    const changed = await firstService.setActiveAgentConversationSettings(
      original.id,
      { model: "model-a", reasoningEffort: "high" },
    );
    await firstService.stop();

    const second = createFakeApplication();
    const secondService = new HeadlessDesktopService({
      application: second.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore,
      sessionStore,
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
    });
    await secondService.start();

    expect(await secondService.listActiveAgents()).toEqual([
      expect.objectContaining({
        id: original.id,
        model: "model-a",
        reasoningEffort: "high",
        sdkSessionId: changed.sdkSessionId,
      }),
    ]);
    expect(second.agent.managedConfigurations.get(original.id)?.model).toBe(
      "model-a",
    );
    expect(
      second.agent.managedConfigurations.get(original.id)?.reasoningEffort,
    ).toBe("high");
    await secondService.stop();
  });

  it("rejects invalid or busy conversation settings and rolls back failed replacements", async () => {
    const { service, agent, sessionStore, events } = await harness();
    agent.models = [
      agentModel("disabled", { policyState: "disabled" }),
      agentModel("low-only", {
        supportedReasoningEfforts: ["low"],
        defaultReasoningEffort: "low",
      }),
      agentModel("fixed", {
        capabilities: {
          vision: false,
          reasoningEffort: false,
        },
        supportedReasoningEfforts: [],
        defaultReasoningEffort: undefined,
      }),
      agentModel("valid"),
    ];
    await service.start();
    const original = (await service.listActiveAgents())[0]!;
    const create = vi.spyOn(agent, "createManagedAgent");

    await expect(
      service.setActiveAgentConversationSettings(original.id, {}),
    ).resolves.toBe(original);
    expect(create).not.toHaveBeenCalled();
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "missing",
      }),
    ).rejects.toThrow("unavailable");
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "disabled",
      }),
    ).rejects.toThrow("disabled by policy");
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "low-only",
        reasoningEffort: "high",
      }),
    ).rejects.toThrow("does not support");
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        reasoningEffort: "low",
      }),
    ).rejects.toThrow("SDK default");
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "fixed",
        reasoningEffort: "high",
      }),
    ).rejects.toThrow("does not support");
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "valid",
        reasoningEffort: "max",
      }),
    ).rejects.toThrow("does not support");

    agent.setBehavior({ block: true });
    await service.sendToActiveAgent(original.id, "hold");
    await settle();
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "valid",
      }),
    ).rejects.toThrow("turn in progress");
    agent.release();
    await settle();
    agent.setBehavior({});

    create.mockRejectedValueOnce(new Error("creation failed"));
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "valid",
      }),
    ).rejects.toThrow("creation failed");
    expect(agent.getManagedAgentSessionId(original.id)).toBe(
      original.sdkSessionId,
    );

    const eventStart = events.length;
    const save = vi
      .spyOn(sessionStore, "save")
      .mockRejectedValueOnce(new Error("persistence failed"));
    const resume = vi.spyOn(agent, "resumeManagedAgent");
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "valid",
        reasoningEffort: "high",
      }),
    ).rejects.toThrow("persistence failed");
    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({ instanceId: original.id }),
      original.sdkSessionId,
    );
    expect(resume.mock.calls[0]?.[0]).not.toHaveProperty("model");
    expect(resume.mock.calls[0]?.[0]).not.toHaveProperty("reasoningEffort");
    expect(agent.getManagedAgentSessionId(original.id)).toBe(
      original.sdkSessionId,
    );
    expect((await service.listActiveAgents())[0]).not.toHaveProperty("model");
    expect(
      events
        .slice(eventStart)
        .some(
          (event) =>
            event.type === "agent.instance_changed" &&
            event.change === "conversation-settings-changed",
        ),
    ).toBe(false);

    const cleanupEventStart = events.length;
    save.mockRejectedValueOnce(new Error("persistence failed again"));
    resume.mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(
      service.setActiveAgentConversationSettings(original.id, {
        model: "valid",
      }),
    ).rejects.toThrow("rollback was incomplete");
    expect(
      events
        .slice(cleanupEventStart)
        .some(
          (event) =>
            event.type === "agent.instance_changed" &&
            event.change === "conversation-settings-changed",
        ),
    ).toBe(false);
    await service.stop();
  });

  it("persists per-instance auto approval and reset adopts definition state", async () => {
    const published: string[][] = [];
    const {
      service,
      sessionStore,
      liveSetSessionStore,
      preferencesStore,
      events,
    } = await harness(
      {},
      {
        onAutoApprovedAgentIdsChange: (ids) => published.push([...ids].sort()),
      },
    );
    await service.start();
    const [first] = await service.listActiveAgents();
    expect(first?.autoApprove).toBe(false);
    expect(published.at(-1)).toEqual([]);

    const second = await service.createActiveAgent("default");
    expect(second.autoApprove).toBe(false);
    expect(published.at(-1)).toEqual([]);

    const enabled = await service.setAutoApproval(first!.id, true);
    expect(enabled.instances).toEqual([
      expect.objectContaining({ id: first!.id, autoApprove: true }),
    ]);
    expect(enabled.session.activeAgents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first!.id, autoApprove: true }),
        expect.objectContaining({ id: second.id, autoApprove: false }),
      ]),
    );
    expect(published.at(-1)).toEqual([first!.id]);

    await service.configureActiveAgent(first!.id, {
      systemPrompt: "Temporary prompt",
    });
    expect((await service.resetActiveAgent(first!.id)).autoApprove).toBe(false);

    await service.setAutoApproval("all", true);
    expect(published.at(-1)).toEqual([first!.id, second.id].sort());
    const originalSessionId = enabled.session.id;
    const otherSessionId = await service.createSession();
    expect(published.at(-1)).toEqual([]);
    await service.setAutoApproval("all", false);
    expect(
      (await service.getSessions()).find(({ id }) => id === originalSessionId)
        ?.activeAgents,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first!.id, autoApprove: true }),
        expect.objectContaining({ id: second.id, autoApprove: true }),
      ]),
    );

    await service.resumeSession(originalSessionId);
    expect(published.at(-1)).toEqual([first!.id, second.id].sort());
    await service.deactivateActiveAgent(second.id);
    expect(published.at(-1)).toEqual([first!.id]);
    expect(
      (await sessionStore.load()).find(({ id }) => id === originalSessionId)
        ?.activeAgents,
    ).toEqual([expect.objectContaining({ id: first!.id, autoApprove: true })]);
    expect(
      events.some(
        (event) =>
          event.type === "agent.instance_changed" &&
          event.instance.id === first!.id &&
          event.instance.autoApprove === true,
      ),
    ).toBe(true);
    expect(otherSessionId).not.toBe(originalSessionId);
    await service.stop();
    expect(published.at(-1)).toEqual([]);

    const restartedPublished: string[][] = [];
    const restartedFake = createFakeApplication();
    const catalog = defaultCatalog();
    const restarted = new HeadlessDesktopService({
      application: restartedFake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore,
      sessionStore,
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
      onAutoApprovedAgentIdsChange: (ids) =>
        restartedPublished.push([...ids].sort()),
    });
    await restarted.start();
    expect(restartedPublished.at(-1)).toEqual([first!.id]);
    expect((await restarted.listActiveAgents())[0]?.autoApprove).toBe(true);
    await restarted.stop();
  });

  it("closes the active App session without deleting it", async () => {
    const { service, sessionStore, events } = await harness();
    await service.start();
    const activeSessionId = (await service.listOutputs()).activeSessionId;
    expect(activeSessionId).toBeDefined();

    await service.closeSession();

    expect((await service.listOutputs()).activeSessionId).toBeUndefined();
    expect(
      (await sessionStore.load()).some(({ id }) => id === activeSessionId),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "sessions.changed" &&
          event.activeSessionId === undefined,
      ),
    ).toBe(true);
    await service.stop();
  });

  it.each([
    { initial: false, requested: true },
    { initial: true, requested: false },
  ])(
    "rolls back every auto-approval effect when an all-agent $requested save fails",
    async ({ initial, requested }) => {
      const policyReference: { current?: ApprovalPolicyController } = {};
      const published: string[][] = [];
      const {
        service,
        approvals,
        sessionStore,
        liveSetSessionStore,
        preferencesStore,
        events,
      } = await harness(
        {},
        {
          onAutoApprovedAgentIdsChange: (ids) => {
            published.push([...ids].sort());
            policyReference.current?.setAutoApprovedAgentInstanceIds(ids);
          },
        },
      );
      const policy = new ApprovalPolicyController("risky", approvals);
      policyReference.current = policy;
      await service.start();
      const first = (await service.listActiveAgents())[0]!;
      const second = await service.createActiveAgent("default");
      if (initial) await service.setAutoApproval("all", true);
      const expectedIds = initial ? [first.id, second.id].sort() : [];
      const pending = initial
        ? undefined
        : policy.request({
            metadata: abletonToolMetadata.find(
              ({ risk }) => risk === "reversible",
            )!,
            arguments: {},
            agentInstanceId: first.id,
          });
      expect(approvals.pendingCount).toBe(initial ? 0 : 1);
      events.length = 0;
      vi.spyOn(sessionStore, "save").mockRejectedValueOnce(
        new Error("strict save exploded"),
      );

      await expect(service.setAutoApproval("all", requested)).rejects.toThrow(
        "strict save exploded",
      );

      expect(
        (await service.listActiveAgents()).map(
          ({ autoApprove }) => autoApprove,
        ),
      ).toEqual([initial, initial]);
      expect(
        (await sessionStore.load())[0]?.activeAgents.map(
          ({ autoApprove }) => autoApprove,
        ),
      ).toEqual([initial, initial]);
      expect(published.at(-1)).toEqual(expectedIds);
      expect(
        events.some(
          ({ type }) =>
            type === "agent.instance_changed" || type === "sessions.changed",
        ),
      ).toBe(false);

      if (pending !== undefined) {
        expect(approvals.pendingCount).toBe(1);
        approvals.resolveAll(false);
        await expect(pending).resolves.toBe(false);
      } else {
        await expect(
          policy.request({
            metadata: abletonToolMetadata.find(
              ({ risk }) => risk === "reversible",
            )!,
            arguments: {},
            agentInstanceId: first.id,
          }),
        ).resolves.toBe(true);
      }

      await service.stop();
      const restartedFake = createFakeApplication();
      const catalog = defaultCatalog();
      const restarted = new HeadlessDesktopService({
        application: restartedFake.application,
        approvals: new ApprovalCoordinator(),
        preferencesStore,
        sessionStore,
        liveSetSessionStore,
        agentCatalog: {
          current: catalog,
          refresh: () => Promise.resolve(catalog),
        },
      });
      await restarted.start();
      expect(
        (await restarted.listActiveAgents()).map(
          ({ autoApprove }) => autoApprove,
        ),
      ).toEqual([initial, initial]);
      await restarted.stop();
    },
  );

  it("orders YOLO enable before a deferred plan update", async () => {
    await expectDeferredSessionMutationOrder({
      initialAutoApprove: false,
      requestedAutoApprove: true,
      mutate: ({ service }) =>
        service.updatePlan([
          {
            id: "ordered-plan",
            name: "Ordered plan",
            startBar: 1,
            endBar: 8,
            tracks: [],
            status: "proposed",
          },
        ]),
      isMutationApplied: (session) =>
        session.productionPlan[0]?.id === "ordered-plan",
    });
  });

  it("orders YOLO disable before a deferred output update", async () => {
    await expectDeferredSessionMutationOrder({
      initialAutoApprove: true,
      requestedAutoApprove: false,
      mutate: ({ service, first }) =>
        service.assignOutput(first.id, "producer-1").then(() => undefined),
      isMutationApplied: (session) =>
        session.activeAgents[0]?.outputSubscriptions.some(
          ({ producerId }) => producerId === "producer-1",
        ) === true,
    });
  });

  it("orders YOLO enable before a deferred agent selection", async () => {
    let selectedId: string | undefined;
    await expectDeferredSessionMutationOrder({
      initialAutoApprove: false,
      requestedAutoApprove: true,
      mutate: async ({ service, first }) => {
        selectedId = first.id;
        await service.selectActiveAgent(first.id);
      },
      isMutationApplied: (session) =>
        selectedId !== undefined &&
        session.selectedAgentInstanceId === selectedId,
    });
  });

  it("orders YOLO disable before a deferred background project update", async () => {
    await expectDeferredSessionMutationOrder({
      initialAutoApprove: true,
      requestedAutoApprove: false,
      mutate: async ({ service, ableton }) => {
        if (
          ableton.state.status.state !== "connected" ||
          !("liveSetId" in ableton.state.status)
        ) {
          throw new Error("Expected the fake Ableton service to be connected");
        }
        ableton.state.liveIdentity = {
          liveSetId: ableton.state.liveIdentity.liveSetId,
          liveSetName: "Ordered Project",
          saved: true,
          diagnostics: [],
        };
        await service.getSnapshot();
      },
      isMutationApplied: (session) => session.liveSetName === "Ordered Project",
    });
  });

  it("revalidates auto approval after a queued update races a session switch", async () => {
    const { service, agent, sessionStore } = await harness();
    await service.start();
    const source = (await service.getSessions())[0]!;
    const sourceAgent = source.activeAgents[0]!;
    const targetSessionId = await service.createSession();
    await service.resumeSession(source.id);
    const originalReconfigure = agent.reconfigureManagedAgent.bind(agent);
    const entered = deferred<void>();
    const release = deferred<void>();
    agent.reconfigureManagedAgent = async (configuration) => {
      await originalReconfigure(configuration);
      if (configuration.instanceId === sourceAgent.id) {
        entered.resolve();
        await release.promise;
      }
    };

    const configure = service.configureActiveAgent(sourceAgent.id, {
      systemPrompt: "Slow prompt",
    });
    await entered.promise;
    const update = service.setAutoApproval(sourceAgent.id, true);
    await service.resumeSession(targetSessionId);
    release.resolve();

    await expect(configure).rejects.toThrow("Active App session changed");
    await expect(update).rejects.toThrow("Active App session changed");
    expect(
      (await sessionStore.load()).find(({ id }) => id === source.id)
        ?.activeAgents[0]?.autoApprove,
    ).toBe(false);
    await service.stop();
  });

  it("drains an auto-approval save on shutdown and rejects later updates", async () => {
    const { service, sessionStore } = await harness();
    await service.start();
    const [active] = await service.listActiveAgents();
    const entered = deferred<void>();
    const release = deferred<void>();
    const originalSave = sessionStore.save.bind(sessionStore);
    vi.spyOn(sessionStore, "save").mockImplementation(async (sessions) => {
      if (sessions[0]?.activeAgents[0]?.autoApprove === true) {
        entered.resolve();
        await release.promise;
      }
      await originalSave(sessions);
    });

    const update = service.setAutoApproval(active!.id, true);
    await entered.promise;
    let stopped = false;
    const stop = service.stop().then(() => {
      stopped = true;
    });
    await expect(service.setAutoApproval(active!.id, false)).rejects.toThrow(
      "Desktop service is not accepting actions",
    );
    await settle();
    expect(stopped).toBe(false);

    release.resolve();
    await Promise.all([update, stop]);
    expect(stopped).toBe(true);
    expect((await sessionStore.load())[0]?.activeAgents[0]?.autoApprove).toBe(
      true,
    );
  });

  it("passes trusted runtime skill descriptors to skill-enabled managed agents", async () => {
    const catalog = defaultCatalog();
    catalog.definitions[0]!.skills = ["analyze"];
    catalog.skills = [
      {
        name: "analyze",
        description: "Analyze material.",
        sourceFile: "analyze/SKILL.md",
        fingerprint: "c".repeat(64),
      },
    ];
    const { service, agent } = await harness(
      {},
      {
        agentCatalog: {
          current: catalog,
          runtimeSkills: [
            {
              name: "analyze",
              description: "Analyze material.",
              sourcePath: "/canonical/desktop/skills/analyze/SKILL.md",
              fingerprint: "c".repeat(64),
            },
          ],
          refresh: () => Promise.resolve(catalog),
        },
      },
    );

    await service.start();

    const [active] = await service.listActiveAgents();
    expect(agent.managedConfigurations.get(active!.id)).toMatchObject({
      skills: ["analyze"],
      availableSkills: [
        {
          name: "analyze",
          description: "Analyze material.",
          sourcePath: "/canonical/desktop/skills/analyze/SKILL.md",
          fingerprint: "c".repeat(64),
        },
      ],
    });
    await service.stop();
  });

  it("prepares a wire once per deadline and uses its current selection without shifting playback", async () => {
    let publish: (sample: PerformanceSample | undefined) => void = () => {};
    const projectContext = {
      setProjectSelections: vi.fn(),
      refreshProjectSelections: vi.fn(),
      previewProjectContext: vi.fn(() => ({
        text: "Kick",
        status: "ready" as const,
        omittedCount: 0,
        clipCount: 1,
        noteCount: 4,
      })),
    };
    const { service, application } = await harness(
      {},
      {
        projectContext,
        playbackClock: {
          subscribe(listener) {
            publish = listener;
            return () => {};
          },
        },
      },
    );
    await service.start();
    const agent = (await service.listActiveAgents())[0]!;
    const session = (await service.getSessions()).find((s) =>
      s.activeAgents.some((a) => a.id === agent.id),
    )!;
    const sessionId = session.id;
    const selection = [
      { trackReference: randomUUID(), mode: "playing" as const },
    ];
    const change = {
      id: randomUUID(),
      name: "Drums",
      enabled: true,
      everyBars: 16,
      offsetBars: 12,
      message: "Write drums",
      agentInstanceIds: [agent.id],
    };
    const send = vi
      .spyOn(application, "sendToManagedAgent")
      .mockResolvedValue("done");
    await service.scheduleMessage({
      sessionId,
      change: { ...change, projectSelections: { [agent.id]: selection } },
    });
    expect(projectContext.setProjectSelections).toHaveBeenLastCalledWith([
      selection,
    ]);
    expect(service.previewProjectContext({ sessionId, selection }).text).toBe(
      "Kick",
    );
    expect(() =>
      service.previewProjectContext({ sessionId: randomUUID(), selection }),
    ).toThrow();
    expect(send).not.toHaveBeenCalled();
    const tick = (elapsedBars: number) =>
      publish({
        elapsedBars,
        sequence: elapsedBars,
        playing: true,
        liveSetId: session.liveSetId,
        runId: "performance",
      });
    tick(0);
    tick(9);
    expect(projectContext.refreshProjectSelections).not.toHaveBeenCalled();
    tick(10);
    tick(11);
    expect(projectContext.refreshProjectSelections).toHaveBeenCalledTimes(1);
    const updated = [{ trackReference: randomUUID(), mode: "all" as const }];
    await service.scheduleMessage({
      sessionId,
      change: { ...change, projectSelections: { [agent.id]: updated } },
    });
    tick(12);
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        agent.id,
        change.message,
        "interactive",
        undefined,
        updated,
      ),
    );
    await service.scheduleMessage({
      sessionId,
      change: { ...change, agentInstanceIds: [] },
    });
    await service.scheduleMessage({ sessionId, change });
    expect(projectContext.setProjectSelections).toHaveBeenLastCalledWith([]);
    await service.stop();
  });

  it("applies a pending chat model on the next scheduled turn only", async () => {
    let publish: (sample: PerformanceSample | undefined) => void = () => {};
    const { service, application } = await harness(
      {},
      {
        playbackClock: {
          subscribe(listener) {
            publish = listener;
            return () => {};
          },
        },
      },
    );
    await service.start();
    const agent = (await service.listActiveAgents())[0]!;
    const session = (await service.getSessions()).find((s) =>
      s.activeAgents.some((a) => a.id === agent.id),
    )!;
    const send = vi
      .spyOn(application, "sendToManagedAgent")
      .mockImplementation(async (_id, _prompt, _mode, switchModel) => {
        if (switchModel)
          await switchModel.applied(
            { model: switchModel.model },
            agent.sdkSessionId!,
          );
        return "done";
      });
    await service.scheduleMessage({
      sessionId: session.id,
      change: {
        id: randomUUID(),
        enabled: true,
        name: "Drums",
        message: "Write drums",
        everyBars: 16,
        offsetBars: 12,
        agentInstanceIds: [agent.id],
      },
    });
    const tick = (elapsedBars: number) =>
      publish({
        elapsedBars,
        sequence: elapsedBars,
        playing: true,
        runId: "run",
        liveSetId: session.liveSetId,
      });
    tick(0);
    service.stageChatModel(agent.id, agent.sdkSessionId!, "model-b");
    tick(12);
    await vi.waitFor(async () =>
      expect((await service.listActiveAgents())[0]).toMatchObject({
        lifecycle: "ready",
        chatModel: { model: "model-b" },
      }),
    );
    expect(send.mock.calls[0]?.[3]?.model).toBe("model-b");
    tick(28);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]?.[3]).toBeUndefined();
    await service.stop();
  });

  it("coalesces scheduled turns per recipient and cancels waiting deliveries on clock loss", async () => {
    let publish: (sample: PerformanceSample | undefined) => void = () => {};
    const { service, agent, events } = await harness(
      {},
      {
        playbackClock: {
          subscribe(listener) {
            publish = listener;
            return () => {
              publish = () => {};
            };
          },
        },
      },
    );
    await service.start();
    const first = await service.createActiveAgent("default");
    const second = await service.createActiveAgent("default");
    const session = (await service.getSessions()).find((s) =>
      s.activeAgents.some((a) => a.id === first.id),
    )!;
    const change = {
      id: randomUUID(),
      enabled: true,
      name: "Drums",
      message: "Write drums",
      everyBars: 16,
      agentInstanceIds: [first.id, second.id],
    };
    await service.scheduleMessage({ sessionId: session.id, change });
    const release = deferred<void>();
    const send = agent.sendToManagedAgent.bind(agent);
    agent.sendToManagedAgent = async (...args) => {
      if (args[0] === first.id && args[1] === "hold") await release.promise;
      return send(...args);
    };
    await service.sendToActiveAgent(first.id, "hold");
    const tick = (elapsedBars: number) =>
      publish({
        elapsedBars,
        sequence: elapsedBars,
        runId: "one",
        liveSetId: session.liveSetId,
        playing: true,
      });
    tick(0);
    tick(16);
    await vi.waitFor(() =>
      expect(agent.managedPrompts.get(second.id)).toHaveLength(1),
    );
    tick(32);
    await vi.waitFor(() =>
      expect(agent.managedPrompts.get(second.id)).toHaveLength(2),
    );
    expect((await service.listLiveEvents()).scheduleStatus?.queued).toEqual([
      { id: change.id, due: 32, agentInstanceId: first.id },
    ]);
    release.resolve();
    await vi.waitFor(() =>
      expect(agent.managedPrompts.get(first.id)).toEqual([
        "hold",
        "Write drums",
      ]),
    );
    expect(
      events.filter(
        (event) =>
          event.type === "agent.user_message_submitted" &&
          event.origin === "schedule",
      ),
    ).toHaveLength(3);
    tick(48);
    publish(undefined);
    expect((await service.listLiveEvents()).scheduleStatus?.queued).toEqual([]);
    await service.stop();
  });

  it("prepares concurrent active-agent creation independently without losing instances", async () => {
    const { service, agent, sessionStore } = await harness();
    await service.start();
    const originalCreate = agent.createManagedAgent.bind(agent);
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    let calls = 0;
    agent.createManagedAgent = async (configuration) => {
      calls += 1;
      if (calls === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      return originalCreate(configuration);
    };

    const firstCreation = service.createActiveAgent("default");
    await firstEntered.promise;
    const secondCreation = service.createActiveAgent("default");
    await expect(secondCreation).resolves.toBeDefined();
    expect(calls).toBe(2);
    releaseFirst.resolve();
    const first = await firstCreation;

    expect((await service.listActiveAgents()).map(({ id }) => id)).toEqual(
      expect.arrayContaining([first.id]),
    );
    expect((await sessionStore.load())[0]?.activeAgents).toHaveLength(3);
    expect(agent.managedConfigurations.size).toBe(3);
    await service.stop();
  });

  it("serializes configure and reset for the same active agent", async () => {
    const { service, agent, sessionStore } = await harness();
    await service.start();
    const [active] = await service.listActiveAgents();
    const originalReconfigure = agent.reconfigureManagedAgent.bind(agent);
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    const configurations: string[] = [];
    agent.reconfigureManagedAgent = async (configuration) => {
      configurations.push(configuration.systemPrompt);
      if (configurations.length === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      await originalReconfigure(configuration);
    };

    const configure = service.configureActiveAgent(active!.id, {
      systemPrompt: "Temporary concurrent prompt",
    });
    const reset = service.resetActiveAgent(active!.id);
    await firstEntered.promise;
    expect(configurations).toEqual(["Temporary concurrent prompt"]);

    releaseFirst.resolve();
    const [configured, resetAgent] = await Promise.all([configure, reset]);
    expect(configured.config.systemPrompt).toBe("Temporary concurrent prompt");
    expect(resetAgent.config.systemPrompt).toBe("Help with Ableton.");
    expect(configurations).toEqual([
      "Temporary concurrent prompt",
      "Help with Ableton.",
    ]);
    expect(agent.managedConfigurations.get(active!.id)?.systemPrompt).toBe(
      "Help with Ableton.",
    );
    expect((await sessionStore.load())[0]?.activeAgents[0]).toMatchObject({
      id: active!.id,
      modified: false,
      config: { systemPrompt: "Help with Ableton." },
    });
    await service.stop();
  });

  it("keeps slow preparation per-agent while preserving same-agent order and shutdown drain", async () => {
    const { service, agent } = await harness();
    await service.start();
    const [first] = await service.listActiveAgents();
    const second = await service.createActiveAgent("default");
    await service.assignOutput(second.id, "producer-1");
    const originalReconfigure = agent.reconfigureManagedAgent.bind(agent);
    const configureEntered = deferred<void>();
    const releaseConfigure = deferred<void>();
    const lifecycle: string[] = [];
    agent.reconfigureManagedAgent = async (configuration) => {
      await originalReconfigure(configuration);
      if (configuration.instanceId === first!.id) {
        lifecycle.push("configure:prepared");
        configureEntered.resolve();
        await releaseConfigure.promise;
      }
    };
    service.subscribe((event) => {
      if (event.type === "agent.instance_changed") {
        lifecycle.push(`${event.instance.id}:${event.change}`);
      }
    });

    const configure = service.configureActiveAgent(first!.id, {
      systemPrompt: "Slow prepared prompt",
    });
    await configureEntered.promise;
    const sameAgentRename = service.renameActiveAgent(
      first!.id,
      "Configured first",
    );
    const otherAgentRename = service.renameActiveAgent(
      second.id,
      "Fast second",
    );
    const otherAgentOutput = service.setOutputDeliveryMode(
      second.id,
      "producer-1",
      "automatic-analysis",
    );

    await expect(otherAgentRename).resolves.toMatchObject({
      id: second.id,
      label: "Fast second",
    });
    await expect(otherAgentOutput).resolves.toMatchObject({
      agentInstanceId: second.id,
      deliveryMode: "automatic-analysis",
    });
    let sameAgentFinished = false;
    void sameAgentRename.then(() => {
      sameAgentFinished = true;
    });
    await settle();
    expect(sameAgentFinished).toBe(false);

    let stopped = false;
    const stop = service.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);

    releaseConfigure.resolve();
    await Promise.all([configure, sameAgentRename, stop]);
    expect(lifecycle.indexOf(`${first!.id}:configured`)).toBeLessThan(
      lifecycle.indexOf(`${first!.id}:renamed`),
    );
    expect(agent.managedConfigurations.size).toBe(0);
  });

  it("rolls back prepared runtime replacement when the App session switches", async () => {
    const { service, agent, sessionStore } = await harness();
    await service.start();
    const originalSession = (await service.getSessions())[0]!;
    const originalAgent = originalSession.activeAgents[0]!;
    const otherSessionId = await service.createSession();
    const otherAgentIds = (await service.listActiveAgents()).map(
      ({ id }) => id,
    );
    await service.resumeSession(originalSession.id);
    const originalBefore = structuredClone(
      (await service.getSessions()).find(
        ({ id }) => id === originalSession.id,
      )!,
    );
    const originalReconfigure = agent.reconfigureManagedAgent.bind(agent);
    const prepared = deferred<void>();
    const release = deferred<void>();
    agent.reconfigureManagedAgent = async (configuration) => {
      await originalReconfigure(configuration);
      if (configuration.instanceId === originalAgent.id) {
        prepared.resolve();
        await release.promise;
      }
    };

    const configure = service.configureActiveAgent(originalAgent.id, {
      systemPrompt: "Must not cross the session switch",
    });
    await prepared.promise;
    await service.resumeSession(otherSessionId);
    release.resolve();

    await expect(configure).rejects.toThrow(
      `Active App session changed from '${originalSession.id}' to '${otherSessionId}' while the operation was queued`,
    );
    expect([...agent.managedConfigurations.keys()].sort()).toEqual(
      [...otherAgentIds].sort(),
    );
    expect(
      (await sessionStore.load()).find(({ id }) => id === originalSession.id),
    ).toEqual(originalBefore);
    await service.stop();
    expect(agent.managedConfigurations.size).toBe(0);
  });

  it("does not resurrect a deactivated agent after its App session switches", async () => {
    const signals = new FakeSignalRuntime();
    const { service, agent, sessionStore } = await harness({}, { signals });
    await service.start();
    const sourceSession = (await service.getSessions())[0]!;
    const sourceAgent = sourceSession.activeAgents[0]!;
    const targetSessionId = await service.createSession();
    const targetAgentIds = (await service.listActiveAgents()).map(
      ({ id }) => id,
    );
    await service.resumeSession(sourceSession.id);
    const sourceBefore = structuredClone(
      (await service.getSessions()).find(({ id }) => id === sourceSession.id)!,
    );
    const originalDeactivate = agent.deactivateManagedAgent.bind(agent);
    const deactivated = deferred<void>();
    const release = deferred<void>();
    let sourceDeactivationCalls = 0;
    agent.deactivateManagedAgent = async (instanceId) => {
      await originalDeactivate(instanceId);
      if (instanceId === sourceAgent.id && sourceDeactivationCalls++ === 0) {
        deactivated.resolve();
        await release.promise;
      }
    };

    const mutation = service.deactivateActiveAgent(sourceAgent.id);
    await deactivated.promise;
    await service.resumeSession(targetSessionId);
    release.resolve();

    await expect(mutation).rejects.toThrow(
      `Active App session changed from '${sourceSession.id}' to '${targetSessionId}' while the operation was queued`,
    );
    expect([...agent.managedConfigurations.keys()].sort()).toEqual(
      [...targetAgentIds].sort(),
    );
    expect(signals.activeAgentIds).toEqual(targetAgentIds);
    expect(
      (await sessionStore.load()).find(({ id }) => id === sourceSession.id),
    ).toEqual(sourceBefore);
    await service.stop();
  });

  it("rejects a stale deactivation after switching away from and back to its session", async () => {
    const signals = new FakeSignalRuntime();
    const { service, agent } = await harness({}, { signals });
    await service.start();
    const sourceSession = (await service.getSessions())[0]!;
    const sourceAgent = sourceSession.activeAgents[0]!;
    const targetSessionId = await service.createSession();
    await service.resumeSession(sourceSession.id);
    const originalDeactivate = agent.deactivateManagedAgent.bind(agent);
    const deactivated = deferred<void>();
    const release = deferred<void>();
    let sourceDeactivationCalls = 0;
    agent.deactivateManagedAgent = async (instanceId) => {
      await originalDeactivate(instanceId);
      if (instanceId === sourceAgent.id && sourceDeactivationCalls++ === 0) {
        deactivated.resolve();
        await release.promise;
      }
    };

    const mutation = service.deactivateActiveAgent(sourceAgent.id);
    await deactivated.promise;
    await service.resumeSession(targetSessionId);
    await service.resumeSession(sourceSession.id);
    release.resolve();

    await expect(mutation).rejects.toThrow(
      `Agent instance '${sourceAgent.id}' changed in App session '${sourceSession.id}' while the operation was preparing`,
    );
    expect([...agent.managedConfigurations.keys()]).toEqual([sourceAgent.id]);
    expect(signals.activeAgentIds).toEqual([sourceAgent.id]);
    expect(await service.listActiveAgents()).toHaveLength(1);
    await service.stop();
  });

  it("restores a deactivated agent when its original session remains active and still expects it", async () => {
    const signals = new FakeSignalRuntime();
    const { service, agent } = await harness({}, { signals });
    await service.start();
    const session = (await service.getSessions())[0]!;
    const active = session.activeAgents[0]!;
    const originalDeactivate = agent.deactivateManagedAgent.bind(agent);
    const entered = deferred<void>();
    const release = deferred<void>();
    let firstDeactivation = true;
    agent.deactivateManagedAgent = async (instanceId) => {
      if (instanceId === active.id && firstDeactivation) {
        firstDeactivation = false;
        entered.resolve();
        await release.promise;
      }
      await originalDeactivate(instanceId);
    };

    const mutation = service.deactivateActiveAgent(active.id);
    await entered.promise;
    await service.resumeSession(session.id);
    release.resolve();

    await expect(mutation).rejects.toThrow(
      `Agent instance '${active.id}' changed in App session '${session.id}' while the operation was preparing`,
    );
    expect(agent.getManagedAgentSessionId(active.id)).toBe(active.sdkSessionId);
    expect(agent.managedConfigurations.has(active.id)).toBe(true);
    expect(signals.activeAgentIds).toEqual([active.id]);
    expect(await service.listActiveAgents()).toHaveLength(1);
    await service.stop();
  });

  it("does not restore a deactivated agent after stop begins during rollback", async () => {
    const signals = new FakeSignalRuntime();
    const { service, agent } = await harness({}, { signals });
    await service.start();
    const session = (await service.getSessions())[0]!;
    const active = session.activeAgents[0]!;
    const originalDeactivate = agent.deactivateManagedAgent.bind(agent);
    const originalResume = agent.resumeManagedAgent.bind(agent);
    const entered = deferred<void>();
    const release = deferred<void>();
    let firstDeactivation = true;
    let resumeCalls = 0;
    agent.deactivateManagedAgent = async (instanceId) => {
      if (instanceId === active.id && firstDeactivation) {
        firstDeactivation = false;
        entered.resolve();
        await release.promise;
      }
      await originalDeactivate(instanceId);
    };
    agent.resumeManagedAgent = async (configuration, sdkSessionId) => {
      resumeCalls += 1;
      await originalResume(configuration, sdkSessionId);
    };

    const mutation = service.deactivateActiveAgent(active.id);
    await entered.promise;
    await service.resumeSession(session.id);
    const stop = service.stop();
    release.resolve();

    await expect(mutation).rejects.toThrow(
      `Agent instance '${active.id}' changed in App session '${session.id}' while the operation was preparing`,
    );
    await stop;
    expect(resumeCalls).toBe(1);
    expect(agent.managedConfigurations.size).toBe(0);
    expect(signals.activeAgentIds).toEqual([]);
  });

  it("preserves the operation error when deactivation rollback restore fails", async () => {
    const signals = new FakeSignalRuntime();
    const { service, agent } = await harness({}, { signals });
    await service.start();
    const session = (await service.getSessions())[0]!;
    const active = session.activeAgents[0]!;
    const originalDeactivate = agent.deactivateManagedAgent.bind(agent);
    const originalResume = agent.resumeManagedAgent.bind(agent);
    const entered = deferred<void>();
    const release = deferred<void>();
    let firstDeactivation = true;
    let resumeCalls = 0;
    agent.deactivateManagedAgent = async (instanceId) => {
      if (instanceId === active.id && firstDeactivation) {
        firstDeactivation = false;
        entered.resolve();
        await release.promise;
      }
      await originalDeactivate(instanceId);
    };
    agent.resumeManagedAgent = async (configuration, sdkSessionId) => {
      resumeCalls += 1;
      if (resumeCalls === 2) throw new Error("restore failed");
      await originalResume(configuration, sdkSessionId);
    };

    const mutation = service.deactivateActiveAgent(active.id);
    await entered.promise;
    await service.resumeSession(session.id);
    release.resolve();

    const error = await mutation.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors[0]).toMatchObject({
      message: `Agent instance '${active.id}' changed in App session '${session.id}' while the operation was preparing`,
    });
    expect((error as AggregateError).errors[1]).toMatchObject({
      message: "restore failed",
    });
    expect(agent.getManagedAgentSessionId(active.id)).toBeUndefined();
    expect(signals.activeAgentIds).toEqual([]);
    await service.stop();
  });

  it("drains queued configure and reset actions before shutdown", async () => {
    const { service, agent, application, sessionStore } = await harness();
    await service.start();
    const [active] = await service.listActiveAgents();
    const lifecycle: string[] = [];
    const firstEntered = deferred<void>();
    const secondEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    const releaseSecond = deferred<void>();
    const originalReconfigure = agent.reconfigureManagedAgent.bind(agent);
    const originalSave = sessionStore.save.bind(sessionStore);
    const originalStop = application.stop.bind(application);
    let reconfigureCalls = 0;
    agent.reconfigureManagedAgent = async (configuration) => {
      reconfigureCalls += 1;
      const call = reconfigureCalls;
      lifecycle.push(`reconfigure:${call}:entered`);
      (call === 1 ? firstEntered : secondEntered).resolve();
      await (call === 1 ? releaseFirst : releaseSecond).promise;
      await originalReconfigure(configuration);
      lifecycle.push(`reconfigure:${call}:complete`);
    };
    vi.spyOn(sessionStore, "save").mockImplementation(async (sessions) => {
      await originalSave(sessions);
      lifecycle.push("sessions:saved");
    });
    application.stop = async () => {
      lifecycle.push("application:stop");
      await originalStop();
    };
    service.subscribe((event) => {
      if (
        event.type === "agent.instance_changed" &&
        (event.change === "configured" || event.change === "reset")
      ) {
        lifecycle.push(`event:${event.change}`);
      }
    });

    const configure = service.configureActiveAgent(active!.id, {
      systemPrompt: "Slow shutdown prompt",
    });
    await firstEntered.promise;
    const reset = service.resetActiveAgent(active!.id);
    let stopped = false;
    const stop = service.stop().then(() => {
      stopped = true;
    });

    await expect(
      service.configureActiveAgent(active!.id, { systemPrompt: "rejected" }),
    ).rejects.toThrow("Desktop service is not accepting actions");
    await expect(service.resetActiveAgent(active!.id)).rejects.toThrow(
      "Desktop service is not accepting actions",
    );
    await expect(service.deactivateActiveAgent(active!.id)).rejects.toThrow(
      "Desktop service is not accepting actions",
    );
    await expect(service.createActiveAgent("default")).rejects.toThrow(
      "Desktop service is not accepting actions",
    );
    await settle();
    expect(stopped).toBe(false);
    expect(lifecycle).not.toContain("application:stop");

    releaseFirst.resolve();
    await secondEntered.promise;
    await settle();
    expect(stopped).toBe(false);
    expect(lifecycle).not.toContain("application:stop");

    releaseSecond.resolve();
    await Promise.all([configure, reset, stop]);

    expect(lifecycle.indexOf("reconfigure:1:complete")).toBeLessThan(
      lifecycle.indexOf("event:configured"),
    );
    expect(lifecycle.indexOf("reconfigure:2:complete")).toBeLessThan(
      lifecycle.indexOf("event:reset"),
    );
    expect(lifecycle.lastIndexOf("sessions:saved")).toBeLessThan(
      lifecycle.indexOf("application:stop"),
    );
    expect(lifecycle.indexOf("event:reset")).toBeLessThan(
      lifecycle.indexOf("application:stop"),
    );
    const afterStop = [...lifecycle];
    await settle();
    expect(lifecycle).toEqual(afterStop);
  });

  it("drains a slow deactivate before shutdown persistence and stop", async () => {
    const { service, agent, application, sessionStore } = await harness();
    await service.start();
    const [active] = await service.listActiveAgents();
    const lifecycle: string[] = [];
    const entered = deferred<void>();
    const release = deferred<void>();
    const originalDeactivate = agent.deactivateManagedAgent.bind(agent);
    const originalSave = sessionStore.save.bind(sessionStore);
    const originalStop = application.stop.bind(application);
    agent.deactivateManagedAgent = async (instanceId) => {
      lifecycle.push("deactivate:entered");
      entered.resolve();
      await release.promise;
      await originalDeactivate(instanceId);
      lifecycle.push("deactivate:complete");
    };
    vi.spyOn(sessionStore, "save").mockImplementation(async (sessions) => {
      await originalSave(sessions);
      lifecycle.push("sessions:saved");
    });
    application.stop = async () => {
      lifecycle.push("application:stop");
      await originalStop();
    };
    service.subscribe((event) => {
      if (
        event.type === "agent.instance_changed" &&
        event.change === "deactivated"
      ) {
        lifecycle.push("event:deactivated");
      }
    });

    const deactivate = service.deactivateActiveAgent(active!.id);
    await entered.promise;
    let stopped = false;
    const stop = service.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect(stopped).toBe(false);
    expect(lifecycle).toEqual(["deactivate:entered"]);

    release.resolve();
    await Promise.all([deactivate, stop]);

    expect(lifecycle).toEqual([
      "deactivate:entered",
      "deactivate:complete",
      "sessions:saved",
      "event:deactivated",
      "application:stop",
    ]);
    const afterStop = [...lifecycle];
    await settle();
    expect(lifecycle).toEqual(afterStop);
  });

  it("drains a slow selection before stop and rejects selection while stopping or stopped", async () => {
    const { service, application, sessionStore } = await harness();
    await service.start();
    const second = await service.createActiveAgent("default");
    const lifecycle: string[] = [];
    const saveEntered = deferred<void>();
    const releaseSave = deferred<void>();
    const originalSave = sessionStore.save.bind(sessionStore);
    const originalStop = application.stop.bind(application);
    vi.spyOn(sessionStore, "save").mockImplementation(async (sessions) => {
      lifecycle.push("selection:save-entered");
      saveEntered.resolve();
      await releaseSave.promise;
      await originalSave(sessions);
      lifecycle.push("selection:saved");
    });
    application.stop = async () => {
      lifecycle.push("application:stop");
      await originalStop();
    };
    service.subscribe((event) => {
      if (
        event.type === "agent.instance_changed" &&
        event.change === "selected"
      ) {
        lifecycle.push("event:selected");
      }
    });

    const selection = service.selectActiveAgent(second.id);
    await saveEntered.promise;
    let stopped = false;
    const stop = service.stop().then(() => {
      stopped = true;
    });
    await expect(service.selectActiveAgent(second.id)).rejects.toThrow(
      "Desktop service is not accepting actions",
    );
    await settle();
    expect(stopped).toBe(false);
    expect(lifecycle).toEqual(["selection:save-entered"]);

    releaseSave.resolve();
    await Promise.all([selection, stop]);
    expect(lifecycle).toEqual([
      "selection:save-entered",
      "selection:saved",
      "event:selected",
      "application:stop",
    ]);

    const afterStop = [...lifecycle];
    await expect(service.selectActiveAgent(second.id)).rejects.toThrow(
      "Desktop service is not accepting actions",
    );
    await settle();
    expect(lifecycle).toEqual(afterStop);
  });

  it("orders selection before a later deactivate of the same agent", async () => {
    const { service, agent, sessionStore } = await harness();
    await service.start();
    const second = await service.createActiveAgent("default");
    const lifecycle: string[] = [];
    const saveEntered = deferred<void>();
    const releaseSave = deferred<void>();
    const originalSave = sessionStore.save.bind(sessionStore);
    const originalDeactivate = agent.deactivateManagedAgent.bind(agent);
    vi.spyOn(sessionStore, "save").mockImplementation(async (sessions) => {
      if (!lifecycle.includes("selection:save-entered")) {
        lifecycle.push("selection:save-entered");
        saveEntered.resolve();
        await releaseSave.promise;
      }
      await originalSave(sessions);
    });
    agent.deactivateManagedAgent = async (instanceId) => {
      lifecycle.push("deactivate:entered");
      await originalDeactivate(instanceId);
    };
    service.subscribe((event) => {
      if (
        event.type === "agent.instance_changed" &&
        (event.change === "selected" || event.change === "deactivated")
      ) {
        lifecycle.push(`event:${event.change}`);
      }
    });

    const selection = service.selectActiveAgent(second.id);
    await saveEntered.promise;
    const deactivate = service.deactivateActiveAgent(second.id);
    await settle();
    expect(lifecycle).toEqual(["selection:save-entered"]);

    releaseSave.resolve();
    await Promise.all([selection, deactivate]);
    expect(lifecycle.indexOf("event:selected")).toBeLessThan(
      lifecycle.indexOf("deactivate:entered"),
    );
    expect(lifecycle.indexOf("deactivate:entered")).toBeLessThan(
      lifecycle.indexOf("event:deactivated"),
    );
    await service.stop();
  });

  it("rejects selection queued behind deactivation of the same agent", async () => {
    const { service, agent, events } = await harness();
    await service.start();
    const second = await service.createActiveAgent("default");
    const entered = deferred<void>();
    const release = deferred<void>();
    const originalDeactivate = agent.deactivateManagedAgent.bind(agent);
    agent.deactivateManagedAgent = async (instanceId) => {
      entered.resolve();
      await release.promise;
      await originalDeactivate(instanceId);
    };

    const deactivate = service.deactivateActiveAgent(second.id);
    await entered.promise;
    const selection = service.selectActiveAgent(second.id);
    release.resolve();

    await deactivate;
    await expect(selection).rejects.toThrow(
      `Agent instance '${second.id}' not found`,
    );
    expect(
      events.some(
        (event) =>
          event.type === "agent.instance_changed" &&
          event.change === "selected" &&
          event.instance.id === second.id,
      ),
    ).toBe(false);
    await service.stop();
  });

  it("cancels only the targeted managed instance", async () => {
    const { service, agent, events } = await harness({
      agent: { block: true },
    });
    await service.start();
    const [first] = await service.listActiveAgents();
    const second = await service.createActiveAgent("default");

    await service.sendToActiveAgent(first!.id, "first", []);
    await service.sendToActiveAgent(second.id, "second", []);
    await expect(service.cancelActiveAgent(first!.id)).resolves.toEqual({
      cancelled: true,
    });
    await expect(service.cancelActiveAgent(first!.id)).resolves.toEqual({
      cancelled: false,
    });
    agent.releaseManaged(second.id);
    await settle();

    expect(
      events.some(
        (event) =>
          event.type === "operation.changed" &&
          event.agentInstanceId === first!.id &&
          event.operation.status === "cancelled",
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "operation.changed" &&
          event.agentInstanceId === second.id &&
          event.operation.status === "completed",
      ),
    ).toBe(true);
    await service.stop();
  });

  it("starts the shared application and reports its real lifecycle", async () => {
    const { service, ableton, agent, events } = await harness();
    let snapshotAtReady: ReturnType<typeof service.getSnapshot> | undefined;
    service.subscribe((event) => {
      if (event.type === "lifecycle.changed" && event.state === "ready") {
        snapshotAtReady = service.getSnapshot();
      }
    });

    await service.start();

    expect(agent.started).toBe(true);
    expect(ableton.started).toBe(true);
    expect(await service.getLifecycleState()).toBe("ready");
    await expect(snapshotAtReady).resolves.toMatchObject({
      tracks: [expect.objectContaining({ name: "Bass" })],
    });
    expect(await service.getStatus()).toMatchObject({ state: "connected" });
    expect(
      events.some(
        (event) =>
          event.type === "live_set.snapshot_changed" &&
          event.snapshot.tracks[0]?.name === "Bass",
      ),
    ).toBe(true);
    await service.stop();
    expect(await service.getLifecycleState()).toBe("stopped");
  });

  it("persists explicit Refresh snapshots but not startup or wiring reads", async () => {
    const save = vi.fn<LiveSetSnapshotHistoryRepository["save"]>(() =>
      Promise.resolve(),
    );
    const { service } = await harness({}, { snapshotHistory: { save } });

    await service.start();
    const wiring = await service.getSnapshot("wiring");
    expect(wiring.tracks.length).toBeGreaterThan(0);
    expect(save).not.toHaveBeenCalled();

    const snapshot = await service.getSnapshot();

    expect(save).toHaveBeenCalledOnce();
    const persisted = save.mock.calls[0]?.[0];
    expect(persisted?.snapshot).toBe(snapshot);
    expect(persisted?.capturedAt).toBe(snapshot.capturedAt);
    expect(persisted?.trigger).toBe("manual");
    expect(persisted?.productionSessionId).toEqual(expect.any(String));
    expect(persisted?.activeAgents).toHaveLength(1);
    expect(persisted?.activeAgents[0]?.activeAgentId).toEqual(
      expect.any(String),
    );
    expect(persisted?.activeAgents[0]?.sdkSessionId).toEqual(
      expect.any(String),
    );
    await service.stop();
  });

  it.each([undefined, "live-project"])(
    "Refresh persists an actual checkpoint with project identity %s",
    async (project) => {
      const directory = await temporaryDirectory();
      const storage = resolveLiveAgentStorage({
        environment: { LIVE_AGENT_HOME: join(directory, "owned-storage") },
        profile: "automation",
      });
      const host = await DesktopJournalHost.create({
        path: storage.eventJournalPath,
        retention: { maxAgeDays: 30, maxBytes: 1_000_000 },
        enabled: true,
      });
      const { service, ableton } = await harness(
        {},
        { snapshotHistory: createSnapshotHistoryRepository(host) },
      );
      if (project !== undefined) {
        ableton.state.liveIdentity = {
          ...ableton.state.liveIdentity,
          liveProjectId: project,
          liveProjectName: "Project",
        };
      }
      try {
        await service.start();
        const snapshot = await service.getSnapshot();
        expect(snapshot.liveProjectId).toBe(project);
        await expect(service.getSnapshot()).resolves.toMatchObject({
          liveSetId: snapshot.liveSetId,
          liveSetName: snapshot.liveSetName,
        });
        const journal = host.journal;
        if (journal === undefined) throw new Error("Fixture journal is closed");
        const history = await journal.readSetHistory({
          liveSetId: snapshot.liveSetId,
          kinds: ["set_save", "set_snapshot"],
        });
        expect(history.items.map(({ kind }) => kind).sort()).toEqual([
          "set_save",
          "set_save",
          "set_snapshot",
          "set_snapshot",
        ]);
        const checkpoints = history.items.filter(
          (record) => record.kind === "set_snapshot",
        );
        expect(new Set(checkpoints.map(({ id }) => id)).size).toBe(2);
        expect(new Set(checkpoints.map(({ revision }) => revision)).size).toBe(
          1,
        );
        for (const observation of history.items.filter(
          (record) => record.kind === "set_save",
        )) {
          expect(checkpoints.map(({ id }) => id)).toContain(
            observation.details.snapshotId,
          );
        }
        for (const record of history.items) {
          expect(record.liveProjectId).toBe(project);
          expect(record.appSessionId).toBe(service.activeSessionId);
        }
      } finally {
        await service.stop();
        await host.shutdown();
      }
    },
  );

  it("persists an observed Save after the configured quiet period", async () => {
    const save = vi.fn<LiveSetSnapshotHistoryRepository["save"]>(() =>
      Promise.resolve(),
    );
    const { service } = await harness(
      {},
      { snapshotHistory: { save }, saveCaptureDelayMs: 0 },
    );
    await service.start();
    const reportProgress = vi.fn();
    const status = await service.getStatus();
    expect(status.state).toBe("connected");
    if (status.state !== "connected") throw new Error("Expected connection");

    await service.captureObservedSave({
      observation: {
        liveSetId: status.liveSetId,
        liveSetName: status.liveSetName,
        saved: status.saved,
        diagnostics: [],
        observedAt: "2026-09-20T20:00:00.000Z",
        fileModifiedTimeNs: "1234567890123456789",
        fileSizeBytes: 4096,
        firstSave: false,
      },
      receivedAt: "2026-09-20T20:00:00.000Z",
      signal: new AbortController().signal,
      reportProgress,
    });

    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      trigger: "save",
      observedAt: "2026-09-20T20:00:00.000Z",
      fileModifiedTimeNs: "1234567890123456789",
      fileSizeBytes: 4096,
    });
    expect(reportProgress).toHaveBeenCalledWith({
      phase: "capture_started",
    });
    expect(reportProgress).toHaveBeenCalledWith({ phase: "persisted" });
    await service.stop();
  });

  it("captures bounded Arrangement clips and cue points on manual Refresh", async () => {
    const { service, ableton } = await harness();
    ableton.state.capabilities = {
      ...ableton.state.capabilities,
      capabilities: {
        ...ableton.state.capabilities.capabilities,
        "arrangement.inspect": true,
        "transport.inspect_arrangement": true,
      },
    };
    vi.spyOn(ableton, "inspectArrangement").mockResolvedValue({
      clips: [
        {
          reference: "00000000-0000-4000-8000-000000000090",
          trackReference: ableton.state.snapshot.tracks[0]!.reference,
          trackIndex: 0,
          name: "Verse",
          kind: "midi",
          startTime: 8,
          endTime: 24,
          length: 16,
          noteCount: 8,
        },
      ],
      total: 513,
      offset: 0,
      limit: 512,
    });
    vi.spyOn(ableton, "inspectArrangementTransport").mockResolvedValue({
      loop: { enabled: true, start: 8, length: 16 },
      cuePoints: [
        {
          reference: "00000000-0000-4000-8000-000000000091",
          name: "Drop",
          time: 32,
        },
      ],
      totalCuePoints: 1,
      offset: 0,
      limit: 512,
    });

    await service.start();
    const snapshot = await service.getSnapshot();

    expect(snapshot.arrangementClips?.[0]).toMatchObject({ name: "Verse" });
    expect(snapshot.cuePoints?.[0]).toMatchObject({ name: "Drop" });
    expect(snapshot.transport?.arrangementLoop).toEqual({
      enabled: true,
      start: 8,
      length: 16,
    });
    expect(snapshot.completeness?.truncatedDomains).toContain(
      "arrangement_clips",
    );
    await service.stop();
  });

  it("streams a turn under one assistant message id distinct from the request", async () => {
    const { service, events } = await harness({
      agent: { deltas: ["Insp", "ecting"], reply: "Inspecting the set" },
    });
    await service.start();

    const { messageId } = await service.send("What is in the set?", [
      { id: "track:1", kind: "track", label: "Bass" },
    ]);
    await settle();

    const deltas = events.filter(
      (event) => event.type === "agent.message_delta",
    );
    expect(deltas.map((event) => event.content)).toEqual(["Insp", "ecting"]);
    expect(new Set(deltas.map((event) => event.messageId)).size).toBe(1);
    expect(deltas.every((event) => event.messageId !== messageId)).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "operation.changed" &&
          event.operation.id === messageId &&
          event.operation.status === "completed",
      ),
    ).toBe(true);
    await service.stop();
  });

  it("publishes an attributed visible user turn for automation ingress", async () => {
    const { service, events, agent } = await harness();
    await service.start();
    const selected = (await service.listActiveAgents())[0];
    if (selected === undefined) throw new Error("Expected an active agent");
    await service.setActiveAgentMode(selected.id, "plan");

    const accepted = await service.send("Check the visible workflow", [], {
      origin: "automation",
      requestId: "00000000-0000-4000-8000-000000000101",
      trace: {
        traceId: "00000000-0000-4000-8000-000000000102",
        spanId: "00000000-0000-4000-8000-000000000103",
        correlationId: "00000000-0000-4000-8000-000000000104",
      },
    });

    const submitted = events.find(
      (event) =>
        event.type === "agent.user_message_submitted" &&
        event.messageId === accepted.messageId,
    );
    expect(submitted).toMatchObject({
      type: "agent.user_message_submitted",
      content: "Check the visible workflow",
      agentMode: "plan",
      origin: "automation",
      traceId: "00000000-0000-4000-8000-000000000102",
      correlationId: "00000000-0000-4000-8000-000000000104",
      causationId: "00000000-0000-4000-8000-000000000101",
    });
    if (submitted?.type !== "agent.user_message_submitted") {
      throw new Error("Expected an automation user-message event");
    }
    expect(submitted.agentInstanceId).toBe(selected.id);
    expect(agent.managedPromptModes.get(selected.id)).toEqual(["plan"]);
    await service.stop();
  });

  it.each(["appSessionId", "agentInstanceId", "sdkSessionId"] as const)(
    "rejects automation with a stale %s before starting a turn",
    async (field) => {
      const { service, agent, events } = await harness();
      await service.start();
      const session = (await service.getSessions())[0]!;
      const selected = (await service.listActiveAgents())[0]!;
      const expectedTarget = {
        appSessionId: session.id,
        agentInstanceId: selected.id,
        sdkSessionId: selected.sdkSessionId!,
        [field]: randomUUID(),
      };
      await expect(
        service.send("Do not dispatch", [], {
          origin: "automation",
          requestId: randomUUID(),
          trace: {
            traceId: randomUUID(),
            spanId: randomUUID(),
            correlationId: randomUUID(),
          },
          expectedTarget,
        }),
      ).rejects.toThrow("Automation target changed");
      expect(agent.prompts).toEqual([]);
      expect(
        events.some((event) => event.type === "agent.user_message_submitted"),
      ).toBe(false);
      await service.stop();
    },
  );

  it("links accepted automation to its complete assistant response and terminal operation", async () => {
    const { service, events } = await harness({
      agent: { deltas: ["(A)"], reply: "(B)" },
    });
    await service.start();
    const session = (await service.getSessions())[0]!;
    const selected = (await service.listActiveAgents())[0]!;
    const expectedTarget = {
      appSessionId: session.id,
      agentInstanceId: selected.id,
      sdkSessionId: selected.sdkSessionId!,
    };
    const accepted = await service.send("Choose", [], {
      origin: "automation",
      requestId: randomUUID(),
      expectedTarget,
      trace: {
        traceId: randomUUID(),
        spanId: randomUUID(),
        correlationId: randomUUID(),
      },
    });
    await settle();
    expect(accepted).toMatchObject({ turn: { target: expectedTarget } });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "agent.user_message_submitted",
        messageId: accepted.messageId,
        turn: accepted.turn,
      }),
    );
    expect(
      appEventSchema.parse(
        events.find(
          (event) =>
            event.type === "agent.user_message_submitted" &&
            event.messageId === accepted.messageId,
        ),
      ),
    ).toMatchObject({ turn: accepted.turn });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "agent.message_complete",
        messageId: accepted.turn?.assistantMessageId,
        content: "(B)",
        agentInstanceId: selected.id,
        sdkSessionId: selected.sdkSessionId,
      }),
    );
    expect(
      events.find(
        (event) =>
          event.type === "operation.changed" &&
          event.operation.id === accepted.messageId &&
          event.operation.status === "completed",
      ),
    ).toMatchObject({
      type: "operation.changed",
      operation: { id: accepted.messageId, status: "completed" },
    });
    await service.stop();
  });

  it("rechecks pinned automation identity after a concurrent target selection", async () => {
    const { service, agent } = await harness();
    await service.start();
    const first = (await service.listActiveAgents())[0]!;
    const second = await service.createActiveAgent("default");
    await service.selectActiveAgent(first.id);
    const submission = service.send(
      "Do not dispatch to a switched target",
      [],
      {
        origin: "automation",
        requestId: randomUUID(),
        trace: {
          traceId: randomUUID(),
          spanId: randomUUID(),
          correlationId: randomUUID(),
        },
        expectedTarget: {
          appSessionId: service.activeSessionId!,
          agentInstanceId: first.id,
          sdkSessionId: first.sdkSessionId!,
        },
      },
    );
    const rejection = expect(submission).rejects.toThrow(
      "Automation target changed",
    );
    await service.selectActiveAgent(second.id);
    await rejection;
    expect(agent.prompts).toEqual([]);
    await service.stop();
  });

  it.each(["failed", "cancelled"] as const)(
    "keeps the accepted operation identity when automation is %s",
    async (status) => {
      const { service, agent, events } = await harness({
        agent: { block: true },
      });
      await service.start();
      const accepted = await service.send("Long automation turn", [], {
        origin: "automation",
        requestId: randomUUID(),
        trace: {
          traceId: randomUUID(),
          spanId: randomUUID(),
          correlationId: randomUUID(),
        },
      });
      await settle();
      if (status === "cancelled") await service.cancel();
      else {
        agent.setBehavior({ failWith: new Error("model unavailable") });
        agent.release();
      }
      await settle();
      expect(accepted.turn?.assistantMessageId).toBeDefined();
      expect(
        events.find(
          (event) =>
            event.type === "operation.changed" &&
            event.operation.id === accepted.messageId &&
            event.operation.status === status,
        ),
      ).toMatchObject({
        type: "operation.changed",
        operation: { id: accepted.messageId, status },
        agentInstanceId: accepted.turn?.target.agentInstanceId,
        sdkSessionId: accepted.turn?.target.sdkSessionId,
      });
      expect(
        events.some(
          (event) =>
            event.type === "agent.message_complete" &&
            event.messageId === accepted.turn?.assistantMessageId,
        ),
      ).toBe(false);
      await service.stop();
    },
  );

  it("keeps automatic response stream IDs stable through the final reply and isolated by agent session", async () => {
    const { service, events, sharedEvents } = await harness();
    await service.start();
    const first = {
      agentInstanceId: "00000000-0000-4000-8000-000000000001",
      sdkSessionId: "sdk:shared",
    };
    const second = {
      agentInstanceId: "00000000-0000-4000-8000-000000000002",
      sdkSessionId: "sdk:shared",
    };

    sharedEvents.publish({
      type: "agent.working_update",
      update: {
        kind: "started",
        activityId: "00000000-0000-4000-8000-000000000011",
        occurredAt: "2026-08-08T00:00:00.000Z",
      },
      ...first,
    });
    sharedEvents.publish({
      type: "agent.message_delta",
      content: "first-a",
      ...first,
    });
    sharedEvents.publish({
      type: "agent.working_update",
      update: {
        kind: "started",
        activityId: "00000000-0000-4000-8000-000000000012",
        occurredAt: "2026-08-08T00:00:00.000Z",
      },
      ...second,
    });
    sharedEvents.publish({
      type: "agent.message_delta",
      content: "second-a",
      ...second,
    });
    sharedEvents.publish({
      type: "agent.message_delta",
      content: "first-b",
      ...first,
    });
    sharedEvents.publish({
      type: "agent.working_update",
      update: {
        kind: "finished",
        activityId: "00000000-0000-4000-8000-000000000011",
        outcome: "completed",
        occurredAt: "2026-08-08T00:00:01.000Z",
      },
      ...first,
    });
    // Live-event turns publish the final reply after the turn has finished.
    sharedEvents.publish({
      type: "agent.message_complete",
      content: "first complete",
      ...first,
    });

    const messages = events.filter(
      (event) =>
        event.type === "agent.message_delta" ||
        event.type === "agent.message_complete",
    );
    const firstMessages = messages.filter(
      (event) => event.agentInstanceId === first.agentInstanceId,
    );
    const secondMessage = messages.find(
      (event) => event.agentInstanceId === second.agentInstanceId,
    );
    expect(new Set(firstMessages.map(({ messageId }) => messageId)).size).toBe(
      1,
    );
    expect(secondMessage?.messageId).not.toBe(firstMessages[0]?.messageId);

    sharedEvents.publish({
      type: "agent.working_update",
      update: {
        kind: "started",
        activityId: "00000000-0000-4000-8000-000000000014",
        occurredAt: "2026-08-08T00:00:02.000Z",
      },
      ...first,
    });
    sharedEvents.publish({
      type: "agent.message_delta",
      content: "next first",
      ...first,
    });
    const nextFirst = events
      .filter(
        (event) =>
          event.type === "agent.message_delta" &&
          event.agentInstanceId === first.agentInstanceId,
      )
      .at(-1);
    expect(
      nextFirst !== undefined && "messageId" in nextFirst
        ? nextFirst.messageId
        : undefined,
    ).not.toBe(firstMessages[0]?.messageId);

    sharedEvents.publish({
      type: "agent.working_update",
      update: {
        kind: "finished",
        activityId: "00000000-0000-4000-8000-000000000012",
        outcome: "failed",
        occurredAt: "2026-08-08T00:00:01.000Z",
      },
      ...second,
    });
    sharedEvents.publish({
      type: "agent.working_update",
      update: {
        kind: "started",
        activityId: "00000000-0000-4000-8000-000000000013",
        occurredAt: "2026-08-08T00:00:02.000Z",
      },
      ...second,
    });
    sharedEvents.publish({
      type: "agent.message_delta",
      content: "next second",
      ...second,
    });
    const nextSecond = events
      .filter(
        (event) =>
          event.type === "agent.message_delta" &&
          event.agentInstanceId === second.agentInstanceId,
      )
      .at(-1);
    expect(
      nextSecond !== undefined && "messageId" in nextSecond
        ? nextSecond.messageId
        : undefined,
    ).not.toBe(secondMessage?.messageId);
    await service.stop();
  });

  it("sends active-agent prompts with selected context", async () => {
    const { service, agent } = await harness();
    await service.start();

    await service.send("Make it darker", [
      { id: "track:1", kind: "track", label: "Bass" },
    ]);
    await settle();

    expect(agent.prompts[0]).toBe(
      [
        "Selected context (verify with Ableton tools before acting):\n- track: Bass (track:1)",
        "Make it darker",
      ].join("\n\n"),
    );
    await service.stop();
  });

  it("reports cancellation only when a turn was actually aborted", async () => {
    const { service, agent, events } = await harness({
      agent: { block: true },
    });
    await service.start();

    await expect(service.cancel()).resolves.toEqual({ cancelled: false });
    const { messageId } = await service.send("Long job", []);
    await settle();
    await expect(service.cancel()).resolves.toEqual({ cancelled: true });
    await settle();

    // SDK idle does not rule out background-owned listening work.
    expect(agent.cancelCalls).toBe(2);
    expect(
      events.find(
        (event) =>
          event.type === "operation.changed" &&
          event.operation.id === messageId &&
          event.operation.status === "cancelled",
      ),
    ).toBeDefined();
    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" && event.message.includes("not undone"),
      ),
    ).toBe(true);
    await service.stop();
  });

  it("delivers follow-ups against the running agent without replacing its active turn", async () => {
    const { service, application, agent } = await harness({
      agent: { block: true },
    });
    await service.start();
    const [instance] = await service.listActiveAgents();
    const id = instance!.id;
    const delivery = vi
      .spyOn(application, "deliverManagedAgentMessage")
      .mockResolvedValue();
    try {
      await service.sendToActiveAgent(id, "First");
      for (const mode of ["immediate", "enqueue"] as const) {
        await expect(
          service.sendToActiveAgent(
            id,
            "Follow up",
            [],
            "interactive",
            undefined,
            mode,
          ),
        ).resolves.toMatchObject({ accepted: true });
        expect(delivery).toHaveBeenLastCalledWith(id, "Follow up", mode);
      }
      expect(agent.managedPrompts.get(id)).toEqual(["First"]);
      expect((await service.listActiveAgents())[0]?.lifecycle).toBe("busy");
      delivery.mockRejectedValueOnce(new Error("Delivery failed"));
      await expect(
        service.sendToActiveAgent(
          id,
          "Retry",
          [],
          "interactive",
          undefined,
          "immediate",
        ),
      ).rejects.toThrow("Delivery failed");
    } finally {
      agent.release();
      await vi.waitFor(async () =>
        expect((await service.listActiveAgents())[0]?.lifecycle).toBe("ready"),
      );
      await service.stop();
    }
  });

  it("rejects overlapping sends and surfaces turn failures", async () => {
    const { service, agent, events } = await harness({
      agent: { block: true },
    });
    await service.start();

    await service.send("First", []);
    await expect(service.send("Second", [])).rejects.toThrow(
      "already in progress",
    );
    agent.setBehavior({ failWith: new Error("model unavailable") });
    agent.release();
    await settle();

    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" && event.message === "model unavailable",
      ),
    ).toBe(true);
    await service.stop();
  });

  it("persists agent sessions so a cold start can resume them", async () => {
    const directory = await temporaryDirectory();
    const preferencesPath = join(directory, "preferences.json");
    const sessionsPath = join(directory, "sessions.json");
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    const build = () => {
      const fake = createFakeApplication();
      const catalog = defaultCatalog();
      return {
        fake,
        service: new HeadlessDesktopService({
          application: fake.application,
          approvals: new ApprovalCoordinator(),
          preferencesStore: new JsonPreferencesStore(preferencesPath),
          sessionStore: new JsonSessionStore(sessionsPath),
          liveSetSessionStore,
          agentCatalog: {
            current: catalog,
            refresh: () => Promise.resolve(catalog),
          },
        }),
      };
    };

    const first = build();
    await first.service.start();
    const initialSession = (await first.service.getSessions())[0]!;
    const productionSessionId = await first.service.createSession();
    const createdSession = (await first.service.getSessions()).find(
      ({ id }) => id === productionSessionId,
    )!;
    expect(Date.parse(createdSession.createdAt)).toBeGreaterThan(
      Date.parse(initialSession.createdAt),
    );
    const sdkSessionId = first.fake.agent.sessionId;
    expect(sdkSessionId).toBeDefined();
    expect(productionSessionId).not.toBe(sdkSessionId);
    const plan = [
      {
        id: "section-1",
        name: "Intro",
        startBar: 1,
        endBar: 8,
        tracks: ["track-1"],
        status: "proposed" as const,
      },
    ];
    await first.service.updatePlan(plan);
    expect(
      (await first.service.getSessions()).find(
        ({ id }) => id === productionSessionId,
      )?.createdAt,
    ).toBe(createdSession.createdAt);
    await first.service.send("Continue the arrangement", []);
    await settle();
    await first.service.stop();

    const restarted = build();
    const events: DesktopAppEvent[] = [];
    restarted.service.subscribe((event) => events.push(event));
    await restarted.service.start();

    // A cold start continues the newest stored conversation instead of
    // silently opening a different one.
    expect(restarted.fake.agent.sessionId).toBe(sdkSessionId);
    const restoredSession = (await restarted.service.getSessions()).find(
      ({ id }) => id === productionSessionId,
    );
    expect(restoredSession?.productionPlan).toEqual(plan);
    expect(restoredSession?.createdAt).toBe(createdSession.createdAt);
    expect(typeof restoredSession?.selectedAgentInstanceId).toBe("string");
    expect(restoredSession?.activeAgents).toEqual([
      expect.objectContaining({
        definitionName: "default",
        sdkSessionId,
      }),
    ]);
    const restoredContext = events.find(
      (event) => event.type === "session.context_restored",
    );
    expect(restoredContext?.type).toBe("session.context_restored");
    if (restoredContext?.type === "session.context_restored") {
      expect(restoredContext.session).toMatchObject({
        id: productionSessionId,
        productionPlan: plan,
      });
    }
    await expect(
      restarted.service.resumeSession(productionSessionId),
    ).resolves.toBeUndefined();
    expect(restarted.fake.agent.sessionId).toBe(sdkSessionId);
    await expect(restarted.service.resumeSession("unknown")).rejects.toThrow(
      "Session not found",
    );
    await restarted.service.stop();
  });

  it("starts clean instead of resuming the newest session from another Live Set", async () => {
    const directory = await temporaryDirectory();
    const preferencesStore = new JsonPreferencesStore(
      join(directory, "preferences.json"),
    );
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    const catalog = defaultCatalog();
    const build = (liveSetId: string, liveSetName: string) => {
      const ableton = defaultFakeState();
      if (
        ableton.status.state !== "connected" ||
        !("liveSetId" in ableton.status)
      ) {
        throw new Error("Expected connected fake state");
      }
      ableton.status = {
        state: "connected",
        liveVersion: ableton.status.liveVersion,
        remoteScriptVersion: ableton.status.remoteScriptVersion,
        liveSetId,
        liveSetName,
        saved: true,
        liveProjectId: "shared-project",
        liveProjectName: "Shared Project",
      };
      ableton.liveIdentity = {
        liveSetId,
        liveSetName,
        saved: true,
        liveProjectId: "shared-project",
        liveProjectName: "Shared Project",
        diagnostics: [],
      };
      const fake = createFakeApplication({ ableton });
      return {
        fake,
        service: new HeadlessDesktopService({
          application: fake.application,
          approvals: new ApprovalCoordinator(),
          preferencesStore,
          sessionStore,
          liveSetSessionStore,
          agentCatalog: {
            current: catalog,
            refresh: () => Promise.resolve(catalog),
          },
        }),
      };
    };

    const first = build("project-a", "Project A");
    await first.service.start();
    const firstSession = (await first.service.getSessions())[0]!;
    await first.service.sendToActiveAgent(
      firstSession.activeAgents[0]!.id,
      "Remember project A",
      [],
    );
    await settle();
    await first.service.stop();

    const second = build("project-b", "Project B");
    await second.service.start();
    const active = (await second.service.getSessions())[0]!;
    expect(active.id).not.toBe(firstSession.id);
    expect(active.liveSetId).toBe("project-b");
    await expect(
      second.service.hydrateActiveAgentHistory(active.activeAgents[0]!.id),
    ).resolves.toEqual([]);
    await second.service.stop();
  });

  it("keeps unsaved Live Set sessions ephemeral across shutdown", async () => {
    const directory = await temporaryDirectory();
    const ableton = defaultFakeState();
    ableton.liveIdentity = {
      liveSetId: "untitled-name-hash",
      liveSetName: "Untitled",
      saved: false,
      diagnostics: [],
    };
    const fake = createFakeApplication({ ableton });
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(
        join(directory, "preferences.json"),
      ),
      sessionStore,
      liveSetSessionStore: new JsonLiveSetSessionStore(
        join(directory, "live-set-sessions.json"),
      ),
      agentCatalog: {
        current: defaultCatalog(),
        refresh: () => Promise.resolve(defaultCatalog()),
      },
    });

    await service.start();
    const active = (await service.getSessions())[0]!;
    expect(active.liveSetId).toBe("untitled-name-hash");
    await service.sendToActiveAgent(
      active.activeAgents[0]!.id,
      "Temporary idea",
      [],
    );
    await settle();
    await service.stop();

    await expect(sessionStore.load()).resolves.toEqual([]);
  });

  it("promotes an unsaved session before accepting a prompt after the save identity event", async () => {
    const directory = await temporaryDirectory();
    const ableton = defaultFakeState();
    if (
      ableton.status.state !== "connected" ||
      !("liveSetId" in ableton.status)
    ) {
      throw new Error("Expected connected fake state");
    }
    ableton.status = {
      ...ableton.status,
      liveSetId: "set-before-save",
      liveSetName: "Untitled",
      saved: false,
    };
    ableton.liveIdentity = {
      liveSetId: "set-before-save",
      liveSetName: "Untitled",
      saved: false,
      diagnostics: [],
    };
    const fake = createFakeApplication({ ableton });
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(
        join(directory, "preferences.json"),
      ),
      sessionStore: new JsonSessionStore(join(directory, "sessions.json")),
      liveSetSessionStore: new JsonLiveSetSessionStore(
        join(directory, "live-set-sessions.json"),
      ),
      agentCatalog: {
        current: defaultCatalog(),
        refresh: () => Promise.resolve(defaultCatalog()),
      },
    });

    await service.start();
    const before = (await service.getSessions())[0]!;
    await service.sendToActiveAgent(
      before.activeAgents[0]!.id,
      "Remember this before the Set is saved",
      [],
    );
    await settle();
    const savedStatus = {
      state: "connected" as const,
      liveVersion: ableton.status.liveVersion,
      remoteScriptVersion: ableton.status.remoteScriptVersion,
      liveSetId: "set-after-save",
      liveSetName: "Saved Set",
      saved: true,
      liveProjectId: "project-after-save",
      liveProjectName: "Album",
    };
    ableton.status = savedStatus;
    ableton.liveIdentity = { ...savedStatus, diagnostics: [] };
    await service.settleObservedSave(
      firstSaveContext("set-after-save", "Saved Set", "project-after-save"),
    );

    await service.sendToActiveAgent(
      before.activeAgents[0]!.id,
      "What changed?",
      [],
    );

    const after = (await service.getSessions())[0]!;
    expect(after).toMatchObject({
      id: before.id,
      liveSetId: "set-after-save",
      liveProjectId: "project-after-save",
    });
    expect(service.activeLiveSetId).toBe("set-after-save");
    expect(service.activeLiveProjectId).toBe("project-after-save");
    expect(after.activeAgents[0]?.id).toBe(before.activeAgents[0]?.id);
    expect(after.activeAgents[0]?.sdkSessionId).toBe(
      before.activeAgents[0]?.sdkSessionId,
    );
    expect(
      (await service.hydrateActiveAgentHistory(after.activeAgents[0]!.id)).some(
        ({ content }) =>
          content.includes("Remember this before the Set is saved"),
      ),
    ).toBe(true);
    await service.stop();
  });

  it("waits briefly for an in-flight first-save ownership commit before sending", async () => {
    const directory = await temporaryDirectory();
    const ableton = defaultFakeState();
    if (
      ableton.status.state !== "connected" ||
      !("liveSetId" in ableton.status)
    ) {
      throw new Error("Expected connected fake state");
    }
    ableton.status = {
      ...ableton.status,
      liveSetId: "set-before-save",
      liveSetName: "Untitled",
      saved: false,
    };
    ableton.liveIdentity = {
      liveSetId: "set-before-save",
      liveSetName: "Untitled",
      saved: false,
      diagnostics: [],
    };
    const fake = createFakeApplication({ ableton });
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const transitionEvents: TelemetryEventEnvelope[] = [];
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(
        join(directory, "preferences.json"),
      ),
      sessionStore,
      liveSetSessionStore: new JsonLiveSetSessionStore(
        join(directory, "live-set-sessions.json"),
      ),
      agentCatalog: {
        current: defaultCatalog(),
        refresh: () => Promise.resolve(defaultCatalog()),
      },
      agentSendTransitionWaitMs: 100,
      eventJournal: {
        enqueue: vi.fn((event: TelemetryEventEnvelope) => {
          transitionEvents.push(event);
          return Promise.resolve();
        }),
        shutdown: vi.fn().mockResolvedValue(undefined),
      } as unknown as DesktopEventJournal,
    });

    await service.start();
    const before = (await service.getSessions())[0]!;
    const saveEntered = deferred<void>();
    const releaseSave = deferred<void>();
    const originalSave = sessionStore.save.bind(sessionStore);
    vi.spyOn(sessionStore, "save").mockImplementationOnce(async (sessions) => {
      saveEntered.resolve();
      await releaseSave.promise;
      await originalSave(sessions);
    });
    const savedStatus = {
      state: "connected" as const,
      liveVersion: ableton.status.liveVersion,
      remoteScriptVersion: ableton.status.remoteScriptVersion,
      liveSetId: "set-after-save",
      liveSetName: "Saved Set",
      saved: true,
      liveProjectId: "project-after-save",
      liveProjectName: "Album",
    };
    ableton.status = savedStatus;
    ableton.liveIdentity = { ...savedStatus, diagnostics: [] };

    const settlement = service.settleObservedSave(
      firstSaveContext("set-after-save", "Saved Set", "project-after-save"),
    );
    await saveEntered.promise;
    const send = service.sendToActiveAgent(
      before.activeAgents[0]!.id,
      "Continue after save",
    );
    const waiting = await Promise.race([
      send.then(() => false),
      new Promise<true>((resolve) => setTimeout(() => resolve(true), 20)),
    ]);

    releaseSave.resolve();
    await settlement;
    await expect(send).resolves.toMatchObject({ accepted: true });
    await service.stop();

    expect(waiting).toBe(true);
    const sendTransitionEvents = transitionEvents.filter(({ name }) =>
      name.startsWith("desktop.agent_send_transition_gate."),
    );
    expect(sendTransitionEvents.map(({ name }) => name)).toEqual([
      "desktop.agent_send_transition_gate.queued",
      "desktop.agent_send_transition_gate.started",
      "desktop.agent_send_transition_gate.completed",
    ]);
    expect(sendTransitionEvents[2]).toMatchObject({
      outcome: "success",
      attributes: {
        reason: "live_set_ownership_transition",
        transitionCount: 0,
      },
    });
    expect(sendTransitionEvents[2]?.correlationId).toEqual(expect.any(String));
  });

  it("fails a send when an ownership commit exceeds the bounded wait", async () => {
    const directory = await temporaryDirectory();
    const ableton = defaultFakeState();
    if (
      ableton.status.state !== "connected" ||
      !("liveSetId" in ableton.status)
    ) {
      throw new Error("Expected connected fake state");
    }
    ableton.status = {
      ...ableton.status,
      liveSetId: "set-before-save",
      liveSetName: "Untitled",
      saved: false,
    };
    ableton.liveIdentity = {
      liveSetId: "set-before-save",
      liveSetName: "Untitled",
      saved: false,
      diagnostics: [],
    };
    const fake = createFakeApplication({ ableton });
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const transitionEvents: TelemetryEventEnvelope[] = [];
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(
        join(directory, "preferences.json"),
      ),
      sessionStore,
      liveSetSessionStore: new JsonLiveSetSessionStore(
        join(directory, "live-set-sessions.json"),
      ),
      agentCatalog: {
        current: defaultCatalog(),
        refresh: () => Promise.resolve(defaultCatalog()),
      },
      agentSendTransitionWaitMs: 20,
      eventJournal: {
        enqueue: vi.fn((event: TelemetryEventEnvelope) => {
          transitionEvents.push(event);
          return Promise.resolve();
        }),
        shutdown: vi.fn().mockResolvedValue(undefined),
      } as unknown as DesktopEventJournal,
    });

    await service.start();
    const before = (await service.getSessions())[0]!;
    const saveEntered = deferred<void>();
    const releaseSave = deferred<void>();
    vi.spyOn(sessionStore, "save").mockImplementationOnce(async () => {
      saveEntered.resolve();
      await releaseSave.promise;
    });
    const savedStatus = {
      state: "connected" as const,
      liveVersion: ableton.status.liveVersion,
      remoteScriptVersion: ableton.status.remoteScriptVersion,
      liveSetId: "set-after-save",
      liveSetName: "Saved Set",
      saved: true,
      liveProjectId: "project-after-save",
      liveProjectName: "Album",
    };
    ableton.status = savedStatus;
    ableton.liveIdentity = { ...savedStatus, diagnostics: [] };

    const settlement = service.settleObservedSave(
      firstSaveContext("set-after-save", "Saved Set", "project-after-save"),
    );
    await saveEntered.promise;
    await expect(
      service.sendToActiveAgent(
        before.activeAgents[0]!.id,
        "Do not send while ownership is uncertain",
      ),
    ).rejects.toThrow("message was not sent");

    releaseSave.resolve();
    await settlement;
    expect(fake.agent.managedPrompts.get(before.activeAgents[0]!.id)).toEqual(
      [],
    );
    await service.stop();
    expect(transitionEvents.map(({ name }) => name)).toEqual([
      "desktop.agent_send_transition_gate.queued",
      "desktop.agent_send_transition_gate.started",
      "desktop.agent_send_transition_gate.timed_out",
    ]);
    expect(transitionEvents[2]).toMatchObject({
      level: "warn",
      outcome: "failure",
      attributes: {
        errorCode: "transition_timed_out",
        reason: "live_set_ownership_transition",
        transitionCount: 1,
      },
    });
    expect(JSON.stringify(transitionEvents)).not.toContain(
      "Do not send while ownership is uncertain",
    );
  });

  it.each([
    {
      decision: "make-current-canonical" as const,
      currentCanonical: true,
    },
    {
      decision: "keep-existing-canonical" as const,
      currentCanonical: false,
    },
  ])(
    "retains both sessions and resolves a first-save canonical conflict with $decision",
    async ({ decision, currentCanonical }) => {
      const directory = await temporaryDirectory();
      const preferencesStore = new JsonPreferencesStore(
        join(directory, "preferences.json"),
      );
      const sessionStore = new JsonSessionStore(
        join(directory, "sessions.json"),
      );
      const liveSetSessionStore = new JsonLiveSetSessionStore(
        join(directory, "live-set-sessions.json"),
      );
      const catalog = defaultCatalog();
      const savedAbleton = defaultFakeState();
      if (
        savedAbleton.status.state !== "connected" ||
        !("liveSetId" in savedAbleton.status)
      ) {
        throw new Error("Expected connected fake state");
      }
      savedAbleton.status = {
        ...savedAbleton.status,
        liveSetId: "saved-set",
        liveSetName: "Saved Set",
        saved: true,
      };
      savedAbleton.liveIdentity = {
        liveSetId: "saved-set",
        liveSetName: "Saved Set",
        saved: true,
        diagnostics: [],
      };
      const savedFake = createFakeApplication({ ableton: savedAbleton });
      const savedService = new HeadlessDesktopService({
        application: savedFake.application,
        approvals: new ApprovalCoordinator(),
        preferencesStore,
        sessionStore,
        liveSetSessionStore,
        agentCatalog: {
          current: catalog,
          refresh: () => Promise.resolve(catalog),
        },
      });
      await savedService.start();
      const existingCanonical = (await savedService.getSessions())[0]!;
      await savedService.stop();

      const unsavedAbleton = defaultFakeState();
      if (
        unsavedAbleton.status.state !== "connected" ||
        !("liveSetId" in unsavedAbleton.status)
      ) {
        throw new Error("Expected connected fake state");
      }
      unsavedAbleton.status = {
        ...unsavedAbleton.status,
        liveSetId: "unsaved-set",
        liveSetName: "Untitled",
        saved: false,
      };
      unsavedAbleton.liveIdentity = {
        liveSetId: "unsaved-set",
        liveSetName: "Untitled",
        saved: false,
        diagnostics: [],
      };
      const unsavedFake = createFakeApplication({ ableton: unsavedAbleton });
      const saveHistory = vi.fn();
      const service = new HeadlessDesktopService({
        application: unsavedFake.application,
        approvals: new ApprovalCoordinator(),
        preferencesStore,
        sessionStore,
        liveSetSessionStore,
        agentCatalog: {
          current: catalog,
          refresh: () => Promise.resolve(catalog),
        },
        saveCaptureDelayMs: 0,
        snapshotHistory: { save: saveHistory },
      });
      const events: DesktopAppEvent[] = [];
      service.subscribe((event) => events.push(event));
      await service.start();
      const current = (await service.getSessions())[0]!;
      expect(current.id).not.toBe(existingCanonical.id);

      const saveContext = firstSaveContext("saved-set", "Saved Set");
      unsavedFake.ableton.state.liveIdentity = {
        liveSetId: "saved-set",
        liveSetName: "Saved Set",
        saved: true,
        diagnostics: [],
      };
      unsavedFake.ableton.state.status = {
        state: "connected",
        liveVersion: unsavedAbleton.status.liveVersion,
        remoteScriptVersion: unsavedAbleton.status.remoteScriptVersion,
        liveSetId: "saved-set",
        liveSetName: "Saved Set",
        saved: true,
      };
      await service.settleObservedSave(saveContext);
      await service.captureObservedSave(saveContext);
      expect(saveHistory).not.toHaveBeenCalled();
      const requested = events.find(
        (event) =>
          event.type === "live_set.transition_requested" &&
          event.transition.kind === "first-save-conflict",
      );
      expect(requested).toMatchObject({
        type: "live_set.transition_requested",
        transition: {
          currentSessionId: current.id,
          associatedSession: { id: existingCanonical.id },
          decisions: ["make-current-canonical", "keep-existing-canonical"],
        },
      });
      if (requested?.type !== "live_set.transition_requested") {
        throw new Error("Expected a first-save canonical conflict");
      }

      const active = await service.resolveLiveSetTransition(
        requested.transition.token,
        decision,
      );
      const sessions = (await service.getSessions()).filter(
        ({ liveSetId }) => liveSetId === "saved-set",
      );
      const associations = await liveSetSessionStore.load(sessions);
      const canonicalId = currentCanonical ? current.id : existingCanonical.id;
      expect(active.id).toBe(current.id);
      expect(associations).toContainEqual(
        expect.objectContaining({
          liveSetId: "saved-set",
          sessionId: canonicalId,
        }),
      );
      expect(sessions).toHaveLength(2);
      expect(sessions.find(({ id }) => id === canonicalId)?.title).toBe(
        "App session",
      );
      expect(sessions.find(({ id }) => id !== canonicalId)?.title).toBe(
        "App session_2",
      );
      expect(active.activeAgents[0]?.id).toBe(current.activeAgents[0]?.id);
      expect(active.activeAgents[0]?.sdkSessionId).toBe(
        current.activeAgents[0]?.sdkSessionId,
      );
      expect(
        events.filter(
          (event) =>
            event.type === "diagnostic" &&
            event.message.includes("save history"),
        ),
      ).toEqual([]);
      expect(saveHistory).toHaveBeenCalledOnce();
      expect(saveHistory.mock.calls[0]?.[0]).toMatchObject({
        trigger: "save",
        productionSessionId: current.id,
        snapshot: { liveSetId: "saved-set" },
      });
      await service.stop();
    },
  );

  it("persists an unsaved Live Set session when Session Scope is requested", async () => {
    const directory = await temporaryDirectory();
    const ableton = defaultFakeState();
    ableton.liveIdentity = {
      liveSetId: "untitled-name-hash",
      liveSetName: "Untitled",
      saved: false,
      diagnostics: [],
    };
    const fake = createFakeApplication({ ableton });
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(
        join(directory, "preferences.json"),
      ),
      sessionStore,
      liveSetSessionStore: new JsonLiveSetSessionStore(
        join(directory, "live-set-sessions.json"),
      ),
      agentCatalog: {
        current: defaultCatalog(),
        refresh: () => Promise.resolve(defaultCatalog()),
      },
    });

    const events: DesktopAppEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.start();
    const active = await service.persistActiveSession();
    await service.stop();

    const persisted = await sessionStore.load();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      id: active.id,
      createdAt: active.createdAt,
    });
    expect(persisted[0]).not.toHaveProperty("projectId");
    expect(
      [...events].reverse().find(({ type }) => type === "sessions.changed"),
    ).toMatchObject({
      type: "sessions.changed",
      activeSessionId: active.id,
    });
  });

  it("publishes context for the invoking ephemeral session without changing UI selection and rolls back denial/failure/cancellation", async () => {
    const directory = await temporaryDirectory();
    const storage = resolveLiveAgentStorage({
      homeDirectory: directory,
      environment: {},
      profile: "test",
    });
    const ableton = defaultFakeState();
    ableton.liveIdentity = {
      liveSetId: "set:unsaved",
      liveSetName: "Untitled",
      saved: false,
      diagnostics: [],
    };
    const fake = createFakeApplication({ ableton });
    const sessionStore = new JsonSessionStore(storage.sessionsPath, storage);
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(storage.preferencesPath),
      sessionStore,
      agentCatalog: {
        current: defaultCatalog(),
        refresh: () => Promise.resolve(defaultCatalog()),
      },
    });
    const events: DesktopAppEvent[] = [];
    service.subscribe((event) => events.push(event));
    await service.start();
    try {
      const invoking = (await service.getSessions())[0]!;
      const selectedId = await service.createSession();
      const selected = (await service.getSessions()).find(
        ({ id }) => id === selectedId,
      )!;
      const request = {
        sessionId: invoking.id,
        liveSetId: invoking.liveSetId,
        activeAgentId: invoking.activeAgents[0]!.id,
        contextStore: {
          ...desktopSessionContextStoreReferenceSchema.parse({
            ...SESSION_CONTEXT_STORE_REFERENCE,
            kinds: ["audio-observation/v1"],
          }),
          schemaVersion: SESSION_CONTEXT_STORE_REFERENCE.schemaVersion,
        },
        trace: {
          traceId: randomUUID(),
          correlationId: "tool:context",
          causationId: "call:context",
        },
      };
      expect(await sessionStore.load()).toEqual([]);
      await expect(
        service.publishSessionContext({ ...request, sessionId: randomUUID() }),
      ).rejects.toThrow("invoking");
      await expect(
        service.publishSessionContext({ ...request, liveSetId: "set:foreign" }),
      ).rejects.toThrow("invoking");
      await expect(
        service.publishSessionContext({
          ...request,
          activeAgentId: randomUUID(),
        }),
      ).rejects.toThrow("invoking");
      const published = await service.publishSessionContext(request);
      expect(published.contextStore).toEqual(request.contextStore);
      expect((await sessionStore.load()).map(({ id }) => id)).toEqual([
        invoking.id,
      ]);
      expect(
        [...events]
          .reverse()
          .find((event) => event.type === "sessions.changed"),
      ).toMatchObject({
        activeSessionId: selectedId,
      });
      const manifest = JSON.parse(
        await readFile(
          resolveNestedSessionStorage(storage, {
            sessionId: invoking.id,
            liveSetId: invoking.liveSetId,
          }).manifestPath,
          "utf8",
        ),
      ) as Record<string, unknown>;
      expect(manifest.contextStore).toEqual(request.contextStore);
      const ownedPaths = resolveNestedSessionStorage(storage, {
        sessionId: invoking.id,
        liveSetId: invoking.liveSetId,
      });
      await mkdir(ownedPaths.contextDirectory, { recursive: true });
      const retainedObservationBytes = "synthetic-existing-observation-content";
      await writeFile(ownedPaths.entityContextPath, retainedObservationBytes);
      const upgradeRequest = {
        ...request,
        contextStore: SESSION_CONTEXT_STORE_REFERENCE,
      };
      const save = vi.spyOn(sessionStore, "save");
      save.mockRejectedValueOnce(
        new Error("registration upgrade persistence failed"),
      );
      await expect(
        service.publishSessionContext(upgradeRequest),
      ).rejects.toThrow("registration upgrade persistence failed");
      expect(
        (await service.getSessionForContext(invoking.id))?.contextStore,
      ).toEqual(request.contextStore);
      expect((await sessionStore.load())[0]?.contextStore).toEqual(
        request.contextStore,
      );
      const cancelledUpgrade = new AbortController();
      cancelledUpgrade.abort();
      await expect(
        service.publishSessionContext({
          ...upgradeRequest,
          signal: cancelledUpgrade.signal,
        }),
      ).rejects.toThrow();
      const unchangedManifest: unknown = JSON.parse(
        await readFile(ownedPaths.manifestPath, "utf8"),
      );
      expect(unchangedManifest).toMatchObject({
        contextStore: request.contextStore,
      });
      expect(
        (await service.getSessionForContext(invoking.id))?.contextStore,
      ).toEqual(request.contextStore);
      expect(await readFile(ownedPaths.entityContextPath, "utf8")).toBe(
        retainedObservationBytes,
      );
      const upgraded = await service.publishSessionContext(upgradeRequest);
      expect(upgraded).toMatchObject({
        id: invoking.id,
        liveSetId: invoking.liveSetId,
        createdAt: invoking.createdAt,
        contextStore: SESSION_CONTEXT_STORE_REFERENCE,
      });
      expect(upgraded.activeAgents).toEqual(invoking.activeAgents);
      expect(save).toHaveBeenLastCalledWith(
        expect.arrayContaining([expect.objectContaining({ id: invoking.id })]),
        expect.objectContaining({
          trace: request.trace,
          activeAgentId: request.activeAgentId,
        }),
      );
      for (const repeated of [upgradeRequest, request]) {
        expect(
          (await service.publishSessionContext(repeated)).contextStore,
        ).toEqual(SESSION_CONTEXT_STORE_REFERENCE);
        const persisted = await sessionStore.load();
        expect(persisted.map(({ id }) => id)).toEqual([invoking.id]);
        expect(persisted[0]?.contextStore).toEqual(
          SESSION_CONTEXT_STORE_REFERENCE,
        );
        const manifestValue: unknown = JSON.parse(
          await readFile(ownedPaths.manifestPath, "utf8"),
        );
        expect(manifestValue).toMatchObject({
          contextStore: SESSION_CONTEXT_STORE_REFERENCE,
        });
        expect(await readFile(ownedPaths.entityContextPath, "utf8")).toBe(
          retainedObservationBytes,
        );
      }
      save.mockRestore();
      const selectedRequest = {
        ...request,
        sessionId: selected.id,
        activeAgentId: selected.activeAgents[0]!.id,
      };
      const abort = new AbortController();
      abort.abort();
      await expect(
        service.publishSessionContext({
          ...selectedRequest,
          signal: abort.signal,
        }),
      ).rejects.toThrow();
      vi.spyOn(sessionStore, "save").mockRejectedValueOnce(
        new Error("registry failure"),
      );
      await expect(
        service.publishSessionContext(selectedRequest),
      ).rejects.toThrow("registry failure");
      expect(
        (await service.getSessionForContext(selected.id))?.contextStore,
      ).toBeUndefined();
      expect((await sessionStore.load()).map(({ id }) => id)).toEqual([
        invoking.id,
      ]);
      expect(await service.getSessionForContext(randomUUID())).toBeUndefined();
      const clone = await service.getSessionForContext(invoking.id);
      clone!.title = "changed external copy";
      expect((await service.getSessionForContext(invoking.id))?.title).not.toBe(
        "changed external copy",
      );
    } finally {
      await service.stop();
    }
  });

  it("requests a decision when the open Live Set changes mid-run", async () => {
    const directory = await temporaryDirectory();
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    let currentCatalog = defaultCatalog();
    const refreshForSession = vi.fn(async (sessionId?: string) => {
      currentCatalog = {
        ...defaultCatalog(),
        ...(sessionId === undefined ? {} : { sessionId }),
        skills:
          refreshForSession.mock.calls.length === 1
            ? [
                {
                  name: "interview-me",
                  description: "Interview the user.",
                  origin: "session",
                  sourceFile: "interview-me/SKILL.md",
                  fingerprint: "f".repeat(64),
                },
              ]
            : [],
      };
      return currentCatalog;
    });
    const { service, ableton, events, sessionStore } = await harness(
      {},
      {
        liveSetSessionStore,
        agentCatalog: {
          get current() {
            return currentCatalog;
          },
          refresh: () => Promise.resolve(currentCatalog),
          refreshForSession,
        },
      },
    );
    await service.start();
    const source = (await service.getSessions())[0]!;
    ableton.state.liveIdentity = {
      liveSetId: "project-b",
      liveSetName: "Project B",
      saved: true,
      diagnostics: [],
    };
    if (
      ableton.state.status.state === "connected" &&
      "liveSetId" in ableton.state.status
    ) {
      ableton.state.status = {
        state: "connected",
        liveVersion: ableton.state.status.liveVersion,
        remoteScriptVersion: ableton.state.status.remoteScriptVersion,
        liveSetId: "project-b",
        liveSetName: "Project B",
        saved: true,
      };
    }

    await service.getSnapshot();
    const requested = events.find(
      (event) => event.type === "live_set.transition_requested",
    );
    expect(requested).toMatchObject({
      transition: {
        kind: "unassociated",
        liveSet: { liveSetId: "project-b" },
        decisions: ["fork-current", "start-fresh"],
      },
    });
    const activeAgentId = (await service.listActiveAgents())[0]!.id;
    await expect(
      service.sendToActiveAgent(activeAgentId, "Do not run", []),
    ).rejects.toThrow("transition decision");
    if (requested?.type !== "live_set.transition_requested") {
      throw new Error("Expected a pending Live Set transition");
    }
    const session = await service.resolveLiveSetTransition(
      requested.transition.token,
      "start-fresh",
    );
    expect(session.liveSetId).toBe("project-b");
    expect(Date.parse(session.createdAt)).toBeGreaterThan(
      Date.parse(source.createdAt),
    );
    expect(session.productionPlan).toEqual([]);
    expect(await sessionStore.load()).toContainEqual(
      expect.objectContaining({
        id: session.id,
        liveSetId: "project-b",
      }),
    );
    expect(refreshForSession).toHaveBeenLastCalledWith(session.id);
    expect(
      [...events]
        .reverse()
        .find(({ type }) => type === "agents.catalog_changed"),
    ).toMatchObject({
      type: "agents.catalog_changed",
      catalog: { sessionId: session.id, skills: [] },
    });
    await service.stop();
  });

  it("publishes first-connection restoration only after association persistence settles", async () => {
    const state = defaultFakeState();
    const connectedStatus = state.status;
    state.status = { state: "disconnected" };
    const { service, ableton, events, sessionStore, liveSetSessionStore } =
      await harness({ ableton: state });
    const persisted = deferred<void>();
    const release = deferred<void>();

    try {
      await service.start();
      const session = (await service.getSessions())[0]!;
      const save = liveSetSessionStore.save.bind(liveSetSessionStore);
      vi.spyOn(liveSetSessionStore, "save").mockImplementationOnce(
        async (associations) => {
          await save(associations);
          persisted.resolve();
          await release.promise;
        },
      );

      ableton.state.status = connectedStatus;
      const refresh = service.getSnapshot();
      await persisted.promise;

      expect(await service.getSessionForContext(session.id)).toMatchObject({
        id: session.id,
        liveSetId: state.liveIdentity.liveSetId,
      });
      expect(await sessionStore.load()).toContainEqual(
        expect.objectContaining({
          id: session.id,
          liveSetId: state.liveIdentity.liveSetId,
        }),
      );
      const restoration = () =>
        events.find(
          (event) =>
            event.type === "session.context_restored" &&
            event.session.id === session.id,
        );
      expect(restoration()).toBeUndefined();

      release.resolve();
      await refresh;

      expect(restoration()).toMatchObject({
        session: {
          id: session.id,
          liveSetId: state.liveIdentity.liveSetId,
        },
      });
      expect(
        await liveSetSessionStore.load(await sessionStore.load()),
      ).toContainEqual(
        expect.objectContaining({
          sessionId: session.id,
          liveSetId: state.liveIdentity.liveSetId,
        }),
      );
    } finally {
      release.resolve();
      await service.stop();
    }
  });

  it("binds the first unsaved Set to the listening owner during a model-switched turn", async () => {
    const state = defaultFakeState();
    if (state.status.state !== "connected") throw new Error("Expected Live");
    const connected = {
      ...state.status,
      saved: false,
      liveSetName: "Untitled",
    };
    state.status = { state: "disconnected" };
    const { service, application, ableton, sessionStore } = await harness({
      ableton: state,
    });
    const release = deferred<void>();
    try {
      await service.start();
      const [session] = await service.getSessions();
      const [agent] = await service.listActiveAgents();
      vi.spyOn(application, "sendToManagedAgent").mockImplementation(
        async (_id, _message, _mode, handoff) => {
          await handoff!.applied(
            { model: handoff!.model },
            agent!.sdkSessionId!,
          );
          await release.promise;
          return "reply";
        },
      );
      await service.sendToActiveAgent(
        agent!.id,
        "Listen",
        [],
        "interactive",
        "model-b",
      );
      await vi.waitFor(async () =>
        expect((await service.listActiveAgents())[0]?.chatModel?.model).toBe(
          "model-b",
        ),
      );
      ableton.state.liveIdentity = {
        ...ableton.state.liveIdentity,
        saved: false,
        liveSetName: "Untitled",
      };
      ableton.state.status = connected;
      await service.getSnapshot();
      expect(await service.getSessionForContext(session!.id)).toMatchObject({
        liveSetId: ableton.state.liveIdentity.liveSetId,
        activeAgents: [
          expect.objectContaining({
            id: agent!.id,
            lifecycle: "busy",
            chatModel: { model: "model-b" },
          }),
        ],
      });
      expect(await sessionStore.load()).toEqual([]);
    } finally {
      release.resolve();
      await service.stop();
    }
  });

  it("binds an untouched disconnected-startup session when its first saved Live Set connects", async () => {
    const state = defaultFakeState();
    const connectedStatus = state.status;
    state.status = { state: "disconnected" };
    const { service, ableton, events, sessionStore } = await harness(
      { ableton: state },
      { liveSetIdentityPollIntervalMs: 5 },
    );
    try {
      await service.start();
      const session = (await service.getSessions())[0]!;
      expect(session.liveSetId).toBe(`orphan:${session.id}`);
      expect(await sessionStore.load()).toEqual([]);

      ableton.state.status = connectedStatus;
      await vi.waitFor(async () => {
        expect(await service.getSessionForContext(session.id)).toMatchObject({
          id: session.id,
          liveSetId: state.liveIdentity.liveSetId,
          liveSetName: state.liveIdentity.liveSetName,
        });
        expect(
          events.find(
            (event) =>
              event.type === "session.context_restored" &&
              event.session.id === session.id,
          ),
        ).toMatchObject({
          session: {
            id: session.id,
            liveSetId: state.liveIdentity.liveSetId,
          },
        });
      });
      expect(await sessionStore.load()).toContainEqual(
        expect.objectContaining({
          id: session.id,
          liveSetId: state.liveIdentity.liveSetId,
        }),
      );
      expect(
        events.filter(
          (event) => event.type === "live_set.transition_requested",
        ),
      ).toEqual([]);
    } finally {
      await service.stop();
    }
  });

  it("requires a transition decision when Live first connects after an offline conversation", async () => {
    const state = defaultFakeState();
    const connectedStatus = state.status;
    state.status = { state: "disconnected" };
    const { service, ableton, events, sessionStore } = await harness(
      { ableton: state },
      { liveSetIdentityPollIntervalMs: 5 },
    );
    try {
      await service.start();
      const session = (await service.getSessions())[0]!;
      const agent = (await service.listActiveAgents())[0]!;
      await service.sendToActiveAgent(
        agent.id,
        "Plan while Live is offline",
        [],
      );

      ableton.state.status = connectedStatus;
      await vi.waitFor(() => {
        expect(
          events.find(
            (event) => event.type === "live_set.transition_requested",
          ),
        ).toMatchObject({
          transition: {
            kind: "unassociated",
            currentSessionId: session.id,
            liveSet: {
              liveSetId: state.liveIdentity.liveSetId,
            },
            decisions: ["fork-current", "start-fresh"],
          },
        });
      });
      expect(await service.getSessionForContext(session.id)).toMatchObject({
        liveSetId: `orphan:${session.id}`,
      });
      await expect(
        service.sendToActiveAgent(
          agent.id,
          "Do not capture with stale ownership",
          [],
        ),
      ).rejects.toThrow("transition decision");
      expect(await sessionStore.load()).toEqual([]);
    } finally {
      await service.stop();
    }
  });

  it.each(["session", "association"] as const)(
    "rolls back first-connection ownership when %s persistence fails and permits an explicit recovery",
    async (boundary) => {
      const state = defaultFakeState();
      const connectedStatus = state.status;
      state.status = { state: "disconnected" };
      const { service, ableton, sessionStore, liveSetSessionStore } =
        await harness({ ableton: state });
      try {
        await service.start();
        const session = (await service.getSessions())[0]!;
        vi.spyOn(
          boundary === "session" ? sessionStore : liveSetSessionStore,
          "save",
        ).mockRejectedValueOnce(
          new Error("Synthetic first-connect write failure"),
        );
        ableton.state.status = connectedStatus;
        await expect(service.getSnapshot()).rejects.toThrow(
          "Synthetic first-connect write failure",
        );
        expect(await service.getSessionForContext(session.id)).toMatchObject({
          liveSetId: `orphan:${session.id}`,
        });
        expect(await sessionStore.load()).toEqual([]);
        expect(await liveSetSessionStore.load([session])).toEqual([]);

        await service.getSnapshot();
        expect(await service.getSessionForContext(session.id)).toMatchObject({
          liveSetId: state.liveIdentity.liveSetId,
        });
        expect(await sessionStore.load()).toContainEqual(
          expect.objectContaining({ id: session.id }),
        );
      } finally {
        await service.stop();
      }
    },
  );

  it("offers the existing canonical session instead of claiming it for a first-connected orphan", async () => {
    const first = await harness();
    await first.service.start();
    const canonical = (await first.service.getSessions())[0]!;
    await first.service.stop();
    const state = defaultFakeState();
    const connectedStatus = state.status;
    state.status = { state: "disconnected" };
    const next = await harness({ ableton: state });
    await next.sessionStore.save([canonical]);
    await next.liveSetSessionStore.save(
      await first.liveSetSessionStore.load([canonical]),
    );
    try {
      await next.service.start();
      const orphan = (await next.service.getSessions())[0]!;
      expect(orphan.liveSetId).toBe(`orphan:${orphan.id}`);
      next.ableton.state.status = connectedStatus;
      await next.service.getSnapshot();
      const requested = next.events.find(
        (event) => event.type === "live_set.transition_requested",
      );
      expect(requested).toMatchObject({
        transition: {
          kind: "associated",
          associatedSession: { id: canonical.id },
          decisions: ["resume-associated", "start-fresh"],
        },
      });
      if (requested?.type !== "live_set.transition_requested") {
        throw new Error("Expected first-connection canonical decision");
      }
      expect(await next.service.getSessionForContext(orphan.id)).toMatchObject({
        liveSetId: `orphan:${orphan.id}`,
      });
      const resumed = await next.service.resolveLiveSetTransition(
        requested.transition.token,
        "resume-associated",
      );
      expect(resumed.id).toBe(canonical.id);
      expect(resumed.liveSetId).toBe(state.liveIdentity.liveSetId);
    } finally {
      await next.service.stop();
    }
  });

  it("drains a first-connection ownership commit before shutdown and rejects new actions", async () => {
    const state = defaultFakeState();
    const connectedStatus = state.status;
    state.status = { state: "disconnected" };
    const { service, ableton, sessionStore } = await harness({
      ableton: state,
    });
    const saving = deferred<void>();
    const release = deferred<void>();
    let stopping: Promise<void> | undefined;
    try {
      await service.start();
      const session = (await service.getSessions())[0]!;
      const save = sessionStore.save.bind(sessionStore);
      vi.spyOn(sessionStore, "save").mockImplementationOnce(
        async (sessions) => {
          saving.resolve();
          await release.promise;
          await save(sessions);
        },
      );
      ableton.state.status = connectedStatus;
      const refresh = service.getSnapshot();
      await saving.promise;
      let stopped = false;
      stopping = service.stop().then(() => {
        stopped = true;
      });
      await settle();
      expect(stopped).toBe(false);
      await expect(service.createSession()).rejects.toThrow();
      release.resolve();
      await Promise.all([refresh, stopping]);
      expect(await sessionStore.load()).toContainEqual(
        expect.objectContaining({
          id: session.id,
          liveSetId: state.liveIdentity.liveSetId,
        }),
      );
    } finally {
      release.resolve();
      if (stopping === undefined) await service.stop();
      else await stopping;
    }
  });

  it("detects a Live Set change through the lifecycle-owned identity monitor", async () => {
    const directory = await temporaryDirectory();
    const { service, ableton, events } = await harness(
      {},
      {
        liveSetSessionStore: new JsonLiveSetSessionStore(
          join(directory, "live-set-sessions.json"),
        ),
        liveSetIdentityPollIntervalMs: 5,
      },
    );
    const getLiveIdentity = vi.spyOn(ableton, "getLiveIdentity");
    await service.start();
    ableton.state.liveIdentity = {
      liveSetId: "polled-project",
      liveSetName: "Polled Project",
      saved: true,
      diagnostics: [],
    };

    const initialIdentityReads = getLiveIdentity.mock.calls.length;
    await vi.waitFor(
      () =>
        expect(getLiveIdentity.mock.calls.length).toBeGreaterThan(
          initialIdentityReads,
        ),
      { timeout: 500 },
    );
    await vi.waitFor(
      () => {
        expect(
          events.some(
            (event) =>
              event.type === "live_set.transition_requested" &&
              event.transition.liveSet.liveSetId === "polled-project",
          ),
        ).toBe(true);
      },
      { timeout: 500 },
    );
    await service.stop();
  });

  it("rehomes a Live Set when only its Live Project association changes", async () => {
    const ableton = defaultFakeState();
    if (
      ableton.status.state !== "connected" ||
      !("liveSetId" in ableton.status)
    ) {
      throw new Error("Expected connected fake state");
    }
    ableton.status = {
      ...ableton.status,
      liveSetId: "live-set-1",
      liveSetName: "Writing",
      saved: true,
    };
    ableton.liveIdentity = {
      liveSetId: "live-set-1",
      liveSetName: "Writing",
      saved: true,
      diagnostics: [],
    };
    const catalog = defaultCatalog();
    const refreshForSession = vi.fn(async () => catalog);
    const { service, events } = await harness(
      { ableton },
      {
        liveSetIdentityPollIntervalMs: 5,
        agentCatalog: {
          current: catalog,
          refresh: () => Promise.resolve(catalog),
          refreshForSession,
        },
      },
    );
    await service.start();

    ableton.liveIdentity = {
      ...ableton.liveIdentity,
      liveProjectId: "live-project-1",
      liveProjectName: "Album",
    };

    await vi.waitFor(async () =>
      expect((await service.getSessions())[0]).toMatchObject({
        liveSetId: "live-set-1",
        liveProjectId: "live-project-1",
        liveProjectName: "Album",
      }),
    );
    expect(
      events.some(({ type }) => type === "live_set.transition_requested"),
    ).toBe(false);
    expect(refreshForSession).toHaveBeenCalledWith(
      (await service.getSessions())[0]!.id,
    );
    expect(events.some(({ type }) => type === "agents.catalog_changed")).toBe(
      true,
    );
    await service.stop();
  });

  it("retries project-only rehoming after persistence fails", async () => {
    const ableton = defaultFakeState();
    if (
      ableton.status.state !== "connected" ||
      !("liveSetId" in ableton.status)
    ) {
      throw new Error("Expected connected fake state");
    }
    ableton.status = {
      ...ableton.status,
      liveSetId: "live-set-1",
      liveSetName: "Writing",
      saved: true,
    };
    ableton.liveIdentity = {
      liveSetId: "live-set-1",
      liveSetName: "Writing",
      saved: true,
      diagnostics: [],
    };
    const catalog = defaultCatalog();
    const refreshForSession = vi.fn(async () => catalog);
    const { service, sessionStore } = await harness(
      { ableton },
      {
        liveSetIdentityPollIntervalMs: 5,
        agentCatalog: {
          current: catalog,
          refresh: () => Promise.resolve(catalog),
          refreshForSession,
        },
      },
    );
    await service.start();
    refreshForSession.mockClear();
    const save = vi
      .spyOn(sessionStore, "save")
      .mockRejectedValue(new Error("persistence unavailable"));

    ableton.liveIdentity = {
      ...ableton.liveIdentity,
      liveProjectId: "live-project-1",
      liveProjectName: "Album",
    };

    await vi.waitFor(() => expect(save).toHaveBeenCalled());
    expect((await service.getSessions())[0]).not.toHaveProperty(
      "liveProjectId",
    );
    expect(refreshForSession).not.toHaveBeenCalled();

    save.mockRestore();
    await vi.waitFor(async () => {
      expect((await service.getSessions())[0]).toMatchObject({
        liveProjectId: "live-project-1",
        liveProjectName: "Album",
      });
      expect(refreshForSession).toHaveBeenCalledTimes(1);
    });
    await service.stop();
  });

  it("forks conversation context without sharing SDK sessions across Live Sets", async () => {
    const directory = await temporaryDirectory();
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    const { service, ableton, events } = await harness(
      {},
      { liveSetSessionStore },
    );
    await service.start();
    const source = (await service.getSessions())[0]!;
    const sourceAgent = source.activeAgents[0]!;
    await service.sendToActiveAgent(
      sourceAgent.id,
      "Remember this direction",
      [],
    );
    await settle();
    ableton.state.liveIdentity = {
      liveSetId: "project-fork",
      liveSetName: "Forked Project",
      saved: true,
      diagnostics: [],
    };
    if (
      ableton.state.status.state === "connected" &&
      "liveSetId" in ableton.state.status
    ) {
      ableton.state.status = {
        state: "connected",
        liveVersion: ableton.state.status.liveVersion,
        remoteScriptVersion: ableton.state.status.remoteScriptVersion,
        liveSetId: "project-fork",
        liveSetName: "Forked Project",
        saved: true,
      };
    }
    events.length = 0;
    await service.getSnapshot();
    const requested = events.find(
      (event) => event.type === "live_set.transition_requested",
    );
    if (requested?.type !== "live_set.transition_requested") {
      throw new Error("Expected a pending Live Set transition");
    }

    const fork = await service.resolveLiveSetTransition(
      requested.transition.token,
      "fork-current",
    );
    expect(fork.liveSetId).toBe("project-fork");
    expect(Date.parse(fork.createdAt)).toBeGreaterThan(
      Date.parse(source.createdAt),
    );
    expect(fork.id).not.toBe(source.id);
    expect(fork.activeAgents[0]?.id).not.toBe(sourceAgent.id);
    expect(fork.activeAgents[0]?.sdkSessionId).not.toBe(
      sourceAgent.sdkSessionId,
    );
    expect(
      (await service.hydrateActiveAgentHistory(fork.activeAgents[0]!.id)).some(
        ({ role, content }) =>
          role === "user" && content.includes("Remember this direction"),
      ),
    ).toBe(true);
    expect(
      (await service.getSessions()).find(({ id }) => id === source.id)
        ?.createdAt,
    ).toBe(source.createdAt);
    await service.stop();
  });

  it("resumes the canonical saved session when switching back to an associated Live Set", async () => {
    const directory = await temporaryDirectory();
    const preferencesStore = new JsonPreferencesStore(
      join(directory, "preferences.json"),
    );
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    const catalog = defaultCatalog();
    const build = (liveSetId: string, liveSetName: string) => {
      const ableton = defaultFakeState();
      if (
        ableton.status.state !== "connected" ||
        !("liveSetId" in ableton.status)
      ) {
        throw new Error("Expected connected fake state");
      }
      ableton.status = {
        state: "connected",
        liveVersion: ableton.status.liveVersion,
        remoteScriptVersion: ableton.status.remoteScriptVersion,
        liveSetId,
        liveSetName,
        saved: true,
        liveProjectId: "shared-project",
        liveProjectName: "Shared Project",
      };
      ableton.liveIdentity = {
        liveSetId,
        liveSetName,
        saved: true,
        liveProjectId: "shared-project",
        liveProjectName: "Shared Project",
        diagnostics: [],
      };
      const fake = createFakeApplication({ ableton });
      const events: DesktopAppEvent[] = [];
      const service = new HeadlessDesktopService({
        application: fake.application,
        approvals: new ApprovalCoordinator(),
        preferencesStore,
        sessionStore,
        liveSetSessionStore,
        agentCatalog: {
          current: catalog,
          refresh: () => Promise.resolve(catalog),
        },
      });
      service.subscribe((event) => events.push(event));
      return { ...fake, service, events };
    };

    const setA = build("set-a", "Set A");
    await setA.service.start();
    const setASession = (await setA.service.getSessions())[0]!;
    expect(setASession.liveProjectId).toBe("shared-project");
    await setA.service.stop();

    const setB = build("set-b", "Set B");
    await setB.service.start();
    const setBSession = (await setB.service.getSessions())[0]!;
    expect(setBSession.liveProjectId).toBe("shared-project");
    await setB.service.stop();

    const activeA = build("set-a", "Set A");
    await activeA.service.start();
    expect((await activeA.service.getSessions())[0]?.id).toBe(setASession.id);
    activeA.ableton.state.liveIdentity = {
      liveSetId: "set-b",
      liveSetName: "Set B",
      saved: true,
      liveProjectId: "shared-project",
      liveProjectName: "Shared Project",
      diagnostics: [],
    };
    if (
      activeA.ableton.state.status.state !== "connected" ||
      !("liveSetId" in activeA.ableton.state.status)
    ) {
      throw new Error("Expected connected fake state");
    }
    activeA.ableton.state.status = {
      state: "connected",
      liveVersion: activeA.ableton.state.status.liveVersion,
      remoteScriptVersion: activeA.ableton.state.status.remoteScriptVersion,
      liveSetId: "set-b",
      liveSetName: "Set B",
      saved: true,
      liveProjectId: "shared-project",
      liveProjectName: "Shared Project",
    };
    activeA.events.length = 0;
    await activeA.service.getSnapshot();
    const requested = activeA.events.find(
      (event) => event.type === "live_set.transition_requested",
    );
    expect(requested).toMatchObject({
      transition: {
        kind: "associated",
        associatedSession: { id: setBSession.id },
        decisions: ["resume-associated", "start-fresh"],
      },
    });
    if (requested?.type !== "live_set.transition_requested") {
      throw new Error("Expected an associated Live Set transition");
    }
    const resumed = await activeA.service.resolveLiveSetTransition(
      requested.transition.token,
      "resume-associated",
    );
    expect(resumed.id).toBe(setBSession.id);
    await activeA.service.stop();
  });

  it("does not assign newly discovered outputs and hides disconnected producers", async () => {
    const directory = await temporaryDirectory();
    const fake = createFakeApplication();
    const signals = new FakeSignalRuntime();
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(
        join(directory, "preferences.json"),
      ),
      sessionStore: new JsonSessionStore(join(directory, "sessions.json")),
      signals,
      agentCatalog: {
        current: defaultCatalog(),
        refresh: async () => defaultCatalog(),
      },
    });

    await service.start();
    const session = (await service.getSessions())[0]!;
    expect(session.activeAgents[0]?.outputSubscriptions).toEqual([]);
    expect(await service.listOutputs()).toMatchObject({
      connections: [expect.objectContaining({ producerId: "producer-1" })],
      assignments: [],
    });

    signals.connections[0] = {
      ...signals.connections[0]!,
      status: "disconnected",
      disconnectedAt: 2,
    };
    expect(await service.listOutputs()).toMatchObject({
      connections: [],
      assignments: [],
    });
    await service.stop();
  });

  it("arms every ready listener as the App and pushes monitor changes", async () => {
    let notify: (() => void) | undefined;
    const latest = {
      id: "keys:4",
      bar: 4,
      publishedAtMs: Date.now(),
      available: 2,
      total: 3,
    };
    const armed: { listenerIds: readonly string[]; agentId: string }[] = [];
    let tracks: {
      listenerId: string;
      deviceReference: string;
      trackReference: string;
      pending: boolean;
      state: "armed";
      periodBars: null;
      patternVersion: number;
      lastBar: number | null;
      latest?: typeof latest;
      lastDistance: null;
    }[] = [];
    let waiting = false;
    const view = () => ({
      status:
        tracks.length === 0
          ? ("off" as const)
          : waiting
            ? ("waiting" as const)
            : ("armed" as const),
      startBeat: null,
      tracks,
      episodes: [],
      nextSequence: 0,
    });
    const listener = (listenerId: string, ready: boolean) => ({
      listenerId,
      instanceId: `${listenerId}-instance`,
      trackReference: `${listenerId}-track`,
      deviceReference: `${listenerId}-device`,
      displayName: "Machine Listening",
      capabilities: [],
      ready,
      limitations: [],
    });
    const monitors = {
      registry: {
        patternState: () => ({
          history: [{ kind: "fill", bar: 10, patternVersion: 1 }],
          pattern: [{ rhythm: [1], pitch: [null], energy: [0.5] }],
        }),
        recent: () =>
          ["keys-device", "other-device"].map((deviceReference) => ({
            bar: 12,
            snapshot: {
              id: "pass:12",
              deviceReference,
              trackReference: "keys-track",
              projection: {
                current: { "level-grid/v1": [0.1, 0.3] },
                pattern: { state: "tracking" },
              },
            },
          })),
        arm: async (
          request: { listenerIds: readonly string[] },
          context: { agentId: string },
        ) => {
          armed.push({
            listenerIds: request.listenerIds,
            agentId: context.agentId,
          });
          tracks = request.listenerIds.map((listenerId) => ({
            listenerId,
            deviceReference: `${listenerId}-device`,
            trackReference: `${listenerId}-track`,
            pending: false,
            state: "armed" as const,
            periodBars: null,
            patternVersion: 1,
            lastBar: null,
            lastDistance: null,
          }));
          notify?.();
          return view();
        },
        read: async () => view(),
        disarm: async () => view(),
        snapshot: view,
        subscribe: (callback: () => void) => {
          notify = callback;
          return () => {
            notify = undefined;
          };
        },
        shutdown: async () => {},
      },
      discover: async () => ({
        action: "inspect-listeners" as const,
        listeners: [listener("keys", true), listener("bass", false)],
        truncated: false,
      }),
      add: async () => ({
        deviceReference: "keys-device",
        placement: "reused",
        ready: true,
      }),
    };
    const { service, events } = await harness(
      {},
      {
        monitors: monitors as never,
      },
    );
    await service.start();
    events.length = 0;

    const state = await service.armMonitors();

    expect(armed).toEqual([{ listenerIds: ["keys"], agentId: "app" }]);
    expect(state.status).toBe("armed");
    expect(
      state.listeners.map(({ listenerId, armed }) => [listenerId, armed]),
    ).toEqual([
      ["keys", true],
      ["bass", false],
    ]);
    expect(
      events.some(
        (event) =>
          event.type === "events.changed" &&
          event.events.monitors.listeners.some(
            ({ armed, patternVersion, history, pattern }) =>
              armed &&
              patternVersion === 1 &&
              history?.at(-1)?.kind === "fill" &&
              pattern?.[0]?.energy[0] === 0.5,
          ),
      ),
    ).toBe(true);

    const target = {
      sessionId: (await service.getSessions())[0]!.id,
      listenerId: "keys",
      deviceReference: "keys-device",
      trackReference: "keys-track",
    };
    const pushed = events.length;
    const example = await service.inspectMonitor({
      ...target,
      deviceReference: "unarmed",
      stateProjection: [
        projectionRow([
          "attack-activity-grid/v1",
          "events",
          "correlation-grid/v1",
          "pitch-grid/v1",
        ]),
      ],
    });
    expect(example.previewSource).toBe("example");
    expect(example.previews).toHaveLength(8);
    const phrase = example.previews!.map((b) => b.text).join("\n");
    expect(phrase).toContain("Pattern events: fill");
    expect(phrase).toContain("pattern-changed");
    expect(phrase).not.toContain("?");
    tracks[0] = { ...tracks[0]!, lastBar: latest.bar, latest };
    expect(await service.inspectMonitor(target)).toMatchObject({ latest });
    expect(
      (
        await service.inspectMonitor({
          ...target,
          stateProjection: [
            {
              fields: ["state"],
              bars: 1,
              resolution: "bar",
              channel: "all",
              compare: [],
            },
          ],
        })
      ).previews,
    ).toEqual([
      {
        id: "pass:12",
        bar: 12,
        level: 0.2,
        text: "[Pattern]\nPattern recognition state: tracking",
      },
    ]);
    expect(
      await service.inspectMonitor({ ...target, deviceReference: "other" }),
    ).toEqual({});
    expect(
      await service.inspectMonitor({ ...target, sessionId: "other" }),
    ).toEqual({});
    expect(events).toHaveLength(pushed);

    // Live kept playing after a pass ended: listening resumes at stop and play.
    waiting = true;
    const playing = await service.refreshMonitors();
    expect(
      playing.listeners.map(({ listenerId, pending }) => [listenerId, pending]),
    ).toEqual([
      ["keys", true],
      ["bass", false],
    ]);
    // A saved arm preference does not turn a placement request into an arm request.
    const armsAfterRefresh = armed.length;
    tracks = [];
    expect((await service.addMonitor("keys-track")).status).toBe("off");
    expect(armed).toHaveLength(armsAfterRefresh);
  });

  it("rediscovers listeners when a device connects after it was added", async () => {
    const signals = new FakeSignalRuntime();
    let found: string[] = [];
    let discoveries = 0;
    const monitors = {
      registry: {
        arm: async () => {
          throw new Error("unused");
        },
        read: async () => {
          throw new Error("unused");
        },
        disarm: async () => {
          throw new Error("unused");
        },
        snapshot: () => ({
          status: "off" as const,
          tracks: [],
          episodes: [],
          nextSequence: 0,
        }),
        subscribe: () => () => undefined,
        shutdown: async () => {},
      },
      discover: async () => {
        discoveries += 1;
        return {
          action: "inspect-listeners" as const,
          listeners: found.map((listenerId) => ({
            listenerId,
            instanceId: `${listenerId}-instance`,
            trackReference: `${listenerId}-track`,
            deviceReference: `${listenerId}-device`,
            displayName: "Machine Listening",
            capabilities: [],
            ready: true,
            limitations: [],
          })),
          truncated: false,
        };
      },
      add: async () => ({
        deviceReference: "drums-device",
        placement: "added",
        ready: false,
      }),
    };
    const { service, events } = await harness(
      {},
      { signals, monitors: monitors as never },
    );
    await service.start();
    expect((await service.addMonitor("drums-track")).listeners).toEqual([]);
    events.length = 0;

    found = ["drums"];
    const connected = [
      ...signals.connections,
      { ...signals.connections[0]!, connectionId: "connection-2" },
    ];
    signals.emit({ type: "connections.changed", connections: connected });
    await vi.waitFor(() =>
      expect(
        events.some(
          (event) =>
            event.type === "events.changed" &&
            event.events.monitors.listeners.some(
              ({ listenerId }) => listenerId === "drums",
            ),
        ),
      ).toBe(true),
    );
    const before = discoveries;
    signals.emit({ type: "connections.changed", connections: connected });
    expect(discoveries).toBe(before);
    await service.stop();
  });

  it("keeps a listening device that dropped out visible as disconnected", async () => {
    let found = ["drums", "sibling"];
    let trackReference = "drums-track";
    const monitors = {
      registry: {
        snapshot: () => ({
          status: "off" as const,
          tracks: [],
          episodes: [],
          nextSequence: 0,
        }),
        subscribe: () => () => undefined,
        shutdown: async () => {},
      },
      discover: async () => ({
        action: "inspect-listeners" as const,
        listeners: found.map((listenerId) => ({
          listenerId,
          instanceId: `${listenerId}-instance`,
          trackReference,
          deviceReference: `${listenerId}-device`,
          displayName: "Machine Listening",
          capabilities: [],
          ready: true,
          limitations: [],
        })),
        truncated: false,
      }),
    };
    const { service } = await harness({}, { monitors: monitors as never });
    await service.start();
    await service.refreshMonitors();

    found = ["sibling"];
    expect((await service.refreshMonitors()).listeners).toMatchObject([
      { listenerId: "sibling", connected: true },
      {
        listenerId: "drums",
        trackReference: "drums-track",
        connected: false,
        ready: false,
      },
    ]);

    found = ["drums", "sibling"];
    expect((await service.refreshMonitors()).listeners).toMatchObject([
      { trackReference: "drums-track", connected: true, ready: true },
      { listenerId: "sibling", connected: true },
    ]);
    trackReference = "synth-track";
    expect((await service.refreshMonitors()).listeners).toMatchObject([
      { listenerId: "drums", trackReference, connected: true },
      { listenerId: "sibling", trackReference, connected: true },
    ]);
    found = [];
    expect((await service.refreshMonitors()).listeners).toMatchObject([
      { listenerId: "drums", trackReference, connected: false },
      { listenerId: "sibling", trackReference, connected: false },
    ]);
    await service.stop();
  });

  it("re-arms only the same device when same-track monitors reconnect", async () => {
    const signals = new FakeSignalRuntime();
    let armed: string[] = [];
    const armCalls: string[][] = [];
    const monitors = {
      registry: {
        patternState: () => ({ history: [] }),
        arm: async (request: { listenerIds: readonly string[] }) => {
          armCalls.push([...request.listenerIds]);
          armed = [...new Set([...armed, ...request.listenerIds])];
          return monitors.registry.snapshot();
        },
        read: async () => monitors.registry.snapshot(),
        disarm: async () => {
          armed = [];
          return monitors.registry.snapshot();
        },
        snapshot: () => ({
          status: armed.length > 0 ? ("armed" as const) : ("off" as const),
          tracks: armed.map((listenerId) => ({
            listenerId,
            trackReference: `${listenerId}-track`,
            pending: false,
            state: "armed" as const,
            periodBars: null,
            patternVersion: 0,
            lastBar: null,
            lastDistance: null,
          })),
          episodes: [],
          nextSequence: 0,
        }),
        subscribe: () => () => undefined,
        shutdown: async () => {},
      },
      discover: async () => ({
        action: "inspect-listeners" as const,
        listeners: ["keys", "sibling"].map((listenerId) => ({
          listenerId,
          instanceId: `${listenerId}-instance`,
          trackReference: "keys-track",
          deviceReference: `${listenerId}-device`,
          displayName: "Machine Listening",
          capabilities: [],
          ready: true,
          limitations: [],
        })),
        truncated: false,
      }),
      add: async () => ({}),
    };
    const { service, sessionStore } = await harness(
      {},
      { signals, monitors: monitors as never },
    );
    await service.start();
    await service.refreshMonitors();
    await service.armMonitors(["keys"]);
    const sessionId = (await service.getSessions())[0]!.id;
    const saved = async () =>
      (await sessionStore.load()).find(({ id }) => id === sessionId)!
        .armedMonitors;
    expect(await saved()).toEqual([
      { listenerId: "keys", deviceReference: "keys-device" },
    ]);

    // As after a restart: the registry is empty until the device reconnects.
    armed = [];
    armCalls.length = 0;
    signals.emit({
      type: "connections.changed",
      connections: [
        { ...signals.connections[0]!, connectionId: "reconnected" },
      ],
    });
    await vi.waitFor(() => expect(armCalls).toEqual([["keys"]]));

    await service.disarmMonitors();
    expect(await saved()).toEqual([]);
    await service.stop();
  });

  it("manages Live events and explicitly attributed listeners across agents", async () => {
    const liveEvents = new FakeLiveEventRuntime();
    const { service, events } = await harness({}, { liveEvents });
    await service.start();
    const first = (await service.listActiveAgents())[0]!;
    const second = await service.createActiveAgent("default");
    const firstConfig = first.config;

    const definition = await service.createLiveEvent({
      kind: "track.playing_clip_changed",
      classification: "discrete",
      name: "Keys clip",
      enabled: true,
      target: { track: { name: "Keys", occurrence: 0 } },
    });
    liveEvents.states.set(definition.id, {
      definition,
      resolution: {
        status: "resolved",
        projectId: definition.projectId,
        trackReference: "00000000-0000-4000-8000-000000000010",
        track: { name: "Keys" },
      },
      latestState: {
        kind: "track.playing_clip_changed",
        state: { state: "stopped" },
      },
      history: [],
    });

    await service.assignLiveEventListener(first.id, definition.id, {
      enabled: true,
      responseMode: "next-prompt",
      messagePrefix: "First",
      preparedContext: {
        scope: "whole-session",
        includeSessionClips: true,
      },
    });
    await service.assignLiveEventListener(second.id, definition.id, {
      enabled: true,
      responseMode: "automatic",
    });
    const recording = await service.createLiveEvent({
      kind: "track.recording_state_changed",
      classification: "discrete",
      name: "Keys recording",
      enabled: true,
      target: { track: { name: "Keys", occurrence: 0 } },
    });
    await service.assignLiveEventListener(first.id, recording.id, {
      enabled: false,
      responseMode: "next-prompt",
      messagePrefix: "Recording changed:",
    });
    const updated = await service.updateLiveEventListener(
      first.id,
      definition.id,
      {
        enabled: false,
        responseMode: "automatic",
        messagePrefix: null,
        preparedContext: {
          scope: "selected-tracks",
          tracks: [{ track: { name: "Keys", occurrence: 0 } }],
          includeSessionClips: false,
        },
      },
    );
    expect(updated).toMatchObject({
      agentInstanceId: first.id,
      agentLabel: first.label,
      listener: {
        enabled: false,
        responseMode: "automatic",
        preparedContext: {
          scope: "selected-tracks",
          tracks: [{ track: { name: "Keys", occurrence: 0 } }],
          includeSessionClips: false,
        },
      },
    });
    expect(updated.listener).not.toHaveProperty("messagePrefix");

    const state = await service.listLiveEvents();
    expect(state.activeSessionId).toBeDefined();
    expect(state.events[0]?.definition).toEqual(definition);
    expect(state.events[0]?.resolution.status).toBe("resolved");
    expect(state.events[0]?.latestState).toEqual({
      kind: "track.playing_clip_changed",
      state: { state: "stopped" },
    });
    expect(state.events[0]?.history).toEqual([]);
    expect(
      state.events[0]?.listeners.map(({ agentInstanceId }) => agentInstanceId),
    ).toEqual(expect.arrayContaining([first.id, second.id]));
    const recordingListeners = state.events.find(
      ({ definition }) => definition.id === recording.id,
    )?.listeners;
    expect(recordingListeners).toHaveLength(1);
    expect(recordingListeners?.[0]?.agentInstanceId).toBe(first.id);
    expect(recordingListeners?.[0]?.listener).toMatchObject({
      enabled: false,
      responseMode: "next-prompt",
      messagePrefix: "Recording changed:",
    });
    const persistedAgents = (await service.getSessions())[0]!.activeAgents;
    expect(
      persistedAgents.find(({ id }) => id === first.id)?.eventListeners,
    ).toHaveLength(2);
    expect(
      persistedAgents.find(({ id }) => id === second.id)?.eventListeners,
    ).toHaveLength(1);
    expect(persistedAgents.find(({ id }) => id === first.id)?.config).toEqual(
      firstConfig,
    );
    await expect(service.inspectLiveEventSelection()).resolves.toEqual(
      liveEvents.inspectSelectionResult,
    );

    const disabled = await service.setLiveEventEnabled(definition.id, false);
    expect(disabled.enabled).toBe(false);
    const renamed = await service.updateLiveEvent(definition.id, {
      kind: "track.playing_clip_changed",
      classification: "discrete",
      name: "Renamed clip event",
      enabled: false,
      target: { track: { name: "Keys", occurrence: 0 } },
    });
    expect(renamed).toMatchObject({
      id: definition.id,
      name: "Renamed clip event",
      createdAt: definition.createdAt,
    });
    expect(
      events.some(
        (event) =>
          event.type === "events.changed" &&
          event.events.events[0]?.definition.name === "Renamed clip event",
      ),
    ).toBe(true);
    await service.stop();
  });

  it("transactionally cascades Live event deletion across multiple agents", async () => {
    const liveEvents = new FakeLiveEventRuntime();
    const { service, sessionStore } = await harness({}, { liveEvents });
    await service.start();
    const first = (await service.listActiveAgents())[0]!;
    const second = await service.createActiveAgent("default");
    const definition = await service.createLiveEvent({
      kind: "track.recording_state_changed",
      classification: "discrete",
      name: "Recording",
      enabled: true,
      target: { track: { name: "Keys", occurrence: 0 } },
    });
    await service.assignLiveEventListener(first.id, definition.id, {
      enabled: true,
      responseMode: "next-prompt",
    });
    await service.assignLiveEventListener(second.id, definition.id, {
      enabled: true,
      responseMode: "automatic",
    });

    const save = vi.spyOn(sessionStore, "save");
    save.mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(service.deleteLiveEvent(definition.id)).rejects.toThrow(
      "disk unavailable",
    );
    expect((await service.listLiveEvents()).events).toHaveLength(1);
    expect(
      (await service.getSessions())[0]?.activeAgents.map(
        ({ eventListeners }) => eventListeners.length,
      ),
    ).toEqual([1, 1]);
    expect(liveEvents.configurations.at(-1)?.definitions).toHaveLength(1);

    save.mockRestore();
    await expect(service.deleteLiveEvent(definition.id)).resolves.toBe(true);
    const session = (await service.getSessions())[0]!;
    expect(session.liveEvents).toEqual([]);
    expect(
      session.activeAgents.map(({ eventListeners }) => eventListeners),
    ).toEqual([[], []]);
    expect(liveEvents.configurations.at(-1)).toMatchObject({
      definitions: [],
      listeners: [],
    });
    await service.stop();
  });

  it("persists output assignments and rebinds them to the selected session", async () => {
    const directory = await temporaryDirectory();
    const preferencesStore = new JsonPreferencesStore(
      join(directory, "preferences.json"),
    );
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const fake = createFakeApplication();
    const signals = new FakeSignalRuntime();
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore,
      sessionStore,
      signals,
      agentCatalog: {
        current: defaultCatalog(),
        refresh: async () => defaultCatalog(),
      },
    });
    await service.start();
    const first = (await service.getSessions())[0]!;
    const firstSession = first.id;
    const firstAgentId = first.activeAgents[0]!.id;
    const assignment = await service.assignOutput(firstAgentId, "producer-1");
    expect(assignment).toMatchObject({
      enabled: true,
      deliveryMode: "next-prompt",
      processingPolicyIds: ["latest-window"],
    });
    expect(signals.assignments.get(assignment.assignmentId)?.consumer).toEqual({
      kind: "agent-instance",
      id: firstAgentId,
    });

    const secondSession = await service.createSession();
    expect(secondSession).not.toBe(firstSession);
    expect(signals.assignments.size).toBe(0);
    await service.resumeSession(firstSession);
    expect(signals.assignments.get(assignment.assignmentId)?.consumer).toEqual({
      kind: "agent-instance",
      id: firstAgentId,
    });
    expect(
      (await sessionStore.load()).find(({ id }) => id === firstSession)
        ?.activeAgents[0]?.outputSubscriptions,
    ).toContainEqual(
      expect.objectContaining({ producerId: assignment.producerId }),
    );
    await service.stop();
    expect(signals.lifecycle).toEqual(["signals:start", "signals:stop"]);
  });

  it("keeps per-agent output subscriptions independent across disconnect and deactivation", async () => {
    const directory = await temporaryDirectory();
    const sessionStore = new JsonSessionStore(join(directory, "sessions.json"));
    const fake = createFakeApplication();
    const signals = new FakeSignalRuntime();
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(
        join(directory, "preferences.json"),
      ),
      sessionStore,
      signals,
      agentCatalog: {
        current: defaultCatalog(),
        refresh: async () => defaultCatalog(),
      },
    });
    await service.start();
    const firstAgent = (await service.listActiveAgents())[0]!;
    const secondAgent = await service.createActiveAgent("default");

    const first = await service.assignOutput(firstAgent.id, "producer-1");
    const second = await service.assignOutput(secondAgent.id, "producer-1");
    expect(first.assignmentId).not.toBe(second.assignmentId);
    expect(signals.assignments.get(first.assignmentId)?.consumer).toEqual({
      kind: "agent-instance",
      id: firstAgent.id,
    });
    expect(signals.assignments.get(second.assignmentId)?.consumer).toEqual({
      kind: "agent-instance",
      id: secondAgent.id,
    });

    await service.setOutputDeliveryMode(
      firstAgent.id,
      "producer-1",
      "automatic-analysis",
    );
    await service.setOutputUsageInstruction(
      secondAgent.id,
      "producer-1",
      "Preserve the second agent's independent instruction.",
    );
    await service.setOutputProcessingPolicies(secondAgent.id, "producer-1", [
      "latest-window",
      "deduplicate",
    ]);
    let agents = await service.listActiveAgents();
    expect(agents[0]?.outputSubscriptions[0]?.deliveryMode).toBe(
      "automatic-analysis",
    );
    expect(agents[1]?.outputSubscriptions[0]).toMatchObject({
      deliveryMode: "next-prompt",
      usageInstruction: "Preserve the second agent's independent instruction.",
      processingPolicyIds: ["latest-window", "deduplicate"],
    });

    signals.connections.length = 0;
    expect((await service.listOutputs()).assignments).toHaveLength(2);
    signals.connections.push({
      connectionId: "connection-reconnected",
      producer: {
        producerId: "producer-1",
        instanceId: "instance-2",
        displayName: "MIDI Capture",
        signalKind: "midi",
        schemaVersion: "midi-sample/v1",
      },
      status: "connected",
      connectedAt: 2,
      lastHeartbeatAt: 2,
    });
    expect((await service.listOutputs()).assignments).toHaveLength(2);

    await service.deactivateActiveAgent(firstAgent.id);
    agents = await service.listActiveAgents();
    expect(agents).toHaveLength(1);
    expect(agents[0]?.id).toBe(secondAgent.id);
    expect(signals.assignments.has(first.assignmentId)).toBe(false);
    expect(signals.assignments.has(second.assignmentId)).toBe(true);
    expect(signals.activeAgentIds).toEqual([secondAgent.id]);
    expect(
      (await sessionStore.load())[0]?.activeAgents[0]?.outputSubscriptions[0],
    ).toMatchObject({ producerId: "producer-1" });
    await service.stop();
  });

  it.each([
    {
      name: "select",
      run: (service: HeadlessDesktopService, agent: DesktopActiveAgent) =>
        service.selectActiveAgent(agent.id),
    },
    {
      name: "rename",
      run: (service: HeadlessDesktopService, agent: DesktopActiveAgent) =>
        service.renameActiveAgent(agent.id, "Wrong session"),
    },
    {
      name: "configure",
      run: (service: HeadlessDesktopService, agent: DesktopActiveAgent) =>
        service.configureActiveAgent(agent.id, {
          systemPrompt: "Wrong session prompt",
        }),
    },
    {
      name: "deactivate",
      run: (service: HeadlessDesktopService, agent: DesktopActiveAgent) =>
        service.deactivateActiveAgent(agent.id),
    },
    {
      name: "output assignment",
      run: (service: HeadlessDesktopService, agent: DesktopActiveAgent) =>
        service.assignOutput(agent.id, "producer-1"),
    },
  ])(
    "revalidates the App session after a queued $name races a session switch",
    async ({ run }) => {
      const signals = new FakeSignalRuntime();
      const { service, agent, sessionStore } = await harness({}, { signals });
      await service.start();
      const sourceSession = (await service.getSessions())[0]!;
      const sourceAgentIds = sourceSession.activeAgents.map(({ id }) => id);
      const targetSessionId = await service.createSession();
      const targetFirst = (await service.listActiveAgents())[0]!;
      const targetAgent = await service.createActiveAgent("default");
      await service.selectActiveAgent(targetFirst.id);
      const targetBefore = structuredClone(
        (await service.getSessions()).find(({ id }) => id === targetSessionId)!,
      );
      const resumeEntered = deferred<void>();
      const releaseResume = deferred<void>();
      const originalResume = agent.resumeManagedAgent.bind(agent);
      agent.resumeManagedAgent = async (configuration, sdkSessionId) => {
        if (sourceAgentIds.includes(configuration.instanceId)) {
          resumeEntered.resolve();
          await releaseResume.promise;
        }
        return originalResume(configuration, sdkSessionId);
      };

      const resume = service.resumeSession(sourceSession.id);
      await resumeEntered.promise;
      const mutation = run(service, targetAgent);
      await settle();
      releaseResume.resolve();

      await resume;
      await expect(mutation).rejects.toThrow(
        `Active App session changed from '${targetSessionId}' to '${sourceSession.id}' while the operation was queued`,
      );
      const persisted = await sessionStore.load();
      expect(persisted.find(({ id }) => id === targetSessionId)).toEqual(
        targetBefore,
      );
      expect(persisted[0]?.id).toBe(sourceSession.id);
      expect([...agent.managedConfigurations.keys()].sort()).toEqual(
        [...sourceAgentIds].sort(),
      );
      expect(signals.activeAgentIds).toEqual(sourceAgentIds);
      expect(signals.assignments.size).toBe(0);
      await service.stop();
    },
  );

  it.each(["none", "success", "quiesce-failure", "context-failure"] as const)(
    "preserves ingress lifecycle and orders listening/context cleanup (%s)",
    async (mode) => {
      const directory = await temporaryDirectory();
      const lifecycle: string[] = [];
      let failQuiesce = mode === "quiesce-failure";
      const fake = createFakeApplication();
      const originalStart = fake.application.start.bind(fake.application);
      const originalStop = fake.application.stop.bind(fake.application);
      fake.application.start = async (options) => {
        lifecycle.push("application:start");
        await originalStart(options);
      };
      fake.application.stop = async () => {
        lifecycle.push("application:stop");
        await originalStop();
      };
      const service = new HeadlessDesktopService({
        application: fake.application,
        approvals: new ApprovalCoordinator(),
        preferencesStore: new JsonPreferencesStore(
          join(directory, "preferences.json"),
        ),
        sessionStore: new JsonSessionStore(join(directory, "sessions.json")),
        signals: new FakeSignalRuntime(lifecycle),
        ...(mode === "none"
          ? {}
          : {
              quiesceListening: async () => {
                lifecycle.push("listening:quiesce");
                if (failQuiesce) {
                  failQuiesce = false;
                  throw new Error("Listener cleanup failed");
                }
              },
              closeSessionContext: async () => {
                lifecycle.push("context:close");
                if (mode === "context-failure") {
                  throw new Error("Context close failed");
                }
              },
            }),
      });

      await service.start();
      if (mode === "quiesce-failure") {
        await expect(service.stop()).rejects.toThrow("Listener cleanup failed");
        expect(lifecycle).toEqual([
          "signals:start",
          "application:start",
          "listening:quiesce",
        ]);
        await service.stop();
        return;
      }
      if (mode === "context-failure") {
        await expect(service.stop()).rejects.toThrow("Context close failed");
      } else {
        await service.stop();
      }

      expect(lifecycle).toEqual([
        "signals:start",
        "application:start",
        ...(mode === "none" ? [] : ["listening:quiesce"]),
        "signals:stop",
        "application:stop",
        ...(mode === "none" ? [] : ["context:close"]),
      ]);
    },
  );

  it("rejects sends while a session transition is in progress", async () => {
    const { service, agent } = await harness();
    await service.start();
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const originalCreate = agent.createSession.bind(agent);
    agent.createSession = async () => {
      await paused;
      return originalCreate();
    };

    const creating = service.createSession();
    await expect(service.send("race", [])).rejects.toThrow(
      "session transition",
    );
    release();
    await creating;
    await service.stop();
  });

  it("fails closed without replacing a App session on generic resume failure", async () => {
    const directory = await temporaryDirectory();
    const sessionsPath = join(directory, "sessions.json");
    const preferencesPath = join(directory, "preferences.json");
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    const catalog = defaultCatalog();
    const first = createFakeApplication();
    const firstService = new HeadlessDesktopService({
      application: first.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(preferencesPath),
      sessionStore: new JsonSessionStore(sessionsPath),
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
    });
    await firstService.start();
    const staleId = await firstService.createSession();
    await firstService.stop();

    const second = createFakeApplication();
    second.agent.resumeSession = () =>
      Promise.reject(new Error("session was deleted"));
    const service = new HeadlessDesktopService({
      application: second.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(preferencesPath),
      sessionStore: new JsonSessionStore(sessionsPath),
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
    });
    const events: DesktopAppEvent[] = [];
    service.subscribe((event) => events.push(event));

    await service.start();

    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" &&
          event.message.includes("could not be resumed"),
      ),
    ).toBe(true);
    const sessions = await service.getSessions();
    expect(sessions.some(({ id }) => id === staleId)).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "session.context_restored" &&
          event.session.id === staleId,
      ),
    ).toBe(false);
    await service.stop();
  });

  it("rotates and persists only the missing SDK session during startup restoration", async () => {
    const directory = await temporaryDirectory();
    const sessionsPath = join(directory, "sessions.json");
    const preferencesPath = join(directory, "preferences.json");
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    const catalog = defaultCatalog();
    const first = createFakeApplication();
    first.agent.models = [agentModel("model-a")];
    const firstService = new HeadlessDesktopService({
      application: first.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(preferencesPath),
      sessionStore: new JsonSessionStore(sessionsPath),
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
    });
    await firstService.start();
    const initial = (await firstService.getSessions())[0]!;
    const original = await firstService.setActiveAgentConversationSettings(
      initial.activeAgents[0]!.id,
      { model: "model-a", reasoningEffort: "high" },
    );
    first.events.publish({
      type: "agent.live_event_trigger_changed",
      trigger: {
        deliveryId: "startup-trigger",
        occurrenceId: "00000000-0000-4000-8000-000000000101",
        eventId: "live-event.00000000-0000-4000-8000-000000000001",
        listenerId: "event-listener.00000000-0000-4000-8000-000000000001",
        agentInstanceId: original.id,
        sdkSessionId: original.sdkSessionId!,
        kind: "track.triggered_clip_changed",
        sourceTrack: "Lead drum",
        state: {
          kind: "track.triggered_clip_changed" as const,
          state: { state: "session-clip" as const, slotIndex: 1 },
        },
        observedAt: "2026-08-30T20:00:00.000Z",
        occurrence: "{}",
        summary: "Queued pattern2 in scene 2",
        status: "completed",
        updatedAt: "2026-08-30T20:00:01.000Z",
      },
    });
    await vi.waitFor(async () =>
      expect(
        (await new JsonSessionStore(sessionsPath).load())[0]!.activeAgents[0]!
          .triggerHistory,
      ).toHaveLength(1),
    );
    const [before] = await firstService.getSessions();
    await firstService.stop();

    const second = createFakeApplication();
    second.agent.resumeManagedAgent = vi.fn(async () => {
      throw new MissingCopilotSessionError(original.sdkSessionId!);
    });
    const originalCreateManagedAgent = second.agent.createManagedAgent.bind(
      second.agent,
    );
    const createManagedAgent = vi
      .spyOn(second.agent, "createManagedAgent")
      .mockImplementation(async (configuration) => {
        await originalCreateManagedAgent(configuration);
        return "replacement-sdk";
      });
    const service = new HeadlessDesktopService({
      application: second.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(preferencesPath),
      sessionStore: new JsonSessionStore(sessionsPath),
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
    });
    const events: DesktopAppEvent[] = [];
    service.subscribe((event) => events.push(event));
    await service.start();

    const [restored] = await service.getSessions();
    const rotated = restored!.activeAgents[0]!;
    expect(restored!.id).toBe(before!.id);
    expect(rotated.id).toBe(original.id);
    expect(rotated.sdkSessionId).not.toBe(original.sdkSessionId);
    expect(rotated.model).toBe("model-a");
    expect(rotated.reasoningEffort).toBe("high");
    expect(rotated.config).toEqual(original.config);
    expect(rotated.forkedHistory).toEqual(original.forkedHistory);
    expect(rotated.boundTracks).toEqual(original.boundTracks);
    expect(rotated.outputSubscriptions).toEqual(original.outputSubscriptions);
    expect(rotated.eventListeners).toEqual(original.eventListeners);
    expect(rotated.triggerHistory).toEqual(
      before!.activeAgents[0]!.triggerHistory,
    );
    expect(createManagedAgent).toHaveBeenCalledOnce();
    expect(createManagedAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "model-a",
        reasoningEffort: "high",
      }),
    );
    expect(
      (await new JsonSessionStore(sessionsPath).load())[0]!.activeAgents[0]!
        .sdkSessionId,
    ).toBe(rotated.sdkSessionId);
    expect(events).toContainEqual({
      type: "agent.instance_changed",
      instance: rotated,
      change: "session-rotated",
    });
    expect(events).toContainEqual({
      type: "session.context_restored",
      session: restored,
    });
    expect((await service.listActiveAgents()).map(({ id }) => id)).toEqual([
      original.id,
    ]);
    expect((await service.listOutputs()).activeSessionId).toBe(restored!.id);
    expect((await service.listLiveEvents()).activeSessionId).toBe(restored!.id);
    await service.stop();
  });

  it("cleans up a provisional startup rotation when target persistence fails", async () => {
    const directory = await temporaryDirectory();
    const sessionsPath = join(directory, "sessions.json");
    const preferencesPath = join(directory, "preferences.json");
    const liveSetSessionStore = new JsonLiveSetSessionStore(
      join(directory, "live-set-sessions.json"),
    );
    const catalog = defaultCatalog();
    const first = createFakeApplication();
    const firstService = new HeadlessDesktopService({
      application: first.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(preferencesPath),
      sessionStore: new JsonSessionStore(sessionsPath),
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
    });
    await firstService.start();
    const original = (await firstService.getSessions())[0]!.activeAgents[0]!;
    await firstService.stop();

    const second = createFakeApplication();
    second.agent.resumeManagedAgent = vi.fn(async () => {
      throw new MissingCopilotSessionError(original.sdkSessionId!);
    });
    const sessionStore = new JsonSessionStore(sessionsPath);
    vi.spyOn(sessionStore, "save").mockRejectedValueOnce(
      new Error("persistence failed"),
    );
    const service = new HeadlessDesktopService({
      application: second.application,
      approvals: new ApprovalCoordinator(),
      preferencesStore: new JsonPreferencesStore(preferencesPath),
      sessionStore,
      liveSetSessionStore,
      agentCatalog: {
        current: catalog,
        refresh: () => Promise.resolve(catalog),
      },
    });
    const events: DesktopAppEvent[] = [];
    service.subscribe((event) => events.push(event));
    await service.start();

    expect(second.agent.managedConfigurations.size).toBe(0);
    expect(
      (await new JsonSessionStore(sessionsPath).load())[0]!.activeAgents[0]!
        .sdkSessionId,
    ).toBe(original.sdkSessionId);
    expect((await service.listOutputs()).activeSessionId).toBeUndefined();
    expect(
      events.some((event) => event.type === "session.context_restored"),
    ).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" &&
          event.message.includes("persistence failed"),
      ),
    ).toBe(true);
    await service.stop();
  });

  it("persists bounded workspace trigger updates and runtime SDK rotation idempotently", async () => {
    const { service, sharedEvents, sessionStore, events } = await harness();
    await service.start();
    const [session] = await service.getSessions();
    const instance = session!.activeAgents[0]!;
    const trigger = {
      deliveryId: "delivery-1",
      occurrenceId: "00000000-0000-4000-8000-000000000101",
      eventId: "live-event.00000000-0000-4000-8000-000000000001",
      listenerId: "event-listener.00000000-0000-4000-8000-000000000001",
      agentInstanceId: instance.id,
      sdkSessionId: instance.sdkSessionId!,
      kind: "track.triggered_clip_changed",
      sourceTrack: "Lead drum",
      state: {
        kind: "track.triggered_clip_changed" as const,
        state: { state: "session-clip" as const, slotIndex: 1 },
      },
      observedAt: "2026-08-30T20:00:00.000Z",
      messagePrefix: "Check the launch.",
      occurrence: '{"summary":"Queued pattern2 in scene 2"}',
      summary: "Queued pattern2 in scene 2",
      status: "queued" as const,
      updatedAt: "2026-08-30T20:00:00.010Z",
    };
    sharedEvents.publish({
      type: "agent.live_event_trigger_changed",
      trigger,
    });
    sharedEvents.publish({
      type: "agent.live_event_trigger_changed",
      trigger: {
        ...trigger,
        status: "completed",
        updatedAt: "2026-08-30T20:00:01.000Z",
      },
    });
    await vi.waitFor(async () =>
      expect(
        (await sessionStore.load())[0]!.activeAgents[0]!.triggerHistory,
      ).toEqual([
        {
          ...trigger,
          status: "completed",
          updatedAt: "2026-08-30T20:00:01.000Z",
        },
      ]),
    );

    sharedEvents.publish({
      type: "agent.sdk_session_rotated",
      agentInstanceId: instance.id,
      oldSdkSessionId: instance.sdkSessionId!,
      newSdkSessionId: "replacement-sdk",
      reason: "missing-session",
    });
    await vi.waitFor(async () => {
      expect(
        (await sessionStore.load())[0]!.activeAgents[0]!.sdkSessionId,
      ).toBe("replacement-sdk");
      expect(
        events.filter(
          (event) =>
            event.type === "agent.instance_changed" &&
            event.change === "session-rotated",
        ),
      ).toHaveLength(1);
    });
    sharedEvents.publish({
      type: "agent.sdk_session_rotated",
      agentInstanceId: instance.id,
      oldSdkSessionId: instance.sdkSessionId!,
      newSdkSessionId: "replacement-sdk",
      reason: "missing-session",
    });
    await settle();

    expect((await sessionStore.load())[0]!.activeAgents[0]!.sdkSessionId).toBe(
      "replacement-sdk",
    );
    expect(
      events.filter(
        (event) =>
          event.type === "agent.instance_changed" &&
          event.change === "session-rotated",
      ),
    ).toHaveLength(1);
    await service.stop();
  });

  it("does not emit rotation success when persistence fails", async () => {
    const { service, sharedEvents, sessionStore, events } = await harness();
    await service.start();
    const instance = (await service.getSessions())[0]!.activeAgents[0]!;
    vi.spyOn(sessionStore, "save").mockRejectedValueOnce(
      new Error("disk unavailable"),
    );
    sharedEvents.publish({
      type: "agent.sdk_session_rotated",
      agentInstanceId: instance.id,
      oldSdkSessionId: instance.sdkSessionId!,
      newSdkSessionId: "replacement-sdk",
      reason: "missing-session",
    });
    await settle();
    await settle();
    expect(
      events.some(
        (event) =>
          event.type === "agent.instance_changed" &&
          event.change === "session-rotated",
      ),
    ).toBe(false);
    await service.stop();
  });

  it.each([
    sessionListeningPreflightFixture,
    sessionListeningMidiPreflightFixture,
  ])(
    "preserves independently loaded content in attributed compound preflight without mutation: %s",
    async (fixture) => {
      const { service, application, ableton } = await harness();
      const { params, result } = fixture();
      const inspect = vi
        .spyOn(application, "inspectSessionListeningPreflight")
        .mockImplementation(async (request) => {
          expect(request).toEqual(params);
          expect(currentCorrelationContext()).toMatchObject({
            traceId: params.queryId,
            correlationId: params.queryId,
            sessionId: service.activeSessionId,
          });
          return result;
        });
      await expect(
        service.inspectSessionListeningPreflight(params),
      ).rejects.toThrow("not accepting");
      await service.start();
      const before = structuredClone(ableton.state);
      await expect(
        service.inspectSessionListeningPreflight(params),
      ).resolves.toEqual(result);
      expect(ableton.state).toEqual(before);
      inspect.mockRejectedValueOnce(new Error("loaded media read cancelled"));
      await expect(
        service.inspectSessionListeningPreflight(params),
      ).rejects.toThrow("loaded media read cancelled");
      await service.stop();
      await expect(
        service.inspectSessionListeningPreflight(params),
      ).rejects.toThrow("not accepting");
      expect(inspect).toHaveBeenCalledTimes(2);
    },
  );

  it("reads global recording with trace attribution without changing recording state", async () => {
    const { service, application, ableton } = await harness();
    const result = recordingInspectionFixture();
    const inspect = vi
      .spyOn(application, "inspectRecording")
      .mockImplementation(async () => {
        const trace = currentCorrelationContext();
        expect(trace?.correlationId).toBeDefined();
        expect(trace?.traceId).toBe(trace?.correlationId);
        expect(trace?.sessionId).toBe(service.activeSessionId);
        return result;
      });
    await expect(service.inspectRecording()).rejects.toThrow("not accepting");
    await service.start();
    const before = structuredClone(ableton.state);
    await expect(service.inspectRecording()).resolves.toEqual(result);
    expect(ableton.state).toEqual(before);
    inspect.mockRejectedValueOnce(new Error("recording read cancelled"));
    await expect(service.inspectRecording()).rejects.toThrow(
      "recording read cancelled",
    );
    await service.stop();
    await expect(service.inspectRecording()).rejects.toThrow("not accepting");
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("reads exact Session source settings with query attribution and no product-state changes", async () => {
    const { service, application, ableton } = await harness();
    const { params, result } = sessionListeningSourceFixture();
    const inspect = vi
      .spyOn(application, "inspectSessionListeningSource")
      .mockImplementation(async (request) => {
        expect(request).toEqual(params);
        expect(currentCorrelationContext()).toMatchObject({
          traceId: params.queryId,
          correlationId: params.queryId,
          sessionId: service.activeSessionId,
        });
        return result;
      });
    await expect(service.inspectSessionListeningSource(params)).rejects.toThrow(
      "not accepting",
    );
    expect(inspect).not.toHaveBeenCalled();
    await service.start();
    const before = structuredClone(ableton.state);
    await expect(
      service.inspectSessionListeningSource(params),
    ).resolves.toEqual(result);
    expect(ableton.state).toEqual(before);
    expect(currentCorrelationContext()).toBeUndefined();
    inspect.mockRejectedValueOnce(new Error("bridge read cancelled"));
    await expect(service.inspectSessionListeningSource(params)).rejects.toThrow(
      "bridge read cancelled",
    );
    expect(ableton.state).toEqual(before);
    await service.stop();
    await expect(service.inspectSessionListeningSource(params)).rejects.toThrow(
      "not accepting",
    );
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("attributes approvals only to the matching active operation and SDK session", async () => {
    const { service, approvals, events, sharedEvents } = await harness({
      agent: { block: true },
    });
    await service.start();
    const selected = (await service.listActiveAgents())[0]!;
    const accepted = await service.send("Hold this turn", []);
    await settle();
    const trace = {
      traceId: randomUUID(),
      correlationId: randomUUID(),
      causationId: randomUUID(),
    };
    sharedEvents.publish({
      type: "agent.working_update",
      agentInstanceId: selected.id,
      sdkSessionId: selected.sdkSessionId!,
      update: {
        kind: "started",
        activityId: trace.correlationId,
        occurredAt: new Date().toISOString(),
      },
    });
    const laterSdkTurn = randomUUID();
    sharedEvents.publish({
      type: "agent.working_update",
      agentInstanceId: selected.id,
      sdkSessionId: selected.sdkSessionId!,
      update: {
        kind: "started",
        activityId: laterSdkTurn,
        occurredAt: new Date().toISOString(),
      },
    });
    const request = {
      metadata: {
        name: "ableton_tracks" as const,
        title: "Delete track",
        risk: "destructive" as const,
        duration: "short" as const,
        mutationTarget: "track" as const,
        operationId: "tracks.delete",
        action: "delete",
      },
      arguments: { action: "delete", index: 2 },
      agentInstanceId: selected.id,
      sdkSessionId: selected.sdkSessionId!,
      trace,
    };
    try {
      const current = approvals.request(request);
      const foreign = approvals.request({
        ...request,
        sdkSessionId: "foreign-sdk",
      });
      const missingSession = approvals.request({
        metadata: request.metadata,
        arguments: request.arguments,
        agentInstanceId: selected.id,
      });
      const foreignTrace = { ...trace, correlationId: laterSdkTurn };
      const wrongTurn = approvals.request({ ...request, trace: foreignTrace });
      const requests = events.filter(
        (event) => event.type === "approval.requested",
      );
      const currentEvent = requests.find(
        (event) => event.sdkSessionId === selected.sdkSessionId,
      )!;
      const foreignEvent = requests.find(
        (event) => event.sdkSessionId === "foreign-sdk",
      )!;
      expect(currentEvent.operationId).toBe(accepted.messageId);
      expect(currentEvent.appSessionId).toBe(service.activeSessionId);
      expect(currentEvent.trace).toEqual(trace);
      expect(appEventSchema.parse(currentEvent)).toMatchObject({
        operationId: accepted.messageId,
        trace,
      });
      expect(foreignEvent.operationId).toBeUndefined();
      expect(
        requests.find(
          (event) => event.trace?.correlationId === foreignTrace.correlationId,
        )?.operationId,
      ).toBeUndefined();
      expect(
        requests.find((event) => event.sdkSessionId === undefined)?.operationId,
      ).toBeUndefined();
      approvals.denyAll();
      await expect(current).resolves.toBe(false);
      await expect(foreign).resolves.toBe(false);
      await expect(missingSession).resolves.toBe(false);
      await expect(wrongTurn).resolves.toBe(false);
      await service.cancel();
      await settle();
      const idle = approvals.request(request);
      const idleEvent = events
        .filter((event) => event.type === "approval.requested")
        .at(-1)!;
      expect(idleEvent.operationId).toBeUndefined();
      approvals.denyAll();
      await expect(idle).resolves.toBe(false);
    } finally {
      approvals.denyAll();
      await service.cancel();
      await settle();
      await service.stop();
    }
  });

  it("routes tool approvals to the renderer and back to the agent", async () => {
    const { service, approvals, events } = await harness();
    await service.start();

    const decision = approvals.request({
      metadata: {
        name: "ableton_tracks",
        title: "Delete track",
        risk: "destructive",
        duration: "short",
        mutationTarget: "track",
        operationId: "tracks.delete",
        action: "delete",
      },
      arguments: { action: "delete", index: 2 },
    });
    const requested = events.find(
      (event) => event.type === "approval.requested",
    );
    expect(requested).toMatchObject({
      approval: {
        risk: "high",
        destructive: true,
        title: "Delete track",
        tool: {
          name: "ableton_tracks",
          action: "delete",
          arguments: { action: "delete", index: 2 },
          argumentsComplete: true,
        },
      },
    });
    const id =
      requested?.type === "approval.requested" ? requested.approval.id : "";
    await expect(service.resolveApproval(id, "approve")).resolves.toBe(true);
    await expect(decision).resolves.toBe(true);
    await expect(service.resolveApproval(id, "approve")).resolves.toBe(false);
    await service.stop();
  });

  it("keeps concurrent approvals attributed to their originating agents", async () => {
    const { service, approvals, events } = await harness();
    await service.start();
    const [first] = await service.listActiveAgents();
    const second = await service.createActiveAgent("default");
    const request = {
      metadata: {
        name: "ableton_tracks" as const,
        title: "Create track",
        risk: "reversible" as const,
        duration: "short" as const,
        mutationTarget: "session" as const,
        operationId: "tracks.create",
        action: "create",
      },
      arguments: { action: "create", kind: "midi" },
    };

    const firstDecision = approvals.request({
      ...request,
      agentInstanceId: first!.id,
      sdkSessionId: first!.sdkSessionId!,
    });
    const secondDecision = approvals.request({
      ...request,
      agentInstanceId: second.id,
      sdkSessionId: second.sdkSessionId!,
    });
    const requested = events.filter(
      (event) => event.type === "approval.requested",
    );
    expect(requested).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentInstanceId: first!.id,
          sdkSessionId: first!.sdkSessionId,
          appSessionId: service.activeSessionId,
        }),
        expect.objectContaining({
          agentInstanceId: second.id,
          sdkSessionId: second.sdkSessionId,
          appSessionId: service.activeSessionId,
        }),
      ]),
    );

    const firstApproval = requested.find(
      (event) =>
        event.type === "approval.requested" &&
        event.agentInstanceId === first!.id,
    );
    const secondApproval = requested.find(
      (event) =>
        event.type === "approval.requested" &&
        event.agentInstanceId === second.id,
    );
    await service.resolveApproval(
      firstApproval?.type === "approval.requested"
        ? firstApproval.approval.id
        : "",
      "approve",
    );
    await service.resolveApproval(
      secondApproval?.type === "approval.requested"
        ? secondApproval.approval.id
        : "",
      "deny",
    );
    await expect(firstDecision).resolves.toBe(true);
    await expect(secondDecision).resolves.toBe(false);
    await service.stop();
  });

  it("rolls back a failed App-session switch after one target agent resumes", async () => {
    const { service, agent, sessionStore } = await harness();
    await service.start();
    const [previousAgent] = await service.listActiveAgents();
    const previousSessionId = (await service.getSessions())[0]!.id;
    const targetSessionId = await service.createSession();
    const targetSecond = await service.createActiveAgent("default");
    const targetAgents = await service.listActiveAgents();
    await service.resumeSession(previousSessionId);
    const originalResume = agent.resumeManagedAgent.bind(agent);
    agent.resumeManagedAgent = async (configuration, sdkSessionId) => {
      if (configuration.instanceId === targetSecond.id) {
        throw new Error("target resume failed");
      }
      return originalResume(configuration, sdkSessionId);
    };

    await expect(service.resumeSession(targetSessionId)).rejects.toThrow(
      `Could not switch to App session '${targetSessionId}' during resume target agents: target resume failed`,
    );

    expect((await service.listActiveAgents()).map(({ id }) => id)).toEqual([
      previousAgent!.id,
    ]);
    expect(agent.managedConfigurations.has(previousAgent!.id)).toBe(true);
    for (const target of targetAgents) {
      expect(agent.managedConfigurations.has(target.id)).toBe(false);
    }
    expect((await sessionStore.load())[0]?.id).toBe(previousSessionId);
    await service.stop();
  });

  it("denies pending approvals during shutdown", async () => {
    const { service, approvals } = await harness();
    await service.start();
    const decision = approvals.request({
      metadata: {
        name: "ableton_tracks",
        title: "Create track",
        risk: "reversible",
        duration: "short",
        mutationTarget: "session",
        operationId: "tracks.create",
        action: "create",
      },
      arguments: { action: "create", kind: "midi" },
    });

    await service.stop();

    await expect(decision).resolves.toBe(false);
  });

  it("denies pending approvals when the renderer disconnects", async () => {
    const directory = await temporaryDirectory();
    const fake = createFakeApplication();
    const approvals = new ApprovalCoordinator();
    const service = new HeadlessDesktopService({
      application: fake.application,
      approvals,
      preferencesStore: new JsonPreferencesStore(
        join(directory, "preferences.json"),
      ),
      sessionStore: new JsonSessionStore(join(directory, "sessions.json")),
    });
    const unsubscribe = service.subscribe(() => undefined);
    await service.start();
    const decision = approvals.request({
      metadata: {
        name: "ableton_tracks",
        title: "Create track",
        risk: "reversible",
        duration: "short",
        mutationTarget: "session",
        operationId: "tracks.create",
        action: "create",
      },
      arguments: { action: "create", kind: "midi" },
    });

    unsubscribe();

    await expect(decision).resolves.toBe(false);
    await service.stop();
  });

  it.each([
    ["11.3.43", "pass"],
    ["11.3.44", "pass"],
    ["12.1", "fail"],
  ] as const)(
    "reports honest recovery and compatibility for Live %s",
    async (liveVersion, compatibilityStatus) => {
      const ableton = defaultFakeState();
      if (ableton.status.state !== "connected") {
        throw new Error("Expected the default fake Live connection");
      }
      ableton.status = { ...ableton.status, liveVersion };
      ableton.capabilities.liveVersion = liveVersion;
      const { service } = await harness({ ableton });
      await service.start();

      await expect(service.retryOperation("op")).resolves.toBe(false);
      await expect(service.undoOperation("op")).resolves.toBe(false);
      const diagnostics = await service.getDiagnostics();
      expect(diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            label: "Shared composition",
            status: "pass",
          }),
          expect.objectContaining({ label: "Ableton bridge", status: "pass" }),
          expect.objectContaining({
            label: "Product compatibility",
            status: compatibilityStatus,
          }),
          expect.objectContaining({
            label: "Operation recovery",
            status: "warn",
          }),
        ]),
      );
      await expect(service.getCapabilities()).resolves.toEqual([
        "session.inspect",
      ]);
      await service.stop();
    },
  );

  it("refuses to invent a snapshot while Ableton is disconnected", async () => {
    const { service, ableton } = await harness();
    await service.start();
    await ableton.stop();

    await expect(service.getSnapshot()).rejects.toThrow("not connected");
    await service.stop();
  });

  it("limits the automatic startup snapshot to core session state", async () => {
    const { service, application, events } = await harness();
    const inspectSession = vi.spyOn(application, "inspectSession");
    const inspectDevices = vi.spyOn(application, "inspectDevices");
    const inspectParameters = vi.spyOn(application, "inspectDeviceParameters");

    await service.start();

    expect(inspectSession).toHaveBeenCalledOnce();
    expect(inspectDevices).not.toHaveBeenCalled();
    expect(inspectParameters).not.toHaveBeenCalled();
    const snapshots = events.filter(
      (event) => event.type === "live_set.snapshot_changed",
    );
    expect(snapshots).toHaveLength(1);
    expect(
      snapshots[0]?.snapshot.tracks.every(
        (track) => track.devices.length === 0,
      ),
    ).toBe(true);
    await service.stop();
  });

  it("publishes the core snapshot before device reads finish", async () => {
    const { service, application, events } = await harness();
    await service.start();
    events.length = 0;

    const deviceRead = deferred<void>();
    const order: string[] = [];
    const originalInspectDevices = application.inspectDevices.bind(application);
    vi.spyOn(application, "inspectDevices").mockImplementation(
      async (params) => {
        order.push("device-read");
        await deviceRead.promise;
        return originalInspectDevices(params);
      },
    );
    const unsubscribe = service.subscribe((event) => {
      if (event.type !== "live_set.snapshot_changed") return;
      order.push(
        event.snapshot.tracks[0]?.devices.length === 0 ? "core" : "enriched",
      );
    });

    let completed = false;
    const refresh = service.getSnapshot().then((snapshot) => {
      completed = true;
      return snapshot;
    });
    await vi.waitFor(() => expect(order).toEqual(["core", "device-read"]));

    expect(completed).toBe(false);
    expect(
      events.filter((event) => event.type === "live_set.snapshot_changed"),
    ).toHaveLength(1);

    deviceRead.resolve(undefined);
    const finalSnapshot = await refresh;

    expect(finalSnapshot.tracks[0]?.devices).toHaveLength(1);
    expect(order).toEqual(["core", "device-read", "enriched"]);
    unsubscribe();
    await service.stop();
  });

  it("keeps partial snapshots when one track device inspection fails", async () => {
    const { service, application, ableton, events } = await harness();
    await service.start();

    const bass = ableton.state.snapshot.tracks[0]!;
    const bassDevice =
      ableton.state.devicesByTrackReference[bass.reference]![0]!;
    const drumsReference = "55555555-5555-4555-8555-555555555555";
    const drumsDeviceReference = "66666666-6666-4666-8666-666666666666";
    const drumsParameterReference = "77777777-7777-4777-8777-777777777777";
    ableton.state.snapshot = {
      ...ableton.state.snapshot,
      trackCount: 2,
      tracks: [
        bass,
        {
          ...bass,
          index: 1,
          reference: drumsReference,
          name: "Drums",
        },
      ],
    };
    ableton.state.devicesByTrackReference = {
      ...ableton.state.devicesByTrackReference,
      [drumsReference]: [
        {
          summary: {
            ...bassDevice.summary,
            reference: drumsDeviceReference,
            trackReference: drumsReference,
            trackIndex: 1,
            name: "Drum Rack",
          },
          parameters: [
            {
              ...bassDevice.parameters[0]!,
              reference: drumsParameterReference,
              deviceReference: drumsDeviceReference,
              name: "Chain volume",
            },
          ],
        },
      ],
    };

    const originalInspectDevices = application.inspectDevices.bind(application);
    vi.spyOn(application, "inspectDevices").mockImplementation(
      async (params) => {
        if (params.expectedReference === bass.reference) {
          throw new Error(`device read exploded ${"x".repeat(2_000)}`);
        }
        return originalInspectDevices(params);
      },
    );
    events.length = 0;

    const snapshot = await service.getSnapshot();

    expect(snapshot.tracks[0]?.devices).toEqual([]);
    expect(snapshot.tracks[1]?.devices).toEqual([
      expect.objectContaining({
        name: "Drum Rack",
        parameters: [expect.objectContaining({ name: "Chain volume" })],
      }),
    ]);
    const published = events.filter(
      (event) => event.type === "live_set.snapshot_changed",
    );
    expect(published).toHaveLength(2);
    expect(
      published[0]?.snapshot.tracks.every(
        (track) => track.devices.length === 0,
      ),
    ).toBe(true);
    expect(published[1]?.snapshot).toEqual(snapshot);

    const warnings = events.flatMap((event) =>
      event.type === "diagnostic" &&
      event.level === "warning" &&
      event.message.startsWith("Could not inspect devices")
        ? [event.message]
        : [],
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("track Bass");
    expect(warnings[0]).toContain("device read exploded");
    expect(warnings[0]?.length).toBeLessThanOrEqual(512);
    await service.stop();
  });

  it("retains devices with empty parameters when one parameter read fails", async () => {
    const { service, application, ableton, events } = await harness();
    await service.start();

    const track = ableton.state.snapshot.tracks[0]!;
    const firstDevice =
      ableton.state.devicesByTrackReference[track.reference]![0]!;
    const secondDeviceReference = "88888888-8888-4888-8888-888888888888";
    const secondParameterReference = "99999999-9999-4999-8999-999999999999";
    ableton.state.devicesByTrackReference = {
      ...ableton.state.devicesByTrackReference,
      [track.reference]: [
        firstDevice,
        {
          summary: {
            ...firstDevice.summary,
            reference: secondDeviceReference,
            index: 1,
            name: "Compressor",
            className: "Compressor2",
            classDisplayName: "Compressor",
          },
          parameters: [
            {
              ...firstDevice.parameters[0]!,
              reference: secondParameterReference,
              deviceReference: secondDeviceReference,
              name: "Threshold",
            },
          ],
        },
      ],
    };

    const originalInspectParameters =
      application.inspectDeviceParameters.bind(application);
    vi.spyOn(application, "inspectDeviceParameters").mockImplementation(
      async (params) => {
        if (params.expectedDeviceReference === firstDevice.summary.reference) {
          throw new Error("parameter read exploded");
        }
        return originalInspectParameters(params);
      },
    );
    events.length = 0;

    const snapshot = await service.getSnapshot();

    expect(snapshot.tracks[0]?.devices).toEqual([
      expect.objectContaining({ name: "Wavetable", parameters: [] }),
      expect.objectContaining({
        name: "Compressor",
        parameters: [expect.objectContaining({ name: "Threshold" })],
      }),
    ]);
    const warnings = events.flatMap((event) =>
      event.type === "diagnostic" &&
      event.level === "warning" &&
      event.message.startsWith("Could not inspect parameters")
        ? [event.message]
        : [],
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("device Wavetable");
    expect(warnings[0]).toContain("track Bass");
    expect(warnings[0]).toContain("parameter read exploded");
    await service.stop();
  });

  it("stops optional enrichment after a device inspection times out", async () => {
    const { service, application, ableton } = await harness();
    await service.start();

    const firstTrack = ableton.state.snapshot.tracks[0]!;
    ableton.state.snapshot = {
      ...ableton.state.snapshot,
      trackCount: 2,
      tracks: [
        firstTrack,
        {
          ...firstTrack,
          index: 1,
          reference: "55555555-5555-4555-8555-555555555555",
          name: "Drums",
        },
      ],
    };
    const inspectDevices = vi
      .spyOn(application, "inspectDevices")
      .mockRejectedValueOnce(
        Object.assign(new Error("device inspection timed out"), {
          code: "operation_timeout",
        }),
      );

    const snapshot = await service.getSnapshot();

    expect(snapshot.tracks.every((track) => track.devices.length === 0)).toBe(
      true,
    );
    expect(inspectDevices).toHaveBeenCalledOnce();
    await service.stop();
  });

  it("stops optional enrichment after a parameter inspection times out", async () => {
    const { service, application, ableton } = await harness();
    await service.start();

    const track = ableton.state.snapshot.tracks[0]!;
    const firstDevice =
      ableton.state.devicesByTrackReference[track.reference]![0]!;
    ableton.state.devicesByTrackReference = {
      ...ableton.state.devicesByTrackReference,
      [track.reference]: [
        firstDevice,
        {
          ...firstDevice,
          summary: {
            ...firstDevice.summary,
            reference: "88888888-8888-4888-8888-888888888888",
            index: 1,
            name: "Compressor",
          },
        },
      ],
    };
    const inspectParameters = vi
      .spyOn(application, "inspectDeviceParameters")
      .mockRejectedValueOnce(
        Object.assign(new Error("parameter inspection timed out"), {
          code: "operation_timeout",
        }),
      );

    const snapshot = await service.getSnapshot();

    expect(snapshot.tracks[0]?.devices).toEqual([
      expect.objectContaining({ name: "Wavetable", parameters: [] }),
    ]);
    expect(inspectParameters).toHaveBeenCalledOnce();
    await service.stop();
  });

  it("still rejects snapshot refreshes when core inspection fails", async () => {
    const { service, application, events } = await harness();
    await service.start();
    events.length = 0;
    vi.spyOn(application, "inspectSession").mockRejectedValueOnce(
      new Error("core inspection exploded"),
    );
    const inspectDevices = vi.spyOn(application, "inspectDevices");

    await expect(service.getSnapshot()).rejects.toThrow(
      "core inspection exploded",
    );
    expect(inspectDevices).not.toHaveBeenCalled();
    expect(
      events.some((event) => event.type === "live_set.snapshot_changed"),
    ).toBe(false);
    await service.stop();
  });

  it("coalesces concurrent snapshot refreshes into one Live read", async () => {
    const { service, application } = await harness();
    await service.start();

    const deviceRead = deferred<void>();
    const originalInspectDevices = application.inspectDevices.bind(application);
    const inspectSession = vi.spyOn(application, "inspectSession");
    const inspectDevices = vi
      .spyOn(application, "inspectDevices")
      .mockImplementation(async (params) => {
        await deviceRead.promise;
        return originalInspectDevices(params);
      });
    const inspectParameters = vi.spyOn(application, "inspectDeviceParameters");

    const first = service.getSnapshot();
    const second = service.getSnapshot();

    expect(second).toBe(first);
    await vi.waitFor(() => {
      expect(inspectSession).toHaveBeenCalledTimes(1);
      expect(inspectDevices).toHaveBeenCalledTimes(1);
    });

    deviceRead.resolve(undefined);
    const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);

    expect(secondSnapshot).toEqual(firstSnapshot);
    expect(inspectSession).toHaveBeenCalledTimes(1);
    expect(inspectDevices).toHaveBeenCalledTimes(1);
    expect(inspectParameters).toHaveBeenCalledTimes(1);

    await service.getSnapshot();
    expect(inspectSession).toHaveBeenCalledTimes(2);
    expect(inspectDevices).toHaveBeenCalledTimes(2);
    expect(inspectParameters).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("interrupts optional enrichment before binding a newly created Live Event", async () => {
    const liveEvents = new FakeLiveEventRuntime();
    const { service, application, events } = await harness({}, { liveEvents });
    await service.start();

    const deviceRead = deferred<void>();
    const deviceReadEntered = deferred<void>();
    const originalInspectDevices = application.inspectDevices.bind(application);
    const inspectSession = vi.spyOn(application, "inspectSession");
    vi.spyOn(application, "inspectDevices").mockImplementation(
      async (params) => {
        deviceReadEntered.resolve(undefined);
        await deviceRead.promise;
        return originalInspectDevices(params);
      },
    );
    const inspectParameters = vi.spyOn(application, "inspectDeviceParameters");
    const configurationCount = liveEvents.configurations.length;
    events.length = 0;

    const refresh = service.getSnapshot();
    await deviceReadEntered.promise;
    const creation = service.createLiveEvent({
      kind: "track.triggered_clip_changed",
      classification: "discrete",
      name: "Keys triggered clip",
      enabled: true,
      target: { track: { name: "Keys", occurrence: 0 } },
    });
    await settle();

    expect(liveEvents.configurations).toHaveLength(configurationCount);
    expect(inspectSession).toHaveBeenCalledOnce();

    deviceRead.resolve(undefined);
    const [snapshot, created] = await Promise.all([refresh, creation]);

    expect(inspectSession).toHaveBeenCalledOnce();
    expect(inspectParameters).not.toHaveBeenCalled();
    expect(snapshot.tracks[0]?.devices).toEqual([]);
    expect(
      liveEvents.configurations.at(-1)?.definitions.map(({ id }) => id),
    ).toContain(created.id);
    expect(
      events.filter((event) => event.type === "live_set.snapshot_changed"),
    ).toHaveLength(1);
    await service.stop();
  });

  it("defers identity polling while snapshot enrichment is in progress", async () => {
    const { service, application } = await harness(
      {},
      { liveSetIdentityPollIntervalMs: 5 },
    );
    await service.start();

    const deviceRead = deferred<void>();
    const deviceReadEntered = deferred<void>();
    const originalInspectDevices = application.inspectDevices.bind(application);
    vi.spyOn(application, "inspectDevices").mockImplementation(
      async (params) => {
        deviceReadEntered.resolve();
        await deviceRead.promise;
        return originalInspectDevices(params);
      },
    );
    const getLiveIdentity = vi.spyOn(application, "getLiveIdentity");

    const refresh = service.getSnapshot();
    await deviceReadEntered.promise;
    expect(getLiveIdentity).toHaveBeenCalledOnce();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getLiveIdentity).toHaveBeenCalledOnce();

    deviceRead.resolve(undefined);
    await refresh;
    await vi.waitFor(() =>
      expect(getLiveIdentity.mock.calls.length).toBeGreaterThan(1),
    );
    await service.stop();
  });

  it("accepts an agent message while identity polling waits for snapshot enrichment", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { service, application, sessionStore } = await harness(
      {},
      { liveSetIdentityPollIntervalMs: 5 },
    );
    await service.start();
    const [agent] = await service.listActiveAgents();

    const deviceRead = deferred<void>();
    const deviceReadEntered = deferred<void>();
    const originalInspectDevices = application.inspectDevices.bind(application);
    vi.spyOn(application, "inspectDevices").mockImplementation(
      async (params) => {
        deviceReadEntered.resolve();
        await deviceRead.promise;
        return originalInspectDevices(params);
      },
    );
    const getLiveIdentity = vi.spyOn(application, "getLiveIdentity");
    const persistenceEntered = deferred<void>();
    const releasePersistence = deferred<void>();
    const originalSave = sessionStore.save.bind(sessionStore);
    vi.spyOn(sessionStore, "save").mockImplementationOnce(async (...args) => {
      persistenceEntered.resolve();
      await releasePersistence.promise;
      return originalSave(...args);
    });

    let refreshCompleted = false;
    const refresh = service.getSnapshot().then((snapshot) => {
      refreshCompleted = true;
      return snapshot;
    });
    let send:
      ReturnType<HeadlessDesktopService["sendToActiveAgent"]> | undefined;
    try {
      await deviceReadEntered.promise;
      await vi.advanceTimersByTimeAsync(5);
      expect(getLiveIdentity).toHaveBeenCalledOnce();

      send = service.sendToActiveAgent(agent!.id, "hello");
      await persistenceEntered.promise;
      await vi.advanceTimersByTimeAsync(20);

      // Admission persists the busy agent before accepting; disk latency is
      // unrelated to whether the deferred identity poll blocks the send.
      releasePersistence.resolve();
      await expect(send).resolves.toMatchObject({ accepted: true });
      expect(getLiveIdentity).toHaveBeenCalledOnce();
      expect(refreshCompleted).toBe(false);
    } finally {
      releasePersistence.resolve();
      deviceRead.resolve();
      try {
        await Promise.all([refresh, send]);
        await service.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("waits for an in-flight identity poll before starting a snapshot", async () => {
    const { service, application } = await harness(
      {},
      { liveSetIdentityPollIntervalMs: 5 },
    );
    await service.start();

    const identityReadEntered = deferred<void>();
    const releaseIdentityRead = deferred<void>();
    const originalGetProjectIdentity =
      application.getLiveIdentity.bind(application);
    vi.spyOn(application, "getLiveIdentity").mockImplementationOnce(
      async () => {
        identityReadEntered.resolve();
        await releaseIdentityRead.promise;
        return originalGetProjectIdentity();
      },
    );
    const inspectSession = vi.spyOn(application, "inspectSession");

    await identityReadEntered.promise;
    const refresh = service.getSnapshot();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(inspectSession).not.toHaveBeenCalled();

    releaseIdentityRead.resolve();
    await refresh;
    expect(inspectSession).toHaveBeenCalledOnce();
    await service.stop();
  });

  it("backs off identity polling after a failed read", async () => {
    const { service, application } = await harness(
      {},
      { liveSetIdentityPollIntervalMs: 20 },
    );
    await service.start();

    const getLiveIdentity = vi
      .spyOn(application, "getLiveIdentity")
      .mockRejectedValueOnce(new Error("identity timeout"));
    while (getLiveIdentity.mock.calls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(getLiveIdentity).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(getLiveIdentity.mock.calls.length).toBeGreaterThan(1),
    );
    await service.stop();
  });

  it("resumes identity polling after a snapshot fails", async () => {
    const { service, application } = await harness(
      {},
      { liveSetIdentityPollIntervalMs: 5 },
    );
    await service.start();

    const inspectionEntered = deferred<void>();
    const rejectInspection = deferred<never>();
    vi.spyOn(application, "inspectSession").mockImplementationOnce(() => {
      inspectionEntered.resolve();
      return rejectInspection.promise;
    });
    const getLiveIdentity = vi.spyOn(application, "getLiveIdentity");

    const refresh = service.getSnapshot();
    await inspectionEntered.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(getLiveIdentity).not.toHaveBeenCalled();

    rejectInspection.reject(new Error("snapshot failed"));
    await expect(refresh).rejects.toThrow("snapshot failed");
    await vi.waitFor(() => expect(getLiveIdentity).toHaveBeenCalled());
    await service.stop();
  });

  it("drains an in-flight snapshot and its Live Set sync before final shutdown persistence", async () => {
    const {
      service,
      application,
      ableton,
      events,
      sessionStore,
      preferencesStore,
    } = await harness();
    await service.start();
    events.length = 0;

    if (
      ableton.state.status.state !== "connected" ||
      !("liveSetId" in ableton.state.status)
    ) {
      throw new Error("Expected the fake Ableton service to be connected");
    }
    ableton.state.status = {
      state: "connected",
      liveVersion: ableton.state.status.liveVersion,
      remoteScriptVersion: ableton.state.status.remoteScriptVersion,
      liveSetId: "shutdown-project",
      liveSetName: "Shutdown Project",
      saved: true,
    };
    ableton.state.liveIdentity = {
      liveSetId: "shutdown-project",
      liveSetName: "Shutdown Project",
      saved: true,
      diagnostics: [],
    };

    const inspectionEntered = deferred<void>();
    const releaseInspection = deferred<void>();
    const lifecycle: string[] = [];
    const originalInspectSession = application.inspectSession.bind(application);
    const originalSessionSave = sessionStore.save.bind(sessionStore);
    const originalPreferenceSave = preferencesStore.save.bind(preferencesStore);
    const originalStop = application.stop.bind(application);
    vi.spyOn(application, "inspectSession").mockImplementation(async () => {
      inspectionEntered.resolve();
      await releaseInspection.promise;
      const snapshot = await originalInspectSession();
      lifecycle.push("snapshot:complete");
      return snapshot;
    });
    vi.spyOn(sessionStore, "save").mockImplementation(async (sessions) => {
      await originalSessionSave(sessions);
      lifecycle.push("project-sync:saved");
    });
    vi.spyOn(preferencesStore, "save").mockImplementation(
      async (preferences) => {
        await originalPreferenceSave(preferences);
        lifecycle.push("final:persistence");
      },
    );
    application.stop = async () => {
      lifecycle.push("application:stop");
      await originalStop();
    };
    service.subscribe((event) => {
      if (event.type === "live_set.snapshot_changed") {
        lifecycle.push("snapshot:event");
      }
    });

    const refresh = service.getSnapshot();
    await inspectionEntered.promise;
    let stopped = false;
    const stop = service.stop().then(() => {
      stopped = true;
    });

    await expect(service.getSnapshot()).rejects.toThrow(
      "Desktop service is not accepting actions",
    );
    await settle();
    expect(stopped).toBe(false);
    expect(lifecycle).toEqual([]);

    releaseInspection.resolve();
    await Promise.all([refresh, stop]);

    expect(lifecycle).toEqual([
      "snapshot:complete",
      "snapshot:event",
      "snapshot:event",
      "final:persistence",
      "application:stop",
    ]);
    expect((await sessionStore.load())[0]?.liveSetId).toBe("set-fake");

    const postStopLifecycle = [...lifecycle];
    const postStopSnapshotEvents = events.filter(
      (event) => event.type === "live_set.snapshot_changed",
    ).length;
    await expect(service.getSnapshot()).rejects.toThrow(
      "Desktop service is not accepting actions",
    );
    await settle();
    expect(lifecycle).toEqual(postStopLifecycle);
    expect(
      events.filter((event) => event.type === "live_set.snapshot_changed"),
    ).toHaveLength(postStopSnapshotEvents);
  });

  it("continues shutdown after an in-flight snapshot inspection rejects", async () => {
    const { service, application, events, sessionStore, preferencesStore } =
      await harness();
    await service.start();
    events.length = 0;

    const inspectionEntered = deferred<void>();
    const rejectInspection = deferred<never>();
    const lifecycle: string[] = [];
    const sessionSave = vi.spyOn(sessionStore, "save");
    const originalPreferenceSave = preferencesStore.save.bind(preferencesStore);
    const originalStop = application.stop.bind(application);
    vi.spyOn(application, "inspectSession").mockImplementation(async () => {
      inspectionEntered.resolve();
      return rejectInspection.promise;
    });
    vi.spyOn(preferencesStore, "save").mockImplementation(
      async (preferences) => {
        await originalPreferenceSave(preferences);
        lifecycle.push("final:persistence");
      },
    );
    application.stop = async () => {
      lifecycle.push("application:stop");
      await originalStop();
    };

    const refreshResult = service
      .getSnapshot()
      .catch((error: unknown) => error);
    await inspectionEntered.promise;
    const stop = service.stop();
    rejectInspection.reject(new Error("shutdown inspection exploded"));

    await expect(refreshResult).resolves.toMatchObject({
      message: "shutdown inspection exploded",
    });
    await expect(stop).resolves.toBeUndefined();
    expect(lifecycle).toEqual(["final:persistence", "application:stop"]);
    expect(sessionSave).not.toHaveBeenCalled();
    expect(events).toContainEqual({
      type: "diagnostic",
      level: "error",
      message:
        "Live Set snapshot could not be read: shutdown inspection exploded",
    });

    const postStopEventCount = events.length;
    await settle();
    expect(events).toHaveLength(postStopEventCount);
    expect(sessionSave).not.toHaveBeenCalled();
  });

  it("pins context into later prompts and persists plans", async () => {
    const { service, agent, events } = await harness();
    await service.start();

    await service.setContext([{ id: "track-1", kind: "track", label: "Bass" }]);
    await service.updatePlan([
      {
        id: "section-1",
        name: "Intro",
        startBar: 1,
        endBar: 8,
        tracks: ["track-1"],
        status: "proposed",
      },
    ]);

    const messages = events
      .filter((event) => event.type === "diagnostic")
      .map((event) => event.message);
    expect(
      messages.some((message) =>
        message.startsWith("Context updated with 1 selection(s)"),
      ),
    ).toBe(true);
    expect(
      messages.some((message) =>
        message.startsWith("Production plan saved with 1 section(s)"),
      ),
    ).toBe(true);

    await service.send("Warm it up", []);
    await settle();
    expect(agent.prompts[0]).not.toContain("Mode:");
    expect(agent.prompts[0]).toContain("- track: Bass (track-1)");
    expect(agent.prompts[0]?.endsWith("Warm it up")).toBe(true);
    await service.stop();
  });

  it("serializes preference writes and warns about restart-scoped settings", async () => {
    const { service, preferencesStore, events } = await harness();
    await service.start();
    const originalSave = preferencesStore.save.bind(preferencesStore);
    let releaseFirst!: () => void;
    const firstPaused = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const save = vi
      .spyOn(preferencesStore, "save")
      .mockImplementationOnce(async (value) => {
        await firstPaused;
        await originalSave(value);
      })
      .mockImplementation((value) => originalSave(value));

    const first = service.setPreferences(
      preferencesSchema.parse({ loggingLevel: "debug" }),
    );
    const second = service.setPreferences(
      preferencesSchema.parse({
        loggingLevel: "error",
        abletonPort: 9000,
        remoteScriptLocation: "/custom/Remote Scripts",
        approvalPolicy: "never",
      }),
    );
    releaseFirst();
    await Promise.all([first, second]);

    expect(save.mock.calls.map(([value]) => value.loggingLevel)).toEqual([
      "debug",
      "error",
    ]);
    expect((await preferencesStore.load()).loggingLevel).toBe("error");
    expect((await service.getPreferences()).loggingLevel).toBe("error");
    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" &&
          event.message.includes("abletonPort") &&
          event.message.includes("next time the app starts"),
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" &&
          event.message.includes("remoteScriptLocation") &&
          event.message.includes("next time the app starts"),
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" &&
          event.message.includes("approvalPolicy") &&
          event.message.includes("next time the app starts"),
      ),
    ).toBe(false);
    await service.stop();
  });

  it("applies approval policy changes immediately without a restart warning", async () => {
    const onApprovalPolicyChange = vi.fn();
    const { service, events } = await harness({}, { onApprovalPolicyChange });
    await service.start();

    await service.setPreferences(
      preferencesSchema.parse({ approvalPolicy: "approve-all" }),
    );

    expect(onApprovalPolicyChange).toHaveBeenCalledWith("approve-all");
    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" &&
          event.message.includes("approvalPolicy") &&
          event.message.includes("next time the app starts"),
      ),
    ).toBe(false);
    await service.stop();
  });

  it("applies active-work timeout changes to subsequent turns immediately", async () => {
    const onAgentTurnTimeoutChange = vi.fn();
    const { service, events } = await harness({}, { onAgentTurnTimeoutChange });
    await service.start();
    expect(onAgentTurnTimeoutChange).toHaveBeenCalledWith(0);
    onAgentTurnTimeoutChange.mockClear();

    await service.setPreferences(
      preferencesSchema.parse({ agentTurnTimeoutMinutes: 25 }),
    );

    expect(onAgentTurnTimeoutChange).toHaveBeenCalledWith(25);
    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" &&
          event.message.includes("agentTurnTimeoutMinutes") &&
          event.message.includes("next time the app starts"),
      ),
    ).toBe(false);
    await service.stop();
  });

  it("applies reasoning visibility changes before subsequent turns", async () => {
    const onAgentReasoningVisibilityChange = vi.fn();
    const { service, events } = await harness(
      {},
      { onAgentReasoningVisibilityChange },
    );
    await service.start();
    expect(onAgentReasoningVisibilityChange).toHaveBeenCalledWith("concise");
    onAgentReasoningVisibilityChange.mockClear();

    await service.setPreferences(
      preferencesSchema.parse({ agentReasoningVisibility: "detailed" }),
    );

    expect(onAgentReasoningVisibilityChange).toHaveBeenCalledWith("detailed");
    expect(
      events.some(
        (event) =>
          event.type === "diagnostic" &&
          event.message.includes("agentReasoningVisibility") &&
          event.message.includes("next time the app starts"),
      ),
    ).toBe(false);
    await service.stop();
  });

  it.each([
    ["approve-all", "risky"],
    ["risky", "approve-all"],
  ] as const)(
    "serializes deferred approval policy changes from %s to %s",
    async (firstPolicy, secondPolicy) => {
      const onApprovalPolicyChange = vi.fn();
      const { service, preferencesStore } = await harness(
        {},
        { onApprovalPolicyChange },
      );
      await service.start();
      await service.setPreferences(
        preferencesSchema.parse({ approvalPolicy: "always" }),
      );
      onApprovalPolicyChange.mockClear();
      const originalSave = preferencesStore.save.bind(preferencesStore);
      const entered = deferred<void>();
      const release = deferred<void>();
      vi.spyOn(preferencesStore, "save")
        .mockImplementationOnce(async (value) => {
          entered.resolve();
          await release.promise;
          await originalSave(value);
        })
        .mockImplementation((value) => originalSave(value));

      const first = service.setPreferences(
        preferencesSchema.parse({ approvalPolicy: firstPolicy }),
      );
      await entered.promise;
      const second = service.setPreferences(
        preferencesSchema.parse({ approvalPolicy: secondPolicy }),
      );
      release.resolve();
      await Promise.all([first, second]);

      expect(onApprovalPolicyChange.mock.calls).toEqual([
        [firstPolicy],
        [secondPolicy],
      ]);
      expect((await preferencesStore.load()).approvalPolicy).toBe(secondPolicy);
      expect((await service.getPreferences()).approvalPolicy).toBe(
        secondPolicy,
      );
      const callbackCount = onApprovalPolicyChange.mock.calls.length;
      await settle();
      expect(onApprovalPolicyChange).toHaveBeenCalledTimes(callbackCount);
      await service.stop();
    },
  );

  it("waits for queued preference writes before shutdown persistence", async () => {
    const { service, preferencesStore } = await harness();
    await service.start();
    const originalSave = preferencesStore.save.bind(preferencesStore);
    let releaseSave!: () => void;
    const paused = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    vi.spyOn(preferencesStore, "save").mockImplementationOnce(async (value) => {
      await paused;
      await originalSave(value);
    });

    const update = service.setPreferences(
      preferencesSchema.parse({ loggingLevel: "debug" }),
    );
    const stop = service.stop();
    releaseSave();
    await Promise.all([update, stop]);

    expect((await preferencesStore.load()).loggingLevel).toBe("debug");
  });
});
