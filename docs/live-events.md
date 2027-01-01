# Live Events

A **Live Event** is a watch on one thing in Ableton Live, such as "the Filter
Cutoff knob on the Bass track" or "which clip is playing on the Drums track".
When it changes, the Remote Script sends an event, and the app passes it to
any agents that listen to that event. This lets agents react to what you do in
Live without needing a Max for Live device. Monitor wires are the exception:
they share the audio measured by a [Machine Listening device](listening.md).

## Live Events vs. Outputs

These two features look similar but are separate:

|                  | Live Events                                              | Outputs                                                            |
| ---------------- | -------------------------------------------------------- | ------------------------------------------------------------------ |
| Source           | LOM listeners in the Python Remote Script                | MIDI or audio streams sent by Max for Live producer devices        |
| What arrives     | A semantic change: "value went from 0.4 to 0.7", "clip 3 started" | Observations: MIDI notes, audio measurements                       |
| Desktop view     | **Wiring**                                               | **Outputs**                                                        |
| Code             | `packages/runtime/src/live-event-runtime.ts`             | `packages/signal-routing`, `packages/runtime/src/signal-runtime.ts` |

They share the same ideas, though: one source can feed many agents, and each
agent decides how it wants to be told.

## Event kinds

There are five kinds today:

| Kind                            | Class      | Fires when                                                          |
| ------------------------------- | ---------- | ------------------------------------------------------------------- |
| `parameter.value_changed`       | continuous | A device parameter or rack macro moves.                             |
| `track.playing_clip_changed`    | discrete   | A track switches Session clip, starts Arrangement playback, or stops. |
| `track.triggered_clip_changed`  | discrete   | A track queues a clip launch (or a stop).                           |
| `track.recording_state_changed` | discrete   | A track or its clip starts or stops recording.                      |
| `track.pattern_changed`         | discrete   | A Machine Listening monitor finds, changes or loses a pattern.      |

The first four come from LOM listeners in the Remote Script. Pattern events
come from the app's monitoring loop instead ([Listening](listening.md)).
The loop also publishes a snapshot for each completed bar. This is not a
pattern change: a steady loop can produce many bars without a new event.

**Continuous** sources can fire many times a second, so only the latest value
matters. **Discrete** sources are transitions, so every one is kept in order.

## The data model

Two records describe Live Events. Both are in
`packages/agent-config/src/schemas.ts`.

- **`LiveEventDefinition`**: what to watch. It has an ID, a name, the kind,
  the owning Live Set (`projectId`), and a **target**. The target is stored
  by name plus occurrence (for example "the 2nd track named `Bass`"), because
  LOM object references don't survive a Live restart. Parameter events also
  have an `observationPolicy` (a minimum change size and a throttle).
  Pattern events additionally bind `listenerId` and `deviceReference`.
  A sibling on the same track or a replacement in the same slot cannot
  inherit the wire. Reconnect the wire if Live assigns a new device identity.
- **`AgentEventListener`**: one agent's interest in one event. It has a
  `responseMode` (`automatic` or `next-prompt`), an optional message prefix,
  and optional prepared-context settings. Monitor wires also have a cadence
  (`monitorCadence`), a state projection (`stateProjection`) and an optional
  change filter (`when`). These settings belong to the active agent instance.

One definition can have any number of listeners. Fan-out happens in the app;
Live gets only one LOM listener per event, however many agents listen.

## How an event flows

```mermaid
sequenceDiagram
    participant Live as Live (LOM)
    participant RS as Remote Script<br/>LomSubscriptionManager
    participant Bridge as Bridge
    participant RT as LiveEventRuntime
    participant A as Agent A (Automatic)
    participant B as Agent B (Next prompt)

    RT->>Bridge: events.subscribe(eventId, exact target)
    Bridge->>RS: request
    RS->>Live: add_value_listener(...)
    Live-->>RS: callback (value changed)
    RS->>RS: coalesce, ignore tiny changes
    RS-->>Bridge: event live_event.occurred
    Bridge-->>RT: occurrence (sequence checked)
    RT->>A: queue, then start an automatic turn
    RT->>B: hold until the user's next message
```

### 1. Subscribing (Remote Script)

`remote-script/AbletonAgent/event_subscriptions.py` contains
`LomSubscriptionManager`. It handles these commands:

| Command                      | Purpose                                                            |
| ---------------------------- | ------------------------------------------------------------------ |
| `events.inspect_selection`   | What track/device/parameter is selected in Live (for "watch selected"). |
| `events.subscribe`           | Resolve an exact target and add the LOM listener.                  |
| `events.unsubscribe`         | Remove one listener.                                               |
| `events.list_subscriptions`  | List what is installed.                                            |
| `events.clear_subscriptions` | Remove everything.                                                 |

`events.subscribe` needs the current `liveSetId` and the exact
index, reference, and name of the target (see
[Live Connection](live-connection.md#inside-the-remote-script)). If anything
doesn't match, it fails instead of guessing. The reply includes the starting
state.

When Live calls back, the manager turns the raw LOM values into readable
states. For example, `playing_slot_index = -2` becomes
`{ state: "arrangement" }`. Then it sends a `live_event.occurred` event with
the previous state, current state, and a short summary.

- **Parameter changes** are coalesced over a couple of Live ticks. Changes
  smaller than the minimum normalized change (0.001 by default) are dropped.
- **Discrete changes** are sent only if the state really changed.
- If the target is deleted or replaced (track removed, device swapped), the
  listener is removed and `live_event.invalidated` is sent with a reason.
- There are at most 256 dynamic subscriptions. All of them are cleared when the
  app disconnects or the script shuts down.

This is separate from `listeners.py`, which holds a fixed set of Set-wide
listeners (tempo, transport, tracks, scenes, selection, routing, meters). They
send `live_set.changed` and `live_state.changed`. Those keep the app's view of
the Set current. They aren't user-defined events.

### 2. Transport and reconnect (bridge)

The bridge checks that event `sequence` numbers increase by one. A gap
publishes `ableton.event_gap` and triggers reconciliation. The bridge
remembers which subscriptions the app wants. After a reconnect it installs
them again and reports which ones could not be resolved.

### 3. Fan-out and delivery (runtime)

`DefaultLiveEventRuntime` in `packages/runtime/src/live-event-runtime.ts`
connects the bridge to the agents:

- It re-resolves each enabled definition by name with `session.inspect` and
  device reads, then calls `events.subscribe`. If that fails, it retries a few
  times. If it still fails, the event is marked **unresolved** (for example,
  missing or ambiguous).
- For each occurrence, it finds the listeners for that event. It skips agents
  that aren't active and creates one **delivery** per listener.
- A "triggered clip cleared" transition is recorded but not sent to agents,
  because there is nothing to act on.

## Delivery modes

Each listener picks one mode in the **Wiring** view.

### Next prompt

The event waits until the user next sends that agent a message. It is then
attached as hidden context (`<live-event-context hidden="true">`), marked as
observations, not user requests. The context is built by
`constructNextPromptLiveEventContext` in
`packages/application/src/live-event-delivery.ts`.

- Continuous events keep only the latest value per listener.
- Discrete events keep an ordered list, up to 32 per agent; older ones are
  dropped.
- At most 16 events or about 12,000 characters go into one prompt.

### Automatic

The event starts an agent turn by itself. The runtime queues it per agent,
and the application runs it with `enqueueLiveEventTurn` in
`packages/application/src/index.ts`:

- The prompt is wrapped in `<live-event-trigger>` so the agent knows Live
  triggered it, not the user. The listener's message prefix comes first.
- The turn runs in that agent's own Copilot session. It waits behind any turn
  already running for that agent, and uses that agent's normal tool rules and
  approvals.
- Continuous events wait about 120 ms for the value to settle, then send only
  the latest one. Discrete events are sent in order, up to 128 waiting per
  agent.
- Listeners can attach **prepared context**: a cached, bounded summary of the
  Set (`packages/runtime/src/prepared-context.ts`). The agent can then act
  without inspecting Live first. The cache refreshes in the background when
  the Set changes.

## Project context on connections

System 2 wires can request additional Session material independently of
the ordinary Set summary. Trigger wires supply it to the turn they start.
Context-only wires contribute only when the corresponding report is included
in a turn. Previewing an attachment does not consume a report.

Prepare selections in the background and request a refresh two bars before
a scheduled deadline (immediately for shorter intervals). Dispatch uses
available facts without waiting for Live. Missing or stale data is flagged
so the agent can make targeted reads. An empty slot is not a reservation.
The runtime reads empty scene indices directly from Session slots, never
from gaps in the clip list. While selections are active, it rechecks every
two seconds even with transport stopped, since note edits do not always
send notifications. Each refresh shares up to 64 guarded MIDI reads across
wires. Audio clips contribute metadata only.

The preview and prompt use the same compact MIDI representation: pitch,
start and duration in beats, then velocity. The shared 16,384-character
attachment budget counts duplicate clips once. Specific clips take priority,
then playing clips, then whole-track selections. Omitted note blocks are
identified rather than presenting a partial rhythm as complete.

## Scheduled messages

A schedule is a Wiring input, not a Live object observer. Create a named
message, choose an interval in bars and connect its output to one or more
chat agents. No monitor is needed. Connections share one cadence; each
recipient gets an ordinary user turn with its own context and permissions.

The Remote Script reports playback progress through the bridge. The runtime's
`BarScheduler` calculates deadlines from the start of each active interval.
It does not measure time with a Desktop timer or wait for model responses.
Four passes through a four-bar loop count as 16 bars. A schedule activated
at the start of bar 1 first fires at the start of bar 17. An agent added to
an active schedule joins the next trigger without restarting the count.
Set **First trigger after (bars)** to 12 with a 16-bar interval to request
material after 12, 28 and 44 played bars. Leave it blank to wait one full
interval. The offset changes when work starts, not when it finishes.
Scheduled turns use the recipient's pending chat model selection at dispatch,
including when the message had to wait behind another turn.

The Workspace Wiring inspector aligns upcoming triggers on one bar ruler.
**Queued** lists requests already due, not predictions of when an agent will
finish. A busy agent keeps only the latest pending request per schedule.
Other recipients run independently. Unwiring drops that connection's pending
request. Pausing or deleting a schedule drops all its pending requests.

Stopping, losing the clock or changing Sets discards pending requests and
resets phase. Session restore brings back definitions and wires, not pending
turns. If timing is unavailable, check the Remote Script connection and
version. The initial wait starts over when verified playback resumes.

## The Wiring view

The Desktop **Wiring** tab (`apps/desktop/src/renderer/WiringView.tsx`) is a
node graph. Sources sit on the left and active agents on the right.
For chat agents a wire is one `AgentEventListener`.

### Monitor wires

Click a wire to configure three independent choices:

1. **State projection** selects what the agent sees. Start with level and pulse,
   choose a preset or edit individual measurements. The preview uses the same
   formatter as both agent types. Scrub the monitor's last eight completed bars
   or choose **Latest** to follow playback. Before a bar is available, the
   editor shows a built-in synth example. It never feeds that example to an
   agent or mixes it with monitor history. Editing does not start a capture.
2. **When to listen** defaults to selected changes. Choose which pattern
   changes count, or opt into every completed bar. Switching back restores
   the change filter. A bar containing a change does not trigger one wire twice.
3. **When to respond** defaults to **Context only** for chat agents. Only a solid wire starts
   a turn automatically. Automatic turns every bar can use credits quickly;
   they do not grant additional permissions.

| Listen for | Trigger (solid) | Context only (dashed) |
| --- | --- | --- |
| Selected changes | Queue matching changes in order | Keep ordered changes until acknowledged |
| Every bar | Start when idle; replace a pending bar while busy | Keep only the latest bar; never start a turn |

When a trigger starts a chat turn, it also includes the latest selected
context from other wires. This does not acknowledge or drain the changes
waiting for your next message.

For example, a producer can react to fills while a coach waits for a question
with the latest trends. Both use the same monitor. A change carries evidence
from the bar that caused it, not a later bar. The session saves wire settings,
not pending bar context.

The inspector shows the latest completed bar, its age since publication,
and coverage (ready measurements out of the total). Skipped bars count
replaced pending bars for that consumer. **Advanced** shows snapshot IDs
and timing. The inspector reads the selected monitor's in-memory state;
it does not rediscover devices or refresh the whole session on each bar.

### Decision agents

**Record decisions** in Wiring starts a new [feedback take](listening.md#review-a-performance)
for all decision agents in this session. It starts off, does not arm monitors or
grant playback permission, and stops when you leave the session. A recording
failure ends only the take, not the performance.

To create a [Type 1 decision agent](listening.md#decision-agents), enter a name,
choose a local model and write standing instructions. You can edit all three later.
Drag a Monitor or Live Event onto its card. The first wire defaults to
**Trigger**, later ones to **Context only**. Click a wire to change its role,
pause it or disconnect it. Clip choices and launch permission live on the card.
If Live gives the same listener a new device identity, drag the monitor back
onto the card and choose **Reconnect monitor**. This replaces the stale wire
and keeps its trigger, role and projection.

Each Monitor wire reads the shared State Machine through its own projection.
For each measurement, choose channels, grid detail and 1, 2, 4 or 8 bars
including the current bar. Comparisons use bar values: a trend counts consecutive
steps in one direction, a baseline uses complete preceding bars, and a loop
comparison uses the expected bar at the same phase. `?` means unavailable,
not silence. Stored listening still supports detailed, iterative queries.
Each device has
its own memory, even on the same track. Choosing more inputs does not create
more captures. A Live Event can trigger a decision without a Monitor.
The agent uses the latest completed evidence available for that boundary,
labels older bars and reports unavailable context as unknown.
The controlling agent's session stores definitions, wires and playback
approval for the same Set. Reopening never starts transport or recording.

### Graph controls

- **Sources** come in two shapes so they are easy to tell apart. A
  **monitor** card (wave icon, ARMED/OFF toggle, track colour strip) is a
  Machine Listening device; it is a `track.pattern_changed` event underneath.
  A **Live event** tag (bolt or knob icon) is any other event kind.
- **Agents** are cards with their colour as a header. Configured but inactive
  agents are hidden; **Add agent…** starts one.
- Drop on the agent card or its input dot. A dotted wire and **Connecting…**
  indicate that the connection is being saved; no second drop is needed.
- **Wires** are solid for Trigger and dashed for Context only.
  Drag from a source's port to an agent to
  connect. Clicking a wire's badge also lets you edit the appended prompt
  (the listener's `messagePrefix`) and prepared context under **Advanced**.
- **Add listener…** loads the Machine Listening device from the User Library
  onto the end of a track's chain (`packages/runtime/src/listener-device.ts`). **Add event…** watches a clip change or a
  knob. The knob search matches every word against track, device and
  parameter names, groups results by track and device, can show rack macros
  only, and hides unnamed macros and on/off switches until asked.
- **Arm all** (also in the top bar) arms every monitor; each monitor card has
  its own toggle. Agents can still arm monitors with tool calls; both paths
  share one set of armed devices ([Listening](listening.md)).
- **History** searches the local event journal. You can follow an
  occurrence's trace through fan-out and delivery to each agent.

Wiring shows connections made by the musician or the controlling agent.
Agent definitions don't carry connections; an agent starts with none when it
is added to a session.

Every step (subscribe, occurrence, fan-out, queue, settle, delivery) is
recorded as an observability event with the occurrence ID as its trace. See
[Observability](observability.md).

## Output routing to multiple agents

Outputs follow the same "one source, many agents" pattern, using
`packages/signal-routing`:

- A **producer** is a MIDI or audio source with a stable `producerId`, usually
  a Max for Live device. Producers connect to the app's signal ingress server
  (`ingress-server.ts`), a loopback TCP server using newline-delimited JSON.
- An **assignment** (`OutputAssignment` in `contracts.ts`) links one producer
  to one agent instance. It has a delivery mode, an enabled flag, and a usage
  instruction.
- `SignalRouter` (`router.ts`) gives every assignment its own bounded inbox.
  One incoming frame is copied into each enabled assignment's inbox. Replays
  and exact duplicates are filtered out first.
- Delivery modes are `next-prompt`, `automatic-analysis` (a turn that may only
  inspect, with no edits), and `automatic-action` (a turn that may edit, with
  normal approvals).
- If a producer disconnects, its assignments stay. Delivery resumes when the
  same `producerId` comes back.

In the **Outputs** view, each Output has one checkbox per active agent. The
same subscriptions also appear in the agent editor. For capture and analysis
details, see [Listening](listening.md).

## Where to look in the code

| What                                     | Where                                                   |
| ---------------------------------------- | ------------------------------------------------------- |
| Definition and listener schemas          | `packages/agent-config/src/schemas.ts`                  |
| Wire schemas for subscriptions/occurrences | `packages/protocol/src/schemas.ts`                    |
| LOM listeners for Live Events            | `remote-script/AbletonAgent/event_subscriptions.py`     |
| Fixed Set-wide listeners                 | `remote-script/AbletonAgent/listeners.py`               |
| Sequence checks and resubscribe          | `packages/bridge/src/index.ts`                          |
| Fan-out, queues, settle, retries         | `packages/runtime/src/live-event-runtime.ts`            |
| Prompt formatting                        | `packages/application/src/live-event-delivery.ts`       |
| Automatic turns                          | `packages/application/src/index.ts` (`enqueueLiveEventTurn`) |
| Prepared context cache                   | `packages/runtime/src/prepared-context.ts`              |
| Output routing                           | `packages/signal-routing/src/router.ts`, `contracts.ts` |
| Wiring UI                                | `apps/desktop/src/renderer/WiringView.tsx`              |
| Outputs UI                               | `apps/desktop/src/renderer/App.tsx`                     |
