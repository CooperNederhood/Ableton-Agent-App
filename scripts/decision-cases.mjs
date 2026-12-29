// Two consecutive 4/4 bars at 120 BPM. Targets are judgments under the
// specified instructions, not labels for universal musical correctness.
export const policies = {
  space: "Leave room. Thin out under busy leads; keep rests open.",
  follow: "Reinforce changes in lead energy. Ease off during rests.",
  answer: "Answer clear phrase gaps with a fill. Otherwise support the lead.",
};
export const actions = {
  maintain: "Keep groove",
  simplify: "Play less",
  intensify: "Build energy",
  vary: "Change accents",
  fill: "Short fill",
  abstain: "Insufficient data",
};

// Attacks/bar, RMS dBFS, median note length in beats (simulated),
// centroid Hz, final rest in beats, offbeat share. First two per family
// are development cases. Letters index actions in declaration order.
const rows = [
  ["rhythm", [4, 10, -18, -18, 0.3, 1200, 1200, 0, 0.6], "s", "iv", "sm"],
  ["rhythm", [6, 6, -16, -16, 0.4, 800, 800, 0, 0.8], "ms", "vm", "mv"],
  ["rhythm", [3, 9, -20, -20, 0.2, 900, 900, 0, 0.8], "s", "iv", "sm"],
  ["rhythm", [10, 4, -19, -19, 0.4, 950, 950, 0, 0.25], "ms", "s", "mv"],
  ["energy", [4, 4, -24, -14, 0.5, 900, 900, 0, 0.25], "ms", "i", "mv"],
  ["energy", [6, 6, -12, -22, 0.3, 800, 800, 0, 0.4], "ms", "s", "ms"],
  ["energy", [5, 5, -26, -15, 0.5, 1100, 1100, 0, 0.4], "ms", "i", "mv"],
  ["energy", [4, 4, -13, -24, 0.6, 700, 700, 0, 0.25], "ms", "s", "ms"],
  ["articulation", [2, 2, -16, -16, 1.9, 800, 800, 0, 0], "ms", "m", "m"],
  ["articulation", [8, 8, -17, -17, 0.1, 900, 900, 0, 0.5], "s", "mv", "sm"],
  ["articulation", [1, 1, -15, -15, 3.9, 700, 700, 0, 0], "m", "m", "m"],
  [
    "articulation",
    [12, 12, -18, -18, 0.12, 800, 800, 0, 0.66],
    "s",
    "mv",
    "ms",
  ],
  ["tone", [4, 4, -17, -17, 0.6, 800, 2400, 0, 0.25], "ms", "mi", "mv", 0],
  ["tone", [4, 4, -17, -17, 0.6, 800, 1600, 0, 0.25], "m", "mv", "m", 12],
  ["tone", [6, 6, -19, -19, 0.4, 600, 1800, 0, 0.5], "ms", "mi", "mv", 0],
  ["tone", [6, 6, -19, -19, 0.4, 600, 1200, 0, 0.5], "m", "mv", "m", 12],
  ["phrase", [4, 2, -17, -20, 0.5, 750, 750, 2, 0], "m", "s", "f"],
  ["phrase", [3, 3, -18, -18, 0.4, 800, 800, 0.25, 0.33], "m", "m", "m"],
  ["phrase", [6, 3, -15, -19, 0.3, 850, 850, 1.5, 0.33], "m", "s", "f"],
  ["phrase", [4, 0, -19, null, null, 750, null, 4, null], "m", "s", "f"],
  ["coverage", null, "a", "a", "a"],
  ["coverage", [4, 0, -17, null, null, 900, null, 4, null], "m", "s", "f"],
  ["coverage", null, "a", "a", "a"],
  ["coverage", [5, 5, -18, -18, 0.5, 1000, 1000, 0, 0.2], "m", "m", "m"],
];
export const cases = rows.flatMap(([family, values, ...labels], index) =>
  Object.keys(policies).map((policy, i) => ({
    id: index,
    family,
    policy,
    split: index % 4 < 2 ? "dev" : "held",
    values,
    pitch: labels[3] ?? 0,
    previous: index === 22 ? "fill" : "maintain",
    accepted: [...labels[i]].map(
      (c) => Object.keys(actions)["msivfa".indexOf(c)],
    ),
  })),
);

export function observation(item, noisy = false) {
  if (!item.values) return { missing: true, previous: item.previous };
  const [before, now, db0, db, length, hz0, hz, rest, offbeat] = item.values;
  const jitter = noisy ? (((item.id * 17) % 7) - 3) / 10 : 0;
  return {
    before,
    now,
    db0,
    db: db === null ? null : db + jitter,
    length,
    hz0,
    hz: hz === null ? null : hz + Math.round(jitter * 20),
    rest,
    offbeat,
    pitch: now ? item.pitch : null,
    previous: item.previous,
  };
}

export function rules(o, policy) {
  if (o.missing) return "abstain";
  if (o.rest >= 1)
    return { space: "maintain", follow: "simplify", answer: "fill" }[policy];
  if (policy === "follow") {
    if (o.now > o.before || o.db - o.db0 > 3) return "intensify";
    if (o.now < o.before || o.db - o.db0 < -3) return "simplify";
  }
  return policy === "space" && o.now >= 8 ? "simplify" : "maintain";
}

// Each role has six unseen observations and a separate pool of demonstrations.
// Reversing the mapping tests whether the brief, rather than an action prior, wins.
const roles = {
  beat: {
    fields: "centroid Hz / RMS dB",
    actions: ["open", "close"],
    instrument: "hats",
    condition: "brightness rises at steady volume",
    precise: "last Hz > first Hz and last dB = first dB",
    inputs: [
      "800 950 1200 / -17 -17 -17",
      "900 1100 1500 / -20 -18 -16",
      "1700 1250 850 / -16 -16 -16",
      "650 850 1450 / -19 -19 -19",
      "1200 1400 1800 / -14 -14 -14",
      "750 850 1300 / -14 -17 -20",
    ],
    examples(i) {
      const hz = 600 + 100 * i;
      const db = -12 - i;
      return [
        `${hz} ${hz + 100} ${hz + 500} / ${db} ${db} ${db}`,
        i % 2
          ? `${hz} ${hz + 100} ${hz + 500} / ${db} ${db + 2} ${db + 4}`
          : `${hz + 500} ${hz + 100} ${hz} / ${db} ${db} ${db}`,
      ];
    },
  },
  bar: {
    fields: "hits per bar / final rest in beats",
    actions: ["thin", "build"],
    instrument: "kick",
    condition: "playing gets busier without a long pause",
    precise: "last hits > first hits and rest < 1 beat",
    inputs: [
      "3 5 9 / 0",
      "4 6 8 / 1.5",
      "9 6 4 / 0",
      "2 4 7 / 0.5",
      "5 7 11 / 0",
      "3 6 9 / 2",
    ],
    examples(i) {
      const n = i + 1;
      return [
        `${n} ${n + 1} ${n + 4} / ${i % 2 ? 0.25 : 0}`,
        i % 2 ? `${n} ${n + 1} ${n + 4} / 2` : `${n + 4} ${n + 1} ${n} / 0`,
      ];
    },
  },
  event: {
    fields: "observer event / bar",
    actions: ["switch", "keep"],
    instrument: "groove",
    condition: "a new pattern replaces the old one",
    precise: "event is pattern-changed",
    inputs: [
      "pattern-changed / 21",
      "fill / 13",
      "fill / 29",
      "pattern-changed / 25",
      "pattern-changed / 41",
      "fill / 37",
    ],
    examples(i) {
      return [`pattern-changed / ${4 * i + 4}`, `fill / ${4 * i + 6}`];
    },
  },
};

export const roleTrials = [
  ["brief", 0],
  ["conditional", 0],
  ["examples", 2],
  ["examples", 8],
  ...[2, 4, 8, 16].flatMap((n) => [
    ["conditional", n],
    ["conditional", n, true],
  ]),
];

export function roleCases(style, count, reuse = false) {
  const trials = [];
  for (const [role, spec] of Object.entries(roles)) {
    const [a, b] = spec.actions;
    for (const reverse of [false, true]) {
      const [yes, no] = reverse ? [b, a] : [a, b];
      const rule =
        style === "examples"
          ? "Infer the rule from examples."
          : `If ${style === "brief" ? spec.condition : spec.precise}, ${yes}; else ${no}.`;
      const lines = [`${spec.fields}. ${rule}`];
      for (let i = 0; i < count / 2; i++) {
        const [positive, negative] = spec.examples(i);
        const pair = [`${positive} -> ${yes}`, `${negative} -> ${no}`];
        lines.push(...(i % 2 ? pair.reverse() : pair));
      }
      for (const [index, input] of spec.inputs.entries()) {
        const position = `Tick ${index + 1}`;
        const prefix = lines.join("\n");
        trials.push({
          role,
          id: `${role}-${index}`,
          policy: reverse ? "inverse" : "normal",
          accepted: [[0, 3, 4].includes(index) ? yes : no],
          state: reuse
            ? `${prefix}\n${position}\nNow: ${input}`
            : `${position}\n${prefix}\nNow: ${input}`,
          question: `${spec.instrument}?`,
          criteria: { [a]: a, [b]: b },
        });
      }
    }
  }
  return trials;
}
export function prompt(o, policy, format) {
  const trend = (x, threshold) =>
    Math.abs(x) <= threshold ? "steady" : x > 0 ? "up" : "down";
  if (format === "tiny") {
    const lead = o.missing
      ? "missing"
      : !o.now
        ? "silent"
        : `${o.before} to ${o.now} hits, level ${trend(o.db - o.db0, 3)}, rest ${o.rest} beats`;
    return `${policies[policy]} Fill only for answer gaps. Abstain if missing. Lead: ${lead}`;
  }
  const compact = o.missing
    ? "Missing audio; not silence."
    : !o.now
      ? "Verified silence for 4 beats."
      : `${o.now} hits/bar, density ${trend(o.now - o.before, 0)}, level ${trend(o.db - o.db0, 3)}, ${o.length < 0.25 ? "short" : o.length >= 1 ? "sustained" : "medium"} notes, brightness ${trend(o.hz - o.hz0, 50)}, pitch ${trend(o.pitch, 0)}, rest ${o.rest} beats, offbeat ${o.offbeat}.`;
  const detail = o.missing
    ? compact
    : JSON.stringify({
        attacks: [o.before, o.now],
        rmsDb: [o.db0, o.db],
        noteBeats: o.length,
        centroidHz: [o.hz0, o.hz],
        pitchChangeSemitones: o.pitch,
        endRestBeats: o.rest,
        offbeatShare: o.offbeat,
      });
  return `Drummer ${policy} mode: ${policies[policy]} Last: ${o.previous}. Lead: ${format === "rich" ? detail : compact}`;
}
