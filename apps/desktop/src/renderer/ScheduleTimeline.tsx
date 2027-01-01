import { Fragment, useState } from "react";
import type { ScheduledMessage } from "../contracts.js";
import { activeSession, type DesktopState } from "./state";

type Status = DesktopState["events"]["scheduleStatus"];
type LaneProps = { schedule: ScheduledMessage; status: Status };
const horizon = 32;
const bar = (elapsed: number) => Math.floor(elapsed) + 1;

function projection({ schedule, status }: LaneProps) {
  const lane = status?.lanes.find((item) => item.id === schedule.id);
  const now = status?.elapsedBars;
  const next = lane?.next;
  const markers: number[] = [];
  let label: string;
  if (!schedule.enabled) label = "Paused";
  else if (!schedule.agentInstanceIds.length) label = "Unwired";
  else if (status?.playing === false) label = "Waiting for playback";
  else if (
    !status?.playing ||
    now === undefined ||
    next === undefined ||
    next < now
  )
    label = "Timing unavailable";
  else {
    label = `Next bar ${bar(next)}`;
    for (
      let offset = next - now;
      offset <= horizon;
      offset += schedule.everyBars
    )
      markers.push(offset);
  }
  return { lane, label, markers };
}

function pending(status: Status, schedule: ScheduledMessage) {
  return status?.playing && status.elapsedBars !== undefined && schedule.enabled
    ? status.queued.filter(
        (item) =>
          item.id === schedule.id &&
          schedule.agentInstanceIds.includes(item.agentInstanceId),
      )
    : [];
}

function Lane({
  markers,
  describe,
}: {
  markers: number[];
  describe?: (offset: number) => string;
}) {
  return (
    <span className="schedule-track">
      {markers.map((offset, index) => {
        const detail = describe?.(offset);
        return (
          <Fragment key={index}>
            <span
              className="schedule-marker"
              style={{ left: `${(offset / horizon) * 100}%` }}
              role={detail ? "img" : undefined}
              aria-label={detail}
              tabIndex={detail ? 0 : undefined}
            />
            {detail && (
              <span aria-hidden="true" className="schedule-tip">
                {detail}
              </span>
            )}
          </Fragment>
        );
      })}
    </span>
  );
}

export function SchedulePreview(props: LaneProps) {
  const { label, markers } = projection(props);
  const queued = pending(props.status, props.schedule).length;
  return (
    <>
      <span className="wiring-muted tabular">
        {label} · {queued} queued
      </span>
      <Lane markers={markers} />
    </>
  );
}

function agentName(state: DesktopState, id: string) {
  return (
    activeSession(state)?.activeAgents.find((agent) => agent.id === id)
      ?.label ?? "Removed agent"
  );
}

function recipients(state: DesktopState, schedule: ScheduledMessage) {
  return schedule.agentInstanceIds.map((id) => agentName(state, id)).join(", ");
}

type DetailsProps = { state: DesktopState; schedule: ScheduledMessage };
export function ScheduleDetails({ state, schedule }: DetailsProps) {
  const status = state.events.scheduleStatus;
  const { label, lane } = projection({ schedule, status });
  const history =
    status?.history.filter((item) => item.id === schedule.id) ?? [];
  return (
    <div className="schedule-details">
      <strong>{label}</strong> · Last{" "}
      {lane?.last === undefined ? "—" : `bar ${bar(lane.last)}`} · Count{" "}
      {lane?.count ?? 0}
      <details>
        <summary>Delivery history ({history.length})</summary>
        {history.map(({ agentInstanceId, due, outcome }, index) => (
          <div key={index}>
            Bar {bar(due)} · {agentName(state, agentInstanceId)} · {outcome}
          </div>
        ))}
      </details>
    </div>
  );
}

export function ScheduleTimeline({ state }: { state: DesktopState }) {
  const [selected, setSelected] = useState<string>();
  const schedules = activeSession(state)?.scheduledMessages;
  if (!schedules?.length) return null;
  const status = state.events.scheduleStatus;
  const now = status?.playing ? status.elapsedBars : undefined;
  const inspected = schedules.find((item) => item.id === selected);
  const queue = schedules.flatMap((schedule) =>
    pending(status, schedule).map((item) => ({ ...item, schedule })),
  );
  return (
    <section className="schedule-timeline" aria-label="Scheduled messages">
      <h3>
        Scheduled messages{" "}
        <span className="wiring-muted">
          {now !== undefined
            ? `Performance bar ${bar(now)}`
            : status?.playing === false
              ? "Waiting for playback"
              : "Timing unavailable"}
        </span>
      </h3>
      <div className="schedule-queue">
        <strong>Queued · {queue.length}</strong>
        {queue.map(({ schedule, agentInstanceId, due }) => (
          <div key={`${schedule.id}:${agentInstanceId}`}>
            {schedule.name} → {agentName(state, agentInstanceId)} · due bar{" "}
            {bar(due)} · waiting for agent
          </div>
        ))}
      </div>
      <div className="schedule-row schedule-axis">
        <strong>Upcoming</strong>
        <span className="schedule-scale">
          {["Now", "+8", "+16", "+24", "+32"].map((tick, i) => (
            <span key={tick} style={{ left: `${i * 25}%` }}>
              {tick}
            </span>
          ))}
        </span>
      </div>
      {schedules.map((schedule) => {
        const { markers, label } = projection({ schedule, status });
        const pressed = selected === schedule.id;
        return (
          <div key={schedule.id} className="schedule-row">
            <button
              type="button"
              aria-pressed={pressed}
              onClick={() => setSelected(pressed ? undefined : schedule.id)}
            >
              <strong title={schedule.name}>{schedule.name}</strong> ·{" "}
              {schedule.everyBars}
              <span className="wiring-muted">{label}</span>
            </button>
            <Lane
              markers={markers}
              describe={(offset) =>
                `Performance bar ${bar(now! + offset)} · ${schedule.message} → ${recipients(state, schedule)}`
              }
            />
          </div>
        );
      })}
      {inspected && (
        <div className="schedule-inspected">
          <strong>{inspected.name}</strong> →{" "}
          {recipients(state, inspected) || "Unwired"}
          <p>{inspected.message}</p>
          <ScheduleDetails state={state} schedule={inspected} />
        </div>
      )}
    </section>
  );
}
