import {
  decisionConfigurationSchema,
  decisionChoiceIssue,
  synthDrumPreset,
  type DecisionConfiguration as Configuration,
  type DecisionMonitor,
  type DecisionWire,
} from "@ableton-agent/agent-config/schemas";
import { useEffect, useState } from "react";
import type {
  DesktopMonitor,
  DecisionOperation,
  DecisionView,
  MonitorInspection,
  MonitorReadout,
} from "../contracts";
import { activeSession, type DesktopState } from "./state";
import { Icon } from "./Icon";
import { DecisionEstimate } from "./DecisionEstimate";
import { DecisionModelPicker, useDecisionModels } from "./DecisionModelPicker";
import "./clip-launching.css";

type Policy = Configuration["policy"];
export function decisionStatus(agent: DecisionView): string {
  return {
    waiting: "Waiting for input",
    listening: "Listening",
    reconnecting: "Reconnecting",
    blocked: "Blocked",
  }[agent.status];
}

export function DecisionReadiness({ agent }: { agent: DecisionView }) {
  return (
    <>
      <strong>{decisionStatus(agent)}</strong>
      {agent.readiness?.map((reason) => (
        <span key={reason}>{reason}</span>
      ))}
      {agent.reason && !agent.readiness?.includes(agent.reason) && (
        <span>{agent.reason}</span>
      )}
    </>
  );
}

export function MonitorEvidence({
  monitor,
  sessionId,
  wire,
}: {
  monitor: DesktopMonitor;
  sessionId: string | undefined;
  wire?: MonitorInspection["wire"];
}) {
  const { listenerId, deviceReference, trackReference, armed, connected } =
    monitor;
  const [reading, setReading] = useState<MonitorReadout | null>();
  const [now, setNow] = useState(Date.now);
  const wireId = wire?.id;
  const eventId = wire?.eventId;
  useEffect(() => {
    setReading(undefined);
    if (!armed || !connected || !sessionId) return;
    let closed = false;
    let timer: number;
    // Inspect only the selected device; rediscovery can re-arm Live.
    const inspect = async () => {
      try {
        const result = await window.desktop.monitors.inspect({
          sessionId,
          listenerId,
          deviceReference,
          trackReference,
          ...(wireId && eventId && { wire: { id: wireId, eventId } }),
        });
        if (!closed) setReading(result);
      } catch {
        if (!closed) setReading(null);
      }
      if (!closed) {
        setNow(Date.now());
        timer = window.setTimeout(() => void inspect(), 1000);
      }
    };
    void inspect();
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [
    sessionId,
    listenerId,
    deviceReference,
    trackReference,
    armed,
    connected,
    wireId,
    eventId,
  ]);
  if (!armed || !connected) return null;
  if (reading === null)
    return <p className="wiring-help">Bar details unavailable. Retrying…</p>;
  const latest = reading ? reading.latest : monitor.latest;
  if (!latest)
    return <p className="wiring-help">Waiting for a completed bar.</p>;
  const seconds = Math.max(0, Math.floor((now - latest.publishedAtMs) / 1000));
  return (
    <div className="tabular">
      Last bar {latest.bar} · {seconds} s ago · Coverage {latest.available}/
      {latest.total}
      {reading?.skippedBars !== undefined && (
        <> · Skipped bars: {reading.skippedBars}</>
      )}
      <details className="wiring-advanced">
        <summary>Advanced · Bar details</summary>
        <div>
          Snapshot <code>{latest.id}</code>
        </div>
        <div>
          Published {new Date(latest.publishedAtMs).toLocaleTimeString()}
        </div>
      </details>
    </div>
  );
}

export function DecisionTrigger({
  policy,
  update,
}: {
  policy: DecisionMonitor;
  update: (change: Partial<DecisionMonitor>) => void;
}) {
  return (
    <fieldset className="wiring-fieldset">
      <legend className="wiring-sub">When to listen</legend>
      <select
        aria-label="Decision trigger"
        value={policy.trigger}
        onChange={(e) =>
          update({ trigger: e.target.value as DecisionMonitor["trigger"] })
        }
      >
        <option value="bar">Each bar</option>
        <option value="event">Pattern events</option>
        <option value="both">Bars and pattern events</option>
      </select>
      {policy.trigger !== "bar" &&
        (["pattern-established", "pattern-changed", "fill"] as const).map(
          (kind) => (
            <label key={kind} className="wiring-check">
              <input
                type="checkbox"
                checked={policy.events.includes(kind)}
                onChange={(e) =>
                  update({
                    events: e.target.checked
                      ? [...policy.events, kind]
                      : policy.events.filter((event) => event !== kind),
                  })
                }
              />
              {kind === "fill"
                ? "Fill"
                : kind === "pattern-established"
                  ? "Pattern found"
                  : "Pattern changes"}
            </label>
          ),
        )}
    </fieldset>
  );
}

export function decisionChoiceName(
  agent: DecisionView,
  row: Pick<
    DecisionView["decisions"][number],
    "choice" | "choiceName" | "version"
  >,
) {
  if (row.choiceName) return row.choiceName;
  if (!row.choice) return "No choice";
  if (row.choice === "empty") return "Empty clip";
  if (row.version !== agent.version) return "Previous choice";
  return (
    agent.configuration.clips.find((c) => c.role === row.choice)
      ?.expectedClipName ?? "Unknown choice"
  );
}

function Results({ agent }: { agent: DecisionView }) {
  const latest = agent.decisions.at(-1);
  const name = (role: string | null | undefined) =>
    role === "empty"
      ? "Empty clip"
      : agent.configuration.clips.find((c) => c.role === role)
          ?.expectedClipName;
  return (
    <>
      <div role="status">
        <div className="decision-readiness">
          <DecisionReadiness agent={agent} />
        </div>
        <div>Revision {agent.version}</div>
        <div className="tabular">Skipped bars: {agent.skippedBars}</div>
        {latest && (
          <div>
            Last input: bar {latest.bar} · {decisionChoiceName(agent, latest)} ·{" "}
            {latest.outcome === "hold" ? "unchanged" : latest.outcome}
          </div>
        )}
        <div>
          Playing: {name(agent.playing) ?? "—"} · Queued:{" "}
          {name(agent.queued) ?? "—"}
        </div>
      </div>
      {!!agent.decisions.length && (
        <details className="wiring-advanced">
          <summary>Advanced · Recent decisions</summary>
          {agent.decisions
            .slice()
            .reverse()
            .map((row) => (
              <details key={row.snapshotId} className="wiring-advanced">
                <summary>
                  Bar {row.bar} · {decisionChoiceName(agent, row)} ·{" "}
                  {row.outcome === "hold" ? "unchanged" : row.outcome}
                </summary>
                <div>
                  Snapshot <code>{row.snapshotId}</code> · Revision{" "}
                  {row.version} ·{" "}
                  {row.inferenceStartMs !== undefined ||
                  row.inferenceMs !== undefined
                    ? `Model ran · ${row.inferenceMs ?? row.elapsedMs} ms`
                    : "No inference recorded"}
                </div>
                <pre>{row.input}</pre>
              </details>
            ))}
        </details>
      )}
    </>
  );
}

function ClipChoice({
  name,
  description,
  playing,
  stop,
  onChange,
}: {
  name: string;
  description: string | undefined;
  playing?: boolean;
  stop?: boolean;
  onChange: (description: string | undefined) => void;
}) {
  return (
    <div className="clip-choice">
      <label className="wiring-check">
        <input
          type="checkbox"
          aria-label={name}
          checked={description !== undefined}
          onChange={(e) => onChange(e.target.checked ? "" : undefined)}
        />
        <span className={stop ? "clip-stop" : "clip-swatch"} />
        <strong title={name}>{name}</strong>
        {playing && <span className="clip-playing">▶ Playing</span>}
        {stop && <span>Stop track</span>}
      </label>
      {description !== undefined && (
        <div className="wiring-field">
          <textarea
            rows={2}
            aria-label={`Musical description for ${name}`}
            placeholder="Describe this clip’s musical role…"
            required
            value={description}
            onChange={(e) => onChange(e.target.value)}
          />
        </div>
      )}
    </div>
  );
}

export function DecisionPanel({
  state,
  owner,
  agent,
  wireName,
  onWire,
  onSaved,
  onSelect,
  onClose,
  onError,
}: {
  state: DesktopState;
  owner: string;
  agent: DecisionView | undefined;
  wireName: (wire: DecisionWire) => string;
  onWire: (wire: DecisionWire) => void;
  onSaved: (agent: DecisionView | undefined) => void;
  onSelect: (owner: string) => void;
  onClose: () => void;
  onError: (error: unknown, fallback: string) => void;
}) {
  const agents = activeSession(state)?.activeAgents ?? [];
  const version = agent?.version ?? 0;
  const [draft, setDraft] = useState<{
    version: number;
    changes: Partial<Configuration>;
    playback?: boolean;
    descriptions?: Record<string, string>;
  }>();
  const [busy, setBusy] = useState(false);
  const models = useDecisionModels();
  const [presetIndex, setPresetIndex] = useState<number>();
  const [defaults] = useState(() => ({
    name: "",
    ...decisionConfigurationSchema
      .omit({ name: true, model: true, policy: true })
      .parse({}),
    policy: { instructions: "", minDwellBars: 1 },
    model: undefined,
  }));
  const config = {
    ...(agent?.configuration ?? defaults),
    ...draft?.changes,
  };
  const { clips, wires } = config;
  const policy: Policy = config.policy;
  const choiceIssue = decisionChoiceIssue(config);
  const monitors = wires.filter((wire) => wire.kind === "monitor");
  const presetWire = monitors[presetIndex ?? 0] ?? monitors[0];
  const tracks =
    state.snapshot?.tracks.filter(
      (t) => t.kind === "midi" && t.index !== undefined,
    ) ?? [];
  const track = tracks.find(
    (t) =>
      t.id === config.track?.expectedReference &&
      t.index === config.track.index &&
      t.name === config.track.expectedName,
  );
  const eligible =
    track?.clips.filter((clip) => {
      const details = state.snapshot?.sessionClips?.find(
        (c) => c.id === clip.id,
      );
      return (
        clip.name.trim() &&
        clip.name.length <= 128 &&
        details?.kind !== "audio" &&
        details?.looping !== false &&
        !details?.muted
      );
    }) ?? [];
  const playbackEdited =
    !!draft?.playback ||
    !!draft?.changes.track ||
    !!draft?.changes.clips ||
    policy.emptyClip !== agent?.configuration.policy.emptyClip;
  const playback = draft?.playback ?? agent?.playbackEnabled ?? true;
  const pendingPlayback = agent && playback && config.track && !agent.granted;
  const edit = (
    change: Partial<Configuration>,
    extra: Pick<NonNullable<typeof draft>, "playback" | "descriptions"> = {},
  ) =>
    setDraft({
      ...draft,
      ...extra,
      changes: { ...draft?.changes, ...change },
      version: draft?.version ?? version,
    });
  const update = (change: Partial<Policy>) =>
    edit({ policy: { ...policy, ...change } });
  const stale = !!draft && draft.version !== version;
  const parsed = decisionConfigurationSchema.safeParse(config);
  const invalid = !parsed.success;
  const changeClips = (next: Configuration["clips"]) => {
    const mapped = wires.map((wire) => {
      if (wire.kind !== "monitor" || !wire.intensity) return wire;
      const bands = wire.intensity.bands.flatMap((band) => {
        const previous = clips.find((clip) => clip.role === band.role);
        const replacement = next.find(
          (clip) =>
            clip.expectedClipReference === previous?.expectedClipReference,
        );
        return replacement ? [{ ...band, role: replacement.role }] : [];
      });
      return {
        ...wire,
        intensity: bands.length ? { ...wire.intensity, bands } : undefined,
      };
    });
    return {
      clips: next,
      ...(mapped.some((wire, i) => wire !== wires[i]) && { wires: mapped }),
    };
  };
  const missing = clips.filter(
    (c) =>
      !eligible.some(
        (t) =>
          t.id === c.expectedClipReference &&
          t.sceneIndex === c.sceneIndex &&
          t.name === c.expectedClipName,
      ),
  );
  const save = async (remove = false) => {
    setBusy(true);
    let saved = agent;
    const send = async (operation: DecisionOperation) => {
      const {
        agents: [result],
      } = await window.desktop.events.decision(owner, operation);
      saved = result;
    };
    try {
      if (!agent) {
        await send({
          action: "create-decision-agent",
          configuration: parsed.data!,
        });
      } else if (remove) {
        await send({
          action: "delete-decision-agent",
          agentId: agent.agentId,
          expectedVersion: version,
        });
        onClose();
      } else {
        const revision = () => ({
          agentId: agent.agentId,
          expectedVersion: saved!.version,
        });
        if (!playback && agent.playbackEnabled)
          await send({
            action: "revoke-decision-agent-actions",
            ...revision(),
          });
        if (draft && Object.keys(draft.changes).length)
          await send({
            action: "update-decision-agent",
            ...revision(),
            changes: {
              ...draft.changes,
              ...("track" in draft.changes && { track: config.track ?? null }),
            },
          });
        if (playback && track && !saved?.granted && (playbackEdited || !draft))
          await send({ action: "grant-decision-agent-actions", ...revision() });
      }
    } catch (error) {
      onError(error, "Decision agent command failed");
    } finally {
      if (saved !== agent) {
        onSaved(saved);
        setDraft(undefined);
      }
      setBusy(false);
    }
  };
  if (!agents.some((a) => a.id === owner))
    return (
      <p role="status">
        This decision agent or its controller is no longer available.
      </p>
    );

  return (
    <fieldset className="wiring-fieldset decision-panel" disabled={busy}>
      {agent && <strong>{agent.configuration.name}</strong>}
      {stale && (
        <div role="alert">
          The decision agent changed. Reload before editing.
          <button type="button" onClick={() => setDraft(undefined)}>
            Reload configuration
          </button>
        </div>
      )}
      <details className="wiring-advanced" open={!agent}>
        <summary>Agent settings · {config.model ?? "Choose a model"}</summary>
        <label className="wiring-field">
          Type 2 controller
          <select
            value={owner}
            disabled={!!agent}
            onChange={(e) => onSelect(e.target.value)}
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.label}
              </option>
            ))}
          </select>
        </label>
        <fieldset className="wiring-fieldset" disabled={stale}>
          <label className="wiring-field">
            Name
            <input
              maxLength={64}
              value={config.name}
              aria-invalid={!config.name.trim()}
              onChange={(e) => edit({ name: e.target.value })}
            />
          </label>
          {!config.name.trim() && (
            <p className="wiring-help">
              Enter a name. You can connect sources and choose actions later.
            </p>
          )}
          <DecisionModelPicker
            models={models}
            value={config.model}
            onChange={(model) => edit({ model })}
          />
          <label className="wiring-field">
            Standing instructions
            <textarea
              required
              placeholder="Describe how the agent should choose an action."
              value={policy.instructions}
              onChange={(e) => update({ instructions: e.target.value })}
            />
          </label>
          {!policy.instructions.trim() &&
            (agent || policy.instructions.length > 0) && (
              <p role="alert">Explain how to choose an action.</p>
            )}
        </fieldset>
      </details>
      {agent && (
        <fieldset className="wiring-fieldset" disabled={stale}>
          <>
            <details className="wiring-advanced">
              <summary>
                Inputs · {wires.map(wireName).join(", ") || "Not connected"}
              </summary>
              {!wires.length && (
                <p className="wiring-help">
                  Drag a monitor or Live event to this agent to connect it.
                </p>
              )}
              {wires.map((wire, i) => (
                <button
                  type="button"
                  key={i}
                  disabled={!!draft}
                  onClick={() => onWire(wire)}
                >
                  Edit {wireName(wire)} ·{" "}
                  {!wire.enabled
                    ? "Paused"
                    : wire.responseMode === "automatic"
                      ? "Trigger"
                      : "Context only"}
                </button>
              ))}
            </details>
            <div className="wiring-sub">Decisions</div>
            <section
              className="clip-launching"
              style={{ "--row-color": track?.color } as React.CSSProperties}
            >
              <h3>
                <Icon name="clip" /> Clip launching
              </h3>
              <label className="wiring-check">
                Track
                <select
                  aria-label="Target track"
                  value={track?.id ?? (config.track ? "missing" : "")}
                  onChange={(e) => {
                    const target = tracks.find((t) => t.id === e.target.value);
                    edit({
                      track: target && {
                        expectedReference: target.id,
                        expectedName: target.name,
                        index: target.index!,
                      },
                      ...changeClips([]),
                      policy: { ...policy, emptyClip: undefined },
                    });
                  }}
                >
                  {config.track && !track && (
                    <option disabled value="missing">
                      Missing: {config.track.expectedName}
                    </option>
                  )}
                  <option value="">No launch target</option>
                  {tracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.index! + 1} · {t.name}
                    </option>
                  ))}
                </select>
              </label>
              {track && (
                <>
                  <strong>Clip choices</strong>
                  <div className="wiring-help">
                    Select clips and describe their musical roles.
                  </div>
                  <div className="clip-bank">
                    {eligible.map((c) => {
                      const selected = clips.find(
                        (clip) =>
                          clip.expectedClipReference === c.id &&
                          !missing.includes(clip),
                      );
                      return (
                        <ClipChoice
                          key={c.id}
                          name={c.name}
                          description={selected?.description}
                          playing={c.status === "playing"}
                          onChange={(description) => {
                            if (selected) {
                              if (description === undefined)
                                edit(
                                  changeClips(
                                    clips.filter((k) => k !== selected),
                                  ),
                                  {
                                    descriptions: {
                                      ...draft?.descriptions,
                                      [c.id]: selected.description,
                                    },
                                  },
                                );
                              else
                                edit({
                                  clips: clips.map((k) =>
                                    k === selected ? { ...k, description } : k,
                                  ),
                                });
                              return;
                            }
                            let n = c.sceneIndex + 1;
                            while (clips.some((k) => k.role === `clip${n}`))
                              n++;
                            edit({
                              clips: [
                                ...clips,
                                {
                                  role: `clip${n}`,
                                  description:
                                    draft?.descriptions?.[c.id] ?? "",
                                  expectedClipReference: c.id,
                                  expectedClipName: c.name,
                                  sceneIndex: c.sceneIndex,
                                },
                              ],
                            });
                          }}
                        />
                      );
                    })}
                    <ClipChoice
                      name="Empty clip"
                      stop
                      description={policy.emptyClip}
                      onChange={(value) => {
                        const key = `stop:${track.id}`;
                        const emptyClip =
                          value === undefined
                            ? undefined
                            : policy.emptyClip === undefined
                              ? (draft?.descriptions?.[key] ??
                                "Stop playback on this track only.")
                              : value;
                        edit(
                          { policy: { ...policy, emptyClip } },
                          {
                            descriptions: {
                              ...draft?.descriptions,
                              [key]: emptyClip ?? policy.emptyClip ?? "",
                            },
                          },
                        );
                      }}
                    />
                  </div>
                  {!eligible.length && (
                    <p className="wiring-help">
                      Add a named looping MIDI Session clip in Live.
                    </p>
                  )}
                </>
              )}
              {clips.length === 4 && presetWire && !policy.emptyClip && (
                <details className="wiring-advanced">
                  <summary>Synth preset</summary>
                  <p className="wiring-help">
                    Add loops in order: sparse, steady, dense, then empty for
                    silence. This replaces roles, descriptions and listening
                    settings.
                  </p>
                  <label className="wiring-field">
                    Preset monitor
                    <select
                      aria-label="Preset monitor"
                      value={monitors.indexOf(presetWire)}
                      onChange={(e) => setPresetIndex(Number(e.target.value))}
                    >
                      {monitors.map((wire, i) => (
                        <option key={i} value={i}>
                          {wireName(wire)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      const { monitor, ...preset } = synthDrumPreset(clips);
                      edit({
                        ...preset,
                        wires: wires.map((wire) =>
                          wire === presetWire
                            ? {
                                ...presetWire,
                                ...monitor,
                                stateProjection: undefined,
                                intensity: undefined,
                                includePattern: false,
                              }
                            : wire,
                        ),
                      });
                    }}
                  >
                    Use Tev 4B synth preset
                  </button>
                </details>
              )}
              {missing.map((clip) => (
                <button
                  key={clip.expectedClipReference}
                  type="button"
                  onClick={() =>
                    edit(changeClips(clips.filter((c) => c !== clip)))
                  }
                >
                  Remove missing clip · {clip.expectedClipName}
                </button>
              ))}
              <label className="wiring-check clip-timing">
                Minimum bars between changes
                <input
                  type="number"
                  min={1}
                  max={32}
                  value={policy.minDwellBars}
                  onChange={(e) =>
                    update({ minDwellBars: Number(e.target.value) })
                  }
                />
              </label>
              {(!Number.isInteger(policy.minDwellBars) ||
                policy.minDwellBars < 1 ||
                policy.minDwellBars > 32) && (
                <p role="alert">Choose a whole number from 1 to 32 bars.</p>
              )}
            </section>
            {parsed.success && (
              <DecisionEstimate
                agent={agent}
                config={parsed.data}
                tempo={state.snapshot?.tempo}
              />
            )}
            <div className="wiring-sub">Playback</div>
            <label className="wiring-check">
              <input
                type="checkbox"
                checked={playback}
                disabled={!track && !agent.playbackEnabled}
                onChange={(e) => edit({}, { playback: e.target.checked })}
              />
              Allow clip launches and stops in Live
            </label>
            {pendingPlayback && !draft && (
              <button
                type="button"
                disabled={!track || !!choiceIssue || !!missing.length}
                onClick={() => void save()}
              >
                Approve playback for these clips
              </button>
            )}
            <details className="wiring-advanced">
              <summary>Activity · {decisionStatus(agent)}</summary>
              <Results agent={agent} />
            </details>
          </>
        </fieldset>
      )}
      <div className="wiring-footer">
        {track && choiceIssue && <span role="status">{choiceIssue}.</span>}
        {(draft || !agent) && (
          <button
            type="button"
            className="primary"
            disabled={
              stale ||
              !draft ||
              invalid ||
              ((!agent || draft.changes.model !== undefined) &&
                !models.entries.some(
                  (entry) =>
                    entry.model === config.model && entry.status === "ready",
                )) ||
              (!!config.track &&
                (!!choiceIssue || !!missing.length || !track) &&
                playbackEdited)
            }
            onClick={() => void save()}
          >
            {agent ? "Save changes" : "Create decision agent"}
          </button>
        )}
        {draft && (
          <button type="button" onClick={() => setDraft(undefined)}>
            Discard changes
          </button>
        )}
        {agent && !draft && (
          <button type="button" onClick={() => void save(true)}>
            Delete decision agent
          </button>
        )}
      </div>
    </fieldset>
  );
}
