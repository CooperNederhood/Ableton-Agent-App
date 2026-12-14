import type {
  DeviceParameterSummary,
  MetricAudioObservation,
} from "@ableton-agent/protocol";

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
  spectral: number | null;
  attacks: number | null;
}

export interface AudioSimilarityGrade {
  score: number;
  breakdown: AudioSimilarityBreakdown;
  weightsUsed: Record<string, number>;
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
const ATTACK_TOLERANCE_SECONDS = 0.06;

const METRIC_WEIGHTS = {
  melBands: 0.5,
  level: 0.25,
  spectral: 0.15,
  attacks: 0.1,
} as const;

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
  melBands?: readonly {
    magnitudes: readonly [readonly number[], readonly number[]];
  }[];
  level?: readonly {
    rms: readonly [number, number];
  }[];
  spectralShape?: readonly {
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
    centroidHz: number | null;
  }[];
  attacks?: {
    available: boolean;
    records: readonly {
      events: readonly { sample: number }[];
    }[];
  };
}

function toAudioMetricsSnapshot(
  input: MetricAudioObservation | AudioMetricsSnapshot,
): AudioMetricsSnapshot {
  if (!("schema" in input)) return input;
  const attacksStatus = input.metrics.attacks.status;
  return {
    sampleRate: input.geometry.sampleRate,
    startSample: input.sourceCoverage.startSample,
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

function scoreMelBands(
  refObs: AudioMetricsSnapshot,
  attObs: AudioMetricsSnapshot,
): number | null {
  const refFrames = refObs.melBands;
  const attFrames = attObs.melBands;
  if (!refFrames?.length || !attFrames?.length) return null;

  const count = Math.min(refFrames.length, attFrames.length);
  let sumSim = 0;

  for (let i = 0; i < count; i++) {
    const r = refFrames[i]!.magnitudes;
    const a = attFrames[i]!.magnitudes;
    const bands = Math.min(r[0].length, a[0].length);
    if (bands === 0) continue;

    let dot = 0;
    let normR2 = 0;
    let normA2 = 0;
    for (let b = 0; b < bands; b++) {
      const rv = Math.log1p(0.5 * (r[0][b]! + r[1][b]!) * 1000);
      const av = Math.log1p(0.5 * (a[0][b]! + a[1][b]!) * 1000);
      dot += rv * av;
      normR2 += rv * rv;
      normA2 += av * av;
    }
    const normR = Math.sqrt(normR2);
    const normA = Math.sqrt(normA2);
    if (normR < 1e-9 && normA < 1e-9) {
      sumSim += 1;
    } else if (normR < 1e-9 || normA < 1e-9) {
      sumSim += 0;
    } else {
      const cosine = clamp01(dot / (normR * normA));
      const energySim = Math.exp(
        -Math.abs(Math.log1p(normR) - Math.log1p(normA)),
      );
      sumSim += 0.8 * cosine + 0.2 * energySim;
    }
  }

  return clamp01(sumSim / count);
}

function rmsToDb(rms: readonly [number, number]): number {
  const mono = 0.5 * (rms[0] + rms[1]);
  return 20 * Math.log10(Math.max(mono, 1e-6));
}

function scoreLevelEnvelope(
  refObs: AudioMetricsSnapshot,
  attObs: AudioMetricsSnapshot,
): number | null {
  const refRecs = refObs.level;
  const attRecs = attObs.level;
  if (!refRecs?.length || !attRecs?.length) return null;

  const count = Math.min(refRecs.length, attRecs.length);
  let dbDiffSum = 0;
  for (let i = 0; i < count; i++) {
    dbDiffSum += Math.abs(rmsToDb(refRecs[i]!.rms) - rmsToDb(attRecs[i]!.rms));
  }
  const meanDbDiff = dbDiffSum / count;
  return clamp01(Math.exp(-meanDbDiff / 12));
}

function scoreSpectral(
  refObs: AudioMetricsSnapshot,
  attObs: AudioMetricsSnapshot,
): number | null {
  const refShape = refObs.spectralShape;
  const attShape = attObs.spectralShape;
  if (refShape?.length && attShape?.length) {
    const count = Math.min(refShape.length, attShape.length);
    let sumSim = 0;
    let compared = 0;

    for (let i = 0; i < count; i++) {
      const rc = refShape[i]!.channels;
      const ac = attShape[i]!.channels;
      const rValid = rc.filter(
        (
          c,
        ): c is {
          state: "valid";
          flatnessDb: number;
          rolloffHz: number;
          spreadHz: number;
        } => c.state === "valid" && "flatnessDb" in c,
      );
      const aValid = ac.filter(
        (
          c,
        ): c is {
          state: "valid";
          flatnessDb: number;
          rolloffHz: number;
          spreadHz: number;
        } => c.state === "valid" && "flatnessDb" in c,
      );
      if (rValid.length === 0 && aValid.length === 0) {
        sumSim += 1;
        compared += 1;
        continue;
      }
      if (rValid.length === 0 || aValid.length === 0) {
        compared += 1;
        continue;
      }
      const rFlat =
        rValid.reduce((acc, c) => acc + c.flatnessDb, 0) / rValid.length;
      const aFlat =
        aValid.reduce((acc, c) => acc + c.flatnessDb, 0) / aValid.length;
      const rRoll =
        rValid.reduce((acc, c) => acc + c.rolloffHz, 0) / rValid.length;
      const aRoll =
        aValid.reduce((acc, c) => acc + c.rolloffHz, 0) / aValid.length;
      const rSpread =
        rValid.reduce((acc, c) => acc + c.spreadHz, 0) / rValid.length;
      const aSpread =
        aValid.reduce((acc, c) => acc + c.spreadHz, 0) / aValid.length;

      const flatSim = Math.exp(-Math.abs(rFlat - aFlat) / 12);
      const rollSim = Math.exp(
        -Math.abs(
          Math.log2(Math.max(rRoll, 20)) - Math.log2(Math.max(aRoll, 20)),
        ) / 1.5,
      );
      const spreadSim = Math.exp(
        -Math.abs(
          Math.log2(Math.max(rSpread, 20)) - Math.log2(Math.max(aSpread, 20)),
        ) / 1.5,
      );
      sumSim += (flatSim + rollSim + spreadSim) / 3;
      compared += 1;
    }

    if (compared > 0) return clamp01(sumSim / compared);
  }

  const refCentroid = refObs.spectralCentroid;
  const attCentroid = attObs.spectralCentroid;
  if (!refCentroid?.length || !attCentroid?.length) return null;

  const count = Math.min(refCentroid.length, attCentroid.length);
  let sumSim = 0;
  for (let i = 0; i < count; i++) {
    const rHz = refCentroid[i]!.centroidHz;
    const aHz = attCentroid[i]!.centroidHz;
    if (rHz === null && aHz === null) {
      sumSim += 1;
    } else if (rHz === null || aHz === null) {
      sumSim += 0;
    } else {
      const octDiff = Math.abs(
        Math.log2(Math.max(rHz, 20)) - Math.log2(Math.max(aHz, 20)),
      );
      sumSim += Math.exp(-octDiff / 1.5);
    }
  }
  return clamp01(sumSim / count);
}

function extractRelativeAttackSeconds(obs: AudioMetricsSnapshot): number[] {
  const sampleRate = obs.sampleRate > 0 ? obs.sampleRate : 44_100;
  const startSample = obs.startSample;
  const times: number[] = [];
  for (const record of obs.attacks?.records ?? []) {
    for (const ev of record.events) {
      times.push((ev.sample - startSample) / sampleRate);
    }
  }
  return times.sort((a, b) => a - b);
}

function scoreAttacks(
  refObs: AudioMetricsSnapshot,
  attObs: AudioMetricsSnapshot,
): number | null {
  if (!refObs.attacks?.available || !attObs.attacks?.available) {
    return null;
  }

  const refTimes = extractRelativeAttackSeconds(refObs);
  const attTimes = extractRelativeAttackSeconds(attObs);
  if (refTimes.length === 0 && attTimes.length === 0) return 1;

  const used = new Set<number>();
  let matched = 0;
  for (const rt of refTimes) {
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < attTimes.length; i++) {
      if (used.has(i)) continue;
      const delta = Math.abs(attTimes[i]! - rt);
      if (delta <= ATTACK_TOLERANCE_SECONDS && delta < bestDelta) {
        bestIdx = i;
        bestDelta = delta;
      }
    }
    if (bestIdx >= 0) {
      used.add(bestIdx);
      matched += 1;
    }
  }

  const union = refTimes.length + attTimes.length - matched;
  return union === 0 ? 1 : clamp01(matched / union);
}

/**
 * Computes a deterministic perceptual audio similarity score in [0, 1] between
 * two audio captures (`metric-record-stream-context/v1` snapshot or legacy
 * `metric-audio-observation/v1`) using weighted mel-band, level, spectral, and
 * attack alignment.
 */
export function gradeAudioObservationSimilarity(
  referenceObs: MetricAudioObservation | AudioMetricsSnapshot,
  attemptObs: MetricAudioObservation | AudioMetricsSnapshot,
): AudioSimilarityGrade {
  return weightSimilarity(
    compareAudio(
      toAudioMetricsSnapshot(referenceObs),
      toAudioMetricsSnapshot(attemptObs),
    ),
  );
}

function compareAudio(
  reference: AudioMetricsSnapshot,
  workspace: AudioMetricsSnapshot,
): AudioSimilarityBreakdown {
  return {
    melBands: scoreMelBands(reference, workspace),
    level: scoreLevelEnvelope(reference, workspace),
    spectral: scoreSpectral(reference, workspace),
    attacks: scoreAttacks(reference, workspace),
  };
}

function weightSimilarity({
  melBands,
  level,
  spectral,
  attacks,
}: AudioSimilarityBreakdown): AudioSimilarityGrade {
  const components: Array<{
    key: keyof typeof METRIC_WEIGHTS;
    score: number | null;
    weight: number;
  }> = [
    { key: "melBands", score: melBands, weight: METRIC_WEIGHTS.melBands },
    { key: "level", score: level, weight: METRIC_WEIGHTS.level },
    { key: "spectral", score: spectral, weight: METRIC_WEIGHTS.spectral },
    { key: "attacks", score: attacks, weight: METRIC_WEIGHTS.attacks },
  ];

  const active = components.filter((c) => c.score !== null);
  const notes: string[] = [];
  if (active.length === 0) {
    notes.push("No overlapping audio metric frames were available to score.");
    return {
      score: 0,
      breakdown: { melBands: null, level: null, spectral: null, attacks: null },
      weightsUsed: {},
      notes,
    };
  }

  const totalWeight = active.reduce((acc, c) => acc + c.weight, 0);
  const weightsUsed: Record<string, number> = {};
  let weightedSum = 0;

  for (const c of active) {
    const normalizedWeight = c.weight / totalWeight;
    weightsUsed[c.key] = round4(normalizedWeight);
    weightedSum += normalizedWeight * c.score!;
  }

  if (melBands === null) {
    notes.push(
      "mel-bands unavailable; weights re-normalized across remaining metrics.",
    );
  }

  return {
    score: round4(clamp01(weightedSum)),
    breakdown: {
      melBands: melBands !== null ? round4(melBands) : null,
      level: level !== null ? round4(level) : null,
      spectral: spectral !== null ? round4(spectral) : null,
      attacks: attacks !== null ? round4(attacks) : null,
    },
    weightsUsed,
    notes,
  };
}

export function gradeAudioRecreation(
  reference: AudioMetricsSnapshot,
  baseline: AudioMetricsSnapshot,
  attempt: AudioMetricsSnapshot,
) {
  const before = compareAudio(reference, baseline);
  const after = compareAudio(reference, attempt);
  // A missing metric must not change the weights between the two scores.
  for (const key of Object.keys(
    METRIC_WEIGHTS,
  ) as (keyof AudioSimilarityBreakdown)[]) {
    if (before[key] === null || after[key] === null) {
      before[key] = null;
      after[key] = null;
    }
  }
  const start = weightSimilarity(before);
  const final = weightSimilarity(after);
  const gain = final.score - start.score;
  return {
    ...final,
    baselineSimilarity: start.score,
    attemptSimilarity: final.score,
    score: gain > 0 ? round4(gain / (1 - start.score)) : 0,
    isPassed: gain > 0,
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
