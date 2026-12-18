import { open, readFile } from "node:fs/promises";
import { prepareListeningReset } from "./context-repository.js";
import { prepareQuizReset } from "./mc-quiz-store.js";
import {
  acquireDatabaseLock,
  LISTENING_STORE_VERSION,
  loadSqlJs,
  publishDatabase,
  releaseDatabaseLock,
} from "./sqlite.js";

interface ListeningStore {
  readonly kind: keyof typeof LISTENING_STORE_VERSION;
  readonly path: string;
}

// SQLite stores user_version at offset 60. Don't load multi-GB completed
// captures into WASM on every launch.
async function isCurrent({ path, kind }: ListeningStore) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (
      bytesRead !== header.length ||
      header.toString("ascii", 0, 16) !== "SQLite format 3\0"
    )
      throw new Error(`Invalid listening database: ${path}`);
    const version = header.readUInt32BE(60);
    if (version > LISTENING_STORE_VERSION[kind])
      throw new Error(
        `Unsupported listening database version ${version}: ${path}`,
      );
    return version === LISTENING_STORE_VERSION[kind];
  } finally {
    await file.close();
  }
}

/** Inventory every pending database before publishing any changes. */
export async function resetListeningStores(
  stores: readonly ListeningStore[],
  report: (counts: Readonly<Record<string, number>>) => Promise<void>,
) {
  const totals: Record<string, number> & { pending: number } = {
    scanned: stores.length,
    pending: 0,
  };
  const pending = [];
  try {
    for (const store of stores) {
      if (await isCurrent(store)) continue;
      const lockPath = `${store.path}.lock`;
      const lock = await acquireDatabaseLock(lockPath);
      pending.push({ store, lockPath, lock });
      if (await isCurrent(store)) continue;
      const counts = await processStore(store, false);
      totals.pending++;
      for (const [key, count] of Object.entries(counts))
        totals[key] = (totals[key] ?? 0) + count;
    }
    await report(totals);
    for (const { store } of pending) {
      if (!(await isCurrent(store))) await processStore(store, true);
    }
    return totals;
  } finally {
    await Promise.all(
      pending.map(({ lock, lockPath }) => releaseDatabaseLock(lock, lockPath)),
    );
  }
}

async function processStore({ kind, path }: ListeningStore, reset: boolean) {
  const sql = await loadSqlJs();
  const database = new sql.Database(await readFile(path));
  try {
    if (
      kind === "quiz" &&
      database.exec("PRAGMA integrity_check")[0]?.values[0]?.[0] !== "ok"
    )
      throw new Error("Database integrity check failed");
    const plan =
      kind === "context"
        ? prepareListeningReset(database)
        : prepareQuizReset(database);
    if (reset) {
      database.run("BEGIN IMMEDIATE");
      plan.prune();
      database.run(
        `PRAGMA user_version = ${LISTENING_STORE_VERSION[kind]}; COMMIT;`,
      );
      database.run("VACUUM");
      await publishDatabase(path, database.export());
    }
    return plan.counts;
  } catch (error) {
    throw new Error(`Listening reset failed for ${path}: ${String(error)}`, {
      cause: error,
    });
  } finally {
    // Unpublished transactions are discarded with this private sql.js snapshot.
    database.close();
  }
}
