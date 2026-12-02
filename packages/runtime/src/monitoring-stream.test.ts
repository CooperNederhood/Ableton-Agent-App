import { describe, expect, it } from "vitest";
import { createSyntheticMetricRecordStreamFixture } from "@ableton-agent/protocol/testing";
import {
  MonitoringObserver,
  type ListeningMusicalAlignment,
  type MetricRecordChunk,
} from "@ableton-agent/protocol";
import { summarizeListeningFeatures } from "@ableton-agent/tools";
import {
  MONITORING_METRICS,
  createMonitoringStreamSink,
  monitoringBarDistance,
  monitoringPassBars,
  summarizeMonitoringPattern,
  type MonitoringBarFeatures,
  type MonitoringBarReport,
} from "./monitoring-stream.js";

const alignment: ListeningMusicalAlignment = {
  version: 1,
  coordinate: "transport-beats",
  meter: { numerator: 4, denominator: 4 },
  barOriginBeat: 0,
  tempoBpm: 120,
  tempoEvidence: "message-rate-monitored-constant",
  provenance: "capture-snapshot/v1",
};

const SAMPLES_PER_SIXTEENTH = 6_000; // 48 kHz, 120 BPM
// Synthetic records drift against the 16th grid (repeats score ~0.15-0.26,
// changes ~1.4), so this tests sealing with a looser bound than real Live.
const SYNTHETIC_MATCH_THRESHOLD = 0.5;

/** Bars 1-6 play pattern A, bars 7-12 pattern B; each repeats every bar. */
function shape(chunk: MetricRecordChunk, origin: number, silentBar?: number) {
  if (chunk.metric !== "mel-bands") return chunk;
  return {
    ...chunk,
    records: chunk.records.map((record) => {
      const sixteenth = Math.floor(
        (record.support.startSample - origin) / SAMPLES_PER_SIXTEENTH,
      );
      const bar = Math.floor(sixteenth / 16) + 1;
      const step = sixteenth % 16;
      const band = bar <= 6 ? (step % 4) * 2 : 12 + (step % 3) * 3;
      const frame = Array<number>(24).fill(0);
      if (bar !== silentBar) frame[band] = 1;
      return { ...record, magnitudes: [frame, frame] };
    }),
  } as unknown as MetricRecordChunk;
}

async function run(
  options: {
    silentBar?: number;
    onBar?: (
      report: MonitoringBarReport,
      observer: MonitoringObserver<MonitoringBarFeatures>,
    ) => void;
  } = {},
) {
  const fixture = await createSyntheticMetricRecordStreamFixture({
    seconds: 24,
    requestedMetrics: [...MONITORING_METRICS],
    recordsPerChunk: 16,
  });
  const reports: MonitoringBarReport[] = [];
  const observer = new MonitoringObserver<MonitoringBarFeatures>({
    distance: monitoringBarDistance,
    maxWindowBars: 8,
    matchThreshold: SYNTHETIC_MATCH_THRESHOLD,
  });
  const sink = createMonitoringStreamSink({
    alignment,
    observer: (listenerId) =>
      listenerId === fixture.descriptor.ownership.listenerId
        ? observer
        : undefined,
    onBar: (report) => {
      reports.push(report);
      options.onBar?.(report, observer);
    },
  });
  await sink.begin(fixture.descriptor);
  const origin = fixture.descriptor.geometry.startSample;
  for await (const chunk of fixture.chunks())
    await sink.append(shape(chunk, origin, options.silentBar));
  await sink.finalize(fixture.manifest);
  return reports;
}

describe("monitoring stream sink", () => {
  it("accepts a full-length pass at a common tempo", async () => {
    // 600 s at 120 BPM is 300 bars, over the 2000-cell feature grid.
    const bars = monitoringPassBars(120, 4);
    const fixture = await createSyntheticMetricRecordStreamFixture({
      seconds: bars * 2 + 0.25,
      requestedMetrics: ["mel-bands"],
    });
    const sink = createMonitoringStreamSink({
      alignment: { ...alignment, barOriginBeat: 0.5 },
      observer: () => undefined,
      onBar: () => undefined,
    });
    await expect(sink.begin(fixture.descriptor)).resolves.toBeUndefined();
  });

  it("seals bars as records arrive and detects the pattern change", async () => {
    const reports = await run();
    expect(reports.map((report) => report.bar)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    const episodes = reports.flatMap((report) =>
      report.episodes.map((episode) => ({ ...episode, at: report.bar })),
    );
    expect(episodes.map((episode) => [episode.kind, episode.at])).toEqual([
      ["pattern-established", 2],
      ["pattern-changed", 8],
      ["pattern-established", 8],
    ]);
    expect(episodes[1]).toMatchObject({ bar: 7, previousPatternVersion: 1 });
    expect(episodes[2]).toMatchObject({ periodBars: 1, patternVersion: 2 });
  });

  it("derives every feature once per bar and summarizes the held pattern", async () => {
    const heard: { kind: string; bars: MonitoringBarFeatures[] }[] = [];
    await run({
      onBar: (report, observer) => {
        for (const episode of report.episodes) {
          if (episode.kind === "pattern-established")
            heard.push({
              kind: episode.kind,
              bars: observer.pattern.map(({ features }) => features),
            });
          if (episode.kind === "pattern-changed")
            heard.push({
              kind: episode.kind,
              bars: observer.previousPattern.map(({ features }) => features),
            });
        }
      },
    });
    expect(heard.map(({ kind, bars }) => [kind, bars.length])).toEqual([
      ["pattern-established", 1],
      ["pattern-changed", 1],
      ["pattern-established", 1],
    ]);
    const [bar] = heard[0]!.bars;
    expect(bar!.features.map(({ type }) => type)).toEqual(
      expect.arrayContaining([
        "mel-grid/v1",
        "level-grid/v1",
        "centroid-grid/v1",
        "attack-activity-grid/v1",
        "peak-summary/v1",
      ]),
    );
    const range = {
      startBeat: bar!.segment.startBeat,
      endBeat: bar!.segment.endBeat,
    };
    const listen = summarizeMonitoringPattern(
      [{ bar: 2, songBeat: range.startBeat, features: bar! }],
      4_000,
    );
    expect(listen).toEqual(
      summarizeListeningFeatures(
        { ...range, periodBars: 1 },
        range,
        bar!.features.map((feature) => ({
          record: { feature },
          segment: bar!.segment,
        })),
        4_000,
      ),
    );
    expect(listen!.grid).not.toBeNull();
    expect(Buffer.byteLength(JSON.stringify(listen))).toBeLessThanOrEqual(
      4_000,
    );
  });

  it("reports a single silent bar inside a pattern as a fill", async () => {
    const reports = await run({ silentBar: 4 });
    const episodes = reports.flatMap((report) =>
      report.episodes.map((episode) => ({ ...episode, at: report.bar })),
    );
    expect(episodes.map((episode) => [episode.kind, episode.at])).toEqual([
      ["pattern-established", 2],
      ["fill", 5],
      ["pattern-changed", 8],
      ["pattern-established", 8],
    ]);
  });
});
