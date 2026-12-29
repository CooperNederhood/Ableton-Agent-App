import {
  decisionConfigurationSchema,
  type DecisionConfiguration as Configuration,
} from "@ableton-agent/agent-config/schemas";
import { listeningFeatureTypeSchema } from "@ableton-agent/protocol";
import { useEffect, useState } from "react";
import type {
  DesktopLiveEventState,
  DesktopMonitor,
  DesktopTrack,
  DecisionOperation,
  DecisionView,
  MonitorInspection,
  MonitorReadout,
} from "../contracts";
import { latestStateLabel, monitorContextLabels } from "./live-event-drafts";
import { activeSession, type DesktopState } from "./state";

type Policy = Configuration["policy"];
type Input = Policy["inputs"][number];
const summaryWindows = [1, 2, 4, 8];
const needsWindow = ({ source }: Input) =>
  source === "statistics" || source === "deviations";
type Connection =
  | { kind: "monitor"; monitor: DesktopMonitor }
  | { kind: "event"; event: DesktopLiveEventState };

export function decisionStatus(agent: DecisionView): string {
  return {
    waiting: "Waiting for input",
    listening: "Listening",
    reconnecting: "Reconnecting",
    blocked: "Blocked",
  }[agent.status];
}

function monitorTarget(monitor?: DesktopMonitor) {
  return {
    listenerId: monitor?.listenerId ?? "",
    sourceDeviceReference: monitor?.deviceReference ?? "",
    sourceTrackReference: monitor?.trackReference ?? "",
  };
}

function trackTarget(track?: DesktopTrack) {
  return {
    expectedReference: track?.id ?? "",
    expectedName: track?.name ?? "",
    index: track?.index ?? -1,
  };
}

function withoutChoice(policy: Policy, role: string): Policy {
  const bands = policy.intensity?.bands.filter((band) => band.role !== role);
  return {
    ...policy,
    choices: policy.choices.filter((choice) => choice !== role),
    intensity:
      policy.intensity && bands?.length
        ? { ...policy.intensity, bands }
        : undefined,
  };
}

function newConfiguration(): Configuration {
  return {
    name: "",
    model: "tev1:0.8b",
    ...monitorTarget(),
    track: trackTarget(),
    clips: [],
    policy: {
      instructions:
        "Follow the source’s rhythm and level. Choose a matching clip or hold when the current clip fits.",
      trigger: "bar",
      events: [],
      historyBars: 4,
      minDwellBars: 1,
      choices: [],
      inputs: [
        {
          source: "current",
          feature: "attack-activity-grid/v1",
          channel: "all",
          format: "values",
        },
        {
          source: "current",
          feature: "level-grid/v1",
          channel: "all",
          format: "mean",
        },
      ],
    },
  };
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

function Measurements({
  policy,
  update,
}: {
  policy: Policy;
  update: (change: Partial<Policy>) => void;
}) {
  const { inputs } = policy;
  const windowed = inputs.some(needsWindow);
  return (
    <fieldset className="wiring-fieldset">
      <legend className="wiring-sub">What to include</legend>
      {inputs.map((input, i) => {
        const edit = (change: Partial<Input>) =>
          update({
            inputs: inputs.map((row, j) =>
              j === i ? { ...row, ...change } : row,
            ),
          });
        const source = input.source ?? "history";
        const summary = needsWindow(input) || source === "trends";
        return (
          <div key={i} className="decision-input">
            <select
              aria-label={`Measurement ${i + 1}`}
              value={input.feature}
              onChange={(e) =>
                edit({ feature: e.target.value as Input["feature"] })
              }
            >
              {listeningFeatureTypeSchema.options.map((feature) => (
                <option key={feature} value={feature}>
                  {feature.split("/")[0]?.replaceAll("-", " ")}
                </option>
              ))}
            </select>
            <select
              aria-label={`Source ${i + 1}`}
              value={source}
              onChange={(e) => {
                const next = e.target.value as Input["source"];
                const row = { ...input, source: next };
                if (
                  needsWindow(row) ||
                  next === "trends" ||
                  (next === "current" && input.format === "change")
                )
                  row.format = "mean";
                update({
                  inputs: inputs.map((item, j) => (i === j ? row : item)),
                  ...(needsWindow(row) &&
                  !summaryWindows.includes(policy.historyBars)
                    ? { historyBars: 4 }
                    : {}),
                });
              }}
            >
              <option value="current">This bar</option>
              <option value="history">History</option>
              <option value="pattern">Pattern</option>
              {(["statistics", "trends", "deviations"] as const).map((key) => (
                <option key={key} value={key}>
                  {monitorContextLabels[key]}
                </option>
              ))}
            </select>
            <select
              aria-label={`Channel ${i + 1}`}
              value={input.channel}
              onChange={(e) =>
                edit({ channel: e.target.value as Input["channel"] })
              }
            >
              <option value="all">All</option>
              <option value="left">Left</option>
              <option value="right">Right</option>
            </select>
            <select
              aria-label={`Format ${i + 1}`}
              disabled={summary}
              value={input.format}
              onChange={(e) =>
                edit({ format: e.target.value as Input["format"] })
              }
            >
              <option value="values">Values</option>
              <option value="mean">Mean</option>
              <option value="change" disabled={source === "current"}>
                Change
              </option>
            </select>
            <button
              type="button"
              aria-label={`Remove measurement ${i + 1}`}
              onClick={() =>
                update({ inputs: inputs.filter((_, j) => i !== j) })
              }
            >
              ×
            </button>
          </div>
        );
      })}
      <button
        type="button"
        disabled={inputs.length >= 8}
        onClick={() =>
          update({
            inputs: [
              ...inputs,
              {
                source: "history",
                feature: "level-grid/v1",
                format: "change",
                channel: "all",
              },
            ],
          })
        }
      >
        Add measurement
      </button>
      <label>
        History (bars){" "}
        {windowed ? (
          <select
            aria-label="History (bars)"
            value={policy.historyBars}
            onChange={(e) => update({ historyBars: Number(e.target.value) })}
          >
            {summaryWindows.map((bars) => (
              <option key={bars}>{bars}</option>
            ))}
          </select>
        ) : (
          <input
            type="number"
            min={1}
            max={8}
            value={policy.historyBars}
            onChange={(e) => update({ historyBars: Number(e.target.value) })}
          />
        )}
      </label>
      <label className="wiring-check">
        <input
          type="checkbox"
          checked={!!policy.includePattern}
          onChange={(e) => update({ includePattern: e.target.checked })}
        />
        Include pattern state
      </label>
    </fieldset>
  );
}

function DecisionTrigger({
  policy,
  update,
}: {
  policy: Policy;
  update: (change: Partial<Policy>) => void;
}) {
  return (
    <fieldset className="wiring-fieldset">
      <legend className="wiring-sub">When to listen</legend>
      <select
        aria-label="Decision trigger"
        value={policy.trigger}
        onChange={(e) =>
          update({ trigger: e.target.value as Policy["trigger"] })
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

function Results({
  agent,
  canAuthorize,
  run,
}: {
  agent: DecisionView;
  canAuthorize: boolean;
  run: (operation: DecisionOperation) => void;
}) {
  const revision = { agentId: agent.agentId, expectedVersion: agent.version };
  const latest = agent.decisions.at(-1);
  return (
    <>
      <div role="status">
        <strong>{decisionStatus(agent)}</strong> · Revision {agent.version}
        <div>Permission: {agent.granted ? "Authorized" : "Shadow"}</div>
        <div className="tabular">Skipped bars: {agent.skippedBars}</div>
        {agent.reason && <p className="wiring-help">{agent.reason}</p>}
        {latest && (
          <div>
            Last input: bar {latest.bar} · {latest.choice ?? "No choice"} ·{" "}
            {latest.outcome}
          </div>
        )}
        <div>
          Playing: {agent.playing ?? "—"} · Queued: {agent.queued ?? "—"}
        </div>
      </div>
      <div>
        {agent.configuration.name} → {agent.configuration.track.expectedName}
        {agent.configuration.clips.map((clip) => (
          <div key={clip.expectedClipReference}>
            Scene {clip.sceneIndex + 1} · {clip.expectedClipName}
          </div>
        ))}
      </div>
      <div className="wiring-chips">
        <button
          type="button"
          disabled={!agent.granted && !canAuthorize}
          onClick={() =>
            run({
              action: agent.granted
                ? "revoke-decision-agent-actions"
                : "grant-decision-agent-actions",
              ...revision,
            })
          }
        >
          {agent.granted ? "Revoke permission" : "Authorize launches…"}
        </button>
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
                  Bar {row.bar} · {row.choice ?? "No choice"} · {row.outcome}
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

export function DecisionPanel({
  state,
  owner,
  agentId,
  created,
  connect,
  onSelect,
  onClose,
  onError,
}: {
  state: DesktopState;
  owner: string;
  agentId: string | undefined;
  created: DecisionView | undefined;
  connect: Connection | undefined;
  onSelect: (owner: string, agent?: DecisionView) => void;
  onClose: () => void;
  onError: (error: unknown, fallback: string) => void;
}) {
  const agents = activeSession(state)?.activeAgents ?? [];
  const observed =
    state.events.decisions?.find(
      (d) => d.agentInstanceId === owner && d.agent.agentId === agentId,
    )?.agent ?? created;
  const [response, setResponse] = useState<{
    agent: DecisionView;
    observed: DecisionView | undefined;
  }>();
  const agent =
    response && observed === response.observed ? response.agent : observed;
  const version = agent?.version ?? 0;
  const [draft, setDraft] = useState<{
    version: number;
    changes: Partial<Configuration>;
  }>();
  const [busy, setBusy] = useState(false);
  const config = {
    ...(agent?.configuration ?? newConfiguration()),
    ...draft?.changes,
  };
  const { policy, clips } = config;
  const ids = policy.liveEventIds ?? [];
  const monitors = state.events.monitors.listeners;
  const monitor = monitors.find(
    (m) =>
      m.listenerId === config.listenerId &&
      m.deviceReference === config.sourceDeviceReference &&
      m.trackReference === config.sourceTrackReference,
  );
  const tracks =
    state.snapshot?.tracks.filter(
      (t) => t.kind === "midi" && t.index !== undefined,
    ) ?? [];
  const track = tracks.find(
    (t) =>
      t.id === config.track.expectedReference &&
      t.index === config.track.index &&
      t.name === config.track.expectedName,
  );
  const events = state.events.events.filter(
    (e) => e.definition.kind !== "track.pattern_changed",
  );
  const edit = (change: Partial<Configuration>) =>
    setDraft({
      changes: { ...draft?.changes, ...change },
      version: draft?.version ?? version,
    });
  const update = (change: Partial<Policy>) =>
    edit({ policy: { ...policy, ...change } });
  const stale = !!draft && draft.version !== version;
  const invalid =
    draft && !decisionConfigurationSchema.safeParse(config).success;
  const missing = clips.some(
    (c) =>
      !track?.clips.some(
        (t) =>
          t.id === c.expectedClipReference &&
          t.sceneIndex === c.sceneIndex &&
          t.name === c.expectedClipName,
      ),
  );
  const run = (operation: DecisionOperation) => {
    setBusy(true);
    void window.desktop.events
      .decision(owner, operation)
      .then(({ agents: [result] }) => {
        if (operation.action === "delete-decision-agent") return onClose();
        if (!result) return;
        if (operation.action === "create-decision-agent")
          return onSelect(owner, result);
        setResponse({ agent: result, observed });
        if (operation.action === "update-decision-agent") setDraft(undefined);
      })
      .catch((error: unknown) =>
        onError(error, "Decision agent command failed"),
      )
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    if (
      connect?.kind === "monitor" &&
      connect.monitor.listenerId !== monitor?.listenerId
    )
      edit(monitorTarget(connect.monitor));
    if (
      connect?.kind === "event" &&
      connect.event.definition.kind !== "track.pattern_changed" &&
      !ids.includes(connect.event.definition.id)
    )
      update({ liveEventIds: [...ids, connect.event.definition.id] });
  }, [connect]);

  if ((agentId && !agent) || !agents.some((a) => a.id === owner))
    return (
      <p role="status">
        This decision agent or its controller is no longer available.
      </p>
    );

  return (
    <fieldset className="wiring-fieldset decision-panel" disabled={busy}>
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
      {agent && (
        <Results
          agent={agent}
          canAuthorize={!draft && !!monitor?.connected && !!track && !missing}
          run={run}
        />
      )}
      {stale && (
        <div role="alert">
          The decision agent changed. Reload before editing.
          <button type="button" onClick={() => setDraft(undefined)}>
            Reload configuration
          </button>
        </div>
      )}
      <fieldset className="wiring-fieldset" disabled={stale}>
        <label className="wiring-field">
          Name
          <input
            maxLength={64}
            value={config.name}
            onChange={(e) => edit({ name: e.target.value })}
          />
        </label>
        <label className="wiring-field">
          Local model
          <select
            value={config.model}
            onChange={(e) =>
              edit({ model: e.target.value as Configuration["model"] })
            }
          >
            {decisionConfigurationSchema.shape.model
              .removeDefault()
              .options.map((model) => (
                <option key={model}>{model}</option>
              ))}
          </select>
        </label>
        <label className="wiring-field">
          Monitor
          <select
            aria-label="Monitor"
            value={monitor?.listenerId ?? ""}
            onChange={(e) =>
              edit(
                monitorTarget(
                  monitors.find((m) => m.listenerId === e.target.value),
                ),
              )
            }
          >
            <option value="" disabled>
              {config.listenerId
                ? `Missing: ${config.listenerId}`
                : "Select a listener"}
            </option>
            {monitors.map((m) => (
              <option key={m.listenerId} value={m.listenerId}>
                {m.displayName} · {m.listenerId}
              </option>
            ))}
          </select>
        </label>
        {config.listenerId && (!monitor?.connected || !monitor.ready) && (
          <p className="wiring-help">
            Waiting for the selected monitor to reconnect.
          </p>
        )}
        {monitor && (
          <MonitorEvidence
            monitor={monitor}
            sessionId={state.activeSessionId}
          />
        )}
        <label className="wiring-field">
          Target track
          <select
            aria-label="Target track"
            value={track?.id ?? ""}
            onChange={(e) =>
              edit({
                track: trackTarget(tracks.find((t) => t.id === e.target.value)),
                clips: [],
                policy: { ...policy, choices: [], intensity: undefined },
              })
            }
          >
            <option value="" disabled>
              {config.track.expectedName
                ? `Missing: ${config.track.expectedName}`
                : "Select a MIDI track"}
            </option>
            {tracks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.index! + 1} · {t.name}
              </option>
            ))}
          </select>
        </label>
        <select
          aria-label="Add clip"
          disabled={!track || clips.length >= 8}
          value=""
          onChange={(e) => {
            const clip = track?.clips.find((c) => c.id === e.target.value);
            if (!clip) return;
            const role = `clip${clip.sceneIndex + 1}`;
            edit({
              clips: [
                ...clips,
                {
                  role,
                  description: clip.name,
                  sceneIndex: clip.sceneIndex,
                  expectedClipName: clip.name,
                  expectedClipReference: clip.id,
                },
              ],
              policy: { ...policy, choices: [...policy.choices, role] },
            });
          }}
        >
          <option value="" disabled>
            Add a looping Session clip…
          </option>
          {track?.clips.map((c) => (
            <option
              key={c.id}
              value={c.id}
              disabled={
                !c.name.trim() ||
                clips.some((k) => k.expectedClipReference === c.id)
              }
            >
              Scene {c.sceneIndex + 1} · {c.name || "Name this clip in Live"}
            </option>
          ))}
        </select>
      </fieldset>
      {missing && (
        <p role="alert">
          A clip changed or is missing. Remove it and choose the correct clip
          again.
        </p>
      )}
      {clips.map((clip, index) => {
        const change = (patch: Partial<typeof clip>) => {
          const role = patch.role ?? clip.role;
          edit({
            clips: clips.map((c) => (c === clip ? { ...c, ...patch } : c)),
            policy: {
              ...policy,
              choices: policy.choices.map((r) => (r === clip.role ? role : r)),
              ...(policy.intensity && {
                intensity: {
                  ...policy.intensity,
                  bands: policy.intensity.bands.map((b) =>
                    b.role === clip.role ? { ...b, role } : b,
                  ),
                },
              }),
            },
          });
        };
        const selected = policy.choices.includes(clip.role);
        return (
          <fieldset
            key={clip.expectedClipReference}
            className="wiring-fieldset"
            disabled={stale}
          >
            <label className="wiring-check">
              <input
                type="checkbox"
                checked={selected}
                onChange={() =>
                  update(
                    selected
                      ? withoutChoice(policy, clip.role)
                      : { choices: [...policy.choices, clip.role] },
                  )
                }
              />
              Allow scene {clip.sceneIndex + 1} · {clip.expectedClipName}
            </label>
            <div className="wiring-chips">
              <input
                aria-label={`Role ${index + 1}`}
                maxLength={24}
                value={clip.role}
                onChange={(e) => change({ role: e.target.value })}
              />
              <button
                type="button"
                aria-label={`Remove ${clip.expectedClipName}`}
                onClick={() =>
                  edit({
                    clips: clips.filter((c) => c !== clip),
                    policy: withoutChoice(policy, clip.role),
                  })
                }
              >
                ×
              </button>
            </div>
            <input
              aria-label={`Description ${index + 1}`}
              maxLength={128}
              value={clip.description}
              onChange={(e) => change({ description: e.target.value })}
            />
          </fieldset>
        );
      })}
      <fieldset className="wiring-fieldset" disabled={stale}>
        <label className="wiring-field">
          Standing instructions
          <textarea
            maxLength={1200}
            value={policy.instructions}
            onChange={(e) => update({ instructions: e.target.value })}
          />
        </label>
        {policy.intensity && (
          <details className="wiring-advanced">
            <summary>Intensity cues</summary>
            <pre>{JSON.stringify(policy.intensity, null, 2)}</pre>
            <button
              type="button"
              onClick={() => update({ intensity: undefined })}
            >
              Remove cues
            </button>
          </details>
        )}
        <Measurements policy={policy} update={update} />
        <div className="wiring-sub">Live events</div>
        <p className="wiring-help">
          {events.length
            ? "Context for the next decision, not a trigger."
            : "Use Add event… to watch a clip or knob."}
        </p>
        {events.map((event) => {
          const { id, name } = event.definition;
          const selected = ids.includes(id);
          return (
            <label key={id} className="wiring-check">
              <input
                type="checkbox"
                checked={selected}
                disabled={!selected && ids.length >= 8}
                onChange={() =>
                  update({
                    liveEventIds: selected
                      ? ids.filter((i) => i !== id)
                      : [...ids, id],
                  })
                }
              />
              {name} ·{" "}
              {event.definition.enabled ? latestStateLabel(event) : "Disabled"}
            </label>
          );
        })}
        {ids
          .filter((id) => !events.some((e) => e.definition.id === id))
          .map((id) => (
            <button
              type="button"
              key={id}
              onClick={() =>
                update({ liveEventIds: ids.filter((i) => i !== id) })
              }
            >
              Remove missing event {id}
            </button>
          ))}
        <DecisionTrigger policy={policy} update={update} />
        <div className="wiring-sub">When to respond</div>
        <p className="wiring-help">
          Decide on each matching bar. If busy, use the latest pending bar.
        </p>
        <label>
          Minimum stay (bars){" "}
          <input
            type="number"
            min={1}
            max={32}
            value={policy.minDwellBars}
            onChange={(e) => update({ minDwellBars: Number(e.target.value) })}
          />
        </label>
      </fieldset>
      <p className="wiring-help">
        Shadow makes choices without launching clips. Authorization lasts across
        transport stops. Revoking permission or deleting the agent leaves
        playback unchanged.
      </p>
      {invalid && !stale && (
        <p role="status">
          Name the agent, choose a monitor and at least one named clip. Check
          the instructions and clip roles. Roles start with a lowercase letter,
          use lowercase letters, digits, - or _, and cannot be “hold”.
        </p>
      )}
      <div className="wiring-footer">
        {(draft || !agent) && (
          <button
            type="button"
            className="primary"
            disabled={
              stale ||
              !draft ||
              invalid ||
              (missing && (!agent || !!draft.changes.clips))
            }
            onClick={() =>
              run(
                agent
                  ? {
                      action: "update-decision-agent",
                      agentId: agent.agentId,
                      changes: draft!.changes,
                      expectedVersion: version,
                    }
                  : { action: "create-decision-agent", configuration: config },
              )
            }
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
          <button
            type="button"
            onClick={() =>
              run({
                action: "delete-decision-agent",
                agentId: agent.agentId,
                expectedVersion: agent.version,
              })
            }
          >
            Delete decision agent
          </button>
        )}
      </div>
    </fieldset>
  );
}
