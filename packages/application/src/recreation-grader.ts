import type {
  DeviceParameterSummary,
  ListeningFeatureSource,
  MetricAudioObservation,
} from "@ableton-agent/protocol";
import {
  alignPassages,
  audioDimensions,
  compareAudioFeature,
} from "./audio-comparison.js";

export interface MidiNoteInput {
  pitch: number;
  startTime: number;
  duration: number;
  velocity: number;
  mute?: boolean;
}

export interface MidiNoteIoUOptions {
  timingToleranceBeats?: number;
  velocityTolerance?: number;
}

export interface MidiNoteSummary {
  pitch: number;
  startTime: number;
  duration: number;
  velocity: number;
}

export interface MidiNoteIoUGrade {
  score: number;
  matchedCount: number;
  referenceCount: number;
  attemptCount: number;
  missingNotes: MidiNoteSummary[];
  extraNotes: MidiNoteSummary[];
  meanTimingDeltaBeats: number;
  timingToleranceBeats: number;
  velocityTolerance: number | null;
}

export interface AudioSimilarityBreakdown {
  melBands: number | null;
  level: number | null;
  flatness: number | null;
  rolloff: number | null;
  spread: number | null;
  centroid: number | null;
  attacks: number | null;
}

export interface AudioSimilarityGrade {
  score: number;
  breakdown: AudioSimilarityBreakdown;
  limitingDimension: keyof AudioSimilarityBreakdown | null;
  notes: string[];
}

export interface DeviceParameterDiffItem {
  index: number;
  name: string;
  referenceValue: number;
  referenceDisplay: string | null;
  attemptValue: number;
  attemptDisplay: string | null;
  normalizedDelta: number;
}

const DEFAULT_TIMING_TOLERANCE_BEATS = 0.0625;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function toNoteSummary(note: MidiNoteInput): MidiNoteSummary {
  return {
    pitch: note.pitch,
    startTime: round4(note.startTime),
    duration: round4(note.duration),
    velocity: note.velocity,
  };
}

/**
 * Computes MIDI Note Intersection-over-Union (IoU) between a hidden reference
 * clip and an agent's recreation clip using deterministic greedy one-to-one
 * matching on exact pitch and onset tolerance.
 */
export function gradeMidiNoteIoU(
  referenceNotes: readonly MidiNoteInput[],
  attemptNotes: readonly MidiNoteInput[],
  options: MidiNoteIoUOptions = {},
): MidiNoteIoUGrade {
  const timingToleranceBeats =
    options.timingToleranceBeats ?? DEFAULT_TIMING_TOLERANCE_BEATS;
  const velocityTolerance = options.velocityTolerance ?? null;

  const refActive = referenceNotes
    .filter((note) => !note.mute)
    .sort((a, b) => a.pitch - b.pitch || a.startTime - b.startTime);
  const attActive = attemptNotes
    .filter((note) => !note.mute)
    .sort((a, b) => a.pitch - b.pitch || a.startTime - b.startTime);

  const usedAttempt = new Set<number>();
  const missingNotes: MidiNoteSummary[] = [];
  let matchedCount = 0;
  let timingDeltaSum = 0;

  for (const refNote of refActive) {
    let bestIdx = -1;
    let bestTimeDelta = Number.POSITIVE_INFINITY;
    let bestVelDelta = Number.POSITIVE_INFINITY;

    for (let i = 0; i < attActive.length; i++) {
      if (usedAttempt.has(i)) continue;
      const attNote = attActive[i]!;
      if (attNote.pitch !== refNote.pitch) continue;
      const timeDelta = Math.abs(attNote.startTime - refNote.startTime);
      if (timeDelta > timingToleranceBeats) continue;
      const velDelta = Math.abs(attNote.velocity - refNote.velocity);
      if (velocityTolerance !== null && velDelta > velocityTolerance) continue;

      if (
        timeDelta < bestTimeDelta ||
        (timeDelta === bestTimeDelta && velDelta < bestVelDelta)
      ) {
        bestIdx = i;
        bestTimeDelta = timeDelta;
        bestVelDelta = velDelta;
      }
    }

    if (bestIdx >= 0) {
      usedAttempt.add(bestIdx);
      matchedCount += 1;
      timingDeltaSum += bestTimeDelta;
    } else {
      missingNotes.push(toNoteSummary(refNote));
    }
  }

  const extraNotes: MidiNoteSummary[] = [];
  for (let i = 0; i < attActive.length; i++) {
    if (!usedAttempt.has(i)) {
      extraNotes.push(toNoteSummary(attActive[i]!));
    }
  }

  const union = refActive.length + attActive.length - matchedCount;
  const score = union === 0 ? 1 : clamp01(matchedCount / union);

  return {
    score: round4(score),
    matchedCount,
    referenceCount: refActive.length,
    attemptCount: attActive.length,
    missingNotes,
    extraNotes,
    meanTimingDeltaBeats:
      matchedCount > 0 ? round4(timingDeltaSum / matchedCount) : 0,
    timingToleranceBeats,
    velocityTolerance,
  };
}

export interface AudioMetricsSnapshot {
  sampleRate: number;
  startSample: number;
  tempoBpm?: number;
  durationBeats?: number;
  midiTiming?: { tempoBpm: number; notes: readonly MidiNoteInput[] };
  melBands?: readonly {
    support?: { startSample: number; endSample: number };
    magnitudes: readonly [readonly number[], readonly number[]];
  }[];
  level?: readonly {
    support?: { startSample: number; endSample: number };
    rms: readonly [number, number];
  }[];
  spectralShape?: readonly {
    support?: { startSample: number; endSample: number };
    channels: readonly (
      | {
          state: "valid";
          flatnessDb: number;
          rolloffHz: number;
          spreadHz: number;
        }
      | { state: string }
    )[];
  }[];
  spectralCentroid?: readonly {
    support?: { startSample: number; endSample: number };
    centroidHz: number | null;
  }[];
  attacks?: {
    available: boolean;
    records: readonly {
      support?: { startSample: number; endSample: number };
      channels?:
        | readonly {
            events: readonly { sample: number; strength?: number }[];
          }[]
        | undefined;
      events: readonly { sample: number; strength?: number }[];
    }[];
  };
}

export function toAudioMetricsSnapshot(
  input: ListeningFeatureSource | AudioMetricsSnapshot,
): AudioMetricsSnapshot {
  if (!("metrics" in input)) return input;
  const attacksStatus = input.metrics.attacks.status;
  return {
    sampleRate: input.geometry.sampleRate,
    startSample: input.geometry.startSample,
    tempoBpm: input.geometry.tempoBpm,
    durationBeats: input.geometry.endBeat - input.geometry.startBeat,
    ...(input.metrics["mel-bands"]?.frames
      ? { melBands: input.metrics["mel-bands"].frames }
      : {}),
    level: input.metrics.level.records,
    ...(input.metrics["spectral-shape"]?.frames
      ? { spectralShape: input.metrics["spectral-shape"].frames }
      : {}),
    spectralCentroid: input.metrics["spectral-centroid"].records,
    attacks: {
      available:
        attacksStatus !== "not-requested" && attacksStatus !== "failed",
      records: input.metrics.attacks.records,
    },
  };
}

type ShapeFrame = NonNullable<AudioMetricsSnapshot["spectralShape"]>[number];

function validChannels(frame: ShapeFrame) {
  return frame.channels.filter((c) => "flatnessDb" in c && c.state === "valid");
}

function meanFlatness(channels: ReturnType<typeof validChannels>) {
  return channels.reduce((sum, c) => sum + c.flatnessDb, 0) / channels.length;
}

export function describeFlatness(
  reference: AudioMetricsSnapshot,
  attempt: AudioMetricsSnapshot,
) {
  const ref = reference.spectralShape;
  const att = attempt.spectralShape;
  if (!ref?.length || !att?.length) return null;
  const timing = reference.midiTiming;
  const notes = timing?.notes.filter((n) => !n.mute) ?? [];
  const attackMs = 100;
  const phaseAt = (support: ShapeFrame["support"]) => {
    if (!support || !timing || !notes.length) return;
    const seconds =
      ((support.startSample + support.endSample) / 2 - reference.startSample) /
      reference.sampleRate;
    const beat = (seconds * timing.tempoBpm) / 60;
    let phase: "sustain" | "release" | undefined;
    for (const note of notes) {
      if (beat < note.startTime) continue;
      if (beat < note.startTime + note.duration) {
        if (((beat - note.startTime) * 60000) / timing.tempoBpm < attackMs)
          return "attack";
        phase = "sustain";
      } else phase ??= "release";
    }
    return phase;
  };
  type Pair = {
    referenceDb: number;
    attemptDb: number;
    duration: number;
    absolute: number;
  };
  const all: Pair[] = [];
  const phases: Record<"attack" | "sustain" | "release", Pair[]> = {
    attack: [],
    sustain: [],
    release: [],
  };
  const seconds = (sample: number, snapshot: AudioMetricsSnapshot) =>
    (sample - snapshot.startSample) / snapshot.sampleRate;
  let i = 0,
    j = 0,
    through = 0;
  while (i < ref.length && j < att.length) {
    const left = ref[i]!,
      right = att[j]!;
    if (!left.support) {
      i++;
      continue;
    }
    if (!right.support) {
      j++;
      continue;
    }
    const start = Math.max(
      through,
      seconds(left.support.startSample, reference),
      seconds(right.support.startSample, attempt),
    );
    const x = seconds(left.support.endSample, reference),
      y = seconds(right.support.endSample, attempt);
    if (x <= y) i++;
    if (y <= x) j++;
    const end = Math.min(x, y);
    if (end <= start) continue;
    through = end;
    const r = validChannels(left),
      a = validChannels(right);
    if (!a.length || !r.length) continue;
    const referenceDb = meanFlatness(r),
      attemptDb = meanFlatness(a);
    const pair = {
      referenceDb,
      attemptDb,
      duration: end - start,
      absolute:
        r.length === a.length
          ? r.reduce(
              (sum, c, k) => sum + Math.abs(c.flatnessDb - a[k]!.flatnessDb),
              0,
            ) / r.length
          : Math.abs(referenceDb - attemptDb),
    };
    all.push(pair);
    const phase = phaseAt({
      startSample: reference.startSample + start * reference.sampleRate,
      endSample: reference.startSample + end * reference.sampleRate,
    });
    if (phase) phases[phase].push(pair);
  }
  if (!all.length) return null;
  const summarize = (pairs: Pair[]) => {
    if (!pairs.length) return null;
    const duration = pairs.reduce((sum, p) => sum + p.duration, 0);
    const mean = (value: (p: Pair) => number) =>
      pairs.reduce((sum, p) => sum + value(p) * p.duration, 0) / duration;
    const differenceDb = round4(mean((p) => p.attemptDb - p.referenceDb));
    return {
      pairedFrames: pairs.length,
      referenceDb: round4(mean((p) => p.referenceDb)),
      attemptDb: round4(mean((p) => p.attemptDb)),
      differenceDb,
      meanAbsoluteErrorDb: round4(mean((p) => p.absolute)),
      direction:
        differenceDb > 0
          ? "flatter"
          : differenceDb < 0
            ? "more tonal"
            : "equal mean",
    };
  };
  return {
    overall: summarize(all),
    phases: Object.values(phases).some((p) => p.length)
      ? {
          attackMs,
          attack: summarize(phases.attack),
          sustain: summarize(phases.sustain),
          release: summarize(phases.release),
        }
      : null,
  };
}

export function gradeAudioObservationSimilarity(
  referenceObs: MetricAudioObservation | AudioMetricsSnapshot,
  attemptObs: MetricAudioObservation | AudioMetricsSnapshot,
): AudioSimilarityGrade {
  const reference = toAudioMetricsSnapshot(referenceObs);
  const workspace = toAudioMetricsSnapshot(attemptObs);
  const window = (data: AudioMetricsSnapshot) => {
    if (!data.tempoBpm || !data.durationBeats || data.durationBeats <= 0)
      throw new Error(
        "Grading requires recorded tempo and complete beat ranges.",
      );
    return { data, tempo: data.tempoBpm, start: 0, beats: data.durationBeats };
  };
  const left = window(reference),
    right = window(workspace);
  const alignment = alignPassages(left, right, true);
  if (alignment.reason)
    throw new Error(`Cannot grade mismatched captures: ${alignment.reason}`);
  const component = (dimension: keyof AudioSimilarityBreakdown) =>
    compareAudioFeature(audioDimensions[dimension], left, right, alignment)
      ?.similarity ?? null;
  const breakdown: AudioSimilarityBreakdown = {
    melBands: component("melBands"),
    level: component("level"),
    flatness: component("flatness"),
    rolloff: component("rolloff"),
    spread: component("spread"),
    centroid: component("centroid"),
    attacks: component("attacks"),
  };
  let limitingDimension: keyof AudioSimilarityBreakdown | null = null;
  let score = 0;
  for (const key of Object.keys(
    breakdown,
  ) as (keyof AudioSimilarityBreakdown)[]) {
    const value = breakdown[key];
    if (value === null) continue;
    const similarity = round4(clamp01(value));
    breakdown[key] = similarity;
    if (limitingDimension === null || similarity < score) {
      limitingDimension = key;
      score = similarity;
    }
  }
  return {
    score,
    breakdown,
    limitingDimension,
    notes:
      limitingDimension === null
        ? ["No overlapping audio metric frames were available to score."]
        : [],
  };
}

export function gradeAudioRecreation(
  reference: AudioMetricsSnapshot,
  baseline: AudioMetricsSnapshot,
  attempt: AudioMetricsSnapshot,
  passThreshold: number,
) {
  const start = gradeAudioObservationSimilarity(reference, baseline);
  const final = gradeAudioObservationSimilarity(reference, attempt);
  const componentDiffs = { ...final.breakdown };
  const failedDimensions: (keyof AudioSimilarityBreakdown)[] = [];
  for (const key of Object.keys(
    componentDiffs,
  ) as (keyof AudioSimilarityBreakdown)[]) {
    const before = start.breakdown[key];
    const after = final.breakdown[key];
    if (before === null || after === null)
      throw new Error(
        `Cannot grade: insufficient shared ${key} evidence. Capture the complete passage before grading.`,
      );
    componentDiffs[key] = round4(after - before);
    if (after < passThreshold) failedDimensions.push(key);
  }
  return {
    ...final,
    baselineSimilarity: start.limitingDimension === null ? null : start.score,
    attemptSimilarity: final.score,
    componentDiffs,
    failedDimensions,
    isPassed: final.limitingDimension !== null && final.score >= passThreshold,
  };
}

/**
 * Returns the top parameter differences between a hidden reference device and
 * the agent's workspace device, sorted descending by normalized delta.
 */
export function computeDeviceParameterDiffs(
  referenceParams: readonly DeviceParameterSummary[],
  attemptParams: readonly DeviceParameterSummary[],
  limit = 12,
): DeviceParameterDiffItem[] {
  const attemptByIndex = new Map<number, DeviceParameterSummary>();
  const attemptByName = new Map<string, DeviceParameterSummary>();
  for (const param of attemptParams) {
    attemptByIndex.set(param.index, param);
    attemptByName.set(param.name, param);
  }

  const diffs: DeviceParameterDiffItem[] = [];
  for (const refParam of referenceParams) {
    const attParam =
      attemptByIndex.get(refParam.index) ?? attemptByName.get(refParam.name);
    if (!attParam) continue;
    const normalizedDelta = Math.abs(
      refParam.normalizedValue - attParam.normalizedValue,
    );
    if (normalizedDelta < 0.01) continue;
    diffs.push({
      index: refParam.index,
      name: refParam.name,
      referenceValue: round4(refParam.value),
      referenceDisplay: refParam.displayValue ?? null,
      attemptValue: round4(attParam.value),
      attemptDisplay: attParam.displayValue ?? null,
      normalizedDelta: round4(normalizedDelta),
    });
  }

  diffs.sort(
    (a, b) => b.normalizedDelta - a.normalizedDelta || a.index - b.index,
  );
  return diffs.slice(0, Math.max(1, limit));
}
