import { describe, expect, it, vi } from "vitest";

import type { DesktopService } from "./desktop-service.js";
import type { DiagnosticsActions, ProfileManagerActions } from "./ipc.js";
import { createIpcHandlers, registerIpc } from "./ipc.js";
import type { DesktopEntityContextApi } from "../context-contracts.js";
import { preferencesSchema } from "../contracts.js";
import { listeningFailureFixture } from "../renderer/test-fixtures/listening-failure.js";
import type { DesktopListeningPage } from "../listening-contracts.js";
import {
  recordingInspectionFixture,
  sessionListeningPreflightFixture,
  sessionListeningMidiPreflightFixture,
  sessionListeningSourceFixture,
} from "../renderer/test-fixtures/session-listening-source.js";

describe("desktop IPC", () => {
  it.each([
    sessionListeningPreflightFixture,
    sessionListeningMidiPreflightFixture,
  ])(
    "guards the narrowly targeted compound listening preflight without a generic command dispatcher: %s",
    async (fixture) => {
      const { params, result } = fixture();
      const registered = new Map<
        string,
        (event: never, payload: unknown) => Promise<unknown>
      >();
      const inspectSessionListeningPreflight = vi.fn(async () => result);
      let trusted = false;
      const ipcMain = {
        handle: (
          channel: string,
          handler: (event: never, payload: unknown) => Promise<unknown>,
        ) => registered.set(channel, handler),
        removeHandler: vi.fn(),
      };
      const unregister = registerIpc(
        ipcMain,
        { inspectSessionListeningPreflight } as unknown as DesktopService,
        {} as DiagnosticsActions,
        () => trusted,
      );
      const inspect = registered.get(
        "ableton:inspect-session-listening-preflight",
      )!;
      await expect(inspect({} as never, params)).rejects.toThrow("Untrusted");
      trusted = true;
      await expect(
        inspect({} as never, { ...params, action: "set-gain" }),
      ).rejects.toThrow();
      expect(inspectSessionListeningPreflight).not.toHaveBeenCalled();
      await expect(inspect({} as never, params)).resolves.toEqual(result);
      expect(inspectSessionListeningPreflight).toHaveBeenCalledExactlyOnceWith(
        params,
      );
      inspectSessionListeningPreflight.mockRejectedValueOnce(
        new Error("loaded media unavailable"),
      );
      await expect(inspect({} as never, params)).rejects.toThrow("unavailable");
      unregister();
      expect(ipcMain.removeHandler).toHaveBeenCalledWith(
        "ableton:inspect-session-listening-preflight",
      );
    },
  );

  it("exposes recording inspection without allowing a recording mutation action", async () => {
    const result = recordingInspectionFixture();
    const registered = new Map<
      string,
      (event: never, payload: unknown) => Promise<unknown>
    >();
    const inspectRecording = vi.fn(async () => result);
    let trusted = false;
    const ipcMain = {
      handle: (
        channel: string,
        handler: (event: never, payload: unknown) => Promise<unknown>,
      ) => registered.set(channel, handler),
      removeHandler: vi.fn(),
    };
    const unregister = registerIpc(
      ipcMain,
      { inspectRecording } as unknown as DesktopService,
      {} as DiagnosticsActions,
      () => trusted,
    );
    const inspect = registered.get("ableton:inspect-recording")!;
    await expect(inspect({} as never, {})).rejects.toThrow("Untrusted");
    trusted = true;
    await expect(
      inspect({} as never, {
        action: "set-arrangement-record",
        enabled: false,
      }),
    ).rejects.toThrow();
    expect(inspectRecording).not.toHaveBeenCalled();
    await expect(inspect({} as never, {})).resolves.toEqual(result);
    inspectRecording.mockRejectedValueOnce(
      new Error("recording inspection unavailable"),
    );
    await expect(inspect({} as never, {})).rejects.toThrow("unavailable");
    unregister();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(
      "ableton:inspect-recording",
    );
  });

  it("guards exact Session source inspection, propagates failures and removes its handler", async () => {
    const { params, result } = sessionListeningSourceFixture();
    const registered = new Map<
      string,
      (event: never, payload: unknown) => Promise<unknown>
    >();
    const inspectSessionListeningSource = vi.fn(async () => result);
    const ipcMain = {
      handle: (
        channel: string,
        handler: (event: never, payload: unknown) => Promise<unknown>,
      ) => registered.set(channel, handler),
      removeHandler: vi.fn(),
    };
    let trusted = false;
    const unregister = registerIpc(
      ipcMain,
      { inspectSessionListeningSource } as unknown as DesktopService,
      {} as DiagnosticsActions,
      () => trusted,
    );
    const inspect = registered.get("ableton:inspect-session-listening-source")!;
    await expect(inspect({} as never, params)).rejects.toThrow("Untrusted");
    trusted = true;
    await expect(
      inspect({} as never, { ...params, mutate: true }),
    ).rejects.toThrow();
    expect(inspectSessionListeningSource).not.toHaveBeenCalled();
    await expect(inspect({} as never, params)).resolves.toEqual(result);
    expect(inspectSessionListeningSource).toHaveBeenCalledExactlyOnceWith(
      params,
    );
    inspectSessionListeningSource.mockRejectedValueOnce(
      new Error("bridge disconnected"),
    );
    await expect(inspect({} as never, params)).rejects.toThrow(
      "bridge disconnected",
    );
    unregister();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(
      "ableton:inspect-session-listening-source",
    );
  });

  it("guards listening preferences and round-trips policy through existing typed handlers", async () => {
    const registered = new Map<
      string,
      (event: never, payload: unknown) => Promise<unknown>
    >();
    const preferences = preferencesSchema.parse({
      listening: { mode: "strict", maxClockDisagreementSamples: 0 },
    });
    const setPreferences = vi.fn(async () => preferences);
    const getPreferences = vi.fn(async () => preferences);
    let trusted = false;
    const ipcMain = {
      handle: (
        channel: string,
        handler: (event: never, payload: unknown) => Promise<unknown>,
      ) => {
        registered.set(channel, handler);
      },
      removeHandler: vi.fn(),
    };
    const unregister = registerIpc(
      ipcMain,
      { setPreferences, getPreferences } as unknown as DesktopService,
      {} as DiagnosticsActions,
      () => trusted,
    );
    const set = registered.get("preferences:set")!;
    await expect(set({} as never, preferences)).rejects.toThrow("Untrusted");
    trusted = true;
    await expect(
      set({} as never, {
        ...preferences,
        listening: { mode: "strict", maxClockDisagreementSamples: 1 },
      }),
    ).rejects.toThrow();
    expect(setPreferences).not.toHaveBeenCalled();
    await expect(set({} as never, preferences)).resolves.toEqual(preferences);
    expect(setPreferences).toHaveBeenCalledWith(preferences);
    await expect(
      registered.get("preferences:get")!({} as never, {}),
    ).resolves.toEqual(preferences);
    setPreferences.mockRejectedValueOnce(
      new Error("owned persistence failure"),
    );
    await expect(set({} as never, preferences)).rejects.toThrow(
      "persistence failure",
    );
    unregister();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith("preferences:set");
  });

  it("guards bounded listening inventory and carries expected session ownership into existing cancellation", async () => {
    const registered = new Map<
      string,
      (event: never, payload: unknown) => Promise<unknown>
    >();
    const listListeningJobs = vi.fn(
      async (): Promise<DesktopListeningPage> => ({
        sessionId: "session",
        revision: 0,
        jobs: [],
      }),
    );
    const cancelActiveAgent = vi.fn(async () => ({ cancelled: true }));
    const ipcMain = {
      handle: (
        channel: string,
        handler: (event: never, payload: unknown) => Promise<unknown>,
      ) => {
        registered.set(channel, handler);
      },
      removeHandler: vi.fn(),
    };
    let trusted = false;
    const unregister = registerIpc(
      ipcMain,
      {
        listListeningJobs,
        cancelActiveAgent,
      } as unknown as DesktopService,
      {} as DiagnosticsActions,
      () => trusted,
    );
    const list = registered.get("listening:list")!;
    const agentId = "00000000-0000-4000-8000-000000000001";
    const request = { sessionId: "session", agentId };
    await expect(list({} as never, request)).rejects.toThrow("Untrusted");
    trusted = true;
    await expect(
      list({} as never, { ...request, path: "/private" }),
    ).rejects.toThrow();
    await expect(
      list({} as never, { ...request, limit: 101 }),
    ).rejects.toThrow();
    await expect(list({} as never, request)).resolves.toEqual({
      sessionId: "session",
      revision: 0,
      jobs: [],
    });
    expect(listListeningJobs).toHaveBeenCalledWith({ ...request, limit: 100 });
    const failureEvidence = listeningFailureFixture(agentId, "ipc-pass");
    const failedPage: DesktopListeningPage = {
      sessionId: "session",
      revision: 1,
      jobs: [
        {
          passId: "ipc-pass",
          sessionId: "session",
          liveSetId: "set",
          agentId,
          trace: {
            traceId: agentId,
            correlationId: "ipc-fixture",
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
          failureEvidence,
        },
      ],
    };
    listListeningJobs.mockResolvedValueOnce(failedPage);
    await expect(list({} as never, request)).resolves.toEqual(failedPage);
    await registered.get("agents:cancel")!({} as never, {
      instanceId: agentId,
      sessionId: "session",
    });
    expect(cancelActiveAgent).toHaveBeenCalledWith(agentId, {
      sessionId: "session",
    });
    listListeningJobs.mockRejectedValueOnce(
      new Error("Synthetic inventory failure"),
    );
    await expect(list({} as never, request)).rejects.toThrow(
      "inventory failure",
    );
    unregister();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith("listening:list");
  });

  it("guards typed context reads, denies renderer SQL and removes owned handlers", async () => {
    const registered = new Map<
      string,
      (event: never, payload: unknown) => Promise<unknown>
    >();
    const ipcMain = {
      handle: (
        channel: string,
        handler: (event: never, payload: unknown) => Promise<unknown>,
      ) => {
        registered.set(channel, handler);
      },
      removeHandler: vi.fn(),
    };
    const list = vi.fn<DesktopEntityContextApi["list"]>(async () => ({
      action: "list",
      entries: [],
    }));
    const get = vi.fn<DesktopEntityContextApi["get"]>();
    let trusted = false;
    const unregister = registerIpc(
      ipcMain,
      {} as DesktopService,
      {} as DiagnosticsActions,
      () => trusted,
      undefined,
      undefined,
      { list, get, getMetricCapture: vi.fn(), listMetricChunks: vi.fn() },
    );
    const read = registered.get("entity-context:list");
    if (read === undefined)
      throw new Error("Context handler was not registered");
    await expect(read({} as never, { sessionId: "session" })).rejects.toThrow(
      "Untrusted",
    );
    expect(list).not.toHaveBeenCalled();
    trusted = true;
    await expect(
      read({} as never, { sessionId: "session", sql: "SELECT *" }),
    ).rejects.toThrow();
    expect(list).not.toHaveBeenCalled();
    await expect(read({} as never, { sessionId: "session" })).resolves.toEqual({
      action: "list",
      entries: [],
    });
    expect(list).toHaveBeenCalledWith({
      sessionId: "session",
      includeHistorical: false,
      limit: 20,
    });
    unregister();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith("entity-context:list");
    expect(ipcMain.removeHandler).toHaveBeenCalledWith("entity-context:get");
  });

  it("routes scoped agent definition saves and creates through the profile manager", async () => {
    const saveAgentDefinition = vi.fn().mockResolvedValue({
      catalog: { definitions: [], skills: [], diagnostics: [] },
      profileSnapshot: {
        revision: "a".repeat(64),
        activeProfile: "default",
        selectedProfile: "default",
        profiles: [],
        artifacts: [],
      },
    });
    const handlers = createIpcHandlers(
      {} as DesktopService,
      {} as DiagnosticsActions,
      {
        saveAgentDefinition,
        createAgentDefinition: saveAgentDefinition,
      } as unknown as ProfileManagerActions,
    );
    const request = {
      definition: {
        version: 2 as const,
        name: "default",
        label: "Default",
        description: "General agent.",
        systemPrompt: "Help with Ableton.",
        tools: ["*"],
        editScope: ["session"] as "session"[],
        skills: [],
        model: null,
        reasoningEffort: null,
        autoApprove: false,
        delegatable: false,
        hideResultFromParent: false,
      },
      expectedRevision: "a".repeat(64),
      expectedFingerprint: "b".repeat(64),
    };

    await handlers["agents:save-definition"](request);
    expect(saveAgentDefinition).toHaveBeenCalledWith(request);

    const createRequest = {
      definition: { ...request.definition, name: "drum-coach" },
      expectedRevision: request.expectedRevision,
    };
    await handlers["agents:create-definition"](createRequest);
    expect(saveAgentDefinition).toHaveBeenLastCalledWith(createRequest);
  });

  it("routes skill document operations through the profile manager", async () => {
    const readSkill = vi.fn();
    const createSkill = vi.fn();
    const saveSkill = vi.fn();
    const handlers = createIpcHandlers(
      {} as DesktopService,
      {} as DiagnosticsActions,
      {
        readSkill,
        createSkill,
        saveSkill,
      } as unknown as ProfileManagerActions,
    );
    const revision = "a".repeat(64);
    const fingerprint = "b".repeat(64);

    await handlers["skills:read"]({ name: "mix-review" });
    await handlers["skills:create"]({
      name: "session-groove",
      description: "Shape a groove.",
      body: "# Groove",
      expectedRevision: revision,
    });
    await handlers["skills:save"]({
      name: "mix-review",
      body: "# Updated",
      expectedRevision: revision,
      expectedFingerprint: fingerprint,
    });

    expect(readSkill).toHaveBeenCalledWith({ name: "mix-review" });
    expect(createSkill).toHaveBeenCalledWith({
      name: "session-groove",
      description: "Shape a groove.",
      body: "# Groove",
      expectedRevision: revision,
    });
    expect(saveSkill).toHaveBeenCalledWith({
      name: "mix-review",
      body: "# Updated",
      expectedRevision: revision,
      expectedFingerprint: fingerprint,
    });
  });

  it("routes profile and artifact operations through the profile manager", async () => {
    const revision = "a".repeat(64);
    const snapshot = {
      revision,
      activeProfile: "default",
      selectedProfile: "default",
      profiles: [],
      artifacts: [],
    };
    const getProfile = vi.fn().mockResolvedValue(snapshot);
    const getStatus = vi.fn().mockResolvedValue({
      revision,
      activeProfile: "default",
      profiles: [],
    });
    const createProfile = vi.fn().mockResolvedValue(snapshot);
    const switchProfile = vi.fn().mockResolvedValue(undefined);
    const copyArtifact = vi.fn().mockResolvedValue({
      status: "completed",
      snapshot,
    });
    const profiles = {
      get: getProfile,
      status: getStatus,
      create: createProfile,
      switch: switchProfile,
      copyArtifact,
    } as unknown as ProfileManagerActions;
    const handlers = createIpcHandlers(
      {} as DesktopService,
      {} as DiagnosticsActions,
      profiles,
    );

    await handlers["profiles:get"]({ selectedProfile: "default" });
    await handlers["profiles:status"]({});
    await handlers["profiles:create"]({
      name: "ambient",
      expectedRevision: revision,
    });
    await handlers["profiles:switch"]({
      name: "ambient",
      expectedRevision: revision,
      closeActiveSession: true,
    });
    await handlers["profiles:copy-artifact"]({
      kind: "agent",
      name: "mix",
      source: { scope: "system" },
      destination: { scope: "profile", profile: "default" },
      expectedRevision: revision,
    });

    expect(getProfile).toHaveBeenCalledWith("default");
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(createProfile).toHaveBeenCalledWith({
      name: "ambient",
      expectedRevision: revision,
    });
    expect(switchProfile).toHaveBeenCalledWith({
      name: "ambient",
      expectedRevision: revision,
      closeActiveSession: true,
    });
    expect(copyArtifact).toHaveBeenCalledWith(
      expect.objectContaining({ name: "mix" }),
    );
  });

  it("routes managed-agent operations to the requested instance", async () => {
    const sendToActiveAgent = vi
      .fn()
      .mockResolvedValue({ accepted: true, messageId: "message-1" });
    const invokeActiveAgentSkill = vi
      .fn()
      .mockResolvedValue({ accepted: true, messageId: "message-2" });
    const setActiveAgentMode = vi.fn().mockResolvedValue({ id: "updated" });
    const resolveActiveAgentPlan = vi.fn().mockResolvedValue(true);
    const readActiveAgentPlan = vi.fn().mockResolvedValue({
      exists: false,
      productionSessionId: "production-session",
    });
    const writeActiveAgentPlan = vi.fn().mockResolvedValue({
      exists: true,
      productionSessionId: "production-session",
      content: "# Plan",
      revision: "b".repeat(64),
      updatedAt: "2026-01-01T00:00:00.000Z",
      bytes: 6,
    });
    const resolveActiveAgentElicitation = vi.fn().mockResolvedValue(true);
    const resolveActiveAgentArtifactReview = vi
      .fn()
      .mockResolvedValue({ outcome: "changes_requested" });
    const cancelActiveAgent = vi.fn().mockResolvedValue({ cancelled: true });
    const handlers = createIpcHandlers(
      {
        sendToActiveAgent,
        invokeActiveAgentSkill,
        setActiveAgentMode,
        resolveActiveAgentPlan,
        readActiveAgentPlan,
        writeActiveAgentPlan,
        resolveActiveAgentElicitation,
        resolveActiveAgentArtifactReview,
        cancelActiveAgent,
      } as unknown as DesktopService,
      {} as DiagnosticsActions,
    );
    const instanceId = "00000000-0000-4000-8000-000000000001";

    const context = [{ id: "track:1", kind: "track" as const, label: "Drums" }];
    await handlers["agents:send"]({
      instanceId,
      message: "hello",
      context,
      deliveryMode: "enqueue",
    });
    await handlers["agents:invoke-skill"]({
      instanceId,
      skillName: "analyze",
      request: "the drums",
      context,
      agentMode: "plan",
    });
    await handlers["agents:set-mode"]({ instanceId, mode: "plan" });
    await expect(
      handlers["agents:resolve-plan"]({
        instanceId,
        requestId: "plan-request",
        approved: false,
        planRevision: "a".repeat(64),
        feedback: "Use fewer tracks",
      }),
    ).resolves.toEqual({ resolved: true });
    await expect(
      handlers["agents:resolve-artifact-review"]({
        instanceId,
        requestId: "review-1",
        revision: 1,
        decision: "request_changes",
        feedback: "Shorter",
      }),
    ).resolves.toEqual({ outcome: "changes_requested" });
    await handlers["agents:read-plan"]({ instanceId });
    await handlers["agents:write-plan"]({
      instanceId,
      content: "# Revised plan",
      expectedRevision: "a".repeat(64),
    });
    await expect(
      handlers["agents:resolve-elicitation"]({
        instanceId,
        requestId: "question-1",
        action: "accept",
        content: { style: "compact", stems: 4 },
      }),
    ).resolves.toEqual({ resolved: true });

    await handlers["agents:cancel"]({ instanceId });

    expect(sendToActiveAgent).toHaveBeenCalledWith(
      instanceId,
      "hello",
      context,
      "interactive",
      undefined,
      "enqueue",
    );
    expect(invokeActiveAgentSkill).toHaveBeenCalledWith(
      instanceId,
      "analyze",
      "the drums",
      context,
      "plan",
    );
    expect(setActiveAgentMode).toHaveBeenCalledWith(instanceId, "plan");
    expect(resolveActiveAgentPlan).toHaveBeenCalledWith(instanceId, {
      requestId: "plan-request",
      approved: false,
      planRevision: "a".repeat(64),
      feedback: "Use fewer tracks",
    });
    expect(resolveActiveAgentArtifactReview).toHaveBeenCalledWith(instanceId, {
      requestId: "review-1",
      revision: 1,
      decision: "request_changes",
      feedback: "Shorter",
    });
    expect(readActiveAgentPlan).toHaveBeenCalledWith(instanceId);
    expect(writeActiveAgentPlan).toHaveBeenCalledWith(instanceId, {
      content: "# Revised plan",
      expectedRevision: "a".repeat(64),
    });
    expect(resolveActiveAgentElicitation).toHaveBeenCalledWith(instanceId, {
      requestId: "question-1",
      action: "accept",
      content: { style: "compact", stems: 4 },
    });
    expect(cancelActiveAgent).toHaveBeenCalledWith(instanceId);
  });

  it("routes atomic auto-approval updates to an instance or all", async () => {
    const setAutoApproval = vi.fn().mockResolvedValue({});
    const handlers = createIpcHandlers(
      { setAutoApproval } as unknown as DesktopService,
      {} as DiagnosticsActions,
    );
    const instanceId = "00000000-0000-4000-8000-000000000001";

    await handlers["agents:set-auto-approval"]({
      target: instanceId,
      enabled: true,
    });

    await handlers["agents:set-auto-approval"]({
      target: "all",
      enabled: false,
    });

    expect(setAutoApproval.mock.calls).toEqual([
      [instanceId, true],
      ["all", false],
    ]);
  });

  it("routes model discovery and per-agent conversation replacement", async () => {
    const listAgentModels = vi.fn().mockResolvedValue([]);
    const getCopilotAuthStatus = vi.fn().mockResolvedValue({
      state: "authenticated",
      authType: "gh-cli",
    });
    const refreshCopilotAuthentication = vi.fn().mockResolvedValue({
      state: "authenticated",
      authType: "gh-cli",
    });
    const setActiveAgentConversationSettings = vi.fn().mockResolvedValue({});
    const handlers = createIpcHandlers(
      {
        listAgentModels,
        getCopilotAuthStatus,
        refreshCopilotAuthentication,
        setActiveAgentConversationSettings,
      } as unknown as DesktopService,
      {} as DiagnosticsActions,
    );
    const instanceId = "00000000-0000-4000-8000-000000000001";
    const settings = { model: "model-a", reasoningEffort: "high" } as const;

    await handlers["agents:models"]({});
    await handlers["agents:auth-status"]({});
    await handlers["agents:auth-refresh"]({});
    await handlers["agents:set-conversation-settings"]({
      instanceId,
      settings,
    });
    await handlers["agents:set-conversation-settings"]({
      instanceId,
      settings: {},
    });

    expect(listAgentModels).toHaveBeenCalledOnce();
    expect(getCopilotAuthStatus).toHaveBeenCalledOnce();
    expect(refreshCopilotAuthentication).toHaveBeenCalledOnce();
    expect(setActiveAgentConversationSettings.mock.calls).toEqual([
      [instanceId, settings],
      [instanceId, {}],
    ]);
  });

  it("routes output edits to the explicit agent instance", async () => {
    const assignment = {
      assignmentId: "agent-instance.assignment",
      producerId: "producer-1",
      enabled: true,
      deliveryMode: "next-prompt" as const,
      usageInstruction: "Observe.",
      processingPolicyIds: ["latest-window"],
    };
    const assignOutput = vi.fn().mockResolvedValue(assignment);
    const setOutputProcessingPolicies = vi.fn().mockResolvedValue(assignment);
    const handlers = createIpcHandlers(
      {
        assignOutput,
        setOutputProcessingPolicies,
      } as unknown as DesktopService,
      {} as DiagnosticsActions,
    );
    const agentInstanceId = "00000000-0000-4000-8000-000000000001";

    await handlers["outputs:assign"]({
      agentInstanceId,
      producerId: "producer-1",
    });

    await handlers["outputs:set-processing-policies"]({
      agentInstanceId,
      producerId: "producer-1",
      processingPolicyIds: ["latest-window", "deduplicate"],
    });

    expect(assignOutput).toHaveBeenCalledWith(agentInstanceId, "producer-1");
    expect(setOutputProcessingPolicies).toHaveBeenCalledWith(
      agentInstanceId,
      "producer-1",
      ["latest-window", "deduplicate"],
    );
  });

  it("routes Live event listeners to the explicit active agent", async () => {
    const listener = {
      agentInstanceId: "00000000-0000-4000-8000-000000000001",
      agentLabel: "First",
      listener: {
        id: "event-listener.00000000-0000-4000-8000-000000000002",
        eventId: "live-event.00000000-0000-4000-8000-000000000003",
        enabled: true,
        responseMode: "automatic" as const,
      },
    };
    const assignLiveEventListener = vi.fn().mockResolvedValue(listener);
    const updateLiveEventListener = vi.fn().mockResolvedValue(listener);
    const handlers = createIpcHandlers(
      {
        assignLiveEventListener,
        updateLiveEventListener,
      } as unknown as DesktopService,
      {} as DiagnosticsActions,
    );

    await handlers["events:assign-listener"]({
      agentInstanceId: listener.agentInstanceId,
      eventId: listener.listener.eventId,
      enabled: true,
      responseMode: "automatic",
    });
    await handlers["events:update-listener"]({
      agentInstanceId: listener.agentInstanceId,
      eventId: listener.listener.eventId,
      messagePrefix: "React",
    });

    expect(assignLiveEventListener).toHaveBeenCalledWith(
      listener.agentInstanceId,
      listener.listener.eventId,
      { enabled: true, responseMode: "automatic" },
    );
    expect(updateLiveEventListener).toHaveBeenCalledWith(
      listener.agentInstanceId,
      listener.listener.eventId,
      { messagePrefix: "React" },
    );
  });

  it("rejects malformed Live event payloads before invoking the service", async () => {
    const registered = new Map<
      string,
      (event: never, payload: unknown) => Promise<unknown>
    >();
    const ipcMain = {
      handle: (
        channel: string,
        handler: (event: never, payload: unknown) => Promise<unknown>,
      ) => registered.set(channel, handler),
      removeHandler: vi.fn(),
    };
    const assignLiveEventListener = vi.fn();
    registerIpc(
      ipcMain,
      { assignLiveEventListener } as unknown as DesktopService,
      {} as DiagnosticsActions,
      () => true,
    );

    await expect(
      registered.get("events:assign-listener")?.({} as never, {
        agentInstanceId: "selected-agent",
        eventId: "not-an-event",
        enabled: "yes",
        responseMode: "immediate",
        extra: true,
      }),
    ).rejects.toThrow();
    expect(assignLiveEventListener).not.toHaveBeenCalled();
  });

  it("guards diagnostics filesystem actions with the trusted sender check", async () => {
    const registered = new Map<
      string,
      (event: never, payload: unknown) => Promise<unknown>
    >();
    const ipcMain = {
      handle: vi.fn(
        (
          channel: string,
          handler: (event: never, payload: unknown) => Promise<unknown>,
        ) => {
          registered.set(channel, handler);
        },
      ),
      removeHandler: vi.fn(),
    };
    const revealLog = vi.fn().mockResolvedValue(undefined);
    const diagnostics = {
      getReport: vi.fn(),
      revealLog,
      exportSupportBundle: vi.fn(),
      copySummary: vi.fn(),
    } as unknown as DiagnosticsActions;
    let trusted = false;

    registerIpc(ipcMain, {} as DesktopService, diagnostics, () => trusted);
    const handler = registered.get("diagnostics:reveal-log");
    expect(handler).toBeDefined();

    await expect(handler?.({} as never, {})).rejects.toThrow(
      "Untrusted IPC sender",
    );
    expect(revealLog).not.toHaveBeenCalled();

    trusted = true;
    await expect(handler?.({} as never, {})).resolves.toEqual({
      revealed: true,
    });
    expect(revealLog).toHaveBeenCalledTimes(1);
  });

  it("routes bounded history queries and destructive controls", async () => {
    const readAgentHistory = vi
      .fn()
      .mockResolvedValue({ version: 1, items: [] });
    const searchEventHistory = vi
      .fn()
      .mockResolvedValue({ version: 2, items: [] });
    const getEventTrace = vi.fn().mockResolvedValue({
      version: 2,
      items: [],
      nextCursor: "trace-next",
    });
    const deleteEventTrace = vi.fn().mockResolvedValue(3);
    const clearEventHistory = vi.fn().mockResolvedValue({
      deletedEvents: 4,
      deletedConfigurationSnapshots: 2,
    });
    const handlers = createIpcHandlers(
      {
        searchEventHistory,
        readAgentHistory,
        getEventTrace,
        deleteEventTrace,
        clearEventHistory,
      } as unknown as DesktopService,
      {} as DiagnosticsActions,
    );
    const traceId = "00000000-0000-4000-8000-000000000010";
    const agentQuery = {
      appSessionId: "app",
      agentSessionId: "sdk",
      turnId: "turn",
      activeAgentId: "default",
      limit: 100,
      order: "asc" as const,
    };
    await handlers["event-history:agent"](agentQuery);
    expect(readAgentHistory).toHaveBeenCalledExactlyOnceWith(agentQuery);
    readAgentHistory.mockRejectedValueOnce(new Error("journal unavailable"));
    await expect(handlers["event-history:agent"](agentQuery)).rejects.toThrow(
      "journal unavailable",
    );

    await handlers["event-history:search"]({
      sources: ["runtime"],
      limit: 25,
      order: "desc",
    });
    await expect(
      handlers["event-history:delete-trace"]({ traceId }),
    ).resolves.toEqual({ deletedEvents: 3 });
    await handlers["event-history:trace"]({
      traceId,
      cursor: "cursor",
      limit: 25,
      order: "asc",
    });
    await handlers["event-history:clear"]({});

    expect(searchEventHistory).toHaveBeenCalledWith({
      sources: ["runtime"],
      limit: 25,
      order: "desc",
    });
    expect(deleteEventTrace).toHaveBeenCalledWith(traceId);
    expect(getEventTrace).toHaveBeenCalledWith(traceId, {
      cursor: "cursor",
      limit: 25,
      order: "asc",
    });
    expect(clearEventHistory).toHaveBeenCalledOnce();
  });
});
