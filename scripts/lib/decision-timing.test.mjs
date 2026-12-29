import { expect, it } from "vitest";
import { summarize } from "./decision-timing.mjs";

function pass() {
  const samples = Array.from({ length: 81 }, (_, i) => {
    const beat = 31.9 + i / 5;
    return { beat, sent: beat * 505 - 5, received: beat * 505 + 5 };
  });
  return {
    samples,
    bars: [{ bar: 9, songBeat: 32, deliveredAt: 18800, measured: true }],
    decisions: [
      {
        bar: 9,
        songBeat: 32,
        choice: "pocket",
        outcome: "queued",
        observedBeat: 37.5,
        targetBeat: 44,
        sealedAt: 18800,
        inspectionAt: 18810,
        inspectedAt: 18950,
        inferenceStartMs: 150,
        inferenceMs: 700,
        dispatchAt: 20500,
        acceptedAt: 20550,
        dispatchBeat: 40.6,
      },
    ],
    readbacks: [
      { role: "embers", start: 8, requested: 8 },
      { role: "pocket", requested: 44, start: 44, observedAt: 24000 },
    ],
  };
}

it("separates publication, inference and missing reads without counting an unbracketed bar", () => {
  const receipt = pass();
  Object.assign(receipt.bars[0], {
    snapshotId: "a",
    sealedAt: 18790,
    publishedAt: 18798,
  });
  receipt.decisions[0].snapshotId = "a";
  receipt.bars.push({
    bar: 17,
    songBeat: 64,
    measured: true,
    deliveredAt: 34000,
  });
  const { counts, latency } = summarize(receipt);
  expect(counts).toMatchObject({
    published: 2,
    eligible: 2,
    consumed: 1,
    missing: 30,
  });
  expect(latency.publicationMs).toMatchObject({ count: 1, p50: 618 });
  expect(latency.stateMs.max).toBe(8);
  expect(latency.answerMs.p95).toBe(1470);
});

it("uses bracketing playhead reads, not delayed confirmation or nominal tempo, and reports reserved bars", () => {
  const [row] = summarize(pass()).changes;
  expect(row.playback).toMatchObject({
    bars: 3,
    missedBoundaries: 2,
    goal: "late",
    nominalMs: 6000,
  });
  expect(row.playback.ms).toBeCloseTo(6060);
  expect(row.playback.bounds[0]).toBeLessThan(6060);
  expect(row.playback.bounds[1]).toBeGreaterThan(6060);
  expect(row.stages).toMatchObject({
    reservedLater: true,
    firstLegalBeat: 40,
    inspectionMs: 140,
    inspectionWaitMs: 140,
  });
  expect(row.stages.confirmationLagMs).toBeCloseTo(1780);
});

it("counts only the uncovered inspection time when the model finishes first", () => {
  const receipt = pass();
  Object.assign(receipt.decisions[0], {
    inferenceStartMs: 10,
    inferenceMs: 50,
  });
  const [row] = summarize(receipt).changes;
  expect(row.stages).toMatchObject({
    inspectionMs: 140,
    inspectionWaitMs: 90,
    decidedAt: 18950,
  });
});

it("keeps queued-only launches and holds in the denominator without inventing latency", () => {
  const receipt = pass();
  receipt.readbacks.pop();
  receipt.decisions.push({
    bar: 17,
    songBeat: 64,
    choice: "hold",
    outcome: "hold",
  });
  receipt.bars.push({ bar: 17, songBeat: 64, measured: true });
  const { changes, hits, total } = summarize(receipt);
  expect(changes.map((c) => c.status)).toEqual([
    "missing readback",
    "held; no switch",
    "missing evidence",
  ]);
  expect(changes.every((c) => c.playback === null)).toBe(true);
  expect([hits, total]).toEqual([0, 3]);
});

it("does not credit a launch queued from the previous section", () => {
  const receipt = pass();
  receipt.decisions[0].songBeat = 28;
  expect(summarize(receipt).changes[0]).toMatchObject({
    status: "previously queued",
    playback: null,
  });
});

it("requires matching capture evidence and reports off-boundary playback separately", () => {
  const receipt = pass();
  receipt.decisions[0].passId = "old";
  receipt.bars[0].passId = "current";
  expect(summarize(receipt).changes[0].playback).toBeNull();
  receipt.decisions[0].passId = "current";
  receipt.readbacks[1].start = 45;
  expect(summarize(receipt).changes[0]).toMatchObject({
    status: "off boundary",
    playback: { beats: 13 },
  });
});

it("marks discontinuous playback unavailable and sparse samples uncertain", () => {
  const receipt = pass();
  receipt.samples[20].beat -= 1;
  expect(summarize(receipt).changes[0].playback.goal).toBe("unavailable");
  receipt.samples.splice(15, 10);
  expect(summarize(receipt).changes[0].playback.goal).toBe("uncertain");
});
