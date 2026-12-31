import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  DecisionReview,
  DecisionResult,
  DecisionConfiguration,
} from "@ableton-agent/agent-config/schemas";
import type { RecordingData } from "@ableton-agent/project-state";
import {
  buildDecisionRequest,
  monitors,
  ollamaDecisionProvider,
  validatePolicy,
  type DecisionProvider,
} from "./decision-model.js";
import type { Answer, RecordedInference } from "./decision-recording.js";
import type { ProjectionEvidence } from "./state-projection.js";

type Review = NonNullable<DecisionResult["review"]>;
type Replay = Extract<DecisionReview, { action: "replay-decisions" }>;
type Observation = {
  version: 1;
  segment: number;
  evidence: ProjectionEvidence;
  missing: boolean;
  gaps: string[];
};
type Trial = {
  id: number;
  bar: number;
  original: Answer;
  candidate: Answer;
  playing: string | null;
  held: number;
};
type Experiment = {
  controller: string;
  take: number;
  agent: string;
  mode: Replay["mode"];
  rows: Trial[];
  candidate: Replay["candidate"];
  continuation:
    | { key: string; playing: string | null; held: number; choice: string }
    | undefined;
};

function propose(original: DecisionConfiguration, patch: Replay["candidate"]) {
  const next = structuredClone(original);
  if (patch.instructions) next.policy.instructions = patch.instructions;
  if (patch.model) next.model = patch.model;
  for (const { role, description } of patch.descriptions ?? []) {
    if (role === "empty" && next.policy.emptyClip) {
      next.policy.emptyClip = description;
      continue;
    }
    const clip = next.clips.find((c) => c.role === role);
    if (!clip) throw new Error(`Choice not recorded: ${role}`);
    clip.description = description;
  }
  for (const { listenerId, stateProjection } of patch.projections ?? []) {
    const wire = monitors(next).find((w) => w.listenerId === listenerId);
    if (!wire) throw new Error(`Monitor not recorded: ${listenerId}`);
    wire.stateProjection = stateProjection;
  }
  validatePolicy(next);
  return next;
}
function comparison(row: Trial, before: Answer) {
  const { id, bar, candidate, playing, held } = row;
  const pair = {
    kind: "comparison" as const,
    id,
    bar,
    playing,
    held,
    before,
    after: candidate,
  };
  if ("error" in before || "error" in candidate) return { ...pair, gap: true };
  return {
    ...pair,
    changed: before.choice !== candidate.choice,
    transition:
      playing !== (candidate.choice === "empty" ? null : candidate.choice),
    probabilityDelta: Object.fromEntries(
      Object.entries(candidate.probabilities).map(([role, p]) => [
        role,
        before.probabilities[role] === undefined
          ? null
          : p - before.probabilities[role],
      ]),
    ),
  };
}
function page<T extends { id: number }>(rows: T[], limit: number) {
  return {
    rows: rows.slice(0, limit),
    ...(rows.length > limit && { nextAfterId: rows[limit - 1]!.id }),
  };
}
export class DecisionReplays {
  private experiments = new Map<string, Experiment>();
  constructor(private provider: DecisionProvider = ollamaDecisionProvider) {}
  clear() {
    this.experiments.clear();
  }
  compare(
    controller: string,
    query: Extract<DecisionReview, { action: "compare-decisions" }>,
  ): Review {
    const get = (id: string) => {
      const experiment = this.experiments.get(id);
      if (!experiment || experiment.controller !== controller)
        throw new Error("Replay unavailable in this session");
      return experiment;
    };
    const { take, agent, mode, rows } = get(query.replayId);
    const other = query.againstReplayId && get(query.againstReplayId);
    if (other && (take !== other.take || agent !== other.agent))
      throw new Error("Compare the same agent and take");
    const comparisons = rows
      .filter(
        (r) =>
          r.bar >= (query.fromBar ?? 1) &&
          r.bar <= (query.throughBar ?? Infinity) &&
          r.id > (query.afterId ?? 0),
      )
      .map((r) =>
        comparison(
          r,
          other
            ? (other.rows.find((b) => b.id === r.id)?.candidate ?? {
                error: "Outside comparison range",
              })
            : r.original,
        ),
      );
    return {
      take,
      mode,
      changed: comparisons.filter((r) => "changed" in r && r.changed).length,
      ...page(comparisons, query.limit ?? 16),
    };
  }
  async review(
    controller: string,
    query: Exclude<DecisionReview, { action: "compare-decisions" }>,
    data: RecordingData,
    limit: number,
    signal: AbortSignal,
  ): Promise<Review> {
    const { take } = query;
    if (take === undefined) return { takes: data.takes, rows: [] };
    const takes = data.takes.filter((t) => t.take === take);
    const observations = new Map(
      data.observations.map((row) => [
        row.id,
        JSON.parse(row.data) as Observation,
      ]),
    );
    if (
      query.action === "inspect-decision-recording" &&
      query.detail === "observations"
    ) {
      return {
        takes,
        take,
        ...page(
          data.observations.map(({ id, bar, monitor }) => {
            const { evidence, missing, gaps, segment } = observations.get(id)!;
            const {
              pattern,
              quality,
              current,
              statistics,
              trends,
              deviations,
              expectedDelta,
            } = evidence.snapshot.projection;
            const fields = query.fields;
            return {
              kind: "observation" as const,
              id,
              bar,
              segment,
              monitor,
              missing,
              gaps,
              pattern,
              episodes: evidence.episodes,
              ...(fields
                ? {
                    measurements: evidence.measured?.features.filter((f) =>
                      fields.includes(f.type),
                    ),
                    comparisons: Object.fromEntries(
                      fields.map((f) => [
                        f,
                        {
                          statistics: statistics[f],
                          trend: trends[f],
                          deviations: deviations[f],
                          expectedDelta: expectedDelta[f],
                        },
                      ]),
                    ),
                    quality: Object.fromEntries(
                      fields.map((f) => [f, quality[f]]),
                    ),
                  }
                : { current, quality }),
            };
          }),
          limit,
        ),
      };
    }
    const decisions = data.decisions.map(
      ({ id, bar, agent, data, answer }) => ({
        id,
        bar,
        agent,
        input: JSON.parse(data) as RecordedInference,
        original: answer
          ? (JSON.parse(answer) as Answer)
          : { error: "No answer before recording stopped or still pending" },
      }),
    );
    if (query.action === "inspect-decision-recording") {
      return {
        takes,
        take,
        ...page(
          decisions.map(({ id, bar, agent, input, original }) => ({
            kind: "decision" as const,
            id,
            bar,
            agentId: agent,
            revision: input.revision,
            trigger: input.context.trigger,
            playing: input.context.playing,
            observations: input.observations,
            answer: original,
            continuity: input.continuity,
            ...(query.detail === "decisions" && {
              request: input.request,
              configuration: input.configuration,
              context: input.context,
              sources: input.context.sources.map(({ listenerId }) => ({
                listenerId,
                measured:
                  (
                    observations.get(input.observations[listenerId] ?? -1)
                      ?.evidence ?? input.initialEvidence?.[listenerId]
                  )?.snapshot.projection.current ?? null,
              })),
            }),
          })),
          limit,
        ),
      };
    }
    if (!decisions.length)
      throw new Error(
        "No recorded inferences for this agent in the selected range",
      );
    const rows: Trial[] = [];
    const checked = new Set<string>();
    let previous: Experiment["continuation"];
    if (query.mode === "sequential" && query.afterId) {
      const prior = query.replayId && this.experiments.get(query.replayId);
      if (
        !prior ||
        prior.controller !== controller ||
        prior.take !== take ||
        prior.agent !== query.agentId ||
        prior.mode !== query.mode ||
        prior.rows.at(-1)?.id !== query.afterId ||
        !isDeepStrictEqual(prior.candidate, query.candidate)
      )
        throw new Error(
          "Continue sequential replay with the previous page's replayId, nextAfterId and unchanged candidate",
        );
      previous = prior.continuation;
    }
    for (const { id, bar, input, original } of decisions.slice(0, limit)) {
      signal.throwIfAborted();
      const { configuration, context, request, continuity, elapsed } = input;
      const evidence = new Map<string, ProjectionEvidence>(
        Object.entries(input.initialEvidence ?? {}),
      );
      for (const [listener, ref] of Object.entries(input.observations)) {
        const source = observations.get(ref)?.evidence;
        if (!source) continue;
        const extra = input.extraHistory[listener];
        evidence.set(
          listener,
          extra
            ? {
                ...source,
                memory: {
                  ...source.memory,
                  recent: [...extra, ...source.memory.recent],
                },
              }
            : source,
        );
      }
      const key = JSON.stringify([
        continuity,
        configuration.clips.map((c) => [c.role, c.expectedClipReference]),
        !!configuration.policy.emptyClip,
      ]);
      let { playing, held } = context;
      if (query.mode === "sequential" && previous?.key === key) {
        const next = previous.choice === "empty" ? null : previous.choice;
        playing = elapsed ? next : previous.playing;
        held = !playing
          ? 0
          : playing === previous.playing
            ? previous.held + elapsed
            : elapsed - 1;
      }
      const trial = { id, bar, original, playing, held };
      if (
        input.version !== 1 ||
        JSON.stringify(
          buildDecisionRequest(configuration, context, evidence),
        ) !== JSON.stringify(request)
      ) {
        rows.push({
          ...trial,
          candidate: {
            error:
              "Cannot reconstruct exact input: unavailable evidence or changed formatter",
          },
        });
        previous = undefined;
        continue;
      }
      const scope = propose(configuration, query.candidate);
      if (!checked.has(scope.model)) {
        await this.provider.checkInstalled?.(scope.model, signal);
        checked.add(scope.model);
      }
      const candidate = buildDecisionRequest(
        scope,
        { ...context, playing, held },
        evidence,
      );
      try {
        signal.throwIfAborted();
        const answer = await this.provider.decide(candidate, signal);
        rows.push({ ...trial, candidate: answer });
        previous = { key, playing, held, choice: answer.choice };
      } catch (error) {
        signal.throwIfAborted();
        rows.push({ ...trial, candidate: { error: String(error) } });
        previous = undefined;
      }
    }
    signal.throwIfAborted();
    const replayId = randomUUID();
    this.experiments.set(replayId, {
      controller,
      take,
      agent: query.agentId,
      mode: query.mode,
      rows,
      candidate: query.candidate,
      continuation: previous,
    });
    const comparison = this.compare(controller, {
      action: "compare-decisions",
      replayId,
      limit,
    });
    return {
      ...comparison,
      replayId,
      ...(decisions.length > limit && { nextAfterId: rows.at(-1)!.id }),
    };
  }
}
