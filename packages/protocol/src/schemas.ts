import { z } from "zod";

import { PROTOCOL_VERSION } from "./constants.js";
import { listeningSummaryContentSchema } from "./listening-summary-contracts.js";

export const MAX_LIVE_EVENT_OCCURRENCE_BYTES = 16_384;
export const LIVE_11_MAX_COLOR_INDEX = 69;
export const liveEventIdSchema = z
  .string()
  .regex(
    /^live-event\.[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
  );
const trackDisplayMetadataSchema = z.object({
  name: z.string().min(1).max(128),
  color: z.string().max(64).optional(),
});
export const parameterValueStateSchema = z.object({
  normalizedValue: z.number().min(0).max(1),
  value: z.number(),
  displayValue: z.string().max(256),
});
export const playingClipStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("stopped") }),
  z.object({ state: z.literal("arrangement") }),
  z.object({
    state: z.literal("session-clip"),
    slotIndex: z.number().int().nonnegative(),
    clipName: z.string().max(128).optional(),
  }),
]);
export const triggeredClipStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("stop") }),
  z.object({
    state: z.literal("session-clip"),
    slotIndex: z.number().int().nonnegative(),
    clipName: z.string().max(128).optional(),
  }),
]);
export const recordingStateSchema = z.object({
  recording: z.boolean(),
  source: z.enum(["track", "session-clip", "arrangement"]),
});
export const monitoringEpisodeKindSchema = z.enum([
  "pattern-established",
  "fill",
  "pattern-changed",
  "uncertain",
  "closed",
]);
export type MonitoringEpisodeKind = z.infer<typeof monitoringEpisodeKindSchema>;
/**
 * One pattern cycle with the same content an explicit listen returns for a
 * stored capture. A monitor stores nothing, so instead of a source and read
 * target it carries the beat span and loop length it summarized.
 */
export const patternListenSchema = listeningSummaryContentSchema.extend({
  startBeat: z.number().finite(),
  endBeat: z.number().finite(),
  periodBars: z.number().int().positive(),
});
export type PatternListen = z.infer<typeof patternListenSchema>;
/** What a Machine Listening monitor last reported for its track. */
export const patternStateSchema = z.object({
  episode: monitoringEpisodeKindSchema,
  bar: z.number().int().nullable(),
  periodBars: z.number().int().positive().optional(),
  patternVersion: z.number().int().positive().optional(),
  reason: z.string().max(256).optional(),
  /** The settled pattern, or on a change the pattern that just ended. */
  listen: patternListenSchema.optional(),
});
export const parameterInitialStateSchema = z.object({
  kind: z.literal("parameter.value_changed"),
  state: parameterValueStateSchema,
});
export const playingClipInitialStateSchema = z.object({
  kind: z.literal("track.playing_clip_changed"),
  state: playingClipStateSchema,
});
export const triggeredClipInitialStateSchema = z.object({
  kind: z.literal("track.triggered_clip_changed"),
  state: triggeredClipStateSchema,
});
export const recordingInitialStateSchema = z.object({
  kind: z.literal("track.recording_state_changed"),
  state: recordingStateSchema,
});
export const patternInitialStateSchema = z.object({
  kind: z.literal("track.pattern_changed"),
  state: patternStateSchema,
});
export const liveEventInitialStateSchema = z.discriminatedUnion("kind", [
  parameterInitialStateSchema,
  playingClipInitialStateSchema,
  triggeredClipInitialStateSchema,
  recordingInitialStateSchema,
  patternInitialStateSchema,
]);
const liveEventOccurrenceBase = {
  occurrenceId: z.string().uuid(),
  eventId: liveEventIdSchema,
  sequence: z.number().int().nonnegative(),
  projectRevision: z.number().int().nonnegative().optional(),
  observedAt: z.string().datetime(),
  target: z.object({
    trackReference: z.string().uuid(),
    track: trackDisplayMetadataSchema,
    deviceReference: z.string().uuid().optional(),
    parameterReference: z.string().uuid().optional(),
  }),
  summary: z.string().min(1).max(2_048),
};
export const liveEventOccurrenceSchema = z
  .discriminatedUnion("kind", [
    z.object({
      ...liveEventOccurrenceBase,
      kind: z.literal("parameter.value_changed"),
      previous: parameterValueStateSchema.optional(),
      current: parameterValueStateSchema,
    }),
    z.object({
      ...liveEventOccurrenceBase,
      kind: z.literal("track.playing_clip_changed"),
      previous: playingClipStateSchema.optional(),
      current: playingClipStateSchema,
    }),
    z.object({
      ...liveEventOccurrenceBase,
      kind: z.literal("track.triggered_clip_changed"),
      previous: triggeredClipStateSchema.optional(),
      current: triggeredClipStateSchema,
    }),
    z.object({
      ...liveEventOccurrenceBase,
      kind: z.literal("track.recording_state_changed"),
      previous: recordingStateSchema.optional(),
      current: recordingStateSchema,
    }),
    z.object({
      ...liveEventOccurrenceBase,
      kind: z.literal("track.pattern_changed"),
      target: liveEventOccurrenceBase.target.extend({
        listenerId: z.string().min(1).max(256),
        deviceReference: z.string().uuid(),
      }),
      previous: patternStateSchema.optional(),
      current: patternStateSchema,
    }),
  ])
  .refine(
    (occurrence) =>
      new TextEncoder().encode(JSON.stringify(occurrence)).byteLength <=
      MAX_LIVE_EVENT_OCCURRENCE_BYTES,
    `Live event occurrences must not exceed ${MAX_LIVE_EVENT_OCCURRENCE_BYTES} bytes`,
  );
export const liveEventInvalidationSchema = z.object({
  eventId: liveEventIdSchema,
  observedAt: z.string().datetime(),
  projectRevision: z.number().int().nonnegative().optional(),
  reason: z.enum([
    "target-deleted",
    "target-replaced",
    "project-changed",
    "subscription-cleared",
    "unknown",
  ]),
  detail: z.string().max(512).optional(),
});

export const requestIdSchema = z.string().uuid();

export const protocolErrorCodeSchema = z.enum([
  "authentication_failed",
  "protocol_version_unsupported",
  "invalid_request",
  "unknown_command",
  "invalid_params",
  "unsupported_capability",
  "not_found",
  "ambiguous_reference",
  "stale_reference",
  "conflict",
  "operation_timeout",
  "queue_full",
  "lom_error",
  "applied_indeterminate",
  "internal_error",
]);

export type ProtocolErrorCode = z.infer<typeof protocolErrorCodeSchema>;

export const protocolErrorSchema = z.object({
  code: protocolErrorCodeSchema,
  message: z.string().min(1),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).default({}),
});

const envelopeBaseSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION),
});

export const requestEnvelopeSchema = envelopeBaseSchema.extend({
  kind: z.literal("request"),
  requestId: requestIdSchema,
  command: z.string().min(1),
  params: z.record(z.string(), z.unknown()),
  projectRevision: z.number().int().nonnegative().optional(),
});

export const successResponseEnvelopeSchema = envelopeBaseSchema.extend({
  kind: z.literal("response"),
  requestId: requestIdSchema,
  ok: z.literal(true),
  result: z.unknown(),
  projectRevision: z.number().int().nonnegative().optional(),
  warnings: z.array(z.string()).default([]),
});

export const failureResponseEnvelopeSchema = envelopeBaseSchema.extend({
  kind: z.literal("response"),
  requestId: requestIdSchema,
  ok: z.literal(false),
  error: protocolErrorSchema,
});

export const eventEnvelopeSchema = envelopeBaseSchema.extend({
  kind: z.literal("event"),
  event: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  payload: z.unknown(),
  projectRevision: z.number().int().nonnegative().optional(),
});

export const PLAYBACK_CLOCK_EVENT = "transport.playback_clock";
export const playbackClockSampleSchema = z.object({
  liveSetId: z.string().min(1),
  runId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  playing: z.boolean(),
  elapsedBars: z.number().finite().nonnegative(),
});
export type PlaybackClockSample = z.infer<typeof playbackClockSampleSchema>;
export const playbackClockEnvelopeSchema = eventEnvelopeSchema.extend({
  event: z.literal(PLAYBACK_CLOCK_EVENT),
  payload: playbackClockSampleSchema.extend({
    songTime: z.number().finite(),
    numerator: z.number().int().positive(),
    denominator: z.number().int().positive(),
    discontinuity: z.boolean(),
  }),
});

export const liveEventOccurredEnvelopeSchema = eventEnvelopeSchema.extend({
  event: z.literal("live_event.occurred"),
  payload: liveEventOccurrenceSchema,
});

export const liveEventInvalidatedEnvelopeSchema = eventEnvelopeSchema.extend({
  event: z.literal("live_event.invalidated"),
  payload: liveEventInvalidationSchema,
});

export const liveEventEnvelopeSchema = z.discriminatedUnion("event", [
  liveEventOccurredEnvelopeSchema,
  liveEventInvalidatedEnvelopeSchema,
]);

export const curatedLiveStateTopicSchema = z.enum([
  "transport",
  "tempo-signature",
  "selection",
  "track-topology",
  "scene-topology",
  "clip-topology",
  "device-topology",
  "routing",
  "meters",
]);
const curatedReferenceListSchema = z.array(z.string().uuid()).max(256);
const curatedMeterSchema = z
  .object({
    trackReference: z.string().uuid(),
    left: z.number().finite().min(0).max(1),
    right: z.number().finite().min(0).max(1),
  })
  .strict();
export const curatedLiveStateEntrySchema = z.discriminatedUnion("topic", [
  z
    .object({
      topic: z.literal("transport"),
      state: z
        .object({
          isPlaying: z.boolean(),
          arrangementRecord: z.boolean(),
          sessionRecord: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      topic: z.literal("tempo-signature"),
      state: z
        .object({
          tempo: z.number().finite().min(20).max(999),
          numerator: z.number().int().min(1).max(99),
          denominator: z.number().int().min(1).max(16),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      topic: z.literal("selection"),
      state: z
        .object({
          trackReference: z.string().uuid().nullable(),
          sceneReference: z.string().uuid().nullable(),
          clipReference: z.string().uuid().nullable(),
          deviceReference: z.string().uuid().nullable(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      topic: z.literal("track-topology"),
      state: z.object({ references: curatedReferenceListSchema }).strict(),
    })
    .strict(),
  z
    .object({
      topic: z.literal("scene-topology"),
      state: z.object({ references: curatedReferenceListSchema }).strict(),
    })
    .strict(),
  z
    .object({
      topic: z.literal("clip-topology"),
      state: z
        .object({
          trackReferences: curatedReferenceListSchema,
          clipCount: z.number().int().nonnegative(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      topic: z.literal("device-topology"),
      state: z
        .object({
          trackReferences: curatedReferenceListSchema,
          deviceCount: z.number().int().nonnegative(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      topic: z.literal("routing"),
      state: z.object({ trackReferences: curatedReferenceListSchema }).strict(),
    })
    .strict(),
  z
    .object({
      topic: z.literal("meters"),
      state: z
        .object({ samples: z.array(curatedMeterSchema).max(256) })
        .strict(),
    })
    .strict(),
]);
export const inspectCuratedLiveStateParamsSchema = z.object({}).strict();
export const inspectCuratedLiveStateResultSchema = z
  .object({ states: z.array(curatedLiveStateEntrySchema).max(9) })
  .strict();
export const curatedLiveStateChangedEnvelopeSchema = eventEnvelopeSchema.extend(
  {
    event: z.literal("live_state.changed"),
    payload: z
      .object({
        phase: z.enum(["initial", "update", "rebound"]),
        observedAt: z.string().datetime(),
        projectRevision: z.number().int().nonnegative(),
        entry: curatedLiveStateEntrySchema,
      })
      .strict(),
  },
);

export const messageEnvelopeSchema = z.union([
  requestEnvelopeSchema,
  successResponseEnvelopeSchema,
  failureResponseEnvelopeSchema,
  eventEnvelopeSchema,
]);

export type RequestEnvelope = z.infer<typeof requestEnvelopeSchema>;
export type ResponseEnvelope =
  | z.infer<typeof successResponseEnvelopeSchema>
  | z.infer<typeof failureResponseEnvelopeSchema>;
export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;
export type LiveSetSaveObservedPayload = z.infer<
  typeof liveSetSaveObservedPayloadSchema
>;
export type LiveSetSaveObservedEnvelope = z.infer<
  typeof liveSetSaveObservedEnvelopeSchema
>;
export type LiveEventOccurredEnvelope = z.infer<
  typeof liveEventOccurredEnvelopeSchema
>;
export type LiveEventInvalidatedEnvelope = z.infer<
  typeof liveEventInvalidatedEnvelopeSchema
>;
export type LiveEventEnvelope = z.infer<typeof liveEventEnvelopeSchema>;
export type CuratedLiveStateEntry = z.infer<typeof curatedLiveStateEntrySchema>;
export type CuratedLiveStateChangedEnvelope = z.infer<
  typeof curatedLiveStateChangedEnvelopeSchema
>;
export type InspectCuratedLiveStateResult = z.infer<
  typeof inspectCuratedLiveStateResultSchema
>;
export type LiveEventOccurrencePayload = LiveEventOccurredEnvelope["payload"];
export type LiveEventInvalidationPayload =
  LiveEventInvalidatedEnvelope["payload"];
export type MessageEnvelope = z.infer<typeof messageEnvelopeSchema>;

export function selectProtocolVersion(
  supportedVersions: readonly number[],
  availableVersions: readonly number[] = [PROTOCOL_VERSION],
): number | undefined {
  const available = new Set(availableVersions);
  return [...new Set(supportedVersions)]
    .filter((version) => Number.isInteger(version) && available.has(version))
    .sort((left, right) => right - left)[0];
}

export const helloParamsSchema = z.object({
  authenticationToken: z.string().min(32),
  supportedProtocolVersions: z.array(z.number().int().positive()).min(1),
  appVersion: z.string().min(1),
  eventSubscriptions: z.array(z.string()).default([]),
});

export const capabilityEvidenceSchema = z.enum([
  "public",
  "release_note_provisional",
  "private_tested",
  "private_detected_untested",
  "unavailable",
]);

export const capabilityDetailSchema = z
  .object({
    supported: z.boolean(),
    evidence: capabilityEvidenceSchema,
    minimumLiveVersion: z.string().min(1).max(32).optional(),
    testedLiveVersions: z.array(z.string().min(1).max(32)).max(16),
    limitations: z.array(z.string().min(1).max(256)).max(16),
  })
  .strict();

export const capabilityDocumentSchema = z
  .object({
    selectedProtocolVersion: z.literal(PROTOCOL_VERSION),
    liveVersion: z.string().min(1),
    remoteScriptVersion: z.string().min(1),
    liveSetId: z.string().min(1),
    liveSetName: z.string().min(1),
    saved: z.boolean(),
    liveProjectId: z.string().min(1).optional(),
    liveProjectName: z.string().min(1).max(128).optional(),
    diagnostics: z
      .array(
        z
          .object({
            code: z.enum(["live_project_not_found"]),
            message: z.string().min(1).max(256),
          })
          .strict(),
      )
      .max(4)
      .default([]),
    capabilities: z.record(z.string(), z.boolean()),
    capabilityDetails: z.record(z.string(), capabilityDetailSchema).optional(),
    limits: z.object({
      maxFrameBytes: z.number().int().positive(),
      maxBatchItems: z.number().int().positive(),
    }),
  })
  .strict();

export const liveIdentitySchema = z
  .object({
    liveSetId: z.string().min(1),
    liveSetName: z.string().min(1),
    saved: z.boolean(),
    liveProjectId: z.string().min(1).optional(),
    liveProjectName: z.string().min(1).max(128).optional(),
    diagnostics: z
      .array(
        z
          .object({
            code: z.enum(["live_project_not_found"]),
            message: z.string().min(1).max(256),
          })
          .strict(),
      )
      .max(4)
      .default([]),
  })
  .strict();

export const liveSetSaveObservedPayloadSchema = z
  .object({
    ...liveIdentitySchema.shape,
    observedAt: z.string().datetime(),
    fileModifiedTimeNs: z
      .string()
      .max(32)
      .regex(/^(0|[1-9][0-9]*)$/u),
    fileSizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    firstSave: z.boolean().default(false),
  })
  .strict();

export const liveSetSaveObservedEnvelopeSchema = eventEnvelopeSchema.extend({
  event: z.literal("live_set.save_observed"),
  payload: liveSetSaveObservedPayloadSchema,
});

export const pingResultSchema = z.object({
  pong: z.literal(true),
});

export const eventTrackIdentitySchema = z
  .object({
    index: z.number().int().nonnegative(),
    expectedReference: z.string().uuid(),
    expectedName: z.string().min(1),
  })
  .strict();

export const eventParameterIdentitySchema = eventTrackIdentitySchema
  .extend({
    deviceIndex: z.number().int().nonnegative(),
    expectedDeviceReference: z.string().uuid(),
    expectedDeviceName: z.string().min(1),
    parameterIndex: z.number().int().nonnegative(),
    expectedParameterReference: z.string().uuid(),
    expectedParameterName: z.string().min(1),
  })
  .strict();

export const inspectEventSelectionParamsSchema = z.object({}).strict();
export const inspectEventSelectionResultSchema = z
  .object({
    track: eventTrackIdentitySchema.nullable(),
    parameter: eventParameterIdentitySchema.nullable(),
  })
  .strict();

const eventObservationPolicySchema = z
  .object({
    minimumNormalizedDelta: z.number().finite().min(0).max(1).optional(),
    throttleMs: z.number().int().nonnegative().max(60_000).optional(),
  })
  .strict();

const subscribeEventBase = {
  eventId: liveEventIdSchema,
  liveSetId: z.string().min(1),
};

export const subscribeEventParamsSchema = z.discriminatedUnion("kind", [
  eventParameterIdentitySchema.extend({
    ...subscribeEventBase,
    kind: z.literal("parameter.value_changed"),
    observationPolicy: eventObservationPolicySchema.optional(),
  }),
  eventTrackIdentitySchema.extend({
    ...subscribeEventBase,
    kind: z.literal("track.playing_clip_changed"),
  }),
  eventTrackIdentitySchema.extend({
    ...subscribeEventBase,
    kind: z.literal("track.triggered_clip_changed"),
  }),
  eventTrackIdentitySchema.extend({
    ...subscribeEventBase,
    kind: z.literal("track.recording_state_changed"),
  }),
]);

const resolvedTrackEventTargetSchema = z
  .object({
    trackReference: z.string().uuid(),
    track: z
      .object({
        name: z.string().min(1).max(128),
        color: z.string().max(64).optional(),
      })
      .strict(),
  })
  .strict();

const resolvedParameterEventTargetSchema =
  resolvedTrackEventTargetSchema.extend({
    deviceReference: z.string().uuid(),
    parameterReference: z.string().uuid(),
  });

const resolvedTrackEventResolutionSchema =
  resolvedTrackEventTargetSchema.extend({
    status: z.literal("resolved"),
    liveSetId: z.string().min(1),
  });

const resolvedParameterEventResolutionSchema =
  resolvedParameterEventTargetSchema.extend({
    status: z.literal("resolved"),
    liveSetId: z.string().min(1),
  });

const eventSubscriptionDescriptorBase = {
  eventId: liveEventIdSchema,
};

export const eventSubscriptionDescriptorSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...eventSubscriptionDescriptorBase,
      kind: z.literal("parameter.value_changed"),
      target: resolvedParameterEventTargetSchema,
      resolution: resolvedParameterEventResolutionSchema,
      state: parameterValueStateSchema,
    })
    .strict(),
  z
    .object({
      ...eventSubscriptionDescriptorBase,
      kind: z.literal("track.playing_clip_changed"),
      target: resolvedTrackEventTargetSchema,
      resolution: resolvedTrackEventResolutionSchema,
      state: playingClipStateSchema,
    })
    .strict(),
  z
    .object({
      ...eventSubscriptionDescriptorBase,
      kind: z.literal("track.triggered_clip_changed"),
      target: resolvedTrackEventTargetSchema,
      resolution: resolvedTrackEventResolutionSchema,
      state: triggeredClipStateSchema,
    })
    .strict(),
  z
    .object({
      ...eventSubscriptionDescriptorBase,
      kind: z.literal("track.recording_state_changed"),
      target: resolvedTrackEventTargetSchema,
      resolution: resolvedTrackEventResolutionSchema,
      state: recordingStateSchema,
    })
    .strict(),
]);

export const subscribeEventResultSchema = z.discriminatedUnion("kind", [
  z
    .object({
      ...eventSubscriptionDescriptorBase,
      kind: z.literal("parameter.value_changed"),
      target: resolvedParameterEventTargetSchema,
      resolution: resolvedParameterEventResolutionSchema,
      state: parameterValueStateSchema,
      initialState: liveEventInitialStateSchema.options[0],
    })
    .strict(),
  z
    .object({
      ...eventSubscriptionDescriptorBase,
      kind: z.literal("track.playing_clip_changed"),
      target: resolvedTrackEventTargetSchema,
      resolution: resolvedTrackEventResolutionSchema,
      state: playingClipStateSchema,
      initialState: liveEventInitialStateSchema.options[1],
    })
    .strict(),
  z
    .object({
      ...eventSubscriptionDescriptorBase,
      kind: z.literal("track.triggered_clip_changed"),
      target: resolvedTrackEventTargetSchema,
      resolution: resolvedTrackEventResolutionSchema,
      state: triggeredClipStateSchema,
      initialState: liveEventInitialStateSchema.options[2],
    })
    .strict(),
  z
    .object({
      ...eventSubscriptionDescriptorBase,
      kind: z.literal("track.recording_state_changed"),
      target: resolvedTrackEventTargetSchema,
      resolution: resolvedTrackEventResolutionSchema,
      state: recordingStateSchema,
      initialState: liveEventInitialStateSchema.options[3],
    })
    .strict(),
]);

export const unsubscribeEventParamsSchema = z
  .object({ eventId: liveEventIdSchema })
  .strict();
export const unsubscribeEventResultSchema = z
  .object({
    eventId: liveEventIdSchema,
    unsubscribed: z.literal(true),
  })
  .strict();

export const listEventSubscriptionsParamsSchema = z.object({}).strict();
export const listEventSubscriptionsResultSchema = z
  .object({
    subscriptions: z.array(eventSubscriptionDescriptorSchema),
  })
  .strict();

export const clearEventSubscriptionsParamsSchema = z.object({}).strict();
export const clearEventSubscriptionsResultSchema = z
  .object({
    clearedEventIds: z.array(liveEventIdSchema),
  })
  .strict();

export const trackKindSchema = z.enum(["midi", "audio"]);

export const sessionTrackDeviceSummarySchema = z.object({
  index: z.number().int().nonnegative(),
  reference: z.string().uuid(),
  name: z.string(),
  className: z.string(),
  classDisplayName: z.string(),
  enabled: z.boolean().nullable(),
  parameterCount: z.number().int().nonnegative(),
});

export const trackSummarySchema = z.object({
  index: z.number().int().nonnegative(),
  reference: z.string().uuid(),
  name: z.string(),
  kind: trackKindSchema,
  color: z.number().int().nullable(),
  isMuted: z.boolean(),
  isSoloed: z.boolean(),
  isArmed: z.boolean(),
  volume: z.number().min(0).max(1),
  pan: z.number().min(-1).max(1),
  devices: z.array(sessionTrackDeviceSummarySchema).max(32).optional(),
  devicesTruncated: z.boolean().optional(),
  emptySceneIndices: z.array(z.number().int().nonnegative()).optional(),
});

export const sessionViewClipSummarySchema = z.object({
  reference: z.string().uuid(),
  trackReference: z.string().uuid(),
  trackIndex: z.number().int().nonnegative(),
  sceneIndex: z.number().int().nonnegative(),
  name: z.string(),
  kind: trackKindSchema,
  length: z.number().positive(),
  noteCount: z.number().int().nonnegative().nullable(),
  muted: z.boolean().nullable().optional(),
  looping: z.boolean().nullable().optional(),
  loopStart: z.number().finite().nullable().optional(),
  loopEnd: z.number().finite().nullable().optional(),
  positionUnit: z.enum(["beats", "seconds"]).nullable().optional(),
  isPlaying: z.boolean().optional(),
  isTriggered: z.boolean().optional(),
});

export const sessionSnapshotSchema = z.object({
  tempo: z.number().positive(),
  timeSignature: z.object({
    numerator: z.number().int().positive(),
    denominator: z.number().int().positive(),
  }),
  isPlaying: z.boolean(),
  trackCount: z.number().int().nonnegative(),
  tracks: z.array(trackSummarySchema),
  clips: z.array(sessionViewClipSummarySchema).optional(),
  clipsTruncated: z.boolean().optional(),
});

export const setTempoParamsSchema = z.object({
  tempo: z.number().min(20).max(999),
});

export const setTempoResultSchema = z.object({
  beforeTempo: z.number().positive(),
  afterTempo: z.number().positive(),
  verified: z.boolean(),
});

export const setPlayingParamsSchema = z.object({
  isPlaying: z.boolean(),
});

export const setPlayingResultSchema = z.object({
  beforeIsPlaying: z.boolean(),
  afterIsPlaying: z.boolean(),
  verified: z.boolean(),
});

export const arrangementLoopStateSchema = z.object({
  enabled: z.boolean(),
  start: z.number().finite().nonnegative(),
  length: z.number().finite().positive(),
});

export const cuePointSummarySchema = z.object({
  reference: z.string().uuid(),
  name: z.string(),
  time: z.number().finite().nonnegative(),
});

export const inspectArrangementTransportParamsSchema = z
  .object({
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(512).default(100),
  })
  .strict();

export const inspectArrangementTransportResultSchema = z.object({
  loop: arrangementLoopStateSchema,
  cuePoints: z.array(cuePointSummarySchema),
  totalCuePoints: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});

export const setArrangementLoopParamsSchema = z
  .object({
    enabled: z.boolean().optional(),
    start: z.number().finite().nonnegative().max(1576800).optional(),
    length: z.number().finite().positive().max(1576800).optional(),
  })
  .strict()
  .refine(
    (params) =>
      params.enabled !== undefined ||
      params.start !== undefined ||
      params.length !== undefined,
    { message: "At least one Arrangement loop property is required" },
  )
  .refine(
    (params) =>
      params.start === undefined ||
      params.length === undefined ||
      params.start + params.length <= 1576800,
    { message: "Arrangement loop end exceeds Live's maximum time" },
  );

export const setArrangementLoopResultSchema = z.object({
  before: arrangementLoopStateSchema,
  after: arrangementLoopStateSchema,
  verified: z.literal(true),
});

export const createCuePointParamsSchema = z
  .object({
    time: z.number().finite().nonnegative().max(1576800),
    name: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const cuePointMutationResultSchema = z.object({
  cuePoint: cuePointSummarySchema,
  beforeCuePointCount: z.number().int().nonnegative(),
  afterCuePointCount: z.number().int().nonnegative(),
  verified: z.literal(true),
});

export const deleteCuePointParamsSchema = z
  .object({
    expectedReference: z.string().uuid(),
    expectedName: z.string(),
    expectedTime: z.number().finite().nonnegative().max(1576800),
  })
  .strict();

export const createTrackParamsSchema = z.object({
  kind: trackKindSchema,
  name: z.string().trim().min(1).max(128).optional(),
});

export const deleteTrackParamsSchema = z.object({
  index: z.number().int().nonnegative(),
  expectedReference: z.string().uuid(),
  expectedName: z.string().min(1),
  expectedKind: trackKindSchema,
});

export const trackMutationResultSchema = z.object({
  beforeTrackCount: z.number().int().nonnegative(),
  afterTrackCount: z.number().int().nonnegative(),
  track: z.object({
    index: z.number().int().nonnegative(),
    reference: z.string().uuid(),
    name: z.string(),
    kind: trackKindSchema,
  }),
  verified: z.boolean(),
});

export const trackTargetSchema = z.object({
  index: z.number().int().nonnegative(),
  expectedReference: z.string().uuid(),
  expectedName: z.string().min(1),
});

export const renameTrackParamsSchema = trackTargetSchema.extend({
  name: z.string().trim().min(1).max(128),
});

export const renameTrackResultSchema = z.object({
  reference: z.string().uuid(),
  index: z.number().int().nonnegative(),
  beforeName: z.string(),
  afterName: z.string(),
  verified: z.literal(true),
});

export const trackMixerStateSchema = z.object({
  isMuted: z.boolean(),
  isSoloed: z.boolean(),
  isArmed: z.boolean(),
  volume: z.number().min(0).max(1),
  pan: z.number().min(-1).max(1),
});

export const setTrackMixerParamsSchema = trackTargetSchema
  .extend({
    isMuted: z.boolean().optional(),
    isSoloed: z.boolean().optional(),
    isArmed: z.boolean().optional(),
    volume: z.number().min(0).max(1).optional(),
    pan: z.number().min(-1).max(1).optional(),
  })
  .refine(
    (params) =>
      params.isMuted !== undefined ||
      params.isSoloed !== undefined ||
      params.isArmed !== undefined ||
      params.volume !== undefined ||
      params.pan !== undefined,
    { message: "At least one mixer property is required" },
  );

export const setTrackMixerResultSchema = z.object({
  reference: z.string().uuid(),
  index: z.number().int().nonnegative(),
  before: trackMixerStateSchema,
  after: trackMixerStateSchema,
  verified: z.literal(true),
});

const deviceTrackKindSchema = z.enum(["regular", "return", "master"]);
export const deviceTrackTargetSchema = trackTargetSchema
  .extend({
    kind: deviceTrackKindSchema
      .optional()
      .describe(
        "Track collection (regular if omitted). Copy kind from ableton_tracks list.",
      ),
    index: trackTargetSchema.shape.index
      .optional()
      .describe("Index within regular or return tracks; omit for master."),
  })
  .refine(
    (target) =>
      target.kind === "master"
        ? target.index === undefined
        : target.index !== undefined,
    {
      message:
        "Supply an index within regular or return tracks, and no index for master",
      path: ["index"],
    },
  );

export const deviceTargetSchema = deviceTrackTargetSchema.safeExtend({
  deviceIndex: z.number().int().nonnegative(),
  expectedDeviceReference: z.string().uuid(),
  expectedDeviceName: z.string(),
});

export const deviceSummarySchema = z.object({
  reference: z.string().uuid(),
  trackReference: z.string().uuid(),
  trackIndex: z.number().int().nonnegative().nullable(),
  trackKind: deviceTrackKindSchema.optional(),
  index: z.number().int().nonnegative(),
  name: z.string(),
  className: z.string(),
  classDisplayName: z.string(),
  enabled: z.boolean().nullable(),
  parameterCount: z.number().int().nonnegative(),
  canHaveChains: z.boolean().default(false),
  canHaveDrumPads: z.boolean().default(false),
});

export const inspectDevicesParamsSchema = deviceTrackTargetSchema.safeExtend({
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(128).default(32),
  includeInstrumentTree: z.boolean().optional(),
});

export const inspectDevicesResultSchema = z.object({
  devices: z.array(deviceSummarySchema).max(128),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(128),
  instrumentTree: z.lazy(() => instrumentDeviceTreeSchema).optional(),
});

export const deviceParameterSummarySchema = z.object({
  reference: z.string().uuid(),
  deviceReference: z.string().uuid(),
  index: z.number().int().nonnegative(),
  name: z.string(),
  value: z.number().finite(),
  displayValue: z.string().max(256).optional(),
  normalizedValue: z.number().min(0).max(1),
  min: z.number().finite(),
  max: z.number().finite(),
  isQuantized: z.boolean(),
  isEnabled: z.boolean(),
  valueItemCount: z.number().int().nonnegative(),
});

export const instrumentDeviceTreeSchema = z
  .array(
    z.strictObject({
      path: z
        .string()
        .max(128)
        .regex(/^\d+(?:\/[cr]\d+\/\d+){0,4}$/),
      device: deviceSummarySchema.extend({
        name: z.string().max(512),
        className: z.string().max(512),
        classDisplayName: z.string().max(512),
        parameterCount: z.number().int().min(0).max(256),
      }),
      parameters: z
        .array(
          deviceParameterSummarySchema.extend({
            name: z.string().max(512),
          }),
        )
        .max(256),
      chains: z
        .array(
          z.strictObject({
            path: z
              .string()
              .max(128)
              .regex(/^\d+(?:\/[cr]\d+\/\d+){0,4}\/[cr]\d+$/),
            name: z.string().max(512),
            deviceCount: z.number().int().min(0).max(64),
          }),
        )
        .max(64),
      pads: z
        .array(
          z.strictObject({
            note: z.number().int().min(0).max(127),
            name: z.string().max(512),
            mute: z.boolean(),
            solo: z.boolean(),
            chainPaths: z.array(z.string().max(128)).max(64),
          }),
        )
        .max(128),
    }),
  )
  .min(1)
  .max(64)
  .refine((nodes) => {
    const paths = new Set(nodes.map((node) => node.path));
    const references = new Set(nodes.map((node) => node.device.reference));
    if (
      paths.size !== nodes.length ||
      references.size !== nodes.length ||
      nodes.reduce((count, node) => count + node.parameters.length, 0) > 4096
    )
      return false;
    const chains = nodes.flatMap((node) => node.chains);
    if (new Set(chains.map((chain) => chain.path)).size !== chains.length)
      return false;
    return nodes.every(
      (node) =>
        node.parameters.length === node.device.parameterCount &&
        new Set(node.parameters.map((parameter) => parameter.reference))
          .size === node.parameters.length &&
        node.parameters.every(
          (parameter, index) =>
            parameter.index === index &&
            parameter.deviceReference === node.device.reference,
        ) &&
        Number(node.path.split("/").at(-1)) === node.device.index &&
        (node.device.canHaveChains || node.chains.length === 0) &&
        (node.device.canHaveDrumPads || node.pads.length === 0) &&
        new Set(node.pads.map((pad) => pad.note)).size === node.pads.length &&
        node.pads.every((pad) =>
          pad.chainPaths.every((path) =>
            node.chains.some((chain) => chain.path === path),
          ),
        ) &&
        (!node.path.includes("/") ||
          chains.some(
            (chain) =>
              node.path.startsWith(`${chain.path}/`) &&
              node.path.slice(chain.path.length + 1).match(/^\d+$/),
          )) &&
        node.chains.every((chain) => {
          if (
            !chain.path.startsWith(`${node.path}/`) ||
            !/^[cr]\d+$/.test(chain.path.slice(node.path.length + 1))
          )
            return false;
          const children = nodes.filter(
            (child) =>
              child.path.startsWith(`${chain.path}/`) &&
              /^\d+$/.test(child.path.slice(chain.path.length + 1)),
          );
          return (
            children.length === chain.deviceCount &&
            children.every((child, index) => child.device.index === index)
          );
        }),
    );
  }, "Instrument tree requires complete bounded owned inventories and parameters");

export const inspectDeviceParametersParamsSchema =
  deviceTargetSchema.safeExtend({
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(256).default(64),
  });

export const inspectDeviceParametersResultSchema = z.object({
  device: deviceSummarySchema,
  parameters: z.array(deviceParameterSummarySchema).max(256),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(256),
});

export const rackChainSummarySchema = z.object({
  reference: z.string().uuid(),
  rackDeviceReference: z.string().uuid(),
  index: z.number().int().nonnegative(),
  name: z.string(),
  color: z.number().int().nullable(),
  deviceCount: z.number().int().nonnegative(),
});

export const inspectRackChainsParamsSchema = deviceTargetSchema.safeExtend({
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(64).default(16),
});

export const inspectRackChainsResultSchema = z.object({
  rack: deviceSummarySchema,
  chains: z.array(rackChainSummarySchema).max(64),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(64),
});

export const rackChainTargetSchema = deviceTargetSchema.safeExtend({
  chainIndex: z.number().int().nonnegative(),
  expectedChainReference: z.string().uuid(),
  expectedChainName: z.string(),
});

export const chainDeviceSummarySchema = z.object({
  reference: z.string().uuid(),
  chainReference: z.string().uuid(),
  index: z.number().int().nonnegative(),
  name: z.string(),
  className: z.string(),
  classDisplayName: z.string(),
  enabled: z.boolean().nullable(),
  parameterCount: z.number().int().nonnegative(),
  canHaveChains: z.boolean(),
  canHaveDrumPads: z.boolean(),
});

export const inspectRackChainDevicesParamsSchema =
  rackChainTargetSchema.safeExtend({
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(128).default(32),
  });

export const inspectRackChainDevicesResultSchema = z.object({
  rack: deviceSummarySchema,
  chain: rackChainSummarySchema,
  devices: z.array(chainDeviceSummarySchema).max(128),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(128),
});

export const drumPadSummarySchema = z.object({
  reference: z.string().uuid(),
  rackDeviceReference: z.string().uuid(),
  index: z.number().int().nonnegative(),
  note: z.number().int().min(0).max(127),
  name: z.string(),
  mute: z.boolean(),
  solo: z.boolean(),
  chainCount: z.number().int().nonnegative(),
});

export const inspectDrumRackPadsParamsSchema = deviceTargetSchema.safeExtend({
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(128).default(32),
});

export const inspectDrumRackPadsResultSchema = z.object({
  rack: deviceSummarySchema,
  pads: z.array(drumPadSummarySchema).max(128),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(128),
});

export const drumPadTargetSchema = deviceTargetSchema.safeExtend({
  padIndex: z.number().int().nonnegative(),
  expectedPadReference: z.string().uuid(),
  expectedPadNote: z.number().int().min(0).max(127),
  expectedPadName: z.string(),
});

export const drumPadChainSummarySchema = rackChainSummarySchema.extend({
  drumPadReference: z.string().uuid(),
  drumPadIndex: z.number().int().nonnegative(),
});

export const inspectDrumPadChainsParamsSchema = drumPadTargetSchema.safeExtend({
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(64).default(8),
});

export const inspectDrumPadChainsResultSchema = z.object({
  rack: deviceSummarySchema,
  pad: drumPadSummarySchema,
  chains: z.array(drumPadChainSummarySchema).max(64),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(64),
});

export const drumPadChainTargetSchema = drumPadTargetSchema.safeExtend({
  chainIndex: z.number().int().nonnegative(),
  expectedChainReference: z.string().uuid(),
  expectedChainName: z.string(),
});

export const inspectDrumPadChainDevicesParamsSchema =
  drumPadChainTargetSchema.safeExtend({
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().min(1).max(128).default(32),
  });

export const inspectDrumPadChainDevicesResultSchema = z.object({
  rack: deviceSummarySchema,
  pad: drumPadSummarySchema,
  chain: drumPadChainSummarySchema,
  devices: z.array(chainDeviceSummarySchema).max(128),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(128),
});

const exactTrackIdentitySchema = deviceTrackTargetSchema.strict();

const exactDeviceIdentitySchema = z
  .object({
    index: z.number().int().nonnegative(),
    expectedReference: z.string().uuid(),
    expectedName: z.string(),
  })
  .strict();

const exactChainIdentitySchema = z
  .object({
    index: z.number().int().nonnegative(),
    expectedReference: z.string().uuid(),
    expectedName: z.string(),
  })
  .strict();

const exactDrumPadIdentitySchema = z
  .object({
    index: z.number().int().nonnegative(),
    expectedReference: z.string().uuid(),
    expectedNote: z.number().int().min(0).max(127),
    expectedName: z.string(),
  })
  .strict();

export const deviceLocationTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("track-device"),
      track: exactTrackIdentitySchema,
      device: exactDeviceIdentitySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("rack-chain-device"),
      track: exactTrackIdentitySchema,
      rack: exactDeviceIdentitySchema,
      chain: exactChainIdentitySchema,
      device: exactDeviceIdentitySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("drum-pad-chain-device"),
      track: exactTrackIdentitySchema,
      rack: exactDeviceIdentitySchema,
      pad: exactDrumPadIdentitySchema,
      chain: exactChainIdentitySchema,
      device: exactDeviceIdentitySchema,
    })
    .strict(),
]);

export const deviceDestinationTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("track"),
      track: exactTrackIdentitySchema,
      deviceIndex: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("rack-chain"),
      track: exactTrackIdentitySchema,
      rack: exactDeviceIdentitySchema,
      chain: exactChainIdentitySchema,
      deviceIndex: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("drum-pad-chain"),
      track: exactTrackIdentitySchema,
      rack: exactDeviceIdentitySchema,
      pad: exactDrumPadIdentitySchema,
      chain: exactChainIdentitySchema,
      deviceIndex: z.number().int().nonnegative(),
    })
    .strict(),
]);

const actualTrackIdentitySchema = z
  .object({
    kind: deviceTrackKindSchema.optional(),
    index: z.number().int().nonnegative().nullable(),
    reference: z.string().uuid(),
    name: z.string(),
  })
  .strict();

const actualDeviceIdentitySchema = z
  .object({
    index: z.number().int().nonnegative(),
    reference: z.string().uuid(),
    name: z.string(),
  })
  .strict();

const actualChainIdentitySchema = z
  .object({
    index: z.number().int().nonnegative(),
    reference: z.string().uuid(),
    name: z.string(),
  })
  .strict();

const actualDrumPadIdentitySchema = z
  .object({
    index: z.number().int().nonnegative(),
    reference: z.string().uuid(),
    note: z.number().int().min(0).max(127),
    name: z.string(),
  })
  .strict();

export const deviceLocationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("track-device"),
      track: actualTrackIdentitySchema,
      device: actualDeviceIdentitySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("rack-chain-device"),
      track: actualTrackIdentitySchema,
      rack: actualDeviceIdentitySchema,
      chain: actualChainIdentitySchema,
      device: actualDeviceIdentitySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("drum-pad-chain-device"),
      track: actualTrackIdentitySchema,
      rack: actualDeviceIdentitySchema,
      pad: actualDrumPadIdentitySchema,
      chain: actualChainIdentitySchema,
      device: actualDeviceIdentitySchema,
    })
    .strict(),
]);

export const deviceDestinationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("track"),
      track: actualTrackIdentitySchema,
      deviceIndex: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("rack-chain"),
      track: actualTrackIdentitySchema,
      rack: actualDeviceIdentitySchema,
      chain: actualChainIdentitySchema,
      deviceIndex: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("drum-pad-chain"),
      track: actualTrackIdentitySchema,
      rack: actualDeviceIdentitySchema,
      pad: actualDrumPadIdentitySchema,
      chain: actualChainIdentitySchema,
      deviceIndex: z.number().int().nonnegative(),
    })
    .strict(),
]);

export const findDevicePositionParamsSchema = z
  .object({
    source: deviceLocationTargetSchema,
    destination: deviceDestinationTargetSchema,
  })
  .strict();

export const findDevicePositionResultSchema = z
  .object({
    source: deviceLocationSchema,
    destination: deviceDestinationSchema,
    requestedIndex: z.number().int().nonnegative(),
    resolvedIndex: z.number().int().nonnegative(),
    apiTargetPosition: z.number().int().nonnegative(),
    sameParent: z.boolean(),
    exact: z.boolean(),
  })
  .strict();

export const moveDeviceParamsSchema = findDevicePositionParamsSchema;

export const deleteDeviceParamsSchema = z.strictObject({
  source: deviceLocationTargetSchema,
});
export const deleteDeviceResultSchema = z.strictObject({
  deleted: deviceLocationSchema,
  removedRackContents: z.boolean(),
  remainingDeviceReferences: z.array(z.string().uuid()),
  verified: z.literal(true),
});

export const moveDeviceResultSchema = z
  .object({
    deviceReference: z.string().uuid(),
    before: deviceLocationSchema,
    after: deviceLocationSchema,
    requestedDestinationIndex: z.number().int().nonnegative(),
    preflightIndex: z.number().int().nonnegative(),
    moveReturnedIndex: z.number().int().nonnegative(),
    sameParent: z.boolean(),
    verified: z.literal(true),
  })
  .strict();

export const chainLocationTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("rack-chain"),
      track: exactTrackIdentitySchema,
      rack: exactDeviceIdentitySchema,
      chain: exactChainIdentitySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("drum-pad-chain"),
      track: exactTrackIdentitySchema,
      rack: exactDeviceIdentitySchema,
      pad: exactDrumPadIdentitySchema,
      chain: exactChainIdentitySchema,
    })
    .strict(),
]);

export const chainPropertiesStateSchema = z
  .object({
    name: z.string(),
    color: z.number().int().min(0).max(0xff_ff_ff).nullable(),
    colorIndex: z.number().int().min(0).max(LIVE_11_MAX_COLOR_INDEX),
  })
  .strict();

export const setChainPropertiesParamsSchema = z
  .object({
    target: chainLocationTargetSchema,
    colorIndex: z.number().int().min(0).max(LIVE_11_MAX_COLOR_INDEX).optional(),
    name: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine(
    (params) => params.name !== undefined || params.colorIndex !== undefined,
    {
      message: "At least one chain property is required",
    },
  );

export const setChainPropertiesResultSchema = z
  .object({
    chainReference: z.string().uuid(),
    before: chainPropertiesStateSchema,
    after: chainPropertiesStateSchema,
    verified: z.literal(true),
  })
  .strict();

export const chainMixerParameterSchema = z
  .object({
    reference: z.string().uuid(),
    name: z.string(),
    value: z.number().finite(),
    normalizedValue: z.number().min(0).max(1),
    min: z.number().finite(),
    max: z.number().finite(),
    isEnabled: z.boolean(),
  })
  .strict();

export const chainMixerStateSchema = z
  .object({
    mute: z.boolean(),
    solo: z.boolean(),
    volume: chainMixerParameterSchema.nullable(),
    pan: chainMixerParameterSchema.nullable(),
    sends: z.array(chainMixerParameterSchema).max(64),
  })
  .strict();

export const inspectChainMixerParamsSchema = z
  .object({
    target: chainLocationTargetSchema,
  })
  .strict();

export const inspectChainMixerResultSchema = z
  .object({
    chainReference: z.string().uuid(),
    mixer: chainMixerStateSchema,
  })
  .strict();

const chainMixerParameterChangeSchema = z
  .object({
    expectedParameterReference: z.string().uuid(),
    expectedParameterName: z.string(),
    normalizedValue: z.number().finite().min(0).max(1),
  })
  .strict();

const chainSendChangeSchema = chainMixerParameterChangeSchema.extend({
  index: z.number().int().nonnegative().max(63),
});

export const setChainMixerParamsSchema = z
  .object({
    target: chainLocationTargetSchema,
    mute: z.boolean().optional(),
    solo: z.boolean().optional(),
    volume: chainMixerParameterChangeSchema.optional(),
    pan: chainMixerParameterChangeSchema.optional(),
    sends: z.array(chainSendChangeSchema).max(64).optional(),
  })
  .strict()
  .refine(
    (params) =>
      params.mute !== undefined ||
      params.solo !== undefined ||
      params.volume !== undefined ||
      params.pan !== undefined ||
      (params.sends?.length ?? 0) > 0,
    { message: "At least one chain mixer property is required" },
  )
  .refine(
    (params) =>
      params.sends === undefined ||
      new Set(params.sends.map((send) => send.index)).size ===
        params.sends.length,
    { message: "Send indexes must be unique" },
  );

export const setChainMixerResultSchema = z
  .object({
    chainReference: z.string().uuid(),
    before: chainMixerStateSchema,
    after: chainMixerStateSchema,
    verified: z.literal(true),
  })
  .strict();

export const setDeviceEnabledParamsSchema = deviceTargetSchema.safeExtend({
  enabled: z.boolean(),
});

export const setDeviceEnabledResultSchema = z.object({
  device: deviceSummarySchema,
  beforeEnabled: z.boolean(),
  afterEnabled: z.boolean(),
  verified: z.literal(true),
});

export const setDeviceParameterParamsSchema = deviceTargetSchema.safeExtend({
  parameterIndex: z.number().int().nonnegative(),
  expectedParameterReference: z.string().uuid(),
  expectedParameterName: z.string(),
  normalizedValue: z.number().finite().min(0).max(1),
});

export const setDeviceParameterResultSchema = z.object({
  device: deviceSummarySchema,
  before: deviceParameterSummarySchema,
  after: deviceParameterSummarySchema,
  requestedNormalizedValue: z.number().min(0).max(1),
  verified: z.literal(true),
});

export const browserRootKeySchema = z.enum([
  "sounds",
  "drums",
  "instruments",
  "audio_effects",
  "midi_effects",
  "max_for_live",
  "plugins",
  "clips",
  "samples",
  "packs",
  "user_library",
  "current_project",
]);

export const browserPathSegmentSchema = z
  .object({
    index: z.number().int().nonnegative().max(4096),
    name: z.string().min(1).max(256),
  })
  .strict();

export const browserItemSummarySchema = z.object({
  reference: z.string().uuid(),
  root: browserRootKeySchema,
  path: z.array(browserPathSegmentSchema).max(16),
  name: z.string().min(1).max(256),
  uri: z.string().max(2048),
  isFolder: z.boolean(),
  isNavigable: z.boolean().optional(),
  isLoadable: z.boolean(),
  isDevice: z.boolean(),
  source: z.string().max(256),
  isLoadableDevice: z.boolean().optional(),
  // Retained for compatibility with older Remote Script builds.
  isBuiltInDevice: z.boolean(),
});

export const inspectBrowserRootsParamsSchema = z.object({}).strict();

export const inspectBrowserRootsResultSchema = z.object({
  roots: z.array(browserItemSummarySchema).max(12),
  cacheLimit: z.number().int().min(1).max(512),
});

export const browserItemTargetSchema = z
  .object({
    expectedItemReference: z.string().uuid(),
    expectedItemRoot: browserRootKeySchema,
    expectedItemPath: z.array(browserPathSegmentSchema).max(16),
    expectedItemName: z.string().min(1).max(256),
    expectedItemUri: z.string().max(2048),
  })
  .strict();

export const inspectBrowserChildrenParamsSchema = browserItemTargetSchema
  .extend({
    offset: z.number().int().nonnegative().max(4096).default(0),
    limit: z.number().int().min(1).max(64).default(32),
  })
  .strict()
  .refine((params) => params.offset + params.limit - 1 <= 4096, {
    message: "Browser page exceeds the maximum addressable child index",
  });

export const inspectBrowserChildrenResultSchema = z.object({
  parent: browserItemSummarySchema,
  items: z.array(browserItemSummarySchema).max(64),
  total: z.number().int().nonnegative().nullable(),
  hasMore: z.boolean(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(64),
});

export const searchBrowserParamsSchema = z
  .object({
    query: z.string().trim().min(1).max(128),
    roots: z
      .array(browserRootKeySchema)
      .min(1)
      .max(12)
      .refine((roots) => new Set(roots).size === roots.length, {
        message: "Browser roots must be unique",
      })
      .default(["instruments", "audio_effects", "midi_effects"]),
    maxNodes: z.number().int().min(1).max(256).default(128),
    maxResults: z.number().int().min(1).max(32).default(20),
    maxDepth: z.number().int().min(0).max(6).default(4),
    maxDurationMs: z.number().int().min(10).max(250).default(100),
  })
  .strict();

export const searchBrowserResultSchema = z.object({
  query: z.string().min(1).max(128),
  items: z.array(browserItemSummarySchema).max(32),
  visitedNodes: z.number().int().min(0).max(256),
  truncated: z.boolean(),
  stopReason: z.enum([
    "complete",
    "node_limit",
    "result_limit",
    "time_limit",
    "depth_limit",
  ]),
  limits: z.object({
    maxNodes: z.number().int().min(1).max(256),
    maxResults: z.number().int().min(1).max(32),
    maxDepth: z.number().int().min(0).max(6),
    maxDurationMs: z.number().int().min(10).max(250),
  }),
});

export const browserTrackLoadStateSchema = z.object({
  deviceCount: z.number().int().nonnegative(),
  deviceReferences: z.array(z.string().uuid()).max(128),
  deviceNames: z.array(z.string()).max(128),
  devicesTruncated: z.boolean(),
  sessionClipCount: z.number().int().nonnegative(),
  occupiedSessionSlots: z.array(z.number().int().nonnegative()).max(128),
  clipsTruncated: z.boolean(),
});

export const loadBrowserItemParamsSchema = deviceTrackTargetSchema
  .safeExtend(browserItemTargetSchema.shape)
  .strict();

export const loadBrowserItemResultSchema = z.object({
  track: z.object({
    index: z.number().int().nonnegative().nullable(),
    trackKind: deviceTrackKindSchema.optional(),
    reference: z.string().uuid(),
    name: z.string().min(1),
    kind: trackKindSchema,
  }),
  item: browserItemSummarySchema,
  before: browserTrackLoadStateSchema,
  after: browserTrackLoadStateSchema,
  addedDevices: z.array(deviceSummarySchema).max(16),
  addedDevicesTruncated: z.boolean(),
  reconfiguredDevices: z.array(deviceSummarySchema).max(16).default([]),
  reconfiguredDevicesTruncated: z.boolean().default(false),
  mutationMode: z.enum(["added", "reconfigured", "mixed"]).default("added"),
  verified: z.literal(true),
});

export const createMidiClipParamsSchema = trackTargetSchema.extend({
  sceneIndex: z.number().int().nonnegative(),
  length: z.number().positive().max(4096),
  name: z.string().trim().min(1).max(128).optional(),
});

export const midiNoteSchema = z.object({
  pitch: z.number().int().min(0).max(127),
  startTime: z.number().nonnegative(),
  duration: z.number().positive(),
  velocity: z.number().int().min(1).max(127),
  mute: z.boolean().default(false),
});

export const clipSummarySchema = z.object({
  reference: z.string().uuid(),
  trackReference: z.string().uuid(),
  trackIndex: z.number().int().nonnegative(),
  sceneIndex: z.number().int().nonnegative(),
  name: z.string(),
  length: z.number().positive(),
  noteCount: z.number().int().nonnegative(),
});

export const createMidiClipResultSchema = z.object({
  clip: clipSummarySchema,
  verified: z.literal(true),
});

export const replaceMidiNotesParamsSchema = trackTargetSchema.extend({
  sceneIndex: z.number().int().nonnegative(),
  expectedClipReference: z.string().uuid(),
  allowPerNoteExpressionLoss: z.boolean(),
  notes: z.array(midiNoteSchema).max(2048),
});

export const inspectMidiNotesParamsSchema = trackTargetSchema.extend({
  sceneIndex: z.number().int().nonnegative(),
  expectedClipReference: z.string().uuid(),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(2048).default(256),
});

export const inspectMidiNotesResultSchema = z.object({
  clip: clipSummarySchema,
  notes: z.array(midiNoteSchema).max(2048),
  totalNotes: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(2048),
  truncated: z.boolean(),
});

export const replaceMidiNotesResultSchema = z.object({
  clip: clipSummarySchema,
  beforeNoteCount: z.number().int().nonnegative(),
  afterNoteCount: z.number().int().nonnegative(),
  verified: z.literal(true),
});

export const sessionClipTargetSchema = trackTargetSchema.extend({
  sceneIndex: z.number().int().nonnegative(),
  expectedClipReference: z.string().uuid(),
});

export const sessionClipLaunchStateSchema = z.object({
  trackPlayingSceneIndex: z.number().int().nonnegative().nullable(),
  trackPlayingClipReference: z.string().uuid().nullable(),
  targetIsPlaying: z.boolean(),
  targetIsTriggered: z.boolean(),
});

export const launchSessionClipParamsSchema = sessionClipTargetSchema.extend({
  jam: z
    .strictObject({
      targetBeat: z.number().positive().multipleOf(4),
      notBeforeBeat: z.number().nonnegative(),
      requireSilence: z.boolean(),
      liveSetId: z.string().min(1),
      playingSlotIndex: z.number().int().min(-2).max(255),
      tempo: z.number().positive(),
      playing: z.string().uuid().nullable(),
      clipName: z.string().min(1),
    })
    .optional(),
});

export const launchSessionClipResultSchema = z.object({
  clip: sessionViewClipSummarySchema,
  before: sessionClipLaunchStateSchema,
  after: sessionClipLaunchStateSchema,
  verified: z.literal(true),
});

export const duplicateSessionClipParamsSchema = sessionClipTargetSchema.extend({
  destinationTrackIndex: z.number().int().nonnegative(),
  expectedDestinationTrackReference: z.string().uuid(),
  expectedDestinationTrackName: z.string().min(1),
  destinationSceneIndex: z.number().int().nonnegative(),
});

export const duplicateSessionClipResultSchema = z.object({
  sourceClip: sessionViewClipSummarySchema,
  clip: sessionViewClipSummarySchema,
  verified: z.literal(true),
});

export const deleteSessionClipParamsSchema = sessionClipTargetSchema;

export const deleteSessionClipResultSchema = z.object({
  clip: sessionViewClipSummarySchema,
  beforeClipCount: z.number().int().nonnegative(),
  afterClipCount: z.number().int().nonnegative(),
  verified: z.literal(true),
});

export const sessionClipPropertiesSchema = z.object({
  name: z.string(),
  muted: z.boolean().nullable(),
  looping: z.boolean().nullable(),
});

export const setSessionClipPropertiesParamsSchema = sessionClipTargetSchema
  .extend({
    name: z.string().trim().min(1).max(128).optional(),
    muted: z.boolean().optional(),
    looping: z.boolean().optional(),
  })
  .refine(
    (params) =>
      params.name !== undefined ||
      params.muted !== undefined ||
      params.looping !== undefined,
    { message: "At least one clip property is required" },
  );

export const setSessionClipPropertiesResultSchema = z.object({
  clip: sessionViewClipSummarySchema,
  before: sessionClipPropertiesSchema,
  after: sessionClipPropertiesSchema,
  verified: z.literal(true),
});

export const createArrangementMidiClipParamsSchema = trackTargetSchema.extend({
  startTime: z.number().nonnegative().max(1576800),
  length: z.number().positive().max(4096),
  name: z.string().trim().min(1).max(128).optional(),
});

export const arrangementClipSummarySchema = z.object({
  reference: z.string().uuid(),
  trackReference: z.string().uuid(),
  trackIndex: z.number().int().nonnegative(),
  name: z.string(),
  kind: trackKindSchema,
  startTime: z.number().nonnegative(),
  endTime: z.number().positive(),
  length: z.number().positive(),
  noteCount: z.number().int().nonnegative().nullable(),
  muted: z.boolean().optional(),
  looping: z.boolean().nullable().optional(),
});

export const createArrangementMidiClipResultSchema = z.object({
  clip: arrangementClipSummarySchema,
  verified: z.literal(true),
});

export const inspectArrangementParamsSchema = z.object({
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().min(1).max(512).default(100),
});

export const inspectArrangementResultSchema = z.object({
  clips: z.array(arrangementClipSummarySchema),
  total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
});

export const inspectArrangementMidiNotesParamsSchema = trackTargetSchema.extend(
  {
    expectedClipReference: z.string().uuid(),
    expectedStartTime: z.number().nonnegative(),
    offset: z.number().int().nonnegative().default(0),
    limit: z.number().int().positive().max(2048).default(256),
  },
);

export const inspectArrangementMidiNotesResultSchema = z.object({
  clip: arrangementClipSummarySchema,
  // Live preserves fractional velocities from the Arrangement editor.
  notes: z
    .array(
      midiNoteSchema.extend({ velocity: z.number().finite().min(0).max(127) }),
    )
    .max(2048),
  totalNotes: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(2048),
  truncated: z.boolean(),
});

export const deleteArrangementClipParamsSchema = trackTargetSchema.extend({
  expectedClipReference: z.string().uuid(),
  expectedStartTime: z.number().nonnegative(),
});

export const deleteArrangementClipResultSchema = z.object({
  clip: arrangementClipSummarySchema,
  beforeClipCount: z.number().int().nonnegative(),
  afterClipCount: z.number().int().nonnegative(),
  verified: z.literal(true),
});

export const replaceArrangementMidiNotesParamsSchema = trackTargetSchema.extend(
  {
    expectedClipReference: z.string().uuid(),
    expectedStartTime: z.number().nonnegative(),
    allowPerNoteExpressionLoss: z.boolean(),
    notes: z.array(midiNoteSchema).max(2048),
  },
);

export const replaceArrangementMidiNotesResultSchema = z.object({
  clip: arrangementClipSummarySchema,
  beforeNoteCount: z.number().int().nonnegative(),
  afterNoteCount: z.number().int().nonnegative(),
  verified: z.literal(true),
});

export const duplicateClipToArrangementParamsSchema = trackTargetSchema.extend({
  sceneIndex: z.number().int().nonnegative(),
  expectedClipReference: z.string().uuid(),
  destinationTime: z.number().nonnegative().max(1576800),
});

export const duplicateClipToArrangementResultSchema = z.object({
  sourceClip: sessionViewClipSummarySchema,
  clip: arrangementClipSummarySchema,
  beforeClipCount: z.number().int().nonnegative(),
  afterClipCount: z.number().int().nonnegative(),
  verified: z.literal(true),
});

export const fillArrangementRegionParamsSchema = trackTargetSchema
  .extend({
    sceneIndex: z.number().int().nonnegative(),
    expectedClipReference: z.string().uuid(),
    regionStart: z.number().nonnegative().max(1576800),
    regionEnd: z.number().positive().max(1576800),
  })
  .strict()
  .refine((params) => params.regionEnd > params.regionStart, {
    message: "regionEnd must be greater than regionStart",
    path: ["regionEnd"],
  });

export const fillArrangementRegionResultSchema = z.object({
  sourceClip: sessionViewClipSummarySchema,
  clips: z.array(arrangementClipSummarySchema).min(1).max(128),
  regionStart: z.number().nonnegative(),
  regionEnd: z.number().positive(),
  sourceLength: z.number().positive(),
  fullTileCount: z.number().int().positive(),
  coveredEnd: z.number().positive(),
  unusedRemainder: z.number().nonnegative(),
  beforeClipCount: z.number().int().nonnegative(),
  afterClipCount: z.number().int().positive(),
  verified: z.literal(true),
});

export const arrangementClipPropertiesSchema = z.object({
  name: z.string(),
  muted: z.boolean(),
  looping: z.boolean().nullable(),
});

export const setArrangementClipPropertiesParamsSchema = trackTargetSchema
  .extend({
    expectedClipReference: z.string().uuid(),
    expectedStartTime: z.number().nonnegative(),
    name: z.string().trim().min(1).max(128).optional(),
    muted: z.boolean().optional(),
    looping: z.boolean().optional(),
  })
  .refine(
    (params) =>
      params.name !== undefined ||
      params.muted !== undefined ||
      params.looping !== undefined,
    { message: "At least one clip property is required" },
  );

export const setArrangementClipPropertiesResultSchema = z.object({
  clip: arrangementClipSummarySchema,
  before: arrangementClipPropertiesSchema,
  after: arrangementClipPropertiesSchema,
  verified: z.literal(true),
});

export type HelloParams = z.infer<typeof helloParamsSchema>;
export type CapabilityDocument = z.infer<typeof capabilityDocumentSchema>;
export type LiveIdentity = z.infer<typeof liveIdentitySchema>;
export type PingResult = z.infer<typeof pingResultSchema>;
export type EventTrackIdentity = z.infer<typeof eventTrackIdentitySchema>;
export type EventParameterIdentity = z.infer<
  typeof eventParameterIdentitySchema
>;
export type InspectEventSelectionParams = z.infer<
  typeof inspectEventSelectionParamsSchema
>;
export type InspectEventSelectionResult = z.infer<
  typeof inspectEventSelectionResultSchema
>;
export type SubscribeEventParams = z.infer<typeof subscribeEventParamsSchema>;
export type EventSubscriptionDescriptor = z.infer<
  typeof eventSubscriptionDescriptorSchema
>;
export type SubscribeEventResult = z.infer<typeof subscribeEventResultSchema>;
export type LiveEventInitialStatePayload = SubscribeEventResult["initialState"];
export type UnsubscribeEventParams = z.infer<
  typeof unsubscribeEventParamsSchema
>;
export type UnsubscribeEventResult = z.infer<
  typeof unsubscribeEventResultSchema
>;
export type ListEventSubscriptionsResult = z.infer<
  typeof listEventSubscriptionsResultSchema
>;
export type ClearEventSubscriptionsResult = z.infer<
  typeof clearEventSubscriptionsResultSchema
>;
export type SessionSnapshot = z.infer<typeof sessionSnapshotSchema>;
export type SetTempoParams = z.infer<typeof setTempoParamsSchema>;
export type SetTempoResult = z.infer<typeof setTempoResultSchema>;
export type SetPlayingParams = z.infer<typeof setPlayingParamsSchema>;
export type SetPlayingResult = z.infer<typeof setPlayingResultSchema>;
export type ArrangementLoopState = z.infer<typeof arrangementLoopStateSchema>;
export type CuePointSummary = z.infer<typeof cuePointSummarySchema>;
export type InspectArrangementTransportParams = z.infer<
  typeof inspectArrangementTransportParamsSchema
>;
export type InspectArrangementTransportResult = z.infer<
  typeof inspectArrangementTransportResultSchema
>;
export type SetArrangementLoopParams = z.infer<
  typeof setArrangementLoopParamsSchema
>;
export type SetArrangementLoopResult = z.infer<
  typeof setArrangementLoopResultSchema
>;
export type CreateCuePointParams = z.infer<typeof createCuePointParamsSchema>;
export type CuePointMutationResult = z.infer<
  typeof cuePointMutationResultSchema
>;
export type DeleteCuePointParams = z.infer<typeof deleteCuePointParamsSchema>;
export type CreateTrackParams = z.infer<typeof createTrackParamsSchema>;
export type DeleteTrackParams = z.infer<typeof deleteTrackParamsSchema>;
export type TrackMutationResult = z.infer<typeof trackMutationResultSchema>;
export type RenameTrackParams = z.infer<typeof renameTrackParamsSchema>;
export type RenameTrackResult = z.infer<typeof renameTrackResultSchema>;
export type SetTrackMixerParams = z.infer<typeof setTrackMixerParamsSchema>;
export type SetTrackMixerResult = z.infer<typeof setTrackMixerResultSchema>;
export type DeviceSummary = z.infer<typeof deviceSummarySchema>;
export type InspectDevicesParams = z.infer<typeof inspectDevicesParamsSchema>;
export type InspectDevicesResult = z.infer<typeof inspectDevicesResultSchema>;
export type DeviceParameterSummary = z.infer<
  typeof deviceParameterSummarySchema
>;
export type InspectDeviceParametersParams = z.infer<
  typeof inspectDeviceParametersParamsSchema
>;
export type InspectDeviceParametersResult = z.infer<
  typeof inspectDeviceParametersResultSchema
>;
export type RackChainSummary = z.infer<typeof rackChainSummarySchema>;
export type InspectRackChainsParams = z.infer<
  typeof inspectRackChainsParamsSchema
>;
export type InspectRackChainsResult = z.infer<
  typeof inspectRackChainsResultSchema
>;
export type RackChainTarget = z.infer<typeof rackChainTargetSchema>;
export type ChainDeviceSummary = z.infer<typeof chainDeviceSummarySchema>;
export type InspectRackChainDevicesParams = z.infer<
  typeof inspectRackChainDevicesParamsSchema
>;
export type InspectRackChainDevicesResult = z.infer<
  typeof inspectRackChainDevicesResultSchema
>;
export type DrumPadSummary = z.infer<typeof drumPadSummarySchema>;
export type InspectDrumRackPadsParams = z.infer<
  typeof inspectDrumRackPadsParamsSchema
>;
export type InspectDrumRackPadsResult = z.infer<
  typeof inspectDrumRackPadsResultSchema
>;
export type DrumPadTarget = z.infer<typeof drumPadTargetSchema>;
export type DrumPadChainSummary = z.infer<typeof drumPadChainSummarySchema>;
export type InspectDrumPadChainsParams = z.infer<
  typeof inspectDrumPadChainsParamsSchema
>;
export type InspectDrumPadChainsResult = z.infer<
  typeof inspectDrumPadChainsResultSchema
>;
export type DrumPadChainTarget = z.infer<typeof drumPadChainTargetSchema>;
export type InspectDrumPadChainDevicesParams = z.infer<
  typeof inspectDrumPadChainDevicesParamsSchema
>;
export type InspectDrumPadChainDevicesResult = z.infer<
  typeof inspectDrumPadChainDevicesResultSchema
>;
export type DeviceLocationTarget = z.infer<typeof deviceLocationTargetSchema>;
export type DeviceDestinationTarget = z.infer<
  typeof deviceDestinationTargetSchema
>;
export type DeviceLocation = z.infer<typeof deviceLocationSchema>;
export type DeviceDestination = z.infer<typeof deviceDestinationSchema>;
export type FindDevicePositionParams = z.infer<
  typeof findDevicePositionParamsSchema
>;
export type FindDevicePositionResult = z.infer<
  typeof findDevicePositionResultSchema
>;
export type MoveDeviceParams = z.infer<typeof moveDeviceParamsSchema>;
export type DeleteDeviceParams = z.infer<typeof deleteDeviceParamsSchema>;
export type DeleteDeviceResult = z.infer<typeof deleteDeviceResultSchema>;
export type MoveDeviceResult = z.infer<typeof moveDeviceResultSchema>;
export type ChainLocationTarget = z.infer<typeof chainLocationTargetSchema>;
export type ChainPropertiesState = z.infer<typeof chainPropertiesStateSchema>;
export type SetChainPropertiesParams = z.infer<
  typeof setChainPropertiesParamsSchema
>;
export type SetChainPropertiesResult = z.infer<
  typeof setChainPropertiesResultSchema
>;
export type ChainMixerParameter = z.infer<typeof chainMixerParameterSchema>;
export type ChainMixerState = z.infer<typeof chainMixerStateSchema>;
export type InspectChainMixerParams = z.infer<
  typeof inspectChainMixerParamsSchema
>;
export type InspectChainMixerResult = z.infer<
  typeof inspectChainMixerResultSchema
>;
export type SetChainMixerParams = z.infer<typeof setChainMixerParamsSchema>;
export type SetChainMixerResult = z.infer<typeof setChainMixerResultSchema>;
export type SetDeviceEnabledParams = z.infer<
  typeof setDeviceEnabledParamsSchema
>;
export type SetDeviceEnabledResult = z.infer<
  typeof setDeviceEnabledResultSchema
>;
export type SetDeviceParameterParams = z.infer<
  typeof setDeviceParameterParamsSchema
>;
export type SetDeviceParameterResult = z.infer<
  typeof setDeviceParameterResultSchema
>;
export type BrowserRootKey = z.infer<typeof browserRootKeySchema>;
export type BrowserPathSegment = z.infer<typeof browserPathSegmentSchema>;
export type BrowserItemSummary = z.infer<typeof browserItemSummarySchema>;
export type InspectBrowserRootsParams = z.infer<
  typeof inspectBrowserRootsParamsSchema
>;
export type InspectBrowserRootsResult = z.infer<
  typeof inspectBrowserRootsResultSchema
>;
export type BrowserItemTarget = z.infer<typeof browserItemTargetSchema>;
export type InspectBrowserChildrenParams = z.infer<
  typeof inspectBrowserChildrenParamsSchema
>;
export type InspectBrowserChildrenResult = z.infer<
  typeof inspectBrowserChildrenResultSchema
>;
export type SearchBrowserParams = z.infer<typeof searchBrowserParamsSchema>;
export type SearchBrowserResult = z.infer<typeof searchBrowserResultSchema>;
export type BrowserTrackLoadState = z.infer<typeof browserTrackLoadStateSchema>;
export type LoadBrowserItemParams = z.infer<typeof loadBrowserItemParamsSchema>;
export type LoadBrowserItemResult = z.infer<typeof loadBrowserItemResultSchema>;
export type CreateMidiClipParams = z.infer<typeof createMidiClipParamsSchema>;
export type CreateMidiClipResult = z.infer<typeof createMidiClipResultSchema>;
export type InspectMidiNotesParams = z.infer<
  typeof inspectMidiNotesParamsSchema
>;
export type InspectMidiNotesResult = z.infer<
  typeof inspectMidiNotesResultSchema
>;
export type ReplaceMidiNotesParams = z.infer<
  typeof replaceMidiNotesParamsSchema
>;
export type ReplaceMidiNotesResult = z.infer<
  typeof replaceMidiNotesResultSchema
>;
export type LaunchSessionClipParams = z.infer<
  typeof launchSessionClipParamsSchema
>;
export type LaunchSessionClipResult = z.infer<
  typeof launchSessionClipResultSchema
>;
export type DuplicateSessionClipParams = z.infer<
  typeof duplicateSessionClipParamsSchema
>;
export type DuplicateSessionClipResult = z.infer<
  typeof duplicateSessionClipResultSchema
>;
export type DeleteSessionClipParams = z.infer<
  typeof deleteSessionClipParamsSchema
>;
export type DeleteSessionClipResult = z.infer<
  typeof deleteSessionClipResultSchema
>;
export type SessionClipProperties = z.infer<typeof sessionClipPropertiesSchema>;
export type SetSessionClipPropertiesParams = z.infer<
  typeof setSessionClipPropertiesParamsSchema
>;
export type SetSessionClipPropertiesResult = z.infer<
  typeof setSessionClipPropertiesResultSchema
>;
export type CreateArrangementMidiClipParams = z.infer<
  typeof createArrangementMidiClipParamsSchema
>;
export type CreateArrangementMidiClipResult = z.infer<
  typeof createArrangementMidiClipResultSchema
>;
export type InspectArrangementParams = z.infer<
  typeof inspectArrangementParamsSchema
>;
export type InspectArrangementResult = z.infer<
  typeof inspectArrangementResultSchema
>;
export type InspectArrangementMidiNotesParams = z.infer<
  typeof inspectArrangementMidiNotesParamsSchema
>;
export type InspectArrangementMidiNotesResult = z.infer<
  typeof inspectArrangementMidiNotesResultSchema
>;
export type DeleteArrangementClipParams = z.infer<
  typeof deleteArrangementClipParamsSchema
>;
export type DeleteArrangementClipResult = z.infer<
  typeof deleteArrangementClipResultSchema
>;
export type ReplaceArrangementMidiNotesParams = z.infer<
  typeof replaceArrangementMidiNotesParamsSchema
>;
export type ReplaceArrangementMidiNotesResult = z.infer<
  typeof replaceArrangementMidiNotesResultSchema
>;
export type DuplicateClipToArrangementParams = z.infer<
  typeof duplicateClipToArrangementParamsSchema
>;
export type DuplicateClipToArrangementResult = z.infer<
  typeof duplicateClipToArrangementResultSchema
>;
export type FillArrangementRegionParams = z.infer<
  typeof fillArrangementRegionParamsSchema
>;
export type FillArrangementRegionResult = z.infer<
  typeof fillArrangementRegionResultSchema
>;
export type ArrangementClipProperties = z.infer<
  typeof arrangementClipPropertiesSchema
>;
export type SetArrangementClipPropertiesParams = z.infer<
  typeof setArrangementClipPropertiesParamsSchema
>;
export type SetArrangementClipPropertiesResult = z.infer<
  typeof setArrangementClipPropertiesResultSchema
>;
