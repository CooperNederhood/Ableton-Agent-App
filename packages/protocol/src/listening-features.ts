import type { ListeningFeatureSource } from "./listening-feature-source.js";
import { z } from "zod";
import { extractListeningFeature } from "./listening-feature-arithmetic.js";
import {
  listeningFeatureComparisonSchema,
  listeningFeatureDefinition,
  listeningFeatureSchema,
  type ListeningFeature,
} from "./listening-feature-contracts.js";

export * from "./listening-feature-contracts.js";
export * from "./listening-feature-arithmetic.js";
export * from "./listening-feature-segmentation.js";
export type { ListeningFeatureSource } from "./listening-feature-source.js";

type Columns = readonly (number | null)[];
type ListeningRow = Readonly<Record<string, Columns>>;

/** One mean per native column, never averaging channels or filling missing cells. */
export function listeningColumnMeans(
  feature: Pick<ListeningFeature, "type" | "values">,
): Columns {
  const width = listeningFeatureDefinition(feature.type).dimensions;
  const values = feature.values;
  return Array.from({ length: width }, (_, column) => {
    if (!values?.length) return null;
    let sum = 0;
    for (let i = column; i < values.length; i += width) {
      const value = values[i];
      if (value == null) return null;
      sum += value;
    }
    return sum / (values.length / width);
  });
}

export function listeningRow(
  features: readonly ListeningFeature[],
): ListeningRow {
  return Object.fromEntries(
    features.map((f) => [f.type, listeningColumnMeans(f)]),
  );
}

function distribution(values: Columns) {
  const valid = values.filter((v): v is number => v !== null);
  const count = valid.length;
  if (!count)
    return { count, mean: null, min: null, max: null, variance: null };
  const mean = valid.reduce((sum, v) => sum + v, 0) / count;
  return {
    count,
    mean,
    min: Math.min(...valid),
    max: Math.max(...valid),
    variance: valid.reduce((sum, v) => sum + (v - mean) ** 2, 0) / count,
  };
}

/** Ordered comparable segments. Trailing statistics include this segment;
 * baselines exclude it and require a complete window. */
export function listeningWindows(
  current: ListeningRow,
  preceding: readonly ListeningRow[],
  expected?: ListeningRow,
) {
  const statistics: Record<
    string,
    Record<number, ReturnType<typeof distribution>[]>
  > = {};
  const deviations: Record<string, Record<number, (number | null)[]>> = {};
  const trends: Record<string, { delta: number | null; run: number }[]> = {};
  const expectedDelta: Record<string, (number | null)[]> = {};
  const prior = preceding.slice(-8);
  for (const [type, columns] of Object.entries(current)) {
    const history = columns.map((_, i) =>
      prior.map((row) => row[type]?.[i] ?? null),
    );
    const stats: (typeof statistics)[string] = {};
    const differences: (typeof deviations)[string] = {};
    for (const size of [1, 2, 4, 8]) {
      stats[size] = columns.map((v, i) =>
        distribution([...history[i]!, v].slice(-size)),
      );
      differences[size] = columns.map((v, i) => {
        const baseline = distribution(history[i]!.slice(-size));
        return v === null || baseline.count !== size || baseline.mean === null
          ? null
          : v - baseline.mean;
      });
    }
    statistics[type] = stats;
    deviations[type] = differences;
    trends[type] = differences[1]!.map((delta, i) => {
      let run = 0;
      if (delta !== null && delta !== 0) {
        const values = history[i]!;
        run = 1;
        for (let j = values.length - 1; j > 0; j--) {
          const a = values[j - 1],
            b = values[j];
          if (a == null || b == null || Math.sign(b - a) !== Math.sign(delta))
            break;
          run++;
        }
      }
      return { delta, run };
    });
    expectedDelta[type] = columns.map((v, i) => {
      const baseline = expected?.[type]?.[i];
      return v === null || baseline == null ? null : v - baseline;
    });
  }
  return { statistics, deviations, trends, expectedDelta };
}

export function extractPeakFeature(
  observation: ListeningFeatureSource,
): ListeningFeature {
  return extractListeningFeature("peak-summary/v1", observation);
}

const phasedProfileSchema = z
  .object({ phaseSamples: z.number().int().nonnegative() })
  .catchall(z.unknown());

function comparisonProfileKey(feature: ListeningFeature): string {
  if (feature.grid === null) return feature.profileKey;
  let value: unknown;
  try {
    value = JSON.parse(feature.profileKey);
  } catch (error) {
    if (error instanceof SyntaxError) return feature.profileKey;
    throw error;
  }
  const parsed = phasedProfileSchema.safeParse(value);
  if (!parsed.success) return feature.profileKey;
  const { phaseSamples, ...profile } = parsed.data;
  void phaseSamples;
  return JSON.stringify(profile);
}

export function listeningChannelIndices(
  type: ListeningFeature["type"],
  channel?: "left" | "right",
) {
  const { dimensions } = listeningFeatureDefinition(type);
  const all = Array.from({ length: dimensions }, (_, i) => i);
  if (!channel || dimensions === 1 || type === "mid-side-grid/v1") return all;
  const index = channel === "left" ? 0 : 1;
  if (type === "stereo-bands-grid/v1") return [index, index + 4, index + 8];
  return all.slice((index * dimensions) / 2, ((index + 1) * dimensions) / 2);
}

export function selectListeningChannel(
  feature: ListeningFeature,
  channel?: "left" | "right",
) {
  if (!channel || !feature.values) return feature.values;
  const indices = listeningChannelIndices(feature.type, channel);
  const { dimensions } = listeningFeatureDefinition(feature.type);
  return feature.values.filter((_, i) => indices.includes(i % dimensions));
}

export function compareListeningFeatures(
  left: ListeningFeature,
  right: ListeningFeature,
  channels?: {
    left?: "left" | "right" | undefined;
    right?: "left" | "right" | undefined;
  },
) {
  const a = listeningFeatureSchema.parse(left);
  const b = listeningFeatureSchema.parse(right);
  a.values = selectListeningChannel(a, channels?.left);
  b.values = selectListeningChannel(b, channels?.right);
  const unavailable = (
    reason:
      | "unavailable"
      | "insufficient-support"
      | "incompatible-type"
      | "incompatible-profile"
      | "incompatible-grid"
      | "incompatible-support",
  ) =>
    listeningFeatureComparisonSchema.parse({
      status: "not-comparable",
      reason,
    });
  if (a.type !== b.type) return unavailable("incompatible-type");
  if (a.values === null || b.values === null) return unavailable("unavailable");
  if (
    comparisonProfileKey(a) !== comparisonProfileKey(b) ||
    a.supportPolicy !== b.supportPolicy ||
    (a.channelSupport !== undefined && a.sampleRate !== b.sampleRate)
  )
    return unavailable("incompatible-profile");
  const near = (x: number, y: number) => Math.abs(x - y) <= 1e-9;
  if ((a.grid === null) !== (b.grid === null))
    return unavailable("incompatible-grid");
  if (
    a.grid !== null &&
    b.grid !== null &&
    (a.grid.meter.numerator !== b.grid.meter.numerator ||
      a.grid.meter.denominator !== b.grid.meter.denominator ||
      !near(a.grid.phaseBeats, b.grid.phaseBeats) ||
      a.grid.cells.length !== b.grid.cells.length ||
      a.grid.cells.some((cell, index) => {
        const other = b.grid!.cells[index]!;
        return (
          !near(cell.startBeat, other.startBeat) ||
          !near(cell.endBeat, other.endBeat)
        );
      }))
  )
    return unavailable("incompatible-grid");
  if (
    a.grid === null &&
    a.channelSupport !== undefined &&
    b.channelSupport !== undefined
  ) {
    const channelKey = (
      feature: ListeningFeature,
      channel?: "left" | "right",
    ) =>
      listeningChannelIndices(feature.type, channel).map((index) => ({
        reason: feature.channelReasons?.[index],
        support: feature.channelSupport![index]!.map(([start, end]) => [
          start / feature.expectedSamples,
          end / feature.expectedSamples,
        ]),
      }));
    if (
      JSON.stringify(channelKey(a, channels?.left)) !==
      JSON.stringify(channelKey(b, channels?.right))
    )
      return unavailable("incompatible-support");
  }
  if (a.supportPolicy === "complete-required") {
    if (
      a.coveredSamples !== a.expectedSamples ||
      b.coveredSamples !== b.expectedSamples
    )
      return unavailable("insufficient-support");
  } else if (a.supportPolicy === "retained-overlap") {
    const supportKey = (feature: ListeningFeature) =>
      feature.support.map(([start, end]) => [
        start / feature.expectedSamples,
        end / feature.expectedSamples,
      ]);
    if (JSON.stringify(supportKey(a)) !== JSON.stringify(supportKey(b)))
      return unavailable("incompatible-support");
  }
  if (a.values.length !== b.values.length)
    return unavailable("incompatible-grid");
  if (
    a.grid === null &&
    a.values.some(
      (value, index) => (value === null) !== (b.values![index] === null),
    )
  )
    return unavailable("incompatible-support");
  let count = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (const [index, value] of a.values.entries()) {
    const other = b.values[index]!;
    if (value === null || other === null) continue;
    count++;
    leftNorm += value ** 2;
    rightNorm += other ** 2;
  }
  if (count === 0)
    return unavailable(
      a.grid === null ? "unavailable" : "insufficient-support",
    );
  const normalize = a.grid !== null && a.normalization === "joint-l2";
  if (normalize && (leftNorm === 0 || rightNorm === 0))
    return unavailable("unavailable");
  const leftScale = normalize ? Math.sqrt(leftNorm) : 1;
  const rightScale = normalize ? Math.sqrt(rightNorm) : 1;
  const sum = a.values.reduce<number>((total, value, index) => {
    const other = b.values![index]!;
    if (value === null || other === null) return total;
    return total + (value / leftScale - other / rightScale) ** 2;
  }, 0);
  const distance = Math.sqrt(
    a.distanceDefinition.startsWith("rms-") ? sum / count : sum,
  );
  return listeningFeatureComparisonSchema.parse({
    status: "comparable",
    distanceDefinition: a.distanceDefinition,
    units: a.distanceUnits,
    distance: a.distanceUnits === "cents" ? distance * 100 : distance,
    ...(a.grid === null
      ? {}
      : {
          coverage: {
            policy: "shared-valid-musical-cells",
            comparedValues: count,
            totalValues: a.values.length,
          },
        }),
  });
}
