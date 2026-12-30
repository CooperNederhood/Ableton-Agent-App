import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { provider } from "./decision-bench.mjs";
import { replay } from "./lib/decision-dataset.mjs";
import { requests } from "./lib/decision-prompts.mjs";
import {
  compare,
  evaluate,
  evaluateOrders,
  score,
} from "./lib/decision-score.mjs";

const {
  values: { data, model, against, "all-orders": allOrders, ...variants },
} = parseArgs({
  options: {
    data: { type: "string", default: ".test-artifacts/system-one" },
    model: { type: "string", default: "tev1:4b" },
    state: { type: "string", default: "means" },
    choices: { type: "string", default: "short" },
    instructions: { type: "string", default: "brief" },
    against: { type: "string" },
    "all-orders": { type: "boolean" },
  },
});
assert(["tev1:4b", "tev1:0.8b"].includes(model), "Expected a local Tev model");
assert(!(allOrders && against), "--against compares single-order runs only");
const dataset = await replay(join(data, "capture.jsonl"));
const prompts = requests(dataset, variants);
const before = against
  ? JSON.parse(await readFile(against, "utf8"))
  : undefined;
assert(!before?.orders, "--against requires a single-order report");
const client = await provider(model);
try {
  const sweep = allOrders ? await evaluateOrders(client, prompts) : undefined;
  const rows = sweep
    ? sweep.orders.flatMap((o) => o.rows)
    : await evaluate(client, prompts);
  const report = {
    digest: dataset.digest,
    model: client.tag,
    variants,
    ...(sweep ?? { summary: score(rows), rows }),
  };
  const root = ".test-artifacts/decision-evals";
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "run-"));
  const path = join(dir, "report.json");
  await writeFile(path, JSON.stringify(report, null, 2));
  console.log(path, JSON.stringify(report.summary));
  if (before) {
    const comparison = compare(before, report);
    await writeFile(
      join(dir, "comparison.json"),
      JSON.stringify(comparison, null, 2),
    );
    console.log("Changed answers:", comparison.changedBars);
  }
  if (report.summary.failures) {
    console.error(rows.find((row) => row.error).error);
    process.exitCode = 1;
  }
} finally {
  await client.close();
}
