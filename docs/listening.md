# Machine listening

The agent can play a Session clip, a Session scene, or an Arrangement range and "hear" it: it gets
back audio measurements such as loudness, brightness, attacks, pitch and
spectral shape, laid out on a musical grid. This page explains why listening
needs a special device, which pieces are involved, how one listen runs from
start to finish, and how the agent reads the results later.

## Why listening needs a Max for Live device

The rest of the app talks to Ableton Live through the **Live Object Model
(LOM)**: Live's programmable view of tracks, clips, devices and transport. Our
**Remote Script** (Python running inside Live, see
[live-connection.md](live-connection.md)) uses the LOM to read and change the
Set. The LOM can tell you a clip's name, notes, gain or warp settings. It can't
give you the audio samples.

To hear audio we put a **Max for Live** device on the track. Max for Live lets
you build Live devices in Max, a visual programming environment for audio and
MIDI. A Max for Live device sits in a track's device chain like any other
effect, sees the real signal (after instruments and effects), and can run
JavaScript and DSP code.

| Device                     | Where                       | What it does                                                                                                     |
| -------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Audio listener             | `max-patches/audio-listener` | Transparent audio effect. Captures samples and computes measurements. Controller: `audio_listener_metric_controller.js`. |
| MIDI capture               | `max-patches/midi-capture`  | Captures MIDI events on a track. Shares the same connection client.                                              |
| Shared producer client     | `max-patches/shared`        | `agent_signal_client.js` and `producer_identity.js`: find the app, authenticate, register, report track identity. |

Both devices are **producers**: they connect to the app's local signal ingress
(`SignalIngressServer` in `packages/signal-routing/src/ingress-server.ts`) over
loopback TCP, register, and stream measurements. The audio listener does its
analysis inside Max: native Gen/FFT code for level, attacks and spectrum, plus
bundled FluCoMa externals (`fluid.pitch~`, `fluid.spectralshape~`) and a mel-band
analyzer (`listener.mel~`) under `max-patches/audio-listener/dependencies/`.
Only processed measurements leave the device. Raw audio is never stored.

Wiring's **Add listener** and `ableton_listening` action `add-listener`
share the same placement path. Pass `track: {kind: "regular", index,
expectedReference, expectedName}` from track inspection. On an audio track,
a MIDI track with an instrument, or a group bus, Wiring appends the bundled
effect at the end. The tool normally reuses one existing top-level listener
and rejects ambiguity; pass `additional: true` to explicitly append another.
Neither placement nor reuse starts a pass.
Use separate listeners for a child and its group: the bus measures the audio
that actually reaches that device, not a combination of the children's feature
tables. If no Arrangement bounds are given, clips on the selected tracks
determine the range for all listeners, including a bus with no clip lane.
Supply explicit bounds if none of the selected tracks has clips.
Overlapping Arrangement clips are linked to their own track's observation
for their part of the range, not to the bus observation.

The result reports `placement` (`added` or `reused`), `deviceReference`,
`deviceIndex`, and `ready`. A placed device may not have registered yet:
use `inspect-listeners` later and match both track and device references;
do not reload it. Ready means the installed device is bound and available
for an attempted measurement, not that a capture has already been validated.

## The pieces

```mermaid
flowchart LR
    Agent["Agent<br/>ableton_listening / ableton_context"] --> Tools["packages/tools<br/>listening-tools.ts"]
    Tools --> Coord["packages/application<br/>listening-coordinator.ts"]
    Coord --> Runtime["packages/runtime<br/>session-listening-runtime.ts<br/>listening-runtime-host.ts"]
    Runtime -->|bridge commands| RS["Remote Script<br/>listening_*.py"]
    Runtime <-->|signal ingress| Max["Audio listener<br/>Max for Live device"]
    RS --> Live["Live Set / transport"]
    Live --> Max
    Runtime --> Store["entity-context.sqlite<br/>packages/project-state"]
    Tools --> Store
```

| Layer            | Files                                                                                                                                                                                                           | Role                                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Agent tools      | `packages/tools/src/listening-tools.ts`, `listening-feature-views.ts`, `listening-summary.ts`                                                                                                                   | `ableton_listening` starts and inspects captures. `ableton_context` reads, compares and searches results. |
| Job coordinator  | `packages/application/src/listening-coordinator.ts`, `listening-host.ts`                                                                                                                                         | Runs one capture as a job through fixed stages, one at a time.                                           |
| Session runtime  | `packages/runtime/src/session-listening-runtime.ts`, `session-listening-driver.ts`, `session-listening-source.ts`                                                                                               | Checks the clip, drives the Remote Script pass, validates the result.                        |
| Arrangement runtime | `packages/runtime/src/listening-runtime-host.ts`                                                                                                                                                             | Same job stages for an Arrangement range. Also wires Session services in.                                |
| Capture plumbing | `packages/runtime/src/metric-listening-capture.ts`, `metric-listening-config.ts`, `metric-stream-publication.ts`                                                                                                | Arms listeners, collects measurement streams, publishes them to storage.                                 |
| Remote Script    | `remote-script/AbletonAgent/session_listening_source.py`, `session_listening_pass.py`, `listening_commands.py`, `listening_playback.py`, `arrangement_listening_source.py`                                    | Reads clip and transport state, launches the clip, monitors it, positions Arrangement playback.          |
| Storage          | `packages/project-state/src/context-repository.ts`, `metric-capture-repository.ts`                                                                                                                              | Stores captures and derived features per App session.                                                    |

### Remote Script commands

| Command                                                  | File                              | Purpose                                                                          |
| -------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------- |
| `listening.inspect_context`                              | `listening_commands.py`           | Find listener devices, attest which track they're on, read transport.            |
| `listening.inspect_session_source`                       | `session_listening_source.py`     | Read a Session clip's settings and before/after transport state.                 |
| `listening.prepare_session_pass` / `launch_` / `inspect_` / `release_` | `session_listening_pass.py` | One monitored Session pass: prepare, fire the clip, poll it, release monitors. |
| `listening.position_playback`, `listening.start_playback` | `listening_playback.py`          | Move the stopped Arrangement to the start beat, then start it.                   |
| `listening.inspect_arrangement_source`                   | `arrangement_listening_source.py` | Read-only Arrangement evidence (clips, MIDI, devices) for a track and range.     |

`listening.stop_playback` is registered but always refuses: the app never
stops or rewinds Live on its own after a capture.

## The core idea: what a listen needs

Forget the code for a moment. To turn "listen to this clip" into numbers per
beat, you need four things:

1. **Which sound.** Identity of the clip and track. This comes from the Remote
   Script, which can name the exact clip, its slot and whether it's playing.
2. **Where beat 0 is.** The sample at which the clip starts. Only the Max device
   knows sample time. It runs its own transport clock in Gen and reports rows of
   (playing, song beat, sample counter).
3. **Samples per beat.** `sampleRate × 60 / tempo`. Tempo comes from the Set,
   sample rate from the listener's registration (44.1 or 48 kHz). See
   `packages/protocol/src/metric-listening-geometry.ts`.
4. **Enough samples.** Capture must run from beat 0 to the requested end.

The hard part is (2): the Remote Script sees the clip start only at message
rate (a few times per second), while the device sees samples but doesn't know
which clip is playing. Session listening joins them by **observing** the start,
not predicting it:

- Listening always begins from a stopped transport, so `clip.fire()` starts the
  transport and the clip together. Live picks the song position it starts from
  (with One Bar quantization it snaps back to the bar start, e.g. stopped at
  130.84 starts at 128), and we don't need to know it in advance.
- The device marks beat 0 at the **first sample where the transport moves**.
  Capture geometry is clip-local: `[0, durationBeats)`.
- The Remote Script reports which clip started and the song beat it started at
  (`sourceEpoch.startTimeBeats`). It accepts the start once the clip's start time
  and playing position agree with the song clock; that beat is recorded, not
  checked against a prediction.

## Session flow, start to finish

For a whole scene, use `play-scene-and-listen` with one scene target, all
requested listening tracks, and a duration in beats. The runtime arms the
listeners before firing the scene once. Scenes with their own tempo or meter
override are not supported: capture uses the Set's clock and does not launch
the scene if that clock would change. A one-bar clip can loop throughout a
four-bar pass without being launched four times. The pass records the scene and
its launched clips; each listener publishes a separate track observation.
Looking up a child clip can find that child's observation without returning
the bus mix as if the clip had produced it. Monitoring uses those same
listening points but does not launch the scene or save a capture.

The agent calls `ableton_listening` with `action: "play-session-and-listen"` and
a target clip (track index and reference, scene index, clip reference). The
coordinator moves the job through stages: `validating`, `reserving-context`,
`arming`, `starting-playback`, `capturing`, `persisting`, then `completed`,
`partial`, `failed` or `cancelled`.

```mermaid
sequenceDiagram
    participant A as Agent
    participant App as App + runtime
    participant U as User
    participant RS as Remote Script
    participant M as Max listener
    participant L as Live

    A->>App: ableton_listening play-session-and-listen
    App->>RS: inspect_context / inspect_session_source
    RS-->>App: clip identity, settings, stopped transport beat
    App->>U: approval request (plays audio)
    U-->>App: approve
    App->>App: freeze expectation
    App->>RS: prepare_session_pass
    RS-->>App: prepared (monitors installed)
    App->>M: configure + arm
    M->>M: check transport stopped
    M-->>App: armed
    App->>RS: launch_session_pass
    RS->>L: clip.fire()
    loop every tick, up to 5 s
        RS->>L: read clip + transport state
    end
    RS-->>App: playing (observed clip start)
    L-->>M: audio
    M-->>App: measurement records
    App->>RS: inspect_session_pass (continuity, every ~100 ms)
    App->>App: seal: check covered boundary and source unchanged
    App->>App: publish measurements to storage
    App->>RS: release_session_pass
    RS->>L: stop transport
    App->>M: disarm
    App-->>A: job + summary
```

Step by step:

1. **Resolve the target.** `listening.inspect_context` finds the listener on the
   clip's track. `listening.inspect_session_source` reads the clip settings and
   transport state twice (before/after) so a changing Set is caught.
2. **Approval.** Play actions are mutations (they start playback), so the user
   approves them like any other change. See [safety.md](safety.md).
3. **Freeze.** `freezeSessionSourceExpectation` in
   `session-listening-source.ts` checks the supported case and computes
   `durationBeats`. By default the capture covers one loop, or the start/end
   region of a non-looping clip.
4. **Prepare.** The driver (`createSessionSourceDriver`) sends
   `listening.prepare_session_pass`. The Remote Script records a baseline and
   subscribes to LOM change listeners.
5. **Arm the device.** `prepareMetricListenerStream` configures and arms the
   listener. The controller's `clock()` check throws
   `metric_transport_not_stopped` if the transport is playing.
6. **Launch.** `listening.launch_session_pass` makes the Remote Script call
   `clip.fire()` once. It polls every Live tick; the runtime polls with
   `inspect` every 50 ms. If the clip isn't seen playing within 5 seconds the
   pass fails as `session_launch_unverified`.
7. **Onset.** The Remote Script sets the clip's "epoch" when the clip is playing,
   its slot matches, and its start time agrees with the song clock and playing
   position. The runtime checks it is the requested clip and slot
   (`assertSessionOriginIdentity`), then waits for the device to confirm its
   own onset (the first moving sample).
8. **Capture.** The device streams records for each metric family
   independently. Meanwhile the runtime checks continuity every ~100 ms; any
   retrigger, other launch, wrap or settings change invalidates the pass.
9. **Seal.** When capture finishes, `seal()` waits for evidence that the clip
   reached its boundary, re-reads the source and checks nothing changed.
10. **Publish and clean up.** Measurements are written to storage. Releasing
    the pass **stops the transport** (`cleanupPolicy: "stop-owned"`) so the
    next listen can start from stopped, unless another clip on the track has
    taken over. A dropped connection releases monitors but leaves playback
    alone. Then the device is disarmed.

### What Session listening supports

- Transport stopped, recording off, no clip queued.
- MIDI clips (heard through their instrument) or warped audio clips.
- 4/4, known constant tempo.
- Clip in Trigger mode, legato off, zero start marker and loop start, follow
  actions not enabled.
- Clip quantization Global or One Bar; global quantization None or One Bar.
- At most one loop (or the non-looping region), and at most 600 seconds.

Anything else is refused before anything plays. Rejected passes are never
retried automatically.

## Arrangement flow

`play-arrangement-and-listen` captures the exact range `[startBeat, endBeat)`
on one or more tracks (up to 8), each with its own listener. It reuses the same
job stages and capture plumbing in `listening-runtime-host.ts`:

1. Inspect listeners with `listening.inspect_context`.
2. `listening.position_playback` moves the stopped Arrangement to `startBeat`,
   and the runtime reads the position back.
3. Arm all listeners. Each device checks the transport is stopped at
   `startBeat`.
4. `listening.start_playback` starts the transport; the runtime checks it
   started at `startBeat` and waits for each device's onset.
5. Capture, validate, publish, then disarm. Playback keeps running.

Arrangement timing is simpler: the start position is set directly, so no onset
window is needed.

## Capture listening vs monitoring

The flows above are **capture listening**: the agent plays an exact range, and
the result is stored for later reading. **Monitoring** is different. It is an
open-ended observer that follows whatever plays on up to 8 devices, bar by bar,
and reports when a repeating pattern settles or changes. Nothing is stored in
the context database.

Monitors are **shared and app-wide**: one set of armed devices, whether the
agent armed them with a tool call or the user armed them from the Desktop app
(Wiring tab or the toolbar's **Arm all**). Every agent wired to a monitor in
Wiring receives its episodes as Live events, so it does not need to poll.
Two listeners on the same track have independent observers. Select each by
`listenerDeviceReference` in `sources`. A listener ID identifies a device path;
the Live device reference distinguishes another device moved into that slot.

- `start-monitoring` arms listeners on the chosen tracks (adding to whatever
  is already armed). It does not start playback: the user (or another tool)
  presses play, or fires a Session clip, whenever they like. If Live is
  playing, the status is `waiting` and new tracks are `pending`; they join at
  the next stop. With `maxBars`, the caller's subscription expires after
  that many bars. The Monitor closes when the last subscription ends.
- `get-monitoring` returns the status (`off`, `waiting`, `armed`,
  `monitoring`, `rearming`, `failed`) and new episodes since `afterSequence`.
  Each response's `nextSequence` is the last delivered episode (-1 before
  any); pass it back unchanged as the next `afterSequence`.
- `stop-monitoring` releases the caller's subscriptions to the given
  `listenerIds`, or all of its subscriptions when omitted. Other agents,
  decision wires and manual arms keep their own subscriptions. In contrast,
  **Disarm** in Wiring stops the selected monitor for everyone, and
  **Disarm all** stops every monitor. Agents cannot re-arm those monitors
  during this session until the user arms them again. Wiring and playback
  permissions are unchanged.

Monitoring reuses the existing `arrangement` device mode: each pass arms at the
current stopped playhead and records the same measurements a capture listen
uses from whatever is audible on the track, Session or Arrangement. Each
listener measures level, spectral centroid, attacks and mel bands. Listeners
with analyzer timelines also supply pitch, confidence, flatness, spread and
rolloff. These enrich the features held for each bar; pattern matching still
uses the mel grid. `packages/runtime/src/monitoring-controller.ts`
runs the loop:

1. Plan a pass for every armed device from the stopped playhead (up to 600
   seconds, or 300 bars at 120 BPM in 4/4). A finite request can run up to 256 bars within the time limit:
   Monitoring builds one bar's grid at a time, using the original sample
   clock. When every armed monitor has a `maxBars` budget,
   the pass ends after the largest one, so it finishes on its own instead of
   being cancelled mid-capture. While Live is playing, it waits and retries. Arming or disarming
   a track while a pass is armed but not yet playing re-plans it. An armed
   pass waits for play for up to `MAX_NATIVE_METRIC_LAUNCH_WAIT_MS` (10
   minutes; capture listening keeps its 10-second default via
   `launchWaitMs`). The Max watchdog budgets this wait separately from
   playback and still stops analysis after two seconds without a heartbeat.
   Shortly before the wait expires the controller cancels and re-arms,
   so the device never times out and disconnects while the user is idle.
   Each arm still requires 32 coherent clock readings within one second.
   The Max patch sends measurement commands only to analysis, not the clock
   or watchdog. Its placement watcher reuses one LiveAPI handle and timer
   while resolving the current device and parent track on each refresh.
2. Arm the listeners with a streaming sink
   (`packages/runtime/src/monitoring-stream.ts`). Once every measurement has
   arrived for a bar, it seals the bar and derives that bar's listening
   features once, exactly as a capture listen would. Mel bands decide whether
   bars match; the other features are kept for the summary. The stereo FFT
   keeps the next queued frame visible throughout each processing block so
   the reader can catch up after a missed poll without skipping frames.
   If a snapshot mixes adjacent FFT windows, the reader waits for a coherent
   frame before acknowledging it. If the reader fails, even before Play,
   it reports the missing range on the next stream flush. If one measurement
   silently stalls, the next update after half a bar of waiting marks that
   measurement unavailable and lets the others continue. A missing mel grid
   still interrupts pattern matching rather than inventing a match.
3. Each sealed bar goes to that track's `MonitoringObserver`
   (`packages/protocol/src/monitoring-observer.ts`). This state machine tries
   loop lengths of 1, 2, 4 and 8 bars (up to `maxWindowBars`). It emits
   `pattern-established` once a loop repeats, `fill` for a one-bar miss,
   `pattern-changed` after two missed bars, and then `pattern-established`
   again for the new loop. Each matching bar replaces the stored copy of
   its place in the loop. This lets slow drift in how bars line up with the
   analysis frames go unflagged, while a sudden change still stands out.
   When a pattern settles, the controller summarizes the bars of the current
   loop with the same `summarizeListeningFeatures` a capture listen uses and
   attaches it to the episode as `listen`. When the pattern changes, it
   summarizes the loop that just ended. Both summaries share
   `listeningSummaryContentSchema` in protocol; a capture listen adds where the
   capture is stored, and a monitor adds the loop's beat span and length.
   Wired agents therefore hear what the pattern sounds like without a second
   listen.
4. If playback stops or jumps, the pass ends, the observers emit `uncertain`,
   and monitoring re-arms from the new stopped position. The device reports a
   stop mid-pass as `metric_source_transport_stopped` and still confirms its
   cleanup, so it stays connected and ready for the next pass. When several
   listeners share a pass, each reports the same stop independently. Signature
   waits for those reports before cancelling any listener that hasn't responded.
   A pass that fills
   its planned bars while Live keeps playing emits `uncertain` with reason
   `pass-limit` and re-arms after the next stop.

### What a monitor remembers

Listening does not depend on the agent's role. A stored passage and a streaming
bar use the same segments, feature definitions, channel order and comparison
math. `listeningColumnMeans` reduces each column independently (also available
as `segmentColumnMeans` on full-segment evidence reads). `listeningWindows`
accepts ordered rows from either path. A missing cell makes that column mean
unavailable, not zero. A mean of bar RMS values is not whole-passage RMS.

Finite captures and monitors validate the pass description once per stream
and reuse its frozen geometry and digest. Incoming chunks still have to match
the pass, previous digest, sequence and sample coverage. Subscribers share
the immutable measurements rather than copying the arrays for each reader.

At each bar boundary the listener sends each metric family as soon as its
records or explicit gaps cover the bar. Different families can be in flight
together, but unacknowledged chunks still count toward the eight-chunk limit.
The monitor waits for coverage from every available family.

Every completed bar publishes one frozen report, even before a pattern exists.
The pass, listener and sequence identify it across rewinds. Current evidence,
recent rows, quality and phase comparisons are shared; consumers choose what
to read. The 1/2/4/8-bar statistics include the current bar and count valid
values. Deviations use complete **preceding** windows instead. A mel gap
interrupts recognition and decisions but preserves other measurements for
inspection. Stop and seek clear the rolling state.

Memory stays bounded:

- **Working buffer**: the most recent bars still being judged, at most twice
  the longest loop (16 bars with the default 8-bar window).
- **State memory**: one copy of each bar of the current pattern and of the
  previous pattern (at most 8 bars each).

- **Recent evidence**: eight observations and the phase used for comparison.
  `registry.recent(listenerId)` returns the last eight reports by reference.
  History records IDs and timings rather than the full grids.

For example, a 4-bar loop A played 8 times, then a 4-bar loop B played
8 times:

| Bar | What happens                                                        | Event                                         |
| --- | ------------------------------------------------------------------- | --------------------------------------------- |
| 8   | A has repeated twice, so the loop is known and saved                | `pattern-established`, `listen` = A           |
| 33  | First bar of B misses; it is held as a possible fill                | none                                          |
| 34  | A second bar misses, so A becomes the previous pattern              | `pattern-changed` at bar 33, `listen` = A     |
| 40  | B has repeated twice since the change                               | `pattern-established`, `listen` = B           |

The `pattern-established` Live event at bar 40 carries B as its current state
and the change (with A's summary) as its previous state, so the agent gets
both patterns in one message.

`createMonitoringController` returns a `MonitoringRegistry`: the tool port plus
`snapshot()` and `subscribe()`, which the Desktop app uses to show status and
to route episodes to wired agents. A listening device that drops out of Live
stays listed as disconnected ("reload the device in Live") instead of
silently disappearing. The match threshold
(`MONITORING_MATCH_THRESHOLD`, 0.25) is calibrated against real Live audio.
Steady repeats score below about 0.2 and a real change scores about 1.0.

In the main tab's **Wiring** inspector, each active Monitor shows a letter
for the current pattern version, its length, and the latest detection bar.
Letters count establishments, not unique sounds: returning to an earlier
groove after a change earns a new letter. A fill keeps the current letter.
Expand the tile to cycle through views of the stored loop (numbers under
the graph are positions within the loop). **History** shows earlier
detections without repeating the event in the compact row.

## Review a performance

In Wiring, choose **Record decisions** before playing, then **Stop recording**.
Starting a take saves the Signature session, even for an untitled Set. It
does not save or change the Live Set. Reopening the session leaves recording
off. Each controlling agent can review only its own decisions and the monitor
observations connected to them.
Ask the controlling agent, for example:

> I opened the DFAM filter and added attacks, but the beat stayed sparse.
> Did the model see that change? Try a better projection on this take.

The agent can compare what the monitor measured, the exact text shown to the
model and the choices and probabilities it returned. That does not prove a clip
actually played. **Independent** replay keeps the original playing clip at each
decision. **Sequential** replay carries simulated choices forward, so you can
hear the performance once and still check how a change affects later decisions.
Neither plays Live. Ask explicitly to apply a proposed edit.

## Decision agents

The main tab's **Wiring** inspector shows the latest decision and its input
bar above a read-only clip bank. The highlighted pad is the agent's choice;
Playing and Queued describe playback separately. Expand **Trigger & history**
for timing and scroll through the previous 39 decisions, newest first.
The 40-decision limit does not apply to recorded takes.
Changing the bank through Wiring or a tool
updates the pads immediately. Decisions retain the names chosen at the time,
and an earlier revision's choice does not highlight a replacement pad.

In Wiring, name the agent, choose a local model and give it standing instructions.
You can change these later. Saving does not require a connected device.
Connect a Monitor or a Live Event as a trigger. Under **Decisions → Clip launching**,
select a MIDI track, check the named Session clips the agent may launch and
describe each one's musical role. Ollama needs 2–26 choices. The playing clip
is marked **Playing**; choosing it again leaves playback unchanged.
**Empty clip** is an optional choice to stop just this track on the bar,
not a slot to record into. It requires global One Bar quantization. Describe
when the track should drop out. One clip plus **Empty clip** is enough.
Other sources can supply context without triggering a decision.
Triggers at the same bar boundary share one prediction. Context never delays
it: older measurements show their age and missing ones are unknown.

With clip choices configured, **Edit projection** estimates how many beats
the model needs for the displayed bar at the Set's tempo. It counts this
monitor, instructions and choices, not other sources. The agent panel uses
the last input instead, so you can try different instructions or choices.
Timing covers only the model call, not listening, queueing or clip launch.
The estimate starts from warm M1 Max benchmarks and adapts after three
timed decisions on the current revision. Hardware, load and prompt caching
can change the result. This is guidance, not a launch deadline or input cap.

Controllers with `ableton_decision_agents` get a starting budget in their
system prompt: about 250–300 total input tokens for Tev 4B deciding every
bar at 120 BPM in 4/4. This includes all sources, instructions, choices and
model formatting. Start with one or two bars of the most relevant measurements
and adjust using live inference times, not offline replay speed alone.

Signature includes its own Ollama runtime. In **Agent settings → Local model**,
select an approved model to download its weights once. You can keep editing
while it downloads, cancel, or retry. Once it says **Ready offline**, save
the agent. Live decisions and replay use the same local engine and model store,
independent of any standalone Ollama installation. The separate server in
[testing](testing.md#local-drummer-decision-benchmark-opt-in-macos) is for CLI benchmarks.

Use steady 4/4,
One Bar launch quantization and a separate target track. While stopped,
configure the looping MIDI Session clips.
For example:

> Write a sparse and a driving beat on Drums. Follow the synth Monitor.
> Include Empty clip to stay out at first, then enter when there's space. Use Tev1 4B. I'll press Play.

Wiring and the controlling agent edit the same definition. Changes apply
to fresh evidence without a restart. **Allow clip launches and stops in Live**
starts checked. Clear it and save to audition decisions without changing
playback. The session remembers your choice. For a clip bank that has not
been approved yet, choose **Approve playback for these clips** in Wiring.
Recording decisions never changes playback permission. The musician controls transport.

Live assigns new object IDs when it reopens a Set. On resume, Signature
matches the saved MIDI track by unique name and position, its clips by
scene and name, and its monitors by device path. If a match is missing or
ambiguous, the saved configuration stays intact for review in Wiring.
When IDs change, the descriptions and playback preference carry over,
but choose **Approve playback for these clips** before the agent can act.

Each listening device owns one State Machine. Wires choose current measurements,
recent history, or the matching phase of the established
pattern **before** the current bar updates it. A change compares bar means
against the previous bar or that pattern phase. Missing values appear as `?`.
`bar` uses completed bars even if the player never repeats.
`event` waits for a selected pattern event; `both` includes observer state
and events alongside each bar. These are two views of one capture, not two
listeners. A feature can supply its own values, per-dimension means or the
change between two bar means. Missing evidence is not silence.
For raw histories longer than the monitor's eight bars, the requesting agent
keeps references to additional bars as they arrive. A gap or new pass clears
that extra history. Summary windows remain 1, 2, 4 or 8 bars.

### Hardware synth rehearsal

1. In Live 11, select your interface's correct **Ext. In** channel on an
   audio track (mono for a single cable), set Monitor to **In**, and put the
   Signature listener on that track. Leave recording off. Check the meter
   while playing and keep the input gain steady without clipping.
2. On a separate drum track, prepare four named looping MIDI Session clips:
   sparse, steady, dense and an **empty MIDI loop** (not an empty slot).
   Use Trigger, Legato off, no follow actions and One Bar quantization.
3. In Wiring, create a named decision agent and connect the synth Monitor.
   Open the agent, select the drum track and add those four clips **in that order**. Click **Use Tev
   4B synth preset** under **Synth preset**. Review the descriptions.
   Leave **Empty clip** unchecked: this preset uses a real empty MIDI loop.
   Clear **Allow clip launches and stops in Live** and save in shadow.
   Press Play and try quiet fast notes, a strong held
   note, strong repeated notes and a pause. Inspect the inputs and decisions.
4. If the choices fit, enable playback and save. Listen through bar one,
   allow bar two for processing and expect a switch on bar three when on
   time. Choosing the current loop does not restart it. Silence launches
   the approved empty loop, not a track mute or transport stop; tails can ring out.

`Synth: volume 3% RMS, 2 attacks per bar.` means the average of both
channels' sixteenth-note RMS amplitudes rounded to a percentage of digital
full scale, and two detected attacks over the completed 4/4 bar. This is
not perceived loudness or a percentage of your synth's maximum. A rounded
0% is not proof of silence. Missing level or attack data skips the decision.
Compare soft and strong playing in shadow and edit the 3% and 25% examples
in the instructions to match your gain. The model interprets these examples;
the preset does not apply thresholds.

### Other policies

For explicit intensity bands, set `intensity` on the monitor wire instead of asking the model
to do arithmetic. It preserves the sixteenth-note attack pattern and compares
attacks per bar and mean linear RMS against the agent's ordered `bands`.
The first band meeting either minimum suggests a role. It does not restrict
the model's choices: zero detected attacks do not cancel loudness evidence.
For example, try energetic at 8 attacks or 0.13, steady at 5 or 0.075, then
sparse at 1 or 0.01. Calibrate these to the instrument, or reverse the roles
to complement the player. `waitForPattern`
can delay entry until the observer is tracking. Other policies still use the
agent's chosen features and roles directly.

After approval, press Play. Choosing **Empty clip** on a stopped track
or reselecting the playing clip sends no command. On a Monitor pass, the
runtime watches the target track's playing and triggered slots. Once subscribed,
it reuses a confirmed playback snapshot and advances its beat from elapsed time
and the measured bar boundary. A slot change or command clears that snapshot.
Until the watches are active, or if they fail, it reads Live directly. Event-only
triggers reuse their initial clock read. A queued launch needs confirmation
before it counts as playing. A takeover discards the prediction.

The scheduler uses the playhead
to select a future bar independently of when the model finishes. If the next
boundary is too close, it selects the following one. A new bar replaces an
unfinished prediction. The runtime sends one conditional command without a
second preflight. Live checks the actual beat before acting. The next bar can
start inference during confirmation, but cannot issue a competing command.
The runtime never retargets a late
answer. `capture-failed` means the input pass failed, not that you pressed Stop.
This is not beat-by-beat accompaniment. Ask for
shadow mode to see decisions without sending launches, or ask what the
agent heard and chose to inspect the recent window.

Stopping transport interrupts evidence, not the agent. Monitoring re-arms
while stopped. A native capture that reaches its pass limit must also wait
for Stop before recording fresh measurements. Deleting an agent releases
only its own Monitor subscription. Release all subscriptions before an
extractive listen.

## Measurements

Each capture records several metric families side by side. If one family fails,
the others can still publish, and the job ends as `partial`. Missing data is
shown as unavailable, never as zero.

Each metric is best effort. A failure ends the whole listen only when it makes
every result untrustworthy or leaves Live in an unknown state:

| Fails one metric family (listen continues)                           | Fails the whole listen                                       |
| --------------------------------------------------------------------- | ------------------------------------------------------------ |
| Spectrum reader, framing, epoch or retention faults (own Gen and IO)  | A packet from another capture generation (crossed ownership) |
| Mel frame/terminal/drain count drift, origin mismatch, mel handshake  | Shared clock, transport, source or DSP faults                |
| Malformed or overflowing values in one family                         | Mel reading the wrong source, or a mel DSP generation change |
| A rejected or undelivered progress event (recorded as a gap)          | Cleanup that cannot be confirmed, or the deadline            |
|                                                                       | Failed control or terminal result delivery                   |

Stopping Live mid-capture ends the whole listen as
`metric_source_transport_stopped`. This is a normal end, not a fault: the shared
DSP and the mel device both report the stop (DSP code 3), and cleanup is
confirmed as usual, so the device stays connected. Capture listening reports
it to the agent as a failed listen; monitoring re-arms.

A failed family is stopped, its cleanup is still confirmed, and the stream
records a gap with the reason. If no requested metric remains, the listen stops
early as `metric_no_requested_metric_available`.

From those records the app derives musical **features** on a sixteenth-note
grid (`packages/protocol/src/listening-feature-contracts.ts`):

| Feature type                                                        | Meaning                                   |
| ------------------------------------------------------------------- | ----------------------------------------- |
| `peak-summary/v1`, `level-grid/v1`                                  | Peak and RMS level over time.             |
| `attack-activity-grid/v1`, `attack-strength-grid/v1`                | Where note/hit onsets happen and how hard. |
| `channel-attack-activity-grid/v1`, `channel-attack-strength-grid/v1` | Left and right rises, each with its own detector history. |
| `balance-grid/v1`, `mid-side-grid/v1` | Signed energy balance (left -1, right +1) and mid/side mean-square levels. |
| `correlation-grid/v1`, `side-share-grid/v1`, `mono-loss-grid/v1` | Zero-lag channel correlation, side energy fraction and power lost in mono. |
| `stereo-bands-grid/v1` | Left, right, mid and side FFT energy below 250 Hz, from 250 to below 2000 Hz and from 2000 Hz up. |
| `centroid-grid/v1`, `spectral-energy-summary/v1`                    | Brightness and spectral energy.           |
| `mel-grid/v1`, `mel-shape/v1`, `mel-region-summary/v1`, `mel-ratio-summary/v1` | Mel-band spectrum: tonal "fingerprint". |
| `pitch-grid/v1`, `pitch-confidence-summary/v1`                      | Estimated pitch and confidence (FluCoMa). |
| `flatness-summary/v1`, `spread-summary/v1`, `rolloff-summary/v1`    | Spectral shape: noisy vs tonal, frequency spread (not stereo width), rolloff (FluCoMa). |
| `flatness-grid/v1`, `spread-grid/v1`, `rolloff-grid/v1` | The same measurements over time, independently for left and right. |

Spectral grids weight native analyzer frames by their overlap with each
sixteenth note. A channel needs valid support for the entire cell; a gap,
silence or an unmeasured tail leaves its value null. Segment summaries still
average the valid support available per channel. Read `original-measurements`
for native frames rather than treating a cell mean as a transient measurement.

### Reading stereo

Each listener measures only its own position in the signal chain. Compare
observations from different positions rather than predicting downstream effects.
For channel-specific features, set `channel: "left"` or `"right"` on a read
target or on each comparison target. Omit it for both speakers. Shared measures
such as correlation describe the pair. Original measurements and feature shapes
always describe the stored records.

The listener accumulates sample products alongside left and right power. The
FFT does the same with the real cross-power of corresponding bins. This preserves
polarity, which separate magnitude spectra cannot reveal. Summaries pool energy
before calculating ratios. Mid is half the sum and side is half the difference.
Relative to average channel power, the fraction lost in a mono fold-down is
exactly the side share. Equal levels with correlation near +1 indicate mono;
near -1 with nearly complete mono loss indicates inverted polarity. A hard pan
also has substantial side energy, but one silent channel makes correlation
undefined. Missing or undefined measurements are not measured zeros.

The `stereo-switching` relationship reports the first dominant side and time
between switches in quarter-note beats, not the length of a round trip. It uses
the sixteenth-note level grid, ignoring cells below 5% of peak cell RMS and
retaining silent gaps in elapsed time. A single transition does not prove
periodicity. `stereo-modulation` instead reports a full cycle of recurring
balance or side-share changes across at least two cycles. Similar spectra
and falling levels can suggest echoes, not establish which effect produced them.
The independent 100 ms rise detectors report window endpoints, not exact onsets.

Timing is descriptive, not sample-accurate, and the signal at a listener can
include effect tails or other routed audio. Results say which clip was playing,
not that the clip was the only sound.

## Storage and reading results back

Captures are stored per App session in `context/entity-context.sqlite` under
the profile's session-state folder (see [storage.md](storage.md)). They're
linked to the clip, track or Arrangement range they describe, and they survive
restarts. Each stored capture has a freshness state (`fresh`, `stale`,
`unknown`, ...) based on whether the source and settings still match.

The agent reads results without replaying:

- The `ableton_listening` result includes a compact summary and a `readTarget`.
- `ableton_context` with `action: "read"` reads stored values for a capture or
  for a source and beat range, page by page (`nextCursor`). Source lookup normally
  requires positive freshness. Set `includeHistorical: true` to read what was
  recorded without claiming the source is unchanged. `detail: "evidence"`
  or `"original-measurements"` give deeper data when needed.
- `action: "compare"` compares features between ranges; `action: "search"`
  finds similar passages (mel-grid by default).
- `action: "prune"` deletes named captures, with approval.

At the start of a turn the agent also gets a short inventory of stored captures
(`getSessionContextInventory`, served by
`packages/application/src/session-context-host.ts`), so it knows what it has
already heard without loading all the data into the prompt.

### How comparisons and searches line up

`compare` aligns relative beats, not seconds. A sixteenth is 0.25 beats.
The seven audio dimensions use the original detector events or overlapping
frame supports, not just the average of each cell. For example, opposite
10 dB changes in the same cell give a signed change of zero but an absolute
error of 10 dB. `summary` is the passage result; paged `comparisons` describe
stored segment features in their own units. `completeExtent` describes
geometry, not valid evidence. Check each dimension's coverage and reason.
Other features have native distances but no calibrated similarity.

Complete bars with matching meter and phase can repeat an integral number
of times: AB against ABAC compares A/A, B/B, A/A, **B/C**. `worstBeat` is
relative to the longer passage; repeat indices start at one. The first 32
repeat summaries are shown; every repeat contributes. No shorter motif is
inferred. AB against ABA has no whole match. Equal extents can also use
matching unaligned segments. Ordinary comparisons report duration separately;
`alignment: "strict"` requires equal tempo and length.

Search defaults to query-length windows, starting on bars. Use
`startStep: "sixteenth"` for pickups, or `matchMode: "whole"` to compare
entire scope ranges. A matching window says nothing about the rest of a clip.
Single-feature distance sorts low to high. `profile: "timbre"` combines mel,
centroid, flatness, spread and rolloff equally; `"rhythm"` combines attack
events and level. Alternatively use `weights: [{feature: "flatness-grid/v1",
weight: 2}, {feature: "level-grid/v1", weight: 1}]`. Weighted distance is
one minus normalized weighted similarity. A missing positive-weight dimension
excludes a candidate. Check `skippedReasons` and `exhaustive`.

For controlled edits, pass Reference as `left`, the new take as `right` and
the earlier take as `previous`. Positive improvement means the new take is
closer to Reference. An edit similarity measures how different the takes
are, not whether a particular control caused the change.

## Where to look in the code

| Question                              | Look at                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------ |
| What can the agent ask for?           | `packages/tools/src/listening-tools.ts`                                  |
| Job stages and ordering               | `packages/application/src/listening-coordinator.ts`                      |
| Session checks and expectation        | `packages/runtime/src/session-listening-source.ts`                       |
| Session pass driver                   | `packages/runtime/src/session-listening-driver.ts`                       |
| Arrangement flow                      | `packages/runtime/src/listening-runtime-host.ts`                         |
| Clip launch and observed start        | `remote-script/AbletonAgent/session_listening_pass.py`                   |
| Device arm and clock checks           | `max-patches/audio-listener/audio_listener_metric_controller.js`         |
| Feature definitions                   | `packages/protocol/src/listening-feature-contracts.ts`                   |
| Monitoring loop and pattern detection | `packages/runtime/src/monitoring-controller.ts`, `packages/protocol/src/monitoring-observer.ts` |
| Stored captures                       | `packages/project-state/src/context-repository.ts`                       |
| Design decision                       | [ADR 0006](decisions/0006-playback-listening-and-entity-context.md)      |
