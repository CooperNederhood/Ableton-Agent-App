import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ListeningExecutionContext,
  ListeningOwner,
} from "@ableton-agent/application";
import {
  decisionConfigurationSchema,
  type DecisionConfiguration,
  type DecisionOperation,
  type DecisionResult,
  type DecisionView,
} from "@ableton-agent/agent-config/schemas";
import { createDecisionEvaluator } from "./decision-evaluator.js";
import { validatePolicy, type DecisionProvider } from "./decision-model.js";
import type { LiveEventRuntime } from "./live-event-runtime.js";
import type { MonitoringRegistry } from "./monitoring-controller.js";

type Grant = Extract<
  DecisionOperation,
  { action: "grant-decision-agent-actions" }
>;
type Evaluator = ReturnType<typeof createDecisionEvaluator>;
type Instance = {
  owner: ListeningOwner;
  view: DecisionView;
  evaluator: Evaluator;
  lifetime: AbortController;
  approval?: symbol;
  approvedVersion?: number;
};
const sameOwner = (a: ListeningOwner, b: ListeningOwner) =>
  a.sessionId === b.sessionId &&
  a.liveSetId === b.liveSetId &&
  a.agentId === b.agentId;

function covered(before: DecisionConfiguration, next: DecisionConfiguration) {
  return (
    isDeepStrictEqual(before.track, next.track) &&
    next.clips.every((clip) =>
      before.clips.some(
        (old) =>
          old.expectedClipReference === clip.expectedClipReference &&
          old.sceneIndex === clip.sceneIndex &&
          old.expectedClipName === clip.expectedClipName,
      ),
    )
  );
}

export function createDecisionAgents(
  live: Parameters<typeof createDecisionEvaluator>[0],
  monitoring: Pick<MonitoringRegistry, "arm" | "disarm" | "snapshot">,
  record: Parameters<typeof createDecisionEvaluator>[3],
  events: () => Pick<LiveEventRuntime, "getState" | "listStates"> | undefined,
  provider?: DecisionProvider,
) {
  const instances = new Map<string, Instance>();
  const listeners = new Set<(owner?: ListeningOwner) => void>();
  const changed = (owner?: ListeningOwner) =>
    listeners.forEach((notify) => notify(owner));
  function liveContext(ids: readonly string[]) {
    return ids
      .map((id) => {
        const state = events()?.getState(id);
        const value =
          state?.definition.enabled && state.resolution.status === "resolved"
            ? state.latestState
            : undefined;
        return `Live event ${JSON.stringify(state?.definition.name ?? id)}: ${value ? JSON.stringify(value).slice(0, 512) : "unknown"}`;
      })
      .join("\n");
  }
  function lookup(
    owner: ListeningOwner,
    request: { agentId: string; expectedVersion?: number },
  ) {
    const item = instances.get(request.agentId);
    if (!item || !sameOwner(owner, item.owner))
      throw new Error("Decision agent not found for this controller");
    if (
      request.expectedVersion !== undefined &&
      request.expectedVersion !== item.view.version
    )
      throw new Error(
        "Decision agent changed. Inspect its latest version before editing.",
      );
    return item;
  }
  function checkTarget(item: Instance) {
    for (const other of instances.values())
      if (
        other !== item &&
        other.view.granted &&
        other.view.configuration.track.expectedReference ===
          item.view.configuration.track.expectedReference
      )
        throw new Error("Another decision agent already controls this track");
  }
  function cancel(
    item: Instance,
    reason: string,
    status: DecisionView["status"] = "waiting",
  ) {
    delete item.approval;
    delete item.approvedVersion;
    item.evaluator.interrupt(reason, status);
  }
  function create(
    owner: ListeningOwner,
    configuration: DecisionConfiguration,
    agentId: string,
    version: number,
  ) {
    validatePolicy(configuration, configuration.policy);
    const view: DecisionView = {
      configuration: structuredClone(configuration),
      agentId,
      version,
      granted: false,
      status: "waiting",
      playing: null,
      queued: null,
      skippedBars: 0,
      decisions: [],
    };
    const lifetime = new AbortController();
    const evaluator = createDecisionEvaluator(
      live,
      view,
      owner,
      (event, values) => {
        record(event, {
          agentId,
          controller: owner.agentId,
          version: view.version,
          ...values,
        });
        if (!lifetime.signal.aborted)
          changed(event === "yielded" ? owner : undefined);
      },
      provider,
      liveContext,
    );
    const item: Instance = { owner, view, lifetime, evaluator };
    instances.set(agentId, item);
    return item;
  }
  const contextFor = (item: Instance): ListeningExecutionContext => ({
    sessionId: item.owner.sessionId,
    agentId: item.owner.agentId,
    trace: {
      traceId: randomUUID(),
      correlationId: randomUUID(),
      causationId: randomUUID(),
    },
  });
  async function wire(item: Instance) {
    const { view } = item;
    const config = view.configuration;
    const id = config.listenerId;
    try {
      const result = await monitoring.arm(
        {
          listenerIds: [id],
          expectedDevices: new Map([[id, config.sourceDeviceReference]]),
          consumerId: view.agentId,
        },
        contextFor(item),
      );
      if (item.lifetime.signal.aborted || config !== view.configuration) return;
      const track = result.tracks.find((t) => t.listenerId === id);
      if (!track || result.status === "failed")
        throw new Error(result.error ?? "Monitor unavailable");
      if (
        track.deviceReference &&
        track.deviceReference !== config.sourceDeviceReference
      )
        throw new Error("Monitor device changed. Rewire this source.");
      if (view.status === "reconnecting") view.status = "waiting";
    } catch (error) {
      if (item.lifetime.signal.aborted || config !== view.configuration) return;
      view.granted = false;
      cancel(
        item,
        error instanceof Error ? error.message : String(error),
        "blocked",
      );
      record("wire-failed", { agentId: view.agentId, reason: view.reason });
    }
    changed();
  }
  async function release(
    item: Instance,
    id = item.view.configuration.listenerId,
  ) {
    const result = await monitoring.disarm(
      [id],
      contextFor(item),
      item.view.agentId,
    );
    if (result.status === "failed")
      throw new Error(result.error ?? "Monitor release failed");
  }
  function remove(item: Instance) {
    instances.delete(item.view.agentId);
    item.lifetime.abort();
    cancel(item, "Decision agent removed");
    return release(item);
  }
  async function authorize(
    owner: ListeningOwner,
    request: Grant,
    ask: (config: DecisionConfiguration) => Promise<boolean>,
  ) {
    const item = lookup(owner, request);
    checkTarget(item);
    const token = Symbol();
    item.approval = token;
    delete item.approvedVersion;
    try {
      if (
        !(await ask(structuredClone(item.view.configuration))) ||
        item.approval !== token ||
        item.view.version !== request.expectedVersion
      )
        return false;
      item.approvedVersion = request.expectedVersion;
      return true;
    } finally {
      if (item.approval === token) delete item.approval;
    }
  }
  function warm(item: Instance) {
    if (!provider?.checkInstalled && provider) return;
    void item.evaluator.warmup(item.lifetime.signal).catch((error: unknown) => {
      if (!item.lifetime.signal.aborted)
        record("warmup-failed", {
          agentId: item.view.agentId,
          detail: String(error),
        });
    });
  }
  async function execute(
    request: DecisionOperation,
    owner: ListeningOwner,
    context: ListeningExecutionContext,
  ): Promise<DecisionResult> {
    context.signal?.throwIfAborted();
    context.sessionSignal?.throwIfAborted();
    const availableEvents =
      events()
        ?.listStates()
        .filter(
          ({ definition: d }) =>
            d.enabled && d.kind !== "track.pattern_changed",
        )
        .map(({ definition: { id, name, kind } }) => ({ id, name, kind })) ??
      [];
    if (request.action === "list-decision-agents")
      return {
        availableEvents,
        agents: [...instances.values()]
          .filter((i) => sameOwner(i.owner, owner))
          .map((i) => structuredClone(i.view)),
      };
    const item =
      request.action === "create-decision-agent"
        ? create(owner, request.configuration, randomUUID(), 1)
        : lookup(owner, request);
    const { view } = item;
    switch (request.action) {
      case "inspect-decision-agent":
        return { agents: [structuredClone(view)], availableEvents };
      case "create-decision-agent":
        context.sessionSignal?.addEventListener(
          "abort",
          () => {
            void remove(item).catch((error: unknown) =>
              record("release-failed", {
                agentId: view.agentId,
                detail: String(error),
              }),
            );
            changed();
          },
          { once: true, signal: item.lifetime.signal },
        );
        warm(item);
        await wire(item);
        break;
      case "update-decision-agent": {
        const old = view.configuration;
        const config = decisionConfigurationSchema.parse({
          ...old,
          ...request.changes,
        });
        validatePolicy(config, config.policy);
        const rewired =
          old.listenerId !== config.listenerId ||
          old.sourceDeviceReference !== config.sourceDeviceReference ||
          old.sourceTrackReference !== config.sourceTrackReference;
        cancel(item, "Configuration updated");
        if (!covered(old, config)) view.granted = false;
        if (!isDeepStrictEqual(old.track, config.track))
          view.playing = view.queued = null;
        view.configuration = config;
        view.version++;
        if (old.model !== config.model) warm(item);
        if (rewired) await release(item, old.listenerId);
        if (
          rewired ||
          !monitoring
            .snapshot()
            .tracks.some((t) => t.listenerId === config.listenerId)
        )
          await wire(item);
        break;
      }
      case "grant-decision-agent-actions": {
        if (item.approvedVersion !== view.version)
          throw new Error("Explicit launch approval required");
        delete item.approvedVersion;
        const token = Symbol();
        item.approval = token;
        const signal = AbortSignal.any([
          item.lifetime.signal,
          ...(context.signal ? [context.signal] : []),
          ...(context.sessionSignal ? [context.sessionSignal] : []),
        ]);
        try {
          await item.evaluator.validate(signal);
          if (item.approval !== token)
            throw new Error("Launch approval expired");
        } finally {
          if (item.approval === token) delete item.approval;
        }
        lookup(owner, request);
        checkTarget(item);
        cancel(item, "Launch permission granted");
        view.granted = true;
        view.version++;
        break;
      }
      case "revoke-decision-agent-actions":
        cancel(item, "Launch permission revoked");
        view.granted = false;
        view.version++;
        break;
      case "delete-decision-agent":
        try {
          await remove(item);
        } finally {
          changed(owner);
        }
        break;
    }
    record("configured", {
      agentId: view.agentId,
      action: request.action,
      version: view.version,
    });
    if (request.action !== "delete-decision-agent") changed(owner);
    return {
      agents: item.lifetime.signal.aborted ? [] : [structuredClone(view)],
      availableEvents,
    };
  }
  return {
    execute,
    authorize,
    subscribe(notify: (owner?: ListeningOwner) => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    restore(
      owner: ListeningOwner,
      saved: {
        id: string;
        version: number;
        configuration: DecisionConfiguration;
      },
    ) {
      if (instances.has(saved.id)) return;
      const item = create(owner, saved.configuration, saved.id, saved.version);
      void wire(item);
    },
    reconnect() {
      for (const item of instances.values())
        if (["reconnecting", "blocked"].includes(item.view.status))
          void wire(item);
    },
    disconnect() {
      for (const item of instances.values()) {
        cancel(item, "Live disconnected", "reconnecting");
        item.view.granted = false;
        item.view.version++;
        item.view.queued = item.view.playing = null;
      }
      changed();
    },
    list(sessionId: string) {
      return [...instances.values()]
        .filter((i) => i.owner.sessionId === sessionId)
        .map((i) => ({
          agentInstanceId: i.owner.agentId,
          agent: structuredClone(i.view),
        }));
    },
    bind(
      sessionId: string | undefined,
      liveSetId: string | undefined,
      agents: readonly string[],
    ) {
      for (const item of instances.values())
        if (
          item.owner.sessionId !== sessionId ||
          item.owner.liveSetId !== liveSetId ||
          !agents.includes(item.owner.agentId)
        )
          void remove(item).catch((error: unknown) =>
            record("release-failed", {
              agentId: item.view.agentId,
              detail: String(error),
            }),
          );
    },
    onBar(...args: Parameters<Evaluator["onBar"]>) {
      for (const item of instances.values()) item.evaluator.onBar(...args);
    },
    interrupt(reason: string, listenerId?: string, failed = false) {
      for (const item of instances.values())
        if (!listenerId || listenerId === item.view.configuration.listenerId) {
          if (
            !failed &&
            (item.view.status === "blocked" ||
              item.view.status === "reconnecting")
          )
            continue;
          cancel(item, reason, failed ? "blocked" : "waiting");
          if (failed && item.view.granted) {
            item.view.granted = false;
            item.view.version++;
          }
        }
      changed();
    },
  };
}
