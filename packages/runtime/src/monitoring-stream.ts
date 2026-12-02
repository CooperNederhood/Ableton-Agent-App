import {
  LISTENING_FEATURE_LIMITS,
  MAX_CONTINUOUS_METRIC_LISTENING_SECONDS,
  compareListeningFeatures,
  extractListeningFeatures,
  projectMetricFeatureSource,
  segmentListeningObservation,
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
  type MonitoringObserver,
  type MonitoringObserverSnapshot,
  type PatternListen,
} from "@ableton-agent/protocol";
import { summarizeListeningFeatures } from "@ableton-agent/tools";
import type { MetricRecordStagedSink } from "./metric-record-ingestion.js";

/** Monitoring compares bars by their normalized mel spectrum on a 16th grid. */
export const MONITORING_FEATURE = "mel-grid/v1" as const;
const MONITORING_FEATURE_METRIC = "mel-bands";

/**
 * What a monitor measures: the metric families an explicit listen summarizes.
 * Pitch and spectral shape need the analyzer-timeline capability and are not
 * part of the summary, so monitors leave them out.
 */
export const MONITORING_METRICS = [
  "level",
  "spectral-centroid",
  "attacks",
  "mel-bands",
] as const satisfies readonly MetricRecordStreamMetric[];

/** Every feature of one sealed bar, derived once when the bar seals. */
export interface MonitoringBarFeatures {
  readonly segment: ListeningFeatureSegment;
  readonly features: readonly ListeningFeature[];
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
 * Bars in one armed pass: capped by the continuous listening window and by the
 * feature grid, which segments the whole pass into 16th cells up front. One
 * bar is reserved for a playhead that starts between grid lines.
 */
export function monitoringPassBars(tempoBpm: number, barBeats: number): number {
  const byTime = Math.floor(
    (MAX_CONTINUOUS_METRIC_LISTENING_SECONDS * tempoBpm) / 60 / barBeats,
  );
  const byGrid =
    Math.floor(LISTENING_FEATURE_LIMITS.cells / (barBeats * 4)) - 1;
  return Math.max(1, Math.min(byTime, byGrid));
}

export interface MonitoringBarReport {
  readonly listenerId: string;
  readonly bar: number;
  readonly songBeat: number;
  readonly episodes: readonly MonitoringEpisode[];
  readonly snapshot: MonitoringObserverSnapshot;
}

export interface MonitoringStreamSinkOptions {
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
  readonly bars: readonly ListeningFeatureSegment[];
  next: number;
  chunks: MetricRecordChunk[];
  /** How far each requested metric has arrived; a bar seals once all have. */
  readonly frontiers: Map<MetricRecordStreamMetric, number>;
}

/**
 * Seals each complete bar as soon as every requested metric has arrived for
 * it, derives all of the bar's features once, and feeds the bar to that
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
    while (stream.next < stream.bars.length) {
      const segment = stream.bars[stream.next]!;
      if (!all && Math.min(...stream.frontiers.values()) < segment.endSample)
        break;
      stream.next++;
      const bar = Math.floor(segment.startBeat / barBeats + 1e-9) + 1;
      if (!observer) continue;
      const range = {
        startSample: segment.startSample,
        endSample: segment.endSample,
      };
      const relevant = stream.chunks.filter((chunk) =>
        [
          ...chunk.records.map((record) => record.support),
          ...chunk.gaps.map((gap) => gap.support),
        ].some(
          (support) =>
            support.startSample < range.endSample &&
            support.endSample > range.startSample,
        ),
      );
      // Bars are compared by mel bands, so only a mel gap breaks the pattern;
      // a gap in another metric leaves just that feature unavailable.
      const gapped = relevant.some(
        (chunk) =>
          chunk.metric === MONITORING_FEATURE_METRIC &&
          chunk.gaps.some(
            (gap) =>
              gap.support.startSample < range.endSample &&
              gap.support.endSample > range.startSample,
          ),
      );
      const episodes = gapped
        ? observer.interrupt("gap", bar)
        : observer.observeBar({
            bar,
            songBeat: segment.startBeat,
            features: {
              segment,
              features: extractListeningFeatures(
                projectMetricFeatureSource(stream.reference, relevant, range),
                segment,
              ),
            },
          });
      options.onBar({
        listenerId,
        bar,
        songBeat: segment.startBeat,
        episodes,
        snapshot: observer.snapshot(),
      });
    }
    const keepFrom = stream.bars[stream.next]?.startSample;
    stream.chunks =
      keepFrom === undefined
        ? []
        : stream.chunks.filter((chunk) =>
            [
              ...chunk.records.map((record) => record.support.endSample),
              ...chunk.gaps.map((gap) => gap.support.endSample),
            ].some((end) => end > keepFrom),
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
      streams.set(descriptor.ownership.listenerId, {
        reference,
        bars: segmentListeningObservation(
          projectMetricFeatureSource(reference, []),
          options.alignment,
        ).filter((segment) => segment.kind === "bar"),
        next: 0,
        chunks: [],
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
