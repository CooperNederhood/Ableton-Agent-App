import { describe, expect, it } from "vitest";
import {
  checkGroupAnswer,
  verifyDrumSignals,
  verifyMonitorPatterns,
} from "../../tests/electron/acceptance-group-listening.js";
import type { PatternListen } from "@ableton-agent/protocol";

describe("group listening attribution", () => {
  it("rejects copied or crossed one-bar monitor summaries, even with separate track identities", () => {
    const pattern = (
      bins: number[],
      rms: (bin: number) => number,
      hz: number,
    ): PatternListen => ({
      startBeat: 4,
      endBeat: 8,
      periodBars: 1,
      grid: {
        startBeat: 4,
        binCount: 16,
        firstBinBeats: 0.25,
        stepBeats: 0.25,
        aggregation: "native",
        attacks: bins.map((i) => [i, 1]),
        attackCoverage: [[0, 16]],
        rmsAmplitude: Array.from({ length: 16 }, (_, i) =>
          bins.includes(i) ? rms(i) : 0,
        ),
        centroidHz: Array.from({ length: 16 }, () => hz),
      },
      peakAmplitude: null,
      candidateChecks: [],
      featureRelationships: [],
    });
    const eighths = [0, 2, 4, 6, 8, 10, 12, 14],
      backbeats = [4, 12];
    const a = pattern(backbeats, () => 0.032, 2350),
      b = pattern(eighths, () => 0.022, 11050),
      bus = pattern(
        eighths,
        (i) => (backbeats.includes(i) ? 0.038 : 0.022),
        8100,
      );
    const heard = new Map([
      ["BUS", bus],
      ["DRUM-A", a],
      ["DRUM-B", b],
    ]);
    expect(() => verifyMonitorPatterns(heard)).not.toThrow();
    for (const child of [a, b])
      expect(() =>
        verifyMonitorPatterns(new Map(heard).set("BUS", child)),
      ).toThrow();
    expect(() =>
      verifyMonitorPatterns(new Map(heard).set("DRUM-A", b).set("DRUM-B", a)),
    ).toThrow();
    expect(() =>
      verifyMonitorPatterns(
        new Map(heard).set("DRUM-A", bus).set("DRUM-B", bus),
      ),
    ).toThrow();
  });
  it("rejects child data copied to a group even when all streams have sound and distinct IDs", () => {
    const eighths = Array.from({ length: 32 }, (_, i) => i / 2);
    const backbeats = eighths.filter((t) => t % 2 === 1);
    const signal = (hits: number[], centroid: number, accent: boolean) => ({
      rms: Array.from({ length: 64 }, (_, i) =>
        hits.includes(i / 4) ? (accent && i % 8 === 4 ? 1 : 0.3) : 0,
      ),
      attacks: hits.map((t) => t + 0.12),
      centroidEnergy: 1,
      centroidMoment: centroid,
    });
    const snare = signal(backbeats, 900, false),
      hat = signal(eighths, 5000, false);
    const streams = new Map([
      ["DRUM-A", snare],
      ["DRUM-B", hat],
      ["BUS", signal(eighths, 2700, true)],
    ]);
    expect(() => verifyDrumSignals(streams)).not.toThrow();
    for (const duplicate of [snare, hat]) {
      streams.set("BUS", duplicate);
      expect(() => verifyDrumSignals(streams)).toThrow();
    }
  });
  it("requires the answer to attribute the parts rather than just mention the instruments", () => {
    expect(() =>
      checkGroupAnswer(
        "DRUM-A: backbeat. DRUM-B: steady hats. BUS is the sum of A and B.",
      ),
    ).not.toThrow();
    expect(() =>
      checkGroupAnswer(
        "DRUM-A: snare on the backbeat. DRUM-B: steady hats. BUS: the sum of the two drums.",
      ),
    ).not.toThrow();
    expect(() =>
      checkGroupAnswer(
        "DRUM-A: snare on the backbeat. DRUM-B: steady hats. BUS: a mix of both.",
      ),
    ).not.toThrow();
    expect(() =>
      checkGroupAnswer(
        "DRUM-B: snare on the backbeat. DRUM-A: steady hats. BUS: a mix of both.",
      ),
    ).toThrow();
  });
});
