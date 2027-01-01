import {
  LISTENING_FEATURE_LIMITS,
  MAX_CONTINUOUS_METRIC_LISTENING_SECONDS,
  compareListeningFeatures,
  extractListeningFeatures,
  projectMetricFeatureSource,
  iterateListeningSegments,
  listeningRow,
  listeningWindows,
  type ListeningFeature,
  type ListeningFeatureSegment,
  type ListeningMusicalAlignment,
  type MetricRecordChunk,
  type MetricRecordStreamContextReference,
  type MetricRecordStreamDescriptor,
  type MetricRecordStreamManifest,
  type MetricRecordStreamMetric,
  type MonitoringBar,
  type MonitoringEpisode,
  type MonitoringMemory,
  type MonitoringObserver,
  type MonitoringObserverSnapshot,
  type PatternListen,
} from "@ableton-agent/protocol";
import { summarizeListeningFeatures } from "@ableton-agent/tools";
import type { MetricRecordStagedSink } from "./metric-record-ingestion.js";

/** Monitoring compares bars by their normalized mel spectrum on a 16th grid. */
export const MONITORING_FEATURE = "mel-grid/v1" as const;
const MONITORING_FEATURE_METRIC = "mel-bands";

/** Every feature of one sealed bar, derived once when the bar seals. */
export interface MonitoringBarFeatures {
  readonly segment: ListeningFeatureSegment;
  readonly features: readonly ListeningFeature[];
}

/** At most 16 time bins per phase. Keep real zeros distinct from missing cells. */
export function monitoringPatternBar({
  features: { features },
}: MonitoringBar<MonitoringBarFeatures>) {
  const cells = features.find((f) => f.grid)?.grid?.cells.length ?? 0;
  const bins = Math.min(16, cells);
  const sample = (
    type: ListeningFeature["type"],
    width: number,
    normalize: (value: number) => number,
    first = false,
  ) => {
    const values = features.find((f) => f.type === type)?.values;
    return Array.from({ length: bins }, (_, i) => {
      const start = Math.floor((i * cells) / bins) * width;
      const end = Math.floor(((i + 1) * cells) / bins) * width;
      const measured = values?.slice(start, end).filter((v) => v !== null);
      if (!measured?.length) return null;
      const value = normalize(first ? measured[0]! : Math.max(...measured));
      return Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
    });
  };
  return {
    rhythm: sample("attack-activity-grid/v1", 1, (count) => Number(count > 0)),
    // Never average different notes across channels.
    pitch: sample(
      "pitch-grid/v1",
      2,
      (midi) => (((Math.round(midi) % 12) + 12) % 12) / 11,
      true,
    ),
    energy: sample(
      "level-grid/v1",
      2,
      (rms) => 1 + (20 * Math.log10(rms)) / 60,
    ),
  };
}

/**
 * Distance at or below which two bars count as the same pattern bar. In real
 * Live, steady repeats measured 0.003–0.07, the bar before a change 0.15 (it
 * picks up the next bar's onset) and the first changed bar about 1.0.
 */
export const MONITORING_MATCH_THRESHOLD = 0.25;

/**
 * Euclidean distance between the bars' unit-normalized mel grids: 0 is
 * identical, sqrt(2) is spectrally disjoint. Two silent bars match; silence
 * never matches sound.
 */
export function monitoringFeatureDistance(
  left: ListeningFeature,
  right: ListeningFeature,
): number {
  const silent = (feature: ListeningFeature) => feature.reason === "zero-norm";
  if (silent(left) || silent(right))
    return silent(left) && silent(right) ? 0 : Number.POSITIVE_INFINITY;
  const comparison = compareListeningFeatures(left, right);
  if (comparison.status !== "comparable") return Number.POSITIVE_INFINITY;
  // mel-grid/v1 reports an RMS over every grid value; undo the averaging so
  // the threshold does not depend on how many cells a bar has.
  return (
    comparison.distance * Math.sqrt(comparison.coverage?.comparedValues ?? 1)
  );
}

/** Bars compare by their mel grids; a bar without one never matches. */
export function monitoringBarDistance(
  left: MonitoringBarFeatures,
  right: MonitoringBarFeatures,
): number {
  const mel = (bar: MonitoringBarFeatures) =>
    bar.features.find((feature) => feature.type === MONITORING_FEATURE);
  const a = mel(left);
  const b = mel(right);
  return a && b ? monitoringFeatureDistance(a, b) : Number.POSITIVE_INFINITY;
}

/** The same musical summary an explicit listen returns, for one pattern. */
export type MonitoringPatternListen = PatternListen;

/**
 * Summarizes a pattern held in state memory, one bar per phase. Each phase may
 * come from a different repeat (matching bars refresh their phase), so the
 * bars are laid end to end from the first one to read as one cycle.
 */
export function summarizeMonitoringPattern(
  bars: readonly MonitoringBar<MonitoringBarFeatures>[],
  budget: number,
): MonitoringPatternListen | undefined {
  const first = bars[0];
  if (first === undefined) return undefined;
  const startBeat = first.features.segment.startBeat;
  let cursor = startBeat;
  const views = bars.flatMap(({ features: { segment, features } }) => {
    const shift = cursor - segment.startBeat;
    cursor += segment.endBeat - segment.startBeat;
    const placed = {
      ...segment,
      startBeat: segment.startBeat + shift,
      endBeat: segment.endBeat + shift,
    };
    return features.map((feature) => ({
      record: { feature },
      segment: placed,
    }));
  });
  return summarizeListeningFeatures(
    { startBeat, endBeat: cursor, periodBars: bars.length },
    { startBeat, endBeat: cursor },
    views,
    budget,
  );
}

/**
 * Reserve a segment for a playhead that starts between grid lines.
 */
export function monitoringPassBars(
  tempoBpm: number,
  barBeats: number,
  requestedBars?: number,
): number {
  const byTime = Math.floor(
    (MAX_CONTINUOUS_METRIC_LISTENING_SECONDS * tempoBpm) / 60 / barBeats,
  );
  // The sink releases each sealed bar, so a full pass need not fit one grid.
  return Math.max(
    1,
    Math.min(
      byTime,
      LISTENING_FEATURE_LIMITS.segments - 1,
      requestedBars === undefined ? byTime : requestedBars + 1,
    ),
  );
}

type Row = ReturnType<typeof listeningRow>;
const rows = new WeakMap<readonly ListeningFeature[], Row>();
function row(features: readonly ListeningFeature[]) {
  const cached = rows.get(features);
  if (cached) return cached;
  const result = listeningRow(features);
  rows.set(features, result);
  return result;
}

function freezeEvidence<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeEvidence(child);
    Object.freeze(value);
  }
  return value;
}

interface SnapshotInput extends MonitoringBarFeatures {
  passId: string;
  listenerId: string;
  sequence: number;
  bar?: number;
  trackReference: string;
  deviceReference: string;
  sessionId?: string;
  liveSetId?: string;
  sealedAt?: number;
  familyAt?: Record<string, number>;
  gaps?: readonly string[];
  prior?: readonly MonitoringBar<MonitoringBarFeatures>[];
  reference?: MonitoringMemory<MonitoringBarFeatures>["reference"];
  barsSinceChange?: number | null;
  previousPattern?: readonly number[];
}

export function createMonitoringSnapshot(
  state: MonitoringObserverSnapshot,
  input: SnapshotInput,
) {
  const {
    segment,
    features,
    reference,
    prior = [],
    familyAt = {},
    sealedAt = performance.now(),
  } = input;
  const current = row(features);
  const history = prior
    .slice(-7)
    .map((b) => ({ bar: b.bar, current: row(b.features.features) }));
  const expected = reference
    ? row(reference.expected.features.features)
    : undefined;
  const windows = listeningWindows(
    current,
    prior.map((b) => row(b.features.features)),
    expected,
  );
  const quality = Object.fromEntries(
    features.map((f) => [
      f.type,
      {
        units: f.units,
        status: f.status,
        reason: f.reason,
        channelReasons: f.channelReasons,
        coveredSamples: f.coveredSamples,
        expectedSamples: f.expectedSamples,
        validValues: f.values?.filter((v) => v !== null).length ?? 0,
      },
    ]),
  );
  const projection = freezeEvidence({
    current,
    history: [...history, { bar: input.bar ?? state.lastBar, current }],
    quality,
    ...windows,
    pattern: {
      ...state,
      phase: reference?.phase ?? null,
      expectedBar: reference?.expected.bar ?? null,
      referenceVersion: reference?.patternVersion ?? null,
      distance: reference?.distance ?? null,
      previousPattern: input.previousPattern ?? [],
      barsSinceChange: input.barsSinceChange ?? null,
    },
  });
  const slowest = Object.entries(familyAt).sort((a, b) => b[1] - a[1])[0];
  return freezeEvidence({
    ...state,
    id: `${input.passId}:${input.listenerId}:${input.sequence}`,
    passId: input.passId,
    sequence: input.sequence,
    listenerId: input.listenerId,
    sessionId: input.sessionId,
    liveSetId: input.liveSetId,
    trackReference: input.trackReference,
    deviceReference: input.deviceReference,
    resolution: "bar" as const,
    startBeat: segment.startBeat,
    endBeat: segment.endBeat,
    startSample: segment.startSample,
    endSample: segment.endSample,
    sampleRate: segment.sampleRate,
    tempoBpm: segment.alignment?.tempoBpm,
    meter: segment.alignment ? { ...segment.alignment.meter } : null,
    familyAt,
    slowestFamily: slowest?.[0] ?? null,
    lastChunkAt: slowest?.[1] ?? null,
    sealedAt,
    gaps: input.gaps ?? [],
    projection,
    publishedAt: performance.now(),
    publishedAtMs: Date.now(),
  });
}

export type MonitoringSnapshot = ReturnType<typeof createMonitoringSnapshot>;

export interface MonitoringBarReport {
  readonly memory: MonitoringMemory<MonitoringBarFeatures>;
  readonly measured?: MonitoringBarFeatures;
  readonly listenerId: string;
  readonly bar: number;
  readonly songBeat: number;
  readonly episodes: readonly MonitoringEpisode[];
  readonly snapshot: MonitoringSnapshot;
}

export interface MonitoringStreamSinkOptions {
  readonly source: (listenerId: string) => {
    trackReference: string;
    deviceReference: string;
    sessionId: string;
    liveSetId?: string;
  };
  readonly alignment: ListeningMusicalAlignment;
  readonly observer: (
    listenerId: string,
  ) => MonitoringObserver<MonitoringBarFeatures> | undefined;
  readonly onBar: (report: MonitoringBarReport) => void;
  /** Where Live actually started playback, which may differ from the plan. */
  readonly onBegin?: (startBeat: number) => void;
}

interface ListenerStream {
  readonly reference: MetricRecordStreamContextReference;
  readonly bars: Generator<ListeningFeatureSegment>;
  next: IteratorResult<ListeningFeatureSegment, void>;
  chunks: MetricRecordChunk[];
  /** Sample coverage, including explicit gaps. */
  readonly frontiers: Map<MetricRecordStreamMetric, number>;
  waiting?: { metric: MetricRecordStreamMetric; since: number };
  readonly arrivals: Map<
    MetricRecordStreamMetric,
    { end: number; at: number }[]
  >;
  sequence: number;
}

/**
 * Seals each complete bar once its measurements arrive, marking a stalled
 * family unavailable rather than blocking healthy ones. Feeds the bar to that
 * listener's observer. Retains only the chunks still needed by unsealed bars;
 * the observer decides which sealed bars it keeps.
 */
export function createMonitoringStreamSink(
  options: MonitoringStreamSinkOptions,
): MetricRecordStagedSink {
  const streams = new Map<string, ListenerStream>();
  const meter = options.alignment.meter;
  const barBeats = (meter.numerator * 4) / meter.denominator;

  const seal = (listenerId: string, stream: ListenerStream, all: boolean) => {
    const observer = options.observer(listenerId);
    while (!stream.next.done) {
      const segment = stream.next.value;
      if (segment.kind !== "bar") {
        stream.next = stream.bars.next();
        continue;
      }
      const behind = [...stream.frontiers].filter(
        ([, end]) => end < segment.endSample,
      );
      let missing: MetricRecordStreamMetric | undefined;
      if (!all && behind.length) {
        // A burst of out-of-order chunks is not a stall. Give the last
        // family half a bar after the others arrive, then resume on fresh data.
        if (behind.length !== 1 || stream.frontiers.size < 2) break;
        missing = behind[0]![0];
        const now = performance.now();
        if (stream.waiting?.metric !== missing)
          stream.waiting = { metric: missing, since: now };
        const barMs =
          (1000 * (segment.endSample - segment.startSample)) /
          segment.sampleRate;
        if (now - stream.waiting.since < barMs / 2) break;
      } else delete stream.waiting;
      stream.next = stream.bars.next();
      const bar = Math.floor(segment.startBeat / barBeats + 1e-9) + 1;
      if (!observer) continue;
      const sealedAt = performance.now();
      const familyAt: Record<string, number> = {};
      for (const [metric, arrivals] of stream.arrivals) {
        while (arrivals.length && arrivals[0]!.end < segment.endSample)
          arrivals.shift();
        if (arrivals.length) familyAt[metric] = arrivals[0]!.at;
      }
      const range = {
        startSample: segment.startSample,
        endSample: segment.endSample,
      };
      const relevant = stream.chunks.filter(
        (chunk) =>
          chunk.metric !== missing &&
          [
            ...chunk.records.map((record) => record.support),
            ...chunk.gaps.map((gap) => gap.support),
          ].some(
            (support) =>
              support.startSample < range.endSample &&
              // An attack at the previous window's endpoint belongs to this bar.
              support.endSample >= range.startSample,
          ),
      );
      // Bars are compared by mel bands, so only a mel gap breaks the pattern;
      // a gap in another metric leaves just that feature unavailable.
      const gaps = [
        ...new Set(
          relevant.flatMap((chunk) =>
            chunk.gaps
              .filter(
                (gap) =>
                  gap.support.startSample < range.endSample &&
                  gap.support.endSample > range.startSample,
              )
              .map((gap) => `${chunk.metric}:${gap.reason}`),
          ),
        ),
      ];
      if (missing) gaps.push(`${missing}:unavailable`);
      const features = extractListeningFeatures(
        projectMetricFeatureSource(stream.reference, relevant, range),
        segment,
      );
      const mel = features.find((f) => f.type === MONITORING_FEATURE);
      const gapped =
        gaps.some((g) => g.startsWith(`${MONITORING_FEATURE_METRIC}:`)) ||
        (!mel?.values && mel?.reason !== "zero-norm");
      const prior = gapped ? [] : observer.memory.recent;
      const measured = gapped ? undefined : { segment, features };
      const episodes = measured
        ? observer.observeBar({
            bar,
            songBeat: segment.startBeat,
            features: measured,
          })
        : observer.interrupt("gap", bar);
      const memory = observer.memory;
      const snapshot = createMonitoringSnapshot(observer.snapshot(), {
        ...options.source(listenerId),
        bar,
        listenerId,
        passId: stream.reference.captureId,
        sequence: ++stream.sequence,
        segment,
        features,
        sealedAt,
        familyAt,
        gaps,
        prior,
        reference: memory.reference,
        barsSinceChange: observer.barsSinceChange,
        previousPattern: observer.previousPattern.map((b) => b.bar),
      });
      options.onBar(
        freezeEvidence({
          memory,
          ...(measured ? { measured } : {}),
          listenerId,
          bar,
          songBeat: segment.startBeat,
          episodes,
          snapshot,
        }),
      );
    }
    const keepFrom = stream.next.value?.startSample;
    stream.chunks =
      keepFrom === undefined
        ? []
        : stream.chunks.filter((chunk) =>
            [
              ...chunk.records.map((record) => record.support.endSample),
              ...chunk.gaps.map((gap) => gap.support.endSample),
            ].some((end) => end >= keepFrom),
          );
  };

  return {
    async begin(descriptor: MetricRecordStreamDescriptor) {
      const { rows: _rows, ...geometry } = descriptor.geometry;
      void _rows;
      const reference: MetricRecordStreamContextReference = {
        schema: "metric-record-stream-context/v1",
        captureId: descriptor.ownership.passId,
        descriptorDigest: "",
        descriptor: { ...descriptor, geometry },
      };
      const bars = iterateListeningSegments(
        projectMetricFeatureSource(reference, []),
        options.alignment,
      );
      streams.set(descriptor.ownership.listenerId, {
        reference,
        bars,
        next: bars.next(),
        chunks: [],
        arrivals: new Map(),
        sequence: 0,
        // A metric Live cannot measure never arrives; bars must not wait on it.
        frontiers: new Map(
          descriptor.algorithms
            .filter(({ availability }) => availability === "available")
            .map(({ metric }) => [metric, Number.NEGATIVE_INFINITY]),
        ),
      });
      options.onBegin?.(geometry.startBeat);
    },
    async append(chunk: MetricRecordChunk) {
      const listenerId = chunk.ownership.listenerId;
      const stream = streams.get(listenerId);
      if (!stream) return;
      if (stream.reference.descriptorDigest === "")
        Object.assign(stream.reference, {
          descriptorDigest: chunk.descriptorDigest,
        });
      stream.chunks.push(chunk);
      // Each metric's records arrive in sample order: a record starting at s
      // means every record of that metric covering samples before s arrived.
      let frontier =
        stream.frontiers.get(chunk.metric) ?? Number.NEGATIVE_INFINITY;
      for (const record of chunk.records)
        frontier = Math.max(frontier, record.support.startSample);
      for (const gap of chunk.gaps)
        frontier = Math.max(frontier, gap.support.endSample);
      stream.frontiers.set(chunk.metric, frontier);
      const arrivals = stream.arrivals.get(chunk.metric) ?? [];
      arrivals.push({ end: frontier, at: performance.now() });
      stream.arrivals.set(chunk.metric, arrivals);
      seal(listenerId, stream, false);
    },
    async finalize(manifest: MetricRecordStreamManifest) {
      const listenerId = manifest.ownership.listenerId;
      const stream = streams.get(listenerId);
      if (!stream) return;
      seal(listenerId, stream, true);
      streams.delete(listenerId);
    },
    async abort() {
      streams.clear();
    },
  };
}
