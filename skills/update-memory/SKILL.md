---
name: update-memory
description: Save durable facts, preferences, and decisions to scoped memory when the user asks you to remember something or important context should outlive this session.
argument-hint: "[what to remember] [--scope system|profile|project|live-set|session]"
---

# Update memory

Memory is a small wiki of Markdown topic files in each scope. The app shows
every scope's `INDEX.md` in your system message, generates `INDEX.md` from each
topic's frontmatter `description`, and saves nothing until the user approves
your draft in the review pane.

Loading this skill opens a draft and names a workspace folder. It holds
copies of the memory as `memory/{scope}/{topic}.md`. Use `view`, `glob`, and
`grep` to read it and `create` and `edit` to change it, always with absolute
paths inside the workspace. Only the scopes the draft lists are writable.
Their `memory/{scope}/` folders already exist, so never run `mkdir`.

## Scopes

- **System:** always true for all of Ableton Live. For example, Live
  behaviours, device quirks, and the app or hardware setup.
- **Profile:** a unified artistic aesthetic across many tracks. For example,
  genres, taste, workflow habits, and signature sounds.
- **Project:** one Ableton project, often a single musical track. For example,
  key, tempo, references, stems, and creative goals.
- **Live Set:** one version or arrangement of that track. For example, its
  arrangement plan, track roles, and outstanding to-dos.
- **Session:** this working session only. For example, current experiments and
  in-progress decisions.

If the request contains a scope, every topic must use that scope.

## Procedure

1. **Decide what to remember.** Use the request. With no request, reflect on
   this session. For history beyond the conversation, use `set_sql_search`
   over the `agent_history_*` and `set_history_*` views, bounded by the app
   session ID and Live Set ID. Skip transient chatter and anything already
   recorded.
2. **Choose the scope** for each item using the guide above.
3. **Check existing memory.** `glob` the workspace's `memory/` folder, then
   `view` each topic you might change.
   - Add the item to the existing general topic it belongs to, under the right
     heading.
   - Replace a fact that is outdated or contradicted; do not keep both.
   - Create a topic only when no existing theme fits. Name it for the broad
     theme, not the single fact.
4. **Consolidate.** Merge related topics into a more general one, for example
   `kick-tuning` and `bass-sidechain` into `low-end-mixing`, then delete the
   old files with `rm` (or empty them). Keep each scope under 20 topics;
   merge before adding when it nears the limit.
5. **Write** each topic with `create` or `edit` at
   `{workspace}/memory/{scope}/{topic}.md`:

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

   Write timeless, standalone, **generally useful** knowledge: what is true,
   what to do, and what not to do on any future Live Set.
   - **Generalize, don't overfit.** Capture transferable musical, acoustic, or
     device principles (e.g., how a voice reads in mel bands or how a synth
     parameter shapes timbre). Never encode a single test case's note sequence,
     beat positions, preset name, elimination/multiple-choice tactics, or
     grading/scoring heuristics.
   - **Distill, don't pile on.** If the underlying principle is already in
     memory, refine or tighten the existing bullet instead of appending another
     example — or skip the update if nothing genuinely new and general was
     learned.
   - **No meta-references.** Never refer to the quiz, test, question, session,
     or mistake that surfaced it — write "Do bar when y", not "On this test I
     mistook x for y, so do bar instead." Cite provenance IDs such as Live Set
     or turn IDs only when needed for Project, Live Set, or Session scope.

6. **Submit** with `submit_artifact_draft({ summary })`. List what you added,
   replaced, merged, and deleted. If the user requests changes, edit the
   workspace files and submit again.
