import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  alignPassages,
  audioDimensions,
  compareAudioFeature,
} from "../packages/application/dist/audio-comparison.js";
import { gradeAudioRecreation } from "../packages/application/dist/recreation-grader.js";
import { AUDIO_PASS_THRESHOLDS } from "../packages/project-state/dist/index.js";

const directory = process.argv[2];
assert(directory, "Pass the directory from calibrate-grader --evidence");
const files = (await readdir(directory))
  .filter((f) => /^\d+\.json\.gz$/.test(f))
  .sort();
assert(files.length, "No recorded measurements");
const references = new Map();
const rows = [];
function compare(left, right, condition, source, partition) {
  const window = (data) => ({
    data,
    start: 0,
    beats: data.durationBeats,
    tempo: data.tempoBpm,
  });
  const a = window(left),
    b = window(right);
  const alignment = alignPassages(a, b);
  const features = Object.fromEntries(
    Object.entries(audioDimensions).map(([key, type]) => [
      key,
      compareAudioFeature(type, a, b, alignment) ?? null,
    ]),
  );
  const strict = alignPassages(a, b, true);
  let score = null,
    reason = strict.reason;
  if (!reason) {
    try {
      score = gradeAudioRecreation(left, left, right, 1).score;
    } catch (error) {
      if (!error.message.startsWith("Cannot grade: insufficient")) throw error;
      reason = error.message;
    }
  }
  rows.push({ partition, source, condition, score, reason, features });
}
for (const file of files) {
  const { name, effect, label, delta, data } = JSON.parse(
    gunzipSync(await readFile(join(directory, file))),
  );
  const source = effect ? `${name} + ${effect}` : name;
  // Hold out entire sources, never individual pairs of related takes.
  const partition =
    name.endsWith("Bells Brushed Hits.adv") ||
    name.endsWith("Celesta Sustained.adv")
      ? "development"
      : "held-out";
  if (label === "reference") {
    const previous = references.get(partition);
    if (previous)
      compare(previous, data, "different-source", source, partition);
    references.set(partition, data);
    references.set(source, data);
    continue;
  }
  assert(references.has(source), `Missing reference for ${source}`);
  compare(
    references.get(source),
    data,
    label === "edit" ? `edit:${delta}` : label,
    source,
    partition,
  );
}
const distributions = [];
for (const partition of ["development", "held-out"]) {
  const group = rows.filter((row) => row.partition === partition);
  for (const condition of new Set(group.map((row) => row.condition))) {
    const observations = group.filter((row) => row.condition === condition);
    const scores = observations
      .map((row) => row.score)
      .filter((score) => score !== null)
      .sort((a, b) => a - b);
    distributions.push({
      partition,
      condition,
      sources: new Set(observations.map((row) => row.source)).size,
      ungraded: observations.length - scores.length,
      scores,
    });
  }
}
const decisions = Object.entries(AUDIO_PASS_THRESHOLDS).map(
  ([difficulty, threshold]) => {
    const heldOut = rows.filter(
      (r) => r.partition === "held-out" && r.score !== null,
    );
    const controls = heldOut.filter((r) =>
      ["repeat", "restored"].includes(r.condition),
    );
    const negatives = heldOut.filter((r) => r.condition === "different-source");
    const sources = (observations) => [
      ...new Set(observations.map((r) => r.source)),
    ];
    return {
      difficulty,
      threshold,
      controlSources: sources(controls).length,
      falseFailureSources: sources(controls.filter((r) => r.score < threshold)),
      distinctSourcePairs: negatives.length,
      potentialFalseMatches: sources(
        negatives.filter((r) => r.score >= threshold),
      ),
    };
  },
);
console.log(JSON.stringify({ distributions, decisions, rows }, null, 2));
