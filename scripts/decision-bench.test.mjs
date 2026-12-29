import { expect, it } from "vitest";
import { cacheTiming, score, timing, validate } from "./decision-bench.mjs";
import {
  cases,
  observation,
  prompt,
  roleCases,
  roleTrials,
} from "./decision-cases.mjs";

it("reverses the policy without changing evidence or leaking a query into demonstrations", () => {
  for (const trial of roleTrials) {
    const rows = roleCases(...trial);
    for (const row of rows.filter((r) => r.policy === "normal")) {
      const opposite = rows.find(
        (r) => r.id === row.id && r.policy === "inverse",
      );
      const input = row.state.split("Now: ")[1];
      expect(opposite.state.endsWith(`Now: ${input}`)).toBe(true);
      expect(row.state).not.toContain(`\n${input} ->`);
      expect(opposite.criteria).toEqual(row.criteria);
      expect(opposite.accepted).not.toEqual(row.accepted);
      expect(opposite.state).not.toEqual(row.state);
    }
  }
});

it("separates repeated prompts from partial cache hits and unknown cache status", () => {
  const result = {
    usage: { input_tokens: 100 },
    prompt_eval_cached_count: 100,
  };
  expect(
    cacheTiming([
      { ms: 7, result },
      { ms: 80, result: { ...result, prompt_eval_cached_count: 10 } },
      { ms: 20 },
    ]),
  ).toMatchObject({
    fullyCached: { n: 1, p95: 7 },
    notFullyCached: { n: 1, p95: 80 },
  });
});

it("counts timeouts as missed deadlines rather than fast responses", () => {
  const rows = Array.from({ length: 19 }, (_, i) => ({ ms: 132 + i }));
  expect(timing([...rows, { error: "timeout" }])).toMatchObject({
    p95: 150,
    p99: null,
    misses: [20, 1, 1],
  });
});

it("requires both policy responses to be acceptable and excludes overlapping pairs", () => {
  const a = {
    id: 1,
    action: "maintain",
    accepted: ["maintain"],
    correct: true,
  };
  const b = { ...a, accepted: ["fill"], correct: false };
  const shared = { ...a, accepted: ["fill", "maintain"] };
  expect(score([a, b, shared]).pairs).toEqual([0, 1]);
  expect(
    score([a, { ...b, action: "fill", correct: true }, shared]).pairs,
  ).toEqual([1, 1]);
});

it("does not score truncated input or partial decision distributions", () => {
  const questions = { q: { criteria: { yes: "yes", no: "no" } } };
  const answers = { q: { choice: "yes", probabilities: { yes: 1 } } };
  expect(() =>
    validate({ answers, usage: { truncated: true } }, questions),
  ).toThrow("input limit");
  expect(() => validate({ answers }, questions)).toThrow(
    "invalid distribution",
  );
});

it("keeps silence distinct from missing evidence and holds out whole situations", () => {
  const ids = (split) =>
    new Set(cases.filter((c) => c.split === split).map((c) => c.id));
  expect([...ids("held")].filter((id) => ids("dev").has(id))).toEqual([]);
  for (const format of ["tiny", "compact", "rich"]) {
    const render = (item) => prompt(observation(item), "answer", format);
    expect(render(cases.find((c) => c.values === null))).not.toEqual(
      render(cases.find((c) => c.values?.[1] === 0)),
    );
  }
});
