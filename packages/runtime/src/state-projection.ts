import {
  listeningChannelIndices,
  listeningFeatureDefinition,
  type ListeningFeatureType,
  type ListeningFeature,
} from "@ableton-agent/protocol";
import {
  projectionLabels,
  projectionGroups,
  type ProjectionRow,
  type StateProjection,
} from "@ableton-agent/agent-config/schemas";
import type {
  MonitoringBarReport,
  MonitoringSnapshot,
} from "./monitoring-stream.js";

export type ProjectionFeatures = {
  features: readonly (Pick<ListeningFeature, "type" | "values"> & {
    grid?: { cells: { length: number } } | null | undefined;
  })[];
};
type ProjectionBar = { bar: number; features: ProjectionFeatures };
export interface ProjectionEvidence {
  listenerId: string;
  bar: number;
  measured?: ProjectionFeatures;
  episodes: readonly Pick<MonitoringBarReport["episodes"][number], "kind">[];
  snapshot: Pick<
    MonitoringSnapshot,
    "projection" | "state" | "periodBars" | "patternVersion" | "lastDistance"
  >;
  memory: {
    recent: readonly ProjectionBar[];
    reference: {
      phase: number;
      periodBars: number;
      patternVersion: number;
      expected: ProjectionBar;
    } | null;
  };
}

const show = (v: number | null | undefined) =>
  v == null ? "?" : String(Number(v.toPrecision(4)));
const steps = { beat: 4, eighth: 2, sixteenth: 1 };

function positions(bar: ProjectionFeatures) {
  const values = bar.features.find(
    (f) => f.type === "attack-activity-grid/v1",
  )?.values;
  if (!values?.length || values.includes(null)) return "?";
  return (
    values
      .flatMap((count, i) =>
        count
          ? [
              `${Math.floor(i / 4) + 1}${["", "e", "&", "a"][i % 4]}${count > 1 ? ` ×${count}` : ""}`,
            ]
          : [],
      )
      .join(", ") || "none"
  );
}

function measurement(
  report: ProjectionEvidence,
  row: ProjectionRow,
  type: ListeningFeatureType,
) {
  const { projection } = report.snapshot;
  const def = listeningFeatureDefinition(type);
  const channels = listeningChannelIndices(
    type,
    row.channel === "all" ? undefined : row.channel,
  );
  const count = def.units === "count";
  const cells = report.measured?.features.find((f) => f.type === type)?.grid
    ?.cells.length;
  const scale = count
    ? (cells ?? 1)
    : def.units === "linear-amplitude"
      ? 100
      : 1;
  const step =
    def.grid && row.resolution !== "bar" ? steps[row.resolution] : undefined;
  const values = projection.history.slice(-row.bars).map(({ bar, current }) => {
    if (!step)
      return channels
        .map((i) =>
          show(current[type]?.[i] == null ? null : current[type][i] * scale),
        )
        .join("/");
    const feature = report.memory.recent
      .find((b) => b.bar === bar)
      ?.features.features.find((f) => f.type === type);
    if (!feature?.values?.length) return "?";
    const bins: string[] = [];
    for (
      let start = 0;
      start < feature.values.length;
      start += step * def.dimensions
    ) {
      const bin = feature.values.slice(start, start + step * def.dimensions);
      bins.push(
        channels
          .map((i) => {
            const column = bin.filter((_, j) => j % def.dimensions === i);
            if (column.includes(null) || !column.length) return "?";
            const total = column.reduce<number>((sum, v) => sum + Number(v), 0);
            return show(count ? total : (scale * total) / column.length);
          })
          .join("/"),
      );
    }
    return bins.join(" ");
  });
  const side =
    def.dimensions === 1 || type === "mid-side-grid/v1"
      ? ""
      : row.channel === "all"
        ? " L/R"
        : ` ${row.channel}`;
  const lines = [
    `${projectionLabels[type]}${side}${step ? ` per ${row.resolution}` : ""}: ${values.join(" → ") || "?"}`,
  ];
  for (const key of row.compare) {
    const label = {
      change: "vs last bar",
      trend: "change / consecutive steps",
      baseline: `vs prior ${row.bars}-bar mean`,
      expected: "vs same loop position",
      statistics: `${row.bars}-bar min/mean/max/variance (valid bars)`,
    }[key];
    const result = channels.map((i) => {
      const scaled = (n?: number | null) => show(n == null ? null : n * scale);
      if (key === "statistics") {
        const s = projection.statistics[type]?.[row.bars]?.[i];
        return s?.count
          ? `${scaled(s.min)}/${scaled(s.mean)}/${scaled(s.max)}/${show(s.variance == null ? null : s.variance * scale ** 2)} (${s.count})`
          : "?";
      }
      if (key === "trend") {
        const t = projection.trends[type]?.[i];
        return t?.delta == null ? "?" : `${scaled(t.delta)} / ${t.run}`;
      }
      return scaled(
        key === "expected"
          ? projection.expectedDelta[type]?.[i]
          : projection.deviations[type]?.[key === "change" ? 1 : row.bars]?.[i],
      );
    });
    lines.push(`  ${label}: ${result.join(" · ")}`);
  }
  return lines.join("\n");
}

/** One rendering for the wire preview and both agent types. No prompt-specific judgments. */
export function formatStateProjection(
  report: ProjectionEvidence,
  rows: StateProjection,
) {
  const { pattern, quality } = report.snapshot.projection;
  const selected = new Map(
    rows.flatMap((row) => row.fields.map((field) => [field, row] as const)),
  );
  return Object.entries(projectionGroups)
    .flatMap(([group, fields]) => {
      const lines = fields
        .filter((field) => selected.has(field))
        .map((field) => {
          const row = selected.get(field)!;
          const label = projectionLabels[field];
          switch (field) {
            case "attack-positions":
              return `${label} (sixteenths): ${
                report.memory.recent
                  .slice(-row.bars)
                  .map((b) => positions(b.features))
                  .join(" → ") || "?"
              }`;
            case "state":
              return `${label}: ${pattern.state}`;
            case "phase":
              return `${label}: ${pattern.phase ?? "?"} of ${pattern.periodBars ?? "?"}`;
            case "distance":
              return `${label}: ${show(pattern.distance)}`;
            case "events":
              return `${label}: ${report.episodes.map((e) => e.kind).join(", ") || "none"}`;
            case "version":
              return `${label}: ${pattern.patternVersion}`;
            case "barsSinceChange":
              return `${label}: ${pattern.barsSinceChange ?? "?"}`;
            case "previousPattern":
              return `${label}: ${pattern.previousPattern.join(", ") || "none"}`;
            case "quality":
              return `${label}: ${Object.entries(quality)
                .map(
                  ([name, q]) =>
                    `${name} ${q.status} ${q.coveredSamples}/${q.expectedSamples}`,
                )
                .join("; ")}`;
            default:
              return measurement(report, row, field);
          }
        });
      return lines.length ? [`[${group}]\n${lines.join("\n")}`] : [];
    })
    .join("\n\n");
}
