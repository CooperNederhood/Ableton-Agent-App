# Instrument memory

Use the instrument name as the topic title. Keep the normal memory frontmatter.
Use these headings as retrieval paths, not a checklist. Add only supported
sections and omit empty headings.

## Instrument overview

Explain how the sound is generated and routed. Identify what must be active
for a particular voice, oscillator or modulation path to be audible.

## Parameters and interactions

Group by the instrument's actual modules. Use Live's parameter names and
display units. Describe the direction and range tested, what else was active,
and what changed. Distinguish turning a path on from adjusting its level.

## Common patching patterns

Use a subheading per sound or musical goal. Give a starting signal path,
the first controls to shape, what to listen for and how to adjust for
different registers or playing dynamics. Avoid recipes tied to one preset.

## Listening and diagnostics

Use the following subheadings when relevant. Start from a symptom, then
give a likely control, the conditions under which it worked, measured
before/after values and a check that would rule it out.

### Amplitude and dynamics

Compare peak and RMS through the note. Separate output gain from changes
in the amp envelope or velocity response.

### Attacks and transients

Compare onset timing and strength. Check whether a change affects the
initial hit, the held sound or both.

### Pitch and tuning

Compare estimated pitch with the played note and check pitch confidence.
Distinguish tuning, pitch envelopes and modulation from tracking errors.

### Spectral balance (mel bands)

Identify which frequency regions differ and which source or filter changed
their balance at comparable levels.

### Brightness (centroid)

Track brightness through the note. Check whether highs increased or lows
fell away before attributing a centroid shift to the filter.

### Spectral flatness

Compare signed dB differences and absolute errors by attack, sustain and
release. Positive attempt-minus-reference means flatter. Check level in
quiet tails and identify which active path changed the texture.

### Spectral spread

Describe how widely energy is distributed in frequency, not stereo width.
Record whether changing the harmonic source or filter narrowed the gap.

### Spectral rolloff

Track the upper spectral edge in Hz. Compare with centroid to distinguish
a change in high-frequency extent from a redistribution of energy.

### Stereo image and phase

Use channel balance, side energy, correlation and mono loss to distinguish
panning from width. Note any register-specific differences.

## Common mistakes

Keep a disproven assumption only with its conditions and a better next test.
