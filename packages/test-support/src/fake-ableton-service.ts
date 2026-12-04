import type { AbletonService } from "@ableton-agent/ableton-contracts";
import type * as Protocol from "@ableton-agent/protocol";
import { PRODUCT_VERSIONS, type ConnectionStatus } from "@ableton-agent/shared";

/** Raised for operations the fake deliberately does not simulate. */
export class UnsupportedByFakeError extends Error {
  public readonly code = "unsupported_by_fake";

  public constructor(operation: string) {
    super(`The fake Ableton service does not implement ${operation}`);
    this.name = "UnsupportedByFakeError";
  }
}

export interface FakeDevice {
  summary: Protocol.DeviceSummary;
  parameters: Protocol.DeviceParameterSummary[];
}

export interface FakeAbletonState {
  status: ConnectionStatus;
  liveIdentity: Protocol.LiveIdentity;
  snapshot: Protocol.SessionSnapshot;
  devicesByTrackReference: Record<string, FakeDevice[]>;
  capabilities: Protocol.CapabilityDocument;
}

const trackReference = "11111111-1111-4111-8111-111111111111";
const clipReference = "22222222-2222-4222-8222-222222222222";
const deviceReference = "33333333-3333-4333-8333-333333333333";
const parameterReference = "44444444-4444-4444-8444-444444444444";

/** A small but internally consistent Live set used by client tests. */
export function defaultFakeState(): FakeAbletonState {
  return {
    status: {
      state: "connected",
      liveVersion: "11.3.43",
      remoteScriptVersion: PRODUCT_VERSIONS.remoteScript,
      liveSetId: "set-fake",
      liveSetName: "Fake Set",
      saved: true,
    },
    capabilities: {
      selectedProtocolVersion: PRODUCT_VERSIONS.protocol,
      liveVersion: "11.3.43",
      remoteScriptVersion: PRODUCT_VERSIONS.remoteScript,
      liveSetId: "set-fake",
      liveSetName: "Fake Set",
      saved: true,
      diagnostics: [],
      capabilities: { "session.inspect": true, "transport.set_tempo": false },
      limits: { maxFrameBytes: 262_144, maxBatchItems: 64 },
    },
    liveIdentity: {
      liveSetId: "set-fake",
      liveSetName: "Fake Set",
      saved: true,
      diagnostics: [],
    },
    snapshot: {
      tempo: 122,
      timeSignature: { numerator: 4, denominator: 4 },
      isPlaying: false,
      trackCount: 1,
      tracks: [
        {
          index: 0,
          reference: trackReference,
          name: "Bass",
          kind: "midi",
          color: 0x79_c2_ff,
          isMuted: false,
          isSoloed: false,
          isArmed: false,
          volume: 0.74,
          pan: -0.08,
        },
      ],
      clips: [
        {
          reference: clipReference,
          trackReference,
          trackIndex: 0,
          sceneIndex: 2,
          name: "Sub Motif",
          kind: "midi",
          length: 16,
          noteCount: 12,
          isPlaying: true,
          isTriggered: false,
        },
      ],
    },
    devicesByTrackReference: {
      [trackReference]: [
        {
          summary: {
            reference: deviceReference,
            trackReference,
            trackIndex: 0,
            index: 0,
            name: "Wavetable",
            className: "InstrumentVector",
            classDisplayName: "Wavetable",
            enabled: true,
            parameterCount: 1,
            canHaveChains: false,
            canHaveDrumPads: false,
          },
          parameters: [
            {
              reference: parameterReference,
              deviceReference,
              index: 0,
              name: "Filter cutoff",
              value: 2400,
              normalizedValue: 0.56,
              min: 20,
              max: 20_000,
              isQuantized: false,
              isEnabled: true,
              valueItemCount: 0,
            },
          ],
        },
      ],
    },
  };
}

/**
 * In-memory {@link AbletonService} used by client tests. Reads are answered
 * from a small deterministic Live set; unsimulated operations throw
 * {@link UnsupportedByFakeError} rather than returning invented success.
 */
export class FakeAbletonService implements AbletonService {
  public inspectListeningContext(
    params: Protocol.InspectListeningContextParams,
  ): Promise<Protocol.InspectListeningContextResult> {
    void params;
    return Promise.reject(
      new UnsupportedByFakeError("inspectListeningContext"),
    );
  }
  public started = false;
  public state: FakeAbletonState;

  public constructor(state: FakeAbletonState = defaultFakeState()) {
    this.state = state;
  }

  public async start(): Promise<void> {
    this.started = true;
  }

  public async stop(): Promise<void> {
    this.started = false;
  }

  public async getStatus(): Promise<ConnectionStatus> {
    return this.started ? this.state.status : { state: "disconnected" };
  }

  public async getCapabilities(): Promise<Protocol.CapabilityDocument> {
    return this.state.capabilities;
  }

  public async getLiveIdentity(): Promise<Protocol.LiveIdentity> {
    return this.state.liveIdentity;
  }

  public async ping(): Promise<Protocol.PingResult> {
    return { pong: true };
  }

  public async inspectSession(): Promise<Protocol.SessionSnapshot> {
    return this.state.snapshot;
  }

  public inspectCuratedLiveState(): Promise<Protocol.InspectCuratedLiveStateResult> {
    return Promise.reject(
      new UnsupportedByFakeError("inspectCuratedLiveState"),
    );
  }

  public executeScenesOperation(): Promise<Protocol.ScenesOperationResult> {
    return Promise.reject(new UnsupportedByFakeError("executeScenesOperation"));
  }

  public executeTracksOperation(): Promise<Protocol.TracksOperationResult> {
    return Promise.reject(new UnsupportedByFakeError("executeTracksOperation"));
  }

  public executeMixerRoutingOperation(): Promise<Protocol.MixerRoutingOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeMixerRoutingOperation"),
    );
  }

  public executeTransportOperation(): Promise<Protocol.TransportOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeTransportOperation"),
    );
  }

  public executeMidiNotesOperation(): Promise<Protocol.MidiNotesOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeMidiNotesOperation"),
    );
  }

  public executeAudioClipsOperation(): Promise<Protocol.AudioClipsOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeAudioClipsOperation"),
    );
  }

  public executeRecordingOperation(): Promise<Protocol.RecordingOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeRecordingOperation"),
    );
  }

  public executeGrooveOperation(): Promise<Protocol.GrooveOperationResult> {
    return Promise.reject(new UnsupportedByFakeError("executeGrooveOperation"));
  }

  public executeSelectionViewOperation(): Promise<Protocol.SelectionViewOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeSelectionViewOperation"),
    );
  }

  public executeLiveHistoryOperation(): Promise<Protocol.LiveHistoryOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeLiveHistoryOperation"),
    );
  }

  public executeBrowserAdapterOperation(): Promise<Protocol.BrowserAdapterOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeBrowserAdapterOperation"),
    );
  }

  public executeSessionAutomationOperation(): Promise<Protocol.SessionAutomationOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeSessionAutomationOperation"),
    );
  }

  public executeArrangementAutomationOperation(): Promise<Protocol.ArrangementAutomationOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeArrangementAutomationOperation"),
    );
  }

  public executeWarpMarkerOperation(): Promise<Protocol.WarpMarkerOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeWarpMarkerOperation"),
    );
  }

  public executeSpecializedDeviceOperation(): Promise<Protocol.SpecializedDeviceOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeSpecializedDeviceOperation"),
    );
  }

  public executeWorkflowJobOperation(): Promise<Protocol.WorkflowJobOperationResult> {
    return Promise.reject(
      new UnsupportedByFakeError("executeWorkflowJobOperation"),
    );
  }

  public async setTempo(tempo: number): Promise<Protocol.SetTempoResult> {
    const beforeTempo = this.state.snapshot.tempo;
    this.state.snapshot = { ...this.state.snapshot, tempo };
    return { beforeTempo, afterTempo: tempo, verified: true };
  }

  public async setPlaying(
    isPlaying: boolean,
  ): Promise<Protocol.SetPlayingResult> {
    const beforeIsPlaying = this.state.snapshot.isPlaying;
    this.state.snapshot = { ...this.state.snapshot, isPlaying };
    return { beforeIsPlaying, afterIsPlaying: isPlaying, verified: true };
  }

  public async inspectDevices(
    params: Protocol.InspectDevicesParams,
  ): Promise<Protocol.InspectDevicesResult> {
    const devices =
      this.state.devicesByTrackReference[params.expectedReference] ?? [];
    const page = devices.slice(params.offset, params.offset + params.limit);
    return {
      devices: page.map((device) => device.summary),
      total: devices.length,
      offset: params.offset,
      limit: params.limit,
    };
  }

  public async inspectDeviceParameters(
    params: Protocol.InspectDeviceParametersParams,
  ): Promise<Protocol.InspectDeviceParametersResult> {
    const device = (
      this.state.devicesByTrackReference[params.expectedReference] ?? []
    ).find(
      (candidate) =>
        candidate.summary.reference === params.expectedDeviceReference,
    );
    if (!device) {
      throw new UnsupportedByFakeError(
        `parameters for unknown device ${params.expectedDeviceReference}`,
      );
    }
    const page = device.parameters.slice(
      params.offset,
      params.offset + params.limit,
    );
    return {
      device: device.summary,
      parameters: page,
      total: device.parameters.length,
      offset: params.offset,
      limit: params.limit,
    };
  }

  public inspectArrangementTransport(): Promise<Protocol.InspectArrangementTransportResult> {
    return Promise.reject(
      new UnsupportedByFakeError("inspectArrangementTransport"),
    );
  }
  public setArrangementLoop(): Promise<Protocol.SetArrangementLoopResult> {
    return Promise.reject(new UnsupportedByFakeError("setArrangementLoop"));
  }
  public createCuePoint(): Promise<Protocol.CuePointMutationResult> {
    return Promise.reject(new UnsupportedByFakeError("createCuePoint"));
  }
  public deleteCuePoint(): Promise<Protocol.CuePointMutationResult> {
    return Promise.reject(new UnsupportedByFakeError("deleteCuePoint"));
  }
  public createTrack(): Promise<Protocol.TrackMutationResult> {
    return Promise.reject(new UnsupportedByFakeError("createTrack"));
  }
  public deleteTrack(): Promise<Protocol.TrackMutationResult> {
    return Promise.reject(new UnsupportedByFakeError("deleteTrack"));
  }
  public renameTrack(): Promise<Protocol.RenameTrackResult> {
    return Promise.reject(new UnsupportedByFakeError("renameTrack"));
  }
  public setTrackMixer(): Promise<Protocol.SetTrackMixerResult> {
    return Promise.reject(new UnsupportedByFakeError("setTrackMixer"));
  }
  public inspectBrowserRoots(): Promise<Protocol.InspectBrowserRootsResult> {
    return Promise.reject(new UnsupportedByFakeError("inspectBrowserRoots"));
  }
  public inspectBrowserChildren(): Promise<Protocol.InspectBrowserChildrenResult> {
    return Promise.reject(new UnsupportedByFakeError("inspectBrowserChildren"));
  }
  public searchBrowser(): Promise<Protocol.SearchBrowserResult> {
    return Promise.reject(new UnsupportedByFakeError("searchBrowser"));
  }
  public loadBrowserItem(): Promise<Protocol.LoadBrowserItemResult> {
    return Promise.reject(new UnsupportedByFakeError("loadBrowserItem"));
  }
  public inspectRackChains(): Promise<Protocol.InspectRackChainsResult> {
    return Promise.reject(new UnsupportedByFakeError("inspectRackChains"));
  }
  public inspectRackChainDevices(): Promise<Protocol.InspectRackChainDevicesResult> {
    return Promise.reject(
      new UnsupportedByFakeError("inspectRackChainDevices"),
    );
  }
  public inspectDrumRackPads(): Promise<Protocol.InspectDrumRackPadsResult> {
    return Promise.reject(new UnsupportedByFakeError("inspectDrumRackPads"));
  }
  public inspectDrumPadChains(): Promise<Protocol.InspectDrumPadChainsResult> {
    return Promise.reject(new UnsupportedByFakeError("inspectDrumPadChains"));
  }
  public inspectDrumPadChainDevices(): Promise<Protocol.InspectDrumPadChainDevicesResult> {
    return Promise.reject(
      new UnsupportedByFakeError("inspectDrumPadChainDevices"),
    );
  }
  public inspectChainMixer(): Promise<Protocol.InspectChainMixerResult> {
    return Promise.reject(new UnsupportedByFakeError("inspectChainMixer"));
  }
  public findDevicePosition(): Promise<Protocol.FindDevicePositionResult> {
    return Promise.reject(new UnsupportedByFakeError("findDevicePosition"));
  }
  public moveDevice(): Promise<Protocol.MoveDeviceResult> {
    return Promise.reject(new UnsupportedByFakeError("moveDevice"));
  }
  public deleteDevice(): Promise<Protocol.DeleteDeviceResult> {
    return Promise.reject(new UnsupportedByFakeError("deleteDevice"));
  }
  public setChainProperties(): Promise<Protocol.SetChainPropertiesResult> {
    return Promise.reject(new UnsupportedByFakeError("setChainProperties"));
  }
  public setChainMixer(): Promise<Protocol.SetChainMixerResult> {
    return Promise.reject(new UnsupportedByFakeError("setChainMixer"));
  }
  public setDeviceEnabled(): Promise<Protocol.SetDeviceEnabledResult> {
    return Promise.reject(new UnsupportedByFakeError("setDeviceEnabled"));
  }
  public setDeviceParameter(): Promise<Protocol.SetDeviceParameterResult> {
    return Promise.reject(new UnsupportedByFakeError("setDeviceParameter"));
  }
  public createMidiClip(): Promise<Protocol.CreateMidiClipResult> {
    return Promise.reject(new UnsupportedByFakeError("createMidiClip"));
  }
  public inspectMidiNotes(): Promise<Protocol.InspectMidiNotesResult> {
    return Promise.reject(new UnsupportedByFakeError("inspectMidiNotes"));
  }
  public replaceMidiNotes(): Promise<Protocol.ReplaceMidiNotesResult> {
    return Promise.reject(new UnsupportedByFakeError("replaceMidiNotes"));
  }
  public launchSessionClip(): Promise<Protocol.LaunchSessionClipResult> {
    return Promise.reject(new UnsupportedByFakeError("launchSessionClip"));
  }
  public duplicateSessionClip(): Promise<Protocol.DuplicateSessionClipResult> {
    return Promise.reject(new UnsupportedByFakeError("duplicateSessionClip"));
  }
  public deleteSessionClip(): Promise<Protocol.DeleteSessionClipResult> {
    return Promise.reject(new UnsupportedByFakeError("deleteSessionClip"));
  }
  public setSessionClipProperties(): Promise<Protocol.SetSessionClipPropertiesResult> {
    return Promise.reject(
      new UnsupportedByFakeError("setSessionClipProperties"),
    );
  }
  public createArrangementMidiClip(): Promise<Protocol.CreateArrangementMidiClipResult> {
    return Promise.reject(
      new UnsupportedByFakeError("createArrangementMidiClip"),
    );
  }
  public inspectArrangement(): Promise<Protocol.InspectArrangementResult> {
    return Promise.reject(new UnsupportedByFakeError("inspectArrangement"));
  }
  public inspectArrangementMidiNotes(): Promise<Protocol.InspectArrangementMidiNotesResult> {
    return Promise.reject(
      new UnsupportedByFakeError("inspectArrangementMidiNotes"),
    );
  }
  public deleteArrangementClip(): Promise<Protocol.DeleteArrangementClipResult> {
    return Promise.reject(new UnsupportedByFakeError("deleteArrangementClip"));
  }
  public replaceArrangementMidiNotes(): Promise<Protocol.ReplaceArrangementMidiNotesResult> {
    return Promise.reject(
      new UnsupportedByFakeError("replaceArrangementMidiNotes"),
    );
  }
  public duplicateClipToArrangement(): Promise<Protocol.DuplicateClipToArrangementResult> {
    return Promise.reject(
      new UnsupportedByFakeError("duplicateClipToArrangement"),
    );
  }
  public fillArrangementRegion(): Promise<Protocol.FillArrangementRegionResult> {
    return Promise.reject(new UnsupportedByFakeError("fillArrangementRegion"));
  }
  public setArrangementClipProperties(): Promise<Protocol.SetArrangementClipPropertiesResult> {
    return Promise.reject(
      new UnsupportedByFakeError("setArrangementClipProperties"),
    );
  }
}
