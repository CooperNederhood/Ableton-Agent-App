---
name: update-memory
description: Save durable facts, preferences, and decisions to scoped memory when the user asks you to remember something or important context should outlive this session.
argument-hint: "[what to remember] [--scope system|profile|project|live-set|session]"
---

# Update memory

Memory is a small wiki of Markdown topic files in each scope. The app shows
every scope's `INDEX.md` in your system message and generates it from each
topic's frontmatter `description`. Keep the index concise; put the evidence
and practical guidance in the topic itself.

Wait for this skill to return the open draft and its workspace folder before
reading files. Do not open the draft and search it in parallel. It holds
copies of the memory as `memory/{scope}/{topic}.md`. Use `view`, `glob`, and
the available search tool to read it. Use absolute paths in the returned
workspace. Only the listed writable scopes may be changed; their folders exist.

## Scopes

- **System:** knowledge that transfers across Live Sets, including device
  behavior under specific conditions, Live quirks and hardware setup.
- **Profile:** a unified artistic aesthetic across many tracks. For example,
  genres, taste, workflow habits, and signature sounds.
- **Project:** one Ableton project, often a single musical track. For example,
  key, tempo, references, stems, and creative goals.
- **Live Set:** one version or arrangement of that track. For example, its
  arrangement plan, track roles, and outstanding to-dos.
- **Session:** this working session only. For example, current experiments and
  in-progress decisions.

If the request contains a scope, every topic must use that scope.

## What makes a useful lesson

**Generalize the decision, not the evidence.** Write for someone working on
a different sound who needs to recognize the same problem. For each distinct
finding from listening or an experiment, keep what changes their next move:

- **When to use it:** the audible cue, the measured signature and any device,
  routing or playing conditions that matter.
- **What changed:** the controls moved and the before/after response. Keep
  useful values, units and timing (attack versus sustain, for example) as
  observations under those conditions, not universal settings.
- **What to try and verify:** which control or diagnostic to try first, what
  to listen for or measure, and what result would point elsewhere.

Separate observation from explanation. If several controls changed together,
attribute the result to the combination. Keep a failed prediction when it
rules out a tempting approach. Don't invent measurements or claim a cause
you didn't isolate.

For example, instead of "Use the filter envelope to shape brightness":

> **Bright opening, dark sustain in Operator.** With Morph at its low-pass
> endpoint, 12 dB slope and 146 Hz cutoff, raising envelope amount from 15%
> to 81%, initial level from 0% to 100% and decay slope from 16% to 100%
> while lengthening decay from 1.66 to 5.33 s raised attack centroid from
> 59 to 1,599 Hz but late centroid only from 69 to 205 Hz. Don't infer how
> long the sound stays bright from decay time alone. If the body is right
> but the attack is dull, test envelope amount before opening the cutoff.
> Compare attack and late centroid separately. The combined change did not
> isolate the effect of amount alone.

Use this level of detail only where supported, not these example settings
as defaults. Ordinary preferences and decisions need no experiment.

## Procedure

1. **Decide what to remember.** Use the request. With no request, reflect on
   this session. For history beyond the conversation, use `set_sql_search`
   over the `agent_history_*` and `set_history_*` views, bounded by the app
   session ID and Live Set ID. Skip transient chatter and anything already
   recorded.
2. **Choose the scope** for each item using the guide above. For device
   knowledge, `view` only the matching read-only guide under
   `{workspace}/skills/update-memory/memory-formats/`:
   - Instrument: `instrument-memory.md`
   - Audio effect: `audio-effects-memory.md`
   - MIDI effect: `midi-effects-memory.md`

   Skip the guides for unrelated memory. Use their headings only where you
   have evidence. Improve the relevant section of an existing topic rather
   than rewriting it or adding a log entry. Keep each finding in one place;
   point to that heading from other sections when useful.

3. **Check existing memory.** `glob` the workspace's `memory/` folder, then
   `view` each topic you might change.
   - Add the item to the existing general topic it belongs to, under the right
     heading.
   - Replace a fact that is outdated or contradicted; do not keep both.
   - Create a topic only when no existing theme fits. Name it for the broad
     theme, not the single fact.
4. **Consolidate.** Merge related topics into a more general one, for example
   `kick-tuning` and `bass-sidechain` into `low-end-mixing`, then delete the
   old files by emptying them. Keep each scope under 20 topics;
   merge before adding when it nears the limit.
5. **Write** each topic with the available native editor at
   `{workspace}/memory/{scope}/{topic}.md`:

   - With `apply_patch`, use `Update File` for an existing topic or `Add File`
     for a new one.
   - With `edit` and `create`, call `edit({ path, old_str, new_str })` with
     unique, exact lines from `view` or use `create` for a new topic.

   Call the tool directly, never through Bash. If neither editor is available,
   report the missing tool separately from a denied write.

   ```markdown
   ---
   name: low-end-mixing
   description: Kick and bass tuning, sidechain depth, and sub mono habits.
   ---

   # Low-end mixing

   - Tune the kick to the track key before balancing bass.
   ```

   `name` is a lowercase hyphenated topic name matching the file. Keep
   `description` to one line, widen it when the topic's coverage grows, and
   never write `INDEX.md` yourself. Never write secrets or raw audio.

   - **Merge duplicates, not distinct findings.** Use separate headings or a
     small table when helpful. A new boundary condition, counterexample or
     measured response can improve an existing topic even if the general
     principle is familiar. Skip repetitions, not useful evidence.
   - **Remove test identifiers, not technical detail.** Omit the preset name,
     exact note sequence, beat positions, answer choices and scoring tactics.
   - **No meta-references.** Never refer to the quiz, test, question, session,
     or mistake that surfaced it — write "Do bar when y", not "On this test I
     mistook x for y, so do bar instead." Cite provenance IDs such as Live Set
     or turn IDs only when needed for Project, Live Set, or Session scope.

6. **Review and submit.** For experimental lessons, ask: could I have written
   this before listening? If so, restore the observation that changed my
   recommendation. Call `submit_artifact_draft({ summary })` and wait for
   the result, even with memory auto-approval. Only `Published` confirms a
   save. If changes are requested, revise and resubmit. If blocked, report
   the actual failed step and preserve the proposed lesson in your reply.
