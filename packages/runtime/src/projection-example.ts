import {
  classifyPitchEstimate,
  extractListeningFeatures,
  MEL_BAND_PROFILE,
  melBandMagnitudeVectorSchema,
  MonitoringObserver,
  PITCH_PROFILE,
  segmentListeningObservation,
  SPECTRAL_SHAPE_PROFILE,
  type ListeningFeatureSource,
} from "@ableton-agent/protocol";
import type { StateProjection } from "@ableton-agent/agent-config/schemas";
import {
  createMonitoringSnapshot,
  monitoringBarDistance,
  MONITORING_MATCH_THRESHOLD,
  type MonitoringBarFeatures,
  type MonitoringBarReport,
} from "./monitoring-stream.js";
import { formatStateProjection } from "./state-projection.js";

// Three 2048-sample spectral frames per sixteenth, so repeat boundaries line up.
const step = 6144;
const sampleRate = 48000;
const tempoBpm = (60 * sampleRate) / (4 * step);
// Four lead-in bars establish the loop before the eight scrubbable bars.
const levels = [
  0.05, 0.08, 0.06, 0.1, 0.08, 0.19, 0.09, 0.12, 0.14, 0.18, 0.22, 0.29,
];

function synthPhrase(): ListeningFeatureSource {
  const endBeat = levels.length * 4;
  const sourceSupport = { startSample: 0, endSample: endBeat * 4 * step };
  const timeline = { sampleRate, sourceSupport } as const;
  const cells = levels.flatMap((level, bar) =>
    Array.from({ length: 16 }, (_, i) => {
      const index = bar * 16 + i;
      const startSample = index * step;
      const support = { startSample, endSample: startSample + step };
      const fill = bar === 5;
      const accents = fill
        ? [0, 3, 6, 8, 10, 12, 13, 15]
        : bar < 8
          ? [0, 8]
          : [0, 4, 8, 14];
      const age = i - accents.filter((n) => n <= i).at(-1)!;
      const left = level * Math.exp(-age / 3);
      const right = left * (0.8 + bar * 0.05);
      const crossMean = left * right * (0.96 - 0.07 * bar);
      const inputLevel = {
        rms: [left, right],
        peak: [left * 2, right * 2],
      } satisfies { rms: [number, number]; peak: [number, number] };
      const events = age ? [] : [{ sample: startSample, strength: 8 + bar }];
      const pitch = classifyPitchEstimate(
        (i < 8 ? 220 : 330) * (bar < 8 ? 1 : 1.5),
        0.995 - age * 0.004,
      );
      const centroidHz = 350 + 3000 * left;
      const shape = {
        state: "valid",
        flatnessDb: -32 + bar,
        spreadHz: centroidHz / 2,
        rolloffHz: centroidHz * 2,
      } as const;
      const center = (fill ? 19 : bar < 8 ? 3 : 12) + bar * 0.06;
      const bands = melBandMagnitudeVectorSchema.parse(
        Array.from({ length: 24 }, (_, k) => left / (1 + Math.abs(k - center))),
      );
      return {
        index,
        support,
        inputLevel,
        events,
        crossMean,
        pitch,
        shape,
        centroidHz,
        bands,
      };
    }),
  );
  const frames = cells.flatMap((cell) =>
    Array.from({ length: 3 }, (_, i) => {
      const index = 3 * cell.index + i;
      return {
        cell,
        index,
        support: { startSample: index * 2048, endSample: (index + 1) * 2048 },
      };
    }),
  );
  return {
    source: {
      view: "arrangement",
      target: { kind: "master", index: null, expectedReference: "example" },
      transport: { startBeat: 0, endBeat },
    },
    geometry: { sampleRate, tempoBpm, startBeat: 0, endBeat, ...sourceSupport },
    requestedMetrics: [
      "level",
      "attacks",
      "spectral-centroid",
      "mel-bands",
      "pitch",
      "spectral-shape",
    ],
    metrics: {
      level: {
        status: "complete",
        algorithm: {
          name: "sample-grid-peak-rms",
          version: 1,
          units: "linear-amplitude",
        },
        records: cells.map(({ index, support, inputLevel, crossMean }) => ({
          index,
          support,
          ...inputLevel,
          crossMean,
        })),
      },
      attacks: {
        status: "complete",
        algorithm: {
          name: "level-window-rise",
          version: 1,
          dependency: "level",
          inputSource: "independent-100ms-level-windows",
          windowSamples: 4800,
          thresholdDb: 6,
          minSpacingSamples: 4800,
          units: "dB-rise",
        },
        records: cells.map(({ index, support, inputLevel, events }) => ({
          index,
          support,
          inputLevel,
          events,
          channels: [{ events }, { events }],
        })),
      },
      "spectral-centroid": {
        status: "complete",
        algorithm: {
          name: "fft-energy-centroid",
          version: 1,
          fftSamples: 2048,
          hopSamples: 2048,
          firstFrameEndSample: 2048,
          units: "Hz",
        },
        records: frames.map(({ index, support, cell }) => {
          const [l, r] = cell.inputLevel.rms;
          return {
            index,
            support,
            centroidHz: cell.centroidHz,
            spectralEnergy: l * l + r * r,
            stereoBands: [0.6, 0.3, 0.1].map((weight) => ({
              leftEnergy: l * l * weight,
              rightEnergy: r * r * weight,
              crossEnergy: cell.crossMean * weight,
            })),
          };
        }),
      },
      "mel-bands": {
        ...timeline,
        profile: MEL_BAND_PROFILE,
        frames: frames.map(({ index, support, cell }) => ({
          index,
          support,
          magnitudes: [cell.bands, cell.bands],
        })),
      },
      pitch: {
        ...timeline,
        profile: PITCH_PROFILE,
        frames: frames.map(({ index, support, cell }) => ({
          index,
          support,
          channels: [cell.pitch, cell.pitch],
        })),
      },
      "spectral-shape": {
        ...timeline,
        profile: SPECTRAL_SHAPE_PROFILE,
        frames: frames.map(({ index, support, cell }) => ({
          index,
          support,
          channels: [cell.shape, cell.shape],
        })),
      },
    },
  };
}

function buildExample(): MonitoringBarReport[] {
  const source = synthPhrase();
  const observer = new MonitoringObserver<MonitoringBarFeatures>({
    distance: monitoringBarDistance,
    maxWindowBars: 8,
    matchThreshold: MONITORING_MATCH_THRESHOLD,
  });
  const segments = segmentListeningObservation(source, {
    version: 1,
    coordinate: "transport-beats",
    meter: { numerator: 4, denominator: 4 },
    barOriginBeat: 0,
    tempoBpm,
    tempoEvidence: "message-rate-monitored-constant",
    provenance: "capture-snapshot/v1",
  });
  return segments
    .map((segment, i) => {
      const bar = i + 1;
      const measured = {
        segment,
        features: extractListeningFeatures(source, segment),
      };
      const prior = observer.memory.recent;
      const episodes = observer.observeBar({
        bar,
        songBeat: segment.startBeat,
        features: measured,
      });
      const memory = observer.memory;
      const snapshot = createMonitoringSnapshot(observer.snapshot(), {
        ...measured,
        listenerId: "example",
        deviceReference: "example",
        trackReference: "example",
        passId: "example",
        sequence: bar,
        bar,
        prior,
        reference: memory.reference,
        barsSinceChange: observer.barsSinceChange,
        previousPattern: observer.previousPattern.map((b) => b.bar),
      });
      return {
        bar,
        songBeat: segment.startBeat,
        listenerId: "example",
        measured,
        episodes,
        memory,
        snapshot,
      };
    })
    .slice(-8);
}

let example: MonitoringBarReport[] | undefined;

/** Only formatted previews leave this module; synthetic reports never enter a monitor. */
export function projectionPreviews(
  reports: readonly MonitoringBarReport[],
  rows: StateProjection,
) {
  const source = reports.length ? reports : (example ??= buildExample());
  return source.map((report) => {
    const [left, right] =
      report.snapshot.projection.current["level-grid/v1"] ?? [];
    return {
      id: report.snapshot.id,
      bar: report.bar,
      level: left == null || right == null ? null : (left + right) / 2,
      text: formatStateProjection(report, rows),
    };
  });
}
