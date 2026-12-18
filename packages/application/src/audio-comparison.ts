import { createHash } from "node:crypto";
import type { ListeningFeatureType } from "@ableton-agent/protocol";
import type { AnalysisOperationResult } from "@ableton-agent/tools";
import type { AudioMetricsSnapshot } from "./recreation-grader.js";

type Result = Extract<AnalysisOperationResult, { action: "compare" }>;
export type FeatureSummary = NonNullable<Result["summary"]>[number];
export type Alignment = NonNullable<Result["alignment"]>;
export const audioDimensions = {
  level: "level-grid/v1",
  melBands: "mel-grid/v1",
  centroid: "centroid-grid/v1",
  flatness: "flatness-grid/v1",
  spread: "spread-grid/v1",
  rolloff: "rolloff-grid/v1",
  attacks: "attack-activity-grid/v1",
} as const;

export interface Passage {
  start: number;
  beats: number;
  tempo?: number | undefined;
  bar?: string | undefined;
}

export function alignPassages(
  left: Passage,
  right: Passage,
  strict = false,
): Alignment {
  const shorter = Math.min(left.beats, right.beats);
  const longer = Math.max(left.beats, right.beats);
  const ratio = longer / shorter;
  const equal = Math.abs(left.beats - right.beats) < 1e-9;
  const reason =
    strict && (!left.tempo || !right.tempo)
      ? "missing-tempo"
      : strict && left.tempo !== right.tempo
        ? "tempo-mismatch"
        : equal
          ? undefined
          : strict
            ? "unequal-requested-extents"
            : !left.bar || left.bar !== right.bar
              ? "incompatible-bar-alignment"
              : Math.abs(ratio - Math.round(ratio)) > 1e-9
                ? "non-integral-repeat"
                : undefined;
  return {
    leftBeats: left.beats,
    rightBeats: right.beats,
    leftSeconds: left.tempo ? (left.beats * 60) / left.tempo : null,
    rightSeconds: right.tempo ? (right.beats * 60) / right.tempo : null,
    mode: reason ? "incompatible" : equal ? "equal" : "repeat",
    ...(reason ? { reason } : {}),
    factor: reason || equal ? 1 : Math.round(ratio),
    repeatedSide:
      reason || equal ? null : left.beats < right.beats ? "left" : "right",
  };
}

export interface AudioWindow extends Passage {
  data: AudioMetricsSnapshot;
  channel?: "left" | "right" | undefined;
}
type Value = number | readonly number[] | null;
type Sample = { start: number; end: number; values: readonly Value[] };
const db = (v: number) => 20 * Math.log10(Math.max(v, 1e-6));
const round = (x: number) => Math.round(x * 1e6) / 1e6;
// Pilot scales from unchanged and restored Operator captures (docs/testing.md).
const scales = {
  [audioDimensions.level]: 14,
  [audioDimensions.melBands]: 0.005,
  [audioDimensions.centroid]: 0.33,
  [audioDimensions.flatness]: 3.2,
  [audioDimensions.spread]: 0.3,
  [audioDimensions.rolloff]: 0.12,
  [audioDimensions.attacks]: 0.12,
};
function similarity(type: ListeningFeatureType, distance: number) {
  if (!(type in scales)) throw new Error(`No similarity scale for ${type}`);
  return Number(
    (1 / (1 + (distance / scales[type as keyof typeof scales]) ** 2)).toFixed(
      4,
    ),
  );
}

const minimumMeasuredCoverage = 0.98;

function samples(
  window: AudioWindow,
  type: ListeningFeatureType,
  count: number,
) {
  const { data, channel, start, beats, tempo } = window;
  const frames: Sample[] = [];
  if (!tempo) return frames;
  const scale = tempo / 60 / data.sampleRate;
  // Stored frames are chronological. Skip unrelated frames in sliding searches.
  function range<
    T extends { support?: { startSample: number; endSample: number } },
  >(records: readonly T[] = []) {
    if (!start && beats === data.durationBeats) return records;
    let lo = 0,
      hi = records.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const support = records[mid]!.support;
      if (support && (support.endSample - data.startSample) * scale <= start)
        lo = mid + 1;
      else hi = mid;
    }
    let end = lo;
    while (end < records.length) {
      const support = records[end]!.support;
      if (
        support &&
        (support.startSample - data.startSample) * scale >= start + beats
      )
        break;
      end++;
    }
    return records.slice(lo, end);
  }
  function add(
    support: { startSample: number; endSample: number } | undefined,
    values: readonly Value[],
  ) {
    if (!support) return;
    const from = Math.max(
      0,
      (support.startSample - data.startSample) * scale - start,
    );
    const to = Math.min(
      beats,
      (support.endSample - data.startSample) * scale - start,
    );
    if (to <= from) return;
    frames.push({
      start: from,
      end: to,
      values:
        channel && values.length > 1
          ? [values[channel === "left" ? 0 : 1]!]
          : values,
    });
  }
  switch (type) {
    case audioDimensions.level:
      for (const f of range(data.level)) add(f.support, f.rms.map(db));
      break;
    case audioDimensions.centroid:
      for (const f of range(data.spectralCentroid))
        add(f.support, [f.centroidHz]);
      break;
    case audioDimensions.melBands:
      for (const f of range(data.melBands)) add(f.support, f.magnitudes);
      break;
    default:
      for (const f of range(data.spectralShape))
        add(
          f.support,
          f.channels.map((c) =>
            c.state !== "valid" || !("flatnessDb" in c)
              ? null
              : type === audioDimensions.flatness
                ? c.flatnessDb
                : type === audioDimensions.rolloff
                  ? c.rolloffHz
                  : c.spreadHz,
          ),
        );
  }
  const base = frames.length;
  for (let n = 1; n < count; n++)
    for (let i = 0; i < base; i++) {
      const f = frames[i]!;
      frames.push({
        start: f.start + n * beats,
        end: f.end + n * beats,
        values: f.values,
      });
    }
  return frames;
}

function spectralDistance(a: readonly number[], b: readonly number[]) {
  if (a.length !== b.length || !a.length) return null;
  let ab = 0,
    aa = 0,
    bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Math.log1p(a[i]! * 1000),
      y = Math.log1p(b[i]! * 1000);
    ab += x * y;
    aa += x * x;
    bb += y * y;
  }
  if (!aa && !bb) return null;
  return !aa || !bb ? 1 : Math.max(0, 1 - ab / Math.sqrt(aa * bb));
}

function attacks(
  left: AudioWindow,
  right: AudioWindow,
  alignment: Alignment,
): FeatureSummary | undefined {
  if (
    !left.data.attacks?.available ||
    !right.data.attacks?.available ||
    !left.data.attacks.records.length ||
    !right.data.attacks.records.length
  )
    return;
  const events = (w: AudioWindow, n: number) => {
    const times = w.data
      .attacks!.records.flatMap((r) =>
        (w.channel && r.channels
          ? r.channels[w.channel === "left" ? 0 : 1]!.events
          : r.events
        ).map((e) => ({
          beat:
            (((e.sample - w.data.startSample) / w.data.sampleRate) * w.tempo!) /
              60 -
            w.start,
          strength: e.strength,
        })),
      )
      .filter(
        (e) =>
          e.beat >= 0 &&
          (e.beat < w.beats ||
            (e.beat === w.beats && w.start + w.beats === w.data.durationBeats)),
      );
    return Array.from({ length: n }, (_, i) =>
      times.map((e) => ({ ...e, beat: e.beat + i * w.beats })),
    )
      .flat()
      .sort((a, b) => a.beat - b.beat);
  };
  for (const w of [left, right]) {
    let end = w.start;
    const scale = w.tempo! / 60 / w.data.sampleRate;
    for (const record of w.data.attacks!.records) {
      if (!record.support || (w.channel && !record.channels)) return;
      if (
        (record.support.startSample - w.data.startSample) * scale >
        end + 1e-9
      )
        return;
      end = Math.max(
        end,
        (record.support.endSample - w.data.startSample) * scale,
      );
      if (end >= w.start + w.beats - 1e-9) break;
    }
    if (end < w.start + w.beats - 1e-9) return;
  }
  const a = events(
    left,
    alignment.repeatedSide === "left" ? alignment.factor : 1,
  );
  const b = events(
    right,
    alignment.repeatedSide === "right" ? alignment.factor : 1,
  );
  // The detector timestamps the end of a 100 ms window.
  const tolerance = Math.max(left.tempo!, right.tempo!) / 600;
  let matched = 0,
    offset = 0,
    cost = 0;
  let i = 0,
    j = 0;
  while (i < a.length && j < b.length) {
    const event = a[i]!,
      other = b[j]!;
    const min = Math.abs(other.beat - event.beat);
    if (min > tolerance + 1e-9) {
      if (event.beat < other.beat) i++;
      else j++;
      continue;
    }
    i++;
    j++;
    matched++;
    offset += other.beat - event.beat;
    const strength =
      event.strength === undefined || other.strength === undefined
        ? 0
        : Math.abs(event.strength - other.strength);
    cost += 1 - Math.exp(-min / tolerance - strength / 24);
  }
  const unmatched = a.length + b.length - 2 * matched;
  const distance = (cost + unmatched) / Math.max(1, matched + unmatched);
  return {
    type: audioDimensions.attacks,
    units: "event-error",
    coverage: 1,
    distance: round(distance),
    similarity: similarity(audioDimensions.attacks, distance),
    matchedEvents: matched,
    unmatchedEvents: unmatched,
    ...(matched
      ? {
          offsetBeats: round(offset / matched),
          ...(left.tempo === right.tempo
            ? { offsetMs: round(((offset / matched) * 60000) / left.tempo!) }
            : {}),
        }
      : {}),
  };
}

/** Intersect native supports on the beat axis before pooling errors, never cell means. */
export function compareAudioFeature(
  type: ListeningFeatureType,
  left: AudioWindow,
  right: AudioWindow,
  alignment: Alignment,
  trackSupport = false,
): FeatureSummary | undefined {
  if (
    alignment.reason ||
    !left.tempo ||
    !right.tempo ||
    !Object.values(audioDimensions).some((t) => t === type)
  )
    return;
  if (type === audioDimensions.attacks) return attacks(left, right, alignment);
  const a = samples(
    left,
    type,
    alignment.repeatedSide === "left" ? alignment.factor : 1,
  );
  const b = samples(
    right,
    type,
    alignment.repeatedSide === "right" ? alignment.factor : 1,
  );
  if (!a.length || !b.length) return;
  const length = Math.max(left.beats, right.beats);
  const frequency =
    type === audioDimensions.centroid ||
    type === audioDimensions.rolloff ||
    type === audioDimensions.spread;
  const mel = type === audioDimensions.melBands;
  const units = mel ? "cosine-distance" : frequency ? "octaves" : "dB";
  let weight = 0,
    measured = 0,
    oneSided = 0,
    l = 0,
    r = 0,
    absolute = 0,
    error = 0,
    through = 0;
  const cells = new Map<number, { weight: number; error: number }>();
  const support = trackSupport ? new Map<number, number[][]>() : undefined;
  const period = Math.min(left.beats, right.beats);
  const repeats = Array.from({ length: alignment.factor }, () => ({
    weight: 0,
    error: 0,
  }));
  let i = 0,
    j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i]!,
      y = b[j]!;
    const start = Math.max(through, x.start, y.start);
    const end = Math.min(x.end, y.end);
    if (x.end <= y.end) i++;
    if (y.end <= x.end) j++;
    if (end <= start) continue;
    through = end;
    measured += end - start;
    if (x.values.length !== y.values.length) return;
    for (const [k, u] of x.values.entries()) {
      const v = y.values[k];
      const w = (end - start) / x.values.length;
      if (u == null || v == null) {
        if (u != null || v != null) oneSided += w;
        continue;
      }
      let diff: number, loss: number;
      if (typeof u === "number" && typeof v === "number") {
        l += w * u;
        r += w * v;
        diff = Math.abs(v - u);
        loss = frequency
          ? Math.abs(Math.log2(Math.max(u, 20) / Math.max(v, 20)))
          : diff;
      } else if (typeof u !== "number" && typeof v !== "number") {
        const d = spectralDistance(u, v);
        if (d === null) continue;
        diff = d;
        loss = d;
      } else continue;
      if (support) {
        const runs = support.get(k) ?? [];
        const last = runs.at(-1);
        if (last && Math.abs(last[1]! - start) < 1e-9) last[1] = end;
        else runs.push([start, end]);
        support.set(k, runs);
      }
      weight += w;
      absolute += w * diff;
      error += w * loss;
      const repeat =
        repeats[
          Math.min(repeats.length - 1, Math.floor((start + end) / 2 / period))
        ]!;
      repeat.weight += w;
      repeat.error += w * loss;
      for (let n = Math.floor(start * 4); n / 4 < end; n++) {
        const portion =
          (Math.min(end, (n + 1) / 4) - Math.max(start, n / 4)) /
          x.values.length;
        const cell = cells.get(n) ?? { weight: 0, error: 0 };
        cell.weight += portion;
        cell.error += portion * loss;
        cells.set(n, cell);
      }
    }
  }
  if (
    !weight ||
    measured / length < minimumMeasuredCoverage ||
    repeats.some((r) => !r.weight)
  )
    return {
      type,
      units,
      coverage: round(weight / length),
      measuredCoverage: round(measured / length),
      oneSidedCoverage: round(oneSided / length),
      distance: null,
      similarity: null,
      reason: !weight
        ? "no-shared-valid-support"
        : measured / length < minimumMeasuredCoverage
          ? "incomplete-native-support"
          : "unmeasured-repeat",
    };
  let worstBeat = 0,
    worst = -1;
  for (const [n, cell] of cells) {
    if (cell.error / cell.weight > worst) {
      worst = cell.error / cell.weight;
      worstBeat = n / 4;
    }
  }
  return {
    type,
    units,
    ...(support
      ? {
          supportKey: createHash("sha256")
            .update(JSON.stringify([...support]))
            .digest("hex"),
        }
      : {}),
    coverage: round(Math.min(1, weight / length)),
    measuredCoverage: round(measured / length),
    oneSidedCoverage: round(oneSided / length),
    distance: round(error / weight),
    ...(frequency ? { valueUnits: "Hz" } : {}),
    ...(alignment.factor > 1
      ? {
          repeats: repeats.slice(0, 32).map(({ weight, error }, i) => ({
            index: i + 1,
            coverage: round(weight / period),
            similarity: weight ? similarity(type, error / weight) : null,
          })),
          repeatsTruncated: repeats.length > 32,
        }
      : {}),
    similarity: similarity(type, error / weight),
    worstBeat,
    worstRepeat: 1 + Math.floor(worstBeat / Math.min(left.beats, right.beats)),
    ...(!mel
      ? {
          leftMean: round(l / weight),
          rightMean: round(r / weight),
          difference: round((r - l) / weight),
          meanAbsoluteError: round(absolute / weight),
        }
      : {}),
  };
}
