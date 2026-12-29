import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { AbletonService } from "@ableton-agent/ableton-contracts";
import type { ListeningOwner } from "@ableton-agent/application";
import type {
  DecisionConfiguration,
  DecisionView,
} from "@ableton-agent/agent-config/schemas";
import type { MonitoringPassPlan } from "./monitoring-controller.js";
import type { MonitoringBarReport } from "./monitoring-stream.js";
import {
  decisionRequest,
  decisionState,
  ollamaDecisionProvider,
  type DecisionProvider,
} from "./decision-model.js";

type Clip = DecisionConfiguration["clips"][number];
type Decision = DecisionView["decisions"][number];
type Evaluation = {
  abort: AbortController;
  latestId?: string;
  events: MonitoringBarReport["episodes"];
  pass?: string;
  lastChange: number;
  busy: boolean;
  pending?: { report: MonitoringBarReport; sealedAt: number };
};
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function createDecisionEvaluator(
  live: Pick<
    AbletonService,
    "getLiveIdentity" | "inspectSessionListeningSource" | "launchSessionClip"
  >,
  view: DecisionView,
  owner: ListeningOwner,
  record: (event: string, values: Record<string, unknown>) => void,
  provider: DecisionProvider = ollamaDecisionProvider,
  liveContext?: (ids: readonly string[]) => string,
) {
  const fresh = (): Evaluation => ({
    abort: new AbortController(),
    events: [],
    lastChange: 0,
    busy: false,
  });
  let current = fresh();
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
  function skip(report: MonitoringBarReport, reason: string) {
    record("skipped", {
      snapshotId: report.snapshot.id,
      bar: report.bar,
      reason,
      skippedBars: ++view.skippedBars,
    });
  }
  function yieldControl(reason: string) {
    if (view.granted) {
      view.granted = false;
      view.version++;
      view.reason = reason;
      record("yielded", { reason });
    }
    view.queued = null;
  }

  async function inspect(scope: DecisionConfiguration, clip: Clip) {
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

  async function decide(
    run: Evaluation,
    { report, sealedAt }: NonNullable<Evaluation["pending"]>,
    tempo: number,
  ) {
    const { signal } = run.abort;
    const scope = view.configuration;
    const { policy } = scope;
    const row: Decision = {
      bar: report.bar,
      snapshotId: report.snapshot.id,
      passId: run.pass,
      songBeat: report.songBeat,
      sealedAt,
      inspectionAt: performance.now(),
      targetBeat: report.songBeat + 8,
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
        !(
          reserved &&
          run.pending?.report.bar === row.bar + 1 &&
          run.pending.report.songBeat + 4 === row.targetBeat - 4
        ));
    const inference = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const waitingForPattern = () =>
      !view.playing &&
      policy.intensity?.waitForPattern &&
      report.snapshot.state !== "tracking";
    async function predict() {
      let start = performance.now();
      try {
        // Report bars actually held at the observation, not a future launch.
        const held = view.playing
          ? Math.max(0, report.songBeat / 4 + 1 - run.lastChange)
          : 0;
        row.input = decisionState(
          policy,
          report,
          view.playing,
          held,
          run.events,
        );
        if (policy.liveEventIds?.length)
          row.input += `\n${liveContext?.(policy.liveEventIds) || "Live events: unknown"}`;
        const request = decisionRequest(scope, policy, row.input);
        start = performance.now();
        row.inferenceStartMs = Math.round(start - sealedAt);
        const result = await provider.decide(
          request,
          AbortSignal.any([signal, inference.signal]),
        );
        return {
          request,
          result,
          duration: Math.round(performance.now() - start),
        };
      } catch (error) {
        return {
          error: message(error),
          duration: Math.round(performance.now() - start),
        };
      }
    }
    try {
      const reading = inspect(scope, scope.clips[0]!);
      // Coalesce synchronous bar bursts before spending a model call.
      await Promise.resolve();
      const playing = view.playing;
      const prediction =
        !stale() &&
        !view.queued &&
        (policy.trigger !== "event" || run.events.length) &&
        !waitingForPattern() &&
        (!playing ||
          report.songBeat / 4 + 2 - run.lastChange >= policy.minDwellBars)
          ? predict()
          : undefined;
      const { after, settings } = await reading;
      row.inspectedAt = performance.now();
      if (
        !prediction &&
        !signal.aborted &&
        run.pending &&
        after.globalBeat !== null &&
        after.globalBeat >= run.pending.report.songBeat + 4
      ) {
        skip(report, "superseded");
        ({ report, sealedAt } = run.pending);
        delete run.pending;
        row.bar = report.bar;
        row.snapshotId = report.snapshot.id;
        row.songBeat = report.songBeat;
        row.sealedAt = sealedAt;
      }
      if (stale()) return;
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
      // Warm Tev1 took ~730 ms plus a bridge read and dispatch in Live.
      const msPerBeat = 60000 / tempo;
      const targetBeat = (row.targetBeat =
        (nextBeat - 0.25 - after.globalBeat) * msPerBeat < 1200
          ? nextBeat + 4
          : nextBeat);
      row.observedBeat = after.globalBeat;
      const selected = scope.clips.find(
        (c) => c.expectedClipReference === after.selectedClipReference,
      );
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
        (after.playingSlotIndex === -2 && !after.arrangementEmpty) ||
        after.playingSlotIndex === null ||
        (!selected &&
          after.playingSlotIndex !== -1 &&
          after.playingSlotIndex !== -2) ||
        (selected?.role ?? null) !== (view.queued ?? view.playing) ||
        after.firedSlotIndex !== -1
      ) {
        yieldControl("Manual takeover or unconfirmed queue");
        view.playing = selected?.role ?? null;
        row.version = view.version;
        if (prediction) {
          run.events = [];
          row.outcome = "manual takeover";
          return;
        }
      }
      if (view.queued) {
        view.playing = view.queued;
        view.queued = null;
        record("playing", {
          role: view.playing,
          observedBeat: after.globalBeat,
        });
      }
      if (policy.trigger === "event" && !run.events.length) {
        row.outcome = "readback";
        return;
      }
      if (
        after.globalBeat < report.songBeat + 4 ||
        after.globalBeat >= targetBeat - 0.25
      ) {
        row.outcome = "missed window";
        return;
      }
      const dwell = view.playing ? targetBeat / 4 - run.lastChange : 0;
      if (view.playing && dwell < policy.minDwellBars) {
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
      run.events = [];
      if (!answer.result) {
        row.outcome = `no decision: ${answer.error}`;
        return;
      }
      const { request, result } = answer;
      row.choice = result.choice;
      row.probabilities = result.probabilities;
      if (result.choice === "hold" || result.choice === view.playing) {
        row.outcome = "hold";
        return;
      }
      const clip = scope.clips.find(
        (c) =>
          c.role === result.choice && Object.hasOwn(request.criteria, c.role),
      );
      if (!clip) {
        row.outcome = "not offered";
        return;
      }
      if (!view.granted || after.playingSlotIndex === null) {
        row.outcome = "shadow";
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
      const { after: now, settings: currentSettings } = await inspect(
        scope,
        clip,
      );
      if (stale() || !view.granted) return;
      if (
        !now.transportPlaying ||
        currentSettings.tempoBpm !== tempo ||
        now.targetRecording !== false ||
        now.playingSlotIndex !== after.playingSlotIndex ||
        now.firedSlotIndex !== -1 ||
        now.selectedClipReference !== after.selectedClipReference
      )
        throw new Error("Playback changed before launch");
      if (
        now.globalBeat === null ||
        now.globalBeat < after.globalBeat ||
        now.globalBeat < targetBeat - 4 ||
        now.globalBeat >= targetBeat - 0.25
      ) {
        row.outcome = "missed window";
        return;
      }
      row.dispatchBeat = now.globalBeat;
      row.dispatchAt = performance.now();
      const launched = await live.launchSessionClip({
        ...scope.track,
        sceneIndex: clip.sceneIndex,
        expectedClipReference: clip.expectedClipReference,
        jam: {
          targetBeat,
          liveSetId: owner.liveSetId,
          playingSlotIndex: after.playingSlotIndex,
          tempo,
          playing: after.selectedClipReference,
          clipName: clip.expectedClipName,
        },
      });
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
      clearTimeout(deadline);
      inference.abort();
      if (stale() && row.dispatchBeat === undefined) {
        row.outcome = "superseded";
        if (current === run && run.latestId !== row.snapshotId)
          skip(report, "superseded");
      }
      row.elapsedMs = Math.round(performance.now() - sealedAt);
      view.decisions = [...view.decisions.slice(-7), row];
      const { input, ...details } = row;
      record("decision", {
        ...details,
        inferenceRan: row.inferenceStartMs !== undefined,
        inputCharacters: input.length,
        features: policy.inputs.map((i) => i.feature),
      });
    }
  }

  function onBar(
    report: MonitoringBarReport,
    pass: string,
    plan: MonitoringPassPlan,
  ) {
    const scope = view.configuration;
    if (report.listenerId !== scope.listenerId) return;
    if (
      plan.alignment.meter.numerator !== 4 ||
      plan.alignment.meter.denominator !== 4 ||
      !plan.tracks.some(
        (t) =>
          t.listenerId === report.listenerId &&
          t.deviceReference === scope.sourceDeviceReference &&
          t.trackReference === scope.sourceTrackReference,
      )
    ) {
      yieldControl("monitor changed");
      interrupt("monitor changed", "blocked");
      return;
    }
    if (current.pass && current.pass !== pass) interrupt("new capture");
    const run = current;
    if (run.latestId === report.snapshot.id) return;
    run.latestId = report.snapshot.id;
    run.pass = pass;
    if (view.status !== "listening") delete view.reason;
    view.status = "listening";
    if (run.pending) skip(run.pending.report, "superseded");
    if (!report.measured) {
      run.events = [];
      delete run.pending;
      skip(report, "missing evidence");
      return;
    }
    const policy = scope.policy;
    run.events = [
      ...run.events,
      ...report.episodes.filter((e) => policy.events.some((k) => k === e.kind)),
    ].slice(-8);
    if (
      !view.granted &&
      !view.queued &&
      !view.playing &&
      policy.trigger === "event" &&
      !run.events.length
    )
      return;
    run.pending = { report, sealedAt: report.snapshot.sealedAt };
    if (run.busy) return;
    run.busy = true;
    void (async () => {
      try {
        while (run.pending && !run.abort.signal.aborted) {
          const next = run.pending;
          delete run.pending;
          await decide(run, next, plan.alignment.tempoBpm);
        }
      } finally {
        run.busy = false;
      }
    })();
  }
  return {
    onBar,
    interrupt,
    async validate(signal: AbortSignal) {
      const config = view.configuration;
      for (const clip of config.clips) {
        signal.throwIfAborted();
        const { after } = await inspect(config, clip);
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
    },
    async warmup(signal: AbortSignal) {
      const config = view.configuration;
      await provider.checkInstalled?.(config.model, signal);
      await provider.decide(
        decisionRequest(config, config.policy, "Warmup only. Hold."),
        signal,
      );
    },
  };
}
