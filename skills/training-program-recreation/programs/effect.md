# Program: effect (Audio Effect Recreation)

Train mixing and audio-effect sound design by ear. The quizzer sets up two
tracks with the **exact same dry source** (same instrument + same MIDI clip, or
same audio clip), places a hidden preset of the target audio effect on the
Reference track and the stock default version of that effect on the Workspace
track. You listen to both and dial in the Workspace effect in a closed loop,
graded deterministically by **perceptual audio similarity**.

## Live Set layout

- Two tracks with identical dry sources and an Audio listener device at the end
  of each chain:
  - **Reference track** (neutrally named, e.g. `"Ref FX"`): dry source →
    hidden audio effect preset (for example Auto Filter, Saturator, Delay,
    Reverb, Chorus-Ensemble, EQ Eight, or Compressor) → Audio listener.
  - **Workspace track** (e.g. `"Workspace FX"`): identical dry source → stock
    default instance of the **same** audio effect → Audio listener.
- Keep the Reference track name neutral and never leak the preset name or
  parameter values in `setupInstructions`.
- Pass `referenceDeviceIndex` and `workspaceDeviceIndex` pointing to the target
  audio effect on each track in `targetSpec`.

## No-peeking rules

- Before `grade_recreation_challenge` is called, **never** inspect devices or
  parameters on the Reference track (`ableton_devices` on the Reference track
  is blocked by the runtime).
- You have full access to inspect and tweak the Workspace effect's parameters
  and to listen to both tracks with `ableton_listen`.

## Closed-loop recreation workflow

1. Listen to the Reference track with `ableton_listen` and save its
   `referenceContextId`. Note how the effect reshapes spectrum, dynamics,
   transients, tail decay, and stereo/modulation movement.
2. Listen to the untouched Workspace over the same passage and save its
   `baselineContextId` **before any edits**. Inspect the Workspace effect's
   parameters (`ableton_devices`) and make an
   initial pass targeting the primary sonic transformation (e.g. filter mode &
   cutoff/LFO, drive/curve/output, decay/size/wet, delay time/feedback,
   threshold/ratio/attack/release).
3. Run **1–2 listen-and-compare passes**: listen to the Workspace track with
   `ableton_listen`, compare its audio metrics against the Reference capture,
   and refine the largest discrepancies. Capture your final Workspace
   `attemptContextId` after the last tweak.
4. Call `grade_recreation_challenge` with `challengeId`, `referenceContextId`,
   the original `baselineContextId`, final `attemptContextId`, and `reasoning`.

## Grading & feedback

- Scored by time-aligned perceptual audio similarity (`mel-bands` 50%, `level`
  25%, `spectral-shape`/`spectral-centroid` 15%, `attacks` 10%).
- Pass only by improving on the stock effect's similarity. The score is the
  fraction of the original gap closed; ties and regressions score zero.
- On a miss, `grade_recreation_challenge` also returns the top
  `parameterDiffs` between the Reference effect and Workspace effect so you can
  learn the exact parameter-to-sound relationship and update memory.

## Difficulty rubric

- **easy**: Unmistakable single-effect settings (e.g. clear high-pass/low-pass
  filter, obvious slapback delay, heavy saturation, large wet reverb).
- **medium**: Balanced mix-style effect settings combining 3–5 interacting
  parameters (filter + LFO/envelope, reverb predelay + damping + wet, moderate
  compression/saturation).
- **hard**: Subtle or multi-parameter effect presets (tight room/ambience,
  resonant modulated filters, parallel wet/dry saturation, rhythmic feedback
  delays).
- **adversarial**: Subtle, mix-critical settings designed around prior misses
  (small spectral tilts, delicate transient shaping, modulated stereo width,
  gain-matched saturation).
