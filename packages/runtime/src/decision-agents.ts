import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ListeningExecutionContext,
  ListeningOwner,
} from "@ableton-agent/application";
import {
  decisionConfigurationSchema,
  decisionChoiceIssue,
  type DecisionConfiguration,
  type DecisionOperation,
  type DecisionResult,
  type DecisionView,
} from "@ableton-agent/agent-config/schemas";
import { createDecisionEvaluator } from "./decision-evaluator.js";
import {
  monitors,
  validatePolicy,
  type DecisionProvider,
} from "./decision-model.js";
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
  unsubscribe?: () => void;
  modelError?: string;
};
const sameOwner = (a: ListeningOwner, b: ListeningOwner) =>
  a.sessionId === b.sessionId &&
  a.liveSetId === b.liveSetId &&
  a.agentId === b.agentId;

function covered(before: DecisionConfiguration, next: DecisionConfiguration) {
  return (
    isDeepStrictEqual(before.track, next.track) &&
    (!next.policy.emptyClip || !!before.policy.emptyClip) &&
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
  events: () =>
    | (Pick<LiveEventRuntime, "getState" | "listStates"> &
        Partial<Pick<LiveEventRuntime, "subscribeOccurrence">>)
    | undefined,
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
        return `Live event ${JSON.stringify(state?.definition.name ?? id)}: ${value ? JSON.stringify(value) : "unknown"}`;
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
    const config = item.view.configuration;
    if (!config.track || decisionChoiceIssue(config))
      throw new Error(
        "Choose a MIDI target and 2–26 choices before granting access",
      );
    for (const other of instances.values())
      if (
        other !== item &&
        other.view.granted &&
        other.view.configuration.track?.expectedReference ===
          config.track.expectedReference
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
    validatePolicy(configuration);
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
  function snapshot(item: Instance) {
    const view = structuredClone(item.view);
    const { wires, clips, track } = view.configuration;
    const reasons = [];
    const triggers = wires.filter(
      (w) => w.enabled && w.responseMode === "automatic",
    );
    if (!triggers.length) reasons.push("Connect a trigger");
    else if (
      !triggers.some((w) => {
        if (w.kind === "monitor")
          return monitoring
            .snapshot()
            .tracks.some(
              (t) =>
                t.listenerId === w.listenerId &&
                !t.pending &&
                t.deviceReference === w.sourceDeviceReference &&
                t.trackReference === w.sourceTrackReference,
            );
        const event = events()?.getState(w.eventId);
        return (
          event?.definition.enabled && event.resolution.status === "resolved"
        );
      })
    )
      reasons.push("Reconnect a trigger source");
    const issue = decisionChoiceIssue(view.configuration);
    if (issue) reasons.push(issue);
    if (clips.length && !track) reasons.push("Select a MIDI target");
    if (item.modelError) reasons.push(item.modelError);
    if (view.status === "blocked" || view.status === "reconnecting")
      reasons.push(view.reason ?? "Reconnect to Live");
    if (!reasons.length && view.status === "waiting")
      reasons.push("Waiting for fresh evidence");
    view.readiness = reasons;
    return view;
  }
  async function wire(item: Instance, previous?: DecisionConfiguration) {
    const { view } = item;
    const config = view.configuration;
    item.unsubscribe?.();
    delete item.unsubscribe;
    if (
      config.wires.some(
        (w) =>
          w.enabled && w.kind === "event" && w.responseMode === "automatic",
      )
    ) {
      const stop = events()?.subscribeOccurrence?.(item.evaluator.onEvent);
      if (stop) item.unsubscribe = stop;
    }
    const active = monitors(config);
    const old = previous ? monitors(previous) : [];
    const removed = old.filter(
      (w) =>
        !active.some(
          (n) =>
            n.listenerId === w.listenerId &&
            n.sourceDeviceReference === w.sourceDeviceReference,
        ),
    );
    if (removed.length)
      await release(
        item,
        removed.map((w) => w.listenerId),
      );
    if (item.lifetime.signal.aborted || config !== view.configuration) return;
    const added = active.filter(
      (w) =>
        !old.some(
          (n) =>
            n.listenerId === w.listenerId &&
            n.sourceDeviceReference === w.sourceDeviceReference,
        ) ||
        !monitoring
          .snapshot()
          .tracks.some((t) => t.listenerId === w.listenerId),
    );
    if (!added.length) {
      if (view.status === "reconnecting") {
        view.status = "waiting";
        delete view.reason;
      }
      return;
    }
    try {
      const result = await monitoring.arm(
        {
          listenerIds: added.map((w) => w.listenerId),
          expectedDevices: new Map(
            added.map((w) => [w.listenerId, w.sourceDeviceReference]),
          ),
          consumerId: view.agentId,
        },
        contextFor(item),
      );
      if (item.lifetime.signal.aborted || config !== view.configuration) return;
      for (const w of added) {
        const track = result.tracks.find((t) => t.listenerId === w.listenerId);
        if (!track || result.status === "failed")
          throw new Error(result.error ?? "Monitor unavailable");
        if (
          track.deviceReference &&
          track.deviceReference !== w.sourceDeviceReference
        )
          throw new Error("Monitor device changed. Rewire this source.");
      }
      if (view.status === "reconnecting" || view.status === "blocked") {
        view.status = "waiting";
        delete view.reason;
      }
    } catch (error) {
      if (item.lifetime.signal.aborted || config !== view.configuration) return;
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
    ids = monitors(item.view.configuration).map((w) => w.listenerId),
  ) {
    if (!ids.length) return;
    const result = await monitoring.disarm(
      ids,
      contextFor(item),
      item.view.agentId,
    );
    if (result.status === "failed")
      throw new Error(result.error ?? "Monitor release failed");
  }
  function remove(item: Instance) {
    instances.delete(item.view.agentId);
    item.unsubscribe?.();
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
    const config = item.view.configuration;
    delete item.modelError;
    if (
      !config.track ||
      decisionChoiceIssue(config) ||
      !config.wires.some((w) => w.enabled && w.responseMode === "automatic")
    )
      return;
    if (!provider?.checkInstalled && provider) return;
    void item.evaluator.warmup(item.lifetime.signal).catch((error: unknown) => {
      if (!item.lifetime.signal.aborted && item.view.configuration === config) {
        item.modelError = String(error);
        changed();
        record("warmup-failed", {
          agentId: item.view.agentId,
          detail: String(error),
        });
      }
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
          .map(snapshot),
      };
    const item =
      request.action === "create-decision-agent"
        ? create(owner, request.configuration, randomUUID(), 1)
        : lookup(owner, request);
    const { view } = item;
    switch (request.action) {
      case "inspect-decision-agent":
        return { agents: [snapshot(item)], availableEvents };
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
          ...(request.changes.track === null && { track: undefined }),
        });
        validatePolicy(config);
        cancel(item, "Configuration updated");
        if (!covered(old, config) || decisionChoiceIssue(config))
          view.granted = false;
        const remap = (role: string | null) => {
          if (!role || !isDeepStrictEqual(old.track, config.track)) return null;
          const previous = old.clips.find((clip) => clip.role === role);
          return (
            config.clips.find(
              (clip) =>
                clip.expectedClipReference === previous?.expectedClipReference,
            )?.role ?? null
          );
        };
        view.playing = remap(view.playing);
        view.queued = remap(view.queued);
        view.configuration = config;
        view.version++;
        warm(item);
        await wire(item, old);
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
          const playing = await item.evaluator.validate(signal);
          if (item.approval !== token)
            throw new Error("Launch approval expired");
          view.playing = playing;
          view.queued = null;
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
      agents: item.lifetime.signal.aborted ? [] : [snapshot(item)],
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
      warm(item);
      void wire(item);
    },
    reconnect() {
      for (const item of instances.values())
        if (["reconnecting", "blocked"].includes(item.view.status))
          void wire(item);
    },
    disconnect() {
      for (const item of instances.values()) {
        if (
          !item.view.configuration.wires.some((w) => w.enabled) &&
          !item.view.granted &&
          !item.approval &&
          !item.approvedVersion
        )
          continue;
        cancel(item, "Live disconnected", "reconnecting");
        item.unsubscribe?.();
        delete item.unsubscribe;
        if (item.view.granted) {
          item.view.granted = false;
          item.view.version++;
        }
        item.view.queued = item.view.playing = null;
      }
      changed();
    },
    list(sessionId: string) {
      return [...instances.values()]
        .filter((i) => i.owner.sessionId === sessionId)
        .map((i) => ({
          agentInstanceId: i.owner.agentId,
          agent: snapshot(i),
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
        if (
          monitors(item.view.configuration).some(
            (w) => !listenerId || w.listenerId === listenerId,
          )
        ) {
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
