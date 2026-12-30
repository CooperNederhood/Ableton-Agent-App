# Tools

Tools are the only way the agent can see or change Ableton Live. Each tool is a
typed function registered with the Copilot SDK. When the agent calls one, the
app checks it, asks for approval if needed, and sends a command over the bridge
to our **Remote Script** (a Python script that Live loads as a control
surface). The Remote Script runs the command against Live's object model (the
**LOM**, Live Object Model) and reads back the result.

This page covers how tools are defined, the metadata each one carries, what a
result looks like, and the main tool families.

For [decision agents](listening.md#decision-agents), discover existing Monitors
with `ableton_listening` and verify the target MIDI Session clips. Then use
`ableton_decision_agents`, which shares its definitions with Wiring:

- `create-decision-agent` requires a name, model and standing instructions, e.g. `configuration: {"name":"Selector","model":"tev1:4b","policy":{"instructions":"Launch on a build; otherwise wait."}}`. Inspect `readiness` for missing setup and `granted` for launch permission.
- `list-decision-agents` and `inspect-decision-agent` return IDs, versions, available Live Events and recent results.
- `inspect-decision-recording` lists the controller's session takes. Select `take` for the decision summary, `detail: "decisions"` for inputs or `detail: "observations"` for measurements. Use `fields` for specific grids. Filter by `agentId`, `listenerId`, `fromBar` and `throughBar` (take-relative); page with `afterId` and `limit`.
- `replay-decisions` takes `take`, `agentId`, `mode` (`independent` or `sequential`) and `candidate` (model, instructions, role descriptions or monitor projections). Use `{}` for a baseline. Only recorded inference opportunities are tested. Each window starts from recorded context. Missing evidence or a request mismatch is a gap, not a prediction.
- `compare-decisions` compares a transient `replayId` with history or `againstReplayId` for the same agent and take. Review does not change Live, routing, permissions, triggers or clip membership. Re-inspect before applying an explicitly requested change.
- `update-decision-agent` changes the next decision without a restart. Send `agentId` and the latest `expectedVersion` for all changes.
- `grant-decision-agent-actions` asks the musician to approve the exact clips and any selected track stop. `revoke-decision-agent-actions` returns to shadow.
- `delete-decision-agent` removes its subscription without stopping playback.

### Decision inputs

Set `wires` to the full list of connections, one per source. Use `kind: "event"`
with `eventId`, or `kind: "monitor"` with listener, device and track references.
An enabled `automatic` wire triggers inference; `next-prompt` contributes
context only. Set `track`, `clips` and `policy` on the agent. Each clip role
maps to one exact slot. Ollama needs 2–26 distinct choices, each with a
musical description. Choosing the playing clip does not retrigger it.
Optionally set `policy.emptyClip` to a description such as "Drop the drums
when the synth pauses." This adds one choice (`empty`) that stops only the
target track with global One Bar quantization. Omit it to allow launches only.

For a [hardware synth rehearsal](listening.md#hardware-synth-rehearsal), use
`tev1:4b` with `synthBar: true`, `trigger: "bar"`, `inputs: []` and no
intensity bands. The bar supplies RMS percent and attack count automatically.
Only selected clip roles are offered. Describe each groove
and bind `silence` to a verified, named empty MIDI loop on the target.
The runtime checks that loop at grant and before launch.

Each monitor wire's `inputs` selects measurements in prompt order. Measurements, Live events,
instructions and clip descriptions share the loaded model's context window.
An oversized request fails rather than silently dropping measurements or choices.
For example, `{"source":"deviations","feature":"level-grid/v1","channel":"left","format":"mean"}`
with `historyBars: 4` compares this bar's left-channel level to the
preceding four bars. `?` means unavailable, not zero.

| `source` | Evidence per selected column |
| --- | --- |
| `current`, `history` (default), `pattern` | Values or means for this bar, recent bars or the expected pattern phase. `change` compares this bar's mean against the preceding bar (`history`) or expected phase (`pattern`). |
| `statistics` | Valid count, mean, minimum, maximum and population variance of bar means, including this bar. |
| `trends` | Signed difference from the preceding bar and consecutive changes in that direction. |
| `deviations` | Signed difference from the mean of the full prior window, excluding this bar. |

Use `format: "mean"` for statistics, trends and deviations. Statistics and
deviations require `historyBars` of 1, 2, 4 or 8; other policies accept any
positive integer. The default is 4. Longer histories fill as bars arrive.

## Grouped tools and operations

There are about twenty agent-facing tools, all named `ableton_*`. Each one is a
**grouped tool**: it takes an `action` field, and each action is a separate
**operation** with its own strict input schema.

```json
{
  "action": "rename",
  "index": 2,
  "expectedReference": "6f1c…",
  "expectedName": "Bass",
  "name": "Sub Bass"
}
```

The result for that call echoes the track reference, `beforeName`,
`afterName` and `verified: true`.

Every operation has a stable **operation ID** like `tracks.rename` or
`midi_notes.add`. Agent definitions can allow whole tools (`ableton_tracks`) or
single operations (`tracks.delete`, `recording.set_*`). See
[agent.md](agent.md).

Two terms used throughout:

- **Session View** is Live's grid of clip slots (tracks × scenes) for launching
  loops. **Arrangement View** is the timeline.
- An **identity-bound** operation includes the expected reference _and_ name of
  its target (for example `expectedReference` and `expectedName`). If the
  target changed since the agent looked, the operation fails instead of editing
  the wrong thing.

## How a tool is defined

Three files in `packages/tools/src` do most of the work:

| File                      | Role                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------ |
| `operation-descriptor.ts` | One **descriptor** per operation: ID, tool name, action, schemas, risk, duration, scope, capability.   |
| `index.ts`                | `createAbletonTools` calls the SDK's `defineTool` once per grouped tool and routes each action.        |
| `grouped-tool-schemas.ts` | The Zod input schemas for the grouped tools that are assembled here.                                   |

Most input/result schemas live in `packages/protocol`, so the TypeScript side
and the Remote Script agree on the same contract.

The descriptor is the single source of truth. Approval, edit-scope checks,
locking, history and observability all look up the descriptor from the call's
arguments (`resolveAbletonOperation`), never by guessing from the tool name.

### Adding an operation, end to end

1. Add the params/result schemas and command to `packages/protocol`.
2. Implement the command in the Remote Script (`remote-script/AbletonAgent/`),
   and report it as a capability in `capabilities.py`.
3. Add the bridge call in `packages/bridge/src/index.ts` (the service
   interface is in `packages/ableton-contracts`).
4. Add a descriptor in `packages/tools/src/operation-descriptor.ts`. Many
   domains use `domainOperationDescriptors`, where you just list the action
   and mark it as read, destructive, broad, long or track-scoped.
5. If it's a new grouped tool, add a `defineTool` call in `createAbletonTools`.

### Registration

At session start, `CopilotAgentService` calls `scopeAbletonTools`
(`packages/tools/src/index.ts`) to cut the full tool set down for one agent:

- drop tools and operations the agent definition doesn't allow;
- drop operations whose `requiredCapability` the connected Live doesn't report;
- rebuild each tool's schema and description so the model sees only the
  actions that remain.

The schema the model sees is a compacted copy of the Zod schema
(`agentFacingParameters` in `packages/tools/src/argument-validation.ts`). It
drops keywords that only the validator needs, such as UUID regex patterns and
safe-integer bounds. Fields defined identically in every action that uses them
are listed once in the top-level `properties`; each action variant marks them
with an empty `{}` schema. Large repeated nested schemas are defined once per
tool in `$defs` and referenced with local `$ref` pointers. Pass the complete
schema to `agentSchemaActionVariant` to resolve both shared fields and nested
references. Arguments are still validated against the full Zod schema.

Every handler is also wrapped so that it validates arguments, checks the Live
connection, turns errors into a structured failure, and records lifecycle
events (`agent.operation.requested`, `queued`, `started`, `completed`,
`failed`, ...). Mutations go through `runAuthorizedAbletonMutation` for edit
scope and locking (see [safety.md](safety.md)).

## Tool metadata

Each operation's descriptor carries:

| Field                | Values                                     | Used for                                                     |
| -------------------- | ------------------------------------------ | ------------------------------------------------------------ |
| `risk`               | `read`, `reversible`, `destructive`, `broad` | Whether to ask the user. See [safety.md](safety.md).         |
| `mutationTarget`     | `read`, `session`, `track`, `tracks`       | What must be locked and which edit scope is needed.          |
| `editScope`          | `none`, `session`, `affected-tracks`       | Whether a track-scoped agent may run it.                     |
| `duration`           | `instant`, `short`, `long`                 | `long` operations run as background jobs.                    |
| `requiredCapability` | e.g. `tracks.create`                       | Hidden if the Remote Script doesn't report it.               |
| `affectedTrackReferences` | function of the input                 | Which exact tracks to lock and check against edit scope.     |

**Read vs write:** an operation is a read when `risk` is `read`. Reads never
need approval (unless the user picks the "Always ask" policy) and are never
limited by edit scope. Everything else is a write.

## Results

- **Success**: the handler returns a JSON object matching the operation's
  result schema. Mutations read state back in Live and include the observed
  values, usually with `verified: true`. The post-tool hook adds a reminder to
  treat this as the current state.
- **Failure**: the handler returns an SDK failure result instead of throwing.
  It contains a stable `code`, `message`, `retryable` flag and bounded
  `details` (`failureToolResult` in `packages/tools/src/index.ts`). Errors are
  sanitized and bounded; stacks and credentials never reach the model.
- **Big results**: inspection results are paged and filtered. If a result is
  still too large, the SDK writes it to a file and the agent reads parts of it
  with a restricted, read-only `bash`.

## Tool families

| Family                    | Tool(s)                                              | Examples                                                                 |
| ------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------ |
| Connection and inspection | `ableton_session`                                    | connection status, inspect the whole Set                                 |
| Tracks                    | `ableton_tracks`                                     | list, create, rename, duplicate, stop clips, delete                     |
| Mixer and routing         | `ableton_mixer_routing`                              | volume, pan, sends, meters, track routing and native Compressor sidechain |
| Transport and cue points  | `ableton_transport`                                  | play/stop, tempo, loop, seek, metronome, cue points                      |
| Scenes                    | `ableton_scenes`                                     | create, rename, fire, delete                                             |
| Session clips             | `ableton_session_clips`                              | create MIDI clip, replace notes, launch, duplicate, delete               |
| MIDI notes                | `ableton_midi_notes`                                 | query, add, update, remove, quantize individual notes                    |
| Arrangement               | `ableton_arrangement`                                | inspect, create MIDI clip, copy a clip to the timeline, fill a region   |
| Audio clips               | `ableton_audio_clips`, `ableton_warp_markers`        | gain, pitch, warp mode, warp markers                                     |
| Session clip automation   | `ableton_session_automation`                         | list, sample, step, ramp and clear Session clip envelopes               |
| Arrangement automation    | `ableton_arrangement_automation`                     | ramps for mixer volume/pan, sends and device parameters (`write-ramp`)  |
| Devices                   | `ableton_devices`                                    | inspect devices, parameters, racks and Drum Rack pads; set, move, enable, delete |
| Special devices           | `ableton_special_devices`                            | Simpler markers/slices, Looper, Wavetable modulation                    |
| Browser                   | `ableton_browser`, `ableton_browser_adapters`        | search, load an item, preview, Hot-Swap                                  |
| Recording and grooves     | `ableton_recording`, `ableton_grooves`               | record modes, Capture MIDI, record a slot, Groove Pool                   |
| Selection and view        | `ableton_selection_view`                             | read or set the selected track/clip/device, show views                   |
| Live undo history         | `ableton_live_history`                               | inspect, undo, redo                                                      |
| Background jobs           | `ableton_workflow_jobs`                              | get, list, cancel long jobs (slot recording, Looper export)              |
| Listening                 | `ableton_listening`, `ableton_context`               | play and analyze audio, read stored analysis (see [listening.md](listening.md)) |
| Set History               | `set_sql_search`                                     | read-only SQL over saved snapshots and past agent actions                |

Some families are only offered when Live reports the needed capability. Private
or untested Live APIs (for example the Browser adapters) fail closed with
`unsupported_capability`.

Device parameter reads and writes include `displayValue` when Live formats the
value (for example a frequency, gain, or named mode). Use that string for the
musician; `value` and `normalizedValue` are numeric control values, not units.

Device and Browser `load-item` actions use the track identity from
`ableton_tracks list`. Use `kind: "return"` with the index within return tracks;
use `kind: "master"` without an index. Neither uses the selected track. After
loading an effect, use the returned track name for the next operation: Live can
rename a return automatically when its device chain changes. For a Group Track
(`isGroup: true`), use its regular-track identity and a supported item from
`audio_effects`. `load-item` appends to the group's own top-level device chain,
not to its member tracks or a selected rack. Read it back with `ableton_devices inspect`.
Use `ableton_devices move` with that group identity to reorder its top-level
effects, for example to place a listener after the effect it should hear.
To delete an effect on the group itself, use `ableton_devices delete` with the
same `source` shape as a move and the effect's current index and identity.
Deletion requires destructive approval. Deleting a rack includes its contents;
Live's remaining device order is checked before reporting success.

To modulate a parameter, first locate its existing device, including returns
and Master (`ableton_tracks list`). If there is no Signature LFO on that track,
use `ableton_devices add-lfo` with the inspected track identity (no index for
Master). It loads the packaged device from its exact User Library folder, not
Ableton's stock LFO. If Live has not indexed the installed device, it reports
that instead of loading a substitute. Inspect the track's devices, then use
`inspect-parameters` on the destination. For `ableton_devices map-modulation`,
pass the inspected **LFO** track and device identity at the top level and
the **destination** device and parameter identity in `target`. Both devices
must be at the top level of the same track. Choose `sine`, `up`, `down`,
`triangle`, `square`, `random` (sample-and-hold), or `bin` (random high/low)
and a free clock (0–40 Hz) or synced clock (0.0625–16 beats). The free Rate
dial follows the measured Live 11 LFO taper: 25%, 50%, and 75% of travel
give about 0.99, 6.30, and 18.6 Hz. Tool requests and results use Hz, not dial
position. `low` and
`high` are normalized bounds with `0 <= low < high <= 1`.
On the device these bounds are the two percentages beside the destination.
Depth scales the wave within that interval; offset shifts it vertically; phase
shifts it within its cycle. Jitter adds variation and smooth softens transitions.
All five tool settings are percentages: offset is bipolar (-100 to 100), the
others use 0 to 100. Depth defaults to 100; the other four default to zero.
The display shows the shaped signal before mapping-range scaling. Hz/Sync switches
the rate knob between cycles per second and beats per cycle.
Use `inspect-modulation` to read the mapping or `unmap-modulation` to remove it,
passing only the LFO identity. All three return `mapped`, the current target
(or `null`), and the LFO settings.

For native Compressor **Audio From**, `inspect-compressor-sidechain` takes the
exact device location, not the host track's mixer target. Set `chooser: "source"`
with the inspected option token, snapshot, and display name. The result reads
back both choosers and provides a fresh set of channel tokens. Use one of those
with `chooser: "channel"` only when a tap is requested. A failed tap assignment
reports the actual source and channel; it does not undo the source change.
Glue Compressor and third-party plug-ins are not supported.

When Live 11 won't let Signature name an Arrangement cue point, `create-cue-point`
keeps the locator at the requested beat and returns Live's actual name in
`cuePoint.name`. The locator can be renamed manually in Arrangement View.

Besides Ableton tools, the agent also gets application tools (`skill`,
`read_plan`, `write_plan`, `answer_mc_question`, `grade_recreation_challenge`,
and sub-agent-only `create_mc_question` / `list_mc_questions` /
`create_recreation_challenge` / `list_recreation_challenges`) and approved SDK
built-ins such as `ask_user`; see [agent.md](agent.md).

### Automation ramps

Live 11's Python API can only add **flat steps** to a Session clip's envelope;
it cannot draw a line, and it cannot touch an Arrangement automation lane at
all. Both tools work within that limit:

| Tool | Where it writes | Shape |
| --- | --- | --- |
| `ableton_session_automation write-ramp` | a Session clip's envelope (created if missing) | fine staircase (1/16-beat steps, at most 1024) |
| `ableton_arrangement_automation write-ramp`, mixer volume/pan | the track's Arrangement lane | exact straight line |
| `ableton_arrangement_automation write-ramp`, send or device parameter | the track's Arrangement lane | fine staircase |

Arrangement ramps use a **carrier**: Live copies a Session clip's envelopes
into the track's lane when that clip is duplicated into the Arrangement.
`remote-script/AbletonAgent/arrangement_automation.py` builds a temporary
carrier track, puts a clip holding the ramp in its first Session slot, parks
the target's clips under the range on the carrier, stamps the carrier clip over
the range, puts the clips back, and deletes the carrier — all in one Live undo
step.

| Parameter | Carrier | Why |
| --- | --- | --- |
| Volume / pan | a generated `.alc` loaded through the Browser (Session view must be shown) | `.alc` files can hold a true line |
| Send / device | a duplicate of the target track, with the step writer above | Live maps device envelopes by chain position and device class, which only a duplicate guarantees |

Restored clips keep content and placement but get new clip references. Return
and master tracks can't hold clips, so they can't be ramped this way. Both
actions are enabled only on Live builds where they have been validated in real
Live (see `capabilities.py`).

## A note on `packages/workflows`

`packages/workflows` contains planners (drum pattern, chord progression, song
section, mix change set) and a step-by-step executor with before-state capture,
verification and compensation. It is a library with its own tests; it is not
currently registered as agent tools or used by the app. Multi-step work today
is done by the agent calling single operations in sequence.

## Where to look in the code

| Topic                                 | File                                                  |
| ------------------------------------- | ----------------------------------------------------- |
| Operation descriptors (metadata)      | `packages/tools/src/operation-descriptor.ts`          |
| Tool definitions, permission handler  | `packages/tools/src/index.ts`                         |
| Argument validation and hints         | `packages/tools/src/argument-validation.ts`           |
| Edit scope and locks                  | `packages/tools/src/mutation-policy.ts`               |
| Listening and context tools           | `packages/tools/src/listening-tools.ts`               |
| Set History SQL tool                  | `packages/tools/src/set-sql-search.ts`                |
| Wire schemas                          | `packages/protocol/src/`                              |
| Remote Script commands                | `remote-script/AbletonAgent/`                         |
| Tool wrapping and lifecycle events    | `packages/application/src/index.ts` (`#scopedAbletonTools`) |
