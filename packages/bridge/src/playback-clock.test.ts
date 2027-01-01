import { expect, it, vi } from "vitest";
import {
  PLAYBACK_CLOCK_EVENT,
  PROTOCOL_VERSION,
} from "@ableton-agent/protocol";
import { BridgePlaybackClock } from "./playback-clock.js";

it("rejects replay and wrong Set; silence invalidates but never advances", () => {
  vi.useFakeTimers();
  try {
    const clock = new BridgePlaybackClock();
    const callback = vi.fn();
    clock.subscribe(callback);
    const send = (sequence: number, runId: string, liveSetId = "set") =>
      clock.receive(
        {
          protocolVersion: PROTOCOL_VERSION,
          kind: "event",
          event: PLAYBACK_CLOCK_EVENT,
          sequence,
          payload: {
            liveSetId,
            runId,
            sequence,
            playing: true,
            elapsedBars: 0.25,
            songTime: 3,
            numerator: 3,
            denominator: 4,
            discontinuity: false,
          },
        },
        "set",
      );
    send(1, "a");
    send(2, "b");
    vi.advanceTimersByTime(1500);
    send(2, "b");
    send(3, "a");
    send(4, "c", "other");
    expect(callback).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(500);
    expect(callback).toHaveBeenCalledTimes(4);
    expect(callback).toHaveBeenLastCalledWith(undefined);
    send(5, "b");
    expect(callback).toHaveBeenLastCalledWith(
      expect.objectContaining({ sequence: 5 }),
    );
    clock.reset();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
