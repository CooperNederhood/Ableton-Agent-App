import type {
  ListeningExecutionContext,
  ListeningOwner,
} from "@ableton-agent/application";
import type {
  DecisionConfiguration,
  DecisionReview,
  DecisionView,
} from "@ableton-agent/agent-config/schemas";
import type {
  decisionRecordingStore,
  RecordingEntry,
} from "@ableton-agent/project-state";
import type { MonitoringPassPlan } from "./monitoring-controller.js";
import type {
  MonitoringBarFeatures,
  MonitoringBarReport,
} from "./monitoring-stream.js";
import {
  monitors,
  type DecisionContext,
  type DecisionProvider,
  type DecisionRequest,
} from "./decision-model.js";
import type { ProjectionEvidence } from "./state-projection.js";
import { DecisionReplays } from "./decision-replay.js";

export interface RecordingStorage {
  path(sessionId: string): Promise<string>;
  store: typeof decisionRecordingStore;
}
export type Answer =
  Awaited<ReturnType<DecisionProvider["decide"]>> | { error: string };
export interface RecordedInference {
  version: 1;
  revision: number;
  configuration: DecisionConfiguration;
  request: DecisionRequest;
  context: DecisionContext;
  observations: Record<string, number>;
  initialEvidence?: Record<string, ProjectionEvidence>;
  extraHistory: Record<string, ProjectionEvidence["memory"]["recent"]>;
  continuity: number;
  elapsed: number;
}
type Writer = Awaited<ReturnType<typeof decisionRecordingStore.start>>;
const features = (input: MonitoringBarFeatures) => ({
  features: input.features.map(({ type, values, grid }) => ({
    type,
    values,
    ...(grid && { grid: { cells: { length: grid.cells.length } } }),
  })),
});
type HistoryBar = MonitoringBarReport["memory"]["recent"][number];
const historyBar = ({ bar, features: input }: HistoryBar) => ({
  bar,
  features: features(input),
});
const cue = (event: MonitoringBarReport["episodes"][number]) =>
  event.kind === "fill"
    ? { kind: event.kind, startBar: event.startBar, endBar: event.endBar }
    : { kind: event.kind, bar: event.bar };
type MeasurementRef = { id: number; controllers: string[] };
function evidence<T>(
  report: MonitoringBarReport,
  link: (item: HistoryBar) => T,
) {
  const {
    listenerId,
    bar,
    measured,
    episodes,
    memory: { recent, reference },
    snapshot: { projection, state, periodBars, patternVersion, lastDistance },
  } = report;
  return {
    listenerId,
    bar,
    ...(measured && { measured: features(measured) }),
    episodes: episodes.map(cue),
    snapshot: { projection, state, periodBars, patternVersion, lastDistance },
    memory: {
      recent: recent.map(link),
      reference: reference && {
        phase: reference.phase,
        periodBars: reference.periodBars,
        patternVersion: reference.patternVersion,
        expected: link(reference.expected),
      },
    },
  };
}

class Take {
  queue: RecordingEntry[] = [];
  writing: Promise<void> | undefined;
  error: string | undefined;
  observations = new WeakMap<
    MonitoringBarReport["snapshot"],
    { id: number; length: number; bar: number }
  >();
  measurements = new WeakMap<MonitoringBarFeatures, MeasurementRef>();
  runs = new WeakMap<object, { id: number; boundary: number }>();
  sequence = 0;
  continuity = 0;
  origin: number | undefined;
  pass: string | undefined;
  segment = 0;
  lastBar = 0;
  constructor(
    readonly writer: Writer,
    readonly failed: () => void,
  ) {}
  position(boundary: number, pass?: string) {
    if (
      this.origin === undefined ||
      (pass && this.pass && this.pass !== pass) ||
      boundary < this.origin
    ) {
      this.origin = boundary - this.lastBar;
      this.segment++;
    }
    if (pass) this.pass = pass;
    const bar = boundary - this.origin + 1;
    this.lastBar = Math.max(bar, this.lastBar);
    return bar;
  }
  fail(error: unknown) {
    this.error = String(error);
    this.failed();
  }
  push(entry: RecordingEntry) {
    if (this.error) return;
    if (this.queue.length >= 256) {
      this.fail("Recording buffer full");
      return;
    }
    this.queue.push(entry);
    if (!this.writing) {
      this.writing = new Promise<void>((resolve) => setImmediate(resolve))
        .then(async () => {
          while (this.queue.length)
            await this.writer.write(this.queue.splice(0, 32));
        })
        .catch((error: unknown) => this.fail(error))
        .finally(() => {
          this.writing = undefined;
        });
    }
  }
  async close() {
    await this.writing;
    try {
      await this.writer.finish(this.error);
    } catch (error) {
      this.error = String(error);
    }
  }
}

export class DecisionRecorder {
  private current: Take | undefined;
  private session: string | undefined;
  private closing = Promise.resolve();
  private lifetime = new AbortController();
  private replays: DecisionReplays;
  private pending = false;
  private error: string | undefined;
  constructor(
    private storage: RecordingStorage,
    private changed: () => void,
    provider?: DecisionProvider,
  ) {
    this.replays = new DecisionReplays(provider);
  }
  get active() {
    return !!this.current;
  }
  get status() {
    return {
      active: this.active,
      pending: this.pending,
      take: this.current?.writer.take,
      error: this.error,
    };
  }
  bind(session: string | undefined) {
    if (this.session === session) return;
    void this.stop();
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.replays.clear();
    this.session = session;
    this.error = undefined;
  }
  async start(session: string, controllers: readonly string[]) {
    if (this.session !== session || this.pending || this.active)
      throw new Error("Recording session changed or busy");
    this.pending = true;
    this.error = undefined;
    const { signal } = this.lifetime;
    this.changed();
    try {
      await this.closing;
      const path = await this.storage.path(session);
      signal.throwIfAborted();
      const writer = await this.storage.store.start(path, controllers);
      if (signal.aborted) {
        await writer.finish("Session closed");
        return;
      }
      this.current = new Take(writer, () => void this.stop());
    } catch (error) {
      if (!signal.aborted) this.error = String(error);
      throw error;
    } finally {
      this.pending = false;
      this.changed();
    }
  }
  stop() {
    const take = this.current;
    if (!take) return this.closing;
    this.current = undefined;
    const { signal } = this.lifetime;
    this.pending = true;
    this.closing = take.close().then(() => {
      if (!signal.aborted) this.error = take.error;
      this.pending = false;
      this.changed();
    });
    this.changed();
    return this.closing;
  }
  observe(
    report: MonitoringBarReport,
    pass: string,
    plan: MonitoringPassPlan,
    instances: Iterable<{ owner: ListeningOwner; view: DecisionView }>,
  ) {
    const take = this.current;
    if (!take) return;
    try {
      const track = plan.tracks.find((t) => t.listenerId === report.listenerId);
      const connected = Array.from(instances).filter(
        ({ owner, view }) =>
          owner.sessionId === this.session &&
          monitors(view.configuration).some(
            (w) =>
              w.listenerId === report.listenerId &&
              w.sourceDeviceReference === track?.deviceReference &&
              w.sourceTrackReference === track.trackReference,
          ),
      );
      if (!connected.length || take.observations.has(report.snapshot)) return;
      const id = ++take.sequence;
      const bar = take.position(report.bar, pass);
      const controllers = [...new Set(connected.map((i) => i.owner.agentId))];
      if (report.measured)
        take.measurements.set(report.measured, { id, controllers });
      take.observations.set(report.snapshot, {
        id,
        length: report.memory.recent.length,
        bar,
      });
      take.push({
        kind: "observation",
        id,
        bar,
        monitor: report.listenerId,
        controllers,
        data: {
          version: 1,
          segment: take.segment,
          agents: connected.map((i) => i.view.agentId),
          evidence: evidence(report, (item) => {
            const ref = take.measurements.get(item.features);
            return ref &&
              controllers.every((id) => ref.controllers.includes(id))
              ? ref.id
              : historyBar(item);
          }),
          gaps: report.snapshot.gaps,
          missing: !report.measured,
        },
      });
    } catch (error) {
      take.fail(error);
    }
  }
  infer(
    owner: ListeningOwner,
    view: DecisionView,
    run: object,
    boundary: number,
    request: DecisionRequest,
    context: DecisionContext,
    reports: ReadonlyMap<string, MonitoringBarReport>,
  ) {
    const take = this.current;
    if (!take || owner.sessionId !== this.session) return;
    try {
      const id = ++take.sequence;
      const observations = new Map<string, number>();
      const initialEvidence = new Map<string, ProjectionEvidence>();
      const extraHistory = new Map<
        string,
        ProjectionEvidence["memory"]["recent"]
      >();
      let bar: number | undefined;
      for (const [listener, report] of reports) {
        const saved = take.observations.get(report.snapshot);
        if (!saved) {
          // A context monitor can still be using the last bar before Record.
          initialEvidence.set(listener, evidence(report, historyBar));
          continue;
        }
        observations.set(listener, saved.id);
        if (context.fromMonitor && listener === context.trigger)
          bar = saved.bar;
        const recent = report.memory.recent;
        if (recent.length > saved.length)
          extraHistory.set(
            listener,
            recent.slice(0, recent.length - saved.length).map(historyBar),
          );
      }
      const prior = take.runs.get(run);
      const continuity =
        prior && prior.boundary <= boundary ? prior.id : ++take.continuity;
      take.runs.set(run, { id: continuity, boundary });
      const data: RecordedInference = {
        version: 1,
        revision: view.version,
        configuration: view.configuration,
        request,
        context: {
          ...context,
          sources: context.sources.map((source) => ({
            ...source,
            episodes: source.episodes.map(({ kind, bar, startBar }) => ({
              kind,
              ...(bar !== undefined && { bar }),
              ...(startBar !== undefined && { startBar }),
            })),
          })),
        },
        observations: Object.fromEntries(observations),
        ...(initialEvidence.size && {
          initialEvidence: Object.fromEntries(initialEvidence),
        }),
        extraHistory: Object.fromEntries(extraHistory),
        continuity,
        elapsed:
          prior && prior.id === continuity ? boundary - prior.boundary : 0,
      };
      take.push({
        kind: "inference",
        id,
        agent: view.agentId,
        controller: owner.agentId,
        bar: bar ?? take.position(boundary),
        data,
      });
      return (answer: Answer) => {
        if (this.current === take)
          take.push({ kind: "answer", id, data: answer });
      };
    } catch (error) {
      take.fail(error);
      return;
    }
  }
  async review(
    owner: ListeningOwner,
    request: DecisionReview,
    context: ListeningExecutionContext,
  ) {
    if (owner.sessionId !== this.session)
      throw new Error("Select the recording's session");
    const signal = AbortSignal.any([
      this.lifetime.signal,
      ...(context.signal ? [context.signal] : []),
      ...(context.sessionSignal ? [context.sessionSignal] : []),
    ]);
    const controller = owner.agentId;
    signal.throwIfAborted();
    if (request.action === "compare-decisions")
      return this.replays.compare(controller, request);
    await this.closing;
    await this.current?.writing;
    const limit =
      request.limit ??
      (request.action === "inspect-decision-recording" &&
      request.detail === "observations"
        ? 2
        : 16);
    const data = await this.storage.store.read(
      await this.storage.path(owner.sessionId),
      controller,
      {
        ...request,
        limit,
        observations:
          request.action === "inspect-decision-recording" &&
          request.detail === "observations",
      },
    );
    signal.throwIfAborted();
    for (const t of data.takes)
      if (t.status === "open" && t.take !== this.current?.writer.take) {
        t.status = "incomplete";
        t.reason = "Recording interrupted";
      }
    if (
      request.take !== undefined &&
      !data.takes.some((t) => t.take === request.take)
    )
      throw new Error("Take not found for this controller");
    return this.replays.review(controller, request, data, limit, signal);
  }
}
