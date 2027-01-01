import { randomUUID } from "node:crypto";
import type {
  ListeningExecutionContext,
  ListeningMonitoringPort,
} from "@ableton-agent/application";
import type { NonBlockingObservabilityRecorder } from "@ableton-agent/observability";
import {
  MAX_NATIVE_METRIC_LAUNCH_WAIT_MS,
  MonitoringObserver,
  readListeningFailureEvidence,
  type ListeningMusicalAlignment,
  type MonitoringEpisode,
} from "@ableton-agent/protocol";
import { recordSignalTelemetry } from "@ableton-agent/signal-routing";
import type { MetricRecordStagedSink } from "./metric-record-ingestion.js";
import {
  createMonitoringStreamSink,
  MONITORING_MATCH_THRESHOLD,
  monitoringBarDistance,
  monitoringPatternBar,
  summarizeMonitoringPattern,
  type MonitoringBarFeatures,
  type MonitoringBarReport,
  type MonitoringPatternListen,
} from "./monitoring-stream.js";

export type MonitoringView = Awaited<
  ReturnType<ListeningMonitoringPort["read"]>
>;
type ViewEpisode = MonitoringView["episodes"][number]["episode"];
type MonitoringStatus = MonitoringView["status"];

export interface MonitoringPassPlan {
  readonly liveSetId?: string;
  readonly startBeat: number;
  readonly endBeat: number;
  readonly alignment: ListeningMusicalAlignment;
  readonly tracks: readonly {
    readonly listenerId: string;
    readonly trackReference: string;
    readonly deviceReference: string;
  }[];
}

export interface MonitoringPassHandle {
  readonly result: Promise<unknown>;
  readonly nativeLaunch: Promise<void>;
  disarm(): Promise<void>;
}

/** One new episode on one monitored track, pushed to subscribers as it seals. */
export interface MonitoringUpdate {
  readonly report?: MonitoringBarReport;
  readonly sequence: number;
  readonly listenerId: string;
  readonly trackReference: string | null;
  readonly deviceReference: string | null;
  readonly episode: ViewEpisode;
  readonly track: MonitoringView["tracks"][number];
  /**
   * What the pattern sounds like, as an explicit listen would summarize it:
   * the new pattern when one is established, the old one when it changes.
   */
  readonly listen?: MonitoringPatternListen;
}

/** Leaves room for two summaries (current and previous) in one Live event. */
export const MONITORING_LISTEN_BUDGET_BYTES = 4_000;

export interface MonitoringControllerDependencies {
  readonly onBar?: (
    report: MonitoringBarReport,
    passId: string,
    plan: MonitoringPassPlan,
  ) => void;
  /**
   * Inspect a stopped transport and plan one pass from the playhead. With
   * maxBars, the pass ends after that many full bars instead of being
   * cancelled mid-capture.
   */
  plan(input: {
    readonly listenerIds: readonly string[];
    readonly maxBars?: number;
    readonly context: ListeningExecutionContext;
  }): Promise<MonitoringPassPlan>;
  arm(input: {
    readonly plan: MonitoringPassPlan;
    readonly passId: string;
    readonly sink: MetricRecordStagedSink;
    /** How long the armed pass waits for the user to press play. */
    readonly launchWaitMs: number;
    readonly context: ListeningExecutionContext;
  }): Promise<MonitoringPassHandle>;
  readonly telemetry?: Pick<NonBlockingObservabilityRecorder, "enqueue">;
  readonly pollMs?: number;
  readonly launchWaitMs?: number;
}

/**
 * The listening device frees itself if play never comes, so a crashed app
 * cannot leave it armed forever. The controller re-arms before that happens.
 */
const REARM_MARGIN_MS = 30_000;

interface PatternEvent {
  kind: "pattern-established" | "pattern-changed" | "fill";
  bar: number;
  patternVersion: number;
  periodBars?: number;
}

export interface MonitoringRegistry extends ListeningMonitoringPort {
  patternState(listenerId: string):
    | {
        history: PatternEvent[];
        pattern?: ReturnType<typeof monitoringPatternBar>[];
      }
    | undefined;
  recent(listenerId: string): readonly MonitoringBarReport[];
  /** Current state without waiting. */
  snapshot(): MonitoringView;
  /** Receives every episode; undefined signals other bar or status updates. */
  subscribe(
    listener: (update: MonitoringUpdate | undefined) => void,
  ): () => void;
  shutdown(): Promise<void>;
}

const WAITING_FOR_STOP = new Set([
  "transport_not_safe_to_start",
  "transport_not_stopped",
  "listener_not_idle",
]);
const WAIT_STEP_MS = 100;
const MAX_EPISODES = 1024;
const PAGE_EPISODES = 256;

interface Monitor {
  readonly history: PatternEvent[];
  readonly reports: MonitoringBarReport[];
  readonly listenerId: string;
  readonly observer: MonitoringObserver<MonitoringBarFeatures>;
  trackReference: string | null;
  deviceReference: string | null;
  /** Armed while a pass was already playing; joins at the next stop. */
  pending: boolean;
  /** Each subscriber owns its own budget. Null means an open-ended wire. */
  consumers: Map<string, number | null>;
}

function remaining(monitor: Monitor) {
  const budgets = [...monitor.consumers.values()];
  return budgets.includes(null) ? null : Math.max(0, ...budgets.map(Number));
}

function subscriber(context: ListeningExecutionContext, consumerId?: string) {
  return JSON.stringify([
    context.sessionId,
    context.actorKind ?? "agent",
    context.agentId,
    consumerId,
  ]);
}

function finite(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function viewEpisode(episode: MonitoringEpisode): ViewEpisode {
  switch (episode.kind) {
    case "pattern-established":
    case "fill":
      return { ...episode, maxDistance: finite(episode.maxDistance) };
    case "pattern-changed":
      return { ...episode, distances: episode.distances.map(finite) };
    default:
      return { ...episode };
  }
}

function codeOf(cause: unknown): string {
  return cause instanceof Error && "code" in cause
    ? String((cause as { code: unknown }).code)
    : cause instanceof Error
      ? cause.name
      : "unknown";
}

function messageOf(cause: unknown): string {
  if (cause instanceof AggregateError)
    return `${cause.message}: ${cause.errors.map(codeOf).join(", ")}`.slice(
      0,
      512,
    );
  return (cause instanceof Error ? cause.message : String(cause)).slice(0, 512);
}

/**
 * Shared monitors for the whole app. Agents and the GUI arm or disarm tracks;
 * one loop arms a pass for every armed track and re-arms after each stop.
 */
export function createMonitoringController(
  dependencies: MonitoringControllerDependencies,
): MonitoringRegistry {
  const pollMs = dependencies.pollMs ?? 500;
  const launchWaitMs =
    dependencies.launchWaitMs ?? MAX_NATIVE_METRIC_LAUNCH_WAIT_MS;
  const rearmAfterMs = Math.max(
    launchWaitMs - REARM_MARGIN_MS,
    Math.ceil(launchWaitMs / 2),
  );
  const monitors = new Map<string, Monitor>();
  const manuallyDisarmed = new Set<string>();
  const episodes: {
    sequence: number;
    listenerId: string;
    trackReference: string | null;
    deviceReference: string | null;
    episode: ViewEpisode;
  }[] = [];
  const subscribers = new Set<(update: MonitoringUpdate | undefined) => void>();
  let status: MonitoringStatus = "off";
  let startBeat: number | null = null;
  let nextSequence = 0;
  let error: string | undefined;
  let context: ListeningExecutionContext | undefined;
  let abort: AbortController | undefined;
  let loop: Promise<void> | undefined;
  let stopping: Promise<boolean> | undefined;
  let handle: MonitoringPassHandle | undefined;
  let launched = false;
  let replan = false;
  let settled: (() => void)[] = [];

  const record = (
    name: string,
    attributes: Record<string, unknown>,
    outcome?: "success" | "failure" | "cancelled",
  ) =>
    recordSignalTelemetry(dependencies.telemetry, {
      name: `listening.monitoring.${name}`,
      source: "monitoring-controller",
      ...(context === undefined
        ? {}
        : {
            sessionId: context.sessionId,
            activeAgentId: context.agentId,
            correlationId: context.trace.correlationId,
            causationId: context.trace.causationId,
            trace: { traceId: context.trace.traceId, spanId: randomUUID() },
          }),
      ...(outcome === undefined ? {} : { outcome }),
      ...(outcome === "failure" ? { level: "error" as const } : {}),
      attributes,
    });

  const trackView = (monitor: Monitor) => {
    const snapshot = monitor.observer.snapshot();
    const last = monitor.reports.at(-1);
    const coverage = Object.values(last?.snapshot.projection.quality ?? {});
    return {
      ...(last
        ? {
            latest: {
              bar: last.bar,
              id: last.snapshot.id,
              publishedAtMs: last.snapshot.publishedAtMs,
              available: coverage.filter((f) => f.status === "ready").length,
              total: coverage.length,
            },
          }
        : {}),
      trackReference: monitor.trackReference,
      deviceReference: monitor.deviceReference,
      listenerId: monitor.listenerId,
      pending: monitor.pending,
      barsRemaining: remaining(monitor),
      state: snapshot.state,
      periodBars: snapshot.periodBars,
      patternVersion: snapshot.patternVersion,
      lastBar: snapshot.lastBar,
      lastDistance:
        snapshot.lastDistance === null ? null : finite(snapshot.lastDistance),
    };
  };

  const notify = (update?: MonitoringUpdate) => {
    for (const subscriber of subscribers) {
      try {
        subscriber(update);
      } catch (cause) {
        record("subscriber-failed", { error: messageOf(cause) }, "failure");
      }
    }
  };

  const setStatus = (next: MonitoringStatus) => {
    if (status === next) return;
    status = next;
    if (next !== "rearming") {
      const waiters = settled;
      settled = [];
      for (const resolve of waiters) resolve();
    }
    notify();
  };

  const append = (
    monitor: Monitor,
    items: readonly MonitoringEpisode[],
    report?: MonitoringBarReport,
  ) => {
    for (const episode of items) {
      const { kind } = episode;
      if (kind !== "uncertain" && kind !== "closed") {
        monitor.history.push({
          kind,
          bar: kind === "fill" ? episode.startBar : episode.bar,
          patternVersion:
            kind === "pattern-changed"
              ? episode.previousPatternVersion
              : episode.patternVersion,
          ...(kind === "pattern-established"
            ? { periodBars: episode.periodBars }
            : {}),
        });
        if (monitor.history.length > 16) monitor.history.shift();
      }
      const item = {
        sequence: nextSequence++,
        listenerId: monitor.listenerId,
        trackReference: monitor.trackReference,
        deviceReference: monitor.deviceReference,
        episode: viewEpisode(episode),
      };
      episodes.push(item);
      const listen = listenFor(monitor, episode);
      record("episode", {
        ...item,
        heldBars: monitor.observer.heldBars,
        ...(listen === undefined
          ? {}
          : {
              listenBytes: Buffer.byteLength(JSON.stringify(listen)),
              listenBars: listen.periodBars,
            }),
      });
      notify({
        ...item,
        ...(report ? { report } : {}),
        track: trackView(monitor),
        ...(listen === undefined ? {} : { listen }),
      });
    }
    if (episodes.length > MAX_EPISODES)
      episodes.splice(0, episodes.length - MAX_EPISODES);
  };

  const listenFor = (
    monitor: Monitor,
    episode: MonitoringEpisode,
  ): MonitoringPatternListen | undefined => {
    const bars =
      episode.kind === "pattern-established"
        ? monitor.observer.pattern
        : episode.kind === "pattern-changed"
          ? monitor.observer.previousPattern
          : [];
    if (bars.length === 0) return undefined;
    try {
      return summarizeMonitoringPattern(bars, MONITORING_LISTEN_BUDGET_BYTES);
    } catch (cause) {
      // The episode still goes out; only its summary is missing.
      record(
        "listen-failed",
        {
          listenerId: monitor.listenerId,
          kind: episode.kind,
          bars: bars.length,
          error: messageOf(cause),
        },
        "failure",
      );
      return undefined;
    }
  };

  const close = (monitor: Monitor, reason: string) => {
    monitor.reports.length = 0;
    if (monitor.observer.snapshot().state !== "closed")
      append(monitor, monitor.observer.close(reason));
  };

  const complete = (monitor: Monitor) => {
    close(monitor, "completed");
    monitors.delete(monitor.listenerId);
    record("completed", { listenerId: monitor.listenerId });
  };

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });

  const run = async (signal: AbortSignal) => {
    while (!signal.aborted && monitors.size > 0) {
      const passContext = { ...context!, signal };
      for (const monitor of monitors.values()) monitor.pending = false;
      replan = false;
      let pass: MonitoringPassPlan;
      try {
        const budgets = [...monitors.values()].map(remaining);
        pass = await dependencies.plan({
          listenerIds: [...monitors.keys()],
          ...(budgets.includes(null)
            ? {}
            : { maxBars: Math.max(...(budgets as number[])) }),
          context: passContext,
        });
      } catch (cause) {
        if (signal.aborted) break;
        if (!WAITING_FOR_STOP.has(codeOf(cause))) throw cause;
        setStatus("waiting");
        await sleep(pollMs, signal);
        continue;
      }
      if (signal.aborted) break;
      if (replan) continue;
      for (const track of pass.tracks) {
        const monitor = monitors.get(track.listenerId);
        if (!monitor) continue;
        // Listener IDs are path-derived: a sibling can move into this slot.
        if (
          monitor.deviceReference !== null &&
          monitor.deviceReference !== track.deviceReference
        ) {
          close(monitor, "device-replaced");
          monitors.delete(track.listenerId);
          replan = true;
          continue;
        }
        monitor.trackReference = track.trackReference;
        monitor.deviceReference = track.deviceReference;
      }
      if (replan) continue;
      const sealed = new Map<string, number>();
      const owners = new Map(monitors);
      let retired = false;
      const activeMonitor = (id: string) =>
        !retired && !signal.aborted && owners.get(id) === monitors.get(id)
          ? owners.get(id)
          : undefined;
      const sink = createMonitoringStreamSink({
        source: (listenerId) => ({
          ...pass.tracks.find((t) => t.listenerId === listenerId)!,
          sessionId: passContext.sessionId,
          ...(pass.liveSetId ? { liveSetId: pass.liveSetId } : {}),
        }),
        alignment: pass.alignment,
        onBegin: (observed) => {
          if (!retired && !signal.aborted) startBeat = observed;
        },
        observer: (listenerId) => activeMonitor(listenerId)?.observer,
        onBar: (report) => {
          const monitor = activeMonitor(report.listenerId);
          if (monitor === undefined) return;
          sealed.set(
            report.listenerId,
            (sealed.get(report.listenerId) ?? 0) + 1,
          );
          if (!report.measured) monitor.reports.length = 0;
          monitor.reports.push(report);
          if (monitor.reports.length > 8) monitor.reports.shift();
          const {
            id,
            sequence,
            sealedAt,
            publishedAt,
            slowestFamily,
            lastChunkAt,
            familyAt,
            gaps,
          } = report.snapshot;
          record("bar", {
            snapshotId: id,
            passId,
            listenerId: report.listenerId,
            bar: report.bar,
            sequence,
            sealedAt,
            publishedAt,
            slowestFamily,
            lastChunkAt,
            familyAt,
            gaps,
          });
          append(monitor, report.episodes, report);
          if (!report.episodes.length) notify();
          try {
            dependencies.onBar?.(report, passId, pass);
          } catch (cause) {
            record(
              "subscriber-failed",
              { snapshotId: id, error: messageOf(cause) },
              "failure",
            );
          }
          for (const [key, budget] of monitor.consumers) {
            if (budget === null) continue;
            if (budget === 1) monitor.consumers.delete(key);
            else monitor.consumers.set(key, budget - 1);
          }
          if (!monitor.consumers.size) complete(monitor);
        },
      });
      const passId = randomUUID();
      startBeat = pass.startBeat;
      launched = false;
      handle = await dependencies.arm({
        plan: pass,
        passId,
        sink,
        launchWaitMs,
        context: passContext,
      });
      record("armed", {
        passId,
        startBeat: pass.startBeat,
        endBeat: pass.endBeat,
        listenerIds: pass.tracks.map(({ listenerId }) => listenerId),
      });
      if (replan) {
        // Tracks changed while this pass was being armed.
        await handle.disarm().catch(() => {});
      } else {
        setStatus("armed");
      }
      void handle.nativeLaunch.then(
        () => {
          if (retired || signal.aborted || replan) return;
          launched = true;
          error = undefined;
          if (status === "armed") setStatus("monitoring");
        },
        () => {},
      );
      // Cancel cleanly and re-arm before the device's play wait runs out.
      const armed = handle;
      const rearm = setTimeout(() => {
        if (launched || replan) return;
        replan = true;
        void armed.disarm().catch(() => {});
      }, rearmAfterMs);
      let failure: unknown;
      try {
        await handle.result;
      } catch (cause) {
        failure = cause;
      }
      clearTimeout(rearm);
      retired = true;
      handle = undefined;
      startBeat = null;
      if (signal.aborted) break;
      const bars = Math.max(0, ...sealed.values());
      const barBeats =
        (pass.alignment.meter.numerator * 4) / pass.alignment.meter.denominator;
      const plannedBars = (pass.endBeat - pass.startBeat) / barBeats;
      const evidence = readListeningFailureEvidence(failure);
      const nativeReason =
        evidence.status === "present"
          ? evidence.evidence.facts.find(
              (fact) => fact.field === "native.reason",
            )?.actual
          : undefined;
      const cause =
        nativeReason?.state === "observed"
          ? String(nativeReason.value)
          : messageOf(failure);
      const reason =
        failure === undefined
          ? "pass-limit"
          : cause === "metric_source_transport_stopped"
            ? "transport-stopped"
            : cause === "metric_source_transport_jump"
              ? "transport-jump"
              : "capture-failed";
      const cleanupUncertain =
        codeOf(failure) === "metric-capture-cleanup-uncertain";
      record(
        "pass-ended",
        {
          passId,
          launched,
          barsSealed: bars,
          passBars: plannedBars,
          reason,
          replan,
          ...(failure === undefined
            ? {}
            : { code: codeOf(failure), error: cause }),
        },
        failure === undefined || (replan && !cleanupUncertain)
          ? "success"
          : "failure",
      );
      if (cleanupUncertain) throw failure;
      if (
        cause === "metric_source_clock_regressed" ||
        cause === "metric_changed_clock_hold"
      )
        throw new Error(cause);
      if (!replan && monitors.size > 0)
        error =
          reason === "pass-limit"
            ? "pass-limit"
            : reason === "transport-stopped"
              ? undefined
              : cause;
      if (launched || bars > 0)
        for (const monitor of monitors.values()) {
          monitor.reports.length = 0;
          append(monitor, monitor.observer.interrupt(reason, null));
        }
      setStatus("rearming");
    }
  };

  const start = () => {
    error = undefined;
    abort = new AbortController();
    const signal = abort.signal;
    setStatus("rearming");
    const current = run(signal).then(
      () => {
        if (signal.aborted) return;
        startBeat = null;
        setStatus("off");
      },
      (cause: unknown) => {
        if (signal.aborted) return;
        error = messageOf(cause);
        for (const monitor of monitors.values()) close(monitor, "failed");
        monitors.clear();
        startBeat = null;
        record("failed", { code: codeOf(cause), error }, "failure");
        setStatus("failed");
      },
    );
    loop = current;
  };

  /** Resolves once the loop leaves "rearming" (armed, waiting, off or failed). */
  const untilSettled = () =>
    status === "rearming"
      ? new Promise<void>((resolve) => settled.push(resolve))
      : Promise.resolve();

  const releaseLoop = async () => {
    abort?.abort();
    let failure: unknown;
    try {
      await handle?.disarm();
    } catch (cause) {
      failure = cause;
    }
    await loop;
    abort = undefined;
    loop = undefined;
    handle = undefined;
    startBeat = null;
    if (failure !== undefined) {
      error = messageOf(failure);
      record("failed", { code: codeOf(failure), error }, "failure");
      setStatus("failed");
      return false;
    }
    error = undefined;
    return true;
  };
  const stopLoop = () =>
    (stopping ??= releaseLoop().finally(() => {
      stopping = undefined;
    }));

  const view = (afterSequence = -1): MonitoringView => {
    const page = episodes
      .filter((item) => item.sequence > afterSequence)
      .slice(0, PAGE_EPISODES);
    return {
      status,
      startBeat,
      tracks: [...monitors.values()].map(trackView),
      episodes: structuredClone(page),
      // The cursor to pass back as afterSequence: the last delivered episode.
      nextSequence: page.length === 0 ? afterSequence : page.at(-1)!.sequence,
      ...(error === undefined ? {} : { error }),
    };
  };

  return {
    async arm(request, armingContext) {
      if (stopping && !(await stopping)) return view();
      const key = subscriber(armingContext, request.consumerId);
      const manual = armingContext.actorKind === "application";
      const listenerIds = request.listenerIds.filter(
        (id) => manual || !manuallyDisarmed.has(id),
      );
      const overridden = listenerIds.length !== request.listenerIds.length;
      const result = () => {
        const current = view();
        return overridden && !current.error
          ? {
              ...current,
              error: "Monitor manually disarmed. Re-arm it in Wiring.",
            }
          : current;
      };
      if (overridden)
        record("arm-overridden", {
          requested: request.listenerIds,
          listenerIds,
        });
      if (!listenerIds.length) return result();
      for (const id of listenerIds) {
        const device = monitors.get(id)?.deviceReference;
        const expected = request.expectedDevices?.get(id);
        if (device && expected && device !== expected)
          throw new Error("Monitor device changed. Rewire this source.");
      }
      context = {
        sessionId: armingContext.sessionId,
        agentId: armingContext.agentId,
        trace: armingContext.trace,
        ...(armingContext.actorKind
          ? { actorKind: armingContext.actorKind }
          : {}),
      };
      const added = listenerIds.filter((id) => !monitors.has(id));
      const playing = handle !== undefined && launched;
      for (const listenerId of added)
        monitors.set(listenerId, {
          history: [],
          reports: [],
          listenerId,
          trackReference: null,
          deviceReference: request.expectedDevices?.get(listenerId) ?? null,
          pending: playing,
          consumers: new Map(),
          observer: new MonitoringObserver<MonitoringBarFeatures>({
            distance: monitoringBarDistance,
            maxWindowBars: request.maxWindowBars ?? 8,
            matchThreshold: MONITORING_MATCH_THRESHOLD,
          }),
        });
      let extended = false;
      for (const id of listenerIds) {
        if (manual) manuallyDisarmed.delete(id);
        const monitor = monitors.get(id)!;
        const before = remaining(monitor);
        if (!monitor.consumers.has(key))
          monitor.consumers.set(key, request.maxBars ?? null);
        const after = remaining(monitor);
        if (
          !added.includes(id) &&
          before !== null &&
          (after === null || after > before)
        )
          extended = true;
      }
      record("arm-requested", {
        listenerIds,
        added,
        playing,
        actorKind: armingContext.actorKind ?? "agent",
      });
      if (added.length === 0 && !extended) {
        await untilSettled();
        return result();
      }
      if (loop === undefined || status === "failed" || status === "off") {
        start();
      } else if (handle !== undefined && !launched) {
        // Not playing yet: re-plan now so the new tracks join this pass.
        replan = true;
        setStatus("rearming");
        await handle.disarm().catch(() => {});
      } else if (!playing) {
        replan = true;
      }
      if (!playing) await untilSettled();
      return result();
    },
    async read({ afterSequence, waitMs = 0, signal } = {}) {
      const deadline = Date.now() + waitMs;
      while (
        Date.now() < deadline &&
        signal?.aborted !== true &&
        monitors.size > 0 &&
        !episodes.some(({ sequence }) => sequence > (afterSequence ?? -1))
      )
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(WAIT_STEP_MS, deadline - Date.now())),
        );
      return view(afterSequence);
    },
    async disarm(listenerIds, disarmingContext, consumerId) {
      const key = subscriber(disarmingContext, consumerId);
      const removed = [...new Set(listenerIds ?? monitors.keys())].filter(
        (id) => {
          const monitor = monitors.get(id);
          if (monitor && disarmingContext.actorKind === "application") {
            manuallyDisarmed.add(id);
            return true;
          }
          return monitor?.consumers.delete(key) && monitor.consumers.size === 0;
        },
      );
      record("disarm-requested", {
        listenerIds: listenerIds ?? null,
        removed,
        actorKind: disarmingContext.actorKind ?? "agent",
      });
      for (const listenerId of removed) {
        close(monitors.get(listenerId)!, "stopped");
        monitors.delete(listenerId);
      }
      if (monitors.size === 0) {
        if (loop !== undefined) {
          if (!(await stopLoop())) return view();
          record("stopped", { removed }, "cancelled");
        }
        setStatus("off");
      } else if (removed.length > 0 && handle !== undefined && !launched) {
        replan = true;
        setStatus("rearming");
        await handle.disarm().catch(() => {});
        await untilSettled();
      }
      return view();
    },
    snapshot: () => view(),
    patternState(listenerId) {
      const monitor = monitors.get(listenerId);
      if (!monitor) return undefined;
      const bars = monitor.observer.pattern;
      return {
        history: monitor.history.map((event) => ({ ...event })),
        ...(bars.length ? { pattern: bars.map(monitoringPatternBar) } : {}),
      };
    },
    recent: (listenerId) => monitors.get(listenerId)?.reports.slice() ?? [],
    subscribe(listener) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    async shutdown() {
      await stopLoop();
      monitors.clear();
      manuallyDisarmed.clear();
      status = "off";
      subscribers.clear();
    },
  };
}
