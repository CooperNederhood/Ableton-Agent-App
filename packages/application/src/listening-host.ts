import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  sanitizePersistedText,
  sanitizeTelemetryAttributes,
} from "@ableton-agent/observability";
import { METRIC_CONTINUOUS_LISTENING_CAPABILITY } from "@ableton-agent/protocol";
import {
  decisionOperationSchema,
  decisionOperationResultSchema,
  listeningOperationParamsSchema,
  listeningOperationResultSchema,
  listeningJobSchema,
  type ListeningOperationParams,
  type ListeningOperationResult,
  type ListeningJobView,
  type MonitoringView,
  type DecisionOperation,
  type DecisionResult,
  type ListeningHostParams,
} from "@ableton-agent/tools";
import type {
  CopilotAgentServiceOptions,
  ListeningExecutionContext,
} from "./index.js";
import {
  ListeningCoordinator,
  ListeningFailure,
  awaitListeningBoundary,
  listeningLimits,
  listeningFailureFact as fact,
  recordListeningAttemptFailure,
  type ListeningCoordinatorOptions,
  type ListeningJob,
  type ListeningOwner,
  type ListeningRequest,
} from "./listening-coordinator.js";

type ListenerViews = Extract<
  ListeningOperationResult,
  { action: "inspect-listeners" }
>;
type SessionTarget = Extract<
  ListeningOperationParams,
  { action: "play-session-and-listen" }
>["target"];
type ArrangementSources = NonNullable<
  Extract<
    ListeningOperationParams,
    { action: "play-arrangement-and-listen" }
  >["sources"]
>;
type CaptureParams = Extract<
  ListeningOperationParams,
  {
    action:
      | "play-session-and-listen"
      | "play-scene-and-listen"
      | "play-arrangement-and-listen"
      | "start-monitoring";
  }
>;

/** Shared, open-ended per-device pattern monitors armed by agents or the app. */
export interface ListeningMonitoringPort {
  arm(
    request: {
      readonly listenerIds: readonly string[];
      readonly expectedDevices?: ReadonlyMap<string, string>;
      readonly consumerId?: string;
      readonly maxWindowBars?: 1 | 2 | 4 | 8 | undefined;
      readonly maxBars?: number | undefined;
    },
    context: ListeningExecutionContext,
  ): Promise<MonitoringView>;
  read(options?: {
    readonly afterSequence?: number | undefined;
    readonly waitMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<MonitoringView>;
  disarm(
    listenerIds: readonly string[] | undefined,
    context: ListeningExecutionContext,
    consumerId?: string,
  ): Promise<MonitoringView>;
}

export interface ListeningHostOptions extends Pick<
  ListeningCoordinatorOptions,
  "services" | "telemetry" | "now" | "createId" | "onChange"
> {
  readonly resolveOwner: (
    context: ListeningExecutionContext,
  ) => Promise<ListeningOwner>;
  readonly inspectListeners: (
    context: ListeningExecutionContext,
    tracks?: readonly ArrangementSources[number]["track"][],
  ) => Promise<ListenerViews>;
  readonly addListener?: (
    track: Extract<
      ListeningOperationParams,
      { action: "add-listener" }
    >["track"],
    context: ListeningExecutionContext,
    additional?: boolean,
  ) => Promise<Extract<ListeningOperationResult, { action: "add-listener" }>>;
  readonly resolveSessionTarget: (
    target: SessionTarget,
    context: ListeningExecutionContext,
    options?: { readonly resolveBlankClipName: boolean },
  ) => Promise<{
    clipReference: string;
    trackReference: string;
    target?: NonNullable<
      Extract<ListeningRequest, { mode: "session" }>["target"]
    >;
  }>;
  readonly resolveArrangementRange?: (
    sources: ArrangementSources,
    context: ListeningExecutionContext,
  ) => Promise<{ startBeat: number; endBeat: number }>;
  readonly monitoring?: ListeningMonitoringPort;
  readonly decisions?: (
    request: DecisionOperation,
    context: ListeningExecutionContext,
  ) => Promise<DecisionResult>;
}

function isDecisionOperation(
  input: ListeningHostParams,
): input is DecisionOperation {
  return decisionOperationSchema.options.some(
    ({ shape }) => shape.action.value === input.action,
  );
}

const cursorSchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  agentId: z.string().min(1).max(256),
  passId: z.string().min(1).max(256),
});

function schemaRejectionFacts(error: z.ZodError, input: unknown) {
  return [
    fact("schemaIssueCount", error.issues.length, 0),
    ...error.issues.slice(0, 7).flatMap((issue, index) => {
      let actual = input;
      for (const part of issue.path) {
        actual =
          actual !== null &&
          typeof actual === "object" &&
          typeof part !== "symbol" &&
          Object.hasOwn(actual, part)
            ? (actual as Record<string | number, unknown>)[part]
            : undefined;
      }
      const expected =
        issue.code === "too_big"
          ? issue.maximum
          : issue.code === "too_small"
            ? issue.minimum
            : issue.code === "invalid_type"
              ? issue.expected
              : undefined;
      return [
        fact(`issue.${index}.code`, issue.code),
        fact(`issue.${index}.path`, issue.path.map(String).join(".")),
        fact(
          `issue.${index}.value`,
          Array.isArray(actual) ? actual.length : actual,
          typeof expected === "bigint" ? undefined : expected,
          issue.code === "too_big"
            ? "at-most"
            : issue.code === "too_small"
              ? "at-least"
              : "matches",
        ),
      ];
    }),
  ];
}

function publicJob(job: ListeningJob) {
  return {
    passId: job.passId,
    stage: job.stage,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    durationMs: job.durationMs,
    ...(job.captureProgress === undefined
      ? {}
      : { captureProgress: job.captureProgress }),
    contextIds: [...job.contextIds],
    ...(job.metricResults === undefined
      ? {}
      : {
          metricResults: job.metricResults.map((result) =>
            structuredClone(result),
          ),
        }),
    ...(job.session === undefined ? {} : { session: job.session }),
    ...(job.cleanupPolicy === undefined
      ? {}
      : { cleanupPolicy: job.cleanupPolicy }),
    ...(job.error === undefined ? {} : { error: job.error }),
    ...(job.failureEvidence === undefined
      ? {}
      : { failureEvidence: job.failureEvidence }),
  };
}

/** One coordinator/transport owner per host, with caller-scoped typed queries. */
export function createListeningHost(options: ListeningHostOptions): Required<
  Pick<CopilotAgentServiceOptions, "executeListeningOperation">
> & {
  resolveListeningOperation(
    input: ListeningHostParams,
    context: ListeningExecutionContext,
  ): Promise<ListeningHostParams>;
  waitForListeningPass(
    passId: string,
    context: ListeningExecutionContext,
  ): Promise<ListeningJobView>;
  shutdown(): Promise<void>;
} {
  const resolveListeners = async (
    params: CaptureParams,
    context: ListeningExecutionContext,
  ): Promise<{ listenerId: string; deviceReference?: string }[]> => {
    const sources =
      params.action === "play-session-and-listen"
        ? [
            {
              track: params.target.track,
              listenerDeviceReference: params.listenerDeviceReference,
            },
          ]
        : params.sources;
    if (sources === undefined)
      return params.listenerIds!.map((listenerId) => ({ listenerId }));
    if (
      params.listenerIds !== undefined &&
      params.listenerIds.length !== sources.length
    )
      throw new ListeningFailure(
        "listener_source_mismatch",
        "Each selected source must have exactly one corresponding listener",
      );
    const inventory = listeningOperationResultSchema.parse(
      await awaitListeningBoundary(
        options.inspectListeners(
          context,
          sources.map(({ track }) => track),
        ),
        context.signal,
      ),
    );
    if (inventory.action !== "inspect-listeners")
      throw new ListeningFailure(
        "invalid_result",
        "Listener inspection returned a mismatched action",
      );
    if (inventory.truncated)
      throw new ListeningFailure(
        "listener_selection_incomplete",
        "Listener inventory is incomplete; no automatic selection is safe",
      );
    return sources.map((source, index) => {
      const selectedId = params.listenerIds?.[index];
      const candidates = inventory.listeners.filter(
        (listener) =>
          listener.trackReference === source.track.expectedReference &&
          listener.capabilities.includes(
            METRIC_CONTINUOUS_LISTENING_CAPABILITY,
          ) &&
          !listener.limitations.includes("listener_not_idle") &&
          !(
            (params.action === "play-session-and-listen" ||
              params.action === "play-scene-and-listen") &&
            listener.limitations.includes("session_mode_unsupported")
          ) &&
          (selectedId === undefined || listener.listenerId === selectedId) &&
          (source.listenerDeviceReference === undefined ||
            listener.deviceReference === source.listenerDeviceReference),
      );
      const trackName = sanitizePersistedText(source.track.expectedName).slice(
        0,
        128,
      );
      if (candidates.length === 0)
        throw new ListeningFailure(
          "listener_not_found",
          `No listener is available on track ${trackName}. For a regular audio or instrument track, use add-listener with its inspected track identity.`,
        );
      if (candidates.length > 1)
        throw new ListeningFailure(
          "ambiguous_listener",
          `Found ${candidates.length} listeners on track ${trackName}. Specify listenerDeviceReference to choose one.`,
        );
      return candidates[0]!;
    });
  };
  const resolveListeningOperation = async (
    input: ListeningHostParams,
    context: ListeningExecutionContext,
  ): Promise<ListeningHostParams> => {
    context.signal?.throwIfAborted();
    if (isDecisionOperation(input)) return decisionOperationSchema.parse(input);
    const startedAt = (options.now ?? Date.now)();
    let cause = context.trace.causationId;
    const emit = (
      stage:
        | "queued"
        | "started"
        | "progress"
        | "completed"
        | "failed"
        | "cancelled",
      attributes = {},
    ) => {
      const id = randomUUID();
      const now = (options.now ?? Date.now)();
      options.telemetry?.enqueue({
        version: 2,
        id,
        occurredAt: new Date(now).toISOString(),
        name: `listening.source-resolution.${stage}`,
        source: "listening-host",
        level: stage === "failed" ? "error" : "info",
        stage,
        durationMs: Math.max(0, now - startedAt),
        sessionId: sanitizePersistedText(context.sessionId),
        activeAgentId: sanitizePersistedText(context.agentId),
        correlationId: sanitizePersistedText(context.trace.correlationId),
        causationId: sanitizePersistedText(cause),
        trace: { traceId: context.trace.traceId, spanId: id },
        outcome:
          stage === "failed"
            ? "failure"
            : stage === "cancelled"
              ? "cancelled"
              : stage === "completed"
                ? "success"
                : "unknown",
        attributes: sanitizeTelemetryAttributes(attributes),
      });
      cause = id;
    };
    emit("queued");
    emit("started");
    try {
      const params = listeningOperationParamsSchema.parse(input);
      emit("progress", { phase: "resolving-exact-capture-scope" });
      if (params.action === "start-monitoring") {
        const selected = await resolveListeners(params, context);
        emit("completed", { listenerCount: selected.length });
        return listeningOperationParamsSchema.parse({
          ...params,
          listenerIds: selected.map(({ listenerId }) => listenerId),
          sources: params.sources.map((source, index) => ({
            ...source,
            listenerDeviceReference: selected[index]!.deviceReference,
          })),
        });
      }
      if (
        params.action !== "play-session-and-listen" &&
        params.action !== "play-scene-and-listen" &&
        params.action !== "play-arrangement-and-listen"
      ) {
        emit("completed");
        return params;
      }
      if (context.actorKind === "application")
        throw new ListeningFailure(
          "permission_denied",
          "Playback listening requires an initiating agent owner",
        );
      const sessionTarget =
        params.action === "play-session-and-listen"
          ? await awaitListeningBoundary(
              options.resolveSessionTarget(params.target, context, {
                resolveBlankClipName: true,
              }),
              context.signal,
            )
          : undefined;
      const ids =
        params.action === "play-session-and-listen" &&
        params.listenerIds !== undefined &&
        params.listenerDeviceReference === undefined
          ? params.listenerIds
          : (await resolveListeners(params, context)).map(
              ({ listenerId }) => listenerId,
            );
      const range =
        params.action === "play-arrangement-and-listen" &&
        (params.startBeat === undefined || params.endBeat === undefined)
          ? await awaitListeningBoundary(
              options.resolveArrangementRange?.(params.sources!, context) ??
                Promise.reject(
                  new ListeningFailure(
                    "arrangement_range_unavailable",
                    "Typed Arrangement clip inspection is unavailable; provide inspected explicit bounds",
                  ),
                ),
              context.signal,
            )
          : {};
      context.signal?.throwIfAborted();
      const result = listeningOperationParamsSchema.parse({
        ...params,
        ...(sessionTarget?.target === undefined
          ? {}
          : { target: sessionTarget.target }),
        listenerIds: ids,
        ...range,
      });
      emit("completed", { listenerCount: ids.length });
      return result;
    } catch (error) {
      emit(context.signal?.aborted ? "cancelled" : "failed", { error });
      throw error;
    }
  };
  const jobs = new Map<string, ListeningJob>();
  const coordinator = new ListeningCoordinator({
    ...options,
    onChange: (job) => {
      jobs.set(job.passId, job);
      while (jobs.size > listeningLimits.maxJobs) {
        const oldest = [...jobs].find(([, item]) =>
          [
            "completed",
            "partial",
            "failed",
            "cancelled",
            "interrupted",
          ].includes(item.stage),
        );
        if (oldest === undefined) {
          throw new ListeningFailure(
            "quota_exceeded",
            "Listening job inventory is full",
            {
              checkId: "application.host.inventory-quota",
              facts: [
                fact("jobCount", jobs.size, listeningLimits.maxJobs, "at-most"),
                fact("evictableJobCount", 0, 1, "at-least"),
              ],
            },
          );
        }
        jobs.delete(oldest[0]);
      }
      options.onChange?.(structuredClone(job));
    },
  });
  const owned = (passId: string, context: ListeningExecutionContext) => {
    const job = jobs.get(passId);
    if (
      job === undefined ||
      job.owner.sessionId !== context.sessionId ||
      job.owner.agentId !== context.agentId
    ) {
      throw new ListeningFailure(
        "permission_denied",
        "No listening pass belongs to the invoking App session and agent",
        {
          checkId: "application.host.pass-owner",
          facts: [
            fact("passExists", job !== undefined, true),
            fact(
              "sessionMatches",
              job?.owner.sessionId === context.sessionId,
              true,
            ),
            fact("agentMatches", job?.owner.agentId === context.agentId, true),
          ],
        },
      );
    }
    return job;
  };
  return {
    resolveListeningOperation,
    executeListeningOperation: async (input, context) => {
      const startedAt = (options.now ?? Date.now)();
      let schemaInput: unknown = input;
      let checkId = "application.host.input-schema";
      let coordinatorAdmission = false;
      try {
        if (isDecisionOperation(input)) {
          const params = decisionOperationSchema.parse(input);
          checkId = `application.host.${params.action}`;
          context.signal?.throwIfAborted();
          if (!options.decisions)
            throw new ListeningFailure(
              "unsupported_capability",
              "Decision agent runtime unavailable",
            );
          const result = await options.decisions(params, context);
          checkId = "application.host.result-schema";
          schemaInput = { ...result, action: params.action };
          return decisionOperationResultSchema.parse(schemaInput);
        }
        const params = listeningOperationParamsSchema.parse(input);
        checkId = `application.host.${params.action}`;
        let result: ListeningOperationResult;
        if (params.action === "inspect-listeners") {
          result = await options.inspectListeners(context);
        } else if (params.action === "add-listener") {
          if (!options.addListener)
            throw new ListeningFailure(
              "unsupported_capability",
              "Listener placement is unavailable",
            );
          result = await options.addListener(
            params.track,
            context,
            params.additional,
          );
        } else if (params.action === "list-passes") {
          const available = [...jobs.values()]
            .filter(
              ({ owner }) =>
                owner.sessionId === context.sessionId &&
                owner.agentId === context.agentId,
            )
            .reverse();
          let offset = 0;
          if (params.cursor !== undefined) {
            let cursor: z.infer<typeof cursorSchema>;
            try {
              if (!/^[A-Za-z0-9_-]+$/.test(params.cursor)) {
                throw new Error("Invalid cursor encoding");
              }
              cursor = cursorSchema.parse(
                JSON.parse(
                  Buffer.from(params.cursor, "base64url").toString("utf8"),
                ),
              );
            } catch (cause) {
              throw new ListeningFailure(
                "invalid_params",
                `Invalid listening cursor: ${cause instanceof Error ? cause.name : "invalid value"}`,
                {
                  checkId: "application.host.cursor-schema",
                  facts: [
                    fact("cursorLength", params.cursor.length, 2048, "at-most"),
                    fact("validCursor", false, true),
                  ],
                },
              );
            }
            if (
              cursor.sessionId !== context.sessionId ||
              cursor.agentId !== context.agentId
            ) {
              throw new ListeningFailure(
                "permission_denied",
                "Listening cursor belongs to another session or agent",
                {
                  checkId: "application.host.cursor-owner",
                  facts: [
                    fact(
                      "sessionMatches",
                      cursor.sessionId === context.sessionId,
                      true,
                    ),
                    fact(
                      "agentMatches",
                      cursor.agentId === context.agentId,
                      true,
                    ),
                  ],
                },
              );
            }
            const index = available.findIndex(
              ({ passId }) => passId === cursor.passId,
            );
            if (index < 0) {
              throw new ListeningFailure(
                "stale_reference",
                "Listening cursor has expired; restart the query",
                {
                  checkId: "application.host.cursor-present",
                  facts: [fact("cursorIndex", index, 0, "at-least")],
                },
              );
            }
            offset = index + 1;
          }
          const page = available.slice(offset, offset + params.limit);
          const last = page.at(-1);
          result = {
            action: params.action,
            jobs: page.map(publicJob),
            ...(last === undefined || offset + page.length >= available.length
              ? {}
              : {
                  nextCursor: Buffer.from(
                    JSON.stringify({
                      sessionId: context.sessionId,
                      agentId: context.agentId,
                      passId: last.passId,
                    }),
                  ).toString("base64url"),
                }),
          };
        } else if (
          params.action === "start-monitoring" ||
          params.action === "get-monitoring" ||
          params.action === "stop-monitoring"
        ) {
          if (options.monitoring === undefined)
            throw new ListeningFailure(
              "monitoring_unavailable",
              "Monitoring is not available in this runtime",
            );
          await awaitListeningBoundary(
            options.resolveOwner(context),
            context.signal,
          );
          if (params.action === "start-monitoring") {
            const { listenerIds, sources } = params;
            const selected =
              listenerIds?.length === sources.length &&
              sources.every((source) => source.listenerDeviceReference)
                ? listenerIds.map((listenerId, index) => ({
                    listenerId,
                    deviceReference: sources[index]!.listenerDeviceReference,
                  }))
                : await resolveListeners(params, context);
            result = {
              action: params.action,
              monitoring: await options.monitoring.arm(
                {
                  listenerIds: selected.map(({ listenerId }) => listenerId),
                  expectedDevices: new Map(
                    selected.map(({ listenerId, deviceReference }) => [
                      listenerId,
                      deviceReference!,
                    ]),
                  ),
                  maxWindowBars: params.maxWindowBars,
                  maxBars: params.maxBars,
                },
                context,
              ),
            };
          } else if (params.action === "get-monitoring") {
            result = {
              action: params.action,
              monitoring: await options.monitoring.read({
                afterSequence: params.afterSequence,
                waitMs: params.waitMs,
                signal: context.signal,
              }),
            };
          } else {
            result = {
              action: params.action,
              monitoring: await options.monitoring.disarm(
                params.listenerIds,
                context,
              ),
            };
          }
        } else if (params.action === "get-pass" || params.action === "cancel") {
          const job = owned(params.passId, context);
          result = {
            action: params.action,
            job: publicJob(
              params.action === "cancel"
                ? await coordinator.cancel(params.passId, job.owner)
                : coordinator.get(params.passId, job.owner),
            ),
          };
        } else {
          if (context.signal?.aborted) {
            const error = new Error("Listening invocation was cancelled");
            error.name = "AbortError";
            throw error;
          }
          if (context.actorKind === "application") {
            throw new ListeningFailure(
              "permission_denied",
              "Playback listening requires an initiating agent owner",
              {
                checkId: "application.host.initiating-agent",
                facts: [fact("actorKind", context.actorKind, "agent")],
              },
            );
          }
          if (
            params.listenerIds === undefined ||
            (params.action === "play-arrangement-and-listen" &&
              (params.startBeat === undefined || params.endBeat === undefined))
          )
            throw new ListeningFailure(
              "unresolved_capture_scope",
              "Capture listener identities and range must be resolved before approval",
            );
          if (
            ((params.action === "play-arrangement-and-listen" ||
              params.action === "play-scene-and-listen") &&
              params.sources !== undefined) ||
            (params.action === "play-session-and-listen" &&
              params.listenerDeviceReference !== undefined)
          )
            await resolveListeningOperation(params, context);
          checkId = "application.host.resolve-owner";
          const owner = await awaitListeningBoundary(
            options.resolveOwner(context),
            context.signal,
          );
          if (context.signal?.aborted) {
            const error = new Error("Listening invocation was cancelled");
            error.name = "AbortError";
            throw error;
          }
          if (
            owner.sessionId !== context.sessionId ||
            owner.agentId !== context.agentId
          ) {
            throw new ListeningFailure(
              "permission_denied",
              "Listening owner differs from the invoking session and agent",
              {
                checkId: "application.host.resolved-owner",
                facts: [
                  fact("sessionId", owner.sessionId, context.sessionId),
                  fact("agentId", owner.agentId, context.agentId),
                ],
              },
            );
          }
          // Resolve the Session target before admission, without manufacturing a pass.
          checkId = "application.host.session-target";
          const sessionTarget =
            params.action === "play-session-and-listen"
              ? await awaitListeningBoundary(
                  options.resolveSessionTarget(params.target, context),
                  context.signal,
                )
              : undefined;
          coordinatorAdmission = true;
          const job =
            params.action === "play-scene-and-listen"
              ? coordinator.start(
                  {
                    mode: "scene",
                    scene: params.scene,
                    startBeat: 0,
                    endBeat: params.durationBeats,
                    listenerIds: params.listenerIds,
                    maximumDurationMs: params.maximumDurationMs,
                  },
                  owner,
                  context.trace,
                  context.signal,
                )
              : params.action === "play-arrangement-and-listen"
                ? coordinator.start(
                    {
                      mode: "arrangement",
                      listenerIds: params.listenerIds,
                      startBeat: params.startBeat!,
                      endBeat: params.endBeat!,
                      maximumDurationMs: params.maximumDurationMs,
                    },
                    owner,
                    context.trace,
                    context.signal,
                  )
                : coordinator.start(
                    {
                      mode: "session",
                      listenerIds: params.listenerIds,
                      ...sessionTarget!,
                      ...(params.durationBeats === undefined
                        ? {}
                        : { durationBeats: params.durationBeats }),
                      maximumDurationMs: params.maximumDurationMs,
                    },
                    owner,
                    context.trace,
                    context.signal,
                  );
          result = { action: params.action, job: publicJob(job) };
          coordinatorAdmission = false;
        }
        checkId = "application.host.result-schema";
        schemaInput = result;
        const parsed = listeningOperationResultSchema.parse(result);
        if (parsed.action !== params.action) {
          throw new ListeningFailure(
            "invalid_result",
            "Listening host returned a mismatched action",
            {
              checkId: "application.host.result-action",
              facts: [fact("action", parsed.action, params.action)],
            },
          );
        }
        // Coordinator jobs have already been sanitized, including structured
        // evidence. Inspection is the other service-owned public boundary.
        if (parsed.action !== "inspect-listeners") return parsed;
        const sanitize = (value: unknown): unknown => {
          if (typeof value === "string") return sanitizePersistedText(value);
          if (Array.isArray(value)) return value.map(sanitize);
          if (value !== null && typeof value === "object") {
            return Object.fromEntries(
              Object.entries(value)
                .filter(([, item]) => item !== undefined)
                .map(([key, item]) => [key, sanitize(item)]),
            );
          }
          return value;
        };
        return listeningOperationResultSchema.parse(sanitize(parsed));
      } catch (error) {
        if (!coordinatorAdmission)
          recordListeningAttemptFailure(
            options,
            error,
            context,
            context.trace,
            startedAt,
            {
              checkId,
              facts:
                error instanceof z.ZodError
                  ? schemaRejectionFacts(error, schemaInput)
                  : [],
            },
          );
        throw error;
      }
    },
    waitForListeningPass: async (passId, context) => {
      const startedAt = (options.now ?? Date.now)();
      try {
        const job = owned(passId, context);
        return listeningJobSchema.parse(
          publicJob(await coordinator.wait(passId, job.owner)),
        );
      } catch (error) {
        recordListeningAttemptFailure(
          options,
          error,
          context,
          context.trace,
          startedAt,
        );
        throw error;
      }
    },
    shutdown: () => coordinator.shutdown(),
  };
}
