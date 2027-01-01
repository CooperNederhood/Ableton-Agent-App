import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { BrowserWindow } from "electron";
import { voiceEventSchema } from "../contracts.js";
import { forwardEvent } from "./ipc.js";
import type { DesktopFileLogger } from "./logger.js";

export function startVoice(
  window: BrowserWindow,
  executable: string,
  modelDirectory: string,
  logger: DesktopFileLogger,
): void {
  const child = spawn(executable, [modelDirectory], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  let stopped = false;
  const fail = (message: string) => {
    if (stopped) return;
    stopped = true;
    child.kill();
    void logger.write("error", "Voice helper failed", { message });
    forwardEvent(window.webContents, {
      type: "voice",
      phase: "error",
      text: message,
    });
  };
  window.once("closed", () => {
    stopped = true;
    child.kill();
  });
  child.once("error", (error) => fail(error.message));
  child.once("close", (code, signal) =>
    fail(
      `Voice input stopped (${signal ?? code}). Restart Signature to retry.`,
    ),
  );
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (stopped) return;
    let event;
    try {
      event = voiceEventSchema.parse({ ...JSON.parse(line), type: "voice" });
    } catch {
      fail("Invalid response from the voice helper.");
      return;
    }
    if (
      event.phase === "recording" ||
      event.phase === "transcript" ||
      event.phase === "error"
    ) {
      const outcome =
        event.phase === "recording"
          ? "started"
          : event.phase === "error"
            ? "failed"
            : "completed";
      void logger.write(
        event.phase === "error" ? "warn" : "info",
        `Voice transcription ${outcome}`,
        event.phase === "error"
          ? { error: event.text }
          : { characters: event.text.length },
      );
    }
    forwardEvent(window.webContents, event);
  });
}
