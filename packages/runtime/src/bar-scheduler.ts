export interface PerformanceSample {
  liveSetId: string;
  runId: string;
  sequence: number;
  playing: boolean;
  elapsedBars: number;
}

interface Recurrence {
  id: string;
  everyBars: number;
  offsetBars?: number | undefined;
}

interface Lane extends Recurrence {
  firstDue: number;
  count: number;
}

/** Deadlines are absolute positions within a verified Live playback run. */
export class BarScheduler {
  readonly #lanes = new Map<string, Lane>();
  #sample: PerformanceSample | undefined;

  get sample() {
    return this.#sample;
  }

  configure(actions: readonly Recurrence[]) {
    const active = new Set(actions.map((action) => action.id));
    for (const id of this.#lanes.keys()) {
      if (!active.has(id)) this.#lanes.delete(id);
    }
    if (!this.#sample?.playing) return;
    for (const { id, everyBars, offsetBars } of actions) {
      const lane = this.#lanes.get(id);
      if (lane?.everyBars !== everyBars || lane.offsetBars !== offsetBars) {
        this.#lanes.set(id, {
          id,
          everyBars,
          offsetBars,
          firstDue: this.#sample.elapsedBars + (offsetBars ?? everyBars),
          count: 0,
        });
      }
    }
  }

  get lanes() {
    return Array.from(
      this.#lanes.values(),
      ({ id, firstDue, count, everyBars }) => ({
        id,
        count,
        next: firstDue + count * everyBars,
        ...(count ? { last: firstDue + (count - 1) * everyBars } : {}),
      }),
    );
  }

  advance(
    sample: PerformanceSample | undefined,
    actions: readonly Recurrence[],
  ) {
    const previous = this.#sample;
    const due: { id: string; due: number; occurrence: number }[] = [];
    const sameRun =
      previous &&
      sample &&
      previous.liveSetId === sample.liveSetId &&
      previous.runId === sample.runId;
    if (sameRun && sample.sequence <= previous.sequence)
      return { reset: false, due };
    const reset =
      !sameRun ||
      !sample.playing ||
      !previous.playing ||
      sample.elapsedBars < previous.elapsedBars;
    if (reset) this.#lanes.clear();
    this.#sample = sample;
    if (!sample?.playing) return { reset, due };
    this.configure(actions);
    for (const lane of this.#lanes.values()) {
      const count =
        1 +
        Math.floor(
          (sample.elapsedBars - lane.firstDue + 1e-9) / lane.everyBars,
        );
      if (count <= lane.count) continue;
      lane.count = count;
      due.push({
        id: lane.id,
        due: lane.firstDue + (count - 1) * lane.everyBars,
        occurrence: count,
      });
    }
    return { reset, due };
  }
}
