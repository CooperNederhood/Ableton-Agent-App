import { describe, expect, it } from "vitest";

import type { PendingLiveEventContext } from "./live-event-delivery.js";
import {
  constructNextPromptLiveEventContext,
  formatAutomaticLiveEventPrompt,
} from "./live-event-delivery.js";

const entry: PendingLiveEventContext = {
  deliveryId: "delivery",
  agentInstanceId: "agent",
  listener: {
    id: "event-listener.00000000-0000-4000-8000-000000000001",
    eventId: "live-event.00000000-0000-4000-8000-000000000001",
    enabled: true,
    responseMode: "next-prompt",
    messagePrefix: "Please inspect this.",
  },
  occurrence: {
    occurrenceId: "00000000-0000-4000-8000-000000000001",
    eventId: "live-event.00000000-0000-4000-8000-000000000001",
    kind: "track.playing_clip_changed",
    sequence: 1,
    projectRevision: 7,
    observedAt: "2026-08-29T18:00:00.000Z",
    target: {
      trackReference: "00000000-0000-4000-8000-000000000010",
      track: { name: "Keys" },
    },
    summary: "Keys started Session clip 1.",
    previous: { state: "stopped" },
    current: { state: "session-clip", slotIndex: 0, clipName: "Verse" },
  },
};

describe("Live event delivery formatting", () => {
  it("sends automatic events as the message prefix and full occurrence JSON", () => {
    const nextPrompt = constructNextPromptLiveEventContext([entry]);
    const automatic = formatAutomaticLiveEventPrompt({
      ...entry,
      listener: { ...entry.listener, responseMode: "automatic" },
    });
    const occurrenceJson = JSON.stringify(entry.occurrence);
    const adjacent = `Please inspect this.\n${occurrenceJson}`;

    expect(automatic).toContain(adjacent);
    expect(automatic).toMatch(
      /^<live-event-trigger delivery-id="delivery" occurrence-id="/u,
    );
    expect(automatic).toContain("</live-event-trigger>");
    expect(nextPrompt.additionalContext).toContain(adjacent);
    expect(automatic).toContain('"slotIndex":0');
    expect(automatic).toContain('"clipName":"Verse"');
    expect(automatic).toContain('"name":"Keys"');
    expect(automatic).toContain('"state":"stopped"');
    expect(automatic).toContain('"observedAt":"2026-08-29T18:00:00.000Z"');
    expect(automatic).toContain('"sequence":1');
    expect(automatic).not.toContain("[Internal Live event");
    expect(automatic).not.toContain("Inspect current Live state");
  });

  it("gives the trigger priority within the shared character and context budgets", () => {
    const request = {
      ...entry,
      listener: { ...entry.listener, responseMode: "automatic" as const },
    };
    const trigger = formatAutomaticLiveEventPrompt(request);
    const contextSnapshot = [2, 3].map((sequence) => ({
      ...entry,
      listener: { ...entry.listener, id: `wire-${sequence}` },
      occurrence: {
        ...entry.occurrence,
        occurrenceId: `context-${sequence}`,
        sequence,
      },
      preparedContext: "prepared context".repeat(100),
    }));
    const maximumContextCharacters = trigger.length + 900;
    const prompt = formatAutomaticLiveEventPrompt(
      { ...request, contextSnapshot },
      { maximumContexts: 1, maximumContextCharacters },
    );
    expect(prompt.startsWith(trigger)).toBe(true);
    expect(prompt.length).toBeLessThanOrEqual(maximumContextCharacters);
    expect(prompt).toContain("context-3");
    expect(prompt).not.toContain("context-2");
    expect(prompt).toContain("[truncated]");
    expect(
      formatAutomaticLiveEventPrompt(
        { ...request, contextSnapshot },
        { maximumContextCharacters: trigger.length },
      ),
    ).toBe(trigger);
  });

  it("keeps bounded ordered discrete occurrences", () => {
    const second = {
      ...entry,
      deliveryId: "delivery-2",
      occurrence: {
        ...entry.occurrence,
        occurrenceId: "00000000-0000-4000-8000-000000000002",
        sequence: 2,
        observedAt: "2026-08-29T18:00:01.000Z",
        summary: "second",
      },
    };
    const result = constructNextPromptLiveEventContext([second, entry], {
      maximumContexts: 2,
    });
    expect(result.deliveryIds).toEqual(["delivery", "delivery-2"]);
    expect(result.additionalContext!.indexOf('"sequence":1')).toBeLessThan(
      result.additionalContext!.indexOf('"sequence":2'),
    );
  });
});
