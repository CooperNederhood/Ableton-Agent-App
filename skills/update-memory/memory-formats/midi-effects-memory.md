# MIDI effect memory

Use the effect name as the topic title and keep the normal memory frontmatter.
Include only supported headings. Describe the input as a reusable playing
condition, not the original note sequence.

## Effect overview

Explain what the device transforms or generates, its position in the MIDI
chain and what reaches the instrument. Note dependencies on held notes,
chords, transport, tempo or key.

## Parameters and interactions

Group controls by transformation. Use Live's names and units. Describe the
tested input, mode, range, boundaries and interactions with adjacent devices.
Separate deterministic rules from random or probability-dependent behavior.

## Common patching patterns

Use a subheading per musical goal. Describe how to play into the device,
the order of effects, the controls to adjust and the expected note behavior.

## Listening and diagnostics

Prefer observed output MIDI when available. The source clip describes the
input, not the processed events. If only audio is available, say what was
heard or measured and what remains inferred. Keep the downstream instrument
fixed and compare the same input with and without the effect.

### Pitch, intervals and voicing

Check transposition, range limits, chord spacing and duplicated notes.
Audio pitch with low confidence or multiple voices cannot establish exact
output notes.

### Timing and rhythm

Compare onset spacing, subdivision, sync and retrigger behavior. Separate
MIDI timing from the downstream instrument's attack.

### Duration and articulation

Check gate length, overlap, rests and note-off behavior. A long audio tail
alone is not evidence of a held note.

### Velocity and dynamics

Compare velocity ranges and accents. Distinguish changes in MIDI velocity
from the instrument's velocity-to-level or velocity-to-timbre mapping.

### Variation and probability

Repeat unchanged inputs. Record the number of trials and observed range
or frequency rather than turning one random outcome into a rule.

## Common mistakes

Keep a failed prediction when it distinguishes device behavior from input
material, chain order or the instrument's response.
