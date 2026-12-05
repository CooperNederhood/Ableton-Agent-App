import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AbletonBridgeService } from "../../packages/bridge/src/index.js";
import { InMemoryEventPublisher } from "@ableton-agent/shared";
import { withCorrelation } from "@ableton-agent/correlation";
import {
  PROTOCOL_VERSION,
  DEFAULT_MAX_FRAME_BYTES,
} from "../../packages/protocol/src/constants.js";
import { FrameDecoder } from "../../packages/protocol/src/framing.js";
import type { MessageEnvelope } from "../../packages/protocol/src/schemas.js";
import {
  AcceptanceBridgeTimingProxy,
  ACCEPTANCE_BRIDGE_TIMING_LIMITS,
  type AcceptanceBridgeTimingEvent,
} from "../../tests/electron/acceptance-bridge-timing.js";

const proxies: AcceptanceBridgeTimingProxy[] = [];
const servers: Server[] = [];
const sockets: Socket[] = [];
const bridges: AbletonBridgeService[] = [];
const simulators: ChildProcessWithoutNullStreams[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
  await Promise.all(
    simulators.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((resolve) =>
        child.once("exit", () => resolve()),
      );
      child.kill();
      await exited;
    }),
  );
});

const bridgeToken = "runner-only-simulator-token-over-thirty-two-characters";
async function simulatorPort(): Promise<number> {
  const child = spawn(
    "python3",
    [
      "remote-script/simulator.py",
      "--token",
      bridgeToken,
      "--connections",
      "10",
    ],
    {
      cwd: new URL("../../", import.meta.url),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  simulators.push(child);
  const lines = createInterface({ input: child.stdout });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const line = await new Promise<string>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("Simulator startup timed out")),
        5000,
      );
      lines.once("line", resolve);
      child.once("error", reject);
      child.once("exit", () =>
        reject(new Error("Simulator exited before startup")),
      );
    });
    const value = JSON.parse(line) as { port: number };
    if (!Number.isInteger(value.port) || value.port <= 0)
      throw new Error("Invalid simulator port");
    return value.port;
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}
function realBridge(
  port: number,
  commands: string[] = [],
  requestTimeoutMs = 1000,
) {
  const bridge = new AbletonBridgeService({
    port,
    authenticationToken: bridgeToken,
    events: new InMemoryEventPublisher(),
    reconnect: { maxAttempts: 0 },
    requestTimeoutMs,
    onRequest: ({ command }) => commands.push(command),
  });
  bridges.push(bridge);
  return bridge;
}
function handoffTrace() {
  return {
    traceId: randomUUID(),
    correlationId: randomUUID(),
    causationId: randomUUID(),
  };
}

function rawFrame(message: object): Buffer {
  // Deliberate whitespace and unknown fields detect accidental reserialization.
  const payload = Buffer.from(JSON.stringify(message, null, 2));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

function request(command = "listening.inspect_context", params = {}) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    kind: "request" as const,
    requestId: randomUUID(),
    command,
    params,
    traceId: randomUUID(),
  };
}

function response(requestId: string, ok = true) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    kind: "response",
    requestId,
    ok,
    ...(ok
      ? { result: { preserved: "  original bytes  " } }
      : {
          error: {
            code: "internal_error",
            message: "test failure",
            retryable: false,
          },
        }),
    traceId: randomUUID(),
  };
}

function event(sequence: number, payload: unknown = {}) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    kind: "event",
    event: "test.changed",
    sequence,
    payload,
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing test port");
  return address.port;
}

async function connect(port: number): Promise<Socket> {
  const socket = createConnection({ host: "127.0.0.1", port });
  sockets.push(socket);
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return socket;
}

async function harness(
  minimumReadMs = 100,
  onEvent?: (event: AcceptanceBridgeTimingEvent) => void,
) {
  let upstream: Socket | undefined;
  const upstreamBytes: Buffer[] = [];
  const messages: MessageEnvelope[] = [];
  const server = createServer((socket) => {
    upstream = socket;
    sockets.push(socket);
    socket.on("error", () => {});
    const decoder = new FrameDecoder();
    socket.on("data", (chunk: Buffer) => {
      upstreamBytes.push(chunk);
      messages.push(...decoder.push(chunk));
    });
  });
  servers.push(server);
  const upstreamPort = await listen(server);
  const proxy = new AcceptanceBridgeTimingProxy({
    minimumReadMs,
    testOnlyUpstreamPort: upstreamPort,
    ...(onEvent ? { onEvent } : {}),
  });
  proxies.push(proxy);
  const port = await proxy.start();
  const client = await connect(port);
  const received: Buffer[] = [];
  client.on("data", (chunk: Buffer) => received.push(chunk));
  await vi.waitFor(() => expect(upstream).toBeDefined(), { interval: 2 });
  return {
    proxy,
    client,
    upstream: upstream!,
    port,
    messages,
    sent: () => Buffer.concat(upstreamBytes),
    received: () => Buffer.concat(received),
  };
}

async function waitFor(check: () => void): Promise<void> {
  await vi.waitFor(check, { interval: 2, timeout: 3000 });
}

describe("AcceptanceBridgeTimingProxy", () => {
  it("counts additional clip launches and scene fires alongside the owned listening start", async () => {
    const h = await harness(0);
    for (const req of [
      request("listening.start_playback"),
      request("clips.launch"),
      request("scenes.mutate", { action: "fire" }),
      request("scenes.mutate", { action: "rename" }),
      request("transport.set_playing", { isPlaying: false }),
    ])
      h.client.write(rawFrame(req));
    await waitFor(() => expect(h.messages).toHaveLength(5));
    expect(
      h.proxy
        .snapshot()
        .records.filter((r) => r.playbackStart)
        .map((r) => r.command),
    ).toEqual(["listening.start_playback", "clips.launch", "scenes.mutate"]);
  });
  it("counts even transient transport changes and rejects incomplete observation", async () => {
    const { proxy, client, upstream, messages } = await harness(0);
    expect(() => proxy.observeStoppedEdit()).toThrow("subscribed");
    const hello = request("system.hello", {
      eventSubscriptions: ["live_set.changed"],
    });
    client.write(rawFrame(hello));
    await waitFor(() => expect(messages).toHaveLength(1));
    upstream.write(rawFrame(response(hello.requestId)));
    await waitFor(() => expect(proxy.observeStoppedEdit()()).toBe(0));
    const changes = proxy.observeStoppedEdit();
    for (const sequence of [1, 2]) {
      upstream.write(
        rawFrame({
          ...event(sequence, { reason: "transport" }),
          event: "live_set.changed",
        }),
      );
    }
    await waitFor(() => expect(changes()).toBe(2));
    upstream.write(rawFrame(event(4)));
    await waitFor(() => expect(changes).toThrow("interrupted"));
  });
  it("reproduces the real single-client handshake timeout masked as unavailable STOP capability", async () => {
    const port = await simulatorPort();
    const desktop = realBridge(port);
    await desktop.start();
    expect(
      (await desktop.getCapabilities()).capabilities["transport.set_playing"],
    ).toBe(true);
    const requests: string[] = [];
    const runner = realBridge(port, requests, 80);
    await runner.start();
    expect(await runner.getStatus()).toMatchObject({
      state: "error",
      code: "operation_timeout",
    });
    await expect(runner.setPlaying(false)).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    expect(requests).toEqual(["system.hello"]);
    await expect(desktop.ping()).resolves.toBeDefined();
  });

  it("serializes separately attributed guarded STOPs, denies replay and restores the same Desktop client", async () => {
    const upstream = await simulatorPort();
    const events: AcceptanceBridgeTimingEvent[] = [];
    const proxy = new AcceptanceBridgeTimingProxy({
      minimumReadMs: 0,
      testOnlyUpstreamPort: upstream,
      onEvent: (event) => events.push(event),
    });
    proxies.push(proxy);
    const port = await proxy.start();
    const desktop = realBridge(port);
    await desktop.start();
    const identity = desktop.getCurrentLiveIdentity();
    expect(identity).toBeDefined();
    const commands: string[] = [];
    const runner = realBridge(upstream, commands);
    const trace = handoffTrace();
    const result = await proxy.withExclusiveUpstream(
      AbortSignal.timeout(3000),
      () =>
        withCorrelation(trace, async () => {
          await runner.start();
          expect(await runner.getStatus()).toMatchObject({
            state: "connected",
          });
          try {
            const eagerDesktop = realBridge(port, [], 80);
            await eagerDesktop.start();
            expect((await eagerDesktop.getStatus()).state).toBe("error");
            await eagerDesktop.stop();
            return await runner.setPlaying(false);
          } finally {
            await runner.stop();
          }
        }),
      trace,
    );
    expect(result).toMatchObject({ afterIsPlaying: false, verified: true });
    expect(commands).toEqual(["system.hello", "transport.set_playing"]);
    await desktop.start();
    expect(await desktop.getStatus()).toMatchObject({ state: "connected" });
    expect(desktop.getCurrentLiveIdentity()).toEqual(identity);
    await expect(desktop.ping()).resolves.toBeDefined();
    await expect(
      proxy.withExclusiveUpstream(
        AbortSignal.timeout(500),
        async () => undefined,
        trace,
      ),
    ).rejects.toThrow("not_admitted");
    for (let index = 0; index < 2; index++) {
      const nextTrace = handoffTrace();
      await expect(
        proxy.withExclusiveUpstream(
          AbortSignal.timeout(3000),
          () =>
            withCorrelation(nextTrace, async () => {
              await runner.start();
              try {
                return await runner.setPlaying(false);
              } finally {
                await runner.stop();
              }
            }),
          nextTrace,
        ),
      ).resolves.toMatchObject({ afterIsPlaying: false, verified: true });
      await desktop.start();
      expect(await desktop.getStatus()).toMatchObject({ state: "connected" });
      expect(desktop.getCurrentLiveIdentity()).toEqual(identity);
    }
    expect(commands).toEqual([
      "system.hello",
      "transport.set_playing",
      "system.hello",
      "transport.set_playing",
      "system.hello",
      "transport.set_playing",
    ]);
    expect(
      proxy.snapshot().records.filter((record) => record.stage === "handoff"),
    ).toHaveLength(3);
    const handoff = proxy
      .snapshot()
      .records.find((record) => record.stage === "handoff");
    expect(handoff).toMatchObject({
      ...trace,
      state: "completed",
    });
    expect(handoff?.startedMs).toBeTypeOf("number");
    expect(handoff?.endedMs).toBeGreaterThanOrEqual(handoff!.startedMs!);
    const handoffEvents = events.filter(
      (event) =>
        event.record.stage === "handoff" &&
        event.record.causationId === trace.causationId,
    );
    expect(handoffEvents.map((event) => event.phase)).toEqual([
      "queued",
      "started",
      "progress",
      "completed",
    ]);
    for (const event of handoffEvents)
      expect(event.record).toMatchObject(trace);
    expect(JSON.stringify(proxy.snapshot())).not.toContain(bridgeToken);
    await desktop.stop();
    await proxy.close();
    expect(proxy.snapshot()).toMatchObject({
      state: "closed",
      activeTunnels: 0,
    });
  });

  it.each(["denied", "timeout"] as const)(
    "preserves real STOP capability/timeout guards during handoff (%s)",
    async (mode) => {
      const commands: string[] = [];
      const server = createServer((socket) => {
        sockets.push(socket);
        socket.on("error", () => undefined);
        const decoder = new FrameDecoder();
        socket.on("data", (chunk: Buffer) => {
          for (const message of decoder.push(chunk)) {
            if (message.kind !== "request") continue;
            commands.push(message.command);
            if (message.command === "system.hello")
              socket.write(
                rawFrame({
                  ...response(message.requestId),
                  result: {
                    selectedProtocolVersion: PROTOCOL_VERSION,
                    liveVersion: "11.3.43",
                    remoteScriptVersion: "test",
                    liveSetId: "owned",
                    liveSetName: "Owned",
                    saved: false,
                    capabilities: {
                      "transport.set_playing": mode !== "denied",
                    },
                    limits: {
                      maxFrameBytes: DEFAULT_MAX_FRAME_BYTES,
                      maxBatchItems: 128,
                    },
                  },
                }),
              );
          }
        });
      });
      servers.push(server);
      const port = await listen(server);
      const proxy = new AcceptanceBridgeTimingProxy({
        minimumReadMs: 0,
        testOnlyUpstreamPort: port,
      });
      proxies.push(proxy);
      const clientPort = await proxy.start();
      const runner = realBridge(port, [], 80);
      await expect(
        proxy.withExclusiveUpstream(
          AbortSignal.timeout(2000),
          async () => {
            try {
              await runner.start();
              expect(await runner.getStatus()).toMatchObject({
                state: "connected",
              });
              return await runner.setPlaying(false);
            } finally {
              await runner.stop();
            }
          },
          handoffTrace(),
        ),
      ).rejects.toMatchObject({
        code:
          mode === "denied" ? "unsupported_capability" : "operation_timeout",
      });
      expect(
        commands.filter((command) => command === "transport.set_playing"),
      ).toHaveLength(mode === "denied" ? 0 : 1);
      expect(
        proxy.snapshot().records.find((record) => record.stage === "handoff")
          ?.state,
      ).toBe("failed");
      const desktop = realBridge(clientPort);
      await desktop.start();
      expect(await desktop.getStatus()).toMatchObject({ state: "connected" });
    },
  );

  it("cancels a pending handoff without dropping active Desktop work or dispatching a runner command", async () => {
    const h = await harness(0);
    h.client.write(rawFrame(request("system.ping")));
    await waitFor(() => expect(h.messages).toHaveLength(1));
    const controller = new AbortController();
    const operation = vi.fn(async () => undefined);
    const pending = h.proxy.withExclusiveUpstream(
      controller.signal,
      operation,
      handoffTrace(),
    );
    const rejected = expect(pending).rejects.toThrow();
    controller.abort();
    await rejected;
    expect(operation).not.toHaveBeenCalled();
    expect(h.proxy.snapshot().activeTunnels).toBe(1);
    expect(
      h.proxy.snapshot().records.find((record) => record.stage === "handoff")
        ?.state,
    ).toBe("cancelled");
  });

  it.each(["cancelled", "closed"] as const)(
    "cannot complete an interrupted handoff (%s)",
    async (outcome) => {
      const h = await harness(0);
      const controller = new AbortController();
      const operation = vi.fn(async () => {
        if (outcome === "cancelled") controller.abort();
        else await h.proxy.close();
      });
      await expect(
        h.proxy.withExclusiveUpstream(
          controller.signal,
          operation,
          handoffTrace(),
        ),
      ).rejects.toThrow();
      expect(operation).toHaveBeenCalledOnce();
      expect(h.proxy.snapshot().activeTunnels).toBe(0);
      expect(
        h.proxy.snapshot().records.find((record) => record.stage === "handoff")
          ?.state,
      ).toBe("cancelled");
      if (outcome === "cancelled") {
        await connect(h.port);
        await waitFor(() => expect(h.proxy.snapshot().activeTunnels).toBe(1));
      }
    },
  );
  it.each([-0.1, -1, 1001, NaN, Infinity])(
    "rejects invalid minimum %s",
    (minimumReadMs) => {
      expect(() => new AcceptanceBridgeTimingProxy({ minimumReadMs })).toThrow(
        RangeError,
      );
    },
  );

  it.each([
    ["listening.inspect_session_source", true],
    ["live_set.get_identity", false],
    ["listening.inspect_context", true],
    ["listening.inspect_session_pass", false],
  ])(
    "enforces the request-relative lower bound for %s (ok=%s)",
    async (command, ok) => {
      const h = await harness(100);
      const req = request(command);
      const start = performance.now();
      h.client.write(rawFrame(req));
      await waitFor(() => expect(h.messages).toHaveLength(1));
      const raw = rawFrame(response(req.requestId, ok));
      h.upstream.write(raw);
      await waitFor(() => expect(h.received()).toEqual(raw));
      expect(performance.now() - start).toBeGreaterThanOrEqual(100);
      const receipt = h.proxy
        .snapshot()
        .records.find((record) => record.requestId === req.requestId)!;
      expect(receipt.state).toBe("completed");
      expect(receipt.responseOk).toBe(ok);
      expect(receipt.observedResponseMs).toBeLessThan(100);
      expect(receipt.deliveredRoundTripMs).toBeGreaterThanOrEqual(100);
      expect(h.proxy.snapshot().failure).toBeUndefined();
    },
  );

  it("does not add the configured minimum after an already slow response", async () => {
    const h = await harness(300);
    const req = request();
    h.client.write(rawFrame(req));
    await waitFor(() => expect(h.messages).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 320));
    const start = performance.now();
    const raw = rawFrame(response(req.requestId));
    h.upstream.write(raw);
    await waitFor(() => expect(h.received()).toEqual(raw));
    expect(performance.now() - start).toBeLessThan(250);
    expect(
      h.proxy.snapshot().records.find((r) => r.requestId === req.requestId)
        ?.observedResponseMs,
    ).toBeGreaterThanOrEqual(300);
  });

  it.each(["system.authenticate", "system.ping", "live_set.set_tempo"])(
    "does not delay %s",
    async (command) => {
      const h = await harness(1000);
      const req = request(command);
      const start = performance.now();
      h.client.write(rawFrame(req));
      await waitFor(() => expect(h.messages).toHaveLength(1));
      const raw = rawFrame(response(req.requestId));
      h.upstream.write(raw);
      await waitFor(() => expect(h.received()).toEqual(raw));
      expect(performance.now() - start).toBeLessThan(800);
      expect(
        h.proxy.snapshot().records.find((r) => r.requestId === req.requestId)
          ?.minimumReadMs,
      ).toBe(0);
    },
  );

  it("preserves fragmented/coalesced raw bytes and global downstream ordering, including auth and events", async () => {
    const h = await harness(180);
    const first = request();
    const auth = request("system.authenticate", { token: "secret" });
    const requests = Buffer.concat([rawFrame(first), rawFrame(auth)]);
    for (const [start, end] of [
      [0, 1],
      [1, 3],
      [3, 21],
      [21, requests.length],
    ]) {
      h.client.write(requests.subarray(start, end));
    }
    await waitFor(() => expect(h.messages).toHaveLength(2));
    expect(h.sent()).toEqual(requests);
    const frames = [
      rawFrame(event(1)),
      rawFrame(response(first.requestId)),
      rawFrame(event(2)),
      rawFrame(response(auth.requestId)),
    ];
    const all = Buffer.concat(frames);
    h.upstream.write(all.subarray(0, frames[0]!.length));
    await waitFor(() => expect(h.received()).toEqual(frames[0]));
    const offset = frames[0]!.length;
    for (const [start, end] of [
      [offset, offset + 1],
      [offset + 1, offset + 3],
      [offset + 3, offset + 35],
      [offset + 35, all.length],
    ]) {
      h.upstream.write(all.subarray(start, end));
    }
    await waitFor(() => expect(h.proxy.snapshot().pendingFrames).toBe(3));
    expect(h.received()).toEqual(frames[0]);
    await waitFor(() => expect(h.received()).toEqual(all));
    expect(new FrameDecoder().push(h.received()).map((m) => m.kind)).toEqual([
      "event",
      "response",
      "event",
      "response",
    ]);
  });

  it("exposes lifecycle timing without tokens, request arguments, bodies or uncontrolled command names", async () => {
    const events: AcceptanceBridgeTimingEvent[] = [];
    const h = await harness(20, (event) => events.push(event));
    const secret = "Bearer private-token-value";
    const req = request(secret, {
      token: secret,
      path: "/private/project",
      audio: secret,
    });
    h.client.write(rawFrame(req));
    await waitFor(() => expect(h.messages).toHaveLength(1));
    const raw = rawFrame({
      ...response(req.requestId),
      result: { token: secret },
    });
    h.upstream.write(raw);
    await waitFor(() => expect(h.received()).toEqual(raw));
    await h.proxy.close();
    const snapshot = h.proxy.snapshot();
    expect(JSON.stringify({ snapshot, events })).not.toContain(secret);
    expect(JSON.stringify({ snapshot, events })).not.toContain(
      "/private/project",
    );
    expect(
      snapshot.records.find((r) => r.requestId === req.requestId)?.command,
    ).toBe("[other]");
    expect(
      events
        .filter((e) => e.record.requestId === req.requestId)
        .map((e) => e.phase),
    ).toEqual(["queued", "started", "progress", "completed"]);
    expect(
      snapshot.records.every(
        (r) => r.endedMs !== undefined && r.endedMs >= r.queuedMs,
      ),
    ).toBe(true);
    snapshot.records[0]!.failure = secret;
    expect(JSON.stringify(h.proxy.snapshot())).not.toContain(secret);
  });

  it("cancels delayed work, clears buffers/timers, closes owned sockets and is idempotent", async () => {
    const h = await harness(1000);
    const req = request();
    h.client.write(rawFrame(req));
    await waitFor(() => expect(h.messages).toHaveLength(1));
    h.upstream.write(rawFrame(response(req.requestId)));
    await waitFor(() => expect(h.proxy.snapshot().pendingFrames).toBe(1));
    await h.proxy.close();
    await h.proxy.close();
    const snapshot = h.proxy.snapshot();
    expect(snapshot).toMatchObject({
      state: "closed",
      activeTunnels: 0,
      pendingBytes: 0,
      pendingFrames: 0,
    });
    expect(snapshot.failure).toBeUndefined();
    expect(
      snapshot.records.find((r) => r.requestId === req.requestId)?.state,
    ).toBe("cancelled");
    expect(h.received()).toHaveLength(0);
    await expect(connect(h.port)).rejects.toThrow();
    await waitFor(() => expect(h.upstream.destroyed).toBe(true));
  });

  it.each(["system.hello", "session.inspect"])(
    "accounts for pending read %s during intentional shutdown without resending",
    async (command) => {
      const events: AcceptanceBridgeTimingEvent[] = [];
      const h = await harness(0, (event) => events.push(event));
      const req = request(command, { authenticationToken: "not-for-evidence" });
      h.client.write(rawFrame(req));
      await waitFor(() => expect(h.messages).toHaveLength(1));
      await h.proxy.close();
      h.client.destroy();
      await h.proxy.close();
      expect(h.proxy.snapshot()).toMatchObject({
        state: "closed",
        activeTunnels: 0,
        pendingFrames: 0,
        pendingBytes: 0,
      });
      expect(h.proxy.snapshot().failure).toBeUndefined();
      const pending = h.proxy
        .snapshot()
        .records.find((record) => record.requestId === req.requestId);
      expect(pending).toMatchObject({ state: "cancelled", readOnly: true });
      expect(
        events
          .filter((event) => event.record.requestId === req.requestId)
          .map((event) => event.phase),
      ).toEqual(["queued", "started", "cancelled"]);
      expect(h.messages).toHaveLength(1);
      await waitFor(() => expect(h.upstream.destroyed).toBe(true));
      await expect(connect(h.port)).rejects.toThrow();
      expect(JSON.stringify(h.proxy.snapshot())).not.toContain(
        "not-for-evidence",
      );
    },
  );

  it.each(["transport.set_playing", "unknown.command"])(
    "preserves unaccounted mutation/unknown work on intentional close (%s)",
    async (command) => {
      const h = await harness(0);
      const req = request(command, { isPlaying: false });
      h.client.write(rawFrame(req));
      await waitFor(() => expect(h.messages).toHaveLength(1));
      await h.proxy.close();
      expect(h.proxy.snapshot()).toMatchObject({
        state: "failed",
        failure: "pending_mutation_or_unknown_at_close",
        activeTunnels: 0,
        pendingFrames: 0,
        pendingBytes: 0,
      });
      expect(
        h.proxy
          .snapshot()
          .records.find((record) => record.requestId === req.requestId)?.state,
      ).toBe("failed");
      expect(h.messages).toHaveLength(1);
    },
  );

  it("preserves unexpected read-client disconnects through later intentional cleanup", async () => {
    const h = await harness(0);
    h.client.write(rawFrame(request("system.hello")));
    await waitFor(() => expect(h.messages).toHaveLength(1));
    h.client.end();
    await waitFor(() =>
      expect(h.proxy.snapshot().failure).toBe(
        "client_closed_with_pending_work",
      ),
    );
    await h.proxy.close();
    expect(h.proxy.snapshot()).toMatchObject({
      state: "failed",
      failure: "client_closed_with_pending_work",
      activeTunnels: 0,
    });
  });

  it("records connection refusal and tears down instead of silently bypassing", async () => {
    const server = createServer();
    const unavailable = await listen(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const proxy = new AcceptanceBridgeTimingProxy({
      minimumReadMs: 10,
      testOnlyUpstreamPort: unavailable,
    });
    proxies.push(proxy);
    const port = await proxy.start();
    await connect(port);
    await waitFor(() =>
      expect(proxy.snapshot().failure).toBe("upstream_socket_error"),
    );
    await proxy.close();
    expect(proxy.snapshot()).toMatchObject({
      state: "failed",
      activeTunnels: 0,
    });
  });

  it.each(["count", "bytes"])(
    "fails explicitly on downstream queue %s overflow",
    async (bound) => {
      const h = await harness(1000);
      const req = request();
      h.client.write(rawFrame(req));
      await waitFor(() => expect(h.messages).toHaveLength(1));
      h.upstream.write(rawFrame(response(req.requestId)));
      const count =
        bound === "count" ? ACCEPTANCE_BRIDGE_TIMING_LIMITS.pendingFrames : 3;
      const payload = bound === "bytes" ? "x".repeat(3 * 1024 * 1024) : {};
      for (let index = 0; index < count; index++)
        h.upstream.write(rawFrame(event(index, payload)));
      await waitFor(() =>
        expect(h.proxy.snapshot().failure).toBe(
          "downstream_queue_limit_exceeded",
        ),
      );
      await h.proxy.close();
      expect(h.received()).toHaveLength(0);
      expect(h.proxy.snapshot()).toMatchObject({
        activeTunnels: 0,
        pendingBytes: 0,
        pendingFrames: 0,
      });
    },
  );

  it("rejects a fifth concurrent tunnel", async () => {
    const h = await harness();
    for (let index = 0; index < 4; index++) await connect(h.port);
    await waitFor(() =>
      expect(h.proxy.snapshot().failure).toBe("tunnel_limit_exceeded"),
    );
    await h.proxy.close();
    expect(h.proxy.snapshot().activeTunnels).toBe(0);
  });

  it("retains a complete multi-source conversation beyond 512 diagnostic records without closing the bridge", async () => {
    const h = await harness(0);
    const requests = Array.from({ length: 600 }, () => request("system.ping"));
    h.client.write(Buffer.concat(requests.map(rawFrame)));
    await waitFor(() => expect(h.messages.length).toBe(requests.length));
    const frames = requests.map((item) => rawFrame(response(item.requestId)));
    const responses = Buffer.concat(frames);
    let delivered = 0;
    for (let offset = 0; offset < frames.length; offset += 32) {
      const batch = Buffer.concat(frames.slice(offset, offset + 32));
      h.upstream.write(batch);
      delivered += batch.length;
      await waitFor(() => expect(h.received().length).toBe(delivered));
    }
    expect(h.received().equals(responses)).toBe(true);
    const snapshot = h.proxy.snapshot();
    expect(snapshot.state).toBe("listening");
    expect(snapshot.failure).toBeUndefined();
    const retained = snapshot.records.filter(
      (record) => record.stage === "request",
    );
    expect(retained).toHaveLength(requests.length);
    expect(retained.every((record) => record.state === "completed")).toBe(true);
    await h.proxy.close();
    expect(h.proxy.snapshot().records.at(-1)?.stage).toBe("close");
  });

  it("bounds retained receipts and fails closed rather than dropping evidence", async () => {
    const h = await harness();
    h.client.write(
      Buffer.concat(
        Array.from({ length: ACCEPTANCE_BRIDGE_TIMING_LIMITS.records }, () =>
          rawFrame(request("system.ping")),
        ),
      ),
    );
    await waitFor(() =>
      expect(h.proxy.snapshot().failure).toBe("evidence_limit_exceeded"),
    );
    await h.proxy.close();
    expect(h.proxy.snapshot().records.length).toBeLessThanOrEqual(
      ACCEPTANCE_BRIDGE_TIMING_LIMITS.records,
    );
    expect(h.proxy.snapshot().records.at(-1)?.stage).toBe("close");
  });

  it.each(["zero", "oversized", "invalid-json", "truncated"])(
    "fails closed for %s upstream frames without leaking payloads",
    async (kind) => {
      const h = await harness();
      const header = Buffer.alloc(4);
      if (kind === "oversized")
        header.writeUInt32BE(DEFAULT_MAX_FRAME_BYTES + 1);
      if (kind === "invalid-json") header.writeUInt32BE(6);
      if (kind === "truncated") header.writeUInt32BE(200);
      h.upstream.write(
        kind === "invalid-json"
          ? Buffer.concat([header, Buffer.from("secret")])
          : header,
      );
      if (kind === "truncated") h.upstream.end();
      await waitFor(() =>
        expect(h.proxy.snapshot().failure).toBe(
          kind === "truncated"
            ? "truncated_upstream_frame"
            : "invalid_upstream_frame",
        ),
      );
      expect(JSON.stringify(h.proxy.snapshot())).not.toContain("secret");
      expect(h.received()).toHaveLength(0);
    },
  );

  it("fails on an upstream disconnect with delayed work", async () => {
    const h = await harness(1000);
    const req = request();
    h.client.write(rawFrame(req));
    await waitFor(() => expect(h.messages).toHaveLength(1));
    h.upstream.end(rawFrame(response(req.requestId)));
    await waitFor(() =>
      expect(h.proxy.snapshot().failure).toBe(
        "upstream_closed_with_pending_work",
      ),
    );
    expect(h.received()).toHaveLength(0);
  });

  it("fails safely when the observer throws", async () => {
    const proxy = new AcceptanceBridgeTimingProxy({
      minimumReadMs: 1,
      onEvent: () => {
        throw new Error("secret observer details");
      },
    });
    proxies.push(proxy);
    await expect(proxy.start()).rejects.toThrow("event_callback_failed");
    await proxy.close();
    expect(proxy.snapshot().failure).toBe("event_callback_failed");
    expect(JSON.stringify(proxy.snapshot())).not.toContain("secret");
  });

  it("cancels startup without leaving a listening server", async () => {
    const proxy = new AcceptanceBridgeTimingProxy({ minimumReadMs: 1 });
    proxies.push(proxy);
    const started = proxy.start();
    const rejected = expect(started).rejects.toThrow("start_cancelled");
    await proxy.close();
    await rejected;
    expect(proxy.snapshot()).toMatchObject({
      state: "closed",
      activeTunnels: 0,
    });
    await expect(proxy.start()).rejects.toThrow("timing_proxy_not_idle");
  });

  it("records a clean idle disconnect as completed", async () => {
    const h = await harness();
    h.client.end();
    await waitFor(() => expect(h.proxy.snapshot().activeTunnels).toBe(0));
    expect(h.proxy.snapshot().failure).toBeUndefined();
    expect(
      h.proxy.snapshot().records.find((r) => r.stage === "tunnel")?.state,
    ).toBe("completed");
  });

  it.each(["duplicate-request", "unmatched-response", "bad-client-frame"])(
    "fails closed for %s",
    async (kind) => {
      const h = await harness();
      const req = request();
      if (kind === "duplicate-request")
        h.client.write(Buffer.concat([rawFrame(req), rawFrame(req)]));
      if (kind === "unmatched-response")
        h.upstream.write(rawFrame(response(req.requestId)));
      if (kind === "bad-client-frame") h.client.write(Buffer.alloc(4));
      const failure = {
        "duplicate-request": "duplicate_request_id",
        "unmatched-response": "unmatched_response",
        "bad-client-frame": "invalid_client_frame",
      }[kind];
      await waitFor(() => expect(h.proxy.snapshot().failure).toBe(failure));
      await h.proxy.close();
      expect(h.proxy.snapshot().activeTunnels).toBe(0);
    },
  );
});
