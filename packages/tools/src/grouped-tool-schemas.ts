import { lfoRateMaxHz } from "@ableton-agent/shared";
import {
  createArrangementMidiClipParamsSchema,
  createCuePointParamsSchema,
  createMidiClipParamsSchema,
  createTrackParamsSchema,
  deleteArrangementClipParamsSchema,
  deleteCuePointParamsSchema,
  deleteSessionClipParamsSchema,
  deviceTargetSchema,
  deviceTrackTargetSchema,
  duplicateClipToArrangementParamsSchema,
  duplicateSessionClipParamsSchema,
  fillArrangementRegionParamsSchema,
  findDevicePositionParamsSchema,
  inspectArrangementParamsSchema,
  inspectArrangementTransportParamsSchema,
  inspectBrowserChildrenParamsSchema,
  inspectBrowserRootsParamsSchema,
  inspectChainMixerParamsSchema,
  inspectDeviceParametersParamsSchema,
  inspectDevicesParamsSchema,
  inspectDrumPadChainDevicesParamsSchema,
  inspectDrumPadChainsParamsSchema,
  inspectDrumRackPadsParamsSchema,
  inspectRackChainDevicesParamsSchema,
  inspectRackChainsParamsSchema,
  loadBrowserItemParamsSchema,
  mixerRoutingOperationParamsSchema,
  moveDeviceParamsSchema,
  deleteDeviceParamsSchema,
  renameTrackParamsSchema,
  replaceArrangementMidiNotesParamsSchema,
  replaceMidiNotesParamsSchema,
  searchBrowserParamsSchema,
  setArrangementClipPropertiesParamsSchema,
  setArrangementLoopParamsSchema,
  setChainMixerParamsSchema,
  setChainPropertiesParamsSchema,
  setDeviceEnabledParamsSchema,
  setDeviceParameterParamsSchema,
  setPlayingParamsSchema,
  setSessionClipPropertiesParamsSchema,
  setTempoParamsSchema,
  setTrackMixerParamsSchema,
  tracksOperationParamsSchema,
  transportOperationParamsSchema,
  sessionClipTargetSchema,
} from "@ableton-agent/protocol";
import { z } from "zod";

export const sessionConnectionStatusParamsSchema = z
  .object({ action: z.literal("connection-status") })
  .strict();
export const sessionInspectParamsSchema = z
  .object({ action: z.literal("inspect") })
  .strict();
export const abletonSessionParamsSchema = z.discriminatedUnion("action", [
  sessionConnectionStatusParamsSchema,
  sessionInspectParamsSchema,
]);

export const tracksCreateParamsSchema = createTrackParamsSchema.safeExtend({
  action: z.literal("create"),
});
export const tracksRenameParamsSchema = renameTrackParamsSchema.safeExtend({
  action: z.literal("rename"),
});
// Only the decision evaluator supplies Live-thread timing and takeover guards.
export const trackToolOperations = tracksOperationParamsSchema.options.map(
  (operation) =>
    operation.shape.action.value === "stop-clips"
      ? tracksOperationParamsSchema.options[7].omit({ jam: true })
      : operation,
);
export const abletonTracksParamsSchema = z.discriminatedUnion("action", [
  tracksCreateParamsSchema,
  tracksRenameParamsSchema,
  ...trackToolOperations,
]);

export const mixerRoutingSetTrackMixerParamsSchema =
  setTrackMixerParamsSchema.safeExtend({
    action: z.literal("set-track-mixer"),
  });
export const abletonMixerRoutingParamsSchema = z.discriminatedUnion("action", [
  ...mixerRoutingOperationParamsSchema.options,
  mixerRoutingSetTrackMixerParamsSchema,
]);

export const transportSetTempoParamsSchema = setTempoParamsSchema.safeExtend({
  action: z.literal("set-tempo"),
});
export const transportSetPlayingParamsSchema =
  setPlayingParamsSchema.safeExtend({
    action: z.literal("set-playing"),
  });
export const transportInspectArrangementParamsSchema =
  inspectArrangementTransportParamsSchema.safeExtend({
    action: z.literal("inspect-arrangement"),
  });
export const transportSetArrangementLoopParamsSchema =
  setArrangementLoopParamsSchema.safeExtend({
    action: z.literal("set-arrangement-loop"),
  });
export const transportCreateCuePointParamsSchema =
  createCuePointParamsSchema.safeExtend({
    action: z.literal("create-cue-point"),
  });
export const transportDeleteCuePointParamsSchema =
  deleteCuePointParamsSchema.safeExtend({
    action: z.literal("delete-cue-point"),
  });
export const abletonTransportParamsSchema = z.discriminatedUnion("action", [
  ...transportOperationParamsSchema.options,
  transportSetTempoParamsSchema,
  transportSetPlayingParamsSchema,
  transportInspectArrangementParamsSchema,
  transportSetArrangementLoopParamsSchema,
  transportCreateCuePointParamsSchema,
  transportDeleteCuePointParamsSchema,
]);

const sessionClipContainingTrackNameSchema =
  createMidiClipParamsSchema.shape.expectedName.describe(
    "Current name of the containing track, not the clip. Copy the inspected track name; renaming a clip does not change this value.",
  );

export const sessionClipsCreateMidiParamsSchema = createMidiClipParamsSchema
  .safeExtend({
    action: z.literal("create-midi"),
    expectedName: sessionClipContainingTrackNameSchema,
  })
  .describe(
    "Create a MIDI clip in an empty Session View slot. Supply the inspected track's index, expectedReference, expectedName, plus sceneIndex and length.",
  );
export const sessionClipsReplaceNotesParamsSchema =
  replaceMidiNotesParamsSchema.safeExtend({
    action: z.literal("replace-notes"),
    expectedName: sessionClipContainingTrackNameSchema,
    allowPerNoteExpressionLoss:
      replaceMidiNotesParamsSchema.shape.allowPerNoteExpressionLoss.describe(
        "Supply explicitly: false when per-note expression must be preserved; true only when its loss is acceptable.",
      ),
  });
export const sessionClipsLaunchParamsSchema =
  sessionClipTargetSchema.safeExtend({
    action: z.literal("launch"),
    expectedName: sessionClipContainingTrackNameSchema,
  });
export const sessionClipsDuplicateParamsSchema =
  duplicateSessionClipParamsSchema
    .safeExtend({
      action: z.literal("duplicate"),
      expectedName: sessionClipContainingTrackNameSchema,
    })
    .describe(
      "Duplicate an exact Session clip into an empty slot; identify the destination with destinationTrackIndex, expectedDestinationTrackReference, expectedDestinationTrackName, and destinationSceneIndex.",
    );
export const sessionClipsDeleteParamsSchema =
  deleteSessionClipParamsSchema.safeExtend({
    action: z.literal("delete"),
    expectedName: sessionClipContainingTrackNameSchema,
  });
export const sessionClipsSetPropertiesParamsSchema =
  setSessionClipPropertiesParamsSchema.safeExtend({
    action: z.literal("set-properties"),
    expectedName: sessionClipContainingTrackNameSchema,
  });
export const abletonSessionClipsParamsSchema = z.discriminatedUnion("action", [
  sessionClipsCreateMidiParamsSchema,
  sessionClipsReplaceNotesParamsSchema,
  sessionClipsLaunchParamsSchema,
  sessionClipsDuplicateParamsSchema,
  sessionClipsDeleteParamsSchema,
  sessionClipsSetPropertiesParamsSchema,
]);

export const arrangementCreateMidiClipParamsSchema =
  createArrangementMidiClipParamsSchema.safeExtend({
    action: z.literal("create-midi-clip"),
  });
export const arrangementInspectParamsSchema =
  inspectArrangementParamsSchema.safeExtend({
    action: z.literal("inspect"),
  });
export const arrangementDeleteClipParamsSchema =
  deleteArrangementClipParamsSchema.safeExtend({
    action: z.literal("delete-clip"),
  });
export const arrangementReplaceNotesParamsSchema =
  replaceArrangementMidiNotesParamsSchema.safeExtend({
    action: z.literal("replace-notes"),
  });
export const arrangementDuplicateClipParamsSchema =
  duplicateClipToArrangementParamsSchema.safeExtend({
    action: z.literal("duplicate-clip"),
  });
export const arrangementFillRegionParamsSchema =
  fillArrangementRegionParamsSchema.safeExtend({
    action: z.literal("fill-region"),
  });
export const arrangementSetClipPropertiesParamsSchema =
  setArrangementClipPropertiesParamsSchema.safeExtend({
    action: z.literal("set-clip-properties"),
  });
export const abletonArrangementParamsSchema = z.discriminatedUnion("action", [
  arrangementCreateMidiClipParamsSchema,
  arrangementInspectParamsSchema,
  arrangementDeleteClipParamsSchema,
  arrangementReplaceNotesParamsSchema,
  arrangementDuplicateClipParamsSchema,
  arrangementFillRegionParamsSchema,
  arrangementSetClipPropertiesParamsSchema,
]);

export const devicesInspectParamsSchema = inspectDevicesParamsSchema.safeExtend(
  {
    action: z.literal("inspect"),
  },
);
export const devicesInspectParametersParamsSchema =
  inspectDeviceParametersParamsSchema
    .safeExtend({
      action: z
        .literal("inspect-parameters")
        .describe(
          "Inspect one exact device's parameter page after ableton_devices action 'inspect'",
        ),
      index: inspectDeviceParametersParamsSchema.shape.index.describe(
        "Index in the inspected track collection; omit for master",
      ),
      expectedReference:
        inspectDeviceParametersParamsSchema.shape.expectedReference.describe(
          "Top-level track reference copied from the inspected track",
        ),
      expectedName:
        inspectDeviceParametersParamsSchema.shape.expectedName.describe(
          "Top-level track name copied from the inspected track",
        ),
      deviceIndex:
        inspectDeviceParametersParamsSchema.shape.deviceIndex.describe(
          "Top-level device index copied from the ableton_devices inspect result",
        ),
      expectedDeviceReference:
        inspectDeviceParametersParamsSchema.shape.expectedDeviceReference.describe(
          "Top-level device reference copied from the ableton_devices inspect result",
        ),
      expectedDeviceName:
        inspectDeviceParametersParamsSchema.shape.expectedDeviceName.describe(
          "Top-level device name copied from the ableton_devices inspect result",
        ),
    })
    .describe(
      "Supply the inspected track and device identity fields at the top level.",
    );
export const devicesInspectRackChainsParamsSchema =
  inspectRackChainsParamsSchema.safeExtend({
    action: z.literal("inspect-rack-chains"),
  });
export const devicesInspectRackChainDevicesParamsSchema =
  inspectRackChainDevicesParamsSchema.safeExtend({
    action: z.literal("inspect-rack-chain-devices"),
  });
export const devicesInspectDrumRackPadsParamsSchema =
  inspectDrumRackPadsParamsSchema
    .safeExtend({
      action: z.literal("inspect-drum-rack-pads"),
      includeEmpty: z.boolean().default(false),
    })
    .describe(
      "List Drum Rack pad names and MIDI notes for an inspected rack device; occupied pads are returned by default.",
    );
export const devicesInspectDrumPadChainsParamsSchema =
  inspectDrumPadChainsParamsSchema.safeExtend({
    action: z.literal("inspect-drum-pad-chains"),
  });
export const devicesInspectDrumPadChainDevicesParamsSchema =
  inspectDrumPadChainDevicesParamsSchema.safeExtend({
    action: z.literal("inspect-drum-pad-chain-devices"),
  });
export const devicesInspectChainMixerParamsSchema =
  inspectChainMixerParamsSchema.safeExtend({
    action: z.literal("inspect-chain-mixer"),
  });
export const devicesFindPositionParamsSchema =
  findDevicePositionParamsSchema.safeExtend({
    action: z.literal("find-position"),
  });
export const devicesMoveParamsSchema = moveDeviceParamsSchema.safeExtend({
  action: z.literal("move"),
});
export const devicesDeleteParamsSchema = deleteDeviceParamsSchema.safeExtend({
  action: z.literal("delete"),
});
export const devicesSetChainPropertiesParamsSchema =
  setChainPropertiesParamsSchema.safeExtend({
    action: z.literal("set-chain-properties"),
  });
export const devicesSetChainMixerParamsSchema =
  setChainMixerParamsSchema.safeExtend({
    action: z.literal("set-chain-mixer"),
  });
export const devicesSetEnabledParamsSchema =
  setDeviceEnabledParamsSchema.safeExtend({
    action: z.literal("set-enabled"),
  });
export const devicesSetParameterParamsSchema = setDeviceParameterParamsSchema
  .safeExtend({
    action: z
      .literal("set-parameter")
      .describe(
        "Set one exact parameter after ableton_devices action 'inspect-parameters'",
      ),
    parameterIndex:
      setDeviceParameterParamsSchema.shape.parameterIndex.describe(
        "Parameter index copied from the inspect-parameters result",
      ),
    expectedParameterReference:
      setDeviceParameterParamsSchema.shape.expectedParameterReference.describe(
        "Parameter reference copied from the inspect-parameters result",
      ),
    expectedParameterName:
      setDeviceParameterParamsSchema.shape.expectedParameterName.describe(
        "Parameter name copied exactly from the inspect-parameters result, including literal punctuation",
      ),
    normalizedValue:
      setDeviceParameterParamsSchema.shape.normalizedValue.describe(
        "Requested normalized parameter value from 0 through 1",
      ),
  })
  .describe(
    "Requires top-level track and device identity plus the exact inspected parameter identity and normalizedValue.",
  );

export const lfoWaveforms = [
  "sine",
  "up",
  "down",
  "triangle",
  "square",
  "random",
  "bin",
] as const;
export const modulationSettingsSchema = z
  .strictObject({
    waveform: z.enum(lfoWaveforms),
    depth: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("Amplitude in percent; default 100"),
    offset: z
      .number()
      .min(-100)
      .max(100)
      .optional()
      .describe("Vertical offset in percent; default 0"),
    phase: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("Cycle shift in percent; 25 is a quarter cycle"),
    jitter: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("Amount of random variation in percent"),
    smooth: z
      .number()
      .min(0)
      .max(100)
      .optional()
      .describe("Smooth stepped changes, in percent"),
    clock: z.discriminatedUnion("mode", [
      z.strictObject({
        mode: z.literal("free"),
        hz: z.number().min(0).max(lfoRateMaxHz),
      }),
      z.strictObject({
        mode: z.literal("sync"),
        beats: z.number().min(0.0625).max(16),
      }),
    ]),
    low: z.number().min(0).max(1),
    high: z.number().min(0).max(1),
  })
  .refine(({ low, high }) => low < high, {
    message: "Normalized low must be less than high",
    path: ["low"],
  });

const parameterIdentity = setDeviceParameterParamsSchema.shape;
const modulationTargetSchema = z.strictObject({
  deviceIndex: parameterIdentity.deviceIndex,
  expectedDeviceReference: parameterIdentity.expectedDeviceReference,
  expectedDeviceName: parameterIdentity.expectedDeviceName,
  parameterIndex: parameterIdentity.parameterIndex,
  expectedParameterReference: parameterIdentity.expectedParameterReference,
  expectedParameterName: parameterIdentity.expectedParameterName,
});

export const devicesMapModulationParamsSchema = deviceTargetSchema
  .safeExtend({
    action: z.literal("map-modulation"),
    target: modulationTargetSchema.describe(
      "Exact inspected parameter on the Signature LFO's track",
    ),
    settings: modulationSettingsSchema.describe(
      "Normalized range with low < high",
    ),
  })
  .strict();
export const devicesAddLfoParamsSchema = deviceTrackTargetSchema
  .safeExtend({
    action: z
      .literal("add-lfo")
      .describe(
        "Place the installed Signature LFO on the exact destination track (including Master), without mapping yet.",
      ),
  })
  .strict();
export const devicesInspectModulationParamsSchema = deviceTargetSchema
  .safeExtend({
    action: z.literal("inspect-modulation"),
  })
  .strict();
export const devicesUnmapModulationParamsSchema = deviceTargetSchema
  .safeExtend({
    action: z.literal("unmap-modulation"),
  })
  .strict();
export const modulationResultSchema = z.object({
  mapped: z.boolean(),
  target: z
    .object({
      deviceIndex: z.number().int().nonnegative(),
      deviceReference: z.string().uuid(),
      deviceName: z.string(),
      parameterIndex: z.number().int().nonnegative(),
      parameterReference: z.string().uuid(),
      parameterName: z.string(),
    })
    .nullable(),
  settings: modulationSettingsSchema,
});
export type ModulationSettings = z.infer<typeof modulationSettingsSchema>;
export type ModulationResult = z.infer<typeof modulationResultSchema>;
export type ModulationParams = Extract<
  AbletonDevicesParams,
  {
    action: "map-modulation" | "inspect-modulation" | "unmap-modulation";
  }
>;

export const abletonDevicesParamsSchema = z.discriminatedUnion("action", [
  devicesInspectParamsSchema,
  devicesInspectParametersParamsSchema,
  devicesInspectRackChainsParamsSchema,
  devicesInspectRackChainDevicesParamsSchema,
  devicesInspectDrumRackPadsParamsSchema,
  devicesInspectDrumPadChainsParamsSchema,
  devicesInspectDrumPadChainDevicesParamsSchema,
  devicesInspectChainMixerParamsSchema,
  devicesFindPositionParamsSchema,
  devicesMoveParamsSchema,
  devicesDeleteParamsSchema,
  devicesSetChainPropertiesParamsSchema,
  devicesSetChainMixerParamsSchema,
  devicesSetEnabledParamsSchema,
  devicesSetParameterParamsSchema,
  devicesAddLfoParamsSchema,
  devicesMapModulationParamsSchema,
  devicesInspectModulationParamsSchema,
  devicesUnmapModulationParamsSchema,
]);

export const BROWSER_IDENTITY_GUIDANCE =
  "Browser identities are opaque strings: copy URI, name, and path values exactly from the parsed tool result. Do not HTML/XML-escape, URL-encode/decode, normalize, or repair them. For example, query:Sounds#Piano%20&%20Keys:FileId_24345 must retain the literal &, not &amp;, and retain %20. Escape only as required to represent the identical string in JSON. A stale-reference refusal requires fresh inspection, not a guessed rewrite or automatic retry.";

export const browserRootsParamsSchema =
  inspectBrowserRootsParamsSchema.safeExtend({
    action: z.literal("roots"),
  });
export const browserChildrenParamsSchema =
  inspectBrowserChildrenParamsSchema.safeExtend({
    action: z.literal("children"),
  });
export const browserSearchParamsSchema = searchBrowserParamsSchema.safeExtend({
  action: z.literal("search"),
});
export const browserSearchExternalPluginsParamsSchema =
  searchBrowserParamsSchema.omit({ roots: true }).safeExtend({
    action: z.literal("search-external-plugins"),
  });
const browserLoadItemShape = loadBrowserItemParamsSchema.shape;
export const browserLoadItemParamsSchema = loadBrowserItemParamsSchema
  .safeExtend({
    index: browserLoadItemShape.index.describe(
      "Copy the zero-based index within regular or return tracks from ableton_tracks list; omit for master.",
    ),
    expectedReference: browserLoadItemShape.expectedReference.describe(
      "Copy the destination track reference verbatim from the same recent track inspection.",
    ),
    expectedName: browserLoadItemShape.expectedName.describe(
      "Copy the destination track name verbatim from the same recent track inspection.",
    ),
    expectedItemReference: browserLoadItemShape.expectedItemReference.describe(
      "Copy item.reference verbatim from a recent ableton_browser roots, children, or search result.",
    ),
    expectedItemRoot: browserLoadItemShape.expectedItemRoot.describe(
      "Copy item.root verbatim from the selected Browser result.",
    ),
    expectedItemPath: browserLoadItemShape.expectedItemPath.describe(
      "Copy item.path verbatim from the selected Browser result, preserving every segment index and name.",
    ),
    expectedItemName: browserLoadItemShape.expectedItemName.describe(
      "Copy item.name verbatim from the selected Browser result.",
    ),
    expectedItemUri: browserLoadItemShape.expectedItemUri.describe(
      `Copy item.uri verbatim from the selected Browser result; use an empty string only when that result returned an empty URI. ${BROWSER_IDENTITY_GUIDANCE}`,
    ),
    action: z
      .literal("load-item")
      .describe("Load one exact item selected from a prior Browser result."),
  })
  .describe(
    "Load one exact supported Browser item onto a regular track, or an audio effect onto a return or master. Inspect the track and search or traverse the Browser first, then copy its kind and all track and item identity fields verbatim.",
  );
export const abletonBrowserParamsSchema = z.discriminatedUnion("action", [
  browserRootsParamsSchema,
  browserChildrenParamsSchema,
  browserSearchParamsSchema,
  browserSearchExternalPluginsParamsSchema,
  browserLoadItemParamsSchema,
]);

export type AbletonSessionParams = z.infer<typeof abletonSessionParamsSchema>;
export type AbletonTracksParams = z.infer<typeof abletonTracksParamsSchema>;
export type AbletonMixerRoutingParams = z.infer<
  typeof abletonMixerRoutingParamsSchema
>;
export type AbletonTransportParams = z.infer<
  typeof abletonTransportParamsSchema
>;
export type AbletonSessionClipsParams = z.infer<
  typeof abletonSessionClipsParamsSchema
>;
export type AbletonArrangementParams = z.infer<
  typeof abletonArrangementParamsSchema
>;
export type AbletonDevicesParams = z.infer<typeof abletonDevicesParamsSchema>;
export type AbletonBrowserParams = z.infer<typeof abletonBrowserParamsSchema>;
