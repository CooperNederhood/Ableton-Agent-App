import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { timing, validate } from "../decision-bench.mjs";

const sections = [
  [1, 8, "embers"],
  [9, 16, "pocket"],
  [17, 24, "embers"],
  [25, 32, "overdrive"],
  [33, 33, "silence"],
];
export const cases = sections.flatMap(([start, end, expected]) =>
  Array.from({ length: end - start + 1 }, (_, i) => ({
    bar: start + i,
    expected,
    kind: i
      ? "stable"
      : start === 1
        ? "initial"
        : start === 33
          ? "stop"
          : "switch",
  })),
);

export async function evaluate(client, requests) {
  assert.equal(requests.length, cases.length);
  const rows = [];
  for (const [i, request] of requests.entries()) {
    const label = cases[i];
    const row = {
      ...label,
      request: { model: client.model, ...request },
      correct: false,
    };
    const start = performance.now();
    try {
      row.result = await client.ask(request);
      validate(row.result, request.questions);
      assert.deepEqual(
        Object.keys(row.result.answers),
        ["response"],
        "Unexpected model answers",
      );
      const answer = row.result.answers.response;
      assert.equal(
        Object.keys(answer.probabilities).length,
        4,
        "Unexpected options",
      );
      row.choice = answer.choice;
      row.expectedProbability = answer.probabilities[label.expected];
      row.correct = row.choice === label.expected;
    } catch (error) {
      row.error = error.message || String(error);
    }
    row.ms = performance.now() - start;
    rows.push(row);
  }
  return rows;
}

export function score(rows) {
  assert.equal(rows.length, cases.length);
  const count = (group) =>
    `${group.filter((r) => r.correct).length}/${group.length}`;
  const valid = rows.filter((r) => !r.error);
  const tokens = rows
    .map((r) => r.result?.usage?.input_tokens)
    .filter(Number.isFinite);
  const { p50, p95 } = timing(valid);
  return {
    accuracy: count(rows),
    ...Object.fromEntries(
      ["initial", "switch", "stable", "stop"].map((kind) => [
        kind,
        count(rows.filter((r) => r.kind === kind)),
      ]),
    ),
    misses: sections.map(([start, end, expected]) => ({
      start,
      end,
      expected,
      bars: rows
        .slice(start - 1, end)
        .filter((r) => !r.correct)
        .map((r) => r.bar),
    })),
    meanExpectedProbability: valid.length
      ? valid.reduce((sum, r) => sum + r.expectedProbability, 0) / valid.length
      : null,
    latencyMs: { p50, p95 },
    inputTokens: {
      reported: tokens.length,
      total: tokens.length ? tokens.reduce((a, b) => a + b) : null,
    },
    failures: rows.length - valid.length,
  };
}

function permutations(keys) {
  if (!keys.length) return [[]];
  return keys.flatMap((key) =>
    permutations(keys.filter((other) => other !== key)).map((rest) => [
      key,
      ...rest,
    ]),
  );
}

export async function evaluateOrders(client, prompts) {
  const orders = [];
  for (const order of permutations(
    Object.keys(prompts[0].questions.response.criteria),
  )) {
    const reordered = prompts.map(({ state, questions: { response } }) => ({
      state,
      questions: {
        response: {
          ...response,
          criteria: Object.fromEntries(
            order.map((key) => [key, response.criteria[key]]),
          ),
        },
      },
    }));
    const rows = await evaluate(client, reordered);
    orders.push({ order, rows, summary: score(rows) });
  }
  const correct = orders.map(
    ({ rows }) => rows.filter((row) => row.correct).length,
  );
  const changedBars = cases
    .filter(
      (_, i) =>
        new Set(orders.map((o) => o.rows[i].choice).filter(Boolean)).size > 1,
    )
    .map((c) => c.bar);
  return {
    orders,
    summary: {
      accuracy: `${correct.reduce((a, b) => a + b)}/${orders.length * cases.length}`,
      worst: `${Math.min(...correct)}/${cases.length}`,
      perfectOrders: correct.filter((n) => n === cases.length).length,
      changedBars,
      failures: orders.reduce((n, o) => n + o.summary.failures, 0),
    },
  };
}

export function compare(before, after) {
  assert.equal(before.digest, after.digest, "Different datasets");
  assert.equal(before.model.digest, after.model.digest, "Different models");
  const changed = Object.keys(after.variants).filter(
    (key) => before.variants[key] !== after.variants[key],
  );
  assert.equal(changed.length, 1, "Change exactly one representation");
  const [field] = changed;
  const shifts = after.rows.map((row, i) => {
    const prior = before.rows[i];
    assert.equal(prior.bar, row.bar);
    for (const key of ["state", "choices", "instructions"]) {
      if (key === field) continue;
      const part = (r) =>
        key === "state"
          ? r.request.state
          : key === "choices"
            ? Object.entries(r.request.questions.response.criteria)
            : r.request.questions.response.instructions;
      assert.deepEqual(
        part(prior),
        part(row),
        `Changed ${key} at bar ${row.bar}`,
      );
    }
    return {
      bar: row.bar,
      from: prior.choice ?? null,
      to: row.choice ?? null,
      deltaExpectedProbability:
        prior.error || row.error
          ? null
          : row.expectedProbability - prior.expectedProbability,
    };
  });
  return {
    field,
    changedBars: shifts.filter((r) => r.from !== r.to).map((r) => r.bar),
    shifts,
  };
}
