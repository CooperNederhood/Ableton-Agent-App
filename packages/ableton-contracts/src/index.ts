import type * as Protocol from "@ableton-agent/protocol";
import type { ConnectionStatus } from "@ableton-agent/shared";

export interface AbletonRequestOptions {
  /** Cancels queued work only. Accepted host actions are never retracted. */
  readonly signal?: AbortSignal;
}

export interface AbletonService {
  start(): Promise<void>;
  stop(): Promise<void>;
  getStatus(): Promise<ConnectionStatus>;
  getCapabilities(): Promise<Protocol.CapabilityDocument>;
  getLiveIdentity(): Promise<Protocol.LiveIdentity>;
  ping(): Promise<Protocol.PingResult>;
  inspectSession(): Promise<Protocol.SessionSnapshot>;
  inspectListeningContext?(
    params: Protocol.InspectListeningContextParams,
  ): Promise<Protocol.InspectListeningContextResult>;
  inspectSessionListeningSource?(
    params: Protocol.InspectSessionListeningSourceParams,
    options?: AbletonRequestOptions,
  ): Promise<Protocol.InspectSessionListeningSourceResult>;
  inspectArrangementListeningSource?(
    params: Protocol.InspectArrangementListeningSourceParams,
    options?: AbletonRequestOptions,
  ): Promise<Protocol.InspectArrangementListeningSourceResult>;
  sessionListeningPass?(
    params: Protocol.SessionListeningPassParams,
    options?: AbletonRequestOptions,
  ): Promise<Protocol.SessionListeningPassResult>;
  positionListeningPlayback?(
    params: Protocol.PositionListeningPlaybackParams,
  ): Promise<Protocol.PositionListeningPlaybackResult>;
  startListeningPlayback?(
    params: Protocol.StartListeningPlaybackParams,
  ): Promise<Protocol.StartListeningPlaybackResult>;
  stopListeningPlayback?(
    params: Protocol.StopListeningPlaybackParams,
  ): Promise<Protocol.StopListeningPlaybackResult>;
  inspectCuratedLiveState?(): Promise<Protocol.InspectCuratedLiveStateResult>;
  executeScenesOperation?(
    params: Protocol.ScenesOperationParams,
  ): Promise<Protocol.ScenesOperationResult>;
  executeTracksOperation?(
    params: Protocol.TracksOperationParams,
  ): Promise<Protocol.TracksOperationResult>;
  executeMixerRoutingOperation?(
    params: Protocol.MixerRoutingOperationParams,
  ): Promise<Protocol.MixerRoutingOperationResult>;
  executeTransportOperation?(
    params: Protocol.TransportOperationParams,
  ): Promise<Protocol.TransportOperationResult>;
  executeMidiNotesOperation?(
    params: Protocol.MidiNotesOperationParams,
  ): Promise<Protocol.MidiNotesOperationResult>;
  executeAudioClipsOperation?(
    params: Protocol.AudioClipsOperationParams,
  ): Promise<Protocol.AudioClipsOperationResult>;
  executeRecordingOperation?(
    params: Protocol.RecordingCommandParams,
  ): Promise<Protocol.RecordingOperationResult>;
  executeGrooveOperation?(
    params: Protocol.GrooveOperationParams,
  ): Promise<Protocol.GrooveOperationResult>;
  executeSelectionViewOperation?(
    params: Protocol.SelectionViewOperationParams,
  ): Promise<Protocol.SelectionViewOperationResult>;
  executeLiveHistoryOperation?(
    params: Protocol.LiveHistoryOperationParams,
  ): Promise<Protocol.LiveHistoryOperationResult>;
  executeBrowserAdapterOperation?(
    params: Protocol.BrowserAdapterOperationParams,
  ): Promise<Protocol.BrowserAdapterOperationResult>;
  executeSessionAutomationOperation?(
    params: Protocol.SessionAutomationOperationParams,
  ): Promise<Protocol.SessionAutomationOperationResult>;
  executeArrangementAutomationOperation?(
    params: Protocol.ArrangementAutomationOperationParams,
  ): Promise<Protocol.ArrangementAutomationOperationResult>;
  executeWarpMarkerOperation?(
    params: Protocol.WarpMarkerOperationParams,
  ): Promise<Protocol.WarpMarkerOperationResult>;
  executeSpecializedDeviceOperation?(
    params: Protocol.SpecializedDeviceCommandParams,
  ): Promise<Protocol.SpecializedDeviceOperationResult>;
  executeWorkflowJobOperation?(
    params: Protocol.WorkflowJobCommandParams,
  ): Promise<Protocol.WorkflowJobOperationResult>;
  setTempo(tempo: number): Promise<Protocol.SetTempoResult>;
  setPlaying(isPlaying: boolean): Promise<Protocol.SetPlayingResult>;
  inspectArrangementTransport(
    params: Protocol.InspectArrangementTransportParams,
  ): Promise<Protocol.InspectArrangementTransportResult>;
  setArrangementLoop(
    params: Protocol.SetArrangementLoopParams,
  ): Promise<Protocol.SetArrangementLoopResult>;
  createCuePoint(
    params: Protocol.CreateCuePointParams,
  ): Promise<Protocol.CuePointMutationResult>;
  deleteCuePoint(
    params: Protocol.DeleteCuePointParams,
  ): Promise<Protocol.CuePointMutationResult>;
  createTrack(
    params: Protocol.CreateTrackParams,
  ): Promise<Protocol.TrackMutationResult>;
  deleteTrack(
    params: Protocol.DeleteTrackParams,
  ): Promise<Protocol.TrackMutationResult>;
  renameTrack(
    params: Protocol.RenameTrackParams,
  ): Promise<Protocol.RenameTrackResult>;
  setTrackMixer(
    params: Protocol.SetTrackMixerParams,
  ): Promise<Protocol.SetTrackMixerResult>;
  inspectDevices(
    params: Protocol.InspectDevicesParams,
  ): Promise<Protocol.InspectDevicesResult>;
  inspectBrowserRoots(): Promise<Protocol.InspectBrowserRootsResult>;
  inspectBrowserChildren(
    params: Protocol.InspectBrowserChildrenParams,
  ): Promise<Protocol.InspectBrowserChildrenResult>;
  searchBrowser(
    params: Protocol.SearchBrowserParams,
  ): Promise<Protocol.SearchBrowserResult>;
  loadBrowserItem(
    params: Protocol.LoadBrowserItemParams,
  ): Promise<Protocol.LoadBrowserItemResult>;
  inspectDeviceParameters(
    params: Protocol.InspectDeviceParametersParams,
  ): Promise<Protocol.InspectDeviceParametersResult>;
  inspectRackChains(
    params: Protocol.InspectRackChainsParams,
  ): Promise<Protocol.InspectRackChainsResult>;
  inspectRackChainDevices(
    params: Protocol.InspectRackChainDevicesParams,
  ): Promise<Protocol.InspectRackChainDevicesResult>;
  inspectDrumRackPads(
    params: Protocol.InspectDrumRackPadsParams,
  ): Promise<Protocol.InspectDrumRackPadsResult>;
  inspectDrumPadChains(
    params: Protocol.InspectDrumPadChainsParams,
  ): Promise<Protocol.InspectDrumPadChainsResult>;
  inspectDrumPadChainDevices(
    params: Protocol.InspectDrumPadChainDevicesParams,
  ): Promise<Protocol.InspectDrumPadChainDevicesResult>;
  inspectChainMixer(
    params: Protocol.InspectChainMixerParams,
  ): Promise<Protocol.InspectChainMixerResult>;
  findDevicePosition(
    params: Protocol.FindDevicePositionParams,
  ): Promise<Protocol.FindDevicePositionResult>;
  moveDevice(
    params: Protocol.MoveDeviceParams,
  ): Promise<Protocol.MoveDeviceResult>;
  deleteDevice(
    params: Protocol.DeleteDeviceParams,
  ): Promise<Protocol.DeleteDeviceResult>;
  setChainProperties(
    params: Protocol.SetChainPropertiesParams,
  ): Promise<Protocol.SetChainPropertiesResult>;
  setChainMixer(
    params: Protocol.SetChainMixerParams,
  ): Promise<Protocol.SetChainMixerResult>;
  setDeviceEnabled(
    params: Protocol.SetDeviceEnabledParams,
  ): Promise<Protocol.SetDeviceEnabledResult>;
  setDeviceParameter(
    params: Protocol.SetDeviceParameterParams,
  ): Promise<Protocol.SetDeviceParameterResult>;
  createMidiClip(
    params: Protocol.CreateMidiClipParams,
  ): Promise<Protocol.CreateMidiClipResult>;
  inspectMidiNotes(
    params: Protocol.InspectMidiNotesParams,
  ): Promise<Protocol.InspectMidiNotesResult>;
  replaceMidiNotes(
    params: Protocol.ReplaceMidiNotesParams,
  ): Promise<Protocol.ReplaceMidiNotesResult>;
  launchSessionClip(
    params: Protocol.LaunchSessionClipParams,
  ): Promise<Protocol.LaunchSessionClipResult>;
  duplicateSessionClip(
    params: Protocol.DuplicateSessionClipParams,
  ): Promise<Protocol.DuplicateSessionClipResult>;
  deleteSessionClip(
    params: Protocol.DeleteSessionClipParams,
  ): Promise<Protocol.DeleteSessionClipResult>;
  setSessionClipProperties(
    params: Protocol.SetSessionClipPropertiesParams,
  ): Promise<Protocol.SetSessionClipPropertiesResult>;
  createArrangementMidiClip(
    params: Protocol.CreateArrangementMidiClipParams,
  ): Promise<Protocol.CreateArrangementMidiClipResult>;
  inspectArrangement(
    params: Protocol.InspectArrangementParams,
  ): Promise<Protocol.InspectArrangementResult>;
  inspectArrangementMidiNotes(
    params: Protocol.InspectArrangementMidiNotesParams,
  ): Promise<Protocol.InspectArrangementMidiNotesResult>;
  deleteArrangementClip(
    params: Protocol.DeleteArrangementClipParams,
  ): Promise<Protocol.DeleteArrangementClipResult>;
  replaceArrangementMidiNotes(
    params: Protocol.ReplaceArrangementMidiNotesParams,
  ): Promise<Protocol.ReplaceArrangementMidiNotesResult>;
  duplicateClipToArrangement(
    params: Protocol.DuplicateClipToArrangementParams,
  ): Promise<Protocol.DuplicateClipToArrangementResult>;
  fillArrangementRegion(
    params: Protocol.FillArrangementRegionParams,
  ): Promise<Protocol.FillArrangementRegionResult>;
  setArrangementClipProperties(
    params: Protocol.SetArrangementClipPropertiesParams,
  ): Promise<Protocol.SetArrangementClipPropertiesResult>;
}
