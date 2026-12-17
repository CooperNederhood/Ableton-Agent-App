---
name: training-program-recreation-eval
description: Evaluate blind recreation against repeatable held-out challenges using existing memory without learning or writing memories.
argument-hint: "{listening|patch|effect} <topic> <easy|medium|hard|adversarial> [iters=N]"
---

# Recreation evaluation

Example: `/training-program-recreation-eval patch operator hard iters=10`.
Run the requested number of rounds (default 1), starting at 1 on every run.
Keep the exact program, topic and difficulty throughout. Always use held-out
validation, even at adversarial difficulty. Never retry from training history.

Memory is read-only. Do not invoke `update-memory`,
`learn-skill` or `submit_artifact_draft`, edit memory, consult past answers,
or ask another agent to learn. Do not inspect hidden Reference settings or
notes, even after grading.

1. Prepare the same listening layout as training. For patch use two MIDI
   tracks with the same instrument; for effect use two tracks with identical
   dry sources. For listening use one instrument track with two clip slots.
   Use neutral names before installing listeners. Preserve unrelated tracks.
2. Start one `quiz-recreation` task in background mode and reuse it with
   `write_agent` on subsequent rounds. Pass **phase val,
   validationRound k of N**, program, topic, difficulty and the track/slot
   layout every time. Require lookup of the original validation question
   before setup. Wait with `read_agent(wait: true)` for the sanitized challenge.
   If setup fails, report the incomplete run; don't substitute another question.
3. Listen to Reference with `ableton_listening`. For patch/effect, also capture
   the untouched Workspace baseline over the same passage.
   **Every round, after these captures and before your first edit**, use `view`
   to reread the relevant memory files, even if you read them last round.
   Match what you hear to the conditions in the saved examples. Use applicable
   findings to choose what to change and what to listen for. If nothing fits,
   work from the captures rather than forcing a match.
   For listening, transcribe once into the empty Workspace clip. For patch/effect,
   shape the stock Workspace device by ear, then run the usual 1–2
   listen-and-compare passes with `ableton_context`.
   Capture the final attempt after the last edit. Keep the shared input fixed.
4. Call `grade_recreation_challenge` once with `challengeId` and, for audio,
   `referenceContextId`, `baselineContextId` and `attemptContextId`. Record
   the result and advance immediately, **pass or fail**. No investigation,
   reflection, remediation, answer reveal or regrading.
5. Report pass count, mean score and a compact table of round, score,
   threshold, pass/fail and limiting dimension when available. Do not include
   answers or lessons.
