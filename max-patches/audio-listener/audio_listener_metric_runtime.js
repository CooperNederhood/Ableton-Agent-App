/* global require, module, process, setInterval, clearInterval */
"use strict";

// Node for Max releases need not expose WebCrypto/TextEncoder as globals.
// Install Node's built-in implementations before calling the canonical pure
// protocol codec; never replace SHA256 with an unchecked/native-private digest.
function ensureMetricStreamCrypto() {
  if (!globalThis.crypto?.subtle?.digest)
    globalThis.crypto = require("node:crypto").webcrypto;
  if (typeof globalThis.TextEncoder !== "function")
    globalThis.TextEncoder = require("node:util").TextEncoder;
  if (
    typeof globalThis.crypto?.subtle?.digest !== "function" ||
    typeof globalThis.TextEncoder !== "function"
  )
    throw new Error("metric_stream_crypto_unavailable");
}

function sharedClient() {
  try {
    return require("./agent_signal_client_common.js");
  } catch (error) {
    if (
      error.code !== "MODULE_NOT_FOUND" ||
      !String(error.message).includes("./agent_signal_client_common.js")
    )
      throw error;
    return require("../shared/agent_signal_client.js");
  }
}

function createMetricRuntime({
  maxApi,
  env = process.env,
  Client,
  createController,
  protocol,
  now = Date.now,
  interval = setInterval,
  clear = clearInterval,
} = {}) {
  if (!maxApi || typeof maxApi.addHandler !== "function")
    throw new Error("metric_max_api_required");
  ensureMetricStreamCrypto();
  const common = sharedClient();
  Client = Client ?? common.AgentSignalClient;
  createController =
    createController ??
    require("./audio_listener_metric_controller.js").createMetricController;
  protocol = protocol ?? require("./audio_listener_metric_protocol.js");
  let identity = null;
  let relocatedIdentity = null;
  let dsp = null;
  let client = null;
  let controller = null;
  let blocked = false;
  let closing = null;
  let stopWaiter = null;
  let nativeEpoch = 0;
  let clockLease = null;
  let lastNativeEvent = null;
  let lastNativeEventAt = 0;
  let heartbeatEnabled = true;
  const analyzerProbeToken = require("node:crypto").randomInt(1, 2 ** 40);
  let analyzerProbeStarted = null;
  let analyzerProbeSent = -Infinity;
  let analyzerReadiness = null;
  let analyzerProbeSettled = false;
  const output = (...atoms) => maxApi.outlet(...atoms);
  const smoke =
    require("./audio_listener_flatness_probe.js").createSpectralShapeSmoke({
      now,
      sendControl: (...atoms) => output("flatness_smoke_control", ...atoms),
      emit: (control, lifecycle) =>
        client.sendListenerDiagnostic(control, lifecycle),
    });
  const pitch = require("./audio_listener_pitch_probe.js").createPitchSmoke({
    now,
    sendControl: (...atoms) => output("pitch_smoke_control", ...atoms),
    emit: (control, lifecycle) =>
      client.sendListenerDiagnostic(control, lifecycle),
  });
  // Never short-circuit a sibling's physical cleanup or startup after an
  // observer exception. Shared capture ownership waits for both stop acks.
  function eachSmoke(action) {
    let failure;
    let completed = true;
    for (const probe of [smoke, pitch]) {
      try {
        if (action(probe) !== true) completed = false;
      } catch (error) {
        completed = false;
        failure ||= error;
      }
    }
    if (failure) throw failure;
    return completed;
  }
  const stopSmokes = (control, cancelled) =>
    eachSmoke((probe) => probe.stop(control, cancelled));
  function startSmokes(event) {
    const snapshots = [...Object.values(smoke.snapshot()), pitch.snapshot()];
    if (
      snapshots.some(
        (state) => state.generation && state.cleanup !== "completed",
      )
    )
      throw new Error("diagnostic_gates_still_owned");
    eachSmoke((probe) =>
      probe.start(
        event.control,
        event.nativeLifecycle.nativeEpoch,
        event.nativeLifecycle.eventId,
        event.nativeLifecycle.elapsedMs,
      ),
    );
  }

  function invalidate(reason) {
    if (blocked) return;
    blocked = true;
    controller?.dispose();
    client?.stop();
    output("diagnostic", reason);
  }

  // Moving the device, renaming its track, or inserting tracks above it
  // changes the path-derived producer identity. Re-register under the new
  // identity once no capture owns the native clock.
  function relocate() {
    if (!relocatedIdentity || blocked || closing || clockLease) return;
    if (client?.listenerJob) return;
    const state = controller?.snapshot().state;
    if (
      state &&
      !["idle", "completed", "partial", "failed", "cancelled"].includes(state)
    )
      return;
    const previousPath = identity.canonicalPath;
    controller?.dispose();
    client?.stop();
    controller = null;
    client = null;
    identity = relocatedIdentity;
    relocatedIdentity = null;
    output(
      "diagnostic",
      "identity_changed_reconnecting",
      previousPath,
      identity.canonicalPath,
    );
    start();
  }

  function start() {
    if (blocked || closing || client || !identity || !dsp?.on) return;
    const match =
      /^(live_set (?:tracks (?:0|[1-9][0-9]*)|return_tracks (?:0|[1-9][0-9]*)|master_track)) devices (?:0|[1-9][0-9]*)$/.exec(
        identity.canonicalPath,
      );
    if (!match) {
      invalidate("invalid_canonical_device_path");
      return;
    }
    let installed;
    try {
      installed = common.installedDiscoveryPaths();
    } catch {
      invalidate("invalid_installed_profile_configuration");
      return;
    }
    const { isAbsolute } = require("node:path");
    const descriptorPath =
      env[common.DEFAULT_DESCRIPTOR_ENV] ?? installed?.descriptorPath;
    const secretPath =
      env[common.DEFAULT_SECRET_PATH_ENV] ?? installed?.secretPath;
    const secret = env[common.DEFAULT_SECRET_ENV];
    if (
      typeof descriptorPath !== "string" ||
      !isAbsolute(descriptorPath) ||
      (secretPath !== undefined &&
        (typeof secretPath !== "string" || !isAbsolute(secretPath))) ||
      (!(typeof secret === "string" && secret.trim()) && !secretPath)
    ) {
      invalidate("explicit_profile_discovery_required");
      return;
    }
    if (!analyzerProbeSettled) {
      analyzerProbeStarted ??= now();
      if (now() - analyzerProbeStarted < 1000) {
        if (now() - analyzerProbeSent >= 25) {
          analyzerProbeSent = now();
          output("mel_native_control", "probe", analyzerProbeToken);
        }
        return;
      }
      // Missing optional analyzer readiness never advertises the capability or
      // makes already-supported baseline metrics unavailable.
      analyzerProbeSettled = true;
    }
    controller = createController({
      codec: protocol,
      isAdmittedPrepare: (control) => control === client?.listenerJob,
      spectrumEnabled: true,
      melEnabled: true,
      analyzerReadiness,
      continuousEnabled: !!analyzerReadiness,
      now,
      sendControl: (target, selector, args) =>
        target === "metric_mel"
          ? output("mel_native_control", selector, ...args)
          : output(
              "native_control",
              selector === "epoch" ? "metric_parameter" : target,
              selector,
              ...args,
            ),
      sendListenerReply: (control, payload) =>
        client.sendListenerReply(control, payload),
      sendListenerResult: (control, payload) =>
        payload.metricStream || payload.metricChunk || payload.metricManifest
          ? client.sendListenerResultAwaitAck(control, payload)
          : client.sendListenerResult(control, payload),
      sendListenerDiagnostic: (control, lifecycle) =>
        client.sendListenerDiagnostic(control, lifecycle),
      beforeCleanup: stopSmokes,
      onEvent: (event) => {
        lastNativeEvent = event;
        lastNativeEventAt = now();
        if (
          event.phase === "launch" &&
          event.nativeLifecycle.stage === "completed" &&
          !event.nativeLifecycle.metric
        )
          startSmokes(event);
        if (
          event.nativeLifecycle.stage !== "failed" ||
          (event.nativeLifecycle.metric &&
            event.nativeLifecycle.metric !== "spectral-centroid")
        )
          return;
        const snapshot = controller.snapshot();
        // The SDK admits only terminal messages once cancel owns the socket.
        if (snapshot.cancelling) {
          output(
            "diagnostic",
            event.nativeLifecycle.reason || "native_failure_during_cancel",
          );
          return;
        }
        const fields = ["inputFailureReason", "cleanup"];
        for (const field of [
          "inputFailureDetail",
          "ioFailureReason",
          "lastNativeSelector",
          "preflightBlocker",
        ])
          if (typeof snapshot[field] === "string") fields.push(field);
        const facts = fields.map((field) => ({
          field: `capture.${field}`,
          actual:
            typeof snapshot[field] === "string"
              ? { state: "observed", value: snapshot[field].slice(0, 256) }
              : { state: "unavailable", reason: "not-reported" },
        }));
        if (snapshot.ioFailureDetail) {
          for (const field of [
            "bank",
            "expectedWidth",
            "actualWidth",
            "counterBefore",
            "counterAfter",
            "watermark",
            "sourceCounter",
            "family",
            "readerReason",
            "requestedSequence",
            "slotSequence",
            "produced",
            "acknowledged",
            "fault",
            "previousRequestedSequence",
            "previousAcknowledged",
          ]) {
            const value = snapshot.ioFailureDetail[field];
            if (value === undefined) continue;
            facts.push({
              field: `capture.readback.${field}`,
              actual:
                typeof value === "string"
                  ? { state: "observed", value: value.slice(0, 256) }
                  : typeof value === "number" && Number.isFinite(value)
                    ? { state: "observed", value }
                    : { state: "unavailable", reason: "invalid" },
            });
          }
        }
        if (Array.isArray(snapshot.ioFailureReadback)) {
          snapshot.ioFailureReadback.slice(0, 8).forEach((value, index) => {
            facts.push({
              field: `capture.timing.${index}`,
              actual:
                typeof value === "number" && Number.isFinite(value)
                  ? { state: "observed", value }
                  : { state: "unavailable", reason: "invalid" },
            });
          });
        } else if (
          !snapshot.ioFailureDetail &&
          Array.isArray(snapshot.clockReadback)
        ) {
          snapshot.clockReadback.slice(0, 11).forEach((value, index) => {
            facts.push({
              field: `capture.clock.${index}`,
              actual:
                typeof value === "number" && Number.isFinite(value)
                  ? { state: "observed", value }
                  : { state: "unavailable", reason: "invalid" },
            });
          });
          for (const field of ["clockRows", "heldClocks", "bracketClocks"])
            facts.push({
              field: `capture.${field}`,
              actual: { state: "observed", value: snapshot[field] },
            });
          if (typeof snapshot.clockFirstPhase === "number")
            facts.push({
              field: "capture.clockFirstPhase",
              actual: { state: "observed", value: snapshot.clockFirstPhase },
            });
        }
        const accepted = client.sendListenerDiagnostic(event.control, {
          ...event.nativeLifecycle,
          eventId: require("node:crypto").randomUUID(),
          causationId: event.nativeLifecycle.eventId,
          stage: "progress",
          reason: "native_failure_evidence",
          facts,
        });
        if (accepted !== true)
          invalidate("native_failure_diagnostic_delivery_failed");
        if (snapshot.launchTiming && snapshot.launchClock) {
          const launchFacts = [];
          for (const [field, values, limit] of [
            ["timing", snapshot.launchTiming, 8],
            ["clock", snapshot.launchClock, 11],
            ["armCounter", [snapshot.armCounter], 1],
          ])
            values.slice(0, limit).forEach((value, index) => {
              launchFacts.push({
                field: `capture.launch.${field}.${index}`,
                actual:
                  typeof value === "number" && Number.isFinite(value)
                    ? { state: "observed", value }
                    : { state: "unavailable", reason: "invalid" },
              });
            });
          if (
            client.sendListenerDiagnostic(event.control, {
              ...event.nativeLifecycle,
              eventId: require("node:crypto").randomUUID(),
              causationId: event.nativeLifecycle.eventId,
              stage: "progress",
              reason: "native_launch_failure_evidence",
              facts: launchFacts,
            }) !== true
          )
            invalidate("native_failure_diagnostic_delivery_failed");
        }
        if (snapshot.spectrum) {
          const spectralFacts = [];
          const add = (field, value) =>
            spectralFacts.push({
              field: `capture.spectrum.${field}`,
              actual:
                typeof value === "boolean"
                  ? { state: "observed", value: Number(value) }
                  : (typeof value === "number" && Number.isFinite(value)) ||
                      typeof value === "string"
                    ? {
                        state: "observed",
                        value:
                          typeof value === "string"
                            ? value.slice(0, 128)
                            : value,
                      }
                    : { state: "unavailable", reason: "not-reported" },
            });
          for (const field of [
            "enabled",
            "started",
            "phase",
            "failure",
            "cleanup",
            "released",
            "receivedRecords",
            "acceptedRecords",
          ])
            add(field, snapshot.spectrum[field]);
          snapshot.spectrum.fftInformation
            ?.slice(0, 4)
            .forEach((value, index) => add(`fftInformation.${index}`, value));
          snapshot.spectrum.acquisitions
            ?.slice(0, 2)
            .forEach((row, index) =>
              row
                .slice(0, 4)
                .forEach((value, cell) =>
                  add(`acquisition.${index}.${cell}`, value),
                ),
            );
          snapshot.spectrum.lastHeader
            ?.slice(0, 4)
            .forEach((value, index) => add(`header.${index}`, value));
          add("readbackCounter", snapshot.spectrum.lastReadbackCounter);
          if (snapshot.spectrum.startError)
            add("startError", snapshot.spectrum.startError);
          for (let offset = 0; offset < spectralFacts.length; offset += 24) {
            if (
              client.sendListenerDiagnostic(event.control, {
                ...event.nativeLifecycle,
                eventId: require("node:crypto").randomUUID(),
                causationId: event.nativeLifecycle.eventId,
                stage: "progress",
                metric: "spectral-centroid",
                reason: "native_spectrum_failure_evidence",
                facts: spectralFacts.slice(offset, offset + 24),
              }) !== true
            ) {
              invalidate("native_failure_diagnostic_delivery_failed");
              break;
            }
          }
        }
      },
    });
    client = new Client({
      env,
      descriptorPath,
      secretPath,
      secret,
      instanceId: require("node:crypto").randomUUID(),
      signalKind: "audio",
      schemaVersion: protocol.LISTENER_METRIC_PRODUCER_SCHEMA_VERSION,
      displayName: "Audio-Listener",
      producerIdPrefix: "ableton-audio-listener",
      listener: protocol.listenerRegistrationMetricSchema.parse({
        version: 5,
        connectionEpoch: require("node:crypto").randomUUID(),
        capabilities: [
          protocol.LISTENER_CAPABILITY_METRIC,
          protocol.LISTENER_CAPABILITY_MEL,
          ...(analyzerReadiness
            ? [
                protocol.LISTENER_CAPABILITY_ANALYZER_TIMELINES,
                protocol.METRIC_CONTINUOUS_LISTENING_CAPABILITY,
              ]
            : []),
        ],
        ...(analyzerReadiness ? { analyzerReadiness } : {}),
        deviceCanonicalPath: identity.canonicalPath,
        trackCanonicalPath: match[1],
        sampleRate: dsp.sampleRate,
        vectorSize: dsp.vectorSize,
        algorithmVersion: protocol.LISTENER_METRIC_ALGORITHM_VERSION,
        nativeStatus: {
          version: analyzerReadiness ? 6 : 5,
          scope: analyzerReadiness
            ? protocol.NATIVE_CONTINUOUS_METRIC_LISTENING_SCOPE
            : protocol.LISTENER_METRIC_SCOPE,
          readiness: "BLOCKED",
          alignment: "approximate",
          verifiedAbsoluteErrorBoundSamples: null,
          acceptedSampleRates: [44100, 48000],
          acceptedVectorSizes: [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024],
          supportedModes: ["arrangement", "session"],
          timingModes: ["descriptive", "strict"],
          maxClockDisagreementSamples: 480,
          maxAudioDurationMs: analyzerReadiness ? 600000 : 30000,
          maxReportRows: analyzerReadiness ? 39961 : 2000,
          ...(analyzerReadiness
            ? {
                maxSessionAudioDurationMs: 600000,
                maxSessionReportRows: 39961,
                streamCapability: protocol.METRIC_RECORD_STREAM_CAPABILITY,
              }
            : {}),
          reason: "fresh_per_pass_native_validation_required",
        },
      }),
      onListenerControl: (control) => {
        if (blocked || closing) throw new Error("metric_runtime_stopping");
        if (control.action === "prepare") {
          if (clockLease) throw new Error("metric_clock_still_owned");
          const epoch = nativeEpoch + 1;
          controller.prepare(control, {
            nativeEpoch: epoch,
            deadlineMs:
              now() +
              (control.config.geometry.totalSamples /
                control.config.geometry.sampleRate) *
                1000 +
              20000 +
              (control.config.launchWaitMs ?? 0),
            maxObservationBytes: protocol.MAX_METRIC_OBSERVATION_BYTES,
          });
          nativeEpoch = epoch;
          clockLease = control.generation;
          output(
            "native_watchdog_context",
            control.generation,
            control.traceId,
            control.correlationId,
            control.causationId,
            ...(control.config.geometry.captureMode === "finite-metric-stream"
              ? [
                  (control.config.geometry.totalSamples /
                    control.config.geometry.sampleRate) *
                    1000,
                  control.config.launchWaitMs ?? 0,
                ]
              : []),
          );
          output(
            "native_control",
            "begin",
            control.generation,
            epoch,
            control.config.geometry.sampleRate,
          );
        } else if (control.action === "arm") controller.arm(control);
        else if (controller.cancel(control)) stopSmokes(control, true);
      },
      onListenerFailure: (reason, control, diagnostic) => {
        if (
          lastNativeEvent &&
          lastNativeEvent.control.generation === control?.generation
        ) {
          client.sendListenerDiagnostic(lastNativeEvent.control, {
            ...lastNativeEvent.nativeLifecycle,
            eventId: require("node:crypto").randomUUID(),
            causationId: lastNativeEvent.nativeLifecycle.eventId,
            elapsedMs:
              lastNativeEvent.nativeLifecycle.elapsedMs +
              Math.max(0, now() - lastNativeEventAt),
            stage: "progress",
            reason: "sdk_publication_failure_evidence",
            facts: [
              {
                field: "capture.sdk.reason",
                actual: {
                  state: "observed",
                  value: String(reason).slice(0, 256),
                },
              },
              ...[
                "validationDetail",
                "messageType",
                "payloadStatus",
                "encodedBytes",
                "frameLimit",
                "sequence",
                "ownerMatches",
                "connected",
                "epochMatches",
              ].flatMap((field) => {
                const value = diagnostic?.[field];
                return ["string", "number", "boolean"].includes(typeof value)
                  ? [
                      {
                        field: `capture.sdk.${field}`,
                        actual: {
                          state: "observed",
                          value:
                            typeof value === "string"
                              ? value.slice(0, 256)
                              : value,
                        },
                      },
                    ]
                  : [];
              }),
            ],
          });
        }
        invalidate("sdk_publication_failed_requires_reload");
      },
      onStatus: (_sink, state, ...detail) => {
        if (
          ["socket_error", "invalid_response", "server_error"].includes(state)
        )
          output("diagnostic", `client_${state}`, ...detail);
        if (state === "disconnected")
          invalidate("disconnected_requires_reload");
      },
    });
    client.configureProducer(identity);
    client.start();
  }

  maxApi.addHandler("identity", (text) => {
    let next;
    try {
      next = common.validateProducerIdentity(JSON.parse(text));
    } catch {
      invalidate("invalid_producer_identity");
      return;
    }
    if (client && JSON.stringify(identity) !== JSON.stringify(next)) {
      relocatedIdentity = next;
      relocate();
      return;
    }
    identity = next;
    relocatedIdentity = null;
    start();
  });
  maxApi.addHandler("identity-unavailable", () =>
    invalidate("listener_placement_unavailable"),
  );
  maxApi.addHandler("dsp", (on, sampleRate, vectorSize) => {
    if (
      ![44100, 48000].includes(sampleRate) ||
      !Number.isInteger(vectorSize) ||
      vectorSize < 1 ||
      vectorSize > 1024 ||
      (vectorSize & (vectorSize - 1)) !== 0
    ) {
      invalidate("unsupported_dsp_configuration");
      return;
    }
    if (
      dsp &&
      client &&
      (sampleRate !== dsp.sampleRate || vectorSize !== dsp.vectorSize)
    ) {
      invalidate("dsp_configuration_changed");
      return;
    }
    dsp = { on: on === 1, sampleRate, vectorSize };
    if (client && !dsp.on) {
      invalidate("dsp_disabled");
      return;
    }
    start();
  });
  maxApi.addHandler("native", (generation, type, ...values) =>
    controller?.receiveNative("clock", ["native", generation, type, ...values]),
  );
  maxApi.addHandler("flatness_smoke", (...packet) => {
    try {
      smoke.receive(packet);
    } catch (error) {
      invalidate(
        error instanceof Error ? error.message : "spectralshape_packet_failed",
      );
    }
  });
  maxApi.addHandler("pitch_smoke", (...packet) => {
    try {
      pitch.receive(packet);
    } catch (error) {
      invalidate(
        error instanceof Error ? error.message : "pitch_packet_failed",
      );
    }
  });
  maxApi.addHandler("native_mel", (...packet) => {
    if (packet[0] === "analyzer_ready") {
      if (client || blocked || closing || analyzerProbeSettled) return;
      const [, abi, token, generation, rate, sourceAbi, clock, ready] = packet;
      if (packet.length !== 8 || token !== analyzerProbeToken) return;
      const parsed = protocol.analyzerNativeReadinessSchema?.safeParse({
        schema: "analyzer-native-readiness/v1",
        producerAbi: abi,
        sourceAbi,
        probeToken: token,
        dspGeneration: generation,
        sampleRate: rate,
        sourceClock: clock,
      });
      if (!parsed?.success || ready !== 1 || rate !== dsp?.sampleRate) return;
      analyzerReadiness = parsed.data;
      analyzerProbeSettled = true;
      start();
      return;
    }
    controller?.receiveNative("metric_mel", packet);
  });
  maxApi.addHandler("native_spectrum", (...packet) => {
    if (packet[2] === "spectrum") {
      invalidate("invalid_metric_packet");
      return;
    }
    if (packet[2] === "spectrum-json") {
      let values;
      try {
        if (
          packet.length !== 4 ||
          typeof packet[3] !== "string" ||
          packet[3].length > 4096
        )
          throw new Error("invalid_metric_packet");
        values = JSON.parse(packet[3]);
        if (
          !Array.isArray(values) ||
          values.length !== 15 ||
          values.some(
            (value) =>
              typeof value !== "number" ||
              !Number.isFinite(value) ||
              Math.abs(value) > Number.MAX_SAFE_INTEGER,
          )
        )
          throw new Error("invalid_metric_packet");
      } catch {
        invalidate("invalid_metric_packet");
        return;
      }
      packet = [packet[0], packet[1], "spectrum", ...values];
    }
    controller?.receiveNative("metric_spectrum", packet);
  });
  for (const selector of [
    "native_metric",
    "native_metric_status",
    "native_metric_evidence",
    "native_metric_prefix_record",
    "native_metric_record",
    "native_metric_rejection",
  ]) {
    maxApi.addHandler(selector, (text) => {
      try {
        if (typeof text !== "string" || text.length > 32768)
          throw new Error("invalid_metric_packet");
        JSON.parse(text);
      } catch {
        invalidate("invalid_metric_packet");
        return;
      }
      controller?.receiveNative("metric_envelope", [selector, text]);
    });
  }
  maxApi.addHandler("reset", () => invalidate("device_reset"));
  function settle() {
    const snapshot = controller?.snapshot();
    if (snapshot?.cleanup === "failed" && heartbeatEnabled) {
      heartbeatEnabled = false;
      if (blocked) output("diagnostic", "native_cleanup_unconfirmed");
      else invalidate("native_cleanup_unconfirmed");
    }
    if (clockLease && snapshot?.cleanup === "completed") {
      output("native_control", "stop", clockLease);
      output("native_control", "release", clockLease);
      clockLease = null;
    }
    if (
      !stopWaiter ||
      (snapshot &&
        !["idle", "completed", "partial", "failed", "cancelled"].includes(
          snapshot.state,
        ))
    )
      return;
    if (
      snapshot &&
      snapshot.state !== "idle" &&
      !["completed", "failed"].includes(snapshot.cleanup)
    )
      return;
    client?.stop();
    clear(timer);
    const waiter = stopWaiter;
    stopWaiter = null;
    if (snapshot?.cleanup === "failed")
      waiter.reject(new Error("native_cleanup_unconfirmed"));
    else waiter.resolve();
  }
  const timer = interval(() => {
    if (heartbeatEnabled) output("heartbeat");
    if (!client && !blocked && !closing) start();
    controller?.tick();
    settle();
    relocate();
  }, 25);
  timer?.unref?.();

  return Object.freeze({
    stop() {
      if (!closing) {
        blocked = true;
        closing = new Promise((resolve, reject) => {
          stopWaiter = { resolve, reject };
        });
        controller?.dispose();
        settle();
      }
      return closing;
    },
  });
}

module.exports = { createMetricRuntime, ensureMetricStreamCrypto };
