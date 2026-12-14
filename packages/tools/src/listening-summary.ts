import {
  deriveStereoMetrics,
  type ListeningFeature,
  type ListeningSummaryContent,
} from "@ableton-agent/protocol";
import type {
  ListeningAnalysisFeature,
  ListeningSummary,
} from "./listening-feature-views.js";
import {
  detectListeningRelationships,
  type ListeningSummaryCell,
} from "./listening-relationships.js";

const STEP = 0.25;
const EPSILON = 1e-8;
const round = (value: number | null) =>
  value === null ? null : Number(value.toPrecision(4));

// Weight energies by their measured support, not by how many bins were loud.
function stereoSummary(
  cells: ListeningSummaryCell[],
): ListeningSummaryContent["stereo"] {
  let left = 0,
    right = 0,
    cross = 0,
    samples = 0;
  let complete = true;
  const bands = [0, 1, 2].map(() => ({ left: 0, right: 0, cross: 0 }));
  let bandSamples = 0;
  for (const cell of cells) {
    if (!cell.level) return undefined;
    const { rms, count } = cell.level;
    samples += count;
    left += rms[0] ** 2 * count;
    right += rms[1] ** 2 * count;
    if (cell.midSide) cross += (cell.midSide[0] - cell.midSide[1]) * count;
    else complete = false;
    const spectrum = cell.stereoBands;
    if (spectrum) {
      bandSamples += spectrum.count;
      bands.forEach((band, i) => {
        const offset = 4 * i;
        band.left += spectrum.values[offset]! * spectrum.count;
        band.right += spectrum.values[offset + 1]! * spectrum.count;
        band.cross +=
          (spectrum.values[offset + 2]! - spectrum.values[offset + 3]!) *
          spectrum.count;
      });
    }
  }
  if (!samples) return undefined;
  const image = (
    energy: { left: number; right: number; cross: number },
    known = true,
  ) => {
    const m = deriveStereoMetrics(energy.left, energy.right, energy.cross);
    return {
      balance: round(m.balance),
      correlation: known ? round(m.correlation) : null,
      sideShare: known ? round(m.sideShare) : null,
      monoLoss: known ? round(m.monoLoss) : null,
    };
  };
  return {
    ...image({ left, right, cross }, complete),
    rms: [Math.sqrt(left / samples), Math.sqrt(right / samples)],
    bands: bandSamples
      ? { low: image(bands[0]!), mid: image(bands[1]!), high: image(bands[2]!) }
      : null,
  };
}

/** One derived feature and the beat span it was measured over. */
export interface ListeningSummaryInput {
  readonly record: { readonly feature: ListeningFeature };
  readonly segment: {
    readonly startBeat: number;
    readonly endBeat: number;
    readonly alignment?: { readonly barOriginBeat: number } | null | undefined;
  };
}

export function projectListeningSummary(
  base: Pick<ListeningSummary, "source" | "readTarget" | "status" | "reason">,
  views: readonly ListeningAnalysisFeature[],
  budget: number,
  signal?: AbortSignal,
): ListeningSummary {
  return summarizeListeningFeatures(
    base,
    base.readTarget.range,
    views,
    budget,
    signal,
  );
}

/**
 * Summarizes features over a beat range within a byte budget. Explicit listens
 * summarize a stored capture; monitors summarize the pattern bars they hold.
 */
export function summarizeListeningFeatures<B extends object>(
  base: B,
  range: { readonly startBeat: number; readonly endBeat: number },
  views: readonly ListeningSummaryInput[],
  budget: number,
  signal?: AbortSignal,
): B & ListeningSummaryContent {
  const { startBeat, endBeat } = range;
  const result: B & ListeningSummaryContent = {
    ...base,
    grid: null,
    peakAmplitude: null,
    featureRelationships: [],
    candidateChecks: [],
  };
  let peakExtent = startBeat;
  let peak = 0;
  for (const {
    record: { feature },
    segment,
  } of views) {
    if (
      feature.type !== "peak-summary/v1" ||
      Math.abs(segment.startBeat - peakExtent) > EPSILON ||
      segment.endBeat > endBeat + EPSILON ||
      feature.coveredSamples !== feature.expectedSamples
    )
      continue;
    const [left, right] = feature.values ?? [];
    if (left == null || right == null) continue;
    peak = Math.max(peak, left, right);
    peakExtent = segment.endBeat;
  }
  if (peakExtent > startBeat && Math.abs(peakExtent - endBeat) <= EPSILON)
    result.peakAmplitude = round(peak);
  const alignment = views.find(
    ({ record, segment }) => record.feature.grid && segment.alignment,
  )?.segment.alignment;
  if (!alignment) return result;
  const phase = (((startBeat - alignment.barOriginBeat) % STEP) + STEP) % STEP;
  const firstWidth =
    phase < EPSILON || STEP - phase < EPSILON ? STEP : STEP - phase;
  const count = Math.max(
    1,
    1 + Math.ceil((endBeat - startBeat - firstWidth) / STEP - EPSILON),
  );
  if (count < 1 || count > 100_000) return result;
  const cells: ListeningSummaryCell[] = Array.from(
    { length: count },
    (_, index) => ({
      startBeat:
        index === 0 ? startBeat : startBeat + firstWidth + (index - 1) * STEP,
      endBeat: Math.min(endBeat, startBeat + firstWidth + index * STEP),
      attacks: null,
      rmsAmplitude: null,
      centroidHz: null,
    }),
  );
  let aligned = false;
  for (const {
    record: { feature },
    segment,
  } of views) {
    signal?.throwIfAborted();
    if (
      !feature.grid ||
      ![
        "attack-activity-grid/v1",
        "level-grid/v1",
        "centroid-grid/v1",
        "mel-grid/v1",
        "mid-side-grid/v1",
        "stereo-bands-grid/v1",
        "channel-attack-activity-grid/v1",
      ].includes(feature.type)
    )
      continue;
    for (const [i, native] of feature.grid.cells.entries()) {
      const start = segment.startBeat + native.startBeat;
      const end = segment.startBeat + native.endBeat;
      const index =
        Math.abs(start - startBeat) < EPSILON
          ? 0
          : 1 + Math.round((start - startBeat - firstWidth) / STEP);
      const cell = cells[index];
      if (
        !cell ||
        Math.abs(start - cell.startBeat) > EPSILON ||
        Math.abs(end - cell.endBeat) > EPSILON
      )
        continue;
      aligned = true;
      if (
        native.reason !== null ||
        (native.coveredSamples !== native.expectedSamples &&
          feature.type !== "stereo-bands-grid/v1") ||
        !feature.values
      )
        continue;
      switch (feature.type) {
        case "attack-activity-grid/v1":
          cell.attacks = feature.values[i] ?? null;
          break;
        case "level-grid/v1": {
          const left = feature.values[i * 2];
          const right = feature.values[i * 2 + 1];
          if (left != null && right != null) {
            cell.rmsAmplitude = Math.hypot(left, right) / Math.SQRT2;
            cell.level = { rms: [left, right], count: native.coveredSamples };
            if (cell.rmsAmplitude > 0)
              cell.balance =
                (right ** 2 - left ** 2) / (right ** 2 + left ** 2);
          }
          break;
        }
        case "channel-attack-activity-grid/v1":
        case "mid-side-grid/v1": {
          const a = feature.values[i * 2],
            b = feature.values[i * 2 + 1];
          if (a == null || b == null) break;
          if (feature.type === "mid-side-grid/v1") {
            cell.midSide = [a, b];
            if (a + b > 0) cell.sideShare = b / (a + b);
          } else cell.channelAttacks = [a, b];
          break;
        }
        case "stereo-bands-grid/v1": {
          const values = feature.values.slice(i * 12, i * 12 + 12);
          if (values.length === 12 && values.every((v) => v !== null))
            cell.stereoBands = { values, count: native.coveredSamples };
          break;
        }
        case "centroid-grid/v1":
          cell.centroidHz = feature.values[i] ?? null;
          break;
        case "mel-grid/v1": {
          const bands = feature.values.slice(i * 48, (i + 1) * 48);
          if (bands.length === 48 && bands.every((value) => value !== null))
            cell.mel = bands;
          break;
        }
      }
    }
  }
  if (!aligned) return result;
  const stereo = stereoSummary(cells);
  if (stereo) result.stereo = stereo;
  Object.assign(result, detectListeningRelationships(cells, signal));
  for (let stride = 1; ; stride *= 2) {
    const binCount = Math.ceil(count / stride);
    if (binCount > 2048) continue;
    const grid: NonNullable<ListeningSummaryContent["grid"]> = {
      startBeat,
      firstBinBeats: cells[Math.min(count, stride) - 1]!.endBeat - startBeat,
      stepBeats: STEP * stride,
      binCount,
      aggregation: stride === 1 ? "native" : "sum-and-mean",
      attacks: [],
      attackCoverage: [],
      rmsAmplitude: [],
      centroidHz: [],
    };
    for (let bin = 0; bin < binCount; bin++) {
      const slice = cells.slice(bin * stride, (bin + 1) * stride);
      const aggregate = (key: "attacks" | "rmsAmplitude" | "centroidHz") => {
        let total = 0;
        let weight = 0;
        for (const cell of slice) {
          const value = cell[key];
          if (value === null) return null;
          const width = cell.endBeat - cell.startBeat;
          total += key === "attacks" ? value : value * width;
          weight += width;
        }
        return key === "attacks" ? total : total / weight;
      };
      const attacks = aggregate("attacks");
      if (attacks !== null) {
        const run = grid.attackCoverage.at(-1);
        if (run?.[1] === bin) run[1]++;
        else grid.attackCoverage.push([bin, bin + 1]);
        if (attacks > 0) grid.attacks.push([bin, attacks]);
      }
      grid.rmsAmplitude.push(round(aggregate("rmsAmplitude")));
      grid.centroidHz.push(round(aggregate("centroidHz")));
    }
    result.grid = grid;
    if (Buffer.byteLength(JSON.stringify(result)) <= budget) return result;
    if (binCount === 1) {
      while (Buffer.byteLength(JSON.stringify(result)) > budget) {
        if (result.candidateChecks.length) result.candidateChecks.pop();
        else if (result.featureRelationships.length)
          result.featureRelationships.pop();
        else if (result.stereo) delete result.stereo;
        else
          throw new Error(
            "Listening summary metadata exceeds its response budget",
          );
      }
      return result;
    }
  }
}
