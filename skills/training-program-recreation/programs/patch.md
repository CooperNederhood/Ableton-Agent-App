# Program: patch (Instrument Sound-Design Recreation)

Train synth and instrument sound design by ear. The quizzer loads a hidden
instrument preset on a Reference track and the stock default version of the
same instrument on a Workspace track, driving both with the **exact same MIDI
clip**. You listen to both and sculpt the Workspace instrument's parameters in
a closed loop until the audio matches, graded deterministically by **perceptual
audio similarity**.

## Live Set layout

- Two MIDI tracks, each with an Audio listener device:
  - **Reference track** (neutrally named, e.g. `"Ref Patch"`): holds the hidden
    preset of the target instrument (for example Analog, Wavetable, Drift,
    Operator, Tension, or Electric) + the shared test MIDI clip.
  - **Workspace track** (e.g. `"Workspace Patch"`): holds the stock/default
    instance of the **same** instrument + an identical copy of the test MIDI
    clip.
- Keep the Reference track's device name neutral or rely on the no-peeking
  guard — never leak the preset name in `setupInstructions`.
- On each round, the quizzer **must** browse the target instrument's existing
  Ableton factory presets via `ableton_browser` and load a real, novel factory
  preset onto the Reference track — **never** load the bare init/default device
  and invent a custom patch by hand. The goal is to learn how the instrument
  works by rebuilding real Ableton presets from scratch.
- Rotate across preset categories from round to round (for example Bass → Pad →
  Pluck → Lead → Keys → Percussion) and check `list_recreation_challenges` so
  each `novel` round picks an unused preset. Reset the Workspace track back to
  the bare stock/default instrument and place a shared MIDI phrase matched to
  the chosen preset's category (bassline for a bass preset, sustained chords
  for a pad, rhythmic motif for a pluck/lead) on both tracks.

## No-peeking rules

- Before `grade_recreation_challenge` is called, **never** inspect devices or
  parameters on the Reference track (`ableton_devices` on the Reference track
  is blocked by the runtime).
- You have full access to inspect and tweak all parameters on the Workspace
  track, and to listen to both tracks with `ableton_listen`.

## Closed-loop recreation workflow

1. Listen to the Reference track with `ableton_listen` and note its
   `referenceContextId`. Study its mel-band spectrum, envelope/level shape,
   spectral centroid/flatness/rolloff, and attack profile.
2. Listen to the untouched Workspace over the same passage and save its
   `baselineContextId` **before any edits**. Inspect the Workspace
   instrument's parameters (`ableton_devices`) and make
   your initial broad sound-design pass (oscillator waveform/octave, filter
   cutoff/resonance/envelope, amp ADSR, unison/drive/detune).
3. Run **1–2 listen-and-compare passes**: listen to the Workspace track with
   `ableton_listen`, compare its audio metrics against the Reference capture,
   and refine the largest discrepancies (brightness/rolloff, low-end weight,
   attack/decay envelope, harmonics/noise). Capture your final Workspace
   `attemptContextId` after the last tweak.
4. Call `grade_recreation_challenge` with `challengeId`, `referenceContextId`,
   the original `baselineContextId`, final `attemptContextId`, and `reasoning`.

## Grading & feedback

- Scored by time-aligned perceptual audio similarity (`mel-bands` 50%, `level`
  25%, `spectral-shape`/`spectral-centroid` 15%, `attacks` 10%).
- Pass only by improving on the stock instrument's similarity. The score is
  the fraction of the original gap closed; ties and regressions score zero.
- On a miss, `grade_recreation_challenge` also returns the top
  `parameterDiffs` between Reference and Workspace so you can see exactly which
  knobs drove the remaining sonic gap and save that mapping to memory.

## Difficulty rubric

- **easy**: Clear subtractive/classic presets with 2–4 dominant sonic features
  (e.g. bright saw lead vs. dark low-pass sub bass, distinct amp decay).
- **medium**: Presets combining oscillator shape, filter envelope, resonance,
  and moderate modulation/unison.
- **hard**: Complex timbres with dual oscillators, FM/wavetable position,
  filter drive, LFO modulation, or tight envelope interplay.
- **adversarial**: Subtle or counter-intuitive presets chosen to probe prior
  weak spots (e.g. harmonic-rich low-cutoff patches, fast pitch/filter
  transients, stereo detune/chorus width).
