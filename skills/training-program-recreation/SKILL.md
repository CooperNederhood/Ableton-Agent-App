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
  - `listening` only: default pass thresholds are `easy` = `0.70`, `medium` = `0.80`,
    `hard` / `adversarial` = `0.90`.
  - For `patch` and `effect`, difficulty changes the target, not the pass rule:
    the final similarity must strictly beat the original Workspace similarity.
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
Read any relevant memory topics for the instrument, kit, or effect involved so
you apply prior lessons during recreation.

## 2. Prepare the Live Set

Follow the selected program spec's track/listener preparation steps so both
Reference and Workspace targets are ready for clean listening and editing.

## 3. Run the self-play loop (rounds `1..iters`)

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
and returns ONLY the sanitized JSON payload (`challengeId`, `program`, `topic`,
`difficulty`, `setupInstructions`, `passThreshold`).

For **each round**, execute Steps 4–6 before starting the next round:

## 4. Listen and recreate (no peeking)

Follow `setupInstructions` and the program spec:

- Never inspect the hidden Reference MIDI notes (`listening`) or hidden
  Reference devices/parameters (`patch`, `effect`) before grading — the
  runtime actively blocks peeking on the Reference target until graded.
- Listen to the Reference with `ableton_listen` and save its `contextId`
  (required for `patch` and `effect` grading).
- **For `listening`:** One-shot transcription — transcribe your best MIDI
  recreation into the Workspace clip directly from the Reference capture and
  proceed straight to grading (no Workspace listen-and-compare loop).
- **For `patch` and `effect`:** Before editing, listen to the untouched
  Workspace over the same passage and save `baselineContextId` for this round.
  Never replace it with a later pass. Dial in your initial parameters on the
  Workspace device, then run **1–2 listen-and-compare passes** (listen to the
  Workspace track with `ableton_listen`, compare its audio metrics against the
  Reference capture, and refine the biggest discrepancies) before grading.

## 5. Grade with `grade_recreation_challenge`

Call `grade_recreation_challenge` once per round:

- For `listening`: pass `challengeId` and `reasoning`. The app queries both
  MIDI clips and computes Note IoU (`|matched| / |ref ∪ attempt|`).
- For `patch` and `effect`: pass `challengeId`, `referenceContextId` (your
  Reference `ableton_listen` capture), `baselineContextId`, `attemptContextId` (your final Workspace
  `ableton_listen` capture), and `reasoning`. The app computes weighted
  perceptual audio similarity across `mel-bands`, `level`, `spectral-shape` /
  `spectral-centroid`, and `attacks`. `score` is the fraction of the original
  gap to 1 closed. Going from 0.95 to 0.96 closes 20% and passes. Ties
  (including a perfect baseline) and regressions score zero and fail.

## 6. Learn immediately on a failed grade

- **If `isPassed` is `true`:** Record the score and move straight to the next
  round (or Step 7 if final).
- **If `isPassed` is `false`:** Right away — before the next round — examine
  the returned diagnostics (`missingNotes`/`extraNotes` for `listening`;
  `breakdown` and `parameterDiffs` for `patch`/`effect`) and follow
  `ifWrongInstructions` (peeking is now unlocked). Ask whether this reveals a
  **new, broadly transferable** musical, acoustic, or sound-design principle
  that will help on unrelated future Live Sets (for example a voice's acoustic
  signature, a masking rule, or a parameter-to-timbre relationship):
  - **If yes:** Load `update-memory` and distill that general principle into
    the relevant topic (tightening/merging existing bullets rather than
    appending a one-off note). **Never** save details overfit to the current
    test — no specific beat positions, note sequences, preset names, quiz
    tactics, or IoU/scoring-metric tricks, and no mention of the quiz,
    challenge ID, or session.
  - **If no** (the existing memory already covers the principle and this was
    just an execution miss): skip `update-memory` and move on so memory stays
    crisp and general.

## 7. Wrap up (only after all `iters` rounds finish)

- Report overall pass rate (`X / N`), average score across rounds, a compact
  round-by-round table (round, topic, difficulty, Note IoU vs. threshold or
  `baselineSimilarity` → `attemptSimilarity` and percentage of gap closed,
  pass/fail), and the top lessons saved to memory.
