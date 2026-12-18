import { describe, expect, it } from "vitest";
import {
  alignPassages,
  compareAudioFeature,
  type AudioWindow,
} from "./audio-comparison.js";
import type {
  DeviceParameterSummary,
  MetricAudioObservation,
} from "@ableton-agent/protocol";
import {
  computeDeviceParameterDiffs,
  describeFlatness,
  gradeAudioObservationSimilarity,
  gradeAudioRecreation,
  gradeMidiNoteIoU,
  type MidiNoteInput,
} from "./recreation-grader.js";

function note(
  pitch: number,
  startTime: number,
  velocity = 100,
  duration = 0.25,
  mute = false,
): MidiNoteInput {
  return { pitch, startTime, duration, velocity, mute };
}

function makeMetricObs(opts: {
  melValue?: number;
  rmsValue?: number;
  centroidHz?: number;
  attackSamples?: number[];
}): MetricAudioObservation {
  const mel = opts.melValue ?? 0.5;
  const rms = opts.rmsValue ?? 0.25;
  const centroid = opts.centroidHz ?? 1200;
  const attackSamples = opts.attackSamples ?? [4410, 26460];
  const vec = Array.from({ length: 16 }, (_, idx) =>
    idx < 8 ? mel : mel * 0.25,
  ) as unknown as readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  return {
    schema: "metric-audio-observation/v1",
    geometry: {
      sampleRate: 44_100,
      startSample: 0,
      tempoBpm: 120,
      startBeat: 0,
      endBeat: 2,
    },
    sourceCoverage: { startSample: 0, endSample: 44_100 },
    metrics: {
      level: {
        status: "complete",
        expectedRecords: 2,
        gaps: [],
        limitations: [],
        algorithm: {
          name: "sample-grid-peak-rms",
          version: 1,
          units: "linear-amplitude",
        },
        records: [
          {
            index: 0,
            support: { startSample: 0, endSample: 22_050 },
            peak: [rms, rms],
            rms: [rms, rms],
          },
          {
            index: 1,
            support: { startSample: 22_050, endSample: 44_100 },
            peak: [rms, rms],
            rms: [rms, rms],
          },
        ],
      },
      "spectral-centroid": {
        status: "complete",
        expectedRecords: 2,
        gaps: [],
        limitations: [],
        algorithm: {
          name: "fft-energy-centroid",
          version: 1,
          fftSamples: 2048,
          hopSamples: 2048,
          firstFrameEndSample: 2048,
          units: "Hz",
        },
        records: [
          {
            index: 0,
            support: { startSample: 0, endSample: 22050 },
            spectralEnergy: 10,
            centroidHz: centroid,
          },
          {
            index: 1,
            support: { startSample: 22050, endSample: 44100 },
            spectralEnergy: 10,
            centroidHz: centroid,
          },
        ],
      },
      attacks: {
        status: "complete",
        expectedRecords: 1,
        gaps: [],
        limitations: [],
        algorithm: null,
        records: [
          {
            index: 0,
            support: { startSample: 0, endSample: 44_100 },
            inputLevel: { peak: [rms, rms], rms: [rms, rms] },
            events: attackSamples.map((s) => ({ sample: s, strength: 12 })),
          },
        ],
      },
      "mel-bands": {
        schema: "mel-band-timeline/v1",
        status: "complete",
        sampleRate: 44_100,
        profile: {
          name: "mel-16-log",
          version: 1,
          bandCount: 16,
          windowSamples: 2048,
          hopSamples: 2048,
          minHz: 40,
          maxHz: 18_000,
        },
        sourceSupport: { startSample: 0, endSample: 4096 },
        expectedRecords: 2,
        frames: [
          {
            index: 0,
            support: { startSample: 0, endSample: 22050 },
            magnitudes: [vec, vec],
          },
          {
            index: 1,
            support: { startSample: 22050, endSample: 44100 },
            magnitudes: [vec, vec],
          },
        ],
        gaps: [],
      },
    },
  } as unknown as MetricAudioObservation;
}

describe("gradeMidiNoteIoU", () => {
  it("returns 1.0 for identical notes within onset tolerance and ignores muted notes", () => {
    const ref = [
      note(36, 0),
      note(38, 1),
      note(42, 0.5),
      note(46, 2, 100, 0.25, true),
    ];
    const attempt = [note(36, 0.02), note(38, 0.99), note(42, 0.51)];

    const result = gradeMidiNoteIoU(ref, attempt);
    expect(result.score).toBe(1);
    expect(result.matchedCount).toBe(3);
    expect(result.missingNotes).toHaveLength(0);
    expect(result.extraNotes).toHaveLength(0);
  });

  it("computes exact IoU and reports missing and extra notes", () => {
    const ref = [note(36, 0), note(38, 1), note(42, 0.5), note(42, 1.5)];
    const attempt = [note(36, 0), note(38, 1), note(42, 0.5), note(50, 3)];

    // 3 matched, union = 4 + 4 - 3 = 5 => IoU = 0.6
    const result = gradeMidiNoteIoU(ref, attempt);
    expect(result.score).toBe(0.6);
    expect(result.matchedCount).toBe(3);
    expect(result.missingNotes).toHaveLength(1);
    expect(result.missingNotes[0]!.pitch).toBe(42);
    expect(result.extraNotes).toHaveLength(1);
    expect(result.extraNotes[0]!.pitch).toBe(50);
  });

  it("respects optional velocityTolerance", () => {
    const ref = [note(36, 0, 100), note(38, 1, 40)];
    const attempt = [note(36, 0, 105), note(38, 1, 120)];

    const withoutVel = gradeMidiNoteIoU(ref, attempt);
    expect(withoutVel.score).toBe(1);

    const withVel = gradeMidiNoteIoU(ref, attempt, { velocityTolerance: 20 });
    expect(withVel.matchedCount).toBe(1);
    expect(withVel.score).toBeCloseTo(1 / 3, 3);
  });
});

describe("describeFlatness", () => {
  const frame = (ms: number, ...values: number[]) => ({
    support: { startSample: 4800 + ms * 48, endSample: 4800 + (ms + 40) * 48 },
    channels: values.map((flatnessDb) => ({
      state: "valid" as const,
      flatnessDb,
      rolloffHz: 4000,
      spreadHz: 1200,
    })),
  });
  const base = { sampleRate: 48000, startSample: 4800 };

  it("exposes opposing phase errors hidden by equal means, including overlapping notes", () => {
    const reference = {
      ...base,
      midiTiming: {
        tempoBpm: 120,
        notes: [note(60, 0, 100, 1), note(64, 0.5), note(67, 1, 100, 1, true)],
      },
      spectralShape: [
        frame(0, -18, -22),
        frame(80, -30),
        frame(250, -20),
        frame(400, -30),
        frame(500, -40),
      ],
    };
    const attempt = {
      ...base,
      spectralShape: [
        frame(0, -10),
        frame(80, -40),
        frame(250, -10),
        frame(400, -40),
        frame(500, -40),
      ],
    };
    expect(describeFlatness(reference, attempt)).toMatchObject({
      overall: {
        differenceDb: 0,
        meanAbsoluteErrorDb: 8,
        direction: "equal mean",
      },
      phases: {
        attack: {
          pairedFrames: 2,
          referenceDb: -20,
          attemptDb: -10,
          differenceDb: 10,
          direction: "flatter",
        },
        sustain: {
          pairedFrames: 2,
          differenceDb: -10,
          direction: "more tonal",
        },
        release: { pairedFrames: 1, differenceDb: 0 },
      },
    });
  });

  it("uses only paired valid frames and never infers phases without MIDI timing", () => {
    const silent = { channels: [{ state: "silent" }] };
    const ref = { ...base, spectralShape: [silent, frame(50, -20)] };
    expect(
      describeFlatness(ref, {
        ...base,
        spectralShape: [frame(0, -30), frame(50, -22)],
      }),
    ).toMatchObject({
      overall: { pairedFrames: 1, differenceDb: -2 },
      phases: null,
    });
    expect(
      describeFlatness(ref, { ...base, spectralShape: [silent, silent] }),
    ).toBeNull();
  });
});

describe("gradeAudioRecreation", () => {
  const capture = (similarity: number) => {
    const rms = 10 ** ((-14 * Math.sqrt(1 / similarity - 1)) / 20);
    const support = { startSample: 0, endSample: 48000 };
    return {
      sampleRate: 48000,
      startSample: 0,
      durationBeats: 2,
      tempoBpm: 120,
      level: [{ support, rms: [rms, rms] as const }],
      spectralShape: [
        {
          support,
          channels: [
            {
              state: "valid" as const,
              flatnessDb: -20,
              rolloffHz: 4000,
              spreadHz: 1200,
            },
          ],
        },
      ],
      melBands: [
        {
          support,
          magnitudes: [
            [1, 2],
            [1, 2],
          ] as const,
        },
      ],
      spectralCentroid: [{ support, centroidHz: 1200 }],
      attacks: { available: true, records: [{ support, events: [] }] },
    };
  };

  it("does not let matching volume hide a worse spectral match", () => {
    const patch = (level: number, flatnessDb: number) => ({
      ...capture(level),
      spectralShape: [
        {
          support: { startSample: 0, endSample: 48000 },
          channels: [
            {
              state: "valid" as const,
              flatnessDb,
              rolloffHz: 4000,
              spreadHz: 1200,
            },
          ],
        },
      ],
    });
    expect(
      gradeAudioRecreation(patch(1, -20), patch(0.2, -20), patch(1, -44), 0.9),
    ).toMatchObject({
      baselineSimilarity: 0.2,
      score: 0.0175,
      isPassed: false,
      limitingDimension: "flatness",
      failedDimensions: ["flatness"],
      breakdown: { level: 1, flatness: 0.0175, rolloff: 1, spread: 1 },
      componentDiffs: { level: 0.8, flatness: -0.9825 },
    });
  });

  it("passes at the absolute threshold even without a baseline improvement", () => {
    expect(
      gradeAudioRecreation(capture(1), capture(1), capture(0.9), 0.9),
    ).toMatchObject({ score: 0.9, isPassed: true, failedDimensions: [] });
  });

  it("does not finalize incomplete or mismatched challenges", () => {
    expect(() =>
      gradeAudioRecreation(
        capture(1),
        { ...capture(1), level: [] },
        capture(0.5),
        0.9,
      ),
    ).toThrow(/insufficient shared level/);
    expect(() =>
      gradeAudioRecreation(
        capture(1),
        capture(1),
        { ...capture(1), durationBeats: 4 },
        0.9,
      ),
    ).toThrow(/unequal/);
    expect(() =>
      gradeAudioRecreation(
        capture(1),
        capture(1),
        { ...capture(1), tempoBpm: 90 },
        0.9,
      ),
    ).toThrow(/tempo/);
  });
});

describe("beat-relative comparison", () => {
  function passage(
    db: number[],
    tempo = 120,
    beats = db.length * 4,
  ): AudioWindow {
    const samples = (((48000 * 60) / tempo) * beats) / db.length;
    return {
      bar: "4/4",
      tempo,
      start: 0,
      beats,
      data: {
        sampleRate: 48000,
        startSample: 100,
        spectralShape: db.map((flatnessDb, i) => ({
          support: {
            startSample: 100 + i * samples,
            endSample: 100 + (i + 1) * samples,
          },
          channels: [
            { state: "valid", flatnessDb, spreadHz: 300, rolloffHz: 500 },
          ],
        })),
      },
    };
  }
  const compare = (a: AudioWindow, b: AudioWindow) =>
    compareAudioFeature("flatness-grid/v1", a, b, alignPassages(a, b));
  it("compares every repetition, preserving direction, across tempos", () => {
    const ab = passage([-20, -40]),
      abab = passage([-20, -40, -20, -40], 90),
      abac = passage([-20, -40, -20, -30]);
    expect(compare(ab, abab)).toMatchObject({
      similarity: 1,
      distance: 0,
      coverage: 1,
    });
    expect(compare(ab, abac)).toMatchObject({
      worstRepeat: 2,
      worstBeat: 12,
      difference: 2.5,
      distance: 2.5,
      repeats: [{ similarity: 1 }, { coverage: 1 }],
    });
    expect(compare(abac, ab)).toMatchObject({
      difference: -2.5,
      distance: 2.5,
    });
    expect(alignPassages(ab, passage([-20, -40, -20])).reason).toBe(
      "non-integral-repeat",
    );
    expect(alignPassages({ ...ab, bar: undefined }, abab).mode).toBe(
      "incompatible",
    );
  });
  it("keeps opposing errors inside one sixteenth", () => {
    const result = compare(
      passage([-20, -40], 120, 0.25),
      passage([-40, -20], 120, 0.25),
    );
    expect(result).toMatchObject({
      difference: 0,
      meanAbsoluteError: 20,
      coverage: 1,
    });
    expect(result!.similarity).toBeLessThan(1);
  });
  it("matches events once across sixteenth boundaries without quantizing offsets", () => {
    const a = passage([-30]),
      b = passage([-30]);
    a.data.attacks = {
      available: true,
      records: [
        {
          support: { startSample: 100, endSample: 96100 },
          events: [{ sample: 5860 }],
        },
      ],
    };
    b.data.attacks = {
      available: true,
      records: [
        {
          support: { startSample: 100, endSample: 96100 },
          events: [{ sample: 6340 }],
        },
      ],
    };
    expect(
      compareAudioFeature("attack-activity-grid/v1", a, b, alignPassages(a, b)),
    ).toMatchObject({
      matchedEvents: 1,
      unmatchedEvents: 0,
      offsetBeats: 0.02,
      offsetMs: 10,
    });
  });
  it("does not score an incomplete prefix, a missing repeat or a detector gap", () => {
    const a = passage([-20]),
      b = passage([-20, -20]);
    const partial = passage([-20]);
    partial.data.spectralShape![0]!.support!.endSample = 48100;
    expect(compare(a, partial)).toMatchObject({
      coverage: 0.5,
      similarity: null,
      reason: "incomplete-native-support",
    });
    b.data.spectralShape = [
      b.data.spectralShape![0]!,
      {
        support: b.data.spectralShape![1]!.support!,
        channels: [{ state: "silent" }],
      },
    ];
    expect(compare(a, b)).toMatchObject({
      similarity: null,
      reason: "unmeasured-repeat",
      oneSidedCoverage: 0.5,
    });
    a.data.attacks = {
      available: true,
      records: [
        { support: { startSample: 100, endSample: 48100 }, events: [] },
      ],
    };
    expect(
      compareAudioFeature("attack-activity-grid/v1", a, a, alignPassages(a, a)),
    ).toBeUndefined();
  });
});

describe("gradeAudioObservationSimilarity", () => {
  it("scores 1.0 for identical captures and drops sharply for distinct timbre/level/attacks", () => {
    const ref = makeMetricObs({
      melValue: 0.6,
      rmsValue: 0.3,
      centroidHz: 1000,
      attackSamples: [4410, 26460],
    });
    const identical = makeMetricObs({
      melValue: 0.6,
      rmsValue: 0.3,
      centroidHz: 1000,
      attackSamples: [4410, 26460],
    });
    const distant = makeMetricObs({
      melValue: 0.01,
      rmsValue: 0.02,
      centroidHz: 9000,
      attackSamples: [15000],
    });

    const sameGrade = gradeAudioObservationSimilarity(ref, identical);
    expect(sameGrade.score).toBe(1);
    expect(sameGrade.breakdown.melBands).toBe(1);
    expect(sameGrade.breakdown.level).toBe(1);
    expect(sameGrade.breakdown.centroid).toBe(1);
    expect(sameGrade.breakdown.attacks).toBe(1);

    const diffGrade = gradeAudioObservationSimilarity(ref, distant);
    expect(diffGrade.score).toBeLessThan(0.65);
    expect(diffGrade.breakdown.attacks).toBeLessThan(0.02);
    expect(diffGrade.breakdown.level!).toBeLessThan(0.3);
  });
});

describe("computeDeviceParameterDiffs", () => {
  it("ranks parameters by largest normalized delta and omits matching parameters", () => {
    const base = {
      reference: "00000000-0000-0000-0000-000000000001",
      deviceReference: "00000000-0000-0000-0000-000000000002",
      min: 0,
      max: 1,
      isQuantized: false,
      isEnabled: true,
      valueItemCount: 0,
    };
    const ref: DeviceParameterSummary[] = [
      { ...base, index: 0, name: "Device On", value: 1, normalizedValue: 1 },
      {
        ...base,
        index: 1,
        name: "Filter Freq",
        value: 0.8,
        displayValue: "4.2 kHz",
        normalizedValue: 0.8,
      },
      {
        ...base,
        index: 2,
        name: "Filter Res",
        value: 0.6,
        displayValue: "60%",
        normalizedValue: 0.6,
      },
    ];
    const att: DeviceParameterSummary[] = [
      { ...base, index: 0, name: "Device On", value: 1, normalizedValue: 1 },
      {
        ...base,
        index: 1,
        name: "Filter Freq",
        value: 0.2,
        displayValue: "420 Hz",
        normalizedValue: 0.2,
      },
      {
        ...base,
        index: 2,
        name: "Filter Res",
        value: 0.45,
        displayValue: "45%",
        normalizedValue: 0.45,
      },
    ];

    const diffs = computeDeviceParameterDiffs(ref, att);
    expect(diffs).toHaveLength(2);
    expect(diffs[0]).toMatchObject({
      name: "Filter Freq",
      referenceDisplay: "4.2 kHz",
      attemptDisplay: "420 Hz",
      normalizedDelta: 0.6,
    });
    expect(diffs[1]!.name).toBe("Filter Res");
  });
});
