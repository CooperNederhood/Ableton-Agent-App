import { useState } from "react";
import type { DesktopMonitor } from "../contracts";

type Episode = NonNullable<DesktopMonitor["history"]>[number];
type Pattern = NonNullable<DesktopMonitor["pattern"]>;

function letter(version: number) {
  let label = "";
  for (let n = version; n > 0; n = Math.floor((n - 1) / 26))
    label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
  return label;
}

function duration(bars: number) {
  return `${bars} ${bars === 1 ? "bar" : "bars"}`;
}

function describe(event: Episode, compact = false) {
  const id = letter(event.patternVersion);
  switch (event.kind) {
    case "pattern-established":
      return compact
        ? "Established"
        : `${id} established${event.periodBars ? ` · ${duration(event.periodBars)}` : ""}`;
    case "pattern-changed":
      return `${id} ended`;
    case "fill":
      return compact ? "Fill detected" : `Fill on ${id}`;
  }
}

const views = [
  { key: "rhythm", label: "Rhythm · attacks" },
  { key: "pitch", label: "Pitch class · C–B" },
  { key: "energy", label: "Energy · RMS" },
] as const;

function PatternView({ pattern }: { pattern: Pattern }) {
  const [index, setIndex] = useState(0);
  const { key, label } = views[index]!;
  const available = pattern.some((bar) => bar[key].some((v) => v !== null));
  return (
    <div className="monitor-pattern">
      <div className="monitor-selector">
        <button
          type="button"
          aria-label="Previous visualization"
          onClick={() => setIndex((index + views.length - 1) % views.length)}
        >
          ‹
        </button>
        <strong aria-live="polite">{label}</strong>
        <button
          type="button"
          aria-label="Next visualization"
          onClick={() => setIndex((index + 1) % views.length)}
        >
          ›
        </button>
      </div>
      {available ? (
        <div
          className="monitor-chart"
          role="img"
          aria-label={`${label} across ${duration(pattern.length)}`}
        >
          {pattern.map((bar, i) => (
            <div key={i}>
              <svg viewBox="0 0 100 60" preserveAspectRatio="none">
                {bar[key].map((value, j, samples) => {
                  if (value === null) return null;
                  const width = 100 / samples.length;
                  const height = 1 + value * 55;
                  const y = key === "energy" ? 30 - height / 2 : 58 - height;
                  return (
                    <rect
                      key={j}
                      x={j * width}
                      y={y}
                      width={width * (key === "rhythm" ? 0.78 : 1)}
                      height={key === "pitch" ? 3 : height}
                    />
                  );
                })}
              </svg>
              {i + 1}
            </div>
          ))}
        </div>
      ) : (
        <span>No {label.toLowerCase()} data for this pattern.</span>
      )}
    </div>
  );
}

export function MonitorTile({
  monitor,
  name,
  status,
}: {
  monitor: DesktopMonitor;
  name: string;
  status: string;
}) {
  const [open, setOpen] = useState(false);
  const { state, periodBars, patternVersion, pattern, history = [] } = monitor;
  const active =
    monitor.connected &&
    monitor.ready &&
    monitor.armed &&
    !monitor.pending &&
    (state === "tracking" ||
      state === "deviating" ||
      state === "acquiring" ||
      state === "uncertain");
  const tracking = state === "tracking" || state === "deviating";
  const latest = history.at(-1);
  const current =
    (state === "tracking" &&
      latest?.patternVersion === patternVersion &&
      latest?.kind !== "pattern-changed") ||
    (state === "acquiring" && latest?.kind === "pattern-changed")
      ? latest
      : undefined;
  const past = current ? history.slice(0, -1) : history;
  return (
    <>
      <div className="monitor-heading">
        <strong title={name}>{name}</strong>
        {active && <span>● Armed</span>}
      </div>
      {!active ? (
        <div className="monitor-message">{status}</div>
      ) : (
        <>
          <button
            type="button"
            className="monitor-fold"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <span className="monitor-letter">
              {tracking && patternVersion ? letter(patternVersion) : "…"}
            </span>
            <span>
              <strong>
                {tracking
                  ? `Pattern${periodBars ? ` · ${duration(periodBars)}` : ""}`
                  : state === "uncertain"
                    ? "Uncertain"
                    : "Listening…"}
              </strong>
              <br />
              {current
                ? `${describe(current, true)} · Bar ${current.bar}`
                : state === "uncertain"
                  ? "Waiting for complete audio"
                  : status}
            </span>
          </button>
          {open && (
            <>
              {tracking && pattern?.length ? (
                <PatternView pattern={pattern} />
              ) : (
                <div className="monitor-message">
                  {tracking
                    ? "Pattern detail unavailable."
                    : "Waiting for a repeating phrase."}
                </div>
              )}
              <details className="monitor-history">
                <summary>History</summary>
                {past.length ? (
                  <ol>
                    {past.map((event, i) => (
                      <li key={i}>
                        Bar {event.bar}
                        <br />
                        <strong>{describe(event)}</strong>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <div className="monitor-message">No earlier events.</div>
                )}
              </details>
            </>
          )}
        </>
      )}
    </>
  );
}
