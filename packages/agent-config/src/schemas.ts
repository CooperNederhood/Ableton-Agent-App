import { z } from "zod";
import { stateProjectionSchema } from "./state-projection.js";
export * from "./state-projection.js";

import {
  listeningFeatureTypeSchema,
  trackTargetSchema,
  liveEventIdSchema,
  liveEventInitialStateSchema,
  liveEventInvalidationSchema,
  liveEventOccurrenceSchema,
  MAX_LIVE_EVENT_OCCURRENCE_BYTES,
  monitoringEpisodeKindSchema,
  parameterInitialStateSchema,
  patternInitialStateSchema,
  parameterValueStateSchema,
  playingClipInitialStateSchema,
  playingClipStateSchema,
  recordingInitialStateSchema,
  recordingStateSchema,
  triggeredClipInitialStateSchema,
  triggeredClipStateSchema,
} from "@ableton-agent/protocol";

export {
  liveEventIdSchema,
  liveEventInitialStateSchema,
  liveEventInvalidationSchema,
  liveEventOccurrenceSchema,
  MAX_LIVE_EVENT_OCCURRENCE_BYTES,
  monitoringEpisodeKindSchema,
  parameterValueStateSchema,
  playingClipStateSchema,
  recordingStateSchema,
  triggeredClipStateSchema,
};
export type LiveEventInitialState = z.infer<typeof liveEventInitialStateSchema>;
export type {
  LiveEventInvalidationPayload as LiveEventInvalidation,
  LiveEventOccurrencePayload as LiveEventOccurrence,
} from "@ableton-agent/protocol";

/** Producer/component limit shared with canonical signal-routing assignments. */
export const MAX_AGENT_ASSIGNMENT_COMPONENT_LENGTH = 256;
/** Maximum canonical encoded assignment ID length supported by signal routing. */
export const MAX_AGENT_ASSIGNMENT_ID_LENGTH = 4_121;
export const MAX_LIVE_EVENTS_PER_SESSION = 256;
export const MAX_EVENT_LISTENERS_PER_AGENT = 256;
export const MAX_LIVE_EVENT_MESSAGE_PREFIX_LENGTH = 2_048;
export const MAX_LIVE_EVENT_HISTORY_LENGTH = 100;
export const MAX_PREPARED_CONTEXT_TRACKS = 128;

const producerIdSchema = z
  .string()
  .min(1)
  .max(MAX_AGENT_ASSIGNMENT_COMPONENT_LENGTH);
const assignmentIdSchema = z
  .string()
  .min(1)
  .max(MAX_AGENT_ASSIGNMENT_ID_LENGTH);
export const agentEventListenerIdSchema = z
  .string()
  .regex(
    /^event-listener\.[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu,
  );

const namedLocatorSchema = z.object({
  name: z.string().trim().min(1).max(128),
  occurrence: z.number().int().nonnegative().default(0),
});

const preparedContextBase = {
  includeSessionClips: z.boolean().default(true),
};

export const preparedContextConfigurationSchema = z.discriminatedUnion(
  "scope",
  [
    z.object({
      ...preparedContextBase,
      scope: z.literal("whole-session"),
    }),
    z.object({
      ...preparedContextBase,
      scope: z.literal("selected-tracks"),
      tracks: z
        .array(z.object({ track: namedLocatorSchema }))
        .min(1)
        .max(MAX_PREPARED_CONTEXT_TRACKS)
        .superRefine((tracks, context) => {
          const keys = tracks.map(
            ({ track }) => `${track.name}\u0000${track.occurrence}`,
          );
          if (new Set(keys).size !== keys.length) {
            context.addIssue({
              code: "custom",
              message: "Prepared context track selectors must be unique",
            });
          }
        }),
    }),
  ],
);
export type PreparedContextConfiguration = z.infer<
  typeof preparedContextConfigurationSchema
>;

export const DEFAULT_PREPARED_CONTEXT: PreparedContextConfiguration = {
  scope: "whole-session",
  includeSessionClips: true,
};

export function resolvePreparedContextConfiguration(
  configuration: PreparedContextConfiguration | undefined,
): PreparedContextConfiguration {
  return configuration ?? DEFAULT_PREPARED_CONTEXT;
}

const liveEventDefinitionBase = {
  id: liveEventIdSchema,
  name: z.string().trim().min(1).max(160),
  projectId: z.string().min(1),
  enabled: z.boolean(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
};

const trackEventTargetSchema = z.object({
  track: namedLocatorSchema,
});

const parameterEventTargetSchema = trackEventTargetSchema.extend({
  device: namedLocatorSchema,
  parameter: namedLocatorSchema,
});

const observationPolicySchema = z.object({
  minimumNormalizedDelta: z.number().min(0).max(1),
  throttleMs: z.number().int().nonnegative().max(60_000),
});

const trackDisplayMetadataSchema = z.object({
  name: z.string().min(1).max(128),
  color: z.string().max(64).optional(),
});

export const liveEventResolutionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("unresolved"),
    reason: z.enum([
      "not-connected",
      "project-mismatch",
      "missing",
      "ambiguous",
    ]),
    detail: z.string().max(512).optional(),
  }),
  z.object({
    status: z.literal("resolved"),
    projectId: z.string().min(1),
    trackReference: z.string().uuid(),
    deviceReference: z.string().uuid().optional(),
    parameterReference: z.string().uuid().optional(),
    track: trackDisplayMetadataSchema,
  }),
  z.object({
    status: z.literal("invalidated"),
    reason: z.enum([
      "target-deleted",
      "target-replaced",
      "project-changed",
      "subscription-cleared",
      "unknown",
    ]),
    detail: z.string().max(512).optional(),
  }),
]);
export type LiveEventResolution = z.infer<typeof liveEventResolutionSchema>;

export const liveEventDefinitionSchema = z.discriminatedUnion("kind", [
  z.object({
    ...liveEventDefinitionBase,
    kind: z.literal("parameter.value_changed"),
    classification: z.literal("continuous"),
    target: parameterEventTargetSchema,
    observationPolicy: observationPolicySchema,
    resolution: liveEventResolutionSchema.optional(),
    initialState: parameterInitialStateSchema.optional(),
  }),
  z.object({
    ...liveEventDefinitionBase,
    kind: z.literal("track.playing_clip_changed"),
    classification: z.literal("discrete"),
    target: trackEventTargetSchema,
    resolution: liveEventResolutionSchema.optional(),
    initialState: playingClipInitialStateSchema.optional(),
  }),
  z.object({
    ...liveEventDefinitionBase,
    kind: z.literal("track.triggered_clip_changed"),
    classification: z.literal("discrete"),
    target: trackEventTargetSchema,
    resolution: liveEventResolutionSchema.optional(),
    initialState: triggeredClipInitialStateSchema.optional(),
  }),
  z.object({
    ...liveEventDefinitionBase,
    kind: z.literal("track.recording_state_changed"),
    classification: z.literal("discrete"),
    target: trackEventTargetSchema,
    resolution: liveEventResolutionSchema.optional(),
    initialState: recordingInitialStateSchema.optional(),
  }),
  z.object({
    ...liveEventDefinitionBase,
    kind: z.literal("track.pattern_changed"),
    classification: z.literal("discrete"),
    target: trackEventTargetSchema.extend({
      listenerId: z.string().min(1).max(256),
      deviceReference: z.string().min(1).max(256),
    }),
    resolution: liveEventResolutionSchema.optional(),
    initialState: patternInitialStateSchema.optional(),
  }),
]);
export type LiveEventDefinition = z.infer<typeof liveEventDefinitionSchema>;

export const monitorBarTriggerStateSchema = z.object({
  kind: z.literal("monitor.bar"),
  state: z.object({
    bar: z.number().int(),
    snapshotId: z.string().min(1),
    passId: z.string().min(1),
  }),
});

export const projectSelectionSchema = z
  .array(
    z
      .strictObject({
        trackReference: z.string().uuid(),
        mode: z.enum(["all", "playing", "specific"]),
        clipReferences: z
          .array(z.string().uuid())
          .min(1)
          .refine((ids) => new Set(ids).size === ids.length)
          .optional(),
      })
      .refine(
        (rule) =>
          (rule.mode === "specific") === (rule.clipReferences !== undefined),
        "Select clips only for specific mode",
      ),
  )
  .refine(
    (rules) =>
      new Set(rules.map((rule) => rule.trackReference)).size === rules.length,
    "Choose each track once",
  );
export type ProjectSelection = z.infer<typeof projectSelectionSchema>;

export const agentEventListenerSchema = z.object({
  id: agentEventListenerIdSchema,
  eventId: liveEventIdSchema,
  enabled: z.boolean(),
  responseMode: z.enum(["next-prompt", "automatic"]),
  messagePrefix: z
    .string()
    .trim()
    .min(1)
    .max(MAX_LIVE_EVENT_MESSAGE_PREFIX_LENGTH)
    .optional(),
  preparedContext: preparedContextConfigurationSchema.optional(),
  projectSelection: projectSelectionSchema.optional(),
  /** Monitor episodes that wake this listener; omitted means every change. */
  when: z.array(monitoringEpisodeKindSchema).min(1).max(5).optional(),
  monitorCadence: z.enum(["changes", "every-bar"]).optional(),
  stateProjection: stateProjectionSchema.optional(),
});
export type AgentEventListener = z.infer<typeof agentEventListenerSchema>;

export const agentReasoningEffortSchema = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type AgentReasoningEffort = z.infer<typeof agentReasoningEffortSchema>;

export const agentDefinitionNameSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,63}$/u,
    "Agent names must be lowercase identifiers using letters, numbers, and hyphens",
  );

export const skillNameSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,63}$/u,
    "Skill names must be lowercase identifiers using letters, numbers, and hyphens",
  );

export const toolPatternSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.*:-]+$/u, "Invalid tool pattern");

export const trackScopeSelectorSchema = z.object({
  track: z.object({
    name: z.string().trim().min(1).max(128),
    occurrence: z.number().int().nonnegative().default(0),
  }),
});
export type TrackScopeSelector = z.infer<typeof trackScopeSelectorSchema>;

export const editScopeEntrySchema = z.union([
  z.literal("session"),
  trackScopeSelectorSchema,
]);
export type EditScopeEntry = z.infer<typeof editScopeEntrySchema>;

export const editScopeSchema = z
  .array(editScopeEntrySchema)
  .min(1)
  .max(128)
  .superRefine((entries, context) => {
    const hasSession = entries.includes("session");
    if (hasSession && entries.length !== 1) {
      context.addIssue({
        code: "custom",
        message: "Session scope cannot be combined with track scopes",
      });
    }
    const selectors = entries.filter(
      (entry): entry is TrackScopeSelector => entry !== "session",
    );
    const keys = selectors.map(
      ({ track }) => `${track.name}\u0000${track.occurrence}`,
    );
    if (new Set(keys).size !== keys.length) {
      context.addIssue({
        code: "custom",
        message: "Track scope selectors must be unique",
      });
    }
  });

const agentDefinitionCoreSchema = z.object({
  name: agentDefinitionNameSchema,
  description: z.string().trim().min(1).max(512),
  systemPrompt: z.string().trim().min(1).max(64_000),
  tools: z.array(toolPatternSchema).min(1).max(256),
  editScope: editScopeSchema,
  skills: z.array(skillNameSchema).max(128),
});

const versionOneAgentDefinitionSchema = agentDefinitionCoreSchema.extend({
  version: z.literal(1),
});

export const AGENT_COLOR_PALETTE = [
  "#ffa529",
  "#ff5f8a",
  "#7ddc5a",
  "#d47fd4",
  "#e0e05a",
  "#8fd6ff",
] as const;

const BUNDLED_AGENT_COLORS: Readonly<Record<string, string>> = {
  default: "#ffa529",
  mix: "#ff5f8a",
  sound: "#7ddc5a",
  arrange: "#d47fd4",
  compose: "#e0e05a",
};

export const agentColorSchema = z
  .string()
  .regex(/^#[0-9a-f]{6}$/u, "Agent color must be a lowercase #rrggbb hex");

/** Color shown for an agent that has not picked one: stable per name. */
export function defaultAgentColor(name: string): string {
  const bundled = BUNDLED_AGENT_COLORS[name];
  if (bundled !== undefined) return bundled;
  let hash = 0;
  for (const character of name) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return AGENT_COLOR_PALETTE[hash % AGENT_COLOR_PALETTE.length]!;
}

export const currentAgentDefinitionSchema = agentDefinitionCoreSchema.extend({
  version: z.literal(2),
  label: z.string().trim().min(1).max(128),
  color: agentColorSchema.optional(),
  model: z.string().trim().min(1).max(256).nullable(),
  reasoningEffort: agentReasoningEffortSchema.nullable(),
  autoApprove: z.boolean(),
  delegatable: z.boolean().default(false),
  /** As a sub-agent, its final reply reaches the parent only as a fixed confirmation. */
  hideResultFromParent: z.boolean().default(false),
});
export type CurrentAgentDefinition = z.infer<
  typeof currentAgentDefinitionSchema
>;

export function defaultAgentDefinitionLabel(name: string): string {
  return name === "default"
    ? "Default"
    : `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}`;
}

export const agentDefinitionSchema = z
  .union([versionOneAgentDefinitionSchema, currentAgentDefinitionSchema])
  .transform((definition): CurrentAgentDefinition =>
    definition.version === 2
      ? definition
      : {
          ...definition,
          version: 2,
          label: defaultAgentDefinitionLabel(definition.name),
          model: null,
          reasoningEffort: null,
          autoApprove: false,
          delegatable: false,
          hideResultFromParent: false,
        },
  );
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;

export const skillMetadataSchema = z.object({
  name: skillNameSchema,
  description: z.string().trim().min(1).max(512),
  "argument-hint": z.string().trim().min(1).max(160).optional(),
});
export type SkillMetadata = z.infer<typeof skillMetadataSchema>;

export const definitionDiagnosticSchema = z.object({
  sourcePath: z.string().min(1),
  code: z.enum([
    "read_failed",
    "file_too_large",
    "invalid_yaml",
    "invalid_definition",
    "duplicate_agent",
    "invalid_skill",
    "duplicate_skill",
    "unknown_skill",
    "unmatched_tool_pattern",
  ]),
  message: z.string().min(1),
});
export type DefinitionDiagnostic = z.infer<typeof definitionDiagnosticSchema>;

export const boundTrackScopeSchema = z.object({
  selector: trackScopeSelectorSchema,
  projectId: z.string().min(1),
  trackReference: z.string().uuid(),
  trackIndex: z.number().int().nonnegative(),
  expectedName: z.string().min(1),
});
export type BoundTrackScope = z.infer<typeof boundTrackScopeSchema>;

export const outputSubscriptionSchema = z.object({
  assignmentId: assignmentIdSchema,
  producerId: producerIdSchema,
  enabled: z.boolean(),
  deliveryMode: z.enum([
    "next-prompt",
    "automatic-analysis",
    "automatic-action",
  ]),
  usageInstruction: z.string().min(1).max(4096),
  processingPolicyIds: z.array(z.string().min(1)).max(64),
});
export type OutputSubscription = z.infer<typeof outputSubscriptionSchema>;

export const activeAgentConfigSchema = agentDefinitionCoreSchema
  .omit({ name: true })
  .extend({
    resolvedTools: z.array(z.string().min(1)).max(256),
    resolvedOperations: z.array(z.string().min(1)).max(512).optional(),
  });
export type ActiveAgentConfig = z.infer<typeof activeAgentConfigSchema>;

export const activeAgentInstanceSchema = z.object({
  id: z.string().uuid(),
  definitionName: agentDefinitionNameSchema,
  definitionFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  label: z.string().trim().min(1).max(128),
  autoApprove: z.boolean().default(false),
  autoApproveMemory: z.boolean().optional(),
  model: z.string().trim().min(1).optional(),
  reasoningEffort: agentReasoningEffortSchema.optional(),
  sdkSessionId: z.string().min(1).optional(),
  lifecycle: z.enum(["starting", "ready", "busy", "blocked", "failed"]),
  config: activeAgentConfigSchema,
  boundTracks: z.array(boundTrackScopeSchema).max(128),
  outputSubscriptions: z.array(outputSubscriptionSchema).max(256),
  eventListeners: z
    .array(agentEventListenerSchema)
    .max(MAX_EVENT_LISTENERS_PER_AGENT)
    .default([]),
  modified: z.boolean(),
});
export type ActiveAgentInstance = z.infer<typeof activeAgentInstanceSchema>;

const decisionId = z.string().min(1).max(256);
const role = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,23}$/)
  .refine((value) => value !== "hold" && value !== "empty");
export const synthDrums = {
  descriptions: [
    "Sparse drums for soft synth playing, slow or fast.",
    "Steady drums for loud synth with few attacks, about one every other beat.",
    "Dense drums for loud synth with many attacks, about one per beat or more.",
    "No drums.",
  ],
  match:
    "Match the drums to the synth. Prioritize intensity over rhythmic activity. Keep quiet playing sparse even when busy. For strong playing, use a steady groove when activity is low and a dense groove when activity is high. Choose silence only when the synth has stopped, allowing for a fading tail.",
  meter:
    " Each bar has four beats. More attacks mean a busier rhythm. No attacks and near zero volume means silence.",
  reference:
    " In 4/4, two attacks suggest a slow half-note pulse. Four attacks suggest a driving quarter-note pulse. For scale, 3% RMS sounds soft and 25% RMS sounds strong. Judge volume first.",
} as const;
export const synthInstructions =
  synthDrums.match + synthDrums.meter + synthDrums.reference;

const wireSettings = {
  enabled: agentEventListenerSchema.shape.enabled,
  responseMode: agentEventListenerSchema.shape.responseMode,
};
const decisionMonitor = z.strictObject({
  ...wireSettings,
  stateProjection: stateProjectionSchema.optional(),
  kind: z.literal("monitor"),
  listenerId: decisionId,
  sourceDeviceReference: decisionId,
  sourceTrackReference: z.string().uuid(),
  synthBar: z
    .boolean()
    .optional()
    .describe(
      "Show the completed bar's full-scale RMS percent and attack count.",
    ),
  trigger: z.enum(["bar", "event", "both"]),
  includePattern: z.boolean().optional(),
  events: z
    .array(z.enum(["pattern-established", "pattern-changed", "fill"]))
    .max(3),
  inputs: z.array(
    z.strictObject({
      feature: listeningFeatureTypeSchema,
      source: z
        .enum([
          "current",
          "history",
          "pattern",
          "statistics",
          "trends",
          "deviations",
        ])
        .optional()
        .describe(
          "Defaults to history. Use format mean for statistics, trends and deviations; statistics and deviations require historyBars 1, 2, 4 or 8.",
        ),
      channel: z.enum(["all", "left", "right"]),
      format: z.enum(["values", "mean", "change"]),
    }),
  ),
  historyBars: z.number().int().min(1).default(4),
  intensity: z
    .strictObject({
      waitForPattern: z
        .boolean()
        .describe(
          "Wait for tracking before first entry. Use false for free playing.",
        ),
      bands: z
        .array(
          z.strictObject({
            role,
            minAttacks: z.number().int().positive(),
            minLevel: z.number().positive(),
          }),
        )
        .min(1)
        .describe(
          "Highest intensity first. The first matching attack count OR mean linear RMS suggests a role. The model can still choose any delegated choice.",
        ),
    })
    .optional()
    .describe(
      "Use for following or complementing intensity. Includes attack positions and level without extra inputs. Assign roles in reverse for complementary playing.",
    ),
});
export type DecisionMonitor = z.infer<typeof decisionMonitor>;
export const decisionWireSchema = z.discriminatedUnion("kind", [
  decisionMonitor,
  z.strictObject({
    ...wireSettings,
    kind: z.literal("event"),
    eventId: liveEventIdSchema,
  }),
]);
export type DecisionWire = z.infer<typeof decisionWireSchema>;
const decisionPolicy = z.strictObject({
  instructions: z.string().trim().min(1),
  minDwellBars: z.number().int().min(1).max(32).default(1),
  emptyClip: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Musical description for an optional quantized stop on the selected track only.",
    ),
});
const identity = { agentId: z.string().uuid() };
const revision = { ...identity, expectedVersion: z.number().int().positive() };
export const decisionConfigurationSchema = z.strictObject({
  name: z.string().trim().min(1).max(64),
  wires: z.array(decisionWireSchema).default([]),
  track: trackTargetSchema.strict().optional(),
  clips: z
    .array(
      z.strictObject({
        role,
        description: z.string().trim().min(1),
        sceneIndex: z.number().int().nonnegative(),
        expectedClipName: z.string().trim().min(1).max(128),
        expectedClipReference: z.string().uuid(),
      }),
    )
    .default([]),
  model: z.enum(["tev1:0.8b", "tev1:4b", "d1:2b"]),
  policy: decisionPolicy,
});
export type DecisionConfiguration = z.infer<typeof decisionConfigurationSchema>;
export function decisionChoiceIssue({
  clips,
  policy,
}: Pick<DecisionConfiguration, "clips" | "policy">) {
  if (!clips.length) return "Add a clip choice";
  const count = clips.length + Number(policy.emptyClip !== undefined);
  if (count < 2) return "Select at least two choices";
  if (count > 26) return "Select at most 26 choices, including Empty clip";
  if (
    clips.some((clip) => !clip.description.trim()) ||
    policy.emptyClip?.trim() === ""
  )
    return "Describe each selected clip’s musical role";
  return undefined;
}
export function synthDrumPreset(clips: DecisionConfiguration["clips"]) {
  const choices = ["sparse", "steady", "dense", "silence"];
  if (clips.length !== choices.length)
    throw new Error("Select sparse, steady, dense and empty loops in order");
  return {
    model: "tev1:4b",
    clips: clips.map((clip, i) => ({
      ...clip,
      role: choices[i]!,
      description: synthDrums.descriptions[i]!,
    })),
    monitor: {
      synthBar: true,
      trigger: "bar",
      events: [],
      inputs: [],
      historyBars: 1,
    },
    policy: {
      minDwellBars: 1,
      instructions: synthInstructions,
    },
  } satisfies Pick<DecisionConfiguration, "model" | "clips" | "policy"> & {
    monitor: Pick<
      DecisionMonitor,
      "synthBar" | "trigger" | "events" | "inputs" | "historyBars"
    >;
  };
}
const takeId = z.number().int().positive();
const recordingRange = {
  fromBar: takeId.optional(),
  throughBar: takeId.optional(),
  afterId: z.number().int().nonnegative().optional(),
  limit: takeId.max(128).optional(),
};
const candidateSchema = z.strictObject({
  model: decisionConfigurationSchema.shape.model.optional(),
  instructions: decisionPolicy.shape.instructions.optional(),
  descriptions: z
    .array(
      z.strictObject({
        role: decisionId,
        description: z.string().trim().min(1),
      }),
    )
    .optional(),
  projections: z
    .array(
      z.strictObject({
        listenerId: decisionId,
        stateProjection: stateProjectionSchema,
      }),
    )
    .optional(),
});
const replayFields = {
  ...identity,
  take: takeId,
  ...recordingRange,
  mode: z.enum(["independent", "sequential"]),
  replayId: z
    .string()
    .uuid()
    .optional()
    .describe(
      "For sequential continuation, pass the previous page's replayId with its nextAfterId as afterId and the same candidate.",
    ),
  candidate: candidateSchema,
};
export const decisionReviewOperations = [
  z.strictObject({
    action: z.literal("inspect-decision-recording"),
    take: takeId.optional(),
    agentId: identity.agentId.optional(),
    detail: z.enum(["summary", "decisions", "observations"]).optional(),
    listenerId: decisionId.optional(),
    fields: z.array(listeningFeatureTypeSchema).optional(),
    ...recordingRange,
  }),
  z.strictObject({ action: z.literal("replay-decisions"), ...replayFields }),
  z.strictObject({
    action: z.literal("compare-decisions"),
    replayId: z.string().uuid(),
    againstReplayId: z.string().uuid().optional(),
    ...recordingRange,
  }),
] as const;
export type DecisionReview = z.infer<(typeof decisionReviewOperations)[number]>;
export const decisionOperations = [
  ...decisionReviewOperations,
  z.strictObject({
    action: z.literal("create-decision-agent"),
    configuration: decisionConfigurationSchema,
  }),
  z.strictObject({
    action: z.literal("update-decision-agent"),
    ...revision,
    changes: decisionConfigurationSchema.partial().extend({
      wires: decisionConfigurationSchema.shape.wires.removeDefault().optional(),
      clips: decisionConfigurationSchema.shape.clips.removeDefault().optional(),
      track: trackTargetSchema.strict().nullish(),
    }),
  }),
  z.strictObject({ action: z.literal("inspect-decision-agent"), ...identity }),
  z.strictObject({ action: z.literal("list-decision-agents") }),
  z.strictObject({ action: z.literal("delete-decision-agent"), ...revision }),
  z.strictObject({
    action: z.literal("grant-decision-agent-actions"),
    ...revision,
  }),
  z.strictObject({
    action: z.literal("revoke-decision-agent-actions"),
    ...revision,
  }),
] as const;
export const decisionOperationSchema = z.discriminatedUnion(
  "action",
  decisionOperations,
);
export type DecisionOperation = z.infer<typeof decisionOperationSchema>;
export const decisionViewSchema = z.strictObject({
  configuration: decisionConfigurationSchema,
  ...identity,
  playbackEnabled: z.boolean(),
  granted: z.boolean(),
  readiness: z.array(z.string()).optional(),
  status: z.enum(["waiting", "listening", "reconnecting", "blocked"]),
  version: z.number().int(),
  playing: decisionId.nullable(),
  queued: decisionId.nullable(),
  skippedBars: z.number().int().nonnegative(),
  reason: z.string().optional(),
  decisions: z
    .array(
      z.strictObject({
        bar: z.number(),
        snapshotId: z.string(),
        trigger: z.string().optional(),
        targetBeat: z.number(),
        version: z.number(),
        input: z.string(),
        choice: z.string().optional(),
        choiceName: z.string().optional(),
        outcome: z.string(),
        elapsedMs: z.number(),
        observedBeat: z.number().optional(),
        dispatchBeat: z.number().optional(),
        passId: z.string().optional(),
        songBeat: z.number().optional(),
        sealedAt: z.number().optional(),
        inspectionAt: z.number().optional(),
        inspectedAt: z.number().optional(),
        dispatchAt: z.number().optional(),
        acceptedAt: z.number().optional(),
        inferenceStartMs: z.number().optional(),
        inferenceMs: z.number().optional(),
        probabilities: z.record(z.string(), z.number()).optional(),
      }),
    )
    .max(8),
});
export type DecisionView = z.infer<typeof decisionViewSchema>;
const recordedAnswer = z.union([
  z.strictObject({
    choice: z.string(),
    probabilities: z.record(z.string(), z.number()),
  }),
  z.strictObject({ error: z.string() }),
]);
const recordedPosition = { id: takeId, bar: takeId };
const reviewRow = z.discriminatedUnion("kind", [
  z.strictObject({
    ...recordedPosition,
    kind: z.literal("decision"),
    ...identity,
    revision: takeId,
    continuity: takeId,
    trigger: z.string(),
    playing: z.string().nullable(),
    observations: z.record(z.string(), takeId),
    answer: recordedAnswer,
    request: z
      .strictObject({
        model: decisionConfigurationSchema.shape.model,
        state: z.string(),
        instructions: z.string(),
        criteria: z.record(z.string(), z.string()),
      })
      .optional(),
    configuration: decisionConfigurationSchema.optional(),
    context: z.unknown().optional(),
    sources: z
      .array(z.strictObject({ listenerId: z.string(), measured: z.unknown() }))
      .optional(),
  }),
  z.strictObject({
    ...recordedPosition,
    kind: z.literal("observation"),
    segment: takeId,
    monitor: z.string(),
    missing: z.boolean(),
    gaps: z.array(z.string()).readonly(),
    pattern: z.unknown(),
    episodes: z.array(z.unknown()).readonly(),
    current: z.unknown().optional(),
    quality: z.unknown(),
    measurements: z.array(z.unknown()).optional(),
    comparisons: z.unknown().optional(),
  }),
  z.strictObject({
    ...recordedPosition,
    kind: z.literal("comparison"),
    playing: z.string().nullable(),
    held: z.number(),
    before: recordedAnswer,
    after: recordedAnswer,
    gap: z.boolean().optional(),
    changed: z.boolean().optional(),
    transition: z.boolean().optional(),
    probabilityDelta: z.record(z.string(), z.number().nullable()).optional(),
  }),
]);
export const decisionResultSchema = z.strictObject({
  review: z
    .strictObject({
      takes: z
        .array(
          z.strictObject({
            take: takeId,
            status: z.enum(["open", "complete", "incomplete"]),
            reason: z.string().nullable(),
            observations: z.number(),
            decisions: z.number(),
          }),
        )
        .optional(),
      take: takeId.optional(),
      replayId: z.string().optional(),
      mode: z.enum(["independent", "sequential"]).optional(),
      nextAfterId: z.number().optional(),
      changed: z.number().optional(),
      rows: z.array(reviewRow),
    })
    .optional(),
  agents: z.array(decisionViewSchema),
  availableEvents: z.array(
    z.object({ id: liveEventIdSchema, name: z.string(), kind: z.string() }),
  ),
});
export type DecisionResult = z.infer<typeof decisionResultSchema>;
