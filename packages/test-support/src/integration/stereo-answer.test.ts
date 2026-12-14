import { describe, expect, it } from "vitest";
import { agentListeningFixture } from "./agent-listening-test-support.js";
import { createDefaultAssertions } from "./assertions.js";
import { matchesStereoAnswer } from "./stereo-answer.js";

const positions = { "clip-1": "right", "clip-2": "center", "clip-3": "left" };
const widths = { "clip-4": "wide", "clip-5": "inverted", "clip-6": "mono" };
const switches = {
  "clip-7": "left-1/8",
  "clip-8": "left-1/4",
  "clip-9": "left-1/2",
};
const answer = "**Clip‑3**: hard L\n- `clip-1`: RIGHT\nClip 2 — centred";

describe("stereo answer assignments", () => {
  it.each([
    [positions, answer],
    [
      switches,
      "clip-7: starts left, switches every 1/8\nclip-8: starts left, switches every 1/4\nclip-9: starts left, switches every 1/2\n\nClip-9 is the least certain: only one side switch fell inside the 4-beat capture.",
    ],
    [
      positions,
      "clip-1: hard right (balance +1, left RMS 0)\nclip-2: centered (balance 0, L/R correlation 1)\nclip-3: hard left (balance −1, right RMS 0)",
    ],
    [
      widths,
      "clip-4: wide stereo. Correlation is 0.07.\nclip-5: opposite polarity, cancels in mono. Side share and mono loss are both 1.0.\nclip-6: mono. Correlation is +1.0.",
    ],
    [
      positions,
      "clip-1: hard right (left RMS 0, right 0.35, balance +1)\nclip-2: centered (L and R RMS both 0.243, balance 0)\nclip-3: hard left (left RMS 0.35, right 0, balance −1)",
    ],
    [
      switches,
      "clip-7: starts left, switches every 1/8. Left and right alternate on each hat.\nclip-8: starts left, switches every 1/4. Two hats left, then two right.\nclip-9: starts left, switches every 1/2. Four hats left, then four right.",
    ],
    [
      positions,
      "clip-1: hard right (L silent)\nclip-2: centre, equal left and right\nclip-3: left",
    ],
    [
      widths,
      "clip-4: wide stereo\nclip-5: opposite polarity (mono cancellation)\nclip-6: mono",
    ],
    [
      switches,
      "clip-7 starts left and alternates L/R every eighth\nclip-8 starts left, switches every quarter\nclip-9 L every half note",
    ],
    [positions, "clip-1 hard right, clip-2 centered, and clip-3 left."],
    [positions, "Clip 2: L = R; clip 3 is hard left; clip 1 is hard right"],
    [
      widths,
      "Wide stereo: clip-4; clip 6 — dual mono; clip-5: opposite polarity, cancels in mono",
    ],
    [
      widths,
      "| clip-5 | out of phase (nulls when summed to mono) |\n| clip-4 | decorrelated |\n| clip-6 | identical channels |",
    ],
    [widths, "clip-4 stereo spread\nclip-5 phase inversion\nclip-6 is in mono"],
    [
      switches,
      "clip-9 L ½; clip-8 left first, quarter notes; clip-7 L → R every 1/8",
    ],
    [
      switches,
      "Clip-7 starts left every eighth note\nClip-8 left every beat\nClip-9 starts left every 2 beats",
    ],
    [
      switches,
      "Clip 7 starts L; switches every ½ beat\nClip 8 L, switches every crotchet\nClip 9 L, switches every minim",
    ],
  ] as const)("accepts equivalent prose for %j", (expected, text) => {
    expect(matchesStereoAnswer(text, expected)).toBe(true);
  });

  it.each([
    [positions, "clip-1 left\nclip-2 center\nclip-3 right"],
    [
      switches,
      "clip-7 left 1/8; clip-8 left 1/4; clip-9 left 1/2\nActually clip-9 switches every quarter.",
    ],
    [positions, "clip-1 right\nclip-2 center"],
    [positions, "clip-1 not right, clip-2 center, clip-3 left"],
    [positions, "clip-1 left or right; clip-2 center; clip-3 left"],
    [positions, "clip-1 right; actually left\nclip-2 center\nclip-3 left"],
    [positions, `${answer}\nclip-2 hard right`],
    [widths, "clip-4 stereo; clip-5 inverted; clip-6 mono"],
    [widths, "clip-4 wide; clip-5 mono and inverted; clip-6 mono"],
    [widths, "clip-4 wide; clip-5 mono; clip-6 opposite polarity"],
    [switches, "clip-7 1/8; clip-8 1/4; clip-9 1/2"],
    [switches, "clip-7 left 1/4; clip-8 left 1/2; clip-9 left 1/1"],
    [switches, "clip-7 left 1/8; clip-8 right 1/4; clip-9 left 1/2"],
    [switches, "clip-7 left 1/8 or 1/4; clip-8 left 1/4; clip-9 left 1/2"],
    [
      switches,
      "clip-7 returns left every 1/8; clip-8 left 1/4; clip-9 left 1/2",
    ],
    [
      switches,
      "clip-7 left every 1/8; clip-8 left every 1/4; clip-9 left every 1/2 beat",
    ],
  ] as const)(
    "rejects incomplete or contradictory assignments: %s %s",
    (expected, text) => {
      expect(matchesStereoAnswer(text, expected)).toBe(false);
    },
  );
});

function stereoTurn() {
  const { input, turn, records, start } = agentListeningFixture();
  const baseline = input.baseline.sources!.a!;
  if (!("loadedMediaPath" in baseline))
    throw new Error("Expected audio fixture");
  const sources = Object.keys(positions).map((id, slotIndex) => {
    const source = { ...baseline.source, clipId: id, slotIndex };
    const passId = `pass-${slotIndex}`;
    const contextId = `context-${slotIndex}`;
    const [call, result] = structuredClone(records);
    if (call?.kind !== "tool_call" || result?.kind !== "tool_result")
      throw new Error("Missing start");
    for (const row of [call, result]) {
      row.id += id;
      row.correlationId = row.toolCallId = `start-${id}`;
    }
    const target = call.arguments.target;
    if (!target || typeof target !== "object")
      throw new Error("Missing target");
    call.arguments.target = {
      ...target,
      expectedClipReference: id,
      expectedClipName: id,
      sceneIndex: slotIndex,
    };
    const summary = structuredClone(start.summaries[0]!);
    summary.readTarget.contextId = contextId;
    summary.source.geometry!.tempoBpm = 120;
    summary.stereo = {
      balance: 1 - slotIndex,
      rms: [0.1, 0.2],
      correlation: null,
      monoLoss: 0.5,
      sideShare: 0.5,
      bands: null,
    };
    result.result = {
      result: {
        content: {
          action: start.action,
          job: { ...start.job, passId, contextIds: [contextId] },
          summaries: [summary],
        },
      },
    };
    return {
      id,
      source,
      call,
      result,
      summary,
      capture: { ...turn.captures[0]!, source, passId, endSample: 96000 },
      context: { ...turn.contexts[0]!, source, passId, contextId },
    };
  });
  const message = records.find((row) => row.kind === "message")!;
  message.content = answer;
  const history = [
    ...sources.flatMap(({ call, result }) => [call, result]),
    message,
    records.at(-1)!,
  ];
  const observed = {
    ...turn,
    assistantText: answer,
    captures: sources.map(({ capture }) => capture).reverse(),
    contexts: sources.map(({ context }) => context),
    agentListening: { ...turn.agentListening!, records: history },
  };
  return {
    sources,
    message,
    observed,
    check: () =>
      createDefaultAssertions().evaluate(
        { name: "stereo-answer", parameters: positions },
        {
          ...input,
          turn: observed,
          turns: [observed],
          baseline: {
            ...input.baseline,
            sources: Object.fromEntries(
              sources.map(({ id, source }) => [id, { ...baseline, source }]),
            ),
          },
        },
      ),
  };
}

it("requires three attributable summaries before the final assistant answer, regardless of capture order", () => {
  const { check, sources, observed, message } = stereoTurn();
  expect(check()).toMatchObject({ passed: true });
  const first = sources[0]!;
  first.result.occurredAt = message.occurredAt;
  expect(check().passed).toBe(false);
  first.result.occurredAt = first.call.occurredAt;
  first.capture.listenerId = "foreign";
  expect(check().passed).toBe(false);
  first.capture.listenerId = "listener";
  first.summary.stereo!.balance = null;
  expect(check().passed).toBe(false);
  first.summary.stereo!.balance = 1;
  expect(check().passed).toBe(true);
  observed.agentListening.records.unshift({
    ...message,
    id: "progress",
    occurredAt: "2026-11-05T00:00:01.000Z",
  });
  message.content = "Done.";
  observed.assistantText = `${answer}\n\nDone.`;
  expect(check().passed).toBe(false);
});
