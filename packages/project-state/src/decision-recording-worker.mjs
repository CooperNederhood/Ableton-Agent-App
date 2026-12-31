import { parentPort, workerData as path } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { sanitizePersistedText } from "@ableton-agent/observability";

let db, take;
function start(controllers) {
  db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS takes(take INTEGER PRIMARY KEY,status TEXT NOT NULL,reason TEXT,controllers TEXT);
    CREATE TABLE IF NOT EXISTS observations(take INTEGER,id INTEGER,monitor TEXT,bar INTEGER,controllers TEXT,data TEXT,PRIMARY KEY(take,id));
    CREATE TABLE IF NOT EXISTS decisions(take INTEGER,id INTEGER,controller TEXT,agent TEXT,bar INTEGER,data TEXT,answer TEXT,PRIMARY KEY(take,id));
    CREATE INDEX IF NOT EXISTS monitor_bars ON observations(take,monitor,bar);
    CREATE INDEX IF NOT EXISTS agent_decisions ON decisions(take,controller,agent,id);
    PRAGMA user_version=1;`);
  db.exec(
    "UPDATE takes SET status='incomplete',reason='Recording interrupted' WHERE status='open'",
  );
  take = db
    .prepare("INSERT INTO takes(status,controllers) VALUES('open',?)")
    .run(JSON.stringify(controllers)).lastInsertRowid;
  return take;
}
function write(entries) {
  db.exec("BEGIN");
  try {
    for (const entry of entries) {
      const data = JSON.stringify(entry.data, (_key, value) =>
        typeof value === "string" ? sanitizePersistedText(value) : value,
      );
      if (entry.kind === "observation")
        db.prepare("INSERT INTO observations VALUES(?,?,?,?,?,?)").run(
          take,
          entry.id,
          entry.monitor,
          entry.bar,
          JSON.stringify(entry.controllers),
          data,
        );
      else if (entry.kind === "inference")
        db.prepare("INSERT INTO decisions VALUES(?,?,?,?,?,?,NULL)").run(
          take,
          entry.id,
          entry.controller,
          entry.agent,
          entry.bar,
          data,
        );
      else
        db.prepare("UPDATE decisions SET answer=? WHERE take=? AND id=?").run(
          data,
          take,
          entry.id,
        );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
function read({
  controller,
  take,
  agentId,
  listenerId,
  fromBar = 1,
  throughBar = Number.MAX_SAFE_INTEGER,
  afterId = 0,
  limit,
  observations,
}) {
  const result = { takes: [], observations: [], decisions: [] };
  if (!existsSync(path)) return result;
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    const owned = "EXISTS(SELECT 1 FROM json_each(controllers) WHERE value=?)";
    result.takes = reader
      .prepare(
        `SELECT take,status,reason,
      (SELECT count(*) FROM observations o WHERE o.take=t.take AND ${owned}) observations,
      (SELECT count(*) FROM decisions d WHERE d.take=t.take AND controller=?) decisions
      FROM takes t WHERE ${owned} OR observations>0 OR decisions>0 ORDER BY take DESC`,
      )
      .all(controller, controller, controller);
    if (take !== undefined) {
      const range = "bar BETWEEN ? AND ? AND id>? ORDER BY id LIMIT ?";
      const args = [fromBar, throughBar, afterId, limit + 1];
      if (observations) {
        result.observations = reader
          .prepare(
            `SELECT id,monitor,bar,data FROM observations WHERE take=? AND ${owned} AND (? IS NULL OR monitor=?) AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(data,'$.agents') WHERE value=?)) AND ${range}`,
          )
          .all(
            take,
            controller,
            listenerId ?? null,
            listenerId ?? null,
            agentId ?? null,
            agentId ?? null,
            ...args,
          );
      } else {
        result.decisions = reader
          .prepare(
            `SELECT id,agent,bar,data,answer FROM decisions WHERE take=? AND controller=? AND (? IS NULL OR agent=?) AND (? IS NULL OR EXISTS(SELECT 1 FROM json_each(data,'$.context.sources') WHERE json_extract(value,'$.listenerId')=?)) AND ${range}`,
          )
          .all(
            take,
            controller,
            agentId ?? null,
            agentId ?? null,
            listenerId ?? null,
            listenerId ?? null,
            ...args,
          );
        const get = reader.prepare(
          `SELECT id,monitor,bar,data FROM observations WHERE take=? AND ${owned} AND id=?`,
        );
        const ids = new Set(
          result.decisions.flatMap((d) =>
            Object.values(JSON.parse(d.data).observations),
          ),
        );
        const measurements = new Map();
        function expand(ref) {
          if (typeof ref !== "number") return ref;
          if (!measurements.has(ref)) {
            const source = get.get(take, controller, ref);
            if (!source) return null;
            const { bar, measured } = JSON.parse(source.data).evidence;
            measurements.set(ref, { bar, features: measured });
          }
          return measurements.get(ref);
        }
        for (const id of ids) {
          const row = get.get(take, controller, id);
          if (!row) continue;
          const payload = JSON.parse(row.data);
          const { memory } = payload.evidence;
          memory.recent = memory.recent.map(expand).filter(Boolean);
          if (memory.reference) {
            memory.reference.expected = expand(memory.reference.expected);
            if (!memory.reference.expected) memory.reference = null;
          }
          row.data = JSON.stringify(payload);
          result.observations.push(row);
        }
      }
    }
    return result;
  } finally {
    reader.close();
  }
}
parentPort.on("message", ({ id, op, payload }) => {
  try {
    let value;
    if (op === "start") value = start(payload);
    else if (op === "read") value = read(payload);
    else if (op === "write") write(payload);
    else if (op === "finish") {
      db.prepare(
        "UPDATE decisions SET answer=? WHERE take=? AND answer IS NULL",
      ).run(
        JSON.stringify({ error: "Recording ended before inference completed" }),
        take,
      );
      db.prepare("UPDATE takes SET status=?,reason=? WHERE take=?").run(
        payload ? "incomplete" : "complete",
        payload ? sanitizePersistedText(payload) : null,
        take,
      );
      db.close();
    } else throw new Error("Unknown recording operation");
    parentPort.postMessage({ id, value });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
});
