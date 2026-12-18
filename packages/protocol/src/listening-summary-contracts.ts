import { z } from "zod";

export const listeningFeatureTypeSchema = z.enum([
  "peak-summary/v1",
  "level-grid/v1",
  "spectral-energy-summary/v1",
  "centroid-grid/v1",
  "attack-activity-grid/v1",
  "attack-strength-grid/v1",
  "mel-shape/v1",
  "mel-grid/v1",
  "mel-region-summary/v1",
  "mel-ratio-summary/v1",
  "pitch-grid/v1",
  "pitch-confidence-summary/v1",
  "flatness-summary/v1",
  "spread-summary/v1",
  "rolloff-summary/v1",
  "flatness-grid/v1",
  "spread-grid/v1",
  "rolloff-grid/v1",
  "channel-attack-activity-grid/v1",
  "channel-attack-strength-grid/v1",
  "balance-grid/v1",
  "mid-side-grid/v1",
  "correlation-grid/v1",
  "side-share-grid/v1",
  "mono-loss-grid/v1",
  "stereo-bands-grid/v1",
]);
export type ListeningFeatureType = z.infer<typeof listeningFeatureTypeSchema>;

export const analysisRangeSchema = z
  .strictObject({
    startBeat: z.number().finite().nonnegative(),
    endBeat: z.number().finite().positive(),
  })
  .refine((value) => value.endBeat > value.startBeat);
const relationshipEvidenceSchema = z.strictObject({
  action: z.literal("read"),
  range: analysisRangeSchema,
  featureTypes: z
    .array(listeningFeatureTypeSchema)
    .min(1)
    .max(listeningFeatureTypeSchema.options.length),
});
const relationshipBase = {
  version: z.literal(1),
  observations: z.number().int().positive(),
  evidence: z.array(relationshipEvidenceSchema).min(1).max(4),
};
export const featureRelationshipSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...relationshipBase,
    kind: z.literal("stereo-modulation"),
    metric: z.enum(["balance", "sideShare"]),
    periodBeats: z.number().positive(),
  }),
  z.strictObject({
    ...relationshipBase,
    kind: z.literal("stereo-switching"),
    startsOn: z.enum(["left", "right"]),
    switchIntervalBeats: z.number().positive(),
    switches: z.number().int().positive(),
    alternatingAttacks: z.boolean().nullable(),
    repeatedSpectrum: z.boolean().nullable(),
    decaying: z.boolean(),
  }),
  z.strictObject({
    ...relationshipBase,
    kind: z.literal("repeated-attack-spacing"),
    spacingBeats: z.number().positive(),
  }),
  z.strictObject({
    ...relationshipBase,
    kind: z.literal("alternating-attack-brightness"),
    centroidHzByPhase: z.tuple([z.number(), z.number()]),
  }),
  z.strictObject({
    ...relationshipBase,
    kind: z.literal("local-change"),
    metric: z.enum([
      "attackCount",
      "rmsAmplitude",
      "centroidHz",
      "balance",
      "sideShare",
    ]),
    before: z.number(),
    after: z.number(),
  }),
]);
const summarySeries = z.array(z.number().nonnegative().nullable()).max(2048);
const stereoImage = z.strictObject({
  balance: z.number().min(-1).max(1).nullable(),
  correlation: z.number().min(-1).max(1).nullable(),
  sideShare: z.number().min(0).max(1).nullable(),
  monoLoss: z.number().min(0).max(1).nullable(),
});
/**
 * The musical content of a listening summary: what an explicit listen returns
 * for a stored capture and what a monitor attaches to a pattern it heard.
 */
export const listeningSummaryContentSchema = z.strictObject({
  stereo: stereoImage
    .extend({
      rms: z.tuple([z.number().nonnegative(), z.number().nonnegative()]),
      bands: z
        .strictObject({ low: stereoImage, mid: stereoImage, high: stereoImage })
        .nullable(),
    })
    .optional(),
  grid: z
    .strictObject({
      startBeat: z.number().nonnegative(),
      firstBinBeats: z.number().positive(),
      stepBeats: z.number().positive(),
      binCount: z.number().int().min(1).max(2048),
      aggregation: z.enum(["native", "sum-and-mean"]),
      attacks: z
        .array(
          z.tuple([
            z.number().int().nonnegative(),
            z.number().int().positive(),
          ]),
        )
        .max(2048),
      attackCoverage: z
        .array(
          z.tuple([
            z.number().int().nonnegative(),
            z.number().int().positive(),
          ]),
        )
        .max(2048),
      rmsAmplitude: summarySeries,
      centroidHz: summarySeries,
    })
    .nullable()
    .describe(
      "Zero-based bins start at startBeat; the first has width firstBinBeats, subsequent bins have width stepBeats except the last is clipped at the read target end. Attacks are sparse [bin, count]; unlisted bins are zero only inside attackCoverage [first bin, exclusive end] runs. Null means incomplete or unavailable support. RMS is linear stereo aggregate; coarser bins report duration-weighted means of native values and summed attack counts.",
    ),
  peakAmplitude: z.number().nonnegative().nullable(),
  featureRelationships: z.array(featureRelationshipSchema).max(10),
  candidateChecks: z
    .array(
      z.strictObject({
        kind: z.literal("spectral-recurrence"),
        version: z.literal(1),
        evidence: z.array(relationshipEvidenceSchema).min(2).max(4),
      }),
    )
    .max(4),
});
export type ListeningSummaryContent = z.infer<
  typeof listeningSummaryContentSchema
>;
export type FeatureRelationship = z.infer<typeof featureRelationshipSchema>;
