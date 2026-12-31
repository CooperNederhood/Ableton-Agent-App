import type { CSSProperties } from "react";
import type { DecisionView, DesktopEventsState } from "../contracts";
import { decisionChoiceName, decisionStatus } from "./DecisionPanel";

type HistoryRows = NonNullable<
  DesktopEventsState["decisions"]
>[number]["history"];

function result(agent: DecisionView, row: NonNullable<HistoryRows>[number]) {
  const name = decisionChoiceName(agent, row);
  switch (row.outcome) {
    case "queued":
      return ["↗", `Queued ${name}`];
    case "hold":
      return ["=", row.choice === "empty" ? "Stayed silent" : `Kept ${name}`];
    case "stopped":
      return ["■", "Stopped track"];
    case "shadow":
      return ["◇", `Preview: ${name}`];
    case "checking":
      return ["…", "Checking playback"];
    default:
      return ["–", row.choice ? `${name} · ${row.outcome}` : row.outcome];
  }
}

export function DecisionTile({
  agent,
  history = [],
  events,
  color,
}: {
  agent: DecisionView;
  history: HistoryRows;
  events: DesktopEventsState;
  color: string;
}) {
  const { configuration, decisions, playing, queued } = agent;
  const { name, track, clips, policy } = configuration;
  const title = track ? `${name} · ${track.expectedName}` : name;
  const latest = decisions.at(-1);
  const [icon, headline] = latest
    ? result(agent, latest)
    : ["…", decisionStatus(agent)];
  const selected =
    latest?.version === agent.version ? latest.choice : undefined;
  const trigger = latest?.trigger;
  const source =
    events.monitors.listeners.find((m) => m.listenerId === trigger)
      ?.displayName ??
    events.events.find((e) => e.definition.id === trigger)?.definition.name;
  const bank = clips.map((c) => ({
    role: c.role,
    label: c.expectedClipName,
    description: c.description,
  }));
  if (policy.emptyClip)
    bank.push({
      role: "empty",
      label: "Empty clip",
      description: policy.emptyClip,
    });
  const unavailable =
    agent.status === "blocked" || agent.status === "reconnecting";
  return (
    <article
      className="decision-tile"
      style={{ "--agent-color": color } as CSSProperties}
    >
      <div className="decision-heading">
        <strong title={title}>{title}</strong>
        <span>
          {unavailable
            ? decisionStatus(agent)
            : !agent.playbackEnabled
              ? "◇ Audition"
              : agent.granted
                ? "● Live playback"
                : "Not approved"}
        </span>
      </div>
      <div className="decision-latest">
        <span aria-hidden="true">{icon}</span>
        <strong title={headline}>{headline}</strong>
        {latest && <span>Bar {latest.bar}</span>}
      </div>
      {unavailable && agent.reason && (
        <div className="monitor-message">{agent.reason}</div>
      )}
      {bank.length ? (
        <ul aria-label={`${name} clip bank`}>
          {bank.map(({ role, label, description }, i) => {
            const chosen = selected === role;
            return (
              <li
                key={role}
                className={chosen ? "chosen" : undefined}
                title={`${label} · ${description}`}
              >
                <strong>
                  {role === "empty" ? "■" : i + 1} {label}
                </strong>
                <span>
                  {[
                    playing === role && "▶ Playing",
                    queued === role && "↗ Queued",
                    chosen &&
                      queued !== role &&
                      (latest?.outcome === "shadow" ? "◇ Preview" : "Chosen"),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="monitor-message">Add clip choices in Wiring.</div>
      )}
      {latest && (
        <details>
          <summary>Trigger &amp; history</summary>
          <div className="monitor-message">
            {source ?? trigger ?? "Trigger unavailable"} ·{" "}
            {latest.inferenceMs !== undefined
              ? `Model ${latest.inferenceMs}`
              : `Total ${latest.elapsedMs}`}{" "}
            ms
          </div>
          {decisions.length > 1 && (
            <div
              className="decision-history"
              role="region"
              aria-label={`${name} decision history`}
              tabIndex={0}
            >
              {[...history, ...decisions.slice(0, -1)].reverse().map((row) => (
                <div className="decision-past" key={row.snapshotId}>
                  <span>Bar {row.bar}</span>
                  <b>{result(agent, row)[1]}</b>
                </div>
              ))}
            </div>
          )}
        </details>
      )}
    </article>
  );
}
