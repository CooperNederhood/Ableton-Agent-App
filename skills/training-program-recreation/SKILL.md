---
name: training-program-recreation
description: Run a structured ear-and-sound-design recreation training loop (listening MIDI transcription, instrument patch recreation, or audio effect recreation) using the quiz-recreation sub-agent, graded deterministically with closed-loop refinement and immediate memory updates.
argument-hint: "{listening|patch|effect} [topic] [easy|medium|hard|adversarial] [novel|retry-all|retry-failed] [iters=N]"
---

# Recreation training program

Use this skill to run repeatable, deterministically graded recreation training
loops with a long-lived **quiz-recreation** sub-agent. Unlike multiple-choice
quizzes, you actively build a duplicate in Ableton Live — transcribing MIDI by
ear (`listening`), recreating a hidden instrument preset (`patch`), or
recreating a hidden audio effect preset (`effect`) — and refine it in a closed
listen → tweak → re-listen loop before grading.

## Arguments

Parse the user's request for:

- `program`: `listening`, `patch`, or `effect` (required — ask if ambiguous).
- `topic`: focused target (for example `"808-drums"`, `"analog-bass"`,
  `"auto-filter-sweep"`, `"reverb-space"`). If omitted, choose a focused topic
  appropriate for the current Live Set.
- `difficulty`: `easy`, `medium`, `hard`, or `adversarial` (default: `medium`).
  - Listening Note IoU defaults are `easy` = `0.70`, `medium` = `0.80`,
    `hard` / `adversarial` = `0.90`.
  - For `patch` and `effect`, all seven dimensions must meet the returned
    `passThreshold`. Missing evidence is not a grade. Capture the complete
    assigned passage at the same tempo and correct any missing metrics.
  - `adversarial` implies `novel` mode and escalates based on prior scores.
- `mode`: `novel`, `retry-all`, or `retry-failed` (default: `novel`).
- `iters`: number of rounds to run back-to-back in this turn (default: `1`,
  accepts `iter=N` or `iters=N`). When `iters > 1`, run all `N` rounds
  continuously with the same long-lived quizzer and **do not reply to the user
  until all `N` rounds finish**.

## 1. Load the program spec

If the selected program spec is already included below under
`## Selected program: <name>`, use it directly — do not call `skill` again.
Otherwise, call
`skill(skill_name="training-program-recreation", prompt="<program>")`.

## 2. Prepare the Live Set

Follow the selected program spec's track/listener preparation steps so both
Reference and Workspace targets are ready for clean listening and editing.

## 3. Run the self-play loop (rounds `1..iters`)

Use phase `train` only. Validation questions and their presets are reserved
for `/training-program-recreation-eval`, including when retrying failures.
Reuse **one** long-lived `quiz-recreation` sub-agent across all rounds:

- **Round 1:** Call `task` with `agent_type: "quiz-recreation"` and
  `mode: "background"`, then immediately call `read_agent(agent_id, wait: true)`.
  Pass `program`, `topic`, `difficulty`, `mode`, `round 1 of N`, and the exact
  target track/slot layout from Step 2. Do **not** suggest notes, presets, or
  parameter values.
- **Rounds `2..N`:** Send the next round request to the **same** `agent_id`
  with `write_agent(agent_id, ...)` — include `round k of N`, your previous
  `score`, `passThreshold`, `isPassed`, and the key miss summary (e.g. missing
  notes or weak audio breakdown component) — then call
  `read_agent(agent_id, wait: true)`.

After each `read_agent(..., wait: true)`, the app hides the quizzer's raw reply
and returns ONLY the sanitized JSON payload (`challengeId`, `phase`, `program`, `topic`,
`difficulty`, `setupInstructions`, `passThreshold`).

For **each round**, execute Steps 4–6 before starting the next round:

## 4. Listen and recreate (no peeking)

Follow `setupInstructions` and the program spec:

- Never inspect the hidden Reference MIDI notes (`listening`) or hidden
  Reference devices/parameters (`patch`, `effect`) before grading — the
  runtime actively blocks peeking on the Reference target until graded.
- Listen to the Reference with `ableton_listen` and save its `contextId`
  (required for `patch` and `effect` grading).
- **For `patch` and `effect`:** Before editing, listen to the untouched
  Workspace over the same passage and save `baselineContextId` for this round.
  Never replace it with a later pass.
- **Every round, after these captures and before your first edit**, use `view`
  to reread the relevant memory files, even if you read them last round.
  Match what you hear to the conditions in the saved examples. Use applicable
  findings to choose what to change and what to listen for. If nothing fits,
  work from the captures rather than forcing a match.
- **For `listening`:** Transcribe once into the Workspace clip and proceed
  straight to grading (no Workspace listen-and-compare loop).
- **For `patch` and `effect`:** Dial in your initial parameters on the
  Workspace device, then run **1–2 listen-and-compare passes** (listen to the
  Workspace track with `ableton_listen`, compare its audio metrics against the
  Reference capture, and refine the biggest discrepancies) before grading.

## 5. Grade with `grade_recreation_challenge`

Call `grade_recreation_challenge` once per round:

- For `listening`: pass `challengeId` and `reasoning`. The app queries both
  MIDI clips and computes Note IoU (`|matched| / |ref ∪ attempt|`).
- For `patch` and `effect`: pass `challengeId`, `referenceContextId` (your
  Reference `ableton_listen` capture), `baselineContextId`, `attemptContextId` (your final Workspace
  `ableton_listen` capture), and `reasoning`. `score` is the lowest available
  similarity in `grade.breakdown`: mel bands, level, flatness, rolloff, spread,
  centroid and attacks. Review `limitingDimension` and `failedDimensions`.
  `componentDiffs` reports attempt minus baseline similarity per dimension:
  positive means closer, negative means worse, null means unavailable.
  These differences do not affect the grade.

## 6. Learn immediately on a failed grade

- **If `isPassed` is `true`:** Record the score and move straight to the next
  round (or Step 7 if final).
- **Failed `listening`:** Examine `missingNotes` and `extraNotes`, follow
  `ifWrongInstructions`, then consider what to save below.
- **Failed `patch` or `effect`:** The score is final, but the round is not.
  **Investigate now, before asking the quizzer to replace the devices or
  clips, even on the last round.** Do not regrade.

### Investigate a failed patch or effect

1. **Diagnose.** Inspect both devices now that the Reference is unlocked.
   Use `ifWrongInstructions`, `grade.breakdown`, `grade.componentDiffs` and
   any `parameterDiffs` to identify a mistaken assumption. Read the actual
   measurements: a low similarity alone doesn't tell you whether a sound is
   too bright or too dark. Prioritize active signal paths and interactions
   over the largest knob differences.
2. **Predict.** Before each edit, name the audible mismatch, the mechanism
   you suspect, and the measurement you expect to move and in which direction.
   For example, if brightness falls too slowly, shortening a modulator's
   decay might lower late-note centroid while preserving the attack.
3. **Test.** Start from the graded attempt. Change only one Workspace
   parameter or tightly coupled group toward the Reference at a time. Leave
   the Reference and both clips unchanged. After each change, capture the
   same passage with `ableton_listening` and use `ableton_context` to compare
   it with **both** the previous Workspace capture (what changed?) and the
   original Reference (did the gap narrow?). Use the new capture as the next
   comparison point. Never attribute a group's effect to one knob.
4. **Evaluate.** Record the before/after measurements and mark each prediction
   supported, contradicted or inconclusive. Use the result to choose the next
   experiment. Run at least two meaningful experiments, normally three to
   five. If blocked, report the missing evidence rather than inventing a result.

### Decide what to save

What would you do differently on another sound, and what evidence changed
your mind? Keep each distinct answer, including a useful negative result.
For example, recognizing a centroid rise caused by falling bass energy and
learning which controls shape the attack are separate lessons.

Pass those findings to `update-memory`, not just a topic name or a request
to tighten one bullet. Include the cue, relevant settings, measured changes
with units, and what to try and verify next. Distinguish a tested interaction
from a guess about one control. Omit preset names, note sequences and quiz
details. Skip the draft only if nothing adds to existing knowledge.

Finish the draft and check the submission result **before** requesting the
next round. Never start the quizzer in parallel with a memory update. If a
write fails, retain the specific unsaved findings for the wrap-up.

## 7. Wrap up (only after all `iters` rounds finish)

- Report overall pass rate (`X / N`), average score across rounds, a compact
  round-by-round table (round, topic, difficulty, Note IoU vs. threshold or
  `baselineSimilarity` → `attemptSimilarity` and `limitingDimension`,
  pass/fail), and the top lessons saved to memory. For each failed patch or
  effect, include one concrete prediction and its measured result, or explain
  what prevented verification.
