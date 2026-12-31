import assert from "node:assert/strict";
import {
  synthDrums,
  synthInstructions,
} from "../../packages/agent-config/src/schemas.ts";
import { synthBarState } from "../../packages/runtime/src/decision-model.ts";

const mean = (values) => {
  assert(
    values?.length && values.every(Number.isFinite),
    "Missing synth evidence",
  );
  return values.reduce((sum, x) => sum + x, 0) / values.length;
};
const level = ({ current }) => mean(current["level-grid/v1"]);
const activity = ({ current }) => mean(current["attack-activity-grid/v1"]);
function means(history) {
  const now = history.at(-1);
  return `Synth: mean linear RMS ${level(now).toFixed(5)}, mean attacks per sixteenth ${activity(now).toFixed(4)}.`;
}
export const representState = {
  means,
  percent(history) {
    return synthBarState(history.at(-1).current);
  },
  // Experimental reference only: the numeric track leaves these judgments to Tev.
  musical(history) {
    const now = history.at(-1);
    const rms = level(now);
    const attacks = activity(now) * 16;
    const intensity = rms < 0.001 ? "negligible" : rms < 0.1 ? "low" : "high";
    const rhythm = attacks === 0 ? "none" : attacks <= 2 ? "low" : "high";
    return `Synth: intensity ${intensity}, rhythmic activity ${rhythm}.`;
  },
  relative(history) {
    const prior = history.slice(-5, -1);
    if (!prior.length) return means(history);
    const delta = (measure) =>
      measure(history.at(-1)) - mean(prior.map(measure));
    return `${means(history)} Change from recent average: RMS ${delta(level).toFixed(5)}, attack fraction ${delta(activity).toFixed(4)}.`;
  },
};

function criteria(loops, describe) {
  return {
    ...Object.fromEntries(
      loops.map((loop, i) => [loop.name.toLowerCase(), describe(loop, i)]),
    ),
    silence: synthDrums.descriptions[3],
  };
}
export const representChoices = {
  cadence: (loops) => criteria(loops, (_, i) => synthDrums.descriptions[i]),
  roles: (loops) =>
    criteria(
      loops,
      (_, i) =>
        [
          "Sparse drums for soft synth playing, slow or fast.",
          "Steady drums for loud synth playing with few attacks.",
          "Dense drums for loud synth playing with many attacks.",
        ][i],
    ),
  musical: (loops) =>
    criteria(
      loops,
      (_, i) =>
        [
          "Low intensity, sparse rhythm",
          "Medium intensity, steady rhythm",
          "High intensity, dense rhythm",
        ][i],
    ),
  short: (loops) =>
    criteria(
      loops,
      (_, i) => ["Sparse groove", "Medium groove", "High energy groove"][i],
    ),
  midi: (loops) =>
    criteria(loops, ({ notes, loopStart, loopEnd }) => {
      const density = notes.length / (loopEnd - loopStart);
      const velocity = mean(notes.map((n) => n.velocity));
      const hits = Array((loopEnd - loopStart) * 4).fill(0);
      for (const note of notes)
        hits[Math.floor((note.startTime - loopStart) * 4)]++;
      return `${density.toFixed(2)} hits/beat, mean velocity ${velocity.toFixed(1)}/127, hits per sixteenth grouped by beat: ${hits.join("").match(/.{4}/gu).join(" ")}.`;
    }),
};
const match = () => synthDrums.match;

const meter = () => match() + synthDrums.meter;

export const representInstructions = {
  match,
  meter,
  reference: () => synthInstructions,
  concise: () =>
    "Read RMS as intensity: larger is louder. Read attacks per sixteenth as rhythmic activity: larger is busier. Judge the two independently. " +
    match(),
  guided: () =>
    "Infer intensity and rhythmic activity from the measurements. Linear RMS measures signal amplitude, not a percentage of musical intensity. A tenfold increase is a large jump (+20 dB). Mean attacks per sixteenth measures new sounds, not loudness. Multiply by 16 for attacks per bar. Few attacks can mean sustained playing, not silence. Near-zero RMS together with no attacks suggests a tail. " +
    match(),
  brief: () =>
    "Choose the drum groove that matches the synth's intensity and activity. Choose silence when the synth stops.",
  detailed: () =>
    "Choose drums to match the synth. Use loudness (linear RMS) for intensity and mean attacks per sixteenth for activity. Keep quiet playing sparse even when busy. Use a medium groove for loud sustained playing and a dense groove for loud, active playing. Choose silence if the synth has stopped, even if a tail remains.",
};

export function requests(
  { observations, loops },
  { state, choices, instructions },
) {
  assert(Object.hasOwn(representState, state), `Unknown --state ${state}`);
  assert(
    Object.hasOwn(representChoices, choices),
    `Unknown --choices ${choices}`,
  );
  assert(
    Object.hasOwn(representInstructions, instructions),
    `Unknown --instructions ${instructions}`,
  );
  const response = {
    type: "choice",
    criteria: representChoices[choices](loops),
    instructions: representInstructions[instructions](),
  };
  return observations.map((_, i) => ({
    state: representState[state](observations.slice(0, i + 1)),
    questions: { response },
  }));
}
