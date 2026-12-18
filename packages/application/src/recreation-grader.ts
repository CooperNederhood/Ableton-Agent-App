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
const ATTACK_TOLERANCE_SECONDS = 0.06;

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
  midiTiming?: { tempoBpm: number; notes: readonly MidiNoteInput[] };
  melBands?: readonly {
    magnitudes: readonly [readonly number[], readonly number[]];
  }[];
  level?: readonly {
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
      sumSim += clamp01(dot / (normR * normA));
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
  type Pair = { referenceDb: number; attemptDb: number };
  const all: Pair[] = [];
  const phases: Record<"attack" | "sustain" | "release", Pair[]> = {
    attack: [],
    sustain: [],
    release: [],
  };
  for (let i = 0; i < Math.min(ref.length, att.length); i++) {
    const r = validChannels(ref[i]!);
    const a = validChannels(att[i]!);
    if (!r.length || !a.length) continue;
    const pair = { referenceDb: meanFlatness(r), attemptDb: meanFlatness(a) };
    all.push(pair);
    const phase = phaseAt(ref[i]!.support);
    if (phase) phases[phase].push(pair);
  }
  if (!all.length) return null;
  const summarize = (pairs: Pair[]) => {
    if (!pairs.length) return null;
    const mean = (value: (p: Pair) => number) =>
      pairs.reduce((sum, p) => sum + value(p), 0) / pairs.length;
    const differenceDb = round4(mean((p) => p.attemptDb - p.referenceDb));
    return {
      pairedFrames: pairs.length,
      referenceDb: round4(mean((p) => p.referenceDb)),
      attemptDb: round4(mean((p) => p.attemptDb)),
      differenceDb,
      meanAbsoluteErrorDb: round4(
        mean((p) => Math.abs(p.attemptDb - p.referenceDb)),
      ),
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

function scoreSpectralShape(
  refObs: AudioMetricsSnapshot,
  attObs: AudioMetricsSnapshot,
): Pick<AudioSimilarityBreakdown, "flatness" | "rolloff" | "spread"> {
  const refShape = refObs.spectralShape;
  const attShape = attObs.spectralShape;
  if (refShape?.length && attShape?.length) {
    const count = Math.min(refShape.length, attShape.length);
    let flatness = 0;
    let rolloff = 0;
    let spread = 0;

    for (let i = 0; i < count; i++) {
      const rValid = validChannels(refShape[i]!);
      const aValid = validChannels(attShape[i]!);
      if (rValid.length === 0 && aValid.length === 0) {
        flatness += 1;
        rolloff += 1;
        spread += 1;
        continue;
      }
      if (rValid.length === 0 || aValid.length === 0) {
        continue;
      }
      const rFlat = meanFlatness(rValid);
      const aFlat = meanFlatness(aValid);
      const rRoll =
        rValid.reduce((acc, c) => acc + c.rolloffHz, 0) / rValid.length;
      const aRoll =
        aValid.reduce((acc, c) => acc + c.rolloffHz, 0) / aValid.length;
      const rSpread =
        rValid.reduce((acc, c) => acc + c.spreadHz, 0) / rValid.length;
      const aSpread =
        aValid.reduce((acc, c) => acc + c.spreadHz, 0) / aValid.length;

      flatness += Math.exp(-Math.abs(rFlat - aFlat) / 12);
      rolloff += Math.exp(
        -Math.abs(
          Math.log2(Math.max(rRoll, 20)) - Math.log2(Math.max(aRoll, 20)),
        ) / 1.5,
      );
      spread += Math.exp(
        -Math.abs(
          Math.log2(Math.max(rSpread, 20)) - Math.log2(Math.max(aSpread, 20)),
        ) / 1.5,
      );
    }

    return {
      flatness: flatness / count,
      rolloff: rolloff / count,
      spread: spread / count,
    };
  }
  return { flatness: null, rolloff: null, spread: null };
}

function scoreCentroid(
  refObs: AudioMetricsSnapshot,
  attObs: AudioMetricsSnapshot,
): number | null {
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

export function gradeAudioObservationSimilarity(
  referenceObs: MetricAudioObservation | AudioMetricsSnapshot,
  attemptObs: MetricAudioObservation | AudioMetricsSnapshot,
): AudioSimilarityGrade {
  const reference = toAudioMetricsSnapshot(referenceObs);
  const workspace = toAudioMetricsSnapshot(attemptObs);
  const breakdown: AudioSimilarityBreakdown = {
    melBands: scoreMelBands(reference, workspace),
    level: scoreLevelEnvelope(reference, workspace),
    ...scoreSpectralShape(reference, workspace),
    centroid: scoreCentroid(reference, workspace),
    attacks: scoreAttacks(reference, workspace),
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
    componentDiffs[key] =
      before === null || after === null ? null : round4(after - before);
    if (after !== null && after < passThreshold) failedDimensions.push(key);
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
