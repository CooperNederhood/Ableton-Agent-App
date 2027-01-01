import { ListeningFailure } from "@ableton-agent/application";
import type { ListeningMusicalAlignment } from "@ableton-agent/protocol";
import { createSyntheticMetricRecordStreamFixture } from "@ableton-agent/protocol/testing";
import { describe, expect, it, vi } from "vitest";
import {
  createMonitoringController,
  type MonitoringPassHandle,
  type MonitoringPassPlan,
} from "./monitoring-controller.js";
import type { MetricRecordStagedSink } from "./metric-record-ingestion.js";

const alignment: ListeningMusicalAlignment = {
  version: 1,
  coordinate: "transport-beats",
  meter: { numerator: 4, denominator: 4 },
  barOriginBeat: 0,
  tempoBpm: 120,
  tempoEvidence: "message-rate-monitored-constant",
  provenance: "capture-snapshot/v1",
};
const context = {
  sessionId: "s",
  agentId: "a",
  trace: { traceId: "t", correlationId: "c", causationId: "c" },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(passBeats = 64, launchWaitMs?: number) {
  const passes: {
    plan: MonitoringPassPlan;
    result: ReturnType<typeof deferred<unknown>>;
    launch: ReturnType<typeof deferred<void>>;
    disarm: ReturnType<typeof vi.fn>;
    sink: MetricRecordStagedSink;
  }[] = [];
  const plans: (number | "playing")[] = [];
  const planned: string[][] = [];
  const budgets: (number | undefined)[] = [];
  const waits: number[] = [];
  const devices = new Map<string, string>();
  const controller = createMonitoringController({
    pollMs: 1,
    ...(launchWaitMs === undefined ? {} : { launchWaitMs }),
    plan: async ({ listenerIds, maxBars }) => {
      planned.push([...listenerIds]);
      budgets.push(maxBars);
      const next = plans.shift() ?? 0;
      if (next === "playing")
        throw new ListeningFailure("transport_not_stopped", "playing");
      return {
        startBeat: next,
        endBeat: next + passBeats,
        alignment,
        tracks: listenerIds.map((listenerId) => ({
          listenerId,
          trackReference: `T-${listenerId}`,
          deviceReference: devices.get(listenerId) ?? `D-${listenerId}`,
        })),
      };
    },
    arm: async ({ plan, sink, launchWaitMs: wait }) => {
      waits.push(wait);
      const pass = {
        plan,
        sink,
        result: deferred<unknown>(),
        launch: deferred<void>(),
        disarm: vi.fn(async () => {}),
      };
      pass.disarm.mockImplementation(async () =>
        pass.result.reject(new Error("cancelled")),
      );
      passes.push(pass);
      return {
        result: pass.result.promise,
        nativeLaunch: pass.launch.promise,
        disarm: pass.disarm,
      } satisfies MonitoringPassHandle;
    },
  });
  return { controller, passes, plans, planned, budgets, waits, devices };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const appContext = {
  ...context,
  agentId: "app",
  actorKind: "application" as const,
};

describe("monitoring controller", () => {
  it("publishes fills and changes before notifying and starts fresh on rearm", async () => {
    const { controller, passes } = harness();
    const fixture = await createSyntheticMetricRecordStreamFixture({
      seconds: 16,
      requestedMetrics: ["mel-bands"],
    });
    const id = fixture.descriptor.ownership.listenerId;
    await controller.arm({ listenerIds: [id] }, context);
    const { sink, launch } = passes[0]!;
    const published: unknown[] = [];
    controller.subscribe((update) => {
      if (update) published.push(controller.patternState(id)?.history.at(-1));
    });
    launch.resolve();
    await sink.begin(fixture.descriptor);
    for await (const chunk of fixture.chunks()) {
      if (chunk.metric !== "mel-bands") continue;
      await sink.append({
        ...chunk,
        records: chunk.records.map((record) => {
          const bar =
            1 +
            Math.floor(
              (record.support.startSample -
                fixture.descriptor.geometry.startSample) /
                96000,
            );
          const frame = Array<number>(24).fill(0);
          frame[bar === 3 || bar >= 6 ? 12 : 0] = 1;
          return {
            ...record,
            magnitudes: [frame, frame],
          };
        }),
      } as unknown as typeof chunk);
    }
    await sink.finalize(fixture.manifest);
    expect(published).toEqual([
      { kind: "pattern-established", bar: 2, patternVersion: 1, periodBars: 1 },
      { kind: "fill", bar: 3, patternVersion: 1 },
      { kind: "pattern-changed", bar: 6, patternVersion: 1 },
      { kind: "pattern-established", bar: 7, patternVersion: 2, periodBars: 1 },
    ]);
    const missing = Array(16).fill(null);
    expect(controller.patternState(id)).toEqual({
      history: published,
      pattern: [{ rhythm: missing, pitch: missing, energy: missing }],
    });
    await controller.disarm([id], context);
    await controller.arm({ listenerIds: [id] }, context);
    expect(controller.patternState(id)).toEqual({ history: [] });
    await controller.shutdown();
  });
  it("shares bounded publication across owners and clears it at Stop", async () => {
    const { controller, passes } = harness();
    const fixture = await createSyntheticMetricRecordStreamFixture({
      seconds: 24,
      requestedMetrics: ["mel-bands"],
    });
    const id = fixture.descriptor.ownership.listenerId;
    for (const consumerId of ["a", "b"])
      await controller.arm({ listenerIds: [id], consumerId }, context);
    expect(passes).toHaveLength(1);
    const { sink, launch, result } = passes[0]!;
    launch.resolve();
    await sink.begin(fixture.descriptor);
    for await (const chunk of fixture.chunks()) await sink.append(chunk);
    const recent = controller.recent(id);
    expect(recent).toHaveLength(8);
    expect(new Set(recent.map((r) => r.snapshot.id)).size).toBe(8);
    expect(controller.snapshot().tracks[0]?.latest?.id).toBe(
      recent.at(-1)!.snapshot.id,
    );
    result.reject(new Error("metric_source_transport_stopped"));
    await vi.waitFor(() => expect(controller.recent(id)).toHaveLength(0));
    await controller.shutdown();
  });
  it("serializes an immediate rearm behind the old native cleanup", async () => {
    const { controller, passes } = harness();
    await controller.arm({ listenerIds: ["L1"] }, context);
    const old = passes[0]!;
    old.launch.resolve();
    await settle();
    const cleanup = deferred<void>();
    old.disarm.mockImplementation(async () => {
      await cleanup.promise;
      old.result.reject(new Error("cancelled"));
    });
    const stopping = controller.disarm(undefined, context);
    const arming = controller.arm({ listenerIds: ["L1"] }, context);
    expect(passes).toHaveLength(1);
    cleanup.resolve();
    await stopping;
    expect(await arming).toMatchObject({ status: "armed" });
    expect(passes).toHaveLength(2);
    await controller.shutdown();
  });

  it("ignores late launch from a retired pass after an explicit disarm and rearm", async () => {
    const { controller, passes } = harness();
    await controller.arm({ listenerIds: ["L1"] }, context);
    await controller.disarm(undefined, context);
    await controller.arm({ listenerIds: ["L1"] }, context);
    passes[0]!.launch.resolve();
    await settle();
    expect(controller.snapshot().status).toBe("armed");
    passes[1]!.launch.resolve();
    await settle();
    expect(controller.snapshot().status).toBe("monitoring");
    await controller.shutdown();
  });

  it("does not report off after an unconfirmed disarm during playback", async () => {
    const { controller, passes } = harness();
    await controller.arm({ listenerIds: ["L1"] }, context);
    const pass = passes[0]!;
    pass.launch.resolve();
    await settle();
    pass.disarm.mockImplementation(async () => {
      const failure = Object.assign(new Error("native cleanup uncertain"), {
        code: "metric-capture-cleanup-uncertain",
      });
      pass.result.reject(failure);
      throw failure;
    });
    expect(await controller.disarm(undefined, context)).toMatchObject({
      status: "failed",
      error: "native cleanup uncertain",
    });
    expect(passes).toHaveLength(1);
  });

  it("does not rearm a corrupted native counter as a user seek", async () => {
    const { controller, passes } = harness();
    await controller.arm({ listenerIds: ["L1"] }, context);
    passes[0]!.result.reject(new Error("metric_source_clock_regressed"));
    await settle();
    expect(controller.snapshot()).toMatchObject({
      status: "failed",
      error: "metric_source_clock_regressed",
    });
    expect(passes).toHaveLength(1);
  });

  it("waits visibly at a pass limit and resumes the same source after stop", async () => {
    const { controller, passes, plans } = harness(16);
    plans.push(128.75, "playing");
    await controller.arm({ listenerIds: ["L1"] }, context);
    passes[0]!.launch.resolve();
    await settle();
    plans.push(...Array<"playing">(100).fill("playing"));
    passes[0]!.result.resolve(undefined);
    await settle();
    expect(controller.snapshot()).toMatchObject({
      status: "waiting",
      error: "pass-limit",
      startBeat: null,
    });
    plans.splice(0, plans.length, 0);
    await vi.waitFor(() => expect(passes).toHaveLength(2));
    passes[1]!.launch.resolve();
    await settle();
    expect(controller.snapshot().status).toBe("monitoring");
    expect(controller.snapshot().error).toBeUndefined();
    await controller.shutdown();
  });

  it("does not carry an observer over to a sibling that took its device slot", async () => {
    const { controller, passes, devices } = harness();
    await controller.arm({ listenerIds: ["L1", "L2"] }, context);
    devices.set("L1", "replacement");
    passes[0]!.result.resolve(undefined);
    await vi.waitFor(() => expect(passes).toHaveLength(2));
    expect(passes[1]!.plan.tracks.map(({ listenerId }) => listenerId)).toEqual([
      "L2",
    ]);
    expect(controller.snapshot().episodes).toMatchObject([
      {
        listenerId: "L1",
        deviceReference: "D-L1",
        episode: { kind: "closed", reason: "device-replaced" },
      },
    ]);
    await controller.disarm(undefined, context);
  });
  it("re-arms from the new stopped playhead after playback stops", async () => {
    const { controller, passes, plans } = harness();
    plans.push(8, "playing", 32);
    const armed = await controller.arm({ listenerIds: ["L1"] }, context);
    expect(armed).toMatchObject({ status: "armed", startBeat: 8 });
    expect(armed.tracks[0]).toMatchObject({
      trackReference: "T-L1",
      pending: false,
    });

    passes[0]!.launch.resolve();
    await settle();
    expect(controller.snapshot().status).toBe("monitoring");
    passes[0]!.result.reject(new Error("metric_source_transport_stopped"));
    await settle();

    const rearmed = await controller.read();
    expect(rearmed).toMatchObject({ status: "armed", startBeat: 32 });
    expect(rearmed.episodes).toEqual([]);
  });

  it("reports where Live actually started once the stream begins", async () => {
    const { controller, passes, plans } = harness();
    plans.push(10);
    await controller.arm({ listenerIds: ["L1"] }, context);
    const fixture = await createSyntheticMetricRecordStreamFixture({
      startBeat: 8,
    });
    passes[0]!.launch.resolve();
    await passes[0]!.sink.begin({
      ...fixture.descriptor,
      ownership: { ...fixture.descriptor.ownership, listenerId: "L1" },
    });
    expect(await controller.read()).toMatchObject({
      status: "monitoring",
      startBeat: 8,
    });
  });

  it("re-arms cleanly before the device stops waiting for play", async () => {
    const { controller, passes, waits } = harness(64, 40);
    await controller.arm({ listenerIds: ["L1"] }, context);
    expect(waits[0]).toBe(40);
    await new Promise((resolve) => setTimeout(resolve, 80));

    // The waiting pass was cancelled by the app, never timed out, and replaced.
    expect(passes[0]!.disarm).toHaveBeenCalled();
    expect(passes.length).toBeGreaterThan(1);
    const view = controller.snapshot();
    expect(view.status).not.toBe("failed");
    expect(view.episodes).toEqual([]);

    passes.at(-1)!.launch.resolve();
    await settle();
    expect(controller.snapshot().status).toBe("monitoring");
    expect(passes.at(-1)!.disarm).not.toHaveBeenCalled();
    await controller.disarm(undefined, context);
  });

  it("expires a finite request without closing a decision wire on the same device", async () => {
    const { controller, passes } = harness();
    const fixture = await createSyntheticMetricRecordStreamFixture({
      seconds: 12,
      requestedMetrics: ["mel-bands"],
    });
    const listenerIds = [fixture.descriptor.ownership.listenerId];
    await controller.arm({ listenerIds, consumerId: "wire" }, context);
    await controller.arm({ listenerIds, maxBars: 2 }, context);
    const pass = passes[0]!;
    pass.launch.resolve();
    await pass.sink.begin(fixture.descriptor);
    for await (const chunk of fixture.chunks()) await pass.sink.append(chunk);
    expect(controller.snapshot().tracks[0]?.lastBar).toBeGreaterThan(2);
    expect(pass.disarm).not.toHaveBeenCalled();
    expect((await controller.disarm(listenerIds, context, "wire")).status).toBe(
      "off",
    );
  });
  it("closes a monitor after maxBars and ends monitoring", async () => {
    const { controller, passes, budgets } = harness();
    const fixture = await createSyntheticMetricRecordStreamFixture({
      seconds: 12,
      requestedMetrics: ["mel-bands"],
    });
    const listenerId = fixture.descriptor.ownership.listenerId;
    await controller.arm({ listenerIds: [listenerId], maxBars: 2 }, context);
    // The pass is sized to the budget so it ends without a mid-capture cancel.
    expect(budgets).toEqual([2]);
    const { sink, launch, result, disarm } = passes[0]!;
    launch.resolve();
    await sink.begin(fixture.descriptor);
    for await (const chunk of fixture.chunks()) await sink.append(chunk);
    result.resolve(undefined);
    await settle();

    const done = await controller.read();
    expect(done.status).toBe("off");
    expect(done.tracks).toEqual([]);
    expect(done.episodes.at(-1)?.episode).toMatchObject({
      kind: "closed",
      bar: 2,
      reason: "completed",
    });
    expect(disarm).not.toHaveBeenCalled();
  });

  it.each(["pass-limit", "capture-failed"] as const)(
    "reports %s without inferring transport stopped",
    async (reason) => {
      const { controller, passes } = harness(8);
      const fixture = await createSyntheticMetricRecordStreamFixture({
        seconds: 12,
        requestedMetrics: ["mel-bands"],
      });
      await controller.arm(
        { listenerIds: [fixture.descriptor.ownership.listenerId] },
        context,
      );
      const { sink, launch, result } = passes[0]!;
      launch.resolve();
      await sink.begin(fixture.descriptor);
      for await (const chunk of fixture.chunks()) await sink.append(chunk);
      if (reason === "capture-failed")
        result.reject(new Error("listener-result-failed"));
      else result.resolve(undefined);
      await settle();

      const reasons = (await controller.read()).episodes.flatMap(
        ({ episode }) => (episode.kind === "uncertain" ? [episode.reason] : []),
      );
      expect(reasons).toEqual([reason]);
    },
  );

  it("is shared: the app arms, an agent adds a track, and both are reported", async () => {
    const { controller, passes, planned } = harness();
    const updates: string[] = [];
    controller.subscribe((update) => {
      if (update !== undefined)
        updates.push(`${update.listenerId}:${update.episode.kind}`);
    });
    await controller.arm({ listenerIds: ["L1"] }, appContext);
    const both = await controller.arm({ listenerIds: ["L2"] }, context);
    // Not playing yet: the first pass is disarmed and re-planned with both.
    expect(passes[0]!.disarm).toHaveBeenCalled();
    expect(planned.at(-1)).toEqual(["L1", "L2"]);
    expect(both.status).toBe("armed");
    expect(both.tracks.map(({ listenerId }) => listenerId)).toEqual([
      "L1",
      "L2",
    ]);

    const off = await controller.disarm(undefined, appContext);
    expect(off.status).toBe("off");
    expect(off.tracks).toEqual([]);
    expect(updates).toEqual(["L1:closed", "L2:closed"]);
  });

  it("lets the user override decision wires without letting agents disarm each other", async () => {
    const { controller, passes } = harness();
    const listenerIds = ["L1"];
    await controller.arm({ listenerIds, consumerId: "first" }, context);
    await controller.arm({ listenerIds, consumerId: "second" }, context);
    await controller.disarm(listenerIds, context, "first");
    expect(passes).toHaveLength(1);
    expect(passes[0]!.disarm).not.toHaveBeenCalled();
    expect((await controller.disarm(listenerIds, appContext)).status).toBe(
      "off",
    );
    expect(passes[0]!.disarm).toHaveBeenCalledOnce();
    const retry = await controller.arm(
      { listenerIds, consumerId: "second" },
      context,
    );
    expect(retry.tracks).toEqual([]);
    expect(retry.error).toContain("manually disarmed");
    expect((await controller.arm({ listenerIds }, appContext)).status).toBe(
      "armed",
    );
  });

  it("arms a track while playing as pending until the next stop", async () => {
    const { controller, passes, planned } = harness();
    await controller.arm({ listenerIds: ["L1"] }, context);
    passes[0]!.launch.resolve();
    await settle();
    const pending = await controller.arm({ listenerIds: ["L2"] }, appContext);
    expect(passes[0]!.disarm).not.toHaveBeenCalled();
    expect(
      pending.tracks.find(({ listenerId }) => listenerId === "L2"),
    ).toMatchObject({ pending: true });
    passes[0]!.result.reject(new Error("metric_source_transport_stopped"));
    await settle();
    expect(planned.at(-1)).toEqual(["L1", "L2"]);
    expect(controller.snapshot().tracks.every(({ pending }) => !pending)).toBe(
      true,
    );
  });

  it("waits instead of failing when Live is playing at arm time", async () => {
    const { controller, plans } = harness();
    plans.push("playing", "playing");
    const waiting = await controller.arm({ listenerIds: ["L1"] }, appContext);
    expect(waiting.status).toBe("waiting");
    await settle();
    expect(controller.snapshot().status).toBe("armed");
  });
});
