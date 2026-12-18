import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { SqliteMcQuizStore } from "./mc-quiz-store.js";
import { resetListeningStores } from "./listening-reset.js";
import { loadSqlJs } from "./sqlite.js";

const roots: string[] = [];

async function tempDbPath(): Promise<string> {
  const root = await mkdtemp(join(process.cwd(), ".test-mc-quiz-"));
  roots.push(root);
  return join(root, "quiz-history.sqlite");
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("SqliteMcQuizStore", () => {
  it("creates sanitized questions, looks them up by subagentId, and grades right and wrong answers", async () => {
    const store = new SqliteMcQuizStore(await tempDbPath());

    const created = await store.createQuestion({
      program: "ear-training",
      topic: "kick vs tom",
      difficulty: "easy",
      whatItTests:
        "Tests distinguishing a low punchy kick from a pitched low tom in an unmasked 4-on-the-floor groove.",
      envSetup: "Placed 4-on-the-floor kick on C1 in slot 0",
      setupInstructions:
        "Listen to clip slot 0 on Drums without inspecting MIDI.",
      question: "Which drum sound plays on every quarter note?",
      choices: {
        A: "Kick",
        B: "Low Tom",
        C: "Snare",
        D: "Closed Hi-hat",
      },
      correctChoice: "A",
      ifWrongInstructions:
        "Inspect MIDI notes in slot 0 and compare C1 vs F1 spectral centroids.",
      appSessionId: "session-1",
      liveSetId: "set-1",
      subagentId: "subagent-1",
    });

    // Public payload must never leak private fields.
    expect(created).not.toHaveProperty("whatItTests");
    expect(created).not.toHaveProperty("envSetup");
    expect(created).not.toHaveProperty("correctChoice");
    expect(created).not.toHaveProperty("ifWrongInstructions");
    expect(created.difficulty).toBe("easy");

    const bySubagent = await store.getPublicQuestionBySubagentId("subagent-1");
    expect(bySubagent).toEqual(created);

    const wrongResult = await store.answerQuestion({
      questionId: created.questionId,
      choice: "B",
      reasoning: "Sounded pitched like a low tom",
    });
    expect(wrongResult).toEqual({
      questionId: created.questionId,
      program: "ear-training",
      topic: "kick vs tom",
      difficulty: "easy",
      isCorrect: false,
      selectedChoice: "B",
      correctChoice: "A",
      ifWrongInstructions:
        "Inspect MIDI notes in slot 0 and compare C1 vs F1 spectral centroids.",
    });

    // Second answer on the same question must be rejected.
    await expect(
      store.answerQuestion({ questionId: created.questionId, choice: "A" }),
    ).rejects.toThrow("already been answered");
  });

  it("omits remediation on correct answers and aggregates stats by program, topic, and difficulty", async () => {
    const store = new SqliteMcQuizStore(await tempDbPath());

    const q1 = await store.createQuestion({
      program: "ear-training",
      topic: "hi-hat syncopation",
      difficulty: "hard",
      whatItTests:
        "Tests identifying accented 16th-note hi-hat upbeats when masked by an overlapping snare.",
      envSetup: "Syncopated 16th hi-hats with overlapping snare",
      setupInstructions: "Listen to slot 1 on Drums.",
      question: "Where do the accented off-beat hi-hats land?",
      choices: {
        A: "Every downbeat",
        B: "16th-note upbeats on beats 2 and 4",
        C: "Triplets on beat 3",
        D: "No accents",
      },
      correctChoice: "B",
      ifWrongInstructions: "Read MIDI velocities in slot 1.",
      subagentId: "subagent-2",
    });

    const rightResult = await store.answerQuestion({
      questionId: q1.questionId,
      choice: "B",
    });
    expect(rightResult).toEqual({
      questionId: q1.questionId,
      program: "ear-training",
      topic: "hi-hat syncopation",
      difficulty: "hard",
      isCorrect: true,
      selectedChoice: "B",
    });
    expect(rightResult).not.toHaveProperty("ifWrongInstructions");

    await store.createQuestion({
      program: "ear-training",
      topic: "hi-hat syncopation",
      difficulty: "hard",
      whatItTests:
        "Tests separating clap vs rim transients on beat 4 under fast hi-hats.",
      envSetup: "Unanswered second hard question",
      setupInstructions: "Listen to slot 2.",
      question: "Which pad plays on beat 4?",
      choices: { A: "Kick", B: "Snare", C: "Clap", D: "Rim" },
      correctChoice: "C",
      ifWrongInstructions: "Inspect slot 2 MIDI.",
      subagentId: "subagent-3",
    });

    const stats = await store.queryStats({ program: "ear-training" });
    expect(stats).toEqual([
      {
        program: "ear-training",
        topic: "hi-hat syncopation",
        difficulty: "hard",
        total: 2,
        answered: 1,
        correct: 1,
        accuracy: 1,
      },
    ]);
  });

  it("rejects answering an unknown questionId", async () => {
    const store = new SqliteMcQuizStore(await tempDbPath());
    await expect(
      store.answerQuestion({ questionId: "missing-id", choice: "A" }),
    ).rejects.toThrow("Unknown MC quiz question");
  });

  it("lists prior questions by outcome and records models and retry links", async () => {
    const store = new SqliteMcQuizStore(await tempDbPath());
    const first = await store.createQuestion({
      program: "ear-training",
      topic: "hi-hat rhythm",
      difficulty: "medium",
      whatItTests:
        "Tests hearing 16th-note closed hi-hat density against an 8th-note distractor at moderate tempo.",
      envSetup: "16th-note closed hats",
      setupInstructions: "Listen to slot 0.",
      question: "What subdivision?",
      choices: { A: "Quarter", B: "Eighth", C: "Sixteenth", D: "Triplet" },
      correctChoice: "C",
      ifWrongInstructions: "Inspect MIDI notes.",
      quizzerModel: "claude-sonnet-4.6",
    });
    await store.answerQuestion({
      questionId: first.questionId,
      choice: "B",
      answererModel: "gpt-5.3-codex",
    });

    const retry = await store.createQuestion({
      program: "ear-training",
      topic: "hi-hat rhythm",
      difficulty: "medium",
      whatItTests:
        "Tests hearing 16th-note closed hi-hat density against an 8th-note distractor at moderate tempo.",
      envSetup: "16th-note closed hats",
      setupInstructions: "Listen to slot 0.",
      question: "What subdivision?",
      choices: { A: "Quarter", B: "Eighth", C: "Sixteenth", D: "Triplet" },
      correctChoice: "C",
      ifWrongInstructions: "Inspect MIDI notes.",
      retryOfQuestionId: first.questionId,
      quizzerModel: "claude-sonnet-4.6",
    });
    await store.answerQuestion({
      questionId: retry.questionId,
      choice: "C",
      answererModel: "gpt-5.3-codex",
    });

    const failed = await store.listQuestions({
      program: "ear-training",
      outcome: "failed",
    });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      questionId: first.questionId,
      whatItTests:
        "Tests hearing 16th-note closed hi-hat density against an 8th-note distractor at moderate tempo.",
      isCorrect: false,
      quizzerModel: "claude-sonnet-4.6",
      answererModel: "gpt-5.3-codex",
      retryOfQuestionId: null,
    });

    const all = await store.listQuestions({
      program: "ear-training",
      topic: "hi-hat",
      outcome: "all",
    });
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({
      questionId: retry.questionId,
      isCorrect: true,
      retryOfQuestionId: first.questionId,
      quizzerModel: "claude-sonnet-4.6",
      answererModel: "gpt-5.3-codex",
    });
  });

  it("migrates legacy difficulty CHECK constraint to accept adversarial difficulty", async () => {
    const dbPath = await tempDbPath();
    const SQL = await loadSqlJs();
    const legacy = new SQL.Database();
    legacy.exec(`
      CREATE TABLE mc_quiz_instances (
        id TEXT PRIMARY KEY,
        program TEXT NOT NULL,
        topic TEXT NOT NULL,
        difficulty TEXT NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
        env_setup TEXT NOT NULL,
        setup_instructions TEXT NOT NULL,
        question TEXT NOT NULL,
        choice_a TEXT NOT NULL,
        choice_b TEXT NOT NULL,
        choice_c TEXT NOT NULL,
        choice_d TEXT NOT NULL,
        correct_choice TEXT NOT NULL CHECK (correct_choice IN ('A', 'B', 'C', 'D')),
        if_wrong_instructions TEXT NOT NULL,
        selected_choice TEXT NULL,
        is_correct INTEGER NULL,
        reasoning TEXT NULL,
        app_session_id TEXT NULL,
        live_set_id TEXT NULL,
        subagent_id TEXT NULL,
        created_at TEXT NOT NULL,
        answered_at TEXT NULL
      );
      INSERT INTO mc_quiz_instances (
        id, program, topic, difficulty, env_setup, setup_instructions, question,
        choice_a, choice_b, choice_c, choice_d, correct_choice, if_wrong_instructions,
        created_at
      ) VALUES (
        'legacy-1', 'ear-training', '808 drum', 'easy', 'kick on 1', 'listen', 'what?',
        'Kick', 'Snare', 'Hat', 'Clap', 'A', 'read midi', '2026-01-01T00:00:00.000Z'
      );
    `);
    await writeFile(dbPath, legacy.export());
    legacy.close();
    await resetListeningStores(
      [{ kind: "quiz", path: dbPath }],
      async () => {},
    );

    const store = new SqliteMcQuizStore(dbPath);
    const created = await store.createQuestion({
      program: "ear-training",
      topic: "808 masked percussion",
      difficulty: "adversarial",
      whatItTests: "Tests frontier timbre separation under dense masking.",
      envSetup: "Claves masked by dense 16th hats",
      setupInstructions: "Listen to slot 0.",
      question: "Which transient cuts through on the and of 4?",
      choices: { A: "Claves", B: "Rim", C: "Cowbell", D: "Hi Conga" },
      correctChoice: "A",
      ifWrongInstructions: "Inspect MIDI notes.",
    });
    expect(created.difficulty).toBe("adversarial");

    const all = await store.listQuestions({ program: "ear-training" });
    expect(all.map((row) => row.questionId)).toEqual([
      created.questionId,
      "legacy-1",
    ]);
  });

  it("preserves training history and replays only original held-out questions in order", async () => {
    const path = await tempDbPath();
    const store = new SqliteMcQuizStore(path);
    const patch = (presetName: string) =>
      ({
        program: "patch",
        topic: "Operator",
        difficulty: "hard",
        whatItTests: "Filter modulation",
        envSetup: `Operator > ${presetName} (FileId_123)`,
        setupInstructions: "Listen to track 0.",
        ifWrongInstructions: "None",
        targetSpec: {
          presetName,
          referenceTrackIndex: 0,
          referenceClipSlotIndex: 0,
          workspaceTrackIndex: 1,
          workspaceClipSlotIndex: 0,
        },
      }) as const;
    const training = await store.createRecreationChallenge(patch("Brass.adv"));
    const SQL = await loadSqlJs();
    const db = new SQL.Database(await readFile(path));
    db.run("ALTER TABLE recreation_quiz_instances DROP COLUMN phase");
    db.run(
      "UPDATE recreation_quiz_instances SET target_spec_json = json_remove(target_spec_json, '$.presetName')",
    );
    await writeFile(path, db.export());
    db.close();
    expect(
      await store.getRecreationChallenge(training.challengeId),
    ).toMatchObject({ phase: "train" });
    const val = { phase: "val", validationRound: 1 } as const;
    await expect(
      store.createRecreationChallenge({
        ...patch("Bell.adv"),
        ...val,
        validationRound: 2,
      }),
    ).rejects.toThrow(/original/);
    await expect(
      store.createRecreationChallenge({ ...patch("BRASS.adv"), ...val }),
    ).rejects.toThrow(/reserved/);
    const first = await store.createRecreationChallenge({
      ...patch("Bass.adv"),
      ...val,
    });
    await expect(
      store.createRecreationChallenge({
        ...patch("bass.adv"),
        difficulty: "easy",
      }),
    ).rejects.toThrow(/reserved/);
    await expect(
      store.createRecreationChallenge({ ...patch("Bell.adv"), ...val }),
    ).rejects.toThrow(/original/);
    await expect(
      store.createRecreationChallenge({
        ...patch("Bell.adv"),
        retryOfQuestionId: first.challengeId,
      }),
    ).rejects.toThrow(/same phase/);
    const replay = await store.createRecreationChallenge({
      ...patch("Bass.adv"),
      ...val,
      retryOfQuestionId: first.challengeId,
    });
    await store.recordRecreationGrade({
      challengeId: replay.challengeId,
      score: 0.8,
      isPassed: false,
      gradeDetailsJson: "{}",
    });
    const second = await store.createRecreationChallenge({
      ...patch("Bell.adv"),
      ...val,
      validationRound: 2,
    });
    const reopened = new SqliteMcQuizStore(path);
    const lookup = {
      ...val,
      program: "patch",
      topic: "operator",
      difficulty: "hard",
    } as const;
    expect(await reopened.listRecreationChallenges(lookup)).toMatchObject([
      { challengeId: first.challengeId },
    ]);
    expect(
      await reopened.listRecreationChallenges({
        ...lookup,
        validationRound: 2,
      }),
    ).toMatchObject([{ challengeId: second.challengeId }]);
    expect(
      await reopened.listRecreationChallenges({ ...lookup, topic: "opera" }),
    ).toEqual([]);
    expect(
      await reopened.listRecreationChallenges({
        phase: "val",
        outcome: "failed",
      }),
    ).toMatchObject([{ challengeId: replay.challengeId, score: 0.8 }]);
    expect(await reopened.listRecreationChallenges({})).toMatchObject([
      { challengeId: training.challengeId },
    ]);
  });

  it("creates, retrieves sanitized payloads, grades once, and filters recreation challenges", async () => {
    const store = new SqliteMcQuizStore(await tempDbPath());

    const created = await store.createRecreationChallenge({
      program: "listening",
      topic: "808-drums",
      difficulty: "hard",
      whatItTests: "Full 2-bar groove transcription with crash masking.",
      envSetup: "Kick on 1/3, snare on 2/4, crash on bar 2 beat 1.",
      setupInstructions:
        "Listen to Ref 1 (slot 0) and recreate in Attempt 1 (slot 1).",
      targetSpec: {
        referenceTrackIndex: 0,
        referenceClipSlotIndex: 0,
        workspaceTrackIndex: 0,
        workspaceClipSlotIndex: 1,
        timingToleranceBeats: 0.05,
      },
      ifWrongInstructions: "Compare missing/extra notes against audio metrics.",
      subagentId: "sub-rec-1",
      appSessionId: "sess-1",
      quizzerModel: "claude-sonnet-4.6",
    });

    expect(created.passThreshold).toBe(0.9);
    expect(created).not.toHaveProperty("envSetup");
    expect(created).not.toHaveProperty("targetSpec");
    expect(created).not.toHaveProperty("ifWrongInstructions");

    const bySubagent =
      await store.getPublicRecreationChallengeBySubagentId("sub-rec-1");
    expect(bySubagent).toEqual(created);

    const graded = await store.recordRecreationGrade({
      challengeId: created.challengeId,
      score: 0.72,
      isPassed: false,
      gradeDetailsJson: JSON.stringify({ matchedCount: 18 }),
      reasoning: "Transcribed main groove, missed quiet hats.",
      answererModel: "gpt-5.3-codex",
    });
    expect(graded.score).toBe(0.72);
    expect(graded.isPassed).toBe(false);
    expect(graded.gradedAt).not.toBeNull();

    await expect(
      store.recordRecreationGrade({
        challengeId: created.challengeId,
        score: 1,
        isPassed: true,
        gradeDetailsJson: "{}",
      }),
    ).rejects.toThrow(/already been graded/i);

    const retry = await store.createRecreationChallenge({
      program: "patch",
      topic: "analog-bass",
      difficulty: "medium",
      whatItTests: "Recreate warm low-pass filtered bass patch.",
      envSetup: "Loaded Analog preset Warm Sub.",
      setupInstructions: "Listen to track 0 and match on track 1.",
      targetSpec: {
        presetName: "Warm Sub.adv",
        referenceTrackIndex: 0,
        referenceClipSlotIndex: 0,
        workspaceTrackIndex: 1,
        workspaceClipSlotIndex: 0,
        referenceDeviceIndex: 0,
        workspaceDeviceIndex: 0,
      },
      ifWrongInstructions: "Compare filter cutoff and resonance diffs.",
      retryOfQuestionId: created.challengeId,
    });
    expect(retry.passThreshold).toBe(0.71);

    const failedListening = await store.listRecreationChallenges({
      program: "listening",
      outcome: "failed",
    });
    expect(failedListening.map((r) => r.challengeId)).toEqual([
      created.challengeId,
    ]);

    const ungradedPatch = await store.listRecreationChallenges({
      program: "patch",
      outcome: "ungraded",
    });
    expect(ungradedPatch.map((r) => r.challengeId)).toEqual([
      retry.challengeId,
    ]);
  });
});
