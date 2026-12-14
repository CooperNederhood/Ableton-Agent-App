import { describe, expect, it } from "vitest";
import { createSyntheticMetricListeningObservation } from "./testing.js";
import { MEL_BAND_PROFILE } from "./mel-band-profile.js";
import { melBandTimelineSchema } from "./mel-band-timeline.js";
import { PITCH_PROFILE, SPECTRAL_SHAPE_PROFILE } from "./analyzer-profile.js";
import {
  classifyPitchEstimate,
  pitchTimelineSchema,
  spectralShapeTimelineSchema,
} from "./analyzer-timeline.js";
import {
  LISTENING_FEATURE_DEFINITIONS,
  LISTENING_FEATURE_LIMITS,
  compareListeningFeatures,
  deriveStereoMetrics,
  extractListeningFeature,
  extractListeningFeatures,
  listeningFeatureSchema,
  listeningFeatureTypeSchema,
  type ListeningFeatureRange,
} from "./listening-features.js";

function healthy() {
  const observation = createSyntheticMetricListeningObservation({
    tempoBpm: 351.5625,
    endBeat: 1,
    startSample: 0,
  });
  for (const r of observation.metrics.level.records) r.crossMean = 0;
  for (const r of observation.metrics.attacks.records)
    r.channels = [{ events: [] }, { events: [] }];
  for (const r of observation.metrics["spectral-centroid"].records)
    r.stereoBands = [
      { leftEnergy: 1, rightEnergy: 1, crossEnergy: 0 },
      { leftEnergy: 0, rightEnergy: 0, crossEnergy: 0 },
      { leftEnergy: 0, rightEnergy: 0, crossEnergy: 0 },
    ];
  observation.metrics["mel-bands"] = melBandTimelineSchema.parse({
    schema: "mel-band-timeline/v1",
    status: "complete",
    sampleRate: 48000,
    profile: MEL_BAND_PROFILE,
    sourceSupport: observation.sourceCoverage,
    expectedRecords: 4,
    gaps: [],
    frames: Array.from({ length: 4 }, (_, index) => ({
      index,
      support: { startSample: index * 2048, endSample: (index + 1) * 2048 },
      magnitudes: [
        Array.from({ length: 24 }, () => index + 1),
        Array.from({ length: 24 }, () => 2 * (index + 1)),
      ],
    })),
  });
  const analyzer = {
    status: "complete",
    sampleRate: 48000,
    sourceSupport: observation.sourceCoverage,
    expectedRecords: 4,
    trailingSupport: null,
    gaps: [],
  };
  observation.metrics.pitch = pitchTimelineSchema.parse({
    ...analyzer,
    schema: "pitch-timeline/v1",
    profile: PITCH_PROFILE,
    frames: Array.from({ length: 4 }, (_, index) => ({
      index,
      support: { startSample: index * 2048, endSample: (index + 1) * 2048 },
      channels: [
        classifyPitchEstimate(440, 0.99),
        classifyPitchEstimate(880, 0.95),
      ],
    })),
  });
  observation.metrics["spectral-shape"] = spectralShapeTimelineSchema.parse({
    ...analyzer,
    schema: "spectral-shape-timeline/v1",
    profile: SPECTRAL_SHAPE_PROFILE,
    frames: Array.from({ length: 4 }, (_, index) => ({
      index,
      support: { startSample: index * 2048, endSample: (index + 1) * 2048 },
      channels: [0, 1].map(() => ({
        state: "valid",
        flatnessDb: -20,
        spreadHz: 500,
        rolloffHz: 1000,
      })),
    })),
  });
  const range: ListeningFeatureRange = {
    ...observation.geometry,
    grid: {
      meter: { numerator: 4, denominator: 4 },
      phaseBeats: 0,
      cells: observation.geometry.rows,
    },
  };
  return { observation, range };
}

function melCapture(endBeat: number, measure = 0) {
  const observation = createSyntheticMetricListeningObservation({
    tempoBpm: 128,
    endBeat,
    startSample: 64,
  });
  const { startSample, endSample } = observation.geometry;
  const count = Math.floor((endSample - startSample) / 2048);
  observation.metrics["mel-bands"] = melBandTimelineSchema.parse({
    schema: "mel-band-timeline/v1",
    status: "complete",
    sampleRate: 48000,
    profile: MEL_BAND_PROFILE,
    sourceSupport: observation.sourceCoverage,
    expectedRecords: count,
    gaps: [],
    frames: Array.from({ length: count }, (_, index) => ({
      index,
      support: {
        startSample: startSample + index * 2048,
        endSample: startSample + (index + 1) * 2048,
      },
      magnitudes: [
        Array.from({ length: 24 }, (_, band) => band + 1),
        Array.from({ length: 24 }, (_, band) => 2 * (band + 1)),
      ],
    })),
  });
  const cells = observation.geometry.rows.slice(
    measure * 16,
    (measure + 1) * 16,
  );
  const range: ListeningFeatureRange = {
    startBeat: cells[0]!.startBeat,
    endBeat: cells.at(-1)!.endBeat,
    startSample: cells[0]!.startSample,
    endSample: cells.at(-1)!.endSample,
    grid: {
      meter: { numerator: 4, denominator: 4 },
      phaseBeats: 0,
      cells,
    },
  };
  return extractListeningFeature("mel-grid/v1", observation, range);
}

describe("stored listening feature arithmetic", () => {
  it.each([
    ["different analysis phase", 1],
    ["different capture-edge mask", 0],
  ] as const)(
    "compares a separately captured bar with an Arrangement bar despite %s",
    (_reason, measure) => {
      const clip = melCapture(4);
      const arrangement = melCapture(8, measure);
      const before = structuredClone([clip, arrangement]);
      expect(
        measure === 1
          ? clip.profileKey !== arrangement.profileKey
          : clip.grid!.cells.at(-1)!.reason !==
              arrangement.grid!.cells.at(-1)!.reason,
      ).toBe(true);
      const result = compareListeningFeatures(clip, arrangement);
      expect(result).toMatchObject({
        status: "comparable",
        coverage: {
          policy: "shared-valid-musical-cells",
          comparedValues: 15 * 48,
          totalValues: 16 * 48,
        },
      });
      if (result.status === "comparable")
        expect(result.distance).toBeCloseTo(0, 12);
      expect(compareListeningFeatures(arrangement, clip)).toEqual(result);
      expect([clip, arrangement]).toEqual(before);
    },
  );

  it("does not mistake identical level envelopes for identical spectral content", () => {
    const { observation, range } = healthy();
    const differentTimbre = structuredClone(observation);
    differentTimbre.metrics["mel-bands"] = melBandTimelineSchema.parse({
      ...observation.metrics["mel-bands"],
      frames: observation.metrics["mel-bands"]!.frames.map((frame) => ({
        ...frame,
        magnitudes: frame.magnitudes.map((channel) =>
          channel.map((value, band) => value * (band + 1)),
        ),
      })),
    });
    const compare = (type: "level-grid/v1" | "mel-grid/v1") =>
      compareListeningFeatures(
        extractListeningFeature(type, observation, range),
        extractListeningFeature(type, differentTimbre, range),
      );
    expect(compare("level-grid/v1")).toMatchObject({
      status: "comparable",
      distance: 0,
    });
    const spectral = compare("mel-grid/v1");
    expect(spectral.status).toBe("comparable");
    if (spectral.status === "comparable")
      expect(spectral.distance).toBeGreaterThan(0.01);
  });

  it("still rejects different algorithms, rates, units, meters and musical extents", () => {
    const clip = melCapture(4);
    for (const profileKey of [
      "different-settings",
      JSON.stringify({
        profile: "mel-band-profile/v2",
        sampleRate: 48000,
        phaseSamples: 112,
      }),
      JSON.stringify({
        profile: "mel-band-profile/v1",
        sampleRate: 44100,
        phaseSamples: 112,
      }),
    ])
      expect(
        compareListeningFeatures(clip, { ...clip, profileKey }),
      ).toMatchObject({
        status: "not-comparable",
        reason: "incompatible-profile",
      });
    expect(() =>
      compareListeningFeatures(clip, { ...clip, units: "Hz" }),
    ).toThrow();
    expect(
      compareListeningFeatures(clip, {
        ...clip,
        grid: { ...clip.grid!, meter: { numerator: 3, denominator: 4 } },
      }),
    ).toMatchObject({ reason: "incompatible-grid" });
    expect(
      compareListeningFeatures(clip, {
        ...clip,
        grid: { ...clip.grid!, phaseBeats: 0.25 },
      }),
    ).toMatchObject({ reason: "incompatible-grid" });
    const { observation, range } = healthy();
    const short = {
      ...range,
      endBeat: 0.5,
      endSample: range.grid!.cells[1]!.endSample,
      grid: { ...range.grid!, cells: range.grid!.cells.slice(0, 2) },
    };
    expect(
      compareListeningFeatures(
        extractListeningFeature("level-grid/v1", observation, range),
        extractListeningFeature("level-grid/v1", observation, short),
      ),
    ).toMatchObject({ reason: "incompatible-grid" });
    expect(
      compareListeningFeatures(
        extractListeningFeature("level-grid/v1", observation, range),
        extractListeningFeature("mel-grid/v1", observation, range),
      ),
    ).toMatchObject({ reason: "incompatible-type" });
  });

  it("does not turn a zero-norm shared subset into a perfect normalized match", () => {
    const { observation, range } = healthy();
    const base = extractListeningFeature("mel-grid/v1", observation, range);
    const masked = (missing: number, nonzero: number) =>
      listeningFeatureSchema.parse({
        ...base,
        coveredSamples: 6144,
        support:
          missing === 0
            ? [[2048, 8192]]
            : [
                [0, 2048],
                [4096, 8192],
              ],
        values: base.values!.map((_, index) =>
          Math.floor(index / 48) === missing
            ? null
            : index === nonzero * 48
              ? 1
              : 0,
        ),
        grid: {
          ...base.grid!,
          cells: base.grid!.cells.map((cell, index) => ({
            ...cell,
            coveredSamples: index === missing ? 0 : cell.expectedSamples,
            reason: index === missing ? "insufficient-support" : null,
          })),
        },
      });
    expect(compareListeningFeatures(masked(0, 1), masked(1, 0))).toMatchObject({
      status: "not-comparable",
      reason: "unavailable",
    });
  });

  it("extracts every healthy feature with one canonical distance each and no source mutation", () => {
    const { observation, range } = healthy();
    const before = JSON.stringify(observation);
    const features = extractListeningFeatures(observation, range);
    expect(features.map((f) => f.type)).toEqual(
      listeningFeatureTypeSchema.options,
    );
    for (const feature of features) {
      expect(feature.status, feature.type).toBe("ready");
      const definition = LISTENING_FEATURE_DEFINITIONS.find(
        (d) => d.type === feature.type,
      )!;
      expect(feature.values).toHaveLength(
        definition.dimensions * (definition.grid ? 4 : 1),
      );
      expect(compareListeningFeatures(feature, feature)).toMatchObject({
        status: "comparable",
        distance: 0,
        distanceDefinition: definition.distanceDefinition,
      });
    }
    expect(JSON.stringify(observation)).toBe(before);
  });

  it("owns golden absolute, RMS and Euclidean arithmetic without blending units", () => {
    const { observation, range } = healthy();
    for (const definition of LISTENING_FEATURE_DEFINITIONS.filter(
      (definition) =>
        definition.profile !== "pitch-profile/v1" &&
        definition.profile !== "spectral-shape-profile/v1",
    )) {
      const source = extractListeningFeature(
        definition.type,
        observation,
        range,
      );
      const normalized = definition.normalization === "joint-l2";
      const step = definition.distanceDefinition === "rms-ratio/v1" ? 1 : 2;
      const left = listeningFeatureSchema.parse({
        ...source,
        values: source.values!.map((_, index) =>
          normalized && index === 0 ? 1 : 0,
        ),
      });
      const right = listeningFeatureSchema.parse({
        ...source,
        values: source.values!.map((_, index) =>
          normalized ? (index === 1 ? 1 : 0) : step,
        ),
      });
      const sum = normalized ? 2 : source.values!.length * step ** 2;
      const distance = Math.sqrt(
        definition.distanceDefinition.startsWith("rms-")
          ? sum / source.values!.length
          : sum,
      );
      expect(compareListeningFeatures(left, right)).toMatchObject({
        status: "comparable",
        distance,
      });
    }
    const features = extractListeningFeatures(observation, range);
    expect(compareListeningFeatures(features[0]!, features[1]!)).toMatchObject({
      reason: "incompatible-type",
    });
    const changed = listeningFeatureSchema.parse({
      ...features[1],
      profileKey: "different-settings",
    });
    expect(compareListeningFeatures(features[1]!, changed)).toMatchObject({
      reason: "incompatible-profile",
    });
    const meter = listeningFeatureSchema.parse({
      ...features[1],
      grid: { ...features[1]!.grid, meter: { numerator: 3, denominator: 4 } },
    });
    expect(compareListeningFeatures(features[1]!, meter)).toMatchObject({
      reason: "incompatible-grid",
    });
  });

  it("keeps all summary families available without alignment but never fabricates a grid", () => {
    const { observation } = healthy();
    for (const feature of extractListeningFeatures(observation)) {
      const definition = LISTENING_FEATURE_DEFINITIONS.find(
        (d) => d.type === feature.type,
      )!;
      expect(feature.status).toBe(definition.grid ? "unavailable" : "ready");
      if (definition.grid) expect(feature.reason).toBe("missing-alignment");
      expect(feature.grid).toBeNull();
    }
  });

  it("weights RMS by complete sample energy and rejects splitting coarse records", () => {
    const { observation, range } = healthy();
    observation.metrics.level.records = [
      {
        index: 0,
        support: { startSample: 0, endSample: 512 },
        peak: [4, 4],
        rms: [2, 4],
        crossMean: 8,
      },
      {
        index: 1,
        support: { startSample: 512, endSample: 2048 },
        peak: [4, 4],
        rms: [4, 2],
        crossMean: -8,
      },
    ];
    const first = {
      ...range,
      endBeat: 0.25,
      endSample: 2048,
      grid: { ...range.grid!, cells: [range.grid!.cells[0]!] },
    };
    const feature = extractListeningFeature(
      "level-grid/v1",
      observation,
      first,
    );
    expect(feature.values).toEqual([Math.sqrt(13), Math.sqrt(7)]);
    expect(
      extractListeningFeature("balance-grid/v1", observation, first).values,
    ).toEqual([-0.3]);
    expect(
      extractListeningFeature("mid-side-grid/v1", observation, first).values,
    ).toEqual([3, 7]);
    expect(
      extractListeningFeature("correlation-grid/v1", observation, first).values,
    ).toEqual([-4 / Math.sqrt(91)]);
    expect(
      extractListeningFeature("side-share-grid/v1", observation, first).values,
    ).toEqual([0.7]);
    const cut = {
      ...first,
      endBeat: 0.125,
      endSample: 1024,
      grid: {
        ...first.grid,
        cells: [
          { startBeat: 0, endBeat: 0.125, startSample: 0, endSample: 1024 },
        ],
      },
    };
    expect(
      extractListeningFeature("level-grid/v1", observation, cut),
    ).toMatchObject({
      status: "unavailable",
      reason: "straddling-level-record",
      values: null,
    });
    expect(
      extractListeningFeature("peak-summary/v1", observation, cut),
    ).toMatchObject({ reason: "straddling-level-record" });
  });

  it("distinguishes mono, opposite polarity, decorrelation and measured silence", () => {
    const { observation, range } = healthy();
    const records = observation.metrics.level.records;
    records[0]!.crossMean = 0.25 ** 2;
    records[1]!.crossMean = -(0.25 ** 2);
    records[3]!.rms = [0, 0];
    const correlation = extractListeningFeature(
      "correlation-grid/v1",
      observation,
      range,
    );
    expect(correlation.values).toEqual([1, -1, 0, null]);
    expect(correlation.grid!.cells[3]!.reason).toBe("silence");
    expect(
      extractListeningFeature("mid-side-grid/v1", observation, range).values,
    ).toEqual([0.0625, 0, 0, 0.0625, 0.03125, 0.03125, 0, 0]);
    expect(
      extractListeningFeature("mono-loss-grid/v1", observation, range).values,
    ).toEqual([0, 1, 0.5, null]);
    expect(deriveStereoMetrics(4, 1, 2)).toMatchObject({
      balance: -0.6,
      correlation: 1,
      sideShare: 0.1,
    });
  });

  it.each([44100, 48000] as const)(
    "retains signed swaps and distinguishes one-sided power from missing products at %i Hz",
    (sampleRate) => {
      const observation = createSyntheticMetricListeningObservation({
        sampleRate,
      });
      const range = {
        ...observation.geometry,
        grid: {
          meter: { numerator: 4, denominator: 4 },
          phaseBeats: 0,
          cells: observation.geometry.rows,
        },
      };
      const records = observation.metrics.level.records;
      records[0]!.rms = [0.25, 0];
      records[1]!.rms = [0, 0.25];
      records[0]!.crossMean = records[1]!.crossMean = records[2]!.crossMean = 0;
      delete records[3]!.crossMean;
      expect(
        extractListeningFeature("balance-grid/v1", observation, range).values,
      ).toEqual([-1, 1, 0, 0]);
      expect(
        extractListeningFeature("side-share-grid/v1", observation, range)
          .values,
      ).toEqual([0.5, 0.5, 0.5, null]);
      const correlation = extractListeningFeature(
        "correlation-grid/v1",
        observation,
        range,
      );
      expect(correlation.values).toEqual([null, null, 0, null]);
      expect(correlation.grid!.cells.map((cell) => cell.reason)).toEqual([
        "zero-denominator",
        "zero-denominator",
        null,
        "insufficient-support",
      ]);
      expect(correlation.support).toEqual([
        [0, records[3]!.support.startSample - range.startSample],
      ]);
    },
  );

  it("pools real FFT cross-power within each band and never substitutes mel data for missing products", () => {
    const { observation, range } = healthy();
    const records = observation.metrics["spectral-centroid"].records;
    records[0]!.support.endSample = records[1]!.support.startSample = 512;
    records[0]!.stereoBands = [
      { leftEnergy: 4, rightEnergy: 4, crossEnergy: 4 },
      { leftEnergy: 2, rightEnergy: 0, crossEnergy: 0 },
      { leftEnergy: 0, rightEnergy: 4, crossEnergy: 0 },
    ];
    records[1]!.stereoBands = [
      { leftEnergy: 4, rightEnergy: 4, crossEnergy: -4 },
      { leftEnergy: 2, rightEnergy: 0, crossEnergy: 0 },
      { leftEnergy: 0, rightEnergy: 4, crossEnergy: 0 },
    ];
    delete records[2]!.stereoBands;
    const bands = extractListeningFeature(
      "stereo-bands-grid/v1",
      observation,
      range,
    );
    expect(bands.values!.slice(0, 12)).toEqual([
      4, 4, 1, 3, 2, 0, 0.5, 0.5, 0, 4, 1, 1,
    ]);
    expect(bands.values!.slice(24, 36)).toEqual(Array(12).fill(null));
    expect(bands.grid!.cells[2]!.reason).toBe("insufficient-support");
  });

  it("projects spectral windows by overlap and distinguishes silent centroid from measured zero energy", () => {
    const { observation, range } = healthy();
    observation.metrics["spectral-centroid"].records[0]!.spectralEnergy = 10;
    const cut = { ...range, startSample: 1024, startBeat: 0.125 };
    const energy = extractListeningFeature(
      "spectral-energy-summary/v1",
      observation,
      cut,
    );
    expect(energy.values![0]).toBeCloseTo((10 * 1024 + 2 * 6144) / 7168);
    const first = observation.metrics["spectral-centroid"].records[0]!;
    first.spectralEnergy = 0;
    first.centroidHz = null;
    expect(
      extractListeningFeature("centroid-grid/v1", observation, range),
    ).toMatchObject({
      status: "ready",
      values: [null, 500, 500, 500],
      grid: {
        cells: [
          { reason: "undefined-descriptor" },
          { reason: null },
          { reason: null },
          { reason: null },
        ],
      },
    });
    for (const record of observation.metrics["spectral-centroid"].records)
      record.spectralEnergy = 0;
    expect(
      extractListeningFeature("spectral-energy-summary/v1", observation, range),
    ).toMatchObject({ status: "ready", values: [0] });
  });

  it("assigns detector endpoints once, including final endpoints, and requires complete coverage for event-free zeros", () => {
    const { observation, range } = healthy();
    observation.metrics.attacks.records[0]!.events = [
      { sample: 4800, strength: 8 },
    ];
    observation.metrics.attacks.records[1]!.events = [
      { sample: 8192, strength: 12 },
    ];
    const [first, last] = observation.metrics.attacks.records;
    first!.channels = [
      { events: first!.events },
      { events: [{ sample: 4800, strength: 7 }] },
    ];
    last!.channels = [{ events: [] }, { events: last!.events }];
    expect(
      extractListeningFeature(
        "channel-attack-activity-grid/v1",
        observation,
        range,
      ).values,
    ).toEqual([0, 0, 0, 0, 1, 1, 0, 1]);
    expect(
      extractListeningFeature(
        "channel-attack-strength-grid/v1",
        observation,
        range,
      ).values,
    ).toEqual([0, 0, 0, 0, 8, 7, 0, 12]);
    delete first!.channels;
    expect(
      extractListeningFeature(
        "channel-attack-activity-grid/v1",
        observation,
        range,
      ).values,
    ).toEqual([null, null, null, null, null, null, 0, 1]);
    expect(
      extractListeningFeature("attack-activity-grid/v1", observation, range)
        .values,
    ).toEqual([0, 0, 1, 1]);
    expect(
      extractListeningFeature("attack-strength-grid/v1", observation, range)
        .values,
    ).toEqual([0, 0, 8, 12]);
    observation.metrics.attacks.records.shift();
    expect(
      extractListeningFeature("attack-activity-grid/v1", observation, range),
    ).toMatchObject({
      status: "ready",
      values: [null, null, null, 1],
    });
  });

  it("compares shared defined cells, never fills gaps with zeros and rejects wholly undefined vectors", () => {
    const { observation, range } = healthy();
    observation.metrics["spectral-centroid"].records[0]!.centroidHz = null;
    observation.metrics["spectral-centroid"].records[0]!.spectralEnergy = 0;
    const first = extractListeningFeature(
      "centroid-grid/v1",
      observation,
      range,
    );
    const shifted = listeningFeatureSchema.parse({
      ...first,
      values: [null, 503, 503, 503],
    });
    expect(compareListeningFeatures(first, shifted)).toMatchObject({
      status: "comparable",
      distance: 3,
    });
    const differentMask = listeningFeatureSchema.parse({
      ...first,
      values: [500, null, 500, 500],
      grid: {
        ...first.grid,
        cells: first.grid!.cells.map((cell, index) => ({
          ...cell,
          reason: index === 1 ? "undefined-descriptor" : null,
        })),
      },
    });
    expect(compareListeningFeatures(first, differentMask)).toMatchObject({
      status: "comparable",
      distance: 0,
      coverage: { comparedValues: 2, totalValues: 4 },
    });
    const disjoint = listeningFeatureSchema.parse({
      ...first,
      values: [500, null, null, null],
      grid: {
        ...first.grid,
        cells: first.grid!.cells.map((cell, index) => ({
          ...cell,
          reason: index === 0 ? null : "undefined-descriptor",
        })),
      },
    });
    expect(compareListeningFeatures(first, disjoint)).toMatchObject({
      status: "not-comparable",
      reason: "insufficient-support",
    });
    for (const record of observation.metrics["spectral-centroid"].records) {
      record.centroidHz = null;
      record.spectralEnergy = 0;
    }
    const undefinedFeature = extractListeningFeature(
      "centroid-grid/v1",
      observation,
      range,
    );
    expect(undefinedFeature).toMatchObject({
      status: "unavailable",
      reason: "undefined-descriptor",
      values: null,
    });
    expect(compareListeningFeatures(first, undefinedFeature)).toMatchObject({
      status: "not-comparable",
      reason: "unavailable",
    });
  });

  it("weights mel by overlapping support, normalizes jointly, and derives regions and ratios after aggregation", () => {
    const { observation, range } = healthy();
    const cut = { ...range, startBeat: 0.125, startSample: 1024 };
    const region = extractListeningFeature(
      "mel-region-summary/v1",
      observation,
      cut,
    );
    const mean = (1 * 1024 + 2 * 2048 + 3 * 2048 + 4 * 2048) / 7168;
    const counts = ["low", "mid", "high"].map(
      (name) => MEL_BAND_PROFILE.bands.filter((b) => b.region === name).length,
    );
    [
      ...counts.map((n) => n * mean),
      ...counts.map((n) => n * mean * 2),
    ].forEach((value, index) =>
      expect(region.values![index]).toBeCloseTo(value, 12),
    );
    const shape = extractListeningFeature("mel-shape/v1", observation, range);
    expect(
      shape.values!.reduce<number>((sum, v) => sum + (v ?? 0) ** 2, 0),
    ).toBeCloseTo(1);
    expect(shape.values![24]! / shape.values![0]!).toBeCloseTo(2);
    const grid = extractListeningFeature("mel-grid/v1", observation, range);
    expect(
      grid.values!.reduce<number>((sum, v) => sum + (v ?? 0) ** 2, 0),
    ).toBeCloseTo(1);
    const ratios = extractListeningFeature(
      "mel-ratio-summary/v1",
      observation,
      range,
    );
    expect(ratios.values).toEqual([
      counts[0]! / counts[1]!,
      counts[2]! / counts[1]!,
      counts[0]! / counts[1]!,
      counts[2]! / counts[1]!,
    ]);
  });

  it("separates mel zero norm, zero denominator, below-floor and absent acquisition", () => {
    const { observation, range } = healthy();
    const mel = observation.metrics["mel-bands"]!;
    const zero = (value: number) =>
      melBandTimelineSchema.parse({
        ...mel,
        frames: mel.frames.map((frame) => ({
          ...frame,
          magnitudes: [
            Array.from({ length: 24 }, () => value),
            Array.from({ length: 24 }, () => value),
          ],
        })),
      });

    observation.metrics["mel-bands"] = zero(0);
    expect(
      extractListeningFeature("mel-shape/v1", observation, range).reason,
    ).toBe("zero-norm");
    expect(
      extractListeningFeature("mel-ratio-summary/v1", observation, range)
        .reason,
    ).toBe("zero-denominator");
    expect(
      extractListeningFeature("mel-region-summary/v1", observation, range)
        .values,
    ).toEqual([0, 0, 0, 0, 0, 0]);
    observation.metrics["mel-bands"] = zero(1e-15);
    expect(
      extractListeningFeature("mel-ratio-summary/v1", observation, range)
        .reason,
    ).toBe("below-floor");
    delete observation.metrics["mel-bands"];
    expect(
      extractListeningFeature("mel-shape/v1", observation, range).reason,
    ).toBe("not-requested");
  });

  it("takes ratios of weighted band means rather than averaging frame ratios", () => {
    const { observation, range } = healthy();
    const mel = observation.metrics["mel-bands"]!;
    observation.metrics["mel-bands"] = melBandTimelineSchema.parse({
      ...mel,
      frames: mel.frames.map((frame, index) => {
        const bands = MEL_BAND_PROFILE.bands.map((band) =>
          band.region === "mid"
            ? index % 2 === 0
              ? 1
              : 9
            : band.region === "low"
              ? index % 2 === 0
                ? 10
                : 0
              : 5,
        );
        return { ...frame, magnitudes: [bands, bands] };
      }),
    });
    const low = MEL_BAND_PROFILE.bands.filter((b) => b.region === "low").length;
    const mid = MEL_BAND_PROFILE.bands.filter((b) => b.region === "mid").length;
    const ratios = extractListeningFeature(
      "mel-ratio-summary/v1",
      observation,
      range,
    );
    expect(ratios.values![0]).toBeCloseTo(low / mid);
    expect(ratios.values![0]).not.toBeCloseTo((5 * low) / mid);
  });

  it("owns boundary events in the following cell and never localizes the whole detector window there", () => {
    const observation = createSyntheticMetricListeningObservation({
      tempoBpm: 300,
      endBeat: 1,
      startSample: 0,
    });
    const range = {
      ...observation.geometry,
      grid: {
        meter: { numerator: 4, denominator: 4 },
        phaseBeats: 0,
        cells: observation.geometry.rows,
      },
    };
    observation.metrics.attacks.records[0]!.events = [
      { sample: 4800, strength: 10 },
    ];
    observation.metrics.attacks.records[1]!.events = [];
    const [first, second] = observation.metrics.attacks.records;
    first!.channels = [{ events: first!.events }, { events: [] }];
    second!.channels = [{ events: [] }, { events: [] }];
    const channels = () =>
      extractListeningFeature(
        "channel-attack-activity-grid/v1",
        observation,
        range,
      ).values;
    expect(channels()).toEqual([0, 0, 0, 0, 1, 0, 0, 0]);
    delete first!.channels;
    expect(channels()).toEqual([null, null, null, null, null, null, 0, 0]);
    expect(
      extractListeningFeature("attack-activity-grid/v1", observation, range)
        .values,
    ).toEqual([0, 0, 1, 0]);
    expect(
      extractListeningFeature("attack-strength-grid/v1", observation, range)
        .values,
    ).toEqual([0, 0, 10, 0]);
  });
  it("preserves strict summary support and renormalizes grids over shared valid cells", () => {
    const { observation, range } = healthy();
    const full = extractListeningFeature("mel-shape/v1", observation, range);
    const timeline = observation.metrics["mel-bands"]!;
    observation.metrics["mel-bands"] = melBandTimelineSchema.parse({
      ...timeline,
      status: "partial",
      frames: timeline.frames.slice(1),
      gaps: [
        {
          firstIndex: 0,
          count: 1,
          support: { startSample: 0, endSample: 2048 },
          reason: "unavailable",
        },
      ],
    });
    const partial = extractListeningFeature("mel-shape/v1", observation, range);
    expect(partial).toMatchObject({
      status: "ready",
      coveredSamples: 6144,
      support: [[2048, 8192]],
    });
    expect(compareListeningFeatures(full, partial)).toMatchObject({
      reason: "incompatible-support",
    });
    const masked = extractListeningFeature("mel-grid/v1", observation, range);
    expect(masked).toMatchObject({
      status: "ready",
      supportPolicy: "matching-cell-mask",
    });
    expect(masked.values!.slice(0, 48)).toEqual(
      Array.from({ length: 48 }, () => null),
    );
    expect(compareListeningFeatures(masked, masked)).toMatchObject({
      status: "comparable",
      distance: 0,
    });
    expect(
      compareListeningFeatures(
        extractListeningFeature("mel-grid/v1", healthy().observation, range),
        masked,
      ),
    ).toMatchObject({
      status: "comparable",
      coverage: {
        policy: "shared-valid-musical-cells",
        comparedValues: 3 * 48,
        totalValues: 4 * 48,
      },
    });
  });

  it("proves the largest encoded fixed-registry vectors fit per-feature and batch ceilings", () => {
    const cells = Array.from({ length: 2000 }, (_, index) => ({
      startBeat: index / 4,
      endBeat: (index + 1) / 4,
      expectedSamples: 720,
      coveredSamples: 720,
      reason: null,
    }));
    const features = LISTENING_FEATURE_DEFINITIONS.map((definition) => {
      const length = definition.dimensions * (definition.grid ? 2000 : 1);
      const channelAware =
        definition.profile === "pitch-profile/v1" ||
        definition.profile === "spectral-shape-profile/v1";
      return listeningFeatureSchema.parse({
        type: definition.type,
        distanceDefinition: definition.distanceDefinition,
        units: definition.units,
        distanceUnits: definition.distanceUnits,
        profile: definition.profile,
        profileKey: "bounded-contract-example",
        status: "ready",
        reason: null,
        values: Array.from({ length }, () =>
          definition.normalization === "joint-l2"
            ? 1 / Math.sqrt(length)
            : definition.type === "pitch-grid/v1"
              ? 69
              : definition.type === "flatness-summary/v1"
                ? -20
                : 1,
        ),
        expectedSamples: 1440000,
        coveredSamples: 1440000,
        durationSeconds: 30,
        sampleRate: 48000,
        normalization: definition.normalization,
        supportPolicy: definition.grid
          ? "matching-cell-mask"
          : definition.type === "peak-summary/v1"
            ? "complete-required"
            : "retained-overlap",
        support: [[0, 1440000]],
        ...(channelAware
          ? {
              channelSupport: [[[0, 1440000]], [[0, 1440000]]],
              channelReasons: [null, null],
            }
          : {}),
        grid: definition.grid
          ? {
              stepBeats: 0.25,
              meter: { numerator: 128, denominator: 1 },
              phaseBeats: 0,
              cells: channelAware
                ? cells.map((cell) => ({
                    ...cell,
                    channelCoveredSamples: [720, 720],
                    channelReasons: [null, null],
                  }))
                : cells,
            }
          : null,
        limitations: definition.limitations,
      });
    });
    for (const feature of features) {
      expect(Buffer.byteLength(JSON.stringify(feature))).toBeLessThan(
        LISTENING_FEATURE_LIMITS.featureBytes,
      );
    }
    expect(Buffer.byteLength(JSON.stringify(features))).toBeLessThan(
      LISTENING_FEATURE_LIMITS.batchBytes,
    );
  });
});
