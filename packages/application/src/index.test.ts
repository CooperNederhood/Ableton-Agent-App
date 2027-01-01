import { describe, expect, it, vi } from "vitest";
import type { SessionConfig, SessionEvent } from "@github/copilot-sdk";
import type { SkillInvocation } from "@ableton-agent/agent-config";
import {
  PROTOCOL_VERSION,
  inspectSessionListeningSourceResultSchema,
  audioClipSummarySchema,
  recordingCommandParamsSchema,
} from "@ableton-agent/protocol";
import {
  parseAbletonToolFailure,
  serializeAbletonToolFailure,
} from "@ableton-agent/tools";

import {
  InMemoryEventPublisher,
  noopLogger,
  type AppEvent,
} from "@ableton-agent/shared";

import {
  CopilotAgentService,
  type CopilotAgentServiceOptions,
  DEFAULT_AGENT_TURN_TIMEOUT_MS,
  HeadlessApplication,
  type AbletonService,
  type AgentRuntimeEvent,
  type AgentSessionConfiguration,
  type AgentService,
} from "./index.js";

function sessionClipServices() {
  return {
    launchSessionClip: async (
      params: Parameters<AbletonService["launchSessionClip"]>[0],
    ) => ({
      clip: {
        reference: params.expectedClipReference,
        trackReference: params.expectedReference,
        trackIndex: params.index,
        sceneIndex: params.sceneIndex,
        name: "Beat",
        kind: "midi" as const,
        length: 4,
        noteCount: 1,
      },
      before: {
        trackPlayingSceneIndex: null,
        trackPlayingClipReference: null,
        targetIsPlaying: false,
        targetIsTriggered: false,
      },
      after: {
        trackPlayingSceneIndex: params.sceneIndex,
        trackPlayingClipReference: params.expectedClipReference,
        targetIsPlaying: true,
        targetIsTriggered: false,
      },
      verified: true as const,
    }),
    duplicateSessionClip: async (
      params: Parameters<AbletonService["duplicateSessionClip"]>[0],
    ) => ({
      sourceClip: {
        reference: params.expectedClipReference,
        trackReference: params.expectedReference,
        trackIndex: params.index,
        sceneIndex: params.sceneIndex,
        name: "Beat",
        kind: "midi" as const,
        length: 4,
        noteCount: 1,
      },
      clip: {
        reference: "00000000-0000-4000-8000-000000000011",
        trackReference: params.expectedDestinationTrackReference,
        trackIndex: params.destinationTrackIndex,
        sceneIndex: params.destinationSceneIndex,
        name: "Beat",
        kind: "midi" as const,
        length: 4,
        noteCount: 1,
      },
      verified: true as const,
    }),
    deleteSessionClip: async (
      params: Parameters<AbletonService["deleteSessionClip"]>[0],
    ) => ({
      clip: {
        reference: params.expectedClipReference,
        trackReference: params.expectedReference,
        trackIndex: params.index,
        sceneIndex: params.sceneIndex,
        name: "Beat",
        kind: "midi" as const,
        length: 4,
        noteCount: 1,
      },
      beforeClipCount: 2,
      afterClipCount: 1,
      verified: true as const,
    }),
    setSessionClipProperties: async (
      params: Parameters<AbletonService["setSessionClipProperties"]>[0],
    ) => ({
      clip: {
        reference: params.expectedClipReference,
        trackReference: params.expectedReference,
        trackIndex: params.index,
        sceneIndex: params.sceneIndex,
        name: params.name ?? "Beat",
        kind: "midi" as const,
        length: 4,
        noteCount: 1,
      },
      before: { name: "Beat", muted: false, looping: true },
      after: {
        name: params.name ?? "Beat",
        muted: params.muted ?? false,
        looping: params.looping ?? true,
      },
      verified: true as const,
    }),
  };
}

function arrangementTransportServices() {
  return {
    inspectArrangementTransport: async (
      params: Parameters<AbletonService["inspectArrangementTransport"]>[0],
    ) => ({
      loop: { enabled: false, start: 0, length: 16 },
      cuePoints: [],
      totalCuePoints: 0,
      offset: params.offset,
      limit: params.limit,
    }),
    setArrangementLoop: async (
      params: Parameters<AbletonService["setArrangementLoop"]>[0],
    ) => ({
      before: { enabled: false, start: 0, length: 16 },
      after: {
        enabled: params.enabled ?? false,
        start: params.start ?? 0,
        length: params.length ?? 16,
      },
      verified: true as const,
    }),
    createCuePoint: async (
      params: Parameters<AbletonService["createCuePoint"]>[0],
    ) => ({
      cuePoint: {
        reference: "00000000-0000-4000-8000-000000000030",
        name: params.name ?? "3",
        time: params.time,
      },
      beforeCuePointCount: 2,
      afterCuePointCount: 3,
      verified: true as const,
    }),
    deleteCuePoint: async (
      params: Parameters<AbletonService["deleteCuePoint"]>[0],
    ) => ({
      cuePoint: {
        reference: params.expectedReference,
        name: params.expectedName,
        time: params.expectedTime,
      },
      beforeCuePointCount: 3,
      afterCuePointCount: 2,
      verified: true as const,
    }),
  };
}

function deviceServices() {
  const device = {
    reference: "00000000-0000-4000-8000-000000000040",
    trackReference: "00000000-0000-4000-8000-000000000001",
    trackIndex: 0,
    index: 0,
    name: "Operator",
    className: "Operator",
    classDisplayName: "Operator",
    enabled: true,
    parameterCount: 2,
    canHaveChains: false,
    canHaveDrumPads: false,
  };
  const parameter = {
    reference: "00000000-0000-4000-8000-000000000041",
    deviceReference: device.reference,
    index: 1,
    name: "Filter Freq",
    value: 0.5,
    normalizedValue: 0.5,
    min: 0,
    max: 1,
    isQuantized: false,
    isEnabled: true,
    valueItemCount: 0,
  };
  const browserItem = {
    reference: "00000000-0000-4000-8000-000000000050",
    root: "instruments" as const,
    path: [
      { index: 0, name: "Synths" },
      { index: 0, name: "Operator" },
    ],
    name: "Operator",
    uri: "ableton://instruments/operator",
    isFolder: false,
    isLoadable: true,
    isDevice: true,
    source: "instrument",
    isBuiltInDevice: true,
  };
  return {
    inspectDevices: async (
      params: Parameters<AbletonService["inspectDevices"]>[0],
    ) => ({
      devices: [device],
      total: 1,
      offset: params.offset,
      limit: params.limit,
    }),
    inspectDeviceParameters: async (
      params: Parameters<AbletonService["inspectDeviceParameters"]>[0],
    ) => ({
      device,
      parameters: [parameter],
      total: 1,
      offset: params.offset,
      limit: params.limit,
    }),
    inspectBrowserRoots: async () => ({
      roots: [
        {
          ...browserItem,
          path: [],
          name: "Instruments",
          uri: "ableton://instruments",
          isFolder: true,
          isLoadable: false,
          isDevice: false,
          source: "",
          isBuiltInDevice: false,
        },
      ],
      cacheLimit: 512,
    }),
    inspectBrowserChildren: async (
      params: Parameters<AbletonService["inspectBrowserChildren"]>[0],
    ) => ({
      parent: {
        ...browserItem,
        reference: params.expectedItemReference,
        root: params.expectedItemRoot,
        path: params.expectedItemPath,
        name: params.expectedItemName,
        uri: params.expectedItemUri,
        isFolder: true,
        isLoadable: false,
        isDevice: false,
        source: "",
        isBuiltInDevice: false,
      },
      items: [browserItem],
      total: 1,
      hasMore: false,
      offset: params.offset,
      limit: params.limit,
    }),
    searchBrowser: async (
      params: Parameters<AbletonService["searchBrowser"]>[0],
    ) => ({
      query: params.query,
      items: [browserItem],
      visitedNodes: 3,
      truncated: false,
      stopReason: "complete" as const,
      limits: {
        maxNodes: params.maxNodes,
        maxResults: params.maxResults,
        maxDepth: params.maxDepth,
        maxDurationMs: params.maxDurationMs,
      },
    }),
    loadBrowserItem: async (
      params: Parameters<AbletonService["loadBrowserItem"]>[0],
    ) => ({
      track: {
        index: params.index ?? null,
        reference: params.expectedReference,
        name: params.expectedName,
        kind: "midi" as const,
      },
      item: browserItem,
      before: {
        deviceCount: 1,
        deviceReferences: [device.reference],
        deviceNames: [device.name],
        devicesTruncated: false,
        sessionClipCount: 0,
        occupiedSessionSlots: [],
        clipsTruncated: false,
      },
      after: {
        deviceCount: 2,
        deviceReferences: [device.reference, browserItem.reference],
        deviceNames: [device.name, browserItem.name],
        devicesTruncated: false,
        sessionClipCount: 0,
        occupiedSessionSlots: [],
        clipsTruncated: false,
      },
      addedDevices: [{ ...device, name: browserItem.name }],
      addedDevicesTruncated: false,
      reconfiguredDevices: [],
      reconfiguredDevicesTruncated: false,
      mutationMode: "added" as const,
      verified: true as const,
    }),
    inspectRackChains: async (
      params: Parameters<AbletonService["inspectRackChains"]>[0],
    ) => ({
      rack: { ...device, canHaveChains: true },
      chains: [],
      total: 0,
      offset: params.offset,
      limit: params.limit,
    }),
    inspectRackChainDevices: async (
      params: Parameters<AbletonService["inspectRackChainDevices"]>[0],
    ) => ({
      rack: { ...device, canHaveChains: true },
      chain: {
        reference: params.expectedChainReference,
        rackDeviceReference: params.expectedDeviceReference,
        index: params.chainIndex,
        name: params.expectedChainName,
        color: null,
        deviceCount: 0,
      },
      devices: [],
      total: 0,
      offset: params.offset,
      limit: params.limit,
    }),
    inspectDrumRackPads: async (
      params: Parameters<AbletonService["inspectDrumRackPads"]>[0],
    ) => ({
      rack: {
        ...device,
        canHaveChains: true,
        canHaveDrumPads: true,
      },
      pads: [],
      total: 0,
      offset: params.offset,
      limit: params.limit,
    }),
    inspectDrumPadChains: async (
      params: Parameters<AbletonService["inspectDrumPadChains"]>[0],
    ) => ({
      rack: {
        ...device,
        canHaveChains: true,
        canHaveDrumPads: true,
      },
      pad: {
        reference: params.expectedPadReference,
        rackDeviceReference: params.expectedDeviceReference,
        index: params.padIndex,
        note: params.expectedPadNote,
        name: params.expectedPadName,
        mute: false,
        solo: false,
        chainCount: 0,
      },
      chains: [],
      total: 0,
      offset: params.offset,
      limit: params.limit,
    }),
    inspectDrumPadChainDevices: async (
      params: Parameters<AbletonService["inspectDrumPadChainDevices"]>[0],
    ) => ({
      rack: {
        ...device,
        canHaveChains: true,
        canHaveDrumPads: true,
      },
      pad: {
        reference: params.expectedPadReference,
        rackDeviceReference: params.expectedDeviceReference,
        index: params.padIndex,
        note: params.expectedPadNote,
        name: params.expectedPadName,
        mute: false,
        solo: false,
        chainCount: 1,
      },
      chain: {
        reference: params.expectedChainReference,
        rackDeviceReference: params.expectedDeviceReference,
        drumPadReference: params.expectedPadReference,
        drumPadIndex: params.padIndex,
        index: params.chainIndex,
        name: params.expectedChainName,
        color: null,
        deviceCount: 0,
      },
      devices: [],
      total: 0,
      offset: params.offset,
      limit: params.limit,
    }),
    inspectChainMixer: async (
      params: Parameters<AbletonService["inspectChainMixer"]>[0],
    ) => ({
      chainReference: params.target.chain.expectedReference,
      mixer: {
        mute: false,
        solo: false,
        volume: null,
        pan: null,
        sends: [],
      },
    }),
    findDevicePosition: async (
      params: Parameters<AbletonService["findDevicePosition"]>[0],
    ) => ({
      source: {
        kind: "track-device" as const,
        track: {
          index: params.source.track.index ?? null,
          reference: params.source.track.expectedReference,
          name: params.source.track.expectedName,
        },
        device: {
          index: params.source.device.index,
          reference: params.source.device.expectedReference,
          name: params.source.device.expectedName,
        },
      },
      destination: {
        kind: "track" as const,
        track: {
          index: params.destination.track.index ?? null,
          reference: params.destination.track.expectedReference,
          name: params.destination.track.expectedName,
        },
        deviceIndex: params.destination.deviceIndex,
      },
      requestedIndex: params.destination.deviceIndex,
      resolvedIndex: params.destination.deviceIndex,
      apiTargetPosition: params.destination.deviceIndex,
      sameParent: false,
      exact: true,
    }),
    deleteDevice: vi.fn<AbletonService["deleteDevice"]>(),
    moveDevice: async (
      params: Parameters<AbletonService["moveDevice"]>[0],
    ) => ({
      deviceReference: params.source.device.expectedReference,
      before: {
        kind: "track-device" as const,
        track: {
          index: params.source.track.index ?? null,
          reference: params.source.track.expectedReference,
          name: params.source.track.expectedName,
        },
        device: {
          index: params.source.device.index,
          reference: params.source.device.expectedReference,
          name: params.source.device.expectedName,
        },
      },
      after: {
        kind: "track-device" as const,
        track: {
          index: params.destination.track.index ?? null,
          reference: params.destination.track.expectedReference,
          name: params.destination.track.expectedName,
        },
        device: {
          index: params.destination.deviceIndex,
          reference: params.source.device.expectedReference,
          name: params.source.device.expectedName,
        },
      },
      requestedDestinationIndex: params.destination.deviceIndex,
      preflightIndex: params.destination.deviceIndex,
      moveReturnedIndex: params.destination.deviceIndex,
      sameParent: false,
      verified: true as const,
    }),
    setChainProperties: async (
      params: Parameters<AbletonService["setChainProperties"]>[0],
    ) => ({
      chainReference: params.target.chain.expectedReference,
      before: {
        name: params.target.chain.expectedName,
        color: 0x0f_0f_0f,
        colorIndex: 5,
      },
      after: {
        name: params.name ?? params.target.chain.expectedName,
        color: params.colorIndex === undefined ? 0x0f_0f_0f : 0x33_33_33,
        colorIndex: params.colorIndex ?? 5,
      },
      verified: true as const,
    }),
    setChainMixer: async (
      params: Parameters<AbletonService["setChainMixer"]>[0],
    ) => {
      const state = {
        mute: false,
        solo: false,
        volume: null,
        pan: null,
        sends: [],
      };
      return {
        chainReference: params.target.chain.expectedReference,
        before: state,
        after: { ...state, mute: params.mute ?? false },
        verified: true as const,
      };
    },
    setDeviceEnabled: async (
      params: Parameters<AbletonService["setDeviceEnabled"]>[0],
    ) => ({
      device: { ...device, enabled: params.enabled },
      beforeEnabled: !params.enabled,
      afterEnabled: params.enabled,
      verified: true as const,
    }),
    setDeviceParameter: async (
      params: Parameters<AbletonService["setDeviceParameter"]>[0],
    ) => ({
      device,
      before: parameter,
      after: {
        ...parameter,
        value: params.normalizedValue,
        normalizedValue: params.normalizedValue,
      },
      requestedNormalizedValue: params.normalizedValue,
      verified: true as const,
    }),
  };
}

function services(status: Awaited<ReturnType<AbletonService["getStatus"]>>) {
  const agent: AgentService = {
    sessionId: "agent-session",
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    send: vi.fn(async (prompt) => `reply:${prompt}`),
    cancel: vi.fn(async () => true),
    createSession: vi.fn(async () => "created-session"),
    resumeSession: vi.fn(async () => undefined),
  };
  const ableton: AbletonService = {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getStatus: vi.fn(async () => status),
    getCapabilities: vi.fn(async () => ({
      selectedProtocolVersion: PROTOCOL_VERSION,
      liveVersion: "12.1",
      remoteScriptVersion: "0.2.0",
      liveSetId: "set",
      liveSetName: "Test Set",
      saved: true,
      diagnostics: [],
      capabilities: {},
      limits: { maxFrameBytes: 1024, maxBatchItems: 128 },
    })),
    getLiveIdentity: vi.fn(async () => ({
      liveSetId: "set",
      liveSetName: "Test Set",
      saved: true,
      diagnostics: [],
    })),
    ping: vi.fn(async () => ({ pong: true as const })),
    inspectSession: vi.fn(async () => ({
      tempo: 120,
      timeSignature: { numerator: 4, denominator: 4 },
      isPlaying: false,
      trackCount: 0,
      tracks: [],
    })),
    executeScenesOperation: vi.fn(async () => {
      throw new Error("Not implemented by test service");
    }),
    executeTracksOperation: vi.fn(async () => {
      throw new Error("Not implemented by test service");
    }),
    executeMixerRoutingOperation: vi.fn(async () => {
      throw new Error("Not implemented by test service");
    }),
    executeTransportOperation: vi.fn(async () => {
      throw new Error("Not implemented by test service");
    }),
    executeMidiNotesOperation: vi.fn(async () => {
      throw new Error("Not implemented by test service");
    }),
    executeAudioClipsOperation: vi.fn(async () => {
      throw new Error("Not implemented by test service");
    }),
    setTempo: vi.fn(async (tempo: number) => ({
      beforeTempo: 120,
      afterTempo: tempo,
      verified: true,
    })),
    setPlaying: vi.fn(async (isPlaying: boolean) => ({
      beforeIsPlaying: !isPlaying,
      afterIsPlaying: isPlaying,
      verified: true,
    })),
    ...arrangementTransportServices(),
    createTrack: vi.fn(
      async (params: Parameters<AbletonService["createTrack"]>[0]) => ({
        beforeTrackCount: 2,
        afterTrackCount: 3,
        track: {
          index: 2,
          reference: "00000000-0000-4000-8000-000000000003",
          name: params.name ?? "MIDI",
          kind: params.kind,
        },
        verified: true,
      }),
    ),
    deleteTrack: vi.fn(
      async (params: Parameters<AbletonService["deleteTrack"]>[0]) => ({
        beforeTrackCount: 2,
        afterTrackCount: 1,
        track: {
          index: params.index,
          reference: params.expectedReference,
          name: "Track",
          kind: "midi" as const,
        },
        verified: true,
      }),
    ),
    renameTrack: vi.fn(
      async (params: Parameters<AbletonService["renameTrack"]>[0]) => ({
        reference: params.expectedReference,
        index: params.index,
        beforeName: params.expectedName,
        afterName: params.name,
        verified: true as const,
      }),
    ),
    setTrackMixer: vi.fn(
      async (params: Parameters<AbletonService["setTrackMixer"]>[0]) => ({
        reference: params.expectedReference,
        index: params.index,
        before: {
          isMuted: false,
          isSoloed: false,
          isArmed: false,
          volume: 0.8,
          pan: 0,
        },
        after: {
          isMuted: params.isMuted ?? false,
          isSoloed: params.isSoloed ?? false,
          isArmed: params.isArmed ?? false,
          volume: params.volume ?? 0.8,
          pan: params.pan ?? 0,
        },
        verified: true as const,
      }),
    ),
    ...deviceServices(),
    createMidiClip: vi.fn(
      async (params: Parameters<AbletonService["createMidiClip"]>[0]) => ({
        clip: {
          reference: "00000000-0000-4000-8000-000000000010",
          trackReference: params.expectedReference,
          trackIndex: params.index,
          sceneIndex: params.sceneIndex,
          name: params.name ?? "",
          length: params.length,
          noteCount: 0,
        },
        verified: true as const,
      }),
    ),
    inspectMidiNotes: vi.fn(
      async (params: Parameters<AbletonService["inspectMidiNotes"]>[0]) => ({
        clip: {
          reference: params.expectedClipReference,
          trackReference: params.expectedReference,
          trackIndex: params.index,
          sceneIndex: params.sceneIndex,
          name: "Beat",
          length: 4,
          noteCount: 0,
        },
        notes: [],
        totalNotes: 0,
        offset: params.offset,
        limit: params.limit,
        truncated: false,
      }),
    ),
    replaceMidiNotes: vi.fn(
      async (params: Parameters<AbletonService["replaceMidiNotes"]>[0]) => ({
        clip: {
          reference: params.expectedClipReference,
          trackReference: params.expectedReference,
          trackIndex: params.index,
          sceneIndex: params.sceneIndex,
          name: "Beat",
          length: 4,
          noteCount: params.notes.length,
        },
        beforeNoteCount: 0,
        afterNoteCount: params.notes.length,
        verified: true as const,
      }),
    ),
    ...sessionClipServices(),
    createArrangementMidiClip: vi.fn(
      async (
        params: Parameters<AbletonService["createArrangementMidiClip"]>[0],
      ) => ({
        clip: {
          reference: "00000000-0000-4000-8000-000000000020",
          trackReference: params.expectedReference,
          trackIndex: params.index,
          name: params.name ?? "",
          kind: "midi" as const,
          startTime: params.startTime,
          endTime: params.startTime + params.length,
          length: params.length,
          noteCount: 0,
        },
        verified: true as const,
      }),
    ),
    inspectArrangement: vi.fn(
      async (params: Parameters<AbletonService["inspectArrangement"]>[0]) => ({
        clips: [],
        total: 0,
        offset: params.offset,
        limit: params.limit,
      }),
    ),
    inspectArrangementMidiNotes: vi.fn(
      async (
        params: Parameters<AbletonService["inspectArrangementMidiNotes"]>[0],
      ) => ({
        clip: {
          reference: params.expectedClipReference,
          trackReference: params.expectedReference,
          trackIndex: params.index,
          name: "Arrangement Beat",
          kind: "midi" as const,
          startTime: params.expectedStartTime,
          endTime: params.expectedStartTime + 4,
          length: 4,
          noteCount: 0,
        },
        notes: [],
        totalNotes: 0,
        offset: params.offset,
        limit: params.limit,
        truncated: false,
      }),
    ),
    deleteArrangementClip: vi.fn(
      async (
        params: Parameters<AbletonService["deleteArrangementClip"]>[0],
      ) => ({
        clip: {
          reference: params.expectedClipReference,
          trackReference: params.expectedReference,
          trackIndex: params.index,
          name: "Verse",
          kind: "midi" as const,
          startTime: params.expectedStartTime,
          endTime: params.expectedStartTime + 4,
          length: 4,
          noteCount: 0,
        },
        beforeClipCount: 1,
        afterClipCount: 0,
        verified: true as const,
      }),
    ),
    replaceArrangementMidiNotes: vi.fn(
      async (
        params: Parameters<AbletonService["replaceArrangementMidiNotes"]>[0],
      ) => ({
        clip: {
          reference: params.expectedClipReference,
          trackReference: params.expectedReference,
          trackIndex: params.index,
          name: "Verse",
          kind: "midi" as const,
          startTime: params.expectedStartTime,
          endTime: params.expectedStartTime + 4,
          length: 4,
          noteCount: params.notes.length,
        },
        beforeNoteCount: 0,
        afterNoteCount: params.notes.length,
        verified: true as const,
      }),
    ),
    duplicateClipToArrangement: vi.fn(
      async (
        params: Parameters<AbletonService["duplicateClipToArrangement"]>[0],
      ) => ({
        sourceClip: {
          reference: params.expectedClipReference,
          trackReference: params.expectedReference,
          trackIndex: params.index,
          sceneIndex: params.sceneIndex,
          name: "Beat",
          kind: "midi" as const,
          length: 4,
          noteCount: 1,
        },
        clip: {
          reference: "00000000-0000-4000-8000-000000000021",
          trackReference: params.expectedReference,
          trackIndex: params.index,
          name: "Beat",
          kind: "midi" as const,
          startTime: params.destinationTime,
          endTime: params.destinationTime + 4,
          length: 4,
          noteCount: 1,
        },
        beforeClipCount: 1,
        afterClipCount: 2,
        verified: true as const,
      }),
    ),
    fillArrangementRegion: vi.fn(
      async (
        params: Parameters<AbletonService["fillArrangementRegion"]>[0],
      ) => ({
        sourceClip: {
          reference: params.expectedClipReference,
          trackReference: params.expectedReference,
          trackIndex: params.index,
          sceneIndex: params.sceneIndex,
          name: "Beat",
          kind: "midi" as const,
          length: 4,
          noteCount: 1,
        },
        clips: [
          {
            reference: "00000000-0000-4000-8000-000000000022",
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: "Beat",
            kind: "midi" as const,
            startTime: params.regionStart,
            endTime: params.regionStart + 4,
            length: 4,
            noteCount: 1,
          },
        ],
        regionStart: params.regionStart,
        regionEnd: params.regionEnd,
        sourceLength: 4,
        fullTileCount: 1,
        coveredEnd: params.regionStart + 4,
        unusedRemainder: params.regionEnd - params.regionStart - 4,
        beforeClipCount: 1,
        afterClipCount: 2,
        verified: true as const,
      }),
    ),
    setArrangementClipProperties: vi.fn(
      async (
        params: Parameters<AbletonService["setArrangementClipProperties"]>[0],
      ) => ({
        clip: {
          reference: params.expectedClipReference,
          trackReference: params.expectedReference,
          trackIndex: params.index,
          name: params.name ?? "Verse",
          kind: "midi" as const,
          startTime: params.expectedStartTime,
          endTime: params.expectedStartTime + 4,
          length: 4,
          noteCount: 1,
        },
        before: { name: "Verse", muted: false, looping: true },
        after: {
          name: params.name ?? "Verse",
          muted: params.muted ?? false,
          looping: params.looping ?? true,
        },
        verified: true as const,
      }),
    ),
  };
  const events = new InMemoryEventPublisher();
  return { agent, ableton, events, logger: noopLogger };
}

describe("HeadlessApplication", () => {
  it("requires independent global recording evidence and only dispatches inspect", async () => {
    const deps = services({ state: "disconnected" });
    await expect(
      new HeadlessApplication(deps).inspectRecording(),
    ).rejects.toThrow("unavailable");
    const result = {
      action: "inspect" as const,
      state: {
        arrangementRecord: true,
        sessionRecord: true,
        overdub: false,
        sessionAutomationRecord: false,
        punchIn: false,
        punchOut: false,
      },
    };
    const executeRecordingOperation = vi
      .fn<NonNullable<AbletonService["executeRecordingOperation"]>>()
      .mockResolvedValue(result);
    const app = new HeadlessApplication({
      ...deps,
      ableton: { ...deps.ableton, executeRecordingOperation },
    });
    await expect(app.inspectRecording()).resolves.toEqual(result);
    expect(executeRecordingOperation).toHaveBeenCalledExactlyOnceWith({
      action: "inspect",
    });
    executeRecordingOperation.mockResolvedValueOnce({
      action: "inspect",
      state: { targetRecording: false },
    } as never);
    await expect(app.inspectRecording()).rejects.toThrow();
    executeRecordingOperation.mockRejectedValueOnce(
      new Error("global recording unavailable"),
    );
    await expect(app.inspectRecording()).rejects.toThrow(
      "global recording unavailable",
    );
  });

  it("forwards the read-only Session source inspection and fails closed when unavailable", async () => {
    const params = {
      schemaVersion: 1 as const,
      queryId: "00000000-0000-4000-8000-000000000051",
      target: {
        view: "session" as const,
        track: {
          kind: "regular" as const,
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000052",
          expectedName: "Source 1",
        },
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000053",
        expectedClipName: "Clip 1",
      },
    };
    const state = {
      transportPlaying: null,
      globalBeat: null,
      startTimeBeats: null,
      playingPosition: null,
      targetPlaying: null,
      targetTriggered: null,
      targetRecording: null,
      playingSlotIndex: null,
      firedSlotIndex: null,
      selectedClipReference: null,
    };
    const result = inspectSessionListeningSourceResultSchema.parse({
      ...params,
      projectRevision: 7,
      evidence: "message-rate-only",
      nativeAlignment: "unverified",
      sourceKind: "unknown",
      positionUnit: null,
      before: state,
      after: state,
      settings: {
        tempoBpm: null,
        signatureNumerator: null,
        signatureDenominator: null,
        clipSignatureNumerator: null,
        clipSignatureDenominator: null,
        globalQuantization: null,
        launchQuantization: null,
        launchMode: null,
        legato: null,
        followActionEnabled: null,
        startMarker: null,
        endMarker: null,
        loopStart: null,
        loopEnd: null,
        looping: null,
      },
    });
    const deps = services({ state: "disconnected" });
    await expect(
      new HeadlessApplication(deps).inspectSessionListeningSource(params),
    ).rejects.toThrow("unavailable");
    const inspectSessionListeningSource = vi.fn(async () => result);
    const app = new HeadlessApplication({
      ...deps,
      ableton: { ...deps.ableton, inspectSessionListeningSource },
    });
    await expect(app.inspectSessionListeningSource(params)).resolves.toEqual(
      result,
    );
    expect(inspectSessionListeningSource).toHaveBeenCalledExactlyOnceWith(
      params,
    );
    inspectSessionListeningSource.mockRejectedValueOnce(
      new Error("bridge unavailable"),
    );
    await expect(app.inspectSessionListeningSource(params)).rejects.toThrow(
      "bridge unavailable",
    );
    const withoutAudio: AbletonService = { ...deps.ableton };
    delete withoutAudio.executeAudioClipsOperation;
    await expect(
      new HeadlessApplication({
        ...deps,
        ableton: withoutAudio,
      }).inspectSessionListeningPreflight(params),
    ).rejects.toThrow("unavailable");
    const audio = audioClipSummarySchema.parse({
      reference: params.target.expectedClipReference,
      name: params.target.expectedClipName,
      length: 4,
      gain: 1,
      pitchCoarse: 0,
      pitchFine: 0,
      warping: true,
      warpMode: 0,
      availableWarpModes: [0],
      startMarker: 0,
      endMarker: 4,
      loopStart: 0,
      loopEnd: 4,
      looping: true,
      ramMode: false,
      filePath: "/loaded/actual.wav",
      sampleLength: 88_200,
      sampleRate: 44_100,
    });
    const recording = {
      action: "inspect" as const,
      state: {
        arrangementRecord: false,
        sessionRecord: false,
        overdub: false,
        sessionAutomationRecord: false,
        punchIn: false,
        punchOut: false,
      },
    };
    const executeAudioClipsOperation = vi
      .fn<NonNullable<AbletonService["executeAudioClipsOperation"]>>()
      .mockResolvedValue({ action: "inspect", clip: audio });
    const executeRecordingOperation = vi
      .fn<NonNullable<AbletonService["executeRecordingOperation"]>>()
      .mockResolvedValue(recording);
    const compound = new HeadlessApplication({
      ...deps,
      ableton: {
        ...deps.ableton,
        inspectSessionListeningSource,
        executeAudioClipsOperation,
        executeRecordingOperation,
      },
    });
    await expect(
      compound.inspectSessionListeningPreflight(params),
    ).resolves.toEqual({
      source: result,
      audio,
      recording,
    });
    expect(executeAudioClipsOperation).toHaveBeenCalledExactlyOnceWith({
      action: "inspect",
      target: params.target,
    });
    expect(executeRecordingOperation).toHaveBeenCalledExactlyOnceWith({
      action: "inspect",
    });
    executeAudioClipsOperation.mockResolvedValueOnce({
      action: "inspect",
      clip: { ...audio, filePath: null, sampleRate: null },
    });
    await expect(
      compound.inspectSessionListeningPreflight(params),
    ).resolves.toMatchObject({
      audio: { filePath: null, sampleRate: null },
    });
    for (const foreign of [
      { ...audio, reference: "00000000-0000-4000-8000-000000000099" },
      { ...audio, name: "Other clip" },
    ]) {
      executeAudioClipsOperation.mockResolvedValueOnce({
        action: "inspect",
        clip: foreign,
      });
      await expect(
        compound.inspectSessionListeningPreflight(params),
      ).rejects.toThrow("did not match");
    }
    executeAudioClipsOperation.mockRejectedValueOnce(
      new Error("audio inspection cancelled"),
    );
    await expect(
      compound.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("audio inspection cancelled");
    expect(executeRecordingOperation).toHaveBeenCalledTimes(2);
    const audioReads = executeAudioClipsOperation.mock.calls.length;
    inspectSessionListeningSource.mockRejectedValueOnce(
      new Error("source unavailable"),
    );
    await expect(
      compound.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("source unavailable");
    expect(executeAudioClipsOperation).toHaveBeenCalledTimes(audioReads);
    executeRecordingOperation.mockRejectedValueOnce(
      new Error("recording unavailable"),
    );
    await expect(
      compound.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("recording unavailable");

    const midiSource = inspectSessionListeningSourceResultSchema.parse({
      ...result,
      sourceKind: "midi",
      positionUnit: "beats",
    });
    inspectSessionListeningSource.mockResolvedValue(midiSource);
    const midi = {
      clip: {
        reference: params.target.expectedClipReference,
        trackReference: params.target.track.expectedReference,
        trackIndex: params.target.track.index,
        sceneIndex: params.target.sceneIndex,
        name: params.target.expectedClipName,
        length: 4,
        noteCount: 1,
      },
      notes: [
        { pitch: 69, startTime: 0, duration: 0.25, velocity: 100, mute: false },
      ],
      totalNotes: 1,
      offset: 0,
      limit: 2048,
      truncated: false,
    };
    const inspectMidiNotes = vi
      .fn<AbletonService["inspectMidiNotes"]>()
      .mockResolvedValue(midi);
    const device = {
      reference: "00000000-0000-4000-8000-000000000054",
      trackReference: params.target.track.expectedReference,
      trackIndex: params.target.track.index,
      index: 0,
      name: "Instrument",
      className: "Operator",
      classDisplayName: "Operator",
      enabled: true,
      parameterCount: 1,
      canHaveChains: false,
      canHaveDrumPads: false,
    };
    const inventory = { devices: [device], total: 1, offset: 0, limit: 8 };
    const parameterInspection = {
      device,
      parameters: [
        {
          reference: "00000000-0000-4000-8000-000000000055",
          deviceReference: device.reference,
          index: 0,
          name: "Level",
          value: 0.5,
          normalizedValue: 0.5,
          min: 0,
          max: 1,
          isEnabled: true,
          isQuantized: false,
          valueItemCount: 0,
        },
      ],
      offset: 0,
      limit: 256,
      total: 1,
    };
    const inspectDevices = vi
      .fn<AbletonService["inspectDevices"]>()
      .mockResolvedValue(inventory);
    const inspectDeviceParameters = vi
      .fn<AbletonService["inspectDeviceParameters"]>()
      .mockResolvedValue(parameterInspection);
    const midiApp = new HeadlessApplication({
      ...deps,
      ableton: {
        ...withoutAudio,
        inspectSessionListeningSource,
        inspectMidiNotes,
        inspectDevices,
        inspectDeviceParameters,
        executeRecordingOperation,
      },
    });
    await expect(
      midiApp.inspectSessionListeningPreflight(params),
    ).resolves.toEqual({
      source: midiSource,
      midi,
      recording,
      instrumentChain: {
        before: inventory,
        devices: [parameterInspection],
        after: inventory,
      },
    });
    expect(inspectDevices).toHaveBeenCalledTimes(2);
    expect(inspectDevices).toHaveBeenCalledWith({
      index: params.target.track.index,
      expectedReference: params.target.track.expectedReference,
      expectedName: params.target.track.expectedName,
      offset: 0,
      limit: 8,
    });
    expect(inspectDeviceParameters).toHaveBeenCalledExactlyOnceWith({
      index: params.target.track.index,
      expectedReference: params.target.track.expectedReference,
      expectedName: params.target.track.expectedName,
      deviceIndex: 0,
      expectedDeviceReference: device.reference,
      expectedDeviceName: device.name,
      offset: 0,
      limit: 256,
    });
    expect(inspectMidiNotes).toHaveBeenCalledExactlyOnceWith({
      index: params.target.track.index,
      expectedReference: params.target.track.expectedReference,
      expectedName: params.target.track.expectedName,
      sceneIndex: params.target.sceneIndex,
      expectedClipReference: params.target.expectedClipReference,
      offset: 0,
      limit: 2048,
    });
    for (const patch of [
      { reference: "00000000-0000-4000-8000-000000000099" },
      { trackReference: "00000000-0000-4000-8000-000000000099" },
      { trackIndex: 1 },
      { sceneIndex: 1 },
      { name: "Other clip" },
      { noteCount: 2 },
    ]) {
      inspectMidiNotes.mockResolvedValueOnce({
        ...midi,
        clip: { ...midi.clip, ...patch },
      });
      await expect(
        midiApp.inspectSessionListeningPreflight(params),
      ).rejects.toThrow();
    }
    for (const patch of [
      { truncated: true },
      { offset: 1 },
      { totalNotes: 2 },
      { notes: [] },
    ]) {
      inspectMidiNotes.mockResolvedValueOnce({ ...midi, ...patch });
      await expect(
        midiApp.inspectSessionListeningPreflight(params),
      ).rejects.toThrow();
    }
    const recordingReads = executeRecordingOperation.mock.calls.length;
    inspectMidiNotes.mockRejectedValueOnce(new Error("MIDI read cancelled"));
    await expect(
      midiApp.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("MIDI read cancelled");
    expect(executeRecordingOperation).toHaveBeenCalledTimes(recordingReads);
    expect(executeAudioClipsOperation).toHaveBeenCalledTimes(audioReads + 1);
    for (const change of [
      { total: 2 },
      { offset: 1 },
      { devices: [{ ...device, trackIndex: 1 }] },
      { devices: [{ ...device, canHaveChains: true }] },
      { devices: [{ ...device, parameterCount: 257 }] },
    ]) {
      const parameterReads = inspectDeviceParameters.mock.calls.length;
      inspectDevices.mockResolvedValueOnce({ ...inventory, ...change });
      await expect(
        midiApp.inspectSessionListeningPreflight(params),
      ).rejects.toThrow();
      expect(inspectDeviceParameters).toHaveBeenCalledTimes(parameterReads);
    }
    inspectDeviceParameters.mockResolvedValueOnce({
      ...parameterInspection,
      parameters: [],
    });
    await expect(
      midiApp.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("complete parameters");
    inspectDevices.mockResolvedValueOnce(inventory).mockResolvedValueOnce({
      ...inventory,
      devices: [{ ...device, enabled: false }],
    });
    await expect(
      midiApp.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("inventory changed");
    const deviceReads = inspectDevices.mock.calls.length;
    const recordingReadsBeforeCancellation =
      executeRecordingOperation.mock.calls.length;
    inspectDeviceParameters.mockRejectedValueOnce(
      new Error("device parameter read cancelled"),
    );
    await expect(
      midiApp.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("device parameter read cancelled");
    expect(inspectDevices).toHaveBeenCalledTimes(deviceReads + 1);
    expect(executeRecordingOperation).toHaveBeenCalledTimes(
      recordingReadsBeforeCancellation,
    );
    inspectDevices.mockRejectedValueOnce(
      new Error("device inventory unavailable"),
    );
    await expect(
      midiApp.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("device inventory unavailable");
    const rack = { ...device, canHaveChains: true };
    const rackInventory = {
      ...inventory,
      devices: [rack],
      instrumentTree: [
        {
          path: "0",
          device: rack,
          parameters: parameterInspection.parameters,
          chains: [],
          pads: [],
        },
      ],
    };
    inspectDevices.mockResolvedValue(rackInventory);
    inspectDeviceParameters.mockResolvedValue({
      ...parameterInspection,
      device: rack,
    });
    await expect(
      midiApp.inspectSessionListeningPreflight(params),
    ).resolves.toMatchObject({
      instrumentChain: { before: rackInventory, after: rackInventory },
    });
    expect(inspectDevices).toHaveBeenLastCalledWith(
      expect.objectContaining({ includeInstrumentTree: true }),
    );
    const readsBeforeTreeCancellation =
      inspectDeviceParameters.mock.calls.length;
    inspectDevices
      .mockResolvedValueOnce(rackInventory)
      .mockRejectedValueOnce(new Error("tree read cancelled"));
    await expect(
      midiApp.inspectSessionListeningPreflight(params),
    ).rejects.toThrow("tree read cancelled");
    expect(inspectDeviceParameters).toHaveBeenCalledTimes(
      readsBeforeTreeCancellation,
    );
  });

  it("starts services and publishes lifecycle in order", async () => {
    const deps = services({ state: "disconnected" });
    const events: AppEvent[] = [];
    deps.events.subscribe((event) => events.push(event));
    const application = new HeadlessApplication(deps);

    await application.start();

    expect(application.state).toBe("degraded");
    expect(events.map((event) => event.type)).toEqual([
      "lifecycle.changed",
      "ableton.connection_changed",
      "lifecycle.changed",
    ]);
  });

  it("enters degraded state when Ableton reports an error", async () => {
    const application = new HeadlessApplication(
      services({ state: "error", code: "offline", message: "not connected" }),
    );
    await application.start();
    expect(application.state).toBe("degraded");
  });

  it("stops the agent before the Ableton service", async () => {
    const order: string[] = [];
    const deps = services({ state: "disconnected" });
    deps.agent.stop = vi.fn(async () => {
      order.push("agent");
    });
    deps.ableton.stop = vi.fn(async () => {
      order.push("ableton");
    });
    const application = new HeadlessApplication(deps);

    await application.start();
    await application.stop();

    expect(order).toEqual(["agent", "ableton"]);
    expect(application.state).toBe("stopped");
  });
});

describe("CopilotAgentService", () => {
  it("creates a restricted session and forwards a prompt", async () => {
    vi.useFakeTimers();
    expect(DEFAULT_AGENT_TURN_TIMEOUT_MS).toBe(0);
    let turnTimeoutMs = 180_000;
    let reasoningSummary: "concise" | "detailed" = "concise";
    let config: SessionConfig | undefined;
    let resumedConfig: SessionConfig | undefined;
    const disconnect = vi.fn(() => Promise.resolve());
    const stop = vi.fn(() => Promise.resolve([]));
    const abort = vi.fn(() => Promise.resolve());
    const requestToolApproval = vi.fn(() => Promise.resolve(true));
    const runtimeEvents: AgentRuntimeEvent[] = [];
    const jobId = "00000000-0000-4000-8000-000000000070";
    const correlationId = "00000000-0000-4000-8000-000000000071";
    const traceId = "00000000-0000-4000-8000-000000000072";
    let receivedRecordingParams: unknown;
    let jobStatus: "running" | "completed" = "running";
    const workflowJob = () => ({
      jobId,
      kind: "timed-session-recording" as const,
      status: jobStatus,
      progress: jobStatus === "completed" ? 1 : 0.25,
      createdAt: "2026-09-14T00:00:00.000Z",
      updatedAt: "2026-09-14T00:00:01.000Z",
      correlationId,
      traceId,
      ...(jobStatus === "completed" ? { result: { verified: true } } : {}),
    });
    const renameTrack = vi.fn(
      (params: Parameters<CopilotAgentServiceOptions["renameTrack"]>[0]) =>
        Promise.resolve({
          reference: params.expectedReference,
          index: params.index,
          beforeName: params.expectedName,
          afterName: params.name,
          verified: true as const,
        }),
    );
    const appEvents: AppEvent[] = [];
    const events = new InMemoryEventPublisher();
    events.subscribe((event) => appEvents.push(event));
    const listeners = new Set<(event: SessionEvent) => void>();
    const emit = (event: SessionEvent): void => {
      for (const listener of listeners) listener(event);
    };
    const send = vi.fn(
      async (message: {
        prompt: string;
        agentMode?: "interactive" | "plan";
      }) => {
        if (message.prompt === "Check the connection") {
          emit({
            type: "assistant.turn_start",
            id: "turn-start-1",
            parentId: null,
            timestamp: new Date().toISOString(),
            data: { turnId: "turn-1", model: "claude-sonnet-4.6" },
          });
          emit({
            type: "assistant.intent",
            id: "intent-1",
            parentId: "turn-start-1",
            timestamp: new Date().toISOString(),
            ephemeral: true,
            data: { intent: "Inspecting the current connection" },
          });
          emit({
            type: "assistant.reasoning_delta",
            id: "reasoning-delta-1",
            parentId: "intent-1",
            timestamp: new Date().toISOString(),
            ephemeral: true,
            data: {
              reasoningId: "reasoning-1",
              deltaContent: "Checking the bridge ",
            },
          });
          emit({
            type: "assistant.streaming_delta",
            id: "streaming-1",
            parentId: "reasoning-delta-1",
            timestamp: new Date().toISOString(),
            ephemeral: true,
            data: { totalResponseSizeBytes: 24 },
          });
          emit({
            type: "assistant.message_delta",
            id: "message-delta-1",
            parentId: "streaming-1",
            timestamp: new Date().toISOString(),
            ephemeral: true,
            data: {
              messageId: "message-1",
              deltaContent: "Ableton is connected.",
            },
          });
          emit({
            type: "assistant.reasoning",
            id: "reasoning-1",
            parentId: "message-delta-1",
            timestamp: new Date().toISOString(),
            data: {
              reasoningId: "reasoning-1",
              content: "Checked the bridge connection.",
            },
          });
          emit({
            type: "assistant.message",
            id: "assistant-1",
            parentId: null,
            timestamp: new Date().toISOString(),
            data: {
              messageId: "message-1",
              content: "Ableton is connected.",
            },
          });
          emit({
            type: "assistant.turn_end",
            id: "turn-end-1",
            parentId: "assistant-1",
            timestamp: new Date().toISOString(),
            data: { turnId: "turn-1", model: "claude-sonnet-4.6" },
          });
          emit({
            type: "session.idle",
            id: "idle-1",
            parentId: null,
            timestamp: new Date().toISOString(),
            ephemeral: true,
            data: { mode: "interactive" },
          });
        } else {
          emit({
            type: "tool.execution_start",
            id: "mutation-start",
            parentId: null,
            timestamp: new Date().toISOString(),
            data: {
              toolCallId: "mutation-call",
              toolName: "ableton_arrangement",
              arguments: {
                action: "fill-region",
                regionStart: 0,
                regionEnd: 32,
              },
            },
          });
          emit({
            type: "tool.execution_start",
            id: "read-start",
            parentId: null,
            timestamp: new Date().toISOString(),
            data: {
              toolCallId: "read-call",
              toolName: "ableton_arrangement",
              arguments: { action: "inspect" },
            },
          });
        }
        return `message-${send.mock.calls.length}`;
      },
    );
    const service = new CopilotAgentService({
      events,
      currentIdentityContext: () => ({
        liveSetId: "set",
        liveProjectId: "project",
        appSessionId: "app-session",
      }),
      runtimeObserver: {
        enqueue: (event) => runtimeEvents.push(event),
      },
      model: "claude-sonnet-4.6",
      reasoningEffort: "high",
      reasoningSummary: () => reasoningSummary,
      turnTimeoutMs: () => turnTimeoutMs,
      getAbletonStatus: () =>
        Promise.resolve({
          state: "connected",
          liveVersion: "12.1",
          remoteScriptVersion: "0.1.0",
          liveSetId: "set",
          liveSetName: "Test Set",
          saved: true,
        }),
      inspectSession: () =>
        Promise.resolve({
          tempo: 120,
          timeSignature: { numerator: 4, denominator: 4 },
          isPlaying: false,
          trackCount: 0,
          tracks: [],
        }),
      setTempo: (tempo) =>
        Promise.resolve({
          beforeTempo: 120,
          afterTempo: tempo,
          verified: true,
        }),
      setPlaying: (isPlaying) =>
        Promise.resolve({
          beforeIsPlaying: !isPlaying,
          afterIsPlaying: isPlaying,
          verified: true,
        }),
      ...arrangementTransportServices(),
      createTrack: (params) =>
        Promise.resolve({
          beforeTrackCount: 2,
          afterTrackCount: 3,
          track: {
            index: 2,
            reference: "00000000-0000-4000-8000-000000000003",
            name: params.name ?? "MIDI",
            kind: params.kind,
          },
          verified: true,
        }),
      deleteTrack: (params) =>
        Promise.resolve({
          beforeTrackCount: 2,
          afterTrackCount: 1,
          track: {
            index: params.index,
            reference: params.expectedReference,
            name: "Track",
            kind: "midi" as const,
          },
          verified: true,
        }),
      renameTrack,
      setTrackMixer: (params) =>
        Promise.resolve({
          reference: params.expectedReference,
          index: params.index,
          before: {
            isMuted: false,
            isSoloed: false,
            isArmed: false,
            volume: 0.8,
            pan: 0,
          },
          after: {
            isMuted: params.isMuted ?? false,
            isSoloed: params.isSoloed ?? false,
            isArmed: params.isArmed ?? false,
            volume: params.volume ?? 0.8,
            pan: params.pan ?? 0,
          },
          verified: true,
        }),
      ...deviceServices(),
      createMidiClip: (params) =>
        Promise.resolve({
          clip: {
            reference: "00000000-0000-4000-8000-000000000010",
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: params.name ?? "",
            length: params.length,
            noteCount: 0,
          },
          verified: true,
        }),
      replaceMidiNotes: (params) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: "Beat",
            length: 4,
            noteCount: params.notes.length,
          },
          beforeNoteCount: 0,
          afterNoteCount: params.notes.length,
          verified: true,
        }),
      ...sessionClipServices(),
      createArrangementMidiClip: (params) =>
        Promise.resolve({
          clip: {
            reference: "00000000-0000-4000-8000-000000000020",
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: params.name ?? "",
            kind: "midi" as const,
            startTime: params.startTime,
            endTime: params.startTime + params.length,
            length: params.length,
            noteCount: 0,
          },
          verified: true,
        }),
      inspectArrangement: (params) =>
        Promise.resolve({
          clips: [],
          total: 0,
          offset: params.offset,
          limit: params.limit,
        }),
      deleteArrangementClip: (params) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: "Verse",
            kind: "midi" as const,
            startTime: params.expectedStartTime,
            endTime: params.expectedStartTime + 4,
            length: 4,
            noteCount: 0,
          },
          beforeClipCount: 1,
          afterClipCount: 0,
          verified: true,
        }),
      replaceArrangementMidiNotes: (params) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: "Verse",
            kind: "midi" as const,
            startTime: params.expectedStartTime,
            endTime: params.expectedStartTime + 4,
            length: 4,
            noteCount: params.notes.length,
          },
          beforeNoteCount: 0,
          afterNoteCount: params.notes.length,
          verified: true as const,
        }),
      duplicateClipToArrangement: (params) =>
        Promise.resolve({
          sourceClip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: "Beat",
            kind: "midi" as const,
            length: 4,
            noteCount: 1,
          },
          clip: {
            reference: "00000000-0000-4000-8000-000000000021",
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: "Beat",
            kind: "midi" as const,
            startTime: params.destinationTime,
            endTime: params.destinationTime + 4,
            length: 4,
            noteCount: 1,
          },
          beforeClipCount: 1,
          afterClipCount: 2,
          verified: true as const,
        }),
      fillArrangementRegion: (params) =>
        Promise.resolve({
          sourceClip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: "Beat",
            kind: "midi" as const,
            length: 4,
            noteCount: 1,
          },
          clips: [
            {
              reference: "00000000-0000-4000-8000-000000000022",
              trackReference: params.expectedReference,
              trackIndex: params.index,
              name: "Beat",
              kind: "midi" as const,
              startTime: params.regionStart,
              endTime: params.regionStart + 4,
              length: 4,
              noteCount: 1,
            },
          ],
          regionStart: params.regionStart,
          regionEnd: params.regionEnd,
          sourceLength: 4,
          fullTileCount: 1,
          coveredEnd: params.regionStart + 4,
          unusedRemainder: params.regionEnd - params.regionStart - 4,
          beforeClipCount: 1,
          afterClipCount: 2,
          verified: true as const,
        }),
      setArrangementClipProperties: (params) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: params.name ?? "Verse",
            kind: "midi" as const,
            startTime: params.expectedStartTime,
            endTime: params.expectedStartTime + 4,
            length: 4,
            noteCount: 1,
          },
          before: { name: "Verse", muted: false, looping: true },
          after: {
            name: params.name ?? "Verse",
            muted: params.muted ?? false,
            looping: params.looping ?? true,
          },
          verified: true as const,
        }),
      executeRecordingOperation: (params) => {
        receivedRecordingParams = params;
        return Promise.resolve({
          action: params.action as "record-session-slot",
          job: workflowJob(),
          recordingIntent: "record" as const,
        });
      },
      executeWorkflowJobOperation: (params) =>
        Promise.resolve({
          action: params.action as "get",
          job: workflowJob(),
        }),
      requestToolApproval,
      clientFactory: () => ({
        createSession: (received) => {
          config = received;
          return Promise.resolve({
            sessionId: "session-1",
            send,
            abort,
            disconnect,
            on: (receivedListener) => {
              listeners.add(receivedListener);
              return () => listeners.delete(receivedListener);
            },
          });
        },
        resumeSession: (_sessionId, received) => {
          resumedConfig = received;
          return Promise.resolve({
            sessionId: "session-1",
            send,
            abort,
            disconnect,
            on: (receivedListener) => {
              listeners.add(receivedListener);
              return () => listeners.delete(receivedListener);
            },
          });
        },
        stop,
      }),
    });

    await service.start();
    const response = await service.send("Check the connection");
    reasoningSummary = "detailed";
    turnTimeoutMs = 250;
    const timedOut = service.send("Take too long");
    await vi.advanceTimersByTimeAsync(250);
    await expect(timedOut).rejects.toMatchObject({
      name: "AgentTurnTimeoutError",
      timeoutMs: 250,
    });
    type TestTool = {
      name: string;
      handler: (
        args: unknown,
        invocation: { toolCallId: string; arguments?: unknown },
      ) => Promise<unknown>;
    };
    const configuredTools = config?.tools as unknown as TestTool[];
    const recordingTool = configuredTools.find(
      (tool) => tool.name === "ableton_recording",
    );
    const renameTool = configuredTools.find(
      (tool) => tool.name === "ableton_tracks",
    );
    if (recordingTool === undefined || renameTool === undefined) {
      throw new Error("Expected recording and rename tools");
    }
    const invalidRecordingArguments = { action: "set-punch" };
    const invalidRecordingResult = (await recordingTool.handler(
      invalidRecordingArguments,
      {
        toolCallId: "recording-invalid",
        arguments: invalidRecordingArguments,
      },
    )) as { error?: string };
    expect(parseAbletonToolFailure(invalidRecordingResult.error)).toMatchObject(
      {
        code: "invalid_tool_arguments",
        retryable: true,
      },
    );
    expect(
      runtimeEvents.filter(
        (event) =>
          event.data.toolCallId === "recording-invalid" &&
          (event.type === "agent.operation.requested" ||
            event.type === "agent.operation.failed"),
      ),
    ).toHaveLength(2);
    await recordingTool.handler(
      {
        action: "record-session-slot",
        target: {
          track: {
            kind: "regular",
            index: 0,
            expectedReference: "00000000-0000-4000-8000-000000000001",
            expectedName: "Drums",
          },
          sceneIndex: 0,
          expectedSceneReference: "00000000-0000-4000-8000-000000000002",
          expectedSceneName: "Verse",
          expectedHasClip: false,
        },
        durationBeats: 4,
      },
      { toolCallId: "recording-1" },
    );
    const receivedRecording = recordingCommandParamsSchema.parse(
      receivedRecordingParams,
    );
    if (receivedRecording.action !== "record-session-slot") {
      throw new Error("Expected runtime-enriched recording parameters");
    }
    expect(receivedRecording.runtimeContext.ownerId).not.toHaveLength(0);
    expect(receivedRecording.runtimeContext.correlationId).not.toHaveLength(0);
    expect(receivedRecording.runtimeContext.causationId).toBe("recording-1");
    expect(receivedRecording.runtimeContext.traceId).not.toHaveLength(0);
    expect(receivedRecording.runtimeContext.trackReferences).toEqual([
      "00000000-0000-4000-8000-000000000001",
    ]);
    const renamePromise = renameTool.handler(
      {
        action: "rename",
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        name: "Drums 2",
      },
      { toolCallId: "rename-1" },
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(renameTrack).not.toHaveBeenCalled();
    expect(
      runtimeEvents.some(
        (event) =>
          event.type === "agent.operation.completed" &&
          event.data.toolCallId === "recording-1",
      ),
    ).toBe(false);
    jobStatus = "completed";
    await vi.advanceTimersByTimeAsync(50);
    await renamePromise;
    expect(renameTrack).toHaveBeenCalledOnce();
    expect(
      runtimeEvents.some(
        (event) =>
          event.type === "agent.operation.completed" &&
          event.data.toolCallId === "recording-1",
      ),
    ).toBe(true);
    await service.stop();
    vi.useRealTimers();

    expect(response).toBe("Ableton is connected.");
    expect(config?.streaming).toBe(true);
    expect(config?.reasoningSummary).toBe("concise");
    expect(resumedConfig?.streaming).toBe(true);
    expect(resumedConfig?.reasoningSummary).toBe("detailed");
    expect(
      appEvents
        .filter((event) => event.type === "agent.working_update")
        .map((event) => event.update.kind),
    ).toEqual([
      "started",
      "intent",
      "reasoning_delta",
      "streaming",
      "reasoning_complete",
      "finished",
      "started",
      "finished",
    ]);
    expect(config?.availableTools).toEqual([
      "custom:ableton_session",
      "custom:ableton_tracks",
      "custom:ableton_mixer_routing",
      "custom:ableton_transport",
      "custom:ableton_session_clips",
      "custom:ableton_arrangement",
      "custom:ableton_devices",
      "custom:ableton_browser",
      "custom:ableton_scenes",
      "custom:ableton_midi_notes",
      "custom:ableton_audio_clips",
      "custom:ableton_recording",
      "custom:ableton_grooves",
      "custom:ableton_selection_view",
      "custom:ableton_live_history",
      "custom:ableton_browser_adapters",
      "custom:ableton_session_automation",
      "custom:ableton_arrangement_automation",
      "custom:ableton_warp_markers",
      "custom:ableton_special_devices",
      "custom:ableton_workflow_jobs",
      "custom:set_sql_search",
      "custom:read_plan",
      "custom:write_plan",
      "builtin:ask_user",
      "builtin:exit_plan_mode",
    ]);
    expect(config?.tools).toHaveLength(24);
    expect(config?.customAgents).toEqual([
      {
        name: "default-agent",
        displayName: "Signature",
        description:
          "Primary Ableton Live production assistant for the current session.",
        prompt:
          "Act as the general-purpose Ableton production agent for the current Live Set. Inspect when needed, then directly perform the user's requested supported edits with the available tools. Mutations are restricted by tool approval, edit scope, connection, and automatic-analysis policies. Follow the session system message and clearly report observed state, applied changes, and real limitations.\n\nFor questions about prior Live Sets, saves, devices, clips, or agent trajectories, use set_sql_search against the local read-only Set History views. Treat it as historical evidence and inspect the current Live Set before acting.",
        infer: false,
      },
    ]);
    expect(config?.agent).toBe("default-agent");
    expect(config).not.toHaveProperty("skillDirectories");
    expect(config?.systemMessage?.mode).toBeUndefined();
    expect(config?.systemMessage?.content).toContain(
      "Ableton Live production assistant",
    );
    expect(config?.systemMessage?.content).toContain(
      '"type":"identity_initial"',
    );
    expect(config?.systemMessage?.content).toContain('"appSessionId":');
    expect(config?.systemMessage?.content).not.toContain(
      "Active plan-mode reminder",
    );
    expect(config?.onExitPlanModeRequest).toBeTypeOf("function");
    expect(config?.askUserVariant).toBe("elicitation");
    expect(config?.toolSearch).toEqual({ enabled: false });
    expect(config?.onUserInputRequest).toBeTypeOf("function");
    expect(config?.onElicitationRequest).toBeTypeOf("function");
    expect(
      config?.tools?.find(({ name }) => name === "read_plan"),
    ).toMatchObject({ skipPermission: true, defer: "never" });
    expect(
      config?.tools?.find(({ name }) => name === "write_plan"),
    ).toMatchObject({ skipPermission: true, defer: "never" });
    await expect(
      config?.onPermissionRequest?.(
        {
          kind: "custom-tool",
          toolName: "write_plan",
          toolDescription: "Write plan",
          args: { content: "# Plan" },
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requestToolApproval).not.toHaveBeenCalled();
    await expect(
      config?.onPermissionRequest?.(
        {
          kind: "custom-tool",
          toolName: "ableton_devices",
          toolDescription: "Device operations",
          args: { action: "get", index: 1 },
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    const invalidDevicePermission = runtimeEvents.find(
      (event) =>
        event.type === "agent.permission.requested" &&
        (
          event.data.request as
            { args?: Readonly<Record<string, unknown>> } | undefined
        )?.args?.action === "get",
    );
    expect(invalidDevicePermission?.data).not.toHaveProperty(
      "operationMetadata",
    );
    expect(requestToolApproval).not.toHaveBeenCalled();
    expect(
      config?.hooks?.onPreToolUse?.(
        {
          sessionId: "session",
          timestamp: new Date(),
          workingDirectory: "/tmp",
          toolName: "write_plan",
          toolArgs: { content: "# Plan" },
        },
        { sessionId: "session" },
      ),
    ).toBeUndefined();
    await expect(
      config?.onPermissionRequest?.(
        {
          kind: "custom-tool",
          toolName: "ableton_transport",
          toolDescription: "Set tempo",
          args: { action: "set-tempo", tempo: 132 },
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requestToolApproval).toHaveBeenCalledOnce();
    requestToolApproval.mockResolvedValueOnce(false);
    const deniedArgs = { action: "set-tempo", tempo: 140 };
    await expect(
      config?.onPermissionRequest?.(
        {
          kind: "custom-tool",
          toolName: "ableton_transport",
          toolDescription: "Set tempo",
          args: deniedArgs,
        },
        { sessionId: "session" },
      ),
    ).resolves.toMatchObject({ kind: "reject" });
    expect(
      config?.hooks?.onPreToolUse?.(
        {
          sessionId: "session",
          timestamp: new Date(),
          workingDirectory: "/tmp",
          toolName: "ableton_transport",
          toolArgs: deniedArgs,
        },
        { sessionId: "session" },
      ),
    ).toMatchObject({ permissionDecision: "deny" });
    expect(send).toHaveBeenCalledWith({ prompt: "Check the connection" });
    expect(send).toHaveBeenCalledWith({ prompt: "Take too long" });
    expect(abort).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledOnce();
    const snapshot = runtimeEvents.find(
      (event) => event.type === "agent.session.configuration",
    );
    expect(snapshot?.data).toMatchObject({
      customAgentPrompt:
        "Act as the general-purpose Ableton production agent for the current Live Set. Inspect when needed, then directly perform the user's requested supported edits with the available tools. Mutations are restricted by tool approval, edit scope, connection, and automatic-analysis policies. Follow the session system message and clearly report observed state, applied changes, and real limitations.",
      model: "claude-sonnet-4.6",
      reasoningEffort: "high",
      skills: [],
    });
    expect(JSON.stringify(snapshot?.data.sdkSystemMessage)).toContain(
      "Ableton Live production assistant",
    );
    expect(JSON.stringify(snapshot?.data.tools)).toContain(
      '"name":"ableton_transport"',
    );
    expect(JSON.stringify(snapshot?.data.tools)).toContain(
      '"parameterSchema":{"$schema":"https://json-schema.org/draft/2020-12/schema',
    );
    expect(JSON.stringify(snapshot?.data.tools)).toContain('"available":true');
    expect(
      runtimeEvents.filter((event) => event.type === "agent.turn.queued"),
    ).toHaveLength(2);
    expect(
      runtimeEvents.find((event) => event.type === "agent.turn.started")?.data,
    ).toMatchObject({
      origin: "user",
      prompt: "Check the connection",
      timeoutMs: 180_000,
    });
    expect(
      runtimeEvents.find((event) => event.type === "agent.turn.completed")
        ?.data,
    ).toMatchObject({ response: "Ableton is connected." });
    for (const event of runtimeEvents.filter((event) =>
      [
        "agent.turn.completed",
        "agent.turn.failed",
        "agent.turn.cancelled",
        "agent.turn.aborted",
      ].includes(event.type),
    )) {
      const start = runtimeEvents.find(
        (candidate) =>
          candidate.type === "agent.turn.started" &&
          candidate.trace?.turnId === event.trace?.turnId,
      );
      expect(event.data.queuedAt).toBe(start?.data.queuedAt);
      expect(event.data.queuedAt).toBeTypeOf("string");
    }
    expect(runtimeEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "agent.assistant.final",
        "agent.permission.requested",
        "agent.permission.completed",
        "agent.turn.timeout",
        "agent.abort.requested",
        "agent.abort.completed",
      ]),
    );
    expect(
      runtimeEvents
        .filter((event) => event.type.startsWith("agent.turn."))
        .every((event) => event.trace?.turnId !== undefined),
    ).toBe(true);
    expect(
      appEvents.filter((event) => event.type === "operation.failed"),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId: "mutation-call",
          code: "applied_indeterminate",
          operationDescriptorId: "arrangement.fill_region",
          action: "fill-region",
        }),
        expect.objectContaining({
          operationId: "read-call",
          code: "operation_timeout",
          operationDescriptorId: "arrangement.inspect",
          action: "inspect",
        }),
      ]),
    );
  });

  it("keeps assistant text written before a mid-turn question", async () => {
    const events = new InMemoryEventPublisher();
    const appEvents: AppEvent[] = [];
    events.subscribe((event) => appEvents.push(event));
    const listeners = new Set<(event: SessionEvent) => void>();
    const emit = (event: SessionEvent): void => {
      for (const listener of listeners) listener(event);
    };
    const message = (id: string, content: string): SessionEvent => ({
      type: "assistant.message",
      id,
      parentId: null,
      timestamp: new Date().toISOString(),
      data: { messageId: id, content },
    });
    const service = new CopilotAgentService({
      events,
      getAbletonStatus: async () => ({ state: "disconnected" }),
      clientFactory: () => ({
        createSession: async () => ({
          sessionId: "session",
          send: async () => {
            emit(message("summary", "Quiz result: 3 of 4 right."));
            emit(message("tool-call", ""));
            emit(message("after-question", "I'm keeping the Quiz clip."));
            emit({
              type: "session.idle",
              id: "idle",
              parentId: null,
              timestamp: new Date().toISOString(),
              ephemeral: true,
              data: { mode: "interactive" },
            });
            return "message";
          },
          abort: async () => undefined,
          disconnect: async () => undefined,
          on: (listener: (event: SessionEvent) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        }),
        resumeSession: async () => {
          throw new Error("unused");
        },
        stop: async () => undefined,
      }),
    } as unknown as CopilotAgentServiceOptions);
    await service.start();

    const reply = await service.send("run the quiz");

    const expected = "Quiz result: 3 of 4 right.\n\nI'm keeping the Quiz clip.";
    expect(reply).toBe(expected);
    expect(appEvents).toContainEqual(
      expect.objectContaining({
        type: "agent.message_complete",
        content: expected,
      }),
    );
    await service.stop();
  });

  it("normalizes assistant and tool execution events", async () => {
    const events = new InMemoryEventPublisher();
    const received: AppEvent[] = [];
    const runtimeEvents: AgentRuntimeEvent[] = [];
    events.subscribe((event) => received.push(event));
    let listener: ((event: SessionEvent) => void) | undefined;
    const service = new CopilotAgentService({
      events,
      runtimeObserver: {
        enqueue: (event) => runtimeEvents.push(event),
      },
      getAbletonStatus: () => Promise.resolve({ state: "disconnected" }),
      inspectSession: () =>
        Promise.resolve({
          tempo: 120,
          timeSignature: { numerator: 4, denominator: 4 },
          isPlaying: false,
          trackCount: 0,
          tracks: [],
        }),
      setTempo: (tempo) =>
        Promise.resolve({
          beforeTempo: 120,
          afterTempo: tempo,
          verified: true,
        }),
      setPlaying: (isPlaying) =>
        Promise.resolve({
          beforeIsPlaying: !isPlaying,
          afterIsPlaying: isPlaying,
          verified: true,
        }),
      ...arrangementTransportServices(),
      createTrack: (params) =>
        Promise.resolve({
          beforeTrackCount: 2,
          afterTrackCount: 3,
          track: {
            index: 2,
            reference: "00000000-0000-4000-8000-000000000003",
            name: params.name ?? "MIDI",
            kind: params.kind,
          },
          verified: true,
        }),
      deleteTrack: (params) =>
        Promise.resolve({
          beforeTrackCount: 2,
          afterTrackCount: 1,
          track: {
            index: params.index,
            reference: params.expectedReference,
            name: "Track",
            kind: "midi" as const,
          },
          verified: true,
        }),
      renameTrack: (params) =>
        Promise.resolve({
          reference: params.expectedReference,
          index: params.index,
          beforeName: params.expectedName,
          afterName: params.name,
          verified: true,
        }),
      setTrackMixer: (params) =>
        Promise.resolve({
          reference: params.expectedReference,
          index: params.index,
          before: {
            isMuted: false,
            isSoloed: false,
            isArmed: false,
            volume: 0.8,
            pan: 0,
          },
          after: {
            isMuted: params.isMuted ?? false,
            isSoloed: params.isSoloed ?? false,
            isArmed: params.isArmed ?? false,
            volume: params.volume ?? 0.8,
            pan: params.pan ?? 0,
          },
          verified: true,
        }),
      ...deviceServices(),
      createMidiClip: (params) =>
        Promise.resolve({
          clip: {
            reference: "00000000-0000-4000-8000-000000000010",
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: params.name ?? "",
            length: params.length,
            noteCount: 0,
          },
          verified: true,
        }),
      replaceMidiNotes: (params) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: "Beat",
            length: 4,
            noteCount: params.notes.length,
          },
          beforeNoteCount: 0,
          afterNoteCount: params.notes.length,
          verified: true,
        }),
      ...sessionClipServices(),
      createArrangementMidiClip: (params) =>
        Promise.resolve({
          clip: {
            reference: "00000000-0000-4000-8000-000000000020",
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: params.name ?? "",
            kind: "midi" as const,
            startTime: params.startTime,
            endTime: params.startTime + params.length,
            length: params.length,
            noteCount: 0,
          },
          verified: true,
        }),
      inspectArrangement: (params) =>
        Promise.resolve({
          clips: [],
          total: 0,
          offset: params.offset,
          limit: params.limit,
        }),
      deleteArrangementClip: (params) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: "Verse",
            kind: "midi" as const,
            startTime: params.expectedStartTime,
            endTime: params.expectedStartTime + 4,
            length: 4,
            noteCount: 0,
          },
          beforeClipCount: 1,
          afterClipCount: 0,
          verified: true,
        }),
      replaceArrangementMidiNotes: (params) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: "Verse",
            kind: "midi" as const,
            startTime: params.expectedStartTime,
            endTime: params.expectedStartTime + 4,
            length: 4,
            noteCount: params.notes.length,
          },
          beforeNoteCount: 0,
          afterNoteCount: params.notes.length,
          verified: true as const,
        }),
      duplicateClipToArrangement: (params) =>
        Promise.resolve({
          sourceClip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: "Beat",
            kind: "midi" as const,
            length: 4,
            noteCount: 1,
          },
          clip: {
            reference: "00000000-0000-4000-8000-000000000021",
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: "Beat",
            kind: "midi" as const,
            startTime: params.destinationTime,
            endTime: params.destinationTime + 4,
            length: 4,
            noteCount: 1,
          },
          beforeClipCount: 1,
          afterClipCount: 2,
          verified: true as const,
        }),
      fillArrangementRegion: (params) =>
        Promise.resolve({
          sourceClip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: "Beat",
            kind: "midi" as const,
            length: 4,
            noteCount: 1,
          },
          clips: [
            {
              reference: "00000000-0000-4000-8000-000000000022",
              trackReference: params.expectedReference,
              trackIndex: params.index,
              name: "Beat",
              kind: "midi" as const,
              startTime: params.regionStart,
              endTime: params.regionStart + 4,
              length: 4,
              noteCount: 1,
            },
          ],
          regionStart: params.regionStart,
          regionEnd: params.regionEnd,
          sourceLength: 4,
          fullTileCount: 1,
          coveredEnd: params.regionStart + 4,
          unusedRemainder: params.regionEnd - params.regionStart - 4,
          beforeClipCount: 1,
          afterClipCount: 2,
          verified: true as const,
        }),
      setArrangementClipProperties: (params) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            name: params.name ?? "Verse",
            kind: "midi" as const,
            startTime: params.expectedStartTime,
            endTime: params.expectedStartTime + 4,
            length: 4,
            noteCount: 1,
          },
          before: { name: "Verse", muted: false, looping: true },
          after: {
            name: params.name ?? "Verse",
            muted: params.muted ?? false,
            looping: params.looping ?? true,
          },
          verified: true as const,
        }),
      clientFactory: () => ({
        createSession: () =>
          Promise.resolve({
            sessionId: "session-1",
            send: () => Promise.resolve("message-1"),
            abort: () => Promise.resolve(),
            disconnect: () => Promise.resolve(),
            on: (receivedListener) => {
              listener = receivedListener;
              return () => undefined;
            },
          }),
        resumeSession: () => Promise.reject(new Error("not used")),
        stop: () => Promise.resolve([]),
      }),
    });
    await service.start();

    listener?.({
      type: "assistant.message_start",
      id: "assistant-start",
      parentId: null,
      timestamp: "2026-08-08T00:00:00.000Z",
      ephemeral: true,
      data: { messageId: "message-1" },
    });
    listener?.({
      type: "assistant.message_delta",
      id: "event-1",
      parentId: null,
      timestamp: "2026-08-08T00:00:00.000Z",
      ephemeral: true,
      data: { messageId: "message-1", deltaContent: "hello" },
    });
    listener?.({
      type: "tool.execution_start",
      id: "event-2",
      parentId: "event-1",
      timestamp: "2026-08-08T00:00:01.000Z",
      data: {
        toolCallId: "tool-1",
        toolName: "ableton_session",
        arguments: { action: "inspect" },
      },
    });
    listener?.({
      type: "tool.execution_progress",
      id: "tool-progress",
      parentId: "event-2",
      timestamp: "2026-08-08T00:00:01.250Z",
      ephemeral: true,
      data: { toolCallId: "tool-1", progressMessage: "Reading tracks" },
    });
    listener?.({
      type: "tool.execution_partial_result",
      id: "tool-partial",
      parentId: "tool-progress",
      timestamp: "2026-08-08T00:00:01.500Z",
      ephemeral: true,
      data: { toolCallId: "tool-1", partialOutput: "Track 1" },
    });
    listener?.({
      type: "tool.execution_complete",
      id: "event-3",
      parentId: "event-2",
      timestamp: "2026-08-08T00:00:02.000Z",
      data: {
        toolCallId: "tool-1",
        success: true,
      },
    });
    listener?.({
      type: "assistant.message",
      id: "assistant-final",
      parentId: "event-5",
      timestamp: "2026-08-08T00:00:05.000Z",
      data: { messageId: "message-1", content: "done" },
    });
    listener?.({
      type: "model.call_failure",
      id: "model-failure",
      parentId: "assistant-final",
      timestamp: "2026-08-08T00:00:06.000Z",
      ephemeral: true,
      data: {
        source: "top_level",
        model: "test-model",
        errorMessage: "provider unavailable",
      },
    });
    listener?.({
      type: "abort",
      id: "abort",
      parentId: "model-failure",
      timestamp: "2026-08-08T00:00:07.000Z",
      data: { reason: "user_initiated" },
    });
    listener?.({
      type: "tool.execution_start",
      id: "event-4",
      parentId: "event-3",
      timestamp: "2026-08-08T00:00:03.000Z",
      data: {
        toolCallId: "tool-2",
        toolName: "ableton_session",
        arguments: { action: "connection-status" },
      },
    });
    listener?.({
      type: "tool.execution_complete",
      id: "event-5",
      parentId: "event-4",
      timestamp: "2026-08-08T00:00:04.000Z",
      data: {
        toolCallId: "tool-2",
        success: false,
        error: {
          code: "failure",
          message: serializeAbletonToolFailure(
            Object.assign(new Error("Ableton is offline"), {
              code: "offline",
              retryable: true,
              details: { state: "disconnected" },
            }),
          ),
        },
      },
    });

    expect(received).toEqual([
      {
        type: "agent.message_delta",
        content: "hello",
        sdkSessionId: "session-1",
      },
      {
        type: "operation.started",
        operationId: "tool-1",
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
        sdkSessionId: "session-1",
      },
      {
        type: "operation.completed",
        operationId: "tool-1",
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
        sdkSessionId: "session-1",
      },
      {
        type: "operation.started",
        operationId: "tool-2",
        label: "Check Ableton connection",
        toolName: "ableton_session",
        arguments: { action: "connection-status" },
        operationDescriptorId: "session.connection_status",
        action: "connection-status",
        targetIdentity: {
          domain: "session",
          action: "connection-status",
          targetKind: "connection",
          targetReferences: [],
        },
        sdkSessionId: "session-1",
      },
      {
        type: "operation.failed",
        operationId: "tool-2",
        label: "Check Ableton connection",
        code: "offline",
        message: "Ableton is offline",
        retryable: true,
        details: { state: "disconnected" },
        failureSource: "tool",
        toolName: "ableton_session",
        arguments: { action: "connection-status" },
        operationDescriptorId: "session.connection_status",
        action: "connection-status",
        targetIdentity: {
          domain: "session",
          action: "connection-status",
          targetKind: "connection",
          targetReferences: [],
        },
        durationMs: 1_000,
        sdkSessionId: "session-1",
      },
    ]);
    expect(runtimeEvents.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "agent.assistant.started",
        "agent.assistant.delta",
        "agent.assistant.final",
        "agent.tool.started",
        "agent.tool.progress",
        "agent.tool.partial",
        "agent.tool.completed",
        "agent.tool.failed",
        "agent.model.failed",
        "agent.turn.aborted",
      ]),
    );
    expect(
      runtimeEvents.find((event) => event.type === "agent.tool.completed")
        ?.data,
    ).toMatchObject({
      toolCallId: "tool-1",
      arguments: { action: "inspect" },
      operationDescriptorId: "session.inspect",
      action: "inspect",
      durationMs: 1_000,
    });
    expect(
      runtimeEvents.find((event) => event.type === "agent.tool.progress")?.data,
    ).toMatchObject({
      toolCallId: "tool-1",
      operationDescriptorId: "session.inspect",
      action: "inspect",
    });
    expect(
      runtimeEvents.find((event) => event.type === "agent.tool.partial")?.data,
    ).toMatchObject({
      toolCallId: "tool-1",
      operationDescriptorId: "session.inspect",
      action: "inspect",
    });
    expect(
      runtimeEvents.find((event) => event.type === "agent.tool.failed")?.data,
    ).toMatchObject({
      toolCallId: "tool-2",
      operationDescriptorId: "session.connection_status",
      action: "connection-status",
      structuredFailure: {
        code: "offline",
        message: "Ableton is offline",
        retryable: true,
        details: { state: "disconnected" },
      },
      durationMs: 1_000,
    });
    await service.stop();
  });
});

describe("HeadlessApplication agent and connection ports", () => {
  it("delegates cancellation, session control, and reconnects", async () => {
    const deps = services({ state: "disconnected" });
    const resumeSession = vi.fn(async () => undefined);
    deps.agent.resumeSession = resumeSession;
    const application = new HeadlessApplication(deps);
    const statuses: AppEvent[] = [];
    deps.events.subscribe((event) => {
      if (event.type === "ableton.connection_changed") statuses.push(event);
    });

    await application.start();
    expect(application.agentSessionId).toBe("agent-session");
    await expect(application.cancel()).resolves.toBe(true);
    await expect(application.createAgentSession()).resolves.toBe(
      "created-session",
    );
    await application.resumeAgentSession("created-session");
    expect(resumeSession).toHaveBeenCalledWith("created-session");
    await expect(application.getLiveIdentity()).resolves.toEqual({
      liveSetId: "set",
      liveSetName: "Test Set",
      saved: true,
      diagnostics: [],
    });

    await expect(application.connectAbleton()).resolves.toEqual({
      state: "disconnected",
    });
    expect(statuses).toHaveLength(2);
    await application.stop();
    await expect(application.connectAbleton()).rejects.toThrow(
      "not running (stopped)",
    );
  });

  it("delegates managed agent methods explicitly", async () => {
    const deps = services({ state: "disconnected" });
    const configuration: AgentSessionConfiguration = {
      instanceId: "agent-a",
      productionSessionId: "production-test",
      definitionName: "compose",
      label: "Compose",
      description: "Compose MIDI phrases.",
      systemPrompt: "Compose MIDI phrases safely.",
      resolvedTools: ["ableton_session"],
      editScope: ["session"],
      boundTracks: [],
      skills: ["midi"],
      availableSkills: [
        {
          name: "midi",
          description: "Compose MIDI.",
          sourcePath: "/repo/skills/midi/SKILL.md",
          fingerprint: "a".repeat(64),
        },
      ],
    };
    const history = [
      {
        role: "user" as const,
        content: "Write a melody",
        timestamp: "2026-08-08T00:00:00.000Z",
        eventId: "user-1",
        agentInstanceId: "agent-a",
        sdkSessionId: "sdk-agent-a",
      },
    ];
    deps.agent.getManagedAgentSessionId = vi.fn(() => "sdk-agent-a");
    const createManagedAgent = vi.fn(async () => "sdk-agent-a");
    const resumeManagedAgent = vi.fn(async () => undefined);
    const reconfigureManagedAgent = vi.fn(async () => undefined);
    const deactivateManagedAgent = vi.fn(async () => undefined);
    const sendToManagedAgent = vi.fn(async (_instanceId, prompt) => {
      return `managed:${prompt}`;
    });
    const invokeManagedAgentSkill = vi.fn(
      async (_instanceId: string, invocation: string | SkillInvocation) =>
        `skill:${
          typeof invocation === "string"
            ? invocation
            : `/${invocation.skillName} ${invocation.request}`
        }`,
    );
    const cancelManagedAgent = vi.fn(async () => true);
    const getManagedAgentHistory = vi.fn(async () => history);
    deps.agent.createManagedAgent = createManagedAgent;
    deps.agent.resumeManagedAgent = resumeManagedAgent;
    deps.agent.reconfigureManagedAgent = reconfigureManagedAgent;
    deps.agent.deactivateManagedAgent = deactivateManagedAgent;
    deps.agent.sendToManagedAgent = sendToManagedAgent;
    deps.agent.invokeManagedAgentSkill = invokeManagedAgentSkill;
    deps.agent.cancelManagedAgent = cancelManagedAgent;
    deps.agent.getManagedAgentHistory = getManagedAgentHistory;

    const application = new HeadlessApplication(deps);
    await application.start();

    expect(application.getManagedAgentSessionId("agent-a")).toBe("sdk-agent-a");
    await expect(application.createManagedAgent(configuration)).resolves.toBe(
      "sdk-agent-a",
    );
    await application.resumeManagedAgent(configuration, "sdk-agent-a");
    await application.reconfigureManagedAgent(configuration);
    await application.deactivateManagedAgent("agent-a");
    await expect(
      application.sendToManagedAgent("agent-a", "Follow up"),
    ).resolves.toBe("managed:Follow up");
    await expect(
      application.invokeManagedAgentSkill(
        "agent-a",
        "/midi keep the original rhythm",
      ),
    ).resolves.toBe("skill:/midi keep the original rhythm");
    await expect(application.cancelManagedAgent("agent-a")).resolves.toBe(true);
    await expect(application.getManagedAgentHistory("agent-a")).resolves.toBe(
      history,
    );

    expect(createManagedAgent).toHaveBeenCalledWith(configuration);
    expect(resumeManagedAgent).toHaveBeenCalledWith(
      configuration,
      "sdk-agent-a",
    );
    expect(reconfigureManagedAgent).toHaveBeenCalledWith(configuration);
    expect(deactivateManagedAgent).toHaveBeenCalledWith("agent-a");
    expect(sendToManagedAgent).toHaveBeenCalledWith(
      "agent-a",
      "Follow up",
      undefined,
    );
    const selection = [{ trackReference: "drums", mode: "all" as const }];
    await application.sendToManagedAgent(
      "agent-a",
      "Variation",
      "interactive",
      undefined,
      selection,
    );
    expect(sendToManagedAgent).toHaveBeenLastCalledWith(
      "agent-a",
      "Variation",
      "interactive",
      undefined,
      selection,
    );
    expect(invokeManagedAgentSkill).toHaveBeenCalledWith(
      "agent-a",
      "/midi keep the original rhythm",
      undefined,
    );
    expect(cancelManagedAgent).toHaveBeenCalledWith("agent-a");
    expect(getManagedAgentHistory).toHaveBeenCalledWith("agent-a");

    await application.stop();
  });
});
