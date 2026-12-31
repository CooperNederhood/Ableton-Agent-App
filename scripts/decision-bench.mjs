import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  cases,
  actions,
  prompt,
  observation,
  rules,
  roleCases,
  roleTrials,
} from "./decision-cases.mjs";

const base = "http://127.0.0.1:11439";
const root = resolve(".test-artifacts/decision-bench");
const snapshots = {
  core: ["laya-coreml", "fff78b2d9750c6b748fe8c90fcbf8bed0a1522a9"],
  ane: [
    "laya-multilingual-coreml-ane",
    "39d6a9b3d0f67f06da74fbade6121ea134cbdb21",
  ],
};
const choice = (instructions, criteria) => ({
  type: "choice",
  instructions,
  criteria,
});
const short = Object.fromEntries(Object.keys(actions).map((k) => [k, k]));

export async function provider(model) {
  if (["rules", "hold", "idle"].includes(model)) return { model, close() {} };
  if (snapshots[model]) {
    const [name, rev] = snapshots[model];
    const child = spawn(
      `${root}/setup/env/bin/python`,
      ["scripts/decision-coreml.py", name, rev],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    const read = async () => {
      const { value, done } = await lines.next();
      assert(!done, "Core ML worker exited");
      return JSON.parse(value);
    };
    const ready = await read();
    assert(ready.ready);
    return {
      model,
      name,
      rev,
      ready,
      pid: child.pid,
      async ask(request) {
        child.stdin.write(JSON.stringify(request) + "\n");
        return read();
      },
      close() {
        child.stdin.end();
      },
    };
  }
  const inventory = await (await fetch(base + "/api/tags")).json();
  const tag = inventory.models.find(
    (m) => m.name === (model.includes(":") ? model : model + ":latest"),
  );
  assert(tag, `Missing Ollama model ${model}`);
  const version = await (await fetch(base + "/api/version")).json();
  return {
    model,
    tag,
    version,
    async ask(request) {
      const response = await fetch(base + "/v1/systemone", {
        method: "POST",
        redirect: "error",
        body: JSON.stringify({ model, ...request }),
        headers: { "Content-Type": "application/json" },
        signal: globalThis.AbortSignal.timeout(10000),
      });
      return response.json();
    },
    async close() {
      const res = await fetch(base + "/api/generate", {
        method: "POST",
        body: JSON.stringify({ model, keep_alive: 0 }),
      });
      if (!res.ok) throw Error(await res.text());
    },
  };
}

export function validate(result, questions) {
  if (result.error) throw Error(result.error);
  if (
    result.usage?.truncated ||
    result.usage?.state_tokens_dropped ||
    result.usage?.collapsed_options
  )
    throw Error("input limit");
  for (const [k, q] of Object.entries(questions)) {
    const a = result.answers?.[k];
    assert(a && Object.hasOwn(q.criteria, a.choice), "invalid choice");
    const p = Object.keys(q.criteria).map((key) => a.probabilities?.[key]);
    assert(
      p.every((x) => Number.isFinite(x) && x >= 0 && x <= 1) &&
        Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 0.01,
      "invalid distribution",
    );
  }
}

export function timing(rows) {
  const ms = rows.map((r) => (r.error ? Infinity : r.ms)).sort((a, b) => a - b);
  const percentile = (q) => {
    const value = ms[Math.ceil(ms.length * q) - 1];
    return Number.isFinite(value) ? value : null;
  };
  return {
    n: rows.length,
    errors: rows.filter((r) => r.error).length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    misses: [50, 150, 500].map((limit) => ms.filter((x) => x > limit).length),
  };
}

export function cacheTiming(rows) {
  const measured = rows.filter(
    ({ result, error }) =>
      !error &&
      Number.isFinite(result?.prompt_eval_cached_count) &&
      result.usage?.input_tokens > 0,
  );
  if (!measured.length) return {};
  const full = ({ result }) =>
    result.prompt_eval_cached_count >= result.usage.input_tokens;
  return {
    fullyCached: timing(measured.filter(full)),
    notFullyCached: timing(measured.filter((row) => !full(row))),
  };
}

export function score(rows) {
  const clean = rows.filter((r) => !r.noisy);
  const missing = clean.filter((r) => r.accepted.includes("abstain"));
  const paired = clean.flatMap((a, i) =>
    clean
      .slice(i + 1)
      .filter(
        (b) => a.id === b.id && !a.accepted.some((v) => b.accepted.includes(v)),
      )
      .map((b) => a.correct && b.correct),
  );
  const noisy = rows.filter((r) => r.noisy);
  const stable = noisy.filter(
    (r) =>
      r.action &&
      clean.some(
        (c) => r.id === c.id && r.policy === c.policy && c.action === r.action,
      ),
  );
  return {
    ...timing(clean),
    correct: clean.filter((r) => r.correct).length,
    pairs: [paired.filter(Boolean).length, paired.length],
    violations: clean.filter((r) => r.forbidden).length,
    requiredAbstentions: [
      missing.filter((r) => r.action === "abstain").length,
      missing.length,
    ],
    abstained: clean.filter((r) => r.action === "abstain").length,
    stable: [stable.length, noisy.length],
  };
}

function requestFor(item, format, noisy, beat) {
  const o = observation(item, noisy);
  const criteria = format === "tiny" ? short : actions;
  return {
    state:
      (beat === undefined ? "" : `Beat ${beat}: `) +
      prompt(o, item.policy, format),
    questions: {
      response: choice(
        format === "tiny"
          ? "Drums?"
          : "Next drum action? Fill only in answer mode with at least one beat of rest. Abstain if missing.",
        noisy
          ? Object.fromEntries(Object.entries(criteria).reverse())
          : criteria,
      ),
    },
  };
}

async function run(p, mode, format, dir, signal) {
  const path = `${dir}/results.jsonl`;
  const log = async (row) => {
    await appendFile(path, JSON.stringify(row) + "\n");
    return row;
  };
  async function ask(req, meta, baseline) {
    const start = performance.now();
    let result, error, action;
    if (p.ask) {
      try {
        result = await p.ask(req);
        validate(result, req.questions);
        action = result.answers.response?.choice;
      } catch (e) {
        error = e.message;
      }
    } else action = baseline();
    const ms = performance.now() - start + (meta.lateMs ?? 0);
    return log({
      ...meta,
      ms,
      result,
      error,
      action,
      correct: meta.accepted?.includes(action),
      forbidden: action === "fill" && !meta.allowFill,
    });
  }
  const trial = (item, noisy = false, lateMs = 0, beat) =>
    ask(
      requestFor(item, format, noisy, beat),
      {
        id: item.id,
        policy: item.policy,
        split: item.split,
        accepted: item.accepted,
        noisy,
        lateMs,
        beat,
        allowFill: item.policy === "answer" && item.values?.[7] >= 1,
      },
      () =>
        p.model === "rules"
          ? rules(observation(item, noisy), item.policy)
          : "maintain",
    );
  const first = await ask(
    {
      state: "Volume is loud",
      questions: {
        response: choice("Volume?", { high: "loud", low: "quiet" }),
      },
    },
    { probe: true },
    () => "high",
  );
  assert(!first.error, first.error);
  const summary = { firstMs: first.ms, probe: first.action };
  if (mode === "dev" || mode === "held") {
    const rows = [],
      facts = [];
    for (const item of cases.filter((c) => c.split === mode)) {
      for (const noisy of [false, true]) rows.push(await trial(item, noisy));
      if (item.policy !== "space") continue;
      const o = observation(item);
      const truth = o.missing
        ? "unknown"
        : o.now > o.before
          ? "up"
          : o.now < o.before
            ? "down"
            : "steady";
      const q = choice("Lead hit density change?", {
        up: "more",
        down: "fewer",
        steady: "same",
        unknown: "missing",
      });
      const r = await ask(
        { state: prompt(o, item.policy, format), questions: { response: q } },
        { fact: item.id, truth },
        () => {
          if (p.model !== "rules") return "steady";
          if (o.missing) return "unknown";
          return ["down", "steady", "up"][Math.sign(o.now - o.before) + 1];
        },
      );
      facts.push(r.action === truth);
    }
    Object.assign(summary, score(rows), {
      facts: [facts.filter(Boolean).length, facts.length],
    });
  } else if (mode === "roles") {
    assert(p.ask, "Roles require a decision model");
    for (const [style, count, reuse] of roleTrials) {
      const key = `${style}/${count}/${reuse ? "shared" : "changing"}`;
      const rows = [];
      for (const { state, question, criteria, ...meta } of roleCases(
        style,
        count,
        reuse,
      )) {
        signal.throwIfAborted();
        rows.push(
          await ask(
            { state, questions: { response: choice(question, criteria) } },
            { key, ...meta, state, question, criteria },
          ),
        );
      }
      const tokens = rows
        .filter((r) => !r.error)
        .map((r) => r.result.usage.input_tokens);
      summary[key] = {
        ...score(rows),
        ...cacheTiming(rows),
        tokens: tokens.length
          ? [Math.min(...tokens), Math.max(...tokens)]
          : null,
        byRole: Object.fromEntries(
          ["beat", "bar", "event"].map((role) => [
            role,
            score(rows.filter((r) => r.role === role)),
          ]),
        ),
      };
    }
  } else if (mode === "sweep") {
    for (const count of [1, 4, 8])
      for (const target of [64, 128, 256, 512, 1024]) {
        const key = `${target}/${count}`;
        const questions = Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            "q" + i,
            choice("Busy?", { yes: "busy", no: "quiet" }),
          ]),
        );
        const send = (n, i) =>
          ask(
            {
              state: `Lead ${target}-${count}-${i} busy` + " beat".repeat(n),
              questions,
            },
            { key, i, n },
          );
        const empty = await send(0, -3);
        const overhead = empty.result?.usage?.input_tokens;
        if (empty.error || !overhead || overhead > target + 5) {
          summary[key] = empty.error ?? `min tokens ${overhead}`;
          continue;
        }
        const sample = await send(16, -2);
        const slope = (sample.result?.usage?.input_tokens - overhead) / 16;
        if (sample.error || !(slope > 0)) {
          summary[key] = sample.error ?? "unknown token count";
          continue;
        }
        const n = Math.max(0, Math.round((target - overhead) / slope));
        const warm = await send(n, -1);
        const tokens = warm.result?.usage?.input_tokens;
        if (
          warm.error ||
          Math.abs(tokens - target) > Math.max(8, target * 0.1)
        ) {
          summary[key] = warm.error ?? `unmatched ${tokens}`;
          continue;
        }
        const rows = [];
        for (let i = 0; i < 30; i++) rows.push(await send(n, i));
        summary[key] = { ...timing(rows), ...cacheTiming(rows), tokens };
      }
  } else {
    const items = cases.filter((c) => c.split === "held");
    const rows = [];
    const started = performance.now();
    const resources = [];
    let activeMs = 0;
    const sample = async (n) => {
      const start = performance.now();
      for (let i = 0; i < n; i++) {
        signal.throwIfAborted();
        const delay = start + 500 * i - performance.now();
        if (delay > 0) await sleep(delay);
        if (delay <= -500) {
          rows.push(await log({ error: "skipped beat", i }));
          continue;
        }
        const late = Math.max(0, performance.now() - start - 500 * i);
        const row = await trial(
          items[rows.length % items.length],
          Math.floor(rows.length / items.length) % 2 === 1,
          late,
          rows.length + 1,
        );
        rows.push(row);
        if (i % 10 === 0) {
          const ps = execFileSync("ps", ["-axo", "pid,ppid,%cpu,rss,comm"], {
            encoding: "utf8",
          }).split("\n");
          const totals = {};
          for (const line of ps) {
            const [pid, , cpu, rss] = line.trim().split(/\s+/);
            const group = /Live 11 Suite/.test(line)
              ? "live"
              : Number(pid) === process.pid
                ? "driver"
                : Number(pid) === p.pid || (p.tag && /ollama$/.test(line))
                  ? "inference"
                  : null;
            if (!group) continue;
            const stat = (totals[group] ??= { cpu: 0, rssMiB: 0 });
            stat.cpu += Number(cpu);
            stat.rssMiB += Number(rss) / 1024;
          }
          resources.push(totals);
          await log({ resourceSample: rows.length, totals });
        }
      }
      activeMs += performance.now() - start;
    };
    if (mode === "live") {
      const { withLoad } = await import("./decision-live.mjs");
      summary.passes = await withLoad(
        dir,
        signal,
        sample,
        p.model === "idle" ? 1 : 10,
      );
    } else await sample(1000);
    const completed = rows.filter((r) => !r.error);
    Object.assign(summary, timing(rows), {
      elapsedMs: performance.now() - started,
      activeMs,
      throughput: (completed.length * 1000) / activeMs,
      completed: timing(completed),
      ...cacheTiming(rows),
      skipped: rows.filter((r) => r.error === "skipped beat").length,
      resources: Object.fromEntries(
        Object.keys(resources[0]).map((group) => {
          const stats = resources.map((r) => r[group]).filter(Boolean);
          return [
            group,
            {
              meanCpu: stats.reduce((sum, s) => sum + s.cpu, 0) / stats.length,
              peakRssMiB: Math.max(...stats.map((s) => s.rssMiB)),
            },
          ];
        }),
      ),
    });
  }
  return summary;
}

if (import.meta.main) {
  const {
    values: { model, mode, format },
  } = parseArgs({
    options: {
      model: { type: "string" },
      mode: { type: "string", default: "dev" },
      format: { type: "string", default: "compact" },
    },
  });
  assert(
    [
      "idle",
      "hold",
      "rules",
      "laya",
      "tev1:0.8b",
      "tev1:4b",
      "nimble",
      "d1-omni:600m",
      "d1:2b",
      "core",
      "ane",
    ].includes(model),
    "Supply --model from the benchmark shortlist",
  );
  assert(
    ["dev", "held", "roles", "sweep", "pace", "live"].includes(mode) &&
      ["rich", "compact", "tiny"].includes(format),
  );
  const abort = new globalThis.AbortController();
  for (const s of ["SIGINT", "SIGTERM"]) process.once(s, () => abort.abort());
  const dir = `${root}/${Date.now()}-${model.replace(":", "-")}-${mode}-${format}`;
  await mkdir(dir, { recursive: true });
  const start = performance.now();
  const p = await provider(model);
  try {
    await writeFile(
      `${dir}/manifest.json`,
      JSON.stringify({
        mode,
        format,
        p,
        setupMs: performance.now() - start,
        node: process.version,
        host: execFileSync(
          "sysctl",
          ["-n", "machdep.cpu.brand_string", "hw.memsize"],
          { encoding: "utf8" },
        ),
      }),
    );
    const summary = await run(p, mode, format, dir, abort.signal);
    await writeFile(`${dir}/summary.json`, JSON.stringify(summary, null, 2));
    console.log(dir, JSON.stringify(summary));
  } finally {
    await p.close();
  }
}
