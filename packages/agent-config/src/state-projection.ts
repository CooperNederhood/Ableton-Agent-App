import { z } from "zod";
import { listeningFeatureTypeSchema } from "@ableton-agent/protocol";

export const projectionFieldSchema = z.enum([
  ...listeningFeatureTypeSchema.options,
  "attack-positions",
  "state",
  "phase",
  "distance",
  "events",
  "version",
  "barsSinceChange",
  "previousPattern",
  "quality",
]);
export type ProjectionField = z.infer<typeof projectionFieldSchema>;
export const projectionLabels: Record<ProjectionField, string> = {
  "level-grid/v1": "RMS level (% full scale)",
  "peak-summary/v1": "Sample peak (% full scale)",
  "attack-activity-grid/v1": "Attack count",
  "attack-positions": "Attack positions",
  "attack-strength-grid/v1": "Attack strength (dB rise)",
  "channel-attack-activity-grid/v1": "Channel attacks",
  "channel-attack-strength-grid/v1": "Channel strength (dB rise)",
  "centroid-grid/v1": "Spectral centroid (Hz)",
  "rolloff-grid/v1": "Spectral rolloff at 95% (Hz)",
  "rolloff-summary/v1": "Overall spectral rolloff at 95% (Hz)",
  "pitch-grid/v1": "Pitch (MIDI)",
  "pitch-confidence-summary/v1": "Pitch confidence",
  "flatness-grid/v1": "Spectral flatness (dB)",
  "spread-grid/v1": "Spectral spread (Hz)",
  "flatness-summary/v1": "Overall flatness (dB)",
  "spread-summary/v1": "Overall spread (Hz)",
  "spectral-energy-summary/v1": "Spectral energy",
  "mel-region-summary/v1": "Low / mid / high magnitudes",
  "mel-ratio-summary/v1": "Low-to-mid and high-to-mid ratios",
  "mel-shape/v1": "Mel shape",
  "mel-grid/v1": "Mel bands",
  "balance-grid/v1": "Left/right balance",
  "mid-side-grid/v1": "Mid / side power",
  "correlation-grid/v1": "Left/right channel correlation",
  "side-share-grid/v1": "Side energy share (ratio)",
  "mono-loss-grid/v1": "Power lost in mono (ratio)",
  "stereo-bands-grid/v1": "Stereo band power",
  state: "Pattern recognition state",
  phase: "Loop position",
  distance: "Distance from pattern",
  events: "Pattern events",
  version: "Pattern version",
  barsSinceChange: "Bars since change",
  previousPattern: "Previous pattern bars",
  quality: "Measurement coverage",
};
export const projectionGroups: Record<string, ProjectionField[]> = {
  Volume: ["level-grid/v1", "peak-summary/v1"],
  Rhythm: [
    "attack-activity-grid/v1",
    "attack-positions",
    "attack-strength-grid/v1",
    "channel-attack-activity-grid/v1",
    "channel-attack-strength-grid/v1",
  ],
  Brightness: ["centroid-grid/v1", "rolloff-grid/v1", "rolloff-summary/v1"],
  Pitch: ["pitch-grid/v1", "pitch-confidence-summary/v1"],
  "Spectral shape": [
    "flatness-grid/v1",
    "spread-grid/v1",
    "flatness-summary/v1",
    "spread-summary/v1",
    "spectral-energy-summary/v1",
  ],
  "Frequency bands": [
    "mel-region-summary/v1",
    "mel-ratio-summary/v1",
    "mel-shape/v1",
    "mel-grid/v1",
  ],
  "Stereo image": [
    "balance-grid/v1",
    "mid-side-grid/v1",
    "correlation-grid/v1",
    "side-share-grid/v1",
    "mono-loss-grid/v1",
    "stereo-bands-grid/v1",
  ],
  Pattern: [
    "state",
    "phase",
    "distance",
    "events",
    "version",
    "barsSinceChange",
    "previousPattern",
  ],
  Coverage: ["quality"],
};
export const projectionWindowSchema = z.literal([1, 2, 4, 8]);
export const projectionComparisons = [
  "change",
  "trend",
  "baseline",
  "expected",
  "statistics",
] as const;
export const stateProjectionSchema = z
  .array(
    z.strictObject({
      fields: z.array(projectionFieldSchema).min(1),
      bars: projectionWindowSchema,
      resolution: z.enum(["bar", "beat", "eighth", "sixteenth"]),
      channel: z.enum(["all", "left", "right"]),
      compare: z.array(z.enum(projectionComparisons)),
    }),
  )
  .min(1)
  .refine((rows) => {
    const fields = rows.flatMap((row) => row.fields);
    return fields.length === new Set(fields).size;
  }, "Select each measurement once");
export type StateProjection = z.infer<typeof stateProjectionSchema>;
export type ProjectionRow = StateProjection[number];

export function projectionRow(
  fields: ProjectionField[],
  bars: ProjectionRow["bars"] = 1,
): ProjectionRow {
  return { fields, bars, resolution: "bar", channel: "all", compare: [] };
}
export const levelAndPulse = [
  projectionRow(["level-grid/v1"]),
  projectionRow(["attack-activity-grid/v1"]),
];
export const phraseChanges: StateProjection = [
  { ...projectionRow(["level-grid/v1"], 4), compare: ["change"] },
  projectionRow(["attack-activity-grid/v1", "attack-positions"], 2),
  projectionRow(["centroid-grid/v1"], 4),
  projectionRow(["state", "phase", "distance"]),
];
