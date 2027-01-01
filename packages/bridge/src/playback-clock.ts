import {
  playbackClockEnvelopeSchema,
  playbackClockSampleSchema,
  type EventEnvelope,
  type PlaybackClockSample,
} from "@ableton-agent/protocol";

type Subscriber = (sample: PlaybackClockSample | undefined) => void;
export interface PlaybackClock {
  subscribe(callback: Subscriber): () => void;
}

/** One stream per handshake. Never derive musical position from timer ticks. */
export class BridgePlaybackClock implements PlaybackClock {
  readonly #listeners = new Set<Subscriber>();
  readonly #retired = new Set<string>();
  #latest: PlaybackClockSample | undefined;
  #lastRun: string | undefined;
  #sequence = -1;
  #watchdog: ReturnType<typeof setTimeout> | undefined;

  subscribe(callback: Subscriber): () => void {
    this.#listeners.add(callback);
    callback(this.#latest);
    return () => this.#listeners.delete(callback);
  }

  reset(): void {
    this.#sequence = -1;
    this.#lastRun = undefined;
    this.#retired.clear();
    this.#invalidate();
  }

  receive(message: EventEnvelope, liveSetId: string): void {
    const parsed = playbackClockEnvelopeSchema.safeParse(message);
    if (!parsed.success) {
      this.#invalidate();
      return;
    }
    const sample = playbackClockSampleSchema.parse(parsed.data.payload);
    if (
      sample.liveSetId !== liveSetId ||
      sample.sequence <= this.#sequence ||
      this.#retired.has(sample.runId)
    )
      return;
    const previous = this.#latest;
    this.#sequence = sample.sequence;
    if (this.#lastRun && this.#lastRun !== sample.runId) {
      this.#retired.add(this.#lastRun);
    } else if (
      previous &&
      (sample.elapsedBars < previous.elapsedBars ||
        previous.playing !== sample.playing ||
        parsed.data.payload.discontinuity)
    ) {
      this.#invalidate();
      return;
    }
    this.#lastRun = sample.runId;
    const progressed =
      previous?.runId !== sample.runId ||
      previous.elapsedBars < sample.elapsedBars;
    if (!sample.playing || progressed) clearTimeout(this.#watchdog);
    if (sample.playing && progressed) {
      this.#watchdog = setTimeout(() => this.#invalidate(), 2000);
      this.#watchdog.unref();
    }
    this.#latest = Object.freeze(sample);
    for (const listener of this.#listeners) listener(sample);
  }

  #invalidate(): void {
    clearTimeout(this.#watchdog);
    if (!this.#latest) return;
    this.#latest = undefined;
    for (const listener of this.#listeners) listener(undefined);
  }
}
