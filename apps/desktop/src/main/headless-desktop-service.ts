import { randomUUID } from "node:crypto";
import type { DecisionModels } from "./decision-models.js";
import { performance } from "node:perf_hooks";
import { withCorrelation } from "@ableton-agent/correlation";
import {
  SESSION_CONTEXT_STORE_REFERENCE,
  contextTraceSchema,
  type SessionContextPublicationRequest,
} from "@ableton-agent/project-state";

import {
  DEFAULT_SIGNAL_USAGE_INSTRUCTION,
  isMissingCopilotSessionError,
  requireEnabledAgentModel,
  type ChatModelSwitch,
  type AgentSessionConfiguration,
  type HeadlessApplication,
  type ListeningJob,
} from "@ableton-agent/application";
import {
  createAgentEventListenerId,
  createLiveEventId,
  skillNameSchema,
  type AgentEventListener,
  type ProjectSelection,
  type BoundTrackScope,
  type LiveEventDefinition,
  type OutputSubscription,
} from "@ableton-agent/agent-config";
import type {
  InspectEventSelectionResult,
  InspectDeviceParametersResult,
  InspectDevicesResult,
  InspectSessionListeningSourceParams,
  InspectSessionListeningSourceResult,
  InspectArrangementListeningSourceParams,
  InspectArrangementListeningSourceResult,
  SessionSnapshot,
} from "@ableton-agent/protocol";
import {
  inspectArrangementListeningSourceParamsSchema,
  inspectArrangementListeningSourceResultSchema,
} from "@ableton-agent/protocol";
import {
  DefaultSignalRuntime,
  projectionPreviews,
  type LiveSetSaveActionContext,
  type LiveEventRuntime,
  BarScheduler,
  type PerformanceSample,
  type LiveEventRuntimeEvent,
  type ListeningMonitors,
  type SignalRuntime,
  type SignalRuntimeEvent,
} from "@ableton-agent/runtime";
import {
  checkProductCompatibility,
  noopLogger,
  PRODUCT_VERSIONS,
  type AppEvent,
  type ConnectionStatus,
  type Logger,
} from "@ableton-agent/shared";
import {
  createAgentInstanceAssignmentId,
  stableTelemetryId,
  type OutputConnection,
} from "@ableton-agent/signal-routing";
import {
  createNonBlockingObservabilityRecorder,
  sanitizeTelemetryAttributes,
  sanitizePersistedText,
  type ConfigurationSnapshotPage,
  type AgentHistoryQuery,
  type AgentHistoryPage,
  type ConfigurationSnapshotQuery,
  type JournalHealth,
  type RetentionPolicy,
  type RetentionResult,
  type RootTracePage,
  type RootTraceQuery,
  type LocalObservabilityJournal,
} from "@ableton-agent/observability";
import type {
  AutomationAcceptance,
  AutomationTargetIdentity,
  AutomationTrace,
} from "@ableton-agent/debug-control";

import {
  desktopActiveAgentSchema,
  desktopSessionContextStoreReferenceSchema,
  desktopAgentCatalogSchema,
  desktopAgentConversationSettingsSchema,
  desktopAgentModelsSchema,
  desktopCopilotAuthStatusSchema,
  desktopLiveSetIdentitySchema,
  connectionStatusSchema,
  type DesktopMonitorsState,
  type ListenerSettings,
  type ListenerUpdate,
  type MonitorInspection,
  type MonitorReadout,
  MAX_AGENT_TRIGGER_HISTORY,
  preferencesSchema,
  type ApprovalDecision,
  type AutoApprovalTarget,
  type ContextChip,
  type DesktopAppEvent,
  type DesktopConnectionStatus,
  type DiagnosticCheck,
  type DesktopLifecycleState,
  type DesktopAgentEventListener,
  type DesktopEventsState,
  type DecisionOperation,
  type DecisionResult,
  type EventTracePage,
  type DesktopOutputAssignment,
  type DesktopOutputConnection,
  type DesktopOutputsState,
  type DesktopAgentCatalog,
  type DesktopAutoApprovalUpdate,
  type DesktopAgentDefinition,
  type DesktopAgentConfigOverrides,
  type DesktopAgentConversationSettings,
  type DesktopAgentHistoryMessage,
  type DesktopActiveAgent,
  type DesktopAgentModel,
  type DesktopCopilotAuthStatus,
  type DesktopAgentMode,
  type MessageDeliveryMode,
  type DesktopAgentArtifactReviewResolution,
  type DesktopAgentArtifactReviewResult,
  type DesktopPlanArtifactSnapshot,
  type DesktopPreferences,
  type DesktopLiveSetSnapshot,
  type DesktopRecordingInspection,
  type DesktopSessionListeningPreflight,
  type DesktopLiveSetIdentity,
  type DesktopSession,
  type ScheduleChange,
  type ProjectPreviewRequest,
  type ProjectPreviewResult,
  type PlanSection,
  type LatestAcceptedOutput,
  type LiveEventDefinitionDraft,
  type LiveEventTrigger,
  type OutputDeliveryMode,
  type PendingLiveSetTransition,
  type LiveSetTransitionDecision,
} from "../contracts.js";
import type { ApprovalCoordinator } from "./approvals.js";
import type { AgentCatalogService } from "./agent-catalog.js";
import type {
  DesktopService,
  JsonPreferencesStore,
  JsonSessionStore,
} from "./desktop-service.js";
import { composeAgentPrompt } from "./prompt.js";
import { normalizeSharedEvent } from "./shared-event-adapter.js";
import {
  toDesktopCapabilities,
  toDesktopSnapshot,
  type TrackDevices,
} from "./snapshot-adapter.js";
import type {
  LiveSetSessionAssociation,
  LiveSetSessionStore,
} from "./live-set-session-store.js";
import {
  desktopListeningJobSchema,
  desktopListeningListRequestSchema,
  desktopListeningPageSchema,
  desktopListeningTraceSchema,
  desktopListeningStageSchema,
  listeningTerminal,
  type DesktopListeningJob,
  type DesktopListeningCancellationOptions,
  type DesktopListeningListRequest,
  type DesktopListeningPage,
} from "../listening-contracts.js";

/** Devices and parameters read per track when building a Live Set snapshot. */
const deviceReadLimit = 32;
const parameterReadLimit = 64;
const diagnosticMessageLimit = 512;
const forkedHistoryMessageLimit = 100;
const forkedHistoryCharacterLimit = 40_000;
/** The sessions view shows the most recent entries; older ones are dropped. */
const storedSessionLimit = 100;
const defaultLiveSetIdentityPollIntervalMs = 10_000;
const maximumLiveSetIdentityPollBackoffMs = 60_000;
const defaultAgentSendTransitionWaitMs = 2_000;

class AgentSendTransitionError extends Error {
  public constructor(
    public readonly code:
      "transition_failed" | "transition_timed_out" | "service_stopping",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AgentSendTransitionError";
  }
}

function normalizeLiveSetSessionTitles(
  sessions: readonly DesktopSession[],
  liveSetId: string,
  canonicalSessionId: string,
  updatedAt: string,
): DesktopSession[] {
  const ordered = sessions
    .filter((session) => session.liveSetId === liveSetId)
    .sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.id.localeCompare(right.id),
    );
  const nonCanonical = ordered.filter(({ id }) => id !== canonicalSessionId);
  const titles = new Map<string, string>([
    [canonicalSessionId, "App session"],
    ...nonCanonical.map(
      (session, index) => [session.id, `App session_${index + 2}`] as const,
    ),
  ]);
  return sessions.map((session) => {
    const title = titles.get(session.id);
    return title === undefined || title === session.title
      ? session
      : { ...session, title, updatedAt };
  });
}

function cancellableDelay(
  durationMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Cancelled", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, durationMs);
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export interface LiveSetSnapshotHistoryRecord {
  readonly snapshot: DesktopLiveSetSnapshot;
  readonly capturedAt: string;
  readonly trigger: "manual" | "save";
  readonly observedAt?: string;
  readonly fileModifiedTimeNs?: string;
  readonly fileSizeBytes?: number;
  readonly productionSessionId?: string;
  readonly activeAgents: readonly {
    readonly activeAgentId: string;
    readonly sdkSessionId?: string;
  }[];
}

/** Persistence seam implemented by the unified history database owner. */
export interface LiveSetSnapshotHistoryRepository {
  save(record: LiveSetSnapshotHistoryRecord): Promise<void>;
}

export interface HeadlessDesktopServiceOptions {
  application: HeadlessApplication;
  approvals: ApprovalCoordinator;
  preferencesStore: JsonPreferencesStore;
  sessionStore: JsonSessionStore;
  liveSetSessionStore?: LiveSetSessionStore;
  agentCatalog?: Pick<AgentCatalogService, "current" | "refresh"> &
    Partial<Pick<AgentCatalogService, "runtimeSkills">>;
  signals?: SignalRuntime;
  liveEvents?: LiveEventRuntime;
  projectContext?: {
    setProjectSelections(selections: ProjectSelection[]): void;
    refreshProjectSelections(): void;
    previewProjectContext(selections: ProjectSelection[]): ProjectPreviewResult;
  };
  playbackClock?: {
    subscribe(
      listener: (sample: PerformanceSample | undefined) => void,
    ): () => void;
  };
  /** Shared Machine Listening monitors the GUI and agents arm and disarm. */
  monitors?: ListeningMonitors;
  decisionModels?: DecisionModels;
  controlDecision?: (
    sessionId: string,
    agentInstanceId: string,
    operation: DecisionOperation,
  ) => Promise<DecisionResult>;
  /**
   * Composition-time findings (e.g. a missing bridge token) surfaced through
   * diagnostics, because they happen before any renderer can receive events.
   */
  startupNotices?: readonly {
    label: string;
    status: "pass" | "warn" | "fail";
    detail: string;
  }[];
  /** Reports failures that have no user-visible surface of their own. */
  onError?: (message: string, context: Record<string, unknown>) => void;
  onLoggingLevelChange?: (level: DesktopPreferences["loggingLevel"]) => void;
  onApprovalPolicyChange?: (
    policy: DesktopPreferences["approvalPolicy"],
  ) => void;
  onAgentTurnTimeoutChange?: (minutes: number) => void;
  onListeningTimingPolicyChange?: (
    policy: DesktopPreferences["listening"],
  ) => void;
  onAgentReasoningVisibilityChange?: (
    visibility: DesktopPreferences["agentReasoningVisibility"],
  ) => void;
  onAutoApprovedAgentIdsChange?: (
    agentInstanceIds: ReadonlySet<string>,
  ) => void;
  onMemoryAutoApprovedAgentIdsChange?: (
    agentInstanceIds: ReadonlySet<string>,
  ) => void;
  logger?: Logger;
  liveSetIdentityPollIntervalMs?: number;
  agentSendTransitionWaitMs?: number;
  /** Quiet period after an observed Save before reading the LOM. */
  saveCaptureDelayMs?: number;
  /** Main-process-owned journal. It is never exposed to the renderer. */
  eventJournal?: DesktopEventJournal;
  /** Close context handles after runtime/action drain and before journal closure. */
  closeSessionContext?: () => Promise<void>;
  /** Disarm owned listeners while their authenticated ingress is still alive. */
  quiesceListening?: () => Promise<void>;
  reconfigureEventJournal?: (policy: RetentionPolicy) => Promise<void>;
  onEventHistoryEnabledChange?: (enabled: boolean) => void;
  eventHistoryUnavailable?: boolean;
  snapshotHistory?: LiveSetSnapshotHistoryRepository;
  copilotCliAvailable?: boolean;
}

export type DesktopEventJournal = Pick<
  LocalObservabilityJournal,
  | "enqueue"
  | "enqueueConfigurationSnapshot"
  | "appendAgentHistory"
  | "appendSetHistory"
  | "readRootTraces"
  | "readAgentHistory"
  | "readTrace"
  | "readConfigurationSnapshots"
  | "getHealth"
  | "runRetention"
  | "deleteTrace"
  | "clear"
  | "shutdown"
>;

interface ActiveTurn {
  messageId: string;
  assistantMessageId: string;
  cancelRequested: boolean;
  sdkSessionId?: string;
  sdkTurnId?: string;
}

interface ActiveAgentTarget {
  productionSessionId: string;
  agentInstanceId: string;
}

interface ResolvedActiveAgentTarget {
  session: DesktopSession;
  instance: DesktopActiveAgent;
}

/**
 * Desktop adapter over the shared {@link HeadlessApplication}.
 *
 * Every conversational capability is delegated to the shared composition; the
 * adapter only translates shared events, status, and snapshots into the desktop
 * contracts and owns desktop-only state (sessions list, preferences, selected
 * context, plan). Operations the shared runtime cannot perform are reported as
 * unsupported instead of being simulated.
 */
export class HeadlessDesktopService implements DesktopService {
  readonly #bars = new BarScheduler();
  readonly #preparedDeadlines = new Map<string, number>();
  #unsubscribeClock: (() => void) | undefined;
  #scheduleOwner: string | undefined;
  readonly #pendingSchedules = new Map<
    string,
    { id: string; agentInstanceId: string; due: number }
  >();
  readonly #dispatching = new Set<string>();
  readonly #scheduleHistory: NonNullable<
    DesktopEventsState["scheduleStatus"]
  >["history"] = [];
  readonly #listeners = new Set<(event: DesktopAppEvent) => void>();
  readonly #application: HeadlessApplication;
  readonly #approvals: ApprovalCoordinator;
  readonly #signals: SignalRuntime;
  readonly #liveEvents: LiveEventRuntime | undefined;
  readonly #logger: Logger;
  #unsubscribeShared: (() => void) | undefined;
  #unsubscribeApprovals: (() => void) | undefined;
  #unsubscribeSignals: (() => void) | undefined;
  #unsubscribeLiveEvents: (() => void) | undefined;
  #unsubscribeMonitors: (() => void) | undefined;
  #unsubscribeDecisions: (() => void) | undefined;
  #monitorConnectionKey = "";
  /** Last discovered Machine Listening devices; refreshed on request. */
  #monitorListeners: Awaited<
    ReturnType<ListeningMonitors["discover"]>
  >["listeners"] = [];
  /** Devices seen earlier in this app session that are no longer connected. */
  #lostMonitors: {
    sessionId: string | undefined;
    listeners: {
      listenerId: string;
      trackReference: string;
      deviceReference: string;
      displayName: string;
    }[];
  } = { sessionId: undefined, listeners: [] };
  #monitorError: string | undefined;
  #sessions: DesktopSession[] = [];
  readonly #listeningJobs = new Map<string, DesktopListeningJob>();
  readonly #retiredListeningPasses = new Set<string>();
  #listeningRevision = 0;
  #preferences: DesktopPreferences = preferencesSchema.parse({});
  #preferenceSaveTail: Promise<void> = Promise.resolve();
  #sessionActionTail: Promise<void> = Promise.resolve();
  readonly #agentActionTails = new Map<string, Promise<void>>();
  #pendingSessionActions = 0;
  #lifecycle: DesktopLifecycleState = "stopped";
  #pinnedContext: ContextChip[] = [];
  #turn: ActiveTurn | undefined;
  readonly #managedTurns = new Map<string, ActiveTurn>();
  readonly #pendingChatModels = new Map<
    string,
    { sdkSessionId: string; model: string }
  >();
  readonly #managedAgentReplacements = new Set<string>();
  readonly #automaticStreamMessageIds = new Map<string, string>();
  readonly #managedTurnCleanup = new Set<string>();
  #acceptingActions = false;
  #pendingActionableLifecycle:
    Extract<DesktopLifecycleState, "ready" | "degraded"> | undefined;
  #latestOutputs = new Map<string, LatestAcceptedOutput>();
  #snapshotRefresh: Promise<DesktopLiveSetSnapshot> | undefined;
  #snapshotRefreshTrigger: "startup" | "manual" | "save" | undefined;
  #manualSnapshotCapture: Promise<DesktopLiveSetSnapshot> | undefined;
  #snapshotEnrichmentGeneration = 0;
  #activeAppSessionId: string | undefined;
  readonly #sdkSessionIds = new Map<string, string>();
  readonly #ephemeralSessionIds = new Set<string>();
  #liveSetAssociations: LiveSetSessionAssociation[] = [];
  #liveSetIdentity: DesktopLiveSetIdentity | undefined;
  #pendingLiveSetTransition: PendingLiveSetTransition | undefined;
  #pendingFirstSaveCapture:
    | Pick<
        LiveSetSaveActionContext,
        "observation" | "receivedAt" | "projectRevision"
      >
    | undefined;
  #liveSetIdentityTimer: NodeJS.Timeout | undefined;
  #liveSetIdentityRefresh: Promise<void> | undefined;
  #liveSetIdentityRead: Promise<DesktopLiveSetIdentity | undefined> | undefined;
  #liveSetIdentityPollFailures = 0;
  readonly #liveSetOwnershipTransitions = new Set<Promise<void>>();
  #transitionCommitting = false;
  #eventJournal: DesktopEventJournal | undefined;
  #eventJournalTransitionFailure: string | undefined;

  public constructor(private readonly options: HeadlessDesktopServiceOptions) {
    this.#application = options.application;
    this.#approvals = options.approvals;
    this.#signals = options.signals ?? new DefaultSignalRuntime({});
    this.#liveEvents = options.liveEvents;
    this.#logger = options.logger ?? noopLogger;
    this.#eventJournal = options.eventJournal;
  }

  public async start(): Promise<void> {
    const startedAt = Date.now();
    this.#logger.info("Desktop service starting");
    this.#unsubscribeShared = this.#application.subscribe((event) =>
      this.#onSharedEvent(event),
    );
    this.#unsubscribeApprovals = this.#approvals.setPublisher(
      (approval, attribution) => {
        if (this.#listeners.size === 0) return false;
        const owner =
          attribution.agentInstanceId === undefined
            ? undefined
            : this.#sessions.find((session) =>
                session.activeAgents.some(
                  ({ id }) => id === attribution.agentInstanceId,
                ),
              );
        const instance = owner?.activeAgents.find(
          ({ id }) => id === attribution.agentInstanceId,
        );
        const turn =
          attribution.agentInstanceId !== undefined &&
          attribution.sdkSessionId !== undefined &&
          owner?.id === this.#activeAppSessionId &&
          instance?.sdkSessionId === attribution.sdkSessionId
            ? this.#managedTurns.get(attribution.agentInstanceId)
            : undefined;
        const boundTurn =
          attribution.trace !== undefined &&
          turn?.sdkTurnId === attribution.trace.correlationId
            ? turn
            : undefined;
        this.emit({
          type: "approval.requested",
          approval,
          ...(boundTurn === undefined
            ? {}
            : { operationId: boundTurn.messageId }),
          ...(owner === undefined ? {} : { appSessionId: owner.id }),
          ...attribution,
        });
        return true;
      },
    );
    this.#unsubscribeSignals = this.#signals.subscribe((event) =>
      this.#onSignalEvent(event),
    );
    this.#unsubscribeLiveEvents = this.#liveEvents?.subscribe((event) =>
      this.#onLiveEventRuntimeEvent(event),
    );
    this.#unsubscribeMonitors = this.options.monitors?.registry.subscribe(() =>
      this.#emitLiveEvents(),
    );
    this.#unsubscribeDecisions = this.options.monitors?.decisions?.subscribe(
      (owner) => {
        this.#emitLiveEvents();
        if (!owner) return;
        const { sessionId, agentId } = owner;
        const decisionAgents = this.options.monitors?.decisions
          ?.list(sessionId)
          .filter((d) => d.agentInstanceId === agentId)
          .map(({ agent }) => ({
            id: agent.agentId,
            version: agent.version,
            configuration: agent.configuration,
            playbackEnabled: agent.playbackEnabled,
            ...(agent.granted && { approvedLiveSetId: owner.liveSetId }),
          }));
        if (!decisionAgents) return;
        void this.#queueSessionAction(async () => {
          const session = this.#sessions.find((s) => s.id === sessionId);
          if (
            !session ||
            session.liveSetId !== owner.liveSetId ||
            !session.activeAgents.some((a) => a.id === agentId)
          )
            return;
          await this.#replaceStoredAppSessionStrict(session, {
            ...session,
            activeAgents: session.activeAgents.map((agent) =>
              agent.id === agentId ? { ...agent, decisionAgents } : agent,
            ),
          });
        }).catch((error: unknown) =>
          this.#report("Decision agents could not be saved", error),
        );
      },
    );
    const catalog =
      (await this.options.agentCatalog?.refresh()) ??
      desktopAgentCatalogSchema.parse({});
    this.#preferences = await this.#loadPreferences();
    this.options.onAgentTurnTimeoutChange?.(
      this.#preferences.agentTurnTimeoutMinutes,
    );
    this.options.onAgentReasoningVisibilityChange?.(
      this.#preferences.agentReasoningVisibility,
    );
    if (this.options.eventHistoryUnavailable === true) {
      this.#preferences = {
        ...this.#preferences,
        eventHistoryEnabled: false,
      };
    }
    this.options.onEventHistoryEnabledChange?.(
      this.#preferences.eventHistoryEnabled,
    );
    this.#sessions = await this.#loadSessions();
    this.#sdkSessionIds.clear();
    this.#liveSetAssociations = await this.#loadLiveSetAssociations();
    this.#activeAppSessionId = undefined;
    this.#publishAutoApprovedAgentIds();
    this.emit({ type: "preferences.changed", preferences: this.#preferences });
    this.emit({ type: "sessions.changed", sessions: this.#sessions });
    this.emit({ type: "agents.catalog_changed", catalog });

    try {
      await this.#signals.start();
    } catch (error) {
      this.#report("Signal ingress startup failed", error);
    }
    try {
      await this.#application.start({
        startAgent: true,
      });
    } catch (error) {
      this.#report("Agent startup failed", error);
      // Startup aborted before the shared runtime published a connection
      // status, so report the status the bridge actually observed.
      this.emit({
        type: "ableton.connection_changed",
        status: connectionStatusSchema.parse(
          await this.#application.getStatus(),
        ),
      });
    }
    await this.#restoreOrRegisterSession(await this.#readLiveIdentity());
    const activeSession = this.#activeSession();
    if (activeSession !== undefined) {
      for (const instance of activeSession.activeAgents) {
        await this.#recordAgentConfiguration(activeSession, instance);
      }
    }
    this.#bindActiveOutputAssignments();
    this.#acceptingActions = true;
    this.#publishPendingActionableLifecycle();
    this.#emitOutputs();
    if ((await this.#application.getStatus()).state === "connected") {
      try {
        await this.#beginSnapshotRefresh(false, "startup");
      } catch (error) {
        this.#report("Live Set snapshot could not be read", error);
      }
    }
    this.#scheduleLiveIdentityRefresh();
    this.#logger.info("Desktop service started", {
      durationMs: Date.now() - startedAt,
      sessionId: this.#application.agentSessionId,
      sessionCount: this.#sessions.length,
    });
  }

  public async stop(): Promise<void> {
    const startedAt = Date.now();
    this.#logger.info("Desktop service stopping");
    this.#acceptingActions = false;
    this.#bindSchedules(undefined);
    this.#pendingChatModels.clear();
    await this.options.monitors?.decisions?.recording?.stop();
    if (this.#liveSetIdentityTimer !== undefined) {
      clearTimeout(this.#liveSetIdentityTimer);
      this.#liveSetIdentityTimer = undefined;
    }
    this.#pendingActionableLifecycle = undefined;
    this.#approvals.denyAll();
    await this.#preferenceSaveTail;
    await this.#liveSetIdentityRefresh;
    if (this.#liveSetOwnershipTransitions.size > 0) {
      const ownershipDrain = Promise.allSettled([
        ...this.#liveSetOwnershipTransitions,
      ]);
      let drainTimeout: NodeJS.Timeout | undefined;
      const drained = await Promise.race([
        ownershipDrain.then(() => true),
        new Promise<false>((resolve) => {
          drainTimeout = setTimeout(
            () => resolve(false),
            defaultAgentSendTransitionWaitMs,
          );
        }),
      ]);
      if (drainTimeout !== undefined) clearTimeout(drainTimeout);
      if (!drained) {
        this.#logger.warn(
          "Live Set ownership transitions did not settle during shutdown",
          {
            transitionCount: this.#liveSetOwnershipTransitions.size,
            waitLimitMs: defaultAgentSendTransitionWaitMs,
          },
        );
      }
      this.#liveSetOwnershipTransitions.clear();
    }
    await this.#drainSnapshotRefresh();
    await this.#sessionActionTail;
    await this.#drainAgentActions();
    await this.#sessionActionTail;
    try {
      await this.options.preferencesStore.save(this.#preferences);
    } catch (error) {
      this.#report("Preferences could not be saved", error);
    }
    try {
      await this.options.quiesceListening?.();
    } catch (error) {
      this.#report(
        "Listening shutdown failed; ingress remains available for cleanup",
        error,
      );
      throw error;
    } finally {
      await this.options.decisionModels?.stop();
    }
    try {
      await this.#signals.stop();
    } catch (error) {
      this.#report("Signal ingress shutdown reported failures", error);
    }
    try {
      await this.#application.stop();
    } catch (error) {
      this.#report("Shutdown reported failures", error);
    }
    let contextShutdownFailure: { error: unknown } | undefined;
    try {
      await this.options.closeSessionContext?.();
    } catch (error) {
      contextShutdownFailure = { error };
      this.#report("Context storage shutdown reported failures", error);
    }
    await this.#eventJournal?.shutdown();
    this.#eventJournal = undefined;
    this.#unsubscribeApprovals?.();
    this.#unsubscribeApprovals = undefined;
    this.#unsubscribeShared?.();
    this.#unsubscribeShared = undefined;
    this.#unsubscribeSignals?.();
    this.#unsubscribeSignals = undefined;
    this.#unsubscribeLiveEvents?.();
    this.#unsubscribeLiveEvents = undefined;
    this.#unsubscribeMonitors?.();
    this.#unsubscribeMonitors = undefined;
    this.#unsubscribeDecisions?.();
    this.#unsubscribeDecisions = undefined;
    this.#turn = undefined;
    this.#automaticStreamMessageIds.clear();
    this.#activeAppSessionId = undefined;
    this.#publishAutoApprovedAgentIds();
    if (contextShutdownFailure !== undefined) {
      throw contextShutdownFailure.error;
    }
    this.#logger.info("Desktop service stopped", {
      durationMs: Date.now() - startedAt,
    });
  }

  public async send(
    message: string,
    context: ContextChip[],
    options?: {
      origin: "automation";
      trace: AutomationTrace;
      requestId: string;
      expectedTarget?: AutomationTargetIdentity;
    },
  ): Promise<AutomationAcceptance> {
    this.#assertAccepting();
    if (this.#turn) {
      throw new Error("An agent operation is already in progress");
    }
    if (this.#pendingSessionActions > 0) {
      throw new Error("A session transition is already in progress");
    }
    const messageId = randomUUID();
    const turn: ActiveTurn = {
      messageId,
      assistantMessageId: randomUUID(),
      cancelRequested: false,
    };
    const expectedSessionId = this.#activeAppSessionId;
    if (expectedSessionId === undefined) {
      throw new Error("No active App session");
    }
    const { managedTarget, selection } = await this.#queueSessionAction(
      async () => {
        const selection = this.#withPinnedContext(context);
        const session = this.#requireExpectedActiveSession(expectedSessionId);
        this.#assertAutomationTarget(options?.expectedTarget, session);
        if (this.options.agentCatalog === undefined) {
          return { managedTarget: undefined, selection };
        }
        const instance = this.#selectedAgent(session);
        if (instance === undefined) {
          if (this.#selectedSdkSessionId(session) === undefined) {
            throw new Error("No selected active agent");
          }
          return { managedTarget: undefined, selection };
        }
        return {
          managedTarget: {
            productionSessionId: expectedSessionId,
            agentInstanceId: instance.id,
            agentMode: instance.mode ?? "interactive",
          },
          selection,
        };
      },
    );
    this.#logger.debug("Desktop agent turn accepted", {
      messageId,
      message,
      context: selection,
    });
    if (this.options.agentCatalog !== undefined) {
      if (managedTarget !== undefined) {
        const accepted = await this.#beginManagedTurn(
          managedTarget,
          () =>
            this.#application.sendToManagedAgent(
              managedTarget.agentInstanceId,
              composeAgentPrompt(message, selection),
              managedTarget.agentMode,
            ),
          () =>
            this.#assertAutomationTarget(
              options?.expectedTarget,
              this.#requireActiveSession(),
            ),
        );
        if (options?.origin === "automation") {
          this.emit({
            type: "agent.user_message_submitted",
            messageId: accepted.messageId,
            ...(accepted.turn === undefined ? {} : { turn: accepted.turn }),
            content: message,
            agentInstanceId: managedTarget.agentInstanceId,
            agentMode: managedTarget.agentMode,
            origin: "automation",
            timestamp: Date.now(),
            traceId: options.trace.traceId,
            correlationId: options.trace.correlationId,
            causationId: options.requestId,
          });
        }
        return accepted;
      }
    }
    this.#turn = turn;
    this.emit({
      type: "operation.changed",
      operation: {
        id: messageId,
        label: "Agent turn",
        status: "running",
        detail:
          selection.length > 0
            ? `Context: ${selection.map((item) => item.label).join(", ")}`
            : "No selected context",
        warnings: [],
        changed: [],
        unchanged: [],
        retryable: false,
        undoable: false,
        timestamp: Date.now(),
      },
    });
    void this.#runTurn(turn, composeAgentPrompt(message, selection));
    if (options?.origin === "automation") {
      this.emit({
        type: "agent.user_message_submitted",
        messageId,
        content: message,
        agentMode: "interactive",
        origin: "automation",
        timestamp: Date.now(),
        traceId: options.trace.traceId,
        correlationId: options.trace.correlationId,
        causationId: options.requestId,
      });
    }
    return { accepted: true, messageId };
  }

  #assertAutomationTarget(
    expected: AutomationTargetIdentity | undefined,
    session: DesktopSession,
  ): void {
    if (expected === undefined) return;
    const selected = this.#selectedAgent(session);
    if (
      session.id !== expected.appSessionId ||
      selected?.id !== expected.agentInstanceId ||
      selected.sdkSessionId !== expected.sdkSessionId
    ) {
      throw new Error("Automation target changed before submission");
    }
  }

  /** Pinned context first, then the caller's selection, deduplicated by id. */
  #withPinnedContext(context: readonly ContextChip[]): ContextChip[] {
    return [
      ...this.#pinnedContext.filter(
        (pinned) => !context.some((chip) => chip.id === pinned.id),
      ),
      ...context,
    ];
  }

  async #runTurn(turn: ActiveTurn, prompt: string): Promise<void> {
    const startedAt = Date.now();
    try {
      await this.#application.send(prompt);
      this.#logger.debug("Desktop agent turn completed", {
        messageId: turn.messageId,
        prompt,
        durationMs: Date.now() - startedAt,
      });
      this.#completeTurn(turn, {
        status: "completed",
        label: "Agent turn",
        detail: "The agent finished this turn.",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#logger.error("Desktop agent turn failed", {
        messageId: turn.messageId,
        prompt,
        durationMs: Date.now() - startedAt,
        error: message,
      });
      this.#completeTurn(turn, {
        status: turn.cancelRequested ? "cancelled" : "failed",
        label: "Agent turn",
        detail: turn.cancelRequested ? "Cancelled by you." : message,
        ...(turn.cancelRequested ? {} : { warnings: [message] }),
      });
      if (!turn.cancelRequested) {
        this.emit({ type: "diagnostic", level: "error", message });
      }
    } finally {
      if (this.#turn === turn) this.#turn = undefined;
    }
  }

  #completeTurn(
    turn: ActiveTurn,
    view: {
      status: "completed" | "failed" | "cancelled";
      label: string;
      detail: string;
      warnings?: string[];
    },
  ): void {
    this.emit({
      type: "operation.changed",
      operation: {
        id: turn.messageId,
        label: view.label,
        status: view.status,
        detail: view.detail,
        warnings: view.warnings ?? [],
        changed: [],
        unchanged: [],
        // The shared runtime cannot replay or revert a turn, so neither
        // recovery affordance is offered for one.
        retryable: false,
        undoable: false,
        timestamp: Date.now(),
      },
    });
  }

  public async cancel(): Promise<{ cancelled: boolean }> {
    if (this.options.agentCatalog !== undefined) {
      const selected = this.#selectedAgent(this.#requireActiveSession());
      if (selected !== undefined) return this.cancelActiveAgent(selected.id);
      if (
        this.#selectedSdkSessionId(this.#requireActiveSession()) === undefined
      ) {
        return { cancelled: false };
      }
    }
    const turn = this.#turn;
    if (!turn) return { cancelled: false };
    const cancelled = await this.#application.cancel();
    if (cancelled) {
      turn.cancelRequested = true;
      this.emit({
        type: "diagnostic",
        level: "warning",
        message:
          "Cancellation requested. Changes already applied in Live are not undone.",
      });
    }
    return { cancelled };
  }

  public async createSession(): Promise<string> {
    this.#assertAccepting();
    return this.#queueSessionAction(async () => {
      if (this.#turn) {
        throw new Error(
          "Cannot create a session while an agent turn is running",
        );
      }
      if (this.#managedTurns.size > 0 || this.#managedTurnCleanup.size > 0) {
        throw new Error(
          "Cannot create a session while a managed agent turn is running",
        );
      }
      return this.#withSuspendedSignals(async () => {
        if (this.options.agentCatalog !== undefined) {
          return this.#createManagedAppSession("New App session");
        }
        const sdkSessionId = await this.#application.createAgentSession();
        return this.#rememberSession(sdkSessionId, "New App session");
      });
    });
  }

  public async getSessions(): Promise<DesktopSession[]> {
    return [...this.#sessions];
  }

  public async getSessionForContext(
    sessionId: string,
  ): Promise<DesktopSession | undefined> {
    const session = this.#sessions.find(({ id }) => id === sessionId);
    return session === undefined ? undefined : structuredClone(session);
  }

  public publishSessionContext(
    request: SessionContextPublicationRequest,
  ): Promise<DesktopSession> {
    this.#assertAccepting(true);
    const trace = contextTraceSchema.parse(request.trace);
    const reference = desktopSessionContextStoreReferenceSchema.parse(
      request.contextStore,
    );
    const startedAt = performance.now();
    const journal = this.#eventJournal;
    const recorder =
      journal === undefined
        ? undefined
        : createNonBlockingObservabilityRecorder({
            enqueue: (event) => journal.enqueue(event),
            enqueueConfigurationSnapshot: () => undefined,
          });
    let cause = trace.causationId;
    const emit = (stage: string, error?: unknown) => {
      const id = randomUUID();
      recorder?.enqueue({
        version: 2,
        id,
        occurredAt: new Date().toISOString(),
        name: `desktop.context.publication.${stage}`,
        source: "desktop",
        category: "context",
        stage,
        level: stage === "failed" ? "error" : "info",
        outcome:
          stage === "completed"
            ? "success"
            : stage === "failed"
              ? "failure"
              : stage === "cancelled"
                ? "cancelled"
                : "unknown",
        durationMs: performance.now() - startedAt,
        sessionId: request.sessionId,
        liveSetId: request.liveSetId,
        activeAgentId: request.activeAgentId,
        correlationId: trace.correlationId,
        causationId: cause,
        trace: { traceId: trace.traceId, spanId: id },
        attributes: sanitizeTelemetryAttributes(
          error === undefined ? {} : { error },
        ),
      });
      cause = id;
    };
    emit("queued");
    return this.#queueSessionAction(async () => {
      emit("started");
      try {
        request.signal?.throwIfAborted();
        const session = this.#sessions.find(
          ({ id }) => id === request.sessionId,
        );
        if (
          session === undefined ||
          session.liveSetId !== request.liveSetId ||
          !session.activeAgents.some(({ id }) => id === request.activeAgentId)
        ) {
          throw new Error(
            "Context publication requires the exact invoking App session, Live Set and agent",
          );
        }
        emit("progress");
        const next = {
          ...session,
          contextStore: desktopSessionContextStoreReferenceSchema.parse({
            ...reference,
            schemaVersion: SESSION_CONTEXT_STORE_REFERENCE.schemaVersion,
            kinds: [
              ...new Set([
                ...(session.contextStore?.kinds ?? []),
                ...reference.kinds,
              ]),
            ],
          }),
          updatedAt: new Date().toISOString(),
        };
        const sessions = this.#sessions.map((candidate) =>
          candidate.id === session.id ? next : candidate,
        );
        await this.options.sessionStore.save(
          sessions.filter(
            ({ id }) => id === session.id || !this.#ephemeralSessionIds.has(id),
          ),
          {
            trace,
            activeAgentId: request.activeAgentId,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          },
        );
        this.#sessions = sessions;
        this.#ephemeralSessionIds.delete(session.id);
        this.emit({
          type: "sessions.changed",
          sessions: [...this.#sessions],
          ...(this.#activeAppSessionId === undefined
            ? {}
            : { activeSessionId: this.#activeAppSessionId }),
        });
        emit("completed");
        return structuredClone(next);
      } catch (error) {
        emit(request.signal?.aborted === true ? "cancelled" : "failed", error);
        throw error;
      }
    });
  }

  public async persistActiveSession(): Promise<DesktopSession> {
    this.#assertAccepting();
    return this.#queueSessionAction(() =>
      this.#persistIfEphemeral(this.#requireActiveSession()),
    );
  }

  async #persistIfEphemeral(session: DesktopSession): Promise<DesktopSession> {
    if (!this.#ephemeralSessionIds.has(session.id)) return session;
    this.#ephemeralSessionIds.delete(session.id);
    try {
      await this.options.sessionStore.save(
        this.#sessions.filter(({ id }) => !this.#ephemeralSessionIds.has(id)),
      );
    } catch (error) {
      this.#ephemeralSessionIds.add(session.id);
      throw error;
    }
    this.emit({
      type: "sessions.changed",
      sessions: [...this.#sessions],
      activeSessionId: session.id,
    });
    return session;
  }

  public async getAgentCatalog(): Promise<DesktopAgentCatalog> {
    return (
      this.options.agentCatalog?.current ?? desktopAgentCatalogSchema.parse({})
    );
  }

  public async refreshAgentCatalog(): Promise<DesktopAgentCatalog> {
    this.#assertAccepting();
    return this.#refreshAgentCatalogUnchecked();
  }

  async #refreshAgentCatalogUnchecked(): Promise<DesktopAgentCatalog> {
    if (this.options.agentCatalog === undefined) {
      throw new Error("Agent definitions are not configured");
    }
    const scoped = this.options
      .agentCatalog as typeof this.options.agentCatalog & {
      refreshForSession?: (sessionId?: string) => Promise<DesktopAgentCatalog>;
    };
    const catalog =
      scoped.refreshForSession === undefined
        ? await scoped.refresh()
        : await scoped.refreshForSession(this.#activeAppSessionId);
    this.emit({ type: "agents.catalog_changed", catalog });
    return catalog;
  }

  public async listActiveAgents(): Promise<DesktopActiveAgent[]> {
    return [...this.#requireActiveSession().activeAgents];
  }

  public async getCopilotAuthStatus(): Promise<DesktopCopilotAuthStatus> {
    this.#assertAccepting();
    const startedAt = Date.now();
    const correlationId = randomUUID();
    const traceId = randomUUID();
    const queuedSpanId = randomUUID();
    const enqueueLifecycle = (
      name: string,
      input: {
        spanId: string;
        parentSpanId?: string;
        causationId?: string;
        level?: "info" | "warn" | "error";
        outcome?: "success" | "failure";
        durationMs?: number;
        state?: DesktopCopilotAuthStatus["state"];
      },
    ): void => {
      const event = {
        version: 2 as const,
        id: randomUUID(),
        occurredAt: new Date().toISOString(),
        name,
        category: "application",
        source: "desktop-copilot-auth",
        level: input.level ?? "info",
        ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
        ...(input.durationMs === undefined
          ? {}
          : { durationMs: input.durationMs }),
        correlationId,
        ...(input.causationId === undefined
          ? {}
          : { causationId: input.causationId }),
        trace: {
          traceId,
          spanId: input.spanId,
          ...(input.parentSpanId === undefined
            ? {}
            : { parentSpanId: input.parentSpanId }),
        },
        attributes: input.state === undefined ? {} : { state: input.state },
      };
      void this.#eventJournal?.enqueue(event).catch((error: unknown) => {
        this.options.onError?.("Copilot authentication event write failed", {
          operation: name,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    enqueueLifecycle("desktop.copilot_auth_check.queued", {
      spanId: queuedSpanId,
    });
    const startedSpanId = randomUUID();
    enqueueLifecycle("desktop.copilot_auth_check.started", {
      spanId: startedSpanId,
      parentSpanId: queuedSpanId,
      causationId: queuedSpanId,
    });
    try {
      const status = await this.#application.getAuthenticationStatus();
      if (status.state === "authenticated") {
        const result = desktopCopilotAuthStatusSchema.parse(status);
        enqueueLifecycle("desktop.copilot_auth_check.completed", {
          spanId: randomUUID(),
          parentSpanId: startedSpanId,
          causationId: startedSpanId,
          outcome: "success",
          durationMs: Date.now() - startedAt,
          state: result.state,
        });
        return result;
      }
      const result = desktopCopilotAuthStatusSchema.parse({
        state:
          this.options.copilotCliAvailable === false
            ? "cli-unavailable"
            : "authentication-required",
        message:
          this.options.copilotCliAvailable === false
            ? "GitHub CLI was not found. Install GitHub CLI and run 'gh auth login'."
            : "GitHub CLI is not authenticated. Run 'gh auth login', then restart Signature.",
      });
      enqueueLifecycle("desktop.copilot_auth_check.completed", {
        spanId: randomUUID(),
        parentSpanId: startedSpanId,
        causationId: startedSpanId,
        outcome: "success",
        durationMs: Date.now() - startedAt,
        state: result.state,
      });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const normalized = message.toLowerCase();
      const state = normalized.includes("not authenticated")
        ? "authentication-required"
        : normalized.includes("entitlement") ||
            normalized.includes("copilot access")
          ? "entitlement-unavailable"
          : normalized.includes("runtime") ||
              normalized.includes("client not connected")
            ? "runtime-unavailable"
            : "transient-failure";
      const result = desktopCopilotAuthStatusSchema.parse({ state, message });
      enqueueLifecycle("desktop.copilot_auth_check.failed", {
        spanId: randomUUID(),
        parentSpanId: startedSpanId,
        causationId: startedSpanId,
        level: "error",
        outcome: "failure",
        durationMs: Date.now() - startedAt,
        state: result.state,
      });
      return result;
    }
  }

  public async refreshCopilotAuthentication(): Promise<DesktopCopilotAuthStatus> {
    this.#assertAccepting();
    await this.#application.refreshAuthentication();
    return this.getCopilotAuthStatus();
  }

  public async listAgentModels(): Promise<DesktopAgentModel[]> {
    this.#assertAccepting();
    return desktopAgentModelsSchema.parse(await this.#application.listModels());
  }

  public async createActiveAgent(
    definitionName: string,
  ): Promise<DesktopActiveAgent> {
    this.#assertAccepting();
    const productionSessionId = this.#activeAppSessionId;
    if (productionSessionId === undefined) {
      throw new Error("No active App session");
    }
    const candidate = this.#activeAgentFromDefinition(
      this.#requireDefinition(definitionName),
    );
    return this.#queueAgentAction(candidate.id, async () => {
      await this.#queueSessionAction(async () => {
        this.#requireExpectedActiveSession(productionSessionId);
      });
      const instance = await this.#resolveAgentBindings(candidate);
      const sdkSessionId = await this.#application.createManagedAgent(
        this.#managedConfiguration(instance),
      );
      const connected = { ...instance, sdkSessionId };
      let commitStarted = false;
      try {
        return await this.#queueSessionAction(async () => {
          const session =
            this.#requireExpectedActiveSession(productionSessionId);
          commitStarted = true;
          await this.#replaceActiveProductionSession({
            ...session,
            activeAgents: [...session.activeAgents, connected],
            selectedAgentInstanceId: connected.id,
          });
          await this.#recordAgentConfiguration(
            this.#requireExpectedActiveSession(productionSessionId),
            connected,
          );
          this.#bindActiveOutputAssignments();
          this.#publishAutoApprovedAgentIds();
          this.emit({
            type: "agent.instance_changed",
            instance: connected,
            change: "created",
          });
          return connected;
        });
      } catch (error) {
        if (
          !commitStarted &&
          this.#application.getManagedAgentSessionId(connected.id) !== undefined
        ) {
          try {
            await this.#application.deactivateManagedAgent(connected.id);
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              `Agent instance '${connected.id}' creation failed and rollback was incomplete`,
            );
          }
        }
        throw error;
      }
    });
  }

  public async renameActiveAgent(
    instanceId: string,
    label: string,
  ): Promise<DesktopActiveAgent> {
    const target = this.#captureActiveAgentTarget(instanceId);
    return this.#queueActiveAgentAction(
      target,
      async ({ session, instance }) => {
        const renamed = { ...instance, label };
        await this.#replaceAgent(session, renamed);
        this.emit({
          type: "agent.instance_changed",
          instance: renamed,
          change: "renamed",
        });
        return renamed;
      },
    );
  }

  public async configureActiveAgent(
    instanceId: string,
    overrides: DesktopAgentConfigOverrides,
  ): Promise<DesktopActiveAgent> {
    const target = this.#captureActiveAgentTarget(instanceId);
    return this.#queueActiveAgentTransaction(
      target,
      async ({ instance }) => {
        const configured = await this.#resolveAgentBindings(
          desktopActiveAgentSchema.parse({
            ...instance,
            config: { ...instance.config, ...overrides },
            modified: true,
          }),
        );
        await this.#application.reconfigureManagedAgent(
          this.#managedConfiguration(configured),
        );
        return configured;
      },
      async ({ session }, configured) => {
        await this.#replaceAgent(session, configured);
        await this.#recordAgentConfiguration(session, configured);
        this.emit({
          type: "agent.instance_changed",
          instance: configured,
          change: "configured",
        });
        return configured;
      },
      async ({ instance }) => this.#rollbackAgentConfiguration(instance),
    );
  }

  public async resetActiveAgent(
    instanceId: string,
  ): Promise<DesktopActiveAgent> {
    const target = this.#captureActiveAgentTarget(instanceId);
    return this.#queueActiveAgentTransaction(
      target,
      async ({ instance: current }) => {
        const definition = this.#requireDefinition(current.definitionName);
        const reset = await this.#resolveAgentBindings({
          ...this.#activeAgentFromDefinition(
            definition,
            current.sdkSessionId,
            current.id,
          ),
          eventListeners: current.eventListeners,
          outputSubscriptions: current.outputSubscriptions,
          forkedHistory: current.forkedHistory ?? [],
        });
        await this.#application.reconfigureManagedAgent(
          this.#managedConfiguration(reset),
        );
        return reset;
      },
      async ({ session }, reset) => {
        await this.#replaceAgent(session, reset);
        await this.#recordAgentConfiguration(session, reset);
        this.#bindActiveOutputAssignments();
        this.#publishAutoApprovedAgentIds();
        this.#emitLiveEvents();
        this.emit({
          type: "agent.instance_changed",
          instance: reset,
          change: "reset",
        });
        return reset;
      },
      async ({ instance }) => this.#rollbackAgentConfiguration(instance),
    );
  }

  public async selectActiveAgent(
    instanceId: string,
  ): Promise<DesktopActiveAgent> {
    const target = this.#captureActiveAgentTarget(instanceId);
    return this.#queueActiveAgentAction(
      target,
      async ({ session, instance }) => {
        await this.#replaceActiveProductionSession({
          ...session,
          selectedAgentInstanceId: instanceId,
          outputAssignments: instance.outputSubscriptions,
        });
        this.#bindActiveOutputAssignments();
        this.emit({
          type: "agent.instance_changed",
          instance,
          change: "selected",
        });
        return instance;
      },
    );
  }

  public async setActiveAgentConversationSettings(
    instanceId: string,
    settings: DesktopAgentConversationSettings,
  ): Promise<DesktopActiveAgent> {
    const requested = desktopAgentConversationSettingsSchema.parse(settings);
    const target = this.#captureActiveAgentTarget(instanceId);
    return this.#queueAgentAction(instanceId, async () => {
      this.#managedAgentReplacements.add(instanceId);
      try {
        const original = await this.#queueSessionAction(async () =>
          this.#resolveActiveAgentTarget(target),
        );
        if (
          original.instance.model === requested.model &&
          original.instance.reasoningEffort === requested.reasoningEffort
        ) {
          return original.instance;
        }
        if (
          this.#managedTurns.has(instanceId) ||
          original.instance.lifecycle === "busy"
        ) {
          throw new Error(
            `Agent instance '${instanceId}' has a turn in progress`,
          );
        }
        if (requested.model === undefined) {
          if (requested.reasoningEffort !== undefined) {
            throw new Error(
              "SDK default model does not support an explicit reasoning effort",
            );
          }
        } else {
          const available = await this.listAgentModels();
          const selected = requireEnabledAgentModel(available, requested.model);
          if (
            requested.reasoningEffort !== undefined &&
            (!selected.capabilities.reasoningEffort ||
              !selected.supportedReasoningEfforts.includes(
                requested.reasoningEffort,
              ))
          ) {
            throw new Error(
              `Copilot model '${requested.model}' does not support the '${requested.reasoningEffort}' reasoning effort`,
            );
          }
        }
        const oldSdkSessionId = original.instance.sdkSessionId;
        if (oldSdkSessionId === undefined) {
          throw new Error(`Agent instance '${instanceId}' has no SDK session`);
        }
        const configured: DesktopActiveAgent = { ...original.instance };
        delete configured.chatModel;
        delete configured.model;
        delete configured.reasoningEffort;
        if (requested.model !== undefined) configured.model = requested.model;
        if (requested.reasoningEffort !== undefined) {
          configured.reasoningEffort = requested.reasoningEffort;
        }
        const sdkSessionId = await this.#application.createManagedAgent(
          this.#managedConfiguration(configured),
        );
        const replacement = desktopActiveAgentSchema.parse({
          ...configured,
          sdkSessionId,
          forkedHistory: [],
          triggerHistory: [],
        });
        try {
          return await this.#queueSessionAction(async () => {
            const { session } = this.#resolveActiveAgentTarget(
              target,
              original.instance,
            );
            await this.#replaceActiveProductionSessionStrict({
              ...session,
              activeAgents: session.activeAgents.map((candidate) =>
                candidate.id === instanceId ? replacement : candidate,
              ),
            });
            await this.#recordAgentConfiguration(session, replacement);
            this.#approvals.denyForAgentInstanceIds(new Set([instanceId]));
            this.emit({
              type: "agent.instance_changed",
              instance: replacement,
              change: "conversation-settings-changed",
            });
            return replacement;
          });
        } catch (error) {
          try {
            await this.#application.resumeManagedAgent(
              this.#managedConfiguration(original.instance),
              oldSdkSessionId,
            );
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              `Agent instance '${instanceId}' conversation settings change failed and rollback was incomplete`,
            );
          }
          throw error;
        }
      } finally {
        this.#managedAgentReplacements.delete(instanceId);
      }
    });
  }

  public async setAutoApproval(
    target: AutoApprovalTarget,
    enabled: boolean,
  ): Promise<DesktopAutoApprovalUpdate> {
    return this.#updateAutoApproval(target, { autoApprove: enabled });
  }

  public async setMemoryAutoApproval(
    target: AutoApprovalTarget,
    enabled: boolean,
  ): Promise<DesktopAutoApprovalUpdate> {
    return this.#updateAutoApproval(target, { autoApproveMemory: enabled });
  }

  async #updateAutoApproval(
    target: AutoApprovalTarget,
    patch: Partial<
      Pick<DesktopActiveAgent, "autoApprove" | "autoApproveMemory">
    >,
  ): Promise<DesktopAutoApprovalUpdate> {
    this.#assertAccepting();
    const { productionSessionId, instanceIds } = await this.#queueSessionAction(
      async () => {
        const productionSessionId = this.#activeAppSessionId;
        if (productionSessionId === undefined) {
          throw new Error("No active App session");
        }
        const session = this.#requireExpectedActiveSession(productionSessionId);
        const instanceIds =
          target === "all"
            ? session.activeAgents.map(({ id }) => id).sort()
            : session.activeAgents.some(({ id }) => id === target)
              ? [target]
              : (() => {
                  throw new Error(`Agent instance '${target}' not found`);
                })();
        return { productionSessionId, instanceIds };
      },
    );

    return this.#queueAgentActions(instanceIds, () =>
      this.#queueSessionAction(async () => {
        const current = this.#requireExpectedActiveSession(productionSessionId);
        for (const instanceId of instanceIds) {
          if (!current.activeAgents.some(({ id }) => id === instanceId)) {
            throw new Error(
              `Agent instance '${instanceId}' changed in App session '${productionSessionId}' while the operation was queued`,
            );
          }
        }
        if (
          target === "all" &&
          (current.activeAgents.length !== instanceIds.length ||
            current.activeAgents.some(({ id }) => !instanceIds.includes(id)))
        ) {
          throw new Error(
            `Active agents changed in App session '${productionSessionId}' while the operation was queued`,
          );
        }
        const targetIds = new Set(instanceIds);
        const instances = current.activeAgents
          .filter(({ id }) => targetIds.has(id))
          .map((instance) => ({ ...instance, ...patch }));
        const updatedById = new Map(
          instances.map((instance) => [instance.id, instance]),
        );
        const updatedSession = {
          ...current,
          activeAgents: current.activeAgents.map(
            (instance) => updatedById.get(instance.id) ?? instance,
          ),
        };
        await this.#replaceActiveProductionSessionStrict(updatedSession);
        for (const instance of instances) {
          this.emit({
            type: "agent.instance_changed",
            instance,
            change: "configured",
          });
        }
        this.#publishAutoApprovedAgentIds();
        return {
          instances,
          session: this.#requireExpectedActiveSession(productionSessionId),
        };
      }),
    );
  }

  public async deactivateActiveAgent(instanceId: string): Promise<void> {
    const target = this.#captureActiveAgentTarget(instanceId);
    await this.#queueActiveAgentTransaction(
      target,
      async () => {
        if (this.#managedTurns.has(instanceId)) {
          throw new Error(
            `Agent instance '${instanceId}' has a turn in progress`,
          );
        }
        await this.#application.deactivateManagedAgent(instanceId);
      },
      async ({ session, instance }) => {
        const activeAgents = session.activeAgents.filter(
          ({ id }) => id !== instanceId,
        );
        const selectedAgentInstanceId =
          session.selectedAgentInstanceId === instanceId
            ? activeAgents[0]?.id
            : session.selectedAgentInstanceId;
        await this.#replaceActiveProductionSession({
          ...session,
          activeAgents,
          ...(session.scheduledMessages
            ? {
                scheduledMessages: session.scheduledMessages.map((source) => ({
                  ...source,
                  ...(source.projectSelections && {
                    projectSelections: Object.fromEntries(
                      Object.entries(source.projectSelections).filter(
                        ([id]) => id !== instanceId,
                      ),
                    ),
                  }),
                  agentInstanceIds: source.agentInstanceIds.filter(
                    (id) => id !== instanceId,
                  ),
                })),
              }
            : {}),
          ...(selectedAgentInstanceId === undefined
            ? { selectedAgentInstanceId: undefined }
            : { selectedAgentInstanceId }),
        });
        this.#bindActiveOutputAssignments();
        this.#publishAutoApprovedAgentIds();
        this.emit({
          type: "agent.instance_changed",
          instance,
          change: "deactivated",
        });
      },
      async (original) => this.#rollbackDeactivatedAgent(original),
    );
  }

  public async hydrateActiveAgentHistory(
    instanceId: string,
  ): Promise<DesktopAgentHistoryMessage[]> {
    const target = this.#captureActiveAgentTarget(instanceId);
    return this.#queueActiveAgentTransaction(
      target,
      async ({ instance }) => {
        const current = (
          await this.#application.getManagedAgentHistory(instanceId)
        ).map((message) => {
          const sdkSessionId = message.sdkSessionId ?? instance.sdkSessionId;
          return {
            ...message,
            agentInstanceId: instanceId,
            ...(sdkSessionId === undefined ? {} : { sdkSessionId }),
          };
        });
        return [
          ...(instance.forkedHistory ?? []).map((message) => ({
            ...message,
            eventId: `fork:${instance.id}:${message.eventId}`,
            agentInstanceId: instance.id,
            ...(instance.sdkSessionId === undefined
              ? {}
              : { sdkSessionId: instance.sdkSessionId }),
          })),
          ...current,
        ];
      },
      async ({ instance }, history) => {
        this.emit({
          type: "agent.history_hydrated",
          agentInstanceId: instanceId,
          ...(instance.sdkSessionId === undefined
            ? {}
            : { sdkSessionId: instance.sdkSessionId }),
          history,
        });
        return history;
      },
    );
  }

  public getActiveAgentModel(instanceId: string): Promise<string | null> {
    this.#captureActiveAgentTarget(instanceId);
    return this.#application.getManagedAgentModel(instanceId);
  }

  public stageChatModel(
    instanceId: string,
    sdkSessionId: string,
    model: string | null,
  ): void {
    const { instance } = this.#resolveActiveAgentTarget(
      this.#captureActiveAgentTarget(instanceId),
    );
    if (instance.sdkSessionId !== sdkSessionId)
      throw new Error("Chat changed while selecting model.");
    if (model === null) this.#pendingChatModels.delete(instanceId);
    else this.#pendingChatModels.set(instanceId, { sdkSessionId, model });
  }

  #chatModelSwitch(target: ActiveAgentTarget, model: string): ChatModelSwitch {
    return {
      model,
      applied: (chatModel, sdkSessionId) =>
        this.#queueActiveAgentAction(target, async ({ session, instance }) => {
          if (instance.sdkSessionId !== sdkSessionId)
            throw new Error("Chat changed while switching model.");
          const updated = { ...instance, chatModel };
          await this.#replaceAgent(session, updated);
          const pending = this.#pendingChatModels.get(instance.id);
          if (pending?.sdkSessionId === sdkSessionId && pending.model === model)
            this.#pendingChatModels.delete(instance.id);
          await this.#recordAgentConfiguration(session, updated);
          this.emit({
            type: "agent.instance_changed",
            instance: updated,
            change: "chat-model-changed",
          });
        }),
    };
  }

  public async sendToActiveAgent(
    instanceId: string,
    message: string,
    context: ContextChip[] = [],
    agentMode: DesktopAgentMode = "interactive",
    targetModel?: string,
    deliveryMode?: MessageDeliveryMode,
  ): Promise<{ accepted: true; messageId: string }> {
    this.#assertSendAvailable();
    const messageId = randomUUID();
    await this.#waitForLiveSetOwnershipTransitions(messageId);
    this.#assertAccepting();
    const prompt = composeAgentPrompt(
      message,
      this.#withPinnedContext(context),
    );
    const target = this.#captureActiveAgentTarget(instanceId);
    if (deliveryMode && this.#managedTurns.has(instanceId)) {
      this.#resolveActiveAgentTarget(target);
      await this.#application.deliverManagedAgentMessage(
        instanceId,
        prompt,
        deliveryMode,
      );
      return { accepted: true, messageId };
    }
    return this.#beginManagedTurn(
      target,
      () =>
        this.#application.sendToManagedAgent(
          instanceId,
          prompt,
          agentMode,
          ...(targetModel ? [this.#chatModelSwitch(target, targetModel)] : []),
        ),
      undefined,
      messageId,
    );
  }

  public setActiveAgentMode(
    instanceId: string,
    mode: DesktopAgentMode,
  ): Promise<DesktopActiveAgent> {
    const target = this.#captureActiveAgentTarget(instanceId);
    return this.#queueActiveAgentAction(
      target,
      async ({ session, instance }) => {
        const updated = { ...instance, mode };
        await this.#replaceActiveProductionSession({
          ...session,
          activeAgents: session.activeAgents.map((candidate) =>
            candidate.id === instanceId ? updated : candidate,
          ),
        });
        this.emit({
          type: "agent.instance_changed",
          instance: updated,
          change: "mode-changed",
        });
        return updated;
      },
    );
  }

  public async resolveActiveAgentPlan(
    instanceId: string,
    request: {
      requestId: string;
      approved: boolean;
      planRevision?: string;
      selectedAction?: "exit_only" | "interactive";
      feedback?: string;
    },
  ): Promise<boolean> {
    this.#captureActiveAgentTarget(instanceId);
    const resolved = await this.#application.resolveManagedAgentPlan(
      instanceId,
      request,
    );
    if (
      resolved &&
      request.approved &&
      (request.selectedAction === "interactive" ||
        request.selectedAction === "exit_only")
    ) {
      await this.setActiveAgentMode(instanceId, "interactive");
    }
    return resolved;
  }

  public async resolveActiveAgentArtifactReview(
    instanceId: string,
    request: DesktopAgentArtifactReviewResolution,
  ): Promise<DesktopAgentArtifactReviewResult> {
    this.#captureActiveAgentTarget(instanceId);
    const result = await this.#application.resolveManagedAgentArtifactReview(
      instanceId,
      request,
    );
    return {
      outcome: result.outcome,
      ...(result.published === undefined
        ? {}
        : { published: result.published.map((entry) => ({ ...entry })) }),
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  }

  public readActiveAgentPlan(
    instanceId: string,
  ): Promise<DesktopPlanArtifactSnapshot> {
    this.#captureActiveAgentTarget(instanceId);
    return this.#application.readManagedAgentPlan(instanceId);
  }

  public writeActiveAgentPlan(
    instanceId: string,
    input: { content: string; expectedRevision?: string },
  ): Promise<DesktopPlanArtifactSnapshot> {
    this.#captureActiveAgentTarget(instanceId);
    return this.#application.writeManagedAgentPlan(instanceId, input);
  }

  public resolveActiveAgentElicitation(
    instanceId: string,
    request: {
      requestId: string;
      action: "accept" | "decline" | "cancel";
      content?: Readonly<Record<string, string | number | boolean | string[]>>;
    },
  ): Promise<boolean> {
    this.#captureActiveAgentTarget(instanceId);
    return this.#application.resolveManagedAgentElicitation(
      instanceId,
      request,
    );
  }

  public invokeActiveAgentSkill(
    instanceId: string,
    skillName: string,
    argumentsText: string,
    context: ContextChip[] = [],
    agentMode: DesktopAgentMode = "interactive",
    targetModel?: string,
  ): Promise<{ accepted: true; messageId: string }> {
    skillNameSchema.parse(skillName);
    const request = composeAgentPrompt(
      argumentsText,
      this.#withPinnedContext(context),
    );
    const target = this.#captureActiveAgentTarget(instanceId);
    return this.#beginManagedTurn(
      target,
      () =>
        this.#application.invokeManagedAgentSkill(
          instanceId,
          {
            skillName,
            request,
          },
          agentMode,
          ...(targetModel ? [this.#chatModelSwitch(target, targetModel)] : []),
        ),
      () => {
        if (!(
          this.options.agentCatalog?.current.skills.some(
            (skill) => skill.name === skillName,
          ) ?? false
        )) {
          throw new Error(`Unknown skill '${skillName}'`);
        }
      },
    );
  }

  public async cancelActiveAgent(
    instanceId: string,
    options?: DesktopListeningCancellationOptions,
  ): Promise<{ cancelled: boolean }> {
    return this.#listeningOperation(
      "cancel",
      {
        sessionId:
          options?.sessionId ?? this.#activeAppSessionId ?? "unassigned",
        agentId: instanceId,
      },
      options?.trace,
      async () => {
        this.#assertAccepting();
        if (
          options !== undefined &&
          options.sessionId !== this.#activeAppSessionId
        )
          throw new Error(
            "The selected App session changed. Refresh before cancelling capture.",
          );
        this.#requireActiveAgent(instanceId);
        const turn = this.#managedTurns.get(instanceId);
        const cancelled =
          await this.#application.cancelManagedAgent(instanceId);
        if (cancelled) {
          if (turn !== undefined) turn.cancelRequested = true;
          this.emit({
            type: "diagnostic",
            level: "warning",
            message:
              "Cancellation requested for this agent's turn and owned captures. Cancellation does not stop Live transport; changes already applied are not undone.",
          });
        }
        return { cancelled };
      },
    );
  }

  public reportListeningJob(source: ListeningJob): void {
    const startedAt = performance.now();
    const session = this.#sessions.find(
      ({ id }) => id === source.owner.sessionId,
    );
    if (
      this.#lifecycle === "stopped" ||
      this.#retiredListeningPasses.has(source.passId) ||
      session === undefined ||
      session.liveSetId !== source.owner.liveSetId ||
      !session.activeAgents.some(({ id }) => id === source.owner.agentId)
    ) {
      throw new Error(
        "Listening lifecycle owner is unavailable or changed; refresh the App session.",
      );
    }
    let evidenceTruncated = false;
    const sanitize = (value: unknown, key?: string): unknown => {
      if (typeof value === "string") {
        const redacted = sanitizePersistedText(value);
        const limit =
          key === "summary"
            ? 1024
            : key === "value"
              ? 256
              : key === "error"
                ? 2048
                : undefined;
        if (limit !== undefined && key !== "error" && redacted.length > limit)
          evidenceTruncated = true;
        return limit === undefined ? redacted : redacted.slice(0, limit);
      }
      if (Array.isArray(value)) return value.map((child) => sanitize(child));
      if (value !== null && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value).map(([key, child]) => [
            key,
            sanitize(child, key),
          ]),
        );
      return value;
    };
    let job = desktopListeningJobSchema.parse(
      sanitize({
        passId: source.passId,
        sessionId: source.owner.sessionId,
        liveSetId: source.owner.liveSetId,
        agentId: source.owner.agentId,
        trace: source.trace,
        stage: source.stage,
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
        durationMs: source.durationMs,
        ...(source.captureProgress === undefined
          ? {}
          : { captureProgress: source.captureProgress }),
        contextIds: source.contextIds.slice(0, 100),
        ...(source.metricResults === undefined
          ? {}
          : { metricResults: source.metricResults }),
        ...(source.error === undefined
          ? {}
          : {
              error: source.error,
            }),
        ...(source.failureEvidence === undefined
          ? {}
          : { failureEvidence: source.failureEvidence }),
        cleanupPolicy: source.cleanupPolicy ?? "leave-running",
        evidence: "lifecycle-only",
        ...(source.session === undefined ? {} : { session: source.session }),
      }),
    );
    if (evidenceTruncated && job.failureEvidence !== undefined)
      job.failureEvidence = {
        ...job.failureEvidence,
        coverage:
          job.failureEvidence.coverage === "unavailable"
            ? "unavailable"
            : "partial",
        coverageReasons: [
          ...new Set([
            "diagnostic-truncated" as const,
            ...job.failureEvidence.coverageReasons,
          ]),
        ],
      };
    const previous = this.#listeningJobs.get(job.passId);
    if (
      previous !== undefined &&
      (previous.sessionId !== job.sessionId ||
        previous.liveSetId !== job.liveSetId ||
        previous.agentId !== job.agentId ||
        previous.trace.traceId !== job.trace.traceId)
    )
      throw new Error(
        "Listening pass identity cannot be rebound to another owner.",
      );
    if (
      previous !== undefined &&
      (job.updatedAt < previous.updatedAt ||
        job.durationMs < previous.durationMs ||
        (listeningTerminal(previous.stage) && job.stage !== previous.stage) ||
        (!listeningTerminal(job.stage) &&
          desktopListeningStageSchema.options.indexOf(job.stage) <
            desktopListeningStageSchema.options.indexOf(previous.stage)))
    ) {
      this.#recordListening(
        "presentation",
        "progress",
        job,
        job.trace,
        performance.now() - startedAt,
        {
          ignored: "stale-job",
        },
      );
      return;
    }
    if (previous?.stage === "failed" || previous?.stage === "interrupted")
      job = {
        ...job,
        error: previous.error,
        failureEvidence: previous.failureEvidence,
      };
    if (previous === undefined && this.#listeningJobs.size >= 100) {
      const expired = [...this.#listeningJobs].find(([, value]) =>
        listeningTerminal(value.stage),
      );
      if (expired === undefined)
        throw new Error(
          "Listening inventory is full with active captures. Cancel owned work before retrying.",
        );
      this.#retireListeningPass(expired[0]);
    }
    this.#listeningJobs.set(job.passId, job);
    this.#listeningRevision++;
    this.#recordListening(
      "presentation",
      "completed",
      job,
      job.trace,
      performance.now() - startedAt,
      {
        passId: job.passId,
        listeningStage: job.stage,
        cleanupPolicy: job.cleanupPolicy,
        listeningDurationMs: job.durationMs,
        ...(job.captureProgress === undefined
          ? {}
          : { captureProgress: job.captureProgress }),
        ...(job.metricResults === undefined
          ? {}
          : { metricResults: job.metricResults }),
        ...(job.error === undefined ? {} : { error: job.error }),
        ...(job.failureEvidence === undefined
          ? {}
          : {
              failureEvidence: job.failureEvidence,
            }),
      },
    );
    this.emit({
      type: "listening.changed",
      page: this.#listeningPage(session.id),
    });
  }

  public async listListeningJobs(
    request: DesktopListeningListRequest,
  ): Promise<DesktopListeningPage> {
    const parsed = desktopListeningListRequestSchema.parse(request);
    return this.#listeningOperation(
      "inventory",
      parsed,
      parsed.trace,
      async () => {
        this.#assertAccepting(true);
        const session = this.#sessions.find(
          ({ id }) => id === parsed.sessionId,
        );
        if (
          session === undefined ||
          !session.activeAgents.some(({ id }) => id === parsed.agentId)
        )
          throw new Error(
            "Unknown App session or agent for listening inventory. Select an available agent and refresh.",
          );
        return desktopListeningPageSchema.parse({
          ...this.#listeningPage(session.id),
          jobs: [...this.#listeningJobs.values()]
            .filter(
              (job) =>
                job.sessionId === session.id &&
                job.liveSetId === session.liveSetId &&
                job.agentId === parsed.agentId,
            )
            .slice(-parsed.limit)
            .reverse(),
        });
      },
    );
  }

  #listeningPage(sessionId: string): DesktopListeningPage {
    return structuredClone({
      sessionId,
      revision: this.#listeningRevision,
      jobs: [...this.#listeningJobs.values()]
        .filter((job) => job.sessionId === sessionId)
        .slice(-100)
        .reverse(),
    });
  }

  #retireListeningPass(passId: string): void {
    this.#listeningJobs.delete(passId);
    this.#retiredListeningPasses.add(passId);
    if (this.#retiredListeningPasses.size > 100)
      this.#retiredListeningPasses.delete(
        this.#retiredListeningPasses.values().next().value!,
      );
  }

  #recordListening(
    action: string,
    stage: string,
    owner: { sessionId: string; agentId: string; liveSetId?: string },
    trace: DesktopListeningJob["trace"],
    durationMs: number,
    attributes: Record<string, unknown> = {},
  ): string {
    const id = randomUUID();
    const journal = this.#eventJournal;
    if (journal !== undefined) {
      createNonBlockingObservabilityRecorder({
        enqueue: (event) => journal.enqueue(event),
        enqueueConfigurationSnapshot: () => undefined,
      }).enqueue({
        version: 2,
        id,
        occurredAt: new Date().toISOString(),
        name: `desktop.listening.${action}.${stage}`,
        source: "desktop",
        category: "listening",
        stage,
        level: stage === "failed" ? "error" : "info",
        outcome:
          stage === "completed"
            ? "success"
            : stage === "failed"
              ? "failure"
              : stage === "cancelled"
                ? "cancelled"
                : "unknown",
        durationMs,
        sessionId: owner.sessionId,
        ...(owner.liveSetId === undefined
          ? {}
          : { liveSetId: owner.liveSetId }),
        ...(action === "presentation" ? { activeAgentId: owner.agentId } : {}),
        trace: { traceId: trace.traceId, spanId: id },
        correlationId: trace.correlationId,
        causationId: trace.causationId,
        attributes: sanitizeTelemetryAttributes({
          ...attributes,
          actorKind:
            action === "presentation" ? "agent-lifecycle-relay" : "application",
          subjectAgentId: owner.agentId,
        }),
      });
    }
    return id;
  }

  async #listeningOperation<T>(
    action: string,
    owner: { sessionId: string; agentId: string },
    supplied: DesktopListeningJob["trace"] | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    let trace = desktopListeningTraceSchema.parse(
      supplied ?? {
        traceId: randomUUID(),
        correlationId: randomUUID(),
        causationId: randomUUID(),
      },
    );
    const startedAt = performance.now();
    const emit = (stage: string, attributes: Record<string, unknown> = {}) => {
      trace = {
        ...trace,
        causationId: this.#recordListening(
          action,
          stage,
          owner,
          trace,
          performance.now() - startedAt,
          attributes,
        ),
      };
    };
    emit("queued");
    emit("started");
    try {
      emit("progress");
      const result = await operation();
      emit("completed");
      return result;
    } catch (error) {
      emit(
        error instanceof Error && error.name === "AbortError"
          ? "cancelled"
          : "failed",
        { error },
      );
      const safe = new Error(
        sanitizePersistedText(
          error instanceof Error ? error.message : "Listening operation failed",
        ).slice(0, 2048),
      );
      if (error instanceof Error) safe.name = error.name;
      throw safe;
    }
  }

  public async resumeSession(sessionId: string): Promise<void> {
    this.#assertAccepting();
    await this.#queueSessionAction(async () => {
      await this.#resumeSessionInTransaction(sessionId);
    });
  }

  public async closeSession(): Promise<void> {
    this.#assertAccepting();
    await this.#queueSessionAction(async () => {
      const session = this.#activeSession();
      if (session === undefined) return;
      if (this.#turn) {
        throw new Error(
          "Cannot close a session while an agent turn is running",
        );
      }
      if (this.#managedTurns.size > 0 || this.#managedTurnCleanup.size > 0) {
        throw new Error(
          "Cannot close a session while a managed agent turn is running",
        );
      }
      if (this.#managedAgentReplacements.size > 0) {
        throw new Error(
          "Cannot close a session while managed Agent conversation settings are changing",
        );
      }
      await this.#withSuspendedSignals(async () => {
        await this.options.monitors?.decisions?.recording?.stop();
        const errors = await this.#deactivateAgents(session.activeAgents);
        if (errors.length > 0) {
          throw new AggregateError(
            errors,
            `Could not close App session '${session.id}'`,
          );
        }
        if (this.#liveSetIdentity?.saved === true) {
          this.#liveSetAssociations = this.#liveSetAssociations.filter(
            ({ liveSetId }) => liveSetId !== this.#liveSetIdentity!.liveSetId,
          );
          await this.options.liveSetSessionStore?.save(
            this.#liveSetAssociations,
          );
        }
        this.#activeAppSessionId = undefined;
        this.#pinnedContext = [];
        await this.#persistSessions();
        this.#publishAutoApprovedAgentIds();
        this.#bindActiveOutputAssignments();
        if (this.options.agentCatalog !== undefined) {
          const catalog = await this.options.agentCatalog.refresh();
          this.emit({ type: "agents.catalog_changed", catalog });
        }
      });
      for (const [passId, job] of this.#listeningJobs)
        if (job.sessionId === session.id) this.#retireListeningPass(passId);
      this.#listeningRevision++;
      this.emit({ type: "listening.reset", reason: "session-closed" });
      this.emit({
        type: "sessions.changed",
        sessions: [...this.#sessions],
      });
      this.emit({
        type: "diagnostic",
        level: "info",
        message: `Closed App session ${session.id}.`,
      });
    });
  }

  async #resumeSessionInTransaction(sessionId: string): Promise<void> {
    const requested = this.#sessions.find(
      (session) => session.id === sessionId,
    );
    if (requested === undefined) {
      throw new Error("Session not found");
    }
    if (
      this.#liveSetIdentity?.saved === true &&
      requested.liveSetId !== undefined &&
      requested.liveSetId !== this.#liveSetIdentity.liveSetId
    ) {
      throw new Error(
        "Session belongs to a different Live Set; switch Live Sets before resuming it",
      );
    }
    if (this.#turn) {
      throw new Error("Cannot resume a session while an agent turn is running");
    }
    if (this.#managedTurns.size > 0 || this.#managedTurnCleanup.size > 0) {
      throw new Error(
        "Cannot resume a session while a managed agent turn is running",
      );
    }
    if (this.#managedAgentReplacements.size > 0) {
      throw new Error(
        "Cannot resume a session while managed Agent conversation settings are changing",
      );
    }
    await this.#withSuspendedSignals(async () => {
      const session = this.#sessions.find((item) => item.id === sessionId)!;
      if (this.options.agentCatalog !== undefined) {
        const scoped = this.options.agentCatalog as
          | (typeof this.options.agentCatalog & {
              refreshForSession?: (
                sessionId?: string,
              ) => Promise<DesktopAgentCatalog>;
            })
          | undefined;
        if (scoped?.refreshForSession !== undefined) {
          const catalog = await scoped.refreshForSession(session.id);
          this.emit({ type: "agents.catalog_changed", catalog });
        }
        const previous = this.#activeSession();
        if (previous?.id !== session.id) {
          const resumed = await this.#switchManagedAppSession(
            previous,
            session,
          );
          session.activeAgents = resumed;
        } else {
          session.activeAgents = await this.#resumeManagedAgents(session);
        }
      } else {
        const sdkSessionId = this.#selectedSdkSessionId(session);
        if (sdkSessionId === undefined) {
          throw new Error("Selected agent has no SDK session to resume");
        }
        await this.#application.resumeAgentSession(sdkSessionId);
      }
      this.#activeAppSessionId = sessionId;
      await this.#touchSession(sessionId);
      await this.#associateActiveSession(this.#liveSetIdentity);
      this.#publishAutoApprovedAgentIds();
    });
    const session = this.#sessions.find((item) => item.id === sessionId);
    if (session !== undefined) {
      this.#pinnedContext = [];
      this.emit({ type: "session.context_restored", session });
    }
    this.emit({
      type: "diagnostic",
      level: "info",
      message: `Resumed App session ${sessionId}.`,
    });
  }

  public async connect(): Promise<DesktopConnectionStatus> {
    this.#assertAccepting();
    const status = connectionStatusSchema.parse(
      await this.#application.connectAbleton(),
    );
    if (status.state === "connected") {
      try {
        await this.getSnapshot();
      } catch (error) {
        this.#report("Live Set snapshot could not be read", error);
      }
    }
    return status;
  }

  public async resolveLiveSetTransition(
    token: string,
    decision: LiveSetTransitionDecision,
  ): Promise<DesktopSession> {
    this.#assertAccepting(true);
    const resolution = this.#queueSessionAction(async () => {
      const transition = this.#pendingLiveSetTransition;
      if (transition === undefined || transition.token !== token) {
        throw new Error("Live Set transition is no longer pending");
      }
      if (!transition.decisions.includes(decision)) {
        throw new Error("Live Set transition decision is not valid");
      }
      this.#transitionCommitting = true;
      const previousIdentity = this.#liveSetIdentity;
      this.#pendingLiveSetTransition = undefined;
      this.#liveSetIdentity = transition.liveSet;
      try {
        let session: DesktopSession;
        if (
          decision === "make-current-canonical" ||
          decision === "keep-existing-canonical"
        ) {
          if (transition.associatedSession === undefined) {
            throw new Error("Associated Live Set session is unavailable");
          }
          const canonicalSessionId =
            decision === "make-current-canonical"
              ? this.#requireActiveSession().id
              : transition.associatedSession.id;
          session = await this.#promoteCurrentSession(
            transition.liveSet,
            canonicalSessionId,
          );
        } else if (decision === "resume-associated") {
          if (transition.associatedSession === undefined) {
            throw new Error("Associated Live Set session is unavailable");
          }
          await this.#resumeSessionInTransaction(
            transition.associatedSession.id,
          );
          session = this.#requireActiveSession();
        } else if (decision === "fork-current") {
          session = await this.#forkCurrentSession(transition.liveSet);
        } else {
          await this.#createManagedAppSession(
            "App session",
            transition.liveSet,
          );
          session = this.#requireActiveSession();
        }
        if (
          decision !== "make-current-canonical" &&
          decision !== "keep-existing-canonical"
        ) {
          await this.#associateActiveSession(transition.liveSet);
        }
        this.#bindActiveOutputAssignments();
        this.emit({ type: "live_set.transition_cleared", token });
        this.emit({ type: "session.context_restored", session });
        if (
          (decision === "make-current-canonical" ||
            decision === "keep-existing-canonical") &&
          this.#pendingFirstSaveCapture !== undefined
        ) {
          const deferred = this.#pendingFirstSaveCapture;
          this.#pendingFirstSaveCapture = undefined;
          try {
            await this.captureObservedSave({
              ...deferred,
              signal: new AbortController().signal,
              reportProgress: () => undefined,
            });
          } catch {
            // Snapshot/history failure is already surfaced and does not roll
            // back the successful ownership transition.
          }
        }
        return session;
      } catch (error) {
        this.#liveSetIdentity = previousIdentity;
        this.#pendingLiveSetTransition = transition;
        throw error;
      } finally {
        this.#transitionCommitting = false;
      }
    });
    return this.#trackLiveSetOwnershipTransition(resolution);
  }

  async #forkCurrentSession(
    identity: DesktopLiveSetIdentity,
  ): Promise<DesktopSession> {
    const source = this.#requireActiveSession();
    const created: DesktopActiveAgent[] = [];
    try {
      for (const instance of source.activeAgents) {
        const id = randomUUID();
        const forkedHistory = (
          await this.#application.getManagedAgentHistory(instance.id)
        )
          .slice(-forkedHistoryMessageLimit)
          .map(({ role, content, timestamp, eventId, messageId }) => ({
            role,
            content,
            timestamp,
            eventId,
            ...(messageId === undefined ? {} : { messageId }),
          }));
        const candidate = desktopActiveAgentSchema.parse({
          ...structuredClone(instance),
          id,
          sdkSessionId: undefined,
          lifecycle: "starting",
          boundTracks: [],
          forkedHistory,
          outputSubscriptions: instance.outputSubscriptions.map(
            (subscription) => ({
              ...subscription,
              assignmentId: createAgentInstanceAssignmentId(
                id,
                subscription.producerId,
              ),
              agentInstanceId: id,
            }),
          ),
        });
        const resolved = await this.#resolveAgentBindings(candidate);
        const sdkSessionId = await this.#application.createManagedAgent(
          this.#managedConfiguration(resolved),
        );
        created.push({ ...resolved, sdkSessionId, lifecycle: "ready" });
      }
      const selectedIndex = source.activeAgents.findIndex(
        ({ id }) => id === source.selectedAgentInstanceId,
      );
      const createdAt = this.#nextSessionCreatedAt();
      const target: DesktopSession = {
        ...structuredClone(source),
        id: randomUUID(),
        title: `${source.title} (fork)`,
        createdAt,
        updatedAt: createdAt,
        liveSetId: identity.liveSetId,
        liveSetName: identity.liveSetName,
        ...(identity.liveProjectId === undefined
          ? { liveProjectId: undefined }
          : { liveProjectId: identity.liveProjectId }),
        ...(identity.liveProjectName === undefined
          ? { liveProjectName: undefined }
          : { liveProjectName: identity.liveProjectName }),
        activeAgents: created,
        selectedAgentInstanceId:
          created[Math.max(0, selectedIndex)]?.id ?? created[0]?.id,
        outputAssignments:
          created[Math.max(0, selectedIndex)]?.outputSubscriptions ?? [],
      };
      target.activeAgents = await this.#switchManagedAppSession(
        source,
        target,
        true,
      );
      this.#sessions = normalizeLiveSetSessionTitles(
        [target, ...this.#sessions].slice(0, storedSessionLimit),
        identity.liveSetId,
        target.id,
        createdAt,
      );
      this.#activeAppSessionId = target.id;
      await this.#persistSessions();
      this.#publishAutoApprovedAgentIds();
      return this.#requireActiveSession();
    } catch (error) {
      await this.#deactivateAgents(created);
      throw error;
    }
  }

  public getStatus(): Promise<DesktopConnectionStatus> {
    return this.#application
      .getStatus()
      .then((status) => connectionStatusSchema.parse(status));
  }

  async #readLiveIdentity(): Promise<DesktopLiveSetIdentity | undefined> {
    if (this.#liveSetIdentityRead !== undefined) {
      return this.#liveSetIdentityRead;
    }
    const read = this.#readLiveIdentityNow();
    this.#liveSetIdentityRead = read;
    void read.then(
      () => {
        if (this.#liveSetIdentityRead === read) {
          this.#liveSetIdentityRead = undefined;
        }
      },
      () => {
        if (this.#liveSetIdentityRead === read) {
          this.#liveSetIdentityRead = undefined;
        }
      },
    );
    return read;
  }

  async #readLiveIdentityNow(): Promise<DesktopLiveSetIdentity | undefined> {
    const status = connectionStatusSchema.parse(
      await this.#application.getStatus(),
    );
    if (status.state !== "connected") return undefined;
    return this.#application.getLiveIdentity();
  }

  #scheduleLiveIdentityRefresh(): void {
    if (!this.#acceptingActions || this.#liveSetIdentityTimer !== undefined) {
      return;
    }
    const baseInterval =
      this.options.liveSetIdentityPollIntervalMs ??
      defaultLiveSetIdentityPollIntervalMs;
    const interval = Math.min(
      baseInterval * 2 ** Math.min(this.#liveSetIdentityPollFailures, 6),
      maximumLiveSetIdentityPollBackoffMs,
    );
    this.#liveSetIdentityTimer = setTimeout(() => {
      this.#liveSetIdentityTimer = undefined;
      const refresh = this.#refreshLiveIdentityWhenIdle();
      this.#liveSetIdentityRefresh = refresh;
      void refresh.finally(() => {
        if (this.#liveSetIdentityRefresh === refresh) {
          this.#liveSetIdentityRefresh = undefined;
        }
        this.#scheduleLiveIdentityRefresh();
      });
    }, interval);
    this.#liveSetIdentityTimer.unref?.();
  }

  async #refreshLiveIdentityWhenIdle(): Promise<void> {
    const snapshotRefresh = this.#snapshotRefresh;
    if (snapshotRefresh !== undefined) {
      try {
        await snapshotRefresh;
      } catch {
        // Snapshot failures have their own user-visible error surface.
      }
      return;
    }
    await this.#refreshLiveIdentity();
  }

  async #refreshLiveIdentity(): Promise<void> {
    try {
      const identity = await this.#readLiveIdentity();
      if (identity === undefined) return;
      await this.#observeLiveIdentityWithTracking(identity);
      this.#liveSetIdentityPollFailures = 0;
    } catch (error) {
      this.#liveSetIdentityPollFailures += 1;
      this.#logger.warn("Live Set identity refresh failed", {
        error: error instanceof Error ? error.message : String(error),
        retryDelayMs: Math.min(
          (this.options.liveSetIdentityPollIntervalMs ??
            defaultLiveSetIdentityPollIntervalMs) *
            2 ** Math.min(this.#liveSetIdentityPollFailures, 6),
          maximumLiveSetIdentityPollBackoffMs,
        ),
      });
      return;
    }
  }

  public settleObservedSave(context: LiveSetSaveActionContext): Promise<void> {
    if (!context.observation.firstSave) return Promise.resolve();
    return this.#trackLiveSetOwnershipTransition(
      this.#settleObservedFirstSave(context),
    );
  }

  async #settleObservedFirstSave(
    context: LiveSetSaveActionContext,
  ): Promise<void> {
    const identity = desktopLiveSetIdentitySchema.parse({
      liveSetId: context.observation.liveSetId,
      liveSetName: context.observation.liveSetName,
      saved: context.observation.saved,
      ...(context.observation.liveProjectId === undefined
        ? {}
        : { liveProjectId: context.observation.liveProjectId }),
      ...(context.observation.liveProjectName === undefined
        ? {}
        : { liveProjectName: context.observation.liveProjectName }),
    });
    context.reportProgress({ phase: "identity_settlement_started" });
    await this.#queueSessionAction(async () => {
      const current = this.#requireActiveSession();
      if (
        current.liveSetId === identity.liveSetId &&
        this.#liveSetIdentity?.liveSetId === identity.liveSetId
      ) {
        return;
      }
      const previous = this.#liveSetIdentity;
      if (
        previous?.saved !== false ||
        current.liveSetId !== previous.liveSetId
      ) {
        throw new Error(
          "The first-save observation does not match the active unsaved App session",
        );
      }
      const previousTransition = this.#pendingLiveSetTransition;
      const associated = this.#associatedSession(identity.liveSetId);
      if (associated !== undefined && associated.id !== current.id) {
        const transition: PendingLiveSetTransition = {
          token: randomUUID(),
          kind: "first-save-conflict",
          liveSet: identity,
          currentSessionId: current.id,
          associatedSession: {
            id: associated.id,
            title: associated.title,
            updatedAt: associated.updatedAt,
          },
          decisions: ["make-current-canonical", "keep-existing-canonical"],
        };
        this.#pendingLiveSetTransition = transition;
        this.#pendingFirstSaveCapture = {
          observation: context.observation,
          receivedAt: context.receivedAt,
          ...(context.projectRevision === undefined
            ? {}
            : { projectRevision: context.projectRevision }),
        };
        this.#approvals.denyAll();
        this.#signals.setActiveAgentInstances([]);
        if (previousTransition !== undefined) {
          this.emit({
            type: "live_set.transition_cleared",
            token: previousTransition.token,
          });
        }
        this.emit({ type: "live_set.transition_requested", transition });
        context.reportProgress({ phase: "canonical_conflict_requested" });
        return;
      }
      this.#pendingLiveSetTransition = undefined;
      try {
        await this.#promoteCurrentSession(identity, current.id);
      } catch (error) {
        this.#pendingLiveSetTransition = previousTransition;
        throw error;
      }
      if (previousTransition !== undefined) {
        this.emit({
          type: "live_set.transition_cleared",
          token: previousTransition.token,
        });
      }
      this.emit({
        type: "session.context_restored",
        session: this.#requireActiveSession(),
      });
      context.reportProgress({ phase: "identity_settled" });
    });
  }

  async #promoteCurrentSession(
    identity: DesktopLiveSetIdentity,
    canonicalSessionId: string,
  ): Promise<DesktopSession> {
    const current = this.#requireActiveSession();
    const previousSessions = this.#sessions;
    const previousAssociations = this.#liveSetAssociations;
    const wasEphemeral = this.#ephemeralSessionIds.has(current.id);
    const updatedAt = new Date().toISOString();
    const rehomed = this.#sessions.map((session) =>
      session.liveSetId === current.liveSetId &&
      session.liveProjectId === current.liveProjectId
        ? {
            ...session,
            liveSetId: identity.liveSetId,
            liveSetName: identity.liveSetName,
            ...(identity.liveProjectId === undefined
              ? { liveProjectId: undefined }
              : { liveProjectId: identity.liveProjectId }),
            ...(identity.liveProjectName === undefined
              ? { liveProjectName: undefined }
              : { liveProjectName: identity.liveProjectName }),
            updatedAt,
          }
        : session,
    );
    const normalized = normalizeLiveSetSessionTitles(
      rehomed,
      identity.liveSetId,
      canonicalSessionId,
      updatedAt,
    );
    const nextAssociations: LiveSetSessionAssociation[] = [
      {
        liveSetId: identity.liveSetId,
        liveSetName: identity.liveSetName,
        sessionId: canonicalSessionId,
        updatedAt,
      },
      ...previousAssociations.filter(
        ({ liveSetId }) => liveSetId !== identity.liveSetId,
      ),
    ];
    this.#sessions = [
      normalized.find(({ id }) => id === current.id)!,
      ...normalized.filter(({ id }) => id !== current.id),
    ];
    this.#liveSetAssociations = nextAssociations;
    this.#ephemeralSessionIds.delete(current.id);
    let sessionsPersisted = false;
    try {
      await this.options.sessionStore.save(
        this.#sessions.filter(({ id }) => !this.#ephemeralSessionIds.has(id)),
      );
      sessionsPersisted = true;
      await this.options.liveSetSessionStore?.save(nextAssociations);
    } catch (error) {
      this.#sessions = previousSessions;
      this.#liveSetAssociations = previousAssociations;
      if (wasEphemeral) this.#ephemeralSessionIds.add(current.id);
      const rollbackErrors: unknown[] = [];
      if (sessionsPersisted) {
        try {
          await this.options.sessionStore.save(
            previousSessions.filter(
              ({ id }) => !(wasEphemeral && id === current.id),
            ),
          );
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      try {
        await this.options.liveSetSessionStore?.save(previousAssociations);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          "Live Set promotion failed and rollback was incomplete",
        );
      }
      throw error;
    }
    this.#liveSetIdentity = identity;
    try {
      await this.#refreshAgentCatalogUnchecked();
    } catch (error) {
      this.#report("Agent catalog could not be refreshed after save", error);
    }
    const promoted = this.#requireActiveSession();
    this.emit({
      type: "sessions.changed",
      sessions: [...this.#sessions],
      activeSessionId: promoted.id,
    });
    return promoted;
  }

  #observeLiveIdentityWithTracking(
    identity: DesktopLiveSetIdentity,
  ): Promise<void> {
    const previous = this.#liveSetIdentity;
    const changesOwnership =
      previous === undefined
        ? this.#activeSession() !== undefined
        : previous.liveSetId !== identity.liveSetId ||
          previous.saved !== identity.saved ||
          previous.liveProjectId !== identity.liveProjectId;
    const observation = this.#observeLiveIdentity(identity);
    return changesOwnership
      ? this.#trackLiveSetOwnershipTransition(observation)
      : observation;
  }

  async #observeLiveIdentity(identity: DesktopLiveSetIdentity): Promise<void> {
    if (
      this.#pendingLiveSetTransition?.liveSet.liveSetId ===
        identity.liveSetId &&
      this.#pendingLiveSetTransition.liveSet.saved === identity.saved
    ) {
      return;
    }
    const previous = this.#liveSetIdentity;
    if (
      previous?.liveSetId === identity.liveSetId &&
      previous.saved === identity.saved &&
      previous.liveSetName === identity.liveSetName &&
      previous.liveProjectId === identity.liveProjectId &&
      previous.liveProjectName === identity.liveProjectName
    ) {
      return;
    }
    if (
      previous?.liveSetId === identity.liveSetId &&
      previous.saved === identity.saved
    ) {
      await this.#queueSessionAction(async () => {
        const current = this.#activeSession();
        if (current === undefined) return;
        const previousSessions = this.#sessions;
        const updatedAt = new Date().toISOString();
        const rehomed = this.#sessions.map((session) =>
          session.liveSetId === current.liveSetId
            ? {
                ...session,
                liveSetName: identity.liveSetName,
                ...(identity.liveProjectId === undefined
                  ? { liveProjectId: undefined }
                  : { liveProjectId: identity.liveProjectId }),
                ...(identity.liveProjectName === undefined
                  ? { liveProjectName: undefined }
                  : { liveProjectName: identity.liveProjectName }),
                ...(session.id === current.id ? { updatedAt } : {}),
              }
            : session,
        );
        const updated = rehomed.find(({ id }) => id === current.id)!;
        this.#sessions = [
          updated,
          ...rehomed.filter(({ id }) => id !== current.id),
        ];
        try {
          await this.#persistSessionsOrThrow();
        } catch (error) {
          this.#sessions = previousSessions;
          this.#report("Sessions could not be saved", error);
          throw error;
        }
        await this.#associateActiveSession(identity);
        await this.refreshAgentCatalog();
        this.#liveSetIdentity = identity;
        this.emit({ type: "session.context_restored", session: updated });
      });
      return;
    }
    if (previous === undefined && this.#activeSession() === undefined) {
      this.#liveSetIdentity = identity;
      return;
    }
    await this.#queueSessionAction(async () => {
      if (this.#transitionCommitting) return;
      if (!identity.saved && previous?.saved !== true) {
        this.#liveSetIdentity = identity;
        const current = this.#activeSession();
        if (current !== undefined) {
          const updated = {
            ...current,
            liveSetId: identity.liveSetId,
            liveSetName: identity.liveSetName,
            ...(identity.liveProjectId === undefined
              ? { liveProjectId: undefined }
              : { liveProjectId: identity.liveProjectId }),
            ...(identity.liveProjectName === undefined
              ? { liveProjectName: undefined }
              : { liveProjectName: identity.liveProjectName }),
          };
          this.#sessions = [
            updated,
            ...this.#sessions.filter(({ id }) => id !== current.id),
          ];
          this.emit({ type: "session.context_restored", session: updated });
        }
        return;
      }
      if (!identity.saved) {
        await this.#createManagedAppSession("Unsaved App session", identity);
        this.#liveSetIdentity = identity;
        return;
      }
      const associated = this.#associatedSession(identity.liveSetId);
      if (
        associated === undefined &&
        (await this.#activeSessionIsCleanEphemeral())
      ) {
        const current = this.#requireActiveSession();
        const updated = await this.#promoteCurrentSession(identity, current.id);
        this.emit({ type: "session.context_restored", session: updated });
        return;
      }
      const transition: PendingLiveSetTransition = {
        token: randomUUID(),
        kind: associated === undefined ? "unassociated" : "associated",
        liveSet: identity,
        ...(this.#activeAppSessionId === undefined
          ? {}
          : { currentSessionId: this.#activeAppSessionId }),
        ...(associated === undefined
          ? {}
          : {
              associatedSession: {
                id: associated.id,
                title: associated.title,
                updatedAt: associated.updatedAt,
              },
            }),
        decisions:
          associated === undefined
            ? ["fork-current", "start-fresh"]
            : ["resume-associated", "start-fresh"],
      };
      this.#pendingLiveSetTransition = transition;
      this.#approvals.denyAll();
      this.#signals.setActiveAgentInstances([]);
      this.emit({ type: "live_set.transition_requested", transition });
    });
  }

  async #activeSessionIsCleanEphemeral(): Promise<boolean> {
    const session = this.#activeSession();
    if (
      session === undefined ||
      !this.#ephemeralSessionIds.has(session.id) ||
      session.productionPlan.length > 0 ||
      session.scheduledMessages?.length ||
      session.activeAgents.some(
        ({ autoApprove, autoApproveMemory, modified, outputSubscriptions }) =>
          autoApprove ||
          autoApproveMemory ||
          modified ||
          outputSubscriptions.length > 0,
      )
    ) {
      return false;
    }
    for (const instance of session.activeAgents) {
      if (
        (await this.#application.getManagedAgentHistory(instance.id)).length
      ) {
        return false;
      }
    }
    return true;
  }

  public async getCapabilities(): Promise<string[]> {
    const capabilities = await this.#application.getCapabilities();
    return toDesktopCapabilities(capabilities.capabilities);
  }

  public async inspectSessionListeningSource(
    params: InspectSessionListeningSourceParams,
  ): Promise<InspectSessionListeningSourceResult> {
    this.#assertAccepting();
    return withCorrelation(
      {
        correlationId: params.queryId,
        traceId: params.queryId,
        ...(this.#activeAppSessionId === undefined
          ? {}
          : { sessionId: this.#activeAppSessionId }),
      },
      () => this.#application.inspectSessionListeningSource(params),
    );
  }

  public async inspectArrangementListeningSource(
    params: InspectArrangementListeningSourceParams,
  ): Promise<InspectArrangementListeningSourceResult> {
    this.#assertAccepting();
    const request = inspectArrangementListeningSourceParamsSchema.parse(params);
    const owner = this.#sessions.find(
      ({ id }) => id === this.#activeAppSessionId,
    );
    if (owner === undefined)
      throw new Error(
        "Arrangement source inspection requires an active App session",
      );
    const ownerLiveSetId = owner.liveSetId;
    const trace = {
      traceId: request.queryId,
      correlationId: request.queryId,
      causationId: request.queryId,
    };
    return this.#listeningOperation(
      "arrangement-source-inspection",
      { sessionId: owner.id, agentId: "desktop-context" },
      trace,
      () =>
        withCorrelation({ ...trace, sessionId: owner.id }, async () => {
          const result = inspectArrangementListeningSourceResultSchema.parse(
            await this.#application.inspectArrangementListeningSource(request),
          );
          this.#assertAccepting();
          if (
            this.#activeAppSessionId !== owner.id ||
            this.#sessions.find(({ id }) => id === owner.id)?.liveSetId !==
              ownerLiveSetId
          )
            throw new Error("Arrangement source inspection ownership changed");
          if (
            result.queryId !== request.queryId ||
            JSON.stringify(result.track) !== JSON.stringify(request.track) ||
            JSON.stringify(result.range) !== JSON.stringify(request.range)
          )
            throw new Error("Arrangement source inspection identity mismatch");
          return result;
        }),
    );
  }

  public async inspectRecording(): Promise<DesktopRecordingInspection> {
    this.#assertAccepting();
    const queryId = randomUUID();
    return withCorrelation(
      {
        correlationId: queryId,
        traceId: queryId,
        ...(this.#activeAppSessionId === undefined
          ? {}
          : { sessionId: this.#activeAppSessionId }),
      },
      () => this.#application.inspectRecording(),
    );
  }

  public async inspectSessionListeningPreflight(
    params: InspectSessionListeningSourceParams,
  ): Promise<DesktopSessionListeningPreflight> {
    this.#assertAccepting();
    return withCorrelation(
      {
        correlationId: params.queryId,
        traceId: params.queryId,
        ...(this.#activeAppSessionId === undefined
          ? {}
          : { sessionId: this.#activeAppSessionId }),
      },
      () => this.#application.inspectSessionListeningPreflight(params),
    );
  }

  /**
   * Publishes the deterministic core snapshot before optional device reads,
   * while resolving callers with the final enriched snapshot on full success.
   */
  public getSnapshot(purpose?: "wiring"): Promise<DesktopLiveSetSnapshot> {
    if (!this.#acceptingActions) {
      return Promise.reject(
        new Error("Desktop service is not accepting actions"),
      );
    }
    if (purpose === "wiring") {
      // Read current track names without replacing the enriched workspace snapshot.
      return this.#refreshSnapshot(false, "wiring");
    }
    if (this.#manualSnapshotCapture !== undefined) {
      return this.#manualSnapshotCapture;
    }
    const capture = this.#captureAndPersistSnapshot("manual");
    this.#manualSnapshotCapture = capture;
    void capture.then(
      () => {
        if (this.#manualSnapshotCapture === capture) {
          this.#manualSnapshotCapture = undefined;
        }
      },
      () => {
        if (this.#manualSnapshotCapture === capture) {
          this.#manualSnapshotCapture = undefined;
        }
      },
    );
    return capture;
  }

  public async captureObservedSave(
    context: LiveSetSaveActionContext,
  ): Promise<void> {
    try {
      if (
        this.#pendingLiveSetTransition?.kind === "first-save-conflict" &&
        this.#pendingLiveSetTransition.liveSet.liveSetId ===
          context.observation.liveSetId
      ) {
        context.reportProgress({
          phase: "deferred_for_canonical_decision",
        });
        return;
      }
      await cancellableDelay(
        this.options.saveCaptureDelayMs ?? 2_000,
        context.signal,
      );
      context.reportProgress({ phase: "capture_started" });
      const snapshot = await this.#beginSnapshotRefresh(true, "save");
      if (snapshot.liveSetId !== context.observation.liveSetId) {
        throw new Error(
          "The active Live Set changed before the observed-save snapshot completed",
        );
      }
      await this.#persistSnapshot(snapshot, "save", {
        observedAt: context.receivedAt,
        fileModifiedTimeNs: context.observation.fileModifiedTimeNs,
        fileSizeBytes: context.observation.fileSizeBytes,
      });
      context.reportProgress({ phase: "persisted" });
    } catch (error) {
      this.#report("Live Set save history could not be captured", error);
      throw error;
    }
  }

  #beginSnapshotRefresh(
    includeEnrichment: boolean,
    trigger: "startup" | "manual" | "save",
  ): Promise<DesktopLiveSetSnapshot> {
    if (!this.#acceptingActions) {
      return Promise.reject(
        new Error("Desktop service is not accepting actions"),
      );
    }
    if (this.#snapshotRefresh !== undefined) {
      this.#logger.debug("Live Set refresh coalesced", { trigger });
      if (trigger !== "startup" && this.#snapshotRefreshTrigger === "startup") {
        const activeRefresh = this.#snapshotRefresh;
        return activeRefresh.then(() => {
          if (this.#snapshotRefresh === activeRefresh) {
            this.#snapshotRefresh = undefined;
            this.#snapshotRefreshTrigger = undefined;
          }
          return this.#beginSnapshotRefresh(true, trigger);
        });
      }
      return this.#snapshotRefresh;
    }

    this.#logger.debug("Live Set refresh queued", {
      trigger,
      includeEnrichment,
    });
    const refresh = this.#refreshSnapshot(includeEnrichment, trigger);
    this.#snapshotRefresh = refresh;
    this.#snapshotRefreshTrigger = trigger;
    void refresh.then(
      () => {
        if (this.#snapshotRefresh === refresh) {
          this.#snapshotRefresh = undefined;
          this.#snapshotRefreshTrigger = undefined;
        }
      },
      (error) => {
        this.#logger.warn("Live Set refresh failed", {
          trigger,
          includeEnrichment,
          error: (error instanceof Error ? error.message : String(error)).slice(
            0,
            diagnosticMessageLimit,
          ),
        });
        if (this.#snapshotRefresh === refresh) {
          this.#snapshotRefresh = undefined;
          this.#snapshotRefreshTrigger = undefined;
        }
      },
    );
    return refresh;
  }

  async #drainSnapshotRefresh(): Promise<void> {
    const refresh = this.#manualSnapshotCapture ?? this.#snapshotRefresh;
    if (refresh === undefined) return;
    try {
      await refresh;
    } catch (error) {
      this.#report("Live Set snapshot could not be read", error);
    }
  }

  async #refreshSnapshot(
    includeEnrichment: boolean,
    trigger: "startup" | "manual" | "save" | "wiring",
  ): Promise<DesktopLiveSetSnapshot> {
    const refreshId = randomUUID();
    const startedAt = Date.now();
    this.#logger.debug("Live Set refresh started", {
      refreshId,
      trigger,
      includeEnrichment,
    });
    await this.#liveSetIdentityRefresh;
    const status = connectionStatusSchema.parse(
      await this.#application.getStatus(),
    );
    if (status.state !== "connected") {
      this.#logger.warn("Live Set refresh rejected", {
        refreshId,
        trigger,
        status,
        durationMs: Date.now() - startedAt,
      });
      throw Object.assign(
        new Error("Ableton is not connected, so no Live Set can be read"),
        { code: "not_connected" },
      );
    }
    const coreStartedAt = Date.now();
    const snapshot = await this.#application.inspectSession();
    if (trigger === "wiring") return toDesktopSnapshot(snapshot, status);
    const capabilityDocument = await this.#application.getCapabilities();
    const capabilities = toDesktopCapabilities(capabilityDocument.capabilities);
    const identity = await this.#readLiveIdentity();
    this.#liveSetIdentityPollFailures = 0;
    if (identity !== undefined) {
      await this.#observeLiveIdentityWithTracking(identity);
    }
    const baseSnapshot = toDesktopSnapshot(snapshot, status, [], {
      source: trigger,
      capabilities,
    });
    const coreSnapshot =
      identity === undefined
        ? baseSnapshot
        : {
            ...baseSnapshot,
            liveSetId: identity.liveSetId,
            liveSetName: identity.liveSetName,
            ...(identity.liveProjectId === undefined
              ? {}
              : { liveProjectId: identity.liveProjectId }),
            ...(identity.liveProjectName === undefined
              ? {}
              : { liveProjectName: identity.liveProjectName }),
          };
    this.#logger.debug("Live Set core snapshot read", {
      refreshId,
      trigger,
      trackCount: snapshot.trackCount,
      sessionClipCount: snapshot.clips?.length ?? 0,
      durationMs: Date.now() - coreStartedAt,
      totalDurationMs: Date.now() - startedAt,
    });
    this.emit({
      type: "live_set.snapshot_changed",
      snapshot: coreSnapshot,
    });
    if (!includeEnrichment) {
      this.#logger.debug("Live Set refresh completed", {
        refreshId,
        trigger,
        phase: "core",
        durationMs: Date.now() - startedAt,
      });
      return coreSnapshot;
    }

    const enrichmentStartedAt = Date.now();
    this.#logger.debug("Live Set enrichment started", {
      refreshId,
      trigger,
      durationMs: Date.now() - startedAt,
    });

    const enrichmentGeneration = this.#snapshotEnrichmentGeneration;
    const trackDevices = await this.#readTrackDevices(
      snapshot,
      enrichmentGeneration,
    );
    const unsupportedDomains: string[] = [];
    let arrangement:
      | Awaited<ReturnType<HeadlessApplication["inspectArrangement"]>>
      | undefined;
    if (capabilityDocument.capabilities["arrangement.inspect"] === true) {
      try {
        arrangement = await this.#application.inspectArrangement({
          offset: 0,
          limit: 512,
        });
      } catch (error) {
        unsupportedDomains.push("arrangement_clips");
        this.#warnOptionalEnrichment(
          "Could not inspect Arrangement clips",
          error,
        );
      }
    } else {
      unsupportedDomains.push("arrangement_clips");
    }
    let arrangementTransport:
      | Awaited<ReturnType<HeadlessApplication["inspectArrangementTransport"]>>
      | undefined;
    if (
      capabilityDocument.capabilities["transport.inspect_arrangement"] === true
    ) {
      try {
        arrangementTransport =
          await this.#application.inspectArrangementTransport({
            offset: 0,
            limit: 512,
          });
      } catch (error) {
        unsupportedDomains.push("cue_points", "arrangement_loop");
        this.#warnOptionalEnrichment(
          "Could not inspect Arrangement transport",
          error,
        );
      }
    } else {
      unsupportedDomains.push("cue_points", "arrangement_loop");
    }
    if (enrichmentGeneration !== this.#snapshotEnrichmentGeneration) {
      this.#logger.debug("Live Set enrichment interrupted", {
        refreshId,
        trigger,
        phase: "enrichment",
        enrichmentDurationMs: Date.now() - enrichmentStartedAt,
        durationMs: Date.now() - startedAt,
      });
      return coreSnapshot;
    }
    const baseEnrichedSnapshot = toDesktopSnapshot(
      snapshot,
      status,
      trackDevices,
      {
        source: trigger,
        capabilities,
        arrangementClips: arrangement?.clips ?? [],
        arrangementClipsTruncated:
          arrangement !== undefined &&
          arrangement.total > arrangement.clips.length,
        cuePoints: arrangementTransport?.cuePoints ?? [],
        cuePointsTruncated:
          arrangementTransport !== undefined &&
          arrangementTransport.totalCuePoints >
            arrangementTransport.cuePoints.length,
        ...(arrangementTransport === undefined
          ? {}
          : { arrangementLoop: arrangementTransport.loop }),
        unsupportedDomains,
      },
    );
    const enrichedSnapshot =
      identity === undefined
        ? baseEnrichedSnapshot
        : {
            ...baseEnrichedSnapshot,
            liveSetId: identity.liveSetId,
            liveSetName: identity.liveSetName,
            ...(identity.liveProjectId === undefined
              ? {}
              : { liveProjectId: identity.liveProjectId }),
            ...(identity.liveProjectName === undefined
              ? {}
              : { liveProjectName: identity.liveProjectName }),
          };
    this.#logger.debug("Live Set refresh completed", {
      refreshId,
      trigger,
      phase: "enriched",
      trackCount: snapshot.trackCount,
      enrichmentDurationMs: Date.now() - enrichmentStartedAt,
      durationMs: Date.now() - startedAt,
    });
    this.emit({
      type: "live_set.snapshot_changed",
      snapshot: enrichedSnapshot,
    });
    return enrichedSnapshot;
  }

  async #captureAndPersistSnapshot(
    trigger: "manual" | "save",
  ): Promise<DesktopLiveSetSnapshot> {
    const snapshot = await this.#beginSnapshotRefresh(true, trigger);
    await this.#persistSnapshot(snapshot, trigger);
    return snapshot;
  }

  async #persistSnapshot(
    snapshot: DesktopLiveSetSnapshot,
    trigger: "manual" | "save",
    observation: {
      observedAt?: string;
      fileModifiedTimeNs?: string;
      fileSizeBytes?: number;
    } = {},
  ): Promise<void> {
    if (this.options.snapshotHistory === undefined) return;
    const activeSession = this.#activeSession();
    await this.options.snapshotHistory.save({
      snapshot,
      capturedAt: snapshot.capturedAt ?? new Date().toISOString(),
      trigger,
      ...observation,
      ...(activeSession === undefined
        ? {}
        : { productionSessionId: activeSession.id }),
      activeAgents:
        activeSession?.activeAgents.map((agent) => ({
          activeAgentId: agent.id,
          ...(agent.sdkSessionId === undefined
            ? {}
            : { sdkSessionId: agent.sdkSessionId }),
        })) ?? [],
    });
  }

  public get activeSessionId(): string | undefined {
    return this.#activeAppSessionId;
  }

  public get activeLiveProjectId(): string | undefined {
    return this.#liveSetIdentity?.liveProjectId;
  }

  public get activeLiveSetId(): string | undefined {
    return this.#liveSetIdentity?.liveSetId;
  }

  async #readTrackDevices(
    snapshot: SessionSnapshot,
    enrichmentGeneration: number,
  ): Promise<TrackDevices[]> {
    const result: TrackDevices[] = [];
    for (const track of snapshot.tracks) {
      if (enrichmentGeneration !== this.#snapshotEnrichmentGeneration) {
        return result;
      }
      const target = {
        index: track.index,
        expectedReference: track.reference,
        expectedName: track.name,
      };
      let page: InspectDevicesResult;
      try {
        page = await this.#application.inspectDevices({
          ...target,
          offset: 0,
          limit: deviceReadLimit,
        });
      } catch (error) {
        this.#warnOptionalEnrichment(
          `Could not inspect devices on track ${track.name}`,
          error,
        );
        if (this.#isOperationTimeout(error)) return result;
        result.push({ trackReference: track.reference, devices: [] });
        continue;
      }
      if (page.total > page.devices.length) {
        this.emit({
          type: "diagnostic",
          level: "warning",
          message: `Showing ${page.devices.length} of ${page.total} devices on ${track.name}.`,
        });
      }
      const devices: TrackDevices["devices"] = [];
      for (const device of page.devices) {
        if (enrichmentGeneration !== this.#snapshotEnrichmentGeneration) {
          return result;
        }
        if (device.parameterCount === 0) {
          devices.push({ device, parameters: [] });
          continue;
        }
        let parameters: InspectDeviceParametersResult;
        try {
          parameters = await this.#application.inspectDeviceParameters({
            ...target,
            deviceIndex: device.index,
            expectedDeviceReference: device.reference,
            expectedDeviceName: device.name,
            offset: 0,
            limit: parameterReadLimit,
          });
        } catch (error) {
          this.#warnOptionalEnrichment(
            `Could not inspect parameters for device ${device.name} on track ${track.name}`,
            error,
          );
          devices.push({ device, parameters: [] });
          if (this.#isOperationTimeout(error)) {
            result.push({ trackReference: track.reference, devices });
            return result;
          }
          continue;
        }
        if (parameters.total > parameters.parameters.length) {
          this.emit({
            type: "diagnostic",
            level: "warning",
            message: `Showing ${parameters.parameters.length} of ${parameters.total} parameters on ${device.name}.`,
          });
        }
        devices.push({ device, parameters: parameters.parameters });
      }
      result.push({ trackReference: track.reference, devices });
    }
    return result;
  }

  async #interruptSnapshotEnrichment(): Promise<void> {
    const refresh = this.#snapshotRefresh;
    if (refresh === undefined) return;
    this.#snapshotEnrichmentGeneration += 1;
    await refresh.catch(() => undefined);
  }

  #isOperationTimeout(error: unknown): boolean {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "operation_timeout"
    );
  }

  #warnOptionalEnrichment(message: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.emit({
      type: "diagnostic",
      level: "warning",
      message: `${message}: ${detail}`.slice(0, diagnosticMessageLimit),
    });
  }

  public async getDiagnostics(): Promise<DiagnosticCheck[]> {
    const status = await this.#application.getStatus();
    const signalStatus = this.#signals.getStatus();
    const sessionId = this.#application.agentSessionId;
    const compatibility =
      status.state === "connected"
        ? checkProductCompatibility({
            liveVersion: status.liveVersion,
            protocolVersion: PRODUCT_VERSIONS.protocol,
            remoteScriptVersion: status.remoteScriptVersion,
          })
        : undefined;
    const compatibilityDetail =
      status.state !== "connected"
        ? "Connect to Ableton Live to verify the Live and Remote Script versions"
        : compatibility?.compatible === true
          ? `Live ${status.liveVersion} and Remote Script ${status.remoteScriptVersion} are supported`
          : compatibility?.message;
    let journalHealth: JournalHealth | undefined;
    let journalHealthFailure: string | undefined;
    try {
      journalHealth = await this.#eventJournal?.getHealth();
    } catch (error) {
      journalHealthFailure =
        error instanceof Error ? error.message : String(error);
    }
    const journalFailure =
      journalHealthFailure ?? this.#eventJournalTransitionFailure;
    return [
      {
        label: "Desktop security",
        status: "pass",
        detail: "Sandboxed renderer, context isolation, and typed IPC only",
      },
      {
        label: "Shared composition",
        status: "pass",
        detail: `Electron main runs the shared headless application (${this.#lifecycle})`,
      },
      {
        label: "Ableton bridge",
        status: this.#connectionCheckStatus(status),
        detail: this.#connectionDetail(status),
      },
      {
        label: "Product compatibility",
        status:
          compatibility === undefined
            ? "warn"
            : compatibility.compatible
              ? "pass"
              : "fail",
        detail:
          compatibilityDetail ??
          "Compatibility could not be determined from the connection",
      },
      {
        label: "Agent session",
        status: sessionId === undefined ? "warn" : "pass",
        detail:
          sessionId === undefined
            ? "No Copilot session is open; sending a message will fail until the agent starts"
            : `Copilot session ${sessionId}`,
      },
      {
        label: "Operation recovery",
        status: "warn",
        detail:
          "Retry and undo are not implemented by the shared runtime; both are reported as unsupported",
      },
      {
        label: "Signal ingress",
        status:
          signalStatus.state === "listening"
            ? "pass"
            : signalStatus.state === "error"
              ? "fail"
              : "warn",
        detail:
          signalStatus.state === "listening"
            ? `Listening on ${signalStatus.host}:${signalStatus.port}`
            : signalStatus.state === "disabled" ||
                signalStatus.state === "error"
              ? signalStatus.detail
              : "Signal ingress is stopped",
      },
      {
        label: "Event journal",
        status:
          journalFailure !== undefined && journalHealth === undefined
            ? "fail"
            : journalFailure !== undefined
              ? "warn"
              : journalHealth === undefined
                ? "warn"
                : journalHealth.status === "healthy"
                  ? "pass"
                  : journalHealth.status === "degraded"
                    ? "warn"
                    : "fail",
        detail:
          journalFailure !== undefined
            ? `Detailed event history is degraded: ${journalFailure}`
            : journalHealth === undefined
              ? "Detailed event history is unavailable in this host"
              : `${journalHealth.persistedEvents} events, ${journalHealth.persistedConfigurationSnapshots} agent snapshots, ${journalHealth.databaseBytes} bytes, ${journalHealth.pendingWrites} pending, ${journalHealth.rejectedWrites} rejected (${journalHealth.status})`,
      },
      ...(this.options.startupNotices ?? []),
    ];
  }

  #connectionCheckStatus(status: ConnectionStatus): "pass" | "warn" | "fail" {
    if (status.state === "connected") return "pass";
    return status.state === "error" ? "fail" : "warn";
  }

  #connectionDetail(status: ConnectionStatus): string {
    if (status.state === "connected") {
      return `Live ${status.liveVersion} · Remote Script ${status.remoteScriptVersion}`;
    }
    return status.state === "error"
      ? `${status.code}: ${status.message}`
      : status.state;
  }

  public async resolveApproval(
    id: string,
    decision: ApprovalDecision,
  ): Promise<boolean> {
    const resolved = this.#approvals.resolve(id, decision);
    this.emit({
      type: "diagnostic",
      level: resolved ? "info" : "warning",
      message: resolved
        ? `Approval ${id} ${decision === "approve" ? "approved" : "denied"}.`
        : `Approval ${id} is no longer pending.`,
    });
    return resolved;
  }

  public async getPreferences(): Promise<DesktopPreferences> {
    return this.#preferences;
  }

  public async setPreferences(
    value: DesktopPreferences,
  ): Promise<DesktopPreferences> {
    this.#assertAccepting();
    const preferences = preferencesSchema.parse(value);
    const update = this.#preferenceSaveTail.then(async () => {
      const previous = this.#preferences;
      const retentionChanged =
        previous.eventHistoryRetentionDays !==
          preferences.eventHistoryRetentionDays ||
        previous.eventHistoryMaxBytes !== preferences.eventHistoryMaxBytes;
      await this.options.preferencesStore.save(preferences);
      let transitionFailure: Error | undefined;
      if (
        retentionChanged &&
        this.options.reconfigureEventJournal !== undefined
      ) {
        const requestedRetention = {
          maxAgeDays: preferences.eventHistoryRetentionDays,
          maxBytes: preferences.eventHistoryMaxBytes,
        };
        try {
          await this.options.reconfigureEventJournal(requestedRetention);
          this.#eventJournalTransitionFailure = undefined;
        } catch (error) {
          transitionFailure =
            error instanceof Error ? error : new Error(String(error));
          this.#eventJournalTransitionFailure =
            error instanceof Error ? error.message : String(error);
          this.#report(
            "Event history retention could not be fully applied",
            error,
          );
          let activeRetention: RetentionPolicy | undefined;
          try {
            activeRetention = (await this.#eventJournal?.getHealth())
              ?.retention;
          } catch {
            // The stable host is terminally degraded; persist that history is off.
          }
          const requestedPolicyIsActive =
            activeRetention?.maxAgeDays === requestedRetention.maxAgeDays &&
            activeRetention.maxBytes === requestedRetention.maxBytes;
          if (!requestedPolicyIsActive) {
            const recoverablePreferences =
              activeRetention === undefined
                ? { ...previous, eventHistoryEnabled: false }
                : {
                    ...previous,
                    eventHistoryRetentionDays: activeRetention.maxAgeDays,
                    eventHistoryMaxBytes: activeRetention.maxBytes,
                  };
            try {
              await this.options.preferencesStore.save(recoverablePreferences);
            } catch (persistenceError) {
              this.#preferences = recoverablePreferences;
              this.options.onEventHistoryEnabledChange?.(
                recoverablePreferences.eventHistoryEnabled,
              );
              throw new AggregateError(
                [error, persistenceError],
                "Event history policy failed and recoverable preferences could not be persisted",
              );
            }
            this.#preferences = recoverablePreferences;
            if (
              previous.eventHistoryEnabled !==
              recoverablePreferences.eventHistoryEnabled
            ) {
              this.options.onEventHistoryEnabledChange?.(
                recoverablePreferences.eventHistoryEnabled,
              );
              this.emit({
                type: "preferences.changed",
                preferences: recoverablePreferences,
              });
            }
            throw error;
          }
        }
      }
      this.#preferences = preferences;
      if (
        previous.listening.mode !== preferences.listening.mode ||
        previous.listening.maxClockDisagreementSamples !==
          preferences.listening.maxClockDisagreementSamples
      ) {
        this.options.onListeningTimingPolicyChange?.(
          Object.freeze({ ...preferences.listening }),
        );
      }
      this.emit({
        type: "preferences.changed",
        preferences: this.#preferences,
      });
      if (previous.loggingLevel !== preferences.loggingLevel) {
        this.options.onLoggingLevelChange?.(preferences.loggingLevel);
      }
      if (previous.approvalPolicy !== preferences.approvalPolicy) {
        this.options.onApprovalPolicyChange?.(preferences.approvalPolicy);
      }
      if (
        previous.agentTurnTimeoutMinutes !== preferences.agentTurnTimeoutMinutes
      ) {
        this.options.onAgentTurnTimeoutChange?.(
          preferences.agentTurnTimeoutMinutes,
        );
        const activeSession = this.#activeSession();
        if (activeSession !== undefined) {
          for (const instance of activeSession.activeAgents) {
            await this.#recordAgentConfiguration(activeSession, instance);
          }
        }
      }
      if (
        previous.agentReasoningVisibility !==
        preferences.agentReasoningVisibility
      ) {
        this.options.onAgentReasoningVisibilityChange?.(
          preferences.agentReasoningVisibility,
        );
        const activeSession = this.#activeSession();
        if (activeSession !== undefined) {
          for (const instance of activeSession.activeAgents) {
            await this.#recordAgentConfiguration(activeSession, instance);
          }
        }
      }
      if (previous.eventHistoryEnabled !== preferences.eventHistoryEnabled) {
        this.options.onEventHistoryEnabledChange?.(
          preferences.eventHistoryEnabled,
        );
      }
      const restartRequired = (
        ["abletonPort", "signalPort", "remoteScriptLocation"] as const
      ).filter((key) => previous[key] !== preferences[key]);
      if (restartRequired.length > 0) {
        this.emit({
          type: "diagnostic",
          level: "warning",
          message: `Saved. ${restartRequired.join(", ")} applies the next time the app starts, because the bridge and agent are composed at startup.`,
        });
      }
      if (transitionFailure !== undefined) throw transitionFailure;
    });
    this.#preferenceSaveTail = update.catch(() => undefined);
    await update;
    return preferences;
  }

  public async searchEventHistory(
    query: RootTraceQuery = {},
  ): Promise<RootTracePage> {
    return this.#requireEventJournal().readRootTraces(query);
  }

  public async readAgentHistory(
    query: AgentHistoryQuery = {},
  ): Promise<AgentHistoryPage> {
    return this.#requireEventJournal().readAgentHistory(query);
  }

  public async getEventTrace(
    traceId: string,
    options: { cursor?: string; limit?: number; order?: "asc" | "desc" } = {},
  ): Promise<EventTracePage> {
    const page = await this.#requireEventJournal().readTrace(traceId, options);
    if (page.trace === undefined) {
      throw new Error("Event journal trace response is missing trace metadata");
    }
    return { ...page, trace: page.trace };
  }

  public async getAgentConfigurationSnapshots(
    query: ConfigurationSnapshotQuery = {},
  ): Promise<ConfigurationSnapshotPage> {
    return this.#requireEventJournal().readConfigurationSnapshots(query);
  }

  public async getEventJournalHealth(): Promise<JournalHealth> {
    return this.#requireEventJournal().getHealth();
  }

  public async getEventRetention(): Promise<RetentionPolicy> {
    return (await this.#requireEventJournal().getHealth()).retention;
  }

  public async setEventRetention(
    policy: RetentionPolicy,
  ): Promise<RetentionPolicy> {
    const parsed = preferencesSchema.parse({
      ...this.#preferences,
      eventHistoryRetentionDays: policy.maxAgeDays,
      eventHistoryMaxBytes: policy.maxBytes,
    });
    await this.setPreferences(parsed);
    return this.getEventRetention();
  }

  public pruneEventHistory(): Promise<RetentionResult> {
    return this.#requireEventJournal().runRetention();
  }

  public deleteEventTrace(traceId: string): Promise<number> {
    return this.#requireEventJournal().deleteTrace(traceId);
  }

  public clearEventHistory(): Promise<{
    deletedEvents: number;
    deletedConfigurationSnapshots: number;
  }> {
    return this.#requireEventJournal().clear();
  }

  #requireEventJournal(): DesktopEventJournal {
    if (this.#eventJournal === undefined) {
      throw new Error("Detailed event history is unavailable");
    }
    return this.#eventJournal;
  }

  async #recordAgentConfiguration(
    session: DesktopSession,
    instance: DesktopActiveAgent,
  ): Promise<void> {
    if (
      !this.#preferences.eventHistoryEnabled ||
      this.#eventJournal === undefined
    ) {
      return;
    }
    try {
      await this.#eventJournal.enqueueConfigurationSnapshot({
        version: 2,
        id: randomUUID(),
        capturedAt: new Date().toISOString(),
        component: "active-agent",
        configurationVersion: instance.definitionFingerprint,
        sessionId: session.id,
        activeAgentId: instance.id,
        ...(session.liveSetId === undefined
          ? {}
          : { liveSetId: session.liveSetId }),
        ...(session.liveProjectId === undefined
          ? {}
          : { liveProjectId: session.liveProjectId }),
        values: {
          label: instance.label,
          definition: instance.definitionName,
          model: (instance.chatModel ?? instance).model,
          reasoning_effort: (instance.chatModel ?? instance).reasoningEffort,
          active_work_timeout_ms:
            this.#preferences.agentTurnTimeoutMinutes * 60_000,
          reasoning_summary: this.#preferences.agentReasoningVisibility,
          description: instance.config.description,
          instructions: instance.config.systemPrompt,
          tools: instance.config.tools,
          resolved_tools: instance.config.resolvedTools,
          resolved_operations: instance.config.resolvedOperations ?? [],
          edit_scope: instance.config.editScope,
          skills: instance.config.skills,
        },
      });
    } catch (error) {
      this.#report("Agent configuration snapshot could not be recorded", error);
    }
  }

  public async setContext(context: ContextChip[]): Promise<void> {
    this.#assertAccepting();
    await this.#queueSessionAction(async () => {
      this.#pinnedContext = [...context];
      this.emit({
        type: "diagnostic",
        level: "info",
        message: `Context updated with ${this.#pinnedContext.length} selection(s); it is included with every message until you change it.`,
      });
    });
  }

  public async updatePlan(sections: PlanSection[]): Promise<void> {
    this.#assertAccepting();
    await this.#queueSessionAction(async () => {
      await this.#updateActiveSessionInTransaction({
        productionPlan: sections,
      });
      this.emit({
        type: "diagnostic",
        level: "info",
        message: `Production plan saved with ${sections.length} section(s). It is restored with this session but is not automatically applied to Live.`,
      });
    });
  }

  public async retryOperation(id: string): Promise<boolean> {
    this.emit({
      type: "diagnostic",
      level: "warning",
      message: `Retry is not supported: the shared runtime cannot replay operation ${id}. Send the request again instead.`,
    });
    return false;
  }

  public async undoOperation(id: string): Promise<boolean> {
    this.emit({
      type: "diagnostic",
      level: "warning",
      message: `Undo is not supported: operation ${id} cannot be reverted by the application. Use Live's undo history.`,
    });
    return false;
  }

  public subscribe(listener: (event: DesktopAppEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) this.#approvals.denyAll();
    };
  }

  public async getLifecycleState(): Promise<DesktopLifecycleState> {
    return this.#lifecycle;
  }

  #onSharedEvent(event: AppEvent): void {
    this.#logger.debug("Application event received", { event });
    if (event.type === "ableton.project_mutated") return;
    if (event.type === "ableton.connection_changed") {
      this.#observeConnectedIdentity(event.status);
    }
    if (event.type === "agent.sdk_session_rotated") {
      void this.#persistRuntimeSessionRotation(event);
      return;
    }
    if (
      event.type === "agent.mode_changed" &&
      event.agentInstanceId !== undefined
    ) {
      void this.#persistRuntimeAgentMode(event.agentInstanceId, event.mode);
    }
    if (event.type === "lifecycle.changed") {
      if (
        !this.#acceptingActions &&
        (event.state === "ready" || event.state === "degraded")
      ) {
        this.#pendingActionableLifecycle = event.state;
        return;
      }

      this.#pendingActionableLifecycle = undefined;
      this.#lifecycle = event.state;
    }
    if (
      event.type === "agent.working_update" &&
      event.update.kind === "started" &&
      event.agentInstanceId !== undefined
    ) {
      const turn = this.#managedTurns.get(event.agentInstanceId);
      if (
        turn !== undefined &&
        turn.sdkTurnId === undefined &&
        turn.sdkSessionId !== undefined &&
        turn.sdkSessionId === event.sdkSessionId
      ) {
        turn.sdkTurnId = event.update.activityId;
      }
    }
    const normalized = normalizeSharedEvent(event, () =>
      this.#messageIdForSharedEvent(event),
    );
    this.#recordApplicationEvent(event, normalized);
    this.emit(normalized);
    if (event.type === "agent.live_event_trigger_changed") {
      void this.#persistLiveEventTrigger(event.trigger);
    }
  }

  #observeConnectedIdentity(status: ConnectionStatus): void {
    if (
      status.state !== "connected" ||
      status.liveSetId !== this.#activeSession()?.liveSetId
    ) {
      this.options.monitors?.decisions?.disconnect();
      this.#resetPlayback();
    }
    if (status.state !== "connected") return;
    const identity: DesktopLiveSetIdentity = {
      liveSetId: status.liveSetId,
      liveSetName: status.liveSetName,
      saved: status.saved,
      ...(status.liveProjectId === undefined
        ? {}
        : { liveProjectId: status.liveProjectId }),
      ...(status.liveProjectName === undefined
        ? {}
        : { liveProjectName: status.liveProjectName }),
    };
    const previousRefresh = this.#liveSetIdentityRefresh;
    const refresh = (previousRefresh ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.#observeLiveIdentityWithTracking(identity));
    this.#liveSetIdentityRefresh = refresh;
    void refresh.then(
      () => {
        if (this.#liveSetIdentityRefresh === refresh) {
          this.#liveSetIdentityRefresh = undefined;
        }
      },
      (error) => {
        if (this.#liveSetIdentityRefresh === refresh) {
          this.#liveSetIdentityRefresh = undefined;
        }
        this.#report("Live Set identity transition failed", error);
      },
    );
  }

  async #persistRuntimeAgentMode(
    instanceId: string,
    mode: DesktopAgentMode,
  ): Promise<void> {
    await this.#queueAgentAction(instanceId, async () => {
      const session = this.#activeSession();
      const instance = session?.activeAgents.find(
        ({ id }) => id === instanceId,
      );
      if (
        session === undefined ||
        instance === undefined ||
        instance.mode === mode
      ) {
        return;
      }
      await this.#replaceActiveProductionSession({
        ...session,
        activeAgents: session.activeAgents.map((candidate) =>
          candidate.id === instanceId ? { ...candidate, mode } : candidate,
        ),
      });
    });
  }

  async #persistRuntimeSessionRotation(
    event: Extract<AppEvent, { type: "agent.sdk_session_rotated" }>,
  ): Promise<void> {
    await this.#queueAgentAction(event.agentInstanceId, async () => {
      const session = this.#activeSession();
      const instance = session?.activeAgents.find(
        ({ id }) => id === event.agentInstanceId,
      );
      if (session === undefined || instance === undefined) return;
      if (instance.sdkSessionId === event.newSdkSessionId) return;
      if (instance.sdkSessionId !== event.oldSdkSessionId) {
        this.#logger.warn("Ignored stale SDK session rotation", { event });
        return;
      }
      const rotated = { ...instance, sdkSessionId: event.newSdkSessionId };
      try {
        await this.#replaceActiveProductionSessionStrict({
          ...session,
          activeAgents: session.activeAgents.map((candidate) =>
            candidate.id === rotated.id ? rotated : candidate,
          ),
        });
      } catch (error) {
        this.#report("Rotated SDK session could not be persisted", error);
        return;
      }
      this.emit({
        type: "diagnostic",
        level: "warning",
        message: `Agent '${rotated.label}' recovered after its Copilot session disappeared.`,
      });
      this.emit({
        type: "agent.instance_changed",
        instance: rotated,
        change: "session-rotated",
      });
    });
  }

  async #persistLiveEventTrigger(trigger: LiveEventTrigger): Promise<void> {
    await this.#queueAgentAction(trigger.agentInstanceId, async () => {
      const session = this.#activeSession();
      const instance = session?.activeAgents.find(
        ({ id }) => id === trigger.agentInstanceId,
      );
      if (session === undefined || instance === undefined) return;
      const triggerHistory = this.#upsertTrigger(
        instance.triggerHistory ?? [],
        trigger,
      );
      try {
        await this.#replaceActiveProductionSessionStrict({
          ...session,
          activeAgents: session.activeAgents.map((candidate) =>
            candidate.id === instance.id
              ? { ...candidate, triggerHistory }
              : candidate,
          ),
        });
      } catch (error) {
        this.#report(
          "Listening Event trigger history could not be saved",
          error,
        );
      }
    });
  }

  #upsertTrigger(
    history: readonly LiveEventTrigger[],
    trigger: LiveEventTrigger,
  ): LiveEventTrigger[] {
    const existing = history.find(
      ({ deliveryId }) => deliveryId === trigger.deliveryId,
    );
    if (
      existing !== undefined &&
      existing.status !== "queued" &&
      trigger.status === "queued"
    ) {
      return [...history];
    }
    const updated =
      existing === undefined
        ? [...history, trigger]
        : history.map((candidate) =>
            candidate.deliveryId === trigger.deliveryId ? trigger : candidate,
          );
    return updated
      .sort(
        (left, right) =>
          Date.parse(left.observedAt) - Date.parse(right.observedAt),
      )
      .slice(-MAX_AGENT_TRIGGER_HISTORY);
  }

  #messageIdForSharedEvent(event: AppEvent): string {
    if (
      event.type !== "agent.message_delta" &&
      event.type !== "agent.message_complete" &&
      event.type !== "agent.working_update"
    ) {
      return randomUUID();
    }
    const managedMessageId =
      event.agentInstanceId === undefined
        ? undefined
        : this.#managedTurns.get(event.agentInstanceId)?.assistantMessageId;
    if (managedMessageId !== undefined) return managedMessageId;
    if (this.#turn !== undefined) return this.#turn.assistantMessageId;
    const key = this.#automaticStreamKey(event);
    if (
      event.type === "agent.working_update" &&
      event.update.kind === "started"
    ) {
      const messageId = randomUUID();
      this.#automaticStreamMessageIds.set(key, messageId);
      return messageId;
    }
    const existing = this.#automaticStreamMessageIds.get(key);
    if (existing !== undefined) return existing;
    const messageId = randomUUID();
    this.#automaticStreamMessageIds.set(key, messageId);
    return messageId;
  }

  #automaticStreamKey(event: {
    agentInstanceId?: string | undefined;
    sdkSessionId?: string | undefined;
  }): string {
    return JSON.stringify([
      event.agentInstanceId ?? null,
      event.sdkSessionId ?? null,
    ]);
  }

  #recordApplicationEvent(event: AppEvent, normalized: DesktopAppEvent): void {
    if (
      !this.#preferences.eventHistoryEnabled ||
      this.#eventJournal === undefined ||
      (event.type !== "agent.message_delta" &&
        event.type !== "agent.message_complete" &&
        event.type !== "agent.working_update" &&
        event.type !== "operation.started" &&
        event.type !== "operation.completed" &&
        event.type !== "operation.failed")
    ) {
      return;
    }
    const correlationId =
      "operationId" in event
        ? event.operationId
        : "messageId" in normalized
          ? normalized.messageId
          : randomUUID();
    const toolName = "toolName" in event ? event.toolName : undefined;
    const operationMetadata =
      normalized.type === "operation.changed"
        ? {
            ...(normalized.operation.operationDescriptorId === undefined
              ? {}
              : {
                  operation_descriptor_id:
                    normalized.operation.operationDescriptorId,
                }),
            ...(normalized.operation.action === undefined
              ? {}
              : { action: normalized.operation.action }),
          }
        : {};
    const attributes =
      event.type === "agent.message_delta" ||
      event.type === "agent.message_complete"
        ? { content: event.content.slice(0, 2_048) }
        : event.type === "agent.working_update"
          ? {
              activity_id: event.update.activityId,
              kind: event.update.kind,
              occurred_at: event.update.occurredAt,
              ...("content" in event.update
                ? { content: event.update.content.slice(0, 2_048) }
                : {}),
              ...("outcome" in event.update
                ? {
                    outcome: event.update.outcome,
                    detail: event.update.detail?.slice(0, 2_048),
                  }
                : {}),
              ...("totalResponseSizeBytes" in event.update
                ? {
                    total_response_size_bytes:
                      event.update.totalResponseSizeBytes,
                  }
                : {}),
            }
          : event.type === "operation.started"
            ? {
                operation_id: event.operationId,
                label: event.label.slice(0, 2_048),
                status: "running",
                ...(normalized.type !== "operation.changed" ||
                normalized.operation.request === undefined
                  ? {}
                  : { request: normalized.operation.request }),
                ...operationMetadata,
              }
            : event.type === "operation.completed"
              ? {
                  operation_id: event.operationId,
                  summary: event.summary.slice(0, 2_048),
                  status: "completed",
                  ...(normalized.type !== "operation.changed" ||
                  normalized.operation.request === undefined
                    ? {}
                    : { request: normalized.operation.request }),
                  ...(normalized.type !== "operation.changed" ||
                  normalized.operation.outcome === undefined
                    ? {}
                    : { outcome: normalized.operation.outcome }),
                  ...(event.durationMs === undefined
                    ? {}
                    : { duration_ms: event.durationMs }),
                  ...operationMetadata,
                }
              : {
                  operation_id: event.operationId,
                  error_code: event.code.slice(0, 2_048),
                  error_message: event.message.slice(0, 2_048),
                  error_retryable: event.retryable ?? false,
                  ...(normalized.type !== "operation.changed" ||
                  normalized.operation.request === undefined
                    ? {}
                    : { request: normalized.operation.request }),
                  ...(normalized.type !== "operation.changed" ||
                  normalized.operation.failure === undefined
                    ? {}
                    : { failure: normalized.operation.failure }),
                  ...(event.durationMs === undefined
                    ? {}
                    : { duration_ms: event.durationMs }),
                  ...(event.details === undefined
                    ? {}
                    : { error_details: event.details }),
                  status: "failed",
                  ...operationMetadata,
                };
    const activeSession = this.#activeSession();
    void this.#eventJournal
      .enqueue({
        version: 2,
        id: randomUUID(),
        occurredAt: new Date().toISOString(),
        name: event.type,
        category: event.type.startsWith("agent.") ? "agent" : "tool",
        source: "desktop",
        level: event.type === "operation.failed" ? "error" : "info",
        ...(event.type === "operation.completed"
          ? { outcome: "success" as const }
          : event.type === "operation.failed"
            ? { outcome: "failure" as const }
            : {}),
        correlationId,
        ...(this.#activeAppSessionId === undefined
          ? {}
          : { sessionId: this.#activeAppSessionId }),
        ...(activeSession === undefined
          ? {}
          : { liveSetId: activeSession.liveSetId }),
        ...(activeSession?.liveProjectId === undefined
          ? {}
          : { liveProjectId: activeSession.liveProjectId }),
        ...(event.agentInstanceId === undefined
          ? {}
          : { activeAgentId: event.agentInstanceId }),
        ...(toolName === undefined ? {} : { toolName }),
        trace: {
          traceId: stableTelemetryId(correlationId),
          spanId: randomUUID(),
        },
        attributes,
      })
      .catch((error: unknown) =>
        this.#report("Application event could not be journaled", error),
      );
  }

  #publishPendingActionableLifecycle(): void {
    const state = this.#pendingActionableLifecycle;
    if (state === undefined) return;
    this.#pendingActionableLifecycle = undefined;
    this.#lifecycle = state;
    this.emit({ type: "lifecycle.changed", state });
  }

  async #loadPreferences(): Promise<DesktopPreferences> {
    try {
      return await this.options.preferencesStore.load();
    } catch (error) {
      this.#report("Preferences could not be loaded, using defaults", error);
      return preferencesSchema.parse({});
    }
  }

  async #loadSessions(): Promise<DesktopSession[]> {
    try {
      return await this.options.sessionStore.load();
    } catch (error) {
      this.#report("Sessions could not be loaded", error);
      return [];
    }
  }

  async #loadLiveSetAssociations(): Promise<LiveSetSessionAssociation[]> {
    if (this.options.liveSetSessionStore === undefined) {
      return [];
    }
    try {
      return await this.options.liveSetSessionStore.load(this.#sessions);
    } catch (error) {
      this.#report("Live Set session associations could not be loaded", error);
      return [];
    }
  }

  async #restoreOrRegisterSession(
    identity: DesktopLiveSetIdentity | undefined,
  ): Promise<void> {
    this.#liveSetIdentity = identity;
    const associatedSession =
      identity?.saved === true
        ? this.#associatedSession(identity.liveSetId)
        : undefined;
    const startupSession = associatedSession;
    if (this.options.agentCatalog !== undefined) {
      if (startupSession !== undefined) {
        const scoped = this.options.agentCatalog as
          | (typeof this.options.agentCatalog & {
              refreshForSession?: (
                sessionId?: string,
              ) => Promise<DesktopAgentCatalog>;
            })
          | undefined;
        if (scoped?.refreshForSession !== undefined) {
          const catalog = await scoped.refreshForSession(startupSession.id);
          this.emit({ type: "agents.catalog_changed", catalog });
        }
        const pendingLegacySdkSessionId =
          this.#selectedSdkSessionId(startupSession);
        if (
          startupSession.activeAgents.length === 0 &&
          pendingLegacySdkSessionId !== undefined
        ) {
          await this.#application.resumeAgentSession(pendingLegacySdkSessionId);
          this.#activeAppSessionId = startupSession.id;
          this.#publishAutoApprovedAgentIds();
          this.emit({
            type: "session.context_restored",
            session: startupSession,
          });
          return;
        }
        try {
          startupSession.activeAgents = await this.#resumeManagedAgents(
            startupSession,
            true,
          );
          this.#activeAppSessionId = startupSession.id;
          this.#publishAutoApprovedAgentIds();
          const restored = this.#sessions.find(
            ({ id }) => id === startupSession.id,
          );
          if (restored !== undefined) {
            this.emit({ type: "session.context_restored", session: restored });
          }
          return;
        } catch (error) {
          this.emit({
            type: "diagnostic",
            level: "error",
            message: `Live Set session ${startupSession.id} could not be resumed (${
              error instanceof Error ? error.message : String(error)
            }); restoration stopped without replacing the App session.`,
          });
          return;
        }
      }
      await this.#createManagedAppSession("App session", identity);
      return;
    }
    const initialSdkSessionId = this.#application.agentSessionId;
    if (initialSdkSessionId === undefined) return;
    if (startupSession !== undefined) {
      const sdkSessionId = this.#selectedSdkSessionId(startupSession);
      try {
        if (sdkSessionId === undefined) {
          throw new Error("selected agent has no SDK session");
        }
        await this.#application.resumeAgentSession(sdkSessionId);
        this.#activeAppSessionId = startupSession.id;
        await this.#touchSession(startupSession.id);
        this.#publishAutoApprovedAgentIds();
        const restored = this.#sessions.find(
          (session) => session.id === startupSession.id,
        );
        if (restored !== undefined) {
          this.emit({ type: "session.context_restored", session: restored });
        }
        return;
      } catch (error) {
        this.emit({
          type: "diagnostic",
          level: "warning",
          message: `Live Set session ${startupSession.id} could not be resumed (${
            error instanceof Error ? error.message : String(error)
          }); a new session was started.`,
        });
      }
    }
    const currentSdkSessionId =
      this.#application.agentSessionId ?? initialSdkSessionId;
    await this.#rememberSession(currentSdkSessionId, "App session", identity);
  }

  async #rememberSession(
    sdkSessionId: string,
    title: string,
    identity = this.#liveSetIdentity,
  ): Promise<string> {
    const defaultDefinition =
      this.options.agentCatalog?.current.definitions.find(
        (definition) => definition.name === "default",
      );
    const activeAgent =
      defaultDefinition === undefined
        ? undefined
        : this.#activeAgentFromDefinition(defaultDefinition, sdkSessionId);
    const productionSessionId = randomUUID();
    const liveSetId = identity?.liveSetId ?? `orphan:${productionSessionId}`;
    const createdAt = this.#nextSessionCreatedAt();
    this.#sdkSessionIds.set(productionSessionId, sdkSessionId);
    const session: DesktopSession = {
      version: 4,
      id: productionSessionId,
      title,
      createdAt,
      updatedAt: createdAt,
      liveSetName: identity?.liveSetName ?? "No connected Live Set",
      liveSetId,
      ...(identity?.liveProjectId === undefined
        ? {}
        : { liveProjectId: identity.liveProjectId }),
      ...(identity?.liveProjectName === undefined
        ? {}
        : { liveProjectName: identity.liveProjectName }),
      productionPlan: [],
      outputAssignments: [],
      liveEvents: [],
      armedMonitors: [],
      ...(activeAgent === undefined
        ? { activeAgents: [] }
        : {
            activeAgents: [activeAgent],
            selectedAgentInstanceId: activeAgent.id,
          }),
    };
    this.#sessions = [session, ...this.#sessions].slice(0, storedSessionLimit);
    this.#activeAppSessionId = productionSessionId;
    if (identity?.saved !== true) {
      this.#ephemeralSessionIds.add(productionSessionId);
    } else {
      this.#sessions = normalizeLiveSetSessionTitles(
        this.#sessions,
        identity.liveSetId,
        productionSessionId,
        createdAt,
      );
    }
    await this.#persistSessions();
    await this.#associateActiveSession(identity);
    this.#publishAutoApprovedAgentIds();
    return productionSessionId;
  }

  async #createManagedAppSession(
    title: string,
    identity = this.#liveSetIdentity,
  ): Promise<string> {
    const productionSessionId = randomUUID();
    const liveSetId = identity?.liveSetId ?? `orphan:${productionSessionId}`;
    const createdAt = this.#nextSessionCreatedAt();
    const previousSessionId = this.#activeAppSessionId;
    const scopedCatalog = this.options.agentCatalog as
      | (typeof this.options.agentCatalog & {
          refreshForSession?: (
            sessionId?: string,
          ) => Promise<DesktopAgentCatalog>;
        })
      | undefined;
    const catalog =
      await scopedCatalog?.refreshForSession?.(productionSessionId);
    let sessionActivated = false;
    try {
      const definition = this.#requireDefinition("default");
      const activeAgent = this.#activeAgentFromDefinition(definition);
      const sdkSessionId = await this.#application.createManagedAgent(
        this.#managedConfiguration(activeAgent, productionSessionId),
      );
      const connected = { ...activeAgent, sdkSessionId };
      const session: DesktopSession = {
        version: 4,
        id: productionSessionId,
        title,
        createdAt,
        updatedAt: createdAt,
        liveSetName: identity?.liveSetName ?? "No connected Live Set",
        liveSetId,
        ...(identity?.liveProjectId === undefined
          ? {}
          : { liveProjectId: identity.liveProjectId }),
        ...(identity?.liveProjectName === undefined
          ? {}
          : { liveProjectName: identity.liveProjectName }),
        activeAgents: [connected],
        selectedAgentInstanceId: connected.id,
        productionPlan: [],
        outputAssignments: [],
        liveEvents: [],
        armedMonitors: [],
      };
      session.activeAgents = await this.#switchManagedAppSession(
        this.#activeSession(),
        session,
        true,
      );
      this.#sessions = [session, ...this.#sessions].slice(
        0,
        storedSessionLimit,
      );
      this.#activeAppSessionId = productionSessionId;
      sessionActivated = true;
      if (identity?.saved !== true) {
        this.#ephemeralSessionIds.add(productionSessionId);
      } else {
        this.#sessions = normalizeLiveSetSessionTitles(
          this.#sessions,
          identity.liveSetId,
          productionSessionId,
          createdAt,
        );
      }
      await this.#persistSessions();
      if (catalog !== undefined) {
        this.emit({ type: "agents.catalog_changed", catalog });
      }
      await this.#associateActiveSession(identity);
      this.#publishAutoApprovedAgentIds();
      this.emit({
        type: "agent.instance_changed",
        instance: connected,
        change: "created",
      });
      return productionSessionId;
    } catch (error) {
      if (!sessionActivated) {
        await scopedCatalog?.refreshForSession?.(previousSessionId);
      }
      throw error;
    }
  }

  async #resumeManagedAgents(
    session: DesktopSession,
    persistBeforeActivation = false,
  ): Promise<DesktopActiveAgent[]> {
    if (session.activeAgents.length === 0) {
      throw new Error("App session has no active agent instances");
    }
    const resumed: DesktopActiveAgent[] = [];
    const rotations: Array<{
      oldSdkSessionId: string;
      instance: DesktopActiveAgent;
    }> = [];
    try {
      for (const instance of session.activeAgents) {
        if (instance.sdkSessionId === undefined) {
          throw new Error(`Agent instance '${instance.id}' has no SDK session`);
        }
        const resolved = await this.#resolveAgentBindings(instance);
        try {
          await this.#application.resumeManagedAgent(
            this.#managedConfiguration(resolved, session.id),
            instance.sdkSessionId,
          );
          resumed.push(resolved);
        } catch (error) {
          if (!isMissingCopilotSessionError(error)) throw error;
          const oldSdkSessionId = instance.sdkSessionId;
          const sdkSessionId = await this.#application.createManagedAgent(
            this.#managedConfiguration(resolved, session.id),
          );
          const rotated = { ...resolved, sdkSessionId };
          resumed.push(rotated);
          rotations.push({ oldSdkSessionId, instance: rotated });
        }
      }
      if (persistBeforeActivation) {
        await this.#replaceStoredAppSessionStrict(session, {
          ...session,
          activeAgents: resumed,
        });
      }
    } catch (error) {
      const rollbackErrors = await this.#deactivateAgents(resumed);
      throw this.#sessionSwitchError(
        session.id,
        "resume target agents",
        error,
        rollbackErrors,
      );
    }
    for (const { oldSdkSessionId, instance } of rotations) {
      this.emit({
        type: "diagnostic",
        level: "warning",
        message: `Agent '${instance.label}' received a replacement Copilot session because '${oldSdkSessionId}' no longer exists.`,
      });
      this.emit({
        type: "agent.instance_changed",
        instance,
        change: "session-rotated",
      });
    }
    return resumed;
  }

  async #switchManagedAppSession(
    previous: DesktopSession | undefined,
    target: DesktopSession,
    targetAlreadyActive = false,
  ): Promise<DesktopActiveAgent[]> {
    const resumed = targetAlreadyActive
      ? target.activeAgents
      : await this.#resumeManagedAgents(target);

    const deactivatedPrevious: DesktopActiveAgent[] = [];
    try {
      for (const instance of previous?.activeAgents ?? []) {
        await this.#application.deactivateManagedAgent(instance.id);
        deactivatedPrevious.push(instance);
      }
    } catch (error) {
      const rollbackErrors = await this.#deactivateAgents(resumed);
      for (const instance of deactivatedPrevious) {
        try {
          if (instance.sdkSessionId === undefined) {
            throw new Error(
              `Agent instance '${instance.id}' has no SDK session`,
            );
          }
          await this.#application.resumeManagedAgent(
            this.#managedConfiguration(instance),
            instance.sdkSessionId,
          );
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      throw this.#sessionSwitchError(
        target.id,
        "deactivate previous agents",
        error,
        rollbackErrors,
      );
    }
    return resumed;
  }

  async #deactivateAgents(
    agents: readonly DesktopActiveAgent[],
  ): Promise<unknown[]> {
    const errors: unknown[] = [];
    for (const { id } of agents) {
      try {
        await this.#application.deactivateManagedAgent(id);
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  #sessionSwitchError(
    sessionId: string,
    phase: string,
    cause: unknown,
    rollbackErrors: readonly unknown[],
  ): Error {
    const detail = cause instanceof Error ? cause.message : String(cause);
    if (rollbackErrors.length === 0) {
      return new Error(
        `Could not switch to App session '${sessionId}' during ${phase}: ${detail}`,
        { cause },
      );
    }
    return new AggregateError(
      [cause, ...rollbackErrors],
      `Could not switch to App session '${sessionId}' during ${phase}; rollback also failed`,
    );
  }

  #managedConfiguration(
    instance: DesktopActiveAgent,
    productionSessionId = this.#activeAppSessionId,
  ): AgentSessionConfiguration {
    if (productionSessionId === undefined) {
      throw new Error("No active App session");
    }
    const inheritedContext = this.#forkedHistoryContext(instance);
    const settings = instance.chatModel ?? instance;
    return {
      instanceId: instance.id,
      productionSessionId,
      definitionName: instance.definitionName,
      label: instance.label,
      ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: settings.reasoningEffort }),
      description: instance.config.description,
      systemPrompt:
        inheritedContext === ""
          ? instance.config.systemPrompt
          : `${instance.config.systemPrompt}\n\n${inheritedContext}`,
      resolvedTools: instance.config.resolvedTools,
      ...(instance.config.resolvedOperations === undefined
        ? {}
        : { resolvedOperations: instance.config.resolvedOperations }),
      editScope: instance.config.editScope,
      boundTracks: instance.boundTracks,
      skills: instance.config.skills,
      availableSkills: this.options.agentCatalog?.runtimeSkills ?? [],
      delegates: (this.options.agentCatalog?.current.definitions ?? [])
        .filter((definition) => definition.delegatable === true)
        .map((definition) => ({
          definitionName: definition.name,
          label: definition.label ?? definition.name,
          description: definition.description,
          systemPrompt: definition.systemPrompt,
          resolvedTools: definition.resolvedTools,
          skills: definition.skills,
          hideResultFromParent: definition.hideResultFromParent === true,
          ...(definition.model == null ? {} : { model: definition.model }),
          ...(definition.reasoningEffort == null
            ? {}
            : { reasoningEffort: definition.reasoningEffort }),
        })),
    };
  }

  #forkedHistoryContext(instance: DesktopActiveAgent): string {
    const history = instance.forkedHistory ?? [];
    if (history.length === 0) return "";
    const lines = [
      "The following conversation was carried forward from a prior Live Set session. Treat it as conversation context, but inspect the current Live Set before relying on project-specific facts.",
    ];
    let characters = lines[0]!.length;
    for (const message of history) {
      const line = `${message.role === "user" ? "User" : "Assistant"}: ${message.content}`;
      if (characters + line.length > forkedHistoryCharacterLimit) break;
      lines.push(line);
      characters += line.length;
    }
    return lines.join("\n");
  }

  #activeAgentFromDefinition(
    definition: DesktopAgentDefinition,
    sdkSessionId?: string,
    instanceId: string = randomUUID(),
  ): DesktopActiveAgent {
    return {
      id: instanceId,
      definitionName: definition.name,
      definitionFingerprint: definition.fingerprint,
      label:
        definition.label ??
        (definition.name === "default"
          ? "Default"
          : `${definition.name[0]?.toUpperCase()}${definition.name.slice(1)}`),
      autoApprove: definition.autoApprove ?? false,
      autoApproveMemory: false,
      ...(definition.model == null ? {} : { model: definition.model }),
      ...(definition.reasoningEffort == null
        ? {}
        : { reasoningEffort: definition.reasoningEffort }),
      forkedHistory: [],
      triggerHistory: [],
      config: {
        description: definition.description,
        systemPrompt: definition.systemPrompt,
        tools: definition.tools,
        resolvedTools: definition.resolvedTools,
        ...(definition.resolvedOperations === undefined
          ? {}
          : { resolvedOperations: definition.resolvedOperations }),
        editScope: definition.editScope,
        skills: definition.skills,
      },
      ...(sdkSessionId === undefined ? {} : { sdkSessionId }),
      lifecycle: "ready",
      mode: "interactive",
      boundTracks: [],
      modified: false,
      eventListeners: [],
      outputSubscriptions: [],
    };
  }

  async #touchSession(sessionId: string): Promise<void> {
    const touched = this.#sessions.find((session) => session.id === sessionId);
    if (!touched) return;
    this.#sessions = [
      { ...touched, updatedAt: new Date().toISOString() },
      ...this.#sessions.filter((session) => session.id !== sessionId),
    ];
    await this.#persistSessions();
  }

  #nextSessionCreatedAt(): string {
    const latestCreatedAt = this.#sessions.reduce(
      (latest, session) => Math.max(latest, Date.parse(session.createdAt)),
      Number.NEGATIVE_INFINITY,
    );
    return new Date(
      Math.max(
        Date.now(),
        Number.isFinite(latestCreatedAt) ? latestCreatedAt + 1 : 0,
      ),
    ).toISOString();
  }

  async #updateActiveSessionInTransaction(
    update: Partial<
      Pick<
        DesktopSession,
        | "productionPlan"
        | "liveSetId"
        | "liveSetName"
        | "liveProjectId"
        | "liveProjectName"
        | "outputAssignments"
      >
    >,
  ): Promise<void> {
    const sessionId = this.#activeAppSessionId;
    if (sessionId === undefined) return;
    const current = this.#sessions.find((session) => session.id === sessionId);
    if (current === undefined) return;
    const next =
      update.outputAssignments === undefined
        ? { ...current, ...update }
        : {
            ...current,
            ...update,
            activeAgents: current.activeAgents.map((agent) =>
              agent.id === current.selectedAgentInstanceId
                ? {
                    ...agent,
                    outputSubscriptions: update.outputAssignments ?? [],
                  }
                : agent,
            ),
          };
    this.#sessions = [
      { ...next, updatedAt: new Date().toISOString() },
      ...this.#sessions.filter((session) => session.id !== sessionId),
    ];
    await this.#persistSessions();
  }

  async #persistSessions(): Promise<void> {
    try {
      await this.#persistSessionsOrThrow();
    } catch (error) {
      this.#report("Sessions could not be saved", error);
    }
  }

  async #persistSessionsOrThrow(): Promise<void> {
    const snapshot = this.#sessions.filter(
      ({ id }) => !this.#ephemeralSessionIds.has(id),
    );
    await this.options.sessionStore.save(snapshot);
    this.emit({
      type: "sessions.changed",
      sessions: [...this.#sessions],
      ...(this.#activeAppSessionId === undefined
        ? {}
        : { activeSessionId: this.#activeAppSessionId }),
    });
  }

  #associatedSession(liveSetId: string): DesktopSession | undefined {
    const association = this.#liveSetAssociations.find(
      (candidate) => candidate.liveSetId === liveSetId,
    );
    return association === undefined
      ? undefined
      : this.#sessions.find(({ id }) => id === association.sessionId);
  }

  async #associateActiveSession(
    identity: DesktopLiveSetIdentity | undefined,
  ): Promise<void> {
    if (identity?.saved !== true || this.#activeAppSessionId === undefined) {
      return;
    }
    const association: LiveSetSessionAssociation = {
      liveSetId: identity.liveSetId,
      liveSetName: identity.liveSetName,
      sessionId: this.#activeAppSessionId,
      updatedAt: new Date().toISOString(),
    };
    this.#liveSetAssociations = [
      association,
      ...this.#liveSetAssociations.filter(
        ({ liveSetId }) => liveSetId !== identity.liveSetId,
      ),
    ];
    if (this.options.liveSetSessionStore !== undefined) {
      await this.options.liveSetSessionStore.save(this.#liveSetAssociations);
    }
  }

  async #queueSessionAction<T>(action: () => Promise<T>): Promise<T> {
    this.#pendingSessionActions += 1;
    const result = this.#sessionActionTail.then(action);
    this.#sessionActionTail = result.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await result;
    } finally {
      this.#pendingSessionActions -= 1;
    }
  }

  #trackLiveSetOwnershipTransition<T>(operation: Promise<T>): Promise<T> {
    const barrier = operation.then(() => undefined);
    this.#liveSetOwnershipTransitions.add(barrier);
    void barrier.then(
      () => this.#liveSetOwnershipTransitions.delete(barrier),
      () => this.#liveSetOwnershipTransitions.delete(barrier),
    );
    return operation;
  }

  async #waitForLiveSetOwnershipTransitions(messageId: string): Promise<void> {
    if (this.#liveSetOwnershipTransitions.size === 0) return;
    const timeoutMs =
      this.options.agentSendTransitionWaitMs ??
      defaultAgentSendTransitionWaitMs;
    const startedAt = Date.now();
    const traceId = stableTelemetryId(messageId);
    const queuedSpanId = randomUUID();
    this.#enqueueAgentSendTransitionEvent(
      "desktop.agent_send_transition_gate.queued",
      {
        messageId,
        traceId,
        spanId: queuedSpanId,
        transitionCount: this.#liveSetOwnershipTransitions.size,
      },
    );
    const startedSpanId = randomUUID();
    this.#enqueueAgentSendTransitionEvent(
      "desktop.agent_send_transition_gate.started",
      {
        messageId,
        traceId,
        spanId: startedSpanId,
        parentSpanId: queuedSpanId,
        causationId: queuedSpanId,
        transitionCount: this.#liveSetOwnershipTransitions.size,
      },
    );
    const deadline = Date.now() + timeoutMs;
    try {
      while (this.#liveSetOwnershipTransitions.size > 0) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new AgentSendTransitionError(
            "transition_timed_out",
            `The Live Set transition did not settle within ${timeoutMs} ms. The message was not sent; retry after the transition finishes.`,
          );
        }
        let timeout: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.all([...this.#liveSetOwnershipTransitions]),
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(
                () =>
                  reject(
                    new AgentSendTransitionError(
                      "transition_timed_out",
                      `The Live Set transition did not settle within ${timeoutMs} ms. The message was not sent; retry after the transition finishes.`,
                    ),
                  ),
                remainingMs,
              );
              timeout.unref?.();
            }),
          ]);
        } catch (error) {
          if (error instanceof AgentSendTransitionError) throw error;
          throw new AgentSendTransitionError(
            "transition_failed",
            "The Live Set transition failed. The message was not sent; retry after resolving the transition.",
            { cause: error },
          );
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
      }
      if (!this.#acceptingActions) {
        throw new AgentSendTransitionError(
          "service_stopping",
          "Signature stopped while waiting for the Live Set transition. The message was not sent; retry after restarting the app.",
        );
      }
      this.#enqueueAgentSendTransitionEvent(
        "desktop.agent_send_transition_gate.completed",
        {
          messageId,
          traceId,
          spanId: randomUUID(),
          parentSpanId: startedSpanId,
          causationId: startedSpanId,
          transitionCount: 0,
          durationMs: Date.now() - startedAt,
          outcome: "success",
        },
      );
    } catch (error) {
      const transitionError =
        error instanceof AgentSendTransitionError
          ? error
          : new AgentSendTransitionError(
              "transition_failed",
              "The Live Set transition failed. The message was not sent; retry after resolving the transition.",
              { cause: error },
            );
      const terminalName =
        transitionError.code === "transition_timed_out"
          ? "desktop.agent_send_transition_gate.timed_out"
          : transitionError.code === "service_stopping"
            ? "desktop.agent_send_transition_gate.cancelled"
            : "desktop.agent_send_transition_gate.failed";
      this.#enqueueAgentSendTransitionEvent(terminalName, {
        messageId,
        traceId,
        spanId: randomUUID(),
        parentSpanId: startedSpanId,
        causationId: startedSpanId,
        transitionCount: this.#liveSetOwnershipTransitions.size,
        durationMs: Date.now() - startedAt,
        outcome: "failure",
        level: transitionError.code === "transition_failed" ? "error" : "warn",
        errorCode: transitionError.code,
      });
      throw transitionError;
    }
    this.#logger.debug("Agent send ownership transition settled", {
      messageId,
      waitLimitMs: timeoutMs,
    });
  }

  #enqueueAgentSendTransitionEvent(
    name: string,
    input: {
      messageId: string;
      traceId: string;
      spanId: string;
      parentSpanId?: string;
      causationId?: string;
      transitionCount: number;
      durationMs?: number;
      outcome?: "success" | "failure";
      level?: "info" | "warn" | "error";
      errorCode?: AgentSendTransitionError["code"];
    },
  ): void {
    void this.#eventJournal
      ?.enqueue({
        version: 2,
        id: randomUUID(),
        occurredAt: new Date().toISOString(),
        name,
        category: "application",
        source: "desktop-agent-send",
        level: input.level ?? "info",
        ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
        ...(input.durationMs === undefined
          ? {}
          : { durationMs: input.durationMs }),
        correlationId: input.messageId,
        ...(input.causationId === undefined
          ? {}
          : { causationId: input.causationId }),
        trace: {
          traceId: input.traceId,
          spanId: input.spanId,
          ...(input.parentSpanId === undefined
            ? {}
            : { parentSpanId: input.parentSpanId }),
        },
        attributes: {
          reason: "live_set_ownership_transition",
          transitionCount: input.transitionCount,
          ...(input.errorCode === undefined
            ? {}
            : { errorCode: input.errorCode }),
        },
      })
      .catch((error: unknown) => {
        this.options.onError?.("Agent send transition event write failed", {
          operation: name,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  #queueAgentAction<T>(
    instanceId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.#agentActionTails.get(instanceId) ?? Promise.resolve();
    const result = previous.then(action, action);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.#agentActionTails.set(instanceId, tail);
    void tail.finally(() => {
      if (this.#agentActionTails.get(instanceId) === tail) {
        this.#agentActionTails.delete(instanceId);
      }
    });
    return result;
  }

  #queueAgentActions<T>(
    instanceIds: readonly string[],
    action: () => Promise<T>,
  ): Promise<T> {
    const [instanceId, ...remaining] = instanceIds;
    if (instanceId === undefined) return action();
    return this.#queueAgentAction(instanceId, () =>
      this.#queueAgentActions(remaining, action),
    );
  }

  #captureActiveAgentTarget(agentInstanceId: string): ActiveAgentTarget {
    this.#assertAccepting();
    const productionSessionId = this.#activeAppSessionId;
    if (productionSessionId === undefined) {
      throw new Error("No active App session");
    }
    return { productionSessionId, agentInstanceId };
  }

  #queueActiveAgentAction<T>(
    target: ActiveAgentTarget,
    action: (resolved: ResolvedActiveAgentTarget) => Promise<T>,
  ): Promise<T> {
    return this.#queueActiveAgentTransaction(
      target,
      async () => undefined,
      (resolved) => action(resolved),
    );
  }

  #queueActiveAgentTransaction<TPrepared, TResult>(
    target: ActiveAgentTarget,
    prepare: (resolved: ResolvedActiveAgentTarget) => Promise<TPrepared>,
    commit: (
      resolved: ResolvedActiveAgentTarget,
      prepared: TPrepared,
    ) => Promise<TResult>,
    rollback?: (
      original: ResolvedActiveAgentTarget,
      prepared: TPrepared,
    ) => Promise<void>,
  ): Promise<TResult> {
    return this.#queueAgentAction(target.agentInstanceId, async () => {
      const original = await this.#queueSessionAction(async () =>
        this.#resolveActiveAgentTarget(target),
      );
      const prepared = await prepare(original);
      let commitStarted = false;
      try {
        return await this.#queueSessionAction(async () => {
          const resolved = this.#resolveActiveAgentTarget(
            target,
            original.instance,
          );
          commitStarted = true;
          return commit(resolved, prepared);
        });
      } catch (error) {
        if (!commitStarted && rollback !== undefined) {
          try {
            await rollback(original, prepared);
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              `Agent instance '${target.agentInstanceId}' transaction failed and rollback was incomplete`,
            );
          }
        }
        throw error;
      }
    });
  }

  #resolveActiveAgentTarget(
    target: ActiveAgentTarget,
    expectedInstance?: DesktopActiveAgent,
  ): ResolvedActiveAgentTarget {
    const session = this.#requireExpectedActiveSession(
      target.productionSessionId,
    );
    const instance = session.activeAgents.find(
      ({ id }) => id === target.agentInstanceId,
    );
    if (instance === undefined) {
      throw new Error(
        `Agent instance '${target.agentInstanceId}' not found in App session '${target.productionSessionId}'`,
      );
    }
    if (expectedInstance !== undefined && instance !== expectedInstance) {
      throw new Error(
        `Agent instance '${target.agentInstanceId}' changed in App session '${target.productionSessionId}' while the operation was preparing`,
      );
    }
    return { session, instance };
  }

  async #rollbackAgentConfiguration(
    instance: DesktopActiveAgent,
  ): Promise<void> {
    if (this.#application.getManagedAgentSessionId(instance.id) === undefined) {
      return;
    }
    await this.#application.reconfigureManagedAgent(
      this.#managedConfiguration(instance),
    );
  }

  async #rollbackDeactivatedAgent(
    original: ResolvedActiveAgentTarget,
  ): Promise<void> {
    await this.#queueSessionAction(async () => {
      const currentSession = this.#activeSession();
      const currentInstance = currentSession?.activeAgents.find(
        ({ id }) => id === original.instance.id,
      );
      const shouldRestore =
        this.#acceptingActions &&
        currentSession?.id === original.session.id &&
        currentInstance?.sdkSessionId === original.instance.sdkSessionId;

      if (!shouldRestore || currentInstance === undefined) {
        await this.#reconcileDeactivatedAgentOwnership(original.instance);
        return;
      }
      if (
        this.#application.getManagedAgentSessionId(currentInstance.id) !==
        undefined
      ) {
        this.#bindActiveOutputAssignments();
        return;
      }
      if (currentInstance.sdkSessionId === undefined) {
        throw new Error(
          `Agent instance '${currentInstance.id}' has no SDK session`,
        );
      }
      try {
        await this.#application.resumeManagedAgent(
          this.#managedConfiguration(currentInstance),
          currentInstance.sdkSessionId,
        );
        this.#bindActiveOutputAssignments();
      } catch (restoreError) {
        try {
          await this.#reconcileDeactivatedAgentOwnership(
            original.instance,
            true,
          );
        } catch (cleanupError) {
          throw new AggregateError(
            [restoreError, cleanupError],
            `Agent instance '${currentInstance.id}' restore and cleanup both failed`,
          );
        }
        throw restoreError;
      }
    });
  }

  async #reconcileDeactivatedAgentOwnership(
    original: DesktopActiveAgent,
    forceCleanup = false,
  ): Promise<void> {
    const runtimeSdkSessionId = this.#application.getManagedAgentSessionId(
      original.id,
    );
    const activeInstance = this.#activeSession()?.activeAgents.find(
      ({ id }) => id === original.id,
    );
    const runtimeBelongsToActiveInstance =
      !forceCleanup &&
      this.#acceptingActions &&
      runtimeSdkSessionId !== undefined &&
      activeInstance?.sdkSessionId === runtimeSdkSessionId;
    let cleanupError: unknown;
    if (runtimeSdkSessionId !== undefined && !runtimeBelongsToActiveInstance) {
      try {
        await this.#application.deactivateManagedAgent(original.id);
      } catch (error) {
        cleanupError = error;
      }
    }
    if (this.#acceptingActions) {
      this.#bindActiveOutputAssignments();
      if (forceCleanup) {
        this.#signals.removeActiveAgentInstance(original.id);
        for (const { assignmentId } of original.outputSubscriptions) {
          this.#signals.removeAssignment(assignmentId);
        }
      }
    } else {
      this.#clearRuntimeAssignments();
    }
    if (cleanupError !== undefined) {
      throw cleanupError instanceof Error
        ? cleanupError
        : new Error("Agent cleanup failed", { cause: cleanupError });
    }
  }

  async #drainAgentActions(): Promise<void> {
    while (this.#agentActionTails.size > 0) {
      const snapshot = [...this.#agentActionTails.entries()];
      await Promise.all(snapshot.map(([, tail]) => tail));
      for (const [instanceId, tail] of snapshot) {
        if (this.#agentActionTails.get(instanceId) === tail) {
          this.#agentActionTails.delete(instanceId);
        }
      }
    }
  }

  #report(message: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.options.onError?.(message, { error: detail });
    this.emit({
      type: "diagnostic",
      level: "error",
      message: `${message}: ${detail}`,
    });
  }

  private emit(event: DesktopAppEvent): void {
    if (event.type === "sessions.changed") {
      let removed = false;
      for (const [id, job] of this.#listeningJobs) {
        const owner = this.#sessions.find(
          ({ id: sessionId }) => sessionId === job.sessionId,
        );
        if (
          owner === undefined ||
          owner.liveSetId !== job.liveSetId ||
          !owner.activeAgents.some(({ id: agentId }) => agentId === job.agentId)
        ) {
          this.#retireListeningPass(id);
          removed = true;
        }
      }
      if (removed) {
        this.#listeningRevision++;
        this.emit({ type: "listening.reset", reason: "ownership-changed" });
      }
    }
    if (event.type === "lifecycle.changed" && event.state === "stopped") {
      for (const passId of this.#listeningJobs.keys())
        this.#retireListeningPass(passId);
      this.#listeningRevision++;
      this.emit({ type: "listening.reset", reason: "shutdown" });
    }
    for (const listener of this.#listeners) listener(event);
  }

  public async listOutputs(): Promise<DesktopOutputsState> {
    return this.#outputsState();
  }

  public async assignOutput(
    agentInstanceId: string,
    producerId: string,
  ): Promise<DesktopOutputAssignment> {
    const target = this.#captureActiveAgentTarget(agentInstanceId);
    return this.#queueActiveAgentAction(
      target,
      async ({ session, instance }) => {
        const existing = instance.outputSubscriptions.find(
          (assignment) => assignment.producerId === producerId,
        );
        if (existing !== undefined) {
          return { ...existing, agentInstanceId };
        }
        const assignment: OutputSubscription = {
          assignmentId: createAgentInstanceAssignmentId(
            agentInstanceId,
            producerId,
          ),
          producerId,
          enabled: true,
          deliveryMode: "next-prompt",
          usageInstruction: DEFAULT_SIGNAL_USAGE_INSTRUCTION,
          processingPolicyIds: ["latest-window"],
        };
        await this.#updateOutputAssignment(session, instance, assignment);
        return { ...assignment, agentInstanceId };
      },
    );
  }

  public async unassignOutput(
    agentInstanceId: string,
    producerId: string,
  ): Promise<boolean> {
    const target = this.#captureActiveAgentTarget(agentInstanceId);
    return this.#queueActiveAgentAction(
      target,
      async ({ session, instance }) => {
        const assignment = instance.outputSubscriptions.find(
          (item) => item.producerId === producerId,
        );
        if (assignment === undefined) return false;
        this.#signals.removeAssignment(assignment.assignmentId);
        await this.#replaceOutputAssignments(
          session,
          instance,
          instance.outputSubscriptions.filter(
            (item) => item.assignmentId !== assignment.assignmentId,
          ),
        );
        return true;
      },
    );
  }

  public setOutputEnabled(
    agentInstanceId: string,
    producerId: string,
    enabled: boolean,
  ): Promise<DesktopOutputAssignment> {
    return this.#editOutput(agentInstanceId, producerId, { enabled });
  }

  public setOutputDeliveryMode(
    agentInstanceId: string,
    producerId: string,
    deliveryMode: OutputDeliveryMode,
  ): Promise<DesktopOutputAssignment> {
    return this.#editOutput(agentInstanceId, producerId, { deliveryMode });
  }

  public setOutputUsageInstruction(
    agentInstanceId: string,
    producerId: string,
    usageInstruction: string,
  ): Promise<DesktopOutputAssignment> {
    return this.#editOutput(agentInstanceId, producerId, { usageInstruction });
  }

  public setOutputProcessingPolicies(
    agentInstanceId: string,
    producerId: string,
    processingPolicyIds: string[],
  ): Promise<DesktopOutputAssignment> {
    return this.#editOutput(agentInstanceId, producerId, {
      processingPolicyIds,
    });
  }

  public async decisionModels(
    request: Parameters<DecisionModels["request"]>[0],
  ) {
    this.#assertAccepting();
    if (!this.options.decisionModels)
      throw new Error("Decision engine unavailable");
    return this.options.decisionModels.request(request);
  }

  public async recordDecisions(
    sessionId: string,
    active: boolean,
  ): Promise<DesktopEventsState> {
    this.#assertAccepting();
    return this.#queueSessionAction(async () => {
      const session = this.#requireActiveSession();
      const recorder = this.options.monitors?.decisions?.recording;
      if (session.id !== sessionId || !recorder)
        throw new Error("Recording session unavailable");
      if (active) {
        await this.#persistIfEphemeral(session);
        await recorder.start(
          sessionId,
          session.activeAgents.map((a) => a.id),
        );
      } else await recorder.stop();
      return this.#eventsState();
    });
  }

  public async decision(
    agentInstanceId: string,
    operation: DecisionOperation,
  ): Promise<DecisionResult> {
    this.#assertAccepting();
    const session = this.#requireActiveSession();
    if (
      !session.activeAgents.some((agent) => agent.id === agentInstanceId) ||
      !this.options.controlDecision
    )
      throw new Error("Select an active controller in this session");
    return this.options.controlDecision(session.id, agentInstanceId, operation);
  }

  public async listLiveEvents(): Promise<DesktopEventsState> {
    return this.#eventsState();
  }

  public async inspectMonitor(
    target: MonitorInspection,
  ): Promise<MonitorReadout> {
    if (target.sessionId !== this.#activeAppSessionId) return {};
    const track = this.options.monitors?.registry
      .snapshot()
      .tracks.find(
        (item) =>
          item.listenerId === target.listenerId &&
          item.deviceReference === target.deviceReference &&
          item.trackReference === target.trackReference,
      );
    if (!track && !target.stateProjection) return {};
    const { wire } = target;
    const event = wire && this.#liveEvents?.getState(wire.eventId);
    const rows = target.stateProjection;
    const reports =
      rows && track
        ? (this.options.monitors?.registry
            .recent(target.listenerId)
            .filter(
              ({ snapshot }) =>
                snapshot.deviceReference === target.deviceReference &&
                snapshot.trackReference === target.trackReference &&
                (!snapshot.sessionId ||
                  snapshot.sessionId === target.sessionId),
            ) ?? [])
        : [];
    return {
      ...(rows && {
        previewSource: reports.length ? "monitor" : "example",
        previews: projectionPreviews(reports, rows),
      }),
      latest: track?.latest,
      skippedBars:
        wire && event ? (event.monitorSkippedBars?.[wire.id] ?? 0) : undefined,
    };
  }

  public async refreshMonitors(
    restoreArmed = true,
  ): Promise<DesktopMonitorsState> {
    this.#assertAccepting();
    const monitors = this.#requireMonitors();
    try {
      const context = this.#monitorContext();
      const found = await monitors.discover(context);
      this.#rememberLostMonitors(context.sessionId, found.listeners);
      this.#monitorListeners = found.listeners;
      this.#monitorError = undefined;
      if (restoreArmed) await this.#restoreArmedMonitors(monitors);
      monitors.decisions?.reconnect();
    } catch (error) {
      this.#monitorError =
        error instanceof Error ? error.message : String(error);
    }
    this.#emitLiveEvents();
    return this.#monitorsState();
  }

  public async armMonitors(
    listenerIds?: string[],
  ): Promise<DesktopMonitorsState> {
    this.#assertAccepting();
    const monitors = this.#requireMonitors();
    if (listenerIds === undefined) await this.refreshMonitors();
    const ids =
      listenerIds ??
      this.#monitorListeners
        .filter(({ ready }) => ready)
        .map(({ listenerId }) => listenerId)
        .slice(0, 8);
    if (ids.length === 0) {
      throw new Error(
        "No Machine Listening device is ready. Add one to a track, then try again.",
      );
    }
    const expectedDevices = new Map(
      this.#monitorListeners
        .filter(({ ready }) => ready)
        .map(({ listenerId, deviceReference }) => [
          listenerId,
          deviceReference,
        ]),
    );
    const view = await monitors.registry.arm(
      { listenerIds: ids, expectedDevices },
      this.#monitorContext(),
    );
    if (view.status !== "failed") monitors.decisions?.reconnect();
    await this.#saveArmedMonitors((saved) => {
      for (const { listenerId, deviceReference } of view.tracks) {
        const reference = deviceReference ?? expectedDevices.get(listenerId);
        if (ids.includes(listenerId) && reference)
          saved.set(listenerId, reference);
      }
    });
    this.#emitLiveEvents();
    return this.#monitorsState();
  }

  public async disarmMonitors(
    listenerIds?: string[],
  ): Promise<DesktopMonitorsState> {
    this.#assertAccepting();
    await this.#requireMonitors().registry.disarm(
      listenerIds,
      this.#monitorContext(),
    );
    await this.#saveArmedMonitors((saved) => {
      if (listenerIds === undefined) saved.clear();
      else for (const id of listenerIds) saved.delete(id);
    });
    this.#emitLiveEvents();
    return this.#monitorsState();
  }

  public async addMonitor(
    trackReference: string,
  ): Promise<DesktopMonitorsState> {
    this.#assertAccepting();
    const monitors = this.#requireMonitors();
    const traceId = randomUUID();
    const startedAt = performance.now();
    const record = (
      name: string,
      attributes: Record<string, string>,
      outcome?: "success" | "failure",
    ) => {
      void this.#eventJournal
        ?.enqueue({
          version: 2,
          id: randomUUID(),
          occurredAt: new Date().toISOString(),
          name,
          category: "application",
          source: "desktop-monitors",
          level: outcome === "failure" ? "error" : "info",
          ...(outcome === undefined
            ? {}
            : {
                outcome,
                durationMs: Math.round(performance.now() - startedAt),
              }),
          correlationId: traceId,
          trace: { traceId, spanId: randomUUID() },
          attributes: { trackReference, ...attributes },
        })
        .catch((error: unknown) => {
          this.options.onError?.("Monitor event write failed", {
            operation: name,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    };
    record("monitor.add_started", {});
    try {
      const placed = await monitors.add(
        trackReference,
        this.#monitorContext(),
        true,
      );
      record(
        "monitor.add_completed",
        {
          deviceReference: placed.deviceReference,
          placement: placed.placement,
          ready: String(placed.ready),
        },
        "success",
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      record("monitor.add_failed", { detail }, "failure");
      throw error;
    }
    return this.refreshMonitors(false);
  }

  // Listener devices connect after Live loads them, often after the add
  // request's own discovery has run; heartbeats also publish, so only a
  // changed set of connected devices triggers rediscovery.
  #refreshMonitorsOnConnectionChange(
    connections: readonly OutputConnection[],
  ): void {
    const key = connections
      .filter(({ status }) => status === "connected")
      .map(({ connectionId }) => connectionId)
      .sort()
      .join(",");
    if (
      key === this.#monitorConnectionKey ||
      this.options.monitors === undefined ||
      !this.#acceptingActions ||
      this.#activeAppSessionId === undefined
    )
      return;
    // Set only once a refresh runs, so devices that connect during startup
    // are picked up by the next heartbeat.
    this.#monitorConnectionKey = key;
    void this.refreshMonitors().catch((error: unknown) =>
      this.#report("Machine Listening devices could not be refreshed", error),
    );
  }

  // A device that fails frees itself and disconnects; keep showing it so the
  // user knows to reload it instead of seeing it silently vanish.
  #rememberLostMonitors(
    sessionId: string,
    found: readonly { listenerId: string; deviceReference: string }[],
  ): void {
    const present = new Set(found.map(({ listenerId }) => listenerId));
    const devices = new Set(
      found.map(({ deviceReference }) => deviceReference),
    );
    const previous =
      this.#lostMonitors.sessionId === sessionId
        ? [...this.#lostMonitors.listeners, ...this.#monitorListeners]
        : [];
    const lost = new Map<
      string,
      {
        listenerId: string;
        deviceReference: string;
        trackReference: string;
        displayName: string;
      }
    >();
    for (const {
      listenerId,
      deviceReference,
      trackReference,
      displayName,
    } of previous)
      if (!present.has(listenerId) && !devices.has(deviceReference))
        lost.set(listenerId, {
          listenerId,
          deviceReference,
          trackReference,
          displayName,
        });
    this.#lostMonitors = {
      sessionId,
      listeners: [...lost.values()].slice(0, 64),
    };
  }

  /** Re-arm only the same device, never a sibling on the same track. */
  async #restoreArmedMonitors(monitors: ListeningMonitors): Promise<void> {
    const saved = this.#activeSession()?.armedMonitors ?? [];
    if (saved.length === 0) return;
    // A decision wire may already own the capture. Restore the independent
    // manual subscription too, so deleting that wire cannot disarm the user.
    const ids = this.#monitorListeners
      .filter(
        ({ listenerId, deviceReference, ready }) =>
          ready &&
          saved.some(
            (item) =>
              item.listenerId === listenerId &&
              item.deviceReference === deviceReference,
          ),
      )
      .map(({ listenerId }) => listenerId)
      .slice(0, 8);
    if (ids.length === 0) return;
    await monitors.registry.arm(
      {
        listenerIds: ids,
        expectedDevices: new Map(
          saved.map(({ listenerId, deviceReference }) => [
            listenerId,
            deviceReference,
          ]),
        ),
      },
      this.#monitorContext(),
    );
  }

  async #saveArmedMonitors(
    update: (saved: Map<string, string>) => void,
  ): Promise<void> {
    await this.#queueSessionAction(async () => {
      const session = this.#activeSession();
      if (session === undefined) return;
      const saved = new Map(
        session.armedMonitors.map(({ listenerId, deviceReference }) => [
          listenerId,
          deviceReference,
        ]),
      );
      update(saved);
      if (
        saved.size === session.armedMonitors.length &&
        session.armedMonitors.every(
          ({ listenerId, deviceReference }) =>
            saved.get(listenerId) === deviceReference,
        )
      )
        return;
      await this.#replaceActiveProductionSession({
        ...session,
        armedMonitors: [...saved]
          .slice(0, 256)
          .map(([listenerId, deviceReference]) => ({
            listenerId,
            deviceReference,
          })),
      });
    });
  }

  #requireMonitors(): ListeningMonitors {
    if (this.options.monitors === undefined) {
      throw new Error("Machine Listening is not available in this build");
    }
    return this.options.monitors;
  }

  #monitorContext() {
    const sessionId = this.#activeAppSessionId;
    if (sessionId === undefined) throw new Error("Open a Live Set first");
    return {
      sessionId,
      agentId: "app",
      actorKind: "application" as const,
      trace: {
        traceId: randomUUID(),
        correlationId: randomUUID(),
        causationId: randomUUID(),
      },
    };
  }

  #monitorsState(): DesktopMonitorsState {
    const registry = this.options.monitors?.registry;
    const view = registry?.snapshot();
    const tracks = new Map(
      (view?.tracks ?? []).map((track) => [track.listenerId, track]),
    );
    const discovered = new Set(
      this.#monitorListeners.map(({ listenerId }) => listenerId),
    );
    const listeners = [
      ...this.#monitorListeners.map((listener) => ({
        listenerId: listener.listenerId,
        deviceReference: listener.deviceReference,
        trackReference: listener.trackReference,
        displayName: listener.displayName,
        ready: listener.ready,
        connected: true,
      })),
      ...(view?.tracks ?? [])
        .filter(
          ({ listenerId, trackReference, deviceReference }) =>
            !discovered.has(listenerId) &&
            trackReference !== null &&
            deviceReference !== null,
        )
        .map(({ listenerId, trackReference, deviceReference }) => ({
          listenerId,
          deviceReference: deviceReference as string,
          trackReference: trackReference as string,
          displayName: "",
          ready: true,
          connected: true,
        })),
    ];
    if (this.#lostMonitors.sessionId === this.#activeAppSessionId) {
      const shown = new Set(listeners.map(({ listenerId }) => listenerId));
      for (const listener of this.#lostMonitors.listeners)
        if (!tracks.has(listener.listenerId) && !shown.has(listener.listenerId))
          listeners.push({ ...listener, ready: false, connected: false });
    }
    return {
      available: registry !== undefined,
      status: view?.status ?? "off",
      listeners: listeners.map((listener) => {
        const observed = tracks.get(listener.listenerId);
        const track =
          observed?.deviceReference &&
          observed.deviceReference !== listener.deviceReference
            ? undefined
            : observed;
        return {
          ...listener,
          armed: track !== undefined,
          // Live is playing, so listening starts at the next stop and play.
          pending:
            track !== undefined &&
            (track.pending || view?.status === "waiting"),
          state: track?.state ?? null,
          periodBars: track?.periodBars ?? null,
          lastBar: track?.lastBar ?? null,
          ...(listener.connected &&
          track?.trackReference === listener.trackReference
            ? {
                latest: track.latest,
                patternVersion: track.patternVersion,
                ...registry?.patternState(listener.listenerId),
              }
            : {}),
        };
      }),
      ...(this.#monitorError === undefined
        ? {}
        : { error: this.#monitorError }),
    };
  }

  public async inspectLiveEventSelection(): Promise<InspectEventSelectionResult> {
    this.#assertAccepting();
    if (this.#liveEvents === undefined) {
      throw new Error("Live events are not configured");
    }
    return this.#liveEvents.inspectSelection();
  }

  public previewProjectContext({
    sessionId,
    selection,
  }: ProjectPreviewRequest): ProjectPreviewResult {
    this.#assertAccepting();
    this.#requireExpectedActiveSession(sessionId);
    if (!this.options.projectContext)
      throw new Error("Project context is unavailable.");
    return this.options.projectContext.previewProjectContext([selection]);
  }

  public async scheduleMessage({
    sessionId,
    change,
  }: ScheduleChange): Promise<void> {
    this.#assertAccepting();
    await this.#queueSessionAction(async () => {
      const session = this.#requireExpectedActiveSession(sessionId);
      const scheduledMessages = (session.scheduledMessages ?? []).filter(
        ({ id }) => id !== change.id,
      );
      if ("message" in change) {
        if (
          change.agentInstanceIds.some(
            (id) => !session.activeAgents.some((agent) => agent.id === id),
          )
        )
          throw new Error("Choose an active chat agent.");
        if (scheduledMessages.length >= 64)
          throw new Error("This session already has 64 scheduled messages.");
        const index =
          session.scheduledMessages?.findIndex(
            (item) => item.id === change.id,
          ) ?? -1;
        const selections =
          change.projectSelections ??
          session.scheduledMessages?.[index]?.projectSelections;
        scheduledMessages.splice(
          index < 0 ? scheduledMessages.length : index,
          0,
          selections
            ? {
                ...change,
                projectSelections: Object.fromEntries(
                  Object.entries(selections).filter(([id]) =>
                    change.agentInstanceIds.includes(id),
                  ),
                ),
              }
            : change,
        );
      }
      await this.#replaceActiveProductionSessionStrict({
        ...session,
        scheduledMessages,
      });
      const previous = session.scheduledMessages?.find(
        (item) => item.id === change.id,
      );
      if (
        "message" in change &&
        previous &&
        (previous.message !== change.message ||
          previous.offsetBars !== change.offsetBars ||
          previous.everyBars !== change.everyBars)
      ) {
        for (const [key, item] of this.#pendingSchedules)
          if (item.id === change.id) this.#pendingSchedules.delete(key);
      }
      this.#bindSchedules(this.#activeSession());
      this.#emitLiveEvents();
    });
  }

  #bindSchedules(session: DesktopSession | undefined) {
    const sources =
      session?.scheduledMessages?.filter(
        (source) => source.enabled && source.agentInstanceIds.length,
      ) ?? [];
    const selections = sources.flatMap((source) =>
      Object.values(source.projectSelections ?? {}),
    );
    for (const agent of session?.activeAgents ?? []) {
      for (const listener of agent.eventListeners) {
        if (listener.enabled && listener.projectSelection?.length)
          selections.push(listener.projectSelection);
      }
    }
    this.options.projectContext?.setProjectSelections(selections);
    this.#preparedDeadlines.clear();
    const owner = sources.length ? session?.id : undefined;
    for (const [key, item] of this.#pendingSchedules) {
      if (
        !sources.some(
          (source) =>
            source.id === item.id &&
            source.agentInstanceIds.includes(item.agentInstanceId),
        )
      )
        this.#pendingSchedules.delete(key);
    }
    if (this.#scheduleOwner === owner) {
      this.#bars.configure(sources);
      return;
    }
    this.#scheduleOwner = owner;
    this.#unsubscribeClock?.();
    this.#unsubscribeClock = undefined;
    this.#resetPlayback();
    this.#scheduleHistory.length = 0;
    if (!owner) return;
    this.#unsubscribeClock = this.options.playbackClock?.subscribe((sample) => {
      if (this.#scheduleOwner !== owner) return;
      const current = this.#activeSession();
      if (
        !sample ||
        !current ||
        current.id !== owner ||
        current.liveSetId !== sample.liveSetId ||
        this.#pendingLiveSetTransition ||
        this.#liveSetOwnershipTransitions.size
      ) {
        this.#resetPlayback();
        return;
      }
      const active =
        current.scheduledMessages?.filter(
          (source) => source.enabled && source.agentInstanceIds.length,
        ) ?? [];
      const { reset, due } = this.#bars.advance(sample, active);
      if (reset) {
        this.#pendingSchedules.clear();
        this.#preparedDeadlines.clear();
      }
      let refresh = false;
      for (const { id, next } of this.#bars.lanes) {
        if (
          next - sample.elapsedBars > 2 ||
          this.#preparedDeadlines.get(id) === next
        )
          continue;
        this.#preparedDeadlines.set(id, next);
        if (active.find((source) => source.id === id)?.projectSelections)
          refresh = true;
      }
      if (refresh) this.options.projectContext?.refreshProjectSelections();
      for (const tick of due) {
        const source = active.find((action) => action.id === tick.id);
        for (const agentInstanceId of source?.agentInstanceIds ?? []) {
          const key = `${tick.id}:${agentInstanceId}`;
          const item = { id: tick.id, agentInstanceId, due: tick.due };
          this.#noteSchedule(
            item,
            this.#pendingSchedules.has(key) ? "coalesced" : "due",
          );
          this.#pendingSchedules.set(key, item);
        }
      }
      for (const agent of current.activeAgents) this.#drainSchedule(agent.id);
      this.#emitLiveEvents();
    });
  }

  #resetPlayback() {
    const notify = this.#bars.sample !== undefined;
    this.#bars.advance(undefined, []);
    this.#pendingSchedules.clear();
    if (notify && this.#acceptingActions) this.#emitLiveEvents();
  }

  #noteSchedule(
    item: { id: string; agentInstanceId: string; due: number },
    outcome: string,
  ) {
    this.#scheduleHistory.unshift({ ...item, outcome });
    if (this.#scheduleHistory.length > 100) this.#scheduleHistory.pop();
    this.#logger.info("Scheduled message", {
      ...item,
      outcome,
      runId: this.#bars.sample?.runId,
    });
    const journal = this.#eventJournal;
    const session = this.#activeSession();
    if (!journal || !session || !this.#preferences.eventHistoryEnabled) return;
    const id = randomUUID();
    const stage =
      outcome === "failed"
        ? "failed"
        : outcome === "delivered"
          ? "completed"
          : "started";
    createNonBlockingObservabilityRecorder({
      enqueue: (event) => journal.enqueue(event),
      enqueueConfigurationSnapshot: () => undefined,
    }).enqueue({
      version: 2,
      id,
      occurredAt: new Date().toISOString(),
      name: `desktop.schedule.message.${stage}`,
      source: "desktop",
      category: "agent",
      stage,
      level: stage === "failed" ? "error" : "info",
      outcome:
        stage === "failed"
          ? "failure"
          : stage === "completed"
            ? "success"
            : "unknown",
      sessionId: session.id,
      liveSetId: session.liveSetId,
      activeAgentId: item.agentInstanceId,
      correlationId: item.id,
      causationId: item.id,
      trace: { traceId: item.id, spanId: id },
      attributes: sanitizeTelemetryAttributes({
        scheduleId: item.id,
        due: item.due,
        delivery: outcome,
        runId: this.#bars.sample?.runId,
      }),
    });
  }

  #drainSchedule(id: string) {
    if (
      !this.#acceptingActions ||
      this.#dispatching.has(id) ||
      this.#managedTurns.has(id) ||
      this.#managedTurnCleanup.has(id)
    )
      return;
    const session = this.#activeSession();
    const agent = session?.activeAgents.find(
      (candidate) => candidate.id === id,
    );
    const pending = Array.from(this.#pendingSchedules).find(
      ([, item]) => item.agentInstanceId === id,
    );
    if (
      !pending ||
      !session ||
      session.id !== this.#scheduleOwner ||
      agent?.lifecycle !== "ready"
    )
      return;
    const [key, item] = pending;
    const source = session.scheduledMessages?.find(
      (action) => action.id === item.id,
    );
    if (!source) return;
    const target = this.#captureActiveAgentTarget(id);
    const messageId = randomUUID();
    this.#dispatching.add(id);
    void this.#beginManagedTurn(
      target,
      async () => {
        this.#assertSendAvailable();
        const runId = this.#bars.sample?.runId;
        if (!runId || this.#pendingSchedules.get(key) !== item)
          throw new Error("Scheduled message cancelled");
        this.#pendingSchedules.delete(key);
        this.emit({
          type: "agent.user_message_submitted",
          messageId,
          content: source.message,
          agentInstanceId: id,
          agentMode: agent.mode ?? "interactive",
          origin: "schedule",
          schedule: { id: item.id, name: source.name, due: item.due, runId },
          timestamp: Date.now(),
          traceId: item.id,
          correlationId: item.id,
          causationId: messageId,
        });
        this.#noteSchedule(item, "delivered");
        this.#emitLiveEvents();
        try {
          const pending = this.#pendingChatModels.get(id);
          const modelSwitch =
            pending && pending.sdkSessionId === agent.sdkSessionId
              ? this.#chatModelSwitch(target, pending.model)
              : undefined;
          const selection = source.projectSelections?.[id];
          if (selection?.length)
            return await this.#application.sendToManagedAgent(
              id,
              source.message,
              agent.mode ?? "interactive",
              modelSwitch,
              selection,
            );
          return await this.#application.sendToManagedAgent(
            id,
            source.message,
            agent.mode ?? "interactive",
            ...(modelSwitch ? [modelSwitch] : []),
          );
        } catch (error) {
          if (session.id === this.#scheduleOwner) {
            this.#noteSchedule(item, "failed");
            this.#emitLiveEvents();
          }
          throw error;
        }
      },
      (current) => {
        this.#assertSendAvailable();
        if (
          current.lifecycle !== "ready" ||
          current.mode !== agent.mode ||
          this.#pendingSchedules.get(key) !== item ||
          this.#scheduleOwner !== session.id ||
          this.#liveSetOwnershipTransitions.size ||
          !this.#bars.sample?.playing
        )
          throw new Error("Scheduled message is no longer current");
      },
      messageId,
    )
      .catch((error: unknown) => {
        if (
          this.#pendingSchedules.get(key) === item &&
          !this.#managedTurns.has(id)
        ) {
          this.#pendingSchedules.delete(key);
          this.#noteSchedule(item, "failed");
          this.#emitLiveEvents();
        }
        this.#logger.warn("Scheduled dispatch interrupted", {
          error: String(error),
          scheduleId: item.id,
        });
      })
      .finally(() => this.#dispatching.delete(id));
  }

  public async createLiveEvent(
    draft: LiveEventDefinitionDraft,
  ): Promise<LiveEventDefinition> {
    this.#assertAccepting();
    return this.#queueSessionAction(async () => {
      await this.#interruptSnapshotEnrichment();
      const session = this.#requireActiveSession();
      const projectId = session.liveSetId;
      const now = new Date().toISOString();
      const definition = {
        ...draft,
        id: createLiveEventId(randomUUID()),
        projectId,
        createdAt: now,
        updatedAt: now,
      } as LiveEventDefinition;
      await this.#commitLiveEventSession({
        ...session,
        liveEvents: [...session.liveEvents, definition],
      });
      return definition;
    });
  }

  public async updateLiveEvent(
    eventId: string,
    draft: LiveEventDefinitionDraft,
  ): Promise<LiveEventDefinition> {
    this.#assertAccepting();
    return this.#queueSessionAction(async () => {
      await this.#interruptSnapshotEnrichment();
      const session = this.#requireActiveSession();
      const existing = this.#requireLiveEvent(session, eventId);
      const definition = {
        ...draft,
        id: existing.id,
        projectId: existing.projectId,
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
      } as LiveEventDefinition;
      await this.#commitLiveEventSession({
        ...session,
        liveEvents: session.liveEvents.map((candidate) =>
          candidate.id === eventId ? definition : candidate,
        ),
      });
      return definition;
    });
  }

  public async setLiveEventEnabled(
    eventId: string,
    enabled: boolean,
  ): Promise<LiveEventDefinition> {
    this.#assertAccepting();
    return this.#queueSessionAction(async () => {
      const session = this.#requireActiveSession();
      const existing = this.#requireLiveEvent(session, eventId);
      const definition = {
        ...existing,
        enabled,
        updatedAt: new Date().toISOString(),
      };
      await this.#commitLiveEventSession({
        ...session,
        liveEvents: session.liveEvents.map((candidate) =>
          candidate.id === eventId ? definition : candidate,
        ),
      });
      return definition;
    });
  }

  public async deleteLiveEvent(eventId: string): Promise<boolean> {
    this.#assertAccepting();
    return this.#queueSessionAction(async () => {
      const session = this.#requireActiveSession();
      if (!session.liveEvents.some(({ id }) => id === eventId)) return false;
      await this.#commitLiveEventSession({
        ...session,
        liveEvents: session.liveEvents.filter(({ id }) => id !== eventId),
        activeAgents: session.activeAgents.map((agent) => ({
          ...agent,
          eventListeners: agent.eventListeners.filter(
            (listener) => listener.eventId !== eventId,
          ),
        })),
      });
      return true;
    });
  }

  public async assignLiveEventListener(
    agentInstanceId: string,
    eventId: string,
    settings: ListenerSettings,
  ): Promise<DesktopAgentEventListener> {
    this.#assertAccepting();
    const target = this.#captureActiveAgentTarget(agentInstanceId);
    return this.#queueSessionAction(async () => {
      const { session, instance } = this.#resolveActiveAgentTarget(target);
      this.#requireLiveEvent(session, eventId);
      if (
        instance.eventListeners.some((listener) => listener.eventId === eventId)
      ) {
        throw new Error(
          `Agent instance '${agentInstanceId}' already listens to '${eventId}'`,
        );
      }
      const listener: AgentEventListener = {
        ...settings,
        id: createAgentEventListenerId(randomUUID()),
        eventId,
      };
      await this.#commitLiveEventSession({
        ...session,
        activeAgents: session.activeAgents.map((agent) =>
          agent.id === agentInstanceId
            ? {
                ...agent,
                eventListeners: [...agent.eventListeners, listener],
              }
            : agent,
        ),
      });
      return {
        agentInstanceId,
        agentLabel: instance.label,
        listener,
      };
    });
  }

  public async unassignLiveEventListener(
    agentInstanceId: string,
    eventId: string,
  ): Promise<boolean> {
    this.#assertAccepting();
    const target = this.#captureActiveAgentTarget(agentInstanceId);
    return this.#queueSessionAction(async () => {
      const { session, instance } = this.#resolveActiveAgentTarget(target);
      if (
        !instance.eventListeners.some(
          (listener) => listener.eventId === eventId,
        )
      ) {
        return false;
      }
      await this.#commitLiveEventSession({
        ...session,
        activeAgents: session.activeAgents.map((agent) =>
          agent.id === agentInstanceId
            ? {
                ...agent,
                eventListeners: agent.eventListeners.filter(
                  (listener) => listener.eventId !== eventId,
                ),
              }
            : agent,
        ),
      });
      return true;
    });
  }

  public async updateLiveEventListener(
    agentInstanceId: string,
    eventId: string,
    settings: ListenerUpdate,
  ): Promise<DesktopAgentEventListener> {
    this.#assertAccepting();
    const target = this.#captureActiveAgentTarget(agentInstanceId);
    return this.#queueSessionAction(async () => {
      const { session, instance } = this.#resolveActiveAgentTarget(target);
      this.#requireLiveEvent(session, eventId);
      const existing = instance.eventListeners.find(
        (listener) => listener.eventId === eventId,
      );
      if (existing === undefined) {
        throw new Error(
          `Agent instance '${agentInstanceId}' does not listen to '${eventId}'`,
        );
      }
      const updatedListener: AgentEventListener = {
        ...existing,
        ...(settings.enabled === undefined
          ? {}
          : { enabled: settings.enabled }),
        ...(settings.responseMode === undefined
          ? {}
          : { responseMode: settings.responseMode }),
        ...(settings.messagePrefix === undefined ||
        settings.messagePrefix === null
          ? {}
          : { messagePrefix: settings.messagePrefix }),
        ...(settings.preparedContext === undefined
          ? {}
          : { preparedContext: settings.preparedContext }),
        ...(settings.when === undefined || settings.when === null
          ? {}
          : { when: settings.when }),
        ...(settings.monitorCadence === undefined
          ? {}
          : { monitorCadence: settings.monitorCadence }),
        ...(settings.stateProjection && {
          stateProjection: settings.stateProjection,
        }),
      };
      const listener = { ...updatedListener };
      if (settings.projectSelection !== undefined) {
        if (settings.projectSelection?.length)
          listener.projectSelection = settings.projectSelection;
        else delete listener.projectSelection;
      }
      if (settings.messagePrefix === null) delete listener.messagePrefix;
      if (settings.when === null) delete listener.when;
      await this.#commitLiveEventSession({
        ...session,
        activeAgents: session.activeAgents.map((agent) =>
          agent.id === agentInstanceId
            ? {
                ...agent,
                eventListeners: agent.eventListeners.map((candidate) =>
                  candidate.eventId === eventId ? listener : candidate,
                ),
              }
            : agent,
        ),
      });
      return {
        agentInstanceId,
        agentLabel: instance.label,
        listener,
      };
    });
  }

  #onLiveEventRuntimeEvent(event: LiveEventRuntimeEvent): void {
    this.#logger.debug("Live event runtime event received", { event });
    if (event.type === "diagnostic") {
      this.emit({
        type: "diagnostic",
        level: event.level,
        message: event.message,
      });
      return;
    }
    this.#emitLiveEvents();
  }

  #onSignalEvent(event: SignalRuntimeEvent): void {
    this.#logger.debug("Signal runtime event received", { event });
    if (event.type === "diagnostic") {
      this.emit({
        type: "diagnostic",
        level: event.level,
        message: event.message,
      });
      return;
    }
    if (event.type === "connections.changed") {
      this.#refreshMonitorsOnConnectionChange(event.connections);
    }
    if (event.type === "latest-window.changed") {
      if (event.context === undefined) {
        this.#latestOutputs.delete(event.assignmentId);
      } else {
        this.#latestOutputs.set(event.assignmentId, {
          assignmentId: event.assignmentId,
          producerId: event.context.producerId,
          sequence: event.context.sequence,
          capturedAt: event.context.capturedAt,
          summary: event.context.content.slice(0, 2048),
        });
        while (this.#latestOutputs.size > 100) {
          const oldest = this.#latestOutputs.keys().next().value;
          if (oldest === undefined) break;
          this.#latestOutputs.delete(oldest);
        }
      }
    }
    this.#emitOutputs();
  }

  #outputsState(): DesktopOutputsState {
    const currentByProducer = new Map<string, DesktopOutputConnection>();
    for (const connection of this.#signals.listConnections()) {
      if (connection.status === "disconnected") continue;
      const producerId = connection.producer.producerId;
      const previous = currentByProducer.get(producerId);
      if (
        previous !== undefined &&
        previous.state === "connected" &&
        connection.status !== "connected"
      ) {
        continue;
      }
      currentByProducer.set(producerId, {
        connectionId: connection.connectionId,
        producerId,
        instanceId: connection.producer.instanceId,
        displayName: connection.producer.displayName,
        signalKind: connection.producer.signalKind,
        state: connection.status,
        receiving: [...this.#latestOutputs.values()].some(
          (latest) => latest.producerId === producerId,
        ),
        lastHeartbeatAt: connection.lastHeartbeatAt,
        ...(connection.producer.track === undefined
          ? {}
          : { track: connection.producer.track }),
        ...(connection.producer.device === undefined
          ? {}
          : { device: connection.producer.device }),
      });
    }
    return {
      status: this.#signals.getStatus(),
      connections: [...currentByProducer.values()],
      assignments:
        this.#activeSession()?.activeAgents.flatMap((agent) =>
          agent.outputSubscriptions.map((assignment) => ({
            ...assignment,
            agentInstanceId: agent.id,
          })),
        ) ?? [],
      latest: [...this.#latestOutputs.values()],
      ...(this.#activeAppSessionId === undefined
        ? {}
        : { activeSessionId: this.#activeAppSessionId }),
    };
  }

  #eventsState(): DesktopEventsState {
    const session = this.#activeSession();
    if (session === undefined) {
      return { events: [], monitors: this.#monitorsState() };
    }
    const runtimeStates = new Map(
      (this.#liveEvents?.listStates() ?? []).map((state) => [
        state.definition.id,
        state,
      ]),
    );
    return {
      activeSessionId: session.id,
      monitors: this.#monitorsState(),
      ...(session.scheduledMessages?.length
        ? {
            scheduleStatus: {
              playing: this.#bars.sample?.playing,
              elapsedBars: this.#bars.sample?.elapsedBars,
              lanes: this.#bars.lanes,
              queued: [...this.#pendingSchedules.values()],
              history: [...this.#scheduleHistory],
            },
          }
        : {}),
      decisions: this.options.monitors?.decisions?.list(session.id) ?? [],
      recording: this.options.monitors?.decisions?.recording?.status,
      events: session.liveEvents.map((definition) => {
        const runtime = runtimeStates.get(definition.id);
        return {
          definition,
          resolution: runtime?.resolution ??
            definition.resolution ?? {
              status: "unresolved" as const,
              reason: "not-connected" as const,
            },
          ...(runtime?.latestState === undefined
            ? definition.initialState === undefined
              ? {}
              : { latestState: definition.initialState }
            : { latestState: runtime.latestState }),
          history: [...(runtime?.history ?? [])],
          listeners: session.activeAgents.flatMap((agent) =>
            agent.eventListeners
              .filter((listener) => listener.eventId === definition.id)
              .map((listener) => {
                const preparedContextStatus =
                  this.#liveEvents?.getPreparedContextStatus?.(
                    agent.id,
                    listener,
                  ) ?? {
                    state: "unavailable" as const,
                  };
                return {
                  agentInstanceId: agent.id,
                  agentLabel: agent.label,
                  listener,
                  preparedContextStatus:
                    preparedContextStatus.state === "unavailable"
                      ? preparedContextStatus
                      : preparedContextStatus,
                };
              }),
          ),
        };
      }),
    };
  }

  async #resolveAgentBindings(
    instance: DesktopActiveAgent,
  ): Promise<DesktopActiveAgent> {
    if (instance.config.editScope.includes("session")) {
      return { ...instance, boundTracks: [] };
    }

    const status = connectionStatusSchema.parse(
      await this.#application.getStatus(),
    );
    if (status.state !== "connected") {
      throw Object.assign(
        new Error(
          `Cannot resolve edit scope for agent '${instance.label}' while Ableton is disconnected`,
        ),
        { code: "binding_missing" },
      );
    }
    const snapshot = await this.#application.inspectSession();
    const boundTracks: BoundTrackScope[] = instance.config.editScope.map(
      (selector) => {
        if (selector === "session") {
          throw Object.assign(
            new Error("Session scope cannot be mixed with track selectors"),
            { code: "binding_ambiguous" },
          );
        }
        const matchingTracks = snapshot.tracks.filter(
          (track) => track.name === selector.track.name,
        );
        const track = matchingTracks[selector.track.occurrence];
        if (track === undefined) {
          throw Object.assign(
            new Error(
              `Track selector '${selector.track.name}' occurrence ${selector.track.occurrence} does not match the current Live set`,
            ),
            { code: "binding_missing" },
          );
        }
        return {
          selector,
          projectId: status.liveSetId,
          trackReference: track.reference,
          trackIndex: track.index,
          expectedName: track.name,
        };
      },
    );
    return { ...instance, boundTracks };
  }

  #emitOutputs(): void {
    this.emit({ type: "outputs.changed", outputs: this.#outputsState() });
  }

  #emitLiveEvents(): void {
    this.emit({ type: "events.changed", events: this.#eventsState() });
  }

  #activeSession(): DesktopSession | undefined {
    const sessionId = this.#activeAppSessionId;
    return this.#sessions.find((session) => session.id === sessionId);
  }

  #requireActiveSession(): DesktopSession {
    const session = this.#activeSession();
    if (session === undefined) {
      throw new Error("No active App session");
    }
    return session;
  }

  #requireExpectedActiveSession(productionSessionId: string): DesktopSession {
    if (this.#activeAppSessionId !== productionSessionId) {
      throw new Error(
        `Active App session changed from '${productionSessionId}' to '${this.#activeAppSessionId ?? "none"}' while the operation was queued`,
      );
    }
    const session = this.#sessions.find(({ id }) => id === productionSessionId);
    if (session === undefined) {
      throw new Error(`App session '${productionSessionId}' not found`);
    }
    return session;
  }

  #requireActiveAgent(instanceId: string): DesktopActiveAgent {
    const instance = this.#requireActiveSession().activeAgents.find(
      ({ id }) => id === instanceId,
    );
    if (instance === undefined) {
      throw new Error(`Agent instance '${instanceId}' not found`);
    }
    return instance;
  }

  #requireLiveEvent(
    session: DesktopSession,
    eventId: string,
  ): LiveEventDefinition {
    const definition = session.liveEvents.find(({ id }) => id === eventId);
    if (definition === undefined) {
      throw new Error(`Live event '${eventId}' not found`);
    }
    return definition;
  }

  #requireDefinition(definitionName: string): DesktopAgentDefinition {
    if (this.options.agentCatalog === undefined) {
      throw new Error("Agent definitions are not configured");
    }
    const definition = this.options.agentCatalog.current.definitions.find(
      ({ name }) => name === definitionName,
    );
    if (definition === undefined) {
      throw new Error(`Agent definition '${definitionName}' not found`);
    }
    return definition;
  }

  #publishAutoApprovedAgentIds(): void {
    const activeAgents = this.#activeSession()?.activeAgents ?? [];
    const ids = new Set(
      activeAgents.filter(({ autoApprove }) => autoApprove).map(({ id }) => id),
    );
    const memoryIds = new Set(
      activeAgents
        .filter(({ autoApproveMemory }) => autoApproveMemory)
        .map(({ id }) => id),
    );
    this.options.onAutoApprovedAgentIdsChange?.(ids);
    this.options.onMemoryAutoApprovedAgentIdsChange?.(memoryIds);
  }

  async #replaceActiveProductionSession(
    session: DesktopSession,
  ): Promise<void> {
    this.#sessions = [
      { ...session, updatedAt: new Date().toISOString() },
      ...this.#sessions.filter(({ id }) => id !== session.id),
    ];
    await this.#persistSessions();
  }

  async #replaceActiveProductionSessionStrict(
    session: DesktopSession,
  ): Promise<void> {
    const expected = this.#requireExpectedActiveSession(session.id);
    await this.#replaceStoredAppSessionStrict(expected, session);
  }

  async #replaceStoredAppSessionStrict(
    expected: DesktopSession,
    replacement: DesktopSession,
  ): Promise<void> {
    if (replacement.id !== expected.id) {
      throw new Error(
        `Cannot replace App session '${expected.id}' with '${replacement.id}'`,
      );
    }
    const index = this.#sessions.findIndex(({ id }) => id === expected.id);
    if (index === -1) {
      throw new Error(`App session '${expected.id}' not found`);
    }
    if (this.#sessions[index] !== expected) {
      throw new Error(
        `App session '${expected.id}' changed while the operation was preparing`,
      );
    }
    const committed = {
      ...replacement,
      updatedAt: new Date().toISOString(),
    };
    const sessions = [
      committed,
      ...this.#sessions.filter((_, candidateIndex) => candidateIndex !== index),
    ];
    await this.options.sessionStore.save(
      sessions.filter(({ id }) => !this.#ephemeralSessionIds.has(id)),
    );
    this.#sessions = sessions;
    this.emit({
      type: "sessions.changed",
      sessions,
      ...(this.#activeAppSessionId === undefined
        ? {}
        : { activeSessionId: this.#activeAppSessionId }),
    });
  }

  async #commitLiveEventSession(session: DesktopSession): Promise<void> {
    await this.#replaceActiveProductionSessionStrict(session);
    this.#bindActiveOutputAssignments();
  }

  async #replaceAgent(
    session: DesktopSession,
    instance: DesktopActiveAgent,
  ): Promise<void> {
    await this.#replaceActiveProductionSession({
      ...session,
      activeAgents: session.activeAgents.map((candidate) =>
        candidate.id === instance.id ? instance : candidate,
      ),
    });
  }

  async #setAgentLifecycle(
    target: ActiveAgentTarget,
    lifecycle: DesktopActiveAgent["lifecycle"],
  ): Promise<DesktopActiveAgent> {
    return this.#queueActiveAgentAction(
      target,
      async ({ session, instance }) => {
        const updated = { ...instance, lifecycle };
        await this.#replaceAgent(session, updated);
        this.emit({
          type: "agent.instance_changed",
          instance: updated,
          change: "lifecycle",
        });
        return updated;
      },
    );
  }

  async #beginManagedTurn(
    target: ActiveAgentTarget,
    run: () => Promise<string>,
    validate?: (instance: DesktopActiveAgent) => void,
    messageId = randomUUID(),
  ): Promise<AutomationAcceptance> {
    const turn: ActiveTurn = {
      messageId,
      assistantMessageId: randomUUID(),
      cancelRequested: false,
    };
    const instance = await this.#queueActiveAgentAction(
      target,
      async ({ session, instance }) => {
        validate?.(instance);
        if (this.#managedTurns.has(target.agentInstanceId)) {
          throw new Error(
            `Agent instance '${target.agentInstanceId}' already in progress`,
          );
        }
        this.#managedTurns.set(target.agentInstanceId, turn);
        const busy = { ...instance, lifecycle: "busy" as const };
        await this.#replaceAgent(session, busy);
        this.emit({
          type: "agent.instance_changed",
          instance: busy,
          change: "lifecycle",
        });
        return busy;
      },
    );
    const attribution =
      instance.sdkSessionId === undefined
        ? { agentInstanceId: target.agentInstanceId }
        : {
            agentInstanceId: target.agentInstanceId,
            sdkSessionId: instance.sdkSessionId,
          };
    if (instance.sdkSessionId !== undefined)
      turn.sdkSessionId = instance.sdkSessionId;
    this.emit({
      type: "operation.changed",
      operation: {
        id: messageId,
        label: `Agent turn (${instance.label})`,
        status: "running",
        warnings: [],
        changed: [],
        unchanged: [],
        retryable: false,
        undoable: false,
        timestamp: Date.now(),
      },
      ...attribution,
    });
    void (async () => {
      try {
        await run();
        this.emit({
          type: "operation.changed",
          operation: {
            id: messageId,
            label: `Agent turn (${instance.label})`,
            status: "completed",
            detail: "The agent finished this turn.",
            warnings: [],
            changed: [],
            unchanged: [],
            retryable: false,
            undoable: false,
            timestamp: Date.now(),
          },
          ...attribution,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emit({
          type: "operation.changed",
          operation: {
            id: messageId,
            label: `Agent turn (${instance.label})`,
            status: turn.cancelRequested ? "cancelled" : "failed",
            detail: turn.cancelRequested ? "Cancelled by you." : message,
            warnings: turn.cancelRequested ? [] : [message],
            changed: [],
            unchanged: [],
            retryable: false,
            undoable: false,
            timestamp: Date.now(),
          },
          ...attribution,
        });
        if (!turn.cancelRequested) {
          this.emit({ type: "diagnostic", level: "error", message });
        }
      } finally {
        this.#managedTurnCleanup.add(target.agentInstanceId);
        this.#managedTurns.delete(target.agentInstanceId);
        try {
          await this.#setAgentLifecycle(target, "ready");
        } catch {
          // The instance may have been removed or its session switched.
        } finally {
          this.#managedTurnCleanup.delete(target.agentInstanceId);
          this.#drainSchedule(target.agentInstanceId);
        }
      }
    })();
    return {
      accepted: true,
      messageId,
      ...(instance.sdkSessionId === undefined
        ? {}
        : {
            turn: {
              assistantMessageId: turn.assistantMessageId,
              target: {
                appSessionId: target.productionSessionId,
                agentInstanceId: target.agentInstanceId,
                sdkSessionId: instance.sdkSessionId,
              },
            },
          }),
    };
  }

  #selectedAgent(
    session: DesktopSession | undefined,
  ): DesktopActiveAgent | undefined {
    return session?.activeAgents.find(
      ({ id }) => id === session.selectedAgentInstanceId,
    );
  }

  #selectedSdkSessionId(
    session: DesktopSession | undefined,
  ): string | undefined {
    return (
      this.#selectedAgent(session)?.sdkSessionId ??
      (session === undefined ? undefined : this.#sdkSessionIds.get(session.id))
    );
  }

  #clearRuntimeAssignments(): void {
    this.#signals.setActiveAgentInstances([]);
    this.#liveEvents?.setActiveAgentInstances([]);
    for (const assignment of this.#signals.listAssignments()) {
      this.#signals.removeAssignment(assignment.assignmentId);
    }
  }

  #bindActiveOutputAssignments(): void {
    this.#clearRuntimeAssignments();
    const session = this.#activeSession();
    this.#bindSchedules(session);
    this.options.monitors?.decisions?.bind(
      session?.id,
      session?.liveSetId,
      session?.activeAgents.map((agent) => agent.id) ?? [],
    );
    if (session === undefined) {
      this.#liveEvents?.setConfiguration([], []);
      this.#emitOutputs();
      this.#emitLiveEvents();
      return;
    }
    const activeAgentIds = session.activeAgents.map(({ id }) => id);
    for (const agent of session.activeAgents) {
      for (const saved of agent.decisionAgents ?? [])
        this.options.monitors?.decisions?.restore(
          {
            sessionId: session.id,
            liveSetId: session.liveSetId,
            agentId: agent.id,
          },
          this.#preferences.approvalPolicy === "never"
            ? { ...saved, approvedLiveSetId: undefined }
            : saved,
        );
    }
    this.#signals.setActiveAgentInstances(activeAgentIds);
    this.#liveEvents?.setActiveAgentInstances(activeAgentIds);
    this.#liveEvents?.setConfiguration(
      session.liveEvents,
      session.activeAgents.flatMap((agent) =>
        agent.eventListeners.map((listener) => ({
          agentInstanceId: agent.id,
          listener,
        })),
      ),
    );
    const activeAssignmentIds = new Set(
      session.activeAgents.flatMap((agent) =>
        agent.outputSubscriptions.map(({ assignmentId }) => assignmentId),
      ),
    );
    for (const assignmentId of this.#latestOutputs.keys()) {
      if (!activeAssignmentIds.has(assignmentId)) {
        this.#latestOutputs.delete(assignmentId);
      }
    }
    for (const agent of session.activeAgents) {
      for (const assignment of agent.outputSubscriptions) {
        this.#signals.upsertAssignment({
          ...assignment,
          consumer: { kind: "agent-instance", id: agent.id },
        });
      }
    }
    this.#emitOutputs();
    this.#emitLiveEvents();
  }

  async #withSuspendedSignals<T>(action: () => Promise<T>): Promise<T> {
    this.#clearRuntimeAssignments();
    try {
      const result = await action();
      this.#bindActiveOutputAssignments();
      return result;
    } catch (error) {
      this.#bindActiveOutputAssignments();
      throw error;
    }
  }

  async #replaceOutputAssignments(
    session: DesktopSession,
    instance: DesktopActiveAgent,
    outputAssignments: OutputSubscription[],
  ): Promise<void> {
    await this.#replaceActiveProductionSession({
      ...session,
      activeAgents: session.activeAgents.map((agent) =>
        agent.id === instance.id
          ? { ...agent, outputSubscriptions: outputAssignments }
          : agent,
      ),
      ...(session.selectedAgentInstanceId === instance.id
        ? { outputAssignments }
        : {}),
    });
    this.#bindActiveOutputAssignments();
  }

  async #updateOutputAssignment(
    session: DesktopSession,
    instance: DesktopActiveAgent,
    assignment: OutputSubscription,
  ): Promise<void> {
    await this.#replaceOutputAssignments(session, instance, [
      assignment,
      ...instance.outputSubscriptions.filter(
        (item) => item.producerId !== assignment.producerId,
      ),
    ]);
  }

  async #editOutput(
    agentInstanceId: string,
    producerId: string,
    update: Partial<
      Pick<
        OutputSubscription,
        "enabled" | "deliveryMode" | "usageInstruction" | "processingPolicyIds"
      >
    >,
  ): Promise<DesktopOutputAssignment> {
    const target = this.#captureActiveAgentTarget(agentInstanceId);
    return this.#queueActiveAgentAction(
      target,
      async ({ session, instance }) => {
        const assignment = instance.outputSubscriptions.find(
          (item) => item.producerId === producerId,
        );
        if (assignment === undefined) throw new Error("Output is not assigned");
        const updated = { ...assignment, ...update };
        await this.#updateOutputAssignment(session, instance, updated);
        return { ...updated, agentInstanceId };
      },
    );
  }

  #assertAccepting(allowPendingTransition = false): void {
    if (!this.#acceptingActions) {
      throw new Error("Desktop service is not accepting actions");
    }
    if (
      !allowPendingTransition &&
      (this.#pendingLiveSetTransition !== undefined ||
        this.#transitionCommitting)
    ) {
      throw new Error("A Live Set transition decision is required");
    }
  }

  #assertSendAvailable(): void {
    if (!this.#acceptingActions) {
      throw new Error("Desktop service is not accepting actions");
    }
    if (this.#pendingLiveSetTransition !== undefined) {
      throw new Error("A Live Set transition decision is required");
    }
  }
}
