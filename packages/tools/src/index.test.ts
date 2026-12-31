import { describe, expect, it, vi } from "vitest";
import type { ConnectionStatus } from "@ableton-agent/shared";
import type { Tool } from "@github/copilot-sdk";

import {
  abletonAgentSemanticPreconditions,
  abletonOperationDescriptors,
  agentSchemaActionVariant,
  abletonToolMetadata,
  createAbletonPermissionHandler,
  createAbletonTools,
  deprecatedAbletonToolNames,
  parseAbletonToolFailure,
  analysisPageSchema,
  analysisOperationResultSchema,
  resolveAbletonToolMetadata,
  resolveAbletonOperation,
  scopeAbletonTools,
  toolCatalogPolicy,
  type AbletonToolServices,
  type ToolApprovalRequest,
} from "./index.js";

function toolByName(
  toolSet: ReturnType<typeof createAbletonTools>,
  name: string,
): Tool {
  const tool = (toolSet.tools as unknown as readonly Tool[]).find(
    (candidate) => candidate.name === name,
  );
  if (tool === undefined) throw new Error(`Missing tool ${name}`);
  return tool;
}

function services() {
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
    setHistoryQuery: {
      query: vi.fn(() =>
        Promise.resolve({
          schemaVersion: 3,
          columns: ["snapshot_id"],
          rows: [{ snapshot_id: "snapshot-1" }],
          rowCount: 1,
          truncated: false,
          elapsedMs: 2.5,
        }),
      ),
    },
    getConnectionStatus: vi.fn<() => Promise<ConnectionStatus>>(() =>
      Promise.resolve({
        state: "connected" as const,
        liveVersion: "12.1",
        remoteScriptVersion: "0.4.0",
        liveSetId: "set-test",
        liveSetName: "Test Set",
        saved: true,
      }),
    ),
    inspectSession: vi.fn(() =>
      Promise.resolve({
        tempo: 120,
        timeSignature: { numerator: 4, denominator: 4 },
        isPlaying: false,
        trackCount: 0,
        tracks: [],
      }),
    ),
    setTempo: vi.fn((tempo: number) =>
      Promise.resolve({
        beforeTempo: 120,
        afterTempo: tempo,
        verified: true,
      }),
    ),
    setPlaying: vi.fn((isPlaying: boolean) =>
      Promise.resolve({
        beforeIsPlaying: !isPlaying,
        afterIsPlaying: isPlaying,
        verified: true,
      }),
    ),
    inspectArrangementTransport: vi.fn(
      (params: { offset: number; limit: number }) =>
        Promise.resolve({
          loop: { enabled: false, start: 0, length: 16 },
          cuePoints: [],
          totalCuePoints: 0,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    setArrangementLoop: vi.fn(
      (params: { enabled?: boolean; start?: number; length?: number }) =>
        Promise.resolve({
          before: { enabled: false, start: 0, length: 16 },
          after: {
            enabled: params.enabled ?? false,
            start: params.start ?? 0,
            length: params.length ?? 16,
          },
          verified: true as const,
        }),
    ),
    createCuePoint: vi.fn((params: { time: number; name?: string }) =>
      Promise.resolve({
        cuePoint: {
          reference: "00000000-0000-4000-8000-000000000030",
          name: params.name ?? "3",
          time: params.time,
        },
        beforeCuePointCount: 2,
        afterCuePointCount: 3,
        verified: true as const,
      }),
    ),
    deleteCuePoint: vi.fn(
      (params: {
        expectedReference: string;
        expectedName: string;
        expectedTime: number;
      }) =>
        Promise.resolve({
          cuePoint: {
            reference: params.expectedReference,
            name: params.expectedName,
            time: params.expectedTime,
          },
          beforeCuePointCount: 3,
          afterCuePointCount: 2,
          verified: true as const,
        }),
    ),
    createTrack: vi.fn((params: { kind: "midi" | "audio"; name?: string }) =>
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
    ),
    deleteTrack: vi.fn(
      (params: {
        index: number;
        expectedReference: string;
        expectedName: string;
        expectedKind: "midi" | "audio";
      }) =>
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
    ),
    renameTrack: vi.fn(
      (params: {
        index: number;
        expectedReference: string;
        expectedName: string;
        name: string;
      }) =>
        Promise.resolve({
          reference: params.expectedReference,
          index: params.index,
          beforeName: params.expectedName,
          afterName: params.name,
          verified: true as const,
        }),
    ),
    setTrackMixer: vi.fn(
      (params: {
        index: number;
        expectedReference: string;
        expectedName: string;
        isMuted?: boolean;
        volume?: number;
      }) =>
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
            isSoloed: false,
            isArmed: false,
            volume: params.volume ?? 0.8,
            pan: 0,
          },
          verified: true as const,
        }),
    ),
    createMidiClip: vi.fn(
      (params: Parameters<AbletonToolServices["createMidiClip"]>[0]) =>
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
          verified: true as const,
        }),
    ),
    replaceMidiNotes: vi.fn(
      (params: Parameters<AbletonToolServices["replaceMidiNotes"]>[0]) =>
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
          verified: true as const,
        }),
    ),
    launchSessionClip: vi.fn(
      (params: Parameters<AbletonToolServices["launchSessionClip"]>[0]) =>
        Promise.resolve({
          clip: {
            reference: params.expectedClipReference,
            trackReference: params.expectedReference,
            trackIndex: params.index,
            sceneIndex: params.sceneIndex,
            name: "Beat",
            kind: "midi" as const,
            length: 4,
            noteCount: 1,
            isPlaying: true,
            isTriggered: false,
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
    ),
    duplicateSessionClip: vi.fn(
      (params: Parameters<AbletonToolServices["duplicateSessionClip"]>[0]) =>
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
    ),
    deleteSessionClip: vi.fn(
      (params: Parameters<AbletonToolServices["deleteSessionClip"]>[0]) =>
        Promise.resolve({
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
    ),
    setSessionClipProperties: vi.fn(
      (
        params: Parameters<AbletonToolServices["setSessionClipProperties"]>[0],
      ) =>
        Promise.resolve({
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
    ),
    createArrangementMidiClip: vi.fn(
      (
        params: Parameters<AbletonToolServices["createArrangementMidiClip"]>[0],
      ) =>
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
          verified: true as const,
        }),
    ),
    inspectArrangement: vi.fn(
      (params: Parameters<AbletonToolServices["inspectArrangement"]>[0]) =>
        Promise.resolve({
          clips: [],
          total: 0,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    deleteArrangementClip: vi.fn(
      (params: Parameters<AbletonToolServices["deleteArrangementClip"]>[0]) =>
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
          verified: true as const,
        }),
    ),
    replaceArrangementMidiNotes: vi.fn(
      (
        params: Parameters<
          AbletonToolServices["replaceArrangementMidiNotes"]
        >[0],
      ) =>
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
    ),
    duplicateClipToArrangement: vi.fn(
      (
        params: Parameters<
          AbletonToolServices["duplicateClipToArrangement"]
        >[0],
      ) =>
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
    ),
    fillArrangementRegion: vi.fn(
      (params: Parameters<AbletonToolServices["fillArrangementRegion"]>[0]) =>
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
    ),
    setArrangementClipProperties: vi.fn(
      (
        params: Parameters<
          AbletonToolServices["setArrangementClipProperties"]
        >[0],
      ) =>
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
    ),
    inspectDevices: vi.fn(
      (params: Parameters<AbletonToolServices["inspectDevices"]>[0]) =>
        Promise.resolve({
          devices: [
            {
              reference: "00000000-0000-4000-8000-000000000040",
              trackReference: params.expectedReference,
              trackIndex: params.index ?? null,
              index: 0,
              name: "Operator",
              className: "Operator",
              classDisplayName: "Operator",
              enabled: true,
              parameterCount: 2,
              canHaveChains: false,
              canHaveDrumPads: false,
            },
          ],
          total: 1,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    inspectDeviceParameters: vi.fn(
      (params: Parameters<AbletonToolServices["inspectDeviceParameters"]>[0]) =>
        Promise.resolve({
          device: {
            reference: params.expectedDeviceReference,
            trackReference: params.expectedReference,
            trackIndex: params.index ?? null,
            index: params.deviceIndex,
            name: params.expectedDeviceName,
            className: "Operator",
            classDisplayName: "Operator",
            enabled: true,
            parameterCount: 2,
            canHaveChains: false,
            canHaveDrumPads: false,
          },
          parameters: [
            {
              reference: "00000000-0000-4000-8000-000000000041",
              deviceReference: params.expectedDeviceReference,
              index: 1,
              name: "Filter Freq",
              value: 0.5,
              normalizedValue: 0.5,
              min: 0,
              max: 1,
              isQuantized: false,
              isEnabled: true,
              valueItemCount: 0,
            },
          ],
          total: 2,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    inspectBrowserRoots: vi.fn(() =>
      Promise.resolve({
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
    ),
    inspectBrowserChildren: vi.fn(
      (params: Parameters<AbletonToolServices["inspectBrowserChildren"]>[0]) =>
        Promise.resolve({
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
    ),
    searchBrowser: vi.fn(
      (params: Parameters<AbletonToolServices["searchBrowser"]>[0]) =>
        Promise.resolve({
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
    ),
    loadBrowserItem: vi.fn(
      (params: Parameters<AbletonToolServices["loadBrowserItem"]>[0]) =>
        Promise.resolve({
          track: {
            index: params.index ?? null,
            reference: params.expectedReference,
            name: params.expectedName,
            kind: "midi" as const,
          },
          item: browserItem,
          before: {
            deviceCount: 1,
            deviceReferences: ["00000000-0000-4000-8000-000000000040"],
            deviceNames: ["Operator"],
            devicesTruncated: false,
            sessionClipCount: 0,
            occupiedSessionSlots: [],
            clipsTruncated: false,
          },
          after: {
            deviceCount: 2,
            deviceReferences: [
              "00000000-0000-4000-8000-000000000040",
              "00000000-0000-4000-8000-000000000051",
            ],
            deviceNames: ["Operator", browserItem.name],
            devicesTruncated: false,
            sessionClipCount: 0,
            occupiedSessionSlots: [],
            clipsTruncated: false,
          },
          addedDevices: [
            {
              reference: "00000000-0000-4000-8000-000000000051",
              trackReference: params.expectedReference,
              trackIndex: params.index ?? null,
              index: 1,
              name: browserItem.name,
              className: "Operator",
              classDisplayName: "Operator",
              enabled: true,
              parameterCount: 2,
              canHaveChains: false,
              canHaveDrumPads: false,
            },
          ],
          addedDevicesTruncated: false,
          reconfiguredDevices: [],
          reconfiguredDevicesTruncated: false,
          mutationMode: "added" as const,
          verified: true as const,
        }),
    ),
    inspectRackChains: vi.fn(
      (params: Parameters<AbletonToolServices["inspectRackChains"]>[0]) =>
        Promise.resolve({
          rack: {
            reference: params.expectedDeviceReference,
            trackReference: params.expectedReference,
            trackIndex: params.index ?? null,
            index: params.deviceIndex,
            name: params.expectedDeviceName,
            className: "InstrumentGroupDevice",
            classDisplayName: "Instrument Rack",
            enabled: true,
            parameterCount: 2,
            canHaveChains: true,
            canHaveDrumPads: false,
          },
          chains: [
            {
              reference: "00000000-0000-4000-8000-000000000042",
              rackDeviceReference: params.expectedDeviceReference,
              index: 0,
              name: "Main",
              color: null,
              deviceCount: 1,
            },
          ],
          total: 1,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    inspectRackChainDevices: vi.fn(
      (params: Parameters<AbletonToolServices["inspectRackChainDevices"]>[0]) =>
        Promise.resolve({
          rack: {
            reference: params.expectedDeviceReference,
            trackReference: params.expectedReference,
            trackIndex: params.index ?? null,
            index: params.deviceIndex,
            name: params.expectedDeviceName,
            className: "InstrumentGroupDevice",
            classDisplayName: "Instrument Rack",
            enabled: true,
            parameterCount: 2,
            canHaveChains: true,
            canHaveDrumPads: false,
          },
          chain: {
            reference: params.expectedChainReference,
            rackDeviceReference: params.expectedDeviceReference,
            index: params.chainIndex,
            name: params.expectedChainName,
            color: null,
            deviceCount: 1,
          },
          devices: [
            {
              reference: "00000000-0000-4000-8000-000000000043",
              chainReference: params.expectedChainReference,
              index: 0,
              name: "Operator",
              className: "Operator",
              classDisplayName: "Operator",
              enabled: true,
              parameterCount: 2,
              canHaveChains: false,
              canHaveDrumPads: false,
            },
          ],
          total: 1,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    inspectDrumRackPads: vi.fn(
      (params: Parameters<AbletonToolServices["inspectDrumRackPads"]>[0]) =>
        Promise.resolve({
          rack: {
            reference: params.expectedDeviceReference,
            trackReference: params.expectedReference,
            trackIndex: params.index ?? null,
            index: params.deviceIndex,
            name: params.expectedDeviceName,
            className: "DrumGroupDevice",
            classDisplayName: "Drum Rack",
            enabled: true,
            parameterCount: 2,
            canHaveChains: true,
            canHaveDrumPads: true,
          },
          pads: [
            {
              reference: "00000000-0000-4000-8000-000000000044",
              rackDeviceReference: params.expectedDeviceReference,
              index: 0,
              note: 36,
              name: "Kick",
              mute: false,
              solo: false,
              chainCount: 1,
            },
          ],
          total: 1,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    inspectDrumPadChains: vi.fn(
      (params: Parameters<AbletonToolServices["inspectDrumPadChains"]>[0]) =>
        Promise.resolve({
          rack: {
            reference: params.expectedDeviceReference,
            trackReference: params.expectedReference,
            trackIndex: params.index ?? null,
            index: params.deviceIndex,
            name: params.expectedDeviceName,
            className: "DrumGroupDevice",
            classDisplayName: "Drum Rack",
            enabled: true,
            parameterCount: 2,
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
          chains: [
            {
              reference: "00000000-0000-4000-8000-000000000045",
              rackDeviceReference: params.expectedDeviceReference,
              drumPadReference: params.expectedPadReference,
              drumPadIndex: params.padIndex,
              index: 0,
              name: "Kick",
              color: null,
              deviceCount: 1,
            },
          ],
          total: 1,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    inspectDrumPadChainDevices: vi.fn(
      (
        params: Parameters<
          AbletonToolServices["inspectDrumPadChainDevices"]
        >[0],
      ) =>
        Promise.resolve({
          rack: {
            reference: params.expectedDeviceReference,
            trackReference: params.expectedReference,
            trackIndex: params.index ?? null,
            index: params.deviceIndex,
            name: params.expectedDeviceName,
            className: "DrumGroupDevice",
            classDisplayName: "Drum Rack",
            enabled: true,
            parameterCount: 2,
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
            deviceCount: 1,
          },
          devices: [
            {
              reference: "00000000-0000-4000-8000-000000000046",
              chainReference: params.expectedChainReference,
              index: 0,
              name: "Simpler",
              className: "OriginalSimpler",
              classDisplayName: "Simpler",
              enabled: true,
              parameterCount: 2,
              canHaveChains: false,
              canHaveDrumPads: false,
            },
          ],
          total: 1,
          offset: params.offset,
          limit: params.limit,
        }),
    ),
    inspectChainMixer: vi.fn(
      async (
        params: Parameters<AbletonToolServices["inspectChainMixer"]>[0],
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
    ),
    findDevicePosition: vi.fn(
      async (
        params: Parameters<AbletonToolServices["findDevicePosition"]>[0],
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
    ),
    deleteDevice: vi.fn<AbletonToolServices["deleteDevice"]>(),
    moveDevice: vi.fn(
      async (params: Parameters<AbletonToolServices["moveDevice"]>[0]) => ({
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
    ),
    setChainProperties: vi.fn(
      async (
        params: Parameters<AbletonToolServices["setChainProperties"]>[0],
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
    ),
    setChainMixer: vi.fn(
      async (params: Parameters<AbletonToolServices["setChainMixer"]>[0]) => ({
        chainReference: params.target.chain.expectedReference,
        before: {
          mute: false,
          solo: false,
          volume: null,
          pan: null,
          sends: [],
        },
        after: {
          mute: params.mute ?? false,
          solo: params.solo ?? false,
          volume: null,
          pan: null,
          sends: [],
        },
        verified: true as const,
      }),
    ),
    setDeviceEnabled: vi.fn(
      (params: Parameters<AbletonToolServices["setDeviceEnabled"]>[0]) =>
        Promise.resolve({
          device: {
            reference: params.expectedDeviceReference,
            trackReference: params.expectedReference,
            trackIndex: params.index ?? null,
            index: params.deviceIndex,
            name: params.expectedDeviceName,
            className: "Operator",
            classDisplayName: "Operator",
            enabled: params.enabled,
            parameterCount: 2,
            canHaveChains: false,
            canHaveDrumPads: false,
          },
          beforeEnabled: !params.enabled,
          afterEnabled: params.enabled,
          verified: true as const,
        }),
    ),
    setDeviceParameter: vi.fn(
      (params: Parameters<AbletonToolServices["setDeviceParameter"]>[0]) => {
        const parameter = {
          reference: params.expectedParameterReference,
          deviceReference: params.expectedDeviceReference,
          index: params.parameterIndex,
          name: params.expectedParameterName,
          value: 0.5,
          normalizedValue: 0.5,
          min: 0,
          max: 1,
          isQuantized: false,
          isEnabled: true,
          valueItemCount: 0,
        };
        return Promise.resolve({
          device: {
            reference: params.expectedDeviceReference,
            trackReference: params.expectedReference,
            trackIndex: params.index ?? null,
            index: params.deviceIndex,
            name: params.expectedDeviceName,
            className: "Operator",
            classDisplayName: "Operator",
            enabled: true,
            parameterCount: 2,
            canHaveChains: false,
            canHaveDrumPads: false,
          },
          before: parameter,
          after: {
            ...parameter,
            value: params.normalizedValue,
            normalizedValue: params.normalizedValue,
          },
          requestedNormalizedValue: params.normalizedValue,
          verified: true as const,
        });

        it("describes the exact device parameter inspection handoff to the agent", () => {
          const tool = toolByName(
            createAbletonTools(services()),
            "ableton_devices",
          );
          expect(tool.description).toContain("call 'inspect'");
          expect(tool.description).toContain(
            "top-level kind, index (omit for master), expectedReference, expectedName",
          );
          expect(tool.description).toContain("Call 'set-parameter'");

          const schema = (
            tool.parameters as { toJSONSchema(): Record<string, unknown> }
          ).toJSONSchema();
          const branches = schema.oneOf as Record<string, unknown>[];
          const inspectParameters = branches.find(
            (branch) =>
              (branch.properties as Record<string, Record<string, unknown>>)
                .action?.const === "inspect-parameters",
          );
          const setParameter = branches.find(
            (branch) =>
              (branch.properties as Record<string, Record<string, unknown>>)
                .action?.const === "set-parameter",
          );
          expect(inspectParameters?.description).toContain(
            "identity fields at the top level",
          );
          expect(
            (
              inspectParameters?.properties as Record<
                string,
                Record<string, unknown>
              >
            ).deviceIndex?.description,
          ).toContain("Top-level device index");
          expect(setParameter?.description).toContain(
            "exact inspected parameter identity",
          );
          expect(
            (
              setParameter?.properties as Record<
                string,
                Record<string, unknown>
              >
            ).expectedParameterName?.description,
          ).toContain("including literal punctuation");
        });
      },
    ),
  };
}

describe("Ableton tools", () => {
  it("uses stable headings for device inspection actions", () => {
    for (const [action, title] of [
      ["inspect", "Inspect track devices"],
      ["inspect-parameters", "Inspect device parameters"],
      ["inspect-chain-mixer", "Inspect rack chain mixer"],
      ["inspect-drum-rack-pads", "Inspect Drum Rack pads"],
    ]) {
      expect(
        resolveAbletonToolMetadata("ableton_devices", { action })?.title,
      ).toBe(title);
    }
  });

  it("returns only occupied Drum Rack pads by default", async () => {
    const ports = services();
    const pads = Array.from({ length: 128 }, (_, index) => ({
      reference: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      rackDeviceReference: "00000000-0000-4000-8000-000000000040",
      index,
      note: index,
      name: index === 36 ? "Clap 707" : `Pad ${index}`,
      mute: false,
      solo: false,
      chainCount: index === 36 ? 1 : 0,
    }));
    ports.inspectDrumRackPads.mockResolvedValue({
      rack: {
        reference: "00000000-0000-4000-8000-000000000040",
        trackReference: "00000000-0000-4000-8000-000000000001",
        trackIndex: 0,
        index: 0,
        name: "Drum Rack",
        className: "DrumGroupDevice",
        classDisplayName: "Drum Rack",
        enabled: true,
        parameterCount: 17,
        canHaveChains: true,
        canHaveDrumPads: true,
      },
      pads,
      total: 128,
      offset: 0,
      limit: 128,
    });
    const tool = toolByName(createAbletonTools(ports), "ableton_devices");

    const result = await tool?.handler?.(
      {
        action: "inspect-drum-rack-pads",
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        deviceIndex: 0,
        expectedDeviceReference: "00000000-0000-4000-8000-000000000040",
        expectedDeviceName: "Drum Rack",
        includeEmpty: false,
        offset: 0,
        limit: 32,
      },
      {
        sessionId: "session",
        toolCallId: "call",
        toolName: "ableton_devices",
        arguments: {},
      },
    );

    expect(ports.inspectDrumRackPads).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      deviceIndex: 0,
      expectedDeviceReference: "00000000-0000-4000-8000-000000000040",
      expectedDeviceName: "Drum Rack",
      offset: 0,
      limit: 128,
    });
    expect(result).toMatchObject({
      pads: [{ index: 36, note: 36, name: "Clap 707", chainCount: 1 }],
      totalPadCount: 128,
      occupiedPadCount: 1,
      emptyPadCount: 127,
      returnedPadCount: 1,
      scanComplete: true,
      includesEmptyPads: false,
    });
    expect(JSON.stringify(result).length).toBeLessThan(20 * 1024);
  });

  it("blocks all project tools before transport calls while disconnected", async () => {
    const ports = services();
    ports.getConnectionStatus.mockResolvedValue({ state: "disconnected" });
    const toolSet = createAbletonTools(ports);
    const invocation = {
      sessionId: "session",
      toolCallId: "call",
      toolName: "ableton_session",
      arguments: { action: "inspect" },
    };

    const result = await toolByName(toolSet, "ableton_session").handler?.(
      { action: "inspect" },
      invocation,
    );

    const failureResult = result as
      | { resultType?: string; textResultForLlm?: string; error?: string }
      | undefined;
    expect(failureResult?.resultType).toBe("failure");
    expect(failureResult?.textResultForLlm).toContain("not_connected");
    expect(parseAbletonToolFailure(failureResult?.error)).toMatchObject({
      code: "not_connected",
      retryable: true,
      message: "Ableton Live must be connected before using this tool",
    });
    expect(ports.inspectSession).not.toHaveBeenCalled();
  });

  it("returns bounded sanitized structured failures for Ableton handlers", async () => {
    const ports = services();
    const failure = Object.assign(new Error("Browser item identity changed"), {
      code: "stale_reference",
      retryable: false,
      details: {
        expectedUri: "query:AudioFx#EQ %26 Filters:Auto Filter",
        diagnostic: "token=embedded-secret",
        authorization: "Bearer top-secret-token",
        oversized: "x".repeat(3_000),
      },
    });
    ports.loadBrowserItem.mockRejectedValue(failure);
    const tool = toolByName(createAbletonTools(ports), "ableton_browser");
    const result = await tool?.handler?.(
      {
        action: "load-item",
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Audio",
        expectedItemReference: "00000000-0000-4000-8000-000000000050",
        expectedItemRoot: "audio_effects",
        expectedItemPath: [{ index: 0, name: "Auto Filter" }],
        expectedItemName: "Auto Filter",
        expectedItemUri: "query:AudioFx#EQ %26 Filters:Auto Filter",
      },
      {
        sessionId: "session",
        toolCallId: "call",
        toolName: "ableton_browser",
        arguments: {},
      },
    );
    const failureResult = result as
      | { resultType?: string; textResultForLlm?: string; error?: string }
      | undefined;
    const parsed = parseAbletonToolFailure(failureResult?.error);

    expect(failureResult?.resultType).toBe("failure");
    expect(failureResult?.textResultForLlm).toContain("stale_reference");
    expect(parsed).toMatchObject({
      code: "stale_reference",
      message: "Browser item identity changed",
      retryable: false,
      details: {
        authorization: "[REDACTED]",
        diagnostic: "token=[REDACTED]",
      },
    });
    expect(typeof parsed?.details.oversized).toBe("string");
    expect(String(parsed?.details.oversized)).toContain("[TRUNCATED]");
  });

  it("returns retryable corrective guidance for invalid grouped arguments", async () => {
    const ports = services();
    const tool = (
      createAbletonTools(ports).tools as unknown as readonly Tool[]
    ).find((candidate) => candidate.name === "ableton_live_history");
    const supplied = { action: "undo" };
    const result = await tool?.handler?.(supplied, {
      sessionId: "session",
      toolCallId: "invalid-history",
      toolName: "ableton_live_history",
      arguments: supplied,
    });
    const failureResult = result as
      { resultType?: string; error?: string } | undefined;
    const parsed = parseAbletonToolFailure(failureResult?.error);

    expect(parsed).toMatchObject({
      code: "invalid_tool_arguments",
      retryable: true,
      details: {
        toolName: "ableton_live_history",
        suppliedAction: "undo",
        validActions: ["inspect", "redo", "undo"],
        expectedShape: {
          required: ["action", "confirmation"],
          literals: {
            action: "undo",
            confirmation: "global-live-history",
          },
        },
      },
    });
    expect(ports.getConnectionStatus).not.toHaveBeenCalled();
  });

  it("distinguishes stopping Session clips from stopping transport without repairing settings", () => {
    const tools = createAbletonTools(services());
    const tracks = toolByName(tools, "ableton_tracks");
    const transport = toolByName(tools, "ableton_transport");
    expect(tracks.description).toContain('action: "stop-clips"');
    expect(tracks.description).toContain("quantized: false");
    expect(tracks.description).toContain("Do not change global quantization");
    expect(tracks.description).toContain("does not stop song transport");
    expect(transport.description).toContain(
      "Stopping transport does not stop or deselect Session clips",
    );
    expect(transport.description).toContain("not a substitute");
    const [readOnly] = scopeAbletonTools(tools, {
      allowedToolNames: ["ableton_tracks"],
      allowedOperationIds: ["tracks.get"],
    });
    expect(readOnly?.description).not.toContain("stop-clips");
    const [stopOnly] = scopeAbletonTools(tools, {
      allowedToolNames: ["ableton_tracks"],
      allowedOperationIds: ["tracks.stop_clips"],
    });
    expect(stopOnly?.description).toContain("quantized: false");
    expect(stopOnly?.description).toContain("does not stop song transport");
  });

  it("exposes strict root action schemas for every canonical tool", () => {
    const toolSet = createAbletonTools(services());
    const expectedActions = {
      ableton_session: ["connection-status", "inspect"],
      ableton_tracks: [
        "list",
        "get",
        "create-return",
        "duplicate",
        "set-color",
        "set-monitoring",
        "set-fold",
        "stop-clips",
        "back-to-arrangement",
        "delete",
        "create",
        "rename",
      ],
      ableton_mixer_routing: [
        "inspect",
        "meters",
        "set-volume",
        "set-pan",
        "set-send",
        "set-activator",
        "set-crossfade-assignment",
        "set-master-crossfader",
        "set-cue-volume",
        "routing-options",
        "set-routing",
        "inspect-compressor-sidechain",
        "set-compressor-sidechain",
        "set-track-mixer",
      ],
      ableton_transport: [
        "get",
        "seek",
        "jump",
        "set-time-signature",
        "set-metronome",
        "set-launch-quantization",
        "set-record-quantization",
        "set-link",
        "rename-cue",
        "jump-to-cue",
        "back-to-arrangement",
        "set-tempo",
        "set-playing",
        "inspect-arrangement",
        "set-arrangement-loop",
        "create-cue-point",
        "delete-cue-point",
      ],
      ableton_session_clips: [
        "create-midi",
        "replace-notes",
        "launch",
        "duplicate",
        "delete",
        "set-properties",
      ],
      ableton_arrangement: [
        "create-midi-clip",
        "inspect",
        "delete-clip",
        "replace-notes",
        "duplicate-clip",
        "fill-region",
        "set-clip-properties",
      ],
      ableton_devices: [
        "inspect",
        "inspect-parameters",
        "inspect-rack-chains",
        "inspect-rack-chain-devices",
        "inspect-drum-rack-pads",
        "inspect-drum-pad-chains",
        "inspect-drum-pad-chain-devices",
        "inspect-chain-mixer",
        "find-position",
        "move",
        "delete",
        "set-chain-properties",
        "set-chain-mixer",
        "set-enabled",
        "set-parameter",
        "add-lfo",
        "map-modulation",
        "inspect-modulation",
        "unmap-modulation",
      ],
      ableton_browser: [
        "roots",
        "children",
        "search",
        "search-external-plugins",
        "load-item",
      ],
    } as const;

    for (const [toolName, actions] of Object.entries(expectedActions)) {
      const parameters = toolByName(toolSet, toolName).parameters as {
        safeParse(value: unknown): { success: boolean };
        toJSONSchema(): Record<string, unknown>;
      };
      const schema = parameters.toJSONSchema();
      expect(schema.type, toolName).toBe("object");
      expect(schema.required, toolName).toContain("action");
      expect(
        (schema.properties as Record<string, Record<string, unknown>>).action
          ?.enum,
        toolName,
      ).toEqual([...actions].sort());
      expect(
        parameters.safeParse({ action: actions[0], unexpected: true }).success,
        toolName,
      ).toBe(false);
    }
  });

  it("compacts model-facing schemas without changing the fields each action accepts", () => {
    const toolSet = createAbletonTools({
      ...services(),
      executeListeningOperation: vi.fn(),
      executeContextOperation: vi.fn(),
    });
    let serializedLength = 0;
    for (const tool of toolSet.tools as unknown as readonly Tool[]) {
      const schema = (
        tool.parameters as { toJSONSchema(): Record<string, unknown> }
      ).toJSONSchema();
      const serialized = JSON.stringify(schema);
      serializedLength += serialized.length;
      expect(serialized, tool.name).not.toContain("9007199254740991");
      expect(serialized, tool.name).not.toContain('"pattern":"^([0-9a-fA-F]');
      for (const descriptor of abletonOperationDescriptors.filter(
        ({ toolName }) => toolName === tool.name,
      )) {
        const declared = descriptor.inputSchema.toJSONSchema({
          io: "input",
        }) as {
          properties?: object;
          required?: string[];
          additionalProperties?: unknown;
        };
        const variant = agentSchemaActionVariant(schema, descriptor.action);
        const properties = variant?.properties as Record<string, object>;
        expect(Object.keys(properties).sort(), descriptor.operationId).toEqual(
          Object.keys(declared.properties ?? {}).sort(),
        );
        expect(
          Object.values(properties).every(
            (property) => Object.keys(property).length > 0,
          ),
          descriptor.operationId,
        ).toBe(true);
        expect(
          (variant?.required as string[] | undefined)?.slice().sort(),
          descriptor.operationId,
        ).toEqual(declared.required?.slice().sort());
        expect(variant?.additionalProperties, descriptor.operationId).toBe(
          declared.additionalProperties,
        );
      }
    }
    expect(serializedLength).toBeLessThan(120_000);
  });

  it("shares context targets across actions and resolves nested references for inspection", () => {
    const tool = toolByName(
      createAbletonTools({ ...services(), executeContextOperation: vi.fn() }),
      "ableton_context",
    );
    const schema = (
      tool.parameters as {
        toJSONSchema(): { properties: { left: unknown } };
      }
    ).toJSONSchema();
    const target = schema.properties.left;
    expect(target).toHaveProperty("$ref");
    expect(schema.properties).toMatchObject({
      right: target,
      query: target,
      scope: { items: target },
    });
    const compare = agentSchemaActionVariant(schema, "compare");
    expect(JSON.stringify(compare)).not.toContain("$ref");
    expect(compare?.properties).toMatchObject({
      left: {
        anyOf: [
          { properties: { kind: { const: "source" } } },
          { properties: { kind: { const: "capture" } } },
        ],
      },
    });
  });

  it("guides pad inspection and Session clip creation with their exact actions and fields", () => {
    const toolSet = createAbletonTools(services());
    const devices = toolByName(toolSet, "ableton_devices");
    const sessionClips = toolByName(toolSet, "ableton_session_clips");
    expect(devices.description).toContain("inspect-drum-rack-pads");
    expect(sessionClips.description).toContain("create-midi");
    expect(sessionClips.description).toContain("replace-notes");
    expect(sessionClips.description).toContain(
      "expectedName is the containing track's name, never the clip's name",
    );

    const branch = (tool: Tool, action: string) => {
      const schema = (
        tool.parameters as { toJSONSchema(): Record<string, unknown> }
      ).toJSONSchema();
      return agentSchemaActionVariant(schema, action);
    };
    expect(branch(devices, "inspect-drum-rack-pads")?.description).toContain(
      "pad names and MIDI notes",
    );
    const createMidi = branch(sessionClips, "create-midi");
    expect(createMidi?.description).toContain(
      "index, expectedReference, expectedName",
    );
    expect(createMidi?.description).toContain("sceneIndex and length");
    const duplicate = branch(sessionClips, "duplicate");
    expect(duplicate?.description).toContain("destinationTrackIndex");
    for (const action of [
      "create-midi",
      "replace-notes",
      "launch",
      "duplicate",
      "delete",
      "set-properties",
    ]) {
      const fields = branch(sessionClips, action)?.properties as Record<
        string,
        Record<string, unknown>
      >;
      expect(fields.expectedName?.description, action).toContain(
        "containing track",
      );
      expect(fields.expectedName?.description, action).toContain(
        "not the clip",
      );
    }
    const replaceNotes = branch(sessionClips, "replace-notes");
    const properties = replaceNotes?.properties as Record<
      string,
      Record<string, unknown>
    >;
    expect(properties.allowPerNoteExpressionLoss?.description).toContain(
      "explicitly",
    );
    expect(properties.allowPerNoteExpressionLoss?.description).toContain(
      "false",
    );
    expect(properties.allowPerNoteExpressionLoss?.description).toContain(
      "true",
    );
  });

  it("rejects guessed actions and unsafe Session clip arguments before service calls", async () => {
    const ports = services();
    const toolSet = createAbletonTools(ports);
    const cases = [
      ["ableton_devices", { action: "inspect-pads" }],
      ["ableton_session_clips", { action: "create" }],
      [
        "ableton_session_clips",
        {
          action: "create-midi",
          destinationTrackIndex: 0,
          expectedDestinationTrackReference:
            "00000000-0000-4000-8000-000000000001",
          expectedDestinationTrackName: "Drums",
          sceneIndex: 0,
          length: 4,
        },
      ],
      [
        "ableton_session_clips",
        {
          action: "replace-notes",
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000001",
          expectedName: "Drums",
          sceneIndex: 0,
          expectedClipReference: "00000000-0000-4000-8000-000000000010",
          notes: [],
        },
      ],
    ] as const;
    for (const [toolName, args] of cases) {
      const result = (await toolByName(toolSet, toolName).handler?.(args, {
        sessionId: "session",
        toolCallId: "invalid-clip-arguments",
        toolName,
        arguments: args,
      })) as { error?: string };
      const failure = parseAbletonToolFailure(result.error);
      expect(failure).toMatchObject({
        code: "invalid_tool_arguments",
        retryable: true,
      });
      if (args.action === "inspect-pads" || args.action === "create") {
        expect(failure?.details.validActions).toContain(
          args.action === "inspect-pads"
            ? "inspect-drum-rack-pads"
            : "create-midi",
        );
      } else {
        const shape = failure?.details.expectedShape as
          { required?: string[] } | undefined;
        expect(shape?.required).toContain(
          args.action === "create-midi"
            ? "expectedReference"
            : "allowPerNoteExpressionLoss",
        );
      }
    }
    expect(ports.inspectDrumRackPads).not.toHaveBeenCalled();
    expect(ports.createMidiClip).not.toHaveBeenCalled();
    expect(ports.replaceMidiNotes).not.toHaveBeenCalled();
  });

  it("returns grouped action guidance without invoking fill-region", async () => {
    const ports = services();
    const supplied = {
      action: "fill-region",
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000010",
      regionStart: 16,
      regionEnd: 16,
    };
    const result = await toolByName(
      createAbletonTools(ports),
      "ableton_arrangement",
    ).handler?.(supplied, {
      sessionId: "session",
      toolCallId: "invalid-fill",
      toolName: "ableton_arrangement",
      arguments: supplied,
    });
    const failureResult = result as
      { resultType?: string; error?: string } | undefined;

    expect(parseAbletonToolFailure(failureResult?.error)).toMatchObject({
      code: "invalid_tool_arguments",
      retryable: true,
      details: {
        toolName: "ableton_arrangement",
        suppliedAction: "fill-region",
        validActions: [
          "create-midi-clip",
          "delete-clip",
          "duplicate-clip",
          "fill-region",
          "inspect",
          "replace-notes",
          "set-clip-properties",
        ],
      },
    });
    expect(ports.getConnectionStatus).not.toHaveBeenCalled();
    expect(ports.fillArrangementRegion).not.toHaveBeenCalled();
  });

  it("describes the exact Browser load identity handoff to the agent", () => {
    const parameters = toolByName(
      createAbletonTools(services()),
      "ableton_browser",
    ).parameters as { toJSONSchema(): Record<string, unknown> };
    const schema = parameters.toJSONSchema();
    const loadBranch = agentSchemaActionVariant(schema, "load-item");
    const properties = loadBranch?.properties as
      Record<string, Record<string, unknown>> | undefined;

    expect(loadBranch?.required).toEqual(
      expect.arrayContaining([
        "action",
        "expectedReference",
        "expectedName",
        "expectedItemReference",
        "expectedItemRoot",
        "expectedItemPath",
        "expectedItemName",
        "expectedItemUri",
      ]),
    );
    expect(loadBranch?.description).toContain(
      "all track and item identity fields verbatim",
    );
    expect(properties?.index?.description).toContain("omit for master");
    expect(properties?.expectedReference?.description).toContain(
      "destination track reference",
    );
    expect(properties?.expectedItemReference?.description).toContain(
      "item.reference",
    );
    expect(properties?.expectedItemPath?.description).toContain("item.path");
    expect(properties?.expectedItemUri?.description).toContain("item.uri");
  });

  it.each([false, true])(
    "preserves opaque Browser identity guidance in serialized metadata (load-only: %s)",
    (loadOnly) => {
      const toolSet = createAbletonTools(services());
      const tools = loadOnly
        ? scopeAbletonTools(toolSet, {
            allowedToolNames: ["ableton_browser"],
            allowedOperationIds: ["browser.load_item"],
          })
        : toolSet.tools;
      const tool = tools.find(({ name }) => name === "ableton_browser");
      const parameters = tool?.parameters as {
        toJSONSchema(): Record<string, unknown>;
      };
      const schema = JSON.parse(JSON.stringify(parameters.toJSONSchema())) as {
        oneOf?: Record<string, unknown>[];
        properties?: Record<string, { description?: string }>;
      };
      const load = loadOnly
        ? schema
        : schema.oneOf?.find(
            (branch) =>
              (branch.properties as Record<string, { const?: string }>).action
                ?.const === "load-item",
          );
      const properties = load?.properties as
        Record<string, { description?: string }> | undefined;

      for (const guidance of [
        "opaque strings",
        "Do not HTML/XML-escape",
        "query:Sounds#Piano%20&%20Keys:FileId_24345",
        "not &amp;",
      ]) {
        expect(tool?.description).toContain(guidance);
        expect(properties?.expectedItemUri?.description).toContain(guidance);
      }
    },
  );

  it("adds structural JSON Schema for hidden runtime constraints", () => {
    const tool = (
      createAbletonTools(services()).tools as unknown as readonly Tool[]
    ).find((candidate) => candidate.name === "ableton_recording");
    const schema = (
      tool?.parameters as { toJSONSchema(): Record<string, unknown> }
    ).toJSONSchema();
    const serialized = JSON.stringify(schema);
    const properties = schema.properties as Record<string, unknown>;
    const action = properties.action as Record<string, unknown>;

    expect(schema.type).toBe("object");
    expect(action.type).toBe("string");
    expect(action.enum).toEqual(
      expect.arrayContaining(["inspect", "set-punch"]),
    );
    expect(schema.required).toEqual(["action"]);
    expect(Array.isArray(schema.oneOf)).toBe(true);
    expect(serialized).toContain('"const":"set-punch"');
    expect(serialized).toContain('"required":["punchIn"]');
    expect(serialized).toContain('"required":["punchOut"]');
    expect(serialized).toContain('"const":"record-session-slot"');
    expect(serialized).toContain('"kind":{"type":"string","const":"regular"}');
    expect(serialized).toContain(
      '"expectedHasClip":{"type":"boolean","const":false}',
    );
    expect(serialized).toContain('"required":["expectedClipReference"]');
    expect(serialized).toContain('"required":["expectedClipName"]');
    expect(serialized).not.toContain('"enum":["regular","return","master"]');
  });

  it("documents every classified semantic precondition in the wire schema", () => {
    const toolSet = createAbletonTools(services());
    const tools = toolSet.tools as unknown as readonly Tool[];

    for (const rule of abletonAgentSemanticPreconditions) {
      const tool = tools.find((candidate) => candidate.name === rule.toolName);
      expect(tool, rule.toolName).toBeDefined();
      const schema = (
        tool?.parameters as { toJSONSchema(): Record<string, unknown> }
      ).toJSONSchema();
      expect(JSON.stringify(schema), rule.toolName).toContain(rule.description);
    }
  });

  it("defines complete metadata for every registered tool", () => {
    const toolSet = createAbletonTools(services());

    expect(
      toolSet.tools
        .map((tool) => tool.name)
        .filter(
          (name) =>
            !deprecatedAbletonToolNames.includes(
              name as (typeof deprecatedAbletonToolNames)[number],
            ),
        ),
    ).toEqual(
      abletonToolMetadata
        .filter(
          ({ name }) =>
            name !== "ableton_listening" &&
            name !== "ableton_decision_agents" &&
            name !== "ableton_context",
        )
        .map((metadata) => metadata.name),
    );
    expect(toolSet.availableTools).not.toContain(
      "custom:ableton_tracks_delete",
    );
    expect(toolSet.availableTools).toEqual([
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
    ]);
    expect(toolSet.tools.length).toBeLessThanOrEqual(
      toolCatalogPolicy.maximumEagerTools,
    );
    const setSqlSearch = toolSet.tools.find(
      (tool) => tool.name === "set_sql_search",
    );
    expect(setSqlSearch?.description).toContain("Select only needed columns");
    expect(setSqlSearch?.description).toContain("named scalar parameters");
    expect(setSqlSearch?.description).toContain(
      "Every provided parameter key must appear in SQL",
    );
    expect(setSqlSearch?.description).toContain(
      "Omit parameters entirely when SQL contains no placeholders",
    );
    expect(setSqlSearch?.description).toContain("If truncated, narrow");
    expect(setSqlSearch?.description).toContain(
      "set_history_snapshots(snapshot_id",
    );
    expect(setSqlSearch?.description).toContain(
      "agent_history_messages(record_id",
    );
    expect(setSqlSearch?.description).toContain(
      "Join musical entities to snapshots with snapshot_id",
    );
    expect(setSqlSearch?.description).toContain(
      "operation_id, action, mutation_target, target_identity_json",
    );
    expect(setSqlSearch?.description).toContain(
      "not required for basic queries",
    );
    expect(
      abletonToolMetadata.every((metadata) =>
        ["read", "reversible", "destructive", "broad"].includes(metadata.risk),
      ),
    ).toBe(true);
    expect(
      abletonToolMetadata.every((metadata) =>
        ["read", "session", "track", "tracks"].includes(
          metadata.mutationTarget,
        ),
      ),
    ).toBe(true);
    expect(
      abletonToolMetadata
        .filter((metadata) =>
          [
            "ableton_scenes",
            "ableton_tracks",
            "ableton_mixer_routing",
            "ableton_transport",
            "ableton_midi_notes",
            "ableton_audio_clips",
            "ableton_recording",
            "ableton_grooves",
            "ableton_selection_view",
            "ableton_live_history",
            "ableton_browser_adapters",
            "ableton_session_automation",
            "ableton_arrangement_automation",
            "ableton_warp_markers",
            "ableton_special_devices",
            "ableton_workflow_jobs",
          ].includes(metadata.name),
        )
        .map(({ name }) => name),
    ).toEqual([
      "ableton_tracks",
      "ableton_mixer_routing",
      "ableton_transport",
      "ableton_scenes",
      "ableton_midi_notes",
      "ableton_audio_clips",
      "ableton_recording",
      "ableton_grooves",
      "ableton_selection_view",
      "ableton_live_history",
      "ableton_browser_adapters",
      "ableton_session_automation",
      "ableton_arrangement_automation",
      "ableton_warp_markers",
      "ableton_special_devices",
      "ableton_workflow_jobs",
    ]);
  });

  it("registers optional listening, decision and context tools only for configured services", () => {
    const base = services();
    const defaults = createAbletonTools(base);
    expect(defaults.availableTools).not.toContain("custom:ableton_listening");
    expect(defaults.availableTools).not.toContain(
      "custom:ableton_decision_agents",
    );
    expect(defaults.availableTools).not.toContain("custom:ableton_context");

    const listening = createAbletonTools({
      ...base,
      executeListeningOperation:
        vi.fn<NonNullable<AbletonToolServices["executeListeningOperation"]>>(),
    });
    expect(listening.availableTools).toContain("custom:ableton_listening");
    expect(listening.availableTools).toContain(
      "custom:ableton_decision_agents",
    );
    expect(listening.availableTools).not.toContain("custom:ableton_context");

    const configured = createAbletonTools({
      ...base,
      executeListeningOperation:
        vi.fn<NonNullable<AbletonToolServices["executeListeningOperation"]>>(),
      executeContextOperation:
        vi.fn<NonNullable<AbletonToolServices["executeContextOperation"]>>(),
    });
    expect(
      configured.tools
        .map(({ name }) => name)
        .filter(
          (name) =>
            !deprecatedAbletonToolNames.includes(
              name as (typeof deprecatedAbletonToolNames)[number],
            ),
        ),
    ).toEqual(abletonToolMetadata.map(({ name }) => name));
  });

  it("reviews only recorded decisions without connecting to Live", async () => {
    const ports = services();
    ports.getConnectionStatus.mockResolvedValue({ state: "disconnected" });
    const request = { action: "inspect-decision-recording" as const };
    const result = {
      ...request,
      agents: [],
      availableEvents: [],
      review: { takes: [], rows: [] },
    };
    const executeListeningOperation = vi.fn(async () => result);
    const tool = toolByName(
      createAbletonTools({ ...ports, executeListeningOperation }),
      "ableton_decision_agents",
    );
    const call = {
      sessionId: "sdk",
      toolName: tool.name,
      toolCallId: "review",
      arguments: request,
    };
    expect(await tool.handler?.(request, call)).toEqual(result);
    expect(ports.getConnectionStatus).not.toHaveBeenCalled();
    expect(
      await tool.handler?.({ ...request, path: "other.sqlite" }, call),
    ).toMatchObject({ resultType: "failure" });
    expect(
      await tool.handler?.({ action: "list-decision-agents" }, call),
    ).toMatchObject({ resultType: "failure" });
    expect(executeListeningOperation).toHaveBeenCalledOnce();
  });

  it("keeps decision and listening actions disjoint when sharing an executor", async () => {
    const executeListeningOperation =
      vi.fn<NonNullable<AbletonToolServices["executeListeningOperation"]>>();
    const set = createAbletonTools({
      ...services(),
      executeListeningOperation,
    });
    const [decisions] = scopeAbletonTools(set, {
      allowedToolNames: ["ableton_decision_agents"],
    });
    const listening = toolByName(set, "ableton_listening");
    const list = { action: "list-decision-agents" as const };
    const inspect = { action: "inspect-listeners" };
    for (const [tool, input] of [
      [decisions!, inspect],
      [listening, list],
    ] as const) {
      expect(
        await tool.handler?.(input, {
          sessionId: "sdk",
          toolName: tool.name,
          toolCallId: "wrong-tool",
          arguments: input,
        }),
      ).toMatchObject({ resultType: "failure" });
    }
    expect(executeListeningOperation).not.toHaveBeenCalled();
    const result = { ...list, agents: [], availableEvents: [] };
    executeListeningOperation.mockResolvedValueOnce(result);
    const call = {
      sessionId: "sdk",
      toolName: "ableton_decision_agents",
      toolCallId: "list",
      arguments: list,
    };
    expect(await decisions!.handler?.(list, call)).toStrictEqual(result);
    expect(executeListeningOperation).toHaveBeenCalledWith(list, call);
  });

  it("prunes grouped tool actions by operation allowlist and capabilities", () => {
    const scoped = scopeAbletonTools(createAbletonTools(services()), {
      allowedToolNames: ["ableton_recording", "ableton_tracks"],
      allowedOperationIds: [
        "recording.inspect",
        "recording.set_arrangement_record",
        "tracks.delete",
      ],
      capabilities: {
        "recording.inspect": true,
        "recording.set_arrangement_record": false,
        "tracks.delete": true,
      },
    });

    expect(scoped.map((tool) => tool.name)).toEqual([
      "ableton_tracks",
      "ableton_recording",
    ]);
    const recording = scoped.find((tool) => tool.name === "ableton_recording");
    const parameters = recording?.parameters as {
      safeParse(value: unknown): { success: boolean };
    };
    expect(parameters.safeParse({ action: "inspect" }).success).toBe(true);
    expect(
      parameters.safeParse({
        action: "set-arrangement-record",
        enabled: true,
        confirmation: {
          expectedProjectId: "00000000-0000-4000-8000-000000000001",
          expectedValue: false,
        },
      }).success,
    ).toBe(false);
    const tracks = scoped.find((tool) => tool.name === "ableton_tracks");
    const trackParameters = tracks?.parameters as {
      safeParse(value: unknown): { success: boolean };
    };
    expect(
      trackParameters.safeParse({
        action: "delete",
        target: {
          kind: "regular",
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000001",
          expectedName: "Drums",
        },
      }).success,
    ).toBe(true);
    expect(trackParameters.safeParse({ action: "list" }).success).toBe(false);
  });

  it("advertises playback, tempo and Arrangement looping in full transport definitions without changing execution", () => {
    const set = createAbletonTools(services());
    const original = toolByName(set, "ableton_transport");
    const [scoped] = scopeAbletonTools(set, {
      allowedToolNames: ["ableton_transport"],
    });
    expect(scoped?.parameters).toBe(original.parameters);
    expect(scoped?.handler).toBe(original.handler);
    for (const tool of [original, scoped!]) {
      expect(tool.description).toContain(
        'Stop playback with action: "set-playing", isPlaying: false',
      );
      expect(tool.description).toContain(
        'start playback with action: "set-playing", isPlaying: true',
      );
      expect(tool.description).toContain("set-tempo");
      expect(tool.description).toContain("set-arrangement-loop");
      expect(tool.description).toContain(
        "Recording controls are intentionally excluded",
      );
      const parameters = tool.parameters as {
        toJSONSchema(): {
          type: string;
          properties: { action: { enum: string[] } };
          oneOf: unknown[];
        };
      };
      const wireSchema = parameters.toJSONSchema();
      expect(wireSchema.type).toBe("object");
      expect(wireSchema.properties.action.enum).toHaveLength(17);
      expect(wireSchema.properties.action.enum).toEqual(
        expect.arrayContaining([
          "set-playing",
          "set-tempo",
          "set-arrangement-loop",
        ]),
      );
      expect(wireSchema.oneOf).toHaveLength(17);
    }
  });

  it.each([
    {
      operations: ["transport.set_playing"],
      actions: ["set-playing"],
      guidance: [
        "Stop playback",
        "start playback",
        "isPlaying: false",
        "isPlaying: true",
      ],
    },
    { operations: ["transport.get"], actions: ["get"], guidance: ["Inspect"] },
    {
      operations: ["transport.set_tempo", "transport.set_arrangement_loop"],
      actions: ["set-tempo", "set-arrangement-loop"],
      guidance: ["tempo", "Arrangement loop"],
    },
    {
      operations: ["transport.delete_cue_point"],
      actions: ["delete-cue-point"],
      guidance: ["Delete"],
    },
  ])(
    "keeps transport guidance truthful for $actions by operation and capability scope",
    async ({ operations, actions, guidance }) => {
      for (const selection of [
        { allowedOperationIds: operations },
        {
          capabilities: Object.fromEntries(
            operations.map((operation) => [operation, true]),
          ),
        },
      ]) {
        const service = services();
        const [tool] = scopeAbletonTools(createAbletonTools(service), {
          allowedToolNames: ["ableton_transport"],
          ...selection,
        });
        expect(tool).toBeDefined();
        for (const text of guidance) expect(tool?.description).toContain(text);
        for (const action of [
          "get",
          "seek",
          "jump",
          "set-playing",
          "set-tempo",
          "set-arrangement-loop",
          "inspect-arrangement",
          "create-cue-point",
          "delete-cue-point",
          "set-link",
          "rename-cue",
          "jump-to-cue",
          "back-to-arrangement",
          "set-time-signature",
          "set-metronome",
          "set-launch-quantization",
          "set-record-quantization",
        ]) {
          expect(tool?.description?.includes(`"${action}"`), action).toBe(
            actions.includes(action),
          );
        }
        if (!actions.includes("set-playing")) {
          expect(tool?.description).not.toContain("Stop playback");
          expect(tool?.description).not.toContain("start playback");
          await expect(
            tool?.handler?.(
              { action: "set-playing", isPlaying: false },
              {
                sessionId: "session",
                toolCallId: "forbidden-stop",
                toolName: "ableton_transport",
                arguments: { action: "set-playing", isPlaying: false },
              },
            ),
          ).resolves.toMatchObject({ resultType: "failure" });
          expect(service.setPlaying).not.toHaveBeenCalled();
        }
        const parameters = tool?.parameters as {
          toJSONSchema(): Record<string, unknown>;
        };
        const schema = parameters.toJSONSchema();
        const serialized = JSON.stringify(schema);
        for (const action of [
          "set-playing",
          "set-tempo",
          "set-arrangement-loop",
          "delete-cue-point",
        ]) {
          expect(serialized.includes(`"${action}"`), action).toBe(
            actions.includes(action),
          );
        }
      }
    },
  );

  it("removes transport when the operation/capability intersection is empty", () => {
    const set = createAbletonTools(services());
    for (const selection of [
      { allowedOperationIds: [] },
      { capabilities: {} },
      {
        allowedOperationIds: ["transport.set_playing"],
        capabilities: { "transport.get": true },
      },
    ]) {
      expect(
        scopeAbletonTools(set, {
          allowedToolNames: ["ableton_transport"],
          ...selection,
        }),
      ).toEqual([]);
    }
  });

  it("advertises automatic listener resolution in the full Default scope without changing its serialized schema", () => {
    const set = createAbletonTools({
      ...services(),
      executeListeningOperation:
        vi.fn<NonNullable<AbletonToolServices["executeListeningOperation"]>>(),
    });
    const original = toolByName(set, "ableton_listening");
    const [tool] = scopeAbletonTools(set, {
      allowedToolNames: ["ableton_listening"],
    });
    expect(tool?.description).toContain(
      "Allowed action values in this scope: inspect-listeners, play-session-and-listen, play-arrangement-and-listen, get-pass, list-passes, cancel, start-monitoring, get-monitoring, stop-monitoring, add-listener, play-scene-and-listen.",
    );
    expect(tool?.description).toContain(
      "Eligible listeners are resolved automatically from the requested source; inspect-listeners is optional for disambiguation, never a prerequisite.",
    );
    expect(tool?.description).not.toContain("before the first capture");
    expect(tool?.parameters).toBe(original.parameters);
    expect(tool?.handler).toBe(original.handler);
  });

  it.each([["read", "compare", "search", "prune"], ["read"], ["prune"]])(
    "advertises the context action alternatives for scope %j",
    (...actions) => {
      const [tool] = scopeAbletonTools(
        createAbletonTools({
          ...services(),
          executeListeningOperation:
            vi.fn<
              NonNullable<AbletonToolServices["executeListeningOperation"]>
            >(),
          executeContextOperation:
            vi.fn<
              NonNullable<AbletonToolServices["executeContextOperation"]>
            >(),
        }),
        {
          allowedToolNames: ["ableton_context"],
          allowedOperationIds: actions.map((action) => `context.${action}`),
        },
      );
      expect(tool?.description).toContain(
        `Allowed action values in this scope: ${actions.join(", ")}.`,
      );
      expect(tool?.description).toContain(
        "Each schema variant is an alternative selected by action, not a restriction to only the final variant.",
      );
      expect(tool?.description).not.toContain("Discover listenerIds");
      if (!actions.includes("prune"))
        expect(tool?.description).not.toMatch(/\bprune\b/iu);
      const parameters = tool?.parameters as {
        toJSONSchema(): Record<string, unknown>;
      };
      const schema = JSON.stringify(parameters.toJSONSchema());
      for (const action of ["read", "compare", "search", "prune"])
        expect(schema.includes(`"${action}"`)).toBe(actions.includes(action));
      if (actions.includes("search")) {
        expect(tool?.description).toContain(
          "search(query, scope, featureType, profile, weights, matchMode, startStep, topK, withinCapture, includeHistorical, cursor)",
        );
        expect(tool?.description).toContain(
          "compare(alignment, previous, left, right, featureTypes, includeHistorical, cursor)",
        );
      } else {
        expect(tool?.description).not.toContain("search(query");
      }
    },
  );

  it("explicitly advertises every scoped listening action without widening its runtime schema", () => {
    const scoped = scopeAbletonTools(
      createAbletonTools({
        ...services(),
        executeListeningOperation:
          vi.fn<
            NonNullable<AbletonToolServices["executeListeningOperation"]>
          >(),
      }),
      {
        allowedToolNames: ["ableton_listening"],
        allowedOperationIds: [
          "listening.inspect_listeners",
          "listening.play_arrangement_and_listen",
          "listening.get_pass",
        ],
      },
    );
    expect(scoped).toHaveLength(1);
    const tool = scoped[0]!;
    expect(tool.description).toContain(
      "Allowed action values in this scope: inspect-listeners, play-arrangement-and-listen, get-pass.",
    );
    expect(tool.description).not.toContain("play-session-and-listen");
    const parameters = tool.parameters as {
      safeParse(value: unknown): { success: boolean };
      toJSONSchema(): Record<string, unknown>;
    };
    expect(parameters.safeParse({ action: "inspect-listeners" }).success).toBe(
      true,
    );
    expect(
      parameters.safeParse({
        action: "play-arrangement-and-listen",
        listenerIds: ["listener"],
        startBeat: 0.25,
        endBeat: 3.75,
        maximumDurationMs: 8000,
      }).success,
    ).toBe(true);
    expect(
      parameters.safeParse({ action: "get-pass", passId: "pass" }).success,
    ).toBe(true);
    expect(
      parameters.safeParse({ action: "play-arrangement-and-listen" }).success,
    ).toBe(false);
    expect(
      parameters.safeParse({ action: "cancel", passId: "pass" }).success,
    ).toBe(false);
    expect(parameters.toJSONSchema()).toMatchObject({
      properties: {
        action: {
          enum: [
            "get-pass",
            "inspect-listeners",
            "play-arrangement-and-listen",
          ],
        },
      },
    });
  });

  it.each(["default", "full", "session-only"] as const)(
    "advertises the Session location discriminator and denies a kind-based target (%s)",
    async (scope) => {
      const executeListeningOperation =
        vi.fn<NonNullable<AbletonToolServices["executeListeningOperation"]>>();
      const set = createAbletonTools({
        ...services(),
        executeListeningOperation,
      });
      const listening =
        scope === "default"
          ? toolByName(set, "ableton_listening")
          : scopeAbletonTools(set, {
              allowedToolNames: ["ableton_listening"],
              ...(scope === "session-only"
                ? { allowedOperationIds: ["listening.play_session_and_listen"] }
                : {}),
            })[0]!;
      expect(listening.description).toContain(
        'play-session-and-listen requires target.view="session", not target.kind',
      );
      expect(listening.description).toContain(
        "captures available metric families automatically",
      );
      expect(listening.description).toContain(
        "never batch or parallelize listening calls",
      );
      expect(listening.description).toContain(
        "stop transport only if it is moving",
      );
      expect(listening.description).toContain(
        "Do not start playback separately",
      );
      expect(listening.description).toContain(
        "Normally omit listenerIds; these identify installed devices, not metric or feature names",
      );
      interface Schema {
        const?: unknown;
        properties?: Record<string, Schema>;
        oneOf?: Schema[];
        anyOf?: Schema[];
      }
      const parameters = listening.parameters as {
        toJSONSchema(): Schema;
        safeParse(value: unknown): { success: boolean };
      };
      const targetSchema = (
        agentSchemaActionVariant(
          parameters.toJSONSchema() as Record<string, unknown>,
          "play-session-and-listen",
        ) as Schema | undefined
      )?.properties?.target;
      expect(targetSchema?.properties?.view?.const).toBe("session");
      expect(targetSchema?.properties).not.toHaveProperty("kind");
      const target = {
        view: "session",
        track: {
          kind: "regular",
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000001",
          expectedName: "audio-track",
        },
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
        expectedClipName: "clip-1",
      };
      expect(
        parameters.safeParse({ action: "play-session-and-listen", target })
          .success,
      ).toBe(true);
      const { view, ...location } = target;
      const args = {
        action: "play-session-and-listen",
        target: { kind: view, ...location },
      };
      await expect(
        listening.handler?.(args, {
          sessionId: "session",
          toolCallId: "wrong-location-discriminator",
          toolName: "ableton_listening",
          arguments: args,
        }),
      ).resolves.toMatchObject({ resultType: "failure" });
      expect(executeListeningOperation).not.toHaveBeenCalled();
      const metricNames = {
        action: "play-session-and-listen",
        target,
        listenerIds: [
          "level",
          "spectral-centroid",
          "attacks",
          "mel-bands",
          "pitch",
          "spectral-shape",
        ],
      };
      await expect(
        listening.handler?.(metricNames, {
          sessionId: "session",
          toolCallId: "metric-names-are-not-listeners",
          toolName: "ableton_listening",
          arguments: metricNames,
        }),
      ).resolves.toMatchObject({ resultType: "failure" });
      expect(executeListeningOperation).not.toHaveBeenCalled();
    },
  );

  it.each(["default", "scoped"] as const)(
    "preserves action-specific listening guidance in the %s SDK schema and rejects the recorded invalid calls before execution",
    async (scope) => {
      const executeListeningOperation =
        vi.fn<NonNullable<AbletonToolServices["executeListeningOperation"]>>();
      const executeContextOperation =
        vi.fn<NonNullable<AbletonToolServices["executeContextOperation"]>>();
      const set = createAbletonTools({
        ...services(),
        executeListeningOperation,
        executeContextOperation,
      });
      const tools =
        scope === "default"
          ? [
              toolByName(set, "ableton_listening"),
              toolByName(set, "ableton_context"),
            ]
          : scopeAbletonTools(set, {
              allowedToolNames: ["ableton_listening", "ableton_context"],
              allowedOperationIds: [
                "listening.inspect_listeners",
                "listening.play_arrangement_and_listen",
                "listening.get_pass",
                "context.read",
                "context.compare",
              ],
            });
      const listening = tools.find(({ name }) => name === "ableton_listening")!;
      const context = tools.find(({ name }) => name === "ableton_context")!;
      interface ActionSchema {
        description?: string;
        properties?: Record<string, { const?: unknown; description?: string }>;
        required?: string[];
      }
      const parameters = listening.parameters as {
        toJSONSchema(): { oneOf?: ActionSchema[]; anyOf?: ActionSchema[] };
      };
      const arrangement = agentSchemaActionVariant(
        parameters.toJSONSchema(),
        "play-arrangement-and-listen",
      ) as ActionSchema | undefined;
      expect(arrangement?.description).toContain(
        "durationBeats is not accepted",
      );
      expect(arrangement?.properties?.startBeat?.description).toContain(
        "zero-based",
      );
      expect(arrangement?.properties?.endBeat?.description).toContain(
        "absolute ending beat",
      );
      expect(arrangement?.required).toEqual(expect.arrayContaining(["action"]));
      expect(arrangement?.required).not.toContain("maximumDurationMs");
      expect(arrangement?.properties?.maximumDurationMs).toMatchObject({
        default: 900000,
      });
      expect(arrangement?.properties).toHaveProperty("sources");
      expect(arrangement?.required).not.toContain("listenerIds");
      const invalidCalls = [
        {
          tool: listening,
          arguments: {
            action: "play-arrangement-and-listen",
            listenerIds: ["listener"],
            startBeat: 0.25,
            durationBeats: 3.5,
            maximumDurationMs: 8000,
          },
        },
        {
          tool: context,
          arguments: { action: "list", contextId: "known-context" },
        },
      ];
      for (const [index, invalid] of invalidCalls.entries()) {
        const result = await invalid.tool.handler?.(invalid.arguments, {
          sessionId: "sdk",
          toolCallId: `invalid-${index}`,
          toolName: invalid.tool.name,
          arguments: invalid.arguments,
        });
        expect(result).toMatchObject({ resultType: "failure" });
      }
      expect(executeListeningOperation).not.toHaveBeenCalled();
      expect(executeContextOperation).not.toHaveBeenCalled();
    },
  );

  it.each(["default", "mixed", "list-only"] as const)(
    "exposes cursor-only musical read pagination in the %s SDK schema",
    async (scope) => {
      const nextCursor = "opaque-feature-cursor+/=page-2";
      const target = {
        kind: "capture" as const,
        sessionId: "session",
        liveSetId: "set",
        contextId: "context",
        coordinate: "transport-beats" as const,
        range: { startBeat: 0, endBeat: 4 },
      };
      const analysis = analysisPageSchema.parse({
        source: {
          name: "track",
          nameTruncated: false,
          location: "Arrangement regular track 1",
          capturedAt: "2026-10-25T23:00:00.000Z",
          coordinate: target.coordinate,
          observedRange: target.range,
          requestedRange: target.range,
          readTarget: target,
          freshness: "fresh",
        },
        readTarget: target,
        status: "unavailable",
        reason: "not-measured",
        overview: [],
        overviewIncluded: true,
        timeline: [],
        overviewExtent: target.range,
        detail: {
          offset: 0,
          returnedItems: 0,
          totalItems: 0,
          truncated: false,
          nextCursor: null,
        },
      });
      const executeContextOperation = vi
        .fn<NonNullable<AbletonToolServices["executeContextOperation"]>>()
        .mockResolvedValueOnce({
          action: "read",
          analyses: [analysis],
          nextCursor,
        })
        .mockResolvedValueOnce({
          action: "read",
          analyses: [analysis],
          nextCursor: null,
        });
      const set = createAbletonTools({
        ...services(),
        executeContextOperation,
      });
      const tool =
        scope === "default"
          ? toolByName(set, "ableton_context")
          : scopeAbletonTools(set, {
              allowedToolNames: ["ableton_context"],
              allowedOperationIds:
                scope === "list-only"
                  ? ["context.read"]
                  : ["context.read", "context.compare", "context.search"],
            })[0]!;
      interface Variant {
        description?: string;
        additionalProperties?: boolean;
        properties?: Record<string, { const?: unknown; description?: string }>;
        oneOf?: Variant[];
        anyOf?: Variant[];
      }
      const parameters = tool.parameters as {
        toJSONSchema(): Variant;
        safeParse(value: unknown): { success: boolean };
      };
      expect(tool.description).toContain("pinned continuations");
      expect(tool.description).toContain(
        'Read continuations need only {action:"read",cursor:nextCursor}',
      );
      expect(tool.description).toContain("no discovery or Bash is needed");
      expect(tool.description).toContain(
        "Overview counts and sampled measures do not replace unread values",
      );
      expect(tool.description).toContain('read detail="feature-shapes"');
      expect(tool.description).toContain(
        "copy a returned readTarget unchanged",
      );
      const wire = JSON.parse(
        JSON.stringify(parameters.toJSONSchema()),
      ) as Variant;
      expect(wire.properties).not.toHaveProperty("offset");
      const inventory = agentSchemaActionVariant(
        wire as Record<string, unknown>,
        "read",
      ) as Variant | undefined;
      expect(inventory?.properties).toHaveProperty("cursor");
      expect(inventory?.properties).toHaveProperty("target");
      expect(inventory?.properties).not.toHaveProperty("limit");
      expect(inventory?.properties).not.toHaveProperty("offset");
      expect(inventory?.additionalProperties).toBe(false);
      const args = {
        action: "read",
        target,
      };
      expect(
        parameters.safeParse({ ...args, detail: "feature-shapes" }).success,
      ).toBe(true);
      const invoke = (
        arguments_: Record<string, unknown>,
        toolCallId: string,
      ) =>
        tool.handler?.(arguments_, {
          sessionId: "sdk",
          toolCallId,
          toolName: "ableton_context",
          arguments: arguments_,
        });
      expect(parameters.safeParse({ ...args, offset: 0 }).success).toBe(false);
      const denied = await invoke({ ...args, offset: 0 }, "invalid-offset");
      expect(denied).toMatchObject({ resultType: "failure" });
      expect(denied).toHaveProperty(
        "error",
        expect.stringContaining("invalid_tool_arguments"),
      );
      expect(executeContextOperation).not.toHaveBeenCalled();
      const firstPage = await invoke(args, "first-page");
      expect(firstPage).toEqual({
        action: "read",
        analyses: [analysis],
        nextCursor,
      });
      const encoded = JSON.stringify(firstPage);
      expect(encoded.indexOf('"nextCursor"')).toBeLessThan(
        encoded.indexOf('"analyses"'),
      );
      expect(encoded.indexOf('"detail"')).toBeLessThan(
        encoded.indexOf('"timeline"'),
      );
      await expect(
        invoke({ action: "read", cursor: nextCursor }, "second-page"),
      ).resolves.toEqual({
        action: "read",
        analyses: [analysis],
        nextCursor: null,
      });
      expect(
        executeContextOperation.mock.calls.map(([request]) => request),
      ).toEqual([args, { action: "read", cursor: nextCursor }]);
    },
  );

  it.each([
    ["read", "analyses"],
    ["compare", "comparisons"],
    ["search", "matches"],
  ] as const)(
    "puts %s continuation before bulk %s in the wire schema",
    (action, collection) => {
      const schema = analysisOperationResultSchema.options.find(
        (option) => option.shape.action.value === action,
      )!;
      const keys = Object.keys(schema.shape);
      expect(keys.indexOf("nextCursor")).toBeGreaterThanOrEqual(0);
      expect(keys.indexOf("nextCursor")).toBeLessThan(keys.indexOf(collection));
    },
  );

  it("does not advertise capture actions in a lookup-only listening scope", () => {
    const [tool] = scopeAbletonTools(
      createAbletonTools({
        ...services(),
        executeListeningOperation:
          vi.fn<
            NonNullable<AbletonToolServices["executeListeningOperation"]>
          >(),
      }),
      {
        allowedToolNames: ["ableton_listening"],
        allowedOperationIds: ["listening.get_pass"],
      },
    );
    expect(tool?.description).toContain(
      "Allowed action values in this scope: get-pass.",
    );
    expect(tool?.description).not.toContain(
      "Allowed action values in this scope: inspect-listeners",
    );
  });

  it("fails closed when a connected capability document omits an action", () => {
    const scoped = scopeAbletonTools(createAbletonTools(services()), {
      allowedToolNames: ["ableton_recording"],
      allowedOperationIds: ["recording.inspect", "recording.set_overdub"],
      capabilities: {
        "recording.inspect": true,
      },
    });
    const recording = scoped[0];
    const parameters = recording?.parameters as {
      safeParse(value: unknown): { success: boolean };
    };

    expect(parameters.safeParse({ action: "inspect" }).success).toBe(true);
    expect(
      parameters.safeParse({ action: "set-overdub", enabled: true }).success,
    ).toBe(false);
  });

  it("prunes consolidated actions by operation and capability", () => {
    const scoped = scopeAbletonTools(createAbletonTools(services()), {
      allowedToolNames: ["ableton_arrangement"],
      allowedOperationIds: ["arrangement.inspect", "arrangement.fill_region"],
      capabilities: {
        "arrangement.inspect": true,
        "arrangement.fill_region": false,
      },
    });
    const parameters = scoped[0]?.parameters as {
      safeParse(value: unknown): { success: boolean };
      toJSONSchema(): Record<string, unknown>;
    };

    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.description).toContain(
      'Use action "inspect" for read-only Arrangement clip inventories, playback extent, or source verification',
    );
    expect(scoped[0]?.description).toContain(
      'Never use "set-clip-properties" as an inspection action',
    );
    expect(
      parameters.safeParse({ action: "inspect", offset: 0, limit: 10 }).success,
    ).toBe(true);
    expect(
      parameters.safeParse({
        action: "fill-region",
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
        regionStart: 0,
        regionEnd: 16,
      }).success,
    ).toBe(false);
    expect(JSON.stringify(parameters.toJSONSchema())).not.toContain(
      '"const":"fill-region"',
    );
  });

  it("resolves action-aware metadata and exact affected tracks from arguments", async () => {
    const source = {
      kind: "track-device",
      track: {
        kind: "master",
        expectedReference: "00000000-0000-4000-8000-000000000003",
        expectedName: "Master",
      },
      device: {
        index: 1,
        expectedReference: "00000000-0000-4000-8000-000000000010",
        expectedName: "Drum Rack",
      },
    };
    expect(
      resolveAbletonOperation("ableton_devices", { action: "delete", source }),
    ).toMatchObject({
      descriptor: {
        operationId: "devices.delete",
        handlerBinding: "deleteDevice",
        risk: "destructive",
      },
      affectedTrackReferences: [source.track.expectedReference],
    });
    await expect(
      createAbletonPermissionHandler()(
        {
          kind: "custom-tool",
          toolName: "ableton_devices",
          toolDescription: "Delete device",
          args: { action: "delete", source },
        },
        { sessionId: "session" },
      ),
    ).resolves.toMatchObject({ kind: "reject" });
    const operation = resolveAbletonOperation("ableton_devices", {
      action: "move",
      source: {
        kind: "track-device",
        track: {
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000001",
          expectedName: "Drums",
        },
        device: {
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000010",
          expectedName: "Drum Rack",
        },
      },
      destination: {
        kind: "track",
        track: {
          index: 1,
          expectedReference: "00000000-0000-4000-8000-000000000002",
          expectedName: "Bass",
        },
        deviceIndex: 0,
      },
    });

    expect(operation).toMatchObject({
      descriptor: {
        operationId: "devices.move",
        action: "move",
        handlerBinding: "moveDevice",
        editScope: "affected-tracks",
      },
      affectedTrackReferences: [
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002",
      ],
      lifecycleIdentity: {
        domain: "devices",
        action: "move",
        targetKind: "track-device-to-track",
      },
    });
  });

  it("classifies recording and global history actions with exact approval scope", () => {
    const globalRecord = resolveAbletonOperation("ableton_recording", {
      action: "set-arrangement-record",
      enabled: true,
    });
    expect(globalRecord?.metadata).toMatchObject({
      operationId: "recording.set_arrangement_record",
      risk: "broad",
      editScope: "session",
    });
    expect(globalRecord?.descriptor).toMatchObject({
      protocolCommand: "recording.set_arrangement_record",
      lifecycleEvents: {
        requested: "agent.operation.requested",
        policyEvaluated: "agent.operation.policy",
        queued: "agent.operation.queued",
        started: "agent.operation.started",
        progress: "workflow_job.progress",
        verification: "agent.operation.verification",
        completed: "agent.operation.completed",
        failed: "agent.operation.failed",
        cancelled: "agent.operation.cancelled",
      },
    });

    const timed = resolveAbletonOperation("ableton_recording", {
      action: "record-session-slot",
      target: {
        track: {
          kind: "regular",
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000001",
          expectedName: "Drums",
        },
        sceneIndex: 2,
        expectedSceneReference: "00000000-0000-4000-8000-000000000020",
        expectedSceneName: "Verse",
        expectedHasClip: false,
      },
      durationBeats: 4,
    });
    expect(timed?.affectedTrackReferences).toEqual([
      "00000000-0000-4000-8000-000000000001",
    ]);
    expect(timed?.metadata).toMatchObject({
      duration: "long",
      editScope: "affected-tracks",
      mutationTarget: "tracks",
    });

    expect(
      resolveAbletonOperation("ableton_live_history", {
        action: "undo",
        confirmation: "global-live-history",
      })?.metadata,
    ).toMatchObject({ risk: "broad", editScope: "session" });
  });

  it("invokes application service ports instead of transport code", async () => {
    const ports = services();
    const toolSet = createAbletonTools(ports);
    const invocation = {
      sessionId: "session",
      toolCallId: "call",
      toolName: "test",
      arguments: {},
    };

    const invoke = async (toolName: string, args: Record<string, unknown>) =>
      toolByName(toolSet, toolName).handler?.(args, {
        ...invocation,
        toolName,
        arguments: args,
      });

    await invoke("ableton_session", { action: "connection-status" });
    await invoke("ableton_session", { action: "inspect" });
    await invoke("ableton_transport", { action: "set-tempo", tempo: 132 });
    await invoke("ableton_transport", {
      action: "set-playing",
      isPlaying: true,
    });
    await invoke("ableton_transport", {
      action: "inspect-arrangement",
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_transport", {
      action: "set-arrangement-loop",
      enabled: true,
      start: 8,
      length: 16,
    });
    await invoke("ableton_transport", {
      action: "create-cue-point",
      time: 32,
      name: "Chorus",
    });
    await invoke("ableton_transport", {
      action: "delete-cue-point",
      expectedReference: "00000000-0000-4000-8000-000000000030",
      expectedName: "Chorus",
      expectedTime: 32,
    });
    await invoke("ableton_tracks", {
      action: "create",
      kind: "audio",
      name: "Vocals",
    });
    await invoke("ableton_tracks", {
      action: "rename",
      index: 1,
      expectedReference: "00000000-0000-4000-8000-000000000002",
      expectedName: "Bass",
      name: "Sub Bass",
    });
    await invoke("ableton_mixer_routing", {
      action: "set-track-mixer",
      index: 1,
      expectedReference: "00000000-0000-4000-8000-000000000002",
      expectedName: "Sub Bass",
      isMuted: true,
      volume: 0.6,
    });
    const clipTarget = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
    };
    const clipReference = "00000000-0000-4000-8000-000000000010";
    await invoke("ableton_session_clips", {
      action: "create-midi",
      ...clipTarget,
      length: 4,
      name: "Beat",
    });
    await invoke("ableton_session_clips", {
      action: "replace-notes",
      ...clipTarget,
      expectedClipReference: clipReference,
      allowPerNoteExpressionLoss: true,
      notes: [
        {
          pitch: 36,
          startTime: 0,
          duration: 0.25,
          velocity: 110,
          mute: false,
        },
      ],
    });
    await invoke("ableton_session_clips", {
      action: "launch",
      ...clipTarget,
      expectedClipReference: clipReference,
    });
    await invoke("ableton_session_clips", {
      action: "duplicate",
      ...clipTarget,
      expectedClipReference: clipReference,
      destinationTrackIndex: 1,
      expectedDestinationTrackReference: "00000000-0000-4000-8000-000000000002",
      expectedDestinationTrackName: "Bass",
      destinationSceneIndex: 1,
    });
    await invoke("ableton_session_clips", {
      action: "delete",
      ...clipTarget,
      expectedClipReference: clipReference,
    });
    await invoke("ableton_session_clips", {
      action: "set-properties",
      ...clipTarget,
      expectedClipReference: clipReference,
      name: "Beat Updated",
      muted: true,
    });
    const arrangementClipTarget = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      expectedClipReference: "00000000-0000-4000-8000-000000000020",
      expectedStartTime: 8,
    };
    await invoke("ableton_arrangement", {
      action: "create-midi-clip",
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      startTime: 8,
      length: 4,
      name: "Verse",
    });
    await invoke("ableton_arrangement", {
      action: "inspect",
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_arrangement", {
      action: "delete-clip",
      ...arrangementClipTarget,
    });
    await invoke("ableton_arrangement", {
      action: "replace-notes",
      ...arrangementClipTarget,
      allowPerNoteExpressionLoss: false,
      notes: [
        {
          pitch: 60,
          startTime: 0,
          duration: 1,
          velocity: 100,
          mute: false,
        },
      ],
    });
    await invoke("ableton_arrangement", {
      action: "duplicate-clip",
      ...clipTarget,
      expectedClipReference: clipReference,
      destinationTime: 16,
    });
    await invoke("ableton_arrangement", {
      action: "fill-region",
      ...clipTarget,
      expectedClipReference: clipReference,
      regionStart: 16,
      regionEnd: 34,
    });
    await invoke("ableton_arrangement", {
      action: "set-clip-properties",
      ...arrangementClipTarget,
      expectedClipReference: "00000000-0000-4000-8000-000000000021",
      expectedStartTime: 16,
      name: "Chorus",
      muted: true,
      looping: false,
    });
    const deviceTarget = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      deviceIndex: 0,
      expectedDeviceReference: "00000000-0000-4000-8000-000000000040",
      expectedDeviceName: "Operator",
    };
    const chainTarget = {
      ...deviceTarget,
      chainIndex: 0,
      expectedChainReference: "00000000-0000-4000-8000-000000000042",
      expectedChainName: "Main",
    };
    const padTarget = {
      ...deviceTarget,
      padIndex: 0,
      expectedPadReference: "00000000-0000-4000-8000-000000000044",
      expectedPadNote: 36,
      expectedPadName: "Kick",
    };
    const operationTrack = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
    };
    const operationDevice = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000040",
      expectedName: "Operator",
    };
    const operationChain = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000042",
      expectedName: "Main",
    };
    const operationSource = {
      kind: "track-device" as const,
      track: operationTrack,
      device: operationDevice,
    };
    const operationDestination = {
      kind: "track" as const,
      track: operationTrack,
      deviceIndex: 0,
    };
    const operationChainTarget = {
      kind: "rack-chain" as const,
      track: operationTrack,
      rack: operationDevice,
      chain: operationChain,
    };
    await invoke("ableton_devices", {
      action: "inspect",
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_devices", {
      action: "inspect-parameters",
      ...deviceTarget,
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_devices", {
      action: "inspect-rack-chains",
      ...deviceTarget,
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_devices", {
      action: "inspect-rack-chain-devices",
      ...chainTarget,
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_devices", {
      action: "inspect-drum-rack-pads",
      ...deviceTarget,
      includeEmpty: true,
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_devices", {
      action: "inspect-drum-pad-chains",
      ...padTarget,
      offset: 0,
      limit: 8,
    });
    await invoke("ableton_devices", {
      action: "inspect-drum-pad-chain-devices",
      ...padTarget,
      chainIndex: 0,
      expectedChainReference: "00000000-0000-4000-8000-000000000045",
      expectedChainName: "Kick",
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_devices", {
      action: "set-enabled",
      ...deviceTarget,
      enabled: false,
    });
    await invoke("ableton_devices", {
      action: "set-parameter",
      ...deviceTarget,
      parameterIndex: 1,
      expectedParameterReference: "00000000-0000-4000-8000-000000000041",
      expectedParameterName: "Filter Freq",
      normalizedValue: 0.75,
    });
    await invoke("ableton_devices", {
      action: "inspect-chain-mixer",
      target: operationChainTarget,
    });
    await invoke("ableton_devices", {
      action: "find-position",
      source: operationSource,
      destination: operationDestination,
    });
    await invoke("ableton_devices", {
      action: "move",
      source: operationSource,
      destination: operationDestination,
    });
    await invoke("ableton_devices", {
      action: "set-chain-properties",
      target: operationChainTarget,
      name: "Parallel",
      colorIndex: 17,
    });
    await invoke("ableton_devices", {
      action: "set-chain-mixer",
      target: operationChainTarget,
      mute: true,
    });
    const browserTarget = {
      expectedItemReference: "00000000-0000-4000-8000-000000000050",
      expectedItemRoot: "instruments" as const,
      expectedItemPath: [
        { index: 0, name: "Synths" },
        { index: 0, name: "Operator" },
      ],
      expectedItemName: "Operator",
      expectedItemUri: "ableton://instruments/operator",
    };
    await invoke("ableton_browser", { action: "roots" });
    await invoke("ableton_browser", {
      action: "children",
      ...browserTarget,
      offset: 0,
      limit: 10,
    });
    await invoke("ableton_browser", {
      action: "search",
      query: "operator",
      roots: ["instruments"],
      maxNodes: 32,
      maxResults: 5,
      maxDepth: 3,
      maxDurationMs: 100,
    });
    await invoke("ableton_browser", {
      action: "search-external-plugins",
      query: "serum",
      maxNodes: 64,
      maxResults: 10,
      maxDepth: 4,
      maxDurationMs: 100,
    });
    await invoke("ableton_browser", {
      action: "load-item",
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      ...browserTarget,
    });

    /*
    await toolSet.tools[0].handler?.({}, invocation);
    await toolSet.tools[1].handler?.({}, invocation);
    await toolSet.tools[2].handler?.({ tempo: 132 }, invocation);
    await toolSet.tools[3].handler?.({ isPlaying: true }, invocation);
    await toolSet.tools[4].handler?.({ offset: 0, limit: 10 }, invocation);
    await toolSet.tools[5].handler?.(
      { enabled: true, start: 8, length: 16 },
      invocation,
    );
    await toolSet.tools[6].handler?.({ time: 32, name: "Chorus" }, invocation);
    await toolSet.tools[7].handler?.(
      {
        expectedReference: "00000000-0000-4000-8000-000000000030",
        expectedName: "Chorus",
        expectedTime: 32,
      },
      invocation,
    );
    await toolSet.tools[8].handler?.(
      { kind: "audio", name: "Vocals" },
      invocation,
    );
    await toolSet.tools[9].handler?.(
      {
        index: 1,
        expectedReference: "00000000-0000-4000-8000-000000000002",
        expectedName: "Bass",
        expectedKind: "midi",
      },
      invocation,
    );
    await toolSet.tools[10].handler?.(
      {
        index: 1,
        expectedReference: "00000000-0000-4000-8000-000000000002",
        expectedName: "Bass",
        name: "Sub Bass",
      },
      invocation,
    );
    await toolSet.tools[11].handler?.(
      {
        index: 1,
        expectedReference: "00000000-0000-4000-8000-000000000002",
        expectedName: "Sub Bass",
        isMuted: true,
        volume: 0.6,
      },
      invocation,
    );
    await toolSet.tools[12].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        length: 4,
        name: "Beat",
      },
      invocation,
    );
    await toolSet.tools[13].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
        allowPerNoteExpressionLoss: true,
        notes: [
          {
            pitch: 36,
            startTime: 0,
            duration: 0.25,
            velocity: 110,
            mute: false,
          },
        ],
      },
      invocation,
    );
    await toolSet.tools[14].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
      },
      invocation,
    );
    await toolSet.tools[15].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
        destinationTrackIndex: 1,
        expectedDestinationTrackReference:
          "00000000-0000-4000-8000-000000000002",
        expectedDestinationTrackName: "Bass",
        destinationSceneIndex: 1,
      },
      invocation,
    );
    await toolSet.tools[16].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
      },
      invocation,
    );
    await toolSet.tools[17].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
        name: "Beat Updated",
        muted: true,
      },
      invocation,
    );
    await toolSet.tools[18].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        startTime: 8,
        length: 4,
        name: "Verse",
      },
      invocation,
    );
    await toolSet.tools[19].handler?.({ offset: 0, limit: 10 }, invocation);
    await toolSet.tools[20].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        expectedClipReference: "00000000-0000-4000-8000-000000000020",
        expectedStartTime: 8,
      },
      invocation,
    );
    await toolSet.tools[21].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        expectedClipReference: "00000000-0000-4000-8000-000000000020",
        expectedStartTime: 8,
        allowPerNoteExpressionLoss: false,
        notes: [
          {
            pitch: 60,
            startTime: 0,
            duration: 1,
            velocity: 100,
            mute: false,
          },
        ],
      },
      invocation,
    );
    await toolSet.tools[22].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
        destinationTime: 16,
      },
      invocation,
    );
    await toolSet.tools[23].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        expectedClipReference: "00000000-0000-4000-8000-000000000021",
        expectedStartTime: 16,
        name: "Chorus",
        muted: true,
        looping: false,
      },
      invocation,
    );
    const deviceTarget = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      deviceIndex: 0,
      expectedDeviceReference: "00000000-0000-4000-8000-000000000040",
      expectedDeviceName: "Operator",
    };
    await toolSet.tools[24].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        offset: 0,
        limit: 10,
      },
      invocation,
    );
    await toolSet.tools[25].handler?.(
      { ...deviceTarget, offset: 0, limit: 10 },
      invocation,
    );
    await toolSet.tools[26].handler?.(
      { ...deviceTarget, offset: 0, limit: 10 },
      invocation,
    );
    const chainTarget = {
      ...deviceTarget,
      chainIndex: 0,
      expectedChainReference: "00000000-0000-4000-8000-000000000042",
      expectedChainName: "Main",
    };
    await toolSet.tools[27].handler?.(
      { ...chainTarget, offset: 0, limit: 10 },
      invocation,
    );
    await toolSet.tools[28].handler?.(
      { ...deviceTarget, includeEmpty: true, offset: 0, limit: 10 },
      invocation,
    );
    const padTarget = {
      ...deviceTarget,
      padIndex: 0,
      expectedPadReference: "00000000-0000-4000-8000-000000000044",
      expectedPadNote: 36,
      expectedPadName: "Kick",
    };
    await toolSet.tools[29].handler?.(
      { ...padTarget, offset: 0, limit: 8 },
      invocation,
    );
    await toolSet.tools[30].handler?.(
      {
        ...padTarget,
        chainIndex: 0,
        expectedChainReference: "00000000-0000-4000-8000-000000000045",
        expectedChainName: "Kick",
        offset: 0,
        limit: 10,
      },
      invocation,
    );
    await toolSet.tools[31].handler?.(
      { ...deviceTarget, enabled: false },
      invocation,
    );
    await toolSet.tools[32].handler?.(
      {
        ...deviceTarget,
        parameterIndex: 1,
        expectedParameterReference: "00000000-0000-4000-8000-000000000041",
        expectedParameterName: "Filter Freq",
        normalizedValue: 0.75,
      },
      invocation,
    );
    const browserTarget = {
      expectedItemReference: "00000000-0000-4000-8000-000000000050",
      expectedItemRoot: "instruments" as const,
      expectedItemPath: [
        { index: 0, name: "Synths" },
        { index: 0, name: "Operator" },
      ],
      expectedItemName: "Operator",
      expectedItemUri: "ableton://instruments/operator",
    };
    await toolSet.tools[33].handler?.({}, invocation);
    await toolSet.tools[34].handler?.(
      { ...browserTarget, offset: 0, limit: 10 },
      invocation,
    );
    await toolSet.tools[35].handler?.(
      {
        query: "operator",
        roots: ["instruments"],
        maxNodes: 32,
        maxResults: 5,
        maxDepth: 3,
        maxDurationMs: 100,
      },
      invocation,
    );
    await toolSet.tools[36].handler?.(
      {
        query: "serum",
        maxNodes: 64,
        maxResults: 10,
        maxDepth: 4,
        maxDurationMs: 100,
      },
      invocation,
    );
    await toolSet.tools[37].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        ...browserTarget,
      },
      invocation,
    );
    const operationTrack = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
    };
    const operationDevice = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000040",
      expectedName: "Operator",
    };
    const operationChain = {
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000042",
      expectedName: "Main",
    };
    const operationSource = {
      kind: "track-device" as const,
      track: operationTrack,
      device: operationDevice,
    };
    const operationDestination = {
      kind: "track" as const,
      track: operationTrack,
      deviceIndex: 0,
    };
    const operationChainTarget = {
      kind: "rack-chain" as const,
      track: operationTrack,
      rack: operationDevice,
      chain: operationChain,
    };
    await toolSet.tools[38].handler?.(
      { target: operationChainTarget },
      invocation,
    );
    await toolSet.tools[39].handler?.(
      { source: operationSource, destination: operationDestination },
      invocation,
    );
    await toolSet.tools[40].handler?.(
      { source: operationSource, destination: operationDestination },
      invocation,
    );
    await toolSet.tools[41].handler?.(
      {
        target: operationChainTarget,
        name: "Parallel",
        colorIndex: 17,
      },
      invocation,
    );
    await toolSet.tools[42].handler?.(
      { target: operationChainTarget, mute: true },
      invocation,
    );
    await toolSet.tools[58].handler?.(
      {
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Drums",
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000010",
        regionStart: 16,
        regionEnd: 34,
      },
      invocation,
    );
    */
    const setSqlSearchTool = (toolSet.tools as readonly Tool[]).find(
      (tool) => tool.name === "set_sql_search",
    );
    await setSqlSearchTool?.handler?.(
      {
        sql: "SELECT snapshot_id FROM set_history_snapshots WHERE live_set_id = :live_set_id",
        parameters: { live_set_id: "set-test" },
        limit: 25,
      },
      invocation,
    );

    expect(ports.getConnectionStatus).toHaveBeenCalledTimes(43);
    expect(ports.setHistoryQuery.query).toHaveBeenCalledWith({
      sql: "SELECT snapshot_id FROM set_history_snapshots WHERE live_set_id = ?",
      parameters: ["set-test"],
      maxRows: 25,
    });
    expect(ports.inspectSession).toHaveBeenCalledOnce();
    expect(ports.setTempo).toHaveBeenCalledWith(132);
    expect(ports.setPlaying).toHaveBeenCalledWith(true);
    expect(ports.inspectArrangementTransport).toHaveBeenCalledWith({
      offset: 0,
      limit: 10,
    });
    expect(ports.setArrangementLoop).toHaveBeenCalledWith({
      enabled: true,
      start: 8,
      length: 16,
    });
    expect(ports.createCuePoint).toHaveBeenCalledWith({
      time: 32,
      name: "Chorus",
    });
    expect(ports.deleteCuePoint).toHaveBeenCalledWith({
      expectedReference: "00000000-0000-4000-8000-000000000030",
      expectedName: "Chorus",
      expectedTime: 32,
    });
    expect(ports.createTrack).toHaveBeenCalledWith({
      kind: "audio",
      name: "Vocals",
    });
    expect(ports.deleteTrack).not.toHaveBeenCalled();
    expect(ports.renameTrack).toHaveBeenCalledWith({
      index: 1,
      expectedReference: "00000000-0000-4000-8000-000000000002",
      expectedName: "Bass",
      name: "Sub Bass",
    });
    expect(ports.setTrackMixer).toHaveBeenCalledWith({
      index: 1,
      expectedReference: "00000000-0000-4000-8000-000000000002",
      expectedName: "Sub Bass",
      isMuted: true,
      volume: 0.6,
    });
    expect(ports.createMidiClip).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      length: 4,
      name: "Beat",
    });
    expect(ports.replaceMidiNotes).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000010",
      allowPerNoteExpressionLoss: true,
      notes: [
        {
          pitch: 36,
          startTime: 0,
          duration: 0.25,
          velocity: 110,
          mute: false,
        },
      ],
    });
    expect(ports.launchSessionClip).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000010",
    });
    expect(ports.duplicateSessionClip).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000010",
      destinationTrackIndex: 1,
      expectedDestinationTrackReference: "00000000-0000-4000-8000-000000000002",
      expectedDestinationTrackName: "Bass",
      destinationSceneIndex: 1,
    });
    expect(ports.deleteSessionClip).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000010",
    });
    expect(ports.setSessionClipProperties).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000010",
      name: "Beat Updated",
      muted: true,
    });
    expect(ports.createArrangementMidiClip).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      startTime: 8,
      length: 4,
      name: "Verse",
    });
    expect(ports.inspectArrangement).toHaveBeenCalledWith({
      offset: 0,
      limit: 10,
    });
    expect(ports.deleteArrangementClip).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      expectedClipReference: "00000000-0000-4000-8000-000000000020",
      expectedStartTime: 8,
    });
    expect(ports.replaceArrangementMidiNotes).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      expectedClipReference: "00000000-0000-4000-8000-000000000020",
      expectedStartTime: 8,
      allowPerNoteExpressionLoss: false,
      notes: [
        {
          pitch: 60,
          startTime: 0,
          duration: 1,
          velocity: 100,
          mute: false,
        },
      ],
    });
    expect(ports.duplicateClipToArrangement).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000010",
      destinationTime: 16,
    });
    expect(ports.fillArrangementRegion).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      sceneIndex: 0,
      expectedClipReference: "00000000-0000-4000-8000-000000000010",
      regionStart: 16,
      regionEnd: 34,
    });
    expect(ports.fillArrangementRegion).toHaveBeenCalledTimes(1);
    expect(ports.setArrangementClipProperties).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      expectedClipReference: "00000000-0000-4000-8000-000000000021",
      expectedStartTime: 16,
      name: "Chorus",
      muted: true,
      looping: false,
    });
    expect(ports.inspectDevices).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      offset: 0,
      limit: 10,
    });
    expect(ports.inspectRackChains).toHaveBeenCalledWith({
      ...deviceTarget,
      offset: 0,
      limit: 10,
    });
    expect(ports.inspectRackChainDevices).toHaveBeenCalledWith({
      ...chainTarget,
      offset: 0,
      limit: 10,
    });
    expect(ports.inspectDrumRackPads).toHaveBeenCalledWith({
      ...deviceTarget,
      offset: 0,
      limit: 10,
    });
    expect(ports.inspectDrumPadChains).toHaveBeenCalledWith({
      ...padTarget,
      offset: 0,
      limit: 8,
    });
    expect(ports.inspectDrumPadChainDevices).toHaveBeenCalledWith({
      ...padTarget,
      chainIndex: 0,
      expectedChainReference: "00000000-0000-4000-8000-000000000045",
      expectedChainName: "Kick",
      offset: 0,
      limit: 10,
    });
    expect(ports.inspectChainMixer).toHaveBeenCalledWith({
      target: operationChainTarget,
    });
    expect(ports.inspectDeviceParameters).toHaveBeenCalledWith({
      ...deviceTarget,
      offset: 0,
      limit: 10,
    });
    expect(ports.setDeviceEnabled).toHaveBeenCalledWith({
      ...deviceTarget,
      enabled: false,
    });
    expect(ports.setDeviceParameter).toHaveBeenCalledWith({
      ...deviceTarget,
      parameterIndex: 1,
      expectedParameterReference: "00000000-0000-4000-8000-000000000041",
      expectedParameterName: "Filter Freq",
      normalizedValue: 0.75,
    });
    expect(ports.inspectBrowserRoots).toHaveBeenCalledOnce();
    expect(ports.inspectBrowserChildren).toHaveBeenCalledWith({
      ...browserTarget,
      offset: 0,
      limit: 10,
    });
    expect(ports.searchBrowser).toHaveBeenCalledWith({
      query: "operator",
      roots: ["instruments"],
      maxNodes: 32,
      maxResults: 5,
      maxDepth: 3,
      maxDurationMs: 100,
    });
    expect(ports.searchBrowser).toHaveBeenCalledWith({
      query: "serum",
      roots: ["plugins"],
      maxNodes: 64,
      maxResults: 10,
      maxDepth: 4,
      maxDurationMs: 100,
    });
    expect(ports.loadBrowserItem).toHaveBeenCalledWith({
      index: 0,
      expectedReference: "00000000-0000-4000-8000-000000000001",
      expectedName: "Drums",
      ...browserTarget,
    });
    expect(ports.setChainProperties).toHaveBeenCalledWith({
      target: operationChainTarget,
      name: "Parallel",
      colorIndex: 17,
    });
  });

  it("auto-approves reads and denies mutations without approval", async () => {
    const handler = createAbletonPermissionHandler();

    await expect(
      handler(
        {
          kind: "custom-tool",
          toolName: "ableton_session",
          toolDescription: "Inspect",
          args: { action: "inspect" },
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    await expect(
      handler(
        {
          kind: "custom-tool",
          toolName: "ableton_transport",
          toolDescription: "Inspect Arrangement transport",
          args: { action: "inspect-arrangement", offset: 0, limit: 100 },
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    await expect(
      handler(
        {
          kind: "custom-tool",
          toolName: "ableton_transport",
          toolDescription: "Set tempo",
          args: { action: "set-tempo", tempo: 132 },
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({
      kind: "reject",
      feedback: "Mutating Ableton tools require explicit user approval",
    });

    await expect(
      handler(
        {
          kind: "custom-tool",
          toolName: "ableton_session",
          toolDescription: "Inspect",
          args: { action: "inspect" },
        },
        { sessionId: "session", managedSettingsEnabled: true },
      ),
    ).resolves.toEqual({ kind: "no-result" });
  });

  it("does not start a Set History query after cancellation", async () => {
    const ports = services();
    const tool = (createAbletonTools(ports).tools as readonly Tool[]).find(
      (candidate) => candidate.name === "set_sql_search",
    )!;
    const controller = new AbortController();
    controller.abort();

    const result = await tool.handler?.(
      { sql: "SELECT snapshot_id FROM set_history_snapshots", limit: 10 },
      {
        sessionId: "session",
        toolCallId: "query-call",
        toolName: "set_sql_search",
        arguments: {},
        signal: controller.signal,
      },
    );

    expect(ports.setHistoryQuery.query).not.toHaveBeenCalled();
    expect(result).toMatchObject({ resultType: "failure" });
  });

  it("routes invalid arguments through structured tool validation", async () => {
    const requestApproval = vi.fn(() => Promise.resolve(true));
    const permission = createAbletonPermissionHandler(requestApproval);
    const result = await permission(
      {
        kind: "custom-tool",
        toolName: "ableton_tracks",
        toolDescription: "Track operations",
        args: { action: "delete" },
      },
      { sessionId: "session", managedSettingsEnabled: false },
    );

    expect(result).toEqual({ kind: "approve-once" });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("does not attribute malformed grouped device calls to another action", async () => {
    const requestApproval = vi.fn(() => Promise.resolve(true));
    const permission = createAbletonPermissionHandler(requestApproval);

    expect(
      resolveAbletonToolMetadata("ableton_devices", {
        action: "get",
        index: 1,
      }),
    ).toBeUndefined();
    expect(
      resolveAbletonToolMetadata("ableton_devices", {
        action: "set-parameter",
      }),
    ).toMatchObject({
      operationId: "devices.set_parameter",
      action: "set-parameter",
    });
    await expect(
      permission(
        {
          kind: "custom-tool",
          toolName: "ableton_devices",
          toolDescription: "Device operations",
          args: { action: "get", index: 1 },
        },
        { sessionId: "session", managedSettingsEnabled: false },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("returns corrective failures for the observed malformed device calls", async () => {
    const deviceTool = toolByName(
      createAbletonTools(services()),
      "ableton_devices",
    );
    const invocation = {
      sessionId: "session",
      toolCallId: "invalid-device",
      toolName: "ableton_devices",
      arguments: {},
    };

    const invalidAction = (await deviceTool.handler?.(
      {
        action: "get",
        index: 1,
        expectedReference: "00000000-0000-4000-8000-000000000001",
        expectedName: "Sine Kick",
        expectedDeviceReference: "00000000-0000-4000-8000-000000000040",
        expectedDeviceName: "Operator",
        limit: 256,
      },
      invocation,
    )) as { error?: string };
    const invalidActionFailure = parseAbletonToolFailure(invalidAction.error);
    expect(invalidActionFailure).toMatchObject({
      code: "invalid_tool_arguments",
      retryable: true,
      details: {
        suppliedAction: "get",
      },
    });
    expect(invalidActionFailure?.details.validActions).toEqual(
      expect.arrayContaining(["inspect-parameters"]),
    );

    const nestedTarget = (await deviceTool.handler?.(
      {
        action: "inspect-parameters",
        target: {
          kind: "track",
          track: {
            index: 1,
            expectedReference: "00000000-0000-4000-8000-000000000001",
            expectedName: "Sine Kick",
          },
          deviceIndex: 0,
        },
        expectedDeviceReference: "00000000-0000-4000-8000-000000000040",
        expectedDeviceName: "Operator",
        limit: 256,
      },
      invocation,
    )) as { error?: string };
    const nestedTargetFailure = parseAbletonToolFailure(nestedTarget.error);
    expect(nestedTargetFailure).toMatchObject({
      code: "invalid_tool_arguments",
      retryable: true,
      details: {
        suppliedAction: "inspect-parameters",
      },
    });
    const expectedShape = nestedTargetFailure?.details.expectedShape as
      { readonly required?: unknown; readonly optional?: unknown } | undefined;
    expect(expectedShape?.required).toEqual(
      expect.arrayContaining([
        "expectedReference",
        "expectedName",
        "deviceIndex",
      ]),
    );
    expect(expectedShape?.optional).toEqual(
      expect.arrayContaining(["index", "kind"]),
    );
  });

  it("returns corrective SQL binding failures without querying history", async () => {
    const ports = services();
    const tool = toolByName(createAbletonTools(ports), "set_sql_search");
    const result = (await tool.handler?.(
      {
        sql: "SELECT occurred_at, tool_name FROM agent_history_tool_calls WHERE live_set_id = 'set-id' ORDER BY occurred_at DESC LIMIT 10",
        parameters: { agentSessionId: null },
        limit: 10,
      },
      {
        sessionId: "session",
        toolCallId: "invalid-sql",
        toolName: "set_sql_search",
        arguments: {},
      },
    )) as { error?: string };

    expect(ports.setHistoryQuery.query).not.toHaveBeenCalled();
    expect(parseAbletonToolFailure(result.error)).toMatchObject({
      code: "invalid_tool_arguments",
      retryable: true,
      details: {
        reason: "unused_parameter",
        parameterName: "agentSessionId",
      },
    });
  });

  it("does not misclassify invalid Browser arguments as user rejection", async () => {
    const requestApproval = vi.fn(() => Promise.resolve(true));
    const permission = createAbletonPermissionHandler(requestApproval);

    await expect(
      permission(
        {
          kind: "custom-tool",
          toolName: "ableton_browser",
          toolDescription: "Load Browser item",
          args: { action: "load-item" },
        },
        { sessionId: "session", managedSettingsEnabled: false },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("delegates reversible mutations to an approval requester", async () => {
    const requestApproval = vi.fn((request: ToolApprovalRequest) => {
      void request;
      return Promise.resolve(true);
    });
    const handler = createAbletonPermissionHandler(requestApproval);

    await expect(
      handler(
        {
          kind: "custom-tool",
          toolName: "ableton_transport",
          toolDescription: "Set tempo",
          args: { action: "set-tempo", tempo: 132 },
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requestApproval.mock.calls[0]?.[0]).toMatchObject({
      metadata: {
        name: "ableton_transport",
        operationId: "transport.set_tempo",
        risk: "reversible",
      },
      arguments: { action: "set-tempo", tempo: 132 },
    });
  });

  it("requests destructive approval metadata for MIDI note removal", async () => {
    const requestApproval = vi.fn((request: ToolApprovalRequest) => {
      void request;
      return Promise.resolve(true);
    });
    const handler = createAbletonPermissionHandler(requestApproval);
    const args = {
      action: "remove",
      target: {
        view: "session",
        track: {
          kind: "regular",
          index: 0,
          expectedReference: "00000000-0000-4000-8000-000000000001",
          expectedName: "Drums",
        },
        sceneIndex: 0,
        expectedClipReference: "00000000-0000-4000-8000-000000000002",
        expectedClipName: "Beat",
      },
      noteIds: [1],
    };

    await expect(
      handler(
        {
          kind: "custom-tool",
          toolName: "ableton_midi_notes",
          toolDescription: "Remove MIDI notes",
          args,
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requestApproval.mock.calls[0]?.[0]).toMatchObject({
      metadata: {
        operationId: "midi_notes.remove",
        risk: "destructive",
      },
      arguments: args,
    });
  });

  it("can require approval for read-only tools", async () => {
    const requests: ToolApprovalRequest[] = [];
    const requestApproval = (
      request: ToolApprovalRequest,
    ): Promise<boolean> => {
      requests.push(request);
      return Promise.resolve(true);
    };
    const handler = createAbletonPermissionHandler(requestApproval, true);

    await expect(
      handler(
        {
          kind: "custom-tool",
          toolName: "ableton_session",
          toolDescription: "Inspect",
          args: { action: "inspect" },
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "approve-once" });
    expect(requests[0]?.metadata.risk).toBe("read");
  });

  it("evaluates read approval policy for each permission request", async () => {
    let askForReads = false;
    const requestApproval = vi.fn(() => Promise.resolve(true));
    const handler = createAbletonPermissionHandler(
      requestApproval,
      () => askForReads,
    );
    const request = {
      kind: "custom-tool" as const,
      toolName: "ableton_session",
      toolDescription: "Inspect",
      args: { action: "inspect" },
    };

    await expect(handler(request, { sessionId: "session" })).resolves.toEqual({
      kind: "approve-once",
    });
    expect(requestApproval).not.toHaveBeenCalled();

    askForReads = true;
    await expect(handler(request, { sessionId: "session" })).resolves.toEqual({
      kind: "approve-once",
    });
    expect(requestApproval).toHaveBeenCalledOnce();
  });

  it("performs structural rejection checks before evaluating read policy", async () => {
    const askForReads = vi.fn(() => true);
    const handler = createAbletonPermissionHandler(
      vi.fn(() => Promise.resolve(true)),
      askForReads,
    );

    await expect(
      handler(
        {
          kind: "custom-tool",
          toolName: "unknown_tool",
          toolDescription: "Unknown",
        },
        { sessionId: "session" },
      ),
    ).resolves.toEqual({ kind: "reject", feedback: "Unknown Ableton tool" });
    expect(askForReads).not.toHaveBeenCalled();
  });
});
