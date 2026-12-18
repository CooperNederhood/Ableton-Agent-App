import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { BindParams, Database, ParamsObject } from "sql.js";

import {
  acquireDatabaseLock,
  LISTENING_STORE_VERSION,
  loadSqlJs,
  publishDatabase,
  releaseDatabaseLock,
} from "./sqlite.js";

export const MC_QUIZ_CHOICES = ["A", "B", "C", "D"] as const;
export type McQuizChoice = (typeof MC_QUIZ_CHOICES)[number];

export const MC_QUIZ_DIFFICULTIES = [
  "easy",
  "medium",
  "hard",
  "adversarial",
] as const;
export type McQuizDifficulty = (typeof MC_QUIZ_DIFFICULTIES)[number];

export const MC_QUIZ_HISTORY_OUTCOMES = [
  "all",
  "failed",
  "correct",
  "unanswered",
] as const;
export type McQuizHistoryOutcome = (typeof MC_QUIZ_HISTORY_OUTCOMES)[number];

export const RECREATION_QUIZ_PROGRAMS = [
  "listening",
  "patch",
  "effect",
] as const;
export type RecreationQuizProgram = (typeof RECREATION_QUIZ_PROGRAMS)[number];
export type RecreationPhase = "train" | "val";

export const RECREATION_QUIZ_HISTORY_OUTCOMES = [
  "all",
  "failed",
  "passed",
  "ungraded",
] as const;
export type RecreationQuizHistoryOutcome =
  (typeof RECREATION_QUIZ_HISTORY_OUTCOMES)[number];

export const DEFAULT_RECREATION_PASS_THRESHOLDS: Record<
  McQuizDifficulty,
  number
> = {
  easy: 0.7,
  medium: 0.8,
  hard: 0.9,
  adversarial: 0.9,
};

export const AUDIO_PASS_THRESHOLDS: Record<McQuizDifficulty, number> = {
  easy: 0.61,
  medium: 0.71,
  hard: 0.81,
  adversarial: 0.9,
};

export interface RecreationTargetSpec {
  readonly presetName?: string;
  readonly referenceTrackIndex: number;
  readonly referenceClipSlotIndex: number;
  readonly workspaceTrackIndex: number;
  readonly workspaceClipSlotIndex: number;
  readonly referenceDeviceIndex?: number;
  readonly workspaceDeviceIndex?: number;
  readonly timingToleranceBeats?: number;
  readonly velocityTolerance?: number;
  readonly passThreshold?: number;
}

export interface CreateRecreationChallengeInput {
  readonly phase?: RecreationPhase;
  readonly validationRound?: number;
  readonly program: RecreationQuizProgram;
  readonly topic: string;
  readonly difficulty: McQuizDifficulty;
  readonly whatItTests: string;
  readonly envSetup: string;
  readonly setupInstructions: string;
  readonly targetSpec: RecreationTargetSpec;
  readonly ifWrongInstructions: string;
  readonly retryOfQuestionId?: string;
  readonly quizzerModel?: string;
  readonly appSessionId?: string;
  readonly liveSetId?: string;
  readonly subagentId?: string;
}

export interface RecreationPublicChallenge {
  readonly phase: RecreationPhase;
  readonly challengeId: string;
  readonly program: RecreationQuizProgram;
  readonly topic: string;
  readonly difficulty: McQuizDifficulty;
  readonly passThreshold: number;
  readonly setupInstructions: string;
  readonly createdAt: string;
}

export interface RecreationChallengeRecord extends RecreationPublicChallenge {
  readonly whatItTests: string;
  readonly envSetup: string;
  readonly targetSpec: RecreationTargetSpec;
  readonly ifWrongInstructions: string;
  readonly score: number | null;
  readonly isPassed: boolean | null;
  readonly gradeDetailsJson: string | null;
  readonly reasoning: string | null;
  readonly retryOfQuestionId: string | null;
  readonly quizzerModel: string | null;
  readonly answererModel: string | null;
  readonly appSessionId: string | null;
  readonly liveSetId: string | null;
  readonly subagentId: string | null;
  readonly gradedAt: string | null;
}

export interface RecordRecreationGradeInput {
  readonly challengeId: string;
  readonly score: number;
  readonly isPassed: boolean;
  readonly gradeDetailsJson: string;
  readonly reasoning?: string;
  readonly answererModel?: string;
}

export interface RecreationHistoryFilter {
  readonly phase?: RecreationPhase;
  readonly validationRound?: number;
  readonly program?: RecreationQuizProgram;
  readonly topic?: string;
  readonly difficulty?: McQuizDifficulty;
  readonly outcome?: RecreationQuizHistoryOutcome;
  readonly limit?: number;
}

export interface McQuizChoices {
  readonly A: string;
  readonly B: string;
  readonly C: string;
  readonly D: string;
}

export interface CreateMcQuizInput {
  readonly program: string;
  readonly topic: string;
  readonly difficulty: McQuizDifficulty;
  readonly whatItTests: string;
  readonly envSetup: string;
  readonly setupInstructions: string;
  readonly question: string;
  readonly choices: McQuizChoices;
  readonly correctChoice: McQuizChoice;
  readonly ifWrongInstructions: string;
  readonly retryOfQuestionId?: string;
  readonly quizzerModel?: string;
  readonly appSessionId?: string;
  readonly liveSetId?: string;
  readonly subagentId?: string;
}

export interface McQuizPublicQuestion {
  readonly questionId: string;
  readonly program: string;
  readonly topic: string;
  readonly difficulty: McQuizDifficulty;
  readonly setupInstructions: string;
  readonly question: string;
  readonly choices: McQuizChoices;
  readonly createdAt: string;
}

export interface AnswerMcQuizInput {
  readonly questionId: string;
  readonly choice: McQuizChoice;
  readonly reasoning?: string;
  readonly answererModel?: string;
}

export type AnswerMcQuizResult =
  | {
      readonly questionId: string;
      readonly program: string;
      readonly topic: string;
      readonly difficulty: McQuizDifficulty;
      readonly isCorrect: true;
      readonly selectedChoice: McQuizChoice;
    }
  | {
      readonly questionId: string;
      readonly program: string;
      readonly topic: string;
      readonly difficulty: McQuizDifficulty;
      readonly isCorrect: false;
      readonly selectedChoice: McQuizChoice;
      readonly correctChoice: McQuizChoice;
      readonly ifWrongInstructions: string;
    };

export interface McQuizStatsFilter {
  readonly program?: string;
  readonly topic?: string;
  readonly difficulty?: McQuizDifficulty;
}

export interface McQuizStatsRow {
  readonly program: string;
  readonly topic: string;
  readonly difficulty: McQuizDifficulty;
  readonly total: number;
  readonly answered: number;
  readonly correct: number;
  readonly accuracy: number | null;
}

export interface McQuizHistoryFilter {
  readonly program?: string;
  readonly topic?: string;
  readonly difficulty?: McQuizDifficulty;
  readonly outcome?: McQuizHistoryOutcome;
  readonly limit?: number;
}

export interface McQuizHistoryEntry {
  readonly questionId: string;
  readonly program: string;
  readonly topic: string;
  readonly difficulty: McQuizDifficulty;
  readonly whatItTests: string;
  readonly envSetup: string;
  readonly setupInstructions: string;
  readonly question: string;
  readonly choices: McQuizChoices;
  readonly correctChoice: McQuizChoice;
  readonly ifWrongInstructions: string;
  readonly selectedChoice: McQuizChoice | null;
  readonly isCorrect: boolean | null;
  readonly retryOfQuestionId: string | null;
  readonly quizzerModel: string | null;
  readonly answererModel: string | null;
  readonly createdAt: string;
  readonly answeredAt: string | null;
}

export interface McQuizStore {
  createQuestion(input: CreateMcQuizInput): Promise<McQuizPublicQuestion>;
  getPublicQuestion(
    questionId: string,
  ): Promise<McQuizPublicQuestion | undefined>;
  getPublicQuestionBySubagentId(
    subagentId: string,
  ): Promise<McQuizPublicQuestion | undefined>;
  answerQuestion(input: AnswerMcQuizInput): Promise<AnswerMcQuizResult>;
  listQuestions(filter?: McQuizHistoryFilter): Promise<McQuizHistoryEntry[]>;
  queryStats(filter?: McQuizStatsFilter): Promise<McQuizStatsRow[]>;
  createRecreationChallenge(
    input: CreateRecreationChallengeInput,
  ): Promise<RecreationPublicChallenge>;
  getRecreationChallenge(
    challengeId: string,
  ): Promise<RecreationChallengeRecord | undefined>;
  getPublicRecreationChallengeBySubagentId(
    subagentId: string,
  ): Promise<RecreationPublicChallenge | undefined>;
  recordRecreationGrade(
    input: RecordRecreationGradeInput,
  ): Promise<RecreationChallengeRecord>;
  listRecreationChallenges(
    filter?: RecreationHistoryFilter,
  ): Promise<RecreationChallengeRecord[]>;
}

const MC_QUIZ_TABLE_COLUMNS = `
  id TEXT PRIMARY KEY,
  program TEXT NOT NULL,
  topic TEXT NOT NULL,
  difficulty TEXT NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard', 'adversarial')),
  what_it_tests TEXT NOT NULL DEFAULT '',
  env_setup TEXT NOT NULL,
  setup_instructions TEXT NOT NULL,
  question TEXT NOT NULL,
  choice_a TEXT NOT NULL,
  choice_b TEXT NOT NULL,
  choice_c TEXT NOT NULL,
  choice_d TEXT NOT NULL,
  correct_choice TEXT NOT NULL CHECK (correct_choice IN ('A', 'B', 'C', 'D')),
  if_wrong_instructions TEXT NOT NULL,
  selected_choice TEXT NULL CHECK (selected_choice IN ('A', 'B', 'C', 'D')),
  is_correct INTEGER NULL CHECK (is_correct IN (0, 1)),
  reasoning TEXT NULL,
  retry_of_question_id TEXT NULL,
  quizzer_model TEXT NULL,
  answerer_model TEXT NULL,
  app_session_id TEXT NULL,
  live_set_id TEXT NULL,
  subagent_id TEXT NULL,
  created_at TEXT NOT NULL,
  answered_at TEXT NULL
`;

const RECREATION_QUIZ_TABLE_COLUMNS = `
  id TEXT PRIMARY KEY,
  phase TEXT NOT NULL DEFAULT 'train' CHECK (phase IN ('train', 'val')),
  program TEXT NOT NULL CHECK (program IN ('listening', 'patch', 'effect')),
  topic TEXT NOT NULL,
  difficulty TEXT NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard', 'adversarial')),
  what_it_tests TEXT NOT NULL DEFAULT '',
  env_setup TEXT NOT NULL,
  setup_instructions TEXT NOT NULL,
  target_spec_json TEXT NOT NULL,
  pass_threshold REAL NOT NULL,
  if_wrong_instructions TEXT NOT NULL,
  score REAL NULL,
  is_passed INTEGER NULL CHECK (is_passed IN (0, 1)),
  grade_details_json TEXT NULL,
  reasoning TEXT NULL,
  retry_of_question_id TEXT NULL,
  quizzer_model TEXT NULL,
  answerer_model TEXT NULL,
  app_session_id TEXT NULL,
  live_set_id TEXT NULL,
  subagent_id TEXT NULL,
  created_at TEXT NOT NULL,
  graded_at TEXT NULL
`;

const INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_mc_quiz_subagent_created
  ON mc_quiz_instances (subagent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mc_quiz_program_topic_difficulty
  ON mc_quiz_instances (program, topic, difficulty);
CREATE INDEX IF NOT EXISTS idx_recreation_quiz_subagent_created
  ON recreation_quiz_instances (subagent_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recreation_quiz_program_topic_difficulty
  ON recreation_quiz_instances (program, topic, difficulty);
`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mc_quiz_instances (${MC_QUIZ_TABLE_COLUMNS});
CREATE TABLE IF NOT EXISTS recreation_quiz_instances (${RECREATION_QUIZ_TABLE_COLUMNS});
${INDEXES_SQL}
`;

function selectRows(
  database: Database,
  sql: string,
  parameters: BindParams = [],
): ParamsObject[] {
  const statement = database.prepare(sql);
  try {
    statement.bind(parameters);
    const rows: ParamsObject[] = [];
    while (statement.step()) {
      rows.push(statement.getAsObject());
    }
    return rows;
  } finally {
    statement.free();
  }
}

function selectRow(
  database: Database,
  sql: string,
  parameters: BindParams = [],
): ParamsObject | undefined {
  return selectRows(database, sql, parameters)[0];
}

function toPublicQuestion(row: ParamsObject): McQuizPublicQuestion {
  return {
    questionId: String(row.id),
    program: String(row.program),
    topic: String(row.topic),
    difficulty: String(row.difficulty) as McQuizDifficulty,
    setupInstructions: String(row.setup_instructions),
    question: String(row.question),
    choices: {
      A: String(row.choice_a),
      B: String(row.choice_b),
      C: String(row.choice_c),
      D: String(row.choice_d),
    },
    createdAt: String(row.created_at),
  };
}

function toPublicRecreationChallenge(
  row: ParamsObject,
): RecreationPublicChallenge {
  return {
    phase: row.phase === "val" ? "val" : "train",
    challengeId: String(row.id),
    program: String(row.program) as RecreationQuizProgram,
    topic: String(row.topic),
    difficulty: String(row.difficulty) as McQuizDifficulty,
    passThreshold: Number(row.pass_threshold),
    setupInstructions: String(row.setup_instructions),
    createdAt: String(row.created_at),
  };
}

function toRecreationChallengeRecord(
  row: ParamsObject,
): RecreationChallengeRecord {
  const nullableString = (value: unknown): string | null =>
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : null;
  return {
    ...toPublicRecreationChallenge(row),
    whatItTests: String(row.what_it_tests ?? ""),
    envSetup: String(row.env_setup),
    targetSpec: JSON.parse(
      String(row.target_spec_json),
    ) as RecreationTargetSpec,
    ifWrongInstructions: String(row.if_wrong_instructions),
    score:
      row.score === null || row.score === undefined ? null : Number(row.score),
    isPassed:
      row.is_passed === null || row.is_passed === undefined
        ? null
        : Number(row.is_passed) === 1,
    gradeDetailsJson: nullableString(row.grade_details_json),
    reasoning: nullableString(row.reasoning),
    retryOfQuestionId: nullableString(row.retry_of_question_id),
    quizzerModel: nullableString(row.quizzer_model),
    answererModel: nullableString(row.answerer_model),
    appSessionId: nullableString(row.app_session_id),
    liveSetId: nullableString(row.live_set_id),
    subagentId: nullableString(row.subagent_id),
    gradedAt: nullableString(row.graded_at),
  };
}

function validationQuestion(
  database: Database,
  filter: RecreationHistoryFilter,
) {
  const { program, topic, difficulty, validationRound } = filter;
  if (
    !program ||
    !topic ||
    !difficulty ||
    filter.phase !== "val" ||
    !validationRound ||
    !Number.isSafeInteger(validationRound) ||
    validationRound < 1
  )
    throw new Error(
      "Validation round lookup requires phase val, program, topic, difficulty and a positive round.",
    );
  const row = selectRow(
    database,
    `SELECT * FROM recreation_quiz_instances WHERE phase = 'val'
     AND program = ? AND lower(topic) = lower(?) AND difficulty = ?
     AND retry_of_question_id IS NULL ORDER BY rowid LIMIT 1 OFFSET ?`,
    [program, topic, difficulty, validationRound - 1],
  );
  return row ? toRecreationChallengeRecord(row) : undefined;
}

export function prepareQuizReset(database: Database) {
  if (
    !selectRow(
      database,
      "SELECT name FROM sqlite_master WHERE type='table' AND name='mc_quiz_instances'",
    )
  )
    throw new Error("Unrecognized quiz store");
  const hasChallenges = selectRow(
    database,
    "SELECT name FROM sqlite_master WHERE type='table' AND name='recreation_quiz_instances'",
  );
  if (!hasChallenges) return { counts: { challenges: 0 }, prune() {} };
  // Both phases and every retry carry their own program. Do not follow
  // cross-program references into MIDI/listening history.
  const obsolete =
    "FROM recreation_quiz_instances WHERE program IN ('patch', 'effect')";
  return {
    counts: {
      challenges: Number(
        selectRow(database, `SELECT count(*) AS n ${obsolete}`)?.n,
      ),
    },
    prune() {
      database.run(`DELETE ${obsolete}`);
    },
  };
}

export class SqliteMcQuizStore implements McQuizStore {
  readonly #filePath: string;
  #queue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.#filePath = resolve(filePath);
  }

  get filePath(): string {
    return this.#filePath;
  }

  #serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(operation, operation);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #openDatabase(): Promise<Database> {
    const SQL = await loadSqlJs();
    let bytes: Uint8Array | undefined;
    try {
      bytes = new Uint8Array(await readFile(this.#filePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    const database = bytes ? new SQL.Database(bytes) : new SQL.Database();
    if (!bytes)
      database.run(`PRAGMA user_version = ${LISTENING_STORE_VERSION.quiz}`);
    else if (
      Number(selectRow(database, "PRAGMA user_version")?.user_version) !==
      LISTENING_STORE_VERSION.quiz
    ) {
      database.close();
      throw new Error(
        `Quiz store requires a listening reset or newer application: ${this.#filePath}`,
      );
    }
    database.exec(SCHEMA_SQL);
    if (
      !selectRow(
        database,
        "SELECT name FROM pragma_table_info('recreation_quiz_instances') WHERE name = 'phase'",
      )
    ) {
      database.exec(
        "ALTER TABLE recreation_quiz_instances ADD COLUMN phase TEXT NOT NULL DEFAULT 'train' CHECK (phase IN ('train', 'val'))",
      );
    }
    const existingColumns = new Set(
      selectRows(database, "PRAGMA table_info(mc_quiz_instances)").map((row) =>
        String(row.name),
      ),
    );
    for (const [column, definition] of [
      ["what_it_tests", "TEXT NOT NULL DEFAULT ''"],
      ["retry_of_question_id", "TEXT NULL"],
      ["quizzer_model", "TEXT NULL"],
      ["answerer_model", "TEXT NULL"],
    ] as const) {
      if (!existingColumns.has(column)) {
        database.exec(
          `ALTER TABLE mc_quiz_instances ADD COLUMN ${column} ${definition};`,
        );
      }
    }
    const tableSqlRow = selectRow(
      database,
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mc_quiz_instances'",
    );
    const tableSql = String(tableSqlRow?.sql ?? "");
    if (!tableSql.includes("'adversarial'")) {
      const columnList =
        "id, program, topic, difficulty, what_it_tests, env_setup, setup_instructions, question, choice_a, choice_b, choice_c, choice_d, correct_choice, if_wrong_instructions, selected_choice, is_correct, reasoning, retry_of_question_id, quizzer_model, answerer_model, app_session_id, live_set_id, subagent_id, created_at, answered_at";
      database.exec(`
        BEGIN TRANSACTION;
        CREATE TABLE mc_quiz_instances_v2 (${MC_QUIZ_TABLE_COLUMNS});
        INSERT INTO mc_quiz_instances_v2 (${columnList})
        SELECT ${columnList} FROM mc_quiz_instances;
        DROP TABLE mc_quiz_instances;
        ALTER TABLE mc_quiz_instances_v2 RENAME TO mc_quiz_instances;
        ${INDEXES_SQL}
        COMMIT;
      `);
    }
    return database;
  }

  async #withDatabase<T>(
    mode: "read" | "write",
    fn: (database: Database) => T,
  ): Promise<T> {
    return this.#serialized(async () => {
      const lockPath = `${this.#filePath}.lock`;
      await mkdir(dirname(this.#filePath), { recursive: true, mode: 0o700 });
      const lock = await acquireDatabaseLock(lockPath);
      let database: Database | undefined;
      try {
        database = await this.#openDatabase();
        const result = fn(database);
        if (mode === "write") {
          await publishDatabase(this.#filePath, database.export());
        }
        return result;
      } finally {
        database?.close();
        await releaseDatabaseLock(lock, lockPath);
      }
    });
  }

  async createQuestion(
    input: CreateMcQuizInput,
  ): Promise<McQuizPublicQuestion> {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    return this.#withDatabase("write", (database) => {
      database.run(
        `INSERT INTO mc_quiz_instances (
          id, program, topic, difficulty, what_it_tests, env_setup, setup_instructions,
          question, choice_a, choice_b, choice_c, choice_d,
          correct_choice, if_wrong_instructions,
          retry_of_question_id, quizzer_model,
          app_session_id, live_set_id, subagent_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          input.program,
          input.topic,
          input.difficulty,
          input.whatItTests,
          input.envSetup,
          input.setupInstructions,
          input.question,
          input.choices.A,
          input.choices.B,
          input.choices.C,
          input.choices.D,
          input.correctChoice,
          input.ifWrongInstructions,
          input.retryOfQuestionId ?? null,
          input.quizzerModel ?? null,
          input.appSessionId ?? null,
          input.liveSetId ?? null,
          input.subagentId ?? null,
          createdAt,
        ],
      );
      return {
        questionId: id,
        program: input.program,
        topic: input.topic,
        difficulty: input.difficulty,
        setupInstructions: input.setupInstructions,
        question: input.question,
        choices: { ...input.choices },
        createdAt,
      };
    });
  }

  async getPublicQuestion(
    questionId: string,
  ): Promise<McQuizPublicQuestion | undefined> {
    return this.#withDatabase("read", (database) => {
      const row = selectRow(
        database,
        `SELECT id, program, topic, difficulty, setup_instructions, question,
                choice_a, choice_b, choice_c, choice_d, created_at
         FROM mc_quiz_instances
         WHERE id = ?`,
        [questionId],
      );
      return row === undefined ? undefined : toPublicQuestion(row);
    });
  }

  async getPublicQuestionBySubagentId(
    subagentId: string,
  ): Promise<McQuizPublicQuestion | undefined> {
    return this.#withDatabase("read", (database) => {
      const row = selectRow(
        database,
        `SELECT id, program, topic, difficulty, setup_instructions, question,
                choice_a, choice_b, choice_c, choice_d, created_at
         FROM mc_quiz_instances
         WHERE subagent_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
        [subagentId],
      );
      return row === undefined ? undefined : toPublicQuestion(row);
    });
  }

  async answerQuestion(input: AnswerMcQuizInput): Promise<AnswerMcQuizResult> {
    const answeredAt = new Date().toISOString();
    return this.#withDatabase("write", (database) => {
      const row = selectRow(
        database,
        `SELECT id, program, topic, difficulty, correct_choice,
                if_wrong_instructions, selected_choice
         FROM mc_quiz_instances
         WHERE id = ?`,
        [input.questionId],
      );
      if (row === undefined) {
        throw new Error(`Unknown MC quiz question: ${input.questionId}`);
      }
      if (row.selected_choice !== null && row.selected_choice !== undefined) {
        throw new Error(
          `MC quiz question ${input.questionId} has already been answered`,
        );
      }
      const correctChoice = String(row.correct_choice) as McQuizChoice;
      const isCorrect = input.choice === correctChoice;
      database.run(
        `UPDATE mc_quiz_instances
         SET selected_choice = ?, is_correct = ?, reasoning = ?, answerer_model = ?, answered_at = ?
         WHERE id = ?`,
        [
          input.choice,
          isCorrect ? 1 : 0,
          input.reasoning ?? null,
          input.answererModel ?? null,
          answeredAt,
          input.questionId,
        ],
      );
      const base = {
        questionId: String(row.id),
        program: String(row.program),
        topic: String(row.topic),
        difficulty: String(row.difficulty) as McQuizDifficulty,
        selectedChoice: input.choice,
      };
      if (isCorrect) {
        return { ...base, isCorrect: true };
      }
      return {
        ...base,
        isCorrect: false,
        correctChoice,
        ifWrongInstructions: String(row.if_wrong_instructions),
      };
    });
  }

  async listQuestions(
    filter: McQuizHistoryFilter = {},
  ): Promise<McQuizHistoryEntry[]> {
    return this.#withDatabase("read", (database) => {
      const conditions: string[] = [];
      const parameters: (string | number)[] = [];
      if (filter.program !== undefined) {
        conditions.push("program = ?");
        parameters.push(filter.program);
      }
      if (filter.topic !== undefined) {
        conditions.push("LOWER(topic) LIKE LOWER(?)");
        parameters.push(`%${filter.topic}%`);
      }
      if (filter.difficulty !== undefined) {
        conditions.push("difficulty = ?");
        parameters.push(filter.difficulty);
      }
      if (filter.outcome === "failed") {
        conditions.push("is_correct = 0");
      } else if (filter.outcome === "correct") {
        conditions.push("is_correct = 1");
      } else if (filter.outcome === "unanswered") {
        conditions.push("is_correct IS NULL");
      }
      const where =
        conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
      const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
      parameters.push(limit);
      const rows = selectRows(
        database,
        `SELECT id, program, topic, difficulty, what_it_tests, env_setup, setup_instructions,
                question, choice_a, choice_b, choice_c, choice_d,
                correct_choice, if_wrong_instructions,
                selected_choice, is_correct, retry_of_question_id,
                quizzer_model, answerer_model, created_at, answered_at
         FROM mc_quiz_instances
         ${where}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
        parameters,
      );
      return rows.map((row) => ({
        questionId: String(row.id),
        program: String(row.program),
        topic: String(row.topic),
        difficulty: String(row.difficulty) as McQuizDifficulty,
        whatItTests: String(row.what_it_tests ?? ""),
        envSetup: String(row.env_setup),
        setupInstructions: String(row.setup_instructions),
        question: String(row.question),
        choices: {
          A: String(row.choice_a),
          B: String(row.choice_b),
          C: String(row.choice_c),
          D: String(row.choice_d),
        },
        correctChoice: String(row.correct_choice) as McQuizChoice,
        ifWrongInstructions: String(row.if_wrong_instructions),
        selectedChoice:
          row.selected_choice === null || row.selected_choice === undefined
            ? null
            : (String(row.selected_choice) as McQuizChoice),
        isCorrect:
          row.is_correct === null || row.is_correct === undefined
            ? null
            : Number(row.is_correct) === 1,
        retryOfQuestionId:
          row.retry_of_question_id === null ||
          row.retry_of_question_id === undefined
            ? null
            : String(row.retry_of_question_id),
        quizzerModel:
          row.quizzer_model === null || row.quizzer_model === undefined
            ? null
            : String(row.quizzer_model),
        answererModel:
          row.answerer_model === null || row.answerer_model === undefined
            ? null
            : String(row.answerer_model),
        createdAt: String(row.created_at),
        answeredAt:
          row.answered_at === null || row.answered_at === undefined
            ? null
            : String(row.answered_at),
      }));
    });
  }

  async queryStats(filter: McQuizStatsFilter = {}): Promise<McQuizStatsRow[]> {
    return this.#withDatabase("read", (database) => {
      const conditions: string[] = [];
      const parameters: (string | number)[] = [];
      if (filter.program !== undefined) {
        conditions.push("program = ?");
        parameters.push(filter.program);
      }
      if (filter.topic !== undefined) {
        conditions.push("topic = ?");
        parameters.push(filter.topic);
      }
      if (filter.difficulty !== undefined) {
        conditions.push("difficulty = ?");
        parameters.push(filter.difficulty);
      }
      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const rows = selectRows(
        database,
        `SELECT program, topic, difficulty,
                COUNT(*) AS total,
                SUM(CASE WHEN selected_choice IS NOT NULL THEN 1 ELSE 0 END) AS answered,
                SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct
         FROM mc_quiz_instances
         ${whereClause}
         GROUP BY program, topic, difficulty
         ORDER BY program ASC, topic ASC, difficulty ASC`,
        parameters,
      );
      return rows.map((row) => {
        const total = Number(row.total);
        const answered = Number(row.answered);
        const correct = Number(row.correct);
        return {
          program: String(row.program),
          topic: String(row.topic),
          difficulty: String(row.difficulty) as McQuizDifficulty,
          total,
          answered,
          correct,
          accuracy: answered > 0 ? correct / answered : null,
        };
      });
    });
  }

  async createRecreationChallenge(
    input: CreateRecreationChallengeInput,
  ): Promise<RecreationPublicChallenge> {
    const id = randomUUID();
    const phase = input.phase ?? "train";
    const createdAt = new Date().toISOString();
    const passThreshold =
      input.program === "listening"
        ? (input.targetSpec.passThreshold ??
          DEFAULT_RECREATION_PASS_THRESHOLDS[input.difficulty])
        : AUDIO_PASS_THRESHOLDS[input.difficulty];
    return this.#withDatabase("write", (database) => {
      const preset = input.targetSpec.presetName;
      if (input.program === "patch" && !preset?.toLowerCase().endsWith(".adv"))
        throw new Error(
          "Set targetSpec.presetName to the exact factory preset filename including extension.",
        );
      if (phase === "val" || input.validationRound !== undefined) {
        const expected = validationQuestion(database, input);
        if (
          expected?.challengeId !== input.retryOfQuestionId ||
          (!expected &&
            input.validationRound !== undefined &&
            input.validationRound > 1 &&
            !validationQuestion(database, {
              ...input,
              validationRound: input.validationRound - 1,
            }))
        )
          throw new Error(
            "Look up this validation round and replay its original question before adding new questions.",
          );
        if (
          expected &&
          (expected.targetSpec.presetName?.toLowerCase() !==
            preset?.toLowerCase() ||
            expected.passThreshold !== passThreshold ||
            expected.targetSpec.timingToleranceBeats !==
              input.targetSpec.timingToleranceBeats ||
            expected.targetSpec.velocityTolerance !==
              input.targetSpec.velocityTolerance)
        )
          throw new Error(
            "Replay the original validation preset and grading settings.",
          );
      } else if (
        input.retryOfQuestionId &&
        !selectRow(
          database,
          "SELECT id FROM recreation_quiz_instances WHERE id = ? AND phase = 'train'",
          [input.retryOfQuestionId],
        )
      ) {
        throw new Error("Retry must reference a question from the same phase.");
      }
      if (
        preset &&
        selectRow(
          database,
          `SELECT id FROM recreation_quiz_instances
         WHERE program = ? AND (phase <> ? OR (? = 'val' AND ? IS NULL))
         AND (lower(json_extract(target_spec_json, '$.presetName')) = lower(?)
              OR (json_extract(target_spec_json, '$.presetName') IS NULL
                  AND instr(lower(env_setup), lower(?)) > 0)) LIMIT 1`,
          [
            input.program,
            phase,
            phase,
            input.retryOfQuestionId ?? null,
            preset,
            preset,
          ],
        )
      )
        throw new Error(
          "Preset already reserved. Choose an unseen preset or replay the original validation question.",
        );
      database.run(
        `INSERT INTO recreation_quiz_instances (
          id, phase, program, topic, difficulty, what_it_tests, env_setup, setup_instructions,
          target_spec_json, pass_threshold, if_wrong_instructions,
          retry_of_question_id, quizzer_model,
          app_session_id, live_set_id, subagent_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          phase,
          input.program,
          input.topic,
          input.difficulty,
          input.whatItTests,
          input.envSetup,
          input.setupInstructions,
          JSON.stringify(input.targetSpec),
          passThreshold,
          input.ifWrongInstructions,
          input.retryOfQuestionId ?? null,
          input.quizzerModel ?? null,
          input.appSessionId ?? null,
          input.liveSetId ?? null,
          input.subagentId ?? null,
          createdAt,
        ],
      );
      return {
        challengeId: id,
        phase,
        program: input.program,
        topic: input.topic,
        difficulty: input.difficulty,
        passThreshold,
        setupInstructions: input.setupInstructions,
        createdAt,
      };
    });
  }

  async getRecreationChallenge(
    challengeId: string,
  ): Promise<RecreationChallengeRecord | undefined> {
    return this.#withDatabase("read", (database) => {
      const row = selectRow(
        database,
        `SELECT * FROM recreation_quiz_instances WHERE id = ?`,
        [challengeId],
      );
      return row === undefined ? undefined : toRecreationChallengeRecord(row);
    });
  }

  async getPublicRecreationChallengeBySubagentId(
    subagentId: string,
  ): Promise<RecreationPublicChallenge | undefined> {
    return this.#withDatabase("read", (database) => {
      const row = selectRow(
        database,
        `SELECT id, phase, program, topic, difficulty, pass_threshold, setup_instructions, created_at
         FROM recreation_quiz_instances
         WHERE subagent_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`,
        [subagentId],
      );
      return row === undefined ? undefined : toPublicRecreationChallenge(row);
    });
  }

  async recordRecreationGrade(
    input: RecordRecreationGradeInput,
  ): Promise<RecreationChallengeRecord> {
    const gradedAt = new Date().toISOString();
    return this.#withDatabase("write", (database) => {
      const existing = selectRow(
        database,
        `SELECT id, graded_at FROM recreation_quiz_instances WHERE id = ?`,
        [input.challengeId],
      );
      if (existing === undefined) {
        throw new Error(`Unknown recreation challenge: ${input.challengeId}`);
      }
      if (existing.graded_at !== null && existing.graded_at !== undefined) {
        throw new Error(
          `Recreation challenge ${input.challengeId} has already been graded`,
        );
      }
      database.run(
        `UPDATE recreation_quiz_instances
         SET score = ?, is_passed = ?, grade_details_json = ?,
             reasoning = ?, answerer_model = ?, graded_at = ?
         WHERE id = ?`,
        [
          input.score,
          input.isPassed ? 1 : 0,
          input.gradeDetailsJson,
          input.reasoning ?? null,
          input.answererModel ?? null,
          gradedAt,
          input.challengeId,
        ],
      );
      const updated = selectRow(
        database,
        `SELECT * FROM recreation_quiz_instances WHERE id = ?`,
        [input.challengeId],
      );
      return toRecreationChallengeRecord(updated!);
    });
  }

  async listRecreationChallenges(
    filter: RecreationHistoryFilter = {},
  ): Promise<RecreationChallengeRecord[]> {
    return this.#withDatabase("read", (database) => {
      if (filter.validationRound !== undefined) {
        const question = validationQuestion(database, filter);
        return question ? [question] : [];
      }
      const conditions: string[] = ["phase = ?"];
      const parameters: (string | number)[] = [filter.phase ?? "train"];
      if (filter.program !== undefined) {
        conditions.push("program = ?");
        parameters.push(filter.program);
      }
      if (filter.topic !== undefined) {
        conditions.push("LOWER(topic) LIKE LOWER(?)");
        parameters.push(`%${filter.topic}%`);
      }
      if (filter.difficulty !== undefined) {
        conditions.push("difficulty = ?");
        parameters.push(filter.difficulty);
      }
      if (filter.outcome === "failed") {
        conditions.push("is_passed = 0");
      } else if (filter.outcome === "passed") {
        conditions.push("is_passed = 1");
      } else if (filter.outcome === "ungraded") {
        conditions.push("is_passed IS NULL");
      }
      const where =
        conditions.length === 0 ? "" : `WHERE ${conditions.join(" AND ")}`;
      const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
      parameters.push(limit);
      const rows = selectRows(
        database,
        `SELECT * FROM recreation_quiz_instances
         ${where}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
        parameters,
      );
      return rows.map(toRecreationChallengeRecord);
    });
  }
}
