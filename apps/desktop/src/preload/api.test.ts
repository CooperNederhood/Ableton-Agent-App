import { describe, expect, it, vi } from "vitest";

import { createDesktopApi, type PreloadTransport } from "./api.js";
import { listeningFailureFixture } from "../renderer/test-fixtures/listening-failure.js";
import type { DesktopListeningPage } from "../listening-contracts.js";
import {
  recordingInspectionFixture,
  sessionListeningPreflightFixture,
  sessionListeningMidiPreflightFixture,
  sessionListeningSourceFixture,
} from "../renderer/test-fixtures/session-listening-source.js";

describe("preload API", () => {
  it("routes a revision-scoped deletion and rejects unversioned writes", async () => {
    const result = { agents: [], availableEvents: [] };
    const transport = transportFor({ "events:decision": result });
    const api = createDesktopApi(transport);
    const agentInstanceId = "00000000-0000-4000-8000-000000000001";
    const operation = {
      action: "delete-decision-agent" as const,
      agentId: "00000000-0000-4000-8000-000000000002",
      expectedVersion: 2,
    };
    await expect(
      api.events.decision(agentInstanceId, operation),
    ).resolves.toEqual(result);
    expect(transport.invoke).toHaveBeenCalledWith("events:decision", {
      agentInstanceId,
      operation,
    });
    await expect(
      api.events.decision(agentInstanceId, {
        ...operation,
        expectedVersion: 0,
      }),
    ).rejects.toThrow();
    expect(transport.invoke).toHaveBeenCalledTimes(1);
  });

  it("reads bounded typed agent History without SQL/path input and rejects malformed results", async () => {
    const responses: Record<string, unknown> = {
      "event-history:agent": {
        version: 1,
        items: [],
        page: {
          limit: 100,
          returnedItems: 0,
          totalItems: 0,
          hasMore: false,
          order: "asc",
        },
      },
    };
    const transport = transportFor(responses);
    const api = createDesktopApi(transport);
    const query = {
      appSessionId: "app",
      agentSessionId: "sdk",
      activeAgentId: "default",
      turnId: "turn",
      limit: 100,
      order: "asc" as const,
    };
    await expect(api.eventHistory.agent(query)).resolves.toEqual(
      responses["event-history:agent"],
    );
    expect(transport.invoke).toHaveBeenLastCalledWith(
      "event-history:agent",
      query,
    );
    expect(() => api.eventHistory.agent({ ...query, limit: 10000 })).toThrow();
    expect(() =>
      api.eventHistory.agent({
        ...query,
        ...{ sql: "SELECT *", path: "/private" },
      }),
    ).toThrow();
    responses["event-history:agent"] = {
      items: [{ kind: "tool_result", result: "untyped" }],
    };
    await expect(api.eventHistory.agent(query)).rejects.toThrow();
    vi.mocked(transport.invoke).mockRejectedValueOnce(
      new Error("journal unavailable"),
    );
    await expect(api.eventHistory.agent(query)).rejects.toThrow(
      "journal unavailable",
    );
  });
  it("preserves complete MIDI content without fabricated audio metadata", async () => {
    const { params, result } = sessionListeningMidiPreflightFixture();
    const responses: Record<string, unknown> = {
      "ableton:inspect-session-listening-preflight": result,
    };
    const transport = transportFor(responses);
    const api = createDesktopApi(transport);
    const observed = await api.ableton.inspectSessionListeningPreflight(params);
    expect(observed).toEqual(result);
    expect(observed).not.toHaveProperty("audio");
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
      "ableton:inspect-session-listening-preflight",
      params,
    );
    for (const patch of [
      { totalNotes: 2 },
      { offset: 1 },
      { truncated: true },
      { notes: [] },
      { clip: { ...result.midi.clip, sceneIndex: 1 } },
      { clip: { ...result.midi.clip, noteCount: 2 } },
    ]) {
      responses["ableton:inspect-session-listening-preflight"] = {
        ...result,
        midi: { ...result.midi, ...patch },
      };
      await expect(
        api.ableton.inspectSessionListeningPreflight(params),
      ).rejects.toThrow();
    }
    for (const instrumentChain of [
      undefined,
      {
        ...result.instrumentChain,
        after: { ...result.instrumentChain.after, total: 1 },
      },
      { ...result.instrumentChain, devices: [{ rawDeviceState: "untyped" }] },
    ]) {
      responses["ableton:inspect-session-listening-preflight"] = {
        ...result,
        instrumentChain,
      };
      await expect(
        api.ableton.inspectSessionListeningPreflight(params),
      ).rejects.toThrow();
    }
  });

  it("preserves independently observed loaded audio paths and rates in compound preflight", async () => {
    const { params, result } = sessionListeningPreflightFixture();
    const responses: Record<string, unknown> = {
      "ableton:inspect-session-listening-preflight": result,
    };
    const transport = transportFor(responses);
    const api = createDesktopApi(transport);
    await expect(
      api.ableton.inspectSessionListeningPreflight(params),
    ).resolves.toEqual(result);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
      "ableton:inspect-session-listening-preflight",
      params,
    );
    responses["ableton:inspect-session-listening-preflight"] = {
      ...result,
      audio: { ...result.audio, filePath: null, sampleRate: null },
    };
    await expect(
      api.ableton.inspectSessionListeningPreflight(params),
    ).resolves.toMatchObject({
      audio: { filePath: null, sampleRate: null },
    });
    responses["ableton:inspect-session-listening-preflight"] = {
      ...result,
      audio: {
        ...result.audio,
        reference: "00000000-0000-4000-8000-000000000099",
      },
    };
    await expect(
      api.ableton.inspectSessionListeningPreflight(params),
    ).rejects.toThrow();
  });

  it("reads global recording independently and rejects absent recording evidence", async () => {
    const result = recordingInspectionFixture();
    const source = sessionListeningSourceFixture();
    const responses: Record<string, unknown> = {
      "ableton:inspect-recording": result,
      "ableton:inspect-session-listening-source": source.result,
    };
    const transport = transportFor(responses);
    const api = createDesktopApi(transport);
    expect(
      (await api.ableton.inspectSessionListeningSource(source.params)).after
        .targetRecording,
    ).toBe(false);
    await expect(api.ableton.inspectRecording()).resolves.toEqual(result);
    expect(transport.invoke).toHaveBeenCalledWith(
      "ableton:inspect-recording",
      {},
    );
    expect(result.state.arrangementRecord).toBe(true);
    expect(result.state.sessionRecord).toBe(true);
    responses["ableton:inspect-recording"] = {
      action: "inspect",
      state: { targetRecording: false },
    };
    await expect(api.ableton.inspectRecording()).rejects.toThrow();
  });

  it("exposes only the typed read-only Session source inspection and rejects malformed wire payloads", async () => {
    const { params, result } = sessionListeningSourceFixture();
    const responses: Record<string, unknown> = {
      "ableton:inspect-session-listening-source": result,
    };
    const transport = transportFor(responses);
    const api = createDesktopApi(transport);
    await expect(
      api.ableton.inspectSessionListeningSource(params),
    ).resolves.toEqual(result);
    expect(transport.invoke).toHaveBeenCalledExactlyOnceWith(
      "ableton:inspect-session-listening-source",
      params,
    );
    await expect(
      api.ableton.inspectSessionListeningSource({
        ...params,
        queryId: "invalid",
      }),
    ).rejects.toThrow();
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    responses["ableton:inspect-session-listening-source"] = {
      ...result,
      settings: { ...result.settings, globalQuantization: 99 },
    };
    await expect(
      api.ableton.inspectSessionListeningSource(params),
    ).rejects.toThrow();
  });

  it("preserves shared failure evidence in typed inventory/events and filters foreign or raw diagnostic payloads", async () => {
    const agentId = "00000000-0000-4000-8000-000000000001";
    const page: DesktopListeningPage = {
      sessionId: "session",
      revision: 1,
      jobs: [
        {
          passId: "preload-pass",
          sessionId: "session",
          liveSetId: "set",
          agentId,
          trace: {
            traceId: agentId,
            correlationId: "preload-fixture",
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
          failureEvidence: listeningFailureFixture(agentId, "preload-pass"),
        },
      ],
    };
    const listeners: Array<(event: never, value: unknown) => void> = [];
    const responses: Record<string, unknown> = { "listening:list": page };
    const transport = transportFor(responses, listeners);
    const api = createDesktopApi(transport);
    await expect(
      api.listening.list({ sessionId: "session", agentId }),
    ).resolves.toEqual(page);
    const handler = vi.fn();
    const unsubscribe = api.events.subscribe(handler);
    listeners[0]?.({} as never, { type: "listening.changed", page });
    expect(handler).toHaveBeenCalledExactlyOnceWith({
      type: "listening.changed",
      page,
    });
    for (const invalid of [
      { ...page.jobs[0]!.failureEvidence, rawNativeJson: "{}" },
      {
        ...page.jobs[0]!.failureEvidence,
        reference: { traceId: agentId, passId: "foreign" },
      },
    ]) {
      const invalidPage = {
        ...page,
        jobs: [{ ...page.jobs[0], failureEvidence: invalid }],
      };
      responses["listening:list"] = invalidPage;
      await expect(
        api.listening.list({ sessionId: "session", agentId }),
      ).rejects.toThrow();
      listeners[0]?.({} as never, {
        type: "listening.changed",
        page: invalidPage,
      });
    }
    expect(handler).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(transport.removeListener).toHaveBeenCalledWith(
      "app:event",
      expect.any(Function),
    );
  });
  it("exposes only bounded listening reads and routes owned cancellation through the existing agent domain", async () => {
    const instanceId = "00000000-0000-4000-8000-000000000001";
    const transport = transportFor({
      "listening:list": { sessionId: "session", revision: 0, jobs: [] },
      "agents:cancel": { cancelled: true },
    });
    const api = createDesktopApi(transport);
    await expect(
      api.listening.list({ sessionId: "session", agentId: instanceId }),
    ).resolves.toEqual({
      sessionId: "session",
      revision: 0,
      jobs: [],
    });
    expect(Object.keys(api.listening)).toEqual(["list"]);
    expect(vi.mocked(transport.invoke).mock.calls[0]?.[1]).toMatchObject({
      sessionId: "session",
      agentId: instanceId,
      limit: 100,
    });
    expect(vi.mocked(transport.invoke).mock.calls[0]?.[1]).toHaveProperty(
      "trace.traceId",
    );
    await api.agents.cancel(instanceId, { sessionId: "session" });
    expect(vi.mocked(transport.invoke).mock.calls[1]).toEqual([
      "agents:cancel",
      expect.objectContaining({
        instanceId,
        sessionId: "session",
      }),
    ]);
    expect(vi.mocked(transport.invoke).mock.calls[1]?.[1]).toHaveProperty(
      "trace.traceId",
    );
    await expect(
      api.listening.list({
        sessionId: "session",
        agentId: instanceId,
        limit: 101,
      }),
    ).rejects.toThrow();
    await expect(
      api.listening.list({
        sessionId: "session",
        agentId: instanceId,
        sql: "SELECT *",
      } as never),
    ).rejects.toThrow();
    expect(vi.mocked(transport.invoke)).toHaveBeenCalledTimes(2);
    const malformed = createDesktopApi(
      transportFor({
        "listening:list": {
          sessionId: "session",
          revision: 0,
          jobs: [],
          path: "/private",
        },
      }),
    );
    await expect(
      malformed.listening.list({ sessionId: "session", agentId: instanceId }),
    ).rejects.toThrow();
  });

  it("exposes named domains without a generic invoke or Node primitive", () => {
    const api = createDesktopApi(transportFor({}));
    expect(Object.keys(api)).toEqual([
      "listening",
      "entityContext",
      "lifecycle",
      "agent",
      "agents",
      "skills",
      "profiles",
      "ableton",
      "approvals",
      "diagnostics",
      "preferences",
      "project",
      "liveSet",
      "plan",
      "operations",
      "outputs",
      "events",
      "monitors",
      "eventHistory",
    ]);
    expect("invoke" in api).toBe(false);
    expect("require" in api).toBe(false);
  });

  it("exposes bounded read-only context queries and preserves UI trace identifiers", async () => {
    const transport = transportFor({
      "entity-context:list": { action: "list", entries: [] },
    });
    const api = createDesktopApi(transport);
    const request = {
      sessionId: "session",
      includeHistorical: false,
      limit: 20,
    };
    await expect(api.entityContext.list(request)).resolves.toEqual({
      action: "list",
      entries: [],
    });
    const calls = vi.mocked(transport.invoke).mock.calls;
    expect(calls[0]?.[0]).toBe("entity-context:list");
    expect(calls[0]?.[1]).toMatchObject(request);
    const suppliedTrace = {
      traceId: "00000000-0000-4000-8000-000000000001",
      correlationId: "00000000-0000-4000-8000-000000000002",
      causationId: "00000000-0000-4000-8000-000000000003",
    };
    await api.entityContext.list({ ...request, trace: suppliedTrace });
    expect(vi.mocked(transport.invoke).mock.calls[1]?.[1]).toMatchObject({
      trace: suppliedTrace,
    });
    const invalid = { ...request, sql: "SELECT * FROM entries" };
    await expect(api.entityContext.list(invalid)).rejects.toThrow();
    expect(vi.mocked(transport.invoke)).toHaveBeenCalledTimes(2);
    expect(Object.keys(api.entityContext).sort()).toEqual([
      "get",
      "getMetricCapture",
      "list",
      "listMetricChunks",
    ]);
  });
  it("applies context query defaults before crossing the preload/main boundary", async () => {
    const transport = transportFor({
      "entity-context:list": { action: "list", entries: [] },
    });
    const api = createDesktopApi(transport);
    await api.entityContext.list({ sessionId: "session" });
    expect(vi.mocked(transport.invoke).mock.calls[0]?.[1]).toMatchObject({
      sessionId: "session",
      includeHistorical: false,
      limit: 20,
    });
  });
  it("validates responses and filters malformed events", async () => {
    const listeners: Array<(event: never, value: unknown) => void> = [];
    const transport = transportFor(
      {
        "ableton:status": {
          state: "connected",
          liveVersion: "12",
          remoteScriptVersion: "1",
          liveSetId: "p",
          liveSetName: "Test Set",
          saved: true,
        },
      },
      listeners,
    );
    const api = createDesktopApi(transport);
    await expect(api.ableton.getStatus()).resolves.toMatchObject({
      state: "connected",
    });
    const handler = vi.fn();
    api.events.subscribe(handler);
    listeners[0]?.({} as never, { type: "node.execute", command: "bad" });
    listeners[0]?.({} as never, {
      type: "diagnostic",
      level: "info",
      message: "ok",
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed main-process responses", async () => {
    const api = createDesktopApi(
      transportFor({ "ableton:status": { state: "connected" } }),
    );
    await expect(api.ableton.getStatus()).rejects.toThrow();
  });

  it("closes the active production session through typed IPC", async () => {
    const transport = transportFor({
      "agent:close-session": { closed: true },
    });
    const api = createDesktopApi(transport);

    await api.agent.closeSession();

    expect(vi.mocked(transport).invoke).toHaveBeenCalledWith(
      "agent:close-session",
      {},
    );
  });

  it("saves a complete agent definition with optimistic concurrency", async () => {
    const revision = "a".repeat(64);
    const fingerprint = "b".repeat(64);
    const definition = {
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
    };
    const profileSnapshot = {
      revision,
      activeProfile: "default",
      selectedProfile: "default",
      profiles: [],
      artifacts: [],
    };
    const transport = transportFor({
      "agents:save-definition": {
        catalog: { revision, definitions: [], skills: [], diagnostics: [] },
        profileSnapshot,
      },
      "agents:create-definition": {
        catalog: { revision, definitions: [], skills: [], diagnostics: [] },
        profileSnapshot,
      },
    });
    const api = createDesktopApi(transport);

    await api.agents.saveDefinition(definition, revision, fingerprint);

    expect(vi.mocked(transport).invoke).toHaveBeenCalledWith(
      "agents:save-definition",
      {
        definition,
        expectedRevision: revision,
        expectedFingerprint: fingerprint,
      },
    );

    await api.agents.createDefinition(definition, revision);
    expect(vi.mocked(transport).invoke).toHaveBeenLastCalledWith(
      "agents:create-definition",
      { definition, expectedRevision: revision },
    );
  });

  it("exposes typed skill document operations", async () => {
    const revision = "a".repeat(64);
    const fingerprint = "b".repeat(64);
    const document = {
      name: "mix-review",
      description: "Review the mix.",
      body: "# Mix review",
      origin: "session" as const,
      fingerprint,
    };
    const profileSnapshot = {
      revision,
      activeProfile: "default",
      selectedProfile: "default",
      profiles: [],
      artifacts: [],
    };
    const result = {
      document,
      catalog: { revision, definitions: [], skills: [], diagnostics: [] },
      profileSnapshot,
    };
    const transport = transportFor({
      "skills:read": document,
      "skills:create": result,
      "skills:save": result,
    });
    const api = createDesktopApi(transport);

    await api.skills.read("mix-review");
    await api.skills.create(
      "session-groove",
      "Shape a groove.",
      "# Groove",
      revision,
    );
    await api.skills.save("mix-review", "# Updated", revision, fingerprint);

    expect(vi.mocked(transport).invoke).toHaveBeenCalledWith("skills:read", {
      name: "mix-review",
    });
    expect(vi.mocked(transport).invoke).toHaveBeenCalledWith("skills:create", {
      name: "session-groove",
      description: "Shape a groove.",
      body: "# Groove",
      expectedRevision: revision,
    });
    expect(vi.mocked(transport).invoke).toHaveBeenCalledWith("skills:save", {
      name: "mix-review",
      body: "# Updated",
      expectedRevision: revision,
      expectedFingerprint: fingerprint,
    });
  });

  it("exposes typed profile and artifact operations", async () => {
    const revision = "a".repeat(64);
    const snapshot = {
      revision,
      activeProfile: "default",
      selectedProfile: "ambient",
      profiles: [
        {
          name: "default",
          active: true,
          reserved: false,
          sessionCount: 1,
          liveProjects: [],
          unassignedLiveSets: [],
          sessions: [
            {
              id: "session-1",
              title: "Untitled",
              active: true,
              liveSetId: "set-1",
              liveSetName: "Untitled",
              createdAt: "2026-09-20T12:00:00.000Z",
            },
          ],
        },
        {
          name: "ambient",
          active: false,
          reserved: false,
          sessionCount: 0,
          liveProjects: [],
          unassignedLiveSets: [],
          sessions: [],
        },
      ],
      artifacts: [],
    };
    const transport = transportFor({
      "profiles:get": snapshot,
      "profiles:status": {
        revision,
        activeProfile: "default",
        activeSessionId: "session-1",
        profiles: [
          { name: "default", active: true, reserved: false },
          { name: "ambient", active: false, reserved: false },
        ],
      },
      "profiles:create": snapshot,
      "profiles:switch": { switching: true },
      "profiles:copy-artifact": {
        status: "completed",
        snapshot,
      },
    });
    const api = createDesktopApi(transport);

    await api.profiles.get("ambient");
    await api.profiles.status();
    await api.profiles.create("ambient", revision);
    await api.profiles.switch("ambient", revision, true);
    await api.profiles.copyArtifact({
      kind: "skill",
      name: "mix-review",
      source: { scope: "bundled" },
      destination: { scope: "profile", profile: "ambient" },
      expectedRevision: revision,
    });

    expect(vi.mocked(transport).invoke.mock.calls).toEqual([
      ["profiles:get", { selectedProfile: "ambient" }],
      ["profiles:status", {}],
      ["profiles:create", { name: "ambient", expectedRevision: revision }],
      [
        "profiles:switch",
        {
          name: "ambient",
          expectedRevision: revision,
          closeActiveSession: true,
        },
      ],
      [
        "profiles:copy-artifact",
        {
          kind: "skill",
          name: "mix-review",
          source: { scope: "bundled" },
          destination: { scope: "profile", profile: "ambient" },
          expectedRevision: revision,
        },
      ],
    ]);
  });

  it("validates output routing requests and responses", async () => {
    const assignment = {
      assignmentId: "assignment-1",
      producerId: "producer-1",
      enabled: true,
      deliveryMode: "next-prompt",
      usageInstruction: "Use safely.",
      processingPolicyIds: ["latest-window"],
    };
    const transport = transportFor({
      "outputs:assign": assignment,
      "outputs:set-processing-policies": assignment,
    });

    const api = createDesktopApi(transport);
    const agentInstanceId = "00000000-0000-4000-8000-000000000001";
    await expect(
      api.outputs.assign(agentInstanceId, "producer-1"),
    ).resolves.toEqual(assignment);
    await expect(api.outputs.assign(agentInstanceId, "")).rejects.toThrow();
    expect(vi.mocked(transport).invoke.mock.calls).toContainEqual([
      "outputs:assign",
      { agentInstanceId, producerId: "producer-1" },
    ]);
    await api.outputs.setProcessingPolicies(agentInstanceId, "producer-1", [
      "latest-window",
      "deduplicate",
    ]);
    expect(vi.mocked(transport).invoke.mock.calls.at(-1)).toEqual([
      "outputs:set-processing-policies",
      {
        agentInstanceId,
        producerId: "producer-1",
        processingPolicyIds: ["latest-window", "deduplicate"],
      },
    ]);
  });

  it("validates Live event operations and explicit agent attribution", async () => {
    const eventId = "live-event.00000000-0000-4000-8000-000000000001";
    const agentInstanceId = "00000000-0000-4000-8000-000000000002";
    const definition = {
      id: eventId,
      projectId: "project-1",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      kind: "track.playing_clip_changed",
      classification: "discrete",
      name: "Keys clip",
      enabled: true,
      target: { track: { name: "Keys", occurrence: 0 } },
    };
    const attributedListener = {
      agentInstanceId,
      agentLabel: "Keys agent",
      listener: {
        id: "event-listener.00000000-0000-4000-8000-000000000003",
        eventId,
        enabled: true,
        responseMode: "automatic",
      },
    };
    const transport = transportFor({
      "events:list": {
        activeSessionId: "session-1",
        monitors: { available: false, status: "off", listeners: [] },
        events: [
          {
            definition,
            resolution: {
              status: "unresolved",
              reason: "not-connected",
            },
            history: [],
            listeners: [attributedListener],
          },
        ],
      },
      "events:create": definition,
      "events:assign-listener": attributedListener,
    });
    const api = createDesktopApi(transport);
    const draft = {
      kind: "track.playing_clip_changed" as const,
      classification: "discrete" as const,
      name: "Keys clip",
      enabled: true,
      target: { track: { name: "Keys", occurrence: 0 } },
    };

    await expect(api.events.list()).resolves.toMatchObject({
      activeSessionId: "session-1",
    });
    await expect(api.events.create(draft)).resolves.toEqual(definition);
    await expect(
      api.events.assignListener(agentInstanceId, eventId, {
        enabled: true,
        responseMode: "automatic",
      }),
    ).resolves.toEqual(attributedListener);
    await expect(
      api.events.assignListener("selected-agent", eventId, {
        enabled: true,
        responseMode: "automatic",
      }),
    ).rejects.toThrow();
    await expect(
      api.events.updateListener(agentInstanceId, eventId, {}),
    ).rejects.toThrow();

    expect(vi.mocked(transport).invoke.mock.calls).toContainEqual([
      "events:assign-listener",
      {
        agentInstanceId,
        eventId,
        enabled: true,
        responseMode: "automatic",
      },
    ]);
  });

  it("exposes fixed diagnostics actions without renderer-provided paths", async () => {
    const transport = transportFor({
      "diagnostics:reveal-log": { revealed: true },
      "diagnostics:export-support-bundle": { status: "cancelled" },
      "diagnostics:copy-summary": { copied: true },
    });
    const api = createDesktopApi(transport);

    await api.diagnostics.revealLog();
    await expect(api.diagnostics.exportSupportBundle()).resolves.toEqual({
      status: "cancelled",
    });
    await api.diagnostics.copySummary();

    expect(vi.mocked(transport).invoke.mock.calls).toEqual([
      ["diagnostics:reveal-log", {}],
      ["diagnostics:export-support-bundle", {}],
      ["diagnostics:copy-summary", {}],
    ]);
  });

  it("exposes typed targeted managed-agent calls", async () => {
    const instanceId = "00000000-0000-4000-8000-000000000001";
    const transport = transportFor({
      "agents:send": { accepted: true, messageId: "message-1" },
      "agents:invoke-skill": { accepted: true, messageId: "message-2" },
      "agents:set-mode": {
        id: instanceId,
        definitionName: "default",
        definitionFingerprint: "a".repeat(64),
        label: "Default",
        lifecycle: "ready",
        mode: "plan",
        autoApprove: false,
        config: {
          description: "General agent",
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
      },
      "agents:resolve-plan": { resolved: true },
      "agents:resolve-artifact-review": { outcome: "discarded" },
      "agents:cancel": { cancelled: true },
    });

    const api = createDesktopApi(transport);

    const context = [{ id: "track:1", kind: "track" as const, label: "Drums" }];
    await api.agents.send(instanceId, "hello", context);
    await api.agents.invokeSkill(
      instanceId,
      "analyze",
      "the drums",
      context,
      "plan",
    );
    await api.agents.setMode(instanceId, "plan");
    await expect(
      api.agents.resolvePlan(instanceId, {
        requestId: "plan-request",
        approved: true,
        selectedAction: "interactive",
      }),
    ).resolves.toBe(true);
    await expect(
      api.agents.resolveArtifactReview(instanceId, {
        requestId: "review-1",
        revision: 1,
        decision: "discard",
      }),
    ).resolves.toEqual({ outcome: "discarded" });
    await expect(api.agents.cancel(instanceId)).resolves.toEqual({
      cancelled: true,
    });
    await expect(api.agents.send("invalid", "hello", [])).rejects.toThrow();

    expect(vi.mocked(transport).invoke.mock.calls).toEqual([
      [
        "agents:send",
        { instanceId, message: "hello", context, agentMode: "interactive" },
      ],
      [
        "agents:invoke-skill",
        {
          instanceId,
          skillName: "analyze",
          request: "the drums",
          context,
          agentMode: "plan",
        },
      ],
      ["agents:set-mode", { instanceId, mode: "plan" }],
      [
        "agents:resolve-plan",
        {
          instanceId,
          requestId: "plan-request",
          approved: true,
          selectedAction: "interactive",
        },
      ],
      [
        "agents:resolve-artifact-review",
        { instanceId, requestId: "review-1", revision: 1, decision: "discard" },
      ],
      ["agents:cancel", { instanceId }],
    ]);
  });

  it("exposes model discovery and atomic per-agent conversation settings", async () => {
    const instanceId = "00000000-0000-4000-8000-000000000001";
    const activeAgent = {
      id: instanceId,
      definitionName: "default",
      definitionFingerprint: "a".repeat(64),
      label: "Default",
      model: "model-a",
      reasoningEffort: "high",
      autoApprove: false,
      sdkSessionId: "sdk-2",
      lifecycle: "ready",
      config: {
        description: "General agent",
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
    };
    const models = [
      {
        id: "model-a",
        displayName: "Model A",
        policyState: "enabled",
        capabilities: {
          vision: true,
          reasoningEffort: true,
          maxContextWindowTokens: 64_000,
        },
        supportedReasoningEfforts: ["low", "medium", "high"],
        defaultReasoningEffort: "medium",
      },
    ];
    const transport = transportFor({
      "agents:auth-status": {
        state: "authenticated",
        authType: "gh-cli",
      },
      "agents:auth-refresh": {
        state: "authenticated",
        authType: "gh-cli",
      },
      "agents:models": models,
      "agents:set-conversation-settings": activeAgent,
    });
    const api = createDesktopApi(transport);

    await expect(api.agents.listModels()).resolves.toEqual(models);
    await expect(api.agents.getAuthStatus()).resolves.toEqual({
      state: "authenticated",
      authType: "gh-cli",
    });
    await expect(api.agents.refreshAuthentication()).resolves.toEqual({
      state: "authenticated",
      authType: "gh-cli",
    });
    await api.agents.setConversationSettings(instanceId, {
      model: "model-a",
      reasoningEffort: "high",
    });
    await api.agents.setConversationSettings(instanceId, {});

    expect(vi.mocked(transport).invoke.mock.calls).toEqual([
      ["agents:models", {}],
      ["agents:auth-status", {}],
      ["agents:auth-refresh", {}],
      [
        "agents:set-conversation-settings",
        {
          instanceId,
          settings: { model: "model-a", reasoningEffort: "high" },
        },
      ],
      ["agents:set-conversation-settings", { instanceId, settings: {} }],
    ]);
  });

  it("exposes atomic current-session auto approval", async () => {
    const response = {
      instances: [],
      session: {
        version: 4,
        id: "production-session",
        title: "Production session",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        liveSetId: "live-set-1",
        liveSetName: "Set",
        activeAgents: [],
        productionPlan: [],
        outputAssignments: [],
        liveEvents: [],
        armedMonitors: [],
      },
    };
    const transport = transportFor({
      "agents:set-auto-approval": response,
    });
    const api = createDesktopApi(transport);

    await expect(api.agents.setAutoApproval("all", true)).resolves.toEqual(
      response,
    );
    const invoke = vi.mocked(transport.invoke);
    expect(invoke).toHaveBeenCalledWith("agents:set-auto-approval", {
      target: "all",
      enabled: true,
    });
    await expect(
      api.agents.setAutoApproval("not-an-instance", true),
    ).rejects.toThrow();
  });

  it("validates and exposes main-process-only event journal operations", async () => {
    const traceId = "00000000-0000-4000-8000-000000000010";
    const transport = transportFor({
      "event-history:search": {
        version: 2,
        items: [],
        page: {
          limit: 20,
          returnedItems: 0,
          totalItems: 0,
          hasMore: false,
          order: "desc",
        },
      },
      "event-history:trace": {
        version: 2,
        items: [],
        page: {
          limit: 20,
          returnedItems: 0,
          totalItems: 0,
          hasMore: false,
          order: "asc",
        },
        trace: {
          rootTraceId: traceId,
          totalEvents: 0,
          firstSequence: null,
          lastSequence: null,
        },
      },
      "event-history:delete-trace": { deletedEvents: 2 },
      "event-history:clear": {
        deletedEvents: 2,
        deletedConfigurationSnapshots: 1,
      },
    });
    const api = createDesktopApi(transport);

    await expect(
      api.eventHistory.search({ sources: ["desktop"], limit: 20 }),
    ).resolves.toMatchObject({ version: 2, items: [] });
    await expect(
      api.eventHistory.trace(traceId, { limit: 20 }),
    ).resolves.toMatchObject({
      trace: { rootTraceId: traceId, totalEvents: 0 },
    });
    await expect(api.eventHistory.deleteTrace(traceId)).resolves.toBe(2);
    await expect(api.eventHistory.clear()).resolves.toEqual({
      deletedEvents: 2,
      deletedConfigurationSnapshots: 1,
    });
    await expect(api.eventHistory.deleteTrace("invalid")).rejects.toThrow();

    expect(vi.mocked(transport).invoke.mock.calls).toContainEqual([
      "event-history:search",
      { sources: ["desktop"], limit: 20, order: "desc" },
    ]);
  });
});

function transportFor(
  responses: Record<string, unknown>,
  listeners: Array<(event: never, value: unknown) => void> = [],
): PreloadTransport {
  return {
    invoke: vi.fn(async (channel: string) => responses[channel]),
    on: vi.fn((_channel, listener) =>
      listeners.push(listener as (event: never, value: unknown) => void),
    ),
    removeListener: vi.fn(),
  };
}
