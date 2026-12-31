import {
  listeningColumnMeans,
  listeningFeatureDefinition,
  type ListeningFeature,
} from "@ableton-agent/protocol";
import type {
  DecisionConfiguration,
  DecisionMonitor,
} from "@ableton-agent/agent-config/schemas";
import type { MonitoringBarReport } from "./monitoring-stream.js";
import {
  formatStateProjection,
  type ProjectionEvidence,
  type ProjectionFeatures,
} from "./state-projection.js";

type Policy = DecisionMonitor;
type Input = Policy["inputs"][number];
type Values = readonly (number | null)[];
export interface DecisionRequest {
  model: DecisionConfiguration["model"];
  state: string;
  instructions: string;
  criteria: Record<string, string>;
}
export interface DecisionProvider {
  checkInstalled?(
    model: DecisionConfiguration["model"],
    signal: AbortSignal,
  ): Promise<void>;
  decide(
    request: DecisionRequest,
    signal: AbortSignal,
  ): Promise<{
    choice: string;
    probabilities: Record<string, number>;
  }>;
}

export function createOllamaDecisionProvider(
  endpoint: () => Promise<string>,
): Required<DecisionProvider> & {
  listInstalled(signal?: AbortSignal): Promise<string[]>;
} {
  async function listInstalled(signal?: AbortSignal) {
    const ollama = await endpoint();
    const response = await fetch(`${ollama}/api/tags`, {
      ...(signal && { signal }),
      redirect: "error",
    });
    if (!response.ok)
      throw new Error(`Cannot list local Ollama models: ${response.status}`);
    const tags: unknown = await response.json();
    if (
      !tags ||
      typeof tags !== "object" ||
      !("models" in tags) ||
      !Array.isArray(tags.models)
    )
      throw new Error("Invalid local model inventory");
    return tags.models.map((item: unknown) => {
      if (
        !item ||
        typeof item !== "object" ||
        !("name" in item) ||
        typeof item.name !== "string"
      )
        throw new Error("Invalid local model name");
      return item.name;
    });
  }
  return {
    listInstalled,
    async checkInstalled(model, signal) {
      if (!(await listInstalled(signal)).includes(model))
        throw new Error(
          `Download ${model} in Decision Agent settings before use.`,
        );
    },
    async decide({ model, state, instructions, criteria }, signal) {
      const ollama = await endpoint();
      const response = await fetch(`${ollama}/v1/systemone`, {
        method: "POST",
        signal,
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          state,
          questions: { response: { type: "choice", instructions, criteria } },
        }),
      });
      if (!response.ok)
        throw new Error(
          `Ollama ${model}: ${response.status} ${response.statusText}`,
        );
      const result: unknown = await response.json();
      const field = (value: unknown, key: string): unknown =>
        value && typeof value === "object"
          ? Reflect.get(value, key)
          : undefined;
      const usage = field(result, "usage");
      if (
        ["truncated", "state_tokens_dropped", "collapsed_options"].some((key) =>
          field(usage, key),
        )
      )
        throw new Error(
          "Ollama input too large: shorten the policy or select fewer measurements",
        );
      const answer = field(field(result, "answers"), "response");
      const choice = field(answer, "choice");
      if (typeof choice !== "string" || !Object.hasOwn(criteria, choice))
        throw new Error("Ollama did not choose an offered response");
      const probabilities: Record<string, number> = {};
      for (const key of Object.keys(criteria)) {
        const value = field(field(answer, "probabilities"), key);
        if (
          typeof value !== "number" ||
          !Number.isFinite(value) ||
          value < 0 ||
          value > 1
        )
          throw new Error("Invalid Ollama choice probability");
        probabilities[key] = value;
      }
      if (
        Math.abs(Object.values(probabilities).reduce((a, b) => a + b, 0) - 1) >=
        0.01
      )
        throw new Error("Invalid Ollama probability sum");
      return { choice, probabilities };
    },
  };
}

export const ollamaDecisionProvider = createOllamaDecisionProvider(
  async () => "http://127.0.0.1:11439",
);

function columns(input: Input) {
  const { dimensions } = listeningFeatureDefinition(input.feature);
  const indices = Array.from({ length: dimensions }, (_, i) => i);
  if (input.channel === "all") return indices;
  const side = input.channel === "left" ? 0 : 1;
  if (input.feature === "stereo-bands-grid/v1")
    return indices.filter((i) => i % 4 === side);
  if (dimensions % 2 !== 0 || input.feature === "mid-side-grid/v1")
    throw new Error(`${input.feature} requires channel all`);
  return indices.filter((i) => Math.floor((2 * i) / dimensions) === side);
}

function projectionWindow(bars: number) {
  if (bars === 1 || bars === 2 || bars === 4 || bars === 8) return bars;
  throw new Error("Statistics and deviations require historyBars 1, 2, 4 or 8");
}

export function monitors(scope: DecisionConfiguration) {
  return scope.wires.filter(
    (wire): wire is DecisionMonitor => wire.kind === "monitor" && wire.enabled,
  );
}

export function validatePolicy(scope: DecisionConfiguration) {
  const roles = new Set(scope.clips.map((c) => c.role));
  const sources = new Set(
    scope.wires.map((w) =>
      w.kind === "monitor" ? `monitor:${w.listenerId}` : `event:${w.eventId}`,
    ),
  );
  if (sources.size !== scope.wires.length)
    throw new Error("Connect each source only once");
  if (
    roles.size !== scope.clips.length ||
    new Set(scope.clips.map((c) => c.sceneIndex)).size !== scope.clips.length ||
    new Set(scope.clips.map((c) => c.expectedClipReference)).size !==
      scope.clips.length
  )
    throw new Error(
      "Use distinct clip roles and slots, and only choices from the approved bank",
    );
  for (const wire of monitors(scope)) validateMonitor(wire, roles);
}

function validateMonitor(policy: Policy, roles: Set<string>) {
  if (policy.trigger !== "bar" && !policy.events.length)
    throw new Error("Select pattern events for this trigger");
  if (
    policy.trigger === "bar" &&
    !policy.stateProjection &&
    !policy.synthBar &&
    !policy.inputs.length &&
    !policy.intensity &&
    !policy.includePattern
  )
    throw new Error("Select bar measurements for a raw decision");
  if (policy.intensity?.waitForPattern && policy.trigger === "bar")
    throw new Error(
      "Waiting for a pattern requires an event or combined trigger",
    );
  if (policy.intensity?.bands.some((band) => !roles.has(band.role)))
    throw new Error(
      "Intensity roles must be selected choices from the approved bank",
    );
  for (const input of policy.inputs) {
    columns(input);
    const source = input.source ?? "history";
    if (
      source === "statistics" ||
      source === "trends" ||
      source === "deviations"
    ) {
      if (input.format !== "mean")
        throw new Error(`Use format mean for ${source}`);
      if (source !== "trends") projectionWindow(policy.historyBars);
      continue;
    }
    if (input.format === "change" && source === "current")
      throw new Error("Select history or pattern to compare bars");
    if (
      input.format === "change" &&
      source === "history" &&
      policy.historyBars < 2
    )
      throw new Error("Change requires two bars");
  }
}

export function intensityCue(
  intensity: NonNullable<Policy["intensity"]>,
  features: readonly { type: string; values?: Values | null }[],
) {
  const attacks = features.find(
    (f) => f.type === "attack-activity-grid/v1",
  )?.values;
  const levels = features.find((f) => f.type === "level-grid/v1")?.values;
  const sum = (values: Values | null | undefined) =>
    values?.length && !values.includes(null)
      ? values.reduce<number>((total, value) => total + Number(value), 0)
      : undefined;
  const count = sum(attacks);
  const total = sum(levels);
  const level =
    total !== undefined && levels ? total / levels.length : undefined;
  const grid = attacks?.map((v) => (v === null ? "?" : v ? "X" : ".")).join("");
  const role = intensity.bands.find(
    (b) =>
      (count !== undefined && count >= b.minAttacks) ||
      (level !== undefined && level >= b.minLevel),
  )?.role;
  return `attacks ${count ?? "?"} ${grid ?? "?"}; mean RMS ${level === undefined ? "?" : Number(level.toPrecision(4))}; intensity match: ${role ?? "none"}`;
}

function project(
  input: Input,
  feature: Pick<ListeningFeature, "type" | "values">,
) {
  const width = listeningFeatureDefinition(input.feature).dimensions;
  const selected = columns(input);
  if (input.format === "values")
    return feature.values?.filter((_, i) => selected.includes(i % width));
  const means = listeningColumnMeans(feature);
  return selected.map((column) => means[column] ?? null);
}

function display(value: number | null | undefined) {
  return value == null ? "?" : String(Number(value.toPrecision(4)));
}

export function synthBarState(
  current: MonitoringBarReport["snapshot"]["projection"]["current"],
  contextOnly = false,
) {
  const [left, right] = current["level-grid/v1"] ?? [];
  const attacks = current["attack-activity-grid/v1"]?.[0];
  if (left == null || right == null || attacks == null) {
    if (contextOnly) return "unknown";
    throw new Error("Missing synth RMS or attack measurements");
  }
  return `Synth: volume ${Math.round(100 * ((left + right) / 2))}% RMS, ${attacks * 16} attacks per bar.`;
}

export function decisionState(
  policy: Pick<
    Policy,
    | "inputs"
    | "events"
    | "trigger"
    | "includePattern"
    | "synthBar"
    | "stateProjection"
    | "intensity"
    | "historyBars"
  >,
  latest: ProjectionEvidence,
  playing: string | null,
  dwell: number,
  episodes: readonly DecisionEpisode[],
  contextOnly = false,
) {
  const { recent, reference } = latest.memory;
  if (policy.stateProjection) {
    return `Current clip: ${playing ?? "none"}; bars held: ${dwell}\n${formatStateProjection(latest, policy.stateProjection)}`;
  }
  const state = policy.synthBar
    ? [synthBarState(latest.snapshot.projection.current, contextOnly)]
    : [
        `bar ${latest.bar}; current clip ${playing ?? "none"}; held ${dwell}; monitor ${latest.listenerId}; ? = unavailable`,
      ];
  if (
    policy.trigger !== "bar" ||
    policy.includePattern ||
    policy.inputs.some((i) => i.source === "pattern")
  ) {
    const {
      state: mode,
      periodBars,
      patternVersion,
      lastDistance,
    } = latest.snapshot;
    const events = episodes.flatMap((event) =>
      policy.events.some((e) => e === event.kind)
        ? [
            `${event.kind}@${event.kind === "fill" ? event.startBar : event.bar}`,
          ]
        : [],
    );
    state.push(
      `${mode} period ${periodBars ?? "?"} version ${patternVersion} distance ${lastDistance?.toFixed(3) ?? "?"} ${events.join(" ")}`.trim(),
    );
    if (reference)
      state.push(
        `pattern reference v${reference.patternVersion} phase ${reference.phase}/${reference.periodBars} bar ${reference.expected.bar}`,
      );
  }
  for (const input of policy.inputs) {
    const source = input.source ?? "history";
    const label = `${source} ${input.feature.split("/")[0]} ${input.channel}`;
    const { units } = listeningFeatureDefinition(input.feature);
    const { projection } = latest.snapshot;
    if (source === "statistics") {
      const window = projectionWindow(policy.historyBars);
      const stats = projection.statistics[input.feature]?.[window];
      const data = columns(input).map((i) => {
        const s = stats?.[i];
        return [s?.count, s?.mean, s?.min, s?.max, s?.variance]
          .map(display)
          .join(" ");
      });
      state.push(
        `${label} ${window} bars (count mean min max variance; ${units}, variance ${units}²): ${data.join(" / ")}`,
      );
      continue;
    }
    if (source === "trends") {
      const trends = projection.trends[input.feature];
      const data = columns(input).map((i) => {
        const trend = trends?.[i];
        return `${display(trend?.delta)} ${display(trend?.run)}`;
      });
      state.push(`${label} (delta ${units}, run bars): ${data.join(" / ")}`);
      continue;
    }
    if (source === "deviations") {
      const window = projectionWindow(policy.historyBars);
      const deviations = projection.deviations[input.feature]?.[window];
      const data = columns(input).map((i) => display(deviations?.[i]));
      state.push(
        `${label} vs prior ${window}-bar mean ${units}: ${data.join(" ")}`,
      );
      continue;
    }
    const read = (bar?: ProjectionFeatures) => {
      const feature = bar?.features.find((f) => f.type === input.feature);
      return feature ? project(input, feature) : undefined;
    };
    let rows;
    if (input.format === "change") {
      const previous = read(
        source === "pattern"
          ? reference?.expected.features
          : recent.at(-2)?.features,
      );
      rows = [
        read(latest.measured)?.map((v, i) =>
          v === null || previous?.[i] == null ? null : v - previous[i],
        ),
      ];
    } else if (source === "history") {
      rows = recent.slice(-policy.historyBars).map((bar) => read(bar.features));
    } else {
      rows = [
        read(
          source === "pattern" ? reference?.expected.features : latest.measured,
        ),
      ];
    }
    const data = rows
      .map((row) => row?.map(display).join(" ") ?? "?")
      .join(" / ");
    state.push(`${label} ${input.format} ${units}: ${data}`);
  }
  if (policy.intensity)
    state.push(intensityCue(policy.intensity, latest.measured?.features ?? []));
  return state.join("\n");
}

type DecisionEpisode = {
  kind: MonitoringBarReport["episodes"][number]["kind"];
  bar?: number | null;
  startBar?: number;
};
export type DecisionContext = {
  playing: string | null;
  held: number;
  trigger: string;
  fromMonitor: boolean;
  eventContext: string;
  sources: {
    listenerId: string;
    age: number;
    episodes: readonly DecisionEpisode[];
  }[];
};

export function buildDecisionRequest(
  scope: DecisionConfiguration,
  context: DecisionContext,
  evidence: ReadonlyMap<string, ProjectionEvidence>,
) {
  const { playing, held, trigger, fromMonitor, eventContext, sources } =
    context;
  const parts = monitors(scope).map((w) => {
    const latest = evidence.get(w.listenerId);
    const source = sources.find((s) => s.listenerId === w.listenerId);
    if (!latest?.measured || !source) return `Monitor ${w.listenerId}: unknown`;
    const { age, episodes } = source;
    const text = decisionState(
      w,
      latest,
      playing,
      held,
      episodes,
      !fromMonitor || w.listenerId !== trigger,
    );
    return sources.length > 1 || age || !fromMonitor
      ? `Monitor ${w.listenerId} (${age} ${age === 1 ? "bar" : "bars"} old): ${text}`
      : text;
  });
  if (!fromMonitor)
    parts.unshift(
      `Live event ${trigger}; current clip ${playing ?? "none"}; held ${held}`,
    );
  if (eventContext) parts.push(eventContext);
  return decisionRequest(scope, scope.policy, parts.join("\n"));
}

export function decisionRequest(
  scope: DecisionConfiguration,
  policy: DecisionConfiguration["policy"],
  state: string,
): DecisionRequest {
  const criteria: Record<string, string> = {};
  for (const clip of scope.clips) criteria[clip.role] = clip.description;
  if (policy.emptyClip) criteria.empty = policy.emptyClip;
  return {
    model: scope.model,
    instructions: policy.instructions,
    criteria,
    state,
  };
}
