import { Worker } from "node:worker_threads";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export type RecordingEntry =
  | {
      kind: "observation";
      id: number;
      monitor: string;
      bar: number;
      controllers: string[];
      data: unknown;
    }
  | {
      kind: "inference";
      id: number;
      agent: string;
      controller: string;
      bar: number;
      data: unknown;
    }
  | { kind: "answer"; id: number; data: unknown };

export interface TakeSummary {
  take: number;
  status: "complete" | "incomplete" | "open";
  reason: string | null;
  observations: number;
  decisions: number;
}
export interface RecordingData {
  takes: TakeSummary[];
  observations: { id: number; monitor: string; bar: number; data: string }[];
  decisions: {
    id: number;
    agent: string;
    bar: number;
    data: string;
    answer: string | null;
  }[];
}

// Keep SQLite commits and JSON encoding off the listener's processing thread.
function worker(path: string) {
  const thread = new Worker(
    new URL("./decision-recording-worker.mjs", import.meta.url),
    { workerData: path, execArgv: [] },
  );
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let sequence = 0;
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure = error;
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  };
  thread.on("error", fail);
  thread.on("exit", (code) =>
    fail(new Error(`Recording worker exited (${code})`)),
  );
  thread.on(
    "message",
    ({ id, value, error }: { id: number; value: unknown; error?: string }) => {
      const call = pending.get(id);
      pending.delete(id);
      if (error) call?.reject(new Error(error));
      else call?.resolve(value);
    },
  );
  return {
    async send<T>(op: string, payload?: unknown): Promise<T> {
      if (failure) throw failure;
      return new Promise<T>((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, { resolve: (value) => resolve(value as T), reject });
        thread.postMessage({ id, op, payload });
      });
    },
    close: () => thread.terminate(),
  };
}

export const decisionRecordingStore = {
  async start(path: string, controllers: readonly string[]) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const db = worker(path);
    try {
      const take = await db.send<number>("start", controllers);
      return {
        take,
        write: (entries: RecordingEntry[]) => db.send<void>("write", entries),
        async finish(reason?: string) {
          try {
            await db.send("finish", reason);
          } finally {
            await db.close();
          }
        },
      };
    } catch (error) {
      await db.close();
      throw error;
    }
  },
  async read(
    path: string,
    controller: string,
    query: {
      take?: number | undefined;
      agentId?: string | undefined;
      listenerId?: string | undefined;
      fromBar?: number | undefined;
      throughBar?: number | undefined;
      afterId?: number | undefined;
      limit: number;
      observations: boolean;
    },
  ) {
    const db = worker(path);
    try {
      return await db.send<RecordingData>("read", { controller, ...query });
    } finally {
      await db.close();
    }
  },
};
