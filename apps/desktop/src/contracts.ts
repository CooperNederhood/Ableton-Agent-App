import {
  MAX_LIVE_EVENTS_PER_SESSION,
  decisionOperationSchema,
  decisionConfigurationSchema,
  decisionViewSchema,
  decisionResultSchema,
  type DecisionOperation,
  type DecisionResult,
  type DecisionView,
  activeAgentInstanceSchema,
  agentDefinitionSchema,
  agentReasoningEffortSchema,
  agentEventListenerSchema,
  projectSelectionSchema,
  stateProjectionSchema,
  liveEventDefinitionSchema,
  liveEventInitialStateSchema,
  monitorBarTriggerStateSchema,
  liveEventOccurrenceSchema,
  liveEventResolutionSchema,
  outputSubscriptionSchema,
  skillNameSchema,
  type LiveEventDefinition,
} from "@ableton-agent/agent-config/schemas";
export type { DecisionOperation, DecisionResult, DecisionView };
import {
  DEFAULT_LISTENING_TIMING_POLICY,
  audioObservationKindSchema,
  inspectEventSelectionResultSchema,
  inspectSessionListeningSourceParamsSchema,
  inspectSessionListeningSourceResultSchema,
  inspectArrangementListeningSourceParamsSchema,
  inspectArrangementListeningSourceResultSchema,
  type InspectArrangementListeningSourceParams,
  type InspectArrangementListeningSourceResult,
  sessionListeningPreflightResultSchema,
  recordingOperationResultSchema,
  type InspectSessionListeningSourceParams,
  type InspectSessionListeningSourceResult,
  listeningTimingPolicySchema,
} from "@ableton-agent/protocol";
import type {
  AgentHistoryPage,
  AgentHistoryQuery,
  ConfigurationSnapshotPage,
  ConfigurationSnapshotQuery,
  JournalHealth,
  RetentionPolicy,
  RetentionResult,
  RootTracePage,
  RootTraceQuery,
  TelemetryEventPage,
} from "@ableton-agent/observability";
import {
  agentHistoryPageSchema,
  agentHistoryQuerySchema,
} from "@ableton-agent/observability/contracts";
import { z } from "zod";
import { automationTurnLinkSchema } from "@ableton-agent/debug-control/contracts";
import {
  desktopListeningListRequestSchema,
  desktopListeningPageSchema,
  desktopListeningTraceSchema,
  type DesktopListeningApi,
  type DesktopListeningCancellationOptions,
} from "./listening-contracts.js";
import type { AgentMode } from "@ableton-agent/shared";
import {
  desktopContextDetailSchema,
  desktopContextGetRequestSchema,
  desktopContextListRequestSchema,
  desktopContextPageSchema,
  desktopMetricCaptureGetRequestSchema,
  desktopMetricChunksRequestSchema,
  desktopMetricCaptureSchema,
  desktopMetricChunkPageSchema,
  type DesktopEntityContextApi,
} from "./context-contracts.js";

const telemetryNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u);
const telemetryEntityIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u);
const telemetryIdSchema = z.string().uuid();
const telemetryTimestampSchema = z
  .string()
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString());
const sanitizedAttributesSchema = z.record(
  z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z][a-zA-Z0-9]*(?:[._-][a-zA-Z0-9]+)*$/u),
  z.unknown(),
);
const traceContextSchema = z
  .object({
    traceId: telemetryIdSchema,
    spanId: telemetryIdSchema,
    parentSpanId: telemetryIdSchema.optional(),
  })
  .strict();
const journaledTelemetryEventSchema = z
  .object({
    version: z.literal(2),
    id: telemetryIdSchema,
    occurredAt: telemetryTimestampSchema,
    name: telemetryNameSchema,
    category: telemetryNameSchema.optional(),
    source: telemetryNameSchema,
    stage: telemetryNameSchema.optional(),
    level: z.enum(["debug", "info", "warn", "error"]),
    outcome: z.enum(["success", "failure", "cancelled", "unknown"]).optional(),
    durationMs: z.number().finite().nonnegative().optional(),
    correlationId: telemetryEntityIdSchema.optional(),
    causationId: telemetryEntityIdSchema.optional(),
    liveSetId: telemetryEntityIdSchema.optional(),
    liveProjectId: telemetryEntityIdSchema.optional(),
    sessionId: telemetryEntityIdSchema.optional(),
    activeAgentId: telemetryEntityIdSchema.optional(),
    liveEventId: telemetryEntityIdSchema.optional(),
    outputId: telemetryEntityIdSchema.optional(),
    toolName: telemetryNameSchema.optional(),
    trace: traceContextSchema.optional(),
    attributes: sanitizedAttributesSchema,
    sequence: z.number().int().positive(),
    recordedAt: telemetryTimestampSchema,
  })
  .strict();
const telemetryStringListSchema = z
  .array(telemetryNameSchema)
  .min(1)
  .max(32)
  .refine((values) => new Set(values).size === values.length, {
    message: "Filter values must be unique",
  });
const telemetryFilterShape = {
  names: telemetryStringListSchema.optional(),
  categories: telemetryStringListSchema.optional(),
  sources: telemetryStringListSchema.optional(),
  stages: telemetryStringListSchema.optional(),
  levels: z
    .array(z.enum(["debug", "info", "warn", "error"]))
    .min(1)
    .max(4)
    .optional(),
  outcomes: z
    .array(z.enum(["success", "failure", "cancelled", "unknown"]))
    .min(1)
    .max(4)
    .optional(),
  traceId: telemetryIdSchema.optional(),
  correlationId: telemetryEntityIdSchema.optional(),
  liveSetId: telemetryEntityIdSchema.optional(),
  liveProjectId: telemetryEntityIdSchema.optional(),
  sessionId: telemetryEntityIdSchema.optional(),
  activeAgentId: telemetryEntityIdSchema.optional(),
  liveEventId: telemetryEntityIdSchema.optional(),
  outputId: telemetryEntityIdSchema.optional(),
  toolName: telemetryNameSchema.optional(),
  from: telemetryTimestampSchema.optional(),
  to: telemetryTimestampSchema.optional(),
};
const validHistoryRange = (query: {
  from?: string | undefined;
  to?: string | undefined;
}): boolean =>
  query.from === undefined || query.to === undefined || query.from <= query.to;
const rootTraceQuerySchema = z
  .object({
    ...telemetryFilterShape,
    search: z.string().trim().min(1).max(128).optional(),
    excludeRootNames: telemetryStringListSchema.optional(),
    cursor: z.string().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(500).default(100),
    order: z.enum(["asc", "desc"]).default("desc"),
  })
  .strict()
  .refine(validHistoryRange, {
    message: "'from' must not be later than 'to'",
    path: ["from"],
  });
const telemetryEventPageSchema = z
  .object({
    version: z.literal(2),
    items: z.array(journaledTelemetryEventSchema),
    nextCursor: z.string().min(1).optional(),
    page: z
      .object({
        limit: z.number().int().positive(),
        returnedItems: z.number().int().nonnegative(),
        totalItems: z.number().int().nonnegative(),
        hasMore: z.boolean(),
        order: z.enum(["asc", "desc"]),
      })
      .strict(),
    trace: z
      .object({
        rootTraceId: telemetryIdSchema,
        totalEvents: z.number().int().nonnegative(),
        firstSequence: z.number().int().positive().nullable(),
        lastSequence: z.number().int().positive().nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
const traceEventPageSchema = telemetryEventPageSchema.extend({
  trace: z
    .object({
      rootTraceId: telemetryIdSchema,
      totalEvents: z.number().int().nonnegative(),
      firstSequence: z.number().int().positive().nullable(),
      lastSequence: z.number().int().positive().nullable(),
    })
    .strict(),
});
const rootTraceSummarySchema = z
  .object({
    rootTraceId: telemetryIdSchema,
    eventCount: z.number().int().positive(),
    firstSequence: z.number().int().positive(),
    lastSequence: z.number().int().positive(),
    firstOccurredAt: telemetryTimestampSchema,
    lastOccurredAt: telemetryTimestampSchema,
    firstEventName: telemetryNameSchema,
    lastEventName: telemetryNameSchema,
    hasErrors: z.boolean(),
  })
  .strict();
const rootTracePageSchema = z
  .object({
    version: z.literal(2),
    items: z.array(rootTraceSummarySchema),
    nextCursor: z.string().min(1).optional(),
    page: z
      .object({
        limit: z.number().int().positive(),
        returnedItems: z.number().int().nonnegative(),
        totalItems: z.number().int().nonnegative(),
        hasMore: z.boolean(),
        order: z.enum(["asc", "desc"]),
      })
      .strict(),
  })
  .strict();
const journaledConfigurationSnapshotSchema = z
  .object({
    version: z.literal(2),
    id: telemetryIdSchema,
    capturedAt: telemetryTimestampSchema,
    component: telemetryNameSchema,
    configurationVersion: z.string().min(1).max(64),
    liveSetId: telemetryEntityIdSchema.optional(),
    liveProjectId: telemetryEntityIdSchema.optional(),
    sessionId: telemetryEntityIdSchema.optional(),
    activeAgentId: telemetryEntityIdSchema.optional(),
    values: sanitizedAttributesSchema,
    sequence: z.number().int().positive(),
    recordedAt: telemetryTimestampSchema,
  })
  .strict();
const configurationSnapshotQuerySchema = z
  .object({
    components: telemetryStringListSchema.optional(),
    liveSetId: telemetryEntityIdSchema.optional(),
    liveProjectId: telemetryEntityIdSchema.optional(),
    sessionId: telemetryEntityIdSchema.optional(),
    activeAgentId: telemetryEntityIdSchema.optional(),
    from: telemetryTimestampSchema.optional(),
    to: telemetryTimestampSchema.optional(),
    cursor: z.string().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(500).default(100),
    order: z.enum(["asc", "desc"]).default("desc"),
  })
  .strict()
  .refine(validHistoryRange, {
    message: "'from' must not be later than 'to'",
    path: ["from"],
  });
const configurationSnapshotPageSchema = z
  .object({
    version: z.literal(2),
    items: z.array(journaledConfigurationSnapshotSchema),
    nextCursor: z.string().min(1).optional(),
    page: z
      .object({
        limit: z.number().int().positive(),
        returnedItems: z.number().int().nonnegative(),
        totalItems: z.number().int().nonnegative(),
        hasMore: z.boolean(),
        order: z.enum(["asc", "desc"]),
      })
      .strict(),
  })
  .strict();
const retentionPolicySchema = z
  .object({
    maxAgeDays: z.number().finite().positive().default(30),
    maxBytes: z
      .number()
      .int()
      .positive()
      .default(250 * 1024 * 1024),
  })
  .strict();
const retentionResultSchema = z
  .object({
    version: z.literal(2),
    deletedEvents: z.number().int().nonnegative(),
    deletedTraces: z.number().int().nonnegative(),
    deletedConfigurationSnapshots: z.number().int().nonnegative(),
    databaseBytes: z.number().int().nonnegative(),
    withinMaxBytes: z.boolean(),
  })
  .strict();
const journalHealthSchema = z
  .object({
    version: z.literal(2),
    status: z.enum(["healthy", "degraded", "closed"]),
    schemaVersion: z.number().int().nonnegative(),
    pendingWrites: z.number().int().nonnegative(),
    persistedEvents: z.number().int().nonnegative(),
    persistedConfigurationSnapshots: z.number().int().nonnegative(),
    rejectedWrites: z.number().int().nonnegative(),
    maxPendingWrites: z.number().int().positive(),
    databaseBytes: z.number().int().nonnegative(),
    oldestEventAt: telemetryTimestampSchema.nullable(),
    newestEventAt: telemetryTimestampSchema.nullable(),
    lastFlushAt: telemetryTimestampSchema.nullable(),
    lastError: z
      .object({
        code: z.enum([
          "closed",
          "conflict",
          "corrupt_database",
          "duplicate",
          "invalid_cursor",
          "invalid_query",
          "io",
          "queue_full",
          "schema_version",
        ]),
        message: z.string().min(1).max(1_024),
        at: telemetryTimestampSchema,
      })
      .strict()
      .nullable(),
    retention: retentionPolicySchema,
  })
  .strict();

export type ApprovalDecision = "approve" | "deny";
export const lifecycleStates = [
  "stopped",
  "starting",
  "ready",
  "degraded",
  "stopping",
  "crashed",
] as const;
export type DesktopLifecycleState = (typeof lifecycleStates)[number];

export const contextChipSchema = z.object({
  id: z.string().min(1).max(512),
  kind: z.enum(["track", "clip", "range", "device", "section"]),
  label: z.string().min(1).max(160),
});
export type ContextChip = z.infer<typeof contextChipSchema>;

export const connectionStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("disconnected") }),
  z.object({ state: z.literal("connecting") }),
  z.object({
    state: z.literal("connected"),
    liveVersion: z.string(),
    remoteScriptVersion: z.string(),
    liveSetId: z.string().min(1),
    liveSetName: z.string().min(1),
    saved: z.boolean(),
    liveProjectId: z.string().min(1).optional(),
    liveProjectName: z.string().min(1).optional(),
  }),
  z.object({
    state: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
]);
export type DesktopConnectionStatus = z.infer<typeof connectionStatusSchema>;

export const trackSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["midi", "audio", "return", "master"]),
  index: z.number().int().nonnegative().optional(),
  color: z.string(),
  volume: z.number().min(0).max(1),
  pan: z.number().min(-1).max(1),
  muted: z.boolean(),
  soloed: z.boolean().optional(),
  armed: z.boolean().optional(),
  groupTrackId: z.string().optional(),
  inputRouting: z.string().max(512).optional(),
  outputRouting: z.string().max(512).optional(),
  devicesTruncated: z.boolean().optional(),
  clips: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      sceneIndex: z.number().int().nonnegative(),
      lengthBeats: z.number().positive(),
      status: z.enum(["playing", "queued", "stopped"]),
    }),
  ),
  devices: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      type: z.string(),
      enabled: z.boolean(),
      parameters: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          value: z.number().min(0).max(1),
          displayValue: z.string(),
        }),
      ),
    }),
  ),
});
export type DesktopTrack = z.infer<typeof trackSchema>;

export const desktopSceneSchema = z.object({
  id: z.string().min(1),
  index: z.number().int().nonnegative(),
  name: z.string().max(512).optional(),
  derived: z.boolean().default(false),
});

export const desktopSessionClipSchema = z.object({
  id: z.string().min(1),
  trackId: z.string().min(1),
  trackIndex: z.number().int().nonnegative(),
  sceneIndex: z.number().int().nonnegative(),
  name: z.string().max(512),
  kind: z.enum(["midi", "audio"]),
  lengthBeats: z.number().positive(),
  noteCount: z.number().int().nonnegative().nullable(),
  muted: z.boolean().nullable().optional(),
  looping: z.boolean().nullable().optional(),
  status: z.enum(["playing", "queued", "stopped"]),
});

export const desktopArrangementClipSchema = z.object({
  id: z.string().min(1),
  trackId: z.string().min(1),
  trackIndex: z.number().int().nonnegative(),
  name: z.string().max(512),
  kind: z.enum(["midi", "audio"]),
  startTime: z.number().nonnegative(),
  endTime: z.number().positive(),
  lengthBeats: z.number().positive(),
  noteCount: z.number().int().nonnegative().nullable(),
  muted: z.boolean().optional(),
  looping: z.boolean().nullable().optional(),
});

export const desktopCuePointSchema = z.object({
  id: z.string().min(1),
  name: z.string().max(512),
  time: z.number().nonnegative(),
});

export const desktopSnapshotDeviceSchema = z.object({
  id: z.string().min(1),
  trackId: z.string().min(1),
  trackIndex: z.number().int().nonnegative(),
  index: z.number().int().nonnegative(),
  name: z.string().max(512),
  className: z.string().max(512),
  classDisplayName: z.string().max(512),
  enabled: z.boolean().nullable(),
  parameterCount: z.number().int().nonnegative(),
  canHaveChains: z.boolean(),
  canHaveDrumPads: z.boolean(),
});

export const liveSetSnapshotSchema = z.object({
  liveSetId: z.string().min(1),
  liveSetName: z.string().min(1),
  liveProjectId: z.string().min(1).optional(),
  liveProjectName: z.string().min(1).optional(),
  tempo: z.number().positive(),
  timeSignature: z.string(),
  capabilities: z.array(z.string().min(1).max(256)).max(256).optional(),
  transport: z
    .object({
      isPlaying: z.boolean(),
      arrangementLoop: z
        .object({
          enabled: z.boolean(),
          start: z.number().nonnegative(),
          length: z.number().positive(),
        })
        .optional(),
    })
    .optional(),
  capturedAt: z.string().datetime({ offset: true }).optional(),
  source: z.enum(["startup", "manual", "internal", "save"]).optional(),
  tracks: z.array(trackSchema).max(1024),
  scenes: z.array(desktopSceneSchema).max(512).optional(),
  sessionClips: z.array(desktopSessionClipSchema).max(4096).optional(),
  arrangementClips: z.array(desktopArrangementClipSchema).max(512).optional(),
  cuePoints: z.array(desktopCuePointSchema).max(512).optional(),
  devices: z.array(desktopSnapshotDeviceSchema).max(2048).optional(),
  completeness: z
    .object({
      truncatedDomains: z.array(z.string().min(1).max(128)).max(16),
      unsupportedDomains: z.array(z.string().min(1).max(128)).max(16),
    })
    .optional(),
});
export type DesktopLiveSetSnapshot = z.infer<typeof liveSetSnapshotSchema>;

export const desktopLiveSetIdentitySchema = z.object({
  liveSetId: z.string().min(1),
  liveSetName: z.string().min(1),
  saved: z.boolean(),
  liveProjectId: z.string().min(1).optional(),
  liveProjectName: z.string().min(1).optional(),
});
export type DesktopLiveSetIdentity = z.infer<
  typeof desktopLiveSetIdentitySchema
>;

export const liveSetTransitionDecisionSchema = z.enum([
  "resume-associated",
  "fork-current",
  "start-fresh",
  "make-current-canonical",
  "keep-existing-canonical",
]);
export type LiveSetTransitionDecision = z.infer<
  typeof liveSetTransitionDecisionSchema
>;

export const pendingLiveSetTransitionSchema = z.object({
  token: z.string().uuid(),
  kind: z.enum(["associated", "unassociated", "first-save-conflict"]),
  liveSet: desktopLiveSetIdentitySchema,
  currentSessionId: z.string().min(1).optional(),
  associatedSession: z
    .object({
      id: z.string().min(1),
      title: z.string().min(1),
      updatedAt: z.string().min(1),
    })
    .optional(),
  decisions: z.array(liveSetTransitionDecisionSchema).min(1),
});
export type PendingLiveSetTransition = z.infer<
  typeof pendingLiveSetTransitionSchema
>;

export const outputDeliveryModeSchema = z.enum([
  "next-prompt",
  "automatic-analysis",
  "automatic-action",
]);
export type OutputDeliveryMode = z.infer<typeof outputDeliveryModeSchema>;

export const desktopOutputAssignmentSchema = outputSubscriptionSchema.extend({
  agentInstanceId: z.string().uuid().optional(),
});
export type DesktopOutputAssignment = z.infer<
  typeof desktopOutputAssignmentSchema
>;

export const desktopOutputConnectionSchema = z.object({
  connectionId: z.string().min(1),
  producerId: z.string().min(1),
  instanceId: z.string().min(1),
  displayName: z.string().min(1),
  signalKind: z.enum(["midi", "audio"]),
  state: z.enum(["connected", "stale", "disconnected"]),
  receiving: z.boolean(),
  lastHeartbeatAt: z.number().int().nonnegative(),
  track: z
    .object({
      id: z.string().optional(),
      index: z.number().int().nonnegative().optional(),
      name: z.string().optional(),
    })
    .optional(),
  device: z
    .object({ id: z.string().optional(), name: z.string().optional() })
    .optional(),
});
export type DesktopOutputConnection = z.infer<
  typeof desktopOutputConnectionSchema
>;

export const latestAcceptedOutputSchema = z.object({
  assignmentId: z.string().min(1),
  producerId: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  capturedAt: z.number().int().nonnegative(),
  summary: z.string().max(2048),
});
export type LatestAcceptedOutput = z.infer<typeof latestAcceptedOutputSchema>;

export const signalServiceStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("disabled"), detail: z.string() }),
  z.object({ state: z.literal("stopped") }),
  z.object({
    state: z.literal("listening"),
    host: z.string(),
    port: z.number().int().min(1).max(65535),
  }),
  z.object({ state: z.literal("error"), detail: z.string() }),
]);
export type SignalServiceStatus = z.infer<typeof signalServiceStatusSchema>;

export const desktopOutputsStateSchema = z.object({
  status: signalServiceStatusSchema,
  connections: z.array(desktopOutputConnectionSchema),
  assignments: z.array(desktopOutputAssignmentSchema),
  latest: z.array(latestAcceptedOutputSchema),
  activeSessionId: z.string().optional(),
});
export type DesktopOutputsState = z.infer<typeof desktopOutputsStateSchema>;

const liveEventLocatorSchema = z.object({
  name: z.string().trim().min(1).max(128),
  occurrence: z.number().int().nonnegative().default(0),
});
const desktopTrackEventTargetSchema = z.object({
  track: liveEventLocatorSchema,
});
const desktopParameterEventTargetSchema = desktopTrackEventTargetSchema.extend({
  device: liveEventLocatorSchema,
  parameter: liveEventLocatorSchema,
});
const desktopLiveEventObservationPolicySchema = z.object({
  minimumNormalizedDelta: z.number().min(0).max(1),
  throttleMs: z.number().int().nonnegative().max(60_000),
});

export const liveEventDefinitionDraftSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("parameter.value_changed"),
      classification: z.literal("continuous"),
      name: z.string().trim().min(1).max(160),
      enabled: z.boolean(),
      target: desktopParameterEventTargetSchema,
      observationPolicy: desktopLiveEventObservationPolicySchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("track.playing_clip_changed"),
      classification: z.literal("discrete"),
      name: z.string().trim().min(1).max(160),
      enabled: z.boolean(),
      target: desktopTrackEventTargetSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("track.triggered_clip_changed"),
      classification: z.literal("discrete"),
      name: z.string().trim().min(1).max(160),
      enabled: z.boolean(),
      target: desktopTrackEventTargetSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("track.recording_state_changed"),
      classification: z.literal("discrete"),
      name: z.string().trim().min(1).max(160),
      enabled: z.boolean(),
      target: desktopTrackEventTargetSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("track.pattern_changed"),
      classification: z.literal("discrete"),
      name: z.string().trim().min(1).max(160),
      enabled: z.boolean(),
      target: desktopTrackEventTargetSchema.extend({
        listenerId: z.string().min(1).max(256),
        deviceReference: z.string().min(1).max(256),
      }),
    })
    .strict(),
]);
export type LiveEventDefinitionDraft = z.infer<
  typeof liveEventDefinitionDraftSchema
>;

export const desktopAgentEventListenerSchema = z.object({
  agentInstanceId: z.string().uuid().optional(),
  agentLabel: z.string().min(1).max(128),
  listener: agentEventListenerSchema,
  preparedContextStatus: z
    .discriminatedUnion("state", [
      z.object({ state: z.literal("unavailable") }),
      z.object({
        state: z.enum(["fresh", "stale"]),
        capturedAt: z.string().datetime(),
        liveSetId: z.string().min(1),
        projectRevision: z.number().int().nonnegative().optional(),
        unresolvedTrackLocators: z.number().int().positive().optional(),
      }),
    ])
    .optional(),
});
export type DesktopAgentEventListener = z.infer<
  typeof desktopAgentEventListenerSchema
>;
export type ListenerSettings = Omit<
  z.infer<(typeof ipcSchemas)["events:assign-listener"]["request"]>,
  "agentInstanceId" | "eventId"
>;
export type ListenerUpdate = Omit<
  z.infer<(typeof ipcSchemas)["events:update-listener"]["request"]>,
  "agentInstanceId" | "eventId"
>;

export const desktopLiveEventStateSchema = z.object({
  definition: liveEventDefinitionSchema,
  resolution: liveEventResolutionSchema,
  latestState: liveEventInitialStateSchema.optional(),
  history: z.array(liveEventOccurrenceSchema),
  listeners: z.array(desktopAgentEventListenerSchema),
});
export type DesktopLiveEventState = z.infer<typeof desktopLiveEventStateSchema>;

const latestMonitorBarSchema = z.object({
  id: z.string().min(1),
  publishedAtMs: z.number().nonnegative(),
  available: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  bar: z.number().int(),
});

const monitorLane = z.array(z.number().min(0).max(1).nullable()).max(16);

export const desktopMonitorSchema = z.object({
  listenerId: z.string().min(1),
  deviceReference: z.string().min(1),
  trackReference: z.string().min(1),
  displayName: z.string().max(128),
  ready: z.boolean(),
  /** False once a device seen this session drops out, e.g. after it failed. */
  connected: z.boolean(),
  armed: z.boolean(),
  /** Armed while Live plays; starts listening at the next stop and play. */
  pending: z.boolean(),
  state: z
    .enum([
      "armed",
      "acquiring",
      "tracking",
      "deviating",
      "uncertain",
      "closed",
    ])
    .nullable(),
  periodBars: z.number().int().positive().nullable(),
  patternVersion: z.number().int().nonnegative().optional(),
  /** Oldest first; changes identify the departing version, fills their first bar. */
  history: z
    .array(
      z.object({
        kind: z.enum(["pattern-established", "pattern-changed", "fill"]),
        bar: z.number().int(),
        patternVersion: z.number().int().positive(),
        periodBars: z.number().int().positive().optional(),
      }),
    )
    .max(16)
    .optional(),
  /** Template phases: attack presence, pitch class C–B, RMS level −60..0 dBFS. */
  pattern: z
    .array(
      z.object({
        rhythm: monitorLane,
        pitch: monitorLane,
        energy: monitorLane,
      }),
    )
    .optional(),
  lastBar: z.number().int().nullable(),
  latest: latestMonitorBarSchema.optional(),
});
export type DesktopMonitor = z.infer<typeof desktopMonitorSchema>;

const monitorInspectionSchema = z.strictObject({
  stateProjection: stateProjectionSchema.optional(),
  sessionId: z.string().min(1),
  listenerId: desktopMonitorSchema.shape.listenerId,
  deviceReference: desktopMonitorSchema.shape.deviceReference,
  trackReference: desktopMonitorSchema.shape.trackReference,
  wire: agentEventListenerSchema.pick({ id: true, eventId: true }).optional(),
});
export type MonitorInspection = z.infer<typeof monitorInspectionSchema>;
const monitorReadoutSchema = z.object({
  previewSource: z.enum(["monitor", "example"]).optional(),
  previews: z
    .array(
      z.object({
        id: z.string(),
        bar: z.number(),
        text: z.string(),
        level: z.number().nullable(),
      }),
    )
    .optional(),
  latest: latestMonitorBarSchema.optional(),
  skippedBars: z.number().int().nonnegative().optional(),
});
export type MonitorReadout = z.infer<typeof monitorReadoutSchema>;

export const desktopMonitorsStateSchema = z.object({
  available: z.boolean(),
  status: z.enum([
    "off",
    "waiting",
    "armed",
    "monitoring",
    "rearming",
    "failed",
  ]),
  listeners: z.array(desktopMonitorSchema).max(256),
  error: z.string().max(1024).optional(),
});
export type DesktopMonitorsState = z.infer<typeof desktopMonitorsStateSchema>;

const scheduledDeliverySchema = z.object({
  id: z.string().uuid(),
  agentInstanceId: z.string().uuid(),
  due: z.number().nonnegative(),
});
export const desktopEventsStateSchema = z.object({
  scheduleStatus: z
    .object({
      elapsedBars: z.number().nonnegative().optional(),
      playing: z.boolean().optional(),
      lanes: z.array(
        z.object({
          id: z.string().uuid(),
          next: z.number().optional(),
          last: z.number().optional(),
          count: z.number().int().nonnegative(),
        }),
      ),
      queued: z.array(scheduledDeliverySchema),
      history: z.array(scheduledDeliverySchema.extend({ outcome: z.string() })),
    })
    .optional(),
  recording: z
    .strictObject({
      active: z.boolean(),
      pending: z.boolean(),
      take: z.number().int().positive().optional(),
      error: z.string().optional(),
    })
    .optional(),
  decisions: z
    .array(
      z.object({
        agentInstanceId: z.string().uuid(),
        agent: decisionViewSchema,
        history: z
          .array(
            decisionViewSchema.shape.decisions.element.pick({
              snapshotId: true,
              bar: true,
              version: true,
              choice: true,
              choiceName: true,
              outcome: true,
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  events: z.array(desktopLiveEventStateSchema),
  monitors: desktopMonitorsStateSchema,
  activeSessionId: z.string().min(1).optional(),
});
export type DesktopEventsState = z.infer<typeof desktopEventsStateSchema>;
export type LiveEventSelection = z.infer<
  typeof inspectEventSelectionResultSchema
>;

export const planSectionSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(80),
  startBar: z.number().int().positive(),
  endBar: z.number().int().positive(),
  tracks: z.array(z.string()),
  status: z.enum(["proposed", "approved", "completed", "partial", "failed"]),
});
export type PlanSection = z.infer<typeof planSectionSchema>;

const approvalArgumentsSchema: z.ZodType<Record<string, unknown>> = z
  .record(z.string().max(256), z.json())
  .refine(
    (value) => JSON.stringify(value).length <= 16_384,
    "Approval arguments must fit the bounded disclosure",
  );
export const approvalToolSchema = z.strictObject({
  name: z.string().min(1).max(128),
  action: z.string().min(1).max(128).optional(),
  arguments: approvalArgumentsSchema,
  argumentsComplete: z.boolean(),
});

export const desktopRecordingInspectionSchema =
  recordingOperationResultSchema.options[0];
export type DesktopRecordingInspection = z.infer<
  typeof desktopRecordingInspectionSchema
>;
export const desktopSessionListeningPreflightSchema =
  sessionListeningPreflightResultSchema;
export type DesktopSessionListeningPreflight = z.infer<
  typeof desktopSessionListeningPreflightSchema
>;

export const approvalSchema = z.object({
  id: z.string(),
  title: z.string(),
  risk: z.enum(["low", "medium", "high"]),
  summary: z.string(),
  changes: z.array(z.string()),
  destructive: z.boolean(),
  tool: approvalToolSchema.optional(),
  subagentLabel: z.string().min(1).max(128).optional(),
});
export type ApprovalRequest = z.infer<typeof approvalSchema>;

export const operationDetailSchema = z.object({
  label: z.string().min(1).max(128),
  value: z.string().max(4_096),
  format: z.enum(["text", "code"]).optional(),
});
export type OperationDetail = z.infer<typeof operationDetailSchema>;

export const operationDisclosureSchema = z.object({
  summary: z.string().max(2_048).optional(),
  details: z.array(operationDetailSchema).max(24).default([]),
});
export type OperationDisclosure = z.infer<typeof operationDisclosureSchema>;

export const operationFailureSchema = z.object({
  source: z.enum(["application_policy", "runtime", "tool", "user"]),
  code: z.string().min(1).max(128),
  message: z.string().min(1).max(2_048),
  recovery: z.string().max(2_048).optional(),
  details: z.array(operationDetailSchema).max(24).default([]),
});
export type OperationFailure = z.infer<typeof operationFailureSchema>;

export const operationSchema = z.object({
  id: z.string(),
  label: z.string(),
  objectTarget: z
    .object({
      kind: z.enum(["clip", "device"]),
      name: z.string(),
      caption: z.string(),
    })
    .optional(),
  toolName: z.string().min(1).max(128).optional(),
  operationDescriptorId: z.string().min(1).max(128).optional(),
  action: z.string().min(1).max(128).optional(),
  subagentLabel: z.string().min(1).max(128).optional(),
  trackReference: z.string().min(1).max(128).optional(),
  status: z.enum(["running", "completed", "partial", "failed", "cancelled"]),
  detail: z.string().optional(),
  request: operationDisclosureSchema.optional(),
  outcome: operationDisclosureSchema
    .extend({ kind: z.enum(["observed", "result"]) })
    .optional(),
  failure: operationFailureSchema.optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  warnings: z.array(z.string()).default([]),
  changed: z.array(z.string()).default([]),
  unchanged: z.array(z.string()).default([]),
  retryable: z.boolean().default(false),
  undoable: z.boolean().default(false),
  timestamp: z.number(),
});
export type OperationView = z.infer<typeof operationSchema>;

export const liveEventTriggerSchema = z.object({
  deliveryId: z.string().min(1).max(4_121),
  occurrenceId: z.string().uuid(),
  eventId: z.string().min(1).max(256),
  listenerId: z.string().min(1).max(4_121),
  agentInstanceId: z.string().uuid(),
  sdkSessionId: z.string().min(1),
  kind: z.string().min(1).max(128),
  sourceTrack: z.string().min(1).max(512),
  state: z.union([liveEventInitialStateSchema, monitorBarTriggerStateSchema]),
  observedAt: z.string().datetime(),
  messagePrefix: z.string().max(4_096).optional(),
  occurrence: z.string().max(12_000),
  summary: z.string().min(1).max(2_048),
  status: z.enum(["queued", "completed", "failed"]),
  updatedAt: z.string().datetime(),
  error: z.string().max(2_048).optional(),
});
export type LiveEventTrigger = z.infer<typeof liveEventTriggerSchema>;
export const MAX_AGENT_TRIGGER_HISTORY = 200;
export const agentModeSchema = z.enum(["interactive", "plan"]);
const messageDeliveryModeSchema = z.enum(["immediate", "enqueue"]);
export type MessageDeliveryMode = z.infer<typeof messageDeliveryModeSchema>;
export const agentPlanExitActionSchema = z.enum(["exit_only", "interactive"]);
export type DesktopAgentMode = z.infer<typeof agentModeSchema>;

export const agentPlanApprovalSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    summary: z.string().max(8_192),
    planContent: z.string().max(100_000),
    planRevision: z.string().regex(/^[a-f0-9]{64}$/u),
    planUpdatedAt: z.string().datetime(),
    recommendedAction: agentPlanExitActionSchema,
    actions: z.array(agentPlanExitActionSchema).min(1).max(2),
  })
  .strict();
export type DesktopAgentPlanApproval = z.infer<typeof agentPlanApprovalSchema>;

export const agentArtifactScopeSchema = z.enum([
  "system",
  "profile",
  "project",
  "live-set",
  "session",
]);
export type DesktopAgentArtifactScope = z.infer<
  typeof agentArtifactScopeSchema
>;
export const agentArtifactKindSchema = z.enum(["memory", "skill"]);
const agentArtifactContentSchema = z.string().max(512 * 1024);
const agentArtifactChangeSchema = z.enum(["added", "modified", "deleted"]);

export const agentArtifactReviewRequestSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    draftId: z.string().min(1).max(256),
    kind: agentArtifactKindSchema,
    summary: z.string().max(2_000),
    revision: z.number().int().min(1),
    scopes: z
      .array(
        z
          .object({
            scope: agentArtifactScopeSchema,
            label: z.string().min(1).max(64),
            meaning: z.string().max(512),
            available: z.boolean(),
            unavailableReason: z.string().max(512).optional(),
            topicCount: z.number().int().min(0).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(5),
    files: z
      .array(
        z
          .object({
            id: z.string().min(1).max(256),
            kind: z.enum(["memory_topic", "skill"]),
            name: z.string().min(1).max(128),
            change: agentArtifactChangeSchema,
            scope: agentArtifactScopeSchema,
            movable: z.boolean(),
            after: agentArtifactContentSchema.nullable(),
            currentByScope: z
              .partialRecord(
                agentArtifactScopeSchema,
                agentArtifactContentSchema,
              )
              .readonly(),
            existingOrigin: z
              .union([agentArtifactScopeSchema, z.literal("bundled")])
              .optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    maxTopicsPerScope: z.number().int().min(1),
  })
  .strict();
export type DesktopAgentArtifactReviewRequest = z.infer<
  typeof agentArtifactReviewRequestSchema
>;
export const agentArtifactReviewOutcomeSchema = z.enum([
  "published",
  "changes_requested",
  "discarded",
  "publish_failed",
  "cancelled",
]);
const agentArtifactPublishedSchema = z
  .array(
    z
      .object({
        scope: agentArtifactScopeSchema,
        path: z.string().min(1).max(4_096),
        change: agentArtifactChangeSchema,
      })
      .strict(),
  )
  .max(100);
export const agentArtifactReviewResultSchema = z
  .object({
    outcome: agentArtifactReviewOutcomeSchema,
    published: agentArtifactPublishedSchema.optional(),
    error: z.string().max(8_192).optional(),
  })
  .strict();
export type DesktopAgentArtifactReviewResult = z.infer<
  typeof agentArtifactReviewResultSchema
>;
export interface DesktopAgentArtifactReviewResolution {
  requestId: string;
  revision: number;
  decision: "approve" | "request_changes" | "discard";
  feedback?: string;
  targets?: { fileId: string; scope: DesktopAgentArtifactScope }[];
}

export const planArtifactSnapshotSchema = z.discriminatedUnion("exists", [
  z
    .object({
      exists: z.literal(false),
      productionSessionId: z.string().min(1).max(4_096),
    })
    .strict(),
  z
    .object({
      exists: z.literal(true),
      productionSessionId: z.string().min(1).max(4_096),
      content: z.string().max(100_000),
      revision: z.string().regex(/^[a-f0-9]{64}$/u),
      updatedAt: z.string().datetime(),
      bytes: z
        .number()
        .int()
        .nonnegative()
        .max(256 * 1024),
    })
    .strict(),
]);
export type DesktopPlanArtifactSnapshot = z.infer<
  typeof planArtifactSnapshotSchema
>;

const elicitationStringFieldSchema = z
  .object({
    type: z.literal("string"),
    title: z.string().max(512).optional(),
    description: z.string().max(2_048).optional(),
    enum: z.array(z.string().max(4_096)).max(100).optional(),
    enumNames: z.array(z.string().max(512)).max(100).optional(),
    oneOf: z
      .array(
        z.object({
          const: z.string().max(4_096),
          title: z.string().max(512),
        }),
      )
      .max(100)
      .optional(),
    allowFreeform: z.boolean().optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().nonnegative().max(100_000).optional(),
    format: z.enum(["email", "uri", "date", "date-time"]).optional(),
    default: z.string().max(100_000).optional(),
  })
  .strict();
const elicitationArrayFieldSchema = z
  .object({
    type: z.literal("array"),
    title: z.string().max(512).optional(),
    description: z.string().max(2_048).optional(),
    minItems: z.number().int().nonnegative().optional(),
    maxItems: z.number().int().nonnegative().max(100).optional(),
    items: z.union([
      z
        .object({
          type: z.literal("string"),
          enum: z.array(z.string().max(4_096)).max(100),
        })
        .strict(),
      z
        .object({
          anyOf: z
            .array(
              z.object({
                const: z.string().max(4_096),
                title: z.string().max(512),
              }),
            )
            .max(100),
        })
        .strict(),
    ]),
    default: z.array(z.string().max(4_096)).max(100).optional(),
  })
  .strict();
const elicitationBooleanFieldSchema = z
  .object({
    type: z.literal("boolean"),
    title: z.string().max(512).optional(),
    description: z.string().max(2_048).optional(),
    default: z.boolean().optional(),
  })
  .strict();
const elicitationNumberFieldSchema = z
  .object({
    type: z.enum(["number", "integer"]),
    title: z.string().max(512).optional(),
    description: z.string().max(2_048).optional(),
    minimum: z.number().finite().optional(),
    maximum: z.number().finite().optional(),
    default: z.number().finite().optional(),
  })
  .strict();
export const agentElicitationRequestSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    message: z.string().min(1).max(8_192),
    properties: z
      .record(
        z.string().min(1).max(256),
        z.union([
          elicitationStringFieldSchema,
          elicitationArrayFieldSchema,
          elicitationBooleanFieldSchema,
          elicitationNumberFieldSchema,
        ]),
      )
      .refine((properties) => Object.keys(properties).length <= 32),
    required: z.array(z.string().min(1).max(256)).max(32),
  })
  .strict();
export type DesktopAgentElicitationRequest = z.infer<
  typeof agentElicitationRequestSchema
>;
export const agentElicitationValueSchema = z.union([
  z.string().max(100_000),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(4_096)).max(100),
]);

const forkedAgentHistoryMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  timestamp: z.string().min(1),
  eventId: z.string().min(1),
  messageId: z.string().min(1).optional(),
  agentMode: agentModeSchema.optional(),
});

const storedDecisionAgent = z.strictObject({
  id: z.string().uuid(),
  version: z.number().int().positive(),
  playbackEnabled: z.boolean().default(true),
  approvedLiveSetId: z.string().min(1).optional(),
  // Retired policy fields must not invalidate the entire saved session list.
  configuration: decisionConfigurationSchema.extend({
    policy: decisionConfigurationSchema.shape.policy.strip(),
  }),
});

export const desktopActiveAgentSchema = activeAgentInstanceSchema.extend({
  decisionAgents: z.array(storedDecisionAgent).optional(),
  chatModel: z
    .object({
      model: z.string().min(1),
      reasoningEffort: agentReasoningEffortSchema.optional(),
    })
    .optional(),
  mode: agentModeSchema.optional(),
  boundTracks: activeAgentInstanceSchema.shape.boundTracks.default([]),
  outputSubscriptions: z.array(desktopOutputAssignmentSchema).default([]),
  forkedHistory: z.array(forkedAgentHistoryMessageSchema).optional(),
  triggerHistory: z
    .array(liveEventTriggerSchema)
    .max(MAX_AGENT_TRIGGER_HISTORY)
    .optional(),
});
export type DesktopActiveAgent = z.infer<typeof desktopActiveAgentSchema>;

export const desktopAgentModelSchema = z
  .object({
    id: z.string().min(1).max(256),
    displayName: z.string().min(1).max(256),
    policyState: z.enum(["enabled", "disabled", "unconfigured"]),
    capabilities: z
      .object({
        vision: z.boolean(),
        reasoningEffort: z.boolean(),
        maxPromptTokens: z.number().int().positive().optional(),
        maxContextWindowTokens: z.number().int().positive().optional(),
      })
      .strict(),
    supportedReasoningEfforts: z.array(z.string().min(1).max(64)).max(16),
    defaultReasoningEffort: z.string().min(1).max(64).optional(),
  })
  .strict();
export type DesktopAgentModel = z.infer<typeof desktopAgentModelSchema>;
export const desktopAgentModelsSchema = z
  .array(desktopAgentModelSchema)
  .max(256);

export const desktopCopilotAuthStatusSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("authenticated"),
      authType: z.enum(["user", "env", "gh-cli", "hmac", "api-key", "token"]),
      host: z.string().url().max(2048).optional(),
      login: z.string().min(1).max(256).optional(),
    })
    .strict(),
  z
    .object({
      state: z.enum([
        "authentication-required",
        "cli-unavailable",
        "credential-invalid-or-expired",
        "entitlement-unavailable",
        "runtime-unavailable",
        "transient-failure",
      ]),
      message: z.string().min(1).max(1024),
    })
    .strict(),
]);
export type DesktopCopilotAuthStatus = z.infer<
  typeof desktopCopilotAuthStatusSchema
>;

export const desktopAgentConversationSettingsSchema = z
  .object({
    model: z.string().trim().min(1).optional(),
    reasoningEffort: agentReasoningEffortSchema.optional(),
  })
  .strict();
export type DesktopAgentConversationSettings = z.infer<
  typeof desktopAgentConversationSettingsSchema
>;

export const autoApprovalTargetSchema = z.union([
  z.literal("all"),
  z.string().uuid(),
]);
export type AutoApprovalTarget = z.infer<typeof autoApprovalTargetSchema>;

export const desktopAgentConfigOverridesSchema =
  activeAgentInstanceSchema.shape.config.partial().strict();
export type DesktopAgentConfigOverrides = z.infer<
  typeof desktopAgentConfigOverridesSchema
>;

export const desktopAgentHistoryMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  timestamp: z.string().min(1),
  eventId: z.string().min(1),
  messageId: z.string().min(1).optional(),
  agentInstanceId: z.string().uuid(),
  sdkSessionId: z.string().min(1).optional(),
  agentMode: agentModeSchema.optional(),
});
export type DesktopAgentHistoryMessage = z.infer<
  typeof desktopAgentHistoryMessageSchema
>;

export const desktopSessionContextStoreReferenceSchema = z
  .object({
    schemaVersion: z.union([z.literal(2), z.literal(3), z.literal(4)]),
    relativePath: z.literal("context/entity-context.sqlite"),
    kinds: z
      .array(
        z.union([
          audioObservationKindSchema,
          z.literal("metric-record-stream-context/v1"),
        ]),
      )
      .min(1)
      .max(audioObservationKindSchema.options.length + 1)
      .refine((values) => new Set(values).size === values.length)
      .readonly(),
  })
  .strict()
  .readonly();

export const desktopSessionOwnershipManifestSchema = z
  .object({
    version: z.literal(1),
    appSessionId: z.string().min(1).max(200),
    title: z.string().min(1).max(2000),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
    liveSetId: z.string().min(1).max(200),
    liveSetName: z.string().min(1).max(2000),
    liveProjectId: z.string().min(1).max(200).optional(),
    liveProjectName: z.string().min(1).max(2000).optional(),
    activeAgentIds: z.array(z.string().uuid()).max(64),
    sdkSessionIds: z.array(z.string().min(1).max(200)).max(64),
    contextStore: desktopSessionContextStoreReferenceSchema.optional(),
  })
  .strict()
  .refine(
    (manifest) =>
      new TextEncoder().encode(JSON.stringify(manifest)).byteLength <=
      64 * 1024,
    "Session ownership manifest exceeds its encoded quota",
  );

const previewRequestSchema = z.strictObject({
  sessionId: z.string().min(1),
  selection: projectSelectionSchema,
});
const previewResultSchema = z.strictObject({
  text: z.string().max(16384),
  omittedCount: z.number().int().nonnegative(),
  clipCount: z.number().int().nonnegative(),
  noteCount: z.number().int().nonnegative(),
  status: z.enum(["ready", "partial", "pending"]),
});
export type ProjectPreviewRequest = z.infer<typeof previewRequestSchema>;
export type ProjectPreviewResult = z.infer<typeof previewResultSchema>;

export const scheduledMessageSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(80),
    agentInstanceIds: z
      .array(z.string().uuid())
      .refine((ids) => new Set(ids).size === ids.length),
    everyBars: z.number().int().min(1).max(1024),
    offsetBars: z.number().int().min(1).max(1024).optional(),
    projectSelections: z
      .record(z.string().uuid(), projectSelectionSchema)
      .optional(),
    message: z.string().trim().min(1).max(4096),
    enabled: z.boolean(),
  })
  .strict();
export type ScheduledMessage = z.infer<typeof scheduledMessageSchema>;
const scheduleChangeSchema = z
  .object({
    sessionId: z.string().min(1),
    change: z.union([
      scheduledMessageSchema,
      scheduledMessageSchema.pick({ id: true }),
    ]),
  })
  .strict();
export type ScheduleChange = z.infer<typeof scheduleChangeSchema>;

export const sessionSchema = z
  .object({
    version: z.literal(4),
    id: z.string().min(1),
    title: z.string().min(1),
    createdAt: z.string().max(64).datetime({ offset: true }),
    updatedAt: z.string().min(1),
    liveSetId: z.string().min(1),
    liveSetName: z.string().min(1),
    liveProjectId: z.string().min(1).optional(),
    liveProjectName: z.string().min(1).optional(),
    contextStore: desktopSessionContextStoreReferenceSchema.optional(),
    activeAgents: z.array(desktopActiveAgentSchema).default([]),
    selectedAgentInstanceId: z.string().uuid().optional(),
    productionPlan: z.array(planSectionSchema).default([]),
    outputAssignments: z.array(desktopOutputAssignmentSchema).default([]),
    liveEvents: z
      .array(liveEventDefinitionSchema)
      .max(MAX_LIVE_EVENTS_PER_SESSION)
      .default([]),
    /** The path-derived listener ID alone can be reused by a sibling after a move. */
    scheduledMessages: z.array(scheduledMessageSchema).max(64).optional(),
    armedMonitors: z
      .array(
        desktopMonitorSchema.pick({ listenerId: true, deviceReference: true }),
      )
      .max(256)
      .default([]),
  })
  .superRefine((session, context) => {
    const instanceIds = session.activeAgents.map(({ id }) => id);
    if (new Set(instanceIds).size !== instanceIds.length) {
      context.addIssue({
        code: "custom",
        path: ["activeAgents"],
        message: "Active agent instance IDs must be unique",
      });
    }
    if (
      session.selectedAgentInstanceId !== undefined &&
      !instanceIds.includes(session.selectedAgentInstanceId)
    ) {
      context.addIssue({
        code: "custom",
        path: ["selectedAgentInstanceId"],
        message: "Selected agent instance must belong to the session",
      });
    }
    if (
      session.activeAgents.length > 0 &&
      session.selectedAgentInstanceId === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["selectedAgentInstanceId"],
        message: "A session with active agents must select one",
      });
    }
    const eventIds = session.liveEvents.map(({ id }) => id);
    if (new Set(eventIds).size !== eventIds.length) {
      context.addIssue({
        code: "custom",
        path: ["liveEvents"],
        message: "Live event IDs must be unique",
      });
    }
    const eventIdSet = new Set(eventIds);
    const schedules = session.scheduledMessages ?? [];
    if (
      new Set(schedules.map((source) => source.id)).size !== schedules.length ||
      schedules.some(
        (source) =>
          Object.keys(source.projectSelections ?? {}).some(
            (id) => !source.agentInstanceIds.includes(id),
          ) ||
          source.agentInstanceIds.some(
            (id) => !session.activeAgents.some((agent) => agent.id === id),
          ),
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["scheduledMessages"],
        message: "Schedules must be unique and wired to active agents.",
      });
    }
    const listenerIds = new Set<string>();
    for (const [agentIndex, agent] of session.activeAgents.entries()) {
      for (const [listenerIndex, listener] of agent.eventListeners.entries()) {
        if (listenerIds.has(listener.id)) {
          context.addIssue({
            code: "custom",
            path: [
              "activeAgents",
              agentIndex,
              "eventListeners",
              listenerIndex,
              "id",
            ],
            message: "Agent event listener IDs must be unique",
          });
        }
        listenerIds.add(listener.id);
        if (!eventIdSet.has(listener.eventId)) {
          context.addIssue({
            code: "custom",
            path: [
              "activeAgents",
              agentIndex,
              "eventListeners",
              listenerIndex,
              "eventId",
            ],
            message: "Agent event listeners must reference a session event",
          });
        }
      }
    }
  });
export type DesktopSession = z.infer<typeof sessionSchema>;

export const desktopAutoApprovalUpdateSchema = z.object({
  instances: z.array(desktopActiveAgentSchema),
  session: sessionSchema,
});
export type DesktopAutoApprovalUpdate = z.infer<
  typeof desktopAutoApprovalUpdateSchema
>;

export const preferencesSchema = z.object({
  projectionPresets: z
    .array(
      z.object({ name: z.string().trim().min(1), rows: stateProjectionSchema }),
    )
    .optional(),
  version: z.literal(1).default(1),
  listening: listeningTimingPolicySchema.default(
    DEFAULT_LISTENING_TIMING_POLICY,
  ),
  approvalPolicy: z
    .enum(["always", "risky", "never", "approve-all"])
    .default("risky"),
  abletonPort: z.number().int().min(1).max(65535).default(8765),
  signalPort: z.number().int().min(1).max(65535).default(45832),
  remoteScriptLocation: z.string().default("Auto-detect"),
  loggingLevel: z.enum(["error", "warn", "info", "debug"]).default("info"),
  agentTurnTimeoutMinutes: z.number().int().min(0).max(120).default(0),
  agentReasoningVisibility: z
    .enum(["none", "concise", "detailed"])
    .default("concise"),
  eventHistoryEnabled: z.boolean().default(true),
  eventHistoryRetentionDays: z.number().finite().positive().default(30),
  eventHistoryMaxBytes: z
    .number()
    .int()
    .positive()
    .default(250 * 1024 * 1024),
  eventsViewMode: z.enum(["live", "history"]).default("live"),
  workflowDensity: z.enum(["compact", "comfortable"]).default("comfortable"),
  alwaysOnTop: z.boolean().default(false),
  showAdvancedViews: z.boolean().default(false),
});
export type DesktopPreferences = z.infer<typeof preferencesSchema>;

export const diagnosticCheckSchema = z.object({
  label: z.string(),
  status: z.enum(["pass", "warn", "fail"]),
  detail: z.string(),
});
export type DiagnosticCheck = z.infer<typeof diagnosticCheckSchema>;

export const desktopDiagnosticsReportSchema = z.object({
  checks: z.array(diagnosticCheckSchema),
  storage: z.object({
    version: z.number().int().positive(),
    root: z.string().min(1),
    profile: z.string().min(1),
    profileRoot: z.string().min(1),
    migrationStatus: z.enum(["completed", "not-needed", "failed"]),
  }),
  logging: z.object({
    level: z.enum(["error", "warn", "info", "debug"]),
    fileName: z.string().min(1),
    filePath: z.string().min(1),
    environmentOverride: z.boolean().optional(),
  }),
});
export type DesktopDiagnosticsReport = z.infer<
  typeof desktopDiagnosticsReportSchema
>;

const desktopTrackScopeSelectorSchema = z.object({
  track: z.object({
    name: z.string().min(1),
    occurrence: z.number().int().nonnegative(),
  }),
});

export const desktopAgentDefinitionSchema = z.object({
  version: z.literal(2).optional(),
  name: z.string().min(1),
  label: z.string().trim().min(1).max(128).optional(),
  description: z.string().min(1),
  systemPrompt: z.string().min(1),
  tools: z.array(z.string().min(1)),
  resolvedTools: z.array(z.string().min(1)),
  resolvedOperations: z.array(z.string().min(1)).optional(),
  explicitCompatibilityAliases: z.array(z.string().min(1)).optional(),
  editScope: z.array(
    z.union([z.literal("session"), desktopTrackScopeSelectorSchema]),
  ),
  skills: z.array(z.string().min(1)),
  model: z.string().trim().min(1).max(256).nullable().optional(),
  reasoningEffort: agentReasoningEffortSchema.nullable().optional(),
  autoApprove: z.boolean().optional(),
  delegatable: z.boolean().optional(),
  hideResultFromParent: z.boolean().optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/u),
  origin: z
    .enum(["bundled", "system", "profile", "project", "session"])
    .optional(),
  inherited: z.boolean().optional(),
  overrides: z
    .array(z.enum(["bundled", "system", "profile", "project", "session"]))
    .optional(),
  sourceFile: z.string().min(1),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type DesktopAgentDefinition = z.infer<
  typeof desktopAgentDefinitionSchema
>;

export const desktopAgentCatalogSchema = z.object({
  sessionId: z.string().min(1).max(128).optional(),
  revision: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  definitions: z.array(desktopAgentDefinitionSchema).default([]),
  skills: z
    .array(
      z.object({
        name: z.string().min(1),
        description: z.string().min(1),
        argumentHint: z.string().min(1).max(160).optional(),
        programs: z.array(z.string().min(1)).optional(),
        origin: z
          .enum(["bundled", "system", "profile", "project", "session"])
          .optional(),
        inherited: z.boolean().optional(),
        overrides: z
          .array(z.enum(["bundled", "system", "profile", "project", "session"]))
          .optional(),
        sourceFile: z.string().min(1),
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
      }),
    )
    .default([]),
  diagnostics: z
    .array(
      z.object({
        sourceFile: z.string().min(1),
        code: z.string().min(1),
        message: z.string().min(1),
      }),
    )
    .default([]),
});
export type DesktopAgentCatalog = z.infer<typeof desktopAgentCatalogSchema>;

export const desktopSkillDocumentSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
    description: z.string().trim().min(1).max(512),
    body: z
      .string()
      .trim()
      .min(1)
      .max(512 * 1024),
    origin: z.enum(["bundled", "system", "profile", "project", "session"]),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export type DesktopSkillDocument = z.infer<typeof desktopSkillDocumentSchema>;

export const desktopMemoryDocumentSchema = z
  .object({
    name: z.string().min(1).max(128),
    description: z.string().max(2_048),
    content: z.string().max(64 * 1024),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export type DesktopMemoryDocument = z.infer<typeof desktopMemoryDocumentSchema>;

export const desktopArtifactKindSchema = z.enum(["agent", "skill", "memory"]);
export type DesktopArtifactKind = z.infer<typeof desktopArtifactKindSchema>;

export const desktopArtifactScopeSchema = z.enum([
  "system",
  "profile",
  "project",
  "session",
]);
export type DesktopArtifactScope = z.infer<typeof desktopArtifactScopeSchema>;

export const desktopArtifactOriginSchema = z.enum([
  "bundled",
  "system",
  "profile",
  "project",
  "session",
]);
export type DesktopArtifactOrigin = z.infer<typeof desktopArtifactOriginSchema>;

export const desktopScopedArtifactSchema = z
  .object({
    kind: desktopArtifactKindSchema,
    name: z.string().min(1).max(128),
    description: z.string().max(2_048).default(""),
    scope: desktopArtifactScopeSchema,
    origin: desktopArtifactOriginSchema,
    state: z.enum(["local", "inherited", "overridden", "disabled"]),
    sourceFile: z.string().min(1).max(512),
    fingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    profile: z.string().min(1).max(64).optional(),
    liveProjectId: z.string().min(1).max(512).optional(),
    liveSetId: z.string().min(1).max(512).optional(),
    sessionId: z.string().min(1).max(4_096).optional(),
    overriddenOrigins: z.array(desktopArtifactOriginSchema).max(5).default([]),
    diagnostics: z.array(z.string().max(2_048)).max(20).default([]),
  })
  .strict();
export type DesktopScopedArtifact = z.infer<typeof desktopScopedArtifactSchema>;

export const desktopProfileSessionSummarySchema = z
  .object({
    id: z.string().min(1).max(4_096),
    title: z.string().min(1).max(512),
    liveSetId: z.string().min(1).max(512),
    liveSetName: z.string().min(1).max(512),
    liveProjectId: z.string().min(1).max(512).optional(),
    liveProjectName: z.string().min(1).max(512).optional(),
    createdAt: z.string().datetime({ offset: true }),
    active: z.boolean(),
    canonical: z.boolean().default(false),
    persisted: z.boolean().optional(),
  })
  .strict();
export type DesktopProfileSessionSummary = z.infer<
  typeof desktopProfileSessionSummarySchema
>;

export const desktopProfileLiveSetSummarySchema = z
  .object({
    id: z.string().min(1).max(512),
    name: z.string().min(1).max(512),
    saved: z.boolean(),
    sessions: z.array(desktopProfileSessionSummarySchema).max(10_000),
  })
  .strict();
export type DesktopProfileLiveSetSummary = z.infer<
  typeof desktopProfileLiveSetSummarySchema
>;

export const desktopProfileLiveProjectSummarySchema = z
  .object({
    id: z.string().min(1).max(512),
    name: z.string().min(1).max(512),
    active: z.boolean(),
    liveSets: z.array(desktopProfileLiveSetSummarySchema).max(10_000),
  })
  .strict();
export type DesktopProfileLiveProjectSummary = z.infer<
  typeof desktopProfileLiveProjectSummarySchema
>;

export const desktopProfileSummarySchema = z
  .object({
    name: z.string().min(1).max(64),
    active: z.boolean(),
    reserved: z.boolean(),
    sessionCount: z.number().int().nonnegative(),
    sessions: z.array(desktopProfileSessionSummarySchema).max(10_000),
    liveProjects: z.array(desktopProfileLiveProjectSummarySchema).max(256),
    unassignedLiveSets: z.array(desktopProfileLiveSetSummarySchema).max(10_000),
  })
  .strict();
export type DesktopProfileSummary = z.infer<typeof desktopProfileSummarySchema>;

export const desktopProfileStatusSchema = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/u),
    activeProfile: z.string().min(1).max(64),
    activeSessionId: z.string().min(1).optional(),
    switchingDisabledReason: z.string().max(2_048).optional(),
    profiles: z
      .array(
        z
          .object({
            name: z.string().min(1).max(64),
            active: z.boolean(),
            reserved: z.boolean(),
          })
          .strict(),
      )
      .max(128),
  })
  .strict();
export type DesktopProfileStatus = z.infer<typeof desktopProfileStatusSchema>;

export const desktopProfileManagerSnapshotSchema = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/u),
    activeProfile: z.string().min(1).max(64),
    selectedProfile: z.string().min(1).max(64),
    activeSessionId: z.string().min(1).optional(),
    switchingDisabledReason: z.string().max(2_048).optional(),
    profiles: z.array(desktopProfileSummarySchema).max(128),
    artifacts: z.array(desktopScopedArtifactSchema).max(2_000),
  })
  .strict();
export type DesktopProfileManagerSnapshot = z.infer<
  typeof desktopProfileManagerSnapshotSchema
>;

const desktopSkillMutationResultSchema = z
  .object({
    document: desktopSkillDocumentSchema,
    catalog: desktopAgentCatalogSchema,
    profileSnapshot: desktopProfileManagerSnapshotSchema,
  })
  .strict();

export const desktopArtifactLocationSchema = z
  .object({
    scope: desktopArtifactOriginSchema,
    profile: z.string().min(1).max(64).optional(),
    liveProjectId: z.string().min(1).max(512).optional(),
    liveSetId: z.string().min(1).max(512).optional(),
    sessionId: z.string().min(1).max(4_096).optional(),
  })
  .strict();
export type DesktopArtifactLocation = z.infer<
  typeof desktopArtifactLocationSchema
>;

export const desktopArtifactConflictSchema = z
  .object({
    kind: desktopArtifactKindSchema,
    name: z.string().min(1).max(128),
    sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    destinationFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
    sourceDescription: z.string().max(2_048),
    destinationDescription: z.string().max(2_048),
    suggestedName: z.string().min(1).max(128),
  })
  .strict();
export type DesktopArtifactConflict = z.infer<
  typeof desktopArtifactConflictSchema
>;

export const desktopArtifactMutationResultSchema = z.discriminatedUnion(
  "status",
  [
    z
      .object({
        status: z.literal("completed"),
        snapshot: desktopProfileManagerSnapshotSchema,
      })
      .strict(),
    z
      .object({
        status: z.literal("conflict"),
        conflict: desktopArtifactConflictSchema,
      })
      .strict(),
  ],
);
export type DesktopArtifactMutationResult = z.infer<
  typeof desktopArtifactMutationResultSchema
>;

const profileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/u);

const artifactMutationBaseSchema = z
  .object({
    kind: desktopArtifactKindSchema,
    name: z.string().min(1).max(128),
    source: desktopArtifactLocationSchema,
    destination: desktopArtifactLocationSchema,
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
    conflictResolution: z.enum(["replace", "rename"]).optional(),
    renamedName: z.string().min(1).max(128).optional(),
  })
  .strict();

export const voiceEventSchema = z.object({
  type: z.literal("voice"),
  phase: z.enum([
    "ready",
    "permission",
    "recording",
    "downloading",
    "loading",
    "transcribing",
    "transcript",
    "error",
  ]),
  percent: z.number().int().min(0).max(100).optional(),
  text: z.string(),
});

export const appEventSchema = z.discriminatedUnion("type", [
  voiceEventSchema,
  z.strictObject({
    type: z.literal("listening.changed"),
    page: desktopListeningPageSchema,
  }),
  z.strictObject({
    type: z.literal("listening.reset"),
    reason: z.enum(["shutdown", "session-closed", "ownership-changed"]),
  }),
  z.object({
    type: z.literal("lifecycle.changed"),
    state: z.enum(lifecycleStates),
  }),
  z.object({
    type: z.literal("ableton.connection_changed"),
    status: connectionStatusSchema,
  }),
  z.object({
    type: z.literal("agent.message_delta"),
    messageId: z.string(),
    content: z.string(),
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.message_complete"),
    messageId: z.string(),
    content: z.string(),
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.working_update"),
    messageId: z.string(),
    update: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("model_step"),
        activityId: z.string().uuid(),
        content: z.string(),
        occurredAt: z.string().datetime(),
      }),
      z.object({
        kind: z.literal("started"),
        activityId: z.string().uuid(),
        occurredAt: z.string().datetime(),
      }),
      z.object({
        kind: z.literal("intent"),
        activityId: z.string().uuid(),
        content: z.string().max(16_000),
        subagentId: z.string().min(1).max(256).optional(),
        occurredAt: z.string().datetime(),
      }),
      z.object({
        kind: z.literal("subagent_started"),
        activityId: z.string().uuid(),
        subagentId: z.string().min(1).max(256),
        label: z.string().min(1).max(256),
        executionMode: z.string().min(1).max(64).optional(),
        occurredAt: z.string().datetime(),
      }),
      z.object({
        kind: z.literal("subagent_finished"),
        activityId: z.string().uuid(),
        subagentId: z.string().min(1).max(256),
        outcome: z.enum(["completed", "failed"]),
        detail: z.string().max(16_000).optional(),
        occurredAt: z.string().datetime(),
      }),
      z.object({
        kind: z.literal("reasoning_delta"),
        activityId: z.string().uuid(),
        reasoningId: z.string().min(1).max(256),
        content: z.string().max(16_000),
        occurredAt: z.string().datetime(),
      }),
      z.object({
        kind: z.literal("reasoning_complete"),
        activityId: z.string().uuid(),
        reasoningId: z.string().min(1).max(256),
        content: z.string().max(16_000),
        occurredAt: z.string().datetime(),
      }),
      z.object({
        kind: z.literal("streaming"),
        activityId: z.string().uuid(),
        totalResponseSizeBytes: z.number().int().nonnegative(),
        occurredAt: z.string().datetime(),
      }),
      z.object({
        kind: z.literal("finished"),
        activityId: z.string().uuid(),
        outcome: z.enum(["completed", "failed", "cancelled"]),
        detail: z.string().max(16_000).optional(),
        occurredAt: z.string().datetime(),
      }),
    ]),
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.user_message_submitted"),
    messageId: z.string().uuid(),
    turn: automationTurnLinkSchema.optional(),
    content: z.string().min(1).max(16_000),
    agentInstanceId: z.string().uuid().optional(),
    agentMode: agentModeSchema,
    origin: z.enum(["automation", "schedule"]),
    schedule: z
      .object({
        id: z.string().uuid(),
        name: z.string(),
        due: z.number(),
        runId: z.string(),
      })
      .optional(),
    timestamp: z.number().finite().nonnegative(),
    traceId: z.string().uuid(),
    correlationId: z.string().uuid(),
    causationId: z.string().uuid(),
  }),
  z.object({
    type: z.literal("agent.context_usage_changed"),
    usage: z.strictObject({
      currentTokens: z.number().int().nonnegative().optional(),
      reportedInput: z.boolean().optional(),
      tokenLimit: z.number().int().positive().optional(),
      conversationTokens: z.number().int().nonnegative().optional(),
      systemTokens: z.number().int().nonnegative().optional(),
      toolDefinitionsTokens: z.number().int().nonnegative().optional(),
      compactions: z.number().int().nonnegative(),
      failedCompactions: z.number().int().nonnegative(),
    }),
    agentInstanceId: z.string().uuid(),
    sdkSessionId: z.string().min(1),
  }),
  z.object({
    type: z.literal("agent.mode_changed"),
    mode: agentModeSchema,
    previousMode: agentModeSchema,
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.plan_changed"),
    operation: z.string().min(1).max(256),
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.plan_approval_requested"),
    request: agentPlanApprovalSchema,
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.plan_artifact_changed"),
    artifact: planArtifactSnapshotSchema,
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.plan_approval_completed"),
    requestId: z.string().min(1).max(256),
    approved: z.boolean(),
    selectedAction: agentPlanExitActionSchema.optional(),
    feedback: z.string().max(8_192).optional(),
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.artifact_review_requested"),
    request: agentArtifactReviewRequestSchema,
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.artifact_review_completed"),
    requestId: z.string().min(1).max(256),
    draftId: z.string().min(1).max(256),
    kind: agentArtifactKindSchema,
    outcome: agentArtifactReviewOutcomeSchema,
    feedback: z.string().max(8_192).optional(),
    error: z.string().max(8_192).optional(),
    published: agentArtifactPublishedSchema.optional(),
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.elicitation_requested"),
    request: agentElicitationRequestSchema,
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.elicitation_completed"),
    requestId: z.string().min(1).max(256),
    action: z.enum(["accept", "decline", "cancel"]),
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("operation.changed"),
    operation: operationSchema,
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("agent.instance_changed"),
    instance: desktopActiveAgentSchema,
    change: z.enum([
      "created",
      "renamed",
      "configured",
      "reset",
      "selected",
      "deactivated",
      "lifecycle",
      "session-rotated",
      "conversation-settings-changed",
      "chat-model-changed",
      "mode-changed",
    ]),
  }),
  z.object({
    type: z.literal("agent.live_event_trigger_changed"),
    trigger: liveEventTriggerSchema,
  }),
  z.object({
    type: z.literal("agent.history_hydrated"),
    agentInstanceId: z.string().uuid(),
    sdkSessionId: z.string().min(1).optional(),
    history: z.array(desktopAgentHistoryMessageSchema),
  }),
  z.object({
    type: z.literal("approval.requested"),
    approval: approvalSchema,
    trace: z
      .strictObject({
        traceId: z.string().min(1).max(256),
        correlationId: z.string().min(1).max(256),
        causationId: z.string().min(1).max(256),
      })
      .optional(),
    operationId: z.string().uuid().optional(),
    appSessionId: z.string().uuid().optional(),
    agentInstanceId: z.string().uuid().optional(),
    sdkSessionId: z.string().min(1).max(256).optional(),
  }),
  z.object({
    type: z.literal("live_set.snapshot_changed"),
    snapshot: liveSetSnapshotSchema,
  }),
  z.object({
    type: z.literal("sessions.changed"),
    sessions: z.array(sessionSchema),
    activeSessionId: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal("session.context_restored"),
    session: sessionSchema,
  }),
  z.object({
    type: z.literal("live_set.transition_requested"),
    transition: pendingLiveSetTransitionSchema,
  }),
  z.object({
    type: z.literal("live_set.transition_cleared"),
    token: z.string().uuid(),
  }),
  z.object({
    type: z.literal("preferences.changed"),
    preferences: preferencesSchema,
  }),
  z.object({
    type: z.literal("outputs.changed"),
    outputs: desktopOutputsStateSchema,
  }),
  z.object({
    type: z.literal("events.changed"),
    events: desktopEventsStateSchema,
  }),
  z.object({
    type: z.literal("agents.catalog_changed"),
    catalog: desktopAgentCatalogSchema,
  }),
  z.object({
    type: z.literal("diagnostic"),
    level: z.enum(["info", "warning", "error"]),
    message: z.string(),
  }),
]);
export type DesktopAppEvent = z.infer<typeof appEventSchema>;

const agentIpcSchemas = {
  "app:lifecycle": {
    request: z.object({}),
    response: z.object({
      state: z.enum(lifecycleStates),
    }),
  },
  "agent:send": {
    request: z.object({
      message: z.string().trim().min(1).max(20_000),
      context: z.array(contextChipSchema).max(20),
    }),
    response: z.object({ accepted: z.literal(true), messageId: z.string() }),
  },
  "agent:cancel": {
    request: z.object({}),
    response: z.object({ cancelled: z.boolean() }),
  },
  "agent:create-session": {
    request: z.object({}),
    response: z.object({ sessionId: z.string() }),
  },
  "agent:sessions": {
    request: z.object({}),
    response: z.array(sessionSchema),
  },
  "agent:resume-session": {
    request: z.object({ sessionId: z.string().min(1) }),
    response: z.object({ resumed: z.literal(true) }),
  },
  "agent:close-session": {
    request: z.object({}).strict(),
    response: z.object({ closed: z.literal(true) }).strict(),
  },
  "agents:catalog": {
    request: z.object({}),
    response: desktopAgentCatalogSchema,
  },
  "agents:refresh": {
    request: z.object({}),
    response: desktopAgentCatalogSchema,
  },
  "agents:save-definition": {
    request: z
      .object({
        definition: agentDefinitionSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
        expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: z
      .object({
        catalog: desktopAgentCatalogSchema,
        profileSnapshot: desktopProfileManagerSnapshotSchema,
      })
      .strict(),
  },
  "agents:create-definition": {
    request: z
      .object({
        definition: agentDefinitionSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: z
      .object({
        catalog: desktopAgentCatalogSchema,
        profileSnapshot: desktopProfileManagerSnapshotSchema,
      })
      .strict(),
  },
  "skills:read": {
    request: z.object({ name: skillNameSchema }).strict(),
    response: desktopSkillDocumentSchema,
  },
  "skills:create": {
    request: z
      .object({
        name: skillNameSchema,
        description: z.string().trim().min(1).max(512),
        body: z
          .string()
          .trim()
          .min(1)
          .max(512 * 1024),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopSkillMutationResultSchema,
  },
  "skills:save": {
    request: z
      .object({
        name: skillNameSchema,
        body: z
          .string()
          .trim()
          .min(1)
          .max(512 * 1024),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
        expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopSkillMutationResultSchema,
  },
  "agents:active": {
    request: z.object({}),
    response: z.array(desktopActiveAgentSchema),
  },
  "agents:models": {
    request: z.object({}).strict(),
    response: desktopAgentModelsSchema,
  },
  "agents:current-model": {
    request: z.object({ instanceId: z.string().uuid() }).strict(),
    response: z.string().nullable(),
  },
  "agents:auth-status": {
    request: z.object({}).strict(),
    response: desktopCopilotAuthStatusSchema,
  },
  "agents:auth-refresh": {
    request: z.object({}).strict(),
    response: desktopCopilotAuthStatusSchema,
  },
  "agents:create": {
    request: z.object({ definitionName: z.string().min(1) }).strict(),
    response: desktopActiveAgentSchema,
  },
  "agents:rename": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        label: z.string().trim().min(1).max(128),
      })
      .strict(),
    response: desktopActiveAgentSchema,
  },
  "agents:configure": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        overrides: desktopAgentConfigOverridesSchema,
      })
      .strict(),
    response: desktopActiveAgentSchema,
  },
  "agents:reset": {
    request: z.object({ instanceId: z.string().uuid() }).strict(),
    response: desktopActiveAgentSchema,
  },
  "agents:select": {
    request: z.object({ instanceId: z.string().uuid() }).strict(),
    response: desktopActiveAgentSchema,
  },
  "agents:set-conversation-settings": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        settings: desktopAgentConversationSettingsSchema,
      })
      .strict(),
    response: desktopActiveAgentSchema,
  },
  "agents:set-auto-approval": {
    request: z
      .object({
        target: autoApprovalTargetSchema,
        enabled: z.boolean(),
      })
      .strict(),
    response: desktopAutoApprovalUpdateSchema,
  },
  "agents:set-memory-auto-approval": {
    request: z
      .object({
        target: autoApprovalTargetSchema,
        enabled: z.boolean(),
      })
      .strict(),
    response: desktopAutoApprovalUpdateSchema,
  },
  "agents:deactivate": {
    request: z.object({ instanceId: z.string().uuid() }).strict(),
    response: z.object({ deactivated: z.literal(true) }),
  },
  "agents:history": {
    request: z.object({ instanceId: z.string().uuid() }).strict(),
    response: z.array(desktopAgentHistoryMessageSchema),
  },
  "agents:send": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        message: z.string().trim().min(1).max(20_000),
        context: z.array(contextChipSchema).max(20),
        agentMode: agentModeSchema.optional(),
        targetModel: z.string().trim().min(1).max(256).optional(),
        deliveryMode: messageDeliveryModeSchema.optional(),
      })
      .strict(),
    response: z.object({ accepted: z.literal(true), messageId: z.string() }),
  },
  "agents:stage-model": {
    request: z.strictObject({
      instanceId: z.string().uuid(),
      sdkSessionId: z.string().min(1),
      model: z.string().trim().min(1).max(256).nullable(),
    }),
    response: z.literal(true),
  },
  "agents:set-mode": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        mode: agentModeSchema,
      })
      .strict(),
    response: desktopActiveAgentSchema,
  },
  "agents:resolve-plan": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        requestId: z.string().min(1).max(256),
        approved: z.boolean(),
        planRevision: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
        selectedAction: agentPlanExitActionSchema.optional(),
        feedback: z.string().trim().max(8_192).optional(),
      })
      .strict(),
    response: z.object({ resolved: z.boolean() }),
  },
  "agents:resolve-artifact-review": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        requestId: z.string().min(1).max(256),
        revision: z.number().int().min(1),
        decision: z.enum(["approve", "request_changes", "discard"]),
        feedback: z.string().trim().max(8_192).optional(),
        targets: z
          .array(
            z
              .object({
                fileId: z.string().min(1).max(256),
                scope: agentArtifactScopeSchema,
              })
              .strict(),
          )
          .max(100)
          .optional(),
      })
      .strict(),
    response: agentArtifactReviewResultSchema,
  },
  "agents:read-plan": {
    request: z.object({ instanceId: z.string().uuid() }).strict(),
    response: planArtifactSnapshotSchema,
  },
  "agents:write-plan": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        content: z.string().min(1).max(100_000),
        expectedRevision: z
          .string()
          .regex(/^[a-f0-9]{64}$/u)
          .optional(),
      })
      .strict(),
    response: planArtifactSnapshotSchema,
  },
  "agents:resolve-elicitation": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        requestId: z.string().min(1).max(256),
        action: z.enum(["accept", "decline", "cancel"]),
        content: z
          .record(z.string().min(1).max(256), agentElicitationValueSchema)
          .optional(),
      })
      .strict(),
    response: z.object({ resolved: z.boolean() }),
  },
  "agents:invoke-skill": {
    request: z
      .object({
        instanceId: z.string().uuid(),
        skillName: z.string().min(1),
        request: z.string().max(20_000).default(""),
        context: z.array(contextChipSchema).max(20),
        agentMode: agentModeSchema.optional(),
        targetModel: z.string().trim().min(1).max(256).optional(),
      })
      .strict(),
    response: z.object({ accepted: z.literal(true), messageId: z.string() }),
  },
  "agents:cancel": {
    request: z.strictObject({
      instanceId: z.string().uuid(),
      sessionId: z.string().min(1).max(256).optional(),
      trace: desktopListeningTraceSchema.optional(),
    }),
    response: z.object({ cancelled: z.boolean() }),
  },
} as const;

const appIpcSchemas = {
  "profiles:get": {
    request: z
      .object({ selectedProfile: profileNameSchema.optional() })
      .strict(),
    response: desktopProfileManagerSnapshotSchema,
  },
  "profiles:status": {
    request: z.object({}).strict(),
    response: desktopProfileStatusSchema,
  },
  "profiles:create": {
    request: z
      .object({
        name: profileNameSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopProfileManagerSnapshotSchema,
  },
  "profiles:rename": {
    request: z
      .object({
        name: profileNameSchema,
        newName: profileNameSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopProfileManagerSnapshotSchema,
  },
  "profiles:delete": {
    request: z
      .object({
        name: profileNameSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopProfileManagerSnapshotSchema,
  },
  "profiles:switch": {
    request: z
      .object({
        name: profileNameSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
        closeActiveSession: z.boolean().default(false),
      })
      .strict(),
    response: z.object({ switching: z.literal(true) }).strict(),
  },
  "profiles:copy-artifact": {
    request: artifactMutationBaseSchema,
    response: desktopArtifactMutationResultSchema,
  },
  "profiles:move-artifact": {
    request: artifactMutationBaseSchema,
    response: desktopArtifactMutationResultSchema,
  },
  "profiles:rename-artifact": {
    request: z
      .object({
        kind: desktopArtifactKindSchema,
        name: z.string().min(1).max(128),
        newName: z.string().min(1).max(128),
        location: desktopArtifactLocationSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopProfileManagerSnapshotSchema,
  },
  "profiles:delete-artifact": {
    request: z
      .object({
        kind: desktopArtifactKindSchema,
        name: z.string().min(1).max(128),
        location: desktopArtifactLocationSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopProfileManagerSnapshotSchema,
  },
  "profiles:read-memory": {
    request: z
      .object({
        name: z.string().min(1).max(128),
        location: desktopArtifactLocationSchema,
      })
      .strict(),
    response: desktopMemoryDocumentSchema,
  },
  "profiles:save-memory": {
    request: z
      .object({
        name: z.string().min(1).max(128),
        location: desktopArtifactLocationSchema,
        content: z.string().max(64 * 1024),
        expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopProfileManagerSnapshotSchema,
  },
  "profiles:set-artifact-disabled": {
    request: z
      .object({
        kind: desktopArtifactKindSchema,
        name: z.string().min(1).max(128),
        location: desktopArtifactLocationSchema,
        disabled: z.boolean(),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    response: desktopProfileManagerSnapshotSchema,
  },
  "ableton:connect": {
    request: z.object({}),
    response: connectionStatusSchema,
  },
  "ableton:status": { request: z.object({}), response: connectionStatusSchema },
  "ableton:capabilities": {
    request: z.object({}),
    response: z.array(z.string()),
  },
  "ableton:snapshot": {
    request: z.object({ purpose: z.literal("wiring").optional() }),
    response: liveSetSnapshotSchema,
  },
  "ableton:inspect-session-listening-source": {
    request: inspectSessionListeningSourceParamsSchema,
    response: inspectSessionListeningSourceResultSchema,
  },
  "ableton:inspect-arrangement-listening-source": {
    request: inspectArrangementListeningSourceParamsSchema,
    response: inspectArrangementListeningSourceResultSchema,
  },
  "ableton:inspect-recording": {
    request: z.strictObject({}),
    response: desktopRecordingInspectionSchema,
  },
  "ableton:inspect-session-listening-preflight": {
    request: inspectSessionListeningSourceParamsSchema,
    response: desktopSessionListeningPreflightSchema,
  },
  "diagnostics:get": {
    request: z.object({}),
    response: desktopDiagnosticsReportSchema,
  },
  "diagnostics:reveal-log": {
    request: z.object({}),
    response: z.object({ revealed: z.literal(true) }),
  },
  "diagnostics:export-support-bundle": {
    request: z.object({}),
    response: z.discriminatedUnion("status", [
      z.object({ status: z.literal("cancelled") }),
      z.object({ status: z.literal("saved"), filePath: z.string().min(1) }),
    ]),
  },
  "diagnostics:copy-summary": {
    request: z.object({}),
    response: z.object({ copied: z.literal(true) }),
  },
  "approvals:resolve": {
    request: z.object({
      id: z.string(),
      decision: z.enum(["approve", "deny"]),
    }),
    response: z.object({ resolved: z.boolean() }),
  },
  "preferences:get": { request: z.object({}), response: preferencesSchema },
  "preferences:set": {
    request: preferencesSchema,
    response: preferencesSchema,
  },
  "project:set-context": {
    request: z.object({ context: z.array(contextChipSchema).max(20) }),
    response: z.object({ updated: z.literal(true) }),
  },
  "live-set:resolve-transition": {
    request: z
      .object({
        token: z.string().uuid(),
        decision: liveSetTransitionDecisionSchema,
      })
      .strict(),
    response: z.object({ session: sessionSchema }),
  },
  "plan:update": {
    request: z.object({ sections: z.array(planSectionSchema).max(100) }),
    response: z.object({ updated: z.literal(true) }),
  },
  "operation:retry": {
    request: z.object({ id: z.string() }),
    response: z.object({ accepted: z.boolean() }),
  },
  "operation:undo": {
    request: z.object({ id: z.string() }),
    response: z.object({ accepted: z.boolean() }),
  },
  "entity-context:list": {
    request: desktopContextListRequestSchema,
    response: desktopContextPageSchema,
  },
  "listening:list": {
    request: desktopListeningListRequestSchema,
    response: desktopListeningPageSchema,
  },
  "entity-context:get": {
    request: desktopContextGetRequestSchema,
    response: desktopContextDetailSchema,
  },
  "entity-context:get-metric-capture": {
    request: desktopMetricCaptureGetRequestSchema,
    response: desktopMetricCaptureSchema,
  },
  "entity-context:list-metric-chunks": {
    request: desktopMetricChunksRequestSchema,
    response: desktopMetricChunkPageSchema,
  },
  "outputs:list": {
    request: z.object({}),
    response: desktopOutputsStateSchema,
  },
  "outputs:assign": {
    request: z.object({
      agentInstanceId: z.string().uuid(),
      producerId: z.string().min(1),
    }),
    response: desktopOutputAssignmentSchema,
  },
  "outputs:unassign": {
    request: z.object({
      agentInstanceId: z.string().uuid(),
      producerId: z.string().min(1),
    }),
    response: z.object({ removed: z.boolean() }),
  },
  "outputs:set-enabled": {
    request: z.object({
      agentInstanceId: z.string().uuid(),
      producerId: z.string().min(1),
      enabled: z.boolean(),
    }),
    response: desktopOutputAssignmentSchema,
  },
  "outputs:set-delivery-mode": {
    request: z.object({
      agentInstanceId: z.string().uuid(),
      producerId: z.string().min(1),
      deliveryMode: outputDeliveryModeSchema,
    }),
    response: desktopOutputAssignmentSchema,
  },
  "outputs:set-usage-instruction": {
    request: z.object({
      agentInstanceId: z.string().uuid(),
      producerId: z.string().min(1),
      usageInstruction: z.string().trim().min(1).max(4096),
    }),
    response: desktopOutputAssignmentSchema,
  },
  "outputs:set-processing-policies": {
    request: z.object({
      agentInstanceId: z.string().uuid(),
      producerId: z.string().min(1),
      processingPolicyIds: z.array(z.string().min(1)).max(64),
    }),
    response: desktopOutputAssignmentSchema,
  },
  "events:list": {
    request: z.object({}).strict(),
    response: desktopEventsStateSchema,
  },
  "events:inspect-selection": {
    request: z.object({}).strict(),
    response: inspectEventSelectionResultSchema,
  },
  "events:create": {
    request: z.object({ definition: liveEventDefinitionDraftSchema }).strict(),
    response: liveEventDefinitionSchema,
  },
  "events:update": {
    request: z
      .object({
        eventId: liveEventDefinitionSchema.options[0].shape.id,
        definition: liveEventDefinitionDraftSchema,
      })
      .strict(),
    response: liveEventDefinitionSchema,
  },
  "events:enable": {
    request: z
      .object({ eventId: liveEventDefinitionSchema.options[0].shape.id })
      .strict(),
    response: liveEventDefinitionSchema,
  },
  "events:disable": {
    request: z
      .object({ eventId: liveEventDefinitionSchema.options[0].shape.id })
      .strict(),
    response: liveEventDefinitionSchema,
  },
  "events:delete": {
    request: z
      .object({ eventId: liveEventDefinitionSchema.options[0].shape.id })
      .strict(),
    response: z.object({ removed: z.boolean() }),
  },
  "events:preview-project-context": {
    request: previewRequestSchema,
    response: previewResultSchema,
  },
  "events:schedule": {
    request: scheduleChangeSchema,
    response: z.object({ saved: z.literal(true) }),
  },
  "events:assign-listener": {
    request: z
      .object({
        agentInstanceId: z.string().uuid(),
        eventId: liveEventDefinitionSchema.options[0].shape.id,
        enabled: z.boolean(),
        responseMode: agentEventListenerSchema.shape.responseMode,
        messagePrefix: agentEventListenerSchema.shape.messagePrefix,
        preparedContext: agentEventListenerSchema.shape.preparedContext,
        projectSelection: agentEventListenerSchema.shape.projectSelection,
        when: agentEventListenerSchema.shape.when,
        monitorCadence: agentEventListenerSchema.shape.monitorCadence,
        stateProjection: agentEventListenerSchema.shape.stateProjection,
      })
      .strict(),
    response: desktopAgentEventListenerSchema,
  },
  "events:unassign-listener": {
    request: z
      .object({
        agentInstanceId: z.string().uuid(),
        eventId: liveEventDefinitionSchema.options[0].shape.id,
      })
      .strict(),
    response: z.object({ removed: z.boolean() }),
  },
  "events:update-listener": {
    request: z
      .object({
        agentInstanceId: z.string().uuid(),
        eventId: liveEventDefinitionSchema.options[0].shape.id,
        enabled: z.boolean().optional(),
        responseMode: agentEventListenerSchema.shape.responseMode.optional(),
        messagePrefix: z
          .union([agentEventListenerSchema.shape.messagePrefix, z.null()])
          .optional(),
        preparedContext:
          agentEventListenerSchema.shape.preparedContext.optional(),
        projectSelection:
          agentEventListenerSchema.shape.projectSelection.nullable(),
        when: z
          .union([agentEventListenerSchema.shape.when.unwrap(), z.null()])
          .optional(),
        monitorCadence: agentEventListenerSchema.shape.monitorCadence,
        stateProjection: agentEventListenerSchema.shape.stateProjection,
      })
      .strict()
      .refine(
        (request) =>
          Object.entries(request).some(
            ([key, value]) =>
              key !== "agentInstanceId" &&
              key !== "eventId" &&
              value !== undefined,
          ),
        "At least one listener setting must be provided",
      ),
    response: desktopAgentEventListenerSchema,
  },
  "events:decision-models": {
    request: z.union([
      z.strictObject({ action: z.literal("list") }),
      z.strictObject({
        action: z.enum(["download", "cancel"]),
        model: decisionConfigurationSchema.shape.model,
      }),
    ]),
    response: z.array(
      z.strictObject({
        model: decisionConfigurationSchema.shape.model,
        status: z.enum([
          "available",
          "downloading",
          "verifying",
          "ready",
          "failed",
        ]),
        completed: z.number().nonnegative(),
        total: z.number().positive(),
        error: z.string().optional(),
      }),
    ),
  },
  "events:record-decisions": {
    request: z.strictObject({
      sessionId: z.string().min(1),
      active: z.boolean(),
    }),
    response: desktopEventsStateSchema,
  },
  "events:decision": {
    request: z.strictObject({
      agentInstanceId: z.string().uuid(),
      operation: decisionOperationSchema,
    }),
    response: decisionResultSchema,
  },
  "monitors:inspect": {
    request: monitorInspectionSchema,
    response: monitorReadoutSchema,
  },
  "monitors:refresh": {
    request: z.object({}).strict(),
    response: desktopMonitorsStateSchema,
  },
  "monitors:arm": {
    request: z
      .object({
        listenerIds: z.array(z.string().min(1)).min(1).max(8).optional(),
      })
      .strict(),
    response: desktopMonitorsStateSchema,
  },
  "monitors:disarm": {
    request: z
      .object({
        listenerIds: z.array(z.string().min(1)).min(1).max(8).optional(),
      })
      .strict(),
    response: desktopMonitorsStateSchema,
  },
  "monitors:add": {
    request: z.object({ trackReference: z.string().min(1) }).strict(),
    response: desktopMonitorsStateSchema,
  },
  "event-history:search": {
    request: rootTraceQuerySchema,
    response: rootTracePageSchema,
  },
  "event-history:agent": {
    request: agentHistoryQuerySchema,
    response: agentHistoryPageSchema,
  },
  "event-history:trace": {
    request: z
      .object({
        traceId: telemetryIdSchema,
        cursor: z.string().min(1).max(256).optional(),
        limit: z.number().int().min(1).max(500).default(500),
        order: z.enum(["asc", "desc"]).default("asc"),
      })
      .strict(),
    response: traceEventPageSchema,
  },
  "event-history:configurations": {
    request: configurationSnapshotQuerySchema,
    response: configurationSnapshotPageSchema,
  },
  "event-history:health": {
    request: z.object({}).strict(),
    response: journalHealthSchema,
  },
  "event-history:get-retention": {
    request: z.object({}).strict(),
    response: retentionPolicySchema,
  },
  "event-history:set-retention": {
    request: retentionPolicySchema,
    response: retentionPolicySchema,
  },
  "event-history:prune": {
    request: z.object({}).strict(),
    response: retentionResultSchema,
  },
  "event-history:delete-trace": {
    request: z.object({ traceId: telemetryIdSchema }).strict(),
    response: z
      .object({ deletedEvents: z.number().int().nonnegative() })
      .strict(),
  },
  "event-history:clear": {
    request: z.object({}).strict(),
    response: z
      .object({
        deletedEvents: z.number().int().nonnegative(),
        deletedConfigurationSnapshots: z.number().int().nonnegative(),
      })
      .strict(),
  },
} as const;

export const ipcSchemas: typeof agentIpcSchemas & typeof appIpcSchemas = {
  ...agentIpcSchemas,
  ...appIpcSchemas,
};
export type IpcChannel = keyof typeof ipcSchemas;
export type RequestOf<C extends IpcChannel> = z.infer<
  (typeof ipcSchemas)[C]["request"]
>;
export type RequestInputOf<C extends IpcChannel> = z.input<
  (typeof ipcSchemas)[C]["request"]
>;
export type ResponseOf<C extends IpcChannel> = z.infer<
  (typeof ipcSchemas)[C]["response"]
>;

export interface DesktopApi {
  entityContext: DesktopEntityContextApi;
  listening: DesktopListeningApi;
  lifecycle: {
    get(): Promise<DesktopLifecycleState>;
  };
  agent: {
    send(
      message: string,
      context: ContextChip[],
    ): Promise<{ accepted: true; messageId: string }>;
    cancel(): Promise<{ cancelled: boolean }>;
    createSession(): Promise<string>;
    getSessions(): Promise<DesktopSession[]>;
    resumeSession(sessionId: string): Promise<void>;
    closeSession(): Promise<void>;
  };
  agents: {
    getCatalog(): Promise<DesktopAgentCatalog>;
    refreshCatalog(): Promise<DesktopAgentCatalog>;
    saveDefinition(
      definition: z.infer<typeof agentDefinitionSchema>,
      expectedRevision: string,
      expectedFingerprint: string,
    ): Promise<{
      catalog: DesktopAgentCatalog;
      profileSnapshot: DesktopProfileManagerSnapshot;
    }>;
    createDefinition(
      definition: z.infer<typeof agentDefinitionSchema>,
      expectedRevision: string,
    ): Promise<{
      catalog: DesktopAgentCatalog;
      profileSnapshot: DesktopProfileManagerSnapshot;
    }>;
    listActive(): Promise<DesktopActiveAgent[]>;
    listModels(): Promise<DesktopAgentModel[]>;
    getCurrentModel(instanceId: string): Promise<string | null>;
    getAuthStatus(): Promise<DesktopCopilotAuthStatus>;
    refreshAuthentication(): Promise<DesktopCopilotAuthStatus>;
    create(definitionName: string): Promise<DesktopActiveAgent>;
    rename(instanceId: string, label: string): Promise<DesktopActiveAgent>;
    configure(
      instanceId: string,
      overrides: DesktopAgentConfigOverrides,
    ): Promise<DesktopActiveAgent>;
    reset(instanceId: string): Promise<DesktopActiveAgent>;
    select(instanceId: string): Promise<DesktopActiveAgent>;
    setConversationSettings(
      instanceId: string,
      settings: DesktopAgentConversationSettings,
    ): Promise<DesktopActiveAgent>;
    setAutoApproval(
      target: AutoApprovalTarget,
      enabled: boolean,
    ): Promise<DesktopAutoApprovalUpdate>;
    setMemoryAutoApproval(
      target: AutoApprovalTarget,
      enabled: boolean,
    ): Promise<DesktopAutoApprovalUpdate>;
    deactivate(instanceId: string): Promise<void>;
    hydrateHistory(instanceId: string): Promise<DesktopAgentHistoryMessage[]>;
    send(
      instanceId: string,
      message: string,
      context: ContextChip[],
      agentMode?: AgentMode,
      targetModel?: string,
      deliveryMode?: MessageDeliveryMode,
    ): Promise<{ accepted: true; messageId: string }>;
    stageModel(
      instanceId: string,
      sdkSessionId: string,
      model: string | null,
    ): Promise<true>;
    setMode(
      instanceId: string,
      mode: DesktopAgentMode,
    ): Promise<DesktopActiveAgent>;
    resolvePlan(
      instanceId: string,
      request: {
        requestId: string;
        approved: boolean;
        planRevision?: string;
        selectedAction?: "exit_only" | "interactive";
        feedback?: string;
      },
    ): Promise<boolean>;
    resolveArtifactReview(
      instanceId: string,
      request: DesktopAgentArtifactReviewResolution,
    ): Promise<DesktopAgentArtifactReviewResult>;
    readPlan(instanceId: string): Promise<DesktopPlanArtifactSnapshot>;
    writePlan(
      instanceId: string,
      input: { content: string; expectedRevision?: string },
    ): Promise<DesktopPlanArtifactSnapshot>;
    resolveElicitation(
      instanceId: string,
      request: {
        requestId: string;
        action: "accept" | "decline" | "cancel";
        content?: Readonly<
          Record<string, string | number | boolean | string[]>
        >;
      },
    ): Promise<boolean>;
    invokeSkill(
      instanceId: string,
      skillName: string,
      request: string,
      context: ContextChip[],
      agentMode?: AgentMode,
      targetModel?: string,
    ): Promise<{ accepted: true; messageId: string }>;
    cancel(
      instanceId: string,
      options?: DesktopListeningCancellationOptions,
    ): Promise<{ cancelled: boolean }>;
  };
  skills: {
    read(name: string): Promise<DesktopSkillDocument>;
    create(
      name: string,
      description: string,
      body: string,
      expectedRevision: string,
    ): Promise<{
      document: DesktopSkillDocument;
      catalog: DesktopAgentCatalog;
      profileSnapshot: DesktopProfileManagerSnapshot;
    }>;
    save(
      name: string,
      body: string,
      expectedRevision: string,
      expectedFingerprint: string,
    ): Promise<{
      document: DesktopSkillDocument;
      catalog: DesktopAgentCatalog;
      profileSnapshot: DesktopProfileManagerSnapshot;
    }>;
  };
  profiles: {
    get(selectedProfile?: string): Promise<DesktopProfileManagerSnapshot>;
    status(): Promise<DesktopProfileStatus>;
    create(
      name: string,
      expectedRevision: string,
    ): Promise<DesktopProfileManagerSnapshot>;
    rename(
      name: string,
      newName: string,
      expectedRevision: string,
    ): Promise<DesktopProfileManagerSnapshot>;
    delete(
      name: string,
      expectedRevision: string,
    ): Promise<DesktopProfileManagerSnapshot>;
    switch(
      name: string,
      expectedRevision: string,
      closeActiveSession?: boolean,
    ): Promise<void>;
    copyArtifact(
      request: z.input<typeof artifactMutationBaseSchema>,
    ): Promise<DesktopArtifactMutationResult>;
    moveArtifact(
      request: z.input<typeof artifactMutationBaseSchema>,
    ): Promise<DesktopArtifactMutationResult>;
    renameArtifact(request: {
      kind: DesktopArtifactKind;
      name: string;
      newName: string;
      location: DesktopArtifactLocation;
      expectedRevision: string;
    }): Promise<DesktopProfileManagerSnapshot>;
    deleteArtifact(request: {
      kind: DesktopArtifactKind;
      name: string;
      location: DesktopArtifactLocation;
      expectedRevision: string;
    }): Promise<DesktopProfileManagerSnapshot>;
    setArtifactDisabled(request: {
      kind: DesktopArtifactKind;
      name: string;
      location: DesktopArtifactLocation;
      disabled: boolean;
      expectedRevision: string;
    }): Promise<DesktopProfileManagerSnapshot>;
    readMemory(request: {
      name: string;
      location: DesktopArtifactLocation;
    }): Promise<DesktopMemoryDocument>;
    saveMemory(request: {
      name: string;
      location: DesktopArtifactLocation;
      content: string;
      expectedFingerprint: string;
    }): Promise<DesktopProfileManagerSnapshot>;
  };
  ableton: {
    connect(): Promise<DesktopConnectionStatus>;
    getStatus(): Promise<DesktopConnectionStatus>;
    getCapabilities(): Promise<string[]>;
    requestSnapshot(purpose?: "wiring"): Promise<DesktopLiveSetSnapshot>;
    inspectSessionListeningSource(
      params: InspectSessionListeningSourceParams,
    ): Promise<InspectSessionListeningSourceResult>;
    inspectArrangementListeningSource(
      params: InspectArrangementListeningSourceParams,
    ): Promise<InspectArrangementListeningSourceResult>;
    inspectRecording(): Promise<DesktopRecordingInspection>;
    inspectSessionListeningPreflight(
      params: InspectSessionListeningSourceParams,
    ): Promise<DesktopSessionListeningPreflight>;
  };
  approvals: {
    resolve(id: string, decision: ApprovalDecision): Promise<boolean>;
  };
  diagnostics: {
    get(): Promise<DesktopDiagnosticsReport>;
    revealLog(): Promise<void>;
    exportSupportBundle(): Promise<
      { status: "cancelled" } | { status: "saved"; filePath: string }
    >;
    copySummary(): Promise<void>;
  };
  preferences: {
    get(): Promise<DesktopPreferences>;
    set(value: DesktopPreferences): Promise<DesktopPreferences>;
  };
  project: {
    setContext(context: ContextChip[]): Promise<void>;
  };
  liveSet: {
    resolveTransition(
      token: string,
      decision: LiveSetTransitionDecision,
    ): Promise<DesktopSession>;
  };
  plan: { update(sections: PlanSection[]): Promise<void> };
  operations: {
    retry(id: string): Promise<boolean>;
    undo(id: string): Promise<boolean>;
  };
  outputs: {
    list(): Promise<DesktopOutputsState>;
    assign(
      agentInstanceId: string,
      producerId: string,
    ): Promise<DesktopOutputAssignment>;
    unassign(agentInstanceId: string, producerId: string): Promise<boolean>;
    setEnabled(
      agentInstanceId: string,
      producerId: string,
      enabled: boolean,
    ): Promise<DesktopOutputAssignment>;
    setDeliveryMode(
      agentInstanceId: string,
      producerId: string,
      deliveryMode: OutputDeliveryMode,
    ): Promise<DesktopOutputAssignment>;
    setUsageInstruction(
      agentInstanceId: string,
      producerId: string,
      usageInstruction: string,
    ): Promise<DesktopOutputAssignment>;
    setProcessingPolicies(
      agentInstanceId: string,
      producerId: string,
      processingPolicyIds: string[],
    ): Promise<DesktopOutputAssignment>;
  };
  events: {
    list(): Promise<DesktopEventsState>;
    decisionModels(
      request: RequestOf<"events:decision-models">,
    ): Promise<ResponseOf<"events:decision-models">>;
    recordDecisions(
      sessionId: string,
      active: boolean,
    ): Promise<DesktopEventsState>;
    decision(
      agentInstanceId: string,
      operation: DecisionOperation,
    ): Promise<DecisionResult>;
    inspectSelection(): Promise<LiveEventSelection>;
    create(definition: LiveEventDefinitionDraft): Promise<LiveEventDefinition>;
    update(
      eventId: string,
      definition: LiveEventDefinitionDraft,
    ): Promise<LiveEventDefinition>;
    enable(eventId: string): Promise<LiveEventDefinition>;
    disable(eventId: string): Promise<LiveEventDefinition>;
    delete(eventId: string): Promise<boolean>;
    schedule(request: ScheduleChange): Promise<{ saved: true }>;
    previewProjectContext(
      request: ProjectPreviewRequest,
    ): Promise<ProjectPreviewResult>;
    assignListener(
      agentInstanceId: string,
      eventId: string,
      settings: ListenerSettings,
    ): Promise<DesktopAgentEventListener>;
    unassignListener(
      agentInstanceId: string,
      eventId: string,
    ): Promise<boolean>;
    updateListener(
      agentInstanceId: string,
      eventId: string,
      settings: ListenerUpdate,
    ): Promise<DesktopAgentEventListener>;
    subscribe(handler: (event: DesktopAppEvent) => void): () => void;
  };
  monitors: {
    inspect(target: MonitorInspection): Promise<MonitorReadout>;
    refresh(): Promise<DesktopMonitorsState>;
    arm(listenerIds?: string[]): Promise<DesktopMonitorsState>;
    disarm(listenerIds?: string[]): Promise<DesktopMonitorsState>;
    add(trackReference: string): Promise<DesktopMonitorsState>;
  };
  eventHistory: {
    agent(query?: AgentHistoryQuery): Promise<AgentHistoryPage>;
    search(query?: RootTraceQuery): Promise<RootTracePage>;
    trace(
      traceId: string,
      options?: { cursor?: string; limit?: number; order?: "asc" | "desc" },
    ): Promise<EventTracePage>;
    configurations(
      query?: ConfigurationSnapshotQuery,
    ): Promise<ConfigurationSnapshotPage>;
    health(): Promise<JournalHealth>;
    getRetention(): Promise<RetentionPolicy>;
    setRetention(policy: RetentionPolicy): Promise<RetentionPolicy>;
    prune(): Promise<RetentionResult>;
    deleteTrace(traceId: string): Promise<number>;
    clear(): Promise<{
      deletedEvents: number;
      deletedConfigurationSnapshots: number;
    }>;
  };
}

export type EventTracePage = TelemetryEventPage & {
  trace: NonNullable<TelemetryEventPage["trace"]>;
};

export type {
  ConfigurationSnapshotPage,
  ConfigurationSnapshotQuery,
  JournalHealth,
  RetentionPolicy,
  RetentionResult,
  RootTracePage,
  RootTraceQuery,
  TelemetryEventPage,
};
