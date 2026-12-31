import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { decisionConfigurationSchema } from "@ableton-agent/agent-config/schemas";
import { createOllamaDecisionProvider } from "@ableton-agent/runtime";
import { noopLogger, type Logger } from "@ableton-agent/shared";
import { z } from "zod";
import type { RequestOf, ResponseOf } from "../contracts.js";

type Entry = ResponseOf<"events:decision-models">[number];
type Model = Entry["model"];
const sizes: Record<Model, number> = {
  "tev1:0.8b": 1524372929,
  "tev1:4b": 4361568327,
  "d1:2b": 3854346412,
};
const progress = z.object({
  status: z.string().optional(),
  error: z.string().optional(),
  digest: z.string().optional(),
  completed: z.number().optional(),
});

async function* pullEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      const lines = (pending + decoder.decode(value, { stream: !done })).split(
        "\n",
      );
      if (!done) pending = lines.pop()!;
      for (const line of lines)
        if (line.trim()) yield progress.parse(JSON.parse(line));
      if (done) break;
    }
  } finally {
    reader.releaseLock();
  }
}

export class DecisionModels {
  private child?: ChildProcess;
  private endpoint?: Promise<string>;
  private downloads = new Map<Model, AbortController>();
  private entries = new Map<Model, Entry>();
  private stopped = false;
  readonly provider: ReturnType<typeof createOllamaDecisionProvider> =
    createOllamaDecisionProvider(() => this.server());

  constructor(
    private executable: string,
    private directory: string,
    private logger: Logger = noopLogger,
  ) {}

  private server() {
    if (this.stopped) throw new Error("Decision models are shutting down");
    if (!this.endpoint)
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    return (this.endpoint ??= new Promise<string>((resolve, reject) => {
      const child = spawn(this.executable, ["serve"], {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          HOME: this.directory,
          PATH: "/usr/bin:/bin",
          TMPDIR: process.env.TMPDIR,
          OLLAMA_HOST: "127.0.0.1:0",
          OLLAMA_MODELS: join(this.directory, "models"),
          OLLAMA_NO_CLOUD: "1",
          OLLAMA_MAX_LOADED_MODELS: "1",
        },
      });
      this.child = child;
      const timer = setTimeout(() => {
        reject(new Error("Decision engine startup timed out"));
        child.kill();
      }, 15000);
      // Let the OS allocate a private port, not a user's existing Ollama server.
      createInterface({ input: child.stderr }).on("line", (line) => {
        const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(line)?.[1];
        if (port) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${port}`);
        }
      });
      child.once("error", reject);
      child.once("close", (code) => {
        clearTimeout(timer);
        delete this.child;
        delete this.endpoint;
        if (!this.stopped)
          this.logger.error("Decision engine exited", { code });
        reject(new Error("Could not start the bundled decision engine"));
      });
    }));
  }

  async stop() {
    this.stopped = true;
    for (const controller of this.downloads.values()) controller.abort();
    const child = this.child;
    if (!child) return;
    const closed = once(child, "close");
    child.kill();
    const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }

  async request(
    request: RequestOf<"events:decision-models">,
  ): Promise<Entry[]> {
    const url = await this.server();
    if (!this.entries.size) {
      const models = await this.provider.listInstalled();
      for (const model of decisionConfigurationSchema.shape.model.options) {
        if (this.entries.has(model)) continue;
        const ready = models.includes(model);
        this.entries.set(model, {
          model,
          status: ready ? "ready" : "available",
          completed: ready ? sizes[model] : 0,
          total: sizes[model],
        });
      }
    }
    if (request.action === "cancel") {
      this.downloads.get(request.model)?.abort();
    } else if (request.action === "download") {
      const entry = this.entries.get(request.model)!;
      if (entry.status !== "ready" && !this.downloads.has(entry.model)) {
        const controller = new AbortController();
        this.downloads.set(entry.model, controller);
        void this.pull(url, entry, controller.signal);
      }
    }
    return Array.from(this.entries.values(), (entry) => ({ ...entry }));
  }

  private async pull(url: string, entry: Entry, signal: AbortSignal) {
    const { model } = entry;
    entry.status = "downloading";
    entry.completed = 0;
    delete entry.error;
    this.logger.info("Decision model download started", { model });
    try {
      const response = await fetch(`${url}/api/pull`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, stream: true }),
        redirect: "error",
        signal,
      });
      if (!response.ok || !response.body)
        throw new Error(`Model download failed (${response.status})`);
      const layers = new Map<string, number>();
      for await (const event of pullEvents(response.body)) {
        if (event.error) throw new Error(event.error);
        if (event.digest && event.completed !== undefined) {
          layers.set(event.digest, event.completed);
          entry.completed = [...layers.values()].reduce((sum, n) => sum + n, 0);
          entry.total = Math.max(entry.total, entry.completed);
        }
        if (
          event.status?.startsWith("verifying") ||
          event.status === "writing manifest"
        )
          entry.status = "verifying";
        if (event.status === "success") {
          await this.provider.checkInstalled(model, signal);
          entry.status = "ready";
          this.logger.info("Decision model download completed", {
            model,
            bytes: entry.completed,
          });
          return;
        }
      }
      throw new Error("Download interrupted");
    } catch (error) {
      if (signal.aborted) {
        entry.status = "available";
        this.logger.info("Decision model download cancelled", { model });
      } else {
        entry.status = "failed";
        entry.error = error instanceof Error ? error.message : String(error);
        this.logger.error("Decision model download failed", {
          model,
          error: entry.error,
        });
      }
    } finally {
      this.downloads.delete(model);
    }
  }
}
