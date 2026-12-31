import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSyntheticMetricRecordStreamFixture } from "@ableton-agent/protocol/testing";
import {
  names,
  readLoops,
  replay,
  schema,
  setHash,
} from "./decision-dataset.mjs";
import { requests } from "./decision-prompts.mjs";
import { synthDrumPreset } from "../../packages/agent-config/src/schemas.ts";
import {
  decisionRequest,
  decisionState,
} from "../../packages/runtime/src/decision-model.ts";
import {
  cases,
  compare,
  evaluate,
  evaluateOrders,
  score,
} from "./decision-score.mjs";

const loops = names.map((name, index) => ({
  name,
  loopStart: 0,
  loopEnd: 8,
  notes: Array.from({ length: [9, 27, 40][index] }, (_, i) => ({
    pitch: 36 + (i % 4),
    startTime: (i % 32) / 4,
    velocity: 80,
    duration: 0.2,
  })),
}));
const variants = { state: "means", choices: "short", instructions: "brief" };
const observation = (x) => ({
  current: { "level-grid/v1": [x, x], "attack-activity-grid/v1": [0.25] },
});
const observations = Array.from({ length: 33 }, (_, i) => observation(i / 100));

it("reads every MIDI page while excluding muted and out-of-loop hits", async () => {
  const live = {
    async inspectMidiNotes({ sceneIndex, offset, expectedClipReference }) {
      const hits = loops[sceneIndex].notes;
      const notes = [
        { ...hits[0], mute: true },
        ...hits,
        { ...hits[0], startTime: 8 },
      ];
      return {
        offset,
        clip: { reference: expectedClipReference },
        totalNotes: notes.length,
        notes: notes.slice(offset, offset + 7),
      };
    },
  };
  const clips = names.map((expectedClipName, sceneIndex) => ({
    expectedClipName,
    sceneIndex,
    expectedClipReference: `clip-${sceneIndex}`,
  }));
  expect(
    await readLoops(live, {}, clips, () => ({
      settings: { loopStart: 0, loopEnd: 8 },
    })),
  ).toEqual(loops);
});

it("replays through the final nonzero tail and rejects an unsealed capture", async () => {
  const dir = await mkdtemp(join(tmpdir(), "decision-replay-"));
  const path = join(dir, "capture.jsonl");
  const file = await open(path, "wx");
  const write = (value) => file.writeFile(JSON.stringify(value) + "\n");
  try {
    const alignment = {
      version: 1,
      coordinate: "transport-beats",
      meter: { numerator: 4, denominator: 4 },
      barOriginBeat: 0,
      tempoBpm: 120,
      tempoEvidence: "message-rate-monitored-constant",
      provenance: "capture-snapshot/v1",
    };
    const level = Array.from({ length: 33 * 16 }, (_, index) => {
      const startSample = 100000 + index * 6000;
      const x = index >= 32 * 16 ? 0.001 : 0.25;
      return {
        index,
        support: { startSample, endSample: startSample + 6000 },
        peak: [x, x],
        rms: [x, x],
      };
    });
    const stream = await createSyntheticMetricRecordStreamFixture({
      seconds: 66,
      records: { level },
      target: {
        kind: "regular",
        index: 0,
        expectedReference: "00000000-0000-4000-8000-000000000001",
      },
    });
    await write({
      schema,
      setHash,
      alignment,
      loops,
      descriptor: stream.descriptor,
    });
    for await (const chunk of stream.chunks()) await write(chunk);
    await expect(replay(path)).rejects.toThrow("33 complete bars");
    await write({ manifest: stream.manifest });
    const prompts = requests(await replay(path), variants);
    expect(prompts).toHaveLength(33);
    expect(prompts[31].state).toContain("0.25000");
    expect(prompts[32].state).toContain("0.00100");
  } finally {
    await file.close();
    await rm(dir, { recursive: true });
  }
}, 30000);

it("changes only the selected field and cannot read subsequent synth evidence", () => {
  const data = { observations, loops };
  const base = requests(data, variants);
  const relative = { ...variants, state: "relative" };
  const history = requests(data, relative);
  expect(
    requests({ ...data, observations: observations.slice(0, 9) }, relative),
  ).toEqual(history.slice(0, 9));
  expect(history[8].state).not.toEqual(base[8].state);
  expect(history[8].questions).toEqual(base[8].questions);
  const midi = requests(data, { ...variants, choices: "midi" });
  const explicit = requests(data, { ...variants, instructions: "detailed" });
  for (const [i, prompt] of base.entries()) {
    const q = prompt.questions.response;
    expect(Object.keys(q.criteria)).toEqual([
      "embers",
      "pocket",
      "overdrive",
      "silence",
    ]);
    expect(midi[i].state).toBe(prompt.state);
    expect(midi[i].questions.response.instructions).toBe(q.instructions);
    expect(midi[i].questions.response.criteria.embers).toContain("hits/beat");
    expect(explicit[i].state).toBe(prompt.state);
    expect(explicit[i].questions.response.criteria).toEqual(q.criteria);
    expect(explicit[i].questions.response.instructions).not.toBe(
      q.instructions,
    );
  }
});

it("leaves interpretation to Tev only in the numeric track", () => {
  const data = { loops, observations: [observation(0.02), observation(0.2)] };
  const shared = { state: "means", choices: "musical", instructions: "match" };
  const control = requests(data, shared);
  const numeric = requests(data, { ...shared, instructions: "guided" });
  const musical = requests(data, { ...shared, state: "musical" });
  expect(musical[0].state).toContain("intensity low, rhythmic activity high");
  expect(musical[1].state).toContain("intensity high, rhythmic activity high");
  for (const [i, prompt] of numeric.entries()) {
    expect(prompt.state).toEqual(control[i].state);
    expect(prompt.state).not.toMatch(/low|high|silence/);
    expect(musical[i].questions).toEqual(control[i].questions);
    expect(prompt.questions.response.criteria).toEqual(
      control[i].questions.response.criteria,
    );
    expect(prompt.questions.response.instructions).toContain(
      control[i].questions.response.instructions,
    );
  }
});

it("converts stereo means into numeric RMS percent and attacks per 4/4 bar without labeling the synth", () => {
  const input = {
    current: {
      "level-grid/v1": [0.12, 0.19],
      "attack-activity-grid/v1": [0.1875],
    },
  };
  const [prompt] = requests(
    { observations: [input], loops },
    { state: "percent", choices: "roles", instructions: "meter" },
  );
  expect(prompt.state).toBe("Synth: volume 16% RMS, 3 attacks per bar.");
  const [offline] = requests(
    { observations: [input], loops },
    { state: "percent", choices: "cadence", instructions: "reference" },
  );
  const config = synthDrumPreset([...loops, { name: "Empty" }]);
  const state = decisionState(
    config.monitor,
    { memory: {}, snapshot: { projection: input } },
    "dense",
    4,
    [],
  );
  const live = decisionRequest(config, config.policy, state);
  expect(live.state).toBe(offline.state);
  expect(live.instructions).toBe(offline.questions.response.instructions);
  expect(Object.keys(live.criteria)).toEqual([
    "sparse",
    "steady",
    "dense",
    "silence",
  ]);
  expect(Object.values(live.criteria)).toEqual(
    Object.values(offline.questions.response.criteria),
  );
  expect(() =>
    decisionState(
      config.monitor,
      {
        memory: {},
        snapshot: {
          projection: {
            current: { ...input.current, "level-grid/v1": [null, 0] },
          },
        },
      },
      null,
      0,
      [],
    ),
  ).toThrow("Missing synth");
});

it("exposes a first-position bias without moving descriptions between clips", async () => {
  const prompts = requests(
    { observations, loops },
    { state: "percent", choices: "cadence", instructions: "reference" },
  );
  const original = globalThis.structuredClone(prompts);
  const client = {
    model: "first",
    async ask({ questions }) {
      const keys = Object.keys(questions.response.criteria);
      const choice = keys[0];
      const probabilities = Object.fromEntries(
        keys.map((k) => [k, Number(k === choice)]),
      );
      return { answers: { response: { choice, probabilities } } };
    },
  };
  const { orders, summary } = await evaluateOrders(client, prompts);
  expect(new Set(orders.map((o) => o.order.join(","))).size).toBe(24);
  for (const { order, rows } of orders) {
    expect(Object.keys(rows[0].request.questions.response.criteria)).toEqual(
      order,
    );
    expect(rows[0].request).toEqual({ model: client.model, ...original[0] });
  }
  expect(prompts).toEqual(original);
  expect(summary).toMatchObject({
    accuracy: "198/792",
    worst: "1/33",
    perfectOrders: 0,
    changedBars: cases.map((c) => c.bar),
    failures: 0,
  });
});

it("scores all 33 decisions, including failed switches and a dropped tail input", async () => {
  const expected = ["embers", "pocket", "embers", "overdrive"]
    .flatMap((x) => Array(8).fill(x))
    .concat("silence");
  expect(cases.map((c) => c.expected)).toEqual(expected);
  let i = 0;
  const client = {
    model: "test",
    async ask({ questions }) {
      const choice = i === 8 ? "hold" : expected[i];
      const probabilities = Object.fromEntries(
        Object.keys(questions.response.criteria).map((k) => [k, 0.25]),
      );
      return {
        answers: { response: { choice, probabilities } },
        usage: { state_tokens_dropped: i++ === 32 ? 1 : 0 },
      };
    },
  };
  const rows = await evaluate(
    client,
    requests({ observations, loops }, variants),
  );
  expect(score(rows)).toMatchObject({
    accuracy: "31/33",
    initial: "1/1",
    switch: "2/3",
    stable: "28/28",
    stop: "0/1",
    failures: 2,
  });
  expect(rows[32].choice).toBeUndefined();
  const before = { digest: "same", model: { digest: "same" }, variants, rows };
  const after = {
    ...before,
    variants: { ...variants, choices: "midi" },
    rows: rows.map((r, i) =>
      i === 0 ? { ...r, choice: "pocket", expectedProbability: 0.125 } : r,
    ),
  };
  expect(compare(before, after)).toMatchObject({ changedBars: [1] });
  expect(compare(before, after).shifts[0].deltaExpectedProbability).toBe(
    -0.125,
  );
  expect(() => compare(before, { ...after, digest: "other" })).toThrow(
    "Different datasets",
  );
  const reordered = globalThis.structuredClone(before);
  reordered.variants.instructions = "changed";
  const response = reordered.rows[0].request.questions.response;
  response.criteria = Object.fromEntries(
    Object.entries(response.criteria).reverse(),
  );
  expect(() => compare(before, reordered)).toThrow("Changed choices at bar 1");
});
