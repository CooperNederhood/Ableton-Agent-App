import {
  levelAndPulse,
  phraseChanges,
  projectionComparisons,
  projectionGroups,
  projectionLabels,
  projectionRow,
  type ProjectionField,
  type ProjectionRow,
  type StateProjection,
} from "@ableton-agent/agent-config/schemas";
import {
  listeningFeatureDefinition,
  listeningFeatureTypeSchema,
} from "@ableton-agent/protocol";
import { useEffect, useRef, useState } from "react";
import type {
  DecisionView,
  MonitorInspection,
  MonitorReadout,
} from "../contracts";
import { DecisionEstimate } from "./DecisionEstimate";
import type { DesktopState, desktopReducer } from "./state";

const presets: { name: string; rows: StateProjection }[] = [
  { name: "Level and pulse", rows: levelAndPulse },
  { name: "Phrase changes", rows: phraseChanges },
  {
    name: "Rhythmic detail",
    rows: [
      projectionRow(["attack-positions"], 4),
      {
        ...projectionRow(["attack-strength-grid/v1"], 2),
        resolution: "sixteenth",
      },
      projectionRow(["phase", "events"]),
    ],
  },
];
const fieldsOf = (rows: StateProjection) => rows.flatMap((row) => row.fields);
type Props = {
  decision?: DecisionView;
  state: DesktopState;
  dispatch: React.Dispatch<Parameters<typeof desktopReducer>[1]>;
  target: Pick<
    MonitorInspection,
    "listenerId" | "deviceReference" | "trackReference"
  >;
  value: StateProjection | undefined;
  timing: string;
  disabled?: boolean;
  onApply: (projection: StateProjection) => void;
};

export function StateProjectionEditor(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <div className="projection-summary">
      <strong>State projection</strong>
      <span>
        {props.value
          ? fieldsOf(props.value)
              .map((field) => projectionLabels[field])
              .join(" · ")
          : "Default monitor input"}
      </span>
      <button
        type="button"
        disabled={props.disabled}
        onClick={() => setOpen(true)}
      >
        Edit projection…
      </button>
      {open && <ProjectionDialog {...props} close={() => setOpen(false)} />}
    </div>
  );
}

function ProjectionDialog({
  state,
  decision,
  dispatch,
  target,
  value = levelAndPulse,
  timing,
  onApply,
  close,
}: Props & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState(value);
  const [field, select] = useState<ProjectionField>(value[0]!.fields[0]!);
  const [name, setName] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [saving, setSaving] = useState(false);
  const available = [
    ...presets,
    ...(state.preferences.projectionPresets ?? []),
  ];
  const preset = available.find(
    (p) => JSON.stringify(p.rows) === JSON.stringify(rows),
  );
  const selected = fieldsOf(rows);
  const current = rows.find((r) => r.fields.includes(field));
  const row = current ?? projectionRow([field]);
  const feature = listeningFeatureTypeSchema.safeParse(field);
  const definition = feature.success
    ? listeningFeatureDefinition(feature.data)
    : undefined;
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  function edit(key: ProjectionField, change?: Partial<ProjectionRow>) {
    const index = rows.findIndex((r) => r.fields.includes(key));
    const next = rows.flatMap((r) =>
      r.fields.includes(key)
        ? r.fields.filter((f) => f !== key).map((f) => ({ ...r, fields: [f] }))
        : [r],
    );
    if (change)
      next.splice(index < 0 ? next.length : index, 0, {
        ...(rows[index] ?? projectionRow([key])),
        fields: [key],
        ...change,
      });
    setRows(next);
  }
  async function savePreset() {
    setSaving(true);
    try {
      const prefs = await window.desktop.preferences.get();
      const preferences = await window.desktop.preferences.set({
        ...prefs,
        projectionPresets: [
          ...(prefs.projectionPresets ?? []),
          { name: name!.trim(), rows },
        ],
      });
      dispatch({
        type: "event",
        event: { type: "preferences.changed", preferences },
      });
      setName(undefined);
      setFailure(undefined);
    } catch (error) {
      setFailure(
        error instanceof Error ? error.message : "Could not save preset",
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <dialog
      ref={dialog}
      aria-label="State projection"
      className="projection-dialog"
      onCancel={close}
    >
      <header>
        <strong>State projection</strong>
        <span>
          {
            state.events.monitors.listeners.find(
              (m) => m.listenerId === target.listenerId,
            )?.displayName
          }
        </span>
        <span>{timing}</span>
      </header>
      <div className="projection-tools">
        <label>
          Preset{" "}
          <select
            aria-label="Projection preset"
            value={preset?.name ?? ""}
            onChange={(e) => {
              const next = available.find(
                (p) => p.name === e.target.value,
              )!.rows;
              setRows(next);
              select(next[0]!.fields[0]!);
            }}
          >
            <option value="" disabled>
              Custom
            </option>
            {available.map((p) => (
              <option key={p.name}>{p.name}</option>
            ))}
          </select>
        </label>
        {name === undefined ? (
          <button type="button" onClick={() => setName("")}>
            Save preset…
          </button>
        ) : (
          <>
            <input
              aria-label="Preset name"
              placeholder="Preset name"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              type="button"
              disabled={
                saving ||
                !rows.length ||
                !name.trim() ||
                available.some((p) => p.name === name.trim())
              }
              onClick={() => void savePreset()}
            >
              Save preset
            </button>
            <button type="button" onClick={() => setName(undefined)}>
              Dismiss
            </button>
          </>
        )}
        {failure && <span role="alert">{failure}</span>}
      </div>
      <div className="projection-panes">
        <section>
          <h3>Measurements</h3>
          {Object.entries(projectionGroups).map(([group, keys]) => (
            <details
              key={group}
              open={keys.some((k) => selected.includes(k) || field === k)}
            >
              <summary>{group}</summary>
              {keys.map((k) => (
                <div key={k} className="projection-item">
                  <input
                    type="checkbox"
                    aria-label={`Include ${projectionLabels[k]}`}
                    checked={selected.includes(k)}
                    onChange={(e) => {
                      select(k);
                      edit(k, e.target.checked ? {} : undefined);
                    }}
                  />
                  <button
                    type="button"
                    aria-pressed={field === k}
                    onClick={() => select(k)}
                  >
                    {projectionLabels[k]}
                  </button>
                </div>
              ))}
            </details>
          ))}
        </section>
        <section>
          <h3>Configuration</h3>
          <label className="wiring-check">
            <input
              type="checkbox"
              checked={!!current}
              onChange={(e) => edit(field, e.target.checked ? {} : undefined)}
            />
            {projectionLabels[field]}
          </label>
          {definition?.grid && (
            <>
              <h4>Grid resolution</h4>
              <div className="wiring-seg">
                {(["bar", "beat", "eighth", "sixteenth"] as const).map(
                  (resolution, i) => (
                    <button
                      type="button"
                      key={resolution}
                      aria-pressed={row.resolution === resolution}
                      onClick={() => edit(field, { resolution })}
                    >
                      {["Bar", "Beat", "1/8", "1/16"][i]}
                    </button>
                  ),
                )}
              </div>
            </>
          )}
          {definition &&
            definition.dimensions > 1 &&
            field !== "mid-side-grid/v1" && (
              <>
                <h4>Channels</h4>
                <div className="wiring-seg">
                  {(["all", "left", "right"] as const).map((channel, i) => (
                    <button
                      type="button"
                      key={channel}
                      aria-pressed={row.channel === channel}
                      onClick={() => edit(field, { channel })}
                    >
                      {["Both", "Left", "Right"][i]}
                    </button>
                  ))}
                </div>
              </>
            )}
          {(definition || field === "attack-positions") && (
            <>
              <h4>History · including this bar</h4>
              <div className="wiring-seg">
                {([1, 2, 4, 8] as const).map((bars) => (
                  <button
                    type="button"
                    key={bars}
                    aria-pressed={row.bars === bars}
                    onClick={() => edit(field, { bars })}
                  >
                    {bars === 1 ? "Now" : `${bars} bars`}
                  </button>
                ))}
              </div>
            </>
          )}
          {definition && (
            <>
              <h4>Compare bar values</h4>
              {projectionComparisons.map((key) => (
                <label className="wiring-check" key={key}>
                  <input
                    type="checkbox"
                    checked={row.compare.includes(key)}
                    onChange={(e) =>
                      edit(field, {
                        compare: e.target.checked
                          ? [...row.compare, key]
                          : row.compare.filter((k) => k !== key),
                      })
                    }
                  />
                  {
                    {
                      change: "Change since last bar",
                      trend: "Direction and consecutive steps",
                      baseline: `Difference from prior ${row.bars}-bar mean`,
                      expected: "Difference from same point in loop",
                      statistics: "Minimum, mean, maximum and variance",
                    }[key]
                  }
                </label>
              ))}
              <p>{definition.description}</p>
            </>
          )}
          {field === "attack-positions" && (
            <p>Positions use sixteenths. 2&amp; is halfway through beat 2.</p>
          )}
        </section>
        <section>
          <h3>Agent input</h3>
          {rows.length ? (
            <Preview
              decision={decision}
              tempo={state.snapshot?.tempo}
              rows={rows}
              target={target}
              sessionId={state.activeSessionId}
            />
          ) : (
            <p>Select a measurement to preview it.</p>
          )}
        </section>
      </div>
      <footer>
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={!rows.length}
          onClick={() => {
            onApply(rows);
            close();
          }}
        >
          Apply projection
        </button>
      </footer>
    </dialog>
  );
}

function Preview({
  decision,
  tempo,
  rows,
  target,
  sessionId,
}: {
  decision: DecisionView | undefined;
  tempo: number | undefined;
  rows: StateProjection;
  target: Props["target"];
  sessionId: string | undefined;
}) {
  const [reading, setReading] = useState<MonitorReadout>();
  const bars = reading?.previews;
  const [id, setId] = useState<string>();
  const [error, setError] = useState<string>();
  const { listenerId, trackReference, deviceReference } = target;
  useEffect(() => {
    setReading(undefined);
    if (!sessionId) return;
    let closed = false;
    let timer: number;
    async function refresh() {
      try {
        const result = await window.desktop.monitors.inspect({
          sessionId: sessionId!,
          listenerId,
          trackReference,
          deviceReference,
          stateProjection: rows,
        });
        if (!closed) {
          setReading(result);
          setError(undefined);
        }
      } catch (e) {
        if (!closed)
          setError(e instanceof Error ? e.message : "Preview unavailable");
      }
      if (!closed) timer = window.setTimeout(() => void refresh(), 1000);
    }
    void refresh();
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, listenerId, trackReference, deviceReference, rows]);
  if (error) return <p role="alert">{error}</p>;
  if (!reading || !bars?.length)
    return (
      <p>
        {reading || !sessionId ? "Preview unavailable." : "Loading preview…"}
      </p>
    );
  const bar = bars.find((b) => b.id === id) ?? bars.at(-1)!;
  const index = bars.indexOf(bar);
  const maximum = Math.max(...bars.map((b) => b.level ?? 0));
  return (
    <>
      <p>
        <strong>
          {reading.previewSource === "example"
            ? "Example data · Synth"
            : "Monitor"}
        </strong>{" "}
        · Bar {bar.bar} · {bar.text.length} characters
      </p>
      {decision && (
        <DecisionEstimate
          agent={decision}
          projection={bar.text}
          tempo={tempo}
        />
      )}
      <div
        className="projection-levels"
        role="group"
        aria-label="RMS level by bar"
      >
        {bars.map((b) => {
          const label = `Bar ${b.bar} · ${b.level == null ? "Unavailable" : `${(100 * b.level).toFixed(1)}% RMS`}`;
          return (
            <button
              type="button"
              key={b.id}
              title={label}
              aria-label={label}
              aria-pressed={b.id === bar.id}
              onClick={() => setId(b.id)}
            >
              {b.level == null ? (
                "?"
              ) : (
                <span
                  style={{
                    height: `${maximum ? (100 * b.level) / maximum : 0}%`,
                  }}
                />
              )}
            </button>
          );
        })}
      </div>
      <div className="projection-tools">
        <button
          type="button"
          aria-label="Previous bar"
          disabled={!index}
          onClick={() => setId(bars[index - 1]?.id)}
        >
          ‹
        </button>
        <input
          type="range"
          aria-label="Preview bar"
          min={0}
          max={bars.length - 1}
          value={index}
          onChange={(e) => setId(bars[e.target.valueAsNumber]?.id)}
        />
        <button
          type="button"
          aria-label="Next bar"
          disabled={index === bars.length - 1}
          onClick={() => setId(bars[index + 1]?.id)}
        >
          ›
        </button>
        <button
          type="button"
          aria-pressed={!bars.some((b) => b.id === id)}
          onClick={() => setId(undefined)}
        >
          Latest
        </button>
      </div>
      <pre>
        {bar.text
          .split(/(\[[^\]\n]+\])/)
          .map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part))}
      </pre>
      <p>
        {reading.previewSource === "example" &&
          "Preview only. Your monitor replaces this example after one complete bar. "}
        Oldest to newest. ? means unavailable. The text shows only this monitor.
      </p>
    </>
  );
}
