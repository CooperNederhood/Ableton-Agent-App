import type { Facts } from "./contracts.js";
import { requireCondition } from "./validation.js";

const groups = [
  ["left", "center", "right"],
  ["mono", "wide", "inverted"],
  ["left-1/8", "left-1/4", "left-1/2"],
];

export function validateStereoAnswer(expected: Facts): void {
  const values = Object.values(expected);
  requireCondition(
    values.length === 3 &&
      Object.keys(expected).every((id) => /^clip-\d+$/u.test(id)) &&
      groups.some((group) => group.every((label) => values.includes(label))),
    "Declare three named clips with distinct stereo answers",
  );
}

const direction =
  /\b(left|right|l|r|cent(?:er|re)(?:d|ed)?|middle|balanced|equal(?:ly)?|c)\b/gu;
const uncertain =
  /\?|\b(?:no|not|never|neither|nor|isn['’]?t|doesn['’]?t|can['’]?t|cannot|maybe|possibly|probably|perhaps|uncertain|unsure|either|or|unclear|unknown|might|could|guess|rather than)\b/u;

function position(text: string): string | undefined {
  const pan = text
    .replace(
      /\b(?:left|l)\s*(?:\/|and|&)\s*(?:right|r)\s+(?:correlation|levels?|rms)\b/gu,
      "",
    )
    .replace(
      /\b(?:left|right|l|r)(?: and (?:right|r))?\s+(?:rms\s+)?(?:both\s+)?(?=0\b|\d*\.\d)/gu,
      "",
    )
    .replace(
      /\b(?:l|left)\s*=\s*(?:r|right)\b|\b(?:equal|balanced) (?:l|left)\s*(?:[/&]|and)\s*(?:r|right)\b/gu,
      "center",
    )
    .replace(/\b(?:left|l) (?:is )?silent\b/gu, "right")
    .replace(/\b(?:right|r) (?:is )?silent\b/gu, "left");
  const sides = new Set(
    Array.from(pan.matchAll(direction), ([word]) =>
      word.startsWith("l") ? "left" : word.startsWith("r") ? "right" : "center",
    ),
  );
  return sides.size === 1 ? [...sides][0] : undefined;
}

function width(text: string): string | undefined {
  // Folding down to mono is evidence for cancellation, not a second label.
  const label = text
    .replace(
      /\b(?:to|into|on) mono\b|\bmono (?:fold ?down|sum|compatibility|loss)\b|\bmono (?=cancel|null)/gu,
      " ",
    )
    .replace(/\bin mono\b/gu, (part) =>
      /cancel|null|vanish|disappear|silence/u.test(text) ? " " : part,
    )
    .replace(/\b(?:mono|dual mono) compatible\b/gu, " ");
  const matches = [
    [/\b(?:mono(?:phonic)?|identical (?:channels|sides)|in phase)\b/u, "mono"],
    [/\b(?:wide|widened|broad|spread|decorrelated|uncorrelated)\b/u, "wide"],
    [
      /\b(?:opposite (?:polarity|phase)|inverted|inversion|reversed|invert(?:s)?|anti ?phase|out of phase|180(?:°| degrees)?|cancel(?:s|led|ed|ling|ing|lation)?|nulls?|vanishes|disappears|silent in mono)\b/u,
      "inverted",
    ],
  ] as const;
  const found = matches.filter(([pattern]) => pattern.test(label));
  return found.length === 1 ? found[0]![1] : undefined;
}

function switching(text: string): string | undefined {
  // A full round trip is twice the interval requested by the question.
  if (
    /\b(?:return|returns|back to|cycle|same side|dotted|triplet)\b/u.test(text)
  )
    return;
  const normalized = text
    .replace(/(\d+)\s*\/\s*(\d+)(?:ths?|nds?)?\b/gu, "$1/$2")
    .replace(
      /\b(?:eighths?|8ths?|quavers?|half (?:a )?beat|(?:0\.5|1\/2) beats?)\b/gu,
      "1/8",
    )
    .replace(
      /\b(?:quarters?|4ths?|crotchets?|(?:one|1|each|every) beat)\b/gu,
      "1/4",
    )
    .replace(/\b(?:half|halves|minims?|(?:two|2) beats?)\b/gu, "1/2");
  const intervals = new Set(normalized.match(/\b\d+\/\d+\b/gu));
  const start = position(
    normalized
      .replace(/\b(?:left and right|right and left) alternate\b/gu, "")
      .replace(
        /\b(left|right),? then (?:two|four|\d+) (?:left|right)\b/gu,
        "$1",
      )
      .replace(/\b(left|l)\s*(?:then|to|→|>)\s*(?:right|r)\b/gu, "$1")
      .replace(
        /\b(?:alternates?|switches?) (?:left|l)\s*(?:\/|↔|and)\s*(?:right|r)\b/gu,
        "",
      ),
  );
  return start && intervals.size === 1
    ? `${start}-${[...intervals][0]}`
    : undefined;
}

export function matchesStereoAnswer(answer: string, expected: Facts): boolean {
  const text = answer
    .toLowerCase()
    .normalize("NFKC")
    .replaceAll("⁄", "/")
    .replace(/[*_`~]/gu, "")
    .replace(/[‐‑‒–—−-]/gu, " ")
    .replace(/\bclip\s*#?\s*(\d+)\b/gu, "clip-$1");
  const assigned = new Set<string>();
  for (const line of text.split(
    /\n|;(?=[^;\n]*\bclip-)|[,.]\s*(?=(?:and\s+)?clip-)/u,
  )) {
    const ids = line.match(/\bclip-\d+\b/gu);
    if (!ids) continue;
    const id = ids[0];
    // A note about limited observations is not another side or interval claim.
    if (
      assigned.has(id) &&
      String(expected[id]).includes("/") &&
      /\b(?:one|single|1) (?:side )?(?:switch|transition)\b/u.test(line) &&
      !line.match(direction) &&
      !/\/|\b(?:every|each|half|quarter|eighth|beats|instead|actually)\b/u.test(
        line,
      )
    )
      continue;
    if (
      ids.length !== 1 ||
      assigned.has(id) ||
      !Object.hasOwn(expected, id) ||
      uncertain.test(line)
    )
      return false;
    const label = String(expected[id]);
    const parse = label.includes("/")
      ? switching
      : groups[0]!.includes(label)
        ? position
        : width;
    if (parse(line.replace(id, " ")) !== label) return false;
    assigned.add(id);
  }
  return assigned.size === Object.keys(expected).length;
}
