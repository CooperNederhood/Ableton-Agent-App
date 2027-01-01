import { InMemoryEventPublisher } from "@ableton-agent/shared";
import type { TelemetryEventEnvelope } from "@ableton-agent/observability";
import { describe, expect, it, vi } from "vitest";

import { PreparedProjectContextStore } from "./prepared-context.js";

const connected = {
  state: "connected" as const,
  liveVersion: "12.1",
  remoteScriptVersion: "1.0.0",
  liveSetId: "set-1",
  liveSetName: "Test Set",
  saved: true,
};

const snapshot = {
  tempo: 124,
  timeSignature: { numerator: 4, denominator: 4 },
  isPlaying: true,
  trackCount: 2,
  tracks: [
    {
      index: 0,
      reference: "00000000-0000-4000-8000-000000000010",
      name: "Keys",
      kind: "midi" as const,
      color: null,
      isMuted: false,
      isSoloed: false,
      isArmed: false,
      volume: 0.8,
      pan: 0,
      devices: [
        {
          index: 0,
          reference: "00000000-0000-4000-8000-000000000030",
          name: "Instrument Rack",
          className: "InstrumentGroupDevice",
          classDisplayName: "Instrument Rack",
          enabled: true,
          parameterCount: 8,
        },
        {
          index: 1,
          reference: "00000000-0000-4000-8000-000000000031",
          name: "Echo",
          className: "Echo",
          classDisplayName: "Echo",
          enabled: true,
          parameterCount: 52,
        },
      ],
      devicesTruncated: false,
    },
    {
      index: 1,
      reference: "00000000-0000-4000-8000-000000000011",
      name: "Bass",
      kind: "audio" as const,
      color: null,
      isMuted: false,
      isSoloed: false,
      isArmed: false,
      volume: 0.7,
      pan: 0,
      devices: [],
      devicesTruncated: false,
    },
  ],
  clips: [
    {
      reference: "00000000-0000-4000-8000-000000000020",
      trackReference: "00000000-0000-4000-8000-000000000010",
      trackIndex: 0,
      sceneIndex: 0,
      name: "Keys Verse",
      kind: "midi" as const,
      length: 4,
      noteCount: 8,
    },
    {
      reference: "00000000-0000-4000-8000-000000000021",
      trackReference: "00000000-0000-4000-8000-000000000011",
      trackIndex: 1,
      sceneIndex: 0,
      name: "Bass Verse",
      kind: "audio" as const,
      length: 4,
      noteCount: null,
    },
  ],
};

describe("PreparedProjectContextStore", () => {
  function musicalFixture() {
    const clip = {
      ...snapshot.clips[0]!,
      noteCount: 1,
      looping: true,
      loopStart: 0.125,
      loopEnd: 4,
      isPlaying: true,
    };
    const session = {
      ...snapshot,
      clipsTruncated: false,
      clips: [clip],
      tracks: snapshot.tracks.map((track) => ({
        ...track,
        emptySceneIndices: [1, 2],
      })),
    };
    const note = {
      pitch: 60,
      startTime: 0.12345678901234566,
      duration: 0.3333333333333333,
      velocity: 101,
      mute: false,
    };
    const response = {
      clip,
      notes: [note],
      totalNotes: 1,
      offset: 0,
      limit: 2048,
      truncated: false,
    };
    const inspectMidiNotes = vi.fn(async () => response);
    const events = new InMemoryEventPublisher();
    const store = new PreparedProjectContextStore({
      events,
      getAbletonStatus: async () => connected,
      inspectSession: async () => structuredClone(session),
      inspectMidiNotes,
    });
    const all = [{ trackReference: clip.trackReference, mode: "all" as const }];
    const playing = [
      { trackReference: clip.trackReference, mode: "playing" as const },
    ];
    const fixed = [
      {
        trackReference: clip.trackReference,
        mode: "specific" as const,
        clipReferences: [clip.reference],
      },
    ];
    return {
      store,
      session,
      clip,
      note,
      response,
      events,
      inspectMidiNotes,
      all,
      playing,
      fixed,
    };
  }

  it("finishes refreshing after edits while clock events repeat the same revision", async () => {
    const events = new InMemoryEventPublisher();
    let revision = 1;
    let sequence = 0;
    const store = new PreparedProjectContextStore({
      events,
      getAbletonStatus: async () => connected,
      getProjectRevision: () => revision,
      inspectSession: async () => {
        events.publish({
          type: "ableton.event_received",
          event: "playback.clock",
          sequence: ++sequence,
          payload: {},
          projectRevision: revision,
        });
        return snapshot;
      },
    });
    store.start();
    try {
      await store.refresh();
      revision++;
      await store.refresh();
      expect(store.getStatus().state).toBe("fresh");
    } finally {
      store.stop();
    }
  });

  it("shares guarded reads, preserves precision and resolves dynamic selections without dispatch I/O", async () => {
    const {
      store,
      session,
      clip,
      note,
      inspectMidiNotes,
      all,
      playing,
      fixed,
    } = musicalFixture();
    store.setProjectSelections([all, playing, fixed]);
    expect(store.previewProjectContext([all]).status).toBe("pending");
    await store.refresh();
    const preview = store.previewProjectContext([all, playing, fixed]);
    expect(preview).toMatchObject({
      status: "ready",
      clipCount: 1,
      noteCount: 1,
    });
    expect(preview.text).toContain(
      "60 0.12345678901234566 0.3333333333333333 101",
    );
    expect(preview.text).toContain("bounds=0.125..4");
    expect(preview.text).toContain("empty scene indices: [1,2]");
    expect(store.previewProjectContext([fixed])).toEqual(preview);
    expect(inspectMidiNotes).toHaveBeenCalledTimes(1);
    note.pitch = 42;
    clip.sceneIndex = 2;
    clip.isPlaying = false;
    store.refreshProjectSelections();
    await store.refresh();
    expect(store.previewProjectContext([playing]).clipCount).toBe(0);
    expect(store.previewProjectContext([fixed]).text).toContain("42 0.123");
    expect(inspectMidiNotes).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sceneIndex: 2,
        expectedClipReference: clip.reference,
      }),
    );
    session.clips = [
      { ...clip, reference: "replacement", name: "Another clip" },
    ];
    await store.refresh();
    expect(store.previewProjectContext([fixed]).text).toContain("Missing clip");
    expect(store.previewProjectContext([fixed]).text).not.toContain(
      "Another clip",
    );
    expect(store.previewProjectContext([all]).text).toContain("Another clip");
  });

  it("never publishes a late reply after selections are cleared", async () => {
    const { store, response, inspectMidiNotes, all } = musicalFixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    inspectMidiNotes.mockImplementationOnce(async () => {
      await gate;
      return response;
    });
    store.setProjectSelections([all]);
    await vi.waitFor(() => expect(inspectMidiNotes).toHaveBeenCalledOnce());
    store.setProjectSelections([]);
    release();
    await store.refresh();
    expect(store.previewProjectContext([all]).noteCount).toBe(0);
    expect(store.previewProjectContext([]).text).toBe("");
  });

  it("omits entire oversized blocks, flags stale or incomplete facts and does not infer slots", async () => {
    const { store, response, session, clip, all, events, note } =
      musicalFixture();
    clip.noteCount = response.totalNotes = 1000;
    response.notes = Array.from({ length: 1000 }, () => note);
    session.clipsTruncated = true;
    session.tracks[0]!.emptySceneIndices = [];
    store.start();
    try {
      store.setProjectSelections([all]);
      await store.refresh();
      const preview = store.previewProjectContext([all]);
      expect(preview).toMatchObject({
        status: "partial",
        noteCount: 0,
        omittedCount: 1,
      });
      expect(preview.text.length).toBeLessThanOrEqual(16384);
      expect(preview.text).toContain("Note block omitted");
      expect(preview.text).not.toContain("60 0.123");
      expect(preview.text).toContain("Incomplete Session inventory");
      expect(preview.text).toContain("empty scene indices: []");
      events.publish({
        type: "ableton.event_received",
        sequence: 1,
        event: "live_state.changed",
        payload: { entry: { topic: "clip-topology" } },
      });
      expect(store.previewProjectContext([all]).text).toContain("(stale)");
    } finally {
      store.stop();
    }
  });
  it("deduplicates refreshes and materializes context per listener binding", async () => {
    const inspectSession = vi.fn(async () => snapshot);
    const store = new PreparedProjectContextStore({
      events: new InMemoryEventPublisher(),
      getAbletonStatus: async () => connected,
      inspectSession,
      getProjectRevision: () => 7,
      now: () => new Date("2026-08-30T20:00:00.000Z"),
    });

    await Promise.all([store.refresh(), store.refresh(), store.refresh()]);

    const keys = store.getPreparedContext("agent-1", {
      id: "event-listener.00000000-0000-4000-8000-000000000001",
      eventId: "live-event.00000000-0000-4000-8000-000000000001",
      enabled: true,
      responseMode: "automatic",
      preparedContext: {
        scope: "selected-tracks",
        tracks: [{ track: { name: "Keys", occurrence: 0 } }],
        includeSessionClips: true,
      },
    });
    const bass = store.getPreparedContext("agent-2", {
      id: "event-listener.00000000-0000-4000-8000-000000000002",
      eventId: "live-event.00000000-0000-4000-8000-000000000001",
      enabled: true,
      responseMode: "automatic",
      preparedContext: {
        scope: "selected-tracks",
        tracks: [{ track: { name: "Bass", occurrence: 0 } }],
        includeSessionClips: false,
      },
    });

    expect(inspectSession).toHaveBeenCalledOnce();
    expect(keys).toContain('"name":"Keys"');
    expect(keys).toContain('"name":"Keys Verse"');
    expect(keys).toContain('"name":"Echo"');
    expect(keys).toContain('"parameterCount":52');
    expect(keys).not.toContain('"name":"Bass"');
    expect(keys).not.toContain('"volume"');
    expect(keys).not.toContain('"pan"');
    expect(keys).not.toContain('"noteCount"');
    expect(keys).not.toContain('"length"');
    expect(bass).toContain('"name":"Bass"');
    expect(bass).not.toContain('"name":"Keys"');
    expect(bass).not.toContain('"name":"Echo"');
    expect(bass).not.toContain("Bass Verse");
    expect(keys).toContain('"projectRevision":7');
    expect(keys).toContain('"identityPolicy":"guarded-exact-reference"');
  });

  it("serves stale facts immediately while scheduling one refresh", async () => {
    const events = new InMemoryEventPublisher();
    let now = new Date("2026-08-30T20:00:00.000Z");
    const inspectSession = vi.fn(async () => snapshot);
    const store = new PreparedProjectContextStore({
      events,
      getAbletonStatus: async () => connected,
      inspectSession,
      now: () => now,
      ttlMs: 100,
    });
    store.start();
    await store.warm();
    expect(store.getPreparedContext("agent-1")).toContain(
      '"freshness":"fresh"',
    );
    now = new Date("2026-08-30T20:00:01.000Z");

    const first = store.getPreparedContext("agent-1");
    const second = store.getPreparedContext("agent-1");

    expect(first).toContain('"freshness":"stale"');
    expect(first).toContain(
      "freshness describes mutable state age, not exact identity validity",
    );
    expect(first).toContain('"identityPolicy":"guarded-exact-reference"');
    expect(second).toBe(first);
    await vi.waitFor(() => expect(inspectSession).toHaveBeenCalledTimes(2));
    store.stop();
  });

  it("records bounded identity diagnostics without prepared context content", async () => {
    const recorded: TelemetryEventEnvelope[] = [];
    const store = new PreparedProjectContextStore({
      events: new InMemoryEventPublisher(),
      getAbletonStatus: async () => connected,
      inspectSession: async () => snapshot,
      getProjectRevision: () => 7,
      now: () => new Date("2026-08-30T20:00:00.000Z"),
      telemetry: { enqueue: (event) => recorded.push(event) },
    });
    await store.warm();

    store.getPreparedContext("agent-1");

    const materialized = recorded.find(
      ({ name }) => name === "project-context.cache.materialized",
    );
    expect(materialized?.attributes).toMatchObject({
      contextAgeMs: 0,
      projectRevision: 7,
      stateAgeExpired: false,
      selectedTrackCount: 2,
      deviceCount: 2,
      deviceListsTruncated: false,
      sessionClipCount: 2,
      hasExactTrackReferences: true,
      hasExactSessionClipReferences: true,
      tracksTruncated: false,
      sessionClipsTruncated: false,
      unresolvedTrackLocatorCount: 0,
    });

    expect(JSON.stringify(materialized)).not.toContain("Keys Verse");
    expect(JSON.stringify(materialized)).not.toContain(
      "00000000-0000-4000-8000-000000000020",
    );
  });

  it("invalidates and refreshes after an application-owned mutation event", async () => {
    const events = new InMemoryEventPublisher();
    const inspectSession = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({
        ...snapshot,
        tracks: snapshot.tracks.map((track, index) =>
          index === 0
            ? {
                ...track,
                devices: [
                  ...(track.devices ?? []),
                  {
                    index: 2,
                    reference: "00000000-0000-4000-8000-000000000032",
                    name: "Auto Filter",
                    className: "AutoFilter",
                    classDisplayName: "Auto Filter",
                    enabled: true,
                    parameterCount: 18,
                  },
                ],
              }
            : track,
        ),
      });
    const store = new PreparedProjectContextStore({
      events,
      getAbletonStatus: async () => connected,
      inspectSession,
      refreshDebounceMs: 0,
    });
    store.start();
    await store.warm();

    events.publish({
      type: "ableton.project_mutated",
      command: "browser.load_item",
      requestId: "00000000-0000-4000-8000-000000000099",
      projectRevision: 8,
    });

    await vi.waitFor(() => expect(inspectSession).toHaveBeenCalledTimes(2));
    expect(store.getPreparedContext("agent-1")).toContain(
      '"name":"Auto Filter"',
    );
    store.stop();
  });

  it("reports unresolved and truncated identity sets as insufficient", async () => {
    const recorded: TelemetryEventEnvelope[] = [];
    const devices = Array.from({ length: 33 }, (_, index) => ({
      ...snapshot.tracks[0]!.devices[0]!,
      index,
      reference: `20000000-0000-4000-8000-${String(index + 300).padStart(12, "0")}`,
      name: `Device ${index}`,
    }));
    const tracks = Array.from({ length: 17 }, (_, index) => ({
      ...snapshot.tracks[0]!,
      index,
      reference: `00000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
      name: `Track ${index}`,
      devices: index === 0 ? devices : [],
      devicesTruncated: index === 0,
    }));
    const clips = Array.from({ length: 129 }, (_, index) => ({
      ...snapshot.clips[0]!,
      reference: `10000000-0000-4000-8000-${String(index + 100).padStart(12, "0")}`,
      trackReference: tracks[0]!.reference,
      sceneIndex: index,
    }));
    const store = new PreparedProjectContextStore({
      events: new InMemoryEventPublisher(),
      getAbletonStatus: async () => connected,
      inspectSession: async () => ({
        ...snapshot,
        trackCount: tracks.length,
        tracks,
        clips,
      }),
      telemetry: { enqueue: (event) => recorded.push(event) },
    });
    await store.warm();

    const wholeSession = store.getPreparedContext("agent-1");
    const unresolved = store.getPreparedContext("agent-1", {
      id: "event-listener.00000000-0000-4000-8000-000000000003",
      eventId: "live-event.00000000-0000-4000-8000-000000000001",
      enabled: true,
      responseMode: "automatic",
      preparedContext: {
        scope: "selected-tracks",
        tracks: [{ track: { name: "Missing", occurrence: 0 } }],
        includeSessionClips: true,
      },
    });

    expect(wholeSession).toContain('"tracksTruncated":true');
    expect(wholeSession).toContain('"sessionClipsTruncated":true');
    expect(wholeSession).toContain('"devicesTruncated":true');
    expect(wholeSession).toContain('"name":"Device 31"');
    expect(wholeSession).not.toContain('"name":"Device 32"');
    expect(unresolved).toContain(
      '"unresolvedTrackLocators":[{"name":"Missing","occurrence":0}]',
    );
    const materialized = recorded.filter(
      ({ name }) => name === "project-context.cache.materialized",
    );
    expect(materialized[0]?.attributes).toMatchObject({
      selectedTrackCount: 16,
      deviceCount: 32,
      deviceListsTruncated: true,
      sessionClipCount: 128,
      hasExactTrackReferences: true,
      hasExactSessionClipReferences: true,
      tracksTruncated: true,
      sessionClipsTruncated: true,
      unresolvedTrackLocatorCount: 0,
    });
    expect(materialized[1]?.attributes).toMatchObject({
      selectedTrackCount: 0,
      sessionClipCount: 0,
      hasExactTrackReferences: false,
      hasExactSessionClipReferences: false,
      tracksTruncated: false,
      sessionClipsTruncated: false,
      unresolvedTrackLocatorCount: 1,
    });
  });
});
