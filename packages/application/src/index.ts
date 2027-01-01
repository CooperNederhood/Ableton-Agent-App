import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, normalize } from "node:path";

import type { AbletonService } from "@ableton-agent/ableton-contracts";
import {
  formatMemorySystemSection,
  formatSkillInvocation,
  listSkillPrograms,
  parseArtifactScopeToken,
  parseSkillInvocation,
  readSkillDocument,
  readSkillProgram,
  resolveToolPatterns,
  agentReasoningEffortSchema,
  skillNameSchema,
  type AgentReasoningEffort,
  type BoundTrackScope,
  type EditScopeEntry,
  type AgentEventListener,
  type ProjectSelection,
  type SkillInvocation,
} from "@ableton-agent/agent-config";
import {
  MC_QUIZ_CHOICES,
  MC_QUIZ_DIFFICULTIES,
  MC_QUIZ_HISTORY_OUTCOMES,
  RECREATION_QUIZ_HISTORY_OUTCOMES,
  RECREATION_QUIZ_PROGRAMS,
  type AnswerMcQuizResult,
  type McQuizPublicQuestion,
  type McQuizStore,
  type RecreationPublicChallenge,
  type RecreationQuizProgram,
  type RecreationTargetSpec,
} from "@ableton-agent/project-state";
export type {
  AnswerMcQuizResult,
  McQuizPublicQuestion,
  McQuizStore,
  RecreationPublicChallenge,
  RecreationQuizProgram,
  RecreationTargetSpec,
};
import {
  type AudioMetricsSnapshot,
  type MidiNoteInput,
  computeDeviceParameterDiffs,
  describeFlatness,
  gradeAudioRecreation,
  gradeMidiNoteIoU,
} from "./recreation-grader.js";
import type {
  AudioClipsOperationParams,
  AudioClipsOperationResult,
  BrowserAdapterOperationParams,
  BrowserAdapterOperationResult,
  CapabilityDocument,
  CreateCuePointParams,
  CuePointMutationResult,
  CreateArrangementMidiClipParams,
  CreateArrangementMidiClipResult,
  DeleteArrangementClipParams,
  DeleteArrangementClipResult,
  DeleteCuePointParams,
  DuplicateClipToArrangementParams,
  DuplicateClipToArrangementResult,
  FillArrangementRegionParams,
  FillArrangementRegionResult,
  DuplicateSessionClipParams,
  DuplicateSessionClipResult,
  FindDevicePositionParams,
  FindDevicePositionResult,
  CreateMidiClipParams,
  CreateMidiClipResult,
  CreateTrackParams,
  ArrangementAutomationOperationParams,
  ArrangementAutomationOperationResult,
  SessionAutomationOperationParams,
  SessionAutomationOperationResult,
  DeleteTrackParams,
  DeleteSessionClipParams,
  DeleteSessionClipResult,
  RenameTrackParams,
  RenameTrackResult,
  ReplaceMidiNotesParams,
  ReplaceMidiNotesResult,
  LaunchSessionClipParams,
  LaunchSessionClipResult,
  ReplaceArrangementMidiNotesParams,
  ReplaceArrangementMidiNotesResult,
  SetArrangementClipPropertiesParams,
  SetArrangementClipPropertiesResult,
  SetArrangementLoopParams,
  SetArrangementLoopResult,
  SetChainMixerParams,
  SetChainMixerResult,
  SetChainPropertiesParams,
  SetChainPropertiesResult,
  SetSessionClipPropertiesParams,
  SetSessionClipPropertiesResult,
  PingResult,
  LiveIdentity,
  InspectArrangementParams,
  InspectArrangementResult,
  InspectArrangementMidiNotesParams,
  InspectArrangementMidiNotesResult,
  InspectArrangementTransportParams,
  InspectArrangementTransportResult,
  InspectDeviceParametersParams,
  InspectDeviceParametersResult,
  InspectDevicesParams,
  InspectDevicesResult,
  InspectSessionListeningSourceParams,
  InspectSessionListeningSourceResult,
  InspectArrangementListeningSourceParams,
  InspectArrangementListeningSourceResult,
  InspectBrowserRootsResult,
  InspectBrowserChildrenParams,
  InspectBrowserChildrenResult,
  SearchBrowserParams,
  SearchBrowserResult,
  LoadBrowserItemParams,
  LoadBrowserItemResult,
  GrooveOperationParams,
  GrooveOperationResult,
  LiveHistoryOperationParams,
  LiveHistoryOperationResult,
  MidiNotesOperationParams,
  MidiNotesOperationResult,
  MixerRoutingOperationParams,
  MixerRoutingOperationResult,
  MoveDeviceParams,
  DeleteDeviceParams,
  DeleteDeviceResult,
  MoveDeviceResult,
  InspectDrumPadChainDevicesParams,
  InspectDrumPadChainDevicesResult,
  InspectChainMixerParams,
  InspectChainMixerResult,
  InspectDrumPadChainsParams,
  InspectDrumPadChainsResult,
  InspectDrumRackPadsParams,
  InspectDrumRackPadsResult,
  InspectMidiNotesParams,
  InspectMidiNotesResult,
  InspectRackChainDevicesParams,
  InspectRackChainDevicesResult,
  InspectRackChainsParams,
  InspectRackChainsResult,
  SessionSnapshot,
  ScenesOperationParams,
  ScenesOperationResult,
  SetPlayingResult,
  SetTempoResult,
  RecordingOperationParams,
  RecordingCommandParams,
  RecordingOperationResult,
  SelectionViewOperationParams,
  SelectionViewOperationResult,
  SpecializedDeviceOperationParams,
  SpecializedDeviceCommandParams,
  SpecializedDeviceOperationResult,
  SetTrackMixerParams,
  SetTrackMixerResult,
  SetDeviceEnabledParams,
  SetDeviceEnabledResult,
  SetDeviceParameterParams,
  SetDeviceParameterResult,
  TrackMutationResult,
  TracksOperationParams,
  TracksOperationResult,
  TransportOperationParams,
  TransportOperationResult,
  WarpMarkerOperationParams,
  WarpMarkerOperationResult,
  WorkflowJobOperationParams,
  WorkflowJobCommandParams,
  WorkflowJobOperationResult,
} from "@ableton-agent/protocol";
import {
  MAX_METRIC_REPORT_PAGE_BYTES,
  recordingCommandParamsSchema,
  recordingOperationParamsSchema,
  recordingOperationResultSchema,
  audioClipsOperationResultSchema,
  inspectSessionListeningSourceParamsSchema,
  sessionListeningPreflightResultSchema,
  SESSION_PREFLIGHT_DEVICE_LIMIT,
  sessionPreflightDeviceInventorySchema,
  sessionPreflightDeviceParametersSchema,
  type SessionListeningPreflightResult,
  specializedDeviceCommandParamsSchema,
  specializedDeviceOperationParamsSchema,
  workflowJobCommandParamsSchema,
  workflowJobOperationParamsSchema,
} from "@ableton-agent/protocol";
import {
  sanitizePersistedText,
  sanitizeTelemetryAttributes,
} from "@ableton-agent/observability";
import {
  ArtifactDraft,
  authoringKindForSkill,
  createSubmitArtifactDraftTool,
  SUBMIT_ARTIFACT_DRAFT_TOOL_NAME,
  type ArtifactAuthoringContext,
  type ArtifactAuthoringPort,
  type ArtifactPublicationResult,
} from "./artifact-authoring.js";
import {
  ArtifactWorkspace,
  evaluateArtifactWorkspacePermission,
  type ArtifactWorkspaceAccess,
} from "./artifact-workspace.js";
import type {
  AppEvent,
  AgentContextUsage,
  AgentMode,
  AgentReasoningSummary,
  AgentWorkingUpdate,
  AgentElicitationRequest,
  AgentElicitationResolution,
  AgentElicitationValue,
  AgentPlanExitAction,
  AgentArtifactReviewDecision,
  AgentArtifactReviewOutcome,
  AgentArtifactReviewRequest,
  AgentArtifactReviewTarget,
  ConnectionStatus,
  EventPublisher,
  LifecycleState,
  LiveEventTriggerView,
  LiveEventTypedState,
  Logger,
  PlanArtifactSnapshot,
} from "@ableton-agent/shared";
import { noopLogger } from "@ableton-agent/shared";
import {
  AbletonMutationAuthorizationError,
  abletonToolArgumentError,
  abletonCompatibilityAliases,
  abletonToolMetadata,
  abletonToolOperationPatterns,
  createAbletonMutationAuthorizer,
  createAbletonMutationLockManager,
  createAbletonPermissionHandler,
  createAbletonTools,
  failureToolResult,
  getAbletonOperationDescriptorForAction,
  parseAbletonToolFailure,
  resolveAbletonOperation,
  resolveAbletonToolMetadata,
  runAuthorizedAbletonMutation,
  scopeAbletonTools,
  type AbletonOperationLifecycleIdentity,
  SET_SQL_SEARCH_TOOL_NAME,
  LISTENING_AGENT_GUIDANCE,
  decisionOperationSchema,
  isDecisionReview,
  listeningJobSchema,
  listeningOperationParamsSchema,
  listeningOperationResultSchema,
  MAX_METRIC_CONTEXT_RESPONSE_BYTES,
  type AbletonMutationAuthorizationContext,
  type ContextOperationParams,
  type ContextOperationResult,
  type ListeningHostParams,
  type ListeningHostResult,
  type ListeningJobView,
  type MutationTarget,
  type SetHistoryQueryService,
  type ToolApprovalRequester,
} from "@ableton-agent/tools";
import {
  ListeningFailure,
  type ListeningTrace,
} from "./listening-coordinator.js";
import { resolveLiveAgentStorage } from "@ableton-agent/storage";
import {
  BuiltInTools,
  CopilotClient,
  ToolSet,
  defineTool,
  type ElicitationContext,
  type ElicitationFieldValue,
  type ElicitationResult,
  type ModelInfo,
  type ResumeSessionConfig,
  type CustomAgentConfig,
  type SandboxConfig,
  type SessionConfig,
  type SessionEvent,
  type Tool,
  type ToolInvocation,
} from "@github/copilot-sdk";
import { z } from "zod";

import {
  createAgentPolicy,
  formatAgentIdentityContext,
  type AgentIdentityContext,
} from "./agent-policy.js";
import {
  formatAutomaticSignalPrompt,
  type SignalContextOptions,
  type SignalDeliveryService,
  type SignalTurnRequest,
} from "./signal-delivery.js";
import {
  formatAutomaticLiveEventPrompt,
  type LiveEventContextOptions,
  type LiveEventDeliveryService,
  type LiveEventTurnRequest,
  type PreparedContextProvider,
} from "./live-event-delivery.js";
import {
  FilePlanArtifactStore,
  PlanArtifactConflictError,
  type PlanArtifactPathResolver,
  type PlanArtifactWrite,
} from "./plan-artifact.js";
import {
  evaluateSpillFileShellPolicy,
  prepareSpillDirectory,
} from "./shell-policy.js";

type SdkUserInputHandler = NonNullable<SessionConfig["onUserInputRequest"]>;
type SdkUserInputRequest = Parameters<SdkUserInputHandler>[0];
type SdkUserInputResponse = Awaited<ReturnType<SdkUserInputHandler>>;

export {
  compactProjectContext,
  createAgentHooks,
  createAgentPolicy,
  formatAgentIdentityContext,
  postToolUseGuidance,
  retryGuidance,
  structuredErrorCode,
  TRANSPORT_SOURCE_FLAG_GUIDANCE,
  VERIFIED_TOOL_RESULT_GUIDANCE,
  type AgentIdentityContext,
} from "./agent-policy.js";
export {
  constructNextPromptSignalContext,
  DEFAULT_SIGNAL_USAGE_INSTRUCTION,
  formatAutomaticSignalPrompt,
  type PendingSignalContext,
  type SignalContextOptions,
  type SignalContextProvider,
  type SignalDeliveryMode,
  type SignalDeliveryService,
  type SignalTurnRequest,
} from "./signal-delivery.js";
export {
  constructNextPromptLiveEventContext,
  formatAutomaticLiveEventPrompt,
  type LiveEventContextOptions,
  type LiveEventContextProvider,
  type LiveEventDeliveryService,
  type LiveEventTurnRequest,
  type PendingLiveEventContext,
  type PreparedContextProvider,
} from "./live-event-delivery.js";
export {
  FilePlanArtifactStore,
  MAX_PLAN_ARTIFACT_BYTES,
  MAX_PLAN_ARTIFACT_CHARACTERS,
  PlanArtifactConflictError,
  type PlanArtifactPathResolver,
  type PlanArtifactPaths,
  type PlanArtifactWrite,
} from "./plan-artifact.js";

export interface AgentSessionConfiguration {
  readonly instanceId: string;
  readonly productionSessionId: string;
  readonly definitionName: string;
  readonly label: string;
  readonly model?: string;
  readonly reasoningEffort?: AgentReasoningEffort;
  readonly description: string;
  readonly systemPrompt: string;
  readonly resolvedTools: readonly string[];
  readonly resolvedOperations?: readonly string[];
  readonly editScope: readonly EditScopeEntry[];
  readonly boundTracks: readonly BoundTrackScope[];
  readonly skills: readonly string[];
  readonly availableSkills?: readonly AgentSkillDescriptor[];
  /** Agent definitions this agent may start as SDK sub-agents with `task`. */
  readonly delegates?: readonly AgentDelegateConfiguration[];
}

export interface ChatModelSwitch {
  model: string;
  applied: (
    settings: { model: string; reasoningEffort?: AgentReasoningEffort },
    sdkSessionId: string,
  ) => Promise<void>;
}

export interface AgentDelegateConfiguration {
  readonly definitionName: string;
  readonly label: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly resolvedTools: readonly string[];
  readonly skills: readonly string[];
  /** The parent receives only a fixed confirmation instead of the sub-agent's replies. */
  readonly hideResultFromParent?: boolean;
  readonly model?: string;
  readonly reasoningEffort?: AgentReasoningEffort;
}

export interface AgentModelDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly policyState: "enabled" | "disabled" | "unconfigured";
  readonly capabilities: {
    readonly vision: boolean;
    readonly reasoningEffort: boolean;
    readonly maxPromptTokens?: number | undefined;
    readonly maxContextWindowTokens?: number | undefined;
  };
  readonly supportedReasoningEfforts: readonly string[];
  readonly defaultReasoningEffort?: string | undefined;
}

export type AgentAuthenticationStatus =
  | {
      readonly state: "authenticated";
      readonly authType:
        "user" | "env" | "gh-cli" | "hmac" | "api-key" | "token";
      readonly host?: string;
      readonly login?: string;
    }
  | {
      readonly state: "authentication-required";
      readonly message?: string;
    };

export interface AgentSkillDescriptor {
  readonly name: string;
  readonly description: string;
  readonly sourcePath: string;
  readonly fingerprint: string;
}

export interface AgentHistoryMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly timestamp: string;
  readonly eventId: string;
  readonly messageId?: string;
  readonly agentInstanceId?: string;
  readonly sdkSessionId?: string;
  readonly agentMode?: AgentMode;
}

export interface AgentService
  extends Partial<SignalDeliveryService>, Partial<LiveEventDeliveryService> {
  /** Identifier of the current agent conversation, when one is open. */
  readonly sessionId: string | undefined;
  start(preferredSessionId?: string): Promise<void>;
  stop(): Promise<void>;
  send(prompt: string): Promise<string>;
  /**
   * Aborts an in-flight turn. Resolves `false` when nothing was running, so
   * callers never report a cancellation that did not happen. Work already
   * applied to Live is not undone.
   */
  cancel(): Promise<boolean>;
  /** Replaces the current conversation with a new one and returns its ID. */
  createSession(): Promise<string>;
  /** Reopens a previously created conversation by ID. */
  resumeSession(sessionId: string): Promise<void>;
  /** Lists models reported by the connected Copilot runtime. */
  listModels?(): Promise<readonly AgentModelDescriptor[]>;
  /** Returns credential-free authentication state from the Copilot runtime. */
  getAuthenticationStatus?(): Promise<AgentAuthenticationStatus>;
  /** Restarts the Copilot runtime and reconnects idle sessions. */
  refreshAuthentication?(): Promise<AgentAuthenticationStatus>;
  /** Creates or replaces a managed agent session for one application instance. */
  createManagedAgent?(
    configuration: AgentSessionConfiguration,
  ): Promise<string>;
  /** Reconnects one managed agent instance to an existing SDK session. */
  resumeManagedAgent?(
    configuration: AgentSessionConfiguration,
    sdkSessionId: string,
  ): Promise<void>;
  /** Reconfigures one managed agent instance without changing its SDK session. */
  reconfigureManagedAgent?(
    configuration: AgentSessionConfiguration,
  ): Promise<void>;
  /** Disconnects one managed agent instance from its SDK session. */
  deactivateManagedAgent?(instanceId: string): Promise<void>;
  /** Sends a user prompt to one managed agent instance. */
  sendToManagedAgent?(
    instanceId: string,
    prompt: string,
    agentMode?: AgentMode,
    modelSwitch?: ChatModelSwitch,
    projectSelection?: ProjectSelection,
  ): Promise<string>;
  /** Admits a follow-up without starting a second turn-completion listener. */
  deliverManagedAgentMessage?(
    instanceId: string,
    prompt: string,
    mode: "immediate" | "enqueue",
  ): Promise<void>;
  /** Explicitly invokes one configured skill for a managed agent instance. */
  invokeManagedAgentSkill?(
    instanceId: string,
    invocation: string | SkillInvocation,
    agentMode?: AgentMode,
    modelSwitch?: ChatModelSwitch,
  ): Promise<string>;
  /** Cancels an in-flight turn for one managed agent instance. */
  cancelManagedAgent?(instanceId: string): Promise<boolean>;
  /** Current SDK session id for a managed agent instance, when connected. */
  getManagedAgentSessionId?(instanceId: string): string | undefined;
  getManagedAgentModel?(instanceId: string): Promise<string | null>;
  /** Normalized persisted user/assistant history for one managed instance. */
  getManagedAgentHistory?(
    instanceId: string,
  ): Promise<readonly AgentHistoryMessage[]>;
  /** Resolves a pending completed-plan request for one managed instance. */
  resolveManagedAgentPlan?(
    instanceId: string,
    request: {
      requestId: string;
      approved: boolean;
      planRevision?: string;
      selectedAction?: AgentPlanExitAction;
      feedback?: string;
    },
  ): Promise<boolean>;
  /** Resolves a pending memory or skill draft review for one managed instance. */
  resolveManagedAgentArtifactReview?(
    instanceId: string,
    request: ArtifactReviewResolution,
  ): Promise<ArtifactReviewResolutionResult>;
  readManagedAgentPlan?(instanceId: string): Promise<PlanArtifactSnapshot>;
  writeManagedAgentPlan?(
    instanceId: string,
    input: PlanArtifactWrite,
  ): Promise<PlanArtifactSnapshot>;
  resolveManagedAgentElicitation?(
    instanceId: string,
    request: {
      requestId: string;
      action: "accept" | "decline" | "cancel";
      content?: Readonly<Record<string, AgentElicitationValue>>;
    },
  ): Promise<boolean>;
}

const missingCopilotSessionPattern =
  /^(?:Request session\.(?:send|getMessages) failed with message: Session not found for sessionId: [^\s]+|Request session\.resume failed with message: Failed to load session events: Session not found: [^\s]+|Session not found: [^\s]+)$/u;

export class MissingCopilotSessionError extends Error {
  public readonly cleanupError: unknown;

  public constructor(
    public readonly sdkSessionId: string,
    options: { cause?: unknown; cleanupError?: unknown } = {},
  ) {
    super(`Copilot SDK session '${sdkSessionId}' no longer exists`, {
      cause: options.cause,
    });
    this.name = "MissingCopilotSessionError";
    this.cleanupError = options.cleanupError;
  }
}

export function isMissingCopilotSessionError(
  error: unknown,
): error is MissingCopilotSessionError {
  return (
    error instanceof MissingCopilotSessionError ||
    (error instanceof Error && missingCopilotSessionPattern.test(error.message))
  );
}

const MAX_PLAN_SUMMARY_LENGTH = 8_192;
const MAX_PLAN_CONTENT_LENGTH = 100_000;
const MAX_PLAN_FEEDBACK_LENGTH = 8_192;
const MAX_WORKING_CONTENT_LENGTH = 16_000;
const operationDisclosureSanitizerOptions = {
  maxDepth: 5,
  maxStringCharacters: 4_096,
  maxArrayItems: 48,
  maxObjectFields: 64,
  maxBytes: 24_576,
} as const;

function boundedPlanText(value: string, maximum: number): string {
  return value.slice(0, maximum);
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

function sanitizeOperationRecord(
  value: unknown,
): Readonly<Record<string, unknown>> {
  return sanitizeTelemetryAttributes(
    recordValue(value),
    operationDisclosureSanitizerOptions,
  );
}

function sanitizeOperationResult(value: unknown): unknown {
  const sanitized = sanitizeTelemetryAttributes(
    { value },
    operationDisclosureSanitizerOptions,
  );
  return "value" in sanitized ? sanitized.value : sanitized;
}

function elicitationRequest(
  requestId: string,
  context: ElicitationContext,
  options: { allowChoiceFreeform?: boolean } = {},
): AgentElicitationRequest {
  const properties = Object.fromEntries(
    Object.entries(context.requestedSchema?.properties ?? {})
      .slice(0, 32)
      .map(([name, field]) => [
        name,
        options.allowChoiceFreeform &&
        field.type === "string" &&
        ("enum" in field || "oneOf" in field)
          ? {
              ...field,
              allowFreeform: true,
              minLength: 1,
              maxLength: MAX_PLAN_FEEDBACK_LENGTH,
            }
          : field,
      ]),
  ) as AgentElicitationRequest["properties"];
  return {
    requestId,
    message: boundedPlanText(context.message, MAX_PLAN_SUMMARY_LENGTH),
    properties,
    required: (context.requestedSchema?.required ?? [])
      .filter((name) => Object.hasOwn(properties, name))
      .slice(0, 32),
  };
}

function validateElicitationContent(
  request: AgentElicitationRequest,
  content: Readonly<Record<string, AgentElicitationValue>>,
): Record<string, ElicitationFieldValue> {
  for (const required of request.required) {
    if (content[required] === undefined) {
      throw new Error(`Elicitation field '${required}' is required`);
    }
  }
  const validated: Record<string, ElicitationFieldValue> = {};
  for (const [name, value] of Object.entries(content)) {
    const field = request.properties[name];
    if (field === undefined) {
      throw new Error(`Unknown elicitation field '${name}'`);
    }
    if (field.type === "string") {
      if (typeof value !== "string") {
        throw new Error(`Elicitation field '${name}' must be text`);
      }
      if (field.minLength !== undefined && value.length < field.minLength) {
        throw new Error(
          `Elicitation field '${name}' must contain at least ${field.minLength} characters`,
        );
      }
      if (field.maxLength !== undefined && value.length > field.maxLength) {
        throw new Error(
          `Elicitation field '${name}' must contain at most ${field.maxLength} characters`,
        );
      }
      const allowed = field.enum ?? field.oneOf?.map((choice) => choice.const);
      if (
        allowed !== undefined &&
        !allowed.includes(value) &&
        field.allowFreeform !== true
      ) {
        throw new Error(`Elicitation field '${name}' has an invalid choice`);
      }
    } else if (field.type === "array") {
      if (
        !Array.isArray(value) ||
        value.some((entry) => typeof entry !== "string")
      ) {
        throw new Error(`Elicitation field '${name}' must be a text list`);
      }
      if (field.minItems !== undefined && value.length < field.minItems) {
        throw new Error(
          `Elicitation field '${name}' requires at least ${field.minItems} choices`,
        );
      }
      if (field.maxItems !== undefined && value.length > field.maxItems) {
        throw new Error(
          `Elicitation field '${name}' allows at most ${field.maxItems} choices`,
        );
      }
      const allowed =
        "enum" in field.items
          ? field.items.enum
          : field.items.anyOf.map((choice) => choice.const);
      if (value.some((entry) => !allowed.includes(entry))) {
        throw new Error(`Elicitation field '${name}' has an invalid choice`);
      }
    } else if (field.type === "boolean") {
      if (typeof value !== "boolean") {
        throw new Error(`Elicitation field '${name}' must be true or false`);
      }
    } else {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`Elicitation field '${name}' must be a number`);
      }
      if (field.type === "integer" && !Number.isInteger(value)) {
        throw new Error(`Elicitation field '${name}' must be an integer`);
      }
      if (field.minimum !== undefined && value < field.minimum) {
        throw new Error(
          `Elicitation field '${name}' must be at least ${field.minimum}`,
        );
      }
      if (field.maximum !== undefined && value > field.maximum) {
        throw new Error(
          `Elicitation field '${name}' must be at most ${field.maximum}`,
        );
      }
    }
    validated[name] = value;
  }
  return validated;
}

export type { AbletonService } from "@ableton-agent/ableton-contracts";
export * from "./artifact-authoring.js";
export * from "./listening-coordinator.js";
export {
  readConnectedListenerBinding,
  resolveListenerBinding,
  type ConnectedListenerBinding,
  type ListenerBindingSelection,
  type ListenerBindingResolution,
  type ListenerBridgeTarget,
} from "./listener-binding.js";
export * from "./listening-host.js";
export * from "./listening-publication.js";
export * from "./session-context-host.js";

export interface ApplicationServices {
  agent: AgentService;
  ableton: AbletonService;
  events: EventPublisher;
  logger: Logger;
}

export interface ApplicationStartOptions {
  startAgent?: boolean;
  preferredAgentSessionId?: string;
}

interface CopilotResponse {
  data: { content: string };
}

interface CopilotSessionAdapter {
  readonly sessionId: string;
  readonly rpc?: {
    model: {
      getCurrent(): Promise<{ modelId?: string }>;
      list(): Promise<{ list: readonly unknown[] }>;
    };
    history: {
      compact(options: {
        trigger: "model_switch";
      }): Promise<{ success: boolean }>;
      abortManualCompaction(): Promise<unknown>;
    };
  };
  setModel?(
    model: string,
    options?: { reasoningEffort?: AgentReasoningEffort },
  ): Promise<void>;
  send(options: {
    prompt: string;
    agentMode?: AgentMode;
    mode?: "immediate" | "enqueue";
  }): Promise<string>;
  abort(): Promise<void>;
  disconnect(): Promise<void>;
  on(listener: (event: SessionEvent) => void): () => void;
  getEvents?(): Promise<readonly SessionEvent[]>;
}

interface CopilotClientAdapter {
  createSession(config: SessionConfig): Promise<CopilotSessionAdapter>;
  resumeSession(
    sessionId: string,
    config: ResumeSessionConfig,
  ): Promise<CopilotSessionAdapter>;
  listModels?(): Promise<ModelInfo[]>;
  getSandboxHostSupport?(): Promise<{ supported: boolean; reason?: string }>;
  getAuthStatus?(): Promise<{
    isAuthenticated: boolean;
    authType?: "user" | "env" | "gh-cli" | "hmac" | "api-key" | "token";
    host?: string;
    login?: string;
    statusMessage?: string;
  }>;
  stop(): Promise<unknown>;
}

export interface ListeningExecutionContext {
  readonly sessionSignal?: AbortSignal;
  readonly sessionId: string;
  readonly agentId: string;
  readonly trace: ListeningTrace;
  readonly actorKind?: "agent" | "application";
  readonly signal?: AbortSignal;
}

export interface CopilotAgentServiceOptions {
  /** Side-effect-free resolution freezes capture sources and bounds before authorization. */
  resolveListeningOperation?: (
    params: ListeningHostParams,
    context: ListeningExecutionContext,
  ) => Promise<ListeningHostParams>;
  executeListeningOperation?: (
    params: ListeningHostParams,
    context: ListeningExecutionContext,
  ) => Promise<ListeningHostResult>;
  executeContextOperation?: (
    params: ContextOperationParams,
    context: ListeningExecutionContext,
  ) => Promise<ContextOperationResult>;
  /** Resolves only after capture, persistence and cleanup reach a terminal state. */
  waitForListeningPass?: (
    passId: string,
    context: ListeningExecutionContext,
  ) => Promise<ListeningJobView>;
  getSessionContextInventory?: (
    appSessionId: string,
    context: ListeningExecutionContext,
  ) => Promise<string>;
  events: EventPublisher;
  logger?: Logger;
  setHistoryQuery?: SetHistoryQueryService;
  mcQuizStore?: McQuizStore;
  getAbletonStatus: () => Promise<ConnectionStatus>;
  getAbletonCapabilities?: () => Promise<CapabilityDocument>;
  inspectSession: () => Promise<SessionSnapshot>;
  executeScenesOperation?: (
    params: ScenesOperationParams,
  ) => Promise<ScenesOperationResult>;
  executeTracksOperation?: (
    params: TracksOperationParams,
  ) => Promise<TracksOperationResult>;
  executeMixerRoutingOperation?: (
    params: MixerRoutingOperationParams,
  ) => Promise<MixerRoutingOperationResult>;
  executeTransportOperation?: (
    params: TransportOperationParams,
  ) => Promise<TransportOperationResult>;
  executeMidiNotesOperation?: (
    params: MidiNotesOperationParams,
  ) => Promise<MidiNotesOperationResult>;
  executeAudioClipsOperation?: (
    params: AudioClipsOperationParams,
  ) => Promise<AudioClipsOperationResult>;
  executeRecordingOperation?: (
    params: RecordingCommandParams,
  ) => Promise<RecordingOperationResult>;
  executeGrooveOperation?: (
    params: GrooveOperationParams,
  ) => Promise<GrooveOperationResult>;
  executeSelectionViewOperation?: (
    params: SelectionViewOperationParams,
  ) => Promise<SelectionViewOperationResult>;
  executeLiveHistoryOperation?: (
    params: LiveHistoryOperationParams,
  ) => Promise<LiveHistoryOperationResult>;
  executeBrowserAdapterOperation?: (
    params: BrowserAdapterOperationParams,
  ) => Promise<BrowserAdapterOperationResult>;
  executeSessionAutomationOperation?: (
    params: SessionAutomationOperationParams,
  ) => Promise<SessionAutomationOperationResult>;
  executeArrangementAutomationOperation?: (
    params: ArrangementAutomationOperationParams,
  ) => Promise<ArrangementAutomationOperationResult>;
  executeWarpMarkerOperation?: (
    params: WarpMarkerOperationParams,
  ) => Promise<WarpMarkerOperationResult>;
  executeSpecializedDeviceOperation?: (
    params: SpecializedDeviceCommandParams,
  ) => Promise<SpecializedDeviceOperationResult>;
  executeWorkflowJobOperation?: (
    params: WorkflowJobCommandParams,
  ) => Promise<WorkflowJobOperationResult>;
  preparedContextProvider?: PreparedContextProvider;
  currentIdentityContext?: () => AgentIdentityContext | undefined;
  setTempo: (tempo: number) => Promise<SetTempoResult>;
  setPlaying: (isPlaying: boolean) => Promise<SetPlayingResult>;
  inspectArrangementTransport: (
    params: InspectArrangementTransportParams,
  ) => Promise<InspectArrangementTransportResult>;
  setArrangementLoop: (
    params: SetArrangementLoopParams,
  ) => Promise<SetArrangementLoopResult>;
  createCuePoint: (
    params: CreateCuePointParams,
  ) => Promise<CuePointMutationResult>;
  deleteCuePoint: (
    params: DeleteCuePointParams,
  ) => Promise<CuePointMutationResult>;
  createTrack: (params: CreateTrackParams) => Promise<TrackMutationResult>;
  deleteTrack: (params: DeleteTrackParams) => Promise<TrackMutationResult>;
  renameTrack: (params: RenameTrackParams) => Promise<RenameTrackResult>;
  setTrackMixer: (params: SetTrackMixerParams) => Promise<SetTrackMixerResult>;
  inspectDevices: (
    params: InspectDevicesParams,
  ) => Promise<InspectDevicesResult>;
  inspectBrowserRoots: () => Promise<InspectBrowserRootsResult>;
  inspectBrowserChildren: (
    params: InspectBrowserChildrenParams,
  ) => Promise<InspectBrowserChildrenResult>;
  searchBrowser: (params: SearchBrowserParams) => Promise<SearchBrowserResult>;
  loadBrowserItem: (
    params: LoadBrowserItemParams,
  ) => Promise<LoadBrowserItemResult>;
  inspectDeviceParameters: (
    params: InspectDeviceParametersParams,
  ) => Promise<InspectDeviceParametersResult>;
  inspectRackChains: (
    params: InspectRackChainsParams,
  ) => Promise<InspectRackChainsResult>;
  inspectRackChainDevices: (
    params: InspectRackChainDevicesParams,
  ) => Promise<InspectRackChainDevicesResult>;
  inspectDrumRackPads: (
    params: InspectDrumRackPadsParams,
  ) => Promise<InspectDrumRackPadsResult>;
  inspectDrumPadChains: (
    params: InspectDrumPadChainsParams,
  ) => Promise<InspectDrumPadChainsResult>;
  inspectDrumPadChainDevices: (
    params: InspectDrumPadChainDevicesParams,
  ) => Promise<InspectDrumPadChainDevicesResult>;
  inspectChainMixer: (
    params: InspectChainMixerParams,
  ) => Promise<InspectChainMixerResult>;
  setDeviceEnabled: (
    params: SetDeviceEnabledParams,
  ) => Promise<SetDeviceEnabledResult>;
  setDeviceParameter: (
    params: SetDeviceParameterParams,
  ) => Promise<SetDeviceParameterResult>;
  findDevicePosition: (
    params: FindDevicePositionParams,
  ) => Promise<FindDevicePositionResult>;
  moveDevice: (params: MoveDeviceParams) => Promise<MoveDeviceResult>;
  deleteDevice: (params: DeleteDeviceParams) => Promise<DeleteDeviceResult>;
  setChainProperties: (
    params: SetChainPropertiesParams,
  ) => Promise<SetChainPropertiesResult>;
  setChainMixer: (params: SetChainMixerParams) => Promise<SetChainMixerResult>;
  createMidiClip: (
    params: CreateMidiClipParams,
  ) => Promise<CreateMidiClipResult>;
  replaceMidiNotes: (
    params: ReplaceMidiNotesParams,
  ) => Promise<ReplaceMidiNotesResult>;
  launchSessionClip: (
    params: LaunchSessionClipParams,
  ) => Promise<LaunchSessionClipResult>;
  duplicateSessionClip: (
    params: DuplicateSessionClipParams,
  ) => Promise<DuplicateSessionClipResult>;
  deleteSessionClip: (
    params: DeleteSessionClipParams,
  ) => Promise<DeleteSessionClipResult>;
  setSessionClipProperties: (
    params: SetSessionClipPropertiesParams,
  ) => Promise<SetSessionClipPropertiesResult>;
  createArrangementMidiClip: (
    params: CreateArrangementMidiClipParams,
  ) => Promise<CreateArrangementMidiClipResult>;
  inspectArrangement: (
    params: InspectArrangementParams,
  ) => Promise<InspectArrangementResult>;
  deleteArrangementClip: (
    params: DeleteArrangementClipParams,
  ) => Promise<DeleteArrangementClipResult>;
  replaceArrangementMidiNotes: (
    params: ReplaceArrangementMidiNotesParams,
  ) => Promise<ReplaceArrangementMidiNotesResult>;
  duplicateClipToArrangement: (
    params: DuplicateClipToArrangementParams,
  ) => Promise<DuplicateClipToArrangementResult>;
  fillArrangementRegion: (
    params: FillArrangementRegionParams,
  ) => Promise<FillArrangementRegionResult>;
  setArrangementClipProperties: (
    params: SetArrangementClipPropertiesParams,
  ) => Promise<SetArrangementClipPropertiesResult>;
  requestToolApproval?: ToolApprovalRequester;
  askForReadApproval?: boolean | (() => boolean);
  clientFactory?: () => CopilotClientAdapter;
  baseDirectory?: string;
  runtimeEnvironment?: Record<string, string | undefined>;
  largeOutputDirectory?: string;
  /** Parent of per-session memory and skills workspaces for SDK file tools. */
  artifactWorkspaceDirectory?: string;
  resolvePlanArtifactPaths?: PlanArtifactPathResolver;
  model?: string;
  reasoningEffort?: AgentReasoningEffort;
  reasoningSummary?: AgentReasoningSummary | (() => AgentReasoningSummary);
  turnTimeoutMs?: number | (() => number);
  signalContext?: SignalContextOptions;
  liveEventContext?: LiveEventContextOptions;
  resolveSkill?: (
    productionSessionId: string,
    skillName: string,
  ) => Promise<AgentSkillDescriptor | undefined>;
  /** Host storage for reviewed memory and skill drafts. */
  artifactAuthoring?: ArtifactAuthoringPort;
  shouldAutoApproveMemory?: (instanceId: string) => boolean;
  /**
   * Non-blocking ingress for exact, application-level runtime records. The
   * receiver owns buffering and persistence; agent execution never awaits it.
   */
  runtimeObserver?: AgentRuntimeObserver;
}

export type AgentPromptOrigin =
  | "user"
  | "skill"
  | "live-event.automatic"
  | "live-event.next-prompt"
  | "output.automatic"
  | "output.next-prompt";

export interface AgentRuntimeTraceContext {
  readonly traceId: string;
  readonly turnId: string;
  readonly occurrenceIds: readonly string[];
  readonly deliveryIds: readonly string[];
}

export interface AgentRuntimeEvent {
  readonly type: string;
  readonly occurredAt: string;
  readonly sessionId?: string;
  readonly agentInstanceId?: string;
  readonly trace?: AgentRuntimeTraceContext;
  /** Exact application/SDK data for the event; redaction is a sink concern. */
  readonly data: Readonly<Record<string, unknown>>;
}

export interface AgentRuntimeObserver {
  enqueue(event: AgentRuntimeEvent): void;
}

export const DEFAULT_AGENT_TURN_TIMEOUT_MS = 0;
export const BASE_SYSTEM_MESSAGE_VERSION = 8;
export const PLAN_REMINDER_VERSION = 2;
const baseSystemMessageCandidates = [
  new URL("../prompts/base-system-message.md", import.meta.url),
  new URL("./prompts/base-system-message.md", import.meta.url),
];
const planReminderCandidates = [
  new URL("../prompts/plan-reminder.md", import.meta.url),
  new URL("./prompts/plan-reminder.md", import.meta.url),
];

function loadPromptAsset(label: string, candidates: readonly URL[]): string {
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const content = readFileSync(candidate, "utf8").trim();
      if (content.length === 0) {
        failures.push(`${candidate.pathname}: prompt is empty`);
        continue;
      }
      return content;
    } catch (error) {
      failures.push(
        `${candidate.pathname}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new Error(`${label} could not be loaded:\n${failures.join("\n")}`);
}

export function loadBaseSystemMessage(
  candidates: readonly URL[] = baseSystemMessageCandidates,
): string {
  return loadPromptAsset("Base system message", candidates);
}

export function loadPlanReminder(
  candidates: readonly URL[] = planReminderCandidates,
): string {
  return loadPromptAsset("Plan reminder", candidates);
}

export const BASE_SYSTEM_MESSAGE = loadBaseSystemMessage();
export const PLAN_REMINDER = loadPlanReminder();

export function composeAgentTurnPrompt(
  prompt: string,
  agentMode: AgentMode | undefined,
): string {
  return agentMode === "plan" ? `${prompt}\n\n${PLAN_REMINDER}` : prompt;
}

export const SKILL_TOOL_NAME = "skill";
export const BASH_TOOL_NAME = "bash";
const EXIT_PLAN_MODE_TOOL_NAME = "exit_plan_mode";
const ASK_USER_TOOL_NAME = "ask_user";
export const READ_PLAN_TOOL_NAME = "read_plan";
export const WRITE_PLAN_TOOL_NAME = "write_plan";
export const CREATE_MC_QUESTION_TOOL_NAME = "create_mc_question";
export const LIST_MC_QUESTIONS_TOOL_NAME = "list_mc_questions";
export const ANSWER_MC_QUESTION_TOOL_NAME = "answer_mc_question";
export const CREATE_RECREATION_CHALLENGE_TOOL_NAME =
  "create_recreation_challenge";
export const LIST_RECREATION_CHALLENGES_TOOL_NAME =
  "list_recreation_challenges";
export const GRADE_RECREATION_CHALLENGE_TOOL_NAME =
  "grade_recreation_challenge";
export const SUBAGENT_ONLY_TOOL_NAMES = [
  CREATE_MC_QUESTION_TOOL_NAME,
  LIST_MC_QUESTIONS_TOOL_NAME,
  CREATE_RECREATION_CHALLENGE_TOOL_NAME,
  LIST_RECREATION_CHALLENGES_TOOL_NAME,
] as const;
export const EXPLICIT_ONLY_BUILTIN_TOOL_NAMES = [
  "task",
  "task_complete",
  "read_agent",
  "write_agent",
  "list_agents",
  "send_inbox",
  "context_board",
] as const;
export const WILDCARD_EXCLUDED_TOOL_NAMES = [
  ...EXPLICIT_ONLY_BUILTIN_TOOL_NAMES,
  ...SUBAGENT_ONLY_TOOL_NAMES,
] as const;
export const APPROVED_BUILTIN_TOOL_NAMES = [
  ...BuiltInTools.Isolated.filter((name) => name !== SKILL_TOOL_NAME),
  BASH_TOOL_NAME,
] as const;
// The SDK exposes different native editors depending on the selected model.
const ARTIFACT_FILE_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "create",
  "edit",
  "apply_patch",
]);
/** SDK file tools, confined to the memory and skills workspace when enabled. */
export const ARTIFACT_FILE_TOOL_NAMES = [
  "view",
  ...ARTIFACT_FILE_WRITE_TOOL_NAMES,
  "glob",
  "grep",
] as const;
/** How long submit waits for parallel file edits before giving up. */
const ARTIFACT_FILE_WRITE_SETTLE_MS = 30_000;
export const APPLICATION_TOOL_NAMES = [
  SKILL_TOOL_NAME,
  READ_PLAN_TOOL_NAME,
  WRITE_PLAN_TOOL_NAME,
  CREATE_MC_QUESTION_TOOL_NAME,
  LIST_MC_QUESTIONS_TOOL_NAME,
  ANSWER_MC_QUESTION_TOOL_NAME,
  CREATE_RECREATION_CHALLENGE_TOOL_NAME,
  LIST_RECREATION_CHALLENGES_TOOL_NAME,
  GRADE_RECREATION_CHALLENGE_TOOL_NAME,
] as const;
const CORE_AGENT_TOOL_NAMES = [
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  READ_PLAN_TOOL_NAME,
  WRITE_PLAN_TOOL_NAME,
] as const;
const directSkillHistoryPrefix = "<!-- ableton-agent:direct-skill ";
const recreationEvalSkill = "training-program-recreation-eval";
const TASK_TOOL_NAME = "task";
const SUBAGENT_GUIDANCE =
  "You are running as a delegated sub-agent of the main Ableton agent. You cannot ask the user questions. Your final message is returned to the main agent as the task result, so make it a complete, self-contained report of what you observed and changed.";
const HIDDEN_RESULT_SUBAGENT_GUIDANCE =
  "You are running as a delegated sub-agent of the main Ableton agent. You cannot ask the user questions. The main agent never sees your messages; it is only told that you finished. Do the work in Ableton Live and end with a one-line status.";

function shellSandboxConfig(
  deniedPaths: readonly string[],
  readwritePaths: readonly string[],
): SandboxConfig {
  return {
    enabled: true,
    allowBypass: false,
    userPolicy: {
      filesystem: {
        deniedPaths: [...deniedPaths],
        ...(readwritePaths.length === 0
          ? {}
          : { readwritePaths: [...readwritePaths] }),
      },
      network: { allowOutbound: false, allowLocalNetwork: false },
      seatbelt: { keychainAccess: false },
    },
  };
}

function toolGuidance(
  toolNames: readonly string[],
  shellSandboxed: boolean,
  artifactWorkspaceRoot?: string,
): string {
  const historyGuidance = toolNames.includes("set_sql_search")
    ? "\n\nFor questions about prior Live Sets, saves, devices, clips, or agent trajectories, use set_sql_search against the local read-only Set History views. Treat it as historical evidence and inspect the current Live Set before acting."
    : "";
  const shellGuidance = !toolNames.includes(BASH_TOOL_NAME)
    ? ""
    : shellSandboxed
      ? "\n\nThe bash tool runs inside an OS sandbox with no network access; it can write only inside its current working directory, which is a private scratch directory. Use it freely as a scratchpad for computation, for example python3 or node to generate or transform note data, or to inspect large-output spill files with grep, head, tail, wc, or jq. Bash cannot reach Ableton Live: make every Live change through the Ableton tools. Do not request sandbox bypass or permissive mode."
      : `\n\nThe bash tool is restricted to bounded, read-only inspection of Copilot large-output spill files${artifactWorkspaceRoot === undefined ? "" : " and the memory and skills workspace"}. Use grep, bounded head/tail, wc, or jq against the exact spill path returned by a tool. Do not attempt writes, network access, arbitrary filesystem reads, or command execution outside that purpose.`;
  const fileGuidance =
    artifactWorkspaceRoot === undefined
      ? ""
      : `\n\nFile tools are limited to the memory and skills workspace at ${artifactWorkspaceRoot} (and Copilot spill files for reading). Wait for update-memory or learn-skill to open a draft. Use the native editor in your tool list: apply_patch for additions and updates, or create for new files and edit({ path, old_str, new_str }) for existing files. Never invoke these through Bash. Submit the draft even with memory auto-approval; only Published confirms a save.`;
  const listeningGuidance = toolNames.includes("ableton_listening")
    ? `\n\n${LISTENING_AGENT_GUIDANCE}`
    : "";
  const decisionGuidance = toolNames.includes("ableton_decision_agents")
    ? "\n\nFor every-bar decisions with tev1:4b at 120 BPM in 4/4, start around 250–300 total input tokens, not a hard limit. Count all monitor projections, event context, instructions, choice descriptions and model formatting. Prefer 1–2 bars of bar-level measurements and short, distinct choices; keep the musical cues the user needs. Faster tempos leave less time. Check recent live inferenceMs separately from queue delay (inferenceStartMs); offline replay can be faster. Do not assume the same budget for other models."
    : "";
  return `${historyGuidance}${shellGuidance}${fileGuidance}${listeningGuidance}${decisionGuidance}`;
}

function isVerifiedOperationResult(result: unknown): boolean {
  if (result === null || typeof result !== "object") return false;
  if (Reflect.get(result, "verified") === true) return true;
  const nestedResult: unknown = Reflect.get(result, "result");
  return (
    nestedResult !== null &&
    typeof nestedResult === "object" &&
    Reflect.get(nestedResult, "verified") === true
  );
}

function workflowJobState(
  result: unknown,
): { readonly jobId: string; readonly status: string } | undefined {
  if (result === null || typeof result !== "object") return undefined;
  const job: unknown = Reflect.get(result, "job");
  if (job === null || typeof job !== "object") return undefined;
  const jobId: unknown = Reflect.get(job, "jobId");
  const status: unknown = Reflect.get(job, "status");
  return typeof jobId === "string" && typeof status === "string"
    ? { jobId, status }
    : undefined;
}

function isTerminalWorkflowJobStatus(status: string): boolean {
  return ["completed", "failed", "cancelled", "indeterminate"].includes(status);
}

function workflowJobTerminalError(status: string, jobId: string): Error {
  const error = new Error(`Workflow job ${jobId} ended with status ${status}`);
  if (status === "cancelled") error.name = "AbortError";
  return error;
}

function workflowRuntimeContext(
  ownerId: string,
  trackReferences: readonly string[],
  identifiers: {
    readonly correlationId?: string;
    readonly causationId?: string;
    readonly traceId?: string;
  } = {},
) {
  const correlationId = identifiers.correlationId ?? randomUUID();
  return {
    ownerId,
    correlationId,
    ...(identifiers.causationId === undefined
      ? {}
      : { causationId: identifiers.causationId }),
    traceId: identifiers.traceId ?? correlationId,
    trackReferences: [...new Set(trackReferences)],
  };
}

function recordingCommandParams(
  params: RecordingOperationParams,
  ownerId: string,
  identifiers?: {
    readonly correlationId?: string;
    readonly causationId?: string;
    readonly traceId?: string;
  },
): RecordingCommandParams {
  if (params.action !== "record-session-slot") return params;
  return {
    ...params,
    runtimeContext: workflowRuntimeContext(
      ownerId,
      [params.target.track.expectedReference],
      identifiers,
    ),
  };
}

function specializedDeviceCommandParams(
  params: SpecializedDeviceOperationParams,
  ownerId: string,
  identifiers?: {
    readonly correlationId?: string;
    readonly causationId?: string;
    readonly traceId?: string;
  },
): SpecializedDeviceCommandParams {
  if (params.action !== "export-looper") return params;
  return {
    ...params,
    runtimeContext: workflowRuntimeContext(
      ownerId,
      [
        params.target.track.expectedReference,
        params.destination.track.expectedReference,
      ],
      identifiers,
    ),
  };
}

function workflowJobCommandParams(
  params: WorkflowJobOperationParams,
  ownerId: string,
): WorkflowJobCommandParams {
  return params.action === "cancel"
    ? { ...params, runtimeContext: { ownerId } }
    : params;
}

export class AgentTurnTimeoutError extends Error {
  public constructor(
    public readonly timeoutMs: number,
    public readonly abortError?: unknown,
  ) {
    super(
      abortError === undefined
        ? `Copilot turn timed out after ${timeoutMs}ms and was cancelled`
        : `Copilot turn timed out after ${timeoutMs}ms, and cancellation also failed`,
      abortError === undefined ? undefined : { cause: abortError },
    );
    this.name = "AgentTurnTimeoutError";
  }
}

type HumanGateReason =
  "artifact_review" | "elicitation" | "plan_approval" | "tool_approval";

export interface ArtifactReviewResolution {
  readonly requestId: string;
  readonly revision: number;
  readonly decision: AgentArtifactReviewDecision;
  readonly feedback?: string;
  readonly targets?: readonly AgentArtifactReviewTarget[];
}

export interface ArtifactReviewResolutionResult {
  readonly outcome: AgentArtifactReviewOutcome;
  readonly published?: ArtifactPublicationResult["published"];
  readonly error?: string;
}

interface PendingArtifactReview {
  readonly sessionId: string;
  readonly startedAt: number;
  readonly draft: ArtifactDraft;
  readonly review: AgentArtifactReviewRequest;
  resolve: (
    result: ArtifactReviewResolutionResult & { feedback?: string },
  ) => void;
}

interface TurnTimeoutPause {
  readonly token: symbol;
  readonly reason: HumanGateReason;
  readonly requestId: string;
  readonly startedAt: number;
}

interface TurnTimeoutPauseResult {
  readonly pause: TurnTimeoutPause;
  readonly remainingMs: number;
  readonly pendingHumanGateCount: number;
  readonly timerPaused: boolean;
}

interface TurnTimeoutResumeResult {
  readonly pause: TurnTimeoutPause;
  readonly remainingMs: number;
  readonly pendingHumanGateCount: number;
  readonly humanWaitDurationMs: number;
  readonly timerResumed: boolean;
}

interface TurnTimeoutCancelResult {
  readonly pauses: readonly TurnTimeoutPause[];
  readonly remainingMs: number;
}

class PausableTurnTimeout {
  readonly expired: Promise<void>;

  #remainingMs: number;
  #runningSince: number | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #resolveExpired!: () => void;
  #expired = false;
  #disposed = false;
  readonly #pauses = new Map<symbol, TurnTimeoutPause>();

  constructor(readonly timeoutMs: number) {
    this.#remainingMs = timeoutMs;
    this.expired = new Promise<void>((resolve) => {
      this.#resolveExpired = resolve;
    });
  }

  start(): void {
    this.#schedule();
  }

  pause(
    reason: HumanGateReason,
    requestId: string,
  ): TurnTimeoutPauseResult | undefined {
    if (this.#disposed || this.#expired) return undefined;
    const now = Date.now();
    const timerPaused = this.#pauses.size === 0;
    if (timerPaused) this.#stopAndDebit(now);
    const pause: TurnTimeoutPause = {
      token: Symbol(requestId),
      reason,
      requestId,
      startedAt: now,
    };
    this.#pauses.set(pause.token, pause);
    return {
      pause,
      remainingMs: this.#remainingMs,
      pendingHumanGateCount: this.#pauses.size,
      timerPaused,
    };
  }

  resume(token: symbol): TurnTimeoutResumeResult | undefined {
    if (this.#disposed || this.#expired) return undefined;
    const pause = this.#pauses.get(token);
    if (pause === undefined) return undefined;
    this.#pauses.delete(token);
    const timerResumed = this.#pauses.size === 0;
    if (timerResumed) this.#schedule();
    return {
      pause,
      remainingMs: this.#remainingMs,
      pendingHumanGateCount: this.#pauses.size,
      humanWaitDurationMs: Date.now() - pause.startedAt,
      timerResumed,
    };
  }

  dispose(): void {
    this.cancel();
  }

  cancel(): TurnTimeoutCancelResult | undefined {
    if (this.#disposed) return;
    const now = Date.now();
    this.#stopAndDebit(now);
    this.#disposed = true;
    const pauses = [...this.#pauses.values()];
    this.#pauses.clear();
    return { pauses, remainingMs: this.#remainingMs };
  }

  #schedule(): void {
    if (
      this.#disposed ||
      this.#expired ||
      this.#timer !== undefined ||
      this.#pauses.size > 0
    ) {
      return;
    }
    this.#runningSince = Date.now();
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#runningSince = undefined;
      this.#remainingMs = 0;
      this.#expired = true;
      this.#resolveExpired();
    }, this.#remainingMs);
  }

  #stopAndDebit(now: number): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#runningSince !== undefined) {
      this.#remainingMs = Math.max(
        0,
        this.#remainingMs - (now - this.#runningSince),
      );
      this.#runningSince = undefined;
    }
  }
}

function waitForSessionCompletion(session: CopilotSessionAdapter): {
  readonly promise: Promise<CopilotResponse | undefined>;
  dispose(): void;
} {
  // A turn can hold several assistant messages (text, a tool call such as
  // ask_user, more text); the chat shows all of them, so keep all of them.
  let assistantMessages: string[] | undefined;
  let unsubscribe: () => void = () => {};
  const promise = new Promise<CopilotResponse | undefined>(
    (resolve, reject) => {
      unsubscribe = session.on((event) => {
        if (event.type === "assistant.message" && event.agentId === undefined) {
          assistantMessages ??= [];
          if (event.data.content.trim() !== "") {
            assistantMessages.push(event.data.content);
          }
        } else if (
          event.type === "session.idle" &&
          event.data.mode !== "autopilot"
        ) {
          resolve(
            assistantMessages === undefined
              ? undefined
              : { data: { content: assistantMessages.join("\n\n") } },
          );
        } else if (event.type === "session.error") {
          const error = new Error(event.data.message);
          if (event.data.stack !== undefined) error.stack = event.data.stack;
          reject(error);
        }
      });
    },
  );
  return {
    promise,
    dispose: unsubscribe,
  };
}

const DEFAULT_AGENT_INSTANCE_KEY = "__default__";
const DEFAULT_AGENT_DEFINITION_NAME = "default-agent";
const DEFAULT_AGENT_LABEL = "Signature";
const DEFAULT_AGENT_DESCRIPTION =
  "Primary Ableton Live production assistant for the current session.";
const DEFAULT_AGENT_PROMPT =
  "Act as the general-purpose Ableton production agent for the current Live Set. Inspect when needed, then directly perform the user's requested supported edits with the available tools. Mutations are restricted by tool approval, edit scope, connection, and automatic-analysis policies. Follow the session system message and clearly report observed state, applied changes, and real limitations.";

type CopilotTurnKind = "user" | "automatic-analysis" | "automatic-action";

interface PendingAutomaticTurn {
  request: SignalTurnRequest;
  deliveryIds: string[];
  turn: InstrumentedTurn;
  waiters: Array<{
    resolve: (response: string) => void;
    reject: (reason: unknown) => void;
  }>;
}

interface ObservedOperation {
  label: string;
  toolName: string;
  mutates: boolean;
  mutationTarget?: MutationTarget;
  arguments: Readonly<Record<string, unknown>>;
  startedAt: number;
  operationDescriptorId?: string;
  action?: string;
  targetIdentity?: AbletonOperationLifecycleIdentity;
}

interface PendingPermissionRejection {
  readonly code: string;
  readonly message: string;
  readonly source: "application_policy" | "user";
  readonly recovery?: string;
  readonly details: Readonly<Record<string, unknown>>;
}

interface MutableRuntimeTrace {
  traceId: string;
  turnId: string;
  occurrenceIds: string[];
  deliveryIds: string[];
}

function listeningHostSchema(
  toolName: string,
  options: CopilotAgentServiceOptions,
) {
  if (toolName === "ableton_decision_agents") return decisionOperationSchema;
  if (toolName === "ableton_listening" && options.resolveListeningOperation)
    return listeningOperationParamsSchema;
  return undefined;
}

function needsApprovalReceipt({ action }: ListeningHostParams) {
  return (
    action === "grant-decision-agent-actions" ||
    action === "play-session-and-listen" ||
    action === "play-scene-and-listen" ||
    action === "play-arrangement-and-listen"
  );
}

interface PendingListeningApproval {
  readonly input: string;
  readonly sdkSessionId: string;
  resolved: ListeningHostParams;
  fingerprint: string;
  readonly context: ListeningExecutionContext;
  approved: boolean;
}

interface InstrumentedTurn {
  projectSelections?: ProjectSelection[];
  recreationEvaluation?: boolean;
  onPromptSent?: (turn?: InstrumentedTurn) => void;
  modelSwitchCancelled?: boolean;
  compacting?: boolean;
  id: string;
  queuedAt: number;
  origin: AgentPromptOrigin;
  prompt: string;
  trace: MutableRuntimeTrace;
  finalObserved: boolean;
  startedAt: number | undefined;
  terminalRecorded: boolean;
  toolStarted: boolean;
  retryAttempted: boolean;
  workingTerminalPublished: boolean;
  timeout: PausableTurnTimeout | undefined;
  readonly agentMode?: AgentMode;
}

interface SubagentActivity {
  readonly recreationEvaluation?: boolean;
  readonly agentId: string;
  readonly name: string;
  readonly label: string;
  readonly toolCallId: string;
  readonly executionMode?: string;
  readonly startedAt: number;
}

function observeMemoryView(
  workspace: ArtifactWorkspace,
  event: SessionEvent,
  pending: Map<string, string>,
  consulted: Set<string>,
): void {
  if (event.agentId !== undefined) return;
  if (event.type === "tool.execution_start" && event.data.toolName === "view") {
    const args = event.data.arguments;
    if (
      args &&
      typeof args === "object" &&
      "path" in args &&
      typeof args.path === "string"
    ) {
      const path = normalize(args.path);
      if (workspace.memoryDescription(path) !== undefined)
        pending.set(event.data.toolCallId, path);
    }
  } else if (event.type === "tool.execution_complete") {
    const path = pending.get(event.data.toolCallId);
    if (!path) return;
    pending.delete(event.data.toolCallId);
    if (event.data.success) {
      consulted.delete(path);
      consulted.add(path);
    }
  }
}

interface ManagedSessionState {
  readonly key: string;
  configuration: AgentSessionConfiguration;
  readonly exposeInstanceId: boolean;
  signalTargetId: string;
  session: CopilotSessionAdapter | undefined;
  appliedReasoningSummary: AgentReasoningSummary | undefined;
  shellSandboxed: boolean;
  unsubscribe: (() => void) | undefined;
  contextUsage?: {
    sessionId: string;
    usage: AgentContextUsage;
    sdkEstimate?: number;
    inputAdjustment?: number;
    compactionIds: Set<string>;
    consulted: Set<string>;
    pendingMemoryIndex?: string[];
  };
  inFlightTurns: number;
  queuedTurns: number;
  turnQueue: Promise<void>;
  turnKind: CopilotTurnKind | undefined;
  activeAgentMode: AgentMode | undefined;
  preparedContextListener: AgentEventListener | undefined;
  activeTurn: InstrumentedTurn | undefined;
  userTurnReady?: Promise<InstrumentedTurn | undefined>;
  automaticDrainScheduled: boolean;
  readonly pendingAutomatic: Map<string, PendingAutomaticTurn>;
  readonly operations: Map<string, ObservedOperation>;
  /** Running SDK sub-agents keyed by their event `agentId`. */
  readonly subagents: Map<string, SubagentActivity>;
  /** All SDK sub-agents seen in this session keyed by `agentId` (retained across idle/write_agent resumes). */
  readonly knownSubagents: Map<string, SubagentActivity>;
  /** Tool call ID to the sub-agent `agentId` that issued it. */
  readonly subagentToolCalls: Map<string, string>;
  /** Sanitized public MC quiz payloads created by sub-agents, keyed by `agentId`. */
  readonly subagentMcQuestions: Map<string, McQuizPublicQuestion>;
  readonly subagentRecreationChallenges: Map<string, RecreationPublicChallenge>;
  readonly activeRecreationChallenges: Map<
    string,
    {
      challengeId: string;
      program: RecreationQuizProgram;
      targetSpec: RecreationTargetSpec;
      subagentId: string;
    }
  >;
  listeningAbortController: AbortController;
  readonly listeningPasses: Map<
    string,
    {
      readonly completion: Promise<unknown>;
      readonly trace: MutableRuntimeTrace;
      readonly context: ListeningExecutionContext;
    }
  >;
  readonly listeningInvocations: Set<Promise<ListeningHostResult>>;
  readonly listeningApprovals: Map<string, PendingListeningApproval>;
  readonly permissionRejections: Map<string, PendingPermissionRejection>;
  readonly directPlanRequests: Map<
    string,
    {
      readonly sessionId: string;
      readonly productionSessionId: string;
      artifact: Extract<PlanArtifactSnapshot, { exists: true }>;
      readonly summary: string;
      readonly actions: readonly AgentPlanExitAction[];
      readonly recommendedAction: AgentPlanExitAction;
      resolve: (response: {
        approved: boolean;
        selectedAction?: AgentPlanExitAction;
        feedback?: string;
      }) => void;
    }
  >;
  readonly elicitationRequests: Map<
    string,
    {
      readonly sessionId: string;
      readonly startedAt: number;
      readonly request: AgentElicitationRequest;
      resolve: (result: ElicitationResult) => void;
    }
  >;
  /** Skills explicitly invoked by the user via /skill-name in this session. */
  readonly invokedSkills: Set<string>;
  /** Open memory or skill draft; lives for one turn. */
  artifactDraft: ArtifactDraft | undefined;
  /** Folder of memory and skill copies the SDK file tools work on. */
  artifactWorkspace: ArtifactWorkspace | undefined;
  /** Serializes workspace seeding so a refresh never overwrites a draft. */
  artifactWorkspaceQueue: Promise<void>;
  /** SDK file writes still running, by tool call id; submit waits for them. */
  readonly artifactFileWrites: Map<string, () => void>;
  readonly artifactReviewRequests: Map<string, PendingArtifactReview>;
}

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function stripCustomSourcePrefix(toolName: string): string {
  return toolName.startsWith("custom:") ? toolName.slice(7) : toolName;
}

function bareToolNames(toolNames: readonly string[]): string[] {
  return dedupeStrings(toolNames.map(stripCustomSourcePrefix));
}

function enabledSkillDescriptors(
  configuration: AgentSessionConfiguration,
  includeAuthoringSkills: boolean,
): AgentSkillDescriptor[] {
  const availableByName = new Map(
    (configuration.availableSkills ?? []).map((skill) => [skill.name, skill]),
  );
  const enabled = configuration.skills.map((name) => {
    const skill = availableByName.get(name);
    if (skill === undefined) {
      throw new Error(`Configured skill '${name}' is unavailable`);
    }
    return skill;
  });
  if (!includeAuthoringSkills) return enabled;
  const names = new Set(configuration.skills);
  return [
    ...enabled,
    ...(configuration.availableSkills ?? []).filter(
      (skill) =>
        !names.has(skill.name) &&
        authoringKindForSkill(skill.name) !== undefined,
    ),
  ];
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

export function formatSkillSystemInstructions(
  skills: readonly AgentSkillDescriptor[],
): string | undefined {
  if (skills.length === 0) return undefined;
  const frontmatters = skills.map((skill) =>
    [
      "---",
      `name: ${skill.name}`,
      `description: ${yamlString(skill.description)}`,
      "---",
    ].join("\n"),
  );
  return [
    "<skill_instructions>",
    'Below are skill names and descriptions. If, based on the description, a skill is relevant to your work, you SHOULD call the skill via the skill(skill_name="{skill-name}") tool.',
    "",
    ...frontmatters.flatMap((frontmatter, index) =>
      index === frontmatters.length - 1 ? [frontmatter] : [frontmatter, ""],
    ),
    "</skill_instructions>",
  ].join("\n");
}

function formatDirectSkillPrompt(
  skillName: string,
  body: string,
  request: string,
): string {
  return [
    `${directSkillHistoryPrefix}${skillName} ${Buffer.from(request, "utf8").toString("base64url")} -->`,
    `The user explicitly invoked the '${skillName}' skill for this turn. Its instructions are included below, so do not call the skill tool for it.`,
    "",
    `<skill_body name="${skillName}">`,
    body,
    "</skill_body>",
    "",
    request.length === 0
      ? "Follow these skill instructions for this turn."
      : [
          "Apply these skill instructions to the following request:",
          request,
        ].join("\n\n"),
  ].join("\n");
}

function displayUserPrompt(content: string): string {
  if (content.startsWith("<live-event-trigger ")) return "";
  const firstLineEnd = content.indexOf("\n");
  const firstLine =
    firstLineEnd === -1 ? content : content.slice(0, firstLineEnd);
  if (
    !firstLine.startsWith(directSkillHistoryPrefix) ||
    !firstLine.endsWith(" -->")
  ) {
    return content;
  }

  const encoded = firstLine.slice(
    directSkillHistoryPrefix.length,
    -" -->".length,
  );
  const separator = encoded.indexOf(" ");
  if (separator < 1) return content;
  const parsedSkillName = skillNameSchema.safeParse(
    encoded.slice(0, separator),
  );
  const encodedRequest = encoded.slice(separator + 1);
  if (!parsedSkillName.success || !/^[A-Za-z0-9_-]*$/u.test(encodedRequest)) {
    return content;
  }
  return formatSkillInvocation({
    skillName: parsedSkillName.data,
    request: Buffer.from(encodedRequest, "base64url").toString("utf8"),
  });
}

function liveEventTypedState(
  occurrence: LiveEventTurnRequest["occurrence"],
): LiveEventTypedState {
  switch (occurrence.kind) {
    case "monitor.bar":
      return { kind: occurrence.kind, state: occurrence.current };
    case "parameter.value_changed":
      return { kind: occurrence.kind, state: occurrence.current };
    case "track.playing_clip_changed":
      return { kind: occurrence.kind, state: occurrence.current };
    case "track.triggered_clip_changed":
      return { kind: occurrence.kind, state: occurrence.current };
    case "track.recording_state_changed":
      return { kind: occurrence.kind, state: occurrence.current };
    case "track.pattern_changed": {
      // The listen summary stays in the occurrence text, not the typed state.
      const { listen, ...state } = occurrence.current;
      void listen;
      return { kind: occurrence.kind, state };
    }
  }
}

const approvedBuiltinToolNames = new Set(APPROVED_BUILTIN_TOOL_NAMES);
const builtinToolNames = new Set<string>([
  ...APPROVED_BUILTIN_TOOL_NAMES,
  ...ARTIFACT_FILE_TOOL_NAMES,
]);

function qualifyAvailableTools(toolNames: readonly string[]): string[] {
  const tools = new ToolSet();
  for (const toolName of dedupeStrings([
    ...bareToolNames(toolNames),
    ...CORE_AGENT_TOOL_NAMES,
  ])) {
    if (builtinToolNames.has(toolName)) tools.addBuiltIn(toolName);
    else tools.addCustom(toolName);
  }
  return tools.toArray();
}

function toolParameterSchema(tool: Tool): Readonly<Record<string, unknown>> {
  const parameters = tool.parameters;
  if (parameters === undefined) return {};
  const candidate = parameters as {
    toJSONSchema?: () => Record<string, unknown>;
  };
  if (typeof candidate.toJSONSchema === "function") {
    return candidate.toJSONSchema();
  }
  return parameters as Record<string, unknown>;
}

export function requireEnabledAgentModel(
  models: readonly AgentModelDescriptor[],
  id: string,
): AgentModelDescriptor {
  const selected = models.find((model) => model.id === id);
  if (!selected) throw new Error(`Copilot model '${id}' is unavailable`);
  if (selected.policyState !== "enabled")
    throw new Error(
      `Copilot model '${id}' is ${selected.policyState} by policy`,
    );
  return selected;
}

function toAgentModelDescriptor(model: ModelInfo): AgentModelDescriptor {
  const maxPromptTokens = model.capabilities?.limits?.max_prompt_tokens;
  const maxContextWindowTokens =
    model.capabilities?.limits?.max_context_window_tokens;
  return {
    id: model.id,
    displayName: model.name,
    // Listed models can be used without a policy; an explicit policy still applies.
    policyState: model.policy?.state ?? "enabled",
    capabilities: {
      vision: model.capabilities?.supports?.vision === true,
      reasoningEffort: model.capabilities?.supports?.reasoningEffort === true,
      ...(typeof maxPromptTokens !== "number" || maxPromptTokens <= 0
        ? {}
        : { maxPromptTokens }),
      ...(typeof maxContextWindowTokens !== "number" ||
      maxContextWindowTokens <= 0
        ? {}
        : { maxContextWindowTokens }),
    },
    supportedReasoningEfforts: (model.supportedReasoningEfforts ?? []).filter(
      (effort) => typeof effort === "string" && effort.length > 0,
    ),
    ...(typeof model.defaultReasoningEffort !== "string" ||
    model.defaultReasoningEffort.length === 0
      ? {}
      : { defaultReasoningEffort: model.defaultReasoningEffort }),
  };
}

function normalizeSessionConfiguration(
  configuration: AgentSessionConfiguration,
): AgentSessionConfiguration {
  const skills = dedupeStrings(
    configuration.skills.map((skill) => skillNameSchema.parse(skill)),
  );
  const availableSkills =
    configuration.availableSkills === undefined
      ? undefined
      : [
          ...new Map(
            configuration.availableSkills.map((skill) => {
              const normalized = {
                name: skillNameSchema.parse(skill.name),
                description: skill.description.trim(),
                sourcePath: skill.sourcePath,
                fingerprint: skill.fingerprint,
              };
              if (normalized.description.length === 0) {
                throw new Error(
                  `Skill '${normalized.name}' requires a description`,
                );
              }

              if (normalized.sourcePath.length === 0) {
                throw new Error(
                  `Skill '${normalized.name}' requires a source path`,
                );
              }
              if (!/^[a-f0-9]{64}$/u.test(normalized.fingerprint)) {
                throw new Error(
                  `Skill '${normalized.name}' requires a valid fingerprint`,
                );
              }
              return [normalized.name, normalized] as const;
            }),
          ).values(),
        ];
  if (
    availableSkills !== undefined &&
    skills.some(
      (skill) =>
        !availableSkills.some(
          (availableSkill) => availableSkill.name === skill,
        ),
    )
  ) {
    throw new Error(
      `Configured skills must exist in the loaded skill catalog: ${skills
        .filter(
          (skill) =>
            !availableSkills.some(
              (availableSkill) => availableSkill.name === skill,
            ),
        )
        .join(", ")}`,
    );
  }
  if (skills.length > 0 && availableSkills === undefined) {
    throw new Error("Configured skills require the loaded skill catalog");
  }
  const hasSessionScope = configuration.editScope.some(
    (entry) => entry === "session",
  );
  if (hasSessionScope) {
    if (
      configuration.editScope.length !== 1 ||
      configuration.boundTracks.length !== 0
    ) {
      throw new AbletonMutationAuthorizationError(
        "binding_stale",
        "Session edit scope cannot include track bindings",
      );
    }
  } else {
    if (configuration.boundTracks.length !== configuration.editScope.length) {
      throw new AbletonMutationAuthorizationError(
        "binding_missing",
        "Every track edit scope selector requires one resolved track binding",
      );
    }
    for (const selector of configuration.editScope) {
      if (selector === "session") continue;
      const matches = configuration.boundTracks.filter(
        (binding) =>
          binding.selector.track.name === selector.track.name &&
          binding.selector.track.occurrence === selector.track.occurrence,
      );
      if (matches.length === 0) {
        throw new AbletonMutationAuthorizationError(
          "binding_missing",
          `Track selector '${selector.track.name}' occurrence ${selector.track.occurrence} has no resolved binding`,
        );
      }
      if (matches.length > 1) {
        throw new AbletonMutationAuthorizationError(
          "binding_ambiguous",
          `Track selector '${selector.track.name}' occurrence ${selector.track.occurrence} has multiple resolved bindings`,
        );
      }
    }
  }
  return {
    instanceId: configuration.instanceId,
    productionSessionId: configuration.productionSessionId,
    definitionName: configuration.definitionName,
    label: configuration.label,
    ...(configuration.model === undefined
      ? {}
      : { model: configuration.model }),
    ...(configuration.reasoningEffort === undefined
      ? {}
      : {
          reasoningEffort: agentReasoningEffortSchema.parse(
            configuration.reasoningEffort,
          ),
        }),
    description: configuration.description,
    systemPrompt: configuration.systemPrompt,
    resolvedTools: bareToolNames(configuration.resolvedTools),
    ...(configuration.resolvedOperations === undefined
      ? {}
      : {
          resolvedOperations: dedupeStrings(
            configuration.resolvedOperations.map((operation) =>
              operation.trim(),
            ),
          ).filter((operation) => operation.length > 0),
        }),
    editScope: configuration.editScope.map((entry) =>
      entry === "session"
        ? entry
        : {
            track: {
              name: entry.track.name,
              occurrence: entry.track.occurrence,
            },
          },
    ),
    boundTracks: configuration.boundTracks.map((binding) => ({
      selector: {
        track: {
          name: binding.selector.track.name,
          occurrence: binding.selector.track.occurrence,
        },
      },
      projectId: binding.projectId,
      trackReference: binding.trackReference,
      trackIndex: binding.trackIndex,
      expectedName: binding.expectedName,
    })),
    skills,
    ...(availableSkills === undefined ? {} : { availableSkills }),
    ...(configuration.delegates === undefined
      ? {}
      : {
          delegates: configuration.delegates.map((delegate) => ({
            definitionName: delegate.definitionName,
            label: delegate.label,
            description: delegate.description,
            systemPrompt: delegate.systemPrompt,
            resolvedTools: bareToolNames(delegate.resolvedTools),
            skills: dedupeStrings(delegate.skills),
            hideResultFromParent: delegate.hideResultFromParent === true,
            ...(delegate.model === undefined ? {} : { model: delegate.model }),
            ...(delegate.reasoningEffort === undefined
              ? {}
              : {
                  reasoningEffort: agentReasoningEffortSchema.parse(
                    delegate.reasoningEffort,
                  ),
                }),
          })),
        }),
  };
}

function normalizeHistoryEvent(
  event: SessionEvent,
  attribution: {
    agentInstanceId?: string;
    sdkSessionId?: string;
  },
): AgentHistoryMessage | undefined {
  if (event.type === "user.message") {
    if (event.data.content.startsWith("<live-event-trigger ")) {
      return undefined;
    }
    const content = displayUserPrompt(event.data.content);
    if (content === "") return undefined;
    return {
      role: "user",
      content,
      timestamp: event.timestamp,
      eventId: event.id,
      ...(event.data.agentMode === "interactive" ||
      event.data.agentMode === "plan"
        ? { agentMode: event.data.agentMode }
        : {}),
      ...attribution,
    };
  }
  if (event.type === "assistant.message") {
    return {
      role: "assistant",
      content: event.data.content,
      timestamp: event.timestamp,
      eventId: event.id,
      messageId: event.data.messageId,
      ...attribution,
    };
  }
  return undefined;
}

export class CopilotAgentService implements AgentService {
  readonly #clientFactory: () => CopilotClientAdapter;
  readonly #logger: Logger;
  #client: CopilotClientAdapter | undefined;
  readonly #toolSets = new WeakMap<
    ManagedSessionState,
    ReturnType<typeof createAbletonTools>
  >();
  readonly #listeningContexts = new WeakMap<
    ToolInvocation,
    ListeningExecutionContext
  >();
  readonly #mutationAuthorizer =
    createAbletonMutationAuthorizer(abletonToolMetadata);
  readonly #mutationLockManager = createAbletonMutationLockManager();
  readonly #states = new Map<string, ManagedSessionState>();
  readonly #listeningCompletions = new WeakMap<
    ToolInvocation,
    Promise<{
      job: ListeningJobView;
      verified: true;
      outcome?: "partial";
    }>
  >();
  readonly #lifecycleTails = new Map<string, Promise<void>>();
  readonly #planArtifacts: FilePlanArtifactStore;
  readonly #largeOutputDirectory: string;
  readonly #artifactWorkspaceDirectory: string;
  readonly #shellSandboxDeniedPaths: readonly string[];
  #shellSandboxSupported: Promise<boolean> | undefined;

  public constructor(private readonly options: CopilotAgentServiceOptions) {
    if (
      options.executeListeningOperation !== undefined &&
      options.waitForListeningPass === undefined
    ) {
      throw new Error(
        "Listening requires an owned-pass completion boundary to retain the transport lease",
      );
    }
    this.#logger = options.logger ?? noopLogger;
    const storage = resolveLiveAgentStorage({ homeDirectory: homedir() });
    this.#largeOutputDirectory =
      options.largeOutputDirectory ?? storage.copilotToolOutputDirectory;
    this.#artifactWorkspaceDirectory =
      options.artifactWorkspaceDirectory ??
      storage.copilotArtifactWorkspaceDirectory;
    this.#shellSandboxDeniedPaths = [
      storage.credentialsDirectory,
      storage.observabilityDirectory,
      ...[".ssh", ".gnupg", ".aws", join(".config", "gh")].map((path) =>
        join(homedir(), path),
      ),
    ];
    this.#planArtifacts = new FilePlanArtifactStore(
      options.resolvePlanArtifactPaths ??
        (() => {
          throw new Error(
            "Plan artifact storage requires a session ownership path resolver",
          );
        }),
    );
    this.#clientFactory =
      options.clientFactory ??
      (() => {
        const client = new CopilotClient({
          mode: "empty",
          baseDirectory: options.baseDirectory ?? storage.copilotDirectory,
          ...(options.runtimeEnvironment === undefined
            ? {}
            : { env: options.runtimeEnvironment }),
        });
        return Object.assign(client, {
          async getSandboxHostSupport() {
            await client.start();
            return client.rpc.sandbox.getHostSupport();
          },
        });
      });
  }

  public get sessionId(): string | undefined {
    return this.#sdkSessionId(DEFAULT_AGENT_INSTANCE_KEY);
  }

  public getManagedAgentSessionId(instanceId: string): string | undefined {
    return this.#sdkSessionId(instanceId);
  }

  #sdkSessionId(key: string): string | undefined {
    return this.#states.get(key)?.session?.sessionId;
  }

  #deferWorkflowJobCompletion(
    result: unknown,
    state: ManagedSessionState,
    invocation: ToolInvocation,
  ): Promise<unknown> | undefined {
    const tracked = this.#listeningCompletions.get(invocation);
    if (tracked !== undefined) return tracked;
    if (
      invocation.toolName === "ableton_listening" &&
      result !== null &&
      typeof result === "object" &&
      Reflect.get(result, "resultType") === "failure"
    ) {
      const serialized: unknown = Reflect.get(result, "error");
      const failure =
        typeof serialized === "string"
          ? parseAbletonToolFailure(serialized)
          : undefined;
      const error = new ListeningFailure(
        failure?.code ?? "tool_execution_failed",
        failure?.message ?? "Listening start failed",
      );
      if (failure?.code === "cancelled") error.name = "AbortError";
      return Promise.reject(error);
    }
    if (
      result !== null &&
      typeof result === "object" &&
      [
        "play-session-and-listen",
        "play-scene-and-listen",
        "play-arrangement-and-listen",
      ].includes(String(Reflect.get(result, "action"))) &&
      this.options.waitForListeningPass !== undefined
    ) {
      const job: unknown = Reflect.get(result, "job");
      const passId: unknown =
        job !== null && typeof job === "object"
          ? Reflect.get(job, "passId")
          : undefined;
      if (typeof passId !== "string") {
        throw new Error("Listening result did not identify its owned pass");
      }
      const context = this.#listeningExecutionContext(state, invocation);
      const completion = this.options
        .waitForListeningPass(passId, context)
        .then((value) => {
          const terminalJob = listeningJobSchema.parse(value);
          if (terminalJob.passId !== passId) {
            throw new ListeningFailure(
              "invalid_result",
              "Listening completion belongs to a different pass",
            );
          }
          if (!["completed", "partial"].includes(terminalJob.stage)) {
            const error = new ListeningFailure(
              terminalJob.failureEvidence?.code ??
                (["failed", "cancelled", "interrupted"].includes(
                  terminalJob.stage,
                )
                  ? terminalJob.stage
                  : "invalid_result"),
              terminalJob.error ??
                `Listening pass ${passId} did not complete (${terminalJob.stage})`,
              terminalJob.failureEvidence,
            );
            if (terminalJob.stage === "cancelled") error.name = "AbortError";
            throw error;
          }
          if (terminalJob.contextIds.length === 0) {
            throw new ListeningFailure(
              "invalid_result",
              "Listening completion did not identify a published context",
            );
          }
          context.signal?.throwIfAborted();
          return {
            job: terminalJob,
            verified: true as const,
            ...(terminalJob.stage === "partial"
              ? { outcome: "partial" as const }
              : {}),
          };
        });
      state.listeningPasses.set(passId, {
        completion,
        context,
        trace: {
          traceId: context.trace.traceId,
          turnId: context.trace.correlationId,
          occurrenceIds: [...(state.activeTurn?.trace.occurrenceIds ?? [])],
          deliveryIds: [...(state.activeTurn?.trace.deliveryIds ?? [])],
        },
      });
      this.#listeningCompletions.set(invocation, completion);
      const clear = () => {
        if (state.listeningPasses.get(passId)?.completion === completion) {
          state.listeningPasses.delete(passId);
        }
      };
      void completion.then(clear, clear);
      return completion;
    }
    const initial = workflowJobState(result);
    if (initial === undefined) {
      return undefined;
    }
    if (isTerminalWorkflowJobStatus(initial.status)) {
      return initial.status === "completed"
        ? undefined
        : Promise.reject(
            workflowJobTerminalError(initial.status, initial.jobId),
          );
    }
    if (this.options.executeWorkflowJobOperation === undefined) {
      return Promise.reject(
        new Error(
          `Workflow job ${initial.jobId} cannot be monitored to a terminal state`,
        ),
      );
    }
    return (async () => {
      while (true) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        const terminal = await this.options.executeWorkflowJobOperation!({
          action: "get",
          jobId: initial.jobId,
        });
        const state = workflowJobState(terminal);
        if (state === undefined || !isTerminalWorkflowJobStatus(state.status)) {
          continue;
        }
        if (state.status !== "completed") {
          throw workflowJobTerminalError(state.status, state.jobId);
        }
        return terminal;
      }
    })();
  }

  #serializeLifecycle<T>(
    instanceId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#lifecycleTails.get(instanceId) ?? Promise.resolve();
    const result = previous.then(run, run);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#lifecycleTails.set(instanceId, tail);
    void tail.finally(() => {
      if (this.#lifecycleTails.get(instanceId) === tail) {
        this.#lifecycleTails.delete(instanceId);
      }
    });
    return result;
  }

  #listeningExecutionContext(
    state: ManagedSessionState,
    invocation: ToolInvocation,
  ): ListeningExecutionContext {
    const existing = this.#listeningContexts.get(invocation);
    if (existing !== undefined) return existing;
    const sessionId = state.configuration.productionSessionId;
    if (sessionId === undefined) {
      throw new Error(
        "Listening/context operations require App-session ownership",
      );
    }
    const correlationId = state.activeTurn?.id ?? randomUUID();
    const context: ListeningExecutionContext = {
      sessionId,
      agentId: state.key,
      sessionSignal: state.listeningAbortController.signal,
      signal:
        invocation.signal === undefined
          ? state.listeningAbortController.signal
          : AbortSignal.any([
              state.listeningAbortController.signal,
              invocation.signal,
            ]),
      trace: {
        traceId: state.activeTurn?.trace.traceId ?? correlationId,
        correlationId,
        causationId: invocation.toolCallId,
      },
    };
    this.#listeningContexts.set(invocation, context);
    return context;
  }

  async #resolveListeningArguments(
    state: ManagedSessionState,
    schema:
      typeof decisionOperationSchema | typeof listeningOperationParamsSchema,
    params: ListeningHostParams,
    invocation: ToolInvocation,
  ): Promise<{
    params: ListeningHostParams;
    context: ListeningExecutionContext;
  }> {
    const context = this.#listeningExecutionContext(state, invocation);
    const startedAt = Date.now();
    const trace = {
      traceId: context.trace.traceId,
      turnId: context.trace.correlationId,
      occurrenceIds: [...(state.activeTurn?.trace.occurrenceIds ?? [])],
      deliveryIds: [...(state.activeTurn?.trace.deliveryIds ?? [])],
    };
    const record = (
      stage: string,
      extra: Readonly<Record<string, unknown>> = {},
    ) =>
      this.#recordRuntime(
        state,
        `agent.listening_resolution.${stage}`,
        {
          toolCallId: invocation.toolCallId,
          appSessionId: context.sessionId,
          durationMs: Math.max(0, Date.now() - startedAt),
          ...extra,
        },
        { sessionId: invocation.sessionId, trace },
      );
    record("queued");
    record("started");
    try {
      context.signal?.throwIfAborted();
      const resolved = this.options.resolveListeningOperation
        ? await this.options.resolveListeningOperation(params, context)
        : params;
      context.signal?.throwIfAborted();
      schema.parse(resolved);
      if (resolved.action !== params.action)
        throw new ListeningFailure(
          "invalid_result",
          "Listening resolution changed the requested action",
        );
      record("progress", { arguments: sanitizeOperationRecord(resolved) });
      record("completed");
      return { params: resolved, context };
    } catch (error) {
      record(context.signal?.aborted ? "cancelled" : "failed", {
        error: sanitizeOperationRecord({
          message: error instanceof Error ? error.message : String(error),
        }),
      });
      throw error;
    }
  }

  #abletonToolSet(
    state: ManagedSessionState,
  ): ReturnType<typeof createAbletonTools> {
    const existing = this.#toolSets.get(state);
    if (existing !== undefined) return existing;
    const toolSet = createAbletonTools({
      ...(this.options.executeListeningOperation === undefined
        ? {}
        : {
            executeListeningOperation: (params, invocation) => {
              const context = this.#listeningExecutionContext(
                state,
                invocation,
              );
              const starts =
                params.action === "play-session-and-listen" ||
                params.action === "play-scene-and-listen" ||
                params.action === "play-arrangement-and-listen";
              const execution = Promise.resolve()
                .then(() =>
                  this.options.executeListeningOperation!(params, context),
                )
                .then((result) => {
                  if (starts) {
                    void this.#deferWorkflowJobCompletion(
                      result,
                      state,
                      invocation,
                    );
                  }
                  return result;
                });
              if (starts) {
                state.listeningInvocations.add(execution);
                const clear = () => {
                  state.listeningInvocations.delete(execution);
                };
                void execution.then(clear, clear);
              }
              if (!starts) return execution;
              return execution.then(async (result) => {
                const completion = this.#listeningCompletions.get(invocation);
                if (completion === undefined) {
                  throw new ListeningFailure(
                    "invalid_result",
                    "Listening start did not register its terminal result",
                  );
                }
                const terminal = await completion;
                context.signal?.throwIfAborted();
                if (
                  result.action !== "play-session-and-listen" &&
                  result.action !== "play-scene-and-listen" &&
                  result.action !== "play-arrangement-and-listen"
                ) {
                  throw new ListeningFailure(
                    "invalid_result",
                    "Listening start returned a mismatched action",
                  );
                }
                return { action: result.action, job: terminal.job };
              });
            },
          }),
      ...(this.options.executeContextOperation === undefined
        ? {}
        : {
            executeContextOperation: (params, invocation) =>
              this.options.executeContextOperation!(
                params,
                this.#listeningExecutionContext(state, invocation),
              ),
          }),
      ...(this.options.setHistoryQuery === undefined
        ? {}
        : { setHistoryQuery: this.options.setHistoryQuery }),
      getConnectionStatus: this.options.getAbletonStatus,
      inspectSession: this.options.inspectSession,
      executeScenesOperation:
        this.options.executeScenesOperation ??
        (() => Promise.reject(new Error("Scene operations are unavailable"))),
      executeTracksOperation:
        this.options.executeTracksOperation ??
        (() => Promise.reject(new Error("Track operations are unavailable"))),
      executeMixerRoutingOperation:
        this.options.executeMixerRoutingOperation ??
        (() =>
          Promise.reject(
            new Error("Mixer and routing operations are unavailable"),
          )),
      executeTransportOperation:
        this.options.executeTransportOperation ??
        (() =>
          Promise.reject(new Error("Transport operations are unavailable"))),
      executeMidiNotesOperation:
        this.options.executeMidiNotesOperation ??
        (() =>
          Promise.reject(new Error("MIDI note operations are unavailable"))),
      executeAudioClipsOperation:
        this.options.executeAudioClipsOperation ??
        (() =>
          Promise.reject(new Error("Audio clip operations are unavailable"))),
      executeRecordingOperation:
        this.options.executeRecordingOperation === undefined
          ? () =>
              Promise.reject(new Error("Recording operations are unavailable"))
          : (params) =>
              this.options.executeRecordingOperation!(
                recordingCommandParamsSchema.parse(params),
              ),
      executeGrooveOperation:
        this.options.executeGrooveOperation ??
        (() => Promise.reject(new Error("Groove operations are unavailable"))),
      executeSelectionViewOperation:
        this.options.executeSelectionViewOperation ??
        (() =>
          Promise.reject(
            new Error("Selection/view operations are unavailable"),
          )),
      executeLiveHistoryOperation:
        this.options.executeLiveHistoryOperation ??
        (() =>
          Promise.reject(new Error("Live history operations are unavailable"))),
      executeBrowserAdapterOperation:
        this.options.executeBrowserAdapterOperation ??
        (() =>
          Promise.reject(
            new Error("Browser adapter operations are unavailable"),
          )),
      executeSessionAutomationOperation:
        this.options.executeSessionAutomationOperation ??
        (() =>
          Promise.reject(
            new Error("Session automation operations are unavailable"),
          )),
      executeArrangementAutomationOperation:
        this.options.executeArrangementAutomationOperation ??
        (() =>
          Promise.reject(
            new Error("Arrangement automation operations are unavailable"),
          )),
      executeWarpMarkerOperation:
        this.options.executeWarpMarkerOperation ??
        (() =>
          Promise.reject(new Error("Warp marker operations are unavailable"))),
      executeSpecializedDeviceOperation:
        this.options.executeSpecializedDeviceOperation === undefined
          ? () =>
              Promise.reject(
                new Error("Specialized device operations are unavailable"),
              )
          : (params) =>
              this.options.executeSpecializedDeviceOperation!(
                specializedDeviceCommandParamsSchema.parse(params),
              ),
      executeWorkflowJobOperation:
        this.options.executeWorkflowJobOperation === undefined
          ? () =>
              Promise.reject(
                new Error("Workflow job operations are unavailable"),
              )
          : (params) =>
              this.options.executeWorkflowJobOperation!(
                workflowJobCommandParamsSchema.parse(params),
              ),
      setTempo: this.options.setTempo,
      setPlaying: this.options.setPlaying,
      inspectArrangementTransport: this.options.inspectArrangementTransport,
      setArrangementLoop: this.options.setArrangementLoop,
      createCuePoint: this.options.createCuePoint,
      deleteCuePoint: this.options.deleteCuePoint,
      createTrack: this.options.createTrack,
      deleteTrack: this.options.deleteTrack,
      renameTrack: this.options.renameTrack,
      setTrackMixer: this.options.setTrackMixer,
      inspectDevices: this.options.inspectDevices,
      inspectBrowserRoots: this.options.inspectBrowserRoots,
      inspectBrowserChildren: this.options.inspectBrowserChildren,
      searchBrowser: this.options.searchBrowser,
      loadBrowserItem: this.options.loadBrowserItem,
      inspectDeviceParameters: this.options.inspectDeviceParameters,
      inspectRackChains: this.options.inspectRackChains,
      inspectRackChainDevices: this.options.inspectRackChainDevices,
      inspectDrumRackPads: this.options.inspectDrumRackPads,
      inspectDrumPadChains: this.options.inspectDrumPadChains,
      inspectDrumPadChainDevices: this.options.inspectDrumPadChainDevices,
      inspectChainMixer: this.options.inspectChainMixer,
      findDevicePosition: this.options.findDevicePosition,
      moveDevice: this.options.moveDevice,
      deleteDevice: this.options.deleteDevice,
      setChainProperties: this.options.setChainProperties,
      setChainMixer: this.options.setChainMixer,
      setDeviceEnabled: this.options.setDeviceEnabled,
      setDeviceParameter: this.options.setDeviceParameter,
      createMidiClip: this.options.createMidiClip,
      replaceMidiNotes: this.options.replaceMidiNotes,
      launchSessionClip: this.options.launchSessionClip,
      duplicateSessionClip: this.options.duplicateSessionClip,
      deleteSessionClip: this.options.deleteSessionClip,
      setSessionClipProperties: this.options.setSessionClipProperties,
      createArrangementMidiClip: this.options.createArrangementMidiClip,
      inspectArrangement: this.options.inspectArrangement,
      deleteArrangementClip: this.options.deleteArrangementClip,
      replaceArrangementMidiNotes: this.options.replaceArrangementMidiNotes,
      duplicateClipToArrangement: this.options.duplicateClipToArrangement,
      fillArrangementRegion: this.options.fillArrangementRegion,
      setArrangementClipProperties: this.options.setArrangementClipProperties,
    });
    this.#toolSets.set(state, toolSet);
    return toolSet;
  }

  async #mutationContext(
    state: ManagedSessionState,
  ): Promise<AbletonMutationAuthorizationContext> {
    const configuration = state.configuration;
    if (configuration.editScope.includes("session")) {
      return {
        activeAgentConfig: configuration,
        editScopeBindings: [],
      };
    }

    const status = await this.options.getAbletonStatus();
    if (status.state !== "connected") {
      throw new AbletonMutationAuthorizationError(
        "binding_stale",
        "Track edit scope cannot be validated while Ableton is disconnected",
      );
    }
    const snapshot = await this.options.inspectSession();
    for (const binding of configuration.boundTracks) {
      if (binding.projectId !== status.liveSetId) {
        throw new AbletonMutationAuthorizationError(
          "binding_cross_project",
          `Track binding '${binding.expectedName}' belongs to Live Set ${binding.projectId}, not ${status.liveSetId}`,
        );
      }
      const indexedTrack = snapshot.tracks[binding.trackIndex];
      if (
        indexedTrack === undefined ||
        indexedTrack.reference !== binding.trackReference ||
        indexedTrack.name !== binding.expectedName
      ) {
        throw new AbletonMutationAuthorizationError(
          "binding_stale",
          `Track binding '${binding.expectedName}' no longer matches index ${binding.trackIndex} and reference ${binding.trackReference}`,
        );
      }
      const matchingTracks = snapshot.tracks.filter(
        (track) => track.name === binding.selector.track.name,
      );
      const selectedTrack = matchingTracks[binding.selector.track.occurrence];
      if (selectedTrack === undefined) {
        throw new AbletonMutationAuthorizationError(
          "binding_missing",
          `Track selector '${binding.selector.track.name}' occurrence ${binding.selector.track.occurrence} no longer resolves`,
        );
      }
      if (selectedTrack.reference !== binding.trackReference) {
        throw new AbletonMutationAuthorizationError(
          "binding_stale",
          `Track selector '${binding.selector.track.name}' occurrence ${binding.selector.track.occurrence} resolves to a different track`,
        );
      }
    }
    return {
      activeAgentConfig: configuration,
      editScopeBindings: configuration.boundTracks,
    };
  }

  async #scopedAbletonTools(state: ManagedSessionState): Promise<Tool[]> {
    let capabilities: CapabilityDocument | undefined;
    if (this.options.getAbletonCapabilities !== undefined) {
      try {
        capabilities = await this.options.getAbletonCapabilities();
      } catch {
        // A disconnected session keeps its authorized schema and execution
        // remains guarded by the bridge's fail-closed capability checks.
      }
    }
    const tools = scopeAbletonTools(this.#abletonToolSet(state), {
      allowedToolNames: [
        ...bareToolNames(state.configuration.resolvedTools),
        SET_SQL_SEARCH_TOOL_NAME,
      ],
      ...(state.configuration.resolvedOperations === undefined
        ? {}
        : {
            allowedOperationIds: state.configuration.resolvedOperations,
          }),
      ...(capabilities === undefined
        ? {}
        : { capabilities: capabilities.capabilities }),
    });
    return tools.map((tool): Tool => {
      if (tool.handler === undefined) return tool;
      const handler = tool.handler;
      const runOperation = async (
        args: unknown,
        invocation: ToolInvocation,
        execute: () => Promise<unknown>,
      ): Promise<unknown> => {
        const requestedAt = Date.now();
        let operation;
        try {
          operation = resolveAbletonOperation(tool.name, args);
        } catch (error) {
          this.#recordRuntime(state, "agent.operation.failed", {
            toolCallId: invocation.toolCallId,
            toolName: tool.name,
            stage: "requested",
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        if (operation === undefined) return execute();
        const base = {
          toolCallId: invocation.toolCallId,
          toolName: tool.name,
          operationDescriptorId: operation.descriptor.operationId,
          action: operation.descriptor.action,
          mutationTarget: operation.descriptor.mutationTarget,
          targetIdentity: operation.lifecycleIdentity,
        };
        this.#recordRuntime(
          state,
          operation.descriptor.lifecycleEvents.requested,
          base,
        );
        try {
          this.#recordRuntime(
            state,
            operation.descriptor.lifecycleEvents.started,
            base,
          );
          const result = await execute();
          // The SDK tool boundary serializes read errors before this observer.
          // Musical context failures must not become successful read lifecycle events.
          if (
            (tool.name === "ableton_context" ||
              isDecisionReview(operation.descriptor.action)) &&
            result !== null &&
            typeof result === "object" &&
            Reflect.get(result, "resultType") === "failure"
          ) {
            const serialized = Reflect.get(result, "error") as unknown;
            const failure =
              typeof serialized === "string"
                ? parseAbletonToolFailure(serialized)
                : undefined;
            this.#recordRuntime(
              state,
              failure?.code === "cancelled"
                ? operation.descriptor.lifecycleEvents.cancelled
                : operation.descriptor.lifecycleEvents.failed,
              {
                ...base,
                durationMs: Math.max(0, Date.now() - requestedAt),
                errorCode: failure?.code ?? "context_analysis_failed",
                error:
                  failure?.message ?? "Listening analysis operation failed",
              },
            );
            return result;
          }
          this.#recordRuntime(
            state,
            operation.descriptor.lifecycleEvents.verification,
            {
              ...base,
              durationMs: Math.max(0, Date.now() - requestedAt),
              verified: isVerifiedOperationResult(result),
            },
          );
          this.#recordRuntime(
            state,
            operation.descriptor.lifecycleEvents.completed,
            {
              ...base,
              durationMs: Math.max(0, Date.now() - requestedAt),
            },
          );
          return result;
        } catch (error) {
          this.#recordRuntime(
            state,
            error instanceof Error && error.name === "AbortError"
              ? operation.descriptor.lifecycleEvents.cancelled
              : operation.descriptor.lifecycleEvents.failed,
            {
              ...base,
              durationMs: Math.max(0, Date.now() - requestedAt),
              error: error instanceof Error ? error.message : String(error),
            },
          );
          throw error;
        }
      };
      return {
        ...tool,
        handler: async (args: unknown, invocation: ToolInvocation) => {
          const argumentError = abletonToolArgumentError(
            tool.name,
            tool.parameters,
            args,
          );
          if (argumentError !== undefined) {
            const action =
              args !== null &&
              typeof args === "object" &&
              !Array.isArray(args) &&
              typeof Reflect.get(args, "action") === "string"
                ? String(Reflect.get(args, "action"))
                : undefined;
            const descriptor =
              action === undefined
                ? undefined
                : getAbletonOperationDescriptorForAction(tool.name, action);
            if (descriptor === undefined) {
              this.#recordRuntime(state, "agent.operation.failed", {
                toolCallId: invocation.toolCallId,
                toolName: tool.name,
                stage: "argument-validation",
                errorCode: argumentError.code,
                error: argumentError.message,
              });
            } else {
              const base = {
                toolCallId: invocation.toolCallId,
                toolName: tool.name,
                operationDescriptorId: descriptor.operationId,
                action: descriptor.action,
                mutationTarget: descriptor.mutationTarget,
                targetIdentity: {
                  domain: descriptor.operationId.split(".")[0] ?? tool.name,
                  action: descriptor.action,
                  targetKind: "invalid-arguments",
                  targetReferences: [],
                },
              };
              this.#recordRuntime(
                state,
                descriptor.lifecycleEvents.requested,
                base,
              );
              this.#recordRuntime(state, descriptor.lifecycleEvents.failed, {
                ...base,
                durationMs: 0,
                errorCode: argumentError.code,
                error: argumentError.message,
              });
            }
            return failureToolResult(argumentError);
          }
          const schema = listeningHostSchema(tool.name, this.options);
          if (schema) {
            const params = schema.parse(args);
            const requiresReceipt = needsApprovalReceipt(params);
            const receipt = state.listeningApprovals.get(invocation.toolCallId);
            if (requiresReceipt && receipt) {
              state.listeningApprovals.delete(invocation.toolCallId);
              if (
                !receipt.approved ||
                receipt.sdkSessionId !== invocation.sessionId ||
                receipt.input !== JSON.stringify(params) ||
                receipt.fingerprint !== JSON.stringify(receipt.resolved)
              )
                return failureToolResult(
                  new ListeningFailure(
                    "permission_denied",
                    "Arguments do not match this call's approved resolved scope",
                  ),
                );
              const signals = [
                receipt.context.signal,
                invocation.signal,
              ].filter((signal): signal is AbortSignal => signal !== undefined);
              const context = {
                ...receipt.context,
                ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
              };
              context.signal?.throwIfAborted();
              args = schema.parse(receipt.resolved);
              this.#listeningContexts.set(invocation, context);
            } else if (
              requiresReceipt &&
              (params.action === "grant-decision-agent-actions" ||
                this.options.requestToolApproval !== undefined)
            ) {
              return failureToolResult(
                new ListeningFailure(
                  "permission_denied",
                  "Operation requires a resolved approval for this exact tool call",
                ),
              );
            } else {
              const resolved = await this.#resolveListeningArguments(
                state,
                schema,
                params,
                invocation,
              );
              args = resolved.params;
            }
          }
          const executionArgs = this.#workflowExecutionArgs(
            state,
            tool.name,
            args,
            invocation,
          );
          const modelInvocation = {
            ...invocation,
            arguments: args,
            __abletonArgumentsValidated: true,
          };
          if (schema) {
            const context = this.#listeningContexts.get(invocation);
            if (context) this.#listeningContexts.set(modelInvocation, context);
          }
          const mutationTarget = this.#mutationAuthorizer.resolveMutationTarget(
            tool.name,
            args,
          );
          if (mutationTarget === undefined) {
            throw new AbletonMutationAuthorizationError(
              "unknown_tool",
              `Ableton tool ${tool.name} has no mutation classification`,
            );
          }
          if (mutationTarget === "read") {
            return runOperation(args, invocation, () =>
              Promise.resolve(handler(executionArgs, modelInvocation)),
            );
          }
          if (state.activeAgentMode === "plan") {
            this.#recordRuntime(state, "agent.plan.mutation_blocked", {
              toolName: tool.name,
              arguments: args,
            });
            throw new AbletonMutationAuthorizationError(
              "plan_mode_read_only",
              "Plan mode is read-only. Finish the plan and request approval before changing Ableton.",
            );
          }
          const requestedAt = Date.now();
          let queuedAt: number | undefined;
          let startedAt: number | undefined;
          const captureResult = await runAuthorizedAbletonMutation({
            authorizer: this.#mutationAuthorizer,
            lockManager: this.#mutationLockManager,
            getContext: () => this.#mutationContext(state),
            invocation: { toolName: tool.name, args },
            handler: () =>
              Promise.resolve(handler(executionArgs, modelInvocation)),
            deferCompletion: (result) => {
              const operation = resolveAbletonOperation(tool.name, args);
              return operation?.descriptor.duration === "long"
                ? this.#deferWorkflowJobCompletion(
                    result,
                    state,
                    modelInvocation,
                  )
                : undefined;
            },
            onLifecycle: (event) => {
              const now = Date.now();
              if (event.stage === "queued") queuedAt = now;
              if (event.stage === "started") startedAt = now;
              const operation = resolveAbletonOperation(tool.name, args);
              if (operation === undefined) return;
              const lifecycleName = {
                requested: operation.descriptor.lifecycleEvents.requested,
                policy: operation.descriptor.lifecycleEvents.policyEvaluated,
                queued: operation.descriptor.lifecycleEvents.queued,
                started: operation.descriptor.lifecycleEvents.started,
                verification: operation.descriptor.lifecycleEvents.verification,
                completed: operation.descriptor.lifecycleEvents.completed,
                failed: operation.descriptor.lifecycleEvents.failed,
                cancelled: operation.descriptor.lifecycleEvents.cancelled,
              }[event.stage];
              this.#recordRuntime(state, lifecycleName, {
                toolCallId: invocation.toolCallId,
                toolName: tool.name,
                operationDescriptorId: operation.descriptor.operationId,
                action: operation.descriptor.action,
                mutationTarget: operation.descriptor.mutationTarget,
                targetIdentity: operation.lifecycleIdentity,
                ...([
                  "verification",
                  "completed",
                  "failed",
                  "cancelled",
                ].includes(event.stage)
                  ? { durationMs: Math.max(0, now - requestedAt) }
                  : {}),
                ...(event.stage === "started" && queuedAt !== undefined
                  ? { queueDurationMs: Math.max(0, now - queuedAt) }
                  : {}),
                ...(event.stage === "verification" && startedAt !== undefined
                  ? {
                      executionDurationMs: Math.max(0, now - startedAt),
                    }
                  : {}),
                ...(event.authorization === undefined
                  ? {}
                  : { authorization: event.authorization }),
                ...(event.error === undefined
                  ? {}
                  : {
                      error:
                        event.error instanceof Error
                          ? event.error.message
                          : typeof event.error === "string"
                            ? event.error
                            : "Unknown operation failure",
                    }),
                ...(event.stage === "verification"
                  ? {
                      verified:
                        isVerifiedOperationResult(event.result) ||
                        workflowJobState(event.result)?.status === "completed",
                    }
                  : {}),
              });
            },
          });
          if (tool.name !== "ableton_listening") return captureResult;
          const captured =
            listeningOperationResultSchema.safeParse(captureResult);
          if (
            !captured.success ||
            (captured.data.action !== "play-session-and-listen" &&
              captured.data.action !== "play-scene-and-listen" &&
              captured.data.action !== "play-arrangement-and-listen") ||
            captured.data.job.contextIds.length === 0
          )
            return captureResult;
          // The capture lease has been released. Waiting for shared analysis is read-only.
          if (this.options.executeContextOperation === undefined)
            return {
              ...captured.data,
              analysisStatus: "unavailable" as const,
              analysisError:
                "Automatic analysis reader is unavailable; durable capture is preserved",
            };
          const context = this.#listeningExecutionContext(
            state,
            modelInvocation,
          );
          const request = listeningOperationParamsSchema.parse(args);
          const timeout = AbortSignal.timeout(
            Math.max(
              1,
              ("maximumDurationMs" in request
                ? request.maximumDurationMs
                : 900000) -
                (Date.now() - requestedAt),
            ),
          );
          const signal = context.signal
            ? AbortSignal.any([context.signal, timeout])
            : timeout;
          try {
            const analysis = await this.options.executeContextOperation(
              {
                action: "read-captures",
                contextIds: captured.data.job.contextIds,
                summaryBudgetBytes: Math.max(
                  1,
                  MAX_METRIC_CONTEXT_RESPONSE_BYTES -
                    8192 -
                    Buffer.byteLength(JSON.stringify(captured.data)),
                ),
              },
              { ...context, signal },
            );
            if (analysis.action !== "read-captures")
              throw new ListeningFailure(
                "invalid_result",
                "Analysis reader returned a mismatched result",
              );
            const result = listeningOperationResultSchema.parse({
              ...captured.data,
              summaries: analysis.summaries,
              analysisFailures: analysis.failures,
              analysisStatus:
                analysis.failures.length === 0 &&
                analysis.summaries.every(
                  (summary) => summary.status === "ready",
                )
                  ? "ready"
                  : analysis.summaries.some(
                        (summary) => summary.status === "ready",
                      )
                    ? "partial"
                    : analysis.failures.length > 0
                      ? "failed"
                      : ((["failed", "cancelled", "timed-out"] as const).find(
                          (status) =>
                            analysis.summaries.some(
                              (summary) => summary.status === status,
                            ),
                        ) ?? "unavailable"),
            });
            if (
              Buffer.byteLength(JSON.stringify(result)) >
              MAX_METRIC_CONTEXT_RESPONSE_BYTES
            )
              throw new ListeningFailure(
                "analysis_response_budget",
                "Listening summary exceeds its response budget",
              );
            return result;
          } catch {
            return {
              ...captured.data,
              analysisStatus: timeout.aborted
                ? ("timed-out" as const)
                : signal.aborted
                  ? ("cancelled" as const)
                  : ("failed" as const),
              analysisError:
                "Analysis wait ended without values; durable capture is preserved. Read this recorded source later; do not replay",
            };
          }
        },
      };
    });
  }

  #workflowExecutionArgs(
    state: ManagedSessionState,
    toolName: string,
    args: unknown,
    invocation: ToolInvocation,
  ): unknown {
    const ownerId = state.key;
    const correlationId = state.activeTurn?.id ?? randomUUID();
    const traceId = state.activeTurn?.trace.traceId ?? correlationId;
    const identifiers = {
      correlationId,
      causationId: invocation.toolCallId,
      traceId,
    };
    if (toolName === "ableton_recording") {
      const parsed = recordingOperationParamsSchema.safeParse(args);
      return parsed.success
        ? recordingCommandParams(parsed.data, ownerId, identifiers)
        : args;
    }
    if (toolName === "ableton_special_devices") {
      const parsed = specializedDeviceOperationParamsSchema.safeParse(args);
      return parsed.success
        ? specializedDeviceCommandParams(parsed.data, ownerId, identifiers)
        : args;
    }
    if (toolName === "ableton_workflow_jobs") {
      const parsed = workflowJobOperationParamsSchema.safeParse(args);
      return parsed.success
        ? workflowJobCommandParams(parsed.data, ownerId)
        : args;
    }
    return args;
  }

  #defaultSessionConfiguration(): AgentSessionConfiguration {
    const resolution = resolveToolPatterns(
      ["ableton_*"],
      abletonToolMetadata.map(({ name }) => name),
      {
        operations: abletonToolOperationPatterns,
        compatibilityAliases: abletonCompatibilityAliases,
      },
    );
    return {
      instanceId: DEFAULT_AGENT_INSTANCE_KEY,
      productionSessionId: DEFAULT_AGENT_INSTANCE_KEY,
      definitionName: DEFAULT_AGENT_DEFINITION_NAME,
      label: DEFAULT_AGENT_LABEL,
      description: DEFAULT_AGENT_DESCRIPTION,
      systemPrompt: DEFAULT_AGENT_PROMPT,
      resolvedTools: resolution.tools,
      resolvedOperations: resolution.operationIds,
      editScope: ["session"],
      boundTracks: [],
      skills: [],
      availableSkills: [],
    };
  }

  #assertExternalInstanceId(instanceId: string): void {
    if (instanceId === DEFAULT_AGENT_INSTANCE_KEY) {
      throw new Error("Managed agent instance id is reserved");
    }
  }

  #createState(
    key: string,
    configuration: AgentSessionConfiguration,
    exposeInstanceId: boolean,
  ): ManagedSessionState {
    return {
      key,
      configuration,
      exposeInstanceId,
      signalTargetId: exposeInstanceId ? configuration.instanceId : key,
      session: undefined,
      appliedReasoningSummary: undefined,
      shellSandboxed: false,
      unsubscribe: undefined,
      inFlightTurns: 0,
      queuedTurns: 0,
      turnQueue: Promise.resolve(),
      turnKind: undefined,
      activeAgentMode: undefined,
      preparedContextListener: undefined,
      activeTurn: undefined,
      automaticDrainScheduled: false,
      pendingAutomatic: new Map(),
      operations: new Map(),
      subagents: new Map(),
      knownSubagents: new Map(),
      subagentToolCalls: new Map(),
      subagentMcQuestions: new Map(),
      subagentRecreationChallenges: new Map(),
      activeRecreationChallenges: new Map(),
      listeningAbortController: new AbortController(),
      listeningPasses: new Map(),
      listeningInvocations: new Set(),
      listeningApprovals: new Map(),
      permissionRejections: new Map(),
      directPlanRequests: new Map(),
      invokedSkills: new Set(),
      artifactDraft: undefined,
      artifactWorkspace: undefined,
      artifactWorkspaceQueue: Promise.resolve(),
      artifactFileWrites: new Map(),
      artifactReviewRequests: new Map(),
      elicitationRequests: new Map(),
    };
  }

  #shellSandboxSupport(state: ManagedSessionState): Promise<boolean> {
    this.#shellSandboxSupported ??= (async () => {
      const startedAt = Date.now();
      this.#recordRuntime(state, "agent.shell_sandbox.queued", {});
      this.#recordRuntime(state, "agent.shell_sandbox.started", {});
      try {
        const support = await this.#requireClient().getSandboxHostSupport?.();
        const supported = support?.supported === true;
        this.#recordRuntime(state, "agent.shell_sandbox.completed", {
          supported,
          ...(support?.reason === undefined
            ? {}
            : { reason: support.reason.slice(0, 512) }),
          ...(support === undefined ? { reason: "not_reported" } : {}),
          durationMs: Date.now() - startedAt,
        });
        return supported;
      } catch (error) {
        this.#shellSandboxSupported = undefined;
        this.#recordRuntime(state, "agent.shell_sandbox.failed", {
          error: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - startedAt,
        });
        return false;
      }
    })();
    return this.#shellSandboxSupported;
  }

  #requireClient(): CopilotClientAdapter {
    if (this.#client === undefined) {
      throw new Error("Copilot agent service is not started");
    }
    return this.#client;
  }

  #requireDefaultState(): ManagedSessionState {
    const state = this.#states.get(DEFAULT_AGENT_INSTANCE_KEY);
    if (state?.session === undefined) {
      throw new Error("Copilot agent service is not started");
    }
    return state;
  }

  #requireManagedState(instanceId: string): ManagedSessionState {
    const state = this.#states.get(instanceId);
    if (state?.session === undefined) {
      throw new Error(`Managed agent '${instanceId}' is not active`);
    }
    return state;
  }

  #findStateBySignalTargetId(
    signalTargetId: string,
  ): ManagedSessionState | undefined {
    return [...this.#states.values()].find(
      (state) => state.signalTargetId === signalTargetId,
    );
  }

  #eventAttribution(state: ManagedSessionState): {
    agentInstanceId?: string;
    sdkSessionId?: string;
  } {
    return {
      ...(state.exposeInstanceId
        ? { agentInstanceId: state.configuration.instanceId }
        : {}),
      ...(state.session?.sessionId === undefined
        ? {}
        : { sdkSessionId: state.session.sessionId }),
    };
  }

  #publishWorkingUpdate(
    state: ManagedSessionState,
    update: AgentWorkingUpdate,
  ): void {
    this.options.events.publish({
      type: "agent.working_update",
      update,
      ...this.#eventAttribution(state),
    });
  }

  #finishWorkingTurn(
    state: ManagedSessionState,
    turn: InstrumentedTurn,
    outcome: Extract<AgentWorkingUpdate, { kind: "finished" }>["outcome"],
    occurredAt: string,
    detail?: string,
  ): void {
    if (turn.workingTerminalPublished) return;
    turn.workingTerminalPublished = true;
    const boundedDetail =
      detail === undefined
        ? undefined
        : boundedPlanText(detail, MAX_WORKING_CONTENT_LENGTH);
    this.#publishWorkingUpdate(state, {
      kind: "finished",
      activityId: turn.id,
      outcome,
      ...(boundedDetail === undefined ? {} : { detail: boundedDetail }),
      occurredAt,
    });
    this.#recordRuntime(
      state,
      `agent.working.${outcome}`,
      {
        activityId: turn.id,
        ...(boundedDetail === undefined ? {} : { detail: boundedDetail }),
        durationMs:
          turn.startedAt === undefined
            ? undefined
            : Date.now() - turn.startedAt,
      },
      {
        trace: turn.trace,
        ...(state.session?.sessionId === undefined
          ? {}
          : { sessionId: state.session.sessionId }),
      },
    );
  }

  #runtimeTrace(
    trace: MutableRuntimeTrace | undefined,
  ): AgentRuntimeTraceContext | undefined {
    if (trace === undefined) return undefined;
    return {
      traceId: trace.traceId,
      turnId: trace.turnId,
      occurrenceIds: [...trace.occurrenceIds],
      deliveryIds: [...trace.deliveryIds],
    };
  }

  #recordRuntime(
    state: ManagedSessionState,
    type: string,
    data: Readonly<Record<string, unknown>>,
    options: {
      occurredAt?: string;
      trace?: MutableRuntimeTrace | undefined;
      sessionId?: string;
    } = {},
  ): void {
    const observer = this.options.runtimeObserver;
    if (observer === undefined) return;
    try {
      const sessionId = options.sessionId ?? state.session?.sessionId;
      const trace = this.#runtimeTrace(
        options.trace ?? state.activeTurn?.trace,
      );
      observer.enqueue({
        type,
        occurredAt: options.occurredAt ?? new Date().toISOString(),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(state.exposeInstanceId
          ? { agentInstanceId: state.configuration.instanceId }
          : {}),
        ...(trace === undefined ? {} : { trace }),
        data,
      });
    } catch (error) {
      this.#logger.warn("Runtime observer rejected an event", {
        type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #newTurn(
    origin: AgentPromptOrigin,
    prompt: string,
    identifiers: {
      traceId?: string;
      occurrenceIds?: readonly string[];
      deliveryIds?: readonly string[];
      agentMode?: AgentMode;
    } = {},
  ): InstrumentedTurn {
    const id = randomUUID();
    return {
      id,
      queuedAt: Date.now(),
      origin,
      prompt,
      finalObserved: false,
      startedAt: undefined,
      terminalRecorded: false,
      toolStarted: false,
      retryAttempted: false,
      workingTerminalPublished: false,
      timeout: undefined,
      ...(identifiers.agentMode === undefined
        ? {}
        : { agentMode: identifiers.agentMode }),
      trace: {
        traceId: identifiers.traceId ?? id,
        turnId: id,
        occurrenceIds: [...(identifiers.occurrenceIds ?? [])],
        deliveryIds: [...(identifiers.deliveryIds ?? [])],
      },
    };
  }

  #recordPromptContext(
    state: ManagedSessionState,
    origin: "live-event.next-prompt" | "output.next-prompt",
    prompt: string,
    occurrenceIds: readonly string[],
    deliveryIds: readonly string[],
  ): void {
    const turn = state.activeTurn;
    if (turn !== undefined) {
      turn.trace.occurrenceIds.push(
        ...occurrenceIds.filter(
          (identifier) => !turn.trace.occurrenceIds.includes(identifier),
        ),
      );
      turn.trace.deliveryIds.push(
        ...deliveryIds.filter(
          (identifier) => !turn.trace.deliveryIds.includes(identifier),
        ),
      );
    }
    this.#recordRuntime(
      state,
      "agent.prompt.context",
      { origin, prompt, occurrenceIds, deliveryIds },
      { trace: turn?.trace },
    );
  }

  #scopedSignalContext(
    state: ManagedSessionState,
  ): SignalContextOptions | undefined {
    const signalContext = this.options.signalContext;
    if (signalContext?.provider === undefined) return signalContext;
    return {
      ...signalContext,
      provider: {
        getPendingContexts: () =>
          signalContext.provider!.getPendingContexts(state.signalTargetId),
        markDelivered: async (...[, deliveryIds]) =>
          signalContext.provider!.markDelivered(
            state.signalTargetId,
            deliveryIds,
          ),
      },
    };
  }

  #scopedLiveEventContext(
    state: ManagedSessionState,
  ): LiveEventContextOptions | undefined {
    const liveEventContext = this.options.liveEventContext;
    if (liveEventContext?.provider === undefined) return liveEventContext;
    return {
      ...liveEventContext,
      provider: {
        getPendingLiveEventContexts: () =>
          liveEventContext.provider!.getPendingLiveEventContexts(
            state.signalTargetId,
          ),
        markLiveEventContextsDelivered: async (...[, deliveryIds]) =>
          liveEventContext.provider!.markLiveEventContextsDelivered(
            state.signalTargetId,
            deliveryIds,
          ),
      },
    };
  }

  async #readSkillBody(
    state: ManagedSessionState,
    skillName: string,
    requireEnabled: boolean,
    prompt?: string,
  ): Promise<string> {
    if (
      requireEnabled &&
      !state.invokedSkills.has(skillName) &&
      !this.#enabledSkills(state).some((skill) => skill.name === skillName)
    ) {
      throw new Error(
        `Skill '${skillName}' is not enabled for managed agent '${state.configuration.instanceId}'.`,
      );
    }
    const trimmedPrompt = prompt?.trim() ?? "";
    const startedAt = Date.now();
    this.#recordRuntime(state, "agent.skill.read.queued", {
      skillName,
      ...(trimmedPrompt.length === 0
        ? {}
        : { promptLength: trimmedPrompt.length }),
    });
    this.#recordRuntime(state, "agent.skill.read.started", {
      skillName,
      ...(trimmedPrompt.length === 0
        ? {}
        : { promptLength: trimmedPrompt.length }),
    });
    try {
      const descriptor =
        this.options.resolveSkill === undefined
          ? state.configuration.availableSkills?.find(
              (skill) => skill.name === skillName,
            )
          : await this.options.resolveSkill(
              state.configuration.productionSessionId,
              skillName,
            );
      if (descriptor === undefined)
        throw new Error(`Unknown skill '/${skillName}'.`);
      const document = await readSkillDocument(
        descriptor.sourcePath,
        skillName,
      );
      if (document.fingerprint !== descriptor.fingerprint) {
        throw new Error(
          `Skill '${skillName}' changed while it was being loaded. Try again.`,
        );
      }
      let content = document.body;
      const programs = await listSkillPrograms(descriptor.sourcePath);
      if (programs.length > 0) {
        const firstToken = trimmedPrompt.split(/\s+/u)[0];
        if (firstToken !== undefined && programs.includes(firstToken)) {
          const programBody = await readSkillProgram(
            descriptor.sourcePath,
            firstToken,
          );
          content = `${content}\n\n## Selected program: ${firstToken}\n\n${programBody}`;
        } else {
          content = `${content}\n\nAvailable programs (pass in prompt, e.g. skill(skill_name="${skillName}", prompt="<name>")): ${programs.join(", ")}`;
        }
      }
      this.#recordRuntime(state, "agent.skill.read.completed", {
        skillName,
        fingerprint: document.fingerprint,
        characters: content.length,
        durationMs: Date.now() - startedAt,
      });
      return content;
    } catch (error) {
      this.#recordRuntime(state, "agent.skill.read.failed", {
        skillName,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async #prepareSkillInvocation(
    state: ManagedSessionState,
    input: string | SkillInvocation,
  ): Promise<string> {
    const invocation =
      typeof input === "string" ? parseSkillInvocation(input) : input;
    if (invocation === undefined) {
      throw new Error(
        "Skill invocation must use /skill-name followed by an optional request.",
      );
    }
    const skillName = skillNameSchema.parse(invocation.skillName);
    state.invokedSkills.add(skillName);
    const authoring =
      this.options.artifactAuthoring === undefined
        ? undefined
        : authoringKindForSkill(skillName);
    const parsed =
      authoring === undefined
        ? { request: invocation.request }
        : parseArtifactScopeToken(invocation.request);
    const body = await this.#readSkillBody(
      state,
      skillName,
      false,
      parsed.request,
    );
    const draftNote =
      authoring === undefined
        ? undefined
        : await this.#openArtifactDraft(state, skillName, parsed.scope);
    return formatDirectSkillPrompt(
      skillName,
      draftNote === undefined ? body : `${body}\n\n${draftNote}`,
      parsed.request,
    );
  }

  #enabledSkills(state: ManagedSessionState): AgentSkillDescriptor[] {
    return enabledSkillDescriptors(
      state.configuration,
      this.options.artifactAuthoring !== undefined,
    );
  }

  async #openArtifactDraft(
    state: ManagedSessionState,
    skillName: string,
    scope: ArtifactDraft["requestedScope"],
  ): Promise<string> {
    const kind = authoringKindForSkill(skillName)!;
    if (state.activeTurn?.recreationEvaluation)
      throw new Error(
        "Recreation evaluation is read-only for memory and skills.",
      );
    const port = this.options.artifactAuthoring!;
    const workspace = this.#artifactWorkspace(state);
    const existing = state.artifactDraft;
    if (existing !== undefined) {
      if (existing.kind === kind && scope === undefined) {
        return existing.describe(workspace.root);
      }
      if (
        state.artifactReviewRequests.size > 0 ||
        (await this.#artifactWorkspaceHasChanges(workspace))
      ) {
        throw new Error(
          `A ${existing.kind} draft is already open; submit or discard it before starting another.`,
        );
      }
      this.#closeArtifactDraft(state, "replaced");
    }
    const startedAt = Date.now();
    this.#recordRuntime(state, "agent.artifact_draft.queued", {
      kind,
      skillName,
      requestedScope: scope,
    });
    this.#recordRuntime(state, "agent.artifact_draft.started", {
      kind,
      skillName,
    });
    try {
      const context = await port.loadContext(
        state.configuration.productionSessionId,
      );
      const draft = new ArtifactDraft(kind, skillName, context, scope);
      const files = await this.#seedArtifactWorkspace(state, context, true);
      state.artifactDraft = draft;
      this.#recordRuntime(state, "agent.artifact_draft.completed", {
        draftId: draft.id,
        kind,
        targetScope: kind === "skill" ? draft.skillScope : scope,
        workspaceFiles: files,
        unavailableScopes: (kind === "memory"
          ? context.memory
          : context.skillScopes
        )
          .filter(({ available }) => !available)
          .map(({ scope: unavailable }) => unavailable),
        durationMs: Date.now() - startedAt,
      });
      return draft.describe(workspace.root);
    } catch (error) {
      this.#recordRuntime(state, "agent.artifact_draft.failed", {
        kind,
        skillName,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  #closeArtifactDraft(state: ManagedSessionState, reason: string): void {
    const draft = state.artifactDraft;
    if (draft === undefined) return;
    state.artifactDraft = undefined;
    // Unpublished edits must not linger as if they were saved memory.
    if (reason !== "published") {
      void this.#seedArtifactWorkspace(state, draft.context, false).catch(
        () => undefined,
      );
    }
    if (reason === "published" || reason === "discarded") return;
    this.#recordRuntime(state, "agent.artifact_draft.cancelled", {
      draftId: draft.id,
      kind: draft.kind,
      reason,
      changes: draft.changeCount,
      durationMs: Date.now() - draft.openedAt,
    });
  }

  #artifactWorkspace(state: ManagedSessionState): ArtifactWorkspace {
    state.artifactWorkspace ??= ArtifactWorkspace.forSession(
      this.#artifactWorkspaceDirectory,
      state.configuration.productionSessionId,
    );
    return state.artifactWorkspace;
  }

  async #artifactWorkspaceHasChanges(
    workspace: ArtifactWorkspace,
  ): Promise<boolean> {
    try {
      return (await workspace.changes()).size > 0;
    } catch {
      return true;
    }
  }

  /**
   * Replaces the workspace with `context`. Read-only refreshes are skipped
   * while a draft is open so they never overwrite the agent's edits.
   */
  async #seedArtifactWorkspace(
    state: ManagedSessionState,
    context: ArtifactAuthoringContext,
    forDraft: boolean,
  ): Promise<number | undefined> {
    const workspace = this.#artifactWorkspace(state);
    const run = state.artifactWorkspaceQueue.then(async () => {
      if (!forDraft && state.artifactDraft !== undefined) return undefined;
      const startedAt = Date.now();
      this.#recordRuntime(state, "agent.artifact_workspace.started", {
        purpose: forDraft ? "draft" : "refresh",
      });
      try {
        const files = await workspace.seed(context);
        this.#recordRuntime(state, "agent.artifact_workspace.completed", {
          purpose: forDraft ? "draft" : "refresh",
          files,
          durationMs: Date.now() - startedAt,
        });
        return files;
      } catch (error) {
        this.#recordRuntime(state, "agent.artifact_workspace.failed", {
          purpose: forDraft ? "draft" : "refresh",
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
    state.artifactWorkspaceQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #removeArtifactWorkspace(state: ManagedSessionState): void {
    const workspace = state.artifactWorkspace;
    if (workspace === undefined) return;
    state.artifactWorkspace = undefined;
    // A replacement state for the same production session reuses the folder.
    const productionSessionId = state.configuration.productionSessionId;
    for (const other of this.#states.values()) {
      if (
        other !== state &&
        other.configuration.productionSessionId === productionSessionId
      ) {
        return;
      }
    }
    state.artifactWorkspaceQueue = state.artifactWorkspaceQueue.then(() =>
      workspace.remove().catch((error: unknown) => {
        this.#recordRuntime(state, "agent.artifact_workspace.failed", {
          purpose: "remove",
          error: error instanceof Error ? error.message : String(error),
        });
      }),
    );
  }

  #artifactWorkspaceAccess(
    state: ManagedSessionState,
  ): ArtifactWorkspaceAccess | undefined {
    if (this.options.artifactAuthoring === undefined) return undefined;
    const draft = state.activeTurn?.recreationEvaluation
      ? undefined
      : state.artifactDraft;
    return {
      root: this.#artifactWorkspace(state).root,
      extraReadRoots: [this.#largeOutputDirectory],
      ...(draft === undefined
        ? {}
        : {
            draft: {
              kind: draft.kind,
              reviewPending: state.artifactReviewRequests.size > 0,
              writableScopes: draft.writableMemoryScopes,
            },
          }),
    };
  }

  #requireArtifactDraft(state: ManagedSessionState): ArtifactDraft {
    const draft = state.artifactDraft;
    if (draft === undefined) {
      throw new Error(
        "No draft is open. Load the update-memory or learn-skill skill first.",
      );
    }
    if (state.artifactReviewRequests.size > 0) {
      throw new Error("The draft is waiting for the user's review.");
    }
    return draft;
  }

  #artifactTools(state: ManagedSessionState): Tool[] {
    if (this.options.artifactAuthoring === undefined) return [];
    return [
      createSubmitArtifactDraftTool(async (summary) =>
        this.#submitArtifactDraft(state, summary),
      ),
    ];
  }

  /**
   * Waits for file edits the model issued alongside submit, so a parallel
   * `create` is collected rather than racing the review.
   */
  async #settleArtifactFileWrites(state: ManagedSessionState): Promise<void> {
    if (state.artifactFileWrites.size === 0) return;
    const pending = [...state.artifactFileWrites.keys()];
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      Promise.all(
        pending.map(
          (toolCallId) =>
            new Promise<void>((resolve) => {
              const previous = state.artifactFileWrites.get(toolCallId);
              if (previous === undefined) return resolve();
              state.artifactFileWrites.set(toolCallId, () => {
                previous();
                resolve();
              });
            }),
        ),
      ).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ARTIFACT_FILE_WRITE_SETTLE_MS);
      }),
    ]);
    clearTimeout(timer);
    this.#recordRuntime(state, "agent.artifact_draft.progress", {
      action: "await_file_writes",
      pending: pending.length,
      settled,
      durationMs: Date.now() - startedAt,
    });
    if (!settled) {
      throw new Error(
        "A file edit is still running. Wait for it to finish, then submit again.",
      );
    }
  }

  async #submitArtifactDraft(
    state: ManagedSessionState,
    summary: string,
  ): Promise<string> {
    if (state.activeTurn?.recreationEvaluation)
      throw new Error("Cannot publish drafts during recreation evaluation.");
    this.#requireArtifactDraft(state);
    await this.#settleArtifactFileWrites(state);
    const draft = this.#requireArtifactDraft(state);
    const changes = await this.#artifactWorkspace(state).changes();
    draft.applyWorkspaceChanges(changes);
    this.#recordRuntime(state, "agent.artifact_draft.progress", {
      draftId: draft.id,
      action: "collect",
      changes: [...changes].map(([path, content]) => ({
        path,
        change: content === null ? "deleted" : "written",
        characters: content?.length ?? 0,
      })),
    });
    const requestId = randomUUID();
    const review = draft.review(requestId, summary);
    const sessionId = state.session?.sessionId ?? "";
    const autoApproveMemory =
      draft.kind === "memory" &&
      this.options.shouldAutoApproveMemory?.(state.configuration.instanceId) ===
        true;
    this.#recordRuntime(
      state,
      "agent.artifact_review.requested",
      {
        requestId,
        draftId: draft.id,
        kind: draft.kind,
        revision: review.revision,
        ...(autoApproveMemory ? { autoApproved: true } : {}),
        files: review.files.map(({ id, change, scope }) => ({
          id,
          change,
          scope,
        })),
      },
      { sessionId },
    );
    let result: ArtifactReviewResolutionResult & { feedback?: string };
    if (autoApproveMemory) {
      const attributes = {
        requestId,
        draftId: draft.id,
        kind: draft.kind,
        revision: review.revision,
        autoApproved: true,
      };
      const trace = { sessionId };
      this.#recordRuntime(
        state,
        "agent.artifact_review.approved",
        { ...attributes, durationMs: 0 },
        trace,
      );
      const startedAt = Date.now();
      this.#recordRuntime(
        state,
        "agent.artifact_publish.started",
        attributes,
        trace,
      );
      try {
        const publication = draft.publication(review);
        const published = await this.options.artifactAuthoring!.publish(
          state.configuration.productionSessionId,
          publication,
        );
        this.#recordRuntime(
          state,
          "agent.artifact_publish.completed",
          {
            ...attributes,
            published: published.published,
            durationMs: Date.now() - startedAt,
          },
          trace,
        );
        this.#closeArtifactDraft(state, "published");
        result = { outcome: "published", published: published.published };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.#recordRuntime(
          state,
          "agent.artifact_publish.failed",
          { ...attributes, error: message, durationMs: Date.now() - startedAt },
          trace,
        );
        this.#closeArtifactDraft(state, "discarded");
        result = { outcome: "publish_failed", error: message };
      }
      this.options.events.publish({
        type: "agent.artifact_review_completed",
        requestId,
        draftId: draft.id,
        kind: draft.kind,
        outcome: result.outcome,
        ...(result.error === undefined ? {} : { error: result.error }),
        ...(result.published === undefined
          ? {}
          : { published: result.published }),
        ...this.#eventAttribution(state),
      });
    } else {
      this.options.events.publish({
        type: "agent.artifact_review_requested",
        request: review,
        ...this.#eventAttribution(state),
      });
      const resumeTimeout = this.#pauseActiveTurnTimeout(
        state,
        "artifact_review",
        requestId,
      );
      result = await new Promise<
        ArtifactReviewResolutionResult & { feedback?: string }
      >((resolve) => {
        state.artifactReviewRequests.set(requestId, {
          sessionId,
          startedAt: Date.now(),
          draft,
          review,
          resolve: (value) => {
            resumeTimeout();
            resolve(value);
          },
        });
      });
    }
    switch (result.outcome) {
      case "published":
        return `Published: ${(result.published ?? [])
          .map(({ scope, path, change }) => `${change} ${path} (${scope})`)
          .join("; ")}. The draft is closed.`;
      case "changes_requested":
        return `The user requested changes${
          result.feedback === undefined ? "." : `: ${result.feedback}`
        } Revise the files in the workspace, then call ${SUBMIT_ARTIFACT_DRAFT_TOOL_NAME} again.`;
      case "discarded":
        return `The user discarded the draft${
          result.feedback === undefined ? "." : `: ${result.feedback}`
        } Nothing was saved. Do not resubmit unless asked.`;
      case "publish_failed":
        return `Publishing failed and nothing was saved: ${result.error ?? "unknown error"}. Load the skill again, re-read the current files, and resubmit if the change is still wanted.`;
      case "cancelled":
        return "The review was cancelled. Nothing was saved.";
    }
  }

  #cancelPendingArtifactReviews(
    state: ManagedSessionState,
    reason: string,
  ): void {
    for (const [requestId, pending] of state.artifactReviewRequests) {
      pending.resolve({ outcome: "cancelled" });
      this.#recordRuntime(
        state,
        "agent.artifact_review.cancelled",
        {
          requestId,
          draftId: pending.draft.id,
          reason,
          durationMs: Date.now() - pending.startedAt,
        },
        { sessionId: pending.sessionId },
      );
      this.options.events.publish({
        type: "agent.artifact_review_completed",
        requestId,
        draftId: pending.draft.id,
        kind: pending.draft.kind,
        outcome: "cancelled",
        ...this.#eventAttribution(state),
      });
    }
    state.artifactReviewRequests.clear();
    for (const settle of state.artifactFileWrites.values()) settle();
    state.artifactFileWrites.clear();
    this.#closeArtifactDraft(state, reason);
  }

  async #memoryIndexText(
    state: ManagedSessionState,
  ): Promise<string | undefined> {
    const port = this.options.artifactAuthoring;
    if (port === undefined) return undefined;
    let context: ArtifactAuthoringContext;
    try {
      context = await port.loadContext(state.configuration.productionSessionId);
    } catch (error) {
      this.#recordRuntime(state, "agent.memory_index.failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
    await this.#seedArtifactWorkspace(state, context, false).catch(
      () => undefined,
    );
    const section = formatMemorySystemSection(
      context.memory.filter(({ available }) => available),
    );
    return section === undefined
      ? undefined
      : `${section}\nRead topics with view at ${this.#artifactWorkspace(state).root}/memory/{scope}/{topic}.md.`;
  }

  #skillTool(state: ManagedSessionState): Tool | undefined {
    if (
      this.#enabledSkills(state).length === 0 &&
      !(state.configuration.delegates ?? []).some(
        (delegate) => delegate.skills.length > 0,
      )
    )
      return undefined;
    return defineTool(SKILL_TOOL_NAME, {
      overridesBuiltInTool: true,
      description:
        "Loads the instructions for a skill enabled for the active agent, with optional prompt arguments equivalent to invoking /skill-name <prompt>.",
      parameters: z
        .object({
          skill_name: skillNameSchema.describe(
            "Name of a skill listed in the system skill instructions",
          ),
          prompt: z
            .string()
            .max(4000)
            .optional()
            .describe(
              "Optional arguments or request context for the skill, equivalent to the text after /skill-name.",
            ),
        })
        .strict(),
      handler: async ({ skill_name, prompt }, invocation) => {
        const formatResult = (body: string, request: string): string =>
          request.length === 0
            ? body
            : `${body}\n\nApply these skill instructions to the following request:\n\n${request}`;
        const rawPrompt = prompt?.trim() ?? "";
        if (invocation.agentId !== undefined) {
          const delegate = this.#invokingDelegate(state, invocation.agentId);
          if (delegate === undefined || !delegate.skills.includes(skill_name)) {
            throw new Error(
              `Skill '${skill_name}' is not enabled for sub-agent '${delegate?.definitionName ?? invocation.agentId}'.`,
            );
          }
          const body = await this.#readSkillBody(
            state,
            skill_name,
            false,
            rawPrompt,
          );
          return formatResult(body, rawPrompt);
        }
        const authoring =
          this.options.artifactAuthoring === undefined
            ? undefined
            : authoringKindForSkill(skill_name);
        const parsed =
          authoring === undefined
            ? { request: rawPrompt }
            : parseArtifactScopeToken(rawPrompt);
        const body = await this.#readSkillBody(
          state,
          skill_name,
          true,
          parsed.request,
        );
        if (skill_name === recreationEvalSkill && state.activeTurn)
          state.activeTurn.recreationEvaluation = true;
        const draftNote =
          authoring === undefined
            ? undefined
            : await this.#openArtifactDraft(state, skill_name, parsed.scope);
        return formatResult(
          draftNote === undefined ? body : `${body}\n\n${draftNote}`,
          parsed.request,
        );
      },
    }) as Tool;
  }

  #invokingDelegate(
    state: ManagedSessionState,
    agentId: string,
  ): AgentDelegateConfiguration | undefined {
    const name =
      state.subagents.get(agentId)?.name ??
      state.knownSubagents.get(agentId)?.name;
    return name === undefined
      ? undefined
      : state.configuration.delegates?.find(
          (delegate) => delegate.definitionName === name,
        );
  }

  #subagentCustomAgents(
    state: ManagedSessionState,
    sessionToolNames: readonly string[],
    guidance: (toolNames: readonly string[]) => string,
  ): CustomAgentConfig[] {
    if (!sessionToolNames.includes(TASK_TOOL_NAME)) return [];
    const parentOnlyTools = new Set<string>([
      ...EXPLICIT_ONLY_BUILTIN_TOOL_NAMES,
      ASK_USER_TOOL_NAME,
      EXIT_PLAN_MODE_TOOL_NAME,
      WRITE_PLAN_TOOL_NAME,
      ANSWER_MC_QUESTION_TOOL_NAME,
      GRADE_RECREATION_CHALLENGE_TOOL_NAME,
    ]);
    const delegatableTools = sessionToolNames.filter(
      (name) => !parentOnlyTools.has(name),
    );
    const availableSkills = new Map(
      (state.configuration.availableSkills ?? []).map((skill) => [
        skill.name,
        skill,
      ]),
    );
    const agents: CustomAgentConfig[] = [];
    for (const delegate of state.configuration.delegates ?? []) {
      if (delegate.definitionName === state.configuration.definitionName) {
        continue;
      }
      const skills = delegate.skills.flatMap((name) => {
        const skill = availableSkills.get(name);
        return skill === undefined ? [] : [skill];
      });
      const tools = delegatableTools.filter(
        (name) =>
          delegate.resolvedTools.includes(name) ||
          (name === SKILL_TOOL_NAME && skills.length > 0),
      );
      if (tools.length === 0) {
        this.#recordRuntime(state, "agent.subagent.unavailable", {
          definitionName: delegate.definitionName,
          reason: "no_shared_tools",
        });
        continue;
      }
      const skillInstructions = formatSkillSystemInstructions(skills);
      agents.push({
        name: delegate.definitionName,
        displayName: delegate.label,
        description: delegate.description,
        prompt: [
          `${delegate.systemPrompt}${guidance(tools)}`,
          delegate.hideResultFromParent === true
            ? HIDDEN_RESULT_SUBAGENT_GUIDANCE
            : SUBAGENT_GUIDANCE,
          skillInstructions,
        ]
          .filter((value): value is string => value !== undefined)
          .join("\n\n"),
        tools,
        infer: true,
        ...(delegate.model === undefined ? {} : { model: delegate.model }),
        ...(delegate.reasoningEffort === undefined
          ? {}
          : { reasoningEffort: delegate.reasoningEffort }),
      });
    }
    return agents;
  }

  #publishPlanArtifact(
    state: ManagedSessionState,
    artifact: PlanArtifactSnapshot,
  ): void {
    this.options.events.publish({
      type: "agent.plan_artifact_changed",
      artifact,
      ...this.#eventAttribution(state),
    });
  }

  #publishPlanApproval(
    state: ManagedSessionState,
    requestId: string,
    summary: string,
    actions: readonly AgentPlanExitAction[],
    recommendedAction: AgentPlanExitAction,
    artifact: Extract<PlanArtifactSnapshot, { exists: true }>,
  ): void {
    this.options.events.publish({
      type: "agent.plan_approval_requested",
      request: {
        requestId,
        summary,
        planContent: artifact.content,
        planRevision: artifact.revision,
        planUpdatedAt: artifact.updatedAt,
        recommendedAction,
        actions,
      },
      ...this.#eventAttribution(state),
    });
  }

  async #readPlanArtifact(
    state: ManagedSessionState,
  ): Promise<PlanArtifactSnapshot> {
    const startedAt = Date.now();
    this.#recordRuntime(state, "agent.plan.artifact.read.queued", {
      productionSessionId: state.configuration.productionSessionId,
    });
    this.#recordRuntime(state, "agent.plan.artifact.read.started", {
      productionSessionId: state.configuration.productionSessionId,
    });
    try {
      const artifact = await this.#planArtifacts.read(
        state.configuration.productionSessionId,
      );
      this.#recordRuntime(state, "agent.plan.artifact.read.completed", {
        productionSessionId: state.configuration.productionSessionId,
        exists: artifact.exists,
        ...(artifact.exists
          ? { revision: artifact.revision, bytes: artifact.bytes }
          : {}),
        durationMs: Date.now() - startedAt,
      });
      this.#publishPlanArtifact(state, artifact);
      return artifact;
    } catch (error) {
      this.#recordRuntime(state, "agent.plan.artifact.read.failed", {
        productionSessionId: state.configuration.productionSessionId,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async #writePlanArtifact(
    state: ManagedSessionState,
    input: PlanArtifactWrite,
  ): Promise<PlanArtifactSnapshot> {
    const startedAt = Date.now();
    this.#recordRuntime(state, "agent.plan.artifact.write.queued", {
      productionSessionId: state.configuration.productionSessionId,
      expectedRevision: input.expectedRevision,
    });
    this.#recordRuntime(state, "agent.plan.artifact.write.started", {
      productionSessionId: state.configuration.productionSessionId,
      expectedRevision: input.expectedRevision,
    });
    try {
      const artifact = await this.#planArtifacts.write(
        state.configuration.productionSessionId,
        input,
      );
      this.#recordRuntime(state, "agent.plan.artifact.write.completed", {
        productionSessionId: state.configuration.productionSessionId,
        ...(artifact.exists
          ? { revision: artifact.revision, bytes: artifact.bytes }
          : {}),
        durationMs: Date.now() - startedAt,
      });
      this.#publishPlanArtifact(state, artifact);
      if (artifact.exists) {
        for (const candidate of this.#states.values()) {
          if (
            candidate.configuration.productionSessionId !==
            state.configuration.productionSessionId
          ) {
            continue;
          }
          for (const [requestId, pending] of candidate.directPlanRequests) {
            pending.artifact = artifact;
            this.#publishPlanApproval(
              candidate,
              requestId,
              pending.summary,
              pending.actions,
              pending.recommendedAction,
              artifact,
            );
          }
        }
      }
      return artifact;
    } catch (error) {
      this.#recordRuntime(state, "agent.plan.artifact.write.failed", {
        productionSessionId: state.configuration.productionSessionId,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
        conflict: error instanceof PlanArtifactConflictError,
      });
      throw error;
    }
  }

  async #currentSessionModel(
    state: ManagedSessionState,
  ): Promise<string | undefined> {
    try {
      const current = (await state.session?.rpc?.model?.getCurrent())?.modelId;
      if (current !== undefined && current.length > 0) return current;
    } catch {
      // Fall back to configured model if the session RPC does not report one.
    }
    return state.configuration.model ?? this.options.model;
  }

  #mcQuizTools(state: ManagedSessionState): Tool[] {
    const store = this.options.mcQuizStore;
    if (store === undefined) return [];
    const tools: Tool[] = [];
    const hasQuizzerDelegate = (state.configuration.delegates ?? []).some(
      (delegate) =>
        delegate.resolvedTools.includes(CREATE_MC_QUESTION_TOOL_NAME),
    );
    const hasListQuizDelegate = (state.configuration.delegates ?? []).some(
      (delegate) =>
        delegate.resolvedTools.includes(LIST_MC_QUESTIONS_TOOL_NAME),
    );
    if (hasListQuizDelegate) {
      tools.push(
        defineTool(LIST_MC_QUESTIONS_TOOL_NAME, {
          description:
            "Quiz sub-agent only: list prior multiple-choice quiz instances from the quiz database so you can design novel questions or pick a previously asked/failed question to retry.",
          parameters: z
            .object({
              program: z
                .string()
                .min(1)
                .max(120)
                .optional()
                .describe("Filter by training program name."),
              topic: z
                .string()
                .min(1)
                .max(200)
                .optional()
                .describe("Case-insensitive topic substring filter."),
              difficulty: z
                .enum(MC_QUIZ_DIFFICULTIES)
                .optional()
                .describe("Filter by difficulty tier."),
              outcome: z
                .enum(MC_QUIZ_HISTORY_OUTCOMES)
                .optional()
                .describe(
                  "Filter by prior result: 'all', 'failed', 'correct', or 'unanswered' (default 'all').",
                ),
              limit: z
                .number()
                .int()
                .min(1)
                .max(100)
                .optional()
                .describe(
                  "Maximum number of recent rows to return (default 20).",
                ),
            })
            .strict(),
          skipPermission: true,
          defer: "never",
          handler: async (params, invocation) => {
            if (invocation.agentId === undefined) {
              throw new Error(
                `${LIST_MC_QUESTIONS_TOOL_NAME} can only be called by a quiz sub-agent.`,
              );
            }
            const delegate = this.#invokingDelegate(state, invocation.agentId);
            if (
              delegate === undefined ||
              !delegate.resolvedTools.includes(LIST_MC_QUESTIONS_TOOL_NAME)
            ) {
              throw new Error(
                `Sub-agent '${delegate?.definitionName ?? invocation.agentId}' is not allowed to call ${LIST_MC_QUESTIONS_TOOL_NAME}.`,
              );
            }
            const questions = await store.listQuestions({
              ...(params.program === undefined
                ? {}
                : { program: params.program }),
              ...(params.topic === undefined ? {} : { topic: params.topic }),
              ...(params.difficulty === undefined
                ? {}
                : { difficulty: params.difficulty }),
              ...(params.outcome === undefined
                ? {}
                : { outcome: params.outcome }),
              ...(params.limit === undefined ? {} : { limit: params.limit }),
            });
            return { count: questions.length, questions };
          },
        }) as Tool,
      );
    }
    if (hasQuizzerDelegate) {
      tools.push(
        defineTool(CREATE_MC_QUESTION_TOOL_NAME, {
          description:
            "Quiz sub-agent only: records a multiple-choice quiz instance in the quiz database after setting up Ableton Live. Only the sanitized public prompt and choices are returned to the main agent.",
          parameters: z
            .object({
              program: z
                .string()
                .min(1)
                .max(120)
                .describe(
                  "Training program name (for example 'ear-training' or 'general').",
                ),
              topic: z
                .string()
                .min(1)
                .max(200)
                .describe("Focused topic tested by this question."),
              difficulty: z
                .enum(MC_QUIZ_DIFFICULTIES)
                .describe(
                  "Difficulty tier: easy, medium, hard, or adversarial.",
                ),
              whatItTests: z
                .string()
                .min(1)
                .max(1_000)
                .describe(
                  "Private 2-3 sentence summary of what specific perceptual or technical skill this question is designed to test and what makes it challenging (for example masking, stereo field complexity, or subtle parameter differences). Never shown to the main agent.",
                ),
              envSetup: z
                .string()
                .min(1)
                .max(4_000)
                .describe(
                  "Private natural-language description of what you configured in Ableton Live. Never shown to the main agent.",
                ),
              setupInstructions: z
                .string()
                .min(1)
                .max(2_000)
                .describe(
                  "Public instructions telling the main agent what to do before answering (for example which track/slot to listen to).",
                ),
              question: z
                .string()
                .min(1)
                .max(2_000)
                .describe("The multiple-choice question for the main agent."),
              choices: z
                .object({
                  A: z.string().min(1).max(500),
                  B: z.string().min(1).max(500),
                  C: z.string().min(1).max(500),
                  D: z.string().min(1).max(500),
                })
                .strict()
                .describe("Four answer options keyed by A, B, C, and D."),
              correctChoice: z
                .enum(MC_QUIZ_CHOICES)
                .describe("Private correct answer letter (A, B, C, or D)."),
              ifWrongInstructions: z
                .string()
                .min(1)
                .max(2_000)
                .describe(
                  "Private instructions revealed only if the main agent answers incorrectly, telling it what to inspect and how to learn from the mistake.",
                ),
              retryOfQuestionId: z
                .string()
                .min(1)
                .max(120)
                .optional()
                .describe(
                  "Optional original questionId when re-staging a prior question in retry-all or retry-failed mode.",
                ),
            })
            .strict(),
          skipPermission: true,
          defer: "never",
          handler: async (params, invocation) => {
            if (invocation.agentId === undefined) {
              throw new Error(
                `${CREATE_MC_QUESTION_TOOL_NAME} can only be called by a quiz sub-agent.`,
              );
            }
            const delegate = this.#invokingDelegate(state, invocation.agentId);
            if (
              delegate === undefined ||
              !delegate.resolvedTools.includes(CREATE_MC_QUESTION_TOOL_NAME)
            ) {
              throw new Error(
                `Sub-agent '${delegate?.definitionName ?? invocation.agentId}' is not allowed to call ${CREATE_MC_QUESTION_TOOL_NAME}.`,
              );
            }
            const identity = this.options.currentIdentityContext?.();
            const quizzerModel =
              delegate.model ?? (await this.#currentSessionModel(state));
            const { retryOfQuestionId, ...questionParams } = params;
            const created = await store.createQuestion({
              ...questionParams,
              ...(retryOfQuestionId === undefined ? {} : { retryOfQuestionId }),
              ...(quizzerModel === undefined ? {} : { quizzerModel }),
              appSessionId: state.configuration.productionSessionId,
              ...(identity?.liveSetId === undefined
                ? {}
                : { liveSetId: identity.liveSetId }),
              subagentId: invocation.agentId,
            });
            state.subagentMcQuestions.set(invocation.agentId, created);
            this.#recordRuntime(state, "quiz.mc_question.created", {
              questionId: created.questionId,
              program: created.program,
              topic: created.topic,
              difficulty: created.difficulty,
              ...(params.retryOfQuestionId === undefined
                ? {}
                : { retryOfQuestionId: params.retryOfQuestionId }),
              ...(quizzerModel === undefined ? {} : { quizzerModel }),
              subagentId: invocation.agentId,
            });
            return { questionId: created.questionId, status: "created" };
          },
        }) as Tool,
      );
    }
    tools.push(
      defineTool(ANSWER_MC_QUESTION_TOOL_NAME, {
        description:
          "Main agent only: submit your A/B/C/D answer to an active multiple-choice quiz question. Returns whether you were correct; if wrong, reveals the correct choice and remediation instructions.",
        parameters: z
          .object({
            questionId: z.string().min(1).describe("The quiz questionId."),
            choice: z
              .enum(MC_QUIZ_CHOICES)
              .describe("Your chosen answer letter: A, B, C, or D."),
            reasoning: z
              .string()
              .max(2_000)
              .optional()
              .describe(
                "Optional brief summary of the evidence behind your choice.",
              ),
          })
          .strict(),
        skipPermission: true,
        defer: "never",
        handler: async ({ questionId, choice, reasoning }, invocation) => {
          if (invocation.agentId !== undefined) {
            throw new Error(
              `${ANSWER_MC_QUESTION_TOOL_NAME} can only be called by the main agent.`,
            );
          }
          const answererModel = await this.#currentSessionModel(state);
          const result = await store.answerQuestion({
            questionId,
            choice,
            ...(reasoning === undefined ? {} : { reasoning }),
            ...(answererModel === undefined ? {} : { answererModel }),
          });
          this.#recordRuntime(state, "quiz.mc_question.answered", {
            questionId: result.questionId,
            program: result.program,
            topic: result.topic,
            difficulty: result.difficulty,
            selectedChoice: result.selectedChoice,
            isCorrect: result.isCorrect,
            ...(answererModel === undefined ? {} : { answererModel }),
          });
          return result;
        },
      }) as Tool,
    );

    const hasRecreationQuizzer = (state.configuration.delegates ?? []).some(
      (delegate) =>
        delegate.resolvedTools.includes(CREATE_RECREATION_CHALLENGE_TOOL_NAME),
    );
    const hasListRecreationDelegate = (
      state.configuration.delegates ?? []
    ).some((delegate) =>
      delegate.resolvedTools.includes(LIST_RECREATION_CHALLENGES_TOOL_NAME),
    );
    if (hasListRecreationDelegate) {
      tools.push(
        defineTool(LIST_RECREATION_CHALLENGES_TOOL_NAME, {
          description:
            "Recreation quiz sub-agent only: list prior recreation challenges from the quiz database so you can design novel rounds or retry previously failed rounds.",
          parameters: z
            .object({
              phase: z
                .enum(["train", "val"])
                .optional()
                .describe(
                  "History phase, default train. Use val for held-out evaluation questions.",
                ),
              validationRound: z
                .number()
                .int()
                .positive()
                .optional()
                .describe(
                  "For phase val with program, exact topic and difficulty: fetch the original question at this 1-based position, excluding retries. Empty means generate a new question.",
                ),
              program: z
                .enum(RECREATION_QUIZ_PROGRAMS)
                .optional()
                .describe(
                  "Filter by recreation program: listening, patch, or effect.",
                ),
              topic: z
                .string()
                .min(1)
                .max(200)
                .optional()
                .describe("Case-insensitive topic substring filter."),
              difficulty: z
                .enum(MC_QUIZ_DIFFICULTIES)
                .optional()
                .describe("Filter by difficulty tier."),
              outcome: z
                .enum(RECREATION_QUIZ_HISTORY_OUTCOMES)
                .optional()
                .describe(
                  "Filter by prior result: 'all', 'failed', 'passed', or 'ungraded' (default 'all').",
                ),
              limit: z
                .number()
                .int()
                .min(1)
                .max(100)
                .optional()
                .describe(
                  "Maximum number of recent rows to return (default 20).",
                ),
            })
            .strict(),
          skipPermission: true,
          defer: "never",
          handler: async (params, invocation) => {
            if (invocation.agentId === undefined) {
              throw new Error(
                `${LIST_RECREATION_CHALLENGES_TOOL_NAME} can only be called by a quiz sub-agent.`,
              );
            }
            const delegate = this.#invokingDelegate(state, invocation.agentId);
            if (
              delegate === undefined ||
              !delegate.resolvedTools.includes(
                LIST_RECREATION_CHALLENGES_TOOL_NAME,
              )
            ) {
              throw new Error(
                `Sub-agent '${delegate?.definitionName ?? invocation.agentId}' is not allowed to call ${LIST_RECREATION_CHALLENGES_TOOL_NAME}.`,
              );
            }
            const challenges = await store.listRecreationChallenges({
              phase: params.phase ?? "train",
              ...(params.validationRound === undefined
                ? {}
                : { validationRound: params.validationRound }),
              ...(params.program === undefined
                ? {}
                : { program: params.program }),
              ...(params.topic === undefined ? {} : { topic: params.topic }),
              ...(params.difficulty === undefined
                ? {}
                : { difficulty: params.difficulty }),
              ...(params.outcome === undefined
                ? {}
                : { outcome: params.outcome }),
              ...(params.limit === undefined ? {} : { limit: params.limit }),
            });
            return { count: challenges.length, challenges };
          },
        }) as Tool,
      );
    }

    if (hasRecreationQuizzer) {
      tools.push(
        defineTool(CREATE_RECREATION_CHALLENGE_TOOL_NAME, {
          description:
            "Recreation quiz sub-agent only: records a recreation challenge (listening, patch, or effect) after setting up Reference and Workspace in Ableton Live. Only the sanitized setup instructions and threshold are returned to the main agent.",
          parameters: z
            .object({
              validationRound: z
                .number()
                .int()
                .positive()
                .optional()
                .describe(
                  "Required for evaluation only: 1-based test round, matching the validation history lookup.",
                ),
              program: z
                .enum(RECREATION_QUIZ_PROGRAMS)
                .describe("Recreation program: listening, patch, or effect."),
              topic: z
                .string()
                .min(1)
                .max(200)
                .describe("Focused topic tested by this round."),
              difficulty: z
                .enum(MC_QUIZ_DIFFICULTIES)
                .describe(
                  "Difficulty tier: easy, medium, hard, or adversarial.",
                ),
              whatItTests: z
                .string()
                .min(1)
                .max(1_000)
                .describe(
                  "Private 2-3 sentence summary of what specific skill this challenge tests. Never shown to the main agent.",
                ),
              envSetup: z
                .string()
                .min(1)
                .max(4_000)
                .describe(
                  "Private description of the hidden Reference setup (notes, preset, or effect settings). Never shown to the main agent before grading.",
                ),
              setupInstructions: z
                .string()
                .min(1)
                .max(2_000)
                .describe(
                  "Neutral instructions for the main agent naming the Reference and Workspace track/clip locations without leaking hidden notes, preset names, or parameter values.",
                ),
              targetSpec: z
                .object({
                  presetName: z
                    .string()
                    .trim()
                    .min(1)
                    .max(255)
                    .optional()
                    .describe(
                      "Exact factory preset filename including extension, without folders. Required for patch and all factory effects.",
                    ),
                  referenceTrackIndex: z.number().int().nonnegative(),
                  referenceClipSlotIndex: z.number().int().nonnegative(),
                  workspaceTrackIndex: z.number().int().nonnegative(),
                  workspaceClipSlotIndex: z.number().int().nonnegative(),
                  referenceDeviceIndex: z
                    .number()
                    .int()
                    .nonnegative()
                    .optional(),
                  workspaceDeviceIndex: z
                    .number()
                    .int()
                    .nonnegative()
                    .optional(),
                  timingToleranceBeats: z.number().positive().max(1).optional(),
                  velocityTolerance: z
                    .number()
                    .int()
                    .min(1)
                    .max(127)
                    .optional(),
                })
                .strict()
                .describe(
                  "Structured Live target indices used for deterministic grading and no-peeking enforcement.",
                ),
              passThreshold: z
                .number()
                .min(0)
                .max(1)
                .optional()
                .describe(
                  "Listening only: override the Note IoU threshold. Patch and effect require all seven dimensions to meet the assigned challenge threshold.",
                ),
              ifWrongInstructions: z
                .string()
                .min(1)
                .max(2_000)
                .describe(
                  "Remediation instructions for failed training grades. Use 'None' for evaluation.",
                ),
              retryOfQuestionId: z
                .string()
                .min(1)
                .max(200)
                .optional()
                .describe(
                  "If retrying a prior recreation challenge, pass its challengeId here.",
                ),
            })
            .strict(),
          skipPermission: true,
          defer: "never",
          handler: async (params, invocation) => {
            if (invocation.agentId === undefined) {
              throw new Error(
                `${CREATE_RECREATION_CHALLENGE_TOOL_NAME} can only be called by a quiz sub-agent.`,
              );
            }
            const delegate = this.#invokingDelegate(state, invocation.agentId);
            if (
              delegate === undefined ||
              !delegate.resolvedTools.includes(
                CREATE_RECREATION_CHALLENGE_TOOL_NAME,
              )
            ) {
              throw new Error(
                `Sub-agent '${delegate?.definitionName ?? invocation.agentId}' is not allowed to call ${CREATE_RECREATION_CHALLENGE_TOOL_NAME}.`,
              );
            }
            const identity = this.options.currentIdentityContext?.();
            const quizzerModel =
              delegate.model ?? (await this.#currentSessionModel(state));
            const phase =
              state.knownSubagents.get(invocation.agentId)
                ?.recreationEvaluation || state.activeTurn?.recreationEvaluation
                ? "val"
                : "train";
            const targetSpec: RecreationTargetSpec = {
              ...(params.targetSpec.presetName
                ? { presetName: params.targetSpec.presetName }
                : {}),
              referenceTrackIndex: params.targetSpec.referenceTrackIndex,
              referenceClipSlotIndex: params.targetSpec.referenceClipSlotIndex,
              workspaceTrackIndex: params.targetSpec.workspaceTrackIndex,
              workspaceClipSlotIndex: params.targetSpec.workspaceClipSlotIndex,
              ...(params.targetSpec.referenceDeviceIndex === undefined
                ? {}
                : {
                    referenceDeviceIndex:
                      params.targetSpec.referenceDeviceIndex,
                  }),
              ...(params.targetSpec.workspaceDeviceIndex === undefined
                ? {}
                : {
                    workspaceDeviceIndex:
                      params.targetSpec.workspaceDeviceIndex,
                  }),
              ...(params.targetSpec.timingToleranceBeats === undefined
                ? {}
                : {
                    timingToleranceBeats:
                      params.targetSpec.timingToleranceBeats,
                  }),
              ...(params.targetSpec.velocityTolerance === undefined
                ? {}
                : { velocityTolerance: params.targetSpec.velocityTolerance }),
              ...(params.program === "listening" &&
              params.passThreshold !== undefined
                ? { passThreshold: params.passThreshold }
                : {}),
            };
            const created = await store.createRecreationChallenge({
              phase,
              ...(params.validationRound === undefined
                ? {}
                : { validationRound: params.validationRound }),
              program: params.program,
              topic: params.topic,
              difficulty: params.difficulty,
              whatItTests: params.whatItTests,
              envSetup: params.envSetup,
              setupInstructions: params.setupInstructions,
              targetSpec,
              ifWrongInstructions: params.ifWrongInstructions,
              ...(params.retryOfQuestionId === undefined
                ? {}
                : { retryOfQuestionId: params.retryOfQuestionId }),
              ...(quizzerModel === undefined ? {} : { quizzerModel }),
              appSessionId: state.configuration.productionSessionId,
              ...(identity?.liveSetId === undefined
                ? {}
                : { liveSetId: identity.liveSetId }),
              subagentId: invocation.agentId,
            });
            state.subagentRecreationChallenges.set(invocation.agentId, created);
            state.activeRecreationChallenges.set(created.challengeId, {
              challengeId: created.challengeId,
              program: created.program,
              targetSpec,
              subagentId: invocation.agentId,
            });
            this.#recordRuntime(state, "quiz.recreation_challenge.created", {
              phase,
              challengeId: created.challengeId,
              program: created.program,
              topic: created.topic,
              difficulty: created.difficulty,
              passThreshold: created.passThreshold,
              ...(params.retryOfQuestionId === undefined
                ? {}
                : { retryOfQuestionId: params.retryOfQuestionId }),
              ...(quizzerModel === undefined ? {} : { quizzerModel }),
              subagentId: invocation.agentId,
            });
            return { challengeId: created.challengeId, status: "created" };
          },
        }) as Tool,
      );
    }

    tools.push(
      defineTool(GRADE_RECREATION_CHALLENGE_TOOL_NAME, {
        description:
          "Main agent only: grade listening by MIDI Note IoU. Patch and effect score the weakest audio dimension. Returns each similarity, its change from stock, and dimensions below threshold.",
        parameters: z
          .object({
            challengeId: z
              .string()
              .min(1)
              .describe("The recreation challengeId."),
            referenceContextId: z
              .string()
              .min(1)
              .optional()
              .describe(
                "Required for 'patch' and 'effect': contextId of your ableton_listen capture of the Reference track.",
              ),
            baselineContextId: z
              .string()
              .min(1)
              .optional()
              .describe(
                "Required for patch and effect: Workspace ableton_listen contextId from before any edits this round.",
              ),
            attemptContextId: z
              .string()
              .min(1)
              .optional()
              .describe(
                "Required for 'patch' and 'effect': contextId of your latest ableton_listen capture of the Workspace track.",
              ),
            reasoning: z
              .string()
              .max(2_000)
              .optional()
              .describe("Optional brief summary of your recreation approach."),
          })
          .strict(),
        skipPermission: true,
        defer: "never",
        handler: async (params, invocation) => {
          try {
            if (invocation.agentId !== undefined) {
              throw new Error(
                `${GRADE_RECREATION_CHALLENGE_TOOL_NAME} can only be called by the main agent.`,
              );
            }
            const record = await store.getRecreationChallenge(
              params.challengeId,
            );
            if (record === undefined) {
              throw new Error(
                `Unknown recreation challenge '${params.challengeId}'.`,
              );
            }
            if (record.gradedAt !== null) {
              throw new Error(
                `Recreation challenge '${params.challengeId}' has already been graded.`,
              );
            }

            let score = 0;
            let isPassed: boolean;
            let gradeDetails: Record<string, unknown>;
            let parameterDiffs:
              ReturnType<typeof computeDeviceParameterDiffs> | undefined;

            if (record.program === "listening") {
              if (this.options.executeMidiNotesOperation === undefined) {
                throw new Error(
                  "MIDI note inspection is unavailable for listening grading.",
                );
              }
              const snapshot = await this.options.inspectSession();
              const queryClipNotes = async (
                trackIndex: number,
                sceneIndex: number,
                label: string,
              ) => {
                const track = snapshot.tracks.find(
                  (t) => t.index === trackIndex,
                );
                if (!track) {
                  throw new Error(
                    `${label} track index ${trackIndex} not found in Live session.`,
                  );
                }
                const clip = (snapshot.clips ?? []).find(
                  (c) =>
                    c.trackIndex === trackIndex && c.sceneIndex === sceneIndex,
                );
                if (!clip) {
                  throw new Error(
                    `${label} clip at track ${trackIndex}, slot ${sceneIndex} not found in Live session.`,
                  );
                }
                return this.#gradingNotes({
                  view: "session",
                  track: {
                    kind: "regular",
                    index: track.index,
                    expectedReference: track.reference,
                    expectedName: track.name,
                  },
                  sceneIndex,
                  expectedClipReference: clip.reference,
                  expectedClipName: clip.name,
                });
              };

              const [refNotes, attNotes] = await Promise.all([
                queryClipNotes(
                  record.targetSpec.referenceTrackIndex,
                  record.targetSpec.referenceClipSlotIndex,
                  "Reference",
                ),
                queryClipNotes(
                  record.targetSpec.workspaceTrackIndex,
                  record.targetSpec.workspaceClipSlotIndex,
                  "Workspace",
                ),
              ]);

              const midiGrade = gradeMidiNoteIoU(refNotes, attNotes, {
                ...(record.targetSpec.timingToleranceBeats === undefined
                  ? {}
                  : {
                      timingToleranceBeats:
                        record.targetSpec.timingToleranceBeats,
                    }),
                ...(record.targetSpec.velocityTolerance === undefined
                  ? {}
                  : { velocityTolerance: record.targetSpec.velocityTolerance }),
              });
              score = midiGrade.score;
              isPassed = score >= record.passThreshold;
              gradeDetails =
                record.phase === "val"
                  ? { kind: "midi-note-iou", score }
                  : { kind: "midi-note-iou", ...midiGrade };
            } else {
              if (
                !params.referenceContextId ||
                !params.baselineContextId ||
                !params.attemptContextId
              ) {
                throw new Error(
                  `${GRADE_RECREATION_CHALLENGE_TOOL_NAME} requires referenceContextId, baselineContextId and attemptContextId for '${record.program}' challenges.`,
                );
              }
              const listeningContext = this.#listeningExecutionContext(
                state,
                invocation,
              );
              const patchTraining =
                record.phase === "train" && record.program === "patch";
              const [refSnapshot, baselineSnapshot, attSnapshot] =
                await Promise.all([
                  this.#loadAudioMetricsForGrading(
                    params.referenceContextId,
                    listeningContext,
                    "Reference",
                    record.targetSpec,
                    patchTraining,
                  ),
                  this.#loadAudioMetricsForGrading(
                    params.baselineContextId,
                    listeningContext,
                    "Baseline",
                    record.targetSpec,
                  ),
                  this.#loadAudioMetricsForGrading(
                    params.attemptContextId,
                    listeningContext,
                    "Attempt",
                    record.targetSpec,
                  ),
                ]);
              const audioGrade = gradeAudioRecreation(
                refSnapshot,
                baselineSnapshot,
                attSnapshot,
                record.passThreshold,
              );
              score = audioGrade.score;
              isPassed = audioGrade.isPassed;
              gradeDetails = {
                kind: "audio-similarity",
                referenceContextId: params.referenceContextId,
                baselineContextId: params.baselineContextId,
                attemptContextId: params.attemptContextId,
                ...audioGrade,
                ...(patchTraining
                  ? {
                      flatnessFeedback: describeFlatness(
                        refSnapshot,
                        attSnapshot,
                      ),
                    }
                  : {}),
              };

              if (
                record.phase === "train" &&
                !isPassed &&
                record.targetSpec.referenceDeviceIndex !== undefined &&
                record.targetSpec.workspaceDeviceIndex !== undefined
              ) {
                try {
                  const snapshot = await this.options.inspectSession();
                  const refTrack = snapshot.tracks.find(
                    (t) => t.index === record.targetSpec.referenceTrackIndex,
                  );
                  const attTrack = snapshot.tracks.find(
                    (t) => t.index === record.targetSpec.workspaceTrackIndex,
                  );
                  if (refTrack && attTrack) {
                    const [refDevices, attDevices] = await Promise.all([
                      this.options.inspectDevices({
                        kind: "regular",
                        index: refTrack.index,
                        expectedReference: refTrack.reference,
                        expectedName: refTrack.name,
                        offset: 0,
                        limit: 64,
                      }),
                      this.options.inspectDevices({
                        kind: "regular",
                        index: attTrack.index,
                        expectedReference: attTrack.reference,
                        expectedName: attTrack.name,
                        offset: 0,
                        limit: 64,
                      }),
                    ]);
                    const refDev = refDevices.devices.find(
                      (d) => d.index === record.targetSpec.referenceDeviceIndex,
                    );
                    const attDev = attDevices.devices.find(
                      (d) => d.index === record.targetSpec.workspaceDeviceIndex,
                    );
                    if (refDev && attDev) {
                      const [refParams, attParams] = await Promise.all([
                        this.options.inspectDeviceParameters({
                          kind: "regular",
                          index: refTrack.index,
                          expectedReference: refTrack.reference,
                          expectedName: refTrack.name,
                          deviceIndex: refDev.index,
                          expectedDeviceReference: refDev.reference,
                          expectedDeviceName: refDev.name,
                          offset: 0,
                          limit: 256,
                        }),
                        this.options.inspectDeviceParameters({
                          kind: "regular",
                          index: attTrack.index,
                          expectedReference: attTrack.reference,
                          expectedName: attTrack.name,
                          deviceIndex: attDev.index,
                          expectedDeviceReference: attDev.reference,
                          expectedDeviceName: attDev.name,
                          offset: 0,
                          limit: 256,
                        }),
                      ]);
                      parameterDiffs = computeDeviceParameterDiffs(
                        refParams.parameters,
                        attParams.parameters,
                      );
                      gradeDetails = { ...gradeDetails, parameterDiffs };
                    }
                  }
                } catch (err) {
                  this.#logger?.warn?.("recreation.parameter_diff_failed", {
                    challengeId: record.challengeId,
                    error: err instanceof Error ? err.message : String(err),
                  });
                }
              }
            }

            const answererModel = await this.#currentSessionModel(state);
            const graded = await store.recordRecreationGrade({
              challengeId: record.challengeId,
              score,
              isPassed,
              gradeDetailsJson: JSON.stringify(gradeDetails),
              ...(params.reasoning === undefined
                ? {}
                : { reasoning: params.reasoning }),
              ...(answererModel === undefined ? {} : { answererModel }),
            });
            state.activeRecreationChallenges.delete(record.challengeId);
            this.#recordRuntime(state, "quiz.recreation_challenge.graded", {
              phase: graded.phase,
              challengeId: graded.challengeId,
              program: graded.program,
              topic: graded.topic,
              difficulty: graded.difficulty,
              score: graded.score,
              passThreshold: graded.passThreshold,
              isPassed: graded.isPassed,
              ...(answererModel === undefined ? {} : { answererModel }),
            });

            return {
              challengeId: graded.challengeId,
              phase: graded.phase,
              program: graded.program,
              topic: graded.topic,
              difficulty: graded.difficulty,
              score: graded.score,
              passThreshold: graded.passThreshold,
              isPassed: graded.isPassed,
              grade: gradeDetails,
              ...(isPassed || graded.phase === "val"
                ? {}
                : {
                    ifWrongInstructions: graded.ifWrongInstructions,
                    envSetup: graded.envSetup,
                    ...(graded.program === "listening"
                      ? {}
                      : {
                          learningDirective:
                            "Before the next round or wrap-up, follow Step 6 now. Inspect both devices and test at least two hypotheses starting from the graded Workspace. Predict a measurement change, edit one Workspace control or coupled group, then re-listen to the same passage and compare against both the previous Workspace capture and the unchanged Reference. Report predicted vs measured changes. For each transferable finding, preserve the cue, settings, before/after measurements, limitations and next action. Finish any memory submission before advancing. Do not regrade.",
                        }),
                    ...(parameterDiffs === undefined ? {} : { parameterDiffs }),
                  }),
            };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.#logger?.warn?.("recreation.grade_failed", {
              challengeId: params.challengeId,
              error: message,
            });
            return {
              resultType: "failure" as const,
              textResultForLlm: message,
              error: message,
            };
          }
        },
      }) as Tool,
    );
    return tools;
  }

  async #gradingNotes(
    target: Extract<MidiNotesOperationParams, { action: "query" }>["target"],
  ) {
    if (!this.options.executeMidiNotesOperation) {
      throw new Error("MIDI note inspection is unavailable for grading.");
    }
    const notes: MidiNoteInput[] = [];
    const limit = 256;
    while (notes.length < 2048) {
      const res = await this.options.executeMidiNotesOperation({
        action: "query",
        target,
        fromTime: 0,
        timeSpan: 1_576_800,
        fromPitch: 0,
        pitchSpan: 128,
        offset: notes.length,
        limit,
      });
      if (res.action !== "query")
        throw new Error("Expected MIDI note query result.");
      notes.push(...res.notes);
      if (notes.length >= res.total || res.notes.length < limit) break;
    }
    return notes;
  }

  async #loadAudioMetricsForGrading(
    contextId: string,
    listeningContext: ListeningExecutionContext,
    label: "Reference" | "Baseline" | "Attempt",
    patchTarget: RecreationTargetSpec,
    includeMidiTiming = false,
  ): Promise<AudioMetricsSnapshot> {
    if (this.options.executeContextOperation === undefined) {
      throw new Error(
        "Context observation reader is unavailable for audio similarity grading.",
      );
    }
    const executeContext = this.options.executeContextOperation;
    const overviewRes = await executeContext(
      {
        action: "stream-overview",
        contextId,
        includeHistorical: true,
      },
      listeningContext,
    );
    if (overviewRes.action !== "stream-overview") {
      throw new Error(
        `${label} contextId '${contextId}' did not return a metric stream overview.`,
      );
    }

    const { source, geometry } = overviewRes.overview;
    const reference = label === "Reference";
    if (
      source?.view !== "session" ||
      source.target.track.index !==
        (reference
          ? patchTarget.referenceTrackIndex
          : patchTarget.workspaceTrackIndex) ||
      source.target.sceneIndex !==
        (reference
          ? patchTarget.referenceClipSlotIndex
          : patchTarget.workspaceClipSlotIndex)
    )
      throw new Error(
        `${label} capture does not match the assigned track and clip slot. No grade recorded.`,
      );
    if (
      source.coordinate &&
      Math.abs(
        source.coordinate.endBeat -
          source.coordinate.startBeat -
          (geometry.endBeat - geometry.startBeat),
      ) > 1e-9
    )
      throw new Error(
        `${label} capture does not cover its complete clip range. No grade recorded.`,
      );
    const availableMetrics = new Set(
      overviewRes.overview.metrics
        .filter(
          (m) => m.availability === "available" && m.status === "complete",
        )
        .map((m) => m.metric),
    );

    const readMetricPages = async <
      M extends
        | "mel-bands"
        | "level"
        | "spectral-shape"
        | "spectral-centroid"
        | "attacks",
    >(
      metric: M,
    ) => {
      if (!availableMetrics.has(metric)) return undefined;
      const records: Array<
        Extract<
          NonNullable<
            Extract<
              Awaited<ReturnType<typeof executeContext>>,
              { action: "stream-records" }
            >["page"]
          >,
          { metric: M }
        >["records"][number]
      > = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 256; pageIndex++) {
        const res = await executeContext(
          {
            action: "stream-records",
            contextId,
            metric,
            limit: 64,
            includeHistorical: true,
            ...(cursor === undefined ? {} : { cursor }),
          },
          listeningContext,
        );
        if (res.action !== "stream-records")
          throw new Error(`${label}: missing ${metric} page.`);
        if (res.page !== null && res.page.metric === metric) {
          for (const rec of res.page.records) {
            records.push(rec);
          }
        }
        if (res.nextCursor === undefined) return records;
        cursor = res.nextCursor;
      }
      throw new Error(
        `${label}: incomplete ${metric} evidence after 256 pages. No grade recorded.`,
      );
    };

    const [melBands, level, spectralShape, spectralCentroid, attackRecords] =
      await Promise.all([
        readMetricPages("mel-bands"),
        readMetricPages("level"),
        readMetricPages("spectral-shape"),
        readMetricPages("spectral-centroid"),
        readMetricPages("attacks"),
      ]);

    let midiTiming: AudioMetricsSnapshot["midiTiming"];
    if (includeMidiTiming && spectralShape?.length && source.kind === "midi") {
      try {
        midiTiming = {
          tempoBpm: geometry.tempoBpm,
          notes: await this.#gradingNotes(source.target),
        };
      } catch (error) {
        this.#logger?.warn?.("recreation.flatness_timing_unavailable", {
          contextId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return {
      ...(midiTiming ? { midiTiming } : {}),
      tempoBpm: geometry.tempoBpm,
      durationBeats: geometry.endBeat - geometry.startBeat,
      sampleRate: overviewRes.overview.geometry.sampleRate,
      startSample: overviewRes.overview.geometry.startSample,
      ...(melBands === undefined ? {} : { melBands }),
      ...(level === undefined ? {} : { level }),
      ...(spectralShape === undefined ? {} : { spectralShape }),
      ...(spectralCentroid === undefined ? {} : { spectralCentroid }),
      ...(attackRecords === undefined
        ? {}
        : {
            attacks: {
              available: true,
              records: attackRecords,
            },
          }),
    };
  }

  #checkRecreationNoPeekGuard(
    state: ManagedSessionState,
    toolName: string,
    toolArgs: unknown,
  ): string | undefined {
    if (state.activeRecreationChallenges.size === 0) return undefined;
    if (toolArgs === null || typeof toolArgs !== "object") return undefined;
    const args = toolArgs as Record<string, unknown>;

    for (const active of state.activeRecreationChallenges.values()) {
      const spec = active.targetSpec;
      if (active.program === "listening" && toolName === "ableton_midi_notes") {
        const target =
          args.target && typeof args.target === "object"
            ? (args.target as Record<string, unknown>)
            : undefined;
        const track =
          target?.track && typeof target.track === "object"
            ? (target.track as Record<string, unknown>)
            : undefined;
        const trackIdx =
          typeof track?.index === "number" ? track.index : undefined;
        const sceneIdx =
          typeof target?.sceneIndex === "number"
            ? target.sceneIndex
            : undefined;
        if (
          trackIdx === spec.referenceTrackIndex &&
          (sceneIdx === undefined || sceneIdx === spec.referenceClipSlotIndex)
        ) {
          return `Peeking blocked: cannot read MIDI notes on the hidden Reference clip (track ${spec.referenceTrackIndex}, slot ${spec.referenceClipSlotIndex}) while recreation challenge '${active.challengeId}' is ungraded. Listen with ableton_listen, recreate the pattern in the Workspace clip, and call ${GRADE_RECREATION_CHALLENGE_TOOL_NAME}.`;
        }
      }
      if (
        (active.program === "patch" || active.program === "effect") &&
        toolName === "ableton_devices"
      ) {
        const target =
          args.target && typeof args.target === "object"
            ? (args.target as Record<string, unknown>)
            : undefined;
        const track =
          args.track && typeof args.track === "object"
            ? (args.track as Record<string, unknown>)
            : undefined;
        const trackIdx =
          typeof args.index === "number"
            ? args.index
            : typeof args.trackIndex === "number"
              ? args.trackIndex
              : typeof target?.index === "number"
                ? target.index
                : typeof track?.index === "number"
                  ? track.index
                  : undefined;
        if (trackIdx === spec.referenceTrackIndex) {
          return `Peeking blocked: cannot inspect devices or parameters on the hidden Reference track (track ${spec.referenceTrackIndex}) while recreation challenge '${active.challengeId}' is ungraded. Listen with ableton_listen, refine your Workspace track, and call ${GRADE_RECREATION_CHALLENGE_TOOL_NAME}.`;
        }
      }
    }
    return undefined;
  }

  #resolveHiddenSubagentResult(
    state: ManagedSessionState,
    agentName: string,
    agentId?: string,
    phase: "read" | "write" = "read",
  ): string | undefined {
    const delegate = (state.configuration.delegates ?? []).find(
      (candidate) => candidate.definitionName === agentName,
    );
    if (delegate === undefined) {
      return undefined;
    }
    if (delegate.resolvedTools.includes(CREATE_MC_QUESTION_TOOL_NAME)) {
      if (phase === "write") {
        return `Follow-up sent to the ${agentName} sub-agent. Call read_agent with wait: true to receive the next sanitized MC quiz question.`;
      }
      const question =
        agentId === undefined
          ? undefined
          : state.subagentMcQuestions.get(agentId);
      if (question === undefined) {
        return `The ${agentName} sub-agent finished without creating an MC quiz question via ${CREATE_MC_QUESTION_TOOL_NAME}. Its replies are hidden by design; retry or report that no quiz question was created.`;
      }
      return [
        `The ${agentName} sub-agent created an MC quiz question. Follow setupInstructions first, then call ${ANSWER_MC_QUESTION_TOOL_NAME} with questionId and your chosen letter (A, B, C, or D).`,
        JSON.stringify(question, null, 2),
      ].join("\n\n");
    }
    if (
      delegate.resolvedTools.includes(CREATE_RECREATION_CHALLENGE_TOOL_NAME)
    ) {
      if (phase === "write") {
        return `Follow-up sent to the ${agentName} sub-agent. Call read_agent with wait: true to receive the next sanitized recreation challenge.`;
      }
      const challenge =
        agentId === undefined
          ? undefined
          : state.subagentRecreationChallenges.get(agentId);
      if (challenge === undefined) {
        return `The ${agentName} sub-agent finished without creating a recreation challenge via ${CREATE_RECREATION_CHALLENGE_TOOL_NAME}. Its replies are hidden by design; retry or report that no challenge was created.`;
      }
      const gradeHint =
        challenge.program === "listening"
          ? `Listen to the Reference clip, recreate it in the Workspace clip, verify by ear if helpful, then call ${GRADE_RECREATION_CHALLENGE_TOOL_NAME} with challengeId.`
          : `Listen to Reference and the untouched Workspace before edits. Save referenceContextId and baselineContextId. Tweak and re-listen to Workspace, then call ${GRADE_RECREATION_CHALLENGE_TOOL_NAME} with challengeId, both saved IDs and final attemptContextId. Every scored audio dimension must meet the threshold.`;
      return [
        `The ${agentName} sub-agent created a '${challenge.program}' recreation challenge (passThreshold: ${challenge.passThreshold}). Follow setupInstructions first. ${gradeHint}`,
        JSON.stringify(challenge, null, 2),
      ].join("\n\n");
    }
    return undefined;
  }

  #planTools(state: ManagedSessionState): Tool[] {
    return [
      defineTool(READ_PLAN_TOOL_NAME, {
        description:
          "Read the shared plan.md for the current Ableton production session, including its revision for safe updates.",
        parameters: z.object({}).strict(),
        skipPermission: true,
        defer: "never",
        handler: async () => this.#readPlanArtifact(state),
      }) as Tool,
      defineTool(WRITE_PLAN_TOOL_NAME, {
        description:
          "Create or replace the shared plan.md for the current Ableton production session. Read the existing plan first and pass expected_revision when updating it.",
        parameters: z
          .object({
            content: z.string().min(1).max(MAX_PLAN_CONTENT_LENGTH),
            expected_revision: z
              .string()
              .regex(/^[a-f0-9]{64}$/u)
              .optional(),
          })
          .strict(),
        skipPermission: true,
        defer: "never",
        handler: async ({ content, expected_revision }) =>
          this.#writePlanArtifact(state, {
            content,
            ...(expected_revision === undefined
              ? {}
              : { expectedRevision: expected_revision }),
          }),
      }) as Tool,
    ];
  }

  #requestElicitation(
    state: ManagedSessionState,
    context: ElicitationContext,
    options: { allowChoiceFreeform?: boolean } = {},
  ): Promise<ElicitationResult> {
    if (context.mode === "url") {
      return Promise.resolve({ action: "cancel" });
    }
    const requestId = randomUUID();
    const request = elicitationRequest(requestId, context, options);
    const sessionId = state.session?.sessionId ?? context.sessionId;
    const startedAt = Date.now();
    this.#recordRuntime(
      state,
      "agent.elicitation.requested",
      { requestId, request },
      { sessionId },
    );
    this.options.events.publish({
      type: "agent.elicitation_requested",
      request,
      ...this.#eventAttribution(state),
    });
    const resumeTimeout = this.#pauseActiveTurnTimeout(
      state,
      "elicitation",
      requestId,
    );
    return new Promise<ElicitationResult>((resolve) => {
      state.elicitationRequests.set(requestId, {
        sessionId,
        startedAt,
        request,
        resolve: (result) => {
          resumeTimeout();
          resolve(result);
        },
      });
    });
  }

  #pauseActiveTurnTimeout(
    state: ManagedSessionState,
    reason: HumanGateReason,
    requestId: string,
  ): () => void {
    const turn = state.activeTurn;
    const timeout = turn?.timeout;
    if (turn === undefined || timeout === undefined) return () => undefined;
    const paused = timeout.pause(reason, requestId);
    if (paused === undefined) return () => undefined;
    this.#recordRuntime(
      state,
      "agent.turn.timeout.paused",
      {
        reason,
        requestId,
        timeoutMs: timeout.timeoutMs,
        remainingMs: paused.remainingMs,
        pendingHumanGateCount: paused.pendingHumanGateCount,
        timerPaused: paused.timerPaused,
      },
      {
        trace: turn.trace,
        ...(state.session?.sessionId === undefined
          ? {}
          : { sessionId: state.session.sessionId }),
      },
    );
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      const result = timeout.resume(paused.pause.token);
      if (result === undefined) return;
      this.#recordRuntime(
        state,
        "agent.turn.timeout.resumed",
        {
          reason,
          requestId,
          timeoutMs: timeout.timeoutMs,
          remainingMs: result.remainingMs,
          pendingHumanGateCount: result.pendingHumanGateCount,
          humanWaitDurationMs: result.humanWaitDurationMs,
          timerResumed: result.timerResumed,
        },
        {
          trace: turn.trace,
          ...(state.session?.sessionId === undefined
            ? {}
            : { sessionId: state.session.sessionId }),
        },
      );
    };
  }

  #cancelActiveTurnTimeout(
    state: ManagedSessionState,
    cancellationReason: string,
  ): void {
    const turn = state.activeTurn;
    const timeout = turn?.timeout;
    if (turn === undefined || timeout === undefined) return;
    const cancelled = timeout.cancel();
    turn.timeout = undefined;
    if (cancelled === undefined) return;
    for (const [index, pause] of cancelled.pauses.entries()) {
      this.#recordRuntime(
        state,
        "agent.turn.timeout.cancelled",
        {
          reason: pause.reason,
          requestId: pause.requestId,
          cancellationReason,
          timeoutMs: timeout.timeoutMs,
          remainingMs: cancelled.remainingMs,
          pendingHumanGateCount: cancelled.pauses.length - index - 1,
          humanWaitDurationMs: Date.now() - pause.startedAt,
        },
        {
          trace: turn.trace,
          ...(state.session?.sessionId === undefined
            ? {}
            : { sessionId: state.session.sessionId }),
        },
      );
    }
  }

  async #requestLegacyUserInput(
    state: ManagedSessionState,
    request: SdkUserInputRequest,
    sessionId: string,
  ): Promise<SdkUserInputResponse> {
    const choices = [
      ...new Set(
        (request.choices ?? [])
          .map((choice) =>
            boundedPlanText(choice.trim(), MAX_PLAN_SUMMARY_LENGTH),
          )
          .filter((choice) => choice.length > 0),
      ),
    ].slice(0, 32);
    const result = await this.#requestElicitation(
      state,
      {
        sessionId,
        mode: "form",
        elicitationSource: "copilot-sdk:ask_user",
        message: boundedPlanText(request.question, MAX_PLAN_SUMMARY_LENGTH),
        requestedSchema: {
          type: "object",
          properties: {
            answer: {
              type: "string",
              title: "Answer",
              ...(choices.length === 0
                ? { minLength: 1, maxLength: MAX_PLAN_FEEDBACK_LENGTH }
                : { enum: choices }),
            },
          },
          required: ["answer"],
        },
      },
      {
        allowChoiceFreeform: choices.length > 0,
      },
    );
    if (result.action !== "accept") {
      throw new Error(
        result.action === "decline"
          ? "User declined the ask_user request"
          : "User cancelled the ask_user request",
      );
    }
    const answer = result.content?.answer;
    if (typeof answer !== "string") {
      throw new Error("ask_user completed without a text answer");
    }
    return {
      answer,
      wasFreeform: choices.length === 0 || !choices.includes(answer),
    };
  }

  async #sessionConfig(state: ManagedSessionState): Promise<SessionConfig> {
    const skillTool = this.#skillTool(state);
    const tools = [
      ...(await this.#scopedAbletonTools(state)),
      ...this.#planTools(state),
      ...this.#mcQuizTools(state),
      ...this.#artifactTools(state),
      ...(skillTool === undefined ? [] : [skillTool]),
    ];
    const configuredToolNames = dedupeStrings([
      ...tools.map((tool) => tool.name),
      ...bareToolNames(state.configuration.resolvedTools).filter((name) =>
        approvedBuiltinToolNames.has(name),
      ),
      ...(this.options.artifactAuthoring === undefined
        ? []
        : ARTIFACT_FILE_TOOL_NAMES),
    ]);
    const skillInstructions = formatSkillSystemInstructions(
      this.#enabledSkills(state),
    );
    const shellSandboxed =
      configuredToolNames.includes(BASH_TOOL_NAME) &&
      (await this.#shellSandboxSupport(state));
    state.shellSandboxed = shellSandboxed;
    const scopedSignalContext = this.#scopedSignalContext(state);
    const scopedLiveEventContext = this.#scopedLiveEventContext(state);
    const initialMemoryIndex = await this.#memoryIndexText(state);
    const currentIdentityContext = (): AgentIdentityContext | undefined => {
      const identity = this.options.currentIdentityContext?.();
      return identity === undefined
        ? undefined
        : {
            ...identity,
            appSessionId: state.configuration.productionSessionId,
          };
    };
    const initialIdentityContext = currentIdentityContext();
    if (initialIdentityContext !== undefined) {
      this.#recordRuntime(state, "agent.identity_context.configured", {
        identityContextType: "initial",
        ...initialIdentityContext,
      });
    }
    const agentPolicy = createAgentPolicy({
      hiddenResultSubagents: new Set(
        (state.configuration.delegates ?? [])
          .filter((delegate) => delegate.hideResultFromParent === true)
          .map((delegate) => delegate.definitionName),
      ),
      resolveHiddenSubagentResult: (agentName, agentId, phase) =>
        this.#resolveHiddenSubagentResult(state, agentName, agentId, phase),
      onHiddenSubagentFollowUp: (_agentName, agentId) => {
        state.subagentMcQuestions.delete(agentId);
        state.subagentRecreationChallenges.delete(agentId);
        for (const [id, active] of state.activeRecreationChallenges) {
          if (active.subagentId === agentId) {
            state.activeRecreationChallenges.delete(id);
          }
        }
      },
      checkPreToolUse: (toolName, toolArgs) =>
        this.#checkRecreationNoPeekGuard(state, toolName, toolArgs),
      ...(this.options.artifactAuthoring === undefined
        ? {}
        : {
            memoryContext: {
              initial: initialMemoryIndex,
              current: () => this.#memoryIndexText(state),
              takeConsultedIndex: () => {
                const context = state.contextUsage;
                if (!context?.pendingMemoryIndex) return undefined;
                const rows = context.pendingMemoryIndex.flatMap((path) => {
                  const description =
                    state.artifactWorkspace?.memoryDescription(path);
                  return description === undefined
                    ? []
                    : [`- \`${path}\` - ${description}`];
                });
                delete context.pendingMemoryIndex;
                return rows.length
                  ? ["You previously consulted:", ...rows].join("\n")
                  : undefined;
              },
              delivered: (context) =>
                this.#recordRuntime(state, "agent.memory_index.delivered", {
                  characters: context?.length ?? 0,
                }),
            },
          }),
      getAbletonStatus: this.options.getAbletonStatus,
      inspectSession: this.options.inspectSession,
      ...(this.options.getSessionContextInventory === undefined
        ? {}
        : {
            sessionContext: {
              getInventory: async () => {
                const appSessionId = state.configuration.productionSessionId;
                if (appSessionId === undefined) {
                  throw new Error(
                    "App-session context requires session ownership",
                  );
                }
                const contextRequestId = randomUUID();
                const context: ListeningExecutionContext = {
                  sessionId: appSessionId,
                  agentId: state.key,
                  trace: {
                    traceId:
                      state.activeTurn?.trace.traceId ?? contextRequestId,
                    correlationId: state.activeTurn?.id ?? contextRequestId,
                    causationId: contextRequestId,
                  },
                };
                const startedAt = Date.now();
                const attributes = {
                  appSessionId,
                  contextRequestId,
                  ...context.trace,
                };
                this.#recordRuntime(
                  state,
                  "agent.context_inventory.queued",
                  attributes,
                );
                this.#recordRuntime(
                  state,
                  "agent.context_inventory.started",
                  attributes,
                );
                try {
                  const inventory = await this.options
                    .getSessionContextInventory!(appSessionId, context);
                  this.#recordRuntime(
                    state,
                    "agent.context_inventory.completed",
                    {
                      ...attributes,
                      durationMs: Math.max(0, Date.now() - startedAt),
                      characters: inventory.length,
                    },
                  );
                  return inventory;
                } catch (error) {
                  this.#recordRuntime(state, "agent.context_inventory.failed", {
                    ...attributes,
                    durationMs: Math.max(0, Date.now() - startedAt),
                    error:
                      error instanceof Error ? error.message : String(error),
                  });
                  throw error;
                }
              },
            },
          }),
      ...(this.options.preparedContextProvider === undefined
        ? {}
        : {
            preparedContext: {
              getPreparedContext: (listener?: AgentEventListener) =>
                this.options.preparedContextProvider!.getPreparedContext(
                  state.signalTargetId,
                  listener,
                ),
              activeListener: () => state.preparedContextListener,
            },
          }),
      ...(scopedSignalContext === undefined
        ? {}
        : { signalContext: scopedSignalContext }),
      ...(scopedLiveEventContext === undefined
        ? {}
        : { liveEventContext: scopedLiveEventContext }),
      promptContextEnabled: () => state.turnKind === "user",
      promptReports: (signals, events) => {
        const selections = [...(state.activeTurn?.projectSelections ?? [])];
        for (const signal of signals) {
          this.#recordPromptContext(
            state,
            "output.next-prompt",
            signal.context.content,
            [signal.context.assignmentId],
            [signal.deliveryId],
          );
          if (signal.projectSelection?.length)
            selections.push(signal.projectSelection);
        }
        for (const event of events) {
          this.#recordPromptContext(
            state,
            "live-event.next-prompt",
            event.occurrence.summary,
            [event.occurrence.occurrenceId],
            [event.deliveryId],
          );
          if (event.listener.projectSelection?.length)
            selections.push(event.listener.projectSelection);
        }
        if (!selections.length) return;
        const start = performance.now();
        const preview =
          this.options.preparedContextProvider?.previewProjectContext?.(
            selections,
          );
        if (!preview) return;
        this.#recordRuntime(state, "agent.prompt.project_context", {
          clipCount: preview.clipCount,
          noteCount: preview.noteCount,
          status: preview.status,
          omittedCount: preview.omittedCount,
          durationMs: performance.now() - start,
        });
        return preview.text;
      },
      mutationBlocked: () =>
        state.turnKind === "automatic-analysis" ||
        state.activeAgentMode === "plan",
      mutationBlockReason: () =>
        state.activeAgentMode === "plan"
          ? "Plan mode is read-only. Inspect as needed, finish the plan, and request approval before using mutation tools."
          : state.turnKind === "automatic-analysis"
            ? "Automatic analysis turns may inspect Ableton but cannot use mutation tools."
            : undefined,
      ...(this.options.currentIdentityContext === undefined
        ? {}
        : {
            identityContext: {
              initial: initialIdentityContext,
              current: currentIdentityContext,
              delivered: (kind, context) =>
                this.#recordRuntime(state, "agent.identity_context.delivered", {
                  identityContextType: kind,
                  ...context,
                }),
            },
          }),
    });
    const model = state.exposeInstanceId
      ? state.configuration.model
      : this.options.model;
    const reasoningEffort = state.exposeInstanceId
      ? state.configuration.reasoningEffort
      : this.options.reasoningEffort;
    const configuredReasoningSummary = this.options.reasoningSummary;
    const reasoningSummary =
      typeof configuredReasoningSummary === "function"
        ? configuredReasoningSummary()
        : (configuredReasoningSummary ?? "concise");
    const artifactWorkspaceRoot =
      this.options.artifactAuthoring === undefined
        ? undefined
        : this.#artifactWorkspace(state).root;
    const subagents = this.#subagentCustomAgents(
      state,
      configuredToolNames,
      (toolNames) => toolGuidance(toolNames, shellSandboxed),
    );
    const subagentOnlyToolSet = new Set<string>(SUBAGENT_ONLY_TOOL_NAMES);
    const parentToolNames = configuredToolNames.filter(
      (name) => !subagentOnlyToolSet.has(name),
    );
    const hasSubagentOnlyTools =
      parentToolNames.length < configuredToolNames.length;
    const config: SessionConfig = {
      clientName: "ableton-agent-app",
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      reasoningSummary,
      streaming: true,
      largeOutput: {
        enabled: true,
        // Keep bounded reports plus their result envelope and hook guidance inline.
        maxSizeBytes: MAX_METRIC_REPORT_PAGE_BYTES + 16 * 1024,
        outputDirectory: this.#largeOutputDirectory,
      },
      workingDirectory: this.#largeOutputDirectory,
      ...(shellSandboxed
        ? {
            sandboxConfig: shellSandboxConfig(
              this.#shellSandboxDeniedPaths,
              artifactWorkspaceRoot === undefined
                ? []
                : [artifactWorkspaceRoot],
            ),
          }
        : {}),
      tools,
      availableTools: qualifyAvailableTools(configuredToolNames),
      toolSearch: { enabled: false },
      customAgents: [
        {
          name: state.configuration.definitionName,
          displayName: state.configuration.label,
          description: state.configuration.description,
          prompt: `${state.configuration.systemPrompt}${toolGuidance(parentToolNames, shellSandboxed, artifactWorkspaceRoot)}`,
          ...(hasSubagentOnlyTools ? { tools: parentToolNames } : {}),
          infer: false,
        },
        ...subagents,
      ],
      agent: state.configuration.definitionName,
      onPermissionRequest: async (request, invocation) => {
        const permissionId =
          ("toolCallId" in request ? request.toolCallId : undefined) ??
          randomUUID();
        const permissionTurn =
          state.session?.sessionId === invocation.sessionId
            ? state.activeTurn
            : undefined;
        const subagentId =
          "toolCallId" in request && typeof request.toolCallId === "string"
            ? state.subagentToolCalls.get(request.toolCallId)
            : undefined;
        const subagent =
          subagentId === undefined
            ? undefined
            : (state.subagents.get(subagentId) ??
              state.knownSubagents.get(subagentId));
        const approvalAttribution = {
          ...(state.exposeInstanceId
            ? { agentInstanceId: state.configuration.instanceId }
            : {}),
          sdkSessionId: invocation.sessionId,
          ...(subagent === undefined
            ? {}
            : {
                subagent: { agentId: subagent.agentId, label: subagent.label },
              }),
          ...(permissionTurn === undefined
            ? {}
            : {
                trace: {
                  traceId: permissionTurn.trace.traceId,
                  correlationId: permissionTurn.id,
                  causationId: permissionId,
                },
              }),
        };
        let listeningPreflightRejection: PendingPermissionRejection | undefined;
        const permissionHandler = createAbletonPermissionHandler(
          this.options.requestToolApproval === undefined
            ? undefined
            : async (approval) => {
                const schema = listeningHostSchema(
                  approval.metadata.name,
                  this.options,
                );
                if (schema) {
                  const params = schema.parse(approval.arguments);
                  if (needsApprovalReceipt(params)) {
                    if (state.session?.sessionId !== invocation.sessionId)
                      throw new ListeningFailure(
                        "permission_denied",
                        "Approval belongs to a different SDK session",
                      );
                    if (
                      !("toolCallId" in request) ||
                      typeof request.toolCallId !== "string"
                    )
                      throw new ListeningFailure(
                        "permission_denied",
                        "Approval requires an exact SDK tool call ID",
                      );
                    if (state.listeningApprovals.has(request.toolCallId))
                      throw new ListeningFailure(
                        "permission_denied",
                        "Tool call already has a resolved approval",
                      );
                    const call = {
                      sessionId: invocation.sessionId,
                      toolCallId: request.toolCallId,
                      toolName: approval.metadata.name,
                      arguments: params,
                    };
                    const receipt: PendingListeningApproval = {
                      input: JSON.stringify(params),
                      sdkSessionId: invocation.sessionId,
                      resolved: params,
                      fingerprint: JSON.stringify(params),
                      context: this.#listeningExecutionContext(state, call),
                      approved: false,
                    };
                    state.listeningApprovals.set(request.toolCallId, receipt);
                    try {
                      const resolved = await this.#resolveListeningArguments(
                        state,
                        schema,
                        params,
                        call,
                      ).catch((error: unknown) => {
                        if (
                          !(error instanceof ListeningFailure) ||
                          receipt.context.signal?.aborted
                        )
                          throw error;
                        listeningPreflightRejection = {
                          code: error.code,
                          source: "application_policy",
                          ...(error.code === "live_set_changed"
                            ? {
                                message:
                                  "This chat is bound to a different Ableton Live Set.",
                                recovery:
                                  "Start a new chat with the current Live Set open.",
                              }
                            : error.code === "stale_session_target"
                              ? {
                                  message:
                                    "The Session clip did not match the requested target.",
                                  recovery:
                                    "Inspect the Session again and use the exact track, slot, clip reference, and clip name before requesting a new capture.",
                                }
                              : {
                                  message: sanitizePersistedText(
                                    error.message,
                                  ).slice(0, 512),
                                  recovery:
                                    "Report this to the user; do not retry until they change the Live Set.",
                                }),
                          details: {},
                        };
                        return undefined;
                      });
                      if (resolved === undefined) {
                        if (
                          state.listeningApprovals.get(request.toolCallId) ===
                          receipt
                        )
                          state.listeningApprovals.delete(request.toolCallId);
                        return false;
                      }
                      if (
                        state.listeningApprovals.get(request.toolCallId) !==
                        receipt
                      )
                        throw new ListeningFailure(
                          "cancelled",
                          "Approval was invalidated before resolution completed",
                        );
                      if (
                        approval.metadata.action ===
                          "grant-decision-agent-actions" &&
                        JSON.stringify(
                          decisionOperationSchema.parse(resolved.params),
                        ) !== receipt.input
                      )
                        throw new ListeningFailure(
                          "permission_denied",
                          "Decision agent grant resolution changed the requested scope",
                        );
                      receipt.resolved = resolved.params;
                      receipt.fingerprint = JSON.stringify(resolved.params);
                      const approved = await this.options.requestToolApproval!({
                        ...approval,
                        metadata:
                          resolveAbletonToolMetadata(
                            approval.metadata.name,
                            resolved.params,
                          ) ?? approval.metadata,
                        arguments: resolved.params,
                        ...approvalAttribution,
                        trace: resolved.context.trace,
                      });
                      resolved.context.signal?.throwIfAborted();
                      receipt.approved = approved;
                      return approved;
                    } catch (error) {
                      if (
                        state.listeningApprovals.get(request.toolCallId) ===
                        receipt
                      )
                        state.listeningApprovals.delete(request.toolCallId);
                      throw error;
                    }
                  }
                }
                return this.options.requestToolApproval!({
                  ...approval,
                  ...approvalAttribution,
                });
              },
          this.options.askForReadApproval,
        );
        const resolvedMetadata =
          request.kind === "custom-tool"
            ? (() => {
                try {
                  return resolveAbletonToolMetadata(
                    request.toolName,
                    request.args ?? {},
                  );
                } catch {
                  return undefined;
                }
              })()
            : undefined;
        const workspaceAccess = this.#artifactWorkspaceAccess(state);
        const shellEvaluation = evaluateSpillFileShellPolicy(
          request,
          this.#largeOutputDirectory,
          {
            sandboxed: state.shellSandboxed,
            ...(workspaceAccess === undefined
              ? {}
              : { workspace: workspaceAccess }),
          },
        );
        const fileEvaluation =
          workspaceAccess === undefined
            ? { result: undefined }
            : evaluateArtifactWorkspacePermission(request, workspaceAccess);
        this.#recordRuntime(state, "agent.permission.requested", {
          permissionId,
          request,
          invocation,
          ...(subagent === undefined
            ? {}
            : { agentId: subagent.agentId, subagentName: subagent.name }),
          ...(shellEvaluation.diagnostics === undefined
            ? {}
            : { shellPolicy: shellEvaluation.diagnostics }),
          ...(fileEvaluation.diagnostics === undefined
            ? {}
            : { artifactWorkspacePolicy: fileEvaluation.diagnostics }),
          ...(resolvedMetadata === undefined
            ? {}
            : { operationMetadata: resolvedMetadata }),
        });
        let result;
        if (shellEvaluation.result !== undefined) {
          result = shellEvaluation.result;
        } else if (fileEvaluation.result !== undefined) {
          result = fileEvaluation.result;
        } else if (
          request.kind === "custom-tool" &&
          [
            SKILL_TOOL_NAME,
            READ_PLAN_TOOL_NAME,
            WRITE_PLAN_TOOL_NAME,
            SUBMIT_ARTIFACT_DRAFT_TOOL_NAME,
          ].includes(request.toolName)
        ) {
          result = { kind: "approve-once" } as const;
        } else {
          const resumeTimeout = this.#pauseActiveTurnTimeout(
            state,
            "tool_approval",
            permissionId,
          );
          try {
            result = await permissionHandler(request, invocation);
          } catch (error) {
            this.#recordRuntime(state, "agent.permission.failed", {
              permissionId,
              request,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error;
          } finally {
            resumeTimeout();
          }
          if (listeningPreflightRejection !== undefined) {
            const { message, recovery } = listeningPreflightRejection;
            result = {
              kind: "reject" as const,
              feedback: `${message} ${recovery}`,
            };
          }
        }
        if (
          result.kind === "reject" &&
          request.kind === "custom-tool" &&
          listeningPreflightRejection === undefined
        ) {
          agentPolicy.blockAttempt(
            request.toolName,
            request.args ?? {},
            "Do not retry or rephrase this denied operation. Wait for a new user request.",
          );
        }
        if ("toolCallId" in request && typeof request.toolCallId === "string") {
          if (result.kind === "reject") {
            const shellPolicyBlocked =
              shellEvaluation.result?.kind === "reject";
            const workspaceBlocked =
              !shellPolicyBlocked && fileEvaluation.result?.kind === "reject";
            const userDenied =
              !shellPolicyBlocked &&
              !workspaceBlocked &&
              result.feedback === "User denied the Ableton mutation";
            state.permissionRejections.set(
              request.toolCallId,
              listeningPreflightRejection ?? {
                code: shellPolicyBlocked
                  ? "shell_policy_blocked"
                  : workspaceBlocked
                    ? "artifact_workspace_blocked"
                    : userDenied
                      ? "user_denied"
                      : "permission_denied",
                message: shellPolicyBlocked
                  ? "Blocked by shell safety policy"
                  : workspaceBlocked
                    ? "Blocked by memory and skills workspace policy"
                    : userDenied
                      ? "User denied the tool call"
                      : "Tool call blocked by application policy",
                source: userDenied ? "user" : "application_policy",
                ...(result.feedback === undefined
                  ? {}
                  : { recovery: result.feedback }),
                details: sanitizeOperationRecord(
                  shellEvaluation.diagnostics === undefined
                    ? {}
                    : { shellPolicy: shellEvaluation.diagnostics },
                ),
              },
            );
          } else {
            state.permissionRejections.delete(request.toolCallId);
          }
        }
        this.#recordRuntime(state, "agent.permission.completed", {
          permissionId,
          request,
          result,
          ...(shellEvaluation.diagnostics === undefined
            ? {}
            : { shellPolicy: shellEvaluation.diagnostics }),
          ...(resolvedMetadata === undefined
            ? {}
            : { operationMetadata: resolvedMetadata }),
        });
        return result;
      },
      askUserVariant: "elicitation",
      onUserInputRequest: (request, invocation) =>
        this.#requestLegacyUserInput(state, request, invocation.sessionId),
      onElicitationRequest: (context) =>
        this.#requestElicitation(state, context),
      hooks: agentPolicy.hooks,
      onExitPlanModeRequest: async (request) => {
        const artifact = await this.#readPlanArtifact(state);
        if (!artifact.exists || artifact.content.trim().length === 0) {
          this.#recordRuntime(state, "agent.plan.approval.failed", {
            reason: "plan_artifact_missing",
            productionSessionId: state.configuration.productionSessionId,
          });
          return {
            approved: false,
            feedback:
              "The shared plan.md is missing or empty. Write the complete plan with write_plan, then call exit_plan_mode again.",
          };
        }
        const requestId = randomUUID();
        const actions = request.actions.filter(
          (action): action is AgentPlanExitAction =>
            action === "interactive" || action === "exit_only",
        );
        if (actions.length === 0) actions.push("exit_only");
        const recommendedAction = actions.includes(
          request.recommendedAction as AgentPlanExitAction,
        )
          ? (request.recommendedAction as AgentPlanExitAction)
          : actions.includes("interactive")
            ? "interactive"
            : "exit_only";
        const sessionId = state.session?.sessionId ?? "";
        const summary = boundedPlanText(
          request.summary,
          MAX_PLAN_SUMMARY_LENGTH,
        );
        const resumeTimeout = this.#pauseActiveTurnTimeout(
          state,
          "plan_approval",
          requestId,
        );
        const response = new Promise<{
          approved: boolean;
          selectedAction?: AgentPlanExitAction;
          feedback?: string;
        }>((resolve) => {
          state.directPlanRequests.set(requestId, {
            sessionId,
            productionSessionId: state.configuration.productionSessionId,
            artifact,
            summary,
            actions,
            recommendedAction,
            resolve: (result) => {
              resumeTimeout();
              resolve(result);
            },
          });
        });
        this.#recordRuntime(
          state,
          "agent.plan.approval.requested",
          {
            requestId,
            summary,
            planRevision: artifact.revision,
            planBytes: artifact.bytes,
            recommendedAction,
            actions,
          },
          { sessionId },
        );
        this.#publishPlanApproval(
          state,
          requestId,
          summary,
          actions,
          recommendedAction,
          artifact,
        );
        return await response;
      },
      systemMessage: {
        content: [
          BASE_SYSTEM_MESSAGE,
          initialIdentityContext === undefined
            ? undefined
            : formatAgentIdentityContext(initialIdentityContext, "initial"),
          skillInstructions,
          initialMemoryIndex,
        ]
          .filter((value): value is string => value !== undefined)
          .join("\n\n"),
      },
    };
    return config;
  }

  #recordSessionConfiguration(
    state: ManagedSessionState,
    config: SessionConfig,
    sessionId: string,
  ): void {
    const configuredToolNames = new Set(
      bareToolNames(
        Array.isArray(config.availableTools) ? config.availableTools : [],
      ),
    );
    const tools = config.tools as readonly Tool[];
    this.#recordRuntime(
      state,
      "agent.session.configuration",
      {
        sdkSystemMessage: config.systemMessage,
        customAgentPrompt: state.configuration.systemPrompt,
        customAgent: config.customAgents?.[0],
        skills: this.#enabledSkills(state).map((skill) => ({
          name: skill.name,
          description: skill.description,
          sourcePath: skill.sourcePath,
          fingerprint: skill.fingerprint,
        })),
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        reasoningSummary: config.reasoningSummary,
        streaming: config.streaming,
        largeOutput: config.largeOutput,
        workingDirectory: config.workingDirectory,
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameterSchema: toolParameterSchema(tool),
          available: configuredToolNames.has(tool.name),
        })),
        availableTools: config.availableTools,
      },
      { sessionId },
    );
  }

  #observe(
    state: ManagedSessionState,
    session: CopilotSessionAdapter,
    history?: readonly SessionEvent[],
  ): void {
    state.unsubscribe?.();
    const context: NonNullable<ManagedSessionState["contextUsage"]> =
      state.contextUsage?.sessionId === session.sessionId
        ? state.contextUsage
        : {
            sessionId: session.sessionId,
            usage: { compactions: 0, failedCompactions: 0 },
            compactionIds: new Set<string>(),
            consulted: new Set<string>(),
          };
    const pendingViews = new Map<string, string>();
    if (history && state.artifactWorkspace && context !== state.contextUsage) {
      for (const event of history)
        observeMemoryView(
          state.artifactWorkspace,
          event,
          pendingViews,
          context.consulted,
        );
      pendingViews.clear();
    }
    state.contextUsage = context;
    state.unsubscribe = session.on((event) => {
      if (this.#states.get(state.key) !== state) return;
      if (state.artifactWorkspace)
        observeMemoryView(
          state.artifactWorkspace,
          event,
          pendingViews,
          context.consulted,
        );
      if (event.type === "subagent.started" && event.agentId !== undefined) {
        const startedSubagent: SubagentActivity = {
          ...(state.activeTurn?.recreationEvaluation
            ? { recreationEvaluation: true }
            : {}),
          agentId: event.agentId,
          name: event.data.agentName,
          label: event.data.agentDisplayName || event.data.agentName,
          toolCallId: event.data.toolCallId,
          ...(event.data.executionMode === undefined
            ? {}
            : { executionMode: event.data.executionMode }),
          startedAt: Date.now(),
        };
        state.subagents.set(event.agentId, startedSubagent);
        state.knownSubagents.set(event.agentId, startedSubagent);
      }
      const subagent =
        event.agentId === undefined
          ? undefined
          : (state.subagents.get(event.agentId) ??
            state.knownSubagents.get(event.agentId));
      if (event.type === "tool.execution_start" && event.agentId !== undefined)
        state.subagentToolCalls.set(event.data.toolCallId, event.agentId);
      const structuredToolFailure =
        event.type === "tool.execution_complete" && !event.data.success
          ? parseAbletonToolFailure(event.data.error?.message)
          : undefined;
      const sdkData = {
        ...event.data,
        ...(structuredToolFailure === undefined
          ? {}
          : { structuredFailure: structuredToolFailure }),
        sdkEventId: event.id,
        parentSdkEventId: event.parentId,
        ...(event.agentId === undefined
          ? {}
          : {
              agentId: event.agentId,
              ...(subagent === undefined
                ? {}
                : { subagentName: subagent.name }),
            }),
      };
      let toolMetadata;
      if (event.type === "tool.execution_start") {
        try {
          toolMetadata = resolveAbletonToolMetadata(
            event.data.toolName,
            event.data.arguments ?? {},
          );
        } catch {
          toolMetadata = undefined;
        }
      }
      const reviewAction =
        toolMetadata?.action ??
        ("toolCallId" in event.data && typeof event.data.toolCallId === "string"
          ? state.operations.get(event.data.toolCallId)?.action
          : undefined);
      const toolData =
        isDecisionReview(reviewAction) && "toolCallId" in event.data
          ? {
              toolCallId: event.data.toolCallId,
              sdkEventId: event.id,
              parentSdkEventId: event.parentId,
            }
          : sdkData;
      if (
        event.type === "assistant.message_start" ||
        event.type === "assistant.turn_start"
      ) {
        this.#recordRuntime(state, "agent.assistant.started", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "assistant.message_delta") {
        this.#recordRuntime(state, "agent.assistant.delta", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "assistant.intent") {
        this.#recordRuntime(state, "agent.assistant.intent", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "assistant.reasoning_delta") {
        this.#recordRuntime(state, "agent.assistant.reasoning.delta", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "assistant.reasoning") {
        this.#recordRuntime(state, "agent.assistant.reasoning.final", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "assistant.streaming_delta") {
        this.#recordRuntime(state, "agent.assistant.stream.progress", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "assistant.server_tool_progress") {
        this.#recordRuntime(state, "agent.server_tool.progress", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (
        event.type === "assistant.fusion_phase_started" ||
        event.type === "assistant.fusion_phase_activity" ||
        event.type === "assistant.fusion_phase_completed" ||
        event.type === "assistant.fusion_phase_failed"
      ) {
        this.#recordRuntime(
          state,
          `agent.${event.type.replaceAll("_", ".")}`,
          sdkData,
          {
            occurredAt: event.timestamp,
            sessionId: session.sessionId,
          },
        );
      } else if (event.type === "assistant.turn_end") {
        this.#recordRuntime(state, "agent.assistant.completed", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (
        event.type === "subagent.started" ||
        event.type === "subagent.completed" ||
        event.type === "subagent.failed"
      ) {
        this.#recordRuntime(
          state,
          `agent.${event.type}`,
          {
            ...sdkData,
            runningSubagents: state.subagents.size,
          },
          { occurredAt: event.timestamp, sessionId: session.sessionId },
        );
      } else if (event.type === "assistant.message") {
        if (state.activeTurn !== undefined && event.agentId === undefined) {
          state.activeTurn.finalObserved = true;
        }
        this.#recordRuntime(state, "agent.assistant.final", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "tool.execution_start") {
        if (state.activeTurn !== undefined) state.activeTurn.toolStarted = true;
        if (ARTIFACT_FILE_WRITE_TOOL_NAMES.has(event.data.toolName)) {
          state.artifactFileWrites.set(event.data.toolCallId, () => undefined);
        }
        this.#recordRuntime(
          state,
          "agent.tool.started",
          {
            ...toolData,
            operationDescriptorId: toolMetadata?.operationId,
            action: toolMetadata?.action,
            mutationTarget: toolMetadata?.mutationTarget,
            targetIdentity: toolMetadata?.lifecycleIdentity,
          },
          {
            occurredAt: event.timestamp,
            sessionId: session.sessionId,
          },
        );
      } else if (event.type === "tool.execution_progress") {
        const operation = state.operations.get(event.data.toolCallId);
        this.#recordRuntime(
          state,
          "agent.tool.progress",
          {
            ...toolData,
            operationDescriptorId: operation?.operationDescriptorId,
            action: operation?.action,
            mutationTarget: operation?.mutationTarget,
            targetIdentity: operation?.targetIdentity,
          },
          {
            occurredAt: event.timestamp,
            sessionId: session.sessionId,
          },
        );
      } else if (event.type === "tool.execution_partial_result") {
        const operation = state.operations.get(event.data.toolCallId);
        this.#recordRuntime(
          state,
          "agent.tool.partial",
          {
            ...toolData,
            operationDescriptorId: operation?.operationDescriptorId,
            action: operation?.action,
            mutationTarget: operation?.mutationTarget,
            targetIdentity: operation?.targetIdentity,
          },
          {
            occurredAt: event.timestamp,
            sessionId: session.sessionId,
          },
        );
      } else if (event.type === "tool.execution_complete") {
        const operation = state.operations.get(event.data.toolCallId);
        const settleWrite = state.artifactFileWrites.get(event.data.toolCallId);
        if (settleWrite !== undefined) {
          state.artifactFileWrites.delete(event.data.toolCallId);
          settleWrite();
        }
        this.#recordRuntime(
          state,
          event.data.success ? "agent.tool.completed" : "agent.tool.failed",
          {
            ...toolData,
            arguments: operation?.arguments,
            operationDescriptorId: operation?.operationDescriptorId,
            action: operation?.action,
            mutationTarget: operation?.mutationTarget,
            targetIdentity: operation?.targetIdentity,
            durationMs:
              operation === undefined
                ? undefined
                : Date.parse(event.timestamp) - operation.startedAt,
          },
          { occurredAt: event.timestamp, sessionId: session.sessionId },
        );
      } else if (event.type === "permission.requested") {
        this.#recordRuntime(state, "agent.permission.requested", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "permission.completed") {
        this.#recordRuntime(state, "agent.permission.completed", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (
        (event.type === "session.model_change" ||
          event.type === "session.context_cleared") &&
        event.agentId === undefined &&
        state.session === session
      ) {
        delete context.sdkEstimate;
        delete context.inputAdjustment;
      } else if (
        event.type === "assistant.usage" ||
        event.type === "session.usage_info" ||
        event.type === "session.compaction_start" ||
        event.type === "session.compaction_complete"
      ) {
        if (state.session === session && event.agentId === undefined) {
          let usage = context.usage;
          const validCount = (value: number | undefined): value is number =>
            value !== undefined && Number.isSafeInteger(value) && value >= 0;
          if (event.type === "session.usage_info") {
            const counts = {
              currentTokens: event.data.currentTokens,
              tokenLimit: event.data.tokenLimit,
              conversationTokens: event.data.conversationTokens,
              systemTokens: event.data.systemTokens,
              toolDefinitionsTokens: event.data.toolDefinitionsTokens,
            };
            if (
              usage.tokenLimit !== undefined &&
              counts.tokenLimit !== usage.tokenLimit
            )
              delete context.inputAdjustment;
            if (validCount(counts.currentTokens))
              context.sdkEstimate = counts.currentTokens;
            else delete context.sdkEstimate;
            usage = {
              compactions: usage.compactions,
              failedCompactions: usage.failedCompactions,
              ...(validCount(counts.currentTokens)
                ? {
                    currentTokens: Math.max(
                      0,
                      counts.currentTokens + (context.inputAdjustment ?? 0),
                    ),
                  }
                : {}),
              ...(validCount(counts.tokenLimit) && counts.tokenLimit > 0
                ? { tokenLimit: counts.tokenLimit }
                : {}),
              ...(validCount(counts.conversationTokens)
                ? { conversationTokens: counts.conversationTokens }
                : {}),
              ...(validCount(counts.systemTokens)
                ? { systemTokens: counts.systemTokens }
                : {}),
              ...(validCount(counts.toolDefinitionsTokens)
                ? { toolDefinitionsTokens: counts.toolDefinitionsTokens }
                : {}),
            };
          } else if (
            event.type === "assistant.usage" &&
            event.data.parentToolCallId === undefined &&
            event.data.initiator !== "sub-agent" &&
            (event.data.interactionType === undefined ||
              event.data.interactionType === "conversation-agent" ||
              event.data.interactionType === "conversation-user") &&
            validCount(event.data.inputTokens)
          ) {
            const { inputTokens, maxPromptTokens } = event.data;
            // Rebase on the raw SDK snapshot, never the already adjusted total.
            if (context.sdkEstimate !== undefined) {
              context.inputAdjustment = inputTokens - context.sdkEstimate;
              delete context.sdkEstimate;
            }
            usage = {
              ...usage,
              currentTokens: inputTokens,
              reportedInput: true,
              ...(validCount(maxPromptTokens) && maxPromptTokens > 0
                ? { tokenLimit: maxPromptTokens }
                : {}),
            };
          } else if (
            event.type === "session.compaction_complete" &&
            typeof event.data.success === "boolean"
          ) {
            const id = event.data.compactionAttemptId ?? event.id;
            if (!context.compactionIds.has(id)) {
              context.compactionIds.add(id);
              if (event.data.success) delete context.sdkEstimate;
              if (event.data.success && context.consulted.size)
                context.pendingMemoryIndex = [...context.consulted].reverse();
              usage = {
                ...usage,
                compactions:
                  usage.compactions + Number(event.data.success === true),
                failedCompactions:
                  usage.failedCompactions +
                  Number(event.data.success === false),
              };
            }
          }
          if (state.exposeInstanceId && usage !== context.usage) {
            context.usage = usage;
            this.options.events.publish({
              type: "agent.context_usage_changed",
              usage,
              agentInstanceId: state.configuration.instanceId,
              sdkSessionId: session.sessionId,
            });
          }
        }
        const fields = [
          "model",
          "inputTokens",
          "outputTokens",
          "cacheReadTokens",
          "cacheWriteTokens",
          "outputTtftMs",
          "timeToFirstTokenMs",
          "interTokenLatencyMs",
          "finishReason",
          "reasoningEffort",
          "currentTokens",
          "tokenLimit",
          "conversationTokens",
          "systemTokens",
          "toolDefinitionsTokens",
          "trigger",
          "success",
          "tokensRemoved",
          "messagesRemoved",
          "preCompactionTokens",
          "postCompactionTokens",
          "statusCode",
        ];
        this.#recordRuntime(
          state,
          "agent.sdk.diagnostic",
          sanitizeTelemetryAttributes(
            {
              kind: event.type,
              sdkEventId: event.id,
              parentSdkEventId: event.parentId,
              ...Object.fromEntries(
                fields.flatMap((key) => {
                  const value: unknown = Reflect.get(event.data, key);
                  return value === undefined ? [] : [[key, value]];
                }),
              ),
              ...(event.type === "assistant.usage"
                ? { durationMs: event.data.duration }
                : {}),
            },
            { maxDepth: 3, maxObjectFields: 32, maxBytes: 4096 },
          ),
          {
            occurredAt: event.timestamp,
            sessionId: session.sessionId,
          },
        );
      } else if (event.type === "model.call_failure") {
        this.#recordRuntime(state, "agent.model.failed", sdkData, {
          occurredAt: event.timestamp,
          sessionId: session.sessionId,
        });
      } else if (event.type === "abort") {
        this.#recordRuntime(
          state,
          "agent.turn.aborted",
          {
            ...sdkData,
            queuedAt:
              state.activeTurn === undefined
                ? undefined
                : new Date(state.activeTurn.queuedAt).toISOString(),
            runningSubagents: [...state.subagents.values()].map(
              ({ agentId, name, executionMode }) => ({
                agentId,
                name,
                executionMode,
              }),
            ),
          },
          {
            occurredAt: event.timestamp,
            sessionId: session.sessionId,
          },
        );
      } else if (
        event.type === "session.mode_changed" ||
        event.type === "session.plan_changed" ||
        event.type === "exit_plan_mode.requested" ||
        event.type === "exit_plan_mode.completed"
      ) {
        this.#recordRuntime(
          state,
          `agent.${event.type.replaceAll("_", ".")}`,
          sdkData,
          {
            occurredAt: event.timestamp,
            sessionId: session.sessionId,
          },
        );
      }
      const activeTurn =
        event.agentId === undefined ? state.activeTurn : undefined;
      if (
        event.type === "subagent.started" &&
        subagent !== undefined &&
        state.activeTurn !== undefined
      ) {
        this.#publishWorkingUpdate(state, {
          kind: "subagent_started",
          activityId: state.activeTurn.id,
          subagentId: subagent.agentId,
          label: subagent.label,
          ...(subagent.executionMode === undefined
            ? {}
            : { executionMode: subagent.executionMode }),
          occurredAt: event.timestamp,
        });
      } else if (
        (event.type === "subagent.completed" ||
          event.type === "subagent.failed") &&
        event.agentId !== undefined
      ) {
        if (state.activeTurn !== undefined) {
          const detail =
            event.type === "subagent.failed" ? event.data.error : undefined;
          this.#publishWorkingUpdate(state, {
            kind: "subagent_finished",
            activityId: state.activeTurn.id,
            subagentId: event.agentId,
            outcome: event.type === "subagent.failed" ? "failed" : "completed",
            ...(detail === undefined
              ? {}
              : {
                  detail: boundedPlanText(detail, MAX_WORKING_CONTENT_LENGTH),
                }),
            occurredAt: event.timestamp,
          });
        }
        state.subagents.delete(event.agentId);
        for (const [toolCallId, agentId] of state.subagentToolCalls) {
          if (agentId === event.agentId)
            state.subagentToolCalls.delete(toolCallId);
        }
      } else if (
        event.type === "assistant.intent" &&
        subagent !== undefined &&
        state.activeTurn !== undefined
      ) {
        this.#publishWorkingUpdate(state, {
          kind: "intent",
          activityId: state.activeTurn.id,
          subagentId: subagent.agentId,
          content: boundedPlanText(
            event.data.intent,
            MAX_WORKING_CONTENT_LENGTH,
          ),
          occurredAt: event.timestamp,
        });
      } else if (
        event.agentId !== undefined &&
        event.type.startsWith("assistant.")
      ) {
        // Sub-agent text, reasoning, and turn boundaries stay out of the
        // parent's chat and working state; the journal records them above.
      } else if (event.type === "assistant.message_delta") {
        this.options.events.publish({
          type: "agent.message_delta",
          content: event.data.deltaContent,
          ...this.#eventAttribution(state),
        });
      } else if (
        event.type === "assistant.intent" &&
        activeTurn !== undefined
      ) {
        this.#publishWorkingUpdate(state, {
          kind: "intent",
          activityId: activeTurn.id,
          content: boundedPlanText(
            event.data.intent,
            MAX_WORKING_CONTENT_LENGTH,
          ),
          occurredAt: event.timestamp,
        });
      } else if (
        event.type === "assistant.reasoning_delta" &&
        activeTurn !== undefined
      ) {
        this.#publishWorkingUpdate(state, {
          kind: "reasoning_delta",
          activityId: activeTurn.id,
          reasoningId: event.data.reasoningId,
          content: boundedPlanText(
            event.data.deltaContent,
            MAX_WORKING_CONTENT_LENGTH,
          ),
          occurredAt: event.timestamp,
        });
      } else if (
        event.type === "assistant.reasoning" &&
        activeTurn !== undefined
      ) {
        this.#publishWorkingUpdate(state, {
          kind: "reasoning_complete",
          activityId: activeTurn.id,
          reasoningId: event.data.reasoningId,
          content: boundedPlanText(
            event.data.content,
            MAX_WORKING_CONTENT_LENGTH,
          ),
          occurredAt: event.timestamp,
        });
      } else if (
        event.type === "assistant.streaming_delta" &&
        activeTurn !== undefined
      ) {
        this.#publishWorkingUpdate(state, {
          kind: "streaming",
          activityId: activeTurn.id,
          totalResponseSizeBytes: event.data.totalResponseSizeBytes,
          occurredAt: event.timestamp,
        });
      } else if (
        event.type === "assistant.server_tool_progress" &&
        activeTurn !== undefined
      ) {
        this.#publishWorkingUpdate(state, {
          kind: "intent",
          activityId: activeTurn.id,
          content: boundedPlanText(
            `${event.data.kind.replaceAll("_", " ")}: ${event.data.status.replaceAll("_", " ")}`,
            MAX_WORKING_CONTENT_LENGTH,
          ),
          occurredAt: event.timestamp,
        });
      } else if (
        event.type === "assistant.fusion_phase_activity" &&
        activeTurn !== undefined
      ) {
        this.#publishWorkingUpdate(state, {
          kind: "intent",
          activityId: activeTurn.id,
          content: boundedPlanText(
            `${event.data.role}: ${event.data.activity.replaceAll("_", " ")}`,
            MAX_WORKING_CONTENT_LENGTH,
          ),
          occurredAt: event.timestamp,
        });
      } else if (
        event.type === "assistant.turn_end" &&
        activeTurn !== undefined &&
        state.subagents.size === 0
      ) {
        this.#finishWorkingTurn(
          state,
          activeTurn,
          "completed",
          event.timestamp,
        );
      } else if (
        event.type === "model.call_failure" &&
        activeTurn !== undefined
      ) {
        this.#finishWorkingTurn(
          state,
          activeTurn,
          "failed",
          event.timestamp,
          event.data.errorMessage,
        );
      } else if (event.type === "abort") {
        state.permissionRejections.clear();
        state.listeningApprovals.clear();
        if (event.agentId === undefined) {
          state.subagents.clear();
          state.subagentToolCalls.clear();
        }
        if (activeTurn !== undefined) {
          this.#finishWorkingTurn(
            state,
            activeTurn,
            "cancelled",
            event.timestamp,
            event.data.reason,
          );
        }
      } else if (event.type === "tool.execution_start") {
        const metadata = toolMetadata;
        const title = metadata?.title ?? event.data.toolName;
        const label =
          subagent === undefined ? title : `${subagent.label}: ${title}`;
        const operationArguments = sanitizeOperationRecord(
          isDecisionReview(metadata?.action)
            ? { action: metadata?.action }
            : event.data.arguments,
        );
        state.operations.set(event.data.toolCallId, {
          label,
          toolName: event.data.toolName,
          mutates: metadata !== undefined && metadata.mutationTarget !== "read",
          ...(metadata?.mutationTarget === undefined
            ? {}
            : { mutationTarget: metadata.mutationTarget }),
          arguments: operationArguments,
          startedAt: Date.parse(event.timestamp),
          ...(metadata?.operationId === undefined
            ? {}
            : { operationDescriptorId: metadata.operationId }),
          ...(metadata?.action === undefined
            ? {}
            : { action: metadata.action }),
          ...(metadata?.lifecycleIdentity === undefined
            ? {}
            : { targetIdentity: metadata.lifecycleIdentity }),
        });
        this.#logger.debug("Agent tool started", {
          sessionId: session.sessionId,
          ...(state.exposeInstanceId
            ? { instanceId: state.configuration.instanceId }
            : {}),
          operationId: event.data.toolCallId,
          toolName: event.data.toolName,
          arguments: operationArguments,
          operationDescriptorId: metadata?.operationId,
          action: metadata?.action,
          mutationTarget: metadata?.mutationTarget,
          targetIdentity: metadata?.lifecycleIdentity,
        });
        this.options.events.publish({
          type: "operation.started",
          operationId: event.data.toolCallId,
          label,
          toolName: event.data.toolName,
          arguments: operationArguments,
          ...(metadata?.operationId === undefined
            ? {}
            : { operationDescriptorId: metadata.operationId }),
          ...(metadata?.action === undefined
            ? {}
            : { action: metadata.action }),
          ...(metadata?.lifecycleIdentity === undefined
            ? {}
            : { targetIdentity: metadata.lifecycleIdentity }),
          ...(subagent === undefined ? {} : { subagentLabel: subagent.label }),
          ...this.#eventAttribution(state),
        });
      } else if (event.type === "tool.execution_complete") {
        const operation = state.operations.get(event.data.toolCallId);
        const label = operation?.label ?? "Tool operation";
        const exposeResult =
          operation?.toolName !== SKILL_TOOL_NAME &&
          !isDecisionReview(operation?.action);
        const durationMs =
          operation === undefined
            ? undefined
            : Math.max(0, Date.parse(event.timestamp) - operation.startedAt);
        const permissionRejection = state.permissionRejections.get(
          event.data.toolCallId,
        );
        state.operations.delete(event.data.toolCallId);
        state.permissionRejections.delete(event.data.toolCallId);
        state.listeningApprovals.delete(event.data.toolCallId);
        if (event.data.success) {
          this.#logger.debug("Agent tool completed", {
            sessionId: session.sessionId,
            ...(state.exposeInstanceId
              ? { instanceId: state.configuration.instanceId }
              : {}),
            operationId: event.data.toolCallId,
            toolName: operation?.toolName,
            ...(exposeResult ? { result: event.data.result?.content } : {}),
          });
          this.options.events.publish({
            type: "operation.completed",
            operationId: event.data.toolCallId,
            label,
            summary: `${label} completed`,
            ...(operation === undefined
              ? {}
              : {
                  toolName: operation.toolName,
                  arguments: operation.arguments,
                  operationDescriptorId: operation.operationDescriptorId,
                  action: operation.action,
                  ...(operation.targetIdentity === undefined
                    ? {}
                    : { targetIdentity: operation.targetIdentity }),
                }),
            ...(!exposeResult || event.data.result?.content === undefined
              ? {}
              : {
                  result: sanitizeOperationResult(event.data.result.content),
                }),
            ...(durationMs === undefined ? {} : { durationMs }),
            ...this.#eventAttribution(state),
          });
        } else {
          this.#logger.warn("Agent tool failed", {
            sessionId: session.sessionId,
            ...(state.exposeInstanceId
              ? { instanceId: state.configuration.instanceId }
              : {}),
            operationId: event.data.toolCallId,
            toolName: operation?.toolName,
            error: structuredToolFailure ?? event.data.error,
          });
          this.options.events.publish({
            type: "operation.failed",
            operationId: event.data.toolCallId,
            label,
            code:
              permissionRejection?.code ??
              structuredToolFailure?.code ??
              event.data.error?.code ??
              "tool_failed",
            message:
              permissionRejection?.message ??
              structuredToolFailure?.message ??
              event.data.error?.message ??
              `${label} failed`,
            retryable:
              permissionRejection === undefined
                ? (structuredToolFailure?.retryable ?? false)
                : false,
            ...(permissionRejection !== undefined
              ? { details: permissionRejection.details }
              : structuredToolFailure === undefined
                ? {}
                : { details: structuredToolFailure.details }),
            ...(permissionRejection === undefined
              ? {
                  failureSource:
                    structuredToolFailure === undefined
                      ? ("runtime" as const)
                      : ("tool" as const),
                }
              : {
                  failureSource: permissionRejection.source,
                  ...(permissionRejection.recovery === undefined
                    ? {}
                    : { recovery: permissionRejection.recovery }),
                }),
            ...(operation === undefined
              ? {}
              : {
                  toolName: operation.toolName,
                  arguments: operation.arguments,
                  operationDescriptorId: operation.operationDescriptorId,
                  action: operation.action,
                  ...(operation.targetIdentity === undefined
                    ? {}
                    : { targetIdentity: operation.targetIdentity }),
                }),
            ...(durationMs === undefined ? {} : { durationMs }),
            ...this.#eventAttribution(state),
          });
        }
      } else if (
        event.type === "session.mode_changed" &&
        (event.data.newMode === "interactive" ||
          event.data.newMode === "plan") &&
        (event.data.previousMode === "interactive" ||
          event.data.previousMode === "plan")
      ) {
        state.activeAgentMode = event.data.newMode;
        this.options.events.publish({
          type: "agent.mode_changed",
          previousMode: event.data.previousMode,
          mode: event.data.newMode,
          ...this.#eventAttribution(state),
        });
      } else if (event.type === "session.plan_changed") {
        this.options.events.publish({
          type: "agent.plan_changed",
          operation: event.data.operation,
          ...this.#eventAttribution(state),
        });
      }
    });
  }

  #rejectPendingAutomatic(state: ManagedSessionState, error: unknown): void {
    for (const item of state.pendingAutomatic.values()) {
      for (const waiter of item.waiters) waiter.reject(error);
    }
    state.pendingAutomatic.clear();
    state.automaticDrainScheduled = false;
  }

  #cancelPendingPlans(state: ManagedSessionState, reason: string): void {
    for (const [requestId, pending] of state.directPlanRequests) {
      pending.resolve({ approved: false });
      this.#recordRuntime(
        state,
        "agent.plan.resolution.cancelled",
        { requestId, reason },
        { sessionId: pending.sessionId },
      );
      this.options.events.publish({
        type: "agent.plan_approval_completed",
        requestId,
        approved: false,
        ...this.#eventAttribution(state),
      });
    }
    state.directPlanRequests.clear();
  }

  #cancelPendingElicitations(state: ManagedSessionState, reason: string): void {
    for (const [requestId, pending] of state.elicitationRequests) {
      pending.resolve({ action: "cancel" });
      this.#recordRuntime(
        state,
        "agent.elicitation.cancelled",
        {
          requestId,
          reason,
          durationMs: Date.now() - pending.startedAt,
        },
        { sessionId: pending.sessionId },
      );
      this.options.events.publish({
        type: "agent.elicitation_completed",
        requestId,
        action: "cancel",
        ...this.#eventAttribution(state),
      });
    }
    state.elicitationRequests.clear();
  }

  async #cancelListeningWork(
    state: ManagedSessionState,
    reason: string,
  ): Promise<void> {
    const startedAt = Date.now();
    const pending = [...state.listeningPasses.entries()];
    const invocations = [...state.listeningInvocations];
    const record = (
      passId: string,
      pass: (typeof pending)[number][1],
      phase: "queued" | "started" | "progress" | "completed" | "failed",
      error?: string,
    ) =>
      this.#recordRuntime(
        state,
        `agent.listening_cancel.${phase}`,
        {
          passId,
          reason,
          toolCallId: pass.context.trace.causationId,
          appSessionId: pass.context.sessionId,
          durationMs: Math.max(0, Date.now() - startedAt),
          ...(error === undefined ? {} : { error }),
        },
        { trace: pass.trace },
      );
    for (const [passId, pass] of pending) {
      record(passId, pass, "queued");
      record(passId, pass, "started");
    }
    const controller = state.listeningAbortController;
    state.listeningAbortController = new AbortController();
    const cancellation = new ListeningFailure(
      "cancelled",
      `Listening caller cancelled: ${reason}`,
    );
    cancellation.name = "AbortError";
    controller.abort(cancellation);
    const requests = pending.map(async ([passId, pass]) => {
      const result = await this.options.executeListeningOperation!(
        { action: "cancel", passId },
        pass.context,
      );
      if (
        result.action !== "cancel" ||
        result.job.passId !== passId ||
        !["completed", "partial", "cancelled"].includes(result.job.stage)
      ) {
        throw new Error(
          "Listening cancellation returned no clean terminal receipt",
        );
      }
    });
    const invocationResults = await Promise.allSettled(invocations);
    const requestResults = await Promise.allSettled(requests);
    for (const [index, result] of requestResults.entries()) {
      const pass = pending[index];
      if (result.status === "fulfilled" && pass !== undefined) {
        record(pass[0], pass[1], "progress");
      }
    }
    const tracked = new Map(pending);
    for (const [passId, pass] of state.listeningPasses) {
      if (!tracked.has(passId)) {
        tracked.set(passId, pass);
        record(passId, pass, "queued");
        record(passId, pass, "started");
      }
    }
    const passes = [...tracked];
    const results = await Promise.allSettled(
      passes.map(([, pass]) => pass.completion),
    );
    const failures: unknown[] = [];
    for (const result of [...invocationResults, ...requestResults]) {
      if (result.status === "rejected") {
        const error: unknown = result.reason;
        if (!(error instanceof Error && error.name === "AbortError")) {
          failures.push(error);
        }
      }
    }
    for (const [index, result] of results.entries()) {
      const pendingPass = passes[index];
      if (pendingPass === undefined) continue;
      if (result.status === "rejected") {
        const error: unknown = result.reason;
        if (!(error instanceof Error && error.name === "AbortError")) {
          failures.push(error);
          record(
            pendingPass[0],
            pendingPass[1],
            "failed",
            error instanceof Error ? error.message : "Listening cleanup failed",
          );
          continue;
        }
      }
      record(pendingPass[0], pendingPass[1], "completed");
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "Listening cancellation did not complete cleanly",
      );
    }
  }

  async #disconnectState(
    state: ManagedSessionState,
    options: { removeFromRegistry?: boolean; reason?: unknown } = {},
  ): Promise<void> {
    await this.#cancelListeningWork(state, "session_disconnected");
    this.#cancelActiveTurnTimeout(state, "session_disconnected");
    state.unsubscribe?.();
    state.unsubscribe = undefined;
    state.turnKind = undefined;
    state.activeAgentMode = undefined;
    state.preparedContextListener = undefined;
    state.activeTurn = undefined;
    state.inFlightTurns = 0;
    state.queuedTurns = 0;
    state.operations.clear();
    state.permissionRejections.clear();
    state.listeningApprovals.clear();
    this.#cancelPendingPlans(state, "session_disconnected");
    this.#cancelPendingElicitations(state, "session_disconnected");
    this.#cancelPendingArtifactReviews(state, "session_disconnected");
    this.#rejectPendingAutomatic(
      state,
      options.reason ?? new Error("Copilot session disconnected"),
    );
    const session = state.session;
    state.session = undefined;
    if (
      options.removeFromRegistry !== false &&
      this.#states.get(state.key) === state
    ) {
      this.#states.delete(state.key);
    }
    this.#removeArtifactWorkspace(state);
    if (session !== undefined) {
      await session.disconnect();
    }
  }

  async #connectCreatedState(
    state: ManagedSessionState,
  ): Promise<CopilotSessionAdapter> {
    const config = await this.#sessionConfig(state);
    const session = await this.#requireClient().createSession(config);
    state.session = session;
    state.appliedReasoningSummary = config.reasoningSummary;
    this.#recordSessionConfiguration(state, config, session.sessionId);
    if (!state.exposeInstanceId) state.signalTargetId = session.sessionId;
    try {
      this.#observe(state, session);
    } catch (error) {
      state.session = undefined;
      try {
        await session.disconnect();
      } catch (disconnectError) {
        throw new AggregateError(
          [error, disconnectError],
          "Copilot session event hookup failed and the replacement session could not be cleaned up",
        );
      }
      throw error;
    }
    return session;
  }

  async #connectResumedState(
    state: ManagedSessionState,
    sdkSessionId: string,
  ): Promise<CopilotSessionAdapter> {
    const config = await this.#sessionConfig(state);
    let session: CopilotSessionAdapter;
    try {
      session = await this.#requireClient().resumeSession(sdkSessionId, config);
    } catch (error) {
      if (isMissingCopilotSessionError(error)) {
        throw new MissingCopilotSessionError(sdkSessionId, { cause: error });
      }
      throw error;
    }
    let history: readonly SessionEvent[] | undefined;
    try {
      history = await session.getEvents?.();
    } catch (error) {
      let cleanupError: unknown;
      try {
        await session.disconnect();
      } catch (disconnectError) {
        cleanupError = disconnectError;
      }
      if (isMissingCopilotSessionError(error)) {
        throw new MissingCopilotSessionError(sdkSessionId, {
          cause: error,
          cleanupError,
        });
      }
      if (cleanupError !== undefined) {
        throw new AggregateError(
          [error, cleanupError],
          "Copilot resumed-session validation failed and cleanup was incomplete",
        );
      }
      throw error;
    }
    state.session = session;
    state.appliedReasoningSummary = config.reasoningSummary;
    this.#recordSessionConfiguration(state, config, session.sessionId);
    if (!state.exposeInstanceId) state.signalTargetId = session.sessionId;
    try {
      this.#observe(state, session, history);
    } catch (error) {
      state.session = undefined;
      try {
        await session.disconnect();
      } catch (disconnectError) {
        throw new AggregateError(
          [error, disconnectError],
          "Copilot session event hookup failed and the replacement session could not be cleaned up",
        );
      }
      throw error;
    }
    return session;
  }

  async #refreshDynamicSessionConfiguration(
    state: ManagedSessionState,
    turn: InstrumentedTurn,
  ): Promise<void> {
    const config = await this.#sessionConfig(state);
    if (state.appliedReasoningSummary === config.reasoningSummary) return;
    const current = state.session;
    if (current === undefined) {
      throw new Error(
        state.exposeInstanceId
          ? `Managed agent '${state.configuration.instanceId}' is not active`
          : "Copilot agent service is not started",
      );
    }
    const startedAt = Date.now();
    this.#recordRuntime(
      state,
      "agent.session.reconfiguration.started",
      {
        reason: "reasoning_summary_changed",
        previousReasoningSummary: state.appliedReasoningSummary,
        reasoningSummary: config.reasoningSummary,
      },
      { trace: turn.trace, sessionId: current.sessionId },
    );
    let replacement: CopilotSessionAdapter | undefined;
    try {
      replacement = await this.#requireClient().resumeSession(
        current.sessionId,
        config,
      );
      await replacement.getEvents?.();
      state.unsubscribe?.();
      state.unsubscribe = undefined;
      await current.disconnect();
      state.session = replacement;
      state.appliedReasoningSummary = config.reasoningSummary;
      this.#recordSessionConfiguration(state, config, replacement.sessionId);
      this.#observe(state, replacement);
      this.#recordRuntime(
        state,
        "agent.session.reconfiguration.completed",
        {
          reason: "reasoning_summary_changed",
          reasoningSummary: config.reasoningSummary,
          durationMs: Date.now() - startedAt,
        },
        { trace: turn.trace, sessionId: replacement.sessionId },
      );
    } catch (error) {
      let reconfigurationError = error;
      if (replacement !== undefined && state.session !== replacement) {
        try {
          await replacement.disconnect();
        } catch (cleanupError) {
          reconfigurationError = new AggregateError(
            [reconfigurationError, cleanupError],
            "Copilot session reconfiguration and cleanup failed",
          );
        }
      }
      if (state.session === current && state.unsubscribe === undefined) {
        this.#observe(state, current);
      }
      this.#recordRuntime(
        state,
        "agent.session.reconfiguration.failed",
        {
          reason: "reasoning_summary_changed",
          reasoningSummary: config.reasoningSummary,
          error:
            reconfigurationError instanceof Error
              ? reconfigurationError.message
              : String(reconfigurationError),
          durationMs: Date.now() - startedAt,
        },
        { trace: turn.trace, sessionId: current.sessionId },
      );
      throw reconfigurationError;
    }
  }

  async #commitReplacement(
    previous: ManagedSessionState | undefined,
    replacement: ManagedSessionState,
    reason: Error,
  ): Promise<void> {
    if (previous === undefined) {
      this.#states.set(replacement.key, replacement);
      return;
    }

    const previousSession = previous.session;
    previous.unsubscribe?.();
    previous.unsubscribe = undefined;
    try {
      await previousSession?.disconnect();
    } catch (error) {
      const rollbackFailures: unknown[] = [error];
      try {
        if (previousSession !== undefined) {
          this.#observe(previous, previousSession);
        }
      } catch (hookupError) {
        rollbackFailures.push(hookupError);
      }
      try {
        await this.#disconnectState(replacement, {
          removeFromRegistry: false,
          reason: new Error("Managed agent replacement was rolled back"),
        });
      } catch (cleanupError) {
        rollbackFailures.push(cleanupError);
      }
      if (rollbackFailures.length > 1) {
        throw new AggregateError(
          rollbackFailures,
          "Managed agent replacement failed and rollback was incomplete",
        );
      }
      throw error;
    }

    previous.session = undefined;
    previous.turnKind = undefined;
    previous.activeAgentMode = undefined;
    previous.inFlightTurns = 0;
    previous.queuedTurns = 0;
    previous.operations.clear();
    previous.permissionRejections.clear();
    previous.listeningApprovals.clear();
    this.#cancelActiveTurnTimeout(previous, "session_replaced");
    this.#cancelPendingPlans(previous, "session_replaced");
    this.#rejectPendingAutomatic(previous, reason);
    this.#states.set(replacement.key, replacement);
  }

  #assertIdle(state: ManagedSessionState, action: string): void {
    if (state.queuedTurns > 0 || state.pendingAutomatic.size > 0) {
      const identity = state.exposeInstanceId
        ? `managed agent '${state.configuration.instanceId}'`
        : "default Copilot session";
      throw new Error(`Cannot ${action} while the ${identity} is busy`);
    }
  }

  async #abortTimedOutTurn(
    state: ManagedSessionState,
    session: CopilotSessionAdapter,
    timeoutMs: number,
  ): Promise<never> {
    const turn = state.activeTurn;
    if (turn !== undefined) {
      turn.terminalRecorded = true;
      this.#finishWorkingTurn(
        state,
        turn,
        "failed",
        new Date().toISOString(),
        `Active work exceeded ${timeoutMs} ms`,
      );
    }
    this.#recordRuntime(
      state,
      "agent.turn.timeout",
      { timeoutMs },
      { trace: turn?.trace, sessionId: session.sessionId },
    );
    state.unsubscribe?.();
    state.unsubscribe = undefined;
    for (const [operationId, operation] of state.operations) {
      const code = operation.mutates
        ? "applied_indeterminate"
        : "operation_timeout";
      const message = operation.mutates
        ? `${operation.label} may have changed Ableton before the Copilot turn timed out; inspect the affected state before retrying`
        : `${operation.label} cancelled because the Copilot turn timed out`;
      this.#recordRuntime(
        state,
        "agent.tool.failed",
        {
          toolCallId: operationId,
          toolName: operation.toolName,
          arguments: operation.arguments,
          operationDescriptorId: operation.operationDescriptorId,
          action: operation.action,
          mutationTarget: operation.mutationTarget,
          targetIdentity: operation.targetIdentity,
          code,
          message,
          outcome: operation.mutates ? "applied_indeterminate" : "timed_out",
          requiresReinspection: operation.mutates,
          durationMs: Date.now() - operation.startedAt,
        },
        { trace: turn?.trace, sessionId: session.sessionId },
      );
      this.options.events.publish({
        type: "operation.failed",
        operationId,
        label: operation.label,
        code,
        message,
        toolName: operation.toolName,
        arguments: operation.arguments,
        durationMs: Date.now() - operation.startedAt,
        failureSource: "runtime",
        recovery: operation.mutates
          ? "Inspect the affected Ableton state before retrying."
          : "Retry after the connection is responsive.",
        ...(operation.operationDescriptorId === undefined
          ? {}
          : { operationDescriptorId: operation.operationDescriptorId }),
        ...(operation.action === undefined ? {} : { action: operation.action }),
        ...(operation.targetIdentity === undefined
          ? {}
          : { targetIdentity: operation.targetIdentity }),
        ...this.#eventAttribution(state),
      });
    }
    state.operations.clear();
    state.permissionRejections.clear();
    state.listeningApprovals.clear();

    let abortError: unknown;
    this.#recordRuntime(
      state,
      "agent.abort.requested",
      { reason: "timeout" },
      { trace: turn?.trace, sessionId: session.sessionId },
    );
    try {
      this.#cancelPendingPlans(state, "turn_timed_out");
      this.#cancelPendingElicitations(state, "turn_timed_out");
      this.#cancelPendingArtifactReviews(state, "turn_timed_out");
      await Promise.all([
        session.abort(),
        this.#cancelListeningWork(state, "turn_timed_out"),
      ]);
      this.#recordRuntime(
        state,
        "agent.abort.completed",
        { reason: "timeout" },
        { trace: turn?.trace, sessionId: session.sessionId },
      );
    } catch (error) {
      abortError = error;
      this.#recordRuntime(
        state,
        "agent.abort.failed",
        {
          reason: "timeout",
          error: error instanceof Error ? error.message : String(error),
        },
        { trace: turn?.trace, sessionId: session.sessionId },
      );
    }
    if (abortError === undefined && state.session === session) {
      this.#observe(state, session);
    } else if (abortError !== undefined && state.session === session) {
      this.#rejectPendingAutomatic(
        state,
        new Error("Copilot session became unavailable after timing out"),
      );
      state.session = undefined;
      if (this.#states.get(state.key) === state) {
        this.#states.delete(state.key);
        this.#removeArtifactWorkspace(state);
      }
      try {
        await session.disconnect();
      } catch (disconnectError) {
        abortError = new AggregateError(
          [abortError, disconnectError],
          "Timed-out Copilot session could not be aborted or disconnected",
        );
      }
    }
    throw new AgentTurnTimeoutError(timeoutMs, abortError);
  }

  public async start(preferredSessionId?: string): Promise<void> {
    if (this.#client !== undefined) {
      return;
    }

    const client = this.#clientFactory();
    this.#client = client;
    try {
      const state = this.#createState(
        DEFAULT_AGENT_INSTANCE_KEY,
        this.#defaultSessionConfiguration(),
        false,
      );
      const spillPreparationStartedAt = Date.now();
      this.#recordRuntime(state, "agent.large_output_storage.queued", {
        outputDirectory: this.#largeOutputDirectory,
      });
      this.#recordRuntime(state, "agent.large_output_storage.started", {
        outputDirectory: this.#largeOutputDirectory,
      });
      try {
        const preparation = prepareSpillDirectory(this.#largeOutputDirectory);
        this.#recordRuntime(state, "agent.large_output_storage.completed", {
          ...preparation,
          durationMs: Date.now() - spillPreparationStartedAt,
        });
      } catch (error) {
        this.#recordRuntime(state, "agent.large_output_storage.failed", {
          durationMs: Date.now() - spillPreparationStartedAt,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      let session: CopilotSessionAdapter;
      if (preferredSessionId === undefined) {
        session = await this.#connectCreatedState(state);
      } else {
        try {
          session = await this.#connectResumedState(state, preferredSessionId);
        } catch {
          session = await this.#connectCreatedState(state);
        }
      }
      this.#states.set(DEFAULT_AGENT_INSTANCE_KEY, state);
      this.#logger.info("Agent session started", {
        sessionId: session.sessionId,
        preferredSessionId,
      });
    } catch (error) {
      this.#client = undefined;
      this.#states.clear();
      await client.stop();
      throw error;
    }
  }

  public async createSession(): Promise<string> {
    const previous = this.#states.get(DEFAULT_AGENT_INSTANCE_KEY);
    if (previous !== undefined) {
      this.#assertIdle(previous, "create a new default Copilot session");
    }

    const state = this.#createState(
      DEFAULT_AGENT_INSTANCE_KEY,
      this.#defaultSessionConfiguration(),
      false,
    );
    const session = await this.#connectCreatedState(state);
    this.#states.set(DEFAULT_AGENT_INSTANCE_KEY, state);
    if (previous !== undefined) {
      await this.#disconnectState(previous, {
        removeFromRegistry: false,
        reason: new Error("Default Copilot session was replaced"),
      });
    }
    this.#logger.info("Agent session created", {
      sessionId: session.sessionId,
    });
    return session.sessionId;
  }

  public async listModels(): Promise<readonly AgentModelDescriptor[]> {
    const client = this.#requireClient();
    const listModels = client.listModels?.bind(client);
    if (listModels === undefined) {
      throw new Error(
        "Configured Copilot client does not support model discovery",
      );
    }
    return (await listModels())
      .filter(({ id }) => id !== "auto")
      .map(toAgentModelDescriptor);
  }

  public async getAuthenticationStatus(): Promise<AgentAuthenticationStatus> {
    const client = this.#requireClient();
    const getAuthStatus = client.getAuthStatus?.bind(client);
    if (getAuthStatus === undefined) {
      throw new Error(
        "Configured Copilot client does not support authentication status",
      );
    }
    const status = await getAuthStatus();
    if (!status.isAuthenticated || status.authType === undefined) {
      return {
        state: "authentication-required",
        ...(status.statusMessage === undefined
          ? {}
          : { message: status.statusMessage }),
      };
    }
    return {
      state: "authenticated",
      authType: status.authType,
      ...(status.host === undefined ? {} : { host: status.host }),
      ...(status.login === undefined ? {} : { login: status.login }),
    };
  }

  public async refreshAuthentication(): Promise<AgentAuthenticationStatus> {
    const previousClient = this.#requireClient();
    const snapshots = [...this.#states.values()].map((state) => {
      this.#assertIdle(state, "refresh Copilot authentication");
      return {
        state,
        sessionId: state.session?.sessionId,
      };
    });
    for (const snapshot of snapshots) {
      snapshot.state.unsubscribe?.();
      snapshot.state.unsubscribe = undefined;
      snapshot.state.session = undefined;
    }
    this.#client = undefined;
    await previousClient.stop();
    const replacementClient = this.#clientFactory();
    this.#client = replacementClient;
    try {
      for (const snapshot of snapshots) {
        if (snapshot.sessionId === undefined) continue;
        try {
          await this.#connectResumedState(snapshot.state, snapshot.sessionId);
        } catch (error) {
          if (!isMissingCopilotSessionError(error)) throw error;
          const replacement = await this.#connectCreatedState(snapshot.state);
          this.#logger.warn(
            "Copilot authentication refresh replaced a missing SDK session",
            {
              previousSessionId: snapshot.sessionId,
              sessionId: replacement.sessionId,
            },
          );
        }
      }
    } catch (error) {
      const cleanupFailures: unknown[] = [error];
      for (const snapshot of snapshots) {
        snapshot.state.unsubscribe?.();
        snapshot.state.unsubscribe = undefined;
        try {
          await snapshot.state.session?.disconnect();
        } catch (disconnectError) {
          cleanupFailures.push(disconnectError);
        }
        snapshot.state.session = undefined;
      }
      try {
        await replacementClient.stop();
      } catch (stopError) {
        cleanupFailures.push(stopError);
      }
      this.#client = undefined;
      throw new AggregateError(
        cleanupFailures,
        `Copilot authentication refresh failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return this.getAuthenticationStatus();
  }

  public async resumeSession(sessionId: string): Promise<void> {
    const previous = this.#states.get(DEFAULT_AGENT_INSTANCE_KEY);
    if (previous?.session?.sessionId === sessionId) {
      return;
    }
    if (previous !== undefined) {
      this.#assertIdle(previous, "resume the default Copilot session");
    }
    const state = this.#createState(
      DEFAULT_AGENT_INSTANCE_KEY,
      this.#defaultSessionConfiguration(),
      false,
    );
    await this.#connectResumedState(state, sessionId);
    this.#states.set(DEFAULT_AGENT_INSTANCE_KEY, state);
    if (previous !== undefined) {
      await this.#disconnectState(previous, {
        removeFromRegistry: false,
        reason: new Error("Default Copilot session was replaced"),
      });
    }
    this.#logger.info("Agent session resumed", { sessionId });
  }

  public async createManagedAgent(
    configuration: AgentSessionConfiguration,
  ): Promise<string> {
    this.#assertExternalInstanceId(configuration.instanceId);
    return this.#serializeLifecycle(configuration.instanceId, async () => {
      const normalized = normalizeSessionConfiguration(configuration);
      const previous = this.#states.get(normalized.instanceId);
      if (previous !== undefined) {
        this.#assertIdle(previous, "create a managed Copilot session");
      }
      const state = this.#createState(normalized.instanceId, normalized, true);
      const session = await this.#connectCreatedState(state);
      await this.#commitReplacement(
        previous,
        state,
        new Error(`Managed agent '${normalized.instanceId}' was replaced`),
      );
      this.#logger.info("Managed agent session created", {
        instanceId: normalized.instanceId,
        sessionId: session.sessionId,
        definitionName: normalized.definitionName,
      });
      return session.sessionId;
    });
  }

  public async resumeManagedAgent(
    configuration: AgentSessionConfiguration,
    sdkSessionId: string,
  ): Promise<void> {
    this.#assertExternalInstanceId(configuration.instanceId);
    await this.#serializeLifecycle(configuration.instanceId, async () => {
      const normalized = normalizeSessionConfiguration(configuration);
      const previous = this.#states.get(normalized.instanceId);
      if (previous?.session?.sessionId === sdkSessionId) {
        return;
      }
      if (previous !== undefined) {
        this.#assertIdle(previous, "resume a managed Copilot session");
      }
      const state = this.#createState(normalized.instanceId, normalized, true);
      await this.#connectResumedState(state, sdkSessionId);
      await this.#commitReplacement(
        previous,
        state,
        new Error(`Managed agent '${normalized.instanceId}' was replaced`),
      );
      this.#logger.info("Managed agent session resumed", {
        instanceId: normalized.instanceId,
        sessionId: sdkSessionId,
        definitionName: normalized.definitionName,
      });
    });
  }

  public async reconfigureManagedAgent(
    configuration: AgentSessionConfiguration,
  ): Promise<void> {
    this.#assertExternalInstanceId(configuration.instanceId);
    await this.#serializeLifecycle(configuration.instanceId, async () => {
      const normalized = normalizeSessionConfiguration(configuration);
      const previous = this.#requireManagedState(normalized.instanceId);
      this.#assertIdle(previous, "reconfigure a managed Copilot session");
      const sdkSessionId = previous.session?.sessionId;
      if (sdkSessionId === undefined) {
        throw new Error(
          `Managed agent '${normalized.instanceId}' is not active`,
        );
      }
      const state = this.#createState(normalized.instanceId, normalized, true);
      await this.#connectResumedState(state, sdkSessionId);
      await this.#commitReplacement(
        previous,
        state,
        new Error(`Managed agent '${normalized.instanceId}' was reconfigured`),
      );
      this.#logger.info("Managed agent session reconfigured", {
        instanceId: normalized.instanceId,
        sessionId: sdkSessionId,
        definitionName: normalized.definitionName,
      });
    });
  }

  public async deactivateManagedAgent(instanceId: string): Promise<void> {
    this.#assertExternalInstanceId(instanceId);
    await this.#serializeLifecycle(instanceId, async () => {
      const state = this.#states.get(instanceId);
      if (state === undefined) {
        return;
      }
      this.#assertIdle(state, "deactivate a managed Copilot session");
      await this.#disconnectState(state);
      this.#logger.info("Managed agent session deactivated", {
        instanceId,
      });
    });
  }

  public async cancel(): Promise<boolean> {
    const state = this.#states.get(DEFAULT_AGENT_INSTANCE_KEY);
    const session = state?.session;
    if (
      !session ||
      !state ||
      (state.inFlightTurns === 0 &&
        state.listeningPasses.size === 0 &&
        state.listeningInvocations.size === 0)
    ) {
      return false;
    }
    this.#recordRuntime(state, "agent.abort.requested", {
      reason: "user",
    });
    try {
      this.#cancelActiveTurnTimeout(state, "user_cancelled");
      this.#cancelPendingPlans(state, "user_cancelled");
      this.#cancelPendingElicitations(state, "user_cancelled");
      this.#cancelPendingArtifactReviews(state, "user_cancelled");
      await Promise.all([
        state.inFlightTurns === 0 ? Promise.resolve() : session.abort(),
        this.#cancelListeningWork(state, "user_cancelled"),
      ]);
      if (state.activeTurn !== undefined) {
        this.#finishWorkingTurn(
          state,
          state.activeTurn,
          "cancelled",
          new Date().toISOString(),
          "Cancelled by user",
        );
      }
      this.#recordRuntime(state, "agent.abort.completed", { reason: "user" });
      this.#recordRuntime(state, "agent.turn.cancelled", {
        reason: "user",
        queuedAt:
          state.activeTurn === undefined
            ? undefined
            : new Date(state.activeTurn.queuedAt).toISOString(),
        durationMs:
          state.activeTurn?.startedAt === undefined
            ? undefined
            : Date.now() - state.activeTurn.startedAt,
      });
    } catch (error) {
      this.#recordRuntime(state, "agent.abort.failed", {
        reason: "user",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    return true;
  }

  public async cancelManagedAgent(instanceId: string): Promise<boolean> {
    const state = this.#states.get(instanceId);
    const session = state?.session;
    if (
      !state ||
      !session ||
      (state.inFlightTurns === 0 &&
        state.listeningPasses.size === 0 &&
        state.listeningInvocations.size === 0)
    ) {
      return false;
    }
    this.#recordRuntime(state, "agent.abort.requested", {
      reason: "user",
    });
    try {
      if (state.activeTurn !== undefined)
        state.activeTurn.modelSwitchCancelled = true;
      if (state.activeTurn?.compacting)
        await session.rpc?.history.abortManualCompaction();
      this.#cancelActiveTurnTimeout(state, "user_cancelled");
      this.#cancelPendingPlans(state, "user_cancelled");
      this.#cancelPendingElicitations(state, "user_cancelled");
      this.#cancelPendingArtifactReviews(state, "user_cancelled");
      await Promise.all([
        state.inFlightTurns === 0 ? Promise.resolve() : session.abort(),
        this.#cancelListeningWork(state, "user_cancelled"),
      ]);
      if (state.activeTurn !== undefined) {
        this.#finishWorkingTurn(
          state,
          state.activeTurn,
          "cancelled",
          new Date().toISOString(),
          "Cancelled by user",
        );
      }
      this.#recordRuntime(state, "agent.abort.completed", { reason: "user" });
      this.#recordRuntime(state, "agent.turn.cancelled", {
        reason: "user",
        queuedAt:
          state.activeTurn === undefined
            ? undefined
            : new Date(state.activeTurn.queuedAt).toISOString(),
        durationMs:
          state.activeTurn?.startedAt === undefined
            ? undefined
            : Date.now() - state.activeTurn.startedAt,
      });
    } catch (error) {
      this.#recordRuntime(state, "agent.abort.failed", {
        reason: "user",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    return true;
  }

  public async stop(): Promise<void> {
    const client = this.#client;
    this.#client = undefined;
    await Promise.all([...this.#lifecycleTails.values()]);
    const states = [...this.#states.values()];
    this.#states.clear();
    const failures: unknown[] = [];
    for (const state of states) {
      try {
        await this.#disconnectState(state, {
          removeFromRegistry: false,
          reason: new Error("Copilot agent service stopped"),
        });
      } catch (error) {
        failures.push(error);
      }
    }
    if (client !== undefined) {
      try {
        await client.stop();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "Copilot agent service shutdown failed",
      );
    }
  }

  public async getManagedAgentModel(
    instanceId: string,
  ): Promise<string | null> {
    const state = this.#requireManagedState(instanceId);
    const models = state.session?.rpc?.model;
    const selected =
      (await models?.getCurrent())?.modelId ?? state.configuration.model;
    if (selected || !models) return selected ?? null;
    // Before the first turn getCurrent() can be empty. The session catalog
    // orders models by SDK default preference, unlike the global picker.
    const preferred = (await models.list()).list[0];
    return preferred === undefined
      ? null
      : z.object({ id: z.string().min(1) }).parse(preferred).id;
  }

  async #switchChatModel(
    state: ManagedSessionState,
    session: CopilotSessionAdapter,
    turn: InstrumentedTurn,
    request: ChatModelSwitch,
  ): Promise<void> {
    if (!session.rpc || !session.setModel || !session.getEvents)
      throw new Error("This session does not support chat model switching.");
    if (
      (await this.getManagedAgentModel(state.configuration.instanceId)) ===
      request.model
    )
      return;
    const target = requireEnabledAgentModel(
      await this.listModels(),
      request.model,
    );
    const effort = state.configuration.reasoningEffort;
    const settings = {
      model: target.id,
      ...(effort &&
      target.capabilities.reasoningEffort &&
      target.supportedReasoningEfforts.includes(effort)
        ? { reasoningEffort: effort }
        : {}),
    };
    const checkCancelled = () => {
      if (turn.modelSwitchCancelled) throw new Error("Model switch cancelled.");
    };
    const progress = (content: string) =>
      this.#publishWorkingUpdate(state, {
        kind: "model_step",
        activityId: turn.id,
        occurredAt: new Date().toISOString(),
        content,
      });
    const history = await session.getEvents();
    checkCancelled();
    if (
      history.some(
        (event) =>
          event.type === "user.message" || event.type === "assistant.message",
      )
    ) {
      progress("Compacting conversation…");
      turn.compacting = true;
      try {
        const result = await session.rpc.history.compact({
          trigger: "model_switch",
        });
        if (!result.success)
          throw new Error("The runtime reported unsuccessful compaction.");
      } catch (error) {
        throw new Error(
          `Could not compact the conversation: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      } finally {
        turn.compacting = false;
      }
    }
    checkCancelled();
    try {
      await session.setModel(
        target.id,
        settings.reasoningEffort
          ? { reasoningEffort: settings.reasoningEffort }
          : {},
      );
    } catch (error) {
      throw new Error(
        `Could not switch to ${target.displayName}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    const configuration = { ...state.configuration, ...settings };
    if (!settings.reasoningEffort) delete configuration.reasoningEffort;
    state.configuration = configuration;
    await request.applied(settings, session.sessionId);
    progress(`Switched to ${target.displayName}`);
  }

  async #sendNow(
    state: ManagedSessionState,
    prompt: string,
    kind: CopilotTurnKind,
    turn: InstrumentedTurn,
    agentMode?: AgentMode,
    modelSwitch?: ChatModelSwitch,
  ): Promise<string> {
    await this.#refreshDynamicSessionConfiguration(state, turn);
    const session = state.session;
    if (!session) {
      throw new Error(
        state.exposeInstanceId
          ? `Managed agent '${state.configuration.instanceId}' is not active`
          : "Copilot agent service is not started",
      );
    }
    const configuredTurnTimeout = this.options.turnTimeoutMs;
    const timeoutMs =
      typeof configuredTurnTimeout === "function"
        ? configuredTurnTimeout()
        : (configuredTurnTimeout ?? DEFAULT_AGENT_TURN_TIMEOUT_MS);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new Error(
        "Copilot turn timeout must be a non-negative finite number",
      );
    }
    const requestedAgentMode = agentMode ?? "interactive";
    if (
      turn.origin === "skill" &&
      parseSkillInvocation(turn.prompt)?.skillName === recreationEvalSkill
    )
      turn.recreationEvaluation = true;
    const finalPrompt = composeAgentTurnPrompt(prompt, agentMode);
    const planReminderApplied = agentMode === "plan";
    const startedAt = Date.now();
    turn.startedAt = startedAt;
    state.activeTurn = turn;
    state.activeAgentMode = requestedAgentMode;
    this.#publishWorkingUpdate(state, {
      kind: "started",
      activityId: turn.id,
      occurredAt: new Date(startedAt).toISOString(),
    });
    this.#recordRuntime(
      state,
      "agent.working.started",
      { activityId: turn.id },
      { trace: turn.trace, sessionId: session.sessionId },
    );
    this.#recordRuntime(
      state,
      "agent.turn.started",
      {
        origin: turn.origin,
        prompt: finalPrompt,
        kind,
        agentMode: state.activeAgentMode,
        planReminderApplied,
        ...(planReminderApplied
          ? { planReminderVersion: PLAN_REMINDER_VERSION }
          : {}),
        timeoutMs,
        queuedAt: new Date(turn.queuedAt).toISOString(),
        queueDurationMs: startedAt - turn.queuedAt,
      },
      { trace: turn.trace, sessionId: session.sessionId },
    );
    this.#logger.debug("Agent turn started", {
      sessionId: session.sessionId,
      ...(state.exposeInstanceId
        ? { instanceId: state.configuration.instanceId }
        : {}),
      kind,
      agentMode: state.activeAgentMode,
      prompt: finalPrompt,
      planReminderApplied,
      ...(planReminderApplied
        ? { planReminderVersion: PLAN_REMINDER_VERSION }
        : {}),
      timeoutMs,
    });
    state.inFlightTurns += 1;
    state.turnKind = kind;
    let completion: ReturnType<typeof waitForSessionCompletion> | undefined;
    const timeout =
      timeoutMs > 0 ? new PausableTurnTimeout(timeoutMs) : undefined;
    turn.timeout = timeout;
    let response: CopilotResponse | undefined;
    try {
      if (modelSwitch !== undefined) {
        await this.#switchChatModel(state, session, turn, modelSwitch);
        if (turn.modelSwitchCancelled)
          throw new Error("Turn cancelled before sending.");
      }
      completion = waitForSessionCompletion(session);
      timeout?.start();
      const send = session.send({
        prompt: finalPrompt,
        ...(agentMode === undefined ? {} : { agentMode }),
      });
      const initialOutcome = await Promise.race([
        send.then(
          () => ({ kind: "sent" as const }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
        completion.promise.then(
          (completedResponse) => ({
            kind: "completed" as const,
            response: completedResponse,
          }),
          (error: unknown) => ({ kind: "error" as const, error }),
        ),
        ...(timeout === undefined
          ? []
          : [timeout.expired.then(() => ({ kind: "timeout" as const }))]),
      ]);
      if (initialOutcome.kind === "error") throw initialOutcome.error;
      if (initialOutcome.kind === "timeout") {
        return await this.#abortTimedOutTurn(state, session, timeoutMs);
      }
      if (initialOutcome.kind === "completed") {
        response = initialOutcome.response;
      } else {
        turn.onPromptSent?.(turn);
        const completedOutcome = await Promise.race([
          completion.promise.then(
            (completedResponse) => ({
              kind: "completed" as const,
              response: completedResponse,
            }),
            (error: unknown) => ({ kind: "error" as const, error }),
          ),
          ...(timeout === undefined
            ? []
            : [timeout.expired.then(() => ({ kind: "timeout" as const }))]),
        ]);
        if (completedOutcome.kind === "error") throw completedOutcome.error;
        if (completedOutcome.kind === "timeout") {
          return await this.#abortTimedOutTurn(state, session, timeoutMs);
        }
        response = completedOutcome.response;
      }
    } catch (error) {
      if (error instanceof AgentTurnTimeoutError) throw error;
      this.#logger.error("Agent turn failed", {
        sessionId: session.sessionId,
        ...(state.exposeInstanceId
          ? { instanceId: state.configuration.instanceId }
          : {}),
        kind,
        prompt: finalPrompt,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
      this.#recordRuntime(
        state,
        "agent.turn.failed",
        {
          origin: turn.origin,
          queuedAt: new Date(turn.queuedAt).toISOString(),
          prompt: finalPrompt,
          kind,
          agentMode: requestedAgentMode,
          planReminderApplied,
          ...(planReminderApplied
            ? { planReminderVersion: PLAN_REMINDER_VERSION }
            : {}),
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
        },
        { trace: turn.trace, sessionId: session.sessionId },
      );
      this.#finishWorkingTurn(
        state,
        turn,
        "failed",
        new Date().toISOString(),
        error instanceof Error ? error.message : String(error),
      );
      turn.terminalRecorded = true;
      throw error;
    } finally {
      completion?.dispose();
      timeout?.dispose();
      turn.timeout = undefined;
      state.inFlightTurns -= 1;
      state.turnKind = undefined;
      state.activeAgentMode = undefined;
      state.activeTurn = undefined;
      this.#cancelPendingArtifactReviews(state, "turn_ended");
    }
    if (!response) {
      this.#recordRuntime(
        state,
        "agent.turn.failed",
        {
          origin: turn.origin,
          queuedAt: new Date(turn.queuedAt).toISOString(),
          prompt: finalPrompt,
          kind,
          agentMode: requestedAgentMode,
          planReminderApplied,
          ...(planReminderApplied
            ? { planReminderVersion: PLAN_REMINDER_VERSION }
            : {}),
          durationMs: Date.now() - startedAt,
          error: "Copilot session completed without an assistant response",
        },
        { trace: turn.trace, sessionId: session.sessionId },
      );
      this.#finishWorkingTurn(
        state,
        turn,
        "failed",
        new Date().toISOString(),
        "Copilot session completed without an assistant response",
      );
      turn.terminalRecorded = true;
      throw new Error(
        "Copilot session completed without an assistant response",
      );
    }
    this.options.events.publish({
      type: "agent.message_complete",
      content: response.data.content,
      ...this.#eventAttribution(state),
    });
    this.#finishWorkingTurn(state, turn, "completed", new Date().toISOString());
    if (!turn.finalObserved) {
      this.#recordRuntime(
        state,
        "agent.assistant.final",
        { content: response.data.content, source: "session-event-wait" },
        { trace: turn.trace, sessionId: session.sessionId },
      );
      turn.terminalRecorded = true;
    }
    this.#recordRuntime(
      state,
      "agent.turn.completed",
      {
        origin: turn.origin,
        queuedAt: new Date(turn.queuedAt).toISOString(),
        prompt: finalPrompt,
        kind,
        agentMode: requestedAgentMode,
        planReminderApplied,
        ...(planReminderApplied
          ? { planReminderVersion: PLAN_REMINDER_VERSION }
          : {}),
        response: response.data.content,
        durationMs: Date.now() - startedAt,
      },
      { trace: turn.trace, sessionId: session.sessionId },
    );
    turn.terminalRecorded = true;
    this.#logger.debug("Agent turn completed", {
      sessionId: session.sessionId,
      ...(state.exposeInstanceId
        ? { instanceId: state.configuration.instanceId }
        : {}),
      kind,
      prompt: finalPrompt,
      response: response.data.content,
      durationMs: Date.now() - startedAt,
    });
    return response.data.content;
  }

  async #rotateMissingManagedSession(
    state: ManagedSessionState,
    missingSession: CopilotSessionAdapter,
  ): Promise<void> {
    const oldSdkSessionId = missingSession.sessionId;
    const config = await this.#sessionConfig(state);
    const replacement = await this.#requireClient().createSession(config);
    try {
      state.unsubscribe?.();
      state.unsubscribe = undefined;
      await missingSession.disconnect();
      state.session = replacement;
      state.appliedReasoningSummary = config.reasoningSummary;
      this.#recordSessionConfiguration(state, config, replacement.sessionId);
      this.#observe(state, replacement);
    } catch (error) {
      state.unsubscribe?.();
      state.unsubscribe = undefined;
      state.session = undefined;
      try {
        await replacement.disconnect();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Missing Copilot session replacement failed and cleanup was incomplete",
        );
      }
      throw error;
    }
    this.options.events.publish({
      type: "agent.sdk_session_rotated",
      agentInstanceId: state.configuration.instanceId,
      oldSdkSessionId,
      newSdkSessionId: replacement.sessionId,
      reason: "missing-session",
    });
  }

  #liveEventTrigger(
    state: ManagedSessionState,
    request: LiveEventTurnRequest,
    status: LiveEventTriggerView["status"],
    error?: unknown,
  ): LiveEventTriggerView {
    return {
      deliveryId: request.deliveryId,
      occurrenceId: request.occurrence.occurrenceId,
      eventId: request.occurrence.eventId,
      listenerId: request.listener.id,
      agentInstanceId: request.agentInstanceId,
      sdkSessionId: state.session?.sessionId ?? "",
      kind: request.occurrence.kind,
      sourceTrack: request.occurrence.target.track.name,
      state: liveEventTypedState(request.occurrence),
      observedAt: request.occurrence.observedAt,
      ...(request.listener.messagePrefix === undefined
        ? {}
        : { messagePrefix: request.listener.messagePrefix }),
      occurrence: JSON.stringify(request.occurrence),
      summary: request.occurrence.summary,
      status,
      updatedAt: new Date().toISOString(),
      ...(error === undefined
        ? {}
        : {
            error:
              error instanceof Error
                ? error.message
                : typeof error === "string"
                  ? error
                  : "Unknown automatic Listening Event failure",
          }),
    };
  }

  #serialize<T>(
    state: ManagedSessionState,
    run: () => Promise<T>,
    turn?: InstrumentedTurn,
  ): Promise<T> {
    state.queuedTurns += 1;
    // Desktop admits the turn before skill preparation or a model switch finishes.
    // A follow-up must not reach the SDK ahead of the original prompt.
    const ready =
      state.exposeInstanceId &&
      (turn?.origin === "user" || turn?.origin === "skill")
        ? new Promise<InstrumentedTurn | undefined>((resolve) => {
            turn.onPromptSent = resolve;
          })
        : undefined;
    if (ready) state.userTurnReady = ready;
    if (turn !== undefined) {
      this.#recordRuntime(
        state,
        "agent.turn.queued",
        {
          origin: turn.origin,
          prompt: turn.prompt,
          ...(turn.agentMode === undefined
            ? {}
            : { agentMode: turn.agentMode }),
          queueDepth: state.queuedTurns,
        },
        { trace: turn.trace },
      );
    }
    const wrapped = async (): Promise<T> => {
      try {
        return await run();
      } catch (error) {
        if (turn !== undefined && !turn.terminalRecorded) {
          turn.terminalRecorded = true;
          this.#recordRuntime(
            state,
            "agent.turn.failed",
            {
              origin: turn.origin,
              queuedAt: new Date(turn.queuedAt).toISOString(),
              prompt: turn.prompt,
              queueDurationMs: Date.now() - turn.queuedAt,
              ...(turn.startedAt === undefined
                ? {}
                : { durationMs: Date.now() - turn.startedAt }),
              error: error instanceof Error ? error.message : String(error),
            },
            { trace: turn.trace },
          );
        }
        throw error;
      } finally {
        turn?.onPromptSent?.();
        if (ready && state.userTurnReady === ready) delete state.userTurnReady;
        state.queuedTurns -= 1;
      }
    };
    const result = state.turnQueue.then(wrapped, wrapped);
    state.turnQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  public send(prompt: string): Promise<string> {
    const state = this.#requireDefaultState();
    const turn = this.#newTurn("user", prompt);
    return this.#serialize(
      state,
      () => this.#sendNow(state, prompt, "user", turn),
      turn,
    );
  }

  public sendToManagedAgent(
    instanceId: string,
    prompt: string,
    agentMode?: AgentMode,
    modelSwitch?: ChatModelSwitch,
    projectSelection?: ProjectSelection,
  ): Promise<string> {
    const state = this.#requireManagedState(instanceId);
    let invocation: SkillInvocation | undefined;
    try {
      invocation = parseSkillInvocation(prompt);
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    const turn = this.#newTurn(
      invocation === undefined ? "user" : "skill",
      prompt,
      agentMode === undefined ? {} : { agentMode },
    );
    if (projectSelection?.length) turn.projectSelections = [projectSelection];
    return this.#serialize(
      state,
      async () => {
        const turnPrompt =
          invocation === undefined
            ? prompt
            : await this.#prepareSkillInvocation(state, invocation);
        return this.#sendNow(
          state,
          turnPrompt,
          "user",
          turn,
          agentMode,
          modelSwitch,
        );
      },
      turn,
    );
  }

  public async deliverManagedAgentMessage(
    instanceId: string,
    prompt: string,
    mode: "immediate" | "enqueue",
  ): Promise<void> {
    const state = this.#requireManagedState(instanceId);
    const turn = await state.userTurnReady;
    const attribution = { trace: turn?.trace };
    this.#recordRuntime(
      state,
      "agent.message.delivery.started",
      { mode },
      attribution,
    );
    try {
      if (
        !state.session ||
        !turn ||
        turn !== state.activeTurn ||
        turn.modelSwitchCancelled
      ) {
        throw new Error(
          "The current turn ended before delivery. Send your message again.",
        );
      }
      const agentMode = state.activeAgentMode;
      const messageId = await state.session.send({
        prompt: composeAgentTurnPrompt(prompt, agentMode),
        mode,
        ...(agentMode && { agentMode }),
      });
      this.#recordRuntime(
        state,
        "agent.message.delivery.completed",
        { mode, messageId },
        attribution,
      );
    } catch (error) {
      this.#recordRuntime(
        state,
        "agent.message.delivery.failed",
        { mode, error: error instanceof Error ? error.message : String(error) },
        attribution,
      );
      throw error;
    }
  }

  public async resolveManagedAgentArtifactReview(
    instanceId: string,
    request: ArtifactReviewResolution,
  ): Promise<ArtifactReviewResolutionResult> {
    const state = this.#requireManagedState(instanceId);
    const pending = state.artifactReviewRequests.get(request.requestId);
    if (pending === undefined) {
      throw new Error("This review is no longer pending.");
    }
    if (pending.review.revision !== request.revision) {
      throw new Error(
        "The draft changed while it was being reviewed. Review the latest revision.",
      );
    }
    const { draft, review } = pending;
    const attributes = {
      requestId: request.requestId,
      draftId: draft.id,
      kind: draft.kind,
      revision: review.revision,
    };
    const trace = { sessionId: pending.sessionId };
    const feedback =
      request.feedback === undefined || request.feedback.trim() === ""
        ? undefined
        : request.feedback.trim().slice(0, MAX_PLAN_FEEDBACK_LENGTH);
    const moved = (request.targets ?? []).filter(
      (target) =>
        review.files.find(({ id }) => id === target.fileId)?.scope !==
        target.scope,
    );
    if (moved.length > 0) {
      this.#recordRuntime(
        state,
        "agent.artifact_review.scope_changed",
        { ...attributes, targets: moved },
        trace,
      );
    }
    const finish = (
      result: ArtifactReviewResolutionResult,
    ): ArtifactReviewResolutionResult => {
      state.artifactReviewRequests.delete(request.requestId);
      if (result.outcome !== "changes_requested") {
        this.#closeArtifactDraft(
          state,
          result.outcome === "published" ? "published" : "discarded",
        );
      }
      this.options.events.publish({
        type: "agent.artifact_review_completed",
        requestId: request.requestId,
        draftId: draft.id,
        kind: draft.kind,
        outcome: result.outcome,
        ...(feedback === undefined ? {} : { feedback }),
        ...(result.error === undefined ? {} : { error: result.error }),
        ...(result.published === undefined
          ? {}
          : { published: result.published }),
        ...this.#eventAttribution(state),
      });
      pending.resolve({
        ...result,
        ...(feedback === undefined ? {} : { feedback }),
      });
      return result;
    };
    if (request.decision === "request_changes") {
      this.#recordRuntime(
        state,
        "agent.artifact_review.changes_requested",
        { ...attributes, feedbackCharacters: feedback?.length ?? 0 },
        trace,
      );
      return finish({ outcome: "changes_requested" });
    }
    if (request.decision === "discard") {
      this.#recordRuntime(
        state,
        "agent.artifact_review.discarded",
        { ...attributes, durationMs: Date.now() - pending.startedAt },
        trace,
      );
      return finish({ outcome: "discarded" });
    }
    // Invalid scope choices go back to the reviewer; the draft stays pending.
    const publication = draft.publication(review, request.targets);
    this.#recordRuntime(
      state,
      "agent.artifact_review.approved",
      { ...attributes, durationMs: Date.now() - pending.startedAt },
      trace,
    );
    const startedAt = Date.now();
    this.#recordRuntime(
      state,
      "agent.artifact_publish.started",
      attributes,
      trace,
    );
    try {
      const result = await this.options.artifactAuthoring!.publish(
        state.configuration.productionSessionId,
        publication,
      );
      this.#recordRuntime(
        state,
        "agent.artifact_publish.completed",
        {
          ...attributes,
          published: result.published,
          durationMs: Date.now() - startedAt,
        },
        trace,
      );
      return finish({ outcome: "published", published: result.published });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#recordRuntime(
        state,
        "agent.artifact_publish.failed",
        { ...attributes, error: message, durationMs: Date.now() - startedAt },
        trace,
      );
      return finish({ outcome: "publish_failed", error: message });
    }
  }

  public async resolveManagedAgentPlan(
    instanceId: string,
    request: {
      requestId: string;
      approved: boolean;
      planRevision?: string;
      selectedAction?: AgentPlanExitAction;
      feedback?: string;
    },
  ): Promise<boolean> {
    const state = this.#requireManagedState(instanceId);
    const session = state.session;
    if (session === undefined) {
      throw new Error(`Managed agent '${instanceId}' is not active`);
    }
    const direct = state.directPlanRequests.get(request.requestId);
    if (direct !== undefined) {
      const startedAt = Date.now();
      this.#recordRuntime(
        state,
        "agent.plan.resolution.queued",
        { requestId: request.requestId },
        { sessionId: direct.sessionId },
      );
      this.#recordRuntime(
        state,
        "agent.plan.resolution.started",
        { requestId: request.requestId },
        { sessionId: direct.sessionId },
      );
      const artifact = await this.#planArtifacts.read(
        direct.productionSessionId,
      );
      const submittedRevision =
        request.planRevision ?? direct.artifact.revision;
      if (!artifact.exists || artifact.revision !== submittedRevision) {
        this.#recordRuntime(
          state,
          "agent.plan.resolution.stale",
          {
            requestId: request.requestId,
            submittedRevision,
            currentRevision: artifact.exists ? artifact.revision : undefined,
            durationMs: Date.now() - startedAt,
          },
          { sessionId: direct.sessionId },
        );
        this.#publishPlanArtifact(state, artifact);
        if (artifact.exists) {
          direct.artifact = artifact;
          this.#publishPlanApproval(
            state,
            request.requestId,
            "The plan changed while it was being reviewed. Review the latest plan.md before continuing.",
            ["interactive", "exit_only"],
            "interactive",
            artifact,
          );
        }
        throw new Error(
          "The plan changed while it was being reviewed. Review the latest revision before approving it.",
        );
      }
      state.directPlanRequests.delete(request.requestId);
      const feedback =
        request.feedback === undefined
          ? undefined
          : boundedPlanText(request.feedback, MAX_PLAN_FEEDBACK_LENGTH);
      if (
        request.approved &&
        (request.selectedAction === "interactive" ||
          request.selectedAction === "exit_only")
      ) {
        state.activeAgentMode = "interactive";
      }
      direct.resolve({
        approved: request.approved,
        ...(request.selectedAction === undefined
          ? {}
          : { selectedAction: request.selectedAction }),
        ...(feedback === undefined ? {} : { feedback }),
      });
      this.#recordRuntime(
        state,
        "agent.plan.resolution.completed",
        {
          requestId: request.requestId,
          approved: request.approved,
          selectedAction: request.selectedAction,
          planRevision: artifact.revision,
          durationMs: Date.now() - startedAt,
        },
        { sessionId: direct.sessionId },
      );
      this.options.events.publish({
        type: "agent.plan_approval_completed",
        requestId: request.requestId,
        approved: request.approved,
        ...(request.selectedAction === undefined
          ? {}
          : { selectedAction: request.selectedAction }),
        ...(feedback === undefined ? {} : { feedback }),
        ...this.#eventAttribution(state),
      });
      return true;
    }
    return false;
  }

  public async readManagedAgentPlan(
    instanceId: string,
  ): Promise<PlanArtifactSnapshot> {
    return await this.#readPlanArtifact(this.#requireManagedState(instanceId));
  }

  public async writeManagedAgentPlan(
    instanceId: string,
    input: PlanArtifactWrite,
  ): Promise<PlanArtifactSnapshot> {
    return await this.#writePlanArtifact(
      this.#requireManagedState(instanceId),
      input,
    );
  }

  public async resolveManagedAgentElicitation(
    instanceId: string,
    request: AgentElicitationResolution,
  ): Promise<boolean> {
    const state = this.#requireManagedState(instanceId);
    const pending = state.elicitationRequests.get(request.requestId);
    if (pending === undefined) return false;
    const content =
      request.action === "accept"
        ? validateElicitationContent(pending.request, request.content ?? {})
        : undefined;
    state.elicitationRequests.delete(request.requestId);
    pending.resolve({
      action: request.action,
      ...(content === undefined ? {} : { content }),
    });
    this.#recordRuntime(
      state,
      "agent.elicitation.completed",
      {
        requestId: request.requestId,
        action: request.action,
        durationMs: Date.now() - pending.startedAt,
      },
      { sessionId: pending.sessionId },
    );
    this.options.events.publish({
      type: "agent.elicitation_completed",
      requestId: request.requestId,
      action: request.action,
      ...this.#eventAttribution(state),
    });
    return true;
  }

  public invokeManagedAgentSkill(
    instanceId: string,
    invocation: string | SkillInvocation,
    agentMode?: AgentMode,
    modelSwitch?: ChatModelSwitch,
  ): Promise<string> {
    const state = this.#requireManagedState(instanceId);
    const displayPrompt =
      typeof invocation === "string"
        ? invocation
        : formatSkillInvocation(invocation);
    const turn = this.#newTurn(
      "skill",
      displayPrompt,
      agentMode === undefined ? {} : { agentMode },
    );
    return this.#serialize(
      state,
      async () =>
        this.#sendNow(
          state,
          await this.#prepareSkillInvocation(state, invocation),
          "user",
          turn,
          agentMode,
          modelSwitch,
        ),
      turn,
    );
  }

  public async getManagedAgentHistory(
    instanceId: string,
  ): Promise<readonly AgentHistoryMessage[]> {
    const state = this.#requireManagedState(instanceId);
    const events = await state.session?.getEvents?.();
    if (events === undefined) {
      return [];
    }
    const attribution = this.#eventAttribution(state);
    return events
      .map((event) => normalizeHistoryEvent(event, attribution))
      .filter((event): event is AgentHistoryMessage => event !== undefined);
  }

  public enqueueSignalTurn(request: SignalTurnRequest): Promise<string> {
    const state = this.#findStateBySignalTargetId(request.context.consumer.id);
    if (state?.session === undefined) {
      return Promise.reject(
        new Error(
          `No active Copilot session for signal consumer '${request.context.consumer.id}'`,
        ),
      );
    }
    const key = request.context.assignmentId;
    return new Promise<string>((resolve, reject) => {
      const pending = state.pendingAutomatic.get(key);
      if (pending === undefined) {
        const prompt = formatAutomaticSignalPrompt(
          request,
          this.options.signalContext,
        );
        const upstreamTraceId =
          "traceId" in request.context &&
          typeof request.context.traceId === "string"
            ? request.context.traceId
            : request.context.assignmentId;
        const turn = this.#newTurn("output.automatic", prompt, {
          traceId: upstreamTraceId,
          occurrenceIds: [request.context.assignmentId],
          deliveryIds: [request.deliveryId],
        });
        state.pendingAutomatic.set(key, {
          request,
          deliveryIds: [request.deliveryId],
          turn,
          waiters: [{ resolve, reject }],
        });
        this.#recordRuntime(
          state,
          "agent.turn.queued",
          {
            origin: turn.origin,
            prompt,
            queueDepth: state.queuedTurns + 1,
          },
          { trace: turn.trace },
        );
      } else {
        if (request.context.sequence >= pending.request.context.sequence) {
          pending.request = request;
          pending.turn.prompt = formatAutomaticSignalPrompt(
            request,
            this.options.signalContext,
          );
        }
        pending.deliveryIds.push(request.deliveryId);
        pending.turn.trace.deliveryIds.push(request.deliveryId);
        pending.waiters.push({ resolve, reject });
      }
      if (!state.automaticDrainScheduled) {
        state.automaticDrainScheduled = true;
        void this.#serialize(state, async () => {
          try {
            while (state.pendingAutomatic.size > 0) {
              const next = state.pendingAutomatic.entries().next().value;
              if (next === undefined) break;
              const [pendingKey, item] = next;
              state.pendingAutomatic.delete(pendingKey);
              try {
                if (state.session?.sessionId === undefined) {
                  throw new Error(
                    `Managed signal target '${state.signalTargetId}' is not active`,
                  );
                }
                if (item.request.projectSelection?.length)
                  item.turn.projectSelections = [item.request.projectSelection];
                const response = await this.#sendNow(
                  state,
                  (item.turn.prompt = formatAutomaticSignalPrompt(
                    item.request,
                    this.options.signalContext,
                  )),
                  item.request.context.deliveryMode,
                  item.turn,
                );
                await this.options.signalContext?.provider?.markDelivered(
                  state.signalTargetId,
                  item.deliveryIds,
                );
                for (const waiter of item.waiters) waiter.resolve(response);
              } catch (error) {
                for (const waiter of item.waiters) waiter.reject(error);
              }
            }
          } finally {
            state.automaticDrainScheduled = false;
          }
        });
      }
    });
  }

  public pendingAgentTurns(agentInstanceId: string): Promise<void> | undefined {
    const state = this.#findStateBySignalTargetId(agentInstanceId);
    return state && state.queuedTurns > 0 ? state.turnQueue : undefined;
  }

  public enqueueLiveEventTurn(request: LiveEventTurnRequest): Promise<string> {
    const state = this.#findStateBySignalTargetId(request.agentInstanceId);
    if (state?.session === undefined) {
      return Promise.reject(
        new Error(
          `No active Copilot session for Live event listener '${request.agentInstanceId}'`,
        ),
      );
    }
    const selections: ProjectSelection[] = [];
    if (request.listener.projectSelection?.length)
      selections.push(request.listener.projectSelection);
    const prompt = formatAutomaticLiveEventPrompt(
      request,
      this.options.liveEventContext,
      ({ listener }) => {
        if (listener.projectSelection?.length)
          selections.push(listener.projectSelection);
      },
    );
    const turn = this.#newTurn("live-event.automatic", prompt, {
      traceId: request.occurrence.occurrenceId,
      occurrenceIds: [request.occurrence.occurrenceId],
      deliveryIds: [request.deliveryId],
    });
    turn.projectSelections = selections;
    this.options.events.publish({
      type: "agent.live_event_trigger_changed",
      trigger: this.#liveEventTrigger(state, request, "queued"),
    });
    return this.#serialize(
      state,
      async () => {
        state.preparedContextListener = request.listener;
        try {
          let response: string;
          try {
            response = await this.#sendNow(
              state,
              prompt,
              "automatic-action",
              turn,
            );
          } catch (error) {
            const missingSession = state.session;
            if (
              !isMissingCopilotSessionError(error) ||
              missingSession === undefined ||
              turn.toolStarted ||
              turn.retryAttempted
            ) {
              throw error;
            }
            turn.retryAttempted = true;
            await this.#rotateMissingManagedSession(state, missingSession);
            const retryTurn = this.#newTurn("live-event.automatic", prompt, {
              traceId: request.occurrence.occurrenceId,
              occurrenceIds: [request.occurrence.occurrenceId],
              deliveryIds: [request.deliveryId],
            });
            retryTurn.retryAttempted = true;
            retryTurn.projectSelections = selections;
            response = await this.#sendNow(
              state,
              prompt,
              "automatic-action",
              retryTurn,
            );
          }
          this.options.events.publish({
            type: "agent.live_event_trigger_changed",
            trigger: this.#liveEventTrigger(state, request, "completed"),
          });
          return response;
        } catch (error) {
          this.options.events.publish({
            type: "agent.live_event_trigger_changed",
            trigger: this.#liveEventTrigger(state, request, "failed", error),
          });
          throw error;
        } finally {
          state.preparedContextListener = undefined;
        }
      },
      turn,
    );
  }
}

export class HeadlessApplication {
  #state: LifecycleState = "stopped";

  public constructor(private readonly services: ApplicationServices) {}

  #requireManagedAgentMethod<
    K extends
      | "createManagedAgent"
      | "resumeManagedAgent"
      | "reconfigureManagedAgent"
      | "deactivateManagedAgent"
      | "sendToManagedAgent"
      | "deliverManagedAgentMessage"
      | "invokeManagedAgentSkill"
      | "cancelManagedAgent"
      | "getManagedAgentSessionId"
      | "getManagedAgentModel"
      | "getManagedAgentHistory"
      | "resolveManagedAgentPlan"
      | "resolveManagedAgentArtifactReview"
      | "readManagedAgentPlan"
      | "writeManagedAgentPlan"
      | "resolveManagedAgentElicitation"
      | "listModels"
      | "getAuthenticationStatus"
      | "refreshAuthentication",
  >(name: K): NonNullable<AgentService[K]> {
    const method = this.services.agent[name];
    if (method === undefined) {
      throw new Error("Configured agent does not support managed agents");
    }
    return method.bind(this.services.agent) as NonNullable<AgentService[K]>;
  }

  public get state(): LifecycleState {
    return this.#state;
  }

  public async start(options: ApplicationStartOptions = {}): Promise<void> {
    if (this.#state !== "stopped") {
      throw new Error(`Cannot start application from ${this.#state}`);
    }
    this.#setState("starting");
    try {
      await this.services.ableton.start();
      if (options.startAgent ?? true) {
        await this.services.agent.start(options.preferredAgentSessionId);
      }
      const status = await this.services.ableton.getStatus();
      this.services.events.publish({
        type: "ableton.connection_changed",
        status,
      });
      this.#setState(status.state === "connected" ? "ready" : "degraded");
    } catch (error) {
      this.#setState("degraded");
      this.services.logger.error("Application startup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  public async stop(): Promise<void> {
    if (this.#state === "stopped") {
      return;
    }
    this.#setState("stopping");
    const failures: unknown[] = [];
    for (const stop of [
      () => this.services.agent.stop(),
      () => this.services.ableton.stop(),
    ]) {
      try {
        await stop();
      } catch (error) {
        failures.push(error);
      }
    }
    this.#setState("stopped");
    if (failures.length > 0) {
      throw new AggregateError(failures, "Application shutdown failed");
    }
  }

  public async send(prompt: string): Promise<string> {
    if (this.#state !== "ready" && this.#state !== "degraded") {
      throw new Error(`Application is not running (${this.#state})`);
    }
    return this.services.agent.send(prompt);
  }

  public enqueueSignalTurn(request: SignalTurnRequest): Promise<string> {
    if (this.#state !== "ready" && this.#state !== "degraded") {
      return Promise.reject(
        new Error(`Application is not running (${this.#state})`),
      );
    }

    if (this.services.agent.enqueueSignalTurn === undefined) {
      return Promise.reject(
        new Error("Configured agent does not support signal delivery"),
      );
    }
    return this.services.agent.enqueueSignalTurn(request);
  }

  public pendingAgentTurns(agentInstanceId: string): Promise<void> | undefined {
    return this.services.agent.pendingAgentTurns?.(agentInstanceId);
  }

  public enqueueLiveEventTurn(request: LiveEventTurnRequest): Promise<string> {
    if (this.#state !== "ready" && this.#state !== "degraded") {
      return Promise.reject(
        new Error(`Application is not running (${this.#state})`),
      );
    }
    if (this.services.agent.enqueueLiveEventTurn === undefined) {
      return Promise.reject(
        new Error("Configured agent does not support Live event delivery"),
      );
    }
    return this.services.agent.enqueueLiveEventTurn(request);
  }

  /**
   * Aborts an in-flight agent turn. Returns `false` when there was nothing to
   * cancel; mutations already applied to Live are not reverted.
   */
  public cancel(): Promise<boolean> {
    return this.services.agent.cancel();
  }

  /** Identifier of the current agent conversation, when one is open. */
  public get agentSessionId(): string | undefined {
    return this.services.agent.sessionId;
  }

  public createAgentSession(): Promise<string> {
    return this.services.agent.createSession();
  }

  public resumeAgentSession(sessionId: string): Promise<void> {
    return this.services.agent.resumeSession(sessionId);
  }

  public listModels(): Promise<readonly AgentModelDescriptor[]> {
    return this.#requireManagedAgentMethod("listModels")();
  }

  public getAuthenticationStatus(): Promise<AgentAuthenticationStatus> {
    return this.#requireManagedAgentMethod("getAuthenticationStatus")();
  }

  public refreshAuthentication(): Promise<AgentAuthenticationStatus> {
    return this.#requireManagedAgentMethod("refreshAuthentication")();
  }

  public getManagedAgentSessionId(instanceId: string): string | undefined {
    return this.#requireManagedAgentMethod("getManagedAgentSessionId")(
      instanceId,
    );
  }

  public createManagedAgent(
    configuration: AgentSessionConfiguration,
  ): Promise<string> {
    return this.#requireManagedAgentMethod("createManagedAgent")(configuration);
  }

  public resumeManagedAgent(
    configuration: AgentSessionConfiguration,
    sdkSessionId: string,
  ): Promise<void> {
    return this.#requireManagedAgentMethod("resumeManagedAgent")(
      configuration,
      sdkSessionId,
    );
  }

  public reconfigureManagedAgent(
    configuration: AgentSessionConfiguration,
  ): Promise<void> {
    return this.#requireManagedAgentMethod("reconfigureManagedAgent")(
      configuration,
    );
  }

  public deactivateManagedAgent(instanceId: string): Promise<void> {
    return this.#requireManagedAgentMethod("deactivateManagedAgent")(
      instanceId,
    );
  }

  public sendToManagedAgent(
    instanceId: string,
    prompt: string,
    agentMode?: AgentMode,
    modelSwitch?: ChatModelSwitch,
    projectSelection?: ProjectSelection,
  ): Promise<string> {
    if (this.#state !== "ready" && this.#state !== "degraded") {
      return Promise.reject(
        new Error(`Application is not running (${this.#state})`),
      );
    }
    const send = this.#requireManagedAgentMethod("sendToManagedAgent");
    return projectSelection
      ? send(instanceId, prompt, agentMode, modelSwitch, projectSelection)
      : send(
          instanceId,
          prompt,
          agentMode,
          ...(modelSwitch ? [modelSwitch] : []),
        );
  }

  public deliverManagedAgentMessage(
    instanceId: string,
    prompt: string,
    mode: "immediate" | "enqueue",
  ): Promise<void> {
    return this.#requireManagedAgentMethod("deliverManagedAgentMessage")(
      instanceId,
      prompt,
      mode,
    );
  }

  public resolveManagedAgentPlan(
    instanceId: string,
    request: {
      requestId: string;
      approved: boolean;
      planRevision?: string;
      selectedAction?: AgentPlanExitAction;
      feedback?: string;
    },
  ): Promise<boolean> {
    if (this.#state !== "ready" && this.#state !== "degraded") {
      return Promise.reject(
        new Error(`Application is not running (${this.#state})`),
      );
    }
    return this.#requireManagedAgentMethod("resolveManagedAgentPlan")(
      instanceId,
      request,
    );
  }

  public resolveManagedAgentArtifactReview(
    instanceId: string,
    request: ArtifactReviewResolution,
  ): Promise<ArtifactReviewResolutionResult> {
    if (this.#state !== "ready" && this.#state !== "degraded") {
      return Promise.reject(
        new Error(`Application is not running (${this.#state})`),
      );
    }
    return this.#requireManagedAgentMethod("resolveManagedAgentArtifactReview")(
      instanceId,
      request,
    );
  }

  public readManagedAgentPlan(
    instanceId: string,
  ): Promise<PlanArtifactSnapshot> {
    return this.#requireManagedAgentMethod("readManagedAgentPlan")(instanceId);
  }

  public writeManagedAgentPlan(
    instanceId: string,
    input: PlanArtifactWrite,
  ): Promise<PlanArtifactSnapshot> {
    return this.#requireManagedAgentMethod("writeManagedAgentPlan")(
      instanceId,
      input,
    );
  }

  public resolveManagedAgentElicitation(
    instanceId: string,
    request: AgentElicitationResolution,
  ): Promise<boolean> {
    return this.#requireManagedAgentMethod("resolveManagedAgentElicitation")(
      instanceId,
      request,
    );
  }

  public invokeManagedAgentSkill(
    instanceId: string,
    invocation: string | SkillInvocation,
    agentMode?: AgentMode,
    modelSwitch?: ChatModelSwitch,
  ): Promise<string> {
    if (this.#state !== "ready" && this.#state !== "degraded") {
      return Promise.reject(
        new Error(`Application is not running (${this.#state})`),
      );
    }
    return this.#requireManagedAgentMethod("invokeManagedAgentSkill")(
      instanceId,
      invocation,
      agentMode,
      ...(modelSwitch ? [modelSwitch] : []),
    );
  }

  public cancelManagedAgent(instanceId: string): Promise<boolean> {
    return this.#requireManagedAgentMethod("cancelManagedAgent")(instanceId);
  }

  public getManagedAgentModel(instanceId: string): Promise<string | null> {
    return this.#requireManagedAgentMethod("getManagedAgentModel")(instanceId);
  }

  public getManagedAgentHistory(
    instanceId: string,
  ): Promise<readonly AgentHistoryMessage[]> {
    return this.#requireManagedAgentMethod("getManagedAgentHistory")(
      instanceId,
    );
  }

  /**
   * Reattempts the Ableton connection and publishes the resulting status. The
   * reported status is whatever the bridge observed, never an assumption.
   */
  public async connectAbleton(): Promise<ConnectionStatus> {
    if (this.#state === "stopped" || this.#state === "stopping") {
      throw new Error(`Application is not running (${this.#state})`);
    }
    await this.services.ableton.start();
    const status = await this.services.ableton.getStatus();
    this.services.events.publish({
      type: "ableton.connection_changed",
      status,
    });
    this.#setState(status.state === "connected" ? "ready" : "degraded");
    return status;
  }

  public getStatus(): Promise<ConnectionStatus> {
    return this.services.ableton.getStatus();
  }

  public getCapabilities(): Promise<CapabilityDocument> {
    return this.services.ableton.getCapabilities();
  }

  public getLiveIdentity(): Promise<LiveIdentity> {
    return this.services.ableton.getLiveIdentity();
  }

  public ping(): Promise<PingResult> {
    return this.services.ableton.ping();
  }

  public inspectSession(): Promise<SessionSnapshot> {
    return this.services.ableton.inspectSession();
  }

  public executeScenesOperation(
    params: ScenesOperationParams,
  ): Promise<ScenesOperationResult> {
    return this.services.ableton.executeScenesOperation!(params);
  }

  public executeTracksOperation(
    params: TracksOperationParams,
  ): Promise<TracksOperationResult> {
    return this.services.ableton.executeTracksOperation!(params);
  }

  public executeMixerRoutingOperation(
    params: MixerRoutingOperationParams,
  ): Promise<MixerRoutingOperationResult> {
    return this.services.ableton.executeMixerRoutingOperation!(params);
  }

  public executeTransportOperation(
    params: TransportOperationParams,
  ): Promise<TransportOperationResult> {
    return this.services.ableton.executeTransportOperation!(params);
  }

  public executeMidiNotesOperation(
    params: MidiNotesOperationParams,
  ): Promise<MidiNotesOperationResult> {
    return this.services.ableton.executeMidiNotesOperation!(params);
  }

  public executeAudioClipsOperation(
    params: AudioClipsOperationParams,
  ): Promise<AudioClipsOperationResult> {
    return this.services.ableton.executeAudioClipsOperation!(params);
  }

  public executeRecordingOperation(
    params: RecordingOperationParams,
  ): Promise<RecordingOperationResult> {
    return this.services.ableton.executeRecordingOperation!(
      recordingCommandParams(params, "headless-application"),
    );
  }

  public async inspectRecording(): Promise<
    Extract<RecordingOperationResult, { action: "inspect" }>
  > {
    if (this.services.ableton.executeRecordingOperation === undefined) {
      throw new Error("Recording inspection is unavailable");
    }
    return recordingOperationResultSchema.options[0].parse(
      await this.services.ableton.executeRecordingOperation({
        action: "inspect",
      }),
    );
  }

  public executeGrooveOperation(
    params: GrooveOperationParams,
  ): Promise<GrooveOperationResult> {
    return this.services.ableton.executeGrooveOperation!(params);
  }

  public executeSelectionViewOperation(
    params: SelectionViewOperationParams,
  ): Promise<SelectionViewOperationResult> {
    return this.services.ableton.executeSelectionViewOperation!(params);
  }

  public executeLiveHistoryOperation(
    params: LiveHistoryOperationParams,
  ): Promise<LiveHistoryOperationResult> {
    return this.services.ableton.executeLiveHistoryOperation!(params);
  }

  public executeBrowserAdapterOperation(
    params: BrowserAdapterOperationParams,
  ): Promise<BrowserAdapterOperationResult> {
    return this.services.ableton.executeBrowserAdapterOperation!(params);
  }

  public executeSessionAutomationOperation(
    params: SessionAutomationOperationParams,
  ): Promise<SessionAutomationOperationResult> {
    return this.services.ableton.executeSessionAutomationOperation!(params);
  }

  public executeArrangementAutomationOperation(
    params: ArrangementAutomationOperationParams,
  ): Promise<ArrangementAutomationOperationResult> {
    return this.services.ableton.executeArrangementAutomationOperation!(params);
  }

  public executeWarpMarkerOperation(
    params: WarpMarkerOperationParams,
  ): Promise<WarpMarkerOperationResult> {
    return this.services.ableton.executeWarpMarkerOperation!(params);
  }

  public executeSpecializedDeviceOperation(
    params: SpecializedDeviceOperationParams,
  ): Promise<SpecializedDeviceOperationResult> {
    return this.services.ableton.executeSpecializedDeviceOperation!(
      specializedDeviceCommandParams(params, "headless-application"),
    );
  }

  public executeWorkflowJobOperation(
    params: WorkflowJobOperationParams,
  ): Promise<WorkflowJobOperationResult> {
    return this.services.ableton.executeWorkflowJobOperation!(
      workflowJobCommandParams(params, "headless-application"),
    );
  }

  public setTempo(tempo: number): Promise<SetTempoResult> {
    return this.services.ableton.setTempo(tempo);
  }

  public setPlaying(isPlaying: boolean): Promise<SetPlayingResult> {
    return this.services.ableton.setPlaying(isPlaying);
  }

  public inspectArrangementTransport(
    params: InspectArrangementTransportParams,
  ): Promise<InspectArrangementTransportResult> {
    return this.services.ableton.inspectArrangementTransport(params);
  }

  public setArrangementLoop(
    params: SetArrangementLoopParams,
  ): Promise<SetArrangementLoopResult> {
    return this.services.ableton.setArrangementLoop(params);
  }

  public createCuePoint(
    params: CreateCuePointParams,
  ): Promise<CuePointMutationResult> {
    return this.services.ableton.createCuePoint(params);
  }

  public deleteCuePoint(
    params: DeleteCuePointParams,
  ): Promise<CuePointMutationResult> {
    return this.services.ableton.deleteCuePoint(params);
  }

  public createTrack(params: CreateTrackParams): Promise<TrackMutationResult> {
    return this.services.ableton.createTrack(params);
  }

  public deleteTrack(params: DeleteTrackParams): Promise<TrackMutationResult> {
    return this.services.ableton.deleteTrack(params);
  }

  public renameTrack(params: RenameTrackParams): Promise<RenameTrackResult> {
    return this.services.ableton.renameTrack(params);
  }

  public setTrackMixer(
    params: SetTrackMixerParams,
  ): Promise<SetTrackMixerResult> {
    return this.services.ableton.setTrackMixer(params);
  }

  public inspectDevices(
    params: InspectDevicesParams,
  ): Promise<InspectDevicesResult> {
    return this.services.ableton.inspectDevices(params);
  }

  public inspectSessionListeningSource(
    params: InspectSessionListeningSourceParams,
  ): Promise<InspectSessionListeningSourceResult> {
    if (this.services.ableton.inspectSessionListeningSource === undefined) {
      return Promise.reject(
        new Error("Session listening source inspection is unavailable"),
      );
    }
    return this.services.ableton.inspectSessionListeningSource(params);
  }

  public inspectArrangementListeningSource(
    params: InspectArrangementListeningSourceParams,
  ): Promise<InspectArrangementListeningSourceResult> {
    if (this.services.ableton.inspectArrangementListeningSource === undefined)
      return Promise.reject(
        new Error("Arrangement listening source inspection is unavailable"),
      );
    return this.services.ableton.inspectArrangementListeningSource(params);
  }

  public async inspectSessionListeningPreflight(
    params: InspectSessionListeningSourceParams,
  ): Promise<SessionListeningPreflightResult> {
    const request = inspectSessionListeningSourceParamsSchema.parse(params);
    const source = await this.inspectSessionListeningSource(request);
    if (source.sourceKind === "midi") {
      const { track, sceneIndex, expectedClipReference } = request.target;
      const midi = await this.inspectMidiNotes({
        index: track.index,
        expectedReference: track.expectedReference,
        expectedName: track.expectedName,
        sceneIndex,
        expectedClipReference,
        offset: 0,
        limit: 2048,
      });
      const deviceTarget = {
        index: track.index,
        expectedReference: track.expectedReference,
        expectedName: track.expectedName,
        offset: 0,
        limit: SESSION_PREFLIGHT_DEVICE_LIMIT,
      };
      let before = sessionPreflightDeviceInventorySchema.parse(
        await this.inspectDevices(deviceTarget),
      );
      const includeInstrumentTree = before.devices.some(
        (device) => device.canHaveChains || device.canHaveDrumPads,
      );
      if (includeInstrumentTree)
        before = sessionPreflightDeviceInventorySchema.parse(
          await this.inspectDevices({
            ...deviceTarget,
            includeInstrumentTree: true,
          }),
        );
      if (includeInstrumentTree && !before.instrumentTree)
        throw new Error(
          "MIDI rack preflight requires a complete instrument tree",
        );
      const devices = [];
      for (const device of before.devices) {
        if (
          device.trackReference !== track.expectedReference ||
          device.trackIndex !== track.index
        ) {
          throw new Error(
            "MIDI device inventory did not match the source track",
          );
        }
        devices.push(
          sessionPreflightDeviceParametersSchema.parse(
            await this.inspectDeviceParameters({
              index: track.index,
              expectedReference: track.expectedReference,
              expectedName: track.expectedName,
              deviceIndex: device.index,
              expectedDeviceReference: device.reference,
              expectedDeviceName: device.name,
              offset: 0,
              limit: 256,
            }),
          ),
        );
      }
      const after = sessionPreflightDeviceInventorySchema.parse(
        await this.inspectDevices({
          ...deviceTarget,
          ...(includeInstrumentTree ? { includeInstrumentTree: true } : {}),
        }),
      );
      const recording = await this.inspectRecording();
      return sessionListeningPreflightResultSchema.parse({
        source,
        midi,
        instrumentChain: { before, devices, after },
        recording,
      });
    }
    if (this.services.ableton.executeAudioClipsOperation === undefined) {
      throw new Error("Audio clip inspection is unavailable");
    }
    const { clip: audio } = audioClipsOperationResultSchema.options[0].parse(
      await this.services.ableton.executeAudioClipsOperation({
        action: "inspect",
        target: request.target,
      }),
    );
    if (
      audio.reference !== request.target.expectedClipReference ||
      audio.name !== request.target.expectedClipName
    ) {
      throw new Error(
        "Audio inspection did not match the requested Session clip",
      );
    }
    const recording = await this.inspectRecording();
    return sessionListeningPreflightResultSchema.parse({
      source,
      audio,
      recording,
    });
  }

  public inspectBrowserRoots(): Promise<InspectBrowserRootsResult> {
    return this.services.ableton.inspectBrowserRoots();
  }

  public inspectBrowserChildren(
    params: InspectBrowserChildrenParams,
  ): Promise<InspectBrowserChildrenResult> {
    return this.services.ableton.inspectBrowserChildren(params);
  }

  public searchBrowser(
    params: SearchBrowserParams,
  ): Promise<SearchBrowserResult> {
    return this.services.ableton.searchBrowser(params);
  }

  public loadBrowserItem(
    params: LoadBrowserItemParams,
  ): Promise<LoadBrowserItemResult> {
    return this.services.ableton.loadBrowserItem(params);
  }

  public inspectDeviceParameters(
    params: InspectDeviceParametersParams,
  ): Promise<InspectDeviceParametersResult> {
    return this.services.ableton.inspectDeviceParameters(params);
  }

  public inspectRackChains(
    params: InspectRackChainsParams,
  ): Promise<InspectRackChainsResult> {
    return this.services.ableton.inspectRackChains(params);
  }

  public inspectRackChainDevices(
    params: InspectRackChainDevicesParams,
  ): Promise<InspectRackChainDevicesResult> {
    return this.services.ableton.inspectRackChainDevices(params);
  }

  public inspectDrumRackPads(
    params: InspectDrumRackPadsParams,
  ): Promise<InspectDrumRackPadsResult> {
    return this.services.ableton.inspectDrumRackPads(params);
  }

  public inspectDrumPadChains(
    params: InspectDrumPadChainsParams,
  ): Promise<InspectDrumPadChainsResult> {
    return this.services.ableton.inspectDrumPadChains(params);
  }

  public inspectDrumPadChainDevices(
    params: InspectDrumPadChainDevicesParams,
  ): Promise<InspectDrumPadChainDevicesResult> {
    return this.services.ableton.inspectDrumPadChainDevices(params);
  }

  public setDeviceEnabled(
    params: SetDeviceEnabledParams,
  ): Promise<SetDeviceEnabledResult> {
    return this.services.ableton.setDeviceEnabled(params);
  }

  public setDeviceParameter(
    params: SetDeviceParameterParams,
  ): Promise<SetDeviceParameterResult> {
    return this.services.ableton.setDeviceParameter(params);
  }

  public createMidiClip(
    params: CreateMidiClipParams,
  ): Promise<CreateMidiClipResult> {
    return this.services.ableton.createMidiClip(params);
  }

  public inspectMidiNotes(
    params: InspectMidiNotesParams,
  ): Promise<InspectMidiNotesResult> {
    return this.services.ableton.inspectMidiNotes(params);
  }

  public replaceMidiNotes(
    params: ReplaceMidiNotesParams,
  ): Promise<ReplaceMidiNotesResult> {
    return this.services.ableton.replaceMidiNotes(params);
  }

  public launchSessionClip(
    params: LaunchSessionClipParams,
  ): Promise<LaunchSessionClipResult> {
    return this.services.ableton.launchSessionClip(params);
  }

  public duplicateSessionClip(
    params: DuplicateSessionClipParams,
  ): Promise<DuplicateSessionClipResult> {
    return this.services.ableton.duplicateSessionClip(params);
  }

  public deleteSessionClip(
    params: DeleteSessionClipParams,
  ): Promise<DeleteSessionClipResult> {
    return this.services.ableton.deleteSessionClip(params);
  }

  public setSessionClipProperties(
    params: SetSessionClipPropertiesParams,
  ): Promise<SetSessionClipPropertiesResult> {
    return this.services.ableton.setSessionClipProperties(params);
  }

  public createArrangementMidiClip(
    params: CreateArrangementMidiClipParams,
  ): Promise<CreateArrangementMidiClipResult> {
    return this.services.ableton.createArrangementMidiClip(params);
  }

  public inspectArrangement(
    params: InspectArrangementParams,
  ): Promise<InspectArrangementResult> {
    return this.services.ableton.inspectArrangement(params);
  }

  public inspectArrangementMidiNotes(
    params: InspectArrangementMidiNotesParams,
  ): Promise<InspectArrangementMidiNotesResult> {
    return this.services.ableton.inspectArrangementMidiNotes(params);
  }

  public deleteArrangementClip(
    params: DeleteArrangementClipParams,
  ): Promise<DeleteArrangementClipResult> {
    return this.services.ableton.deleteArrangementClip(params);
  }

  public replaceArrangementMidiNotes(
    params: ReplaceArrangementMidiNotesParams,
  ): Promise<ReplaceArrangementMidiNotesResult> {
    return this.services.ableton.replaceArrangementMidiNotes(params);
  }

  public duplicateClipToArrangement(
    params: DuplicateClipToArrangementParams,
  ): Promise<DuplicateClipToArrangementResult> {
    return this.services.ableton.duplicateClipToArrangement(params);
  }

  public fillArrangementRegion(
    params: FillArrangementRegionParams,
  ): Promise<FillArrangementRegionResult> {
    return this.services.ableton.fillArrangementRegion(params);
  }

  public setArrangementClipProperties(
    params: SetArrangementClipPropertiesParams,
  ): Promise<SetArrangementClipPropertiesResult> {
    return this.services.ableton.setArrangementClipProperties(params);
  }

  public subscribe(listener: (event: AppEvent) => void): () => void {
    return this.services.events.subscribe(listener);
  }

  #setState(state: LifecycleState): void {
    this.#state = state;
    this.services.events.publish({ type: "lifecycle.changed", state });
  }
}
