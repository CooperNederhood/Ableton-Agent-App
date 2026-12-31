# Testing

We test at three layers. Fast tests cover code logic and run in seconds to
minutes; they are the inner loop. Two real-Live layers then check that the
agent actually works against Ableton Live 11: a capability check driven by the
CLI, and a user-message acceptance check driven through the packaged desktop
app.

| Layer                    | Command                 | What it proves                                                                                                                             |
| ------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Fast tests               | `pnpm test`             | Code logic in TypeScript, Max device scripts and the Python Remote Script. No Live, no model.                                              |
| Capability (agent-smoke) | `pnpm live:agent-smoke` | One prompt through the CLI app against real Live. Checks which tools were called, call budgets, the Live state read back, and cleanup.     |
| User-message acceptance  | `pnpm live:acceptance`  | The packaged desktop app with the Default agent and real user messages against a prepared Live Set. The final check for agent-facing changes. |

## Fast tests

`pnpm test` runs three runners in a row:

| Script               | Runner                                    | Covers                                                        |
| -------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| `pnpm test:ts`       | Vitest (`vitest.config.ts`)               | TypeScript in `packages/`, `apps/` and `scripts/`, including React components. |
| `pnpm test:max-patches` | Node test runner                       | `max-patches/**/*.test.{cjs,mjs}`: Max for Live device scripts. |
| `pnpm test:python`   | Python `unittest`                         | `remote-script/tests/test_*.py`: the Remote Script, with fake LOM objects. |

Tests live next to the code (`foo.ts` and `foo.test.ts`). Many TypeScript tests
use fakes or a simulator in place of Live, so they can check failures,
timeouts, cancellation and cleanup that are hard to trigger in real Live.

Electron tests use Playwright and run separately:

- `pnpm test:electron` builds and runs `tests/electron/` against the app in
  source mode (UI, IPC, approvals, progress, errors).
- `pnpm test:electron:packaged` checks the packaged app starts and ships its
  resources.

`pnpm check` is the full local gate: build, format, lint, docs link check,
typecheck, contract checks, then `pnpm test`. It doesn't run Playwright or
anything that needs Live.

| Command             | What it runs                                           |
| ------------------- | ------------------------------------------------------ |
| `pnpm check:lint`   | Format, lint, docs, device and contract checks         |
| `pnpm check:types`  | `pnpm typecheck`                                       |
| `pnpm check:static` | `check:lint` then `check:types` (everything but tests) |

CI (`.github/workflows/ci.yml`) runs `check:lint`, `check:types` and the tests
(split into two shards) as parallel jobs.

Keep unit tests fast. A test that checks behaviour at scale should use the
smallest input that still shows it (for example, a capture long enough to span
two pages, not ten minutes).

## Capability tests (agent-smoke)

`scripts/agent-smoke.mjs` launches its own Ableton Live process, installs the
Remote Script, and runs the CLI (`apps/cli`) once per scenario with a single
prompt. Scenarios are JSON files in `integration/live-scenarios/`, grouped in
`suite.json`.

A scenario says:

- `prompt`: what the CLI agent is asked to do.
- `allowedTools`, `allowedActions`, `allowedRisks`: the only calls it may make.
- `maxToolCalls`, `maxMutations`, `timeoutMs`: budgets.
- `ordering`: calls that must happen in a given order.
- `assertions`: Live state read back after the run, for example "track X has
  device Y" or "clip Z has these MIDI notes".
- `artifactPrefix`: a name prefix for everything the run creates, so cleanup
  removes only its own artifacts.

```bash
pnpm build
pnpm live:agent-smoke --scenario four-on-floor
pnpm live:agent-smoke --group session-clips
```

Use this layer to check that a tool, bridge command, Remote Script path or Max
device path works in real Live, or to debug below the desktop app. Most
scenarios start from a fresh default Set; `native-*` listening scenarios need a
prepared fixture passed on the command line (the runner tells you which flag).
The JSON receipt and traces go to `.test-artifacts/agent-smoke/`.

To measure recreation grader repeatability on macOS, install Signature's Live
integrations, quit Signature and Live, then run `pnpm build` followed by
`pnpm live:calibrate-grader --instrument operator`. The runner uses a fresh,
unsaved Live 11 Set with an empty Session and a private profile. It plays the
same eight-beat phrase at 120 BPM five times on stock Operator and on each of
ten `.adv` presets selected in browser order across instrument folders.
It calls the production grader directly, without an AI session or quiz writes.
`.test-artifacts/calibration/<run-id>/report.json` lists the preset paths,
all take pairs, and the minimum, median and maximum similarity per dimension.
Compare same-preset repeatability with different-preset separation. The ten
pairs per sound share five takes, so they are not independent trials.

Add `--sweep` to measure one control at a time instead. Each sound gets a
reference, an unchanged repeat, edits relative to the original settings, and
a final restored take. The runner moves Osc-B Level, Filter Freq and Be Sustain
by 1%, 5%, 10% and 25% of their normalized range, and Volume by 5% as a gain
control. Check Live's display values: equal steps need not mean equal dB or Hz.
`sweep.json` is updated after each capture. Compare each edit with the unchanged
and restored scores for that sound. Signed error is edit minus reference;
absolute error catches deviations that cancel in the mean. Both use only
paired valid frames. Joint silence is not evidence of matching timbre.
These measurements test sensitivity, not what listeners find acceptable.
To repeat selected sounds, add `--preset 'Celesta Sustained.adv'` once per
name from the sweep's printed list. A partial pass is discarded and retried
once. If the run stops, use only sounds with a final `restored` entry.

For offline comparison, run `pnpm live:calibrate-grader --evidence` instead
of `--sweep`. Use the same `--preset` filter to narrow a run. This mode
records an unchanged pair, 1% and 25% edits of one enabled control and a
restoration. It targets Be Sustain on `Bells Brushed Hits.adv` (the
sustain-from-off case), Volume on stock Operator and Osc-B Level elsewhere.
Stock Operator also gets repeated rather than varied bars, 90 and 150 BPM,
an octave shift, a quiet decay, muted notes, and separate unchanged pairs
with built-in Reverb and Auto Filter when available.

Each completed take is saved atomically as `<run-id>/NNN.json.gz`. Gunzip
and parse it as JSON: `name` identifies the source, `effect`, `label`,
`notes` and edit readbacks describe the condition, and `data` is the raw
metric snapshot, including `tempoBpm`, `durationBeats`, `sampleRate`,
`startSample` and native frame support intervals. No audio or credentials
belong in snapshots. The runner uses local bridge authentication, a disposable
listener secret and no model. Keep all takes and effect variants of one
source together when dividing calibration and held-out data. A normalized
control change is not proof of an audible difference.

After building, `node scripts/replay-grader.mjs .test-artifacts/calibration/<run-id>`
replays the saved evidence offline. The development sources are Bells Brushed
Hits and Celesta Sustained; other sources and their effect variants are held
out. Read the per-source rows, not just the pooled scores. The pilot uses
`1 / (1 + (distance / scale)^2)` with scales of 14 dB RMS level, 0.005
log-mel cosine distance, 0.33 octaves centroid, 3.2 dB flatness, 0.30 octaves
spread, 0.12 octaves rolloff and 0.12 event error. These are roughly three
times the largest unchanged/restored errors on those two development sounds.
Detector endpoints may match across one 100 ms analysis window. A continuous
dimension needs 98% measured time (allowing incomplete FFT edges) and shared
valid values. Valid coverage can be lower during quiet tails.

The pilot audio thresholds (0.61, 0.71, 0.81, 0.90) divide the gap between
the highest large-edit score (0.5173) and lowest unchanged/restored score
(0.9066). They are engineering hypotheses, not listening-panel judgments.
Check false failures on other sounds and false matches on distinct sources
before release. Never fit to validation quizzes.

### Local drummer decision benchmark (opt-in, macOS)

For session recording and replay, run `pnpm exec vitest run packages/runtime/src/decision-agents.test.ts`.
The deterministic provider checks the stored request, alternate projections,
and how simulated clip changes affect later bars. Use the Wiring control in an
isolated Desktop session to try [musical feedback](listening.md#review-a-performance)
with a local model. Unlike the benchmark below, recorded takes have no fixed
correct answer.

This script feeds synthetic observations to local decision providers, **not**
audio. A test situation appears under three playing instructions. Use `dev`
to select a format, then `held` to evaluate untouched situations. Compare
against `hold` (never change) and `rules` (policy-aware). The rubric allows
multiple answers. Paired success requires a valid response under both
instructions when the acceptable sets don't overlap. Stability changes both
option order and measurement noise; it doesn't isolate the cause of a change.
Rules and labels reflect the same policy assumptions. This measures policy
following, not independent musical judgment. All six actions stay available
to expose forbidden fills; check required abstentions separately.

For Ollama, start a dedicated local server in another terminal:

```sh
OLLAMA_HOST=127.0.0.1:11439 OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_NO_CLOUD=1 ollama serve
```

```sh
for m in laya tev1:0.8b tev1:4b nimble d1-omni:600m d1:2b; do OLLAMA_HOST=127.0.0.1:11439 ollama pull "$m"; done
node scripts/decision-bench.mjs --model tev1:0.8b --mode dev --format compact
node scripts/decision-bench.mjs --model tev1:0.8b --mode roles
```

For Core ML, prepare the isolated worker and download the pinned snapshots once:

```sh
envdir=.test-artifacts/decision-bench/setup/env
uv venv --python 3.12 "$envdir"
uv pip install --python "$envdir/bin/python" 'https://github.com/mizorewww/laya-coreml/archive/4422090ec5ee0b31c88cde1640ee73414815f6c2.tar.gz'
"$envdir/bin/hf" download aac6fef/laya-coreml --revision fff78b2d9750c6b748fe8c90fcbf8bed0a1522a9
"$envdir/bin/hf" download aac6fef/laya-multilingual-coreml-ane --revision 39d6a9b3d0f67f06da74fbade6121ea134cbdb21
node scripts/decision-bench.mjs --model core --mode held --format compact
node scripts/decision-bench.mjs --model ane --mode held --format tiny
```

`roles` replaces the general drummer prompt with binary decisions for hats
per beat, kick per bar and groove on an observer event. It fixes the input
and reverses the policy or demonstration labels. Compare both-correct pairs
out of 18 (six per role), not just accuracy out of 36: always picking the
same action gets half right but no pairs. `brief` uses musical language,
`conditional` names the comparisons, and `examples` omits the rule. Two
examples may not uniquely specify a compound condition. `shared` puts the
changing tick after the examples, `changing` before them. Check actual token
and cache counts; neither layout guarantees a cache hit. A cell with input
errors is not a speed win. These are serial decisions, not simultaneous agents.

`rich` uses numeric inputs, `compact` describes trends, and `tiny` reduces
both inputs and choices' descriptions for the multilingual 96-token graph.
`ane` requests CPU + Neural Engine; it does not prove device placement.
`sweep` probes input lengths and question counts using synthetic padding.
`pace` runs 1,000 beat slots at 120 BPM. Run only one provider at a time.
`live` repeats that paced workload while two tracks play and are monitored
in a fresh runner-owned copy of `monitoring-patterns` per 100 slots. It requires built packages,
the installed Signature app and an available Live 11 host. Use `idle` for
one pass without inference:

```sh
TSX_TSCONFIG_PATH=tsconfig.test-runtime.json node --import tsx scripts/decision-bench.mjs --model idle --mode live
```

Read `.test-artifacts/decision-bench/<run>/summary.json` beside the manifest
and JSONL receipts. Miss counts are ordered by 50, 150 and 500 ms. Failed
or skipped slots count as missed deadlines (null percentile if unbounded).
Paced latency includes scheduler lateness, not audio extraction or clip launch.
Beat numbers vary to prevent replaying identical prompts. For providers
reporting cache usage, `notFullyCached` can still include shared prefixes.
Process CPU and RSS are samples, not total accelerator usage. Live bar progress
confirms monitoring load, not glitch-free audio or subjective musical quality.

### Session drummer in isolated Live

Build the local macOS arm64 package and install the matching Remote Script.
The runner stages the listener from the package under `release/`. Run the dedicated
Ollama server above with `tev1:4b` installed. Quit Live first.

```sh
TSX_TSCONFIG_PATH=tsconfig.test-runtime.json node --import tsx scripts/jam-live.mjs
TSX_TSCONFIG_PATH=tsconfig.test-runtime.json node --import tsx scripts/jam-live.mjs --launch
TSX_TSCONFIG_PATH=tsconfig.test-runtime.json node --import tsx scripts/jam-live.mjs --launch --long
TSX_TSCONFIG_PATH=tsconfig.test-runtime.json node --import tsx scripts/jam-live.mjs --launch --soak
```

The first run is shadow-only. `--launch` grants the isolated controller
permission for the two fixture clips only. Launch runs stop a previous Session clip,
rearm and check actual Session launches against the playhead. They then
check fresh decisions across Stop, rewind and Play without reapproval,
revoke permission and deny a replacement clip. `--soak` checks both Monitors
and fresh decisions beyond bar 120 at 150 BPM. It does not cross the native pass limit.
The runner, not the decision agent, limits the duration. `--long`
runs for 64 bars at 100 BPM and checks the switch to a busier groove when
Operator adds offbeats at bar 25, without a policy revision. Short runs
change the brief during playback. All use a runner-owned copy of
`monitoring-patterns` and read back two new MIDI patterns on a disposable
MIDI track. The track has no instrument: this checks MIDI and
timing, not the sound of a kit. See `.test-artifacts/jam/` for decisions and
playing/queued samples. These runtime checks do not exercise SDK approval.

#### Offline System One decisions

Capture the reviewed `system-one-failures.als` once. Quit Live and Signature
first and use a matching packaged build and installed integrations. The runner
plays a copy, not the original. It records six families of synth measurements
and the enabled MIDI notes in the three drum loops, not drum audio. It publishes
`capture.jsonl` only after all 33 bars replay like the live observations. Use
a new `--out` directory for another capture; existing data is not overwritten.

```sh
pnpm decision:capture --set /absolute/path/to/system-one-failures.als --out .test-artifacts/system-one
```

From here only the local Ollama server above is needed. Run a baseline, then
pass its printed report path to compare a single change:

```sh
pnpm decision:eval --data .test-artifacts/system-one --model tev1:4b
pnpm decision:eval --choices midi --against .test-artifacts/decision-evals/run-EXAMPLE/report.json
```

Add a pure function to the corresponding lookup in
`scripts/lib/decision-prompts.mjs` and select it by name. Defaults come first:

| Option | Variants | Input |
| --- | --- | --- |
| `--state` | `means`, `relative`, `musical`, `percent` | Synth grids and means through the current bar only |
| `--choices` | `short`, `midi`, `musical`, `roles`, `cadence` | Embers, Pocket and Overdrive loops; silence always means no drums |
| `--instructions` | `brief`, `detailed`, `match`, `guided`, `concise`, `meter`, `reference` | Musical objective, independent of the performance |

Use one shared control to separate the effect of labels from the effect of
teaching Tev the units. Pass the control report to both comparisons:

```sh
pnpm decision:eval --choices musical --instructions match
pnpm decision:eval --state musical --choices musical --instructions match --against "$CONTROL"
pnpm decision:eval --state means --choices musical --instructions guided --against "$CONTROL"
pnpm decision:eval --state means --choices musical --instructions concise --against "$CONTROL"
```

The musical reference labels RMS below 0.001 as negligible and 0.1 or above
as high. More than two attacks per bar counts as high activity. These are
experimental assumptions, not production rules. The guided track passes
unchanged numeric means and explains their units without those thresholds.
`concise` explains only the direction of each measurement, without arithmetic.

To leave the musical judgment to Tev while changing the numeric units:

```sh
pnpm decision:eval --model tev1:4b --state percent --choices roles --instructions meter
pnpm decision:eval --model tev1:4b --state percent --choices cadence --instructions reference --all-orders
```

`percent` rounds mean linear RMS to a whole percentage of full scale and
converts mean attacks per sixteenth to a count over the 16 steps in a 4/4 bar.
A displayed 0% can include a quiet tail. `roles` describes when each groove
fits, and `meter` explains how to interpret the numbers. Neither the state nor
the scorer chooses a groove for the model.

To check for a preference for the first or last option, run each prompt in
all 24 orders. Only the order of the criteria changes; each description stays
with its clip. `cadence` describes the pulse in beats and `reference` gives
examples of soft and strong RMS levels, not cutoffs applied by the app.

```sh
pnpm decision:eval --state percent --choices roles --instructions meter --all-orders
pnpm decision:eval --state percent --choices cadence --instructions reference --all-orders
```

Compare the worst score, number of perfect orders, and bars whose answers
changed across orders. The 792 decisions reuse the same 33 bars, not new
performances. Failures count as misses, not alternative choices. `--against`
is for single-order reports only.

Each request asks which part should play, without playback history or a hold
option. The scorer expects Embers, Pocket, Embers and Overdrive for eight bars
each, then silence on bar 33 even if the synth tail is audible. These are four
repeated situations and an ending, not 33 independent compositions.
`report.json` records exact requests, responses, probabilities, token usage
and elapsed request time (including cache hits). Failed answers count as misses,
not silence. Check the entry, three switches and stop separately from the 28
stable bars. `comparison.json` shows changed answers and the shift in probability
of the expected choice for each bar on the same dataset and model.

#### Local Arrangement timing

Quit Live and Signature first. Use the same installed integrations and local
Ollama server as above. Supply the original, unmodified `system-one-failures.als`
attachment (verified by SHA-256); do not add it or its samples to the repository.

```sh
TSX_TSCONFIG_PATH=tsconfig.test-runtime.json node --import tsx scripts/jam-live.mjs --launch --arrangement /absolute/path/to/system-one-failures.als
```

The runner checks the 60 installed Core Library samples and stages separate
copies under `.test-artifacts/jam/<run>/` with the packaged listener on synth.
`--launch` permits the test agent to launch only Embers, Pocket and Overdrive
on the 909 track. The controlled provider selects Embers, Pocket, Embers,
Pocket from completed bars in each eight-bar section. The second pass uses
`tev1:4b` with only current mean linear RMS and attack activity: follow the
synth's intensity, from quiet sustained through moderate to loud rapid;
select the current clip for silence or when the groove fits. No schedule or intensity cue is
supplied to the model. Both use the normal scheduler and launch checks.

Read `controlled/receipt.json` and `model/receipt.json`. Entry is separate;
the denominator is always three changes (beats 32, 64, 96). Wall time uses
interpolated monotonic playhead reads at each change and Live-confirmed clip
start, not the confirmation poll, nominal tempo or audible onset. Entry uses
the Play request interval for beat zero. Bounds span the outer request times;
gaps over 500 ms or bounds straddling 2,000 ms are uncertain. Missing or
discontinuous timing is unavailable. `stages` separates the observation bar,
delivery, backlog, inspection, inference, dispatch and quantization. The
first completed bar already consumes the one-bar goal. A remaining budget
under 1,200 ms before the quarter-beat safety margin reserves another bar.
Latency and model choices are observations, not pass criteria.

### Monitoring endurance

With Live and Signature closed and the current integrations installed, run
`TSX_TSCONFIG_PATH=tsconfig.test-runtime.json node --import tsx scripts/monitoring-live.mjs`.
Each run arms Operator in a fresh fixture copy, waits 31 seconds before Play,
then loops a changing four-bar phrase for 256 bars at 120 or 150 BPM. Check
`.test-artifacts/monitoring/` for bar order, feature availability and the
verified capture outcome. A missing pitch estimate is not a missing frame.

### Orchestra group capability check

The opt-in `orchestra-group-glue-compressor` capability check needs a private
Live 11 `.als` with the empty `Ambient-orchestra` group and its other tracks.
On an available Live host, run:

```bash
pnpm live:agent-smoke --scenario orchestra-group-glue-compressor --group-effect-fixture "$PRIVATE_ORCHESTRA_SET"
```

Set `PRIVATE_ORCHESTRA_SET` to the local Set file. The runner opens only a
disposable copy, not the input. This device-chain check doesn't copy samples
or require audio playback. It loads the stock effect twice and checks the
group and every other top-level device chain after each load.

## User-message acceptance

This is the closest thing to a real user. `scripts/acceptance.mjs` launches its
own Live and packaged desktop app with an isolated profile, opens a copy of a
fixture Set, sends each user message once through the app's automation
endpoint, and checks the outcome. The driver is `tests/electron/acceptance-driver.ts`.

```bash
pnpm desktop:dist                               # build the app under test
pnpm test:acceptance:list                       # list scenarios
pnpm test:acceptance:validate --scenario <id>   # check scenario + fixture files
pnpm live:acceptance --scenario <id>            # run one
pnpm live:acceptance:suite                      # run the qualification suite
```

**Group effect (private fixture):** After `pnpm desktop:dist`, quit Live and
Signature, then run `ORCHESTRA_GROUP_SET="/path/to/orchestra-groups.als" pnpm live:acceptance:orchestra-group`.
This opt-in case needs Live 11, its configured Remote Script, and an authenticated
Default agent. It opens only a disposable copy of the explicitly supplied Set.
It sends “Add Glue Compressor to the Ambient-orchestra group.”, approves only
the exact native browser load, and checks the group's new device, every other
track's device chain, selection, and fold state directly in Live after Desktop
closes. The Set is not part of the repository or the run receipt.

**Signature LFO:** Run `pnpm live:acceptance:signature-lfo` separately from
the listening suite. It needs a current `pnpm desktop:dist` package containing
the generated LFO, authenticated Default agent with Copilot access, and
`/Applications/Ableton Live 11 Suite.app` with working Max for Live, audio
output, Redux, and the configured Remote Script and token. Quit other Live
and Signature processes first; the runner never installs devices.

The test substitutes the LFO only in a hash-checked working copy of
`session-clip-identify` and loads one native Redux on `audio-track`. It sends
“add some movement/randomness to Redux rate” and permits one map from that
LFO to that Redux Sample Rate. After closing Desktop, it reads the binding and
samples the moving parameter in Live. The Playwright `live-readback` attachment
contains the identities, settings and samples; `--list` only checks discovery.

For the cold Master case, set `SIGNATURE_LFO_COLD=1` and
`SIGNATURE_LFO_TEST_LIBRARY` to a **dedicated Live test account's active User
Library under this worktree's `.test-artifacts/`** and run the same command.
The packaged installer writes only Signature LFO there. The Set starts with
Redux on Master and no placed LFO; the same user message must cause an approved
placement, then an exact map, and motion after Desktop closes. The runner does
not repoint Live's Library. Without a configured test Library it stages the
preset inside the disposable project; that does not make it visible under
Live's User Library and is not a successful cold-discovery test.

### How a scenario is built

Scenarios live in `integration/acceptance-scenarios/` and are registered in
`suite.json`. Each points at a fixture in `integration/fixtures/<id>/`: a saved
Live project (`project.als`, its media) plus `fixture.json`, which records file
hashes, the named sources (track, clip, scene) and where listener devices sit.

The optional `goals` list in `suite.json` is for explicitly selected acceptance
targets, not qualification-suite members or advertised product capabilities.
For example, `arrangement-pan-ramp` (a pan sweep) and `arrangement-send-ramp`
(a send swell) each ask for a ramp on the existing Drums-audio fixture and
approve exactly one `ableton_arrangement_automation` `write-ramp` call.
Validate offline with `pnpm test:acceptance:validate --scenario <id>`.
An explicit run compares the prepared baseline and runner-saved result with
`scripts/lib/assert-arrangement-ramp.py --parameter pan|send0`; a response
claiming success is not evidence of an edit. Arguments the runner can't know
ahead of the turn (such as a send's runtime parameter reference) use the
`$liveReference` placeholder next to exact names and indexes.

A scenario file has four main parts (see
`integration/acceptance-scenarios/session-clip-identify.json`):

| Part          | What it holds                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------ |
| `fixtureId`   | Which prepared Set to open.                                                                            |
| `permissions` | Which tool calls the harness approves, with expected arguments, the step they belong to and how many times. |
| `steps`       | Ordered user messages, each with its own timeout and assertions.                                       |
| `assertions`  | Checks after the last step, such as total capture count, data surviving a restart, and nothing else changed. |

A `budget` caps total run, cleanup and persistence time.

### How results are checked

- **Change scenarios** (the agent edits or plays something): the harness reads
  the result back from Live or storage. Examples: `capture`, `capture-count`,
  `context`, and `unchanged`, which hashes named parts of the Set before and
  after to prove nothing else moved. The agent saying "done" is never enough.
- **Understanding scenarios** (the agent describes what it heard or saw): the
  agent's answer is checked against an expected answer, for example `choice`
  (multiple choice letter) or `fact-equals`.

Assertions are registered in `packages/test-support/src/integration/assertions.ts`.
Receipts, logs and the run's isolated profile go to `.test-artifacts/acceptance/`.

## The dev loop

1. Work in fast tests. Write or extend a test at the layer that owns the
   behavior, watch it fail, then make it pass.
2. When a bug is reported from real Live, reproduce it as a fast test first.
   Use the receipt, trace and Desktop History to find the failing layer.
3. Use agent-smoke to confirm a tool or Remote Script path in real Live when it
   helps.
4. Run the relevant acceptance scenario as the final check for any change the
   agent can feel.

Don't edit a scenario's messages, expected answer or allowed calls to make a
failing run pass. That changes what "correct" means and needs the user's
agreement.

For how-to details, use the skills:

- `.github/skills/integration-testing/SKILL.md`: choosing and running real-Live
  tests, reading failures, and a visual check of the desktop app when the UI
  changed.
- `.github/skills/author-integration-test/SKILL.md`: building a new acceptance
  scenario and fixture with a user.

## Where to look in the code

| Thing                          | Location                                       |
| ------------------------------ | ---------------------------------------------- |
| Test scripts                   | root `package.json`                            |
| Vitest and Playwright config   | `vitest.config.ts`, `playwright.config.ts`     |
| Remote Script tests            | `remote-script/tests/`                         |
| Electron tests                 | `tests/electron/`                              |
| Agent-smoke runner, scenarios  | `scripts/agent-smoke.mjs`, `integration/live-scenarios/` |
| Acceptance runner              | `scripts/acceptance.mjs`, `scripts/lib/acceptance-cli.ts` |
| Acceptance scenarios, fixtures | `integration/acceptance-scenarios/`, `integration/fixtures/` |
| Acceptance assertions          | `packages/test-support/src/integration/`       |
