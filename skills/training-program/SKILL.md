---
name: training-program
description: Run a structured multiple-choice self-play training program using the quiz-multiple-choice sub-agent, track accuracy over time, and turn mistakes into memory.
argument-hint: "[program, e.g. 'ear-training'] [topic] [easy|medium|hard|adversarial] [novel|retry-all|retry-failed] [iters=N]"
---

# Training program

Use this skill to run repeatable, tracked multiple-choice training loops with
a long-lived **quiz-multiple-choice** sub-agent. Each program under `programs/`
defines a consistent setup, rules, and difficulty rubric while leaving specific
topics open-ended.

## Arguments

Parse the user's request for:

- `program`: name of a program listed under Available programs (default:
  `ear-training` if omitted and only one fits, or ask the user to pick).
- `topic`: what to drill (for example `"hi-hat subdivisions"`, `"kick vs tom"`,
  `"filter resonance"`, or a weak spot from memory). If omitted, pick a focused
  topic that probes an area worth practicing in the current Live Set.
- `difficulty`: `easy`, `medium`, `hard`, or `adversarial` (default: `medium`).
  - `adversarial`: the quizzer uses past and current performance to find the
    frontier of what you know, escalating complexity when you answer correctly
    and probing untested edge cases. `adversarial` difficulty implies `novel`
    mode.
- `mode`: `novel`, `retry-all`, or `retry-failed` (default: `novel`). Accept
  either bare values (`retry-failed`) or `mode=retry-failed`.
- `iters`: number of Q&A rounds to run back-to-back in this turn (default: `1`,
  e.g. `iters=10`). When `iters > 1`, run all `N` rounds continuously with the
  same long-lived quizzer and **do not reply to the user until all `N` rounds
  are finished**.

## 1. Load the program spec

If the selected program spec is already included below under
`## Selected program: <name>`, use it directly — do not call `skill` again.
Otherwise, call `skill(skill_name="training-program", prompt="<program>")` to
load the selected program's rules, no-peeking constraints, and difficulty
rubric. Read any relevant memory topics for the instruments, devices, or skills
involved so you apply prior lessons during the quiz.

## 2. Prepare the Live Set

Follow the program spec's preparation steps (for example checking the target
track, ensuring an Audio listener device is present if listening is required,
and picking a clean empty Session slot).

## 3. Run the self-play loop (rounds `1..iters`)

Reuse **one** long-lived `quiz-multiple-choice` sub-agent across all rounds in
this turn so it retains its setup context and progression across the full run:

- **Round 1:** Call `task` with `agent_type: "quiz-multiple-choice"` and
  `mode: "background"`, then immediately call `read_agent` with `agent_id` and
  `wait: true` to receive the sanitized question. Give the quizzer:
  - `program`, `topic`, `difficulty` (`easy`, `medium`, `hard`, or
    `adversarial`), `mode` (`novel`, `retry-all`, or `retry-failed`; `novel`
    when `difficulty` is `adversarial`), and `round 1 of N`
  - The exact target track identity (name, index, reference) and the first
    empty Session slot on that track (on subsequent rounds, the quizzer should
    use the next empty Session slot on that track, only reusing an earlier quiz
    slot if no empty scenes remain)
  - Do **not** suggest the answer or specific pattern/settings to use.
- **Rounds `2..N`:** Do **not** spawn a new `task`. Instead, send the next
  round request to the **same** `agent_id` using `write_agent(agent_id, ...)`
  — include `round k of N`, whether you answered the previous question
  correctly or incorrectly (and which choice you picked), and ask it to stage
  the next question — then call `read_agent(agent_id, wait: true)` to receive
  the next sanitized question.

After each `read_agent(..., wait: true)`, the app hides the sub-agent's raw
reply and returns ONLY a sanitized JSON payload containing `questionId`,
`program`, `topic`, `difficulty`, `setupInstructions`, `question`, and
`choices` (`A`–`D`). If no question was created, stop the loop and report it.

For **each round**, execute Steps 4–6 before starting the next round:

## 4. Follow `setupInstructions` without peeking

Execute `setupInstructions` strictly following the program spec's no-peeking
rules. Gather evidence only through the allowed tools (for example listening
and reading audio measurements). Never inspect ground truth (such as MIDI
notes, hidden parameters, or Set History) before submitting your answer.

## 5. Answer with `answer_mc_question`

Call `answer_mc_question` with:

- `questionId`: the exact ID returned by the quiz handoff
- `choice`: `"A"`, `"B"`, `"C"`, or `"D"`
- `reasoning`: a concise summary of the evidence behind your choice

Each question is graded once and recorded in the profile quiz database so
progress can be tracked over time by program, topic, and difficulty.

## 6. Learn immediately when wrong

- **If `isCorrect` is `true`:** Record the round outcome and proceed directly
  to the next round (or Step 7 if this was the final round).
- **If `isCorrect` is `false`:** Right away — before moving to the next round —
  follow `ifWrongInstructions` from the tool result to inspect the ground truth
  in Live and compare it against what misled you. Ask whether this reveals a
  **new, broadly transferable** musical, acoustic, or Live-device principle
  that will help on unrelated future Live Sets:
  - **If yes:** Pass `update-memory` the distinguishing cue, the evidence
    that corrected your interpretation, and how to verify it on another
    Set. Keep useful measurements and conditions. **Never** save details
    overfit to the current test — no specific note sequences, beat positions, preset names,
    process-of-elimination or multiple-choice tactics, and no mention of the
    quiz, question, answer choices, or session.
  - **If no** (the existing memory already covers the principle and this was
    just an execution miss): skip `update-memory` and move on so memory stays
    crisp and general.

## 7. Wrap up (only after all `iters` rounds finish)

- If `iters > 1`: summarize the overall pass rate (`X / N`, percentage), a
  compact round-by-round table or list (round, topic, difficulty, choice,
  correct/incorrect), and the main lessons learned.
- If `iters == 1`: report the question, your choice, and the outcome
  (`correct` or `incorrect` with the right answer).
