import { describe, expect, it, vi } from "vitest";
import { createSyntheticMetricRecordStreamFixture } from "@ableton-agent/protocol/testing";
import {
  MonitoringObserver,
  classifyPitchEstimate,
  extractListeningFeatures,
  listeningWindows,
  listeningRow,
  segmentListeningObservation,
  compareListeningFeatures,
  projectMetricFeatureSource,
  type ListeningMusicalAlignment,
  type MetricRecordChunk,
} from "@ableton-agent/protocol";
import { summarizeListeningFeatures } from "@ableton-agent/tools";
import { decisionState } from "./decision-model.js";
import { formatStateProjection } from "./state-projection.js";
import { projectionPreviews } from "./projection-example.js";
import { projectionRow } from "@ableton-agent/agent-config/schemas";
import {
  createMonitoringStreamSink,
  monitoringBarDistance,
  monitoringPatternBar,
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
const source = (id: string) => ({
  sessionId: "test",
  liveSetId: "set",
  trackReference: `track-${id}`,
  deviceReference: `device-${id}`,
});
// Synthetic records drift against the 16th grid (repeats score ~0.15-0.26,
// changes ~1.4), so this tests sealing with a looser bound than real Live.
const SYNTHETIC_MATCH_THRESHOLD = 0.5;

/** Bars 1-6 play pattern A, bars 7-12 pattern B; each repeats every bar. */
function shape(
  chunk: MetricRecordChunk,
  origin: number,
  silentBar?: number,
): MetricRecordChunk {
  if (chunk.metric === "attacks") {
    return {
      ...chunk,
      records: chunk.records.map((record) =>
        record.support.endSample === origin + 96000
          ? { ...record, events: [{ sample: origin + 96000, strength: 10 }] }
          : record,
      ),
    };
  }
  if (chunk.metric === "pitch") {
    return {
      ...chunk,
      records: chunk.records.map((frame) => ({
        ...frame,
        channels: [
          classifyPitchEstimate(440, 0.99),
          classifyPitchEstimate(220, 0.99),
        ] as const,
      })),
    };
  }
  if (chunk.metric === "spectral-shape") {
    const channel = {
      state: "valid",
      flatnessDb: -20,
      spreadHz: 500,
      rolloffHz: 1500,
    } as const;
    return {
      ...chunk,
      records: chunk.records.map((frame) => ({
        ...frame,
        channels: [channel, { ...channel, spreadHz: 700 }] as const,
      })),
    };
  }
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
    recordsPerChunk?: number;
    melGap?: boolean;
    finite?: MonitoringBarFeatures[];
    pitchGap?: boolean;
    unavailable?: boolean;
    checkBar?: (
      bar: MonitoringBarFeatures,
      expected: MonitoringBarFeatures["features"],
    ) => void;
    onBar?: (
      report: MonitoringBarReport,
      observer: MonitoringObserver<MonitoringBarFeatures>,
    ) => void;
  } = {},
) {
  const fixture = await createSyntheticMetricRecordStreamFixture({
    seconds: 24,
    unavailableMetrics: options.unavailable ? ["pitch", "spectral-shape"] : [],
    gaps: options.melGap
      ? [
          {
            metric: "mel-bands",
            firstIndex: 55,
            count: 1,
            reason: "sequence-gap",
          },
        ]
      : options.pitchGap
        ? [
            {
              metric: "pitch",
              firstIndex: 55,
              count: 1,
              reason: "sequence-gap",
            },
          ]
        : [],
    recordsPerChunk: options.recordsPerChunk ?? 16,
  });
  const reports: MonitoringBarReport[] = [];
  const chunks: MetricRecordChunk[] = [];
  const observer = new MonitoringObserver<MonitoringBarFeatures>({
    distance: monitoringBarDistance,
    maxWindowBars: 8,
    matchThreshold: SYNTHETIC_MATCH_THRESHOLD,
  });
  const sink = createMonitoringStreamSink({
    source,
    alignment,
    observer: (listenerId) =>
      listenerId === fixture.descriptor.ownership.listenerId
        ? observer
        : undefined,
    onBar: (report) => {
      reports.push(report);
      if (options.checkBar && report.bar === 2) {
        const bar = observer.pattern[0]!.features;
        const source = projectMetricFeatureSource(
          {
            schema: "metric-record-stream-context/v1",
            captureId: fixture.descriptor.ownership.passId,
            descriptorDigest: fixture.manifest.descriptorDigest,
            descriptor: fixture.descriptor,
          },
          chunks,
          bar.segment,
        );
        options.checkBar(bar, extractListeningFeatures(source, bar.segment));
      }
      options.onBar?.(report, observer);
    },
  });
  await sink.begin(fixture.descriptor);
  const origin = fixture.descriptor.geometry.startSample;
  for await (const chunk of fixture.chunks()) {
    const shaped = shape(chunk, origin, options.silentBar);
    if (options.checkBar || options.finite) chunks.push(shaped);
    await sink.append(shaped);
  }
  await sink.finalize(fixture.manifest);
  if (options.finite) {
    const full = projectMetricFeatureSource(
      {
        schema: "metric-record-stream-context/v1",
        captureId: fixture.descriptor.ownership.passId,
        descriptorDigest: fixture.manifest.descriptorDigest,
        descriptor: fixture.descriptor,
      },
      chunks,
    );
    for (const segment of segmentListeningObservation(full, alignment))
      if (segment.kind === "bar")
        options.finite.push({
          segment,
          features: extractListeningFeatures(full, segment),
        });
  }
  return reports;
}

describe("monitoring stream sink", () => {
  it("continues publishing healthy measurements when a family never arrives", async () => {
    const fixture = await createSyntheticMetricRecordStreamFixture({
      seconds: 10,
    });
    const reports: MonitoringBarReport[] = [];
    const observer = new MonitoringObserver<MonitoringBarFeatures>({
      distance: monitoringBarDistance,
      maxWindowBars: 8,
      matchThreshold: SYNTHETIC_MATCH_THRESHOLD,
    });
    const sink = createMonitoringStreamSink({
      source,
      alignment,
      observer: () => observer,
      onBar: (report) => reports.push(report),
    });
    await sink.begin(fixture.descriptor);
    const clock = vi.spyOn(performance, "now");
    try {
      let now = 0;
      for await (const chunk of fixture.chunks()) {
        if (chunk.metric === "spectral-centroid") continue;
        clock.mockReturnValue(now);
        await sink.append(chunk);
        now += 1500;
      }
    } finally {
      clock.mockRestore();
    }
    expect(reports.length).toBeGreaterThanOrEqual(3);
    for (const report of reports) {
      expect(report.measured).toBeDefined();
      expect(report.snapshot.gaps).toEqual(["spectral-centroid:unavailable"]);
    }
  });

  it("waits independently for a post-boundary record or explicit gap on each track", async () => {
    const options = {
      seconds: 4,
      startBeat: 8,
      requestedMetrics: ["level", "mel-bands", "pitch"] as const,
      recordsPerChunk: 16,
    };
    const first = await createSyntheticMetricRecordStreamFixture(options);
    const second = await createSyntheticMetricRecordStreamFixture({
      ...options,
      ownership: { ...first.descriptor.ownership, listenerId: "second" },
      gaps: [
        { metric: "pitch", firstIndex: 46, count: 2, reason: "sequence-gap" },
      ],
    });
    const reports: MonitoringBarReport[] = [];
    const observers = new Map<
      string,
      MonitoringObserver<MonitoringBarFeatures>
    >();
    const sink = createMonitoringStreamSink({
      source,
      alignment,
      observer: (id) => observers.get(id),
      onBar: (report) => reports.push(report),
    });
    const delayed: MetricRecordChunk[] = [];
    for (const fixture of [first, second]) {
      const id = fixture.descriptor.ownership.listenerId;
      observers.set(
        id,
        new MonitoringObserver({
          distance: monitoringBarDistance,
          maxWindowBars: 8,
          matchThreshold: SYNTHETIC_MATCH_THRESHOLD,
        }),
      );
      await sink.begin(fixture.descriptor);
      for await (const chunk of fixture.chunks()) {
        // Level slot 15 ends exactly on the boundary but cannot seal it.
        if (chunk.slotOffset >= (chunk.metric === "level" ? 32 : 48)) continue;
        if (
          fixture === first
            ? chunk.metric === "level" && chunk.slotOffset === 16
            : chunk.metric === "pitch" && chunk.slotOffset === 32
        )
          delayed.push(chunk);
        else await sink.append(chunk);
      }
    }
    expect(reports).toHaveLength(0);
    await sink.append(delayed[1]!);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      listenerId: "second",
      bar: 3,
      snapshot: { gaps: ["pitch:sequence-gap"] },
    });
    await sink.append(delayed[0]!);
    expect(reports.map((r) => r.listenerId)).toEqual([
      "second",
      first.descriptor.ownership.listenerId,
    ]);
  });

  it("projects the same attack totals, grids and unavailable baselines for preview and decisions", async () => {
    const reports = await run();
    const report = reports[1]!;
    const rows = [
      projectionRow(["attack-activity-grid/v1"], 2),
      projectionRow(["attack-positions"]),
      projectionRow(["correlation-grid/v1"]),
    ];
    rows[0]!.compare = ["baseline"];
    const preview = formatStateProjection(report, rows);
    expect(projectionPreviews([report], rows)).toMatchObject([
      { id: report.snapshot.id, bar: report.bar, text: preview },
    ]);
    expect(preview).toMatch(
      /Attack count: \d+ → 1\n {2}vs prior 2-bar mean: \?/,
    );
    expect(preview).toMatch(/Attack positions \(sixteenths\): [1-4]/);
    expect(preview).toContain(
      "[Stereo image]\nLeft/right channel correlation:",
    );
    expect(preview).not.toContain("[Volume]");
    expect(
      decisionState(
        {
          inputs: [],
          historyBars: 4,
          events: [],
          trigger: "bar",
          stateProjection: rows,
        },
        report,
        null,
        0,
        [],
      ),
    ).toContain(preview);
    const beats = formatStateProjection(report, [
      { ...projectionRow(["attack-activity-grid/v1"]), resolution: "beat" },
    ]);
    expect(beats.split(": ")[1]!.split(" ").sort()).toEqual([
      "0",
      "0",
      "0",
      "1",
    ]);
  });

  it("keeps finite and streamed bar evidence identical across chunk boundaries", async () => {
    const finite: MonitoringBarFeatures[] = [];
    const a = await run({ pitchGap: true, silentBar: 4, finite });
    const b = await run({ pitchGap: true, silentBar: 4, recordsPerChunk: 20 });
    expect(
      b[1]!.snapshot.projection.current["attack-activity-grid/v1"],
    ).toEqual([1 / 16]);
    const rows = finite.map((r) => listeningRow(r.features));
    for (const [i, report] of b.entries()) {
      const { snapshot } = report;
      expect(report.measured!.features).toEqual(finite[i]!.features);
      if (i > 0)
        expect(
          compareListeningFeatures(
            report.measured!.features[1]!,
            b[i - 1]!.measured!.features[1]!,
          ),
        ).toEqual(
          compareListeningFeatures(
            finite[i]!.features[1]!,
            finite[i - 1]!.features[1]!,
          ),
        );
      expect(snapshot.projection.current).toEqual(rows[i]);
      expect(snapshot.projection.statistics).toEqual(
        listeningWindows(rows[i]!, rows.slice(0, i)).statistics,
      );
      expect(snapshot.projection.quality).toEqual(
        a[i]!.snapshot.projection.quality,
      );
      expect(snapshot.projection.history).toHaveLength(Math.min(8, i + 1));
      expect(Object.isFrozen(report.measured!.features[0]!.values)).toBe(true);
      expect(snapshot.sequence).toBe(i + 1);
      expect(snapshot.publishedAt).toBeGreaterThanOrEqual(snapshot.sealedAt);
    }
    expect(
      b[8]!.snapshot.projection.deviations["level-grid/v1"]![8]![0],
    ).not.toBeNull();
    expect(
      b[7]!.snapshot.projection.deviations["level-grid/v1"]![8]![0],
    ).toBeNull();
  });

  it("retains other measurements but resets comparisons on a mel gap", async () => {
    const reports = await run({ melGap: true });
    const i = reports.findIndex((r) => !r.measured);
    expect(i).toBeGreaterThanOrEqual(0);
    const interrupted = reports[i]!.snapshot;
    expect(interrupted.state).toBe("uncertain");
    expect(interrupted.projection.current["level-grid/v1"]![0]).not.toBeNull();
    expect(interrupted.gaps).toContain("mel-bands:sequence-gap");
    expect(reports[i + 1]!.snapshot.projection.history).toHaveLength(1);
  });

  it("separates trailing statistics, prior baselines, signed runs and expected phase", () => {
    const result = listeningWindows(
      { level: [4, 0] },
      [{ level: [1, null] }, { level: [2, 0] }, { level: [3, 0] }],
      { level: [5, null] },
    );
    expect(result.statistics.level![4]![0]).toEqual({
      count: 4,
      min: 1,
      max: 4,
      mean: 2.5,
      variance: 1.25,
    });
    expect(result.statistics.level![4]![1]).toMatchObject({
      count: 3,
      variance: 0,
    });
    expect(result.trends.level).toEqual([
      { delta: 1, run: 3 },
      { delta: 0, run: 0 },
    ]);
    expect(result.deviations.level![2]).toEqual([1.5, 0]);
    expect(result.expectedDelta.level).toEqual([-1, null]);
  });
  it.each([false, true])(
    "retains extractive features without changing pattern detection (pitch gap: %s)",
    async (pitchGap) => {
      expect.hasAssertions();
      await run({
        pitchGap,
        checkBar(bar, expected) {
          expect(bar.features).toHaveLength(26);
          expect(bar.features).toEqual(expected);
          const analyzer = bar.features.filter((f) =>
            /^(pitch|flatness|spread|rolloff)-/.test(f.type),
          );
          expect(analyzer.filter((f) => f.status === "ready")).toHaveLength(8);
          const pitch = analyzer.find((f) => f.type === "pitch-grid/v1")!;
          expect(pitch.values?.slice(0, 2)).toEqual([69, 57]);
          expect(pitch.values?.includes(null)).toBe(pitchGap);
        },
      });
    },
  );

  it("accepts a full-length pass at a common tempo", async () => {
    // 600 s at 120 BPM is 300 bars, over the 2000-cell feature grid.
    expect(monitoringPassBars(120, 4, 256)).toBeGreaterThan(256);
    const bars = 256;
    const fixture = await createSyntheticMetricRecordStreamFixture({
      seconds: bars * 2 + 0.25,
      requestedMetrics: ["level"],
      recordsPerChunk: 128,
    });
    const sealed: number[] = [];
    const observer = new MonitoringObserver<MonitoringBarFeatures>({
      distance: monitoringBarDistance,
      maxWindowBars: 8,
      matchThreshold: SYNTHETIC_MATCH_THRESHOLD,
    });
    const sink = createMonitoringStreamSink({
      source,
      alignment: { ...alignment, barOriginBeat: 0.5 },
      observer: () => observer,
      onBar: (report) => sealed.push(report.bar),
    });
    await sink.begin(fixture.descriptor);
    for await (const chunk of fixture.chunks()) await sink.append(chunk);
    await sink.finalize(fixture.manifest);
    expect(sealed).toEqual(Array.from({ length: bars }, (_, i) => i + 1));
  });

  it.each([{}, { pitchGap: true }, { unavailable: true }])(
    "seals bars and detects the pattern change with %j",
    async (options) => {
      const reports = await run(options);
      expect(reports[0]!.measured?.segment.startBeat).toBe(0);
      expect(reports[0]!.episodes).toEqual([]);
      expect(reports[6]!.measured?.segment.startBeat).toBe(24);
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
    },
  );

  it("derives every feature once per bar and summarizes the held pattern", async () => {
    const heard: { kind: string; bars: MonitoringBarFeatures[] }[] = [];
    await run({
      onBar: (report, observer) => {
        if (report.bar === 2) {
          const lanes = monitoringPatternBar(observer.pattern[0]!);
          expect(lanes.pitch).toContain(0.818);
          expect(lanes.rhythm[0]).toBe(1);
          expect(lanes.energy.some((v) => v !== null && v >= 0 && v <= 1)).toBe(
            true,
          );
        }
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

  it("projects the first raw bar before a repeat, without inventing missing pitch", async () => {
    const reports = await run({ unavailable: true });
    const first = reports[0]!;
    const raw = (feature: "level-grid/v1" | "pitch-grid/v1") =>
      decisionState(
        {
          trigger: "bar",
          events: [],
          inputs: [
            { source: "current", feature, channel: "left", format: "values" },
          ],
          historyBars: 1,
        },
        first,
        null,
        0,
        [],
      );
    const levels = first.measured!.features.find(
      (f) => f.type === "level-grid/v1",
    )!.values!;
    const left = levels
      .filter((_, i) => i % 2 === 0)
      .map((v) => Number(v!.toPrecision(4)));
    expect(left).toHaveLength(16);
    expect(raw("level-grid/v1")).toContain(
      `monitor ${first.listenerId}; ? = unavailable\ncurrent level-grid left values linear-amplitude: ${left.join(" ")}`,
    );
    expect(raw("pitch-grid/v1")).toMatch(
      /current pitch-grid left values .*: \?$/,
    );
    expect(first.memory.recent.map(({ bar }) => bar)).toEqual([1]);
    expect(reports[2]!.memory.reference?.expected.features).toBe(
      reports[1]!.measured,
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
