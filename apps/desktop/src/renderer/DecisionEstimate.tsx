import {
  decisionChoiceIssue,
  type DecisionConfiguration,
} from "@ableton-agent/agent-config/schemas";
import type { DecisionView } from "../contracts";

// Warm System One replays on an M1 Max. Numeric projections cost more than prose.
const referenceMsPerToken = {
  "tev1:4b": 1.8,
  "tev1:0.8b": 0.22,
  "d1:2b": 0.6,
};

function tokens(config: DecisionConfiguration, state: string) {
  const { model, clips, policy } = config;
  const choices = clips.map((clip) => `${clip.role} ${clip.description}`);
  if (policy.emptyClip) choices.push(`empty ${policy.emptyClip}`);
  const text = [state, policy.instructions, ...choices].join(" ");
  const digits = text.match(/\d/g)?.length ?? 0;
  const symbols = text.match(/[^\sa-zA-Z0-9]/g)?.length ?? 0;
  const d1 = model === "d1:2b";
  const framing = d1 ? 23 : 65 + 15 * choices.length;
  return Math.round(
    framing + text.length / 5 + digits * (d1 ? 0.48 : 0.95) + symbols * 0.92,
  );
}

export function DecisionEstimate({
  agent,
  config = agent.configuration,
  projection,
  tempo,
}: {
  agent: DecisionView;
  config?: DecisionConfiguration;
  projection?: string;
  tempo: number | undefined;
}) {
  const recent = agent.decisions.filter(
    (row) => row.version === agent.version && row.input,
  );
  const state =
    projection === undefined
      ? recent.at(-1)?.input
      : `Current clip: ${agent.playing ?? "none"}; bars held: 0\n${projection}`;
  if (!state || decisionChoiceIssue(config)) return null;
  const count = tokens(config, state);
  const question = tokens(config, "");
  const rates = recent
    .flatMap((row) =>
      row.inferenceMs && config.model === agent.configuration.model
        ? [row.inferenceMs / tokens(agent.configuration, row.input)]
        : [],
    )
    .sort((a, b) => a - b);
  const rate =
    rates.length >= 3 ? rates[Math.floor(rates.length / 2)] : undefined;
  const ms = count * (rate ?? referenceMsPerToken[config.model]);
  const beats = tempo && (ms * tempo) / 60000;
  return (
    <p className="wiring-help tabular">
      <strong>
        Estimated response:{" "}
        {beats
          ? `${beats < 0.1 ? "<0.1" : beats.toFixed(1)} beats at ${tempo} BPM`
          : `${Math.round(ms)} ms`}
      </strong>
      <br />~{count} tokens ·{" "}
      {projection === undefined ? "Last input" : "This monitor"}{" "}
      {count - question} · Instructions and choices {question}
      <br />
      {config.model} · {rate ? "Recent timing" : "M1 Max reference"} · No
      listening or queue time
    </p>
  );
}
