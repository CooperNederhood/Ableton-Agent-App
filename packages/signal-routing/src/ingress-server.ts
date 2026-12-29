import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import {
  expandMetricRecordStreamAdmission,
  acceptMetricRecordChunk,
  prepareMetricRecordChunk,
  freezeEvidence,
  createMetricRecordStreamState,
  verifyMetricRecordStreamManifest,
  metricRecordStreamExpectedCoverage,
  MAX_METRIC_RECORD_PENDING_CHUNKS,
  METRIC_CONTINUOUS_LISTENING_CAPABILITY,
  NATIVE_CONTINUOUS_METRIC_LISTENING_SCOPE,
  canonicalMetricRecordJson,
  type MetricRecordStreamDescriptor,
  type MetricRecordStreamState,
  listeningFailureEvidenceSchema,
  type ListeningFailureEvidence,
  type ListeningFailureFact,
  assertNativeMetricObservationSource,
  MAX_METRIC_RESULT_FRAME_BYTES,
  type NativeMetricControlReadyProof as NativeMetricReadyProof,
  type NativeMetricControlArmProof as NativeMetricArmProof,
  type NativeMetricLaunchProof,
  nativeMetricObservedPlayback,
} from "@ableton-agent/protocol";
import {
  assertMetricControlArm as assertNativeMetricArmProof,
  assertMetricControlReady as assertNativeMetricReadyProof,
  metricControlLaunchCoordinates as nativeMetricLaunchCoordinates,
  snapshotMetricControlExpectation as snapshotNativeMetricListeningExpectation,
  legacyMetricControlExpectation,
} from "./metric-control-evidence.js";
import {
  LISTENER_METRIC_PRODUCER_SCHEMA_VERSION,
  listenerControlMetricSchema,
  listenerResultMetricSchema,
  type ListenerControlMetric,
  type ListenerReplyMetric,
  type ListenerResultMetric,
} from "./listener-metric-contracts.js";

import type {
  OutputConnection,
  OutputProducer,
  SignalEnvelope,
} from "./contracts.js";
import { DiscoveryDescriptorLifecycle } from "./discovery-descriptor.js";
import {
  DEFAULT_MAX_INGRESS_FRAME_BYTES,
  DEFAULT_SIGNAL_INGRESS_HOST,
  DEFAULT_SIGNAL_INGRESS_PORT,
  type IngressErrorCode,
  PRODUCER_PROTOCOL_VERSION,
  SUPPORTED_LISTENER_CAPABILITIES,
  type ProducerAcknowledgement,
  type ProducerErrorResponse,
  producerMessageSchema,
  type SignalIngressDiscoveryDescriptor,
} from "./ingress-contracts.js";
import type { RouteResult } from "./router.js";
import { recordSignalTelemetry, stableTelemetryId } from "./telemetry.js";
import {
  ProducerDiagnosticReceipts,
  producerDiagnosticsSchema,
  WRITE_DIAGNOSTIC_CAPABILITY,
  writeDiagnosticTelemetry,
} from "./producer-diagnostics.js";
import type { NonBlockingObservabilityRecorder } from "@ableton-agent/observability";
import {
  sanitizePersistedText,
  sanitizeTelemetryAttributes,
} from "@ableton-agent/observability";
import {
  listenerControlInputSchema,
  type ListenerControlInput,
  type ListenerControlOptions,
  type ListenerDescriptor,
  type ListenerResultEvent,
  type ListenerService,
} from "./listener-contracts.js";
import type {
  ListenerControlMetric as ListenerControl,
  ListenerReplyMetric as ListenerReply,
  ListenerResultMetric as ListenerResult,
} from "./listener-metric-contracts.js";

export interface SignalIngressRegistry {
  register(connectionId: string, producer: OutputProducer): OutputConnection;
  heartbeat(connectionId: string): OutputConnection | undefined;
  disconnect(connectionId: string): OutputConnection | undefined;
}

export interface SignalIngressRouter {
  route(input: unknown): RouteResult;
}

export type SignalIngressStatus =
  | {
      readonly kind: "listening";
      readonly host: string;
      readonly port: number;
    }
  | {
      readonly kind: "producer-connected" | "producer-disconnected";
      readonly connectionId: string;
      readonly producerId: string;
      readonly instanceId: string;
    }
  | { readonly kind: "stopped" };

export interface SignalIngressDiagnostic {
  readonly code: IngressErrorCode | "socket-error" | "server-error";
  readonly message: string;
  readonly connectionId?: string;
}

interface ListenerRejectionDetail {
  readonly checkId: string;
  readonly facts: readonly ListeningFailureFact[];
  readonly coverage?: "complete" | "partial";
  readonly schemaIssues?: readonly {
    readonly code: string;
    readonly path: string;
  }[];
}

function ingressFact(
  field: string,
  actual: string | number | boolean | undefined,
  expected: string | number | boolean,
  comparison: ListeningFailureFact["comparison"] = "equal",
): ListeningFailureFact {
  return {
    field,
    actual:
      actual === undefined
        ? { state: "unavailable", reason: "not-reported" }
        : { state: "observed", value: actual },
    expected: { state: "observed", value: expected },
    comparison,
  };
}

export interface SignalIngressServerOptions {
  readonly secret: string;
  readonly secretPath?: string;
  readonly registry: SignalIngressRegistry;
  readonly router: SignalIngressRouter;
  readonly host?: string;
  readonly port?: number;
  readonly maxFrameBytes?: number;
  readonly maxOutstandingMessages?: number;
  readonly idleTimeoutMs?: number;
  readonly idleCheckIntervalMs?: number;
  readonly descriptorPath?: string;
  readonly legacyDescriptorPath?: string;
  readonly onStatus?: (status: SignalIngressStatus) => void;
  readonly onDiagnostic?: (diagnostic: SignalIngressDiagnostic) => void;
  readonly now?: () => number;
  readonly telemetry?: Pick<NonBlockingObservabilityRecorder, "enqueue">;
  readonly independentMetricListeners?: boolean;
}

export interface SignalIngressEndpoint {
  readonly host: string;
  readonly port: number;
}

interface ClientState {
  readonly socket: Socket;
  buffer: Buffer;
  readonly queue: Array<{
    readonly input: unknown;
    readonly receivedAt: number;
    readonly metricChunk: boolean;
  }>;
  pendingMetricChunks: number;
  pumping: boolean;
  closing: boolean;
  connectionId: string | undefined;
  producer: OutputProducer | undefined;
  lastHeartbeatAt: number;
  lastSequence: number;
  listener?: ListenerDescriptor["registration"];
  listenerSequence: number;
  listenerPhase: ListenerDescriptor["phase"];
  listenerOwner?: ListenerControl;
  listenerDeadline?: number;
  listenerResults: number;
  listenerStartedAt?: number;
  nativeMetricReady?: NativeMetricReadyProof;
  nativeMetricArm?: NativeMetricArmProof;
  nativeMetricLaunch?: NativeMetricLaunchProof;
  metricStream?: MetricRecordStreamDescriptor;
  metricStreamState?: MetricRecordStreamState;
  metricControlSequence?: number;
  metricEpochHighwater?: number;
  lastMetricCounter?: number;
  metricLifecycleReceipts?: Map<string, string>;
  metricLifecycleEpoch?: number;
  processing?: {
    readonly requestId: string;
    readonly messageType: string;
    readonly receivedAt: number;
    readonly listenerPhaseAtDispatch: ListenerDescriptor["phase"];
    readonly listenerOwnerPresentAtDispatch: boolean;
    phase:
      | "dispatch"
      | "result-delivery"
      | "terminal-release"
      | "ack-write"
      | "ack-record";
    owner?: Pick<
      ListenerControl,
      "traceId" | "correlationId" | "causationId" | "jobId" | "passId"
    >;
  };
}

interface PendingListenerControl {
  readonly state: ClientState;
  readonly control: ListenerControl;
  readonly startedAt: number;
  readonly resolve: (reply: ListenerReply) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 512;
const MAX_DIAGNOSTICS_PER_WINDOW = 20;
const DIAGNOSTIC_WINDOW_MS = 1000;

const verifiedChunkResults = new WeakSet<ListenerResultMetric>();

export function readMetricResult(result: ListenerResult): ListenerResultMetric {
  return verifiedChunkResults.has(result)
    ? result
    : listenerResultMetricSchema.parse(result);
}

export class SignalIngressServer implements ListenerService {
  readonly #options: Required<
    Pick<
      SignalIngressServerOptions,
      | "host"
      | "port"
      | "maxFrameBytes"
      | "maxOutstandingMessages"
      | "idleTimeoutMs"
      | "idleCheckIntervalMs"
    >
  > &
    SignalIngressServerOptions;
  readonly #server: Server;
  readonly #clients = new Set<ClientState>();
  readonly #liveInstances = new Map<string, ClientState>();
  readonly #listenerControls = new Map<string, PendingListenerControl>();
  readonly #resultListeners = new Set<
    (event: ListenerResultEvent) => void | Promise<void>
  >();
  readonly #now: () => number;
  readonly #producerDiagnosticReceipts: ProducerDiagnosticReceipts;
  readonly #secretBytes: Buffer;
  readonly #descriptor: DiscoveryDescriptorLifecycle | undefined;
  readonly #legacyDescriptor: DiscoveryDescriptorLifecycle | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #startPromise: Promise<SignalIngressEndpoint> | undefined;
  #stopPromise: Promise<void> | undefined;
  #diagnosticWindowStartedAt = 0;
  #diagnosticsInWindow = 0;
  #suppressedDiagnostics = 0;
  #started = false;

  constructor(options: SignalIngressServerOptions) {
    if (
      options.independentMetricListeners !== undefined &&
      typeof options.independentMetricListeners !== "boolean"
    )
      throw new TypeError("independentMetricListeners must be a boolean");
    if (options.secret.length < 32) {
      throw new RangeError(
        "Signal ingress secret must be at least 32 characters",
      );
    }
    if (
      options.secretPath !== undefined &&
      (!isAbsolute(options.secretPath) || options.secretPath.length > 4096)
    )
      throw new RangeError(
        "Signal ingress secretPath must be a bounded absolute file reference",
      );
    const maxFrameBytes =
      options.maxFrameBytes ??
      (options.independentMetricListeners
        ? MAX_METRIC_RESULT_FRAME_BYTES
        : DEFAULT_MAX_INGRESS_FRAME_BYTES);
    const maxOutstandingMessages = options.maxOutstandingMessages ?? 32;
    const idleTimeoutMs = options.idleTimeoutMs ?? 15_000;
    const idleCheckIntervalMs =
      options.idleCheckIntervalMs ?? Math.min(1000, idleTimeoutMs);
    for (const [name, value] of [
      ["maxFrameBytes", maxFrameBytes],
      ["maxOutstandingMessages", maxOutstandingMessages],
      ["idleTimeoutMs", idleTimeoutMs],
      ["idleCheckIntervalMs", idleCheckIntervalMs],
    ] as const) {
      if (!Number.isInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive integer`);
      }
    }
    const port = options.port ?? DEFAULT_SIGNAL_INGRESS_PORT;
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new RangeError("port must be an integer between 0 and 65535");
    }
    this.#options = {
      ...options,
      host: options.host ?? DEFAULT_SIGNAL_INGRESS_HOST,
      port,
      maxFrameBytes,
      maxOutstandingMessages,
      idleTimeoutMs,
      idleCheckIntervalMs,
    };
    this.#now = options.now ?? Date.now;
    this.#secretBytes = Buffer.from(options.secret);
    this.#descriptor =
      options.descriptorPath === undefined
        ? undefined
        : new DiscoveryDescriptorLifecycle(options.descriptorPath);
    this.#legacyDescriptor =
      options.legacyDescriptorPath === undefined ||
      options.legacyDescriptorPath === options.descriptorPath
        ? undefined
        : new DiscoveryDescriptorLifecycle(options.legacyDescriptorPath);
    this.#producerDiagnosticReceipts = new ProducerDiagnosticReceipts(
      this.#now,
    );
    this.#server = createServer((socket) => this.#accept(socket));
    this.#server.on("error", (error) => {
      this.#diagnostic("server-error", error.message);
    });
  }

  start(): Promise<SignalIngressEndpoint> {
    if (this.#stopPromise !== undefined) {
      return Promise.reject(
        new Error("Signal ingress server has been stopped"),
      );
    }
    this.#startPromise ??= this.#listen();
    return this.#startPromise;
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop();
    return this.#stopPromise;
  }

  inspectListeners(): readonly ListenerDescriptor[] {
    return [...this.#clients].flatMap((state) =>
      state.listener &&
      state.connectionId &&
      state.producer &&
      state.producer.track?.id !== undefined &&
      state.producer.device?.id !== undefined &&
      !state.closing &&
      !state.socket.destroyed
        ? [
            {
              connectionId: state.connectionId,
              binding: {
                trackId: state.producer.track.id,
                deviceId: state.producer.device.id,
              },
              producer: structuredClone(state.producer),
              registration: structuredClone(state.listener),
              phase: state.listenerPhase,
              ...(state.listenerOwner
                ? {
                    jobId: state.listenerOwner.jobId,
                    passId: state.listenerOwner.passId,
                  }
                : {}),
            },
          ]
        : [],
    );
  }

  onListenerResult(
    listener: (event: ListenerResultEvent) => void | Promise<void>,
  ): () => void {
    this.#resultListeners.add(listener);
    return () => {
      this.#resultListeners.delete(listener);
    };
  }

  async requestListenerControl(
    connectionId: string,
    input: ListenerControlInput,
    options: ListenerControlOptions = {},
  ): Promise<ListenerReply> {
    const value = listenerControlInputSchema.parse(input);
    const denied = (reason: string): Error => {
      recordSignalTelemetry(this.#options.telemetry, {
        name: "output.listener.denied",
        source: "output-ingress",
        outcome: "failure",
        correlationId: value.correlationId,
        causationId: value.causationId,
        trace: {
          traceId: value.traceId,
          spanId: stableTelemetryId(`${value.traceId}:denied:${value.action}`),
        },
        attributes: {
          reason,
          connectionId,
          jobId: value.jobId,
          passId: value.passId,
          action: value.action,
        },
      });
      return new Error(reason);
    };
    const timeoutMs = options.timeoutMs ?? 5000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000)
      throw new RangeError("Listener timeout must be 1 to 120000ms");
    if (options.signal?.aborted) throw denied("Listener control cancelled");
    const state = [...this.#clients].find(
      (client) => client.connectionId === connectionId,
    );
    if (
      !state?.listener ||
      !state.producer ||
      state.closing ||
      state.socket.destroyed
    )
      throw denied("Listener unavailable");
    if (this.#listenerControls.size >= 64)
      throw denied("Listener control backpressure");
    if (value.action === "prepare") {
      if (state.listenerOwner) throw denied("Listener already owned");
      if (
        state.listener.deviceCanonicalPath === undefined ||
        state.listener.trackCanonicalPath === undefined ||
        state.listener.nativeStatus === undefined
      )
        throw denied("listener_metadata_missing");
      if (
        state.listener.nativeStatus.readiness !== "READY" &&
        state.listener.nativeStatus.reason !==
          "fresh_per_pass_native_validation_required"
      )
        throw denied(
          state.listener.nativeStatus.reason ?? "listener_not_ready",
        );
    } else {
      if (
        !state.listenerOwner ||
        state.listenerOwner.jobId !== value.jobId ||
        state.listenerOwner.passId !== value.passId ||
        state.listenerOwner.traceId !== value.traceId
      )
        throw denied("Listener ownership mismatch");
      if (value.action === "arm" && state.listenerPhase !== "ready")
        throw denied("Listener is not ready");
      if (value.action === "cancel" && state.listenerPhase === "cancelling")
        throw denied("Listener cancellation already pending");
      if (
        value.correlationId !== state.listenerOwner.correlationId ||
        value.causationId !== state.listenerOwner.causationId
      )
        throw denied("Listener ownership mismatch");
    }
    const metricOwner = state.listenerOwner;
    const rawControl = {
      ...value,
      mode:
        value.action === "prepare"
          ? value.config && "mode" in value.config
            ? value.config.mode
            : undefined
          : metricOwner?.mode,
      listenerId: state.producer.producerId,
      connectionId: state.connectionId,
      generation:
        value.action === "prepare" ? randomUUID() : metricOwner?.generation,
      sequence: state.metricControlSequence ?? 0,
      type: "listener.control",
      protocolVersion: 1,
      listenerVersion: state.listener.version,
      requestId: randomUUID(),
      connectionEpoch: state.listener.connectionEpoch,
    };
    const parsedControl = listenerControlMetricSchema.safeParse(rawControl);
    if (!parsedControl.success)
      throw denied("listener_configuration_version_mismatch");
    const control = parsedControl.data;
    if (
      control.config?.requestedMetrics.some(
        (metric) => metric === "pitch" || metric === "spectral-shape",
      ) &&
      !state.listener.capabilities.some(
        (capability) => capability === "audio-listener/analyzer-timelines-v1",
      )
    )
      throw denied("analyzer_timelines_unavailable");
    if (
      control.config &&
      (control.config.geometry.sampleRate !== state.listener.sampleRate ||
        control.config.geometry.vectorSize !== state.listener.vectorSize ||
        !state.listener.nativeStatus.acceptedSampleRates.includes(
          control.config.geometry.sampleRate,
        ) ||
        !state.listener.nativeStatus.acceptedVectorSizes.includes(
          control.config.geometry.vectorSize,
        ))
    )
      throw denied("listener_dsp_geometry_mismatch");
    state.metricControlSequence = control.sequence + 1;
    if (value.action === "prepare") {
      delete state.nativeMetricReady;
      delete state.nativeMetricArm;
      delete state.nativeMetricLaunch;
      delete state.metricStream;
      delete state.metricStreamState;
      delete state.metricLifecycleReceipts;
      delete state.metricLifecycleEpoch;
      state.listenerOwner = control;
      state.listenerDeadline =
        this.#now() + this.#captureDuration(control) + 20000;
      state.listenerResults = 0;
      state.listenerStartedAt = this.#now();
    }
    state.listenerPhase =
      value.action === "prepare"
        ? "preparing"
        : value.action === "arm"
          ? "arming"
          : "cancelling";
    this.#listenerTelemetry("queued", state, control);
    return new Promise<ListenerReply>((resolve, reject) => {
      const onAbort = (): void => {
        this.#finishListenerControl(
          control.requestId,
          undefined,
          new Error("Listener control cancelled"),
          "cancelled",
        );
        this.#publishListenerFailure(state, "control_cancelled");
        // Losing a reply leaves execution unknown: disconnect, never claim a successful disarm.
        state.socket.destroy();
      };
      const timer = setTimeout(() => {
        this.#finishListenerControl(
          control.requestId,
          undefined,
          new Error("Listener control timed out"),
        );
        this.#publishListenerFailure(state, "control_timeout");
        state.socket.destroy();
      }, timeoutMs);
      timer.unref();
      const pending: PendingListenerControl = {
        state,
        control,
        startedAt: this.#now(),
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
        },
      };
      this.#listenerControls.set(control.requestId, pending);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      this.#listenerTelemetry("started", state, control);
      void this.#write(state, control).catch(() => {
        this.#finishListenerControl(
          control.requestId,
          undefined,
          new Error("Listener control write failed"),
        );
        state.socket.destroy();
      });
    });
  }

  #captureDuration(control: ListenerControl): number {
    if (!control.config) return 0;
    const launchWaitMs =
      "launchWaitMs" in control.config ? (control.config.launchWaitMs ?? 0) : 0;
    return (
      launchWaitMs +
      Math.ceil(
        (control.config.geometry.totalSamples * 1000) /
          control.config.geometry.sampleRate,
      )
    );
  }

  #metricExpectation(
    control: ListenerControlMetric,
    state: ClientState,
    nativeEpoch = state.nativeMetricReady?.ownership.nativeEpoch,
  ) {
    if (!control.config || nativeEpoch === undefined)
      throw new Error("native_metric_prepare_configuration_missing");
    return snapshotNativeMetricListeningExpectation({
      listenerId: control.listenerId,
      connectionId: control.connectionId,
      connectionEpoch: control.connectionEpoch,
      generation: control.generation,
      nativeEpoch,
      passId: control.passId,
      traceId: control.traceId,
      correlationId: control.correlationId,
      causationId: control.causationId,
      config: control.config,
    });
  }

  #listenerTelemetry(
    stage: string,
    state: ClientState,
    message: ListenerControl | ListenerReply | ListenerResult,
    durationMs?: number,
    failureEvidence?: ListeningFailureEvidence,
  ): void {
    recordSignalTelemetry(this.#options.telemetry, {
      name: `output.listener.${stage}`,
      source: "output-ingress",
      correlationId: message.correlationId,
      causationId: message.causationId,
      trace: {
        traceId: message.traceId,
        spanId: stableTelemetryId(
          `${message.traceId}:${message.requestId}:${stage}`,
        ),
      },
      ...(durationMs === undefined
        ? state.listenerStartedAt === undefined
          ? {}
          : { durationMs: this.#now() - state.listenerStartedAt }
        : { durationMs }),
      outcome:
        stage === "failed"
          ? "failure"
          : stage === "cancelled"
            ? "cancelled"
            : ["queued", "started", "progress"].includes(stage)
              ? "unknown"
              : "success",
      attributes: sanitizeTelemetryAttributes({
        connectionId: state.connectionId ?? "",
        ...(state.producer === undefined
          ? {}
          : {
              producerId: state.producer.producerId,
              instanceId: state.producer.instanceId,
              ...(state.producer.track?.id === undefined
                ? {}
                : { trackId: state.producer.track.id }),
              ...(state.producer.device?.id === undefined
                ? {}
                : { deviceId: state.producer.device.id }),
            }),
        connectionEpoch: message.connectionEpoch,
        jobId: message.jobId,
        passId: message.passId,
        requestId: message.requestId,
        listenerVersion: message.listenerVersion,
        ...("mode" in message ? { mode: message.mode } : {}),
        ...("config" in message && message.config !== undefined
          ? { config: message.config }
          : {}),
        ...("action" in message
          ? { action: message.action }
          : { status: message.status }),
        ...("reason" in message && message.reason !== undefined
          ? { reason: sanitizePersistedText(message.reason).slice(0, 512) }
          : {}),
        ...("observation" in message && message.observation !== undefined
          ? { observation: message.observation }
          : {}),
        ...("metricChunk" in message && message.metricChunk !== undefined
          ? {
              metricChunk: {
                metric: message.metricChunk.metric,
                chunkSequence: message.metricChunk.chunkSequence,
                recordOffset: message.metricChunk.recordOffset,
                slotOffset: message.metricChunk.slotOffset,
                recordCount: message.metricChunk.records.length,
                gapCount: message.metricChunk.gaps.length,
                digest: message.metricChunk.digest,
                descriptorDigest: message.metricChunk.descriptorDigest,
              },
            }
          : {}),
        ...("metricManifest" in message && message.metricManifest !== undefined
          ? { metricManifest: message.metricManifest }
          : {}),
        ...("nativeArm" in message && message.nativeArm !== undefined
          ? { nativeArm: message.nativeArm }
          : {}),
        ...("nativeReady" in message && message.nativeReady !== undefined
          ? { nativeReady: message.nativeReady }
          : {}),
        ...("nativeLaunch" in message && message.nativeLaunch !== undefined
          ? { nativeLaunch: message.nativeLaunch }
          : {}),
        ...("nativeSourceCoverage" in message &&
        message.nativeSourceCoverage !== undefined
          ? { nativeSourceCoverage: message.nativeSourceCoverage }
          : {}),
        ...("nativeLifecycle" in message &&
        message.nativeLifecycle !== undefined
          ? { nativeLifecycle: message.nativeLifecycle }
          : {}),
        ...(failureEvidence === undefined ? {} : { failureEvidence }),
      }),
    });
    if (stage === "failed" && "status" in message) {
      const attribution = {
        correlationId: message.correlationId,
        causationId: message.causationId,
        trace: {
          traceId: message.traceId,
          spanId: stableTelemetryId(
            `${message.traceId}:${message.requestId}:rejection`,
          ),
        },
      };
      const attributes = sanitizeTelemetryAttributes({
        connectionId: state.connectionId,
        producerId: state.producer?.producerId,
        instanceId: state.producer?.instanceId,
        connectionEpoch: message.connectionEpoch,
        jobId: message.jobId,
        passId: message.passId,
        requestId: message.requestId,
        status: message.status,
        reason: message.reason,
        sourceEvidence:
          failureEvidence !== undefined
            ? "application-rejection"
            : "not-reported",
      });
      recordSignalTelemetry(this.#options.telemetry, {
        ...attribution,
        name: "output.listener.rejection.observed",
        source: "output-ingress",
        outcome: "failure",
        attributes,
      });
      if (failureEvidence === undefined)
        recordSignalTelemetry(this.#options.telemetry, {
          ...attribution,
          name: "output.listener.diagnostics.coverage-gap",
          source: "output-ingress",
          level: "warn",
          outcome: "unknown",
          attributes: {
            ...attributes,
            coverageReason: "source-evidence-not-reported",
          },
        });
    }
  }

  #finishListenerControl(
    requestId: string,
    reply?: ListenerReply,
    error?: Error,
    stage = "failed",
  ): void {
    const pending = this.#listenerControls.get(requestId);
    if (!pending) return;
    this.#listenerControls.delete(requestId);
    pending.cleanup();
    this.#listenerTelemetry(
      reply
        ? reply.status === "failed"
          ? "failed"
          : reply.status === "cancelled"
            ? "cancelled"
            : "completed"
        : stage,
      pending.state,
      reply ?? pending.control,
      this.#now() - pending.startedAt,
    );
    if (error) pending.reject(error);
    else if (reply) pending.resolve(reply);
  }

  async #listen(): Promise<SignalIngressEndpoint> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.#server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.#server.off("error", onError);
        resolve();
      };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(this.#options.port, this.#options.host);
    });
    const address = this.#server.address();
    if (address === null || typeof address === "string") {
      await this.#closeServer();
      throw new Error("Signal ingress server did not expose a TCP address");
    }
    const endpoint = { host: this.#options.host, port: address.port };
    const descriptor: SignalIngressDiscoveryDescriptor = {
      ...endpoint,
      protocol: "newline-delimited-json",
      protocolVersion: PRODUCER_PROTOCOL_VERSION,
      maxFrameBytes: this.#options.maxFrameBytes,
      ...(this.#options.secretPath === undefined
        ? {}
        : { secretPath: this.#options.secretPath }),
      ...(this.#options.independentMetricListeners
        ? {
            listenerVersions: [5] as const,
            listenerCapabilities: SUPPORTED_LISTENER_CAPABILITIES,
          }
        : {}),
      producerDiagnostics: [WRITE_DIAGNOSTIC_CAPABILITY],
    };
    const descriptorStartedAt = this.#now();
    if (this.#legacyDescriptor) {
      for (const stage of ["queued", "started"])
        recordSignalTelemetry(this.#options.telemetry, {
          name: `output.ingress.legacy-discovery-${stage}`,
          source: "output-ingress",
          attributes: { compatibility: "installed-midi-producers" },
        });
    }
    try {
      await this.#descriptor?.write(descriptor);
      await this.#legacyDescriptor?.write(descriptor);
      if (this.#legacyDescriptor)
        recordSignalTelemetry(this.#options.telemetry, {
          name: "output.ingress.legacy-discovery-published",
          source: "output-ingress",
          outcome: "success",
          durationMs: this.#now() - descriptorStartedAt,
          attributes: { compatibility: "installed-midi-producers" },
        });
    } catch (error) {
      if (this.#legacyDescriptor)
        recordSignalTelemetry(this.#options.telemetry, {
          name: "output.ingress.legacy-discovery-failed",
          source: "output-ingress",
          outcome: "failure",
          durationMs: this.#now() - descriptorStartedAt,
          attributes: { compatibility: "installed-midi-producers" },
        });
      for (const state of this.#clients) {
        state.socket.destroy();
        this.#cleanupClient(state);
      }
      await this.#closeServer();
      await this.#descriptor?.remove();
      await this.#legacyDescriptor?.remove();
      throw error;
    }
    this.#started = true;
    this.#idleTimer = setInterval(
      () => this.#checkIdleClients(),
      this.#options.idleCheckIntervalMs,
    );
    this.#idleTimer.unref();
    this.#options.onStatus?.({ kind: "listening", ...endpoint });
    return endpoint;
  }

  #accept(socket: Socket): void {
    socket.setNoDelay(true);
    const state: ClientState = {
      socket,
      buffer: Buffer.alloc(0),
      queue: [],
      pendingMetricChunks: 0,
      pumping: false,
      closing: false,
      connectionId: undefined,
      producer: undefined,
      lastHeartbeatAt: this.#now(),
      lastSequence: -1,
      listenerSequence: -1,
      listenerPhase: "idle",
      listenerResults: 0,
    };
    this.#clients.add(state);
    socket.on("data", (chunk) => this.#receive(state, chunk));
    socket.on("error", (error) => {
      this.#diagnostic("socket-error", error.message, state.connectionId);
    });
    socket.on("close", () => this.#cleanupClient(state));
  }

  #receive(state: ClientState, chunk: Buffer): void {
    if (state.closing) {
      return;
    }
    state.buffer = Buffer.concat([state.buffer, chunk]);
    while (true) {
      const newline = state.buffer.indexOf(0x0a);
      if (newline === -1) {
        if (state.buffer.byteLength > this.#options.maxFrameBytes) {
          void this.#fail(
            state,
            "frame-too-large",
            `Frame exceeds ${this.#options.maxFrameBytes} bytes`,
            true,
          );
        }
        break;
      }
      if (newline > this.#options.maxFrameBytes) {
        void this.#fail(
          state,
          "frame-too-large",
          `Frame exceeds ${this.#options.maxFrameBytes} bytes`,
          true,
        );
        return;
      }
      const line = state.buffer.subarray(0, newline).toString("utf8");
      state.buffer = state.buffer.subarray(newline + 1);
      let input: unknown;
      try {
        input = JSON.parse(line);
      } catch {
        void this.#fail(
          state,
          "malformed-json",
          "Malformed JSON",
          true,
          undefined,
          this.#now(),
        );
        return;
      }
      const metricChunk =
        typeof input === "object" &&
        input !== null &&
        "type" in input &&
        input.type === "listener.result" &&
        "metricChunk" in input;
      const continuous =
        state.metricStream !== undefined ||
        String(state.listenerOwner?.config?.geometry.schema) ===
          "metric-listening-geometry/v2";
      if (
        state.queue.length >= this.#options.maxOutstandingMessages ||
        (continuous &&
          metricChunk &&
          state.pendingMetricChunks >=
            (state.metricStream?.maxPendingChunks ??
              MAX_METRIC_RECORD_PENDING_CHUNKS))
      ) {
        void this.#fail(
          state,
          "backpressure",
          "Too many outstanding producer messages",
          true,
        );
        return;
      }
      if (metricChunk) state.pendingMetricChunks += 1;
      state.queue.push({ input, receivedAt: this.#now(), metricChunk });
    }
    this.#pump(state);
  }

  #pump(state: ClientState): void {
    if (state.pumping || state.closing) {
      return;
    }
    state.pumping = true;
    socketPause(state.socket);
    void (async () => {
      try {
        while (!state.closing) {
          const entry = state.queue.shift();
          if (entry === undefined) {
            break;
          }
          try {
            await this.#handleLine(state, entry.input, entry.receivedAt);
          } finally {
            if (entry.metricChunk) state.pendingMetricChunks -= 1;
          }
          delete state.processing;
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Unknown ingress error";
        await this.#fail(state, "internal-error", message, true);
      } finally {
        delete state.processing;
        state.pumping = false;
        if (!state.closing) {
          state.socket.resume();
          if (state.queue.length > 0) {
            this.#pump(state);
          }
        }
      }
    })();
  }

  async #handleLine(
    state: ClientState,
    input: unknown,
    receivedAt: number,
  ): Promise<void> {
    const requestId = extractRequestId(input);
    const version = extractProtocolVersion(input);
    if (version !== undefined && version !== PRODUCER_PROTOCOL_VERSION) {
      await this.#fail(
        state,
        "unsupported-version",
        `Unsupported producer protocol version ${describeValue(version)}`,
        true,
        requestId,
        receivedAt,
      );
      return;
    }
    // Optional diagnostics cannot turn a valid heartbeat into a capture failure.
    let diagnostics: unknown;
    if (
      typeof input === "object" &&
      input !== null &&
      "type" in input &&
      input.type === "producer.heartbeat" &&
      "diagnostics" in input
    ) {
      const { diagnostics: batch, ...heartbeat } = input;
      diagnostics = batch;
      input = heartbeat;
    }
    const parsed = producerMessageSchema.safeParse(input);
    if (!parsed.success) {
      await this.#fail(
        state,
        "invalid-message",
        parsed.error.issues[0]?.message ?? "Invalid producer message",
        true,
        requestId,
        receivedAt,
        {
          checkId: "ingress.message-schema",
          coverage: "partial",
          facts: [ingressFact("message.schemaValid", false, true)],
          schemaIssues: parsed.error.issues.slice(0, 16).map((issue) => ({
            code: issue.code,
            path: boundedMessage(issue.path.map(String).join(".")),
          })),
        },
      );
      return;
    }
    const message = parsed.data;
    state.processing = {
      requestId: message.requestId,
      messageType: message.type,
      phase: "dispatch",
      receivedAt,
      listenerPhaseAtDispatch: state.listenerPhase,
      listenerOwnerPresentAtDispatch: state.listenerOwner !== undefined,
    };
    const traceId =
      message.type === "signal.frame" && state.connectionId !== undefined
        ? stableTelemetryId(
            `output-signal:${state.connectionId}:${message.sequence}`,
          )
        : stableTelemetryId(`output-ingress-request:${message.requestId}`);
    recordSignalTelemetry(this.#options.telemetry, {
      name: "output.ingress.received",
      source: "output-ingress",
      correlationId: message.requestId,
      occurredAt: new Date(receivedAt).toISOString(),
      durationMs: this.#now() - receivedAt,
      trace: { traceId, spanId: traceId },
      attributes: {
        requestId: message.requestId,
        messageType: message.type,
        ...(state.connectionId === undefined
          ? {}
          : { connectionId: state.connectionId }),
        ...(message.type === "signal.frame"
          ? { sequence: message.sequence, capturedAt: message.capturedAt }
          : {}),
      },
    });
    if (message.type === "producer.hello") {
      await this.#hello(state, message);
      return;
    }
    if (state.connectionId === undefined || state.producer === undefined) {
      await this.#fail(
        state,
        "authentication-required",
        "producer.hello is required before other messages",
        true,
        message.requestId,
      );
      return;
    }
    switch (message.type) {
      case "producer.heartbeat":
        state.lastHeartbeatAt = this.#now();
        this.#options.registry.heartbeat(state.connectionId);
        if (diagnostics !== undefined)
          this.#producerDiagnostics(state, diagnostics);
        else this.#rememberDiagnosticReceipt(state, message);
        await this.#ack(state, message.requestId, "heartbeat");
        break;
      case "signal.frame":
        if (message.sequence <= state.lastSequence) {
          await this.#fail(
            state,
            "sequence-replay",
            `Sequence ${message.sequence} does not exceed ${state.lastSequence}`,
            false,
            message.requestId,
          );
          return;
        }
        await this.#route(state, message, receivedAt);
        break;
      case "producer.disconnect":
        await this.#ack(state, message.requestId, "disconnect");
        state.closing = true;
        state.socket.end();
        break;
      case "listener.reply":
      case "listener.result":
        await this.#listenerMessage(state, message);
        break;
    }
  }

  async #hello(
    state: ClientState,
    message: Extract<
      ReturnType<typeof producerMessageSchema.parse>,
      { type: "producer.hello" }
    >,
  ): Promise<void> {
    if (state.connectionId !== undefined) {
      await this.#fail(
        state,
        "already-authenticated",
        "This socket is already authenticated",
        true,
        message.requestId,
      );
      return;
    }
    if (!this.#matchesSecret(message.secret)) {
      await this.#fail(
        state,
        "authentication-failed",
        "Producer authentication failed",
        true,
        message.requestId,
      );
      return;
    }
    if (
      message.listener !== undefined &&
      !this.#options.independentMetricListeners
    ) {
      await this.#fail(
        state,
        "unsupported-version",
        "Independent metric listener integration is not enabled",
        true,
        message.requestId,
      );
      return;
    }
    if (
      (message.listener !== undefined &&
        (message.producer.signalKind !== "audio" ||
          message.producer.schemaVersion !==
            LISTENER_METRIC_PRODUCER_SCHEMA_VERSION ||
          message.producer.track?.id === undefined ||
          message.producer.device?.id === undefined)) ||
      ([
        "audio-observation/v1",
        "audio-observation/v2",
        LISTENER_METRIC_PRODUCER_SCHEMA_VERSION,
      ].includes(message.producer.schemaVersion) &&
        message.listener === undefined)
    ) {
      await this.#fail(
        state,
        "invalid-message",
        "Audio observations require negotiated listener capability and track/device binding",
        true,
        message.requestId,
      );
      return;
    }
    const live = this.#liveInstances.get(message.producer.instanceId);
    if (live !== undefined && !live.closing) {
      await this.#fail(
        state,
        "duplicate-instance",
        `Producer instance ${message.producer.instanceId} is already connected`,
        true,
        message.requestId,
      );
      return;
    }
    if (
      message.listener &&
      [...this.#liveInstances.values()].some(
        (candidate) =>
          !candidate.closing &&
          candidate.producer?.producerId === message.producer.producerId,
      )
    ) {
      await this.#fail(
        state,
        "duplicate-instance",
        "Listener producer already has an active connection",
        true,
        message.requestId,
      );
      return;
    }
    const connectionId = randomUUID();
    state.connectionId = connectionId;
    state.producer = message.producer;
    if (message.listener) state.listener = message.listener;
    state.lastHeartbeatAt = this.#now();
    this.#liveInstances.set(message.producer.instanceId, state);
    try {
      this.#options.registry.register(connectionId, message.producer);
    } catch (error) {
      this.#liveInstances.delete(message.producer.instanceId);
      state.connectionId = undefined;
      state.producer = undefined;
      throw error;
    }
    this.#options.onStatus?.({
      kind: "producer-connected",
      connectionId,
      producerId: message.producer.producerId,
      instanceId: message.producer.instanceId,
    });
    await this.#ack(state, message.requestId, "hello", connectionId);
  }

  async #listenerMessage(
    state: ClientState,
    message: ListenerReply | ListenerResult,
  ): Promise<void> {
    if (message.reason !== undefined)
      message.reason = sanitizePersistedText(message.reason).slice(0, 512);
    const owner = state.listenerOwner;
    if (
      !state.listener ||
      !owner ||
      message.listenerVersion !== state.listener.version ||
      message.listenerVersion !== owner.listenerVersion ||
      message.mode !== owner.mode ||
      message.listenerId !== state.producer?.producerId ||
      message.connectionId !== state.connectionId ||
      message.generation !== owner.generation ||
      message.correlationId !== owner.correlationId ||
      message.causationId !== owner.causationId ||
      message.connectionEpoch !== state.listener.connectionEpoch ||
      message.jobId !== owner.jobId ||
      message.passId !== owner.passId ||
      message.traceId !== owner.traceId
    ) {
      await this.#fail(
        state,
        "route-rejected",
        "Listener epoch or ownership mismatch",
        true,
        message.requestId,
        this.#now(),
        {
          checkId: "ingress.listener-ownership",
          facts: [
            ingressFact(
              "listener.registered",
              state.listener !== undefined,
              true,
            ),
            ingressFact("listener.ownerPresent", owner !== undefined, true),
            ingressFact(
              "listener.version",
              message.listenerVersion,
              owner?.listenerVersion ?? "unavailable",
            ),
            ingressFact(
              "listener.connectionEpoch",
              message.connectionEpoch,
              state.listener?.connectionEpoch ?? "unavailable",
            ),
            ingressFact(
              "listener.jobId",
              message.jobId,
              owner?.jobId ?? "unavailable",
            ),
            ingressFact(
              "listener.passId",
              message.passId,
              owner?.passId ?? "unavailable",
            ),
            ingressFact(
              "listener.traceId",
              message.traceId,
              owner?.traceId ?? "unavailable",
            ),
            ...("mode" in message && owner && "mode" in owner
              ? [ingressFact("listener.mode", message.mode, owner.mode)]
              : []),
          ],
        },
      );
      return;
    }
    if (state.processing)
      state.processing.owner = {
        traceId: owner.traceId,
        correlationId: owner.correlationId,
        causationId: owner.causationId,
        jobId: owner.jobId,
        passId: owner.passId,
      };
    if (message.sequence !== state.listenerSequence + 1) {
      const detail: ListenerRejectionDetail = {
        checkId: "ingress.listener-sequence",
        facts: [
          ingressFact(
            "message.sequence",
            message.sequence,
            state.listenerSequence + 1,
          ),
        ],
      };
      this.#publishListenerFailure(
        state,
        "sequence_gap",
        detail,
        message.requestId,
      );
      await this.#fail(
        state,
        "sequence-replay",
        "Listener sequences must be contiguous",
        true,
        message.requestId,
        this.#now(),
        detail,
      );
      return;
    }
    state.listenerSequence = message.sequence;
    state.lastHeartbeatAt = this.#now();
    if (message.type === "listener.reply") {
      const pending = this.#listenerControls.get(message.requestId);
      if (
        !pending ||
        pending.state !== state ||
        pending.control.correlationId !== message.correlationId ||
        pending.control.causationId !== message.causationId ||
        (message.status !== "failed" &&
          message.status !==
            (pending.control.action === "prepare"
              ? "ready"
              : pending.control.action === "arm"
                ? "armed"
                : "cancelled"))
      ) {
        await this.#fail(
          state,
          "route-rejected",
          "Unexpected listener control reply",
          true,
          message.requestId,
          this.#now(),
          {
            checkId: "ingress.control-reply",
            facts: [
              ingressFact("control.pending", pending !== undefined, true),
              ingressFact(
                "control.connectionMatches",
                pending?.state === state,
                true,
              ),
              ingressFact(
                "control.correlationId",
                message.correlationId,
                pending?.control.correlationId ?? "unavailable",
              ),
              ingressFact(
                "control.causationId",
                message.causationId,
                pending?.control.causationId ?? "unavailable",
              ),
              ingressFact(
                "control.status",
                message.status,
                pending?.control.action === "prepare"
                  ? "ready"
                  : pending?.control.action === "arm"
                    ? "armed"
                    : "cancelled",
              ),
            ],
          },
        );
        return;
      }
      {
        try {
          this.#assertMetricReply(state, owner, message);
        } catch (cause) {
          await this.#fail(
            state,
            "route-rejected",
            cause instanceof Error
              ? cause.message
              : "Invalid native metric reply",
            true,
            message.requestId,
            this.#now(),
            this.#proofRejection(state, owner, message, cause),
          );
          return;
        }
      }
      if (
        state.listenerPhase !== "cancelling" ||
        pending.control.action === "cancel"
      ) {
        state.listenerPhase =
          message.status === "ready"
            ? "ready"
            : message.status === "armed"
              ? "armed"
              : "idle";
        if (state.listenerPhase === "idle") {
          delete state.listenerOwner;
          delete state.listenerDeadline;
          delete state.nativeMetricReady;
          delete state.nativeMetricArm;
          delete state.nativeMetricLaunch;
          delete state.metricStream;
          delete state.metricStreamState;
          delete state.metricLifecycleReceipts;
          delete state.metricLifecycleEpoch;
        }
      }
      this.#rememberDiagnosticReceipt(state, message);
      this.#finishListenerControl(message.requestId, message);
      if (message.status === "cancelled" || message.status === "failed") {
        for (const [requestId, other] of this.#listenerControls) {
          if (other.state === state)
            this.#finishListenerControl(
              requestId,
              undefined,
              new Error("Listener operation ended"),
              "cancelled",
            );
        }
      }
    } else {
      if (
        state.listenerPhase !== "armed" &&
        state.listenerPhase !== "cancelling" &&
        !(
          message.status === "failed" ||
          message.status === "cancelled" ||
          (message.status === "progress" &&
            message.nativeLaunch === undefined &&
            message.nativeLifecycle !== undefined)
        )
      ) {
        await this.#fail(
          state,
          "route-rejected",
          "Listener result received before arm readiness",
          true,
          message.requestId,
        );
        return;
      }
      if (
        message.correlationId !== owner.correlationId ||
        message.causationId !== owner.causationId
      ) {
        await this.#fail(
          state,
          "route-rejected",
          "Listener result correlation or causation mismatch",
          true,
          message.requestId,
        );
        return;
      }
      state.listenerResults += 1;
      try {
        const validation = this.#assertMetricResult(state, owner, message);
        if (validation !== undefined) await validation;
      } catch (cause) {
        await this.#fail(
          state,
          "route-rejected",
          cause instanceof Error
            ? cause.message
            : "Listener observation attribution or capture bounds mismatch",
          true,
          message.requestId,
          this.#now(),
          this.#proofRejection(state, owner, message, cause),
        );
        return;
      }
      this.#metricLifecycleTelemetry(state, message);
      this.#rememberDiagnosticReceipt(state, message);
      this.#listenerTelemetry(
        message.status === "progress"
          ? "progress"
          : message.status === "completed" || message.status === "partial"
            ? "completed"
            : message.status === "cancelled"
              ? "cancelled"
              : "failed",
        state,
        message,
      );
      if (state.processing) state.processing.phase = "result-delivery";
      const delivery = this.#emitListenerResult(state, message);
      if (delivery !== undefined) await delivery;
      const awaitingMetricCancellationReply =
        state.listenerPhase === "cancelling" && message.status === "cancelled";
      if (
        message.status !== "progress" &&
        (state.listenerPhase !== "cancelling" ||
          !awaitingMetricCancellationReply)
      ) {
        if (state.processing) state.processing.phase = "terminal-release";
        delete state.listenerOwner;
        delete state.listenerDeadline;
        delete state.nativeMetricReady;
        delete state.nativeMetricArm;
        delete state.nativeMetricLaunch;
        delete state.metricStream;
        delete state.metricStreamState;
        delete state.metricLifecycleReceipts;
        delete state.metricLifecycleEpoch;
        state.listenerPhase = "idle";
      }
      if (message.status !== "progress") {
        for (const [requestId, pending] of this.#listenerControls) {
          if (
            pending.state === state &&
            !(
              awaitingMetricCancellationReply &&
              pending.control.action === "cancel"
            )
          )
            this.#finishListenerControl(
              requestId,
              undefined,
              new Error(message.reason ?? "Metric listener operation ended"),
              message.status === "cancelled" ? "cancelled" : "failed",
            );
        }
      }
    }
    await this.#ack(state, message.requestId, "listener");
  }

  #assertMetricReply(
    state: ClientState,
    owner: ListenerControlMetric,
    message: ListenerReplyMetric,
  ): void {
    if (message.status === "ready") {
      if (!message.nativeReady || state.nativeMetricReady)
        throw new Error("native_metric_unexpected_ready");
      const proof = assertNativeMetricReadyProof(
        message.nativeReady,
        this.#metricExpectation(
          owner,
          state,
          message.nativeReady.ownership.nativeEpoch,
        ),
      );
      if (
        state.metricLifecycleEpoch !== undefined &&
        proof.ownership.nativeEpoch !== state.metricLifecycleEpoch
      )
        throw new Error("native_metric_lifecycle_epoch_mismatch");
      if (
        proof.ownership.nativeEpoch <= (state.metricEpochHighwater ?? 0) ||
        (state.lastMetricCounter !== undefined &&
          proof.before.frames[0]![4] <= state.lastMetricCounter)
      )
        throw new Error("native_metric_ready_replay");
      state.nativeMetricReady = proof;
      state.metricEpochHighwater = proof.ownership.nativeEpoch;
      state.lastMetricCounter = proof.before.frames.at(-1)![4];
    } else if (message.status === "armed") {
      if (
        !state.nativeMetricReady ||
        !message.nativeArm ||
        state.nativeMetricArm
      )
        throw new Error("native_metric_unexpected_arm");
      const proof = assertNativeMetricArmProof(
        message.nativeArm,
        this.#metricExpectation(owner, state),
      );
      if (
        state.lastMetricCounter !== undefined &&
        (proof.before.frames.at(-1)![4] < state.lastMetricCounter ||
          proof.receipt.timing[5] < state.lastMetricCounter)
      )
        throw new Error("native_metric_arm_counter_replay");
      state.nativeMetricArm = proof;
      state.lastMetricCounter = proof.receipt.timing[5];
    }
  }

  #assertMetricResult(
    state: ClientState,
    owner: ListenerControlMetric,
    message: ListenerResultMetric,
  ): void | Promise<void> {
    const resultLimit = state.metricStream
      ? 8192 +
        state.metricStream.requestedMetrics.reduce(
          (sum, metric) =>
            sum +
            metricRecordStreamExpectedCoverage(state.metricStream!, metric)
              .expectedRecords,
          0,
        )
      : 1024;
    if (state.listenerResults > resultLimit)
      throw new Error("native_metric_result_quota_exceeded");
    const epoch =
      state.nativeMetricReady?.ownership.nativeEpoch ??
      state.metricLifecycleEpoch;
    if (
      message.nativeLifecycle &&
      epoch !== undefined &&
      message.nativeLifecycle.nativeEpoch !== epoch
    )
      throw new Error("native_metric_lifecycle_epoch_mismatch");
    const lifecycle = message.nativeLifecycle;
    if (lifecycle) {
      if (
        owner.config?.scope !== NATIVE_CONTINUOUS_METRIC_LISTENING_SCOPE &&
        (lifecycle.elapsedMs > 120_000 ||
          (lifecycle.durationMs !== undefined &&
            lifecycle.durationMs > 120_000))
      )
        throw new Error("native_metric_lifecycle_duration");
      const signature = stableTelemetryId(JSON.stringify(lifecycle));
      const previous = state.metricLifecycleReceipts?.get(lifecycle.eventId);
      if (previous !== undefined && previous !== signature)
        throw new Error("native_metric_lifecycle_mutated");
      if (
        previous === undefined &&
        (state.metricLifecycleReceipts?.size ?? 0) >=
          (state.metricStream ? 8192 : 1024)
      )
        throw new Error("native_metric_lifecycle_quota_exceeded");
    }
    if (message.nativeLaunch) {
      if (!state.nativeMetricArm || state.nativeMetricLaunch)
        throw new Error("native_metric_unexpected_launch");
      nativeMetricLaunchCoordinates(
        state.nativeMetricArm,
        message.nativeLaunch,
        this.#metricExpectation(owner, state),
      );
      if (
        state.lastMetricCounter !== undefined &&
        message.nativeLaunch.clock[4] < state.lastMetricCounter
      )
        throw new Error("native_metric_launch_counter_replay");
      state.nativeMetricLaunch = structuredClone(message.nativeLaunch);
      state.lastMetricCounter = message.nativeLaunch.clock[4];
    }
    if (
      message.metricStream !== undefined ||
      message.metricChunk !== undefined ||
      message.metricManifest !== undefined
    )
      return this.#assertStreamResult(state, owner, message);
    if (state.metricStream && message.observation !== undefined)
      throw new Error("native_metric_stream_whole_result_forbidden");
    if (message.status === "completed" || message.status === "partial") {
      const proof = message.nativeSourceCoverage;
      if (
        state.listenerPhase === "cancelling" ||
        !message.observation ||
        !proof ||
        !state.nativeMetricArm ||
        !state.nativeMetricLaunch ||
        JSON.stringify(proof.armed) !== JSON.stringify(state.nativeMetricArm) ||
        JSON.stringify(proof.launched) !==
          JSON.stringify(state.nativeMetricLaunch)
      )
        throw new Error("native_metric_capture_proof_binding_mismatch");
      assertNativeMetricObservationSource(
        proof,
        message.observation,
        legacyMetricControlExpectation(this.#metricExpectation(owner, state)),
      );
      state.lastMetricCounter = proof.after.frames.at(-1)![4];
    }
  }

  async #assertStreamResult(
    state: ClientState,
    owner: ListenerControlMetric,
    message: ListenerResultMetric,
  ): Promise<void> {
    if (
      !state.listener?.capabilities.some(
        (capability) =>
          String(capability) === METRIC_CONTINUOUS_LISTENING_CAPABILITY,
      ) ||
      owner.config?.scope !== NATIVE_CONTINUOUS_METRIC_LISTENING_SCOPE ||
      owner.mode !== owner.config.mode ||
      !state.nativeMetricArm ||
      !state.nativeMetricLaunch ||
      // Already-sent progress must still pass ownership and sequence checks
      // while the capture drains. A manifest cannot commit after cancellation.
      (state.listenerPhase === "cancelling" && message.status !== "progress")
    )
      throw new Error("native_metric_stream_not_admitted");
    if (message.metricStream !== undefined) {
      const descriptor = expandMetricRecordStreamAdmission(
        message.metricStream,
      );
      const expected = owner.config;
      const g = descriptor.geometry;
      const observed = nativeMetricObservedPlayback(
        expected,
        state.nativeMetricArm,
        state.nativeMetricLaunch,
      );
      if (
        state.metricStream !== undefined ||
        canonicalMetricRecordJson(descriptor.ownership) !==
          canonicalMetricRecordJson(state.nativeMetricArm.ownership) ||
        canonicalMetricRecordJson(descriptor.source) !==
          canonicalMetricRecordJson(observed.source) ||
        g.startBeat !== observed.startBeat ||
        g.endBeat !== observed.endBeat ||
        canonicalMetricRecordJson(descriptor.requestedMetrics) !==
          canonicalMetricRecordJson(expected.requestedMetrics) ||
        canonicalMetricRecordJson(descriptor.timingPolicy) !==
          canonicalMetricRecordJson(expected.timingPolicy) ||
        g.startSample !== state.nativeMetricLaunch.timing[6] ||
        (
          ["sampleRate", "vectorSize", "tempoBpm", "totalSamples"] as const
        ).some((field) => g[field] !== expected.geometry[field])
      )
        throw new Error("native_metric_stream_descriptor_binding_mismatch");
      state.metricStreamState = await createMetricRecordStreamState(descriptor);
      state.metricStream = descriptor;
      return;
    }
    if (!state.metricStream || !state.metricStreamState)
      throw new Error("native_metric_stream_descriptor_required");
    if (message.metricChunk !== undefined) {
      message.metricChunk = prepareMetricRecordChunk(message.metricChunk);
      state.metricStreamState = await acceptMetricRecordChunk(
        state.metricStream,
        state.metricStreamState,
        message.metricChunk,
      );
      verifiedChunkResults.add(freezeEvidence(message));
      return;
    }
    if (message.metricManifest !== undefined) {
      const manifest = await verifyMetricRecordStreamManifest(
        state.metricStream,
        state.metricStreamState,
        message.metricManifest,
      );
      if (
        canonicalMetricRecordJson(manifest.nativeProof.launch) !==
        canonicalMetricRecordJson(state.nativeMetricLaunch)
      )
        throw new Error("native_metric_stream_launch_replaced");
      state.lastMetricCounter = manifest.nativeProof.clock.frames.at(-1)![4];
    }
  }

  #metricLifecycleTelemetry(
    state: ClientState,
    message: ListenerResultMetric,
  ): void {
    const lifecycle = message.nativeLifecycle;
    if (!lifecycle || state.metricLifecycleReceipts?.has(lifecycle.eventId))
      return;
    state.metricLifecycleReceipts ??= new Map();
    state.metricLifecycleEpoch ??= lifecycle.nativeEpoch;
    state.metricLifecycleReceipts.set(
      lifecycle.eventId,
      stableTelemetryId(JSON.stringify(lifecycle)),
    );
    recordSignalTelemetry(this.#options.telemetry, {
      id: lifecycle.eventId,
      name:
        lifecycle.metric === undefined
          ? `output.listener.native.${lifecycle.stage}`
          : `output.listener.native.metric.${lifecycle.metric}.${lifecycle.stage}`,
      source: "output-ingress",
      trace: { traceId: message.traceId, spanId: lifecycle.eventId },
      correlationId: message.correlationId,
      causationId: lifecycle.causationId,
      ...(lifecycle.durationMs === undefined
        ? {}
        : { durationMs: lifecycle.durationMs }),
      outcome:
        lifecycle.stage === "failed"
          ? "failure"
          : lifecycle.stage === "cancelled"
            ? "cancelled"
            : lifecycle.stage === "completed"
              ? "success"
              : "unknown",
      level: lifecycle.stage === "failed" ? "error" : "info",
      attributes: sanitizeTelemetryAttributes({
        listenerId: message.listenerId,
        producerId: state.producer?.producerId,
        instanceId: state.producer?.instanceId,
        trackId: state.producer?.track?.id,
        deviceId: state.producer?.device?.id,
        connectionId: message.connectionId,
        connectionEpoch: message.connectionEpoch,
        generation: message.generation,
        nativeEpoch: lifecycle.nativeEpoch,
        jobId: message.jobId,
        passId: message.passId,
        mode: message.mode,
        ownerPhase: state.listenerPhase,
        lifecycle,
      }),
    });
  }

  #proofRejection(
    state: ClientState,
    owner: ListenerControl,
    message: ListenerReply | ListenerResult,
    cause: unknown,
  ): ListenerRejectionDetail {
    const code =
      cause instanceof Error && /^[a-z][a-z0-9_]{0,100}$/u.test(cause.message)
        ? cause.message
        : "native-proof-validation";
    const metric = message;
    const ready =
      metric?.type === "listener.reply" ? metric.nativeReady : undefined;
    const arm =
      metric?.type === "listener.reply"
        ? metric.nativeArm
        : metric?.nativeSourceCoverage?.armed;
    const actualConfig = ready?.config ?? arm?.config;
    const expectedConfig = owner.config;
    const actualEpoch =
      ready?.ownership.nativeEpoch ??
      arm?.ownership.nativeEpoch ??
      (metric?.type === "listener.result"
        ? (metric.nativeLaunch?.ownership.nativeEpoch ??
          metric.nativeLifecycle?.nativeEpoch)
        : undefined);
    const expectedEpoch = state.nativeMetricReady?.ownership.nativeEpoch;
    return {
      checkId: `ingress.${code}`,
      coverage: "partial",
      facts: [
        ingressFact("proof.accepted", false, true),
        ingressFact(
          "metric.readyAccepted",
          state.nativeMetricReady !== undefined,
          true,
        ),
        ingressFact(
          "metric.armAccepted",
          state.nativeMetricArm !== undefined,
          true,
        ),
        ingressFact(
          "metric.launchAccepted",
          state.nativeMetricLaunch !== undefined,
          true,
        ),
        ingressFact(
          "metric.nativeEpoch",
          actualEpoch,
          expectedEpoch ?? (state.metricEpochHighwater ?? 0) + 1,
          expectedEpoch === undefined ? "at-least" : "equal",
        ),
        ...(ready
          ? [
              ingressFact(
                "metric.readyFirstCounter",
                ready.before.frames[0]![4],
                Math.max(ready.disarmCounter, state.lastMetricCounter ?? -1) +
                  1,
                "at-least",
              ),
            ]
          : []),
        ...(arm && state.lastMetricCounter !== undefined
          ? [
              ingressFact(
                "metric.armCounter",
                arm.receipt.timing[5],
                state.lastMetricCounter,
                "at-least",
              ),
            ]
          : []),
        ...(expectedConfig
          ? [
              ...(
                [
                  "sampleRate",
                  "vectorSize",
                  "tempoBpm",
                  "startBeat",
                  "endBeat",
                  "totalSamples",
                ] as const
              ).map((field) =>
                ingressFact(
                  `metric.config.${field}`,
                  actualConfig?.geometry[field],
                  expectedConfig.geometry[field],
                ),
              ),
              ingressFact(
                "metric.config.requestedMetrics",
                actualConfig?.requestedMetrics.join(","),
                expectedConfig.requestedMetrics.join(","),
              ),
              ...(expectedConfig.attacks
                ? [
                    ingressFact(
                      "metric.config.attackThresholdDb",
                      actualConfig?.attacks?.thresholdDb,
                      expectedConfig.attacks.thresholdDb,
                    ),
                    ingressFact(
                      "metric.config.attackMinSpacingSamples",
                      actualConfig?.attacks?.minSpacingSamples,
                      expectedConfig.attacks.minSpacingSamples,
                    ),
                  ]
                : []),
            ]
          : []),
      ],
    };
  }

  #emitListenerResult(
    state: ClientState,
    result: ListenerResult,
    failureEvidence?: ListeningFailureEvidence,
  ): void | Promise<void> {
    if (
      !state.connectionId ||
      !state.producer ||
      state.producer.track?.id === undefined ||
      state.producer.device?.id === undefined
    )
      return;
    const deliveries: Promise<void>[] = [];
    for (const callback of this.#resultListeners) {
      try {
        const delivery = callback({
          connectionId: state.connectionId,
          binding: {
            trackId: state.producer.track.id,
            deviceId: state.producer.device.id,
          },
          producer: structuredClone(state.producer),
          result: verifiedChunkResults.has(result)
            ? result
            : structuredClone(result),
          ...(failureEvidence === undefined
            ? {}
            : { failureEvidence: structuredClone(failureEvidence) }),
        });
        if (delivery !== undefined) deliveries.push(delivery);
      } catch {
        this.#diagnostic(
          "internal-error",
          "Listener result subscriber failed",
          state.connectionId,
        );
      }
    }
    if (deliveries.length) return Promise.all(deliveries).then(() => {});
  }

  #publishListenerFailure(
    state: ClientState,
    reason: string,
    detail?: ListenerRejectionDetail,
    requestId?: string,
  ): void {
    const owner = state.listenerOwner;
    if (!owner) return;
    const result = producerMessageSchema.parse({
      type: "listener.result",
      protocolVersion: 1,
      listenerVersion: owner.listenerVersion,
      ...{
        mode: owner.mode,
        listenerId: owner.listenerId,
        connectionId: owner.connectionId,
        generation: owner.generation,
      },
      requestId: randomUUID(),
      connectionEpoch: owner.connectionEpoch,
      jobId: owner.jobId,
      passId: owner.passId,
      traceId: owner.traceId,
      correlationId: owner.correlationId,
      causationId: owner.causationId,
      sequence: Math.min(Number.MAX_SAFE_INTEGER, state.listenerSequence + 1),
      status: "failed",
      reason,
    });
    if (result.type !== "listener.result")
      throw new Error("invalid_listener_failure_result");
    const evidence = listeningFailureEvidenceSchema.safeParse(
      sanitizeTelemetryAttributes(
        {
          schema: "listening-failure/v1",
          code: reason,
          phase:
            state.listenerPhase === "preparing"
              ? "preparation"
              : state.listenerPhase === "cancelling"
                ? "cleanup"
                : state.nativeMetricLaunch
                  ? "capture"
                  : state.nativeMetricArm
                    ? "launch"
                    : "arming",
          component: "ingress",
          listener: {
            listenerId: owner.listenerId,
            instanceId: state.producer?.instanceId,
            connectionId: owner.connectionId,
            connectionEpoch: owner.connectionEpoch,
          },
          checkId: detail?.checkId ?? `ingress.${reason}`,
          summary: reason,
          coverage: detail?.facts.length
            ? detail.facts.length > 24
              ? "partial"
              : (detail.coverage ?? "complete")
            : "unavailable",
          coverageReasons: detail?.facts.length
            ? detail.facts.length > 24
              ? ["diagnostic-truncated"]
              : detail.coverage === "partial"
                ? ["missing-operands"]
                : []
            : [
                reason === "disconnected"
                  ? "source-disconnected"
                  : "missing-operands",
              ],
          facts: detail?.facts.slice(0, 24) ?? [],
          reference: {
            traceId: owner.traceId,
            correlationId: owner.correlationId,
            causationId: owner.causationId,
            passId: owner.passId,
            jobId: owner.jobId,
            requestId: requestId ?? result.requestId,
          },
        },
        {
          maxDepth: 10,
          maxObjectFields: 64,
          maxArrayItems: 32,
          maxBytes: 16384,
        },
      ),
    );
    if (!evidence.success)
      recordSignalTelemetry(this.#options.telemetry, {
        name: "output.listener.diagnostics.coverage-gap",
        source: "output-ingress",
        outcome: "unknown",
        level: "warn",
        correlationId: owner.correlationId,
        trace: {
          traceId: stableTelemetryId(
            `unrepresentable-listener-rejection:${owner.traceId}`,
          ),
          spanId: randomUUID(),
        },
        attributes: {
          passId: owner.passId,
          jobId: owner.jobId,
          connectionId: state.connectionId,
          coverageReason: "diagnostic-projection-invalid",
          issues: evidence.error.issues.slice(0, 8).map((issue) => ({
            code: issue.code,
            path: issue.path.map(String).join(".").slice(0, 128),
          })),
        },
      });
    this.#listenerTelemetry(
      "failed",
      state,
      result,
      undefined,
      evidence.success ? evidence.data : undefined,
    );
    const delivery = this.#emitListenerResult(
      state,
      result,
      evidence.success ? evidence.data : undefined,
    );
    if (delivery !== undefined)
      void delivery.catch(() => {
        recordSignalTelemetry(this.#options.telemetry, {
          name: "output.listener.failure-delivery.failed",
          source: "output-ingress",
          outcome: "failure",
          trace: {
            traceId: result.traceId,
            spanId: stableTelemetryId(result.requestId),
          },
          correlationId: result.correlationId,
          causationId: result.causationId,
          attributes: sanitizeTelemetryAttributes({
            connectionId: result.connectionId,
            passId: result.passId,
            jobId: result.jobId,
          }),
        });
      });
    delete state.listenerOwner;
    delete state.listenerDeadline;
    delete state.nativeMetricReady;
    delete state.nativeMetricArm;
    delete state.nativeMetricLaunch;
    delete state.metricStream;
    delete state.metricStreamState;
    delete state.metricLifecycleReceipts;
    delete state.metricLifecycleEpoch;
    state.listenerPhase = "idle";
  }

  async #route(
    state: ClientState,
    message: Extract<
      ReturnType<typeof producerMessageSchema.parse>,
      { type: "signal.frame" }
    >,
    receivedAt: number,
  ): Promise<void> {
    const envelope: SignalEnvelope = {
      protocolVersion: 1,
      connectionId: state.connectionId as string,
      sequence: message.sequence,
      capturedAt: message.capturedAt,
      receivedAt,
      payload: message.payload,
    };
    const traceId = stableTelemetryId(
      `output-signal:${envelope.connectionId}:${envelope.sequence}`,
    );
    const routeStartedAt = this.#now();
    const result = this.#options.router.route(envelope);
    recordSignalTelemetry(this.#options.telemetry, {
      name: "output.ingress.routed",
      source: "output-ingress",
      correlationId: message.requestId,
      level: result.accepted ? "info" : "warn",
      outcome: result.accepted ? "success" : "failure",
      durationMs: this.#now() - routeStartedAt,
      trace: {
        traceId,
        spanId: stableTelemetryId(`${traceId}:ingress-route`),
        parentSpanId: traceId,
      },
      attributes: {
        requestId: message.requestId,
        connectionId: envelope.connectionId,
        sequence: envelope.sequence,
        assignmentCount: result.deliveries.length,
      },
    });
    if (!result.accepted) {
      const decision =
        result.decisions.find((candidate) => !candidate.accepted) ??
        result.deliveries.find(({ decision }) => !decision.accepted)?.decision;
      await this.#fail(
        state,
        decision?.accepted === false && decision.code === "sequence-replay"
          ? "sequence-replay"
          : "route-rejected",
        decision?.reason ?? "Signal route rejected",
        false,
        message.requestId,
      );
      return;
    }
    state.lastSequence = message.sequence;
    await this.#ack(state, message.requestId, "signal");
  }

  async #ack(
    state: ClientState,
    requestId: string,
    action: ProducerAcknowledgement["action"],
    connectionId?: string,
  ): Promise<void> {
    const response: ProducerAcknowledgement = {
      type: "producer.ack",
      protocolVersion: PRODUCER_PROTOCOL_VERSION,
      requestId,
      action,
      ...(connectionId === undefined ? {} : { connectionId }),
      ...(action === "hello" && state.listener !== undefined
        ? {
            producerDiagnostics: [WRITE_DIAGNOSTIC_CAPABILITY] as const,
            listenerCapabilities: SUPPORTED_LISTENER_CAPABILITIES,
          }
        : {}),
    };
    if (state.processing) state.processing.phase = "ack-write";
    await this.#write(state, response);
    if (state.processing) state.processing.phase = "ack-record";
    const traceId =
      action === "signal" &&
      state.connectionId !== undefined &&
      state.lastSequence >= 0
        ? stableTelemetryId(
            `output-signal:${state.connectionId}:${state.lastSequence}`,
          )
        : stableTelemetryId(`output-ingress-request:${requestId}`);
    recordSignalTelemetry(this.#options.telemetry, {
      name: "output.ingress.acknowledged",
      source: "output-ingress",
      correlationId: requestId,
      outcome: "success",
      trace: {
        traceId,
        spanId: stableTelemetryId(`${traceId}:ack:${requestId}`),
        parentSpanId: traceId,
      },
      attributes: {
        requestId,
        action,
        ...(state.connectionId === undefined
          ? {}
          : { connectionId: state.connectionId }),
      },
    });
  }

  async #fail(
    state: ClientState,
    code: IngressErrorCode,
    message: string,
    fatal: boolean,
    requestId?: string,
    startedAt = this.#now(),
    detail?: ListenerRejectionDetail,
  ): Promise<void> {
    const owner = state.processing?.owner ?? state.listenerOwner;
    const context = sanitizeTelemetryAttributes({
      message: sanitizePersistedText(message).slice(
        0,
        MAX_DIAGNOSTIC_MESSAGE_LENGTH,
      ),
      listenerPhase: state.listenerPhase,
      listenerOwnerPresent: state.listenerOwner !== undefined,
      socketDestroyed: state.socket.destroyed,
      writableLength: state.socket.writableLength,
      writableHighWaterMark: state.socket.writableHighWaterMark,
      ...(state.listener === undefined
        ? {}
        : { connectionEpoch: state.listener.connectionEpoch }),
      ...(state.processing === undefined
        ? { processingPhase: "idle" }
        : {
            processingRequestId: state.processing.requestId,
            processingMessageType: state.processing.messageType,
            processingPhase: state.processing.phase,
            requestElapsedMs: Math.max(
              0,
              this.#now() - state.processing.receivedAt,
            ),
            listenerPhaseAtDispatch: state.processing.listenerPhaseAtDispatch,
            listenerOwnerPresentAtDispatch:
              state.processing.listenerOwnerPresentAtDispatch,
          }),
      ...(owner === undefined
        ? {}
        : { jobId: owner.jobId, passId: owner.passId }),
      ...(detail === undefined
        ? {}
        : {
            rejectionCheckId: detail.checkId,
            rejectionFacts: detail.facts,
            ...(detail.schemaIssues === undefined
              ? {}
              : { schemaIssues: detail.schemaIssues }),
          }),
    });
    if (fatal) {
      state.closing = true;
      this.#publishListenerFailure(state, code, detail, requestId);
    }
    this.#diagnostic(code, message, state.connectionId);
    this.#recordFailure(
      code,
      requestId,
      state.connectionId,
      fatal,
      startedAt,
      context,
      owner,
    );
    const response: ProducerErrorResponse = {
      type: "producer.error",
      protocolVersion: PRODUCER_PROTOCOL_VERSION,
      ...(requestId === undefined ? {} : { requestId }),
      code,
      message: boundedMessage(message),
      fatal,
    };
    try {
      await this.#write(state, response);
    } catch (error) {
      this.#diagnostic(
        "socket-error",
        error instanceof Error
          ? error.message
          : "Failed to write error response",
        state.connectionId,
      );
      state.socket.destroy();
    } finally {
      if (fatal) {
        state.closing = true;
        if (!state.socket.destroyed) {
          state.socket.end();
        }
      }
    }
  }

  #recordFailure(
    code: IngressErrorCode,
    requestId: string | undefined,
    connectionId: string | undefined,
    fatal: boolean,
    startedAt: number,
    context: ReturnType<typeof sanitizeTelemetryAttributes>,
    owner?: Pick<ListenerControl, "traceId" | "correlationId" | "causationId">,
  ): void {
    const traceId =
      owner?.traceId ??
      stableTelemetryId(
        `output-ingress-request:${requestId ?? `${connectionId ?? "unknown"}:${startedAt}`}`,
      );
    recordSignalTelemetry(this.#options.telemetry, {
      name: "output.ingress.failed",
      source: "output-ingress",
      ...(owner === undefined
        ? requestId === undefined
          ? {}
          : { correlationId: requestId }
        : {
            correlationId: owner.correlationId,
            causationId: owner.causationId,
          }),
      level: "warn",
      outcome: "failure",
      durationMs: this.#now() - startedAt,
      trace: {
        traceId,
        spanId:
          owner === undefined
            ? traceId
            : stableTelemetryId(`${traceId}:ingress-failure:${startedAt}`),
      },
      attributes: {
        ...context,
        code,
        fatal,
        ...(requestId === undefined ? {} : { requestId }),
        ...(connectionId === undefined ? {} : { connectionId }),
      },
    });
  }

  async #write(state: ClientState, value: object): Promise<void> {
    if (state.socket.destroyed) {
      throw new Error("Ingress socket closed");
    }
    const encoded = `${JSON.stringify(value)}\n`;
    if (Buffer.byteLength(encoded, "utf8") - 1 > this.#options.maxFrameBytes)
      throw new Error("Ingress response exceeds frame bounds");
    if (
      state.listener &&
      state.socket.writableLength > this.#options.maxFrameBytes * 2
    )
      throw new Error("Listener outbound backpressure");
    const writable = state.socket.write(encoded);
    if (!writable) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          this.#publishListenerFailure(state, "outbound_backpressure");
          state.socket.destroy();
          reject(new Error("Ingress drain timed out"));
        }, 1000);
        timer.unref();
        const onDrain = (): void => {
          cleanup();
          resolve();
        };
        const onClose = (): void => {
          cleanup();
          reject(new Error("Ingress socket closed before drain"));
        };
        const onError = (error: Error): void => {
          cleanup();
          reject(error);
        };
        const cleanup = (): void => {
          clearTimeout(timer);
          state.socket.off("drain", onDrain);
          state.socket.off("close", onClose);
          state.socket.off("error", onError);
        };
        state.socket.once("drain", onDrain);
        state.socket.once("close", onClose);
        state.socket.once("error", onError);
      });
    }
  }

  #matchesSecret(candidate: string): boolean {
    const candidateBytes = Buffer.from(candidate);
    return (
      candidateBytes.byteLength === this.#secretBytes.byteLength &&
      timingSafeEqual(candidateBytes, this.#secretBytes)
    );
  }

  #checkIdleClients(): void {
    const now = this.#now();
    for (const state of this.#clients) {
      if (
        state.listenerDeadline !== undefined &&
        now > state.listenerDeadline &&
        !state.closing
      ) {
        this.#publishListenerFailure(state, "capture_watchdog_timeout");
        state.socket.destroy();
        continue;
      }
      if (
        state.connectionId !== undefined &&
        !state.closing &&
        now - state.lastHeartbeatAt >= this.#options.idleTimeoutMs
      ) {
        void this.#fail(
          state,
          "idle-timeout",
          "Producer heartbeat timed out",
          true,
        );
      }
    }
  }

  #cleanupClient(state: ClientState): void {
    if (!this.#clients.delete(state)) {
      return;
    }
    this.#publishListenerFailure(state, "disconnected");
    for (const [requestId, pending] of this.#listenerControls) {
      if (pending.state === state)
        this.#finishListenerControl(
          requestId,
          undefined,
          new Error("Listener disconnected"),
        );
    }
    const { connectionId, producer } = state;
    if (connectionId && producer?.signalKind === "audio") {
      recordSignalTelemetry(this.#options.telemetry, {
        name: "output.producer.diagnostics.coverage-gap",
        source: "output-ingress",
        outcome: "unknown",
        level: "warn",
        attributes: {
          connectionId,
          instanceId: producer.instanceId,
          reason: "disconnected",
          sourceLifecycleCoverage: "unknown",
        },
      });
    }
    if (
      producer !== undefined &&
      this.#liveInstances.get(producer.instanceId) === state
    ) {
      this.#liveInstances.delete(producer.instanceId);
    }
    if (connectionId !== undefined) {
      this.#options.registry.disconnect(connectionId);
    }
    if (connectionId !== undefined && producer !== undefined) {
      this.#options.onStatus?.({
        kind: "producer-disconnected",
        connectionId,
        producerId: producer.producerId,
        instanceId: producer.instanceId,
      });
    }
  }

  #rememberDiagnosticReceipt(
    state: ClientState,
    message: {
      requestId: string;
      traceId?: string;
      correlationId?: string;
      causationId?: string;
      jobId?: string;
      passId?: string;
      connectionEpoch?: string;
    },
  ): void {
    if (!state.connectionId || !state.producer || !state.listener) return;
    this.#producerDiagnosticReceipts.remember({
      producerId: state.producer.producerId,
      instanceId: state.producer.instanceId,
      connectionId: state.connectionId,
      connectionEpoch: state.listener.connectionEpoch,
      requestId: message.requestId,
      ...("traceId" in message
        ? {
            traceId: message.traceId,
            correlationId: message.correlationId!,
            causationId: message.causationId!,
            jobId: message.jobId!,
            passId: message.passId!,
          }
        : {}),
    });
  }

  #producerDiagnostics(state: ClientState, input: unknown): void {
    if (!state.connectionId || !state.producer) return;
    const reject = (reason: string, count: number) => {
      try {
        this.#diagnostic(
          "invalid-message",
          `Producer observability gap: ${reason}`,
          state.connectionId,
        );
      } catch {
        recordSignalTelemetry(this.#options.telemetry, {
          name: "output.producer.diagnostics.handler-failed",
          source: "output-ingress",
          outcome: "failure",
          level: "warn",
          attributes: {
            reason: "diagnostic_callback_failed",
            deliveryConnectionId: state.connectionId!,
          },
        });
      }
      recordSignalTelemetry(this.#options.telemetry, {
        name: "output.producer.diagnostics.coverage-gap",
        source: "output-ingress",
        outcome: "failure",
        level: "warn",
        attributes: {
          deliveryConnectionId: state.connectionId!,
          instanceId: state.producer!.instanceId,
          reason,
          count,
        },
      });
    };
    const parsed = producerDiagnosticsSchema.safeParse(input);
    if (!parsed.success) {
      reject("invalid_diagnostic_batch", 1);
      return;
    }
    if (parsed.data.gaps) {
      const count = Object.values(parsed.data.gaps).reduce<number>(
        (a, b) => Math.min(Number.MAX_SAFE_INTEGER, a + (b ?? 0)),
        0,
      );
      if (count) {
        reject("source_reported_loss", count);
        recordSignalTelemetry(this.#options.telemetry, {
          name: "output.producer.diagnostics.source-gap",
          source: "output-ingress",
          outcome: "failure",
          attributes: sanitizeTelemetryAttributes({
            deliveryConnectionId: state.connectionId,
            ...parsed.data.gaps,
          }),
        });
      }
    }
    for (const event of parsed.data.events) {
      const result = this.#producerDiagnosticReceipts.accept(
        state.producer.producerId,
        state.producer.instanceId,
        event,
      );
      if (result.kind === "duplicate") continue;
      if (result.kind === "rejected") {
        reject(result.reason, 1);
        continue;
      }
      const telemetry = writeDiagnosticTelemetry(
        event,
        result.origin,
        state.connectionId,
        this.#now(),
      );
      const queued = recordSignalTelemetry(this.#options.telemetry, {
        ...telemetry,
        attributes: sanitizeTelemetryAttributes(telemetry.attributes ?? {}),
      });
      if (!queued) reject("journal_unavailable", 1);
    }
  }

  #diagnostic(
    code: SignalIngressDiagnostic["code"],
    message: string,
    connectionId?: string,
  ): void {
    if (this.#options.onDiagnostic === undefined) return;
    const now = this.#now();
    if (now - this.#diagnosticWindowStartedAt >= DIAGNOSTIC_WINDOW_MS) {
      this.#recordDiagnosticSuppression(now);
      this.#diagnosticWindowStartedAt = now;
      this.#diagnosticsInWindow = 0;
    }
    if (this.#diagnosticsInWindow >= MAX_DIAGNOSTICS_PER_WINDOW) {
      this.#suppressedDiagnostics += 1;
      if (this.#suppressedDiagnostics === 1)
        this.#recordDiagnosticSuppression(now, false);
      return;
    }
    this.#diagnosticsInWindow += 1;
    this.#options.onDiagnostic?.({
      code,
      message: boundedMessage(message),
      ...(connectionId === undefined ? {} : { connectionId }),
    });
  }

  #recordDiagnosticSuppression(now: number, final = true): void {
    if (this.#suppressedDiagnostics === 0) return;
    recordSignalTelemetry(this.#options.telemetry, {
      name: "output.ingress.diagnostics.suppressed",
      source: "output-ingress",
      level: "warn",
      outcome: "unknown",
      durationMs: Math.max(0, now - this.#diagnosticWindowStartedAt),
      attributes: {
        sink: "diagnostic-callback",
        reason: "callback-rate-limit",
        suppressedCount: this.#suppressedDiagnostics,
        final,
        windowMs: DIAGNOSTIC_WINDOW_MS,
        windowLimit: MAX_DIAGNOSTICS_PER_WINDOW,
        journalRejectionsSuppressed: false,
      },
    });
    if (final) this.#suppressedDiagnostics = 0;
  }

  async #stop(): Promise<void> {
    this.#recordDiagnosticSuppression(this.#now());
    this.#producerDiagnosticReceipts.clear();
    if (this.#idleTimer !== undefined) {
      clearInterval(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    for (const state of this.#clients) {
      this.#publishListenerFailure(state, "server_shutdown");
      for (const [requestId, pending] of this.#listenerControls) {
        if (pending.state === state)
          this.#finishListenerControl(
            requestId,
            undefined,
            new Error("Listener ingress stopped"),
            "cancelled",
          );
      }
      state.closing = true;
      if (!state.socket.destroyed) {
        const response: ProducerErrorResponse = {
          type: "producer.error",
          protocolVersion: PRODUCER_PROTOCOL_VERSION,
          code: "server-shutdown",
          message: "Signal ingress server is shutting down",
          fatal: true,
        };
        state.socket.end(`${JSON.stringify(response)}\n`);
      }
    }
    const closeTimer = setTimeout(() => {
      for (const state of this.#clients) state.socket.destroy();
    }, 250);
    closeTimer.unref();
    try {
      await this.#closeServer();
    } finally {
      clearTimeout(closeTimer);
    }
    for (const state of this.#clients) {
      if (!state.socket.destroyed) {
        state.socket.destroy();
      }
      this.#cleanupClient(state);
    }
    await this.#descriptor?.remove();
    await this.#legacyDescriptor?.remove();
    this.#resultListeners.clear();
    if (this.#started) {
      this.#started = false;
      this.#options.onStatus?.({ kind: "stopped" });
    }
  }

  async #closeServer(): Promise<void> {
    if (!this.#server.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.#server.close((error) => {
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      });
    });
  }
}

function socketPause(socket: Socket): void {
  if (!socket.isPaused()) {
    socket.pause();
  }
}

function extractRequestId(value: unknown): string | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "requestId" in value &&
    typeof value.requestId === "string"
  ) {
    return value.requestId.slice(0, 128);
  }
  return undefined;
}

function extractProtocolVersion(value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    "protocolVersion" in value
  ) {
    return value.protocolVersion;
  }
  return undefined;
}

function boundedMessage(message: string): string {
  return sanitizePersistedText(message).slice(0, MAX_DIAGNOSTIC_MESSAGE_LENGTH);
}

function describeValue(value: unknown): string {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? typeof value : serialized;
}
