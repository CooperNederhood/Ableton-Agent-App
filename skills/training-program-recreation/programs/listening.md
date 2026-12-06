# Program: listening (MIDI Recreation)

Train accurate musical transcription by ear. The quizzer writes a hidden
Reference MIDI clip; you listen to it, transcribe a duplicate MIDI clip into a
Workspace slot, and are graded deterministically by **MIDI Note IoU**
(`|matched| / |reference ∪ attempt|`).

## Live Set layout

- Use a single target MIDI track with an instrument or Drum Rack loaded (for
  example an 808 Drum Rack or synth track) and an Audio listener device on that
  track.
- On round `N`, the quizzer creates two clips on that track in fresh empty
  Session slots:
  - Reference clip: `"Ref N"` (hidden MIDI pattern, length 1–4 bars).
  - Workspace clip: `"Attempt N"` (empty clip of the same length, ready for
    your transcription).
- Keep previous rounds' `"Ref k"` and `"Attempt k"` clips intact so the user
  can inspect every round afterward.

## No-peeking rules

- Before `grade_recreation_challenge` is called, **never** read MIDI notes from
  the Reference clip (`ableton_midi_notes` on the Reference slot is blocked by
  the runtime).
- You **may** inspect the track's Drum Rack pads / instrument pitch mapping and
  you have full read/write access to your Workspace clip (`"Attempt N"`).

## One-shot recreation workflow

1. Listen to `"Ref N"` with `ableton_listen` (matching the clip's exact bar
   length) and analyze the audio metrics (attacks, mel bands, spectral shape,
   pitch/level).
2. Write your complete transcribed notes into `"Attempt N"` with
   `ableton_midi_notes` in a single pass — do not do a Workspace
   listen-and-compare loop before grading.
3. Call `grade_recreation_challenge(challengeId, reasoning)`.

## Grading

- Deterministic MIDI Note IoU matching exact `pitch` within
  `timingToleranceBeats` (default `0.0625` beats, 1/64 note; tighter or
  velocity-sensitive if specified on harder tiers).
- Pass thresholds: `easy` ≥ 0.70, `medium` ≥ 0.80, `hard` / `adversarial` ≥ 0.90.

## Difficulty rubric

- **easy**: 1–2 bars, 2–3 distinct voices/pitches, quarter/8th-note grid, clear
  separation with minimal simultaneous masking.
- **medium**: 1–2 bars, 3–5 voices or melodic phrase with 16th-note syncopation
  and moderate layering.
- **hard**: 2 bars, full groove or polyphonic phrase with simultaneous hits,
  ghost notes, open/closed hat interplay, or close-register pitches.
- **adversarial**: 2–4 bars designed specifically around prior misses —
  transient/frequency masking, subtle off-grid or 16th/triplet interplay, low-
  velocity ghost layers, and closely-timbred voices.
