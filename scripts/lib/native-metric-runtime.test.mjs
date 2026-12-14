import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import * as protocol from "../../max-patches/audio-listener/audio_listener_metric_protocol.mjs";

const require = createRequire(import.meta.url);
const {
  createMetricRuntime,
} = require("../../max-patches/audio-listener/audio_listener_metric_runtime.js");
const identity = {
  canonicalPath: "live_set tracks 0 devices 0",
  track: { id: "1", name: "Owned track" },
  device: { id: "2", name: "Owned listener" },
};

function fixture(
  env = {
    ABLETON_AGENT_SIGNAL_INGRESS_DESCRIPTOR: "/owned/descriptor.json",
    ABLETON_AGENT_SIGNAL_INGRESS_SECRET: "s".repeat(32),
  },
) {
  const handlers = new Map();
  const clients = [];
  const controllers = [];
  const outlet = vi.fn();
  const clear = vi.fn();
  let tick;
  class Client {
    constructor(options) {
      this.options = options;
      this.configureProducer = vi.fn();
      this.start = vi.fn();
      this.stop = vi.fn();
      this.sendListenerReply = vi.fn(() => true);
      this.sendListenerResult = vi.fn(() => true);
      this.sendListenerDiagnostic = vi.fn(() => true);
      clients.push(this);
    }
  }
  function createController(options) {
    const controller = {
      options,
      prepare: vi.fn(),
      arm: vi.fn(),
      cancel: vi.fn(),
      receiveNative: vi.fn(),
      tick: vi.fn(),
      dispose: vi.fn(),
      snapshot: vi.fn(() => ({ state: "idle" })),
    };
    controllers.push(controller);
    return controller;
  }
  const runtime = createMetricRuntime({
    maxApi: {
      addHandler: (name, handler) => handlers.set(name, handler),
      outlet,
    },
    env,
    Client,
    createController,
    protocol,
    interval: (fn) => {
      tick = fn;
      return 42;
    },
    clear,
  });
  const send = (name, ...args) => handlers.get(name)(...args);
  // Test-only receipt: echo the actual request token. Identity/DSP messages
  // alone must never establish performed native analyzer readiness.
  const respondToSyntheticProbe = () => {
    const probe = outlet.mock.calls.findLast(
      (row) => row[0] === "mel_native_control" && row[1] === "probe",
    );
    if (!probe) return false;
    send("native_mel", "analyzer_ready", 3, probe[2], 1, 48000, 3, 10, 1);
    return true;
  };
  const ready = () => {
    send("identity", JSON.stringify(identity));
    send("dsp", 1, 48000, 64);
    respondToSyntheticProbe();
  };
  return {
    runtime,
    send,
    ready,
    respondToSyntheticProbe,
    clients,
    controllers,
    outlet,
    clear,
    tick: () => tick(),
  };
}

describe("metric Node-for-Max entry wiring", () => {
  it("retains the original failure independently from unconfirmed cleanup through the sole SDK diagnostic writer", () => {
    const f = fixture();
    f.ready();
    const controller = f.controllers[0];
    controller.snapshot.mockReturnValue({
      state: "preflight",
      cleanup: "failed",
      inputFailureReason: "invalid_native_timing",
    });
    const control = { requestId: "actual-request" };
    controller.options.onEvent({
      control,
      nativeLifecycle: {
        eventId: "00000000-0000-4000-8000-000000000001",
        stage: "failed",
        reason: "metric_cleanup_unconfirmed",
      },
    });
    expect(f.clients[0].sendListenerDiagnostic).toHaveBeenCalledWith(
      control,
      expect.objectContaining({
        stage: "progress",
        reason: "native_failure_evidence",
        causationId: "00000000-0000-4000-8000-000000000001",
        facts: [
          {
            field: "capture.inputFailureReason",
            actual: { state: "observed", value: "invalid_native_timing" },
          },
          {
            field: "capture.cleanup",
            actual: { state: "observed", value: "failed" },
          },
        ],
      }),
    );
    expect(f.clients[0].sendListenerResult).not.toHaveBeenCalled();
  });
  it("starts only from actual identity and supported DSP, with canonical cold5 registration", () => {
    const f = fixture();
    f.send("dsp", 1, 48000, 64);
    expect(f.clients).toHaveLength(0);
    f.send("identity", JSON.stringify(identity));
    expect(f.clients).toHaveLength(0);
    expect(f.respondToSyntheticProbe()).toBe(true);
    expect(f.clients).toHaveLength(1);
    const client = f.clients[0];
    expect(
      protocol.listenerRegistrationMetricSchema.parse(client.options.listener),
    ).toMatchObject({
      version: 5,
      nativeStatus: { readiness: "BLOCKED" },
      sampleRate: 48000,
      vectorSize: 64,
      analyzerReadiness: {
        schema: "analyzer-native-readiness/v1",
        producerAbi: 3,
        sourceAbi: 3,
        dspGeneration: 1,
        sampleRate: 48000,
        sourceClock: 10,
      },
    });
    expect(client.configureProducer).toHaveBeenCalledWith(identity);
    expect(client.start).toHaveBeenCalledOnce();
    f.send("dsp", 1, 48000, 64);
    expect(f.clients).toHaveLength(1);
  });

  it("does not construct the SDK or controller from mismatched or unsuccessful probe receipts", () => {
    const f = fixture();
    f.send("identity", JSON.stringify(identity));
    f.send("dsp", 1, 48000, 64);
    const probe = f.outlet.mock.calls.find(
      (row) => row[0] === "mel_native_control" && row[1] === "probe",
    );
    expect(probe).toBeDefined();
    const token = probe[2];
    for (const packet of [
      [2, token, 1, 48000, 3, 10, 1],
      [3, token + 1, 1, 48000, 3, 10, 1],
      [3, token, 0, 48000, 3, 10, 1],
      [3, token, 1, 44100, 3, 10, 1],
      [3, token, 1, 48000, 2, 10, 1],
      [3, token, 1, 48000, 3, 10, 0],
    ]) {
      f.send("native_mel", "analyzer_ready", ...packet);
      expect(f.clients).toHaveLength(0);
      expect(f.controllers).toHaveLength(0);
    }
    expect(f.respondToSyntheticProbe()).toBe(true);
    expect(f.clients).toHaveLength(1);
    expect(f.controllers).toHaveLength(1);
  });

  it("routes actual controls, IO packets, replies, results and lifecycle without manufacturing receipts", () => {
    const f = fixture();
    f.ready();
    const client = f.clients[0],
      controller = f.controllers[0];
    const control = {
        action: "prepare",
        generation: "owned-generation",
        traceId: "trace",
        correlationId: "correlation",
        causationId: "cause",
        config: { geometry: { totalSamples: 24000, sampleRate: 48000 } },
      },
      payload = { nativeEpoch: 1 };
    client.options.onListenerControl(control);
    expect(controller.prepare).toHaveBeenCalledWith(
      control,
      expect.objectContaining({
        nativeEpoch: 1,
        maxObservationBytes: protocol.MAX_METRIC_OBSERVATION_BYTES,
      }),
    );
    expect(f.outlet).toHaveBeenCalledWith(
      "native_control",
      "begin",
      control.generation,
      1,
      48000,
    );
    f.send("native", "generation", "clock", 1, 2);
    expect(controller.receiveNative).toHaveBeenCalledWith("clock", [
      "native",
      "generation",
      "clock",
      1,
      2,
    ]);
    f.send("native_metric_evidence", JSON.stringify(payload));
    expect(controller.receiveNative).toHaveBeenCalledWith("metric_envelope", [
      "native_metric_evidence",
      JSON.stringify(payload),
    ]);
    controller.options.sendListenerReply(control, payload);
    controller.options.sendListenerResult(control, payload);
    expect(client.sendListenerReply).toHaveBeenCalledWith(control, payload);
    expect(client.sendListenerResult).toHaveBeenCalledWith(control, payload);
    controller.options.onEvent({ nativeLifecycle: { stage: "progress" } });
    expect(client.sendListenerDiagnostic).not.toHaveBeenCalled();
    controller.options.sendControl("metric_envelope", "metric_evidence", []);
    expect(f.outlet).toHaveBeenCalledWith(
      "native_control",
      "metric_envelope",
      "metric_evidence",
    );
    controller.options.sendControl("metric_envelope", "epoch", [0]);
    expect(f.outlet).toHaveBeenCalledWith(
      "native_control",
      "metric_parameter",
      "epoch",
      0,
    );
    f.tick();
    expect(controller.tick).toHaveBeenCalledOnce();
    expect(f.outlet).toHaveBeenCalledWith("heartbeat");
  });

  it("delivers cleanup to the active owner before reconnecting under a replacement identity", () => {
    const f = fixture();
    f.ready();
    const previous = f.controllers[0];
    previous.snapshot.mockReturnValue({
      state: "capturing",
      cleanup: "pending",
    });
    const next = { ...identity, device: { id: "3", name: "Other" } };
    f.send("identity", JSON.stringify(next));
    expect(previous.dispose).not.toHaveBeenCalled();
    expect(f.clients[0].stop).not.toHaveBeenCalled();
    f.send("native_metric_status", '{"cleanup":"completed"}');
    expect(previous.receiveNative).toHaveBeenCalledWith("metric_envelope", [
      "native_metric_status",
      '{"cleanup":"completed"}',
    ]);
    previous.snapshot.mockReturnValue({
      state: "completed",
      cleanup: "completed",
    });
    f.tick();
    expect(previous.dispose).toHaveBeenCalledOnce();
    expect(f.clients[0].stop).toHaveBeenCalledOnce();
    f.respondToSyntheticProbe();
    expect(f.clients).toHaveLength(2);
    expect(f.clients[1].configureProducer).toHaveBeenCalledWith(next);
  });

  it("keeps polling and the SDK alive until owned cleanup settles on shutdown", async () => {
    const f = fixture();
    f.ready();
    f.controllers[0].snapshot.mockReturnValue({
      state: "capturing",
      cleanup: "pending",
    });
    const stopping = f.runtime.stop();
    expect(f.clear).not.toHaveBeenCalled();
    expect(f.clients[0].stop).not.toHaveBeenCalled();
    f.send("native_metric_status", '{"cleanup":"completed"}');
    expect(f.controllers[0].receiveNative).toHaveBeenCalledOnce();
    f.controllers[0].snapshot.mockReturnValue({
      state: "failed",
      cleanup: "completed",
    });
    f.tick();
    await stopping;
    expect(f.clear).toHaveBeenCalledWith(42);
    expect(f.clients[0].stop).toHaveBeenCalledOnce();
    expect(f.runtime.stop()).toBe(stopping);
  });

  it("denies missing profile discovery instead of inventing a storage path", () => {
    const f = fixture({});
    f.ready();
    expect(f.clients).toHaveLength(0);
    expect(f.outlet).toHaveBeenCalledWith(
      "diagnostic",
      "explicit_profile_discovery_required",
    );
  });

  it("rejects malformed or oversized native JSON explicitly without forwarding it", () => {
    const f = fixture();
    f.ready();
    for (const value of ["{", "x".repeat(32769)])
      f.send("native_metric_evidence", value);
    expect(f.controllers[0].receiveNative).not.toHaveBeenCalled();
    expect(f.controllers[0].dispose).toHaveBeenCalledOnce();
    expect(f.outlet).toHaveBeenCalledWith(
      "diagnostic",
      "invalid_metric_packet",
    );
  });

  it("reports failed cleanup instead of resolving shutdown as success", async () => {
    const f = fixture();
    f.ready();
    f.controllers[0].snapshot.mockReturnValue({
      state: "capturing",
      cleanup: "pending",
    });
    const rejected = expect(f.runtime.stop()).rejects.toThrow(
      "native_cleanup_unconfirmed",
    );
    f.controllers[0].snapshot.mockReturnValue({
      state: "failed",
      cleanup: "failed",
    });
    f.tick();
    await rejected;
    expect(f.clients[0].stop).toHaveBeenCalledOnce();
    expect(f.clear).toHaveBeenCalledWith(42);
  });
});
