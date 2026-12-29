// Each Live read happened somewhere between send and receive. Interpolate
// between midpoints, but retain the full outer bracket as the uncertainty.
function crossing(samples, beat) {
  const i = samples.findIndex((s) => s.beat >= beat);
  if (i < 0) return null;
  const right = samples[i];
  const left = right.beat === beat ? right : samples[i - 1];
  if (!left) return null;
  const fraction =
    left === right ? 0 : (beat - left.beat) / (right.beat - left.beat);
  const midpoint = (s) => (s.sent + s.received) / 2;
  return {
    at: midpoint(left) + fraction * (midpoint(right) - midpoint(left)),
    earliest: left.sent,
    latest: right.received,
    gapMs: right.received - left.sent,
  };
}

function elapsed(samples, beat, start) {
  const from = crossing(samples, beat),
    to = crossing(samples, start);
  const nominalMs = (start - beat) * 500;
  const result = {
    beats: start - beat,
    bars: (start - beat) / 4,
    nominalMs,
    from,
    to,
    missedBoundaries: Math.max(0, Math.ceil((start - beat) / 4) - 1),
    goal: "unavailable",
  };
  if (!from || !to) return result;
  const interval = samples.filter(
    (s) => s.received >= from.earliest && s.sent <= to.latest,
  );
  if (
    interval.some((s, i) => {
      const prev = interval[i - 1];
      if (!prev) return false;
      const delta = (s.beat - prev.beat) * 500;
      return (
        delta < 0 ||
        delta > s.received - prev.sent + 100 ||
        delta < s.sent - prev.received - 100
      );
    })
  )
    return { ...result, reason: "discontinuous playhead" };
  const ms = to.at - from.at;
  const bounds = [
    Math.max(0, to.earliest - from.latest),
    to.latest - from.earliest,
  ];
  const coarse = interval.some(
    (s, i) => s.received - (interval[i - 1]?.sent ?? s.sent) > 500,
  );
  return {
    ...result,
    ms,
    bounds,
    goal: coarse
      ? "uncertain"
      : bounds[0] > 2000
        ? "late"
        : bounds[1] <= 2000
          ? "met"
          : "uncertain",
  };
}

function answerAt(decision) {
  return Math.max(
    decision?.inspectedAt,
    decision?.sealedAt + decision?.inferenceStartMs + decision?.inferenceMs,
  );
}

function inspectionWait(decision) {
  const start = decision?.sealedAt + decision?.inferenceStartMs;
  const before = Math.max(decision?.inspectionAt, decision?.sealedAt);
  const overlapStart = Math.min(start, decision?.inspectedAt);
  return (
    Math.max(0, overlapStart - before) +
    Math.max(0, decision?.inspectedAt - start - decision?.inferenceMs)
  );
}

function breakdown(samples, beat, first, decision, playback) {
  const change = crossing(samples, beat),
    seal = crossing(samples, first?.songBeat + 4);
  const {
    sealedAt,
    inspectionAt,
    inspectedAt,
    inferenceStartMs,
    inferenceMs,
    dispatchAt,
    acceptedAt,
    targetBeat,
    observedBeat,
    dispatchBeat,
  } = decision ?? {};
  const inferenceAt = sealedAt + inferenceStartMs;
  const decidedAt = answerAt(decision);
  const firstLegalBeat = 4 * (Math.floor(observedBeat / 4) + 1);
  const targetAt = crossing(samples, targetBeat)?.at;
  const stages = {
    observationMs: seal?.at - change?.at,
    goalBeat: beat + 4,
    afterObservationBeat: first?.songBeat + 8,
    deliveryMs: first?.deliveredAt - seal?.at,
    laterEvidenceMs: Math.max(0, sealedAt - first?.deliveredAt),
    backlogMs: Math.max(0, inspectionAt - sealedAt),
    inspectionMs: inspectedAt - inspectionAt,
    inspectionWaitMs: inspectionWait(decision),
    inferenceAt,
    decidedAt,
    inferenceMs,
    dispatchWaitMs: dispatchAt - decidedAt,
    requestMs: acceptedAt - dispatchAt,
    quantizationMs: playback?.to?.at - acceptedAt,
    confirmationLagMs: playback?.observedAt - playback?.to?.at,
    firstLegalBeat,
    reservedLater: Number.isFinite(firstLegalBeat)
      ? targetBeat > firstLegalBeat
      : undefined,
    firstWindowBudgetMs: (firstLegalBeat - 0.25 - observedBeat) * 500,
    remainingAtDecisionMs: targetAt - decidedAt,
    remainingAtDispatchMs: (targetBeat - dispatchBeat) * 500,
  };
  return Object.fromEntries(
    Object.entries(stages).filter(
      ([, v]) => Number.isFinite(v) || typeof v === "boolean",
    ),
  );
}

function percentiles(values) {
  const ordered = values.filter(Number.isFinite).sort((a, b) => a - b);
  const at = (p) => ordered[Math.ceil(ordered.length * p) - 1] ?? null;
  return { count: ordered.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

export function summarize({
  samples,
  bars,
  decisions,
  readbacks,
  controlled,
  events = [],
}) {
  const rows = [0, 32, 64, 96].map((beat, index) => {
    const end = beat + 32;
    const within = (b) => b >= beat && b < end;
    const evidence = bars.filter((b) => within(b.songBeat) && b.measured);
    const attempts = decisions.filter((d) => within(d.songBeat));
    const launches = decisions.filter((d) =>
      ["queued", "playing"].includes(d.outcome),
    );
    const previous =
      readbacks.filter((r) => r.start < beat).at(-1)?.role ?? null;
    const expected = controlled ? (index % 2 ? "pocket" : "embers") : undefined;
    const switches = readbacks
      .filter((r) => within(r.start))
      .map((r) => ({
        ...r,
        decision: launches.find(
          (d) => d.choice === r.role && d.targetBeat === r.requested,
        ),
      }));
    const priorQueue = switches.filter((r) => r.decision?.songBeat < beat);
    const found = switches.find(
      (r, i) =>
        within(r.decision?.songBeat) &&
        evidence.some(
          (b) =>
            b.songBeat === r.decision.songBeat &&
            b.bar === r.decision.bar &&
            (!b.passId || b.passId === r.decision.passId),
        ) &&
        r.role !== (i ? switches[i - 1].role : previous) &&
        r.start >= r.decision.songBeat + 4,
    );
    const decision =
      found?.decision ??
      attempts.find((d) => d.dispatchAt !== undefined) ??
      attempts[0];
    const first = evidence[0];
    const playback = found
      ? { ...elapsed(samples, beat, found.start), observedAt: found.observedAt }
      : null;
    const missingReadbacks = launches.filter(
      (d) => within(d.targetBeat) && !switches.some((r) => r.decision === d),
    );
    const lateLaunches = launches.filter(
      (d) =>
        within(d.songBeat) &&
        (d.targetBeat >= end ||
          readbacks.some(
            (r) =>
              r.role === d.choice &&
              r.requested === d.targetBeat &&
              r.start > d.targetBeat,
          )),
    );
    const wrongTarget =
      controlled &&
      attempts.some(
        (d) => d.choice && d.choice !== "hold" && d.choice !== expected,
      );
    const holds = attempts
      .filter((d) => d.outcome === "hold")
      .map((d) => d.bar);
    function status() {
      if (!first) return "missing evidence";
      if (wrongTarget) return "wrong controlled target";
      if (found)
        return found.start === found.requested ? "switched" : "off boundary";
      if (missingReadbacks.length) return "missing readback";
      if (lateLaunches.length) return "late launch";
      if (priorQueue.length) return "previously queued";
      return holds.length ? "held; no switch" : "no switch";
    }
    return {
      beat,
      bar: 1 + beat / 4,
      previous,
      expected,
      status: status(),
      first,
      decision,
      role: found?.role,
      start: found?.start,
      playback,
      stages: breakdown(samples, beat, first, decision, playback),
      priorQueue,
      lateLaunches,
      missingReadbacks,
      holds,
      missingEvidence: Array.from({ length: 8 }, (_, i) => beat + 4 * i).filter(
        (b) => !evidence.some((e) => e.songBeat === b),
      ),
      skipped: evidence
        .filter((b) => !attempts.some((d) => d.songBeat === b.songBeat))
        .map((b) => b.bar),
    };
  });
  const [entry, ...changes] = rows;
  const evidence = bars.filter((b) => b.songBeat >= 0 && b.songBeat < 128);
  const delivery = evidence.map((b) => {
    const boundary = crossing(samples, b.endBeat ?? b.songBeat + 4);
    const published = b.publishedAt ?? b.deliveredAt;
    const decision = decisions.find(
      (d) => b.snapshotId && d.snapshotId === b.snapshotId,
    );
    return {
      bar: b.bar,
      snapshotId: b.snapshotId,
      slowestFamily: b.slowestFamily,
      boundary,
      publicationMs: published - boundary?.at,
      stateMs: published - b.sealedAt,
      consumerMs: b.deliveredAt - published,
      inspectionMs: decision?.inspectedAt - decision?.inspectionAt,
      inspectionWaitMs: inspectionWait(decision),
      answerMs: answerAt(decision) - boundary?.at,
      familyMs: Object.fromEntries(
        Object.entries(b.familyAt ?? {}).map(([k, v]) => [k, v - boundary?.at]),
      ),
    };
  });
  return {
    delivery,
    counts: {
      published: evidence.length,
      eligible: evidence.filter((b) => b.measured).length,
      consumed: decisions.filter((d) => d.inferenceStartMs !== undefined)
        .length,
      held: decisions.filter((d) => d.outcome === "hold").length,
      superseded: new Set(
        events
          .filter(
            (e) =>
              e.name === "listening.decision.skipped" &&
              e.attributes.reason === "superseded",
          )
          .map((e) => e.attributes.snapshotId ?? e.attributes.bar),
      ).size,
      missing: rows.flatMap((r) => r.missingEvidence).length,
      bursts: evidence.filter(
        (b, i) => i > 0 && b.deliveredAt - evidence[i - 1].deliveredAt < 100,
      ).length,
    },
    latency: Object.fromEntries(
      [
        "publicationMs",
        "stateMs",
        "consumerMs",
        "inspectionMs",
        "inspectionWaitMs",
        "answerMs",
      ].map((k) => [k, percentiles(delivery.map((d) => d[k]))]),
    ),
    entry,
    changes,
    hits: changes.filter(
      (r) => r.status === "switched" && r.playback.goal === "met",
    ).length,
    total: 3,
  };
}
