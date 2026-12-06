import { describe, expect, it, vi } from "vitest";

import type { SessionSnapshot } from "@ableton-agent/protocol";
import { serializeAbletonToolFailure } from "@ableton-agent/tools";

import {
  AUTOMATIC_LIVE_EVENT_IDENTITY_GUIDANCE,
  browserIntentGuidance,
  compactProjectContext,
  createAgentHooks,
  createAgentPolicy,
  formatAgentIdentityContext,
  hiddenSubagentResult,
  type AgentIdentityContext,
  retryGuidance,
  structuredErrorCode,
  VERIFIED_TOOL_RESULT_GUIDANCE,
} from "./agent-policy.js";

const snapshot: SessionSnapshot = {
  tempo: 124,
  timeSignature: { numerator: 4, denominator: 4 },
  isPlaying: false,
  trackCount: 2,
  tracks: [
    {
      index: 0,
      reference: "00000000-0000-4000-8000-000000000001",
      name: "Drums",
      kind: "midi",
      color: 10,
      isMuted: false,
      isSoloed: false,
      isArmed: true,
      volume: 0.8,
      pan: 0,
    },
    {
      index: 1,
      reference: "00000000-0000-4000-8000-000000000002",
      name: "Bass",
      kind: "midi",
      color: null,
      isMuted: false,
      isSoloed: false,
      isArmed: false,
      volume: 0.7,
      pan: 0,
    },
  ],
  clips: [
    {
      reference: "00000000-0000-4000-8000-000000000003",
      trackReference: "00000000-0000-4000-8000-000000000002",
      trackIndex: 1,
      sceneIndex: 2,
      name: "Bass Verse",
      kind: "midi",
      length: 4,
      noteCount: 4,
      muted: false,
      looping: true,
      isPlaying: false,
      isTriggered: false,
    },
  ],
};

const connected = {
  state: "connected",
  liveVersion: "12.1",
  remoteScriptVersion: "0.4.0",
  liveSetId: "set-1",
  liveSetName: "Test Set",
  saved: true,
} as const;

describe("agent policy", () => {
  it("restores bounded session context per prompt rather than copying detail into the system message", async () => {
    let inventory = "Session context: pass-yesterday";
    const getInventory = vi.fn(async () => inventory);
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      preparedContext: { getPreparedContext: () => "project-context" },
      sessionContext: { getInventory },
    });
    const prompt = {
      sessionId: "sdk",
      timestamp: new Date(),
      workingDirectory: "/tmp",
      prompt: "What did we learn yesterday?",
    };
    const first = await hooks.onUserPromptSubmitted?.(prompt, {
      sessionId: "sdk",
    });
    expect(first?.additionalContext).toContain("pass-yesterday");
    inventory = "Session context: destination-session";
    const switched = await hooks.onUserPromptSubmitted?.(prompt, {
      sessionId: "sdk",
    });
    expect(switched?.additionalContext).toContain("destination-session");
    expect(switched?.additionalContext).not.toContain("pass-yesterday");
    inventory = "a".repeat(20_000);
    const bounded = await hooks.onUserPromptSubmitted?.(prompt, {
      sessionId: "sdk",
    });
    expect(bounded?.additionalContext?.length).toBeLessThan(17_000);
    expect(getInventory).toHaveBeenCalledTimes(3);
  });

  it("surfaces missing/corrupt context rather than pretending the session has no observations", async () => {
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      sessionContext: {
        getInventory: async () => {
          throw new Error("Context store failed validation");
        },
      },
    });
    await expect(
      hooks.onUserPromptSubmitted?.(
        {
          sessionId: "sdk",
          timestamp: new Date(),
          workingDirectory: "/tmp",
          prompt: "Read context",
        },
        { sessionId: "sdk" },
      ),
    ).rejects.toThrow("Context store failed validation");
  });

  it("does not inject unrelated session inventory into automatic observation turns", async () => {
    const getInventory = vi.fn(async () => "private session context");
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      sessionContext: { getInventory },
      promptContextEnabled: () => false,
    });
    const result = await hooks.onUserPromptSubmitted?.(
      {
        sessionId: "sdk",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        prompt: "Automatic observation",
      },
      { sessionId: "sdk" },
    );
    expect(getInventory).not.toHaveBeenCalled();
    expect(result?.additionalContext).not.toContain("private session context");
  });

  it("builds fresh action context without repeating session identity", () => {
    const context = compactProjectContext(connected, snapshot);

    expect(context).toContain("Fresh Ableton Live Set state for this prompt");
    expect(context).not.toContain('"liveSetId":"set-1"');
    expect(context).toContain('"name":"Drums"');
    expect(context).toContain('"sessionClipCount":1');
    expect(context).toContain('"sessionClips":[{');
    expect(context).toContain(
      '"reference":"00000000-0000-4000-8000-000000000003"',
    );
    expect(context).toContain(
      '"trackReference":"00000000-0000-4000-8000-000000000002"',
    );
    expect(context).toContain('"trackIndex":1');
    expect(context).toContain('"sceneIndex":2');
    expect(context).toContain('"name":"Bass Verse"');
    expect(context).toContain('"sessionClipsTruncated":false');
    expect(context).not.toContain('"noteCount"');
    expect(context).not.toContain('"length"');
    expect(context).not.toContain('"volume"');
    expect(context).not.toContain('"pan"');
  });

  it("formats bounded initial identity and delivers changes only once", async () => {
    let identity: AgentIdentityContext = {
      liveSetId: "set-before-save",
      appSessionId: "app-session-1",
    };
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      preparedContext: { getPreparedContext: () => "project-context" },
      identityContext: {
        initial: identity,
        current: () => identity,
      },
    });

    expect(formatAgentIdentityContext(identity, "initial")).toContain(
      '"type":"identity_initial"',
    );
    const unchanged = await hooks.onUserPromptSubmitted?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        prompt: "Before save",
      },
      { sessionId: "session-1" },
    );
    expect(unchanged?.additionalContext).not.toContain("identity_changed");

    identity = {
      liveSetId: "set-after-save",
      liveProjectId: "project-1",
      appSessionId: "app-session-1",
    };
    const changed = await hooks.onUserPromptSubmitted?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        prompt: "After save",
      },
      { sessionId: "session-1" },
    );
    const repeated = await hooks.onUserPromptSubmitted?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        prompt: "Still after save",
      },
      { sessionId: "session-1" },
    );

    expect(changed?.additionalContext).toContain("identity_changed");
    expect(changed?.additionalContext).toContain(
      '"liveSetId":"set-after-save"',
    );
    expect(changed?.additionalContext).toContain('"liveProjectId":"project-1"');
    expect(changed?.additionalContext).toContain(
      '"appSessionId":"app-session-1"',
    );
    expect(repeated?.additionalContext).not.toContain("identity_changed");
  });

  it("re-delivers the memory index only after it changes", async () => {
    let memory: string | undefined = "<memory_index>a</memory_index>";
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      preparedContext: { getPreparedContext: () => "project-context" },
      memoryContext: { initial: memory, current: async () => memory },
    });
    const submit = async (prompt: string) =>
      (
        await hooks.onUserPromptSubmitted?.(
          {
            sessionId: "session-1",
            timestamp: new Date(),
            workingDirectory: "/tmp",
            prompt,
          },
          { sessionId: "session-1" },
        )
      )?.additionalContext;

    expect(await submit("unchanged")).not.toContain("<memory_index>");
    memory = "<memory_index>b</memory_index>";
    expect(await submit("changed")).toContain(
      "Memory changed since the last index you saw",
    );
    expect(await submit("repeat")).not.toContain("<memory_index>");
    memory = undefined;
    expect(await submit("cleared")).toContain(
      "All reviewed memory was removed",
    );
  });

  it("bounds project action identities and reports truncation", () => {
    const tracks = Array.from({ length: 17 }, (_, index) => ({
      ...snapshot.tracks[0]!,
      index,
      reference: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      name: `Track ${index}`,
    }));
    const clips = Array.from({ length: 129 }, (_, index) => ({
      ...snapshot.clips![0]!,
      reference: `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      sceneIndex: index,
      name: `Clip ${index}`,
    }));

    const context = compactProjectContext(connected, {
      ...snapshot,
      trackCount: tracks.length,
      tracks,
      clips,
    });
    const serialized = context.slice(context.indexOf("{"));
    const parsed = JSON.parse(serialized) as {
      tracks: unknown[];
      tracksTruncated: boolean;
      sessionClips: unknown[];
      sessionClipsTruncated: boolean;
    };

    expect(parsed.tracks).toHaveLength(16);
    expect(parsed.tracksTruncated).toBe(true);
    expect(parsed.sessionClips).toHaveLength(128);
    expect(parsed.sessionClipsTruncated).toBe(true);
  });

  it("classifies non-retryable failures and returns targeted guidance", () => {
    expect(structuredErrorCode("stale_reference: track changed")).toBe(
      "stale_reference",
    );
    expect(retryGuidance("unsupported capability")).toContain("Do not retry");
    expect(
      structuredErrorCode('lom_error: {"outcome":"applied_indeterminate"}'),
    ).toBe("applied_indeterminate");
    expect(retryGuidance("postcondition verification failed")).toContain(
      "may already have changed Ableton",
    );
    expect(retryGuidance("connection reset")).toContain("at most once");
    const structured = serializeAbletonToolFailure(
      Object.assign(new Error("Device target is incompatible"), {
        code: "conflict",
        retryable: false,
        details: { trackKind: "audio" },
      }),
    );
    expect(structuredErrorCode(structured)).toBe("conflict");
    expect(retryGuidance(structured)).toContain(
      "Device target is incompatible",
    );
  });

  it("injects cached context without prompt-bound session inspection", async () => {
    const getAbletonStatus = vi.fn(async () => connected);
    const inspectSession = vi.fn(async () => snapshot);
    const getPreparedContext = vi.fn(() =>
      compactProjectContext(connected, snapshot),
    );
    const hooks = createAgentHooks({
      getAbletonStatus,
      inspectSession,
      preparedContext: { getPreparedContext },
    });

    const started = await hooks.onSessionStart?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        source: "new",
      },
      { sessionId: "session-1" },
    );
    const prompted = await hooks.onUserPromptSubmitted?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        prompt: "Mute the bass",
      },
      { sessionId: "session-1" },
    );

    expect(started?.additionalContext).toContain(
      "supplied per prompt from the prepared context store",
    );
    expect(prompted?.additionalContext).toContain('"tempo":124');
    expect(prompted?.additionalContext).toContain('"name":"Bass Verse"');
    expect(getPreparedContext).toHaveBeenCalledOnce();
    expect(inspectSession).not.toHaveBeenCalled();
    expect(getAbletonStatus).not.toHaveBeenCalled();
  });

  it("directs automatic Listening Events to use guarded cached identities", async () => {
    const listener = {
      id: "event-listener.00000000-0000-4000-8000-000000000001",
      eventId: "live-event.00000000-0000-4000-8000-000000000001",
      enabled: true,
      responseMode: "automatic" as const,
    };
    const getPreparedContext = vi.fn(
      () =>
        'Prepared context\n{"freshness":"stale","identityPolicy":"guarded-exact-reference"}',
    );
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      preparedContext: {
        getPreparedContext,
        activeListener: () => listener,
      },
    });

    const prompted = await hooks.onUserPromptSubmitted?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        prompt:
          "<live-event-trigger>Launch the corresponding clip.</live-event-trigger>",
      },
      { sessionId: "session-1" },
    );

    expect(prompted?.additionalContext).toContain(
      AUTOMATIC_LIVE_EVENT_IDENTITY_GUIDANCE,
    );
    expect(prompted?.additionalContext).toContain(
      "Do not inspect solely because freshness is stale",
    );
    expect(prompted?.additionalContext).toContain(
      "missing, ambiguous, unresolved, or truncated",
    );
    expect(getPreparedContext).toHaveBeenCalledWith(listener);
  });

  it("injects separate Browser guidance for piano and string bass requests", async () => {
    const guidance = browserIntentGuidance(
      "create two new tracks: a piano and a string bass",
    );

    expect(guidance).toContain('"piano"');
    expect(guidance).toContain('"upright bass"');
    expect(guidance).toContain(
      '["sounds","instruments","packs","user_library"]',
    );
    expect(guidance).toContain("every distinct requested sound");
  });

  it("reinforces opaque Browser identities immediately after search without rewriting results", async () => {
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
    });
    const toolResult = {
      resultType: "success" as const,
      textResultForLlm: JSON.stringify({
        items: [{ uri: "query:Sounds#Piano%20&%20Keys:FileId_24345" }],
      }),
    };
    const input = {
      sessionId: "sdk",
      timestamp: new Date(),
      workingDirectory: "/tmp",
      toolName: "ableton_browser",
      toolArgs: { action: "search", query: "piano" },
      toolResult,
    };
    const result = await hooks.onPostToolUse?.(input, { sessionId: "sdk" });

    expect(result?.additionalContext).toContain("opaque strings");
    expect(result?.additionalContext).toContain("Do not HTML/XML-escape");
    expect(result?.additionalContext).toContain(
      "query:Sounds#Piano%20&%20Keys:FileId_24345",
    );
    expect(result?.additionalContext).toContain("not &amp;");
    expect(result?.modifiedResult).toBeUndefined();
    expect(JSON.parse(toolResult.textResultForLlm)).toEqual({
      items: [{ uri: "query:Sounds#Piano%20&%20Keys:FileId_24345" }],
    });

    const unrelated = await hooks.onPostToolUse?.(
      { ...input, toolName: "ableton_tracks", toolArgs: { action: "list" } },
      { sessionId: "sdk" },
    );
    expect(unrelated?.additionalContext).not.toContain("opaque strings");
  });

  it("hides a hidden-result sub-agent's replies from the parent", async () => {
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      hiddenResultSubagents: new Set(["quiz"]),
    });
    const base = {
      sessionId: "sdk",
      timestamp: new Date(),
      workingDirectory: "/tmp",
    };
    const lifecycle = {
      ...base,
      transcriptPath: "/tmp/t",
      agentId: "quiz-1",
      agentType: "quiz",
    };
    const secret = {
      resultType: "success" as const,
      textResultForLlm: "Kick on 1 and 3, snare on 2 and 4",
    };
    const hidden = hiddenSubagentResult("quiz");

    await hooks.onSubagentStart?.(
      { ...lifecycle, agentName: "quiz" },
      { sessionId: "sdk" },
    );
    const stop = await hooks.onSubagentStop?.(
      {
        ...lifecycle,
        agentName: "quiz",
        stopReason: "end_turn",
        response: secret.textResultForLlm,
      },
      { sessionId: "sdk" },
    );
    expect(stop).toEqual({ modifiedResponse: hidden });

    const post = (toolName: string, toolArgs: unknown) =>
      hooks.onPostToolUse?.(
        { ...base, toolName, toolArgs, toolResult: secret },
        { sessionId: "sdk" },
      );
    for (const [toolName, toolArgs] of [
      ["task", { agent_type: "quiz", prompt: "drums" }],
      ["read_agent", { agent_id: "quiz-1" }],
      ["write_agent", { agent_ids: ["other", "quiz-1"], message: "notes?" }],
    ] as const) {
      expect((await post(toolName, toolArgs))?.modifiedResult).toEqual({
        textResultForLlm: hidden,
        resultType: "success",
      });
    }
    // The parent still needs the agent ID a background start returns.
    expect(
      await post("task", { agent_type: "quiz", mode: "background" }),
    ).toBeUndefined();
    expect(await post("read_agent", { agent_id: "compose-1" })).toBeUndefined();
    expect(
      await hooks.onSubagentStop?.(
        {
          ...lifecycle,
          agentId: "compose-1",
          agentName: "compose",
          agentType: "compose",
          stopReason: "end_turn",
          response: "Wrote a bass line",
        },
        { sessionId: "sdk" },
      ),
    ).toBeUndefined();
  });

  it.each(["read", "compare", "search"])(
    "does not add storage-discovery instructions after %s",
    async (action) => {
      const hooks = createAgentHooks({
        getAbletonStatus: async () => connected,
      });
      const toolResult = {
        resultType: "success" as const,
        textResultForLlm: JSON.stringify({ action }),
      };
      const before = structuredClone(toolResult);
      const result = await hooks.onPostToolUse?.(
        {
          sessionId: "sdk",
          timestamp: new Date(),
          workingDirectory: "/tmp",
          toolName: "ableton_context",
          toolArgs: { action },
          toolResult,
        },
        { sessionId: "sdk" },
      );
      expect(result?.additionalContext).not.toContain("get-feature");
      expect(result?.additionalContext).not.toContain("list-features");
      expect(result?.additionalContext).toContain("verified tool result");
      expect(result?.additionalContext?.length).toBeLessThan(800);
      expect(result?.modifiedResult).toBeUndefined();
      expect(toolResult).toEqual(before);
    },
  );

  it("reinforces exact report continuation without rewriting stored measurement evidence", async () => {
    const hooks = createAgentHooks({ getAbletonStatus: async () => connected });
    const toolResult = {
      resultType: "success" as const,
      textResultForLlm: JSON.stringify({
        action: "report",
        report: { offset: 0, nextOffset: 5 },
      }),
    };
    const before = structuredClone(toolResult);
    const result = await hooks.onPostToolUse?.(
      {
        sessionId: "sdk",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "ableton_context",
        toolArgs: { action: "report" },
        toolResult,
      },
      { sessionId: "sdk" },
    );
    expect(result?.additionalContext).not.toContain("report.nextOffset");
    expect(result?.additionalContext).toContain("verified tool result");
    expect(result?.modifiedResult).toBeUndefined();
    expect(toolResult).toEqual(before);
  });

  it("explains the inverted Back to Arrangement flag without changing observed transport state", async () => {
    const hooks = createAgentHooks({ getAbletonStatus: async () => connected });
    const toolResult = {
      resultType: "success" as const,
      textResultForLlm: JSON.stringify({
        action: "get",
        transport: { isPlaying: false, backToArrangement: true },
      }),
    };
    const before = structuredClone(toolResult);
    const result = await hooks.onPostToolUse?.(
      {
        sessionId: "sdk",
        timestamp: new Date(),
        workingDirectory: process.cwd(),
        toolName: "ableton_transport",
        toolArgs: { action: "get" },
        toolResult,
      },
      { sessionId: "sdk" },
    );
    expect(result?.additionalContext).toContain(
      "backToArrangement=true means Session override is active",
    );
    expect(result?.additionalContext).toContain(
      "not that Arrangement is active",
    );
    expect(result?.additionalContext).toContain(
      "false clears only the global override",
    );
    expect(result?.modifiedResult).toBeUndefined();
    expect(toolResult).toEqual(before);
  });

  it.each([false, true])(
    "distinguishes a successful quantized=%s Clip Stop from stopping song transport",
    async (quantized) => {
      const hooks = createAgentHooks({
        getAbletonStatus: async () => connected,
      });
      const toolResult = {
        resultType: "success" as const,
        textResultForLlm: JSON.stringify({
          action: "stop-clips",
          trackIndex: 0,
          quantized,
        }),
      };
      const before = structuredClone(toolResult);
      const result = await hooks.onPostToolUse?.(
        {
          sessionId: "sdk",
          timestamp: new Date(),
          workingDirectory: process.cwd(),
          toolName: "ableton_tracks",
          toolArgs: {
            action: "stop-clips",
            target: {
              kind: "regular",
              index: 0,
              expectedReference: snapshot.tracks[0]!.reference,
              expectedName: snapshot.tracks[0]!.name,
            },
            quantized,
          },
          toolResult,
        },
        { sessionId: "sdk" },
      );
      expect(result?.additionalContext).toContain(
        "does not stop song transport",
      );
      expect(result?.additionalContext).toContain("isPlaying=false");
      expect(result?.additionalContext).toContain(
        "do not start transport separately",
      );
      expect(result?.modifiedResult).toBeUndefined();
      expect(toolResult).toEqual(before);
    },
  );

  it("reinforces stopped transport immediately after a Session listen without modifying results or authorizing replay", async () => {
    const hooks = createAgentHooks({ getAbletonStatus: async () => connected });
    const toolResult = {
      resultType: "success" as const,
      textResultForLlm: JSON.stringify({
        action: "play-session-and-listen",
        job: { phase: "completed", cleanupPolicy: "leave-running" },
      }),
    };
    const before = structuredClone(toolResult);
    const input = {
      sessionId: "sdk",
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
      toolResult,
    };
    const result = await hooks.onPostToolUse?.(input, { sessionId: "sdk" });
    expect(result?.additionalContext).toContain(
      "Before the next Session listen",
    );
    expect(result?.additionalContext).toContain("FIRST stop transport");
    expect(result?.additionalContext).toContain("only if it is moving");
    expect(result?.additionalContext).toContain("already stopped");
    expect(result?.additionalContext).toContain("isPlaying=false");
    expect(result?.additionalContext).toContain("through ordinary approval");
    expect(result?.additionalContext).toContain(
      "A completed Session listen stops the transport it started",
    );
    expect(result?.additionalContext).toContain(
      "repair or retry a failed pass",
    );
    expect(result?.additionalContext?.length).toBeLessThan(1100);
    expect(result?.modifiedResult).toBeUndefined();
    expect(toolResult).toEqual(before);
    for (const action of ["play-arrangement-and-listen", "cancel", "get-pass"])
      expect(
        (
          await hooks.onPostToolUse?.(
            { ...input, toolArgs: { action } },
            { sessionId: "sdk" },
          )
        )?.additionalContext,
      ).not.toContain("FIRST stop transport");
    await hooks.onPostToolUseFailure?.(
      {
        ...input,
        error: serializeAbletonToolFailure(
          Object.assign(new Error("Transport must be stopped"), {
            code: "session_launch_state_unknown_or_active",
            retryable: false,
          }),
        ),
      },
      { sessionId: "sdk" },
    );
    await hooks.onPostToolUse?.(
      {
        ...input,
        toolName: "ableton_transport",
        toolArgs: { action: "set-playing", isPlaying: false },
      },
      { sessionId: "sdk" },
    );
    expect(
      (await hooks.onPreToolUse?.(input, { sessionId: "sdk" }))
        ?.permissionDecision,
    ).toBe("deny");
  });

  it.each(["stream-overview", "stream-records", "stream-summary"])(
    "keeps %s guidance coverage-first without demanding exhaustive record reads",
    async (action) => {
      const hooks = createAgentHooks({
        getAbletonStatus: async () => connected,
      });
      const result = await hooks.onPostToolUse?.(
        {
          sessionId: "sdk",
          timestamp: new Date(),
          workingDirectory: process.cwd(),
          toolName: "ableton_context",
          toolArgs: { action },
          toolResult: { resultType: "success", textResultForLlm: "{}" },
        },
        { sessionId: "sdk" },
      );
      expect(result?.additionalContext).toContain("verified tool result");
      expect(result?.additionalContext).not.toContain(
        "Follow every continuation",
      );
      expect(result?.modifiedResult).toBeUndefined();
    },
  );
  it.each([
    ["ableton_context", { action: "get-feature" }],
    ["ableton_context", { action: "derive-features" }],
    ["ableton_context", { action: "feature-definitions" }],
    ["ableton_context", {}],
    ["ableton_context", null],
    ["ableton_tracks", { action: "list-features" }],
    ["ableton_tracks", { action: "report" }],
  ])(
    "keeps unrelated successful %s reads free of feature-value instructions",
    async (toolName, toolArgs) => {
      const hooks = createAgentHooks({
        getAbletonStatus: async () => connected,
      });
      const result = await hooks.onPostToolUse?.(
        {
          sessionId: "sdk",
          timestamp: new Date(),
          workingDirectory: "/tmp",
          toolName,
          toolArgs,
          toolResult: { resultType: "success", textResultForLlm: "{}" },
        },
        { sessionId: "sdk" },
      );
      expect(result).toEqual({
        additionalContext: VERIFIED_TOOL_RESULT_GUIDANCE,
      });
    },
  );

  it("blocks an unchanged retry after a stale or denied tool failure", async () => {
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      inspectSession: async () => snapshot,
    });

    const hookInput = {
      sessionId: "session-1",
      timestamp: new Date(),
      workingDirectory: "/tmp",
      toolName: "ableton_tracks",
      toolArgs: {
        action: "rename",
        index: 1,
        expectedReference: "old",
      },
    };

    const failure = await hooks.onPostToolUseFailure?.(
      { ...hookInput, error: "stale_reference: target changed" },
      { sessionId: "session-1" },
    );
    const retry = await hooks.onPreToolUse?.(hookInput, {
      sessionId: "session-1",
    });

    expect(failure?.additionalContext).toContain("Re-inspect");
    expect(retry).toMatchObject({
      permissionDecision: "deny",
    });
  });

  it("blocks mutation tools with the caller-provided plan-mode reason", async () => {
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      inspectSession: async () => snapshot,
      mutationBlocked: () => true,
      mutationBlockReason: () =>
        "Plan mode is read-only. Finish the plan before changing Ableton.",
    });

    const mutation = await hooks.onPreToolUse?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "ableton_tracks",
        toolArgs: {
          action: "create",
          kind: "midi",
          name: "Planned track",
        },
      },
      { sessionId: "session-1" },
    );
    const inspection = await hooks.onPreToolUse?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "ableton_session",
        toolArgs: { action: "inspect" },
      },
      { sessionId: "session-1" },
    );
    const exitPlanMode = await hooks.onPreToolUse?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "exit_plan_mode",
        toolArgs: {
          summary: "Arrangement plan",
          planContent: "Build the arrangement.",
        },
      },
      { sessionId: "session-1" },
    );

    expect(mutation).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason:
        "Plan mode is read-only. Finish the plan before changing Ableton.",
      additionalContext:
        "Plan mode is read-only. Finish the plan before changing Ableton.",
    });
    expect(
      await hooks.onPreToolUse?.(
        {
          sessionId: "session-1",
          timestamp: new Date(),
          workingDirectory: "/tmp",
          toolName: "ableton_devices",
          toolArgs: { action: "set-parameter" },
        },
        { sessionId: "session-1" },
      ),
    ).toBeUndefined();
    expect(
      await hooks.onPreToolUse?.(
        {
          sessionId: "session-1",
          timestamp: new Date(),
          workingDirectory: "/tmp",
          toolName: "ableton_devices",
          toolArgs: { action: "get" },
        },
        { sessionId: "session-1" },
      ),
    ).toBeUndefined();
    expect(inspection).toBeUndefined();
    expect(exitPlanMode).toBeUndefined();
  });

  it("blocks an unchanged retry after an indeterminate mutation", async () => {
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      inspectSession: async () => snapshot,
    });
    const hookInput = {
      sessionId: "session-1",
      timestamp: new Date(),
      workingDirectory: "/tmp",
      toolName: "ableton_tracks",
      toolArgs: { action: "create", kind: "midi", name: "808 Drums" },
    };

    const failure = await hooks.onPostToolUseFailure?.(
      {
        ...hookInput,
        error: 'lom_error: mutation failed {"outcome":"applied_indeterminate"}',
      },
      { sessionId: "session-1" },
    );
    const retry = await hooks.onPreToolUse?.(hookInput, {
      sessionId: "session-1",
    });

    expect(failure?.additionalContext).toContain("Re-inspect");
    expect(retry).toMatchObject({ permissionDecision: "deny" });
  });

  it("allows an unchanged retry after a verified rollback", async () => {
    const hooks = createAgentHooks({
      getAbletonStatus: async () => connected,
      inspectSession: async () => snapshot,
    });
    const hookInput = {
      sessionId: "session-1",
      timestamp: new Date(),
      workingDirectory: "/tmp",
      toolName: "ableton_arrangement",
      toolArgs: { action: "duplicate-clip", destinationTime: 8 },
    };
    const error = serializeAbletonToolFailure(
      Object.assign(new Error("Arrangement duplication failed"), {
        code: "lom_error",
        retryable: true,
        details: { stage: "invoke", outcome: "rolled_back" },
      }),
    );

    const failure = await hooks.onPostToolUseFailure?.(
      { ...hookInput, error },
      { sessionId: "session-1" },
    );
    const retry = await hooks.onPreToolUse?.(hookInput, {
      sessionId: "session-1",
    });

    expect(failure?.additionalContext).toContain("Retry at most once");
    expect(retry).toBeUndefined();
  });

  it("allows permission denial to block the same tool attempt", async () => {
    const policy = createAgentPolicy({
      getAbletonStatus: async () => connected,
      inspectSession: async () => snapshot,
    });
    policy.blockAttempt(
      "ableton_tracks",
      { action: "delete", index: 1 },
      "User denied this operation",
    );

    const retry = await policy.hooks.onPreToolUse?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "ableton_tracks",
        toolArgs: { action: "delete", index: 1 },
      },
      { sessionId: "session-1" },
    );

    expect(retry).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "User denied this operation",
    });
  });

  it("delivers sanitized custom hidden sub-agent results without leaking raw replies", async () => {
    const followUps: string[] = [];
    const policy = createAgentPolicy({
      getAbletonStatus: async () => connected,
      inspectSession: async () => snapshot,
      hiddenResultSubagents: new Set(["quiz", "quiz-multiple-choice"]),
      resolveHiddenSubagentResult: (agentName, agentId, phase) =>
        agentName === "quiz-multiple-choice"
          ? `${phase ?? "read"}:${agentId ?? "none"}`
          : undefined,
      onHiddenSubagentFollowUp: (agentName, agentId) => {
        followUps.push(`${agentName}:${agentId}`);
      },
    });

    await policy.hooks.onSubagentStart?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        transcriptPath: "/tmp/t",
        agentId: "mc-1",
        agentName: "quiz-multiple-choice",
        agentType: "quiz-multiple-choice",
      },
      { sessionId: "session-1" },
    );

    const stop = await policy.hooks.onSubagentStop?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        transcriptPath: "/tmp/t",
        agentId: "mc-1",
        agentName: "quiz-multiple-choice",
        agentType: "quiz-multiple-choice",
        response: "SECRET: C is the answer",
        stopReason: "end_turn",
      },
      { sessionId: "session-1" },
    );
    expect(stop).toEqual({ modifiedResponse: "read:mc-1" });

    const taskResult = await policy.hooks.onPostToolUse?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "task",
        toolArgs: { agent_type: "quiz-multiple-choice" },
        toolResult: {
          resultType: "success",
          textResultForLlm: "SECRET: C is the answer",
        },
      },
      { sessionId: "session-1" },
    );
    expect(taskResult?.modifiedResult?.textResultForLlm).toBe("read:mc-1");

    await policy.hooks.onPreToolUse?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "write_agent",
        toolArgs: { agent_id: "mc-1", message: "Round 2" },
      },
      { sessionId: "session-1" },
    );
    expect(followUps).toEqual(["quiz-multiple-choice:mc-1"]);

    const writeResult = await policy.hooks.onPostToolUse?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        toolName: "write_agent",
        toolArgs: { agent_id: "mc-1", message: "Round 2" },
        toolResult: {
          resultType: "success",
          textResultForLlm: "sent",
        },
      },
      { sessionId: "session-1" },
    );
    expect(writeResult?.modifiedResult?.textResultForLlm).toBe("write:mc-1");

    const plainQuizStop = await policy.hooks.onSubagentStop?.(
      {
        sessionId: "session-1",
        timestamp: new Date(),
        workingDirectory: "/tmp",
        transcriptPath: "/tmp/t",
        agentId: "q-1",
        agentName: "quiz",
        agentType: "quiz",
        response: "SECRET: notes",
        stopReason: "end_turn",
      },
      { sessionId: "session-1" },
    );
    expect(plainQuizStop?.modifiedResponse).toContain(
      "The quiz sub-agent finished",
    );
  });
});
