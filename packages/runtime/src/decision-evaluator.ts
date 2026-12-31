import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { AbletonService } from "@ableton-agent/ableton-contracts";
import type { ListeningOwner } from "@ableton-agent/application";
import { decisionChoiceIssue } from "@ableton-agent/agent-config/schemas";
import type {
  DecisionConfiguration,
  DecisionMonitor,
  DecisionView,
  LiveEventOccurrence,
} from "@ableton-agent/agent-config/schemas";
import type { MonitoringPassPlan } from "./monitoring-controller.js";
import type { MonitoringBarReport } from "./monitoring-stream.js";
import {
  buildDecisionRequest,
  decisionRequest,
  type DecisionContext,
  monitors,
  ollamaDecisionProvider,
  type DecisionProvider,
} from "./decision-model.js";
import type { DecisionRecorder } from "./decision-recording.js";
import type { LiveEventBridge } from "./live-event-runtime.js";
import type { InspectSessionListeningSourceResult } from "@ableton-agent/protocol";

type Clip = DecisionConfiguration["clips"][number];
type Decision = DecisionView["decisions"][number];
type Frame = {
  bar: number;
  boundaryBeat: number;
  id: string;
  trigger: string;
  tempo: number;
  sealedAt: number;
  infer: boolean;
  wire?: DecisionMonitor;
  eventContext?: string;
  evidence?: Map<string, MonitoringBarReport>;
  source?: InspectSessionListeningSourceResult;
};
type Evaluation = {
  abort: AbortController;
  latestId?: string;
  reports: Map<string, MonitoringBarReport[]>;
  events: Map<string, MonitoringBarReport["episodes"]>;
  boundary?: number;
  readingEvent?: boolean;
  pass?: string;
  lastChange: number;
  busy: boolean;
  dispatching?: boolean;
  watching?: boolean;
  revision: number;
  anchor?: { source: InspectSessionListeningSourceResult; at: number };
  pending?: Frame;
};
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function createDecisionEvaluator(
  live: Pick<
    AbletonService,
    | "getLiveIdentity"
    | "inspectSessionListeningSource"
    | "launchSessionClip"
    | "executeTracksOperation"
    | "inspectMidiNotes"
  > &
    Partial<
      Pick<
        LiveEventBridge,
        "subscribeLiveEvent" | "unsubscribeLiveEvent" | "subscribeLiveEvents"
      >
    >,
  view: DecisionView,
  owner: ListeningOwner,
  record: (event: string, values: Record<string, unknown>) => void,
  provider: DecisionProvider = ollamaDecisionProvider,
  liveContext?: (ids: readonly string[]) => string,
  recorder?: DecisionRecorder,
) {
  const fresh = (): Evaluation => ({
    abort: new AbortController(),
    reports: new Map(),
    events: new Map(),
    lastChange: 0,
    busy: false,
    revision: 0,
  });
  let current = fresh();
  const history: Pick<
    Decision,
    "snapshotId" | "bar" | "version" | "choice" | "choiceName" | "outcome"
  >[] = [];
  function watchPlayback(
    run: Evaluation,
    track: NonNullable<DecisionConfiguration["track"]>,
  ) {
    if (
      run.watching !== undefined ||
      !live.subscribeLiveEvent ||
      !live.unsubscribeLiveEvent ||
      !live.subscribeLiveEvents
    )
      return;
    run.watching = false;
    const kinds = [
      "track.playing_clip_changed",
      "track.triggered_clip_changed",
    ] as const;
    const ids = kinds.map(() => `live-event.${randomUUID()}`);
    let invalidated = false;
    const detach = live.subscribeLiveEvents(({ event, payload }) => {
      if (!ids.includes(payload.eventId)) return;
      run.revision++;
      delete run.anchor;
      if (event === "live_event.invalidated") {
        invalidated = true;
        run.watching = false;
        record("watch-invalidated", { reason: payload.reason });
      }
    });
    run.abort.signal.addEventListener(
      "abort",
      () => {
        detach();
        for (const id of ids)
          void live.unsubscribeLiveEvent!(id).catch((error: unknown) =>
            record("unsubscribe-failed", { reason: message(error) }),
          );
      },
      { once: true },
    );
    void Promise.all(
      kinds.map((kind, index) =>
        live.subscribeLiveEvent!({
          ...track,
          kind,
          eventId: ids[index]!,
          liveSetId: owner.liveSetId,
        }),
      ),
    )
      .then(() => {
        run.watching = !invalidated;
      })
      .catch((error: unknown) => {
        record("watch-failed", { reason: message(error) });
      });
  }
  function interrupt(
    reason: string,
    status: DecisionView["status"] = "waiting",
  ) {
    current.abort.abort();
    current = fresh();
    view.skippedBars = 0;
    view.status = status;
    view.reason = reason;
  }
  function skip(report: Pick<Frame, "id" | "bar">, reason: string) {
    record("skipped", {
      snapshotId: report.id,
      bar: report.bar,
      reason,
      skippedBars: ++view.skippedBars,
    });
  }
  function yieldControl(reason: string, details?: Record<string, unknown>) {
    if (view.granted) {
      view.reason = reason;
      record("yielded", { reason, ...details });
    }
    view.queued = null;
  }

  async function verifySilence(scope: DecisionConfiguration, clip: Clip) {
    if (clip.role !== "silence") return;
    if (!scope.track) throw new Error("Select a MIDI target");
    const result = await live.inspectMidiNotes({
      ...scope.track,
      sceneIndex: clip.sceneIndex,
      expectedClipReference: clip.expectedClipReference,
      offset: 0,
      limit: 1,
    });
    if (
      result.clip.reference !== clip.expectedClipReference ||
      result.totalNotes !== 0
    )
      throw new Error("Silence requires an empty looping MIDI clip");
  }

  async function inspect(scope: DecisionConfiguration, clip: Clip) {
    if (!scope.track) throw new Error("Select a MIDI target");
    if (!live.inspectSessionListeningSource)
      throw new Error("Session clip inspection unavailable");
    const source = await live.inspectSessionListeningSource({
      schemaVersion: 1,
      queryId: randomUUID(),
      target: {
        view: "session",
        track: { kind: "regular", ...scope.track },
        sceneIndex: clip.sceneIndex,
        expectedClipReference: clip.expectedClipReference,
        expectedClipName: clip.expectedClipName,
      },
    });
    const s = source.settings;
    if (
      source.sourceKind !== "midi" ||
      !s.looping ||
      s.launchMode !== 0 ||
      s.legato !== false ||
      s.followActionEnabled === true ||
      s.signatureNumerator !== 4 ||
      s.signatureDenominator !== 4 ||
      !(
        s.launchQuantization === 5 ||
        (s.launchQuantization === 0 && s.globalQuantization === 4)
      )
    )
      throw new Error(
        `${clip.role} requires a looping, non-legato MIDI trigger in 4/4 with One Bar quantization and no follow action`,
      );
    return source;
  }

  async function decide(run: Evaluation, report: Frame, release: () => void) {
    let { sealedAt, tempo } = report;
    const { signal } = run.abort;
    const scope = view.configuration;
    if (!scope.track || !scope.clips.length) return;
    const { policy } = scope;
    const row: Decision = {
      bar: report.bar,
      snapshotId: report.id,
      trigger: report.trigger,
      passId: run.pass,
      songBeat: report.wire ? report.boundaryBeat - 4 : report.boundaryBeat,
      sealedAt,
      inspectionAt: performance.now(),
      targetBeat: report.boundaryBeat + 4,
      version: view.version,
      input: "",
      outcome: "checking",
      elapsedMs: 0,
    };
    let reserved = false;
    const stale = () =>
      signal.aborted ||
      current !== run ||
      view.version !== row.version ||
      (run.latestId !== row.snapshotId &&
        !(reserved && run.pending?.boundaryBeat === row.targetBeat - 4));
    const inference = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const waitingForPattern = () =>
      !view.playing &&
      report.wire?.intensity?.waitForPattern &&
      report.evidence?.get(report.wire.listenerId)?.snapshot.state !==
        "tracking";
    async function predict() {
      let start = performance.now();
      let finish: ReturnType<DecisionRecorder["infer"]>;
      try {
        // Report bars actually held at the observation, not a future launch.
        const held = view.playing
          ? Math.max(0, report.boundaryBeat / 4 - run.lastChange)
          : 0;
        const evidence =
          report.evidence ?? new Map<string, MonitoringBarReport>();
        const context: DecisionContext = {
          playing: view.playing,
          held,
          trigger: report.trigger,
          fromMonitor: !!report.wire,
          eventContext: report.eventContext ?? "",
          sources: monitors(scope).map(({ listenerId }) => {
            const latest = evidence.get(listenerId);
            return {
              listenerId,
              age: latest ? (report.boundaryBeat - 4 - latest.songBeat) / 4 : 0,
              episodes: run.events.get(listenerId) ?? latest?.episodes ?? [],
            };
          }),
        };
        const request = buildDecisionRequest(scope, context, evidence);
        row.input = request.state;
        finish = recorder?.infer(
          owner,
          view,
          run,
          Math.round(report.boundaryBeat / 4),
          request,
          context,
          evidence,
        );
        start = performance.now();
        row.inferenceStartMs = Math.round(start - sealedAt);
        const result = await provider.decide(
          request,
          AbortSignal.any([signal, inference.signal]),
        );
        finish?.(result);
        return {
          request,
          result,
          duration: Math.round(performance.now() - start),
        };
      } catch (error) {
        finish?.({
          error:
            signal.aborted || inference.signal.aborted
              ? "cancelled"
              : message(error),
        });
        return {
          error: message(error),
          duration: Math.round(performance.now() - start),
        };
      }
    }
    const anchor =
      report.wire && !view.queued && !run.dispatching ? run.anchor : undefined;
    try {
      const revision = run.revision;
      const watching = run.watching;
      const reading =
        report.source ?? anchor?.source ?? inspect(scope, scope.clips[0]!);
      if (report.wire) watchPlayback(run, scope.track);
      // Coalesce synchronous bar bursts before spending a model call.
      await Promise.resolve();
      const playing = view.playing;
      const prediction =
        !stale() &&
        !view.queued &&
        report.infer &&
        !waitingForPattern() &&
        ((!playing && !run.lastChange) ||
          report.boundaryBeat / 4 + 1 - run.lastChange >= policy.minDwellBars)
          ? predict()
          : undefined;
      const source = await reading;
      const { settings } = source;
      row.inspectedAt = performance.now();
      // Estimate only the scheduling clock. Live owns the actual fire window.
      const after =
        anchor && source.after.globalBeat !== null
          ? {
              ...source.after,
              globalBeat: Math.max(
                report.boundaryBeat,
                source.after.globalBeat +
                  ((row.inspectedAt - anchor.at) * tempo) / 60000,
              ),
            }
          : source.after;
      if (
        !prediction &&
        !signal.aborted &&
        run.pending &&
        after.globalBeat !== null &&
        after.globalBeat >= run.pending.boundaryBeat
      ) {
        skip(report, "superseded");
        report = run.pending;
        ({ sealedAt, tempo } = report);
        delete run.pending;
        row.bar = report.bar;
        row.snapshotId = report.id;
        row.trigger = report.trigger;
        row.songBeat = report.wire
          ? report.boundaryBeat - 4
          : report.boundaryBeat;
        row.sealedAt = sealedAt;
      }
      if (stale()) return;
      if (revision !== run.revision) {
        row.outcome = "playback changed";
        return;
      }
      if (
        !after.transportPlaying ||
        after.globalBeat === null ||
        settings.tempoBpm !== tempo
      ) {
        interrupt("transport changed");
        return;
      }
      // Native records can arrive in bursts. Pick the boundary once, from Live,
      // independently of model completion; never roll a late answer forward.
      const nextBeat = 4 * (Math.floor(after.globalBeat / 4) + 1);
      const msPerBeat = 60000 / tempo;
      // Reserve the window before prediction, not from the completion time.
      const targetBeat = (row.targetBeat =
        (nextBeat - 0.25 - after.globalBeat) * msPerBeat < 1200
          ? nextBeat + 4
          : nextBeat);
      row.observedBeat = after.globalBeat;
      const selected = scope.clips.find(
        (c) =>
          c.expectedClipReference === after.selectedClipReference &&
          c.sceneIndex === after.playingSlotIndex,
      );
      if (
        run.dispatching &&
        (after.firedSlotIndex !== -1 ||
          (selected?.role ?? null) !== view.playing)
      ) {
        row.outcome = "confirmation pending";
        return;
      }
      if (
        view.queued &&
        scope.clips.some(
          (c) =>
            c.role === view.queued && c.sceneIndex === after.firedSlotIndex,
        )
      ) {
        row.outcome = "launch pending";
        return;
      }
      if (
        after.targetRecording !== false ||
        (after.playingSlotIndex === -2 && !after.arrangementEmpty) ||
        after.playingSlotIndex === null ||
        (!selected &&
          after.playingSlotIndex !== -1 &&
          after.playingSlotIndex !== -2) ||
        (selected?.role ?? null) !== (view.queued ?? view.playing) ||
        after.firedSlotIndex !== -1
      ) {
        yieldControl("Playback changed or queue unconfirmed", {
          expected: view.queued ?? view.playing,
          observed: selected?.role ?? null,
          playingSlotIndex: after.playingSlotIndex,
          firedSlotIndex: after.firedSlotIndex,
          targetRecording: after.targetRecording,
          arrangementEmpty: after.arrangementEmpty,
        });
        view.playing = selected?.role ?? null;
        run.events.clear();
        row.outcome = "playback changed";
        return;
      }
      if (view.queued) {
        view.playing = view.queued;
        view.queued = null;
        record("playing", {
          role: view.playing,
          observedBeat: after.globalBeat,
        });
      }
      if (
        watching &&
        !anchor &&
        report.wire &&
        !run.dispatching &&
        revision === run.revision
      )
        run.anchor = { source, at: row.inspectedAt };
      if (!report.infer) {
        row.outcome = "readback";
        return;
      }
      if (
        after.globalBeat < report.boundaryBeat ||
        after.globalBeat >= targetBeat - 0.25
      ) {
        row.outcome = "missed window";
        return;
      }
      const dwell = targetBeat / 4 - run.lastChange;
      if ((view.playing || run.lastChange) && dwell < policy.minDwellBars) {
        row.outcome = "minimum dwell";
        return;
      }
      if (waitingForPattern()) {
        row.outcome = "waiting for pattern";
        return;
      }
      const budget = Math.max(
        1,
        Math.floor(((targetBeat - 0.25 - after.globalBeat) * 60000) / tempo),
      );
      deadline = setTimeout(() => inference.abort(), budget);
      const answer = await (prediction ?? predict());
      row.inferenceMs = answer.duration;
      if (stale()) return;
      if (run.revision !== revision) {
        row.outcome = "playback changed";
        return;
      }
      run.events.clear();
      if (!answer.result) {
        row.outcome = `no decision: ${answer.error}`;
        return;
      }
      const { request, result } = answer;
      row.choice = result.choice;
      row.probabilities = result.probabilities;
      if (!Object.hasOwn(request.criteria, result.choice)) {
        row.outcome = "not offered";
        return;
      }
      const stop = result.choice === "empty";
      // Later edits can reuse this role for a different clip.
      const chosen = scope.clips.find((c) => c.role === result.choice);
      row.choiceName = stop ? "Empty clip" : chosen?.expectedClipName;
      if (result.choice === view.playing || (stop && !selected)) {
        row.outcome = "hold";
        return;
      }
      const clip = stop ? selected : chosen;
      if (!clip) {
        row.outcome = "not offered";
        return;
      }
      if (!view.granted || after.playingSlotIndex === null) {
        row.outcome = "shadow";
        return;
      }
      if (run.dispatching) {
        row.outcome = "confirmation pending";
        return;
      }
      // The bar that opens a deferred launch window can arrive before Live
      // finishes readback. Keep that bar pending, not a veto on every launch.
      reserved = true;
      const waitMs =
        (targetBeat - 4 - after.globalBeat) * msPerBeat -
        (performance.now() - row.inspectedAt);
      if (waitMs > 0) await sleep(Math.ceil(waitMs), undefined, { signal });
      if (stale() || !view.granted) return;
      if (run.revision !== revision) {
        row.outcome = "playback changed";
        return;
      }
      if (performance.now() - row.inspectedAt >= budget) {
        row.outcome = "missed window";
        return;
      }
      row.dispatchAt = performance.now();
      row.dispatchBeat =
        after.globalBeat + (row.dispatchAt - row.inspectedAt) / msPerBeat;
      const jam = {
        targetBeat,
        notBeforeBeat: Math.max(
          report.boundaryBeat,
          source.after.globalBeat ?? 0,
        ),
        requireSilence: clip.role === "silence",
        liveSetId: owner.liveSetId,
        playingSlotIndex: after.playingSlotIndex,
        tempo,
        playing: after.selectedClipReference,
        clipName: clip.expectedClipName,
      };
      delete run.anchor;
      run.dispatching = true;
      // Release the inference lane, but never send a second unconfirmed action.
      if (stop) {
        if (!live.executeTracksOperation)
          throw new Error(
            "Empty clip requires One Bar global quantization and track stop support",
          );
        const confirmation = live.executeTracksOperation({
          action: "stop-clips",
          target: { kind: "regular", ...scope.track },
          quantized: true,
          jam,
        });
        release();
        const stopped = await confirmation;
        row.acceptedAt = performance.now();
        if (signal.aborted) return;
        if (
          stopped.action !== "stop-clips" ||
          !stopped.result.verified ||
          stopped.result.after.reference !== scope.track.expectedReference ||
          stopped.result.after.index !== scope.track.index
        )
          throw new Error("Unconfirmed track stop");
        run.lastChange = targetBeat / 4;
        view.playing = view.queued = null;
        row.outcome = "stopped";
        return;
      }
      const confirmation = live.launchSessionClip({
        ...scope.track,
        sceneIndex: clip.sceneIndex,
        expectedClipReference: clip.expectedClipReference,
        jam,
      });
      release();
      const launched = await confirmation;
      row.acceptedAt = performance.now();
      if (signal.aborted) return;
      run.lastChange = targetBeat / 4;
      if (launched.after.targetIsTriggered) {
        view.queued = clip.role;
        row.outcome = "queued";
      } else if (launched.after.targetIsPlaying) {
        view.playing = clip.role;
        row.outcome = "playing";
      } else throw new Error("Unconfirmed launch");
    } catch (error) {
      row.outcome = message(error);
      if (
        row.dispatchBeat !== undefined &&
        row.outcome === "Jam playback window expired" &&
        !signal.aborted
      ) {
        // Live rejected the command before fire. Only a late clock is recoverable.
        try {
          const { after, settings } = await inspect(scope, scope.clips[0]!);
          if (
            after.transportPlaying &&
            settings.tempoBpm === tempo &&
            after.globalBeat !== null &&
            after.globalBeat >= row.targetBeat - 0.25 &&
            after.firedSlotIndex === -1 &&
            after.selectedClipReference ===
              (scope.clips.find((c) => c.role === view.playing)
                ?.expectedClipReference ?? null)
          ) {
            row.outcome = "missed window";
            return;
          }
        } catch (readError) {
          row.outcome = message(readError);
        }
      }
      if (
        current === run &&
        (!signal.aborted || row.dispatchBeat !== undefined)
      )
        yieldControl(row.outcome);
    } finally {
      if (row.dispatchAt !== undefined) {
        run.dispatching = false;
        run.revision++;
      }
      clearTimeout(deadline);
      inference.abort();
      if (stale() && row.dispatchBeat === undefined) {
        row.outcome = "superseded";
        if (current === run && run.latestId !== row.snapshotId)
          skip(report, "superseded");
      }
      row.elapsedMs = Math.round(performance.now() - sealedAt);
      view.decisions = [...view.decisions, row].sort(
        (a, b) => (a.sealedAt ?? 0) - (b.sealedAt ?? 0),
      );
      if (view.decisions.length > 8) {
        const { snapshotId, bar, version, choice, choiceName, outcome } =
          view.decisions.shift()!;
        history.push({ snapshotId, bar, version, choice, choiceName, outcome });
        if (history.length + view.decisions.length > 40) history.shift();
      }
      const { input, ...details } = row;
      record("decision", {
        ...details,
        estimatedClock: !!anchor,
        inferenceRan: row.inferenceStartMs !== undefined,
        inputCharacters: input.length,
        features: monitors(scope).flatMap((w) => [
          ...(w.stateProjection?.flatMap((row) => row.fields) ?? []),
          ...(w.synthBar ? ["level-grid/v1", "attack-activity-grid/v1"] : []),
          ...w.inputs.map((i) => i.feature),
        ]),
      });
    }
  }

  function onBar(
    report: MonitoringBarReport,
    pass: string,
    plan: MonitoringPassPlan,
  ) {
    const scope = view.configuration;
    const policy = monitors(scope).find(
      (w) => w.listenerId === report.listenerId,
    );
    if (!policy) return;
    if (
      plan.alignment.meter.numerator !== 4 ||
      plan.alignment.meter.denominator !== 4 ||
      !plan.tracks.some(
        (t) =>
          t.listenerId === report.listenerId &&
          t.deviceReference === policy.sourceDeviceReference &&
          t.trackReference === policy.sourceTrackReference,
      )
    ) {
      yieldControl("monitor changed");
      interrupt("monitor changed", "blocked");
      return;
    }
    if (current.pass && current.pass !== pass) interrupt("new capture");
    const run = current;
    const id = report.listenerId;
    const reports = run.reports.get(id) ?? [];
    const prior = reports.at(-1);
    if (prior && prior.songBeat >= report.songBeat) return;
    run.pass = pass;
    if (!report.measured) {
      run.events.delete(id);
      run.reports.delete(id);
      if (
        policy.responseMode === "automatic" &&
        (run.boundary === undefined || run.boundary < report.songBeat + 4)
      ) {
        run.latestId = report.snapshot.id;
        delete run.pending;
        skip({ id: report.snapshot.id, bar: report.bar }, "missing evidence");
      }
      return;
    }
    // Keep longer histories local to the requesting agent, including bars
    // that don't trigger inference. Never modify the shared monitor report.
    if (
      policy.historyBars > 8 &&
      policy.inputs.some((input) => (input.source ?? "history") === "history")
    ) {
      const { recent } = report.memory;
      const latest = recent.at(-1);
      const history = prior?.memory.recent;
      const extended =
        latest && history?.length && recent.at(-2)?.bar === history.at(-1)?.bar
          ? [...history.slice(1 - policy.historyBars), latest]
          : recent;
      report = { ...report, memory: { ...report.memory, recent: extended } };
    }
    run.reports.set(id, [...reports.slice(-1), report]);
    if (policy.responseMode !== "automatic") return;
    const episodes = [
      ...(run.events.get(id) ?? []),
      ...report.episodes.filter((e) => policy.events.some((k) => k === e.kind)),
    ].slice(-8);
    run.events.set(id, episodes);
    const infer = policy.trigger !== "event" || episodes.length > 0;
    if (!infer && !view.granted && !view.queued && !view.playing) return;
    enqueue(run, {
      id: report.snapshot.id,
      trigger: id,
      bar: report.bar,
      boundaryBeat: report.songBeat + 4,
      sealedAt: report.snapshot.sealedAt,
      tempo: plan.alignment.tempoBpm,
      wire: policy,
      infer,
    });
  }

  function eventContext() {
    const ids = view.configuration.wires.flatMap((w) =>
      w.enabled && w.kind === "event" ? [w.eventId] : [],
    );
    return ids.length ? liveContext?.(ids) || "Live events: unknown" : "";
  }

  function onEvent(event: LiveEventOccurrence) {
    const scope = view.configuration;
    if (
      !scope.track ||
      decisionChoiceIssue(scope) ||
      !scope.wires.some(
        (w) =>
          w.kind === "event" &&
          w.enabled &&
          w.responseMode === "automatic" &&
          w.eventId === event.eventId,
      )
    )
      return;
    const run = current;
    const sealedAt = performance.now();
    // Event occurrences have no musical clock. Inspect Live immediately, not
    // after a busy inference, so stopped events never become deferred launches.
    // A continuous control can report faster than Live answers a clock read.
    // Sample the latest wire values when that read completes.
    if (run.readingEvent) return;
    run.readingEvent = true;
    void inspect(scope, scope.clips[0]!)
      .then((source) => {
        const { after, settings } = source;
        run.readingEvent = false;
        if (current !== run) return;
        if (
          !after.transportPlaying ||
          after.globalBeat === null ||
          !settings.tempoBpm
        ) {
          interrupt("Waiting for playback");
          return;
        }
        const boundaryBeat = Math.floor(after.globalBeat / 4) * 4;
        if (run.boundary !== undefined && boundaryBeat < run.boundary)
          interrupt("Transport repositioned");
        enqueue(current, {
          id: event.occurrenceId,
          trigger: event.eventId,
          bar: boundaryBeat / 4 + 1,
          boundaryBeat,
          tempo: settings.tempoBpm,
          source,
          sealedAt,
          infer: true,
        });
      })
      .catch((error: unknown) => {
        if (current !== run) return;
        yieldControl(message(error));
        interrupt(message(error), "blocked");
        record("event-failed", {
          eventId: event.eventId,
          reason: message(error),
        });
      });
  }

  function enqueue(run: Evaluation, frame: Frame) {
    if (!view.configuration.track || decisionChoiceIssue(view.configuration))
      return;
    if (run.boundary !== undefined && frame.boundaryBeat <= run.boundary)
      return;
    if (frame.infer) run.boundary = frame.boundaryBeat;
    if (view.status !== "listening") delete view.reason;
    view.status = "listening";
    if (run.pending) skip(run.pending, "superseded");
    run.latestId = frame.id;
    // Include synchronous reports for this boundary, then freeze the evidence
    // even if the previous prediction or Live readback is still running.
    queueMicrotask(() => {
      frame.eventContext ??= eventContext();
      frame.evidence = new Map();
      for (const [id, reports] of run.reports) {
        const latest = reports
          .filter((r) => r.songBeat + 4 <= frame.boundaryBeat)
          .at(-1);
        if (latest) frame.evidence.set(id, latest);
      }
    });
    run.pending = frame;
    drain(run);
  }

  function drain(run: Evaluation) {
    if (run.busy || !run.pending || run.abort.signal.aborted) return;
    const next = run.pending;
    delete run.pending;
    run.busy = true;
    let released = false;
    function release() {
      if (released) return;
      released = true;
      run.busy = false;
      drain(run);
    }
    void decide(run, next, release).finally(release);
  }
  return {
    onBar,
    onEvent,
    interrupt,
    get history() {
      return history.slice();
    },
    async validate(signal: AbortSignal) {
      const config = view.configuration;
      let playing: string | null = null;
      for (const clip of config.clips) {
        signal.throwIfAborted();
        const { after, settings } = await inspect(config, clip);
        if (
          config.policy.emptyClip &&
          (!live.executeTracksOperation || settings.globalQuantization !== 4)
        )
          throw new Error(
            "Empty clip requires One Bar global quantization and track stop support",
          );
        const currentClip = config.clips.find(
          (c) =>
            c.expectedClipReference === after.selectedClipReference &&
            c.sceneIndex === after.playingSlotIndex,
        );
        if (
          after.firedSlotIndex !== -1 ||
          after.playingSlotIndex === null ||
          (after.playingSlotIndex >= 0 && !currentClip)
        )
          throw new Error(
            "Target has queued playback or is playing an unselected clip",
          );
        playing = currentClip?.role ?? null;
        await verifySilence(config, clip);
        if (
          after.targetRecording !== false ||
          (after.playingSlotIndex === -2 && !after.arrangementEmpty)
        )
          throw new Error(
            "Target is recording or playing Arrangement material",
          );
      }
      if ((await live.getLiveIdentity()).liveSetId !== owner.liveSetId)
        throw new Error("Live Set changed");
      signal.throwIfAborted();
      return playing;
    },
    async warmup(signal: AbortSignal) {
      const config = view.configuration;
      await provider.checkInstalled?.(config.model, signal);
      await provider.decide(
        decisionRequest(config, config.policy, "Warmup only."),
        signal,
      );
    },
  };
}
