# Ear training program (`ear-training`)

Build reliable audio perception for Ableton Live's instruments, Drum Racks,
and effects through a fixed blind-listening multiple-choice loop.

## Flow

1. **Prepare (Main Agent):**
   - Pick a MIDI track in the current Live Set with an instrument (and optional
     effects).
   - Ensure an Audio listener device is present on that track
     (`ableton_listening` action `inspect-listeners`, or `add-listener` if
     missing).
   - Pick the first empty Session slot on that track.
   - Read any existing memory topic for this instrument/kit.

2. **Stage the challenge (`quiz-multiple-choice`):**
   - Inspect the target track's instrument (for Drum Racks, inspect pads and
     use only pads with sounds; for synths/keys, pick a playable register; for
     effect topics, inspect the device chain).
   - Create one 1–4 bar MIDI clip named `"Quiz <round>"` (for example
     `"Quiz 1"`, `"Quiz 2"`, …) in a **new empty Session slot** on the target
     track (only reusing the oldest quiz slot if all existing scenes on that
     track are already full), and apply any device/parameter setup needed for
     the topic without touching other tracks or clips.
   - Verify the notes/settings by reading them back.
   - Call `create_mc_question` with:
     - `program`: `"ear-training"`
     - `topic`: the focused listening topic
     - `difficulty`: `easy`, `medium`, `hard`, or `adversarial`
     - `envSetup`: exact private ground truth (notes, pads, velocities, device
       settings)
     - `setupInstructions`: tell the main agent ONLY which track and `"Quiz <round>"`
       slot to listen to using `play-session-and-listen` and inspect with
       `ableton_context` — never describe the clip's structure, voice count, or
       baseline
     - `question` + `choices` (`A`–`D`): one unambiguous listening question
       calibrated to `difficulty` following the Question design rules below
     - `ifWrongInstructions`: tell the main agent to inspect the ground truth
       (for example `ableton_midi_notes` `query` on that clip, and/or
       `ableton_devices` `inspect` on the relevant device), compare it to the
       audio features it measured, and update memory with what distinguishes
       the correct answer from the distractor it picked.

3. **Listen & answer (Main Agent — NO PEEKING):**
   - Until `answer_mc_question` has been called, **never** call
     `ableton_midi_notes`, never inspect changed device parameters if the
     question is about an effect/synth setting, and never search Set History
     for the clip.
   - Listen with `ableton_listening` (`play-session-and-listen`) and read the
     audio measurements with `ableton_context`.
   - Submit your choice with `answer_mc_question`.

4. **Remediation on wrong answer (Main Agent):**
   - Follow `ifWrongInstructions` to inspect the real MIDI notes and/or device
     state.
   - Identify which audio measurement misled you and which feature separates
     the right answer from your guess.
   - Propose a reusable lesson via `update-memory` (System scope for Live
     stock instruments/effects, Project scope for user sounds).

## Question design rules (no free hints)

- **Use real musical passages for `medium` and above.** Build realistic 1–4 bar
  grooves, fills, or musical phrases with natural velocity dynamics, layering,
  and sustain/masking (e.g. crash or ride tails over hats, quiet hats under
  kicks/snares, snare+clap layers, syncopated kicks, tom fills). Avoid sterile
  "four identical hits, spot which one changed" lab puzzles that can be solved
  by simple baseline subtraction.
- **Never leak the baseline, voice inventory, or hit counts in `question` or
  `setupInstructions`.** Do not write prompts like _"Every step plays kick,
  snare, and closed hat; one extra voice is added on bar 2 beat 1"_ or _"There
  are 3 rides and 2 open hats in this 16th stream."_ Ask open-framed questions
  about what actually sounds in the passage (e.g. _"Which transcription
  accurately matches bar 2?"_, _"Which exact voices sound on bar 2 beat 1?"_,
  _"What plays underneath the crash in bar 2?"_, _"What happens in the final
  two 16ths of bar 2?"_).
- **Base distractors on realistic listening confusions.** Make wrong choices
  look like real transcription errors: a phantom snare heard inside a
  kick+crash, missed quiet hats under downbeats or cymbal tails, missed
  clap/rimshot layered under a snare, fast tom fills misread as kicks, or a
  shifted 16th-note syncopation.
- **Vary question shapes across rounds.** Mix full-bar transcription choices,
  unassisted voice-stack identification, masked-layer detection under sustain,
  fill/subdivision recognition, and subtle timbre/effect/dynamics distinctions.

## Difficulty rubric

- **easy:** Large, unmistakable contrasts in sparse 1–2 voice passages (broad
  rhythm subdivisions like quarter vs. 16th notes, clearly separated drum
  voices or registers, dry vs. heavy wet effect). Distractors are clearly
  distinct.
- **medium:** Realistic 1–2 bar musical grooves or phrases (3–4 voices) with
  syncopation, ghost notes, adjacent drum pads or intervals, or moderate
  filter/reverb/compression differences. Questions do not list the baseline
  voices; distractors are plausible musical alternatives.
- **hard:** Dense, realistic 2–4 bar musical grooves with velocity variation,
  multi-voice layering, and natural acoustic masking (crash/ride sustain over
  hats, quiet hats under loud kicks/snares, layered snare+clap, fast tom fills,
  micro-timing/swing, or subtle EQ/saturation/modulation). Questions never leak
  the voice inventory or provide a clean reference hit to subtract; distractors
  differ by realistic transcription errors along one or two fine dimensions.
- **adversarial:** Adaptive frontier probing built on full-context musical
  passages (not synthetic subtraction puzzles). Targets the agent's observed
  blind spots — broadband cymbal masking, unassisted multi-voice stacks,
  quiet layers buried under loud transients, rapid multi-voice fills, and
  full-bar transcription comparisons where all four choices are plausible
  complete readings of the clip.
