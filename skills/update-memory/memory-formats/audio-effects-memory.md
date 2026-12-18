# Audio effect memory

Use the effect name as the topic title and keep the normal memory frontmatter.
Include only headings backed by observations. Describe the incoming sound:
an effect's response depends on its input.

## Effect overview

Describe the signal path, processing mode, routing and any sidechain or
feedback path that matters. Distinguish the processed signal from the blend.

## Parameters and interactions

Group by processing stage. Give Live's control names, tested ranges and
units. Include dependencies such as input level, detector source, tempo
sync, channel mode or wet/dry mix. Attribute coupled edits to the group.

## Common patching patterns

Use one subheading per goal. Describe the source, insert or return placement,
starting setup, adjustment order and audible tradeoff. Explain how to check
the result against bypass at comparable loudness.

## Listening and diagnostics

Use the relevant subheadings below. Compare the same input passage before
and after processing. Keep input gain fixed when testing level-dependent
processing; distinguish output compensation from the effect itself.

### Gain and dynamics

Compare peak and RMS changes, transient peaks and recovery. Record input
level and detector settings before generalizing a threshold.

### Attacks and transients

Use onset timing and strength to distinguish softened hits, added echoes
and changes in perceived punch.

### Spectral balance and brightness

Use mel regions, centroid and rolloff to locate the affected range. Check
whether the change depends on input level or evolves over time.

### Texture and spectral spread

Compare flatness and frequency spread separately. Identify whether the
change occurs on peaks, sustained material or low-level tails.

### Timing, modulation and tails

Measure repeats, movement and decay against the source using onset and level
history. Note tempo, sync and feedback. For pitch effects, check pitch
confidence before interpreting a shift.

### Stereo image and phase

Compare left/right balance, mid/side energy, correlation and mono loss.
Identify the frequency region affected and whether the gain survives mono.

## Common mistakes

Record misleading comparisons, the evidence that exposed them and a better
check, such as separating a louder output from a change in dynamics.
