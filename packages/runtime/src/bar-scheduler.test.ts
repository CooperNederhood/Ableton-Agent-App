import { expect, it } from "vitest";
import { BarScheduler } from "./bar-scheduler.js";

const source = { id: "drums", everyBars: 16 };

it("starts after the offset and repeats on the original interval", () => {
  const clock = new BarScheduler();
  const actions = [{ ...source, offsetBars: 12 }];
  for (const bar of [0, 11])
    expect(clock.advance(sample(bar), actions).due).toEqual([]);
  expect(clock.lanes[0]?.next).toBe(12);
  for (const bar of [12, 28, 44]) {
    expect(clock.advance(sample(bar), actions).due[0]?.due).toBe(bar);
    expect(clock.lanes[0]).toMatchObject({ last: bar, next: bar + 16 });
  }
  clock.configure([{ ...source, offsetBars: 8 }]);
  expect(clock.lanes[0]?.next).toBe(52);
});
const sample = (elapsedBars: number, sequence = elapsedBars) => ({
  liveSetId: "set",
  runId: "run",
  sequence,
  playing: true,
  elapsedBars,
});

it("counts through four loop passes and preserves phase after delayed notifications", () => {
  const clock = new BarScheduler();
  for (const bar of [0, 4, 8, 12])
    expect(clock.advance(sample(bar), [source]).due).toEqual([]);
  expect(clock.advance(sample(16.125), [source]).due).toEqual([
    { id: "drums", occurrence: 1, due: 16 },
  ]);
  expect(clock.advance(sample(16.125), [source]).due).toEqual([]);
  expect(clock.advance(sample(32), [source]).due[0]?.due).toBe(32);
});

it("anchors newly active sources independently and waits a full interval after clock loss", () => {
  const clock = new BarScheduler();
  clock.advance(sample(0), [source]);
  clock.advance(sample(6.5), [source]);
  const sources = [source, { id: "bass", everyBars: 8 }];
  clock.configure(sources);
  expect(clock.advance(sample(14.5), sources).due.map((t) => t.id)).toEqual([
    "bass",
  ]);
  expect(clock.advance(sample(16), sources).due.map((t) => t.id)).toEqual([
    "drums",
  ]);
  clock.advance(undefined, []);
  expect(clock.advance(sample(48), sources).due).toEqual([]);
  expect(clock.lanes.map((l) => l.next)).toEqual([64, 56]);
  clock.advance({ ...sample(49), playing: false }, sources);
  expect(clock.lanes).toEqual([]);
});
